// Web sign-in for the MCP server: an OAuth 2.1 authorization server, written by hand,
// in the same Worker as /mcp. It is what lets a teammate connect from an app that signs
// in through a browser (Claude on the web and desktop, ChatGPT, Codex and others)
// instead of taking a pasted token.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   where to sign in (RFC 9728)
//   GET  /.well-known/oauth-authorization-server       how to sign in (RFC 8414)
//   POST /oauth/register     an app introduces itself (RFC 7591). The newer way needs
//                            no call: the app's client id is a web address that serves
//                            its details (a client ID metadata document), read here.
//   GET  /oauth/authorize    the sign-in page
//   POST /oauth/authorize    the teammate signs in, then allows or declines
//   POST /oauth/token        a code, or a refresh token, swapped for tokens
//   POST /oauth/revoke       the app signs out (RFC 7009)
//
// Who signs in: a teammate, with the agent token they already have (table
// `agent_tokens`). The connection they allow takes that token's label and never more
// than its access, and ends the moment the token is switched off.
//
// What is kept (migrations/0010_oauth.sql): `oauth_clients`, `oauth_requests`,
// `oauth_grants` and `oauth_tokens`. Every token, code and ticket is 256 random bits
// and is stored only as its SHA-256 hash.
//
// The rules it holds to:
//   - PKCE with S256 on every sign-in, and no client secrets: every app is a public
//     client, so nothing here depends on an app keeping a secret
//   - the address an app is sent back to must be one it registered, character for
//     character (only the port of an address on the teammate's own computer may differ,
//     RFC 8252), and must be https or on that computer
//   - a code works once, within two minutes. An access token lasts an hour. A refresh
//     token lasts thirty days, works once, and a second use ends the connection
//   - a token is for this server's /mcp and nowhere else (RFC 8707)
//   - nobody is sent to an app's address except by choosing to allow or decline, and
//     both of those answers carry `iss` (RFC 9207)
// Specification: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
import type { Access } from "../src/lib/door/agent-token";
import { checkAgentToken, BAD_TOKENS } from "./agent-auth";
import { audit, type Actor } from "./crm";
import { callerKey, clock, hex, hit, sameSecret, sha256, type Database, type Env, type Statement } from "./http";
import { consentPage, pageHeaders, problemPage, signInPage, type AppView } from "./oauth-page";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIFETIMES = {
  code: 2 * MINUTE,
  access: HOUR,
  refresh: 30 * DAY,
  // How long the teammate has to answer once they have signed in.
  request: 10 * MINUTE,
  // Two copies of an app can ask to refresh at the same moment. The one that loses is
  // refused, and only a refresh token offered again later than this ends the connection.
  reuseLeeway: 10_000,
};

const LIMITS = {
  // Apps introducing themselves, per network and in all.
  register: { perNetwork: 10, windowMs: HOUR, all: 100, allWindowMs: DAY },
  // Reading an app's details from its web address, per network and in all.
  documents: { perNetwork: 30, windowMs: 10 * MINUTE, all: 300, allWindowMs: HOUR },
  // Good sign-ins per agent token, so one token cannot pile up waiting requests.
  signIns: { max: 20, windowMs: 10 * MINUTE },
  // Apps nobody has signed in with: how many are kept, and for how long.
  unusedClients: 300,
  unusedKeptMs: 7 * DAY,
};

const DOCUMENT = { maxBytes: 20_000, timeoutMs: 5_000, minTtlMs: 5 * MINUTE, maxTtlMs: DAY, defaultTtlMs: HOUR };
const MAX_BODY = 8_000;
// The sign-in form carries the app's whole request back, percent-encoded, so it gets more room.
const MAX_FORM = 20_000;

export const PATHS = {
  resource: "/mcp",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  serverMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  register: "/oauth/register",
  revoke: "/oauth/revoke",
};

// What /mcp sends with a 401, so an app can find its way to the sign-in.
export const challenge = (origin: string, error?: string) => `Bearer realm="vibe-code-philly", resource_metadata="${origin}${PATHS.resourceMetadata}", scope="read manage"${error ? `, error="${error}"` : ""}`;

// Small helpers ------------------------------------------------------------------------

const at = (ms: number) => new Date(ms).toISOString();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const digest = async (text: string) => hex(await sha256(text));
// A new secret: a prefix that says what it is, then 256 random bits.
const secret = (prefix: string) => `${prefix}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
const shaped = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9_-]{43}$`);
const SHAPES = { access: shaped("vcpat"), refresh: shaped("vcprt"), code: shaped("vcpac"), ticket: shaped("vcptk"), client: /^vcpc_[A-Za-z0-9_-]{24}$/ };
const COOKIE = "__Host-vcp-oauth";

export const isAccessToken = (given: string) => given.startsWith("vcpat_");

const json = (status: number, body: object, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache", ...headers } });
const refuse = (status: number, error: string, description: string, headers?: Record<string, string>) => json(status, { error, error_description: description }, headers);

const scopeOf = (access: Access, offline: boolean) => `${access === "manage" ? "read manage" : "read"}${offline ? " offline_access" : ""}`;

// Control characters, and the invisible ones that reorder or hide text.
const UNSAFE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]", "g");

