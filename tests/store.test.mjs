// The website's client for the submissions Worker: what it sends, and when it treats a
// submission as saved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveSubmission, storeConfigFromEnv } from "../src/lib/submissions/store.ts";
import { STORE, fakeWorker, json, openDb, router, rows } from "./helpers.mjs";

const HOST = new URL(STORE.url).host;
const AT = "2026-12-20T12:00:00.000Z";
const submission = { kind: "talent", name: "Jordan Smith", email: "Jordan@Example.com", fields: { skills: ["Development"], level: "Seasoned" } };

// Retries without the real backoff delays.
const save = (fetch, sub = submission, at = AT, options = {}) =>
  saveSubmission(sub, at, { config: STORE, options: { fetch, backoffMs: () => 0, ...options } });

// A fetch that plays the given responses in order, then repeats the last one.
const scripted = (...steps) => {
  let n = 0;
  const fetch = async (url, init) => {
    const step = steps[Math.min(n++, steps.length - 1)];
    // A Response body can be read once, so a repeated step hands out a fresh copy.
    return typeof step === "function" ? step(new URL(url), init) : step.clone();
  };
  return Object.assign(fetch, { count: () => n });
};

test("a submission is saved through the Worker and confirmed by the returned id", async () => {
  const db = openDb();
  const net = router({ [HOST]: fakeWorker(db) });
  const result = await save(net.fetch);

  assert.deepEqual([result.ok, result.duplicate], [true, false]);
  const [row] = rows(db);
  assert.equal(row.id, result.id);
  assert.deepEqual([row.kind, row.email, row.email_normalized, row.payload, row.submitted_at], ["talent", "Jordan@Example.com", "jordan@example.com", '{"skills":["Development"],"level":"Seasoned"}', AT]);
});

test("the request is one authenticated JSON POST with a timeout", async () => {
  const net = router({ [HOST]: fakeWorker(openDb()) });
  await save(net.fetch);

  assert.equal(net.calls.length, 1);
  const [{ url, init }] = net.calls;
  assert.equal(url, `${STORE.url}/submissions`);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, `Bearer ${STORE.token}`);
  assert.ok(init.signal instanceof AbortSignal);
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["id", "submittedAt", "kind", "name", "email", "fields"]);
  assert.match(body.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...body, id: null }, { id: null, submittedAt: AT, ...submission });
});

test("an identical resubmit is reported as saved and stays one row", async () => {
  const db = openDb();
  const net = router({ [HOST]: fakeWorker(db) });
  const first = await save(net.fetch);
  const again = await save(net.fetch, submission, "2026-12-21T09:00:00.000Z");

  assert.deepEqual([again.ok, again.duplicate, again.id], [true, true, first.id]);
  assert.equal(rows(db).length, 1);
  assert.equal(rows(db)[0].last_submitted_at, "2026-12-21T09:00:00.000Z");
});

test("network errors, 5xx and 429 are retried until the Worker confirms", async () => {
  const db = openDb();
  const fetch = scripted(
    () => { throw new TypeError("fetch failed"); },
    json(503, { ok: false, error: "not configured" }),
    json(429, { ok: false, error: "rate limited" }),
    fakeWorker(db),
  );
  const result = await save(fetch, submission, AT, { attempts: 4 });

  assert.equal(result.ok, true);
  assert.equal(fetch.count(), 4);
  assert.equal(rows(db).length, 1);
});

test("a write that landed but whose response was lost is retried without duplicating", async () => {
  const db = openDb();
  const live = fakeWorker(db);
  const fetch = scripted(async (url, init) => {
    await live(url, init);
    throw new TypeError("socket hang up");
  }, live);
  const result = await save(fetch);

  assert.deepEqual([result.ok, result.duplicate], [true, false]);
  assert.equal(fetch.count(), 2);
  assert.deepEqual(rows(db).map((r) => r.id), [result.id]);
});

test("gives up after three attempts when the Worker or database stays down", async () => {
  const fetch = scripted(json(500, { ok: false, error: "database error" }));
  assert.deepEqual(await save(fetch), { ok: false, error: "HTTP 500 database error" });
  assert.equal(fetch.count(), 3);
});

test("a rejected token or a rejected submission fails at once and never leaks the token", async () => {
  const db = openDb();
  const net = router({ [HOST]: fakeWorker(db) });
  const denied = await saveSubmission(submission, AT, { config: { ...STORE, token: "wrong-token-value" }, options: { fetch: net.fetch } });
  assert.deepEqual(denied, { ok: false, error: "HTTP 401 unauthorized" });
  assert.equal(net.calls.length, 1);

  assert.deepEqual(await save(net.fetch, { ...submission, kind: "admin" }), { ok: false, error: "HTTP 400 invalid submission" });
  assert.equal(net.calls.length, 2);
  assert.equal(rows(db).length, 0);
});

test("a 200 that does not confirm the row is not treated as saved", async () => {
  const cases = {
    "ok false": { ok: false, error: "nope" },
    "ok but no id": { ok: true },
    "empty id": { ok: true, id: "" },
    "id not text": { ok: true, id: 7 },
    "ok not a boolean": { ok: "true", id: "abc" },
    "a list": [],
    "empty object": {},
  };
  for (const [name, body] of Object.entries(cases)) {
    const fetch = scripted(json(200, body));
    const result = await save(fetch);
    assert.equal(result.ok, false, name);
    assert.equal(fetch.count(), 1, name);
  }

  const html = scripted(new Response("<html>bad gateway</html>", { status: 200 }));
  assert.deepEqual(await save(html), { ok: false, error: "unreadable response" });
  assert.equal(html.count(), 3);
});

test("a request that hangs is cut off by the timeout and reported as not saved", async () => {
  const hang = scripted((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
  const result = await save(hang, submission, AT, { timeoutMs: 20, attempts: 2 });

  assert.deepEqual(result, { ok: false, error: "request failed: TimeoutError" });
  assert.equal(hang.count(), 2);
});

test("without full configuration nothing is sent and nothing is reported saved", async () => {
  const fetch = scripted(() => assert.fail("should not be called"));
  const result = await saveSubmission(submission, AT, { config: null, options: { fetch } });
  assert.equal(result.ok, false);
  assert.match(result.error, /^submissions store is not configured/);
  assert.equal(fetch.count(), 0);
});

test("configuration needs both values and an address that is safe for the token", () => {
  const env = (url, token = "tok") => storeConfigFromEnv({ SUBMISSIONS_API_URL: url, SUBMISSIONS_API_TOKEN: token });
  assert.deepEqual(env(" https://submit.example.workers.dev/ ", " tok "), { url: "https://submit.example.workers.dev", token: "tok" });
  assert.deepEqual(env("http://localhost:8787"), { url: "http://localhost:8787", token: "tok" });
  assert.deepEqual(env("http://127.0.0.1:8787"), { url: "http://127.0.0.1:8787", token: "tok" });
  // Plain http anywhere else would send the token in the clear.
  assert.equal(env("http://submit.example.workers.dev"), null);
  assert.equal(env("not a url"), null);
  assert.equal(env(""), null);
  assert.equal(env("https://submit.example.workers.dev", ""), null);
  assert.equal(storeConfigFromEnv({}), null);
});

test("saveSubmission never throws, whatever the transport does", async () => {
  for (const thrown of ["a string", null, new Error("boom")]) {
    const result = await save(scripted(() => { throw thrown; }));
    assert.equal(result.ok, false);
  }
});
