// Event registrations: mapping Partiful's guest data and loading it into the database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSql } from "../scripts/import-partiful.mjs";
import { buildSql as buildEmailSql } from "../scripts/import-resend.mjs";
import { toRegistrations as toEventbriteRegistrations } from "../src/lib/events/eventbrite.ts";
import { toRegistrations } from "../src/lib/events/partiful.ts";
import { openDb, rows } from "./helpers.mjs";

const NOW = "2026-12-20T22:00:00.000Z";
const guests = [
  { id: "g1", name: "  Dana O'Brien ", status: "GOING", count: 2, plusOnes: 0, rsvpDate: "2026-12-10T15:00:00.000Z", userId: "u1", rsvpMessage: "Can't wait" },
  { id: "g2", name: "Lee Park", status: "SENT", count: 1, userId: "u2" },
  { id: "g3", name: "", status: "SOMETHING_NEW", count: 0 },
];
const responses = [
  {
    guestId: "g1",
    email: "Dana@Example.com",
    answers: [
      { questionId: "q1", question: "What is your email address?", type: "text", answer: "Dana@Example.com" },
      { questionId: "q2", question: "What are you building?", type: "text", answer: "It's a 'quoted'; DROP TABLE registrations;-- thing" },
      { questionId: "q3", question: "Instagram?", type: "text", answer: "" },
    ],
  },
  { guestId: "g2", email: "not-an-email", answers: [] },
];

const withEvent = () => {
  const db = openDb();
  db.prepare("INSERT INTO events (id, title, partiful_event_id, created_at) VALUES ('soiree', 'AI Holiday Soirée', 'p1', ?)").run(NOW);
  return db;
};

test("Partiful guests and their answers become registrations", () => {
  const [dana, lee, unnamed] = toRegistrations(guests, responses);
  assert.deepEqual(dana, {
    source: "partiful",
    externalId: "g1",
    externalUserId: "u1",
    name: "Dana O'Brien",
    email: "Dana@Example.com",
    emailNormalized: "dana@example.com",
    status: "going",
    partySize: 2,
    answers: [
      { questionId: "q1", question: "What is your email address?", answer: "Dana@Example.com" },
      { questionId: "q2", question: "What are you building?", answer: "It's a 'quoted'; DROP TABLE registrations;-- thing" },
    ],
    note: "Can't wait",
    registeredAt: "2026-12-10T15:00:00.000Z",
  });
  // Invited but not answered, and an address that is not an email.
  assert.deepEqual([lee.status, lee.email, lee.partySize, lee.answers, lee.note, lee.registeredAt], ["invited", null, 1, [], null, null]);
  // A status Partiful adds later is kept, and a blank name still gets a row.
  assert.deepEqual([unnamed.status, unnamed.name, unnamed.partySize], ["something_new", "Guest", 1]);
});

test("Eventbrite attendees become registrations, and sit beside Partiful's for the same event", () => {
  const attendees = [
    { id: "e1", created: "2026-12-15T12:00:00Z", quantity: 1, status: "Attending", cancelled: false, refunded: false, profile: { name: "Dana O'Brien", first_name: "Dana", last_name: "O'Brien", email: "Dana@Example.com" }, answers: [{ question_id: "9", question: "Company?", answer: "Acme" }, { question_id: "10", question: "Skipped?" }] },
    { id: "e2", quantity: 2, status: "Attending", cancelled: true, profile: { first_name: "Lee", last_name: "Park", email: "lee@example.com" } },
    { id: "e3", status: "Not Attending", profile: {} },
  ];
  const [dana, lee, blank] = toEventbriteRegistrations(attendees);
  assert.deepEqual(dana, {
    source: "eventbrite",
    externalId: "e1",
    externalUserId: null,
    name: "Dana O'Brien",
    email: "Dana@Example.com",
    emailNormalized: "dana@example.com",
    status: "going",
    partySize: 1,
    answers: [{ questionId: "9", question: "Company?", answer: "Acme" }],
    note: null,
    registeredAt: "2026-12-15T12:00:00Z",
  });
  assert.deepEqual([lee.name, lee.status, lee.partySize], ["Lee Park", "cancelled", 2]);
  assert.deepEqual([blank.name, blank.status, blank.email], ["Guest", "declined", null]);

  // Dana is on both platforms: two registrations, one person by email.
  const db = withEvent();
  db.exec(buildSql("soiree", toRegistrations(guests, responses), NOW));
  db.exec(buildSql("soiree", toEventbriteRegistrations(attendees), NOW));
  assert.deepEqual(rows(db, "SELECT source, count(*) AS n FROM registrations GROUP BY source ORDER BY source"), [{ source: "eventbrite", n: 3 }, { source: "partiful", n: 3 }]);
  assert.equal(rows(db, "SELECT count(DISTINCT source) AS platforms FROM registrations WHERE email_normalized = 'dana@example.com'")[0].platforms, 2);
});

