// The CRM's side of the Worker: the People list, a person's record and timeline, and
// the changes a master login can make to a person. The real Worker code runs against
// a SQLite-backed D1 binding. Everyone here is made up; nothing reaches the network.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clock } from "../worker/http.ts";
import { linkPeople } from "../worker/identity.ts";
import { runSource } from "../worker/sync.ts";
import { RESEND_KEY, fakeResend } from "./fakes.mjs";
import { EVENT, PAST_EVENT, STORE, addGuest, addSubmission, binding, buildPeople, callAdmin, compoundTerms, crmDb, personId, router, rows, valid } from "./helpers.mjs";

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

const people = async (db, login, query = "") => (await callAdmin(db, `/admin/crm/people${query}`, { login }))[1];
const names = (list) => list.people.map((p) => p.name);
const post = (db, login, path, body = {}) => callAdmin(db, `/admin/crm${path}`, { method: "POST", login, body });
const auditOf = (db, action) => rows(db, `SELECT actor_kind, actor_label, via, action, person_id, event_id, detail FROM audit_log WHERE action = '${action}' ORDER BY at, id`).map((r) => ({ ...r, detail: JSON.parse(r.detail) }));

const submit = (db, values) => addSubmission(db, values, new Date(clock.now()).toISOString());

test("the People list is one row per person, with what the list shows", async () => {
  const { db, master } = await crmDb();
  const list = await people(db, master.id);
  // Eight RSVP rows on tonight's event and one on an earlier one are seven people.
  assert.deepEqual(names(list), ["Casey Diaz", "Jordan Smith", "Morgan Hall", "Robin  Vale", "Sam Lee", "Taylor Reed", "Taylor Reed"]);
  assert.deepEqual([list.total, list.totalCapped, list.sort, list.next, list.previous], [7, false, "name", null, null]);

  const jordan = list.people[1];
  assert.deepEqual(
    { ...jordan, id: null, firstSeenAt: null, lastSeenAt: null },
    { id: null, name: "Jordan Smith", email: "jordan@example.com", emails: ["jordan@example.com"], emailStatus: "subscribed", eventsRsvped: 1, eventsGoing: 1, eventsAttended: 0, eventsJoined: 1, submissionCount: 0, submissionKinds: [], tags: [], firstSeenAt: null, lastSeenAt: null },
  );
  assert.match(jordan.id, /^[0-9a-f-]{36}$/);
  // Sam said going to two events. Robin gave no email, so is on no list.
  const sam = list.people.find((p) => p.name === "Sam Lee");
  const robin = list.people.find((p) => p.name === "Robin  Vale");
  assert.deepEqual([sam.eventsRsvped, sam.eventsJoined, robin.email, robin.emailStatus], [2, 2, null, "none"]);
});

test("search matches the start of a word in a name or of an email, whatever its case or accents", async () => {
  const { db, master } = await crmDb();
  addGuest(db, { name: "Zoë O'Brien-Soirée", email: "zoe.obrien@acme.example" });
  await buildPeople(db);
  const found = async (q) => names(await people(db, master.id, `?q=${encodeURIComponent(q)}`));

  assert.deepEqual(await found("jor"), ["Jordan Smith"]);
  assert.deepEqual(await found("SMITH"), ["Jordan Smith"]);
  assert.deepEqual(await found("jordan smi"), ["Jordan Smith"]);
  assert.deepEqual(await found("taylor"), ["Taylor Reed", "Taylor Reed"]);
  assert.deepEqual(await found("taylor.two@"), ["Taylor Reed"]);
  assert.deepEqual(await found("company.com"), ["Sam Lee"]);
  assert.deepEqual(await found("sam@company.com"), ["Sam Lee"]);
  // Accents fold, and the pieces of a hyphenated or apostrophed name are found too.
  assert.deepEqual(await found("zoe"), ["Zoë O'Brien-Soirée"]);
  assert.deepEqual(await found("soiree"), ["Zoë O'Brien-Soirée"]);
  assert.deepEqual(await found("brien"), ["Zoë O'Brien-Soirée"]);
  assert.deepEqual(await found("o'brien"), ["Zoë O'Brien-Soirée"]);
  assert.deepEqual(await found("acme"), ["Zoë O'Brien-Soirée"]);
  // Every word has to match, the middle of a word does not, and SQL is only text.
  assert.deepEqual(await found("jordan lee"), []);
  assert.deepEqual(await found("ordan"), []);
  assert.deepEqual(await found("' OR 1=1 --"), []);
  assert.deepEqual(await found("%"), (await found("")));
  // One letter would match too many people to be a search, so it is not one.
  assert.equal((await found("j")).length, 8);
});

