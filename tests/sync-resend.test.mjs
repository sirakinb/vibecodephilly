// The email list and Resend, kept in step both ways. The real Worker code runs against
// a fake of Resend's contacts API. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { linkPeople } from "../worker/identity.ts";
import { runSource } from "../worker/sync.ts";
import { AUDIENCE, RESEND_KEY, fakeResend } from "./fakes.mjs";
import { STORE, addEvent, addGuest, binding, openDb, router, rows } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T17:00:00.000Z");
const MINUTE = 60_000;
const real = { now: clock.now, sleep: clock.sleep };
const blocked = globalThis.fetch;
let pauses = [];
beforeEach(() => {
  clock.now = () => NOW;
  pauses = [];
  clock.sleep = async (ms) => void pauses.push(ms);
});
afterEach(() => {
  globalThis.fetch = blocked;
});
process.on("exit", () => Object.assign(clock, real));

const at = (minutes) => new Date(NOW + minutes * MINUTE).toISOString();

function setUp(contacts = []) {
  const db = openDb();
  const resend = fakeResend(contacts);
  const net = router(resend.handlers);
  globalThis.fetch = net.fetch;
  const tally = { queries: 0 };
  const env = { DB: binding(db, tally), SUBMISSIONS_TOKEN: STORE.token, RESEND_API_KEY: RESEND_KEY };
  const run = async (source, options = {}) => {
    const [queries, calls] = [tally.queries, net.calls.length];
    const result = await runSource({ ...env, ...options.env }, source, { startedBy: "cron", force: options.force });
    return { ...result, queries: tally.queries - queries, calls: net.calls.length - calls };
  };
  return { db, resend, net, env, run };
}