// Text an app supplied about itself, made safe to show: no control or direction-changing
// characters, one line, and short.
function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim();
  return text || null;
}

// The address an app is sent back to ----------------------------------------------------

const isLoopback = (url: URL) => url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");

// An address an app may be sent back to: https, or http on the teammate's own computer.
// No fragment, no name and password, nothing that is not a plain printable character.
function redirectUrl(uri: unknown): URL | null {
  if (typeof uri !== "string" || uri.length > 500 || !/^[\x21-\x7e]+$/.test(uri) || uri.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.username || url.password || !url.hostname) return null;
  return url.protocol === "https:" || isLoopback(url) ? url : null;
}

// True when `given` is one of the app's registered addresses: the same string, or, for
// an address on the teammate's own computer, the same but for the port, which such an
// app picks afresh each time (RFC 8252, section 7.3).
export function redirectAllowed(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  const wanted = redirectUrl(given);
  if (!wanted || !isLoopback(wanted)) return false;
  return registered.some((one) => {
    const url = redirectUrl(one);
    return Boolean(url && isLoopback(url) && url.hostname === wanted.hostname && url.pathname === wanted.pathname && url.search === wanted.search);
  });
}

// Where the teammate ends up, in words for the page.
function returnsTo(uri: string): string {
  const url = redirectUrl(uri);
  if (!url) return uri.slice(0, 80);
  return isLoopback(url) ? `an app on this computer (${url.host})` : url.host;
}

