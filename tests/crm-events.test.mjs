// Events in the CRM, the check-in window, and who may reach any of it. The real Worker
// code runs against a SQLite-backed D1 binding. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { checkInWindow, parseEventStart, startOfLocalDay, zonedTime } from "../src/lib/door/window.ts";
import { clock } from "../worker/http.ts";
import { EVENT, PAST_EVENT, addEvent, addGuest, addLogin, buildPeople, callAdmin, crmDb, personId, rows } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

const at = (iso) => Date.parse(iso);
const post = (db, login, path, body = {}) => callAdmin(db, `/admin/crm${path}`, { method: "POST", login, body });
const door = (db, event, body) => callAdmin(db, `/door/events/${event}${body ? "/check-in" : ""}`, body ? { method: "POST", body: { checkInId: crypto.randomUUID(), ...body } } : {});

// Tonight's event exactly as the live database holds it: made by hand, with an offset.
const TONIGHT = "2026-12-21T17:30:00-05:00";

test("tonight's event is open for guests all day today, and not the night before or the morning after", () => {
  const open = (iso, override = null) => checkInWindow(TONIGHT, override, at(iso)).open;
  // Every hour of December 21 in Philadelphia, from midnight to the last minute.
  for (let hour = 0; hour < 24; hour++) {
    const local = `2026-12-21T${String(hour).padStart(2, "0")}`;
    assert.equal(open(`${local}:00:00-05:00`), true, `${local}:00`);
    assert.equal(open(`${local}:59:59-05:00`), true, `${local}:59`);
  }
  assert.equal(open("2026-12-20T23:59:59-05:00"), false);
  // Twelve hours after it starts: 5:30 the next morning.
  assert.equal(open("2026-12-22T05:30:00-05:00"), true);
  assert.equal(open("2026-12-22T05:30:01-05:00"), false);

  const window = checkInWindow(TONIGHT, null, at("2026-12-21T06:36:00Z"));
  assert.deepEqual(window, { open: true, mode: "auto", reason: null, opensAt: "2026-12-21T05:00:00.000Z", closesAt: "2026-12-22T10:30:00.000Z" });
  // The same event stored in UTC, as the sync writes it, has the same window.
  assert.deepEqual(checkInWindow("2026-12-21T22:30:00.000Z", null, at("2026-12-21T06:36:00Z")), window);
  assert.deepEqual([checkInWindow(TONIGHT, null, at("2026-12-20T12:00:00Z")).reason, checkInWindow(TONIGHT, null, at("2026-12-23T12:00:00Z")).reason], ["before", "after"]);
});

