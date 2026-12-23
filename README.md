# Vibe Code Philly

Philadelphia's AI builder community website.

Run `npm ci` and `npm run dev` for local development. Run `npm run build` and `npm start` to preview the Next.js production build.

- Edit the upcoming event, RSVP, map and archive entries in `src/data/site.ts`. Update the matching invitation and calendar file under `public/`.
- Albums use photos and clips in `public/events/` and smaller covers in `public/images/`. The home page shows photo and video albums. The full archive includes flyers.
- The Talent, Partner, speaker and Showcase forms submit through `src/app/actions.ts` to the Cloudflare D1 database (see Submissions below). Save draft stores answers in the current browser only. A successful submission clears the draft.

## Submissions

Cloudflare D1 (`vibecodephilly`) is the system of record, and the only place a submission goes. A small Cloudflare Worker (`worker/index.ts`, deployed as `vibecodephilly-submissions`) holds the database binding and is the only thing that writes to it.

1. The form posts to the server action, which validates it (`src/lib/submissions/schema.ts`).
2. The action calls the Worker (`src/lib/submissions/store.ts`). The Worker checks the shared secret, validates again and writes one row.
3. The visitor sees success only after the Worker confirms the row. If it does not, they are told it was not saved, their answers stay in the form, and a copy goes to the server log so the lead can be recovered.

The CRM is not part of this path. Its sync code is parked, unused, in `src/lib/crm.ts`.

The site needs two environment variables. Without both, forms return an error instead of saving:

- `SUBMISSIONS_API_URL`: the Worker's address
- `SUBMISSIONS_API_TOKEN`: the same value as the Worker's `SUBMISSIONS_TOKEN` secret

Cloudflare commands, run from this folder:

```
wrangler d1 migrations apply vibecodephilly --remote   # after adding a file to migrations/
wrangler deploy                                        # after changing the Worker or schema.ts
wrangler secret put SUBMISSIONS_TOKEN                  # to rotate the secret, then update Vercel to match
```

To read what has come in:

```
wrangler d1 execute vibecodephilly --remote --command "SELECT kind, name, email, payload, submitted_at FROM submissions ORDER BY submitted_at DESC LIMIT 20"
```

To try forms locally without touching the real database, put `SUBMISSIONS_TOKEN=anything` in `.dev.vars`, run `wrangler d1 migrations apply vibecodephilly --local` and `wrangler dev`, then set `SUBMISSIONS_API_URL=http://localhost:8787` and the same token in `.env.local`.

## Door check-in and the admin portal

Both run on the same shape as the forms: browser, then the site's server code, then the Worker, then D1. The browser never calls the Worker and never sees its secret.

**Guest check-in** is at `/checkin/<event-id>`, reached from the QR code at the door (for example `/checkin/ai-holiday-soiree-2026-12-21`).

1. The guest types the email they RSVPed with. If it matches a registration for that event, their arrival is recorded and they see a pass with their first name and party size, and a welcome back if they are known to have come before.
2. If the email is not found, they can try their name as it appears on their RSVP. It must match one guest exactly (ignoring capitals and extra spaces).
3. If that is not found either, they check in with a name and email and are recorded as a walk-in.

Guests can check themselves in from the start of the event's day in Philadelphia until 12 hours after it starts (`src/lib/door/window.ts`). Outside that the page says check-in has not opened yet, or has closed, and the Worker refuses a check-in sent anyway. A master login can open or close it by hand for any event, from Events in the portal, and can hand it back to the schedule. Staff checking guests in from the door view are never held to it.

Guests are not asked for a birthday. The table and the Worker endpoint for one exist (migration 0004, `worker/door.ts`) but nothing on the site calls them.

A person with both a Partiful and an Eventbrite RSVP is one guest, and anyone is checked in once per event however many times or devices they try. Guests who said maybe, declined or cancelled can still check in; staff see how they RSVPed. A reply never describes anyone but the person checking in, and a lookup that finds nobody says only that.

**The admin portal** is at `/admin`. Staff sign in at `/admin/login` with a passcode. There are three kinds of login:

