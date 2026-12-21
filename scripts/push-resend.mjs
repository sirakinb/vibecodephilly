// Pushes people from the database's email list out to Resend: every email_contacts row
// that has no resend_contact_id yet is created in the given Resend audience, and its
// new Resend id is written back. The Worker's scheduled sync (worker/sync-resend.ts)
// normally does this. This is the fallback.
//
//   RESEND_API_KEY=... node scripts/push-resend.mjs <resend-audience-id> [--dry-run] [--limit N]
//
// Safe to re-run: it only sends rows still waiting, and saves progress every 50.
// People who unsubscribed are created as unsubscribed, so Resend never emails them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB = "vibecodephilly";
const quote = (v) => `'${String(v).replaceAll("'", "''")}'`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs wrangler against the real database. Throws if wrangler reports a failure.
function d1(args) {
  return execFileSync("wrangler", ["d1", "execute", DB, "--remote", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
}

// Writes the Resend ids back in one file, kept in a private temp folder and removed after.
function save(done, now) {
  if (done.length === 0) return;
  const dir = mkdtempSync(join(tmpdir(), "vcp-push-"));
  try {
    const file = join(dir, "ids.sql");
    writeFileSync(file, done.map((d) => `UPDATE email_contacts SET resend_contact_id = ${quote(d.id)}, resend_synced_at = ${quote(now)}, updated_at = ${quote(now)} WHERE email_normalized = ${quote(d.email)};`).join("\n") + "\n", { mode: 0o600 });
    d1(["--file", file, "--yes"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function create(key, audience, contact) {
  const base = `https://api.resend.com/audiences/${audience}/contacts`;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const body = JSON.stringify({
    email: contact.email,
    ...(contact.first_name && { first_name: contact.first_name }),
    ...(contact.last_name && { last_name: contact.last_name }),
    unsubscribed: contact.unsubscribed === 1,
  });
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(base, { method: "POST", headers, body });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.id) return data.id;
    // Already there (an earlier run got cut off before saving): use the existing contact.
    if (res.status === 409) {
      const found = await fetch(`${base}/${encodeURIComponent(contact.email)}`, { headers }).then((r) => r.json()).catch(() => null);
      if (found?.id) return found.id;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      await sleep(1500 * attempt);
      continue;
    }
    throw new Error(`HTTP ${res.status} ${String(data?.message ?? "").slice(0, 120)}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const audience = args.find((a) => !a.startsWith("--"));
  const dryRun = args.includes("--dry-run");
  const limit = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;
  const key = process.env.RESEND_API_KEY?.trim();
  if (!audience || (!key && !dryRun)) {
    console.error("usage: RESEND_API_KEY=... node scripts/push-resend.mjs <resend-audience-id> [--dry-run] [--limit N]");
    process.exit(2);
  }

  const waiting = JSON.parse(d1(["--json", "--command", "SELECT email_normalized, email, first_name, last_name, unsubscribed FROM email_contacts WHERE resend_contact_id IS NULL ORDER BY created_at, email_normalized"]))[0].results.slice(0, limit);
  console.log(`waiting to go to Resend: ${waiting.length} (${waiting.filter((c) => c.unsubscribed === 1).length} as unsubscribed)`);
  if (dryRun) process.exit(0);

  let sent = 0;
  let failed = 0;
  let batch = [];
  for (const contact of waiting) {
    try {
      batch.push({ email: contact.email_normalized, id: await create(key, audience, contact) });
      sent++;
    } catch (err) {
      failed++;
      console.error(`one contact was not created: ${err.message}`);
    }
    if (batch.length >= 50) {
      save(batch, new Date().toISOString());
      batch = [];
      console.log(`  ${sent} of ${waiting.length} done`);
    }
    // Resend allows two requests a second.
    await sleep(550);
  }
  save(batch, new Date().toISOString());
  console.log(`created in Resend: ${sent}, failed: ${failed}`);
  process.exit(failed ? 1 : 0);
}
