// One person record per human: the backfill in migration 0006, the linking and merging
// in worker/identity.ts, and the `contacts` view. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { linkPeople, tidyPeople } from "../worker/identity.ts";
import { addEvent, binding, migrate, openDb, rows } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

const SOIREE = "ai-holiday-soiree-2026-12-21";
const BRUNCH = "brunch-and-building-2026-12-12";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const insert = (db, table, row) => {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
  return row;
};

let n = 0;
const rsvp = (db, over) => {
  const email = over.email ?? null;
  return insert(db, "registrations", {
    id: `reg-${String(++n).padStart(3, "0")}`,
    event_id: SOIREE,
    source: "partiful",
    external_id: `ext-${n}`,
    external_user_id: null,
    name: "Guest Person",
    status: "going",
    party_size: 1,
    registered_at: "2026-12-10T15:00:00.000Z",
    first_synced_at: "2026-12-20T00:00:00.000Z",
    last_synced_at: "2026-12-20T00:00:00.000Z",
    ...over,
    email,
    email_normalized: email ? email.toLowerCase() : null,
  });
};
const listed = (db, email, over = {}) =>
  insert(db, "email_contacts", { email_normalized: email.toLowerCase(), email, unsubscribed: 0, source: "resend", resend_contact_id: `rc-${++n}`, subscribed_at: "2026-03-21 10:00:00.991919+00", resend_synced_at: "2026-12-20T00:00:00.000Z", created_at: "2026-12-20T00:00:00.000Z", updated_at: "2026-12-20T00:00:00.000Z", ...over });
const submitted = (db, email, over = {}) =>
  insert(db, "submissions", { id: crypto.randomUUID(), kind: "talent", name: "Form Person", email, email_normalized: email.toLowerCase(), payload: "{}", payload_version: 1, dedupe_key: crypto.randomUUID(), submitted_at: "2026-11-01T10:00:00.000Z", last_submitted_at: "2026-11-01T10:00:00.000Z", ...over });
const arrived = (db, over) => {
  const email = over.email ?? null;
  return insert(db, "check_ins", { id: crypto.randomUUID(), event_id: SOIREE, registration_id: null, name: "Arrival", party_size: 1, method: "self", checked_in_at: "2026-12-21T22:45:00.000Z", ...over, email, email_normalized: email ? email.toLowerCase() : null });
};