- `master`: everything. The portal is the CRM for this role (see The CRM, below)
- `events`: every event, door view only
- `event`: one event, door view only

The door view (`/admin/events/<event-id>`) shows who is expected and who is in, with search, filters, one-tap check-in and undo, and walk-ins. It checks for changes every few seconds, so several devices stay in step. The same page has the guest check-in link, its QR code and a printable sign (`/admin/events/<event-id>/sign`).

Wrong passcodes and failed lookups are counted per visitor. vibecodephl.com reaches Vercel through Cloudflare, so the visitor's address is read from Cloudflare's `CF-Connecting-IP` header, and only when the request really came from Cloudflare (`src/lib/door/caller.ts`).

A session lasts 12 hours and is kept in a signed cookie. The Worker also looks the login up on every request, so a revoked login stops working at once.

The site needs one more environment variable, on Vercel and in `.env.local`:

- `ADMIN_SESSION_SECRET`: at least 32 random characters, used to sign the admin session cookie. Make one with `openssl rand -base64 48`. Without it nobody can sign in. Changing it signs everyone out.

The Worker needs no new secrets. It can take two optional variables: `ADMIN_LOGIN_DELAY_MS` (default 400), the pause after a wrong passcode, and `MCP_ALLOWED_ORIGINS`, the web pages allowed to call the MCP server from a browser (none by default; see docs/mcp.md).

To create a login (the script only prints; it never touches a database):

```
node scripts/create-admin-login.mjs "Aki" master > /tmp/login.sql
node scripts/create-admin-login.mjs "Door tablet 1" event ai-holiday-soiree-2026-12-21 >> /tmp/login.sql
wrangler d1 execute vibecodephilly --remote --file /tmp/login.sql
rm /tmp/login.sql
```

Each run shows a passcode once in the terminal. Only a salted hash goes into the SQL, so a lost passcode cannot be recovered: make a new login instead. To switch a login off (its id is printed with the passcode, and is the middle part of the passcode):

```
wrangler d1 execute vibecodephilly --remote --command "UPDATE admin_logins SET revoked_at = datetime('now') WHERE id = '<id>'"
```

The event must exist in the `events` table and its guests in `registrations`. The scheduled sync (below) keeps both current: an RSVP made while the door is open is on the list within about ten minutes, and on staff screens at the next check-in after that, or within five minutes.

To try it locally, run the Worker as described above, add `ADMIN_SESSION_SECRET` to `.env.local`, and create a login with `--local` in place of `--remote`.

## The CRM

A master login gets the whole portal. The other two roles see none of it: the website refuses them before asking the Worker, the Worker refuses them from the login's row in the database (`worker/crm-http.ts`), and to them every page below is "not found".

- **People** (`/admin/people`): everyone, a page at a time. Search matches the start of a word in a name or of an email. Filter by email status, attended, returning guests (two or more events), an event, a website form or a tag. Sort by name, last seen, newest or most events. The search and filters are in the address, so a list can be bookmarked.
- **A person** (`/admin/people/<id>`): who they are, every email and where each stands on the email list, beside one timeline of everything known: each RSVP with their answers, each check-in and who made it, each website form, email-list changes, notes and every change staff made. From here a master login can correct the name, add notes, add and remove tags, unsubscribe them from email, and merge the record with another that is the same human.
- **Events** (`/admin`): every event with its RSVP, going and checked-in counts, its guest check-in switch, and the way to its door view, its sign and QR code, and its people. New event makes one by hand, for something that is not on Partiful or Eventbrite: it gets a readable id from its title and day, and the sync never changes it.
- **Forms** (`/admin/forms`): what people sent through the website's forms, newest first, a page at a time, for every form or for Talent, Partner, Speakers or Showcase alone. Each row has who sent it (linked to their record), which form, when, and the answers that say the most. Open shows every question in the form's order and wording (`src/lib/admin/forms.ts`). It reads the entries themselves and not the People list's index, so an entry is here the moment it is sent, before its sender appears under People.
- **Sync health** (`/admin/sync`): each source's state, recent runs, totals, and Run now. When a source is failing or has stopped, every page of the portal says so in a pink bar across the top.
- **Activity** (`/admin/activity`): every change made from the portal or over MCP, with who made it.

