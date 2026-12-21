// The admin side of the Worker: passcodes, what each role may see, staff check-in and
// the insights query. Called directly with a SQLite-backed D1 binding.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createPasscode } from "../src/lib/door/passcode.ts";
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

async function call(db, path, { method = "GET", body, login, token = STORE.token } = {}) {
  const request = new Request(`https://worker.test.invalid${path}`, {
    method,
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...(login ? { "X-Admin-Login": login } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(request, { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, ADMIN_LOGIN_DELAY_MS: "0" });
  return [res.status, await res.json()];
}

// Stores a login the way scripts/create-admin-login.mjs does and returns its passcode.
export async function addLogin(db, role, eventId = null, label = `${role} login`) {
  const made = await createPasscode(1000);
  db.prepare("INSERT INTO admin_logins (id, label, role, event_id, passcode_salt, passcode_hash, passcode_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(made.id, label, role, eventId, made.salt, made.hash, made.iterations, "2026-12-20T00:00:00.000Z");
  return { id: made.id, passcode: made.passcode };
}

async function setup() {
  const { db, guests } = doorDb();
  const master = await addLogin(db, "master");
  const events = await addLogin(db, "events");
  const door = await addLogin(db, "event", EVENT);
  const other = await addLogin(db, "event", PAST_EVENT);
  return { db, guests, master, events, door, other };
}

const signIn = (db, passcode, ip = "203.0.113.9") => call(db, "/admin/login", { method: "POST", body: { passcode, ip } });
const WRONG = [401, { ok: false, error: "invalid passcode" }];
const LOGIN_REQUIRED = [403, { ok: false, error: "login required" }];
const NOT_FOUND = [404, { ok: false, error: "not found" }];
const staffCheckIn = (db, login, body, event = EVENT) => call(db, `/admin/events/${event}/check-ins`, { method: "POST", login, body: { checkInId: crypto.randomUUID(), ...body } });

test("the right passcode signs in and says who it is; only its hash is stored", async () => {
  const { db, master, door } = await setup();
  assert.deepEqual(await signIn(db, master.passcode), [200, { ok: true, login: { id: master.id, label: "master login", role: "master", eventId: null } }]);
  // Pasted with stray spaces and capitals.
  assert.deepEqual(await signIn(db, `  ${door.passcode.toUpperCase().replace("_", " _")}\n`), [200, { ok: true, login: { id: door.id, label: "event login", role: "event", eventId: EVENT } }]);

  const stored = rows(db, "SELECT * FROM admin_logins WHERE id = ?".replace("?", `'${master.id}'`))[0];
  assert.equal(stored.last_used_at, new Date(NOW).toISOString());
  assert.equal(JSON.stringify(rows(db, "SELECT * FROM admin_logins")).includes(master.passcode.split("_")[2]), false);
  assert.match(stored.passcode_hash, /^[0-9a-f]{64}$/);
});

test("a wrong, malformed or missing passcode is refused with one answer", async () => {
  const { db, master, door } = await setup();
  const [, id, secret] = master.passcode.split("_");
  const flipped = secret.startsWith("a") ? `b${secret.slice(1)}` : `a${secret.slice(1)}`;
  const wrong = [
    `vcp_${id}_${flipped}`,
    // Another login's secret under this login's id.
    `vcp_${id}_${door.passcode.split("_")[2]}`,
    // A login that does not exist.
    `vcp_aaaaaaaa_${secret}`,
    master.passcode.slice(0, -1),
    `${master.passcode}a`,
    secret,
    "",
    "password",
    "' OR 1=1 --",
    "x".repeat(500),
  ];
  for (const passcode of wrong) assert.deepEqual(await signIn(db, passcode, `ip-${passcode.length}-${passcode.slice(4, 14)}`), WRONG, passcode.slice(0, 20));
  for (const body of [{}, { passcode: 7 }, { passcode: [master.passcode] }, { passcode: null }]) assert.deepEqual(await call(db, "/admin/login", { method: "POST", body }), WRONG);
  // Text that is not shaped like a passcode names no login, so it cannot lock one out.
  for (let n = 0; n < 12; n++) assert.deepEqual(await signIn(db, "not a passcode", `198.51.100.${n}`), WRONG);
  assert.equal((await signIn(db, master.passcode, "192.0.2.77"))[0], 200);
  assert.equal((await call(db, "/admin/login"))[0], 405);
  assert.equal(rows(db, "SELECT count(*) AS n FROM admin_logins WHERE last_used_at IS NOT NULL")[0].n, 1);
});

test("a revoked login cannot sign in, and stops working at once if already signed in", async () => {
  const { db, door } = await setup();
  assert.equal((await call(db, `/admin/events/${EVENT}`, { login: door.id }))[0], 200);

  db.prepare("UPDATE admin_logins SET revoked_at = ? WHERE id = ?").run("2026-12-21T22:00:00.000Z", door.id);
  assert.deepEqual(await signIn(db, door.passcode), WRONG);
  for (const path of ["/admin/events", `/admin/events/${EVENT}`, `/admin/events/${EVENT}/pulse`, `/admin/events/${EVENT}/find?email=sam@company.com`]) {
    assert.deepEqual(await call(db, path, { login: door.id }), LOGIN_REQUIRED, path);
  }
  assert.deepEqual(await staffCheckIn(db, door.id, { walkIn: { name: "Dana Fox" } }), LOGIN_REQUIRED);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 0);
});

test("guessing passcodes is cut off, per network and per login, and recovers later", async () => {
  const { db, master, door } = await setup();
  const bad = (n) => `vcp_${master.id}_${"a".repeat(23)}${"abcdefghijkmnpqrstuvwxyz"[n]}`;

  // Eight wrong guesses from one network, each at a different login id.
  for (let n = 0; n < 8; n++) assert.deepEqual(await signIn(db, `vcp_${"abcdefgh".slice(0, 7)}${"abcdefghijkmnpqrstuvwxyz"[n]}_${"a".repeat(24)}`, "198.51.100.1"), WRONG);
  // That network is now held back, even with a correct passcode.
  assert.deepEqual(await signIn(db, door.passcode, "198.51.100.1"), [429, { ok: false, error: "too many attempts" }]);
  assert.deepEqual(await signIn(db, door.passcode, "198.51.100.2"), [200, { ok: true, login: { id: door.id, label: "event login", role: "event", eventId: EVENT } }]);

  // Eight wrong guesses at one login, each from a different network.
  for (let n = 0; n < 8; n++) assert.deepEqual(await signIn(db, bad(n), `203.0.113.${n}`), WRONG);
  assert.deepEqual(await signIn(db, master.passcode, "192.0.2.50"), [429, { ok: false, error: "too many attempts" }]);
  assert.equal(rows(db, "SELECT last_used_at FROM admin_logins WHERE id = ?".replace("?", `'${master.id}'`))[0].last_used_at, null);

  // No address and no passcode is kept in the counters.
  const counters = JSON.stringify(rows(db, "SELECT * FROM rate_limits"));
  assert.equal(/198\.51|203\.0|192\.0/.test(counters), false);
  assert.equal(counters.includes("aaaaaaaaaaaa"), false);

  clock.now = () => NOW + 16 * 60_000;
  assert.equal((await signIn(db, master.passcode, "192.0.2.50"))[0], 200);
});

test("without a network to count by, guesses are still cut off per login, and nobody else is locked out", async () => {
  const { db, master, door } = await setup();
  const [, id] = master.passcode.split("_");
  for (let n = 0; n < 8; n++) assert.deepEqual(await signIn(db, `vcp_${id}_${"a".repeat(23)}${"abcdefghijkmnpqrstuvwxyz"[n]}`, null), WRONG);
  assert.equal((await signIn(db, master.passcode, null))[0], 429);
  assert.equal((await signIn(db, door.passcode, null))[0], 200);
});

test("a wrong passcode waits before it is answered", async () => {
  const { db } = await setup();
  const request = new Request("https://worker.test.invalid/admin/login", { method: "POST", headers: { Authorization: `Bearer ${STORE.token}` }, body: JSON.stringify({ passcode: "nope" }) });
  const started = performance.now();
  const res = await worker.fetch(request, { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, ADMIN_LOGIN_DELAY_MS: "120" });
  assert.equal(res.status, 401);
  assert.ok(performance.now() - started >= 110);
});

test("admin requests need both the shared secret and a login that exists", async () => {
  const { db, master } = await setup();
  assert.equal((await call(db, "/admin/events", { login: master.id, token: null }))[0], 401);
  assert.equal((await call(db, "/admin/login", { method: "POST", token: "wrong", body: { passcode: master.passcode } }))[0], 401);
  for (const login of [undefined, "", "nobody00", "' OR 1=1 --", master.id.toUpperCase(), `${master.id}x`, master.id.slice(0, -1)]) {
    assert.deepEqual(await call(db, "/admin/events", { login }), LOGIN_REQUIRED, String(login));
    assert.deepEqual(await call(db, `/admin/events/${EVENT}`, { login }), LOGIN_REQUIRED, String(login));
  }
});

test("each role sees the events in its scope and nothing outside it", async () => {
  const { db, master, events, door, other } = await setup();
  const ids = async (login) => (await call(db, "/admin/events", { login }))[1].events.map((e) => e.id);
  assert.deepEqual(await ids(master.id), [EVENT, PAST_EVENT]);
  assert.deepEqual(await ids(events.id), [EVENT, PAST_EVENT]);
  assert.deepEqual(await ids(door.id), [EVENT]);
  assert.deepEqual(await ids(other.id), [PAST_EVENT]);

  // Expected counts people: Jordan's party of two once, Sam, two Taylors and Robin.
  const [, list] = await call(db, "/admin/events", { login: master.id });
  assert.deepEqual(list.events[0], { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences", expected: 6, checkedIn: 0 });

  // A login for another event gets "not found" for this one, on every route, exactly
  // as it would for an event that does not exist.
  const outside = [
    ["GET", `/admin/events/${EVENT}`],
    ["GET", `/admin/events/${EVENT}/pulse`],
    ["GET", `/admin/events/${EVENT}/find?email=sam@company.com`],
    ["GET", `/admin/events/${EVENT}/guest?id=x`],
    ["POST", `/admin/events/${EVENT}/check-ins`],
    ["DELETE", `/admin/events/${EVENT}/check-ins/${crypto.randomUUID()}`],
  ];
  for (const [method, path] of outside) {
    const body = method === "POST" ? { checkInId: crypto.randomUUID(), walkIn: { name: "Dana Fox" } } : undefined;
    assert.deepEqual(await call(db, path, { method, login: other.id, body }), NOT_FOUND, `${method} ${path}`);
    assert.deepEqual(await call(db, path.replace(EVENT, "no-such-event"), { method, login: master.id, body }), NOT_FOUND, `${method} ${path}`);
  }
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 0);
  // The role comes from the database, so nothing in a request can widen it.
  assert.deepEqual(await call(db, `/admin/events/${EVENT}?role=master`, { login: other.id }), NOT_FOUND);
});

test("the guest list merges platforms, counts people, and keeps emails for the master role", async () => {
  const { db, guests, master, events, door } = await setup();
  const [status, view] = await call(db, `/admin/events/${EVENT}`, { login: door.id });
  assert.equal(status, 200);
  assert.deepEqual(view.login, { id: door.id, label: "event login", role: "event", eventId: EVENT });
  assert.deepEqual(view.counts, { expected: 6, checkedIn: 0, expectedGuests: 5, checkedInGuests: 0, walkIns: 0 });
  // Seven people from eight rows, by name.
  assert.deepEqual(view.guests.map((g) => g.name), ["Casey Diaz", "Jordan Smith", "Morgan Hall", "Robin  Vale", "Sam Lee", "Taylor Reed", "Taylor Reed"]);
  assert.deepEqual(view.guests[1], { id: guests.jordan.id, name: "Jordan Smith", status: "going", partySize: 2, sources: ["partiful", "eventbrite"], returning: false, checkIn: null });
  assert.deepEqual(view.guests.map((g) => [g.status, g.returning]), [["declined", false], ["going", false], ["maybe", false], ["going", null], ["going", true], ["going", false], ["going", false]]);

  // Door roles get the fields that run the door and no others.
  for (const login of [door.id, events.id]) {
    const [, seen] = await call(db, `/admin/events/${EVENT}`, { login });
    for (const g of seen.guests) assert.deepEqual(Object.keys(g).sort(), ["checkIn", "id", "name", "partySize", "returning", "sources", "status"]);
    assert.equal(/@|answers|What are you building/.test(JSON.stringify(seen)), false);
  }
  const [, full] = await call(db, `/admin/events/${EVENT}`, { login: master.id });
  // The two Taylors share a name, so their order is by id; compare them as a pair.
  assert.deepEqual(full.guests.slice(0, 5).map((g) => g.email), ["casey@example.com", "Jordan@Example.com", "morgan@example.com", null, "sam@company.com"]);
  assert.deepEqual(full.guests.slice(5).map((g) => g.email).sort(), ["taylor.one@example.com", "taylor.two@example.com"]);
});

test("staff check a guest in with one tap, undo it, and other screens are told", async () => {
  const { db, guests, events, door } = await setup();
  const pulse = async () => (await call(db, `/admin/events/${EVENT}/pulse`, { login: door.id }))[1].version;
  assert.equal(await pulse(), 0);

  // Tapping the Eventbrite row checks in the person, under the row that speaks for them.
  const checkInId = crypto.randomUUID();
  const [status, done] = await staffCheckIn(db, door.id, { checkInId, registrationId: guests.jordanEventbrite.id });
  assert.deepEqual([status, done.ok, done.created, done.checkInId], [200, true, true, checkInId]);
  assert.deepEqual(done.snapshot.counts, { expected: 6, checkedIn: 2, expectedGuests: 5, checkedInGuests: 1, walkIns: 0 });
  assert.deepEqual(done.snapshot.guests[1].checkIn, { id: checkInId, at: new Date(NOW).toISOString(), method: "staff", partySize: 2 });
  assert.deepEqual(rows(db, "SELECT registration_id, method, party_size, email_normalized FROM check_ins"), [{ registration_id: guests.jordan.id, method: "staff", party_size: 2, email_normalized: "jordan@example.com" }]);
  assert.equal(await pulse(), 1);

  // A second tap, from this or another device, changes nothing.
  const [, again] = await staffCheckIn(db, events.id, { registrationId: guests.jordan.id });
  assert.deepEqual([again.created, again.checkInId, again.snapshot.counts.checkedIn], [false, checkInId, 2]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);

  // A guest with no email is checked in by their row.
  await staffCheckIn(db, door.id, { registrationId: guests.robin.id });
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 2);

  const before = await pulse();
  const [, undone] = await call(db, `/admin/events/${EVENT}/check-ins/${checkInId}`, { method: "DELETE", login: door.id });
  assert.deepEqual([undone.removed, undone.snapshot.guests[1].checkIn, undone.snapshot.counts.checkedIn], [true, null, 1]);
  assert.ok((await pulse()) > before);
  // Undoing twice is harmless, and an id from another event removes nothing.
  assert.equal((await call(db, `/admin/events/${EVENT}/check-ins/${checkInId}`, { method: "DELETE", login: door.id }))[1].removed, false);
  const robin = rows(db, "SELECT id FROM check_ins")[0].id;
  assert.equal((await call(db, `/admin/events/${PAST_EVENT}/check-ins/${robin}`, { method: "DELETE", login: events.id }))[1].removed, false);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);
});

test("staff and the guest checking in at the same moment make one check-in", async () => {
  const { db, guests, door, events } = await setup();
  const self = call(db, `/door/events/${EVENT}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), by: "email", email: "jordan@example.com" } });
  const results = await Promise.all([
    staffCheckIn(db, door.id, { registrationId: guests.jordan.id }),
    staffCheckIn(db, events.id, { registrationId: guests.jordanEventbrite.id }),
    self,
    staffCheckIn(db, door.id, { walkIn: { name: "Jordan Smith", email: "JORDAN@example.com" } }),
  ]);
  assert.deepEqual(results.map(([status]) => status), [200, 200, 200, 200]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);
  assert.equal(results.filter(([, body]) => body.created === true || body.result === "checked_in").length, 1);
});

test("staff add a walk-in, with or without an email, once per tap", async () => {
  const { db, door } = await setup();
  const checkInId = crypto.randomUUID();
  const walkIn = { checkInId, walkIn: { name: "  Dana   Fox ", partySize: 3 } };
  const [[, first], [, second]] = await Promise.all([staffCheckIn(db, door.id, walkIn), staffCheckIn(db, door.id, walkIn)]);
  assert.deepEqual([first.created, second.created].sort(), [false, true]);
  assert.deepEqual(rows(db, "SELECT name, email, email_normalized, party_size, method, registration_id FROM check_ins"), [{ name: "Dana Fox", email: null, email_normalized: null, party_size: 3, method: "staff", registration_id: null }]);

  // Walk-ins are listed in the order they arrived, so the second comes a moment later.
  clock.now = () => NOW + 1000;
  const [, withEmail] = await staffCheckIn(db, door.id, { walkIn: { name: "Lee Park", email: "Lee@Example.com" } });
  assert.deepEqual(withEmail.snapshot.counts, { expected: 6, checkedIn: 4, expectedGuests: 5, checkedInGuests: 0, walkIns: 2 });
  assert.deepEqual(withEmail.snapshot.walkIns.map((w) => [w.name, w.checkIn.partySize, w.returning]), [["Dana Fox", 3, null], ["Lee Park", 1, false]]);
  assert.equal(JSON.stringify(withEmail.snapshot).includes("Lee@"), false);

  // A walk-in who is on the list is checked in as that guest instead.
  const [, listed] = await staffCheckIn(db, door.id, { walkIn: { name: "Sam", email: "sam@company.com" } });
  assert.deepEqual([listed.snapshot.counts.walkIns, listed.snapshot.guests.find((g) => g.name === "Sam Lee").checkIn.method], [2, "staff"]);

  const bad = [{}, { walkIn: {} }, { walkIn: { name: " " } }, { walkIn: { name: "Dana", email: "nope" } }, { walkIn: { name: "Dana", partySize: 0 } }, { walkIn: { name: "Dana", partySize: 21 } }, { walkIn: { name: "Dana", partySize: "2" } }, { walkIn: "Dana" }, { registrationId: 7 }, { checkInId: "1", walkIn: { name: "Dana" } }];
  for (const body of bad) assert.equal((await staffCheckIn(db, door.id, body))[0], 400, JSON.stringify(body));
  assert.equal((await staffCheckIn(db, door.id, { registrationId: crypto.randomUUID() }))[0], 404);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 3);
});

test("a guest who checked themselves in shows as arrived, with how they RSVPed", async () => {
  const { db, door } = await setup();
  for (const email of ["morgan@example.com", "casey@example.com"]) await call(db, `/door/events/${EVENT}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), by: "email", email } });
  await call(db, `/door/events/${EVENT}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), by: "walk_in", name: "Dana Fox", email: "dana@example.com" } });

  const [, view] = await call(db, `/admin/events/${EVENT}`, { login: door.id });
  assert.deepEqual(view.guests.filter((g) => g.checkIn).map((g) => [g.name, g.status, g.checkIn.method]), [["Casey Diaz", "declined", "self"], ["Morgan Hall", "maybe", "self"]]);
  assert.deepEqual(view.walkIns.map((w) => [w.name, w.checkIn.method]), [["Dana Fox", "self"]]);
  // Nobody who was expected has arrived, but three people are in the room.
  assert.deepEqual(view.counts, { expected: 6, checkedIn: 3, expectedGuests: 5, checkedInGuests: 2, walkIns: 1 });
});

test("staff can look a guest up by exact email without being shown anyone's email", async () => {
  const { db, guests, door, events } = await setup();
  const find = async (email, login = door.id) => call(db, `/admin/events/${EVENT}/find?email=${encodeURIComponent(email)}`, { login });
  assert.deepEqual(await find("JORDAN@example.com"), [200, { ok: true, ids: [guests.jordan.id] }]);
  assert.deepEqual(await find("sam@company.com", events.id), [200, { ok: true, ids: [guests.sam.id] }]);
  // Exact only: a fragment or a pattern finds nothing.
  for (const email of ["jordan@example.co", "%@example.com", "j%@example.com", "nobody@example.com"]) assert.deepEqual(await find(email), [200, { ok: true, ids: [] }], email);
  assert.equal((await find("jordan"))[0], 400);

  const [, added] = await staffCheckIn(db, door.id, { walkIn: { name: "Lee Park", email: "lee@example.com" } });
  assert.deepEqual(await find("lee@example.com"), [200, { ok: true, ids: [added.checkInId] }]);
});

test("insights join one person across every table, for the master role only", async () => {
  const { db, guests, master, events, door } = await setup();
  // Sam: went to an earlier event (walk-in there), on the email list, sent a form, and
  // gave a birthday.
  db.prepare("INSERT INTO check_ins (id, event_id, registration_id, name, email, email_normalized, party_size, method, checked_in_at) VALUES (?, ?, NULL, 'Sam Lee', 'sam@company.com', 'sam@company.com', 1, 'staff', '2026-12-12T15:20:00.000Z')").run(crypto.randomUUID(), PAST_EVENT);
  db.prepare("INSERT INTO email_contacts (email_normalized, email, unsubscribed, source, subscribed_at, created_at, updated_at) VALUES ('sam@company.com', 'sam@company.com', 1, 'resend', '2026-10-01T12:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z')").run();
  db.prepare("INSERT INTO submissions (id, kind, name, email, email_normalized, payload, payload_version, dedupe_key, submitted_at, last_submitted_at) VALUES (?, 'partner', 'Sam Lee', 'sam@company.com', 'sam@company.com', ?, 1, 'k1', '2026-11-05T09:00:00.000Z', '2026-11-05T09:00:00.000Z')").run(crypto.randomUUID(), JSON.stringify({ org: "Acme Co", type: ["Hosting an event"] }));
  db.prepare("INSERT INTO birthdays (email_normalized, month, day, source_check_in_id, created_at, updated_at) VALUES ('sam@company.com', 7, 4, 'x', '2026-12-12T15:30:00.000Z', '2026-12-12T15:30:00.000Z')").run();
  // A declined RSVP elsewhere is history, but not an event they RSVPed to.
  addEvent(db, "new-year-2027", { title: "New year", starts_at: "2027-01-15T23:00:00.000Z" });
  addGuest(db, { event_id: "new-year-2027", name: "Sam Lee", email: "sam@company.com", status: "declined" });
  await staffCheckIn(db, door.id, { registrationId: guests.sam.id });

  const insights = async (id, login = master.id) => call(db, `/admin/events/${EVENT}/guest?id=${id}`, { login });
  const [status, sam] = await insights(guests.sam.id);
  assert.equal(status, 200);
  assert.deepEqual(sam, {
    ok: true,
    name: "Sam Lee",
    insights: {
      email: "sam@company.com",
      names: ["Sam Lee"],
      eventsCheckedIn: 2,
      eventsRsvped: 2,
      firstEvent: false,
      // The earliest of registrations, check-ins, submissions and the email list.
      firstSeenAt: "2026-10-01T12:00:00.000Z",
      emailList: { onList: true, unsubscribed: true },
      birthday: { month: 7, day: 4 },
      answers: [],
      submissions: [{ kind: "partner", label: "Partner inquiry", submittedAt: "2026-11-05T09:00:00.000Z", answers: { org: "Acme Co", type: ["Hosting an event"] } }],
      history: [
        { eventId: "new-year-2027", title: "New year", startsAt: "2027-01-15T23:00:00.000Z", rsvps: [{ source: "partiful", status: "declined", partySize: 1 }], checkedInAt: null },
        { eventId: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", rsvps: [{ source: "partiful", status: "going", partySize: 1 }], checkedInAt: new Date(NOW).toISOString() },
        { eventId: PAST_EVENT, title: "Brunch & Building", startsAt: "2026-12-12T15:00:00.000Z", rsvps: [{ source: "partiful", status: "going", partySize: 1 }], checkedInAt: "2026-12-12T15:20:00.000Z" },
      ],
    },
  });

  // Jordan: first event, both platforms merged, answers from the questionnaire.
  const [, jordan] = await insights(guests.jordanEventbrite.id);
  assert.deepEqual(
    { ...jordan.insights, history: jordan.insights.history.map((h) => h.rsvps.map((r) => r.source).sort()) },
    {
      email: "jordan@example.com",
      names: ["Jordan Smith", "Jordan A. Smith"],
      eventsCheckedIn: 0,
      eventsRsvped: 1,
      firstEvent: true,
      firstSeenAt: "2026-12-10T15:00:00.000Z",
      emailList: { onList: false, unsubscribed: false },
      birthday: null,
      answers: [{ question: "What are you building?", answer: "A door app" }],
      submissions: [],
      history: [["eventbrite", "partiful"]],
    },
  );

  // A guest with no email has nothing to join on. A walk-in is found by their check-in.
  assert.deepEqual(await insights(guests.robin.id), [200, { ok: true, name: "Robin  Vale", insights: null }]);
  const [, added] = await staffCheckIn(db, door.id, { walkIn: { name: "Lee Park", email: "lee@example.com" } });
  const [, lee] = await insights(added.checkInId);
  assert.deepEqual([lee.name, lee.insights.eventsCheckedIn, lee.insights.eventsRsvped, lee.insights.firstEvent], ["Lee Park", 1, 0, true]);

  // Door roles are refused, and an id from another event is not found.
  for (const login of [events.id, door.id]) assert.deepEqual(await insights(guests.sam.id, login), [403, { ok: false, error: "forbidden" }]);
  assert.deepEqual(await call(db, `/admin/events/${PAST_EVENT}/guest?id=${guests.sam.id}`, { login: master.id }), NOT_FOUND);
  assert.deepEqual(await insights(crypto.randomUUID()), NOT_FOUND);
  assert.equal((await call(db, `/admin/events/${EVENT}/guest`, { login: master.id }))[0], 400);
});

test("unknown admin paths and wrong methods are refused", async () => {
  const { db, master } = await setup();
  for (const path of ["/admin", "/admin/", "/admin/logins", "/admin/events//x", `/admin/events/${EVENT}/guests`, `/admin/events/${EVENT}/pulse/x`, `/admin/events/${EVENT}/check-ins/a/b`]) {
    assert.equal((await call(db, path, { login: master.id }))[0], 404, path);
  }
  assert.equal((await call(db, "/admin/events", { method: "POST", login: master.id, body: {} }))[0], 405);
  assert.equal((await call(db, `/admin/events/${EVENT}`, { method: "DELETE", login: master.id }))[0], 405);
  assert.equal((await call(db, `/admin/events/${EVENT}/check-ins`, { login: master.id }))[0], 405);
  assert.equal((await call(db, `/admin/events/${EVENT}/check-ins/${crypto.randomUUID()}`, { login: master.id }))[0], 405);
});
