// The MCP tools for Eventbrite (worker/mcp-eventbrite.ts), each run the way the server
// runs it, against a stand-in Eventbrite (tests/fake-eventbrite-admin.mjs) and a
// SQLite-backed D1 binding. No real service is called. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { EVENTBRITE_TOOLS } from "../worker/mcp-eventbrite.ts";
import { EVENTBRITE_TOKEN, ORGANIZATION, fakeEventbriteAdmin } from "./fake-eventbrite-admin.mjs";
import { addToken, crmDb, router, rows, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-22T15:00:00.000Z");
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

// The most one tool result may hold (MAX_RESULT in worker/mcp.ts).
const MAX_RESULT = 24_000;
const SOIREE = "2006600709739";
const DRAFT = "2006600700001";
// Eventbrite's ids for venues and tickets are long numbers too.
const VENUE = "900100001";
const TICKET = "800100001";

async function setUp(options = {}, { token = EVENTBRITE_TOKEN } = {}) {
  const { db } = await crmDb();
  const made = await addToken(db, "manage", "Sam's Codex");
  const eventbrite = fakeEventbriteAdmin(
    [
      { id: SOIREE, name: "AI Holiday Soirée", status: "completed", start: "2026-12-21T22:30:00Z", end: "2026-12-22T01:30:00Z", summary: "An evening at the Ritz.", venue_id: VENUE, orders: 9, tickets: [{ id: TICKET, name: "General admission", free: true, capacity: 40, sold: 9 }] },
      { id: DRAFT, name: "Brunch &amp; Building", status: "draft", start: "2027-01-09T16:00:00Z", end: "2027-01-09T19:00:00Z" },
    ],
    options,
  );
  eventbrite.addVenue({ id: VENUE, name: "The Ritz-Carlton Residences", address: { address_1: "1414 S Penn Square", city: "Philadelphia", region: "PA", postal_code: "19102", country: "US" } });
  const net = router(eventbrite.handlers);
  globalThis.fetch = net.fetch;
  const env = workerEnv(db, token ? { EVENTBRITE_TOKEN: token } : {});
  const context = { env, db: env.DB, token: { id: made.id, label: made.label, access: "manage" }, actor: { kind: "token", id: made.id, label: made.label, via: "mcp" } };
  // Runs one tool and returns what the server would send: the result, or { error }.
  const run = async (name, args = {}) => {
    const tool = EVENTBRITE_TOOLS.find((t) => t.name === name);
    assert.ok(tool, `no tool called ${name}`);
    const outcome = await tool.run(args, context);
    const sent = outcome.ok ? outcome.result : { error: outcome.message };
    assert.ok(JSON.stringify(sent).length <= MAX_RESULT, `${name}: ${JSON.stringify(sent).length} characters`);
    return sent;
  };
  const audits = () => rows(db, "SELECT actor_label, via, action, person_id, event_id, detail FROM audit_log ORDER BY at, rowid").map((a) => ({ ...a, detail: JSON.parse(a.detail) }));
  const sent = (method) => eventbrite.state.calls.filter((c) => c.method === method);
  return { db, eventbrite, net, run, audits, sent, context };
}

test("the tools describe themselves the way the server expects", () => {
  const names = EVENTBRITE_TOOLS.map((t) => t.name);
  assert.deepEqual(names, [
    "eventbrite_list_events",
    "eventbrite_get_event",
    "eventbrite_create_event",
    "eventbrite_update_event",
    "eventbrite_list_venues",
    "eventbrite_set_ticket",
    "eventbrite_set_description",
    "eventbrite_publish_event",
    "eventbrite_unpublish_event",
    "eventbrite_cancel_event",
    "eventbrite_delete_event",
    "eventbrite_copy_event",
    "eventbrite_list_discounts",
    "eventbrite_create_discount",
  ]);
  assert.equal(new Set(names).size, names.length);
  for (const tool of EVENTBRITE_TOOLS) {
    assert.match(tool.name, /^eventbrite_[a-z_]+$/);
    assert.ok(tool.title && tool.description.length > 40 && tool.description.length < 700, tool.name);
    assert.equal(/—|\bship/i.test(tool.title + tool.description + JSON.stringify(tool.inputSchema)), false, tool.name);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    // Every one of them reaches Eventbrite.
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
    const reads = /_(list|get)_/.test(tool.name);
    assert.equal(tool.access, reads ? "read" : "manage", tool.name);
    assert.equal(tool.annotations.readOnlyHint, reads, tool.name);
  }
  // What goes public or cannot be put back asks for a yes first.
  for (const name of ["eventbrite_publish_event", "eventbrite_unpublish_event", "eventbrite_cancel_event", "eventbrite_delete_event"]) {
    const tool = EVENTBRITE_TOOLS.find((t) => t.name === name);
    assert.deepEqual(tool.inputSchema.required, ["eventbrite_event_id", "confirm"]);
    assert.equal(tool.inputSchema.properties.confirm.const, true);
    assert.equal(tool.annotations.destructiveHint, name !== "eventbrite_publish_event");
  }
});

test("with no Eventbrite token every tool says so and calls nothing", async () => {
  const { run, eventbrite, audits } = await setUp({}, { token: null });
  for (const tool of EVENTBRITE_TOOLS) {
    const answer = await run(tool.name, { eventbrite_event_id: SOIREE, confirm: true, title: "x", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15T21:00", code: "EARLY", percent_off: 10, description: "Hello" });
    assert.match(answer.error, /EVENTBRITE_TOKEN secret is not set/, tool.name);
  }
  assert.equal(eventbrite.state.calls.length, 0);
  assert.deepEqual(audits(), []);
});

test("events are listed as Eventbrite has them, drafts included, a page at a time", async () => {
  const { run, eventbrite } = await setUp();
  const all = await run("eventbrite_list_events");
  assert.deepEqual(all, {
    events: [
      { eventbrite_event_id: DRAFT, name: "Brunch & Building", status: "draft", starts_at: "2027-01-09T16:00:00.000Z", ends_at: "2027-01-09T19:00:00.000Z", timezone: "America/New_York", url: `https://www.eventbrite.com/e/${DRAFT}`, capacity: null, is_free: true, listed: true, online: false },
      { eventbrite_event_id: SOIREE, name: "AI Holiday Soirée", status: "completed", starts_at: "2026-12-21T22:30:00.000Z", ends_at: "2026-12-22T01:30:00.000Z", timezone: "America/New_York", url: `https://www.eventbrite.com/e/${SOIREE}`, capacity: null, is_free: true, listed: true, online: false },
    ],
    next_continuation: null,
  });
  assert.equal(eventbrite.state.calls[0].path, `/organizations/${ORGANIZATION}/events/`);
  assert.deepEqual((await run("eventbrite_list_events", { status: "draft" })).events.map((e) => e.eventbrite_event_id), [DRAFT]);
  assert.deepEqual((await run("eventbrite_list_events", { when: "past" })).events.map((e) => e.eventbrite_event_id), [SOIREE]);
  assert.match((await run("eventbrite_list_events", { status: "everything" })).error, /status must be one of/);
  assert.match((await run("eventbrite_list_events", { when: "soon" })).error, /when must be one of/);

  const first = await run("eventbrite_list_events", { limit: 1 });
  assert.deepEqual([first.events.length, first.next_continuation], [1, "1"]);
  const second = await run("eventbrite_list_events", { limit: 1, continuation: first.next_continuation });
  assert.deepEqual([second.events[0].eventbrite_event_id, second.next_continuation], [SOIREE, null]);

  // A full page of long titles still fits in one answer.
  for (let i = 0; i < 60; i++) eventbrite.addEvent({ name: `Vibe Code Philly ${i} ${"long title ".repeat(30)}`, start: `2027-03-${String((i % 28) + 1).padStart(2, "0")}T23:00:00Z`, end: `2027-04-01T00:00:00Z` });
  const full = await run("eventbrite_list_events", { limit: 50 });
  assert.equal(full.events.length, 50);
  assert.ok(full.events.every((e) => e.name.length <= 200));
});

test("one event comes with its venue, its tickets and nothing else", async () => {
  const { run, eventbrite } = await setUp();
  const found = await run("eventbrite_get_event", { eventbrite_event_id: SOIREE });
  assert.deepEqual(found.event.venue, { venue_id: VENUE, name: "The Ritz-Carlton Residences", address: "1414 S Penn Square, Philadelphia, PA, 19102", capacity: null });
  assert.deepEqual([found.event.summary, found.event.status, found.event.manage_url], ["An evening at the Ritz.", "completed", `https://www.eventbrite.com/myevent?eid=${SOIREE}`]);
  assert.deepEqual(found.tickets, [{ ticket_id: TICKET, name: "General admission", free: true, donation: false, price: null, capacity: 40, sold: 9, on_sale_status: "AVAILABLE", hidden: false, sales_start: null, sales_end: null, min_per_order: 1, max_per_order: 10 }]);
  // Eventbrite's own ids for the organizer and the like are not passed on.
  assert.equal(/organizer_id|resource_uri|logo_id/.test(JSON.stringify(found)), false);
  assert.equal(eventbrite.state.calls.length, 2);

  assert.equal((await run("eventbrite_get_event", { eventbrite_event_id: "1234567890" })).error, "Eventbrite has nothing with that id.");
  for (const id of [undefined, "", "abc", "12", "2006600709739; DROP", 2006600709739]) assert.match((await run("eventbrite_get_event", { eventbrite_event_id: id })).error, /digits only/);
});

test("a new event is a draft, with its venue and a free ticket made in the same call", async () => {
  // `lag`: this Eventbrite cannot see the new event unless the waypoint token is sent back.
  const { run, eventbrite, audits, sent } = await setUp({ lag: true });
  const made = await run("eventbrite_create_event", {
    title: "Pizza <Night> & Demos",
    starts_at: "2027-01-15T18:30",
    ends_at: "2027-01-15T21:00",
    summary: "Bring a laptop.",
    capacity: 60,
    venue: { name: "Pentridge Manor", address_1: "1034 S 53rd St", city: "Philadelphia", region: "PA", postal_code: "19143" },
    free_ticket: { quantity: 60 },
  });
  assert.equal(made.error, undefined);
  const id = made.event.eventbrite_event_id;
  // 6:30 PM in Philadelphia in January is 23:30 UTC.
  assert.deepEqual([made.created, made.event.name, made.event.status, made.event.starts_at, made.event.ends_at, made.event.timezone, made.event.capacity], [true, "Pizza <Night> & Demos", "draft", "2027-01-15T23:30:00.000Z", "2027-01-16T02:00:00.000Z", "America/New_York", 60]);
  assert.equal(made.venue_created.name, "Pentridge Manor");
  assert.deepEqual([made.ticket.name, made.ticket.free, made.ticket.capacity, made.ticket.price], ["General admission", true, 60, null]);
  assert.match(made.note, /draft/);
  assert.match(made.note, /run_sync source eventbrite/);

  const posts = sent("POST");
  assert.deepEqual(posts.map((c) => c.path), [`/organizations/${ORGANIZATION}/venues/`, `/organizations/${ORGANIZATION}/events/`, `/events/${id}/ticket_classes/`]);
  assert.deepEqual(posts[0].body, { venue: { name: "Pentridge Manor", address: { address_1: "1034 S 53rd St", city: "Philadelphia", region: "PA", postal_code: "19143", country: "US" } } });
  assert.deepEqual(posts[1].body, { event: { currency: "USD", listed: true, name: { html: "Pizza &lt;Night&gt; &amp; Demos" }, start: { timezone: "America/New_York", utc: "2027-01-15T23:30:00Z" }, end: { timezone: "America/New_York", utc: "2027-01-16T02:00:00Z" }, summary: "Bring a laptop.", capacity: 60, venue_id: made.venue_created.venue_id } });
  assert.deepEqual(posts[2].body, { ticket_class: { name: "General admission", free: true, capacity: 60 } });
  // Each call carried the token the one before it handed back.
  assert.deepEqual(posts.map((c) => c.waypoint), [null, "waypoint-1", "waypoint-2"]);
  // Nothing was published.
  assert.equal(eventbrite.state.events.get(id).status, "draft");
  assert.equal(eventbrite.state.calls.some((c) => c.path.endsWith("/publish/")), false);

  assert.deepEqual(audits(), [{ actor_label: "Sam's Codex", via: "mcp", action: "eventbrite.create", person_id: null, event_id: null, detail: { eventbriteEventId: id, title: "Pizza <Night> & Demos", startsAt: "2027-01-15T23:30:00.000Z", venueId: made.venue_created.venue_id, ticket: true } }]);
});

test("an event can be online, at a saved venue, or in another timezone", async () => {
  const { run, sent } = await setUp();
  const online = await run("eventbrite_create_event", { title: "Office hours", starts_at: "2027-02-01T17:00:00Z", ends_at: "2027-02-01T18:00:00-05:00", online: true, listed: false });
  assert.deepEqual([online.event.online, online.event.listed, online.event.starts_at, online.event.ends_at, online.ticket, online.venue_created], [true, false, "2027-02-01T17:00:00.000Z", "2027-02-01T23:00:00.000Z", null, null]);

  const saved = await run("eventbrite_create_event", { title: "Back at the Ritz", starts_at: "2027-03-01 18:00", ends_at: "2027-03-01 20:00", venue_id: VENUE });
  assert.equal(sent("POST").at(-1).body.event.venue_id, VENUE);
  assert.equal(saved.event.starts_at, "2027-03-01T23:00:00.000Z");

  // A time on the wall is read in the event's timezone: 6 PM in Chicago is midnight UTC.
  const chicago = await run("eventbrite_create_event", { title: "Chicago meetup", starts_at: "2027-01-15T18:00", ends_at: "2027-01-15T20:00", timezone: "America/Chicago", online: true });
  assert.deepEqual([chicago.event.starts_at, chicago.event.timezone], ["2027-01-16T00:00:00.000Z", "America/Chicago"]);
});

test("a new event that cannot be right is refused before anything is made", async () => {
  const { run, eventbrite, audits } = await setUp();
  const base = { title: "Pizza night", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15T21:00" };
  const cases = [
    [{ ...base, title: "" }, /needs title|title must be/],
    [{ ...base, title: "x".repeat(201) }, /title must be/],
    [{ title: "Pizza night", starts_at: "2027-01-15T18:30" }, /needs ends_at/],
    [{ ...base, starts_at: "next friday" }, /starts_at could not be read/],
    [{ ...base, ends_at: "2027-02-30T18:00" }, /ends_at could not be read/],
    [{ ...base, ends_at: "2027-01-15T18:30" }, /end must be after the start/],
    [{ ...base, timezone: "Mars/Olympus" }, /timezone/],
    [{ ...base, summary: "x".repeat(141) }, /summary must be 1 to 140/],
    [{ ...base, capacity: 0 }, /capacity/],
    [{ ...base, capacity: 12.5 }, /capacity/],
    [{ ...base, listed: "yes" }, /listed must be/],
    [{ ...base, online: true, venue_id: VENUE }, /one of online, venue_id or venue/],
    [{ ...base, venue_id: VENUE, venue: { name: "Somewhere" } }, /one of online, venue_id or venue/],
    [{ ...base, venue_id: "the ritz" }, /venue_id is a venue's id/],
    [{ ...base, venue: { address_1: "1 Main St" } }, /venue needs a name/],
    [{ ...base, venue: { name: "Somewhere", country: "United States" } }, /country is two letters/],
    [{ ...base, free_ticket: { quantity: 0 } }, /free_ticket needs a quantity/],
    [{ ...base, free_ticket: { name: "General" } }, /free_ticket needs a quantity/],
  ];
  for (const [args, message] of cases) assert.match((await run("eventbrite_create_event", args)).error, message, JSON.stringify(args));
  assert.equal(eventbrite.state.calls.length, 0);
  assert.equal(eventbrite.state.events.size, 2);
  assert.deepEqual(audits(), []);

  // What only Eventbrite can know comes back as a sentence.
  assert.equal((await run("eventbrite_create_event", { ...base, venue_id: "999999999" })).error, "Eventbrite has no venue with that id.");
  assert.equal(eventbrite.state.events.size, 2);
});

test("when the ticket fails the draft is still reported, so it is not made twice", async () => {
  const { run, eventbrite, audits } = await setUp();
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => (String(input).includes("/ticket_classes/") ? new Response(JSON.stringify({ error: "INTERNAL_ERROR", status_code: 500 }), { status: 500 }) : real(input, init));
  const made = await run("eventbrite_create_event", { title: "Pizza night", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15T21:00", online: true, free_ticket: { name: "RSVP", quantity: 30 } });
  assert.deepEqual([made.created, made.ticket], [true, null]);
  assert.match(made.ticket_problem, /The event was made but its ticket was not: eventbrite ticket: HTTP 500 INTERNAL_ERROR Add it with eventbrite_set_ticket\./);
  assert.equal(eventbrite.state.events.has(made.event.eventbrite_event_id), true);
  assert.equal(audits()[0].detail.ticket, false);
});

test("a ticket is added or changed whichever way Eventbrite wants its price and quantity written", async () => {
  for (const options of [{ costShape: "string", quantityField: "capacity" }, { costShape: "object", quantityField: "capacity" }, { costShape: "string", quantityField: "quantity_total" }, { costShape: "object", quantityField: "quantity_total" }]) {
    const { run, eventbrite, audits, sent } = await setUp(options);
    const label = JSON.stringify(options);
    const free = await run("eventbrite_set_ticket", { eventbrite_event_id: DRAFT, name: "Community", free: true, quantity: 25 });
    assert.deepEqual([free.created, free.ticket.free, free.ticket.capacity, free.ticket.price], [true, true, 25, null], label);

    const paid = await run("eventbrite_set_ticket", { eventbrite_event_id: DRAFT, name: "Supporter", price_usd: 12.5, quantity: 10, max_per_order: 4, min_per_order: 1, description: "Helps cover the room.", hidden: true, sales_start: "2027-01-02T09:00", sales_end: "2027-01-09T10:00" });
    assert.deepEqual([paid.created, paid.ticket.free, paid.ticket.price, paid.ticket.capacity, paid.ticket.max_per_order, paid.ticket.hidden], [true, false, "$12.50", 10, 4, true], label);
    // 9 AM in Philadelphia, the draft's timezone.
    assert.deepEqual([paid.ticket.sales_start, paid.ticket.sales_end], ["2027-01-02T14:00:00.000Z", "2027-01-09T15:00:00.000Z"], label);
    // Never more than four tries, and only the shape that worked is kept.
    assert.ok(sent("POST").length <= 2 + 4, label);
    assert.equal(eventbrite.state.events.get(DRAFT).tickets.length, 2, label);

    const changed = await run("eventbrite_set_ticket", { eventbrite_event_id: DRAFT, ticket_id: paid.ticket.ticket_id, price_usd: 20, quantity: 15 });
    assert.deepEqual([changed.updated, changed.ticket.price, changed.ticket.capacity, changed.ticket.name], [true, "$20.00", 15, "Supporter"], label);
    const renamed = await run("eventbrite_set_ticket", { eventbrite_event_id: DRAFT, ticket_id: free.ticket.ticket_id, name: "Community RSVP" });
    assert.deepEqual([renamed.ticket.name, renamed.ticket.capacity], ["Community RSVP", 25], label);
    assert.deepEqual(sent("POST").at(-1).body, { ticket_class: { name: "Community RSVP" } }, label);

    assert.deepEqual(audits().map((a) => a.action), ["eventbrite.ticket_create", "eventbrite.ticket_create", "eventbrite.ticket_update", "eventbrite.ticket_update"], label);
    assert.deepEqual(audits()[1].detail, { eventbriteEventId: DRAFT, ticketId: paid.ticket.ticket_id, name: "Supporter", free: false, priceCents: 1250, quantity: 10 }, label);
  }
});

test("a ticket that cannot be right is refused, and Eventbrite's own refusals are sentences", async () => {
  const { run, eventbrite } = await setUp();
  const base = { eventbrite_event_id: DRAFT, name: "General", free: true, quantity: 10 };
  const cases = [
    [{ ...base, name: undefined }, /new ticket needs a name/],
    [{ ...base, free: undefined }, /free: true or has a price_usd/],
    [{ ...base, quantity: undefined }, /needs a quantity/],
    [{ ...base, price_usd: 5 }, /either free or has a price/],
    [{ ...base, free: undefined, price_usd: 0 }, /price in dollars/],
    [{ ...base, free: undefined, price_usd: "5" }, /price in dollars/],
    [{ ...base, quantity: 1.5 }, /quantity must be/],
    [{ ...base, min_per_order: 5, max_per_order: 2 }, /min_per_order cannot be more/],
    [{ ...base, max_per_order: 0 }, /max_per_order must be/],
    [{ ...base, hidden: "no" }, /hidden must be/],
    [{ ...base, ticket_id: "first" }, /ticket_id is a ticket's id/],
    [{ eventbrite_event_id: DRAFT, ticket_id: TICKET }, /at least one thing to change/],
  ];
  for (const [args, message] of cases) assert.match((await run("eventbrite_set_ticket", args)).error, message, JSON.stringify(args));
  assert.equal(eventbrite.state.calls.length, 0);
  assert.match((await run("eventbrite_set_ticket", { ...base, sales_start: "soon" })).error, /sales_start could not be read/);

  // The soirée's ticket has been taken nine times, so its price is fixed.
  assert.equal((await run("eventbrite_set_ticket", { eventbrite_event_id: SOIREE, ticket_id: TICKET, price_usd: 15 })).error, "The price cannot change once tickets of this kind have been sold.");
  assert.equal((await run("eventbrite_set_ticket", { eventbrite_event_id: SOIREE, ticket_id: "800200002", name: "VIP" })).error, "Eventbrite has nothing with that id.");
  assert.equal((await run("eventbrite_set_ticket", { ...base, eventbrite_event_id: "1234567890" })).error, "Eventbrite has nothing with that id.");
});

test("an event is changed one field at a time, and a new timezone carries its times with it", async () => {
  const { run, sent, audits } = await setUp();
  const renamed = await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, title: "Brunch & Building 02", summary: "Coffee, then code." });
  assert.deepEqual([renamed.updated, renamed.changed, renamed.event.name, renamed.event.starts_at], [true, ["title", "summary"], "Brunch & Building 02", "2027-01-09T16:00:00.000Z"]);
  assert.deepEqual(sent("POST").at(-1).body, { event: { name: { html: "Brunch &amp; Building 02" }, summary: "Coffee, then code." } });
  assert.match(renamed.note, /run_sync source eventbrite/);

  // Only the start: the end is left as it was.
  const earlier = await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, starts_at: "2027-01-09T10:30" });
  assert.deepEqual([earlier.event.starts_at, earlier.event.ends_at], ["2027-01-09T15:30:00.000Z", "2027-01-09T19:00:00.000Z"]);
  assert.deepEqual(sent("POST").at(-1).body, { event: { start: { timezone: "America/New_York", utc: "2027-01-09T15:30:00Z" } } });

  // A new timezone alone keeps the moments and sends both ends.
  const moved = await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, timezone: "America/Chicago" });
  assert.deepEqual([moved.event.timezone, moved.event.starts_at, moved.event.ends_at], ["America/Chicago", "2027-01-09T15:30:00.000Z", "2027-01-09T19:00:00.000Z"]);
  // And from then on a time on the wall is Chicago's.
  const chicago = await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, starts_at: "2027-01-09T09:00", ends_at: "2027-01-09T12:00" });
  assert.deepEqual([chicago.event.starts_at, chicago.event.ends_at], ["2027-01-09T15:00:00.000Z", "2027-01-09T18:00:00.000Z"]);

  const placed = await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, venue: { name: "Pentridge Manor", city: "Philadelphia", region: "PA" }, capacity: 40, listed: false });
  assert.deepEqual([placed.venue_created.name, placed.event.capacity, placed.event.listed], ["Pentridge Manor", 40, false]);

  assert.match((await run("eventbrite_update_event", { eventbrite_event_id: DRAFT })).error, /at least one thing to change/);
  assert.match((await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, ends_at: "2027-01-09T08:00" })).error, /end must be after the start/);
  assert.equal((await run("eventbrite_update_event", { eventbrite_event_id: DRAFT, online: true })).error, "An event is either online or at a venue, not both.");
  assert.equal((await run("eventbrite_update_event", { eventbrite_event_id: "1234567890", title: "x" })).error, "Eventbrite has nothing with that id.");

  assert.deepEqual(audits().map((a) => [a.action, a.detail.changed]), [["eventbrite.update", ["title", "summary"]], ["eventbrite.update", ["starts_at"]], ["eventbrite.update", ["timezone"]], ["eventbrite.update", ["starts_at", "ends_at"]], ["eventbrite.update", ["capacity", "venue", "listed"]]]);
});

