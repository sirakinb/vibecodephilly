-- One record per human, across every form, event and platform.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote
--
-- Additive only: two new tables, a nullable `person_id` on four existing tables, new
-- indexes, and the `contacts` view replaced by one built on people.

-- A person. Rows are never deleted when two turn out to be the same human: the newer
-- one is kept as a pointer (`merged_into`) to the one that carries on, so an old id can
-- still be followed. Everything else about a person (name, emails, history) is read
-- from the rows linked to them, through the `contacts` view below.
CREATE TABLE people (
  id          TEXT PRIMARY KEY NOT NULL,
  merged_into TEXT REFERENCES people (id),
  merged_at   TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK ((merged_into IS NULL) = (merged_at IS NULL)),
  CHECK (merged_into IS NULL OR merged_into <> id)
) STRICT;

CREATE INDEX people_merged_into ON people (merged_into) WHERE merged_into IS NOT NULL;

-- What a person is recognised by. Each value belongs to exactly one person.
--   email          an address, lower case
--   partiful_user  a Partiful account id, which is how a guest who gave no email is
--                  still the same person at their next event
CREATE TABLE person_identities (
  kind       TEXT NOT NULL CHECK (kind IN ('email', 'partiful_user')),
  value      TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 254 AND (kind <> 'email' OR value = lower(value))),
  person_id  TEXT NOT NULL REFERENCES people (id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, value)
) STRICT;

CREATE INDEX person_identities_person ON person_identities (person_id);

-- Empty until the Worker (worker/identity.ts) or the backfill below fills it in. A row
-- with no person yet is picked up by the next sync tick.
ALTER TABLE submissions ADD COLUMN person_id TEXT REFERENCES people (id);
ALTER TABLE registrations ADD COLUMN person_id TEXT REFERENCES people (id);
ALTER TABLE check_ins ADD COLUMN person_id TEXT REFERENCES people (id);
ALTER TABLE email_contacts ADD COLUMN person_id TEXT REFERENCES people (id);

CREATE INDEX submissions_person ON submissions (person_id);
CREATE INDEX registrations_person ON registrations (person_id);
CREATE INDEX check_ins_person ON check_ins (person_id);
CREATE INDEX email_contacts_person ON email_contacts (person_id);

-- Backfill. Working tables, dropped again at the end.
--
-- Every email and Partiful account seen anywhere is a node. A Partiful RSVP that has
-- both joins its email to its account, and everything joined together, however long the
-- chain, is one person. `root` names the group a node belongs to.
CREATE TABLE people_backfill (
  node  TEXT PRIMARY KEY NOT NULL,
  kind  TEXT NOT NULL,
  value TEXT NOT NULL,
  root  TEXT NOT NULL
) STRICT;

INSERT INTO people_backfill (node, kind, value, root)
WITH RECURSIVE
  nodes (node, kind, value) AS (
    SELECT 'email:' || email_normalized, 'email', email_normalized FROM registrations WHERE email_normalized IS NOT NULL
    UNION
    SELECT 'email:' || email_normalized, 'email', email_normalized FROM submissions
    UNION
    SELECT 'email:' || email_normalized, 'email', email_normalized FROM check_ins WHERE email_normalized IS NOT NULL
    UNION
    SELECT 'email:' || email_normalized, 'email', email_normalized FROM email_contacts
    UNION
    SELECT 'partiful_user:' || external_user_id, 'partiful_user', external_user_id FROM registrations
    WHERE source = 'partiful' AND external_user_id IS NOT NULL AND external_user_id <> ''
  ),
  pairs (email_node, user_node) AS (
    SELECT DISTINCT 'email:' || email_normalized, 'partiful_user:' || external_user_id FROM registrations
    WHERE source = 'partiful' AND email_normalized IS NOT NULL AND external_user_id IS NOT NULL AND external_user_id <> ''
  ),
  edges (a, b) AS (
    SELECT email_node, user_node FROM pairs
    UNION
    SELECT user_node, email_node FROM pairs
  ),
  reach (node, seen) AS (
    SELECT node, node FROM nodes
    UNION
    SELECT reach.node, edges.b FROM reach JOIN edges ON edges.a = reach.seen
  )
SELECT nodes.node, nodes.kind, nodes.value, min(reach.seen)
FROM nodes JOIN reach ON reach.node = nodes.node
GROUP BY nodes.node, nodes.kind, nodes.value;

