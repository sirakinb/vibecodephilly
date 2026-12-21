// Stand-ins for the outside services the sync talks to. Each is a small in-memory
// model with the same addresses and reply shapes as the real one, so the real Worker
// code runs against it unchanged. Everyone in here is made up.
import { json } from "./helpers.mjs";

const fire = (v) => {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (Number.isInteger(v)) return { integerValue: String(v) };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fire) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fire(x)])) } };
};

export const PARTIFUL = { userId: "hostuid0000000000000000000001", refreshToken: "refresh-token-one", apiKey: "public-web-key" };

// Partiful: Google's token exchange, the two home-page calls and Firestore.
//   events: [{ id, title, startDate, endDate, timezone, status, ownerIds, location, when, questions, guests }]
//   guests: [{ id, name, status, count, rsvpDate, rsvpMessage, userId, answers: { questionId: value } }]
export function fakePartiful(events = []) {
  const state = { events, calls: [], fail: {}, issue: PARTIFUL.refreshToken, pageSizes: [] };
  const authed = (init) => new Headers(init.headers).get("Authorization") === "Bearer id-token-one";
  const home = (e) => ({ id: e.id, title: e.title, startDate: e.startDate, endDate: e.endDate ?? null, timezone: e.timezone ?? "America/New_York", status: e.status ?? "PUBLISHED", ownerIds: e.ownerIds ?? [PARTIFUL.userId], location: e.location ?? null, guestCount: e.guests?.length ?? 0 });
  const doc = (event, g) => ({
    name: `projects/getpartiful/databases/(default)/documents/events/${event.id}/guests/${g.id}`,
    fields: {
      ...(g.name !== undefined && { name: fire(g.name) }),
      status: fire(g.status ?? "GOING"),
      ...(g.count !== undefined && { count: fire(g.count) }),
      ...(g.rsvpDate && { rsvpDate: { timestampValue: g.rsvpDate } }),
      ...(g.rsvpMessage && { rsvpMessage: fire(g.rsvpMessage) }),
      ...(g.userId && { user: { referenceValue: `projects/getpartiful/databases/(default)/documents/users/${g.userId}` } }),
      ...(g.answers && { questionnaireResponse: fire({ answers: g.answers }) }),
    },
  });
  const handlers = {
    "securetoken.googleapis.com": async (url, init) => {
      state.calls.push("token");
      const form = new URLSearchParams(init.body);
      if (state.fail.token) return json(state.fail.token, { error: { message: "TOKEN_EXPIRED" } });
      if (url.searchParams.get("key") !== PARTIFUL.apiKey || form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== PARTIFUL.refreshToken) return json(400, { error: { message: "INVALID_REFRESH_TOKEN" } });
      return json(200, { id_token: "id-token-one", refresh_token: state.issue, user_id: PARTIFUL.userId, expires_in: "3600" });
    },
    "api.partiful.com": async (url, init) => {
      const fn = url.pathname.slice(1);
      state.calls.push(fn);
      if (!authed(init) || JSON.parse(init.body).data.userId !== PARTIFUL.userId) return json(401, { error: { message: "Unauthenticated", status: "UNAUTHENTICATED" } });
      if (state.fail.home) return json(state.fail.home, { error: { message: "Internal", status: "INTERNAL" } });
      if (fn === "getMyUpcomingEventsForHomePage") return json(200, { result: { data: { upcomingEvents: state.events.filter((e) => e.when !== "past").map(home) } } });
      if (fn === "getMyPastEventsForHomePage") return json(200, { result: { data: { pastEvents: state.events.filter((e) => e.when === "past").map(home) } } });
      return json(404, {});
    },
    "firestore.googleapis.com": async (url, init) => {
      const path = decodeURIComponent(url.pathname).split("/documents/")[1] ?? "";
      const [, id, sub] = path.split("/");
      state.calls.push(sub ? `guests:${id}` : `event:${id}`);
      if (!authed(init)) return json(401, { error: { message: "Unauthenticated", status: "UNAUTHENTICATED" } });
      const event = state.events.find((e) => e.id === id);
      if (!event) return json(404, { error: { message: "Not found", status: "NOT_FOUND" } });
      if (!sub) return json(200, { name: `events/${id}`, fields: { questionnaireVersions: fire([{ questions: event.questions ?? [] }]) } });
      const size = Number(url.searchParams.get("pageSize"));
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      state.pageSizes.push(size);
      // `fail.guestsFrom` breaks the guest list from that offset on.
      if (state.fail.guestsFrom !== undefined && from >= state.fail.guestsFrom) return json(state.fail.guests ?? 500, { error: { message: "Internal", status: "INTERNAL" } });
      const guests = event.guests ?? [];
      return json(200, { documents: guests.slice(from, from + size).map((g) => doc(event, g)), ...(from + size < guests.length && { nextPageToken: String(from + size) }) });
    },
  };
  return { state, handlers };
}

export const EVENTBRITE_TOKEN = "eventbrite-token-one";

