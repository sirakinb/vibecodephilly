// Resend, for the email tools (worker/mcp-email.ts): lists, broadcasts and single
// emails. The scheduled sync of who is on the list is separate (worker/sync-resend.ts)
// and is the only thing that adds, changes or deletes a contact.
//
// Resend calls a list a "segment" (older pages say "audience"). A contact belongs to
// the account, and a list is a group of contacts. "General" holds everyone.
import { clock, type Env } from "./http";
import { SyncFailure, call } from "./sync-shared";
import { RESEND_AUDIENCE } from "./sync-resend";

const API = "https://api.resend.com";
// Resend allows two requests a second.
export const PACE_MS = 550;
export const GENERAL_LIST = RESEND_AUDIENCE;
// Emails go out from the community's own address, on the domain verified in Resend.
export const SENDER_DOMAIN = "vibecodephl.com";
export const DEFAULT_FROM = `Vibe Code PHL <hello@${SENDER_DOMAIN}>`;
export const DEFAULT_REPLY_TO = `hello@${SENDER_DOMAIN}`;
// Ids are put into the address of a call, so only the shape Resend makes is let through.
export const RESEND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A call Resend answered with a refusal. `status` lets a tool say something more useful
// than the code, such as "no list has that id" for a 404.
export class ResendRefusal extends SyncFailure {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type Refusal = { name?: unknown; message?: unknown };

// One call. A reply of "too many requests" is waited out and tried again. Resend's own
// sentence is passed on for a request it refused (a missing field, a sender it does not
// know), because that is what tells the caller how to put it right.
export async function resend<T>(env: Env, what: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  if (!env.RESEND_API_KEY) throw new SyncFailure("Email is not set up: RESEND_API_KEY is not set on the Worker.");
  for (let attempt = 1; ; attempt++) {
    const reply = await call<T & Refusal>(`resend ${what}`, `${API}${path}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "User-Agent": "vibecodephilly-worker/1.0" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (reply.status === 429 && attempt < 3) {
      await clock.sleep(PACE_MS * 2);
      continue;
    }
    if (reply.ok && reply.data !== null) return reply.data;
    const said = typeof reply.data?.message === "string" ? reply.data.message.replace(/\s+/g, " ").slice(0, 200) : "";
    if (reply.status === 429) throw new ResendRefusal("Resend is being called too often right now. Wait a minute, then try again.", 429);
    if (reply.status === 401 || reply.status === 403) throw new ResendRefusal(`Resend refused the Worker's key (${what}, HTTP ${reply.status}). The key may be restricted to sending, or may have been replaced.`, reply.status);
    if (reply.status === 404) throw new ResendRefusal(`Resend has nothing with that id (${what}).`, 404);
    if (reply.status >= 400 && reply.status < 500) throw new ResendRefusal(`Resend refused this (${what}): ${said || `HTTP ${reply.status}`}`, reply.status);
    throw new ResendRefusal(`Resend did not answer properly (${what}, HTTP ${reply.status}). Nothing is known to have changed.`, reply.status);
  }
}

type Page<T> = { data?: T[]; has_more?: boolean };

// Every item of a list that comes a page at a time, up to `maxPages` pages of 100.
// `complete` is false when there was more than that.
export async function resendAll<T extends { id?: unknown }>(env: Env, what: string, path: string, maxPages = 30): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    if (page) await clock.sleep(PACE_MS);
    const joiner = path.includes("?") ? "&" : "?";
    const reply: Page<T> = await resend<Page<T>>(env, what, `${path}${joiner}limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`);
    if (!Array.isArray(reply.data)) throw new SyncFailure(`Resend's reply was not in the expected shape (${what}).`);
    items.push(...reply.data);
    const last = reply.data.at(-1)?.id;
    if (!reply.has_more || typeof last !== "string") return { items, complete: true };
    after = last;
  }
  return { items, complete: false };
}

// Resend writes dates as "2026-03-21 10:00:00.991919+00". Given back as ISO when readable.
export function resendDate(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const ms = Date.parse(v.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(ms) ? v.slice(0, 40) : new Date(ms).toISOString();
}