How the changes behave:

- **Correcting a name** wins over every name that arrives from a form, an RSVP or the email list from then on, and is sent to Resend for that person's addresses.
- **Unsubscribing** sets every address the person has to unsubscribed and moves `updated_at`, so the next `resend_push` sends it to Resend. Nothing can set it back: the pull only ever turns `unsubscribed` on and the push only ever sends `unsubscribed: true`. There is no undo in the portal.
- **Merging** follows the sync's own rule: the older record carries on, the newer stays only as a pointer (`people.merged_into`), and every identity, RSVP, arrival, form, email, note, tag and audit line moves across. Nothing is deleted, and the old address of the record goes to the one that carries on. There is no undo.
- **Deleting a person** removes everything held about them: RSVPs, check-ins, website forms, email addresses, notes, tags and corrected name, and any record merged into theirs. Their addresses are deleted in Resend at the next `resend_push`. The audit trail keeps a line saying who deleted a person and how much went with them, with no name or address in it. There is no undo. See "Deleting" below.
- **The audit trail** (`audit_log`) gets a line for every change to a person, an event or a check-in, written with the change: which login or MCP token, when, what. Staff check-ins and undos at the door are recorded too, for every role.

### How the People list stays fast

Working out one person's summary means reading every row linked to them, which is fine for one person and far too much for a list. So the summary is kept in `person_index`, one row per person, with `person_terms` for search, and a page of people is read through an index however many people there are (`worker/crm-index.ts`). It is brought up to date at once after any change made in the portal or over MCP, within five minutes after anything the sync brings in (the `people` run asks each table what moved, by an indexed timestamp), and everyone is gone over again once a week. If the list ever looks wrong, Run now on People in Sync health puts it right.

The count above a list stops at 1,000, and the totals on the stats tool are worked out at most every half hour, so neither means counting every row on every request.

## The MCP server

Teammates' AI tools can read and manage the same data through an MCP server at `/mcp` on the Worker, each with their own token. It also covers what they would otherwise sign in to Resend, Partiful and Eventbrite for: email lists, broadcasts and single emails (`worker/mcp-email.ts`), and making and publishing event pages (`worker/mcp-partiful.ts`, `worker/mcp-eventbrite.ts`). Anything that sends an email or makes a page public needs a confirmation. There are two ways in:

- **Web sign-in**, for Claude on the web and desktop, ChatGPT and other apps that connect through a browser. The teammate pastes the server's address into the app, signs in on a Vibe Code Philly page with their own token, and chooses what the app may do. The same Worker is the sign-in server (`worker/oauth.ts`, tables in `migrations/0010_oauth.sql`).
- **A pasted token**, for Claude Code, Codex and T3 Code.

Either way the audit trail names the person, and switching off their token ends everything they connected. [docs/mcp.md](docs/mcp.md) has what the server does, how to make and revoke a token, the steps for each app, how to see and disconnect connected apps, and how the sign-in is built.

## People, events and the email list: the scheduled sync

The same Worker runs on a schedule. Once a minute Cloudflare calls it (the cron in `wrangler.jsonc`), and it keeps the database in step with Partiful, Eventbrite and Resend. Nothing else needs to run for this, and nothing on the website depends on it being up.

### One person per human

`people` holds one row per human. `person_identities` holds what each is recognised by: an email, or a Partiful account id for a guest who gave no email. Every row in `submissions`, `registrations`, `check_ins` and `email_contacts` carries a `person_id`.

