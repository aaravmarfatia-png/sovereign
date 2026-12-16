//! F-03 Local-First Core. The user's library folder (default: inside app data;
//! usually moved into iCloud Drive or Dropbox) holds every piece of user state
//! as plain JSON/Markdown:
//!
//! ```text
//! <library>/settings.json       app settings (minus device-local keys)
//! <library>/domains.json        Truth Lens trust list (weights, blocks, user domains)
//! <library>/subscriptions.json  SubKill metadata. NEVER credentials: those stay in the OS keychain
//! <library>/savings.json        the money-saved ledger
//! <library>/notes/*.md          notes
//! <library>/Vault/...           Life Vault documents (see vault.rs)
//! ```
//!
//! SQLite stays in the app data dir and is only an index: syncing a live
//! SQLite/WAL file through iCloud or Dropbox corrupts it. On startup and when
//! another device changes a file, the files are imported (files win); after a
//! local change the DB is exported back to the files.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use chrono::{DateTime, NaiveDate, Utc};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::models::{BillingCycle, DomainSource, SubscriptionStatus};

pub const SETTING_LIBRARY_DIR: &str = "library_dir";
/// Settings that describe this device, not the user: never written to settings.json.
const DEVICE_LOCAL_SETTINGS: &[&str] = &[SETTING_LIBRARY_DIR, BASE_DOMAINS, BASE_SUBS, crate::license::SETTING_EVAL_START];
/// Three-way merge base: the keys present in the file the last time this device
/// synced. Only keys in the base but missing from the file were deleted
/// elsewhere; keys in neither were added locally (e.g. by the native host) and are kept.
const BASE_DOMAINS: &str = "sync.base.domains";
const BASE_SUBS: &str = "sync.base.subscriptions";
const FORMAT_VERSION: u32 = 1;

const SETTINGS_FILE: &str = "settings.json";
const DOMAINS_FILE: &str = "domains.json";
const SUBS_FILE: &str = "subscriptions.json";
const SAVINGS_FILE: &str = "savings.json";
pub const NOTES_DIR: &str = "notes";
const STATE_FILES: [&str; 4] = [SETTINGS_FILE, DOMAINS_FILE, SUBS_FILE, SAVINGS_FILE];

// ---------------------------------------------------------------------------
// File formats
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct Envelope<T> {
    version: u32,
    items: Vec<T>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, sqlx::FromRow)]
pub struct DomainRecord {
    pub domain: String,
    pub source: DomainSource,
    pub trust_weight: f64,
    pub first_seen_year: Option<i64>,
    pub blocked: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, sqlx::FromRow)]
pub struct SubscriptionRecord {
    pub id: String,
    pub service_name: String,
    pub login_url: String,
    pub billing_url: Option<String>,
    pub username_hint: Option<String>,
    pub amount_minor: Option<i64>,
    pub currency: String,
    pub billing_cycle: BillingCycle,
    pub next_renewal: Option<NaiveDate>,
    pub script_id: String,
    pub status: SubscriptionStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, sqlx::FromRow)]
pub struct SavingsRecord {
    pub subscription_id: Option<String>,
    pub service_name: String,
    pub amount_minor: i64,
    pub currency: String,
    pub cycles_per_year: i64,
    pub saved_minor: i64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, sqlx::FromRow)]
pub struct SettingRecord {
    pub key: String,
    pub value: serde_json::Value,
}

pub type Watcher = notify_debouncer_full::Debouncer<notify::RecommendedWatcher, notify_debouncer_full::RecommendedCache>;

#[derive(Debug, Default, Clone, Serialize)]
pub struct ImportReport {
    pub files: Vec<String>,
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

/// Shared handle; cheap to clone.
#[derive(Clone)]
pub struct Library {
    pool: SqlitePool,
    dir: Arc<RwLock<PathBuf>>,
    /// sha256 of what we last wrote/read per file, so our own writes coming
    /// back through the watcher (or iCloud touching mtimes) are not re-imported.
    seen: Arc<Mutex<HashMap<PathBuf, [u8; 32]>>>,
    /// Serializes export/import so a watcher import never interleaves with an export.
    gate: Arc<tokio::sync::Mutex<()>>,
}

fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Write-to-temp then rename, so sync clients never upload half a file.
fn atomic_write(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path.parent().ok_or_else(|| AppError::Invalid("path has no parent".into()))?;
    std::fs::create_dir_all(parent)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, bytes)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

impl Library {
    /// Resolves the library dir from settings (falling back to `default_dir`) and
    /// does the startup sync: import existing files, otherwise create them.
    pub async fn open(pool: SqlitePool, default_dir: PathBuf) -> AppResult<Self> {
        let stored: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = ?1")
            .bind(SETTING_LIBRARY_DIR)
            .fetch_optional(&pool)
            .await?;
        let dir = stored
            .and_then(|(v,)| serde_json::from_str::<String>(&v).ok())
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or(default_dir);
        let lib = Self {
            pool,
            dir: Arc::new(RwLock::new(dir)),
            seen: Arc::new(Mutex::new(HashMap::new())),
            gate: Arc::new(tokio::sync::Mutex::new(())),
        };
        lib.attach().await?;
        Ok(lib)
    }

