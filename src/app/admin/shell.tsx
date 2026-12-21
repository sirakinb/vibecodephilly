import Link from "next/link";
import type { ReactNode } from "react";
import type { Session } from "@/lib/admin/session";
import { logout } from "./actions";

const access = { master: "Full access", events: "All events", event: "This event" };

// The frame around every admin screen. The site's own navigation and footer are hidden
// on these pages (see door.css). `bare` leaves out the bar at the top, for the sign-in
// page, where the logo is on the card itself.
export function AdminShell({ session, bare, children }: { session?: Session; bare?: boolean; children: ReactNode }) {
  return (
    <div className={bare ? "door-page desk desk-bare" : "door-page desk"}>
      {!bare && (
        <div className="desk-top">
          <Link href={session ? "/admin" : "/"} prefetch={false} className="desk-logo" aria-label={session ? "All events" : "Vibe Code Philly home"}>
            <img src="/images/wordmark.png" alt="Vibe Code Philly" width="596" height="336" />
          </Link>
          {session && (
            <form action={logout} className="desk-who">
              <span>
                <b>{session.label}</b>
                <small>{access[session.role]}</small>
              </span>
              <button type="submit" className="pill desk-out">
                Log out
              </button>
            </form>
          )}
        </div>
      )}
      {children}
    </div>
  );
}

// Shown when the guest list could not be loaded. Nothing has been lost; reloading asks again.
export function Unavailable({ href }: { href: string }) {
  return (
    <div className="entry desk-note" role="alert">
      <h1>We can’t reach the guest list right now</h1>
      <p>Nothing has been lost. Give it a moment, then try again.</p>
      <a className="pill pink lift" href={href}>
        Try again
      </a>
    </div>
  );
}
