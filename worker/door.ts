// The public door: what a guest's phone reaches (through the website) after scanning
// the code at the entrance.
//
//   GET  /door/events/:event             the event's name, time and place
//   POST /door/events/:event/check-in    find the guest and record their arrival
//   POST /door/events/:event/birthday    a birthday for the guest who just checked in
//
// Privacy rule for everything here: a reply only ever describes the person checking in.
// A lookup that finds nobody says exactly that and nothing else, whatever the reason.
//
// Guests can check in from the start of the event's day in Philadelphia until 12 hours
// after it starts, unless a master login has opened or closed it by hand
// (src/lib/door/window.ts). Outside that, the event is still described, with a
// `checkIn` saying it is closed and why, and a check-in is refused with 403
// "check-in closed". While it is open the replies are exactly as they always were.
// Staff using the door view are not held to it.
import { EVENT_ID, UUID, cleanEmail, cleanName, firstName, nameKey, validBirthday } from "../src/lib/door/rules";
import { checkInWindow, type CheckInWindow } from "../src/lib/door/window";
import { attempts, callerKey, clock, countAttempt, invalid, later, notFound, readObject, reply, type Background, type Env } from "./http";
import { linkPeople } from "./identity";
import { arrivalFor, eventRegistrations, familiarFaces, mergePeople, recordCheckIn, type CheckInRow, type EventRow, type Person } from "./people";

// Lookups that find nobody, per network, per event. Generous, since a whole venue can
// share one address, but enough to stop someone working through a list of guesses.
const MISSES = { max: 60, windowMs: 10 * 60_000 };
// New walk-ins per network, per event.
const WALK_INS = { max: 40, windowMs: 10 * 60_000 };
// How long after arriving a guest can still add their birthday.
const BIRTHDAY_WINDOW_MS = 12 * 60 * 60_000;

const publicEvent = (event: EventRow) => ({ id: event.id, title: event.title, startsAt: event.starts_at, venue: event.venue });

async function describe(env: Env, event: EventRow, window: CheckInWindow): Promise<Response> {
  const row = await env.DB.prepare("SELECT 1 AS found FROM registrations WHERE event_id = ? LIMIT 1").bind(event.id).first<{ found: number }>();
  // `guestList` is false when nobody has RSVPed, so the page can go straight to names.
  return reply(200, { ok: true, event: publicEvent(event), guestList: Boolean(row), ...(window.open ? {} : { checkIn: { open: false, reason: window.reason, opensAt: window.opensAt } }) });
}

async function welcome(env: Env, event: EventRow, outcome: { created: boolean; checkIn: CheckInRow }, name: string, background?: Background): Promise<Response> {
  const email = outcome.checkIn.email_normalized;
  // The arrival gets its person once the guest has their answer. The sync links any
  // arrival this misses.
  if (outcome.created) await later(background, "door: link person", () => linkPeople(env.DB, { only: { table: "check_ins", id: outcome.checkIn.id } }));
  // Known by their email, or by the person behind their RSVP when they gave none.
  const who = { emailNormalized: email, registrationId: outcome.checkIn.registration_id };
  const returning = email || who.registrationId ? (await familiarFaces(env.DB, event, who)).any : false;
  const birthday = outcome.created && email ? await env.DB.prepare("SELECT 1 AS found FROM birthdays WHERE email_normalized = ?").bind(email).first<{ found: number }>() : null;
  return reply(200, {
    ok: true,
    result: outcome.created ? "checked_in" : "already",
    guest: { firstName: firstName(name), partySize: outcome.checkIn.party_size, returning },
    checkedInAt: outcome.checkIn.checked_in_at,
    // Only the request that made the check-in gets its id, which is what lets that
    // guest (and nobody typing their email later) add a birthday.
    ...(outcome.created ? { checkInId: outcome.checkIn.id, askBirthday: Boolean(email) && !birthday } : {}),
  });
}

