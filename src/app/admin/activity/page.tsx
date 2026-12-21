import type { Metadata } from "next";
import Link from "next/link";
import { listActivity, type AuditEntry } from "@/lib/admin/crm";
import { dateTime } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, refused, requireMaster } from "../crm-shell";

export const metadata: Metadata = { title: "Activity", robots: { index: false, follow: false } };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";
const text = (value: unknown) => (typeof value === "string" ? value : "");

// What was done, in words. The audit trail keeps the detail; this reads it back.
function what(entry: AuditEntry): string {
  const { detail } = entry;
  switch (entry.action) {
    case "person.rename":
      return detail.to ? `Corrected a name to “${text(detail.to)}”` : "Corrected a name";
    case "person.note":
      return "Added a note";
    case "person.tag_add":
      return detail.tag ? `Added the tag “${text(detail.tag)}”` : "Added a tag";
    case "person.tag_remove":
      return detail.tag ? `Removed the tag “${text(detail.tag)}”` : "Removed a tag";
    case "person.unsubscribe":
      return "Unsubscribed someone from email";
    case "person.merge":
      return "Merged two records";
    case "person.delete":
      return "Deleted a person and everything held about them";
    case "event.create":
      return `Made the event “${text(detail.title)}”`;
    case "event.check_in":
      return detail.to === "auto" ? "Set guest check-in back to the schedule" : `Set guest check-in to ${text(detail.to)}`;
    case "check_in.create":
      return `Checked in ${text(detail.name) || "a guest"}${detail.walkIn ? " as a walk-in" : ""}`;
    case "check_in.undo":
      return `Undid the check-in of ${text(detail.name) || "a guest"}`;
    case "app.connect":
      return `Connected ${text(detail.app) || "an app"}${detail.access === "manage" ? " to look things up and make changes" : " to look things up"}`;
    case "app.disconnect":
      return `Disconnected ${text(detail.app) || "an app"}${detail.by === "app" ? " (the app signed out)" : detail.teammate ? `, connected by ${text(detail.teammate)}` : ""}`;
    case "sync.run":
      return `Ran the ${text(detail.source).replace(/_/g, " ")} sync${detail.ok ? "" : ", which failed"}`;
    default:
      return entry.action;
  }
}

// Every change made from the portal or by an AI tool, newest first.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireMaster();
  const cursor = one((await searchParams).cursor);
  const loaded = await listActivity(session, cursor || undefined);
  if (!loaded.ok) {
    refused(loaded.reason);
    return (
      <CrmShell session={session} active="activity">
        <CrmUnavailable href="/admin/activity" />
      </CrmShell>
    );
  }
  const { entries, next } = loaded.data;
  return (
    <CrmShell session={session} active="activity">
      <header className="crm-head">
        <h1>Activity</h1>
        <p>Every change made in the portal or by a teammate’s AI tool, and who made it.</p>
      </header>
      {entries.length === 0 ? (
        <p className="crm-none">{cursor ? "Nothing older than that." : "No changes yet. Check-ins by staff, notes, tags and the rest appear here as they happen."}</p>
      ) : (
        <div className="crm-scroll">
          <table className="crm-table crm-activity">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">What</th>
                <th scope="col">Person</th>
                <th scope="col">Event</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td className="crm-quiet crm-cell-when">{dateTime(entry.at)}</td>
                  <td className="crm-cell-who">
                    {entry.by}
                    <small>{entry.via === "mcp" ? "AI tool" : "Portal"}</small>
                  </td>
                  <td className="crm-cell-what">{what(entry)}</td>
                  <td data-label="Person">
                    {entry.personId && (
                      <Link href={`/admin/people/${entry.personId}`} prefetch={false}>
                        {entry.personName || "Open the record"}
                      </Link>
                    )}
                  </td>
                  <td data-label="Event">
                    {entry.eventId && (
                      <Link href={`/admin/events/${entry.eventId}`} prefetch={false}>
                        {entry.eventId}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(next || cursor) && (
        <div className="crm-pages" role="navigation" aria-label="Pages">
          {cursor ? (
            <Link href="/admin/activity" prefetch={false}>
              Newest
            </Link>
          ) : (
            <span aria-disabled="true">Newest</span>
          )}
          {next ? (
            <Link href={`/admin/activity?cursor=${encodeURIComponent(next)}`} prefetch={false}>
              Older
            </Link>
          ) : (
            <span aria-disabled="true">Older</span>
          )}
        </div>
      )}
    </CrmShell>
  );
}
