//! Bulk import into the Truth Lens index from public APIs:
//!   * Hacker News via the Algolia API (stories + top comments)
//!   * Stack Exchange API v2.3 (top-voted questions + top answers)
//!
//! Only public content is fetched; nothing about the user is sent beyond a
//! generic User-Agent. Every page goes through `truth_lens::index_page`, so
//! blocked domains are respected and unchanged pages are skipped.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::models::IndexOutcome;
use crate::text::html_to_text;
use crate::truth_lens;

const USER_AGENT: &str = "Sovereign/0.1 (local-first personal search index)";
const HN_API: &str = "https://hn.algolia.com/api/v1";
const SE_API: &str = "https://api.stackexchange.com/2.3";
/// Algolia allows 10k requests/hour per IP; stay well under.
const HN_MIN_GAP: Duration = Duration::from_millis(400);
const MAX_COMMENTS: usize = 40;
const MAX_BODY: usize = 40_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum ImportSpec {
    HackerNews {
        min_points: u32,
        /// Unix seconds; only stories created after this.
        since: Option<i64>,
        max_items: u32,
        with_comments: bool,
    },
    StackExchange {
        /// API site slug: "stackoverflow", "superuser", "unix", ...
        site: String,
        /// Semicolon-separated tags (API semantics: AND).
        tagged: Option<String>,
        min_score: i64,
        max_items: u32,
        /// Optional public app key (raises quota from 300 to 10k requests/day). Not a secret.
        api_key: Option<String>,
    },
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ImportProgress {
    pub source: String,
    pub fetched: u32,
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    pub skipped: u32,
    pub done: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    /// Non-fatal info, e.g. remaining API quota.
    pub note: Option<String>,
}

impl ImportProgress {
    fn record(&mut self, r: AppResult<IndexOutcome>) {
        match r {
            Ok(IndexOutcome::Inserted) => self.inserted += 1,
            Ok(IndexOutcome::Updated) => self.updated += 1,
            Ok(IndexOutcome::Unchanged) => self.unchanged += 1,
            Err(e) => {
                self.skipped += 1;
                tracing::debug!(error = %e, "import item skipped");
            }
        }
    }
}

pub fn http_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| AppError::Invalid(format!("http client: {e}")))
}

fn net(e: reqwest::Error) -> AppError {
    AppError::Invalid(format!("network: {e}"))
}

fn clip(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut cut = max;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
    }
    s
}

/// Runs an import to completion, cancellation, or first fatal error. Calls
/// `report` after each batch and once at the end (with `done = true`).
pub async fn run(
    pool: &SqlitePool,
    client: &reqwest::Client,
    spec: ImportSpec,
    cancel: CancellationToken,
    report: impl Fn(&ImportProgress),
) -> ImportProgress {
    let mut p = ImportProgress::default();
    let result = match spec {
        ImportSpec::HackerNews { min_points, since, max_items, with_comments } => {
            p.source = "hacker_news".into();
            hacker_news(pool, client, min_points, since, max_items, with_comments, &cancel, &mut p, &report).await
        }
        ImportSpec::StackExchange { site, tagged, min_score, max_items, api_key } => {
            p.source = format!("stack_exchange:{site}");
            stack_exchange(pool, client, &site, tagged.as_deref(), min_score, max_items, api_key.as_deref(), &cancel, &mut p, &report).await
        }
    };
    if let Err(e) = result {
        p.error = Some(e.to_string());
    }
    p.cancelled = cancel.is_cancelled();
    p.done = true;
    report(&p);
    p
}

// ---------------------------------------------------------------------------
// Hacker News (Algolia)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct HnSearch {
    hits: Vec<HnHit>,
}

#[derive(Deserialize)]
struct HnHit {
    #[serde(rename = "objectID")]
    object_id: String,
    title: Option<String>,
    url: Option<String>,
    story_text: Option<String>,
    created_at_i: i64,
}

#[derive(Deserialize)]
struct HnItem {
    text: Option<String>,
    #[serde(default)]
    children: Vec<HnItem>,
}

/// Depth-first, so a thread's top replies come before deep sub-threads.
fn collect_comments(item: &HnItem, out: &mut Vec<String>) {
    for c in &item.children {
        if out.len() >= MAX_COMMENTS {
            return;
        }
        if let Some(t) = c.text.as_deref().filter(|t| !t.is_empty()) {
            out.push(html_to_text(t));
        }
        collect_comments(c, out);
    }
}

