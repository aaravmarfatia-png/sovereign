//! Headless Sovereign core for the Sovereign browser (apps/browser).
//!
//! The browser's main process spawns this binary and talks newline-delimited
//! JSON over stdio. stdout carries ONLY protocol lines; logs go to stderr.
//!   in:  {"id": 1, "method": "truth_search", "args": {"q": "rust"}}
//!   out: {"id": 1, "ok": true, "result": [...]}
//!        {"id": 1, "ok": false, "error": {"kind": "invalid", "message": "..."}}
//!        {"event": "vault-doc", "payload": {...}}       (unsolicited)
//! Requests run concurrently; responses may arrive out of order (match on id).
//!
//! Environment (all optional):
//!   SOVEREIGN_DATA_DIR       defaults to the desktop app's data dir, so both share one DB
//!   SOVEREIGN_SUBKILL_RUNNER runner executable (default: `subkill-runner` next to this binary)
//!   SOVEREIGN_SUBKILL_SCRIPT runner.mjs passed to the runner (release builds)

use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use sovereign_lib::commands::BridgeStatus;
use sovereign_lib::core::{self, BootOptions, Emit};
use sovereign_lib::core_rpc;
use sovereign_lib::error::AppError;
use tokio::sync::mpsc;

fn main() {
    tracing_subscriber::fmt()
        .with_writer(io::stderr)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("SOVEREIGN_CORE_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("sovereign_lib=info,sovereign_core=info")),
        )
        .init();
    if let Err(e) = tauri::async_runtime::block_on(run()) {
        tracing::error!(error = %e, "core exiting");
        std::process::exit(1);
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

async fn run() -> anyhow::Result<()> {
    let data_dir = match env_path("SOVEREIGN_DATA_DIR") {
        Some(d) => d,
        None => dirs::data_dir()
            .map(|d| d.join(sovereign_lib::APP_IDENTIFIER))
            .ok_or_else(|| anyhow::anyhow!("cannot resolve data directory"))?,
    };
    let runner = match env_path("SOVEREIGN_SUBKILL_RUNNER") {
        Some(p) => p,
        None => {
            let name = if cfg!(windows) { "subkill-runner.exe" } else { "subkill-runner" };
            std::env::current_exe()?.with_file_name(name)
        }
    };

    // One writer owns stdout; responses and events queue up here.
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let writer = std::thread::spawn(move || -> io::Result<()> {
        let mut out = io::BufWriter::new(io::stdout().lock());
        // `null` is the stop sentinel: the emitter inside the state keeps the channel open.
        while let Some(v) = rx.blocking_recv() {
            if v.is_null() {
                break;
            }
            serde_json::to_writer(&mut out, &v)?;
            out.write_all(b"\n")?;
            out.flush()?;
        }
        Ok(())
    });

    let event_tx = tx.clone();
    let emit: Emit = Arc::new(move |name: &str, payload: Value| {
        let _ = event_tx.send(json!({ "event": name, "payload": payload }));
    });
    let booted = core::boot(BootOptions {
        data_dir,
        runner,
        runner_script: env_path("SOVEREIGN_SUBKILL_SCRIPT").filter(|p| p.is_file()),
        bridge: BridgeStatus { host_path: None, manifests: Vec::new() },
        emit,
    })
    .await;
    let state = match booted {
        Ok(s) => Arc::new(s),
        Err(e) => {
            // Tell the browser why, so it can show it instead of restarting us in a loop.
            let _ = tx.send(json!({ "event": "core-error", "payload": { "message": e.to_string() } }));
            let _ = tx.send(Value::Null);
            let _ = writer.join();
            return Err(e);
        }
    };
    let _ = tx.send(json!({ "event": "core-ready", "payload": { "version": env!("CARGO_PKG_VERSION") } }));

    // stdin is read on a plain thread; EOF (browser quit) ends the process.
    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            match line {
                Ok(l) if l.trim().is_empty() => continue,
                Ok(l) => {
                    if line_tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    while let Some(line) = line_rx.recv().await {
        let state = state.clone();
        let tx = tx.clone();
        tauri::async_runtime::spawn(async move {
            let resp = handle(&state, &line).await;
            let _ = tx.send(resp);
        });
    }
    tracing::info!("stdin closed; exiting");
    if let Err(e) = state.library.export().await {
        tracing::warn!(error = %e, "final library export");
    }
    let _ = tx.send(Value::Null);
    let _ = writer.join();
    Ok(())
}

async fn handle(state: &sovereign_lib::AppState, line: &str) -> Value {
    let req: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return json!({ "id": Value::Null, "ok": false, "error": AppError::from(e) }),
    };
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return json!({ "id": id, "ok": false, "error": AppError::Invalid("missing method".into()) });
    };
    let args = req.get("args").cloned().unwrap_or_else(|| json!({}));
    match core_rpc::dispatch(state, method, &args).await {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(e) => {
            tracing::warn!(method, error = %e, "request failed");
            json!({ "id": id, "ok": false, "error": e })
        }
    }
}
