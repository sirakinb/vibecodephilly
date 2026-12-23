// A stand-in for the parts of Eventbrite the MCP tools use to manage events: events,
// venues, tickets, the long description, discount codes and the publish, unpublish,
// cancel, copy and delete steps. It is a small in-memory model with the same addresses
// and reply shapes as the real one, so the real tool code runs against it unchanged.
// (tests/fakes.mjs has the smaller one the scheduled sync reads from.)
import { EVENTBRITE_TOKEN } from "./fakes.mjs";

export { EVENTBRITE_TOKEN };
export const ORGANIZATION = "3023523405048";

const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const refuse = (status, error, detail) => reply(status, { error, error_description: "A description for developers.", status_code: status, ...(detail ? { error_detail: detail } : {}) });

// `options` say how this Eventbrite behaves where the documentation leaves a doubt:
//   costShape      "string" ("USD,4500") or "object" ({currency, value}) for a ticket's price
//   quantityField  "capacity" or "quantity_total" for how many tickets there are
//   versionRule    "next" (send the current version plus one) or "current"
//   payouts        false refuses to publish an event with a paid ticket
//   lag            true hides anything just made from a request that does not send back
//                  the waypoint token the last change returned
export function fakeEventbriteAdmin(events = [], options = {}) {
  const state = {
    options: { costShape: "string", quantityField: "capacity", versionRule: "next", payouts: true, lag: false, pageSize: null, ...options },
    events: new Map(),
    venues: new Map(),
    discounts: new Map(),
    calls: [],
    fail: {},
    waypoint: null,
    seq: 7000000000,
  };
  const id = () => String(++state.seq);
  const addEvent = (e) => {
    const event = {
      id: e.id ?? id(),
      name: e.name ?? "An event",
      summary: e.summary ?? null,
      status: e.status ?? "draft",
      start: e.start ?? "2027-01-15T23:30:00Z",
      end: e.end ?? "2027-01-16T02:30:00Z",
      timezone: e.timezone ?? "America/New_York",
      capacity: e.capacity ?? null,
      listed: e.listed ?? true,
      online_event: e.online_event ?? false,
      venue_id: e.venue_id ?? null,
      currency: "USD",
      tickets: (e.tickets ?? []).map((t) => ({ id: t.id ?? id(), name: t.name ?? "General admission", free: t.free ?? true, cents: t.cents ?? null, capacity: t.capacity ?? 100, sold: t.sold ?? 0, hidden: false, ...t })),
      orders: e.orders ?? 0,
      content: e.content ?? null,
      fresh: false,
    };
    state.events.set(event.id, event);
    return event;
  };
  const addVenue = (v) => {
    const venue = { id: v.id ?? id(), name: v.name, address: v.address ?? {}, capacity: v.capacity ?? null };
    state.venues.set(venue.id, venue);
    return venue;
  };
  events.forEach(addEvent);

  const money = (cents) => ({ currency: "USD", value: cents, major_value: (cents / 100).toFixed(2), display: `$${(cents / 100).toFixed(2)}` });
  const showVenue = (v) => ({
    id: v.id,
    name: v.name,
    capacity: v.capacity,
    address: { ...v.address, localized_address_display: [v.address.address_1, v.address.city, v.address.region, v.address.postal_code].filter(Boolean).join(", ") },
    resource_uri: `https://www.eventbriteapi.com/v3/venues/${v.id}/`,
  });
  const showEvent = (e, expand = "") => ({
    id: e.id,
    name: { text: e.name.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"), html: e.name },
    summary: e.summary,
    description: { text: e.summary, html: e.summary },
    url: `https://www.eventbrite.com/e/${e.id}`,
    status: e.status,
    start: { timezone: e.timezone, utc: e.start, local: e.start.replace("Z", "") },
    end: { timezone: e.timezone, utc: e.end, local: e.end.replace("Z", "") },
    currency: e.currency,
    capacity: e.capacity,
    is_free: e.tickets.every((t) => t.free),
    listed: e.listed,
    online_event: e.online_event,
    venue_id: e.venue_id,
    organization_id: ORGANIZATION,
    // What the real API also sends, and no tool should pass on.
    organizer_id: "55555555555",
    logo_id: null,
    resource_uri: `https://www.eventbriteapi.com/v3/events/${e.id}/`,
    ...(expand.split(",").includes("venue") ? { venue: e.venue_id && state.venues.get(e.venue_id) ? showVenue(state.venues.get(e.venue_id)) : null } : {}),
  });
  const showTicket = (t) => ({
    id: t.id,
    name: t.name,
    description: t.description ?? null,
    free: t.free,
    donation: false,
    cost: t.free ? null : money(t.cents),
    fee: t.free ? null : money(Math.round(t.cents * 0.07)),
    capacity: t.capacity,
    quantity_total: t.capacity,
    quantity_sold: t.sold,
    on_sale_status: t.sold >= t.capacity ? "SOLD_OUT" : "AVAILABLE",
    hidden: t.hidden ?? false,
    sales_start: t.sales_start ?? null,
    sales_end: t.sales_end ?? null,
    minimum_quantity: t.minimum_quantity ?? 1,
    maximum_quantity: t.maximum_quantity ?? 10,
    resource_uri: `https://www.eventbriteapi.com/v3/events/x/ticket_classes/${t.id}/`,
  });
  const page = (list, url, key, map) => {
    const size = state.options.pageSize ?? Number(url.searchParams.get("page_size") ?? 50);
    const from = Number(url.searchParams.get("continuation") ?? 0);
    const more = from + size < list.length;
    return reply(200, { pagination: { object_count: list.length, page_size: size, has_more_items: more, ...(more && { continuation: String(from + size) }) }, [key]: list.slice(from, from + size).map(map) });
  };
  const isTime = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v);

  // Applies the `event` part of a create or update. Returns a refusal, or null.
  const applyEvent = (event, given, creating) => {
    if (!given || typeof given !== "object") return refuse(400, "INVALID_BODY");
    const known = ["name", "summary", "start", "end", "currency", "capacity", "listed", "online_event", "venue_id"];
    const stray = Object.keys(given).filter((key) => !known.includes(key));
    if (stray.length) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: Object.fromEntries(stray.map((key) => [`event.${key}`, ["UNKNOWN"]])) });
    if (creating && (!given.name?.html?.trim() || !given.start || !given.end || !given.currency)) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "event.name.html": ["MISSING"] } });
    for (const key of ["start", "end"]) {
      if (!given[key]) continue;
      if (!isTime(given[key].utc)) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { [`event.${key}.utc`]: ["INVALID"] } });
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: given[key].timezone });
      } catch {
        return refuse(400, "UNSUPPORTED_TIMEZONE");
      }
    }
    const zones = [given.start?.timezone ?? event.timezone, given.end?.timezone ?? event.timezone];
    if (zones[0] !== zones[1]) return refuse(400, "DIFFERENT_TIMEZONES");
    const start = given.start?.utc ?? event.start;
    const end = given.end?.utc ?? event.end;
    if (end <= start) return refuse(400, "DATE_CONFLICT");
    const venue = "venue_id" in given ? given.venue_id : event.venue_id;
    const online = "online_event" in given ? given.online_event : event.online_event;
    if (venue && online) return refuse(400, "VENUE_AND_ONLINE");
    if (venue && !state.venues.has(venue)) return refuse(400, "NO_VENUE");
    if (given.summary && given.summary.length > 140) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "event.summary": ["INVALID"] } });
    Object.assign(event, {
      ...(given.name && { name: given.name.html }),
      ...("summary" in given && { summary: given.summary }),
      start,
      end,
      timezone: zones[0],
      ...("capacity" in given && { capacity: given.capacity }),
      ...("listed" in given && { listed: given.listed }),
      online_event: Boolean(online),
      venue_id: venue ?? null,
    });
    return null;
  };

  // Applies the `ticket_class` part of a create or update, in the one shape this
  // Eventbrite takes for a price and for a quantity.
  const applyTicket = (ticket, given, creating) => {
    if (!given || typeof given !== "object") return refuse(400, "INVALID_BODY");
    const other = state.options.quantityField === "capacity" ? "quantity_total" : "capacity";
    if (other in given) return refuse(400, creating ? "NO_QUANTITY_TOTAL" : "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { [`ticket_class.${other}`]: ["UNKNOWN"] } });
    if ("cost" in given) {
      const wanted = state.options.costShape;
      const asString = typeof given.cost === "string" && /^USD,\d+$/.test(given.cost);
      const asObject = given.cost && typeof given.cost === "object" && given.cost.currency === "USD" && Number.isInteger(given.cost.value);
      if ((wanted === "string" && !asString) || (wanted === "object" && !asObject)) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "ticket_class.cost": ["INVALID"] } });
      if (given.free === true) return refuse(400, "FREE_AND_COST");
      if (ticket.sold > 0) return refuse(400, "CANNOT_UPDATE_COST");
      ticket.cents = asString ? Number(given.cost.split(",")[1]) : given.cost.value;
      ticket.free = false;
    }
    if (creating && !given.name) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "ticket_class.name": ["MISSING"] } });
    if (creating && !(state.options.quantityField in given)) return refuse(400, "NO_QUANTITY_TOTAL");
    if (creating && given.free !== true && !("cost" in given)) return refuse(400, "NO_COST");
    if (state.options.quantityField in given) ticket.capacity = given[state.options.quantityField];
    for (const key of ["name", "description", "hidden", "sales_start", "sales_end", "minimum_quantity", "maximum_quantity"]) if (key in given) ticket[key] = given[key];
    if (given.free === true) Object.assign(ticket, { free: true, cents: null });
    return null;
  };

  const handlers = {
    "www.eventbriteapi.com": async (url, init) => {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      const body = init.body ? JSON.parse(init.body) : null;
      const path = url.pathname.replace(/^\/v3/, "");
      state.calls.push({ method, path, query: url.search, body, waypoint: headers.get("Eventbrite-API-Waypoint-Token") });
      if (headers.get("Authorization") !== `Bearer ${EVENTBRITE_TOKEN}`) return refuse(401, "INVALID_AUTH");
      if (state.fail.all) return refuse(state.fail.all, state.fail.code ?? "INTERNAL_ERROR");
      if (state.fail[method]) return refuse(state.fail[method], state.fail.code ?? "INTERNAL_ERROR");

      // A change hands back a waypoint token. With `lag`, only a request that sends the
      // newest one back can see what the change made.
      const caughtUp = !state.options.lag || headers.get("Eventbrite-API-Waypoint-Token") === state.waypoint;
      const changed = (status, payload) => {
        state.waypoint = `waypoint-${state.calls.length}`;
        return reply(status, payload, { "Eventbrite-API-Waypoint-Token": state.waypoint });
      };
      const find = (eventId) => {
        const event = state.events.get(eventId);
        return event && (caughtUp || !event.fresh) ? event : null;
      };

      const organization = /^\/organizations\/(\d+)\/(events|venues|discounts)\/$/.exec(path);
      if (organization) {
        if (organization[1] !== ORGANIZATION) return refuse(404, "NOT_FOUND");
        const kind = organization[2];
        if (kind === "events" && method === "GET") {
          const status = url.searchParams.get("status") ?? "all";
          const when = url.searchParams.get("time_filter") ?? "all";
          const now = state.now ?? "2026-12-22T15:00:00Z";
          const list = [...state.events.values()]
            .filter((e) => status === "all" || status.split(",").includes(e.status))
            .filter((e) => when === "all" || (when === "past" ? e.end < now : e.end >= now))
            .sort((a, b) => (a.start < b.start ? 1 : -1));
          return page(list, url, "events", (e) => showEvent(e));
        }
        if (kind === "events" && method === "POST") {
          const event = addEvent({ status: "draft", start: "2000-01-01T00:00:00Z", end: "2000-01-01T01:00:00Z" });
          const refused = applyEvent(event, body?.event, true);
          if (refused) {
            state.events.delete(event.id);
            return refused;
          }
          event.fresh = true;
          return changed(200, showEvent(event));
        }
        if (kind === "venues" && method === "GET") return page([...state.venues.values()], url, "venues", showVenue);
        if (kind === "venues" && method === "POST") {
          if (!body?.venue?.name) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "venue.name": ["MISSING"] } });
          return changed(200, showVenue(addVenue({ name: body.venue.name, address: body.venue.address ?? {} })));
        }
        if (kind === "discounts" && method === "GET") {
          if (url.searchParams.get("scope") !== "event" || !url.searchParams.get("event_id")) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { scope: ["MISSING"] } });
          return page([...state.discounts.values()].filter((d) => d.event_id === url.searchParams.get("event_id")), url, "discounts", (d) => d);
        }
        if (kind === "discounts" && method === "POST") {
          const given = body?.discount;
          if (!given?.code || !given.event_id || !state.events.has(given.event_id)) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "discount.code": ["MISSING"] } });
          if (Boolean(given.percent_off) === Boolean(given.amount_off)) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { "discount.percent_off": ["INVALID"] } });
          if ([...state.discounts.values()].some((d) => d.event_id === given.event_id && d.code === given.code)) return refuse(400, "DISCOUNT_CODE_ALREADY_IN_USE");
          const discount = { id: id(), type: given.type, code: given.code, percent_off: given.percent_off ?? null, amount_off: given.amount_off ?? null, quantity_available: given.quantity_available ?? 0, quantity_sold: 0, start_date: given.start_date ?? null, end_date: given.end_date ?? null, event_id: given.event_id, ticket_class_ids: given.ticket_class_ids ?? null };
          state.discounts.set(discount.id, discount);
          return changed(200, discount);
        }
        return refuse(405, "METHOD_NOT_ALLOWED");
      }

      const match = /^\/events\/(\d+)\/(?:(publish|unpublish|cancel|copy|ticket_classes|structured_content)\/(?:([a-z0-9]+)\/)?)?$/.exec(path);
      if (!match) return refuse(404, "NOT_FOUND");
      const [, eventId, area, item] = match;
      const event = find(eventId);
      if (!event) return refuse(404, "NOT_FOUND");

      if (!area) {
        if (method === "GET") return reply(200, showEvent(event, url.searchParams.get("expand") ?? ""));
        if (method === "POST") return applyEvent(event, body?.event, false) ?? changed(200, showEvent(event));
        if (method === "DELETE") {
          if (event.orders > 0) return refuse(400, "CANNOT_DELETE");
          state.events.delete(event.id);
          return changed(200, { deleted: true });
        }
      }
      if (area === "publish" && method === "POST") {
        if (event.status !== "draft") return refuse(400, "ALREADY_PUBLISHED_OR_DELETED");
        if (event.tickets.length === 0) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { tickets: ["MISSING"] } });
        if (!state.options.payouts && event.tickets.some((t) => !t.free)) return refuse(400, "NO_PAYMENT_OPTIONS");
        event.status = "live";
        return changed(200, { published: true });
      }
      if (area === "unpublish" && method === "POST") {
        if (event.status === "draft") return refuse(400, "NOT_PUBLISHED");
        if (event.orders > 0) return refuse(400, "CANNOT_UNPUBLISH");
        event.status = "draft";
        return changed(200, { unpublished: true });
      }
      if (area === "cancel" && method === "POST") {
        if (event.status === "canceled") return refuse(400, "ALREADY_CANCELED");
        if (event.orders > 0) return refuse(400, "CANNOT_CANCEL");
        event.status = "canceled";
        return changed(200, { canceled: true });
      }
      if (area === "copy" && method === "POST") {
        // A copy's fields are at the top level, not inside `event`.
        if (!body || "event" in body || !isTime(body.start_date) || !isTime(body.end_date)) return refuse(400, "INVALID_START_DATE");
        if (body.end_date <= body.start_date) return refuse(400, "INVALID_END_DATE");
        const copy = addEvent({ ...event, id: undefined, status: "draft", orders: 0, name: body.name ?? event.name, summary: body.summary ?? event.summary, start: body.start_date, end: body.end_date, timezone: body.timezone ?? event.timezone, tickets: event.tickets.map((t) => ({ ...t, id: undefined, sold: 0 })) });
        copy.fresh = true;
        return changed(200, showEvent(copy));
      }
      if (area === "ticket_classes") {
        if (method === "GET" && !item) return page(event.tickets, url, "ticket_classes", showTicket);
        if (method === "POST" && !item) {
          const ticket = { id: id(), name: "", free: false, cents: null, capacity: 0, sold: 0, hidden: false };
          const refused = applyTicket(ticket, body?.ticket_class, true);
          if (refused) return refused;
          event.tickets.push(ticket);
          return changed(200, showTicket(ticket));
        }
        const ticket = event.tickets.find((t) => t.id === item);
        if (!ticket) return refuse(404, "NOT_FOUND");
        if (method === "POST") return applyTicket(ticket, body?.ticket_class, false) ?? changed(200, showTicket(ticket));
      }
      if (area === "structured_content") {
        if (method === "GET" && item === "edit") {
          if (!event.content) return refuse(404, "NOT_FOUND");
          return reply(200, { page_version_number: String(event.content.version), modules: event.content.modules, purpose: "listing" });
        }
        if (method === "POST" && item && /^\d+$/.test(item)) {
          const current = event.content?.version ?? 0;
          // An event with no description yet starts at version 1 under either rule.
          const wanted = state.options.versionRule === "next" || current === 0 ? current + 1 : current;
          if (Number(item) !== wanted) return refuse(400, "PAGE_VERSION_DISCONTINUITY");
          if (!Array.isArray(body?.modules) || body.modules.some((m) => m.type !== "text" || typeof m.data?.body?.text !== "string")) return refuse(400, "ARGUMENTS_ERROR", { ARGUMENTS_ERROR: { modules: ["INVALID"] } });
          event.content = { version: state.options.versionRule === "next" ? wanted : current + 1, modules: body.modules, published: body.publish === true };
          return changed(200, { page_version_number: String(event.content.version), modules: event.content.modules, purpose: body.purpose ?? "listing" });
        }
      }
      return refuse(405, "METHOD_NOT_ALLOWED");
    },
  };
  // Time passing: everything made so far can now be seen without a waypoint token.
  const settle = () => state.events.forEach((event) => (event.fresh = false));
  return { state, handlers, addEvent, addVenue, settle };
}
