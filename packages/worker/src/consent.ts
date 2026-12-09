// The OAuth browser leg: who the person is, which the library leaves to us.
// - One message per refusal, naming neither the person nor the wrong part. A first
//   sign-in creates the account, so no address reveals whether it is known.
// - A page carries the pending id, escaped; the registry stores the address the
//   code proved, never the form's.
// - Only Turnstile's script loads, only while on. The access-code page loads nothing
//   and links only the legal pages.
import { hosted, trialFor } from './stripe.js';
import { longDate } from './view.js';
import { AuthorizationError, type AuthRequest, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { EMAIL_LABEL, MAX_ATTEMPTS, PENDING_TTL } from './registry.js';
import { sha256Hex, newSecret } from './secrets.js';
import { note } from './events.js';
import { createRegistryObject } from './tenants.js';
import { ADDRESS_HEADER, callerKey, limited, RL_SIGNIN_IP } from './ratelimit.js';
import {
  ADDRESS_MESSAGE,
  away,
  BLOCKED_MESSAGE,
  CHALLENGE_MESSAGE,
  challengeHead,
  challengeWidget,
  CODE_MESSAGE,
  codePage,
  codesSpentMessage,
  emailInput,
  errorLine,
  EXPIRED_PAGE,
  field,
  formAddress,
  formOf,
  hidden,
  html,
  LATER_MESSAGE,
  page,
  SEND_MESSAGE,
  stepOne,
  typedAddress,
} from './pages.js';
import {
  budgetAddress,
  challengeSiteKey,
  CODE_TTL,
  emailHashOf,
  isAddress,
  isCode,
  newCode,
  normaliseAddress,
  signInConfigured,
  signInDeps,
  turnstileCheckOn,
  TURNSTILE_FIELD,
  type SignInDeps,
} from './signin.js';

/** The env the provider hands its default handler: ours, plus the helpers. */
export interface OAuthEnv extends Env {
  readonly OAUTH_PROVIDER: OAuthHelpers;
}

// Registration is open, so these are the only places a code may go: the callbacks
// of the clients rule 6 names, or a loopback one, which only the person's own machine can receive.
const CLIENT_CALLBACKS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://www.cursor.com/agents/mcp/oauth/callback',
];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'];

