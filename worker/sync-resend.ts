// The email list, kept in step with Resend in both directions (secret RESEND_API_KEY).
//
//   pull  reads the whole audience and applies what changed there: unsubscribes and
//         people added by hand
//   push  sends what changed here: new people, a new name, an unsubscribe, and deletes
//
// Three rules hold in both directions:
//   An unsubscribe always wins. Pull only ever turns `unsubscribed` on. Push only ever
//   sends `unsubscribed: true`. Nothing here can re-subscribe anyone, on either side.
//   The database is the record of who is on the list. An address deleted here is
//   deleted in Resend (table `email_removals`, migrations/0009_deletes.sql). A contact
//   deleted in Resend is still here, so it is put back, unsubscribed if it was.
//   Only one audience is ever written to: the one named below.
import { clock, isoNow, type Database, type Env, type Statement } from "./http";
import { linkPeople } from "./identity";
import { MINUTE, SyncFailure, call, expect, safeError, type Outcome, type RunContext } from "./sync-shared";

// Vibe Code Philly's "General" audience. Every call below is under this address.
export const RESEND_AUDIENCE = "d64d6ca4-f374-454d-adda-7a8acfd85ab0";
const CONTACTS = `https://api.resend.com/audiences/${RESEND_AUDIENCE}/contacts`;

// Resend allows two requests a second.
const PACE_MS = 550;
const PULL_EVERY = 15 * MINUTE;
const PUSH_EVERY = 5 * MINUTE;
// Per run: 1,200 contacts read, 20 written, 10 deleted. The rest carries on at the next
// tick. One contact can take three calls (create, find, update), so calls are capped as
// well, under the free plan's 50 a run.
const MAX_PULL_PAGES = 12;
const MAX_PUSH = 20;
const MAX_DELETES = 10;
const MAX_PUSH_CALLS = 40;
const DAY = 24 * 60 * MINUTE;

type ResendContact = { id?: unknown; email?: unknown; first_name?: unknown; last_name?: unknown; unsubscribed?: unknown; created_at?: unknown };
type Pulled = { key: string; email: string; first: string | null; last: string | null; unsubscribed: 0 | 1; id: string; createdAt: string | null };

const name = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);

// Resend writes dates as "2026-03-21 10:00:00.991919+00". Stored as ISO when readable.
function isoDate(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const ms = Date.parse(v.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(ms) ? v.slice(0, 40) : new Date(ms).toISOString();
}

function clean(contacts: ResendContact[]): Pulled[] {
  const seen = new Set<string>();
  const out: Pulled[] = [];
  for (const c of contacts) {
    const email = typeof c.email === "string" ? c.email.trim() : "";
    const key = email.toLowerCase();
    if (typeof c.id !== "string" || !c.id || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email) || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, email, first: name(c.first_name), last: name(c.last_name), unsubscribed: c.unsubscribed === true ? 1 : 0, id: c.id, createdAt: isoDate(c.created_at) });
  }
  return out;
}

