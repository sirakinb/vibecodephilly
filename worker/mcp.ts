// The Vibe Code Philly MCP server, at /mcp: how a teammate's AI tool (Claude, ChatGPT,
// Claude Code, Codex, T3 Code) reads and manages the same data the master portal does.
//
// Transport: MCP's Streamable HTTP, written by hand. Each request is one JSON-RPC
// message in a POST and each answer is one JSON object; nothing is streamed and nothing
// is remembered between requests. It speaks both generations of the protocol:
//   2026-07-28          no handshake: every request carries its version and the
//                       client's details in `_meta` and in headers, and the server
//                       describes itself through `server/discover`
//   2025-11-25, 2025-06-18, 2025-03-26
//                       the `initialize` handshake, `notifications/initialized`, `ping`
// Specification: https://modelcontextprotocol.io/specification/2026-07-28
//
// Sign-in is its own, apart from the website's shared secret: one token per teammate
// (table `agent_tokens`, made with scripts/create-agent-token.mjs), sent as
// `Authorization: Bearer <token>`. A `read` token can look things up. A `manage` token
// can also make changes, and every change is written to `audit_log` under the token's
// label. A revoked token stops working on its next request.
//
// An app that signs in through a browser (Claude on the web, ChatGPT) sends an access
// token from worker/oauth.ts instead. It stands for the teammate who allowed the app:
// the same label, never more than their token's access, and it stops with their token.
import { BAD_TOKENS, checkAgentToken } from "./agent-auth";
import { addNote, addPerson, addWalkIn, audit, changeTag, checkInGuest, createEvent, deletePerson, eventGuests, getEventDetail, getPerson, listAudit, listEventsDetailed, listPeople, listSubmissions, mergeTwo, peopleOptions, personByEmail, renamePerson, setCheckIn, stats, undoCheckIn, unsubscribePerson, updateEvent, EMAIL_STATUSES, PEOPLE_SORTS, type EventDetail, type PersonSummary } from "./crm";
import { callerKey, clock, hit, later, type Background, type Env } from "./http";
import { EMAIL_TOOLS } from "./mcp-email";
import { EVENTBRITE_TOOLS } from "./mcp-eventbrite";
import { PARTIFUL_TOOLS } from "./mcp-partiful";
import { CHANGE, EVENT_ID, PERSON_ID, READ, bad, clip, good, int, schema, settle, str, type Context, type Json, type Outcome, type Token, type Tool } from "./mcp-kit";
import { challenge, checkAccessToken, endConnection, isAccessToken, listConnections, PATHS } from "./oauth";
import { SOURCES, healthReport, recentRuns, runSource } from "./sync";
import type { SourceName } from "./sync-shared";

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED = [MODERN, ...LEGACY];
const SERVER = { name: "vibe-code-philly", title: "Vibe Code Philly", version: "2.0.0" };
const SITE = "https://vibecodephl.com";
const INSTRUCTIONS =
  "Vibe Code Philly's community records and the tools that go with them: people (one record per human), events, RSVPs, door check-ins, website form submissions, the email list with its lists and broadcasts in Resend, and the event pages on Partiful and Eventbrite. " +
  "A person is named by person_id (a UUID) and an event by event_id (a readable slug such as ai-holiday-soiree-2026-12-21). " +
  "Times are UTC in ISO 8601; events happen in Philadelphia (America/New_York). Lists come a page at a time: pass next_cursor or next_offset back to read on. " +
  "These are real people's details. Share them only with the teammate you are working for, and make a change only when they ask for it. " +
  "Anything that sends an email or makes an event page public reaches people outside the team: show the teammate exactly what will go and to how many people, and act only on a clear yes.";

// Tool calls allowed per token per minute.
const CALLS = { max: 120, windowMs: 60_000 };
// Large enough for a whole email written as HTML.
const MAX_BODY = 300_000;
// The most one tool result may hold, in characters of JSON. A list that would be longer
// loses rows from its end and says so.
export const MAX_RESULT = 24_000;

const http = (status: number, body: object | null, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...(body === null ? {} : { "Content-Type": "application/json" }), "Cache-Control": "no-store", ...headers } });

const rpcError = (status: number, id: unknown, code: number, message: string, data?: object, headers?: Record<string, string>) =>
  http(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }, headers);

// Sign-in --------------------------------------------------------------------------

// Written at most every ten minutes, so reading does not cost a write each time.
const STAMP_EVERY = 10 * 60_000;
const due = (last: string | null, now: number) => !last || now - Date.parse(last) > STAMP_EVERY;

