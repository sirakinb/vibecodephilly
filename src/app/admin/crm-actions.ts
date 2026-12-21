"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { currentSession, endSession } from "@/lib/admin/auth";
import { addNote, changeTag, createEvent, deletePerson, mergePeople, renamePerson, runSync, setCheckIn, unsubscribePerson, type CrmOutcome } from "@/lib/admin/crm";
import type { Session } from "@/lib/admin/session";
import { isCheckInMode } from "@/lib/door/window";

// The CRM's forms post here. Every action checks the session itself, and the library
// it calls refuses anything but the master role before the Worker is asked, which then
// checks the login against the database. Being rendered on a master's page is not
// permission: these can be called by anyone who can send the request.

export type FormState = { ok: boolean; message: string } | null;

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

const said = (message: string): FormState => ({ ok: false, message });

// Runs one change for the signed-in session and turns a refusal into words. A login
// that has been revoked is signed out and sent to the sign-in page.
async function attempt<T>(run: (session: Session) => Promise<CrmOutcome<T>>, done: (data: T) => FormState | Promise<FormState>): Promise<FormState> {
  const session = await currentSession();
  if (!session) redirect("/admin/login");
  const result = await run(session);
  if (result.ok) return done(result.data);
  if (result.reason === "login") {
    await endSession();
    redirect("/admin/login");
  }
  if (result.reason === "invalid" || result.reason === "conflict") return said(result.message ?? "That can’t be saved as it is. Check it and try again.");
  if (result.reason === "unavailable") return said("That didn’t save, and nothing changed. Try again in a moment.");
  return said("That isn’t available.");
}

export async function saveName(_prev: FormState, form: FormData): Promise<FormState> {
  return attempt(
    (session) => renamePerson(session, text(form, "id"), text(form, "name")),
    () => {
      refresh();
      return { ok: true, message: "Name saved." };
    },
  );
}

export async function saveNote(_prev: FormState, form: FormData): Promise<FormState> {
  return attempt(
    (session) => addNote(session, text(form, "id"), text(form, "body")),
    () => {
      refresh();
      return { ok: true, message: "Note added." };
    },
  );
}

export async function saveTag(_prev: FormState, form: FormData): Promise<FormState> {
  const remove = text(form, "remove") === "1";
  return attempt(
    (session) => changeTag(session, text(form, "id"), text(form, "tag"), remove),
    () => {
      refresh();
      return { ok: true, message: remove ? "Tag removed." : "Tag added." };
    },
  );
}

export async function unsubscribe(_prev: FormState, form: FormData): Promise<FormState> {
  if (text(form, "confirm") !== "yes") return said("Tick the box to confirm. This can’t be undone.");
  return attempt(
    (session) => unsubscribePerson(session, text(form, "id")),
    (data) => {
      refresh();
      return { ok: true, message: data.alreadyUnsubscribed ? "They were already unsubscribed." : "Unsubscribed. Resend is told within five minutes." };
    },
  );
}

export async function merge(_prev: FormState, form: FormData): Promise<FormState> {
  if (text(form, "confirm") !== "yes") return said("Tick the box to confirm. This can’t be undone.");
  return attempt(
    (session) => mergePeople(session, text(form, "id"), text(form, "otherId")),
    (data) => redirect(`/admin/people/${data.personId}`),
  );
}

export async function removePerson(_prev: FormState, form: FormData): Promise<FormState> {
  if (text(form, "confirm") !== "yes") return said("Tick the box to confirm. This can’t be undone.");
  return attempt(
    (session) => deletePerson(session, text(form, "id")),
    () => redirect("/admin/people"),
  );
}

export async function newEvent(_prev: FormState, form: FormData): Promise<FormState> {
  const [date, time] = [text(form, "date"), text(form, "time")];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return said("Add the date and the start time.");
  return attempt(
    // The date and time as typed are the time on the wall in Philadelphia.
    (session) => createEvent(session, { title: text(form, "title"), startsAt: `${date}T${time}`, venue: text(form, "venue") }),
    (data) => redirect(`/admin/events/${data.event.id}`),
  );
}

export async function changeCheckIn(_prev: FormState, form: FormData): Promise<FormState> {
  const mode = text(form, "mode");
  if (!isCheckInMode(mode)) return said("Choose the schedule, open or closed.");
  return attempt(
    (session) => setCheckIn(session, text(form, "eventId"), mode),
    (data) => {
      refresh();
      return { ok: true, message: data.event.checkIn.open ? "Guest check-in is open." : "Guest check-in is closed." };
    },
  );
}

export async function runSyncNow(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await currentSession();
  if (!session) redirect("/admin/login");
  const result = await runSync(session, text(form, "source"));
  if (!result.ok) {
    if (result.reason === "login") {
      await endSession();
      redirect("/admin/login");
    }
    if (result.reason === "conflict") return said("It is already running. Give it a minute.");
    return said(result.reason === "unavailable" ? "The run did not answer in time. Check the list below in a minute." : "That isn’t available.");
  }
  refresh();
  const { run } = result.data;
  return run.ok ? { ok: true, message: "Ran just now." } : said(`The run failed: ${run.error ?? "no reason given"}.`);
}
