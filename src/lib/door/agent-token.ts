// Tokens for the MCP server at /mcp. A token looks like `vcpmcp_<id>_<secret>`: the id
// finds the row in `agent_tokens`, and only a salted SHA-256 hash of the secret is
// stored. Web Crypto only, so the same code runs in the Worker, in Node and in tests.
//
// A passcode is hashed slowly (passcode.ts) because a person might choose or shorten
// one. This secret is 160 random bits and is never typed, so it cannot be guessed
// however fast one hash is, and a fast hash keeps every MCP request inside a Worker's
// CPU allowance.

export type Access = "read" | "manage";
export const accessLevels: readonly Access[] = ["read", "manage"];
export const isAccess = (v: unknown): v is Access => v === "read" || v === "manage";

// 32 characters that are hard to mix up (no l, o, 0 or 1), as in passcode.ts.
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const ID_LENGTH = 10;
const SECRET_LENGTH = 32; // 160 bits
const TOKEN = new RegExp(`^vcpmcp_([${ALPHABET}]{${ID_LENGTH}})_([${ALPHABET}]{${SECRET_LENGTH}})$`);

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function randomText(length: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  // 32 characters, so the low five bits of each byte pick one without bias.
  return Array.from(bytes, (b) => ALPHABET[b & 31]).join("");
}

export async function hashTokenSecret(secret: string, salt: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${secret}`))));
}

// Splits a token into its id and secret. Exact: a token is pasted into a config file,
// never typed, so nothing is forgiven.
export function parseAgentToken(given: unknown): { id: string; secret: string } | null {
  if (typeof given !== "string" || given.length > 100) return null;
  const match = TOKEN.exec(given);
  return match ? { id: match[1], secret: match[2] } : null;
}

// A new token and what to store for it. The token is shown once and never kept.
export async function createAgentToken() {
  const id = randomText(ID_LENGTH);
  const secret = randomText(SECRET_LENGTH);
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { token: `vcpmcp_${id}_${secret}`, id, salt, hash: await hashTokenSecret(secret, salt) };
}

// True when the secret matches the stored hash. Compares every character, so the time
// taken says nothing about where two hashes differ.
export async function checkTokenSecret(secret: string, stored: { salt: string; hash: string }): Promise<boolean> {
  const given = await hashTokenSecret(secret, stored.salt);
  let diff = given.length ^ stored.hash.length;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ (stored.hash.charCodeAt(i) || 0);
  return diff === 0;
}
