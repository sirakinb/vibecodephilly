// The MCP tools for Eventbrite: making an event, its venue, tickets, description and
// discount codes, and publishing, cancelling, copying or deleting it. They call
// Eventbrite's official API as the organization (secret EVENTBRITE_TOKEN), the same
// way the scheduled sync does (worker/sync-eventbrite.ts).
//
// Guests are not here: the sync copies ticket holders into the database, and get_event
// lists them. Eventbrite's API has no way to email attendees, read a waitlist, add an
// attendee by hand or check one in, and refunds are open to selected organizations
// only, so none of those is a tool. They are done on eventbrite.com.
import { ZONE, parseEventStart, zonedTime } from "../src/lib/door/window";
import { audit } from "./crm";
import type { Env } from "./http";
import { CONFIRM, OUTSIDE_CHANGE, OUTSIDE_READ, bad, clip, good, int, outside, schema, str, type Json, type Tool } from "./mcp-kit";
import { EVENTBRITE_ORGANIZATION } from "./sync-eventbrite";
import { SyncFailure } from "./sync-shared";

const API = "https://www.eventbriteapi.com/v3";
const ORGANIZATION = `/organizations/${EVENTBRITE_ORGANIZATION}`;
const SYNC_NOTE = "A published event reaches list_events at the next sync, within the hour, or at once with run_sync source eventbrite.";
const DRAFT_NOTE = `This is a draft: nobody can see it until eventbrite_publish_event. The sync leaves drafts out of list_events. ${SYNC_NOTE}`;

// Calling Eventbrite -----------------------------------------------------------------

// One tool call's conversation with Eventbrite. After a change Eventbrite hands back a
// waypoint token; sending it with the next request makes that request see the change,
// which otherwise can take a few seconds to show (a ticket for an event made a moment
// ago would be refused as not found).
type Session = { token: string; waypoint: string | null };
type Reply<T> = { status: number; ok: boolean; data: T | null };
type Refusal = { error?: unknown; error_detail?: unknown };

const NO_TOKEN = "Eventbrite is not connected: the EVENTBRITE_TOKEN secret is not set on the Worker.";
const open = (env: Env): Session | null => (env.EVENTBRITE_TOKEN ? { token: env.EVENTBRITE_TOKEN, waypoint: null } : null);

