//! F-05 Life Vault. Documents dropped on the window (copied; originals are
//! never touched) or saved into `<library>/Vault/Inbox` (moved, since the user
//! put them in the vault) are OCR'd locally, classified, and filed as
//! `<library>/Vault/<Type>/<YYYY>/2026-04-15_Medical_Bill_USD150.00.pdf`.
//! Anything the extractor isn't sure about goes to `Vault/Review` for the user.
//!
//! Text comes from the PDF's own text layer (pure Rust) or from the local
//! Tesseract binary for images. Nothing leaves the machine.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::sync::mpsc;

use crate::error::{AppError, AppResult};
use crate::extract::{self, Fields};
use crate::models::{DocStatus, DocType, Money, VaultDocument};

pub const VAULT_DIR: &str = "Vault";
pub const INBOX_DIR: &str = "Inbox";
const REVIEW_DIR: &str = "Review";
const MAX_BYTES: u64 = 50 * 1024 * 1024;
/// Below this mean word confidence the OCR text is too unreliable to auto-file.
const MIN_CONFIDENCE: f64 = 60.0;
const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "tif", "tiff", "bmp", "webp", "gif"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Dropped from anywhere: copy into the vault.
    Copy,
    /// Already in Vault/Inbox: move out of the inbox.
    Move,
    /// Already filed (another device, or the user moved it by hand): index where it is.
    InPlace,
}

#[derive(Debug)]
struct Job {
    path: PathBuf,
    source: Source,
}

pub type DocListener = Arc<dyn Fn(&VaultDocument) + Send + Sync>;

#[derive(Clone)]
pub struct Vault {
    pool: SqlitePool,
    library: crate::sync::Library,
    tx: mpsc::UnboundedSender<Job>,
    pub tesseract: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultStatus {
    pub dir: String,
    pub tesseract: Option<String>,
    pub counts: Vec<(DocStatus, i64)>,
}

// ---------------------------------------------------------------------------
// Text sources
// ---------------------------------------------------------------------------

/// GUI apps on macOS don't inherit the shell PATH, so look in the usual
/// install locations explicitly. `SOVEREIGN_TESSERACT` overrides.
pub fn find_tesseract() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("SOVEREIGN_TESSERACT").map(PathBuf::from).filter(|p| p.is_file()) {
        return Some(p);
    }
    let exe = if cfg!(windows) { "tesseract.exe" } else { "tesseract" };
    let mut candidates: Vec<PathBuf> = vec![
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
        "/usr/bin".into(),
        "/opt/local/bin".into(),
        r"C:\Program Files\Tesseract-OCR".into(),
        r"C:\Program Files (x86)\Tesseract-OCR".into(),
    ];
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path));
    }
    candidates.into_iter().map(|d| d.join(exe)).find(|p| p.is_file())
}

pub struct Ocr {
    pub text: String,
    pub confidence: Option<f64>,
}

/// Rebuilds text from Tesseract's TSV (one row per word) and averages word confidence.
pub fn parse_tsv(tsv: &str) -> Ocr {
    let mut text = String::new();
    let mut last_line: Option<(u32, u32, u32, u32)> = None;
    let (mut sum, mut n) = (0.0, 0u32);
    for row in tsv.lines().skip(1) {
        let cols: Vec<&str> = row.split('\t').collect();
        if cols.len() < 12 || cols[0] != "5" {
            continue; // level 5 = word
        }
        let word = cols[11].trim();
        if word.is_empty() {
            continue;
        }
        let key = |i: usize| cols[i].parse::<u32>().unwrap_or(0);
        let line = (key(1), key(2), key(3), key(4));
        match last_line {
            Some(l) if l == line => text.push(' '),
            Some(_) => text.push('\n'),
            None => {}
        }
        last_line = Some(line);
        text.push_str(word);
        if let Ok(c) = cols[10].parse::<f64>() {
            if c >= 0.0 {
                sum += c;
                n += 1;
            }
        }
    }
    Ocr { text, confidence: (n > 0).then(|| sum / f64::from(n)) }
}

