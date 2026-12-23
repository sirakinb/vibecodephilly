// Web sign-in for the MCP server (worker/oauth.ts): the discovery documents, apps
// introducing themselves, the sign-in and consent pages, codes, tokens, refreshing,
// ending a connection, and every way each of those is refused. The real Worker code
// runs against a SQLite-backed D1 binding, and nothing leaves the machine: an app's
// details "on the web" come from a fake fetch. Everyone and every app here is made up.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { LIFETIMES, redirectAllowed } from "../worker/oauth.ts";
import { STORE, addToken, binding, callAdmin, crmDb, personId, rows, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const ORIGIN = "https://worker.test.invalid";
const MCP = `${ORIGIN}/mcp`;
const CALLBACK = "https://app.example.com/oauth/callback";
const real = { now: clock.now, sleep: clock.sleep, fetch: globalThis.fetch };
beforeEach(() => {
  clock.now = () => NOW;
  clock.sleep = async () => {};
});
afterEach(() => {
  clock.now = () => NOW;
  globalThis.fetch = real.fetch;
});
process.on("exit", () => Object.assign(clock, { now: real.now, sleep: real.sleep }));

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sha = (text) => createHash("sha256").update(text).digest();
const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(sha(verifier)) };
};
const unescape = (text) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
// The hidden fields of a page's form, as the browser would send them back.
const hiddenFields = (page) => Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], unescape(m[2])]));
const cookieOf = (res) => /(__Host-vcp-oauth=[A-Za-z0-9_-]{43})/.exec(res.headers.get("Set-Cookie") ?? "")?.[1];

// One request to the Worker. `form` is sent as a browser sends a form, `json` as JSON.
async function call(db, path, { method, headers = {}, form, json, cookie, ip = "203.0.113.9", origin = ORIGIN, env, tally } = {}) {
  const body = form ? new URLSearchParams(form).toString() : json !== undefined ? (typeof json === "string" ? json : JSON.stringify(json)) : undefined;
  const request = new Request(`${origin}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(ip ? { "CF-Connecting-IP": ip } : {}),
      ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body,
    redirect: "manual",
  });
  const res = await worker.fetch(request, tally ? { ...workerEnv(db, env), DB: binding(db, tally) } : workerEnv(db, env));
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, text, body: parsed };
}

// A form posted from the sign-in pages, as a browser on those pages sends it.
// `from` is the site the browser says the form was sent from.
const post = (db, form, cookie, { from = ORIGIN, headers, ...options } = {}) => call(db, "/oauth/authorize", { form, cookie, headers: { Origin: from, "Sec-Fetch-Site": "same-origin", ...headers }, ...options });

const register = (db, over = {}, options = {}) => call(db, "/oauth/register", { json: { client_name: "Notebook", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...over }, ...options });

const authorizeUrl = (params) => `/oauth/authorize?${new URLSearchParams(params)}`;

// What an app sends a teammate's browser to.
function asking(clientId, over = {}) {
  const proof = pkce();
  const params = { response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "state-123", code_challenge: proof.challenge, code_challenge_method: "S256", scope: "read manage offline_access", resource: MCP, ...over };
  for (const [name, value] of Object.entries(params)) if (value === undefined) delete params[name];
  return { params, proof };
}

// The whole way through as a teammate allowing an app: [the answer the app gets back, its PKCE proof].
async function allow(db, token, { clientId, over, choose, action = "allow" } = {}) {
  const id = clientId ?? (await register(db)).body.client_id;
  const { params, proof } = asking(id, over);
  const page = await call(db, authorizeUrl(params));
  assert.equal(page.status, 200, page.text.slice(0, 300));
  const cookie = cookieOf(page);
  const consent = await post(db, { ...hiddenFields(page.text), token, action: "continue" }, cookie);
  assert.equal(consent.status, 200, consent.text.slice(0, 300));
  const done = await post(db, { ...hiddenFields(consent.text), ...(choose ? { access: choose } : {}), action }, cookie);
  assert.equal(done.status, 303);
  const back = new URL(done.headers.get("Location"));
  return { back, proof, clientId: id, params, consent, cookie };
}

const exchange = (db, fields, options) => call(db, "/oauth/token", { form: { grant_type: "authorization_code", ...fields }, ...options });
const refresh = (db, fields, options) => call(db, "/oauth/token", { form: { grant_type: "refresh_token", ...fields }, ...options });

// A teammate connects an app and the app swaps its code: the tokens it now holds.
async function connect(db, token, options = {}) {
  const { back, proof, clientId } = await allow(db, token, options);
  const swapped = await exchange(db, { code: back.searchParams.get("code"), code_verifier: proof.verifier, client_id: clientId, redirect_uri: options.over?.redirect_uri ?? CALLBACK, resource: MCP });
  assert.equal(swapped.status, 200, swapped.text);
  return { ...swapped.body, clientId };
}

let nextId = 0;
// A call to /mcp in the earlier protocol: [status, body], with the response's headers.
async function mcp(db, token, method, params, options = {}) {
  const res = await call(db, "/mcp", { json: { jsonrpc: "2.0", id: ++nextId, method, ...(params ? { params } : {}) }, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Accept: "application/json, text/event-stream" }, ...options });
  return Object.assign([res.status, res.body], { headers: res.headers });
}
const tool = async (db, token, name, args = {}) => {
  const [status, body] = await mcp(db, token, "tools/call", { name, arguments: args });
  assert.equal(status, 200, JSON.stringify(body));
  return Object.assign(body.result.structuredContent, { isError: body.result.isError });
};

async function setup() {
  const made = await crmDb();
  const manage = await addToken(made.db, "manage", "Sam Lee");
  const read = await addToken(made.db, "read", "Riley Park");
  return { ...made, manage, read };
}
const grants = (db) => rows(db, "SELECT * FROM oauth_grants ORDER BY created_at, rowid");

// Discovery --------------------------------------------------------------------------------

test("an app with no token is told where to sign in, and the two documents say how", async () => {
  const { db, manage } = await setup();
  const [status, body] = await mcp(db, null, "tools/list");
  assert.deepEqual([status, body], [401, { error: "unauthorized" }]);
  const challenge = (await mcp(db, null, "tools/list")).headers.get("WWW-Authenticate");
  assert.equal(challenge, `Bearer realm="vibe-code-philly", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="read manage"`);

  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const res = await call(db, path);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { resource: MCP, authorization_servers: [ORIGIN], scopes_supported: ["read", "manage"], bearer_methods_supported: ["header"], resource_name: "Vibe Code Philly" });
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(res.headers.get("Content-Type"), /^application\/json/);
  }
  const server = await call(db, "/.well-known/oauth-authorization-server");
  assert.deepEqual(server.body, {
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/oauth/authorize`,
    token_endpoint: `${ORIGIN}/oauth/token`,
    registration_endpoint: `${ORIGIN}/oauth/register`,
    revocation_endpoint: `${ORIGIN}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["read", "manage", "offline_access"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });
  // The documents are read-only, and nothing else lives under those addresses.
  assert.equal((await call(db, "/.well-known/oauth-authorization-server", { method: "POST" })).status, 405);
  assert.equal((await call(db, "/.well-known/oauth-authorization-server", { method: "OPTIONS" })).status, 204);
  for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-nothing", "/oauth/nothing", "/oauth/"]) assert.equal((await call(db, path)).status, 404, path);
  for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) assert.equal((await call(db, path)).status, 405, path);
  assert.equal((await call(db, "/oauth/authorize", { method: "DELETE" })).status, 405);

  // Asking with no token is how an app finds the sign-in, so it is never counted as a
  // wrong guess: after many of them a good token from the same network still works.
  for (let n = 0; n < 25; n++) assert.equal((await mcp(db, null, "ping"))[0], 401);
  assert.equal((await mcp(db, manage.token, "ping"))[0], 200);
  assert.deepEqual(rows(db, "SELECT * FROM rate_limits"), []);
});

// Apps introducing themselves ---------------------------------------------------------------

test("an app can register itself, as a public client with safe addresses only", async () => {
  const { db } = await setup();
  const made = await register(db, { client_name: "  Note\u202ebook\u0000  <b>Pro</b> ", redirect_uris: [CALLBACK, "http://127.0.0.1:8123/callback", "http://localhost/cb", "http://[::1]:9/cb"], application_type: "native", token_endpoint_auth_method: "client_secret_basic", client_secret: "ignored" });
  assert.equal(made.status, 201, made.text);
  assert.match(made.body.client_id, /^vcpc_[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(
    { ...made.body, client_id: "x" },
    { client_id: "x", client_id_issued_at: Math.floor(NOW / 1000), client_name: "Note book <b>Pro</b>", redirect_uris: [CALLBACK, "http://127.0.0.1:8123/callback", "http://localhost/cb", "http://[::1]:9/cb"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", application_type: "native" },
  );
  assert.equal("client_secret" in made.body, false);
  assert.equal((await register(db, { client_name: undefined })).body.client_name, "An app");

  const badUris = [
    undefined,
    [],
    "https://app.example.com/cb",
    ["http://app.example.com/cb"],
    ["https://app.example.com/cb#part"],
    ["https://user:pass@app.example.com/cb"],
    ["javascript:alert(1)"],
    ["data:text/html,hi"],
    ["cursor://callback"],
    ["http://127.0.0.1.evil.example/cb"],
    ["http://192.168.1.5/cb"],
    ["https://app.example.com/a b"],
    [`https://app.example.com/${"x".repeat(500)}`],
    [CALLBACK, 7],
    Array.from({ length: 11 }, (_, n) => `https://app.example.com/${n}`),
  ];
  for (const redirect_uris of badUris) {
    const res = await register(db, { redirect_uris });
    assert.deepEqual([res.status, res.body.error], [400, "invalid_redirect_uri"], JSON.stringify(redirect_uris)?.slice(0, 60));
  }
  for (const json of ["not json", "[]", '"text"', "null", JSON.stringify({ redirect_uris: [CALLBACK], padding: "x".repeat(9000) })]) {
    const res = await call(db, "/oauth/register", { json });
    assert.deepEqual([res.status, res.body.error], [400, "invalid_client_metadata"], json.slice(0, 20));
  }
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n, 2);
});

