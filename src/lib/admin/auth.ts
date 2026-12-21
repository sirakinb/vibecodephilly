// The admin session cookie, read and written through Next.js. Every admin page, action
// and route handler starts here: no valid session, no data.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { Login } from "../door/types";
import { SESSION_COOKIE, SESSION_MS, readSession, sessionSecret, signSession, type Session } from "./session";

// Sent only to /admin, only over https (plain http is allowed on a developer's own
// machine), and never readable from page scripts.
const cookie = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/admin" };

export async function currentSession(): Promise<Session | null> {
  return readSession((await cookies()).get(SESSION_COOKIE)?.value, sessionSecret());
}

// For pages: the session, or off to the sign-in page.
export async function requireSession(): Promise<Session> {
  const session = await currentSession();
  if (!session) redirect("/admin/login");
  return session;
}

// Only from a server action or route handler. False when the signing secret is not
// set, in which case nobody is signed in.
export async function startSession(login: Login): Promise<boolean> {
  const secret = sessionSecret();
  if (!secret) return false;
  const exp = Date.now() + SESSION_MS;
  const session: Session = { lid: login.id, label: login.label, role: login.role, event: login.role === "event" ? login.eventId : null, exp };
  (await cookies()).set(SESSION_COOKIE, signSession(session, secret), { ...cookie, expires: new Date(exp) });
  return true;
}

export async function endSession(): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, "", { ...cookie, maxAge: 0 });
}
