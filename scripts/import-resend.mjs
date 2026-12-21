// Copies the contacts already on a Resend list into the database's email list, by hand.
// The Worker's scheduled sync (worker/sync-resend.ts) normally does this. This is the
// fallback. Safe to re-run. It never re-subscribes anyone and never blanks a name.
//
//   RESEND_API_KEY=... node scripts/import-resend.mjs <resend-audience-id> > /tmp/contacts.sql
//   wrangler d1 execute vibecodephilly --remote --file /tmp/contacts.sql
//   rm /tmp/contacts.sql      (it holds people's email addresses)
//
// The Resend account holds other lists too. Only the audience id given here is read.
const quote = (v) => (v === null || v === undefined || v === "" ? "NULL" : `'${String(v).replaceAll("\u0000", "").replaceAll("'", "''")}'`);

export function buildSql(contacts, now) {
  const seen = new Set();
  return contacts
    .map((c) => ({ ...c, email: String(c.email ?? "").trim() }))
    .filter((c) => /^\S+@\S+\.\S+$/.test(c.email) && c.email.length <= 254 && !seen.has(c.email.toLowerCase()) && seen.add(c.email.toLowerCase()))
    .map(
      (c) =>
        `INSERT INTO email_contacts (email_normalized, email, first_name, last_name, unsubscribed, source, resend_contact_id, subscribed_at, resend_synced_at, created_at, updated_at) VALUES (` +
        [c.email.toLowerCase(), c.email, c.first_name?.trim(), c.last_name?.trim()].map(quote).join(", ") +
        `, ${c.unsubscribed ? 1 : 0}, 'resend', ` +
        [c.id, c.created_at, now, now, now].map(quote).join(", ") +
        `) ON CONFLICT (email_normalized) DO UPDATE SET first_name = coalesce(excluded.first_name, first_name), last_name = coalesce(excluded.last_name, last_name), unsubscribed = max(unsubscribed, excluded.unsubscribed), resend_contact_id = excluded.resend_contact_id, subscribed_at = coalesce(subscribed_at, excluded.subscribed_at), resend_synced_at = excluded.resend_synced_at, updated_at = excluded.updated_at;`,
    )
    .join("\n");
}

if (import.meta.main) {
  const [audience] = process.argv.slice(2);
  const key = process.env.RESEND_API_KEY?.trim();
  if (!audience || !key) {
    console.error("usage: RESEND_API_KEY=... node scripts/import-resend.mjs <resend-audience-id>");
    process.exit(2);
  }
  const contacts = [];
  for (let after = ""; ; ) {
    // Resend allows two requests a second.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const res = await fetch(`https://api.resend.com/audiences/${audience}/contacts?limit=100${after && `&after=${after}`}`, { headers: { Authorization: `Bearer ${key}` } });
    const page = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(page?.data)) {
      console.error(`Resend returned HTTP ${res.status}. Nothing was written.`);
      process.exit(1);
    }
    contacts.push(...page.data);
    if (!page.has_more || page.data.length === 0) break;
    after = page.data.at(-1).id;
  }
  process.stdout.write(buildSql(contacts, new Date().toISOString()) + "\n");
  console.error(`contacts: ${contacts.length}, unsubscribed: ${contacts.filter((c) => c.unsubscribed).length}`);
}
