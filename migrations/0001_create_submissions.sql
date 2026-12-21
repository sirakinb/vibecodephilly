-- Website form submissions. D1 is the system of record.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- The forms the site accepts. A new form is one INSERT here, not a table rebuild.
CREATE TABLE submission_kinds (
  kind  TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL
) STRICT;

INSERT INTO submission_kinds (kind, label) VALUES
  ('talent', 'Talent network'),
  ('partner', 'Partner inquiry'),
  ('speak', 'Speaker application'),
  ('showcase', 'Showcase submission'),
  ('program', 'Program waitlist');

-- One row per distinct submission. `payload` holds the answers other than name and
-- email as a JSON object, shaped by src/lib/submissions/schema.ts at `payload_version`.
-- `dedupe_key` is a hash of the whole submission, so a retry or an identical resubmit
-- updates `last_submitted_at` instead of adding a second row.
CREATE TABLE submissions (
  id                TEXT PRIMARY KEY NOT NULL,
  kind              TEXT NOT NULL REFERENCES submission_kinds (kind),
  name              TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email             TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  email_normalized  TEXT NOT NULL CHECK (email_normalized = lower(email_normalized)),
  payload           TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  payload_version   INTEGER NOT NULL,
  source            TEXT NOT NULL DEFAULT 'website',
  dedupe_key        TEXT NOT NULL UNIQUE,
  submitted_at      TEXT NOT NULL,
  last_submitted_at TEXT NOT NULL
) STRICT;

CREATE INDEX submissions_kind_submitted_at ON submissions (kind, submitted_at);
CREATE INDEX submissions_email_normalized ON submissions (email_normalized);

-- People, derived from submissions: one row per email with their most recent name.
-- A view, so nothing here decides how D1 will later sync with the CRM or Resend.
CREATE VIEW contacts AS
SELECT
  s.email_normalized,
  (SELECT l.email FROM submissions l WHERE l.email_normalized = s.email_normalized
    ORDER BY l.last_submitted_at DESC, l.id LIMIT 1) AS email,
  (SELECT l.name FROM submissions l WHERE l.email_normalized = s.email_normalized
    ORDER BY l.last_submitted_at DESC, l.id LIMIT 1) AS name,
  group_concat(DISTINCT s.kind) AS kinds,
  count(*) AS submission_count,
  min(s.submitted_at) AS first_submitted_at,
  max(s.last_submitted_at) AS last_submitted_at
FROM submissions s
GROUP BY s.email_normalized;
