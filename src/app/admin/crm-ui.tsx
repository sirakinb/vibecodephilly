"use client";

import { usePathname, useRouter } from "next/navigation";
import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { changeCheckIn, merge, newEvent, removePerson, runSyncNow, saveName, saveNote, saveTag, unsubscribe, type FormState } from "./crm-actions";

// The small interactive pieces of the CRM. Everything else is drawn on the server.

function Said({ state }: { state: FormState }) {
  if (!state?.message) return null;
  return (
    <p className="crm-said" data-ok={state.ok || undefined} role={state.ok ? "status" : "alert"}>
      {state.message}
    </p>
  );
}

// People: search and filters ---------------------------------------------------------

export type FilterValues = { q: string; status: string; event: string; eventMode: string; form: string; tag: string; sort: string; attended: boolean; returning: boolean };
type Options = { events: { id: string; title: string }[]; forms: { kind: string; label: string }[]; tags: { tag: string }[] };

// Search and filters live in the address, so a filtered list can be bookmarked, shared
// with another master login, and paged with the browser's back button.
export function PeopleFilters({ values, options }: { values: FilterValues; options: Options }) {
  const router = useRouter();
  const pathname = usePathname();
  const [q, setQ] = useState(values.q);
  const typing = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(typing.current), []);

  function go(next: Partial<FilterValues>) {
    const all = { ...values, q, ...next };
    const params = new URLSearchParams();
    for (const key of ["q", "status", "event", "form", "tag"] as const) if (all[key].trim()) params.set(key, all[key].trim());
    if (all.event && all.eventMode !== "any") params.set("eventMode", all.eventMode);
    if (all.sort !== "name") params.set("sort", all.sort);
    if (all.attended) params.set("attended", "1");
    if (all.returning) params.set("returning", "1");
    const query = params.toString();
    // A new search starts from the first page: the cursor is dropped.
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  const filtered = Boolean(values.q || values.status || values.event || values.form || values.tag || values.attended || values.returning);
  // On a phone everything but the search sits behind one button, which says how many
  // filters are on. Anything wider shows them all and never sees the button.
  const [open, setOpen] = useState(false);
  const on = [values.status, values.event, values.form, values.tag].filter(Boolean).length + Number(values.attended) + Number(values.returning);
  return (
    <form
      className="crm-filters"
      data-open={open || undefined}
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        window.clearTimeout(typing.current);
        go({});
      }}
    >
      <div className="crm-filter-row">
        <label className="crm-search">
          <span className="desk-hide">Search by name or email</span>
          <input
            type="search"
            value={q}
            placeholder="Search by name or email"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              const typed = e.target.value;
              setQ(typed);
              window.clearTimeout(typing.current);
              typing.current = window.setTimeout(() => go({ q: typed }), 300);
            }}
          />
        </label>
        <button type="button" className="crm-filter-toggle" aria-expanded={open} aria-controls="people-filters" onClick={() => setOpen(!open)}>
          Filters
          {on > 0 && (
            <b>
              {on}
              <span className="desk-hide"> on</span>
            </b>
          )}
        </button>
        <label className="crm-sort">
          <span>Sort</span>
          <select value={values.sort} onChange={(e) => go({ sort: e.target.value })}>
            <option value="name">Name</option>
            <option value="recent">Last seen</option>
            <option value="newest">Newest</option>
            <option value="events">Most events</option>
          </select>
        </label>
      </div>
      <div className="crm-filter-row crm-filter-more" id="people-filters">
        <label>
          <span className="desk-hide">Email list</span>
          <select value={values.status} onChange={(e) => go({ status: e.target.value })}>
            <option value="">Any email status</option>
            <option value="subscribed">Subscribed</option>
            <option value="unsubscribed">Unsubscribed</option>
            <option value="none">No email</option>
          </select>
        </label>
        <label>
          <span className="desk-hide">Event</span>
          <select value={values.event} onChange={(e) => go({ event: e.target.value })}>
            <option value="">Any event</option>
            {options.events.map((event) => (
              <option key={event.id} value={event.id}>
                {event.title}
              </option>
            ))}
          </select>
        </label>
        {values.event && (
          <label>
            <span className="desk-hide">How they are connected to the event</span>
            <select value={values.eventMode} onChange={(e) => go({ eventMode: e.target.value })}>
              <option value="any">RSVPed or checked in</option>
              <option value="rsvped">RSVPed</option>
              <option value="attended">Checked in</option>
            </select>
          </label>
        )}
        <label>
          <span className="desk-hide">Website form</span>
          <select value={values.form} onChange={(e) => go({ form: e.target.value })}>
            <option value="">Any website form</option>
            {options.forms.map((form) => (
              <option key={form.kind} value={form.kind}>
                {form.label}
              </option>
            ))}
          </select>
        </label>
        {options.tags.length > 0 && (
          <label>
            <span className="desk-hide">Tag</span>
            <select value={values.tag} onChange={(e) => go({ tag: e.target.value })}>
              <option value="">Any tag</option>
              {options.tags.map(({ tag }) => (
                <option key={tag} value={tag}>
                  {tag}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="crm-check">
          <input type="checkbox" checked={values.attended} onChange={(e) => go({ attended: e.target.checked })} />
          Checked in
        </label>
        <label className="crm-check">
          <input type="checkbox" checked={values.returning} onChange={(e) => go({ returning: e.target.checked })} />
          Returning
        </label>
        {filtered && (
          <button
            type="button"
            className="crm-clear"
            onClick={() => {
              setQ("");
              router.replace(values.sort === "name" ? pathname : `${pathname}?sort=${values.sort}`, { scroll: false });
            }}
          >
            Clear
          </button>
        )}
      </div>
    </form>
  );
}

// A person's record -----------------------------------------------------------------

export function NameEditor({ id, name }: { id: string; name: string }) {
  const [editing, setEditing] = useState(false);
  const [state, action, pending] = useActionState(saveName, null);
  const [saved, setSaved] = useState<FormState>(null);
  // Close the editor once a save has landed.
  if (state !== saved) {
    setSaved(state);
    if (state?.ok) setEditing(false);
  }
  if (!editing)
    return (
      <button type="button" className="crm-link" onClick={() => setEditing(true)}>
        Correct the name
      </button>
    );
  return (
    <form action={action} className="crm-inline">
      <input type="hidden" name="id" value={id} />
      <label>
        <span className="desk-hide">Full name</span>
        <input name="name" defaultValue={name} required maxLength={200} autoComplete="off" autoFocus />
      </label>
      <button type="submit" className="crm-button" disabled={pending}>
        {pending ? "Saving…" : "Save name"}
      </button>
      <button type="button" className="crm-link" onClick={() => setEditing(false)}>
        Cancel
      </button>
      <Said state={state?.ok ? null : state} />
    </form>
  );
}

export function TagEditor({ id, tags }: { id: string; tags: string[] }) {
  const [state, action, pending] = useActionState(saveTag, null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (state?.ok && field.current) field.current.value = "";
  }, [state]);
  return (
    <div className="crm-tags">
      {tags.length > 0 && (
        <ul>
          {tags.map((tag) => (
            <li key={tag} className="tag">
              {tag}
              <form action={action}>
                <input type="hidden" name="id" value={id} />
                <input type="hidden" name="tag" value={tag} />
                <input type="hidden" name="remove" value="1" />
                <button type="submit" aria-label={`Remove the tag ${tag}`} disabled={pending}>
                  <svg className="icon" aria-hidden="true">
                    <use href="#close" />
                  </svg>
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <form action={action} className="crm-inline">
        <input type="hidden" name="id" value={id} />
        <label>
          <span className="desk-hide">New tag</span>
          <input ref={field} name="tag" required maxLength={40} placeholder="Add a tag" autoComplete="off" autoCapitalize="none" />
        </label>
        <button type="submit" className="crm-button" disabled={pending}>
          Add tag
        </button>
      </form>
      <Said state={state?.ok ? null : state} />
    </div>
  );
}

export function NoteForm({ id }: { id: string }) {
  const [state, action, pending] = useActionState(saveNote, null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (state?.ok && field.current) field.current.value = "";
  }, [state]);
  return (
    <form action={action} className="crm-note-form">
      <input type="hidden" name="id" value={id} />
      <label>
        <span className="desk-hide">New note</span>
        <textarea ref={field} name="body" required maxLength={4000} rows={3} placeholder="Add a note. Only master logins see notes." />
      </label>
      <div>
        <button type="submit" className="crm-button" disabled={pending}>
          {pending ? "Adding…" : "Add note"}
        </button>
        <Said state={state?.ok ? null : state} />
      </div>
    </form>
  );
}

// A change that cannot be undone: opened on purpose, and confirmed with a tick.
function Careful({ open, summary, children }: { open?: boolean; summary: string; children: ReactNode }) {
  return (
    <details className="crm-careful" open={open}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

export function Unsubscribe({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState(unsubscribe, null);
  if (state?.ok) return <Said state={state} />;
  return (
    <Careful summary="Unsubscribe from email">
      <form action={action}>
        <input type="hidden" name="id" value={id} />
        <p>
          {name} will get no more email from Vibe Code Philly, at any of their addresses. Resend is told within five minutes. <b>This can’t be undone here.</b>
        </p>
        <label className="crm-check">
          <input type="checkbox" name="confirm" value="yes" required />
          They asked not to be emailed
        </label>
        <button type="submit" className="crm-button" data-danger disabled={pending}>
          {pending ? "Unsubscribing…" : "Unsubscribe"}
        </button>
        <Said state={state} />
      </form>
    </Careful>
  );
}

export function DeletePerson({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState(removePerson, null);
  return (
    <Careful summary="Delete this person">
      <form action={action}>
        <input type="hidden" name="id" value={id} />
        <p>
          Everything held about {name} is deleted: RSVPs, check-ins, website forms, notes, tags and email addresses. Their addresses are deleted in Resend within five minutes. If they only want
          no more email, unsubscribe them instead. <b>This can’t be undone.</b>
        </p>
        <label className="crm-check">
          <input type="checkbox" name="confirm" value="yes" required />
          Delete {name} and everything held about them
        </label>
        <button type="submit" className="crm-button" data-danger disabled={pending}>
          {pending ? "Deleting…" : "Delete this person"}
        </button>
        <Said state={state} />
      </form>
    </Careful>
  );
}

export function MergeConfirm({ id, otherId, keeping }: { id: string; otherId: string; keeping: string }) {
  const [state, action, pending] = useActionState(merge, null);
  return (
    <form action={action} className="crm-merge-confirm">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="otherId" value={otherId} />
      <p>
        Everything on both records moves to one: emails, RSVPs, check-ins, forms, notes, tags and history. The older record, {keeping}, carries on. <b>This can’t be undone.</b>
      </p>
      <label className="crm-check">
        <input type="checkbox" name="confirm" value="yes" required />
        These two records are the same person
      </label>
      <button type="submit" className="crm-button" data-danger disabled={pending}>
        {pending ? "Merging…" : "Merge these records"}
      </button>
      <Said state={state} />
    </form>
  );
}

// Events ----------------------------------------------------------------------------

export function NewEventForm() {
  const [state, action, pending] = useActionState(newEvent, null);
  return (
    <form action={action} className="entry crm-form">
      <label className="field">
        Title
        <input name="title" required maxLength={200} autoComplete="off" autoFocus />
      </label>
      <div className="crm-pair">
        <label className="field">
          Date
          <input name="date" type="date" required />
        </label>
        <label className="field">
          Starts at <small>Philadelphia time</small>
          <input name="time" type="time" required />
        </label>
      </div>
      <label className="field">
        Venue <small>Optional</small>
        <input name="venue" maxLength={200} autoComplete="off" />
      </label>
      {state?.message && (
        <p className="door-problem" role="alert">
          {state.message}
        </p>
      )}
      <button type="submit" className="pill pink lift" disabled={pending}>
        {pending ? "Creating…" : "Create event"}
      </button>
    </form>
  );
}

// Guest check-in for one event: follow the schedule, or open or close it by hand.
export function CheckInSwitch({ eventId, mode, title }: { eventId: string; mode: string; title: string }) {
  const [state, action, pending] = useActionState(changeCheckIn, null);
  const form = useRef<HTMLFormElement>(null);
  return (
    <form action={action} ref={form} className="crm-switch">
      <input type="hidden" name="eventId" value={eventId} />
      <label>
        <span className="desk-hide">Guest check-in for {title}</span>
        <select name="mode" defaultValue={mode} key={mode} disabled={pending} onChange={() => form.current?.requestSubmit()}>
          <option value="auto">Follow the schedule</option>
          <option value="open">Open</option>
          <option value="closed">Closed</option>
        </select>
      </label>
      <Said state={state?.ok ? null : state} />
    </form>
  );
}

// Sync ------------------------------------------------------------------------------

export function RunSync({ source, name }: { source: string; name: string }) {
  const [state, action, pending] = useActionState(runSyncNow, null);
  return (
    <form action={action} className="crm-run">
      <input type="hidden" name="source" value={source} />
      <button type="submit" className="crm-button" disabled={pending} aria-label={`Run the ${name} sync now`}>
        {pending ? "Running…" : "Run now"}
      </button>
      <Said state={state} />
    </form>
  );
}
