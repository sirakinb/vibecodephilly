// A stand-in for the parts of Partiful the MCP tools use (worker/mcp-partiful.ts): the
// home-page lists, one event's public and host views, and making, editing and
// publishing an event. Signing in is the same fake the sync's tests use. Every event
// and person in here is made up.
import { PARTIFUL, fakePartiful } from "./fakes.mjs";
import { json } from "./helpers.mjs";

const DOCS = "projects/getpartiful/databases/(default)/documents";
const TIMES = ["startDate", "endDate", "createdAt", "publishedAt"];

// Firestore's wrapping, each value naming its type. Times and references are told
// apart by the field they are in, as the real documents store them.
const fire = (v, key) => {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "string") return TIMES.includes(key) ? { timestampValue: v } : key === "owners" || key === "updatedBy" ? { referenceValue: v } : { stringValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => fire(x, key)) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fire(x, k)])) } };
};
const plain = (v) => {
  if ("nullValue" in v) return null;
  for (const kind of ["stringValue", "booleanValue", "doubleValue", "timestampValue", "referenceValue"]) if (kind in v) return v[kind];
  if ("integerValue" in v) return Number(v.integerValue);
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(plain);
  return Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, x]) => [k, plain(x)]));
};

// events: [{ id, title, startDate, endDate, timezone, status, ownerIds, location, description, isPublic, when, questions, ... }]
// Anything else on an event is kept as a field of its document.
export function fakePartifulAdmin(events = []) {
  const base = fakePartiful([]);
  const state = Object.assign(base.state, { events: new Map(), made: [], patches: [], located: [], published: [], bodies: [], createReturns: "id", refuse: {} });
  let n = 0;
  const add = (e) => {
    const { when, questions, ...fields } = e;
    const ownerIds = fields.ownerIds ?? [PARTIFUL.userId];
    state.events.set(e.id, {
      when: when ?? "upcoming",
      fields: {
        status: "PUBLISHED",
        timezone: "America/New_York",
        isPublic: false,
        visibility: "public",
        rsvpsEnabled: true,
        guestStatusCounts: {},
        ...fields,
        ownerIds,
        owners: ownerIds.map((uid) => `${DOCS}/users/${uid}`),
        ...(questions ? { questionnaireVersions: [{ questions: [{ id: "old", text: "An earlier question", type: "text" }] }, { questions }] } : {}),
      },
    });
  };
  events.forEach(add);

  const authed = (init) => new Headers(init.headers).get("Authorization") === "Bearer id-token-one";
  const fromSite = (init) => new Headers(init.headers).get("Origin") === "https://partiful.com";
  const hosts = (event) => event.fields.ownerIds.includes(PARTIFUL.userId);
  // What the home page and getEventsByIds show: no description, no questions.
  const seen = ({ fields: f }) => ({ id: f.id, title: f.title, startDate: f.startDate, endDate: f.endDate ?? null, timezone: f.timezone, status: f.status, ownerIds: f.ownerIds, location: f.location ?? null, guestCount: f.guestCount ?? 0, isPublic: f.isPublic, guestStatusCounts: f.guestStatusCounts });
  const doc = (event) => ({ name: `${DOCS}/events/${event.fields.id}`, fields: Object.fromEntries(Object.entries(event.fields).map(([k, v]) => [k, fire(v, k)])) });

  const handlers = {
    ...base.handlers,
    "api.partiful.com": async (url, init) => {
      const fn = url.pathname.slice(1);
      const body = JSON.parse(init.body);
      state.calls.push(fn);
      state.bodies.push({ fn, body });
      if (!authed(init) || !fromSite(init) || body.data.userId !== PARTIFUL.userId) return json(401, { error: { message: "Unauthenticated", status: "UNAUTHENTICATED" } });
      if (state.refuse[fn]) return state.refuse[fn] === 200 ? json(200, { error: { message: "This is not allowed for a made-up reason.", status: "FAILED_PRECONDITION" } }) : json(state.refuse[fn], { error: { message: "Internal", status: "INTERNAL" } });
      const { params } = body.data;
      const all = [...state.events.values()];
      if (fn === "getMyUpcomingEventsForHomePage") return json(200, { result: { data: { upcomingEvents: all.filter((e) => e.when !== "past").map(seen) } } });
      if (fn === "getMyPastEventsForHomePage") return json(200, { result: { data: { pastEvents: all.filter((e) => e.when === "past").map(seen) } } });
      if (fn === "getEventsByIds") return json(200, { result: { data: { events: params.eventIds.map((id) => state.events.get(id)).filter(Boolean).map(seen) } } });
      if (fn === "createEvent") {
        if (!params.event?.title || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(params.event.startDate ?? "") || !Array.isArray(params.cohostIds)) return json(400, { error: { message: "Bad event", status: "INVALID_ARGUMENT" } });
        const id = `madeEvent${String(++n).padStart(11, "0")}`;
        // Partiful publishes an event made this way at once (seen live, December 2026).
        add({ ...params.event, id, status: "PUBLISHED", createdAt: "2026-12-21T22:45:00.000Z", publishedAt: "2026-12-21T22:45:00.000Z" });
        state.made.push({ id, event: params.event, cohostIds: params.cohostIds });
        return json(200, { result: { data: state.createReturns === "object" ? { eventId: id } : state.createReturns === "nothing" ? {} : id } });
      }
      const event = state.events.get(params.eventId);
      if (fn === "setEventLocation" || fn === "publishEvent") {
        if (!event || !hosts(event)) return json(403, { error: { message: "Not a host", status: "PERMISSION_DENIED" } });
        if (fn === "setEventLocation") {
          if (params.locationInfo?.type !== "freeform" || !params.locationInfo.value) return json(400, { error: { message: "Bad location", status: "INVALID_ARGUMENT" } });
          Object.assign(event.fields, { location: params.locationInfo.value, locationInfo: params.locationInfo });
          state.located.push({ id: params.eventId, value: params.locationInfo.value });
        } else {
          Object.assign(event.fields, { status: "PUBLISHED", publishedAt: "2026-12-21T22:45:00.000Z" });
          state.published.push(params.eventId);
        }
        return json(200, { result: {} });
      }
      return json(404, {});
    },
    "firestore.googleapis.com": async (url, init) => {
      const method = init.method ?? "GET";
      const [, id, sub] = (decodeURIComponent(url.pathname).split("/documents/")[1] ?? "").split("/");
      state.calls.push(`${method === "PATCH" ? "patch" : "event"}:${id}`);
      if (!authed(init) || !fromSite(init)) return json(401, { error: { message: "Unauthenticated", status: "UNAUTHENTICATED" } });
      const event = state.events.get(id);
      if (sub || !event) return json(404, { error: { message: "Not found", status: "NOT_FOUND" } });
      if (!hosts(event)) return json(403, { error: { message: "Missing or insufficient permissions.", status: "PERMISSION_DENIED" } });
      if (method === "GET") return json(200, doc(event));
      if (method !== "PATCH") return json(405, {});
      if (state.refuse.patch) return json(state.refuse.patch, { error: { message: "Internal", status: "INTERNAL" } });
      const given = JSON.parse(init.body).fields;
      const mask = url.searchParams.getAll("updateMask.fieldPaths");
      // The website names every field it sends, in backticks, and insists the event exists.
      if (url.searchParams.get("currentDocument.exists") !== "true" || mask.join() !== Object.keys(given).sort().map((k) => `\`${k}\``).join()) return json(400, { error: { message: "Bad mask", status: "INVALID_ARGUMENT" } });
      state.patches.push({ id, fields: given });
      for (const [key, value] of Object.entries(given)) event.fields[key] = plain(value);
      return json(200, doc(event));
    },
  };
  return { state, handlers, add, event: (id) => state.events.get(id)?.fields };
}
