// Whose address a request is counted under. vibecodephl.com reaches Vercel through
// Cloudflare, so the address Vercel reports there is Cloudflare's, not the visitor's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clientIp, fromCloudflare } from "../src/lib/door/caller.ts";

const ip = (headers) => clientIp((name) => headers[name] ?? null);

test("Cloudflare's own addresses are recognised, and nobody else's", () => {
  for (const address of ["104.21.65.147", "172.67.164.27", "173.245.48.1", "173.245.63.254", "162.159.0.1", "104.27.255.255", "172.71.0.9", "131.0.75.255", "::ffff:104.21.65.147", "2606:4700:10::6816:4193", "2400:cb00:1::1", "2a06:98c0::1", "2a06:98c7:ffff::1", "2c0f:f248::1"]) {
    assert.equal(fromCloudflare(address), true, address);
  }
  for (const address of ["203.0.113.9", "173.245.64.1", "173.245.47.255", "104.28.0.1", "104.15.255.255", "172.63.255.255", "172.72.0.1", "76.76.21.21", "10.0.0.1", "127.0.0.1", "2a06:98c8::1", "2606:4701::1", "2001:db8::1", "::1", "", "not an address", "999.1.1.1", "1.2.3"]) {
    assert.equal(fromCloudflare(address), false, address);
  }
});

test("straight to Vercel, the address Vercel reports is the visitor's", () => {
  assert.equal(ip({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" }), "203.0.113.9");
  assert.equal(ip({ "x-forwarded-for": " 203.0.113.9 , 10.0.0.1" }), "203.0.113.9");
  assert.equal(ip({ "x-real-ip": "2001:db8::7" }), "2001:db8::7");
});

test("through Cloudflare, the visitor's address comes from CF-Connecting-IP", () => {
  // Two guests at the door, arriving through the same Cloudflare address.
  const edge = "172.71.0.9";
  assert.equal(ip({ "x-real-ip": edge, "cf-connecting-ip": "203.0.113.9" }), "203.0.113.9");
  assert.equal(ip({ "x-real-ip": edge, "cf-connecting-ip": "198.51.100.4" }), "198.51.100.4");
  assert.equal(ip({ "x-real-ip": "2606:4700:10::6816:4193", "cf-connecting-ip": "2001:db8::7" }), "2001:db8::7");
});

test("a visitor cannot pick their own address by sending the Cloudflare header themselves", () => {
  // On the direct vercel.app address there is no Cloudflare in the way, so the header
  // is whatever the visitor typed and is ignored.
  assert.equal(ip({ "x-real-ip": "203.0.113.9", "cf-connecting-ip": "1.1.1.1" }), "203.0.113.9");
  assert.equal(ip({ "x-real-ip": "203.0.113.9", "cf-connecting-ip": "198.51.100.4, 5.6.7.8" }), "203.0.113.9");
});

test("when the visitor cannot be told apart, nothing is returned rather than a shared address", () => {
  assert.equal(ip({}), null);
  assert.equal(ip({ "x-real-ip": "" }), null);
  // From Cloudflare, but without the visitor's address: never fall back to Cloudflare's.
  assert.equal(ip({ "x-real-ip": "172.71.0.9" }), null);
  assert.equal(ip({ "x-real-ip": "172.71.0.9", "cf-connecting-ip": " " }), null);
});