// The kinds of people the real database holds, plus the awkward ones.
function realistic(db) {
  addEvent(db, SOIREE);
  addEvent(db, BRUNCH, { title: "Brunch and Building", starts_at: "2026-12-12T16:00:00.000Z" });
  const r = {
    // On both platforms for the same event, with the same email in different case.
    averyPartiful: rsvp(db, { name: "Avery Stone", email: "Avery@Example.com", external_user_id: "u-avery" }),
    averyEventbrite: rsvp(db, { name: "Avery J. Stone", email: "avery@example.com", source: "eventbrite" }),
    // Gave Partiful no email, at two events: known only by their account.
    blakeSoiree: rsvp(db, { name: "Blake", external_user_id: "u-blake" }),
    blakeBrunch: rsvp(db, { name: "Blake R", external_user_id: "u-blake", event_id: BRUNCH }),
    // One account, a different email at each event.
    caseySoiree: rsvp(db, { name: "Casey Diaz", email: "casey@example.com", external_user_id: "u-casey" }),
    caseyBrunch: rsvp(db, { name: "Casey Diaz", email: "casey@work.example", external_user_id: "u-casey", event_id: BRUNCH }),
    // Two accounts that gave the same email.
    devonOne: rsvp(db, { name: "Devon Ito", email: "devon@example.com", external_user_id: "u-devon-1" }),
    devonTwo: rsvp(db, { name: "Devon Ito", email: "devon@example.com", external_user_id: "u-devon-2", event_id: BRUNCH }),
    // A chain: account 1 used emails 1 and 2, and account 2 used email 2 and 3.
    emOne: rsvp(db, { name: "Em Vale", email: "em1@example.com", external_user_id: "u-em-1" }),
    emTwo: rsvp(db, { name: "Em Vale", email: "em2@example.com", external_user_id: "u-em-1", event_id: BRUNCH }),
    emThree: rsvp(db, { name: "Em Vale", email: "em2@example.com", external_user_id: "u-em-2" }),
    emFour: rsvp(db, { name: "Em Vale", email: "em3@example.com", external_user_id: "u-em-2", event_id: BRUNCH }),
    // Eventbrite tickets with no email: nothing to recognise them by, so one person each.
    blankOne: rsvp(db, { name: "Guest", source: "eventbrite" }),
    blankTwo: rsvp(db, { name: "Guest", source: "eventbrite" }),
    // An Eventbrite row never takes a person from an id that only looks like an account.
    frankie: rsvp(db, { name: "Frankie", email: "frankie@example.com", source: "eventbrite", external_user_id: "u-blake" }),
  };
  listed(db, "avery@example.com", { unsubscribed: 1, first_name: "Avery", last_name: "Stone" });
  listed(db, "list-only@example.com", { first_name: "Lin" });
  submitted(db, "AVERY@example.com", { name: "Avery Stone" });
  submitted(db, "avery@example.com", { kind: "showcase", name: "Avery Q. Stone", submitted_at: "2026-12-05T10:00:00.000Z", last_submitted_at: "2026-12-05T10:00:00.000Z" });
  submitted(db, "form-only@example.com", { name: "Fern Only" });
  const c = {
    avery: arrived(db, { registration_id: r.averyPartiful.id, name: "Avery Stone", email: "Avery@Example.com" }),
    blake: arrived(db, { registration_id: r.blakeSoiree.id, name: "Blake" }),
    blank: arrived(db, { registration_id: r.blankOne.id, name: "Guest" }),
    walkIn: arrived(db, { name: "Wren Walk", email: "wren@example.com" }),
    nameOnly: arrived(db, { name: "No Email", method: "staff" }),
  };
  return { r, c };
}

const personOf = (db, table, key, value) => rows(db, `SELECT person_id FROM ${table} WHERE ${key} = '${value}'`)[0].person_id;
const reg = (db, row) => personOf(db, "registrations", "id", row.id);
// How rows are grouped into people, whatever the ids: a sorted list of sorted lists.
const grouping = (db) => {
  const groups = new Map();
  for (const row of rows(db, "SELECT id, person_id FROM registrations")) groups.set(row.person_id, [...(groups.get(row.person_id) ?? []), row.id]);
  return [...groups.values()].map((g) => g.sort()).sort((a, b) => a[0].localeCompare(b[0]));
};

