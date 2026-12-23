import type { Metadata } from "next";
import Link from "next/link";
import { listSubmissions, wholeAnswers, type SubmissionSummary } from "@/lib/admin/crm";
import { DRAFT_TABS, ENTRY_NAMES, FORM_TABS, PARTNER_INTERESTS, formsHref, glance, inFormOrder, isInterest, isKind, shortLink, type Answer } from "@/lib/admin/forms";
import { clockTime, dateTime, shortDate } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, refused, requireMaster } from "../crm-shell";
import "./forms.css";

export const metadata: Metadata = { title: "Forms", robots: { index: false, follow: false } };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

// An answer as text, or as a link out when it is a whole web address. The referrer is
// withheld so the site that opens never learns this page's address.
function Value({ answer, short }: { answer: Answer; short?: boolean }) {
  if (!answer.href) return <>{answer.text}</>;
  return (
    <a href={answer.href} target="_blank" rel="noopener noreferrer" className="forms-out">
      {short ? shortLink(answer.href) : answer.text}
      <svg className="icon" aria-hidden="true">
        <use href="#out" />
      </svg>
    </a>
  );
}

// Every question on the form, in the form's order and wording, with what was said.
function Detail({ entry, answers }: { entry: SubmissionSummary; answers: SubmissionSummary["answers"] }) {
  return (
    <div className="forms-detail">
      <dl className="forms-answers">
        {inFormOrder(entry.kind, entry.name, entry.email, answers).map((answer) => (
          <div key={answer.field}>
            <dt>{answer.label}</dt>
            <dd data-long={answer.long || undefined} data-blank={!answer.text || undefined}>
              {answer.text ? <Value answer={answer} /> : "Not answered"}
              {answer.cut && <small>Only the start of this answer is shown here.{entry.personId && " The whole of it is on their record."}</small>}
            </dd>
          </div>
        ))}
      </dl>
      <p className="forms-foot">
        {entry.personId ? (
          <Link href={`/admin/people/${entry.personId}`} prefetch={false} className="forms-button">
            Open their record
          </Link>
        ) : (
          <span>Their record is still being made. It will be linked here within five minutes.</span>
        )}
        <small>
          {entry.label}, sent {dateTime(entry.submittedAt)}
        </small>
      </p>
    </div>
  );
}

// What people sent through the website's forms, newest first. Which form, which page
// and which entry is open are all in the address.
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireMaster();
  const params = await searchParams;
  const [kind, cursor, open] = [one(params.kind), one(params.cursor), one(params.open)];
  // Partner inquiries can be narrowed to one interest, such as hiring.
  const interest = kind === "partner" && isInterest(one(params.interest)) ? one(params.interest) : "";
  const loaded = await listSubmissions(session, { kind, interest, cursor });
  if (!loaded.ok) {
    refused(loaded.reason);
    return (
      <CrmShell session={session} active="forms">
        <CrmUnavailable href={formsHref({ kind, interest })} />
      </CrmShell>
    );
  }
  const { submissions, next } = loaded.data;
  const opened = submissions.find((entry) => entry.id === open);
  const openedAnswers = opened ? await wholeAnswers(session, opened) : null;
  const tabs = [...FORM_TABS, ...DRAFT_TABS.filter((tab) => tab.kind === kind)];
  // The number is known only when the whole list fits on this page.
  const all = !cursor && !next && submissions.length > 0;

  return (
    <CrmShell session={session} active="forms">
      <header className="crm-head">
        <h1>Forms</h1>
        <p>{all ? `${submissions.length} ${submissions.length === 1 ? "entry" : "entries"} sent through the website, newest first.` : "What people sent through the website’s forms, newest first."}</p>
      </header>
      <div className="forms">
        <div className="forms-tabs" role="navigation" aria-label="Which form">
          <Link href={formsHref()} prefetch={false} aria-current={kind ? undefined : "page"}>
            All
          </Link>
          {tabs.map((tab) => (
            <Link key={tab.kind} href={formsHref({ kind: tab.kind })} prefetch={false} aria-current={kind === tab.kind ? "page" : undefined}>
              {tab.label}
            </Link>
          ))}
        </div>
        {kind === "partner" && (
          <div className="forms-tabs forms-narrow" role="navigation" aria-label="Which interest">
            <Link href={formsHref({ kind })} prefetch={false} aria-current={interest ? undefined : "page"}>
              Any interest
            </Link>
            {PARTNER_INTERESTS.map((item) => (
              <Link key={item.value} href={formsHref({ kind, interest: item.value })} prefetch={false} aria-current={interest === item.value ? "page" : undefined}>
                {item.label}
              </Link>
            ))}
          </div>
        )}
        {submissions.length === 0 ? (
          <p className="crm-none">
            {cursor
              ? "Nothing older than that."
              : interest
                ? "No partner inquiries with that interest yet."
                : `No ${isKind(kind) ? ENTRY_NAMES[kind] : "form entries"} yet. When someone sends ${kind ? "that form" : "a form"} on the website, it shows up here straight away.`}
          </p>
        ) : (
          <div className="forms-table" data-one={kind ? "" : undefined}>
            <div className="forms-cols" aria-hidden="true">
              <span>Who</span>
              {!kind && <span>Form</span>}
              <span>At a glance</span>
              <span>Sent</span>
            </div>
            <ol className="forms-list">
              {submissions.map((entry) => {
                const isOpen = entry.id === opened?.id;
                return (
                  <li key={entry.id} id={`entry-${entry.id}`} data-open={isOpen ? "" : undefined}>
                    <div className="forms-row">
                      <div className="forms-who">
                        {entry.personId ? (
                          <Link href={`/admin/people/${entry.personId}`} prefetch={false}>
                            {entry.name}
                          </Link>
                        ) : (
                          <b>{entry.name}</b>
                        )}
                        <span>{entry.email}</span>
                      </div>
                      {!kind && <p className="forms-kind">{entry.label}</p>}
                      <dl className="forms-glance">
                        {glance(entry.kind, entry.answers).map((answer) => (
                          <div key={answer.field}>
                            <dt>{answer.label}</dt>
                            <dd>
                              <Value answer={answer} short />
                            </dd>
                          </div>
                        ))}
                      </dl>
                      <time className="forms-when" dateTime={entry.submittedAt} title={dateTime(entry.submittedAt)}>
                        {shortDate(entry.submittedAt)}
                        <small>{clockTime(entry.submittedAt)}</small>
                      </time>
                      <Link
                        href={formsHref({ kind, interest, cursor, open: isOpen ? undefined : entry.id })}
                        prefetch={false}
                        scroll={false}
                        className="forms-button forms-open"
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? "Close" : "Open"} the entry from ${entry.name}`}
                      >
                        {isOpen ? "Close" : "Open"}
                      </Link>
                    </div>
                    {isOpen && openedAnswers && <Detail entry={entry} answers={openedAnswers} />}
                  </li>
                );
              })}
            </ol>
          </div>
        )}
        {(next || cursor) && (
          <div className="crm-pages" role="navigation" aria-label="Pages">
            {cursor ? (
              <Link href={formsHref({ kind, interest })} prefetch={false}>
                Newest
              </Link>
            ) : (
              <span aria-disabled="true">Newest</span>
            )}
            {next ? (
              <Link href={formsHref({ kind, interest, cursor: next })} prefetch={false}>
                Older
              </Link>
            ) : (
              <span aria-disabled="true">Older</span>
            )}
          </div>
        )}
      </div>
    </CrmShell>
  );
}
