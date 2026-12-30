package main

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// Require durable core tables with usable primary keys before sampling.
// Otherwise a superficially small number of point lookups could trigger scans.
const schemaSQL = `SELECT version FROM public.schema_migrations WHERE id=1 AND NOT EXISTS (
 SELECT FROM (VALUES ('admins'),('admin_sessions'),('accounts'),('aliases'),('audit_logs'),
 ('imap_sync_states'),('account_mailbox_settings'),('alias_messages'),('archived_messages'),
 ('alias_creation_tasks'),('alias_creation_task_items')) AS required(tbl)
 WHERE NOT EXISTS (
   SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_index i ON i.indrelid=c.oid
   WHERE c.oid=to_regclass('public.'||tbl) AND c.relkind='r' AND c.relpersistence='p'
     AND i.indisprimary AND i.indisvalid AND i.indisready AND i.indislive
 ))`

// A failed CREATE INDEX CONCURRENTLY may leave a named but unusable index.
// Check the target table, readiness, B-tree key order and (where applicable)
// predicate. Names in the report come exclusively from this constant table.
const indexSQL = `
WITH required(name,tbl,keys,predicate,kind) AS (VALUES
 ('aliases_account_address_idx','aliases','account_id,address,id','','core'),
 ('archived_messages_retention_idx','archived_messages','content_state,internal_date,id','','core'),
 ('alias_messages_alias_uid_idx','alias_messages','alias_id,mailbox_uid DESC','','core'),
 ('idx_mail_events_pending','mail_events','id','(processed = false)','events'),
 ('idx_mail_events_processed','mail_events','id DESC','(processed = true)','events'),
 ('archived_messages_inbox_idx','archived_messages','created_at DESC,id DESC','','inbox'),
 ('archived_messages_account_inbox_idx','archived_messages','account_id,created_at DESC,id DESC','','inbox'),
 ('alias_messages_inbox_idx','alias_messages','message_id,alias_id DESC','','inbox')
)
SELECT r.name,r.kind FROM required r
 WHERE (r.kind <> 'events' OR $1::boolean)
 AND NOT EXISTS (
   SELECT 1 FROM pg_catalog.pg_index i
   JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
   JOIN pg_catalog.pg_am a ON a.oid=c.relam AND a.amname='btree'
   WHERE i.indrelid=to_regclass('public.'||r.tbl)
     AND i.indexrelid=to_regclass('public.'||r.name)
     AND i.indisvalid AND i.indisready AND i.indislive
     AND coalesce(pg_get_expr(i.indpred,i.indrelid),'')=r.predicate
     AND (SELECT string_agg(pg_get_indexdef(i.indexrelid,k,false) ||
           CASE WHEN pg_index_column_has_property(i.indexrelid,k,'desc') THEN ' DESC' ELSE '' END,',' ORDER BY k)
           FROM generate_series(1,i.indnkeyatts) AS k)=r.keys
 ) ORDER BY r.name`

func checkIndexes(ctx context.Context, tx pgx.Tx, o options, r *report) error {
	rows, err := tx.Query(ctx, indexSQL, o.events)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name, kind string
		if e := rows.Scan(&name, &kind); e != nil {
			return e
		}
		if kind == "inbox" {
			r.OptionalIndexes = append(r.OptionalIndexes, name)
		} else {
			r.MissingIndexes = append(r.MissingIndexes, name)
		}
	}
	return rows.Err()
}

type queue struct {
	Pending    int  `json:"pending"`
	LowerBound bool `json:"lower_bound"`
	Retries    int  `json:"retried_in_sample"`
}

func (q *queue) inspect(ctx context.Context, tx pgx.Tx, maxPending int) string {
	var trigger bool
	// 29 = ROW + INSERT + DELETE + UPDATE (AFTER). A disabled or
	// replica-only trigger cannot deliver events for the normal API writer.
	if e := tx.QueryRow(ctx, `SELECT EXISTS(
   SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_attribute a ON a.attrelid=t.tgrelid
   WHERE t.tgrelid='public.alias_messages'::regclass AND t.tgname='mail_events_after_row'
     AND t.tgenabled IN ('O','A') AND t.tgtype=29 AND t.tgqual IS NULL
     AND t.tgfoid=to_regprocedure('public.mail_events_notify()')
     AND a.attname='otp' AND a.attnum=ANY(t.tgattr))`).Scan(&trigger); e != nil || !trigger {
		return "event_trigger"
	}
	if e := tx.QueryRow(ctx, `SELECT count(*),count(*) FILTER(WHERE attempts>0)
 FROM (SELECT attempts FROM public.mail_events WHERE NOT processed ORDER BY id LIMIT $1) pending`, maxPending+1).Scan(&q.Pending, &q.Retries); e != nil {
		return "event_sample"
	}
	q.LowerBound = q.Pending > maxPending
	if q.LowerBound {
		return "event_backlog"
	}
	return ""
}
