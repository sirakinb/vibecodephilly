// The CRM: everything the master portal and the MCP server read and change about
// people and events. Both come through here, so a rule holds whichever way a request
// arrived. Callers decide who may do what (worker/crm-http.ts, worker/mcp.ts); every
// change here is written with a line in `audit_log` naming who made it, in the same
// transaction.
//
// Built for Cloudflare's free plan: a list is always a page read through an index, a
// person or an event is a single batch, and nothing reads a whole table.
import { EVENT_ID, RSVP_YES, UUID, cleanEmail, cleanName, statusRank } from "../src/lib/door/rules";
import { checkInWindow, isCheckInMode, parseEventStart, type CheckInMode, type CheckInWindow } from "../src/lib/door/window";
import { followMerges, refreshIndex, searchWords } from "./crm-index";
import { clock, isoNow, type Database, type Statement } from "./http";
import { linkPeople } from "./identity";
import { arrivalFor, eventRegistrations, mergePeople, recordCheckIn, touchEvent, type CheckInRow } from "./people";
import { localDate, slugify } from "./sync-events";

// Who is making a change: an admin login in the portal, or a teammate's token over MCP.
export type Actor = { kind: "login" | "token"; id: string; label: string; via: "portal" | "mcp" };

// What went wrong, for the caller to turn into a reply.
export type Problem = "not_found" | "invalid" | "conflict";
export type Done<T> = ({ ok: true } & T) | { ok: false; problem: Problem; message: string };
const fail = (problem: Problem, message: string) => ({ ok: false as const, problem, message });

export function audit(db: Database, actor: Actor, entry: { action: string; personId?: string | null; eventId?: string | null; detail?: Record<string, unknown> }, at = isoNow()): Statement {
  return db
    .prepare("INSERT INTO audit_log (id, at, actor_kind, actor_id, actor_label, via, action, person_id, event_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), at, actor.kind, actor.id, actor.label.slice(0, 100), actor.via, entry.action, entry.personId ?? null, entry.eventId ?? null, JSON.stringify(entry.detail ?? {}));
}

const parseList = (json: string | null | undefined): unknown[] => {
  try {
    const value: unknown = json ? JSON.parse(json) : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};
const parseObject = (json: string | null | undefined): Record<string, unknown> => {
  try {
    const value: unknown = json ? JSON.parse(json) : null;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const strings = (json: string | null | undefined) => parseList(json).filter((v): v is string => typeof v === "string");
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Dates arrive from several systems. Resend writes "2026-03-21 10:00:00.991919+00".
function toIso(v: string | null | undefined): string | null {
  if (!v) return null;
  const ms = Date.parse(v.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const encodeCursor = (value: unknown) => btoa(unescape(encodeURIComponent(JSON.stringify(value)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function decodeCursor(text: unknown): unknown {
  if (typeof text !== "string" || !text || text.length > 600) return null;
  try {
    return JSON.parse(decodeURIComponent(escape(atob(text.replace(/-/g, "+").replace(/_/g, "/")))));
  } catch {
    return null;
  }
}

// People ---------------------------------------------------------------------------

export const EMAIL_STATUSES = ["subscribed", "unsubscribed", "removed", "none"] as const;
export const PEOPLE_SORTS = ["name", "recent", "newest", "events"] as const;
type PeopleSort = (typeof PEOPLE_SORTS)[number];
const SORTS: Record<PeopleSort, { column: string; descending: boolean }> = {
  // A to Z.
  name: { column: "name_key", descending: false },
  // Most recently seen first.
  recent: { column: "last_seen_at", descending: true },
  // Most recently added first.
  newest: { column: "first_seen_at", descending: true },
  // Most events attended first.
  events: { column: "events_attended", descending: true },
};

export type PeopleQuery = {
  q?: string;
  status?: string;
  attended?: boolean;
  returning?: boolean;
  // With `eventMode`: anyone with an RSVP or a check-in ('any', the default), an RSVP
  // of going, maybe, interested or waitlist ('rsvped'), or a check-in ('attended').
  event?: string;
  eventMode?: string;
  form?: string;
  tag?: string;
  sort?: string;
  cursor?: string;
  limit?: number;
};

export type PersonSummary = {
  id: string;
  name: string | null;
  email: string | null;
  emails: string[];
  emailStatus: string;
  eventsRsvped: number;
  eventsGoing: number;
  eventsAttended: number;
  eventsJoined: number;
  submissionCount: number;
  submissionKinds: string[];
  tags: string[];
  firstSeenAt: string | null;
  lastSeenAt: string | null;
};

type IndexRow = {
  person_id: string;
  name: string | null;
  name_key: string;
  email: string | null;
  emails: string;
  first_seen_at: string;
  last_seen_at: string;
  events_rsvped: number;
  events_going: number;
  events_attended: number;
  events_joined: number;
  submission_count: number;
  submission_kinds: string | null;
  email_status: string;
  tags: string;
};

const summary = (row: IndexRow): PersonSummary => ({
  id: row.person_id,
  name: row.name,
  email: row.email,
  emails: strings(row.emails),
  emailStatus: row.email_status,
  eventsRsvped: row.events_rsvped,
  eventsGoing: row.events_going,
  eventsAttended: row.events_attended,
  eventsJoined: row.events_joined,
  submissionCount: row.submission_count,
  submissionKinds: row.submission_kinds ? row.submission_kinds.split(",") : [],
  tags: strings(row.tags),
  firstSeenAt: row.first_seen_at || null,
  lastSeenAt: row.last_seen_at || null,
});

export const cleanTag = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const tag = v.trim().replace(/\s+/g, " ").toLowerCase();
  return tag && tag.length <= 40 && /^[\p{L}\p{N}][\p{L}\p{N} _.&+-]*$/u.test(tag) ? tag : null;
};

// The count shown above a list stops here, so counting never means reading everyone.
const COUNT_CAP = 1000;

// One page of people. Search words each match the start of a word in the name or of
// an email (see crm-index.ts). `next` and `previous` are cursors for the pages either
// side, or null at an end.
export async function listPeople(db: Database, query: PeopleQuery): Promise<{ people: PersonSummary[]; next: string | null; previous: string | null; total: number; totalCapped: boolean; sort: PeopleSort; after: string[] }> {
  const sort: PeopleSort = (PEOPLE_SORTS as readonly string[]).includes(query.sort ?? "") ? (query.sort as PeopleSort) : "name";
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 50) || 50));
  const where: string[] = [];
  const values: (string | number)[] = [];

  for (const word of searchWords(query.q ?? "")) {
    where.push("i.person_id IN (SELECT t.person_id FROM person_terms t WHERE t.term >= ? AND t.term < ?)");
    values.push(word, `${word}\u{10ffff}`);
  }
  if (query.status && (EMAIL_STATUSES as readonly string[]).includes(query.status)) {
    where.push("i.email_status = ?");
    values.push(query.status);
  }
  if (query.attended) where.push("i.events_attended >= 1");
  if (query.returning) where.push("i.events_joined >= 2");
  if (query.event && EVENT_ID.test(query.event)) {
    const rsvped = `SELECT g.person_id FROM registrations g WHERE g.event_id = ? AND g.status IN (${RSVP_YES.map((s) => `'${s}'`).join(", ")})`;
    const any = "SELECT g.person_id FROM registrations g WHERE g.event_id = ?";
    const attended = "SELECT k.person_id FROM check_ins k WHERE k.event_id = ?";
    if (query.eventMode === "rsvped") {
      where.push(`i.person_id IN (${rsvped})`);
      values.push(query.event);
    } else if (query.eventMode === "attended") {
      where.push(`i.person_id IN (${attended})`);
      values.push(query.event);
    } else {
      where.push(`i.person_id IN (${any} UNION ${attended})`);
      values.push(query.event, query.event);
    }
  }
  if (query.form && /^[a-z_]{1,40}$/.test(query.form)) {
    where.push("i.person_id IN (SELECT s.person_id FROM submissions s WHERE s.kind = ?)");
    values.push(query.form);
  }
  const tag = cleanTag(query.tag);
  if (tag) {
    where.push("i.person_id IN (SELECT t.person_id FROM person_tags t WHERE t.tag = ?)");
    values.push(tag);
  }

  // Where this page starts: after (or, going back, before) the row the cursor names.
  const { column, descending } = SORTS[sort];
  const at = decodeCursor(query.cursor);
  const from = Array.isArray(at) && at[0] === sort && (at[1] === "next" || at[1] === "previous") && typeof at[3] === "string" ? { back: at[1] === "previous", value: at[2] as string | number, id: at[3] } : null;
  // Going forward on a descending sort reads downward, and going back reads the other way.
  const downward = descending !== Boolean(from?.back);
  const paged = [...where];
  const pagedValues = [...values];
  if (from) {
    paged.push(`(i.${column}, i.person_id) ${downward ? "<" : ">"} (?, ?)`);
    pagedValues.push(from.value, from.id);
  }
  const filter = (conditions: string[]) => (conditions.length ? `WHERE ${conditions.join(" AND ")}` : "");
  const order = downward ? "DESC" : "ASC";

  const [page, count] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT i.* FROM person_index i ${filter(paged)} ORDER BY i.${column} ${order}, i.person_id ${order} LIMIT ?`).bind(...pagedValues, limit + 1),
    db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM person_index i ${filter(where)} LIMIT ${COUNT_CAP + 1})`).bind(...values),
  ]);

  const found = page.results as IndexRow[];
  const more = found.length > limit;
  const rows = found.slice(0, limit);
  if (from?.back) rows.reverse();
  const mark = (row: IndexRow, direction: "next" | "previous") => encodeCursor([sort, direction, (row as unknown as Record<string, string | number>)[column], row.person_id]);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const total = Number((count.results[0] as { n: number } | undefined)?.n ?? 0);
  return {
    people: rows.map(summary),
    // Going back always has a page ahead of it: the one we came from.
    next: last && (from?.back ? true : more) ? mark(last, "next") : null,
    previous: first && (from?.back ? more : Boolean(from)) ? mark(first, "previous") : null,
    total: Math.min(total, COUNT_CAP),
    totalCapped: total > COUNT_CAP,
    sort,
    // The cursor for carrying on after each row, for a caller that cannot use them all.
    after: rows.map((row) => mark(row, "next")),
  };
}

// What the People filters can choose from: recent events, the website's forms, and the
// tags in use.
export async function peopleOptions(db: Database) {
  const [events, forms, tags] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT id, title, starts_at FROM events ORDER BY starts_at DESC LIMIT 100").bind(),
    db.prepare("SELECT kind, label FROM submission_kinds ORDER BY label LIMIT 50").bind(),
    db.prepare("SELECT tag, count(*) AS people FROM person_tags GROUP BY tag ORDER BY tag LIMIT 200").bind(),
  ]);
  return {
    events: (events.results as { id: string; title: string; starts_at: string | null }[]).map((e) => ({ id: e.id, title: e.title, startsAt: e.starts_at })),
    forms: forms.results as { kind: string; label: string }[],
    tags: tags.results as { tag: string; people: number }[],
  };
}