const headers = (env: Env) => ({ Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" });

// True when the database holds something Resend does not have yet: an unsubscribe, or a
// name that differs. Such a row is left marked for the push.
const BEHIND = `(
  (email_contacts.unsubscribed = 1 AND excluded.unsubscribed = 0)
  OR (email_contacts.first_name IS NOT NULL AND email_contacts.first_name IS NOT excluded.first_name)
  OR (email_contacts.last_name IS NOT NULL AND email_contacts.last_name IS NOT excluded.last_name))`;

// True for a contact Resend still holds that was deleted here: the one in the reply `j`
// was made before the delete, so it is the old contact and not somebody added since.
const DELETED_HERE = `EXISTS (
  SELECT 1 FROM email_removals r WHERE r.email_normalized = json_extract(j.value, '$.key')
    AND (json_extract(j.value, '$.createdAt') IS NULL OR json_extract(j.value, '$.createdAt') <= r.removed_at))`;

// What a pull does to one address. A new address becomes a row, unless it was deleted
// here and Resend has not caught up. A known one takes Resend's unsubscribe, fills a
// blank name, and has its Resend id refreshed. A row with nothing to change is skipped
// (the last WHERE), so a quiet pull writes nothing.
const APPLY = `
  INSERT INTO email_contacts (email_normalized, email, first_name, last_name, unsubscribed, source, resend_contact_id, subscribed_at, resend_synced_at, created_at, updated_at)
  SELECT json_extract(value, '$.key'), json_extract(value, '$.email'), json_extract(value, '$.first'), json_extract(value, '$.last'), json_extract(value, '$.unsubscribed'),
         'resend', json_extract(value, '$.id'), json_extract(value, '$.createdAt'), ?2, ?2, ?2
  FROM json_each(?1) j WHERE NOT ${DELETED_HERE}
  ON CONFLICT (email_normalized) DO UPDATE SET
    unsubscribed = max(email_contacts.unsubscribed, excluded.unsubscribed),
    first_name = coalesce(email_contacts.first_name, excluded.first_name),
    last_name = coalesce(email_contacts.last_name, excluded.last_name),
    resend_contact_id = excluded.resend_contact_id,
    resend_deleted_at = NULL,
    subscribed_at = coalesce(email_contacts.subscribed_at, excluded.subscribed_at),
    resend_synced_at = CASE WHEN ${BEHIND} THEN NULL ELSE excluded.resend_synced_at END,
    updated_at = excluded.updated_at
  WHERE excluded.unsubscribed > email_contacts.unsubscribed
     OR (email_contacts.first_name IS NULL AND excluded.first_name IS NOT NULL)
     OR (email_contacts.last_name IS NULL AND excluded.last_name IS NOT NULL)
     OR email_contacts.resend_contact_id IS NOT excluded.resend_contact_id
     OR email_contacts.resend_deleted_at IS NOT NULL
     OR (email_contacts.subscribed_at IS NULL AND excluded.subscribed_at IS NOT NULL)
     OR (${BEHIND} AND email_contacts.resend_synced_at IS NOT NULL)
     OR (NOT ${BEHIND} AND (email_contacts.resend_synced_at IS NULL OR email_contacts.updated_at > email_contacts.resend_synced_at))`;

// A Resend id belongs to one address. If Resend now gives an id we hold to a different
// address, the address we had it under is no longer there: its id is let go and it
// waits to be sent again, so one odd contact cannot stop every later pull or push. `?1`
// is a JSON list of {key, id}. Each contact in the reply is looked up once by its id
// (CROSS JOIN keeps that order): searching the whole reply for every row instead read
// the list times itself, which used up the database's daily allowance.
const RELEASE = `
  UPDATE email_contacts SET resend_contact_id = NULL, resend_synced_at = NULL, updated_at = ?2
  WHERE email_normalized IN (
    SELECT c.email_normalized FROM json_each(?1) j
    CROSS JOIN email_contacts c ON c.resend_contact_id = json_extract(j.value, '$.id')
    WHERE c.email_normalized <> json_extract(j.value, '$.key'))`;

const TALLY = `
  SELECT
    (SELECT count(*) FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM email_contacts c WHERE c.email_normalized = json_extract(j.value, '$.key')) AND NOT ${DELETED_HERE}) AS added,
    (SELECT count(*) FROM json_each(?1) j JOIN email_contacts c ON c.email_normalized = json_extract(j.value, '$.key')
      WHERE c.unsubscribed = 0 AND json_extract(j.value, '$.unsubscribed') = 1) AS unsubscribed`;

// A contact deleted here that Resend still holds: the delete is still to do, or did not
// take. It goes back in the queue, with the id Resend has for it now.
const DELETE_AGAIN = `
  UPDATE email_removals SET resend_removed_at = NULL,
    resend_contact_id = (SELECT json_extract(j.value, '$.id') FROM json_each(?1) j WHERE json_extract(j.value, '$.key') = email_removals.email_normalized)
  WHERE EXISTS (
    SELECT 1 FROM json_each(?1) j WHERE json_extract(j.value, '$.key') = email_removals.email_normalized
      AND (json_extract(j.value, '$.createdAt') IS NULL OR json_extract(j.value, '$.createdAt') <= email_removals.removed_at)
      AND (email_removals.resend_removed_at IS NOT NULL OR email_removals.resend_contact_id IS NOT json_extract(j.value, '$.id')))`;

// Contacts we hold a Resend id for that the finished read did not contain: someone
// deleted them in Resend. Deleting there is not a way to delete, so the id is let go
// and the next push puts the contact back, unsubscribed if it was. Skipped when the
// read came back smaller than four fifths of what we hold, so a broken reply cannot
// send everyone again.
const RESTORE = `
  UPDATE email_contacts SET resend_contact_id = NULL, resend_synced_at = NULL, updated_at = ?2
  WHERE resend_contact_id IS NOT NULL AND resend_deleted_at IS NULL
    AND resend_contact_id NOT IN (SELECT value FROM json_each(?1))
    AND (resend_synced_at IS NULL OR resend_synced_at < ?3)
    AND ?4 * 5 >= 4 * (SELECT count(*) FROM email_contacts WHERE resend_contact_id IS NOT NULL AND resend_deleted_at IS NULL)`;

export async function resendPull(env: Env, context: RunContext): Promise<Outcome> {
  if (!env.RESEND_API_KEY) return { ok: false, counts: {}, error: "resend: RESEND_API_KEY is not set" };
  const now = isoNow();
  // A read too long for one run carries on from here.
  const midway = typeof context.cursor.after === "string" && Array.isArray(context.cursor.seen) && typeof context.cursor.startedAt === "string";
  let after: string | null = midway ? (context.cursor.after as string) : null;
  const startedAt = midway ? (context.cursor.startedAt as string) : now;
  const seenBefore = midway ? (context.cursor.seen as unknown[]).filter((v): v is string => typeof v === "string") : [];

  const fetched: ResendContact[] = [];
  let pages = 0;
  let done = false;
  let limited = false;
  let failure: unknown = null;
  try {
    while (pages < MAX_PULL_PAGES) {
      if (pages) await clock.sleep(PACE_MS);
      const reply = await call<{ data?: ResendContact[]; has_more?: boolean }>("resend contacts", `${CONTACTS}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { headers: headers(env) });
      if (reply.status === 429) {
        limited = true;
        break;
      }
      const data = expect("resend contacts", reply);
      if (!Array.isArray(data.data)) throw new SyncFailure("resend contacts: the reply was not in the expected shape");
      fetched.push(...data.data);
      pages++;
      const last = data.data.at(-1)?.id;
      if (!data.has_more || typeof last !== "string") {
        done = true;
        break;
      }
      after = last;
    }
  } catch (err) {
    failure = err;
  }

  const pulled = clean(fetched);
  const seen = [...new Set([...seenBefore, ...fetched.map((c) => c.id).filter((id): id is string => typeof id === "string")])];
  // `restoring`: deleted in Resend, still here, on their way back at the next push.
  // `deletes_waiting`: deleted here, still in Resend, queued for the next push.
  const counts: Record<string, number> = { contacts: pulled.length, added: 0, unsubscribed: 0, changed: 0, restoring: 0, deletes_waiting: 0 };

  if (pulled.length || done) {
    const payload = JSON.stringify(pulled);
    const statements: Statement[] = [env.DB.prepare(TALLY).bind(payload), env.DB.prepare(RELEASE).bind(payload, now), env.DB.prepare(APPLY).bind(payload, now), env.DB.prepare(DELETE_AGAIN).bind(payload)];
    if (done) statements.push(env.DB.prepare(RESTORE).bind(JSON.stringify(seen), now, startedAt, seen.length));
    const results = await env.DB.batch<{ added: number; unsubscribed: number }>(statements);
    counts.added = results[0].results[0]?.added ?? 0;
    counts.unsubscribed = results[0].results[0]?.unsubscribed ?? 0;
    counts.changed = results[2].meta.changes;
    counts.deletes_waiting = results[3].meta.changes;
    counts.restoring = results[1].meta.changes + (done ? results[4].meta.changes : 0);
    // Someone added in Resend by hand becomes a person.
    if (counts.added) {
      const linked = await linkPeople(env.DB, { limit: 400 });
      Object.assign(counts, { people_linked: linked.linked, people_created: linked.created });
    }
  }

  if (failure) throw new SyncFailure(safeError(failure), counts);
  if (limited && pages === 0) return { ok: false, counts, error: "resend contacts: HTTP 429 rate limited before anything was read" };
  // Part-way: remember where, and what has been seen so far. Finished: start afresh.
  return { ok: true, counts, cursor: done ? {} : { after, seen, startedAt }, more: !done, nextInMs: PULL_EVERY };
}

type Waiting = { email_normalized: string; email: string; first_name: string | null; last_name: string | null; unsubscribed: number; resend_contact_id: string | null; updated_at: string };

const WAITING = `
  SELECT email_normalized, email, first_name, last_name, unsubscribed, resend_contact_id, updated_at FROM email_contacts
  WHERE resend_deleted_at IS NULL AND (resend_contact_id IS NULL OR resend_synced_at IS NULL OR updated_at > resend_synced_at)
    AND email_normalized NOT IN (SELECT value FROM json_each(?1))
  ORDER BY updated_at, email_normalized LIMIT ?2`;

// Records what the push did. A row that changed again while it was being sent keeps
// its mark and goes out again next time.
const SENT = `
  UPDATE email_contacts SET
    resend_contact_id = coalesce((SELECT json_extract(d.value, '$.id') FROM json_each(?1) d WHERE json_extract(d.value, '$.key') = email_contacts.email_normalized), resend_contact_id),
    resend_synced_at = CASE WHEN updated_at = (SELECT json_extract(d.value, '$.updatedAt') FROM json_each(?1) d WHERE json_extract(d.value, '$.key') = email_contacts.email_normalized) THEN ?2 ELSE resend_synced_at END
  WHERE email_normalized IN (SELECT json_extract(value, '$.key') FROM json_each(?1))`;

// Resend no longer has the contact we tried to update. Its id is let go, and the next
// push creates it afresh.
const GONE = "UPDATE email_contacts SET resend_contact_id = NULL, resend_synced_at = NULL, updated_at = ?2 WHERE email_normalized IN (SELECT value FROM json_each(?1))";

// Addresses deleted here that Resend has not been told about yet. An address that is on
// the list is never among them, whatever `email_removals` says. Nor is a Resend id that
// a contact on the list holds: that removal is made by address instead.
const TO_DELETE = `
  SELECT r.email_normalized,
    CASE WHEN EXISTS (SELECT 1 FROM email_contacts c WHERE c.resend_contact_id = r.resend_contact_id) THEN NULL ELSE r.resend_contact_id END AS resend_contact_id
  FROM email_removals r
  WHERE r.resend_removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM email_contacts c WHERE c.email_normalized = r.email_normalized)
  ORDER BY r.removed_at, r.email_normalized LIMIT ?1`;

const DELETED = "UPDATE email_removals SET resend_removed_at = ?2 WHERE email_normalized IN (SELECT value FROM json_each(?1)) AND resend_removed_at IS NULL";

export async function resendPush(env: Env, context: RunContext): Promise<Outcome> {
  if (!env.RESEND_API_KEY) return { ok: false, counts: {}, error: "resend: RESEND_API_KEY is not set" };
  const db: Database = env.DB;
  // Addresses Resend refused. Left alone for a day so they cannot hold up the queue.
  const fresh = typeof context.cursor.refusedAt === "string" && context.now - Date.parse(context.cursor.refusedAt) < DAY;
  const refused = fresh && Array.isArray(context.cursor.refused) ? (context.cursor.refused as unknown[]).filter((v): v is string => typeof v === "string") : [];

  const [found, queued] = await db.batch<Waiting>([db.prepare(WAITING).bind(JSON.stringify(refused), MAX_PUSH), db.prepare(TO_DELETE).bind(MAX_DELETES)]);
  const waiting = found.results;
  const toDelete: { email_normalized: string; resend_contact_id: string | null }[] = queued.results;
  if (waiting.length === 0 && toDelete.length === 0) return { idle: true, ok: true, counts: {}, nextInMs: PUSH_EVERY };

  const counts = { created: 0, updated: 0, unsubscribes_sent: 0, gone: 0, deleted: 0, failed: 0 };
  const sent: { key: string; id: string | null; updatedAt: string }[] = [];
  const gone: string[] = [];
  const deleted: string[] = [];
  const newlyRefused: string[] = [];
  let limited = false;
  let firstError = "";
  let calls = 0;
  const pace = async () => {
    if (calls++) await clock.sleep(PACE_MS);
  };

  // Deletes first: someone deleted here should be out of Resend before anything else.
  for (const row of toDelete) {
    try {
      await pace();
      const reply = await call("resend delete", `${CONTACTS}/${encodeURIComponent(row.resend_contact_id ?? row.email_normalized)}`, { method: "DELETE", headers: headers(env) });
      if (reply.status === 429) {
        limited = true;
        break;
      }
      // Not there counts as deleted. If Resend still has it under another id, the next
      // pull sees it and queues it again.
      if (reply.status !== 404) expect("resend delete", reply);
      deleted.push(row.email_normalized);
      counts.deleted++;
    } catch (err) {
      counts.failed++;
      firstError ||= safeError(err);
    }
  }

  let reached = 0;
  for (const row of waiting) {
    if (limited || calls + 3 > MAX_PUSH_CALLS) break;
    reached++;
    // `unsubscribed` is only ever sent as true. A subscribed row says nothing about it,
    // so this can never undo an unsubscribe made in Resend since the last pull.
    const fields = { ...(row.first_name && { first_name: row.first_name }), ...(row.last_name && { last_name: row.last_name }), ...(row.unsubscribed === 1 && { unsubscribed: true }) };
    try {
      let id = row.resend_contact_id;
      let reply;
      if (!id) {
        await pace();
        reply = await call<{ id?: string }>("resend create", CONTACTS, { method: "POST", headers: headers(env), body: JSON.stringify({ email: row.email, ...fields }) });
        if (reply.status === 409) {
          // Already there: find it and bring it up to date.
          await pace();
          const found = await call<{ id?: string }>("resend find", `${CONTACTS}/${encodeURIComponent(row.email)}`, { headers: headers(env) });
          id = expect("resend find", found).id ?? null;
          if (!id) throw new SyncFailure("resend find: the reply had no id");
        } else if (reply.ok) {
          if (!reply.data?.id) throw new SyncFailure("resend create: the reply had no id");
          sent.push({ key: row.email_normalized, id: reply.data.id, updatedAt: row.updated_at });
          counts.created++;
          if (row.unsubscribed === 1) counts.unsubscribes_sent++;
          continue;
        }
      }
      if (id) {
        await pace();
        reply = await call<{ id?: string }>("resend update", `${CONTACTS}/${encodeURIComponent(id)}`, { method: "PATCH", headers: headers(env), body: JSON.stringify(fields) });
        if (reply.status === 404) {
          gone.push(row.email_normalized);
          counts.gone++;
          continue;
        }
        if (reply.ok) {
          sent.push({ key: row.email_normalized, id, updatedAt: row.updated_at });
          counts.updated++;
          if (row.unsubscribed === 1) counts.unsubscribes_sent++;
          continue;
        }
      }
      if (reply?.status === 429) {
        limited = true;
        break;
      }
      // Refused outright (a malformed address, say): set aside. Anything else is tried
      // again next run.
      if (reply && reply.status >= 400 && reply.status < 500) newlyRefused.push(row.email_normalized);
      expect("resend push", reply ?? { status: 0, ok: false, data: null });
    } catch (err) {
      counts.failed++;
      firstError ||= safeError(err);
    }
  }

  const now = isoNow();
  const statements: Statement[] = [];
  if (sent.length) statements.push(db.prepare(RELEASE).bind(JSON.stringify(sent), now), db.prepare(SENT).bind(JSON.stringify(sent), now));
  if (gone.length) statements.push(db.prepare(GONE).bind(JSON.stringify(gone), now));
  if (deleted.length) statements.push(db.prepare(DELETED).bind(JSON.stringify(deleted), now));
  if (statements.length) await db.batch(statements);

  const progressed = sent.length + gone.length + deleted.length > 0;
  const allRefused = [...new Set([...refused, ...newlyRefused])].slice(0, 500);
  return {
    ok: counts.failed === 0 && (progressed || !limited),
    counts,
    error: counts.failed ? firstError : limited && !progressed ? "resend push: HTTP 429 rate limited before anything was sent" : undefined,
    cursor: allRefused.length ? { refused: allRefused, refusedAt: fresh ? context.cursor.refusedAt : now } : {},
    more: progressed && (limited || reached < waiting.length || waiting.length === MAX_PUSH || toDelete.length === MAX_DELETES),
    nextInMs: PUSH_EVERY,
  };
}
