// The pages a teammate sees when an app asks to connect (worker/oauth.ts): sign in,
// allow or decline, and what went wrong. Plain HTML with no script. The look is the
// site's own: the paper, black and pink, the card and the pill buttons from
// src/app/globals.css, pages.css and door.css, inlined here because the Worker serves
// these pages itself. The only things loaded from elsewhere are the fonts, the wordmark
// and the paper grain, all from the site.
import type { Access } from "../src/lib/door/agent-token";

const SITE = "https://vibecodephl.com";

const CSS = `
@font-face{font-family:"DM Sans";src:url('${SITE}/fonts/dm-sans.woff2') format('woff2');font-weight:100 1000;font-display:swap}
@font-face{font-family:"Geist Mono";src:url('${SITE}/fonts/geist-mono.woff2') format('woff2');font-weight:100 900;font-display:swap}
:root{--paper:#f8f7f1;--black:#111318;--pink:#fe296b;--ink-pink:#b7174a;--muted:#595963;--mono:"Geist Mono",ui-monospace,monospace;--rule:2px solid var(--black);color:var(--black);background:var(--paper);font-family:"DM Sans",Arial,sans-serif;font-synthesis:none;-webkit-font-smoothing:antialiased}
*{box-sizing:border-box}
body,h1,p,ul,dl,dd,fieldset{margin:0}
body{position:relative;min-width:300px;letter-spacing:-.015em}
body::after{content:"";position:absolute;inset:0;z-index:20;pointer-events:none;background:url('${SITE}/images/grain.svg') repeat;mix-blend-mode:multiply;opacity:.16}
::selection{background:var(--pink);color:#fff}
.wrap{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;padding:clamp(18px,5vw,36px) 16px 56px}
.mark{display:block;width:78px;height:auto;margin-bottom:clamp(16px,4.6vw,30px)}
.card{width:min(100%,460px);display:grid;grid-template-columns:minmax(0,1fr);gap:22px;padding:clamp(22px,6vw,34px) clamp(18px,5.4vw,30px) clamp(24px,6.6vw,36px);background:var(--paper);border:var(--rule);border-radius:18px;box-shadow:7px 7px 0 var(--black)}
.label{font:650 12px/1.4 var(--mono);letter-spacing:.085em;text-transform:uppercase;color:var(--ink-pink);overflow-wrap:anywhere}
h1{font:730 clamp(24px,6.4vw,30px)/1.14 "DM Sans",Arial,sans-serif;letter-spacing:-.04em;text-wrap:balance;overflow-wrap:anywhere;margin-top:10px}
.lede{font-weight:500;font-size:17px;line-height:1.45;color:#2c2d35}
.facts{display:grid;gap:13px;padding:16px 0;border-block:1px solid #11131855}
.facts dt{font:650 11px/1.4 var(--mono);letter-spacing:.085em;text-transform:uppercase;color:var(--muted)}
.facts dd{margin-top:3px;font-weight:680;letter-spacing:-.02em;overflow-wrap:anywhere}
.facts small{display:block;margin-top:2px;font-weight:480;font-size:14px;line-height:1.4;letter-spacing:0;color:var(--muted)}
.field{display:block;font-weight:650}
.field input{display:block;width:100%;padding:1em 1.05em;margin-top:.55em;border:1.5px solid #11131888;border-radius:10px;font:450 17px/1.35 "DM Sans",sans-serif;background:#fffefa;color:var(--black);appearance:none}
.field input::placeholder{color:#717178}
.hint{display:block;margin-top:9px;font-weight:480;font-size:14px;line-height:1.4;letter-spacing:0;color:var(--muted)}
.can{list-style:none;padding:0;display:grid;gap:11px}
.can li{position:relative;padding-left:1.35em;font-weight:560;line-height:1.42}
.can li::before{content:"";position:absolute;left:0;top:.5em;width:.55em;height:.55em;border-radius:50%;background:var(--pink)}
.can li[data-no]::before{background:none;border:1.5px solid var(--black)}
fieldset{min-width:0;padding:0;border:0}
legend{padding:0;font-weight:650}
.choices{display:flex;flex-wrap:wrap;gap:9px;margin-top:12px}
.choices label{position:relative;cursor:pointer;font-size:15px;border:1px solid #11131880;padding:.7em 1.1em;letter-spacing:-.01em;font-weight:600;border-radius:99px}
.choices label:hover{border-color:var(--black)}
.choices input{position:absolute;width:1px;height:1px;opacity:0;left:50%;top:50%;margin:0}
.choices label:has(:checked){color:var(--paper);background:var(--black)}
.note{font-weight:480;font-size:15px;line-height:1.5;color:#2c2d35}
.problem{border-left:4px solid var(--pink);padding:2px 0 2px 12px;font-weight:600;font-size:15px;line-height:1.45}
.acts{display:grid;gap:6px;justify-items:center}
button{border:0;background:none;padding:0;cursor:pointer;font:inherit;letter-spacing:inherit;color:inherit;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
.go{display:inline-flex;align-items:center;justify-content:center;width:100%;height:3.3em;font-size:18px;font-weight:750;letter-spacing:-.025em;line-height:1;white-space:nowrap;background:var(--pink);border:var(--rule);border-radius:1000px;box-shadow:4px 4px 0 var(--black);transition:transform .16s,box-shadow .16s}
.go:active{box-shadow:none;transform:translate(4px,4px)}
.alt{padding:10px 8px;min-height:44px;font-weight:700;font-size:15px;text-decoration:underline;text-underline-offset:3px}
input:focus-visible,.choices label:has(:focus-visible){outline:2px solid var(--black);outline-offset:2px}
button:focus-visible{outline:3px solid #366bd9;outline-offset:5px}
@media (hover:hover){.go:hover{transform:translate(-2px,-2px);box-shadow:6px 6px 0 var(--black)}.go:active{transform:translate(4px,4px);box-shadow:none}}
@media (max-width:600px){.card{box-shadow:5px 5px 0 var(--black)}}
`;

