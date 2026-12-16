// Pillar modules beyond Truth Lens are added in later phases.
#![allow(dead_code)]

mod commands;
pub mod credentials;
pub mod db;
pub mod error;
pub mod extract;
pub mod importer;
pub mod license;
pub mod models;
pub mod native_host;
pub mod subkill;
pub mod sync;
mod text;
pub mod truth_lens;
pub mod vault;

use sqlx::SqlitePool;
use tauri::Manager;
use tracing_subscriber::EnvFilter;

use crate::commands::BridgeStatus;
use crate::credentials::CredentialStore;

/// Must match `identifier` in tauri.conf.json (the native host derives the DB path from it).
pub const APP_IDENTIFIER: &str = "app.sovereign.desktop";

/// Shared state injected into every command via `tauri::State<AppState>`.
pub struct AppState {
    pub db: SqlitePool,
    pub creds: CredentialStore,
    pub bridge: BridgeStatus,
    pub http: reqwest::Client,
    /// Cancellation handle of the running import, if any (one at a time).
    pub import: std::sync::Mutex<Option<tokio_util::sync::CancellationToken>>,
    pub subkill: subkill::Runtime,
    pub library: sync::Library,
    pub vault: vault::Vault,
    /// Keeps the library folder watcher alive; replaced when the folder moves.
    pub watcher: std::sync::Mutex<Option<sync::Watcher>>,
}

impl AppState {
    /// Writes synced state back to the library files in the background, so
    /// the command that changed it returns without waiting on disk.
    pub fn persist(&self) {
        let lib = self.library.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = lib.export().await {
                tracing::warn!(error = %e, "library export failed");
            }
        });
    }
}

/// Starts watching the library folder; changes from other devices are imported
/// and announced to the UI as `library-changed`.
pub fn start_watcher(app: &tauri::AppHandle, lib: &sync::Library, vault: &vault::Vault) -> Option<sync::Watcher> {
    let handle = app.clone();
    let vault = vault.clone();
    let on_change: std::sync::Arc<dyn Fn(sync::ImportReport, bool, Vec<std::path::PathBuf>) + Send + Sync> =
        std::sync::Arc::new(move |report, notes, inbox| {
            use tauri::Emitter;
            if !inbox.is_empty() {
                vault.enqueue(inbox, vault::Source::Move);
            }
            if report.files.is_empty() && !notes {
                return;
            }
            let payload = serde_json::json!({ "files": report.files, "notes": notes });
            if let Err(e) = handle.emit(commands::LIBRARY_EVENT, payload) {
                tracing::warn!(error = %e, "emit library change");
            }
        });
    match lib.watch(on_change) {
        Ok(w) => Some(w),
        Err(e) => {
            tracing::warn!(error = %e, "library watcher not running; changes from other devices load on restart");
            None
        }
    }
}

/// Path of a sidecar that Tauri placed next to our executable.
fn sidecar_path(name: &str) -> std::io::Result<std::path::PathBuf> {
    let file = if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
    Ok(std::env::current_exe()?.with_file_name(file))
}

/// Registers the native host next to our own executable (cargo builds the
/// sovereign-host bin there in dev, and the bundler ships every bin of the crate). Failure is
/// logged, not fatal: the app works without the extension.
fn register_native_host() -> BridgeStatus {
    let name = if cfg!(windows) { "sovereign-host.exe" } else { "sovereign-host" };
    let host = match std::env::current_exe() {
        Ok(exe) => exe.with_file_name(name),
        Err(e) => {
            tracing::warn!(error = %e, "cannot locate own executable");
            return BridgeStatus { host_path: None, manifests: Vec::new() };
        }
    };
    if !host.is_file() {
        tracing::warn!(path = %host.display(), "native host binary missing; extension bridge disabled");
        return BridgeStatus { host_path: None, manifests: Vec::new() };
    }
    let manifests = match native_host::install_manifests(&host) {
        Ok(written) => written.iter().map(|p| p.display().to_string()).collect(),
        Err(e) => {
            tracing::warn!(error = %e, "could not register native messaging host");
            Vec::new()
        }
    };
    BridgeStatus { host_path: Some(host.display().to_string()), manifests }
}