test("the backfill gives every existing row a person, one per human", () => {
  const db = openDb({ through: 5 });
  const { r, c } = realistic(db);
  const before = Object.fromEntries(["registrations", "submissions", "check_ins", "email_contacts", "events"].map((t) => [t, rows(db, `SELECT count(*) AS n FROM ${t}`)[0].n]));
  migrate(db, { after: 5 });

  // Nothing was lost or added, and nothing is left without a person.
  for (const [table, count] of Object.entries(before)) assert.equal(rows(db, `SELECT count(*) AS n FROM ${table}`)[0].n, count, table);
  for (const table of ["registrations", "submissions", "check_ins", "email_contacts"]) {
    assert.deepEqual(rows(db, `SELECT count(*) AS n FROM ${table} WHERE person_id IS NULL OR person_id NOT IN (SELECT id FROM people)`), [{ n: 0 }], table);
  }
  for (const { id } of rows(db, "SELECT id FROM people")) assert.match(id, UUID);

  // The same person on two platforms.
  assert.equal(reg(db, r.averyPartiful), reg(db, r.averyEventbrite));
  // The guest with no email is one person across events, by their Partiful account.
  assert.equal(reg(db, r.blakeSoiree), reg(db, r.blakeBrunch));
  assert.notEqual(reg(db, r.blakeSoiree), reg(db, r.averyPartiful));
  // One account with two emails, two accounts with one email, and a longer chain.
  assert.equal(reg(db, r.caseySoiree), reg(db, r.caseyBrunch));
  assert.equal(reg(db, r.devonOne), reg(db, r.devonTwo));
  assert.equal(new Set([r.emOne, r.emTwo, r.emThree, r.emFour].map((row) => reg(db, row))).size, 1);
  // Nothing to go on: a person each.
  assert.notEqual(reg(db, r.blankOne), reg(db, r.blankTwo));
  // Eventbrite's row is matched by email only.
  assert.notEqual(reg(db, r.frankie), reg(db, r.blakeSoiree));

  // 5 named groups + Frankie + 2 blank tickets + list only + form only + 2 walk-ins.
  assert.equal(rows(db, "SELECT count(*) AS n FROM people")[0].n, 12);
  assert.deepEqual(rows(db, "SELECT count(*) AS n FROM people WHERE merged_into IS NOT NULL"), [{ n: 0 }]);

  // Identities: every email and account, each owned once.
  const avery = reg(db, r.averyPartiful);
  assert.deepEqual(rows(db, `SELECT kind, value FROM person_identities WHERE person_id = '${avery}' ORDER BY kind`), [{ kind: "email", value: "avery@example.com" }, { kind: "partiful_user", value: "u-avery" }]);
  assert.deepEqual(rows(db, `SELECT kind, value FROM person_identities WHERE person_id = '${reg(db, r.emOne)}' ORDER BY kind, value`).map((i) => i.value), ["em1@example.com", "em2@example.com", "em3@example.com", "u-em-1", "u-em-2"]);
  assert.deepEqual(rows(db, `SELECT count(*) AS n FROM person_identities WHERE person_id = '${reg(db, r.blankOne)}'`), [{ n: 0 }]);

  // Forms, the email list and arrivals hang off the same person.
  assert.deepEqual(rows(db, "SELECT DISTINCT person_id FROM submissions WHERE email_normalized = 'avery@example.com'"), [{ person_id: avery }]);
  assert.equal(personOf(db, "email_contacts", "email_normalized", "avery@example.com"), avery);
  assert.equal(personOf(db, "check_ins", "id", c.avery.id), avery);
  assert.equal(personOf(db, "check_ins", "id", c.blake.id), reg(db, r.blakeSoiree));
  assert.equal(personOf(db, "check_ins", "id", c.blank.id), reg(db, r.blankOne));
  assert.equal(rows(db, `SELECT value FROM person_identities WHERE person_id = '${personOf(db, "check_ins", "id", c.walkIn.id)}'`)[0].value, "wren@example.com");
  assert.deepEqual(rows(db, `SELECT count(*) AS n FROM person_identities WHERE person_id = '${personOf(db, "check_ins", "id", c.nameOnly.id)}'`), [{ n: 0 }]);

  // The working tables are gone.
  assert.deepEqual(rows(db, "SELECT name FROM sqlite_master WHERE name LIKE 'people_backfill%'"), []);
});

test("the migrations add to the database and take nothing away", () => {
  const columns = (db) => rows(db, "SELECT m.name AS tbl, p.name AS col FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY 1, 2").map((c) => `${c.tbl}.${c.col}`);
  const before = columns(openDb({ through: 5 }));
  const after = columns(openDb());
  assert.deepEqual(before.filter((c) => !after.includes(c)), []);
  // Everything added to a table that already existed can be empty.
  const added = rows(openDb(), "SELECT m.name AS tbl, p.name AS col, p.\"notnull\" AS required FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table'").filter((c) => !before.includes(`${c.tbl}.${c.col}`) && before.some((b) => b.startsWith(`${c.tbl}.`)));
  assert.deepEqual(added.map((c) => `${c.tbl}.${c.col}`).sort(), ["check_ins.person_id", "email_contacts.person_id", "email_contacts.resend_deleted_at", "events.check_in", "registrations.person_id", "submissions.person_id"]);
  assert.deepEqual(added.filter((c) => c.required), []);
});

