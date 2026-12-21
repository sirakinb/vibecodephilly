// Deleting. The database is the record: a person or an address is deleted there, Resend
// follows, and nothing brings them back. The real Worker code runs against fakes of
// Resend and Partiful. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { linkPeople, tidyPeople } from "../worker/identity.ts";
import { runSource } from "../worker/sync.ts";
import { AUDIENCE, PARTIFUL, RESEND_KEY, fakePartiful, fakeResend } from "./fakes.mjs";
import { EVENT, PAST_EVENT, STORE, addEvent, addGuest, addLogin, addSubmission, binding, buildPeople, callAdmin, crmDb, openDb, personId, router, rows, valid } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T17:00:00.000Z");
const MINUTE = 60_000;
const real = { now: clock.now, sleep: clock.sleep };
const blocked = globalThis.fetch;
beforeEach(() => {
  clock.now = () => NOW;
  clock.sleep = async () => {};
});
afterEach(() => {
  globalThis.fetch = blocked;
});
process.on("exit", () => Object.assign(clock, real));

const at = (minutes) => new Date(NOW + minutes * MINUTE).toISOString();
const later = (minutes) => void (clock.now = () => NOW + minutes * MINUTE);

// Resend (and Partiful, when given events) behind the Worker's `fetch`.
function connect(db, contacts = [], events = []) {
  const resend = fakeResend(contacts);
  const partiful = fakePartiful(events);
  globalThis.fetch = router({ ...resend.handlers, ...partiful.handlers }).fetch;
  const env = { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, RESEND_API_KEY: RESEND_KEY, PARTIFUL_REFRESH_TOKEN: PARTIFUL.refreshToken, PARTIFUL_WEB_API_KEY: PARTIFUL.apiKey };
  const run = (source) => runSource(env, source, { startedBy: "cron", force: true });
  return { resend, partiful, run };
}