// Eventbrite's organization events and event attendees, 50 a page unless told otherwise.
//   events: [{ id, name, start, end, timezone, status, venue, address, attendees }]
export function fakeEventbrite(events = [], { pageSize = 50 } = {}) {
  const state = { events, calls: [], fail: {} };
  const page = (list, url, key, map) => {
    const from = Number(url.searchParams.get("continuation") ?? 0);
    const more = from + pageSize < list.length;
    return json(200, { pagination: { has_more_items: more, ...(more && { continuation: String(from + pageSize) }) }, [key]: list.slice(from, from + pageSize).map(map) });
  };
  const handlers = {
    "www.eventbriteapi.com": async (url, init) => {
      if (new Headers(init.headers).get("Authorization") !== `Bearer ${EVENTBRITE_TOKEN}`) return json(401, { error: "INVALID_AUTH", error_description: "The OAuth token you provided was invalid." });
      const organization = /^\/v3\/organizations\/(\d+)\/events\/$/.exec(url.pathname);
      const attendees = /^\/v3\/events\/(\d+)\/attendees\/$/.exec(url.pathname);
      if (organization) {
        state.calls.push("events");
        if (state.fail.events) return json(state.fail.events, { error: "INTERNAL_ERROR" });
        if (organization[1] !== "3023523405048") return json(404, { error: "NOT_FOUND" });
        return page(state.events, url, "events", (e) => ({
          id: e.id,
          name: { text: e.name },
          start: { utc: e.start, timezone: e.timezone ?? "America/New_York" },
          end: { utc: e.end ?? null },
          status: e.status ?? "live",
          venue: e.venue ? { name: e.venue, address: { localized_address_display: e.address ?? "" } } : null,
        }));
      }
      if (attendees) {
        state.calls.push(`attendees:${attendees[1]}`);
        const from = Number(url.searchParams.get("continuation") ?? 0);
        if (state.fail.attendeesFrom !== undefined && from >= state.fail.attendeesFrom) return json(state.fail.attendees ?? 500, { error: "INTERNAL_ERROR" });
        const event = state.events.find((e) => e.id === attendees[1]);
        if (!event) return json(404, { error: "NOT_FOUND" });
        return page(event.attendees ?? [], url, "attendees", (a) => a);
      }
      return json(404, { error: "NOT_FOUND" });
    },
  };
  return { state, handlers };
}

export const RESEND_KEY = "re_test_key_one";
export const AUDIENCE = "d64d6ca4-f374-454d-adda-7a8acfd85ab0";

// Resend's contacts for one audience. Any call to another audience is recorded in
// `state.strays` and refused, so a test can show none was ever made.
export function fakeResend(contacts = []) {
  let n = 0;
  const state = { contacts: new Map(), calls: [], strays: [], fail: {}, limitAfter: Infinity, onDuplicate: "conflict" };
  const add = (c) => {
    const id = c.id ?? `made-${String(++n).padStart(4, "0")}`;
    state.contacts.set(id, { id, email: c.email, first_name: c.first_name ?? null, last_name: c.last_name ?? null, unsubscribed: c.unsubscribed === true, created_at: c.created_at ?? "2026-03-21 10:00:00.991919+00" });
    return state.contacts.get(id);
  };
  contacts.forEach(add);
  const byEmail = (email) => [...state.contacts.values()].find((c) => c.email.toLowerCase() === String(email).toLowerCase());
  const handlers = {
    "api.resend.com": async (url, init) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      state.calls.push({ method, path: url.pathname, body });
      if (new Headers(init.headers).get("Authorization") !== `Bearer ${RESEND_KEY}`) return json(401, { name: "missing_api_key", message: "Missing API key" });
      const match = /^\/audiences\/([^/]+)\/contacts(?:\/(.+))?$/.exec(url.pathname);
      if (!match || match[1] !== AUDIENCE) {
        state.strays.push({ method, path: url.pathname });
        return json(404, { name: "not_found", message: "Audience not found" });
      }
      if (state.calls.length > state.limitAfter) return json(429, { name: "rate_limit_exceeded", message: "Too many requests" });
      if (state.fail[method]) return json(state.fail[method], { name: "internal_server_error", message: "Something went wrong" });
      const target = match[2] ? decodeURIComponent(match[2]) : null;
      if (method === "GET" && !target) {
        const all = [...state.contacts.values()];
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const after = url.searchParams.get("after");
        const from = after ? all.findIndex((c) => c.id === after) + 1 : 0;
        return json(200, { object: "list", has_more: from + limit < all.length, data: all.slice(from, from + limit) });
      }
      if (method === "POST" && !target) {
        if (!/^\S+@\S+\.\S+$/.test(body.email ?? "") || body.email.includes("refuse")) return json(422, { name: "validation_error", message: "Invalid `email` field." });
        const existing = byEmail(body.email);
        if (existing && state.onDuplicate === "conflict") return json(409, { name: "invalid_idempotent_request", message: "Contact already exists" });
        if (existing) return json(200, { object: "contact", id: existing.id });
        return json(201, { object: "contact", id: add(body).id });
      }
      const contact = target ? (state.contacts.get(target) ?? byEmail(target)) : null;
      if (!contact) return json(404, { name: "not_found", message: "Contact not found" });
      if (method === "GET") return json(200, { object: "contact", ...contact });
      if (method === "PATCH") {
        for (const key of ["first_name", "last_name", "unsubscribed"]) if (key in body) contact[key] = body[key];
        return json(200, { object: "contact", id: contact.id });
      }
      if (method === "DELETE") {
        state.contacts.delete(contact.id);
        return json(200, { object: "contact", contact: contact.id, deleted: true });
      }
      return json(405, {});
    },
  };
  return { state, handlers, add, byEmail };
}
