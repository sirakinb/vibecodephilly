// What Partiful and Eventbrite have in common once their data has been fetched: turning
// a platform's listings into rows in `events`, choosing which guest list to read next,
// and storing guests as registrations.
//
// Every write is one statement fed by a JSON parameter, so a run costs the same handful
// of queries whether an event has ten guests or three hundred.
import type { Registration } from "../src/lib/events/partiful";
import { isoNow, type Database, type Statement } from "./http";
import { HOUR, MINUTE, SyncFailure, safeError } from "./sync-shared";

export type Platform = "partiful" | "eventbrite";
const COLUMN: Record<Platform, "partiful_event_id" | "eventbrite_event_id"> = { partiful: "partiful_event_id", eventbrite: "eventbrite_event_id" };

// An event as a platform lists it.
export type Listing = {
  externalId: string;
  title: string;
  // ISO, UTC.
  startsAt: string | null;
  endsAt: string | null;
  timeZone: string | null;
  venue: string | null;
  status: string | null;
  // False for a draft or a cancelled listing: no event is made for one of those.
  open: boolean;
};

const ZONE = "America/New_York";

// The calendar day an event falls on where it happens, as YYYY-MM-DD.
export function localDate(iso: string | null, timeZone?: string | null): string | null {
  const ms = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(ms)) return null;
  const parts = (zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  let found: Intl.DateTimeFormatPart[];
  try {
    found = parts(timeZone || ZONE);
  } catch {
    found = parts(ZONE);
  }
  const get = (type: string) => found.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const FILLER = new Set(["the", "a", "an", "and", "of", "at", "in", "for", "with"]);
const words = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

// "AI Holiday Soirée" becomes "ai-holiday-soiree".
export const slugify = (title: string) => words(title).join("-").slice(0, 60).replace(/-+$/, "") || "event";

// Two titles name the same event when every meaningful word of the shorter one is in
// the longer one. A one-word title only matches its exact twin.
export function sameTitle(a: string, b: string): boolean {
  const meaningful = (title: string) => new Set(words(title).filter((w) => !FILLER.has(w)));
  const [x, y] = [meaningful(a), meaningful(b)];
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  if (small.size === 0) return false;
  if ([...small].some((w) => !large.has(w))) return false;
  return small.size >= 2 || large.size === 1;
}

type EventRow = { id: string; title: string; starts_at: string | null; partiful_event_id: string | null; eventbrite_event_id: string | null };

// New events made in one run. A platform account does not gain dozens of events
// between two looks, so more than this means something is wrong.
const MAX_NEW_EVENTS = 25;

// Records what a platform lists. A listing we have not seen is tied to an event we
// already have when it is clearly the same one (same local day, matching title, and no
// listing on this platform yet). Otherwise a new event is made for it, with a readable
// id. Events made by hand are never changed, and neither are their ids.
export async function saveListings(db: Database, platform: Platform, listings: Listing[]): Promise<{ listings: number; events_created: number; events_linked: number }> {
  const column = COLUMN[platform];
  const now = isoNow();
  const events = (await db.prepare("SELECT id, title, starts_at, partiful_event_id, eventbrite_event_id FROM events LIMIT 2000").bind().all<EventRow>()).results;
  const known = new Set(events.map((e) => e[column]).filter(Boolean));
  const ids = new Set(events.map((e) => e.id));
  const claimed = new Set<string>();

  const created: { id: string; title: string; startsAt: string | null; venue: string | null; externalId: string }[] = [];
  const linked: { id: string; externalId: string }[] = [];
  const tracked: (Listing & { owns: number })[] = [];
  const ordered = [...listings].filter((l) => l.externalId && l.title).sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? "") || a.externalId.localeCompare(b.externalId));

  for (const listing of ordered) {
    if (known.has(listing.externalId)) {
      tracked.push({ ...listing, owns: 0 });
      continue;
    }
    if (!listing.open) continue;
    const day = localDate(listing.startsAt, listing.timeZone);
    const matches = day ? events.filter((e) => !e[column] && !claimed.has(e.id) && localDate(e.starts_at, listing.timeZone) === day && sameTitle(e.title, listing.title)) : [];
    if (matches.length === 1) {
      claimed.add(matches[0].id);
      linked.push({ id: matches[0].id, externalId: listing.externalId });
      tracked.push({ ...listing, owns: 0 });
      continue;
    }
    if (created.length >= MAX_NEW_EVENTS) continue;
    const base = day ? `${slugify(listing.title)}-${day}` : slugify(listing.title);
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    created.push({ id, title: listing.title, startsAt: listing.startsAt, venue: listing.venue, externalId: listing.externalId });
    tracked.push({ ...listing, owns: 1 });
  }

  const statements: Statement[] = [];
  if (created.length) {
    statements.push(
      db
        .prepare(
          `INSERT INTO events (id, title, starts_at, venue, ${column}, created_at)
           SELECT json_extract(value, '$.id'), json_extract(value, '$.title'), json_extract(value, '$.startsAt'), json_extract(value, '$.venue'), json_extract(value, '$.externalId'), ?2
           FROM json_each(?1)`,
        )
        .bind(JSON.stringify(created), now),
    );
  }
  if (linked.length) {
    statements.push(
      db
        .prepare(
          `UPDATE events SET ${column} = (SELECT json_extract(l.value, '$.externalId') FROM json_each(?1) l WHERE json_extract(l.value, '$.id') = events.id)
           WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1)) AND ${column} IS NULL`,
        )
        .bind(JSON.stringify(linked)),
    );
  }
  if (tracked.length) {
    statements.push(
      db
        .prepare(
          `INSERT INTO event_sync (source, external_id, title, starts_at, ends_at, venue, platform_status, owns_event, discovered_at, updated_at)
           SELECT ?1, json_extract(value, '$.externalId'), json_extract(value, '$.title'), json_extract(value, '$.startsAt'), json_extract(value, '$.endsAt'),
                  json_extract(value, '$.venue'), json_extract(value, '$.status'), json_extract(value, '$.owns'), ?3, ?3
           FROM json_each(?2) WHERE true
           ON CONFLICT (source, external_id) DO UPDATE SET
             title = excluded.title, starts_at = excluded.starts_at, ends_at = excluded.ends_at, venue = excluded.venue,
             platform_status = excluded.platform_status, updated_at = excluded.updated_at
           WHERE event_sync.title IS NOT excluded.title OR event_sync.starts_at IS NOT excluded.starts_at OR event_sync.ends_at IS NOT excluded.ends_at
              OR event_sync.venue IS NOT excluded.venue OR event_sync.platform_status IS NOT excluded.platform_status`,
        )
        .bind(platform, JSON.stringify(tracked), now),
      // An event the sync made follows its listing when the host renames or moves it.
      db
        .prepare(
          `UPDATE events SET title = s.title, starts_at = s.starts_at, venue = coalesce(s.venue, events.venue)
           FROM event_sync s
           WHERE s.source = ?1 AND s.owns_event = 1 AND events.${column} = s.external_id
             AND (events.title IS NOT s.title OR events.starts_at IS NOT s.starts_at OR (s.venue IS NOT NULL AND events.venue IS NOT s.venue))`,
        )
        .bind(platform),
    );
  }
  if (statements.length) await db.batch(statements);
  return { listings: tracked.length, events_created: created.length, events_linked: linked.length };
}

