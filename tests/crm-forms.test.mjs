// The Forms section of the portal: the website's server side of it (who may read form
// entries, and what comes back), run against the real Worker code with a SQLite-backed
// D1 binding, and how an entry is labelled and ordered for the screen. Everyone in here
// is made up.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { listSubmissions, loadPerson, wholeAnswers } from "../src/lib/admin/crm.ts";
import { DRAFT_TABS, ENTRY_NAMES, FORM_TABS, QUESTIONS, formsHref, glance, inFormOrder, isCut, shortLink, webLink } from "../src/lib/admin/forms.ts";
import { SESSION_MS } from "../src/lib/admin/session.ts";
import { CHALLENGE, HIRING, fields, kinds } from "../src/lib/submissions/schema.ts";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { EVENT, STORE, addSubmission, crmDb, json, personId, router, valid, workerEnv } from "./helpers.mjs";

const HOST = new URL(STORE.url).host;
const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

const sessionFor = (login, event = null) => ({ lid: login.id, label: login.label, role: login.role, event, exp: NOW + SESSION_MS });

// Options that point the site's Worker client at the real Worker code, in process.
function connect(db, handler) {
  const net = router({ [HOST]: handler ?? ((url, init) => worker.fetch(new Request(url, init), workerEnv(db))) });
  return { net, options: { config: STORE, fetch: net.fetch, backoffMs: () => 0 } };
}

// One entry on each of the four live forms, an hour apart, oldest first.
const SENT = { talent: "2026-12-20T12:00:00.000Z", partner: "2026-12-20T13:00:00.000Z", speak: "2026-12-20T14:00:00.000Z", showcase: "2026-12-20T15:00:00.000Z" };
async function withEntries() {
  const made = await crmDb();
  for (const [kind, at] of Object.entries(SENT)) assert.equal((await addSubmission(made.db, valid[kind], at))[0], 200, kind);
  return made;
}

test("a door login is refused by the website before the Worker is ever asked", async () => {
  const { db, events, door } = await withEntries();
  const { net, options } = connect(db);
  for (const session of [sessionFor(events), sessionFor(door, EVENT)]) {
    for (const page of [{}, { kind: "speak" }, { kind: "nothing" }, { cursor: "abc" }]) {
      assert.deepEqual(await listSubmissions(session, page, options), { ok: false, reason: "forbidden", message: undefined }, `${session.role} ${JSON.stringify(page)}`);
    }
  }
  assert.equal(net.calls.length, 0);
});

test("a session that claims to be master is still checked against the database by the Worker", async () => {
  const { db, events, door } = await withEntries();
  const { net, options } = connect(db);
  // A cookie forged to say master, for a login the database knows as a door login.
  for (const login of [events, door]) {
    const forged = { ...sessionFor(login), role: "master", event: null };
    assert.deepEqual(await listSubmissions(forged, {}, options), { ok: false, reason: "forbidden" }, login.role);
    assert.deepEqual(await listSubmissions(forged, { kind: "talent" }, options), { ok: false, reason: "forbidden" }, login.role);
  }
  assert.equal(net.calls.length, 4);
  // A login that does not exist, or one switched off, is told to sign in again.
  assert.equal((await listSubmissions({ ...sessionFor(events), lid: "nobody00", role: "master" }, {}, options)).reason, "login");
});

