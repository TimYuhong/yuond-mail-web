-- Reliable event feed for alias<->message changes.
--
-- The Go archiver writes alias_messages (alias_id, message_id, otp, created_at,
-- mailbox_uid) in the same transaction it archives a message. This migration adds
-- a lightweight event log plus an AFTER row trigger that records each
-- insert / delete / otp-change and wakes a listener via pg_notify.
--
-- The event row is written inside the same transaction as the triggering change,
-- so it rolls back together with it (no orphan events on rollback). pg_notify is
-- also transactional: the notification is only delivered after commit, and it
-- carries no payload (and never the OTP), so nothing sensitive leaves the DB.

CREATE TABLE IF NOT EXISTS mail_events (
    id              BIGSERIAL PRIMARY KEY,
    kind            TEXT    NOT NULL,
    alias_id        BIGINT  NOT NULL,
    message_id      BIGINT  NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at BIGINT,
    processed       BOOLEAN NOT NULL DEFAULT FALSE
);

-- FIFO drain of unprocessed rows, and bounded cleanup of processed rows.
CREATE INDEX IF NOT EXISTS idx_mail_events_pending
    ON mail_events (id) WHERE processed = false;
CREATE INDEX IF NOT EXISTS idx_mail_events_processed
    ON mail_events (id DESC) WHERE processed = true;

CREATE OR REPLACE FUNCTION mail_events_notify() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_kind        text;
    v_alias_id    bigint;
    v_message_id  bigint;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_kind := 'insert';
        v_alias_id := NEW.alias_id;
        v_message_id := NEW.message_id;
    ELSIF TG_OP = 'DELETE' THEN
        v_kind := 'delete';
        v_alias_id := OLD.alias_id;
        v_message_id := OLD.message_id;
    ELSE
        -- UPDATE OF otp only fires when otp is in the SET list; emit only when
        -- the value actually changed (e.g. Go retiring an old code with otp='').
        IF NEW.otp IS NOT DISTINCT FROM OLD.otp THEN
            RETURN NEW;
        END IF;
        v_kind := 'update';
        v_alias_id := NEW.alias_id;
        v_message_id := NEW.message_id;
    END IF;

    INSERT INTO public.mail_events (kind, alias_id, message_id)
    VALUES (v_kind, v_alias_id, v_message_id);

    -- Empty payload: the listener drains the table itself.
    PERFORM pg_notify('mail_events_channel', '');

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mail_events_after_row ON alias_messages;
CREATE TRIGGER mail_events_after_row
AFTER INSERT OR UPDATE OF otp OR DELETE ON alias_messages
FOR EACH ROW
EXECUTE FUNCTION mail_events_notify();
