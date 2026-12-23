// Hiring and challenge inquiries on the Partner form, and the opportunity questions on
// the Talent form: what is asked only for some answers, what is stored, and how a
// master login finds each kind. Everyone in here is made up.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { listSubmissions } from "../src/lib/admin/crm.ts";
import { PARTNER_INTERESTS, formsHref, glance, inFormOrder, isInterest } from "../src/lib/admin/forms.ts";
import { SESSION_MS } from "../src/lib/admin/session.ts";
import { CHALLENGE, HIRING, checkSubmission, fields, parseSubmission } from "../src/lib/submissions/schema.ts";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { STORE, addSubmission, crmDb, form, router, valid, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const realNow = clock.now;
clock.now = () => NOW;
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => {
  clock.now = realNow;
});

const parse = (values) => parseSubmission(form(values));
const without = (values, key) => Object.fromEntries(Object.entries(values).filter(([k]) => k !== key));

const hiring = {
  kind: "partner",
  name: "Dana Cole",
  email: "dana@studio.example.com",
  org: "Cole Studio",
  website: "",
  type: [HIRING],
  role_type: "Contract",
  role_skills: "Automation builder",
  role_description: "Three months building intake automations\r\nfor a small clinic.",
  role_location: "Hybrid",
  role_pay: "$50 to $70 an hour",
  role_start: "",
  role_link: "studio.example.com/jobs/1",
  details: "",
};
const challenge = {
  kind: "partner",
  name: "Lee Ortiz",
  email: "lee@foodbank.example.org",
  org: "Northside Food Bank",
  type: [CHALLENGE, "Something else"],
  typeOther: "Maybe a hack night too",
  challenge_title: "Faster volunteer scheduling",
  challenge_problem: "Scheduling takes a coordinator ten hours a week.",
  challenge_outcome: "Volunteers book their own shifts.",
  challenge_engagement: "Sponsored community challenge",
  challenge_budget: "",
  challenge_timeline: "By the end of March",
};

test("a hiring inquiry stores the role, in the form's order", () => {
  const parsed = parse(hiring);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.submission.fields, {
    org: "Cole Studio",
    type: [HIRING],
    role_type: "Contract",
    role_skills: "Automation builder",
    role_description: "Three months building intake automations\nfor a small clinic.",
    role_location: "Hybrid",
    role_pay: "$50 to $70 an hour",
    role_link: "https://studio.example.com/jobs/1",
  });
  assert.deepEqual(Object.keys(parsed.submission.fields), ["org", "type", "role_type", "role_skills", "role_description", "role_location", "role_pay", "role_link"]);
});

test("a challenge inquiry stores the challenge, and a write-in beside it still counts", () => {
  const parsed = parse(challenge);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.submission.fields, {
    org: "Northside Food Bank",
    type: [CHALLENGE, "Something else: Maybe a hack night too"],
    challenge_title: "Faster volunteer scheduling",
    challenge_problem: "Scheduling takes a coordinator ten hours a week.",
    challenge_outcome: "Volunteers book their own shifts.",
    challenge_engagement: "Sponsored community challenge",
    challenge_timeline: "By the end of March",
  });
});

test("the questions that come with an interest are required only while it is picked", () => {
  for (const [values, names] of [
    [hiring, ["role_type", "role_skills", "role_description", "role_location"]],
    [challenge, ["challenge_title", "challenge_problem", "challenge_outcome", "challenge_engagement"]],
  ]) {
    for (const name of names) {
      for (const sent of [{ ...values, [name]: "" }, without(values, name)]) {
        const parsed = parse(sent);
        assert.deepEqual([parsed.ok, parsed.message], [false, "Fill in the required fields."], name);
      }
    }
  }
  // The ones marked optional on the form can be left blank.
  assert.equal(parse({ ...hiring, role_pay: "", role_start: "", role_link: "" }).ok, true);
  assert.equal(parse({ ...challenge, challenge_budget: "", challenge_timeline: "" }).ok, true);
  // The partner form as it was before, with none of the new questions, still goes through.
  assert.deepEqual(Object.keys(parse(valid.partner).submission.fields), ["org", "website", "type", "details"]);
  assert.equal(parse({ kind: "partner", name: "A", email: "a@b.co", org: "Acme" }).ok, true);
});

