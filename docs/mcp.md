# The Vibe Code Philly MCP server

An MCP server lets an AI tool look things up and make changes for you. This one gives a teammate's AI tool (Claude Code, Codex, T3 Code) the same data the master portal at `/admin` has: people and their history, events and guests, door check-in, website form submissions, the email list and the health of the sync.

It lives in the same Cloudflare Worker as everything else that touches the database:

```
https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp
```

Every teammate has their own token. A token is either `read` (look things up) or `manage` (look things up and make changes). Every change made with a token is written to the audit trail under the token's label, and shows in the portal under Activity and on the person's timeline.

A token of either kind can see everything a master login can see, including emails and people's answers. Give one only to someone you would give a master login.

## Getting a token

Someone with access to the Cloudflare account makes it. The script prints the token once and never stores it. Only a salted hash goes into the database, so a lost token cannot be recovered: make a new one.

```
node scripts/create-agent-token.mjs "Sam's Codex" manage > /tmp/token.sql
wrangler d1 execute vibecodephilly --remote --file /tmp/token.sql
rm /tmp/token.sql
```

Use `read` in place of `manage` for a token that cannot change anything. The label is what appears in the audit trail, so name the person and the tool.

To switch a token off (its id is the part of the token between the underscores, and is printed with it). It stops working on its next request:

```
wrangler d1 execute vibecodephilly --remote --command "UPDATE agent_tokens SET revoked_at = datetime('now') WHERE id = '<id>'"
```

To see who has one and when it was last used:

```
wrangler d1 execute vibecodephilly --remote --command "SELECT id, label, access, created_at, last_used_at, revoked_at FROM agent_tokens ORDER BY created_at"
```

## Connecting

The server takes the token in a header: `Authorization: Bearer <token>`. In the examples below, put your token in place of `<token>`. Treat it like a password: do not paste it into a chat, a commit or a shared file.

### Claude Code

```
claude mcp add --transport http vibe-code-philly https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp --header "Authorization: Bearer <token>" --scope user
```

`--scope user` makes it available in every project on your machine. Leave it off to add it to the current project only. Check it with `claude mcp list`, which should show the server as connected, or with `/mcp` inside Claude Code.

### Codex

Codex reads the token from an environment variable, so it never sits in a config file. Add this to your shell profile (`~/.zshrc`), then open a new terminal:

```
export VCP_MCP_TOKEN="<token>"
```

Then:

```
codex mcp add vibe-code-philly --url https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp --bearer-token-env-var VCP_MCP_TOKEN
```

That writes the same thing you could add by hand to `~/.codex/config.toml`:

```toml
[mcp_servers.vibe-code-philly]
url = "https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp"
bearer_token_env_var = "VCP_MCP_TOKEN"
```

Check it with `codex mcp list`, or `/mcp` inside Codex.

### T3 Code

T3 Code keeps its own list of MCP servers and hands them to whichever agent a session uses (Claude, Codex and the others).

In the app: Settings, then Tools, then add a server. Give it the name `vibe-code-philly`, the address above, and a header named `Authorization` with the value `Bearer <token>`. Mark the value as Secret so it goes to T3 Code's secret store.

Or by hand, in `~/.t3/userdata/settings.json`, with the token in an environment variable (set `VCP_MCP_TOKEN` in your shell profile as for Codex):

```json
{
  "mcpServers": {
    "vibe-code-philly": {
      "url": "https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp",
      "headers": { "Authorization": "Bearer ${VCP_MCP_TOKEN}" }
    }
  }
}
```

Sessions pick the server up the next time they start. If you already added it to Claude Code or Codex, Settings, then Tools lists it under "Found in your agents", and Add copies it across. It asks for the token again, because keys are not copied.

### Trying it without an AI tool

```
curl -s https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_stats","arguments":{}}}'
```

## ChatGPT and Claude on the web

**There is no OAuth sign-in in this version.** The server knows one way to sign in: a token in a header.

- **ChatGPT** connects to a remote MCP server with OAuth or with no sign-in at all. It cannot send a token you paste. So ChatGPT cannot use this server as it stands.
- **Claude on the web and in the desktop and mobile apps** (custom connectors) was OAuth only for a long time. Its help pages now describe an "API key" sign-in method that sends a pasted key as `Authorization: Bearer`. That should work with a token from this server, but it has not been tried here, so treat it as unproven. Two things to know if you try it: the requests come from Anthropic's servers, not your computer, and on a Team or Enterprise plan a connector with a pasted key gives everyone who uses it that key's access, under one label in the audit trail.

