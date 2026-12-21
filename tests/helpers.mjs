// Local stand-ins for the services the submit action talks to. Nothing here leaves the
// machine: the real Worker code runs in-process, and its D1 binding is an in-memory
// SQLite database built from the real migrations.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.ts";

const migrationsDir = new URL("../migrations/", import.meta.url);

export const STORE = { url: "https://submissions.test.invalid", token: "test-worker-token" };
export const CRM = { url: "https://crm.test.invalid", token: "test-crm-token" };

export function openDb() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  }
  return db;
}

export const rows = (db, sql = "SELECT * FROM submissions ORDER BY submitted_at, id") => db.prepare(sql).all().map((r) => ({ ...r }));

export const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// The slice of the D1 binding API the Worker uses, backed by SQLite.
export function binding(db) {
  return {
    prepare: (sql) => ({
      bind: (...values) => ({
        first: async () => {
          const row = db.prepare(sql).get(...values);
          return row ? { ...row } : null;
        },
      }),
    }),
  };
}

// Runs the real Worker against the given database, as a handler for `router`.
export function fakeWorker(db, env = {}) {
  return (url, init) => worker.fetch(new Request(url, init), { DB: binding(db), SUBMISSIONS_TOKEN: STORE.token, ...env });
}

// Emulates the CRM's contact upsert: an identifier-only call reads (or creates) the
// contact, and a call carrying tags and notes replaces them.
export function fakeCrm() {
  const contacts = new Map();
  const handler = async (url, init) => {
    if (url.pathname !== "/v1/crm/contacts/upsert" || init.method !== "POST") return json(404, {});
    if (new Headers(init.headers).get("Authorization") !== `Bearer ${CRM.token}`) return json(401, {});
    const body = JSON.parse(init.body);
    const contact = contacts.get(body.external_id) ?? { tags: [], notes: null };
    contacts.set(body.external_id, { ...contact, ...body });
    return json(200, { contact: contacts.get(body.external_id) });
  };
  return { handler, contacts };
}

// A fetch that sends each request to the matching fake and records it. A host with no
// fake throws, so a test can never fall through to a real service.
export function router(handlers) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push({ host: url.host, url: url.href, init });
    const handler = handlers[url.host];
    if (!handler) throw new Error(`Unmocked network call to ${url.href}`);
    return handler(url, init);
  };
  return { fetch, calls, to: (host) => calls.filter((c) => c.host === host) };
}

// Builds FormData the way the browser submits a form: arrays become repeated keys.
export function form(values) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) for (const v of [].concat(value)) data.append(key, v);
  return data;
}

// A complete, valid submission for each form.
export const valid = {
  talent: {
    kind: "talent",
    name: "Jordan Smith",
    email: "Jordan@Example.com",
    linkedin: "https://linkedin.com/in/jordan",
    portfolio: "",
    skills: ["Development", "Other"],
    skillsOther: "Robotics",
    level: "A few years",
    tools: ["Cursor", "Other"],
    toolsOther: "My own agent",
    looking: ["Freelance"],
    about: "Building things.",
  },
  partner: {
    kind: "partner",
    name: "Sam Lee",
    email: "sam@company.com",
    org: "Acme Co",
    website: "acme.example.com",
    type: ["Hosting an event", "Something else"],
    typeOther: "A hack night",
    details: "We have a room for 80.",
  },
  speak: {
    kind: "speak",
    name: "Riley Park",
    email: "riley@example.com",
    format: "5 min demo",
    title: "How I automated my inbox",
    pitch: "A live walkthrough.",
    link: "",
  },
  showcase: {
    kind: "showcase",
    name: "Casey Diaz",
    email: "casey@example.com",
    project: "Inbox Zero Bot",
    url: "https://inboxzero.example.com",
    stack: ["Claude / Claude Code"],
    description: "Sorts your email.",
  },
  program: {
    kind: "program",
    name: "Morgan Hall",
    email: "morgan@example.com",
    track: "Start an AI business",
    format: "Online",
    level: "Use it sometimes",
    about: "",
  },
};