    pub fn dir(&self) -> PathBuf {
        self.dir.read().map(|d| d.clone()).unwrap_or_default()
    }

    pub fn notes_dir(&self) -> PathBuf {
        self.dir().join(NOTES_DIR)
    }

    /// Import whatever state files exist in the current dir, then write all of them.
    async fn attach(&self) -> AppResult<()> {
        let dir = self.dir();
        std::fs::create_dir_all(dir.join(NOTES_DIR))?;
        self.import_changed(true).await?;
        self.export().await
    }

    /// Points the library at a new folder. Files already there win (another
    /// device set it up); otherwise this device's state is written into it.
    pub async fn move_to(&self, new_dir: PathBuf) -> AppResult<()> {
        if !new_dir.is_absolute() {
            return Err(AppError::Invalid("library folder must be an absolute path".into()));
        }
        let old_dir = self.dir();
        if new_dir == old_dir {
            return Ok(());
        }
        if new_dir.starts_with(&old_dir) {
            return Err(AppError::Invalid("pick a folder outside the current library".into()));
        }
        std::fs::create_dir_all(&new_dir)?;
        // Bring this computer's files along. Copy, never move: the old folder stays
        // as a backup, and files already at the destination (another computer's) win.
        let _g = self.gate.lock().await;
        copy_missing(&old_dir.join(NOTES_DIR), &new_dir.join(NOTES_DIR))?;
        let (old_vault, new_vault) = (old_dir.join(crate::vault::VAULT_DIR), new_dir.join(crate::vault::VAULT_DIR));
        copy_missing(&old_vault, &new_vault)?;
        let rows: Vec<(i64, String)> = sqlx::query_as("SELECT id, stored_path FROM vault_documents").fetch_all(&self.pool).await?;
        for (id, stored) in rows {
            let Ok(rest) = Path::new(&stored).strip_prefix(&old_vault) else { continue };
            let moved = new_vault.join(rest);
            if moved.is_file() {
                sqlx::query("UPDATE vault_documents SET stored_path = ?2 WHERE id = ?1")
                    .bind(id)
                    .bind(moved.to_string_lossy().as_ref())
                    .execute(&self.pool)
                    .await?;
            }
        }
        drop(_g);
        let value = serde_json::to_string(&new_dir.to_string_lossy())?;
        sqlx::query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(SETTING_LIBRARY_DIR)
            .bind(value)
            .execute(&self.pool)
            .await?;
        if let Ok(mut d) = self.dir.write() {
            *d = new_dir;
        }
        if let Ok(mut s) = self.seen.lock() {
            s.clear();
        }
        self.attach().await
    }

    fn remember(&self, path: &Path, bytes: &[u8]) {
        if let Ok(mut s) = self.seen.lock() {
            s.insert(path.to_path_buf(), sha(bytes));
        }
    }

    fn unchanged(&self, path: &Path, bytes: &[u8]) -> bool {
        self.seen.lock().map(|s| s.get(path) == Some(&sha(bytes))).unwrap_or(false)
    }

    fn write_json<T: Serialize>(&self, name: &str, items: Vec<T>) -> AppResult<()> {
        let path = self.dir().join(name);
        let mut bytes = serde_json::to_vec_pretty(&Envelope { version: FORMAT_VERSION, items })?;
        bytes.push(b'\n');
        if self.unchanged(&path, &bytes) && path.exists() {
            return Ok(());
        }
        atomic_write(&path, &bytes)?;
        self.remember(&path, &bytes);
        Ok(())
    }

