-- SubKill: run options per job, and the local "money saved" ledger (PRD A.2).
ALTER TABLE cancellation_jobs ADD COLUMN dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1));
ALTER TABLE cancellation_jobs ADD COLUMN headed  INTEGER NOT NULL DEFAULT 0 CHECK (headed IN (0, 1));
-- Last needs_user / failure reason in the user's words, distinct from last_error (internal).
ALTER TABLE cancellation_jobs ADD COLUMN detail TEXT;

-- One row per confirmed cancellation. saved_minor = amount_minor x cycles in the
-- following 12 months. Never transmitted; the user may choose to share the total.
CREATE TABLE savings_ledger (
    id               INTEGER PRIMARY KEY,
    subscription_id  TEXT    REFERENCES subscriptions(id) ON DELETE SET NULL,
    job_id           INTEGER REFERENCES cancellation_jobs(id) ON DELETE SET NULL,
    service_name     TEXT    NOT NULL,
    amount_minor     INTEGER NOT NULL CHECK (amount_minor >= 0),
    currency         TEXT    NOT NULL CHECK (length(currency) = 3),
    cycles_per_year  INTEGER NOT NULL CHECK (cycles_per_year >= 0),
    saved_minor      INTEGER NOT NULL CHECK (saved_minor >= 0),
    created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE UNIQUE INDEX idx_ledger_one_per_job ON savings_ledger(job_id) WHERE job_id IS NOT NULL;
