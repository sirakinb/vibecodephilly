// When guests can check themselves in at /checkin/<event>, shared by the Worker (which
// enforces it) and the website (which shows it). Nothing here touches the network.
//
// The schedule: open from the start of the event's day in Philadelphia until 12 hours
// after the event starts. A master login can override it per event, either way. Staff
// checking guests in from the door view are never held to it.

export const ZONE = "America/New_York";
export const OPEN_AFTER_START_MS = 12 * 60 * 60_000;

export type CheckInMode = "auto" | "open" | "closed";
export const isCheckInMode = (v: unknown): v is CheckInMode => v === "auto" || v === "open" || v === "closed";

export type CheckInWindow = {
  open: boolean;
  // What decided it: the schedule, or a master login's override.
  mode: CheckInMode;
  // Why it is closed, when it is: not yet open, over, or switched off by hand.
  reason: "before" | "after" | "override" | null;
  // The schedule for this event, UTC. Null when the event has no start time.
  opensAt: string | null;
  closesAt: string | null;
};

// The wall-clock time in `zone` at a moment, as numbers.
function wallClock(ms: number, zone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

// The moment a wall-clock time in `zone` happens, in milliseconds. On the night the
// clocks change, a time that happens twice gives the first, and one that never happens
// gives the moment the clocks jump to.
export function zonedTime(local: { year: number; month: number; day: number; hour?: number; minute?: number }, zone = ZONE): number {
  const wanted = Date.UTC(local.year, local.month - 1, local.day, local.hour ?? 0, local.minute ?? 0);
  let guess = wanted;
  // Each pass corrects by how far the zone's clock is from what was asked for.
  for (let pass = 0; pass < 3; pass++) {
    const at = wallClock(guess, zone);
    const shown = Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second);
    if (shown === wanted) break;
    guess += wanted - shown;
  }
  return guess;
}

// Midnight, in `zone`, of the day a moment falls on.
export function startOfLocalDay(ms: number, zone = ZONE): number {
  const at = wallClock(ms, zone);
  return zonedTime({ year: at.year, month: at.month, day: at.day }, zone);
}

// Whether public check-in is open for an event right now.
//   startsAt  the event's start as stored (ISO, with "Z" or an offset), or null
//   override  the event's `check_in` column: 'open', 'closed' or null
// An event with no start time has no schedule to follow, so it stays open unless a
// master login closes it. That is how every event behaved before there was a schedule.
export function checkInWindow(startsAt: string | null, override: string | null | undefined, now: number): CheckInWindow {
  const start = startsAt ? Date.parse(startsAt) : NaN;
  const known = !Number.isNaN(start);
  const opens = known ? startOfLocalDay(start) : null;
  const closes = known ? start + OPEN_AFTER_START_MS : null;
  const schedule = { opensAt: opens === null ? null : new Date(opens).toISOString(), closesAt: closes === null ? null : new Date(closes).toISOString() };

  if (override === "open") return { open: true, mode: "open", reason: null, ...schedule };
  if (override === "closed") return { open: false, mode: "closed", reason: "override", ...schedule };
  if (opens === null || closes === null) return { open: true, mode: "auto", reason: null, ...schedule };
  if (now < opens) return { open: false, mode: "auto", reason: "before", ...schedule };
  if (now > closes) return { open: false, mode: "auto", reason: "after", ...schedule };
  return { open: true, mode: "auto", reason: null, ...schedule };
}

// An event's start as someone gives it: a full ISO time ("2027-01-15T23:30:00Z",
// "2027-01-15T18:30:00-05:00") or a date and time on the wall in Philadelphia
// ("2027-01-15T18:30", which is what a date-and-time field sends). Returns ISO in UTC,
// or null when it cannot be read as a real time.
export function parseEventStart(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const text = v.trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(text);
  let ms: number;
  if (local) {
    const [year, month, day, hour, minute] = local.slice(1).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
    // A day that does not exist (February 30) would roll into the next month.
    if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
    ms = zonedTime({ year, month, day, hour, minute });
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    ms = Date.parse(text);
  } else return null;
  if (Number.isNaN(ms)) return null;
  const year = new Date(ms).getUTCFullYear();
  return year >= 2000 && year <= 2100 ? new Date(ms).toISOString() : null;
}
