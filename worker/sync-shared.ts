// What the sync sources share: the shape of a run's result, and one careful way to call
// an outside service.

export type SourceName = "partiful" | "eventbrite" | "resend_pull" | "resend_push" | "people";

// What a source hands back after one run. Sources are written for Cloudflare's free
// plan: each run does a small, bounded piece of work and says whether more is waiting.
export type Outcome = {
  // Nothing was due. No run is recorded.
  idle?: true;
  ok: boolean;
  // Numbers only, for the run history.
  counts: Record<string, number>;
  // Short, and never holds anyone's details.
  error?: string;
  // Something a person should look at even though the run worked. Null clears it, and
  // leaving it out keeps what was there.
  warning?: string | null;
  // The source's notes for its next run. Leaving it out keeps what was there.
  cursor?: unknown;
  // More work is waiting: run again at the next tick instead of after the usual gap.
  more?: boolean;
  // How long until the next run when nothing more is waiting.
  nextInMs?: number;
};

export type RunContext = {
  // What the source's last run left in `cursor`.
  cursor: Record<string, unknown>;
  // Asked for by hand: do the work now even if it is not due.
  force: boolean;
  now: number;
};

// A failure the run history can show as it is: the message is written here, in this
// code, and holds no personal data. `counts` is what was done before it went wrong.
export class SyncFailure extends Error {
  readonly counts: Record<string, number>;

  constructor(message: string, counts: Record<string, number> = {}) {
    super(message);
    this.counts = counts;
  }
}

// Any other error, cut down to something safe to store: no addresses, and short.
export function safeError(err: unknown): string {
  if (err instanceof SyncFailure) return err.message.slice(0, 300);
  const message = err instanceof Error ? `${err.name}: ${err.message}` : "unknown error";
  return message
    .replace(/\S+@\S+/g, "[email]")
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

export type Reply<T> = { status: number; ok: boolean; data: T | null };

// Calls a service and reads its JSON reply. An HTTP error is returned, not thrown, so
// the caller decides what it means. Only a call that got no reply at all throws.
export async function call<T>(what: string, url: string, init: RequestInit = {}): Promise<Reply<T>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new SyncFailure(`${what}: no reply (${err instanceof Error ? err.name : "error"})`);
  }
  const data = (await res.json().catch(() => null)) as T | null;
  return { status: res.status, ok: res.ok, data };
}

// The service's own short error code, when it sent one that is safe to keep: a few
// plain words, never a sentence that could quote somebody's details.
function errorCode(data: unknown): string {
  const body = (data ?? {}) as { error?: unknown; name?: unknown };
  const nested = (body.error ?? {}) as { status?: unknown; message?: unknown };
  const candidates = [typeof body.error === "string" ? body.error : null, nested.status, nested.message, body.name];
  const code = candidates.find((c): c is string => typeof c === "string" && /^[A-Za-z0-9_.: -]{1,60}$/.test(c));
  return code ? ` ${code}` : "";
}

// The reply's data, or a failure that names the call and the status.
export function expect<T>(what: string, reply: Reply<T>): T {
  if (!reply.ok || reply.data === null) throw new SyncFailure(`${what}: HTTP ${reply.status}${errorCode(reply.data)}`);
  return reply.data;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
