//! Pillar I: Truth Lens. Trusted-domain list and FTS5 search over the local index.
//! Shared by the Tauri commands and the native-messaging host.

use sha2::{Digest, Sha256};
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::models::{DomainSource, IndexOutcome, SearchHit, TrustedDomain};

pub const MAX_LIMIT: u32 = 50;
const MAX_QUERY_TERMS: usize = 16;
const MAX_BODY_CHARS: usize = 200_000;

/// Very common words that add noise to an OR query on a small index.
const STOPWORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "i", "in", "is", "it",
    "of", "on", "or", "that", "the", "this", "to", "was", "what", "when", "where", "which", "who",
    "why", "with",
];

// ---------------------------------------------------------------------------
// Query sanitizing
// ---------------------------------------------------------------------------

/// Turns arbitrary user text into a safe FTS5 MATCH expression, or `None` if
/// nothing searchable is left. Every term is quoted, so FTS5 operators
/// (`NOT`, `NEAR`, `-`, `"`, `:`, `*`, `^`) in the input are treated as text.
/// Terms are OR-ed: bm25 already ranks pages that match more terms higher,
/// and AND-ing a long query against a small personal index usually finds nothing.
/// The last term gets a prefix `*` so results show up while the user types.
pub fn sanitize_query(input: &str) -> Option<String> {
    let mut terms: Vec<String> = input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_lowercase)
        .collect();

    // Drop stopwords, unless that would leave nothing ("the who").
    let filtered: Vec<String> =
        terms.iter().filter(|t| !STOPWORDS.contains(&t.as_str())).cloned().collect();
    if !filtered.is_empty() {
        terms = filtered;
    }
    terms.dedup();
    terms.truncate(MAX_QUERY_TERMS);

    let last = terms.len().checked_sub(1)?;
    let expr = terms
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let quoted = format!("\"{}\"", t.replace('"', "\"\""));
            if i == last && t.chars().count() >= 2 { format!("{quoted}*") } else { quoted }
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    Some(expr)
}

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

/// Accepts "https://www.Reddit.com/r/x", "reddit.com:443" or "reddit.com" and
/// returns the bare lowercase host without a leading "www.".
pub fn normalize_domain(input: &str) -> AppResult<String> {
    let s = input.trim();
    let s = s.split_once("://").map_or(s, |(_, rest)| rest);
    let s = s.split(['/', '?', '#']).next().unwrap_or_default();
    let s = s.rsplit_once('@').map_or(s, |(_, host)| host);
    let s = s.split(':').next().unwrap_or_default();
    let host = s.trim_end_matches('.').to_ascii_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_owned();

    let valid_chars = host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    let valid_labels = host.split('.').all(|l| !l.is_empty() && !l.starts_with('-') && !l.ends_with('-'));
    if host.len() > 253 || !host.contains('.') || !valid_chars || !valid_labels {
        return Err(AppError::Invalid(format!("not a domain: {input:?}")));
    }
    Ok(host)
}

/// "old.reddit.com" -> ["old.reddit.com", "reddit.com"] (never a bare TLD).
fn host_suffixes(host: &str) -> Vec<&str> {
    let mut out = vec![host];
    let mut rest = host;
    while let Some((_, tail)) = rest.split_once('.') {
        if !tail.contains('.') {
            break;
        }
        out.push(tail);
        rest = tail;
    }
    out
}

const DOMAIN_COLUMNS: &str = "d.id, d.domain, d.source, d.trust_weight, d.first_seen_year, d.blocked, d.note, d.added_at, \
     (SELECT count(*) FROM indexed_pages p WHERE p.domain_id = d.id) AS page_count";

pub async fn list_domains(pool: &SqlitePool) -> AppResult<Vec<TrustedDomain>> {
    let sql = format!("SELECT {DOMAIN_COLUMNS} FROM trusted_domains d ORDER BY d.blocked, d.domain");
    Ok(sqlx::query_as(&sql).fetch_all(pool).await?)
}

