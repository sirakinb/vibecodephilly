// The admin portal's side of the Worker. The website signs staff in and keeps their
// session; every request here names the login it is acting for (X-Admin-Login), and
// this file decides what that login may see. Role and event scope come from the
// database row, never from the request, so a revoked or changed login takes effect at
// once.
//
//   POST   /admin/login                             check a passcode
//   GET    /admin/events                            the events this login can open
//   GET    /admin/events/:event                     counts and the guest list
//   GET    /admin/events/:event/pulse               a counter that moves when anything changes
//   GET    /admin/events/:event/find?email=         who has this exact email (ids only)
//   GET    /admin/events/:event/guest?id=           everything about one person (master)
//   POST   /admin/events/:event/check-ins           check a guest or a walk-in in
//   DELETE /admin/events/:event/check-ins/:id       undo a check-in
//   /admin/crm/...                                  the CRM, master only (worker/crm-http.ts)
import { checkSecret, parsePasscode } from "../src/lib/door/passcode";
import { EVENT_ID, UUID, cleanEmail, cleanName, isRole, type Role } from "../src/lib/door/rules";
import { afterCheckIn, afterUndo, type Actor } from "./crm";
import { crm } from "./crm-http";
import { attempts, callerKey, clock, countAttempt, invalid, later, notFound, readObject, reply, type Background, type Database, type Env } from "./http";
import { arrivalFor, eventRegistrations, familiarFaces, getEvent, insightsFor, isFamiliar, mergePeople, recordCheckIn, touchEvent, type CheckInRow, type EventRow } from "./people";

type Login = { id: string; label: string; role: Role; eventId: string | null };
type LoginRow = { id: string; label: string; role: string; event_id: string | null; passcode_salt: string; passcode_hash: string; passcode_iterations: number; revoked_at: string | null };

// Wrong passcodes allowed per network and per login before both must wait.
const LOGIN_ATTEMPTS = { max: 8, windowMs: 15 * 60_000 };
const refused = () => reply(403, { ok: false, error: "login required" });

const toLogin = (row: Pick<LoginRow, "id" | "label" | "role" | "event_id">): Login | null =>
  isRole(row.role) ? { id: row.id, label: row.label, role: row.role, eventId: row.event_id } : null;

const canOpen = (login: Login, eventId: string) => login.role !== "event" || login.eventId === eventId;
// Who a change is recorded against in the audit trail.
const actorFor = (login: Login): Actor => ({ kind: "login", id: login.id, label: login.label, via: "portal" });

// A fixed stand-in, so an unknown login id costs the same work as a real one.
const NOBODY = { salt: "00".repeat(16), hash: "00".repeat(32), iterations: 10_000 };

async function signIn(request: Request, env: Env): Promise<Response> {
  const body = await readObject(request);
  if (!body) return invalid();
  const parsed = parsePasscode(body.passcode);
  const network = await callerKey(body.ip);
  const caller = network ? `login-caller:${network}` : null;
  // Counted per login as well, but only for something shaped like a passcode: random
  // text names no login, and must not be able to lock one out.
  const target = parsed ? `login-id:${parsed.id}` : null;

  const [byCaller, byLogin] = await Promise.all([caller ? attempts(env.DB, caller, LOGIN_ATTEMPTS.windowMs) : 0, target ? attempts(env.DB, target, LOGIN_ATTEMPTS.windowMs) : 0]);
  if (byCaller >= LOGIN_ATTEMPTS.max || byLogin >= LOGIN_ATTEMPTS.max) return reply(429, { ok: false, error: "too many attempts" });

  const row = parsed
    ? await env.DB
        .prepare("SELECT id, label, role, event_id, passcode_salt, passcode_hash, passcode_iterations, revoked_at FROM admin_logins WHERE id = ?")
        .bind(parsed.id)
        .first<LoginRow>()
    : null;
  const matches = await checkSecret(parsed?.secret ?? "", row ? { salt: row.passcode_salt, hash: row.passcode_hash, iterations: row.passcode_iterations } : NOBODY);
  const login = row && matches && !row.revoked_at ? toLogin(row) : null;

  if (!login) {
    await Promise.all([caller ? countAttempt(env.DB, caller, LOGIN_ATTEMPTS.windowMs) : null, target ? countAttempt(env.DB, target, LOGIN_ATTEMPTS.windowMs) : null]);
    // A pause that makes guessing slow. One answer for every kind of failure.
    const delay = Number(env.ADMIN_LOGIN_DELAY_MS ?? 400);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    return reply(401, { ok: false, error: "invalid passcode" });
  }

  await env.DB.batch([
    env.DB.prepare("UPDATE admin_logins SET last_used_at = ? WHERE id = ?").bind(new Date(clock.now()).toISOString(), login.id),
    // Tidy counters whose window ended more than a day ago.
    env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(clock.now() - 24 * 60 * 60_000),
  ]);
  return reply(200, { ok: true, login });
}

