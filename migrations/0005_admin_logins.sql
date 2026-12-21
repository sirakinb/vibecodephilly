-- Who may open the admin portal.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote

-- One row per access code, created with scripts/create-admin-login.mjs. The passcode
-- itself is never stored: only a salted PBKDF2-SHA-512 hash of its secret part. `id` is
-- the public part of the passcode, used to find the row.
--   master  everything, including private guest details
--   events  every event, door view only
--   event   one event (`event_id`), door view only
-- Set `revoked_at` to switch a login off; it stops working on its next request.
CREATE TABLE admin_logins (
  id                  TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 8 AND 40),
  label               TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  role                TEXT NOT NULL CHECK (role IN ('master', 'events', 'event')),
  event_id            TEXT REFERENCES events (id),
  passcode_salt       TEXT NOT NULL,
  passcode_hash       TEXT NOT NULL,
  passcode_iterations INTEGER NOT NULL CHECK (passcode_iterations >= 1),
  created_at          TEXT NOT NULL,
  last_used_at        TEXT,
  revoked_at          TEXT,
  CHECK ((role = 'event') = (event_id IS NOT NULL))
) STRICT;
