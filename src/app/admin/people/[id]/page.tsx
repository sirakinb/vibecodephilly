import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { loadPerson, type TimelineEntry } from "@/lib/admin/crm";
import { clockTime, dateTime, shortDate } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, refused, requireMaster } from "../../crm-shell";
import { DeletePerson, NameEditor, NoteForm, TagEditor, Unsubscribe } from "../../crm-ui";

export const metadata: Metadata = { title: "Person", robots: { index: false, follow: false } };

const STATUS: Record<string, string> = { subscribed: "Subscribed", unsubscribed: "Unsubscribed", removed: "Removed in Resend", none: "Not on the list" };
const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1).replace(/_/g, " ");
const text = (value: unknown) => (typeof value === "string" ? value : "");
const quoted = (value: unknown) => `“${text(value)}”`;

// One line for a change someone made, as the audit trail recorded it.
function changeLine(entry: Extract<TimelineEntry, { type: "change" }>): string {
  const { detail } = entry;
  switch (entry.action) {
    case "person.rename":
      return detail.from ? `Name corrected from ${quoted(detail.from)} to ${quoted(detail.to)}` : `Name set to ${quoted(detail.to)}`;
    case "person.tag_add":
      return `Tagged ${quoted(detail.tag)}`;
    case "person.tag_remove":
      return `Tag ${quoted(detail.tag)} removed`;
    case "person.unsubscribe":
      return "Unsubscribed from email";
    case "person.merge":
      return detail.mergedName ? `Another record, ${quoted(detail.mergedName)}, was merged into this one` : "Another record was merged into this one";
    case "check_in.undo":
      return "A check-in was undone";
    default:
      return title(entry.action.replace(".", " "));
  }
}

function Entry({ entry }: { entry: TimelineEntry }) {
  if (entry.type === "rsvp")
    return (
      <>
        <p className="crm-what">
          RSVPed <b>{entry.status.replace(/_/g, " ")}</b> to <Link href={`/admin/events/${entry.eventId}`}>{entry.eventTitle}</Link>
        </p>
        <p className="crm-more">
          On {title(entry.source)}
          {entry.partySize > 1 && `, party of ${entry.partySize}`}
          {entry.eventStartsAt && `. Event date ${shortDate(entry.eventStartsAt)}`}
        </p>
        {entry.note && <p className="crm-quote">{entry.note}</p>}
        {entry.answers.length > 0 && (
          <dl className="crm-answers">
            {entry.answers.map((answer) => (
              <div key={answer.question}>
                <dt>{answer.question}</dt>
                <dd>{answer.answer}</dd>
              </div>
            ))}
          </dl>
        )}
      </>
    );
  if (entry.type === "check_in")
    return (
      <>
        <p className="crm-what">
          Checked in at <Link href={`/admin/events/${entry.eventId}`}>{entry.eventTitle}</Link>
        </p>
        <p className="crm-more">
          {entry.method === "self" ? "At the door, on their own phone" : entry.by ? `By ${entry.by}` : "By staff"}
          {entry.walkIn && ", as a walk-in"}
          {entry.partySize > 1 && `, party of ${entry.partySize}`}
        </p>
      </>
    );
  if (entry.type === "submission")
    return (
      <>
        <p className="crm-what">
          Sent the <b>{entry.label}</b> form
        </p>
        <dl className="crm-answers">
          {Object.entries(entry.answers).map(([field, answer]) => (
            <div key={field}>
              <dt>{title(field)}</dt>
              <dd>{Array.isArray(answer) ? answer.join(", ") : answer}</dd>
            </div>
          ))}
        </dl>
      </>
    );
  if (entry.type === "email_list")
    return (
      <>
        <p className="crm-what">{entry.change === "joined" ? "Joined the email list" : "Removed from the list in Resend"}</p>
        <p className="crm-more">
          {entry.email}
          {entry.change === "joined" && `, from ${title(entry.source)}`}
        </p>
      </>
    );
  if (entry.type === "note")
    return (
      <>
        <p className="crm-what">Note from {entry.by}</p>
        <p className="crm-quote">{entry.body}</p>
      </>
    );
  return (
    <>
      <p className="crm-what">{changeLine(entry)}</p>
      <p className="crm-more">
        By {entry.by}
        {entry.via === "mcp" && ", through an AI tool"}
        {entry.action === "check_in.undo" && text(entry.detail.name) && `. It was for ${text(entry.detail.name)}`}
      </p>
    </>
  );
}

