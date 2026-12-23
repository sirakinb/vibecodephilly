// The MCP server's Partiful tools: see the events this account hosts as Partiful has
// them now, and make, edit and publish one.
//
// Partiful has no public API. These are the calls its own website makes, ported from
// the partiful-pp-cli tool (its Go source is the reference: internal/partiful and
// internal/cli/partiful_events.go). They can change or stop working without notice, so
// a refusal here is an ordinary answer and never a fault. Signing in is shared with the
// scheduled sync (worker/sync-partiful.ts).
//
// Not possible from here, because nothing we know of does it safely: messaging or
// texting guests, changing someone's RSVP, uploading a cover image (copy_from reuses
// one from an earlier event) and managing co-hosts.
import { zonedTime } from "../src/lib/door/window";
import { audit } from "./crm";
import { clock, type Database, type Env } from "./http";
import { CONFIRM, OUTSIDE_CHANGE, OUTSIDE_READ, bad, clip, good, int, outside, schema, str, type Json, type Tool } from "./mcp-kit";
import { API, FIRESTORE, authorized, isoDate, signIn, unwrapFields, type Session } from "./sync-partiful";
import { SyncFailure, call, expect } from "./sync-shared";

const UNOFFICIAL = "Uses Partiful's own website connection, which is unofficial and may stop working.";
const AFTER = "Our own records (list_events, get_event) pick a published event up at the next sync, or at once with run_sync source partiful. A draft is not read in until it is published.";
const DEFAULT_ZONE = "America/New_York";
const MAX_DESCRIPTION = 10_000;
const PARTIFUL_ID = { type: "string", description: "The event's id on Partiful, or its partiful.com/e/<id> link. From partiful_list_events." };

const link = (id: string) => `https://partiful.com/e/${id}`;

