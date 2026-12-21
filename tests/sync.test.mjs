// The scheduler and its endpoints: one source per tick, visible health, a run on
// demand, and the whole path from a form or a platform to the door and to Resend. The
// real Worker runs against fakes of every outside service. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { buildSql } from "../scripts/import-partiful.mjs";
import { createPasscode } from "../src/lib/door/passcode.ts";
import { toRegistrations } from "../src/lib/events/partiful.ts";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { tick } from "../worker/sync.ts";
import { EVENTBRITE_TOKEN, PARTIFUL, RESEND_KEY, fakeEventbrite, fakePartiful, fakeResend } from "./fakes.mjs";
import { STORE, binding, openDb, router, rows } from "./helpers.mjs";

// 17:00:00 UTC is minute 0 of the five-minute turn: Partiful goes first.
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

const SOIREE = { id: "ai-holiday-soiree-2026-12-21", partiful: "a0MvJ1QbAsidvRt5SV4c", eventbrite: "2006600709739" };
const BRUNCH = "brunchBrunchBrunch01";
const QUESTIONS = [{ id: "q-email", text: "What is your email address?", type: "text" }];
const guest = (i, over = {}) => ({ id: `guest${String(i).padStart(4, "0")}`, name: `Guest ${i}`, status: "GOING", count: 1, rsvpDate: "2026-12-10T15:00:00.123Z", userId: `user${i}`, answers: { "q-email": `guest${i}@example.com` }, ...over });

