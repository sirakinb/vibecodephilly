export type Photo = { src: string; w: number; h: number; video?: string };
export const links = {
  rsvp: "https://partiful.com/e/Ncw8vdkNMCBeguhhdcjb",
  instagram: "https://instagram.com/vibecodephilly",
  map: "https://www.google.com/maps/search/?api=1&query=iMunch+Cafe+1233+N+31st+St+Philadelphia+PA",
};
export const nextEvent = {
  title: "Brunch & Building",
  headline: "Brunch &",
  accent: "Building",
  subtitle: "Bring your laptop, your project, and your appetite.",
  day: "Saturday",
  date: "Jan 9",
  start: "2027-01-09T11:00:00-05:00",
  time: "11 AM – 2 PM",
  venue: "iMunch Cafe",
  address: "1233 N 31st St, Philadelphia",
  image: "/brunch-and-building-jan-2027.jpg",
  calendar: "/calendar/brunch-and-building-2027-01-09.ics",
};

// Events with a set date and time, for the calendar on the Events page. To add one, add
// a line here. Times are Philadelphia time and carry the offset: -05:00 from November
// to March, -04:00 for the rest of the year. Leave out venue or rsvp until they are known.
export type Scheduled = {
  id: string;
  title: string;
  start: string;
  end: string;
  venue?: string;
  address?: string;
  rsvp?: string;
};
export const scheduled: Scheduled[] = [
  {
    id: "ai-holiday-soiree-2026-12-21",
    title: "AI Holiday Soirée",
    start: "2026-12-21T17:30:00-05:00",
    end: "2026-12-21T20:30:00-05:00",
    venue: "The Ritz-Carlton Residences",
    address: "1414 S Penn Square, Philadelphia",
    rsvp: "https://partiful.com/e/a0MvJ1QbAsidvRt5SV4c",
  },
  {
    id: "brunch-and-building-2027-01-09",
    title: nextEvent.title,
    start: nextEvent.start,
    end: "2027-01-09T14:00:00-05:00",
    venue: nextEvent.venue,
    address: nextEvent.address,
    rsvp: links.rsvp,
  },
];

type EventInfo = { title: string; date: string; venue: string; post: string };
export type Gallery = EventInfo & { id: number; frames: number[]; clips?: boolean };
// An event with one photo and a few words, where a gallery has a whole set.
export type Recap = EventInfo & { id: string; photo: string; summary: string };
export type Album = Gallery | Recap;
const ig = "https://www.instagram.com/vibecodephilly/";
export const events: Album[] = [
  {
    id: "brunch",
    title: "Brunch & Building",
    date: "Dec 12, 2026",
    venue: "iMunch Cafe",
    photo: "/events/brunch-photo.webp",
    post: ig + "p/DgxxKIBO48K/",
    summary: "A late-morning build session in Brewerytown with time for brunch, feedback, and project showcases.",
  },
  {
    id: "govjam",
    title: "The Philadelphia GovJam 2026",
    date: "Dec 5–6, 2026",
    venue: "Community appearance",
    photo: "/events/govjam-photo.webp",
    post: ig + "reel/DgqAsYlBBwP/",
    summary:
      "Vibe Code Philly joined city staff, small business owners, and designers to prototype ways for local shops to reach new customers.",
  },
  {
    id: "breakfast",
    title: "Breakfast & Building",
    date: "Nov 14, 2026",
    venue: "iMunch Cafe",
    photo: "/events/breakfast-photo.webp",
    post: ig + "reel/DfxWKLdAjvb/",
    summary:
      "The first morning meetup brought laptops, bagels, and open projects to iMunch Cafe. Everyone had a chance to get feedback over coffee.",
  },
  {
    id: 6,
    title: "Vibe Marketing: Marketing in the Age of Agents",
    date: "Oct 17, 2026",
    venue: "iMunch Cafe",
    post: ig + "p/Ddze1lgMV0G/",
    frames: [2, 4, 5, 6, 1, 3],
    clips: true,
  },
  {
    id: 5,
    title: "Setting Up Your Agentic Foundation",
    date: "Jun 20, 2026",
    venue: "Time & Peace Café",
    post: ig + "p/DYnzm7xIHnC/",
    frames: [1, 4, 2, 5, 6, 3],
  },
  {
    id: 4,
    title: "Vibe Code & Sip: Intro to Vibe Coding",
    date: "Apr 22, 2026",
    venue: "Triple Bottom Brewing",
    post: "https://www.instagram.com/latinasintechphilly/p/DXNgDzOkWND/",
    frames: [6, 1, 3, 4, 5, 7, 8, 10, 2, 9, 11, 12],
  },
  {
    id: 3,
    title: "Vibe Code Philly Build Session",
    date: "Mar 28, 2026",
    venue: "Task Up",
    post: ig + "p/DWH9djGCWlv/",
    frames: [5, 2, 3, 9, 4, 8, 10, 1, 7, 11, 6, 12],
  },
  {
    id: 2,
    title: "Vibe Code Philly",
    date: "Nov 13, 2025",
    venue: "Philadelphia, PA",
    post: ig + "p/DP7bDQfAcPk/",
    frames: [12, 11, 3, 14, 4, 10, 7, 13, 9, 5, 6, 8],
  },
  {
    id: 1,
    title: "Vibe Code Philly",
    date: "Sep 13, 2025",
    venue: "Philadelphia, PA",
    post: ig + "p/DOuGwC_AYQP/",
    frames: [3, 2, 10, 17, 13, 11, 5, 19, 20, 14, 22, 18, 6, 12, 21, 16, 4, 9],
  },
];

// Talent "AI tools you use"; the showcase "Built with" list is the same plus Replit.
export const tools = [
  "Claude / Claude Code",
  "ChatGPT / Codex",
  "Cursor",
  "T3 Code",
  "Lovable",
  "n8n / Zapier / Make",
  "Grok Bot",
  "Muse",
  "Other",
];
export const stacks = tools.flatMap((t) => (t === "Lovable" ? [t, "Replit"] : [t]));
export const otherTool = "Custom ADE, agent, another tool, etc.";
