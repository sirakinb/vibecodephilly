// What every part of the Worker shares: the slice of the D1 binding it uses, the reply
// shape, and small helpers. The D1 types are declared here so no Cloudflare type
// package is needed.

export type Value = string | number | null;
export type Result<T> = { results: T[]; meta: { changes: number } };
export type Statement = {
  bind(...values: Value[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<Result<T>>;
  run(): Promise<Result<unknown>>;
};
export type Database = {
  prepare(sql: string): Statement;
  // Runs the statements in order as one transaction: all of them land, or none.
  batch<T = unknown>(statements: Statement[]): Promise<Result<T>[]>;
};

export type Env = {
  DB: Database;
  SUBMISSIONS_TOKEN?: string;
  // How long a wrong passcode waits before its answer, in milliseconds. Tests set 0.
  ADMIN_LOGIN_DELAY_MS?: string;
  // What the scheduled sync signs in with (worker/sync.ts). A source whose secret is
  // missing reports that as a failed run and the others carry on.
  PARTIFUL_REFRESH_TOKEN?: string;
  PARTIFUL_WEB_API_KEY?: string;
  EVENTBRITE_TOKEN?: string;
  RESEND_API_KEY?: string;
  // Web pages allowed to call the MCP server from a browser, comma separated
  // (worker/mcp.ts). Empty by default: tools that are not browsers need nothing here.
  MCP_ALLOWED_ORIGINS?: string;
};

// What Cloudflare hands a request or a scheduled run for work that may finish after it.
export type Background = { waitUntil(promise: Promise<unknown>): void };

// The time, in one place so tests can move it. `sleep` is the pause between calls to a
// service that limits how often it may be called.
export const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
export const isoNow = () => new Date(clock.now()).toISOString();

// Runs work that must not hold up or break the reply, such as linking a new row to its
// person. With no background to hand it to (tests), it is awaited here instead.
export async function later(background: Background | undefined, what: string, work: () => Promise<unknown>): Promise<void> {
  const safe = (async () => {
    try {
      await work();
    } catch (err) {
      console.error(`[${what}] failed:`, err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
  })();
  if (background) background.waitUntil(safe);
  else await safe;
}

export const reply = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export const notFound = () => reply(404, { ok: false, error: "not found" });
export const invalid = (what = "invalid request") => reply(400, { ok: false, error: what });

export const sha256 = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// Compares digests, so the time taken says nothing about where two secrets differ.
export async function sameSecret(a: string, b: string) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// The request body as a JSON object, or null when it is missing, too large or not one.
export async function readObject(request: Request, max = 8_000): Promise<Record<string, unknown> | null> {
  const raw = await request.text();
  if (raw.length > max) return null;
  try {
    const body: unknown = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Attempt counting (table `rate_limits`). A bucket counts within a fixed window and
// starts over when the window moves on.
const windowStart = (windowMs: number) => Math.floor(clock.now() / windowMs) * windowMs;

export async function attempts(db: Database, bucket: string, windowMs: number): Promise<number> {
  const row = await db.prepare("SELECT count FROM rate_limits WHERE bucket = ? AND window_start = ?").bind(bucket, windowStart(windowMs)).first<{ count: number }>();
  return row?.count ?? 0;
}

export async function countAttempt(db: Database, bucket: string, windowMs: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (bucket) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start`,
    )
    .bind(bucket, windowStart(windowMs))
    .run();
}

// Counts one call against a bucket and returns how many it has had in this window.
export async function hit(db: Database, bucket: string, windowMs: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (bucket) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`,
    )
    .bind(bucket, windowStart(windowMs))
    .first<{ count: number }>();
  return row?.count ?? 1;
}

// Who is asking, as the website reported it, reduced to a hash so no address is stored.
// Null when the website could not tell: callers then skip per-network counting rather
// than put every visitor in one shared bucket, where a few misses would hold back
// everyone at the door.
export async function callerKey(ip: unknown): Promise<string | null> {
  const text = typeof ip === "string" && ip.length <= 100 ? ip.trim() : "";
  return text ? hex(await sha256(`caller:${text}`)).slice(0, 32) : null;
}
