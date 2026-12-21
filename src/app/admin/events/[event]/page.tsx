import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Qr } from "@/components/qr";
import { requireSession } from "@/lib/admin/auth";
import { loadEvent } from "@/lib/admin/portal";
import { eventWhen } from "@/lib/door/format";
import { siteOrigin } from "@/lib/door/request";
import { AdminShell, Unavailable } from "../../shell";
import { Live } from "./live";
import { CopyLink } from "./tools";
import "../../../door.css";

export const metadata: Metadata = { title: "Door", robots: { index: false, follow: false } };

// The live door view for one event: who is expected, who is in, and one tap to check
// someone in.
export default async function Page({ params }: { params: Promise<{ event: string }> }) {
  const session = await requireSession();
  const { event: eventId } = await params;
  const loaded = await loadEvent(session, eventId);
  if (!loaded.ok) {
    if (loaded.reason === "login") redirect("/admin/login");
    if (loaded.reason === "unavailable")
      return (
        <AdminShell session={session}>
          <Unavailable href={`/admin/events/${eventId}`} />
        </AdminShell>
      );
    // Not there, or not this login's event: the same answer for both.
    notFound();
  }

  const { event, version, counts, guests, walkIns } = loaded.data;
  const link = `${await siteOrigin()}/checkin/${event.id}`;
  return (
    <AdminShell session={session}>
      <div className="desk-body">
        <div className="desk-head">
          {session.role !== "event" && (
            <Link href="/admin" className="text-link">
              <svg className="icon back" aria-hidden="true">
                <use href="#right" />
              </svg>
              All events
            </Link>
          )}
          <h1>{event.title}</h1>
          <p>{[eventWhen(event.startsAt), event.venue].filter(Boolean).join(", ")}</p>
        </div>

        <Live eventId={event.id} role={session.role} initial={{ event, version, counts, guests, walkIns }} />

        <section className="desk-sign" aria-labelledby="sign-title">
          <div>
            <h2 id="sign-title">Door sign</h2>
            <p>Guests scan this to check themselves in. Put it where the line forms.</p>
            <p className="desk-link">{link}</p>
            <div className="desk-sign-actions">
              <Link href={`/admin/events/${event.id}/sign`} className="pill dark">
                Open the printable sign
              </Link>
              <CopyLink text={link} />
            </div>
          </div>
          <Qr value={link} label={`QR code for the ${event.title} check-in page`} />
        </section>
      </div>
    </AdminShell>
  );
}