test("registration is bounded: per network, per day, and by how many unused apps are kept", async () => {
  const { db, manage } = await setup();
  for (let n = 0; n < 10; n++) assert.equal((await register(db, {}, { ip: "198.51.100.7" })).status, 201);
  const held = await register(db, {}, { ip: "198.51.100.7" });
  assert.deepEqual([held.status, held.body.error, held.headers.get("Retry-After")], [429, "too_many_requests", "3600"]);
  assert.equal((await register(db, {}, { ip: "198.51.100.8" })).status, 201);
  // No address is kept in the counters.
  assert.equal(/198\.51/.test(JSON.stringify(rows(db, "SELECT * FROM rate_limits"))), false);

  // A hundred in a day from anywhere, then nobody until tomorrow.
  let made = 11;
  for (let n = 0; made < 100; n++, made++) assert.equal((await register(db, {}, { ip: `203.0.113.${n}` })).status, 201);
  assert.equal((await register(db, {}, { ip: "192.0.2.1" })).status, 429);
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n, 100);

  // An app somebody signed in with is kept. The rest are forgotten after a week.
  const used = (await register(db, { client_name: "Kept" }, { ip: "192.0.2.9" })).body?.client_id ?? rows(db, "SELECT id FROM oauth_clients LIMIT 1")[0].id;
  await connect(db, manage.token, { clientId: used });
  clock.now = () => NOW + 8 * 24 * 60 * 60_000;
  assert.equal((await register(db, { client_name: "Later" }, { ip: "192.0.2.1" })).status, 201);
  assert.deepEqual(rows(db, "SELECT id FROM oauth_clients ORDER BY created_at").map((r) => r.id).includes(used), true);
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n, 2);

  // And there is a ceiling on unused apps whatever the counters say.
  const insert = db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at) VALUES (?, 'registered', 'Filler', '[]', ?)");
  for (let n = 0; n < 300; n++) insert.run(`vcpc_filler${String(n).padStart(18, "0")}`, new Date(clock.now()).toISOString());
  const full = await register(db, {}, { ip: "192.0.2.2" });
  assert.deepEqual([full.status, full.body.error], [503, "temporarily_unavailable"]);
});

// The whole way through -------------------------------------------------------------------

test("a teammate signs in with their own token, allows the app, and the app can use /mcp", async () => {
  const { db, manage } = await setup();
  const clientId = (await register(db)).body.client_id;
  const { params, proof } = asking(clientId);

  const page = await call(db, authorizeUrl(params));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type"), /^text\/html/);
  assert.match(page.text, /Sign in to connect Notebook/);
  assert.match(page.text, /app\.example\.com/);
  assert.match(page.text, /The app gave this name itself/);
  const cookie = cookieOf(page);
  assert.match(page.headers.get("Set-Cookie"), /^__Host-vcp-oauth=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/);
  // The cookie's own value is not in the page: the form carries something made from it.
  assert.equal(page.text.includes(cookie.split("=")[1]), false);

  const consent = await post(db, { ...hiddenFields(page.text), token: `  ${manage.token}\n`, action: "continue" }, cookie);
  assert.equal(consent.status, 200);
  assert.match(consent.text, /Signed in as Sam Lee/);
  assert.match(consent.text, /Let Notebook use the records\?/);
  assert.match(consent.text, /Make changes when you ask it to/);
  assert.match(consent.text, /recorded under your name, Sam Lee/);
  // The token was checked and is not handed on: not in the page, not in the database.
  const secretPart = manage.token.split("_")[2];
  assert.equal(consent.text.includes(secretPart), false);
  assert.equal(JSON.stringify(rows(db, "SELECT * FROM oauth_requests")).includes(secretPart), false);
  assert.equal(grants(db).length, 0);

  const done = await post(db, { ...hiddenFields(consent.text), action: "allow" }, cookie);
  assert.equal(done.status, 303);
  const back = new URL(done.headers.get("Location"));
  assert.equal(`${back.origin}${back.pathname}`, CALLBACK);
  assert.deepEqual([...back.searchParams.keys()].sort(), ["code", "iss", "state"]);
  assert.deepEqual([back.searchParams.get("state"), back.searchParams.get("iss")], ["state-123", ORIGIN]);
  const code = back.searchParams.get("code");
  assert.match(code, /^vcpac_[A-Za-z0-9_-]{43}$/);
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_requests")[0].n, 0);

  const swapped = await exchange(db, { code, code_verifier: proof.verifier, client_id: clientId, redirect_uri: CALLBACK, resource: MCP });
  assert.equal(swapped.status, 200, swapped.text);
  assert.deepEqual([swapped.headers.get("Cache-Control"), swapped.headers.get("Pragma")], ["no-store", "no-cache"]);
  const { access_token, refresh_token } = swapped.body;
  assert.deepEqual({ ...swapped.body, access_token: "a", refresh_token: "r" }, { access_token: "a", token_type: "Bearer", expires_in: 3600, refresh_token: "r", scope: "read manage offline_access" });
  assert.match(access_token, /^vcpat_[A-Za-z0-9_-]{43}$/);
  assert.match(refresh_token, /^vcprt_[A-Za-z0-9_-]{43}$/);

  // The access token works at /mcp as the teammate, with their label on what it changes.
  const [, listed] = await mcp(db, access_token, "tools/list");
  assert.equal(listed.result.tools.length, 63);
  assert.equal((await tool(db, access_token, "get_stats")).people, 7);
  const tagged = await tool(db, access_token, "add_person_tag", { person_id: personId(db, "sam@company.com"), tag: "speaker" });
  assert.deepEqual([tagged.isError, tagged.added], [false, true]);
  assert.deepEqual(rows(db, "SELECT actor_kind, actor_id, actor_label, via, action FROM audit_log ORDER BY at, rowid"), [
    { actor_kind: "token", actor_id: manage.id, actor_label: "Sam Lee", via: "mcp", action: "app.connect" },
    { actor_kind: "token", actor_id: manage.id, actor_label: "Sam Lee", via: "mcp", action: "person.tag_add" },
  ]);
  assert.deepEqual(JSON.parse(rows(db, "SELECT detail FROM audit_log WHERE action = 'app.connect'")[0].detail), { grantId: grants(db)[0].id, app: "Notebook", returnsTo: "app.example.com", access: "manage" });

  // Nothing that opens anything is stored: only hashes of the code and the tokens.
  const stored = JSON.stringify([grants(db), rows(db, "SELECT * FROM oauth_tokens"), rows(db, "SELECT * FROM oauth_clients"), rows(db, "SELECT * FROM audit_log"), rows(db, "SELECT * FROM rate_limits")]);
  for (const value of [code, access_token, refresh_token, proof.verifier, secretPart]) assert.equal(stored.includes(value.split("_").pop()), false);
  assert.deepEqual(rows(db, "SELECT kind, expires_at FROM oauth_tokens ORDER BY kind"), [
    { kind: "access", expires_at: new Date(NOW + LIFETIMES.access).toISOString() },
    { kind: "refresh", expires_at: new Date(NOW + LIFETIMES.refresh).toISOString() },
  ]);
  assert.deepEqual([LIFETIMES.code, LIFETIMES.access, LIFETIMES.refresh], [120_000, 3_600_000, 30 * 24 * 3_600_000]);

  // An access token opens /mcp and nothing else on the Worker.
  for (const path of ["/admin/events", "/sync/health", "/health"]) assert.equal((await call(db, path, { headers: { Authorization: `Bearer ${access_token}` } })).status, 401, path);
  // And a plain agent token still works exactly as before.
  assert.equal((await mcp(db, manage.token, "ping"))[0], 200);
  assert.equal((await tool(db, manage.token, "get_stats")).people, 7);
});

