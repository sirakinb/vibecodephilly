// The People list's index (tables `person_index` and `person_terms`, migration 0008).
//
// The `contacts` view works out one person's summary from every row linked to them,
// which is right for one person and far too much for a list of thousands. So the
// summary is copied into `person_index`, one row per person, and the list reads that
// through its indexes.
//
// Keeping it current, without reading whole tables:
//   at once     after any change made in the portal or over MCP (`refreshIndex`)
//   in minutes  the `people` run of the scheduled sync asks each table for rows that
//               moved since it last looked, by an indexed timestamp (`sweepIndex`)
//   weekly      every person is gone over again, a hundred a run, which mends anything
//               the two above could miss
import { isoNow, type Database, type Statement } from "./http";

// People refreshed per call. A run of the sync does two calls at most.
export const INDEX_CHUNK = 100;
const OVERLAP_MS = 15 * 60_000;
const REBUILD_EVERY_MS = 7 * 24 * 60 * 60_000;
const MAX_TERMS = 40;

// Lower case, with accents folded away, so "Soirée" is found by "soiree".
export const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

// What a person is found by: each word of their name, and each email with its parts.
export function termsFor(name: string | null, emails: string[]): string[] {
  const terms = new Set<string>();
  const add = (term: string) => {
    if (term.length >= 1 && term.length <= 100 && terms.size < MAX_TERMS) terms.add(term);
  };
  for (const word of fold(name ?? "").split(/\s+/)) {
    add(word);
    // "o'brien" is also found by "brien", and "smith-jones" by "jones".
    for (const piece of word.split(/[^\p{L}\p{N}]+/u)) if (piece.length >= 2) add(piece);
  }
  for (const raw of emails) {
    const email = fold(raw.trim());
    const at = email.lastIndexOf("@");
    if (at < 1) continue;
    add(email);
    const [local, domain] = [email.slice(0, at), email.slice(at + 1)];
    add(local);
    add(domain);
    for (const piece of local.split(/[^\p{L}\p{N}]+/u)) if (piece.length >= 2) add(piece);
  }
  return [...terms];
}

// The words of a search, each to be matched against the start of a term. A word of one
// character is left out: it would match a large share of everyone.
export function searchWords(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter((word) => word.length >= 2 && word.length <= 100))].slice(0, 4);
}

type ContactRow = {
  person_id: string;
  name: string | null;
  email: string | null;
  emails: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  events_rsvped: number;
  events_going: number;
  events_attended: number;
  submission_count: number;
  submission_kinds: string | null;
  email_status: string;
};

const IDS = "(SELECT value FROM json_each(?1))";

