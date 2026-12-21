// One person record per human. Rows in `submissions`, `registrations`, `check_ins` and
// `email_contacts` each carry a `person_id`. This file fills it in.
//
// A person is recognised by their identities (table `person_identities`): an email, or
// a Partiful account id for a guest who gave no email. A row is linked to the person
// who owns its identities. When a row ties together identities that belong to two
// people (a Partiful guest known only by their account later gives an email that is
// already someone's), those two are the same human and are merged: the older record
// carries on, the newer one is kept only as a pointer to it (`merged_into`), and every
// row and identity moves across.
//
// Built for Cloudflare's free plan: one query to find rows with no person, one to look
// up the identities involved, and one batch of a few statements to write the result,
// however many rows there are. The batch is one transaction.
import { isoNow, type Database, type Statement } from "./http";

export type LinkCounts = {
  // Rows that now have a person.
  linked: number;
  // New people.
  created: number;
  // People folded into another because they turned out to be the same human.
  merged: number;
  // Addresses added to the email list.
  contacts: number;
};

type Table = "registrations" | "submissions" | "email_contacts" | "check_ins";
const TABLES: readonly Table[] = ["registrations", "submissions", "email_contacts", "check_ins"];
// The column a row is found by.
const KEY: Record<Table, string> = { registrations: "id", submissions: "id", email_contacts: "email_normalized", check_ins: "id" };

type Unlinked = {
  tbl: Table;
  ref: string;
  email: string | null;
  partiful_user: string | null;
  // For an arrival with no email of its own: the person behind the RSVP it checked in,
  // or that RSVP's id when it has no person yet either.
  via_person: string | null;
  via_row: string | null;
};

// Rows with no person, in an order that puts RSVPs ahead of the arrivals that lean on
// them. `ord` keeps that order across the UNION.
const UNLINKED: Record<Table, string> = {
  registrations: `SELECT 1 AS ord, 'registrations' AS tbl, g.id AS ref, g.email_normalized AS email,
      CASE WHEN g.source = 'partiful' THEN nullif(g.external_user_id, '') END AS partiful_user, NULL AS via_person, NULL AS via_row
    FROM registrations g WHERE g.person_id IS NULL`,
  submissions: `SELECT 2 AS ord, 'submissions' AS tbl, s.id AS ref, s.email_normalized AS email, NULL AS partiful_user, NULL AS via_person, NULL AS via_row
    FROM submissions s WHERE s.person_id IS NULL`,
  email_contacts: `SELECT 3 AS ord, 'email_contacts' AS tbl, c.email_normalized AS ref, c.email_normalized AS email, NULL AS partiful_user, NULL AS via_person, NULL AS via_row
    FROM email_contacts c WHERE c.person_id IS NULL`,
  check_ins: `SELECT 4 AS ord, 'check_ins' AS tbl, k.id AS ref, k.email_normalized AS email, NULL AS partiful_user,
      CASE WHEN k.email_normalized IS NULL THEN g.person_id END AS via_person,
      CASE WHEN k.email_normalized IS NULL AND g.person_id IS NULL THEN g.id END AS via_row
    FROM check_ins k LEFT JOIN registrations g ON g.id = k.registration_id WHERE k.person_id IS NULL`,
};

// Who is asking: every row with no person (up to `limit`), or one row just written.
export type Scope = { limit?: number } | { only: { table: "submissions" | "check_ins"; id: string } };

function findUnlinked(db: Database, scope: Scope): Statement {
  if ("only" in scope) {
    const { table, id } = scope.only;
    if (table === "submissions") return db.prepare(`${UNLINKED.submissions} AND s.id = ?1`).bind(id);
    // An arrival, together with the RSVP it checked in if that has no person yet.
    return db
      .prepare(`${UNLINKED.registrations} AND g.id = (SELECT registration_id FROM check_ins WHERE id = ?1) UNION ALL ${UNLINKED.check_ins} AND k.id = ?1 ORDER BY ord`)
      .bind(id);
  }
  return db.prepare(`${TABLES.map((table) => UNLINKED[table]).join(" UNION ALL ")} ORDER BY ord LIMIT ?1`).bind(scope.limit ?? 300);
}