test("linking in the Worker groups the same data exactly as the backfill does", async () => {
  // The same ids in both databases, so the groups can be compared.
  n = 0;
  const migrated = openDb({ through: 5 });
  realistic(migrated);
  migrate(migrated, { after: 5 });

  n = 0;
  const live = openDb();
  realistic(live);
  n = 0;
  // In small passes, as the cron would.
  for (let pass = 0; pass < 20; pass++) if ((await linkPeople(binding(live), { limit: 7 })).linked === 0) break;

  assert.deepEqual(rows(live, "SELECT (SELECT count(*) FROM registrations WHERE person_id IS NULL) + (SELECT count(*) FROM submissions WHERE person_id IS NULL) + (SELECT count(*) FROM check_ins WHERE person_id IS NULL) + (SELECT count(*) FROM email_contacts WHERE person_id IS NULL) AS n"), [{ n: 0 }]);
  assert.deepEqual(grouping(live), grouping(migrated));
  assert.deepEqual(
    rows(live, "SELECT kind, value FROM person_identities ORDER BY kind, value"),
    rows(migrated, "SELECT kind, value FROM person_identities ORDER BY kind, value"),
  );
  assert.equal(rows(live, "SELECT count(*) AS n FROM people WHERE merged_into IS NULL")[0].n, rows(migrated, "SELECT count(*) AS n FROM people")[0].n);
});

test("contacts view: one row per person with their name, emails, history and email status", async () => {
  const db = openDb({ through: 5 });
  const { r } = realistic(db);
  migrate(db, { after: 5 });
  const contact = (personId) => rows(db, `SELECT * FROM contacts WHERE person_id = '${personId}'`)[0];

  assert.equal(rows(db, "SELECT count(*) AS n FROM contacts")[0].n, 12);
  assert.deepEqual(contact(reg(db, r.averyPartiful)), {
    person_id: reg(db, r.averyPartiful),
    // The name on their latest form.
    name: "Avery Q. Stone",
    email: "avery@example.com",
    emails: '["avery@example.com"]',
    // The email list has known them since March, in Resend's own date format.
    first_seen_at: "2026-03-21T10:00:00Z",
    last_seen_at: "2026-12-21T22:45:00Z",
    events_rsvped: 1,
    events_going: 1,
    events_attended: 1,
    submission_count: 2,
    submission_kinds: "talent,showcase",
    email_status: "unsubscribed",
  });

  const blake = contact(reg(db, r.blakeSoiree));
  assert.deepEqual([blake.name, blake.email, blake.emails, blake.events_rsvped, blake.events_attended, blake.email_status], ["Blake", null, "[]", 2, 1, "none"]);
  const casey = contact(reg(db, r.caseySoiree));
  assert.deepEqual([casey.emails, casey.events_rsvped], ['["casey@example.com","casey@work.example"]', 2]);
  // A ticket with no name falls back to what the row holds.
  assert.equal(contact(reg(db, r.blankTwo)).name, "Guest");
  assert.deepEqual(rows(db, "SELECT name, email_status, events_rsvped FROM contacts WHERE email = 'list-only@example.com'"), [{ name: "Lin", email_status: "subscribed", events_rsvped: 0 }]);

  // Deleted in Resend: still a person, shown as removed.
  db.exec("UPDATE email_contacts SET resend_deleted_at = '2026-12-21T00:00:00.000Z' WHERE email_normalized = 'list-only@example.com'");
  assert.equal(rows(db, "SELECT email_status FROM contacts WHERE email = 'list-only@example.com'")[0].email_status, "removed");
});

// A database with the schema in place and one event.
const fresh = () => {
  const db = openDb();
  addEvent(db, SOIREE);
  addEvent(db, BRUNCH, { title: "Brunch and Building", starts_at: "2026-12-12T16:00:00.000Z" });
  return db;
};