test("filters: email status, attended, an event, a website form, returning guests and tags, alone and together", async () => {
  const { db, guests, master, door } = await crmDb();
  const sam = personId(db, "sam@company.com");
  const casey = personId(db, "casey@example.com");
  // Sam is checked in tonight, Casey sent the showcase form, and Morgan unsubscribed.
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.sam.id } });
  await submit(db, valid.showcase);
  // As a pull from Resend records it: the flag, and the moment it changed.
  db.prepare("UPDATE email_contacts SET unsubscribed = 1, updated_at = ? WHERE email_normalized = 'morgan@example.com'").run(new Date(NOW + 1000).toISOString());
  clock.now = () => NOW + 60_000;
  await post(db, master.id, `/people/${casey}/tags`, { tag: "Speaker" });
  await buildPeople(db);
  const found = async (query) => names(await people(db, master.id, query));

  assert.deepEqual(await found("?status=unsubscribed"), ["Morgan Hall"]);
  assert.deepEqual(await found("?status=none"), ["Robin  Vale"]);
  assert.equal((await found("?status=subscribed")).length, 5);
  assert.deepEqual(await found("?attended=1"), ["Sam Lee"]);
  assert.deepEqual(await found("?returning=1"), ["Sam Lee"]);
  assert.deepEqual(await found(`?event=${PAST_EVENT}`), ["Sam Lee"]);
  assert.equal((await found(`?event=${EVENT}`)).length, 7);
  // Casey declined, so is connected to the event but did not RSVP to it.
  assert.equal((await found(`?event=${EVENT}&eventMode=rsvped`)).includes("Casey Diaz"), false);
  assert.equal((await found(`?event=${EVENT}&eventMode=rsvped`)).length, 6);
  assert.deepEqual(await found(`?event=${EVENT}&eventMode=attended`), ["Sam Lee"]);
  assert.deepEqual(await found("?form=showcase"), ["Casey Diaz"]);
  assert.deepEqual(await found("?form=talent"), []);
  assert.deepEqual(await found("?tag=speaker"), ["Casey Diaz"]);
  assert.deepEqual(await found(`?event=${EVENT}&status=subscribed&q=sa`), ["Sam Lee"]);
  assert.deepEqual(await found(`?attended=1&form=showcase`), []);
  // A filter value that is not one is ignored, never run.
  assert.equal((await found("?status=everyone&event=Not%20A%20Slug&form=DROP%20TABLE")).length, 7);
  assert.deepEqual([sam, casey].map((id) => typeof id), ["string", "string"]);
});

test("a long list is read a page at a time, forwards and back, in any order, without missing or repeating anyone", async () => {
  const { db, master } = await crmDb();
  for (let n = 0; n < 130; n++) addGuest(db, { name: `Guest ${String(n % 40).padStart(2, "0")} Person`, email: `bulk${n}@example.com`, registered_at: new Date(NOW - n * 3_600_000).toISOString() });
  await buildPeople(db);

  for (const sort of ["name", "recent", "newest", "events"]) {
    const seen = [];
    const pages = [];
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      const list = await people(db, master.id, `?sort=${sort}&limit=50${cursor ? `&cursor=${cursor}` : ""}`);
      pages.push(list);
      seen.push(...list.people.map((p) => p.id));
      if (!list.next) break;
      cursor = list.next;
    }
    assert.deepEqual([pages.length, seen.length, new Set(seen).size, pages[0].total], [3, 137, 137, 137], sort);
    assert.deepEqual([pages[0].previous, pages[2].next], [null, null], sort);
    // Back from the last page is the middle page again, and back again is the first.
    const back = await people(db, master.id, `?sort=${sort}&limit=50&cursor=${pages[2].previous}`);
    assert.deepEqual(back.people.map((p) => p.id), pages[1].people.map((p) => p.id), sort);
    const first = await people(db, master.id, `?sort=${sort}&limit=50&cursor=${back.previous}`);
    assert.deepEqual([first.people.map((p) => p.id), first.previous], [pages[0].people.map((p) => p.id), null], sort);
    assert.equal(typeof first.next, "string");
  }
  const byName = (await people(db, master.id, "?sort=name&limit=100")).people.map((p) => p.name.toLowerCase());
  assert.deepEqual(byName, [...byName].sort());
  const recent = (await people(db, master.id, "?sort=recent&limit=100")).people.map((p) => p.lastSeenAt);
  assert.deepEqual(recent, [...recent].sort().reverse());
  // A cursor that is not one, or belongs to another order, starts from the top.
  assert.equal((await people(db, master.id, "?cursor=nonsense&limit=5")).people.length, 5);
  assert.equal((await people(db, master.id, "?limit=100000")).people.length, 100);
});

