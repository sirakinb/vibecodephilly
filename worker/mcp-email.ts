// The email tools: what a teammate would otherwise sign in to Resend for. Lists,
// broadcasts (an email to a whole list) and single emails.
//
// Three rules:
//   Nothing is sent by accident. Every tool that sends needs `confirm: true`, and a
//   broadcast also needs the number of people it will reach, so the caller has looked.
//   An unsubscribe always wins. A broadcast leaves unsubscribed people out (Resend does
//   that), no tool here puts one on a list, and a single email to one is refused.
//   Who is on the email list is the database's business. These tools group the people
//   already on it; a new address arrives through add_person, a form or an RSVP, and
//   leaves through unsubscribe_person or delete_person.
//
// Written for Cloudflare's free plan: a call makes a bounded number of requests to
// Resend, and a long job (adding many people to a list) is done a piece at a time.
import { cleanEmail } from "../src/lib/door/rules";
import { parseEventStart } from "../src/lib/door/window";
import { audit, livePerson } from "./crm";
import { clock } from "./http";
import { CONFIRM, EVENT_ID, OUTSIDE_CHANGE, OUTSIDE_READ, PERSON_ID, bad, clip, good, int, outside, schema, str, type Context, type Json, type Tool } from "./mcp-kit";
import { DEFAULT_FROM, DEFAULT_REPLY_TO, GENERAL_LIST, PACE_MS, RESEND_ID, ResendRefusal, SENDER_DOMAIN, resend, resendAll, resendDate } from "./resend";

const LIST_ID = { type: "string", format: "uuid", description: "The list's id, from list_email_lists." };
const BROADCAST_ID = { type: "string", format: "uuid", description: "The broadcast's id, from list_broadcasts or create_broadcast." };
const FROM = { type: "string", description: `Who it is from. Must be an address at ${SENDER_DOMAIN}, with or without a name. Default: ${DEFAULT_FROM}.` };
const REPLY_TO = { type: "string", description: `Where replies go. Default: ${DEFAULT_REPLY_TO}.` };
const SCHEDULED = { type: "string", description: "Send later instead of now: a date and time in Philadelphia such as 2027-01-15T09:00, or a full ISO 8601 time with Z or an offset." };
const HTML = { type: "string", description: "The email as HTML, up to 200,000 characters. Tables and inline styles hold up best in mail apps." };

// People added to a list per call, and the most a caller may name at once.
const ADD_PER_CALL = 20;
const MAX_NAMED = 100;
const MAX_HTML = 200_000;
// How much of a broadcast's HTML one answer holds.
const HTML_CHUNK = 16_000;

const id = (v: unknown) => (typeof v === "string" && RESEND_ID.test(v.trim()) ? v.trim().toLowerCase() : null);
const NO_LIST = "A list id is a UUID. Use list_email_lists to find it.";
const NO_BROADCAST = "A broadcast id is a UUID. Use list_broadcasts to find it.";

const SENDER = new RegExp(`^(?:[^<>@"]{1,80} <[a-z0-9._+-]{1,64}@${SENDER_DOMAIN.replace(/\./g, "\\.")}>|[a-z0-9._+-]{1,64}@${SENDER_DOMAIN.replace(/\./g, "\\.")})$`, "i");

// What the caller gave for `from` and `reply_to`: the value, nothing (use the default),
// or a sentence saying what is wrong with it.
function addresses(args: Json): { from?: string; replyTo?: string } | string {
  const out: { from?: string; replyTo?: string } = {};
  if (args.from !== undefined) {
    const from = str(args.from, 200);
    if (!from || !SENDER.test(from)) return `The sender must be an address at ${SENDER_DOMAIN}, such as ${DEFAULT_FROM}.`;
    out.from = from;
  }
  if (args.reply_to !== undefined) {
    const reply = cleanEmail(args.reply_to);
    if (!reply) return "reply_to does not look like an email address.";
    out.replyTo = reply.email;
  }
  return out;
}

// When to send, as Resend takes it. Null when no time was given.
function schedule(v: unknown): { at: string | null } | string {
  if (v === undefined || v === null || v === "") return { at: null };
  const at = parseEventStart(v);
  if (!at) return "scheduled_at could not be read. Use a Philadelphia date and time such as 2027-01-15T09:00, or a full ISO time.";
  if (Date.parse(at) < clock.now() + 60_000) return "scheduled_at must be at least a minute from now.";
  if (Date.parse(at) > clock.now() + 30 * 24 * 60 * 60_000) return "scheduled_at can be at most 30 days from now.";
  return { at };
}

function content(args: Json, required: boolean): { subject?: string; html?: string; text?: string } | string {
  const out: { subject?: string; html?: string; text?: string } = {};
  if (args.subject !== undefined || required) {
    const subject = str(args.subject, 200);
    if (!subject) return "The subject must be 1 to 200 characters.";
    out.subject = subject;
  }
  for (const key of ["html", "text"] as const) {
    if (args[key] === undefined) continue;
    const value = args[key];
    if (typeof value !== "string" || !value.trim() || value.length > MAX_HTML) return `${key} must be 1 to ${MAX_HTML.toLocaleString("en-US")} characters.`;
    out[key] = value;
  }
  if (required && !out.html && !out.text) return "Give the email as html, text, or both.";
  return out;
}