async function currentLogin(request: Request, db: Database): Promise<Login | null> {
  const id = request.headers.get("X-Admin-Login") ?? "";
  if (!/^[a-z0-9]{8,40}$/.test(id)) return null;
  const row = await db.prepare("SELECT id, label, role, event_id FROM admin_logins WHERE id = ? AND revoked_at IS NULL").bind(id).first<LoginRow>();
  return row ? toLogin(row) : null;
}

const describeEvent = (event: EventRow) => ({ id: event.id, title: event.title, startsAt: event.starts_at, venue: event.venue });

async function listEvents(db: Database, login: Login): Promise<Response> {
  const scope = login.role === "event" ? "WHERE e.id = ?" : "";
  const found = db.prepare(
    `SELECT e.id, e.title, e.starts_at, e.venue,
       (SELECT coalesce(sum(g.party), 0) FROM (
          SELECT r.event_id, max(r.party_size) AS party FROM registrations r
          WHERE r.status = 'going' GROUP BY r.event_id, coalesce(r.email_normalized, r.id)) g
        WHERE g.event_id = e.id) AS expected,
       (SELECT coalesce(sum(c.party_size), 0) FROM check_ins c WHERE c.event_id = e.id) AS checked_in
     FROM events e ${scope} ORDER BY e.starts_at IS NULL, e.starts_at DESC, e.id`,
  );
  const { results } = await (login.role === "event" ? found.bind(login.eventId) : found.bind()).all<EventRow & { expected: number; checked_in: number }>();
  return reply(200, { ok: true, login, events: results.map((e) => ({ ...describeEvent(e), expected: e.expected, checkedIn: e.checked_in })) });
}

const arrived = (c: CheckInRow) => ({ id: c.id, at: c.checked_in_at, method: c.method, partySize: c.party_size });