test("a master login sees every form's entries, newest first, with who sent each and their answers", async () => {
  const { db, master } = await withEntries();
  const { options } = connect(db);
  const session = sessionFor(master);

  const listed = await listSubmissions(session, {}, options);
  assert.equal(listed.ok, true);
  assert.equal(listed.data.next, null);
  assert.deepEqual(
    listed.data.submissions.map((s) => [s.kind, s.label, s.name, s.email, s.submittedAt]),
    [
      ["showcase", "Showcase submission", valid.showcase.name, valid.showcase.email, SENT.showcase],
      ["speak", "Speaker application", valid.speak.name, valid.speak.email, SENT.speak],
      ["partner", "Partner inquiry", valid.partner.name, valid.partner.email, SENT.partner],
      ["talent", "Talent network", valid.talent.name, valid.talent.email, SENT.talent],
    ],
  );
  // Each entry leads to the record of the person who sent it.
  for (const entry of listed.data.submissions) {
    assert.equal(entry.personId, personId(db, entry.email), entry.kind);
    assert.equal((await loadPerson(session, entry.personId, options)).ok, true, entry.kind);
  }
  const [showcase, speak, partner, talent] = listed.data.submissions;
  assert.deepEqual(talent.answers, { linkedin: "https://linkedin.com/in/jordan", skills: ["Development", "Other: Robotics"], level: "A few years", tools: ["Cursor", "Other: My own agent"], looking: ["Freelance"], about: "Building things." });
  assert.deepEqual([partner.answers.org, partner.answers.type], ["Acme Co", ["Hosting an event", "Something else: A hack night"]]);
  assert.deepEqual([speak.answers.format, speak.answers.title], [valid.speak.format, valid.speak.title]);
  assert.equal(showcase.answers.project, valid.showcase.project);

  // One form at a time.
  for (const kind of Object.keys(SENT)) {
    const only = await listSubmissions(session, { kind }, options);
    assert.deepEqual(only.data.submissions.map((s) => s.kind), [kind], kind);
  }
  // A form nobody has sent yet is an empty list, not an error.
  assert.deepEqual((await listSubmissions(session, { kind: "program" }, options)).data.submissions, []);
  // A form that does not exist is not found, and the Worker is not asked for it.
  const { net, options: watched } = connect(db);
  for (const kind of ["nothing", "talent' OR 1=1", "../people"]) assert.deepEqual(await listSubmissions(session, { kind }, watched), { ok: false, reason: "not_found", message: undefined }, kind);
  assert.equal(net.calls.length, 0);
});

test("entries come a page at a time, and a page carries on where the last one stopped", async () => {
  const { db, master } = await withEntries();
  const { options } = connect(db);
  const session = sessionFor(master);

  const first = await listSubmissions(session, { limit: 3 }, options);
  assert.deepEqual(first.data.submissions.map((s) => s.kind), ["showcase", "speak", "partner"]);
  assert.equal(typeof first.data.next, "string");
  const second = await listSubmissions(session, { limit: 3, cursor: first.data.next }, options);
  assert.deepEqual([second.data.submissions.map((s) => s.kind), second.data.next], [["talent"], null]);
  // Within one form too.
  await addSubmission(db, { ...valid.speak, title: "A second talk" }, "2026-12-20T16:00:00.000Z");
  const talks = await listSubmissions(session, { kind: "speak", limit: 1 }, options);
  assert.deepEqual(talks.data.submissions.map((s) => s.answers.title), ["A second talk"]);
  assert.deepEqual((await listSubmissions(session, { kind: "speak", limit: 1, cursor: talks.data.next }, options)).data.submissions.map((s) => s.answers.title), [valid.speak.title]);
  // The page size is held to what the Worker allows, whatever is asked for.
  const { net, options: watched } = connect(db);
  await listSubmissions(session, { limit: 5000 }, watched);
  await listSubmissions(session, {}, watched);
  await listSubmissions(session, { limit: Number.NaN }, watched);
  assert.deepEqual(net.calls.map((c) => new URL(c.url).search), ["?limit=50", "?limit=25", "?limit=25"]);
  // A cursor that is not one starts from the newest, as the Worker does everywhere.
  assert.equal((await listSubmissions(session, { cursor: "not-a-cursor" }, options)).data.submissions.length, 5);
});

test("an entry is listed the moment it is stored, before the People list knows its sender", async () => {
  const { db, master } = await crmDb();
  const { options } = connect(db);
  const session = sessionFor(master);
  // crmDb has already built the People index. This arrives after, as a form does.
  const sender = { ...valid.speak, name: "Nova Okafor", email: "nova@example.com" };
  await addSubmission(db, sender, "2026-12-21T22:44:00.000Z");
  const person = personId(db, "nova@example.com");
  assert.ok(person);
  assert.equal(db.prepare("SELECT count(*) AS n FROM person_index WHERE person_id = ?").get(person).n, 0);

  const listed = await listSubmissions(session, { kind: "speak" }, options);
  assert.deepEqual(listed.data.submissions.map((s) => [s.name, s.email, s.personId]), [["Nova Okafor", "nova@example.com", person]]);
  // And their record opens, though the People list has not caught up.
  assert.equal((await loadPerson(session, person, options)).data.person.id, person);

  // An entry whose person has not been made yet is still listed, with no link.
  db.prepare("UPDATE submissions SET person_id = NULL WHERE email = 'nova@example.com'").run();
  const unlinked = (await listSubmissions(session, {}, options)).data.submissions[0];
  assert.deepEqual([unlinked.name, unlinked.personId], ["Nova Okafor", null]);
  assert.deepEqual(await wholeAnswers(session, unlinked, options), unlinked.answers);
});

