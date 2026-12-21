import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Qr } from "@/components/qr";
import { requireSession } from "@/lib/admin/auth";
import { loadEvent } from "@/lib/admin/portal";
import { eventWhen } from "@/lib/door/format";
import { siteOrigin } from "@/lib/door/request";
import { PrintButton } from "../tools";
import "../../../../door.css";

export const metadata: Metadata = { title: "Door sign", robots: { index: false, follow: false } };

// The check-in code on a page of its own, sized to print and stand at the door.
export default async function Page({ params }: { params: Promise<{ event: string }> }) {
  const session = await requireSession();
  const { event: eventId } = await params;
  const loaded = await loadEvent(session, eventId);
  if (!loaded.ok) {
    if (loaded.reason === "login") redirect("/admin/login");
    notFound();
  }
  const { event } = loaded.data;
  const link = `${await siteOrigin()}/checkin/${event.id}`;
  return (
    <div className="door-page sign">
      <div className="sign-tools">
        <Link href={`/admin/events/${event.id}`} className="text-link">
          <svg className="icon back" aria-hidden="true">
            <use href="#right" />
          </svg>
          Back to the door
        </Link>
        <PrintButton />
      </div>
      <div className="sign-sheet">
        <img className="sign-logo" src="/images/wordmark.png" alt="Vibe Code Philly" width="596" height="336" />
        <p className="sign-event">{event.title}</p>
        {eventWhen(event.startsAt) && <p className="sign-when">{eventWhen(event.startsAt)}</p>}
        <h1>Scan to check in</h1>
        <Qr value={link} label={`QR code for the ${event.title} check-in page`} />
        <p className="sign-how">Point your phone’s camera at the code. It takes a few seconds.</p>
        <p className="sign-link">{link.replace(/^https?:\/\//, "")}</p>
      </div>
    </div>
  );
}
