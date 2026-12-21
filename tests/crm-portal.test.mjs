// The website's server side of the CRM and of the check-in window: the functions the
// pages and server actions call, run against the real Worker code with a SQLite-backed
// D1 binding. No other host has a fake, so a call anywhere else fails the test.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addNote, changeTag, createEvent, deletePerson, listActivity, listEventsDetailed, listPeople, loadPerson, mergePeople, peopleOptions, peopleQuery, renamePerson, runSync, setCheckIn, syncAlerts, syncHealth, unsubscribePerson } from "../src/lib/admin/crm.ts";
import { SESSION_MS } from "../src/lib/admin/session.ts";
import { guestCheckIn, loadDoorEvent } from "../src/lib/door/checkin.ts";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { EVENT, PAST_EVENT, STORE, crmDb, json, personId, router, rows, workerEnv } from "./helpers.mjs";

const HOST = new URL(STORE.url).host;
const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

const sessionFor = (login, event = null) => ({ lid: login.id, label: login.label, role: login.role, event, exp: NOW + SESSION_MS });

// Options that point the site's Worker client at the real Worker code, in process.
function connect(db, handler) {
  const net = router({ [HOST]: handler ?? ((url, init) => worker.fetch(new Request(url, init), workerEnv(db))) });
  return { net, options: { config: STORE, fetch: net.fetch, backoffMs: () => 0 } };
}

// Every CRM call a page or an action can make, for a given person and another.
const everything = (person, other) => ({
  listPeople: (s, o) => listPeople(s, { q: "sam" }, o),
  peopleOptions: (s, o) => peopleOptions(s, o),
  loadPerson: (s, o) => loadPerson(s, person, o),
  renamePerson: (s, o) => renamePerson(s, person, "Changed Name", o),
  addNote: (s, o) => addNote(s, person, "A note", o),
  changeTag: (s, o) => changeTag(s, person, "vip", false, o),
  unsubscribePerson: (s, o) => unsubscribePerson(s, person, o),
  deletePerson: (s, o) => deletePerson(s, person, o),
  mergePeople: (s, o) => mergePeople(s, person, other, o),
  listEventsDetailed: (s, o) => listEventsDetailed(s, {}, o),
  createEvent: (s, o) => createEvent(s, { title: "Sneaky", startsAt: "2027-01-15T18:30" }, o),
  setCheckIn: (s, o) => setCheckIn(s, EVENT, "closed", o),
  syncAlerts: (s, o) => syncAlerts(s, o),
  syncHealth: (s, o) => syncHealth(s, o),
  runSync: (s, o) => runSync(s, "people", o),
  listActivity: (s, o) => listActivity(s, undefined, o),
});

test("a door login is refused by the website before the Worker is ever asked", async () => {
  const { db, events, door } = await crmDb();
  const { net, options } = connect(db);
  const [person, other] = [personId(db, "sam@company.com"), personId(db, "casey@example.com")];
  for (const session of [sessionFor(events), sessionFor(door, EVENT)]) {
    for (const [name, call] of Object.entries(everything(person, other))) {
      assert.deepEqual(await call(session, options), { ok: false, reason: "forbidden", message: undefined }, `${session.role} ${name}`);
    }
  }
  assert.equal(net.calls.length, 0);
});

test("a session that claims to be master is still checked against the database by the Worker", async () => {
  const { db, events, door } = await crmDb();
  const { net, options } = connect(db);
  const [person, other] = [personId(db, "sam@company.com"), personId(db, "casey@example.com")];
  const before = JSON.stringify(["person_notes", "person_tags", "audit_log", "events", "email_contacts", "people"].map((t) => rows(db, `SELECT * FROM ${t} ORDER BY 1, 2`)));
  // A cookie forged to say master, for a login the database knows as a door login.
  for (const login of [events, door]) {
    const forged = { ...sessionFor(login), role: "master", event: null };
    for (const [name, call] of Object.entries(everything(person, other))) assert.equal((await call(forged, options)).reason, "forbidden", name);
  }
  // And one for a login that does not exist is told to sign in again.
  assert.equal((await listPeople({ ...sessionFor(events), lid: "nobody00", role: "master" }, {}, options)).reason, "login");
  assert.ok(net.calls.length > 0);
  assert.equal(JSON.stringify(["person_notes", "person_tags", "audit_log", "events", "email_contacts", "people"].map((t) => rows(db, `SELECT * FROM ${t} ORDER BY 1, 2`))), before);
});

