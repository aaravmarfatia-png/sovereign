//! Pillar II: SubKill. Subscriptions, the cancellation job queue, the runner
//! sidecar (services/subkill-runner) and the local money-saved ledger.
//!
//! Safety rules enforced here:
//! * Jobs are only created by an explicit user action (`enqueue`); there are
//!   no automatic retries.
//! * One job runs at a time; a job left `running` by a crash is marked failed
//!   on startup so the one-live-job index can't block a subscription forever.
//! * The credential is read from the keychain just before the run, written to
//!   the runner's stdin (never argv/env), and zeroized.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use sqlx::SqlitePool;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Notify;
use zeroize::Zeroize;

use crate::credentials::{Credential, CredentialStore};
use crate::error::{AppError, AppResult};
use crate::models::{
    BillingCycle, CancellationJob, JobStatus, LedgerEntry, NewSubscription, SavingsTotal, Subscription,
    SubscriptionStatus, SubscriptionView,
};

const HEADLESS_TIMEOUT: Duration = Duration::from_secs(180);
const HEADED_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Where credentials come from. The app uses the OS keychain; tests use a map.
pub trait CredentialSource: Send + Sync {
    fn get(&self, subscription_id: &str) -> AppResult<Credential>;
    fn put(&self, subscription_id: &str, cred: &Credential) -> AppResult<()>;
    fn delete(&self, subscription_id: &str) -> AppResult<()>;
}

impl CredentialSource for CredentialStore {
    fn get(&self, id: &str) -> AppResult<Credential> {
        CredentialStore::get(self, id)
    }
    fn put(&self, id: &str, cred: &Credential) -> AppResult<()> {
        CredentialStore::put(self, id, cred)
    }
    fn delete(&self, id: &str) -> AppResult<()> {
        CredentialStore::delete(self, id)
    }
}

pub type JobListener = Arc<dyn Fn(&CancellationJob) + Send + Sync>;

/// Everything the worker needs; cheap to clone.
#[derive(Clone)]
pub struct Runtime {
    pub pool: SqlitePool,
    pub creds: Arc<dyn CredentialSource>,
    /// The runner executable (sidecar next to our own binary).
    pub runner: PathBuf,
    /// Release builds: the bundled `runner.mjs` resource, passed as argv[1] to
    /// the sidecar (which is then the official Node binary).
    pub runner_script: Option<PathBuf>,
    /// `<app data>/subkill`: per-subscription browser profiles and evidence screenshots.
    pub data_dir: PathBuf,
    pub wake: Arc<Notify>,
}

impl Runtime {
    fn profile_dir(&self, sub_id: &str) -> PathBuf {
        self.data_dir.join("profiles").join(sub_id)
    }
    fn evidence_path(&self, job_id: i64) -> PathBuf {
        self.data_dir.join("evidence").join(format!("job-{job_id}.png"))
    }
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

/// "alice@example.com" -> "a***@example.com"; "alice" -> "a***".
pub fn mask_username(u: &str) -> String {
    let (local, domain) = u.split_once('@').map_or((u, None), |(l, d)| (l, Some(d)));
    let first: String = local.chars().take(1).collect();
    match domain {
        Some(d) => format!("{first}***@{d}"),
        None => format!("{first}***"),
    }
}

fn validate_url(u: &str, field: &str) -> AppResult<()> {
    let ok = u.starts_with("https://")
        || u.starts_with("http://127.0.0.1")
        || u.starts_with("http://localhost");
    if !ok || u.len() > 2048 {
        return Err(AppError::Invalid(format!("{field} must be an https URL")));
    }
    Ok(())
}

pub async fn add_subscription(
    pool: &SqlitePool,
    creds: &dyn CredentialSource,
    new: NewSubscription,
) -> AppResult<Subscription> {
    let name = new.service_name.trim();
    if name.is_empty() || name.len() > 120 {
        return Err(AppError::Invalid("service name is required".into()));
    }
    validate_url(&new.login_url, "login URL")?;
    if let Some(b) = new.billing_url.as_deref().filter(|b| !b.is_empty()) {
        validate_url(b, "billing URL")?;
    }
    if new.username.trim().is_empty() || new.password.expose_secret().is_empty() {
        return Err(AppError::Invalid("username and password are required".into()));
    }
    let currency = new.currency.as_deref().unwrap_or("USD").trim().to_ascii_uppercase();
    if currency.len() != 3 || !currency.chars().all(|c| c.is_ascii_alphabetic()) {
        return Err(AppError::Invalid("currency must be a 3-letter code".into()));
    }
    if new.amount_minor.is_some_and(|a| a < 0) {
        return Err(AppError::Invalid("amount cannot be negative".into()));
    }
    let script_id = new.script_id.as_deref().unwrap_or("generic");
    if !script_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') || script_id.len() > 32 {
        return Err(AppError::Invalid("bad script id".into()));
    }