test("an answer to a question that was not asked is not stored", (t) => {
  t.mock.method(console, "warn", () => {});
  // Someone fills in the role, then changes their mind about what they are asking for.
  const parsed = parse({ ...hiring, type: ["Sponsoring"] });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.submission.fields, { org: "Cole Studio", type: ["Sponsoring"] });
  // A bad link in a question that was not asked is not held against them either.
  assert.equal(parse({ ...hiring, type: ["Sponsoring"], role_link: "javascript:alert(1)" }).ok, true);
  // In a question that was asked, it is.
  assert.equal(parse({ ...hiring, role_link: "javascript:alert(1)" }).message, "That link doesn't look right. Use a full address like https://example.com.");
  // Both interests at once ask both sets of questions.
  const both = parse({ ...hiring, ...challenge, type: [HIRING, CHALLENGE] });
  assert.equal(both.ok, true);
  assert.deepEqual([both.submission.fields.role_type, both.submission.fields.challenge_engagement], ["Contract", "Sponsored community challenge"]);
});

test("what the site sends for each inquiry is exactly what the Worker's JSON check accepts", () => {
  for (const values of [hiring, challenge, { ...hiring, ...challenge, type: [HIRING, CHALLENGE] }]) {
    const { submission } = parse(values);
    const received = checkSubmission(JSON.parse(JSON.stringify(submission)));
    assert.deepEqual(received, submission);
    assert.equal(JSON.stringify(received), JSON.stringify(submission));
  }
  const { submission } = parse(hiring);
  const sent = (change) => checkSubmission({ ...submission, fields: change(submission.fields) });
  // A role without its required answers, or a role on an inquiry that is not about hiring, is refused.
  assert.equal(sent((f) => without(f, "role_skills")), null);
  assert.equal(sent((f) => ({ ...f, type: ["Sponsoring"] })), null);
  assert.equal(sent((f) => ({ ...f, challenge_title: "Not asked" })), null);
  assert.equal(sent((f) => ({ ...f, role_type: ["Contract"] })), null);
  assert.equal(sent((f) => ({ ...f, role_description: "a".repeat(601) })), null);
  assert.ok(sent((f) => without(f, "role_pay")));
});

test("the talent form takes the new questions, and an entry without them is still accepted", () => {
  const parsed = parse({ ...valid.talent, looking: ["Full-time employment", "Community challenges"], availability: "A few hours a week", examples: "A scheduling bot for a clinic." });
  assert.equal(parsed.ok, true);
  assert.deepEqual(Object.keys(parsed.submission.fields), ["linkedin", "skills", "level", "tools", "examples", "looking", "availability", "about"]);
  assert.deepEqual([parsed.submission.fields.looking, parsed.submission.fields.availability], [["Full-time employment", "Community challenges"], "A few hours a week"]);
  assert.deepEqual(checkSubmission(JSON.parse(JSON.stringify(parsed.submission))), parsed.submission);
  // A page loaded before the change, or an entry already in the database, has neither.
  assert.ok(checkSubmission({ kind: "talent", name: "A", email: "a@b.co", fields: { skills: ["Design"], looking: ["Freelance"] } }));
  assert.equal(parse({ ...valid.talent, availability: ["Available now", "Not right now"] }).ok, false);
  assert.equal(parse({ ...valid.talent, examples: "a".repeat(501) }).message, "One of your answers is too long.");
});

test("the Partner page offers both interests by the words the schema knows, and each link picks one", () => {
  const partner = readFileSync(new URL("../src/app/partner/page.tsx", import.meta.url), "utf8");
  const talent = readFileSync(new URL("../src/app/talent/page.tsx", import.meta.url), "utf8");
  // The two options are the schema's constants, so the form, the checks and the filter cannot drift.
  assert.match(partner, /options: \[[^\]]*HIRING,\s*CHALLENGE,\s*"Something else",\s*\]/);
  assert.match(partner, /data-interest=\{HIRING\}/);
  assert.match(partner, /data-interest=\{CHALLENGE\}/);
  assert.match(partner, /talent: HIRING/);
  // Talent sends a hirer to the partner form with hiring picked, and Partner sends a builder back.
  assert.match(talent, /href="\/partner\?interest=talent#contact"/);
  assert.match(partner, /href="\/talent"/);
  // Each conditional question hangs off the "Interested in" question.
  for (const [name, rule] of Object.entries(fields.partner)) {
    if (name.startsWith("role_")) assert.equal(rule.when, `type=${HIRING}`, name);
    else if (name.startsWith("challenge_")) assert.equal(rule.when, `type=${CHALLENGE}`, name);
    else assert.equal(rule.when, undefined, name);
  }
});

