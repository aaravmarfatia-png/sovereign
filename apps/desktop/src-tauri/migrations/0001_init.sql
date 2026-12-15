-- Sovereign: initial schema. Embedded with sqlx::migrate!() and applied on startup.
-- Conventions:
--   * Money is stored as INTEGER minor units (cents). Never REAL.
--   * Timestamps are TEXT in RFC 3339 UTC; calendar dates are TEXT 'YYYY-MM-DD'.
--   * Enums are TEXT with CHECK constraints that mirror the Rust enums in models.rs.
--   * Secrets are never stored here. SubKill rows hold only a keychain *reference*.

-- =====================================================================
-- Pillar I: Truth Lens (trusted index + FTS5)
-- =====================================================================

CREATE TABLE trusted_domains (
    id              INTEGER PRIMARY KEY,
    domain          TEXT    NOT NULL UNIQUE COLLATE NOCASE,   -- e.g. 'news.ycombinator.com'
    source          TEXT    NOT NULL CHECK (source IN ('seed_pre2023', 'forum', 'user')),
    trust_weight    REAL    NOT NULL DEFAULT 1.0 CHECK (trust_weight BETWEEN 0.0 AND 10.0),
    first_seen_year INTEGER,                                   -- evidence of pre-2023 existence
    blocked         INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),  -- user can demote a domain
    note            TEXT,
    added_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE indexed_pages (
    id            INTEGER PRIMARY KEY,
    domain_id     INTEGER NOT NULL REFERENCES trusted_domains(id) ON DELETE CASCADE,
    url           TEXT    NOT NULL UNIQUE,
    title         TEXT    NOT NULL DEFAULT '',
    body          TEXT    NOT NULL DEFAULT '',
    published_at  TEXT,                                        -- 'YYYY-MM-DD' when known
    fetched_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    content_hash  TEXT    NOT NULL                             -- sha256 hex, skip re-index if unchanged
);
CREATE INDEX idx_pages_domain ON indexed_pages(domain_id);

-- External-content FTS5 table: text lives once in indexed_pages, FTS holds only the index.
CREATE VIRTUAL TABLE pages_fts USING fts5(
    title,
    body,
    content       = 'indexed_pages',
    content_rowid = 'id',
    tokenize      = 'porter unicode61 remove_diacritics 2',
    prefix        = '2 3'
);

CREATE TRIGGER pages_ai AFTER INSERT ON indexed_pages BEGIN
    INSERT INTO pages_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER pages_ad AFTER DELETE ON indexed_pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER pages_au AFTER UPDATE OF title, body ON indexed_pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
    INSERT INTO pages_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;

-- Ranking query used by the search command (Phase 3). Title hits weigh 4x body hits.
-- bm25() is negative (lower = better), so MULTIPLYING by trust_weight ranks trusted domains higher:
--   SELECT p.id, p.url, p.title, d.domain,
--          snippet(pages_fts, 1, '[', ']', '…', 16) AS snippet,
--          bm25(pages_fts, 4.0, 1.0) * d.trust_weight AS score
--   FROM pages_fts
--   JOIN indexed_pages p ON p.id = pages_fts.rowid
--   JOIN trusted_domains d ON d.id = p.domain_id
--   WHERE pages_fts MATCH ?1 AND d.blocked = 0 AND d.trust_weight > 0
--   ORDER BY score LIMIT ?2;

-- =====================================================================
-- Pillar II: SubKill (subscriptions + cancellation queue)
-- =====================================================================

