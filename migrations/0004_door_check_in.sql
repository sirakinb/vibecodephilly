-- Door check-in: one arrival per person, a birthday note, and what keeps staff devices
-- in step.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- The address a check-in belongs to, lower case, so a person with both a Partiful and
-- an Eventbrite RSVP (or a walk-in tapping twice) is checked in once.
ALTER TABLE check_ins ADD COLUMN email_normalized TEXT CHECK (email_normalized = lower(email_normalized));

-- Fill it in for any arrivals recorded before this migration. Only the earliest arrival
-- per address per event gets one, so the unique index below can always be built.
UPDATE check_ins
SET email_normalized = lower(trim(email))
WHERE email IS NOT NULL AND trim(email) <> ''
  AND id = (
    SELECT c.id FROM check_ins c
    WHERE c.event_id = check_ins.event_id AND lower(trim(c.email)) = lower(trim(check_ins.email))
    ORDER BY c.checked_in_at, c.id LIMIT 1
  );

CREATE UNIQUE INDEX check_ins_once_per_email ON check_ins (event_id, email_normalized) WHERE email_normalized IS NOT NULL;

-- Month and day only, offered after check-in and skippable. One row per address.
-- `source_check_in_id` is the arrival it was given at: only that same arrival may
-- change it, so nobody can overwrite a birthday by typing someone else's email.
CREATE TABLE birthdays (
  email_normalized   TEXT PRIMARY KEY NOT NULL CHECK (email_normalized = lower(email_normalized)),
  month              INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  day                INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
  source_check_in_id TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
) STRICT;

-- A counter per event that moves on every check-in and undo. Staff screens ask for it
-- every few seconds (one row) and only reload the guest list when it has changed.
CREATE TABLE event_activity (
  event_id   TEXT PRIMARY KEY NOT NULL REFERENCES events (id),
  version    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) STRICT;

-- Attempt counters for the door lookup and the admin login. `bucket` names what is
-- being limited and holds a hash, never an address or a passcode. A bucket starts over
-- when its window moves on.
CREATE TABLE rate_limits (
  bucket       TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
) STRICT;
