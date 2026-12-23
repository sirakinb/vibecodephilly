// The email tools and the CRM tools added with them, called through the real /mcp
// endpoint against a SQLite-backed database and an in-memory Resend. What matters most
// here: nothing is sent without a confirmation and the right number of people, and an
// unsubscribe always wins. Everyone is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { MAX_RESULT } from "../worker/mcp.ts";
import { sample } from "../worker/mcp-email.ts";
import { GENERAL, RESEND_KEY, fakeResendAdmin } from "./fake-resend-admin.mjs";
import { EVENT, addGuest, addToken, buildPeople, crmDb, personId, router, rows, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-22T15:00:00.000Z");
const real = { now: clock.now, sleep: clock.sleep, fetch: globalThis.fetch };
beforeEach(() => {
  clock.now = () => NOW;
  clock.sleep = async () => {};
});
afterEach(() => {
  globalThis.fetch = real.fetch;
});
process.on("exit", () => Object.assign(clock, { now: real.now, sleep: real.sleep }));

const MODERN = "2026-07-28";
const META = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };
let nextId = 0;

async function call(db, token, method, params, env) {
  const request = new Request("https://worker.test.invalid/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token.token}`, "CF-Connecting-IP": "203.0.113.9", "Content-Type": "application/json", "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params: { ...params, _meta: META } }),
  });
  const res = await worker.fetch(request, workerEnv(db, { RESEND_API_KEY: RESEND_KEY, ...env }));
  return [res.status, await res.json()];
}

// Calls a tool and returns its structured result, with isError alongside.
async function tool(db, token, name, args = {}, env) {
  const [status, body] = await call(db, token, "tools/call", { name, arguments: args }, env);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.result, JSON.stringify(body));
  assert.ok(body.result.content[0].text.length <= MAX_RESULT, `${name}: ${body.result.content[0].text.length} characters`);
  return Object.assign(body.result.structuredContent, { isError: body.result.isError });
}

const contactId = (i) => `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`;

// The CRM's people, with every address already in Resend as a finished push leaves it.
async function setup({ extraGuests = 0 } = {}) {
  const made = await crmDb();
  for (let i = 0; i < extraGuests; i++) addGuest(made.db, { name: `Extra Guest ${i}`, email: `extra${String(i).padStart(2, "0")}@example.com` });
  if (extraGuests) await buildPeople(made.db);
  const manage = await addToken(made.db, "manage", "Sam's Codex");
  const read = await addToken(made.db, "read", "Riley's Claude");
  const contacts = rows(made.db, "SELECT email_normalized, email FROM email_contacts ORDER BY email_normalized").map((c, i) => ({ id: contactId(i), email: c.email, first_name: "Test" }));
  for (const c of contacts) made.db.prepare("UPDATE email_contacts SET resend_contact_id = ?, resend_synced_at = updated_at WHERE email_normalized = ?").run(c.id, c.email.toLowerCase());
  const resend = fakeResendAdmin(contacts);
  const net = router(resend.handlers);
  globalThis.fetch = net.fetch;
  return { ...made, manage, read, resend, net, contacts };
}

const audits = (db) => rows(db, "SELECT action, actor_label, via, detail FROM audit_log ORDER BY at, rowid").map((a) => ({ ...a, detail: JSON.parse(a.detail) }));
const onList = (resend, listId) => resend.state.lists.get(listId).members.map((id) => resend.state.contacts.get(id).email.toLowerCase()).sort();
const HTML = '<table><tr><td>Good afternoon {{{contact.first_name|everyone}}},</td></tr><tr><td><a href="{{{RESEND_UNSUBSCRIBE_URL}}}">Unsubscribe</a></td></tr></table>';

