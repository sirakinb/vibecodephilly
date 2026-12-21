// End to end through the real server action and the real Worker code, with the D1
// binding backed by local SQLite. No other service has a fake here, so a call to
// anything else (the CRM included) fails the test.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { submitForm } from "../src/app/actions.ts";
import { kinds } from "../src/lib/submissions/schema.ts";
import { CRM, STORE, fakeWorker, form, json, openDb, router, rows, valid } from "./helpers.mjs";

const STORE_HOST = new URL(STORE.url).host;
// The CRM stays configured, as it is in production, to prove nothing is sent to it.
const ENV = {
  SUBMISSIONS_API_URL: STORE.url,
  SUBMISSIONS_API_TOKEN: STORE.token,
  MANOR_API_TOKEN: CRM.token,
  MANOR_API_URL: CRM.url,
};
const SAVED = { ok: true, message: "Got it. We'll be in touch." };
const NOT_SAVED = { ok: false, message: "We couldn't save that. Please try again in a minute." };

const realFetch = globalThis.fetch;
const realEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
let db, net, log, error;

// Points the action's global fetch at the Worker (or a replacement for it).
const connect = (handler = fakeWorker(db)) => {
  net = router({ [STORE_HOST]: handler });
  globalThis.fetch = net.fetch;
};
const submit = (values) => submitForm(null, form(values));
// What the action itself logged as errors (Node's own warnings share console.error).
const errors = () => error.mock.calls.map((c) => c.arguments).filter(([first]) => String(first).startsWith("["));

beforeEach(() => {
  Object.assign(process.env, ENV);
  db = openDb();
  connect();
  log = mock.method(console, "log", () => {});
  error = mock.method(console, "error", () => {});
});

afterEach(() => {
  mock.restoreAll();
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(realEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("every form saves to the database and is sent nowhere else", async () => {
  for (const kind of kinds) assert.deepEqual(await submit(valid[kind]), SAVED, kind);

  assert.deepEqual(rows(db, "SELECT kind FROM submissions ORDER BY kind").map((r) => r.kind), [...kinds].sort());
  // One request per submission, all to the Worker. A CRM call would have thrown.
  assert.deepEqual(net.calls.map((c) => c.host), kinds.map(() => STORE_HOST));
  // A saved submission leaves no copy of the answers in the server log.
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(errors(), []);
});

test("the stored row carries exactly what the visitor entered", async () => {
  assert.deepEqual(await submit(valid.partner), SAVED);
  assert.deepEqual(await submit(valid.talent), SAVED);

  const stored = Object.fromEntries(rows(db).map((r) => [r.kind, { name: r.name, email: r.email, payload: JSON.parse(r.payload) }]));
  assert.deepEqual(stored.partner, {
    name: "Sam Lee",
    email: "sam@company.com",
    payload: { org: "Acme Co", website: "https://acme.example.com/", type: ["Hosting an event", "Something else: A hack night"], details: "We have a room for 80." },
  });
  assert.deepEqual(stored.talent, {
    name: "Jordan Smith",
    email: "Jordan@Example.com",
    payload: {
      linkedin: "https://linkedin.com/in/jordan",
      skills: ["Development", "Other: Robotics"],
      level: "A few years",
      tools: ["Cursor", "Other: My own agent"],
      looking: ["Freelance"],
      about: "Building things.",
    },
  });
});

test("when the database is down the visitor is told it was not saved", async () => {
  db.exec("DROP VIEW contacts; DROP TABLE submissions");

  assert.deepEqual(await submit(valid.talent), NOT_SAVED);
  assert.equal(net.to(STORE_HOST).length, 3);
  // The answers go to the server log in this case only, so the lead can be recovered.
  const [tag, reason, copy] = errors().at(-1);
  assert.deepEqual([tag, reason], ["[submissions] not saved:", "HTTP 500 database error"]);
  assert.deepEqual(JSON.parse(copy).email, "Jordan@Example.com");
  assert.deepEqual(JSON.parse(copy).fields.skills, ["Development", "Other: Robotics"]);
});

test("when the Worker is unreachable or rejects the token the submission is not reported saved", async () => {
  connect(async () => { throw new TypeError("fetch failed"); });
  assert.deepEqual(await submit(valid.speak), NOT_SAVED);

  process.env.SUBMISSIONS_API_TOKEN = "revoked-token";
  connect();
  assert.deepEqual(await submit(valid.speak), NOT_SAVED);
  assert.equal(net.to(STORE_HOST).length, 1);
  assert.equal(rows(db).length, 0);
  assert.deepEqual(errors().map(([, reason]) => reason), ["request failed: TypeError", "HTTP 401 unauthorized"]);
  assert.equal(JSON.stringify(errors()).includes("revoked-token"), false);
});

test("when the Worker answers 200 without confirming the row, it is not reported saved", async () => {
  connect(async () => json(200, { ok: true }));
  assert.deepEqual(await submit(valid.showcase), NOT_SAVED);
});

test("when the store is not configured nothing is sent anywhere", async () => {
  for (const name of ["SUBMISSIONS_API_URL", "SUBMISSIONS_API_TOKEN"]) {
    Object.assign(process.env, ENV);
    delete process.env[name];
    connect();
    assert.deepEqual(await submit(valid.showcase), NOT_SAVED, name);
    assert.equal(net.calls.length, 0, name);
  }
  assert.equal(rows(db).length, 0);
});

test("an invalid submission is rejected before anything is logged, stored or sent", async () => {
  assert.deepEqual(await submit({ ...valid.talent, email: "nope" }), { ok: false, message: "Add your name and a valid email." });
  assert.deepEqual(await submit({ ...valid.talent, skills: [] }), { ok: false, message: "Pick at least one skill." });
  assert.deepEqual(await submit({ ...valid.talent, kind: "admin" }), { ok: false, message: "Unknown form." });
  assert.equal(net.calls.length, 0);
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(errors(), []);
  assert.equal(rows(db).length, 0);
});

test("submitting the same form twice keeps one row", async () => {
  assert.deepEqual(await submit(valid.showcase), SAVED);
  assert.deepEqual(await submit(valid.showcase), SAVED);
  assert.equal(rows(db).length, 1);
});

test("one person using two forms gets two rows and shows up as one contact", async () => {
  await submit({ ...valid.talent, email: "casey@example.com", name: "Casey Diaz" });
  await submit(valid.showcase);

  assert.equal(rows(db).length, 2);
  const contacts = rows(db, "SELECT email, name, submission_kinds, submission_count, email_status FROM contacts");
  assert.deepEqual(contacts, [{ email: "casey@example.com", name: "Casey Diaz", submission_kinds: "talent,showcase", submission_count: 2, email_status: "subscribed" }]);
});
