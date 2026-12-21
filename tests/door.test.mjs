// The public door endpoints of the Worker, called directly with a SQLite-backed D1
// binding. Guests here are made up; nothing reaches the network.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { EVENT, PAST_EVENT, STORE, addEvent, addGuest, binding, doorDb, rows } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

async function call(db, path, { method = "GET", body, token = STORE.token } = {}) {
  const request = new Request(`https://worker.test.invalid${path}`, {
    method,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(request, { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token });
  // [status, body], with the response headers on the side.
  return Object.defineProperty([res.status, await res.json()], "headers", { value: res.headers });
}

const checkIn = (db, body, event = EVENT) => call(db, `/door/events/${event}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), ...body } });
const checkIns = (db) => rows(db, "SELECT * FROM check_ins ORDER BY checked_in_at, id");
// A check-in row without its person, and that it has one.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const withoutPerson = (list) =>
  list.map(({ person_id, ...row }) => {
    assert.match(person_id, UUID);
    return row;
  });
const NOT_FOUND = [200, { ok: true, result: "not_found" }];

test("the door is closed to anyone without the shared secret", async () => {
  const { db } = doorDb();
  for (const token of [null, "wrong"]) {
    assert.equal((await call(db, `/door/events/${EVENT}`, { token }))[0], 401);
    assert.equal((await call(db, `/door/events/${EVENT}/check-in`, { method: "POST", token, body: { checkInId: crypto.randomUUID(), by: "email", email: "sam@company.com" } }))[0], 401);
  }
  assert.equal(checkIns(db).length, 0);
});

test("an event is described by name, time and place, and never cached", async () => {
  const { db } = doorDb();
  const described = await call(db, `/door/events/${EVENT}`);
  const [status, body] = described;
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, event: { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences" }, guestList: true });
  assert.equal(described.headers.get("Cache-Control"), "no-store");

  addEvent(db, "empty-event", { title: "Open night" });
  assert.equal((await call(db, "/door/events/empty-event"))[1].guestList, false);
});

test("an unknown or malformed event id is not found, for every door request", async () => {
  const { db } = doorDb();
  for (const id of ["nope", "AI-Holiday", "a".repeat(300), "x'--"]) {
    assert.deepEqual(await call(db, `/door/events/${encodeURIComponent(id)}`), [404, { ok: false, error: "not found" }]);
    assert.equal((await checkIn(db, { by: "email", email: "sam@company.com" }, encodeURIComponent(id)))[0], 404);
  }
  assert.equal((await call(db, `/door/events/${EVENT}/guests`))[0], 404);
  assert.equal((await call(db, `/door/events/${EVENT}`, { method: "POST", body: {} }))[0], 405);
  assert.equal((await call(db, `/door/events/${EVENT}/check-in`))[0], 405);
  assert.equal(checkIns(db).length, 0);
});

test("a guest checks in with the email they RSVPed with, whatever its case", async () => {
  const { db, guests } = doorDb();
  const checkInId = crypto.randomUUID();
  const [status, body] = await checkIn(db, { checkInId, by: "email", email: "  SAM@Company.com " });
  assert.equal(status, 200);
  assert.deepEqual(body, {
    ok: true,
    result: "checked_in",
    guest: { firstName: "Sam", partySize: 1, returning: true },
    checkedInAt: new Date(NOW).toISOString(),
    checkInId,
    askBirthday: true,
  });
  assert.deepEqual(withoutPerson(checkIns(db)), [
    { id: checkInId, event_id: EVENT, registration_id: guests.sam.id, name: "Sam Lee", email: "sam@company.com", party_size: 1, method: "self", checked_in_at: new Date(NOW).toISOString(), email_normalized: "sam@company.com" },
  ]);
});

test("a person with a Partiful and an Eventbrite RSVP is one guest with one check-in", async () => {
  const { db, guests } = doorDb();
  const [, first] = await checkIn(db, { by: "email", email: "jordan@example.com" });
  // The going row with the larger party speaks for them; a first-timer here.
  assert.deepEqual(first.guest, { firstName: "Jordan", partySize: 2, returning: false });
  assert.equal(checkIns(db)[0].registration_id, guests.jordan.id);

  const [, again] = await checkIn(db, { by: "email", email: "JORDAN@example.com" });
  assert.equal(again.result, "already");
  assert.equal(checkIns(db).length, 1);
});

test("checking in twice is kind: the same welcome, no second row, no id handed out again", async () => {
  const { db } = doorDb();
  const [, first] = await checkIn(db, { by: "email", email: "sam@company.com" });
  clock.now = () => NOW + 60_000;
  const [status, second] = await checkIn(db, { by: "email", email: "sam@company.com" });
  assert.equal(status, 200);
  assert.deepEqual(second, { ok: true, result: "already", guest: first.guest, checkedInAt: first.checkedInAt });
  assert.equal(checkIns(db).length, 1);
});

test("two devices checking the same guest in at the same moment make one check-in", async () => {
  const { db } = doorDb();
  const results = await Promise.all([
    checkIn(db, { by: "email", email: "jordan@example.com" }),
    checkIn(db, { by: "email", email: "Jordan@Example.com" }),
    checkIn(db, { by: "name", name: "jordan smith" }),
    checkIn(db, { by: "walk_in", name: "Jordan Smith", email: "jordan@example.com" }),
  ]);
  assert.deepEqual(results.map(([status]) => status), [200, 200, 200, 200]);
  assert.deepEqual(results.map(([, body]) => body.result).sort(), ["already", "already", "already", "checked_in"]);
  assert.equal(checkIns(db).length, 1);

  // The same for a walk-in tapping twice, and for one request sent twice.
  const walkIn = { by: "walk_in", name: "New Person", email: "new@example.com" };
  const repeated = { checkInId: crypto.randomUUID(), ...walkIn };
  const taps = await Promise.all([checkIn(db, walkIn), checkIn(db, walkIn), checkIn(db, repeated), checkIn(db, repeated)]);
  assert.deepEqual(taps.map(([, body]) => body.result).sort(), ["already", "already", "already", "checked_in"]);
  assert.equal(checkIns(db).length, 2);
});

test("a guest whose email is not found can check in with their full name", async () => {
  const { db, guests } = doorDb();
  assert.deepEqual(await checkIn(db, { by: "email", email: "sam@other.com" }), NOT_FOUND);

  const [, body] = await checkIn(db, { by: "name", name: "  sam   LEE " });
  assert.equal(body.result, "checked_in");
  assert.deepEqual(body.guest, { firstName: "Sam", partySize: 1, returning: true });
  assert.equal(checkIns(db)[0].registration_id, guests.sam.id);

  // Stored with two spaces, matched with one. No email, so nothing to recognise them by.
  const [, robin] = await checkIn(db, { by: "name", name: "Robin Vale" });
  assert.deepEqual([robin.result, robin.guest, robin.askBirthday], ["checked_in", { firstName: "Robin", partySize: 1, returning: false }, false]);
  assert.equal((await checkIn(db, { by: "name", name: "robin vale" }))[1].result, "already");
  assert.equal(checkIns(db).length, 2);
});

test("a name only matches when it is the whole name and points at one person", async () => {
  const { db } = doorDb();
  // Partial names, near misses and a name two guests share all look the same: not found.
  for (const name of ["Sam", "Lee", "Sam L", "Sam Lee Jr", "Sám Lee", "Taylor Reed", "%", "Sam%"]) {
    assert.deepEqual(await checkIn(db, { by: "name", name }), NOT_FOUND, name);
  }
  assert.equal(checkIns(db).length, 0);
});

test("someone not on the list checks in as a walk-in with their name and email", async () => {
  const { db } = doorDb();
  const checkInId = crypto.randomUUID();
  const [status, body] = await checkIn(db, { checkInId, by: "walk_in", name: " Dana   Fox ", email: "Dana@Example.com" });
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, result: "checked_in", guest: { firstName: "Dana", partySize: 1, returning: false }, checkedInAt: new Date(NOW).toISOString(), checkInId, askBirthday: true });
  assert.deepEqual(withoutPerson(checkIns(db)), [
    { id: checkInId, event_id: EVENT, registration_id: null, name: "Dana Fox", email: "Dana@Example.com", party_size: 1, method: "self", checked_in_at: new Date(NOW).toISOString(), email_normalized: "dana@example.com" },
  ]);
  // No registration is invented for them.
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE email_normalized = 'dana@example.com'")[0].n, 0);
});

test("a walk-in whose email is on the list after all is checked in as that guest", async () => {
  const { db, guests } = doorDb();
  const [, body] = await checkIn(db, { by: "walk_in", name: "Sammy", email: "sam@company.com" });
  assert.deepEqual([body.result, body.guest.firstName], ["checked_in", "Sam"]);
  assert.deepEqual(checkIns(db).map((c) => [c.registration_id, c.name]), [[guests.sam.id, "Sam Lee"]]);
});

test("guests who said maybe, declined or cancelled can still check in, and get the same welcome", async () => {
  const { db, guests } = doorDb();
  const cancelled = addGuest(db, { name: "Quinn Park", email: "quinn@example.com", status: "cancelled", source: "eventbrite" });
  const waitlist = addGuest(db, { name: "Avery Wu", email: "avery@example.com", status: "waitlist", party_size: 3 });
  const replies = [];
  for (const email of ["morgan@example.com", "casey@example.com", "quinn@example.com", "avery@example.com"]) replies.push((await checkIn(db, { by: "email", email }))[1]);

  assert.deepEqual(replies.map((r) => r.result), ["checked_in", "checked_in", "checked_in", "checked_in"]);
  // Nothing in the reply tells the guest (or anyone at their shoulder) how they RSVPed.
  for (const r of replies) assert.deepEqual(Object.keys(r).sort(), ["askBirthday", "checkInId", "checkedInAt", "guest", "ok", "result"]);
  assert.deepEqual(replies.map((r) => Object.keys(r.guest).sort().join()), Array(4).fill("firstName,partySize,returning"));
  // Staff can see the RSVP through the registration each check-in points at.
  assert.deepEqual(
    rows(db, "SELECT r.status FROM check_ins c JOIN registrations r ON r.id = c.registration_id ORDER BY r.status").map((r) => r.status),
    ["cancelled", "declined", "maybe", "waitlist"],
  );
  assert.deepEqual(checkIns(db).map((c) => c.registration_id).sort(), [guests.maybe.id, guests.declined.id, cancelled.id, waitlist.id].sort());
});

test("a returning guest is one who came to, or was going to, an earlier event", async () => {
  const { db } = doorDb();
  const who = async (email) => (await checkIn(db, { by: "email", email }))[1].guest.returning;
  // Going to a later event does not make someone a familiar face yet.
  addEvent(db, "new-year-2027", { title: "New year", starts_at: "2027-01-15T23:00:00.000Z" });
  addGuest(db, { event_id: "new-year-2027", name: "Morgan Hall", email: "morgan@example.com" });
  // A maybe for an earlier event does not either, but having checked in to one does.
  addGuest(db, { event_id: PAST_EVENT, name: "Casey Diaz", email: "casey@example.com", status: "maybe" });
  addGuest(db, { event_id: PAST_EVENT, name: "Taylor Reed", email: "taylor.one@example.com", status: "maybe" });
  db.prepare("INSERT INTO check_ins (id, event_id, registration_id, name, email, email_normalized, party_size, method, checked_in_at) VALUES (?, ?, NULL, 'Taylor Reed', 'taylor.one@example.com', 'taylor.one@example.com', 1, 'staff', '2026-12-12T15:10:00.000Z')").run(crypto.randomUUID(), PAST_EVENT);

  assert.deepEqual(
    [await who("sam@company.com"), await who("jordan@example.com"), await who("morgan@example.com"), await who("casey@example.com"), await who("taylor.one@example.com")],
    [true, false, false, false, true],
  );
});

test("privacy: a lookup that finds nobody says only that, whoever is or is not on the list", async () => {
  const { db } = doorDb();
  addEvent(db, "empty-event", { title: "Open night" });
  const misses = [
    await checkIn(db, { by: "email", email: "stranger@example.com" }),
    // On the list for another event only.
    await checkIn(db, { by: "email", email: "sam@company.com" }, "empty-event"),
    // Close to a real guest's address.
    await checkIn(db, { by: "email", email: "jordan@example.co" }),
    await checkIn(db, { by: "email", email: "%@example.com" }),
    await checkIn(db, { by: "name", name: "Nobody Here" }),
    // Two people share this name; saying so would confirm they are both coming.
    await checkIn(db, { by: "name", name: "Taylor Reed" }),
    await checkIn(db, { by: "name", name: "Jordan" }),
  ];
  for (const miss of misses) assert.deepEqual(miss, NOT_FOUND);

  // A welcome carries a first name, a party size and a familiar-face flag. Never an
  // email, a surname, an RSVP status, another guest or a count of who is here.
  const [, welcome] = await checkIn(db, { by: "email", email: "jordan@example.com" });
  const text = JSON.stringify(welcome);
  for (const secret of ["Smith", "jordan@", "going", "partiful", "eventbrite", "Sam", "registration"]) assert.equal(text.includes(secret), false, secret);
  // And a walk-in's welcome is the same shape as a listed guest's.
  const [, walkIn] = await checkIn(db, { by: "walk_in", name: "Dana Fox", email: "dana@example.com" });
  assert.deepEqual(Object.keys(walkIn).sort(), Object.keys(welcome).sort());
});

test("badly formed check-ins are refused and record nothing", async () => {
  const { db } = doorDb();
  const bad = {
    "no way of matching": { email: "sam@company.com" },
    "unknown way of matching": { by: "phone", email: "sam@company.com" },
    "email missing": { by: "email" },
    "email not an email": { by: "email", email: "sam" },
    "email too long": { by: "email", email: `${"a".repeat(250)}@example.com` },
    "email a list": { by: "email", email: ["sam@company.com"] },
    "name missing": { by: "name", name: "   " },
    "name too long": { by: "name", name: "a".repeat(201) },
    "walk-in without email": { by: "walk_in", name: "Dana Fox" },
    "walk-in without name": { by: "walk_in", email: "dana@example.com" },
    "id not a uuid": { checkInId: "1", by: "email", email: "sam@company.com" },
  };
  for (const [name, body] of Object.entries(bad)) {
    const [status, result] = await checkIn(db, body);
    assert.equal(status, 400, name);
    assert.equal(result.ok, false, name);
  }
  for (const raw of ["{nope", "null", "[]", JSON.stringify({ by: "email", email: "sam@company.com", checkInId: crypto.randomUUID(), pad: "x".repeat(9000) })]) {
    const res = await worker.fetch(
      new Request(`https://worker.test.invalid/door/events/${EVENT}/check-in`, { method: "POST", headers: { Authorization: `Bearer ${STORE.token}` }, body: raw }),
      { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token },
    );
    assert.equal(res.status, 400, raw.slice(0, 20));
  }
  assert.equal(checkIns(db).length, 0);
});