// Sends the teammate back to the app with their answer: a code, or that they declined.
// `iss` goes on every one. Always the answer to a form, hence 303.
function sendBack(uri: string, origin: string, answer: Record<string, string | null | undefined>): Response {
  const status = 303;
  const url = new URL(uri);
  for (const [name, value] of Object.entries(answer)) if (value) url.searchParams.set(name, value);
  url.searchParams.set("iss", origin);
  return new Response(null, { status, headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

// Apps -----------------------------------------------------------------------------------

type Client = { id: string; kind: "registered" | "document"; name: string; redirectUris: string[] };
type ClientRow = { id: string; kind: string; name: string; redirect_uris: string; expires_at: string | null };
type Found = { ok: true; client: Client } | { ok: false; why: "unknown" | "unreachable" | "invalid" | "limited" };

const toClient = (row: ClientRow): Client => {
  let uris: unknown = [];
  try {
    uris = JSON.parse(row.redirect_uris);
  } catch {
    uris = [];
  }
  return { id: row.id, kind: row.kind === "document" ? "document" : "registered", name: row.name, redirectUris: Array.isArray(uris) ? uris.filter((u): u is string => typeof u === "string") : [] };
};

const UNUSED = "NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)";

// Forgets apps nobody signed in with, and says whether there is room for another.
async function roomForClient(db: Database): Promise<boolean> {
  const [, counted] = await db.batch<{ n: number }>([
    db.prepare(`DELETE FROM oauth_clients WHERE created_at < ? AND ${UNUSED}`).bind(at(clock.now() - LIMITS.unusedKeptMs)),
    db.prepare(`SELECT count(*) AS n FROM oauth_clients WHERE ${UNUSED}`).bind(),
  ]);
  return (counted.results[0]?.n ?? 0) < LIMITS.unusedClients;
}

// The address of an app's details, when its client id is one: https, a real host name
// with a path, on the usual port, written the way a URL parser would write it (so no
// "..", no odd casing), and not this server.
function documentUrl(id: string, ownHost: string): URL | null {
  if (id.length > 300 || !id.startsWith("https://") || !/^[\x21-\x7e]+$/.test(id) || id.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (url.href !== id || url.username || url.password || url.port || url.pathname === "/" || url.host === ownHost) return null;
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) || /(^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(host)) return null;
  return url;
}

// Reads an app's details from its address. Never follows a redirect, never reads more
// than a small document, and gives up after a few seconds.
async function fetchDocument(url: URL): Promise<{ client: Client; ttlMs: number } | "unreachable" | "invalid"> {
  let response: Response;
  let text = "";
  try {
    response = await fetch(url.href, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(DOCUMENT.timeoutMs) });
    if (response.status !== 200) return "unreachable";
    if (!/json/i.test(response.headers.get("Content-Type") ?? "")) return "invalid";
    if (Number(response.headers.get("Content-Length") ?? 0) > DOCUMENT.maxBytes) return "invalid";
    const reader = response.body?.getReader();
    if (!reader) return "invalid";
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DOCUMENT.maxBytes) {
        // Not waited for: the rest of the download is dropped, whenever that happens.
        void reader.cancel().catch(() => {});
        return "invalid";
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    return "unreachable";
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "invalid";
  const doc = body as Record<string, unknown>;
  // The document must say it is this client, and may not be one that signs in with a
  // shared secret: there is nowhere here for such a secret to have come from.
  if (doc.client_id !== url.href || "client_secret" in doc) return "invalid";
  if (typeof doc.token_endpoint_auth_method === "string" && /^client_secret/.test(doc.token_endpoint_auth_method)) return "invalid";
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 20 || !uris.every((u) => redirectUrl(u))) return "invalid";
  const maxAge = /(?:^|[,\s])max-age=(\d{1,9})/i.exec(response.headers.get("Cache-Control") ?? "")?.[1];
  const ttlMs = maxAge === undefined ? DOCUMENT.defaultTtlMs : Math.min(DOCUMENT.maxTtlMs, Math.max(DOCUMENT.minTtlMs, Number(maxAge) * 1000));
  return { client: { id: url.href, kind: "document", name: cleanName(doc.client_name) ?? url.host, redirectUris: uris as string[] }, ttlMs };
}

async function findClient(db: Database, ownHost: string, id: string, network: string | null): Promise<Found> {
  if (SHAPES.client.test(id)) {
    const row = await db.prepare("SELECT id, kind, name, redirect_uris, expires_at FROM oauth_clients WHERE id = ? AND kind = 'registered'").bind(id).first<ClientRow>();
    return row ? { ok: true, client: toClient(row) } : { ok: false, why: "unknown" };
  }
  const url = documentUrl(id, ownHost);
  if (!url) return { ok: false, why: "unknown" };
  const kept = await db.prepare("SELECT id, kind, name, redirect_uris, expires_at FROM oauth_clients WHERE id = ? AND kind = 'document'").bind(id).first<ClientRow>();
  if (kept?.expires_at && Date.parse(kept.expires_at) > clock.now()) return { ok: true, client: toClient(kept) };

  const { documents } = LIMITS;
  if (network && (await hit(db, `oauth-doc:${network}`, documents.windowMs)) > documents.perNetwork) return { ok: false, why: "limited" };
  if ((await hit(db, "oauth-doc:all", documents.allWindowMs)) > documents.all) return { ok: false, why: "limited" };
  const read = await fetchDocument(url);
  if (typeof read === "string") return { ok: false, why: read };

  const now = clock.now();
  // A copy is kept when there is room. Without one the app still works: its address is
  // read again at the next step.
  if (kept || (await roomForClient(db))) {
    await db
      .prepare(
        `INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at, expires_at) VALUES (?, 'document', ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, expires_at = excluded.expires_at`,
      )
      .bind(read.client.id, read.client.name, JSON.stringify(read.client.redirectUris), at(now), at(now + read.ttlMs))
      .run();
  }
  return { ok: true, client: read.client };
}

// An app introduces itself (RFC 7591). Every app is registered as a public client:
// PKCE is what protects its sign-in, not a secret.
async function register(request: Request, db: Database, network: string | null): Promise<Response> {
  const raw = await request.text();
  let body: unknown = null;
  try {
    body = raw.length <= MAX_BODY ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "invalid_client_metadata", "Send the app's details as a JSON object of at most 8,000 characters.");
  const asked = body as Record<string, unknown>;
  const uris = asked.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every((u) => redirectUrl(u))) {
    return refuse(400, "invalid_redirect_uri", "redirect_uris must list 1 to 10 addresses, each https or http on localhost, with no fragment.");
  }

  const limits = LIMITS.register;
  const wait = { "Retry-After": String(Math.ceil(limits.windowMs / 1000)) };
  if (network && (await hit(db, `oauth-reg:${network}`, limits.windowMs)) > limits.perNetwork) return refuse(429, "too_many_requests", "Too many apps registered from this network. Try again in an hour.", wait);
  if ((await hit(db, "oauth-reg:all", limits.allWindowMs)) > limits.all) return refuse(429, "too_many_requests", "Too many apps registered today. Try again tomorrow.", wait);
  if (!(await roomForClient(db))) return refuse(503, "temporarily_unavailable", "No more apps can be registered for now. Try again later.", wait);

  const now = clock.now();
  const id = `vcpc_${b64url(crypto.getRandomValues(new Uint8Array(18)))}`;
  const name = cleanName(asked.client_name) ?? "An app";
  await db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at) VALUES (?, 'registered', ?, ?, ?)").bind(id, name, JSON.stringify(uris), at(now)).run();
  return json(201, {
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(asked.application_type === "native" || asked.application_type === "web" ? { application_type: asked.application_type } : {}),
  });
}

// What an app asks for -------------------------------------------------------------------

const FIELDS = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "scope", "resource"] as const;
type Field = (typeof FIELDS)[number];
type Asked = Partial<Record<Field, string>> & { repeated?: boolean };

// The sign-in request's fields, from the address or from the page's hidden fields.
function readAsked(source: URLSearchParams): Asked {
  const asked: Asked = {};
  for (const name of FIELDS) {
    const values = source.getAll(name);
    if (values.length > 1) asked.repeated = true;
    if (values.length > 0 && values[0] !== "") asked[name] = values[0];
  }
  return asked;
}

// A request that cannot be used is answered with a page, and nobody is sent anywhere.
// That holds even when the app and its address are good and only the request is wrong:
// an app can register any address it likes, so a link that bounced straight on to that
// address would make this server a way to send people to it. The only trips back to an
// app are the two a teammate chooses: allow and decline.
type Checked =
  | { kind: "problem"; status: number; title: string; message: string }
  | { kind: "ok"; client: Client; redirectUri: string; state?: string; challenge: string; wanted: Access; offline: boolean; resource: string };

const stop = (title: string, message: string, status = 400): Checked => ({ kind: "problem", status, title, message });

