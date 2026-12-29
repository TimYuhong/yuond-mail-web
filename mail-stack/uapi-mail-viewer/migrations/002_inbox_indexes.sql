-- Optional PostgreSQL accelerator for /inbox and /recent-arrivals.
-- Run statements individually, outside a transaction. No data is rewritten.
CREATE INDEX CONCURRENTLY IF NOT EXISTS archived_messages_inbox_idx
    ON archived_messages (created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS archived_messages_account_inbox_idx
    ON archived_messages (account_id, created_at DESC, id DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS alias_messages_inbox_idx
    ON alias_messages (message_id, alias_id DESC);