test("a read token sees the email tools that only look, and a manage token sees them all", async () => {
  const { db, manage, read } = await setup();
  const names = async (token) => (await call(db, token, "tools/list", {}))[1].result.tools.map((t) => t.name);
  const forRead = await names(read);
  const forManage = await names(manage);
  for (const name of ["get_email_setup", "list_email_lists", "get_email_list", "list_broadcasts", "get_broadcast", "list_sent_emails", "get_sent_email", "list_tags"]) assert.ok(forRead.includes(name), name);
  for (const name of ["create_email_list", "add_to_email_list", "remove_from_email_list", "delete_email_list", "create_broadcast", "update_broadcast", "send_test_email", "send_broadcast", "delete_broadcast", "send_email", "cancel_scheduled_email", "add_person", "update_event", "list_activity"]) {
    assert.equal(forRead.includes(name), false, name);
    assert.ok(forManage.includes(name), name);
  }
  assert.equal(new Set(forManage).size, forManage.length, "a tool name is used once");
  // A read token is refused a sending tool even if it asks for it by name.
  const refused = await tool(db, read, "send_email", { to: ["sam@company.com"], subject: "Hi", text: "Hello", confirm: true });
  assert.equal(refused.isError, true);
  assert.match(refused.error, /read but not make changes/);
});

test("the setup and the lists can be read, with each member's person", async () => {
  const { db, read, contacts } = await setup();
  const about = await tool(db, read, "get_email_setup");
  assert.equal(about.sends_from, "Vibe Code PHL <hello@vibecodephl.com>");
  assert.equal(about.general_list_id, GENERAL);
  assert.deepEqual(about.domains, [{ domain: "vibecodephl.com", status: "verified", sending: "enabled" }]);

  const lists = await tool(db, read, "list_email_lists");
  assert.deepEqual(lists.lists.map((l) => [l.name, l.everyone]), [["General", true]]);

  const general = await tool(db, read, "get_email_list", { list_id: GENERAL, limit: 3 });
  assert.equal(general.members_total, contacts.length);
  assert.equal(general.subscribed, contacts.length);
  assert.equal(general.members.length, 3);
  assert.equal(general.next_offset, 3);
  for (const member of general.members) assert.equal(member.person_id, personId(db, member.email));
  const rest = await tool(db, read, "get_email_list", { list_id: GENERAL, limit: 100, offset: 3 });
  assert.equal(rest.members.length, contacts.length - 3);
  assert.equal(rest.next_offset, null);

  assert.match((await tool(db, read, "get_email_list", { list_id: "nope" })).error, /UUID/);
  assert.match((await tool(db, read, "get_email_list", { list_id: "99999999-9999-4999-8999-999999999999" })).error, /No list has that id/);
});

test("a list is made and filled from an event's RSVPs, leaving out who declined, who unsubscribed and who has no address", async () => {
  const { db, manage, resend } = await setup();
  // Sam has unsubscribed.
  db.prepare("UPDATE email_contacts SET unsubscribed = 1 WHERE email_normalized = 'sam@company.com'").run();
  const made = await tool(db, manage, "create_email_list", { name: "AI Holiday Soirée RSVPs" });
  assert.equal(made.created, true);
  const listId = made.list.list_id;

  const added = await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT });
  assert.equal(added.isError, false, JSON.stringify(added));
  // Jordan (two RSVPs, one person), Morgan (maybe) and the two Taylors. Not Casey, who declined.
  assert.deepEqual(onList(resend, listId), ["jordan@example.com", "morgan@example.com", "taylor.one@example.com", "taylor.two@example.com"]);
  assert.equal(added.added_now, 4);
  assert.equal(added.remaining, 0);
  assert.equal(added.next_cursor, null);
  assert.deepEqual(added.left_out, { unsubscribed: 1, no_email_on_record: 1, not_in_resend_yet: 0, could_not_be_added: 0 });

  // Doing it again changes nothing.
  await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT });
  assert.equal(onList(resend, listId).length, 4);

  const trail = audits(db).filter((a) => a.action.startsWith("email."));
  assert.deepEqual(trail.map((a) => [a.action, a.actor_label, a.via]), [["email.list_create", "Sam's Codex", "mcp"], ["email.list_add", "Sam's Codex", "mcp"], ["email.list_add", "Sam's Codex", "mcp"]]);
  assert.deepEqual(trail[1].detail, { listId, list: "AI Holiday Soirée RSVPs", added: 4, via: "event:rsvped" });
  // Nobody's address is in the trail.
  assert.equal(JSON.stringify(trail).includes("@"), false);
  // Nobody was emailed.
  assert.equal(resend.state.emails.length, 0);
});