pub fn run() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("sovereign=info,sovereign_lib=info")),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join(db::DB_FILE);
            if Some(&db_path) != db::default_db_path().as_ref() {
                tracing::warn!(path = %db_path.display(), "app data dir differs from native host's; extension search will not find this DB");
            }
            let pool = tauri::async_runtime::block_on(db::connect(&db_path))?;
            tracing::info!(path = %db_path.display(), "database ready");
            let bridge = register_native_host();

            let interrupted = tauri::async_runtime::block_on(subkill::recover_interrupted(&pool))?;
            if interrupted > 0 {
                tracing::warn!(interrupted, "marked interrupted SubKill jobs as failed");
            }
            let creds = CredentialStore::default();
            let subkill_rt = subkill::Runtime {
                pool: pool.clone(),
                creds: std::sync::Arc::new(creds.clone()),
                runner: sidecar_path("subkill-runner")?,
                runner_script: app
                    .path()
                    .resource_dir()
                    .ok()
                    .map(|d| d.join("subkill-runner-app").join("runner.mjs"))
                    .filter(|p| p.is_file()),
                data_dir: data_dir.join("subkill"),
                wake: std::sync::Arc::new(tokio::sync::Notify::new()),
            };
            let library = tauri::async_runtime::block_on(sync::Library::open(pool.clone(), data_dir.join("Library")))?;
            tracing::info!(path = %library.dir().display(), "library ready");
            let vault_handle = app.handle().clone();
            let vault = vault::Vault::start(pool.clone(), library.clone(), std::sync::Arc::new(move |doc| {
                use tauri::Emitter;
                if let Err(e) = vault_handle.emit(commands::VAULT_EVENT, doc) {
                    tracing::warn!(error = %e, "emit vault doc");
                }
            }));
            let rescan = vault.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = rescan.rescan().await {
                    tracing::warn!(error = %e, "vault rescan failed");
                }
            });
            let watcher = start_watcher(app.handle(), &library, &vault);

            let handle = app.handle().clone();
            let export_lib = library.clone();
            let listener: subkill::JobListener = std::sync::Arc::new(move |job| {
                use tauri::Emitter;
                if let Err(e) = handle.emit(commands::SUBKILL_EVENT, job) {
                    tracing::warn!(error = %e, "emit subkill job");
                }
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

            app.manage(AppState {
                db: pool,
                creds,
                bridge,
                http: importer::http_client()?,
                import: std::sync::Mutex::new(None),
                subkill: subkill_rt,
                library,
                vault,
                watcher: std::sync::Mutex::new(watcher),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::truth_search,
            commands::truth_domains,
            commands::truth_add_domain,
            commands::truth_set_blocked,
            commands::truth_set_weight,
            commands::truth_remove_domain,
            commands::truth_bridge_status,
            commands::truth_import_start,
            commands::truth_import_cancel,
            commands::subkill_list,
            commands::subkill_add,
            commands::subkill_delete,
            commands::subkill_cancel,
            commands::subkill_resolve,
            commands::subkill_jobs,
            commands::subkill_savings,
            commands::subkill_scripts,
            commands::subkill_set_credentials,
            commands::subkill_has_credentials,
            commands::library_info,
            commands::library_move,
            commands::library_export,
            commands::notes_list,
            commands::notes_read,
            commands::notes_write,
            commands::notes_delete,
            commands::vault_status,
            commands::vault_list,
            commands::vault_text,
            commands::vault_ingest,
            commands::vault_update,
            commands::vault_forget,
            commands::vault_reveal,
            commands::vault_rescan,
            commands::license_status,
            commands::license_activate,
            commands::license_remove,
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}
