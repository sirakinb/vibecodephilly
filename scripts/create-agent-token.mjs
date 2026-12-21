// Creates a token for the MCP server at /mcp. Prints the token once, to the terminal,
// and writes the SQL that stores it (the hash only, never the token) to standard
// output, to run with wrangler. It does not touch any database.
//
//   node scripts/create-agent-token.mjs "<label>" <access> > /tmp/token.sql
//   wrangler d1 execute vibecodephilly --remote --file /tmp/token.sql
//   rm /tmp/token.sql
//
// <label> says whose token it is ("Aki", "Sam's Codex"). Every change made with the
// token is recorded under this label.
// <access> is one of:
//   read     look things up
//   manage   look things up and make changes
//
// To switch a token off later (the id is the part of the token between the
// underscores, and is also printed here). It stops working on its next request:
//   wrangler d1 execute vibecodephilly --remote --command "UPDATE agent_tokens SET revoked_at = datetime('now') WHERE id = '<id>'"
import { createAgentToken, isAccess } from "../src/lib/door/agent-token.ts";

const quote = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);

// The token row as SQL. Values are written as SQL text, so every one goes through quote().
export function buildSql(token, now) {
  return "INSERT INTO agent_tokens (id, label, access, token_salt, token_hash, created_at) VALUES (" + [token.id, token.label, token.access, token.salt, token.hash, now].map(quote).join(", ") + ");";
}

// Checks the arguments and makes the token. Returns an error message instead of
// throwing, so the command line can print it.
export async function createToken(label, access) {
  const name = typeof label === "string" ? label.trim() : "";
  if (!name || name.length > 100) return { error: "the label must be 1 to 100 characters" };
  if (!isAccess(access)) return { error: "the access must be read or manage" };
  const made = await createAgentToken();
  return { token: made.token, row: { id: made.id, label: name, access, salt: made.salt, hash: made.hash } };
}

if (import.meta.main) {
  const [label, access] = process.argv.slice(2);
  const made = await createToken(label, access);
  if (made.error) {
    console.error(`${made.error}\nusage: node scripts/create-agent-token.mjs "<label>" <read|manage> > /tmp/token.sql`);
    process.exit(2);
  }
  process.stdout.write(buildSql(made.row, new Date().toISOString()) + "\n");

  // The token goes to the terminal (stderr), never into the SQL file.
  console.error(`\nMCP token for ${made.row.label} (${made.row.access === "manage" ? "read and make changes" : "read only"})`);
  console.error(`  id     ${made.row.id}`);
  console.error(`  token  ${made.token}`);
  console.error("\nThis is the only time the token is shown. Pass it on privately. See docs/mcp.md for how to connect.");
  if (process.stdout.isTTY) console.error("The SQL above is not saved anywhere: run again with > /tmp/token.sql to keep it.");
}