test("names and emails are stored as data, never run as SQL", async () => {
  const { db } = doorDb();
  const name = "Robert'); DROP TABLE check_ins;--";
  assert.deepEqual(await checkIn(db, { by: "name", name }), NOT_FOUND);
  assert.deepEqual(await checkIn(db, { by: "email", email: "x'OR'1'='1@example.com" }), NOT_FOUND);
  assert.equal((await checkIn(db, { by: "walk_in", name, email: "bobby@example.com" }))[1].result, "checked_in");
  assert.deepEqual(checkIns(db).map((c) => c.name), [name]);
});

test("too many misses from one network are slowed down, per event, and recover", async () => {
  const { db } = doorDb();
  const guess = (n, ip = "203.0.113.9") => checkIn(db, { by: "email", email: `guess${n}@example.com`, ip });
  for (let n = 0; n < 60; n++) assert.deepEqual(await guess(n), NOT_FOUND);
  assert.deepEqual(await guess(60), [429, { ok: false, error: "too many attempts" }]);
  // While held back, even a real guest's email gets the same answer.
  assert.equal((await checkIn(db, { by: "email", email: "sam@company.com", ip: "203.0.113.9" }))[0], 429);
  assert.equal(checkIns(db).length, 0);
  // Another network is not affected, and no address is stored anywhere.
  assert.equal((await checkIn(db, { by: "email", email: "sam@company.com", ip: "198.51.100.4" }))[1].result, "checked_in");
  assert.equal(JSON.stringify(rows(db, "SELECT * FROM rate_limits")).includes("203.0.113"), false);

  clock.now = () => NOW + 11 * 60_000;
  assert.deepEqual(await guess(61), NOT_FOUND);
});