test("the window follows the day in Philadelphia through summer time, and a master override wins either way", () => {
  // A summer evening (UTC-4), and an afternoon that is already tomorrow in UTC.
  assert.deepEqual(checkInWindow("2026-06-20T16:00:00.000Z", null, 0).opensAt, "2026-06-20T04:00:00.000Z");
  assert.deepEqual(checkInWindow("2026-07-05T01:30:00.000Z", null, 0).opensAt, "2026-07-04T04:00:00.000Z");
  // The days the clocks change: midnight is still midnight.
  assert.equal(new Date(startOfLocalDay(at("2026-03-08T22:00:00Z"))).toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(new Date(startOfLocalDay(at("2026-11-01T22:00:00Z"))).toISOString(), "2026-11-01T04:00:00.000Z");
  assert.equal(new Date(zonedTime({ year: 2027, month: 1, day: 15, hour: 18, minute: 30 })).toISOString(), "2027-01-15T23:30:00.000Z");
  assert.equal(new Date(zonedTime({ year: 2027, month: 7, day: 15, hour: 18, minute: 30 })).toISOString(), "2027-07-15T22:30:00.000Z");

  const past = at("2027-03-01T00:00:00Z");
  assert.deepEqual([checkInWindow(TONIGHT, "open", past).open, checkInWindow(TONIGHT, "open", past).mode], [true, "open"]);
  assert.deepEqual(checkInWindow(TONIGHT, "closed", at("2026-12-21T23:00:00Z")), { open: false, mode: "closed", reason: "override", opensAt: "2026-12-21T05:00:00.000Z", closesAt: "2026-12-22T10:30:00.000Z" });
  // Anything else in the column is ignored. No start time means no schedule to follow.
  assert.equal(checkInWindow(TONIGHT, "maybe", past).open, false);
  assert.deepEqual(checkInWindow(null, null, past), { open: true, mode: "auto", reason: null, opensAt: null, closesAt: null });
  assert.equal(checkInWindow("not a date", null, past).open, true);
  assert.equal(checkInWindow(null, "closed", past).open, false);
});

test("the public door is closed outside the window: the event is described, and nobody is checked in", async () => {
  const { db } = await crmDb();
  // Tonight's event is open and answers exactly as it always has.
  assert.deepEqual(await door(db, EVENT), [200, { ok: true, event: { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences" }, guestList: true }]);
  assert.equal((await door(db, EVENT, { by: "email", email: "sam@company.com" }))[1].result, "checked_in");

  // Nine days after an event, its page says so and takes no check-ins, by any route.
  const [status, past] = await door(db, PAST_EVENT);
  assert.deepEqual([status, past.checkIn, past.event.title], [200, { open: false, reason: "after", opensAt: "2026-12-12T05:00:00.000Z" }, "Brunch & Building"]);
  for (const body of [{ by: "email", email: "sam@company.com" }, { by: "name", name: "Sam Lee" }, { by: "walk_in", name: "Dana Fox", email: "dana@example.com" }]) {
    assert.deepEqual(await door(db, PAST_EVENT, body), [403, { ok: false, error: "check-in closed" }], body.by);
  }
  // And an event that has not reached its day yet.
  addEvent(db, "new-year-kickoff-2027-01-09", { title: "New Year Kickoff", starts_at: "2027-01-09T23:00:00.000Z" });
  addGuest(db, { event_id: "new-year-kickoff-2027-01-09", name: "Sam Lee", email: "sam@company.com" });
  assert.deepEqual((await door(db, "new-year-kickoff-2027-01-09"))[1].checkIn, { open: false, reason: "before", opensAt: "2027-01-09T05:00:00.000Z" });
  assert.equal((await door(db, "new-year-kickoff-2027-01-09", { by: "email", email: "sam@company.com" }))[0], 403);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 1);

  // It opens when its day starts in Philadelphia and closes 12 hours after it starts.
  clock.now = () => at("2027-01-09T05:00:00Z");
  assert.equal((await door(db, "new-year-kickoff-2027-01-09"))[1].checkIn, undefined);
  assert.equal((await door(db, "new-year-kickoff-2027-01-09", { by: "email", email: "sam@company.com" }))[1].result, "checked_in");
  clock.now = () => at("2027-01-10T11:00:01Z");
  assert.equal((await door(db, "new-year-kickoff-2027-01-09", { by: "name", name: "Sam Lee" }))[0], 403);
});

test("a master login opens or closes check-in for one event, staff are never locked out, and it is audited", async () => {
  const { db, guests, master, events, door: tablet } = await crmDb();
  // Closing tonight's event by hand: guests are turned away, staff carry on.
  const [status, closed] = await post(db, master.id, `/events/${EVENT}/check-in`, { mode: "closed" });
  assert.deepEqual([status, closed.event.checkIn.open, closed.event.checkIn.mode, closed.event.checkIn.reason], [200, false, "closed", "override"]);
  assert.deepEqual((await door(db, EVENT))[1].checkIn, { open: false, reason: "override", opensAt: "2026-12-21T05:00:00.000Z" });
  assert.equal((await door(db, EVENT, { by: "email", email: "sam@company.com" }))[0], 403);
  const [, staff] = await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: tablet.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.sam.id } });
  assert.equal(staff.created, true);

  // Back to the schedule, and a past event opened for latecomers.
  assert.equal((await post(db, master.id, `/events/${EVENT}/check-in`, { mode: "auto" }))[1].event.checkIn.open, true);
  assert.equal(rows(db, `SELECT check_in FROM events WHERE id = '${EVENT}'`)[0].check_in, null);
  assert.equal((await door(db, EVENT, { by: "email", email: "morgan@example.com" }))[1].result, "checked_in");
  assert.equal((await post(db, master.id, `/events/${PAST_EVENT}/check-in`, { mode: "open" }))[1].event.checkIn.mode, "open");
  assert.equal((await door(db, PAST_EVENT, { by: "email", email: "sam@company.com" }))[1].result, "checked_in");

  for (const mode of ["", "OPEN", "yes", true, null, undefined]) assert.equal((await post(db, master.id, `/events/${EVENT}/check-in`, { mode }))[0], 400, String(mode));
  assert.equal((await post(db, master.id, "/events/no-such-event/check-in", { mode: "open" }))[0], 404);
  // Only a master login. A door login gets the same refusal as for the rest of the CRM.
  for (const login of [events.id, tablet.id]) assert.deepEqual(await post(db, login, `/events/${EVENT}/check-in`, { mode: "closed" }), [403, { ok: false, error: "forbidden" }]);
  assert.deepEqual(rows(db, "SELECT actor_label, event_id, json_extract(detail, '$.from') AS was, json_extract(detail, '$.to') AS now FROM audit_log WHERE action = 'event.check_in' ORDER BY at, rowid"), [
    { actor_label: "Aki", event_id: EVENT, was: "auto", now: "closed" },
    { actor_label: "Aki", event_id: EVENT, was: "closed", now: "auto" },
    { actor_label: "Aki", event_id: PAST_EVENT, was: "auto", now: "open" },
  ]);
});

test("every event is listed with its counts: what is coming first, then what has been", async () => {
  const { db, guests, master, door: tablet } = await crmDb();
  addEvent(db, "new-year-kickoff-2027-01-09", { title: "New Year Kickoff", starts_at: "2027-01-09T23:00:00.000Z", venue: null });
  addEvent(db, "vibe-code-philly-2025-09-13", { title: "Vibe Code Philly", starts_at: "2025-09-13T19:00:00.000Z" });
  db.prepare("UPDATE events SET partiful_event_id = 'p-1', eventbrite_event_id = 'e-1' WHERE id = ?").run(EVENT);
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: tablet.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.jordan.id } });
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: tablet.id, body: { checkInId: crypto.randomUUID(), walkIn: { name: "Dana Fox", partySize: 3 } } });

  const [status, list] = await callAdmin(db, "/admin/crm/events", { login: master.id });
  assert.equal(status, 200);
  assert.deepEqual(list.events.map((e) => [e.id, e.upcoming, e.checkIn.open]), [
    [EVENT, true, true],
    ["new-year-kickoff-2027-01-09", true, false],
    [PAST_EVENT, false, false],
    ["vibe-code-philly-2025-09-13", false, false],
  ]);
  // Tonight: seven people RSVPed and six said yes or maybe (one declined), five are
  // going, two check-ins, five people through the door counting plus-ones.
  assert.deepEqual({ ...list.events[0], checkIn: null }, { id: EVENT, title: "AI Holiday Soirée", startsAt: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences", platforms: ["partiful", "eventbrite"], rsvps: 6, going: 5, attended: 2, peopleIn: 5, checkIn: null, upcoming: true });
  assert.deepEqual([list.events[1].platforms, list.events[1].rsvps, list.events[2].going, list.total, list.nextOffset], [[], 0, 1, 4, null]);

  const ids = async (query) => (await callAdmin(db, `/admin/crm/events${query}`, { login: master.id }))[1].events.map((e) => e.id);
  assert.deepEqual(await ids("?when=upcoming"), [EVENT, "new-year-kickoff-2027-01-09"]);
  assert.deepEqual(await ids("?when=past"), [PAST_EVENT, "vibe-code-philly-2025-09-13"]);
  assert.deepEqual(await ids("?limit=2&offset=2"), [PAST_EVENT, "vibe-code-philly-2025-09-13"]);
  assert.equal((await callAdmin(db, "/admin/crm/events?limit=2", { login: master.id }))[1].nextOffset, 2);
  assert.deepEqual((await callAdmin(db, `/admin/crm/events/${PAST_EVENT}`, { login: master.id }))[1].event.title, "Brunch & Building");
  assert.equal((await callAdmin(db, "/admin/crm/events/no-such-event", { login: master.id }))[0], 404);
});

