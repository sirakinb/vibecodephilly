import type { Metadata } from "next";
import Link from "next/link";
import { listPeople, loadPerson, type PersonSummary } from "@/lib/admin/crm";
import { shortDate } from "@/lib/door/format";
import { UUID } from "@/lib/door/rules";
import { CrmShell, CrmUnavailable, refused, requireMaster } from "../../../crm-shell";
import { MergeConfirm } from "../../../crm-ui";

export const metadata: Metadata = { title: "Merge records", robots: { index: false, follow: false } };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

function Card({ person, note }: { person: PersonSummary & { createdAt?: string }; note: string }) {
  return (
    <div className="crm-card">
      <p className="crm-more">{note}</p>
      <h2>{person.name || "No name"}</h2>
      <dl className="crm-props">
        <div>
          <dt>{person.emails.length === 1 ? "Email" : "Emails"}</dt>
          <dd>{person.emails.length ? person.emails.join(", ") : "None on record"}</dd>
        </div>
        <div>
          <dt>Events</dt>
          <dd>
            {person.eventsAttended} checked in, {person.eventsRsvped} RSVPed
          </dd>
        </div>
        <div>
          <dt>First seen</dt>
          <dd>{shortDate(person.firstSeenAt) || "Unknown"}</dd>
        </div>
      </dl>
    </div>
  );
}

// Two steps: find the other record, then look at both side by side and confirm.
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireMaster();
  const { id } = await params;
  const query = await searchParams;
  const [q, withId] = [one(query.q).slice(0, 200), one(query.with)];

  const loaded = await loadPerson(session, id);
  if (!loaded.ok) {
    refused(loaded.reason);
    return (
      <CrmShell session={session} active="people">
        <CrmUnavailable href={`/admin/people/${id}/merge`} />
      </CrmShell>
    );
  }
  const { person } = loaded.data;
  const other = UUID.test(withId) && withId !== person.id ? await loadPerson(session, withId) : null;
  const found = !other && q.trim() ? await listPeople(session, { q }) : null;
  const candidates = found?.ok ? found.data.people.filter((p) => p.id !== person.id).slice(0, 12) : [];
  const second = other?.ok && other.data.person.id !== person.id ? other.data.person : null;
  // The older record is the one that carries on, as when the sync merges two people.
  const keeping = second && (second.createdAt < person.createdAt || (second.createdAt === person.createdAt && second.id < person.id)) ? second : person;

  return (
    <CrmShell session={session} active="people">
      <Link href={`/admin/people/${person.id}`} className="crm-back">
        <svg className="icon back" aria-hidden="true">
          <use href="#right" />
        </svg>
        {person.name || "Back"}
      </Link>
      <header className="crm-head">
        <h1>Merge records</h1>
        <p>For one human who is in People twice.</p>
      </header>

      {second ? (
        <>
          <div className="crm-pairing">
            <Card person={person} note={keeping.id === person.id ? "Carries on" : "Becomes part of the other"} />
            <Card person={second} note={keeping.id === second.id ? "Carries on" : "Becomes part of the other"} />
          </div>
          <MergeConfirm id={person.id} otherId={second.id} keeping={keeping.name || "the first one"} />
          <Link href={`/admin/people/${person.id}/merge`} className="crm-link">
            Choose someone else
          </Link>
        </>
      ) : (
        <>
          <form className="crm-filter-row crm-find" role="search" action={`/admin/people/${person.id}/merge`}>
            <label className="crm-search">
              <span className="desk-hide">Find the other record by name or email</span>
              <input type="search" name="q" defaultValue={q} placeholder="Find the other record by name or email" autoComplete="off" autoFocus />
            </label>
            <button type="submit" className="crm-button">
              Search
            </button>
          </form>
          {other && !second && <p className="crm-none">That record is not there, or is this same one.</p>}
          {q.trim() && candidates.length === 0 && <p className="crm-none">Nobody else matches. Try their other email, or fewer letters.</p>}
          {candidates.length > 0 && (
            <ul className="crm-choices">
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <Link href={`/admin/people/${person.id}/merge?with=${candidate.id}`} prefetch={false}>
                    <b>{candidate.name || "No name"}</b>
                    <span>{candidate.emails.join(", ") || "No email"}</span>
                    <span>
                      {candidate.eventsAttended} checked in, {candidate.eventsRsvped} RSVPed
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </CrmShell>
  );
}