async function checkAsked(db: Database, origin: string, asked: Asked, network: string | null): Promise<Checked> {
  const again = "Go back to the app and try connecting again.";
  if (asked.repeated || !asked.client_id || asked.client_id.length > 300) return stop("This link cannot be used", `It does not say which app is asking, or says it twice. ${again}`);
  const found = await findClient(db, new URL(origin).host, asked.client_id, network);
  if (!found.ok) {
    if (found.why === "limited") return stop("Too many tries", "Too many apps have asked from this network in the last few minutes. Wait ten minutes, then try again.", 429);
    if (found.why === "unreachable") return stop("We could not check this app", `The app's details could not be read from its address just now. ${again}`, 502);
    if (found.why === "invalid") return stop("We could not check this app", "The details at the app's address are not ones this server can accept.");
    return stop("This app is not known here", `It may have been registered too long ago without being used. ${again} If it keeps happening, remove the connection in the app and add it again.`);
  }
  const { client } = found;
  if (!asked.redirect_uri || !redirectUrl(asked.redirect_uri) || !redirectAllowed(client.redirectUris, asked.redirect_uri)) {
    return stop("This link cannot be used", "The address it would send you back to is not one this app registered, so nothing has been sent there.");
  }
  const redirectUri = asked.redirect_uri;
  const refused = (why: string): Checked => stop("This app's request cannot be used", `${why} ${again} If it keeps happening, the app needs updating.`);

  if ((asked.state ?? "").length > 2000 || (asked.scope ?? "").length > 300) return refused("Part of what it sent is too long.");
  if (asked.response_type !== "code") return refused("It asked for a kind of sign-in this server does not offer (only response_type=code is).");
  if (!asked.code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(asked.code_challenge) || asked.code_challenge_method !== "S256") return refused("It did not send the proof this server requires of every app (PKCE with S256).");
  const resource = `${origin}${PATHS.resource}`;
  if (asked.resource !== undefined && !sameResource(asked.resource, resource)) return refused(`It asked for access to a different server. Sign-in here is only for ${resource}.`);
  const scopes = (asked.scope ?? "").split(" ").filter(Boolean);
  // Asking for nothing in particular means whatever the teammate's token allows.
  const wanted: Access = scopes.includes("manage") || !scopes.includes("read") ? "manage" : "read";
  return { kind: "ok", client, redirectUri, state: asked.state, challenge: asked.code_challenge, wanted, offline: scopes.includes("offline_access"), resource };
}

// The same server address, allowing for upper case in the host and a closing slash.
function sameResource(given: string, own: string): boolean {
  try {
    const url = new URL(given);
    return !url.hash && !url.search && `${url.origin}${url.pathname.replace(/\/$/, "")}` === own;
  } catch {
    return false;
  }
}

// The pages ------------------------------------------------------------------------------

const nonce = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

function html(status: number, body: (nonce: string) => string, options: { returnTo?: string; cookie?: string; headers?: Record<string, string> } = {}): Response {
  const n = nonce();
  const headers = new Headers({ ...pageHeaders(n, options.returnTo), ...options.headers });
  // The cookie ties the form to this browser. `__Host-` means only this server, over
  // https, can have set it.
  if (options.cookie) headers.append("Set-Cookie", `${COOKIE}=${options.cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`);
  return new Response(body(n), { status, headers });
}

const problem = (status: number, title: string, message: string, headers?: Record<string, string>) => html(status, (n) => problemPage({ title, message, nonce: n }), { headers });
const stale = () => problem(403, "This page went out of date", "Go back to the app and start connecting again. If you opened this page from a link somebody sent you, close it.");
const expired = () => problem(400, "This sign-in ran out of time", "You have ten minutes to answer once you have signed in, and each answer works once. Go back to the app and connect again.");

function browserCookie(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && /^[A-Za-z0-9_-]{43}$/.test(value ?? "")) return value;
  }
  return null;
}
const csrfFor = async (cookie: string) => b64url(await sha256(`csrf:${cookie}`));
const browserHash = (cookie: string) => digest(`browser:${cookie}`);

const viewOf = (client: { id: string; name: string }, redirectUri: string): AppView => ({ name: client.name, returnsTo: returnsTo(redirectUri), namedBy: client.id.startsWith("https://") ? new URL(client.id).host : null });
const fieldsOf = (asked: Asked) => Object.fromEntries(FIELDS.filter((name) => asked[name] !== undefined).map((name) => [name, asked[name] as string]));

async function authorizeGet(request: Request, db: Database, url: URL, network: string | null): Promise<Response> {
  const asked = readAsked(url.searchParams);
  const checked = await checkAsked(db, url.origin, asked, network);
  if (checked.kind === "problem") return problem(checked.status, checked.title, checked.message);
  const cookie = browserCookie(request) ?? b64url(crypto.getRandomValues(new Uint8Array(32)));
  const csrf = await csrfFor(cookie);
  return html(200, (n) => signInPage({ app: viewOf(checked.client, checked.redirectUri), fields: fieldsOf(asked), csrf, nonce: n }), { returnTo: checked.redirectUri, cookie });
}

type RequestRow = { browser_hash: string; agent_token_id: string; client_id: string; client_name: string; redirect_uri: string; state: string | null; code_challenge: string; access: string; offline: number; resource: string; expires_at: string };