// A tiny union-find: which things belong together.
function groups() {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    parent.set(x, root);
    return root;
  };
  return {
    add: (x: string) => void (parent.has(x) || parent.set(x, x)),
    join: (a: string, b: string) => {
      for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x);
      const [ra, rb] = [find(a), find(b)];
      if (ra !== rb) parent.set(ra, rb);
    },
    find,
    members: () => [...parent.keys()],
  };
}

type Known = { kind: string; value: string; person: string; created_at: string };

const LOOKUP = `
  SELECT i.kind AS kind, i.value AS value, p.id AS person, p.created_at AS created_at
  FROM person_identities i JOIN people p ON p.id = i.person_id
  WHERE i.kind = 'email' AND i.value IN (SELECT value FROM json_each(?1))
  UNION ALL
  SELECT i.kind, i.value, p.id, p.created_at
  FROM person_identities i JOIN people p ON p.id = i.person_id
  WHERE i.kind = 'partiful_user' AND i.value IN (SELECT value FROM json_each(?2))
  UNION ALL
  SELECT 'person', p.id, p.id, p.created_at FROM people p WHERE p.id IN (SELECT value FROM json_each(?3))`;

// Moves everything that points at a merged person over to the one that carries on.
// `?1` is a JSON list of {from, to}.
const MOVE = (table: string, column: string) => `
  UPDATE ${table} SET ${column} = (SELECT json_extract(m.value, '$.to') FROM json_each(?1) m WHERE json_extract(m.value, '$.from') = ${table}.${column})
  WHERE ${column} IN (SELECT json_extract(value, '$.from') FROM json_each(?1))`;