test("a page of people costs the same few queries however many people there are, and the count stops at a thousand", async () => {
  const { db, master } = await crmDb();
  // Twelve hundred people, written straight into the index.
  const insert = db.prepare("INSERT INTO person_index (person_id, name, name_key, email, email_status, refreshed_at) VALUES (?, ?, ?, ?, 'subscribed', ?)");
  for (let n = 0; n < 1200; n++) insert.run(crypto.randomUUID(), `Person ${String(n).padStart(4, "0")}`, `person ${String(n).padStart(4, "0")}`, `p${n}@example.com`, "2026-12-01T00:00:00.000Z");

  const tally = { queries: 0 };
  const worker = (await import("../worker/index.ts")).default;
  const res = await worker.fetch(new Request("https://worker.test.invalid/admin/crm/people?sort=recent", { headers: { Authorization: `Bearer ${STORE.token}`, "X-Admin-Login": master.id } }), { DB: binding(db, tally), SUBMISSIONS_TOKEN: STORE.token });
  const list = await res.json();
  assert.deepEqual([list.people.length, list.total, list.totalCapped, typeof list.next], [50, 1000, true, "string"]);
  // The login, the page and the count.
  assert.ok(tally.queries <= 3, `queries: ${tally.queries}`);
});

test("a person's record: who they are, and one timeline of everything known, newest first", async () => {
  const { db, guests, master, door } = await crmDb();
  const id = personId(db, "jordan@example.com");
  await submit(db, valid.talent);
  clock.now = () => NOW + 60_000;
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.jordan.id } });
  clock.now = () => NOW + 120_000;
  await post(db, master.id, `/people/${id}/notes`, { body: "Met at the door. Wants to demo in January." });

  const [status, record] = await callAdmin(db, `/admin/crm/people/${id}`, { login: master.id });
  assert.equal(status, 200);
  assert.deepEqual(
    { ...record.person, firstSeenAt: null, lastSeenAt: null },
    { id, name: "Jordan Smith", email: "jordan@example.com", emails: ["jordan@example.com"], emailStatus: "subscribed", eventsRsvped: 1, eventsGoing: 1, eventsAttended: 1, eventsJoined: 1, submissionCount: 1, submissionKinds: ["talent"], tags: [], firstSeenAt: null, lastSeenAt: null, correctedName: false, partifulAccounts: 0, createdAt: record.person.createdAt, mergedCount: 0, addresses: [{ email: "jordan@example.com", status: "subscribed" }] },
  );
  assert.deepEqual(record.notes.map((n) => [n.body, n.by]), [["Met at the door. Wants to demo in January.", "Aki"]]);
  assert.deepEqual([record.timelineTruncated, record.mergedFrom], [false, null]);

  // Newest first: the note, the arrival, the form, joining the email list, the RSVPs.
  assert.deepEqual(record.timeline.map((e) => e.type), ["note", "check_in", "submission", "email_list", "rsvp", "rsvp"]);
  const times = record.timeline.map((e) => e.at);
  assert.deepEqual(times, [...times].sort().reverse());
  const [note, arrival, form, list, ...rsvps] = record.timeline;
  assert.deepEqual([note.body, note.by], ["Met at the door. Wants to demo in January.", "Aki"]);
  // The arrival says which login checked them in.
  assert.deepEqual({ ...arrival, at: null }, { type: "check_in", at: null, eventId: EVENT, eventTitle: "AI Holiday Soirée", method: "staff", partySize: 2, walkIn: false, by: "Door tablet 1" });
  assert.deepEqual([form.kind, form.label, form.answers.level, form.answers.skills], ["talent", "Talent network", "A few years", ["Development", "Other: Robotics"]]);
  assert.deepEqual([list.change, list.email], ["joined", "jordan@example.com"]);
  // Each RSVP with its platform, status, party and their answers to that event's questions.
  const partiful = rsvps.find((r) => r.source === "partiful");
  assert.deepEqual({ ...partiful, at: null }, { type: "rsvp", at: null, eventId: EVENT, eventTitle: "AI Holiday Soirée", eventStartsAt: "2026-12-21T22:30:00.000Z", source: "partiful", status: "going", partySize: 2, answers: [{ question: "What are you building?", answer: "A door app" }], note: null });
  assert.deepEqual(rsvps.map((r) => r.source).sort(), ["eventbrite", "partiful"]);

  assert.equal((await callAdmin(db, `/admin/crm/people/${crypto.randomUUID()}`, { login: master.id }))[0], 404);
  assert.equal((await callAdmin(db, "/admin/crm/people/not-an-id", { login: master.id }))[0], 404);
});

