// Every page served to a person is assembled here: one document, one inline
// stylesheet, its font from this origin. Nothing is echoed unescaped, and an
// address only in a hidden field on its way to a checkout or, after a refused
// code request, in step one's field. The only external reference is
// Turnstile's script, and never on a page a secret is typed into; the only
// inline script copies the word on "You're set".
import TOKENS from '../../site/tokens.css';
import { escapeHtml } from './mail.js';
import { isAddress, MAX_ADDRESS, normaliseAddress, TURNSTILE_SCRIPT } from './signin.js';
import { SUPPORT_ADDRESS } from './support.js';

export { escapeHtml };

// Each message is the only thing said about its case: it says what to do next
// and nothing about anybody else's account.
export const ADDRESS_MESSAGE = 'That does not look like an email address. Check it and try again.';
export const CHALLENGE_MESSAGE = 'The check did not pass. Try again.';
/** The form came without Turnstile's field: its script never ran (blocked, or not yet loaded). */
export const BLOCKED_MESSAGE =
  'The security check from Cloudflare did not load. Reload the page; if it still fails, turn off blocking for this page or try another browser.';
export const LATER_MESSAGE = 'Try again later.';
export const SEND_MESSAGE = 'The code could not be sent. Try again in a moment.';
export const CODE_MESSAGE = 'That code was not right. Check it and try again.';
/** An address's codes for the UTC day are spent (`CODES_PER_DAY`); a flow may say what support does instead. */
export function codesSpentMessage(instead = '.'): string {
  return `No code was sent. Try again after 00:00 UTC, or write to ${SUPPORT_ADDRESS}${instead}`;
}

/** The support address as pages write it: a link. */
export const SUPPORT_LINK = `<a href="mailto:${SUPPORT_ADDRESS}">${SUPPORT_ADDRESS}</a>`;

