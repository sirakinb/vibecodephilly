"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { DoorInput, DoorResult } from "@/lib/door/checkin";
import { MONTHS, clockTime } from "@/lib/door/format";
import { daysIn } from "@/lib/door/rules";
import { addBirthday, checkIn } from "./actions";

type DoorEventView = { id: string; title: string; venue: string | null; when: string | null; day: string | null };
type Welcome = Extract<DoorResult, { state: "in" }>;
// Email first. If that finds nobody, the full name. If that finds nobody, name and
// email as a guest who is not on the list.
type Step = "email" | "name" | "walk_in";

const copy: Record<Step, { title: string; lede: string }> = {
  email: { title: "", lede: "Check in with the email you used to RSVP." },
  name: { title: "We couldn’t find that email", lede: "Try the full name on your RSVP." },
  walk_in: { title: "Not on the list yet", lede: "No problem. Add your name and email and you’re in." },
};

function Arrow() {
  return (
    <svg className="icon" aria-hidden="true">
      <use href="#right" />
    </svg>
  );
}

export function CheckIn({ event, guestList }: { event: DoorEventView; guestList: boolean }) {
  const [step, setStep] = useState<Step>(guestList ? "email" : "walk_in");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [welcome, setWelcome] = useState<Welcome | null>(null);
  // Set the moment a request starts, so a double tap cannot send two.
  const sending = useRef(false);
  const card = useRef<HTMLFormElement>(null);
  const moved = useRef(false);

  // After moving to the next question, put the cursor in it.
  useEffect(() => {
    if (!moved.current) return;
    card.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [step]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setProblem(null);
    const input: DoorInput = step === "email" ? { by: "email", email } : step === "name" ? { by: "name", name } : { by: "walk_in", name, email };
    let result: DoorResult;
    try {
      result = await checkIn(event.id, input);
    } catch {
      result = { state: "failed" };
    }
    sending.current = false;
    setPending(false);

    if (result.state === "in") setWelcome(result);
    else if (result.state === "not_found" && step !== "walk_in") {
      moved.current = true;
      setStep(step === "email" ? "name" : "walk_in");
    } else if (result.state === "invalid") setProblem(result.message);
    else if (result.state === "busy") setProblem("Too many tries from this network just now. The host at the door can check you in.");
    else if (result.state === "gone") setProblem("This check-in link isn’t active any more. The host at the door can check you in.");
    // Whatever was typed stays in the form, so trying again is one tap.
    else setProblem("That didn’t save. Check your connection and try again.");
  }

  if (welcome) return <Pass event={event} welcome={welcome} />;

  const open = !guestList && step === "walk_in";
  const { title, lede } = open ? { title: "", lede: "Add your name and email and you’re in." } : copy[step];
  return (
    <form ref={card} className="entry door-card" onSubmit={submit} noValidate aria-busy={pending}>
      <div className="door-step" key={step}>
        {title ? (
          <h1>{title}</h1>
        ) : (
          <div className="door-event">
            <p className="label">
              <i></i> Check in
            </p>
            <h1>{event.title}</h1>
            {(event.when || event.venue) && (
              <p className="door-when">
                {event.when}
                {event.when && event.venue && <br />}
                {event.venue}
              </p>
            )}
          </div>
        )}
        <p className="door-lede">{lede}</p>

        {step !== "email" && (
          <label className="field">
            Full name
            <input name="name" type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" autoCapitalize="words" maxLength={200} placeholder="Jordan Smith" required enterKeyHint={step === "name" ? "go" : "next"} />
          </label>
        )}
        {step !== "name" && (
          <label className="field">
            Email
            <input name="email" type="email" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={254} placeholder="you@email.com" required enterKeyHint="go" />
          </label>
        )}

        {problem && (
          <p className="door-problem" role="alert">
            {problem}
          </p>
        )}
        <button type="submit" className="pill pink lift door-go" disabled={pending}>
          {pending ? "Checking in…" : problem ? "Try again" : "Check in"} <Arrow />
        </button>
        {step !== "email" && guestList && (
          <button
            type="button"
            className="door-alt"
            disabled={pending}
            onClick={() => {
              moved.current = true;
              setProblem(null);
              setStep("email");
            }}
          >
            Try a different email
          </button>
        )}
      </div>
    </form>
  );
}

// The confirmation: a pass with the guest's name, stamped as they watch. The screen
// turns pink behind it, which the door can spot from a few steps away.
function Pass({ event, welcome }: { event: DoorEventView; welcome: Welcome }) {
  const pass = useRef<HTMLElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const [month, day] = (event.day ?? "").split(" ");

  useEffect(() => {
    const el = pass.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });

    // A running clock, so the door can tell a live pass from a screenshot.
    const tick = () => {
      if (clock.current) clock.current.textContent = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date());
    };
    tick();
    const ticking = window.setInterval(tick, 1000);

    // When the stamp lands: a short buzz and a few hearts, as on the home page.
    let landing: number | undefined;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      landing = window.setTimeout(() => {
        navigator.vibrate?.(18);
        const stamp = el.querySelector<SVGElement>(".pass-stamp");
        if (!stamp) return;
        const from = stamp.getBoundingClientRect();
        const frame = el.getBoundingClientRect();
        for (let i = 0; i < 9; i++) {
          const heart = document.createElement("span");
          heart.className = "tiny-heart";
          heart.style.left = `${from.left - frame.left + from.width / 2}px`;
          heart.style.top = `${from.top - frame.top + from.height / 2}px`;
          el.append(heart);
          const angle = (i / 9) * Math.PI * 2 + Math.random() * 0.5;
          const reach = 70 + Math.random() * 60;
          const pop = heart.animate(
            [
              { transform: "translate(-50%, -50%) scale(0.2)", opacity: 0 },
              { opacity: 1, offset: 0.15 },
              { opacity: 1, offset: 0.6 },
              { transform: `translate(calc(-50% + ${Math.cos(angle) * reach}px), calc(-50% + ${Math.sin(angle) * reach - 30}px)) rotate(${(i - 4) * 12}deg) scale(${0.7 + Math.random() * 0.7})`, opacity: 0 },
            ],
            { duration: 900, delay: i * 24, easing: "cubic-bezier(.2,.7,.3,1)", fill: "both" },
          );
          pop.onfinish = () => heart.remove();
        }
      }, 760);
    }
    return () => {
      window.clearInterval(ticking);
      window.clearTimeout(landing);
    };
  }, []);

  const party = welcome.partySize > 1 ? `${welcome.partySize} people` : "Just you";
  return (
    <>
      <section className="pass" ref={pass} tabIndex={-1} role="status" aria-label={`${welcome.firstName}, you are checked in to ${event.title}`}>
        <div className="pass-main">
          <p className="label">
            <i></i> {welcome.fresh ? "You’re in" : "You’re already checked in"}
          </p>
          <h1 className="pass-name" data-long={welcome.firstName.length > 8 || undefined}>
            {welcome.firstName}
          </h1>
          <p className="pass-event">{event.title}</p>
          <dl className="pass-facts">
            <div>
              <dt>Party</dt>
              <dd>{party}</dd>
            </div>
            <div>
              <dt>Checked in</dt>
              <dd>{clockTime(welcome.checkedInAt)}</dd>
            </div>
          </dl>
          <p className="pass-note">{welcome.returning ? "Good to have you back." : "Welcome to your first Vibe Code Philly event."}</p>
          <svg className="pass-stamp" viewBox="0 0 120 120" aria-hidden="true">
            <defs>
              <path id="stamp-ring" d="M60 60m-43 0a43 43 0 1 1 86 0a43 43 0 1 1-86 0" />
            </defs>
            <circle cx="60" cy="60" r="56.5" />
            <circle cx="60" cy="60" r="31" />
            <text className="stamp-ring">
              <textPath href="#stamp-ring" textLength="262" lengthAdjust="spacing">
                CHECKED IN • VIBE CODE PHILLY •
              </textPath>
            </text>
            {month && day ? (
              <>
                <text className="stamp-month" x="60" y="56" textAnchor="middle">
                  {month}
                </text>
                <text className="stamp-day" x="60" y="77" textAnchor="middle">
                  {day}
                </text>
              </>
            ) : (
              <path className="stamp-tick" d="m47 61 9 9 18-20" />
            )}
          </svg>
        </div>
        <div className="pass-tear" aria-hidden="true"></div>
        <p className="pass-foot">
          Show this screen at the door
          <span className="pass-clock" ref={clock}></span>
        </p>
      </section>
      {welcome.askBirthday && welcome.checkInId && <Birthday eventId={event.id} checkInId={welcome.checkInId} />}
    </>
  );
}