function setUp({ soireeGuests = [guest(1), guest(2, { answers: undefined })], brunchGuests = [guest(2, { answers: undefined }), guest(3)], attendees = [], contacts = [] } = {}) {
  const db = openDb();
  db.prepare("INSERT INTO events (id, title, starts_at, venue, partiful_event_id, eventbrite_event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(SOIREE.id, "AI Holiday Soirée", "2026-12-21T17:30:00-05:00", "The Ritz-Carlton Residences", SOIREE.partiful, SOIREE.eventbrite, "2026-12-21T03:03:01.352Z");
  const partiful = fakePartiful([
    { id: SOIREE.partiful, title: "AI Holiday Soirée", startDate: "2026-12-21T22:30:00.000Z", questions: QUESTIONS, guests: soireeGuests },
    { id: BRUNCH, title: "Brunch and Building", startDate: "2026-12-12T16:00:00.000Z", when: "past", questions: QUESTIONS, guests: brunchGuests },
  ]);
  const eventbrite = fakeEventbrite([{ id: SOIREE.eventbrite, name: "AI Holiday Soirée", start: "2026-12-21T22:30:00Z", attendees }]);
  const resend = fakeResend(contacts);
  const net = router({ ...partiful.handlers, ...eventbrite.handlers, ...resend.handlers });
  globalThis.fetch = net.fetch;
  const tally = { queries: 0 };
  const env = { DB: binding(db, tally), SUBMISSIONS_TOKEN: STORE.token, ADMIN_LOGIN_DELAY_MS: "0", PARTIFUL_REFRESH_TOKEN: PARTIFUL.refreshToken, PARTIFUL_WEB_API_KEY: PARTIFUL.apiKey, EVENTBRITE_TOKEN, RESEND_API_KEY: RESEND_KEY };
  // The Worker over HTTP, as the website calls it.
  const call = async (path, { method = "GET", body, token = STORE.token } = {}) => {
    const res = await worker.fetch(new Request(`https://worker.test.invalid${path}`, { method, headers: token === null ? {} : { Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    return [res.status, await res.json()];
  };
  // Cloudflare's cron, `minutes` after the start, with what the tick cost.
  const cron = async (minutes) => {
    clock.now = () => NOW + minutes * MINUTE;
    const [queries, calls] = [tally.queries, net.calls.length];
    await worker.scheduled({ cron: "* * * * *" }, env);
    return { queries: tally.queries - queries, calls: net.calls.length - calls };
  };
  return { db, partiful, eventbrite, resend, net, env, call, cron };
}

const history = (db) => rows(db, "SELECT source, ok, started_by FROM sync_runs ORDER BY started_at, source");
const due = (db) => Object.fromEntries(rows(db, "SELECT source, next_due_at FROM sync_state").map((s) => [s.source, s.next_due_at]));

test("each tick runs one source, the sources take turns, and a source with nothing to do leaves no trace", async () => {
  const { db, cron } = setUp();
  // Five ticks, a minute apart: every source has had its turn.
  for (let minute = 0; minute < 5; minute++) await cron(minute);
  assert.deepEqual(history(db).map((r) => r.source), ["partiful", "eventbrite", "resend_pull", "resend_push", "people"]);
  assert.equal(history(db).every((r) => r.ok === 1 && r.started_by === "cron"), true);
  for (const { n } of rows(db, "SELECT count(*) AS n FROM sync_runs GROUP BY started_at")) assert.equal(n, 1);

  // Minute 5 is Partiful's turn again: the past event's backfill was waiting.
  await cron(5);
  assert.equal(history(db).at(-1).source, "partiful");
  assert.deepEqual(rows(db, "SELECT count(*) AS n FROM event_sync WHERE final = 1"), [{ n: 1 }]);

  // Within twenty minutes the new people are in Resend and nothing is waiting.
  for (let minute = 6; minute < 20; minute++) await cron(minute);
  const settled = rows(db, "SELECT count(*) AS n FROM sync_runs")[0].n;
  assert.deepEqual(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE resend_contact_id IS NULL"), [{ n: 0 }]);

  // A look that found nothing to do is not counted as a success: Resend had nothing
  // waiting at 17:03, and its last success stays the run at 17:08 that sent people.
  const push = rows(db, "SELECT last_checked_at, last_success_at, consecutive_failures FROM sync_state WHERE source = 'resend_push'")[0];
  assert.ok(push.last_checked_at > push.last_success_at, JSON.stringify(push));
  assert.equal(push.last_success_at, rows(db, "SELECT max(finished_at) AS at FROM sync_runs WHERE source = 'resend_push'")[0].at);

  // Ticks at which nothing is due cost one query and record nothing.
  const waitUntil = Math.min(...Object.values(due(db)).map((d) => Date.parse(d)));
  const quiet = await cron((waitUntil - NOW) / MINUTE - 0.5);
  assert.deepEqual(quiet, { queries: 1, calls: 0 });
  assert.equal(rows(db, "SELECT count(*) AS n FROM sync_runs")[0].n, settled);
});

test("a source that is down is recorded and retried later, and never holds up the others", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { db, partiful, cron, call } = setUp();
  partiful.state.fail.token = 500;
  for (let minute = 0; minute < 10; minute++) await cron(minute);

  const failed = rows(db, "SELECT source, error FROM sync_runs WHERE ok = 0");
  assert.equal(failed.length >= 2, true);
  assert.equal(failed.every((r) => r.source === "partiful" && r.error.startsWith("partiful sign-in was refused (HTTP 500 ")), true);
  // Everything else ran and succeeded.
  assert.deepEqual(rows(db, "SELECT DISTINCT source FROM sync_runs WHERE ok = 1 ORDER BY 1").map((r) => r.source), ["eventbrite", "people", "resend_pull"]);
  assert.match(JSON.stringify(logged.mock.calls.map((c) => c.arguments)), /\[sync\] partiful failed/);

  const [, health] = await call("/sync/health");
  const bySource = Object.fromEntries(health.sources.map((s) => [s.source, s]));
  assert.equal(health.healthy, false);
  assert.deepEqual([bySource.partiful.status, bySource.partiful.consecutiveFailures >= 2, bySource.partiful.lastSuccessAt], ["failing", true, null]);
  assert.match(bySource.partiful.lastError, /^partiful sign-in was refused/);
  assert.deepEqual([bySource.eventbrite.status, bySource.resend_pull.status, bySource.people.status], ["ok", "ok", "ok"]);

  // Partiful comes back. Its next retry works and the failure count clears.
  delete partiful.state.fail.token;
  for (let minute = 10; minute < 45; minute++) await cron(minute);
  const [, later] = await call("/sync/health");
  assert.deepEqual(later.sources.map((s) => [s.source, s.status]), [["partiful", "ok"], ["eventbrite", "ok"], ["resend_pull", "ok"], ["resend_push", "ok"], ["people", "ok"]]);
  assert.equal(later.healthy, true);
});

test("the cron never throws, even when the database is unusable", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { db, env } = setUp();
  db.exec("DROP TABLE sync_state");
  await worker.scheduled({ cron: "* * * * *" }, env);
  assert.match(JSON.stringify(logged.mock.calls.map((c) => c.arguments)), /tick failed/);
  assert.equal(await tick({ ...env, DB: binding(openDb()) }).then((run) => run?.source), "partiful");
});

test("a run in progress is not started twice", async () => {
  const { db, call, cron } = setUp();
  // Partiful is mid-run (its lease has a minute left).
  db.exec(`UPDATE sync_state SET lease_until = '${new Date(NOW + MINUTE).toISOString()}' WHERE source = 'partiful'`);
  assert.deepEqual(await call("/sync/run/partiful", { method: "POST" }), [409, { ok: false, error: "already running" }]);
  await cron(0);
  // The tick moved on to the next source instead.
  assert.deepEqual(history(db).map((r) => r.source), ["eventbrite"]);
  const [, health] = await call("/sync/health");
  assert.equal(health.sources[0].running, true);

  // A run that died without finishing frees itself when its lease runs out.
  await cron(5);
  assert.equal(history(db).at(-1).source, "partiful");
});

test("sync endpoints: behind the shared secret, with health, history and run-now", async () => {
  const { db, call, cron, partiful } = setUp();
  for (const path of ["/sync/health", "/sync/runs", "/sync/run/partiful"]) {
    assert.deepEqual(await call(path, { token: null, method: path.includes("/run/") ? "POST" : "GET" }), [401, { ok: false, error: "unauthorized" }]);
    assert.equal((await call(path, { token: "wrong" }))[0], 401);
  }
  assert.equal(rows(db, "SELECT count(*) AS n FROM sync_runs")[0].n, 0);

  // Before anything has run.
  const [status, empty] = await call("/sync/health");
  assert.equal(status, 200);
  assert.deepEqual(empty.sources.map((s) => [s.source, s.status, s.lastRun]), [["partiful", "waiting", null], ["eventbrite", "waiting", null], ["resend_pull", "waiting", null], ["resend_push", "waiting", null], ["people", "waiting", null]]);
  assert.deepEqual(empty.totals, { people: 0, events: 1, registrations: 0, email_contacts: 0, unsubscribed: 0, waiting_for_resend: 0, without_person: 0 });

  // Run one source now.
  const [, ran] = await call("/sync/run/partiful", { method: "POST" });
  assert.equal(ran.ok, true);
  assert.deepEqual({ source: ran.run.source, startedBy: ran.run.startedBy, ok: ran.run.ok, idle: ran.run.idle, error: ran.run.error, more: ran.run.more }, { source: "partiful", startedBy: "manual", ok: true, idle: false, error: null, more: true });
  assert.deepEqual({ listings: ran.run.counts.listings, created: ran.run.counts.events_created, guests: ran.run.counts.guests, people: ran.run.counts.people_created }, { listings: 2, created: 1, guests: 2, people: 2 });

  // Asked by hand, a source works even when it is not due. Here that reads the past event.
  const calls = partiful.state.calls.length;
  const [, again] = await call("/sync/run/partiful", { method: "POST" });
  assert.equal(again.run.counts.guests, 2);
  assert.ok(partiful.state.calls.length > calls);

  for (let minute = 1; minute <= 4; minute++) await cron(minute);
  const [, health] = await call("/sync/health");
  assert.equal(health.now, new Date(NOW + 4 * MINUTE).toISOString());
  assert.deepEqual(health.totals, { people: 3, events: 2, registrations: 4, email_contacts: 2, unsubscribed: 0, waiting_for_resend: 0, without_person: 0 });
  const p = health.sources[0];
  assert.deepEqual(Object.keys(p).sort(), ["consecutiveFailures", "lastCheckedAt", "lastError", "lastFailureAt", "lastRun", "lastStartedAt", "lastSuccessAt", "nextDueAt", "running", "source", "status", "warning"]);
  assert.deepEqual([p.status, p.running, p.lastSuccessAt, p.lastRun.startedBy, p.lastRun.ok, typeof p.lastRun.counts.guests], ["ok", false, new Date(NOW).toISOString(), "manual", true, "number"]);
  assert.deepEqual(health.listings.map((l) => [l.source, l.eventId, l.guestCount, l.final, l.midway]), [
    ["eventbrite", SOIREE.id, 0, false, false],
    ["partiful", SOIREE.id, 2, false, false],
    ["partiful", "brunch-and-building-2026-12-12", 2, true, false],
  ]);
  // Health is about the sync, not the people: no addresses, names or notes on where a source left off.
  assert.equal(/example\.com|Guest \d|cursor|refused/.test(JSON.stringify(health)), false);

  // History, newest first, optionally for one source.
  const [, all] = await call("/sync/runs");
  assert.equal(all.runs.length, rows(db, "SELECT count(*) AS n FROM sync_runs")[0].n);
  assert.deepEqual(all.runs.map((r) => r.startedAt), all.runs.map((r) => r.startedAt).sort().reverse());
  const [, some] = await call("/sync/runs?source=partiful&limit=1");
  assert.deepEqual(some.runs.map((r) => [r.source, r.startedBy]), [["partiful", "manual"]]);
  assert.deepEqual(await call("/sync/runs?source=nope"), [400, { ok: false, error: "unknown source" }]);

  // Unknown paths and wrong methods.
  assert.equal((await call("/sync/run/nope", { method: "POST" }))[0], 404);
  assert.equal((await call("/sync/run/partiful"))[0], 405);
  assert.equal((await call("/sync/health", { method: "POST", body: {} }))[0], 405);
  assert.equal((await call("/sync/nope"))[0], 404);
  assert.equal((await call("/sync"))[0], 404);
});

test("a source that is long overdue shows as stale, which means the cron has stopped", async () => {
  const { call, cron } = setUp();
  for (let minute = 0; minute < 5; minute++) await cron(minute);
  clock.now = () => NOW + 3 * 60 * MINUTE;
  const [, health] = await call("/sync/health");
  assert.deepEqual([...new Set(health.sources.map((s) => s.status))], ["stale"]);
  assert.equal(health.healthy, false);
});

test("a heavy day stays inside the free plan's limits on every tick", async () => {
  const { db, cron } = setUp({
    soireeGuests: Array.from({ length: 320 }, (_, i) => guest(i + 1)),
    brunchGuests: Array.from({ length: 150 }, (_, i) => guest(i + 200)),
    attendees: Array.from({ length: 120 }, (_, i) => ({ id: `9${String(i).padStart(5, "0")}`, status: "Attending", profile: { name: `Ticket ${i}`, email: `guest${i + 1}@example.com` } })),
    contacts: Array.from({ length: 900 }, (_, i) => ({ id: `rc-${String(i).padStart(4, "0")}`, email: `list${i}@example.com`, unsubscribed: i % 50 === 0 })),
  });
  const worst = { queries: 0, calls: 0 };
  for (let minute = 0; minute < 90; minute++) {
    const cost = await cron(minute);
    worst.queries = Math.max(worst.queries, cost.queries);
    worst.calls = Math.max(worst.calls, cost.calls);
  }
  assert.ok(worst.queries <= 40, `queries in one tick: ${worst.queries}`);
  assert.ok(worst.calls <= 25, `calls out in one tick: ${worst.calls}`);

  // And it all arrived: every guest, every contact, everyone a person, Resend in step.
  assert.deepEqual(rows(db, "SELECT source, count(*) AS n FROM registrations GROUP BY source ORDER BY 1"), [{ source: "eventbrite", n: 120 }, { source: "partiful", n: 470 }]);
  assert.deepEqual(rows(db, "SELECT (SELECT count(*) FROM registrations WHERE person_id IS NULL) + (SELECT count(*) FROM email_contacts WHERE person_id IS NULL) AS unlinked, (SELECT count(*) FROM email_contacts WHERE unsubscribed = 1) AS unsubscribed, (SELECT count(*) FROM sync_runs WHERE ok = 0) AS failed"), [{ unlinked: 0, unsubscribed: 18, failed: 0 }]);
  const emails = rows(db, "SELECT count(*) AS n FROM email_contacts")[0].n;
  // 900 on the list already, and 349 different guests across the two events.
  assert.equal(emails, 900 + 349);
  assert.ok(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE resend_contact_id IS NOT NULL")[0].n > 900 + 300);
});

test("from the platforms to the door: a synced RSVP checks in, and a guest with no email is still a familiar face", async () => {
  const { db, call, cron, partiful, env } = setUp();
  for (let minute = 0; minute < 10; minute++) await cron(minute);

  // Guest 2 gave Partiful no email for either event. They went to the brunch, so by
  // their account they are a returning guest tonight.
  const checkIn = (body) => call(`/door/events/${SOIREE.id}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), ...body } });
  const [, byName] = await checkIn({ by: "name", name: "Guest 2" });
  assert.deepEqual([byName.result, byName.guest.returning], ["checked_in", true]);
  // Guest 1 is here for the first time.
  const [, byEmail] = await checkIn({ by: "email", email: "Guest1@example.com" });
  assert.deepEqual([byEmail.result, byEmail.guest.returning], ["checked_in", false]);

  // Someone RSVPs while the door is open. Five minutes later they are on the list.
  partiful.state.events[0].guests.push(guest(3, { name: "Late Arrival", rsvpDate: "2026-12-21T17:09:00.000Z" }));
  assert.equal((await checkIn({ by: "email", email: "guest3@example.com" }))[1].result, "not_found");
  for (let minute = 10; minute < 16; minute++) await cron(minute);
  const [, late] = await checkIn({ by: "email", email: "guest3@example.com" });
  // Guest 3 was at the brunch too.
  assert.deepEqual([late.result, late.guest.firstName, late.guest.returning], ["checked_in", "Late", true]);

  // Staff see the same on their list: the guest with no email is a familiar face.
  const login = await createPasscode(1000);
  db.prepare("INSERT INTO admin_logins (id, label, role, passcode_salt, passcode_hash, passcode_iterations, created_at) VALUES (?, 'Door', 'events', ?, ?, ?, ?)").run(login.id, login.salt, login.hash, login.iterations, "2026-12-20T00:00:00.000Z");
  const res = await worker.fetch(new Request(`https://worker.test.invalid/admin/events/${SOIREE.id}`, { headers: { Authorization: `Bearer ${STORE.token}`, "X-Admin-Login": login.id } }), env);
  const snapshot = await res.json();
  assert.deepEqual(snapshot.guests.map((g) => [g.name, g.returning, Boolean(g.checkIn)]), [["Guest 1", false, true], ["Guest 2", true, true], ["Late Arrival", true, true]]);
  assert.deepEqual(snapshot.counts, { expected: 3, checkedIn: 3, expectedGuests: 3, checkedInGuests: 3, walkIns: 0 });

  // Every arrival belongs to the same person as its RSVP.
  assert.deepEqual(rows(db, "SELECT count(*) AS n FROM check_ins k JOIN registrations g ON g.id = k.registration_id WHERE k.person_id = g.person_id"), [{ n: 3 }]);
  assert.deepEqual(rows(db, "SELECT name, events_going, events_attended FROM contacts ORDER BY name"), [
    { name: "Guest 1", events_going: 1, events_attended: 1 },
    { name: "Guest 2", events_going: 2, events_attended: 1 },
    { name: "Late Arrival", events_going: 2, events_attended: 1 },
  ]);
});

test("from a website form to Resend: the sender becomes a person, joins the list and is sent on", async () => {
  const { db, call, cron, resend } = setUp({ soireeGuests: [], brunchGuests: [] });
  const submission = { id: crypto.randomUUID(), submittedAt: "2026-12-21T17:00:00.000Z", kind: "talent", name: "Jordan Smith", email: "Jordan@Example.com", fields: { skills: ["Development"] } };
  assert.equal((await call("/submissions", { method: "POST", body: submission }))[0], 200);

  assert.deepEqual(rows(db, "SELECT name, email, submission_count, email_status FROM contacts"), [{ name: "Jordan Smith", email: "Jordan@Example.com", submission_count: 1, email_status: "subscribed" }]);
  for (let minute = 0; minute < 5; minute++) await cron(minute);
  const contact = resend.byEmail("jordan@example.com");
  assert.deepEqual([contact.first_name, contact.last_name, contact.unsubscribed], ["Jordan", "Smith", false]);
  assert.equal(rows(db, "SELECT resend_contact_id FROM email_contacts")[0].resend_contact_id, contact.id);

  // They unsubscribe from an email. Within one pull the database knows.
  contact.unsubscribed = true;
  for (let minute = 5; minute < 25; minute++) await cron(minute);
  assert.deepEqual(rows(db, "SELECT email_status FROM contacts"), [{ email_status: "unsubscribed" }]);
  // Sending the same form again does not re-subscribe them, here or in Resend.
  await call("/submissions", { method: "POST", body: { ...submission, id: crypto.randomUUID(), fields: { skills: ["Design"] } } });
  for (let minute = 25; minute < 45; minute++) await cron(minute);
  assert.deepEqual([rows(db, "SELECT unsubscribed FROM email_contacts")[0].unsubscribed, resend.byEmail("jordan@example.com").unsubscribed, rows(db, "SELECT count(*) AS n FROM people")[0].n], [1, true, 1]);
});

test("guests loaded by the import script are picked up and linked by the next people run", async () => {
  const { db, cron, resend } = setUp({ soireeGuests: [], brunchGuests: [] });
  const imported = toRegistrations([{ id: "g1", name: "Dana O'Brien", status: "GOING", count: 1, userId: "u1" }], [{ guestId: "g1", email: "dana@example.com", answers: [] }]);
  db.exec(buildSql(SOIREE.id, imported, "2026-12-21T16:59:00.000Z"));
  assert.deepEqual(rows(db, "SELECT person_id FROM registrations"), [{ person_id: null }]);

  for (let minute = 0; minute < 10; minute++) await cron(minute);
  assert.deepEqual(rows(db, "SELECT count(*) AS n FROM registrations WHERE person_id IS NULL"), [{ n: 0 }]);
  assert.deepEqual(rows(db, "SELECT name, email FROM contacts"), [{ name: "Dana O'Brien", email: "dana@example.com" }]);
  assert.equal(resend.byEmail("dana@example.com").first_name, "Dana");
});
