use std::{path::Path, str::FromStr, time::Duration};

use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};

use crate::error::{AppError, AppResult};

/// Opens (creating if needed) the local database and applies embedded migrations.
pub async fn connect(path: &Path) -> AppResult<SqlitePool> {
    let opts = SqliteConnectOptions::from_str("sqlite://")?
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal) // readers never block the writer
        .synchronous(SqliteSynchronous::Normal) // safe with WAL, much faster than FULL
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));

    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(opts)
        .await?;

    sqlx::migrate!("./migrations").run(&pool).await?;
    Ok(pool)
}

/// Opens a database the desktop app already created and migrated. Used by the
/// native host, which must never create a file or run migrations on its own.
pub async fn open_existing(path: &Path) -> AppResult<SqlitePool> {
    if !path.exists() {
        return Err(AppError::NotFound(format!(
            "no database at {} (open the Sovereign app once)",
            path.display()
        )));
    }
    let opts = SqliteConnectOptions::from_str("sqlite://")?
        .filename(path)
        .create_if_missing(false)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new().max_connections(2).connect_with(opts).await?;
    let (ok,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM sqlite_master WHERE name IN ('pages_fts', 'trusted_domains')")
            .fetch_one(&pool)
            .await?;
    if ok != 2 {
        pool.close().await;
        return Err(AppError::NotFound("database has no Truth Lens schema yet (open the Sovereign app once)".into()));
    }
    Ok(pool)
}

/// Where Tauri's `app_data_dir()` puts the database for our identifier.
/// Tauri resolves app_data_dir as `dirs::data_dir()/<identifier>`, so the host
/// (which has no Tauri context) computes the same path.
pub fn default_db_path() -> Option<std::path::PathBuf> {
    dirs::data_dir().map(|d| d.join(crate::APP_IDENTIFIER).join(DB_FILE))
}

pub const DB_FILE: &str = "sovereign.db";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Subscription, SubscriptionStatus, BillingCycle};

    #[tokio::test]
    async fn migration_fts_and_row_mapping() -> anyhow::Result<()> {
        let path = std::env::temp_dir().join(format!("sovereign-test-{}.db", uuid::Uuid::new_v4()));
        let pool = connect(&path).await?;

        sqlx::query("INSERT INTO trusted_domains (domain, source, trust_weight) VALUES ('forum.example.net', 'forum', 2.0)")
            .execute(&pool).await?;
        sqlx::query("INSERT INTO indexed_pages (domain_id, url, title, body, content_hash) VALUES ((SELECT id FROM trusted_domains WHERE domain = 'forum.example.net'), 'https://forum.example.net/t/1', 'Rust ownership explained', 'Borrowing and lifetimes in practice', 'h')")
            .execute(&pool).await?;
        let (url,): (String,) = sqlx::query_as(
            "SELECT p.url FROM pages_fts JOIN indexed_pages p ON p.id = pages_fts.rowid WHERE pages_fts MATCH ?1",
        ).bind("lifetime*").fetch_one(&pool).await?;
        assert!(url.contains("forum.example.net"));

        sqlx::query("INSERT INTO subscriptions (id, service_name, login_url, billing_cycle, next_renewal) VALUES ('abc', 'Gym', 'https://x', 'yearly', '2026-04-15')")
            .execute(&pool).await?;
        let s: Subscription = sqlx::query_as("SELECT * FROM subscriptions").fetch_one(&pool).await?;
        assert_eq!(s.status, SubscriptionStatus::Active);
        assert_eq!(s.billing_cycle, BillingCycle::Yearly);
        assert_eq!(s.next_renewal.map(|d| d.to_string()).as_deref(), Some("2026-04-15"));

        // CHECK constraints reject values Rust doesn't know about.
        assert!(sqlx::query("UPDATE subscriptions SET status = 'paused'").execute(&pool).await.is_err());

        pool.close().await;
        let _ = std::fs::remove_file(&path);
        Ok(())
    }
}
