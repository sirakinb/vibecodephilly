// The MCP server at /mcp: its own sign-in, both generations of the protocol, what each
// access level may do, every tool, and how large an answer can get. The real Worker
// code runs against a SQLite-backed D1 binding. Everyone here is made up.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { parseAgentToken } from "../src/lib/door/agent-token.ts";
import { buildSql, createToken } from "../scripts/create-agent-token.mjs";
import { clock } from "../worker/http.ts";
import worker from "../worker/index.ts";
import { MAX_RESULT, fit } from "../worker/mcp.ts";
import { EVENT, PAST_EVENT, STORE, addGuest, addSubmission, addToken, buildPeople, callAdmin, crmDb, personId, rows, valid, workerEnv } from "./helpers.mjs";

const NOW = Date.parse("2026-12-21T22:45:00.000Z");
const real = { now: clock.now, sleep: clock.sleep };
beforeEach(() => {
  clock.now = () => NOW;
  clock.sleep = async () => {};
});
afterEach(() => {
  clock.now = () => NOW;
});
process.on("exit", () => Object.assign(clock, real));

const MODERN = "2026-07-28";
// Every tool, in the order the server lists them, and the ones a read token may use.
const ALL_TOOLS = ["search_people", "get_person", "list_events", "get_event", "list_submissions", "sync_health", "get_stats", "check_in_guest", "undo_check_in", "add_walk_in", "create_event", "update_event", "set_event_check_in", "update_person_name", "add_person_note", "add_person_tag", "remove_person_tag", "add_person", "unsubscribe_person", "merge_people", "delete_person", "list_tags", "list_activity", "run_sync", "list_connected_apps", "disconnect_app", "get_email_setup", "list_email_lists", "get_email_list", "create_email_list", "add_to_email_list", "remove_from_email_list", "delete_email_list", "list_broadcasts", "get_broadcast", "create_broadcast", "update_broadcast", "send_test_email", "send_broadcast", "delete_broadcast", "send_email", "list_sent_emails", "get_sent_email", "cancel_scheduled_email", "partiful_list_events", "partiful_get_event", "partiful_create_event", "partiful_update_event", "partiful_publish_event", "eventbrite_list_events", "eventbrite_get_event", "eventbrite_create_event", "eventbrite_update_event", "eventbrite_list_venues", "eventbrite_set_ticket", "eventbrite_set_description", "eventbrite_publish_event", "eventbrite_unpublish_event", "eventbrite_cancel_event", "eventbrite_delete_event", "eventbrite_copy_event", "eventbrite_list_discounts", "eventbrite_create_discount"];
const READ_TOOLS = ["search_people", "get_person", "list_events", "get_event", "list_submissions", "sync_health", "get_stats", "list_tags", "get_email_setup", "list_email_lists", "get_email_list", "list_broadcasts", "get_broadcast", "list_sent_emails", "get_sent_email", "partiful_list_events", "partiful_get_event", "eventbrite_list_events", "eventbrite_get_event", "eventbrite_list_venues", "eventbrite_list_discounts"];
const DESTRUCTIVE_TOOLS = ["undo_check_in", "unsubscribe_person", "merge_people", "delete_person", "disconnect_app", "remove_from_email_list", "delete_email_list", "send_broadcast", "delete_broadcast", "send_email", "cancel_scheduled_email", "eventbrite_set_description", "eventbrite_unpublish_event", "eventbrite_cancel_event", "eventbrite_delete_event"];
const META = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