// Like `call` in worker/sync-shared.ts, and it also carries the waypoint token along.
async function send<T>(session: Session, what: string, path: string, init: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {}): Promise<Reply<T>> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${session.token}`,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(session.waypoint ? { "Eventbrite-API-Waypoint-Token": session.waypoint } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new SyncFailure(`eventbrite ${what}: no reply (${err instanceof Error ? err.name : "error"})`);
  }
  session.waypoint = res.headers.get("Eventbrite-API-Waypoint-Token") ?? session.waypoint;
  const data = (await res.json().catch(() => null)) as T | null;
  return { status: res.status, ok: res.ok, data };
}

const codeOf = (reply: Reply<unknown>): string => {
  const code = (reply.data as Refusal | null)?.error;
  return typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? code : "";
};

// Why Eventbrite said no, in a sentence, for the refusals a teammate can act on.
const REFUSALS: Record<string, string> = {
  NO_AUTH: "Eventbrite refused the sign-in. The EVENTBRITE_TOKEN secret may have been revoked.",
  INVALID_AUTH: "Eventbrite refused the sign-in. The EVENTBRITE_TOKEN secret may have been revoked.",
  INVALID_AUTH_HEADER: "Eventbrite refused the sign-in. The EVENTBRITE_TOKEN secret may have been revoked.",
  ACCESS_DENIED: "The Eventbrite token is not allowed to do that.",
  NOT_AUTHORIZED: "The Eventbrite token is not allowed to do that.",
  NOT_FOUND: "Eventbrite has nothing with that id.",
  HIT_RATE_LIMIT: "Eventbrite's hourly limit on calls has been reached. Try again later.",
  NO_PAYMENT_OPTIONS: "Eventbrite will not publish an event with paid tickets until the organization's payout details are set up. That is done on eventbrite.com.",
  PUBLISH_FREE_EVENT_FEATURE_DENIED: "Eventbrite's plan for this organization does not allow publishing this event. Check the plan on eventbrite.com.",
  INSUFFICIENT_PACKAGE: "Eventbrite's plan for this organization does not allow that. Check the plan on eventbrite.com.",
  NO_PACKAGE_SELECTED: "Eventbrite wants a plan chosen for this organization first. That is done on eventbrite.com.",
  ALREADY_PUBLISHED_OR_DELETED: "That event is already published, or has been deleted.",
  NOT_PUBLISHED: "That event is not published, so there is nothing to unpublish.",
  CANNOT_UNPUBLISH: "Eventbrite will not unpublish an event that has orders. Refund or cancel the orders on eventbrite.com first.",
  ALREADY_CANCELED: "That event is already canceled.",
  CANNOT_CANCEL: "Eventbrite will not cancel an event that still has orders. Refund them on eventbrite.com first.",
  ALREADY_DELETED: "That event is already deleted.",
  CANNOT_DELETE: "Eventbrite will not delete an event that has orders. Cancel it instead, once the orders are refunded.",
  UNABLE_TO_COPY_EVENT: "Eventbrite could not copy that event.",
  DATE_CONFLICT: "The end must be after the start.",
  INVALID_DATE: "Eventbrite did not accept one of the dates.",
  INVALID_START_DATE: "Eventbrite did not accept the start.",
  INVALID_END_DATE: "Eventbrite did not accept the end.",
  DIFFERENT_TIMEZONES: "The start and the end must be in the same timezone.",
  UNSUPPORTED_TIMEZONE: "Eventbrite does not know that timezone.",
  VENUE_AND_ONLINE: "An event is either online or at a venue, not both.",
  NO_VENUE: "Eventbrite has no venue with that id.",
  INVITE_CONFLICT: "An invite-only event cannot also be listed.",
  SHARE_INVITE_CONFLICT: "An invite-only event cannot also be shareable.",
  PASSWORD_CONFLICT: "An event with a password cannot also be listed.",
  NO_DEFAULT_ORGANIZER: "The organization has no organizer profile yet. Make one on eventbrite.com.",
  FREE_AND_COST: "A ticket is either free or has a price, not both.",
  NO_COST: "A paid ticket needs a price.",
  NO_QUANTITY_TOTAL: "A ticket needs a quantity.",
  DONATION_AND_FREE: "A donation ticket cannot also be free.",
  DONATION_AND_COST: "A donation ticket cannot have a set price.",
  CANNOT_UPDATE_COST: "The price cannot change once tickets of this kind have been sold.",
  CURRENCY_MISMATCH: "The ticket's currency must match the event's.",
  PAGE_VERSION_DISCONTINUITY: "Someone else changed the description at the same moment. Try again.",
};

// The names of the fields Eventbrite objected to, when it gave them in a safe shape.
function fieldsOf(reply: Reply<unknown>): string {
  const detail = (reply.data as Refusal | null)?.error_detail;
  if (!detail || typeof detail !== "object") return "";
  const names = new Set<string>();
  for (const value of Object.values(detail as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const name of Object.keys(value)) if (/^[A-Za-z0-9_.]{1,60}$/.test(name) && names.size < 6) names.add(name);
  }
  return names.size ? ` Eventbrite pointed at: ${[...names].join(", ")}.` : "";
}

const explain = (what: string, reply: Reply<unknown>): string => {
  const code = codeOf(reply);
  if (REFUSALS[code]) return REFUSALS[code];
  // Eventbrite answers a publish it is not ready for as a fault in the request.
  const unready = what === "publish" ? " An event needs a title, a summary or description, and at least one ticket before it can be published." : "";
  if (code === "ARGUMENTS_ERROR" || code === "INVALID_ARGUMENT") return `Eventbrite did not accept those details (${what}).${fieldsOf(reply)}${unready}`;
  return `eventbrite ${what}: HTTP ${reply.status}${code ? ` ${code}` : ""}`;
};

// The reply's data, or a failure in words that are safe to show and to keep.
function need<T>(what: string, reply: Reply<T>): T {
  if (!reply.ok || reply.data === null) throw new SyncFailure(explain(what, reply));
  return reply.data;
}

// Eventbrite's documentation gives two shapes for a few fields. Each shape is tried in
// turn while Eventbrite answers that the request itself was wrong. A refusal about
// anything else is the answer, whichever shape drew it. If every shape was called
// wrong, the first refusal is reported: it is about the shape the documentation leads
// with.
const WRONG_SHAPE = ["ARGUMENTS_ERROR", "INVALID_ARGUMENT", "INVALID_BODY", "NO_QUANTITY_TOTAL", "NO_COST"];
async function sendFirstAccepted<T>(session: Session, what: string, path: string, bodies: unknown[]): Promise<T> {
  let first: Reply<T> | null = null;
  for (const body of bodies) {
    const reply = await send<T>(session, what, path, { method: "POST", body });
    if (reply.ok && reply.data !== null) return reply.data;
    if (reply.status !== 400 || !WRONG_SHAPE.includes(codeOf(reply))) throw new SyncFailure(explain(what, reply));
    first ??= reply;
  }
  throw new SyncFailure(first ? explain(what, first) : `eventbrite ${what}: nothing was sent`);
}

// Reading arguments ------------------------------------------------------------------

const EB_ID = /^[0-9]{5,30}$/;
const EB_EVENT = { type: "string", description: "The event's id on Eventbrite (digits only), from eventbrite_list_events." };
const eventId = (v: unknown) => (typeof v === "string" && EB_ID.test(v.trim()) ? v.trim() : undefined);
const NOT_AN_ID = "eventbrite_event_id is the event's id on Eventbrite, digits only. Use eventbrite_list_events to find it.";

const has = (args: Json, key: string) => args[key] !== undefined && args[key] !== null;
const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

// A moment as someone gives it: a full ISO time, or a date and time on the wall in the
// event's timezone ("2027-01-15T18:30"). Returns it the way Eventbrite takes it, in
// UTC without fractions of a second, or null when it cannot be read.
function moment(v: unknown, zone: string): string | null {
  const iso = parseEventStart(v);
  if (!iso) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(v).trim());
  const wall = local && !/(?:Z|[+-]\d{2}:\d{2})$/.test(String(v).trim());
  // parseEventStart reads a wall-clock time in Philadelphia. In another zone it is
  // worked out again for that zone.
  const ms = wall && zone !== ZONE ? zonedTime({ year: Number(local[1]), month: Number(local[2]), day: Number(local[3]), hour: Number(local[4]), minute: Number(local[5]) }, zone) : Date.parse(iso);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
const WHEN = "A date and time on the wall in the event's timezone, such as 2027-01-15T18:30, or a full ISO 8601 time with Z or an offset.";

const whole = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const utc = (v: unknown) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

// What comes back -------------------------------------------------------------------

type Money = { display?: string; major_value?: string; value?: number; currency?: string };
type EbVenue = { id?: string; name?: string; capacity?: number | null; address?: { localized_address_display?: string } };
type EbEvent = {
  id?: string;
  name?: { text?: string };
  summary?: string | null;
  url?: string;
  status?: string;
  start?: { utc?: string; timezone?: string };
  end?: { utc?: string };
  capacity?: number | null;
  is_free?: boolean;
  listed?: boolean;
  online_event?: boolean;
  venue_id?: string | null;
  venue?: EbVenue | null;
};
type EbTicket = {
  id?: string;
  name?: string;
  description?: string | null;
  free?: boolean;
  donation?: boolean;
  cost?: Money | null;
  capacity?: number | null;
  quantity_total?: number | null;
  quantity_sold?: number | null;
  on_sale_status?: string;
  hidden?: boolean;
  sales_start?: string | null;
  sales_end?: string | null;
  minimum_quantity?: number | null;
  maximum_quantity?: number | null;
};
type Paging = { has_more_items?: boolean; continuation?: string };
const nextPage = (paging?: Paging) => (paging?.has_more_items && paging.continuation ? paging.continuation : null);

const describeEvent = (e: EbEvent): Json => ({
  eventbrite_event_id: e.id ?? null,
  name: clip(e.name?.text, 200),
  status: e.status ?? null,
  starts_at: utc(e.start?.utc),
  ends_at: utc(e.end?.utc),
  timezone: e.start?.timezone ?? null,
  url: e.url ?? null,
  capacity: e.capacity ?? null,
  is_free: e.is_free ?? null,
  listed: e.listed ?? null,
  online: e.online_event ?? null,
});

const describeVenue = (v: EbVenue): Json => ({ venue_id: v.id ?? null, name: clip(v.name, 200), address: clip(v.address?.localized_address_display, 300), capacity: v.capacity ?? null });

const describeTicket = (t: EbTicket): Json => ({
  ticket_id: t.id ?? null,
  name: clip(t.name, 200),
  free: t.free ?? null,
  donation: t.donation ?? false,
  price: t.free ? null : (t.cost?.display ?? null),
  capacity: t.capacity ?? t.quantity_total ?? null,
  sold: t.quantity_sold ?? 0,
  on_sale_status: t.on_sale_status ?? null,
  hidden: t.hidden ?? false,
  sales_start: utc(t.sales_start),
  sales_end: utc(t.sales_end),
  min_per_order: t.minimum_quantity ?? null,
  max_per_order: t.maximum_quantity ?? null,
});

const manageUrl = (id: string) => `https://www.eventbrite.com/myevent?eid=${id}`;