type PersonRow = { id: string; merged_into: string | null; created_at: string };

// The record that carries on: the person themselves, or whoever they were merged into.
export async function livePerson(db: Database, id: unknown): Promise<PersonRow | null> {
  if (typeof id !== "string" || !UUID.test(id)) return null;
  const row = await db.prepare("SELECT id, merged_into, created_at FROM people WHERE id = ?").bind(id).first<PersonRow>();
  if (!row?.merged_into) return row;
  return db.prepare("SELECT id, merged_into, created_at FROM people WHERE id = ? AND merged_into IS NULL").bind(row.merged_into).first<PersonRow>();
}

export async function personByEmail(db: Database, email: unknown): Promise<PersonRow | null> {
  const cleaned = cleanEmail(email);
  if (!cleaned) return null;
  const row = await db.prepare("SELECT person_id FROM person_identities WHERE kind = 'email' AND value = ?").bind(cleaned.normalized).first<{ person_id: string }>();
  return row ? livePerson(db, row.person_id) : null;
}

export type TimelineEntry =
  | { type: "rsvp"; at: string | null; eventId: string; eventTitle: string; eventStartsAt: string | null; source: string; status: string; partySize: number; answers: { question: string; answer: string }[]; note: string | null }
  | { type: "check_in"; at: string | null; eventId: string; eventTitle: string; method: string; partySize: number; walkIn: boolean; by: string | null }
  | { type: "submission"; at: string | null; kind: string; label: string; answers: Record<string, string | string[]> }
  | { type: "email_list"; at: string | null; change: "joined" | "removed"; email: string; source: string }
  | { type: "note"; at: string | null; id: string; body: string; by: string }
  | { type: "change"; at: string | null; action: string; by: string; via: string; detail: Record<string, unknown> };

export type PersonRecord = {
  person: PersonSummary & {
    correctedName: boolean;
    partifulAccounts: number;
    createdAt: string;
    mergedCount: number;
    // Each address with its own place on the email list. One person can have an address
    // that is unsubscribed and another that is not (after a merge, say).
    addresses: { email: string; status: "subscribed" | "unsubscribed" | "removed" | "none" }[];
  };
  notes: { id: string; at: string; body: string; by: string }[];
  timeline: TimelineEntry[];
  // True when the history was too long to send whole: the oldest entries were left out.
  timelineTruncated: boolean;
  // The id that was asked for, when it now points at this record.
  mergedFrom: string | null;
};

const MAX_ROWS = { registrations: 300, checkIns: 300, submissions: 100, notes: 100, audit: 200 };
const MAX_TIMELINE = 300;

