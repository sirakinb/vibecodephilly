// Partiful: the events this account hosts, and their guests.
//
// Partiful has no public API. These are the calls its own website makes, the same ones
// the partiful-pp-cli tool uses (its Go source is the reference: internal/partiful).
// They can change or stop working without notice, so every failure here is expected:
// it is recorded against this source and nothing else is affected.
//
// Signing in: a long-lived Firebase refresh token (secret PARTIFUL_REFRESH_TOKEN) is
// exchanged at Google for a one-hour token on each run. PARTIFUL_WEB_API_KEY is the
// public key from partiful.com's own page source that names its Firebase project. It
// grants nothing by itself.
import { toRegistrations, type PartifulGuest, type PartifulResponse } from "../src/lib/events/partiful";
import type { Env } from "./http";
import { linkPeople } from "./identity";
import { nextListing, nextLook, saveListings, syncGuests, type Listing } from "./sync-events";
import { HOUR, SyncFailure, call, expect, safeError, type Outcome, type RunContext } from "./sync-shared";

const TOKEN_URL = "https://securetoken.googleapis.com/v1/token";
export const API = "https://api.partiful.com";
export const FIRESTORE = "https://firestore.googleapis.com/v1/projects/getpartiful/databases/(default)/documents";
// Partiful's servers expect calls to come from its website.
export const FROM_SITE = { Origin: "https://partiful.com", Referer: "https://partiful.com/" };

const DISCOVER_EVERY = HOUR;
// Guests per page and pages per run: at most 300 guests a run, the rest next time.
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
// Only what is needed from each guest, which keeps replies small.
const GUEST_FIELDS = ["name", "status", "count", "rsvpDate", "rsvpMessage", "user", "questionnaireResponse"];

const ROTATED = "Google issued a new Partiful sign-in token. The stored one may stop working: sign in again with partiful-pp-cli and update PARTIFUL_REFRESH_TOKEN.";

export type Session = { token: string; userId: string; rotated: boolean };