async function signIn(request: Request, env: Env, background?: Background): Promise<Token | Response> {
  const origin = new URL(request.url).origin;
  const header = request.headers.get("Authorization");
  // One answer for a missing, malformed, wrong or revoked token. It also says where an
  // app that signs in through a browser can start (worker/oauth.ts).
  const unauthorized = (error?: string) => http(401, { error: "unauthorized" }, { "WWW-Authenticate": challenge(origin, error) });
  // Nothing was offered, so nothing was guessed: an app's first, unsigned request is how
  // it finds the sign-in, and is not counted against anyone.
  if (header === null) return unauthorized();
  const given = /^Bearer (.+)$/.exec(header)?.[1] ?? "";
  const now = clock.now();

  // An access token from the web sign-in. It is 256 random bits and lasts an hour, so
  // an out-of-date one is routine, not a guess: the app refreshes it and comes back.
  if (isAccessToken(given)) {
    const connection = await checkAccessToken(env.DB, given, `${origin}${PATHS.resource}`);
    if (!connection) return unauthorized("invalid_token");
    if (due(connection.grantLastUsedAt, now) || due(connection.tokenLastUsedAt, now)) {
      await later(background, "mcp: last used", () =>
        env.DB.batch([
          env.DB.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").bind(new Date(now).toISOString(), connection.grantId),
          env.DB.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").bind(new Date(now).toISOString(), connection.tokenId),
        ]),
      );
    }
    return { id: connection.tokenId, label: connection.label, access: connection.access, grantId: connection.grantId };
  }

  const checked = await checkAgentToken(env.DB, given, await callerKey(request.headers.get("CF-Connecting-IP")));
  if (!checked.ok) return checked.limited ? http(429, { error: "too many attempts" }, { "Retry-After": String(Math.ceil(BAD_TOKENS.windowMs / 1000)) }) : unauthorized();
  const { token } = checked;
  if (due(token.lastUsedAt, now)) {
    await later(background, "mcp: last used", () => env.DB.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").bind(new Date(now).toISOString(), token.id).run());
  }
  return { id: token.id, label: token.label, access: token.access };
}

// Tools ----------------------------------------------------------------------------

const FORMS = ["talent", "partner", "speak", "showcase", "program"];

const person = (p: PersonSummary): Json => ({
  person_id: p.id,
  name: p.name,
  email: p.email,
  email_status: p.emailStatus,
  events_attended: p.eventsAttended,
  events_rsvped: p.eventsRsvped,
  events_joined: p.eventsJoined,
  forms_submitted: p.submissionKinds,
  tags: p.tags,
  first_seen_at: p.firstSeenAt,
  last_seen_at: p.lastSeenAt,
});

const event = (e: EventDetail): Json => ({
  event_id: e.id,
  title: e.title,
  starts_at: e.startsAt,
  venue: e.venue,
  platforms: e.platforms,
  upcoming: e.upcoming,
  rsvps: e.rsvps,
  going: e.going,
  checked_in: e.attended,
  people_in: e.peopleIn,
  check_in: { open: e.checkIn.open, mode: e.checkIn.mode, opens_at: e.checkIn.opensAt, closes_at: e.checkIn.closesAt, url: `${SITE}/checkin/${e.id}` },
});

const CORE_TOOLS: Tool[] = [
  {
    name: "search_people",
    title: "Search people",
    description:
      "Find people in the community, a page at a time. Each word of `query` matches the start of a word in a name or of an email address (so 'jor smi' finds Jordan Smith, and 'acme.com' finds everyone at that domain). " +
      "Filters narrow the list and can be combined. Returns a short summary of each person; use get_person for one person's full history.",
    access: "read",
    annotations: READ,
    inputSchema: schema({
      query: { type: "string", description: "Words from a name or an email. Leave out to list everyone." },
      email_status: { type: "string", enum: [...EMAIL_STATUSES], description: "Where they stand on the email list. 'removed' is no longer used, 'none' means no address on the list." },
      attended: { type: "boolean", description: "True for people who have been checked in at one event or more." },
      returning: { type: "boolean", description: "True for returning guests: checked in at, or said going to, two events or more." },
      event_id: { type: "string", description: "Only people connected to this event. See event_mode." },
      event_mode: { type: "string", enum: ["any", "rsvped", "attended"], description: "With event_id: 'any' (an RSVP of any kind or a check-in, the default), 'rsvped' (said going, maybe, interested or waitlist) or 'attended' (checked in)." },
      form: { type: "string", enum: FORMS, description: "Only people who sent this website form." },
      tag: { type: "string", description: "Only people with this tag." },
      sort: { type: "string", enum: [...PEOPLE_SORTS], description: "'name' (A to Z, the default), 'recent' (last seen first), 'newest' (first seen most recently) or 'events' (most events attended first)." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "People per page. Default 20." },
      cursor: { type: "string", description: "next_cursor from the previous page, with the same filters and sort." },
    }),
    async run(args, { db }) {
      const found = await listPeople(db, {
        q: str(args.query),
        status: str(args.email_status),
        attended: args.attended === true,
        returning: args.returning === true,
        event: str(args.event_id),
        eventMode: str(args.event_mode),
        form: str(args.form),
        tag: str(args.tag),
        sort: str(args.sort),
        cursor: str(args.cursor, 600),
        limit: int(args.limit, 1, 50, 20),
      });
      return good({ people: found.people.map(person), matching: found.totalCapped ? `${found.total}+` : found.total, next_cursor: found.next }, "people", (kept) => ({ next_cursor: found.after[kept - 1] ?? null }));
    },
  },
  {
    name: "get_person",
    title: "Get a person",
    description:
      "Everything known about one person: who they are, every email, their place on the email list, tags, notes, and a timeline (newest first) of each RSVP with their answers to that event's questions, each check-in, each website form with its answers, email-list changes and changes staff made. " +
      "Give person_id, or email to look them up by an address. A person who was merged into another record is returned as that record.",
    access: "read",
    annotations: READ,
    inputSchema: schema({
      person_id: PERSON_ID,
      email: { type: "string", description: "An email address of theirs, instead of person_id." },
      timeline_limit: { type: "integer", minimum: 1, maximum: 100, description: "Timeline entries to return, newest first. Default 40." },
    }),
    async run(args, { db }) {
      const id = str(args.person_id) ?? (str(args.email) ? (await personByEmail(db, args.email))?.id : undefined);
      if (!str(args.person_id) && !str(args.email)) return bad("Give person_id or email.");
      const record = id ? await getPerson(db, id) : null;
      if (!record) return bad("No person was found for that id or email.");
      const limit = int(args.timeline_limit, 1, 100, 40);
      const timeline = record.timeline.slice(0, limit).map((entry) => {
        if (entry.type === "rsvp") return { type: "rsvp", at: entry.at, event_id: entry.eventId, event: entry.eventTitle, event_starts_at: entry.eventStartsAt, platform: entry.source, status: entry.status, party_size: entry.partySize, answers: entry.answers.map((a) => ({ question: clip(a.question, 200), answer: clip(a.answer, 500) })), note: clip(entry.note, 500) };
        if (entry.type === "check_in") return { type: "check_in", at: entry.at, event_id: entry.eventId, event: entry.eventTitle, method: entry.method, party_size: entry.partySize, walk_in: entry.walkIn, checked_in_by: entry.by };
        if (entry.type === "submission") return { type: "website_form", at: entry.at, form: entry.kind, label: entry.label, answers: Object.fromEntries(Object.entries(entry.answers).map(([field, value]) => [field, typeof value === "string" ? clip(value, 500) : value])) };
        if (entry.type === "email_list") return { type: "email_list", at: entry.at, change: entry.change, email: entry.email, source: entry.source };
        if (entry.type === "note") return { type: "note", at: entry.at, note: clip(entry.body, 1000), by: entry.by };
        return { type: "change", at: entry.at, action: entry.action, by: entry.by, via: entry.via, detail: entry.detail };
      });
      return good(
        {
          person: { ...person(record.person), emails: record.person.addresses.map((a) => ({ email: a.email, email_status: a.status })), name_corrected_by_staff: record.person.correctedName, merged_records: record.person.mergedCount },
          merged_from: record.mergedFrom,
          timeline,
          timeline_truncated: record.timelineTruncated || record.timeline.length > limit,
        },
        "timeline",
        () => ({ timeline_truncated: true }),
      );
    },
  },
  {
    name: "list_events",
    title: "List events",
    description: "Events with their counts and whether guest check-in is open: upcoming ones first (soonest at the top), then past ones (most recent first). Counts are people, each counted once.",
    access: "read",
    annotations: READ,
    inputSchema: schema({
      when: { type: "string", enum: ["all", "upcoming", "past"], description: "Default 'all'. An event counts as upcoming until 12 hours after it starts." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Events per page. Default 20." },
      offset: { type: "integer", minimum: 0, description: "next_offset from the previous page." },
    }),
    async run(args, { db }) {
      const found = await listEventsDetailed(db, { when: str(args.when), limit: int(args.limit, 1, 50, 20), offset: int(args.offset, 0, 100_000, 0) });
      const offset = int(args.offset, 0, 100_000, 0);
      return good({ events: found.events.map(event), total: found.total, next_offset: found.nextOffset }, "events", (kept) => ({ next_offset: offset + kept }));
    },
  },
  {
    name: "get_event",
    title: "Get an event",
    description:
      "One event: its counts, whether guest check-in is open, its check-in link, and its guests a page at a time (one row per person, walk-ins last). " +
      "A guest's check_in_id is what undo_check_in takes, and guest_id or person_id is what check_in_guest takes.",
    access: "read",
    annotations: READ,
    inputSchema: schema(
      {
        event_id: EVENT_ID,
        guests: { type: "string", enum: ["all", "checked_in", "not_checked_in", "none"], description: "Which guests to list. Default 'all'. 'none' returns the counts only." },
        query: { type: "string", description: "Only guests whose name or email contains this text." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Guests per page. Default 50." },
        offset: { type: "integer", minimum: 0, description: "next_offset from the previous page." },
      },
      ["event_id"],
    ),
    async run(args, { db }) {
      const detail = await getEventDetail(db, args.event_id);
      if (!detail) return bad("No event has that id. Use list_events to find it.");
      const which = str(args.guests) ?? "all";
      if (which === "none") return good({ event: event(detail) });
      const query = str(args.query)?.toLowerCase();
      const all = (await eventGuests(db, detail.id)).filter(
        (g) => (which === "checked_in" ? g.checkIn : which === "not_checked_in" ? !g.checkIn : true) && (!query || g.name.toLowerCase().includes(query) || Boolean(g.email?.toLowerCase().includes(query))),
      );
      const limit = int(args.limit, 1, 100, 50);
      const offset = int(args.offset, 0, 100_000, 0);
      const guests = all.slice(offset, offset + limit).map((g) => ({
        guest_id: g.status === "walk_in" ? null : g.id,
        person_id: g.personId,
        name: g.name,
        email: g.email,
        rsvp: g.status,
        party_size: g.partySize,
        platforms: g.sources,
        checked_in_at: g.checkIn?.at ?? null,
        check_in_id: g.checkIn?.id ?? null,
      }));
      return good({ event: event(detail), guests, guests_matching: all.length, next_offset: offset + limit < all.length ? offset + limit : null }, "guests", (kept) => ({ next_offset: offset + kept }));
    },
  },
  {
    name: "list_submissions",
    title: "List website form submissions",
    description: "Recent submissions to the website's forms (talent network, partner inquiry, speaker application, showcase, program waitlist), newest first, with who sent each and their answers. A partner inquiry about hiring carries the role (role_type, role_skills, role_description, role_location and more), and one about a project or business challenge carries the challenge (challenge_title, challenge_problem, challenge_outcome, challenge_engagement and more).",
    access: "read",
    annotations: READ,
    inputSchema: schema({
      form: { type: "string", enum: FORMS, description: "Only this form." },
      interest: { type: "string", description: "Only partner inquiries with this pick under \"Interested in\", in the form's own words: \"Hiring or sourcing talent\", \"Submitting a project or business challenge\", \"Hosting an event\", \"Sponsoring\", \"Credits / perks\", \"Running a workshop\" or \"Something else\"." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "Submissions per page. Default 20." },
      cursor: { type: "string", description: "next_cursor from the previous page." },
    }),
    async run(args, { db }) {
      const found = await listSubmissions(db, { kind: str(args.form), interest: str(args.interest, 120), limit: int(args.limit, 1, 50, 20), cursor: str(args.cursor, 600) });
      const submissions = found.submissions.map((s) => ({ submission_id: s.id, form: s.kind, label: s.label, name: s.name, email: s.email, person_id: s.personId, submitted_at: s.submittedAt, answers: s.answers }));
      return good({ submissions, next_cursor: found.next }, "submissions", (kept) => ({ next_cursor: found.after[kept - 1] ?? null }));
    },
  },
  {
    name: "sync_health",
    title: "Sync health",
    description:
      "Whether the scheduled sync with Partiful, Eventbrite and Resend is working: each source's state ('ok', 'failing', 'stale' or 'waiting'), its last error, and the most recent runs. " +
      "'stale' on every source means the schedule has stopped. A failing 'partiful' source usually needs someone to sign in to Partiful again: see the README section 'When Partiful breaks'.",
    access: "read",
    annotations: READ,
    inputSchema: schema({}),
    async run(_args, { db }) {
      const [health, runs] = await Promise.all([healthReport(db), recentRuns(db, null, 10)]);
      return good(
        {
          healthy: health.healthy,
          checked_at: health.now,
          sources: health.sources.map((s) => ({ source: s.source, status: s.status, running: s.running, last_success_at: s.lastSuccessAt, last_failure_at: s.lastFailureAt, last_error: s.lastError, consecutive_failures: s.consecutiveFailures, warning: s.warning, next_due_at: s.nextDueAt })),
          recent_runs: runs.map((r) => ({ source: r.source, started_by: r.startedBy, started_at: r.startedAt, ok: r.ok, counts: r.counts, error: r.error })),
          totals: health.totals,
        },
        "recent_runs",
      );
    },
  },
  {
    name: "get_stats",
    title: "Community totals",
    description: "Totals across everything: people, how many have attended and how many are returning, events, RSVPs, check-ins, website forms by kind, and the email list by status. Worked out at most every half hour; as_of says when.",
    access: "read",
    annotations: READ,
    inputSchema: schema({}),
    async run(_args, { db }) {
      const { asOf, emailList, submissionsByForm, ...totals } = await stats(db);
      return good({ ...totals, email_list: emailList, submissions_by_form: submissionsByForm, as_of: asOf });
    },
  },
  {
    name: "check_in_guest",
    title: "Check a guest in",
    description: "Record that someone on an event's guest list has arrived. Name them by guest_id (from get_event), person_id or email: exactly one. Safe to repeat: a guest is checked in once. For someone with no RSVP use add_walk_in.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema(
      { event_id: EVENT_ID, guest_id: { type: "string", description: "The guest's row on this event, from get_event." }, person_id: PERSON_ID, email: { type: "string", description: "The email they RSVPed with." } },
      ["event_id"],
    ),
    async run(args, { db, actor }) {
      const given = [str(args.guest_id), str(args.person_id), str(args.email)].filter(Boolean).length;
      if (given !== 1) return bad("Give exactly one of guest_id, person_id or email.");
      return settle(await checkInGuest(db, actor, args.event_id, { registrationId: str(args.guest_id), personId: str(args.person_id), email: str(args.email) }), (r) => ({ checked_in: true, already_checked_in: !r.created, check_in_id: r.checkInId, name: r.name, person_id: r.personId, event_id: r.eventId }));
    },
  },
  {
    name: "undo_check_in",
    title: "Undo a check-in",
    description: "Remove a check-in made by mistake. The guest goes back to not checked in; their RSVP is untouched. Harmless if it was already removed.",
    access: "manage",
    annotations: { ...CHANGE, destructiveHint: true },
    inputSchema: schema({ event_id: EVENT_ID, check_in_id: { type: "string", format: "uuid", description: "From check_in_guest, add_walk_in or get_event." } }, ["event_id", "check_in_id"]),
    async run(args, { db, actor }) {
      return settle(await undoCheckIn(db, actor, args.event_id, args.check_in_id), (r) => ({ removed: r.removed, event_id: r.eventId }));
    },
  },
  {
    name: "add_walk_in",
    title: "Add a walk-in",
    description: "Check in someone who came without an RSVP. If the email given is on the guest list after all, that RSVP is checked in instead (walk_in comes back false). A walk-in with an email becomes a person and joins the email list.",
    access: "manage",
    annotations: { ...CHANGE, idempotentHint: false },
    inputSchema: schema(
      { event_id: EVENT_ID, name: { type: "string", description: "Their full name." }, email: { type: "string", description: "Optional." }, party_size: { type: "integer", minimum: 1, maximum: 20, description: "Them plus anyone with them. Default 1." } },
      ["event_id", "name"],
    ),
    async run(args, { db, actor }) {
      return settle(await addWalkIn(db, actor, args.event_id, { name: args.name, email: args.email, partySize: args.party_size }), (r) => ({ checked_in: true, already_checked_in: !r.created, walk_in: r.walkIn, check_in_id: r.checkInId, name: r.name, person_id: r.personId, event_id: r.eventId }));
    },
  },
  {
    name: "create_event",
    title: "Create an event",
    description:
      "Make an event that is not on Partiful or Eventbrite (those are added by the sync on its own). Its id is made from the title and the day. Returns the event with its check-in link; the printable sign and QR code are in the portal.",
    access: "manage",
    annotations: { ...CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        title: { type: "string", description: "1 to 200 characters." },
        starts_at: { type: "string", description: "When it starts: a date and time in Philadelphia such as 2027-01-15T18:30, or a full ISO 8601 time with Z or an offset." },
        venue: { type: "string", description: "Where it is. Optional." },
      },
      ["title", "starts_at"],
    ),
    async run(args, { db, actor }) {
      return settle(await createEvent(db, actor, { title: args.title, startsAt: args.starts_at, venue: args.venue }), (r) => ({ created: true, event: event(r.event), door_view_url: `${SITE}/admin/events/${r.event.id}`, sign_url: `${SITE}/admin/events/${r.event.id}/sign` }));
    },
  },
  {
    name: "update_event",
    title: "Change an event made by hand",
    description:
      "Change the title, start or venue of an event that was made here with create_event. Only the fields given are changed, and the event keeps its id and its check-in link. An event that comes from Partiful or Eventbrite is changed there (partiful_update_event, eventbrite_update_event) and follows at the next sync.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema(
      {
        event_id: EVENT_ID,
        title: { type: "string", description: "1 to 200 characters." },
        starts_at: { type: "string", description: "A date and time in Philadelphia such as 2027-01-15T18:30, or a full ISO 8601 time with Z or an offset." },
        venue: { type: "string", description: "Where it is. An empty string clears it." },
      },
      ["event_id"],
    ),
    async run(args, { db, actor }) {
      return settle(await updateEvent(db, actor, args.event_id, { title: args.title, startsAt: args.starts_at, venue: args.venue }), (r) => ({ updated: true, changed: r.changed, event: event(r.event) }));
    },
  },
  {
    name: "set_event_check_in",
    title: "Open or close guest check-in",
    description: "Guests can check themselves in from the start of the event's day in Philadelphia until 12 hours after it starts. 'open' or 'closed' overrides that for one event; 'auto' goes back to the schedule. Staff can always check guests in, whatever this says.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema({ event_id: EVENT_ID, mode: { type: "string", enum: ["auto", "open", "closed"] } }, ["event_id", "mode"]),
    async run(args, { db, actor }) {
      return settle(await setCheckIn(db, actor, args.event_id, args.mode), (r) => ({ event: event(r.event) }));
    },
  },
  {
    name: "update_person_name",
    title: "Correct a person's name",
    description: "Set the name a person is shown by. It wins over every name from forms, RSVPs and the email list from then on, and is sent to the email list for their addresses.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema({ person_id: PERSON_ID, name: { type: "string", description: "Their full name, 1 to 200 characters." } }, ["person_id", "name"]),
    async run(args, { db, actor }) {
      return settle(await renamePerson(db, actor, args.person_id, args.name), (r) => ({ person_id: r.personId, name: r.name }));
    },
  },
  {
    name: "add_person_note",
    title: "Add a note to a person",
    description: "Add a note to a person's record. Notes are kept with who wrote them and when, and are never edited: to correct one, add another.",
    access: "manage",
    annotations: { ...CHANGE, idempotentHint: false },
    inputSchema: schema({ person_id: PERSON_ID, note: { type: "string", description: "1 to 4,000 characters." } }, ["person_id", "note"]),
    async run(args, { db, actor }) {
      return settle(await addNote(db, actor, args.person_id, args.note), (r) => ({ person_id: r.personId, note_id: r.noteId }));
    },
  },
  {
    name: "add_person_tag",
    title: "Tag a person",
    description: "Put a short label on a person, such as 'speaker' or 'sponsor lead'. Tags are lower case. Harmless if they already have it.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema({ person_id: PERSON_ID, tag: { type: "string", description: "1 to 40 letters, numbers or spaces." } }, ["person_id", "tag"]),
    async run(args, { db, actor }) {
      return settle(await changeTag(db, actor, args.person_id, args.tag, "add"), (r) => ({ person_id: r.personId, tag: r.tag, added: r.changed }));
    },
  },
  {
    name: "remove_person_tag",
    title: "Remove a tag from a person",
    description: "Take a tag off a person's record. Tags are matched in lower case, and it is harmless if they do not have it.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema({ person_id: PERSON_ID, tag: { type: "string", description: "The tag to remove, as it is shown on the person." } }, ["person_id", "tag"]),
    async run(args, { db, actor }) {
      return settle(await changeTag(db, actor, args.person_id, args.tag, "remove"), (r) => ({ person_id: r.personId, tag: r.tag, removed: r.changed }));
    },
  },
  {
    name: "add_person",
    title: "Add a person",
    description:
      "Add someone to the community by hand, with their name and email: a speaker, a sponsor contact, someone met at an event. They become a person and join the email list (reaching Resend within about five minutes). If the email already belongs to someone, that person comes back with created: false and nothing about them changes. An address that unsubscribed in the past stays unsubscribed.",
    access: "manage",
    annotations: CHANGE,
    inputSchema: schema({ name: { type: "string", description: "Their full name, 1 to 200 characters." }, email: { type: "string", description: "Their email address." } }, ["name", "email"]),
    async run(args, { db, actor }) {
      const done = await addPerson(db, actor, { name: args.name, email: args.email });
      if (!done.ok) return bad(done.message);
      const record = await getPerson(db, done.personId);
      return good({ created: done.created, person: record ? person(record.person) : { person_id: done.personId }, ...(done.created ? {} : { note: "That email already belonged to this person. Nothing was changed." }) });
    },
  },
  {
    name: "unsubscribe_person",
    title: "Unsubscribe a person from email",
    description:
      "Take a person off the email list, for every address they have. It reaches Resend within about five minutes. THIS CANNOT BE UNDONE from here: nothing in this system can subscribe them again. Only do it when the person has asked not to be emailed, and pass confirm: true.",
    access: "manage",
    annotations: { ...CHANGE, destructiveHint: true },
    inputSchema: schema({ person_id: PERSON_ID, confirm: { type: "boolean", const: true, description: "Must be true: you have checked this is what the teammate wants." } }, ["person_id", "confirm"]),
    async run(args, { db, actor }) {
      if (args.confirm !== true) return bad("This cannot be undone. Pass confirm: true once the teammate has agreed.");
      return settle(await unsubscribePerson(db, actor, args.person_id), (r) => ({ person_id: r.personId, addresses_unsubscribed: r.addresses, already_unsubscribed: r.alreadyUnsubscribed }));
    },
  },
  {
    name: "merge_people",
    title: "Merge two people",
    description:
      "Make two records one, when they are the same human. The older record carries on and keeps everything from both: emails, RSVPs, check-ins, forms, notes, tags and history. The newer id keeps working and points at it. THIS CANNOT BE UNDONE. Look at both with get_person first, and pass confirm: true.",
    access: "manage",
    annotations: { ...CHANGE, destructiveHint: true, idempotentHint: false },
    inputSchema: schema({ person_id: PERSON_ID, other_person_id: { ...PERSON_ID, description: "The other record of the same human." }, confirm: { type: "boolean", const: true, description: "Must be true: you have checked both records are the same person." } }, ["person_id", "other_person_id", "confirm"]),
    async run(args, { db, actor }) {
      if (args.confirm !== true) return bad("This cannot be undone. Pass confirm: true once the teammate has agreed the two are the same person.");
      return settle(await mergeTwo(db, actor, args.person_id, args.other_person_id), (r) => ({ person_id: r.personId, merged_person_id: r.mergedId }));
    },
  },
  {
    name: "delete_person",
    title: "Delete a person",
    description:
      "Delete a person and everything held about them: RSVPs, check-ins, website forms, email addresses, notes and tags, and any record merged into theirs. The database is the record, so this is the way to delete someone: each of their addresses is then deleted in Resend within about five minutes, and their RSVPs on Partiful or Eventbrite are not read back in. Deleting a contact in Resend does not delete anyone (it is put back). To stop email without deleting, use unsubscribe_person. THIS CANNOT BE UNDONE. Look at the record with get_person first, and pass confirm: true.",
    access: "manage",
    annotations: { ...CHANGE, destructiveHint: true, idempotentHint: false },
    inputSchema: schema({ person_id: PERSON_ID, confirm: { type: "boolean", const: true, description: "Must be true: the teammate has asked for this person to be deleted." } }, ["person_id", "confirm"]),
    async run(args, { db, actor }) {
      if (args.confirm !== true) return bad("This cannot be undone. Pass confirm: true once the teammate has asked for this person to be deleted.");
      return settle(await deletePerson(db, actor, args.person_id), (r) => ({
        deleted_person_id: r.personId,
        email_addresses_deleted: r.addresses,
        rsvps_deleted: r.registrations,
        check_ins_deleted: r.checkIns,
        forms_deleted: r.submissions,
        resend: r.addresses ? "Each address is deleted in Resend at the next push, within about five minutes." : "They had no address on the email list.",
      }));
    },
  },
  {
    name: "list_tags",
    title: "List tags",
    description: "Every tag in use on people, with how many people have each. Pass one to search_people as `tag` to see who.",
    access: "read",
    annotations: READ,
    inputSchema: schema({}),
    async run(_args, { db }) {
      const { tags } = await peopleOptions(db);
      return good({ tags }, "tags");
    },
  },
  {
    name: "list_activity",
    title: "List what the team has changed",
    description:
      "The audit trail, newest first: every change made through the portal or an AI tool, with who made it, when, and what it was about (check-ins, notes, tags, merges, deletes, new events, email lists and every email sent). A deleted person's lines stay, without their details.",
    access: "manage",
    annotations: READ,
    inputSchema: schema({ limit: { type: "integer", minimum: 1, maximum: 100, description: "Entries per page. Default 30." }, cursor: { type: "string", description: "next_cursor from the previous page." } }),
    async run(args, { db }) {
      const found = await listAudit(db, { limit: int(args.limit, 1, 100, 30), cursor: str(args.cursor, 600) });
      const activity = found.entries.map((a) => ({ at: a.at, by: a.by, via: a.via, action: a.action, person_id: a.personId, person: a.personName, event_id: a.eventId, detail: a.detail }));
      return good({ activity, next_cursor: found.next }, "activity", () => ({ next_cursor: null, note: "Cut short to fit. Ask for fewer at a time to page through." }));
    },
  },
  {
    name: "run_sync",
    title: "Run a sync now",
    description: "Run one source of the scheduled sync now instead of waiting for its turn, and return what it did. Sources: partiful and eventbrite (events and guests), resend_pull and resend_push (the email list), people (links rows to people and refreshes the People list).",
    access: "manage",
    annotations: { ...CHANGE, idempotentHint: false, openWorldHint: true },
    inputSchema: schema({ source: { type: "string", enum: [...SOURCES] } }, ["source"]),
    async run(args, { env, db, actor }) {
      if (typeof args.source !== "string" || !(SOURCES as readonly string[]).includes(args.source)) return bad(`The source must be one of: ${SOURCES.join(", ")}.`);
      const run = await runSource(env, args.source as SourceName, { startedBy: "manual", force: true });
      if (!run) return bad("That source is already running. Try again in a minute.");
      await db.batch([audit(db, actor, { action: "sync.run", detail: { source: args.source, ok: run.ok } })]);
      return good({ source: run.source, ok: run.ok, counts: run.counts, error: run.error, more_work_waiting: run.more, started_at: run.startedAt, finished_at: run.finishedAt });
    },
  },
  {
    name: "list_connected_apps",
    title: "List connected apps",
    description:
      "The apps teammates have connected through the web sign-in (Claude, ChatGPT and others): which app, where it sends people back to, whose agent token it was allowed with, what it may do, and when it was last used. " +
      "Each connection has a connection_id, which disconnect_app takes. Tools that send a pasted agent token directly are not listed here: those are the agent tokens themselves.",
    access: "manage",
    annotations: READ,
    inputSchema: schema({
      token_id: { type: "string", description: "Only the connections made with this agent token: its id, the part of the token between the underscores." },
      include_ended: { type: "boolean", description: "True to list connections that are over as well, with why each one ended. Default false." },
    }),
    async run(args, { db }) {
      const apps = await listConnections(db, { tokenId: str(args.token_id, 40), includeEnded: args.include_ended === true });
      const connections = apps.map((c) => ({
        connection_id: c.grantId,
        app: c.app,
        sends_back_to: c.returnsTo,
        details_published_at: c.namedBy,
        teammate: c.teammate,
        token_id: c.tokenId,
        access: c.access,
        connected_at: c.connectedAt,
        last_used_at: c.lastUsedAt,
        ends_if_unused_by: c.endsAt,
        status: c.status,
        ended_because: c.ended,
      }));
      return good({ connections, note: "An app's name is what the app called itself. Where it sends people back to is the part this server checked." }, "connections");
    },
  },
  {
    name: "disconnect_app",
    title: "Disconnect an app",
    description:
      "End one app's connection at once: its access stops on its next request and it cannot renew it. The teammate's agent token and their other connections are untouched, and they can connect the app again by signing in. Harmless if it was already over. To end every connection a teammate has at once, switch off their agent token instead.",
    access: "manage",
    annotations: { ...CHANGE, destructiveHint: true },
    inputSchema: schema({ connection_id: { type: "string", format: "uuid", description: "From list_connected_apps." } }, ["connection_id"]),
    async run(args, { db, actor }) {
      const done = await endConnection(db, actor, args.connection_id);
      if (!done.found) return bad("No connection has that id. Use list_connected_apps to find it.");
      return good({ disconnected: true, already_disconnected: !done.ended, app: done.app, teammate: done.teammate });
    },
  },
];

