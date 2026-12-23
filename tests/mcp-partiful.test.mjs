// The MCP server's Partiful tools (worker/mcp-partiful.ts), each run directly against a
// stand-in for Partiful, so the requests they send can be checked against what
// partiful.com's own pages send. Every event and person here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { PARTIFUL_TOOLS } from "../worker/mcp-partiful.ts";
import { fakePartifulAdmin } from "./fake-partiful-admin.mjs";
import { PARTIFUL } from "./fakes.mjs";
import { EVENT, crmDb, router, rows, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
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

const SOIREE = "a0MvJ1QbAsidvRt5SV4c";
const BRUNCH = "jlekt0k9kPDCdSW2HG6Z";
const DRAFT = "draftEvent0000000001";
const OTHERS = "someoneElses00000001";
const COHOST = "cohostuid000000000000000000002";

const events = () => [
  {
    id: SOIREE,
    title: "AI Holiday Soirée",
    startDate: "2027-01-21T22:30:00.000Z",
    endDate: "2027-01-22T01:30:00.000Z",
    location: "A made-up hotel, 1 Example Square, Philadelphia, PA",
    locationInfo: { type: "freeform", value: "A made-up hotel, 1 Example Square, Philadelphia, PA" },
    description: "Close out the year with us.\nDrinks and demos.",
    isPublic: true,
    maxCapacity: 114,
    enableWaitlist: true,
    guestCount: 126,
    guestStatusCounts: { GOING: 113, MAYBE: 3, WAITLIST: 10, SENT: 11, DECLINED: 6, SENDING: 0 },
    publicShortUrl: "https://go.partiful.com/madeup",
    createdAt: "2026-12-11T22:45:08.851Z",
    publishedAt: "2026-12-11T22:45:08.851Z",
    image: { type: "image", url: "https://images.test.invalid/flyer.jpg", width: 1122, upload: { uploadedAt: "2026-12-11T22:45:08.631Z", size: 242072 }, contentWarningMetadata: { warningAdult: null } },
    displaySettings: { effect: "ghosts", theme: "oxblood", titleFont: null },
    ownerIds: [PARTIFUL.userId, COHOST],
    questions: [
      { id: "q1", text: "What is your email?", type: "email", required: true, internalNote: "not copied" },
      { id: "q2", text: "What are you building?", type: "select", options: ["An app", "An agent"] },
    ],
  },
  { id: DRAFT, title: "Brunch & Building", startDate: "2027-01-09T16:00:00.000Z", status: "DRAFT", timezone: "America/Los_Angeles" },
  { id: BRUNCH, title: "Brunch & Building", startDate: "2026-12-12T16:00:00.000Z", when: "past", guestStatusCounts: { GOING: 24 }, guestCount: 33 },
  { id: "olderEvent0000000001", title: "Vibe Code Philly", startDate: "2026-06-20T22:00:00.000Z", when: "past" },
  { id: OTHERS, title: "A friend's party", startDate: "2027-02-01T00:00:00.000Z", ownerIds: ["anotherhost000000000000000003"], isPublic: true },
];

async function setup(list = events()) {
  const { db } = await crmDb();
  const partiful = fakePartifulAdmin(list);
  const net = router(partiful.handlers);
  globalThis.fetch = net.fetch;
  const env = workerEnv(db, { PARTIFUL_REFRESH_TOKEN: PARTIFUL.refreshToken, PARTIFUL_WEB_API_KEY: PARTIFUL.apiKey });
  const context = { env, db: env.DB, token: { id: "tokenid1", label: "Sam's Codex", access: "manage" }, actor: { kind: "token", id: "tokenid1", label: "Sam's Codex", via: "mcp" } };
  const run = async (name, args = {}, over = {}) => {
    const outcome = await PARTIFUL_TOOLS.find((t) => t.name === name).run(args, { ...context, ...over });
    return outcome.ok ? outcome.result : { error: outcome.message };
  };
  const audits = () => rows(db, "SELECT actor_label, via, action, event_id, detail FROM audit_log WHERE action LIKE 'partiful.%' ORDER BY at, rowid").map((a) => ({ ...a, detail: JSON.parse(a.detail) }));
  return { db, partiful, net, run, audits, state: partiful.state, sent: (fn) => partiful.state.bodies.filter((b) => b.fn === fn).map((b) => b.body) };
}

test("the tools say what they are: Partiful's own names, who may use them, and that the connection is unofficial", () => {
  assert.deepEqual(PARTIFUL_TOOLS.map((t) => [t.name, t.access]), [
    ["partiful_list_events", "read"],
    ["partiful_get_event", "read"],
    ["partiful_create_event", "manage"],
    ["partiful_update_event", "manage"],
    ["partiful_publish_event", "manage"],
  ]);
  for (const tool of PARTIFUL_TOOLS) {
    assert.match(tool.description, /unofficial and may stop working/, tool.name);
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
    assert.equal(tool.annotations.readOnlyHint, tool.access === "read", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.equal(/—|\bship/i.test(tool.description), false, tool.name);
  }
  assert.deepEqual(PARTIFUL_TOOLS.at(-1).inputSchema.required, ["partiful_event_id", "confirm"]);
});

test("with no Partiful sign-in stored, every tool says so and asks nothing of anyone", async () => {
  const { run, net } = await setup();
  for (const over of [{ PARTIFUL_REFRESH_TOKEN: undefined }, { PARTIFUL_WEB_API_KEY: "" }]) {
    const env = workerEnv((await crmDb()).db, { PARTIFUL_REFRESH_TOKEN: PARTIFUL.refreshToken, PARTIFUL_WEB_API_KEY: PARTIFUL.apiKey, ...over });
    for (const [name, args] of [
      ["partiful_list_events", {}],
      ["partiful_get_event", { partiful_event_id: SOIREE }],
      ["partiful_create_event", { title: "Pizza night", starts_at: "2027-01-15T18:30", confirm: true }],
      ["partiful_update_event", { partiful_event_id: SOIREE, title: "New" }],
      ["partiful_publish_event", { partiful_event_id: DRAFT, confirm: true }],
    ]) {
      assert.match((await run(name, args, { env, db: env.DB })).error, /Partiful is not connected/, name);
    }
  }
  assert.equal(net.calls.length, 0);
});

test("partiful_list_events: the events this account hosts, drafts too, soonest first and then the latest past ones", async () => {
  const { db, run, state } = await setup();
  db.prepare("UPDATE events SET partiful_event_id = ? WHERE id = ?").run(SOIREE, EVENT);

  const all = await run("partiful_list_events");
  assert.deepEqual(all.events.map((e) => [e.partiful_event_id, e.when, e.status]), [
    [DRAFT, "upcoming", "draft"],
    [SOIREE, "upcoming", "published"],
    [BRUNCH, "past", "published"],
    ["olderEvent0000000001", "past", "published"],
  ]);
  assert.deepEqual([all.total, all.next_offset, "sign_in_warning" in all], [4, null, false]);
  assert.deepEqual(all.events[1], {
    partiful_event_id: SOIREE,
    event_id: EVENT,
    title: "AI Holiday Soirée",
    status: "published",
    when: "upcoming",
    starts_at: "2027-01-21T22:30:00.000Z",
    ends_at: "2027-01-22T01:30:00.000Z",
    timezone: "America/New_York",
    location: "A made-up hotel, 1 Example Square, Philadelphia, PA",
    going: 113,
    guests: 126,
    is_public: true,
    url: `https://partiful.com/e/${SOIREE}`,
  });
  assert.deepEqual([all.events[0].event_id, all.events[0].ends_at, all.events[0].going], [null, null, 0]);
  assert.deepEqual(state.calls, ["token", "getMyUpcomingEventsForHomePage", "getMyPastEventsForHomePage"]);

  // One list is one call, and a page carries on where the last one stopped.
  state.calls.length = 0;
  assert.deepEqual((await run("partiful_list_events", { when: "past", limit: 1 })).events.map((e) => e.partiful_event_id), [BRUNCH]);
  assert.deepEqual(state.calls, ["token", "getMyPastEventsForHomePage"]);
  const second = await run("partiful_list_events", { limit: 2, offset: 2 });
  assert.deepEqual([second.events.map((e) => e.partiful_event_id), second.next_offset], [[BRUNCH, "olderEvent0000000001"], null]);
  assert.equal((await run("partiful_list_events", { limit: 3 })).next_offset, 3);
  assert.deepEqual((await run("partiful_list_events", { when: "upcoming" })).total, 2);
  assert.match((await run("partiful_list_events", { when: "soon" })).error, /all, upcoming or past/);
});

test("when Partiful refuses or changes, the tool says what failed in a few safe words", async () => {
  const { run, state } = await setup();
  state.fail.token = 400;
  assert.match((await run("partiful_list_events")).error, /partiful sign-in was refused \(HTTP 400 TOKEN_EXPIRED\)/);
  state.fail.token = undefined;
  state.refuse.getMyUpcomingEventsForHomePage = 500;
  assert.equal((await run("partiful_list_events")).error, "partiful getMyUpcomingEventsForHomePage: HTTP 500 INTERNAL");
  // A refusal that arrives as a 200 keeps its code and drops its sentence.
  state.refuse.getMyUpcomingEventsForHomePage = 200;
  assert.equal((await run("partiful_list_events")).error, "partiful getMyUpcomingEventsForHomePage: refused FAILED_PRECONDITION");

  // A new sign-in token from Google is passed on as a warning, as the sync does.
  state.refuse = {};
  state.issue = "refresh-token-two";
  assert.match((await run("partiful_list_events")).sign_in_warning, /new Partiful sign-in token/);
});

test("partiful_get_event: the host's view, with the newest questions and counts of people", async () => {
  const { run, state } = await setup();
  const got = await run("partiful_get_event", { partiful_event_id: `https://partiful.com/e/${SOIREE}?utm=x` });
  assert.deepEqual(got, {
    partiful_event_id: SOIREE,
    event_id: null,
    title: "AI Holiday Soirée",
    status: "published",
    starts_at: "2027-01-21T22:30:00.000Z",
    ends_at: "2027-01-22T01:30:00.000Z",
    timezone: "America/New_York",
    location: "A made-up hotel, 1 Example Square, Philadelphia, PA",
    description: "Close out the year with us.\nDrinks and demos.",
    is_public: true,
    visibility: "public",
    capacity: 114,
    rsvps_on: true,
    waitlist_on: true,
    guests: { going: 113, maybe: 3, waitlist: 10, invited: 11, declined: 6 },
    questions: [
      { question: "What is your email?", type: "email", required: true },
      { question: "What are you building?", type: "select", required: false, options: ["An app", "An agent"] },
    ],
    created_at: "2026-12-11T22:45:08.851Z",
    published_at: "2026-12-11T22:45:08.851Z",
    short_url: "https://go.partiful.com/madeup",
    url: `https://partiful.com/e/${SOIREE}`,
    host_view: true,
  });
  assert.deepEqual(state.calls, ["token", "getEventsByIds", `event:${SOIREE}`]);
  assert.deepEqual(state.bodies.at(-1).body, { data: { params: { eventIds: [SOIREE] }, userId: PARTIFUL.userId } });

  // Someone else's event: only what anyone can see.
  const theirs = await run("partiful_get_event", { partiful_event_id: OTHERS });
  assert.deepEqual([theirs.title, theirs.host_view, theirs.description, theirs.questions, theirs.capacity], ["A friend's party", false, null, [], null]);

  assert.match((await run("partiful_get_event", { partiful_event_id: "neverMadeEvent000001" })).error, /no event with that id/);
  for (const id of ["", "short", "https://partiful.com/u/someone", 7, "has spaces in it!!"]) assert.match((await run("partiful_get_event", { partiful_event_id: id })).error, /Partiful id or its partiful\.com/);
});

test("partiful_create_event: asks for a yes, then makes the event, which Partiful puts live at once", async () => {
  const { run, state, sent, audits, partiful } = await setup();
  const made = await run("partiful_create_event", { confirm: true, title: "  Pizza night ", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15 21:00", location: "1 Example St, Philadelphia, PA", description: "Bring a laptop.\n\n" });
  const id = made.partiful_event_id;
  assert.deepEqual(made, {
    created: true,
    partiful_event_id: id,
    title: "Pizza night",
    status: "published",
    starts_at: "2027-01-15T23:30:00.000Z",
    ends_at: "2027-01-16T02:00:00.000Z",
    timezone: "America/New_York",
    url: `https://partiful.com/e/${id}`,
    location: "1 Example St, Philadelphia, PA",
    next: made.next,
  });
  assert.match(made.next, /live at its link now.*Nobody has been invited.*run_sync source partiful/s);
  assert.deepEqual(sent("createEvent"), [
    {
      data: {
        userId: PARTIFUL.userId,
        params: {
          cohostIds: [],
          event: {
            showHostList: true,
            showGuestCount: true,
            showGuestList: true,
            showActivityTimestamps: true,
            displayInviteButton: true,
            visibility: "public",
            allowGuestPhotoUpload: true,
            enableGuestReminders: true,
            rsvpsEnabled: true,
            allowGuestsToInviteMutuals: true,
            isPublic: false,
            timezone: "America/New_York",
            title: "Pizza night",
            startDate: "2027-01-15T23:30:00.000Z",
            endDate: "2027-01-16T02:00:00.000Z",
            description: "Bring a laptop.",
          },
        },
      },
    },
  ]);
  assert.deepEqual(sent("setEventLocation"), [{ data: { userId: PARTIFUL.userId, params: { eventId: id, locationInfo: { type: "freeform", value: "1 Example St, Philadelphia, PA" } } } }]);
  assert.deepEqual(state.calls, ["token", "createEvent", "setEventLocation", `event:${id}`]);
  assert.deepEqual([partiful.event(id).status, state.published], ["PUBLISHED", []]);
  assert.deepEqual(audits(), [{ actor_label: "Sam's Codex", via: "mcp", action: "partiful.create", event_id: null, detail: { partiful_event_id: id, title: "Pizza night", copied_from: null } }]);

  // A full ISO time is taken as it is, and no end means none is sent.
  const plain = await run("partiful_create_event", { confirm: true, title: "Late one", starts_at: "2027-03-01T23:00:00-05:00", timezone: "America/Chicago", public: true });
  assert.deepEqual([plain.starts_at, plain.ends_at, plain.timezone, "location" in plain], ["2027-03-02T04:00:00.000Z", null, "America/Chicago", false]);
  assert.deepEqual([sent("createEvent")[1].data.params.event.isPublic, "endDate" in sent("createEvent")[1].data.params.event], [true, false]);
});

test("partiful_create_event with copy_from: the earlier event's look, settings and newest questions, with what is given winning", async () => {
  const { run, state, sent, audits } = await setup();
  const made = await run("partiful_create_event", { confirm: true, title: "AI Spring Soirée", starts_at: "2027-04-10T17:30", copy_from: `partiful.com/e/${SOIREE}` });
  const event = sent("createEvent")[0].data.params.event;
  assert.deepEqual([made.copied_from, made.questions_copied, made.cohost_requests_sent, made.status], [SOIREE, 2, 0, "published"]);
  assert.deepEqual(
    { title: event.title, startDate: event.startDate, description: event.description, isPublic: event.isPublic, displaySettings: event.displaySettings, image: event.image, questionnaireEnabled: event.questionnaireEnabled },
    {
      title: "AI Spring Soirée",
      startDate: "2027-04-10T21:30:00.000Z",
      description: "Close out the year with us.\nDrinks and demos.",
      isPublic: true,
      displaySettings: { effect: "ghosts", theme: "oxblood", titleFont: null },
      image: { type: "image", url: "https://images.test.invalid/flyer.jpg", width: 1122, upload: { uploadedAt: "2026-12-11T22:45:08.631Z", size: 242072 }, contentWarningMetadata: { warningAdult: null } },
      questionnaireEnabled: true,
    },
  );
  // Only the newest questions, and only the parts of a question Partiful stores.
  assert.deepEqual(event.questionnaireVersions, [{ createdAt: "2026-12-21T22:45:00.000Z", questions: [{ id: "q1", text: "What is your email?", type: "email", required: true }, { id: "q2", text: "What are you building?", type: "select", options: ["An app", "An agent"] }] }]);
  // Never the copied event's own facts.
  for (const key of ["id", "status", "endDate", "ownerIds", "owners", "maxCapacity", "guestStatusCounts", "location", "locationInfo", "publishedAt", "publicShortUrl"]) assert.equal(key in event, false, key);
  assert.deepEqual([sent("createEvent")[0].data.params.cohostIds, state.calls], [[], ["token", `event:${SOIREE}`, "createEvent", `event:${made.partiful_event_id}`]]);
  assert.deepEqual(audits()[0].detail, { partiful_event_id: made.partiful_event_id, title: "AI Spring Soirée", copied_from: SOIREE });

  // A clock time is read in the copied event's timezone, and co-hosts are asked only
  // when that is wanted.
  state.createReturns = "object";
  const west = await run("partiful_create_event", { confirm: true, title: "West coast brunch", starts_at: "2027-02-06T09:00", description: "Our own words", public: false, copy_from: DRAFT });
  assert.deepEqual([west.starts_at, west.timezone, west.questions_copied], ["2027-02-06T17:00:00.000Z", "America/Los_Angeles", 0]);
  assert.deepEqual([sent("createEvent")[1].data.params.event.description, "questionnaireVersions" in sent("createEvent")[1].data.params.event], ["Our own words", false]);
  const asked = await run("partiful_create_event", { confirm: true, title: "With friends", starts_at: "2027-05-01T18:00", copy_from: SOIREE, invite_cohosts: true });
  assert.deepEqual([asked.cohost_requests_sent, sent("createEvent")[2].data.params.cohostIds], [1, ["cohostuid000000000000000000002"]]);
});

test("partiful_create_event: a bad request never reaches Partiful, and trouble after the event exists is reported, not hidden", async () => {
  const { run, state, net, audits } = await setup();
  // The page goes live the moment it is made, so nothing is made without a yes.
  for (const confirm of [undefined, false, "true"]) assert.match((await run("partiful_create_event", { title: "Pizza night", starts_at: "2027-01-15T18:30", confirm })).error, /live at once\. Pass confirm: true/);
  for (const [args, message] of [
    [{ starts_at: "2027-01-15T18:30" }, /needs a title and starts_at/],
    [{ title: "Pizza night" }, /needs a title and starts_at/],
    [{ title: " ", starts_at: "2027-01-15T18:30" }, /title must be 1 to 200/],
    [{ title: "x".repeat(201), starts_at: "2027-01-15T18:30" }, /title must be 1 to 200/],
    [{ title: "Pizza night", starts_at: "next Friday" }, /starts_at must be a date and time/],
    [{ title: "Pizza night", starts_at: "2027-02-30T18:30" }, /starts_at must be a date and time/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15T18:30" }, /ends_at must be after starts_at/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", timezone: "Mars/Olympus" }, /IANA name/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", description: "x".repeat(10_001) }, /description must be 1 to 10,000/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", public: "yes" }, /public must be true or false/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", location: "x".repeat(301) }, /location must be 1 to 300/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30", copy_from: "not an id" }, /copy_from must be/],
  ]) {
    assert.match((await run("partiful_create_event", { confirm: true, ...args })).error, message, JSON.stringify(args).slice(0, 80));
  }
  assert.equal(net.calls.length, 0);

  // An event this account does not host cannot be copied, and nothing is made.
  assert.match((await run("partiful_create_event", { confirm: true, title: "Copycat", starts_at: "2027-01-15T18:30", copy_from: OTHERS })).error, /does not host that Partiful event/);
  assert.deepEqual([state.made.length, audits().length], [0, 0]);

  // The location is refused after the event is made: the event is still reported.
  state.refuse.setEventLocation = 500;
  const made = await run("partiful_create_event", { confirm: true, title: "Pizza night", starts_at: "2027-01-15T18:30", location: "Somewhere" });
  assert.deepEqual([made.created, "location" in made, state.made.length, audits().length], [true, false, 1, 1]);
  assert.match(made.location_error, /made, but Partiful did not take the location/);

  // A reply with no id: say plainly that it is not known what happened.
  state.createReturns = "nothing";
  assert.match((await run("partiful_create_event", { confirm: true, title: "Mystery", starts_at: "2027-01-15T18:30" })).error, /not known whether the event was made.*partiful_list_events/);
  assert.equal(audits().length, 1);
});

test("partiful_update_event: only what differs is sent, named in a mask and signed by who changed it", async () => {
  const { run, state, sent, audits, partiful } = await setup();
  const done = await run("partiful_update_event", { partiful_event_id: SOIREE, title: "AI Holiday Soirée", starts_at: "2027-01-21T18:00", description: "New words.", public: true, location: "A different made-up place" });
  assert.deepEqual(done.changes, [
    { field: "starts_at", from: "2027-01-21T22:30:00.000Z", to: "2027-01-21T23:00:00.000Z" },
    { field: "description", from: "Close out the year with us.\nDrinks and demos.", to: "New words." },
    { field: "location", from: "A made-up hotel, 1 Example Square, Philadelphia, PA", to: "A different made-up place" },
  ]);
  assert.deepEqual([done.changed, done.status, done.title, done.url], [true, "published", "AI Holiday Soirée", `https://partiful.com/e/${SOIREE}`]);
  assert.deepEqual(state.patches, [
    {
      id: SOIREE,
      fields: {
        startDate: { timestampValue: "2027-01-21T23:00:00.000Z" },
        description: { stringValue: "New words." },
        updatedBy: { referenceValue: `projects/getpartiful/databases/(default)/documents/users/${PARTIFUL.userId}` },
      },
    },
  ]);
  assert.deepEqual(sent("setEventLocation"), [{ data: { userId: PARTIFUL.userId, params: { eventId: SOIREE, locationInfo: { type: "freeform", value: "A different made-up place" } } } }]);
  assert.deepEqual(state.calls, ["token", `event:${SOIREE}`, `patch:${SOIREE}`, "setEventLocation"]);
  assert.deepEqual(audits(), [{ actor_label: "Sam's Codex", via: "mcp", action: "partiful.update", event_id: null, detail: { partiful_event_id: SOIREE, title: "AI Holiday Soirée", fields: ["starts_at", "description", "location"] } }]);

  // The same again changes nothing, writes nothing and records nothing.
  state.calls.length = 0;
  const again = await run("partiful_update_event", { partiful_event_id: SOIREE, starts_at: "2027-01-21T23:00:00Z", description: "New words.", location: "A different made-up place" });
  assert.deepEqual([again.changed, again.changes, state.calls, audits().length], [false, [], ["token", `event:${SOIREE}`], 1]);

  // Taking the end time off, renaming, a new timezone and going private. A location
  // alone needs no document change at all.
  const more = await run("partiful_update_event", { partiful_event_id: SOIREE, ends_at: "none", title: "AI Winter Soirée", timezone: "America/Chicago", public: false });
  assert.deepEqual(more.changes.map((c) => [c.field, c.to]), [["title", "AI Winter Soirée"], ["ends_at", null], ["timezone", "America/Chicago"], ["public", false]]);
  assert.deepEqual(state.patches[1].fields, { title: { stringValue: "AI Winter Soirée" }, endDate: { nullValue: null }, timezone: { stringValue: "America/Chicago" }, isPublic: { booleanValue: false }, updatedBy: state.patches[0].fields.updatedBy });
  assert.deepEqual([partiful.event(SOIREE).endDate, partiful.event(SOIREE).title], [null, "AI Winter Soirée"]);
  state.calls.length = 0;
  await run("partiful_update_event", { partiful_event_id: BRUNCH, location: "The usual place" });
  assert.deepEqual(state.calls, ["token", `event:${BRUNCH}`, "setEventLocation"]);

  // A clock time is read in the event's own timezone unless another is named.
  const west = await run("partiful_update_event", { partiful_event_id: DRAFT, starts_at: "2027-01-09T09:00", ends_at: "2027-01-09T12:00" });
  assert.deepEqual(west.changes.map((c) => c.to), ["2027-01-09T17:00:00.000Z", "2027-01-09T20:00:00.000Z"]);
});

test("partiful_update_event: what it will not do", async () => {
  const { run, state, audits } = await setup();
  assert.match((await run("partiful_update_event", { partiful_event_id: SOIREE })).error, /at least one thing to change/);
  assert.match((await run("partiful_update_event", { title: "No id" })).error, /Partiful id or its partiful\.com/);
  assert.deepEqual(state.calls, []);
  assert.match((await run("partiful_update_event", { partiful_event_id: OTHERS, title: "Mine now" })).error, /does not host that Partiful event/);
  assert.match((await run("partiful_update_event", { partiful_event_id: "neverMadeEvent000001", title: "Ghost" })).error, /no event with that id/);
  // An end before the start, against the event's own times as well as the ones given.
  assert.match((await run("partiful_update_event", { partiful_event_id: SOIREE, ends_at: "2027-01-21T17:00" })).error, /must end after it starts/);
  assert.match((await run("partiful_update_event", { partiful_event_id: SOIREE, starts_at: "2027-01-22T02:00:00Z" })).error, /must end after it starts/);
  assert.match((await run("partiful_update_event", { partiful_event_id: SOIREE, ends_at: "whenever" })).error, /or "none" for no end time/);
  // Partiful refusing the change is an answer, and nothing is recorded as done.
  state.refuse.patch = 503;
  assert.equal((await run("partiful_update_event", { partiful_event_id: SOIREE, title: "Renamed" })).error, "partiful event update: HTTP 503 INTERNAL");
  assert.deepEqual([state.patches.length, audits().length], [0, 0]);
});

test("partiful_publish_event: only when told to, once, and it says what it did", async () => {
  const { run, state, sent, audits, partiful } = await setup();
  for (const confirm of [undefined, false, "true"]) assert.match((await run("partiful_publish_event", { partiful_event_id: DRAFT, confirm })).error, /Pass confirm: true/);
  assert.deepEqual(state.calls, []);

  const done = await run("partiful_publish_event", { partiful_event_id: DRAFT, confirm: true });
  assert.deepEqual({ ...done, next: undefined }, { published: true, already_published: false, partiful_event_id: DRAFT, title: "Brunch & Building", was: "draft", url: `https://partiful.com/e/${DRAFT}`, next: undefined });
  assert.match(done.next, /run_sync source partiful/);
  assert.deepEqual(sent("publishEvent"), [{ data: { userId: PARTIFUL.userId, params: { eventId: DRAFT } } }]);
  assert.deepEqual([partiful.event(DRAFT).status, state.calls], ["PUBLISHED", ["token", `event:${DRAFT}`, "publishEvent"]]);
  assert.deepEqual(audits(), [{ actor_label: "Sam's Codex", via: "mcp", action: "partiful.publish", event_id: null, detail: { partiful_event_id: DRAFT, title: "Brunch & Building" } }]);

  // Already live: nothing is asked of Partiful again.
  const again = await run("partiful_publish_event", { partiful_event_id: DRAFT, confirm: true });
  assert.deepEqual([again.already_published, state.published, audits().length], [true, [DRAFT], 1]);

  assert.match((await run("partiful_publish_event", { partiful_event_id: OTHERS, confirm: true })).error, /does not host that Partiful event/);
  // An event made here is live already, so publishing it asks nothing more of Partiful.
  const fresh = await run("partiful_create_event", { confirm: true, title: "Pizza night", starts_at: "2027-01-15T18:30" });
  assert.equal((await run("partiful_publish_event", { partiful_event_id: fresh.partiful_event_id, confirm: true })).already_published, true);
  // A draft saved on partiful.com that Partiful will not publish: the refusal is passed on.
  partiful.event(fresh.partiful_event_id).status = "DRAFT";
  state.refuse.publishEvent = 200;
  assert.equal((await run("partiful_publish_event", { partiful_event_id: fresh.partiful_event_id, confirm: true })).error, "partiful publishEvent: refused FAILED_PRECONDITION");
  assert.deepEqual([partiful.event(fresh.partiful_event_id).status, audits().filter((a) => a.action === "partiful.publish").length], ["DRAFT", 1]);
});