export function redirectAllowed(uri: string): boolean {
  if (CLIENT_CALLBACKS.includes(uri)) return true;
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

export const AUTHORIZE_ROUTE = '/authorize';
export const CONSENT_ROUTE = '/consent';
/** On a page of its own so that it loads no script. */
export const ACCESS_ROUTE = '/consent/access';
/** Back from the access-code page to the email sign-in, with the same pending id. */
export const SIGN_IN_ROUTE = '/consent/signin';
export const EMAIL_ROUTE = '/consent/email';
export const CODE_ROUTE = '/consent/code';
export const FINISH_ROUTE = '/consent/finish';

const RETRY_MESSAGE = 'That access code was not recognised. Check it and try again.';
const TAKEN_MESSAGE = 'That email address could not be linked. Try again later.';

// A client rule 6 does not name gets this.
export const CLIENT_REFUSED_PAGE = page('Not available', '', `      <h1>Not available</h1>
      <p>Connecting from this assistant is not available on this server. Connect from Claude or Cursor instead.</p>`);

// The disclosure the consent is for; `docs/legal/privacy.md` is the full statement.
// `paid`: payments are configured (`stripe.ts` `hosted`); a server without them is free.
const disclosure = (paid: boolean): string => `      <ul>
        <li>We store your career record, in a database of your own in the European
          Union that no other account can reach. We never send it to an AI model;
          your assistant sends what it reads to its own provider, under that
          provider's terms and your settings there, training included.</li>
        <li>We keep your email address to know which account is yours, and use
          it only to sign you in and to write to you about your account. It goes
          to our mail provider to carry the code. There is no password.</li>
        <li>${paid ? 'Hosting is free for 14 days, with no card. Then it is USD 20 a year, VAT included, and you can withdraw within 14 days of paying.' : 'RoleRecord is free.'}</li>
        <li>You can export your record and delete your account yourself, at any
          time; the privacy policy says what stays.</li>
      </ul>`;

/** The "Last changed" date of the terms and the privacy policy, as the sign-in page posts it. */
export const LEGAL_CHANGED = '9 December 2026';

const ACCEPTANCE = `        <p class="note">By continuing you agree to the
          ${away('https://rolerecord.com/terms', 'Terms')} and have read the
          ${away('https://rolerecord.com/privacy', 'Privacy policy')}, both last
          changed ${LEGAL_CHANGED}.</p>`;

const POLISH = `      <p class="note" lang="pl">Po polsku: ${away('https://rolerecord.com/pl/terms', 'Regulamin')}
        i ${away('https://rolerecord.com/pl/privacy', 'Polityka prywatności')}.</p>`;

// Someone else's link to `/authorize` connects their assistant to whoever signs in on it.
const YOURSELF = '      <p>Go on only if you started connecting RoleRecord yourself, just now.</p>';

function accessCodeLink(pending: string): string {
  return `      <form class="quiet" method="post" action="${ACCESS_ROUTE}">
${hidden(pending)}
        <button type="submit">Have an access code?</button>
      </form>`;
}

// The pending id travels in a hidden field, so nothing of it is in a URL.
export function renderSignInPage(params: {
  pending: string;
  siteKey: string;
  available: boolean;
  message?: string;
  paid?: boolean;
  address?: string;
}): string {
  const form = params.available
    ? `      <p>Enter your email address. We will send you a six-digit code.</p>${errorLine(params.message)}
      <form method="post" action="${EMAIL_ROUTE}">
${hidden(params.pending)}
        <label for="email">Your email address</label>
        ${emailInput(params.address)}${challengeWidget(params.siteKey)}
        <button type="submit">Send me a code</button>
${ACCEPTANCE}
      </form>`
    : `      <p>Signing in by email is not available on this server. Use the access
        code you were given.</p>${errorLine(params.message)}`;
  return page(
    'Connect to RoleRecord',
    params.available ? challengeHead(params.siteKey) : '',
    `      <h1>Connect to RoleRecord</h1>
${YOURSELF}
${form}
${disclosure(params.paid === true)}${params.available ? `\n${POLISH}` : ''}
${accessCodeLink(params.pending)}`,
  );
}

export function renderCodePage(params: { pending: string; address: string | null; message?: string }): string {
  return codePage({ action: CODE_ROUTE, again: 'start again from your assistant', ...params });
}

// The page a person types a secret into loads nothing and links only the legal pages.
export function renderConsentPage(params: { pending: string; message?: string }): string {
  return page(
    'Connect to RoleRecord',
    '',
    `      <h1>Connect to RoleRecord</h1>
${YOURSELF}
      <p>Enter the RoleRecord access code you were given to allow this connection.</p>${errorLine(params.message)}
      <form method="post" action="${CONSENT_ROUTE}">
${hidden(params.pending)}
        <label for="secret">Your RoleRecord access code</label>
        <input id="secret" name="secret" type="password" autocomplete="off" spellcheck="false" required>
        <button type="submit">Connect</button>
${ACCEPTANCE}
      </form>
${POLISH}
      <form class="quiet" method="post" action="${SIGN_IN_ROUTE}">
${hidden(params.pending)}
        <button type="submit">Sign in with your email address</button>
      </form>`,
  );
}

/**
 * Offers an access-code account a linked address. The finish id is a one-shot
 * secret standing for the decided authorization; `completeAuthorization` runs
 * only when the person leaves, so the redirect carrying the code is never posted
 * through another form.
 */
export function renderLinkPage(params: {
  finish: string;
  siteKey: string;
  available: boolean;
  message?: string;
}): string {
  const offer = params.available
    ? `      <p>You can link an email address to this account, so a lost access code
        does not lose your career record. We keep the email address to know which
        account is yours.</p>${errorLine(params.message)}
      <form method="post" action="${EMAIL_ROUTE}">
${hidden(params.finish)}
        <label for="email">Your email address</label>
        ${emailInput()}${challengeWidget(params.siteKey)}
        <button type="submit">Send me a code</button>
      </form>`
    : errorLine(params.message);
  return page(
    'Signed in',
    params.available ? challengeHead(params.siteKey) : '',
    `      <h1>Signed in</h1>
${offer}
      <form class="quiet" method="post" action="${FINISH_ROUTE}">
${hidden(params.finish)}
        <button type="submit">Continue to your assistant</button>
      </form>`,
  );
}

const COPY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

const COPY_THE_WORD = `
const say = document.querySelector('.say');
const word = say.querySelector('span');
say.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(say.dataset.copy);
    say.style.minWidth = say.getBoundingClientRect().width + 'px';
    say.classList.add('copied');
    word.textContent = 'Copied';
    clearTimeout(say.timer);
    say.timer = setTimeout(() => {
      word.textContent = say.dataset.copy;
      say.classList.remove('copied');
    }, 2500);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(word);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }
});
      `;

/** The button completes the grant. */
export function renderSetPage(finish: string, trialEnds: number | null = null): string {
  return page(
    "You're set",
    '',
    `      <h1>You're set</h1>
      <p>RoleRecord is ready for your assistant. Open a new chat and say:</p>
      <button type="button" class="say" data-copy="RoleRecord">${COPY_ICON}<span aria-live="polite">RoleRecord</span></button>
      <p class="note">Your assistant shows where your record stands and what to do
        next. The first time, tap <strong>Build my record</strong> and attach your CVs or LinkedIn profile.</p>${
          trialEnds === null ? '' : `\n      <p class="note">Your free hosting runs until ${longDate(trialEnds)}.</p>`
        }
      <form method="post" action="${FINISH_ROUTE}">
${hidden(finish)}
        <button type="submit">Continue to your assistant</button>
      </form>
      <script>${COPY_THE_WORD}</script>`,
  );
}

// `address`: the one a refused request typed, shown again; `''` for none.
function signInPage(env: Env, pending: string, message?: string, status = 200, address = ''): Response {
  return stepOne(
    renderSignInPage({
      pending,
      siteKey: challengeSiteKey(env),
      available: signInConfigured(env),
      paid: hosted(env),
      address,
      ...(message === undefined ? {} : { message }),
    }),
    status,
    address,
  );
}

// The registry keeps only the pending id's digest, never what the browser holds.
export async function handleAuthorize(request: Request, env: OAuthEnv): Promise<Response> {
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (error) {
    // Redirect only to a uri the provider validated and we allow; otherwise render the error here.
    if (
      error instanceof AuthorizationError &&
      error.redirectUri !== undefined &&
      redirectAllowed(error.redirectUri)
    ) {
      const location = new URL(error.redirectUri);
      location.searchParams.set('error', error.code);
      location.searchParams.set('error_description', error.description);
      if (error.state !== undefined) location.searchParams.set('state', error.state);
      return Response.redirect(location.toString(), 302);
    }
    return html(EXPIRED_PAGE, 400);
  }
  // A registered uri is not enough: a client may list one we never send a code to.
  if (!redirectAllowed(authRequest.redirectUri)) {
    await note(env, 'redirect_refused', { clientId: authRequest.clientId });
    return html(CLIENT_REFUSED_PAGE, 400);
  }

  const pending = newSecret('glp_');
  const now = Date.now();
  await createRegistryObject(env).beginAuthorization(
    await sha256Hex(pending),
    JSON.stringify(authRequest),
    now + PENDING_TTL,
    now,
  );
  await note(env, 'authorize_started', { clientId: authRequest.clientId });
  return signInPage(env, pending);
}

export async function handleSignInPage(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  // The pending id is checked by `POST /consent/email`, not here.
  return signInPage(env, field(form, 'pending'));
}

export async function handleAccessPage(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  // The pending id is checked by `POST /consent`, not here.
  return html(renderConsentPage({ pending: field(form, 'pending') }));
}

// The whole decision is one registry call, so its checks cannot interleave.
export async function handleConsent(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  const pending = field(form, 'pending');
  const secret = field(form, 'secret');

  const registry = createRegistryObject(env);
  const outcome = await registry.consent(await sha256Hex(pending), await sha256Hex(secret), Date.now());

  if (outcome.kind === 'expired' || outcome.kind === 'exhausted') {
    // One page for both, but distinct events: exhaustion is somebody guessing.
    await note(
      env,
      outcome.kind === 'exhausted' ? 'consent_exhausted' : 'consent_expired',
      outcome.kind === 'exhausted' ? { n: MAX_ATTEMPTS } : {},
    );
    return html(EXPIRED_PAGE, 400);
  }

  if (outcome.kind === 'retry') {
    await note(env, 'consent_refused', { n: outcome.attempts });
    return html(renderConsentPage({ pending, message: RETRY_MESSAGE }), 400);
  }

  const finish = newSecret('glf_');
  const now = Date.now();
  await registry.beginFinish(
    await sha256Hex(finish),
    outcome.request,
    outcome.tenantId,
    now + PENDING_TTL,
    now,
  );
  return html(
    renderLinkPage({
      finish,
      siteKey: challengeSiteKey(env),
      available: signInConfigured(env),
    }),
  );
}

// Serves step one and step three alike; the registry tells the pending rows apart.
export async function handleSignInEmail(
  request: Request,
  env: OAuthEnv,
  deps: SignInDeps,
): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  const pending = field(form, 'pending');
  const outcome = await requestEmailCode({ request, env, form, deps, pending });
  const typed = typedAddress(form);
  switch (outcome.kind) {
    case 'unavailable':
      return signInPage(env, pending, undefined, 400);
    case 'blocked':
      return signInPage(env, pending, BLOCKED_MESSAGE, 400, typed);
    case 'challenge':
      return signInPage(env, pending, CHALLENGE_MESSAGE, 400, typed);
    case 'address':
      return signInPage(env, pending, ADDRESS_MESSAGE, 400, typed);
    case 'limited':
      return signInPage(env, pending, LATER_MESSAGE, 429, typed);
    case 'spent':
      return signInPage(env, pending, codesSpentMessage(), 429, typed);
    case 'expired':
      return html(EXPIRED_PAGE, 400);
    case 'send_failed':
      return signInPage(env, pending, SEND_MESSAGE, 502, typed);
    case 'sent': {
      const address = formAddress(form);
      return html(renderCodePage({ pending, address }), 200, address);
    }
  }
}