test("who to add can be the people who came, who did not, a tag, people or addresses", async () => {
  const { db, manage, resend } = await setup();
  const list = async () => (await tool(db, manage, "create_email_list", { name: "A list" })).list.list_id;
  await tool(db, manage, "check_in_guest", { event_id: EVENT, email: "jordan@example.com" });
  await tool(db, manage, "add_walk_in", { event_id: EVENT, name: "Wren Walker", email: "wren@example.com" });
  // The walk-in's address has not reached Resend yet.
  const came = await list();
  const attended = await tool(db, manage, "add_to_email_list", { list_id: came, event_id: EVENT, who: "attended" });
  assert.deepEqual(onList(resend, came), ["jordan@example.com"]);
  assert.equal(attended.left_out.not_in_resend_yet, 1);
  assert.match(attended.note, /resend_push/);

  const missed = await list();
  await tool(db, manage, "add_to_email_list", { list_id: missed, event_id: EVENT, who: "no_show" });
  assert.deepEqual(onList(resend, missed), ["morgan@example.com", "sam@company.com", "taylor.one@example.com", "taylor.two@example.com"]);

  const speakers = await list();
  await tool(db, manage, "add_person_tag", { person_id: personId(db, "sam@company.com"), tag: "Speaker" });
  await tool(db, manage, "add_to_email_list", { list_id: speakers, tag: "speaker" });
  assert.deepEqual(onList(resend, speakers), ["sam@company.com"]);
  assert.deepEqual((await tool(db, manage, "list_tags")).tags, [{ tag: "speaker", people: 1 }]);

  const named = await list();
  await tool(db, manage, "add_to_email_list", { list_id: named, person_ids: [personId(db, "morgan@example.com")] });
  await tool(db, manage, "add_to_email_list", { list_id: named, emails: ["Casey@Example.com"] });
  assert.deepEqual(onList(resend, named), ["casey@example.com", "morgan@example.com"]);

  const taken = await tool(db, manage, "remove_from_email_list", { list_id: named, emails: ["casey@example.com", "sam@company.com"] });
  assert.deepEqual([taken.removed, taken.were_not_on_it], [1, 1]);
  assert.deepEqual(onList(resend, named), ["morgan@example.com"]);

  for (const args of [{ list_id: named }, { list_id: named, event_id: EVENT, tag: "speaker" }, { list_id: named, event_id: "no-such-event-2020-01-01" }, { list_id: named, event_id: EVENT, who: "everyone" }, { list_id: named, emails: ["not-an-email"] }, { list_id: named, person_ids: ["99999999-9999-4999-8999-999999999999"] }, { list_id: "99999999-9999-4999-8999-999999999999", event_id: EVENT }]) {
    assert.equal((await tool(db, manage, "add_to_email_list", args)).isError, true, JSON.stringify(args));
  }
});

