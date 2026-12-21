-- Deleting. The database is the record: a person or an address is deleted here, and
-- only here. Resend follows.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote
--
--   deleted here       the scheduled sync deletes the address in Resend (within about
--                      five minutes), and nothing brings the person back: not a pull
--                      from Resend, not a guest list read again from Partiful or
--                      Eventbrite
--   deleted in Resend  not a way to delete. The address is still here, so the sync
--                      puts it back in Resend, unsubscribed if it was unsubscribed
--
-- Additive only: two new tables, three triggers, and one clean-up of a mark that is no
-- longer used. Nothing that exists is dropped, renamed or rebuilt.

-- Addresses deleted from `email_contacts`. A row is written by the trigger below
-- whichever way the delete was made (the portal, the MCP server, or SQL by hand), so
-- there is no way to delete an address here without Resend being told.
--   resend_removed_at  when the delete reached Resend. Empty while it is still waiting.
--   unsubscribed       kept so that an unsubscribe outlives a delete: if the address
--                      ever comes back, it comes back unsubscribed.
-- A row is forgotten a week after Resend has been told, unless it holds an unsubscribe
-- or something of that address is still in the database (worker/identity.ts).
CREATE TABLE email_removals (
  email_normalized  TEXT PRIMARY KEY NOT NULL CHECK (email_normalized = lower(email_normalized)),
  resend_contact_id TEXT,
  unsubscribed      INTEGER NOT NULL DEFAULT 0 CHECK (unsubscribed IN (0, 1)),
  removed_at        TEXT NOT NULL,
  resend_removed_at TEXT
) STRICT;

CREATE INDEX email_removals_waiting ON email_removals (removed_at) WHERE resend_removed_at IS NULL;

CREATE TRIGGER email_contacts_removed AFTER DELETE ON email_contacts
BEGIN
  INSERT OR REPLACE INTO email_removals (email_normalized, resend_contact_id, unsubscribed, removed_at, resend_removed_at)
  VALUES (
    OLD.email_normalized,
    coalesce(OLD.resend_contact_id, (SELECT r.resend_contact_id FROM email_removals r WHERE r.email_normalized = OLD.email_normalized)),
    max(OLD.unsubscribed, coalesce((SELECT r.unsubscribed FROM email_removals r WHERE r.email_normalized = OLD.email_normalized), 0)),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    NULL
  );
END;

-- An address that comes back (the person fills in a form or RSVPs again) is a contact
-- once more: the removal is dropped, and an unsubscribe it held is carried over and
-- sent to Resend at the next push.
CREATE TRIGGER email_contacts_returned AFTER INSERT ON email_contacts
WHEN EXISTS (SELECT 1 FROM email_removals r WHERE r.email_normalized = NEW.email_normalized)
BEGIN
  UPDATE email_contacts SET unsubscribed = 1, resend_synced_at = NULL
  WHERE email_normalized = NEW.email_normalized AND unsubscribed = 0
    AND EXISTS (SELECT 1 FROM email_removals r WHERE r.email_normalized = NEW.email_normalized AND r.unsubscribed = 1);
  DELETE FROM email_removals WHERE email_normalized = NEW.email_normalized;
END;

-- RSVPs deleted from `registrations` that came from Partiful or Eventbrite. The guest
-- is still on the platform's list, so without this the next read of that list would
-- add them again. Only the platform's own id for the RSVP is kept, nothing about the
-- person. To let one back in, delete its row here.
CREATE TABLE registration_removals (
  event_id    TEXT NOT NULL,
  source      TEXT NOT NULL,
  external_id TEXT NOT NULL,
  removed_at  TEXT NOT NULL,
  PRIMARY KEY (event_id, source, external_id)
) STRICT;

CREATE TRIGGER registrations_removed AFTER DELETE ON registrations
WHEN OLD.source IN ('partiful', 'eventbrite')
BEGIN
  INSERT OR REPLACE INTO registration_removals (event_id, source, external_id, removed_at)
  VALUES (OLD.event_id, OLD.source, OLD.external_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

-- A deleted RSVP stays deleted, whoever tries to write it: the scheduled sync or an
-- import script. The row is skipped and the rest of the statement carries on.
CREATE TRIGGER registrations_stay_removed BEFORE INSERT ON registrations
WHEN EXISTS (SELECT 1 FROM registration_removals x WHERE x.event_id = NEW.event_id AND x.source = NEW.source AND x.external_id = NEW.external_id)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- `email_contacts.resend_deleted_at` marked a contact someone had deleted in Resend,
-- which then stayed out of Resend for good. That is no longer how it works: such a
-- contact is put back. Any that carry the mark are cleared so the next push restores
-- them. The column stays (nothing is dropped) and is no longer written.
UPDATE email_contacts SET resend_deleted_at = NULL, resend_contact_id = NULL, resend_synced_at = NULL WHERE resend_deleted_at IS NOT NULL;
