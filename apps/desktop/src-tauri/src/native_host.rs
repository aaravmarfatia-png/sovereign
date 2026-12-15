//! Chrome native-messaging bridge for the extension.
//!
//! Wire format (both directions): 4-byte native-endian length, then UTF-8 JSON.
//! Request:  {"id": 7, "method": "search", "params": {"q": "...", "limit": 8}}
//! Response: {"id": 7, "ok": true, "result": ...} | {"id": 7, "ok": false, "error": {"kind", "message"}}
//!
//! Chrome starts the host binary itself (src/bin/sovereign-host.rs), so search
//! works whether or not the desktop app is running.

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::truth_lens;

pub const HOST_NAME: &str = "app.sovereign.host";
/// Pinned by the `key` in apps/extension/package.json.
pub const EXTENSION_ID: &str = "fepnjclojdijkicdambilfbahmfjlbng";

/// Chrome caps host -> browser messages at 1 MiB.
const MAX_OUT: usize = 1024 * 1024;
/// Our own sanity cap for browser -> host (Chrome allows up to 64 MiB).
const MAX_IN: usize = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/// Reads one frame. `Ok(None)` means Chrome closed stdin (clean shutdown).
pub fn read_frame<R: Read>(r: &mut R) -> AppResult<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u32::from_ne_bytes(len) as usize;
    if len > MAX_IN {
        return Err(AppError::Invalid(format!("message too large: {len} bytes")));
    }
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(Some(buf))
}

