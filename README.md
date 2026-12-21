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

Guests are not asked for a birthday. The table and the Worker endpoint for one exist (migration 0004, `worker/door.ts`) but nothing on the site calls them.

A person with both a Partiful and an Eventbrite RSVP is one guest, and anyone is checked in once per event however many times or devices they try. Guests who said maybe, declined or cancelled can still check in; staff see how they RSVPed. A reply never describes anyone but the person checking in, and a lookup that finds nobody says only that.

**The admin portal** is at `/admin`. Staff sign in at `/admin/login` with a passcode. There are three kinds of login:

- `master`: every event, plus private guest details (email, answers, website forms and history across events)
- `events`: every event, door view only
- `event`: one event, door view only

The door view (`/admin/events/<event-id>`) shows who is expected and who is in, with search, filters, one-tap check-in and undo, and walk-ins. It checks for changes every few seconds, so several devices stay in step. The same page has the guest check-in link, its QR code and a printable sign (`/admin/events/<event-id>/sign`).

Wrong passcodes and failed lookups are counted per visitor. vibecodephl.com reaches Vercel through Cloudflare, so the visitor's address is read from Cloudflare's `CF-Connecting-IP` header, and only when the request really came from Cloudflare (`src/lib/door/caller.ts`).

A session lasts 12 hours and is kept in a signed cookie. The Worker also looks the login up on every request, so a revoked login stops working at once.

The site needs one more environment variable, on Vercel and in `.env.local`:

- `ADMIN_SESSION_SECRET`: at least 32 random characters, used to sign the admin session cookie. Make one with `openssl rand -base64 48`. Without it nobody can sign in. Changing it signs everyone out.

The Worker needs no new secrets. It can take one optional variable, `ADMIN_LOGIN_DELAY_MS` (default 400), the pause after a wrong passcode.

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

The event must exist in the `events` table and its guests in `registrations` (see `scripts/import-partiful.mjs` and `scripts/import-eventbrite.mjs`). RSVPs imported while the door is open show up on staff screens at the next check-in, or within five minutes.

To try it locally, run the Worker as described above, add `ADMIN_SESSION_SECRET` to `.env.local`, and create a login with `--local` in place of `--remote`.

`npm test` runs the tests with Node's built-in runner (Node 24 or later). They run the real Worker code against an in-memory SQLite database and never touch the network. When a form's fields change, update `schema.ts` to match and redeploy the Worker; a test fails if they drift.