test("each step stays well inside the free plan's limit of queries for one request", async () => {
  const { db, manage } = await setup();
  const count = async (run) => {
    const tally = { queries: 0 };
    const result = await run(tally);
    return [tally.queries, result];
  };
  const [registering, registered] = await count((tally) => register(db, {}, { tally }));
  const clientId = registered.body.client_id;
  const { params, proof } = asking(clientId);
  const [opening, page] = await count((tally) => call(db, authorizeUrl(params), { tally }));
  const cookie = cookieOf(page);
  const [signing, consent] = await count((tally) => post(db, { ...hiddenFields(page.text), token: manage.token, action: "continue" }, cookie, { tally }));
  const [allowing, done] = await count((tally) => post(db, { ...hiddenFields(consent.text), action: "allow" }, cookie, { tally }));
  const code = new URL(done.headers.get("Location")).searchParams.get("code");
  const [swapping, swapped] = await count((tally) => exchange(db, { code, code_verifier: proof.verifier, client_id: clientId }, { tally }));
  const [calling] = await count((tally) => mcp(db, swapped.body.access_token, "tools/list", undefined, { tally }));
  const [refreshing] = await count((tally) => refresh(db, { refresh_token: swapped.body.refresh_token, client_id: clientId }, { tally }));
  const steps = { registering, opening, signing, allowing, swapping, calling, refreshing };
  for (const [step, queries] of Object.entries(steps)) assert.ok(queries >= 1 && queries <= 12, `${step}: ${queries} queries`);
});

// What the app may do -----------------------------------------------------------------------