// A row as the database held it before this work: already in Resend and in step.
const hold = (db, email, over = {}) => {
  const row = { email_normalized: email.toLowerCase(), email, first_name: null, last_name: null, unsubscribed: 0, source: "resend", resend_contact_id: null, subscribed_at: null, resend_synced_at: at(-600), created_at: at(-600), updated_at: at(-600), ...over };
  db.prepare(`INSERT INTO email_contacts (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
};
const list = (db) => rows(db, "SELECT email_normalized, first_name, last_name, unsubscribed, resend_contact_id, resend_deleted_at FROM email_contacts ORDER BY email_normalized");
const one = (db, email) => rows(db, `SELECT * FROM email_contacts WHERE email_normalized = '${email}'`)[0];
const waiting = (db) => rows(db, "SELECT email_normalized FROM email_contacts WHERE resend_deleted_at IS NULL AND (resend_contact_id IS NULL OR resend_synced_at IS NULL OR updated_at > resend_synced_at) ORDER BY 1").map((r) => r.email_normalized);
const sentBodies = (resend) => resend.state.calls.filter((c) => c.method !== "GET").map((c) => c.body);

test("pull: unsubscribes, people added in Resend and blank names come into the database", async () => {
  const { db, resend, run } = setUp([
    { id: "rc-dana", email: "Dana@Example.com", first_name: "Dana", last_name: "O'Brien", unsubscribed: true },
    { id: "rc-lee", email: "lee@example.com", first_name: " Lee ", last_name: "" },
    { id: "rc-new", email: "new@example.com", first_name: "Nia", created_at: "2026-12-21 09:30:00.123456+00" },
    { id: "rc-bad", email: "not an email" },
  ]);
  hold(db, "dana@example.com", { resend_contact_id: "rc-dana", first_name: "Dana", last_name: "O'Brien", subscribed_at: "2026-03-21 10:00:00.991919+00" });
  hold(db, "lee@example.com", { resend_contact_id: "rc-lee", subscribed_at: "2026-03-21 10:00:00.991919+00" });
  await linkPeople(binding(db));
  const people = rows(db, "SELECT count(*) AS n FROM people")[0].n;

  const pulled = await run("resend_pull");
  assert.equal(pulled.ok, true);
  assert.deepEqual(pulled.counts, { contacts: 3, added: 1, unsubscribed: 1, changed: 3, restoring: 0, deletes_waiting: 0, people_linked: 1, people_created: 1 });
  assert.deepEqual(list(db), [
    { email_normalized: "dana@example.com", first_name: "Dana", last_name: "O'Brien", unsubscribed: 1, resend_contact_id: "rc-dana", resend_deleted_at: null },
    { email_normalized: "lee@example.com", first_name: "Lee", last_name: null, unsubscribed: 0, resend_contact_id: "rc-lee", resend_deleted_at: null },
    { email_normalized: "new@example.com", first_name: "Nia", last_name: null, unsubscribed: 0, resend_contact_id: "rc-new", resend_deleted_at: null },
  ]);
  // The person added by hand in Resend is a person here now.
  assert.equal(rows(db, "SELECT count(*) AS n FROM people")[0].n, people + 1);
  assert.deepEqual(rows(db, "SELECT name, email_status, first_seen_at FROM contacts WHERE email = 'new@example.com'"), [{ name: "Nia", email_status: "subscribed", first_seen_at: "2026-12-21T09:30:00Z" }]);
  assert.deepEqual([one(db, "new@example.com").source, one(db, "new@example.com").subscribed_at], ["resend", "2026-12-21T09:30:00.123Z"]);
  // Everything is in step, so nothing waits to be sent back.
  assert.deepEqual(waiting(db), []);

  // A second pull with nothing new writes nothing.
  clock.now = () => NOW + 15 * MINUTE;
  const before = rows(db, "SELECT * FROM email_contacts ORDER BY 1");
  const quiet = await run("resend_pull");
  assert.deepEqual([quiet.counts.contacts, quiet.counts.changed, quiet.counts.added, quiet.counts.unsubscribed], [3, 0, 0, 0]);
  assert.deepEqual(rows(db, "SELECT * FROM email_contacts ORDER BY 1"), before);
  assert.equal(resend.state.calls.every((c) => c.method === "GET"), true);
});

test("an unsubscribe always wins: Resend can never re-subscribe someone the database has unsubscribed", async () => {
  const { db, resend, run } = setUp([{ id: "rc-dana", email: "dana@example.com", first_name: "Dana", unsubscribed: false }]);
  // Unsubscribed here (by staff, say). Resend still shows them subscribed.
  hold(db, "dana@example.com", { resend_contact_id: "rc-dana", first_name: "Dana", unsubscribed: 1 });

  await run("resend_pull");
  assert.equal(one(db, "dana@example.com").unsubscribed, 1);
  // The pull noticed Resend is behind and left the row marked to be sent.
  assert.deepEqual(waiting(db), ["dana@example.com"]);

  const pushed = await run("resend_push");
  assert.deepEqual(pushed.counts, { created: 0, updated: 1, unsubscribes_sent: 1, gone: 0, deleted: 0, failed: 0 });
  assert.equal(resend.state.contacts.get("rc-dana").unsubscribed, true);
  assert.deepEqual(waiting(db), []);

  // Later pulls and pushes change nothing.
  clock.now = () => NOW + 15 * MINUTE;
  await run("resend_pull");
  assert.equal((await run("resend_push")).idle, true);
  assert.deepEqual([one(db, "dana@example.com").unsubscribed, resend.state.contacts.get("rc-dana").unsubscribed], [1, true]);
});

test("an unsubscribe always wins: the database can never re-subscribe someone who unsubscribed in Resend", async () => {
  const { db, resend, run } = setUp([{ id: "rc-lee", email: "lee@example.com", first_name: "Lee", unsubscribed: false }]);
  hold(db, "lee@example.com", { resend_contact_id: "rc-lee", first_name: "Lee" });

  // Lee unsubscribes through an email. Before the next pull sees that, the database
  // row changes (a new last name), which queues a push of a row that says subscribed.
  resend.state.contacts.get("rc-lee").unsubscribed = true;
  db.exec(`UPDATE email_contacts SET last_name = 'Park', updated_at = '${at(1)}' WHERE email_normalized = 'lee@example.com'`);
  assert.deepEqual(waiting(db), ["lee@example.com"]);

  const pushed = await run("resend_push");
  assert.deepEqual([pushed.counts.updated, pushed.counts.unsubscribes_sent], [1, 0]);
  // The update carried the name and said nothing at all about being subscribed.
  assert.deepEqual(sentBodies(resend), [{ first_name: "Lee", last_name: "Park" }]);
  assert.equal(resend.state.contacts.get("rc-lee").unsubscribed, true);

  clock.now = () => NOW + 15 * MINUTE;
  assert.equal((await run("resend_pull")).counts.unsubscribed, 1);
  assert.equal(one(db, "lee@example.com").unsubscribed, 1);

  // The same holds for someone new to the database who is already unsubscribed in
  // Resend under that address.
  resend.add({ id: "rc-ari", email: "ari@example.com", unsubscribed: true });
  hold(db, "ari@example.com", { resend_synced_at: null });
  clock.now = () => NOW + 20 * MINUTE;
  await run("resend_push");
  assert.equal(resend.state.contacts.get("rc-ari").unsubscribed, true);
  clock.now = () => NOW + 30 * MINUTE;
  await run("resend_pull");
  assert.equal(one(db, "ari@example.com").unsubscribed, 1);

  // Across everything this file's sync has ever sent, "unsubscribed: false" never appears.
  assert.equal(sentBodies(resend).some((body) => body && "unsubscribed" in body && body.unsubscribed !== true), false);
});

test("push: new people go to Resend once, and later changes to a name or an unsubscribe follow", async () => {
  const { db, resend, run } = setUp();
  addEvent(db, "ai-holiday-soiree-2026-12-21");
  addGuest(db, { name: "Dana O'Brien", email: "Dana@Example.com" });
  addGuest(db, { name: "Guest", email: "nameless@example.com" });
  await linkPeople(binding(db));
  assert.deepEqual(waiting(db), ["dana@example.com", "nameless@example.com"]);

  const created = await run("resend_push");
  assert.deepEqual(created.counts, { created: 2, updated: 0, unsubscribes_sent: 0, gone: 0, deleted: 0, failed: 0 });
  assert.deepEqual(sentBodies(resend), [{ email: "Dana@Example.com", first_name: "Dana", last_name: "O'Brien" }, { email: "nameless@example.com" }]);
  const dana = one(db, "dana@example.com");
  assert.deepEqual([dana.resend_contact_id, dana.resend_synced_at], [resend.byEmail("dana@example.com").id, at(0)]);
  assert.deepEqual(waiting(db), []);
  assert.equal((await run("resend_push")).idle, true);

  // A corrected name, then an unsubscribe recorded in the database.
  db.exec(`UPDATE email_contacts SET first_name = 'Dána', updated_at = '${at(2)}' WHERE email_normalized = 'dana@example.com'`);
  clock.now = () => NOW + 5 * MINUTE;
  assert.deepEqual((await run("resend_push")).counts, { created: 0, updated: 1, unsubscribes_sent: 0, gone: 0, deleted: 0, failed: 0 });
  assert.equal(resend.byEmail("dana@example.com").first_name, "Dána");

  db.exec(`UPDATE email_contacts SET unsubscribed = 1, updated_at = '${at(6)}' WHERE email_normalized = 'dana@example.com'`);
  clock.now = () => NOW + 10 * MINUTE;
  assert.equal((await run("resend_push")).counts.unsubscribes_sent, 1);
  assert.equal(resend.byEmail("dana@example.com").unsubscribed, true);
  assert.equal(resend.state.contacts.size, 2);

  // A row that changes while it is being sent stays marked and goes out again.
  db.exec(`UPDATE email_contacts SET last_name = 'One', updated_at = '${at(11)}' WHERE email_normalized = 'nameless@example.com'`);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    db.exec(`UPDATE email_contacts SET last_name = 'Two', updated_at = '${at(12)}' WHERE email_normalized = 'nameless@example.com'`);
    return realFetch(...args);
  };
  clock.now = () => NOW + 15 * MINUTE;
  await run("resend_push");
  globalThis.fetch = realFetch;
  assert.deepEqual(waiting(db), ["nameless@example.com"]);
  clock.now = () => NOW + 20 * MINUTE;
  await run("resend_push");
  assert.deepEqual([resend.byEmail("nameless@example.com").last_name, waiting(db)], ["Two", []]);
});

test("push is bounded and paced: twenty a run, two calls a second, the rest at the next tick", async () => {
  const { db, resend, run } = setUp();
  for (let i = 0; i < 45; i++) hold(db, `person${String(i).padStart(2, "0")}@example.com`, { resend_synced_at: null, updated_at: at(-600 + i) });

  const first = await run("resend_push");
  assert.deepEqual([first.counts.created, first.more, first.calls], [20, true, 20]);
  // A pause before every call but the first.
  assert.deepEqual(pauses, Array(19).fill(550));
  assert.ok(first.queries <= 7, `queries: ${first.queries}`);
  const second = await run("resend_push");
  const third = await run("resend_push");
  assert.deepEqual([second.counts.created, second.more, third.counts.created, third.more], [20, true, 5, false]);
  assert.equal(resend.state.contacts.size, 45);
  assert.deepEqual(waiting(db), []);
  // Oldest change first.
  assert.equal(resend.state.calls[0].body.email, "person00@example.com");
});

test("push copes with what Resend says back: already there, refused, gone, and too many requests", async (t) => {
  t.mock.method(console, "error", () => {});
  const { db, resend, run } = setUp([{ id: "rc-there", email: "there@example.com" }, { id: "rc-kept", email: "kept@example.com" }]);
  // Already in Resend though the database has no id for them (an earlier run was cut off).
  hold(db, "there@example.com", { first_name: "Thea", resend_synced_at: null, updated_at: at(-5) });
  // An address Resend will not take.
  hold(db, "refuse@example.com", { resend_synced_at: null, updated_at: at(-4) });
  // Deleted in Resend since we last looked.
  hold(db, "gone@example.com", { resend_contact_id: "rc-gone", first_name: "Gil", resend_synced_at: null, updated_at: at(-3) });
  hold(db, "fine@example.com", { resend_synced_at: null, updated_at: at(-2) });

  const result = await run("resend_push");
  assert.deepEqual(result.counts, { created: 1, updated: 1, unsubscribes_sent: 0, gone: 1, deleted: 0, failed: 1 });
  assert.deepEqual([result.ok, result.error], [false, "resend push: HTTP 422 validation_error"]);
  // Found by address and brought up to date, not duplicated.
  assert.deepEqual([one(db, "there@example.com").resend_contact_id, resend.state.contacts.get("rc-there").first_name], ["rc-there", "Thea"]);
  // Its old id is let go, and it waits to be put back.
  assert.deepEqual([one(db, "gone@example.com").resend_contact_id, one(db, "gone@example.com").resend_deleted_at, waiting(db)], [null, null, ["gone@example.com", "refuse@example.com"]]);
  assert.equal(resend.byEmail("gone@example.com"), undefined);
  assert.notEqual(one(db, "fine@example.com").resend_contact_id, null);

  // The next push puts it back, with its name. The refused address is set aside for a
  // day so it cannot hold up everyone else.
  clock.now = () => NOW + 2 * MINUTE;
  assert.deepEqual((await run("resend_push")).counts, { created: 1, updated: 0, unsubscribes_sent: 0, gone: 0, deleted: 0, failed: 0 });
  assert.equal(resend.byEmail("gone@example.com").first_name, "Gil");
  clock.now = () => NOW + 4 * MINUTE;
  assert.equal((await run("resend_push")).idle, true);
  clock.now = () => NOW + 25 * 60 * MINUTE;
  const retried = await run("resend_push");
  assert.deepEqual([retried.counts.failed, retried.calls], [1, 1]);

  // Resend may also answer "already exists" by handing back the contact it has.
  resend.state.onDuplicate = "return";
  hold(db, "kept@example.com", { resend_synced_at: null });
  clock.now = () => NOW + 26 * 60 * MINUTE;
  await run("resend_push");
  assert.equal(one(db, "kept@example.com").resend_contact_id, "rc-kept");
  assert.equal(resend.state.contacts.size, 4);

  // Too many requests: stop, keep what was done, carry on later.
  for (let i = 0; i < 6; i++) hold(db, `late${i}@example.com`, { resend_synced_at: null, updated_at: at(26 * 60 + i) });
  resend.state.limitAfter = resend.state.calls.length + 3;
  clock.now = () => NOW + 27 * 60 * MINUTE;
  const limited = await run("resend_push");
  assert.deepEqual([limited.ok, limited.counts.created, limited.more], [true, 3, true]);
  // Limited before anything could be sent: that run is a failure.
  const stuck = await run("resend_push");
  assert.deepEqual([stuck.ok, stuck.error], [false, "resend push: HTTP 429 rate limited before anything was sent"]);
  resend.state.limitAfter = Infinity;
  clock.now = () => NOW + 28 * 60 * MINUTE;
  assert.equal((await run("resend_push")).counts.created, 3);
});

test("deleting a contact in Resend deletes nothing here: the contact is put back, unsubscribed if it was", async () => {
  const contacts = Array.from({ length: 10 }, (_, i) => ({ id: `rc-${i}`, email: `person${i}@example.com`, first_name: `P${i}`, unsubscribed: i === 4 }));
  const { db, resend, run } = setUp(contacts);
  for (const c of contacts) hold(db, c.email, { resend_contact_id: c.id, first_name: c.first_name, unsubscribed: c.unsubscribed ? 1 : 0 });
  await linkPeople(binding(db));

  resend.state.contacts.delete("rc-3");
  resend.state.contacts.delete("rc-4");
  const pulled = await run("resend_pull");
  assert.equal(pulled.counts.restoring, 2);
  // Still here, still the same people, and waiting to go back.
  assert.deepEqual([rows(db, "SELECT count(*) AS n FROM email_contacts")[0].n, rows(db, "SELECT count(*) AS n FROM people")[0].n], [10, 10]);
  assert.deepEqual(rows(db, "SELECT email, email_status FROM contacts WHERE email IN ('person3@example.com', 'person4@example.com') ORDER BY 1"), [{ email: "person3@example.com", email_status: "subscribed" }, { email: "person4@example.com", email_status: "unsubscribed" }]);
  assert.deepEqual(waiting(db), ["person3@example.com", "person4@example.com"]);

  clock.now = () => NOW + 5 * MINUTE;
  assert.deepEqual((await run("resend_push")).counts, { created: 2, updated: 0, unsubscribes_sent: 1, gone: 0, deleted: 0, failed: 0 });
  assert.equal(resend.state.contacts.size, 10);
  // Back as they were: the name, and the unsubscribe of the one who had unsubscribed.
  assert.deepEqual([resend.byEmail("person3@example.com").first_name, resend.byEmail("person3@example.com").unsubscribed, resend.byEmail("person4@example.com").unsubscribed], ["P3", false, true]);
  assert.deepEqual([one(db, "person3@example.com").resend_contact_id, waiting(db)], [resend.byEmail("person3@example.com").id, []]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE resend_deleted_at IS NOT NULL")[0].n, 0);

  // Resend answers with a nearly empty list. Nobody is sent again on the strength of it.
  const saved = new Map(resend.state.contacts);
  for (const id of [...resend.state.contacts.keys()].slice(2)) resend.state.contacts.delete(id);
  clock.now = () => NOW + 20 * MINUTE;
  assert.equal((await run("resend_pull")).counts.restoring, 0);
  assert.deepEqual(waiting(db), []);
  for (const [id, c] of saved) resend.state.contacts.set(id, c);

  // Quiet again: a pull and a push with nothing to do.
  clock.now = () => NOW + 40 * MINUTE;
  assert.deepEqual([(await run("resend_pull")).counts.restoring, (await run("resend_push")).idle], [0, true]);
});

test("pull reads a large audience a bounded amount per run, and only judges deletions on a full read", async () => {
  const contacts = Array.from({ length: 1300 }, (_, i) => ({ id: `rc-${String(i).padStart(4, "0")}`, email: `person${i}@example.com` }));
  const { db, resend, run } = setUp(contacts);
  // In the database but no longer in Resend.
  hold(db, "deleted@example.com", { resend_contact_id: "rc-deleted" });

  const first = await run("resend_pull");
  assert.deepEqual([first.counts.contacts, first.counts.restoring, first.more, first.calls], [1200, 0, true, 12]);
  assert.deepEqual(pauses, Array(11).fill(550));
  assert.ok(first.queries <= 15, `queries: ${first.queries}`);
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts")[0].n, 1201);

  const second = await run("resend_pull");
  assert.deepEqual([second.counts.contacts, second.counts.restoring, second.more], [100, 1, false]);
  // Each run gives at most 400 new contacts a person. The people run does the rest.
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE person_id IS NOT NULL")[0].n, 800);
  // The second run has linked everyone. It still has more to do: the People list's
  // index is being built, a hundred people a run.
  const [third, fourth] = [await run("people"), await run("people")];
  assert.deepEqual([third.counts.linked, third.more, fourth.counts.linked, fourth.more], [300, true, 201, true]);
  // All 1,300, and the one deleted in Resend, who is still a person.
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE person_id IS NOT NULL")[0].n, 1301);
  assert.deepEqual(JSON.parse(rows(db, "SELECT cursor FROM sync_state WHERE source = 'resend_pull'")[0].cursor), {});
  // The next read is due a quarter of an hour later.
  assert.equal(rows(db, "SELECT next_due_at FROM sync_state WHERE source = 'resend_pull'")[0].next_due_at, at(15));
  assert.equal(resend.state.calls.every((c) => c.method === "GET"), true);
});

test("only the one audience is ever called, and failures are recorded without anyone's details", async (t) => {
  t.mock.method(console, "error", () => {});
  const { db, resend, net, run } = setUp([{ id: "rc-dana", email: "dana@example.com", first_name: "Dana" }]);
  hold(db, "new@example.com", { first_name: "Nia", resend_synced_at: null });
  await run("resend_pull");
  await run("resend_push");
  db.exec(`UPDATE email_contacts SET unsubscribed = 1, updated_at = '${at(1)}'`);
  clock.now = () => NOW + 5 * MINUTE;
  await run("resend_push");

  assert.deepEqual(resend.state.strays, []);
  assert.ok(net.calls.length >= 4);
  for (const c of net.calls) assert.ok(new URL(c.url).pathname.startsWith(`/audiences/${AUDIENCE}/contacts`), c.url);
  // The key travels in the Authorization header only.
  for (const c of net.calls) assert.equal(c.url.includes(RESEND_KEY) || String(c.init.body ?? "").includes(RESEND_KEY), false);

  // A wrong key, a missing key, and Resend being down.
  clock.now = () => NOW + 30 * MINUTE;
  const denied = await run("resend_pull", { env: { RESEND_API_KEY: "re_wrong" } });
  assert.deepEqual([denied.ok, denied.error], [false, "resend contacts: HTTP 401 missing_api_key"]);
  assert.equal((await run("resend_pull", { env: { RESEND_API_KEY: "" } })).error, "resend: RESEND_API_KEY is not set");
  assert.equal((await run("resend_push", { env: { RESEND_API_KEY: "" } })).error, "resend: RESEND_API_KEY is not set");
  resend.state.fail.GET = 500;
  assert.equal((await run("resend_pull")).error, "resend contacts: HTTP 500 internal_server_error");
  resend.state.limitAfter = 0;
  delete resend.state.fail.GET;
  assert.equal((await run("resend_pull")).error, "resend contacts: HTTP 429 rate limited before anything was read");

  const recorded = JSON.stringify([rows(db, "SELECT * FROM sync_runs"), rows(db, "SELECT source, last_error, warning FROM sync_state")]);
  for (const detail of ["dana", "Dana", "Nia", "example.com", RESEND_KEY, "re_wrong"]) assert.equal(recorded.includes(detail), false, detail);
  // Nothing in the database was disturbed by the failed runs.
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts WHERE resend_deleted_at IS NOT NULL")[0].n, 0);
});

test("finding who is waiting to go to Resend uses its index", () => {
  const db = openDb();
  const plan = rows(db, "EXPLAIN QUERY PLAN SELECT email_normalized FROM email_contacts WHERE resend_deleted_at IS NULL AND (resend_contact_id IS NULL OR resend_synced_at IS NULL OR updated_at > resend_synced_at) AND email_normalized NOT IN (SELECT value FROM json_each('[]')) ORDER BY updated_at, email_normalized LIMIT 20");
  assert.match(JSON.stringify(plan), /email_contacts_to_push/);
});