-- One new person per group, and later per row that has nothing to be recognised by.
CREATE TABLE people_backfill_roots (
  root      TEXT PRIMARY KEY NOT NULL,
  person_id TEXT NOT NULL UNIQUE
) STRICT;

INSERT INTO people_backfill_roots (root, person_id)
SELECT root, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))
FROM (SELECT DISTINCT root FROM people_backfill);

INSERT INTO people (id, created_at, updated_at)
SELECT person_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM people_backfill_roots;

INSERT INTO person_identities (kind, value, person_id, created_at)
SELECT b.kind, b.value, r.person_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM people_backfill b JOIN people_backfill_roots r ON r.root = b.root;

UPDATE registrations SET person_id = coalesce(
  (SELECT i.person_id FROM person_identities i WHERE i.kind = 'email' AND i.value = registrations.email_normalized),
  (SELECT i.person_id FROM person_identities i WHERE i.kind = 'partiful_user' AND registrations.source = 'partiful' AND i.value = registrations.external_user_id)
);

UPDATE submissions SET person_id = (SELECT i.person_id FROM person_identities i WHERE i.kind = 'email' AND i.value = submissions.email_normalized);

UPDATE email_contacts SET person_id = (SELECT i.person_id FROM person_identities i WHERE i.kind = 'email' AND i.value = email_contacts.email_normalized);

-- An RSVP with no email and no Partiful account (an Eventbrite ticket with a blank
-- email, say) is still somebody: a person of their own.
INSERT INTO people_backfill_roots (root, person_id)
SELECT 'row:registrations:' || id, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))
FROM registrations WHERE person_id IS NULL;

INSERT INTO people (id, created_at, updated_at)
SELECT person_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM people_backfill_roots WHERE root LIKE 'row:registrations:%';

UPDATE registrations SET person_id = (SELECT r.person_id FROM people_backfill_roots r WHERE r.root = 'row:registrations:' || registrations.id)
WHERE person_id IS NULL;

-- An arrival belongs to whoever owns the email it was made with, or else to the person
-- behind the RSVP it checked in.
UPDATE check_ins SET person_id = coalesce(
  (SELECT i.person_id FROM person_identities i WHERE i.kind = 'email' AND i.value = check_ins.email_normalized),
  (SELECT g.person_id FROM registrations g WHERE g.id = check_ins.registration_id)
);

-- A walk-in who gave only a name.
INSERT INTO people_backfill_roots (root, person_id)
SELECT 'row:check_ins:' || id, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))
FROM check_ins WHERE person_id IS NULL;

INSERT INTO people (id, created_at, updated_at)
SELECT person_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM people_backfill_roots WHERE root LIKE 'row:check_ins:%';

UPDATE check_ins SET person_id = (SELECT r.person_id FROM people_backfill_roots r WHERE r.root = 'row:check_ins:' || check_ins.id)
WHERE person_id IS NULL;

DROP TABLE people_backfill_roots;
DROP TABLE people_backfill;

-- Set when a contact that was in Resend is no longer there, which means someone deleted
-- them by hand. The row and the person stay. They are not sent back to Resend, and they
-- are cleared again if the address ever reappears there.
ALTER TABLE email_contacts ADD COLUMN resend_deleted_at TEXT;

-- One row per person: who they are and what they have done. Replaces the first
-- `contacts` view, which only knew about website forms.
--   name             the most recent name they typed on a form, else on an RSVP, else
--                    the email list's, else what the door took down
--   email            the address to reach them at: one still subscribed if they have one
--   emails           every address they have used, as a JSON list
--   first_seen_at,
--   last_seen_at     UTC, across RSVPs, arrivals, forms and the email list
--   events_rsvped    events they said going, maybe, interested or waitlist to
--   events_going     events they said going to
--   events_attended  events they were checked in at
--   email_status     unsubscribed, subscribed, removed (deleted in Resend) or none
DROP VIEW contacts;

