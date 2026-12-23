// What each website form may submit, and the checks a submission passes before it is
// stored. Field names and order mirror the <SignupForm> definitions in src/app;
// tests/schema.test.mjs fails if a form and this file drift apart.

// The four live forms, plus "program" for the waitlist page that is still a draft.
export const kinds = ["talent", "partner", "speak", "showcase", "program"] as const;
export type Kind = (typeof kinds)[number];

// Bump when the shape of a stored payload changes, so old rows stay readable.
export const PAYLOAD_VERSION = 1;

// `when` makes a question part of the form only while an earlier multi-pick question
// has a given answer: "type=Hiring or sourcing talent". While it does not, the question
// is not shown, its answer is not stored, and `required` does not apply.
type Rule = (
  | { type: "text" | "url"; required?: boolean }
  | { type: "textarea"; required?: boolean; max: number }
  // One pick (radio tiles).
  | { type: "choice"; required?: boolean }
  // Any number of picks (checkbox tiles); `other` allows a `<name>Other` write-in.
  | { type: "choices"; required?: boolean; other?: boolean }
) & { when?: string };

// The two partner interests that bring their own questions.
export const HIRING = "Hiring or sourcing talent";
export const CHALLENGE = "Submitting a project or business challenge";
const hiring = `type=${HIRING}`;
const challenge = `type=${CHALLENGE}`;

export const fields: Record<Kind, Record<string, Rule>> = {
  talent: {
    linkedin: { type: "url" },
    portfolio: { type: "url" },
    skills: { type: "choices", required: true, other: true },
    level: { type: "choice" },
    tools: { type: "choices", other: true },
    examples: { type: "textarea", max: 500 },
    looking: { type: "choices" },
    availability: { type: "choice" },
    about: { type: "textarea", max: 500 },
  },
  partner: {
    org: { type: "text", required: true },
    website: { type: "url" },
    type: { type: "choices", other: true },
    role_type: { type: "choice", required: true, when: hiring },
    role_skills: { type: "text", required: true, when: hiring },
    role_description: { type: "textarea", required: true, max: 600, when: hiring },
    role_location: { type: "choice", required: true, when: hiring },
    role_pay: { type: "text", when: hiring },
    role_start: { type: "text", when: hiring },
    role_link: { type: "url", when: hiring },
    challenge_title: { type: "text", required: true, when: challenge },
    challenge_problem: { type: "textarea", required: true, max: 600, when: challenge },
    challenge_outcome: { type: "textarea", required: true, max: 600, when: challenge },
    challenge_engagement: { type: "choice", required: true, when: challenge },
    challenge_budget: { type: "text", when: challenge },
    challenge_timeline: { type: "text", when: challenge },
    details: { type: "textarea", max: 800 },
  },
  speak: {
    format: { type: "choice", required: true },
    title: { type: "text", required: true },
    pitch: { type: "textarea", required: true, max: 500 },
    link: { type: "url" },
  },
  showcase: {
    project: { type: "text", required: true },
    url: { type: "url", required: true },
    stack: { type: "choices", other: true },
    description: { type: "textarea", required: true, max: 400 },
  },
  program: {
    track: { type: "choice", required: true },
    format: { type: "choice" },
    level: { type: "choice" },
    about: { type: "textarea", max: 500 },
  },
};

export type Submission = {
  kind: Kind;
  name: string;
  email: string;
  // Answers other than name and email. Multi-pick fields are always arrays.
  fields: Record<string, string | string[]>;
};

export type Parsed = { ok: true; submission: Submission } | { ok: false; message: string };

const MAX = { name: 200, email: 254, text: 300, url: 1000, option: 120, options: 20, other: 200 };

const messages = {
  kind: "Unknown form.",
  contact: "Add your name and a valid email.",
  skills: "Pick at least one skill.",
  required: "Fill in the required fields.",
  long: "One of your answers is too long.",
  url: "That link doesn't look right. Use a full address like https://example.com.",
  shape: "Something in the form didn't come through. Refresh the page and try again.",
};

const fail = (message: string): Parsed => ({ ok: false, message });

// Whether a `when` holds, given the answers read so far. A pick that carries a write-in
// ("Something else: a hack night") still counts as that pick.
export function met(when: string | undefined, answers: Record<string, unknown>): boolean {
  if (!when) return true;
  const at = when.indexOf("=");
  const picked = answers[when.slice(0, at)];
  const option = when.slice(at + 1);
  return Array.isArray(picked) && picked.some((v) => v === option || (typeof v === "string" && v.startsWith(`${option}: `)));
}

// Browsers send textarea line breaks as CRLF, which would count twice against `max`.
const clean = (v: string) => v.replace(/\r\n?/g, "\n").trim();
const oneLine = (v: string) => clean(v).replace(/\s*\n\s*/g, " ");

// Links are shown back on the site later, so only real http(s) addresses are kept.
// A bare domain like "yoursite.com" is accepted and stored as https.
function normalizeUrl(raw: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(candidate);
    const web = url.protocol === "http:" || url.protocol === "https:";
    return web && url.hostname.includes(".") ? url.href : null;
  } catch {
    return null;
  }
}

