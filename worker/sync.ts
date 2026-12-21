// The scheduled sync. Cloudflare calls `tick` once a minute (the cron in
// wrangler.jsonc). Each tick runs at most one source, and each source does one small,
// bounded piece of work, which is what keeps this inside the free plan's limits per run
// (about 50 calls out, about 50 database queries, very little CPU). Work that does not
// fit carries on at the next tick.
//
// Sources (table `sync_state` holds one row each, `sync_runs` the history):
//   partiful      events this account hosts and their guests     worker/sync-partiful.ts
//   eventbrite    the organization's events and their attendees  worker/sync-eventbrite.ts
//   resend_pull   Resend to the database                         worker/sync-resend.ts
//   resend_push   the database to Resend                         worker/sync-resend.ts
//   people        gives rows a person, and the daily tidy-up     worker/identity.ts
//
// A source that fails is recorded and waits longer before each retry (2, 4, 8 and up to
// 30 minutes). It never stops the others: they are separate runs.
//
// Endpoints, behind the same shared secret as the rest of the Worker:
//   GET  /sync/health            where every source stands, plus totals
//   GET  /sync/runs              recent runs (?source=, ?limit= up to 100)
//   POST /sync/run/:source       run one source now and return what it did
import { clock, invalid, notFound, reply, type Database, type Env } from "./http";
import { sweepIndex } from "./crm-index";
import { linkPeople, tidyPeople } from "./identity";
import { eventbrite } from "./sync-eventbrite";
import { partiful } from "./sync-partiful";
import { resendPull, resendPush } from "./sync-resend";
import { MINUTE, SyncFailure, safeError, type Outcome, type RunContext, type SourceName } from "./sync-shared";

export const SOURCES: readonly SourceName[] = ["partiful", "eventbrite", "resend_pull", "resend_push", "people"];
const isSource = (v: unknown): v is SourceName => typeof v === "string" && (SOURCES as readonly string[]).includes(v);

// How long a run may hold its source before another is allowed to start.
const LEASE_MS = 3 * MINUTE;
const TIDY_EVERY = 24 * 60 * MINUTE;
const LINK_LIMIT = 300;

// Rows that reached the database some other way (an import script, a link that failed
// after a check-in) get their person here, once a day everything is tidied, and the
// People list's index is brought up to date with whatever has moved (crm-index.ts).
async function people(env: Env, context: RunContext): Promise<Outcome> {
  const linked = await linkPeople(env.DB, { limit: LINK_LIMIT });
  const tidiedAt = typeof context.cursor.tidiedAt === "string" ? Date.parse(context.cursor.tidiedAt) : NaN;
  const tidyDue = context.force || Number.isNaN(tidiedAt) || context.now - tidiedAt >= TIDY_EVERY;
  const tidied = tidyDue ? await tidyPeople(env.DB) : { contacts: 0, removed: 0 };
  const swept = await sweepIndex(env.DB, context.cursor, context.now);
  // Kept whether or not there was work, so the next look starts where this one ended.
  const cursor = { tidiedAt: tidyDue ? new Date(context.now).toISOString() : context.cursor.tidiedAt, ...swept.cursor };
  const worked = linked.linked + linked.created + linked.merged + linked.contacts + swept.indexed > 0;
  if (!tidyDue && !worked) return { idle: true, ok: true, counts: {}, cursor, more: swept.more, nextInMs: 5 * MINUTE };
  return {
    ok: true,
    counts: { linked: linked.linked, created: linked.created, merged: linked.merged, contacts_added: linked.contacts + tidied.contacts, removed: tidied.removed, indexed: swept.indexed },
    cursor,
    more: linked.linked >= LINK_LIMIT || swept.more,
    nextInMs: 5 * MINUTE,
  };
}

const RUNNERS: Record<SourceName, (env: Env, context: RunContext) => Promise<Outcome>> = { partiful, eventbrite, resend_pull: resendPull, resend_push: resendPush, people };

export type Run = {
  id: string;
  source: SourceName;
  startedBy: "cron" | "manual";
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  // True when nothing was due, in which case the run is not kept in the history.
  idle: boolean;
  counts: Record<string, number>;
  error: string | null;
  // More work is waiting for the next tick.
  more: boolean;
};

