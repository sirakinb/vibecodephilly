import type { Metadata } from "next";
import Link from "next/link";
import { CrmShell, requireMaster } from "../../crm-shell";
import { NewEventForm } from "../../crm-ui";

export const metadata: Metadata = { title: "New event", robots: { index: false, follow: false } };

// For something that is not on Partiful or Eventbrite. Those arrive on their own.
export default async function Page() {
  const session = await requireMaster();
  return (
    <CrmShell session={session} active="events">
      <Link href="/admin" className="crm-back">
        <svg className="icon back" aria-hidden="true">
          <use href="#right" />
        </svg>
        Events
      </Link>
      <header className="crm-head">
        <h1>New event</h1>
        <p>For something that is not on Partiful or Eventbrite. Events listed there appear here on their own.</p>
      </header>
      <NewEventForm />
      <p className="crm-more crm-after">It gets a door view, a check-in link, a QR code and a printable sign straight away. Guests can check themselves in on the day.</p>
    </CrmShell>
  );
}
