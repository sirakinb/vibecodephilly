// The submissions Worker. It is the only thing that writes to the D1 database, through
// the `DB` binding in wrangler.jsonc. The website calls it from
// src/lib/submissions/store.ts with a shared secret; nothing else may.
//
//   POST /submissions   store one validated submission
//   GET  /health        confirm the binding and schema are in place (no writes)
import { PAYLOAD_VERSION, checkSubmission } from "../src/lib/submissions/schema";

// The parts of the D1 binding used here, so this file needs no Cloudflare type package.
type Database = { prepare(sql: string): { bind(...values: string[]): { first<T>(): Promise<T | null> } } };

export type Env = { DB: Database; SUBMISSIONS_TOKEN?: string };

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

const reply = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

const sha256 = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// Compares digests, so the time taken says nothing about where two secrets differ.
async function sameSecret(a: string, b: string) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function store(request: Request, env: Env): Promise<Response> {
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
  // `duplicate` means an identical submission was already stored; `id` is that row.
  return reply(200, { ok: true, id: row.id, duplicate: row.id !== id });
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== "/submissions" && pathname !== "/health") return reply(404, { ok: false, error: "not found" });

    // Fail closed: without a configured secret nothing is accepted.
    if (!env.SUBMISSIONS_TOKEN) return reply(503, { ok: false, error: "not configured" });
    const given = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
    if (!(await sameSecret(given, env.SUBMISSIONS_TOKEN))) return reply(401, { ok: false, error: "unauthorized" });

    try {
      if (pathname === "/health") {
        if (request.method !== "GET") return reply(405, { ok: false, error: "method not allowed" });
        const row = await env.DB.prepare("SELECT count(*) AS kinds FROM submission_kinds").bind().first<{ kinds: number }>();
        return reply(200, { ok: true, kinds: row?.kinds ?? 0 });
      }
      if (request.method !== "POST") return reply(405, { ok: false, error: "method not allowed" });
      return await store(request, env);
    } catch (err) {
      // No answers in the log, only what went wrong.
      console.error("[submissions] database error:", err instanceof Error ? err.message : "unknown");
      return reply(500, { ok: false, error: "database error" });
    }
  },
};

export default worker;