const parse = (json: string | null): Record<string, unknown> => {
  try {
    const value: unknown = json ? JSON.parse(json) : null;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

// Runs one source once. Null when it is already running.
export async function runSource(env: Env, source: SourceName, options: { startedBy: "cron" | "manual"; force?: boolean }): Promise<Run | null> {
  const started = clock.now();
  const startedAt = new Date(started).toISOString();
  const claimed = await env.DB
    .prepare("UPDATE sync_state SET lease_until = ?2, last_started_at = ?3 WHERE source = ?1 AND (lease_until IS NULL OR lease_until < ?3) RETURNING cursor, consecutive_failures")
    .bind(source, new Date(started + LEASE_MS).toISOString(), startedAt)
    .first<{ cursor: string | null; consecutive_failures: number }>();
  if (!claimed) return null;

  let outcome: Outcome;
  try {
    outcome = await RUNNERS[source](env, { cursor: parse(claimed.cursor), force: options.force === true, now: started });
  } catch (err) {
    outcome = { ok: false, counts: err instanceof SyncFailure ? err.counts : {}, error: safeError(err) };
  }

  const finished = clock.now();
  const finishedAt = new Date(finished).toISOString();
  // A run that found nothing to do is neither a success nor a failure: it leaves the
  // source's record of both as it was.
  const idle = outcome.ok && outcome.idle === true;
  const failures = idle ? claimed.consecutive_failures : outcome.ok ? 0 : claimed.consecutive_failures + 1;
  const wait = outcome.ok ? (outcome.more ? 0 : (outcome.nextInMs ?? 5 * MINUTE)) : Math.min(30, 2 ** failures) * MINUTE;
  const error = outcome.ok ? null : (outcome.error ?? "failed").slice(0, 300);
  const run: Run = { id: crypto.randomUUID(), source, startedBy: options.startedBy, startedAt, finishedAt, ok: outcome.ok, idle, counts: outcome.counts, error, more: outcome.ok && outcome.more === true };

  const statements = [
    env.DB
      .prepare(
        `UPDATE sync_state SET lease_until = NULL, next_due_at = ?2, last_checked_at = ?3, updated_at = ?3,
           cursor = CASE WHEN ?4 = 1 THEN ?5 ELSE cursor END,
           warning = CASE WHEN ?6 = 1 THEN ?7 ELSE warning END,
           last_success_at = CASE WHEN ?8 = 1 THEN ?3 ELSE last_success_at END,
           last_failure_at = CASE WHEN ?8 = 0 THEN ?3 ELSE last_failure_at END,
           last_error = CASE ?8 WHEN 0 THEN ?9 WHEN 1 THEN NULL ELSE last_error END,
           consecutive_failures = ?10
         WHERE source = ?1`,
      )
      .bind(
        source,
        new Date(finished + wait).toISOString(),
        finishedAt,
        outcome.cursor === undefined ? 0 : 1,
        outcome.cursor === undefined ? null : JSON.stringify(outcome.cursor),
        outcome.warning === undefined ? 0 : 1,
        outcome.warning ?? null,
        // 1 worked, 0 failed, 2 nothing to do.
        idle ? 2 : outcome.ok ? 1 : 0,
        error,
        failures,
      ),
  ];
  if (!run.idle) {
    statements.push(
      env.DB
        .prepare("INSERT INTO sync_runs (id, source, started_by, started_at, finished_at, ok, counts, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(run.id, source, run.startedBy, startedAt, finishedAt, run.ok ? 1 : 0, JSON.stringify(run.counts), error),
    );
  }
  await env.DB.batch(statements);
  if (!run.ok) console.error(`[sync] ${source} failed: ${error}`);
  return run;
}

// One tick of the cron. Sources take turns going first, by the minute, so a busy one
// cannot crowd out the rest. The first source that is due and has work runs, and the
// tick ends there.
export async function tick(env: Env): Promise<Run | null> {
  const now = clock.now();
  const nowIso = new Date(now).toISOString();
  const { results } = await env.DB.prepare("SELECT source, next_due_at, lease_until FROM sync_state").bind().all<{ source: string; next_due_at: string | null; lease_until: string | null }>();
  const states = new Map(results.map((row) => [row.source, row]));
  const first = Math.floor(now / MINUTE) % SOURCES.length;
  for (let i = 0; i < SOURCES.length; i++) {
    const source = SOURCES[(first + i) % SOURCES.length];
    const state = states.get(source);
    if (!state || (state.next_due_at && state.next_due_at > nowIso) || (state.lease_until && state.lease_until > nowIso)) continue;
    const run = await runSource(env, source, { startedBy: "cron" });
    if (run && !run.idle) return run;
  }
  return null;
}

type StateRow = {
  source: string;
  next_due_at: string | null;
  lease_until: string | null;
  last_started_at: string | null;
  last_checked_at: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  warning: string | null;
};
type RunRow = { id: string; source: string; started_by: string; started_at: string; finished_at: string; ok: number; counts: string; error: string | null };

const describeRun = (row: RunRow) => ({ id: row.id, source: row.source, startedBy: row.started_by, startedAt: row.started_at, finishedAt: row.finished_at, ok: row.ok === 1, counts: parse(row.counts), error: row.error });

// How long a source may be overdue before the cron itself is taken to have stopped.
const STALE_MS = 20 * MINUTE;

// A source's state in one word.
//   failing   the last run failed
//   stale     due long ago and not run: the cron has stopped
//   waiting   never run yet
//   ok        otherwise
function statusOf(s: Pick<StateRow, "lease_until" | "next_due_at" | "consecutive_failures" | "last_checked_at">, now: number) {
  const running = Boolean(s.lease_until && s.lease_until > new Date(now).toISOString());
  const overdue = !running && (s.next_due_at ? now - Date.parse(s.next_due_at) > STALE_MS : false);
  const status: "failing" | "stale" | "waiting" | "ok" = s.consecutive_failures > 0 ? "failing" : overdue ? "stale" : !s.last_checked_at ? "waiting" : "ok";
  return { running, status };
}

// The sources that need someone's attention right now: failing, stale, or carrying a
// warning. One small read of `sync_state`, so every portal page can afford to ask.
export async function syncAlerts(db: Database) {
  const now = clock.now();
  const { results } = await db.prepare("SELECT source, next_due_at, lease_until, last_checked_at, last_error, consecutive_failures, warning FROM sync_state").bind().all<StateRow>();
  return results
    .map((s) => ({ source: s.source, status: statusOf(s, now).status, error: s.last_error, warning: s.warning }))
    .filter((s) => s.status === "failing" || s.status === "stale" || s.warning)
    .sort((a, b) => SOURCES.indexOf(a.source as SourceName) - SOURCES.indexOf(b.source as SourceName));
}

// Where every source stands, every event listing, and totals. No names or addresses.
export async function healthReport(db: Database) {
  const now = clock.now();
  const nowIso = new Date(now).toISOString();
  const [states, lastRuns, listings, totals] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT source, next_due_at, lease_until, last_started_at, last_checked_at, last_success_at, last_failure_at, last_error, consecutive_failures, warning FROM sync_state").bind(),
    db.prepare("SELECT r.id, r.source, r.started_by, r.started_at, r.finished_at, r.ok, r.counts, r.error FROM sync_state s JOIN sync_runs r ON r.id = (SELECT l.id FROM sync_runs l WHERE l.source = s.source ORDER BY l.started_at DESC LIMIT 1)").bind(),
    db
      .prepare(
        `SELECT s.source, s.external_id, e.id AS event_id, s.title, s.starts_at, s.guests_synced_at, s.guest_count, s.final, s.guests_cursor IS NOT NULL AS midway
         FROM event_sync s LEFT JOIN events e ON (s.source = 'partiful' AND e.partiful_event_id = s.external_id) OR (s.source = 'eventbrite' AND e.eventbrite_event_id = s.external_id)
         ORDER BY s.starts_at DESC, s.source LIMIT 200`,
      )
      .bind(),
    db
      .prepare(
        `SELECT
           (SELECT count(*) FROM people WHERE merged_into IS NULL) AS people,
           (SELECT count(*) FROM events) AS events,
           (SELECT count(*) FROM registrations) AS registrations,
           (SELECT count(*) FROM email_contacts) AS email_contacts,
           (SELECT count(*) FROM email_contacts WHERE unsubscribed = 1) AS unsubscribed,
           (SELECT count(*) FROM email_contacts WHERE resend_deleted_at IS NULL AND (resend_contact_id IS NULL OR resend_synced_at IS NULL OR updated_at > resend_synced_at)) AS waiting_for_resend,
           (SELECT count(*) FROM registrations WHERE person_id IS NULL) + (SELECT count(*) FROM submissions WHERE person_id IS NULL)
             + (SELECT count(*) FROM check_ins WHERE person_id IS NULL) + (SELECT count(*) FROM email_contacts WHERE person_id IS NULL) AS without_person`,
      )
      .bind(),
  ]);

  const runs = new Map((lastRuns.results as RunRow[]).map((row) => [row.source, describeRun(row)]));
  const sources = (states.results as StateRow[])
    .sort((a, b) => SOURCES.indexOf(a.source as SourceName) - SOURCES.indexOf(b.source as SourceName))
    .map((s) => {
      const { running, status } = statusOf(s, now);
      return {
        source: s.source,
        status,
        running,
        nextDueAt: s.next_due_at,
        lastStartedAt: s.last_started_at,
        lastCheckedAt: s.last_checked_at,
        lastSuccessAt: s.last_success_at,
        lastFailureAt: s.last_failure_at,
        lastError: s.last_error,
        consecutiveFailures: s.consecutive_failures,
        warning: s.warning,
        lastRun: runs.get(s.source) ?? null,
      };
    });
  return {
    now: nowIso,
    healthy: sources.every((s) => s.status === "ok" && !s.warning),
    sources,
    listings: (listings.results as { source: string; external_id: string; event_id: string | null; title: string; starts_at: string | null; guests_synced_at: string | null; guest_count: number | null; final: number; midway: number }[]).map((l) => ({
      source: l.source,
      externalId: l.external_id,
      eventId: l.event_id,
      title: l.title,
      startsAt: l.starts_at,
      guestsSyncedAt: l.guests_synced_at,
      guestCount: l.guest_count,
      final: l.final === 1,
      midway: l.midway === 1,
    })),
    totals: (totals.results[0] ?? {}) as Record<string, number>,
  };
}

const health = async (db: Database) => reply(200, { ok: true, ...(await healthReport(db)) });

// Recent runs, newest first, for one source or all of them.
export async function recentRuns(db: Database, source: SourceName | null, limit: number) {
  const { results } = await db
    .prepare("SELECT id, source, started_by, started_at, finished_at, ok, counts, error FROM sync_runs WHERE (?1 IS NULL OR source = ?1) ORDER BY started_at DESC, id LIMIT ?2")
    .bind(source, limit)
    .all<RunRow>();
  return results.map(describeRun);
}

async function history(db: Database, url: URL): Promise<Response> {
  const source = url.searchParams.get("source");
  if (source !== null && !isSource(source)) return invalid("unknown source");
  const asked = Number(url.searchParams.get("limit") ?? 20);
  const limit = Number.isInteger(asked) && asked >= 1 && asked <= 100 ? asked : 20;
  return reply(200, { ok: true, runs: await recentRuns(db, source, limit) });
}

// Handles /sync/... requests. `parts` is the path after /sync, split on "/".
export async function sync(request: Request, env: Env, parts: string[]): Promise<Response> {
  const wrongMethod = () => reply(405, { ok: false, error: "method not allowed" });
  if (parts.length === 1 && parts[0] === "health") return request.method === "GET" ? health(env.DB) : wrongMethod();
  if (parts.length === 1 && parts[0] === "runs") return request.method === "GET" ? history(env.DB, new URL(request.url)) : wrongMethod();
  if (parts.length === 2 && parts[0] === "run") {
    if (!isSource(parts[1])) return notFound();
    if (request.method !== "POST") return wrongMethod();
    const run = await runSource(env, parts[1], { startedBy: "manual", force: true });
    // Already running, from the cron or another request.
    if (!run) return reply(409, { ok: false, error: "already running" });
    return reply(200, { ok: true, run });
  }
  return notFound();
}