test("new rows are linked to the person who owns their email or Partiful account", async () => {
  const db = fresh();
  const first = rsvp(db, { name: "Avery Stone", email: "avery@example.com", external_user_id: "u-avery" });
  assert.deepEqual(await linkPeople(binding(db)), { linked: 1, created: 1, merged: 0, contacts: 1 });
  const avery = reg(db, first);
  assert.match(avery, UUID);

  // The same account at another event with no email, the same email on Eventbrite, a
  // form and a walk-in arrival: all Avery. A stranger is somebody new.
  const again = rsvp(db, { name: "Avery", external_user_id: "u-avery", event_id: BRUNCH });
  const ticket = rsvp(db, { name: "Avery Stone", email: "AVERY@example.com", source: "eventbrite" });
  const form = submitted(db, "Avery@Example.com");
  const walkIn = arrived(db, { name: "Avery", email: "avery@example.com", event_id: BRUNCH });
  const stranger = rsvp(db, { name: "Sky New", email: "sky@example.com", external_user_id: "u-sky" });
  assert.deepEqual(await linkPeople(binding(db)), { linked: 5, created: 1, merged: 0, contacts: 1 });
  for (const row of [again, ticket]) assert.equal(reg(db, row), avery);
  assert.equal(personOf(db, "submissions", "id", form.id), avery);
  assert.equal(personOf(db, "check_ins", "id", walkIn.id), avery);
  assert.notEqual(reg(db, stranger), avery);

  // Both are on the email list now, as subscribed and waiting to go to Resend.
  assert.deepEqual(rows(db, "SELECT email, first_name, last_name, unsubscribed, source, resend_contact_id, person_id = (SELECT person_id FROM registrations WHERE email_normalized = email_contacts.email_normalized LIMIT 1) AS same FROM email_contacts ORDER BY email"), [
    { email: "avery@example.com", first_name: "Avery", last_name: "Stone", unsubscribed: 0, source: "partiful", resend_contact_id: null, same: 1 },
    { email: "sky@example.com", first_name: "Sky", last_name: "New", unsubscribed: 0, source: "partiful", resend_contact_id: null, same: 1 },
  ]);
  // Nothing left to do.
  assert.deepEqual(await linkPeople(binding(db)), { linked: 0, created: 0, merged: 0, contacts: 0 });
});

test("when a guest known only by their account gives an email that is already someone's, the two become one", async () => {
  const db = fresh();
  // Morgan is on the email list and sent a form: an older record.
  listed(db, "morgan@example.com", { first_name: "Morgan" });
  const form = submitted(db, "morgan@example.com", { name: "Morgan Hall" });
  await linkPeople(binding(db));
  const older = personOf(db, "submissions", "id", form.id);

  // Later, an email-less Partiful guest RSVPs to two events and checks in.
  clock.now = () => NOW + 60_000;
  const brunch = rsvp(db, { name: "Mo", external_user_id: "u-mo", event_id: BRUNCH });
  const soiree = rsvp(db, { name: "Mo", external_user_id: "u-mo" });
  const arrival = arrived(db, { registration_id: soiree.id, name: "Mo" });
  await linkPeople(binding(db));
  const newer = reg(db, soiree);
  assert.notEqual(newer, older);
  assert.equal(personOf(db, "check_ins", "id", arrival.id), newer);
  assert.equal(rows(db, "SELECT count(*) AS n FROM contacts")[0].n, 2);

  // The next sync brings the email they have now given. It is Morgan's.
  clock.now = () => NOW + 120_000;
  db.exec(`UPDATE registrations SET email = 'Morgan@example.com', email_normalized = 'morgan@example.com', person_id = NULL WHERE id = '${soiree.id}'`);
  assert.deepEqual(await linkPeople(binding(db)), { linked: 1, created: 0, merged: 1, contacts: 0 });

  // The older record carries on, and every link came with it.
  for (const [table, key, value] of [["registrations", "id", brunch.id], ["registrations", "id", soiree.id], ["check_ins", "id", arrival.id], ["submissions", "id", form.id], ["email_contacts", "email_normalized", "morgan@example.com"]]) {
    assert.equal(personOf(db, table, key, value), older, table);
  }
  assert.deepEqual(rows(db, "SELECT kind, value, person_id FROM person_identities ORDER BY kind"), [
    { kind: "email", value: "morgan@example.com", person_id: older },
    { kind: "partiful_user", value: "u-mo", person_id: older },
  ]);
  // The newer one is kept only as a pointer, and is no longer a contact.
  assert.deepEqual(rows(db, `SELECT merged_into, merged_at FROM people WHERE id = '${newer}'`), [{ merged_into: older, merged_at: new Date(NOW + 120_000).toISOString() }]);
  const [contact] = rows(db, "SELECT person_id, name, events_rsvped, events_attended, submission_count, email_status FROM contacts");
  assert.deepEqual(contact, { person_id: older, name: "Morgan Hall", events_rsvped: 2, events_attended: 1, submission_count: 1, email_status: "subscribed" });
  assert.equal(rows(db, "SELECT count(*) AS n FROM contacts")[0].n, 1);
});

