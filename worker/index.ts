// The submissions Worker. It is the only thing that touches the D1 database, through
// the `DB` binding in wrangler.jsonc. The website calls it from its server code
// (src/lib/submissions/store.ts, src/lib/door/api.ts) with a shared secret; nothing
// else may, and a browser never reaches it directly.
//
//   POST /submissions   store one validated submission
//   GET  /health        confirm the binding and schema are in place (no writes)
//   /door/...           guest check-in at the door (worker/door.ts)
//   /admin/...          the admin portal (worker/admin.ts)
//   /sync/...           sync health, history and run-now (worker/sync.ts)
//   /mcp                the MCP server for teammates' AI tools (worker/mcp.ts). It has
//                       its own sign-in, one token per teammate, and does not accept
//                       the shared secret.
//   /oauth/..., /.well-known/oauth-...
//                       web sign-in for the MCP server (worker/oauth.ts): the pages and
//                       endpoints an app uses to connect through a browser. Public by
//                       nature, and they open nothing but /mcp.
//
// It also runs on a schedule (the cron in wrangler.jsonc): once a minute `scheduled`
// hands over to worker/sync.ts, which keeps events, guests, people and the email list
// in step with Partiful, Eventbrite and Resend.
import { PAYLOAD_VERSION, checkSubmission } from "../src/lib/submissions/schema";
import { admin } from "./admin";
import { door } from "./door";
import { hex, later, reply, sameSecret, sha256, type Background, type Env } from "./http";
import { linkPeople } from "./identity";
import { mcp } from "./mcp";
import { oauth } from "./oauth";
import { sync, tick } from "./sync";

export type { Env } from "./http";

const MAX_BODY = 32_000;

// One statement, so the write is atomic. A retry or an identical resubmit lands on the
// same `dedupe_key` and only moves `last_submitted_at`, which makes it safe to repeat.
const INSERT = `
INSERT INTO submissions (id, kind, name, email, email_normalized, payload, payload_version, dedupe_key, submitted_at, last_submitted_at)
VALUES (?, ?, ?, ?, ?, ?, ${PAYLOAD_VERSION}, ?, ?, ?)
ON CONFLICT (dedupe_key) DO UPDATE SET last_submitted_at = max(last_submitted_at, excluded.last_submitted_at)
RETURNING id`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function store(request: Request, env: Env, background?: Background): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return reply(413, { ok: false, error: "too large" });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { ok: false, error: "invalid json" });
  }
  const submission = checkSubmission(body);
  const { id, submittedAt } = (body ?? {}) as { id?: unknown; submittedAt?: unknown };
  if (!submission || typeof id !== "string" || !UUID.test(id) || typeof submittedAt !== "string" || !TIMESTAMP.test(submittedAt)) {
    return reply(400, { ok: false, error: "invalid submission" });
  }

  const { kind, name, email, fields } = submission;
  const emailNormalized = email.toLowerCase();
  const payload = JSON.stringify(fields);
  const dedupeKey = hex(await sha256(JSON.stringify([PAYLOAD_VERSION, kind, emailNormalized, name, payload])));

  const row = await env.DB.prepare(INSERT)
    .bind(id, kind, name, email, emailNormalized, payload, dedupeKey, submittedAt, submittedAt)
    .first<{ id: string }>();
  if (!row?.id) throw new Error("insert returned no row");
  // Who sent it: the person this email belongs to, made now if they are new. Done after
  // the row is safe, so a problem here cannot lose a submission. The sync links any row
  // this misses.
  await later(background, "submissions: link person", () => linkPeople(env.DB, { only: { table: "submissions", id: row.id } }));
  // `duplicate` means an identical submission was already stored; `id` is that row.
  return reply(200, { ok: true, id: row.id, duplicate: row.id !== id });
}

const worker = {
  async fetch(request: Request, env: Env, background?: Background): Promise<Response> {
    const { pathname } = new URL(request.url);
    const [area, ...parts] = pathname.slice(1).split("/");
    if (pathname === "/mcp") {
      try {
        return await mcp(request, env, background);
      } catch (err) {
        console.error("[mcp] error:", err instanceof Error ? err.message.slice(0, 200) : "unknown");
        return reply(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
      }
    }
    if (pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/oauth-")) {
      try {
        return await oauth(request, env);
      } catch (err) {
        // Nothing of the request in the log: it may carry a token or a code.
        console.error("[oauth] error:", err instanceof Error ? err.message.slice(0, 200) : "unknown");
        return reply(500, { error: "server_error" });
      }
    }
    const known = pathname === "/submissions" || pathname === "/health" || ((area === "door" || area === "admin" || area === "sync") && parts.length > 0 && parts.every(Boolean));
    if (!known) return reply(404, { ok: false, error: "not found" });

    // Fail closed: without a configured secret nothing is accepted.
    if (!env.SUBMISSIONS_TOKEN) return reply(503, { ok: false, error: "not configured" });
    const given = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
    if (!(await sameSecret(given, env.SUBMISSIONS_TOKEN))) return reply(401, { ok: false, error: "unauthorized" });

    try {
      if (area === "door") return await door(request, env, parts, background);
      if (area === "admin") return await admin(request, env, parts, background);
      if (area === "sync") return await sync(request, env, parts);
      if (pathname === "/health") {
        if (request.method !== "GET") return reply(405, { ok: false, error: "method not allowed" });
        const row = await env.DB.prepare("SELECT count(*) AS kinds FROM submission_kinds").bind().first<{ kinds: number }>();
        return reply(200, { ok: true, kinds: row?.kinds ?? 0 });
      }
      if (request.method !== "POST") return reply(405, { ok: false, error: "method not allowed" });
      return await store(request, env, background);
    } catch (err) {
      // No answers or guest details in the log, only what went wrong.
      console.error("[submissions] database error:", err instanceof Error ? err.message : "unknown");
      return reply(500, { ok: false, error: "database error" });
    }
  },

  // The cron. One source, one bounded piece of work per call (see worker/sync.ts).
  async scheduled(_event: unknown, env: Env): Promise<void> {
    try {
      await tick(env);
    } catch (err) {
      console.error("[sync] tick failed:", err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
  },
};

export default worker;