test("venues are listed with the id an event takes", async () => {
  const { run, eventbrite } = await setUp({ pageSize: 2 });
  eventbrite.addVenue({ id: "900200002", name: "Pentridge Manor", address: { city: "Philadelphia" }, capacity: 80 });
  eventbrite.addVenue({ id: "900300003", name: "The Library" });
  const first = await run("eventbrite_list_venues");
  assert.deepEqual(first, { venues: [{ venue_id: VENUE, name: "The Ritz-Carlton Residences", address: "1414 S Penn Square, Philadelphia, PA, 19102", capacity: null }, { venue_id: "900200002", name: "Pentridge Manor", address: "Philadelphia", capacity: 80 }], next_continuation: "2" });
  assert.deepEqual((await run("eventbrite_list_venues", { continuation: "2" })).venues.map((v) => v.venue_id), ["900300003"]);
});

test("the long description is replaced as text or simple HTML, whichever version Eventbrite expects next", async () => {
  for (const versionRule of ["next", "current"]) {
    const { run, eventbrite, sent, audits } = await setUp({ versionRule });
    // The first description of an event: there is no working copy yet.
    const first = await run("eventbrite_set_description", { eventbrite_event_id: DRAFT, description: "Coffee & pastries at ten.\n\nThen we build.\nBring a laptop." });
    assert.deepEqual([first.saved, first.blocks_replaced, first.media_blocks_removed], [true, 0, 0], versionRule);
    assert.deepEqual(sent("POST").at(-1).body, { modules: [{ type: "text", data: { body: { alignment: "left", text: "<p>Coffee &amp; pastries at ten.</p><p>Then we build. Bring a laptop.</p>" } } }], publish: true, purpose: "listing" });
    assert.equal(sent("POST").at(-1).path, `/events/${DRAFT}/structured_content/1/`);

    const html = '<p>Doors at <strong>5:30</strong>.</p><ul><li>Demos</li><li><a href="https://vibecodephl.com">More</a></li></ul>';
    const second = await run("eventbrite_set_description", { eventbrite_event_id: DRAFT, description: html });
    assert.deepEqual([second.saved, second.blocks_replaced, second.characters], [true, 1, html.length], versionRule);
    assert.equal(eventbrite.state.events.get(DRAFT).content.modules[0].data.body.text, html);
    assert.equal(eventbrite.state.events.get(DRAFT).content.published, true);
    // One try when the first guess is right, two when it is not.
    assert.equal(sent("POST").length, versionRule === "next" ? 2 : 3, versionRule);
    await run("eventbrite_set_description", { eventbrite_event_id: DRAFT, description: "Third time." });
    assert.equal(eventbrite.state.events.get(DRAFT).content.version, 3, versionRule);

    assert.deepEqual(audits().map((a) => [a.action, a.detail.blocksReplaced]), [["eventbrite.description", 0], ["eventbrite.description", 1], ["eventbrite.description", 1]]);
    // The words themselves are not kept in the audit trail.
    assert.equal(JSON.stringify(audits()).includes("Coffee"), false);
  }
});

