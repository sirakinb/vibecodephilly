import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { CSSProperties, ReactNode } from "react";
import { requireSession } from "@/lib/admin/auth";
import { syncAlerts, type CrmRefusal, type SyncAlert } from "@/lib/admin/crm";
import type { Session } from "@/lib/admin/session";
import { logout } from "./actions";
import "../door.css";
import "./crm.css";

// For CRM pages: the session of a master login, or nothing. Anyone else gets the same
// "not found" as for a page that does not exist.
export async function requireMaster(): Promise<Session> {
  const session = await requireSession();
  if (session.role !== "master") notFound();
  return session;
}

// What a CRM page does when its data was refused. Returns only for "unavailable",
// which the page shows in place.
export function refused(reason: CrmRefusal): void {
  if (reason === "login") redirect("/admin/login");
  if (reason !== "unavailable") notFound();
}

export const SOURCE_NAMES: Record<string, string> = { partiful: "Partiful", eventbrite: "Eventbrite", resend_pull: "Resend, reading", resend_push: "Resend, sending", people: "People" };

const sections = [
  { key: "people", href: "/admin/people", label: "People" },
  { key: "events", href: "/admin", label: "Events" },
  { key: "forms", href: "/admin/forms", label: "Forms" },
  { key: "activity", href: "/admin/activity", label: "Activity" },
] as const;

// "sync" is the Settings link at the foot of the rail, which opens Sync health.
export type Section = (typeof sections)[number]["key"] | "sync";

function alertLine(alert: SyncAlert): string {
  const name = SOURCE_NAMES[alert.source] ?? alert.source;
  if (alert.status === "failing") return alert.source === "partiful" ? "The Partiful sync is failing, so new RSVPs are not arriving." : `The ${name} sync is failing.`;
  if (alert.status === "stale") return `The ${name} sync has stopped running.`;
  return `The ${name} sync needs a look.`;
}

// The frame around every CRM screen: sections down the left, the page on the right,
// and a line across the top whenever the sync needs someone. The site's own navigation
// and footer are hidden on these pages (see door.css).
export async function CrmShell({ session, active, children }: { session: Session; active: Section; children: ReactNode }) {
  const checked = await syncAlerts(session);
  const alerts = checked.ok ? checked.data.alerts : [];
  // Partiful first: it is the one that breaks without warning.
  const first = alerts.find((a) => a.source === "partiful") ?? alerts[0];
  return (
    <div className="door-page crm">
      <aside className="crm-rail">
        <Link href="/admin" prefetch={false} className="crm-logo" aria-label="Events">
          <img src="/images/wordmark.png" alt="Vibe Code Philly" width="596" height="336" />
        </Link>
        {/* The sections, then Settings. Down the rail on a laptop or an iPad held
            sideways, and a bar along the bottom of a phone or an iPad held upright, under
            the thumbs. The bar gives each link the same width, so it is told how many
            sections there are. */}
        <div className="crm-tabs" style={{ "--sections": sections.length } as CSSProperties}>
          {/* Not a <nav>: the site styles that element for its own masthead. */}
          <div className="crm-nav" role="navigation" aria-label="Portal">
            {sections.map((section) => (
              <Link key={section.key} href={section.href} prefetch={false} aria-current={active === section.key ? "page" : undefined}>
                {section.label}
              </Link>
            ))}
          </div>
          <div className="crm-nav crm-nav-foot" role="navigation" aria-label="Settings">
            <Link href="/admin/sync" prefetch={false} aria-current={active === "sync" ? "page" : undefined}>
              Settings
              {alerts.length > 0 && <i className="crm-dot" aria-label="needs attention"></i>}
            </Link>
          </div>
        </div>
        <form action={logout} className="crm-who">
          <span>
            <b>{session.label}</b>
            <small>Full access</small>
          </span>
          <button type="submit" className="crm-out">
            Log out
          </button>
        </form>
      </aside>
      <div className="crm-main">
        {first && active !== "sync" && (
          <p className="crm-alert" role="alert">
            <span>
              {alertLine(first)}
              {alerts.length > 1 && ` ${alerts.length - 1} more ${alerts.length === 2 ? "source needs" : "sources need"} a look.`}
            </span>
            <Link href="/admin/sync" prefetch={false}>
              See what to do
            </Link>
          </p>
        )}
        {children}
      </div>
    </div>
  );
}

// Shown in place of a page whose data could not be loaded. Nothing has been lost.
export function CrmUnavailable({ href }: { href: string }) {
  return (
    <div className="crm-empty" role="alert">
      <h1>We can’t reach the database right now</h1>
      <p>Nothing has been lost. Give it a moment, then try again.</p>
      <a className="pill dark" href={href}>
        Try again
      </a>
    </div>
  );
}