test("an opened entry has every answer whole, though the list carries only the start of a long one", async () => {
  const { db, master } = await crmDb();
  const { options } = connect(db);
  const session = sessionFor(master);
  const details = `${"We have a room for eighty and a kitchen. ".repeat(19)}Come and see it.`;
  assert.ok(details.length > 700 && details.length <= 800);
  await addSubmission(db, { ...valid.partner, details }, "2026-12-21T20:00:00.000Z");
  // The same person sent the same form before, and a different one at the same time.
  await addSubmission(db, { ...valid.partner, details: "An earlier, shorter note." }, "2026-12-19T20:00:00.000Z");
  await addSubmission(db, { ...valid.speak, name: valid.partner.name, email: valid.partner.email }, "2026-12-21T20:00:00.000Z");

  const entry = (await listSubmissions(session, { kind: "partner" }, options)).data.submissions[0];
  assert.equal(entry.answers.details.length, 400);
  assert.equal(isCut(entry.answers.details), true);
  const whole = await wholeAnswers(session, entry, options);
  assert.equal(whole.details, details);
  assert.deepEqual([whole.org, whole.type], [entry.answers.org, entry.answers.type]);

  // Nothing was cut: nothing more is asked of the Worker.
  const short = (await listSubmissions(session, { kind: "partner" }, options)).data.submissions[1];
  const { net, options: watched } = connect(db);
  assert.equal(await wholeAnswers(session, short, watched), short.answers);
  assert.equal(net.calls.length, 0);
  // The record cannot be read: what the list gave is shown, and nothing breaks.
  const down = connect(db, async () => json(503, { ok: false, error: "down" }));
  assert.equal(await wholeAnswers(session, entry, down.options), entry.answers);
  // A door login gets nothing more than it was given, and the Worker is not asked.
  const closed = connect(db);
  assert.equal(await wholeAnswers(sessionFor({ id: "abcd2345", label: "Door tablet 1", role: "event" }, EVENT), entry, closed.options), entry.answers);
  assert.equal(closed.net.calls.length, 0);
});

