# The Vibe Code Philly MCP server

An MCP server lets an AI tool look things up and make changes for you. This one gives a teammate's AI tool (Claude, ChatGPT, Claude Code, Codex, T3 Code) the same data the master portal at `/admin` has: people and their history, events and guests, door check-in, website form submissions, the email list and the health of the sync.

It also does what a teammate would otherwise sign in to Resend, Partiful and Eventbrite for: building email lists, writing and sending emails, and making, changing and publishing event pages. See [What it can do](#what-it-can-do).

It lives in the same Cloudflare Worker as everything else that touches the database:

```
https://vibecodephl.com/mcp
```

The older address, `https://vibecodephilly-submissions.vibecodephilly.workers.dev/mcp`, still works, but use the one above. A web sign-in belongs to the address it was made at, so a team should stick to one.

Every teammate has their own token. A token is either `read` (look things up) or `manage` (look things up and make changes). Every change made with a token is written to the audit trail under the token's label, and shows in the portal under Activity and on the person's timeline.

A token of either kind can see everything a master login can see, including emails and people's answers. Give one only to someone you would give a master login.

A `manage` token can also email the whole list and make an event page public. Each of those asks for a confirmation first, but the token is what allows it, so give a `manage` token only to someone you would trust to send an email in the community's name.

There are two ways to connect, and both start from your own token:

- **Web sign-in.** For apps that connect through a browser: Claude on the web, desktop and phone, ChatGPT, and anything else that follows MCP's sign-in. You paste the server's address into the app, it opens a Vibe Code Philly page, you sign in there with your token once and choose what the app may do. The app never sees your token. See [Connecting with web sign-in](#connecting-with-web-sign-in).
- **A pasted token.** For tools on your own computer that take a header: Claude Code, Codex, T3 Code. See [Connecting with a pasted token](#connecting-with-a-pasted-token). This works exactly as it always has.

## Getting a token

Someone with access to the Cloudflare account makes it. The script prints the token once and never stores it. Only a salted hash goes into the database, so a lost token cannot be recovered: make a new one.

```
node scripts/create-agent-token.mjs "Sam's Codex" manage > /tmp/token.sql
wrangler d1 execute vibecodephilly --remote --file /tmp/token.sql
rm /tmp/token.sql
```

Use `read` in place of `manage` for a token that cannot change anything. The label is what appears in the audit trail, so name the person and the tool.

To switch a token off (its id is the part of the token between the underscores, and is printed with it). It stops working on its next request, and so does every app that was connected with it through web sign-in:

```
wrangler d1 execute vibecodephilly --remote --command "UPDATE agent_tokens SET revoked_at = datetime('now') WHERE id = '<id>'"
```

To see who has one and when it was last used:

```
wrangler d1 execute vibecodephilly --remote --command "SELECT id, label, access, created_at, last_used_at, revoked_at FROM agent_tokens ORDER BY created_at"
```

## Connecting with web sign-in

Paste this address into the app, wherever it asks for a remote MCP server:

```
https://vibecodephl.com/mcp
```

The app opens a Vibe Code Philly page in your browser. What happens there:

1. **Sign in.** The page names the app that is asking and the site it will send you back to. Paste your agent token (it starts with `vcpmcp_`) and choose Continue. Only do this if you started it yourself from that app.
2. **Allow or decline.** The page says who you are signed in as and what the app will be able to do. With a `manage` token you can let it look things up and make changes, or look things up only. With a `read` token it can only look things up.
3. You go back to the app, connected.

What the connection is:

- It carries your token's label, so anything the app changes shows in the audit trail under your name, exactly as if you had used the token yourself. Connecting and disconnecting are recorded there too.
- It never has more access than your token, and it follows your token: switch the token off and every app connected with it stops on its next request.
- The app holds its own short-lived keys, not your token. It renews them by itself. A connection that is not used for thirty days runs out, and you sign in again.

![The sign-in page and the two versions of the page that asks whether to allow an app](images/mcp-sign-in.png)

### Claude on the web, desktop and phone

Not tried here from a real Claude account: nobody building this could sign in to one. The server does accept Claude's published details and the address Claude sends people back to (checked live), and the steps are from Anthropic's help pages as they stood on 21 December 2026. Tell whoever maintains this what happens.

On your own plan (Free allows one custom connector; Pro and Max allow more):

1. Go to [claude.ai/customize/connectors](https://claude.ai/customize/connectors). The desktop and phone apps use the same list, so adding it once on the web is enough.
2. Choose **+ Add**, then **Add custom connector**.
3. Paste the address above, with `/mcp` on the end, and choose **Continue**.
4. Check the name (call it Vibe Code Philly).
5. Under **Sign-in method** choose **OAuth**, and leave it on **Claude's OAuth client (CIMD)**.
6. Choose **Add**, then **Connect**. The Vibe Code Philly page opens: sign in with your token and choose **Allow**.

On a Team or Enterprise plan an Owner adds it for everyone first: **Organization settings**, then **Connectors**, then **Add**, hover **Custom**, choose **Web**, and carry on from step 3. Each teammate then opens their own connectors page, finds it (marked Custom) and chooses **Connect**, so everyone signs in with their own token.

If it does not connect:

- Try **Automatic registration (DCR)** in step 5 in place of the CIMD choice. The server offers both.
- If the error mentions the origin not being allowed, see `MCP_ALLOWED_ORIGINS` under [Limits and safeguards](#limits-and-safeguards).
- Claude reaches the server from Anthropic's computers, not yours, so nothing on your own network is involved.

### ChatGPT

Not tried here from a real ChatGPT account either. The server does accept ChatGPT's published details and the address it sends people back to (checked live), and the steps are from OpenAI's help pages as they stood on 21 December 2026.

**Check your plan first.** OpenAI's help page says custom MCP servers are for ChatGPT Business, Enterprise and Edu workspaces, on the web only, and that on Business only admins and owners can add one. It does not say a personal Free, Plus or Pro plan can. If the option below is not there, that is why, and it is not something this server can change.

1. Go to [chatgpt.com/plugins](https://chatgpt.com/plugins).
2. Choose the plus button, then **Add custom MCP server**.
3. Give it a name (Vibe Code Philly) and a short description.
4. Under **Connection**, paste the address above, with `/mcp` on the end.
5. For authentication choose **OAuth**. ChatGPT finds the rest by itself.
6. Tick **I understand and want to continue**, then choose **Create as a plugin**. The Vibe Code Philly page opens: sign in with your token and choose **Allow**.
7. Look over the tools it found and install the plugin. In a chat, bring it in with `@`.

To offer it to the whole workspace, an admin publishes it from the Admin Console under **Plugins**. Each person still signs in with their own token.

### Claude Code, Codex and T3 Code, without pasting a token into a config file

These tools can use web sign-in as well. Add the server with no header and ask the tool to sign in:

```
claude mcp add --transport http vibe-code-philly https://vibecodephl.com/mcp --scope user
```

then `/mcp` inside Claude Code and choose to authenticate. For Codex:

```
codex mcp add vibe-code-philly --url https://vibecodephl.com/mcp
codex mcp login vibe-code-philly
```

In T3 Code, add the server under Settings, then Tools, with no header. A notice with a Sign in button appears the first time a session uses it.

These three were not tried with web sign-in here either. The pasted token below is the way that is known to work.

### Any other app

Anything that follows MCP's authorization (the 2026-07-28 specification, or the two before it) can connect with the address alone. An app is only ever sent back to an `https` address or to an address on your own computer, so an app that wants to return to its own kind of link (`cursor://...`) cannot use web sign-in here. Use a pasted token for those.

## Seeing and disconnecting connected apps

A teammate with a `manage` token can ask their AI tool, in plain words, to "list connected apps" and to "disconnect" one. Those are two tools:

| Tool | What it does |
| --- | --- |
| `list_connected_apps` | Every app connected through web sign-in: the app, the site it sends people back to, whose token it was allowed with, what it may do, when it was last used. Pass `include_ended: true` to see the ones that are over, and why. |
| `disconnect_app` | Ends one connection at once. The app stops on its next request and cannot renew. The teammate's token and their other apps are untouched. |

An app's name is whatever the app called itself. The site it sends people back to is the part the server checked.

Without an AI tool, the same from the command line:

```
wrangler d1 execute vibecodephilly --remote --command "SELECT g.id, g.client_name, g.redirect_uri, a.label, g.access, g.created_at, g.last_used_at FROM oauth_grants g JOIN agent_tokens a ON a.id = g.agent_token_id WHERE g.code_used_at IS NOT NULL AND g.revoked_at IS NULL AND a.revoked_at IS NULL AND g.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY g.created_at DESC"
wrangler d1 execute vibecodephilly --remote --command "UPDATE oauth_grants SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoked_reason = 'staff' WHERE id = '<id>' AND revoked_at IS NULL"
```

To end every app a teammate has connected in one go, switch off their token (above).

## Connecting with a pasted token

The server takes the token in a header: `Authorization: Bearer <token>`. In the examples below, put your token in place of `<token>`. Treat it like a password: do not paste it into a chat, a commit or a shared file.

### Claude Code

```
claude mcp add --transport http vibe-code-philly https://vibecodephl.com/mcp --header "Authorization: Bearer <token>" --scope user
```

`--scope user` makes it available in every project on your machine. Leave it off to add it to the current project only. Check it with `claude mcp list`, which should show the server as connected, or with `/mcp` inside Claude Code.

### Codex

Codex reads the token from an environment variable, so it never sits in a config file. Add this to your shell profile (`~/.zshrc`), then open a new terminal:

```
export VCP_MCP_TOKEN="<token>"
```

Then:

```
codex mcp add vibe-code-philly --url https://vibecodephl.com/mcp --bearer-token-env-var VCP_MCP_TOKEN
```

That writes the same thing you could add by hand to `~/.codex/config.toml`:

```toml
[mcp_servers.vibe-code-philly]
url = "https://vibecodephl.com/mcp"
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
      "url": "https://vibecodephl.com/mcp",
      "headers": { "Authorization": "Bearer ${VCP_MCP_TOKEN}" }
    }
  }
}
```

Sessions pick the server up the next time they start. If you already added it to Claude Code or Codex, Settings, then Tools lists it under "Found in your agents", and Add copies it across. It asks for the token again, because keys are not copied.

### Trying it without an AI tool

```
curl -s https://vibecodephl.com/mcp \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_stats","arguments":{}}}'
```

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
| `list_submissions` | Recent website form submissions with their answers, newest first, for all forms or one. `interest` narrows partner inquiries to one pick under "Interested in", such as "Hiring or sourcing talent" or "Submitting a project or business challenge". A hiring inquiry carries the role, and a challenge inquiry carries the challenge. |
| `sync_health` | Each sync source's state and last error, and the most recent runs. |
| `get_stats` | Totals: people, attended, returning, events, RSVPs, check-ins, forms by kind, email list by status. Worked out at most every half hour. |
| `list_tags` | Every tag in use, with how many people have it. |

### Manage (a `manage` token only)

| Tool | What it does |
| --- | --- |
| `check_in_guest` | Check in someone on an event's guest list, by guest, person or email. Safe to repeat. |
| `undo_check_in` | Remove a check-in made by mistake. |
| `add_walk_in` | Check in someone who came without an RSVP. |
| `create_event` | Make an event that is not on Partiful or Eventbrite. |
| `update_event` | Change the title, start or venue of an event made here. An event from Partiful or Eventbrite is changed there. |
| `set_event_check_in` | Open or close guest check-in for an event by hand, or hand it back to the schedule. |
| `add_person` | Add someone by hand, with a name and an email. They join the email list. An email that already belongs to someone returns that person unchanged. |
| `update_person_name` | Correct the name a person is shown by. |
| `add_person_note` | Add a note to a person. |
| `add_person_tag`, `remove_person_tag` | Add or remove a tag. |
| `unsubscribe_person` | Take a person off the email list. It reaches Resend within about five minutes and cannot be undone. Needs `confirm: true`. |
| `merge_people` | Make two records of the same human one. Cannot be undone. Needs `confirm: true`. |
| `delete_person` | Delete a person and everything held about them. Their addresses are deleted in Resend within about five minutes, and their RSVPs are not read back in from Partiful or Eventbrite. Cannot be undone. Needs `confirm: true`. |
| `run_sync` | Run one sync source now. |
| `list_activity` | The audit trail, newest first: every change and every email sent, with who did it. |
| `list_connected_apps`, `disconnect_app` | See the apps connected through web sign-in, and end one. See [Seeing and disconnecting connected apps](#seeing-and-disconnecting-connected-apps). |

A `read` token is shown only the read tools, and is refused, with a message saying why, if it calls one of the others. The same goes for an app that was connected to look things up only.

### Email (Resend)

What a teammate would otherwise sign in to Resend for. Resend calls a list a "segment". "General" holds everyone on the email list, and the other lists are groups of the same people, made for one purpose.

| Tool | Access | What it does |
| --- | --- | --- |
| `get_email_setup` | read | The sender address, the reply address, the sending domains, the id of General, and how to write a broadcast's HTML. |
| `list_email_lists`, `get_email_list` | read | The lists, and one list's members with how many are still subscribed. |
| `create_email_list` | manage | A new, empty list. |
| `add_to_email_list` | manage | Put people on a list: an event's guests (those who RSVPed, are going, are on the waitlist, came, or did not come), everyone with a tag, or named people or addresses. Twenty at a time: it hands back a cursor until it is done. |
| `remove_from_email_list` | manage | Take people off one list. They stay on the email list. |
| `delete_email_list` | manage | Delete a list. Nobody on it is touched. Needs `confirm: true`. General cannot be deleted. |
| `list_broadcasts`, `get_broadcast` | read | Broadcasts (an email to a whole list) and one broadcast's subject, content and how many people it would reach. |
| `create_broadcast`, `update_broadcast` | manage | Write a broadcast as a draft, or change one. Nothing is sent. |
| `send_test_email` | manage | Send a draft to up to three addresses to look at. Needs `confirm: true`. |
| `send_broadcast` | manage | Send a draft to its list, now or at a set time. Needs `confirm: true` and `expected_recipients`, the number of people it reaches. |
| `delete_broadcast` | manage | Delete a draft, or stop a scheduled broadcast. Needs `confirm: true`. |
| `send_email` | manage | One email to up to ten named people, now or at a set time. Needs `confirm: true`. |
| `list_sent_emails`, `get_sent_email` | read | Every email sent, one row per recipient, and what became of each: delivered, opened, bounced. |
| `cancel_scheduled_email` | manage | Stop a single email that was scheduled. |

Three rules hold for all of them:

- **Nothing is sent by accident.** Every tool that sends needs `confirm: true`. A broadcast also needs the number of subscribed people on its list right now, and is refused if the number given is not that. The AI is told to show the teammate the subject, the list and that number, and to send only on a clear yes.
- **An unsubscribe always wins.** A broadcast leaves unsubscribed people out, nobody who unsubscribed is put on a list, and a single email to an address that unsubscribed is refused.
- **The database decides who is on the email list.** These tools group people who are already on it. A new address comes in through `add_person`, a form or an RSVP, and leaves through `unsubscribe_person` or `delete_person`.

Emails go out from `hello@vibecodephl.com` unless another address at `vibecodephl.com` is given. Every list made, person added to a list and email sent is written to the audit trail, with numbers and subjects but no addresses.

Not here: Resend's templates, topics, webhooks and API keys, and open and click counts for a broadcast. Those stay in Resend.

### Partiful

Partiful has no public API. These tools use the same unofficial connection as the sync, so any of them can stop working without notice.

| Tool | Access | What it does |
| --- | --- | --- |
| `partiful_list_events`, `partiful_get_event` | read | The events this account hosts as Partiful has them now, drafts included, and one event's description, settings, guest counts and RSVP questions. |
| `partiful_create_event` | manage | Make an event: title, start, end, location, description, public or private. Partiful puts its page live the moment it is made, with nobody invited, and there is no draft step, so it needs `confirm: true`. `copy_from` reuses an earlier event's image, theme, description, settings and RSVP questions. |
| `partiful_update_event` | manage | Change a draft or a live event. Only the fields given are changed. |
| `partiful_publish_event` | manage | Make a draft saved on partiful.com live. Needs `confirm: true`. An event made with `partiful_create_event` is live already. |

Not in these tools: messaging or texting guests, changing someone's RSVP, uploading a cover image (use `copy_from`, then replace it on Partiful or with `partiful-pp-cli events update <id> --image <file> --apply`) and managing co-hosts.

### Eventbrite

Eventbrite's official API, as the organization.

| Tool | Access | What it does |
| --- | --- | --- |
| `eventbrite_list_events`, `eventbrite_get_event` | read | Events as Eventbrite has them now, drafts included, and one event with its venue and tickets. |
| `eventbrite_list_venues` | read | The organization's saved venues. |
| `eventbrite_create_event` | manage | Make a draft, with a venue and a free ticket in the same call if wanted. |
| `eventbrite_update_event` | manage | Change an event's details. |
| `eventbrite_set_ticket` | manage | Add a ticket type, or change one: free or priced, quantity, sale dates. |
| `eventbrite_set_description` | manage | Set the long description. |
| `eventbrite_copy_event` | manage | Copy an event as a new draft, for a recurring series. |
| `eventbrite_publish_event` | manage | Make a draft live. Needs `confirm: true`. |
| `eventbrite_unpublish_event`, `eventbrite_cancel_event`, `eventbrite_delete_event` | manage | Take an event down, cancel it or delete it. Each needs `confirm: true`, and Eventbrite refuses each while the event has orders. |
| `eventbrite_list_discounts`, `eventbrite_create_discount` | read, manage | Discount codes for an event. |

Eventbrite's API cannot email attendees, read a waitlist, add an attendee by hand, check anyone in or give refunds, so none of those is a tool. They are done on eventbrite.com.

Guests are not in the Partiful or Eventbrite tools. The sync copies them into the database, and `get_event` lists them. An event made or changed on either platform reaches `list_events` at the next sync, within the hour, or at once with `run_sync`. Drafts are left out until they are published.

## Limits and safeguards

- A token makes at most 120 tool calls a minute, counting every app connected with it. Past that it is asked to wait.
- Ten wrong tokens from one network, or ten wrong guesses at one token, and that network or token waits ten minutes. Tries on the sign-in page and tries sent straight to `/mcp` are counted together. A request with no token at all is not a guess and is not counted: it is how an app finds the sign-in.
- A token works only at `/mcp`. The website's own secret does not work there, and neither a token nor an app's keys open anything else.
- A web page cannot call the server from a browser unless its origin is named in the Worker variable `MCP_ALLOWED_ORIGINS` (comma separated). It is empty by default, which is right for Claude Code, Codex and T3 Code, and should be right for Claude and ChatGPT, which call from their own servers. If one of them is ever refused with "Origin not allowed", add its origin there (`wrangler deploy` after changing `wrangler.jsonc`, or set it in the dashboard).
- Nothing about a person, and no token, code or key, is written to the Worker's logs.

Web sign-in adds:

- An app is sent back only to an address it registered, matched character for character. Only the port of an address on your own computer may differ, because such apps pick a new one each time.
- Nobody is sent to an app's address except by choosing Allow or Decline. A request that is wrong in any way is answered with a page, so a link to this server cannot be used to bounce people somewhere else.
- Every app must use PKCE (S256). No app is given a secret, so nothing depends on an app keeping one.
- The code an app is handed works once, within two minutes. Its access key lasts an hour. Its renewal key lasts thirty days, works once, and is replaced each time. A renewal key offered twice ends the whole connection, since a copy may have been taken.
- An app's keys are for this server's `/mcp` only, and are refused anywhere else.
- Only hashes of codes and keys are stored. A copy of the database opens nothing.
- The sign-in pages cannot be put in a frame, run no script, and load nothing except the site's own fonts and wordmark. Their forms answer only to the browser they were shown in.
- Apps can introduce themselves without asking anyone, so that is bounded: ten registrations an hour from one network, a hundred a day in all, at most 300 apps that nobody has signed in with, and such an app is forgotten after a week. An app that publishes its details at a web address (Claude and ChatGPT do) needs no registration and is not affected by those limits; reading such addresses is limited to 30 every ten minutes from one network.

## For whoever maintains it

The server is `worker/mcp.ts`, written by hand with no dependencies. It answers each request with one JSON object and keeps nothing between requests. It speaks both generations of the protocol on the one address:

- **2026-07-28**, the current one: no handshake. Every request carries its version and the client's details in `_meta` and in the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers, and `server/discover` describes the server.
- **2025-11-25, 2025-06-18 and 2025-03-26**: the `initialize` handshake, `notifications/initialized` and `ping`.

`GET` and `DELETE` are answered with 405: there is no stream to open and no session to end.

The tools call the same functions the portal does (`worker/crm.ts`), so a rule holds whichever way a request arrived. Tests are in `tests/mcp.test.mjs`.

### How web sign-in is built

It is an OAuth 2.1 authorization server in the same Worker, written by hand with no dependencies: `worker/oauth.ts` (the endpoints), `worker/oauth-page.ts` (the pages) and `worker/agent-auth.ts` (checking an agent token, shared with `/mcp`). Its tables are in `migrations/0010_oauth.sql`. Tests are in `tests/oauth.test.mjs`.

| Address | What it is |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` (and without `/mcp`) | Where to sign in for `/mcp` (RFC 9728). A 401 from `/mcp` points here in its `WWW-Authenticate` header. |
| `GET /.well-known/oauth-authorization-server` | How to sign in (RFC 8414). |
| `POST /oauth/register` | An app introduces itself (dynamic client registration, RFC 7591). |
| `GET /oauth/authorize` | The sign-in page. |
| `POST /oauth/authorize` | The teammate signs in, then allows or declines. |
| `POST /oauth/token` | A code, or a renewal key, swapped for keys. |
| `POST /oauth/revoke` | The app signs out (RFC 7009). |

| Table | What it holds |
| --- | --- |
| `oauth_clients` | Apps that registered themselves, and copies of the details of apps named by a web address. |
| `oauth_requests` | A sign-in waiting for Allow or Decline. Made only after a good token, used once, gone in ten minutes. |
| `oauth_grants` | One row each time a teammate allows an app: which token, which app, what access, when it ends. |
| `oauth_tokens` | Hashes of the access and renewal keys handed to apps. |

The decisions, and what they rest on (all read on 21 December 2026):

- **Both ways for an app to introduce itself are offered.** The current MCP specification (2026-07-28) prefers client ID metadata documents (the app's id is a web address that serves its details) and keeps dynamic client registration as a deprecated fallback for at least a year. Claude picks the first when the server says `client_id_metadata_document_supported` and lists `none` among its token methods, and otherwise registers; ChatGPT and Codex prefer the first and fall back the same way. Older clients only register. So the server says yes to both. Sources: [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [MCP client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration), [Anthropic: authentication for connectors](https://claude.com/docs/connectors/building/authentication), [OpenAI: authentication](https://developers.openai.com/plugins/build/auth), [Codex: MCP](https://learn.chatgpt.com/docs/extend/mcp).
- **Every app is a public client, protected by PKCE.** The server offers only the token method `none`. An app's document may say it can also sign requests with a key (ChatGPT's does); that is accepted and not used. A document that asks for a shared secret is refused.
- **Where apps send people back to.** Claude on the web, desktop and phone: `https://claude.ai/api/mcp/auth_callback`. ChatGPT: `https://chatgpt.com/connector_platform_oauth_redirect`, used because this server puts `iss` on its answers (RFC 9207); without that ChatGPT uses a different address per connection. Claude Code and Codex: `http://localhost/callback` or `http://127.0.0.1/callback` on a port they pick, which is why only the port may differ for addresses on the teammate's computer (RFC 8252). None of these is written into the server: each app states its own, and the server holds it to them.
- **Lifetimes.** Code: 2 minutes. Access key: 1 hour. Renewal key: 30 days from its last renewal, replaced on every use (the specification requires that for public clients). Two renewals arriving within ten seconds of each other are treated as two copies of the app racing: the second is refused and the connection carries on. Later than that, a used renewal key ends the connection.
- **Audience.** Apps send `resource` (RFC 8707) and the server binds each connection to its own `/mcp` address, checked on every request.
- **Who signs in.** The teammate's existing agent token, typed once into the server's own page. No passwords and no new accounts, and one switch (the token's `revoked_at`) still ends everything that person can do.
- **Scopes.** `read` and `manage`, the same two levels tokens have, plus `offline_access`, which Claude and ChatGPT ask for when a server lists it and which tells them renewal keys are on offer. They are issued either way.
- **Hashing.** Codes and keys are 256 random bits, stored as SHA-256. No slow hash is used anywhere on these paths, which keeps every request inside the free plan's CPU allowance. Each step of the flow makes at most a dozen database queries.

What Anthropic and OpenAI say about adding a server, as read on the same day: [Anthropic: custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) ("updated this week"), [Claude Code: MCP](https://code.claude.com/docs/en/mcp), [OpenAI: connecting custom MCP servers in ChatGPT](https://help.openai.com/articles/12584461) (updated four days before), [T3 Code: tools](https://github.com/pingdotgg/t3code/blob/main/docs/user/tools.md).

What was checked on the live server, on 21 December 2026, with a temporary token and a made-up app that were removed afterwards:

- The whole flow with curl: the two discovery documents, registering, the sign-in page, a wrong token refused, the consent page, the trip back with a code, `state` and `iss`, the code swapped for keys, `tools/list` and a read tool with the access key, a renewal, the old renewal key refused, a code used twice ending its connection, `disconnect_app` stopping an app on its next request, and switching the token off stopping the app made with it at once. A pasted token carried on working throughout.
- The server read the details the real apps publish, and showed its sign-in page for each with the address that app sends people back to: Claude (`https://claude.ai/oauth/mcp-oauth-client-metadata`, back to `https://claude.ai/api/mcp/auth_callback`), Claude Code (`https://claude.ai/oauth/claude-code-client-metadata`, back to `http://localhost:<port>/callback`), ChatGPT (`https://chatgpt.com/oauth/client.json`, back to `https://chatgpt.com/connector_platform_oauth_redirect`) and Codex (`https://chatgpt.com/oauth/codex/client.json`, back to `http://127.0.0.1:<port>/callback`).

What was not checked, because it needs somebody signed in to those products: adding the server in Claude or ChatGPT and completing a sign-in from there, and the same from Claude Code, Codex and T3 Code. Those are the steps above, and the first person to try each one is the test.