export type CodeRequestOutcome =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'challenge' }
  | { readonly kind: 'address' }
  | { readonly kind: 'limited' }
  | { readonly kind: 'spent' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'send_failed' }
  | { readonly kind: 'sent' };

/**
 * Shared by sign-in and `account.ts`'s leaving leg. The order is deliberate:
 * Turnstile (while on), then the address, so a malformed one costs no limiter
 * bucket, then the caller's budget, then the registry, which spends the
 * address's daily budget only on a live pending id, then the mail.
 */
export async function requestEmailCode(params: {
  readonly request: Request;
  readonly env: Env;
  readonly form: FormData;
  readonly deps: SignInDeps;
  readonly pending: string;
}): Promise<CodeRequestOutcome> {
  const { env, form, deps } = params;
  if (!signInConfigured(env)) return { kind: 'unavailable' };

  if (turnstileCheckOn(env)) {
    // Turnstile's script adds its field to the form; without the field, the script never ran.
    if (!form.has(TURNSTILE_FIELD)) {
      await note(env, 'turnstile_missing');
      return { kind: 'blocked' };
    }
    const passed = await deps.verifier.verify(
      field(form, TURNSTILE_FIELD),
      params.request.headers.get(ADDRESS_HEADER) || undefined,
    );
    if (!passed) {
      await note(env, 'turnstile_refused');
      return { kind: 'challenge' };
    }
  }

  const address = normaliseAddress(field(form, 'email'));
  if (!isAddress(address)) return { kind: 'address' };
  // Only for an account not yet moved off its hash; without the key, such an account is not found.
  const emailHash = (env.EMAIL_HASH_KEY ?? '') === '' ? null : await emailHashOf(env, address);

  if ((await limited(env, RL_SIGNIN_IP, callerKey(params.request))) !== null) return { kind: 'limited' };

  const code = newCode();
  const now = Date.now();
  const began = await createRegistryObject(env).beginEmailCode(
    await sha256Hex(params.pending),
    address,
    emailHash,
    await sha256Hex(code),
    now + CODE_TTL,
    now,
    await sha256Hex(budgetAddress(address)),
  );
  if (began === 'limited') return { kind: 'spent' };
  if (began === 'expired') {
    await note(env, 'consent_expired');
    return { kind: 'expired' };
  }

  try {
    await deps.sender.send(address, code, began);
  } catch {
    // The vendor's text stays out of the log: it is about a request carrying an address.
    await note(env, 'code_send_failed');
    return { kind: 'send_failed' };
  }
  await note(env, 'code_sent');
  return { kind: 'sent' };
}