// A row as the database holds it once it is in Resend and in step.
const hold = (db, email, over = {}) => {
  const row = { email_normalized: email.toLowerCase(), email, first_name: null, last_name: null, unsubscribed: 0, source: "resend", resend_contact_id: null, subscribed_at: null, resend_synced_at: at(-600), created_at: at(-600), updated_at: at(-600), ...over };
  db.prepare(`INSERT INTO email_contacts (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
};
// Deletes an address the bluntest way there is: SQL by hand. The trigger times the
// removal by the database's own clock, so the test puts it on the test's clock.
const remove = (db, email) => {
  db.prepare("DELETE FROM email_contacts WHERE email_normalized = ?").run(email);
  db.prepare("UPDATE email_removals SET removed_at = ? WHERE email_normalized = ?").run(new Date(clock.now()).toISOString(), email);
};
const removals = (db) => rows(db, "SELECT email_normalized, resend_contact_id, unsubscribed, removed_at, resend_removed_at FROM email_removals ORDER BY 1");
const listed = (db) => rows(db, "SELECT email_normalized FROM email_contacts ORDER BY 1").map((r) => r.email_normalized);
const deletesSent = (resend) => resend.state.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
const PUSHED = { created: 0, updated: 0, unsubscribes_sent: 0, gone: 0, deleted: 0, failed: 0 };

test("an address deleted from the database is deleted in Resend, and nothing that was already here brings it back", async () => {
  const db = openDb();
  const { resend, run } = connect(db, [{ id: "rc-ana", email: "ana@example.com", first_name: "Ana" }, { id: "rc-ben", email: "ben@example.com" }]);
  hold(db, "ana@example.com", { resend_contact_id: "rc-ana", first_name: "Ana" });
  hold(db, "ben@example.com", { resend_contact_id: "rc-ben" });
  addEvent(db, EVENT);
  addGuest(db, { name: "Ana Diaz", email: "ana@example.com" });
  await linkPeople(binding(db));

  remove(db, "ana@example.com");
  assert.deepEqual(removals(db), [{ email_normalized: "ana@example.com", resend_contact_id: "rc-ana", unsubscribed: 0, removed_at: at(0), resend_removed_at: null }]);

  // Before Resend has been told. A pull does not take her for someone new, and the RSVP
  // she already had does not put her back on the list.
  later(1);
  const pulled = await run("resend_pull");
  assert.deepEqual([pulled.ok, pulled.counts.added, pulled.counts.restoring, pulled.counts.deletes_waiting], [true, 0, 0, 0]);
  await linkPeople(binding(db));
  await tidyPeople(binding(db));
  assert.deepEqual(listed(db), ["ben@example.com"]);

  // The push deletes her in Resend, by the id Resend knows her by, and nobody else.
  later(5);
  assert.deepEqual((await run("resend_push")).counts, { ...PUSHED, deleted: 1 });
  assert.deepEqual(deletesSent(resend), [`/audiences/${AUDIENCE}/contacts/rc-ana`]);
  assert.deepEqual([...resend.state.contacts.keys()], ["rc-ben"]);
  assert.equal(removals(db)[0].resend_removed_at, at(5));
  assert.deepEqual(resend.state.strays, []);
  later(10);
  assert.equal((await run("resend_push")).idle, true);
  later(20);
  assert.deepEqual([(await run("resend_pull")).counts.added, listed(db)], [0, ["ben@example.com"]]);

  // The delete did not take: Resend still has her old contact, under another id. The
  // pull notices and the next push deletes it.
  resend.add({ id: "rc-ana-2", email: "ana@example.com" });
  later(35);
  const again = await run("resend_pull");
  assert.deepEqual([again.counts.added, again.counts.deletes_waiting, listed(db)], [0, 1, ["ben@example.com"]]);
  assert.deepEqual([removals(db)[0].resend_contact_id, removals(db)[0].resend_removed_at], ["rc-ana-2", null]);
  later(40);
  assert.deepEqual((await run("resend_push")).counts, { ...PUSHED, deleted: 1 });
  assert.equal(resend.byEmail("ana@example.com"), undefined);

  // A week on, with her RSVP still here, the removal is still remembered.
  later(8 * 24 * 60);
  await tidyPeople(binding(db));
  assert.deepEqual([removals(db).length, listed(db)], [1, ["ben@example.com"]]);

  // Someone adds her in Resend by hand, after the delete. That is a new contact, and
  // it comes in like any other.
  resend.add({ id: "rc-ana-3", email: "ana@example.com", created_at: "2026-12-30 09:00:00.000000+00" });
  later(9 * 24 * 60);
  assert.equal((await run("resend_pull")).counts.added, 1);
  assert.deepEqual([listed(db), removals(db)], [["ana@example.com", "ben@example.com"], []]);
  assert.equal(resend.byEmail("ana@example.com").id, "rc-ana-3");
});

test("an address that was never in Resend is deleted by its address, and one Resend does not have counts as done", async () => {
  const db = openDb();
  const { resend, run } = connect(db, [{ id: "rc-cy", email: "cy@example.com" }]);
  // Cy is in Resend, though the database never learned the id. Dee never got there.
  hold(db, "cy@example.com", { resend_synced_at: null });
  hold(db, "dee@example.com", { resend_synced_at: null });
  remove(db, "cy@example.com");
  remove(db, "dee@example.com");

  assert.deepEqual((await run("resend_push")).counts, { ...PUSHED, deleted: 2 });
  assert.deepEqual(deletesSent(resend), [`/audiences/${AUDIENCE}/contacts/cy%40example.com`, `/audiences/${AUDIENCE}/contacts/dee%40example.com`]);
  assert.equal(resend.state.contacts.size, 0);
  assert.equal(removals(db).every((r) => r.resend_removed_at === at(0)), true);

  // An id that someone on the list holds is never used for a delete: the address is.
  hold(db, "eve@example.com", { resend_contact_id: "rc-shared" });
  hold(db, "fay@example.com", { resend_synced_at: null });
  resend.add({ id: "rc-shared", email: "eve@example.com" });
  remove(db, "fay@example.com");
  db.exec("UPDATE email_removals SET resend_contact_id = 'rc-shared' WHERE email_normalized = 'fay@example.com'");
  await run("resend_push");
  assert.deepEqual([deletesSent(resend).at(-1), resend.byEmail("eve@example.com").id], [`/audiences/${AUDIENCE}/contacts/fay%40example.com`, "rc-shared"]);
  db.exec("DELETE FROM email_contacts WHERE email_normalized = 'eve@example.com'; DELETE FROM email_removals WHERE email_normalized IN ('eve@example.com', 'fay@example.com')");

  // With nothing of either address left here, both are forgotten after a week.
  later(6 * 24 * 60);
  await tidyPeople(binding(db));
  assert.equal(removals(db).length, 2);
  later(8 * 24 * 60);
  await tidyPeople(binding(db));
  assert.deepEqual(removals(db), []);
});

test("deletes are bounded and survive a failure: ten a run, the rest next time, and a refusal is tried again", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = openDb();
  const contacts = Array.from({ length: 13 }, (_, i) => ({ id: `rc-${String(i).padStart(2, "0")}`, email: `person${String(i).padStart(2, "0")}@example.com` }));
  const { resend, run } = connect(db, contacts);
  for (const c of contacts) hold(db, c.email, { resend_contact_id: c.id });
  for (const c of contacts.slice(0, 12)) remove(db, c.email);

  resend.state.fail.DELETE = 500;
  const failed = await run("resend_push");
  assert.deepEqual([failed.ok, failed.counts.deleted, failed.counts.failed, resend.state.contacts.size], [false, 0, 10, 13]);
  assert.equal(removals(db).every((r) => r.resend_removed_at === null), true);

  resend.state.fail = {};
  later(5);
  const first = await run("resend_push");
  assert.deepEqual([first.ok, first.counts.deleted, first.more], [true, 10, true]);
  later(6);
  const second = await run("resend_push");
  assert.deepEqual([second.counts.deleted, second.more], [2, false]);
  // The one who was not deleted is the one left.
  assert.deepEqual([...resend.state.contacts.keys()], ["rc-12"]);
  assert.deepEqual(listed(db), ["person12@example.com"]);
});

test("an unsubscribe outlives a delete: if the address comes back, it comes back unsubscribed", async () => {
  const db = openDb();
  const { resend, run } = connect(db, [{ id: "rc-una", email: "una@example.com", unsubscribed: true }, { id: "rc-val", email: "val@example.com" }]);
  hold(db, "una@example.com", { resend_contact_id: "rc-una", unsubscribed: 1 });
  hold(db, "val@example.com", { resend_contact_id: "rc-val" });
  remove(db, "una@example.com");
  remove(db, "val@example.com");
  assert.deepEqual((await run("resend_push")).counts, { ...PUSHED, deleted: 2 });
  assert.equal(resend.state.contacts.size, 0);

  // Long after, the one that holds an unsubscribe is still remembered.
  later(30 * 24 * 60);
  await tidyPeople(binding(db));
  assert.deepEqual(removals(db).map((r) => [r.email_normalized, r.unsubscribed]), [["una@example.com", 1]]);

  // Both fill in a form. Each is a contact again: Una unsubscribed, Val subscribed.
  await addSubmission(db, { ...valid.talent, name: "Una Okafor", email: "Una@Example.com" }, at(30 * 24 * 60));
  await addSubmission(db, { ...valid.talent, name: "Val Novak", email: "val@example.com" }, at(30 * 24 * 60));
  assert.deepEqual(rows(db, "SELECT email_normalized, unsubscribed, source FROM email_contacts ORDER BY 1"), [
    { email_normalized: "una@example.com", unsubscribed: 1, source: "website" },
    { email_normalized: "val@example.com", unsubscribed: 0, source: "website" },
  ]);
  assert.deepEqual(removals(db), []);
  later(30 * 24 * 60 + 5);
  assert.deepEqual((await run("resend_push")).counts, { ...PUSHED, created: 2, unsubscribes_sent: 1 });
  assert.deepEqual([resend.byEmail("una@example.com").unsubscribed, resend.byEmail("val@example.com").unsubscribed], [true, false]);
  assert.equal(JSON.stringify(resend.state.calls.map((c) => c.body)).includes('"unsubscribed":false'), false);
});

test("deleting a person removes everything held about them, here and in Resend", async () => {
  const { db, guests, master, door } = await crmDb();
  const { resend, run } = connect(db, [{ id: "rc-sam", email: "sam@company.com", first_name: "Sam", last_name: "Lee" }, { id: "rc-casey", email: "casey@example.com" }]);
  db.prepare("UPDATE email_contacts SET resend_contact_id = 'rc-sam', resend_synced_at = updated_at WHERE email_normalized = 'sam@company.com'").run();
  db.prepare("UPDATE email_contacts SET resend_contact_id = 'rc-casey', resend_synced_at = updated_at WHERE email_normalized = 'casey@example.com'").run();
  const post = (login, path, body = {}) => callAdmin(db, `/admin/crm${path}`, { method: "POST", login, body });
  const sam = personId(db, "sam@company.com");

  // Sam has two RSVPs, a form, a check-in, a second address, a corrected name, a note
  // and a tag. Someone else was checked in against Sam's RSVP for the earlier event.
  await addSubmission(db, { ...valid.talent, name: "Sam Lee", email: "sam@company.com" }, at(-60));
  assert.equal((await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: master.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.sam.id } }))[0], 200);
  db.prepare("INSERT INTO person_identities (kind, value, person_id, created_at) VALUES ('email', 'sam.lee@home.example', ?, ?)").run(sam, at(-30));
  await post(master.id, `/people/${sam}/name`, { name: "Samira Lee" });
  await post(master.id, `/people/${sam}/notes`, { body: "Offered a venue." });
  await post(master.id, `/people/${sam}/tags`, { tag: "host" });
  const earlier = rows(db, `SELECT id FROM registrations WHERE person_id = '${sam}' AND event_id = '${PAST_EVENT}'`)[0].id;
  db.prepare("INSERT INTO check_ins (id, event_id, registration_id, name, email, email_normalized, party_size, method, checked_in_at) VALUES ('k-friend', ?, ?, 'Pat Friend', 'pat@example.com', 'pat@example.com', 1, 'staff', ?)").run(PAST_EVENT, earlier, at(-9 * 24 * 60));
  await buildPeople(db);
  const count = (table, where = "1 = 1") => rows(db, `SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0].n;
  const before = { people: count("people"), registrations: count("registrations"), contacts: count("email_contacts"), version: rows(db, `SELECT version FROM event_activity WHERE event_id = '${EVENT}'`)[0].version };

  // Not without a plain yes, and not for a door login.
  assert.equal((await post(master.id, `/people/${sam}/delete`))[0], 400);
  assert.equal((await post(door.id, `/people/${sam}/delete`, { confirm: true }))[0], 403);
  assert.equal(count("people"), before.people);

  later(1);
  assert.deepEqual(await post(master.id, `/people/${sam}/delete`, { confirm: true }), [200, { ok: true, personId: sam, addresses: 1, registrations: 2, checkIns: 1, submissions: 1 }]);

  // Nothing of Sam is left, and nobody else lost anything.
  for (const table of ["registrations", "check_ins", "submissions", "email_contacts", "person_identities", "person_notes", "person_tags", "person_profiles", "person_index", "person_terms"]) assert.equal(count(table, `person_id = '${sam}'`), 0, table);
  assert.deepEqual([count("people", `id = '${sam}'`), count("people"), count("registrations"), count("email_contacts")], [0, before.people - 1, before.registrations - 2, before.contacts - 1]);
  const everything = JSON.stringify(["people", "person_identities", "registrations", "check_ins", "submissions", "email_contacts", "person_notes", "person_tags", "person_profiles", "person_index", "person_terms", "audit_log", "birthdays"].map((table) => rows(db, `SELECT * FROM ${table}`)));
  for (const trace of ["sam@company.com", "sam.lee@home.example", "Sam Lee", "Samira", "Offered a venue"]) assert.equal(everything.includes(trace), false, trace);
  // The friend's arrival stays, no longer tied to an RSVP that is gone.
  assert.deepEqual(rows(db, "SELECT name, registration_id FROM check_ins WHERE id = 'k-friend'"), [{ name: "Pat Friend", registration_id: null }]);
  // Staff screens for tonight's event are told to look again.
  assert.equal(rows(db, `SELECT version FROM event_activity WHERE event_id = '${EVENT}'`)[0].version, before.version + 1);
  // The People list and the record no longer have them.
  assert.equal((await callAdmin(db, "/admin/crm/people?q=sam", { login: master.id }))[1].people.length, 0);
  assert.equal((await callAdmin(db, `/admin/crm/people/${sam}`, { login: master.id }))[0], 404);
  assert.equal((await post(master.id, `/people/${sam}/delete`, { confirm: true }))[0], 404);

  // The audit trail says who deleted a person and how much went with them, and
  // nothing about who they were. Earlier lines about them keep only what was done.
  const trail = rows(db, "SELECT action, actor_label, via, person_id, detail FROM audit_log ORDER BY at, rowid");
  assert.deepEqual(trail.at(-1), { action: "person.delete", actor_label: "Aki", via: "portal", person_id: null, detail: JSON.stringify({ personId: sam, addresses: 1, registrations: 2, checkIns: 1, submissions: 1 }) });
  assert.deepEqual(trail.slice(0, -1).map((a) => [a.action, a.person_id, a.detail]), [["check_in.create", null, "{}"], ["person.rename", null, "{}"], ["person.note", null, "{}"], ["person.tag_add", null, "{}"]]);

  // Resend is told at the next push: Sam's contact is deleted there, and only Sam's.
  assert.deepEqual(removals(db), [{ email_normalized: "sam@company.com", resend_contact_id: "rc-sam", unsubscribed: 0, removed_at: at(1), resend_removed_at: null }]);
  later(5);
  const pushed = await run("resend_push");
  assert.deepEqual([pushed.counts.deleted, deletesSent(resend)], [1, [`/audiences/${AUDIENCE}/contacts/rc-sam`]]);
  assert.deepEqual([resend.byEmail("sam@company.com"), resend.byEmail("casey@example.com").id], [undefined, "rc-casey"]);

  // Their RSVPs are still on the platforms. Written again, as a sync or an import
  // would, they do not come back, and no person is made for them.
  assert.equal(count("registration_removals"), 2);
  addGuest(db, { ...guests.sam, id: crypto.randomUUID() });
  await buildPeople(db);
  later(20);
  await run("resend_pull");
  assert.deepEqual([count("registrations"), count("people"), count("email_contacts", "email_normalized = 'sam@company.com'")], [before.registrations - 2, before.people - 1, 0]);

  // If Sam turns up again of their own accord, they start afresh.
  later(60);
  await addSubmission(db, { ...valid.speak, name: "Sam Lee", email: "sam@company.com" }, at(60));
  const back = personId(db, "sam@company.com");
  assert.notEqual(back, sam);
  assert.deepEqual(rows(db, "SELECT unsubscribed, source FROM email_contacts WHERE email_normalized = 'sam@company.com'"), [{ unsubscribed: 0, source: "website" }]);
  assert.deepEqual(removals(db), []);
});

