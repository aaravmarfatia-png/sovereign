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
    truth_lens::add_domain(&state.db, &domain, DomainSource::User, weight).await
}

#[tauri::command]
pub async fn truth_set_blocked(state: State<'_, AppState>, id: i64, blocked: bool) -> AppResult<TrustedDomain> {
    truth_lens::set_blocked(&state.db, id, blocked).await
}

#[tauri::command]
pub async fn truth_set_weight(state: State<'_, AppState>, id: i64, weight: f64) -> AppResult<TrustedDomain> {
    truth_lens::set_weight(&state.db, id, weight).await
}

#[tauri::command]
pub async fn truth_remove_domain(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    truth_lens::remove_domain(&state.db, id).await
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
pub fn truth_import_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    spec: crate::importer::ImportSpec,
) -> AppResult<()> {
    use tauri::{Emitter, Manager};

    let token = tokio_util::sync::CancellationToken::new();
    {
        let mut slot = state.import.lock().map_err(|_| AppError::Invalid("import lock poisoned".into()))?;
        if slot.as_ref().is_some_and(|t| !t.is_cancelled()) {
            return Err(AppError::Invalid("an import is already running".into()));
        }
        *slot = Some(token.clone());
    }
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let emit = |p: &crate::importer::ImportProgress| {
            if let Err(e) = app.emit(IMPORT_EVENT, p) {
                tracing::warn!(error = %e, "emit import progress");
            }
        };
        let summary = crate::importer::run(&state.db, &state.http, spec, token.clone(), emit).await;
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
    subkill::add_subscription(&state.db, state.subkill.creds.as_ref(), sub).await
}

#[tauri::command]
pub async fn subkill_delete(state: State<'_, AppState>, id: String) -> AppResult<()> {
    subkill::delete_subscription(&state.subkill, &id).await
}

/// Explicit user action only. `dry_run` finds the cancel button without clicking it;
/// `headed` shows the browser so the user can solve CAPTCHA/2FA.
#[tauri::command]
pub async fn subkill_cancel(state: State<'_, AppState>, id: String, dry_run: bool, headed: bool) -> AppResult<CancellationJob> {
    subkill::enqueue(&state.subkill, &id, dry_run, headed).await
}

#[tauri::command]
pub async fn subkill_resolve(state: State<'_, AppState>, job_id: i64, cancelled_by_hand: bool) -> AppResult<CancellationJob> {
    subkill::resolve_job(&state.db, job_id, cancelled_by_hand).await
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

/// Site scripts the runner knows (mirrors services/subkill-runner/src/registry.ts).
#[tauri::command]
pub fn subkill_scripts() -> Vec<(&'static str, &'static str)> {
    vec![("generic", "Generic (auto-detect)"), ("nyt", "The New York Times")]
}
