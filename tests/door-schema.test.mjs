// The door and admin migrations (0004, 0005): what the database itself refuses, and
// that 0004 applies cleanly to a database that already holds check-ins.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { EVENT, PAST_EVENT, doorDb, rows } from "./helpers.mjs";

const migrationsDir = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
const arrive = (db, over = {}) => {
  const row = { id: crypto.randomUUID(), event_id: EVENT, registration_id: null, name: "Dana Fox", email: null, email_normalized: null, party_size: 1, method: "self", checked_in_at: "2026-12-21T22:45:00.000Z", ...over };
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO check_ins (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
  return row;
};

test("migrations are numbered in order and the three applied ones are untouched in name", () => {
  assert.deepEqual(files.slice(0, 3), ["0001_create_submissions.sql", "0002_events_and_registrations.sql", "0003_email_contacts.sql"]);
  assert.deepEqual(files.map((f) => f.slice(0, 4)), files.map((_, i) => String(i + 1).padStart(4, "0")));
});

test("the database lets one person arrive once per event, however the rows are written", () => {
  const { db, guests } = doorDb();
  arrive(db, { registration_id: guests.sam.id, email: "sam@company.com", email_normalized: "sam@company.com" });
  // The same registration, or the same address under another registration or none.
  assert.throws(() => arrive(db, { registration_id: guests.sam.id }), /UNIQUE/);
  assert.throws(() => arrive(db, { email: "sam@company.com", email_normalized: "sam@company.com" }), /UNIQUE/);
  assert.throws(() => arrive(db, { registration_id: guests.jordan.id, email_normalized: "sam@company.com" }), /UNIQUE/);
  // The same address at another event is a different arrival; so are two people with no email.
  arrive(db, { event_id: PAST_EVENT, email_normalized: "sam@company.com" });
  arrive(db);
  arrive(db);
  assert.throws(() => arrive(db, { email_normalized: "Dana@Example.com" }), /CHECK/);
  assert.throws(() => arrive(db, { event_id: "no-such-event" }), /FOREIGN KEY/);
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 4);
});

test("birthdays hold a real month and day, one per address", () => {
  const { db } = doorDb();
  const add = (email, month, day) => db.prepare("INSERT INTO birthdays (email_normalized, month, day, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')").run(email, month, day);
  add("sam@company.com", 2, 29);
  assert.throws(() => add("sam@company.com", 3, 1), /UNIQUE/);
  assert.throws(() => add("a@example.com", 13, 1), /CHECK/);
  assert.throws(() => add("a@example.com", 0, 1), /CHECK/);
  assert.throws(() => add("a@example.com", 1, 32), /CHECK/);
  assert.throws(() => add("A@Example.com", 1, 1), /CHECK/);
  // There is no column for a year.
  assert.deepEqual(db.prepare("SELECT name FROM pragma_table_info('birthdays')").all().map((c) => c.name), ["email_normalized", "month", "day", "source_check_in_id", "created_at", "updated_at"]);
});

test("an admin login has a known role, and an event exactly when its role is event", () => {
  const { db } = doorDb();
  const add = (id, role, eventId) => db.prepare("INSERT INTO admin_logins (id, label, role, event_id, passcode_salt, passcode_hash, passcode_iterations, created_at) VALUES (?, 'Label', ?, ?, 'aa', 'bb', 1000, 'now')").run(id, role, eventId);
  add("aaaaaaaa", "master", null);
  add("bbbbbbbb", "events", null);
  add("cccccccc", "event", EVENT);
  assert.throws(() => add("dddddddd", "event", null), /CHECK/);
  assert.throws(() => add("dddddddd", "master", EVENT), /CHECK/);
  assert.throws(() => add("dddddddd", "owner", null), /CHECK/);
  assert.throws(() => add("dddddddd", "event", "no-such-event"), /FOREIGN KEY/);
  assert.throws(() => add("short", "master", null), /CHECK/);
  assert.throws(() => add("aaaaaaaa", "master", null), /UNIQUE/);
  // There is nowhere to put a passcode itself.
  assert.equal(db.prepare("SELECT name FROM pragma_table_info('admin_logins')").all().some((c) => c.name === "passcode"), false);
});

test("0004 applies to a database that already has check-ins, even duplicates of one address", () => {
  const db = new DatabaseSync(":memory:");
  for (const file of files.slice(0, 3)) db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  db.exec(`INSERT INTO events (id, title, created_at) VALUES ('${EVENT}', 'AI Holiday Soirée', 'now'), ('${PAST_EVENT}', 'Brunch', 'now')`);
  const old = (id, event, email, at) => db.prepare("INSERT INTO check_ins (id, event_id, name, email, method, checked_in_at) VALUES (?, ?, 'Someone', ?, 'staff', ?)").run(id, event, email, at);
  old("first", EVENT, "Sam@Company.com", "2026-12-21T22:00:00.000Z");
  old("second", EVENT, " sam@company.com ", "2026-12-21T22:05:00.000Z");
  old("elsewhere", PAST_EVENT, "sam@company.com", "2026-12-12T15:00:00.000Z");
  old("no-email", EVENT, null, "2026-12-21T22:10:00.000Z");
  old("blank", EVENT, "  ", "2026-12-21T22:11:00.000Z");

  for (const file of files.slice(3)) db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  // Every row survives. The earliest per address per event carries the address.
  assert.deepEqual(rows(db, "SELECT id, email_normalized FROM check_ins ORDER BY checked_in_at"), [
    { id: "elsewhere", email_normalized: "sam@company.com" },
    { id: "first", email_normalized: "sam@company.com" },
    { id: "second", email_normalized: null },
    { id: "no-email", email_normalized: null },
    { id: "blank", email_normalized: null },
  ]);
});