test("a long list is filled a piece at a time, and nobody is skipped or added twice", async () => {
  const { db, manage, resend } = await setup({ extraGuests: 27 });
  const listId = (await tool(db, manage, "create_email_list", { name: "Everyone who RSVPed" })).list.list_id;
  const first = await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT });
  assert.deepEqual([first.added_now, first.remaining, typeof first.next_cursor], [20, 12, "string"]);
  const second = await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT, cursor: first.next_cursor });
  assert.deepEqual([second.added_now, second.remaining, second.next_cursor], [12, 0, null]);
  assert.equal(onList(resend, listId).length, 32);
  assert.equal(new Set(onList(resend, listId)).size, 32);
  assert.equal((await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT, cursor: "%%%" })).isError, true);

  // Resend stops answering part of the way through: what was done is kept, and the cursor carries on from there.
  const again = (await tool(db, manage, "create_email_list", { name: "Again" })).list.list_id;
  let calls = 0;
  const inner = resend.handlers["api.resend.com"];
  resend.handlers["api.resend.com"] = async (url, init) => (/\/contacts\/.+\/segments\//.test(url.pathname) && ++calls > 5 ? new Response(JSON.stringify({ statusCode: 500, name: "application_error", message: "down" }), { status: 500 }) : inner(url, init));
  const partial = await tool(db, manage, "add_to_email_list", { list_id: again, event_id: EVENT });
  assert.deepEqual([partial.added_now, partial.remaining], [5, 27]);
  assert.match(partial.stopped_early, /did not answer properly/);
  resend.handlers["api.resend.com"] = inner;
  let cursor = partial.next_cursor;
  while (cursor) cursor = (await tool(db, manage, "add_to_email_list", { list_id: again, event_id: EVENT, cursor })).next_cursor;
  assert.equal(onList(resend, again).length, 32);
});

test("General cannot be emptied or deleted, and deleting a list needs a confirmation", async () => {
  const { db, manage, resend, contacts } = await setup();
  assert.match((await tool(db, manage, "remove_from_email_list", { list_id: GENERAL, emails: ["sam@company.com"] })).error, /unsubscribe_person/);
  assert.match((await tool(db, manage, "delete_email_list", { list_id: GENERAL, confirm: true })).error, /cannot be deleted/);
  const listId = (await tool(db, manage, "create_email_list", { name: "Short-lived" })).list.list_id;
  assert.match((await tool(db, manage, "delete_email_list", { list_id: listId })).error, /confirm: true/);
  assert.equal(resend.state.lists.has(listId), true);
  assert.equal((await tool(db, manage, "delete_email_list", { list_id: listId, confirm: true })).deleted, true);
  assert.equal(resend.state.lists.has(listId), false);
  // Everyone is still on the email list.
  assert.equal(resend.state.lists.get(GENERAL).members.length, contacts.length);
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts")[0].n, contacts.length);
});

