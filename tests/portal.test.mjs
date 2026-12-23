// The website's server side of the door and the admin portal: the signed session, and
// the functions the pages call, run against the real Worker code with a SQLite-backed
// D1 binding. No other host has a fake, so a call anywhere else fails the test.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { checkInGuest, eventPulse, findByEmail, guestInsights, listEvents, loadEvent, signIn, undoCheckIn } from "../src/lib/admin/portal.ts";
import { SESSION_MS, canOpen, readSession, sessionSecret, signSession } from "../src/lib/admin/session.ts";
import { callWorker } from "../src/lib/door/api.ts";
import { guestCheckIn, loadDoorEvent, saveBirthday } from "../src/lib/door/checkin.ts";
import { createPasscode } from "../src/lib/door/passcode.ts";
import { buildSql, createLogin } from "../scripts/create-admin-login.mjs";
import { EVENT, PAST_EVENT, STORE, binding, doorDb, json, router, rows } from "./helpers.mjs";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";

const HOST = new URL(STORE.url).host;
const SECRET = "a-test-session-secret-that-is-long-enough";
const NOW = Date.parse("2026-12-21T22:45:00.000Z");
// The Worker's clock is held at the evening of the event, so guest check-in is open
// whatever day the tests are run.
const realNow = clock.now;
beforeEach(() => {
  clock.now = () => NOW;
});
afterEach(() => {
  clock.now = realNow;
});
const session = (over = {}) => ({ lid: "abcd2345", label: "Door tablet", role: "event", event: EVENT, exp: NOW + SESSION_MS, ...over });

// Options that point the site's Worker client at the real Worker code, in process.
function connect(db, handler) {
  const net = router({ [HOST]: handler ?? ((url, init) => worker.fetch(new Request(url, init), { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, ADMIN_LOGIN_DELAY_MS: "0" })) });
  return { net, options: { config: STORE, fetch: net.fetch, backoffMs: () => 0 } };
}