test("when the site cannot tell networks apart, nobody is held back for someone else's misses", async () => {
  const { db } = doorDb();
  for (let n = 0; n < 70; n++) assert.deepEqual(await checkIn(db, { by: "email", email: `guess${n}@example.com` }), NOT_FOUND);
  assert.equal((await checkIn(db, { by: "email", email: "sam@company.com", ip: "" }))[1].result, "checked_in");
  assert.equal(rows(db, "SELECT count(*) AS n FROM rate_limits")[0].n, 0);
});

test("a guest who just checked in can add a birthday, month and day only", async () => {
  const { db } = doorDb();
  const [, welcome] = await checkIn(db, { by: "email", email: "sam@company.com" });
  const save = (body, event = EVENT) => call(db, `/door/events/${event}/birthday`, { method: "POST", body });

  assert.deepEqual(await save({ checkInId: welcome.checkInId, month: 2, day: 29 }), [200, { ok: true }]);
  assert.deepEqual(rows(db, "SELECT email_normalized, month, day, source_check_in_id FROM birthdays"), [{ email_normalized: "sam@company.com", month: 2, day: 29, source_check_in_id: welcome.checkInId }]);
  // They can correct it from the same check-in.
  await save({ checkInId: welcome.checkInId, month: 3, day: 1 });
  assert.deepEqual(rows(db, "SELECT month, day FROM birthdays"), [{ month: 3, day: 1 }]);

  for (const [name, body] of Object.entries({
    "no such day": { checkInId: welcome.checkInId, month: 2, day: 30 },
    "day 31 in a 30-day month": { checkInId: welcome.checkInId, month: 4, day: 31 },
    "month 13": { checkInId: welcome.checkInId, month: 13, day: 1 },
    "text": { checkInId: welcome.checkInId, month: "3", day: "1" },
    "a year": { checkInId: welcome.checkInId, month: 1990, day: 1 },
    "no id": { month: 3, day: 1 },
  })) assert.equal((await save(body))[0], 400, name);

  // Not for a check-in that does not exist, belongs to another event, or is long past.
  assert.equal((await save({ checkInId: crypto.randomUUID(), month: 5, day: 5 }))[0], 404);
  assert.equal((await save({ checkInId: welcome.checkInId, month: 5, day: 5 }, PAST_EVENT))[0], 404);
  clock.now = () => NOW + 13 * 60 * 60_000;
  assert.equal((await save({ checkInId: welcome.checkInId, month: 5, day: 5 }))[0], 404);
  assert.deepEqual(rows(db, "SELECT month, day FROM birthdays"), [{ month: 3, day: 1 }]);
});

