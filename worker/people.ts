// Guests as people. The database holds one registration per guest per platform, so one
// person can have a Partiful row and an Eventbrite row for the same event. Rows that
// share an email are one person here, and a person is checked in once.
import { RSVP_YES, statusRank } from "../src/lib/door/rules";
import { clock, type Database, type Statement } from "./http";

export type EventRow = { id: string; title: string; starts_at: string | null; venue: string | null };

export type RegistrationRow = {
  id: string;
  source: string;
  name: string;
  email: string | null;
  email_normalized: string | null;
  status: string;
  party_size: number;
  // The person record this RSVP belongs to (worker/identity.ts), once it has one.
  person_id?: string | null;
};

export type Person = {
  // The registration that speaks for this person, used to refer to them.
  id: string;
  registrationIds: string[];
  name: string;
  email: string | null;
  emailNormalized: string | null;
  status: string;
  partySize: number;
  sources: string[];
  // The person records behind these registrations. Normally one.
  personIds: string[];
};

export type CheckInRow = {
  id: string;
  registration_id: string | null;
  name: string;
  email: string | null;
  email_normalized: string | null;
  party_size: number;
  method: string;
  checked_in_at: string;
  person_id?: string | null;
};

const SOURCE_ORDER = ["partiful", "eventbrite"];
const sourceRank = (source: string) => (SOURCE_ORDER.indexOf(source) + 1 || SOURCE_ORDER.length + 1);