test("which record carries on does not depend on which row brings two people together", async () => {
  const survivors = [];
  for (const joinVia of ["account-row", "email-row"]) {
    const db = fresh();
    insert(db, "people", { id: "aaaaaaaa-0000-4000-8000-000000000001", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    insert(db, "people", { id: "bbbbbbbb-0000-4000-8000-000000000002", created_at: "2025-06-01T00:00:00.000Z", updated_at: "2025-06-01T00:00:00.000Z" });
    // Made at the same moment as the first: the smaller id wins the tie.
    insert(db, "people", { id: "00000000-0000-4000-8000-000000000003", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    insert(db, "person_identities", { kind: "partiful_user", value: "u-one", person_id: "aaaaaaaa-0000-4000-8000-000000000001", created_at: "2026-01-01T00:00:00.000Z" });
    insert(db, "person_identities", { kind: "email", value: "one@example.com", person_id: "bbbbbbbb-0000-4000-8000-000000000002", created_at: "2026-01-01T00:00:00.000Z" });
    insert(db, "person_identities", { kind: "partiful_user", value: "u-two", person_id: "00000000-0000-4000-8000-000000000003", created_at: "2026-01-01T00:00:00.000Z" });
    if (joinVia === "account-row") {
      rsvp(db, { email: "one@example.com", external_user_id: "u-one" });
      rsvp(db, { email: "one@example.com", external_user_id: "u-two", event_id: BRUNCH });
    } else {
      rsvp(db, { email: "one@example.com", external_user_id: "u-two", event_id: BRUNCH });
      rsvp(db, { email: "one@example.com", external_user_id: "u-one" });
    }
    assert.equal((await linkPeople(binding(db))).merged, 2);
    survivors.push(rows(db, "SELECT id FROM people WHERE merged_into IS NULL").map((p) => p.id));
    // Three people in, one out, with both others pointing straight at it.
    assert.deepEqual(rows(db, "SELECT DISTINCT merged_into FROM people WHERE merged_into IS NOT NULL"), [{ merged_into: "bbbbbbbb-0000-4000-8000-000000000002" }]);
    assert.deepEqual(rows(db, "SELECT DISTINCT person_id FROM registrations"), [{ person_id: "bbbbbbbb-0000-4000-8000-000000000002" }]);
  }
  // The oldest record, both times.
  assert.deepEqual(survivors, [["bbbbbbbb-0000-4000-8000-000000000002"], ["bbbbbbbb-0000-4000-8000-000000000002"]]);

  // The tie on age alone.
  const db = fresh();
  for (const id of ["cccccccc-0000-4000-8000-000000000009", "00000000-0000-4000-8000-000000000003"]) insert(db, "people", { id, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
  insert(db, "person_identities", { kind: "partiful_user", value: "u-x", person_id: "cccccccc-0000-4000-8000-000000000009", created_at: "2026-01-01T00:00:00.000Z" });
  insert(db, "person_identities", { kind: "email", value: "x@example.com", person_id: "00000000-0000-4000-8000-000000000003", created_at: "2026-01-01T00:00:00.000Z" });
  rsvp(db, { email: "x@example.com", external_user_id: "u-x" });
  await linkPeople(binding(db));
  assert.deepEqual(rows(db, "SELECT id FROM people WHERE merged_into IS NULL"), [{ id: "00000000-0000-4000-8000-000000000003" }]);
});

test("an earlier merge follows when the record it points at is merged again", async () => {
  const db = fresh();
  const person = (id, created) => insert(db, "people", { id, created_at: created, updated_at: created });
  person("p-oldest", "2025-01-01T00:00:00.000Z");
  person("p-middle", "2025-06-01T00:00:00.000Z");
  insert(db, "people", { id: "p-gone", merged_into: "p-middle", merged_at: "2025-07-01T00:00:00.000Z", created_at: "2025-06-15T00:00:00.000Z", updated_at: "2025-07-01T00:00:00.000Z" });
  insert(db, "person_identities", { kind: "email", value: "old@example.com", person_id: "p-oldest", created_at: "2025-01-01T00:00:00.000Z" });
  insert(db, "person_identities", { kind: "partiful_user", value: "u-mid", person_id: "p-middle", created_at: "2025-06-01T00:00:00.000Z" });
  rsvp(db, { email: "old@example.com", external_user_id: "u-mid" });
  await linkPeople(binding(db));
  assert.deepEqual(rows(db, "SELECT id, merged_into FROM people ORDER BY id"), [{ id: "p-gone", merged_into: "p-oldest" }, { id: "p-middle", merged_into: "p-oldest" }, { id: "p-oldest", merged_into: null }]);
});

test("two requests making the same new person at once end with one person", async () => {
  const db = fresh();
  const row = rsvp(db, { name: "Race Car", email: "race@example.com", external_user_id: "u-race" });
  const real = binding(db);
  let interrupted = 0;
  // Just before this request writes, another one creates the person for the same email.
  const racing = {
    ...real,
    batch: async (statements) => {
      if (interrupted++ === 0) {
        db.exec("INSERT INTO people (id, created_at, updated_at) VALUES ('p-other', '2026-12-21T11:59:59.000Z', '2026-12-21T11:59:59.000Z')");
        db.exec("INSERT INTO person_identities (kind, value, person_id, created_at) VALUES ('email', 'race@example.com', 'p-other', '2026-12-21T11:59:59.000Z')");
      }
      return real.batch(statements);
    },
  };
  assert.deepEqual(await linkPeople(racing), { linked: 1, created: 0, merged: 0, contacts: 1 });
  assert.equal(reg(db, row), "p-other");
  // The first attempt was undone whole: no stray person, and the account joined the winner.
  assert.deepEqual(rows(db, "SELECT id FROM people"), [{ id: "p-other" }]);
  assert.deepEqual(rows(db, "SELECT kind, person_id FROM person_identities ORDER BY kind"), [{ kind: "email", person_id: "p-other" }, { kind: "partiful_user", person_id: "p-other" }]);
});

test("linking one new row leaves every other row for the sweep", async () => {
  const db = fresh();
  const other = rsvp(db, { name: "Other Guest", email: "other@example.com" });
  const guest = rsvp(db, { name: "Robin Vale", source: "eventbrite" });
  const arrival = arrived(db, { registration_id: guest.id, name: "Robin Vale" });
  const form = submitted(db, "form@example.com", { name: "Fern  Only-Form" });

  // An arrival for an RSVP that has no person yet: both get the same new one.
  assert.deepEqual(await linkPeople(binding(db), { only: { table: "check_ins", id: arrival.id } }), { linked: 2, created: 1, merged: 0, contacts: 0 });
  assert.equal(personOf(db, "check_ins", "id", arrival.id), reg(db, guest));
  assert.deepEqual(await linkPeople(binding(db), { only: { table: "submissions", id: form.id } }), { linked: 1, created: 1, merged: 0, contacts: 1 });
  assert.equal(reg(db, other), null);
  assert.deepEqual(rows(db, "SELECT email, first_name, last_name, source FROM email_contacts"), [{ email: "form@example.com", first_name: "Fern", last_name: "Only-Form", source: "website" }]);

  // A walk-in with an email goes on the list. One with only a name does not.
  const walkIn = arrived(db, { name: "Wren Walk", email: "Wren@Example.com", event_id: BRUNCH });
  const nameOnly = arrived(db, { name: "No Email", event_id: BRUNCH });
  for (const c of [walkIn, nameOnly]) await linkPeople(binding(db), { only: { table: "check_ins", id: c.id } });
  assert.notEqual(personOf(db, "check_ins", "id", walkIn.id), personOf(db, "check_ins", "id", nameOnly.id));
  assert.deepEqual(rows(db, "SELECT email, source FROM email_contacts WHERE source = 'walk_in'"), [{ email: "Wren@Example.com", source: "walk_in" }]);
});

test("adding people to the email list never re-subscribes anyone or restores a deleted contact", async () => {
  const db = fresh();
  listed(db, "gone@example.com", { resend_deleted_at: "2026-12-01T00:00:00.000Z" });
  listed(db, "quiet@example.com", { unsubscribed: 1 });
  rsvp(db, { name: "Gone Person", email: "gone@example.com" });
  rsvp(db, { name: "Quiet Person", email: "quiet@example.com" });
  rsvp(db, { name: "Guest", email: "guest@example.com" });
  const before = rows(db, "SELECT email_normalized, unsubscribed, resend_deleted_at, updated_at FROM email_contacts ORDER BY 1");
  assert.equal((await linkPeople(binding(db))).contacts, 1);
  assert.deepEqual(rows(db, "SELECT email_normalized, unsubscribed, resend_deleted_at, updated_at FROM email_contacts WHERE source = 'resend' ORDER BY 1"), before);
  // A placeholder name is not sent to Resend as a first name.
  assert.deepEqual(rows(db, "SELECT first_name, last_name FROM email_contacts WHERE email_normalized = 'guest@example.com'"), [{ first_name: null, last_name: null }]);
});

test("the daily tidy removes people left with nothing and follows merges, and nothing else", async () => {
  const db = fresh();
  const kept = rsvp(db, { name: "Kept", email: "kept@example.com" });
  const undone = arrived(db, { name: "Undone Walk-in" });
  await linkPeople(binding(db));
  const orphan = personOf(db, "check_ins", "id", undone.id);
  db.exec(`DELETE FROM check_ins WHERE id = '${undone.id}'`);
  // A row left pointing at a merged record.
  insert(db, "people", { id: "p-merged", merged_into: reg(db, kept), merged_at: "2026-12-21T00:00:00.000Z", created_at: "2026-12-20T00:00:00.000Z", updated_at: "2026-12-21T00:00:00.000Z" });
  const stray = rsvp(db, { name: "Stray", event_id: BRUNCH, person_id: "p-merged" });
  insert(db, "sync_runs", { id: "old", source: "people", started_by: "cron", started_at: "2026-11-01T00:00:00.000Z", finished_at: "2026-11-01T00:00:01.000Z", ok: 1 });
  insert(db, "sync_runs", { id: "recent", source: "people", started_by: "cron", started_at: "2026-12-20T00:00:00.000Z", finished_at: "2026-12-20T00:00:01.000Z", ok: 1 });

  // Too new to be sure nothing is about to point at it.
  assert.deepEqual(await tidyPeople(binding(db)), { contacts: 0, removed: 0 });
  assert.equal(reg(db, stray), reg(db, kept));
  assert.deepEqual(rows(db, "SELECT id FROM sync_runs"), [{ id: "recent" }]);

  clock.now = () => NOW + 2 * 60 * 60_000;
  assert.deepEqual(await tidyPeople(binding(db)), { contacts: 0, removed: 1 });
  assert.deepEqual(rows(db, `SELECT count(*) AS n FROM people WHERE id = '${orphan}'`), [{ n: 0 }]);
  // The merged pointer and the person with rows are untouched.
  assert.deepEqual(rows(db, "SELECT id FROM people ORDER BY id").map((p) => p.id).sort(), ["p-merged", reg(db, kept)].sort());
});

test("linking hundreds of rows costs a handful of queries", async () => {
  const db = fresh();
  for (let i = 0; i < 300; i++) rsvp(db, { name: `Guest ${i}`, email: i % 3 ? `guest${i}@example.com` : null, external_user_id: `u-${i}` });
  const tally = { queries: 0 };
  assert.deepEqual(await linkPeople(binding(db, tally), { limit: 300 }), { linked: 300, created: 300, merged: 0, contacts: 200 });
  // One to find the rows, one to look up identities, then people, identities, links
  // and the three email-list statements.
  assert.equal(tally.queries, 8);
});
