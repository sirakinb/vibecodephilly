// What every group of MCP tools shares: the shape of a tool, how its arguments are read
// and how its answer is given. The server itself is worker/mcp.ts; the tools are there
// and in worker/mcp-email.ts, worker/mcp-eventbrite.ts and worker/mcp-partiful.ts.
import type { Access } from "../src/lib/door/agent-token";
import type { Actor, Done } from "./crm";
import type { Database, Env } from "./http";
import { SyncFailure } from "./sync-shared";

// `grantId` is set when the caller is an app a teammate allowed through the web sign-in.
export type Token = { id: string; label: string; access: Access; grantId?: string };
export type Json = Record<string, unknown>;

export type Context = { env: Env; db: Database; token: Token; actor: Actor };
// `trim` names the list that may lose rows to fit, and `repage` gives the paging fields
// for carrying on after the rows that were kept, so cutting a page short skips nobody.
export type Outcome = { ok: true; result: Json; trim?: string; repage?: (kept: number) => Json } | { ok: false; message: string };
export type Tool = {
  name: string;
  title: string;
  description: string;
  access: Access;
  inputSchema: Json;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: Json, context: Context): Promise<Outcome>;
};

export const bad = (message: string): Outcome => ({ ok: false, message });
export const good = (result: Json, trim?: string, repage?: (kept: number) => Json): Outcome => ({ ok: true, result, trim, repage });
export const settle = <T extends object>(done: Done<T>, shape: (value: T) => Json): Outcome => (done.ok ? good(shape(done)) : bad(done.message));

export const str = (v: unknown, max = 300) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : undefined);
export const int = (v: unknown, min: number, max: number, fallback: number) => (typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
export const clip = (text: string | null | undefined, max: number) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : (text ?? null));

export const schema = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });
// What a tool does to the world. `openWorldHint` is true for a tool that reaches
// Resend, Eventbrite or Partiful, and false for one that only touches the database.
export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
export const OUTSIDE_READ = { ...READ, openWorldHint: true };
export const OUTSIDE_CHANGE = { ...CHANGE, openWorldHint: true };
export const PERSON_ID = { type: "string", format: "uuid", description: "The person's id, from search_people or get_person." };
export const EVENT_ID = { type: "string", description: "The event's id, a slug such as ai-holiday-soiree-2026-12-21, from list_events." };
export const CONFIRM = (what: string) => ({ type: "boolean", const: true, description: `Must be true: ${what}` });

// Runs a tool that calls an outside service. A refusal or a missing reply from the
// service becomes the tool's answer, in the short, safe words the failure was written
// with (worker/sync-shared.ts); anything else is a fault and goes up as one.
export async function outside(run: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SyncFailure) return bad(err.message);
    throw err;
  }
}
