// The admin session: who is signed in, kept in a cookie the server signs. Nothing here
// touches the network or the database; the Worker separately checks on every request
// that the login still exists and has not been revoked.
import { createHmac, timingSafeEqual } from "node:crypto";
import { EVENT_ID, isRole, type Role } from "../door/rules";

export type Session = {
  // The admin login's id.
  lid: string;
  label: string;
  role: Role;
  // The one event an `event` login is for; null for the other roles.
  event: string | null;
  // When the session ends, in milliseconds since 1970.
  exp: number;
};

export const SESSION_COOKIE = "vcp_admin";
// Long enough for setup, the event and the tidy-up after.
export const SESSION_MS = 12 * 60 * 60_000;

// The signing secret, or null unless it is set and long enough to be one. Without it
// nobody can sign in, and no cookie is accepted.
export function sessionSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.ADMIN_SESSION_SECRET?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

const sign = (payload: string, secret: string) => createHmac("sha512", secret).update(`v1.${payload}`).digest();

export function signSession(session: Session, secret: string): string {
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  return `v1.${payload}.${sign(payload, secret).toString("base64url")}`;
}

// The session a cookie holds, or null when it was not signed by this server, has been
// altered, has expired, or does not describe a login that could exist.
export function readSession(token: string | undefined, secret: string | null, now = Date.now()): Session | null {
  if (!token || !secret || token.length > 2000) return null;
  const [version, payload, signature, ...extra] = token.split(".");
  if (version !== "v1" || !payload || !signature || extra.length) return null;

  const expected = sign(payload, secret);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { lid, label, role, event, exp } = value as Record<string, unknown>;
  if (typeof lid !== "string" || !/^[a-z0-9]{8,40}$/.test(lid) || typeof label !== "string" || !isRole(role)) return null;
  if (role === "event" ? typeof event !== "string" || !EVENT_ID.test(event) : event !== null) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= now || exp > now + SESSION_MS) return null;
  return { lid, label, role, event: (event as string | null) ?? null, exp };
}

// Whether a session may open an event. The Worker enforces the same rule from the
// database; this is the first of the two checks.
export const canOpen = (session: Session, eventId: string) => session.role !== "event" || session.event === eventId;