test("correcting a name wins over every source, is found by search, and goes to the email list", async () => {
  const { db, master } = await crmDb();
  const id = personId(db, "jordan@example.com");
  db.prepare("UPDATE email_contacts SET resend_contact_id = 'rc-1', resend_synced_at = ? WHERE email_normalized = 'jordan@example.com'").run(new Date(NOW).toISOString());
  clock.now = () => NOW + 60_000;

  assert.deepEqual(await post(db, master.id, `/people/${id}/name`, { name: "  Jordan   Avery Smith-Lee " }), [200, { ok: true, personId: id, name: "Jordan Avery Smith-Lee" }]);
  assert.deepEqual(names(await people(db, master.id, "?q=avery")), ["Jordan Avery Smith-Lee"]);
  const [, record] = await callAdmin(db, `/admin/crm/people/${id}`, { login: master.id });
  assert.deepEqual([record.person.name, record.person.correctedName], ["Jordan Avery Smith-Lee", true]);
  // A later RSVP under another spelling does not change it back.
  addGuest(db, { event_id: PAST_EVENT, name: "J. Smith", email: "jordan@example.com", registered_at: new Date(NOW + 3_600_000).toISOString(), last_synced_at: new Date(NOW + 3_600_000).toISOString() });
  clock.now = () => NOW + 2 * 3_600_000;
  await buildPeople(db);
  assert.deepEqual(names(await people(db, master.id, "?q=jordan")), ["Jordan Avery Smith-Lee"]);

  // The email list has the new name and is waiting to be sent to Resend.
  assert.deepEqual(rows(db, "SELECT first_name, last_name, updated_at > resend_synced_at AS waiting FROM email_contacts WHERE email_normalized = 'jordan@example.com'"), [{ first_name: "Jordan", last_name: "Avery Smith-Lee", waiting: 1 }]);
  assert.deepEqual(auditOf(db, "person.rename"), [{ actor_kind: "login", actor_label: "Aki", via: "portal", action: "person.rename", person_id: id, event_id: null, detail: { from: "Jordan Smith", to: "Jordan Avery Smith-Lee" } }]);
  assert.equal(record.timeline.some((e) => e.type === "change" && e.action === "person.rename" && e.by === "Aki" && e.detail.to === "Jordan Avery Smith-Lee"), true);

  for (const name of ["", "   ", "x".repeat(201), 7, null, ["Jordan"]]) assert.equal((await post(db, master.id, `/people/${id}/name`, { name }))[0], 400, String(name).slice(0, 10));
  assert.equal((await post(db, master.id, `/people/${crypto.randomUUID()}/name`, { name: "Nobody" }))[0], 404);
  assert.equal(auditOf(db, "person.rename").length, 1);
});

test("notes and tags are kept with who added them, and a tag is added or removed once", async () => {
  const { db, master } = await crmDb();
  const id = personId(db, "sam@company.com");
  const [, noted] = await post(db, master.id, `/people/${id}/notes`, { body: "  Offered their office for a workshop.\nFollow up in January.  " });
  assert.equal(noted.ok, true);
  assert.deepEqual(rows(db, "SELECT person_id, body, actor_kind, actor_id, actor_label FROM person_notes"), [{ person_id: id, body: "Offered their office for a workshop.\nFollow up in January.", actor_kind: "login", actor_id: master.id, actor_label: "Aki" }]);
  for (const body of ["", "  ", "x".repeat(4001), 5, null]) assert.equal((await post(db, master.id, `/people/${id}/notes`, { body }))[0], 400);

  assert.deepEqual((await post(db, master.id, `/people/${id}/tags`, { tag: "  Sponsor   Lead " }))[1], { ok: true, personId: id, tag: "sponsor lead", changed: true });
  assert.deepEqual((await post(db, master.id, `/people/${id}/tags`, { tag: "SPONSOR LEAD" }))[1].changed, false);
  await post(db, master.id, `/people/${id}/tags`, { tag: "host" });
  assert.deepEqual((await people(db, master.id, "?q=sam")).people[0].tags, ["host", "sponsor lead"]);
  assert.deepEqual((await post(db, master.id, `/people/${id}/tags`, { tag: "host", remove: true }))[1].changed, true);
  assert.deepEqual((await post(db, master.id, `/people/${id}/tags`, { tag: "host", remove: true }))[1].changed, false);
  assert.deepEqual((await people(db, master.id, "?q=sam")).people[0].tags, ["sponsor lead"]);
  for (const tag of ["", "x".repeat(41), "<script>", "a,b", 9, null]) assert.equal((await post(db, master.id, `/people/${id}/tags`, { tag }))[0], 400, String(tag));

  // One line in the audit trail for each change that happened, and none for the rest.
  assert.deepEqual(rows(db, "SELECT action, actor_label, json_extract(detail, '$.tag') AS tag FROM audit_log ORDER BY at, rowid"), [
    { action: "person.note", actor_label: "Aki", tag: null },
    { action: "person.tag_add", actor_label: "Aki", tag: "sponsor lead" },
    { action: "person.tag_add", actor_label: "Aki", tag: "host" },
    { action: "person.tag_remove", actor_label: "Aki", tag: "host" },
  ]);
  const [, record] = await callAdmin(db, `/admin/crm/people/${id}`, { login: master.id });
  assert.deepEqual(record.timeline.filter((e) => e.type === "change").map((e) => [e.action, e.by, e.via, e.detail.tag]), [["person.tag_remove", "Aki", "portal", "host"], ["person.tag_add", "Aki", "portal", "host"], ["person.tag_add", "Aki", "portal", "sponsor lead"]]);
});