- A new row is linked the moment it arrives (a form, a check-in) or at the end of the sync run that brought it. Anything missed is linked by the `people` run within five minutes.
- When one row ties together identities that belong to two people (a Partiful guest known only by their account later gives an email that is already someone's), the two are merged. The older record carries on. The newer one stays only as a pointer (`people.merged_into`), and every row and identity moves across. Nothing is deleted.
- Everyone with an email is put on the email list (`email_contacts`) and from there goes to Resend.
- The `contacts` view is one row per person: best name, email, every email, first and last seen, events RSVPed, said going to and attended, forms sent, and email status (`subscribed`, `unsubscribed`, `removed` or `none`).

```
wrangler d1 execute vibecodephilly --remote --command "SELECT email_status, count(*) FROM contacts GROUP BY 1"
```

### What runs, and how often

Each tick runs one source, and each run does one small piece of work, which keeps it inside the free plan's limits per run (about 50 calls out, about 50 database queries, 10 ms of CPU). Work that does not fit carries on at the next tick.

| Source | What it does | How often |
| --- | --- | --- |
| `partiful` | Finds the events this account hosts or co-hosts, makes an `events` row for a new one, and reads one event's guests | Events hourly. Guests every 5 to 10 minutes from two days before an event until 12 hours after, every 30 minutes otherwise |
| `eventbrite` | The same, for the organization's Eventbrite events | The same |
| `resend_pull` | Reads the whole Resend audience and applies unsubscribes and people added there by hand. Notices contacts deleted there and queues them to be put back | Every 15 minutes |
| `resend_push` | Sends new people, changed names and unsubscribes to Resend, 20 a run, and deletes what was deleted here, 10 a run | Every 5 minutes when anything is waiting |
| `people` | Links any row that has no person yet, and brings the People list's index up to date with what moved. Once a day: tidies up and drops run history older than 30 days | Every 5 minutes |

Events: a new listing gets an event with a readable id (`brunch-and-building-2026-12-12`). A Partiful and an Eventbrite listing become the same event only when they fall on the same local day and every word of the shorter title is in the longer one. An event the sync made follows its listing if the host renames or moves it. An event made by hand is never changed.

Guests: a guest whose RSVP has not changed is not rewritten. Someone no longer on the platform's list is marked `removed`, never deleted. A past event's guests are read once after it is over and then left alone (`event_sync.final`), which is what lets the door say "welcome back".

Resend: an unsubscribe always wins. The pull only ever turns `unsubscribed` on, and the push only ever sends `unsubscribed: true`, so neither side can re-subscribe anyone. Only the "General" audience is ever written to. To have a change pushed, update the `email_contacts` row and move its `updated_at`: a row is waiting whenever `updated_at` is later than `resend_synced_at`.

### Deleting

The database is the record of who exists and who is on the email list. There is one way to delete, and it is here.

| What happens | What the system does |
| --- | --- |
| A person is deleted here (the portal's "Delete this person", the MCP tool `delete_person`, or SQL by hand) | Each of their addresses is deleted in Resend at the next `resend_push`, within about five minutes. Nothing brings them back: not a pull from Resend, and not a guest list read again from Partiful or Eventbrite |
| A contact is deleted in Resend | Nothing is deleted here. The address is still in the database, so the next pull notices and the next push puts the contact back, unsubscribed if it was |
| Someone unsubscribes in Resend | They are unsubscribed here at the next pull, within 15 minutes |
| Someone is unsubscribed here | They are unsubscribed in Resend at the next push, within five minutes |

How it holds (`migrations/0009_deletes.sql`):

- A trigger on `email_contacts` writes every deleted address to `email_removals`, whichever way the delete was made. The push works through that table and records when Resend was told (`resend_removed_at`). An address that is on the list is never deleted in Resend, whatever that table says.
- A trigger on `registrations` writes every deleted Partiful or Eventbrite RSVP to `registration_removals`, and a second one refuses to store that RSVP again. To let one back in, delete its row from `registration_removals`.
- An unsubscribe outlives a delete. If a deleted address ever returns (the person fills in a form, RSVPs to another event or checks in), it comes back as a new record, and unsubscribed if it was unsubscribed before.
- A removal is forgotten a week after Resend has been told, unless it holds an unsubscribe or something of that address is still in the database.

To stop emailing someone, unsubscribe them. Delete is for removing a person altogether.


### Secrets

Set with `wrangler secret put <NAME>`, never in a file here:

- `PARTIFUL_REFRESH_TOKEN`: the signed-in Partiful session. It is the `refresh_token` in `~/.config/partiful-pp-cli/session.json` after `partiful-pp-cli auth login`.
- `PARTIFUL_WEB_API_KEY`: the public key that names Partiful's Firebase project. It is `webAPIKey` in the CLI's `internal/partiful/client.go`. It grants nothing by itself.
- `EVENTBRITE_TOKEN`: a private token for the Vibe Code Philly organization.
- `RESEND_API_KEY`: a key for the Vibe Code Philly Resend account that can read and write contacts.

To set the Partiful token without it ever appearing on screen:

```
python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.config/partiful-pp-cli/session.json')))['refresh_token'],end='')" | wrangler secret put PARTIFUL_REFRESH_TOKEN
```

### Reading health

Stage by stage in the database:

```
wrangler d1 execute vibecodephilly --remote --command "SELECT source, last_success_at, last_failure_at, consecutive_failures, last_error, warning, next_due_at FROM sync_state"
wrangler d1 execute vibecodephilly --remote --command "SELECT source, started_at, ok, counts, error FROM sync_runs ORDER BY started_at DESC LIMIT 20"
wrangler d1 execute vibecodephilly --remote --command "SELECT source, title, starts_at, guest_count, guests_synced_at, final FROM event_sync ORDER BY starts_at DESC"
```

`sync_state` is the current picture, one row per source. `sync_runs` is the history: one row per run that did something or failed, with counts and a short error that never holds anyone's details. A run that found nothing to do leaves no row. `wrangler tail` shows failures as they happen.

Or through the Worker, with the same shared secret as every other call:

- `GET /sync/health`: every source (`ok`, `failing`, `stale` or `waiting`, with its last run), every event listing, and totals. `stale` on every source means the cron has stopped.
- `GET /sync/runs?source=partiful&limit=20`: recent runs.
- `POST /sync/run/<source>`: run one source now and get back what it did. Replies 409 if it is already running.

A source that fails waits longer before each retry (2, 4, 8, 16, then 30 minutes) and never holds up the others.

### When Partiful breaks

Partiful has no public API. The sync makes the same calls its website does, which can change or be blocked without notice. Everything else carries on when it fails. What to do depends on `last_error` for `partiful`:

- `sign-in was refused`: the session was signed out. Run `partiful-pp-cli auth login`, then set `PARTIFUL_REFRESH_TOKEN` again with the command above. The next run picks it up.
- A `warning` that Google issued a new sign-in token: the stored one may stop working soon. Do the same.
- Anything else that does not clear within an hour (an HTTP error, "not in the expected shape"): Partiful changed something. Check whether `partiful-pp-cli guests summary <partiful-event-id>` still works. If it does, load guests by hand until the Worker is fixed:

```
node scripts/import-partiful.mjs <partiful-event-id> <event-id> > /tmp/guests.sql
wrangler d1 execute vibecodephilly --remote --file /tmp/guests.sql
rm /tmp/guests.sql
```

Rows loaded this way get their person and go on to Resend at the next `people` run. `scripts/import-eventbrite.mjs`, `scripts/import-resend.mjs` and `scripts/push-resend.mjs` are the same kind of fallback for the other sources.

To roll the database back there is a full export from before each stage of this work in `~/vcp-backups/` (take a new one with `wrangler d1 export vibecodephilly --remote --output <file>` before applying a migration). To roll the Worker back: `wrangler deployments list`, then `wrangler rollback <version-id>`. The migrations only add to the database, so an older Worker runs against the newer schema.

`npm test` runs the tests with Node's built-in runner (Node 24 or later). They run the real Worker code against an in-memory SQLite database and never touch the network. That database also refuses what D1 refuses and plain SQLite allows (more than five SELECTs joined by UNION in one statement), so such a query fails in a test and not on the live system. When a form's fields change, update `schema.ts` to match and redeploy the Worker; a test fails if they drift.
