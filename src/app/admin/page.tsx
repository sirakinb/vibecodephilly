import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/admin/auth";
import { listEvents } from "@/lib/admin/portal";
import { eventWhen } from "@/lib/door/format";
import { MasterEvents } from "./master-events";
import { AdminShell, Unavailable } from "./shell";
import "../door.css";

export const metadata: Metadata = { title: "Events", robots: { index: false, follow: false } };

export default async function Page() {
  const session = await requireSession();
  // A login for one event has one place to be.
  if (session.role === "event" && session.event) redirect(`/admin/events/${session.event}`);
  // A master login gets the same list inside the CRM, with more on each event.
  if (session.role === "master") return <MasterEvents session={session} />;

  const listed = await listEvents(session);
  if (!listed.ok && listed.reason === "login") redirect("/admin/login");
  return (
    <AdminShell session={session}>
      {!listed.ok ? (
        <Unavailable href="/admin" />
      ) : (
        <div className="desk-body">
          <h1>Events</h1>
          {listed.data.events.length === 0 && <p className="desk-empty">No events yet. They appear here once they are in the database.</p>}
          <ul className="desk-events">
            {listed.data.events.map((event) => (
              <li key={event.id}>
                <Link href={`/admin/events/${event.id}`}>
                  <span>
                    <strong>{event.title}</strong>
                    <small>{[eventWhen(event.startsAt), event.venue].filter(Boolean).join(", ")}</small>
                  </span>
                  <span className="desk-tally">
                    <b>{event.checkedIn}</b> of {event.expected} in
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </AdminShell>
  );
}
