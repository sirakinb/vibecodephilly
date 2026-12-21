// Loads an event's Eventbrite attendees into the D1 database, by hand. The Worker's
// scheduled sync (worker/sync-eventbrite.ts) normally does this. This is the fallback.
// Safe to re-run: each attendee updates their own row.
//
//   EVENTBRITE_TOKEN=... node scripts/import-eventbrite.mjs <eventbrite-event-id> <event-id> > /tmp/guests.sql
//   wrangler d1 execute vibecodephilly --remote --file /tmp/guests.sql
//   rm /tmp/guests.sql        (it holds guests' details)
//
// <event-id> is the event's id in the `events` table, which must already exist.
import { toRegistrations } from "../src/lib/events/eventbrite.ts";
import { buildSql } from "./import-partiful.mjs";

if (import.meta.main) {
  const [eventbriteEvent, eventId] = process.argv.slice(2);
  const token = process.env.EVENTBRITE_TOKEN?.trim();
  if (!eventbriteEvent || !eventId || !token) {
    console.error("usage: EVENTBRITE_TOKEN=... node scripts/import-eventbrite.mjs <eventbrite-event-id> <event-id>");
    process.exit(2);
  }
  const attendees = [];
  for (let continuation = ""; ; ) {
    const res = await fetch(`https://www.eventbriteapi.com/v3/events/${encodeURIComponent(eventbriteEvent)}/attendees/${continuation && `?continuation=${continuation}`}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const page = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(page?.attendees)) {
      console.error(`Eventbrite returned HTTP ${res.status}. Nothing was written.`);
      process.exit(1);
    }
    attendees.push(...page.attendees);
    if (!page.pagination?.has_more_items) break;
    continuation = page.pagination.continuation;
  }
  const registrations = toRegistrations(attendees);
  process.stdout.write(buildSql(eventId, registrations, new Date().toISOString()) + "\n");
  console.error(`attendees: ${registrations.length}, with email: ${registrations.filter((r) => r.email).length}, going: ${registrations.filter((r) => r.status === "going").length}`);
}
