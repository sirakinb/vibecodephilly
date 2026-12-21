import type { Metadata } from "next";
import Link from "next/link";
import { listPeople, peopleOptions, peopleQuery, type PeopleFilters as Filters } from "@/lib/admin/crm";
import { shortDate } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, refused, requireMaster } from "../crm-shell";
import { PeopleFilters } from "../crm-ui";

export const metadata: Metadata = { title: "People", robots: { index: false, follow: false } };

const STATUS: Record<string, string> = { subscribed: "Subscribed", unsubscribed: "Unsubscribed", removed: "Removed in Resend", none: "No email" };
const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

// Everyone, a page at a time. Search, filters and the page are all in the address.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireMaster();
  const params = await searchParams;
  const filters: Filters = {
    q: one(params.q),
    status: one(params.status),
    event: one(params.event),
    eventMode: one(params.eventMode),
    form: one(params.form),
    tag: one(params.tag),
    sort: one(params.sort),
    attended: one(params.attended) === "1",
    returning: one(params.returning) === "1",
  };
  const [listed, options] = await Promise.all([listPeople(session, { ...filters, cursor: one(params.cursor) }), peopleOptions(session)]);
  if (!listed.ok) refused(listed.reason);
  if (!listed.ok || !options.ok)
    return (
      <CrmShell session={session} active="people">
        <CrmUnavailable href="/admin/people" />
      </CrmShell>
    );

  const { people, total, totalCapped, next, previous, sort } = listed.data;
  const filtered = Boolean(filters.q || filters.status || filters.event || filters.form || filters.tag || filters.attended || filters.returning);
  const count = `${totalCapped ? "1,000+" : total.toLocaleString("en-US")} ${total === 1 ? "person" : "people"}`;
  const page = (cursor: string) => `/admin/people${peopleQuery({ ...filters, sort, cursor })}`;
  return (
    <CrmShell session={session} active="people">
      <header className="crm-head">
        <h1>People</h1>
        <p>{filtered ? `${count} match` : count}</p>
      </header>
      <PeopleFilters
        values={{ q: filters.q ?? "", status: filters.status ?? "", event: filters.event ?? "", eventMode: filters.eventMode || "any", form: filters.form ?? "", tag: filters.tag ?? "", sort, attended: Boolean(filters.attended), returning: Boolean(filters.returning) }}
        options={{ events: options.data.events, forms: options.data.forms, tags: options.data.tags }}
      />
      {people.length === 0 ? (
        <p className="crm-none">{filtered ? "Nobody matches. Clear a filter, or search for fewer letters." : "Nobody yet. People appear here when they RSVP, check in, send a form or join the email list."}</p>
      ) : (
        <div className="crm-scroll">
          <table className="crm-table crm-people">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Email list</th>
                <th scope="col" className="num">
                  RSVPs
                </th>
                <th scope="col" className="num">
                  Checked in
                </th>
                <th scope="col">Website forms</th>
                <th scope="col">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => (
                <tr key={person.id}>
                  <th scope="row">
                    <Link href={`/admin/people/${person.id}`} prefetch={false} className="crm-row-link">
                      {person.name || "No name"}
                    </Link>
                    {person.tags.map((tag) => (
                      <span key={tag} className="tag">
                        {tag}
                      </span>
                    ))}
                  </th>
                  <td className="crm-quiet crm-cell-mail">{person.email ?? ""}</td>
                  <td>
                    <span className="crm-status" data-status={person.emailStatus}>
                      {STATUS[person.emailStatus] ?? person.emailStatus}
                    </span>
                  </td>
                  <td className="num" data-label="RSVPs">
                    {person.eventsRsvped || ""}
                  </td>
                  <td className="num" data-label="Checked in">
                    {person.eventsAttended || ""}
                  </td>
                  <td className="crm-quiet" data-label="Website forms">
                    {person.submissionKinds.map((kind) => kind.charAt(0).toUpperCase() + kind.slice(1)).join(", ")}
                  </td>
                  <td className="crm-quiet crm-date" data-label="Last seen">
                    {shortDate(person.lastSeenAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(next || previous) && (
        <div className="crm-pages" role="navigation" aria-label="Pages">
          {previous ? (
            <Link href={page(previous)} prefetch={false} scroll>
              Previous
            </Link>
          ) : (
            <span aria-disabled="true">Previous</span>
          )}
          {next ? (
            <Link href={page(next)} prefetch={false} scroll>
              Next
            </Link>
          ) : (
            <span aria-disabled="true">Next</span>
          )}
        </div>
      )}
    </CrmShell>
  );
}
