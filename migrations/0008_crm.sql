-- The CRM and the MCP server: what staff record about a person, who changed what, a
-- fast list of everyone, a check-in switch per event, and tokens for teammates' AI tools.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote
--
-- Additive only: new tables, one nullable column on `events`, and new indexes. Nothing
-- that exists is dropped, renamed or rebuilt.

-- A name a member of staff has corrected by hand. It wins over every name that arrives
-- from a form, an RSVP or the email list, and is never overwritten by the sync.
CREATE TABLE person_profiles (
  person_id  TEXT PRIMARY KEY NOT NULL REFERENCES people (id),
  name       TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 200),
  updated_at TEXT NOT NULL
) STRICT;

-- Notes staff keep on a person. Never edited: a correction is a new note.
CREATE TABLE person_notes (
  id          TEXT PRIMARY KEY NOT NULL,
  person_id   TEXT NOT NULL REFERENCES people (id),
  body        TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  -- Who wrote it: an admin login or an agent token, with its label at the time.
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('login', 'token')),
  actor_id    TEXT NOT NULL,
  actor_label TEXT NOT NULL,
  created_at  TEXT NOT NULL
) STRICT;

CREATE INDEX person_notes_person ON person_notes (person_id, created_at);

-- Short labels on a person ("speaker", "sponsor lead"). Lower case, one row per label.
CREATE TABLE person_tags (
  person_id  TEXT NOT NULL REFERENCES people (id),
  tag        TEXT NOT NULL CHECK (tag = lower(tag) AND length(tag) BETWEEN 1 AND 40),
  created_at TEXT NOT NULL,
  PRIMARY KEY (person_id, tag)
) STRICT;

CREATE INDEX person_tags_tag ON person_tags (tag, person_id);

-- Every change made from the portal or the MCP server: who, when, what and to whom.
-- Written in the same transaction as the change it describes, and never edited.
--   action     person.rename, person.note, person.tag_add, person.tag_remove,
--              person.unsubscribe, person.merge, event.create, event.check_in,
--              check_in.create, check_in.undo, sync.run
--   person_id  follows the person if they are later merged into another record
--   detail     a small JSON object: what changed (never a passcode or a token)
CREATE TABLE audit_log (
  id          TEXT PRIMARY KEY NOT NULL,
  at          TEXT NOT NULL,
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('login', 'token')),
  actor_id    TEXT NOT NULL,
  actor_label TEXT NOT NULL,
  via         TEXT NOT NULL CHECK (via IN ('portal', 'mcp')),
  action      TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 60),
  person_id   TEXT,
  event_id    TEXT,
  detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail) AND json_type(detail) = 'object')
) STRICT;

CREATE INDEX audit_log_at ON audit_log (at);
CREATE INDEX audit_log_person ON audit_log (person_id, at) WHERE person_id IS NOT NULL;
CREATE INDEX audit_log_event ON audit_log (event_id, at) WHERE event_id IS NOT NULL;

-- Whether guests can check themselves in at /checkin/<event>. Empty means follow the
-- schedule: open from the start of the event's day in Philadelphia until 12 hours after
-- it starts. 'open' and 'closed' are a master login's override. Staff can always check
-- guests in from the door view, whatever this says.
ALTER TABLE events ADD COLUMN check_in TEXT CHECK (check_in IS NULL OR check_in IN ('open', 'closed'));

-- One row per person, for the People list: everything the list shows, searches, filters
-- and sorts by, so a page of people is read through an index and never by working out
-- every person's history. A copy of the `contacts` view plus staff's name, tags and
-- `events_joined`. Kept current by worker/crm-index.ts: at once after a change made in
-- the portal or over MCP, and within five minutes after anything the sync brings in.
--   name_key       what the list sorts by: the name in lower case, else the email
--   events_joined  events they were checked in at or said going to. Two or more is a
--                  returning guest.
CREATE TABLE person_index (
  person_id        TEXT PRIMARY KEY NOT NULL,
  name             TEXT,
  name_key         TEXT NOT NULL DEFAULT '',
  email            TEXT,
  emails           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(emails)),
  first_seen_at    TEXT NOT NULL DEFAULT '',
  last_seen_at     TEXT NOT NULL DEFAULT '',
  events_rsvped    INTEGER NOT NULL DEFAULT 0,
  events_going     INTEGER NOT NULL DEFAULT 0,
  events_attended  INTEGER NOT NULL DEFAULT 0,
  events_joined    INTEGER NOT NULL DEFAULT 0,
  submission_count INTEGER NOT NULL DEFAULT 0,
  submission_kinds TEXT,
  email_status     TEXT NOT NULL DEFAULT 'none',
  tags             TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  refreshed_at     TEXT NOT NULL
) STRICT;

CREATE INDEX person_index_name ON person_index (name_key, person_id);
CREATE INDEX person_index_last_seen ON person_index (last_seen_at, person_id);
CREATE INDEX person_index_first_seen ON person_index (first_seen_at, person_id);
CREATE INDEX person_index_attended ON person_index (events_attended, person_id);
CREATE INDEX person_index_status ON person_index (email_status, name_key, person_id);

-- What a person is found by in search: the words of their name, each email address and
-- its parts, in lower case. A search word matches the start of a term, which is a range
-- read of this table's primary key however many people there are.
CREATE TABLE person_terms (
  term      TEXT NOT NULL CHECK (length(term) BETWEEN 1 AND 254),
  person_id TEXT NOT NULL,
  PRIMARY KEY (term, person_id)
) STRICT;

CREATE INDEX person_terms_person ON person_terms (person_id);

-- How the index finds what changed since it last looked, without reading whole tables:
-- each of these is the column that moves when a row is added or changed.
CREATE INDEX registrations_last_synced ON registrations (last_synced_at);
CREATE INDEX check_ins_checked_in_at ON check_ins (checked_in_at);
CREATE INDEX submissions_last_submitted ON submissions (last_submitted_at);
CREATE INDEX email_contacts_updated ON email_contacts (updated_at);
CREATE INDEX people_updated ON people (updated_at);

-- Small computed answers kept for a while (the totals on the stats tool), so asking for
-- them often does not mean counting every table each time.
CREATE TABLE crm_cache (
  key         TEXT PRIMARY KEY NOT NULL,
  value       TEXT NOT NULL CHECK (json_valid(value)),
  computed_at TEXT NOT NULL
) STRICT;

-- Who may use the MCP server at /mcp. One row per teammate, created with
-- scripts/create-agent-token.mjs. The token itself is never stored: only a salted
-- SHA-256 hash of its secret part. `id` is the public part of the token, used to find
-- the row.
--   read    look things up
--   manage  everything read can do, plus make changes
-- Set `revoked_at` to switch a token off. It stops working on its next request.
CREATE TABLE agent_tokens (
  id           TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 8 AND 40),
  label        TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  access       TEXT NOT NULL CHECK (access IN ('read', 'manage')),
  token_salt   TEXT NOT NULL,
  token_hash   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
) STRICT;
