//! One entry point for every core command, keyed by the same names and
//! camelCase argument keys the desktop frontend passes to Tauri's `invoke`.
//! The `sovereign-core` sidecar serves this over stdio so the Sovereign browser
//! reuses the desktop views unchanged. Keep it in step with `commands.rs`.

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::commands::{self, Savings};
use crate::error::{AppError, AppResult};
use crate::models::DomainSource;
use crate::{license, subkill, sync, truth_lens, AppState};

/// Deserializes `args[key]`; a missing key reads as `null` so `Option` args may be omitted.
fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> AppResult<T> {
    let v = args.get(key).cloned().unwrap_or(Value::Null);
    serde_json::from_value(v).map_err(|e| AppError::Invalid(format!("argument `{key}`: {e}")))
}

fn out<T: serde::Serialize>(v: T) -> AppResult<Value> {
    Ok(serde_json::to_value(v)?)
}

/// Runs `method` with `args`. Unknown methods are an error, never a panic.
pub async fn dispatch(state: &AppState, method: &str, args: &Value) -> AppResult<Value> {
    let a = args;
    match method {
        // --- Truth Lens -----------------------------------------------------
        "truth_search" => {
            let limit: Option<u32> = arg(a, "limit")?;
            out(truth_lens::search(&state.db, &arg::<String>(a, "q")?, limit.unwrap_or(25)).await?)
        }
        "truth_domains" => out(truth_lens::list_domains(&state.db).await?),
        "truth_add_domain" => {
            let r = truth_lens::add_domain(&state.db, &arg::<String>(a, "domain")?, DomainSource::User, arg(a, "weight")?).await?;
            state.persist();
            out(r)
        }
        "truth_set_blocked" => {
            let r = truth_lens::set_blocked(&state.db, arg(a, "id")?, arg(a, "blocked")?).await?;
            state.persist();
            out(r)
        }
        "truth_set_weight" => {
            let r = truth_lens::set_weight(&state.db, arg(a, "id")?, arg(a, "weight")?).await?;
            state.persist();
            out(r)
        }
        "truth_remove_domain" => {
            truth_lens::remove_domain(&state.db, arg(a, "id")?).await?;
            state.persist();
            out(())
        }
        "truth_bridge_status" => out(state.bridge.clone()),
        "truth_import_start" => out(commands::import_start(state, arg(a, "spec")?).await?),
        "truth_import_cancel" => {
            let slot = state.import.lock().map_err(|_| AppError::Invalid("import lock poisoned".into()))?;
            if let Some(t) = slot.as_ref() {
                t.cancel();
            }
            out(())
        }
        // Browser-only: what the extension used to ask the native host for.
        "truth_active_domains" => out(truth_lens::active_domains(&state.db).await?),
        "truth_index_page" => {
            let trust: Option<bool> = arg(a, "trustDomain")?;
            let r = truth_lens::index_page(
                &state.db,
                &arg::<String>(a, "url")?,
                &arg::<String>(a, "title")?,
                &arg::<String>(a, "text")?,
                trust.unwrap_or(false),
            )
            .await?;
            out(r)
        }

        // --- SubKill --------------------------------------------------------
        "subkill_list" => out(subkill::list(&state.db).await?),
        "subkill_add" => {
            let r = subkill::add_subscription(&state.db, state.subkill.creds.as_ref(), arg(a, "sub")?).await?;
            state.persist();
            out(r)
        }
        "subkill_delete" => {
            subkill::delete_subscription(&state.subkill, &arg::<String>(a, "id")?).await?;
            state.persist();
            out(())
        }
        "subkill_cancel" => {
            let dry_run: bool = arg(a, "dryRun")?;
            if !dry_run {
                license::require(&state.db, license::Feature::SubKillLiveCancel).await?;
            }
            out(subkill::enqueue(&state.subkill, &arg::<String>(a, "id")?, dry_run, arg(a, "headed")?).await?)
        }
        "subkill_resolve" => {
            let r = subkill::resolve_job(&state.db, arg(a, "jobId")?, arg(a, "cancelledByHand")?).await?;
            state.persist();
            out(r)
        }
        "subkill_jobs" => out(subkill::jobs_for(&state.db, &arg::<String>(a, "id")?).await?),
        "subkill_savings" => {
            let (totals, entries) = subkill::savings(&state.db).await?;
            out(Savings { totals, entries })
        }
        "subkill_scripts" => out(commands::subkill_scripts()),
        "subkill_set_credentials" => {
            let password: secrecy::SecretString = arg(a, "password")?;
            let r = subkill::set_credentials(
                &state.db,
                state.subkill.creds.as_ref(),
                &arg::<String>(a, "id")?,
                &arg::<String>(a, "username")?,
                password,
            )
            .await?;
            state.persist();
            out(r)
        }
        "subkill_has_credentials" => out(subkill::has_credentials(state.subkill.creds.as_ref(), &arg::<String>(a, "id")?)?),

        // --- Library and notes ----------------------------------------------
        "library_info" => out(commands::info(state)),
        "library_move" => out(commands::move_library(state, arg(a, "dir")?).await?),
        "library_export" => out(state.library.export().await?),
        "notes_list" => out(sync::list_notes(&state.library.notes_dir())?),
        "notes_read" => out(sync::read_note(&state.library.notes_dir(), &arg::<String>(a, "name")?)?),
        "notes_write" => out(sync::write_note(&state.library.notes_dir(), &arg::<String>(a, "name")?, &arg::<String>(a, "body")?)?),
        "notes_delete" => out(sync::delete_note(&state.library.notes_dir(), &arg::<String>(a, "name")?)?),

        // --- Life Vault -----------------------------------------------------
        "vault_status" => out(state.vault.status().await?),
        "vault_list" => {
            let q: Option<String> = arg(a, "q")?;
            let limit: Option<u32> = arg(a, "limit")?;
            out(state.vault.list(q.as_deref(), limit.unwrap_or(500)).await?)
        }
        "vault_text" => out(state.vault.text(arg(a, "id")?).await?),
        "vault_ingest" => {
            license::require(&state.db, license::Feature::VaultAutoFile).await?;
            let paths: Vec<String> = arg(a, "paths")?;
            if paths.len() > 1000 {
                return Err(AppError::Invalid("drop at most 1000 files at once".into()));
            }
            let paths = paths.into_iter().map(std::path::PathBuf::from).filter(|p| p.is_absolute()).collect();
            out(state.vault.enqueue(paths, crate::vault::Source::Copy))
        }
        "vault_update" => out(state.vault.update(arg(a, "id")?, arg(a, "edit")?).await?),
        "vault_forget" => out(state.vault.forget(arg(a, "id")?).await?),
        // The browser reveals the file itself (shell.showItemInFolder); the core only checks the path.
        "vault_path" => {
            let doc = state.vault.get(arg(a, "id")?).await?;
            let path = std::path::PathBuf::from(&doc.stored_path);
            if !path.starts_with(state.vault.dir()) {
                return Err(AppError::Invalid("document is outside the vault".into()));
            }
            out(doc.stored_path)
        }
        "vault_rescan" => out(state.vault.rescan().await?),

        // --- License --------------------------------------------------------
        "license_status" => out(license::status(&state.db, chrono::Utc::now()).await?),
        "license_activate" => {
            let lic = license::activate(&state.db, &arg::<String>(a, "key")?).await?;
            state.persist();
            out(lic)
        }
        "license_remove" => {
            license::remove(&state.db).await?;
            state.persist();
            out(())
        }

        "ping" => Ok(json!({ "version": env!("CARGO_PKG_VERSION") })),
        other => Err(AppError::Invalid(format!("unknown method `{other}`"))),
    }
}
