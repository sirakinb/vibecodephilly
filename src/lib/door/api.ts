// Calls the Worker (worker/index.ts) from the website's server code. The Worker holds
// the database; the site never talks to it directly, and the browser never sees this
// address or its secret. Same shape as src/lib/submissions/store.ts: a timeout, a few
// retries, and a result instead of a throw.
import { storeConfigFromEnv, type StoreConfig } from "../submissions/store";

export type WorkerOptions = {
  method?: "GET" | "POST" | "DELETE";
  body?: object;
  // The admin login this request acts for. The Worker looks it up and applies its scope.
  login?: string;
  config?: StoreConfig | null;
  fetch?: typeof fetch;
  attempts?: number;
  timeoutMs?: number;
  backoffMs?: (attempt: number) => number;
};

export type WorkerReply<T> =
  | { ok: true; status: number; data: T }
  // `status` is 0 when the Worker could not be reached or is not configured.
  | { ok: false; status: number; error: string };

// Every door and admin request is safe to repeat (a check-in carries its own id, so a
// second delivery lands on the same row), which is what makes retrying sound.
export async function callWorker<T>(path: string, options: WorkerOptions = {}): Promise<WorkerReply<T>> {
  const config = options.config === undefined ? storeConfigFromEnv() : options.config;
  if (!config) return { ok: false, status: 0, error: "not configured" };
  const { method = "GET", body, login, fetch: doFetch = fetch, attempts = 3, timeoutMs = 5000, backoffMs = (n: number) => 150 * 3 ** (n - 1) } = options;

  let last: WorkerReply<T> = { ok: false, status: 0, error: "unreachable" };
  for (let n = 1; n <= attempts; n++) {
    if (n > 1) await new Promise((resolve) => setTimeout(resolve, backoffMs(n - 1)));
    try {
      const res = await doFetch(`${config.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(login ? { "X-Admin-Login": login } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = (await res.json().catch(() => null)) as (T & { ok?: unknown; error?: unknown }) | null;
      if (res.ok && data?.ok === true) return { ok: true, status: res.status, data };
      last = { ok: false, status: res.ok ? 502 : res.status, error: typeof data?.error === "string" ? data.error.slice(0, 100) : "unreadable response" };
      // The Worker understood and said no. Asking again will not change its answer.
      if (!res.ok && res.status < 500) return last;
    } catch {
      // Network failure or timeout. The request may or may not have landed.
      last = { ok: false, status: 0, error: "unreachable" };
    }
  }
  return last;
}