// Everything the server offers. A name is used once: a clash would hide a tool.
const TOOLS: Tool[] = [...CORE_TOOLS, ...EMAIL_TOOLS, ...PARTIFUL_TOOLS, ...EVENTBRITE_TOOLS];

const describeTool = (tool: Tool) => ({ name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: { title: tool.title, ...tool.annotations } });
// A read token is shown only what it can use.
const toolsFor = (token: Token) => TOOLS.filter((tool) => tool.access === "read" || token.access === "manage");

// Cuts a result down to size: rows come off the end of the list named by `trim` until
// it fits, the result says it was cut, and `repage` (given how many rows were kept)
// supplies the paging fields that carry on from the last row kept.
export function fit(result: Json, trim?: string, repage?: (kept: number) => Json, max = MAX_RESULT): Json {
  if (JSON.stringify(result).length <= max) return result;
  const rows = trim && Array.isArray(result[trim]) ? [...(result[trim] as unknown[])] : null;
  if (rows && trim) {
    const shape = (kept: unknown[]): Json => ({ ...result, [trim]: kept, ...(repage ? repage(kept.length) : {}), truncated: true });
    while (rows.length > 0 && JSON.stringify(shape(rows)).length > max) rows.pop();
    if (rows.length > 0) return shape(rows);
  }
  return { truncated: true, error: "This result was too large to return. Ask for less at a time." };
}