// One HTTP request to /mcp: [status, parsed body or null], with the response on the side.
async function send(db, { token, method = "POST", body, headers = {}, ip = "203.0.113.9", env } = {}) {
  const request = new Request("https://worker.test.invalid/mcp", {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(ip ? { "CF-Connecting-IP": ip } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await worker.fetch(request, workerEnv(db, env));
  const text = await res.text();
  return Object.defineProperty([res.status, text ? JSON.parse(text) : null], "response", { value: res });
}

let nextId = 0;
// A request in the earlier protocol (after `initialize`) and in the current one.
const legacy = (db, token, method, params, version = "2025-11-25") => send(db, { token, body: { jsonrpc: "2.0", id: ++nextId, method, ...(params ? { params } : {}) }, headers: version ? { "MCP-Protocol-Version": version } : {} });
const modern = (db, token, method, params = {}, headers = {}) =>
  send(db, { token, body: { jsonrpc: "2.0", id: ++nextId, method, params: { ...params, _meta: META } }, headers: { "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}), ...headers } });

// Calls a tool and returns its structured result, checking the reply is well formed.
async function tool(db, token, name, args = {}) {
  const [status, body] = await modern(db, token, "tools/call", { name, arguments: args });
  assert.equal(status, 200, JSON.stringify(body));
  const { result } = body;
  assert.equal(result.resultType, "complete");
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  assert.ok(result.content[0].text.length <= MAX_RESULT, `${name}: ${result.content[0].text.length} characters`);
  return Object.assign(result.structuredContent, { isError: result.isError });
}

async function setup() {
  const made = await crmDb();
  const manage = await addToken(made.db, "manage", "Sam's Codex");
  const read = await addToken(made.db, "read", "Riley's Claude");
  return { ...made, manage, read };
}
const audits = (db) => rows(db, "SELECT actor_kind, actor_id, actor_label, via, action FROM audit_log ORDER BY at, rowid");

test("a token is its teammate's own: only its hash is stored, and the script makes one that works", async () => {
  const { db } = await setup();
  const made = await createToken("  Aki ", "manage");
  assert.deepEqual([made.row.label, made.row.access, Boolean(parseAgentToken(made.token))], ["Aki", "manage", true]);
  const sql = buildSql({ ...made.row, label: "Aki's \"laptop\"; DROP TABLE agent_tokens; --" }, "2026-12-21T00:00:00.000Z");
  assert.equal(sql.includes(made.token.split("_")[2]), false);
  db.exec(sql);
  assert.deepEqual(rows(db, "SELECT label, access, last_used_at, revoked_at FROM agent_tokens WHERE id = ?".replace("?", `'${made.row.id}'`)), [{ label: "Aki's \"laptop\"; DROP TABLE agent_tokens; --", access: "manage", last_used_at: null, revoked_at: null }]);
  assert.equal((await legacy(db, made.token, "ping"))[0], 200);
  assert.equal(rows(db, "SELECT last_used_at FROM agent_tokens WHERE id = ?".replace("?", `'${made.row.id}'`))[0].last_used_at, new Date(NOW).toISOString());
  assert.equal(JSON.stringify(rows(db, "SELECT * FROM agent_tokens")).includes(made.token.split("_")[2]), false);

  for (const [label, access] of [["", "read"], ["x".repeat(101), "read"], ["Aki", "admin"], ["Aki", undefined], [7, "read"]]) assert.equal(typeof (await createToken(label, access)).error, "string");
  for (const text of ["", "vcpmcp_short_secret", made.token.toUpperCase(), ` ${made.token}`, `${made.token}x`, made.token.replace("vcpmcp", "vcp"), 7, null]) assert.equal(parseAgentToken(text), null);
});

test("without a good token nothing is answered, whatever is asked", async () => {
  const { db, manage, master } = await setup();
  const [, id, secret] = manage.token.split("_");
  const flipped = secret.startsWith("a") ? `b${secret.slice(1)}` : `a${secret.slice(1)}`;
  const wrong = [
    undefined,
    "not-a-token",
    `vcpmcp_${id}_${flipped}`,
    // A token id that does not exist, and this one's secret under it.
    `vcpmcp_${"a".repeat(10)}_${secret}`,
    manage.token.slice(0, -1),
    // The website's shared secret and an admin passcode are not MCP tokens.
    STORE.token,
    master.passcode,
    "' OR 1=1 --",
  ];
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  for (const [n, token] of wrong.entries()) {
    const refused = await send(db, { token, body, ip: `198.51.100.${n}` });
    assert.deepEqual([refused[0], refused[1]], [401, { error: "unauthorized" }], String(token).slice(0, 12));
    // The answer also says where an app that signs in through a browser can start.
    assert.equal(refused.response.headers.get("WWW-Authenticate"), 'Bearer realm="vibe-code-philly", resource_metadata="https://worker.test.invalid/.well-known/oauth-protected-resource/mcp", scope="read manage"');
  }
  assert.equal((await send(db, { token: `Bearer ${manage.token}`, body }))[0], 401);
  assert.equal((await send(db, { token: manage.token, body }))[0], 200);
  // And an MCP token opens nothing else on the Worker.
  for (const path of ["/admin/events", "/admin/crm/people", "/sync/health", `/door/events/${EVENT}`, "/health"]) {
    assert.equal((await callAdmin(db, path, { token: manage.token, login: master.id }))[0], 401, path);
  }
});

test("a revoked token stops working at once", async () => {
  const { db, manage, read } = await setup();
  assert.equal((await tool(db, manage.token, "get_stats")).isError, false);
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?").run(new Date(NOW).toISOString(), manage.id);
  assert.deepEqual((await modern(db, manage.token, "tools/list")).slice(0, 2), [401, { error: "unauthorized" }]);
  assert.equal((await modern(db, manage.token, "tools/call", { name: "add_person_tag", arguments: { person_id: personId(db, "sam@company.com"), tag: "late" } }))[0], 401);
  assert.equal(rows(db, "SELECT count(*) AS n FROM person_tags")[0].n, 0);
  // Other tokens carry on.
  assert.equal((await modern(db, read.token, "tools/list"))[0], 200);
});

test("guessing tokens is cut off, per network and per token, and recovers later", async () => {
  const { db, manage, read } = await setup();
  const body = { jsonrpc: "2.0", id: 1, method: "ping" };
  for (let n = 0; n < 10; n++) assert.equal((await send(db, { token: `vcpmcp_${"abcdefghjk".slice(0, 9)}${"abcdefghijkmnpqrstuvwxyz"[n]}_${"a".repeat(32)}`, body, ip: "198.51.100.1" }))[0], 401);
  // That network is now held back, even with a good token. Others are not.
  const held = await send(db, { token: manage.token, body, ip: "198.51.100.1" });
  assert.deepEqual([held[0], held[1], held.response.headers.get("Retry-After")], [429, { error: "too many attempts" }, "600"]);
  assert.equal((await send(db, { token: manage.token, body, ip: "198.51.100.2" }))[0], 200);

  // Ten wrong secrets for one token, each from a different network.
  const [, id] = read.token.split("_");
  for (let n = 0; n < 10; n++) assert.equal((await send(db, { token: `vcpmcp_${id}_${"a".repeat(31)}${"abcdefghijkmnpqrstuvwxyz"[n]}`, body, ip: `203.0.113.${100 + n}` }))[0], 401);
  assert.equal((await send(db, { token: read.token, body, ip: "192.0.2.50" }))[0], 429);
  // No address and no token is kept in the counters.
  const counters = JSON.stringify(rows(db, "SELECT * FROM rate_limits"));
  assert.equal(/198\.51|203\.0|192\.0/.test(counters) || counters.includes("aaaaaaaaaaaa"), false);

  clock.now = () => NOW + 11 * 60_000;
  assert.equal((await send(db, { token: read.token, body, ip: "192.0.2.50" }))[0], 200);
  assert.equal((await send(db, { token: manage.token, body, ip: "198.51.100.1" }))[0], 200);
});

test("the earlier protocol: initialize agrees a version, then ping, tools/list and tools/call", async () => {
  const { db, manage } = await setup();
  const initialize = (protocolVersion) => send(db, { token: manage.token, body: { jsonrpc: "2.0", id: "init-1", method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } } } });

  const [status, body] = await initialize("2025-06-18");
  assert.equal(status, 200);
  assert.deepEqual({ ...body, result: { ...body.result, instructions: typeof body.result.instructions } }, { jsonrpc: "2.0", id: "init-1", result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "vibe-code-philly", title: "Vibe Code Philly", version: "2.0.0" }, instructions: "string" } });
  assert.equal((await initialize("2025-11-25"))[1].result.protocolVersion, "2025-11-25");
  assert.equal((await initialize("2025-03-26"))[1].result.protocolVersion, "2025-03-26");
  // A version it does not speak is answered with the newest of this generation.
  for (const asked of ["2024-11-05", "1900-01-01", MODERN, undefined, 7]) assert.equal((await initialize(asked))[1].result.protocolVersion, "2025-11-25", String(asked));
  // No session is handed out: every request stands alone.
  assert.equal((await initialize("2025-11-25")).response.headers.get("Mcp-Session-Id"), null);

  // Notifications and stray replies are accepted with no body.
  for (const message of [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { jsonrpc: "2.0", id: 1, result: {} }]) {
    const accepted = await send(db, { token: manage.token, body: message });
    assert.deepEqual([accepted[0], accepted[1]], [202, null]);
  }
  assert.deepEqual((await legacy(db, manage.token, "ping"))[1], { jsonrpc: "2.0", id: nextId, result: {} });

  const [, listed] = await legacy(db, manage.token, "tools/list");
  assert.equal(listed.result.tools.length, ALL_TOOLS.length);
  assert.equal("resultType" in listed.result, false);
  const [, called] = await legacy(db, manage.token, "tools/call", { name: "get_stats", arguments: {} }, null);
  assert.deepEqual([called.result.isError, called.result.structuredContent.people, JSON.parse(called.result.content[0].text).people], [false, 7, 7]);

  // What it does not offer is a JSON-RPC error, not a transport failure.
  for (const method of ["resources/list", "prompts/list", "logging/setLevel", "server/discover", "nope"]) {
    const [code, reply] = await legacy(db, manage.token, method);
    assert.deepEqual([code, reply.error.code, reply.id], [200, -32601, nextId], method);
  }
  assert.deepEqual((await legacy(db, manage.token, "tools/call", { name: "drop_everything", arguments: {} }))[1].error, { code: -32602, message: "Unknown tool: drop_everything" });
  assert.equal((await legacy(db, manage.token, "tools/call", { name: "get_stats", arguments: "none" }))[1].error.code, -32602);
  const [refused, why] = await legacy(db, manage.token, "tools/list", undefined, "1999-01-01");
  assert.deepEqual([refused, why.error], [400, { code: -32022, message: "Unsupported protocol version", data: { supported: [MODERN, "2025-11-25", "2025-06-18", "2025-03-26"], requested: "1999-01-01" } }]);
});

test("the current protocol: no handshake, every request carries its version, and discover describes the server", async () => {
  const { db, manage } = await setup();
  const [status, discovered] = await modern(db, manage.token, "server/discover");
  assert.equal(status, 200);
  assert.deepEqual(
    { ...discovered.result, instructions: typeof discovered.result.instructions },
    { resultType: "complete", supportedVersions: [MODERN, "2025-11-25", "2025-06-18", "2025-03-26"], capabilities: { tools: {} }, instructions: "string", ttlMs: 3_600_000, cacheScope: "public", _meta: { "io.modelcontextprotocol/serverInfo": { name: "vibe-code-philly", title: "Vibe Code Philly", version: "2.0.0" } } },
  );

  const [, listed] = await modern(db, manage.token, "tools/list");
  assert.deepEqual([listed.result.resultType, listed.result.tools.length, listed.result.ttlMs, listed.result.cacheScope], ["complete", ALL_TOOLS.length, 300_000, "private"]);
  const [, called] = await modern(db, manage.token, "tools/call", { name: "get_stats", arguments: {} });
  assert.deepEqual([called.result.resultType, called.result.isError, called.result.structuredContent.people], ["complete", false, 7]);
  // A tool name that is not plain ASCII is carried in base64, and still has to match.
  const encoded = `=?base64?${Buffer.from("get_stats").toString("base64")}?=`;
  assert.equal((await modern(db, manage.token, "tools/call", { name: "get_stats", arguments: {} }, { "Mcp-Name": encoded }))[0], 200);

  const request = (over, headers) => send(db, { token: manage.token, body: { jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: META }, ...over }, headers: { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list", ...headers } });
  const error = async (over, headers) => {
    const [code, reply] = await request(over, headers);
    return [code, reply.error.code, reply.id];
  };
  // Headers that are missing or disagree with the body.
  assert.deepEqual(await error({}, { "MCP-Protocol-Version": undefined }), [400, -32020, 7]);
  assert.deepEqual(await error({}, { "MCP-Protocol-Version": "2025-11-25" }), [400, -32020, 7]);
  assert.deepEqual(await error({}, { "Mcp-Method": undefined }), [400, -32020, 7]);
  assert.deepEqual(await error({}, { "Mcp-Method": "tools/call" }), [400, -32020, 7]);
  assert.deepEqual((await modern(db, manage.token, "tools/call", { name: "get_stats", arguments: {} }, { "Mcp-Name": "search_people" })).slice(0, 1), [400]);
  assert.equal((await modern(db, manage.token, "tools/call", { name: "get_stats", arguments: {} }, { "Mcp-Name": undefined }))[1].error.code, -32020);
  // The required fields of `_meta`.
  assert.deepEqual(await error({ params: {} }), [400, -32602, 7]);
  assert.deepEqual(await error({ params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } } }), [400, -32602, 7]);
  // A version it does not speak: the reply lists the ones it does, so the client can retry.
  const future = { ...META, "io.modelcontextprotocol/protocolVersion": "2027-01-01" };
  const [code, reply] = await request({ params: { _meta: future } }, { "MCP-Protocol-Version": "2027-01-01" });
  assert.deepEqual([code, reply.error], [400, { code: -32022, message: "Unsupported protocol version", data: { supported: [MODERN, "2025-11-25", "2025-06-18", "2025-03-26"], requested: "2027-01-01" } }]);
  // A method it does not have, including the handshake's leftovers.
  for (const method of ["ping", "resources/list", "subscriptions/listen", "nope"]) {
    const [notFound, missing] = await modern(db, manage.token, method);
    assert.deepEqual([notFound, missing.error.code], [404, -32601], method);
  }
  assert.deepEqual((await modern(db, manage.token, "tools/call", { name: "nope", arguments: {} }))[1].error, { code: -32602, message: "Unknown tool: nope" });
  // A notification is accepted, with no body.
  assert.deepEqual((await send(db, { token: manage.token, body: { jsonrpc: "2.0", method: "notifications/cancelled", params: { _meta: META } }, headers: { "MCP-Protocol-Version": MODERN } })).slice(0, 2), [202, null]);
});

test("what is not one JSON-RPC message in a POST is refused plainly", async () => {
  const { db, manage } = await setup();
  const post = async (body, headers) => {
    const [status, reply] = await send(db, { token: manage.token, body, headers });
    return [status, reply.error.code];
  };
  assert.deepEqual(await post("{not json"), [400, -32700]);
  // Batches left the protocol in 2025-06-18.
  assert.deepEqual(await post([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]), [400, -32600]);
  assert.deepEqual(await post({ id: 1, method: "ping" }), [400, -32600]);
  assert.deepEqual(await post({ jsonrpc: "2.0", id: 1 }), [400, -32600]);
  assert.deepEqual(await post({ jsonrpc: "2.0", id: null, method: "ping" }), [400, -32600]);
  assert.deepEqual(await post({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" }), [400, -32600]);
  assert.deepEqual(await post("7"), [400, -32600]);
  assert.deepEqual(await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(310_000) } })), [413, -32600]);

  // No stream to open with GET and no session to end with DELETE.
  for (const method of ["GET", "DELETE", "PUT"]) {
    const refused = await send(db, { token: manage.token, method });
    assert.deepEqual([refused[0], refused.response.headers.get("Allow")], [405, "POST"], method);
  }
  // A web page is refused by its Origin unless that origin has been allowed by name.
  const body = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await send(db, { token: manage.token, body, headers: { Origin: "https://evil.example" } }))[0], 403);
  assert.equal((await send(db, { token: manage.token, method: "OPTIONS", headers: { Origin: "https://evil.example" } }))[0], 403);
  const allowed = await send(db, { token: manage.token, body, headers: { Origin: "https://tools.example" }, env: { MCP_ALLOWED_ORIGINS: "https://other.example, https://tools.example" } });
  assert.deepEqual([allowed[0], allowed.response.headers.get("Access-Control-Allow-Origin")], [200, "https://tools.example"]);
  // Replies are never to be cached.
  assert.equal(allowed.response.headers.get("Cache-Control"), "no-store");
});