export const esc = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

// The app that is asking, as the page describes it.
//   name       what the app calls itself. Not proof of anything.
//   returnsTo  where the teammate is sent afterwards: the one thing about an app this
//              server can vouch for, so it is always shown.
//   namedBy    the site that serves the app's details, when it is named by a web
//              address. Empty when the app registered itself here.
export type AppView = { name: string; returnsTo: string; namedBy: string | null };

const hidden = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join("");

const facts = (app: AppView) => `
    <dl class="facts">
      <div><dt>App asking</dt><dd>${esc(app.name)}<small>${app.namedBy ? `Its details are published at ${esc(app.namedBy)}.` : "The app gave this name itself. It has not been checked."}</small></dd></div>
      <div><dt>Sends you back to</dt><dd>${esc(app.returnsTo)}</dd></div>
    </dl>`;

function shell(title: string, body: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main class="wrap">
  <img class="mark" src="${SITE}/images/wordmark.png" alt="Vibe Code Philly" width="596" height="336">
${body}
</main>
</body>
</html>`;
}

// Step one: who the app is, and a place for the teammate's own agent token.
export function signInPage(options: { app: AppView; fields: Record<string, string>; csrf: string; problem?: string; nonce: string }): string {
  const { app, fields, csrf, problem, nonce } = options;
  return shell(
    "Sign in to Vibe Code Philly",
    `  <form class="card" method="post" action="/oauth/authorize" autocomplete="off">
    ${hidden({ ...fields, csrf, step: "signin" })}
    <div>
      <p class="label">Vibe Code Philly records</p>
      <h1>Sign in to connect ${esc(app.name)}</h1>
    </div>
    <p class="lede">${esc(app.name)} would like to use Vibe Code Philly's community records for you. Sign in with your own agent token and you can decide what it may do.</p>
${facts(app)}
    ${problem ? `<p class="problem" role="alert">${esc(problem)}</p>` : ""}
    <label class="field">Your agent token
      <input type="password" name="token" placeholder="vcpmcp_..." autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="200"${problem ? " autofocus" : ""}>
      <span class="hint">The one made for you, starting with vcpmcp_. It is checked here and never passed to the app.</span>
    </label>
    <div class="acts">
      <button class="go" type="submit" name="action" value="continue">Continue</button>
      <button class="alt" type="submit" name="action" value="decline" formnovalidate>Cancel and go back</button>
    </div>
    <p class="note">Only carry on if you started this yourself, from ${esc(app.returnsTo)}.</p>
  </form>`,
    nonce,
  );
}

// Step two: what the app will be able to do, and the choice to allow it or not.
export function consentPage(options: { app: AppView; teammate: string; access: Access; ticket: string; csrf: string; nonce: string }): string {
  const { app, teammate, access, ticket, csrf, nonce } = options;
  const choice =
    access === "manage"
      ? `<fieldset>
      <legend>How much may it do?</legend>
      <div class="choices">
        <label><input type="radio" name="access" value="manage" checked>Look things up and make changes</label>
        <label><input type="radio" name="access" value="read">Look things up only</label>
      </div>
    </fieldset>`
      : hidden({ access: "read" });
  return shell(
    `Allow ${app.name}?`,
    `  <form class="card" method="post" action="/oauth/authorize" autocomplete="off">
    ${hidden({ ticket, csrf, step: "consent" })}
    <div>
      <p class="label">Signed in as ${esc(teammate)}</p>
      <h1>Let ${esc(app.name)} use the records?</h1>
    </div>
${facts(app)}
    <p class="lede">If you allow it, ${esc(app.name)} will be able to:</p>
    <ul class="can">
      <li>Look up people and their history, events and guest lists, check-ins, website form answers, the email list with its lists and emails in Resend, and the event pages on Partiful and Eventbrite</li>
      ${
        access === "manage"
          ? "<li>Make changes when you ask it to: check guests in, add people, notes and tags, correct names, unsubscribe, merge or delete people, and run the sync</li><li>Send email when you ask it to: build lists, write emails, and send them to one person or a whole list</li><li>Create, change and publish event pages on Partiful and Eventbrite when you ask it to</li>"
          : "<li data-no>It will not be able to change anything. Your token is for looking things up.</li>"
      }
    </ul>
    ${choice}
    <div class="acts">
      <button class="go" type="submit" name="action" value="allow">Allow</button>
      <button class="alt" type="submit" name="action" value="decline">Decline</button>
    </div>
    <p class="note">These are real people's details. Anything it changes is recorded under your name, ${esc(teammate)}. A teammate who manages the records can disconnect it at any time, and switching off your token disconnects every app you have allowed.</p>
  </form>`,
    nonce,
  );
}

// Something is wrong and there is nowhere safe to send the teammate back to.
export function problemPage(options: { title: string; message: string; nonce: string }): string {
  return shell(
    options.title,
    `  <div class="card" role="alert">
    <div>
      <p class="label">Vibe Code Philly records</p>
      <h1>${esc(options.title)}</h1>
    </div>
    <p class="lede">${esc(options.message)}</p>
    <p class="note">Nothing was connected. You can close this page.</p>
  </div>`,
    options.nonce,
  );
}

// The headers every one of these pages is sent with. Nothing may frame the page, no
// script may run, and the form may post only to this server or go on to the address
// the app is sent back to (`returnTo`): a browser checks a form's redirects against
// `form-action`, so that address has to be named or the way back is blocked.
export function pageHeaders(nonce: string, returnTo?: string): Record<string, string> {
  let back = "";
  try {
    if (returnTo) back = ` ${new URL(returnTo).origin}`;
  } catch {
    back = "";
  }
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; img-src ${SITE}; font-src ${SITE}; form-action 'self'${back}; frame-ancestors 'none'; base-uri 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    // Not "no-referrer": with that a browser sends `Origin: null` with the form, and the
    // form's origin is one of the things checked. Nothing is sent to other sites.
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
    "X-Robots-Tag": "noindex, nofollow",
  };
}