test("the import loads every guest, and running it again updates instead of duplicating", () => {
  const db = withEvent();
  db.exec(buildSql("soiree", toRegistrations(guests, responses), NOW));
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 3);

  const [dana] = rows(db, "SELECT name, email_normalized, status, party_size, answers, note FROM registrations WHERE external_id = 'g1'");
  assert.equal(dana.name, "Dana O'Brien");
  assert.equal(JSON.parse(dana.answers)[1].answer, "It's a 'quoted'; DROP TABLE registrations;-- thing");

  // Dana changes her RSVP; the next import moves her row and keeps its id and first-seen time.
  const before = rows(db, "SELECT id, first_synced_at FROM registrations WHERE external_id = 'g1'")[0];
  const later = "2026-12-21T09:00:00.000Z";
  db.exec(buildSql("soiree", toRegistrations([{ ...guests[0], status: "DECLINED", count: 1 }, guests[1], guests[2]], responses), later));
  const after = rows(db, "SELECT id, status, party_size, first_synced_at, last_synced_at FROM registrations WHERE external_id = 'g1'")[0];
  assert.deepEqual(after, { id: before.id, status: "declined", party_size: 1, first_synced_at: NOW, last_synced_at: later });
  assert.equal(rows(db, "SELECT count(*) AS n FROM registrations")[0].n, 3);
});

test("the Resend backfill fills the email list, and an unsubscribe always wins", () => {
  const db = openDb();
  const contact = (over = {}) => ({ id: "c1", email: "Dana@Example.com", first_name: "Dana", last_name: "O'Brien", unsubscribed: false, created_at: "2026-03-21 10:00:00+00", ...over });
  db.exec(buildEmailSql([contact(), contact({ id: "c2", email: "lee@example.com", first_name: null, last_name: "", unsubscribed: true }), contact({ id: "c3", email: "dana@example.com" }), contact({ id: "c4", email: "not an email" })], NOW));

  const list = () => rows(db, "SELECT email_normalized, first_name, last_name, unsubscribed, source, resend_contact_id FROM email_contacts ORDER BY email_normalized");
  assert.deepEqual(list(), [
    { email_normalized: "dana@example.com", first_name: "Dana", last_name: "O'Brien", unsubscribed: 0, source: "resend", resend_contact_id: "c1" },
    { email_normalized: "lee@example.com", first_name: null, last_name: null, unsubscribed: 1, source: "resend", resend_contact_id: "c2" },
  ]);

  // A later run: Dana has unsubscribed, Lee shows as subscribed again and Resend lost Dana's name.
  db.exec(buildEmailSql([contact({ unsubscribed: true, first_name: null }), contact({ id: "c2", email: "lee@example.com", first_name: "Lee", unsubscribed: false })], "2026-12-21T09:00:00.000Z"));
  assert.deepEqual(list().map((c) => [c.first_name, c.unsubscribed]), [["Dana", 1], ["Lee", 1]]);
  assert.equal(rows(db, "SELECT count(*) AS n FROM email_contacts")[0].n, 2);
});

test("the database keeps registrations and check-ins consistent", () => {
  const db = withEvent();
  db.exec(buildSql("soiree", toRegistrations(guests, responses), NOW));
  const { id } = rows(db, "SELECT id FROM registrations WHERE external_id = 'g1'")[0];
  const checkIn = (over = {}) => {
    const row = { id: crypto.randomUUID(), event_id: "soiree", registration_id: id, name: "Dana O'Brien", method: "self", checked_in_at: NOW, ...over };
    db.prepare(`INSERT INTO check_ins (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  };

  assert.throws(() => db.exec(buildSql("no-such-event", toRegistrations(guests, responses), NOW)), /FOREIGN KEY/);
  checkIn();
  assert.throws(() => checkIn(), /UNIQUE/, "a registration checks in once");
  assert.throws(() => checkIn({ registration_id: "nope" }), /FOREIGN KEY/);
  assert.throws(() => checkIn({ registration_id: null, method: "magic" }), /CHECK/);
  // Walk-ins without an RSVP can check in, as many as arrive.
  checkIn({ registration_id: null, name: "Walk-in One", method: "staff" });
  checkIn({ registration_id: null, name: "Walk-in Two", method: "staff" });
  assert.equal(rows(db, "SELECT count(*) AS n FROM check_ins")[0].n, 3);
});
