"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Dialog } from "@/components/panels";
import { MONTHS, clockTime, shortDate } from "@/lib/door/format";
import type { Role } from "@/lib/door/rules";
import type { GuestRow, Insights, Snapshot, WalkInRow } from "@/lib/door/types";
import { staffCheckIn, staffFind, staffInsights, staffUndo, staffWalkIn, type StaffResult } from "../../actions";

// How often a screen asks whether anything changed (one small row each time), and how
// often it reloads the whole list regardless, which is what picks up RSVPs imported
// during the event. The full reload is the costly one: it reads every registration, so
// it runs every five minutes. Any check-in or undo reloads the list at once anyway.
const BEAT_MS = 4000;
const FULL_EVERY = 75;

const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const platforms = (sources: string[]) => sources.map(title).join(" and ");

// An id for one tap, so a double tap or a retry lands on the same check-in.
function tapId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

type Arrived = "all" | "out" | "in";
type Panel = { kind: "walk-in"; id: string } | { kind: "guest"; id: string; name: string } | null;

export function Live({ eventId, role, initial }: { eventId: string; role: Role; initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [query, setQuery] = useState("");
  const [arrived, setArrived] = useState<Arrived>("all");
  const [status, setStatus] = useState("any");
  // Rows with a request in flight: shown in their new state straight away.
  const [saving, setSaving] = useState<Record<string, "in" | "out">>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [online, setOnline] = useState(true);
  // For door roles, who an exact email belongs to (the server answers with ids only).
  const [byEmail, setByEmail] = useState<{ email: string; ids: string[] } | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const version = useRef(initial.version);
  const busy = useRef(new Set<string>());
  const lookup = useRef<number | undefined>(undefined);
  const searchField = useRef<HTMLInputElement>(null);
  const pinned = useRef<HTMLDivElement>(null);
  const below = useRef<HTMLParagraphElement>(null);
  const master = role === "master";
  const router = useRouter();

  // Newer wins. A slow reply can never put an older list back on screen.
  function apply(next: Snapshot) {
    if (next.version < version.current) return;
    version.current = next.version;
    setSnapshot(next);
  }

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    let asking = false;
    let beats = 0;
    async function beat() {
      window.clearTimeout(timer);
      if (document.visibilityState === "visible" && !asking) {
        asking = true;
        beats++;
        try {
          const res = await fetch(`/admin/events/${eventId}/live${beats % FULL_EVERY === 0 ? "" : `?v=${version.current}`}`, { cache: "no-store" });
          if (res.status === 401) {
            // Signed out, expired or revoked: stop asking and go to the sign-in page.
            stopped = true;
            router.replace("/admin/login");
            return;
          }
          const body = (await res.json()) as { ok?: boolean; snapshot?: Snapshot };
          if (stopped) return;
          setOnline(res.ok && body.ok === true);
          if (res.ok && body.snapshot && body.snapshot.version >= version.current) {
            version.current = body.snapshot.version;
            setSnapshot(body.snapshot);
          }
        } catch {
          if (!stopped) setOnline(false);
        } finally {
          asking = false;
        }
      }
      if (!stopped) timer = window.setTimeout(beat, BEAT_MS);
    }
    timer = window.setTimeout(beat, BEAT_MS);
    // Catch up the moment the tablet is picked back up.
    const wake = () => {
      if (document.visibilityState === "visible") void beat();
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearTimeout(lookup.current);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [eventId, router]);

  // Sends one change for one row and shows the result. Returns whether it worked.
  async function change(rowId: string, to: "in" | "out", send: () => Promise<StaffResult<{ snapshot: Snapshot }>>, failed: string): Promise<boolean> {
    if (busy.current.has(rowId)) return false;
    busy.current.add(rowId);
    setSaving((now) => ({ ...now, [rowId]: to }));
    setNotice(null);
    let result: StaffResult<{ snapshot: Snapshot }>;
    try {
      result = await send();
    } catch {
      result = { ok: false, reason: "unavailable" };
    }
    busy.current.delete(rowId);
    setSaving((now) => {
      const rest = { ...now };
      delete rest[rowId];
      return rest;
    });
    if (result.ok) {
      apply(result.data.snapshot);
      return true;
    }
    if (result.reason === "login") router.replace("/admin/login");
    else setNotice(failed);
    return false;
  }

  const checkIn = (guest: GuestRow) => {
    const id = tapId();
    return change(guest.id, "in", () => staffCheckIn(eventId, id, guest.id), `${guest.name} was not checked in. Check the connection and tap again.`);
  };
  const undo = (rowId: string, name: string, checkInId: string) => change(rowId, "out", () => staffUndo(eventId, checkInId), `${name} is still checked in. Check the connection and tap Undo again.`);

  function search(value: string) {
    setQuery(value);
    window.clearTimeout(lookup.current);
    const email = value.trim().toLowerCase();
    // The master role has emails on screen and searches them directly. Door roles do
    // not, so a complete address is looked up on the server instead.
    if (master || !/^\S+@\S+\.\S+$/.test(email)) return;
    lookup.current = window.setTimeout(async () => {
      try {
        const found = await staffFind(eventId, email);
        if (found.ok) setByEmail({ email, ids: found.data.ids });
      } catch {
        // The name search still works; nothing to show.
      }
    }, 350);
  }

  const q = query.trim().toLowerCase();
  // On a phone or an iPad the count and search stay at the top of the screen. When a
  // search or a filter shortens the list, the page can settle with the first matches
  // underneath them, so bring the top of the list back into view. With a mouse there is
  // no such bar and this does nothing.
  useEffect(() => {
    const bar = pinned.current;
    const first = below.current;
    if (!bar || !first || getComputedStyle(bar).position !== "sticky") return;
    const hidden = bar.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
    if (hidden > 0) window.scrollBy({ top: -hidden, behavior: "instant" });
  }, [q, arrived, status]);
  const matches = (row: { id: string; name: string; email?: string | null }) =>
    !q || row.name.toLowerCase().includes(q) || Boolean(row.email?.toLowerCase().includes(q)) || (byEmail?.email === q && byEmail.ids.includes(row.id));
  const isIn = (row: GuestRow) => (saving[row.id] ? saving[row.id] === "in" : Boolean(row.checkIn));

  const statuses = [...new Set(snapshot.guests.map((g) => g.status))];
  const guests = snapshot.guests.filter((g) => matches(g) && (arrived === "all" || (arrived === "in") === isIn(g)) && (status === "any" || g.status === status));
  const walkIns = arrived === "out" || status !== "any" ? [] : snapshot.walkIns.filter((w) => matches(w) && saving[w.id] !== "out");
  // "First time" is only worth showing when the records can tell guests apart. With
  // no earlier events on record nobody is known to be returning, and tagging the whole
  // room as first-timers would be wrong for every regular.
  const knowsRegulars = snapshot.guests.some((g) => g.returning === true) || snapshot.walkIns.some((w) => w.returning === true);
  const { counts } = snapshot;
  const share = counts.expected ? Math.min(100, Math.round((counts.checkedIn / counts.expected) * 100)) : 0;
  const breakdown = (
    <>
      {counts.checkedInGuests} of {snapshot.guests.length} RSVPs checked in. {counts.walkIns === 1 ? "1 walk-in." : `${counts.walkIns} walk-ins.`} Expecting {counts.expectedGuests} going, {counts.expected} with their guests.
    </>
  );

  return (
    <>
      {/* On a phone or an iPad the count, the search and the filters stay at the top of
          the screen together as the list scrolls (door.css). With a mouse this wrapper
          does nothing: the count scrolls away and the search and filters stay. */}
      <div className="desk-stick" ref={pinned}>
        <section className="desk-count" aria-label="Arrivals">
          <p className="desk-big" aria-live="polite">
            <b>{counts.checkedIn}</b>
            <span>
              of {counts.expected} people in
              <small className="desk-live" data-off={!online || undefined}>
                <i></i>
                {online ? "Live" : "Reconnecting"}
              </small>
            </span>
          </p>
          <div className="desk-bar" role="presentation">
            <i style={{ width: `${share}%` }}></i>
          </div>
          <p className="desk-sub">{breakdown}</p>
        </section>

        <div className="desk-tools">
          <div className="desk-search">
            <label>
              <span className="desk-hide">Search by name or email</span>
              <input ref={searchField} type="search" value={query} onChange={(e) => search(e.target.value)} placeholder="Search by name or email" autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="search" />
            </label>
            {/* Touch screens only: one tap to empty the box for the next guest, keyboard still up. */}
            {query && (
              <button
                type="button"
                className="desk-clear"
                aria-label="Clear the search"
                onClick={() => {
                  search("");
                  searchField.current?.focus();
                }}
              >
                <svg className="icon" aria-hidden="true">
                  <use href="#close" />
                </svg>
              </button>
            )}
          </div>
          <div className="desk-filters">
            <div className="choices" role="group" aria-label="Arrival">
              {(["all", "out", "in"] as const).map((value) => (
                <label key={value}>
                  <input type="radio" name="arrived" checked={arrived === value} onChange={() => setArrived(value)} />
                  {value === "all" ? "Everyone" : value === "out" ? "Still to come" : "Checked in"}
                </label>
              ))}
            </div>
            <label className="desk-select">
              <span className="desk-hide">RSVP</span>
              <select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="any">Any RSVP</option>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {title(s)}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="pill dark desk-add" onClick={() => setPanel({ kind: "walk-in", id: tapId() })}>
              Add a walk-in
            </button>
          </div>
        </div>
      </div>
      {/* The same line as under the count, for a touch screen, where it scrolls with the list. */}
      <p className="desk-sub desk-sub-below" ref={below}>
        {breakdown}
      </p>

      {notice && (
        <p className="door-problem desk-notice" role="alert">
          {notice}
        </p>
      )}

      <ul className="desk-list" aria-label="Guests">
        {guests.map((guest) => {
          const inNow = isIn(guest);
          const pending = Boolean(saving[guest.id]);
          return (
            <li key={guest.id} className="desk-row" data-in={inNow || undefined}>
              <div className="desk-guest">
                {master ? (
                  <button type="button" className="desk-name" onClick={() => setPanel({ kind: "guest", id: guest.id, name: guest.name })}>
                    {guest.name}
                  </button>
                ) : (
                  <strong className="desk-name">{guest.name}</strong>
                )}
                {master && guest.email && <span className="desk-mail">{guest.email}</span>}
                <span className="desk-tags">
                  <span className="tag" data-status={guest.status}>
                    {title(guest.status)}
                  </span>
                  {guest.partySize > 1 && <span className="tag">Party of {guest.partySize}</span>}
                  {guest.returning === false && knowsRegulars && <span className="tag" data-new>First time</span>}
                  {guest.returning === true && <span className="tag">Returning</span>}
                  <span className="desk-from">{platforms(guest.sources)}</span>
                </span>
              </div>
              <div className="desk-act">
                {inNow ? (
                  <>
                    <span className="desk-in">{pending || !guest.checkIn ? "Saving…" : `In at ${clockTime(guest.checkIn.at)}`}</span>
                    {guest.checkIn && (
                      <button type="button" className="door-alt" disabled={pending} onClick={() => undo(guest.id, guest.name, guest.checkIn!.id)}>
                        Undo
                      </button>
                    )}
                  </>
                ) : (
                  <button type="button" className="pill desk-check" disabled={pending} onClick={() => checkIn(guest)}>
                    {pending ? "Saving…" : "Check in"}
                  </button>
                )}
              </div>
            </li>
          );
        })}
        {walkIns.map((guest: WalkInRow) => (
          <li key={guest.id} className="desk-row" data-in>
            <div className="desk-guest">
              {master ? (
                <button type="button" className="desk-name" onClick={() => setPanel({ kind: "guest", id: guest.id, name: guest.name })}>
                  {guest.name}
                </button>
              ) : (
                <strong className="desk-name">{guest.name}</strong>
              )}
              {master && guest.email && <span className="desk-mail">{guest.email}</span>}
              <span className="desk-tags">
                <span className="tag" data-status="walk-in">
                  Walk-in
                </span>
                {guest.checkIn.partySize > 1 && <span className="tag">Party of {guest.checkIn.partySize}</span>}
                {guest.returning === true && <span className="tag">Returning</span>}
              </span>
            </div>
            <div className="desk-act">
              <span className="desk-in">In at {clockTime(guest.checkIn.at)}</span>
              <button type="button" className="door-alt" onClick={() => undo(guest.id, guest.name, guest.checkIn.id)}>
                Undo
              </button>
            </div>
          </li>
        ))}
      </ul>
      {guests.length + walkIns.length === 0 && (
        <p className="desk-empty">
          {snapshot.guests.length + snapshot.walkIns.length === 0 ? "No RSVPs for this event yet. Anyone who arrives can be added as a walk-in." : "Nobody matches. Clear the search or filters, or add them as a walk-in."}
        </p>
      )}

      {panel?.kind === "walk-in" && (
        <Dialog className="desk-dialog" onClose={() => setPanel(null)}>
          <WalkInForm
            starting={/^\S+@\S+\.\S+$/.test(query.trim()) ? { name: "", email: query.trim() } : { name: query.trim(), email: "" }}
            onAdd={async (walkIn) => {
              const added = await change(panel.id, "in", () => staffWalkIn(eventId, panel.id, walkIn), `${walkIn.name} was not added. Check the connection and try again.`);
              if (added) setPanel(null);
              return added;
            }}
          />
        </Dialog>
      )}
      {panel?.kind === "guest" && (
        <Dialog className="desk-dialog" onClose={() => setPanel(null)}>
          <GuestInsights eventId={eventId} id={panel.id} name={panel.name} />
        </Dialog>
      )}
    </>
  );
}

function WalkInForm({ starting, onAdd }: { starting: { name: string; email: string }; onAdd: (walkIn: { name: string; email: string; partySize: number }) => Promise<boolean> }) {
  const [name, setName] = useState(starting.name);
  const [email, setEmail] = useState(starting.email);
  const [partySize, setPartySize] = useState(1);
  const [state, setState] = useState<"ready" | "saving" | "failed">("ready");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (state === "saving") return;
    setState("saving");
    setState((await onAdd({ name, email, partySize })) ? "ready" : "failed");
  }
  return (
    <form className="entry desk-form" onSubmit={submit}>
      <h2 id="popup-title">Add a walk-in</h2>
      <label className="field">
        Full name
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} autoComplete="off" autoCapitalize="words" autoFocus />
      </label>
      <label className="field">
        Email <small>Optional</small>
        <input type="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      </label>
      <div className="field">
        <span id="party-label">People in their party</span>
        <div className="desk-stepper" role="group" aria-labelledby="party-label">
          <button type="button" className="circle" aria-label="One fewer" disabled={partySize <= 1} onClick={() => setPartySize((n) => Math.max(1, n - 1))}>
            −
          </button>
          <output aria-live="polite">{partySize}</output>
          <button type="button" className="circle" aria-label="One more" disabled={partySize >= 20} onClick={() => setPartySize((n) => Math.min(20, n + 1))}>
            +
          </button>
        </div>
      </div>
      {state === "failed" && (
        <p className="door-problem" role="alert">
          That didn’t save. Check the name and email, then try again.
        </p>
      )}
      <button type="submit" className="pill pink lift door-go" disabled={state === "saving"}>
        {state === "saving" ? "Saving…" : "Check in"}
      </button>
    </form>
  );
}