test("an event made by hand gets a readable, unique id, works at the door, and is audited", async () => {
  const { db, master, events } = await crmDb();
  const [status, made] = await post(db, master.id, "/events", { title: "  Pizza &  Prompts Night ", startsAt: "2027-01-15T18:30", venue: "Indy Hall, 709 N 2nd St" });
  assert.equal(status, 200);
  // 6:30 in the evening in Philadelphia, stored in UTC, on that day's id.
  assert.deepEqual({ ...made.event, checkIn: made.event.checkIn.open }, { id: "pizza-and-prompts-night-2027-01-15", title: "Pizza & Prompts Night", startsAt: "2027-01-15T23:30:00.000Z", venue: "Indy Hall, 709 N 2nd St", platforms: [], rsvps: 0, going: 0, attended: 0, peopleIn: 0, checkIn: false, upcoming: true });
  assert.deepEqual(rows(db, "SELECT title, starts_at, venue, partiful_event_id, eventbrite_event_id, check_in FROM events WHERE id = 'pizza-and-prompts-night-2027-01-15'"), [{ title: "Pizza & Prompts Night", starts_at: "2027-01-15T23:30:00.000Z", venue: "Indy Hall, 709 N 2nd St", partiful_event_id: null, eventbrite_event_id: null, check_in: null }]);

  // The same title on the same day is a second event, and a late-night one is filed
  // under its day in Philadelphia, not in UTC.
  assert.equal((await post(db, master.id, "/events", { title: "Pizza & Prompts Night", startsAt: "2027-01-15T20:00:00-05:00" }))[1].event.id, "pizza-and-prompts-night-2027-01-15-2");
  assert.equal((await post(db, master.id, "/events", { title: "Late Build", startsAt: "2027-07-04T02:30:00Z", venue: "" }))[1].event.id, "late-build-2027-07-03");
  assert.deepEqual(rows(db, "SELECT actor_label, event_id, json_extract(detail, '$.title') AS title FROM audit_log WHERE action = 'event.create' ORDER BY at, rowid").map((r) => [r.actor_label, r.event_id]), [["Aki", "pizza-and-prompts-night-2027-01-15"], ["Aki", "pizza-and-prompts-night-2027-01-15-2"], ["Aki", "late-build-2027-07-03"]]);

  // It has a door view, a check-in page and a sign like any other, for every role.
  assert.equal((await callAdmin(db, "/admin/events/pizza-and-prompts-night-2027-01-15", { login: events.id }))[1].event.title, "Pizza & Prompts Night");
  assert.equal((await callAdmin(db, "/admin/events", { login: events.id }))[1].events.some((e) => e.id === "late-build-2027-07-03"), true);
  clock.now = () => at("2027-01-15T23:00:00Z");
  assert.equal((await door(db, "pizza-and-prompts-night-2027-01-15", { by: "walk_in", name: "Dana Fox", email: "dana@example.com" }))[1].result, "checked_in");

  const bad = [{}, { title: "", startsAt: "2027-01-15T18:30" }, { title: "x".repeat(201), startsAt: "2027-01-15T18:30" }, { title: "No time" }, { title: "Bad time", startsAt: "next friday" }, { title: "Bad day", startsAt: "2027-02-30T18:30" }, { title: "Bad hour", startsAt: "2027-01-15T25:00" }, { title: "Year 1", startsAt: "0001-01-01T00:00:00Z" }, { title: "Venue", startsAt: "2027-01-15T18:30", venue: "x".repeat(201) }, { title: 7, startsAt: 7 }];
  for (const body of bad) assert.equal((await post(db, master.id, "/events", body))[0], 400, JSON.stringify(body).slice(0, 60));
  assert.equal(rows(db, "SELECT count(*) AS n FROM events")[0].n, 5);
});

