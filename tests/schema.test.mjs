import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHALLENGE, HIRING, checkSubmission, fields, kinds, parseSubmission } from "../src/lib/submissions/schema.ts";
import { form, valid } from "./helpers.mjs";

const parse = (values) => parseSubmission(form(values));
const without = (values, key) => Object.fromEntries(Object.entries(values).filter(([k]) => k !== key));
const message = (values) => {
  const parsed = parse(values);
  assert.equal(parsed.ok, false);
  return parsed.message;
};

test("every form's valid submission is accepted", () => {
  for (const kind of kinds) {
    const parsed = parse(valid[kind]);
    assert.equal(parsed.ok, true, kind);
    assert.equal(parsed.submission.kind, kind);
  }
});

test("talent: answers are cleaned, typed and kept in form order", () => {
  assert.deepEqual(parse(valid.talent).submission, {
    kind: "talent",
    name: "Jordan Smith",
    email: "Jordan@Example.com",
    fields: {
      linkedin: "https://linkedin.com/in/jordan",
      skills: ["Development", "Other: Robotics"],
      level: "A few years",
      tools: ["Cursor", "Other: My own agent"],
      looking: ["Freelance"],
      about: "Building things.",
    },
  });
  assert.deepEqual(Object.keys(parse(valid.talent).submission.fields), ["linkedin", "skills", "level", "tools", "looking", "about"]);
});

test("an unknown or missing form kind is rejected", () => {
  assert.equal(message({ ...valid.talent, kind: "admin" }), "Unknown form.");
  assert.equal(message(without(valid.talent, "kind")), "Unknown form.");
});

test("name and a valid email are required on every form", () => {
  for (const kind of kinds) {
    for (const bad of [{ name: "" }, { name: "   " }, { email: "" }, { email: "not-an-email" }, { email: "a b@c.com" }]) {
      assert.equal(message({ ...valid[kind], ...bad }), "Add your name and a valid email.", `${kind} ${JSON.stringify(bad)}`);
    }
  }
});

test("talent needs at least one skill", () => {
  assert.equal(message({ ...valid.talent, skills: [] }), "Pick at least one skill.");
});

test("each form's required answers are enforced on the server", () => {
  const required = { partner: ["org"], speak: ["format", "title", "pitch"], showcase: ["project", "url", "description"], program: ["track"] };
  for (const [kind, names] of Object.entries(required)) {
    for (const name of names) {
      assert.equal(message({ ...valid[kind], [name]: "" }), "Fill in the required fields.", `${kind}.${name} empty`);
      assert.equal(message(without(valid[kind], name)), "Fill in the required fields.", `${kind}.${name} missing`);
    }
  }
});

test("empty optional answers are left out instead of stored as blanks", () => {
  const { fields: stored } = parse(valid.speak).submission;
  assert.equal("link" in stored, false);
  assert.equal("about" in parse(valid.program).submission.fields, false);
});

test("links: bare domains become https, anything that is not a web address is rejected", () => {
  assert.equal(parse(valid.partner).submission.fields.website, "https://acme.example.com/");
  assert.equal(parse({ ...valid.showcase, url: "http://x.example.com/a?b=1" }).submission.fields.url, "http://x.example.com/a?b=1");
  for (const url of ["javascript:alert(1)", "data:text/html,hi", "mailto:a@b.com", "ftp://files.example.com", "not a link", "localhost:3000", "https://nodot"]) {
    assert.match(message({ ...valid.showcase, url }), /^That link doesn't look right/, url);
  }
});

test("long answers are rejected, counting a line break once as the browser does", () => {
  const withBreaks = `${"a".repeat(248)}\r\n\r\n${"b".repeat(250)}`; // 500 characters as typed
  assert.equal(parse({ ...valid.talent, about: withBreaks }).submission.fields.about.length, 500);
  assert.equal(message({ ...valid.talent, about: "a".repeat(501) }), "One of your answers is too long.");
  assert.equal(message({ ...valid.partner, details: "a".repeat(801) }), "One of your answers is too long.");
  assert.equal(message({ ...valid.showcase, description: "a".repeat(401) }), "One of your answers is too long.");
  assert.equal(message({ ...valid.speak, title: "a".repeat(301) }), "One of your answers is too long.");
  assert.equal(message({ ...valid.speak, name: "a".repeat(201) }), "One of your answers is too long.");
  assert.equal(message({ ...valid.talent, toolsOther: "a".repeat(201) }), "One of your answers is too long.");
});

test("write-ins fold into the last pick and are dropped when nothing is picked", () => {
  assert.deepEqual(parse(valid.partner).submission.fields.type, ["Hosting an event", "Something else: A hack night"]);
  assert.deepEqual(parse(valid.talent).submission.fields.skills, ["Development", "Other: Robotics"]);
  assert.deepEqual(parse({ ...valid.talent, tools: "Other", toolsOther: "  Zed  " }).submission.fields.tools, ["Other: Zed"]);
  assert.deepEqual(parse({ ...valid.talent, toolsOther: "" }).submission.fields.tools, ["Cursor", "Other"]);
  assert.equal("tools" in parse({ ...valid.talent, tools: [], toolsOther: "orphan" }).submission.fields, false);
});

test("multi-pick answers are always lists and single picks are always text", () => {
  const { fields: stored } = parse({ ...valid.talent, skills: "Design", skillsOther: "" }).submission;
  assert.deepEqual(stored.skills, ["Design"]);
  assert.equal(stored.level, "A few years");
  assert.deepEqual(parse({ ...valid.talent, skills: ["Design", "Design"], skillsOther: "" }).submission.fields.skills, ["Design"]);
});

test("malformed requests are rejected", () => {
  const shape = /^Something in the form didn't come through/;
  assert.match(message({ ...valid.program, track: ["Start an AI business", "Train my team"] }), shape);
  assert.match(message({ ...valid.program, name: ["A", "B"] }), shape);
  assert.match(message({ ...valid.speak, title: ["A", "B"] }), shape);
  assert.match(message({ ...valid.talent, skills: Array.from({ length: 21 }, (_, i) => `Skill ${i}`) }), shape);

  const withFile = form(valid.speak);
  withFile.set("pitch", new File(["x"], "pitch.txt"));
  assert.match(parseSubmission(withFile).message, shape);
});

test("unknown fields are not stored; framework internals are skipped quietly", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const parsed = parse({ ...valid.program, role: "admin", $ACTION_ID_abc: "", "$ACTION_REF_1": "" });
  assert.equal(parsed.ok, true);
  assert.equal("role" in parsed.submission.fields, false);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /ignored unknown program fields: role$/);
});