    let id = uuid::Uuid::new_v4().to_string();
    // Keychain first: if it fails there is no orphan row pointing at nothing.
    creds.put(&id, &Credential { username: new.username.trim().to_owned(), password: new.password })?;
    let res = sqlx::query(
        "INSERT INTO subscriptions (id, service_name, login_url, billing_url, username_hint, amount_minor,
            currency, billing_cycle, next_renewal, script_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )
    .bind(&id)
    .bind(name)
    .bind(new.login_url.trim())
    .bind(new.billing_url.as_deref().map(str::trim).filter(|b| !b.is_empty()))
    .bind(mask_username(new.username.trim()))
    .bind(new.amount_minor)
    .bind(&currency)
    .bind(new.billing_cycle.unwrap_or(BillingCycle::Monthly))
    .bind(new.next_renewal)
    .bind(script_id)
    .execute(pool)
    .await;
    if let Err(e) = res {
        let _ = creds.delete(&id);
        return Err(e.into());
    }
    get_subscription(pool, &id).await
}

/// Saves (or replaces) the login for a subscription in this computer's keychain.
/// Needed on a second computer: subscriptions sync, passwords never do.
pub async fn set_credentials(
    pool: &SqlitePool,
    creds: &dyn CredentialSource,
    id: &str,
    username: &str,
    password: SecretString,
) -> AppResult<Subscription> {
    get_subscription(pool, id).await?; // must exist
    let username = username.trim();
    if username.is_empty() || password.expose_secret().is_empty() {
        return Err(AppError::Invalid("username and password are required".into()));
    }
    creds.put(id, &Credential { username: username.to_owned(), password })?;
    sqlx::query("UPDATE subscriptions SET username_hint = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1")
        .bind(id)
        .bind(mask_username(username))
        .execute(pool)
        .await?;
    get_subscription(pool, id).await
}

pub fn has_credentials(creds: &dyn CredentialSource, id: &str) -> AppResult<bool> {
    match creds.get(id) {
        Ok(_) => Ok(true),
        Err(AppError::NotFound(_)) => Ok(false),
        Err(e) => Err(e),
    }
}

pub async fn get_subscription(pool: &SqlitePool, id: &str) -> AppResult<Subscription> {
    sqlx::query_as("SELECT * FROM subscriptions WHERE id = ?1")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("subscription {id}")))
}

pub async fn list(pool: &SqlitePool) -> AppResult<Vec<SubscriptionView>> {
    let subs: Vec<Subscription> =
        sqlx::query_as("SELECT * FROM subscriptions ORDER BY status = 'cancelled', service_name COLLATE NOCASE")
            .fetch_all(pool)
            .await?;
    let jobs: Vec<CancellationJob> = sqlx::query_as(
        "SELECT j.* FROM cancellation_jobs j
         WHERE j.id = (SELECT max(id) FROM cancellation_jobs WHERE subscription_id = j.subscription_id)",
    )
    .fetch_all(pool)
    .await?;
    Ok(subs
        .into_iter()
        .map(|sub| {
            let last_job = jobs.iter().find(|j| j.subscription_id == sub.id).cloned();
            SubscriptionView { sub, last_job }
        })
        .collect())
}

