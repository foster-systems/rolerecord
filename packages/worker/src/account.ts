// The account pages that prove an address by a mailed code (a `Leg`): deleting
// the account here, paying and withdrawing in `hosting.ts`. Pages, never tools,
// so the person presses the button. Step 2 is `requestEmailCode`.
//
//   1. `GET  /account/<leg>`         an address, and Turnstile (while on).
//   2. `POST /account/<leg>/email`   -> the six digits that were just sent.
//   3. `POST /account/<leg>/code`    -> the leg's confirm step (`LegFlow.proved`).
//   4. `POST /account/<leg>/confirm` -> the leg's own handler.
//
// - A wrong or expired code does nothing; the registry settles the account
//   atomically, and the confirm page holds a one-shot secret, not an id.
// - Deleting: an address with no account sees the same pages, so they reveal
//   nothing about enrolment. Only a failed purge leg draws a different last page.
// - No URL carries an address; only step one, refused, shows the typed one again.
import { requestEmailCode, type OAuthEnv } from './consent.js';
import { note } from './events.js';
import {
  CODE_MESSAGE,
  ADDRESS_MESSAGE,
  BLOCKED_MESSAGE,
  CHALLENGE_MESSAGE,
  challengeHead,
  codePage,
  destructiveForm,
  challengeWidget,
  emailInput,
  errorLine,
  expiredPage,
  field,
  formOf,
  hidden,
  html,
  codesSpentMessage,
  LATER_MESSAGE,
  page,
  SEND_MESSAGE,
  stepOne,
  typedAddress,
  SUPPORT_LINK,
} from './pages.js';
import { purgeFinished, purgeTenant } from './purge.js';
import { MAX_ATTEMPTS, PENDING_TTL, type Leg } from './registry.js';
import { newSecret, sha256Hex } from './secrets.js';
import { challengeSiteKey, isCode, signInConfigured, type SignInDeps } from './signin.js';
import { createRegistryObject } from './tenants.js';

export const DELETE_ROUTE = '/account/delete';
export const DELETE_EMAIL_ROUTE = '/account/delete/email';
export const DELETE_CODE_ROUTE = '/account/delete/code';
export const DELETE_CONFIRM_ROUTE = '/account/delete/confirm';

export const LEAVE_EXPIRED_PAGE = expiredPage('That request has expired. Open the delete page again to start over.');

// `siteKey` is `''` while Turnstile is off: no widget, no script.
export function renderLeavePage(params: {
  pending: string;
  siteKey: string;
  available: boolean;
  message?: string;
  address?: string;
}): string {
  const form = params.available
    ? `      <p>Enter the email address you sign in with. We will send you a six-digit
        code.</p>${errorLine(params.message)}
      <form method="post" action="${DELETE_EMAIL_ROUTE}">
${hidden(params.pending)}
        <label for="email">Your email address</label>
        ${emailInput(params.address)}${challengeWidget(params.siteKey)}
        <button type="submit">Send me a code</button>
      </form>
      <p class="note">Ask your assistant to export your career first if you want
        to keep a copy of it.</p>`
    : `      <p>Deleting your account from this page is not available on this server.
        Write to ${SUPPORT_LINK} and ask for your account to be
        deleted.</p>${errorLine(params.message)}`;
  return page(
    'Delete your RoleRecord account',
    params.available ? challengeHead(params.siteKey) : '',
    `      <h1>Delete your RoleRecord account</h1>
${form}`,
  );
}

export function renderLeaveCodePage(params: { pending: string; message?: string }): string {
  return codePage({ action: DELETE_CODE_ROUTE, address: null, again: `<a href="${DELETE_ROUTE}">start again</a>`, ...params });
}

// Said before the choice and after it. The thirty days must match `docs/legal/privacy.md`.
const OUTLIVES = `      <p>Your record outlives this only in the platform's thirty days of
        point-in-time history for the storage it was in. Mail you sent us and
        our mail log stay for a time; the privacy policy says how long.</p>`;

// Lists `purge.ts`'s legs. Same page whether or not the address has an account.
export function renderLeaveConfirmPage(params: { pending: string }): string {
  return page(
    'Delete everything',
    '',
    `      <h1>Delete everything</h1>
      <p>Choosing <strong>Delete everything</strong> takes all of this away now:</p>
      <ul>
        <li>Your career record, and every kept version of it.</li>
        <li>Your account, and the sign-in that reaches it.</li>
        <li>Your assistant's connection to it, which stops working straight away.</li>
        <li>Every daily copy of your career record.</li>
        <li>The record of when you connected and which actions your assistant ran.</li>
      </ul>
${OUTLIVES}
      <p>Ask your assistant to export your career first if you want to keep a copy.</p>
${destructiveForm(DELETE_CONFIRM_ROUTE, params.pending, 'Delete everything', 'Keep my account')}`,
  );
}

export function renderLeftPage(): string {
  return page(
    'Deleted',
    '',
    `      <h1>Deleted</h1>
      <p>No account, career record or daily copy is left for this email address.
        Remove the RoleRecord connector from your assistant.</p>
${OUTLIVES}`,
  );
}