test("a description Eventbrite would not take is refused first, and pictures are not removed by accident", async () => {
  const { run, eventbrite, sent } = await setUp();
  const cases = [
    ["", /description is empty/],
    ["   ", /description is empty/],
    ["x".repeat(15_001), /15,000 characters or fewer/],
    ["<h1>Welcome</h1><p>Hello</p>", /takes only these tags: p, strong, em, a, ul, ol, li\. Take out: h1\./],
    ['<p>Hi</p><script>alert(1)</script><img src="x">', /Take out: script, img\./],
    ['<p><a href="javascript:alert(1)">x</a></p>', /Links in the description must start with/],
    ['<p onclick="x()">Hi</p>', /cannot carry scripts/],
    ["Tickets < 10 left", /stray < or >/],
    [42, /description is empty/],
  ];
  for (const [description, message] of cases) assert.match((await run("eventbrite_set_description", { eventbrite_event_id: DRAFT, description })).error, message, String(description).slice(0, 40));
  assert.equal(eventbrite.state.calls.length, 0);

  // Someone added a photo on eventbrite.com: it is not thrown away without a yes.
  eventbrite.state.events.get(SOIREE).content = { version: 4, modules: [{ type: "text", data: { body: { text: "<p>Old</p>" } } }, { type: "image", data: { image: { image_id: "1" } } }] };
  const stopped = await run("eventbrite_set_description", { eventbrite_event_id: SOIREE, description: "New words." });
  assert.match(stopped.error, /has 1 image or video block, which this would remove\. Pass replace_all: true/);
  assert.equal(sent("POST").length, 0);
  const replaced = await run("eventbrite_set_description", { eventbrite_event_id: SOIREE, description: "New words.", replace_all: true });
  assert.deepEqual([replaced.saved, replaced.blocks_replaced, replaced.media_blocks_removed], [true, 2, 1]);
  assert.equal(sent("POST").at(-1).path, `/events/${SOIREE}/structured_content/5/`);

  assert.equal((await run("eventbrite_set_description", { eventbrite_event_id: "1234567890", description: "Hello." })).error, "Eventbrite has nothing with that id.");
});

