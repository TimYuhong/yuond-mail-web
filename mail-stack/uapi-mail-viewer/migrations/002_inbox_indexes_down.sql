-- Run statements individually, outside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS alias_messages_inbox_idx;
DROP INDEX CONCURRENTLY IF EXISTS archived_messages_account_inbox_idx;
DROP INDEX CONCURRENTLY IF EXISTS archived_messages_inbox_idx;
