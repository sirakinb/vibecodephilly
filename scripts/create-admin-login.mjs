// Creates an admin login for the portal at /admin. Prints the passcode once, to the
// terminal, and writes the SQL that stores the login (the hash only, never the
// passcode) to standard output, to run with wrangler. It does not touch any database.
//
//   node scripts/create-admin-login.mjs "<label>" <role> [event-id] > /tmp/login.sql
//   wrangler d1 execute vibecodephilly --remote --file /tmp/login.sql
//   rm /tmp/login.sql
//
// <label> says who or what the login is for ("Aki", "Door tablet 1").
// <role> is one of:
//   master   everything, including private guest details
//   events   every event, door view only
//   event    one event, door view only (needs the event's id)
//
// To switch a login off later (the id is the part of the passcode between the
// underscores, and is also printed here):
//   wrangler d1 execute vibecodephilly --remote --command "UPDATE admin_logins SET revoked_at = datetime('now') WHERE id = '<id>'"
import { createPasscode } from "../src/lib/door/passcode.ts";
import { EVENT_ID, isRole } from "../src/lib/door/rules.ts";

const quote = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);

// The login row as SQL. Values are written as SQL text, so every one goes through quote().
export function buildSql(login, now) {
  return (
    "INSERT INTO admin_logins (id, label, role, event_id, passcode_salt, passcode_hash, passcode_iterations, created_at) VALUES (" +
    [login.id, login.label, login.role, login.eventId, login.salt, login.hash].map(quote).join(", ") +
    `, ${Number(login.iterations)}, ${quote(now)});`
  );
}

// Checks the arguments and makes the passcode. Returns an error message instead of
// throwing, so the command line can print it.
export async function createLogin(label, role, eventId) {
  const name = typeof label === "string" ? label.trim() : "";
  if (!name || name.length > 100) return { error: "the label must be 1 to 100 characters" };
  if (!isRole(role)) return { error: "the role must be master, events or event" };
  if (role === "event" && !(typeof eventId === "string" && EVENT_ID.test(eventId))) return { error: "an event login needs the event's id, for example ai-holiday-soiree-2026-12-21" };
  if (role !== "event" && eventId) return { error: `a ${role} login is not tied to an event; leave the event id off` };
  const made = await createPasscode();
  return { passcode: made.passcode, login: { id: made.id, label: name, role, eventId: role === "event" ? eventId : null, salt: made.salt, hash: made.hash, iterations: made.iterations } };
}

if (import.meta.main) {
  const [label, role, eventId] = process.argv.slice(2);
  const made = await createLogin(label, role, eventId);
  if (made.error) {
    console.error(`${made.error}\nusage: node scripts/create-admin-login.mjs "<label>" <master|events|event> [event-id] > /tmp/login.sql`);
    process.exit(2);
  }
  process.stdout.write(buildSql(made.login, new Date().toISOString()) + "\n");

  // The passcode goes to the terminal (stderr), never into the SQL file.
  const scope = made.login.role === "event" ? `event ${made.login.eventId}` : made.login.role === "events" ? "all events, door view" : "everything";
  console.error(`\nLogin for ${made.login.label} (${scope})`);
  console.error(`  id        ${made.login.id}`);
  console.error(`  passcode  ${made.passcode}`);
  console.error("\nThis is the only time the passcode is shown. Pass it on privately.");
  if (process.stdout.isTTY) console.error("The SQL above is not saved anywhere: run again with > /tmp/login.sql to keep it.");
}