async function checkIn(request: Request, env: Env, event: EventRow, background?: Background): Promise<Response> {
  const body = await readObject(request);
  if (!body) return invalid();
  const { checkInId, by } = body;
  if (typeof checkInId !== "string" || !UUID.test(checkInId)) return invalid();
  if (by !== "email" && by !== "name" && by !== "walk_in") return invalid();

  const email = cleanEmail(body.email);
  const name = cleanName(body.name);
  if (by === "email" && !email) return invalid("invalid email");
  if (by === "name" && !name) return invalid("invalid name");
  if (by === "walk_in" && (!email || !name)) return invalid("invalid name or email");

  const caller = await callerKey(body.ip);
  const missBucket = caller ? `door-miss:${event.id}:${caller}` : null;
  if (missBucket && (await attempts(env.DB, missBucket, MISSES.windowMs)) >= MISSES.max) return reply(429, { ok: false, error: "too many attempts" });

  let person: Person | undefined;
  if (by === "name") {
    // Exact match on the whole name, and only when it points at one person.
    const key = nameKey(name!);
    const named = mergePeople(await eventRegistrations(env.DB, event.id)).filter((p) => nameKey(p.name) === key);
    if (named.length === 1) person = named[0];
  } else {
    // Sorted so that every request picks the same registration to speak for a person.
    person = mergePeople(await eventRegistrations(env.DB, event.id, email!.normalized)).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
  }

  if (person) {
    const outcome = await recordCheckIn(env.DB, arrivalFor(person, checkInId, event.id, "self"));
    if (!outcome) return reply(409, { ok: false, error: "conflict" });
    return welcome(env, event, outcome, person.name, background);
  }

  // A walk-in who scans the code again is recognised by the email they gave.
  const earlier = email
    ? await env.DB
        .prepare("SELECT id, registration_id, name, email, email_normalized, party_size, method, checked_in_at FROM check_ins WHERE event_id = ? AND email_normalized = ?")
        .bind(event.id, email.normalized)
        .first<CheckInRow>()
    : null;
  if (earlier) return welcome(env, event, { created: false, checkIn: earlier }, earlier.name);

  if (by !== "walk_in") {
    if (missBucket) await countAttempt(env.DB, missBucket, MISSES.windowMs);
    return reply(200, { ok: true, result: "not_found" });
  }

  // Not on the list: record them as a walk-in, once per address.
  const walkInBucket = caller ? `door-walk-in:${event.id}:${caller}` : null;
  if (walkInBucket && (await attempts(env.DB, walkInBucket, WALK_INS.windowMs)) >= WALK_INS.max) return reply(429, { ok: false, error: "too many attempts" });
  const outcome = await recordCheckIn(env.DB, {
    id: checkInId,
    eventId: event.id,
    registrationId: null,
    name: name!,
    email: email!.email,
    emailNormalized: email!.normalized,
    partySize: 1,
    method: "self",
  });
  if (!outcome) return reply(409, { ok: false, error: "conflict" });
  if (outcome.created && walkInBucket) await countAttempt(env.DB, walkInBucket, WALK_INS.windowMs);
  return welcome(env, event, outcome, outcome.checkIn.name, background);
}

async function birthday(request: Request, env: Env, event: EventRow): Promise<Response> {
  const body = await readObject(request);
  if (!body) return invalid();
  const { checkInId, month, day } = body;
  if (typeof checkInId !== "string" || !UUID.test(checkInId) || !validBirthday(month, day)) return invalid();

  const row = await env.DB
    .prepare(
      `SELECT coalesce(c.email_normalized, r.email_normalized) AS email, c.checked_in_at
       FROM check_ins c LEFT JOIN registrations r ON r.id = c.registration_id WHERE c.id = ? AND c.event_id = ?`,
    )
    .bind(checkInId, event.id)
    .first<{ email: string | null; checked_in_at: string }>();
  const age = row ? clock.now() - Date.parse(row.checked_in_at) : NaN;
  if (!row?.email || !(age >= 0 && age <= BIRTHDAY_WINDOW_MS)) return notFound();

  // A birthday given at an earlier arrival stays as it is. The reply is the same either
  // way, so it says nothing about whether one was already on file.
  const now = new Date(clock.now()).toISOString();
  await env.DB
    .prepare(
      `INSERT INTO birthdays (email_normalized, month, day, source_check_in_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (email_normalized) DO UPDATE SET month = excluded.month, day = excluded.day, updated_at = excluded.updated_at
       WHERE birthdays.source_check_in_id = excluded.source_check_in_id`,
    )
    .bind(row.email, month as number, day as number, checkInId, now, now)
    .run();
  return reply(200, { ok: true });
}

// Handles /door/... requests. `parts` is the path after /door, split on "/".
export async function door(request: Request, env: Env, parts: string[], background?: Background): Promise<Response> {
  const [collection, eventId, action, ...rest] = parts;
  if (collection !== "events" || !eventId || rest.length) return notFound();
  if (action !== undefined && action !== "check-in" && action !== "birthday") return notFound();
  if (request.method !== (action ? "POST" : "GET")) return reply(405, { ok: false, error: "method not allowed" });

  const event = EVENT_ID.test(eventId) ? await env.DB.prepare("SELECT id, title, starts_at, venue, check_in FROM events WHERE id = ?").bind(eventId).first<EventRow & { check_in: string | null }>() : null;
  if (!event) return notFound();
  const window = checkInWindow(event.starts_at, event.check_in, clock.now());
  if (!action) return describe(env, event, window);
  // A birthday is not an arrival: it has its own rule, twelve hours from the check-in.
  if (action === "birthday") return birthday(request, env, event);
  if (!window.open) return reply(403, { ok: false, error: "check-in closed" });
  return checkIn(request, env, event, background);
}