// Everything known about one person, newest first.
export async function getPerson(db: Database, id: unknown): Promise<PersonRecord | null> {
  const live = await livePerson(db, id);
  if (!live) return null;
  const [contact, profile, tags, notes, registrations, checkIns, submissions, contacts, trail, identities, merged, joined] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT * FROM contacts WHERE person_id = ?").bind(live.id),
    db.prepare("SELECT name FROM person_profiles WHERE person_id = ?").bind(live.id),
    db.prepare("SELECT tag FROM person_tags WHERE person_id = ? ORDER BY tag").bind(live.id),
    db.prepare("SELECT id, body, actor_label, created_at FROM person_notes WHERE person_id = ? ORDER BY created_at DESC, id LIMIT ?").bind(live.id, MAX_ROWS.notes),
    db
      .prepare(
        `SELECT g.event_id, e.title, e.starts_at, g.source, g.status, g.party_size, g.answers, g.note, g.registered_at, g.first_synced_at
         FROM registrations g JOIN events e ON e.id = g.event_id WHERE g.person_id = ? ORDER BY coalesce(g.registered_at, g.first_synced_at) DESC LIMIT ?`,
      )
      .bind(live.id, MAX_ROWS.registrations),
    db
      .prepare(
        `SELECT k.id, k.event_id, e.title, k.method, k.party_size, k.registration_id, k.checked_in_at
         FROM check_ins k JOIN events e ON e.id = k.event_id WHERE k.person_id = ? ORDER BY k.checked_in_at DESC LIMIT ?`,
      )
      .bind(live.id, MAX_ROWS.checkIns),
    db
      .prepare("SELECT s.kind, k.label, s.payload, s.submitted_at FROM submissions s JOIN submission_kinds k ON k.kind = s.kind WHERE s.person_id = ? ORDER BY s.submitted_at DESC LIMIT ?")
      .bind(live.id, MAX_ROWS.submissions),
    db.prepare("SELECT email, email_normalized, source, unsubscribed, subscribed_at, created_at, resend_deleted_at FROM email_contacts WHERE person_id = ? ORDER BY created_at LIMIT 20").bind(live.id),
    db.prepare("SELECT at, actor_label, via, action, detail FROM audit_log WHERE person_id = ? ORDER BY at DESC LIMIT ?").bind(live.id, MAX_ROWS.audit),
    db.prepare("SELECT count(*) AS n FROM person_identities WHERE person_id = ? AND kind = 'partiful_user'").bind(live.id),
    db.prepare("SELECT count(*) AS n FROM people WHERE merged_into = ?").bind(live.id),
    db
      .prepare(
        `SELECT count(*) AS n FROM (SELECT k.event_id FROM check_ins k WHERE k.person_id = ?1
         UNION SELECT g.event_id FROM registrations g WHERE g.person_id = ?1 AND g.status = 'going')`,
      )
      .bind(live.id),
  ]);

  const row = contact.results[0] as Omit<IndexRow, "name_key" | "tags" | "events_joined"> | undefined;
  if (!row) return null;
  const corrected = (profile.results[0] as { name: string | null } | undefined)?.name ?? null;
  const n = (result: { results: unknown[] }) => Number((result.results[0] as { n: number } | undefined)?.n ?? 0);

  // Who checked each guest in, from the audit trail, so the arrival can say so.
  const audits = trail.results as { at: string; actor_label: string; via: string; action: string; detail: string }[];
  const checkedInBy = new Map<string, string>();
  for (const entry of audits) {
    const checkInId = entry.action === "check_in.create" ? parseObject(entry.detail).checkInId : null;
    if (typeof checkInId === "string") checkedInBy.set(checkInId, entry.actor_label);
  }

  const timeline: TimelineEntry[] = [];
  for (const g of registrations.results as { event_id: string; title: string; starts_at: string | null; source: string; status: string; party_size: number; answers: string; note: string | null; registered_at: string | null; first_synced_at: string }[]) {
    const answers = (parseList(g.answers) as { question?: unknown; answer?: unknown }[])
      .filter((a) => typeof a?.question === "string" && typeof a?.answer === "string" && a.answer)
      .map((a) => ({ question: clip(a.question as string, 300), answer: clip(a.answer as string, 1000) }))
      .slice(0, 30);
    timeline.push({ type: "rsvp", at: toIso(g.registered_at ?? g.first_synced_at), eventId: g.event_id, eventTitle: g.title, eventStartsAt: g.starts_at, source: g.source, status: g.status, partySize: g.party_size, answers, note: g.note ? clip(g.note, 1000) : null });
  }
  for (const k of checkIns.results as { id: string; event_id: string; title: string; method: string; party_size: number; registration_id: string | null; checked_in_at: string }[]) {
    timeline.push({ type: "check_in", at: toIso(k.checked_in_at), eventId: k.event_id, eventTitle: k.title, method: k.method, partySize: k.party_size, walkIn: !k.registration_id, by: checkedInBy.get(k.id) ?? null });
  }
  for (const s of submissions.results as { kind: string; label: string; payload: string; submitted_at: string }[]) {
    const answers: Record<string, string | string[]> = {};
    for (const [field, value] of Object.entries(parseObject(s.payload)).slice(0, 40)) {
      if (typeof value === "string" && value) answers[field] = clip(value, 1000);
      else if (Array.isArray(value)) answers[field] = value.filter((v): v is string => typeof v === "string").slice(0, 30);
    }
    timeline.push({ type: "submission", at: toIso(s.submitted_at), kind: s.kind, label: s.label, answers });
  }
  const listed = contacts.results as { email: string; email_normalized: string; source: string; unsubscribed: number; subscribed_at: string | null; created_at: string; resend_deleted_at: string | null }[];
  for (const c of listed) {
    timeline.push({ type: "email_list", at: toIso(c.subscribed_at ?? c.created_at), change: "joined", email: c.email, source: c.source });
    if (c.resend_deleted_at) timeline.push({ type: "email_list", at: toIso(c.resend_deleted_at), change: "removed", email: c.email, source: "resend" });
  }
  const noteRows = (notes.results as { id: string; body: string; actor_label: string; created_at: string }[]).map((note) => ({ id: note.id, at: note.created_at, body: note.body, by: note.actor_label }));
  for (const note of noteRows) timeline.push({ type: "note", at: note.at, id: note.id, body: note.body, by: note.by });
  for (const entry of audits) {
    // A note and an arrival are already on the timeline in their own right.
    if (entry.action === "person.note" || entry.action === "check_in.create") continue;
    timeline.push({ type: "change", at: entry.at, action: entry.action, by: entry.actor_label, via: entry.via, detail: parseObject(entry.detail) });
  }
  timeline.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));

  const tagList = (tags.results as { tag: string }[]).map((t) => t.tag);
  const person = summary({ ...row, name: corrected ?? row.name, name_key: "", tags: JSON.stringify(tagList), events_joined: n(joined) });
  const onList = new Map(listed.map((c) => [c.email_normalized, c.unsubscribed === 1 ? ("unsubscribed" as const) : c.resend_deleted_at ? ("removed" as const) : ("subscribed" as const)]));
  return {
    person: {
      ...person,
      addresses: person.emails.map((email) => ({ email, status: onList.get(email) ?? ("none" as const) })),
      correctedName: corrected !== null,
      partifulAccounts: n(identities),
      createdAt: live.created_at,
      mergedCount: n(merged),
    },
    notes: noteRows,
    timeline: timeline.slice(0, MAX_TIMELINE),
    timelineTruncated: timeline.length > MAX_TIMELINE,
    mergedFrom: live.id === id ? null : (id as string),
  };
}

const firstLast = (name: string) => {
  const at = name.indexOf(" ");
  return at === -1 ? { first: name, last: null } : { first: name.slice(0, at), last: name.slice(at + 1).trim() || null };
};

// Corrects a person's name. The corrected name wins over every source from then on,
// and goes to the email list (and so to Resend) for their addresses.
export async function renamePerson(db: Database, actor: Actor, id: unknown, rawName: unknown): Promise<Done<{ personId: string; name: string }>> {
  const name = cleanName(rawName);
  if (!name) return fail("invalid", "A name must be 1 to 200 characters.");
  const live = await livePerson(db, id);
  if (!live) return fail("not_found", "No person has that id.");
  const before = await db.prepare("SELECT coalesce((SELECT f.name FROM person_profiles f WHERE f.person_id = ?1), (SELECT c.name FROM contacts c WHERE c.person_id = ?1)) AS name").bind(live.id).first<{ name: string | null }>();
  const now = isoNow();
  const { first, last } = firstLast(name);
  await db.batch([
    db.prepare("INSERT INTO person_profiles (person_id, name, updated_at) VALUES (?, ?, ?) ON CONFLICT (person_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at").bind(live.id, name, now),
    // Moving `updated_at` is what sends the new name to Resend at the next push.
    db.prepare("UPDATE email_contacts SET first_name = ?2, last_name = ?3, updated_at = ?4 WHERE person_id = ?1 AND (first_name IS NOT ?2 OR last_name IS NOT ?3)").bind(live.id, first, last, now),
    audit(db, actor, { action: "person.rename", personId: live.id, detail: { from: before?.name ?? null, to: name } }, now),
  ]);
  await refreshIndex(db, [live.id]);
  return { ok: true, personId: live.id, name };
}

