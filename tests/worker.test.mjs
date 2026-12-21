// The Worker's own behaviour, called directly with a SQLite-backed D1 binding.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "../worker/index.ts";
import { STORE, binding, openDb, rows } from "./helpers.mjs";

const AT = "2026-12-20T12:00:00.000Z";
const submission = (over = {}) => ({
  id: crypto.randomUUID(),
  submittedAt: AT,
  kind: "talent",
  name: "Jordan Smith",
  email: "Jordan@Example.com",
  fields: { skills: ["Development"], level: "Seasoned" },
  ...over,
});

// Calls the Worker and returns [status, parsed body].
async function call(db, { method = "POST", path = "/submissions", token = STORE.token, body, env = {} } = {}) {
  const request = new Request(`https://worker.test.invalid${path}`, {
    method,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await worker.fetch(request, { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, ...env });
  return [res.status, await res.json()];
}

test("a valid submission is stored as one row and its id returned", async () => {
  const db = openDb();
  const body = submission();
  assert.deepEqual(await call(db, { body }), [200, { ok: true, id: body.id, duplicate: false }]);

  const [row] = rows(db);
  assert.match(row.dedupe_key, /^[0-9a-f]{64}$/);
  // Whoever sent it now has a person record, which the row points at.
  assert.deepEqual(rows(db, "SELECT id FROM people"), [{ id: row.person_id }]);
  assert.deepEqual(
    { ...row, dedupe_key: null, person_id: null },
    {
      id: body.id,
      kind: "talent",
      name: "Jordan Smith",
      email: "Jordan@Example.com",
      email_normalized: "jordan@example.com",
      payload: '{"skills":["Development"],"level":"Seasoned"}',
      payload_version: 1,
      source: "website",
      dedupe_key: null,
      submitted_at: AT,
      last_submitted_at: AT,
      person_id: null,
    },
  );
});

test("only a caller with the shared secret gets in", async () => {
  const db = openDb();
  for (const token of [null, "", "wrong", `${STORE.token}x`, STORE.token.slice(0, -1)]) {
    assert.deepEqual(await call(db, { token, body: submission() }), [401, { ok: false, error: "unauthorized" }], String(token));
    assert.deepEqual((await call(db, { token, method: "GET", path: "/health" }))[0], 401, String(token));
  }
  assert.equal(rows(db).length, 0);
});

test("with no secret configured the Worker refuses everything", async () => {
  const db = openDb();
  for (const SUBMISSIONS_TOKEN of [undefined, ""]) {
    for (const token of [null, "", "undefined", STORE.token]) {
      assert.deepEqual(await call(db, { token, body: submission(), env: { SUBMISSIONS_TOKEN } }), [503, { ok: false, error: "not configured" }]);
    }
  }
  assert.equal(rows(db).length, 0);
});

test("unknown paths and wrong methods are refused", async () => {
  const db = openDb();
  assert.deepEqual(await call(db, { path: "/", body: submission() }), [404, { ok: false, error: "not found" }]);
  assert.deepEqual(await call(db, { path: "/submissions/1", method: "GET" }), [404, { ok: false, error: "not found" }]);
  for (const method of ["GET", "PUT", "DELETE"]) {
    assert.deepEqual((await call(db, { method }))[0], 405, method);
  }
  assert.deepEqual((await call(db, { path: "/health", body: "{}" }))[0], 405);
  assert.equal(rows(db).length, 0);
});

test("health confirms the binding and schema without writing", async (t) => {
  const db = openDb();
  assert.deepEqual(await call(db, { method: "GET", path: "/health" }), [200, { ok: true, kinds: 5 }]);
  assert.equal(rows(db).length, 0);

  // A database the migration was never applied to.
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await call(new DatabaseSync(":memory:"), { method: "GET", path: "/health" }), [500, { ok: false, error: "database error" }]);
});

test("anything that is not a well-formed submission is rejected and not stored", async () => {
  const db = openDb();
  const bad = {
    "not json": "{nope",
    "json null": "null",
    "a list": [],
    "no id": submission({ id: undefined }),
    "id not a uuid": submission({ id: "1" }),
    "no timestamp": submission({ submittedAt: undefined }),
    "timestamp not ISO UTC": submission({ submittedAt: "Dec 20, 2026" }),
    "unknown form": submission({ kind: "admin" }),
    "no name": submission({ name: " " }),
    "bad email": submission({ email: "nope" }),
    "fields not an object": submission({ fields: ["skills"] }),
    "unknown field": submission({ fields: { skills: ["Design"], role: "admin" } }),
    "inherited field name": submission({ fields: { skills: ["Design"], constructor: "x" } }),
    "missing required answer": submission({ fields: { level: "Seasoned" } }),
    "list sent as text": submission({ fields: { skills: "Design" } }),
    "text sent as list": submission({ fields: { skills: ["Design"], level: ["Seasoned"] } }),
    "empty list": submission({ fields: { skills: [] } }),
    "number in a list": submission({ fields: { skills: [7] } }),
    "answer too long": submission({ fields: { skills: ["Design"], about: "a".repeat(501) } }),
    "name too long": submission({ name: "a".repeat(201) }),
    "script link": submission({ fields: { skills: ["Design"], portfolio: "javascript:alert(1)" } }),
  };
  for (const [name, body] of Object.entries(bad)) {
    const [status, result] = await call(db, { body });
    assert.equal(status, 400, name);
    assert.equal(result.ok, false, name);
  }
  assert.deepEqual(await call(db, { body: JSON.stringify(submission({ name: "a".repeat(40_000) })) }), [413, { ok: false, error: "too large" }]);
  assert.equal(rows(db).length, 0);
});

test("an identical submission is stored once, whoever sends it and however often", async () => {
  const db = openDb();
  const first = submission();
  await call(db, { body: first });
  // The same request again (a retry) and the same answers under a new id (a resubmit).
  assert.deepEqual(await call(db, { body: first }), [200, { ok: true, id: first.id, duplicate: false }]);
  assert.deepEqual(await call(db, { body: submission({ submittedAt: "2026-12-21T09:00:00.000Z" }) }), [200, { ok: true, id: first.id, duplicate: true }]);
  assert.deepEqual(await call(db, { body: submission({ email: "JORDAN@example.com", submittedAt: "2026-12-01T00:00:00.000Z" }) }), [200, { ok: true, id: first.id, duplicate: true }]);

  const stored = rows(db);
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].submitted_at, stored[0].last_submitted_at], [AT, "2026-12-21T09:00:00.000Z"]);

  // Different answers, form or person are new rows.
  await call(db, { body: submission({ fields: { skills: ["Design"] } }) });
  await call(db, { body: submission({ kind: "program", fields: { track: "Not sure yet" } }) });
  await call(db, { body: submission({ email: "other@example.com" }) });
  assert.equal(rows(db).length, 4);
});

test("answers are stored as data, never run as SQL", async () => {
  const db = openDb();
  const name = "Robert'); DROP TABLE submissions;--";
  assert.equal((await call(db, { body: submission({ name, fields: { skills: ["x' OR '1'='1"] } }) }))[0], 200);
  assert.deepEqual(rows(db).map((r) => [r.name, r.payload]), [[name, `{"skills":["x' OR '1'='1"]}`]]);
});

test("a database failure is a 500 and keeps the answers out of the log", async (t) => {
  const db = openDb();
  db.exec("DROP VIEW contacts; DROP TABLE submissions");
  const error = t.mock.method(console, "error", () => {});

  assert.deepEqual(await call(db, { body: submission() }), [500, { ok: false, error: "database error" }]);
  const logged = JSON.stringify(error.mock.calls.map((c) => c.arguments));
  assert.match(logged, /no such table/);
  assert.equal(/jordan|Development/i.test(logged), false);
});