/// Removes the row, its keychain entry and its browser profile. Ledger rows stay.
pub async fn delete_subscription(rt: &Runtime, id: &str) -> AppResult<()> {
    let live: Option<(i64,)> =
        sqlx::query_as("SELECT id FROM cancellation_jobs WHERE subscription_id = ?1 AND status = 'running'")
            .bind(id)
            .fetch_optional(&rt.pool)
            .await?;
    if live.is_some() {
        return Err(AppError::Invalid("a cancellation is running for this subscription".into()));
    }
    let r = sqlx::query("DELETE FROM subscriptions WHERE id = ?1").bind(id).execute(&rt.pool).await?;
    if r.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("subscription {id}")));
    }
    rt.creds.delete(id)?;
    let profile = rt.profile_dir(id);
    if profile.starts_with(&rt.data_dir) && profile.exists() {
        tokio::fs::remove_dir_all(&profile).await?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/// Queues a cancellation for an explicit user action.
pub async fn enqueue(rt: &Runtime, subscription_id: &str, dry_run: bool, headed: bool) -> AppResult<CancellationJob> {
    let sub = get_subscription(&rt.pool, subscription_id).await?;
    if sub.status == SubscriptionStatus::Cancelled && !dry_run {
        return Err(AppError::Invalid(format!("{} is already cancelled", sub.service_name)));
    }
    let mut tx = rt.pool.begin().await?;
    let job: CancellationJob = match sqlx::query_as(
        "INSERT INTO cancellation_jobs (subscription_id, dry_run, headed) VALUES (?1, ?2, ?3) RETURNING *",
    )
    .bind(subscription_id)
    .bind(dry_run)
    .bind(headed)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(j) => j,
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            return Err(AppError::Invalid(format!("{} already has a cancellation queued or running", sub.service_name)))
        }
        Err(e) => return Err(e.into()),
    };
    if !dry_run {
        sqlx::query("UPDATE subscriptions SET status = 'cancel_pending', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1")
            .bind(subscription_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    rt.wake.notify_one();
    Ok(job)
}

/// Startup recovery: anything still `running` was interrupted by an exit/crash.
pub async fn recover_interrupted(pool: &SqlitePool) -> AppResult<u64> {
    let r = sqlx::query(
        "UPDATE cancellation_jobs SET status = 'failed', detail = 'interrupted: the app closed during the run',
         finished_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE status = 'running'",
    )
    .execute(pool)
    .await?;
    Ok(r.rows_affected())
}

/// Dismisses a needs_user job (the user finished by hand or gave up) so a new one can be queued.
pub async fn resolve_job(pool: &SqlitePool, job_id: i64, cancelled_by_hand: bool) -> AppResult<CancellationJob> {
    let job: CancellationJob = sqlx::query_as("SELECT * FROM cancellation_jobs WHERE id = ?1")
        .bind(job_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("job {job_id}")))?;
    if !matches!(job.status, JobStatus::NeedsUser | JobStatus::Queued) {
        return Err(AppError::Invalid("only waiting jobs can be resolved".into()));
    }
    let mut tx = pool.begin().await?;
    let (status, detail) = if cancelled_by_hand {
        ("succeeded", "you finished the cancellation by hand")
    } else {
        ("failed", "dismissed")
    };
    sqlx::query("UPDATE cancellation_jobs SET status = ?2, detail = ?3, finished_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1")
        .bind(job_id)
        .bind(status)
        .bind(detail)
        .execute(&mut *tx)
        .await?;
    let sub_status = if cancelled_by_hand { "cancelled" } else { "active" };
    if !job.dry_run {
        sqlx::query("UPDATE subscriptions SET status = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1")
            .bind(&job.subscription_id)
            .bind(sub_status)
            .execute(&mut *tx)
            .await?;
        if cancelled_by_hand {
            record_savings(&mut tx, &job.subscription_id, job_id).await?;
        }
    }
    tx.commit().await?;
    get_job(pool, job_id).await
}

pub async fn get_job(pool: &SqlitePool, id: i64) -> AppResult<CancellationJob> {
    sqlx::query_as("SELECT * FROM cancellation_jobs WHERE id = ?1")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("job {id}")))
}

pub async fn jobs_for(pool: &SqlitePool, subscription_id: &str) -> AppResult<Vec<CancellationJob>> {
    Ok(sqlx::query_as("SELECT * FROM cancellation_jobs WHERE subscription_id = ?1 ORDER BY id DESC LIMIT 50")
        .bind(subscription_id)
        .fetch_all(pool)
        .await?)
}