test("publishing, unpublishing, cancelling and deleting each need a yes, and say why when Eventbrite refuses", async () => {
  const { run, eventbrite, audits, sent } = await setUp({ payouts: false });
  const steps = ["eventbrite_publish_event", "eventbrite_unpublish_event", "eventbrite_cancel_event", "eventbrite_delete_event"];
  for (const name of steps) {
    for (const confirm of [undefined, false, "true", 1]) assert.match((await run(name, { eventbrite_event_id: DRAFT, confirm })).error, /^Nothing was done\. Pass confirm: true once the teammate /, name);
    assert.match((await run(name, { eventbrite_event_id: "draft", confirm: true })).error, /digits only/, name);
  }
  assert.equal(eventbrite.state.calls.length, 0);
  for (const name of steps) assert.equal((await run(name, { eventbrite_event_id: "1234567890", confirm: true })).error, "Eventbrite has nothing with that id.", name);
  assert.equal(sent("POST").length + sent("DELETE").length, 0);

  // A draft with no ticket is not ready.
  const unready = await run("eventbrite_publish_event", { eventbrite_event_id: DRAFT, confirm: true });
  assert.equal(unready.error, "Eventbrite did not accept those details (publish). Eventbrite pointed at: tickets. An event needs a title, a summary or description, and at least one ticket before it can be published.");
  // A paid ticket needs payouts, which this organization has not set up.
  await run("eventbrite_set_ticket", { eventbrite_event_id: DRAFT, name: "Supporter", price_usd: 10, quantity: 5 });
  assert.match((await run("eventbrite_publish_event", { eventbrite_event_id: DRAFT, confirm: true })).error, /payout details are set up\. That is done on eventbrite\.com\./);
  assert.equal(eventbrite.state.events.get(DRAFT).status, "draft");
  assert.equal((await run("eventbrite_unpublish_event", { eventbrite_event_id: DRAFT, confirm: true })).error, "That event is not published, so there is nothing to unpublish.");

  eventbrite.state.options.payouts = true;
  const published = await run("eventbrite_publish_event", { eventbrite_event_id: DRAFT, confirm: true });
  assert.deepEqual([published.published, published.name, published.url, eventbrite.state.events.get(DRAFT).status], [true, "Brunch & Building", `https://www.eventbrite.com/e/${DRAFT}`, "live"]);
  assert.match(published.note, /run_sync source eventbrite/);
  assert.equal((await run("eventbrite_publish_event", { eventbrite_event_id: DRAFT, confirm: true })).error, "That event is already published, or has been deleted.");

  // The soirée has orders, so Eventbrite will not take it down, cancel it or delete it.
  assert.match((await run("eventbrite_unpublish_event", { eventbrite_event_id: SOIREE, confirm: true })).error, /will not unpublish an event that has orders/);
  assert.match((await run("eventbrite_cancel_event", { eventbrite_event_id: SOIREE, confirm: true })).error, /will not cancel an event that still has orders/);
  assert.match((await run("eventbrite_delete_event", { eventbrite_event_id: SOIREE, confirm: true })).error, /will not delete an event that has orders/);
  assert.equal(eventbrite.state.events.get(SOIREE).status, "completed");

  assert.deepEqual((await run("eventbrite_unpublish_event", { eventbrite_event_id: DRAFT, confirm: true })).unpublished, true);
  assert.equal(eventbrite.state.events.get(DRAFT).status, "draft");
  assert.deepEqual((await run("eventbrite_cancel_event", { eventbrite_event_id: DRAFT, confirm: true })).canceled, true);
  assert.equal((await run("eventbrite_cancel_event", { eventbrite_event_id: DRAFT, confirm: true })).error, "That event is already canceled.");
  const deleted = await run("eventbrite_delete_event", { eventbrite_event_id: DRAFT, confirm: true });
  assert.deepEqual(deleted, { deleted: true, eventbrite_event_id: DRAFT, name: "Brunch & Building" });
  assert.equal(eventbrite.state.events.has(DRAFT), false);
  assert.equal(sent("DELETE").at(-1).path, `/events/${DRAFT}/`);

  // Only what happened is in the audit trail, each with the title and where it stood.
  assert.deepEqual(audits().filter((a) => a.action !== "eventbrite.ticket_create").map((a) => [a.action, a.detail.title, a.detail.statusBefore]), [
    ["eventbrite.publish", "Brunch & Building", "draft"],
    ["eventbrite.unpublish", "Brunch & Building", "live"],
    ["eventbrite.cancel", "Brunch & Building", "draft"],
    ["eventbrite.delete", "Brunch & Building", "canceled"],
  ]);
});