test("the connection takes the token's access and never more: read stays read, and manage can choose read", async () => {
  const { db, manage, read } = await setup();

  // A read token: the page says so, and the app gets read whatever it asked for.
  const asRead = await allow(db, read.token);
  assert.match(asRead.consent.text, /It will not be able to change anything/);
  assert.equal(/Make changes when you ask it to/.test(asRead.consent.text), false);
  assert.equal(/How much may it do/.test(asRead.consent.text), false);
  const readOnly = await exchange(db, { code: asRead.back.searchParams.get("code"), code_verifier: asRead.proof.verifier, client_id: asRead.clientId });
  assert.equal(readOnly.body.scope, "read offline_access");
  const [, listed] = await mcp(db, readOnly.body.access_token, "tools/list");
  assert.equal(listed.result.tools.length, 21);
  const refused = await tool(db, readOnly.body.access_token, "add_person_tag", { person_id: personId(db, "sam@company.com"), tag: "late" });
  assert.deepEqual([refused.isError, refused.error], [true, "This connection can read but not make changes. To allow changes, disconnect it and connect again with a manage token, choosing to let it make changes."]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM person_tags")[0].n, 0);
  // Trying to choose more on the form changes nothing.
  const pushy = await connect(db, read.token, { choose: "manage" });
  assert.equal(pushy.scope, "read offline_access");

  // A manage token is offered the choice, and can hand over less than it has.
  const chosen = await allow(db, manage.token, { choose: "read" });
  assert.match(chosen.consent.text, /How much may it do\?/);
  const lesser = await exchange(db, { code: chosen.back.searchParams.get("code"), code_verifier: chosen.proof.verifier, client_id: chosen.clientId });
  assert.equal(lesser.body.scope, "read offline_access");
  assert.equal((await tool(db, lesser.body.access_token, "add_person_tag", { person_id: personId(db, "sam@company.com"), tag: "late" })).isError, true);

  // An app that asks only to read is given only that, and is not offered more.
  const modest = await allow(db, manage.token, { over: { scope: "read" } });
  assert.equal(/How much may it do/.test(modest.consent.text), false);
  const modestTokens = await exchange(db, { code: modest.back.searchParams.get("code"), code_verifier: modest.proof.verifier, client_id: modest.clientId });
  assert.equal(modestTokens.body.scope, "read");
  // Asking for nothing in particular, or for things this server does not have, means
  // whatever the token allows.
  for (const scope of [undefined, "offline_access", "openid profile manage"]) {
    const tokens = await connect(db, manage.token, { over: { scope } });
    assert.equal(tokens.scope.startsWith("read manage"), true, String(scope));
  }
  assert.deepEqual(grants(db).map((g) => g.access), ["read", "read", "read", "read", "manage", "manage", "manage"]);

  // If the teammate's own token is later cut back to read, so is every app they allowed.
  const full = await connect(db, manage.token);
  db.prepare("UPDATE agent_tokens SET access = 'read' WHERE id = ?").run(manage.id);
  assert.equal((await mcp(db, full.access_token, "tools/list"))[1].result.tools.length, 21);
  assert.equal((await tool(db, full.access_token, "add_person_tag", { person_id: personId(db, "sam@company.com"), tag: "late" })).isError, true);
});

test("declining, at either step, sends the app a refusal and connects nothing", async () => {
  const { db, manage } = await setup();
  const clientId = (await register(db)).body.client_id;
  const { params } = asking(clientId);
  const page = await call(db, authorizeUrl(params));
  const cookie = cookieOf(page);

  // Cancel on the sign-in page: no token needed.
  const cancelled = await post(db, { ...hiddenFields(page.text), token: "", action: "decline" }, cookie);
  assert.equal(cancelled.status, 303);
  const first = new URL(cancelled.headers.get("Location"));
  assert.deepEqual([`${first.origin}${first.pathname}`, first.searchParams.get("error"), first.searchParams.get("state"), first.searchParams.get("iss"), first.searchParams.get("code")], [CALLBACK, "access_denied", "state-123", ORIGIN, null]);

  // Decline on the consent page, after signing in.
  const declined = await allow(db, manage.token, { clientId, action: "decline" });
  assert.deepEqual([declined.back.searchParams.get("error"), declined.back.searchParams.get("state"), declined.back.searchParams.get("iss"), declined.back.searchParams.get("code")], ["access_denied", "state-123", ORIGIN, null]);
  assert.deepEqual([grants(db).length, rows(db, "SELECT count(*) AS n FROM oauth_requests")[0].n, rows(db, "SELECT count(*) AS n FROM oauth_tokens")[0].n, rows(db, "SELECT count(*) AS n FROM audit_log")[0].n], [0, 0, 0, 0]);
});

// Refusals at the sign-in page ------------------------------------------------------------

test("an unknown app, or an address it did not register, is shown a page and sent nowhere", async () => {
  const { db } = await setup();
  const clientId = (await register(db, { redirect_uris: [CALLBACK, "http://127.0.0.1/callback", "http://localhost:3000/cb?x=1"] })).body.client_id;
  const nowhere = async (over, title) => {
    const res = await call(db, authorizeUrl(asking(clientId, over).params));
    assert.equal(res.headers.get("Location"), null, JSON.stringify(over));
    assert.equal(res.status >= 400 && res.status < 500, true, JSON.stringify(over));
    assert.match(res.text, title, JSON.stringify(over));
    assert.equal(/<form/.test(res.text), false);
  };
  await nowhere({ client_id: undefined }, /This link cannot be used/);
  await nowhere({ client_id: "vcpc_" + "a".repeat(24) }, /This app is not known here/);
  await nowhere({ client_id: "notebook" }, /This app is not known here/);
  await nowhere({ client_id: "' OR 1=1 --" }, /This app is not known here/);
  for (const redirect_uri of [
    undefined,
    "https://app.example.com/oauth/callback/",
    "https://app.example.com/oauth/callback?next=1",
    "https://APP.example.com/oauth/callback",
    "https://app.example.com.evil.example/oauth/callback",
    "https://evil.example/oauth/callback",
    "https://app.example.com/oauth/callback#x",
    "http://app.example.com/oauth/callback",
    "http://127.0.0.1:9000/other",
    "http://localhost:9000/callback",
    "http://localhost:3000/cb",
    "http://localhost:3000/cb?x=2",
    "javascript:alert(1)",
  ]) await nowhere({ redirect_uri }, /This link cannot be used/);

  // An app on the teammate's own computer picks a new port each time: that alone may differ.
  for (const redirect_uri of ["http://127.0.0.1:53211/callback", "http://127.0.0.1/callback", "http://localhost:4111/cb?x=1"]) {
    const res = await call(db, authorizeUrl(asking(clientId, { redirect_uri }).params));
    assert.equal(res.status, 200, redirect_uri);
    assert.match(res.text, /an app on this computer \((127\.0\.0\.1|localhost)(:\d+)?\)/);
    assert.match(res.headers.get("Content-Security-Policy"), new RegExp(`form-action 'self' ${new URL(redirect_uri).origin.replace(/[.[\]]/g, "\\$&")};`));
  }
  assert.equal(redirectAllowed(["http://127.0.0.1/callback"], "http://127.0.0.1:8080/callback"), true);
  assert.equal(redirectAllowed(["https://app.example.com/cb"], "https://app.example.com:8443/cb"), false);
  assert.equal(redirectAllowed(["http://127.0.0.1/callback"], "http://localhost/callback"), false);

  // The same parameter twice is refused rather than guessed at.
  const twice = await call(db, `${authorizeUrl(asking(clientId).params)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}`);
  assert.deepEqual([twice.status, twice.headers.get("Location")], [400, null]);
});

test("a known app asking wrongly is shown a page too: nobody is sent on to an address without choosing", async () => {
  const { db } = await setup();
  // An app can register any address, so a request that is wrong never bounces to it.
  const clientId = (await register(db, { redirect_uris: [CALLBACK, "https://phish.example/landing"] })).body.client_id;
  const stopped = async (over, why) => {
    const res = await call(db, authorizeUrl(asking(clientId, over).params));
    assert.deepEqual([res.status, res.headers.get("Location")], [400, null], JSON.stringify(over));
    assert.match(res.text, /This app&#39;s request cannot be used/, JSON.stringify(over));
    assert.match(res.text, why, JSON.stringify(over));
    assert.equal(/<form/.test(res.text), false);
  };
  await stopped({ response_type: "token" }, /only response_type=code/);
  await stopped({ response_type: undefined }, /only response_type=code/);
  await stopped({ response_type: "token", redirect_uri: "https://phish.example/landing" }, /only response_type=code/);
  // PKCE with S256 is not optional.
  await stopped({ code_challenge: undefined }, /PKCE with S256/);
  await stopped({ code_challenge: "tooshort" }, /PKCE with S256/);
  await stopped({ code_challenge_method: "plain" }, /PKCE with S256/);
  await stopped({ code_challenge_method: undefined }, /PKCE with S256/);
  // Tokens are for this server's /mcp only.
  for (const resource of ["https://other.example/mcp", ORIGIN, `${ORIGIN}/admin`, `${MCP}?x=1`, "not a url"]) await stopped({ resource }, /a different server/);
  await stopped({ state: "s".repeat(2001) }, /too long/);
  await stopped({ scope: "read ".repeat(70) }, /too long/);
  // The same address written with a closing slash or capitals is still this server.
  for (const resource of [`${MCP}/`, "HTTPS://WORKER.TEST.INVALID/mcp", undefined]) assert.equal((await call(db, authorizeUrl(asking(clientId, { resource }).params))).status, 200, String(resource));

  // The same holds for a form sent back with its hidden fields changed.
  const page = await call(db, authorizeUrl(asking(clientId).params));
  const tampered = await post(db, { ...hiddenFields(page.text), code_challenge_method: "plain", token: "x", action: "decline" }, cookieOf(page));
  assert.deepEqual([tampered.status, tampered.headers.get("Location")], [400, null]);
});

test("the pages are locked down: no script, no framing, nothing loaded from anywhere but the site", async () => {
  const { db, manage } = await setup();
  const clientId = (await register(db, { client_name: `<script>alert(1)</script>"Evil" & Co` })).body.client_id;
  const { params } = asking(clientId, { state: `"><img src=x onerror=alert(1)>` });
  const page = await call(db, authorizeUrl(params));
  const cookie = cookieOf(page);
  const consent = await post(db, { ...hiddenFields(page.text), token: manage.token, action: "continue" }, cookie);
  const missing = await call(db, authorizeUrl({ client_id: "nobody" }));
  for (const res of [page, consent, missing]) {
    const csp = res.headers.get("Content-Security-Policy");
    assert.match(csp, /^default-src 'none'; style-src 'nonce-[A-Za-z0-9_-]{22}'; img-src https:\/\/vibecodephl\.com; font-src https:\/\/vibecodephl\.com; form-action 'self'( https:\/\/app\.example\.com)?; frame-ancestors 'none'; base-uri 'none'$/);
    assert.deepEqual(
      [res.headers.get("X-Frame-Options"), res.headers.get("X-Content-Type-Options"), res.headers.get("Referrer-Policy"), res.headers.get("Cache-Control"), res.headers.get("X-Robots-Tag")],
      ["DENY", "nosniff", "same-origin", "no-store", "noindex, nofollow"],
    );
    // What the app said about itself is shown as text, never as markup: the page is
    // made of these tags and no others, and none of them carries a handler.
    const markup = res.text.replace(/^<!doctype html>/, "").replace(/<style[\s\S]*?<\/style>/, "");
    const tags = [...markup.matchAll(/<([a-z0-9]+)(\s[^<>]*)?>/gi)];
    for (const [, name, attributes = ""] of tags) {
      assert.ok(["html", "head", "meta", "title", "body", "main", "img", "form", "input", "div", "p", "h1", "dl", "dt", "dd", "small", "label", "span", "button", "ul", "li", "fieldset", "legend"].includes(name), name);
      assert.equal(/\son[a-z]+\s*=|javascript:/i.test(attributes.replace(/"[^"]*"/g, '""')), false, name);
    }
    assert.equal(markup.replace(/<\/?[a-z0-9]+(\s[^<>]*)?>/gi, "").includes("<"), false);
    // Everything the page loads comes from the site.
    for (const [, address] of res.text.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(address, /^https:\/\/vibecodephl\.com\//);
    for (const [, address] of res.text.matchAll(/url\('([^']+)'\)/g)) assert.match(address, /^https:\/\/vibecodephl\.com\//);
    // The house rules for copy.
    assert.equal(/\u2014|\bship/i.test(res.text.replace(/<style[\s\S]*?<\/style>/, "")), false);
    assert.match(res.text, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  }
  assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;Evil&quot; &amp; Co/);
  // The style nonce is new each time.
  const nonces = [page, consent].map((res) => /nonce-([A-Za-z0-9_-]+)/.exec(res.headers.get("Content-Security-Policy"))[1]);
  assert.notEqual(nonces[0], nonces[1]);
  // The state goes back to the app exactly as it came.
  const done = await post(db, { ...hiddenFields(consent.text), action: "allow" }, cookie);
  assert.equal(new URL(done.headers.get("Location")).searchParams.get("state"), `"><img src=x onerror=alert(1)>`);
});

test("the forms answer only to the browser they were shown in: no cookie, a forged form or another site gets nothing", async () => {
  const { db, manage } = await setup();
  const clientId = (await register(db)).body.client_id;
  const { params } = asking(clientId);
  const page = await call(db, authorizeUrl(params));
  const cookie = cookieOf(page);
  const fields = { ...hiddenFields(page.text), token: manage.token, action: "continue" };
  const stale = (res, what) => {
    assert.deepEqual([res.status, res.headers.get("Location")], [403, null], what);
    assert.match(res.text, /This page went out of date/, what);
  };

  stale(await post(db, fields, undefined), "no cookie");
  stale(await post(db, fields, "__Host-vcp-oauth=" + "a".repeat(43)), "another browser's cookie");
  stale(await post(db, { ...fields, csrf: "x".repeat(43) }, cookie), "wrong form value");
  stale(await post(db, { ...fields, csrf: "" }, cookie), "no form value");
  stale(await post(db, fields, cookie, { from: "https://evil.example" }), "posted from another site");
  stale(await post(db, fields, cookie, { headers: { "Sec-Fetch-Site": "cross-site" } }), "a cross-site request");
  stale(await post(db, fields, cookie, { headers: { "Sec-Fetch-Site": "same-site" } }), "a sibling site");
  stale(await call(db, "/oauth/authorize", { json: fields, cookie, headers: { Origin: ORIGIN } }), "not a form");
  stale(await post(db, { ...fields, step: "other" }, cookie), "an unknown step");
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_requests")[0].n, 0);
  // A browser that sends neither header (an old one) still needs the cookie and the value.
  const plain = await call(db, "/oauth/authorize", { form: fields, cookie });
  assert.equal(plain.status, 200);
  // A reload keeps the same cookie, so a page open in another tab still works.
  assert.equal(cookieOf(await call(db, authorizeUrl(params), { cookie })), cookie);

  // The consent form: its ticket works once, in the browser that signed in, for ten minutes.
  const signedIn = async () => hiddenFields((await post(db, fields, cookie)).text);
  const expired = (res, what) => {
    assert.deepEqual([res.status, res.headers.get("Location")], [400, null], what);
    assert.match(res.text, /This sign-in ran out of time/, what);
  };
  const other = cookieOf(await call(db, authorizeUrl(params)));
  const otherCsrf = hiddenFields((await call(db, authorizeUrl(params), { cookie: other })).text).csrf;
  expired(await post(db, { ...(await signedIn()), csrf: otherCsrf, action: "allow" }, other), "another browser");
  expired(await post(db, { ...(await signedIn()), ticket: "vcptk_" + "a".repeat(43), action: "allow" }, cookie), "a made-up ticket");
  expired(await post(db, { ...(await signedIn()), ticket: "", action: "allow" }, cookie), "no ticket");
  expired(await post(db, { ...(await signedIn()), action: "something" }, cookie), "an unknown answer");
  const late = await signedIn();
  clock.now = () => NOW + LIFETIMES.request + 1;
  expired(await post(db, { ...late, action: "allow" }, cookie), "after ten minutes");
  clock.now = () => NOW;
  const once = await signedIn();
  assert.equal((await post(db, { ...once, action: "allow" }, cookie)).status, 303);
  expired(await post(db, { ...once, action: "allow" }, cookie), "the same ticket again");
  assert.equal(grants(db).length, 1);

  // A token switched off between signing in and allowing connects nothing.
  const waiting = await signedIn();
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), manage.id);
  const off = await post(db, { ...waiting, action: "allow" }, cookie);
  assert.deepEqual([off.status, off.headers.get("Location")], [403, null]);
  assert.match(off.text, /Your token was switched off/);
  assert.equal(grants(db).length, 1);
});

test("wrong tokens on the sign-in page are counted with those sent to /mcp, and cut off", async () => {
  const { db, manage, read, master } = await setup();
  const clientId = (await register(db)).body.client_id;
  const { params } = asking(clientId);
  const page = await call(db, authorizeUrl(params), { ip: "198.51.100.1" });
  const cookie = cookieOf(page);
  const fields = hiddenFields(page.text);
  const tryToken = (token, ip = "198.51.100.1") => post(db, { ...fields, token, action: "continue" }, cookie, { ip });

  const [, id, secret] = manage.token.split("_");
  const flipped = secret.startsWith("a") ? `b${secret.slice(1)}` : `a${secret.slice(1)}`;
  for (const [n, token] of ["", "not-a-token", `vcpmcp_${id}_${flipped}`, `vcpmcp_${"a".repeat(10)}_${secret}`, STORE.token, master.passcode, "vcpat_" + "a".repeat(43)].entries()) {
    const res = await tryToken(token, `203.0.113.${n}`);
    assert.equal(res.status, 401, token.slice(0, 12));
    assert.match(res.text, /That token was not recognised/);
    // The page is shown again with the same request, and never echoes what was typed.
    assert.deepEqual(hiddenFields(res.text), fields);
    if (token.length > 12) assert.equal(res.text.includes(token), false);
  }
  // A token that has been switched off signs nobody in.
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), read.id);
  assert.equal((await tryToken(read.token, "203.0.113.50")).status, 401);

  // Ten wrong tries from one network: five on the page and five at /mcp. Then both wait.
  for (let n = 0; n < 5; n++) assert.equal((await tryToken(`vcpmcp_${"abcdefghjk".slice(0, 9)}${"abcdefghij"[n]}_${"a".repeat(32)}`)).status, 401);
  for (let n = 5; n < 10; n++) assert.equal((await mcp(db, `vcpmcp_${"abcdefghjk".slice(0, 9)}${"abcdefghij"[n]}_${"a".repeat(32)}`, "ping", undefined, { ip: "198.51.100.1" }))[0], 401);
  const held = await tryToken(manage.token);
  assert.deepEqual([held.status, held.headers.get("Retry-After")], [429, "600"]);
  assert.match(held.text, /Too many wrong tries/);
  assert.equal((await mcp(db, manage.token, "ping", undefined, { ip: "198.51.100.1" }))[0], 429);
  // Another network is not held back, and this one recovers.
  assert.equal((await tryToken(manage.token, "198.51.100.2")).status, 200);
  clock.now = () => NOW + 11 * 60_000;
  assert.equal((await tryToken(manage.token)).status, 200);
  // No address and no token is kept in the counters.
  const counters = JSON.stringify(rows(db, "SELECT * FROM rate_limits"));
  assert.equal(/198\.51|203\.0/.test(counters) || counters.includes(secret), false);

  // Even a good token cannot be used to pile up sign-ins.
  for (let n = 0; n < 19; n++) assert.equal((await tryToken(manage.token, "192.0.2.77")).status, 200);
  const many = await tryToken(manage.token, "192.0.2.77");
  assert.equal(many.status, 429);
  assert.match(many.text, /a lot of sign-ins/);
});

// Codes ----------------------------------------------------------------------------------------

test("a code works once, soon, for the app it was given to, and only with the right verifier", async () => {
  const { db, manage } = await setup();
  const other = (await register(db, { client_name: "Other" })).body.client_id;
  const fresh = async () => {
    const { back, proof, clientId } = await allow(db, manage.token);
    return { code: back.searchParams.get("code"), code_verifier: proof.verifier, client_id: clientId, redirect_uri: CALLBACK };
  };
  const bad = (res, what, error = "invalid_grant") => assert.deepEqual([res.status, res.body?.error], [400, error], what);

  const good = await fresh();
  bad(await exchange(db, { ...good, code: "vcpac_" + "a".repeat(43) }), "a made-up code");
  bad(await exchange(db, { ...good, code: "" }), "no code");
  bad(await exchange(db, { ...good, code: "' OR 1=1 --" }), "not a code");
  bad(await exchange(db, { ...good, code_verifier: pkce().verifier }), "another verifier");
  bad(await exchange(db, { ...good, code_verifier: "" }), "no verifier");
  bad(await exchange(db, { ...good, code_verifier: "short" }), "a short verifier");
  // The challenge itself is not the verifier.
  bad(await exchange(db, { ...good, code_verifier: grants(db)[0].code_challenge }), "the challenge");
  bad(await exchange(db, { ...good, client_id: other }), "another app");
  bad(await exchange(db, { ...good, client_id: "" }), "no app", "invalid_request");
  bad(await exchange(db, { ...good, redirect_uri: "https://app.example.com/elsewhere" }), "another address");
  bad(await exchange(db, { ...good, resource: "https://other.example/mcp" }), "another server", "invalid_target");
  bad(await call(db, "/oauth/token", { form: { ...good, grant_type: "password" } }), "another kind of grant", "unsupported_grant_type");
  bad(await call(db, "/oauth/token", { form: { ...good, grant_type: "client_credentials" } }), "another kind of grant", "unsupported_grant_type");
  bad(await call(db, "/oauth/token", { json: { grant_type: "authorization_code", ...good } }), "sent as JSON", "invalid_request");
  // None of that used the code up: the app that holds the verifier can still swap it.
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_tokens")[0].n, 0);
  const swapped = await exchange(db, good);
  assert.equal(swapped.status, 200);
  assert.equal((await mcp(db, swapped.body.access_token, "ping"))[0], 200);

  // The same code again: refused, and the connection it made is ended, tokens and all.
  bad(await exchange(db, good), "the same code again");
  assert.deepEqual([grants(db)[0].revoked_reason, Boolean(grants(db)[0].revoked_at)], ["reuse", true]);
  assert.equal((await mcp(db, swapped.body.access_token, "ping"))[0], 401);
  bad(await refresh(db, { refresh_token: swapped.body.refresh_token, client_id: good.client_id }), "its refresh token");

  // A code is good for two minutes.
  const slow = await fresh();
  clock.now = () => NOW + LIFETIMES.code + 1;
  bad(await exchange(db, slow), "after two minutes");
  clock.now = () => NOW + LIFETIMES.code - 1000;
  const quick = await fresh();
  clock.now = () => NOW + LIFETIMES.code + LIFETIMES.code - 2000;
  assert.equal((await exchange(db, quick)).status, 200);
  clock.now = () => NOW;

  // The address is optional at this step (OAuth 2.1), and the app may name itself in a
  // Basic header instead of the form.
  const bare = await fresh();
  assert.equal((await exchange(db, { code: bare.code, code_verifier: bare.code_verifier }, { headers: { Authorization: `Basic ${btoa(`${bare.client_id}:`)}` } })).status, 200);
  // A token switched off before the swap means there is nothing to swap for.
  const pending = await fresh();
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), manage.id);
  bad(await exchange(db, pending), "the teammate's token was switched off");
});

// Tokens ---------------------------------------------------------------------------------------

test("an access token lasts an hour and is good only for this server", async () => {
  const { db, manage } = await setup();
  const tokens = await connect(db, manage.token);
  const refusedAs = async (token, options) => {
    const answer = await mcp(db, token, "tools/list", undefined, options);
    assert.deepEqual([answer[0], answer[1]], [401, { error: "unauthorized" }]);
    return answer.headers.get("WWW-Authenticate");
  };
  assert.equal((await mcp(db, tokens.access_token, "tools/list"))[0], 200);

  // Made for this server's /mcp: the same token offered to another address is refused.
  const elsewhere = await refusedAs(tokens.access_token, { origin: "https://another.test.invalid" });
  assert.equal(elsewhere, 'Bearer realm="vibe-code-philly", resource_metadata="https://another.test.invalid/.well-known/oauth-protected-resource/mcp", scope="read manage", error="invalid_token"');
  db.prepare("UPDATE oauth_grants SET resource = 'https://other.example/mcp'").run();
  await refusedAs(tokens.access_token);
  db.prepare("UPDATE oauth_grants SET resource = ?").run(MCP);
  assert.equal((await mcp(db, tokens.access_token, "tools/list"))[0], 200);

  // A refresh token, a code, a made-up token and a near miss are not access tokens.
  for (const token of [tokens.refresh_token, tokens.refresh_token.replace("vcprt", "vcpat"), "vcpat_" + "a".repeat(43), `${tokens.access_token}x`, tokens.access_token.slice(0, -1), tokens.access_token.toUpperCase()]) await refusedAs(token);
  // However many of those arrive, nobody is locked out by them.
  for (let n = 0; n < 15; n++) await refusedAs("vcpat_" + "b".repeat(43));
  assert.equal((await mcp(db, tokens.access_token, "tools/list"))[0], 200);
  assert.equal((await mcp(db, manage.token, "tools/list"))[0], 200);

  // Good until the hour is up, then the app is told to get a new one.
  clock.now = () => NOW + LIFETIMES.access - 1000;
  assert.equal((await mcp(db, tokens.access_token, "tools/list"))[0], 200);
  clock.now = () => NOW + LIFETIMES.access;
  assert.match(await refusedAs(tokens.access_token), /error="invalid_token"$/);

  // Using it notes when, on the connection and on the teammate's token, at most every ten minutes.
  assert.deepEqual([grants(db)[0].last_used_at, rows(db, "SELECT last_used_at FROM agent_tokens WHERE id = ?".replace("?", `'${manage.id}'`))[0].last_used_at], [new Date(NOW + LIFETIMES.access - 1000).toISOString(), new Date(NOW + LIFETIMES.access - 1000).toISOString()]);
});

test("refreshing hands over a new pair, the old refresh token is refused, and using one twice ends the connection", async () => {
  const { db, manage } = await setup();
  const first = await connect(db, manage.token);
  const bad = (res, what, error = "invalid_grant") => assert.deepEqual([res.status, res.body?.error], [400, error], what);
  const id = first.clientId;

  clock.now = () => NOW + 50 * 60_000;
  const second = await refresh(db, { refresh_token: first.refresh_token, client_id: id, resource: MCP });
  assert.equal(second.status, 200, second.text);
  assert.deepEqual({ ...second.body, access_token: "a", refresh_token: "r" }, { access_token: "a", token_type: "Bearer", expires_in: 3600, refresh_token: "r", scope: "read manage offline_access" });
  assert.notEqual(second.body.refresh_token, first.refresh_token);
  assert.notEqual(second.body.access_token, first.access_token);
  assert.equal((await mcp(db, second.body.access_token, "ping"))[0], 200);
  // The connection now runs thirty days from this refresh.
  assert.equal(grants(db)[0].expires_at, new Date(NOW + 50 * 60_000 + LIFETIMES.refresh).toISOString());

  // The old refresh token, a moment later (two copies of the app asking at once): refused,
  // and the copy that won is left alone.
  clock.now = () => NOW + 50 * 60_000 + 5_000;
  bad(await refresh(db, { refresh_token: first.refresh_token, client_id: id }), "the old refresh token");
  assert.equal(grants(db)[0].revoked_at, null);
  assert.equal((await mcp(db, second.body.access_token, "ping"))[0], 200);

  // What a refresh is refused for.
  bad(await refresh(db, { refresh_token: second.body.access_token, client_id: id }), "an access token");
  bad(await refresh(db, { refresh_token: "vcprt_" + "a".repeat(43), client_id: id }), "a made-up token");
  bad(await refresh(db, { refresh_token: "", client_id: id }), "nothing");
  bad(await refresh(db, { refresh_token: second.body.refresh_token, client_id: (await register(db)).body.client_id }), "another app");
  bad(await refresh(db, { refresh_token: second.body.refresh_token, client_id: id, resource: "https://other.example/mcp" }), "another server", "invalid_target");
  bad(await refresh(db, { refresh_token: second.body.refresh_token, client_id: id, scope: "read manage admin" }), "more than was allowed", "invalid_scope");
  // None of those used it up. Asking for the same or less is fine, and changes nothing.
  const third = await refresh(db, { refresh_token: second.body.refresh_token, scope: "read" });
  assert.deepEqual([third.status, third.body.scope], [200, "read manage offline_access"]);

  // The first refresh token again, long after it was swapped: somebody has a copy. The
  // whole connection is ended, the newest tokens with it.
  clock.now = () => NOW + 3 * 60 * 60_000;
  const fourth = await refresh(db, { refresh_token: third.body.refresh_token, client_id: id });
  assert.equal(fourth.status, 200);
  clock.now = () => NOW + 3 * 60 * 60_000 + LIFETIMES.reuseLeeway + 1;
  bad(await refresh(db, { refresh_token: third.body.refresh_token, client_id: id }), "a refresh token used twice");
  assert.deepEqual([grants(db)[0].revoked_reason, Boolean(grants(db)[0].revoked_at)], ["reuse", true]);
  assert.equal((await mcp(db, fourth.body.access_token, "ping"))[0], 401);
  bad(await refresh(db, { refresh_token: fourth.body.refresh_token, client_id: id }), "the newest refresh token");

  // Left alone for thirty days, a connection runs out. Out-of-date tokens are cleared away.
  clock.now = () => NOW;
  const idle = await connect(db, manage.token);
  const kept = await connect(db, manage.token);
  clock.now = () => NOW + LIFETIMES.refresh - 60_000;
  const renewed = await refresh(db, { refresh_token: kept.refresh_token, client_id: kept.clientId });
  assert.equal(renewed.status, 200);
  clock.now = () => NOW + LIFETIMES.refresh + 1;
  bad(await refresh(db, { refresh_token: idle.refresh_token, client_id: idle.clientId }), "after thirty days");
  const again = await refresh(db, { refresh_token: renewed.body.refresh_token, client_id: kept.clientId });
  assert.equal(again.status, 200);
  const live = grants(db).find((g) => g.client_id === kept.clientId);
  assert.deepEqual(rows(db, `SELECT kind, used_at IS NOT NULL AS used FROM oauth_tokens WHERE grant_id = '${live.id}' ORDER BY created_at, kind`), [
    { kind: "access", used: 0 },
    { kind: "refresh", used: 1 },
    { kind: "access", used: 0 },
    { kind: "refresh", used: 0 },
  ]);
});

// Ending a connection -----------------------------------------------------------------------

test("switching off the teammate's token ends every app they allowed, at once", async () => {
  const { db, manage, read } = await setup();
  const one = await connect(db, manage.token);
  const two = await connect(db, manage.token);
  const theirs = await connect(db, read.token);
  for (const tokens of [one, two, theirs]) assert.equal((await mcp(db, tokens.access_token, "ping"))[0], 200);

  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), manage.id);
  for (const tokens of [one, two]) {
    assert.equal((await mcp(db, tokens.access_token, "ping"))[0], 401);
    assert.equal((await mcp(db, tokens.access_token, "tools/call", { name: "add_person_tag", arguments: { person_id: personId(db, "sam@company.com"), tag: "late" } }))[0], 401);
    assert.equal((await refresh(db, { refresh_token: tokens.refresh_token, client_id: tokens.clientId })).body.error, "invalid_grant");
  }
  assert.equal(rows(db, "SELECT count(*) AS n FROM person_tags")[0].n, 0);
  // Another teammate's apps carry on.
  assert.equal((await mcp(db, theirs.access_token, "ping"))[0], 200);
  assert.equal((await refresh(db, { refresh_token: theirs.refresh_token, client_id: theirs.clientId })).status, 200);

  // Deleting a token's row takes its connections with it.
  db.prepare("DELETE FROM agent_tokens WHERE id = ?").run(manage.id);
  assert.deepEqual(grants(db).map((g) => g.agent_token_id), [read.id]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE g.agent_token_id != ?".replace("?", `'${read.id}'`))[0].n, 0);
});