export async function signIn(env: Env): Promise<Session> {
  const reply = await call<{ id_token?: string; refresh_token?: string; user_id?: string; error?: { message?: string } }>("partiful sign-in", `${TOKEN_URL}?key=${encodeURIComponent(env.PARTIFUL_WEB_API_KEY ?? "")}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...FROM_SITE },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: env.PARTIFUL_REFRESH_TOKEN ?? "" }).toString(),
  });
  const data = reply.data;
  if (!reply.ok || !data?.id_token || !data.user_id) {
    const code = typeof data?.error?.message === "string" && /^[A-Z_ ]{1,40}$/.test(data.error.message) ? ` ${data.error.message}` : "";
    throw new SyncFailure(`partiful sign-in was refused (HTTP ${reply.status}${code}). Sign in again with partiful-pp-cli and update PARTIFUL_REFRESH_TOKEN.`);
  }
  return { token: data.id_token, userId: data.user_id, rotated: Boolean(data.refresh_token) && data.refresh_token !== env.PARTIFUL_REFRESH_TOKEN };
}

export const authorized = (session: Session) => ({ Authorization: `Bearer ${session.token}`, ...FROM_SITE });

// Firestore wraps every value in an object that names its type.
type Wrapped = Record<string, unknown>;
function unwrap(v: unknown): unknown {
  if (!v || typeof v !== "object") return null;
  const w = v as Wrapped;
  for (const kind of ["stringValue", "referenceValue", "timestampValue", "booleanValue", "doubleValue"]) if (kind in w) return w[kind];
  if ("integerValue" in w) return Number(w.integerValue);
  if ("arrayValue" in w) return (((w.arrayValue as Wrapped)?.values as unknown[]) ?? []).map(unwrap);
  if ("mapValue" in w) return unwrapFields((w.mapValue as Wrapped)?.fields);
  return null;
}
export const unwrapFields = (fields: unknown): Record<string, unknown> => Object.fromEntries(Object.entries((fields ?? {}) as Wrapped).map(([key, value]) => [key, unwrap(value)]));

type Question = { id: string; text: string; type: string };

// The RSVP questions, from every version of the questionnaire, newest wording first.
function questionsOf(versions: unknown): Question[] {
  const list = Array.isArray(versions) ? versions : [];
  const seen = new Set<string>();
  const questions: Question[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const asked = (list[i] as { questions?: unknown })?.questions;
    for (const raw of Array.isArray(asked) ? asked : []) {
      const q = (raw ?? {}) as { id?: unknown; text?: unknown; type?: unknown };
      const id = q.id === undefined || q.id === null ? "" : String(q.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      questions.push({ id, text: typeof q.text === "string" ? q.text : "", type: typeof q.type === "string" ? q.type : "" });
    }
  }
  return questions;
}

const asksForEmail = (q: Question) => q.type === "email" || (q.type !== "select" && q.text.toLowerCase().includes("email"));
const answerText = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.map(String).join("; ") : String(v));

// One guest document, in the two shapes src/lib/events/partiful.ts expects.
function readGuest(doc: { name?: string; fields?: unknown }, questions: Question[]): { guest: PartifulGuest; response: PartifulResponse } {
  const id = (doc.name ?? "").split("/").pop() ?? "";
  const fields = unwrapFields(doc.fields);
  const text = (key: string) => (typeof fields[key] === "string" ? (fields[key] as string) : undefined);
  const guest: PartifulGuest = {
    id,
    name: text("name"),
    status: text("status"),
    count: typeof fields.count === "number" ? fields.count : undefined,
    rsvpDate: text("rsvpDate"),
    rsvpMessage: text("rsvpMessage"),
    userId: text("user")?.split("/").pop(),
  };
  const given = ((fields.questionnaireResponse as { answers?: unknown })?.answers ?? {}) as Record<string, unknown>;
  const response: PartifulResponse = { guestId: id, answers: [] };
  for (const q of questions) {
    const raw = given[q.id];
    if (raw === undefined || raw === null) continue;
    const answer = answerText(raw);
    response.answers!.push({ questionId: q.id, question: q.text, answer });
    if (!response.email && asksForEmail(q)) response.email = answer.trim();
  }
  return { guest, response };
}

type HomeEvent = { id?: unknown; title?: unknown; startDate?: unknown; endDate?: unknown; timezone?: unknown; status?: unknown; ownerIds?: unknown; location?: unknown };

// Dates arrive as text or as {_seconds}.
export function isoDate(v: unknown): string | null {
  const seconds = (v as { _seconds?: unknown })?._seconds;
  const ms = typeof v === "string" ? Date.parse(v) : typeof seconds === "number" ? seconds * 1000 : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const CLOSED = ["DRAFT", "UNPUBLISHED", "CANCELED", "CANCELLED", "DELETED"];

async function homeEvents(session: Session, fn: string, key: string): Promise<HomeEvent[]> {
  const reply = await call<{ result?: { data?: Record<string, unknown> } }>(`partiful ${fn}`, `${API}/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authorized(session) },
    body: JSON.stringify({ data: { params: {}, userId: session.userId } }),
  });
  const list = expect(`partiful ${fn}`, reply).result?.data?.[key];
  if (!Array.isArray(list)) throw new SyncFailure(`partiful ${fn}: the reply was not in the expected shape`);
  return list as HomeEvent[];
}

// Every event on the account's home page that it hosts or co-hosts.
async function discover(session: Session): Promise<Listing[]> {
  const events = [...(await homeEvents(session, "getMyUpcomingEventsForHomePage", "upcomingEvents")), ...(await homeEvents(session, "getMyPastEventsForHomePage", "pastEvents"))];
  return events
    .filter((e) => Array.isArray(e.ownerIds) && e.ownerIds.includes(session.userId) && typeof e.id === "string" && /^[A-Za-z0-9]{12,40}$/.test(e.id))
    .map((e) => ({
      externalId: e.id as string,
      title: typeof e.title === "string" ? e.title.trim().slice(0, 200) : "",
      startsAt: isoDate(e.startDate),
      endsAt: isoDate(e.endDate),
      timeZone: typeof e.timezone === "string" ? e.timezone : null,
      venue: typeof e.location === "string" && e.location.trim() ? e.location.trim().slice(0, 300) : null,
      status: typeof e.status === "string" ? e.status : null,
      open: !(typeof e.status === "string" && CLOSED.includes(e.status.toUpperCase())),
    }));
}

