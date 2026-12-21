// How a website form entry reads in the portal: which questions it holds, what each
// was called on the form, and which few answers say the most at a glance. Nothing here
// touches the network. The questions and their order come from
// src/lib/submissions/schema.ts, and tests/crm-forms.test.mjs fails if a label here and
// the form a visitor fills in drift apart.
import { fields, kinds, type Kind } from "../submissions/schema";

export type Answers = Record<string, string | string[]>;

// The forms a master login can switch between. The program waitlist is a draft page:
// its entries are listed under All, and it gets a tab only while its list is open.
export const FORM_TABS: { kind: Kind; label: string }[] = [
  { kind: "talent", label: "Talent" },
  { kind: "partner", label: "Partner" },
  { kind: "speak", label: "Speakers" },
  { kind: "showcase", label: "Showcase" },
];
export const DRAFT_TABS: { kind: Kind; label: string }[] = [{ kind: "program", label: "Program" }];

// What a list of one form's entries is called when it is empty.
export const ENTRY_NAMES: Record<Kind, string> = {
  talent: "talent network entries",
  partner: "partner inquiries",
  speak: "speaker applications",
  showcase: "showcase projects",
  program: "program waitlist entries",
};

export const isKind = (value: string): value is Kind => (kinds as readonly string[]).includes(value);

// Every form starts with these two, which are stored beside the answers.
const CONTACT = { name: "Full name", email: "Email" };

// Each question as the form words it.
export const QUESTIONS: Record<Kind, Record<string, string>> = {
  talent: {
    linkedin: "LinkedIn",
    portfolio: "Portfolio or website",
    skills: "What are you best at?",
    level: "Experience",
    tools: "AI tools you use",
    looking: "Open to",
    about: "Anything else we should know?",
  },
  partner: { org: "Organization", website: "Website", type: "Interested in", details: "Tell us more" },
  speak: { format: "Format", title: "Working title", pitch: "What will people learn or see?", link: "Link" },
  showcase: { project: "Project name", url: "Live link", stack: "Built with", description: "What does it do?" },
  program: { track: "I want to", format: "How you'd like to learn", level: "Where you are with AI", about: "Anything else we should know?" },
};

// The answers worth seeing before an entry is opened, with a short name for each.
const GLANCE: Record<Kind, [field: string, label: string][]> = {
  talent: [
    ["skills", "Skills"],
    ["level", "Experience"],
    ["looking", "Open to"],
  ],
  partner: [
    ["org", "Organization"],
    ["type", "Interested in"],
  ],
  speak: [
    ["format", "Format"],
    ["title", "Working title"],
  ],
  showcase: [
    ["project", "Project"],
    ["url", "Live link"],
  ],
  program: [
    ["track", "Wants to"],
    ["format", "Format"],
  ],
};

// The list of entries carries at most this much of one answer, ending in an ellipsis.
// (worker/crm.ts, listSubmissions.)
const LIST_LIMIT = 400;
export const isCut = (answer: string | string[] | undefined): boolean => typeof answer === "string" && answer.length >= LIST_LIMIT && answer.endsWith("…");

// The address to link to, only when the answer is a whole web address. Anything else
// (a script, a mail link, an address that was cut short) is shown as plain text.
export function webLink(value: string): string | null {
  if (isCut(value) || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// "https://www.bot.example.com/" reads as "bot.example.com" where space is short.
export const shortLink = (href: string) => href.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");

// The same naming a person's history uses, for a field no form here knows.
const fromField = (field: string) => field.charAt(0).toUpperCase() + field.slice(1).replace(/_/g, " ");

export type Answer = {
  field: string;
  label: string;
  // Empty when the question was left blank.
  text: string;
  href: string | null;
  // More than a line: kept with its line breaks.
  long: boolean;
  // True when the list held only the start of this answer.
  cut: boolean;
};

function read(kind: string, field: string, label: string, value: string | string[] | undefined): Answer {
  const rule = isKind(kind) ? fields[kind][field] : undefined;
  const text = Array.isArray(value) ? value.join(", ") : (value ?? "");
  return { field, label, text, href: rule?.type === "url" && text ? webLink(text) : null, long: rule?.type === "textarea", cut: isCut(value) };
}

// The few answers shown on an entry's row. Questions left blank are left out.
export function glance(kind: string, answers: Answers): Answer[] {
  if (!isKind(kind)) return [];
  return GLANCE[kind].map(([field, label]) => read(kind, field, label, answers[field])).filter((answer) => answer.text);
}

// Every question in the order the form asks them, answered or not, then anything else
// that was stored (an entry from an older version of a form).
export function inFormOrder(kind: string, name: string, email: string, answers: Answers): Answer[] {
  const known = isKind(kind) ? Object.keys(fields[kind]) : [];
  const labels: Record<string, string> = isKind(kind) ? QUESTIONS[kind] : {};
  const extra = Object.keys(answers).filter((field) => !known.includes(field));
  return [
    { field: "name", label: CONTACT.name, text: name, href: null, long: false, cut: false },
    { field: "email", label: CONTACT.email, text: email, href: null, long: false, cut: false },
    ...[...known, ...extra].map((field) => read(kind, field, labels[field] ?? fromField(field), answers[field])),
  ];
}

// The address of a list of entries: which form, which page, and which entry is open.
export function formsHref(at: { kind?: string; cursor?: string; open?: string } = {}): string {
  const params = new URLSearchParams();
  if (at.kind) params.set("kind", at.kind);
  if (at.cursor) params.set("cursor", at.cursor);
  if (at.open) params.set("open", at.open);
  const query = params.toString();
  return `/admin/forms${query ? `?${query}` : ""}${at.open ? `#entry-${at.open}` : ""}`;
}