// Groups registration rows into people. The row with the most committed status speaks
// for the person; their party is the largest among rows with that status.
export function mergePeople(rows: RegistrationRow[]): Person[] {
  const groups = new Map<string, RegistrationRow[]>();
  for (const row of rows) {
    const key = row.email_normalized ?? `#${row.id}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].map((group) => {
    const ordered = [...group].sort(
      (a, b) => statusRank(a.status) - statusRank(b.status) || b.party_size - a.party_size || sourceRank(a.source) - sourceRank(b.source) || (a.id < b.id ? -1 : 1),
    );
    const lead = ordered[0];
    return {
      id: lead.id,
      registrationIds: ordered.map((r) => r.id),
      // "Guest" is what an import stores when a platform gave no name.
      name: (ordered.find((r) => r.name !== "Guest") ?? lead).name,
      email: lead.email,
      emailNormalized: lead.email_normalized,
      status: lead.status,
      partySize: lead.party_size,
      sources: [...new Set(ordered.map((r) => r.source))].sort((a, b) => sourceRank(a) - sourceRank(b)),
      personIds: [...new Set(ordered.map((r) => r.person_id).filter((id): id is string => Boolean(id)))],
    };
  });
}

export const getEvent = (db: Database, id: string) =>
  db.prepare("SELECT id, title, starts_at, venue FROM events WHERE id = ?").bind(id).first<EventRow>();

export async function eventRegistrations(db: Database, eventId: string, emailNormalized?: string): Promise<RegistrationRow[]> {
  const sql = "SELECT id, source, name, email, email_normalized, status, party_size, person_id FROM registrations WHERE event_id = ?";
  const found = emailNormalized ? db.prepare(`${sql} AND email_normalized = ?`).bind(eventId, emailNormalized) : db.prepare(sql).bind(eventId);
  return (await found.all<RegistrationRow>()).results;
}

// The arrival already recorded for this person at this event, if any: under the same
// id (a retry), the same address, or any of their registrations.
function findCheckIn(db: Database, eventId: string, who: { id: string; registrationId: string | null; emailNormalized: string | null }) {
  return db
    .prepare(
      `SELECT id, registration_id, name, email, email_normalized, party_size, method, checked_in_at FROM check_ins
       WHERE event_id = ?1 AND (
         id = ?2 OR email_normalized = ?3
         OR registration_id IN (SELECT r.id FROM registrations r WHERE r.event_id = ?1 AND (r.id = ?4 OR r.email_normalized = ?3))
       )
       ORDER BY checked_in_at, id LIMIT 1`,
    )
    .bind(eventId, who.id, who.emailNormalized, who.registrationId)
    .first<CheckInRow>();
}

// Moves the event's counter, which is how other staff screens learn something changed.
export function touchEvent(db: Database, eventId: string): Statement {
  return db
    .prepare(
      `INSERT INTO event_activity (event_id, version, updated_at) VALUES (?, 1, ?)
       ON CONFLICT (event_id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`,
    )
    .bind(eventId, new Date(clock.now()).toISOString());
}

export type Arrival = {
  // Chosen by the caller, so a repeated request lands on the same row.
  id: string;
  eventId: string;
  registrationId: string | null;
  name: string;
  email: string | null;
  emailNormalized: string | null;
  partySize: number;
  method: "self" | "staff";
};

// Records an arrival once. Safe to repeat and safe against two devices at the same
// moment: the unique indexes on check_ins let only one row in, and the loser of a race
// is handed the winner's row. `created` says whether this call made the row.
export async function recordCheckIn(db: Database, arrival: Arrival): Promise<{ created: boolean; checkIn: CheckInRow } | null> {
  const who = { id: arrival.id, registrationId: arrival.registrationId, emailNormalized: arrival.emailNormalized };
  const already = await findCheckIn(db, arrival.eventId, who);
  if (already) return { created: false, checkIn: already };

  const [inserted] = await db.batch<CheckInRow>([
    db
      .prepare(
        `INSERT INTO check_ins (id, event_id, registration_id, name, email, email_normalized, party_size, method, checked_in_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING
         RETURNING id, registration_id, name, email, email_normalized, party_size, method, checked_in_at`,
      )
      .bind(arrival.id, arrival.eventId, arrival.registrationId, arrival.name, arrival.email, arrival.emailNormalized, arrival.partySize, arrival.method, new Date(clock.now()).toISOString()),
    touchEvent(db, arrival.eventId),
  ]);
  if (inserted.results[0]) return { created: true, checkIn: inserted.results[0] };

  // Someone else got there first.
  const winner = await findCheckIn(db, arrival.eventId, who);
  return winner ? { created: false, checkIn: winner } : null;
}

export const arrivalFor = (person: Person, id: string, eventId: string, method: "self" | "staff"): Arrival => ({
  id,
  eventId,
  registrationId: person.id,
  name: person.name,
  email: person.email,
  emailNormalized: person.emailNormalized,
  partySize: person.partySize,
  method,
});

// Who has been to something before: checked in at another event, or said they were
// going to one that started earlier. Past events were not checked in here, so an
// earlier "going" is the best sign of a familiar face.
//
// A guest is recognised by their email or by their person record, which is what lets a
// guest who gave no email this time, or a different one, still be a familiar face.
// Asks about one guest, or about everyone connected to the event. Bound parameters
// only: ?1 event, ?2 its start, ?3 the guest's email, ?4 their registration.
export type Familiar = { emails: Set<string>; people: Set<string>; any: boolean };

const EVERYONE = {
  email: "IN (SELECT email_normalized FROM registrations WHERE event_id = ?1 UNION SELECT email_normalized FROM check_ins WHERE event_id = ?1)",
  person: "IN (SELECT person_id FROM registrations WHERE event_id = ?1 UNION SELECT person_id FROM check_ins WHERE event_id = ?1)",
};
const ONE = {
  email: "= ?3",
  person: "IN (SELECT person_id FROM person_identities WHERE kind = 'email' AND value = ?3 UNION SELECT person_id FROM registrations WHERE id = ?4)",
};
// Event times are compared as moments, since one may be written with an offset and
// another in UTC. If either cannot be read as a time they are compared as text.
const familiarSql = (scope: { email: string; person: string }) => `
  SELECT coalesce(c.email_normalized, r.email_normalized) AS email, coalesce(c.person_id, r.person_id) AS person
  FROM check_ins c LEFT JOIN registrations r ON r.id = c.registration_id
  WHERE c.event_id <> ?1 AND (coalesce(c.email_normalized, r.email_normalized) ${scope.email} OR coalesce(c.person_id, r.person_id) ${scope.person})
  UNION
  SELECT r.email_normalized AS email, r.person_id AS person
  FROM registrations r JOIN events e ON e.id = r.event_id
  WHERE r.event_id <> ?1 AND r.status = 'going' AND (r.email_normalized ${scope.email} OR r.person_id ${scope.person})
    AND (?2 IS NULL OR e.starts_at IS NULL OR coalesce(julianday(e.starts_at) < julianday(?2), e.starts_at < ?2))`;

export async function familiarFaces(db: Database, event: EventRow, who?: { emailNormalized: string | null; registrationId: string | null }): Promise<Familiar> {
  const found = who
    ? db.prepare(familiarSql(ONE)).bind(event.id, event.starts_at, who.emailNormalized, who.registrationId)
    : db.prepare(familiarSql(EVERYONE)).bind(event.id, event.starts_at);
  const { results } = await found.all<{ email: string | null; person: string | null }>();
  return {
    emails: new Set(results.map((row) => row.email).filter((email): email is string => Boolean(email))),
    people: new Set(results.map((row) => row.person).filter((person): person is string => Boolean(person))),
    any: results.length > 0,
  };
}

// Whether one guest on a list is a familiar face. Null when there is nothing to
// recognise them by.
export function isFamiliar(familiar: Familiar, guest: { emailNormalized: string | null; personIds: string[] }): boolean | null {
  if (!guest.emailNormalized && guest.personIds.length === 0) return null;
  return Boolean(guest.emailNormalized && familiar.emails.has(guest.emailNormalized)) || guest.personIds.some((id) => familiar.people.has(id));
}

// Everything known about one address, across every table. For the master role only.
export async function insightsFor(db: Database, event: EventRow, emailNormalized: string) {
  const [registrations, checkIns, submissions, contact, birthday] = await Promise.all([
    db
      .prepare(
        `SELECT r.event_id, e.title, e.starts_at, r.source, r.name, r.status, r.party_size, r.answers, r.registered_at, r.first_synced_at
         FROM registrations r JOIN events e ON e.id = r.event_id WHERE r.email_normalized = ?`,
      )
      .bind(emailNormalized)
      .all<{ event_id: string; title: string; starts_at: string | null; source: string; name: string; status: string; party_size: number; answers: string; registered_at: string | null; first_synced_at: string }>(),
    db
      .prepare(
        `SELECT c.event_id, e.title, e.starts_at, c.checked_in_at, c.method, c.party_size
         FROM check_ins c JOIN events e ON e.id = c.event_id LEFT JOIN registrations r ON r.id = c.registration_id
         WHERE coalesce(c.email_normalized, r.email_normalized) = ?`,
      )
      .bind(emailNormalized)
      .all<{ event_id: string; title: string; starts_at: string | null; checked_in_at: string; method: string; party_size: number }>(),
    db
      .prepare(
        `SELECT s.kind, k.label, s.payload, s.submitted_at FROM submissions s JOIN submission_kinds k ON k.kind = s.kind
         WHERE s.email_normalized = ? ORDER BY s.submitted_at DESC`,
      )
      .bind(emailNormalized)
      .all<{ kind: string; label: string; payload: string; submitted_at: string }>(),
    db.prepare("SELECT unsubscribed, subscribed_at, created_at FROM email_contacts WHERE email_normalized = ?").bind(emailNormalized).first<{ unsubscribed: number; subscribed_at: string | null; created_at: string }>(),
    db.prepare("SELECT month, day FROM birthdays WHERE email_normalized = ?").bind(emailNormalized).first<{ month: number; day: number }>(),
  ]);

  // One line per event: what they said on each platform, and whether they came.
  const history = new Map<string, { eventId: string; title: string; startsAt: string | null; rsvps: { source: string; status: string; partySize: number }[]; checkedInAt: string | null }>();
  const line = (row: { event_id: string; title: string; starts_at: string | null }) => {
    if (!history.has(row.event_id)) history.set(row.event_id, { eventId: row.event_id, title: row.title, startsAt: row.starts_at, rsvps: [], checkedInAt: null });
    return history.get(row.event_id)!;
  };
  for (const r of registrations.results) line(r).rsvps.push({ source: r.source, status: r.status, partySize: r.party_size });
  for (const c of checkIns.results) line(c).checkedInAt = c.checked_in_at;

  // When they first appeared anywhere. Dates come from several systems, so they are
  // compared as dates, not as text.
  const seen = [
    ...registrations.results.map((r) => r.registered_at ?? r.first_synced_at),
    ...checkIns.results.map((c) => c.checked_in_at),
    ...submissions.results.map((s) => s.submitted_at),
    contact ? (contact.subscribed_at ?? contact.created_at) : null,
  ]
    .map((at) => (at ? Date.parse(at) : NaN))
    .filter((ms) => !Number.isNaN(ms));

  // Their answers for this event, one per question, whichever platform asked it.
  const answers: { question: string; answer: string }[] = [];
  for (const r of registrations.results.filter((row) => row.event_id === event.id)) {
    for (const a of parseList(r.answers)) {
      const question = typeof a?.question === "string" ? a.question : "";
      const answer = typeof a?.answer === "string" ? a.answer : "";
      if (question && answer && !answers.some((known) => known.question === question)) answers.push({ question, answer });
    }
  }

  const returning = (await familiarFaces(db, event, { emailNormalized, registrationId: null })).any;
  return {
    email: emailNormalized,
    names: [...new Set(registrations.results.map((r) => r.name))],
    eventsCheckedIn: new Set(checkIns.results.map((c) => c.event_id)).size,
    eventsRsvped: new Set(registrations.results.filter((r) => RSVP_YES.includes(r.status)).map((r) => r.event_id)).size,
    firstEvent: !returning,
    firstSeenAt: seen.length ? new Date(Math.min(...seen)).toISOString() : null,
    emailList: { onList: Boolean(contact), unsubscribed: contact?.unsubscribed === 1 },
    birthday: birthday ? { month: birthday.month, day: birthday.day } : null,
    answers,
    submissions: submissions.results.map((s) => ({ kind: s.kind, label: s.label, submittedAt: s.submitted_at, answers: parseObject(s.payload) })),
    history: [...history.values()].sort((a, b) => (b.startsAt ?? "").localeCompare(a.startsAt ?? "")),
  };
}

function parseList(json: string): { question?: unknown; answer?: unknown }[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function parseObject(json: string): Record<string, string | string[]> {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, string | string[]> = {};
    for (const [key, answer] of Object.entries(value)) {
      if (typeof answer === "string") out[key] = answer;
      else if (Array.isArray(answer)) out[key] = answer.filter((item): item is string => typeof item === "string");
    }
    return out;
  } catch {
    return {};
  }
}