test("a broadcast is drafted, tested and sent only with a confirmation and the right number of people", async () => {
  const { db, manage, read, resend } = await setup();
  const listId = (await tool(db, manage, "create_email_list", { name: "AI Holiday Soirée RSVPs" })).list.list_id;
  await tool(db, manage, "add_to_email_list", { list_id: listId, event_id: EVENT });
  // One of them unsubscribes in Resend after joining the list.
  [...resend.state.contacts.values()].find((c) => c.email === "morgan@example.com").unsubscribed = true;

  const bare = await tool(db, manage, "create_broadcast", { name: "Recap", list_id: listId, subject: "Thank you for coming", html: "<p>Hello {{{FIRST_NAME|there}}}</p>" });
  assert.equal(bare.created, true);
  assert.equal(bare.sent, false);
  assert.equal(bare.warnings.length, 2);
  const id = bare.broadcast.broadcast_id;
  assert.equal(resend.state.broadcasts.get(id).status, "draft");
  assert.equal(resend.state.broadcasts.get(id).from, "Vibe Code PHL <hello@vibecodephl.com>");

  const changed = await tool(db, manage, "update_broadcast", { broadcast_id: id, html: HTML, subject: "Thank you for coming to the AI Holiday Soirée" });
  assert.deepEqual([changed.updated, changed.changed, changed.warnings], [true, ["subject", "html"], []]);
  assert.match((await tool(db, manage, "update_broadcast", { broadcast_id: id })).error, /at least one thing/);
  assert.match((await tool(db, manage, "update_broadcast", { broadcast_id: id, from: "Someone <someone@gmail.com>" })).error, /vibecodephl\.com/);

  const seen = await tool(db, read, "get_broadcast", { broadcast_id: id, include_html: true });
  assert.equal(seen.broadcast.status, "draft");
  assert.equal(seen.list.name, "AI Holiday Soirée RSVPs");
  assert.equal(seen.recipients, 4, "five on the list, one unsubscribed");
  assert.equal(seen.html, HTML);
  assert.equal(seen.next_html_offset, null);
  assert.equal((await tool(db, read, "get_broadcast", { broadcast_id: id })).html, undefined);

  // A test goes to the addresses named, with the placeholders filled in, and the draft stays a draft.
  assert.match((await tool(db, manage, "send_test_email", { broadcast_id: id, to: ["aki@example.com"] })).error, /confirm: true/);
  assert.equal(resend.state.emails.length, 0);
  const tested = await tool(db, manage, "send_test_email", { broadcast_id: id, to: ["aki@example.com"], confirm: true });
  assert.equal(tested.test_sent, true);
  assert.equal(resend.state.emails.length, 1);
  assert.deepEqual(resend.state.emails[0].to, ["aki@example.com"]);
  assert.equal(resend.state.emails[0].subject, "[Test] Thank you for coming to the AI Holiday Soirée");
  assert.equal(resend.state.emails[0].html.includes("{{{"), false);
  assert.match(resend.state.emails[0].html, /Good afternoon everyone,/);
  assert.equal(resend.state.broadcasts.get(id).status, "draft");
  assert.equal((await tool(db, manage, "send_test_email", { broadcast_id: id, to: ["a@example.com", "b@example.com", "c@example.com", "d@example.com"], confirm: true })).isError, true);

  // Sending: no confirmation, no number, or the wrong number, and nothing goes.
  for (const args of [{ expected_recipients: 4 }, { confirm: true }, { expected_recipients: 5, confirm: true }, { expected_recipients: 4, confirm: "yes" }]) {
    const refused = await tool(db, manage, "send_broadcast", { broadcast_id: id, ...args });
    assert.equal(refused.isError, true, JSON.stringify(args));
    assert.equal(resend.state.broadcasts.get(id).status, "draft");
  }
  assert.match((await tool(db, manage, "send_broadcast", { broadcast_id: id, expected_recipients: 5, confirm: true })).error, /holds 4 subscribed people right now, not 5/);
  assert.equal((await tool(db, read, "send_broadcast", { broadcast_id: id, expected_recipients: 4, confirm: true })).isError, true);
  assert.equal(resend.state.calls.some((c) => c.path.endsWith("/send")), false);

  const sent = await tool(db, manage, "send_broadcast", { broadcast_id: id, expected_recipients: 4, confirm: true });
  assert.deepEqual([sent.sent, sent.recipients, sent.scheduled_for], [true, 4, null]);
  assert.equal(resend.state.broadcasts.get(id).status, "sent");
  assert.equal(resend.state.calls.filter((c) => c.path.endsWith("/send")).length, 1);
  const line = audits(db).find((a) => a.action === "email.broadcast_send");
  assert.deepEqual(line.detail, { broadcastId: id, name: "Recap", subject: "Thank you for coming to the AI Holiday Soirée", listId, list: "AI Holiday Soirée RSVPs", recipients: 4, scheduledFor: null });

  // Once sent it is a record: not sent again, changed or deleted.
  assert.match((await tool(db, manage, "send_broadcast", { broadcast_id: id, expected_recipients: 4, confirm: true })).error, /is sent, so it is not sent again/);
  assert.match((await tool(db, manage, "update_broadcast", { broadcast_id: id, subject: "Oops" })).error, /can no longer be changed/);
  assert.match((await tool(db, manage, "delete_broadcast", { broadcast_id: id, confirm: true })).error, /Only a draft or a scheduled/);
  assert.equal(resend.state.calls.filter((c) => c.path.endsWith("/send")).length, 1);

  const listed = await tool(db, read, "list_broadcasts");
  assert.deepEqual(listed.broadcasts.map((b) => [b.name, b.status, b.list_id]), [["Recap", "sent", listId]]);
});

