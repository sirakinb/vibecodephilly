# Vibe Code Philly

Philadelphia's AI builder community website.

Run `npm ci` and `npm run dev` for local development. Run `npm run build` and `npm start` to preview the Next.js production build.

- Edit the upcoming event, RSVP, map and archive entries in `src/data/site.ts`. Update the matching invitation and calendar file under `public/`.
- Albums use photos and clips in `public/events/` and smaller covers in `public/images/`. The home page shows photo and video albums. The full archive includes flyers.
- The Talent, Partner, speaker and Showcase forms submit through `src/app/actions.ts` to the existing CRM. Save draft stores answers in the current browser only. A successful submission clears the draft.