pub fn write_frame<W: Write>(w: &mut W, body: &[u8]) -> AppResult<()> {
    let len = u32::try_from(body.len())
        .map_err(|_| AppError::Invalid("response too large".into()))?;
    w.write_all(&len.to_ne_bytes())?;
    w.write_all(body)?;
    w.flush()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
enum Call {
    Ping,
    Search { q: String, limit: Option<u32> },
    Domains,
    Index { url: String, title: String, text: String, #[serde(default)] trust_domain: bool },
}

/// Lazily (re)opened DB handle: if the app hasn't created the DB yet, every
/// call reports that, and the next call tries again.
pub struct Host {
    db_path: PathBuf,
    pool: Option<SqlitePool>,
}

impl Host {
    pub fn new(db_path: PathBuf) -> Self {
        Self { db_path, pool: None }
    }

    async fn pool(&mut self) -> AppResult<&SqlitePool> {
        if self.pool.is_none() {
            self.pool = Some(crate::db::open_existing(&self.db_path).await?);
        }
        self.pool.as_ref().ok_or_else(|| AppError::NotFound("database".into()))
    }

    async fn call(&mut self, call: Call) -> AppResult<Value> {
        Ok(match call {
            Call::Ping => json!({ "version": env!("CARGO_PKG_VERSION") }),
            Call::Search { q, limit } => {
                let hits = truth_lens::search(self.pool().await?, &q, limit.unwrap_or(8)).await?;
                serde_json::to_value(hits)?
            }
            Call::Domains => serde_json::to_value(truth_lens::active_domains(self.pool().await?).await?)?,
            Call::Index { url, title, text, trust_domain } => {
                let outcome = truth_lens::index_page(self.pool().await?, &url, &title, &text, trust_domain).await?;
                serde_json::to_value(outcome)?
            }
        })
    }

    /// Handles one raw request frame and returns the response frame body.
    /// Never fails: every problem becomes an `ok: false` response.
    pub async fn handle(&mut self, raw: &[u8]) -> Vec<u8> {
        let (id, result) = match serde_json::from_slice::<Value>(raw) {
            Err(e) => (Value::Null, Err(AppError::from(e))),
            Ok(mut v) => {
                let id = v.get_mut("id").map(Value::take).unwrap_or(Value::Null);
                let res = match serde_json::from_value::<Call>(v) {
                    Ok(call) => self.call(call).await,
                    Err(e) => Err(AppError::Invalid(format!("bad request: {e}"))),
                };
                (id, res)
            }
        };
        let resp = match result {
            Ok(result) => json!({ "id": id, "ok": true, "result": result }),
            Err(e) => {
                tracing::warn!(error = %e, "request failed");
                json!({ "id": id, "ok": false, "error": e })
            }
        };
        let body = serde_json::to_vec(&resp).unwrap_or_default();
        if body.len() > MAX_OUT {
            let e = AppError::Invalid("response exceeds 1 MiB; lower the limit".into());
            return serde_json::to_vec(&json!({ "id": id, "ok": false, "error": e })).unwrap_or_default();
        }
        body
    }
}

// ---------------------------------------------------------------------------
// Host manifest registration (called by the desktop app on startup)
// ---------------------------------------------------------------------------

/// Per-user NativeMessagingHosts dirs for Chromium-family browsers. Only
/// browsers whose profile dir already exists get a manifest.
fn manifest_dirs() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else { return Vec::new() };
    let roots: &[&str] = if cfg!(target_os = "macos") {
        &[
            "Library/Application Support/Google/Chrome",
            "Library/Application Support/Google/Chrome Beta",
            "Library/Application Support/Google/Chrome Canary",
            "Library/Application Support/Chromium",
            "Library/Application Support/BraveSoftware/Brave-Browser",
            "Library/Application Support/Microsoft Edge",
            "Library/Application Support/Arc/User Data",
            "Library/Application Support/Vivaldi",
        ]
    } else if cfg!(target_os = "linux") {
        &[
            ".config/google-chrome",
            ".config/google-chrome-beta",
            ".config/chromium",
            ".config/BraveSoftware/Brave-Browser",
            ".config/microsoft-edge",
            ".config/vivaldi",
        ]
    } else {
        // Windows registers hosts in the registry (HKCU\Software\Google\Chrome\NativeMessagingHosts).
        // Not implemented yet.
        &[]
    };
    roots
        .iter()
        .map(|r| home.join(r))
        .filter(|p| p.is_dir())
        .map(|p| p.join("NativeMessagingHosts"))
        .collect()
}

/// Ensures `app.sovereign.host.json` pointing at `host_bin` exists in every
/// installed browser (rewriting only if it differs). Returns all manifest
/// paths that are now in place.
pub fn install_manifests(host_bin: &Path) -> AppResult<Vec<PathBuf>> {
    let manifest = json!({
        "name": HOST_NAME,
        "description": "Sovereign local search bridge",
        "path": host_bin,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
    });
    let body = serde_json::to_vec_pretty(&manifest)?;
    let mut ensured = Vec::new();
    for dir in manifest_dirs() {
        let file = dir.join(format!("{HOST_NAME}.json"));
        if !std::fs::read(&file).is_ok_and(|old| old == body) {
            std::fs::create_dir_all(&dir)?;
            let tmp = dir.join(format!(".{HOST_NAME}.json.tmp"));
            std::fs::write(&tmp, &body)?;
            std::fs::rename(&tmp, &file)?;
            tracing::info!(path = %file.display(), "registered native messaging host");
        }
        ensured.push(file);
    }
    Ok(ensured)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(v: Value) -> Vec<u8> {
        let mut out = Vec::new();
        let body = serde_json::to_vec(&v).unwrap_or_default();
        let _ = write_frame(&mut out, &body);
        out
    }

    #[test]
    fn frame_roundtrip_and_eof() -> AppResult<()> {
        let mut buf = frame(json!({"id": 1, "method": "ping"}));
        buf.extend(frame(json!({"id": 2, "method": "ping"})));
        let mut r = io::Cursor::new(buf);
        assert!(read_frame(&mut r)?.is_some());
        assert!(read_frame(&mut r)?.is_some());
        assert!(read_frame(&mut r)?.is_none(), "EOF is a clean shutdown");
        Ok(())
    }

    #[test]
    fn oversized_frame_rejected() {
        let mut r = io::Cursor::new(u32::MAX.to_ne_bytes().to_vec());
        assert!(read_frame(&mut r).is_err());
    }

    #[tokio::test]
    async fn dispatch_against_real_db() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("t.db");

        // Before the app has created the DB: structured error, id preserved.
        let mut host = Host::new(path.clone());
        let r: Value = serde_json::from_slice(&host.handle(br#"{"id":5,"method":"domains"}"#).await)?;
        assert_eq!(r["ok"], false);
        assert_eq!(r["id"], 5);
        assert_eq!(r["error"]["kind"], "not_found");

        crate::db::connect(&path).await?.close().await; // "app runs once"

        let r: Value = serde_json::from_slice(&host.handle(br#"{"id":6,"method":"index","params":{"url":"https://news.ycombinator.com/item?id=9","title":"Ask HN","text":"sqlite fts5 is great"}}"#).await)?;
        assert_eq!(r["result"], "inserted", "{r}");
        let r: Value = serde_json::from_slice(&host.handle(br#"{"id":7,"method":"search","params":{"q":"fts5"}}"#).await)?;
        assert_eq!(r["result"][0]["domain"], "news.ycombinator.com", "{r}");

        let r: Value = serde_json::from_slice(&host.handle(br#"{"id":8,"method":"nope"}"#).await)?;
        assert_eq!((r["ok"].clone(), r["id"].clone()), (json!(false), json!(8)));
        let r: Value = serde_json::from_slice(&host.handle(b"not json").await)?;
        assert_eq!(r["ok"], false);
        Ok(())
    }
}
