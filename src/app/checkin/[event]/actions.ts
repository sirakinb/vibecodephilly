"use server";

import { guestCheckIn, saveBirthday, type DoorInput, type DoorResult } from "@/lib/door/checkin";
import { callerIp } from "@/lib/door/request";

// The guest check-in page calls these. Anyone can, so nothing typed is trusted: the
// checks live in src/lib/door/checkin.ts and again in the Worker.
export async function checkIn(eventId: string, input: DoorInput): Promise<DoorResult> {
  if (typeof eventId !== "string" || !input || typeof input !== "object") return { state: "invalid", message: "Check what you typed and try again." };
  const by = input.by;
  if (by !== "email" && by !== "name" && by !== "walk_in") return { state: "invalid", message: "Check what you typed and try again." };
  return guestCheckIn(eventId, input, await callerIp());
}

export async function addBirthday(eventId: string, checkInId: string, month: number, day: number): Promise<{ ok: boolean }> {
  if (typeof eventId !== "string" || typeof checkInId !== "string") return { ok: false };
  return saveBirthday(eventId, checkInId, month, day);
}
