import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadDoorEvent } from "@/lib/door/checkin";
import { eventDay, eventWhen } from "@/lib/door/format";
import { CheckIn } from "./check-in";
import { DoorShell } from "./shell";
import "../../door.css";

export const metadata: Metadata = { title: "Check in", robots: { index: false, follow: false } };

// The page a guest lands on after scanning the code at the door.
export default async function Page({ params }: { params: Promise<{ event: string }> }) {
  const { event: eventId } = await params;
  const door = await loadDoorEvent(eventId);
  if (door.state === "gone") notFound();

  if (door.state === "failed")
    return (
      <DoorShell>
        <div className="entry door-card" role="alert">
          <h1>We can’t reach the guest list right now</h1>
          <p className="door-lede">Give it a moment and try again. If it keeps happening, the host at the door will check you in.</p>
          <a className="pill pink lift door-go" href={`/checkin/${eventId}`}>
            Try again
          </a>
        </div>
      </DoorShell>
    );

  // Outside the hours guests can check themselves in: say so, and say when.
  if (door.state === "closed") {
    const when = eventWhen(door.event.startsAt);
    const { reason } = door.closed;
    return (
      <DoorShell>
        <div className="entry door-card">
          <div className="door-event">
            <span className="label">Check in</span>
            <h1>{door.event.title}</h1>
          </div>
          <p className="door-lede">
            {reason === "before"
              ? `Check-in opens on the day of the event${when ? `, ${when}` : ""}. Come back then and it takes a few seconds.`
              : reason === "after"
                ? "This event is over, so check-in has closed. Thanks for coming."
                : "Check-in on this page is closed right now. The host at the door can check you in."}
          </p>
        </div>
      </DoorShell>
    );
  }

  const { event, guestList } = door;
  return (
    <DoorShell>
      <CheckIn event={{ id: event.id, title: event.title, venue: event.venue, when: eventWhen(event.startsAt), day: eventDay(event.startsAt) }} guestList={guestList} />
    </DoorShell>
  );
}