async fn claim_next(pool: &SqlitePool) -> AppResult<Option<CancellationJob>> {
    Ok(sqlx::query_as(
        "UPDATE cancellation_jobs SET status = 'running', attempt = attempt + 1, current_step = 'starting',
            started_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
         WHERE id = (SELECT id FROM cancellation_jobs WHERE status = 'queued' ORDER BY queued_at, id LIMIT 1)
         RETURNING *",
    )
    .fetch_optional(pool)
    .await?)
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

async fn record_savings(tx: &mut sqlx::SqliteConnection, subscription_id: &str, job_id: i64) -> AppResult<()> {
    let sub: Subscription = sqlx::query_as("SELECT * FROM subscriptions WHERE id = ?1")
        .bind(subscription_id)
        .fetch_one(&mut *tx)
        .await?;
    let Some(amount) = sub.amount_minor else { return Ok(()) }; // unknown price: nothing to claim
    let cycles = sub.billing_cycle.cycles_per_year();
    sqlx::query(
        "INSERT OR IGNORE INTO savings_ledger (subscription_id, job_id, service_name, amount_minor, currency, cycles_per_year, saved_minor)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
    .bind(subscription_id)
    .bind(job_id)
    .bind(&sub.service_name)
    .bind(amount)
    .bind(&sub.currency)
    .bind(cycles)
    .bind(amount.saturating_mul(cycles))
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub async fn savings(pool: &SqlitePool) -> AppResult<(Vec<SavingsTotal>, Vec<LedgerEntry>)> {
    let totals = sqlx::query_as(
        "SELECT currency, sum(saved_minor) AS saved_minor, count(*) AS cancellations FROM savings_ledger GROUP BY currency ORDER BY 2 DESC",
    )
    .fetch_all(pool)
    .await?;
    let entries = sqlx::query_as("SELECT * FROM savings_ledger ORDER BY id DESC LIMIT 200").fetch_all(pool).await?;
    Ok((totals, entries))
}

// ---------------------------------------------------------------------------
// Runner process
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum RunnerEvent {
    Step { step: String, detail: Option<String> },
    NeedsUser { reason: String },
    Evidence { path: String },
    Done { status: String, detail: Option<String> },
    Failed { error: String },
}

enum Outcome {
    Done { dry_run_ok: bool, detail: Option<String> },
    NeedsUser(String),
    Failed(String),
}

fn kill_group(pid: u32, signal: &str) {
    // The runner is its own process-group leader, so this also reaches Chrome.
    if let Err(e) = std::process::Command::new("kill").args([signal, "--", &format!("-{pid}")]).status() {
        tracing::warn!(error = %e, pid, "kill process group");
    }
}

async fn run_runner(rt: &Runtime, job: &CancellationJob, sub: &Subscription, cred: Credential, listener: &JobListener) -> AppResult<Outcome> {
    let timeout = if job.headed { HEADED_TIMEOUT } else { HEADLESS_TIMEOUT };
    let evidence = rt.evidence_path(job.id);
    let mut payload = serde_json::to_vec(&serde_json::json!({
        "job_id": job.id,
        "login_url": sub.login_url,
        "billing_url": sub.billing_url,
        "username": cred.username,
        "password": cred.password.expose_secret(),
        "headed": job.headed,
        "dry_run": job.dry_run,
        "profile_dir": rt.profile_dir(&sub.id),
        "evidence_path": evidence,
        "timeout_ms": timeout.as_millis() as u64,
        "script_id": sub.script_id,
    }))?;
    drop(cred);

    let mut cmd = tokio::process::Command::new(&rt.runner);
    if let Some(script) = &rt.runner_script {
        cmd.arg(script);
    }
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|e| AppError::Sidecar(format!("cannot start {}: {e}", rt.runner.display())))?;
    let pid = child.id().unwrap_or(0);

    let write = async {
        let mut stdin = child.stdin.take().ok_or_else(|| AppError::Sidecar("no stdin".into()))?;
        stdin.write_all(&payload).await?;
        stdin.shutdown().await?;
        AppResult::Ok(())
    };
    let wrote = write.await;
    payload.zeroize();
    wrote?;

    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                tracing::debug!(target: "subkill_runner", "{l}");
            }
        });
    }
    let stdout = child.stdout.take().ok_or_else(|| AppError::Sidecar("no stdout".into()))?;
    let mut lines = BufReader::new(stdout).lines();

    let read = async {
        let mut outcome: Option<Outcome> = None;
        while let Some(line) = lines.next_line().await? {
            let Ok(ev) = serde_json::from_str::<RunnerEvent>(&line) else {
                tracing::warn!("runner printed a non-protocol line");
                continue;
            };
            match ev {
                RunnerEvent::Step { step, detail } => {
                    let label = match detail {
                        Some(d) => format!("{step}: {}", d.chars().take(120).collect::<String>()),
                        None => step,
                    };
                    sqlx::query("UPDATE cancellation_jobs SET current_step = ?2 WHERE id = ?1")
                        .bind(job.id)
                        .bind(&label)
                        .execute(&rt.pool)
                        .await?;
                    if let Ok(j) = get_job(&rt.pool, job.id).await {
                        listener(&j);
                    }
                }
                RunnerEvent::Evidence { path } => {
                    // Only accept the path we asked for.
                    if Path::new(&path) == evidence {
                        sqlx::query("UPDATE cancellation_jobs SET evidence_path = ?2 WHERE id = ?1")
                            .bind(job.id)
                            .bind(&path)
                            .execute(&rt.pool)
                            .await?;
                    }
                }
                RunnerEvent::Done { status, detail } => {
                    outcome = Some(Outcome::Done { dry_run_ok: status == "dry_run_ok", detail })
                }
                RunnerEvent::NeedsUser { reason } => outcome = Some(Outcome::NeedsUser(reason)),
                RunnerEvent::Failed { error } => outcome = Some(Outcome::Failed(error)),
            }
        }
        let status = child.wait().await?;
        AppResult::Ok(outcome.unwrap_or_else(|| Outcome::Failed(format!("runner exited without a result ({status})"))))
    };

    match tokio::time::timeout(timeout + Duration::from_secs(30), read).await {
        Ok(r) => r,
        Err(_) => {
            kill_group(pid, "-TERM");
            tokio::time::sleep(Duration::from_secs(3)).await;
            kill_group(pid, "-KILL");
            Ok(Outcome::Failed("runner timed out".into()))
        }
    }
}