export async function addNote(db: Database, actor: Actor, id: unknown, rawBody: unknown): Promise<Done<{ personId: string; noteId: string }>> {
  const body = typeof rawBody === "string" ? rawBody.replace(/\u0000/g, "").trim() : "";
  if (!body || body.length > 4000) return fail("invalid", "A note must be 1 to 4,000 characters.");
  const live = await livePerson(db, id);
  if (!live) return fail("not_found", "No person has that id.");
  const now = isoNow();
  const noteId = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO person_notes (id, person_id, body, actor_kind, actor_id, actor_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(noteId, live.id, body, actor.kind, actor.id, actor.label.slice(0, 100), now),
    audit(db, actor, { action: "person.note", personId: live.id, detail: { noteId } }, now),
  ]);
  return { ok: true, personId: live.id, noteId };
}

export async function changeTag(db: Database, actor: Actor, id: unknown, rawTag: unknown, change: "add" | "remove"): Promise<Done<{ personId: string; tag: string; changed: boolean }>> {
  const tag = cleanTag(rawTag);
  if (!tag) return fail("invalid", "A tag is 1 to 40 letters, numbers or spaces.");
  const live = await livePerson(db, id);
  if (!live) return fail("not_found", "No person has that id.");
  const now = isoNow();
  const has = await db.prepare("SELECT 1 AS found FROM person_tags WHERE person_id = ? AND tag = ?").bind(live.id, tag).first<{ found: number }>();
  // Already as asked: nothing to do, and nothing to record.
  if (Boolean(has) === (change === "add")) return { ok: true, personId: live.id, tag, changed: false };
  await db.batch([
    change === "add"
      ? db.prepare("INSERT OR IGNORE INTO person_tags (person_id, tag, created_at) VALUES (?, ?, ?)").bind(live.id, tag, now)
      : db.prepare("DELETE FROM person_tags WHERE person_id = ? AND tag = ?").bind(live.id, tag),
    audit(db, actor, { action: change === "add" ? "person.tag_add" : "person.tag_remove", personId: live.id, detail: { tag } }, now),
  ]);
  await refreshIndex(db, [live.id]);
  return { ok: true, personId: live.id, tag, changed: true };
}

// Adds someone by hand: a name and an email. The address goes on the email list (and so
// to Resend at the next push), and the usual linking gives it its person. An address
// that already belongs to someone is that person: nothing about them is changed. An
// address that unsubscribed before it was deleted comes back unsubscribed
// (migrations/0009_deletes.sql), so adding it cannot undo that.
export async function addPerson(db: Database, actor: Actor, input: { name?: unknown; email?: unknown }): Promise<Done<{ personId: string; created: boolean }>> {
  const name = cleanName(input.name);
  const email = cleanEmail(input.email);
  if (!name) return fail("invalid", "A person needs a name of 1 to 200 characters.");
  if (!email) return fail("invalid", "That email does not look right.");
  const known = await personByEmail(db, email.normalized);
  if (known) return { ok: true, personId: known.id, created: false };

  const now = isoNow();
  const [first, ...rest] = name.split(" ");
  await db
    .prepare(
      `INSERT INTO email_contacts (email_normalized, email, first_name, last_name, unsubscribed, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?6) ON CONFLICT (email_normalized) DO NOTHING`,
    )
    .bind(email.normalized, email.email, first, rest.join(" ") || null, actor.via, now)
    .run();
  await linkPeople(db, { limit: 50 });
  const made = await personByEmail(db, email.normalized);
  if (!made) return fail("conflict", "The person could not be added. Try again.");
  await db.batch([audit(db, actor, { action: "person.add", personId: made.id, detail: {} }, now)]);
  await refreshIndex(db, [made.id]);
  return { ok: true, personId: made.id, created: true };
}

// Takes a person off the email list, for every address they have. It reaches Resend at
// the next push (within five minutes), which only ever sends `unsubscribed: true`, and
// no pull, push or import can set it back: there is no way to undo this from here.
export async function unsubscribePerson(db: Database, actor: Actor, id: unknown): Promise<Done<{ personId: string; addresses: number; alreadyUnsubscribed: boolean }>> {
  const live = await livePerson(db, id);
  if (!live) return fail("not_found", "No person has that id.");
  const now = isoNow();
  const [added, changed] = await db.batch([
    // An address of theirs that is not on the list yet goes on it as unsubscribed, so a
    // later sync cannot add it as subscribed.
    db
      .prepare(
        `INSERT INTO email_contacts (email_normalized, email, unsubscribed, source, person_id, created_at, updated_at)
         SELECT i.value, i.value, 1, 'portal', i.person_id, ?2, ?2 FROM person_identities i
         WHERE i.person_id = ?1 AND i.kind = 'email' AND NOT EXISTS (SELECT 1 FROM email_contacts c WHERE c.email_normalized = i.value)`,
      )
      .bind(live.id, now),
    db.prepare("UPDATE email_contacts SET unsubscribed = 1, updated_at = ?2 WHERE person_id = ?1 AND unsubscribed = 0").bind(live.id, now),
  ]);
  const addresses = added.meta.changes + changed.meta.changes;
  if (addresses === 0) {
    const any = await db.prepare("SELECT count(*) AS n FROM email_contacts WHERE person_id = ?").bind(live.id).first<{ n: number }>();
    if (!any?.n) return fail("conflict", "This person has no email address on record, so there is nothing to unsubscribe.");
    return { ok: true, personId: live.id, addresses: 0, alreadyUnsubscribed: true };
  }
  await db.batch([audit(db, actor, { action: "person.unsubscribe", personId: live.id, detail: { addresses } }, now)]);
  await refreshIndex(db, [live.id]);
  return { ok: true, personId: live.id, addresses, alreadyUnsubscribed: false };
}