/// Active (non-blocked, weight > 0) domains, for the extension's on-page matching.
pub async fn active_domains(pool: &SqlitePool) -> AppResult<Vec<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT domain FROM trusted_domains WHERE blocked = 0 AND trust_weight > 0 ORDER BY domain",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(d,)| d).collect())
}

async fn get_domain(pool: &SqlitePool, id: i64) -> AppResult<TrustedDomain> {
    let sql = format!("SELECT {DOMAIN_COLUMNS} FROM trusted_domains d WHERE d.id = ?1");
    sqlx::query_as(&sql)
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("domain {id}")))
}

/// Adds a domain, or un-blocks it if it already exists.
pub async fn add_domain(
    pool: &SqlitePool,
    input: &str,
    source: DomainSource,
    weight: Option<f64>,
) -> AppResult<TrustedDomain> {
    let domain = normalize_domain(input)?;
    let weight = weight.unwrap_or(1.0);
    if !(0.0..=10.0).contains(&weight) {
        return Err(AppError::Invalid(format!("weight must be 0–10, got {weight}")));
    }
    let (id,): (i64,) = sqlx::query_as(
        "INSERT INTO trusted_domains (domain, source, trust_weight) VALUES (?1, ?2, ?3)
         ON CONFLICT(domain) DO UPDATE SET blocked = 0
         RETURNING id",
    )
    .bind(&domain)
    .bind(source)
    .bind(weight)
    .fetch_one(pool)
    .await?;
    get_domain(pool, id).await
}

pub async fn set_blocked(pool: &SqlitePool, id: i64, blocked: bool) -> AppResult<TrustedDomain> {
    let r = sqlx::query("UPDATE trusted_domains SET blocked = ?2 WHERE id = ?1")
        .bind(id)
        .bind(blocked)
        .execute(pool)
        .await?;
    if r.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("domain {id}")));
    }
    get_domain(pool, id).await
}

pub async fn set_weight(pool: &SqlitePool, id: i64, weight: f64) -> AppResult<TrustedDomain> {
    if !(0.0..=10.0).contains(&weight) {
        return Err(AppError::Invalid(format!("weight must be 0–10, got {weight}")));
    }
    let r = sqlx::query("UPDATE trusted_domains SET trust_weight = ?2 WHERE id = ?1")
        .bind(id)
        .bind(weight)
        .execute(pool)
        .await?;
    if r.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("domain {id}")));
    }
    get_domain(pool, id).await
}

/// Removes the domain and (via ON DELETE CASCADE + FTS triggers) its indexed pages.
pub async fn remove_domain(pool: &SqlitePool, id: i64) -> AppResult<()> {
    let r = sqlx::query("DELETE FROM trusted_domains WHERE id = ?1").bind(id).execute(pool).await?;
    if r.rows_affected() == 0 {
        return Err(AppError::NotFound(format!("domain {id}")));
    }
    Ok(())
}

/// Most specific trusted (non-blocked) domain covering `host`, if any.
async fn match_domain(pool: &SqlitePool, host: &str) -> AppResult<Option<i64>> {
    let suffixes = host_suffixes(host);
    let placeholders = (1..=suffixes.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT id FROM trusted_domains WHERE blocked = 0 AND domain IN ({placeholders})
         ORDER BY length(domain) DESC LIMIT 1"
    );
    let mut q = sqlx::query_as::<_, (i64,)>(&sql);
    for s in suffixes {
        q = q.bind(s);
    }
    Ok(q.fetch_optional(pool).await?.map(|(id,)| id))
}

// ---------------------------------------------------------------------------
// Index + search
// ---------------------------------------------------------------------------