export async function handleSignInCode(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  const pending = field(form, 'pending');
  const address = formAddress(form);
  const offered = field(form, 'code').trim();

  // Burns no attempt, or a script could exhaust somebody's attempts with junk.
  if (!isCode(offered)) {
    return html(renderCodePage({ pending, address, message: CODE_MESSAGE }), 400, address);
  }

  let outcome;
  try {
    outcome = await createRegistryObject(env).checkEmailCode(
      await sha256Hex(pending),
      await sha256Hex(offered),
      Date.now(),
      {
        tenantId: crypto.randomUUID(),
        label: EMAIL_LABEL,
        codeDigest: unusableDigest(),
        enrolledAt: new Date().toISOString(),
        ...trialFor(env),
      },
    );
  } catch {
    // The address is on another account. Say nothing about whose.
    return html(renderCodePage({ pending, address, message: TAKEN_MESSAGE }), 409, address);
  }

  if (outcome.kind === 'expired' || outcome.kind === 'exhausted') {
    await note(
      env,
      outcome.kind === 'exhausted' ? 'code_exhausted' : 'consent_expired',
      outcome.kind === 'exhausted' ? { n: MAX_ATTEMPTS } : {},
    );
    return html(EXPIRED_PAGE, 400);
  }
  if (outcome.kind === 'retry') {
    await note(env, 'code_refused', { n: outcome.attempts });
    return html(renderCodePage({ pending, address, message: CODE_MESSAGE }), 400, address);
  }

  if (outcome.how === 'signed_up') await note(env, 'signed_up', { tenantId: outcome.tenantId });
  if (outcome.how === 'linked') await note(env, 'email_linked', { tenantId: outcome.tenantId });
  return setPage(env, outcome.request, outcome.tenantId);
}

