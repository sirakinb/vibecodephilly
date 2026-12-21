// Checking a teammate's agent token (table `agent_tokens`, made with
// scripts/create-agent-token.mjs). Shared by the MCP server, where the token is sent
// with every request, and the web sign-in page (worker/oauth.ts), where it is typed
// once. Both count a wrong token against the same limits, so a guess costs the same
// wherever it is tried.
import { checkTokenSecret, parseAgentToken, type Access } from "../src/lib/door/agent-token";
import { attempts, countAttempt, type Database } from "./http";

// Wrong tokens allowed per network and per token id before both must wait.
export const BAD_TOKENS = { max: 10, windowMs: 10 * 60_000 };

export type AgentToken = { id: string; label: string; access: Access; lastUsedAt: string | null };
type TokenRow = { id: string; label: string; access: string; token_salt: string; token_hash: string; last_used_at: string | null; revoked_at: string | null };

// A fixed stand-in, so an unknown token id costs the same work as a real one.
const NOBODY = { salt: "00".repeat(16), hash: "00".repeat(32) };

// The token's row when it is good. Otherwise `limited` says whether the caller has to
// wait (too many wrong tries) or was simply wrong: missing, malformed, unknown, wrong
// or revoked, which all look the same from outside.
export async function checkAgentToken(db: Database, given: string, network: string | null): Promise<{ ok: true; token: AgentToken } | { ok: false; limited: boolean }> {
  const parsed = parseAgentToken(given);
  const byNetwork = network ? `mcp-bad:${network}` : null;
  // Counted per token id as well, but only for something shaped like a token.
  const byToken = parsed ? `mcp-bad-id:${parsed.id}` : null;

  const [fromNetwork, atToken, row] = await Promise.all([
    byNetwork ? attempts(db, byNetwork, BAD_TOKENS.windowMs) : 0,
    byToken ? attempts(db, byToken, BAD_TOKENS.windowMs) : 0,
    parsed ? db.prepare("SELECT id, label, access, token_salt, token_hash, last_used_at, revoked_at FROM agent_tokens WHERE id = ?").bind(parsed.id).first<TokenRow>() : null,
  ]);
  if (fromNetwork >= BAD_TOKENS.max || atToken >= BAD_TOKENS.max) return { ok: false, limited: true };

  const matches = await checkTokenSecret(parsed?.secret ?? "", row ? { salt: row.token_salt, hash: row.token_hash } : NOBODY);
  if (!row || !matches || row.revoked_at || (row.access !== "read" && row.access !== "manage")) {
    await Promise.all([byNetwork ? countAttempt(db, byNetwork, BAD_TOKENS.windowMs) : null, byToken ? countAttempt(db, byToken, BAD_TOKENS.windowMs) : null]);
    return { ok: false, limited: false };
  }
  return { ok: true, token: { id: row.id, label: row.label, access: row.access, lastUsedAt: row.last_used_at } };
}