test("a master login reads and changes people through the website", async () => {
  const { db, master } = await crmDb();
  const { options } = connect(db);
  const session = sessionFor(master);
  const [sam, one, two] = [personId(db, "sam@company.com"), personId(db, "taylor.one@example.com"), personId(db, "taylor.two@example.com")];

  const listed = await listPeople(session, { q: "sam", status: "subscribed" }, options);
  assert.deepEqual([listed.ok, listed.data.people.map((p) => p.name), listed.data.total], [true, ["Sam Lee"], 1]);
  const picks = await peopleOptions(session, options);
  assert.deepEqual([picks.data.events.map((e) => e.id), picks.data.forms.length, picks.data.tags], [[EVENT, PAST_EVENT], 5, []]);

  assert.deepEqual((await renamePerson(session, sam, "Samira Lee", options)).data, { ok: true, personId: sam, name: "Samira Lee" });
  assert.equal((await addNote(session, sam, "Offered a venue.", options)).ok, true);
  assert.deepEqual((await changeTag(session, sam, "Host", false, options)).data.tag, "host");
  assert.deepEqual((await changeTag(session, sam, "host", true, options)).data.changed, true);
  const record = await loadPerson(session, sam, options);
  assert.deepEqual([record.data.person.name, record.data.person.correctedName, record.data.notes.map((n) => [n.body, n.by])], ["Samira Lee", true, [["Offered a venue.", "Aki"]]]);
  assert.deepEqual((await unsubscribePerson(session, sam, options)).data.addresses, 1);
  const merged = await mergePeople(session, one, two, options);
  assert.equal(merged.ok, true);
  assert.equal((await loadPerson(session, merged.data.mergedId, options)).data.mergedFrom, merged.data.mergedId);
  // All in the same instant here, so only what was recorded is checked, not its order.
  assert.deepEqual((await listActivity(session, undefined, options)).data.entries.map((e) => e.action).sort(), ["person.merge", "person.note", "person.rename", "person.tag_add", "person.tag_remove", "person.unsubscribe"]);

  // What is wrong is said plainly, and most of it is caught before the Worker is asked.
  assert.deepEqual(await renamePerson(session, sam, "   ", options), { ok: false, reason: "invalid", message: "A name must be 1 to 200 characters." });
  assert.deepEqual(await addNote(session, sam, "x".repeat(4001), options), { ok: false, reason: "invalid", message: "A note must be 1 to 4,000 characters." });
  assert.equal((await changeTag(session, sam, "<b>", false, options)).reason, "invalid");
  assert.equal((await unsubscribePerson(session, sam, options)).data.alreadyUnsubscribed, true);
  assert.deepEqual([(await mergePeople(session, sam, sam, options)).reason, (await mergePeople(session, sam, "x", options)).reason], ["conflict", "not_found"]);
  for (const id of ["", "x", "../../sync/run/people", `${sam}/merge`, "' OR 1=1"]) assert.equal((await loadPerson(session, id, options)).reason, "not_found", id);
  assert.equal((await loadPerson(session, crypto.randomUUID(), options)).reason, "not_found");

  // Deleting is the last word on a person: the record is gone, and so is asking again.
  const deleted = await deletePerson(session, sam, options);
  assert.deepEqual([deleted.ok, deleted.data.personId, deleted.data.addresses], [true, sam, 1]);
  assert.equal((await loadPerson(session, sam, options)).reason, "not_found");
  assert.equal((await deletePerson(session, sam, options)).reason, "not_found");
  assert.equal((await deletePerson(session, "../../sync/run/people", options)).reason, "not_found");
});

test("a master login sees events, makes one, switches check-in, and reads and runs the sync", async () => {
  const { db, master } = await crmDb();
  const { options } = connect(db);
  const session = sessionFor(master);

  const events = await listEventsDetailed(session, {}, options);
  assert.deepEqual(events.data.events.map((e) => [e.id, e.upcoming, e.going, e.checkIn.open]), [[EVENT, true, 5, true], [PAST_EVENT, false, 1, false]]);
  const made = await createEvent(session, { title: "Pizza Night", startsAt: "2027-01-15T18:30", venue: "Indy Hall" }, options);
  assert.deepEqual([made.data.event.id, made.data.event.startsAt], ["pizza-night-2027-01-15", "2027-01-15T23:30:00.000Z"]);
  assert.deepEqual(await createEvent(session, { title: " ", startsAt: "2027-01-15T18:30" }, options), { ok: false, reason: "invalid", message: "An event needs a title of 1 to 200 characters." });
  assert.equal((await createEvent(session, { title: "No time", startsAt: "" }, options)).reason, "invalid");
  assert.equal((await createEvent(session, { title: "Bad time", startsAt: "soon" }, options)).reason, "invalid");

  assert.deepEqual((await setCheckIn(session, PAST_EVENT, "open", options)).data.event.checkIn.mode, "open");
  assert.deepEqual([(await setCheckIn(session, PAST_EVENT, "ajar", options)).reason, (await setCheckIn(session, "Not A Slug", "open", options)).reason, (await setCheckIn(session, "no-such-event", "open", options)).reason], ["invalid", "not_found", "not_found"]);

  const health = await syncHealth(session, options);
  assert.deepEqual([health.data.sources.length, health.data.sources[4].status, health.data.totals.people], [5, "ok", 7]);
  assert.deepEqual((await syncAlerts(session, options)).data.alerts, []);
  const ran = await runSync(session, "people", options);
  assert.deepEqual([ran.data.run.source, ran.data.run.ok], ["people", true]);
  assert.equal((await runSync(session, "everything", options)).reason, "not_found");
  // A failing source shows up as an alert on every page.
  db.prepare("UPDATE sync_state SET consecutive_failures = 3, last_error = 'partiful: sign-in was refused', last_checked_at = ? WHERE source = 'partiful'").run(new Date(NOW).toISOString());
  assert.deepEqual((await syncAlerts(session, options)).data.alerts, [{ source: "partiful", status: "failing", error: "partiful: sign-in was refused", warning: null }]);
});

