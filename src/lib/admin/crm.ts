// The CRM, as the website's server runs it: People, a person's record, events, sync
// health and the audit trail. Every function takes the signed-in session and refuses
// anything but the master role before asking the Worker, which checks again against
// the database (worker/crm-http.ts). Never throws.
import type { AuditEntry, EventDetail, PersonRecord, PersonSummary, SubmissionSummary } from "../../../worker/crm";
import { callWorker, type WorkerOptions, type WorkerReply } from "../door/api";
import { EVENT_ID, UUID, cleanName } from "../door/rules";
import { isCheckInMode, type CheckInMode } from "../door/window";
import { isCut, isKind } from "./forms";
import type { Session } from "./session";

export type { AuditEntry, EventDetail, PersonRecord, PersonSummary, SubmissionSummary, TimelineEntry } from "../../../worker/crm";

export type CrmRefusal =
  // The login no longer exists or was revoked: sign in again.
  | "login"
  // Not the master role. Shown as not found.
  | "forbidden"
  | "not_found"
  // What was sent is not acceptable. `message` says why, in a sentence safe to show.
  | "invalid"
  // It cannot be done as things stand (nothing to unsubscribe, already merged).
  | "conflict"
  // The Worker could not be reached or failed. Nothing is known to have changed.
  | "unavailable";

export type CrmOutcome<T> = { ok: true; data: T } | { ok: false; reason: CrmRefusal; message?: string };

function settle<T>(reply: WorkerReply<T>): CrmOutcome<T> {
  if (reply.ok) return { ok: true, data: reply.data };
  if (reply.status === 403) return { ok: false, reason: reply.error === "login required" ? "login" : "forbidden" };
  if (reply.status === 404) return { ok: false, reason: "not_found" };
  if (reply.status === 400) return { ok: false, reason: "invalid", message: reply.error };
  if (reply.status === 409) return { ok: false, reason: "conflict", message: reply.error };
  return { ok: false, reason: "unavailable" };
}

const refuse = (reason: CrmRefusal, message?: string) => ({ ok: false as const, reason, message });

// The one gate every call goes through. A door login is told nothing: not even that
// there is something here.
async function ask<T>(session: Session, path: string, options: WorkerOptions = {}): Promise<CrmOutcome<T>> {
  if (session.role !== "master") return refuse("forbidden");
  return settle(await callWorker<T>(`/admin/crm${path}`, { ...options, login: session.lid }));
}

export type PeopleFilters = {
  q?: string;
  status?: string;
  attended?: boolean;
  returning?: boolean;
  event?: string;
  eventMode?: string;
  form?: string;
  tag?: string;
  sort?: string;
  cursor?: string;
};

export type PeoplePage = { people: PersonSummary[]; next: string | null; previous: string | null; total: number; totalCapped: boolean; sort: string };
export type PeopleOptions = { events: { id: string; title: string; startsAt: string | null }[]; forms: { kind: string; label: string }[]; tags: { tag: string; people: number }[] };

// The filters as a query string, for the Worker and for links between pages.
export function peopleQuery(filters: PeopleFilters): string {
  const params = new URLSearchParams();
  for (const key of ["q", "status", "event", "eventMode", "form", "tag", "sort", "cursor"] as const) {
    const value = filters[key]?.trim();
    if (value) params.set(key, value.slice(0, 300));
  }
  if (filters.attended) params.set("attended", "1");
  if (filters.returning) params.set("returning", "1");
  const text = params.toString();
  return text ? `?${text}` : "";
}

export const listPeople = (session: Session, filters: PeopleFilters = {}, options: WorkerOptions = {}) => ask<PeoplePage>(session, `/people${peopleQuery(filters)}`, options);
export const peopleOptions = (session: Session, options: WorkerOptions = {}) => ask<PeopleOptions>(session, "/people/options", options);

