// Turns Eventbrite's attendee records into registration rows. Eventbrite returns one
// record per ticket, with the buyer's name and email under `profile`.
import type { Registration } from "./partiful";

export type EventbriteAttendee = {
  id: string;
  created?: string;
  quantity?: number;
  status?: string;
  cancelled?: boolean;
  refunded?: boolean;
  profile?: { name?: string; first_name?: string; last_name?: string; email?: string };
  answers?: { question_id?: string; question?: string; answer?: string }[];
};

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\u0000/g, "").trim().slice(0, max) : "");

// Eventbrite's wording in the words used across every platform.
function statusOf(attendee: EventbriteAttendee) {
  if (attendee.cancelled || attendee.refunded) return "cancelled";
  const raw = text(attendee.status, 40);
  if (raw === "Attending" || raw === "Checked In") return "going";
  if (raw === "Not Attending") return "declined";
  return raw.toLowerCase().replace(/\s+/g, "_") || "unknown";
}

export function toRegistrations(attendees: EventbriteAttendee[]): Registration[] {
  return attendees
    .filter((attendee) => text(attendee.id, 200))
    .map((attendee) => {
      const profile = attendee.profile ?? {};
      const email = text(profile.email, 254);
      const valid = /^\S+@\S+\.\S+$/.test(email);
      return {
        source: "eventbrite" as const,
        externalId: text(attendee.id, 200),
        externalUserId: null,
        name: text(profile.name, 200) || [text(profile.first_name, 100), text(profile.last_name, 100)].filter(Boolean).join(" ") || "Guest",
        email: valid ? email : null,
        emailNormalized: valid ? email.toLowerCase() : null,
        status: statusOf(attendee),
        partySize: Number.isInteger(attendee.quantity) && (attendee.quantity as number) >= 1 ? (attendee.quantity as number) : 1,
        answers: (attendee.answers ?? [])
          .map((a) => ({ questionId: text(a.question_id, 100) || null, question: text(a.question, 500), answer: text(a.answer, 2000) }))
          .filter((a) => a.question && a.answer),
        note: null,
        registeredAt: text(attendee.created, 40) || null,
      };
    });
}
