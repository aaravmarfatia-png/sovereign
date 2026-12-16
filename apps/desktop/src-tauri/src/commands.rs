//! Tauri commands exposed to the desktop frontend. Thin wrappers: all logic
//! lives in the pillar modules so the native host can share it.

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::models::{DomainSource, SearchHit, TrustedDomain};
use crate::{truth_lens, AppState};

#[tauri::command]
pub async fn truth_search(state: State<'_, AppState>, q: String, limit: Option<u32>) -> AppResult<Vec<SearchHit>> {
    truth_lens::search(&state.db, &q, limit.unwrap_or(25)).await
}

#[tauri::command]
pub async fn truth_domains(state: State<'_, AppState>) -> AppResult<Vec<TrustedDomain>> {
    truth_lens::list_domains(&state.db).await
}

#[tauri::command]
pub async fn truth_add_domain(state: State<'_, AppState>, domain: String, weight: Option<f64>) -> AppResult<TrustedDomain> {
    let out = truth_lens::add_domain(&state.db, &domain, DomainSource::User, weight).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub async fn truth_set_blocked(state: State<'_, AppState>, id: i64, blocked: bool) -> AppResult<TrustedDomain> {
    let out = truth_lens::set_blocked(&state.db, id, blocked).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub async fn truth_set_weight(state: State<'_, AppState>, id: i64, weight: f64) -> AppResult<TrustedDomain> {
    let out = truth_lens::set_weight(&state.db, id, weight).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub async fn truth_remove_domain(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    truth_lens::remove_domain(&state.db, id).await?;
    state.persist();
    Ok(())
}

/// Where the extension bridge stands, for the settings footer.
#[derive(serde::Serialize)]
#[derive(Clone)]
pub struct BridgeStatus {
    pub host_path: Option<String>,
    pub manifests: Vec<String>,
}

#[tauri::command]
pub fn truth_bridge_status(state: State<'_, AppState>) -> BridgeStatus {
    state.bridge.clone()
}

pub const IMPORT_EVENT: &str = "truth-import";

/// Starts a background import; progress arrives as `truth-import` events.
#[tauri::command]
pub async fn truth_import_start(state: State<'_, AppState>, spec: crate::importer::ImportSpec) -> AppResult<()> {
    import_start(&state, spec).await
}

/// Shared with the browser sidecar (core_rpc).
pub async fn import_start(state: &AppState, spec: crate::importer::ImportSpec) -> AppResult<()> {
    crate::license::require(&state.db, crate::license::Feature::TruthImport).await?;

    let token = tokio_util::sync::CancellationToken::new();
    {
        let mut slot = state.import.lock().map_err(|_| AppError::Invalid("import lock poisoned".into()))?;
        if slot.as_ref().is_some_and(|t| !t.is_cancelled()) {
            return Err(AppError::Invalid("an import is already running".into()));
        }
        *slot = Some(token.clone());
    }
    let (db, http, sink) = (state.db.clone(), state.http.clone(), state.emit.clone());
    tauri::async_runtime::spawn(async move {
        let emit = |p: &crate::importer::ImportProgress| match serde_json::to_value(p) {
            Ok(v) => sink(IMPORT_EVENT, v),
            Err(e) => tracing::warn!(error = %e, "serialize import progress"),
        };
        let summary = crate::importer::run(&db, &http, spec, token.clone(), emit).await;
        tracing::info!(?summary, "import finished");
        token.cancel(); // marks the slot free
    });
    Ok(())
}

#[tauri::command]
pub fn truth_import_cancel(state: State<'_, AppState>) -> AppResult<()> {
    let slot = state.import.lock().map_err(|_| AppError::Invalid("import lock poisoned".into()))?;
    if let Some(t) = slot.as_ref() {
        t.cancel();
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// SubKill
// ---------------------------------------------------------------------------

pub const SUBKILL_EVENT: &str = "subkill-job";

use crate::models::{CancellationJob, LedgerEntry, NewSubscription, SavingsTotal, Subscription, SubscriptionView};
use crate::subkill;

#[tauri::command]
pub async fn subkill_list(state: State<'_, AppState>) -> AppResult<Vec<SubscriptionView>> {
    subkill::list(&state.db).await
}

#[tauri::command]
pub async fn subkill_add(state: State<'_, AppState>, sub: NewSubscription) -> AppResult<Subscription> {
    let out = subkill::add_subscription(&state.db, state.subkill.creds.as_ref(), sub).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub async fn subkill_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    subkill::delete_subscription(&state.subkill, &id).await?;
    state.persist();
    Ok(())
}

/// Explicit user action only. `dry_run` finds the cancel button without clicking it;
/// `headed` shows the browser so the user can solve CAPTCHA/2FA.
#[tauri::command]
pub async fn subkill_cancel(state: State<'_, AppState>, id: String, dry_run: bool, headed: bool) -> AppResult<CancellationJob> {
    if !dry_run {
        crate::license::require(&state.db, crate::license::Feature::SubKillLiveCancel).await?;
    }
    subkill::enqueue(&state.subkill, &id, dry_run, headed).await
}

#[tauri::command]
pub async fn subkill_resolve(state: State<'_, AppState>, job_id: i64, cancelled_by_hand: bool) -> AppResult<CancellationJob> {
    let out = subkill::resolve_job(&state.db, job_id, cancelled_by_hand).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub async fn subkill_jobs(state: State<'_, AppState>, id: String) -> AppResult<Vec<CancellationJob>> {
    subkill::jobs_for(&state.db, &id).await
}

#[derive(serde::Serialize)]
pub struct Savings {
    pub totals: Vec<SavingsTotal>,
    pub entries: Vec<LedgerEntry>,
}

#[tauri::command]
pub async fn subkill_savings(state: State<'_, AppState>) -> AppResult<Savings> {
    let (totals, entries) = subkill::savings(&state.db).await?;
    Ok(Savings { totals, entries })
}

#[tauri::command]
pub async fn subkill_set_credentials(state: State<'_, AppState>, id: String, username: String, password: secrecy::SecretString) -> AppResult<Subscription> {
    let out = subkill::set_credentials(&state.db, state.subkill.creds.as_ref(), &id, &username, password).await?;
    state.persist();
    Ok(out)
}

#[tauri::command]
pub fn subkill_has_credentials(state: State<'_, AppState>, id: String) -> AppResult<bool> {
    subkill::has_credentials(state.subkill.creds.as_ref(), &id)
}

/// Site scripts the runner knows (mirrors services/subkill-runner/src/registry.ts).
#[tauri::command]
pub fn subkill_scripts() -> Vec<(&'static str, &'static str)> {
    vec![("generic", "Generic (auto-detect)"), ("nyt", "The New York Times")]
}

// ---------------------------------------------------------------------------
// Local-first library (F-03) and notes
// ---------------------------------------------------------------------------

pub const LIBRARY_EVENT: &str = "library-changed";

use crate::sync;

#[derive(serde::Serialize)]
pub struct LibraryInfo {
    pub dir: String,
    pub watching: bool,
    /// Heuristic hint for the UI: is the folder inside a known sync client?
    pub synced_by: Option<&'static str>,
}

fn synced_by(dir: &std::path::Path) -> Option<&'static str> {
    let s = dir.to_string_lossy().to_ascii_lowercase();
    if s.contains("mobile documents") || s.contains("icloud") {
        Some("iCloud Drive")
    } else if s.contains("dropbox") {
        Some("Dropbox")
    } else if s.contains("onedrive") {
        Some("OneDrive")
    } else if s.contains("google drive") || s.contains("googledrive") {
        Some("Google Drive")
    } else {
        None
    }
}

#[tauri::command]
pub fn library_info(state: State<'_, AppState>) -> LibraryInfo {
    info(&state)
}

pub fn info(state: &AppState) -> LibraryInfo {
    let dir = state.library.dir();
    let watching = state.watcher.lock().map(|w| w.is_some()).unwrap_or(false);
    LibraryInfo { synced_by: synced_by(&dir), dir: dir.display().to_string(), watching }
}

/// Moves the library into `dir` (chosen with the native folder picker).
#[tauri::command]
pub async fn library_move(state: State<'_, AppState>, dir: String) -> AppResult<LibraryInfo> {
    move_library(&state, dir).await
}

/// Shared with the browser sidecar (core_rpc).
pub async fn move_library(state: &AppState, dir: String) -> AppResult<LibraryInfo> {
    crate::license::require(&state.db, crate::license::Feature::LibrarySync).await?;
    let path = std::path::PathBuf::from(&dir);
    // Keep the folder tidy: a "Sovereign" subfolder unless the user picked one.
    let path = if path.file_name().is_some_and(|n| n == "Sovereign") { path } else { path.join("Sovereign") };
    {
        let mut w = state.watcher.lock().map_err(|_| AppError::Invalid("watcher lock poisoned".into()))?;
        *w = None; // stop watching the old folder first
    }
    state.library.move_to(path).await?;
    if let Err(e) = state.vault.rescan().await {
        tracing::warn!(error = %e, "vault rescan after move");
    }
    let watcher = crate::core::start_watcher(state.emit.clone(), &state.library, &state.vault);
    {
        let mut w = state.watcher.lock().map_err(|_| AppError::Invalid("watcher lock poisoned".into()))?;
        *w = watcher;
    }
    Ok(info(state))
}

#[tauri::command]
pub async fn library_export(state: State<'_, AppState>) -> AppResult<()> {
    state.library.export().await
}

#[tauri::command]
pub fn notes_list(state: State<'_, AppState>) -> AppResult<Vec<sync::NoteMeta>> {
    sync::list_notes(&state.library.notes_dir())
}

#[tauri::command]
pub fn notes_read(state: State<'_, AppState>, name: String) -> AppResult<String> {
    sync::read_note(&state.library.notes_dir(), &name)
}

#[tauri::command]
pub fn notes_write(state: State<'_, AppState>, name: String, body: String) -> AppResult<sync::NoteMeta> {
    sync::write_note(&state.library.notes_dir(), &name, &body)
}

#[tauri::command]
pub fn notes_delete(state: State<'_, AppState>, name: String) -> AppResult<()> {
    sync::delete_note(&state.library.notes_dir(), &name)
}

// ---------------------------------------------------------------------------
// Life Vault (F-05)
// ---------------------------------------------------------------------------

pub const VAULT_EVENT: &str = "vault-doc";

use crate::models::VaultDocument;
use crate::vault::{DocEdit, Source, VaultStatus};

#[tauri::command]
pub async fn vault_status(state: State<'_, AppState>) -> AppResult<VaultStatus> {
    state.vault.status().await
}

#[tauri::command]
pub async fn vault_list(state: State<'_, AppState>, q: Option<String>, limit: Option<u32>) -> AppResult<Vec<VaultDocument>> {
    state.vault.list(q.as_deref(), limit.unwrap_or(500)).await
}

#[tauri::command]
pub async fn vault_text(state: State<'_, AppState>, id: i64) -> AppResult<String> {
    state.vault.text(id).await
}

/// Paths come from the window's native drag-drop event. Files are copied; originals stay put.
#[tauri::command]
pub async fn vault_ingest(state: State<'_, AppState>, paths: Vec<String>) -> AppResult<usize> {
    crate::license::require(&state.db, crate::license::Feature::VaultAutoFile).await?;
    if paths.len() > 1000 {
        return Err(AppError::Invalid("drop at most 1000 files at once".into()));
    }
    let paths = paths.into_iter().map(std::path::PathBuf::from).filter(|p| p.is_absolute()).collect();
    Ok(state.vault.enqueue(paths, Source::Copy))
}

#[tauri::command]
pub async fn vault_update(state: State<'_, AppState>, id: i64, edit: DocEdit) -> AppResult<VaultDocument> {
    state.vault.update(id, edit).await
}

#[tauri::command]
pub async fn vault_forget(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    state.vault.forget(id).await
}

/// Shows the filed document in Finder / Explorer. Only paths inside the vault.
#[tauri::command]
pub async fn vault_reveal(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    let doc = state.vault.get(id).await?;
    let path = std::path::PathBuf::from(&doc.stored_path);
    if !path.starts_with(state.vault.dir()) {
        return Err(AppError::Invalid("document is outside the vault".into()));
    }
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| AppError::Invalid(format!("cannot reveal: {e}")))
}

#[tauri::command]
pub async fn vault_rescan(state: State<'_, AppState>) -> AppResult<usize> {
    state.vault.rescan().await
}

// ---------------------------------------------------------------------------
// License (offline Ed25519 keys)
// ---------------------------------------------------------------------------

use crate::license::{self, License, LicenseStatus};

#[tauri::command]
pub async fn license_status(state: State<'_, AppState>) -> AppResult<LicenseStatus> {
    license::status(&state.db, chrono::Utc::now()).await
}

#[tauri::command]
pub async fn license_activate(state: State<'_, AppState>, key: String) -> AppResult<License> {
    let lic = license::activate(&state.db, &key).await?;
    state.persist();
    Ok(lic)
}

#[tauri::command]
pub async fn license_remove(state: State<'_, AppState>) -> AppResult<()> {
    license::remove(&state.db).await?;
    state.persist();
    Ok(())
}
