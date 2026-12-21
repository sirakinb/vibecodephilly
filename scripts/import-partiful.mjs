// Loads an event's Partiful guests into the D1 database, by hand. The Worker's scheduled
// sync (worker/sync-partiful.ts) normally does this. This is the fallback for when
// Partiful's unofficial API stops working from the Worker. Needs partiful-pp-cli signed
// in on this machine. Safe to re-run: each guest updates their own row, and the sync
// gives new rows their person within a few minutes.
//
//   node scripts/import-partiful.mjs <partiful-event-id> <event-id> > /tmp/guests.sql
//   wrangler d1 execute vibecodephilly --remote --file /tmp/guests.sql
//   rm /tmp/guests.sql        (it holds guests' details)
//
// <event-id> is the event's id in the `events` table, which must already exist.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { toRegistrations } from "../src/lib/events/partiful.ts";

const quote = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);

// One upsert per guest. Values are written as SQL text, so every one goes through quote().
export function buildSql(eventId, registrations, now) {
  return registrations
    .map(
      (r) =>
        `INSERT INTO registrations (id, event_id, source, external_id, external_user_id, name, email, email_normalized, status, party_size, answers, note, registered_at, first_synced_at, last_synced_at) VALUES (` +
        [randomUUID(), eventId, r.source, r.externalId, r.externalUserId, r.name, r.email, r.emailNormalized, r.status].map(quote).join(", ") +
        `, ${Number(r.partySize)}, ` +
        [JSON.stringify(r.answers), r.note, r.registeredAt, now, now].map(quote).join(", ") +
        `) ON CONFLICT (event_id, source, external_id) DO UPDATE SET external_user_id = excluded.external_user_id, name = excluded.name, email = excluded.email, email_normalized = excluded.email_normalized, status = excluded.status, party_size = excluded.party_size, answers = excluded.answers, note = excluded.note, registered_at = excluded.registered_at, last_synced_at = excluded.last_synced_at;`,
    )
    .join("\n");
}

if (import.meta.main) {
  const [partifulEvent, eventId] = process.argv.slice(2);
  if (!partifulEvent || !eventId) {
    console.error("usage: node scripts/import-partiful.mjs <partiful-event-id> <event-id>");
    process.exit(2);
  }
  const cli = (...args) => JSON.parse(execFileSync("partiful-pp-cli", [...args, partifulEvent, "--json", "--no-input"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  const registrations = toRegistrations(cli("guests", "list"), cli("guests", "responses"));
  process.stdout.write(buildSql(eventId, registrations, new Date().toISOString()) + "\n");

  // A summary without anyone's details, on stderr so it stays out of the SQL.
  const count = (key) => registrations.reduce((all, r) => ({ ...all, [key(r)]: (all[key(r)] ?? 0) + 1 }), {});
  console.error(`guests: ${registrations.length}, with email: ${registrations.filter((r) => r.email).length}, with answers: ${registrations.filter((r) => r.answers.length).length}`);
  console.error(`by status: ${JSON.stringify(count((r) => r.status))}`);
  console.error(`expected at the door (going, with plus-ones): ${registrations.filter((r) => r.status === "going").reduce((n, r) => n + r.partySize, 0)}`);
}
