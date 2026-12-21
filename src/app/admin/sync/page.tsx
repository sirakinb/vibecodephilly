import type { Metadata } from "next";
import { syncHealth, type SyncRun, type SyncSource } from "@/lib/admin/crm";
import { dateTime } from "@/lib/door/format";
import { CrmShell, CrmUnavailable, SOURCE_NAMES, refused, requireMaster } from "../crm-shell";
import { RunSync } from "../crm-ui";

export const metadata: Metadata = { title: "Sync health", robots: { index: false, follow: false } };

const README = "https://github.com/sirakinb/vibecodephilly/blob/main/README.md";
const WHAT: Record<string, string> = {
  partiful: "Events hosted on Partiful and their guests",
  eventbrite: "Events on Eventbrite and their attendees",
  resend_pull: "Unsubscribes and changes made in Resend",
  resend_push: "New people, names and unsubscribes sent to Resend",
  people: "Gives every row its person and keeps the People list current",
};
const STATE: Record<SyncSource["status"], string> = { ok: "Working", failing: "Failing", stale: "Stopped", waiting: "Not run yet" };
const LABELS: Record<string, string> = { people: "People", events: "Events", registrations: "RSVPs", email_contacts: "Email addresses", unsubscribed: "Unsubscribed", waiting_for_resend: "Waiting to go to Resend", without_person: "Rows with no person yet" };

// What a run did, as a short sentence: its counts, without the ones that are zero.
const counts = (run: SyncRun) =>
  Object.entries(run.counts)
    .filter(([, n]) => n > 0)
    .map(([key, n]) => `${n} ${key.replace(/_/g, " ")}`)
    .join(", ") || "Nothing to change";

// What to do about a source that is not working, most of all Partiful.
function Trouble({ source }: { source: SyncSource }) {
  const name = SOURCE_NAMES[source.source] ?? source.source;
  const partiful = source.source === "partiful";
  return (
    <div className="crm-trouble" role="alert">
      <h2>
        {source.status === "stale" ? `The ${name} sync has stopped running` : source.status === "failing" ? `The ${name} sync is failing` : `The ${name} sync needs a look`}
      </h2>
      {partiful && source.status === "failing" && <p>New RSVPs on Partiful are not reaching the door list or People. Everything else carries on.</p>}
      {source.status === "stale" && <p>It was due a while ago and has not run. If every source says this, the schedule itself has stopped: redeploy the Worker.</p>}
      {source.lastError && (
        <p>
          The last error was: <code>{source.lastError}</code>
          {source.consecutiveFailures > 1 && `, ${source.consecutiveFailures} runs in a row`}.
        </p>
      )}
      {source.warning && <p>{source.warning}</p>}
      <p>
        {partiful ? "Usually this means the saved Partiful sign-in has ended. Sign in again and save the new token, then run it now. " : "Run it now to see whether it has cleared. "}
        <a href={`${README}${partiful ? "#when-partiful-breaks" : "#reading-health"}`} target="_blank" rel="noopener">
          {partiful ? "What to do when Partiful breaks" : "How to read sync health"}
        </a>
      </p>
      <RunSync source={source.source} name={name} />
    </div>
  );
}

export default async function Page() {
  const session = await requireMaster();
  const loaded = await syncHealth(session);
  if (!loaded.ok) {
    refused(loaded.reason);
    return (
      <CrmShell session={session} active="sync">
        <CrmUnavailable href="/admin/sync" />
      </CrmShell>
    );
  }
  const { sources, totals, runs, now } = loaded.data;
  // Partiful first: it is the one that can break without warning.
  const troubled = sources.filter((s) => s.status === "failing" || s.status === "stale" || s.warning).sort((a, b) => Number(b.source === "partiful") - Number(a.source === "partiful"));
  const waiting = sources.filter((s) => s.status === "waiting").length;
  return (
    <CrmShell session={session} active="sync">
      <header className="crm-head">
        <h1>Sync health</h1>
        <p>
          {troubled.length > 0 ? `${troubled.length} of ${sources.length} need attention.` : waiting > 0 ? `Nothing is failing. ${waiting === 1 ? "One source has" : `${waiting} sources have`} not run yet.` : "Everything is in step."} Checked {dateTime(now)}.
        </p>
      </header>
      {troubled.map((source) => (
        <Trouble key={source.source} source={source} />
      ))}

      <div className="crm-scroll">
        <table className="crm-table crm-sync">
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">State</th>
              <th scope="col">Last worked</th>
              <th scope="col">Next look</th>
              <th scope="col">
                <span className="desk-hide">Run</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sources.map((source) => (
              <tr key={source.source}>
                <th scope="row">
                  {SOURCE_NAMES[source.source] ?? source.source}
                  <small>{WHAT[source.source]}</small>
                </th>
                <td className="crm-cell-state">
                  <span className="crm-status" data-status={source.status}>
                    {source.running ? "Running now" : STATE[source.status]}
                  </span>
                </td>
                <td className="crm-quiet" data-label="Last worked">
                  {dateTime(source.lastSuccessAt) || "Never"}
                </td>
                <td className="crm-quiet" data-label="Next look">
                  {dateTime(source.nextDueAt) || "At the next minute"}
                </td>
                <td className="crm-cell-run">
                  <RunSync source={source.source} name={SOURCE_NAMES[source.source] ?? source.source} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section aria-labelledby="totals-title">
        <h2 id="totals-title">In the database</h2>
        <dl className="crm-totals">
          {Object.entries(LABELS).map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{(totals[key] ?? 0).toLocaleString("en-US")}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="runs-title">
        <h2 id="runs-title">Recent runs</h2>
        {runs.length === 0 ? (
          <p className="crm-none">No runs yet. A run that finds nothing to do leaves no line here.</p>
        ) : (
          <div className="crm-scroll">
            <table className="crm-table crm-runs">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Source</th>
                  <th scope="col">Result</th>
                  <th scope="col">What it did</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td className="crm-quiet crm-cell-when">{dateTime(run.startedAt)}</td>
                    <td className="crm-cell-source">
                      {SOURCE_NAMES[run.source] ?? run.source}
                      {run.startedBy === "manual" && <small>Run by hand</small>}
                    </td>
                    <td className="crm-cell-state">
                      <span className="crm-status" data-status={run.ok ? "ok" : "failing"}>
                        {run.ok ? "Worked" : "Failed"}
                      </span>
                    </td>
                    <td className="crm-quiet crm-cell-what">{run.ok ? counts(run) : run.error}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </CrmShell>
  );
}
