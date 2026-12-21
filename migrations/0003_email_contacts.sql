-- The email list, held in the database and mirrored to Resend.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- One row per email address. Rows start from the contacts already in Resend; people who
-- arrive through the website or an event are added here and then pushed out to Resend.
-- A row with no `resend_contact_id` has not reached Resend yet.
CREATE TABLE email_contacts (
  email_normalized  TEXT PRIMARY KEY NOT NULL CHECK (email_normalized = lower(email_normalized)),
  email             TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  first_name        TEXT,
  last_name         TEXT,
  -- 1 once the person has unsubscribed. An unsubscribe always wins: no import or sync
  -- may set this back to 0.
  unsubscribed      INTEGER NOT NULL DEFAULT 0 CHECK (unsubscribed IN (0, 1)),
  -- Where the address first came from: resend, website, partiful or eventbrite.
  source            TEXT NOT NULL,
  resend_contact_id TEXT UNIQUE,
  subscribed_at     TEXT,
  resend_synced_at  TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
) STRICT;

CREATE INDEX email_contacts_pending ON email_contacts (resend_contact_id) WHERE resend_contact_id IS NULL;