test("what the site sends is exactly what the Worker's JSON check accepts", () => {
  for (const kind of kinds) {
    const { submission } = parse(valid[kind]);
    // Over the wire and back: same value, same key order (the dedupe hash depends on it).
    const received = checkSubmission(JSON.parse(JSON.stringify(submission)));
    assert.deepEqual(received, submission, kind);
    assert.equal(JSON.stringify(received), JSON.stringify(submission), kind);
  }
  // Key order is normalised to the schema's, whatever order the sender used.
  const shuffled = checkSubmission({ fields: { level: "Seasoned", skills: ["Design"] }, email: "a@b.co", name: "A", kind: "talent" });
  assert.equal(JSON.stringify(shuffled), '{"kind":"talent","name":"A","email":"a@b.co","fields":{"skills":["Design"],"level":"Seasoned"}}');
});

test("the JSON check refuses shapes the form parser would never produce", () => {
  const base = { kind: "showcase", name: "Casey", email: "casey@example.com", fields: { project: "Bot", url: "https://bot.example.com/", description: "Sorts mail." } };
  assert.ok(checkSubmission(base));
  const bad = [
    null,
    "text",
    [],
    { ...base, kind: "admin" },
    { ...base, kind: "toString" },
    { ...base, name: "" },
    { ...base, email: "nope" },
    { ...base, fields: null },
    { ...base, fields: { ...base.fields, extra: "x" } },
    { ...base, fields: { ...base.fields, __proto__: "x", toString: "x" } },
    { ...base, fields: { project: "Bot", description: "Sorts mail." } },
    { ...base, fields: { ...base.fields, url: "javascript:alert(1)" } },
    { ...base, fields: { ...base.fields, url: 7 } },
    { ...base, fields: { ...base.fields, stack: "Cursor" } },
    { ...base, fields: { ...base.fields, stack: [] } },
    { ...base, fields: { ...base.fields, stack: ["ok", ""] } },
    { ...base, fields: { ...base.fields, description: "a".repeat(401) } },
  ];
  for (const value of bad) assert.equal(checkSubmission(value), null, JSON.stringify(value)?.slice(0, 120));
});

// Guards against a form gaining, losing or changing a field without this schema (and so
// the stored payload) following. Reads the <SignupForm> definitions straight from source.
test("the schema matches the fields each page's form actually renders", () => {
  const pages = { talent: "talent", partner: "partner", speak: "events", showcase: "showcase", program: "program" };
  const live = ["talent", "partner", "speak", "showcase"];
  // A page names a conditional question's `when` by a constant.
  const whens = { hiring: `type=${HIRING}`, challenge: `type=${CHALLENGE}` };
  for (const kind of kinds) {
    const file = new URL(`../src/app/${pages[kind]}/page.tsx`, import.meta.url);
    // The four live forms must exist. The program page is an unpublished draft, so it
    // is only checked where it is present.
    if (!live.includes(kind) && !existsSync(file)) continue;
    const source = readFileSync(file, "utf8");
    const formSource = source.slice(source.indexOf("<SignupForm"));
    assert.equal(/kind="(\w+)"/.exec(formSource)?.[1], kind, `${pages[kind]}/page.tsx should render the ${kind} form`);

    const rendered = {};
    for (const [, name, rest] of formSource.matchAll(/\{\s*name:\s*"(\w+)"([^{}]*)\}/g)) {
      const type = /type:\s*"(\w+)"/.exec(rest)?.[1];
      const required = /required:\s*true/.test(rest) ? { required: true } : {};
      const whenName = /when:\s*(\w+)/.exec(rest)?.[1];
      if (whenName) assert.ok(whens[whenName], `${kind}.${name}: unknown when "${whenName}"`);
      const when = whenName ? { when: whens[whenName] } : {};
      if (name === "name" || name === "email") {
        assert.deepEqual(required, { required: true }, `${kind}.${name} should be required`);
        rendered[name] = true;
      } else if (type === "chips") {
        const single = /single:\s*true/.test(rest);
        rendered[name] = { type: single ? "choice" : "choices", ...required, ...(/\bother:/.test(rest) ? { other: true } : {}), ...when };
      } else if (type === "textarea") {
        rendered[name] = { type, ...required, max: Number(/max:\s*(\d+)/.exec(rest)?.[1] ?? 600), ...when };
      } else {
        rendered[name] = { type, ...required, ...when };
      }
    }

    assert.ok(rendered.name && rendered.email, `${kind} form should ask for name and email`);
    const answers = without(without(rendered, "name"), "email");
    assert.deepEqual(Object.entries(answers), Object.entries(fields[kind]), `${kind}: src/lib/submissions/schema.ts is out of step with ${pages[kind]}/page.tsx`);
  }
});