// An event id as given: the bare id, or a partiful.com/e/<id> link.
function eventIdOf(v: unknown): string | null {
  const text = str(v, 300);
  if (!text) return null;
  let id = text;
  if (text.includes("/")) {
    const parts = text.split(/[?#]/)[0].split("/").filter(Boolean);
    const at = parts.indexOf("e");
    if (at < 0 || !parts[at + 1]) return null;
    id = parts[at + 1];
  }
  return /^[A-Za-z0-9]{12,40}$/.test(id) ? id : null;
}

// Signing in ------------------------------------------------------------------------

const NO_SECRETS = "Partiful is not connected: PARTIFUL_REFRESH_TOKEN or PARTIFUL_WEB_API_KEY is not set on the Worker.";
const connected = (env: Env) => Boolean(env.PARTIFUL_REFRESH_TOKEN && env.PARTIFUL_WEB_API_KEY);
// Said in a result when Google handed back a new sign-in token, as the sync warns too.
const signInNote = (session: Session): Json => (session.rotated ? { sign_in_warning: "Google issued a new Partiful sign-in token. The stored one may stop working soon: see sync_health." } : {});

// Partiful's own calls ---------------------------------------------------------------

// One of the functions partiful.com calls. Its answer is `result.data`, which is empty
// for a function that only does something.
async function callable<T>(session: Session, fn: string, params: Json): Promise<T | undefined> {
  const what = `partiful ${fn}`;
  const reply = await call<{ result?: { data?: T }; error?: { status?: unknown } }>(what, `${API}/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authorized(session) },
    body: JSON.stringify({ data: { params, userId: session.userId } }),
  });
  const data = expect(what, reply);
  if (data.error) {
    const code = typeof data.error.status === "string" && /^[A-Z_]{1,40}$/.test(data.error.status) ? ` ${data.error.status}` : "";
    throw new SyncFailure(`${what}: refused${code}`);
  }
  if (!data.result) throw new SyncFailure(`${what}: the reply was not in the expected shape`);
  return data.result.data;
}

type Doc = Record<string, unknown>;

// The event as its hosts see it. Only a host can read it.
async function eventDoc(session: Session, id: string): Promise<Doc> {
  const reply = await call<{ fields?: unknown }>("partiful event", `${FIRESTORE}/events/${id}`, { headers: authorized(session) });
  if (reply.status === 404) throw new SyncFailure("Partiful has no event with that id.");
  if (reply.status === 403) throw new SyncFailure("This account does not host that Partiful event, so it cannot open or change it.");
  return unwrapFields(expect("partiful event", reply).fields);
}

// A reference to another Partiful document, such as the user who made a change.
class Ref {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }
}

// A value in the wrapping Firestore wants: every value names its own type.
function wrap(v: unknown): Json {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (v instanceof Ref) return { referenceValue: `${FIRESTORE.split("/v1/")[1]}/${v.path}` };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(wrap) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v as Doc).map(([key, value]) => [key, wrap(value)])) } };
}

// Changes only the fields given, the way the website's editor does: a mask names them,
// the document must already exist (so a wrong id cannot make a new one), and the
// change is signed with who made it.
async function patchEvent(session: Session, id: string, fields: Doc): Promise<void> {
  const all: Doc = { ...fields, updatedBy: new Ref(`users/${session.userId}`) };
  const query = new URLSearchParams({ "currentDocument.exists": "true" });
  for (const key of Object.keys(all).sort()) query.append("updateMask.fieldPaths", `\`${key}\``);
  const reply = await call<unknown>("partiful event update", `${FIRESTORE}/events/${id}?${query}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...authorized(session) },
    body: JSON.stringify({ fields: Object.fromEntries(Object.entries(all).map(([key, value]) => [key, wrap(value)])) }),
  });
  expect("partiful event update", reply);
}

// A location as someone would type it into the website.
const setLocation = (session: Session, id: string, location: string) => callable(session, "setEventLocation", { eventId: id, locationInfo: { type: "freeform", value: location } });

// Reading an event -------------------------------------------------------------------

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
const status = (v: unknown) => (typeof v === "string" && v ? v.toLowerCase() : null);

// Where the event is, whichever way Partiful stored it.
function locationOf(doc: Doc): string | null {
  const info = doc.locationInfo as { value?: unknown; displayAddressLines?: unknown } | null | undefined;
  if (typeof info?.value === "string" && info.value.trim()) return info.value;
  if (Array.isArray(info?.displayAddressLines) && info.displayAddressLines.length) return info.displayAddressLines.map(String).join(", ");
  return text(doc.location);
}

// Guest counts by RSVP, in the words the rest of this server uses. Partiful counts
// people, so plus-ones are in these numbers.
function tally(v: unknown): Record<string, number> {
  const names: Record<string, string> = { SENT: "invited" };
  return Object.fromEntries(
    Object.entries((v && typeof v === "object" ? v : {}) as Doc)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 0)
      .map(([key, n]) => [names[key] ?? key.toLowerCase(), n]),
  );
}

// The questions of the newest questionnaire, as stored.
function latestQuestions(doc: Doc): Doc[] {
  const versions = Array.isArray(doc.questionnaireVersions) ? doc.questionnaireVersions : [];
  const asked = (versions.at(-1) as { questions?: unknown } | undefined)?.questions;
  return (Array.isArray(asked) ? asked : [])
    .filter((q): q is Doc => Boolean(q) && typeof q === "object")
    .map((q) => Object.fromEntries(["id", "text", "type", "required", "options"].filter((key) => q[key] !== undefined && q[key] !== null).map((key) => [key, q[key]])));
}

// Our own id for each Partiful event the sync has already read in.
async function ourIds(db: Database, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { results } = await db.prepare("SELECT id, partiful_event_id FROM events WHERE partiful_event_id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(ids)).all<{ id: string; partiful_event_id: string }>();
  return new Map(results.map((row) => [row.partiful_event_id, row.id]));
}

// Times and what may be changed ------------------------------------------------------

const zoneOk = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

// A time as someone gives it: on the wall in `zone` ("2027-01-15T18:30") or a full ISO
// time with Z or an offset. Null when it is not a real time.
function timeOf(v: unknown, zone: string): number | null {
  const given = str(v, 40);
  if (!given) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(given);
  let ms: number;
  if (local) {
    const [year, month, day, hour, minute] = local.slice(1).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
    // A day that does not exist (February 30) would roll into the next month.
    if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
    ms = zonedTime({ year, month, day, hour, minute }, zone);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(given)) ms = Date.parse(given);
  else return null;
  const year = Number.isNaN(ms) ? 0 : new Date(ms).getUTCFullYear();
  return year >= 2000 && year <= 2100 ? ms : null;
}

const BAD_TIME = "a date and time such as 2027-01-15T18:30 (on the clock in the event's timezone), or a full ISO time with Z or an offset";
const TIME_FIELDS = {
  starts_at: { type: "string", description: "When it starts: a date and time on the clock in the event's timezone such as 2027-01-15T18:30, or a full ISO 8601 time with Z or an offset." },
  timezone: { type: "string", description: "An IANA timezone such as America/New_York." },
  location: { type: "string", description: "Where it is, as you would type it: a place name and address. Up to 300 characters." },
  description: { type: "string", description: `The event's description, in plain text. New lines are kept. Up to ${MAX_DESCRIPTION.toLocaleString("en-US")} characters.` },
};

// The fields a create or an update may carry, read and checked. `zone` is the timezone
// a clock time is read in when the call does not name one.
type Given = { title?: string; zone?: string; start?: number; end?: number | null; description?: string; isPublic?: boolean; location?: string };
function read(args: Json, zone: string): Given | string {
  const given: Given = {};
  if (args.timezone !== undefined) {
    const named = str(args.timezone, 60);
    if (!named || !zoneOk(named)) return "The timezone must be an IANA name such as America/New_York.";
    given.zone = named;
  }
  const clockZone = given.zone ?? zone;
  if (args.title !== undefined) {
    const title = str(args.title, 200);
    if (!title) return "The title must be 1 to 200 characters.";
    given.title = title;
  }
  if (args.starts_at !== undefined) {
    const start = timeOf(args.starts_at, clockZone);
    if (start === null) return `starts_at must be ${BAD_TIME}.`;
    given.start = start;
  }
  if (args.ends_at !== undefined) {
    if (typeof args.ends_at === "string" && args.ends_at.trim().toLowerCase() === "none") given.end = null;
    else {
      const end = timeOf(args.ends_at, clockZone);
      if (end === null) return `ends_at must be ${BAD_TIME}, or "none" for no end time.`;
      given.end = end;
    }
  }
  if (args.description !== undefined) {
    if (typeof args.description !== "string" || !args.description.trim() || args.description.length > MAX_DESCRIPTION) return `The description must be 1 to ${MAX_DESCRIPTION.toLocaleString("en-US")} characters.`;
    given.description = args.description.replace(/\n+$/, "");
  }
  if (args.public !== undefined) {
    if (typeof args.public !== "boolean") return "public must be true or false.";
    given.isPublic = args.public;
  }
  if (args.location !== undefined) {
    const location = str(args.location, 300);
    if (!location) return "The location must be 1 to 300 characters.";
    given.location = location;
  }
  return given;
}

const iso = (ms: number) => new Date(ms).toISOString();

// What partiful.com/create starts a new event from.
const NEW_EVENT: Doc = {
  showHostList: true,
  showGuestCount: true,
  showGuestList: true,
  showActivityTimestamps: true,
  displayInviteButton: true,
  visibility: "public",
  allowGuestPhotoUpload: true,
  enableGuestReminders: true,
  rsvpsEnabled: true,
  allowGuestsToInviteMutuals: true,
  isPublic: false,
  timezone: DEFAULT_ZONE,
};
// What copy_from carries over from an earlier event: its look and its settings.
const COPIED = ["description", "image", "displaySettings", "rsvpButtonGlyphType", "showHostList", "showGuestCount", "showGuestList", "showActivityTimestamps", "displayInviteButton", "allowGuestPhotoUpload", "enableGuestReminders", "allowGuestsToInviteMutuals", "timezone", "isPublic", "visibility"];

// The tools --------------------------------------------------------------------------

export const PARTIFUL_TOOLS: Tool[] = [
  {
    name: "partiful_list_events",
    title: "List events on Partiful",
    description:
      `The events this account hosts on Partiful, as Partiful has them right now, drafts included: upcoming ones first (soonest at the top), then past ones (most recent first). ${UNOFFICIAL} ` +
      "Guest counts are people, counting plus-ones. event_id is our own id for the event once the sync has read it in, for get_event and search_people; use partiful_get_event for one event's details.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({
      when: { type: "string", enum: ["all", "upcoming", "past"], description: "Default 'all'." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Events per page. Default 20." },
      offset: { type: "integer", minimum: 0, description: "next_offset from the previous page." },
    }),
    run: (args, { env, db }) =>
      outside(async () => {
        if (!connected(env)) return bad(NO_SECRETS);
        const when = str(args.when) ?? "all";
        if (!["all", "upcoming", "past"].includes(when)) return bad("when must be all, upcoming or past.");
        const session = await signIn(env);
        const page = async (fn: string, key: string): Promise<Doc[]> => {
          const list = (await callable<Doc>(session, fn, {}))?.[key];
          if (!Array.isArray(list)) throw new SyncFailure(`partiful ${fn}: the reply was not in the expected shape`);
          return list as Doc[];
        };
        const hosted = (list: Doc[]) => list.filter((e) => Array.isArray(e.ownerIds) && e.ownerIds.includes(session.userId) && typeof e.id === "string");
        const start = (e: Doc) => isoDate(e.startDate) ?? "";
        const upcoming = when === "past" ? [] : hosted(await page("getMyUpcomingEventsForHomePage", "upcomingEvents")).sort((a, b) => start(a).localeCompare(start(b)));
        const past = when === "upcoming" ? [] : hosted(await page("getMyPastEventsForHomePage", "pastEvents")).sort((a, b) => start(b).localeCompare(start(a)));
        const all = [...upcoming.map((e) => ({ e, when: "upcoming" })), ...past.map((e) => ({ e, when: "past" }))];

        const limit = int(args.limit, 1, 50, 20);
        const offset = int(args.offset, 0, 100_000, 0);
        const shown = all.slice(offset, offset + limit);
        const ours = await ourIds(db, shown.map(({ e }) => e.id as string));
        const events = shown.map(({ e, when: timing }) => {
          const counts = tally(e.guestStatusCounts);
          return {
            partiful_event_id: e.id,
            event_id: ours.get(e.id as string) ?? null,
            title: clip(text(e.title), 200),
            status: status(e.status),
            when: timing,
            starts_at: isoDate(e.startDate),
            ends_at: isoDate(e.endDate),
            timezone: text(e.timezone),
            location: clip(text(e.location), 300),
            going: counts.going ?? 0,
            guests: typeof e.guestCount === "number" ? e.guestCount : 0,
            is_public: e.isPublic === true,
            url: link(e.id as string),
          };
        });
        return good({ events, total: all.length, next_offset: offset + limit < all.length ? offset + limit : null, ...signInNote(session) }, "events", (kept) => ({ next_offset: offset + kept }));
      }),
  },
  {
    name: "partiful_get_event",
    title: "Get an event on Partiful",
    description:
      `One Partiful event as its hosts see it right now: status (draft or published), times, location, description, whether it is public, capacity, whether RSVPs and the waitlist are on, guest counts by RSVP (people, counting plus-ones) and the RSVP questions. ${UNOFFICIAL} ` +
      "For the guests themselves and their answers use get_event with event_id, which reads our synced copy.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ partiful_event_id: PARTIFUL_ID }, ["partiful_event_id"]),
    run: (args, { env, db }) =>
      outside(async () => {
        if (!connected(env)) return bad(NO_SECRETS);
        const id = eventIdOf(args.partiful_event_id);
        if (!id) return bad("Give the event's Partiful id or its partiful.com/e/<id> link.");
        const session = await signIn(env);
        const found = (await callable<{ events?: unknown }>(session, "getEventsByIds", { eventIds: [id] }))?.events;
        const seen = Array.isArray(found) && found[0] && typeof found[0] === "object" ? (found[0] as Doc) : null;
        if (!seen) return bad("Partiful has no event with that id, or this account cannot see it.");
        // The public view first, then everything a host can read on top of it.
        let hostView = true;
        let doc: Doc = {};
        try {
          doc = await eventDoc(session, id);
        } catch (err) {
          if (!(err instanceof SyncFailure)) throw err;
          hostView = false;
        }
        const event: Doc = { ...seen, ...Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== null)) };
        const questions = latestQuestions(event).map((q) => ({ question: clip(text(q.text), 200), type: text(q.type), required: q.required === true, ...(Array.isArray(q.options) ? { options: q.options.slice(0, 20).map((o) => clip(String(o), 100)) } : {}) }));
        return good({
          partiful_event_id: id,
          event_id: (await ourIds(db, [id])).get(id) ?? null,
          title: clip(text(event.title), 200),
          status: status(event.status),
          starts_at: isoDate(event.startDate),
          ends_at: isoDate(event.endDate),
          timezone: text(event.timezone),
          location: clip(locationOf(event), 300),
          description: clip(text(event.description), 2000),
          is_public: event.isPublic === true,
          visibility: text(event.visibility),
          capacity: typeof event.maxCapacity === "number" ? event.maxCapacity : null,
          rsvps_on: flag(event.rsvpsEnabled),
          waitlist_on: flag(event.enableWaitlist),
          guests: tally(event.guestStatusCounts),
          questions,
          created_at: isoDate(event.createdAt),
          published_at: isoDate(event.publishedAt),
          short_url: text(event.publicShortUrl),
          url: link(id),
          // False when only the public view could be read, so the host-only fields are blank.
          host_view: hostView,
          ...signInNote(session),
        });
      }),
  },
  {
    name: "partiful_create_event",
    title: "Create an event on Partiful",
    description:
      `Make a new event on Partiful. Partiful publishes an event the moment it is made this way: its page is LIVE at its link at once and people who have the link can RSVP. Nobody is invited or told. There is no draft step and it cannot be taken back from here, so show the teammate the title, time and place first and pass confirm: true only on a clear yes. ${UNOFFICIAL} ` +
      "copy_from reuses an earlier event's cover image, theme, description, settings and RSVP questions, which suits a recurring series; anything given here wins over what is copied, and the copied cover image shows until it is replaced. A cover image cannot be uploaded from here, so use copy_from or add one on partiful.com. " +
      "Pass public: false to keep it off the account's public listing. Returns the new event's Partiful id, link and status as Partiful reports it.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        title: { type: "string", description: "1 to 200 characters." },
        ...TIME_FIELDS,
        ends_at: { type: "string", description: "When it ends, in the same forms as starts_at. Optional." },
        timezone: { type: "string", description: `An IANA timezone. Default: the copied event's, otherwise ${DEFAULT_ZONE}.` },
        public: { type: "boolean", description: "True to let anyone with the link find and share it. Default false, or what the copied event has." },
        copy_from: { type: "string", description: "The Partiful id or link of an event this account hosts, to copy the look, settings and questions from." },
        invite_cohosts: { type: "boolean", description: "With copy_from: true to send the copied event's other hosts a co-host request for the new one. Default false." },
        confirm: CONFIRM("the teammate has seen the title, time and place, knows the page goes live at once, and said to make it."),
      },
      ["title", "starts_at", "confirm"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        if (args.confirm !== true) return bad("Making an event on Partiful puts its page live at once. Pass confirm: true once the teammate has seen the title, time and place and asked for it.");
        if (!connected(env)) return bad(NO_SECRETS);
        const source = args.copy_from === undefined ? null : eventIdOf(args.copy_from);
        if (args.copy_from !== undefined && !source) return bad("copy_from must be a Partiful event id or a partiful.com/e/<id> link.");
        if (args.title === undefined || args.starts_at === undefined) return bad("A new event needs a title and starts_at.");
        // Checked once before anything is asked of Partiful, and read again below once
        // the copied event's timezone is known.
        const checked = read(args, DEFAULT_ZONE);
        if (typeof checked === "string") return bad(checked);
        if (typeof checked.end === "number" && checked.start !== undefined && checked.end <= checked.start) return bad("ends_at must be after starts_at.");

        const session = await signIn(env);
        const event: Doc = { ...NEW_EVENT };
        const cohosts: string[] = [];
        let questions = 0;
        if (source) {
          const from = await eventDoc(session, source);
          for (const key of COPIED) if (from[key] !== undefined && from[key] !== null) event[key] = from[key];
          const asked = latestQuestions(from);
          if (asked.length) {
            event.questionnaireVersions = [{ questions: asked, createdAt: iso(clock.now()) }];
            event.questionnaireEnabled = true;
            questions = asked.length;
          }
          if (args.invite_cohosts === true) {
            for (const owner of Array.isArray(from.owners) ? from.owners : []) {
              const uid = typeof owner === "string" ? owner.split("/").pop() : "";
              if (uid && uid !== session.userId) cohosts.push(uid);
            }
          }
        }
        // Clock times are read in the timezone named here, else the copied event's.
        const given = read(args, typeof event.timezone === "string" && zoneOk(event.timezone) ? event.timezone : DEFAULT_ZONE);
        if (typeof given === "string") return bad(given);
        if (given.start === undefined || !given.title) return bad("A new event needs a title and starts_at.");
        if (typeof given.end === "number" && given.end <= given.start) return bad("ends_at must be after starts_at.");
        if (given.zone) event.timezone = given.zone;
        event.title = given.title;
        event.startDate = iso(given.start);
        if (typeof given.end === "number") event.endDate = iso(given.end);
        if (given.description !== undefined) event.description = given.description;
        if (given.isPublic !== undefined) event.isPublic = given.isPublic;

        const made = await callable<unknown>(session, "createEvent", { event, cohostIds: cohosts });
        const madeId = typeof made === "string" ? made : made && typeof made === "object" ? ((made as Doc).eventId ?? (made as Doc).id) : null;
        if (typeof madeId !== "string" || !/^[A-Za-z0-9]{12,40}$/.test(madeId)) throw new SyncFailure("partiful createEvent: the reply was not in the expected shape, so it is not known whether the event was made. Check partiful_list_events before trying again.");

        // The event exists from here on: what follows is reported, never thrown, so the
        // caller is not led to make it twice.
        let locationSet: boolean | null = null;
        // Partiful publishes on create. Its own word for the state is read back below.
        let state: string | null = "published";
        try {
          if (given.location) {
            locationSet = false;
            await setLocation(session, madeId, given.location);
            locationSet = true;
          }
        } catch (err) {
          if (!(err instanceof SyncFailure)) throw err;
        }
        try {
          state = status((await eventDoc(session, madeId)).status) ?? state;
        } catch (err) {
          if (!(err instanceof SyncFailure)) throw err;
        }
        await db.batch([audit(db, actor, { action: "partiful.create", detail: { partiful_event_id: madeId, title: given.title, copied_from: source } })]);
        return good({
          created: true,
          partiful_event_id: madeId,
          title: given.title,
          status: state,
          starts_at: event.startDate,
          ends_at: event.endDate ?? null,
          timezone: event.timezone,
          url: link(madeId),
          ...(source ? { copied_from: source, questions_copied: questions, cohost_requests_sent: cohosts.length } : {}),
          ...(locationSet === null ? {} : locationSet ? { location: given.location } : { location_error: "The event was made, but Partiful did not take the location. Set it with partiful_update_event." }),
          next: state === "published" ? `The page is live at its link now. Nobody has been invited. Look it over with partiful_get_event. ${AFTER}` : `Partiful holds this as ${state ?? "an event that is not live"}. Look it over with partiful_get_event, then publish it with partiful_publish_event. ${AFTER}`,
          ...signInNote(session),
        });
      }),
  },
  {
    name: "partiful_update_event",
    title: "Edit an event on Partiful",
    description:
      `Change an event this account hosts on Partiful: its title, times, timezone, description, location or whether it is public. Only what is given is changed, and guests see the change at once on a published event. ${UNOFFICIAL} ` +
      "Returns each field that changed, with its old and new value. Nothing is sent to guests from here.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema(
      {
        partiful_event_id: PARTIFUL_ID,
        title: { type: "string", description: "1 to 200 characters." },
        ...TIME_FIELDS,
        ends_at: { type: "string", description: "When it ends, in the same forms as starts_at, or \"none\" to take the end time off." },
        public: { type: "boolean", description: "True to let anyone with the link find and share it, false to make it private." },
      },
      ["partiful_event_id"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        if (!connected(env)) return bad(NO_SECRETS);
        const id = eventIdOf(args.partiful_event_id);
        if (!id) return bad("Give the event's Partiful id or its partiful.com/e/<id> link.");
        if (!["title", "starts_at", "ends_at", "timezone", "description", "public", "location"].some((key) => args[key] !== undefined)) return bad("Give at least one thing to change.");

        const session = await signIn(env);
        const doc = await eventDoc(session, id);
        const given = read(args, typeof doc.timezone === "string" && zoneOk(doc.timezone) ? doc.timezone : DEFAULT_ZONE);
        if (typeof given === "string") return bad(given);

        const startNow = Date.parse(isoDate(doc.startDate) ?? "");
        const endNow = Date.parse(isoDate(doc.endDate) ?? "");
        const start = given.start ?? startNow;
        const end = given.end === undefined ? endNow : given.end;
        if (typeof end === "number" && !Number.isNaN(end) && !Number.isNaN(start) && end <= start && (given.start !== undefined || given.end !== undefined)) return bad("The event must end after it starts.");

        const fields: Doc = {};
        const changes: { field: string; from: unknown; to: unknown }[] = [];
        const change = (field: string, key: string, from: unknown, to: unknown, value: unknown) => {
          fields[key] = value;
          changes.push({ field, from, to });
        };
        if (given.title !== undefined && given.title !== doc.title) change("title", "title", clip(text(doc.title), 200), given.title, given.title);
        if (given.start !== undefined && given.start !== startNow) change("starts_at", "startDate", isoDate(doc.startDate), iso(given.start), new Date(given.start));
        if (given.end === null && !Number.isNaN(endNow)) change("ends_at", "endDate", isoDate(doc.endDate), null, null);
        if (typeof given.end === "number" && given.end !== endNow) change("ends_at", "endDate", isoDate(doc.endDate), iso(given.end), new Date(given.end));
        if (given.zone !== undefined && given.zone !== doc.timezone) change("timezone", "timezone", text(doc.timezone), given.zone, given.zone);
        if (given.description !== undefined && given.description !== doc.description) change("description", "description", clip(text(doc.description), 160), clip(given.description, 160), given.description);
        if (given.isPublic !== undefined && given.isPublic !== doc.isPublic) change("public", "isPublic", flag(doc.isPublic), given.isPublic, given.isPublic);
        const whereNow = locationOf(doc);
        const move = given.location !== undefined && given.location !== whereNow ? given.location : null;
        if (move) changes.push({ field: "location", from: clip(whereNow, 300), to: move });

        const title = given.title ?? clip(text(doc.title), 200);
        if (changes.length === 0) return good({ changed: false, partiful_event_id: id, title, changes, note: "Nothing to change: every value given already matches the event.", url: link(id), ...signInNote(session) });
        if (Object.keys(fields).length) await patchEvent(session, id, fields);
        if (move) await setLocation(session, id, move);
        await db.batch([audit(db, actor, { action: "partiful.update", detail: { partiful_event_id: id, title, fields: changes.map((c) => c.field) } })]);
        return good({ changed: true, partiful_event_id: id, title, status: status(doc.status), changes, url: link(id), next: AFTER, ...signInNote(session) });
      }),
  },
  {
    name: "partiful_publish_event",
    title: "Publish a draft event on Partiful",
    description:
      `Publish a draft event on Partiful, such as one saved as a draft on partiful.com (an event made with partiful_create_event is live already). Its page goes live at its link, people can RSVP, and Partiful may notify its co-hosts. There is no way to take it back to a draft from here, so look at it with partiful_get_event first and pass confirm: true. ${UNOFFICIAL} ` +
      "Harmless on an event that is already published.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema({ partiful_event_id: PARTIFUL_ID, confirm: CONFIRM("the teammate has asked for this event to go live.") }, ["partiful_event_id", "confirm"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        if (args.confirm !== true) return bad("Publishing makes the event live. Pass confirm: true once the teammate has asked for it.");
        if (!connected(env)) return bad(NO_SECRETS);
        const id = eventIdOf(args.partiful_event_id);
        if (!id) return bad("Give the event's Partiful id or its partiful.com/e/<id> link.");
        const session = await signIn(env);
        const doc = await eventDoc(session, id);
        const title = clip(text(doc.title), 200);
        if (status(doc.status) === "published") return good({ published: true, already_published: true, partiful_event_id: id, title, url: link(id), ...signInNote(session) });
        await callable(session, "publishEvent", { eventId: id });
        await db.batch([audit(db, actor, { action: "partiful.publish", detail: { partiful_event_id: id, title } })]);
        return good({ published: true, already_published: false, partiful_event_id: id, title, was: status(doc.status), url: link(id), next: AFTER, ...signInNote(session) });
      }),
  },
];
