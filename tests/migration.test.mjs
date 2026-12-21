import assert from "node:assert/strict";
import { test } from "node:test";
import { kinds } from "../src/lib/submissions/schema.ts";
import { openDb, rows } from "./helpers.mjs";

const insert = (db, over = {}) => {
  const row = {
    id: crypto.randomUUID(),
    kind: "talent",
    name: "Jordan Smith",
    email: "Jordan@Example.com",
    email_normalized: "jordan@example.com",
    payload: '{"skills":["Design"]}',
    payload_version: 1,
    dedupe_key: crypto.randomUUID(),
    submitted_at: "2026-12-20T12:00:00.000Z",
    last_submitted_at: "2026-12-20T12:00:00.000Z",
    ...over,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO submissions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
  return row;
};

test("migrations apply to an empty database and seed every form kind", () => {
  const db = openDb();
  assert.deepEqual(rows(db, "SELECT kind FROM submission_kinds ORDER BY kind").map((r) => r.kind), [...kinds].sort());
  assert.deepEqual(rows(db), []);
  insert(db);
  assert.equal(rows(db)[0].source, "website");
});

test("the database refuses rows the application should never send", () => {
  const db = openDb();
  assert.throws(() => insert(db, { kind: "admin" }), /FOREIGN KEY/);
  assert.throws(() => insert(db, { payload: "not json" }), /CHECK/);
  assert.throws(() => insert(db, { payload: '["a list"]' }), /CHECK/);
  assert.throws(() => insert(db, { email_normalized: "Jordan@Example.com" }), /CHECK/);
  assert.throws(() => insert(db, { name: "" }), /CHECK/);
  assert.throws(() => insert(db, { name: "a".repeat(201) }), /CHECK/);
  assert.throws(() => insert(db, { payload_version: "one" }), /cannot store TEXT value in INTEGER column/);
  assert.throws(() => insert(db, { email: null }), /NOT NULL/);

  const first = insert(db);
  assert.throws(() => insert(db, { dedupe_key: first.dedupe_key }), /UNIQUE/);
  assert.throws(() => insert(db, { id: first.id }), /UNIQUE/);
  assert.equal(rows(db).length, 1);
});

test("answers can be queried out of the JSON payload", () => {
  const db = openDb();
  insert(db, { payload: '{"skills":["Design","Development"],"level":"Seasoned"}' });
  const [row] = rows(db, "SELECT payload ->> '$.level' AS level, json_array_length(payload, '$.skills') AS skills FROM submissions");
  assert.deepEqual(row, { level: "Seasoned", skills: 2 });
});