// How often a guest list is read: every few minutes around the event, when the door
// needs late RSVPs, and now and then otherwise.
const NEAR_BEFORE = 48 * HOUR;
const NEAR_AFTER = 12 * HOUR;
const NEAR_EVERY = 5 * MINUTE;
const FAR_EVERY = 30 * MINUTE;
// An event with no end time is taken to last this long.
const ASSUMED_LENGTH = 6 * HOUR;

export type Due = {
  externalId: string;
  eventId: string;
  startsAt: string | null;
  endsAt: string | null;
  syncedAt: string | null;
  cursor: { token: string; seen: string[] } | null;
};

type SyncRow = { external_id: string; event_id: string; starts_at: string | null; ends_at: string | null; guests_synced_at: string | null; guests_cursor: string | null };

const endOf = (row: { startsAt: string | null; endsAt: string | null }) => {
  const end = row.endsAt ? Date.parse(row.endsAt) : NaN;
  if (!Number.isNaN(end)) return end;
  const start = row.startsAt ? Date.parse(row.startsAt) : NaN;
  return Number.isNaN(start) ? NaN : start + ASSUMED_LENGTH;
};

const isNear = (row: Due, now: number) => {
  const start = row.startsAt ? Date.parse(row.startsAt) : NaN;
  const end = endOf(row);
  return !Number.isNaN(start) && !Number.isNaN(end) && now >= start - NEAR_BEFORE && now <= end + NEAR_AFTER;
};