async fn ocr_image(tesseract: &Path, path: &Path) -> AppResult<Ocr> {
    let out = tokio::process::Command::new(tesseract)
        .arg(path)
        .arg("stdout")
        .arg("tsv")
        .env("OMP_THREAD_LIMIT", "2") // keep the UI responsive on small machines
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| AppError::Ocr(format!("could not run tesseract: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(AppError::Ocr(err.lines().last().unwrap_or("tesseract failed").to_owned()));
    }
    Ok(parse_tsv(&String::from_utf8_lossy(&out.stdout)))
}

fn pdf_text(bytes: Vec<u8>) -> AppResult<String> {
    // pdf-extract can panic on malformed fonts; a bad file must not take the worker down.
    std::panic::catch_unwind(move || pdf_extract::extract_text_from_mem(&bytes))
        .map_err(|_| AppError::Ocr("PDF parser crashed on this file".into()))?
        .map_err(|e| AppError::Ocr(format!("unreadable PDF: {e}")))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn ext_of(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

fn mime_for(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "tif" | "tiff" => "image/tiff",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    })
}

/// `name.pdf` -> `name_2.pdf`, `name_3.pdf`… until free.
fn unique_path(dir: &Path, file: &str) -> PathBuf {
    let p = dir.join(file);
    if !p.exists() {
        return p;
    }
    let (stem, ext) = file.rsplit_once('.').unwrap_or((file, ""));
    (2..).map(|i| dir.join(if ext.is_empty() { format!("{stem}_{i}") } else { format!("{stem}_{i}.{ext}") }))
        .find(|p| !p.exists())
        .unwrap_or(p)
}

/// Strips path separators and control characters from a user file name.
fn safe_file_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':') { '_' } else { c }).collect();
    let s = s.trim_start_matches('.').trim().to_owned();
    if s.is_empty() { "document".into() } else { s.chars().take(150).collect() }
}

