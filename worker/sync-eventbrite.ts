// Eventbrite: the organization's events and their attendees, through its official API
// (secret EVENTBRITE_TOKEN).
import { toRegistrations, type EventbriteAttendee } from "../src/lib/events/eventbrite";
import type { Env } from "./http";
import { linkPeople } from "./identity";
import { nextListing, nextLook, saveListings, syncGuests, type Listing } from "./sync-events";
import { HOUR, SyncFailure, call, expect, safeError, type Outcome, type RunContext } from "./sync-shared";

const API = "https://www.eventbriteapi.com/v3";
// Vibe Code Philly's organization on Eventbrite.
export const EVENTBRITE_ORGANIZATION = "3023523405048";

const DISCOVER_EVERY = HOUR;
// Eventbrite pages hold 50. Two pages of events and five of attendees per run.
const MAX_EVENT_PAGES = 2;
const MAX_ATTENDEE_PAGES = 5;

type Paging = { has_more_items?: boolean; continuation?: string };
type EventbriteEvent = {
  id?: string;
  name?: { text?: string };
  start?: { utc?: string; timezone?: string };
  end?: { utc?: string };
  status?: string;
  venue?: { name?: string; address?: { localized_address_display?: string } } | null;
};

const CLOSED = ["draft", "canceled", "cancelled", "deleted"];
const iso = (v: unknown) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};
const next = (paging?: Paging) => (paging?.has_more_items && paging.continuation ? paging.continuation : null);

async function discover(headers: Record<string, string>): Promise<Listing[]> {
  const listings: Listing[] = [];
  let continuation: string | null = null;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const query = new URLSearchParams({ order_by: "start_desc", expand: "venue", page_size: "50" });
    if (continuation) query.set("continuation", continuation);
    const reply = await call<{ events?: EventbriteEvent[]; pagination?: Paging }>("eventbrite events", `${API}/organizations/${EVENTBRITE_ORGANIZATION}/events/?${query}`, { headers });
    const data = expect("eventbrite events", reply);
    if (!Array.isArray(data.events)) throw new SyncFailure("eventbrite events: the reply was not in the expected shape");
    for (const e of data.events) {
      if (typeof e.id !== "string" || !/^[0-9]{5,30}$/.test(e.id)) continue;
      const status = typeof e.status === "string" ? e.status : null;
      listings.push({
        externalId: e.id,
        title: typeof e.name?.text === "string" ? e.name.text.trim().slice(0, 200) : "",
        startsAt: iso(e.start?.utc),
        endsAt: iso(e.end?.utc),
        timeZone: typeof e.start?.timezone === "string" ? e.start.timezone : null,
        venue: [e.venue?.name, e.venue?.address?.localized_address_display].filter((part): part is string => typeof part === "string" && Boolean(part.trim())).join(", ").slice(0, 300) || null,
        status,
        open: !(status && CLOSED.includes(status.toLowerCase())),
      });
    }
    continuation = next(data.pagination);
    if (!continuation) break;
  }
  return listings;
}

async function attendeePage(headers: Record<string, string>, eventId: string, token: string | null) {
  const reply = await call<{ attendees?: EventbriteAttendee[]; pagination?: Paging }>("eventbrite attendees", `${API}/events/${eventId}/attendees/${token ? `?continuation=${encodeURIComponent(token)}` : ""}`, { headers });
  const data = expect("eventbrite attendees", reply);
  if (!Array.isArray(data.attendees)) throw new SyncFailure("eventbrite attendees: the reply was not in the expected shape");
  return { registrations: toRegistrations(data.attendees), next: next(data.pagination) };
}

export async function eventbrite(env: Env, context: RunContext): Promise<Outcome> {
  if (!env.EVENTBRITE_TOKEN) return { ok: false, counts: {}, error: "eventbrite: EVENTBRITE_TOKEN is not set" };
  const { now } = context;
  const headers = { Authorization: `Bearer ${env.EVENTBRITE_TOKEN}` };
  const discoveredAt = typeof context.cursor.discoveredAt === "string" ? Date.parse(context.cursor.discoveredAt) : NaN;
  const discoveryDue = context.force || Number.isNaN(discoveredAt) || now - discoveredAt >= DISCOVER_EVERY;

  let picked = await nextListing(env.DB, "eventbrite", now, context.force);
  if (!discoveryDue && !picked.listing) return { idle: true, ok: true, counts: {}, nextInMs: nextLook(picked.near) };

  const counts: Record<string, number> = {};
  const errors: string[] = [];
  let cursor: unknown;

  if (discoveryDue) {
    try {
      Object.assign(counts, await saveListings(env.DB, "eventbrite", await discover(headers)));
      cursor = { discoveredAt: new Date(now).toISOString() };
      picked = await nextListing(env.DB, "eventbrite", now, context.force);
    } catch (err) {
      errors.push(safeError(err));
    }
  }

  if (picked.listing) {
    const { listing } = picked;
    try {
      Object.assign(counts, await syncGuests(env.DB, "eventbrite", listing, (token) => attendeePage(headers, listing.externalId, token), MAX_ATTENDEE_PAGES));
    } catch (err) {
      if (err instanceof SyncFailure) Object.assign(counts, err.counts);
      errors.push(safeError(err));
    }
    if (counts.guests) {
      const linked = await linkPeople(env.DB, { limit: 400 });
      Object.assign(counts, { people_linked: linked.linked, people_created: linked.created, people_merged: linked.merged, contacts_added: linked.contacts });
    }
  }

  return {
    ok: errors.length === 0,
    counts,
    error: errors.join(" | ") || undefined,
    cursor,
    more: errors.length === 0 && (picked.waiting > 0 || (Boolean(picked.listing) && !counts.lists_finished)),
    nextInMs: nextLook(picked.near),
  };
}
