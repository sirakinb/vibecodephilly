// The CRM sync that used to run on every form submission. Nothing calls it now:
// submissions go only to the Cloudflare D1 database (see src/app/actions.ts). It is
// kept, unchanged, for when the CRM is connected again.
import type { Kind } from "./submissions/schema";

const tagFor: Record<Kind, string> = {
  talent: "talent",
  partner: "partner",
  speak: "speaker",
  showcase: "showcase",
  program: "program",
};

const list = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : v);

const kindTitle: Record<Kind, string> = {
  talent: "Talent network",
  partner: "Partner inquiry",
  speak: "Speaker application",
  showcase: "Showcase submission",
  program: "Program waitlist",
};

const labels: Record<string, string> = {
  linkedin: "LinkedIn",
  portfolio: "Portfolio",
  skills: "Skills",
  level: "Experience",
  tools: "AI tools",
  looking: "Open to",
  about: "About",
  org: "Organization",
  website: "Website",
  type: "Interested in",
  details: "Details",
  format: "Format",
  title: "Talk title",
  pitch: "Pitch",
  link: "Link",
  project: "Project",
  url: "Live link",
  stack: "Built with",
  description: "Description",
  track: "Wants to",
};

// One "Label: value" line per answer, under a dated heading for the form.
function buildNotes(kind: Kind, entry: Record<string, string | string[]>) {
  const skip = new Set(["name", "email", "kind", "submittedAt"]);
  const lines = Object.entries(entry)
    .filter(([k, v]) => !skip.has(k) && list(v))
    .map(([k, v]) => `${labels[k] ?? k}: ${list(v)}`);
  const date = new Date(String(entry.submittedAt)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
  return { body: lines.join("\n"), text: [`${kindTitle[kind]}, ${date}`, ...lines].join("\n") };
}

export async function syncToCrm(kind: Kind, name: string, email: string, entry: Record<string, string | string[]>) {
  const token = process.env.MANOR_API_TOKEN;
  const base = process.env.MANOR_API_URL ?? "https://vibecodephilly.agentworkspace.cloud";
  if (!token) {
    console.error("[crm] MANOR_API_TOKEN is not set, skipping sync");
    return;
  }

  const [first, ...rest] = name.split(/\s+/);
  const company = kind === "partner" ? String(entry.org ?? "") : undefined;

  const call = async (body: object, key?: string) => {
    const res = await fetch(`${base}/v1/crm/contacts/upsert`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(key && { "Idempotency-Key": key }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { contact: { tags?: string[]; notes?: string | null } };
  };

  try {
    // The upsert replaces tags and notes, so read the current contact first (an
    // identifier-only upsert changes nothing) and merge, so someone who joins as talent
    // and later submits a showcase keeps both tags and both notes.
    // A name is required when the lookup ends up creating the contact.
    const id = { source: "website", external_id: email.toLowerCase(), email, first_name: first };
    const { contact } = await call(id);
    const block = buildNotes(kind, entry);
    // Skip the block if this exact submission is already in the notes (a resubmit).
    const notes = block.body && contact.notes?.includes(block.body) ? contact.notes : [contact.notes, block.text].filter(Boolean).join("\n\n");
    await call(
      {
        ...id,
        last_name: rest.join(" ") || undefined,
        company: company || undefined,
        tags: [...new Set([...(contact.tags ?? []), "website", tagFor[kind]])],
        notes,
      },
      `${kind}:${email.toLowerCase()}:${entry.submittedAt}`,
    );
  } catch (err) {
    console.error("[crm] sync failed", err);
  }
}