fn move_file(from: &Path, to: &Path) -> AppResult<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::rename(from, to).is_err() {
        // across volumes: copy then remove
        std::fs::copy(from, to)?;
        std::fs::remove_file(from)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Vault
// ---------------------------------------------------------------------------

impl Vault {
    pub fn start(pool: SqlitePool, library: crate::sync::Library, listener: DocListener) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<Job>();
        let vault = Self { pool, library, tx, tesseract: find_tesseract() };
        match &vault.tesseract {
            Some(p) => tracing::info!(path = %p.display(), "tesseract found"),
            None => tracing::warn!("tesseract not found; images will wait in Vault/Review"),
        }
        let worker = vault.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(job) = rx.recv().await {
                match worker.process(&job).await {
                    Ok(Some(doc)) => listener(&doc),
                    Ok(None) => {}
                    Err(e) => tracing::warn!(error = %e, path = %job.path.display(), "vault job failed"),
                }
            }
        });
        vault
    }

    pub fn dir(&self) -> PathBuf {
        self.library.dir().join(VAULT_DIR)
    }

    pub fn inbox(&self) -> PathBuf {
        self.dir().join(INBOX_DIR)
    }

    pub fn ensure_dirs(&self) -> AppResult<()> {
        std::fs::create_dir_all(self.inbox())?;
        std::fs::create_dir_all(self.dir().join(REVIEW_DIR))?;
        Ok(())
    }

    /// Queues files; returns how many were accepted. Processing happens in the background.
    pub fn enqueue(&self, paths: Vec<PathBuf>, source: Source) -> usize {
        let mut n = 0;
        for path in paths {
            if path.is_dir() {
                // A dropped folder: its supported files, one level deep.
                if let Ok(rd) = std::fs::read_dir(&path) {
                    for e in rd.flatten() {
                        let p = e.path();
                        if p.is_file() && mime_for(&ext_of(&p)).is_some() && self.tx.send(Job { path: p, source }).is_ok() {
                            n += 1;
                        }
                    }
                }
            } else if self.tx.send(Job { path, source }).is_ok() {
                n += 1;
            }
        }
        n
    }

    /// Ingests one file. Returns the document row, or None for skipped files.
    async fn process(&self, job: &Job) -> AppResult<Option<VaultDocument>> {
        let path = &job.path;
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.starts_with('.') || name.ends_with(".tmp") || name.ends_with(".icloud") || name.ends_with(".crdownload") || name.ends_with(".part") {
            return Ok(None); // sync placeholders and half-written downloads
        }
        let ext = ext_of(path);
        let Some(mime) = mime_for(&ext) else {
            tracing::info!(path = %path.display(), "unsupported file type skipped");
            return Ok(None);
        };
        let meta = match tokio::fs::metadata(path).await {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if !meta.is_file() || meta.len() > MAX_BYTES {
            return Err(AppError::Invalid(format!("{name}: not a file or larger than 50 MB")));
        }
        if job.source == Source::Move && !crate::license::allows(&self.pool, crate::license::Feature::VaultAutoFile).await? {
            // Unlicensed: leave inbox files exactly where the user put them.
            tracing::info!(path = %path.display(), "vault auto-filing needs a Plus license; inbox file left in place");
            return Ok(None);
        }
        let bytes = tokio::fs::read(path).await?;
        let sha = sha256_hex(&bytes);

        // Same bytes already in the vault.
        if let Some(existing) = self.by_sha(&sha).await? {
            if job.source == Source::InPlace && existing.stored_path != path.to_string_lossy() && !Path::new(&existing.stored_path).exists() {
                // The file was moved by hand (or arrived via sync at another path): follow it.
                sqlx::query("UPDATE vault_documents SET stored_path = ?2 WHERE id = ?1")
                    .bind(existing.id)
                    .bind(path.to_string_lossy().as_ref())
                    .execute(&self.pool)
                    .await?;
                return self.get(existing.id).await.map(Some);
            }
            if job.source == Source::Move && path.to_string_lossy() != existing.stored_path {
                // Duplicate saved into the inbox: drop the redundant copy.
                let _ = std::fs::remove_file(path);
            }
            return Ok(Some(existing));
        }

        self.ensure_dirs()?;
        let review = self.dir().join(REVIEW_DIR);
        let original_name = safe_file_name(name);

        // 1. Get the bytes into the vault under a provisional name.
        let staged = match job.source {
            Source::InPlace => path.clone(),
            Source::Copy => {
                let dest = unique_path(&review, &original_name);
                tokio::fs::write(&dest, &bytes).await?;
                dest
            }
            Source::Move => {
                let dest = unique_path(&review, &original_name);
                move_file(path, &dest)?;
                dest
            }
        };
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO vault_documents (sha256, original_name, stored_path, mime, status) VALUES (?1, ?2, ?3, ?4, 'processing') RETURNING id",
        )
        .bind(&sha)
        .bind(&original_name)
        .bind(staged.to_string_lossy().as_ref())
        .bind(mime)
        .fetch_one(&self.pool)
        .await?;

        // 2. Text.
        let text: AppResult<(String, Option<f64>)> = if ext == "pdf" {
            let t = tokio::task::spawn_blocking(move || pdf_text(bytes))
                .await
                .map_err(|e| AppError::Ocr(format!("pdf task: {e}")))??;
            if t.split_whitespace().count() < 5 {
                Err(AppError::Ocr("scanned PDF with no text layer; export the pages as images to OCR them, or fill in the fields".into()))
            } else {
                Ok((t, None))
            }
        } else if IMAGE_EXTS.contains(&ext.as_str()) {
            match &self.tesseract {
                Some(t) => ocr_image(t, &staged).await.map(|o| (o.text, o.confidence)),
                None => Err(AppError::Ocr("Tesseract OCR is not installed (macOS: brew install tesseract)".into())),
            }
        } else {
            Err(AppError::Ocr("unsupported file type".into()))
        };

        let (text, confidence, error) = match text {
            Ok((t, c)) => (t, c, None),
            Err(e) => (String::new(), None, Some(e.to_string())),
        };

        // 3. Fields and filing.
        let fields = extract::extract(&text, Utc::now().date_naive());
        let confident = error.is_none()
            && confidence.is_none_or(|c| c >= MIN_CONFIDENCE)
            && fields.doc_date.is_some()
            && fields.doc_type != DocType::Unknown;
        let mut final_path = staged.clone();
        if confident && job.source != Source::InPlace {
            if let Some(file) = extract::file_name(&fields, &ext) {
                final_path = self.filed_path(&fields, &file);
                move_file(&staged, &final_path)?;
            }
        }
        let status = if confident { DocStatus::Filed } else { DocStatus::NeedsReview };
        self.write_fields(id, &fields, &text, confidence, status, error.as_deref(), &final_path).await?;
        self.get(id).await.map(Some)
    }

    fn filed_path(&self, f: &Fields, file: &str) -> PathBuf {
        let year = f.doc_date.map(|d| d.format("%Y").to_string()).unwrap_or_else(|| "Undated".into());
        let dir = self.dir().join(f.doc_type.file_label()).join(year);
        if std::fs::create_dir_all(&dir).is_err() {
            return self.dir().join(file);
        }
        unique_path(&dir, file)
    }

    #[allow(clippy::too_many_arguments)]
    async fn write_fields(
        &self,
        id: i64,
        f: &Fields,
        text: &str,
        confidence: Option<f64>,
        status: DocStatus,
        error: Option<&str>,
        path: &Path,
    ) -> AppResult<()> {
        sqlx::query(
            "UPDATE vault_documents SET doc_type = ?2, doc_date = ?3, amount_minor = ?4, currency = ?5, ocr_text = ?6,
                ocr_confidence = ?7, status = ?8, error = ?9, stored_path = ?10,
                processed_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
             WHERE id = ?1",
        )
        .bind(id)
        .bind(f.doc_type)
        .bind(f.doc_date)
        .bind(f.amount.map(|m| m.minor))
        .bind(f.amount.map(|m| m.currency_str().to_owned()))
        .bind(text)
        .bind(confidence.map(|c| c.clamp(0.0, 100.0)))
        .bind(status)
        .bind(error)
        .bind(path.to_string_lossy().as_ref())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn by_sha(&self, sha: &str) -> AppResult<Option<VaultDocument>> {
        Ok(sqlx::query_as("SELECT * FROM vault_documents WHERE sha256 = ?1").bind(sha).fetch_optional(&self.pool).await?)
    }

    pub async fn get(&self, id: i64) -> AppResult<VaultDocument> {
        sqlx::query_as("SELECT * FROM vault_documents WHERE id = ?1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("document {id}")))
    }

    pub async fn text(&self, id: i64) -> AppResult<String> {
        Ok(self.get(id).await?.ocr_text)
    }

    /// Newest first, or FTS matches for `q`.
    pub async fn list(&self, q: Option<&str>, limit: u32) -> AppResult<Vec<VaultDocument>> {
        let limit = i64::from(limit.clamp(1, 1000));
        match q.and_then(crate::truth_lens::sanitize_query) {
            Some(m) => Ok(sqlx::query_as(
                "SELECT d.* FROM vault_fts JOIN vault_documents d ON d.id = vault_fts.rowid
                 WHERE vault_fts MATCH ?1 ORDER BY bm25(vault_fts, 2.0, 1.0) LIMIT ?2",
            )
            .bind(m)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?),
            None => Ok(sqlx::query_as(
                "SELECT * FROM vault_documents ORDER BY (status = 'needs_review') DESC, doc_date DESC NULLS LAST, created_at DESC LIMIT ?1",
            )
            .bind(limit)
            .fetch_all(&self.pool)
            .await?),
        }
    }

    /// The user corrects or confirms fields; the file is renamed and filed.
    pub async fn update(&self, id: i64, edit: DocEdit) -> AppResult<VaultDocument> {
        let doc = self.get(id).await?;
        let currency = edit.currency.as_deref().unwrap_or("USD").trim().to_ascii_uppercase();
        let cur: [u8; 3] = currency
            .as_bytes()
            .try_into()
            .ok()
            .filter(|c: &[u8; 3]| c.iter().all(u8::is_ascii_alphabetic))
            .ok_or_else(|| AppError::Invalid("currency must be a 3-letter code".into()))?;
        if edit.amount_minor.is_some_and(|a| a < 0) {
            return Err(AppError::Invalid("amount cannot be negative".into()));
        }
        let fields = Fields {
            doc_type: edit.doc_type,
            doc_date: edit.doc_date,
            amount: edit.amount_minor.map(|minor| Money { minor, currency: cur }),
        };
        let current = PathBuf::from(&doc.stored_path);
        let ext = ext_of(&current);
        let (path, status) = match extract::file_name(&fields, &ext) {
            Some(file) if current.exists() => {
                let target = self.filed_path(&fields, &file);
                move_file(&current, &target)?;
                (target, DocStatus::Filed)
            }
            Some(_) => return Err(AppError::NotFound(format!("file is gone: {}", doc.stored_path))),
            None => (current, DocStatus::NeedsReview), // still no date: can't name it
        };
        self.write_fields(id, &fields, &doc.ocr_text, doc.ocr_confidence, status, None, &path).await?;
        self.get(id).await
    }

    /// Removes the document from the index. The file stays on disk.
    pub async fn forget(&self, id: i64) -> AppResult<()> {
        sqlx::query("DELETE FROM vault_documents WHERE id = ?1").bind(id).execute(&self.pool).await?;
        Ok(())
    }

    /// Brings the index in line with the folder: drops rows whose file is gone,
    /// queues files that aren't indexed (synced from another device or moved by
    /// hand), and processes anything waiting in the inbox.
    pub async fn rescan(&self) -> AppResult<usize> {
        self.ensure_dirs()?;
        let rows: Vec<(i64, String)> = sqlx::query_as("SELECT id, stored_path FROM vault_documents").fetch_all(&self.pool).await?;
        let mut known = std::collections::HashSet::new();
        for (id, p) in rows {
            if Path::new(&p).exists() {
                known.insert(PathBuf::from(p));
            } else {
                sqlx::query("DELETE FROM vault_documents WHERE id = ?1 AND status != 'processing'").bind(id).execute(&self.pool).await?;
            }
        }
        let root = self.dir();
        let inbox = self.inbox();
        let mut in_place = Vec::new();
        let mut stack = vec![root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let p = e.path();
                let hidden = p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('.'));
                if hidden || p == inbox {
                    continue;
                }
                if p.is_dir() {
                    stack.push(p);
                } else if mime_for(&ext_of(&p)).is_some() && !known.contains(&p) {
                    in_place.push(p);
                }
            }
        }
        let inbox_files: Vec<PathBuf> = std::fs::read_dir(&inbox)
            .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect())
            .unwrap_or_default();
        Ok(self.enqueue(in_place, Source::InPlace) + self.enqueue(inbox_files, Source::Move))
    }

    pub async fn status(&self) -> AppResult<VaultStatus> {
        let counts: Vec<(DocStatus, i64)> =
            sqlx::query_as("SELECT status, count(*) FROM vault_documents GROUP BY status").fetch_all(&self.pool).await?;
        Ok(VaultStatus {
            dir: self.dir().display().to_string(),
            tesseract: self.tesseract.as_ref().map(|p| p.display().to_string()),
            counts,
        })
    }
}