    /// DB -> files. Call after any local change to synced state.
    pub async fn export(&self) -> AppResult<()> {
        let _g = self.gate.lock().await;
        let domains: Vec<DomainRecord> = sqlx::query_as(
            "SELECT domain, source, trust_weight, first_seen_year, blocked, note FROM trusted_domains ORDER BY domain",
        )
        .fetch_all(&self.pool)
        .await?;
        let subs: Vec<SubscriptionRecord> = sqlx::query_as(
            "SELECT id, service_name, login_url, billing_url, username_hint, amount_minor, currency, billing_cycle,
                    next_renewal, script_id, status
             FROM subscriptions ORDER BY created_at, id",
        )
        .fetch_all(&self.pool)
        .await?;
        let savings: Vec<SavingsRecord> = sqlx::query_as(
            "SELECT subscription_id, service_name, amount_minor, currency, cycles_per_year, saved_minor, created_at
             FROM savings_ledger ORDER BY created_at, id",
        )
        .fetch_all(&self.pool)
        .await?;
        let raw: Vec<(String, String)> = sqlx::query_as("SELECT key, value FROM settings ORDER BY key")
            .fetch_all(&self.pool)
            .await?;
        let settings: Vec<SettingRecord> = raw
            .into_iter()
            .filter(|(k, _)| !DEVICE_LOCAL_SETTINGS.contains(&k.as_str()))
            .filter_map(|(key, v)| serde_json::from_str(&v).ok().map(|value| SettingRecord { key, value }))
            .collect();

        let dom_keys: Vec<String> = domains.iter().map(|d| d.domain.to_ascii_lowercase()).collect();
        let sub_keys: Vec<String> = subs.iter().map(|s| s.id.clone()).collect();
        self.write_json(DOMAINS_FILE, domains)?;
        self.write_json(SUBS_FILE, subs)?;
        set_setting(&self.pool, BASE_DOMAINS, &dom_keys).await?;
        set_setting(&self.pool, BASE_SUBS, &sub_keys).await?;
        self.write_json(SAVINGS_FILE, savings)?;
        self.write_json(SETTINGS_FILE, settings)?;
        Ok(())
    }

    fn read_items<T: DeserializeOwned>(&self, path: &Path, bytes: &[u8]) -> AppResult<Vec<T>> {
        let env: Envelope<T> = serde_json::from_slice(bytes)
            .map_err(|e| AppError::Invalid(format!("{} is not valid: {e}", path.display())))?;
        if env.version > FORMAT_VERSION {
            return Err(AppError::Invalid(format!(
                "{} was written by a newer Sovereign (format {}); update this device",
                path.display(),
                env.version
            )));
        }
        Ok(env.items)
    }