async function addLogin(db, role, eventId = null) {
  const made = await createPasscode(1000);
  db.prepare("INSERT INTO admin_logins (id, label, role, event_id, passcode_salt, passcode_hash, passcode_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(made.id, `${role} login`, role, eventId, made.salt, made.hash, made.iterations, "2026-12-20T00:00:00.000Z");
  return { passcode: made.passcode, session: session({ lid: made.id, label: `${role} login`, role, event: eventId }) };
}

test("a session survives the round trip and nothing else is accepted", () => {
  const token = signSession(session(), SECRET);
  assert.deepEqual(readSession(token, SECRET, NOW), session());
  assert.deepEqual(readSession(signSession(session({ role: "master", event: null }), SECRET), SECRET, NOW), session({ role: "master", event: null }));

  assert.equal(readSession(undefined, SECRET, NOW), null);
  assert.equal(readSession("", SECRET, NOW), null);
  assert.equal(readSession(token, null, NOW), null);
  assert.equal(readSession(token, "another-secret-that-is-also-long-enough", NOW), null);
  assert.equal(readSession(`${token}x`, SECRET, NOW), null);
  assert.equal(readSession(`${token}.extra`, SECRET, NOW), null);
  assert.equal(readSession("x".repeat(3000), SECRET, NOW), null);
});

test("a tampered session is rejected: role, event, expiry or signature", () => {
  const [version, payload, signature] = signSession(session(), SECRET).split(".");
  const forge = (claims) => Buffer.from(JSON.stringify({ ...session(), ...claims })).toString("base64url");

  // Changing any claim without the secret breaks the signature.
  for (const claims of [{ role: "master", event: null }, { role: "events", event: null }, { event: PAST_EVENT }, { exp: NOW + 10 * SESSION_MS }, { lid: "zzzz9999" }]) {
    assert.equal(readSession(`${version}.${forge(claims)}.${signature}`, SECRET, NOW), null, JSON.stringify(claims));
  }
  // So does an unsigned or self-signed token, or one signed over a different payload.
  assert.equal(readSession(`${version}.${payload}.`, SECRET, NOW), null);
  assert.equal(readSession(`${version}.${payload}`, SECRET, NOW), null);
  assert.equal(readSession(`${version}.${payload}.${Buffer.from("x".repeat(64)).toString("base64url")}`, SECRET, NOW), null);
  const selfSigned = createHmac("sha512", "guessed-secret").update(`v1.${forge({ role: "master", event: null })}`).digest("base64url");
  assert.equal(readSession(`v1.${forge({ role: "master", event: null })}.${selfSigned}`, SECRET, NOW), null);
  assert.equal(readSession(`v2.${payload}.${signature}`, SECRET, NOW), null);
  assert.equal(readSession(`none.${payload}.${signature}`, SECRET, NOW), null);
});

test("a session ends when it expires, and a correctly signed but impossible one is refused", () => {
  const token = signSession(session({ exp: NOW + 1000 }), SECRET);
  assert.notEqual(readSession(token, SECRET, NOW), null);
  assert.equal(readSession(token, SECRET, NOW + 1000), null);
  assert.equal(readSession(token, SECRET, NOW + SESSION_MS), null);

  // Signed with the real secret, but not something a sign-in could have produced.
  const impossible = [
    { exp: NOW + SESSION_MS + 60_000 },
    { exp: "tomorrow" },
    { role: "owner" },
    { role: "event", event: null },
    { role: "event", event: "Not A Slug" },
    { role: "master", event: EVENT },
    { lid: "" },
    { lid: "x'--" },
    { label: 7 },
  ];
  for (const claims of impossible) assert.equal(readSession(signSession(session(claims), SECRET), SECRET, NOW), null, JSON.stringify(claims));
});

test("the session secret must be set and long, or nobody is signed in", () => {
  assert.equal(sessionSecret({}), null);
  assert.equal(sessionSecret({ ADMIN_SESSION_SECRET: "" }), null);
  assert.equal(sessionSecret({ ADMIN_SESSION_SECRET: "short" }), null);
  assert.equal(sessionSecret({ ADMIN_SESSION_SECRET: `  ${SECRET}  ` }), SECRET);
});

test("an event login opens only its own event", () => {
  assert.equal(canOpen(session(), EVENT), true);
  assert.equal(canOpen(session(), PAST_EVENT), false);
  assert.equal(canOpen(session({ role: "events", event: null }), PAST_EVENT), true);
  assert.equal(canOpen(session({ role: "master", event: null }), PAST_EVENT), true);
});

test("signing in through the site: right, wrong, held back, and Worker down", async () => {
  const { db } = doorDb();
  const door = await addLogin(db, "event", EVENT);
  const { options } = connect(db);
  assert.deepEqual(await signIn(door.passcode, "203.0.113.9", options), { ok: true, login: { id: door.session.lid, label: "event login", role: "event", eventId: EVENT } });
  assert.deepEqual(await signIn("nope", "203.0.113.9", options), { ok: false, reason: "wrong" });
  assert.deepEqual(await signIn("  ", "203.0.113.9", options), { ok: false, reason: "wrong" });
  for (let n = 0; n < 8; n++) await signIn("nope", "198.51.100.1", options);
  assert.deepEqual(await signIn(door.passcode, "198.51.100.1", options), { ok: false, reason: "busy" });

  // A failing Worker is not mistaken for a wrong passcode, and is asked once.
  const down = connect(db, () => json(500, { ok: false, error: "database error" }));
  assert.deepEqual(await signIn(door.passcode, null, down.options), { ok: false, reason: "unavailable" });
  assert.equal(down.net.calls.length, 1);
  assert.deepEqual(await signIn(door.passcode, null, { config: null }), { ok: false, reason: "unavailable" });
});

test("the portal refuses what a session's role or event does not allow before asking the Worker", async () => {
  const { db, guests } = doorDb();
  const other = await addLogin(db, "event", PAST_EVENT);
  const door = await addLogin(db, "event", EVENT);
  const events = await addLogin(db, "events");
  const { net, options } = connect(db);
  const id = crypto.randomUUID();

  const outside = [
    await loadEvent(other.session, EVENT, options),
    await eventPulse(other.session, EVENT, options),
    await findByEmail(other.session, EVENT, "sam@company.com", options),
    await guestInsights(other.session, EVENT, guests.sam.id, options),
    await checkInGuest(other.session, EVENT, id, { registrationId: guests.sam.id }, options),
    await checkInGuest(other.session, EVENT, id, { walkIn: { name: "Dana Fox" } }, options),
    await undoCheckIn(other.session, EVENT, id, options),
    await loadEvent(door.session, "Not A Slug", options),
  ];
  for (const result of outside) assert.deepEqual(result, { ok: false, reason: "not_found" });
  for (const s of [door.session, events.session]) assert.deepEqual(await guestInsights(s, EVENT, guests.sam.id, options), { ok: false, reason: "forbidden" });
  assert.equal(net.calls.length, 0);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 0);

  // A session that claims more than its login has is still held to the database: the
  // Worker answers for the login row, not for the cookie.
  const lying = { ...other.session, role: "master", event: null };
  assert.deepEqual(await loadEvent(lying, EVENT, options), { ok: false, reason: "not_found" });
  assert.deepEqual(await guestInsights(lying, PAST_EVENT, guests.sam.id, options), { ok: false, reason: "forbidden" });
  assert.deepEqual((await listEvents(lying, options)).data.events.map((e) => e.id), [PAST_EVENT]);
});

