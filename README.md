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

`npm test` runs the tests with Node's built-in runner (Node 24 or later). They run the real Worker code against an in-memory SQLite database and never touch the network. When a form's fields change, update `schema.ts` to match and redeploy the Worker; a test fails if they drift.