CREATE VIEW contacts AS
SELECT
  p.id AS person_id,
  coalesce(
    (SELECT s.name FROM submissions s WHERE s.person_id = p.id ORDER BY s.last_submitted_at DESC, s.id LIMIT 1),
    (SELECT g.name FROM registrations g WHERE g.person_id = p.id AND g.name <> 'Guest' ORDER BY coalesce(g.registered_at, g.first_synced_at) DESC, g.id LIMIT 1),
    (SELECT trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) FROM email_contacts c
      WHERE c.person_id = p.id AND trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) <> '' ORDER BY c.created_at, c.email_normalized LIMIT 1),
    (SELECT k.name FROM check_ins k WHERE k.person_id = p.id ORDER BY k.checked_in_at DESC, k.id LIMIT 1),
    (SELECT g.name FROM registrations g WHERE g.person_id = p.id ORDER BY g.id LIMIT 1)
  ) AS name,
  coalesce(
    (SELECT c.email FROM email_contacts c WHERE c.person_id = p.id ORDER BY c.unsubscribed, c.created_at, c.email_normalized LIMIT 1),
    (SELECT i.value FROM person_identities i WHERE i.person_id = p.id AND i.kind = 'email' ORDER BY i.created_at, i.value LIMIT 1)
  ) AS email,
  (SELECT json_group_array(e.value) FROM (SELECT i.value FROM person_identities i WHERE i.person_id = p.id AND i.kind = 'email' ORDER BY i.created_at, i.value) e) AS emails,
  nullif(min(
    coalesce((SELECT min(strftime('%Y-%m-%dT%H:%M:%SZ', coalesce(g.registered_at, g.first_synced_at))) FROM registrations g WHERE g.person_id = p.id), '9'),
    coalesce((SELECT min(strftime('%Y-%m-%dT%H:%M:%SZ', k.checked_in_at)) FROM check_ins k WHERE k.person_id = p.id), '9'),
    coalesce((SELECT min(strftime('%Y-%m-%dT%H:%M:%SZ', s.submitted_at)) FROM submissions s WHERE s.person_id = p.id), '9'),
    coalesce((SELECT min(strftime('%Y-%m-%dT%H:%M:%SZ', CASE WHEN c.subscribed_at LIKE '%+00' THEN substr(c.subscribed_at, 1, length(c.subscribed_at) - 3) ELSE coalesce(c.subscribed_at, c.created_at) END)) FROM email_contacts c WHERE c.person_id = p.id), '9')
  ), '9') AS first_seen_at,
  nullif(max(
    coalesce((SELECT max(strftime('%Y-%m-%dT%H:%M:%SZ', coalesce(g.registered_at, g.first_synced_at))) FROM registrations g WHERE g.person_id = p.id), ''),
    coalesce((SELECT max(strftime('%Y-%m-%dT%H:%M:%SZ', k.checked_in_at)) FROM check_ins k WHERE k.person_id = p.id), ''),
    coalesce((SELECT max(strftime('%Y-%m-%dT%H:%M:%SZ', s.last_submitted_at)) FROM submissions s WHERE s.person_id = p.id), ''),
    coalesce((SELECT max(strftime('%Y-%m-%dT%H:%M:%SZ', CASE WHEN c.subscribed_at LIKE '%+00' THEN substr(c.subscribed_at, 1, length(c.subscribed_at) - 3) ELSE coalesce(c.subscribed_at, c.created_at) END)) FROM email_contacts c WHERE c.person_id = p.id), '')
  ), '') AS last_seen_at,
  (SELECT count(DISTINCT g.event_id) FROM registrations g WHERE g.person_id = p.id AND g.status IN ('going', 'maybe', 'interested', 'waitlist')) AS events_rsvped,
  (SELECT count(DISTINCT g.event_id) FROM registrations g WHERE g.person_id = p.id AND g.status = 'going') AS events_going,
  (SELECT count(DISTINCT k.event_id) FROM check_ins k WHERE k.person_id = p.id) AS events_attended,
  (SELECT count(*) FROM submissions s WHERE s.person_id = p.id) AS submission_count,
  (SELECT group_concat(DISTINCT s.kind) FROM submissions s WHERE s.person_id = p.id) AS submission_kinds,
  CASE
    WHEN EXISTS (SELECT 1 FROM email_contacts c WHERE c.person_id = p.id AND c.unsubscribed = 1) THEN 'unsubscribed'
    WHEN EXISTS (SELECT 1 FROM email_contacts c WHERE c.person_id = p.id AND c.resend_deleted_at IS NULL) THEN 'subscribed'
    WHEN EXISTS (SELECT 1 FROM email_contacts c WHERE c.person_id = p.id) THEN 'removed'
    ELSE 'none'
  END AS email_status
FROM people p
WHERE p.merged_into IS NULL;
