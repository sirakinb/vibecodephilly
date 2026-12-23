"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { submitForm } from "@/app/actions";
import { links } from "@/data/site";

// `when` ("type=Hiring or sourcing talent") shows a question only while that option of
// an earlier question is picked. The same string is in src/lib/submissions/schema.ts.
type Base = { name: string; label: string; hint?: string; required?: boolean; when?: string };
type Field =
  | (Base & { type: "text" | "email" | "url"; placeholder?: string; half?: boolean })
  | (Base & { type: "textarea"; placeholder?: string; max?: number })
  | (Base & { type: "chips"; options: string[]; single?: boolean; other?: string });
type FormSection = { title: string; fields: Field[] };

function Input({ field }: { field: Field }) {
  // A question that is not showing takes no part in the form until sync() turns it on.
  const off = field.when ? true : undefined;
  const label = (
    <>
      {field.label}
      {!field.required && <small>Optional</small>}
    </>
  );
  if (field.type === "chips")
    return (
      <fieldset data-required={field.required || undefined}>
        <legend>{label}</legend>
        <div className="choices">
          {field.options.map((option) => (
            <label key={option}>
              <input
                type={field.single ? "radio" : "checkbox"}
                name={field.name}
                value={option}
                disabled={off}
                data-other={field.other && option === field.options.at(-1) ? true : undefined}
              />
              {option}
            </label>
          ))}
        </div>
        {field.other && (
          <input
            name={field.name + "Other"}
            className="other"
            aria-label={field.other}
            placeholder={field.other}
            maxLength={120}
            hidden
            disabled
          />
        )}
      </fieldset>
    );
  if (field.type === "textarea")
    return (
      <label className="field">
        {label}
        <textarea
          name={field.name}
          required={field.required}
          disabled={off}
          rows={4}
          maxLength={field.max ?? 600}
          placeholder={field.placeholder}
        />
        <small className="counter">0 / {field.max ?? 600}</small>
      </label>
    );
  return (
    <label className="field">
      {label}
      <input
        name={field.name}
        type={field.type}
        placeholder={field.placeholder}
        required={field.required}
        disabled={off}
        maxLength={300}
        autoComplete={["name", "email"].includes(field.name) ? field.name : undefined}
        onBlur={({ currentTarget: el }) => {
          if (el.type === "url" && /^[\w.-]+\.[a-z]{2,}([/?#]|$)/i.test(el.value.trim()))
            el.value = "https://" + el.value.trim();
        }}
      />
    </label>
  );
}

const isHalf = (field: Field | undefined) => !!field && "half" in field && !!field.half;

// Questions in the order given, with two half-width ones side by side.
function Row({ fields }: { fields: Field[] }) {
  const rows = [];
  for (let i = 0; i < fields.length; i++) {
    if (isHalf(fields[i]) && isHalf(fields[i + 1])) {
      rows.push(
        <div className="pair" key={fields[i].name}>
          <Input field={fields[i]} />
          <Input field={fields[i + 1]} />
        </div>,
      );
      i++;
    } else rows.push(<Input key={fields[i].name} field={fields[i]} />);
  }
  return <>{rows}</>;
}

// A section's questions. Those that share a `when` sit together in a panel that is
// hidden until its option is picked.
function Fields({ fields, groups }: { fields: Field[]; groups?: Record<string, string> }) {
  const runs: { when?: string; fields: Field[] }[] = [];
  for (const field of fields) {
    const last = runs.at(-1);
    if (last && last.when === field.when) last.fields.push(field);
    else runs.push({ when: field.when, fields: [field] });
  }
  return (
    <>
      {runs.map((run) =>
        run.when ? (
          <div className="when" key={run.when} data-when={run.when} hidden>
            {groups?.[run.when] && <span className="label">{groups[run.when]}</span>}
            <Row fields={run.fields} />
          </div>
        ) : (
          <Row key={run.fields[0].name} fields={run.fields} />
        ),
      )}
    </>
  );
}

// Tick one option of a multi-pick question, by its wording.
function pick(form: HTMLFormElement, value: string) {
  const field = Array.from(form.querySelectorAll<HTMLInputElement>(".choices input")).find((input) => input.value === value);
  if (field) field.checked = true;
}

function sync(form: HTMLFormElement) {
  // Show each panel whose option is picked. A hidden panel's questions are switched
  // off, so they are neither required nor sent.
  for (const panel of form.querySelectorAll<HTMLElement>("[data-when]")) {
    const when = panel.dataset.when ?? "";
    const at = when.indexOf("=");
    const on = Array.from(form.querySelectorAll<HTMLInputElement>(".choices input")).some(
      (input) => input.name === when.slice(0, at) && input.value === when.slice(at + 1) && input.checked,
    );
    panel.hidden = !on;
    for (const control of panel.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")) control.disabled = !on;
  }
  for (const group of form.querySelectorAll("fieldset")) {
    const other = group.querySelector<HTMLInputElement>(".other");
    if (other) other.hidden = other.disabled = !group.querySelector("[data-other]:checked") || !!group.closest("[data-when][hidden]");
    if (group.dataset.required)
      group
        .querySelector("input")
        ?.setCustomValidity(group.querySelector("input:checked") ? "" : "Choose at least one option.");
  }
  for (const area of form.querySelectorAll("textarea")) {
    if (area.nextElementSibling) area.nextElementSibling.textContent = area.value.length + " / " + area.maxLength;
  }
  for (const input of form.querySelectorAll<HTMLInputElement>("input[type=text][required],textarea[required]")) {
    input.setCustomValidity(input.value && !input.value.trim() ? "Please complete this field." : "");
  }
}

function restore(form: HTMLFormElement, key: string) {
  try {
    const fields = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!fields) return false;
    for (const field of form.querySelectorAll<HTMLInputElement>("input:not([type=hidden]),textarea")) {
      const values = fields[field.name];
      if (!Array.isArray(values)) continue;
      if (field.type === "checkbox" || field.type === "radio") field.checked = values.includes(field.value);
      else field.value = values[0] ?? "";
    }
    return true;
  } catch {
    return false;
  }
}

export function SignupForm({
  kind,
  sections,
  submit,
  note,
  success,
  groups,
  interests,
}: {
  kind: string;
  sections: FormSection[];
  submit: string;
  note?: string;
  success: { title: string; body: string };
  // A heading for each panel of conditional questions, by its `when`.
  groups?: Record<string, string>;
  // Options a link can pick ahead of time: /partner?interest=talent#contact.
  interests?: Record<string, string>;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  // Keep a native POST available while the client is loading. After hydration
  // we intercept submit so a failed request leaves all answers in the form.
  const [initial, post] = useActionState(submitForm, null);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(initial?.ok ?? false);
  const status = useRef<HTMLSpanElement>(null);
  const discard = useRef<HTMLButtonElement>(null);
  const key = "vcp-draft-" + kind;
  function message(text: string) {
    if (status.current) status.current.textContent = text;
  }
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    if (restore(form, key)) {
      if (discard.current) discard.current.hidden = false;
      message("Draft restored from this browser.");
    }
    // Arriving from a link that names an interest picks it.
    const wanted = interests?.[new URLSearchParams(window.location.search).get("interest") ?? ""];
    if (wanted) pick(form, wanted);
    sync(form);
    const mark = (e: MouseEvent) => {
      const value = (e.target as Element).closest<HTMLElement>("[data-interest]")?.dataset.interest;
      if (!value) return;
      pick(form, value);
      sync(form);
    };
    document.addEventListener("click", mark);
    return () => document.removeEventListener("click", mark);
  }, [key, sent, interests]);

  function saveDraft() {
    const data = new FormData(formRef.current!);
    const fields = Object.fromEntries(
      [...data.keys()]
        .filter((name) => name !== "kind" && !name.startsWith("$"))
        .map((name) => [name, data.getAll(name)]),
    );
    try {
      localStorage.setItem(key, JSON.stringify(fields));
      if (discard.current) discard.current.hidden = false;
      message("Draft saved on this device. Nothing was sent.");
    } catch {
      message("This browser couldn’t save your draft. Your answers are still in the form.");
    }
  }
  function deleteDraft() {
    try {
      localStorage.removeItem(key);
      if (discard.current) discard.current.hidden = true;
      message("Saved draft removed. Your answers will clear when you leave this page.");
    } catch {
      message("Unable to remove the saved draft.");
    }
  }
  async function send(data: FormData) {
    if (pending) return;
    setPending(true);
    message("Sending…");
    try {
      const result = await submitForm(null, data);
      if (result?.ok) {
        deleteDraft();
        setSent(true);
      } else message(result?.message ?? "Check your answers and try again.");
    } catch {
      message("We couldn’t confirm delivery. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }
  if (sent)
    return (
      <div
        className="entry"
        role="status"
        tabIndex={-1}
        ref={(el) => {
          el?.focus();
        }}
      >
        <h3>{success.title}</h3>
        <p>{success.body}</p>
        <a className="text-link" href={links.instagram} target="_blank" rel="noopener">
          Follow @vibecodephilly ↗
        </a>
      </div>
    );
  return (
    <form
      ref={formRef}
      aria-label={kind + " form"}
      className="entry"
      action={post}
      onInput={(e) => {
        sync(e.currentTarget);
        message("");
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void send(new FormData(e.currentTarget));
      }}
    >
      {sections.map(({ title, fields }, i) => (
        <Section key={title} title={title} fields={fields} index={i} groups={groups} />
      ))}
      <div className="form-footer">
        <p>{note}</p>
        <div>
          <button type="submit" className="pill pink lift" disabled={pending}>
            {pending ? "Sending…" : submit}{" "}
            <svg className="icon">
              <use href="#right" />
            </svg>
          </button>
          <button type="button" className="save" disabled={pending} onClick={saveDraft}>
            Save draft
          </button>
          <button type="button" className="discard" disabled={pending} onClick={deleteDraft} ref={discard} hidden>
            Delete draft
          </button>
        </div>
        <span ref={status} role="status">
          {initial?.message}
        </span>
      </div>
      <input type="hidden" name="kind" value={kind} />
    </form>
  );
}

function Section({ title, fields, index, groups }: FormSection & { index: number; groups?: Record<string, string> }) {
  return (
    <>
      <h3>
        <span>{String(index + 1).padStart(2, "0")}</span>
        {title}
      </h3>
      <Fields fields={fields} groups={groups} />
    </>
  );
}