/** From "You're set" and from the access-code page's "Continue to your assistant". */
export async function handleFinish(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(EXPIRED_PAGE, 400);
  const registry = createRegistryObject(env);
  const outcome = await registry.finish(await sha256Hex(field(form, 'pending')), Date.now());
  if (outcome.kind === 'expired') {
    await note(env, 'consent_expired');
    return html(EXPIRED_PAGE, 400);
  }
  return complete(env, outcome.request, outcome.tenantId);
}

/** "You're set" parks the decided authorization under a new one-shot id. */
async function setPage(env: OAuthEnv, request: string, tenantId: string): Promise<Response> {
  const now = Date.now();
  const parked = newSecret('glf_');
  const registry = createRegistryObject(env);
  await registry.beginFinish(await sha256Hex(parked), request, tenantId, now + PENDING_TTL, now);
  const access = await registry.access(tenantId, now, hosted(env));
  return html(renderSetPage(parked, access?.kind === 'trial' ? access.until : null));
}

// Fills `code_digest` for an account with no access code; see `NewTenant` in `registry.ts`.
function unusableDigest(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

// Every path that decides a person ends here, so grant props and events cannot drift.
async function complete(env: OAuthEnv, request: string, tenantId: string): Promise<Response> {
  const authRequest = JSON.parse(request) as AuthRequest;
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: tenantId,
    metadata: { connectedAt: new Date().toISOString() },
    scope: authRequest.scope,
    // The `/mcp` handler's `ctx.props`. The tenant id and nothing else.
    props: { tenantId },
  });

  // Written to the person's own object, not the registry, so their deletion takes it too.
  await note(env, 'consent_granted', { tenantId, clientId: authRequest.clientId });

  return Response.redirect(redirectTo, 302);
}

export { signInDeps };