// Events ----------------------------------------------------------------------------

const VENUE_FIELDS = {
  type: "object",
  description: "A new venue, made on Eventbrite before the event. Leave out when giving venue_id or online.",
  properties: {
    name: { type: "string", description: "The venue's name, 1 to 200 characters." },
    address_1: { type: "string" },
    address_2: { type: "string" },
    city: { type: "string" },
    region: { type: "string", description: "The state, such as PA." },
    postal_code: { type: "string" },
    country: { type: "string", description: "Two letters. Default US." },
  },
  required: ["name"],
  additionalProperties: false,
};

const EVENT_FIELDS = {
  title: { type: "string", description: "1 to 200 characters." },
  starts_at: { type: "string", description: `When it starts. ${WHEN}` },
  ends_at: { type: "string", description: `When it ends. ${WHEN}` },
  timezone: { type: "string", description: "An IANA timezone. Default America/New_York." },
  summary: { type: "string", description: "One or two plain sentences shown under the title, up to 140 characters." },
  capacity: { type: "integer", minimum: 1, maximum: 100000, description: "The most people the event holds. Left out, Eventbrite adds up the tickets." },
  online: { type: "boolean", description: "True for an online event with no venue." },
  venue_id: { type: "string", description: "A venue already on Eventbrite, from eventbrite_list_venues." },
  venue: VENUE_FIELDS,
  listed: { type: "boolean", description: "True to show the event in Eventbrite's public search once it is published. Default true." },
};

async function makeVenue(session: Session, raw: unknown): Promise<{ id: string; name: string } | string> {
  const given = (raw ?? {}) as Json;
  const name = str(given.name, 200);
  if (!name) return "A new venue needs a name of 1 to 200 characters.";
  const address: Json = {};
  for (const key of ["address_1", "address_2", "city", "region", "postal_code"]) {
    if (!has(given, key)) continue;
    const value = str(given[key], 200);
    if (!value) return `The venue's ${key} must be 1 to 200 characters.`;
    address[key] = value;
  }
  const country = has(given, "country") ? str(given.country, 2)?.toUpperCase() : "US";
  if (!country || !/^[A-Z]{2}$/.test(country)) return "The venue's country is two letters, such as US.";
  address.country = country;
  const made = need("venue", await send<EbVenue>(session, "venue", `${ORGANIZATION}/venues/`, { method: "POST", body: { venue: { name, address } } }));
  if (typeof made.id !== "string" || !EB_ID.test(made.id)) throw new SyncFailure("eventbrite venue: the reply was not in the expected shape");
  return { id: made.id, name };
}

// The `event` part of a create or update request, from whichever fields were given. A
// string is what is wrong with them. `zone` is the event's timezone when it is known.
async function eventBody(session: Session, args: Json, zone: string): Promise<{ event: Json; venueMade: { id: string; name: string } | null } | string> {
  const event: Json = {};
  if (has(args, "title")) {
    const title = str(args.title, 200);
    if (!title) return "The title must be 1 to 200 characters.";
    event.name = { html: title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") };
  }
  for (const [key, field] of [["starts_at", "start"], ["ends_at", "end"]] as const) {
    if (!has(args, key)) continue;
    const at = moment(args[key], zone);
    if (!at) return `${key} could not be read. Give a date and time such as 2027-01-15T18:30, or a full ISO time.`;
    event[field] = { timezone: zone, utc: at };
  }
  if (event.start && event.end && (event.end as { utc: string }).utc <= (event.start as { utc: string }).utc) return "The end must be after the start.";
  if (has(args, "summary")) {
    const summary = str(args.summary, 140);
    if (!summary) return "The summary must be 1 to 140 characters.";
    event.summary = summary;
  }
  if (has(args, "capacity")) {
    const capacity = whole(args.capacity, 1, 100_000);
    if (!capacity) return "The capacity must be a whole number from 1 to 100,000.";
    event.capacity = capacity;
  }
  if (has(args, "listed")) {
    if (typeof args.listed !== "boolean") return "listed must be true or false.";
    event.listed = args.listed;
  }
  const places = [args.online === true, has(args, "venue_id"), has(args, "venue")].filter(Boolean).length;
  if (places > 1) return "Give one of online, venue_id or venue.";
  if (has(args, "online")) {
    if (typeof args.online !== "boolean") return "online must be true or false.";
    event.online_event = args.online;
  }
  if (has(args, "venue_id")) {
    const id = eventId(args.venue_id);
    if (!id) return "venue_id is a venue's id on Eventbrite, digits only. Use eventbrite_list_venues to find it.";
    event.venue_id = id;
  }
  let venueMade: { id: string; name: string } | null = null;
  if (has(args, "venue")) {
    // Made last, once everything else has been checked, so a mistake elsewhere does
    // not leave a venue behind.
    const made = await makeVenue(session, args.venue);
    if (typeof made === "string") return made;
    venueMade = made;
    event.venue_id = made.id;
  }
  return { event, venueMade };
}

const zoneFor = (args: Json, fallback: string): string | null => {
  if (!has(args, "timezone")) return fallback;
  const zone = str(args.timezone, 60);
  return zone && validZone(zone) ? zone : null;
};

// Tickets ---------------------------------------------------------------------------

// The `ticket_class` part of a request in each shape Eventbrite might want, the one its
// documentation leads with first. The doubts: a price is written "USD,4500" for a new
// ticket and {currency, value} for a change, and the number of tickets is `capacity`
// in the current documentation and `quantity_total` in the older one.
function ticketBodies(fields: Json, priceCents: number | null, quantity: number | null, updating: boolean): unknown[] {
  const prices: Json[] = priceCents === null ? [{}] : [{ cost: `USD,${priceCents}` }, { cost: { currency: "USD", value: priceCents } }];
  if (updating) prices.reverse();
  const counts: Json[] = quantity === null ? [{}] : [{ capacity: quantity }, { quantity_total: quantity }];
  return counts.flatMap((count) => prices.map((price) => ({ ticket_class: { ...fields, ...price, ...count } })));
}

function ticketFields(args: Json, zone: string, creating: boolean): { fields: Json; priceCents: number | null; quantity: number | null } | string {
  const fields: Json = {};
  if (has(args, "name")) {
    const name = str(args.name, 200);
    if (!name) return "The ticket's name must be 1 to 200 characters.";
    fields.name = name;
  } else if (creating) return "A new ticket needs a name.";
  if (has(args, "description")) {
    const description = str(args.description, 2000);
    if (!description) return "The ticket's description must be 1 to 2,000 characters.";
    fields.description = description;
  }
  if (has(args, "free") && typeof args.free !== "boolean") return "free must be true or false.";
  if (args.free === true && has(args, "price_usd")) return "A ticket is either free or has a price, not both.";
  let priceCents: number | null = null;
  if (has(args, "price_usd")) {
    const price = args.price_usd;
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0.5 || price > 10_000) return "price_usd is the price in dollars, from 0.50 to 10,000.";
    priceCents = Math.round(price * 100);
    fields.free = false;
  } else if (args.free === true) fields.free = true;
  else if (creating) return "A new ticket is either free: true or has a price_usd.";
  let quantity: number | null = null;
  if (has(args, "quantity")) {
    quantity = whole(args.quantity, 1, 100_000) ?? null;
    if (!quantity) return "The quantity must be a whole number from 1 to 100,000.";
  } else if (creating) return "A new ticket needs a quantity: how many can be had.";
  for (const [key, field] of [["sales_start", "sales_start"], ["sales_end", "sales_end"]] as const) {
    if (!has(args, key)) continue;
    const at = moment(args[key], zone);
    if (!at) return `${key} could not be read. Give a date and time such as 2027-01-15T18:30, or a full ISO time.`;
    fields[field] = at;
  }
  for (const [key, field] of [["min_per_order", "minimum_quantity"], ["max_per_order", "maximum_quantity"]] as const) {
    if (!has(args, key)) continue;
    const n = whole(args[key], 1, 100);
    if (!n) return `${key} must be a whole number from 1 to 100.`;
    fields[field] = n;
  }
  if (fields.minimum_quantity && fields.maximum_quantity && (fields.minimum_quantity as number) > (fields.maximum_quantity as number)) return "min_per_order cannot be more than max_per_order.";
  if (has(args, "hidden")) {
    if (typeof args.hidden !== "boolean") return "hidden must be true or false.";
    fields.hidden = args.hidden;
  }
  return { fields, priceCents, quantity };
}