async function questions(session: Session, eventId: string): Promise<Question[]> {
  const reply = await call<{ fields?: { questionnaireVersions?: unknown } }>("partiful event", `${FIRESTORE}/events/${eventId}?mask.fieldPaths=questionnaireVersions`, { headers: authorized(session) });
  return questionsOf(unwrap(expect("partiful event", reply).fields?.questionnaireVersions));
}

async function guestPage(session: Session, eventId: string, asked: Question[], token: string | null) {
  const query = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
  for (const field of GUEST_FIELDS) query.append("mask.fieldPaths", field);
  if (token) query.set("pageToken", token);
  const reply = await call<{ documents?: { name?: string; fields?: unknown }[]; nextPageToken?: string }>("partiful guests", `${FIRESTORE}/events/${eventId}/guests?${query}`, { headers: authorized(session) });
  const data = expect("partiful guests", reply);
  const read = (data.documents ?? []).map((doc) => readGuest(doc, asked));
  return { registrations: toRegistrations(read.map((r) => r.guest), read.map((r) => r.response)), next: data.nextPageToken || null };
}

export async function partiful(env: Env, context: RunContext): Promise<Outcome> {
  if (!env.PARTIFUL_REFRESH_TOKEN || !env.PARTIFUL_WEB_API_KEY) return { ok: false, counts: {}, error: "partiful: PARTIFUL_REFRESH_TOKEN or PARTIFUL_WEB_API_KEY is not set" };
  const { now } = context;
  const discoveredAt = typeof context.cursor.discoveredAt === "string" ? Date.parse(context.cursor.discoveredAt) : NaN;
  const discoveryDue = context.force || Number.isNaN(discoveredAt) || now - discoveredAt >= DISCOVER_EVERY;

  let picked = await nextListing(env.DB, "partiful", now, context.force);
  if (!discoveryDue && !picked.listing) return { idle: true, ok: true, counts: {}, nextInMs: nextLook(picked.near) };

  const counts: Record<string, number> = {};
  const errors: string[] = [];
  let cursor: unknown;
  const session = await signIn(env);

  if (discoveryDue) {
    try {
      Object.assign(counts, await saveListings(env.DB, "partiful", await discover(session)));
      cursor = { discoveredAt: new Date(now).toISOString() };
      picked = await nextListing(env.DB, "partiful", now, context.force);
    } catch (err) {
      errors.push(safeError(err));
    }
  }

  if (picked.listing) {
    const { listing } = picked;
    try {
      const asked = await questions(session, listing.externalId);
      Object.assign(counts, await syncGuests(env.DB, "partiful", listing, (token) => guestPage(session, listing.externalId, asked, token), MAX_PAGES));
    } catch (err) {
      if (err instanceof SyncFailure) Object.assign(counts, err.counts);
      errors.push(safeError(err));
    }
    if (counts.guests) {
      const linked = await linkPeople(env.DB, { limit: 400 });
      Object.assign(counts, { people_linked: linked.linked, people_created: linked.created, people_merged: linked.merged, contacts_added: linked.contacts });
    }
  }

  return {
    ok: errors.length === 0,
    counts,
    error: errors.join(" | ") || undefined,
    cursor,
    warning: session.rotated ? ROTATED : null,
    more: errors.length === 0 && (picked.waiting > 0 || (Boolean(picked.listing) && !counts.lists_finished)),
    nextInMs: nextLook(picked.near),
  };
}
