// The guest check-in, as the website's server runs it: check what was typed, ask the
// Worker, and turn its reply into what the guest's screen needs. Never throws, and
// never passes on anything about another guest.
import { randomUUID } from "node:crypto";
import { callWorker, type WorkerOptions } from "./api";
import { EVENT_ID, UUID, cleanEmail, cleanName, validBirthday } from "./rules";
import type { DoorEvent } from "./types";

export type DoorInput = { by: "email"; email: string } | { by: "name"; name: string } | { by: "walk_in"; name: string; email: string };

export type DoorResult =
  // Checked in. `fresh` is false when they already were. `checkInId` comes with a fresh
  // check-in only, and is what lets this guest add a birthday.
  | { state: "in"; fresh: boolean; firstName: string; partySize: number; returning: boolean; checkedInAt: string; checkInId: string | null; askBirthday: boolean }
  | { state: "not_found" }
  | { state: "invalid"; message: string }
  // Too many tries from this network for now.
  | { state: "busy" }
  // The event is not there.
  | { state: "gone" }
  // Guest check-in for this event is not open (see window.ts).
  | { state: "closed" }
  // Not saved. Safe to try again with the same answers.
  | { state: "failed" };

type Welcome = { result: "checked_in" | "already" | "not_found"; guest?: { firstName: string; partySize: number; returning: boolean }; checkedInAt?: string; checkInId?: string; askBirthday?: boolean };

// Why guests cannot check in right now: the day has not come, it is over, or a host
// has closed it. `opensAt` is when the event's day starts in Philadelphia, UTC.
export type DoorClosed = { reason: "before" | "after" | "override"; opensAt: string | null };

export async function loadDoorEvent(
  eventId: string,
  options: WorkerOptions = {},
): Promise<{ state: "open"; event: DoorEvent; guestList: boolean } | { state: "closed"; event: DoorEvent; closed: DoorClosed } | { state: "gone" } | { state: "failed" }> {
  if (!EVENT_ID.test(eventId)) return { state: "gone" };
  const reply = await callWorker<{ event: DoorEvent; guestList: boolean; checkIn?: { open?: unknown; reason?: unknown; opensAt?: unknown } }>(`/door/events/${eventId}`, options);
  if (!reply.ok) return reply.status === 404 ? { state: "gone" } : { state: "failed" };
  const { event, guestList, checkIn } = reply.data;
  // The Worker only mentions `checkIn` when it is closed.
  if (checkIn?.open === false) {
    const reason = checkIn.reason === "before" || checkIn.reason === "override" ? checkIn.reason : "after";
    return { state: "closed", event, closed: { reason, opensAt: typeof checkIn.opensAt === "string" ? checkIn.opensAt : null } };
  }
  return { state: "open", event, guestList };
}

export async function guestCheckIn(eventId: string, input: DoorInput, ip: string | null, options: WorkerOptions = {}): Promise<DoorResult> {
  if (!EVENT_ID.test(eventId)) return { state: "gone" };
  const email = input.by === "name" ? null : cleanEmail(input.email);
  const name = input.by === "email" ? null : cleanName(input.name);
  if (input.by !== "name" && !email) return { state: "invalid", message: "That email doesn’t look right. Check it and try again." };
  if (input.by !== "email" && !name) return { state: "invalid", message: "Add your name to check in." };

  // One id for every attempt of this request, so a retry cannot check anyone in twice.
  const body = { checkInId: randomUUID(), by: input.by, ip, ...(email ? { email: email.email } : {}), ...(name ? { name } : {}) };
  const reply = await callWorker<Welcome>(`/door/events/${eventId}/check-in`, { ...options, method: "POST", body });
  if (!reply.ok) {
    if (reply.status === 404) return { state: "gone" };
    if (reply.status === 403 && reply.error === "check-in closed") return { state: "closed" };
    if (reply.status === 429) return { state: "busy" };
    if (reply.status === 400) return { state: "invalid", message: "Check what you typed and try again." };
    return { state: "failed" };
  }
  const { result, guest, checkedInAt, checkInId, askBirthday } = reply.data;
  if (result === "not_found") return { state: "not_found" };
  if (!guest || typeof checkedInAt !== "string") return { state: "failed" };
  return {
    state: "in",
    fresh: result === "checked_in",
    firstName: guest.firstName,
    partySize: guest.partySize,
    returning: guest.returning,
    checkedInAt,
    checkInId: result === "checked_in" && typeof checkInId === "string" ? checkInId : null,
    askBirthday: result === "checked_in" && askBirthday === true,
  };
}

export async function saveBirthday(eventId: string, checkInId: string, month: number, day: number, options: WorkerOptions = {}): Promise<{ ok: boolean }> {
  if (!EVENT_ID.test(eventId) || !UUID.test(checkInId) || !validBirthday(month, day)) return { ok: false };
  const reply = await callWorker(`/door/events/${eventId}/birthday`, { ...options, method: "POST", body: { checkInId, month, day } });
  return { ok: reply.ok };
}