test("unsubscribing reaches the email list and Resend, and nothing can undo it", async () => {
  const { db, master } = await crmDb();
  const resend = fakeResend([{ id: "rc-sam", email: "sam@company.com", first_name: "Sam", last_name: "Lee" }]);
  globalThis.fetch = router(resend.handlers).fetch;
  const env = { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, RESEND_API_KEY: RESEND_KEY };
  const id = personId(db, "sam@company.com");
  // Sam has a second address, and both are in step with Resend before the change.
  db.prepare("INSERT INTO person_identities (kind, value, person_id, created_at) VALUES ('email', 'sam.lee@home.example', ?, ?)").run(id, new Date(NOW).toISOString());
  db.prepare("UPDATE email_contacts SET resend_contact_id = 'rc-sam', resend_synced_at = updated_at WHERE email_normalized = 'sam@company.com'").run();
  const sam = () => rows(db, "SELECT email_normalized, unsubscribed, source FROM email_contacts WHERE person_id = ? ORDER BY 1".replace("?", `'${id}'`));
  assert.deepEqual(sam(), [{ email_normalized: "sam@company.com", unsubscribed: 0, source: "partiful" }]);

  clock.now = () => NOW + 60_000;
  assert.deepEqual(await post(db, master.id, `/people/${id}/unsubscribe`), [200, { ok: true, personId: id, addresses: 2, alreadyUnsubscribed: false }]);
  // Both addresses, including the one that was not on the list yet.
  assert.deepEqual(sam(), [{ email_normalized: "sam.lee@home.example", unsubscribed: 1, source: "portal" }, { email_normalized: "sam@company.com", unsubscribed: 1, source: "partiful" }]);
  assert.equal((await people(db, master.id, "?status=unsubscribed")).people[0].name, "Sam Lee");
  assert.deepEqual(auditOf(db, "person.unsubscribe"), [{ actor_kind: "login", actor_label: "Aki", via: "portal", action: "person.unsubscribe", person_id: id, event_id: null, detail: { addresses: 2 } }]);

  // The existing sync carries it to Resend.
  clock.now = () => NOW + 5 * 60_000;
  let pushed = await runSource(env, "resend_push", { startedBy: "cron" });
  for (let n = 0; pushed.more && n < 5; n++) pushed = await runSource(env, "resend_push", { startedBy: "cron" });
  assert.equal(resend.byEmail("sam@company.com").unsubscribed, true);
  assert.equal(resend.byEmail("sam.lee@home.example").unsubscribed, true);

  // Resend saying subscribed again, a pull, a push, relinking and the daily tidy all
  // leave it unsubscribed, here and there.
  resend.byEmail("sam@company.com").unsubscribed = false;
  clock.now = () => NOW + 30 * 60_000;
  await runSource(env, "resend_pull", { startedBy: "cron", force: true });
  assert.deepEqual(sam().map((r) => r.unsubscribed), [1, 1]);
  await runSource(env, "resend_push", { startedBy: "cron", force: true });
  assert.equal(resend.byEmail("sam@company.com").unsubscribed, true);
  addGuest(db, { event_id: PAST_EVENT, name: "Sam Lee", email: "sam.lee@home.example", source: "eventbrite" });
  await linkPeople(binding(db));
  await runSource(env, "people", { startedBy: "manual", force: true });
  assert.deepEqual(sam().map((r) => r.unsubscribed), [1, 1]);
  assert.equal(JSON.stringify(resend.state.calls.map((c) => c.body)).includes('"unsubscribed":false'), false);

  // Each address says where it stands.
  assert.deepEqual((await callAdmin(db, `/admin/crm/people/${id}`, { login: master.id }))[1].person.addresses.map((a) => [a.email, a.status]).sort(), [["sam.lee@home.example", "unsubscribed"], ["sam@company.com", "unsubscribed"]]);
  // Asking again changes nothing and records nothing.
  assert.deepEqual((await post(db, master.id, `/people/${id}/unsubscribe`))[1], { ok: true, personId: id, addresses: 0, alreadyUnsubscribed: true });
  assert.equal(auditOf(db, "person.unsubscribe").length, 1);
  // Someone with no email has nothing to unsubscribe.
  const robin = rows(db, "SELECT person_id FROM registrations WHERE name = 'Robin  Vale'")[0].person_id;
  assert.equal((await post(db, master.id, `/people/${robin}/unsubscribe`))[0], 409);
  assert.equal((await post(db, master.id, `/people/${crypto.randomUUID()}/unsubscribe`))[0], 404);
});

