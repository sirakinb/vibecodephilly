// The master portal's side of the Worker: the CRM screens. Everything here is for the
// `master` role only. worker/admin.ts has already looked the login up in the database
// and hands it over; this file refuses any other role before doing anything else, so a
// door login can reach none of it whatever the website sends.
//
//   GET  /admin/crm/people                      a page of people (search, filters, sort)
//   GET  /admin/crm/people/options              what the filters can choose from
//   GET  /admin/crm/people/:id                  one person and their whole history
//   POST /admin/crm/people/:id/name             correct their name
//   POST /admin/crm/people/:id/notes            add a note
//   POST /admin/crm/people/:id/tags             add or remove a tag
//   POST /admin/crm/people/:id/unsubscribe      take them off the email list
//   POST /admin/crm/people/:id/merge            make this and another record one
//   POST /admin/crm/people/:id/delete           delete them, here and in Resend
//   GET  /admin/crm/events                      every event with its counts
//   POST /admin/crm/events                      make an event by hand
//   GET  /admin/crm/events/:event               one event with its counts
//   POST /admin/crm/events/:event/check-in      open or close public check-in
//   GET  /admin/crm/alerts                      sync sources that need attention
//   GET  /admin/crm/sync                        sync health and recent runs
//   POST /admin/crm/sync/:source                run one source now
//   GET  /admin/crm/activity                    the audit trail
//   GET  /admin/crm/submissions                 recent website forms
import type { Role } from "../src/lib/door/rules";
import { addNote, audit, changeTag, createEvent, deletePerson, getEventDetail, getPerson, listAudit, listEventsDetailed, listPeople, listSubmissions, mergeTwo, peopleOptions, renamePerson, setCheckIn, unsubscribePerson, type Actor, type Done } from "./crm";
import { invalid, notFound, readObject, reply, type Env } from "./http";
import { SOURCES, healthReport, recentRuns, runSource, syncAlerts } from "./sync";
import type { SourceName } from "./sync-shared";

type Login = { id: string; label: string; role: Role; eventId: string | null };

const wrongMethod = () => reply(405, { ok: false, error: "method not allowed" });
const forbidden = () => reply(403, { ok: false, error: "forbidden" });

// Turns the outcome of a change into a reply. The message is a short sentence, safe to
// show, that never quotes what was typed.
function done<T extends object>(result: Done<T>): Response {
  if (result.ok) return reply(200, result);
  return reply(result.problem === "not_found" ? 404 : result.problem === "invalid" ? 400 : 409, { ok: false, error: result.message.slice(0, 100) });
}

const flag = (url: URL, name: string) => url.searchParams.get(name) === "1";
const text = (url: URL, name: string) => url.searchParams.get(name)?.slice(0, 300) || undefined;
const number = (url: URL, name: string) => {
  const value = Number(url.searchParams.get(name));
  return Number.isFinite(value) ? value : undefined;
};

export async function crm(request: Request, env: Env, parts: string[], login: Login): Promise<Response> {
  if (login.role !== "master") return forbidden();
  const db = env.DB;
  const { method } = request;
  const url = new URL(request.url);
  const actor: Actor = { kind: "login", id: login.id, label: login.label, via: "portal" };
  const [area, id, action, ...rest] = parts;
  if (rest.length) return notFound();
  const body = async () => (method === "POST" ? await readObject(request) : null);

  if (area === "people") {
    if (!id) {
      if (method !== "GET") return wrongMethod();
      const found = await listPeople(db, {
        q: text(url, "q"),
        status: text(url, "status"),
        attended: flag(url, "attended"),
        returning: flag(url, "returning"),
        event: text(url, "event"),
        eventMode: text(url, "eventMode"),
        form: text(url, "form"),
        tag: text(url, "tag"),
        sort: text(url, "sort"),
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: number(url, "limit"),
      });
      // `after` is for callers that cut a page short (worker/mcp.ts). The portal never does.
      const { people, next, previous, total, totalCapped, sort } = found;
      return reply(200, { ok: true, people, next, previous, total, totalCapped, sort });
    }
    if (id === "options" && !action) return method === "GET" ? reply(200, { ok: true, ...(await peopleOptions(db)) }) : wrongMethod();
    if (!action) {
      if (method !== "GET") return wrongMethod();
      const record = await getPerson(db, id);
      return record ? reply(200, { ok: true, ...record }) : notFound();
    }
    if (method !== "POST") return wrongMethod();
    const input = await body();
    if (!input) return invalid();
    if (action === "name") return done(await renamePerson(db, actor, id, input.name));
    if (action === "notes") return done(await addNote(db, actor, id, input.body));
    if (action === "tags") return done(await changeTag(db, actor, id, input.tag, input.remove === true ? "remove" : "add"));
    if (action === "unsubscribe") return done(await unsubscribePerson(db, actor, id));
    if (action === "merge") return done(await mergeTwo(db, actor, id, input.otherId));
    if (action === "delete") return input.confirm === true ? done(await deletePerson(db, actor, id)) : invalid();
    return notFound();
  }

  if (area === "events") {
    if (!id) {
      if (method === "GET") return reply(200, { ok: true, ...(await listEventsDetailed(db, { when: text(url, "when"), limit: number(url, "limit"), offset: number(url, "offset") })) });
      if (method !== "POST") return wrongMethod();
      const input = await body();
      return input ? done(await createEvent(db, actor, input)) : invalid();
    }
    if (!action) {
      if (method !== "GET") return wrongMethod();
      const event = await getEventDetail(db, id);
      return event ? reply(200, { ok: true, event }) : notFound();
    }
    if (action !== "check-in") return notFound();
    if (method !== "POST") return wrongMethod();
    const input = await body();
    return input ? done(await setCheckIn(db, actor, id, input.mode)) : invalid();
  }

  if (area === "sync") {
    if (action) return notFound();
    if (!id) {
      if (method !== "GET") return wrongMethod();
      const [health, runs] = await Promise.all([healthReport(db), recentRuns(db, null, 30)]);
      return reply(200, { ok: true, ...health, runs });
    }
    if (!(SOURCES as readonly string[]).includes(id)) return notFound();
    if (method !== "POST") return wrongMethod();
    const run = await runSource(env, id as SourceName, { startedBy: "manual", force: true });
    // Already running, from the cron or another request.
    if (!run) return reply(409, { ok: false, error: "already running" });
    await db.batch([audit(db, actor, { action: "sync.run", detail: { source: id, ok: run.ok } })]);
    return reply(200, { ok: true, run });
  }

  if (area === "alerts" && !id) return method === "GET" ? reply(200, { ok: true, alerts: await syncAlerts(db) }) : wrongMethod();
  if (area === "activity" && !id) return method === "GET" ? reply(200, { ok: true, ...(await listAudit(db, { cursor: url.searchParams.get("cursor") ?? undefined, limit: number(url, "limit") })) }) : wrongMethod();
  if (area === "submissions" && !id) {
    if (method !== "GET") return wrongMethod();
    const { submissions, next } = await listSubmissions(db, { kind: text(url, "kind"), interest: url.searchParams.get("interest") ?? undefined, cursor: url.searchParams.get("cursor") ?? undefined, limit: number(url, "limit") });
    return reply(200, { ok: true, submissions, next });
  }
  return notFound();
}