test("tools are described well enough for a model to use: names, descriptions and schemas", async () => {
  const { db, manage, read } = await setup();
  const tools = (await modern(db, manage.token, "tools/list"))[1].result.tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    ALL_TOOLS,
  );
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z0-9_]{2,63}$/, t.name);
    assert.ok(t.title && t.description.length >= 60, t.name);
    assert.deepEqual([t.inputSchema.type, t.inputSchema.additionalProperties, Array.isArray(t.inputSchema.required)], ["object", false, true], t.name);
    for (const required of t.inputSchema.required) assert.ok(required in t.inputSchema.properties, `${t.name}.${required}`);
    for (const [name, property] of Object.entries(t.inputSchema.properties)) assert.ok(property.type && (property.description || property.enum), `${t.name}.${name}`);
    assert.deepEqual(Object.keys(t.annotations).sort(), ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint", "title"], t.name);
  }
  // A read token is shown only the tools it can use, all marked read-only.
  const readable = (await modern(db, read.token, "tools/list"))[1].result.tools;
  assert.deepEqual(readable.map((t) => t.name), READ_TOOLS);
  assert.equal(readable.every((t) => t.annotations.readOnlyHint === true), true);
  // The rest change something, but for two that only read and are kept to manage tokens
  // because they show what every teammate has done or connected.
  assert.deepEqual(tools.filter((t) => !READ_TOOLS.includes(t.name) && t.annotations.readOnlyHint).map((t) => t.name), ["list_activity", "list_connected_apps"]);
  assert.deepEqual(tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name), DESTRUCTIVE_TOOLS);
  // A tool that reaches Resend, Eventbrite or Partiful says so, and no other does.
  assert.deepEqual(tools.filter((t) => t.annotations.openWorldHint).map((t) => t.name), ALL_TOOLS.filter((name) => name === "run_sync" || /email|broadcast|^partiful_|^eventbrite_/.test(name)));
  // Anything that sends an email, makes a page public or cannot be undone asks for confirm: true.
  for (const name of ["send_test_email", "send_broadcast", "send_email", "delete_email_list", "delete_broadcast", "partiful_create_event", "partiful_publish_event", "eventbrite_publish_event", "eventbrite_unpublish_event", "eventbrite_cancel_event", "eventbrite_delete_event", "unsubscribe_person", "merge_people", "delete_person"]) {
    const found = tools.find((t) => t.name === name);
    assert.deepEqual([found.inputSchema.required.includes("confirm"), found.inputSchema.properties.confirm.const], [true, true], name);
  }
  // The same list either way it is asked for.
  assert.deepEqual((await legacy(db, manage.token, "tools/list"))[1].result.tools, tools);
});

