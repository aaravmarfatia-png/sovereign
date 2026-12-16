-- Found by tests/latency.rs: "latest job per subscription" scanned the whole jobs table per row.
CREATE INDEX idx_jobs_sub ON cancellation_jobs(subscription_id, id);