// Counts and the guest list. Everyone gets what runs the door: name, RSVP, party,
// platform, arrival and whether the face is familiar. Email is for the master role.
async function snapshot(db: Database, login: Login, event: EventRow) {
  const [registrations, checkIns, familiar, activity] = await Promise.all([
    eventRegistrations(db, event.id),
    db
      .prepare("SELECT id, registration_id, name, email, email_normalized, party_size, method, checked_in_at, person_id FROM check_ins WHERE event_id = ? ORDER BY checked_in_at, id")
      .bind(event.id)
      .all<CheckInRow>(),
    familiarFaces(db, event),
    db.prepare("SELECT version FROM event_activity WHERE event_id = ?").bind(event.id).first<{ version: number }>(),
  ]);
  const master = login.role === "master";
  const people = mergePeople(registrations);

  const taken = new Set<string>();
  const guests = people
    .map((person) => {
      const checkIn = checkIns.results.find((c) => (c.registration_id && person.registrationIds.includes(c.registration_id)) || (c.email_normalized && c.email_normalized === person.emailNormalized));
      if (checkIn) taken.add(checkIn.id);
      return {
        id: person.id,
        name: person.name,
        status: person.status,
        partySize: person.partySize,
        sources: person.sources,
        // Null when there is nothing to recognise them by.
        returning: isFamiliar(familiar, person),
        checkIn: checkIn ? arrived(checkIn) : null,
        ...(master ? { email: person.email } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.id < b.id ? -1 : 1));

  const walkIns = checkIns.results
    .filter((c) => !taken.has(c.id))
    .map((c) => ({
      id: c.id,
      name: c.name,
      // Null for a walk-in who gave only a name: there is nothing to recognise them by.
      returning: c.email_normalized ? isFamiliar(familiar, { emailNormalized: c.email_normalized, personIds: c.person_id ? [c.person_id] : [] }) : null,
      checkIn: arrived(c),
      ...(master ? { email: c.email } : {}),
    }));

  const going = guests.filter((g) => g.status === "going");
  const sum = (sizes: number[]) => sizes.reduce((total, n) => total + n, 0);
  return {
    event: describeEvent(event),
    version: activity?.version ?? 0,
    counts: {
      // People, counting plus-ones.
      expected: sum(going.map((g) => g.partySize)),
      checkedIn: sum(checkIns.results.map((c) => c.party_size)),
      // Check-ins, one per guest or walk-in.
      expectedGuests: going.length,
      checkedInGuests: guests.filter((g) => g.checkIn).length,
      walkIns: walkIns.length,
    },
    guests,
    walkIns,
  };
}

async function find(db: Database, event: EventRow, url: URL): Promise<Response> {
  const email = cleanEmail(url.searchParams.get("email"));
  if (!email) return invalid("invalid email");
  const [registrations, walkIns] = await Promise.all([
    eventRegistrations(db, event.id, email.normalized),
    db.prepare("SELECT id FROM check_ins WHERE event_id = ? AND email_normalized = ? AND registration_id IS NULL").bind(event.id, email.normalized).all<{ id: string }>(),
  ]);
  // Ids of rows already on the staff screen. No details, so this cannot be used to
  // read anyone's email back out.
  return reply(200, { ok: true, ids: [...mergePeople(registrations).map((p) => p.id), ...walkIns.results.map((c) => c.id)] });
}

async function guest(db: Database, login: Login, event: EventRow, url: URL): Promise<Response> {
  if (login.role !== "master") return reply(403, { ok: false, error: "forbidden" });
  const id = url.searchParams.get("id") ?? "";
  if (!id || id.length > 100) return invalid();
  // The id is a registration or a check-in on this event's screen.
  const row = await db
    .prepare(
      `SELECT name, email_normalized AS email FROM registrations WHERE id = ?1 AND event_id = ?2
       UNION ALL
       SELECT c.name, coalesce(c.email_normalized, r.email_normalized) AS email
       FROM check_ins c LEFT JOIN registrations r ON r.id = c.registration_id WHERE c.id = ?1 AND c.event_id = ?2
       LIMIT 1`,
    )
    .bind(id, event.id)
    .first<{ name: string; email: string | null }>();
  if (!row) return notFound();
  return reply(200, { ok: true, name: row.name, insights: row.email ? await insightsFor(db, event, row.email) : null });
}

async function staffCheckIn(request: Request, db: Database, login: Login, event: EventRow, background?: Background): Promise<Response> {
  const body = await readObject(request);
  if (!body) return invalid();
  const { checkInId, registrationId, walkIn } = body;
  if (typeof checkInId !== "string" || !UUID.test(checkInId)) return invalid();

  let outcome: Awaited<ReturnType<typeof recordCheckIn>>;
  if (typeof registrationId === "string" && registrationId.length <= 100) {
    const row = await db.prepare("SELECT id, email_normalized FROM registrations WHERE id = ? AND event_id = ?").bind(registrationId, event.id).first<{ id: string; email_normalized: string | null }>();
    if (!row) return notFound();
    // Everyone sharing the row's email is the same person.
    const rows = (await eventRegistrations(db, event.id, row.email_normalized ?? undefined)).filter((r) => row.email_normalized || r.id === row.id);
    const person = mergePeople(rows).find((p) => p.registrationIds.includes(row.id));
    if (!person) return notFound();
    outcome = await recordCheckIn(db, arrivalFor(person, checkInId, event.id, "staff"));
  } else if (walkIn && typeof walkIn === "object") {
    const { name: rawName, email: rawEmail, partySize: rawParty } = walkIn as Record<string, unknown>;
    const name = cleanName(rawName);
    const email = rawEmail === undefined || rawEmail === null || rawEmail === "" ? null : cleanEmail(rawEmail);
    const partySize = rawParty === undefined ? 1 : rawParty;
    if (!name || (email === null && Boolean(rawEmail)) || !Number.isInteger(partySize) || (partySize as number) < 1 || (partySize as number) > 20) return invalid("invalid walk-in");
    // Someone on the list who came to the desk instead: check their RSVP in.
    const person = email ? mergePeople(await eventRegistrations(db, event.id, email.normalized))[0] : undefined;
    outcome = await recordCheckIn(
      db,
      person
        ? arrivalFor(person, checkInId, event.id, "staff")
        : { id: checkInId, eventId: event.id, registrationId: null, name, email: email?.email ?? null, emailNormalized: email?.normalized ?? null, partySize: partySize as number, method: "staff" },
    );
  } else return invalid();

  if (!outcome) return reply(409, { ok: false, error: "conflict" });
  // The arrival gets its person and its line in the audit trail, after the reply. The
  // sync links any arrival this misses.
  const { id: checkedIn, name: checkedInName, registration_id: listed } = outcome.checkIn;
  if (outcome.created) await later(background, "admin: after check-in", () => afterCheckIn(db, actorFor(login), event.id, checkedIn, checkedInName, !listed));
  return reply(200, { ok: true, created: outcome.created, checkInId: outcome.checkIn.id, snapshot: await snapshot(db, login, event) });
}

async function undo(db: Database, login: Login, event: EventRow, checkInId: string, background?: Background): Promise<Response> {
  if (!UUID.test(checkInId)) return invalid();
  // Who is being undone, for the audit trail: once the row is gone there is no telling.
  const before = await db.prepare("SELECT id, name, person_id FROM check_ins WHERE id = ? AND event_id = ?").bind(checkInId, event.id).first<{ id: string; name: string; person_id: string | null }>();
  const [removed] = await db.batch([db.prepare("DELETE FROM check_ins WHERE id = ? AND event_id = ?").bind(checkInId, event.id), touchEvent(db, event.id)]);
  if (before && removed.meta.changes > 0) await later(background, "admin: after undo", () => afterUndo(db, actorFor(login), event.id, before));
  // Already gone is fine: two staff tapping undo both end with the guest not checked in.
  return reply(200, { ok: true, removed: removed.meta.changes > 0, snapshot: await snapshot(db, login, event) });
}

const wrongMethod = () => reply(405, { ok: false, error: "method not allowed" });

// Handles /admin/... requests. `parts` is the path after /admin, split on "/".
export async function admin(request: Request, env: Env, parts: string[], background?: Background): Promise<Response> {
  const { method } = request;
  if (parts.length === 1 && parts[0] === "login") return method === "POST" ? signIn(request, env) : wrongMethod();
  const forCrm = parts[0] === "crm" && parts.length > 1;
  if (!forCrm && (parts[0] !== "events" || parts.length > 4)) return notFound();

  const login = await currentLogin(request, env.DB);
  if (!login) return refused();
  // The CRM checks the role itself: master only.
  if (forCrm) return crm(request, env, parts.slice(1), login);
  const [, eventId, action, itemId] = parts;
  if (!eventId) return method === "GET" ? listEvents(env.DB, login) : wrongMethod();

  // An event outside this login's scope looks the same as one that does not exist.
  if (!EVENT_ID.test(eventId) || !canOpen(login, eventId)) return notFound();
  const event = await getEvent(env.DB, eventId);
  if (!event) return notFound();
  const url = new URL(request.url);

  if (action === "check-ins") {
    if (itemId) return method === "DELETE" ? undo(env.DB, login, event, itemId, background) : wrongMethod();
    return method === "POST" ? staffCheckIn(request, env.DB, login, event, background) : wrongMethod();
  }
  if (itemId) return notFound();
  if (method !== "GET") return wrongMethod();
  if (!action) return reply(200, { ok: true, login, ...(await snapshot(env.DB, login, event)) });
  if (action === "pulse") {
    const row = await env.DB.prepare("SELECT version FROM event_activity WHERE event_id = ?").bind(event.id).first<{ version: number }>();
    return reply(200, { ok: true, version: row?.version ?? 0 });
  }
  if (action === "find") return find(env.DB, event, url);
  if (action === "guest") return guest(env.DB, login, event, url);
  return notFound();
}
