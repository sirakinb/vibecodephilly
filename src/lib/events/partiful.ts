// Turns Partiful's guest data into registration rows. Partiful returns two lists for an
// event: the guests (RSVP status, party size) and their questionnaire responses (email
// and answers), joined here by guest id.

export type PartifulGuest = {
  id: string;
  name?: string;
  status?: string;
  count?: number;
  rsvpDate?: string;
  userId?: string;
  rsvpMessage?: string;
};

export type PartifulResponse = {
  guestId: string;
  email?: string;
  answers?: { questionId?: string; question?: string; answer?: string }[];
};

// The shape every platform's guests are turned into before they are stored.
export type Registration = {
  source: "partiful" | "eventbrite";
  externalId: string;
  externalUserId: string | null;
  name: string;
  email: string | null;
  emailNormalized: string | null;
  status: string;
  partySize: number;
  answers: { questionId: string | null; question: string; answer: string }[];
  note: string | null;
  registeredAt: string | null;
};

// Partiful's statuses in the words used across every platform. Anything new is kept
// as Partiful sent it (lower case) rather than dropped.
const statuses: Record<string, string> = {
  GOING: "going",
  // An approval-only event: the host let them in.
  APPROVED: "going",
  MAYBE: "maybe",
  INTERESTED: "interested",
  SENT: "invited",
  WAITLIST: "waitlist",
  DECLINED: "declined",
};

const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\u0000/g, "").trim().slice(0, max) : "");

export function toRegistrations(guests: PartifulGuest[], responses: PartifulResponse[]): Registration[] {
  const byGuest = new Map(responses.map((r) => [r.guestId, r]));
  return guests
    .filter((guest) => text(guest.id, 200))
    .map((guest) => {
      const response = byGuest.get(guest.id);
      const email = text(response?.email, 254);
      const raw = text(guest.status, 40);
      return {
        source: "partiful" as const,
        externalId: text(guest.id, 200),
        externalUserId: text(guest.userId, 200) || null,
        name: text(guest.name, 200) || "Guest",
        email: /^\S+@\S+\.\S+$/.test(email) ? email : null,
        emailNormalized: /^\S+@\S+\.\S+$/.test(email) ? email.toLowerCase() : null,
        status: statuses[raw] ?? (raw.toLowerCase() || "unknown"),
        partySize: Number.isInteger(guest.count) && (guest.count as number) >= 1 ? (guest.count as number) : 1,
        answers: (response?.answers ?? [])
          .map((a) => ({ questionId: text(a.questionId, 100) || null, question: text(a.question, 500), answer: text(a.answer, 2000) }))
          .filter((a) => a.question && a.answer),
        note: text(guest.rsvpMessage, 1000) || null,
        registeredAt: text(guest.rsvpDate, 40) || null,
      };
    });
}