CREATE TABLE subscriptions (
    id               TEXT    PRIMARY KEY,                      -- UUIDv4; also the keychain account key
    service_name     TEXT    NOT NULL,
    login_url        TEXT    NOT NULL,
    billing_url      TEXT,                                     -- discovered or user-supplied
    keychain_service TEXT    NOT NULL DEFAULT 'app.sovereign.subkill',
    username_hint    TEXT,                                     -- e.g. 'a***@gmail.com', display only
    amount_minor     INTEGER CHECK (amount_minor >= 0),
    currency         TEXT    NOT NULL DEFAULT 'USD' CHECK (length(currency) = 3),
    billing_cycle    TEXT    NOT NULL DEFAULT 'monthly'
                     CHECK (billing_cycle IN ('weekly', 'monthly', 'quarterly', 'yearly', 'unknown')),
    next_renewal     TEXT,                                     -- 'YYYY-MM-DD'
    script_id        TEXT    NOT NULL DEFAULT 'generic',       -- which Playwright flow to run
    status           TEXT    NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'cancel_pending', 'cancelled', 'error')),
    created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE cancellation_jobs (
    id              INTEGER PRIMARY KEY,
    subscription_id TEXT    NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    status          TEXT    NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'needs_user', 'succeeded', 'failed')),
    attempt         INTEGER NOT NULL DEFAULT 0,
    current_step    TEXT,                                      -- e.g. 'login', 'find_billing', 'confirm_cancel'
    last_error      TEXT,
    evidence_path   TEXT,                                      -- screenshot of the final confirmation page
    queued_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    started_at      TEXT,
    finished_at     TEXT
);
-- Only one live job per subscription.
CREATE UNIQUE INDEX idx_jobs_one_live
    ON cancellation_jobs(subscription_id) WHERE status IN ('queued', 'running', 'needs_user');
CREATE INDEX idx_jobs_status ON cancellation_jobs(status, queued_at);

-- =====================================================================
-- Pillar V: Life Vault (OCR'd documents + FTS5)
-- =====================================================================

CREATE TABLE vault_documents (
    id              INTEGER PRIMARY KEY,
    sha256          TEXT    NOT NULL UNIQUE,                   -- dedupe: the same file dropped twice is a no-op
    original_name   TEXT    NOT NULL,
    stored_path     TEXT    NOT NULL UNIQUE,                   -- absolute path after rename/move
    mime            TEXT    NOT NULL,
    doc_type        TEXT    NOT NULL DEFAULT 'unknown'
                    CHECK (doc_type IN ('medical_bill', 'utility_bill', 'invoice', 'receipt', 'bank_statement',
                                        'tax_form', 'insurance', 'id_document', 'contract', 'letter', 'unknown')),
    doc_date        TEXT,                                      -- 'YYYY-MM-DD', best date found in text
    amount_minor    INTEGER CHECK (amount_minor >= 0),
    currency        TEXT    CHECK (currency IS NULL OR length(currency) = 3),
    ocr_text        TEXT    NOT NULL DEFAULT '',
    ocr_confidence  REAL    CHECK (ocr_confidence IS NULL OR ocr_confidence BETWEEN 0.0 AND 100.0),
    status          TEXT    NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'filed', 'needs_review', 'failed')),
    error           TEXT,
    created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    processed_at    TEXT
);
CREATE INDEX idx_docs_type_date ON vault_documents(doc_type, doc_date);
CREATE INDEX idx_docs_status    ON vault_documents(status);

CREATE VIRTUAL TABLE vault_fts USING fts5(
    original_name,
    ocr_text,
    content       = 'vault_documents',
    content_rowid = 'id',
    tokenize      = 'porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER vault_ai AFTER INSERT ON vault_documents BEGIN
    INSERT INTO vault_fts(rowid, original_name, ocr_text) VALUES (new.id, new.original_name, new.ocr_text);
END;
CREATE TRIGGER vault_ad AFTER DELETE ON vault_documents BEGIN
    INSERT INTO vault_fts(vault_fts, rowid, original_name, ocr_text)
        VALUES ('delete', old.id, old.original_name, old.ocr_text);
END;
CREATE TRIGGER vault_au AFTER UPDATE OF original_name, ocr_text ON vault_documents BEGIN
    INSERT INTO vault_fts(vault_fts, rowid, original_name, ocr_text)
        VALUES ('delete', old.id, old.original_name, old.ocr_text);
    INSERT INTO vault_fts(rowid, original_name, ocr_text) VALUES (new.id, new.original_name, new.ocr_text);
END;

-- =====================================================================
-- App settings (small key/value; user content itself lives as files in the vault dir)
-- =====================================================================

CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL            -- JSON-encoded
);