// Things worth saying about an email's HTML before it goes to a list.
function warnings(html: string | undefined): string[] {
  if (!html) return [];
  const found: string[] = [];
  if (!html.includes("RESEND_UNSUBSCRIBE_URL")) found.push("The HTML has no unsubscribe link. Add one that points at {{{RESEND_UNSUBSCRIBE_URL}}} so people can leave the list.");
  if (/\{\{\{\s*FIRST_NAME/.test(html)) found.push("Use {{{contact.first_name|there}}} for the first name: the older {{{FIRST_NAME}}} form is not filled in for a broadcast.");
  return found;
}

// A broadcast's HTML as one person would see it, for a test: each placeholder is
// replaced by its fallback, and the unsubscribe link goes nowhere real.
export function sample(html: string): string {
  return html
    .replace(/\{\{\{\s*RESEND_UNSUBSCRIBE_URL\s*\}\}\}/g, `https://${SENDER_DOMAIN}`)
    .replace(/\{\{\{\s*(?:contact\.)?[A-Za-z_]+\s*(?:\|([^}]*))?\}\}\}/g, (_all, fallback: string | undefined) => (fallback ?? "").trim());
}

type Member = { id?: unknown; email?: unknown; first_name?: unknown; last_name?: unknown; unsubscribed?: unknown; created_at?: unknown };
type List = { id?: unknown; name?: unknown; created_at?: unknown };
type Broadcast = { id?: unknown; name?: unknown; status?: unknown; segment_id?: unknown; audience_id?: unknown; from?: unknown; subject?: unknown; reply_to?: unknown; preview_text?: unknown; html?: unknown; text?: unknown; created_at?: unknown; scheduled_at?: unknown; sent_at?: unknown };
type Sent = { id?: unknown; to?: unknown; from?: unknown; subject?: unknown; created_at?: unknown; last_event?: unknown; scheduled_at?: unknown };

const text = (v: unknown) => (typeof v === "string" ? v : null);
const listOf = (b: Broadcast) => text(b.segment_id) ?? text(b.audience_id);
const describeList = (l: List): Json => ({ list_id: text(l.id), name: text(l.name), created_at: resendDate(l.created_at), everyone: l.id === GENERAL_LIST });
const describeBroadcast = (b: Broadcast): Json => ({ broadcast_id: text(b.id), name: text(b.name), status: text(b.status), list_id: listOf(b), created_at: resendDate(b.created_at), scheduled_for: resendDate(b.scheduled_at), sent_at: resendDate(b.sent_at) });
const describeSent = (e: Sent): Json => ({ email_id: text(e.id), to: Array.isArray(e.to) ? e.to : [], subject: clip(text(e.subject), 200), status: text(e.last_event), created_at: resendDate(e.created_at), scheduled_for: resendDate(e.scheduled_at) });

const members = (env: Context["env"], listId: string) => resendAll<Member>(env, "list members", `/segments/${listId}/contacts`);
const subscribed = (all: Member[]) => all.filter((m) => m.unsubscribed !== true).length;

// A 404 from Resend, as a sentence about the thing that was asked for.
async function found<T>(what: string, run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ResendRefusal && err.status === 404) return what;
    throw err;
  }
}

// Who to put on a list --------------------------------------------------------------

const WHO = ["rsvped", "going", "waitlist", "attended", "rsvped_or_attended", "no_show"] as const;
type Who = (typeof WHO)[number];
const STATUSES: Record<Who, string[]> = { rsvped: ["going", "maybe"], going: ["going"], waitlist: ["waitlist"], attended: [], rsvped_or_attended: ["going", "maybe"], no_show: ["going", "maybe"] };

type Candidate = { person_id: string | null; email: string | null };
type Contact = { email_normalized: string; person_id: string | null; unsubscribed: number; resend_contact_id: string | null };

// The people a caller named, as (person, address) pairs: by event, by tag, by id or by
// address. A sentence when what they gave cannot be read.
async function candidates(args: Json, db: Context["db"]): Promise<{ picked: Candidate[]; via: string } | string> {
  const given = [args.event_id, args.tag, args.person_ids, args.emails].filter((v) => v !== undefined).length;
  if (given !== 1) return "Say who to add in exactly one way: event_id (with who), tag, person_ids or emails.";

  if (args.event_id !== undefined) {
    const eventId = str(args.event_id, 200);
    const who = (str(args.who) ?? "rsvped") as Who;
    if (!WHO.includes(who)) return `who must be one of: ${WHO.join(", ")}.`;
    const event = eventId ? await db.prepare("SELECT id FROM events WHERE id = ?").bind(eventId).first<{ id: string }>() : null;
    if (!event) return "No event has that id. Use list_events to find it.";
    const [rsvps, arrivals] = await db.batch<Candidate>([
      db.prepare("SELECT person_id, email_normalized AS email FROM registrations WHERE event_id = ?1 AND status IN (SELECT value FROM json_each(?2))").bind(event.id, JSON.stringify(STATUSES[who])),
      db.prepare("SELECT person_id, email_normalized AS email FROM check_ins WHERE event_id = ?1").bind(event.id),
    ]);
    if (who === "attended") return { picked: arrivals.results, via: `event:${who}` };
    if (who === "rsvped_or_attended") return { picked: [...rsvps.results, ...arrivals.results], via: `event:${who}` };
    if (who !== "no_show") return { picked: rsvps.results, via: `event:${who}` };
    const came = new Set(arrivals.results.flatMap((a) => [a.person_id, a.email]).filter(Boolean));
    return { picked: rsvps.results.filter((r) => !came.has(r.person_id) && !came.has(r.email)), via: `event:${who}` };
  }

  if (args.tag !== undefined) {
    const tag = str(args.tag, 40)?.toLowerCase();
    if (!tag) return "The tag must be 1 to 40 characters.";
    const { results } = await db.prepare("SELECT person_id, NULL AS email FROM person_tags WHERE tag = ? LIMIT 2000").bind(tag).all<Candidate>();
    return { picked: results, via: "tag" };
  }

  const named = args.person_ids ?? args.emails;
  if (!Array.isArray(named) || named.length === 0 || named.length > MAX_NAMED) return `Give 1 to ${MAX_NAMED} person_ids or emails at a time.`;
  if (args.person_ids !== undefined) {
    const picked: Candidate[] = [];
    for (const given of named) {
      const person = await livePerson(db, given);
      if (!person) return "One of the person_ids is not a person. Use search_people to find them.";
      picked.push({ person_id: person.id, email: null });
    }
    return { picked, via: "people" };
  }
  const picked: Candidate[] = [];
  for (const given of named) {
    const email = cleanEmail(given);
    if (!email) return "One of the emails does not look like an email address.";
    picked.push({ person_id: null, email: email.normalized });
  }
  return { picked, via: "emails" };
}

type Audience = { ready: Contact[]; unsubscribed: number; notInResend: number; noAddress: number };