test("the portal loads, checks in, undoes and looks up through the Worker", async () => {
  const { db, guests } = doorDb();
  const door = await addLogin(db, "event", EVENT);
  const master = await addLogin(db, "master");
  const { options } = connect(db);

  assert.deepEqual((await listEvents(door.session, options)).data.events.map((e) => e.id), [EVENT]);
  const loaded = await loadEvent(door.session, EVENT, options);
  assert.deepEqual([loaded.ok, loaded.data.guests.length, loaded.data.counts.expected], [true, 7, 6]);

  const id = crypto.randomUUID();
  const done = await checkInGuest(door.session, EVENT, id, { registrationId: guests.sam.id }, options);
  assert.deepEqual([done.ok, done.data.created, done.data.snapshot.counts.checkedIn], [true, true, 1]);
  assert.deepEqual(await eventPulse(door.session, EVENT, options), { ok: true, data: { ok: true, version: 1 } });
  assert.deepEqual((await findByEmail(door.session, EVENT, " SAM@company.com ", options)).data.ids, [guests.sam.id]);
  assert.deepEqual(await findByEmail(door.session, EVENT, "sam", options), { ok: false, reason: "invalid" });
  assert.equal((await guestInsights(master.session, EVENT, guests.sam.id, options)).data.insights.email, "sam@company.com");

  const undone = await undoCheckIn(door.session, EVENT, id, options);
  assert.deepEqual([undone.data.removed, undone.data.snapshot.counts.checkedIn], [true, 0]);

  const walkIn = await checkInGuest(door.session, EVENT, crypto.randomUUID(), { walkIn: { name: " Dana  Fox ", email: "", partySize: 2 } }, options);
  assert.deepEqual(walkIn.data.snapshot.walkIns.map((w) => [w.name, w.checkIn.partySize]), [["Dana Fox", 2]]);
  for (const bad of [{ walkIn: { name: "" } }, { walkIn: { name: "Dana", email: "nope" } }, { walkIn: { name: "Dana", partySize: 0 } }, { registrationId: "" }]) {
    assert.deepEqual(await checkInGuest(door.session, EVENT, crypto.randomUUID(), bad, options), { ok: false, reason: "invalid" }, JSON.stringify(bad));
  }
  assert.deepEqual(await checkInGuest(door.session, EVENT, "not-a-uuid", { registrationId: guests.sam.id }, options), { ok: false, reason: "invalid" });
});