test("merging two records keeps every link, on the older record, and the other id still finds it", async () => {
  const { db, guests, master, door } = await crmDb();
  const one = personId(db, "taylor.one@example.com");
  const two = personId(db, "taylor.two@example.com");
  // Make `two` the older record, so it is the one that carries on.
  db.prepare("UPDATE people SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(two);
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.taylorOne.id } });
  await submit(db, { ...valid.speak, email: "taylor.one@example.com", name: "Taylor Reed" });
  await post(db, master.id, `/people/${one}/notes`, { body: "Speaks about agents." });
  await post(db, master.id, `/people/${one}/tags`, { tag: "speaker" });
  await post(db, master.id, `/people/${two}/tags`, { tag: "speaker" });
  await post(db, master.id, `/people/${two}/tags`, { tag: "volunteer" });
  await post(db, master.id, `/people/${one}/name`, { name: "Taylor J. Reed" });
  const before = (table) => rows(db, `SELECT count(*) AS n FROM ${table} WHERE person_id IN ('${one}', '${two}')`)[0].n;
  const counts = { registrations: before("registrations"), check_ins: before("check_ins"), submissions: before("submissions"), email_contacts: before("email_contacts"), person_identities: before("person_identities"), person_notes: before("person_notes"), audit_log: before("audit_log") };
  assert.deepEqual(counts, { registrations: 2, check_ins: 1, submissions: 1, email_contacts: 2, person_identities: 2, person_notes: 1, audit_log: 6 });

  clock.now = () => NOW + 60_000;
  assert.deepEqual(await post(db, master.id, `/people/${one}/merge`, { otherId: two }), [200, { ok: true, personId: two, mergedId: one }]);

  // Everything is on the record that carries on, and nothing was deleted.
  for (const [table, n] of Object.entries(counts)) {
    assert.equal(rows(db, `SELECT count(*) AS n FROM ${table} WHERE person_id = '${two}'`)[0].n, table === "audit_log" ? n + 1 : n, table);
    assert.equal(rows(db, `SELECT count(*) AS n FROM ${table} WHERE person_id = '${one}'`)[0].n, 0, table);
  }
  assert.deepEqual(rows(db, `SELECT merged_into, merged_at FROM people WHERE id = '${one}'`), [{ merged_into: two, merged_at: new Date(NOW + 60_000).toISOString() }]);
  assert.deepEqual(rows(db, `SELECT tag FROM person_tags WHERE person_id = '${two}' ORDER BY 1`).map((r) => r.tag), ["speaker", "volunteer"]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM person_tags")[0].n, 2);

  // One row in the list, with both emails and the corrected name; the old id finds it.
  const list = await people(db, master.id, "?q=taylor");
  assert.deepEqual(list.people.map((p) => [p.id, p.name, p.emails.sort(), p.eventsAttended, p.submissionCount, p.tags]), [[two, "Taylor J. Reed", ["taylor.one@example.com", "taylor.two@example.com"], 1, 1, ["speaker", "volunteer"]]]);
  // One of the two was unsubscribed before the merge: the record says which address,
  // and the other can still be unsubscribed.
  db.prepare("UPDATE email_contacts SET unsubscribed = 1 WHERE email_normalized = 'taylor.one@example.com'").run();
  const [, old] = await callAdmin(db, `/admin/crm/people/${one}`, { login: master.id });
  assert.deepEqual(old.person.addresses.map((a) => [a.email, a.status]).sort(), [["taylor.one@example.com", "unsubscribed"], ["taylor.two@example.com", "subscribed"]]);
  assert.deepEqual((await post(db, master.id, `/people/${two}/unsubscribe`))[1].addresses, 1);
  assert.deepEqual([old.person.id, old.mergedFrom, old.person.mergedCount], [two, one, 1]);
  assert.equal(old.timeline.some((e) => e.type === "change" && e.action === "person.merge" && e.detail.mergedId === one), true);
  assert.deepEqual(old.notes.map((n) => n.body), ["Speaks about agents."]);
  assert.deepEqual(auditOf(db, "person.merge").map((a) => [a.actor_label, a.person_id, a.detail.mergedId]), [["Aki", two, one]]);
  assert.equal(rows(db, `SELECT count(*) AS n FROM email_contacts WHERE person_id = '${two}' AND unsubscribed = 1`)[0].n, 2);

  // Not with themselves (by either id), and not with someone who does not exist.
  assert.equal((await post(db, master.id, `/people/${two}/merge`, { otherId: two }))[0], 409);
  assert.equal((await post(db, master.id, `/people/${two}/merge`, { otherId: one }))[0], 409);
  assert.equal((await post(db, master.id, `/people/${two}/merge`, { otherId: crypto.randomUUID() }))[0], 404);
  assert.equal((await post(db, master.id, `/people/${two}/merge`, {}))[0], 404);
  assert.equal(auditOf(db, "person.merge").length, 1);
});

