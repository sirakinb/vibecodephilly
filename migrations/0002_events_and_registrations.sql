-- Events, the people registered for them, and who actually showed up.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- One row per event. `id` is a readable slug used in links (for example the door
-- check-in address). The external ids tie the event to its listing on each platform.
CREATE TABLE events (
  id                  TEXT PRIMARY KEY NOT NULL CHECK (id = lower(id) AND id NOT LIKE '% %'),
  title               TEXT NOT NULL,
  starts_at           TEXT,
  venue               TEXT,
  partiful_event_id   TEXT UNIQUE,
  eventbrite_event_id TEXT UNIQUE,
  created_at          TEXT NOT NULL
) STRICT;

-- One row per guest per event per platform, kept current by re-importing: a guest who
-- changes their RSVP updates their row instead of adding one. `answers` is the list of
-- questions the platform asked and what the guest said.
CREATE TABLE registrations (
  id               TEXT PRIMARY KEY NOT NULL,
  event_id         TEXT NOT NULL REFERENCES events (id),
  source           TEXT NOT NULL CHECK (source IN ('partiful', 'eventbrite', 'walk_in')),
  external_id      TEXT NOT NULL,
  external_user_id TEXT,
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email            TEXT,
  email_normalized TEXT CHECK (email_normalized = lower(email_normalized)),
  -- going, maybe, interested, invited, waitlist or declined (lower case).
  status           TEXT NOT NULL CHECK (length(status) > 0 AND status = lower(status)),
  -- The guest plus anyone they are bringing.
  party_size       INTEGER NOT NULL DEFAULT 1 CHECK (party_size >= 1),
  answers          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(answers) AND json_type(answers) = 'array'),
  note             TEXT,
  registered_at    TEXT,
  first_synced_at  TEXT NOT NULL,
  last_synced_at   TEXT NOT NULL,
  UNIQUE (event_id, source, external_id)
) STRICT;

CREATE INDEX registrations_event_status ON registrations (event_id, status);
CREATE INDEX registrations_email_normalized ON registrations (email_normalized);

-- Arrivals at the door. `registration_id` is empty for someone who came without an
-- RSVP. A registration can be checked in once.
CREATE TABLE check_ins (
  id              TEXT PRIMARY KEY NOT NULL,
  event_id        TEXT NOT NULL REFERENCES events (id),
  registration_id TEXT REFERENCES registrations (id),
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email           TEXT,
  party_size      INTEGER NOT NULL DEFAULT 1 CHECK (party_size >= 1),
  -- 'self' when the guest scanned the door code, 'staff' when someone checked them in.
  method          TEXT NOT NULL CHECK (method IN ('self', 'staff')),
  checked_in_at   TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX check_ins_once_per_registration ON check_ins (registration_id) WHERE registration_id IS NOT NULL;
CREATE INDEX check_ins_event ON check_ins (event_id, checked_in_at);
