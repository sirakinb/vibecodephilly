// The Partiful and Eventbrite sources: discovering events, keeping guests current,
// backfilling past events, and what happens when a platform misbehaves. The real
// Worker code runs against fakes of both services. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { localDate, sameTitle, slugify } from "../worker/sync-events.ts";
import { runSource } from "../worker/sync.ts";
import { EVENTBRITE_TOKEN, PARTIFUL, fakeEventbrite, fakePartiful } from "./fakes.mjs";
import { STORE, binding, openDb, router, rows } from "./helpers.mjs";

// Noon Eastern on the day of the Soirée.
const NOW = Date.parse("2026-12-21T17:00:00.000Z");
const MINUTE = 60_000;
const realNow = clock.now;
const blocked = globalThis.fetch;
let net;
beforeEach(() => {
  clock.now = () => NOW;
});
afterEach(() => {
  globalThis.fetch = blocked;
});
process.on("exit", () => {
  clock.now = realNow;
});

const SOIREE = { id: "ai-holiday-soiree-2026-12-21", partiful: "a0MvJ1QbAsidvRt5SV4c", eventbrite: "2006600709739" };

// The database as it is today: the Soirée, made by hand and tied to both platforms.
function database() {
  const db = openDb();
  db.prepare("INSERT INTO events (id, title, starts_at, venue, partiful_event_id, eventbrite_event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(SOIREE.id, "AI Holiday Soirée", "2026-12-21T17:30:00-05:00", "The Ritz-Carlton Residences", SOIREE.partiful, SOIREE.eventbrite, "2026-12-21T03:03:01.352Z");
  return db;
}

const QUESTIONS = [
  { id: "q-email", text: "What is your email address?", type: "text" },
  { id: "q-build", text: "What are you building?", type: "text" },
];
const guest = (i, over = {}) => ({ id: `guest${String(i).padStart(4, "0")}`, name: `Guest ${i}`, status: "GOING", count: 1, rsvpDate: "2026-12-10T15:00:00.123Z", userId: `user${i}`, answers: { "q-email": `guest${i}@example.com` }, ...over });
const soiree = (guests) => ({ id: SOIREE.partiful, title: "AI Holiday Soirée", startDate: "2026-12-21T22:30:00.000Z", location: "The Ritz-Carlton Residences, 1414 S Penn Square", questions: QUESTIONS, guests });
const past = (id, title, startDate, guests = [], over = {}) => ({ id, title, startDate, when: "past", questions: QUESTIONS, guests, ...over });

function setUp({ partiful = [], eventbrite = [], pageSize } = {}) {
  const db = database();
  const p = fakePartiful(partiful);
  const e = fakeEventbrite(eventbrite, { pageSize });
  net = router({ ...p.handlers, ...e.handlers });
  globalThis.fetch = net.fetch;
  const tally = { queries: 0 };
  const env = { DB: binding(db, tally), SUBMISSIONS_TOKEN: STORE.token, PARTIFUL_REFRESH_TOKEN: PARTIFUL.refreshToken, PARTIFUL_WEB_API_KEY: PARTIFUL.apiKey, EVENTBRITE_TOKEN };
  // One run of a source, with what it cost.
  const run = async (source, options = {}) => {
    const [queries, calls] = [tally.queries, net.calls.length];
    const result = await runSource({ ...env, ...options.env }, source, { startedBy: "cron", force: options.force });
    return { ...result, queries: tally.queries - queries, calls: net.calls.length - calls };
  };
  return { db, p, e, env, run };
}

const withoutPerson = (list) => list.map((row) => ({ ...row, person_id: undefined })).map((row) => JSON.parse(JSON.stringify(row)));
const registrations = (db, where = "1 = 1") => rows(db, `SELECT event_id, source, external_id, external_user_id, name, email, status, party_size, person_id FROM registrations WHERE ${where} ORDER BY event_id, source, external_id`);
const state = (db, source) => rows(db, `SELECT * FROM sync_state WHERE source = '${source}'`)[0];

test("event ids are readable, and titles match only when they clearly name the same event", () => {
  assert.equal(slugify("AI Holiday Soirée"), "ai-holiday-soiree");
  assert.equal(slugify("Brunch & Building!"), "brunch-and-building");
  assert.equal(slugify("  🎉  "), "event");
  assert.equal(localDate("2026-12-21T22:30:00.000Z", "America/New_York"), "2026-12-21");
  // Late evening in Philadelphia is already tomorrow in UTC.
  assert.equal(localDate("2026-12-22T03:30:00.000Z", "America/New_York"), "2026-12-21");
  assert.equal(localDate("2026-12-21T17:30:00-05:00", "Not/AZone"), "2026-12-21");
  assert.equal(localDate("soon"), null);

  assert.equal(sameTitle("AI Holiday Soirée", "ai holiday soiree"), true);
  assert.equal(sameTitle("AI Holiday Soirée", "The AI Holiday Soirée | Vibe Code Philly"), true);
  assert.equal(sameTitle("Brunch & Building", "Brunch and Building"), true);
  assert.equal(sameTitle("Brunch and Building", "Breakfast and Building"), false);
  assert.equal(sameTitle("Holiday Party", "AI Holiday Soirée"), false);
  // One word is not enough to call two events the same, unless it is the whole title.
  assert.equal(sameTitle("Building", "Brunch and Building"), false);
  assert.equal(sameTitle("Hackathon", "hackathon"), true);
  assert.equal(sameTitle("", "Anything"), false);
});

test("Partiful: hosted events are discovered, new ones get readable ids, and the Soirée row is left as it is", async () => {
  const { db, p, run } = setUp({
    partiful: [
      soiree([guest(1)]),
      past("brunchBrunchBrunch01", "Brunch & Building", "2026-12-12T16:00:00.000Z", [], { location: "iMunch Cafe, 1233 N 31st St" }),
      past("meetupJune0000000001", "Vibe Code Philly", "2026-06-20T16:00:00.000Z"),
      past("meetupMarch000000001", "Vibe Code Philly", "2026-03-28T18:00:00.000Z"),
      // Late evening locally: the id carries the local day.
      past("meetupNovember000001", "Vibe Code Philly", { _seconds: Date.parse("2025-11-14T00:30:00.000Z") / 1000 }),
      // Someone else's party, and a draft: neither becomes an event.
      past("someoneElsesParty001", "Housewarming", "2026-08-01T22:00:00.000Z", [], { ownerIds: ["another-host"] }),
      { id: "draftdraftdraft00001", title: "Not announced yet", startDate: "2027-02-01T23:00:00.000Z", status: "DRAFT" },
    ],
  });
  const before = rows(db, "SELECT * FROM events")[0];
  const result = await run("partiful");
  assert.equal(result.ok, true);
  assert.deepEqual([result.counts.listings, result.counts.events_created, result.counts.events_linked], [5, 4, 0]);

  assert.deepEqual(rows(db, "SELECT id, title, starts_at, venue, partiful_event_id, eventbrite_event_id FROM events ORDER BY starts_at"), [
    { id: "vibe-code-philly-2025-11-13", title: "Vibe Code Philly", starts_at: "2025-11-14T00:30:00.000Z", venue: null, partiful_event_id: "meetupNovember000001", eventbrite_event_id: null },
    { id: "vibe-code-philly-2026-03-28", title: "Vibe Code Philly", starts_at: "2026-03-28T18:00:00.000Z", venue: null, partiful_event_id: "meetupMarch000000001", eventbrite_event_id: null },
    { id: "vibe-code-philly-2026-06-20", title: "Vibe Code Philly", starts_at: "2026-06-20T16:00:00.000Z", venue: null, partiful_event_id: "meetupJune0000000001", eventbrite_event_id: null },
    { id: "brunch-and-building-2026-12-12", title: "Brunch & Building", starts_at: "2026-12-12T16:00:00.000Z", venue: "iMunch Cafe, 1233 N 31st St", partiful_event_id: "brunchBrunchBrunch01", eventbrite_event_id: null },
    { id: before.id, title: before.title, starts_at: before.starts_at, venue: before.venue, partiful_event_id: SOIREE.partiful, eventbrite_event_id: SOIREE.eventbrite },
  ]);
  assert.deepEqual(rows(db, "SELECT * FROM events WHERE id = ?".replace("?", `'${SOIREE.id}'`))[0], before);
  // Events the sync made follow their listing. The one made by hand does not.
  assert.deepEqual(rows(db, "SELECT external_id, owns_event FROM event_sync ORDER BY owns_event, external_id").map((s) => [s.external_id, s.owns_event]), [
    [SOIREE.partiful, 0], ["brunchBrunchBrunch01", 1], ["meetupJune0000000001", 1], ["meetupMarch000000001", 1], ["meetupNovember000001", 1],
  ]);

  // The host renames and moves the brunch, and renames the Soirée, on Partiful.
  p.state.events[1].title = "Brunch and Building";
  p.state.events[1].startDate = "2026-12-13T16:00:00.000Z";
  p.state.events[0].title = "AI Holiday Soirée (sold out)";
  clock.now = () => NOW + 61 * MINUTE;
  await run("partiful");
  // Same id, so links to it keep working.
  assert.deepEqual(rows(db, "SELECT title, starts_at FROM events WHERE id = 'brunch-and-building-2026-12-12'"), [{ title: "Brunch and Building", starts_at: "2026-12-13T16:00:00.000Z" }]);
  assert.deepEqual(rows(db, "SELECT * FROM events WHERE id = ?".replace("?", `'${SOIREE.id}'`))[0], before);
  assert.equal(rows(db, "SELECT count(*) AS n FROM events")[0].n, 5);
});

test("Partiful: guests become registrations with a person each, and a quiet re-read writes nothing", async () => {
  const { db, p, run } = setUp({
    partiful: [
      soiree([
        guest(1, { name: "  Dana O'Brien ", count: 2, rsvpMessage: "Can't wait", answers: { "q-email": " Dana@Example.com ", "q-build": "A door app" } }),
        // Answered nothing, so no email: known by their Partiful account alone.
        guest(2, { name: "Lee Park", status: "SENT", answers: undefined, rsvpDate: undefined }),
        // An approval-only event's wording for going.
        guest(3, { name: "Ari Cole", status: "APPROVED" }),
        guest(4, { name: "", status: "SOMETHING_NEW", count: 0, answers: { "q-email": "not-an-email" } }),
      ]),
    ],
  });
  const first = await run("partiful");
  assert.equal(first.ok, true);
  assert.deepEqual({ guests: first.counts.guests, changed: first.counts.changed, removed: first.counts.removed, people: first.counts.people_created, contacts: first.counts.contacts_added }, { guests: 4, changed: 4, removed: 0, people: 4, contacts: 2 });

  const stored = registrations(db);
  assert.deepEqual(withoutPerson(stored), [
    { event_id: SOIREE.id, source: "partiful", external_id: "guest0001", external_user_id: "user1", name: "Dana O'Brien", email: "Dana@Example.com", status: "going", party_size: 2 },
    { event_id: SOIREE.id, source: "partiful", external_id: "guest0002", external_user_id: "user2", name: "Lee Park", email: null, status: "invited", party_size: 1 },
    { event_id: SOIREE.id, source: "partiful", external_id: "guest0003", external_user_id: "user3", name: "Ari Cole", email: "guest3@example.com", status: "going", party_size: 1 },
    { event_id: SOIREE.id, source: "partiful", external_id: "guest0004", external_user_id: "user4", name: "Guest", email: null, status: "something_new", party_size: 1 },
  ]);
  assert.equal(new Set(stored.map((r) => r.person_id)).size, 4);
  assert.deepEqual(rows(db, "SELECT answers, note, registered_at FROM registrations WHERE external_id = 'guest0001'"), [
    { answers: JSON.stringify([{ questionId: "q-email", question: "What is your email address?", answer: "Dana@Example.com" }, { questionId: "q-build", question: "What are you building?", answer: "A door app" }]), note: "Can't wait", registered_at: "2026-12-10T15:00:00.123Z" },
  ]);
  assert.deepEqual(rows(db, "SELECT kind, value FROM person_identities WHERE person_id = ?".replace("?", `'${stored[1].person_id}'`)), [{ kind: "partiful_user", value: "user2" }]);
  assert.deepEqual(rows(db, "SELECT guest_count, final, guests_cursor FROM event_sync"), [{ guest_count: 4, final: 0, guests_cursor: null }]);

  // Five minutes on, nothing has changed on Partiful: nothing is written here either.
  const before = rows(db, "SELECT id, last_synced_at FROM registrations ORDER BY id");
  clock.now = () => NOW + 5 * MINUTE;
  const quiet = await run("partiful");
  assert.deepEqual([quiet.counts.guests, quiet.counts.changed, quiet.counts.removed], [4, 0, 0]);
  assert.deepEqual(rows(db, "SELECT id, last_synced_at FROM registrations ORDER BY id"), before);

  // Dana brings nobody after all, and Lee answers with an email.
  p.state.events[0].guests[0].count = 1;
  Object.assign(p.state.events[0].guests[1], { status: "GOING", answers: { "q-email": "lee@example.com" } });
  clock.now = () => NOW + 10 * MINUTE;
  const changed = await run("partiful");
  assert.deepEqual([changed.counts.changed, changed.counts.people_created, changed.counts.contacts_added], [2, 0, 1]);
  const after = registrations(db);
  assert.deepEqual([after[0].party_size, after[1].status, after[1].email], [1, "going", "lee@example.com"]);
  // The same rows and the same people.
  assert.deepEqual(after.map((r) => r.person_id), stored.map((r) => r.person_id));
  assert.deepEqual(rows(db, "SELECT kind FROM person_identities WHERE person_id = ?".replace("?", `'${stored[1].person_id}'`) + " ORDER BY kind"), [{ kind: "email" }, { kind: "partiful_user" }]);
});

test("a guest taken off the platform's list is marked removed, unless the list came back suspiciously short", async () => {
  const guests = Array.from({ length: 6 }, (_, i) => guest(i + 1));
  const { db, p, run } = setUp({ partiful: [soiree(guests)] });
  await run("partiful");

  p.state.events[0].guests = guests.slice(0, 5);
  clock.now = () => NOW + 5 * MINUTE;
  assert.equal((await run("partiful")).counts.removed, 1);
  assert.deepEqual(rows(db, "SELECT external_id FROM registrations WHERE status = 'removed'"), [{ external_id: "guest0006" }]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 6);

  // Partiful answers with one guest where there were five. Nobody is struck off.
  p.state.events[0].guests = guests.slice(0, 1);
  clock.now = () => NOW + 10 * MINUTE;
  assert.equal((await run("partiful")).counts.removed, 0);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE status = 'removed'")[0].n, 1);

  // Back on the list: back to how they RSVPed.
  p.state.events[0].guests = guests;
  clock.now = () => NOW + 15 * MINUTE;
  await run("partiful");
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE status = 'removed'")[0].n, 0);
});

test("past events are backfilled once each, one per run, newest first, and then left alone", async () => {
  const { db, p, run } = setUp({
    partiful: [
      soiree([guest(1), guest(2)]),
      past("brunchBrunchBrunch01", "Brunch and Building", "2026-12-12T16:00:00.000Z", [guest(1), guest(3, { answers: undefined })]),
      past("meetupJune0000000001", "Vibe Code Philly", "2026-06-20T16:00:00.000Z", [guest(3, { answers: { "q-email": "guest3@example.com" } }), guest(4)]),
    ],
  });
  const guestCalls = () => p.state.calls.filter((c) => c.startsWith("guests:")).map((c) => c.slice(7));

  // Run 1: discover, and read the event happening today first.
  const one = await run("partiful");
  assert.deepEqual(guestCalls(), [SOIREE.partiful]);
  assert.equal(one.more, true);
  // Runs 2 and 3: one past event each, the more recent first.
  const two = await run("partiful");
  const three = await run("partiful");
  assert.deepEqual(guestCalls(), [SOIREE.partiful, "brunchBrunchBrunch01", "meetupJune0000000001"]);
  assert.deepEqual([two.more, three.more], [true, false]);
  assert.deepEqual(rows(db, "SELECT e.id, s.final, s.guest_count FROM event_sync s JOIN events e ON e.partiful_event_id = s.external_id ORDER BY e.starts_at"), [
    { id: "vibe-code-philly-2026-06-20", final: 1, guest_count: 2 },
    { id: "brunch-and-building-2026-12-12", final: 1, guest_count: 2 },
    { id: SOIREE.id, final: 0, guest_count: 2 },
  ]);

  // Guest 1 came to the brunch and is at the Soirée: one person, two events. Guest 3
  // gave no email at the brunch and one in June: still one person, by their account.
  assert.deepEqual(rows(db, "SELECT email, events_going FROM contacts ORDER BY email"), [
    { email: "guest1@example.com", events_going: 2 },
    { email: "guest2@example.com", events_going: 1 },
    { email: "guest3@example.com", events_going: 2 },
    { email: "guest4@example.com", events_going: 1 },
  ]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM people WHERE merged_into IS NULL")[0].n, 4);

  // From here on only the Soirée is read, however many runs go by.
  for (let i = 1; i <= 6; i++) {
    clock.now = () => NOW + i * 5 * MINUTE;
    await run("partiful");
  }
  assert.deepEqual(guestCalls().slice(3), Array(6).fill(SOIREE.partiful));
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 6);

  // Once the Soirée is well over it gets one last read and is closed too.
  clock.now = () => Date.parse("2026-12-22T22:00:00.000Z");
  await run("partiful");
  assert.deepEqual(rows(db, "SELECT final FROM event_sync WHERE external_id = ?".replace("?", `'${SOIREE.partiful}'`)), [{ final: 1 }]);
  const calls = p.state.calls.length;
  clock.now = () => Date.parse("2026-12-22T22:10:00.000Z");
  const idle = await run("partiful");
  assert.equal(idle.idle, true);
  // Nothing due: no sign-in, no calls, and no row in the history.
  assert.equal(p.state.calls.length, calls);
  assert.equal(rows(db, "SELECT count(*) AS n FROM sync_runs")[0].n, 10);
});

test("a long guest list is read a bounded amount per run and carries on where it left off", async () => {
  const guests = Array.from({ length: 350 }, (_, i) => guest(i + 1, { answers: i % 2 ? { "q-email": `guest${i + 1}@example.com` } : undefined }));
  const { db, p, run } = setUp({ partiful: [soiree(guests)] });

  const first = await run("partiful");
  assert.deepEqual([first.ok, first.counts.guests, first.counts.lists_finished, first.more], [true, 300, 0, true]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 300);
  const cursor = JSON.parse(rows(db, "SELECT guests_cursor FROM event_sync")[0].guests_cursor);
  assert.deepEqual([cursor.token, cursor.seen.length], ["300", 300]);
  // Never more than 100 guests asked for at once.
  assert.deepEqual([...new Set(p.state.pageSizes)], [100]);

  const second = await run("partiful");
  assert.deepEqual([second.counts.guests, second.counts.lists_finished, second.counts.removed, second.more], [50, 1, 0, false]);
  assert.deepEqual(rows(db, "SELECT guest_count, guests_cursor FROM event_sync"), [{ guest_count: 350, guests_cursor: null }]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE person_id IS NOT NULL")[0].n, 350);

  // The free plan allows about 50 calls out and 50 queries in one run.
  for (const result of [first, second]) {
    assert.ok(result.calls <= 8, `calls: ${result.calls}`);
    assert.ok(result.queries <= 25, `queries: ${result.queries}`);
  }
});

test("when Partiful fails part-way, what was read is kept and the next run carries on", async (t) => {
  t.mock.method(console, "error", () => {});
  const guests = Array.from({ length: 250 }, (_, i) => guest(i + 1));
  const { db, p, run } = setUp({ partiful: [soiree(guests)] });
  p.state.fail.guestsFrom = 200;

  const failed = await run("partiful");
  assert.deepEqual([failed.ok, failed.error, failed.counts.guests, failed.counts.lists_finished], [false, "partiful guests: HTTP 500 INTERNAL", 200, 0]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE person_id IS NOT NULL")[0].n, 200);
  assert.equal(JSON.parse(rows(db, "SELECT guests_cursor FROM event_sync")[0].guests_cursor).token, "200");
  let s = state(db, "partiful");
  assert.deepEqual([s.consecutive_failures, s.last_error, s.next_due_at], [1, "partiful guests: HTTP 500 INTERNAL", new Date(NOW + 2 * MINUTE).toISOString()]);

  // Partiful recovers. The list finishes from where it stopped.
  delete p.state.fail.guestsFrom;
  const recovered = await run("partiful");
  assert.deepEqual([recovered.ok, recovered.counts.guests, recovered.counts.lists_finished], [true, 50, 1]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 250);
  s = state(db, "partiful");
  assert.deepEqual([s.consecutive_failures, s.last_error, s.last_success_at], [0, null, new Date(NOW).toISOString()]);

  // A place to carry on from that Partiful no longer accepts is dropped, and the list
  // is read from the top next time.
  db.exec(`UPDATE event_sync SET guests_cursor = '{"token":"100","seen":["guest0001"]}'`);
  p.state.fail.guestsFrom = 100;
  assert.equal((await run("partiful")).ok, false);
  assert.deepEqual(rows(db, "SELECT guests_cursor FROM event_sync"), [{ guests_cursor: null }]);
  delete p.state.fail.guestsFrom;
  clock.now = () => NOW + 5 * MINUTE;
  assert.deepEqual((await run("partiful")).counts.guests, 250);
});

test("a source that keeps failing waits longer before each retry, up to half an hour", async (t) => {
  t.mock.method(console, "error", () => {});
  const { db, p, run } = setUp({ partiful: [soiree([guest(1)])] });
  p.state.fail.token = 500;
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await run("partiful");
    waits.push((Date.parse(state(db, "partiful").next_due_at) - NOW) / MINUTE);
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 30, 30]);
  const s = state(db, "partiful");
  assert.deepEqual([s.consecutive_failures, s.last_success_at, s.last_failure_at], [6, null, new Date(NOW).toISOString()]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM sync_runs WHERE ok = 0")[0].n, 6);

  delete p.state.fail.token;
  await run("partiful");
  assert.deepEqual([state(db, "partiful").consecutive_failures, (Date.parse(state(db, "partiful").next_due_at) - NOW) / MINUTE], [0, 5]);
});

test("Partiful sign-in problems are recorded plainly, without anyone's details, and a changed token is flagged", async (t) => {
  t.mock.method(console, "error", () => {});
  const { db, p, run } = setUp({ partiful: [soiree([guest(1, { name: "Dana O'Brien", answers: { "q-email": "dana@example.com" } })])] });

  // The session has been signed out.
  p.state.fail.token = 400;
  const refused = await run("partiful");
  assert.deepEqual([refused.ok, refused.error], [false, "partiful sign-in was refused (HTTP 400 TOKEN_EXPIRED). Sign in again with partiful-pp-cli and update PARTIFUL_REFRESH_TOKEN."]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 0);
  delete p.state.fail.token;

  // A missing secret says which.
  const unset = await run("partiful", { env: { PARTIFUL_REFRESH_TOKEN: "" } });
  assert.deepEqual([unset.ok, unset.error], [false, "partiful: PARTIFUL_REFRESH_TOKEN or PARTIFUL_WEB_API_KEY is not set"]);

  // The home page calls break but guest lists still work: the known event is still read.
  db.exec(`INSERT INTO event_sync (source, external_id, title, starts_at, discovered_at, updated_at) VALUES ('partiful', '${SOIREE.partiful}', 'AI Holiday Soirée', '2026-12-21T22:30:00.000Z', 'x', 'x')`);
  p.state.fail.home = 503;
  const half = await run("partiful");
  assert.deepEqual([half.ok, half.error, half.counts.guests], [false, "partiful getMyUpcomingEventsForHomePage: HTTP 503 INTERNAL", 1]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 1);
  delete p.state.fail.home;

  // Google hands back a different refresh token: the run works, with a warning.
  p.state.issue = "refresh-token-two";
  const rotated = await run("partiful", { force: true });
  assert.equal(rotated.ok, true);
  assert.match(state(db, "partiful").warning, /^Google issued a new Partiful sign-in token/);
  p.state.issue = PARTIFUL.refreshToken;
  await run("partiful", { force: true });
  assert.equal(state(db, "partiful").warning, null);

  // Nothing recorded about any run names a guest or holds a token.
  const recorded = JSON.stringify([rows(db, "SELECT * FROM sync_runs"), rows(db, "SELECT * FROM sync_state")]);
  for (const secret of ["dana", "Dana", "O'Brien", "example.com", PARTIFUL.refreshToken, "refresh-token-two", "id-token-one", PARTIFUL.apiKey]) assert.equal(recorded.includes(secret), false, secret);
  // The token travels only to Google, and only in the body of the sign-in call.
  for (const c of net.calls) {
    assert.equal(c.url.includes(PARTIFUL.refreshToken), false);
    if (c.host !== "securetoken.googleapis.com") assert.equal(String(c.init.body ?? "").includes(PARTIFUL.refreshToken), false);
  }
});

const attendee = (i, over = {}) => ({ id: `90${String(i).padStart(4, "0")}`, created: "2026-12-15T12:00:00Z", quantity: 1, status: "Attending", cancelled: false, refunded: false, profile: { name: `Guest ${i}`, first_name: "Guest", last_name: String(i), email: `guest${i}@example.com` }, answers: [], ...over });

test("Eventbrite: listings join the event they clearly belong to, and anything else becomes its own event", async () => {
  const { db, run } = setUp({
    partiful: [soiree([guest(1)]), past("brunchBrunchBrunch01", "Brunch & Building", "2026-12-12T16:00:00.000Z", [guest(1)])],
    eventbrite: [
      { id: SOIREE.eventbrite, name: "AI Holiday Soirée", start: "2026-12-21T22:30:00Z", end: "2026-12-22T02:30:00Z", attendees: [attendee(1), attendee(7, { cancelled: true })] },
      // The same brunch, worded a little differently, on the same local day.
      { id: "1111111111111", name: "Brunch and Building | Vibe Code Philly", start: "2026-12-12T16:00:00Z", end: "2026-12-12T18:00:00Z", status: "completed", venue: "iMunch Cafe", address: "1233 N 31st St, Philadelphia", attendees: [attendee(2)] },
      // Same title a week later: a different event.
      { id: "2222222222222", name: "Brunch and Building", start: "2026-12-19T16:00:00Z", status: "completed", attendees: [] },
      // Same day as the brunch, different thing.
      { id: "3333333333333", name: "Founders Dinner", start: "2026-12-12T23:00:00Z", status: "completed", venue: "Parc", attendees: [] },
      { id: "4444444444444", name: "Unannounced", start: "2027-01-10T23:00:00Z", status: "draft", attendees: [] },
    ],
  });
  for (let i = 0; i < 2; i++) await run("partiful");
  const soireeRow = rows(db, "SELECT * FROM events WHERE id = ?".replace("?", `'${SOIREE.id}'`))[0];

  const first = await run("eventbrite");
  assert.equal(first.ok, true);
  assert.deepEqual([first.counts.listings, first.counts.events_created, first.counts.events_linked], [4, 2, 1]);
  assert.deepEqual(rows(db, "SELECT id, title, venue, partiful_event_id IS NOT NULL AS partiful, eventbrite_event_id FROM events ORDER BY starts_at"), [
    { id: "brunch-and-building-2026-12-12", title: "Brunch & Building", venue: null, partiful: 1, eventbrite_event_id: "1111111111111" },
    { id: "founders-dinner-2026-12-12", title: "Founders Dinner", venue: "Parc", partiful: 0, eventbrite_event_id: "3333333333333" },
    { id: "brunch-and-building-2026-12-19", title: "Brunch and Building", venue: null, partiful: 0, eventbrite_event_id: "2222222222222" },
    { id: SOIREE.id, title: "AI Holiday Soirée", venue: "The Ritz-Carlton Residences", partiful: 1, eventbrite_event_id: SOIREE.eventbrite },
  ]);
  assert.deepEqual(rows(db, "SELECT * FROM events WHERE id = ?".replace("?", `'${SOIREE.id}'`))[0], soireeRow);

  // The Soirée's attendees came in on that first run. The past events follow.
  for (let i = 0; i < 3; i++) await run("eventbrite");
  assert.deepEqual(withoutPerson(registrations(db, "source = 'eventbrite'")), [
    { event_id: SOIREE.id, source: "eventbrite", external_id: "900001", external_user_id: null, name: "Guest 1", email: "guest1@example.com", status: "going", party_size: 1 },
    { event_id: SOIREE.id, source: "eventbrite", external_id: "900007", external_user_id: null, name: "Guest 7", email: "guest7@example.com", status: "cancelled", party_size: 1 },
    { event_id: "brunch-and-building-2026-12-12", source: "eventbrite", external_id: "900002", external_user_id: null, name: "Guest 2", email: "guest2@example.com", status: "going", party_size: 1 },
  ]);
  // Guest 1 has a Partiful RSVP and an Eventbrite ticket for the Soirée, and was at
  // the brunch: one person.
  assert.deepEqual(rows(db, "SELECT count(*) AS rows, count(DISTINCT person_id) AS people, count(DISTINCT source) AS platforms FROM registrations WHERE email_normalized = 'guest1@example.com'"), [{ rows: 3, people: 1, platforms: 2 }]);
  assert.deepEqual(rows(db, "SELECT source, final FROM event_sync WHERE source = 'eventbrite' ORDER BY external_id").map((s) => s.final), [1, 0, 1, 1]);
});

test("Eventbrite: attendees are read a page at a time, and a failure is that source's alone", async (t) => {
  t.mock.method(console, "error", () => {});
  const attendees = Array.from({ length: 23 }, (_, i) => attendee(i + 1));
  const { db, e, run } = setUp({ partiful: [soiree([guest(1)])], eventbrite: [{ id: SOIREE.eventbrite, name: "AI Holiday Soirée", start: "2026-12-21T22:30:00Z", attendees }], pageSize: 4 });

  // Five pages a run: 20 attendees now, the rest next time.
  const first = await run("eventbrite");
  assert.deepEqual([first.counts.guests, first.counts.lists_finished, first.more, first.calls], [20, 0, true, 6]);
  const second = await run("eventbrite");
  assert.deepEqual([second.counts.guests, second.counts.lists_finished, second.more], [3, 1, false]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations WHERE source = 'eventbrite' AND person_id IS NOT NULL")[0].n, 23);

  // Eventbrite goes down. Its run fails with a short reason.
  e.state.fail.attendeesFrom = 0;
  clock.now = () => NOW + 5 * MINUTE;
  const down = await run("eventbrite");
  assert.deepEqual([down.ok, down.error], [false, "eventbrite attendees: HTTP 500 INTERNAL_ERROR"]);
  // A wrong token is named as such.
  clock.now = () => NOW + 10 * MINUTE;
  const denied = await run("eventbrite", { env: { EVENTBRITE_TOKEN: "wrong" }, force: true });
  assert.deepEqual([denied.ok, denied.error.startsWith("eventbrite events: HTTP 401 INVALID_AUTH")], [false, true]);
  assert.equal((await run("eventbrite", { env: { EVENTBRITE_TOKEN: undefined } })).error, "eventbrite: EVENTBRITE_TOKEN is not set");
  assert.equal(state(db, "eventbrite").consecutive_failures, 3);

  // Partiful carries on regardless, and nothing already stored was lost.
  const partiful = await run("partiful");
  assert.equal(partiful.ok, true);
  assert.equal(state(db, "partiful").consecutive_failures, 0);
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 24);
});
