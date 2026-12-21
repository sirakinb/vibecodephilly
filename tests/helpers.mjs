// Local stand-ins for the services the submit action talks to. Nothing here leaves the
// machine: the real Worker code runs in-process, and its D1 binding is an in-memory
// SQLite database built from the real migrations.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.ts";

const migrationsDir = new URL("../migrations/", import.meta.url);

export const STORE = { url: "https://submissions.test.invalid", token: "test-worker-token" };
export const CRM = { url: "https://crm.test.invalid", token: "test-crm-token" };

const migrationFiles = () => readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();

// Applies migrations in order. With `through` (a number such as 5), stops after that
// one, so a test can load data the way the real database held it and then call
// `migrate` to run the rest.
export function migrate(db, { after = 0, through = Infinity } = {}) {
  for (const file of migrationFiles()) {
    const n = Number(file.slice(0, 4));
    if (n > after && n <= through) db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  }
  return db;
}

export function openDb(options) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return migrate(db, options);
}

export const rows = (db, sql = "SELECT * FROM submissions ORDER BY submitted_at, id") => db.prepare(sql).all().map((r) => ({ ...r }));

export const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// The slice of the D1 binding API the Worker uses, backed by SQLite: prepared
// statements with `first`, `all` and `run`, and `batch`, which D1 runs as one
// transaction.
// `tally`, when given, counts what Cloudflare's free plan limits per run: every
// statement that reaches the database, whether sent alone or inside a batch.
export function binding(db, tally = { queries: 0 }) {
  const copy = (row) => ({ ...row });
  const changes = () => Number(db.prepare("SELECT changes() AS n").get().n);
  const statement = (sql, values = []) => {
    // Runs now and returns what D1 would: the rows (for a SELECT or RETURNING) and how
    // many rows a write touched.
    const exec = () => {
      tally.queries++;
      const before = Number(db.prepare("SELECT total_changes() AS n").get().n);
      const results = db.prepare(sql).all(...values).map(copy);
      const wrote = Number(db.prepare("SELECT total_changes() AS n").get().n) > before;
      return { success: true, results, meta: { changes: wrote ? changes() : 0 } };
    };
    return {
      bind: (...next) => statement(sql, next),
      first: async () => {
        tally.queries++;
        const row = db.prepare(sql).get(...values);
        return row ? copy(row) : null;
      },
      all: async () => exec(),
      run: async () => exec(),
      exec,
    };
  };
  return {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const results = statements.map((s) => s.exec());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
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

// An event with a small guest list, for the door and admin tests. Jordan has both a
// Partiful and an Eventbrite RSVP; Taylor Reed is on the list twice as different
// people; Robin has no email.
export const EVENT = "ai-holiday-soiree-2026-12-21";
export const PAST_EVENT = "brunch-and-building-2026-12-12";

export function addEvent(db, id, over = {}) {
  const row = { id, title: "AI Holiday Soirée", starts_at: "2026-12-21T22:30:00.000Z", venue: "The Ritz-Carlton Residences", created_at: "2026-12-01T00:00:00.000Z", ...over };
  db.prepare("INSERT INTO events (id, title, starts_at, venue, created_at) VALUES (?, ?, ?, ?, ?)").run(row.id, row.title, row.starts_at, row.venue, row.created_at);
}

let nextGuest = 0;
export function addGuest(db, over = {}) {
  const email = over.email === undefined ? `guest${++nextGuest}@example.com` : over.email;
  const row = {
    id: crypto.randomUUID(),
    event_id: EVENT,
    source: "partiful",
    external_id: crypto.randomUUID(),
    name: "Guest Person",
    status: "going",
    party_size: 1,
    answers: "[]",
    registered_at: "2026-12-10T15:00:00.000Z",
    first_synced_at: "2026-12-15T00:00:00.000Z",
    last_synced_at: "2026-12-15T00:00:00.000Z",
    ...over,
    email,
    email_normalized: email ? email.toLowerCase() : null,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO registrations (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
  return row;
}

export function doorDb() {
  const db = openDb();
  addEvent(db, EVENT);
  addEvent(db, PAST_EVENT, { title: "Brunch & Building", starts_at: "2026-12-12T15:00:00.000Z", venue: "iMunch Cafe" });
  const guests = {
    jordan: addGuest(db, { name: "Jordan Smith", email: "Jordan@Example.com", party_size: 2, answers: JSON.stringify([{ questionId: "q1", question: "What are you building?", answer: "A door app" }]) }),
    jordanEventbrite: addGuest(db, { name: "Jordan A. Smith", email: "jordan@example.com", source: "eventbrite" }),
    sam: addGuest(db, { name: "Sam Lee", email: "sam@company.com" }),
    maybe: addGuest(db, { name: "Morgan Hall", email: "morgan@example.com", status: "maybe" }),
    declined: addGuest(db, { name: "Casey Diaz", email: "casey@example.com", status: "declined" }),
    taylorOne: addGuest(db, { name: "Taylor Reed", email: "taylor.one@example.com" }),
    taylorTwo: addGuest(db, { name: "Taylor Reed", email: "taylor.two@example.com" }),
    robin: addGuest(db, { name: "Robin  Vale", email: null }),
  };
  // Sam said they were going to an earlier event; Jordan did not.
  addGuest(db, { event_id: PAST_EVENT, name: "Sam Lee", email: "sam@company.com", registered_at: "2026-12-02T10:00:00.000Z" });
  return { db, guests };
}