test("when the sync merges two people on its own, staff's notes, tags and name go with them", async () => {
  const { db, master } = await crmDb();
  // A Partiful guest known only by their account, with a note and a tag.
  addGuest(db, { name: "Dana Fox", email: null, external_user_id: "partiful-user-dana", last_synced_at: new Date(NOW).toISOString() });
  await buildPeople(db);
  const loose = rows(db, "SELECT person_id FROM registrations WHERE name = 'Dana Fox'")[0].person_id;
  await post(db, master.id, `/people/${loose}/notes`, { body: "Plus one of Sam's." });
  await post(db, master.id, `/people/${loose}/tags`, { tag: "friend" });
  await post(db, master.id, `/people/${loose}/name`, { name: "Dana A. Fox" });

  // They RSVP again with the same account and an email that is already Casey's, whose
  // record is the older of the two.
  db.prepare("UPDATE people SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(personId(db, "casey@example.com"));
  clock.now = () => NOW + 10 * 60_000;
  addGuest(db, { event_id: PAST_EVENT, name: "Dana Fox", email: "casey@example.com", external_user_id: "partiful-user-dana", last_synced_at: new Date(NOW + 10 * 60_000).toISOString() });
  await buildPeople(db);
  const casey = personId(db, "casey@example.com");
  assert.deepEqual(rows(db, `SELECT merged_into FROM people WHERE id = '${loose}'`), [{ merged_into: casey }]);
  assert.deepEqual(rows(db, "SELECT person_id, body FROM person_notes"), [{ person_id: casey, body: "Plus one of Sam's." }]);
  assert.deepEqual(rows(db, "SELECT person_id, tag FROM person_tags"), [{ person_id: casey, tag: "friend" }]);
  assert.deepEqual(rows(db, "SELECT person_id, name FROM person_profiles"), [{ person_id: casey, name: "Dana A. Fox" }]);
  assert.equal(rows(db, `SELECT count(*) AS n FROM audit_log WHERE person_id = '${loose}'`)[0].n, 0);
  assert.equal(rows(db, `SELECT count(*) AS n FROM person_index WHERE person_id = '${loose}'`)[0].n, 0);
  assert.deepEqual((await people(db, master.id, "?tag=friend")).people.map((p) => [p.id, p.name]), [[casey, "Dana A. Fox"]]);
});

test("the list catches up with what the sync brings in, within one people run, and a quiet run does nothing", async () => {
  const { db, guests, master, door } = await crmDb();
  const env = { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token };
  const runs = () => rows(db, "SELECT count(*) AS n FROM sync_runs WHERE source = 'people'")[0].n;
  const quiet = runs();

  // Nothing has changed: the run is idle and leaves no row in the history.
  clock.now = () => NOW + 5 * 60_000;
  const idle = await runSource(env, "people", { startedBy: "cron" });
  assert.deepEqual([idle.idle, idle.counts, runs()], [true, {}, quiet]);

  // A new RSVP from someone new, a guest checking themselves in, and a form.
  clock.now = () => NOW + 6 * 60_000;
  const stamp = new Date(NOW + 6 * 60_000).toISOString();
  addGuest(db, { name: "Nia Brooks", email: "nia@example.com", first_synced_at: stamp, last_synced_at: stamp });
  await callAdmin(db, `/door/events/${EVENT}/check-in`, { method: "POST", body: { checkInId: crypto.randomUUID(), by: "email", email: "morgan@example.com" } });
  await submit(db, valid.partner);
  assert.deepEqual(names(await people(db, master.id, "?q=nia")), []);

  clock.now = () => NOW + 10 * 60_000;
  const tally = { queries: 0 };
  const ran = await runSource({ ...env, DB: binding(db, tally) }, "people", { startedBy: "cron" });
  assert.deepEqual([ran.ok, ran.idle, ran.counts.indexed], [true, false, 3]);
  // Linking, noticing what moved and refreshing three people, inside the 50 queries
  // one run may make on the free plan.
  assert.ok(tally.queries <= 30, `queries: ${tally.queries}`);
  assert.deepEqual(names(await people(db, master.id, "?q=nia")), ["Nia Brooks"]);
  assert.deepEqual(names(await people(db, master.id, "?attended=1")), ["Morgan Hall"]);
  assert.deepEqual(names(await people(db, master.id, "?form=partner")), ["Sam Lee"]);

  // A check-in made and undone by staff shows at once, without waiting for a run.
  const checkInId = crypto.randomUUID();
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId, registrationId: guests.sam.id } });
  assert.deepEqual(names(await people(db, master.id, "?attended=1")), ["Morgan Hall", "Sam Lee"]);
  await callAdmin(db, `/admin/events/${EVENT}/check-ins/${checkInId}`, { method: "DELETE", login: door.id });
  assert.deepEqual(names(await people(db, master.id, "?attended=1")), ["Morgan Hall"]);

  // The next run finds nothing new to do, and looking costs next to nothing.
  clock.now = () => NOW + 15 * 60_000;
  const before = tally.queries;
  const quietRun = await runSource({ ...env, DB: binding(db, tally) }, "people", { startedBy: "cron" });
  assert.equal(quietRun.idle, true);
  assert.ok(tally.queries - before <= 6, `queries: ${tally.queries - before}`);

  // The heaviest run there is: by hand, so the daily tidy runs too, with new rows to
  // link, a merge to follow and people to index. Still inside the limit.
  const late = new Date(NOW + 16 * 60_000).toISOString();
  addGuest(db, { name: "Pat Quill", email: null, external_user_id: "partiful-user-pat", first_synced_at: late, last_synced_at: late });
  clock.now = () => NOW + 17 * 60_000;
  await runSource(env, "people", { startedBy: "cron" });
  const later = new Date(NOW + 18 * 60_000).toISOString();
  addGuest(db, { event_id: PAST_EVENT, name: "Pat Quill", email: "nia@example.com", external_user_id: "partiful-user-pat", first_synced_at: later, last_synced_at: later });
  for (let n = 0; n < 5; n++) addGuest(db, { name: `Late Guest ${n}`, email: `late${n}@example.com`, first_synced_at: later, last_synced_at: later });
  clock.now = () => NOW + 20 * 60_000;
  const heavy = { queries: 0 };
  const forced = await runSource({ ...env, DB: binding(db, heavy) }, "people", { startedBy: "manual", force: true });
  assert.deepEqual([forced.ok, forced.counts.merged, forced.counts.created, forced.counts.indexed >= 6], [true, 1, 5, true]);
  assert.ok(heavy.queries <= 50, `queries: ${heavy.queries}`);
});