test("deleting a person takes the records merged into theirs too, and leaves a stranger alone", async () => {
  const { db, master } = await crmDb();
  connect(db);
  const post = (path, body = {}) => callAdmin(db, `/admin/crm${path}`, { method: "POST", login: master.id, body });
  const [one, two, jordan] = [personId(db, "taylor.one@example.com"), personId(db, "taylor.two@example.com"), personId(db, "jordan@example.com")];
  const merged = (await post(`/people/${one}/merge`, { otherId: two }))[1];
  const people = rows(db, "SELECT count(*) AS n FROM people")[0].n;

  // Asked for by the id that was merged away: the record that carries on is deleted.
  assert.deepEqual((await post(`/people/${merged.mergedId}/delete`, { confirm: true }))[1], { ok: true, personId: merged.personId, addresses: 2, registrations: 2, checkIns: 0, submissions: 0 });
  assert.equal(rows(db, "SELECT count(*) AS n FROM people")[0].n, people - 2);
  assert.deepEqual(rows(db, "SELECT email_normalized FROM email_removals ORDER BY 1").map((r) => r.email_normalized), ["taylor.one@example.com", "taylor.two@example.com"]);
  // Jordan, with two RSVPs of their own, is untouched.
  assert.equal(rows(db, `SELECT count(*) AS n FROM registrations WHERE person_id = '${jordan}'`)[0].n, 2);
  assert.equal((await post(`/people/${crypto.randomUUID()}/delete`, { confirm: true }))[0], 404);
  assert.equal((await post("/people/not-an-id/delete", { confirm: true }))[0], 404);
});