/// Adds or refreshes a page. The page's domain must already be trusted unless
/// `trust_domain` is set, in which case it is added as a user source.
pub async fn index_page(
    pool: &SqlitePool,
    url: &str,
    title: &str,
    text: &str,
    trust_domain: bool,
) -> AppResult<IndexOutcome> {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::Invalid("only http(s) pages can be indexed".into()));
    }
    let url = url.split('#').next().unwrap_or(url);
    let host = normalize_domain(url)?;

    let domain_id = match match_domain(pool, &host).await? {
        Some(id) => id,
        None if trust_domain => add_domain(pool, &host, DomainSource::User, None).await?.id,
        None => return Err(AppError::Invalid(format!("{host} is not a trusted domain"))),
    };

    let title: String = title.trim().chars().take(500).collect();
    let body: String = text.chars().take(MAX_BODY_CHARS).collect();
    let mut h = Sha256::new();
    h.update(title.as_bytes());
    h.update([0]);
    h.update(body.as_bytes());
    let hash = hex::encode(h.finalize());

    let mut tx = pool.begin().await?;
    let existing: Option<(String,)> =
        sqlx::query_as("SELECT content_hash FROM indexed_pages WHERE url = ?1")
            .bind(url)
            .fetch_optional(&mut *tx)
            .await?;
    let outcome = match existing {
        Some((old,)) if old == hash => IndexOutcome::Unchanged,
        Some(_) => {
            sqlx::query(
                "UPDATE indexed_pages SET domain_id = ?2, title = ?3, body = ?4, content_hash = ?5,
                 fetched_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE url = ?1",
            )
            .bind(url).bind(domain_id).bind(&title).bind(&body).bind(&hash)
            .execute(&mut *tx)
            .await?;
            IndexOutcome::Updated
        }
        None => {
            sqlx::query(
                "INSERT INTO indexed_pages (domain_id, url, title, body, content_hash) VALUES (?1, ?2, ?3, ?4, ?5)",
            )
            .bind(domain_id).bind(url).bind(&title).bind(&body).bind(&hash)
            .execute(&mut *tx)
            .await?;
            IndexOutcome::Inserted
        }
    };
    tx.commit().await?;
    Ok(outcome)
}