// The account is gone but tokens or daily copies are not; never say "gone" here.
export function renderUnfinishedPage(): string {
  return page(
    'Finish deleting your account',
    '',
    `      <h1>Finish deleting your account</h1>
      <p>Your career record and your account are gone. Some connections from your
        assistant and some daily copies of your career record are still there.</p>
      <p>Write to ${SUPPORT_LINK} and ask for the rest to be deleted. Remove
        the RoleRecord connector from your assistant.</p>
      <p>The platform also keeps up to thirty days of point-in-time history
        for the storage your record was in.</p>`,
  );
}

/** What differs between the legs; `account.ts` runs steps 1 to 3 for each. */
export interface LegFlow {
  readonly leg: Leg;
  readonly expiredPage: string;
  /** Appended to the message when the address has spent its codes for the day. */
  readonly spent: string;
  /** Step 1's page, the form posting to `/account/<leg>/email`. */
  /** `address`: the one a refused request typed, shown again; `''` for none. */
  start(env: Env, pending: string, message?: string, address?: string): string;
  code(params: { pending: string; message?: string }): string;
  /** Step 3: the address is proved; `tenantId` is its account, or null. */
  proved(env: Env, tenantId: string | null): Promise<Response>;
}

export const DELETE_FLOW: LegFlow = {
  leg: 'delete',
  expiredPage: LEAVE_EXPIRED_PAGE,
  spent: ': once you show the account is yours, we delete it.',
  start: (env, pending, message, address = '') =>
    renderLeavePage({
      pending,
      siteKey: challengeSiteKey(env),
      available: signInConfigured(env),
      address,
      ...(message === undefined ? {} : { message }),
    }),
  code: renderLeaveCodePage,
  async proved(env, tenantId) {
    const confirm = newSecret('glx_');
    const now = Date.now();
    await createRegistryObject(env).beginLegConfirm('delete', await sha256Hex(confirm), tenantId, now + PENDING_TTL, now);
    return html(renderLeaveConfirmPage({ pending: confirm }));
  },
};

// The registry keeps only the pending id's digest. No row when no code can be sent.
export async function handleLegPage(flow: LegFlow, env: Env): Promise<Response> {
  if (!signInConfigured(env)) return html(flow.start(env, ''));
  const pending = newSecret('gld_');
  const now = Date.now();
  await createRegistryObject(env).beginLeg(flow.leg, await sha256Hex(pending), now + PENDING_TTL, now);
  return html(flow.start(env, pending));
}

export async function handleLegEmail(
  flow: LegFlow,
  request: Request,
  env: OAuthEnv,
  deps: SignInDeps,
): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(flow.expiredPage, 400);
  const pending = field(form, 'pending');

  const outcome = await requestEmailCode({ request, env, form, deps, pending });
  const typed = typedAddress(form);
  const again = (message: string, status: number): Response =>
    stepOne(flow.start(env, pending, message, typed), status, typed);
  switch (outcome.kind) {
    case 'unavailable':
      return html(flow.start(env, pending), 400);
    case 'blocked':
      return again(BLOCKED_MESSAGE, 400);
    case 'challenge':
      return again(CHALLENGE_MESSAGE, 400);
    case 'address':
      return again(ADDRESS_MESSAGE, 400);
    case 'limited':
      return again(LATER_MESSAGE, 429);
    case 'spent':
      return again(codesSpentMessage(flow.spent), 429);
    case 'expired':
      return html(flow.expiredPage, 400);
    case 'send_failed':
      return again(SEND_MESSAGE, 502);
    case 'sent':
      return html(flow.code({ pending }));
  }
}

// Nothing is done here; the settled account goes to the leg's confirm step.
export async function handleLegCode(flow: LegFlow, request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(flow.expiredPage, 400);
  const pending = field(form, 'pending');
  const offered = field(form, 'code').trim();

  // Junk is not counted as a guess, so a script cannot exhaust someone's attempts.
  if (!isCode(offered)) {
    return html(flow.code({ pending, message: CODE_MESSAGE }), 400);
  }

  const outcome = await createRegistryObject(env).checkLegCode(
    flow.leg,
    await sha256Hex(pending),
    await sha256Hex(offered),
    Date.now(),
  );

  if (outcome.kind === 'expired' || outcome.kind === 'exhausted') {
    await note(
      env,
      outcome.kind === 'exhausted' ? 'code_exhausted' : 'consent_expired',
      outcome.kind === 'exhausted' ? { n: MAX_ATTEMPTS } : {},
    );
    return html(flow.expiredPage, 400);
  }
  if (outcome.kind === 'retry') {
    await note(env, 'code_refused', { n: outcome.attempts });
    return html(flow.code({ pending, message: CODE_MESSAGE }), 400);
  }
  return flow.proved(env, outcome.tenantId);
}

// Deletes only the id the registry settled at step three, never one from the request.
export async function handleDeleteConfirm(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(LEAVE_EXPIRED_PAGE, 400);
  const outcome = await createRegistryObject(env).confirmLeg(
    'delete',
    await sha256Hex(field(form, 'pending')),
    Date.now(),
  );
  if (outcome.kind === 'expired') {
    await note(env, 'consent_expired');
    return html(LEAVE_EXPIRED_PAGE, 400);
  }
  if (outcome.tenantId !== null && !purgeFinished(await purgeTenant(env, outcome.tenantId))) {
    return html(renderUnfinishedPage());
  }
  return html(renderLeftPage());
}