async function callTool(params: Json, context: Context): Promise<{ error: { code: number; message: string } } | { result: Json }> {
  const name = params.name;
  const tool = typeof name === "string" ? TOOLS.find((t) => t.name === name) : undefined;
  if (!tool) return { error: { code: -32602, message: `Unknown tool: ${typeof name === "string" ? name.slice(0, 80) : "(none)"}` } };
  const args = params.arguments ?? {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: { code: -32602, message: "Tool arguments must be an object." } };

  const text = (payload: Json, isError: boolean) => ({ result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError } });
  if (tool.access === "manage" && context.token.access !== "manage") {
    return text({ error: context.token.grantId ? "This connection can read but not make changes. To allow changes, disconnect it and connect again with a manage token, choosing to let it make changes." : "This token can read but not make changes. Ask for a manage token to use this tool." }, true);
  }
  if ((await hit(context.db, `mcp-calls:${context.token.id}`, CALLS.windowMs)) > CALLS.max) return text({ error: "Too many calls in the last minute. Wait a minute, then carry on." }, true);

  let outcome: Outcome;
  try {
    outcome = await tool.run(args as Json, context);
  } catch (err) {
    // No details of anyone in the log or the reply, only that it failed.
    console.error(`[mcp] ${tool.name} failed:`, err instanceof Error ? err.message.slice(0, 200) : "unknown");
    outcome = bad("Something went wrong on the server. Nothing is known to have changed. Try again.");
  }
  return outcome.ok ? text(fit(outcome.result, outcome.trim, outcome.repage), false) : text({ error: outcome.message }, true);
}