const list = (json: string | null): string[] => {
  try {
    const value: unknown = json ? JSON.parse(json) : [];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
};

// Brings the index up to date for these people, in two round trips: one to read what
// is known about them, one to write it. A person who has been merged into another or
// removed loses their row. Returns how many rows were written.
export async function refreshIndex(db: Database, ids: string[]): Promise<number> {
  const wanted = [...new Set(ids.filter(Boolean))].slice(0, INDEX_CHUNK * 2);
  if (wanted.length === 0) return 0;
  const param = JSON.stringify(wanted);
  const [contacts, profiles, tags, joined] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT * FROM contacts WHERE person_id IN ${IDS}`).bind(param),
    db.prepare(`SELECT person_id, name FROM person_profiles WHERE person_id IN ${IDS} AND name IS NOT NULL`).bind(param),
    db.prepare(`SELECT person_id, tag FROM person_tags WHERE person_id IN ${IDS} ORDER BY tag`).bind(param),
    db
      .prepare(
        `SELECT j.value AS person_id, (SELECT count(*) FROM (
           SELECT k.event_id FROM check_ins k WHERE k.person_id = j.value
           UNION SELECT g.event_id FROM registrations g WHERE g.person_id = j.value AND g.status = 'going')) AS joined
         FROM json_each(?1) j`,
      )
      .bind(param),
  ]);

  const corrected = new Map((profiles.results as { person_id: string; name: string }[]).map((row) => [row.person_id, row.name]));
  const tagged = new Map<string, string[]>();
  for (const row of tags.results as { person_id: string; tag: string }[]) tagged.set(row.person_id, [...(tagged.get(row.person_id) ?? []), row.tag]);
  const joins = new Map((joined.results as { person_id: string; joined: number }[]).map((row) => [row.person_id, row.joined]));

  const now = isoNow();
  const rows: Record<string, unknown>[] = [];
  const terms: { term: string; person: string }[] = [];
  for (const contact of contacts.results as ContactRow[]) {
    const emails = list(contact.emails);
    const name = corrected.get(contact.person_id) ?? contact.name;
    rows.push({
      id: contact.person_id,
      name,
      key: fold(name ?? contact.email ?? "").slice(0, 200) || "~",
      email: contact.email,
      emails: JSON.stringify(emails),
      first: contact.first_seen_at ?? "",
      last: contact.last_seen_at ?? "",
      rsvped: contact.events_rsvped,
      going: contact.events_going,
      attended: contact.events_attended,
      joined: joins.get(contact.person_id) ?? 0,
      forms: contact.submission_count,
      kinds: contact.submission_kinds,
      status: contact.email_status,
      tags: JSON.stringify(tagged.get(contact.person_id) ?? []),
    });
    for (const term of termsFor(name, emails)) terms.push({ term, person: contact.person_id });
  }

  const statements: Statement[] = [
    // Anyone asked about who is no longer a person of their own.
    db.prepare(`DELETE FROM person_index WHERE person_id IN ${IDS} AND person_id NOT IN (SELECT value FROM json_each(?2))`).bind(param, JSON.stringify(rows.map((row) => row.id))),
    db.prepare(`DELETE FROM person_terms WHERE person_id IN ${IDS}`).bind(param),
  ];
  if (rows.length) {
    statements.push(
      db
        .prepare(
          `INSERT INTO person_index (person_id, name, name_key, email, emails, first_seen_at, last_seen_at, events_rsvped, events_going, events_attended, events_joined,
             submission_count, submission_kinds, email_status, tags, refreshed_at)
           SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.key'), json_extract(value, '$.email'), json_extract(value, '$.emails'),
             json_extract(value, '$.first'), json_extract(value, '$.last'), json_extract(value, '$.rsvped'), json_extract(value, '$.going'), json_extract(value, '$.attended'),
             json_extract(value, '$.joined'), json_extract(value, '$.forms'), json_extract(value, '$.kinds'), json_extract(value, '$.status'), json_extract(value, '$.tags'), ?2
           FROM json_each(?1) WHERE true
           ON CONFLICT (person_id) DO UPDATE SET
             name = excluded.name, name_key = excluded.name_key, email = excluded.email, emails = excluded.emails, first_seen_at = excluded.first_seen_at,
             last_seen_at = excluded.last_seen_at, events_rsvped = excluded.events_rsvped, events_going = excluded.events_going, events_attended = excluded.events_attended,
             events_joined = excluded.events_joined, submission_count = excluded.submission_count, submission_kinds = excluded.submission_kinds,
             email_status = excluded.email_status, tags = excluded.tags, refreshed_at = excluded.refreshed_at`,
        )
        .bind(JSON.stringify(rows), now),
    );
  }
  if (terms.length) {
    statements.push(
      db.prepare("INSERT OR IGNORE INTO person_terms (term, person_id) SELECT json_extract(value, '$.term'), json_extract(value, '$.person') FROM json_each(?1)").bind(JSON.stringify(terms)),
    );
  }
  await db.batch(statements);
  return rows.length;
}

// People whose rows moved after `?1` and whose index row is older than the move (or
// missing). Every branch reads a range of an index on its table's timestamp, so a quiet
// five minutes costs a handful of rows however large the tables are. Two statements,
// not one, because D1 allows no more than five SELECTs in a compound statement.
const stale = (table: string, alias: string, at: string, person = `${alias}.person_id`, extra = `${person} IS NOT NULL`) => `
  SELECT ${person} AS person_id, 0 AS merged FROM ${table} ${alias} LEFT JOIN person_index i ON i.person_id = ${person}
  WHERE ${alias}.${at} > ?1 AND ${extra} AND (i.person_id IS NULL OR i.refreshed_at < ${alias}.${at})`;
const MOVED_ROWS = `SELECT person_id, merged FROM (${[stale("registrations", "g", "last_synced_at"), stale("check_ins", "k", "checked_in_at"), stale("submissions", "s", "last_submitted_at"), stale("email_contacts", "c", "updated_at")].join(" UNION ALL ")}) LIMIT ?2`;
// A person merged into another shows up as the one who carries on, and, for as long as
// they still have an index row to remove, as the one who does not.
const MOVED_PEOPLE = `SELECT person_id, merged FROM (${[
  stale("people", "p", "updated_at", "p.id", "p.merged_into IS NULL"),
  stale("people", "p", "updated_at", "p.merged_into", "p.merged_into IS NOT NULL").replace("0 AS merged", "1 AS merged"),
  "SELECT p.id AS person_id, 1 AS merged FROM people p JOIN person_index i ON i.person_id = p.id WHERE p.updated_at > ?1 AND p.merged_into IS NOT NULL",
].join(" UNION ALL ")}) LIMIT ?2`;

// Staff's notes, tags, corrected names and the audit trail follow a person who has
// been merged into another. The sync merges people on its own (worker/identity.ts) and
// knows nothing of these tables, so this catches them up. A tag both records had is
// kept once.
export function followMerges(db: Database): Statement[] {
  const gone = "(SELECT id FROM people WHERE merged_into IS NOT NULL)";
  const home = (table: string) => `(SELECT p.merged_into FROM people p WHERE p.id = ${table}.person_id)`;
  return [
    db.prepare(`UPDATE person_notes SET person_id = ${home("person_notes")} WHERE person_id IN ${gone}`).bind(),
    db.prepare(`UPDATE audit_log SET person_id = ${home("audit_log")} WHERE person_id IN ${gone}`).bind(),
    db.prepare(`INSERT OR IGNORE INTO person_tags (person_id, tag, created_at) SELECT p.merged_into, t.tag, t.created_at FROM person_tags t JOIN people p ON p.id = t.person_id WHERE p.merged_into IS NOT NULL`).bind(),
    db.prepare(`DELETE FROM person_tags WHERE person_id IN ${gone}`).bind(),
    // The record that carries on keeps its own corrected name if it has one.
    db
      .prepare(
        `INSERT INTO person_profiles (person_id, name, updated_at)
         SELECT p.merged_into, f.name, f.updated_at FROM person_profiles f JOIN people p ON p.id = f.person_id WHERE p.merged_into IS NOT NULL AND f.name IS NOT NULL
         ON CONFLICT (person_id) DO UPDATE SET name = coalesce(person_profiles.name, excluded.name)`,
      )
      .bind(),
    db.prepare(`DELETE FROM person_profiles WHERE person_id IN ${gone}`).bind(),
  ];
}

export type IndexCursor = { indexedTo?: unknown; rebuildAfter?: unknown; rebuiltAt?: unknown };

// One pass of the scheduled upkeep. `cursor` is what the last pass left behind, and the
// returned `cursor` is what to keep for the next. `more` means a rebuild is part-way
// through and should carry on at the next tick.
export async function sweepIndex(db: Database, cursor: IndexCursor, now: number): Promise<{ indexed: number; cursor: { indexedTo: string; rebuildAfter: string | null; rebuiltAt: string | null }; more: boolean }> {
  const nowIso = new Date(now).toISOString();
  const indexedTo = typeof cursor.indexedTo === "string" ? Date.parse(cursor.indexedTo) : NaN;
  const rebuiltAt = typeof cursor.rebuiltAt === "string" ? cursor.rebuiltAt : null;
  let rebuildAfter = typeof cursor.rebuildAfter === "string" ? cursor.rebuildAfter : null;
  let indexed = 0;

  if (Number.isNaN(indexedTo)) {
    // The first pass ever: there is nothing to compare against, so build it all.
    rebuildAfter ??= "";
  } else {
    const from = new Date(indexedTo - OVERLAP_MS).toISOString();
    const found = await db.batch<{ person_id: string; merged: number }>([db.prepare(MOVED_ROWS).bind(from, INDEX_CHUNK + 1), db.prepare(MOVED_PEOPLE).bind(from, INDEX_CHUNK + 1)]);
    const moved = found.flatMap((result) => result.results);
    const dirty = [...new Set(moved.map((row) => row.person_id))];
    if (dirty.length) {
      // After a merge, staff's rows move over before the survivor's summary is read.
      if (moved.some((row) => row.merged)) await db.batch(followMerges(db));
      indexed += await refreshIndex(db, dirty.slice(0, INDEX_CHUNK));
    }
    // More moved than one pass can take (a large import): go over everyone instead.
    if (dirty.length > INDEX_CHUNK) rebuildAfter ??= "";
  }
  if (rebuildAfter === null && (!rebuiltAt || now - Date.parse(rebuiltAt) >= REBUILD_EVERY_MS)) rebuildAfter = "";

  let finished: string | null = rebuiltAt;
  // One piece of work a pass, to stay well inside the queries a run may make: going
  // over everyone waits for a pass with nothing fresh to index.
  if (rebuildAfter !== null && indexed === 0) {
    const { results } = await db.prepare("SELECT id FROM people WHERE id > ?1 ORDER BY id LIMIT ?2").bind(rebuildAfter, INDEX_CHUNK).all<{ id: string }>();
    if (results.length) indexed += await refreshIndex(db, results.map((row) => row.id));
    if (results.length < INDEX_CHUNK) {
      rebuildAfter = null;
      finished = nowIso;
    } else rebuildAfter = results[results.length - 1].id;
  }
  return { indexed, cursor: { indexedTo: nowIso, rebuildAfter, rebuiltAt: finished }, more: rebuildAfter !== null };
}
