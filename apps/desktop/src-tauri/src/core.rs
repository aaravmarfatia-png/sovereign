//! Boots the Sovereign core (database, SubKill worker, library, vault) without
//! any UI. Shared by the Tauri desktop app and the `sovereign-core` sidecar that
//! the Sovereign browser (apps/browser) talks to, so both run the same code.

use std::path::PathBuf;
use std::sync::Arc;

use crate::commands::BridgeStatus;
use crate::credentials::CredentialStore;
use crate::{commands, db, importer, models, subkill, sync, vault, AppState};

/// Pushes an event to whatever UI is attached (Tauri `emit`, or a stdout frame).
pub type Emit = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

/// Shown when another Sovereign process already owns the data folder.
pub const ALREADY_OPEN: &str = "Sovereign is already open (the desktop app or Sovereign Browser). Close it first: both share one library and must not run their workers twice.";

/// Holds an exclusive lock on `data_dir/.lock` for the life of the process, so
/// the desktop app and the browser never run two SubKill queues, vault inboxes
/// or library watchers over the same data. The native host doesn't boot and
/// isn't affected.
fn lock_data_dir(data_dir: &std::path::Path) -> anyhow::Result<std::fs::File> {
    let f = std::fs::OpenOptions::new().create(true).write(true).truncate(false).open(data_dir.join(".lock"))?;
    match f.try_lock() {
        Ok(()) => Ok(f),
        Err(std::fs::TryLockError::WouldBlock) => Err(anyhow::anyhow!(ALREADY_OPEN)),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

pub struct BootOptions {
    pub data_dir: PathBuf,
    /// SubKill runner executable (sidecar or the official Node binary).
    pub runner: PathBuf,
    /// Release builds: `runner.mjs`, passed to `runner` as argv[1].
    pub runner_script: Option<PathBuf>,
    pub bridge: BridgeStatus,
    pub emit: Emit,
}

fn emit_json<T: serde::Serialize>(emit: &Emit, name: &str, value: &T) {
    match serde_json::to_value(value) {
        Ok(v) => emit(name, v),
        Err(e) => tracing::warn!(error = %e, event = name, "serialize event"),
    }
}

/// Opens everything and starts the background workers. Must run inside the
/// tauri async runtime (`tauri::async_runtime::block_on`), which the workers use.
pub async fn boot(opts: BootOptions) -> anyhow::Result<AppState> {
    let BootOptions { data_dir, runner, runner_script, bridge, emit } = opts;
    std::fs::create_dir_all(&data_dir)?;
    let lock = lock_data_dir(&data_dir)?;
    let db_path = data_dir.join(db::DB_FILE);
    if Some(&db_path) != db::default_db_path().as_ref() {
        tracing::warn!(path = %db_path.display(), "data dir differs from native host's; extension search will not find this DB");
    }
    let pool = db::connect(&db_path).await?;
    tracing::info!(path = %db_path.display(), "database ready");

    let interrupted = subkill::recover_interrupted(&pool).await?;
    if interrupted > 0 {
        tracing::warn!(interrupted, "marked interrupted SubKill jobs as failed");
    }
    let creds = CredentialStore::default();
    let subkill_rt = subkill::Runtime {
        pool: pool.clone(),
        creds: Arc::new(creds.clone()),
        runner,
        runner_script,
        data_dir: data_dir.join("subkill"),
        wake: Arc::new(tokio::sync::Notify::new()),
    };
    let library = sync::Library::open(pool.clone(), data_dir.join("Library")).await?;
    tracing::info!(path = %library.dir().display(), "library ready");

    let vault_emit = emit.clone();
    let vault = vault::Vault::start(
        pool.clone(),
        library.clone(),
        Arc::new(move |doc| emit_json(&vault_emit, commands::VAULT_EVENT, doc)),
    );
    let rescan = vault.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = rescan.rescan().await {
            tracing::warn!(error = %e, "vault rescan failed");
        }
    });
    let watcher = start_watcher(emit.clone(), &library, &vault);

    let job_emit = emit.clone();
    let export_lib = library.clone();
    let listener: subkill::JobListener = Arc::new(move |job| {
        emit_json(&job_emit, commands::SUBKILL_EVENT, job);
        if matches!(job.status, models::JobStatus::Succeeded | models::JobStatus::Failed | models::JobStatus::NeedsUser) {
            let lib = export_lib.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = lib.export().await {
                    tracing::warn!(error = %e, "library export failed");
                }
            });
        }
    });
    tauri::async_runtime::spawn(subkill::worker(subkill_rt.clone(), listener));

    Ok(AppState {
        db: pool,
        creds,
        bridge,
        http: importer::http_client()?,
        import: std::sync::Mutex::new(None),
        subkill: subkill_rt,
        library,
        vault,
        watcher: std::sync::Mutex::new(watcher),
        emit,
        _lock: lock,
    })
}

/// Starts watching the library folder; changes from other devices are imported
/// and announced to the UI as `library-changed`.
pub fn start_watcher(emit: Emit, lib: &sync::Library, vault: &vault::Vault) -> Option<sync::Watcher> {
    let vault = vault.clone();
    let on_change: Arc<dyn Fn(sync::ImportReport, bool, Vec<PathBuf>) + Send + Sync> =
        Arc::new(move |report, notes, inbox| {
            if !inbox.is_empty() {
                vault.enqueue(inbox, vault::Source::Move);
            }
            if report.files.is_empty() && !notes {
                return;
            }
            emit(commands::LIBRARY_EVENT, serde_json::json!({ "files": report.files, "notes": notes }));
        });
    match lib.watch(on_change) {
        Ok(w) => Some(w),
        Err(e) => {
            tracing::warn!(error = %e, "library watcher not running; changes from other devices load on restart");
            None
        }
    }
}
