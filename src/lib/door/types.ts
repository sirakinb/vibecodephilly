// The shapes the Worker's door and admin endpoints reply with (worker/door.ts,
// worker/admin.ts), as the website and its pages use them.
import type { Role } from "./rules";

export type DoorEvent = { id: string; title: string; startsAt: string | null; venue: string | null };

export type Login = { id: string; label: string; role: Role; eventId: string | null };

export type Arrival = { id: string; at: string; method: string; partySize: number };

export type GuestRow = {
  // The registration that speaks for this person.
  id: string;
  name: string;
  status: string;
  partySize: number;
  sources: string[];
  // Null when there is no email to recognise them by.
  returning: boolean | null;
  checkIn: Arrival | null;
  // Master role only.
  email?: string | null;
};

export type WalkInRow = { id: string; name: string; returning: boolean | null; checkIn: Arrival; email?: string | null };

export type Snapshot = {
  event: DoorEvent;
  // Moves whenever a check-in is made or undone.
  version: number;
  counts: { expected: number; checkedIn: number; expectedGuests: number; checkedInGuests: number; walkIns: number };
  guests: GuestRow[];
  walkIns: WalkInRow[];
};

export type EventSummary = DoorEvent & { expected: number; checkedIn: number };

export type Insights = {
  email: string;
  names: string[];
  eventsCheckedIn: number;
  eventsRsvped: number;
  firstEvent: boolean;
  firstSeenAt: string | null;
  emailList: { onList: boolean; unsubscribed: boolean };
  birthday: { month: number; day: number } | null;
  answers: { question: string; answer: string }[];
  submissions: { kind: string; label: string; submittedAt: string; answers: Record<string, string | string[]> }[];
  history: { eventId: string; title: string; startsAt: string | null; rsvps: { source: string; status: string; partySize: number }[]; checkedInAt: string | null }[];
};