// One person: who they are beside everything known about them, newest first.
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireMaster();
  const { id } = await params;
  const loaded = await loadPerson(session, id);
  if (!loaded.ok) {
    refused(loaded.reason);
    return (
      <CrmShell session={session} active="people">
        <CrmUnavailable href={`/admin/people/${id}`} />
      </CrmShell>
    );
  }
  const { person, notes, timeline, timelineTruncated, mergedFrom } = loaded.data;
  // An id that was merged into another record goes to the record that carries on.
  if (mergedFrom) redirect(`/admin/people/${person.id}`);
  if (!person.id) notFound();
  const name = person.name || "No name";
  // As long as one of their addresses could still be emailed.
  const canUnsubscribe = person.addresses.some((address) => address.status !== "unsubscribed");
  const mixed = new Set(person.addresses.map((address) => address.status)).size > 1;

  return (
    <CrmShell session={session} active="people">
      <Link href="/admin/people" className="crm-back">
        <svg className="icon back" aria-hidden="true">
          <use href="#right" />
        </svg>
        People
      </Link>
      <header className="crm-head">
        <h1>{name}</h1>
        {person.email && <p>{person.email}</p>}
      </header>

      <div className="crm-record">
        <section aria-labelledby="history-title">
          <h2 id="history-title">History</h2>
          {timeline.length === 0 && <p className="crm-none">Nothing on record yet.</p>}
          <ol className="crm-timeline">
            {timeline.map((entry, n) => (
              <li key={n} data-type={entry.type}>
                <time dateTime={entry.at ?? undefined} title={dateTime(entry.at)}>
                  {shortDate(entry.at) || "No date"}
                  <small>{clockTime(entry.at)}</small>
                </time>
                <div>
                  <Entry entry={entry} />
                </div>
              </li>
            ))}
          </ol>
          {timelineTruncated && <p className="crm-none">This is the most recent 300 entries. Older history is in the database.</p>}
        </section>

        <aside className="crm-panel" aria-label="Details">
          <section>
            <h2>Details</h2>
            <dl className="crm-props">
              <div>
                <dt>Name</dt>
                <dd>
                  {name}
                  {person.correctedName && <small>Corrected by staff</small>}
                  <NameEditor id={person.id} name={person.name ?? ""} />
                </dd>
              </div>
              <div>
                <dt>{person.emails.length === 1 ? "Email" : "Emails"}</dt>
                <dd>
                  {person.emails.length === 0 && "None on record"}
                  {person.addresses.map((address) => (
                    <span key={address.email} className="crm-mail">
                      {address.email}
                      {mixed && <small>{STATUS[address.status]}</small>}
                    </span>
                  ))}
                </dd>
              </div>
              <div>
                <dt>Email list</dt>
                <dd>
                  <span className="crm-status" data-status={person.emailStatus}>
                    {STATUS[person.emailStatus] ?? person.emailStatus}
                  </span>
                  {canUnsubscribe && <Unsubscribe id={person.id} name={name} />}
                </dd>
              </div>
              <div>
                <dt>First seen</dt>
                <dd>{shortDate(person.firstSeenAt) || "Unknown"}</dd>
              </div>
              <div>
                <dt>Last seen</dt>
                <dd>{shortDate(person.lastSeenAt) || "Unknown"}</dd>
              </div>
              <div>
                <dt>Events</dt>
                <dd>
                  {person.eventsAttended} checked in, {person.eventsGoing} said going, {person.eventsRsvped} RSVPed
                  {person.eventsJoined >= 2 && <small>Returning guest</small>}
                </dd>
              </div>
              <div>
                <dt>Website forms</dt>
                <dd>{person.submissionCount === 0 ? "None" : person.submissionKinds.map(title).join(", ")}</dd>
              </div>
            </dl>
          </section>

          <section>
            <h2>Tags</h2>
            <TagEditor id={person.id} tags={person.tags} />
          </section>

          <section>
            <h2>Notes</h2>
            <NoteForm id={person.id} />
            {notes.length > 0 && (
              <ul className="crm-notes">
                {notes.map((note) => (
                  <li key={note.id}>
                    <p>{note.body}</p>
                    <small>
                      {note.by}, {dateTime(note.at)}
                    </small>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h2>Same person twice?</h2>
            <p className="crm-more">
              {person.mergedCount > 0 && `${person.mergedCount === 1 ? "One other record has" : `${person.mergedCount} other records have`} been merged into this one. `}
              If they also appear under another email, the two records can be made one.
            </p>
            <Link href={`/admin/people/${person.id}/merge`} className="crm-link">
              Merge with another record
            </Link>
          </section>

          <section>
            <h2>Delete</h2>
            <p className="crm-more">Deleting here is the way to delete someone. Resend follows. Deleting a contact in Resend does not delete them: they are put back.</p>
            <DeletePerson id={person.id} name={name} />
          </section>
        </aside>
      </div>
    </CrmShell>
  );
}