// Everything known about one guest, across events and the website. Master role only:
// the server refuses anyone else.
function GuestInsights({ eventId, id, name }: { eventId: string; id: string; name: string }) {
  const [loaded, setLoaded] = useState<{ insights: Insights | null } | "failed" | null>(null);
  const router = useRouter();
  useEffect(() => {
    let current = true;
    staffInsights(eventId, id)
      .then((result) => {
        if (!current) return;
        if (!result.ok && result.reason === "login") router.replace("/admin/login");
        else setLoaded(result.ok ? { insights: result.data.insights } : "failed");
      })
      .catch(() => current && setLoaded("failed"));
    return () => {
      current = false;
    };
  }, [eventId, id, router]);

  const insights = loaded && loaded !== "failed" ? loaded.insights : null;
  return (
    <div className="desk-person">
      <h2 id="popup-title">{name}</h2>
      {loaded === null && <p role="status">Loading…</p>}
      {loaded === "failed" && <p role="alert">This guest’s details didn’t load. Close this and try again.</p>}
      {loaded && loaded !== "failed" && !insights && <p>No email on this RSVP, so there is nothing else to match them to.</p>}
      {insights && (
        <>
          <p className="desk-mail">{insights.email}</p>
          <dl className="desk-facts">
            <div>
              <dt>Events checked in to</dt>
              <dd>{insights.eventsCheckedIn}</dd>
            </div>
            <div>
              <dt>Events RSVPed to</dt>
              <dd>{insights.eventsRsvped}</dd>
            </div>
            <div>
              <dt>Earlier events on record</dt>
              <dd>{insights.firstEvent ? "None" : "Yes, returning"}</dd>
            </div>
            <div>
              <dt>First seen</dt>
              <dd>{shortDate(insights.firstSeenAt) || "Unknown"}</dd>
            </div>
            <div>
              <dt>Email list</dt>
              <dd>{insights.emailList.unsubscribed ? "Unsubscribed" : insights.emailList.onList ? "On the list" : "Not on the list"}</dd>
            </div>
            {insights.birthday && (
              <div>
                <dt>Birthday</dt>
                <dd>
                  {MONTHS[insights.birthday.month - 1]} {insights.birthday.day}
                </dd>
              </div>
            )}
          </dl>

          {insights.answers.length > 0 && (
            <>
              <h3>Their answers</h3>
              <dl className="desk-answers">
                {insights.answers.map((a) => (
                  <div key={a.question}>
                    <dt>{a.question}</dt>
                    <dd>{a.answer}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}

          <h3>Events</h3>
          <ul className="desk-history">
            {insights.history.map((h) => (
              <li key={h.eventId}>
                <strong>{h.title}</strong>
                <span>
                  {[shortDate(h.startsAt), ...h.rsvps.map((r) => `${title(r.status)} on ${title(r.source)}${r.partySize > 1 ? `, party of ${r.partySize}` : ""}`)].filter(Boolean).join(". ")}
                  {h.rsvps.length === 0 && "Walk-in"}. {h.checkedInAt ? `Checked in at ${clockTime(h.checkedInAt)}.` : "Not checked in."}
                </span>
              </li>
            ))}
          </ul>

          {insights.submissions.length > 0 && (
            <>
              <h3>Website forms</h3>
              <ul className="desk-history">
                {insights.submissions.map((s) => (
                  <li key={s.kind + s.submittedAt}>
                    <strong>
                      {s.label}, {shortDate(s.submittedAt)}
                    </strong>
                    {Object.entries(s.answers).map(([field, answer]) => (
                      <span key={field}>
                        {title(field)}: {Array.isArray(answer) ? answer.join(", ") : answer}
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