test("a read token can look and cannot change: every manage tool refuses it and nothing moves", async () => {
  const { db, guests, read } = await setup();
  const [sam, casey] = [personId(db, "sam@company.com"), personId(db, "casey@example.com")];
  const snapshot = () => JSON.stringify(["people", "person_profiles", "person_notes", "person_tags", "audit_log", "events", "email_contacts", "check_ins", "sync_runs"].map((table) => rows(db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
  const before = snapshot();
  const attempts = {
    check_in_guest: { event_id: EVENT, guest_id: guests.sam.id },
    undo_check_in: { event_id: EVENT, check_in_id: crypto.randomUUID() },
    add_walk_in: { event_id: EVENT, name: "Dana Fox" },
    create_event: { title: "Sneaky", starts_at: "2027-01-15T18:30" },
    set_event_check_in: { event_id: EVENT, mode: "closed" },
    update_person_name: { person_id: sam, name: "Changed" },
    add_person_note: { person_id: sam, note: "A note" },
    add_person_tag: { person_id: sam, tag: "vip" },
    remove_person_tag: { person_id: sam, tag: "vip" },
    unsubscribe_person: { person_id: sam, confirm: true },
    merge_people: { person_id: sam, other_person_id: casey, confirm: true },
    delete_person: { person_id: sam, confirm: true },
    run_sync: { source: "people" },
  };
  // Every other manage tool is refused the same way, before its arguments are looked at.
  for (const name of ALL_TOOLS) if (!READ_TOOLS.includes(name) && !(name in attempts)) attempts[name] = {};
  assert.equal(Object.keys(attempts).length, ALL_TOOLS.length - READ_TOOLS.length);
  for (const [name, args] of Object.entries(attempts)) {
    const refused = await tool(db, read.token, name, args);
    assert.deepEqual(refused, { error: "This token can read but not make changes. Ask for a manage token to use this tool.", isError: true }, name);
    // The earlier protocol gets the same answer.
    assert.equal((await legacy(db, read.token, "tools/call", { name, arguments: args }))[1].result.isError, true, name);
  }
  assert.equal(snapshot(), before);
  for (const name of ["search_people", "list_events", "list_submissions", "sync_health", "get_stats"]) assert.equal((await tool(db, read.token, name)).isError, false, name);
});

test("read tools: people, a person's history, events with guests, submissions, sync health and totals", async () => {
  const { db, guests, read, door } = await setup();
  clock.now = () => NOW + 60_000;
  await addSubmission(db, valid.partner, new Date(NOW + 60_000).toISOString());
  await callAdmin(db, `/admin/events/${EVENT}/check-ins`, { method: "POST", login: door.id, body: { checkInId: crypto.randomUUID(), registrationId: guests.jordan.id } });
  clock.now = () => NOW + 120_000;
  await buildPeople(db);
  const sam = personId(db, "sam@company.com");

  const found = await tool(db, read.token, "search_people", { query: "sam", limit: 5 });
  assert.deepEqual({ ...found.people[0], first_seen_at: null, last_seen_at: null }, { person_id: sam, name: "Sam Lee", email: "sam@company.com", email_status: "subscribed", events_attended: 0, events_rsvped: 2, events_joined: 2, forms_submitted: ["partner"], tags: [], first_seen_at: null, last_seen_at: null });
  assert.deepEqual([found.matching, found.next_cursor, found.isError], [1, null, false]);
  const paged = await tool(db, read.token, "search_people", { limit: 3, sort: "name" });
  const more = await tool(db, read.token, "search_people", { limit: 3, sort: "name", cursor: paged.next_cursor });
  assert.deepEqual([paged.people.length, paged.matching, more.people.length, more.people[0].name], [3, 7, 3, "Robin  Vale"]);
  assert.deepEqual((await tool(db, read.token, "search_people", { attended: true })).people.map((p) => p.name), ["Jordan Smith"]);
  assert.deepEqual((await tool(db, read.token, "search_people", { event_id: PAST_EVENT, event_mode: "rsvped" })).people.map((p) => p.name), ["Sam Lee"]);
  assert.deepEqual((await tool(db, read.token, "search_people", { form: "partner", returning: true })).people.map((p) => p.name), ["Sam Lee"]);

  const jordan = await tool(db, read.token, "get_person", { email: "JORDAN@example.com" });
  assert.deepEqual([jordan.person.name, jordan.person.emails, jordan.person.events_attended, jordan.merged_from, jordan.timeline_truncated], ["Jordan Smith", [{ email: "jordan@example.com", email_status: "subscribed" }], 1, null, false]);
  assert.deepEqual(jordan.timeline.map((e) => e.type), ["check_in", "email_list", "rsvp", "rsvp"]);
  assert.deepEqual([jordan.timeline[0].event, jordan.timeline[0].checked_in_by], ["AI Holiday Soirée", "Door tablet 1"]);
  assert.deepEqual(jordan.timeline.find((e) => e.platform === "partiful").answers, [{ question: "What are you building?", answer: "A door app" }]);
  assert.equal((await tool(db, read.token, "get_person", { person_id: sam, timeline_limit: 1 })).timeline.length, 1);
  for (const args of [{}, { person_id: crypto.randomUUID() }, { email: "nobody@example.com" }, { person_id: "x" }]) assert.equal((await tool(db, read.token, "get_person", args)).isError, true);

  const events = await tool(db, read.token, "list_events");
  assert.deepEqual(events.events.map((e) => [e.event_id, e.upcoming, e.going, e.checked_in, e.check_in.open, e.check_in.url]), [
    [EVENT, true, 5, 1, true, `https://vibecodephl.com/checkin/${EVENT}`],
    [PAST_EVENT, false, 1, 0, false, `https://vibecodephl.com/checkin/${PAST_EVENT}`],
  ]);
  assert.deepEqual((await tool(db, read.token, "list_events", { when: "past", limit: 1 })).events.map((e) => e.event_id), [PAST_EVENT]);

  const event = await tool(db, read.token, "get_event", { event_id: EVENT, limit: 3 });
  assert.deepEqual([event.event.title, event.event.rsvps, event.guests.length, event.guests_matching, event.next_offset], ["AI Holiday Soirée", 6, 3, 7, 3]);
  assert.deepEqual(Object.keys(event.guests[0]).sort(), ["check_in_id", "checked_in_at", "email", "guest_id", "name", "party_size", "person_id", "platforms", "rsvp"]);
  const inside = await tool(db, read.token, "get_event", { event_id: EVENT, guests: "checked_in" });
  assert.deepEqual(inside.guests.map((g) => [g.name, g.rsvp, g.party_size, g.platforms, typeof g.check_in_id]), [["Jordan Smith", "going", 2, ["partiful", "eventbrite"], "string"]]);
  assert.equal((await tool(db, read.token, "get_event", { event_id: EVENT, guests: "not_checked_in" })).guests_matching, 6);
  assert.deepEqual((await tool(db, read.token, "get_event", { event_id: EVENT, query: "taylor.two" })).guests.map((g) => g.name), ["Taylor Reed"]);
  assert.equal("guests" in (await tool(db, read.token, "get_event", { event_id: EVENT, guests: "none" })), false);
  assert.equal((await tool(db, read.token, "get_event", { event_id: "no-such-event" })).isError, true);

  const forms = await tool(db, read.token, "list_submissions", { form: "partner" });
  assert.deepEqual(forms.submissions.map((s) => [s.form, s.label, s.name, s.email, s.person_id, s.answers.org]), [["partner", "Partner inquiry", "Sam Lee", "sam@company.com", sam, "Acme Co"]]);
  assert.deepEqual((await tool(db, read.token, "list_submissions", { form: "talent" })).submissions, []);

  const health = await tool(db, read.token, "sync_health");
  assert.deepEqual([health.healthy, health.sources.map((s) => s.source), health.sources[4].status, health.totals.people], [false, ["partiful", "eventbrite", "resend_pull", "resend_push", "people"], "ok", 7]);
  assert.equal(health.recent_runs.every((r) => r.source === "people"), true);

  const totals = await tool(db, read.token, "get_stats");
  assert.deepEqual({ ...totals, as_of: null }, { people: 7, people_attended: 1, people_returning: 1, events: 2, registrations: 9, check_ins: 1, submissions: 1, email_addresses: 6, email_list: { none: 1, subscribed: 6 }, submissions_by_form: { partner: 1 }, as_of: null, isError: false });
  // Worked out once and kept: a second ask costs one read.
  db.prepare("DELETE FROM check_ins").run();
  assert.equal((await tool(db, read.token, "get_stats")).check_ins, 1);
  clock.now = () => NOW + 33 * 60_000;
  assert.equal((await tool(db, read.token, "get_stats")).check_ins, 0);
});

test("manage tools change what they say, once, and every change is audited under the token's label", async () => {
  const { db, guests, manage } = await setup();
  const [sam, one, two] = [personId(db, "sam@company.com"), personId(db, "taylor.one@example.com"), personId(db, "taylor.two@example.com")];
  let tick = 0;
  clock.now = () => NOW + ++tick * 1000;

  // The door.
  const arrived = await tool(db, manage.token, "check_in_guest", { event_id: EVENT, email: "Sam@Company.com" });
  assert.deepEqual({ ...arrived, check_in_id: null }, { checked_in: true, already_checked_in: false, check_in_id: null, name: "Sam Lee", person_id: sam, event_id: EVENT, isError: false });
  assert.deepEqual((await tool(db, manage.token, "check_in_guest", { event_id: EVENT, person_id: sam })).already_checked_in, true);
  assert.equal((await tool(db, manage.token, "check_in_guest", { event_id: EVENT, guest_id: guests.robin.id })).name, "Robin  Vale");
  for (const args of [{ event_id: EVENT }, { event_id: EVENT, email: "sam@company.com", person_id: sam }, { event_id: EVENT, email: "nobody@example.com" }, { event_id: "no-such-event", email: "sam@company.com" }]) assert.equal((await tool(db, manage.token, "check_in_guest", args)).isError, true, JSON.stringify(args));
  const walkIn = await tool(db, manage.token, "add_walk_in", { event_id: EVENT, name: "Dana Fox", email: "dana@example.com", party_size: 2 });
  assert.deepEqual([walkIn.walk_in, walkIn.already_checked_in, walkIn.name], [true, false, "Dana Fox"]);
  // A walk-in whose email is on the list after all is checked in as that guest.
  assert.deepEqual((await tool(db, manage.token, "add_walk_in", { event_id: EVENT, name: "Morgan", email: "morgan@example.com" })).walk_in, false);
  for (const args of [{ event_id: EVENT }, { event_id: EVENT, name: "Dana", email: "nope" }, { event_id: EVENT, name: "Dana", party_size: 0 }, { event_id: EVENT, name: "Dana", party_size: "2" }]) assert.equal((await tool(db, manage.token, "add_walk_in", args)).isError, true);
  assert.deepEqual(rows(db, "SELECT name, method, party_size FROM check_ins ORDER BY checked_in_at"), [{ name: "Sam Lee", method: "staff", party_size: 1 }, { name: "Robin  Vale", method: "staff", party_size: 1 }, { name: "Dana Fox", method: "staff", party_size: 2 }, { name: "Morgan Hall", method: "staff", party_size: 1 }]);
  assert.deepEqual(await tool(db, manage.token, "undo_check_in", { event_id: EVENT, check_in_id: arrived.check_in_id }), { removed: true, event_id: EVENT, isError: false });
  assert.equal((await tool(db, manage.token, "undo_check_in", { event_id: EVENT, check_in_id: arrived.check_in_id })).removed, false);
  assert.equal((await tool(db, manage.token, "undo_check_in", { event_id: EVENT, check_in_id: "x" })).isError, true);
  // Staff screens are told: the event's counter moved with each arrival and the undo.
  assert.equal(rows(db, `SELECT version FROM event_activity WHERE event_id = '${EVENT}'`)[0].version, 5);

  // Events.
  const made = await tool(db, manage.token, "create_event", { title: "Pizza Night", starts_at: "2027-01-15T18:30", venue: "Indy Hall" });
  assert.deepEqual([made.created, made.event.event_id, made.event.starts_at, made.event.check_in.url, made.sign_url], [true, "pizza-night-2027-01-15", "2027-01-15T23:30:00.000Z", "https://vibecodephl.com/checkin/pizza-night-2027-01-15", "https://vibecodephl.com/admin/events/pizza-night-2027-01-15/sign"]);
  assert.equal((await tool(db, manage.token, "create_event", { title: "No time" })).isError, true);
  assert.deepEqual((await tool(db, manage.token, "set_event_check_in", { event_id: "pizza-night-2027-01-15", mode: "open" })).event.check_in.mode, "open");
  assert.equal((await tool(db, manage.token, "set_event_check_in", { event_id: EVENT, mode: "ajar" })).isError, true);

  // People.
  assert.deepEqual(await tool(db, manage.token, "update_person_name", { person_id: sam, name: "Samira Lee" }), { person_id: sam, name: "Samira Lee", isError: false });
  assert.equal((await tool(db, manage.token, "add_person_note", { person_id: sam, note: "Offered a venue." })).person_id, sam);
  assert.deepEqual([(await tool(db, manage.token, "add_person_tag", { person_id: sam, tag: "Host" })).added, (await tool(db, manage.token, "add_person_tag", { person_id: sam, tag: "host" })).added], [true, false]);
  await tool(db, manage.token, "add_person_tag", { person_id: sam, tag: "sponsor" });
  assert.deepEqual([(await tool(db, manage.token, "remove_person_tag", { person_id: sam, tag: "sponsor" })).removed, (await tool(db, manage.token, "search_people", { tag: "host" })).people.map((p) => [p.name, p.tags])], [true, [["Samira Lee", ["host"]]]]);
  const record = await tool(db, manage.token, "get_person", { person_id: sam });
  assert.deepEqual(record.timeline.filter((e) => e.type === "note").map((e) => [e.note, e.by]), [["Offered a venue.", "Sam's Codex"]]);
  assert.equal(record.timeline.some((e) => e.type === "change" && e.action === "check_in.undo" && e.by === "Sam's Codex" && e.via === "mcp"), true);

  // The two that cannot be undone need to be asked for in so many words.
  for (const confirm of [undefined, false, "true", 1]) {
    assert.equal((await tool(db, manage.token, "unsubscribe_person", { person_id: sam, confirm })).isError, true);
    assert.equal((await tool(db, manage.token, "merge_people", { person_id: one, other_person_id: two, confirm })).isError, true);
  }
  assert.deepEqual([rows(db, "SELECT count(*) AS n FROM email_contacts WHERE unsubscribed = 1")[0].n, rows(db, "SELECT count(*) AS n FROM people WHERE merged_into IS NOT NULL")[0].n], [0, 0]);
  assert.deepEqual(await tool(db, manage.token, "unsubscribe_person", { person_id: sam, confirm: true }), { person_id: sam, addresses_unsubscribed: 1, already_unsubscribed: false, isError: false });
  assert.deepEqual(rows(db, "SELECT unsubscribed, updated_at > created_at AS moved FROM email_contacts WHERE email_normalized = 'sam@company.com'"), [{ unsubscribed: 1, moved: 1 }]);
  const merged = await tool(db, manage.token, "merge_people", { person_id: one, other_person_id: two, confirm: true });
  assert.deepEqual([[one, two].includes(merged.person_id), [one, two].includes(merged.merged_person_id), merged.person_id === merged.merged_person_id], [true, true, false]);
  assert.equal((await tool(db, manage.token, "get_person", { person_id: merged.merged_person_id })).merged_from, merged.merged_person_id);

  // After the merge one person is on tonight's list twice, under two emails. Checking
  // them in by person is one check-in, however often it is asked.
  const twice = await tool(db, manage.token, "check_in_guest", { event_id: EVENT, person_id: merged.person_id });
  assert.deepEqual([twice.isError, twice.already_checked_in, twice.name], [false, false, "Taylor Reed"]);
  assert.deepEqual((await tool(db, manage.token, "check_in_guest", { event_id: EVENT, person_id: merged.merged_person_id })).already_checked_in, true);
  assert.equal(rows(db, `SELECT count(*) AS n FROM check_ins WHERE person_id = '${merged.person_id}'`)[0].n, 1);

  const ran = await tool(db, manage.token, "run_sync", { source: "people" });
  assert.deepEqual([ran.source, ran.ok, ran.error], ["people", true, null]);
  assert.equal((await tool(db, manage.token, "run_sync", { source: "everything" })).isError, true);

  // One line each, in order, all under the token's label, and none for what failed
  // or changed nothing.
  assert.deepEqual(audits(db).map((a) => a.action), [
    "check_in.create", "check_in.create", "check_in.create", "check_in.create", "check_in.undo",
    "event.create", "event.check_in",
    "person.rename", "person.note", "person.tag_add", "person.tag_add", "person.tag_remove",
    "person.unsubscribe", "person.merge", "check_in.create", "sync.run",
  ]);
  assert.deepEqual([...new Set(audits(db).map((a) => `${a.actor_kind}|${a.actor_id}|${a.actor_label}|${a.via}`))], [`token|${manage.id}|Sam's Codex|mcp`]);
  // The token itself is never written down.
  assert.equal(JSON.stringify(rows(db, "SELECT * FROM audit_log")).includes(manage.token.split("_")[2]), false);

  // Deleting a person needs a plain yes. Then they are gone, and it is on the trail.
  const casey = personId(db, "casey@example.com");
  assert.equal((await tool(db, manage.token, "delete_person", { person_id: casey })).isError, true);
  assert.equal((await tool(db, manage.token, "get_person", { person_id: casey })).isError, false);
  const deleted = await tool(db, manage.token, "delete_person", { person_id: casey, confirm: true });
  assert.deepEqual([deleted.isError, deleted.deleted_person_id, deleted.email_addresses_deleted, deleted.rsvps_deleted], [false, casey, 1, 1]);
  assert.equal((await tool(db, manage.token, "get_person", { person_id: casey })).isError, true);
  assert.equal((await tool(db, manage.token, "delete_person", { person_id: casey, confirm: true })).isError, true);
  assert.deepEqual([audits(db).at(-1).action, audits(db).at(-1).actor_label, rows(db, "SELECT email_normalized FROM email_removals")], ["person.delete", "Sam's Codex", [{ email_normalized: "casey@example.com" }]]);
});

test("no answer is larger than the limit: long lists lose rows from the end and say so", async () => {
  const { db, read } = await setup();
  const long = "x".repeat(180);
  for (let n = 0; n < 400; n++) addGuest(db, { name: `Guest ${n} ${long}`, email: `guest${n}.${long.slice(0, 60)}@example.com`, answers: JSON.stringify(Array.from({ length: 8 }, (_, q) => ({ question: `Question ${q} ${long}`, answer: long.repeat(3) }))) });
  await buildPeople(db);

  const guests = await tool(db, read.token, "get_event", { event_id: EVENT, limit: 100 });
  assert.deepEqual([guests.truncated, guests.guests.length < 100, guests.guests.length > 10, guests.guests_matching], [true, true, true, 407]);
  // Carrying on from a page that was cut short skips nobody and repeats nobody.
  assert.equal(guests.next_offset, guests.guests.length);
  const next = await tool(db, read.token, "get_event", { event_id: EVENT, limit: 100, offset: guests.next_offset });
  const whole = await tool(db, read.token, "get_event", { event_id: EVENT, limit: 10, offset: guests.guests.length - 1 });
  assert.deepEqual([whole.guests[0].name, whole.guests[1].name], [guests.guests.at(-1).name, next.guests[0].name]);

  const seen = [];
  let cursor;
  let cut = 0;
  for (let page = 0; page < 40; page++) {
    const people = await tool(db, read.token, "search_people", { limit: 50, query: "guest", sort: "newest", ...(cursor ? { cursor } : {}) });
    if (people.truncated) cut++;
    assert.ok(people.people.length <= 50);
    seen.push(...people.people.map((p) => p.person_id));
    cursor = people.next_cursor;
    if (!cursor) break;
  }
  assert.deepEqual([seen.length, new Set(seen).size, cut > 0], [400, 400, true]);
  // One person with a very long history.
  const heavy = personId(db, `guest0.${long.slice(0, 60)}@example.com`);
  for (let n = 0; n < 60; n++) db.prepare("INSERT INTO person_notes (id, person_id, body, actor_kind, actor_id, actor_label, created_at) VALUES (?, ?, ?, 'login', 'abcd2345', 'Aki', ?)").run(crypto.randomUUID(), heavy, "y".repeat(3900), new Date(NOW + n).toISOString());
  const person = await tool(db, read.token, "get_person", { person_id: heavy, timeline_limit: 100 });
  assert.deepEqual([person.truncated, person.timeline.length < 61, person.person.person_id], [true, true, heavy]);

  // The rule itself: rows come off the named lists until it fits, and it never grows.
  const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ i, pad: "z".repeat(500) }));
  assert.deepEqual(fit({ a: 1, list: rowsOf(3) }, "list"), { a: 1, list: rowsOf(3) });
  const short = fit({ a: 1, next: 200, list: rowsOf(200) }, "list", (kept) => ({ next: kept }));
  assert.deepEqual([short.truncated, short.list.length < 200, short.list[0].i, short.next, JSON.stringify(short).length <= MAX_RESULT], [true, true, 0, short.list.length, true]);
  assert.deepEqual(fit({ blob: "q".repeat(MAX_RESULT) }), { truncated: true, error: "This result was too large to return. Ask for less at a time." });
  assert.deepEqual(fit({ list: [{ pad: "q".repeat(MAX_RESULT) }] }, "list"), { truncated: true, error: "This result was too large to return. Ask for less at a time." });
});

test("a token that calls too fast is asked to slow down, and nobody else is", async () => {
  const { db, manage, read } = await setup();
  for (let n = 0; n < 120; n++) await modern(db, read.token, "tools/call", { name: "list_events", arguments: { limit: 1 } });
  assert.deepEqual(await tool(db, read.token, "list_events"), { error: "Too many calls in the last minute. Wait a minute, then carry on.", isError: true });
  assert.equal((await tool(db, manage.token, "list_events")).isError, false);
  clock.now = () => NOW + 61_000;
  assert.equal((await tool(db, read.token, "list_events")).isError, false);
});
