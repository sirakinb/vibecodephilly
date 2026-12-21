// The parked CRM sync (src/lib/crm.ts). Nothing on the site calls it at the moment;
// these keep it working for when the CRM is connected again.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { syncToCrm } from "../src/lib/crm.ts";
import { CRM, fakeCrm, json, router } from "./helpers.mjs";

const HOST = new URL(CRM.url).host;
const realFetch = globalThis.fetch;
const realEnv = { MANOR_API_TOKEN: process.env.MANOR_API_TOKEN, MANOR_API_URL: process.env.MANOR_API_URL };
const entry = (over = {}) => ({ kind: "partner", submittedAt: "2026-12-20T17:00:00.000Z", name: "Sam Lee", email: "sam@company.com", org: "Acme Co", type: ["Sponsoring", "Something else: A hack night"], ...over });
let crm, net, error;

beforeEach(() => {
  Object.assign(process.env, { MANOR_API_TOKEN: CRM.token, MANOR_API_URL: CRM.url });
  crm = fakeCrm();
  net = router({ [HOST]: crm.handler });
  globalThis.fetch = net.fetch;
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

test("a submission becomes a tagged contact with a dated note", async () => {
  await syncToCrm("partner", "Sam Lee", "sam@company.com", entry());

  const contact = crm.contacts.get("sam@company.com");
  assert.deepEqual([contact.first_name, contact.last_name, contact.company], ["Sam", "Lee", "Acme Co"]);
  assert.deepEqual(contact.tags, ["website", "partner"]);
  assert.equal(contact.notes, "Partner inquiry, Dec 20, 2026\nOrganization: Acme Co\nInterested in: Sponsoring, Something else: A hack night");
});

test("a second form adds its tag and note; an identical resubmit adds nothing", async () => {
  await syncToCrm("partner", "Sam Lee", "sam@company.com", entry());
  await syncToCrm("partner", "Sam Lee", "sam@company.com", entry({ submittedAt: "2026-12-21T17:00:00.000Z" }));
  await syncToCrm("program", "Sam Lee", "sam@company.com", { kind: "program", submittedAt: "2026-12-22T17:00:00.000Z", name: "Sam Lee", email: "sam@company.com", track: "Train my team" });

  const contact = crm.contacts.get("sam@company.com");
  assert.deepEqual(contact.tags, ["website", "partner", "program"]);
  assert.equal(contact.notes.split("Partner inquiry").length - 1, 1);
  assert.match(contact.notes, /\n\nProgram waitlist, Dec 22, 2026\nWants to: Train my team$/);
});

test("a CRM failure or a missing token is logged, never thrown", async () => {
  globalThis.fetch = router({ [HOST]: async () => json(500, { error: "down" }) }).fetch;
  await syncToCrm("partner", "Sam Lee", "sam@company.com", entry());
  assert.equal(error.mock.calls.at(-1).arguments[0], "[crm] sync failed");

  delete process.env.MANOR_API_TOKEN;
  globalThis.fetch = net.fetch;
  await syncToCrm("partner", "Sam Lee", "sam@company.com", entry());
  assert.equal(net.calls.length, 0);
  assert.match(error.mock.calls.at(-1).arguments[0], /MANOR_API_TOKEN is not set/);
});