// The description --------------------------------------------------------------------

// Eventbrite's text block takes these tags and no others.
const ALLOWED_TAGS = ["p", "strong", "em", "a", "ul", "ol", "li"];
const MAX_DESCRIPTION = 15_000;

// The description as Eventbrite will take it, or a string saying what is wrong. Plain
// text becomes paragraphs, one for each block separated by a blank line.
function descriptionHtml(v: unknown): { html: string } | string {
  if (typeof v !== "string" || !v.trim()) return "The description is empty.";
  if (v.length > MAX_DESCRIPTION) return `The description must be ${MAX_DESCRIPTION.toLocaleString("en-US")} characters or fewer.`;
  const text = v.trim();
  const tags = [...text.matchAll(/<\/?([A-Za-z][A-Za-z0-9]*)\b[^>]*>/g)];
  if (tags.length === 0) {
    if (/[<>]/.test(text)) return "The description has a stray < or >. Write them as &lt; and &gt;, or use whole tags.";
    const escaped = (block: string) => block.replace(/&(?![a-z]+;|#\d+;)/g, "&amp;").replace(/\n/g, " ");
    return { html: text.split(/\n\s*\n/).map((block) => `<p>${escaped(block.trim())}</p>`).join("") };
  }
  const unknown = [...new Set(tags.map((t) => t[1].toLowerCase()).filter((name) => !ALLOWED_TAGS.includes(name)))];
  if (unknown.length) return `Eventbrite's description takes only these tags: ${ALLOWED_TAGS.join(", ")}. Take out: ${unknown.slice(0, 8).join(", ")}.`;
  for (const [, name, attributes] of text.matchAll(/<([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/g)) {
    if (name.toLowerCase() !== "a") continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
    const target = (href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
    if (href && !/^(?:https?:\/\/|mailto:)/i.test(target)) return "Links in the description must start with https://, http:// or mailto:.";
  }
  if (/<[^>]*\bon[a-z]+\s*=/i.test(text)) return "Tags in the description cannot carry scripts.";
  return { html: text };
}

type Structured = { page_version_number?: unknown; modules?: unknown };

// Discounts -------------------------------------------------------------------------

type EbDiscount = { id?: string; code?: string; type?: string; percent_off?: string | null; amount_off?: string | null; quantity_available?: number | null; quantity_sold?: number | null; start_date?: string | null; end_date?: string | null; event_id?: string | null; ticket_class_ids?: string[] | null };
const describeDiscount = (d: EbDiscount): Json => ({
  discount_id: d.id ?? null,
  code: clip(d.code, 60),
  type: d.type ?? null,
  percent_off: d.percent_off ?? null,
  amount_off: d.amount_off ?? null,
  quantity_available: d.quantity_available ?? null,
  quantity_used: d.quantity_sold ?? 0,
  starts: d.start_date ?? null,
  ends: d.end_date ?? null,
  eventbrite_event_id: d.event_id ?? null,
  ticket_ids: Array.isArray(d.ticket_class_ids) ? d.ticket_class_ids.slice(0, 20) : [],
});
// A discount's dates are on the wall in the event's own timezone, with no zone given.
const wallTime = (v: unknown) => {
  const match = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(v.trim()) : null;
  return match && parseEventStart(`${match[1]}T${match[2]}`) ? `${match[1]}T${match[2]}:${match[3] ?? "00"}` : null;
};

// The tools --------------------------------------------------------------------------

const STATUSES = ["all", "draft", "live", "started", "ended", "completed", "canceled"];
const WHENS = ["all", "past", "current_future"];

// Publishing, unpublishing, cancelling and deleting are one step each, and share this.
function lifecycle(options: { name: string; title: string; description: string; verb: "publish" | "unpublish" | "cancel" | "delete"; confirm: string; destructive: boolean; done: (event: EbEvent, id: string) => Json }): Tool {
  return {
    name: options.name,
    title: options.title,
    description: options.description,
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: options.destructive },
    inputSchema: schema({ eventbrite_event_id: EB_EVENT, confirm: CONFIRM(options.confirm) }, ["eventbrite_event_id", "confirm"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        if (args.confirm !== true) return bad(`Nothing was done. Pass confirm: true once ${options.confirm}`);
        // Read first: the title goes in the audit trail, and a wrong id stops here.
        const before = need("event", await send<EbEvent>(session, "event", `/events/${id}/`));
        const path = options.verb === "delete" ? `/events/${id}/` : `/events/${id}/${options.verb}/`;
        need(options.verb, await send<Json>(session, options.verb, path, { method: options.verb === "delete" ? "DELETE" : "POST" }));
        await db.batch([audit(db, actor, { action: `eventbrite.${options.verb}`, detail: { eventbriteEventId: id, title: clip(before.name?.text, 200), statusBefore: before.status ?? null } })]);
        return good(options.done(before, id));
      }),
  };
}

export const EVENTBRITE_TOOLS: Tool[] = [
  {
    name: "eventbrite_list_events",
    title: "List events on Eventbrite",
    description:
      "The organization's events as Eventbrite has them right now, drafts included, newest start first. Use this to find an eventbrite_event_id, or to see drafts, which list_events leaves out. " +
      "For who is coming, use list_events and get_event: the sync copies ticket holders into the database.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({
      status: { type: "string", enum: STATUSES, description: "Default 'all'." },
      when: { type: "string", enum: WHENS, description: "Default 'all'. 'current_future' is everything that has not ended." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Events per page. Default 20." },
      continuation: { type: "string", description: "next_continuation from the previous page, with the same filters." },
    }),
    run: (args, { env }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const status = str(args.status, 20) ?? "all";
        const when = str(args.when, 20) ?? "all";
        if (!STATUSES.includes(status)) return bad(`status must be one of: ${STATUSES.join(", ")}.`);
        if (!WHENS.includes(when)) return bad(`when must be one of: ${WHENS.join(", ")}.`);
        const query = new URLSearchParams({ order_by: "start_desc", status, time_filter: when, page_size: String(int(args.limit, 1, 50, 20)) });
        const continuation = str(args.continuation, 500);
        if (continuation) query.set("continuation", continuation);
        const data = need("events", await send<{ events?: EbEvent[]; pagination?: Paging }>(session, "events", `${ORGANIZATION}/events/?${query}`));
        if (!Array.isArray(data.events)) throw new SyncFailure("eventbrite events: the reply was not in the expected shape");
        // Eventbrite's page marker cannot be moved, so a page cut short to fit cannot
        // be carried on from: asking for fewer at a time is the way through.
        return good({ events: data.events.map(describeEvent), next_continuation: nextPage(data.pagination) }, "events", () => ({ next_continuation: null, note: "This page was cut short. Ask again with a smaller limit." }));
      }),
  },
  {
    name: "eventbrite_get_event",
    title: "Get an event on Eventbrite",
    description: "One event as Eventbrite has it: status, times, link, summary, venue, and each ticket with its price, how many there are and how many have gone. ticket_id is what eventbrite_set_ticket takes to change a ticket.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ eventbrite_event_id: EB_EVENT }, ["eventbrite_event_id"]),
    run: (args, { env }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const [found, tickets] = await Promise.all([send<EbEvent>(session, "event", `/events/${id}/?expand=venue`), send<{ ticket_classes?: EbTicket[] }>(session, "tickets", `/events/${id}/ticket_classes/`)]);
        const event = need("event", found);
        const classes = need("tickets", tickets).ticket_classes;
        return good({
          event: { ...describeEvent(event), summary: clip(event.summary, 300), venue: event.venue ? describeVenue(event.venue) : null, manage_url: manageUrl(id) },
          tickets: (Array.isArray(classes) ? classes : []).slice(0, 40).map(describeTicket),
        }, "tickets");
      }),
  },
  {
    name: "eventbrite_create_event",
    title: "Create a draft event on Eventbrite",
    description:
      "Make a new event on Eventbrite as a draft: nothing is public until eventbrite_publish_event. Give a venue_id, a new venue, or online: true. free_ticket adds a free ticket in the same call, which is all a free event needs before it can be published. " +
      "For a paid ticket use eventbrite_set_ticket afterwards, and eventbrite_set_description for the long description. Returns the draft with its id and its page on eventbrite.com.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        ...EVENT_FIELDS,
        free_ticket: {
          type: "object",
          description: "A free ticket to add to the new event.",
          properties: { name: { type: "string", description: "Default 'General admission'." }, quantity: { type: "integer", minimum: 1, maximum: 100000, description: "How many can be had." } },
          required: ["quantity"],
          additionalProperties: false,
        },
      },
      ["title", "starts_at", "ends_at"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const zone = zoneFor(args, ZONE);
        if (!zone) return bad("That timezone is not one Eventbrite knows. Use an IANA name such as America/New_York.");
        for (const key of ["title", "starts_at", "ends_at"]) if (!has(args, key)) return bad(`A new event needs ${key}.`);
        let ticket: { name: string; quantity: number } | null = null;
        if (has(args, "free_ticket")) {
          const given = args.free_ticket as Json;
          const quantity = whole(given?.quantity, 1, 100_000);
          const name = has(given ?? {}, "name") ? str(given.name, 200) : "General admission";
          if (!quantity || !name) return bad("free_ticket needs a quantity from 1 to 100,000, and a name of up to 200 characters if one is given.");
          ticket = { name, quantity };
        }
        const built = await eventBody(session, args, zone);
        if (typeof built === "string") return bad(built);
        const created = need("create", await send<EbEvent>(session, "create", `${ORGANIZATION}/events/`, { method: "POST", body: { event: { currency: "USD", listed: true, ...built.event } } }));
        if (typeof created.id !== "string" || !EB_ID.test(created.id)) throw new SyncFailure("eventbrite create: the reply was not in the expected shape");
        const id = created.id;

        // The draft exists from here on. A ticket that fails is reported beside it, not
        // instead of it, so nobody makes the event a second time.
        let ticketMade: Json | null = null;
        let ticketProblem: string | null = null;
        if (ticket) {
          try {
            ticketMade = describeTicket(await sendFirstAccepted<EbTicket>(session, "ticket", `/events/${id}/ticket_classes/`, ticketBodies({ name: ticket.name, free: true }, null, ticket.quantity, false)));
          } catch (err) {
            if (!(err instanceof SyncFailure)) throw err;
            ticketProblem = err.message;
          }
        }
        await db.batch([audit(db, actor, { action: "eventbrite.create", detail: { eventbriteEventId: id, title: clip(created.name?.text, 200), startsAt: utc(created.start?.utc), venueId: built.venueMade?.id ?? null, ticket: Boolean(ticketMade) } })]);
        return good({
          created: true,
          event: { ...describeEvent(created), manage_url: manageUrl(id) },
          venue_created: built.venueMade ? { venue_id: built.venueMade.id, name: built.venueMade.name } : null,
          ticket: ticketMade,
          ...(ticketProblem ? { ticket_problem: `The event was made but its ticket was not: ${ticketProblem} Add it with eventbrite_set_ticket.` } : {}),
          note: DRAFT_NOTE,
        });
      }),
  },
  {
    name: "eventbrite_update_event",
    title: "Change an event on Eventbrite",
    description: "Change an event's title, times, timezone, summary, capacity, place or listing. Only the fields given are changed. A wall-clock time is read in the timezone given, or in the event's own. Works on drafts and on published events; guests are not told of a change by this tool.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema({ eventbrite_event_id: EB_EVENT, ...EVENT_FIELDS }, ["eventbrite_event_id"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const changing = Object.keys(EVENT_FIELDS).filter((key) => has(args, key));
        if (changing.length === 0) return bad("Give at least one thing to change.");
        const before = need("event", await send<EbEvent>(session, "event", `/events/${id}/`));
        const zone = zoneFor(args, before.start?.timezone ?? ZONE);
        if (!zone) return bad("That timezone is not one Eventbrite knows. Use an IANA name such as America/New_York.");
        // A start and an end travel together: Eventbrite wants both in one timezone. So
        // a change of timezone sends both, as they were unless a new one was given.
        const given: Json = { ...args };
        if (has(args, "timezone")) {
          if (!has(args, "starts_at")) given.starts_at = before.start?.utc;
          if (!has(args, "ends_at")) given.ends_at = before.end?.utc;
        }
        const built = await eventBody(session, given, zone);
        if (typeof built === "string") return bad(built);
        const after = need("update", await send<EbEvent>(session, "update", `/events/${id}/`, { method: "POST", body: { event: built.event } }));
        await db.batch([audit(db, actor, { action: "eventbrite.update", detail: { eventbriteEventId: id, title: clip(after.name?.text ?? before.name?.text, 200), changed: changing, venueId: built.venueMade?.id ?? null } })]);
        return good({ updated: true, changed: changing, event: { ...describeEvent(after), manage_url: manageUrl(id) }, venue_created: built.venueMade ? { venue_id: built.venueMade.id, name: built.venueMade.name } : null, note: SYNC_NOTE });
      }),
  },
  {
    name: "eventbrite_list_venues",
    title: "List venues on Eventbrite",
    description: "The venues the organization has saved on Eventbrite, with the venue_id that eventbrite_create_event and eventbrite_update_event take.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ continuation: { type: "string", description: "next_continuation from the previous page." } }),
    run: (args, { env }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        // This list takes no page size: Eventbrite refuses the request if one is sent.
        const continuation = str(args.continuation, 500);
        const query = continuation ? `?${new URLSearchParams({ continuation })}` : "";
        const data = need("venues", await send<{ venues?: EbVenue[]; pagination?: Paging }>(session, "venues", `${ORGANIZATION}/venues/${query}`));
        if (!Array.isArray(data.venues)) throw new SyncFailure("eventbrite venues: the reply was not in the expected shape");
        return good({ venues: data.venues.map(describeVenue), next_continuation: nextPage(data.pagination) }, "venues", () => ({ next_continuation: null, note: "This page was cut short." }));
      }),
  },
  {
    name: "eventbrite_set_ticket",
    title: "Add or change a ticket on Eventbrite",
    description:
      "Add a ticket to an event, or change one when ticket_id is given (from eventbrite_get_event). A new ticket needs a name, a quantity, and either free: true or price_usd. Only the fields given are changed. " +
      "The price of a ticket cannot change once some have been sold. A paid ticket can only be published once payouts are set up on eventbrite.com.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema(
      {
        eventbrite_event_id: EB_EVENT,
        ticket_id: { type: "string", description: "The ticket to change. Leave out to add a new one." },
        name: { type: "string", description: "Such as 'General admission'. 1 to 200 characters." },
        free: { type: "boolean", description: "True for a free ticket." },
        price_usd: { type: "number", minimum: 0.5, maximum: 10000, description: "The price in dollars, such as 25 or 12.5." },
        quantity: { type: "integer", minimum: 1, maximum: 100000, description: "How many can be had." },
        sales_start: { type: "string", description: `When it goes on sale. Left out, that is when the event is published. ${WHEN}` },
        sales_end: { type: "string", description: `When sales stop. Left out, that is an hour before the start. ${WHEN}` },
        min_per_order: { type: "integer", minimum: 1, maximum: 100, description: "The fewest tickets one order may hold." },
        max_per_order: { type: "integer", minimum: 1, maximum: 100, description: "The most tickets one order may hold." },
        hidden: { type: "boolean", description: "True to hide the ticket from the public page." },
        description: { type: "string", description: "A line shown under the ticket's name." },
      },
      ["eventbrite_event_id"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const ticketId = has(args, "ticket_id") ? eventId(args.ticket_id) : null;
        if (ticketId === undefined) return bad("ticket_id is a ticket's id on Eventbrite, digits only, from eventbrite_get_event.");
        // The event says which timezone a wall-clock sale time is in.
        const needsZone = has(args, "sales_start") || has(args, "sales_end");
        const zone = needsZone ? (need("event", await send<EbEvent>(session, "event", `/events/${id}/`)).start?.timezone ?? ZONE) : ZONE;
        const read = ticketFields(args, validZone(zone) ? zone : ZONE, !ticketId);
        if (typeof read === "string") return bad(read);
        if (ticketId && Object.keys(read.fields).length === 0 && read.priceCents === null && read.quantity === null) return bad("Give at least one thing to change.");
        const path = ticketId ? `/events/${id}/ticket_classes/${ticketId}/` : `/events/${id}/ticket_classes/`;
        const saved = await sendFirstAccepted<EbTicket>(session, "ticket", path, ticketBodies(read.fields, read.priceCents, read.quantity, Boolean(ticketId)));
        await db.batch([audit(db, actor, { action: ticketId ? "eventbrite.ticket_update" : "eventbrite.ticket_create", detail: { eventbriteEventId: id, ticketId: saved.id ?? ticketId, name: clip(saved.name, 200), free: saved.free ?? null, priceCents: read.priceCents, quantity: read.quantity } })]);
        return good({ [ticketId ? "updated" : "created"]: true, eventbrite_event_id: id, ticket: describeTicket(saved) });
      }),
  },
  {
    name: "eventbrite_set_description",
    title: "Set an event's long description on Eventbrite",
    description:
      "Replace the long description on an event's Eventbrite page. Give plain text (a blank line starts a new paragraph) or simple HTML using only p, strong, em, a, ul, ol and li. " +
      "It replaces the whole description. If the page has image or video blocks added on eventbrite.com, this refuses unless replace_all is true, since they would be removed. The short summary is set with eventbrite_update_event.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true },
    inputSchema: schema(
      {
        eventbrite_event_id: EB_EVENT,
        description: { type: "string", description: `Plain text or simple HTML, up to ${MAX_DESCRIPTION.toLocaleString("en-US")} characters.` },
        replace_all: { type: "boolean", description: "True to go ahead even though image or video blocks on the page will be removed." },
      },
      ["eventbrite_event_id", "description"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const read = descriptionHtml(args.description);
        if (typeof read === "string") return bad(read);

        // The working copy says which version comes next. An event with no description
        // yet has none, which Eventbrite answers with 404.
        const current = await send<Structured>(session, "description", `/events/${id}/structured_content/edit/`);
        if (!current.ok && current.status !== 404) need("description", current);
        const version = typeof current.data?.page_version_number === "number" || typeof current.data?.page_version_number === "string" ? Number(current.data.page_version_number) || 0 : 0;
        const modules = current.ok && Array.isArray(current.data?.modules) ? (current.data.modules as { type?: unknown }[]) : [];
        const media = modules.filter((m) => m?.type !== "text").length;
        if (media > 0 && args.replace_all !== true) return bad(`The description on Eventbrite has ${media} image or video ${media === 1 ? "block" : "blocks"}, which this would remove. Pass replace_all: true to go ahead, or edit it on eventbrite.com.`);

        // Eventbrite's documentation says to send "a new version every time" without
        // saying whether that is the current number or the next. The next is tried
        // first; told the versions do not line up, the other is tried once.
        const body = { modules: [{ type: "text", data: { body: { alignment: "left", text: read.html } } }], publish: true, purpose: "listing" };
        const post = (n: number) => send<Structured>(session, "description", `/events/${id}/structured_content/${n}/`, { method: "POST", body });
        let saved = await post(version + 1);
        if (!saved.ok && codeOf(saved) === "PAGE_VERSION_DISCONTINUITY") saved = await post(version >= 1 ? version : version + 2);
        const after = need("description", saved);
        await db.batch([audit(db, actor, { action: "eventbrite.description", detail: { eventbriteEventId: id, characters: read.html.length, blocksReplaced: modules.length, mediaRemoved: media } })]);
        return good({ saved: true, eventbrite_event_id: id, characters: read.html.length, blocks_replaced: modules.length, media_blocks_removed: media, version: after.page_version_number ?? null, manage_url: manageUrl(id) });
      }),
  },
  lifecycle({
    name: "eventbrite_publish_event",
    title: "Publish an event on Eventbrite",
    description:
      "Make a draft public on Eventbrite: its page goes live and tickets go on sale. Eventbrite wants a title, a summary or description, and at least one ticket first, and payout details if a ticket is paid. " +
      "Check the draft with eventbrite_get_event, show the teammate, and pass confirm: true.",
    verb: "publish",
    confirm: "the teammate has seen the draft and wants it public.",
    destructive: false,
    done: (event, id) => ({ published: true, eventbrite_event_id: id, name: clip(event.name?.text, 200), url: event.url ?? null, manage_url: manageUrl(id), note: SYNC_NOTE }),
  }),
  lifecycle({
    name: "eventbrite_unpublish_event",
    title: "Unpublish an event on Eventbrite",
    description: "Take a published event's page down and put it back to a draft. Eventbrite refuses if anyone has a ticket. Pass confirm: true.",
    verb: "unpublish",
    confirm: "the teammate wants this event's page taken down.",
    destructive: true,
    done: (event, id) => ({ unpublished: true, eventbrite_event_id: id, name: clip(event.name?.text, 200), manage_url: manageUrl(id) }),
  }),
  lifecycle({
    name: "eventbrite_cancel_event",
    title: "Cancel an event on Eventbrite",
    description: "Cancel an event on Eventbrite. Its page says canceled and no more tickets can be had. Eventbrite refuses while there are orders: they are refunded on eventbrite.com first. THIS CANNOT BE UNDONE. Pass confirm: true.",
    verb: "cancel",
    confirm: "the teammate has said this event is canceled.",
    destructive: true,
    done: (event, id) => ({ canceled: true, eventbrite_event_id: id, name: clip(event.name?.text, 200), manage_url: manageUrl(id) }),
  }),
  lifecycle({
    name: "eventbrite_delete_event",
    title: "Delete an event on Eventbrite",
    description: "Delete an event from Eventbrite, which is how to throw away a draft. Eventbrite refuses if the event has orders. Nothing in the database is deleted: an event already copied in stays in list_events. THIS CANNOT BE UNDONE. Pass confirm: true.",
    verb: "delete",
    confirm: "the teammate has asked for this event to be deleted from Eventbrite.",
    destructive: true,
    done: (event, id) => ({ deleted: true, eventbrite_event_id: id, name: clip(event.name?.text, 200) }),
  }),
  {
    name: "eventbrite_copy_event",
    title: "Copy an event on Eventbrite",
    description:
      "Make a new draft from an existing event, for a series: its tickets, description, venue and settings come across, with a new title and new times. The copy is a draft until eventbrite_publish_event. A wall-clock time is read in the timezone given, or in the original event's.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        eventbrite_event_id: { ...EB_EVENT, description: "The event to copy, by its id on Eventbrite." },
        title: { type: "string", description: "The new event's title. Left out, Eventbrite reuses the old one." },
        starts_at: { type: "string", description: `When the new event starts. ${WHEN}` },
        ends_at: { type: "string", description: `When the new event ends. ${WHEN}` },
        timezone: { type: "string", description: "An IANA timezone. Default: the original event's." },
        summary: { type: "string", description: "Up to 140 characters. Left out, the old one is reused." },
      },
      ["eventbrite_event_id", "starts_at", "ends_at"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const source = need("event", await send<EbEvent>(session, "event", `/events/${id}/`));
        const zone = zoneFor(args, source.start?.timezone ?? ZONE);
        if (!zone || !validZone(zone)) return bad("That timezone is not one Eventbrite knows. Use an IANA name such as America/New_York.");
        const start = moment(args.starts_at, zone);
        const end = moment(args.ends_at, zone);
        if (!start || !end) return bad("The copy needs starts_at and ends_at: a date and time such as 2027-01-15T18:30, or a full ISO time.");
        if (end <= start) return bad("The end must be after the start.");
        const body: Json = { start_date: start, end_date: end, timezone: zone };
        if (has(args, "title")) {
          const title = str(args.title, 200);
          if (!title) return bad("The title must be 1 to 200 characters.");
          body.name = title;
        }
        if (has(args, "summary")) {
          const summary = str(args.summary, 140);
          if (!summary) return bad("The summary must be 1 to 140 characters.");
          body.summary = summary;
        }
        const copy = need("copy", await send<EbEvent>(session, "copy", `/events/${id}/copy/`, { method: "POST", body }));
        if (typeof copy.id !== "string" || !EB_ID.test(copy.id)) throw new SyncFailure("eventbrite copy: the reply was not in the expected shape");
        await db.batch([audit(db, actor, { action: "eventbrite.copy", detail: { eventbriteEventId: copy.id, copiedFrom: id, title: clip(copy.name?.text, 200), startsAt: utc(copy.start?.utc) } })]);
        return good({ created: true, copied_from: id, event: { ...describeEvent(copy), manage_url: manageUrl(copy.id) }, note: DRAFT_NOTE });
      }),
  },
  {
    name: "eventbrite_list_discounts",
    title: "List an event's discount codes on Eventbrite",
    description: "The discount codes for one event: each code, what it takes off, how many times it can be used and how many times it has been.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ eventbrite_event_id: EB_EVENT }, ["eventbrite_event_id"]),
    run: (args, { env }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const query = new URLSearchParams({ scope: "event", event_id: id, page_size: "50" });
        const data = need("discounts", await send<{ discounts?: EbDiscount[]; pagination?: Paging }>(session, "discounts", `${ORGANIZATION}/discounts/?${query}`));
        if (!Array.isArray(data.discounts)) throw new SyncFailure("eventbrite discounts: the reply was not in the expected shape");
        return good({ eventbrite_event_id: id, discounts: data.discounts.map(describeDiscount), more: Boolean(nextPage(data.pagination)) }, "discounts");
      }),
  },
  {
    name: "eventbrite_create_discount",
    title: "Create a discount code on Eventbrite",
    description:
      "Make a discount code for one event: the code a buyer types, and either percent_off or amount_off_usd. It covers every ticket of the event unless ticket_ids are given. " +
      "starts and ends are dates and times on the wall in the event's own timezone, such as 2027-01-01T10:00; left out, the code works for as long as tickets are on sale.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        eventbrite_event_id: EB_EVENT,
        code: { type: "string", description: "What the buyer types: 1 to 50 letters, numbers, dots, dashes or underscores." },
        percent_off: { type: "number", minimum: 1, maximum: 100, description: "A percentage off, from 1 to 100." },
        amount_off_usd: { type: "number", minimum: 0.01, maximum: 99999.99, description: "Dollars off each ticket." },
        quantity_available: { type: "integer", minimum: 0, maximum: 100000, description: "How many times it can be used. 0 or left out means no limit." },
        starts: { type: "string", description: "When the code starts to work, in the event's timezone." },
        ends: { type: "string", description: "When the code stops working, in the event's timezone." },
        ticket_ids: { type: "array", items: { type: "string" }, maxItems: 20, description: "Only these tickets, by ticket_id from eventbrite_get_event." },
      },
      ["eventbrite_event_id", "code"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const session = open(env);
        if (!session) return bad(NO_TOKEN);
        const id = eventId(args.eventbrite_event_id);
        if (!id) return bad(NOT_AN_ID);
        const code = str(args.code, 50);
        if (!code || !/^[A-Za-z0-9_.@-]{1,50}$/.test(code)) return bad("The code must be 1 to 50 letters, numbers, dots, dashes or underscores, with no spaces.");
        if (has(args, "percent_off") === has(args, "amount_off_usd")) return bad("Give percent_off or amount_off_usd: one of them, not both.");
        const discount: Json = { type: "coded", code, event_id: id };
        if (has(args, "percent_off")) {
          const percent = args.percent_off;
          if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 1 || percent > 100) return bad("percent_off is a number from 1 to 100.");
          discount.percent_off = String(Math.round(percent * 100) / 100);
        } else {
          const amount = args.amount_off_usd;
          if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0.01 || amount > 99_999.99) return bad("amount_off_usd is dollars off, from 0.01 to 99,999.99.");
          discount.amount_off = (Math.round(amount * 100) / 100).toFixed(2);
        }
        if (has(args, "quantity_available")) {
          const quantity = whole(args.quantity_available, 0, 100_000);
          if (quantity === undefined) return bad("quantity_available must be a whole number from 0 to 100,000.");
          discount.quantity_available = quantity;
        }
        for (const [key, field] of [["starts", "start_date"], ["ends", "end_date"]] as const) {
          if (!has(args, key)) continue;
          const at = wallTime(args[key]);
          if (!at) return bad(`${key} is a date and time in the event's timezone, such as 2027-01-01T10:00.`);
          discount[field] = at;
        }
        if (discount.start_date && discount.end_date && (discount.end_date as string) <= (discount.start_date as string)) return bad("ends must be after starts.");
        if (has(args, "ticket_ids")) {
          const ids = Array.isArray(args.ticket_ids) ? args.ticket_ids.map(eventId) : [];
          if (ids.length === 0 || ids.length > 20 || ids.some((t) => !t)) return bad("ticket_ids is a list of up to 20 ticket ids from eventbrite_get_event.");
          discount.ticket_class_ids = ids;
        }
        const made = need("discount", await send<EbDiscount>(session, "discount", `${ORGANIZATION}/discounts/`, { method: "POST", body: { discount } }));
        await db.batch([audit(db, actor, { action: "eventbrite.discount_create", detail: { eventbriteEventId: id, discountId: made.id ?? null, code, percentOff: discount.percent_off ?? null, amountOff: discount.amount_off ?? null } })]);
        return good({ created: true, discount: describeDiscount({ ...made, code: made.code ?? code, event_id: made.event_id ?? id }) });
      }),
  },
];
