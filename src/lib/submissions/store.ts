// Saves submissions by calling the submissions Worker (worker/index.ts), which holds
// the D1 binding and does the write. The site never talks to the database itself.
import { randomUUID } from "node:crypto";
import type { Submission } from "./schema";

export type StoreConfig = { url: string; token: string };

export type StoreOptions = {
  fetch?: typeof fetch;
  attempts?: number;
  timeoutMs?: number;
  // Wait before each retry; the default backs off 200ms, then 600ms.
  backoffMs?: (attempt: number) => number;
};

export type SaveResult =
  // `duplicate` means an identical submission was already stored; `id` is that row.
  | { ok: true; id: string; duplicate: boolean }
  | { ok: false; error: string };

class StoreError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

// Returns null unless both variables are set and the address is safe to send the token
// to (https, or a local Worker during development), so a half-configured deployment
// fails closed.
export function storeConfigFromEnv(env: Record<string, string | undefined> = process.env): StoreConfig | null {
  const token = env.SUBMISSIONS_API_TOKEN?.trim();
  const raw = env.SUBMISSIONS_API_URL?.trim();
  if (!token || !raw) return null;
  try {
    const url = new URL(raw);
    const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    return url.protocol === "https:" || local ? { url: url.origin, token } : null;
  } catch {
    return null;
  }
}

async function attempt(config: StoreConfig, body: string, doFetch: typeof fetch, timeoutMs: number) {
  let res: Response;
  try {
    res = await doFetch(`${config.url}/submissions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Network failure or timeout. The write may or may not have landed.
    throw new StoreError(`request failed: ${err instanceof Error ? err.name : "unknown error"}`, true);
  }

  const result = (await res.json().catch(() => null)) as { ok?: unknown; id?: unknown; duplicate?: unknown; error?: unknown } | null;
  if (!res.ok) {
    const detail = typeof result?.error === "string" ? result.error.slice(0, 200) : "";
    throw new StoreError(`HTTP ${res.status} ${detail}`.trim(), res.status === 429 || res.status >= 500);
  }
  // A 2xx we could not read (cut off mid-body) says nothing about the write, so retry.
  if (!result) throw new StoreError("unreadable response", true);
  if (result.ok !== true || typeof result.id !== "string" || !result.id) throw new StoreError("the Worker did not confirm the stored row", false);
  return { id: result.id, duplicate: result.duplicate === true };
}

// Saves a validated submission. Never throws: `ok` is true only when the Worker returned
// the stored row, so callers must treat anything else as not saved. Safe to retry, since
// the Worker stores an identical submission once.
export async function saveSubmission(
  submission: Submission,
  submittedAt: string,
  deps: { config?: StoreConfig | null; options?: StoreOptions } = {},
): Promise<SaveResult> {
  try {
    const config = deps.config === undefined ? storeConfigFromEnv() : deps.config;
    if (!config) return { ok: false, error: "submissions store is not configured (SUBMISSIONS_API_URL, SUBMISSIONS_API_TOKEN)" };

    const { fetch: doFetch = fetch, attempts = 3, timeoutMs = 5000, backoffMs = (n: number) => 200 * 3 ** (n - 1) } = deps.options ?? {};
    const body = JSON.stringify({ id: randomUUID(), submittedAt, ...submission });
    for (let n = 1; ; n++) {
      try {
        return { ok: true, ...(await attempt(config, body, doFetch, timeoutMs)) };
      } catch (err) {
        const error = err instanceof StoreError ? err : new StoreError("unexpected client error", false);
        if (!error.retryable || n >= attempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, backoffMs(n)));
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "unknown error" };
  }
}