// Works out who each row belongs to and returns the statements that record it.
async function plan(db: Database, rows: Unlinked[], now: string) {
  const emails = [...new Set(rows.map((r) => r.email).filter((v): v is string => Boolean(v)))];
  const users = [...new Set(rows.map((r) => r.partiful_user).filter((v): v is string => Boolean(v)))];
  const via = [...new Set(rows.map((r) => r.via_person).filter((v): v is string => Boolean(v)))];
  const known = (await db.prepare(LOOKUP).bind(JSON.stringify(emails), JSON.stringify(users), JSON.stringify(via)).all<Known>()).results;

  const set = groups();
  const createdAt = new Map<string, string>();
  const owned = new Set<string>();
  for (const k of known) {
    createdAt.set(k.person, k.created_at);
    if (k.kind === "person") set.add(`person:${k.person}`);
    else {
      owned.add(`key:${k.kind}:${k.value}`);
      set.join(`key:${k.kind}:${k.value}`, `person:${k.person}`);
    }
  }

  const inPass = new Set(rows.map((r) => `row:${r.tbl}:${r.ref}`));
  const subjects: Unlinked[] = [];
  for (const row of rows) {
    const node = `row:${row.tbl}:${row.ref}`;
    // An arrival waiting on an RSVP that is not part of this pass is left for the next.
    if (row.via_row && !inPass.has(`row:registrations:${row.via_row}`)) continue;
    // A person that has since been merged away or removed: left for the next pass.
    if (row.via_person && !createdAt.has(row.via_person)) continue;
    subjects.push(row);
    set.add(node);
    if (row.email) set.join(node, `key:email:${row.email}`);
    if (row.partiful_user) set.join(node, `key:partiful_user:${row.partiful_user}`);
    if (row.via_person) set.join(node, `person:${row.via_person}`);
    if (row.via_row) set.join(node, `row:registrations:${row.via_row}`);
  }

  const byRoot = new Map<string, string[]>();
  for (const member of set.members()) {
    const root = set.find(member);
    byRoot.set(root, [...(byRoot.get(root) ?? []), member]);
  }

  const newPeople: string[] = [];
  const merges: { from: string; to: string }[] = [];
  const identities: { kind: string; value: string; person: string }[] = [];
  const links: Record<Table, { ref: string; person: string }[]> = { registrations: [], submissions: [], email_contacts: [], check_ins: [] };
  const personOf = new Map<string, string>();

  for (const members of byRoot.values()) {
    if (!members.some((m) => m.startsWith("row:"))) continue;
    // The oldest record carries on. Ties go to the smaller id, so the choice is the same
    // whichever row brings the two together.
    const people = members
      .filter((m) => m.startsWith("person:"))
      .map((m) => m.slice(7))
      .sort((a, b) => (createdAt.get(a)! < createdAt.get(b)! ? -1 : createdAt.get(a)! > createdAt.get(b)! ? 1 : a < b ? -1 : 1));
    let person = people[0];
    if (!person) {
      person = crypto.randomUUID();
      newPeople.push(person);
    }
    for (const other of people.slice(1)) merges.push({ from: other, to: person });
    for (const member of members) {
      if (member.startsWith("key:") && !owned.has(member)) {
        const [, kind, ...value] = member.split(":");
        identities.push({ kind, value: value.join(":"), person });
      }
    }
    personOf.set(set.find(members[0]), person);
  }
  for (const row of subjects) links[row.tbl].push({ ref: row.ref, person: personOf.get(set.find(`row:${row.tbl}:${row.ref}`))! });

  const statements: Statement[] = [];
  if (newPeople.length) statements.push(db.prepare("INSERT INTO people (id, created_at, updated_at) SELECT value, ?2, ?2 FROM json_each(?1)").bind(JSON.stringify(newPeople), now));
  if (merges.length) {
    const map = JSON.stringify(merges);
    statements.push(
      db
        .prepare(
          `UPDATE people SET merged_at = ?2, updated_at = ?2,
             merged_into = (SELECT json_extract(m.value, '$.to') FROM json_each(?1) m WHERE json_extract(m.value, '$.from') = people.id)
           WHERE id IN (SELECT json_extract(value, '$.from') FROM json_each(?1))`,
        )
        .bind(map, now),
      // Earlier merges into the one now being merged follow it to its new home.
      db.prepare(MOVE("people", "merged_into")).bind(map),
      db.prepare(MOVE("person_identities", "person_id")).bind(map),
      ...TABLES.map((table) => db.prepare(MOVE(table, "person_id")).bind(map)),
    );
  }
  // No "on conflict" here on purpose. If another request gave one of these identities
  // to someone in the moment since the lookup, this fails, the whole batch is undone,
  // and the caller looks again.
  if (identities.length) {
    statements.push(
      db
        .prepare(
          `INSERT INTO person_identities (kind, value, person_id, created_at)
           SELECT json_extract(value, '$.kind'), json_extract(value, '$.value'), json_extract(value, '$.person'), ?2 FROM json_each(?1)`,
        )
        .bind(JSON.stringify(identities), now),
    );
  }
  let linked = 0;
  for (const table of TABLES) {
    if (!links[table].length) continue;
    linked += links[table].length;
    statements.push(
      db
        .prepare(
          `UPDATE ${table} SET person_id = (SELECT json_extract(l.value, '$.person') FROM json_each(?1) l WHERE json_extract(l.value, '$.ref') = ${table}.${KEY[table]})
           WHERE ${KEY[table]} IN (SELECT json_extract(value, '$.ref') FROM json_each(?1)) AND person_id IS NULL`,
        )
        .bind(JSON.stringify(links[table])),
    );
  }
  return { statements, counts: { linked, created: newPeople.length, merged: merges.length } };
}

// A first and last name from a full one. "Guest" is what an import stores when a
// platform gave no name.
const FIRST = (name: string) => `CASE WHEN ${name} = 'Guest' THEN NULL ELSE nullif(substr(${name}, 1, instr(${name} || ' ', ' ') - 1), '') END`;
const LAST = (name: string) => `CASE WHEN ${name} = 'Guest' THEN NULL ELSE nullif(trim(substr(${name}, instr(${name} || ' ', ' ') + 1)), '') END`;