// Deletes a person and everything held about them: their RSVPs, check-ins, website
// forms, email addresses, notes, tags and corrected name, and any record merged into
// theirs. The database is the record, so this is the one way to delete, and the rest
// follows from it (migrations/0009_deletes.sql):
//   each address is deleted in Resend at the next push, within about five minutes
//   an RSVP still on Partiful or Eventbrite is not read back in
//   an unsubscribe is remembered, so if the address ever returns it stays unsubscribed
// What is kept: a line in the audit trail saying who deleted a person and how much went
// with them, with no name or address in it. Earlier lines about the person stay as a
// record that something was done, without their detail or a link to anyone. If the
// person turns up again (a new form, an RSVP to another event, a
// check-in), they start afresh as a new record.
export async function deletePerson(db: Database, actor: Actor, id: unknown): Promise<Done<{ personId: string; addresses: number; registrations: number; checkIns: number; submissions: number }>> {
  const live = await livePerson(db, id);
  if (!live) return fail("not_found", "No person has that id.");
  // This record and every record merged into it.
  const WHO = "(SELECT ?1 UNION ALL SELECT id FROM people WHERE merged_into = ?1)";
  const EMAILS = `(SELECT value FROM person_identities WHERE kind = 'email' AND person_id IN ${WHO} UNION SELECT email_normalized FROM email_contacts WHERE person_id IN ${WHO})`;
  const held = await db
    .prepare(
      `SELECT (SELECT count(*) FROM email_contacts WHERE person_id IN ${WHO}) AS addresses, (SELECT count(*) FROM registrations WHERE person_id IN ${WHO}) AS registrations,
              (SELECT count(*) FROM check_ins WHERE person_id IN ${WHO}) AS check_ins, (SELECT count(*) FROM submissions WHERE person_id IN ${WHO}) AS submissions`,
    )
    .bind(live.id)
    .first<{ addresses: number; registrations: number; check_ins: number; submissions: number }>();
  const counts = { addresses: held?.addresses ?? 0, registrations: held?.registrations ?? 0, checkIns: held?.check_ins ?? 0, submissions: held?.submissions ?? 0 };
  const now = isoNow();
  const run = (sql: string) => db.prepare(sql).bind(live.id);
  await db.batch([
    // Staff screens for the events they were part of learn that something changed.
    db
      .prepare(
        `INSERT INTO event_activity (event_id, version, updated_at)
         SELECT event_id, 1, ?2 FROM (SELECT event_id FROM registrations WHERE person_id IN ${WHO} UNION SELECT event_id FROM check_ins WHERE person_id IN ${WHO}) WHERE true
         ON CONFLICT (event_id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`,
      )
      .bind(live.id, now),
    run(`DELETE FROM birthdays WHERE email_normalized IN ${EMAILS}`),
    run(`UPDATE audit_log SET detail = '{}', person_id = NULL WHERE person_id IN ${WHO} OR json_extract(detail, '$.checkInId') IN (SELECT id FROM check_ins WHERE person_id IN ${WHO})`),
    // Someone else's arrival that was recorded against one of their RSVPs stays, on its own.
    run(`UPDATE check_ins SET registration_id = NULL WHERE registration_id IN (SELECT id FROM registrations WHERE person_id IN ${WHO}) AND (person_id IS NULL OR person_id NOT IN ${WHO})`),
    run(`DELETE FROM check_ins WHERE person_id IN ${WHO}`),
    run(`DELETE FROM registrations WHERE person_id IN ${WHO}`),
    run(`DELETE FROM submissions WHERE person_id IN ${WHO}`),
    run(`DELETE FROM email_contacts WHERE person_id IN ${WHO}`),
    // The triggers time a removal by the database's clock. This puts it on ours.
    db.prepare(`UPDATE email_removals SET removed_at = ?2 WHERE email_normalized IN (SELECT value FROM person_identities WHERE kind = 'email' AND person_id IN ${WHO})`).bind(live.id, now),
    run(`DELETE FROM person_identities WHERE person_id IN ${WHO}`),
    run(`DELETE FROM person_notes WHERE person_id IN ${WHO}`),
    run(`DELETE FROM person_tags WHERE person_id IN ${WHO}`),
    run(`DELETE FROM person_profiles WHERE person_id IN ${WHO}`),
    run(`DELETE FROM person_index WHERE person_id IN ${WHO}`),
    run(`DELETE FROM person_terms WHERE person_id IN ${WHO}`),
    run("DELETE FROM people WHERE merged_into = ?1"),
    run("DELETE FROM people WHERE id = ?1"),
    audit(db, actor, { action: "person.delete", detail: { personId: live.id, ...counts } }, now),
  ]);
  return { ok: true, personId: live.id, ...counts };
}

// Makes two records one, the way the sync does when it finds two are the same human
// (worker/identity.ts): the older record carries on, the newer stays only as a pointer
// to it, and every identity, RSVP, arrival, form, email, note, tag and audit line moves
// across. Nothing is deleted.
export async function mergeTwo(db: Database, actor: Actor, a: unknown, b: unknown): Promise<Done<{ personId: string; mergedId: string }>> {
  const [one, two] = await Promise.all([livePerson(db, a), livePerson(db, b)]);
  if (!one || !two) return fail("not_found", "Both people must exist.");
  if (one.id === two.id) return fail("conflict", "Those are already the same record.");
  const [keep, from] = [one, two].sort((x, y) => (x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : x.id < y.id ? -1 : 1));
  const names = await db.prepare("SELECT (SELECT c.name FROM contacts c WHERE c.person_id = ?1) AS kept, (SELECT c.name FROM contacts c WHERE c.person_id = ?2) AS merged").bind(keep.id, from.id).first<{ kept: string | null; merged: string | null }>();
  const now = isoNow();
  const move = (table: string) => db.prepare(`UPDATE ${table} SET person_id = ?1 WHERE person_id = ?2`).bind(keep.id, from.id);
  await db.batch([
    db.prepare("UPDATE people SET merged_into = ?1, merged_at = ?3, updated_at = ?3 WHERE id = ?2 AND merged_into IS NULL").bind(keep.id, from.id, now),
    // Earlier merges into the one now being merged follow it to its new home.
    db.prepare("UPDATE people SET merged_into = ?1 WHERE merged_into = ?2").bind(keep.id, from.id),
    db.prepare("UPDATE people SET updated_at = ?2 WHERE id = ?1").bind(keep.id, now),
    move("person_identities"),
    move("registrations"),
    move("submissions"),
    move("email_contacts"),
    move("check_ins"),
    ...followMerges(db),
    audit(db, actor, { action: "person.merge", personId: keep.id, detail: { mergedId: from.id, mergedName: names?.merged ?? null, keptName: names?.kept ?? null } }, now),
  ]);
  await refreshIndex(db, [keep.id, from.id]);
  return { ok: true, personId: keep.id, mergedId: from.id };
}

// Events ---------------------------------------------------------------------------

export type EventDetail = {
  id: string;
  title: string;
  startsAt: string | null;
  venue: string | null;
  // Where its guest list comes from. Empty for an event made by hand.
  platforms: string[];
  // People, each counted once: said going, maybe, interested or waitlist; said going;
  // checked in. `peopleIn` counts plus-ones too.
  rsvps: number;
  going: number;
  attended: number;
  peopleIn: number;
  checkIn: CheckInWindow;
  upcoming: boolean;
};

type EventFull = { id: string; title: string; starts_at: string | null; venue: string | null; check_in: string | null; partiful_event_id: string | null; eventbrite_event_id: string | null };
type EventCounts = EventFull & { rsvps: number; going: number; attended: number; people_in: number };

// An event counts as upcoming until twelve hours after it starts.
const isUpcoming = (startsAt: string | null, now: number) => {
  const start = startsAt ? Date.parse(startsAt) : NaN;
  return Number.isNaN(start) || now <= start + 12 * 60 * 60_000;
};

const COUNTS = `
  SELECT e.id, e.title, e.starts_at, e.venue, e.check_in, e.partiful_event_id, e.eventbrite_event_id,
    (SELECT count(DISTINCT coalesce(g.person_id, g.id)) FROM registrations g WHERE g.event_id = e.id AND g.status IN (${RSVP_YES.map((s) => `'${s}'`).join(", ")})) AS rsvps,
    (SELECT count(DISTINCT coalesce(g.person_id, g.id)) FROM registrations g WHERE g.event_id = e.id AND g.status = 'going') AS going,
    (SELECT count(*) FROM check_ins k WHERE k.event_id = e.id) AS attended,
    (SELECT coalesce(sum(k.party_size), 0) FROM check_ins k WHERE k.event_id = e.id) AS people_in
  FROM events e`;