// The protocol -----------------------------------------------------------------------

const META = { version: "io.modelcontextprotocol/protocolVersion", capabilities: "io.modelcontextprotocol/clientCapabilities", server: "io.modelcontextprotocol/serverInfo" };

// A header value that may be wrapped as `=?base64?...?=` (the spec's way to carry
// anything that is not plain ASCII).
function headerValue(raw: string | null): string | null {
  if (raw === null) return null;
  const wrapped = /^=\?base64\?(.*)\?=$/.exec(raw);
  if (!wrapped) return raw;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(wrapped[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

async function handle(request: Request, message: Json, context: Context): Promise<Response> {
  const { id, method } = message as { id?: unknown; method?: unknown };
  const params = message.params && typeof message.params === "object" && !Array.isArray(message.params) ? (message.params as Json) : {};
  const meta = params._meta && typeof params._meta === "object" ? (params._meta as Json) : {};
  const headerVersion = request.headers.get("MCP-Protocol-Version");
  const bodyVersion = meta[META.version];
  const unsupported = (requested: unknown) => rpcError(400, id, -32022, "Unsupported protocol version", { supported: SUPPORTED, requested: typeof requested === "string" ? requested.slice(0, 40) : null });

  // A request that says which version it is, in its body or as 2026-07-28 in its
  // header, is the current, handshake-free protocol. Anything else is the earlier one.
  const modern = method !== "initialize" && (bodyVersion !== undefined || headerVersion === MODERN);

  if (modern) {
    if (typeof bodyVersion !== "string") return rpcError(400, id, -32602, `Invalid params: _meta["${META.version}"] is required`);
    if (headerVersion !== bodyVersion) return rpcError(400, id, -32020, "Header mismatch: the MCP-Protocol-Version header is missing or does not match the request body");
    if (request.headers.get("Mcp-Method") !== method) return rpcError(400, id, -32020, "Header mismatch: the Mcp-Method header is missing or does not match the request body");
    if (bodyVersion !== MODERN) return unsupported(bodyVersion);
    const capabilities = meta[META.capabilities];
    if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return rpcError(400, id, -32602, `Invalid params: _meta["${META.capabilities}"] is required`);

    const answer = (result: Json) => http(200, { jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: { [META.server]: SERVER } } });
    if (method === "server/discover") return answer({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: "public" });
    // The list depends on the token's access, so it is not to be shared between callers.
    if (method === "tools/list") return answer({ tools: toolsFor(context.token).map(describeTool), ttlMs: 300_000, cacheScope: "private" });
    if (method === "tools/call") {
      if (headerValue(request.headers.get("Mcp-Name")) !== params.name) return rpcError(400, id, -32020, "Header mismatch: the Mcp-Name header is missing or does not match the tool name in the request body");
      const called = await callTool(params, context);
      return "error" in called ? rpcError(200, id, called.error.code, called.error.message) : answer(called.result);
    }
    return rpcError(404, id, -32601, `Method not found: ${String(method).slice(0, 80)}`);
  }

  // The earlier protocol. A version header is optional there, but one we do not speak
  // is refused, with the list of those we do.
  if (headerVersion !== null && !SUPPORTED.includes(headerVersion)) return unsupported(headerVersion);
  const answer = (result: Json) => http(200, { jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    // The version asked for if we speak it, otherwise the newest of this generation.
    const asked = params.protocolVersion;
    const protocolVersion = typeof asked === "string" && LEGACY.includes(asked) ? asked : LEGACY[0];
    return answer({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS });
  }
  if (method === "ping") return answer({});
  if (method === "tools/list") return answer({ tools: toolsFor(context.token).map(describeTool) });
  if (method === "tools/call") {
    const called = await callTool(params, context);
    return "error" in called ? rpcError(200, id, called.error.code, called.error.message) : answer(called.result);
  }
  return rpcError(200, id, -32601, `Method not found: ${String(method).slice(0, 80)}. This server offers tools only, and speaks MCP ${SUPPORTED.join(", ")}.`);
}

// Handles everything sent to /mcp.
export async function mcp(request: Request, env: Env, background?: Background): Promise<Response> {
  // A browser page may only call this server if its origin has been allowed by name
  // (MCP_ALLOWED_ORIGINS, comma separated). Tools that are not browsers send no Origin.
  const origin = request.headers.get("Origin");
  const allowed = (env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  if (origin !== null && !allowed.includes(origin)) return http(403, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Origin not allowed" } });
  const cors: Record<string, string> = origin ? { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": "WWW-Authenticate", Vary: "Origin" } : {};
  const withCors = (response: Response) => {
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  };

  if (request.method === "OPTIONS" && origin) {
    return withCors(http(204, null, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name", "Access-Control-Max-Age": "600" }));
  }
  // No stream to open and no session to end: every request stands alone.
  if (request.method !== "POST") return withCors(http(405, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Method not allowed. Send JSON-RPC in a POST." } }, { Allow: "POST" }));

  const token = await signIn(request, env, background);
  if (token instanceof Response) return withCors(token);

  const raw = await request.text();
  if (raw.length > MAX_BODY) return withCors(rpcError(413, null, -32600, "Request too large"));
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return withCors(rpcError(400, null, -32700, "Parse error"));
  }
  // One message per request. Batches were removed from the protocol in 2025-06-18.
  if (!message || typeof message !== "object" || Array.isArray(message) || (message as Json).jsonrpc !== "2.0") return withCors(rpcError(400, null, -32600, "Invalid request: send one JSON-RPC 2.0 message"));
  const { id, method } = message as { id?: unknown; method?: unknown };
  if (typeof method !== "string") {
    // A reply from the client to something we never asked: accepted and ignored.
    if ("result" in message || "error" in message) return withCors(http(202, null));
    return withCors(rpcError(400, id, -32600, "Invalid request: no method"));
  }
  // A notification (no id) is accepted and needs no answer.
  if (id === undefined) return withCors(http(202, null));
  if (id === null || (typeof id !== "string" && typeof id !== "number")) return withCors(rpcError(400, null, -32600, "Invalid request: the id must be a string or a number"));

  const context: Context = { env, db: env.DB, token, actor: { kind: "token", id: token.id, label: token.label, via: "mcp" } };
  return withCors(await handle(request, message as Json, context));
}
