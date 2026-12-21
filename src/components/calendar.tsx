"use client";

import { useState } from "react";
import { dayParts, monthGrid, monthName, shiftMonth, type Entry } from "@/lib/calendar";

const WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function Icon({ name, extra = "" }: { name: string; extra?: string }) {
  return (
    <svg className={"icon " + extra} aria-hidden="true">
      <use href={"#" + name} />
    </svg>
  );
}

// The events calendar: a month at a time, with that month's events listed beside it.
// The page works out today and where to open, so the server and the browser agree.
export function Calendar({ entries, today, opening, range }: { entries: Entry[]; today: string; opening: string; range: [string, string] }) {
  const [month, setMonth] = useState(opening);
  // Each press moves on from wherever the last one landed, and stops at either end.
  const step = (by: number) =>
    setMonth((shown) => {
      const next = shiftMonth(shown, by);
      return next < range[0] || next > range[1] ? shown : next;
    });
  const listed = entries.filter((entry) => entry.days.some((day) => day.startsWith(month)));
  const on = (day: string) => listed.find((entry) => entry.days.includes(day));
  return (
    <section className="calendar container" id="event-calendar" aria-labelledby="calendar-title">
      <div className="section-heading">
        <h2 id="calendar-title">
          Calendar
          <svg className="burst" aria-hidden="true">
            <use href="#rays" />
          </svg>
        </h2>
        <div className="month-nav">
          <button className="circle" aria-label="Previous month" disabled={month <= range[0]} onClick={() => step(-1)}>
            <Icon name="right" extra="back" />
          </button>
          <span className="label" aria-live="polite">
            {monthName(month)}
          </span>
          <button className="circle" aria-label="Next month" disabled={month >= range[1]} onClick={() => step(1)}>
            <Icon name="right" />
          </button>
        </div>
      </div>
      <div className="calendar-body">
        <table className="month" aria-label={monthName(month)}>
          <thead>
            <tr>
              {WEEK.map((name) => (
                <th key={name} scope="col" abbr={name}>
                  {name.slice(0, 3)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {monthGrid(month).map((week, row) => (
              <tr key={row}>
                {week.map((date, column) => {
                  if (!date) return <td key={column}></td>;
                  const day = `${month}-${String(date).padStart(2, "0")}`;
                  const entry = on(day);
                  return (
                    <td key={column} aria-current={day === today ? "date" : undefined}>
                      {entry ? (
                        <a href={"#on-" + entry.id} data-past={entry.past || undefined} aria-label={`${dayParts(day).month} ${date}, ${entry.title}`}>
                          {date}
                        </a>
                      ) : (
                        <span>{date}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {listed.length === 0 ? (
          <p className="agenda-none">Nothing on the calendar this month.</p>
        ) : (
          <ul className="agenda">
            {listed.map((entry) => {
              const first = dayParts(entry.days[0]);
              const last = dayParts(entry.days[entry.days.length - 1]);
              const span = entry.days.length > 1;
              return (
                <li key={entry.id} id={"on-" + entry.id} data-past={entry.past || undefined}>
                  <span className="date-tile">
                    <span>{first.month}</span>
                    {span ? `${first.date}–${last.date}` : first.date}
                  </span>
                  <div>
                    <span className="label">{entry.past ? "Past event" : entry.days[0] === today ? "Today" : "Coming up"}</span>
                    <h3>{entry.title}</h3>
                    <p>
                      {span ? `${first.weekday} and ${last.weekday}` : first.weekday}
                      {entry.time && (
                        <>
                          <b>·</b>
                          {entry.time} ET
                        </>
                      )}
                    </p>
                    <p>{entry.venue ? [entry.venue, entry.address].filter(Boolean).join(", ") : "Location to be announced"}</p>
                    {(entry.rsvp || entry.file || entry.album) && (
                      <div className="agenda-actions">
                        {entry.rsvp && (
                          <a className="pill pink lift" href={entry.rsvp} target="_blank" rel="noopener">
                            RSVP on Partiful <Icon name="out" />
                          </a>
                        )}
                        {entry.file && (
                          <a className="text-link" download href={entry.file}>
                            <Icon name="calendar" />
                            Add to calendar
                          </a>
                        )}
                        {entry.album && (
                          <a className="text-link" href={entry.album}>
                            See it in past events <Icon name="right" extra="down" />
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
