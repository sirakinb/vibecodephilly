"use server";

import { redirect } from "next/navigation";
import { currentSession, endSession, startSession } from "@/lib/admin/auth";
import { checkInGuest, findByEmail, guestInsights, signIn, undoCheckIn, type Outcome, type Refusal, type WalkIn } from "@/lib/admin/portal";
import { callerIp } from "@/lib/door/request";
import type { Insights, Snapshot } from "@/lib/door/types";

// Every action here checks the session itself. Being rendered on a signed-in page is
// not permission: these can be called by anyone who can send the request.

export type LoginState = { message: string } | null;

export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const passcode = formData.get("passcode");
  const result = await signIn(typeof passcode === "string" ? passcode : "", await callerIp());
  if (!result.ok) {
    if (result.reason === "busy") return { message: "Too many tries. Wait 15 minutes, then try again." };
    if (result.reason === "unavailable") return { message: "We can’t reach the guest list right now. Try again in a moment." };
    return { message: "That passcode didn’t work. Check it and try again." };
  }
  if (!(await startSession(result.login))) return { message: "Sign-in isn’t set up on this site yet (ADMIN_SESSION_SECRET is missing)." };
  redirect(result.login.role === "event" && result.login.eventId ? `/admin/events/${result.login.eventId}` : "/admin");
}

export async function logout(): Promise<void> {
  await endSession();
  redirect("/admin/login");
}

export type StaffResult<T> = { ok: true; data: T } | { ok: false; reason: Refusal };

// Runs one portal call for the signed-in session. A login that has been revoked is
// signed out here, so the next page load goes to the sign-in page.
async function act<T>(run: (session: NonNullable<Awaited<ReturnType<typeof currentSession>>>) => Promise<Outcome<T>>): Promise<StaffResult<T>> {
  const session = await currentSession();
  if (!session) return { ok: false, reason: "login" };
  const result = await run(session);
  if (!result.ok && result.reason === "login") await endSession();
  return result;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

export async function staffCheckIn(eventId: string, checkInId: string, registrationId: string): Promise<StaffResult<{ created: boolean; snapshot: Snapshot }>> {
  return act((session) => checkInGuest(session, text(eventId), text(checkInId), { registrationId: text(registrationId) }));
}

export async function staffWalkIn(eventId: string, checkInId: string, walkIn: WalkIn): Promise<StaffResult<{ created: boolean; snapshot: Snapshot }>> {
  const guest = walkIn && typeof walkIn === "object" ? walkIn : { name: "" };
  return act((session) => checkInGuest(session, text(eventId), text(checkInId), { walkIn: { name: text(guest.name), email: text(guest.email), partySize: guest.partySize } }));
}

export async function staffUndo(eventId: string, checkInId: string): Promise<StaffResult<{ removed: boolean; snapshot: Snapshot }>> {
  return act((session) => undoCheckIn(session, text(eventId), text(checkInId)));
}

export async function staffFind(eventId: string, email: string): Promise<StaffResult<{ ids: string[] }>> {
  return act(async (session) => {
    const found = await findByEmail(session, text(eventId), text(email));
    return found.ok ? { ok: true, data: { ids: found.data.ids } } : found;
  });
}

export async function staffInsights(eventId: string, id: string): Promise<StaffResult<{ name: string; insights: Insights | null }>> {
  return act(async (session) => {
    const found = await guestInsights(session, text(eventId), text(id));
    return found.ok ? { ok: true, data: { name: found.data.name, insights: found.data.insights } } : found;
  });
}