/** A link that leaves the flow: a new tab, so the flow's page stays open. */
export function away(href: string, text: string): string {
  return `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
}

// The landing's design (`docs/design/rules.md`): `tokens.css` from the site, its
// type served from this origin by `assets.ts`, and the components only these pages have.
const STYLE = `@font-face{font-family:"Bricolage Grotesque";font-style:normal;font-weight:200 800;font-stretch:100%;font-display:swap;src:url(/fonts/bricolage-grotesque-latin-ext.woff2) format("woff2");unicode-range:U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF}
@font-face{font-family:"Bricolage Grotesque";font-style:normal;font-weight:200 800;font-stretch:100%;font-display:swap;src:url(/fonts/bricolage-grotesque-latin.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
${TOKENS}body{padding:1.3rem var(--gutter) 4rem}
.brand,.sheet{width:min(var(--card),100%);margin-inline:auto}
.brand{display:flex;align-items:center;gap:.55rem;margin-bottom:clamp(1.5rem,6vh,3.5rem);font-weight:700;font-size:var(--text-brand);line-height:1;letter-spacing:-.01em}
.brand svg{width:1.375em;height:1.375em}
.sheet{display:grid;gap:var(--gap);padding:var(--card-pad);background:var(--sheet);border:1px solid var(--line);border-radius:var(--radius-card);box-shadow:var(--shadow)}
h1,p,ul{margin:0}
h1{font-size:var(--text-title);font-weight:800;letter-spacing:-.035em;line-height:1.05;text-wrap:balance}
p{text-wrap:pretty}
ul{padding-left:1.2rem;display:grid;gap:.35rem;color:var(--ink-2)}
li::marker{color:var(--green)}
form{display:grid}
label{margin:var(--gap) 0 var(--gap-label);font-weight:600;font-size:var(--text-ui)}
form>label:first-of-type{margin-top:0}
input:not([type="hidden"]){width:100%;max-width:var(--field);padding:.75rem .9rem;font:inherit;color:var(--ink);background:var(--desk);border:1px solid var(--line);border-radius:var(--radius-field)}
input:focus-visible{outline-offset:1px;border-color:var(--green)}
[data-sitekey]{margin:var(--gap) 0 calc(-1 * var(--gap))}
form>p{margin-top:.75rem}
button{justify-self:start}
input:not([type="hidden"])~button{margin-top:var(--gap-button)}
.danger,.danger:hover{background:var(--red);color:var(--sheet)}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem}
.secondary{padding:calc(.85rem - 1px) 1.5rem;border:1px solid var(--line);border-radius:var(--radius-pill);color:var(--ink);font-weight:600;font-size:var(--text-button);line-height:1.2;text-align:center;text-decoration:none}
.secondary:hover{border-color:var(--ink);color:var(--ink)}
.error{padding:.65rem .9rem;border-radius:var(--radius-field);background:var(--red-wash);color:var(--red);font-weight:600}
.note{color:var(--ink-2);font-size:var(--text-small)}
.say{justify-self:start;gap:.6rem;padding:.8rem 1.2rem;border:2px solid transparent;border-radius:20px 20px 6px 20px;background:var(--green-wash);color:var(--ink);font-size:var(--text-lede);font-weight:700;letter-spacing:-.01em}
.say:hover,.say.copied{border-color:var(--green);background:var(--green-wash);color:var(--ink);transform:none}
.say svg{flex:none;width:1.1em;height:1.1em;color:var(--green-ink)}
.quiet button{padding:0;background:none;color:var(--green-ink);font-weight:500;font-size:var(--text-ui);text-decoration:underline;text-underline-offset:.15em;border-radius:4px}
.quiet button:hover{background:none;color:var(--green);transform:none}
@media(max-width:520px){button{justify-self:stretch}.quiet button{justify-self:start}.actions{flex-direction:column;align-items:stretch}}`;

const MARK = '<svg viewBox="0 0 26 26" aria-hidden="true"><g fill="var(--green)"><circle cx="5" cy="5" r="3"/><circle cx="5" cy="13" r="3"/><circle cx="5" cy="21" r="3"/></g><g stroke="var(--green)" stroke-width="2.5" stroke-linecap="round"><path d="M11.5 5H23"/><path d="M11.5 13H18"/><path d="M11.5 21H21"/></g></svg>';

/** `head` is empty on every page a secret is typed into. */
export function page(title: string, head: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="theme-color" content="#eef1f3" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="#0f141a" media="(prefers-color-scheme: dark)">
    <title>${title}</title>
    <style>
${STYLE}
    </style>${head}
  </head>
  <body>
    <header class="brand">
      ${MARK}
      RoleRecord
    </header>
    <main class="sheet">
${body}
    </main>
  </body>
</html>
`;
}

export const TURNSTILE_HEAD = `
    <script src="${TURNSTILE_SCRIPT}" async defer></script>`;

export function turnstileWidget(siteKey: string): string {
  return `        <div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-appearance="interaction-only"></div>`;
}

// A site key of `''` means no challenge: no widget, no script. Renderers take
// the value, never the env, so `challengeSiteKey` alone decides what loads.
export function challengeHead(siteKey: string): string {
  return siteKey === '' ? '' : TURNSTILE_HEAD;
}

export function challengeWidget(siteKey: string): string {
  return siteKey === '' ? '' : `\n${turnstileWidget(siteKey)}`;
}

export function errorLine(message: string | undefined): string {
  return message === undefined ? '' : `\n      <p class="error">${escapeHtml(message).replace(SUPPORT_ADDRESS, SUPPORT_LINK)}</p>`;
}

export function hidden(pending: string): string {
  return `        <input type="hidden" name="pending" value="${escapeHtml(pending)}">`;
}

/** Step one's address field; a refused request shows the address as typed. */
export function emailInput(address = ''): string {
  return `<input id="email" name="email" type="email" autocomplete="email" spellcheck="false" required${address === '' ? '' : ` value="${escapeHtml(address)}"`}>`;
}

/** The address as typed, for step one shown again; `html` serves that page `no-store`. */
export function typedAddress(form: FormData): string {
  const typed = field(form, 'email').trim();
  return typed.length > MAX_ADDRESS ? '' : typed;
}

/** Step one shown again after a refusal; with an address in it, the browser does not keep it. */
export function stepOne(body: string, status: number, typed: string): Response {
  return html(body, status, typed === '' ? null : typed);
}

/** The address the sign-in code page carries to its next step; never what the registry stores. */
export function addressField(address: string | null): string {
  return address === null ? '' : `\n        <input type="hidden" name="email" value="${escapeHtml(address)}">`;
}

/** The address a form carries, when it is one. */
export function formAddress(form: FormData): string | null {
  const address = normaliseAddress(field(form, 'email'));
  return isAddress(address) ? address : null;
}

// Not a redirect: an expired authorization has no client left we would trust.
export const EXPIRED_PAGE = expiredPage('That connection request has expired. Start again from your assistant.');

export function expiredPage(text: string): string {
  return page('Request expired', '', `      <h1>Request expired</h1>
      <p>${text}</p>`);
}

/**
 * The page the six digits are typed into, for every flow. `again` says how to
 * ask for another code, as HTML. Shows neither the address nor the attempts
 * left, which would help a guesser; a flow that keeps the address carries it
 * in a hidden field.
 */
export function codePage(params: {
  action: string;
  pending: string;
  address: string | null;
  again: string;
  message?: string;
}): string {
  return page(
    'Enter your code',
    '',
    `      <h1>Enter your code</h1>
      <p>We sent you a six-digit code. It works for ten minutes.</p>${errorLine(params.message)}
      <form method="post" action="${params.action}">
${hidden(params.pending)}${addressField(params.address)}
        <label for="code">Your code</label>
        <input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code"
          pattern="[0-9]*" maxlength="6" spellcheck="false" required>
        <button type="submit">Continue</button>
      </form>
      <p class="note">If it has not arrived within a minute, ${params.again}.</p>`,
  );
}

/** A form whose button cannot be undone, with the way to keep things as they are beside it. */
export function destructiveForm(action: string, pending: string, button: string, keep: string): string {
  return `      <form class="actions" method="post" action="${action}">
${hidden(pending)}
        <button type="submit" class="danger">${button}</button>
        <a class="secondary" href="https://rolerecord.com">${keep}</a>
      </form>`;
}

/**
 * `secret`: the address the page carries, proved or typed, which the browser must not
 * keep (`docs/hosting/data-promises.md`). Any other page is kept for the back button:
 * under `no-store` going back resends the form, which a spent code or id refuses.
 * Only `frame-ancestors`: `form-action 'self'` would block the redirects to
 * the clients' callbacks.
 */
export function html(body: string, status = 200, secret: string | null = null): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': secret === null ? 'private, no-cache' : 'no-store',
      'content-security-policy': "frame-ancestors 'none'",
    },
  });
}

export function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

// `formData()` throws on a non-form body (a probe's POST with no content type);
// unhandled, that is an exception with no request logged against it.
export async function formOf(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}