test("an event's start is read as a time in Philadelphia, or as a full ISO time", () => {
  assert.equal(parseEventStart("2027-01-15T18:30"), "2027-01-15T23:30:00.000Z");
  assert.equal(parseEventStart("2027-07-15 18:30"), "2027-07-15T22:30:00.000Z");
  assert.equal(parseEventStart("2027-01-15T18:30:00"), "2027-01-15T23:30:00.000Z");
  assert.equal(parseEventStart("2027-01-15T23:30:00Z"), "2027-01-15T23:30:00.000Z");
  assert.equal(parseEventStart("2026-12-21T17:30:00-05:00"), "2026-12-21T22:30:00.000Z");
  for (const bad of ["", "tomorrow", "2027-13-01T10:00", "2027-01-15", "2027-01-15T18:30+0500", 7, null, undefined, "3000-01-01T00:00:00Z"]) assert.equal(parseEventStart(bad), null, String(bad));
});

// Every CRM route, with a body that would work for a master login.
const routes = (person, other) => [
  ["GET", "/people"],
  ["GET", "/people?q=sam"],
  ["GET", "/people/options"],
  ["GET", `/people/${person}`],
  ["POST", `/people/${person}/name`, { name: "Changed Name" }],
  ["POST", `/people/${person}/notes`, { body: "A note" }],
  ["POST", `/people/${person}/tags`, { tag: "vip" }],
  ["POST", `/people/${person}/unsubscribe`, {}],
  ["POST", `/people/${person}/merge`, { otherId: other }],
  ["GET", "/events"],
  ["POST", "/events", { title: "Sneaky", startsAt: "2027-01-15T18:30" }],
  ["GET", `/events/${EVENT}`],
  ["POST", `/events/${EVENT}/check-in`, { mode: "closed" }],
  ["GET", "/sync"],
  ["POST", "/sync/people", {}],
  ["GET", "/activity"],
  ["GET", "/submissions"],
];