const CONTACT_COLUMNS = "(email_normalized, email, first_name, last_name, unsubscribed, source, person_id, created_at, updated_at)";

// Everyone with an email belongs on the email list. These add the addresses that are
// not on it yet, as subscribed and waiting to go to Resend. An address already on the
// list is never touched, so nobody is re-subscribed. An address deleted from the list
// (table `email_removals`) is not brought back by anything that was already here when
// it was deleted: only by something newer, such as the person filling in a form again.
// With `id`, only that one new row is looked at.
function addContacts(db: Database, now: string, only?: { table: "submissions" | "check_ins"; id: string }): Statement[] {
  // `latest` is when the newest row of that address arrived.
  const missing = (alias: string, latest: string) =>
    `NOT EXISTS (SELECT 1 FROM email_contacts c WHERE c.email_normalized = ${alias}.email_normalized)
     AND NOT EXISTS (SELECT 1 FROM email_removals r WHERE r.email_normalized = ${alias}.email_normalized AND r.removed_at >= (${latest}))`;
  const latest = {
    registrations: "SELECT max(f.first_synced_at) FROM registrations f WHERE f.email_normalized = g.email_normalized",
    submissions: "SELECT max(f.last_submitted_at) FROM submissions f WHERE f.email_normalized = s.email_normalized",
    checkIns: "SELECT max(f.checked_in_at) FROM check_ins f WHERE f.email_normalized = k.email_normalized AND f.registration_id IS NULL",
  };
  const fromRegistrations = db
    .prepare(
      `INSERT INTO email_contacts ${CONTACT_COLUMNS}
       SELECT g.email_normalized, g.email, ${FIRST("g.name")}, ${LAST("g.name")}, 0, g.source, g.person_id, ?1, ?1
       FROM registrations g
       WHERE g.email_normalized IS NOT NULL AND g.person_id IS NOT NULL AND ${missing("g", latest.registrations)}
         AND g.id = (SELECT f.id FROM registrations f WHERE f.email_normalized = g.email_normalized ORDER BY coalesce(f.registered_at, f.first_synced_at), f.id LIMIT 1)
       ON CONFLICT (email_normalized) DO NOTHING`,
    )
    .bind(now);
  const fromSubmissions = (filter: string) =>
    db.prepare(
      `INSERT INTO email_contacts ${CONTACT_COLUMNS}
       SELECT s.email_normalized, s.email, ${FIRST("s.name")}, ${LAST("s.name")}, 0, 'website', s.person_id, ?1, ?1
       FROM submissions s
       WHERE s.person_id IS NOT NULL AND ${missing("s", latest.submissions)} ${filter}
         AND s.id = (SELECT f.id FROM submissions f WHERE f.email_normalized = s.email_normalized ORDER BY f.submitted_at, f.id LIMIT 1)
       ON CONFLICT (email_normalized) DO NOTHING`,
    );
  // Walk-ins only: a guest with an RSVP is covered by their registration.
  const fromCheckIns = (filter: string) =>
    db.prepare(
      `INSERT INTO email_contacts ${CONTACT_COLUMNS}
       SELECT k.email_normalized, k.email, ${FIRST("k.name")}, ${LAST("k.name")}, 0, 'walk_in', k.person_id, ?1, ?1
       FROM check_ins k
       WHERE k.email_normalized IS NOT NULL AND k.email IS NOT NULL AND k.registration_id IS NULL AND k.person_id IS NOT NULL AND ${missing("k", latest.checkIns)} ${filter}
         AND k.id = (SELECT f.id FROM check_ins f WHERE f.email_normalized = k.email_normalized AND f.registration_id IS NULL ORDER BY f.checked_in_at, f.id LIMIT 1)
       ON CONFLICT (email_normalized) DO NOTHING`,
    );
  if (only?.table === "submissions") return [fromSubmissions("AND s.id = ?2").bind(now, only.id)];
  if (only?.table === "check_ins") return [fromCheckIns("AND k.id = ?2").bind(now, only.id)];
  return [fromRegistrations, fromSubmissions("").bind(now), fromCheckIns("").bind(now)];
}