test("the test database refuses what D1 refuses: more than five SELECTs in one compound statement", async () => {
  const { db } = await crmDb();
  const terms = (n) => Array.from({ length: n }, (_, i) => `SELECT ${i} AS n`).join(" UNION ALL ");
  assert.deepEqual([compoundTerms(terms(1)), compoundTerms(terms(5)), compoundTerms(terms(6))], [1, 5, 6]);
  // Brackets start a new count, and the word inside a string is not a keyword.
  assert.equal(compoundTerms(`SELECT * FROM (${terms(3)}) WHERE x IN (${terms(4)}) UNION SELECT 'a union b union c union d union e'`), 4);
  assert.equal((await binding(db).prepare(terms(5)).bind().all()).results.length, 5);
  await assert.rejects(async () => binding(db).prepare(terms(6)).bind().all(), /too many terms in compound SELECT/);
  await assert.rejects(async () => binding(db).prepare(terms(6)).bind().first(), /too many terms in compound SELECT/);
});

test("every change from the portal is in the audit trail, with the login that made it", async () => {
  const { db, guests, master, events, door } = await crmDb();
  const id = personId(db, "sam@company.com");
  let tick = 0;
  clock.now = () => NOW + ++tick * 1000;
  await post(db, master.id, `/people/${id}/tags`, { tag: "host" });
  const checkInId = crypto.randomUUID();
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId, registrationId: guests.sam.id } });
  await callAdmin(db, `/admin/events/${EVENT}/check-ins/${checkInId}`, { method: "DELETE", login: events.id });
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: events.id, body: { checkInId: crypto.randomUUID(), walkIn: { name: "Dana Fox" } } });
  await post(db, master.id, "/events", { title: "Pizza night", startsAt: "2027-01-15T18:30" });
  await post(db, master.id, `/events/${PAST_EVENT}/check-in`, { mode: "open" });

  const [, trail] = await callAdmin(db, "/admin/crm/activity?limit=4", { login: master.id });
  assert.deepEqual(trail.entries.map((e) => [e.action, e.by, e.via, e.eventId]), [
    ["event.check_in", "Aki", "portal", PAST_EVENT],
    ["event.create", "Aki", "portal", "pizza-night-2027-01-15"],
    ["check_in.create", "Door lead", "portal", EVENT],
    ["check_in.undo", "Door lead", "portal", EVENT],
  ]);
  const [, rest] = await callAdmin(db, `/admin/crm/activity?cursor=${trail.next}`, { login: master.id });
  assert.deepEqual(rest.entries.map((e) => [e.action, e.by, e.personName]), [["check_in.create", "Door tablet 1", "Sam Lee"], ["person.tag_add", "Aki", "Sam Lee"]]);
  assert.equal(rest.next, null);
  // On Sam's timeline: who checked them in and who undid it.
  const [, record] = await callAdmin(db, `/admin/crm/people/${id}`, { login: master.id });
  assert.deepEqual(record.timeline.filter((e) => e.type === "change").map((e) => [e.action, e.by]), [["check_in.undo", "Door lead"], ["person.tag_add", "Aki"]]);
  // No passcode, and no token, is ever written to it.
  const stored = JSON.stringify(rows(db, "SELECT * FROM audit_log"));
  for (const login of [master, events, door]) assert.equal(stored.includes(login.passcode.split("_")[2]), false);
});
