// The rules for what the door and the admin portal accept, shared by the website and
// the Worker so both check input the same way. Nothing here touches the network.

export type Role = "master" | "events" | "event";
export const roles: readonly Role[] = ["master", "events", "event"];
export const isRole = (v: unknown): v is Role => typeof v === "string" && (roles as readonly string[]).includes(v);

// An event's id is a readable slug (see migrations/0002).
export const EVENT_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const text = (v: unknown, max: number) => (typeof v === "string" && v.length <= max * 4 ? v.replace(/\u0000/g, "").trim() : "");

// A name as it is stored: trimmed, with runs of spaces collapsed. Null when empty or
// too long.
export function cleanName(v: unknown): string | null {
  const name = text(v, 200).replace(/\s+/g, " ");
  return name && name.length <= 200 ? name : null;
}

// What two names are compared by: the stored form, case folded.
export const nameKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// An email as typed (trimmed) and the lower-case form rows are matched by. The same
// test the RSVP imports use, so anything they stored can be found again.
export function cleanEmail(v: unknown): { email: string; normalized: string } | null {
  const email = text(v, 254);
  return email.length <= 254 && /^\S+@\S+\.\S+$/.test(email) ? { email, normalized: email.toLowerCase() } : null;
}

// The name a guest is greeted by.
export function firstName(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? "";
  return first.slice(0, 40);
}

const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const daysIn = (month: number) => DAYS[month - 1] ?? 0;
export function validBirthday(month: unknown, day: unknown): boolean {
  return Number.isInteger(month) && Number.isInteger(day) && (day as number) >= 1 && (day as number) <= daysIn(month as number);
}

// RSVP statuses from most to least likely to show up. When one person has a row on
// each platform, the row earliest in this list speaks for them.
const STATUS_ORDER = ["going", "maybe", "interested", "invited", "waitlist", "declined", "cancelled", "removed"];
export function statusRank(status: string): number {
  const at = STATUS_ORDER.indexOf(status);
  // An unknown status sorts with the undecided, ahead of a clear no.
  return at === -1 ? 4.5 : at;
}
// Statuses that count as having RSVPed to an event.
export const RSVP_YES = ["going", "maybe", "interested", "waitlist"];
