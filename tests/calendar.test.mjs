import assert from "node:assert/strict";
import { test } from "node:test";
import { events, scheduled } from "../src/data/site.ts";
import { albumDays, calendarFile, dayOf, dayParts, entries, monthGrid, monthName, monthRange, openingMonth, shiftMonth, timeRange } from "../src/lib/calendar.ts";

const brunch = { id: "brunch-and-building-2027-01-09", title: "Brunch & Building", start: "2027-01-09T11:00:00-05:00", end: "2027-01-09T14:00:00-05:00" };
const soiree = { id: "soiree", title: "AI Holiday Soirée", start: "2026-12-21T17:30:00-05:00", end: "2026-12-21T20:30:00-05:00", venue: "The Ritz-Carlton Residences", address: "1414 S Penn Square, Philadelphia", rsvp: "https://partiful.com/e/x" };
const album = (id, date) => ({ id, title: "Album " + id, date, venue: "Somewhere", post: "https://example.com", frames: [1] });

test("the day is the day in Philadelphia, not in UTC", () => {
  assert.equal(dayOf(new Date("2027-01-10T03:30:00Z")), "2027-01-09");
  assert.equal(dayOf(new Date("2027-01-10T05:00:00Z")), "2027-01-10");
});

test("a time range reads the way the site writes times", () => {
  assert.equal(timeRange(brunch.start, brunch.end), "11:00 AM – 2:00 PM");
  assert.equal(timeRange(soiree.start, soiree.end), "5:30 – 8:30 PM");
});

test("a past event's date gives the days it covers", () => {
  assert.deepEqual(albumDays("Dec 12, 2026"), ["2026-12-12"]);
  assert.deepEqual(albumDays("Dec 5–6, 2026"), ["2026-12-05", "2026-12-06"]);
  assert.deepEqual(albumDays("sometime in spring"), []);
});

test("every past event on the site has a date the calendar can read", () => {
  for (const event of events) assert.ok(albumDays(event.date).length > 0, event.title);
});

test("January 9, 2027 is on the calendar as a Saturday, 11 to 2", () => {
  const found = entries(scheduled, events, new Date("2026-12-21T12:00:00-05:00")).find((entry) => entry.days[0] === "2027-01-09");
  assert.equal(found.title, "Brunch & Building");
  assert.equal(found.time, "11:00 AM – 2:00 PM");
  assert.equal(found.past, false);
  assert.equal(found.file, "/calendar/brunch-and-building-2027-01-09.ics");
  assert.equal(dayParts("2027-01-09").weekday, "Saturday");
});

test("entries come out earliest first, with past events from the archive", () => {
  const list = entries([brunch, soiree], [album(2, "Dec 5–6, 2026"), album(1, "Sep 13, 2025")], new Date("2026-12-21T12:00:00-05:00"));
  assert.deepEqual(list.map((entry) => entry.id), ["album-1", "album-2", "soiree", "brunch-and-building-2027-01-09"]);
  assert.deepEqual(list.map((entry) => entry.past), [true, true, false, false]);
  assert.equal(list[1].album, "#event-2");
});

test("an event that is over loses its RSVP and calendar file", () => {
  const [entry] = entries([soiree], [], new Date("2026-12-21T20:30:00-05:00"));
  assert.equal(entry.past, true);
  assert.equal(entry.rsvp, undefined);
  assert.equal(entry.file, undefined);
});

test("an event never shows twice", () => {
  const sameDay = album("soiree", "Dec 21, 2026");
  const during = entries([soiree], [sameDay], new Date("2026-12-21T18:00:00-05:00"));
  assert.deepEqual(during.map((entry) => entry.id), ["soiree"]);
  const after = entries([soiree], [sameDay], new Date("2026-12-22T09:00:00-05:00"));
  assert.deepEqual(after.map((entry) => entry.id), ["album-soiree"]);
});

test("the calendar opens on the month of the next event to come", () => {
  const at = (iso) => {
    const now = new Date(iso);
    const list = entries([brunch, soiree], [album(1, "Sep 13, 2025")], now);
    return [openingMonth(list, dayOf(now)), monthRange(list, dayOf(now))];
  };
  assert.deepEqual(at("2026-12-21T12:00:00-05:00"), ["2026-12", ["2025-09", "2027-01"]]);
  assert.deepEqual(at("2026-12-22T09:00:00-05:00"), ["2027-01", ["2025-09", "2027-01"]]);
  // Nothing left to come: this month, and the arrows reach it.
  assert.deepEqual(at("2027-03-02T09:00:00-05:00"), ["2027-03", ["2025-09", "2027-03"]]);
});

test("months step across a year", () => {
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(shiftMonth("2026-06", 0), "2026-06");
  assert.equal(monthName("2027-01"), "January 2027");
});

test("a month is laid out in weeks, Sunday first", () => {
  const january = monthGrid("2027-01");
  assert.deepEqual(january[0], [null, null, null, null, null, 1, 2]);
  assert.deepEqual(january[1], [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(january[5], [31, null, null, null, null, null, null]);
  // February 2026 starts on a Sunday and fills four rows exactly.
  const february = monthGrid("2026-02");
  assert.equal(february.length, 4);
  assert.deepEqual(february[0], [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(monthGrid("2028-02").flat().filter(Boolean).length, 29);
});

test("the calendar file carries the right moment and no location until one is set", () => {
  const file = calendarFile(brunch, new Date("2026-12-21T12:00:00Z"));
  assert.ok(file.includes("DTSTART:20270109T160000Z\r\n"));
  assert.ok(file.includes("DTEND:20270109T190000Z\r\n"));
  assert.ok(file.includes("SUMMARY:Brunch & Building\r\n"));
  assert.ok(file.includes("UID:brunch-and-building-2027-01-09@vibecodephl.com\r\n"));
  assert.ok(file.includes("URL:https://vibecodephl.com/events#event-calendar\r\n"));
  assert.ok(!file.includes("LOCATION"));
  assert.ok(file.startsWith("BEGIN:VCALENDAR\r\n") && file.endsWith("END:VCALENDAR\r\n"));
});

test("the calendar file escapes commas in a location", () => {
  const file = calendarFile(soiree, new Date("2026-12-21T12:00:00Z"));
  assert.ok(file.includes("LOCATION:The Ritz-Carlton Residences\\, 1414 S Penn Square\\, Philadelphia\r\n"));
  assert.ok(file.includes("URL:https://partiful.com/e/x\r\n"));
});
