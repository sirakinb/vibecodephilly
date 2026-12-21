// Works out a visitor's own address from the request headers, for counting attempts.
//
// The site runs on Vercel, and vibecodephl.com reaches Vercel through Cloudflare. On
// that path the address Vercel reports (x-real-ip) is Cloudflare's, shared by many
// visitors, and the visitor's own is in CF-Connecting-IP. That header is only believed
// when the request really came from Cloudflare: on the direct vercel.app address a
// visitor could send it themselves to dodge the counting.

// Cloudflare's published ranges: https://www.cloudflare.com/ips-v4 and /ips-v6
// (checked 2026-12-20). They change rarely; an address missing from this list is simply
// treated as a visitor's own.
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];
// The first 32 bits of each range, and how many of them count.
const CLOUDFLARE_V6: [number, number][] = [
  [0x2400cb00, 32],
  [0x26064700, 32],
  [0x2803f800, 32],
  [0x2405b500, 32],
  [0x24058100, 32],
  [0x2a0698c0, 29],
  [0x2c0ff248, 32],
];

const mask = (bits: number) => (bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);

function v4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
}

// The first 32 bits of an IPv6 address written in full or with "::" later on.
function v6Head(ip: string): number | null {
  const [a, b] = ip.split(":");
  if (!a || !/^[0-9a-f]{1,4}$/i.test(a) || (b && !/^[0-9a-f]{1,4}$/i.test(b))) return null;
  return ((parseInt(a, 16) << 16) | parseInt(b || "0", 16)) >>> 0;
}

export function fromCloudflare(ip: string): boolean {
  const address = ip.trim().replace(/^::ffff:/i, "");
  const n = v4(address);
  if (n !== null) {
    return CLOUDFLARE_V4.some((range) => {
      const [base, bits] = range.split("/");
      return ((n & mask(Number(bits))) >>> 0) === ((v4(base)! & mask(Number(bits))) >>> 0);
    });
  }
  const head = address.includes(":") ? v6Head(address) : null;
  return head !== null && CLOUDFLARE_V6.some(([base, bits]) => ((head & mask(bits)) >>> 0) === ((base & mask(bits)) >>> 0));
}

const clean = (value: string | null | undefined) => value?.split(",")[0].trim().slice(0, 100) || null;

// The visitor's own address, or null when it cannot be told. Null means "do not count
// by network", which is the safe side at a door: better no limit than every guest
// behind Cloudflare sharing one.
export function clientIp(header: (name: string) => string | null | undefined): string | null {
  const reported = clean(header("x-real-ip")) ?? clean(header("x-forwarded-for"));
  if (!reported) return null;
  if (!fromCloudflare(reported)) return reported;
  return clean(header("cf-connecting-ip"));
}