test("a teammate who manages the records can see connected apps and disconnect one, and an app can sign itself out", async () => {
  const { db, manage, read } = await setup();
  const notebook = await connect(db, read.token);
  const desk = await connect(db, manage.token, { clientId: (await register(db, { client_name: "Desk app", redirect_uris: ["http://127.0.0.1/callback"] })).body.client_id, over: { redirect_uri: "http://127.0.0.1:5123/callback" } });
  // Signed in and allowed but never swapped for tokens: not a connection.
  await allow(db, manage.token);

  // Only manage may look: the list shows everyone's connections.
  assert.equal((await tool(db, read.token, "list_connected_apps")).isError, true);
  assert.equal((await tool(db, notebook.access_token, "list_connected_apps")).isError, true);
  const listed = await tool(db, manage.token, "list_connected_apps");
  assert.equal(listed.isError, false);
  assert.deepEqual(
    listed.connections.map((c) => ({ ...c, connection_id: undefined })).map((c) => JSON.parse(JSON.stringify(c))),
    [
      { app: "Desk app", sends_back_to: "an app on this computer (127.0.0.1:5123)", details_published_at: null, teammate: "Sam Lee", token_id: manage.id, access: "manage", connected_at: new Date(NOW).toISOString(), last_used_at: new Date(NOW).toISOString(), ends_if_unused_by: new Date(NOW + LIFETIMES.refresh).toISOString(), status: "connected", ended_because: null },
      { app: "Notebook", sends_back_to: "app.example.com", details_published_at: null, teammate: "Riley Park", token_id: read.id, access: "read", connected_at: new Date(NOW).toISOString(), last_used_at: new Date(NOW).toISOString(), ends_if_unused_by: new Date(NOW + LIFETIMES.refresh).toISOString(), status: "connected", ended_because: null },
    ].sort((a, b) => listed.connections.findIndex((c) => c.app === a.app) - listed.connections.findIndex((c) => c.app === b.app)),
  );
  assert.deepEqual((await tool(db, manage.token, "list_connected_apps", { token_id: read.id })).connections.map((c) => c.app), ["Notebook"]);
  // The list can be read through a connected app too, by a teammate with manage.
  assert.equal((await tool(db, desk.access_token, "list_connected_apps")).connections.length, 2);

  // Disconnect one: it stops at once and cannot renew. The other, and the token, carry on.
  const target = listed.connections.find((c) => c.app === "Notebook").connection_id;
  assert.equal((await tool(db, read.token, "disconnect_app", { connection_id: target })).isError, true);
  assert.deepEqual(await tool(db, manage.token, "disconnect_app", { connection_id: target }), { disconnected: true, already_disconnected: false, app: "Notebook", teammate: "Riley Park", isError: false });
  assert.equal((await mcp(db, notebook.access_token, "ping"))[0], 401);
  assert.equal((await refresh(db, { refresh_token: notebook.refresh_token, client_id: notebook.clientId })).body.error, "invalid_grant");
  assert.equal((await mcp(db, read.token, "ping"))[0], 200);
  assert.equal((await mcp(db, desk.access_token, "ping"))[0], 200);
  assert.equal((await tool(db, manage.token, "disconnect_app", { connection_id: target })).already_disconnected, true);
  for (const connection_id of [crypto.randomUUID(), "nope", 7, undefined]) assert.equal((await tool(db, manage.token, "disconnect_app", { connection_id })).isError, true);
  assert.deepEqual(rows(db, "SELECT actor_label, action, detail FROM audit_log WHERE action = 'app.disconnect'").map((r) => ({ ...r, detail: JSON.parse(r.detail) })), [{ actor_label: "Sam Lee", action: "app.disconnect", detail: { grantId: target, app: "Notebook", teammate: "Riley Park" } }]);

  assert.deepEqual((await tool(db, manage.token, "list_connected_apps")).connections.map((c) => c.app), ["Desk app"]);
  const all = (await tool(db, manage.token, "list_connected_apps", { include_ended: true })).connections;
  assert.deepEqual(all.map((c) => [c.app, c.status, c.ended_because]).sort(), [["Desk app", "connected", null], ["Notebook", "ended", "disconnected by a teammate"]]);

  // The app signs itself out with either of its tokens. The answer is the same whatever is sent.
  for (const token of ["vcpat_" + "a".repeat(43), "nonsense", ""]) assert.deepEqual([(await call(db, "/oauth/revoke", { form: { token } })).status, (await call(db, "/oauth/revoke", { form: { token } })).body], [200, {}]);
  assert.equal((await mcp(db, desk.access_token, "ping"))[0], 200);
  const out = await call(db, "/oauth/revoke", { form: { token: desk.refresh_token, token_type_hint: "refresh_token" } });
  assert.deepEqual([out.status, out.body], [200, {}]);
  assert.equal((await mcp(db, desk.access_token, "ping"))[0], 401);
  assert.equal((await tool(db, manage.token, "list_connected_apps", { include_ended: true })).connections.find((c) => c.app === "Desk app").ended_because, "the app signed out");
  // A connection whose teammate's token is off, or that ran out, says so.
  const third = await connect(db, read.token);
  clock.now = () => NOW + LIFETIMES.refresh + 1;
  assert.equal((await tool(db, manage.token, "list_connected_apps", { include_ended: true })).connections.find((c) => c.connection_id !== target && c.teammate === "Riley Park").ended_because, "not used for thirty days");
  clock.now = () => NOW;
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), read.id);
  assert.equal((await mcp(db, third.access_token, "ping"))[0], 401);
  assert.equal((await tool(db, manage.token, "list_connected_apps", { include_ended: true })).connections.find((c) => c.connection_id !== target && c.teammate === "Riley Park").ended_because, "the teammate's token was switched off");
});