test("an event is copied as a new draft with new times", async () => {
  const { run, eventbrite, audits, sent } = await setUp();
  const copy = await run("eventbrite_copy_event", { eventbrite_event_id: SOIREE, title: "AI Spring Soirée", starts_at: "2027-04-12T17:30", ends_at: "2027-04-12T20:30", summary: "Back at the Ritz." });
  const id = copy.event.eventbrite_event_id;
  // April is daylight time in Philadelphia: 5:30 PM is 21:30 UTC.
  assert.deepEqual([copy.created, copy.copied_from, copy.event.name, copy.event.status, copy.event.starts_at, copy.event.ends_at], [true, SOIREE, "AI Spring Soirée", "draft", "2027-04-12T21:30:00.000Z", "2027-04-13T00:30:00.000Z"]);
  assert.notEqual(id, SOIREE);
  assert.deepEqual(sent("POST").at(-1).body, { start_date: "2027-04-12T21:30:00Z", end_date: "2027-04-13T00:30:00Z", timezone: "America/New_York", name: "AI Spring Soirée", summary: "Back at the Ritz." });
  // The tickets came across, with nothing sold.
  assert.deepEqual(eventbrite.state.events.get(id).tickets.map((t) => [t.name, t.sold]), [["General admission", 0]]);
  assert.match(copy.note, /draft/);
  assert.deepEqual(audits(), [{ actor_label: "Sam's Codex", via: "mcp", action: "eventbrite.copy", person_id: null, event_id: null, detail: { eventbriteEventId: id, copiedFrom: SOIREE, title: "AI Spring Soirée", startsAt: "2027-04-12T21:30:00.000Z" } }]);

  const before = eventbrite.state.events.size;
  assert.match((await run("eventbrite_copy_event", { eventbrite_event_id: SOIREE, starts_at: "2027-04-12T17:30" })).error, /needs starts_at and ends_at/);
  assert.match((await run("eventbrite_copy_event", { eventbrite_event_id: SOIREE, starts_at: "2027-04-12T17:30", ends_at: "2027-04-12T17:00" })).error, /end must be after the start/);
  assert.match((await run("eventbrite_copy_event", { eventbrite_event_id: SOIREE, starts_at: "2027-04-12T17:30", ends_at: "2027-04-12T19:00", timezone: "Nowhere" })).error, /timezone/);
  assert.match((await run("eventbrite_copy_event", { eventbrite_event_id: SOIREE, starts_at: "2027-04-12T17:30", ends_at: "2027-04-12T19:00", title: "" })).error, /title must be/);
  assert.equal((await run("eventbrite_copy_event", { eventbrite_event_id: "1234567890", starts_at: "2027-04-12T17:30", ends_at: "2027-04-12T19:00" })).error, "Eventbrite has nothing with that id.");
  assert.equal(eventbrite.state.events.size, before);
});