const isConflict = (err: unknown) => err instanceof Error && /UNIQUE|constraint/i.test(err.message);

// Gives every row in scope a person, creating and merging people as needed, then puts
// any new address on the email list. Safe to run at any time and as often as you like.
export async function linkPeople(db: Database, scope: Scope = {}): Promise<LinkCounts> {
  const now = isoNow();
  const rows = (await findUnlinked(db, scope).all<Unlinked>()).results;
  const counts: LinkCounts = { linked: 0, created: 0, merged: 0, contacts: 0 };
  if (rows.length === 0) return counts;

  for (let attempt = 1; ; attempt++) {
    const planned = await plan(db, rows, now);
    if (planned.statements.length === 0) return counts;
    try {
      await db.batch(planned.statements);
      Object.assign(counts, planned.counts);
      break;
    } catch (err) {
      if (!isConflict(err) || attempt >= 3) throw err;
    }
  }

  const added = await db.batch(addContacts(db, now, "only" in scope ? scope.only : undefined));
  counts.contacts = added.reduce((total, result) => total + result.meta.changes, 0);
  return counts;
}

// The daily tidy-up, in one batch:
//   rows still pointing at a merged person follow it to the one that carries on
//   people left with nothing (an undone walk-in) are removed, once an hour old
//   any address not yet on the email list is added
//   run history older than 30 days is dropped
//   a delete Resend was told about a week ago is forgotten, unless it holds an
//   unsubscribe or something of that address is still here
export async function tidyPeople(db: Database): Promise<{ contacts: number; removed: number }> {
  const now = isoNow();
  const follow = (table: string, column: string) =>
    db.prepare(
      `UPDATE ${table} SET ${column} = (SELECT p.merged_into FROM people p WHERE p.id = ${table}.${column})
       WHERE ${column} IN (SELECT id FROM people WHERE merged_into IS NOT NULL)`,
    );
  const hourAgo = new Date(Date.parse(now) - 60 * 60_000).toISOString();
  const monthAgo = new Date(Date.parse(now) - 30 * 24 * 60 * 60_000).toISOString();
  const weekAgo = new Date(Date.parse(now) - 7 * 24 * 60 * 60_000).toISOString();
  const contacts = addContacts(db, now);
  const results = await db.batch([
    follow("person_identities", "person_id"),
    ...TABLES.map((table) => follow(table, "person_id")),
    db
      .prepare(
        `DELETE FROM people WHERE merged_into IS NULL AND created_at < ?1
           AND NOT EXISTS (SELECT 1 FROM person_identities i WHERE i.person_id = people.id)
           AND NOT EXISTS (SELECT 1 FROM people m WHERE m.merged_into = people.id)
           ${TABLES.map((table) => `AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.person_id = people.id)`).join(" ")}`,
      )
      .bind(hourAgo),
    db.prepare("DELETE FROM sync_runs WHERE started_at < ?1").bind(monthAgo),
    db
      .prepare(
        `DELETE FROM email_removals WHERE resend_removed_at < ?1 AND unsubscribed = 0
           AND NOT EXISTS (SELECT 1 FROM registrations g WHERE g.email_normalized = email_removals.email_normalized)
           AND NOT EXISTS (SELECT 1 FROM submissions s WHERE s.email_normalized = email_removals.email_normalized)
           AND NOT EXISTS (SELECT 1 FROM check_ins k WHERE k.email_normalized = email_removals.email_normalized)`,
      )
      .bind(weekAgo),
    ...contacts,
  ]);
  const removed = results[1 + TABLES.length].meta.changes;
  return { contacts: results.slice(-contacts.length).reduce((total, result) => total + result.meta.changes, 0), removed };
}