// Optional, and one tap to skip. Month and day only.
function Birthday({ eventId, checkInId }: { eventId: string; checkInId: string }) {
  const [month, setMonth] = useState(0);
  const [day, setDay] = useState(0);
  const [state, setState] = useState<"asking" | "saving" | "saved" | "skipped" | "failed">("asking");
  if (state === "skipped") return null;
  if (state === "saved")
    return (
      <div className="entry door-card door-birthday" role="status">
        <p className="door-lede">Saved. Expect a note on the day.</p>
      </div>
    );

  async function save(e: FormEvent) {
    e.preventDefault();
    if (state === "saving" || !month || !day) return;
    setState("saving");
    try {
      setState((await addBirthday(eventId, checkInId, month, day)).ok ? "saved" : "failed");
    } catch {
      setState("failed");
    }
  }
  return (
    <form className="entry door-card door-birthday" onSubmit={save}>
      <div>
        <h2>Add your birthday?</h2>
        <p className="door-lede">Month and day only. We’ll send you a note.</p>
      </div>
      <div className="door-date">
        <label className="field">
          Month
          <select
            value={month}
            onChange={(e) => {
              const next = Number(e.target.value);
              setMonth(next);
              if (day > daysIn(next)) setDay(0);
            }}
            required
          >
            <option value={0} disabled>
              Month
            </option>
            {MONTHS.map((label, i) => (
              <option key={label} value={i + 1}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Day
          <select value={day} onChange={(e) => setDay(Number(e.target.value))} required>
            <option value={0} disabled>
              Day
            </option>
            {Array.from({ length: month ? daysIn(month) : 31 }, (_, i) => (
              <option key={i} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
      </div>
      {state === "failed" && (
        <p className="door-problem" role="alert">
          That didn’t save. Try once more, or skip it.
        </p>
      )}
      <div className="door-choice">
        <button type="submit" className="pill dark" disabled={state === "saving" || !month || !day}>
          {state === "saving" ? "Saving…" : "Save birthday"}
        </button>
        <button type="button" className="door-alt" onClick={() => setState("skipped")}>
          No thanks
        </button>
      </div>
    </form>
  );
}