const describe = (e: EventCounts, now: number): EventDetail => ({
  id: e.id,
  title: e.title,
  startsAt: e.starts_at,
  venue: e.venue,
  platforms: [e.partiful_event_id ? "partiful" : null, e.eventbrite_event_id ? "eventbrite" : null].filter((p): p is string => Boolean(p)),
  rsvps: e.rsvps,
  going: e.going,
  attended: e.attended,
  peopleIn: e.people_in,
  checkIn: checkInWindow(e.starts_at, e.check_in, now),
  upcoming: isUpcoming(e.starts_at, now),
});

// Events with their counts: what is coming first (soonest at the top), then what has
// been (most recent first). At most the newest 300 events are considered, and counts
// are worked out only for the page asked for.
export async function listEventsDetailed(db: Database, options: { when?: string; limit?: number; offset?: number } = {}): Promise<{ events: EventDetail[]; total: number; nextOffset: number | null }> {
  const now = clock.now();
  const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50) || 50));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0) || 0);
  const all = (await db.prepare("SELECT id, starts_at FROM events ORDER BY starts_at DESC LIMIT 300").bind().all<{ id: string; starts_at: string | null }>()).results;
  const time = (e: { starts_at: string | null }) => (e.starts_at ? Date.parse(e.starts_at) : NaN) || 0;
  const coming = all.filter((e) => isUpcoming(e.starts_at, now)).sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id));
  const been = all.filter((e) => !isUpcoming(e.starts_at, now)).sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id));
  const ordered = options.when === "upcoming" ? coming : options.when === "past" ? been : [...coming, ...been];
  const ids = ordered.slice(offset, offset + limit).map((e) => e.id);
  if (ids.length === 0) return { events: [], total: ordered.length, nextOffset: null };
  const counted = (await db.prepare(`${COUNTS} WHERE e.id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).all<EventCounts>()).results;
  const byId = new Map(counted.map((e) => [e.id, e]));
  return {
    events: ids.map((id) => byId.get(id)).filter((e): e is EventCounts => Boolean(e)).map((e) => describe(e, now)),
    total: ordered.length,
    nextOffset: offset + limit < ordered.length ? offset + limit : null,
  };
}

export async function getEventDetail(db: Database, id: unknown): Promise<EventDetail | null> {
  if (typeof id !== "string" || !EVENT_ID.test(id)) return null;
  const row = await db.prepare(`${COUNTS} WHERE e.id = ?`).bind(id).first<EventCounts>();
  return row ? describe(row, clock.now()) : null;
}

// Makes an event that is not on Partiful or Eventbrite. Its id is readable and unique:
// the title and the day, as for an event the sync makes ("pizza-night-2027-01-15").
// The sync never changes an event made by hand.
export async function createEvent(db: Database, actor: Actor, input: { title?: unknown; startsAt?: unknown; venue?: unknown }): Promise<Done<{ event: EventDetail }>> {
  const title = cleanName(input.title);
  const startsAt = parseEventStart(input.startsAt);
  const venue = input.venue === undefined || input.venue === null || input.venue === "" ? null : cleanName(input.venue);
  if (!title) return fail("invalid", "An event needs a title of 1 to 200 characters.");
  if (!startsAt) return fail("invalid", "An event needs a start: a date and time in Philadelphia, such as 2027-01-15T18:30, or a full ISO time.");
  if (input.venue && !venue) return fail("invalid", "The venue must be 200 characters or fewer.");

  const base = `${slugify(title)}-${localDate(startsAt)}`;
  const now = isoNow();
  for (let n = 1; n <= 20; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    // An id that is taken belongs to another event: try the next one.
    const made = await db.prepare("INSERT INTO events (id, title, starts_at, venue, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING").bind(id, title, startsAt, venue, now).run();
    if (made.meta.changes === 0) continue;
    await db.batch([audit(db, actor, { action: "event.create", eventId: id, detail: { title, startsAt, venue } }, now)]);
    const event = await getEventDetail(db, id);
    if (event) return { ok: true, event };
  }
  return fail("conflict", "There are already too many events with that title on that day.");
}

// Changes the title, start or venue of an event made by hand. An event that came from
// Partiful or Eventbrite is changed there: the sync would only put it back. The id
// stays as it was, so its check-in link and printed sign keep working.
export async function updateEvent(db: Database, actor: Actor, eventId: unknown, input: { title?: unknown; startsAt?: unknown; venue?: unknown }): Promise<Done<{ event: EventDetail; changed: string[] }>> {
  const row =
    typeof eventId === "string" && EVENT_ID.test(eventId)
      ? await db.prepare("SELECT id, title, starts_at, venue, partiful_event_id, eventbrite_event_id FROM events WHERE id = ?").bind(eventId).first<{ id: string; title: string; starts_at: string | null; venue: string | null; partiful_event_id: string | null; eventbrite_event_id: string | null }>()
      : null;
  if (!row) return fail("not_found", "No event has that id.");
  const platform = row.partiful_event_id ? "Partiful" : row.eventbrite_event_id ? "Eventbrite" : null;
  if (platform) return fail("conflict", `This event comes from ${platform}, and the sync keeps its title, time and venue the same as there. Change it on ${platform} and it follows at the next sync.`);

  const title = input.title === undefined ? row.title : cleanName(input.title);
  const startsAt = input.startsAt === undefined ? row.starts_at : parseEventStart(input.startsAt);
  const venue = input.venue === undefined ? row.venue : input.venue === null || input.venue === "" ? null : cleanName(input.venue);
  if (!title) return fail("invalid", "The title must be 1 to 200 characters.");
  if (input.startsAt !== undefined && !startsAt) return fail("invalid", "The start must be a date and time in Philadelphia, such as 2027-01-15T18:30, or a full ISO time.");
  if (input.venue && !venue) return fail("invalid", "The venue must be 200 characters or fewer.");
  const changed = [title !== row.title ? "title" : null, startsAt !== row.starts_at ? "starts_at" : null, venue !== row.venue ? "venue" : null].filter((field): field is string => Boolean(field));
  if (changed.length === 0) return fail("invalid", "Nothing would change. Give a new title, starts_at or venue.");

  const now = isoNow();
  await db.batch([
    db.prepare("UPDATE events SET title = ?, starts_at = ?, venue = ? WHERE id = ?").bind(title, startsAt, venue, row.id),
    audit(db, actor, { action: "event.update", eventId: row.id, detail: { changed } }, now),
    touchEvent(db, row.id),
  ]);
  const event = await getEventDetail(db, row.id);
  return event ? { ok: true, event, changed } : fail("not_found", "No event has that id.");
}

// Opens or closes public check-in for an event by hand, or hands it back to the
// schedule ('auto').
export async function setCheckIn(db: Database, actor: Actor, eventId: unknown, mode: unknown): Promise<Done<{ event: EventDetail }>> {
  if (!isCheckInMode(mode)) return fail("invalid", "The mode must be auto, open or closed.");
  const before = await getEventDetail(db, eventId);
  if (!before) return fail("not_found", "No event has that id.");
  const now = isoNow();
  await db.batch([
    db.prepare("UPDATE events SET check_in = ? WHERE id = ?").bind(mode === "auto" ? null : mode, before.id),
    audit(db, actor, { action: "event.check_in", eventId: before.id, detail: { from: before.checkIn.mode, to: mode satisfies CheckInMode } }, now),
  ]);
  const event = await getEventDetail(db, before.id);
  return event ? { ok: true, event } : fail("not_found", "No event has that id.");
}

// Guests and arrivals --------------------------------------------------------------

export type Guest = {
  // The registration that speaks for this guest, or the check-in for a walk-in.
  id: string;
  personId: string | null;
  name: string;
  email: string | null;
  status: string;
  partySize: number;
  sources: string[];
  checkIn: { id: string; at: string; method: string } | null;
};

const CHECK_INS = "SELECT id, registration_id, name, email, email_normalized, party_size, method, checked_in_at, person_id FROM check_ins WHERE event_id = ? ORDER BY checked_in_at, id";

// An event's guests, one row per person, with walk-ins after them. Reads the event's
// own rows only, which is what the door view does.
export async function eventGuests(db: Database, eventId: string): Promise<Guest[]> {
  const [registrations, checkIns] = await Promise.all([eventRegistrations(db, eventId), db.prepare(CHECK_INS).bind(eventId).all<CheckInRow>()]);
  const taken = new Set<string>();
  const guests: Guest[] = mergePeople(registrations)
    .map((person) => {
      const checkIn = checkIns.results.find((c) => (c.registration_id && person.registrationIds.includes(c.registration_id)) || (c.email_normalized && c.email_normalized === person.emailNormalized));
      if (checkIn) taken.add(checkIn.id);
      return { id: person.id, personId: person.personIds[0] ?? null, name: person.name, email: person.email, status: person.status, partySize: person.partySize, sources: person.sources, checkIn: checkIn ? { id: checkIn.id, at: checkIn.checked_in_at, method: checkIn.method } : null };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.id < b.id ? -1 : 1));
  const walkIns: Guest[] = checkIns.results
    .filter((c) => !taken.has(c.id))
    .map((c) => ({ id: c.id, personId: c.person_id ?? null, name: c.name, email: c.email, status: "walk_in", partySize: c.party_size, sources: [], checkIn: { id: c.id, at: c.checked_in_at, method: c.method } }));
  return [...guests, ...walkIns];
}

export type Arrived = { created: boolean; checkInId: string; name: string; personId: string | null; eventId: string };

// Records an arrival's person and its line in the audit trail, once the arrival is
// safely stored. Used by the door view as well, where it runs after the reply.
export async function afterCheckIn(db: Database, actor: Actor, eventId: string, checkInId: string, name: string, walkIn: boolean): Promise<string | null> {
  await linkPeople(db, { only: { table: "check_ins", id: checkInId } });
  const row = await db.prepare("SELECT person_id FROM check_ins WHERE id = ?").bind(checkInId).first<{ person_id: string | null }>();
  const personId = row?.person_id ?? null;
  await db.batch([audit(db, actor, { action: "check_in.create", personId, eventId, detail: { checkInId, name, walkIn } })]);
  if (personId) await refreshIndex(db, [personId]);
  return personId;
}

export async function afterUndo(db: Database, actor: Actor, eventId: string, removed: { id: string; name: string; person_id: string | null }): Promise<void> {
  await db.batch([audit(db, actor, { action: "check_in.undo", personId: removed.person_id, eventId, detail: { checkInId: removed.id, name: removed.name } })]);
  if (removed.person_id) await refreshIndex(db, [removed.person_id]);
}

// Checks in someone who is on the event's guest list: by their registration, their
// person record or their email. Safe to repeat: a guest is checked in once.
export async function checkInGuest(db: Database, actor: Actor, eventId: unknown, who: { registrationId?: unknown; personId?: unknown; email?: unknown }): Promise<Done<Arrived>> {
  const event = await getEventDetail(db, eventId);
  if (!event) return fail("not_found", "No event has that id.");
  const rows = await eventRegistrations(db, event.id);
  const people = mergePeople(rows);
  const email = cleanEmail(who.email)?.normalized;
  const personId = typeof who.personId === "string" ? ((await livePerson(db, who.personId))?.id ?? who.personId) : null;
  const matches = people.filter((p) => (typeof who.registrationId === "string" && p.registrationIds.includes(who.registrationId)) || (personId && p.personIds.includes(personId)) || (email && p.emailNormalized === email));
  if (matches.length === 0) return fail("not_found", "That person is not on this event's guest list. Use add_walk_in for someone who came without an RSVP.");
  // One person can be on the list twice, under two emails (two records that were
  // merged). They are checked in once: under the RSVP that is most likely to show up,
  // or the one already checked in if there is one.
  if (matches.length > 1) {
    const already = (await db.prepare("SELECT registration_id FROM check_ins WHERE event_id = ? AND registration_id IS NOT NULL").bind(event.id).all<{ registration_id: string }>()).results.map((row) => row.registration_id);
    matches.sort((x, y) => Number(y.registrationIds.some((id) => already.includes(id))) - Number(x.registrationIds.some((id) => already.includes(id))) || statusRank(x.status) - statusRank(y.status) || (x.id < y.id ? -1 : 1));
  }
  const outcome = await recordCheckIn(db, arrivalFor(matches[0], crypto.randomUUID(), event.id, "staff"));
  if (!outcome) return fail("conflict", "The check-in could not be recorded. Try again.");
  const linked = outcome.created ? await afterCheckIn(db, actor, event.id, outcome.checkIn.id, matches[0].name, false) : (matches[0].personIds[0] ?? null);
  return { ok: true, created: outcome.created, checkInId: outcome.checkIn.id, name: matches[0].name, personId: linked, eventId: event.id };
}

// Checks in someone who is not on the list. If the email they give is on the list
// after all, their RSVP is checked in instead.
export async function addWalkIn(db: Database, actor: Actor, eventId: unknown, input: { name?: unknown; email?: unknown; partySize?: unknown }): Promise<Done<Arrived & { walkIn: boolean }>> {
  const event = await getEventDetail(db, eventId);
  if (!event) return fail("not_found", "No event has that id.");
  const name = cleanName(input.name);
  const given = input.email === undefined || input.email === null || input.email === "";
  const email = given ? null : cleanEmail(input.email);
  const partySize = input.partySize === undefined || input.partySize === null ? 1 : input.partySize;
  if (!name) return fail("invalid", "A walk-in needs a name.");
  if (!given && !email) return fail("invalid", "That email does not look right.");
  if (typeof partySize !== "number" || !Number.isInteger(partySize) || partySize < 1 || partySize > 20) return fail("invalid", "The party size must be a whole number from 1 to 20.");

  const listed = email ? mergePeople(await eventRegistrations(db, event.id, email.normalized))[0] : undefined;
  const outcome = await recordCheckIn(
    db,
    listed
      ? arrivalFor(listed, crypto.randomUUID(), event.id, "staff")
      : { id: crypto.randomUUID(), eventId: event.id, registrationId: null, name, email: email?.email ?? null, emailNormalized: email?.normalized ?? null, partySize, method: "staff" },
  );
  if (!outcome) return fail("conflict", "The check-in could not be recorded. Try again.");
  const shown = listed?.name ?? outcome.checkIn.name;
  const linked = outcome.created ? await afterCheckIn(db, actor, event.id, outcome.checkIn.id, shown, !listed) : null;
  return { ok: true, created: outcome.created, checkInId: outcome.checkIn.id, name: shown, personId: linked, eventId: event.id, walkIn: !listed };
}

export async function undoCheckIn(db: Database, actor: Actor, eventId: unknown, checkInId: unknown): Promise<Done<{ removed: boolean; eventId: string }>> {
  const event = await getEventDetail(db, eventId);
  if (!event) return fail("not_found", "No event has that id.");
  if (typeof checkInId !== "string" || !UUID.test(checkInId)) return fail("invalid", "A check-in id is a UUID, as returned by check_in_guest, add_walk_in or get_event.");
  const before = await db.prepare("SELECT id, name, person_id FROM check_ins WHERE id = ? AND event_id = ?").bind(checkInId, event.id).first<{ id: string; name: string; person_id: string | null }>();
  // Already gone is fine: the guest ends up not checked in either way.
  if (!before) return { ok: true, removed: false, eventId: event.id };
  const [removed] = await db.batch([db.prepare("DELETE FROM check_ins WHERE id = ? AND event_id = ?").bind(checkInId, event.id), touchEvent(db, event.id)]);
  if (removed.meta.changes > 0) await afterUndo(db, actor, event.id, before);
  return { ok: true, removed: removed.meta.changes > 0, eventId: event.id };
}

// Website forms, the audit trail and totals ----------------------------------------

export type SubmissionSummary = { id: string; kind: string; label: string; name: string; email: string; personId: string | null; submittedAt: string; answers: Record<string, string | string[]> };

// Recent website form submissions, newest first.
// `interest` narrows the list to entries with that pick under "Interested in" (a partner
// inquiry's `type`), such as "Hiring or sourcing talent".
export async function listSubmissions(db: Database, options: { kind?: string; interest?: string; limit?: number; cursor?: string } = {}): Promise<{ submissions: SubmissionSummary[]; next: string | null; after: string[] }> {
  const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 20) || 20));
  const kind = options.kind && /^[a-z_]{1,40}$/.test(options.kind) ? options.kind : null;
  const interest = options.interest && options.interest.length <= 120 ? options.interest : null;
  const at = decodeCursor(options.cursor);
  const from = Array.isArray(at) && typeof at[0] === "string" && typeof at[1] === "string" ? { at: at[0], id: at[1] } : null;
  const { results } = await db
    .prepare(
      `SELECT s.id, s.kind, k.label, s.name, s.email, s.person_id, s.payload, s.submitted_at FROM submissions s JOIN submission_kinds k ON k.kind = s.kind
       WHERE (?1 IS NULL OR s.kind = ?1) AND (?2 IS NULL OR (s.submitted_at, s.id) < (?2, ?3))
         AND (?5 IS NULL OR EXISTS (SELECT 1 FROM json_each(s.payload, '$.type') j WHERE j.value = ?5 OR substr(j.value, 1, length(?5) + 2) = ?5 || ': '))
       ORDER BY s.submitted_at DESC, s.id DESC LIMIT ?4`,
    )
    .bind(kind, from?.at ?? null, from?.id ?? null, limit + 1, interest)
    .all<{ id: string; kind: string; label: string; name: string; email: string; person_id: string | null; payload: string; submitted_at: string }>();
  const rows = results.slice(0, limit);
  return {
    submissions: rows.map((s) => {
      const answers: Record<string, string | string[]> = {};
      for (const [field, value] of Object.entries(parseObject(s.payload)).slice(0, 40)) {
        if (typeof value === "string" && value) answers[field] = clip(value, 400);
        else if (Array.isArray(value)) answers[field] = value.filter((v): v is string => typeof v === "string").slice(0, 20);
      }
      return { id: s.id, kind: s.kind, label: s.label, name: s.name, email: s.email, personId: s.person_id, submittedAt: s.submitted_at, answers };
    }),
    next: results.length > limit ? encodeCursor([rows[rows.length - 1].submitted_at, rows[rows.length - 1].id]) : null,
    after: rows.map((row) => encodeCursor([row.submitted_at, row.id])),
  };
}

export type AuditEntry = { id: string; at: string; by: string; actorKind: string; via: string; action: string; personId: string | null; personName: string | null; eventId: string | null; detail: Record<string, unknown> };

// The audit trail, newest first.
export async function listAudit(db: Database, options: { limit?: number; cursor?: string } = {}): Promise<{ entries: AuditEntry[]; next: string | null }> {
  const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50) || 50));
  const at = decodeCursor(options.cursor);
  const from = Array.isArray(at) && typeof at[0] === "string" && typeof at[1] === "string" ? { at: at[0], id: at[1] } : null;
  const { results } = await db
    .prepare(
      `SELECT a.id, a.at, a.actor_label, a.actor_kind, a.via, a.action, a.person_id, a.event_id, a.detail,
         (SELECT i.name FROM person_index i WHERE i.person_id = a.person_id) AS person_name
       FROM audit_log a WHERE (?1 IS NULL OR (a.at, a.id) < (?1, ?2)) ORDER BY a.at DESC, a.id DESC LIMIT ?3`,
    )
    .bind(from?.at ?? null, from?.id ?? null, limit + 1)
    .all<{ id: string; at: string; actor_label: string; actor_kind: string; via: string; action: string; person_id: string | null; event_id: string | null; detail: string; person_name: string | null }>();
  const rows = results.slice(0, limit);
  return {
    entries: rows.map((a) => ({ id: a.id, at: a.at, by: a.actor_label, actorKind: a.actor_kind, via: a.via, action: a.action, personId: a.person_id, personName: a.person_name, eventId: a.event_id, detail: parseObject(a.detail) })),
    next: results.length > limit ? encodeCursor([rows[rows.length - 1].at, rows[rows.length - 1].id]) : null,
  };
}

const STATS_TTL_MS = 30 * 60_000;

// Totals across the whole community. Counting means reading every row, so the answer
// is kept for half an hour and `asOf` says when it was worked out.
export async function stats(db: Database): Promise<Record<string, unknown>> {
  const now = clock.now();
  const cached = await db.prepare("SELECT value, computed_at FROM crm_cache WHERE key = 'stats'").bind().first<{ value: string; computed_at: string }>();
  if (cached && now - Date.parse(cached.computed_at) < STATS_TTL_MS) return { ...parseObject(cached.value), asOf: cached.computed_at };

  const [totals, statuses, forms] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT (SELECT count(*) FROM person_index) AS people,
           (SELECT count(*) FROM person_index WHERE events_attended >= 1) AS people_attended,
           (SELECT count(*) FROM person_index WHERE events_joined >= 2) AS people_returning,
           (SELECT count(*) FROM events) AS events,
           (SELECT count(*) FROM registrations) AS registrations,
           (SELECT count(*) FROM check_ins) AS check_ins,
           (SELECT count(*) FROM submissions) AS submissions,
           (SELECT count(*) FROM email_contacts) AS email_addresses`,
      )
      .bind(),
    db.prepare("SELECT email_status AS status, count(*) AS people FROM person_index GROUP BY email_status").bind(),
    db.prepare("SELECT kind, count(*) AS submissions FROM submissions GROUP BY kind").bind(),
  ]);
  const value = {
    ...(totals.results[0] ?? {}),
    emailList: Object.fromEntries((statuses.results as { status: string; people: number }[]).map((row) => [row.status, row.people])),
    submissionsByForm: Object.fromEntries((forms.results as { kind: string; submissions: number }[]).map((row) => [row.kind, row.submissions])),
  };
  const computedAt = new Date(now).toISOString();
  await db.prepare("INSERT INTO crm_cache (key, value, computed_at) VALUES ('stats', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, computed_at = excluded.computed_at").bind(JSON.stringify(value), computedAt).run();
  return { ...value, asOf: computedAt };
}