test("a broadcast can be scheduled, and deleting it before then stops it", async () => {
  const { db, manage, resend } = await setup();
  const made = await tool(db, manage, "create_broadcast", { name: "January invite", list_id: GENERAL, subject: "Brunch & Building", html: HTML });
  const id = made.broadcast.broadcast_id;
  const everyone = (await tool(db, manage, "get_broadcast", { broadcast_id: id })).recipients;
  for (const scheduled_at of ["tomorrow", "2026-12-22T09:00", "2027-06-01T09:00"]) assert.equal((await tool(db, manage, "send_broadcast", { broadcast_id: id, expected_recipients: everyone, confirm: true, scheduled_at })).isError, true, scheduled_at);
  assert.equal(resend.state.broadcasts.get(id).status, "draft");

  // 9:00 in Philadelphia in January is 14:00 UTC.
  const later = await tool(db, manage, "send_broadcast", { broadcast_id: id, expected_recipients: everyone, confirm: true, scheduled_at: "2027-01-04T09:00" });
  assert.deepEqual([later.sent, later.scheduled_for], [false, "2027-01-04T14:00:00.000Z"]);
  assert.equal(resend.state.broadcasts.get(id).status, "scheduled");
  assert.match((await tool(db, manage, "delete_broadcast", { broadcast_id: id })).error, /confirm: true/);
  const stopped = await tool(db, manage, "delete_broadcast", { broadcast_id: id, confirm: true });
  assert.deepEqual([stopped.deleted, stopped.was], [true, "scheduled"]);
  assert.equal(resend.state.broadcasts.has(id), false);
  assert.deepEqual(audits(db).filter((a) => a.action.startsWith("email.broadcast")).map((a) => a.action), ["email.broadcast_create", "email.broadcast_schedule", "email.broadcast_delete"]);
});