test("a guest deleted here stays deleted when Partiful's list is read again", async () => {
  const db = openDb();
  const PARTIFUL_EVENT = "a0MvJ1QbAsidvRt5SV4c";
  db.prepare("INSERT INTO events (id, title, starts_at, venue, partiful_event_id, created_at) VALUES (?, 'AI Holiday Soirée', '2026-12-21T17:30:00-05:00', 'The Ritz-Carlton Residences', ?, '2026-12-01T00:00:00.000Z')").run(EVENT, PARTIFUL_EVENT);
  const questions = [{ id: "q-email", text: "What is your email address?", type: "text" }];
  const guest = (i) => ({ id: `guest${i}`, name: `Guest ${i}`, status: "GOING", count: 1, rsvpDate: "2026-12-10T15:00:00.123Z", userId: `user${i}`, answers: { "q-email": `guest${i}@example.com` } });
  const { run } = connect(db, [], [{ id: PARTIFUL_EVENT, title: "AI Holiday Soirée", startDate: "2026-12-21T22:30:00.000Z", questions, guests: [1, 2, 3, 4, 5, 6].map(guest) }]);
  const master = await addLogin(db, "master", null, "Aki");

  assert.equal((await run("partiful")).ok, true);
  await buildPeople(db);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 6);
  const three = personId(db, "guest3@example.com");
  assert.equal((await callAdmin(db, `/admin/crm/people/${three}/delete`, { method: "POST", login: master.id, body: { confirm: true } }))[0], 200);

  // Partiful still lists all six. Five are held, nobody is marked removed, and guest 3
  // is not a person again, however often the list is read.
  for (const minutes of [5, 10, 15]) {
    later(minutes);
    const read = await run("partiful");
    assert.deepEqual([read.ok, read.counts.removed ?? 0], [true, 0]);
    await buildPeople(db);
  }
  assert.deepEqual(rows(db, "SELECT external_id FROM registrations ORDER BY 1").map((r) => r.external_id), ["guest1", "guest2", "guest4", "guest5", "guest6"]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE status = 'removed'")[0].n, 0);
  assert.equal(personId(db, "guest3@example.com"), undefined);
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE email_normalized = 'guest3@example.com'")[0].n, 0);
  assert.deepEqual(rows(db, "SELECT event_id, source, external_id FROM registration_removals"), [{ event_id: EVENT, source: "partiful", external_id: "guest3" }]);

  // Letting them back in is deleting the removal: the next read stores them again.
  db.exec("DELETE FROM registration_removals");
  later(20);
  await run("partiful");
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 6);
});

test("the door is untouched by all this: a walk-in whose address was once deleted checks in and is a contact again", async () => {
  const { db, master } = await crmDb();
  connect(db);
  hold(db, "walker@example.com", { resend_contact_id: "rc-walker", unsubscribed: 1 });
  remove(db, "walker@example.com");

  later(30);
  const [status, body] = await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: master.id, body: { checkInId: crypto.randomUUID(), walkIn: { name: "Wren Walker", email: "walker@example.com" } } });
  assert.deepEqual([status, body.ok], [200, true]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins WHERE email_normalized = 'walker@example.com'")[0].n, 1);
  await buildPeople(db);
  // On the list again, and still unsubscribed.
  assert.deepEqual(rows(db, "SELECT unsubscribed, source FROM email_contacts WHERE email_normalized = 'walker@example.com'"), [{ unsubscribed: 1, source: "walk_in" }]);
  assert.deepEqual(removals(db), []);
});