    /// Files -> DB for every state file whose content differs from what we last
    /// saw (or every existing file when `force`). Returns the files imported.
    pub async fn import_changed(&self, force: bool) -> AppResult<ImportReport> {
        let _g = self.gate.lock().await;
        let dir = self.dir();
        let mut report = ImportReport::default();
        for name in STATE_FILES {
            let path = dir.join(name);
            let bytes = match std::fs::read(&path) {
                Ok(b) => b,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            if !force && self.unchanged(&path, &bytes) {
                continue;
            }
            match name {
                DOMAINS_FILE => import_domains(&self.pool, self.read_items(&path, &bytes)?).await?,
                SUBS_FILE => import_subscriptions(&self.pool, self.read_items(&path, &bytes)?).await?,
                SAVINGS_FILE => import_savings(&self.pool, self.read_items(&path, &bytes)?).await?,
                SETTINGS_FILE => import_settings(&self.pool, self.read_items(&path, &bytes)?).await?,
                _ => continue,
            }
            self.remember(&path, &bytes);
            report.files.push(name.to_owned());
        }
        Ok(report)
    }

    /// Watches the library folder. `on_change` gets the import report (state
    /// files) and whether notes changed. The returned guard stops the watcher on drop.
    pub fn watch(
        &self,
        on_change: Arc<dyn Fn(ImportReport, bool, Vec<PathBuf>) + Send + Sync>,
    ) -> AppResult<Watcher> {
        use notify::RecursiveMode;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<PathBuf>>();
        let mut debouncer = notify_debouncer_full::new_debouncer(
            std::time::Duration::from_millis(400),
            None,
            move |res: notify_debouncer_full::DebounceEventResult| {
                if let Ok(events) = res {
                    let paths: Vec<PathBuf> = events.into_iter().flat_map(|e| e.event.paths).collect();
                    let _ = tx.send(paths);
                }
            },
        )
        .map_err(|e| AppError::Invalid(format!("cannot watch library folder: {e}")))?;
        let dir = self.dir();
        debouncer
            .watch(&dir, RecursiveMode::Recursive)
            .map_err(|e| AppError::Invalid(format!("cannot watch {}: {e}", dir.display())))?;

        let lib = self.clone();
        let inbox = dir.join(crate::vault::VAULT_DIR).join(crate::vault::INBOX_DIR);
        tauri::async_runtime::spawn(async move {
            while let Some(paths) = rx.recv().await {
                let mut arrived: Vec<PathBuf> =
                    paths.iter().filter(|p| p.parent() == Some(inbox.as_path()) && p.is_file()).cloned().collect();
                arrived.sort();
                arrived.dedup();
                let names: HashSet<String> = paths
                    .iter()
                    .filter_map(|p| p.file_name().and_then(|n| n.to_str()).map(str::to_owned))
                    .collect();
                let state = STATE_FILES.iter().any(|f| names.contains(*f));
                let notes = paths.iter().any(|p| {
                    p.parent().and_then(|d| d.file_name()).is_some_and(|d| d == NOTES_DIR)
                        && p.extension().is_some_and(|e| e == "md")
                });
                let report = if state {
                    match lib.import_changed(false).await {
                        Ok(r) => r,
                        Err(e) => {
                            tracing::warn!(error = %e, "library import failed");
                            continue;
                        }
                    }
                } else {
                    ImportReport::default()
                };
                if !report.files.is_empty() || notes || !arrived.is_empty() {
                    on_change(report, notes, arrived);
                }
            }
        });
        Ok(debouncer)
    }
}

/// Recursively copies files from `src` into `dst` that don't exist there yet.
/// Hidden files (sync clients' temp files, .DS_Store) are skipped.
fn copy_missing(src: &Path, dst: &Path) -> AppResult<()> {
    let entries = match std::fs::read_dir(src) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    std::fs::create_dir_all(dst)?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let target = dst.join(&name);
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_missing(&path, &target)?;
        } else if ty.is_file() && !target.exists() {
            std::fs::copy(&path, &target)?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Importers (each is one transaction; the file is the truth)
// ---------------------------------------------------------------------------

async fn import_domains(pool: &SqlitePool, items: Vec<DomainRecord>) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    let mut keep = Vec::with_capacity(items.len());
    for d in items {
        let domain = match crate::truth_lens::normalize_domain(&d.domain) {
            Ok(x) => x,
            Err(_) => continue, // skip a hand-edited bad line instead of failing the whole file
        };
        let weight = d.trust_weight.clamp(0.0, 10.0);
        sqlx::query(
            "INSERT INTO trusted_domains (domain, source, trust_weight, first_seen_year, blocked, note)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(domain) DO UPDATE SET source = excluded.source, trust_weight = excluded.trust_weight,
                first_seen_year = excluded.first_seen_year, blocked = excluded.blocked, note = excluded.note",
        )
        .bind(&domain)
        .bind(d.source)
        .bind(weight)
        .bind(d.first_seen_year)
        .bind(d.blocked)
        .bind(&d.note)
        .execute(&mut *tx)
        .await?;
        keep.push(domain);
    }
    // Domains removed on another device are removed here too (with their indexed pages).
    let keep: HashSet<String> = keep.into_iter().map(|d| d.to_ascii_lowercase()).collect();
    let base: Vec<String> = get_setting(pool, BASE_DOMAINS).await?.unwrap_or_default();
    for gone in base.iter().filter(|d| !keep.contains(*d)) {
        sqlx::query("DELETE FROM trusted_domains WHERE domain = ?1").bind(gone).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    set_setting(pool, BASE_DOMAINS, &keep.into_iter().collect::<Vec<_>>()).await?;
    Ok(())
}

async fn import_subscriptions(pool: &SqlitePool, items: Vec<SubscriptionRecord>) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    let mut keep = HashSet::new();
    for s in items {
        if uuid::Uuid::parse_str(&s.id).is_err() || s.currency.len() != 3 {
            continue;
        }
        sqlx::query(
            "INSERT INTO subscriptions (id, service_name, login_url, billing_url, username_hint, amount_minor, currency,
                billing_cycle, next_renewal, script_id, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET service_name = excluded.service_name, login_url = excluded.login_url,
                billing_url = excluded.billing_url, username_hint = excluded.username_hint,
                amount_minor = excluded.amount_minor, currency = excluded.currency,
                billing_cycle = excluded.billing_cycle, next_renewal = excluded.next_renewal,
                script_id = excluded.script_id,
                -- a job in flight on this device owns the status until it finishes
                status = CASE WHEN subscriptions.status = 'cancel_pending' THEN subscriptions.status ELSE excluded.status END,
                updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')",
        )
        .bind(&s.id)
        .bind(&s.service_name)
        .bind(&s.login_url)
        .bind(&s.billing_url)
        .bind(&s.username_hint)
        .bind(s.amount_minor.filter(|a| *a >= 0))
        .bind(&s.currency)
        .bind(s.billing_cycle)
        .bind(s.next_renewal)
        .bind(&s.script_id)
        .bind(s.status)
        .execute(&mut *tx)
        .await?;
        keep.insert(s.id);
    }
    let base: Vec<String> = get_setting(pool, BASE_SUBS).await?.unwrap_or_default();
    for gone in base.iter().filter(|id| !keep.contains(*id)) {
        // a job in flight on this device keeps its subscription alive
        sqlx::query(
            "DELETE FROM subscriptions WHERE id = ?1 AND id NOT IN
               (SELECT subscription_id FROM cancellation_jobs WHERE status IN ('queued','running','needs_user'))",
        )
        .bind(gone)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    set_setting(pool, BASE_SUBS, &keep.into_iter().collect::<Vec<_>>()).await?;
    Ok(())
}

/// The ledger is append-only, so import is a union: entries are matched on
/// (service, amount, currency, created_at) because job ids are per-device.
async fn import_savings(pool: &SqlitePool, items: Vec<SavingsRecord>) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    for e in items {
        if e.currency.len() != 3 || e.amount_minor < 0 || e.saved_minor < 0 || e.cycles_per_year < 0 {
            continue;
        }
        let created = e.created_at.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let (exists,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM savings_ledger WHERE service_name = ?1 AND amount_minor = ?2 AND currency = ?3 AND created_at = ?4",
        )
        .bind(&e.service_name)
        .bind(e.amount_minor)
        .bind(&e.currency)
        .bind(&created)
        .fetch_one(&mut *tx)
        .await?;
        if exists > 0 {
            continue;
        }
        sqlx::query(
            "INSERT INTO savings_ledger (subscription_id, job_id, service_name, amount_minor, currency, cycles_per_year, saved_minor, created_at)
             VALUES ((SELECT id FROM subscriptions WHERE id = ?1), NULL, ?2, ?3, ?4, ?5, ?6, ?7)",
        )
        .bind(&e.subscription_id)
        .bind(&e.service_name)
        .bind(e.amount_minor)
        .bind(&e.currency)
        .bind(e.cycles_per_year)
        .bind(e.saved_minor)
        .bind(&created)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn import_settings(pool: &SqlitePool, items: Vec<SettingRecord>) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    for s in items {
        if DEVICE_LOCAL_SETTINGS.contains(&s.key.as_str()) || s.key.len() > 64 {
            continue;
        }
        sqlx::query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(&s.key)
            .bind(serde_json::to_string(&s.value)?)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Settings helpers (typed JSON values in the settings table)
// ---------------------------------------------------------------------------

pub async fn get_setting<T: DeserializeOwned>(pool: &SqlitePool, key: &str) -> AppResult<Option<T>> {
    let row: Option<(String,)> = sqlx::query_as("SELECT value FROM settings WHERE key = ?1").bind(key).fetch_optional(pool).await?;
    Ok(row.and_then(|(v,)| serde_json::from_str(&v).ok()))
}

pub async fn set_setting<T: Serialize>(pool: &SqlitePool, key: &str, value: &T) -> AppResult<()> {
    sqlx::query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key)
        .bind(serde_json::to_string(value)?)
        .execute(pool)
        .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Notes: plain Markdown files, no DB copy at all
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct NoteMeta {
    pub name: String,
    pub modified: Option<DateTime<Utc>>,
    pub bytes: u64,
}

/// "Groceries" -> "Groceries.md". Rejects anything that could leave the notes dir.
pub fn note_file_name(name: &str) -> AppResult<String> {
    let base = name.trim().trim_end_matches(".md").trim();
    let ok = !base.is_empty()
        && base.len() <= 120
        && !base.starts_with('.')
        && base.chars().all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.' | '(' | ')'));
    if !ok {
        return Err(AppError::Invalid("note names may use letters, digits, spaces and - _ . ( )".into()));
    }
    Ok(format!("{base}.md"))
}

pub fn list_notes(dir: &Path) -> AppResult<Vec<NoteMeta>> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') || path.extension().is_none_or(|e| e != "md") {
            continue;
        }
        let meta = entry.metadata().ok();
        out.push(NoteMeta {
            name: name.trim_end_matches(".md").to_owned(),
            modified: meta.as_ref().and_then(|m| m.modified().ok()).map(DateTime::<Utc>::from),
            bytes: meta.map(|m| m.len()).unwrap_or(0),
        });
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

pub fn read_note(dir: &Path, name: &str) -> AppResult<String> {
    let path = dir.join(note_file_name(name)?);
    std::fs::read_to_string(&path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => AppError::NotFound(format!("note {name}")),
        _ => e.into(),
    })
}

pub fn write_note(dir: &Path, name: &str, body: &str) -> AppResult<NoteMeta> {
    if body.len() > 5 * 1024 * 1024 {
        return Err(AppError::Invalid("note is larger than 5 MB".into()));
    }
    let file = note_file_name(name)?;
    atomic_write(&dir.join(&file), body.as_bytes())?;
    Ok(NoteMeta { name: file.trim_end_matches(".md").to_owned(), modified: Some(Utc::now()), bytes: body.len() as u64 })
}

pub fn delete_note(dir: &Path, name: &str) -> AppResult<()> {
    let path = dir.join(note_file_name(name)?);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn temp_pool() -> anyhow::Result<(SqlitePool, PathBuf)> {
        let root = std::env::temp_dir().join(format!("sov-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let pool = crate::db::connect(&root.join("db.sqlite")).await?;
        Ok((pool, root))
    }

    #[tokio::test]
    async fn round_trip_between_two_devices() -> anyhow::Result<()> {
        let (a, root_a) = temp_pool().await?;
        let (b, root_b) = temp_pool().await?;
        let shared = root_a.join("iCloud-Sovereign");

        // Device A: change state and export.
        let lib_a = Library::open(a.clone(), shared.clone()).await?;
        sqlx::query("UPDATE trusted_domains SET blocked = 1 WHERE domain = 'reddit.com'").execute(&a).await?;
        sqlx::query("INSERT INTO trusted_domains (domain, source, trust_weight) VALUES ('blog.example.org', 'user', 3.0)").execute(&a).await?;
        sqlx::query("DELETE FROM trusted_domains WHERE domain = 'lobste.rs'").execute(&a).await?;
        sqlx::query("INSERT INTO subscriptions (id, service_name, login_url, amount_minor) VALUES ('6f1c0b2e-8a43-4c4b-9d55-1d3f6a2b7c90', 'Gym', 'https://gym.example', 2500)").execute(&a).await?;
        sqlx::query("INSERT INTO savings_ledger (service_name, amount_minor, currency, cycles_per_year, saved_minor, created_at) VALUES ('Old', 500, 'USD', 12, 6000, '2026-11-01T10:00:00Z')").execute(&a).await?;
        set_setting(&a, "focus.enabled", &true).await?;
        lib_a.export().await?;
        assert!(!std::fs::read_to_string(shared.join(SUBS_FILE))?.contains("password"));

        // Device B points at the same folder: files win.
        let lib_b = Library::open(b.clone(), root_b.join("unused")).await?;
        lib_b.move_to(shared.clone()).await?;
        let (blocked,): (bool,) = sqlx::query_as("SELECT blocked FROM trusted_domains WHERE domain = 'reddit.com'").fetch_one(&b).await?;
        assert!(blocked);
        let (w,): (f64,) = sqlx::query_as("SELECT trust_weight FROM trusted_domains WHERE domain = 'blog.example.org'").fetch_one(&b).await?;
        assert!((w - 3.0).abs() < f64::EPSILON);
        let (gone,): (i64,) = sqlx::query_as("SELECT count(*) FROM trusted_domains WHERE domain = 'lobste.rs'").fetch_one(&b).await?;
        assert_eq!(gone, 0);
        let (subs,): (i64,) = sqlx::query_as("SELECT count(*) FROM subscriptions WHERE amount_minor = 2500").fetch_one(&b).await?;
        assert_eq!(subs, 1);
        assert_eq!(get_setting::<bool>(&b, "focus.enabled").await?, Some(true));
        // device-local key never crosses over
        let lib_dir: Option<String> = get_setting(&b, SETTING_LIBRARY_DIR).await?;
        assert_eq!(lib_dir.as_deref(), Some(shared.to_string_lossy().as_ref()));

        // Ledger is a union and importing twice adds nothing.
        lib_b.import_changed(true).await?;
        lib_b.import_changed(true).await?;
        let (n,): (i64,) = sqlx::query_as("SELECT count(*) FROM savings_ledger").fetch_one(&b).await?;
        assert_eq!(n, 1);

        // A domain the native host added straight into B's DB survives a startup import.
        sqlx::query("INSERT INTO trusted_domains (domain, source) VALUES ('host-added.example', 'user')").execute(&b).await?;
        lib_b.import_changed(true).await?;
        let (kept,): (i64,) = sqlx::query_as("SELECT count(*) FROM trusted_domains WHERE domain = 'host-added.example'").fetch_one(&b).await?;
        assert_eq!(kept, 1);

        // Unchanged files are skipped on a non-forced import.
        assert!(lib_b.import_changed(false).await?.files.is_empty());

        let _ = std::fs::remove_dir_all(root_a);
        let _ = std::fs::remove_dir_all(root_b);
        Ok(())
    }

    #[tokio::test]
    async fn moving_the_library_brings_notes_and_vault_files() -> anyhow::Result<()> {
        let (pool, root) = temp_pool().await?;
        let lib = Library::open(pool.clone(), root.join("Local")).await?;
        write_note(&lib.notes_dir(), "Plan", "# plan\n")?;
        let filed = lib.dir().join("Vault/Receipt/2026/2026-03-01_Receipt_USD9.99.pdf");
        std::fs::create_dir_all(filed.parent().ok_or_else(|| anyhow::anyhow!("parent"))?)?;
        std::fs::write(&filed, b"%PDF")?;
        sqlx::query("INSERT INTO vault_documents (sha256, original_name, stored_path, mime, status) VALUES ('s', 'r.pdf', ?1, 'application/pdf', 'filed')")
            .bind(filed.to_string_lossy().as_ref())
            .execute(&pool)
            .await?;

        // The destination already has a note from another computer: it must win.
        let cloud = root.join("iCloud/Sovereign");
        std::fs::create_dir_all(cloud.join(NOTES_DIR))?;
        std::fs::write(cloud.join("notes/Plan.md"), "# other computer\n")?;
        std::fs::write(cloud.join("notes/Shopping.md"), "milk\n")?;

        assert!(lib.move_to(lib.dir().join("inside")).await.is_err(), "no library inside itself");
        lib.move_to(cloud.clone()).await?;
        assert_eq!(read_note(&lib.notes_dir(), "Plan")?, "# other computer\n");
        assert_eq!(list_notes(&lib.notes_dir())?.len(), 2);
        let (stored,): (String,) = sqlx::query_as("SELECT stored_path FROM vault_documents").fetch_one(&pool).await?;
        assert_eq!(PathBuf::from(&stored), cloud.join("Vault/Receipt/2026/2026-03-01_Receipt_USD9.99.pdf"));
        assert!(Path::new(&stored).is_file());
        assert!(filed.is_file(), "old copy left in place");
        let _ = std::fs::remove_dir_all(root);
        Ok(())
    }

    #[test]
    fn note_names_cannot_escape() {
        assert_eq!(note_file_name("Groceries").ok().as_deref(), Some("Groceries.md"));
        assert_eq!(note_file_name("plan.md").ok().as_deref(), Some("plan.md"));
        for bad in ["../x", "a/b", ".hidden", "", "a\\b", "~/x"] {
            assert!(note_file_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn notes_crud() -> anyhow::Result<()> {
        let dir = std::env::temp_dir().join(format!("sov-notes-{}", uuid::Uuid::new_v4()));
        write_note(&dir, "Todo", "# hi\n")?;
        assert_eq!(read_note(&dir, "Todo")?, "# hi\n");
        assert_eq!(list_notes(&dir)?.len(), 1);
        delete_note(&dir, "Todo")?;
        assert!(list_notes(&dir)?.is_empty());
        let _ = std::fs::remove_dir_all(dir);
        Ok(())
    }
}
