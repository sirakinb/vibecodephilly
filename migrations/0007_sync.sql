-- The scheduled sync: where each source stands, what every run did, and which platform
-- listings feed which event.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- One row per source, kept by worker/sync.ts. This is the current state: read it to see
-- whether a source is healthy.
--   partiful, eventbrite   events and their guests
--   resend_pull            Resend to the database
--   resend_push            the database to Resend
--   people                 links rows to people and tidies up
-- `next_due_at` is when the source should next run (empty means now). `lease_until` is
-- set while a run is in progress so two never overlap. `cursor` is the source's own
-- notes on where it left off. `warning` is something a person should look at even
-- though runs are succeeding. `last_checked_at` moves every time the source is looked
-- at, including when it had nothing to do. `last_success_at` moves when it did work.
CREATE TABLE sync_state (
  source               TEXT PRIMARY KEY NOT NULL,
  next_due_at          TEXT,
  lease_until          TEXT,
  last_started_at      TEXT,
  last_checked_at      TEXT,
  last_success_at      TEXT,
  last_failure_at      TEXT,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  warning              TEXT,
  cursor               TEXT CHECK (cursor IS NULL OR json_valid(cursor)),
  updated_at           TEXT NOT NULL
) STRICT;

INSERT INTO sync_state (source, updated_at) VALUES
  ('partiful', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('eventbrite', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('resend_pull', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('resend_push', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('people', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- One row per run that did something or failed. A run that found nothing to do leaves
-- no row. `counts` is a JSON object of numbers. `error` is short and never holds
-- anyone's details. Rows older than 30 days are removed by the people run.
CREATE TABLE sync_runs (
  id          TEXT PRIMARY KEY NOT NULL,
  source      TEXT NOT NULL,
  started_by  TEXT NOT NULL CHECK (started_by IN ('cron', 'manual')),
  started_at  TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  ok          INTEGER NOT NULL CHECK (ok IN (0, 1)),
  counts      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(counts) AND json_type(counts) = 'object'),
  error       TEXT CHECK (error IS NULL OR length(error) <= 300)
) STRICT;

CREATE INDEX sync_runs_started ON sync_runs (started_at);
CREATE INDEX sync_runs_source_started ON sync_runs (source, started_at);

-- One row per event listing found on a platform. The link to our own event is the
-- platform id on the `events` row (`partiful_event_id`, `eventbrite_event_id`).
--   owns_event        1 when the sync created the event from this listing, so its title,
--                     time and place follow the listing. An event made by hand is never
--                     changed.
--   guests_synced_at  the last time the whole guest list was read
--   guests_cursor     where a guest list too long for one run left off
--   guest_count       guests on the platform at the last full read
--   final             1 once a past event's guests have been read after it ended. It is
--                     not read again.
CREATE TABLE event_sync (
  source           TEXT NOT NULL CHECK (source IN ('partiful', 'eventbrite')),
  external_id      TEXT NOT NULL,
  title            TEXT NOT NULL,
  starts_at        TEXT,
  ends_at          TEXT,
  venue            TEXT,
  platform_status  TEXT,
  owns_event       INTEGER NOT NULL DEFAULT 0 CHECK (owns_event IN (0, 1)),
  guests_synced_at TEXT,
  guests_cursor    TEXT CHECK (guests_cursor IS NULL OR json_valid(guests_cursor)),
  guest_count      INTEGER,
  final            INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),
  discovered_at    TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (source, external_id)
) STRICT;

-- The email contacts Resend has not seen the latest of: never sent, or changed since.
-- A row is in step when `resend_synced_at` is not earlier than `updated_at`. To have a
-- change pushed (a new name, an unsubscribe), update the row and move `updated_at`.
CREATE INDEX email_contacts_to_push ON email_contacts (updated_at)
WHERE resend_deleted_at IS NULL AND (resend_contact_id IS NULL OR resend_synced_at IS NULL OR updated_at > resend_synced_at);
