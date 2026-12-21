// The events calendar on the Events page: what goes on it, how a month is laid out,
// and the calendar file behind "Add to calendar". Days and months are plain text
// ("2027-01-09", "2027-01") in Philadelphia time, so nothing here depends on the
// time zone of the server or of the visitor's device.
import type { Album, Scheduled } from "@/data/site";

const ZONE = "America/New_York";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");
// Some runtimes put a narrow no-break space before AM and PM. A plain space everywhere
// keeps the server's text and the browser's the same.
const plain = (text: string) => text.replace(/[  ]/g, " ");

export type Entry = {
  id: string;
  title: string;
  // Every day it covers, in order.
  days: string[];
  // "11:00 AM – 2:00 PM". Past events from the archive carry no time.
  time?: string;
  venue?: string;
  address?: string;
  rsvp?: string;
  // The calendar file, while the event is still to come.
  file?: string;
  // Where its photos or flyer are, further down the page.
  album?: string;
  past: boolean;
};

// The day in Philadelphia at this moment, "2026-12-21".
export function dayOf(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

// "5:30 – 8:30 PM", or "11:00 AM – 2:00 PM" when it crosses noon.
export function timeRange(start: string, end: string): string {
  const clock = (iso: string) => plain(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" }).format(new Date(iso)));
  const [from, to] = [clock(start), clock(end)];
  return from.slice(-2) === to.slice(-2) ? `${from.slice(0, -3)} – ${to}` : `${from} – ${to}`;
}

// The days a past event's date covers: "Dec 12, 2026" is one, "Dec 5–6, 2026" is two.
export function albumDays(date: string): string[] {
  const found = /^([A-Z][a-z]{2}) (\d{1,2})(?:–(\d{1,2}))?, (\d{4})$/.exec(date);
  const month = found ? MONTHS.indexOf(found[1]) + 1 : 0;
  if (!found || !month) return [];
  const first = Number(found[2]);
  const last = Number(found[3] ?? first);
  return Array.from({ length: Math.max(last - first, 0) + 1 }, (_, i) => `${found[4]}-${two(month)}-${two(first + i)}`);
}

// Everything on the calendar, earliest first. A scheduled event that is over gives way
// to its album once it has one, so an event never shows twice.
export function entries(scheduled: Scheduled[], albums: Album[], now: Date): Entry[] {
  const fromArchive: Entry[] = albums.map((album) => ({
    id: "album-" + album.id,
    title: album.title,
    days: albumDays(album.date),
    venue: album.venue,
    album: "#event-" + album.id,
    past: true,
  }));
  const set: Entry[] = scheduled.map((event) => {
    const past = Date.parse(event.end) <= now.getTime();
    return {
      id: event.id,
      title: event.title,
      days: [dayOf(new Date(event.start))],
      time: timeRange(event.start, event.end),
      venue: event.venue,
      address: event.address,
      rsvp: past ? undefined : event.rsvp,
      file: past ? undefined : `/calendar/${event.id}.ics`,
      past,
    };
  });
  const shares = (a: Entry, list: Entry[]) => list.some((b) => b.days.some((day) => a.days.includes(day)));
  const live = set.filter((entry) => !entry.past || !shares(entry, fromArchive));
  return [...fromArchive.filter((entry) => entry.days.length && !shares(entry, live)), ...live].sort((a, b) => a.days[0].localeCompare(b.days[0]));
}

// "2027-01" moved by a number of months.
export function shiftMonth(month: string, by: number): string {
  const count = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + by;
  return `${Math.floor(count / 12)}-${two((count % 12) + 1)}`;
}

// The month the calendar opens on: the one holding the next event still to come, or
// this month when nothing is scheduled.
export function openingMonth(list: Entry[], today: string): string {
  const next = list.find((entry) => !entry.past);
  return (next ? next.days[0] : today).slice(0, 7);
}

// How far the arrows go: from the first event to the last, and at least to this month.
export function monthRange(list: Entry[], today: string): [string, string] {
  const months = [...list.flatMap((entry) => entry.days), today].map((day) => day.slice(0, 7)).sort();
  return [months[0], months[months.length - 1]];
}

// A month as rows of seven, Sunday first. Days outside the month are null.
export function monthGrid(month: string): (number | null)[][] {
  const [year, index] = [Number(month.slice(0, 4)), Number(month.slice(5)) - 1];
  const lead = new Date(Date.UTC(year, index, 1)).getUTCDay();
  const length = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
  const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, row) => cells.slice(row * 7, row * 7 + 7));
}

// "January 2027"
export function monthName(month: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(month + "-01T12:00:00Z"));
}

// "Saturday" and "Jan 9" for a day, read without a time zone getting a say.
export function dayParts(day: string): { weekday: string; month: string; date: number } {
  const at = new Date(day + "T12:00:00Z");
  return {
    weekday: new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(at),
    month: MONTHS[at.getUTCMonth()],
    date: at.getUTCDate(),
  };
}

// The calendar file for one event, for Apple, Google and Outlook calendars.
export function calendarFile(event: Scheduled, stamp: Date, site = "https://vibecodephl.com"): string {
  const utc = (date: Date) => date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const text = (value: string) => value.replace(/[\\;,]/g, "\\$&").replace(/\n/g, "\\n");
  const link = event.rsvp ?? site + "/events#event-calendar";
  const place = [event.venue, event.address].filter(Boolean).join(", ");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Vibe Code Philly//Events//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${event.id}@vibecodephl.com`,
    `DTSTAMP:${utc(stamp)}`,
    `DTSTART:${utc(new Date(event.start))}`,
    `DTEND:${utc(new Date(event.end))}`,
    `SUMMARY:${text(event.title)}`,
    ...(place ? [`LOCATION:${text(place)}`] : []),
    `DESCRIPTION:${text(event.rsvp ? "RSVP on Partiful at " + link : "Details at " + link)}`,
    `URL:${link}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