test("a birthday on file is not asked for again and cannot be overwritten from a later check-in", async () => {
  const { db } = doorDb();
  db.prepare("INSERT INTO birthdays (email_normalized, month, day, source_check_in_id, created_at, updated_at) VALUES ('sam@company.com', 7, 4, 'an-earlier-check-in', '2026-12-12T15:00:00.000Z', '2026-12-12T15:00:00.000Z')").run();

  const [, welcome] = await checkIn(db, { by: "email", email: "sam@company.com" });
  assert.equal(welcome.askBirthday, false);
  // Same reply as a save, so it says nothing about what was already there.
  assert.deepEqual((await call(db, `/door/events/${EVENT}/birthday`, { method: "POST", body: { checkInId: welcome.checkInId, month: 1, day: 1 } })), [200, { ok: true }]);
  assert.deepEqual(rows(db, "SELECT month, day FROM birthdays"), [{ month: 7, day: 4 }]);
});

test("a database failure is a 500 that names no guest", async (t) => {
  const { db } = doorDb();
  db.exec("DROP TABLE check_ins");
  const error = t.mock.method(console, "error", () => {});
  assert.deepEqual(await checkIn(db, { by: "email", email: "sam@company.com" }), [500, { ok: false, error: "database error" }]);
  const logged = JSON.stringify(error.mock.calls.map((c) => c.arguments));
  assert.match(logged, /no such table/);
  assert.equal(/sam|company/i.test(logged), false);
});
