// What the admin portal can do, as the website's server runs it. Every function takes
// the signed-in session, refuses what its role or event scope does not allow, and then
// asks the Worker, which checks again against the database. Never throws.
import { callWorker, type WorkerOptions, type WorkerReply } from "../door/api";
import { EVENT_ID, UUID, cleanEmail, cleanName } from "../door/rules";
import type { EventSummary, Insights, Login, Snapshot } from "../door/types";
import { canOpen, type Session } from "./session";

export type Refusal =
  // The login no longer exists or was revoked: sign in again.
  | "login"
  // Not allowed for this role, or not this login's event. Shown as not found.
  | "forbidden"
  | "not_found"
  | "invalid"
  // The Worker could not be reached or failed. Nothing is known to have changed.
  | "unavailable";

export type Outcome<T> = { ok: true; data: T } | { ok: false; reason: Refusal };

function settle<T>(reply: WorkerReply<T>): Outcome<T> {
  if (reply.ok) return { ok: true, data: reply.data };
  if (reply.status === 403) return { ok: false, reason: reply.error === "login required" ? "login" : "forbidden" };
  if (reply.status === 404) return { ok: false, reason: "not_found" };
  if (reply.status === 400) return { ok: false, reason: "invalid" };
  return { ok: false, reason: "unavailable" };
}

const refuse = (reason: Refusal) => ({ ok: false as const, reason });
const eventPath = (eventId: string) => `/admin/events/${eventId}`;
// An event this session may not open is treated exactly like one that is not there.
const closed = (session: Session, eventId: string) => !EVENT_ID.test(eventId) || !canOpen(session, eventId);

export type SignIn = { ok: true; login: Login } | { ok: false; reason: "wrong" | "busy" | "unavailable" };

export async function signIn(passcode: string, ip: string | null, options: WorkerOptions = {}): Promise<SignIn> {
  if (!passcode.trim() || passcode.length > 200) return { ok: false, reason: "wrong" };
  // One attempt: a retry after a timeout could count a single typo twice.
  const reply = await callWorker<{ login: Login }>("/admin/login", { attempts: 1, ...options, method: "POST", body: { passcode, ip } });
  if (reply.ok) return { ok: true, login: reply.data.login };
  if (reply.status === 401 && reply.error === "invalid passcode") return { ok: false, reason: "wrong" };
  if (reply.status === 400) return { ok: false, reason: "wrong" };
  return { ok: false, reason: reply.status === 429 ? "busy" : "unavailable" };
}

export async function listEvents(session: Session, options: WorkerOptions = {}): Promise<Outcome<{ events: EventSummary[] }>> {
  return settle(await callWorker<{ events: EventSummary[] }>("/admin/events", { ...options, login: session.lid }));
}

export async function loadEvent(session: Session, eventId: string, options: WorkerOptions = {}): Promise<Outcome<Snapshot>> {
  if (closed(session, eventId)) return refuse("not_found");
  return settle(await callWorker<Snapshot>(eventPath(eventId), { ...options, login: session.lid }));
}

export async function eventPulse(session: Session, eventId: string, options: WorkerOptions = {}): Promise<Outcome<{ version: number }>> {
  if (closed(session, eventId)) return refuse("not_found");
  // A missed beat is cheap: the next one is seconds away.
  return settle(await callWorker<{ version: number }>(`${eventPath(eventId)}/pulse`, { attempts: 1, timeoutMs: 4000, ...options, login: session.lid }));
}

export async function findByEmail(session: Session, eventId: string, email: string, options: WorkerOptions = {}): Promise<Outcome<{ ids: string[] }>> {
  if (closed(session, eventId)) return refuse("not_found");
  const cleaned = cleanEmail(email);
  if (!cleaned) return refuse("invalid");
  return settle(await callWorker<{ ids: string[] }>(`${eventPath(eventId)}/find?email=${encodeURIComponent(cleaned.email)}`, { ...options, login: session.lid }));
}

// Private details: the master role only.
export async function guestInsights(session: Session, eventId: string, id: string, options: WorkerOptions = {}): Promise<Outcome<{ name: string; insights: Insights | null }>> {
  if (closed(session, eventId)) return refuse("not_found");
  if (session.role !== "master") return refuse("forbidden");
  if (!id || id.length > 100) return refuse("invalid");
  return settle(await callWorker<{ name: string; insights: Insights | null }>(`${eventPath(eventId)}/guest?id=${encodeURIComponent(id)}`, { ...options, login: session.lid }));
}

export type WalkIn = { name: string; email?: string; partySize?: number };

// `checkInId` comes from the browser, one per tap, so a double tap or a retry lands on
// the same row.
export async function checkInGuest(session: Session, eventId: string, checkInId: string, who: { registrationId: string } | { walkIn: WalkIn }, options: WorkerOptions = {}): Promise<Outcome<{ created: boolean; snapshot: Snapshot }>> {
  if (closed(session, eventId)) return refuse("not_found");
  if (!UUID.test(checkInId)) return refuse("invalid");
  let body: object;
  if ("registrationId" in who) {
    if (typeof who.registrationId !== "string" || !who.registrationId || who.registrationId.length > 100) return refuse("invalid");
    body = { checkInId, registrationId: who.registrationId };
  } else {
    const name = cleanName(who.walkIn?.name);
    const typedEmail = typeof who.walkIn?.email === "string" ? who.walkIn.email.trim() : "";
    const email = typedEmail ? cleanEmail(typedEmail) : null;
    const partySize = who.walkIn?.partySize ?? 1;
    if (!name || (typedEmail && !email) || !Number.isInteger(partySize) || partySize < 1 || partySize > 20) return refuse("invalid");
    body = { checkInId, walkIn: { name, partySize, ...(email ? { email: email.email } : {}) } };
  }
  return settle(await callWorker<{ created: boolean; snapshot: Snapshot }>(`${eventPath(eventId)}/check-ins`, { ...options, method: "POST", body, login: session.lid }));
}

export async function undoCheckIn(session: Session, eventId: string, checkInId: string, options: WorkerOptions = {}): Promise<Outcome<{ removed: boolean; snapshot: Snapshot }>> {
  if (closed(session, eventId)) return refuse("not_found");
  if (!UUID.test(checkInId)) return refuse("invalid");
  return settle(await callWorker<{ removed: boolean; snapshot: Snapshot }>(`${eventPath(eventId)}/check-ins/${checkInId}`, { ...options, method: "DELETE", login: session.lid }));
}