async fn finish(pool: &SqlitePool, job: &CancellationJob, outcome: Outcome) -> AppResult<()> {
    let mut tx = pool.begin().await?;
    let (status, detail, sub_status): (JobStatus, Option<String>, Option<SubscriptionStatus>) = match outcome {
        Outcome::Done { dry_run_ok: true, detail } => (JobStatus::Succeeded, detail, None),
        Outcome::Done { dry_run_ok: false, detail } if job.dry_run => {
            // A dry run must never cancel; if the runner says it did, surface it loudly.
            (JobStatus::Failed, Some(format!("dry run reported a real cancellation: {}", detail.unwrap_or_default())), None)
        }
        Outcome::Done { detail, .. } => (JobStatus::Succeeded, detail, Some(SubscriptionStatus::Cancelled)),
        Outcome::NeedsUser(r) => (JobStatus::NeedsUser, Some(r), None),
        Outcome::Failed(e) => (JobStatus::Failed, Some(e), (!job.dry_run).then_some(SubscriptionStatus::Error)),
    };
    sqlx::query(
        "UPDATE cancellation_jobs SET status = ?2, detail = ?3, finished_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1",
    )
    .bind(job.id)
    .bind(status)
    .bind(&detail)
    .execute(&mut *tx)
    .await?;
    if let Some(s) = sub_status {
        sqlx::query("UPDATE subscriptions SET status = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1")
            .bind(&job.subscription_id)
            .bind(s)
            .execute(&mut *tx)
            .await?;
        if s == SubscriptionStatus::Cancelled {
            record_savings(&mut tx, &job.subscription_id, job.id).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn process(rt: &Runtime, job: &CancellationJob, listener: &JobListener) -> AppResult<()> {
    let sub = get_subscription(&rt.pool, &job.subscription_id).await?;
    let creds = rt.creds.clone();
    let id = sub.id.clone();
    // Keychain access can block (and prompt), so keep it off the async threads.
    let cred = tokio::task::spawn_blocking(move || creds.get(&id))
        .await
        .map_err(|e| AppError::Sidecar(format!("keychain task: {e}")))?;
    let outcome = match cred {
        Ok(cred) => run_runner(rt, job, &sub, cred, listener).await.unwrap_or_else(|e| Outcome::Failed(e.to_string())),
        Err(e) => Outcome::Failed(format!("could not read the saved login: {e}")),
    };
    finish(&rt.pool, job, outcome).await
}

/// Runs forever: drains the queue one job at a time, then sleeps until woken.
pub async fn worker(rt: Runtime, listener: JobListener) {
    loop {
        match claim_next(&rt.pool).await {
            Ok(Some(job)) => {
                listener(&job);
                if let Err(e) = process(&rt, &job, &listener).await {
                    tracing::error!(error = %e, job = job.id, "subkill job crashed");
                    let _ = finish(&rt.pool, &job, Outcome::Failed(e.to_string())).await;
                }
                if let Ok(done) = get_job(&rt.pool, job.id).await {
                    listener(&done);
                }
            }
            Ok(None) => rt.wake.notified().await,
            Err(e) => {
                tracing::error!(error = %e, "subkill queue");
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    }
}

/// Password as typed in the add form, for constructing `NewSubscription` in tests.
pub fn secret(s: &str) -> SecretString {
    SecretString::from(s.to_owned())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct MapCreds(Mutex<HashMap<String, (String, String)>>);
    impl CredentialSource for MapCreds {
        fn get(&self, id: &str) -> AppResult<Credential> {
            let m = self.0.lock().map_err(|_| AppError::Invalid("lock".into()))?;
            let (u, p) = m.get(id).ok_or_else(|| AppError::NotFound(id.into()))?;
            Ok(Credential { username: u.clone(), password: secret(p) })
        }
        fn put(&self, id: &str, c: &Credential) -> AppResult<()> {
            let mut m = self.0.lock().map_err(|_| AppError::Invalid("lock".into()))?;
            m.insert(id.into(), (c.username.clone(), c.password.expose_secret().to_owned()));
            Ok(())
        }
        fn delete(&self, id: &str) -> AppResult<()> {
            let mut m = self.0.lock().map_err(|_| AppError::Invalid("lock".into()))?;
            m.remove(id);
            Ok(())
        }
    }

    fn new_sub(login: &str) -> NewSubscription {
        NewSubscription {
            service_name: "Portal Premium".into(),
            login_url: login.into(),
            billing_url: None,
            username: "me@example.com".into(),
            password: secret("hunter2"),
            amount_minor: Some(1599),
            currency: Some("usd".into()),
            billing_cycle: Some(BillingCycle::Monthly),
            next_renewal: None,
            script_id: None,
        }
    }

    async fn runtime(runner: PathBuf) -> anyhow::Result<(Runtime, tempfile::TempDir)> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::connect(&dir.path().join("t.db")).await?;
        let rt = Runtime {
            pool,
            creds: Arc::new(MapCreds::default()),
            runner,
            data_dir: dir.path().join("subkill"),
            runner_script: None,
            wake: Arc::new(Notify::new()),
        };
        Ok((rt, dir))
    }

    #[tokio::test]
    async fn synced_subscription_gets_credentials_on_a_new_computer() -> anyhow::Result<()> {
        let (rt, _d) = runtime(PathBuf::from("/nonexistent")).await?;
        // Arrived via the library sync: a row, but nothing in this keychain.
        let id = "6f1c0b2e-8a43-4c4b-9d55-1d3f6a2b7c90";
        sqlx::query("INSERT INTO subscriptions (id, service_name, login_url) VALUES (?1, 'Gym', 'https://gym.example')")
            .bind(id)
            .execute(&rt.pool)
            .await?;
        assert!(!has_credentials(rt.creds.as_ref(), id)?);
        assert!(set_credentials(&rt.pool, rt.creds.as_ref(), id, " ", secret("x")).await.is_err());
        assert!(set_credentials(&rt.pool, rt.creds.as_ref(), "nope", "a", secret("x")).await.is_err());
        let sub = set_credentials(&rt.pool, rt.creds.as_ref(), id, "me@gym.example", secret("pw")).await?;
        assert_eq!(sub.username_hint.as_deref(), Some("m***@gym.example"));
        assert!(has_credentials(rt.creds.as_ref(), id)?);
        Ok(())
    }

    #[test]
    fn masks_usernames() {
        assert_eq!(mask_username("alice@example.com"), "a***@example.com");
        assert_eq!(mask_username("bob"), "b***");
    }

    #[tokio::test]
    async fn add_enqueue_dedupe_recover_resolve() -> anyhow::Result<()> {
        let (rt, _d) = runtime(PathBuf::from("/nonexistent")).await?;
        assert!(add_subscription(&rt.pool, rt.creds.as_ref(), new_sub("http://evil.example/login")).await.is_err());
        let sub = add_subscription(&rt.pool, rt.creds.as_ref(), new_sub("https://portal.example/login")).await?;
        assert_eq!(sub.currency, "USD");
        assert_eq!(sub.username_hint.as_deref(), Some("m***@example.com"));
        assert!(rt.creds.get(&sub.id).is_ok(), "password went to the credential store");

        let job = enqueue(&rt, &sub.id, false, false).await?;
        assert!(enqueue(&rt, &sub.id, false, false).await.is_err(), "one live job per subscription");
        assert_eq!(get_subscription(&rt.pool, &sub.id).await?.status, SubscriptionStatus::CancelPending);

        // Simulate a crash mid-run.
        claim_next(&rt.pool).await?;
        assert_eq!(recover_interrupted(&rt.pool).await?, 1);
        assert_eq!(get_job(&rt.pool, job.id).await?.status, JobStatus::Failed);

        // Finished by hand: ledger records 12 x 15.99.
        let job2 = enqueue(&rt, &sub.id, false, false).await?;
        sqlx::query("UPDATE cancellation_jobs SET status = 'needs_user' WHERE id = ?1").bind(job2.id).execute(&rt.pool).await?;
        resolve_job(&rt.pool, job2.id, true).await?;
        let (totals, entries) = savings(&rt.pool).await?;
        assert_eq!((totals[0].currency.as_str(), totals[0].saved_minor), ("USD", 1599 * 12));
        assert_eq!(entries.len(), 1);

        let views = list(&rt.pool).await?;
        assert_eq!(views[0].last_job.as_ref().map(|j| j.id), Some(job2.id));
        delete_subscription(&rt, &sub.id).await?;
        assert!(rt.creds.get(&sub.id).is_err(), "credential removed with the subscription");
        assert_eq!(savings(&rt.pool).await?.1.len(), 1, "ledger survives deletion");
        Ok(())
    }

    /// Full path: Rust queue -> runner sidecar -> real Chrome -> fixture portal.
    /// Needs `pnpm --filter @sovereign/subkill-runner build:sidecar` and Chrome.
    #[tokio::test]
    #[ignore = "launches node, Chrome and the fixture portal"]
    async fn worker_runs_sidecar_against_fixture() -> anyhow::Result<()> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let runner = std::fs::read_dir(root.join("binaries"))?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("subkill-runner-")))
            .ok_or_else(|| anyhow::anyhow!("build the sidecar first"))?;
        let fixture = root.join("../../../services/subkill-runner/test/fixture-portal.mjs");
        let mut portal = tokio::process::Command::new("node")
            .arg(&fixture)
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut first = String::new();
        BufReader::new(portal.stdout.take().ok_or_else(|| anyhow::anyhow!("stdout"))?).read_line(&mut first).await?;
        let login = first.split_whitespace().nth(2).ok_or_else(|| anyhow::anyhow!("portal url: {first}"))?.to_owned();

        let (rt, _d) = runtime(runner).await?;
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let s2 = seen.clone();
        let listener: JobListener = Arc::new(move |j: &CancellationJob| {
            if let (Ok(mut v), Some(step)) = (s2.lock(), j.current_step.clone()) {
                v.push(step);
            }
        });
        tokio::spawn(worker(rt.clone(), listener));

        let sub = add_subscription(&rt.pool, rt.creds.as_ref(), new_sub(&login)).await?;
        let wait = |id: i64| {
            let pool = rt.pool.clone();
            async move {
                for _ in 0..240 {
                    let j = get_job(&pool, id).await?;
                    if !matches!(j.status, JobStatus::Queued | JobStatus::Running) {
                        return anyhow::Ok(j);
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                anyhow::bail!("job {id} did not finish")
            }
        };

        let dry = wait(enqueue(&rt, &sub.id, true, false).await?.id).await?;
        assert_eq!(dry.status, JobStatus::Succeeded, "{:?}", dry.detail);
        assert_eq!(get_subscription(&rt.pool, &sub.id).await?.status, SubscriptionStatus::Active, "dry run changes nothing");

        let real = wait(enqueue(&rt, &sub.id, false, false).await?.id).await?;
        assert_eq!(real.status, JobStatus::Succeeded, "{:?}", real.detail);
        assert!(real.evidence_path.as_deref().is_some_and(|p| Path::new(p).exists()), "evidence screenshot");
        assert_eq!(get_subscription(&rt.pool, &sub.id).await?.status, SubscriptionStatus::Cancelled);
        assert_eq!(savings(&rt.pool).await?.0[0].saved_minor, 1599 * 12);
        assert!(seen.lock().map(|v| v.iter().any(|s| s.starts_with("click"))).unwrap_or(false));
        Ok(())
    }
}