test("a revoked login is told to sign in again; a Worker that is down is not a sign-out", async () => {
  const { db } = doorDb();
  const door = await addLogin(db, "event", EVENT);
  const { options } = connect(db);
  db.prepare("UPDATE admin_logins SET revoked_at = '2026-12-21T22:00:00.000Z' WHERE id = ?").run(door.session.lid);
  assert.deepEqual(await loadEvent(door.session, EVENT, options), { ok: false, reason: "login" });
  assert.deepEqual(await checkInGuest(door.session, EVENT, crypto.randomUUID(), { walkIn: { name: "Dana Fox" } }, options), { ok: false, reason: "login" });

  const down = connect(db, () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await loadEvent(door.session, EVENT, down.options), { ok: false, reason: "unavailable" });
  assert.deepEqual(await loadEvent(door.session, EVENT, { config: null }), { ok: false, reason: "unavailable" });
});

test("a guest checks in through the site: email, then name, then as a walk-in", async () => {
  const { db } = doorDb();
  const { options } = connect(db);
  assert.deepEqual(await loadDoorEvent(EVENT, options), { state: "open", event: { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences" }, guestList: true });

  assert.deepEqual(await guestCheckIn(EVENT, { by: "email", email: "sam@other.com" }, "203.0.113.9", options), { state: "not_found" });
  assert.deepEqual(await guestCheckIn(EVENT, { by: "name", name: "Sam" }, "203.0.113.9", options), { state: "not_found" });
  const welcome = await guestCheckIn(EVENT, { by: "walk_in", name: "Sam Lee", email: "sam@other.com" }, "203.0.113.9", options);
  assert.deepEqual({ ...welcome, checkedInAt: "", checkInId: typeof welcome.checkInId }, { state: "in", fresh: true, firstName: "Sam", partySize: 1, returning: false, checkedInAt: "", checkInId: "string", askBirthday: true });

  const again = await guestCheckIn(EVENT, { by: "email", email: "SAM@other.com" }, "203.0.113.9", options);
  assert.deepEqual([again.state, again.fresh, again.checkInId, again.askBirthday], ["in", false, null, false]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);

  assert.deepEqual(await saveBirthday(EVENT, welcome.checkInId, 6, 15, options), { ok: true });
  assert.deepEqual(await saveBirthday(EVENT, welcome.checkInId, 2, 31, options), { ok: false });
  assert.deepEqual(rows(db, "SELECT month, day FROM birthdays"), [{ month: 6, day: 15 }]);
});

test("what a guest typed wrong is caught before the Worker is asked", async () => {
  const { db } = doorDb();
  const { net, options } = connect(db);
  for (const input of [{ by: "email", email: "sam" }, { by: "email", email: "" }, { by: "name", name: "  " }, { by: "walk_in", name: "", email: "dana@example.com" }, { by: "walk_in", name: "Dana", email: "dana" }]) {
    assert.equal((await guestCheckIn(EVENT, input, null, options)).state, "invalid", JSON.stringify(input));
  }
  assert.deepEqual(await guestCheckIn("Not A Slug", { by: "email", email: "sam@company.com" }, null, options), { state: "gone" });
  assert.deepEqual(await loadDoorEvent("../admin", options), { state: "gone" });
  assert.equal(net.calls.length, 0);
  assert.deepEqual(await guestCheckIn("no-such-event", { by: "email", email: "sam@company.com" }, null, options), { state: "gone" });
  assert.deepEqual(await loadDoorEvent("no-such-event", options), { state: "gone" });
});

test("when the Worker cannot be reached the guest is told it did not save, and a retry checks them in once", async () => {
  const { db } = doorDb();
  let failures = 2;
  const real = connect(db);
  const flaky = connect(db, async (url, init) => {
    if (failures-- > 0) throw new TypeError("fetch failed");
    return real.net.fetch(url.href, init);
  });
  // Two failures, then through: the same check-in id is sent each time.
  const welcome = await guestCheckIn(EVENT, { by: "email", email: "sam@company.com" }, null, flaky.options);
  assert.equal(welcome.state, "in");
  assert.equal(new Set(flaky.net.calls.map((c) => JSON.parse(c.init.body).checkInId)).size, 1);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);

  // A Worker that took the check-in but whose reply was lost: the retry finds it.
  let lost = true;
  const lossy = connect(db, async (url, init) => {
    const res = await real.net.fetch(url.href, init);
    if (lost) {
      lost = false;
      throw new TypeError("fetch failed");
    }
    return res;
  });
  const jordan = await guestCheckIn(EVENT, { by: "email", email: "jordan@example.com" }, null, lossy.options);
  assert.deepEqual([jordan.state, jordan.fresh, jordan.firstName], ["in", false, "Jordan"]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 2);

  // Down for good, or not configured: a plain failure, nothing recorded, no throw.
  const down = connect(db, () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await guestCheckIn(EVENT, { by: "email", email: "morgan@example.com" }, null, down.options), { state: "failed" });
  assert.equal(down.net.calls.length, 3);
  assert.deepEqual(await guestCheckIn(EVENT, { by: "email", email: "morgan@example.com" }, null, { config: null }), { state: "failed" });
  assert.deepEqual(await loadDoorEvent(EVENT, down.options), { state: "failed" });
  assert.deepEqual(await saveBirthday(EVENT, crypto.randomUUID(), 6, 15, down.options), { ok: false });
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 2);

  const held = connect(db, () => json(429, { ok: false, error: "too many attempts" }));
  assert.deepEqual(await guestCheckIn(EVENT, { by: "email", email: "morgan@example.com" }, null, held.options), { state: "busy" });
  assert.equal(held.net.calls.length, 1);
});

test("the Worker client sends the secret only to the Worker and never throws", async () => {
  const { db } = doorDb();
  const { net, options } = connect(db);
  await callWorker(`/door/events/${EVENT}`, options);
  assert.deepEqual(net.calls.map((c) => [c.host, c.init.headers.Authorization]), [[HOST, `Bearer ${STORE.token}`]]);
  assert.deepEqual(await callWorker("/door/events/x", { config: null }), { ok: false, status: 0, error: "not configured" });
  const garbled = connect(db, () => new Response("<html>", { status: 200 }));
  assert.deepEqual(await callWorker(`/door/events/${EVENT}`, garbled.options), { ok: false, status: 502, error: "unreadable response" });
});

test("the login script makes a passcode that works and SQL that holds only its hash", async () => {
  const { db } = doorDb();
  const made = await createLogin(" Door tablet 1 ", "event", EVENT);
  const sql = buildSql(made.login, "2026-12-20T00:00:00.000Z");
  assert.equal(sql.includes(made.passcode.split("_")[2]), false);
  db.exec(sql);
  assert.deepEqual(rows(db, "SELECT label, role, event_id, revoked_at FROM admin_logins"), [{ label: "Door tablet 1", role: "event", event_id: EVENT, revoked_at: null }]);

  const { options } = connect(db);
  assert.deepEqual(await signIn(made.passcode, null, options), { ok: true, login: { id: made.login.id, label: "Door tablet 1", role: "event", eventId: EVENT } });

  // A label with a quote is stored as text, not run.
  db.exec(buildSql((await createLogin("Aki's phone'); DROP TABLE admin_logins;--", "master")).login, "2026-12-20T00:00:00.000Z"));
  assert.equal(rows(db, "SELECT count(*) AS n FROM admin_logins")[0].n, 2);

  for (const args of [["", "master"], ["Aki", "owner"], ["Door", "event"], ["Door", "event", "Not A Slug"], ["Aki", "master", EVENT], ["x".repeat(101), "master"]]) {
    assert.equal(typeof (await createLogin(...args)).error, "string", JSON.stringify(args));
  }
});
