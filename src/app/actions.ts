"use server";

import { parseSubmission } from "@/lib/submissions/schema";
import { saveSubmission } from "@/lib/submissions/store";

export type FormState = { ok: boolean; message: string } | null;

// Every form on the site (talent, partner, speaker, showcase) submits here. A
// submission goes to the Cloudflare D1 database and nowhere else, through the
// submissions Worker. The CRM sync that used to run here is parked in src/lib/crm.ts.
export async function submitForm(_prev: FormState, formData: FormData): Promise<FormState> {
  // Validation, including the write-in fold ("Other" becomes "Other: <text>"), lives in
  // src/lib/submissions/schema.ts.
  const parsed = parseSubmission(formData);
  if (!parsed.ok) return { ok: false, message: parsed.message };

  const submittedAt = new Date().toISOString();
  // Only a write the Worker confirmed counts as saved.
  const saved = await saveSubmission(parsed.submission, submittedAt);
  if (!saved.ok) {
    // The one case where the answers are written anywhere else: the database did not
    // take them, so keep a copy in the server log to recover the lead by hand.
    console.error("[submissions] not saved:", saved.error, JSON.stringify({ submittedAt, ...parsed.submission }));
    return { ok: false, message: "We couldn't save that. Please try again in a minute." };
  }

  return { ok: true, message: "Got it. We'll be in touch." };
}