test("discount codes are made for one event and listed with how often they were used", async () => {
  const { run, sent, audits, eventbrite } = await setUp();
  const early = await run("eventbrite_create_discount", { eventbrite_event_id: DRAFT, code: "EARLY", percent_off: 20, quantity_available: 15, starts: "2027-01-01T10:00", ends: "2027-01-05 23:59" });
  assert.deepEqual(early.discount, { discount_id: early.discount.discount_id, code: "EARLY", type: "coded", percent_off: "20", amount_off: null, quantity_available: 15, quantity_used: 0, starts: "2027-01-01T10:00:00", ends: "2027-01-05T23:59:00", eventbrite_event_id: DRAFT, ticket_ids: [] });
  assert.deepEqual(sent("POST").at(-1).body, { discount: { type: "coded", code: "EARLY", event_id: DRAFT, percent_off: "20", quantity_available: 15, start_date: "2027-01-01T10:00:00", end_date: "2027-01-05T23:59:00" } });
  assert.equal(sent("POST").at(-1).path, `/organizations/${ORGANIZATION}/discounts/`);

  const friend = await run("eventbrite_create_discount", { eventbrite_event_id: DRAFT, code: "friend-5", amount_off_usd: 5, ticket_ids: [TICKET] });
  assert.deepEqual([friend.discount.amount_off, friend.discount.percent_off, friend.discount.ticket_ids], ["5.00", null, [TICKET]]);

  const listed = await run("eventbrite_list_discounts", { eventbrite_event_id: DRAFT });
  assert.deepEqual([listed.eventbrite_event_id, listed.discounts.map((d) => d.code), listed.more], [DRAFT, ["EARLY", "friend-5"], false]);
  assert.deepEqual((await run("eventbrite_list_discounts", { eventbrite_event_id: SOIREE })).discounts, []);
  assert.deepEqual(audits().map((a) => [a.action, a.detail.code, a.detail.percentOff, a.detail.amountOff]), [["eventbrite.discount_create", "EARLY", "20", null], ["eventbrite.discount_create", "friend-5", null, "5.00"]]);

  const calls = eventbrite.state.calls.length;
  const base = { eventbrite_event_id: DRAFT, code: "SPRING", percent_off: 10 };
  const cases = [
    [{ ...base, code: "two words" }, /code must be 1 to 50/],
    [{ ...base, code: "" }, /code must be 1 to 50/],
    [{ ...base, amount_off_usd: 5 }, /one of them, not both/],
    [{ eventbrite_event_id: DRAFT, code: "SPRING" }, /one of them, not both/],
    [{ ...base, percent_off: 0 }, /percent_off is a number from 1 to 100/],
    [{ ...base, percent_off: 101 }, /percent_off is a number from 1 to 100/],
    [{ eventbrite_event_id: DRAFT, code: "SPRING", amount_off_usd: 0 }, /amount_off_usd is dollars off/],
    [{ ...base, quantity_available: -1 }, /quantity_available must be/],
    [{ ...base, starts: "2027-01-01T10:00:00Z" }, /starts is a date and time in the event's timezone/],
    [{ ...base, starts: "2027-01-05T10:00", ends: "2027-01-01T10:00" }, /ends must be after starts/],
    [{ ...base, ticket_ids: ["general"] }, /ticket_ids is a list/],
    [{ ...base, ticket_ids: [] }, /ticket_ids is a list/],
    [{ ...base, eventbrite_event_id: "brunch" }, /digits only/],
  ];
  for (const [args, message] of cases) assert.match((await run("eventbrite_create_discount", args)).error, message, JSON.stringify(args));
  assert.equal(eventbrite.state.calls.length, calls);
});

test("when Eventbrite is down, refuses the token or does not answer, the tool says so in safe words", async () => {
  const { run, eventbrite, audits } = await setUp();
  eventbrite.state.fail.all = 500;
  assert.equal((await run("eventbrite_list_events")).error, "eventbrite events: HTTP 500 INTERNAL_ERROR");
  assert.equal((await run("eventbrite_get_event", { eventbrite_event_id: SOIREE })).error, "eventbrite event: HTTP 500 INTERNAL_ERROR");
  assert.equal((await run("eventbrite_create_event", { title: "Pizza night", starts_at: "2027-01-15T18:30", ends_at: "2027-01-15T21:00", online: true })).error, "eventbrite create: HTTP 500 INTERNAL_ERROR");
  eventbrite.state.fail = { all: 429, code: "HIT_RATE_LIMIT" };
  assert.equal((await run("eventbrite_list_venues")).error, "Eventbrite's hourly limit on calls has been reached. Try again later.");
  eventbrite.state.fail = { all: 403, code: "NOT_AUTHORIZED" };
  assert.equal((await run("eventbrite_publish_event", { eventbrite_event_id: DRAFT, confirm: true })).error, "The Eventbrite token is not allowed to do that.");
  eventbrite.state.fail = {};

  // A reply that is not what Eventbrite sends is a failure, not an empty list.
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html>Bad gateway</html>", { status: 200 });
  assert.equal((await run("eventbrite_list_events")).error, "eventbrite events: HTTP 200");
  globalThis.fetch = async () => new Response(JSON.stringify({ pagination: {} }), { status: 200 });
  assert.equal((await run("eventbrite_list_events")).error, "eventbrite events: the reply was not in the expected shape");
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed: connect ECONNREFUSED to somebody@example.com");
  };
  assert.equal((await run("eventbrite_list_events")).error, "eventbrite events: no reply (TypeError)");
  // An error description, which could quote anything, is never passed on.
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "Some long sentence about jordan@example.com", error_description: "jordan@example.com is not allowed", status_code: 400 }), { status: 400 });
  assert.equal((await run("eventbrite_get_event", { eventbrite_event_id: SOIREE })).error, "eventbrite event: HTTP 400");
  globalThis.fetch = real;

  // A wrong token is refused by Eventbrite, and the tool says what to look at.
  const wrong = await setUp({}, { token: "not-the-token" });
  assert.equal((await wrong.run("eventbrite_list_events")).error, "Eventbrite refused the sign-in. The EVENTBRITE_TOKEN secret may have been revoked.");
  // Nothing that failed left a mark.
  assert.deepEqual(audits(), []);
  assert.equal(eventbrite.state.events.size, 2);
});

test("a fault that is not Eventbrite's is not dressed up as an answer", async () => {
  const { context, eventbrite } = await setUp();
  const tool = EVENTBRITE_TOOLS.find((t) => t.name === "eventbrite_cancel_event");
  // The database fails as the change is being written to the audit trail.
  const broken = { ...context, db: { ...context.db, batch: async () => Promise.reject(new Error("D1 is down")) } };
  await assert.rejects(() => tool.run({ eventbrite_event_id: DRAFT, confirm: true }, broken), /D1 is down/);
  assert.equal(eventbrite.state.events.get(DRAFT).status, "canceled");
});