export function parseSubmission(formData: FormData): Parsed {
  const kind = formData.get("kind") as Kind;
  if (!kinds.includes(kind)) return fail(messages.kind);
  const rules = fields[kind];

  // Read every value as a string; a file upload or other non-text value is rejected.
  const read = (key: string): string[] | null => {
    const values = formData.getAll(key);
    return values.every((v) => typeof v === "string") ? (values as string[]) : null;
  };

  const nameIn = read("name");
  const emailIn = read("email");
  if (!nameIn || !emailIn || nameIn.length > 1 || emailIn.length > 1) return fail(messages.shape);
  const name = oneLine(nameIn[0] ?? "");
  const email = clean(emailIn[0] ?? "");
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return fail(messages.contact);
  if (name.length > MAX.name || email.length > MAX.email) return fail(messages.long);

  const out: Record<string, string | string[]> = {};
  for (const [key, rule] of Object.entries(rules)) {
    // A question that is not part of this form right now: whatever came with it is dropped.
    if (!met(rule.when, out)) continue;
    const raw = read(key);
    if (!raw) return fail(messages.shape);

    if (rule.type === "choice" || rule.type === "choices") {
      const picked = [...new Set(raw.map(oneLine).filter(Boolean))];
      if (picked.length > (rule.type === "choice" ? 1 : MAX.options)) return fail(messages.shape);
      if (picked.some((v) => v.length > MAX.option)) return fail(messages.long);

      // Fold the write-in into its list: "Other" becomes "Other: <text>".
      if (rule.type === "choices" && rule.other && picked.length > 0) {
        const otherIn = read(`${key}Other`);
        if (!otherIn || otherIn.length > 1) return fail(messages.shape);
        const text = oneLine(otherIn[0] ?? "");
        if (text.length > MAX.other) return fail(messages.long);
        if (text) picked[picked.length - 1] = `${picked[picked.length - 1]}: ${text}`;
      }

      if (picked.length === 0) {
        if (rule.required) return fail(kind === "talent" && key === "skills" ? messages.skills : messages.required);
        continue;
      }
      out[key] = rule.type === "choice" ? picked[0] : picked;
      continue;
    }

    if (raw.length > 1) return fail(messages.shape);
    const value = rule.type === "textarea" ? clean(raw[0] ?? "") : oneLine(raw[0] ?? "");
    if (!value) {
      if (rule.required) return fail(messages.required);
      continue;
    }
    if (rule.type === "url") {
      if (value.length > MAX.url) return fail(messages.long);
      const url = normalizeUrl(value);
      if (!url) return fail(messages.url);
      out[key] = url;
    } else {
      if (value.length > (rule.type === "textarea" ? rule.max : MAX.text)) return fail(messages.long);
      out[key] = value;
    }
  }

  // Anything else is not stored. `$`-prefixed keys are Next.js server action internals.
  const known = new Set(["kind", "name", "email", ...Object.keys(rules)]);
  for (const [key, rule] of Object.entries(rules)) if (rule.type === "choices" && rule.other) known.add(`${key}Other`);
  const ignored = [...new Set(formData.keys())].filter((k) => !k.startsWith("$") && !known.has(k));
  if (ignored.length > 0) console.warn(`[form submission] ignored unknown ${kind} fields: ${ignored.join(", ").slice(0, 200)}`);

  return { ok: true, submission: { kind, name, email, fields: out } };
}

// The same rules for a submission that arrives as JSON, which is what the Worker
// receives. It trusts nothing about the sender: every answer must have the type and
// size parseSubmission produces, so the database only ever holds that shape.
export function checkSubmission(value: unknown): Submission | null {
  if (!value || typeof value !== "object") return null;
  const { kind, name, email, fields: answers } = value as Record<string, unknown>;
  if (typeof kind !== "string" || !kinds.includes(kind as Kind)) return null;
  if (typeof name !== "string" || !name.trim() || name.length > MAX.name) return null;
  if (typeof email !== "string" || !/^\S+@\S+\.\S+$/.test(email) || email.length > MAX.email) return null;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;

  const rules = fields[kind as Kind];
  const given = answers as Record<string, unknown>;
  if (Object.keys(given).some((key) => !Object.keys(rules).includes(key))) return null;

  const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max;
  const out: Record<string, string | string[]> = {};
  for (const [key, rule] of Object.entries(rules)) {
    const answer = given[key];
    // An answer to a question that was never part of this form is not stored.
    if (!met(rule.when, out)) {
      if (answer !== undefined) return null;
      continue;
    }
    if (answer === undefined) {
      if (rule.required) return null;
      continue;
    }
    if (rule.type === "choices") {
      // A pick can carry a folded write-in: "<option>: <text>".
      const max = MAX.option + MAX.other + 2;
      if (!Array.isArray(answer) || answer.length === 0 || answer.length > MAX.options) return null;
      if (!answer.every((v) => text(v, max))) return null;
      out[key] = answer as string[];
      continue;
    }
    const max = rule.type === "textarea" ? rule.max : rule.type === "url" ? MAX.url : rule.type === "choice" ? MAX.option : MAX.text;
    if (!text(answer, max)) return null;
    if (rule.type === "url" && normalizeUrl(answer) === null) return null;
    out[key] = answer;
  }
  return { kind: kind as Kind, name, email, fields: out };
}
