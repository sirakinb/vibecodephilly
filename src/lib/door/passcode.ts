// Admin passcodes. A passcode looks like `vcp_<id>_<secret>`: the id finds the login
// row, and only a salted PBKDF2-SHA-512 hash of the secret is stored. Web Crypto only,
// so the same code runs in the Worker, in Node and in the tests.

// 32 characters that are hard to mix up when read aloud or typed (no l, o, 0 or 1).
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const ID_LENGTH = 8;
const SECRET_LENGTH = 24; // 120 bits
const PASSCODE = new RegExp(`^vcp_([${ALPHABET}]{${ID_LENGTH}})_([${ALPHABET}]{${SECRET_LENGTH}})$`);

// The secret is 120 random bits, so it cannot be guessed however cheap one hash is. The
// count is kept low enough for one check to fit a Worker's CPU allowance on any plan,
// and Workers refuse more than 100,000. It is stored per login, so it can be raised.
export const DEFAULT_ITERATIONS = 10_000;
export const MAX_ITERATIONS = 100_000;

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => new Uint8Array((text.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));

function randomText(length: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  // 32 characters, so the low five bits of each byte pick one without bias.
  return Array.from(bytes, (b) => ALPHABET[b & 31]).join("");
}

export async function hashSecret(secret: string, saltHex: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: unhex(saltHex), iterations }, key, 256);
  return hex(new Uint8Array(bits));
}

// Splits what someone typed into the login id and the secret. Spaces and capitals are
// forgiven, since passcodes get pasted from messages.
export function parsePasscode(typed: unknown): { id: string; secret: string } | null {
  if (typeof typed !== "string" || typed.length > 200) return null;
  const match = PASSCODE.exec(typed.replace(/\s+/g, "").toLowerCase());
  return match ? { id: match[1], secret: match[2] } : null;
}

// A new passcode and what to store for it. The passcode is shown once and never kept.
export async function createPasscode(iterations = DEFAULT_ITERATIONS) {
  const id = randomText(ID_LENGTH);
  const secret = randomText(SECRET_LENGTH);
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { passcode: `vcp_${id}_${secret}`, id, salt, hash: await hashSecret(secret, salt, iterations), iterations };
}

// True when the secret matches the stored hash. Compares every character, so the time
// taken says nothing about where two hashes differ.
export async function checkSecret(secret: string, stored: { salt: string; hash: string; iterations: number }): Promise<boolean> {
  if (!Number.isInteger(stored.iterations) || stored.iterations < 1 || stored.iterations > MAX_ITERATIONS) return false;
  const given = await hashSecret(secret, stored.salt, stored.iterations);
  let diff = given.length ^ stored.hash.length;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ (stored.hash.charCodeAt(i) || 0);
  return diff === 0;
}