async function authorizePost(request: Request, db: Database, url: URL, network: string | null): Promise<Response> {
  const origin = url.origin;
  // The form is only ever sent from this server's own page. A browser says where a
  // form came from; one that says "somewhere else" is refused before anything is read.
  const from = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if ((from !== null && from !== "null" && from !== origin) || (site !== null && site !== "same-origin")) return stale();
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return stale();
  const raw = await request.text();
  if (raw.length > MAX_FORM) return stale();
  const form = new URLSearchParams(raw);
  // And it must carry the value that goes with this browser's cookie, which another
  // site can neither read nor set.
  const cookie = browserCookie(request);
  if (!cookie || !(await sameSecret(form.get("csrf") ?? "", await csrfFor(cookie)))) return stale();

  const step = form.get("step");
  const action = form.get("action");

  if (step === "signin") {
    const asked = readAsked(form);
    const checked = await checkAsked(db, origin, asked, network);
    if (checked.kind === "problem") return problem(checked.status, checked.title, checked.message);
    if (action === "decline") return sendBack(checked.redirectUri, origin, { error: "access_denied", error_description: "The teammate declined", state: checked.state });

    const app = viewOf(checked.client, checked.redirectUri);
    const csrf = await csrfFor(cookie);
    const back = (status: number, message: string, headers?: Record<string, string>) =>
      html(status, (n) => signInPage({ app, fields: fieldsOf(asked), csrf, problem: message, nonce: n }), { returnTo: checked.redirectUri, cookie, headers });
    const wait = { "Retry-After": String(Math.ceil(BAD_TOKENS.windowMs / 1000)) };

    const signedIn = await checkAgentToken(db, (form.get("token") ?? "").trim(), network);
    if (!signedIn.ok) {
      return signedIn.limited
        ? back(429, "Too many wrong tries. Wait ten minutes, then try again.", wait)
        : back(401, "That token was not recognised. Paste the whole token, starting with vcpmcp_. If yours was switched off, ask for a new one.");
    }
    const { token } = signedIn;
    if ((await hit(db, `oauth-ok:${token.id}`, LIMITS.signIns.windowMs)) > LIMITS.signIns.max) return back(429, "That is a lot of sign-ins in a few minutes. Wait ten minutes, then try again.", wait);

    // The most the app may be given: what it asked for, capped by the token.
    const access: Access = checked.wanted === "manage" && token.access === "manage" ? "manage" : "read";
    const ticket = secret("vcptk");
    const now = clock.now();
    await db.batch([
      db.prepare("DELETE FROM oauth_requests WHERE expires_at < ?").bind(at(now)),
      db
        .prepare(
          `INSERT INTO oauth_requests (id_hash, browser_hash, agent_token_id, client_id, client_name, redirect_uri, state, code_challenge, access, offline, resource, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(await digest(ticket), await browserHash(cookie), token.id, checked.client.id, checked.client.name, checked.redirectUri, checked.state ?? null, checked.challenge, access, checked.offline ? 1 : 0, checked.resource, at(now), at(now + LIFETIMES.request)),
    ]);
    return html(200, (n) => consentPage({ app, teammate: token.label, access, ticket, csrf, nonce: n }), { returnTo: checked.redirectUri, cookie });
  }

  if (step === "consent") {
    const ticket = form.get("ticket") ?? "";
    if (!SHAPES.ticket.test(ticket)) return expired();
    // Taken out as it is read, so a ticket answers once.
    const waiting = await db.prepare("DELETE FROM oauth_requests WHERE id_hash = ? RETURNING *").bind(await digest(ticket)).first<RequestRow>();
    const now = clock.now();
    if (!waiting || Date.parse(waiting.expires_at) <= now || !(await sameSecret(waiting.browser_hash, await browserHash(cookie)))) return expired();
    if (action === "decline") return sendBack(waiting.redirect_uri, origin, { error: "access_denied", error_description: "The teammate declined", state: waiting.state });
    if (action !== "allow") return expired();

    const token = await db.prepare("SELECT id, label, access FROM agent_tokens WHERE id = ? AND revoked_at IS NULL").bind(waiting.agent_token_id).first<{ id: string; label: string; access: string }>();
    if (!token) return problem(403, "Your token was switched off", "It stopped working while you were signing in. Ask for a new one, then connect again.");
    const access: Access = waiting.access === "manage" && token.access === "manage" && form.get("access") !== "read" ? "manage" : "read";
    const grantId = crypto.randomUUID();
    const code = secret("vcpac");
    const actor: Actor = { kind: "token", id: token.id, label: token.label, via: "mcp" };
    await db.batch([
      db
        .prepare(
          `INSERT INTO oauth_grants (id, agent_token_id, client_id, client_name, redirect_uri, access, offline, resource, code_hash, code_challenge, code_expires_at, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(grantId, token.id, waiting.client_id, waiting.client_name, waiting.redirect_uri, access, waiting.offline, waiting.resource, await digest(code), waiting.code_challenge, at(now + LIFETIMES.code), at(now), at(now + LIFETIMES.code)),
      audit(db, actor, { action: "app.connect", detail: { grantId, app: waiting.client_name, returnsTo: returnsTo(waiting.redirect_uri), access } }, at(now)),
      // Tokens that ran out, of every connection, are cleared as new ones are made.
      db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").bind(at(now)),
    ]);
    return sendBack(waiting.redirect_uri, origin, { code, state: waiting.state });
  }
  return stale();
}

// Tokens ---------------------------------------------------------------------------------

type GrantRow = {
  id: string;
  client_id: string;
  redirect_uri: string;
  access: string;
  offline: number;
  resource: string;
  code_challenge: string;
  code_expires_at: string;
  code_used_at: string | null;
  revoked_at: string | null;
  token_revoked_at: string | null;
};

const endGrantNow = (db: Database, grantId: string, reason: string) => db.prepare("UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL").bind(at(clock.now()), reason, grantId);

// A new access token and refresh token for a connection, and its new end date.
async function issue(db: Database, grant: { id: string; access: string; offline: number }, extra: Statement[] = []): Promise<Response> {
  const now = clock.now();
  const access = secret("vcpat");
  const refresh = secret("vcprt");
  const insert = "INSERT INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)";
  await db.batch([
    db.prepare(insert).bind(await digest(access), grant.id, "access", at(now), at(now + LIFETIMES.access)),
    db.prepare(insert).bind(await digest(refresh), grant.id, "refresh", at(now), at(now + LIFETIMES.refresh)),
    db.prepare("UPDATE oauth_grants SET expires_at = ?, last_used_at = ? WHERE id = ?").bind(at(now + LIFETIMES.refresh), at(now), grant.id),
    ...extra,
  ]);
  return json(200, { access_token: access, token_type: "Bearer", expires_in: LIFETIMES.access / 1000, refresh_token: refresh, scope: scopeOf(grant.access === "manage" ? "manage" : "read", grant.offline === 1) });
}

// One answer for a code or refresh token that is wrong, used, out of date, for another
// app or belongs to a connection that has ended.
const badGrant = () => refuse(400, "invalid_grant", "The code or refresh token is not valid. Sign in again.");

async function token(request: Request, db: Database, origin: string): Promise<Response> {
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return refuse(400, "invalid_request", "Send the request as application/x-www-form-urlencoded.");
  const raw = await request.text();
  if (raw.length > MAX_BODY) return refuse(400, "invalid_request", "The request is too large.");
  const form = new URLSearchParams(raw);
  const one = (name: string) => form.get(name) ?? "";
  // An app is named in the form, or as the user name of a Basic header. No secret is
  // asked for or looked at.
  let clientId = one("client_id");
  if (!clientId) {
    const basic = /^Basic (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    try {
      if (basic) clientId = decodeURIComponent(atob(basic).split(":")[0]);
    } catch {
      clientId = "";
    }
  }
  const resource = `${origin}${PATHS.resource}`;
  if (form.has("resource") && !sameResource(one("resource"), resource)) return refuse(400, "invalid_target", `These tokens are only for ${resource}.`);
  const now = clock.now();

  if (one("grant_type") === "authorization_code") {
    if (!clientId) return refuse(400, "invalid_request", "client_id is required.");
    if (!SHAPES.code.test(one("code"))) return badGrant();
    const grant = await db
      .prepare(
        `SELECT g.id, g.client_id, g.redirect_uri, g.access, g.offline, g.resource, g.code_challenge, g.code_expires_at, g.code_used_at, g.revoked_at, a.revoked_at AS token_revoked_at
         FROM oauth_grants g JOIN agent_tokens a ON a.id = g.agent_token_id WHERE g.code_hash = ?`,
      )
      .bind(await digest(one("code")))
      .first<GrantRow>();
    if (!grant) return badGrant();
    // A code offered a second time may have been stolen: the connection it made is ended.
    if (grant.code_used_at) {
      await endGrantNow(db, grant.id, "reuse").run();
      return badGrant();
    }
    if (grant.revoked_at || grant.token_revoked_at || Date.parse(grant.code_expires_at) <= now || grant.resource !== resource) return badGrant();
    if (clientId !== grant.client_id || (form.has("redirect_uri") && one("redirect_uri") !== grant.redirect_uri)) return badGrant();
    const verifier = one("code_verifier");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !(await sameSecret(b64url(await sha256(verifier)), grant.code_challenge))) return badGrant();
    const claimed = await db.prepare("UPDATE oauth_grants SET code_used_at = ? WHERE id = ? AND code_used_at IS NULL RETURNING id").bind(at(now), grant.id).first<{ id: string }>();
    if (!claimed) {
      await endGrantNow(db, grant.id, "reuse").run();
      return badGrant();
    }
    return issue(db, grant);
  }

  if (one("grant_type") === "refresh_token") {
    if (!SHAPES.refresh.test(one("refresh_token"))) return badGrant();
    const hash = await digest(one("refresh_token"));
    const held = await db
      .prepare(
        `SELECT t.expires_at, t.used_at, g.id, g.client_id, g.access, g.offline, g.resource, g.revoked_at, a.revoked_at AS token_revoked_at
         FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN agent_tokens a ON a.id = g.agent_token_id
         WHERE t.token_hash = ? AND t.kind = 'refresh'`,
      )
      .bind(hash)
      .first<{ expires_at: string; used_at: string | null; id: string; client_id: string; access: string; offline: number; resource: string; revoked_at: string | null; token_revoked_at: string | null }>();
    if (!held || held.revoked_at || held.token_revoked_at) return badGrant();
    if (clientId && clientId !== held.client_id) return badGrant();
    // A refresh token works once. One offered again is refused, and unless it is the
    // other half of two requests sent at the same moment, the connection is ended: the
    // token may have been copied.
    if (held.used_at) {
      if (now - Date.parse(held.used_at) > LIFETIMES.reuseLeeway) await endGrantNow(db, held.id, "reuse").run();
      return badGrant();
    }
    if (Date.parse(held.expires_at) <= now || held.resource !== resource) return badGrant();
    const granted = scopeOf(held.access === "manage" ? "manage" : "read", true).split(" ");
    if (one("scope").split(" ").filter(Boolean).some((scope) => !granted.includes(scope))) return refuse(400, "invalid_scope", "A refresh cannot ask for more than was allowed.");
    const claimed = await db.prepare("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL RETURNING token_hash").bind(at(now), hash).first<{ token_hash: string }>();
    if (!claimed) return badGrant();
    return issue(db, held, [db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ? AND expires_at < ?").bind(held.id, at(now))]);
  }
  return refuse(400, "unsupported_grant_type", "Only authorization_code and refresh_token are offered.");
}

// The app signs out: the connection its token belongs to is ended. Always answered the
// same way, so the reply says nothing about whether a token was real.
async function revoke(request: Request, db: Database): Promise<Response> {
  const raw = (request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded") ? await request.text() : "";
  const given = raw.length <= MAX_BODY ? (new URLSearchParams(raw).get("token") ?? "") : "";
  if (SHAPES.access.test(given) || SHAPES.refresh.test(given)) {
    const found = await db
      .prepare(
        `SELECT g.id, g.client_name, g.revoked_at, a.id AS token_id, a.label FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN agent_tokens a ON a.id = g.agent_token_id WHERE t.token_hash = ?`,
      )
      .bind(await digest(given))
      .first<{ id: string; client_name: string; revoked_at: string | null; token_id: string; label: string }>();
    if (found && !found.revoked_at) {
      await db.batch([endGrantNow(db, found.id, "app"), audit(db, { kind: "token", id: found.token_id, label: found.label, via: "mcp" }, { action: "app.disconnect", detail: { grantId: found.id, app: found.client_name, by: "app" } })]);
    }
  }
  return json(200, {});
}

// What /mcp asks ---------------------------------------------------------------------------

export type Connection = { grantId: string; tokenId: string; label: string; access: Access; grantLastUsedAt: string | null; tokenLastUsedAt: string | null };

// The connection an access token belongs to, when the token is good for this server
// right now: not out of date, made for `resource`, its connection not ended and the
// teammate's own token not switched off. The access is never more than that token's.
export async function checkAccessToken(db: Database, given: string, resource: string): Promise<Connection | null> {
  if (!SHAPES.access.test(given)) return null;
  const row = await db
    .prepare(
      `SELECT t.expires_at, g.id AS grant_id, g.access, g.resource, g.revoked_at, g.last_used_at, a.id AS token_id, a.label, a.access AS token_access, a.revoked_at AS token_revoked_at, a.last_used_at AS token_last_used_at
       FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN agent_tokens a ON a.id = g.agent_token_id
       WHERE t.token_hash = ? AND t.kind = 'access'`,
    )
    .bind(await digest(given))
    .first<{ expires_at: string; grant_id: string; access: string; resource: string; revoked_at: string | null; last_used_at: string | null; token_id: string; label: string; token_access: string; token_revoked_at: string | null; token_last_used_at: string | null }>();
  if (!row || row.revoked_at || row.token_revoked_at || Date.parse(row.expires_at) <= clock.now() || row.resource !== resource) return null;
  if (row.token_access !== "read" && row.token_access !== "manage") return null;
  return { grantId: row.grant_id, tokenId: row.token_id, label: row.label, access: row.access === "manage" && row.token_access === "manage" ? "manage" : "read", grantLastUsedAt: row.last_used_at, tokenLastUsedAt: row.token_last_used_at };
}

// Connected apps, for the teammates who manage the records ------------------------------------

export type ConnectedApp = {
  grantId: string;
  app: string;
  returnsTo: string;
  namedBy: string | null;
  teammate: string;
  tokenId: string;
  access: Access;
  connectedAt: string;
  lastUsedAt: string | null;
  endsAt: string;
  status: "connected" | "ended";
  ended: string | null;
};

// Every connection a teammate has allowed, newest first. `ended` says why one is over:
// disconnected by a teammate, signed out by the app, a token used twice, the teammate's
// own token switched off, or simply not used for thirty days.
export async function listConnections(db: Database, options: { tokenId?: string; includeEnded?: boolean } = {}): Promise<ConnectedApp[]> {
  const now = at(clock.now());
  const where = ["g.code_used_at IS NOT NULL"];
  const values: string[] = [];
  if (options.tokenId) {
    where.push("g.agent_token_id = ?");
    values.push(options.tokenId);
  }
  if (!options.includeEnded) {
    where.push("g.revoked_at IS NULL AND a.revoked_at IS NULL AND g.expires_at > ?");
    values.push(now);
  }
  const found = await db
    .prepare(
      `SELECT g.id, g.client_id, g.client_name, g.redirect_uri, g.access, g.created_at, g.last_used_at, g.expires_at, g.revoked_at, g.revoked_reason, a.id AS token_id, a.label, a.access AS token_access, a.revoked_at AS token_revoked_at
       FROM oauth_grants g JOIN agent_tokens a ON a.id = g.agent_token_id WHERE ${where.join(" AND ")} ORDER BY g.created_at DESC, g.id LIMIT 100`,
    )
    .bind(...values)
    .all<{ id: string; client_id: string; client_name: string; redirect_uri: string; access: string; created_at: string; last_used_at: string | null; expires_at: string; revoked_at: string | null; revoked_reason: string | null; token_id: string; label: string; token_access: string; token_revoked_at: string | null }>();
  const why: Record<string, string> = { staff: "disconnected by a teammate", app: "the app signed out", reuse: "ended because a token was used twice" };
  return found.results.map((g) => {
    const ended = g.revoked_at ? (why[g.revoked_reason ?? ""] ?? "ended") : g.token_revoked_at ? "the teammate's token was switched off" : g.expires_at <= now ? "not used for thirty days" : null;
    return {
      grantId: g.id,
      app: g.client_name,
      returnsTo: returnsTo(g.redirect_uri),
      namedBy: g.client_id.startsWith("https://") ? new URL(g.client_id).host : null,
      teammate: g.label,
      tokenId: g.token_id,
      access: g.access === "manage" && g.token_access === "manage" ? "manage" : "read",
      connectedAt: g.created_at,
      lastUsedAt: g.last_used_at,
      endsAt: g.expires_at,
      status: ended ? "ended" : "connected",
      ended,
    };
  });
}

// Ends one connection at once. Its access token stops on its next request.
export async function endConnection(db: Database, actor: Actor, grantId: unknown): Promise<{ found: false } | { found: true; ended: boolean; app: string; teammate: string }> {
  if (typeof grantId !== "string" || !/^[0-9a-f-]{36}$/.test(grantId)) return { found: false };
  const grant = await db
    .prepare("SELECT g.id, g.client_name, g.revoked_at, a.label FROM oauth_grants g JOIN agent_tokens a ON a.id = g.agent_token_id WHERE g.id = ?")
    .bind(grantId)
    .first<{ id: string; client_name: string; revoked_at: string | null; label: string }>();
  if (!grant) return { found: false };
  if (grant.revoked_at) return { found: true, ended: false, app: grant.client_name, teammate: grant.label };
  await db.batch([endGrantNow(db, grant.id, "staff"), audit(db, actor, { action: "app.disconnect", detail: { grantId: grant.id, app: grant.client_name, teammate: grant.label } })]);
  return { found: true, ended: true, app: grant.client_name, teammate: grant.label };
}

// The door ---------------------------------------------------------------------------------

const resourceMetadata = (origin: string) => ({
  resource: `${origin}${PATHS.resource}`,
  authorization_servers: [origin],
  scopes_supported: ["read", "manage"],
  bearer_methods_supported: ["header"],
  resource_name: "Vibe Code Philly",
});

const serverMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}${PATHS.authorize}`,
  token_endpoint: `${origin}${PATHS.token}`,
  registration_endpoint: `${origin}${PATHS.register}`,
  revocation_endpoint: `${origin}${PATHS.revoke}`,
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

// Handles everything under /oauth/ and the two discovery documents.
export async function oauth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { origin, pathname } = url;
  const method = request.method;

  // The discovery documents are public and say nothing private: any page may read them.
  const describes = pathname === PATHS.serverMetadata ? serverMetadata(origin) : pathname === PATHS.resourceMetadata || pathname === "/.well-known/oauth-protected-resource" ? resourceMetadata(origin) : null;
  if (describes) {
    const open = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" };
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: { ...open, "Access-Control-Allow-Methods": "GET", "Access-Control-Allow-Headers": "MCP-Protocol-Version", "Access-Control-Max-Age": "600" } });
    if (method !== "GET" && method !== "HEAD") return refuse(405, "invalid_request", "Read this with GET.", { Allow: "GET" });
    return json(200, describes, open);
  }

  const network = await callerKey(request.headers.get("CF-Connecting-IP"));
  if (pathname === PATHS.authorize) {
    if (method === "GET") return authorizeGet(request, env.DB, url, network);
    if (method === "POST") return authorizePost(request, env.DB, url, network);
    return problem(405, "This page cannot be used that way", "Go back to the app and try connecting again.", { Allow: "GET, POST" });
  }

  if (pathname === PATHS.token || pathname === PATHS.register || pathname === PATHS.revoke) {
    // Apps call these from their own servers or from the teammate's computer. A web
    // page may only do so from an origin allowed by name, as for /mcp.
    const from = request.headers.get("Origin");
    const allowed = (env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
    const cors: Record<string, string> = from && allowed.includes(from) ? { "Access-Control-Allow-Origin": from, Vary: "Origin" } : {};
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "600" } });
    if (method !== "POST") return refuse(405, "invalid_request", "Send this as a POST.", { Allow: "POST", ...cors });
    const response = pathname === PATHS.token ? await token(request, env.DB, origin) : pathname === PATHS.register ? await register(request, env.DB, network) : await revoke(request, env.DB);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }
  return json(404, { error: "not_found" });
}
