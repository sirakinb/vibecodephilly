-- Web sign-in for the MCP server (worker/oauth.ts): the OAuth 2.1 authorization server
-- that lets a teammate connect from Claude, ChatGPT and other apps that sign in through
-- a browser instead of taking a pasted token.
-- Apply with: wrangler d1 migrations apply vibecodephilly --remote
--
-- Additive only: four new tables and their indexes. Nothing that exists is dropped,
-- renamed or rebuilt, and nothing here is read by the door, the portal or the sync.
--
-- No token, code or ticket is stored in any of these tables: only its SHA-256 hash.
-- Each is 256 random bits, so a fast hash is enough (as for `agent_tokens`).

-- The apps that have introduced themselves.
--   registered  the app registered itself here (dynamic client registration, RFC 7591).
--               `id` is the client id this server made for it.
--   document    the app is named by a web address that serves its details (a client ID
--               metadata document). `id` is that address, and the row is a copy kept
--               until `expires_at` so the address is not fetched on every step.
-- Anyone can add a row, so the table is bounded: an app that nobody has signed in with
-- is forgotten after two days, registrations are rate limited, and there is a ceiling
-- on apps nobody has used (worker/oauth.ts).
CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 8 AND 600),
  kind          TEXT NOT NULL CHECK (kind IN ('registered', 'document')),
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris) AND json_type(redirect_uris) = 'array'),
  created_at    TEXT NOT NULL,
  expires_at    TEXT
) STRICT;

CREATE INDEX oauth_clients_created ON oauth_clients (created_at);

-- A sign-in that is waiting on the teammate's answer: they have proved who they are
-- with their agent token and are looking at the page that asks whether to allow the
-- app. Made only after a good token, used once, and gone ten minutes later.
--   id_hash      the hash of the ticket in the page's form
--   browser_hash the hash of the browser's cookie, so the ticket works only where the
--                teammate signed in
--   access       the most the app may be given: what it asked for, capped by the token
CREATE TABLE oauth_requests (
  id_hash        TEXT PRIMARY KEY NOT NULL,
  browser_hash   TEXT NOT NULL,
  agent_token_id TEXT NOT NULL REFERENCES agent_tokens (id) ON DELETE CASCADE,
  client_id      TEXT NOT NULL,
  client_name    TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  state          TEXT,
  code_challenge TEXT NOT NULL,
  access         TEXT NOT NULL CHECK (access IN ('read', 'manage')),
  offline        INTEGER NOT NULL DEFAULT 0 CHECK (offline IN (0, 1)),
  resource       TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL
) STRICT;

CREATE INDEX oauth_requests_expires ON oauth_requests (expires_at);

-- One row each time a teammate allows an app: the connection between their agent token
-- and that app. It takes the token's label, so the audit trail still names the person,
-- and never more than the token's access.
--   access        'read' or 'manage'. What the app may do, checked against the agent
--                 token's own access on every request.
--   resource      the MCP server the tokens are for (their audience). A token is
--                 refused anywhere else.
--   code_*        the authorization code handed to the app: used once, within two
--                 minutes, and only with the matching PKCE verifier.
--   expires_at    when the connection ends if the app does not come back: moved on
--                 each time the app refreshes its tokens.
--   revoked_at    set to end the connection at once. `revoked_reason` says why:
--                 'staff' (disconnect_app), 'app' (the app signed out), 'reuse' (a
--                 refresh token or a code was presented twice).
-- Switching the agent token off (agent_tokens.revoked_at) ends every connection made
-- with it at once: each request reads the two together.
CREATE TABLE oauth_grants (
  id              TEXT PRIMARY KEY NOT NULL,
  agent_token_id  TEXT NOT NULL REFERENCES agent_tokens (id) ON DELETE CASCADE,
  client_id       TEXT NOT NULL,
  client_name     TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 100),
  redirect_uri    TEXT NOT NULL,
  access          TEXT NOT NULL CHECK (access IN ('read', 'manage')),
  offline         INTEGER NOT NULL DEFAULT 0 CHECK (offline IN (0, 1)),
  resource        TEXT NOT NULL,
  code_hash       TEXT UNIQUE,
  code_challenge  TEXT NOT NULL,
  code_expires_at TEXT NOT NULL,
  code_used_at    TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  last_used_at    TEXT,
  revoked_at      TEXT,
  revoked_reason  TEXT
) STRICT;

CREATE INDEX oauth_grants_token ON oauth_grants (agent_token_id, created_at);
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);
CREATE INDEX oauth_grants_expires ON oauth_grants (expires_at);

-- The tokens handed to an app for a connection.
--   access   sent with each MCP request. Lasts an hour.
--   refresh  swapped for a new pair. Lasts thirty days, works once (`used_at`), and a
--            second use ends the whole connection.
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  grant_id   TEXT NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
) STRICT;

CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);