// The guest list to read in this run, if any is due, and whether others are waiting.
// A list part-way through goes first. Then an event that is close and has gone two
// turns unread, then a past event that has never been read (newest first), then an
// event that is close, then everything else in turn. So while past events are being
// backfilled, tonight's event is still read at least every ten minutes.
export async function nextListing(db: Database, platform: Platform, now: number, force: boolean): Promise<{ listing: Due | null; waiting: number; near: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT s.external_id, e.id AS event_id, s.starts_at, s.ends_at, s.guests_synced_at, s.guests_cursor
       FROM event_sync s JOIN events e ON e.${COLUMN[platform]} = s.external_id
       WHERE s.source = ?1 AND s.final = 0 LIMIT 100`,
    )
    .bind(platform)
    .all<SyncRow>();

  const rows: Due[] = results.map((r) => {
    let cursor: Due["cursor"] = null;
    try {
      const parsed = r.guests_cursor ? JSON.parse(r.guests_cursor) : null;
      if (parsed && typeof parsed.token === "string" && Array.isArray(parsed.seen)) cursor = { token: parsed.token, seen: parsed.seen.filter((v: unknown) => typeof v === "string") };
    } catch {
      cursor = null;
    }
    return { externalId: r.external_id, eventId: r.event_id, startsAt: r.starts_at, endsAt: r.ends_at, syncedAt: r.guests_synced_at, cursor };
  });

  const age = (row: Due) => (row.syncedAt ? now - Date.parse(row.syncedAt) : Infinity);
  const oldestFirst = (a: Due, b: Due) => age(b) - age(a) || a.externalId.localeCompare(b.externalId);
  const midway = rows.filter((r) => r.cursor);
  const near = rows.filter((r) => !r.cursor && isNear(r, now) && age(r) >= NEAR_EVERY).sort(oldestFirst);
  const overdue = near.filter((r) => age(r) >= 2 * NEAR_EVERY);
  const unread = rows.filter((r) => !r.cursor && !r.syncedAt && !isNear(r, now)).sort((a, b) => (b.startsAt ?? "").localeCompare(a.startsAt ?? "") || a.externalId.localeCompare(b.externalId));
  const far = rows.filter((r) => !r.cursor && r.syncedAt && !isNear(r, now) && age(r) >= FAR_EVERY).sort(oldestFirst);
  const due = [...midway, ...overdue, ...unread, ...near.filter((r) => !overdue.includes(r)), ...far];
  const listing = due[0] ?? (force ? [...rows].sort(oldestFirst)[0] : undefined) ?? null;
  return { listing, waiting: Math.max(0, due.length - 1), near: rows.some((r) => isNear(r, now)) };
}

// How soon to look again when nothing more is waiting.
export const nextLook = (near: boolean) => (near ? NEAR_EVERY : 15 * MINUTE);

export type GuestPage = { registrations: Registration[]; next: string | null };

// A guest whose RSVP is unchanged is left alone (the WHERE at the end). One who changes
// the email or account they are known by loses their person, to be matched afresh.
const UPSERT = `
  INSERT INTO registrations (id, event_id, source, external_id, external_user_id, name, email, email_normalized, status, party_size, answers, note, registered_at, first_synced_at, last_synced_at)
  SELECT json_extract(value, '$.id'), ?1, ?2, json_extract(value, '$.externalId'), json_extract(value, '$.externalUserId'), json_extract(value, '$.name'),
         json_extract(value, '$.email'), json_extract(value, '$.emailNormalized'), json_extract(value, '$.status'), json_extract(value, '$.partySize'),
         json_extract(value, '$.answers'), json_extract(value, '$.note'), json_extract(value, '$.registeredAt'), ?4, ?4
  FROM json_each(?3) WHERE true
  ON CONFLICT (event_id, source, external_id) DO UPDATE SET
    external_user_id = excluded.external_user_id, name = excluded.name, email = excluded.email, email_normalized = excluded.email_normalized,
    status = excluded.status, party_size = excluded.party_size, answers = excluded.answers, note = excluded.note, registered_at = excluded.registered_at,
    last_synced_at = excluded.last_synced_at,
    person_id = CASE WHEN registrations.email_normalized IS NOT excluded.email_normalized OR registrations.external_user_id IS NOT excluded.external_user_id THEN NULL ELSE registrations.person_id END
  WHERE registrations.external_user_id IS NOT excluded.external_user_id OR registrations.name IS NOT excluded.name OR registrations.email IS NOT excluded.email
     OR registrations.email_normalized IS NOT excluded.email_normalized OR registrations.status IS NOT excluded.status OR registrations.party_size IS NOT excluded.party_size
     OR registrations.answers IS NOT excluded.answers OR registrations.note IS NOT excluded.note OR registrations.registered_at IS NOT excluded.registered_at`;

// Guests written per statement.
const CHUNK = 100;

// Reads up to `maxPages` pages of one event's guests and stores them. A guest whose
// RSVP has not changed is not rewritten. When the whole list has been read, anyone we
// hold who is no longer on the platform's list is marked `removed` (never deleted, and
// only when the list read is at least half the size of what we hold, so a broken reply
// cannot empty the door list). A list longer than one run carries on from
// `guests_cursor` next time.
export async function syncGuests(db: Database, platform: Platform, due: Due, fetchPage: (token: string | null) => Promise<GuestPage>, maxPages: number): Promise<Record<string, number>> {
  const now = isoNow();
  const collected: Registration[] = [];
  let token: string | null = due.cursor?.token ?? null;
  let pages = 0;
  let failure: unknown = null;
  let done = false;
  try {
    do {
      const page = await fetchPage(token);
      collected.push(...page.registrations);
      token = page.next;
      pages++;
    } while (token && pages < maxPages);
    done = !token;
  } catch (err) {
    failure = err;
  }

  const seen = [...new Set([...(due.cursor?.seen ?? []), ...collected.map((r) => r.externalId)])];
  const statements: Statement[] = [];
  for (let at = 0; at < collected.length; at += CHUNK) {
    const chunk = collected.slice(at, at + CHUNK).map((r) => ({ ...r, id: crypto.randomUUID(), answers: JSON.stringify(r.answers) }));
    statements.push(db.prepare(UPSERT).bind(due.eventId, platform, JSON.stringify(chunk), now));
  }
  const upserts = statements.length;

  if (done) {
    statements.push(
      db
        .prepare(
          `UPDATE registrations SET status = 'removed', last_synced_at = ?3
           WHERE event_id = ?1 AND source = ?2 AND status <> 'removed' AND external_id NOT IN (SELECT value FROM json_each(?4))
             AND ?5 * 2 >= (SELECT count(*) FROM registrations WHERE event_id = ?1 AND source = ?2 AND status <> 'removed')`,
        )
        .bind(due.eventId, platform, now, JSON.stringify(seen), seen.length),
    );
    // Read after the event is well over: this was the last look.
    const end = endOf(due);
    const final = !Number.isNaN(end) && Date.parse(now) > end + NEAR_AFTER ? 1 : 0;
    statements.push(
      db
        .prepare("UPDATE event_sync SET guests_synced_at = ?3, guests_cursor = NULL, guest_count = ?4, final = ?5, updated_at = ?3 WHERE source = ?1 AND external_id = ?2")
        .bind(platform, due.externalId, now, seen.length, final),
    );
  } else if (pages > 0 && token) {
    statements.push(
      db.prepare("UPDATE event_sync SET guests_cursor = ?3, updated_at = ?4 WHERE source = ?1 AND external_id = ?2").bind(platform, due.externalId, JSON.stringify({ token, seen }), now),
    );
  } else if (due.cursor) {
    // The place we were told to carry on from no longer works. Start the list again.
    statements.push(db.prepare("UPDATE event_sync SET guests_cursor = NULL, updated_at = ?3 WHERE source = ?1 AND external_id = ?2").bind(platform, due.externalId, now));
  }

  const results = statements.length ? await db.batch(statements) : [];
  const counts = {
    guests: collected.length,
    changed: results.slice(0, upserts).reduce((total, r) => total + r.meta.changes, 0),
    removed: done ? results[upserts].meta.changes : 0,
    lists_finished: done ? 1 : 0,
  };
  if (failure) throw new SyncFailure(safeError(failure), counts);
  return counts;
}
