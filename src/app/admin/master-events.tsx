import Link from "next/link";
import { listEventsDetailed, type EventDetail } from "@/lib/admin/crm";
import type { Session } from "@/lib/admin/session";
import { dateTime, eventShort } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, refused } from "./crm-shell";
import { CheckInSwitch } from "./crm-ui";

const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

// Whether guests can check themselves in, and until or from when.
function checkInLine(event: EventDetail): string {
  const { checkIn } = event;
  if (checkIn.mode === "open") return "Open, by hand";
  if (checkIn.mode === "closed") return "Closed, by hand";
  if (checkIn.open) return checkIn.closesAt ? `Open until ${dateTime(checkIn.closesAt)}` : "Open";
  if (checkIn.reason === "before") return `Opens ${dateTime(checkIn.opensAt)}`;
  return "Closed, the event is over";
}

function Rows({ events }: { events: EventDetail[] }) {
  return (
    <tbody>
      {events.map((event) => (
        <tr key={event.id}>
          <th scope="row">
            <Link href={`/admin/events/${event.id}`} prefetch={false} className="crm-row-link">
              {event.title}
            </Link>
            <small>
              {[eventShort(event.startsAt) || "No date", event.venue].filter(Boolean).join(", ")}
              {event.platforms.length === 0 ? ". Made by hand" : `. From ${event.platforms.map(title).join(" and ")}`}
            </small>
          </th>
          <td className="num" data-label="RSVPs">
            {event.rsvps}
          </td>
          <td className="num" data-label="Going">
            {event.going}
          </td>
          <td className="num" data-label="Checked in">
            {event.attended}
            {event.peopleIn > event.attended && <small>{event.peopleIn} with guests</small>}
          </td>
          <td className="crm-cell-door" data-label="Guest check-in">
            <span className="crm-status" data-status={event.checkIn.open ? "open" : "closed"}>
              {checkInLine(event)}
            </span>
            <CheckInSwitch eventId={event.id} mode={event.checkIn.mode} title={event.title} />
          </td>
          <td className="crm-links">
            <Link href={`/admin/events/${event.id}`} prefetch={false}>
              Door view
            </Link>
            <Link href={`/admin/events/${event.id}/sign`} prefetch={false}>
              Sign and QR
            </Link>
            <Link href={`/admin/people?event=${event.id}`} prefetch={false}>
              People
            </Link>
          </td>
        </tr>
      ))}
    </tbody>
  );
}

// Every event, for a master login: what is coming, then what has been, each with its
// counts, its guest check-in and the way to its door view, sign and people.
export async function MasterEvents({ session }: { session: Session }) {
  const listed = await listEventsDetailed(session);
  if (!listed.ok) {
    refused(listed.reason);
    return (
      <CrmShell session={session} active="events">
        <CrmUnavailable href="/admin" />
      </CrmShell>
    );
  }
  const { events, total } = listed.data;
  const coming = events.filter((event) => event.upcoming);
  const been = events.filter((event) => !event.upcoming);
  const head = (
    <thead>
      <tr>
        <th scope="col">Event</th>
        <th scope="col" className="num">
          RSVPs
        </th>
        <th scope="col" className="num">
          Going
        </th>
        <th scope="col" className="num">
          Checked in
        </th>
        <th scope="col">Guest check-in</th>
        <th scope="col">
          <span className="desk-hide">Open</span>
        </th>
      </tr>
    </thead>
  );
  return (
    <CrmShell session={session} active="events">
      <header className="crm-head">
        <h1>Events</h1>
        <p>{total === 1 ? "1 event" : `${total} events`}</p>
        <Link href="/admin/events/new" className="pill dark crm-action">
          New event
        </Link>
      </header>
      {events.length === 0 && <p className="crm-none">No events yet. Events on Partiful and Eventbrite appear here on their own within the hour, or make one by hand.</p>}
      {coming.length > 0 && (
        <section aria-labelledby="coming-title">
          <h2 id="coming-title">Coming up</h2>
          <div className="crm-scroll">
            <table className="crm-table crm-events">
              {head}
              <Rows events={coming} />
            </table>
          </div>
        </section>
      )}
      {been.length > 0 && (
        <section aria-labelledby="been-title">
          <h2 id="been-title">Past</h2>
          <div className="crm-scroll">
            <table className="crm-table crm-events">
              {head}
              <Rows events={been} />
            </table>
          </div>
        </section>
      )}
      {total > events.length && <p className="crm-none">Showing the {events.length} nearest events of {total}.</p>}
    </CrmShell>
  );
}