test("a single email needs a confirmation, comes from our own domain and never goes to someone who unsubscribed", async () => {
  const { db, manage, read, resend } = await setup();
  db.prepare("UPDATE email_contacts SET unsubscribed = 1 WHERE email_normalized = 'casey@example.com'").run();
  const base = { subject: "Speaking in January", text: "Would you like to speak at Brunch & Building?" };

  for (const args of [{ ...base, to: ["sam@company.com"] }, { ...base, confirm: true }, { ...base, to: ["sam@company.com"], person_id: personId(db, "sam@company.com"), confirm: true }, { ...base, to: [], confirm: true }, { ...base, to: ["nope"], confirm: true }, { to: ["sam@company.com"], subject: "No body", confirm: true }, { ...base, to: ["sam@company.com"], from: "ceo@example.org", confirm: true }, { ...base, to: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`), confirm: true }]) {
    assert.equal((await tool(db, manage, "send_email", args)).isError, true, JSON.stringify(args));
  }
  const refused = await tool(db, manage, "send_email", { ...base, to: ["sam@company.com", "Casey@example.com"], confirm: true });
  assert.match(refused.error, /casey@example\.com has unsubscribed/i);
  assert.equal(resend.state.emails.length, 0);

  const sent = await tool(db, manage, "send_email", { ...base, to: ["sam@company.com"], confirm: true });
  assert.deepEqual([sent.sent, sent.to], [true, ["sam@company.com"]]);
  assert.deepEqual([resend.state.emails[0].from, resend.state.emails[0].reply_to], ["Vibe Code PHL <hello@vibecodephl.com>", ["hello@vibecodephl.com"]]);

  const byPerson = await tool(db, manage, "send_email", { ...base, person_id: personId(db, "morgan@example.com"), from: "Aki <aki@vibecodephl.com>", scheduled_at: "2026-12-23T09:00", confirm: true });
  assert.deepEqual([byPerson.sent, byPerson.to, byPerson.scheduled_for], [false, ["morgan@example.com"], "2026-12-23T14:00:00.000Z"]);
  assert.equal((await tool(db, read, "get_sent_email", { email_id: byPerson.email_id })).email.status, "scheduled");
  assert.equal((await tool(db, manage, "cancel_scheduled_email", { email_id: byPerson.email_id })).canceled, true);
  assert.match((await tool(db, manage, "cancel_scheduled_email", { email_id: byPerson.email_id })).error, /canceled, so there is nothing to cancel/);

  const listed = await tool(db, read, "list_sent_emails");
  assert.deepEqual(listed.emails.map((e) => [e.to[0], e.status]), [["morgan@example.com", "canceled"], ["sam@company.com", "delivered"]]);
  const trail = audits(db).filter((a) => a.action.startsWith("email."));
  assert.deepEqual(trail.map((a) => a.action), ["email.send", "email.schedule", "email.cancel"]);
  assert.equal(JSON.stringify(trail).includes("@"), false);
});

test("when Resend is busy the call waits, and when it fails nothing is recorded as done", async () => {
  const { db, manage, resend } = await setup();
  resend.state.limitNext = 1;
  assert.equal((await tool(db, manage, "list_email_lists")).lists.length, 1);

  resend.state.fail = { path: /^POST \/segments$/, status: 500 };
  const failed = await tool(db, manage, "create_email_list", { name: "Will not exist" });
  assert.match(failed.error, /did not answer properly/);
  assert.equal(audits(db).some((a) => a.action === "email.list_create"), false);
  resend.state.fail = null;

  const noKey = await tool(db, manage, "list_email_lists", {}, { RESEND_API_KEY: undefined });
  assert.match(noKey.error, /RESEND_API_KEY is not set/);
  const wrongKey = await tool(db, manage, "list_email_lists", {}, { RESEND_API_KEY: "re_wrong" });
  assert.match(wrongKey.error, /refused the Worker's key/);
});

test("a whole email fits in one request", async () => {
  const { db, manage, resend } = await setup();
  const html = `<table><tr><td><a href="{{{RESEND_UNSUBSCRIBE_URL}}}">Unsubscribe</a>${"<p>A long paragraph of the recap.</p>".repeat(4000)}</td></tr></table>`;
  assert.ok(html.length > 120_000);
  const made = await tool(db, manage, "create_broadcast", { name: "Long one", list_id: GENERAL, subject: "A long email", html });
  assert.equal(made.created, true);
  assert.equal(resend.state.broadcasts.get(made.broadcast.broadcast_id).html, html);
  const first = await tool(db, manage, "get_broadcast", { broadcast_id: made.broadcast.broadcast_id, include_html: true });
  assert.equal(first.html.length, 16_000);
  assert.equal(first.next_html_offset, 16_000);
  assert.equal(first.broadcast.html_length, html.length);
  assert.match((await tool(db, manage, "create_broadcast", { name: "Too long", list_id: GENERAL, subject: "x", html: "x".repeat(200_001) })).error, /200,000 characters/);
});

test("placeholders in a test email show their fallbacks", () => {
  assert.equal(sample("Hi {{{contact.first_name|there}}}, {{{ contact.last_name }}}{{{FIRST_NAME|friend}}} <a href='{{{RESEND_UNSUBSCRIBE_URL}}}'>x</a>"), "Hi there, friend <a href='https://vibecodephl.com'>x</a>");
});

test("a person is added by hand once, and joins the email list", async () => {
  const { db, manage, read } = await setup();
  const made = await tool(db, manage, "add_person", { name: "Priya  Shah", email: "Priya@Studio.example" });
  assert.equal(made.created, true);
  assert.equal(made.person.name, "Priya Shah");
  assert.equal(made.person.email_status, "subscribed");
  assert.deepEqual(rows(db, "SELECT email, first_name, last_name, unsubscribed, source, resend_contact_id FROM email_contacts WHERE email_normalized = 'priya@studio.example'"), [{ email: "Priya@Studio.example", first_name: "Priya", last_name: "Shah", unsubscribed: 0, source: "mcp", resend_contact_id: null }]);
  const found = await tool(db, read, "search_people", { query: "priya" });
  assert.deepEqual(found.people.map((p) => p.person_id), [made.person.person_id]);

  // The same address again is the same person, and an address someone already has is that person.
  const again = await tool(db, manage, "add_person", { name: "P. Shah", email: "priya@studio.example" });
  assert.deepEqual([again.created, again.person.person_id, again.person.name], [false, made.person.person_id, "Priya Shah"]);
  const sam = await tool(db, manage, "add_person", { name: "Samuel Lee", email: "sam@company.com" });
  assert.deepEqual([sam.created, sam.person.person_id, sam.person.name], [false, personId(db, "sam@company.com"), "Sam Lee"]);
  for (const args of [{ name: "", email: "a@example.com" }, { name: "No Email", email: "nope" }]) assert.equal((await tool(db, manage, "add_person", args)).isError, true);
  assert.deepEqual(audits(db).filter((a) => a.action === "person.add").length, 1);
});

test("an event made by hand can be changed, and one from a platform is changed there", async () => {
  const { db, manage } = await setup();
  const made = await tool(db, manage, "create_event", { title: "Pizza Night", starts_at: "2027-01-15T18:30" });
  const id = made.event.event_id;
  const changed = await tool(db, manage, "update_event", { event_id: id, title: "Pizza & Prompts", venue: "Pentridge Manor" });
  assert.deepEqual([changed.changed, changed.event.event_id, changed.event.title, changed.event.venue, changed.event.starts_at], [["title", "venue"], id, "Pizza & Prompts", "Pentridge Manor", "2027-01-15T23:30:00.000Z"]);
  const moved = await tool(db, manage, "update_event", { event_id: id, starts_at: "2027-01-16T19:00", venue: "" });
  assert.deepEqual([moved.changed, moved.event.starts_at, moved.event.venue], [["starts_at", "venue"], "2027-01-17T00:00:00.000Z", null]);
  for (const args of [{ event_id: id }, { event_id: id, title: "" }, { event_id: id, starts_at: "soon" }, { event_id: "no-such-event-2020-01-01", title: "X" }]) assert.equal((await tool(db, manage, "update_event", args)).isError, true, JSON.stringify(args));

  db.prepare("UPDATE events SET partiful_event_id = 'a0MvJ1QbAsidvRt5SV4c' WHERE id = ?").run(EVENT);
  assert.match((await tool(db, manage, "update_event", { event_id: EVENT, title: "Renamed here" })).error, /comes from Partiful/);
  assert.equal(rows(db, `SELECT title FROM events WHERE id = '${EVENT}'`)[0].title, "AI Holiday Soirée");
});

test("the audit trail can be read by a manage token only", async () => {
  const { db, manage, read } = await setup();
  await tool(db, manage, "add_person_note", { person_id: personId(db, "sam@company.com"), note: "Offered to speak." });
  clock.now = () => NOW + 60_000;
  await tool(db, manage, "create_email_list", { name: "Speakers" });
  const trail = await tool(db, manage, "list_activity", { limit: 1 });
  assert.deepEqual(trail.activity.map((a) => [a.action, a.by, a.via]), [["email.list_create", "Sam's Codex", "mcp"]]);
  const older = await tool(db, manage, "list_activity", { cursor: trail.next_cursor });
  assert.deepEqual(older.activity.map((a) => [a.action, a.person]), [["person.note", "Sam Lee"]]);
  assert.equal((await tool(db, read, "list_activity")).isError, true);
});