// One address for each person picked: the one they used, or their first that is still
// subscribed. Someone who unsubscribed the address they used is left out altogether.
async function audience(db: Context["db"], picked: Candidate[]): Promise<Audience> {
  const people = [...new Set(picked.map((c) => c.person_id).filter((v): v is string => Boolean(v)))];
  const emails = [...new Set(picked.map((c) => c.email).filter((v): v is string => Boolean(v)))];
  const columns = "email_normalized, person_id, unsubscribed, resend_contact_id";
  const { results } = await db
    .prepare(`SELECT ${columns} FROM email_contacts WHERE person_id IN (SELECT value FROM json_each(?1)) UNION SELECT ${columns} FROM email_contacts WHERE email_normalized IN (SELECT value FROM json_each(?2))`)
    .bind(JSON.stringify(people), JSON.stringify(emails))
    .all<Contact>();
  const byEmail = new Map(results.map((c) => [c.email_normalized, c]));
  const byPerson = new Map<string, Contact[]>();
  for (const c of [...results].sort((a, b) => a.email_normalized.localeCompare(b.email_normalized))) if (c.person_id) byPerson.set(c.person_id, [...(byPerson.get(c.person_id) ?? []), c]);

  const chosen = new Map<string, Contact>();
  let noAddress = 0;
  const seen = new Set<string>();
  for (const c of picked) {
    const key = c.person_id ?? `email:${c.email}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const own = (c.person_id ? byPerson.get(c.person_id) : undefined) ?? [];
    const contact = (c.email ? byEmail.get(c.email) : undefined) ?? own.find((o) => !o.unsubscribed) ?? own[0];
    if (contact) chosen.set(contact.email_normalized, contact);
    else noAddress++;
  }
  const all = [...chosen.values()];
  return {
    ready: all.filter((c) => !c.unsubscribed && c.resend_contact_id).sort((a, b) => (a.email_normalized < b.email_normalized ? -1 : 1)),
    unsubscribed: all.filter((c) => c.unsubscribed).length,
    notInResend: all.filter((c) => !c.unsubscribed && !c.resend_contact_id).length,
    noAddress,
  };
}

// Where a long job got to: the last address handled, in a form that is safe in JSON.
const encode = (email: string) => btoa(encodeURIComponent(email));
function decode(cursor: unknown): string | null {
  if (typeof cursor !== "string" || !cursor || cursor.length > 1200) return null;
  try {
    return decodeURIComponent(atob(cursor));
  } catch {
    return null;
  }
}

// The tools ------------------------------------------------------------------------

export const EMAIL_TOOLS: Tool[] = [
  {
    name: "get_email_setup",
    title: "Email setup",
    description:
      "How email is set up: the address emails go out from, where replies go, the sending domains and whether each is verified, and the id of 'General', the list that holds everyone. Also how to write a broadcast's HTML so each person's name and the unsubscribe link are filled in. Read this before writing an email.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({}),
    run: (_args, { env }) =>
      outside(async () => {
        const domains = await resend<{ data?: { name?: unknown; status?: unknown; capabilities?: { sending?: unknown } }[] }>(env, "domains", "/domains");
        return good({
          sends_from: DEFAULT_FROM,
          replies_go_to: DEFAULT_REPLY_TO,
          general_list_id: GENERAL_LIST,
          domains: (domains.data ?? []).map((d) => ({ domain: text(d.name), status: text(d.status), sending: text(d.capabilities?.sending) })),
          writing_a_broadcast: {
            first_name: "{{{contact.first_name|there}}} becomes the person's first name, or the word after the bar when none is known.",
            unsubscribe_link: "Every broadcast needs a link to {{{RESEND_UNSUBSCRIBE_URL}}}.",
            layout: "Use tables and inline styles, about 600 pixels wide. Images must be at public https addresses.",
          },
          how_sending_works: "create_broadcast makes a draft. send_test_email sends it to a few addresses. send_broadcast sends it to the list, once the teammate has agreed to the number of people.",
        });
      }),
  },
  {
    name: "list_email_lists",
    title: "List email lists",
    description: "The email lists in Resend (Resend calls them segments). 'General' holds everyone on the email list; the others are groups made for one purpose, such as one event's guests. Use get_email_list for who is on one.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({}),
    run: (_args, { env }) =>
      outside(async () => {
        const { items } = await resendAll<List>(env, "lists", "/segments", 3);
        return good({ lists: items.map(describeList) }, "lists");
      }),
  },
  {
    name: "get_email_list",
    title: "Get an email list",
    description: "One email list: how many people are on it, how many of them are still subscribed (the number a broadcast would reach), and its members a page at a time with each one's person_id where known.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ list_id: LIST_ID, limit: { type: "integer", minimum: 1, maximum: 100, description: "Members per page. Default 50." }, offset: { type: "integer", minimum: 0, description: "next_offset from the previous page." } }, ["list_id"]),
    run: (args, { env, db }) =>
      outside(async () => {
        const listId = id(args.list_id);
        if (!listId) return bad(NO_LIST);
        const list = await found("No list has that id. Use list_email_lists to find it.", () => resend<List>(env, "list", `/segments/${listId}`));
        if (typeof list === "string") return bad(list);
        const { items, complete } = await members(env, listId);
        const limit = int(args.limit, 1, 100, 50);
        const offset = int(args.offset, 0, 1_000_000, 0);
        const page = items.slice(offset, offset + limit);
        const emails = page.map((m) => text(m.email)?.toLowerCase()).filter((v): v is string => Boolean(v));
        const { results } = emails.length
          ? await db.prepare("SELECT email_normalized, person_id FROM email_contacts WHERE email_normalized IN (SELECT value FROM json_each(?))").bind(JSON.stringify(emails)).all<{ email_normalized: string; person_id: string | null }>()
          : { results: [] };
        const people = new Map(results.map((r) => [r.email_normalized, r.person_id]));
        return good(
          {
            list: describeList(list),
            members_total: items.length,
            subscribed: subscribed(items),
            unsubscribed: items.length - subscribed(items),
            counted_everyone: complete,
            members: page.map((m) => ({
              email: text(m.email),
              first_name: text(m.first_name),
              last_name: text(m.last_name),
              unsubscribed: m.unsubscribed === true,
              person_id: people.get(text(m.email)?.toLowerCase() ?? "") ?? null,
            })),
            next_offset: offset + limit < items.length ? offset + limit : null,
          },
          "members",
          (kept) => ({ next_offset: offset + kept }),
        );
      }),
  },
  {
    name: "create_email_list",
    title: "Create an email list",
    description: "Make a new, empty email list in Resend, for example for one event's guests. Then fill it with add_to_email_list. Nobody is emailed.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema({ name: { type: "string", description: "What the list is called, 1 to 80 characters. Say what it is for, such as 'AI Holiday Soirée RSVPs'." } }, ["name"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const name = str(args.name, 80);
        if (!name) return bad("A list needs a name of 1 to 80 characters.");
        const made = await resend<{ id?: unknown }>(env, "create list", "/segments", { method: "POST", body: { name } });
        if (typeof made.id !== "string") return bad("Resend did not say what list it made. Check list_email_lists before trying again.");
        await db.batch([audit(db, actor, { action: "email.list_create", detail: { listId: made.id, name } })]);
        return good({ created: true, list: { list_id: made.id, name }, next: "Fill it with add_to_email_list." });
      }),
  },
  {
    name: "add_to_email_list",
    title: "Add people to an email list",
    description:
      `Put people who are already on the email list onto one of its lists. Say who in exactly one way: event_id (with who), tag, person_ids or emails. Up to ${ADD_PER_CALL} people are added per call: while next_cursor comes back, call again with the same arguments and that cursor. ` +
      "People who unsubscribed are left out, and so is anyone with no address on record. Safe to repeat: someone already on the list stays on it once. Nobody is emailed.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema(
      {
        list_id: LIST_ID,
        event_id: { ...EVENT_ID, description: "Add the guests of this event. See who." },
        who: { type: "string", enum: [...WHO], description: "With event_id: 'rsvped' (said going or maybe, the default), 'going', 'waitlist', 'attended' (checked in), 'rsvped_or_attended', or 'no_show' (said going or maybe and did not check in)." },
        tag: { type: "string", description: "Add everyone with this tag." },
        person_ids: { type: "array", items: PERSON_ID, maxItems: MAX_NAMED, description: "Add these people." },
        emails: { type: "array", items: { type: "string" }, maxItems: MAX_NAMED, description: "Add these addresses, which must already be on the email list." },
        cursor: { type: "string", description: "next_cursor from the previous call, with the same arguments." },
      },
      ["list_id"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const listId = id(args.list_id);
        if (!listId) return bad(NO_LIST);
        const chosen = await candidates(args, db);
        if (typeof chosen === "string") return bad(chosen);
        const after = args.cursor === undefined ? null : decode(args.cursor);
        if (args.cursor !== undefined && after === null) return bad("That cursor could not be read. Start again without one: adding someone twice is harmless.");
        const list = await found("No list has that id. Use list_email_lists to find it.", () => resend<List>(env, "list", `/segments/${listId}`));
        if (typeof list === "string") return bad(list);

        const who = await audience(db, chosen.picked);
        const waiting = after === null ? who.ready : who.ready.filter((c) => c.email_normalized > after);
        const batch = waiting.slice(0, ADD_PER_CALL);
        let added = 0;
        let failed = 0;
        // How many of `waiting` have been dealt with, and the last of them.
        let done = 0;
        let last: string | null = null;
        let stopped: string | null = null;
        for (const [n, contact] of batch.entries()) {
          if (n) await clock.sleep(PACE_MS);
          try {
            await resend(env, "add to list", `/contacts/${contact.resend_contact_id}/segments/${listId}`, { method: "POST" });
            added++;
          } catch (err) {
            // Resend no longer has this contact: the next sync puts it back. Carry on.
            if (err instanceof ResendRefusal && err.status === 404) failed++;
            else if (err instanceof ResendRefusal) {
              stopped = err.message;
              break;
            } else throw err;
          }
          done++;
          last = contact.email_normalized;
        }
        if (added) await db.batch([audit(db, actor, { action: "email.list_add", detail: { listId, list: text(list.name), added, via: chosen.via } })]);
        const remaining = waiting.length - done;
        const carryOn = last !== null ? encode(last) : typeof args.cursor === "string" ? args.cursor : null;
        return good({
          list: describeList(list),
          people_matched: who.ready.length + who.unsubscribed + who.notInResend + who.noAddress,
          added_now: added,
          remaining,
          next_cursor: remaining > 0 ? carryOn : null,
          left_out: { unsubscribed: who.unsubscribed, no_email_on_record: who.noAddress, not_in_resend_yet: who.notInResend, could_not_be_added: failed },
          ...(who.notInResend ? { note: "Some addresses have not reached Resend yet. They go at the next push, within about five minutes (or run_sync resend_push). Call again after that to add them." } : {}),
          ...(stopped ? { stopped_early: stopped } : {}),
        });
      }),
  },
  {
    name: "remove_from_email_list",
    title: "Remove people from an email list",
    description: "Take people off one list. They stay on the email list as a whole and on any other list. To stop emailing someone altogether, use unsubscribe_person instead. Up to 25 at a time, by person_ids or emails.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true },
    inputSchema: schema(
      { list_id: LIST_ID, person_ids: { type: "array", items: PERSON_ID, maxItems: 25, description: "The people to take off it." }, emails: { type: "array", items: { type: "string" }, maxItems: 25, description: "Or the addresses to take off it." } },
      ["list_id"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const listId = id(args.list_id);
        if (!listId) return bad(NO_LIST);
        if (listId === GENERAL_LIST) return bad("General holds everyone on the email list, so nobody is taken off it by hand. To stop emailing someone use unsubscribe_person, and to remove them altogether use delete_person.");
        if ((args.person_ids === undefined) === (args.emails === undefined)) return bad("Give person_ids or emails, one or the other.");
        const named = args.person_ids ?? args.emails;
        if (!Array.isArray(named) || named.length === 0 || named.length > 25) return bad("Give 1 to 25 at a time.");
        const chosen = await candidates(args.person_ids !== undefined ? { person_ids: named } : { emails: named }, db);
        if (typeof chosen === "string") return bad(chosen);
        const people = [...new Set(chosen.picked.map((c) => c.person_id).filter((v): v is string => Boolean(v)))];
        const emails = [...new Set(chosen.picked.map((c) => c.email).filter((v): v is string => Boolean(v)))];
        const { results } = await db
          .prepare("SELECT email_normalized, resend_contact_id FROM email_contacts WHERE person_id IN (SELECT value FROM json_each(?1)) UNION SELECT email_normalized, resend_contact_id FROM email_contacts WHERE email_normalized IN (SELECT value FROM json_each(?2))")
          .bind(JSON.stringify(people), JSON.stringify(emails))
          .all<{ email_normalized: string; resend_contact_id: string | null }>();
        let removed = 0;
        let notOnList = 0;
        for (const [n, contact] of results.filter((c) => c.resend_contact_id).slice(0, 40).entries()) {
          if (n) await clock.sleep(PACE_MS);
          const gone = await found("missing", () => resend(env, "remove from list", `/contacts/${contact.resend_contact_id}/segments/${listId}`, { method: "DELETE" }));
          if (gone === "missing") notOnList++;
          else removed++;
        }
        if (removed) await db.batch([audit(db, actor, { action: "email.list_remove", detail: { listId, removed } })]);
        return good({ list_id: listId, removed, were_not_on_it: notOnList });
      }),
  },
  {
    name: "delete_email_list",
    title: "Delete an email list",
    description: "Delete one list from Resend. The people on it are untouched: they stay on the email list and on their other lists. A broadcast that was going to this list can no longer be sent. General cannot be deleted. THIS CANNOT BE UNDONE: pass confirm: true.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true },
    inputSchema: schema({ list_id: LIST_ID, confirm: CONFIRM("the teammate has asked for this list to be deleted.") }, ["list_id", "confirm"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const listId = id(args.list_id);
        if (!listId) return bad(NO_LIST);
        if (listId === GENERAL_LIST) return bad("General holds everyone on the email list and cannot be deleted.");
        if (args.confirm !== true) return bad("This cannot be undone. Pass confirm: true once the teammate has asked for this list to be deleted.");
        const list = await found("No list has that id. It may already be deleted.", () => resend<List>(env, "list", `/segments/${listId}`));
        if (typeof list === "string") return bad(list);
        await resend(env, "delete list", `/segments/${listId}`, { method: "DELETE" });
        await db.batch([audit(db, actor, { action: "email.list_delete", detail: { listId, name: text(list.name) } })]);
        return good({ deleted: true, list: describeList(list) });
      }),
  },
  {
    name: "list_broadcasts",
    title: "List broadcasts",
    description: "Broadcasts (emails to a whole list), newest first: drafts, scheduled ones and those already sent, with the list each is for. Use get_broadcast for one broadcast's subject and content.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ limit: { type: "integer", minimum: 1, maximum: 50, description: "Broadcasts per page. Default 20." }, cursor: { type: "string", description: "next_cursor from the previous page." } }),
    run: (args, { env }) =>
      outside(async () => {
        const limit = int(args.limit, 1, 50, 20);
        const after = args.cursor === undefined ? null : id(args.cursor);
        if (args.cursor !== undefined && !after) return bad("That cursor could not be read.");
        const reply = await resend<{ data?: Broadcast[]; has_more?: boolean }>(env, "broadcasts", `/broadcasts?limit=${limit}${after ? `&after=${after}` : ""}`);
        const rows = Array.isArray(reply.data) ? reply.data : [];
        const next = (kept: number) => ({ next_cursor: text(rows[kept - 1]?.id) });
        return good({ broadcasts: rows.map(describeBroadcast), ...(reply.has_more ? next(rows.length) : { next_cursor: null }) }, "broadcasts", next);
      }),
  },
  {
    name: "get_broadcast",
    title: "Get a broadcast",
    description: `One broadcast: its status, subject, sender, the list it is for and how many subscribed people that list holds right now (what send_broadcast takes as expected_recipients). Pass include_html: true to read the email itself, ${HTML_CHUNK.toLocaleString("en-US")} characters at a time.`,
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema(
      { broadcast_id: BROADCAST_ID, include_html: { type: "boolean", description: "True to return the HTML. Default false." }, html_offset: { type: "integer", minimum: 0, description: "next_html_offset from the previous call, to read on." } },
      ["broadcast_id"],
    ),
    run: (args, { env }) =>
      outside(async () => {
        const broadcastId = id(args.broadcast_id);
        if (!broadcastId) return bad(NO_BROADCAST);
        const b = await found("No broadcast has that id. Use list_broadcasts to find it.", () => resend<Broadcast>(env, "broadcast", `/broadcasts/${broadcastId}`));
        if (typeof b === "string") return bad(b);
        const listId = listOf(b);
        const list = listId && RESEND_ID.test(listId) ? await found("gone", () => resend<List>(env, "list", `/segments/${listId}`)) : "gone";
        const counted = typeof list === "string" ? null : await members(env, listId as string);
        const html = text(b.html) ?? "";
        const offset = int(args.html_offset, 0, html.length, 0);
        return good({
          broadcast: { ...describeBroadcast(b), subject: text(b.subject), from: text(b.from), reply_to: b.reply_to ?? null, html_length: html.length, has_plain_text: Boolean(text(b.text)) },
          list: typeof list === "string" ? null : describeList(list),
          recipients: counted ? subscribed(counted.items) : null,
          ...(counted && !counted.complete ? { recipients_note: "The list is too large to count here, so this number is too low." } : {}),
          ...(typeof list === "string" ? { list_note: "The list this broadcast was for no longer exists. Point it at another with update_broadcast." } : {}),
          warnings: warnings(html),
          ...(args.include_html === true ? { html: html.slice(offset, offset + HTML_CHUNK), next_html_offset: offset + HTML_CHUNK < html.length ? offset + HTML_CHUNK : null } : {}),
        });
      }),
  },
  {
    name: "create_broadcast",
    title: "Create a broadcast draft",
    description:
      "Write an email to a whole list and save it as a draft in Resend. NOTHING IS SENT. Read get_email_setup first for how to write the HTML. Afterwards: send_test_email to see it in a real inbox, then send_broadcast once the teammate has approved it.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      {
        name: { type: "string", description: "A name for the team, never shown to recipients. 1 to 120 characters." },
        list_id: { ...LIST_ID, description: "The list it will go to, from list_email_lists." },
        subject: { type: "string", description: "The subject line, 1 to 200 characters." },
        html: HTML,
        text: { type: "string", description: "A plain-text version. Optional: Resend makes one from the HTML." },
        from: FROM,
        reply_to: REPLY_TO,
      },
      ["name", "list_id", "subject", "html"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const name = str(args.name, 120);
        const listId = id(args.list_id);
        if (!name) return bad("A broadcast needs a name of 1 to 120 characters.");
        if (!listId) return bad(NO_LIST);
        const body = content(args, true);
        if (typeof body === "string") return bad(body);
        if (!body.html) return bad("A broadcast needs html.");
        const who = addresses(args);
        if (typeof who === "string") return bad(who);
        const list = await found("No list has that id. Use list_email_lists to find it.", () => resend<List>(env, "list", `/segments/${listId}`));
        if (typeof list === "string") return bad(list);
        const made = await resend<{ id?: unknown }>(env, "create broadcast", "/broadcasts", {
          method: "POST",
          body: { name, segment_id: listId, from: who.from ?? DEFAULT_FROM, reply_to: who.replyTo ?? DEFAULT_REPLY_TO, subject: body.subject, html: body.html, ...(body.text ? { text: body.text } : {}) },
        });
        if (typeof made.id !== "string") return bad("Resend did not say what broadcast it made. Check list_broadcasts before trying again.");
        await db.batch([audit(db, actor, { action: "email.broadcast_create", detail: { broadcastId: made.id, name, listId, list: text(list.name) } })]);
        return good({ created: true, sent: false, broadcast: { broadcast_id: made.id, name, status: "draft", subject: body.subject }, list: describeList(list), warnings: warnings(body.html), next: "send_test_email to check it in an inbox, then send_broadcast." });
      }),
  },
  {
    name: "update_broadcast",
    title: "Change a broadcast draft",
    description: "Change a broadcast that has not been sent: its name, list, subject, content, sender or reply address. Only the fields given are changed, and html replaces the whole email. Nothing is sent.",
    access: "manage",
    annotations: OUTSIDE_CHANGE,
    inputSchema: schema(
      {
        broadcast_id: BROADCAST_ID,
        name: { type: "string", description: "A new name for the team, 1 to 120 characters." },
        list_id: { ...LIST_ID, description: "A different list for it to go to." },
        subject: { type: "string", description: "A new subject line, 1 to 200 characters." },
        html: HTML,
        text: { type: "string", description: "A new plain-text version." },
        from: FROM,
        reply_to: REPLY_TO,
      },
      ["broadcast_id"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const broadcastId = id(args.broadcast_id);
        if (!broadcastId) return bad(NO_BROADCAST);
        const body = content(args, false);
        if (typeof body === "string") return bad(body);
        const who = addresses(args);
        if (typeof who === "string") return bad(who);
        const name = args.name === undefined ? undefined : str(args.name, 120);
        if (args.name !== undefined && !name) return bad("The name must be 1 to 120 characters.");
        const listId = args.list_id === undefined ? undefined : id(args.list_id);
        if (args.list_id !== undefined && !listId) return bad(NO_LIST);
        const changes: Json = { ...(name ? { name } : {}), ...(listId ? { segment_id: listId } : {}), ...(who.from ? { from: who.from } : {}), ...(who.replyTo ? { reply_to: who.replyTo } : {}), ...body };
        if (Object.keys(changes).length === 0) return bad("Give at least one thing to change.");

        const before = await found("No broadcast has that id. Use list_broadcasts to find it.", () => resend<Broadcast>(env, "broadcast", `/broadcasts/${broadcastId}`));
        if (typeof before === "string") return bad(before);
        if (before.status !== "draft" && before.status !== "scheduled") return bad(`This broadcast is ${text(before.status) ?? "not a draft"}, so it can no longer be changed.`);
        if (listId) {
          const list = await found("No list has that id. Use list_email_lists to find it.", () => resend<List>(env, "list", `/segments/${listId}`));
          if (typeof list === "string") return bad(list);
        }
        await resend(env, "update broadcast", `/broadcasts/${broadcastId}`, { method: "PATCH", body: changes });
        await db.batch([audit(db, actor, { action: "email.broadcast_update", detail: { broadcastId, changed: Object.keys(changes) } })]);
        return good({ updated: true, broadcast_id: broadcastId, changed: Object.keys(changes).map((k) => (k === "segment_id" ? "list_id" : k)), warnings: warnings(body.html) });
      }),
  },
  {
    name: "send_test_email",
    title: "Send a test of a broadcast",
    description: "Send a broadcast's email to up to 3 addresses, so the teammate can see it in a real inbox before it goes to the list. The subject starts with [Test], each name placeholder shows its fallback, and the unsubscribe link goes to the website. The broadcast stays a draft. Pass confirm: true.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, idempotentHint: false },
    inputSchema: schema(
      { broadcast_id: BROADCAST_ID, to: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3, description: "Who gets the test: 1 to 3 addresses, normally the teammate's own." }, confirm: CONFIRM("the teammate wants a test sent to these addresses.") },
      ["broadcast_id", "to", "confirm"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const broadcastId = id(args.broadcast_id);
        if (!broadcastId) return bad(NO_BROADCAST);
        if (!Array.isArray(args.to) || args.to.length < 1 || args.to.length > 3) return bad("Give 1 to 3 addresses for the test.");
        const to = args.to.map((given) => cleanEmail(given)?.email);
        if (to.some((address) => !address)) return bad("One of the addresses does not look like an email address.");
        if (args.confirm !== true) return bad("Pass confirm: true once the teammate has asked for a test to these addresses.");
        const b = await found("No broadcast has that id. Use list_broadcasts to find it.", () => resend<Broadcast>(env, "broadcast", `/broadcasts/${broadcastId}`));
        if (typeof b === "string") return bad(b);
        const html = text(b.html);
        if (!html || !text(b.subject)) return bad("This broadcast has no subject or no HTML yet. Add them with update_broadcast.");
        const sent = await resend<{ id?: unknown }>(env, "send test", "/emails", {
          method: "POST",
          body: { from: text(b.from) ?? DEFAULT_FROM, to, subject: `[Test] ${text(b.subject)}`.slice(0, 250), html: sample(html), reply_to: DEFAULT_REPLY_TO },
        });
        await db.batch([audit(db, actor, { action: "email.test_send", detail: { broadcastId, name: text(b.name), recipients: to.length } })]);
        return good({ test_sent: true, to, email_id: text(sent.id), broadcast_id: broadcastId, broadcast_status: text(b.status), next: "Ask the teammate to check their inbox. Then send_broadcast, or update_broadcast to fix something." });
      }),
  },
  {
    name: "send_broadcast",
    title: "Send a broadcast to its list",
    description:
      "SEND a draft broadcast to everyone subscribed on its list, now or at scheduled_at. THIS EMAILS REAL PEOPLE AND CANNOT BE UNDONE once it has gone. Before calling: read get_broadcast, tell the teammate the subject, the list's name and how many people it reaches, and get a clear yes. Then pass that number as expected_recipients and confirm: true. " +
      "It is refused if the number is not what the list holds right now. A scheduled broadcast can still be stopped with delete_broadcast.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true, idempotentHint: false },
    inputSchema: schema(
      {
        broadcast_id: BROADCAST_ID,
        expected_recipients: { type: "integer", minimum: 1, description: "How many people this will reach: `recipients` from get_broadcast, as told to the teammate." },
        scheduled_at: SCHEDULED,
        confirm: CONFIRM("the teammate has seen the subject, the list and the number of people, and said to send."),
      },
      ["broadcast_id", "expected_recipients", "confirm"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const broadcastId = id(args.broadcast_id);
        if (!broadcastId) return bad(NO_BROADCAST);
        if (args.confirm !== true) return bad("This emails real people. Pass confirm: true once the teammate has seen the subject, the list and the number of people, and said to send.");
        if (typeof args.expected_recipients !== "number" || !Number.isInteger(args.expected_recipients)) return bad("Pass expected_recipients: the number of people from get_broadcast, as told to the teammate.");
        const timing = schedule(args.scheduled_at);
        if (typeof timing === "string") return bad(timing);

        const b = await found("No broadcast has that id. Use list_broadcasts to find it.", () => resend<Broadcast>(env, "broadcast", `/broadcasts/${broadcastId}`));
        if (typeof b === "string") return bad(b);
        if (b.status !== "draft") return bad(`This broadcast is ${text(b.status) ?? "not a draft"}, so it is not sent again. To send the same email again, make a new one with create_broadcast.`);
        if (!text(b.subject) || !(text(b.html) || text(b.text))) return bad("This broadcast has no subject or no content yet. Add them with update_broadcast.");
        const listId = listOf(b);
        const list = listId && RESEND_ID.test(listId) ? await found("gone", () => resend<List>(env, "list", `/segments/${listId}`)) : "gone";
        if (typeof list === "string" || !listId) return bad("The list this broadcast was for no longer exists. Point it at another with update_broadcast.");
        const counted = await members(env, listId);
        if (!counted.complete) return bad("This list is too large to count from here, so it is not sent from here. Send it from Resend.");
        const recipients = subscribed(counted.items);
        if (recipients === 0) return bad("Nobody on this list is subscribed, so there is nobody to send to.");
        if (args.expected_recipients !== recipients) {
          return bad(`Not sent. The list "${text(list.name) ?? ""}" holds ${recipients} subscribed people right now, not ${args.expected_recipients}. Tell the teammate the real number, and call again with expected_recipients: ${recipients} if they still want it sent.`);
        }

        await resend(env, "send broadcast", `/broadcasts/${broadcastId}/send`, { method: "POST", body: timing.at ? { scheduled_at: timing.at } : {} });
        await db.batch([audit(db, actor, { action: timing.at ? "email.broadcast_schedule" : "email.broadcast_send", detail: { broadcastId, name: text(b.name), subject: clip(text(b.subject), 200), listId, list: text(list.name), recipients, scheduledFor: timing.at } })]);
        return good({
          sent: !timing.at,
          scheduled_for: timing.at,
          broadcast_id: broadcastId,
          subject: text(b.subject),
          list: describeList(list),
          recipients,
          ...(timing.at ? { note: "It goes at the scheduled time. delete_broadcast stops it before then." } : { note: "Resend is sending it now. get_broadcast shows its status." }),
        });
      }),
  },
  {
    name: "delete_broadcast",
    title: "Delete a broadcast",
    description: "Delete a broadcast that has not gone out: a draft, or a scheduled one (which stops it being sent). A broadcast that has been sent is kept as a record and cannot be deleted. THIS CANNOT BE UNDONE: pass confirm: true.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true },
    inputSchema: schema({ broadcast_id: BROADCAST_ID, confirm: CONFIRM("the teammate has asked for this broadcast to be deleted.") }, ["broadcast_id", "confirm"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const broadcastId = id(args.broadcast_id);
        if (!broadcastId) return bad(NO_BROADCAST);
        if (args.confirm !== true) return bad("This cannot be undone. Pass confirm: true once the teammate has asked for this broadcast to be deleted.");
        const b = await found("No broadcast has that id. It may already be deleted.", () => resend<Broadcast>(env, "broadcast", `/broadcasts/${broadcastId}`));
        if (typeof b === "string") return bad(b);
        if (b.status !== "draft" && b.status !== "scheduled") return bad(`This broadcast is ${text(b.status) ?? "not a draft"}. Only a draft or a scheduled broadcast can be deleted.`);
        await resend(env, "delete broadcast", `/broadcasts/${broadcastId}`, { method: "DELETE" });
        await db.batch([audit(db, actor, { action: "email.broadcast_delete", detail: { broadcastId, name: text(b.name), was: text(b.status) } })]);
        return good({ deleted: true, broadcast_id: broadcastId, was: text(b.status), ...(b.status === "scheduled" ? { note: "It was scheduled, and will not be sent." } : {}) });
      }),
  },
  {
    name: "send_email",
    title: "Send one email",
    description:
      "SEND one email to up to 10 named people, now or at scheduled_at: a reply, a confirmation, a note to a speaker. Not for a whole list: use a broadcast for that, which handles unsubscribes. Name them with `to` or with person_id. An address that has unsubscribed is refused. THIS EMAILS REAL PEOPLE: show the teammate the recipients, subject and text first, then pass confirm: true.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true, idempotentHint: false },
    inputSchema: schema(
      {
        to: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "1 to 10 addresses. Each person sees the others." },
        person_id: { ...PERSON_ID, description: "Instead of `to`: send to this person's address." },
        subject: { type: "string", description: "1 to 200 characters." },
        html: { type: "string", description: "The email as HTML. Give html, text, or both." },
        text: { type: "string", description: "The email as plain text." },
        from: FROM,
        reply_to: REPLY_TO,
        scheduled_at: SCHEDULED,
        confirm: CONFIRM("the teammate has seen the recipients, subject and text, and said to send."),
      },
      ["subject", "confirm"],
    ),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        if ((args.to === undefined) === (args.person_id === undefined)) return bad("Say who it is for with `to` or with person_id, one or the other.");
        const body = content(args, true);
        if (typeof body === "string") return bad(body);
        const who = addresses(args);
        if (typeof who === "string") return bad(who);
        const timing = schedule(args.scheduled_at);
        if (typeof timing === "string") return bad(timing);

        let to: string[];
        let personId: string | null = null;
        if (args.person_id !== undefined) {
          const person = await livePerson(db, args.person_id);
          if (!person) return bad("No person has that id.");
          const address = await db.prepare("SELECT email FROM email_contacts WHERE person_id = ? ORDER BY unsubscribed, created_at, email_normalized LIMIT 1").bind(person.id).first<{ email: string }>();
          if (!address) return bad("This person has no email address on record.");
          to = [address.email];
          personId = person.id;
        } else {
          if (!Array.isArray(args.to) || args.to.length < 1 || args.to.length > 10) return bad("Give 1 to 10 addresses. For more people, use a broadcast.");
          const cleaned = args.to.map((given) => cleanEmail(given)?.email);
          if (cleaned.some((address) => !address)) return bad("One of the addresses does not look like an email address.");
          to = [...new Set(cleaned as string[])];
        }
        const { results } = await db
          .prepare("SELECT email FROM email_contacts WHERE unsubscribed = 1 AND email_normalized IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(to.map((address) => address.toLowerCase())))
          .all<{ email: string }>();
        if (results.length) return bad(`Not sent. ${results.map((r) => r.email).join(", ")} ${results.length === 1 ? "has" : "have"} unsubscribed from email, and an unsubscribe always wins.`);
        if (args.confirm !== true) return bad("This emails real people. Pass confirm: true once the teammate has seen the recipients, subject and text, and said to send.");

        const sent = await resend<{ id?: unknown }>(env, "send email", "/emails", {
          method: "POST",
          body: { from: who.from ?? DEFAULT_FROM, to, subject: body.subject, ...(body.html ? { html: body.html } : {}), ...(body.text ? { text: body.text } : {}), reply_to: who.replyTo ?? DEFAULT_REPLY_TO, ...(timing.at ? { scheduled_at: timing.at } : {}) },
        });
        await db.batch([audit(db, actor, { action: timing.at ? "email.schedule" : "email.send", personId, detail: { emailId: text(sent.id), subject: clip(body.subject, 200), recipients: to.length, scheduledFor: timing.at } })]);
        return good({ sent: !timing.at, scheduled_for: timing.at, email_id: text(sent.id), to, subject: body.subject, ...(timing.at ? { note: "cancel_scheduled_email stops it before then." } : {}) });
      }),
  },
  {
    name: "list_sent_emails",
    title: "List emails sent",
    description: "Every email Resend has sent, newest first, one row per recipient: single emails and each person's copy of a broadcast, with who it went to and what became of it (delivered, opened, bounced and so on). For a broadcast as a whole, see list_broadcasts.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ limit: { type: "integer", minimum: 1, maximum: 50, description: "Emails per page. Default 20." }, cursor: { type: "string", description: "next_cursor from the previous page." } }),
    run: (args, { env }) =>
      outside(async () => {
        const limit = int(args.limit, 1, 50, 20);
        const after = args.cursor === undefined ? null : id(args.cursor);
        if (args.cursor !== undefined && !after) return bad("That cursor could not be read.");
        const reply = await resend<{ data?: Sent[]; has_more?: boolean }>(env, "emails", `/emails?limit=${limit}${after ? `&after=${after}` : ""}`);
        const rows = Array.isArray(reply.data) ? reply.data : [];
        const next = (kept: number) => ({ next_cursor: text(rows[kept - 1]?.id) });
        return good({ emails: rows.map(describeSent), ...(reply.has_more ? next(rows.length) : { next_cursor: null }) }, "emails", next);
      }),
  },
  {
    name: "get_sent_email",
    title: "Get one sent email",
    description: "One email as it went to one person: who it went to, its subject, and its latest status: scheduled, sent, delivered, opened, clicked, bounced, complained, failed or canceled.",
    access: "read",
    annotations: OUTSIDE_READ,
    inputSchema: schema({ email_id: { type: "string", format: "uuid", description: "From send_email or list_sent_emails." } }, ["email_id"]),
    run: (args, { env }) =>
      outside(async () => {
        const emailId = id(args.email_id);
        if (!emailId) return bad("An email id is a UUID, from send_email or list_sent_emails.");
        const e = await found("No email has that id.", () => resend<Sent>(env, "email", `/emails/${emailId}`));
        if (typeof e === "string") return bad(e);
        return good({ email: { ...describeSent(e), from: text(e.from) } });
      }),
  },
  {
    name: "cancel_scheduled_email",
    title: "Cancel a scheduled email",
    description: "Stop a single email that was scheduled with send_email and has not gone yet. For a scheduled broadcast use delete_broadcast.",
    access: "manage",
    annotations: { ...OUTSIDE_CHANGE, destructiveHint: true },
    inputSchema: schema({ email_id: { type: "string", format: "uuid", description: "From send_email or list_sent_emails." } }, ["email_id"]),
    run: (args, { env, db, actor }) =>
      outside(async () => {
        const emailId = id(args.email_id);
        if (!emailId) return bad("An email id is a UUID, from send_email or list_sent_emails.");
        const e = await found("No email has that id.", () => resend<Sent>(env, "email", `/emails/${emailId}`));
        if (typeof e === "string") return bad(e);
        if (e.last_event !== "scheduled") return bad(`This email is ${text(e.last_event) ?? "not scheduled"}, so there is nothing to cancel.`);
        await resend(env, "cancel email", `/emails/${emailId}/cancel`, { method: "POST" });
        await db.batch([audit(db, actor, { action: "email.cancel", detail: { emailId } })]);
        return good({ canceled: true, email_id: emailId });
      }),
  },
];