export async function loadPerson(session: Session, id: string, options: WorkerOptions = {}): Promise<CrmOutcome<PersonRecord>> {
  if (session.role !== "master") return refuse("forbidden");
  if (!UUID.test(id)) return refuse("not_found");
  return ask<PersonRecord>(session, `/people/${id}`, options);
}

// One change to one person. The id is checked here so nothing odd reaches a path.
async function change<T>(session: Session, id: string, action: string, body: object, options: WorkerOptions): Promise<CrmOutcome<T>> {
  if (session.role !== "master") return refuse("forbidden");
  if (!UUID.test(id)) return refuse("not_found");
  // One attempt for a change: a retry after a timeout could add a note twice.
  return ask<T>(session, `/people/${id}/${action}`, { attempts: 1, ...options, method: "POST", body });
}

export async function renamePerson(session: Session, id: string, name: string, options: WorkerOptions = {}) {
  if (session.role === "master" && !cleanName(name)) return refuse("invalid", "A name must be 1 to 200 characters.");
  return change<{ personId: string; name: string }>(session, id, "name", { name }, options);
}

export async function addNote(session: Session, id: string, body: string, options: WorkerOptions = {}) {
  if (session.role === "master" && (!body.trim() || body.length > 4000)) return refuse("invalid", "A note must be 1 to 4,000 characters.");
  return change<{ personId: string; noteId: string }>(session, id, "notes", { body }, options);
}

export const changeTag = (session: Session, id: string, tag: string, remove: boolean, options: WorkerOptions = {}) => change<{ personId: string; tag: string; changed: boolean }>(session, id, "tags", { tag, remove }, options);

export const unsubscribePerson = (session: Session, id: string, options: WorkerOptions = {}) => change<{ personId: string; addresses: number; alreadyUnsubscribed: boolean }>(session, id, "unsubscribe", {}, options);

export async function mergePeople(session: Session, id: string, otherId: string, options: WorkerOptions = {}) {
  if (session.role === "master" && !UUID.test(otherId)) return refuse("not_found");
  return change<{ personId: string; mergedId: string }>(session, id, "merge", { otherId }, options);
}

// Deletes a person and everything held about them, here and in Resend.
export const deletePerson = (session: Session, id: string, options: WorkerOptions = {}) =>
  change<{ personId: string; addresses: number; registrations: number; checkIns: number; submissions: number }>(session, id, "delete", { confirm: true }, options);

export type EventsPage = { events: EventDetail[]; total: number; nextOffset: number | null };

export const listEventsDetailed = (session: Session, page: { when?: string; offset?: number } = {}, options: WorkerOptions = {}) =>
  ask<EventsPage>(session, `/events?limit=50${page.when ? `&when=${encodeURIComponent(page.when)}` : ""}${page.offset ? `&offset=${Math.max(0, Math.trunc(page.offset))}` : ""}`, options);

export type NewEvent = { title: string; startsAt: string; venue?: string };

export async function createEvent(session: Session, event: NewEvent, options: WorkerOptions = {}): Promise<CrmOutcome<{ event: EventDetail }>> {
  if (session.role !== "master") return refuse("forbidden");
  if (!cleanName(event.title)) return refuse("invalid", "An event needs a title of 1 to 200 characters.");
  if (!event.startsAt?.trim()) return refuse("invalid", "An event needs a date and a start time.");
  // One attempt: a second delivery would make a second event.
  return ask(session, "/events", { attempts: 1, ...options, method: "POST", body: { title: event.title, startsAt: event.startsAt, venue: event.venue ?? "" } });
}

export async function setCheckIn(session: Session, eventId: string, mode: CheckInMode, options: WorkerOptions = {}): Promise<CrmOutcome<{ event: EventDetail }>> {
  if (session.role !== "master") return refuse("forbidden");
  if (!EVENT_ID.test(eventId)) return refuse("not_found");
  if (!isCheckInMode(mode)) return refuse("invalid", "Choose the schedule, open or closed.");
  return ask(session, `/events/${eventId}/check-in`, { ...options, method: "POST", body: { mode } });
}