const HOST = new URL(STORE.url).host;
const sessionFor = (login) => ({ lid: login.id, label: login.label, role: login.role, event: null, exp: NOW + SESSION_MS });

test("a master login can narrow partner inquiries to hiring, to challenges, or to any other interest", async () => {
  const { db, master } = await crmDb();
  const entries = [
    [valid.partner, "2026-12-20T13:00:00.000Z"],
    [hiring, "2026-12-20T14:00:00.000Z"],
    [challenge, "2026-12-20T15:00:00.000Z"],
    [valid.talent, "2026-12-20T16:00:00.000Z"],
  ];
  for (const [values, at] of entries) assert.equal((await addSubmission(db, values, at))[0], 200);
  const net = router({ [HOST]: (url, init) => worker.fetch(new Request(url, init), workerEnv(db)) });
  const options = { config: STORE, fetch: net.fetch, backoffMs: () => 0 };
  const session = sessionFor(master);
  const names = async (page) => (await listSubmissions(session, page, options)).data.submissions.map((s) => s.name);

  assert.deepEqual(await names({ kind: "partner" }), ["Lee Ortiz", "Dana Cole", "Sam Lee"]);
  assert.deepEqual(await names({ kind: "partner", interest: HIRING }), ["Dana Cole"]);
  assert.deepEqual(await names({ kind: "partner", interest: CHALLENGE }), ["Lee Ortiz"]);
  assert.deepEqual(await names({ kind: "partner", interest: "Hosting an event" }), ["Sam Lee"]);
  // A pick with a write-in is found by the pick.
  assert.deepEqual(await names({ kind: "partner", interest: "Something else" }), ["Lee Ortiz", "Sam Lee"]);
  assert.deepEqual(await names({ kind: "partner", interest: "Sponsoring" }), []);
  // Words that are not an interest find nothing, and are never run as SQL.
  assert.deepEqual(await names({ kind: "partner", interest: "x' OR '1'='1" }), []);
  // The whole role comes back with the entry.
  const [entry] = (await listSubmissions(session, { kind: "partner", interest: HIRING }, options)).data.submissions;
  assert.deepEqual([entry.label, entry.answers.role_type, entry.answers.role_skills, entry.answers.role_link], ["Partner inquiry", "Contract", "Automation builder", "https://studio.example.com/jobs/1"]);
});

test("the portal names every interest, and shows an entry only the questions it was asked", () => {
  assert.deepEqual(PARTNER_INTERESTS.map((i) => i.value), ["Hosting an event", "Sponsoring", "Credits / perks", "Running a workshop", HIRING, CHALLENGE, "Something else"]);
  assert.deepEqual([isInterest(HIRING), isInterest("Anything")], [true, false]);
  assert.equal(formsHref({ kind: "partner", interest: HIRING, open: "e1" }), "/admin/forms?kind=partner&interest=Hiring+or+sourcing+talent&open=e1#entry-e1");

  const labels = (answers) => inFormOrder("partner", "A", "a@b.co", answers).map((a) => a.label);
  assert.deepEqual(labels({ org: "Acme", type: ["Sponsoring"] }), ["Full name", "Email", "Organization", "Website", "Interested in", "Tell us more"]);
  assert.deepEqual(labels(parse(hiring).submission.fields), [
    "Full name",
    "Email",
    "Organization",
    "Website",
    "Interested in",
    "Opportunity type",
    "Role or skills needed",
    "Opportunity description",
    "Location",
    "Compensation or budget range",
    "Desired start date",
    "Job posting URL",
    "Tell us more",
  ]);
  assert.deepEqual(labels(parse(challenge).submission.fields).slice(5, 11), ["Project or challenge title", "What problem are you trying to solve?", "What would a successful outcome look like?", "Engagement type", "Available budget", "Desired timeline"]);
  // The row says what a hirer is looking for, or what the challenge is, before it is opened.
  assert.deepEqual(glance("partner", parse(hiring).submission.fields).map((a) => [a.label, a.text]), [["Organization", "Cole Studio"], ["Interested in", HIRING], ["Looking for", "Automation builder"]]);
  assert.deepEqual(glance("partner", parse(challenge).submission.fields).at(-1).text, "Faster volunteer scheduling");
  assert.deepEqual(glance("talent", { skills: ["Design"], looking: ["Mentoring"], availability: "Available now" }).map((a) => [a.label, a.text]), [["Skills", "Design"], ["Interested in", "Mentoring"], ["Availability", "Available now"]]);
});