Adding OAuth would mean building, on top of what is here:

1. A sign-in page where a teammate proves who they are (the portal's passcodes could do it) and agrees to what the tool may do.
2. An authorization server: the endpoints that hand out short-lived access tokens and refresh tokens, with PKCE, and somewhere to store and revoke them.
3. The two discovery documents clients look for: protected resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource`, and authorization server metadata (RFC 8414).
4. A way for a client to introduce itself: client ID metadata documents, or dynamic client registration, plus each product's own callback address.
5. Checking on every request that a token was issued for this server and has the scope the tool needs.

That is a project of its own. A hosted identity service that speaks OAuth for MCP is the shorter road if it is ever wanted.

## What it can do

Lists come a page at a time. Each answer says how to get the next page (`next_cursor` or `next_offset`). No answer is larger than about 24,000 characters: a page that would be longer is cut short, says `truncated`, and its cursor carries on from the last row it kept, so nobody is skipped.

A person is named by `person_id` and an event by `event_id` (a readable id such as `ai-holiday-soiree-2026-12-21`). Times are UTC. Events happen in Philadelphia.

### Read (both kinds of token)

| Tool | What it does |
| --- | --- |
| `search_people` | Find people by the start of a name or an email, and filter by email status, attended, returning guests, an event, a website form or a tag. Sort by name, last seen, newest or most events. |
| `get_person` | One person, by id or email: every address and where it stands on the email list, tags, and a timeline of each RSVP with their answers, each check-in, each website form, email-list changes and changes staff made. |
| `list_events` | Events with RSVP, going and checked-in counts and whether guest check-in is open. Upcoming first, then past. |
| `get_event` | One event: counts, its check-in link, and its guests a page at a time, all or only those checked in or not. |
| `list_submissions` | Recent website form submissions with their answers, newest first, for all forms or one. |
| `sync_health` | Each sync source's state and last error, and the most recent runs. |
| `get_stats` | Totals: people, attended, returning, events, RSVPs, check-ins, forms by kind, email list by status. Worked out at most every half hour. |

### Manage (a `manage` token only)

| Tool | What it does |
| --- | --- |
| `check_in_guest` | Check in someone on an event's guest list, by guest, person or email. Safe to repeat. |
| `undo_check_in` | Remove a check-in made by mistake. |
| `add_walk_in` | Check in someone who came without an RSVP. |
| `create_event` | Make an event that is not on Partiful or Eventbrite. |
| `set_event_check_in` | Open or close guest check-in for an event by hand, or hand it back to the schedule. |
| `update_person_name` | Correct the name a person is shown by. |
| `add_person_note` | Add a note to a person. |
| `add_person_tag`, `remove_person_tag` | Add or remove a tag. |
| `unsubscribe_person` | Take a person off the email list. It reaches Resend within about five minutes and cannot be undone. Needs `confirm: true`. |
| `merge_people` | Make two records of the same human one. Cannot be undone. Needs `confirm: true`. |
| `delete_person` | Delete a person and everything held about them. Their addresses are deleted in Resend within about five minutes, and their RSVPs are not read back in from Partiful or Eventbrite. Cannot be undone. Needs `confirm: true`. |
| `run_sync` | Run one sync source now. |

A `read` token is shown only the read tools, and is refused, with a message saying why, if it calls one of the others.

## Limits and safeguards

- A token makes at most 120 tool calls a minute. Past that it is asked to wait.
- Ten wrong tokens from one network, or ten wrong guesses at one token, and that network or token waits ten minutes.
- A token works only at `/mcp`. The website's own secret does not work there, and a token opens nothing else.
- A web page cannot call the server from a browser unless its origin is named in the Worker variable `MCP_ALLOWED_ORIGINS` (comma separated). It is empty by default, which is right for Claude Code, Codex and T3 Code: they are not browsers.
- Nothing about a person is written to the Worker's logs.

## For whoever maintains it

The server is `worker/mcp.ts`, written by hand with no dependencies. It answers each request with one JSON object and keeps nothing between requests. It speaks both generations of the protocol on the one address:

- **2026-07-28**, the current one: no handshake. Every request carries its version and the client's details in `_meta` and in the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers, and `server/discover` describes the server.
- **2025-11-25, 2025-06-18 and 2025-03-26**: the `initialize` handshake, `notifications/initialized` and `ping`.

`GET` and `DELETE` are answered with 405: there is no stream to open and no session to end.

The tools call the same functions the portal does (`worker/crm.ts`), so a rule holds whichever way a request arrived. Tests are in `tests/mcp.test.mjs`.
