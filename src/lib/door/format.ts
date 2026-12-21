// How dates read on the door and in the admin portal. Events are in Philadelphia, so
// an event's time is always shown in Eastern time, whatever the device is set to.
const ZONE = "America/New_York";

// Some browsers put a narrow no-break space before AM and PM and some do not. A plain
// space everywhere keeps the server's text and the browser's the same.
const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");

const parse = (iso: string | null | undefined) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms);
};

// "Monday, Dec 21 at 5:30 PM", or null when the event has no usable start.
export function eventWhen(startsAt: string | null): string | null {
  const date = parse(startsAt);
  if (!date) return null;
  const day = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "short", day: "numeric", timeZone: ZONE }).format(date);
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: ZONE }).format(date);
  return plain(`${day} at ${time}`);
}

// "DEC 21", for the stamp.
export function eventDay(startsAt: string | null): string | null {
  const date = parse(startsAt);
  return date ? plain(new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: ZONE }).format(date)) : null;
}

// "5:42 PM"
export function clockTime(iso: string | null | undefined): string {
  const date = parse(iso);
  return date ? plain(new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: ZONE }).format(date)) : "";
}

// "Dec 21, 2026"
export function shortDate(iso: string | null | undefined): string {
  const date = parse(iso);
  return date ? plain(new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: ZONE }).format(date)) : "";
}

// "Dec 21, 2026, 5:42 PM"
export function dateTime(iso: string | null | undefined): string {
  const date = parse(iso);
  return date ? plain(new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: ZONE }).format(date)) : "";
}

// "Mon, Dec 21, 5:30 PM", for a table of events.
export function eventShort(iso: string | null | undefined): string {
  const date = parse(iso);
  return date ? plain(new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: ZONE }).format(date)) : "";
}

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
