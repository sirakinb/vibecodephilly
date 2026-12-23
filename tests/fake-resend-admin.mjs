// A stand-in for the parts of Resend the email tools use (worker/mcp-email.ts): lists
// (which Resend calls segments), who is on them, broadcasts, single emails and domains.
// The sync's own calls, under /audiences, are in tests/fakes.mjs. Everyone is made up.
import { json } from "./helpers.mjs";

export const RESEND_KEY = "re_test_key_one";
export const GENERAL = "d64d6ca4-f374-454d-adda-7a8acfd85ab0";

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

//   contacts: [{ id, email, first_name, last_name, unsubscribed }]  everyone is on General
export function fakeResendAdmin(contacts = []) {
  const state = {
    contacts: new Map(contacts.map((c) => [c.id, { first_name: null, last_name: null, unsubscribed: false, created_at: "2026-03-21 10:00:00.991919+00", ...c }])),
    // list id -> { id, name, created_at, members: [contact ids] }
    lists: new Map([[GENERAL, { id: GENERAL, name: "General", created_at: "2026-01-01 10:00:00.000000+00", members: contacts.map((c) => c.id) }]]),
    broadcasts: new Map(),
    emails: [],
    calls: [],
    // `fail.path` (a RegExp) makes matching calls answer with `fail.status`.
    fail: null,
    limitNext: 0,
  };
  const page = (all, url) => {
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const after = url.searchParams.get("after");
    const from = after ? all.findIndex((item) => item.id === after) + 1 : 0;
    return json(200, { object: "list", has_more: from + limit < all.length, data: all.slice(from, from + limit) });
  };
  const missing = (what) => json(404, { statusCode: 404, name: "not_found", message: `${what} not found` });
  const invalid = (message) => json(422, { statusCode: 422, name: "validation_error", message });

  const handlers = {
    "api.resend.com": async (url, init) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body) : null;
      const path = url.pathname;
      state.calls.push({ method, path, body });
      if (new Headers(init.headers).get("Authorization") !== `Bearer ${RESEND_KEY}`) return json(401, { statusCode: 401, name: "missing_api_key", message: "Missing API key" });
      if (state.limitNext > 0) {
        state.limitNext--;
        return json(429, { statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests" });
      }
      if (state.fail && state.fail.path.test(`${method} ${path}`)) return json(state.fail.status, { statusCode: state.fail.status, name: "application_error", message: "Something went wrong" });

      if (path === "/domains" && method === "GET") return json(200, { object: "list", has_more: false, data: [{ id: uuid(), name: "vibecodephl.com", status: "verified", capabilities: { sending: "enabled", receiving: "disabled" } }] });

      let m;
      if (path === "/segments") {
        if (method === "GET") return page([...state.lists.values()].map((list) => ({ id: list.id, name: list.name, created_at: list.created_at })), url);
        if (method === "POST") {
          if (typeof body?.name !== "string" || !body.name) return invalid("Missing `name` field.");
          const list = { id: uuid(), name: body.name, created_at: "2026-12-22 10:00:00.000000+00", members: [] };
          state.lists.set(list.id, list);
          return json(201, { object: "segment", id: list.id, name: list.name });
        }
      }
      if ((m = /^\/segments\/([^/]+)$/.exec(path))) {
        const list = state.lists.get(m[1]);
        if (!list) return missing("Segment");
        if (method === "GET") return json(200, { object: "segment", id: list.id, name: list.name, created_at: list.created_at });
        if (method === "DELETE") {
          state.lists.delete(list.id);
          return json(200, { object: "segment", id: list.id, deleted: true });
        }
      }
      if ((m = /^\/segments\/([^/]+)\/contacts$/.exec(path)) && method === "GET") {
        const list = state.lists.get(m[1]);
        if (!list) return missing("Segment");
        return page(list.members.map((id) => state.contacts.get(id)).filter(Boolean), url);
      }
      if ((m = /^\/contacts\/([^/]+)\/segments\/([^/]+)$/.exec(path))) {
        const contact = state.contacts.get(decodeURIComponent(m[1]));
        const list = state.lists.get(m[2]);
        if (!contact) return missing("Contact");
        if (!list) return missing("Segment");
        if (method === "POST") {
          if (!list.members.includes(contact.id)) list.members.push(contact.id);
          return json(200, { id: list.id });
        }
        if (method === "DELETE") {
          if (!list.members.includes(contact.id)) return missing("Contact");
          list.members = list.members.filter((id) => id !== contact.id);
          return json(200, { object: "contact_segment", id: contact.id, audienceId: list.id, deleted: true });
        }
      }

      if (path === "/broadcasts") {
        // A list row is the short form: no content, subject or sender.
        if (method === "GET") return page([...state.broadcasts.values()].reverse().map((b) => ({ id: b.id, name: b.name, audience_id: b.audience_id, segment_id: b.segment_id, status: b.status, created_at: b.created_at, scheduled_at: b.scheduled_at, sent_at: b.sent_at })), url);
        if (method === "POST") {
          if (!body?.from || !body?.subject) return invalid("Missing `from` or `subject` field.");
          if (!state.lists.has(body.segment_id)) return invalid("The `segment_id` does not exist.");
          if (body.send) return invalid("This fake never sends on create.");
          const made = { id: uuid(), name: body.name ?? null, audience_id: body.segment_id, segment_id: body.segment_id, from: body.from, subject: body.subject, reply_to: body.reply_to ?? null, preview_text: null, html: body.html ?? null, text: body.text ?? null, status: "draft", created_at: "2026-12-22 10:00:00.000000+00", scheduled_at: null, sent_at: null };
          state.broadcasts.set(made.id, made);
          return json(201, { object: "broadcast", id: made.id });
        }
      }
      if ((m = /^\/broadcasts\/([^/]+)(\/send)?$/.exec(path))) {
        const broadcast = state.broadcasts.get(m[1]);
        if (!broadcast) return missing("Broadcast");
        if (m[2] && method === "POST") {
          if (broadcast.status !== "draft") return invalid("Broadcast has already been sent.");
          Object.assign(broadcast, body?.scheduled_at ? { status: "scheduled", scheduled_at: body.scheduled_at } : { status: "sent", sent_at: "2026-12-22 11:00:00.000000+00" });
          return json(200, { id: broadcast.id });
        }
        if (method === "GET") return json(200, { object: "broadcast", ...broadcast });
        if (method === "PATCH") {
          Object.assign(broadcast, body, body.segment_id ? { audience_id: body.segment_id } : {});
          return json(200, { object: "broadcast", id: broadcast.id });
        }
        if (method === "DELETE") {
          if (broadcast.status !== "draft" && broadcast.status !== "scheduled") return invalid("Only draft or scheduled broadcasts can be deleted.");
          state.broadcasts.delete(broadcast.id);
          return json(200, { object: "broadcast", id: broadcast.id, deleted: true });
        }
      }

      if (path === "/emails") {
        if (method === "GET") return page([...state.emails].reverse().map((e) => ({ id: e.id, to: e.to, from: e.from, subject: e.subject, reply_to: e.reply_to, created_at: e.created_at, last_event: e.last_event, scheduled_at: e.scheduled_at })), url);
        if (method === "POST") {
          const to = [].concat(body?.to ?? []);
          if (!body?.from || !body?.subject || to.length === 0) return invalid("Missing `from`, `to` or `subject` field.");
          if (!/@vibecodephl\.com>?$/.test(body.from)) return json(403, { statusCode: 403, name: "validation_error", message: "The domain is not verified." });
          const made = { id: uuid(), to, from: body.from, subject: body.subject, html: body.html ?? null, text: body.text ?? null, reply_to: [].concat(body.reply_to ?? []), created_at: "2026-12-22 10:00:00.000000+00", last_event: body.scheduled_at ? "scheduled" : "delivered", scheduled_at: body.scheduled_at ?? null };
          state.emails.push(made);
          return json(200, { id: made.id });
        }
      }
      if ((m = /^\/emails\/([^/]+)(\/cancel)?$/.exec(path))) {
        const email = state.emails.find((e) => e.id === m[1]);
        if (!email) return missing("Email");
        if (m[2] && method === "POST") {
          email.last_event = "canceled";
          return json(200, { object: "email", id: email.id });
        }
        if (method === "GET") return json(200, { object: "email", ...email });
      }
      return json(405, { statusCode: 405, name: "method_not_allowed", message: "Method not allowed" });
    },
  };
  return { state, handlers };
}