// Apps named by a web address ---------------------------------------------------------------

const DOC = "https://notes.example.com/oauth/client.json";
const doc = (over = {}) => ({ client_id: DOC, client_name: "Notes", redirect_uris: [CALLBACK, "http://127.0.0.1/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", ...over });
// Serves `documents` (address -> what to answer) in place of the web, and counts the reads.
function web(documents) {
  const reads = [];
  globalThis.fetch = async (input, init = {}) => {
    const address = typeof input === "string" ? input : input.url;
    reads.push({ address, init });
    const answer = documents[address];
    if (answer === undefined) throw new Error(`Unmocked network call to ${address}`);
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer.clone();
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return reads;
}

test("an app named by a web address is read from there, kept for a while, and works end to end", async () => {
  const { db, manage } = await setup();
  const reads = web({ [DOC]: doc() });
  const { params, proof } = asking(DOC);
  const page = await call(db, authorizeUrl(params));
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.match(page.text, /Sign in to connect Notes/);
  assert.match(page.text, /Its details are published at notes\.example\.com\./);
  // Read once, with no redirects followed and a time limit, then served from the copy.
  assert.deepEqual([reads.length, reads[0].address, reads[0].init.redirect, reads[0].init.signal instanceof AbortSignal], [1, DOC, "manual", true]);
  const cookie = cookieOf(page);
  const consent = await post(db, { ...hiddenFields(page.text), token: manage.token, action: "continue" }, cookie);
  const done = await post(db, { ...hiddenFields(consent.text), action: "allow" }, cookie);
  assert.equal(reads.length, 1);
  const code = new URL(done.headers.get("Location")).searchParams.get("code");
  const swapped = await exchange(db, { code, code_verifier: proof.verifier, client_id: DOC, redirect_uri: CALLBACK });
  assert.equal(swapped.status, 200, swapped.text);
  assert.equal((await mcp(db, swapped.body.access_token, "ping"))[0], 200);
  assert.equal(reads.length, 1);
  assert.equal((await tool(db, manage.token, "list_connected_apps")).connections[0].details_published_at, "notes.example.com");
  assert.deepEqual(rows(db, "SELECT id, kind, name, expires_at FROM oauth_clients"), [{ id: DOC, kind: "document", name: "Notes", expires_at: new Date(NOW + 3_600_000).toISOString() }]);

  // After the copy runs out it is read again, and what changed is picked up.
  clock.now = () => NOW + 3_600_001;
  web({ [DOC]: new Response(JSON.stringify(doc({ client_name: "Notes 2", redirect_uris: ["https://notes.example.com/new"] })), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=600" } }) });
  const moved = await call(db, authorizeUrl(asking(DOC).params));
  assert.deepEqual([moved.status, moved.headers.get("Location")], [400, null]);
  assert.match((await call(db, authorizeUrl(asking(DOC, { redirect_uri: "https://notes.example.com/new" }).params))).text, /Sign in to connect Notes 2/);
  assert.equal(rows(db, "SELECT expires_at FROM oauth_clients")[0].expires_at, new Date(NOW + 3_600_001 + 600_000).toISOString());
  // The connection made before is untouched by that.
  assert.equal((await refresh(db, { refresh_token: swapped.body.refresh_token, client_id: DOC })).status, 200);

  // An app on the teammate's own computer, named this way, may use any port.
  const local = await call(db, authorizeUrl(asking("https://desk.example.com/client.json", { redirect_uri: "http://127.0.0.1:49152/callback" }).params));
  assert.equal(local.status, 502);
  web({ "https://desk.example.com/client.json": doc({ client_id: "https://desk.example.com/client.json", client_name: undefined }) });
  const named = await call(db, authorizeUrl(asking("https://desk.example.com/client.json", { redirect_uri: "http://127.0.0.1:49152/callback" }).params));
  assert.equal(named.status, 200);
  // With no name of its own, it is called by where its details live.
  assert.match(named.text, /Sign in to connect desk\.example\.com/);
});

test("an app's address is only read when it is safe to, and what it serves is checked", async () => {
  const { db } = await setup();
  // Addresses that are never fetched at all.
  const reads = web({});
  for (const id of [
    "http://notes.example.com/client.json",
    "https://notes.example.com",
    "https://notes.example.com/",
    "https://127.0.0.1/client.json",
    "https://10.0.0.5/client.json",
    "https://[::1]/client.json",
    "https://localhost/client.json",
    "https://printer.local/client.json",
    "https://db.internal/client.json",
    "https://notes.example.com:8443/client.json",
    "https://user:pass@notes.example.com/client.json",
    "https://notes.example.com/a/../client.json",
    "https://NOTES.example.com/client.json",
    "https://notes.example.com/client.json#frag",
    "https://worker.test.invalid/oauth/client.json",
    "ftp://notes.example.com/client.json",
  ]) {
    const res = await call(db, authorizeUrl(asking(id).params));
    assert.deepEqual([res.status, res.headers.get("Location")], [400, null], id);
    assert.match(res.text, /This app is not known here/, id);
  }
  // One too long to be an address is refused before it is looked at.
  const long = await call(db, authorizeUrl(asking(`https://notes.example.com/${"x".repeat(300)}`).params));
  assert.deepEqual([long.status, long.headers.get("Location")], [400, null]);
  assert.equal(reads.length, 0);

  // Addresses that answer, but not with something this server accepts.
  const cases = {
    missing: new Response("not found", { status: 404 }),
    moved: new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/client.json" } }),
    html: new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    broken: new Response("{not json", { status: 200, headers: { "Content-Type": "application/json" } }),
    list: [doc()],
    huge: new Response(JSON.stringify(doc({ padding: "x".repeat(25_000) })), { status: 200, headers: { "Content-Type": "application/json" } }),
    impostor: doc({ client_id: "https://notes.example.com/other.json" }),
    nameless: doc({ client_id: undefined }),
    secret: doc({ client_secret: "shh" }),
    shared: doc({ token_endpoint_auth_method: "client_secret_post" }),
    nowhere: doc({ redirect_uris: [] }),
    unsafe: doc({ redirect_uris: ["http://evil.example/cb"] }),
    scheme: doc({ redirect_uris: ["javascript:alert(1)"] }),
    down: new Error("connect failed"),
  };
  const served = Object.fromEntries(Object.entries(cases).map(([name, answer]) => [`https://notes.example.com/${name}.json`, answer instanceof Response || answer instanceof Error || Array.isArray(answer) ? answer : { ...answer, ...(answer.client_id === DOC ? { client_id: `https://notes.example.com/${name}.json` } : {}) }]));
  web(served);
  for (const [n, address] of Object.keys(served).entries()) {
    const res = await call(db, authorizeUrl(asking(address).params), { ip: `198.51.100.${n}` });
    assert.equal(res.headers.get("Location"), null, address);
    assert.match(res.text, /We could not check this app/, address);
    assert.equal(res.status === 400 || res.status === 502, true, address);
  }
  // Nothing that failed is kept.
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n, 0);

  // An app that signs its requests with a key is fine: no secret is shared with it.
  const keyed = "https://notes.example.com/keyed.json";
  web({ [keyed]: doc({ client_id: keyed, token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://notes.example.com/jwks.json" }) });
  assert.equal((await call(db, authorizeUrl(asking(keyed).params))).status, 200);

  // Reading addresses is limited per network, so the server cannot be made to fetch at will.
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`https://notes.example.com/app${n}.json`, doc({ client_id: `https://notes.example.com/app${n}.json` })]));
  const fetched = web(many);
  const statuses = [];
  for (const address of Object.keys(many)) statuses.push((await call(db, authorizeUrl(asking(address).params), { ip: "192.0.2.200" })).status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length, fetched.length], [30, 10, 30]);
  assert.match((await call(db, authorizeUrl(asking("https://notes.example.com/app39.json").params), { ip: "192.0.2.200" })).text, /Too many tries/);
  // When the table of unused apps is full, a copy is not kept, and the app still works.
  const insert = db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at) VALUES (?, 'registered', 'Filler', '[]', ?)");
  for (let n = 0; n < 300; n++) insert.run(`vcpc_filler${String(n).padStart(18, "0")}`, new Date(NOW).toISOString());
  const before = rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n;
  web({ [DOC]: doc() });
  assert.equal((await call(db, authorizeUrl(asking(DOC).params), { ip: "192.0.2.201" })).status, 200);
  assert.equal(rows(db, "SELECT count(*) AS n FROM oauth_clients")[0].n, before);
});

// Nothing else moved -------------------------------------------------------------------------

test("the door, the portal and the sync are behind the same secret as before, and the new pages need none", async () => {
  const { db, master } = await setup();
  assert.equal((await callAdmin(db, "/sync/health", { token: null }))[0], 401);
  assert.equal((await callAdmin(db, "/health"))[0], 200);
  assert.equal((await callAdmin(db, "/admin/events", { login: master.id }))[0], 200);
  // The website's secret opens nothing at the sign-in endpoints, and is not needed there.
  assert.equal((await call(db, "/.well-known/oauth-authorization-server", { headers: { Authorization: `Bearer ${STORE.token}` } })).status, 200);
  assert.equal((await mcp(db, STORE.token, "ping"))[0], 401);
});