#[derive(Debug, Deserialize)]
pub struct DocEdit {
    pub doc_type: DocType,
    pub doc_date: Option<NaiveDate>,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tsv_rebuilds_lines_and_confidence() {
        let tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n\
                   1\t1\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t\n\
                   5\t1\t1\t1\t1\t1\t0\t0\t1\t1\t90\tTotal\n\
                   5\t1\t1\t1\t1\t2\t0\t0\t1\t1\t80\tdue\n\
                   5\t1\t1\t1\t2\t1\t0\t0\t1\t1\t70\t$5.00\n";
        let o = parse_tsv(tsv);
        assert_eq!(o.text, "Total due\n$5.00");
        assert_eq!(o.confidence.map(|c| c.round()), Some(80.0));
    }

    #[test]
    fn file_names_are_sanitized_and_unique() {
        assert_eq!(safe_file_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_file_name(".hidden"), "hidden");
        assert_eq!(safe_file_name(""), "document");
        let dir = std::env::temp_dir().join(format!("sov-uniq-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).ok();
        std::fs::write(dir.join("a.pdf"), b"x").ok();
        assert_eq!(unique_path(&dir, "a.pdf"), dir.join("a_2.pdf"));
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn setup() -> anyhow::Result<(Vault, PathBuf, Arc<std::sync::Mutex<Vec<VaultDocument>>>)> {
        let root = std::env::temp_dir().join(format!("sov-vault-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root)?;
        let pool = crate::db::connect(&root.join("db.sqlite")).await?;
        let lib = crate::sync::Library::open(pool.clone(), root.join("Library")).await?;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let vault = Vault::start(pool, lib, Arc::new(move |d| s2.lock().map(|mut v| v.push(d.clone())).unwrap_or(())));
        Ok((vault, root, seen))
    }

    async fn wait_for(seen: &Arc<std::sync::Mutex<Vec<VaultDocument>>>, n: usize) -> Vec<VaultDocument> {
        for _ in 0..600 {
            let v = seen.lock().map(|v| v.clone()).unwrap_or_default();
            if v.len() >= n {
                return v;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        seen.lock().map(|v| v.clone()).unwrap_or_default()
    }

    /// Minimal one-page PDF with a real text layer.
    fn text_pdf(lines: &[&str]) -> Vec<u8> {
        let mut content = String::from("BT /F1 12 Tf 50 750 Td 14 TL\n");
        for l in lines {
            content.push_str(&format!("({}) Tj T*\n", l.replace('(', "\\(").replace(')', "\\)")));
        }
        content.push_str("ET");
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_owned(),
            format!("<< /Length {} >>\nstream\n{}\nendstream", content.len(), content),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, o) in objs.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, o).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for o in offsets {
            out.extend_from_slice(format!("{o:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objs.len() + 1).as_bytes());
        out
    }

    #[tokio::test]
    async fn pdf_is_copied_extracted_renamed_and_deduped() -> anyhow::Result<()> {
        let (vault, root, seen) = setup().await?;
        let src = root.join("scan from printer (1).pdf");
        std::fs::write(&src, text_pdf(&[
            "RIVERSIDE MEDICAL CLINIC",
            "Patient: Jane Doe",
            "Statement Date: April 15, 2026",
            "Office visit CPT 99213 $210.00",
            "Patient Responsibility: $150.00",
        ]))?;
        assert_eq!(vault.enqueue(vec![src.clone()], Source::Copy), 1);
        let docs = wait_for(&seen, 1).await;
        let d = docs.first().ok_or_else(|| anyhow::anyhow!("no doc"))?;
        assert_eq!(d.status, DocStatus::Filed, "{:?}", d.error);
        assert_eq!(d.doc_type, DocType::MedicalBill);
        assert!(d.stored_path.ends_with("Vault/Medical_Bill/2026/2026-04-15_Medical_Bill_USD150.00.pdf"), "{}", d.stored_path);
        assert!(Path::new(&d.stored_path).exists());
        assert!(src.exists(), "original must not be touched");

        // Same file again: no second copy.
        vault.enqueue(vec![src.clone()], Source::Copy);
        let docs = wait_for(&seen, 2).await;
        assert_eq!(docs.get(1).map(|x| x.id), Some(d.id));
        let (n,): (i64,) = sqlx::query_as("SELECT count(*) FROM vault_documents").fetch_one(&vault.pool).await?;
        assert_eq!(n, 1);

        // Full-text search over the extracted text.
        assert_eq!(vault.list(Some("riverside"), 10).await?.len(), 1);
        let _ = std::fs::remove_dir_all(root);
        Ok(())
    }

    #[tokio::test]
    async fn unsure_documents_go_to_review_and_can_be_filed_by_hand() -> anyhow::Result<()> {
        let (vault, root, seen) = setup().await?;
        let src = root.join("mystery.pdf");
        std::fs::write(&src, text_pdf(&["Some words without any useful", "structure at all in this file"]))?;
        vault.enqueue(vec![src], Source::Copy);
        let d = wait_for(&seen, 1).await.into_iter().next().ok_or_else(|| anyhow::anyhow!("no doc"))?;
        assert_eq!(d.status, DocStatus::NeedsReview);
        assert!(d.stored_path.contains("/Vault/Review/"));

        let filed = vault
            .update(d.id, DocEdit { doc_type: DocType::Receipt, doc_date: NaiveDate::from_ymd_opt(2026, 3, 1), amount_minor: Some(999), currency: Some("usd".into()) })
            .await?;
        assert_eq!(filed.status, DocStatus::Filed);
        assert!(filed.stored_path.ends_with("Vault/Receipt/2026/2026-03-01_Receipt_USD9.99.pdf"), "{}", filed.stored_path);
        let _ = std::fs::remove_dir_all(root);
        Ok(())
    }

    #[tokio::test]
    async fn inbox_files_are_moved_and_rescan_follows_the_folder() -> anyhow::Result<()> {
        let (vault, root, seen) = setup().await?;
        vault.ensure_dirs()?;
        let inbox_file = vault.inbox().join("bill.pdf");
        std::fs::write(&inbox_file, text_pdf(&["City Water Utility", "Meter 42 usage 12 units", "Bill date: 2026-10-01", "Amount due $31.20"]))?;
        assert_eq!(vault.rescan().await?, 1);
        let d = wait_for(&seen, 1).await.into_iter().next().ok_or_else(|| anyhow::anyhow!("no doc"))?;
        assert_eq!(d.status, DocStatus::Filed, "{:?}", d.error);
        assert!(!inbox_file.exists(), "inbox file is moved, not copied");

        // The user deletes the filed file by hand: rescan drops the row.
        std::fs::remove_file(&d.stored_path)?;
        vault.rescan().await?;
        assert!(vault.list(None, 10).await?.is_empty());
        let _ = std::fs::remove_dir_all(root);
        Ok(())
    }

    /// Needs a local tesseract and ImageMagick; skipped when either is missing.
    #[tokio::test]
    async fn image_ocr_end_to_end() -> anyhow::Result<()> {
        let Some(_) = find_tesseract() else {
            eprintln!("SKIP image_ocr_end_to_end: tesseract not installed");
            return Ok(());
        };
        let font = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", r"C:\Windows\Fonts\arial.ttf"]
            .into_iter()
            .find(|f| Path::new(f).exists());
        let (vault, root, seen) = setup().await?;
        let img = root.join("photo.png");
        let made = font.map(|font| {
            std::process::Command::new("magick")
                .args(["-size", "1400x500", "xc:white", "-font", font, "-fill", "black", "-pointsize", "40", "-annotate", "+40+80",
                       "CORNER GROCERY RECEIPT\nStore #42  Cashier: Sam\nDate: 2026-11-30\nSubtotal $8.48\nTOTAL $9.18\nThank you for shopping"])
                .arg(&img)
                .status()
        });
        if !made.is_some_and(|r| r.is_ok_and(|s| s.success())) {
            eprintln!("SKIP image_ocr_end_to_end: could not render the fixture (ImageMagick or font missing)");
            return Ok(());
        }
        vault.enqueue(vec![img], Source::Copy);
        let d = wait_for(&seen, 1).await.into_iter().next().ok_or_else(|| anyhow::anyhow!("no doc"))?;
        assert_eq!(d.status, DocStatus::Filed, "{:?} conf={:?}", d.error, d.ocr_confidence);
        assert_eq!(d.doc_type, DocType::Receipt);
        assert_eq!(d.amount_minor, Some(918));
        assert!(d.stored_path.ends_with("2026-11-30_Receipt_USD9.18.png"), "{}", d.stored_path);
        let _ = std::fs::remove_dir_all(root);
        Ok(())
    }
}