export type SyncRun = { id: string; source: string; startedBy: string; startedAt: string; finishedAt: string; ok: boolean; counts: Record<string, number>; error: string | null };
export type SyncSource = {
  source: string;
  status: "ok" | "failing" | "stale" | "waiting";
  running: boolean;
  nextDueAt: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  warning: string | null;
  lastRun: SyncRun | null;
};
export type SyncHealth = { now: string; healthy: boolean; sources: SyncSource[]; totals: Record<string, number>; runs: SyncRun[] };

export const SYNC_SOURCES = ["partiful", "eventbrite", "resend_pull", "resend_push", "people"] as const;

export type SyncAlert = { source: string; status: SyncSource["status"]; error: string | null; warning: string | null };

// What the portal shows at the top of every page when a source needs attention. A
// short wait and one try: a slow answer must not hold up the page it sits on.
export const syncAlerts = (session: Session, options: WorkerOptions = {}) => ask<{ alerts: SyncAlert[] }>(session, "/alerts", { attempts: 1, timeoutMs: 3000, ...options });

export const syncHealth = (session: Session, options: WorkerOptions = {}) => ask<SyncHealth>(session, "/sync", options);

export async function runSync(session: Session, source: string, options: WorkerOptions = {}): Promise<CrmOutcome<{ run: SyncRun }>> {
  if (session.role !== "master") return refuse("forbidden");
  if (!(SYNC_SOURCES as readonly string[]).includes(source)) return refuse("not_found");
  // A run reads from outside services, so it gets longer than a page load, and once.
  return ask(session, `/sync/${source}`, { attempts: 1, timeoutMs: 25_000, ...options, method: "POST", body: {} });
}

export const listActivity = (session: Session, cursor?: string, options: WorkerOptions = {}) => ask<{ entries: AuditEntry[]; next: string | null }>(session, `/activity${cursor ? `?cursor=${encodeURIComponent(cursor.slice(0, 600))}` : ""}`, options);

export type FormsPage = { submissions: SubmissionSummary[]; next: string | null };

// Website form entries, newest first, a page at a time: every form, or one. They are
// read from the entries themselves and not from the People list's index, so an entry
// is here the moment it is stored, before its sender shows up under People.
export async function listSubmissions(session: Session, page: { kind?: string; interest?: string; cursor?: string; limit?: number } = {}, options: WorkerOptions = {}): Promise<CrmOutcome<FormsPage>> {
  if (session.role !== "master") return refuse("forbidden");
  // A form that does not exist has no list. The Worker would answer with every form.
  if (page.kind && !isKind(page.kind)) return refuse("not_found");
  const params = new URLSearchParams({ limit: String(Math.min(50, Math.max(1, Math.trunc(page.limit ?? 25) || 25))) });
  if (page.kind) params.set("kind", page.kind);
  if (page.interest) params.set("interest", page.interest.slice(0, 120));
  if (page.cursor) params.set("cursor", page.cursor.slice(0, 600));
  return ask<FormsPage>(session, `/submissions?${params}`, options);
}

// The answers of one entry, whole. The list carries only the start of a long answer;
// the sender's own record carries all of it, so when something was cut it is read from
// there. Falls back to what the list gave if the record cannot be read.
export async function wholeAnswers(session: Session, entry: SubmissionSummary, options: WorkerOptions = {}): Promise<SubmissionSummary["answers"]> {
  if (!entry.personId || !Object.values(entry.answers).some(isCut)) return entry.answers;
  const record = await loadPerson(session, entry.personId, options);
  if (!record.ok) return entry.answers;
  const sent = Date.parse(entry.submittedAt);
  for (const item of record.data.timeline) {
    if (item.type === "submission" && item.kind === entry.kind && item.at !== null && Date.parse(item.at) === sent) return item.answers;
  }
  return entry.answers;
}