// Guards against a form's wording changing without the portal following. Reads the
// <SignupForm> definitions straight from source, as tests/schema.test.mjs does.
test("each question is labelled in the portal as the form words it, in the form's order", () => {
  const pages = { talent: "talent", partner: "partner", speak: "events", showcase: "showcase", program: "program" };
  const live = ["talent", "partner", "speak", "showcase"];
  for (const kind of kinds) {
    // Every question the schema stores has a label, and nothing else does.
    assert.deepEqual(Object.keys(QUESTIONS[kind]), Object.keys(fields[kind]), kind);
    const file = new URL(`../src/app/${pages[kind]}/page.tsx`, import.meta.url);
    // The program page is an unpublished draft, so it is only checked where present.
    if (!live.includes(kind) && !existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    const formSource = source.slice(source.indexOf("<SignupForm"));
    const asked = [...formSource.matchAll(/\{\s*name:\s*"(\w+)"([^{}]*)\}/g)].map(([, name, rest]) => [name, /label:\s*"([^"]+)"/.exec(rest)?.[1]]);
    // A partner inquiry about both hiring and a challenge is asked every question.
    const shown = inFormOrder(kind, "A", "a@b.co", kind === "partner" ? { type: [HIRING, CHALLENGE] } : {}).map((answer) => [answer.field, answer.label]);
    assert.deepEqual(shown, asked, `${kind}: src/lib/admin/forms.ts is out of step with ${pages[kind]}/page.tsx`);
  }
});

test("an entry's row shows the answers that matter for its form, and an opened entry shows them all", () => {
  const skills = ["Development", "Other: Robotics"];
  assert.deepEqual(
    glance("talent", { skills, level: "A few years", looking: ["Freelance", "Co-founders"], about: "x" }).map((a) => [a.label, a.text]),
    [
      ["Skills", "Development, Other: Robotics"],
      ["Experience", "A few years"],
      ["Interested in", "Freelance, Co-founders"],
    ],
  );
  assert.deepEqual(glance("partner", { org: "Acme Co", website: "https://acme.example.com/", type: ["Sponsoring"] }).map((a) => [a.label, a.text]), [["Organization", "Acme Co"], ["Interested in", "Sponsoring"]]);
  assert.deepEqual(glance("speak", { format: "Workshop", title: "Agents at work", pitch: "x" }).map((a) => [a.label, a.text]), [["Format", "Workshop"], ["Working title", "Agents at work"]]);
  assert.deepEqual(glance("showcase", { project: "Inbox Bot", url: "https://www.bot.example.com/", description: "x" }).map((a) => [a.label, a.text, a.href]), [["Project", "Inbox Bot", null], ["Live link", "https://www.bot.example.com/", "https://www.bot.example.com/"]]);
  // A question left blank is left off the row, and a form this page has never heard of has no row answers.
  assert.deepEqual(glance("talent", { skills }).map((a) => a.label), ["Skills"]);
  assert.deepEqual(glance("mystery", { anything: "x" }), []);

  // Opened: name and email first, then every question, answered or not.
  const opened = inFormOrder("speak", "Riley Park", "riley@example.com", { title: "Agents at work", format: "Workshop", pitch: "Line one.\nLine two." });
  assert.deepEqual(
    opened.map((a) => [a.label, a.text, a.long]),
    [
      ["Full name", "Riley Park", false],
      ["Email", "riley@example.com", false],
      ["Format", "Workshop", false],
      ["Working title", "Agents at work", false],
      ["What will people learn or see?", "Line one.\nLine two.", true],
      ["Link", "", false],
    ],
  );
  // An answer stored under a name no form has now is still shown, after the rest, named
  // the way a person's history names it.
  assert.deepEqual(inFormOrder("partner", "A", "a@b.co", { org: "Acme", budget_range: "Small" }).map((a) => a.label), ["Full name", "Email", "Organization", "Website", "Interested in", "Tell us more", "Budget range"]);
  assert.deepEqual(inFormOrder("mystery", "A", "a@b.co", { anything: ["x", "y"] }).map((a) => [a.label, a.text]), [["Full name", "A"], ["Email", "a@b.co"], ["Anything", "x, y"]]);
  // The tabs are the four live forms, in the order asked for. The draft is kept apart.
  assert.deepEqual(FORM_TABS.map((t) => [t.kind, t.label]), [["talent", "Talent"], ["partner", "Partner"], ["speak", "Speakers"], ["showcase", "Showcase"]]);
  assert.deepEqual(DRAFT_TABS.map((t) => t.kind), ["program"]);
  assert.deepEqual(Object.keys(ENTRY_NAMES), [...kinds]);
});

test("only a whole web address becomes a link", () => {
  assert.equal(webLink("https://bot.example.com/a?b=1"), "https://bot.example.com/a?b=1");
  assert.equal(webLink("http://bot.example.com"), "http://bot.example.com/");
  for (const value of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "mailto:a@b.co", "file:///etc/passwd", "//evil.example.com", "bot.example.com", "", "https://a.example.com/ onclick=x", " https://a.example.com/", `https://a.example.com/${"a".repeat(377)}…`]) {
    assert.equal(webLink(value), null, value.slice(0, 60));
  }
  // Only the answers the form takes as links are linked. A title that is an address is text.
  const [, , format, title, , link] = inFormOrder("speak", "A", "a@b.co", { format: "Workshop", title: "https://not-a-link.example.com/", pitch: "x", link: "https://talk.example.com/" });
  assert.deepEqual([format.href, title.href, link.href], [null, null, "https://talk.example.com/"]);
  assert.equal(inFormOrder("showcase", "A", "a@b.co", { project: "P", url: "javascript:alert(1)" })[3].href, null);
  assert.equal(shortLink("https://www.bot.example.com/"), "bot.example.com");
  assert.equal(shortLink("http://bot.example.com/a/b"), "bot.example.com/a/b");
  // An answer the list cut short is marked, and an answer that only happens to be long is not.
  assert.equal(isCut(`${"a".repeat(399)}…`), true);
  assert.deepEqual([isCut("a".repeat(400)), isCut("short…"), isCut(["a"]), isCut(undefined)], [false, false, false, false]);
  assert.equal(inFormOrder("partner", "A", "a@b.co", { org: "Acme", details: `${"a".repeat(399)}…` })[5].cut, true);
});

test("which form, which page and which entry is open all travel in the address", () => {
  assert.equal(formsHref(), "/admin/forms");
  assert.equal(formsHref({ kind: "", cursor: "", open: "" }), "/admin/forms");
  assert.equal(formsHref({ kind: "speak" }), "/admin/forms?kind=speak");
  assert.equal(formsHref({ kind: "speak", cursor: "a&b=c" }), "/admin/forms?kind=speak&cursor=a%26b%3Dc");
  const id = "3f0c1a52-9d1e-4a55-8a0b-0d6f1b7b2c11";
  assert.equal(formsHref({ cursor: "abc", open: id }), `/admin/forms?cursor=abc&open=${id}#entry-${id}`);
});