#[allow(clippy::too_many_arguments)]
async fn hacker_news(
    pool: &SqlitePool,
    client: &reqwest::Client,
    min_points: u32,
    since: Option<i64>,
    max_items: u32,
    with_comments: bool,
    cancel: &CancellationToken,
    p: &mut ImportProgress,
    report: &impl Fn(&ImportProgress),
) -> AppResult<()> {
    // Page backwards through time with a created_at cursor, which avoids
    // Algolia's 1000-hit pagination cap.
    let mut before: Option<i64> = None;
    let mut last_call = Instant::now().checked_sub(HN_MIN_GAP).unwrap_or_else(Instant::now);
    let throttle = |last: &mut Instant| {
        let wait = HN_MIN_GAP.saturating_sub(last.elapsed());
        *last = Instant::now() + wait;
        tokio::time::sleep(wait)
    };

    'pages: while p.fetched < max_items {
        let mut filters = format!("points>={min_points}");
        if let Some(s) = since {
            filters.push_str(&format!(",created_at_i>{s}"));
        }
        if let Some(b) = before {
            filters.push_str(&format!(",created_at_i<{b}"));
        }
        throttle(&mut last_call).await;
        let page: HnSearch = client
            .get(format!("{HN_API}/search_by_date"))
            .query(&[("tags", "story"), ("numericFilters", filters.as_str()), ("hitsPerPage", "100")])
            .send()
            .await
            .map_err(net)?
            .error_for_status()
            .map_err(net)?
            .json()
            .await
            .map_err(net)?;
        if page.hits.is_empty() {
            break;
        }
        before = page.hits.iter().map(|h| h.created_at_i).min();

        for hit in page.hits {
            if cancel.is_cancelled() || p.fetched >= max_items {
                break 'pages;
            }
            p.fetched += 1;
            let Some(title) = hit.title.filter(|t| !t.is_empty()) else {
                p.skipped += 1;
                continue;
            };
            let mut body = String::new();
            if let Some(u) = &hit.url {
                body.push_str(u);
                body.push('\n');
            }
            if let Some(t) = &hit.story_text {
                body.push_str(&html_to_text(t));
                body.push('\n');
            }
            if with_comments {
                throttle(&mut last_call).await;
                let item = client
                    .get(format!("{HN_API}/items/{}", hit.object_id))
                    .send()
                    .await
                    .and_then(reqwest::Response::error_for_status);
                match item {
                    Ok(resp) => match resp.json::<HnItem>().await {
                        Ok(item) => {
                            let mut comments = Vec::new();
                            collect_comments(&item, &mut comments);
                            body.push_str(&comments.join("\n\n"));
                        }
                        Err(e) => tracing::debug!(error = %e, "hn item parse"),
                    },
                    Err(e) => tracing::debug!(error = %e, "hn item fetch"),
                }
            }
            let url = format!("https://news.ycombinator.com/item?id={}", hit.object_id);
            p.record(truth_lens::index_page(pool, &url, &title, &clip(body, MAX_BODY), false).await);
            if p.fetched.is_multiple_of(10) {
                report(p);
            }
        }
        report(p);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Stack Exchange
// ---------------------------------------------------------------------------

/// Common response wrapper. Errors come back as HTTP 400 with error_* fields.
#[derive(Deserialize)]
struct SeWrapper<T> {
    #[serde(default = "Vec::new")]
    items: Vec<T>,
    #[serde(default)]
    has_more: bool,
    quota_remaining: Option<i64>,
    /// Seconds the API asks us to wait before the next call to this method.
    backoff: Option<u64>,
    error_message: Option<String>,
}

#[derive(Deserialize)]
struct SeQuestion {
    question_id: u64,
    title: String,
    link: String,
    body: Option<String>,
}

#[derive(Deserialize)]
struct SeAnswer {
    question_id: u64,
    body: Option<String>,
}

async fn se_get<T: for<'de> Deserialize<'de>>(
    client: &reqwest::Client,
    path: &str,
    query: &[(&str, String)],
    backoff_until: &mut Instant,
) -> AppResult<SeWrapper<T>> {
    tokio::time::sleep(backoff_until.saturating_duration_since(Instant::now())).await;
    let resp = client.get(format!("{SE_API}{path}")).query(query).send().await.map_err(net)?;
    let w: SeWrapper<T> = resp.json().await.map_err(net)?;
    if let Some(msg) = &w.error_message {
        return Err(AppError::Invalid(format!("stack exchange: {msg}")));
    }
    *backoff_until = Instant::now() + Duration::from_secs(w.backoff.unwrap_or(0));
    Ok(w)
}

/// Decodes the HTML entities SE puts in titles ("&quot;", "&#39;").
fn se_title(t: &str) -> String {
    html_to_text(t)
}

#[allow(clippy::too_many_arguments)]
async fn stack_exchange(
    pool: &SqlitePool,
    client: &reqwest::Client,
    site: &str,
    tagged: Option<&str>,
    min_score: i64,
    max_items: u32,
    api_key: Option<&str>,
    cancel: &CancellationToken,
    p: &mut ImportProgress,
    report: &impl Fn(&ImportProgress),
) -> AppResult<()> {
    if site.is_empty() || !site.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return Err(AppError::Invalid(format!("bad site slug: {site:?}")));
    }
    let mut backoff_until = Instant::now();
    let mut page = 1u32;
    loop {
        if cancel.is_cancelled() || p.fetched >= max_items {
            break;
        }
        let mut q = vec![
            ("site", site.to_owned()),
            ("sort", "votes".to_owned()),
            ("order", "desc".to_owned()),
            ("min", min_score.to_string()),
            ("pagesize", "100".to_owned()),
            ("page", page.to_string()),
            ("filter", "withbody".to_owned()),
        ];
        if let Some(t) = tagged.filter(|t| !t.is_empty()) {
            q.push(("tagged", t.to_owned()));
        }
        if let Some(k) = api_key.filter(|k| !k.is_empty()) {
            q.push(("key", k.to_owned()));
        }
        let qs: SeWrapper<SeQuestion> = se_get(client, "/questions", &q, &mut backoff_until).await?;
        if qs.items.is_empty() {
            break;
        }

        // Top answers for this batch in one call (ids are ';'-joined).
        let ids = qs.items.iter().map(|q| q.question_id.to_string()).collect::<Vec<_>>().join(";");
        let mut aq = vec![
            ("site", site.to_owned()),
            ("sort", "votes".to_owned()),
            ("order", "desc".to_owned()),
            ("pagesize", "100".to_owned()),
            ("filter", "withbody".to_owned()),
        ];
        if let Some(k) = api_key.filter(|k| !k.is_empty()) {
            aq.push(("key", k.to_owned()));
        }
        let answers: SeWrapper<SeAnswer> =
            se_get(client, &format!("/questions/{ids}/answers"), &aq, &mut backoff_until).await?;

        let quota = answers.quota_remaining.or(qs.quota_remaining);
        if let Some(qr) = quota {
            p.note = Some(format!("API quota remaining today: {qr}"));
        }

        for question in &qs.items {
            if cancel.is_cancelled() || p.fetched >= max_items {
                break;
            }
            p.fetched += 1;
            let mut body = question.body.as_deref().map(html_to_text).unwrap_or_default();
            for a in answers.items.iter().filter(|a| a.question_id == question.question_id).take(3) {
                if let Some(b) = &a.body {
                    body.push_str("\n\n");
                    body.push_str(&html_to_text(b));
                }
            }
            p.record(
                truth_lens::index_page(pool, &question.link, &se_title(&question.title), &clip(body, MAX_BODY), false).await,
            );
        }
        report(p);

        if !qs.has_more {
            break;
        }
        if quota.is_some_and(|q| q < 4) {
            p.note = Some("stopped: Stack Exchange daily quota nearly used up (add an API key for 10k/day)".into());
            break;
        }
        page += 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hn_comment_tree_is_depth_first_and_capped() -> anyhow::Result<()> {
        let item: HnItem = serde_json::from_str(
            r#"{"text":null,"children":[
                {"text":"<p>first &amp; best</p>","children":[{"text":"reply","children":[]}]},
                {"text":"second","children":[]},
                {"text":null,"children":[]}]}"#,
        )?;
        let mut out = Vec::new();
        collect_comments(&item, &mut out);
        assert_eq!(out, vec!["first & best", "reply", "second"]);
        Ok(())
    }

    #[test]
    fn se_error_payload_parses() -> anyhow::Result<()> {
        let w: SeWrapper<SeQuestion> =
            serde_json::from_str(r#"{"error_id":502,"error_message":"too many requests from this IP","error_name":"throttle_violation"}"#)?;
        assert!(w.items.is_empty());
        assert_eq!(w.error_message.as_deref(), Some("too many requests from this IP"));
        Ok(())
    }

    #[test]
    fn clip_respects_char_boundaries() {
        assert_eq!(clip("héllo".into(), 2), "h");
        assert_eq!(clip("abc".into(), 10), "abc");
    }

    /// Live smoke test against the real APIs: `cargo test -- --ignored live_import`
    #[tokio::test]
    #[ignore = "hits the network"]
    async fn live_import_small() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let pool = crate::db::connect(&dir.path().join("t.db")).await?;
        let client = http_client()?;
        let hn = run(&pool, &client, ImportSpec::HackerNews { min_points: 800, since: None, max_items: 5, with_comments: true },
            CancellationToken::new(), |_| {}).await;
        println!("{hn:?}");
        assert!(hn.error.is_none() && hn.inserted == 5);
        let se = run(&pool, &client, ImportSpec::StackExchange { site: "unix".into(), tagged: Some("bash".into()), min_score: 100, max_items: 5, api_key: None },
            CancellationToken::new(), |_| {}).await;
        println!("{se:?}");
        assert!(se.error.is_none() && se.inserted == 5);
        let hits = truth_lens::search(&pool, "bash", 3).await?;
        println!("{:#?}", hits.iter().map(|h| (&h.domain, &h.title)).collect::<Vec<_>>());
        assert!(!hits.is_empty());
        Ok(())
    }
}