test("only a master login reaches the CRM: every route refuses the door roles and changes nothing", async () => {
  const { db, master, events, door: tablet } = await crmDb();
  const other = await addLogin(db, "event", PAST_EVENT);
  const [person, another] = [personId(db, "sam@company.com"), personId(db, "casey@example.com")];
  const snapshot = () => JSON.stringify(["people", "person_profiles", "person_notes", "person_tags", "audit_log", "events", "email_contacts", "sync_runs", "person_index"].map((table) => rows(db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
  const before = snapshot();

  for (const [method, path, body] of routes(person, another)) {
    for (const login of [events.id, tablet.id, other.id]) {
      assert.deepEqual(await callAdmin(db, `/admin/crm${path}`, { method, login, body }), [403, { ok: false, error: "forbidden" }], `${method} ${path}`);
    }
    // No login, a login that does not exist, and a role claimed in the request.
    assert.deepEqual(await callAdmin(db, `/admin/crm${path}`, { method, body }), [403, { ok: false, error: "login required" }], `${method} ${path}`);
    assert.deepEqual(await callAdmin(db, `/admin/crm${path}`, { method, login: "nobody00", body }), [403, { ok: false, error: "login required" }], `${method} ${path}`);
    assert.equal((await callAdmin(db, `/admin/crm${path}${path.includes("?") ? "&" : "?"}role=master`, { method, login: tablet.id, body }))[0], 403, `${method} ${path}`);
    // Without the website's shared secret nothing is reachable at all.
    assert.equal((await callAdmin(db, `/admin/crm${path}`, { method, login: master.id, body, token: null }))[0], 401, `${method} ${path}`);
    assert.equal((await callAdmin(db, `/admin/crm${path}`, { method, login: master.id, body, token: "wrong" }))[0], 401, `${method} ${path}`);
  }
  assert.equal(snapshot(), before);
  // Private details never reach a door role: nothing it was sent holds an address.
  assert.equal(JSON.stringify(await callAdmin(db, "/admin/crm/people", { login: events.id })).includes("@"), false);

  // The same routes work for the master login, and a revoked one is cut off at once.
  for (const [method, path, body] of routes(person, another)) assert.equal((await callAdmin(db, `/admin/crm${path}`, { method, login: master.id, body }))[0], 200, `${method} ${path}`);
  db.prepare("UPDATE admin_logins SET revoked_at = ? WHERE id = ?").run("2026-12-21T22:00:00.000Z", master.id);
  for (const [method, path, body] of routes(person, another)) assert.deepEqual(await callAdmin(db, `/admin/crm${path}`, { method, login: master.id, body }), [403, { ok: false, error: "login required" }], `${method} ${path}`);
});

test("the door roles keep the door: what they could do before, they still can, and it looks the same", async () => {
  const { db, guests, events, door: tablet } = await crmDb();
  const [, list] = await callAdmin(db, "/admin/events", { login: events.id });
  assert.deepEqual(list.events.map((e) => Object.keys(e).sort()), [["checkedIn", "expected", "id", "startsAt", "title", "venue"], ["checkedIn", "expected", "id", "startsAt", "title", "venue"]]);
  const [, view] = await callAdmin(db, `/admin/events/${EVENT}`, { login: tablet.id });
  assert.deepEqual(Object.keys(view).sort(), ["counts", "event", "guests", "login", "ok", "version", "walkIns"]);
  for (const g of view.guests) assert.deepEqual(Object.keys(g).sort(), ["checkIn", "id", "name", "partySize", "returning", "sources", "status"]);
  const checkInId = crypto.randomUUID();
  const [, done] = await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: tablet.id, body: { checkInId, registrationId: guests.sam.id } });
  assert.deepEqual([done.created, done.checkInId, done.snapshot.counts.checkedIn], [true, checkInId, 1]);
  assert.equal((await callAdmin(db, `/admin/events/${EVENT}/pulse`, { login: tablet.id }))[1].version, 1);
  assert.equal((await callAdmin(db, `/admin/events/${EVENT}/check-ins/${checkInId}`, { method: "DELETE", login: events.id }))[1].removed, true);
  // Master-only details on the door view stay master-only.
  assert.equal((await callAdmin(db, `/admin/events/${EVENT}/guest?id=${guests.sam.id}`, { login: events.id }))[0], 403);
  // Paths that are neither the door view nor the CRM are still nothing.
  for (const path of ["/admin/crm", "/admin/people", "/admin/sync/health", "/admin/crm/people/x/y/z", "/admin/crm/nothing"]) assert.equal((await callAdmin(db, path, { login: tablet.id }))[0] >= 403, true, path);
  await buildPeople(db);
});

test("sync health for the portal: every source, recent runs, and a run-now that is audited", async () => {
  const { db, master } = await crmDb();
  const [status, health] = await callAdmin(db, "/admin/crm/sync", { login: master.id });
  assert.equal(status, 200);
  assert.deepEqual(health.sources.map((s) => s.source), ["partiful", "eventbrite", "resend_pull", "resend_push", "people"]);
  assert.deepEqual([health.sources[4].status, health.sources[0].status, health.healthy], ["ok", "waiting", false]);
  assert.equal(health.runs.every((r) => r.source === "people" && r.ok), true);
  assert.equal(health.totals.people, 7);
  // Health is about the sync, not the people in it.
  assert.equal(/@|Jordan|Sam Lee/.test(JSON.stringify(health)), false);

  const [ranStatus, ran] = await post(db, master.id, "/sync/people");
  assert.deepEqual([ranStatus, ran.run.source, ran.run.startedBy, ran.run.ok], [200, "people", "manual", true]);
  // A source with no secret set fails its own run and says why, without stopping.
  const [, failed] = await post(db, master.id, "/sync/resend_pull");
  assert.deepEqual([failed.run.ok, failed.run.error], [false, "resend: RESEND_API_KEY is not set"]);
  assert.equal((await callAdmin(db, "/admin/crm/sync", { login: master.id }))[1].sources[2].status, "failing");
  assert.equal((await post(db, master.id, "/sync/everything"))[0], 404);
  assert.equal((await callAdmin(db, "/admin/crm/sync/people", { login: master.id }))[0], 405);
  assert.deepEqual(rows(db, "SELECT actor_label, json_extract(detail, '$.source') AS source, json_extract(detail, '$.ok') AS ok FROM audit_log WHERE action = 'sync.run' ORDER BY at, rowid"), [{ actor_label: "Aki", source: "people", ok: 1 }, { actor_label: "Aki", source: "resend_pull", ok: 0 }]);
});
