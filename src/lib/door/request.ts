// What the website's server reads off the incoming request for the door and the admin
// portal. Next.js only: this file uses next/headers.
import { headers } from "next/headers";
import { clientIp } from "./caller";

// The visitor's own address, used only to count attempts (the Worker stores a hash of
// it, never the address). See caller.ts for how it is worked out behind Cloudflare.
export async function callerIp(): Promise<string | null> {
  const list = await headers();
  return clientIp((name) => list.get(name));
}

// The address this site is being visited at, for links that are printed or scanned.
export async function siteOrigin(): Promise<string> {
  const list = await headers();
  const host = list.get("x-forwarded-host") ?? list.get("host") ?? "vibecodephl.com";
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${list.get("x-forwarded-proto")?.split(",")[0] ?? (local ? "http" : "https")}://${host}`;
}