test("when the Worker is down or the login is revoked, the website says which, and changes are not sent twice", async () => {
  const { db, master } = await crmDb();
  const session = sessionFor(master);
  const sam = personId(db, "sam@company.com");
  // Down: nothing is known to have changed, and a change is tried once.
  let sent = 0;
  const down = connect(db, async () => {
    sent++;
    return json(503, { ok: false, error: "down" });
  });
  assert.deepEqual(await addNote(session, sam, "A note", down.options), { ok: false, reason: "unavailable" });
  assert.equal(sent, 1);
  assert.equal((await createEvent(session, { title: "Once", startsAt: "2027-01-15T18:30" }, down.options)).reason, "unavailable");
  assert.equal(sent, 2);
  assert.equal((await listPeople(session, {}, down.options)).reason, "unavailable");
  // Revoked: sign in again.
  db.prepare("UPDATE admin_logins SET revoked_at = ? WHERE id = ?").run("2026-12-21T22:00:00.000Z", master.id);
  assert.equal((await listPeople(session, {}, connect(db).options)).reason, "login");
  assert.equal((await addNote(session, sam, "A note", connect(db).options)).reason, "login");
  assert.equal(rows(db, "SELECT count(*) AS n FROM person_notes")[0].n, 0);
});

test("filters travel in the address, and only the ones that are set", () => {
  assert.equal(peopleQuery({}), "");
  assert.equal(peopleQuery({ q: "  sam lee ", status: "", attended: false }), "?q=sam+lee");
  assert.equal(peopleQuery({ q: "a&b=c", event: EVENT, eventMode: "attended", attended: true, returning: true, sort: "recent", cursor: "abc" }), `?q=a%26b%3Dc&event=${EVENT}&eventMode=attended&sort=recent&cursor=abc&attended=1&returning=1`);
});

test("the check-in page knows when guest check-in is closed, and a guest is told so", async () => {
  const { db, master } = await crmDb();
  const { options } = connect(db);
  // Tonight is open, and the page gets exactly what it always has.
  assert.deepEqual(await loadDoorEvent(EVENT, options), { state: "open", event: { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences" }, guestList: true });
  assert.equal((await guestCheckIn(EVENT, { by: "email", email: "sam@company.com" }, "203.0.113.5", options)).state, "in");

  // An event that is over is described as closed, and a check-in sent anyway is refused.
  const past = await loadDoorEvent(PAST_EVENT, options);
  assert.deepEqual([past.state, past.event.title, past.closed], ["closed", "Brunch & Building", { reason: "after", opensAt: "2026-12-12T05:00:00.000Z" }]);
  assert.deepEqual(await guestCheckIn(PAST_EVENT, { by: "email", email: "sam@company.com" }, "203.0.113.5", options), { state: "closed" });
  // A master login opens it, and it works again.
  await setCheckIn(sessionFor(master), PAST_EVENT, "open", options);
  assert.equal((await loadDoorEvent(PAST_EVENT, options)).state, "open");
  assert.equal((await guestCheckIn(PAST_EVENT, { by: "email", email: "sam@company.com" }, "203.0.113.5", options)).state, "in");
  await setCheckIn(sessionFor(master), EVENT, "closed", options);
  assert.deepEqual((await loadDoorEvent(EVENT, options)).closed, { reason: "override", opensAt: "2026-12-21T05:00:00.000Z" });
  // A Worker from before the window existed says nothing about it: that is open.
  const old = connect(db, async () => json(200, { ok: true, event: { id: EVENT, title: "AI Holiday Soirée", startsAt: null, venue: null }, guestList: true }));
  assert.equal((await loadDoorEvent(EVENT, old.options)).state, "open");
});