/// Full-text search over trusted, non-blocked domains. Title matches weigh 4x
/// body matches; bm25 is negative (lower = better), so multiplying by
/// trust_weight pushes trusted domains up.
pub async fn search(pool: &SqlitePool, query: &str, limit: u32) -> AppResult<Vec<SearchHit>> {
    let Some(expr) = sanitize_query(query) else {
        return Ok(Vec::new());
    };
    let limit = limit.clamp(1, MAX_LIMIT);
    let hits = sqlx::query_as::<_, SearchHit>(
        "SELECT p.id, p.url, p.title, d.domain,
                snippet(pages_fts, 1, char(2), char(3), '…', 24) AS snippet,
                bm25(pages_fts, 4.0, 1.0) * d.trust_weight AS score
         FROM pages_fts
         JOIN indexed_pages p   ON p.id = pages_fts.rowid
         JOIN trusted_domains d ON d.id = p.domain_id
         WHERE pages_fts MATCH ?1 AND d.blocked = 0 AND d.trust_weight > 0
         ORDER BY score
         LIMIT ?2",
    )
    .bind(expr)
    .bind(i64::from(limit))
    .fetch_all(pool)
    .await?;
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_handles_hostile_input() {
        assert_eq!(sanitize_query("c++ templates").as_deref(), Some("\"c\" OR \"templates\"*"));
        assert_eq!(sanitize_query("what's NEAR").as_deref(), Some("\"s\" OR \"near\"*"));
        assert_eq!(sanitize_query("rust-lang \"unclosed").as_deref(), Some("\"rust\" OR \"lang\" OR \"unclosed\"*"));
        assert_eq!(sanitize_query("NOT"), Some("\"not\"*".into()));
        assert_eq!(sanitize_query("the who").as_deref(), Some("\"the\" OR \"who\"*"));
        assert_eq!(sanitize_query(""), None);
        assert_eq!(sanitize_query("  -- \"\" ** :: ^ "), None);
        assert_eq!(sanitize_query("x").as_deref(), Some("\"x\""));
        assert_eq!(sanitize_query("ünïcödé straße").as_deref(), Some("\"ünïcödé\" OR \"straße\"*"));
    }

    #[test]
    fn normalize_domain_variants() -> AppResult<()> {
        assert_eq!(normalize_domain("https://www.Reddit.com/r/rust?x=1")?, "reddit.com");
        assert_eq!(normalize_domain("user:pw@lobste.rs:443/")?, "lobste.rs");
        assert_eq!(normalize_domain("news.ycombinator.com.")?, "news.ycombinator.com");
        assert!(normalize_domain("localhost").is_err());
        assert!(normalize_domain("javascript:alert(1)").is_err());
        assert!(normalize_domain("bad_domain.com").is_err());
        assert!(normalize_domain("-x.com").is_err());
        Ok(())
    }

    #[test]
    fn suffixes_stop_before_tld() {
        assert_eq!(host_suffixes("a.old.reddit.com"), vec!["a.old.reddit.com", "old.reddit.com", "reddit.com"]);
        assert_eq!(host_suffixes("reddit.com"), vec!["reddit.com"]);
    }

    async fn pool() -> anyhow::Result<(SqlitePool, tempfile::TempDir)> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::connect(&dir.path().join("t.db")).await?;
        Ok((pool, dir))
    }

    #[tokio::test]
    async fn ranking_trust_blocking_and_hostile_queries() -> anyhow::Result<()> {
        let (pool, _dir) = pool().await?;
        let low = add_domain(&pool, "low.example.com", DomainSource::User, Some(1.0)).await?;
        let high = add_domain(&pool, "high.example.com", DomainSource::User, Some(3.0)).await?;
        let body = "Borrow checker lifetimes explained with examples";
        index_page(&pool, "https://low.example.com/a", "Rust lifetimes", body, false).await?;
        index_page(&pool, "https://high.example.com/a", "Rust lifetimes", body, false).await?;

        let hits = search(&pool, "rust lifetimes", 10).await?;
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].domain, "high.example.com", "higher trust must rank first");
        assert!(hits[0].snippet.contains('\u{2}'), "snippet carries match markers");

        set_blocked(&pool, high.id, true).await?;
        let hits = search(&pool, "rust lifetimes", 10).await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].domain, "low.example.com");

        set_weight(&pool, low.id, 0.0).await?;
        assert!(search(&pool, "rust", 10).await?.is_empty(), "weight 0 excludes without dividing by zero");

        for q in ["c++", "what's", "\"", "NOT", "NEAR(", "a:b", "*", "", "-rust"] {
            search(&pool, q, 10).await?; // must not error
        }
        Ok(())
    }

    #[tokio::test]
    async fn index_upsert_subdomains_and_cascade() -> anyhow::Result<()> {
        let (pool, _dir) = pool().await?;
        // Seed migration provides reddit.com; subdomains match it.
        let url = "https://old.reddit.com/r/rust/comments/1#top";
        assert_eq!(index_page(&pool, url, "T", "tokio runtime", false).await?, IndexOutcome::Inserted);
        assert_eq!(index_page(&pool, url, "T", "tokio runtime", false).await?, IndexOutcome::Unchanged);
        assert_eq!(index_page(&pool, url, "T", "async runtime", false).await?, IndexOutcome::Updated);
        assert!(search(&pool, "tokio", 5).await?.is_empty(), "FTS updated on change");
        assert_eq!(search(&pool, "async", 5).await?.len(), 1);

        assert!(index_page(&pool, "https://spam.example/x", "t", "b", false).await.is_err());
        assert!(index_page(&pool, "javascript:alert(1)", "t", "b", true).await.is_err());
        assert_eq!(index_page(&pool, "https://blog.example.org/p", "t", "zebra", true).await?, IndexOutcome::Inserted);

        let d = list_domains(&pool).await?.into_iter().find(|d| d.domain == "blog.example.org");
        let d = d.ok_or_else(|| anyhow::anyhow!("user domain missing"))?;
        assert_eq!(d.page_count, 1);
        remove_domain(&pool, d.id).await?;
        assert!(search(&pool, "zebra", 5).await?.is_empty(), "cascade delete cleans FTS");
        Ok(())
    }
}
