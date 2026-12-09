// Paid hosting (`rolerecord/hosting.md`): the pay and withdraw pages, Stripe's
// webhook, the daily run and its mails. The registry keeps each account's
// access; `stripe.ts` talks to Stripe. None of it runs where `hosted` is false.
//
//   /account/pay[?link=<key>]   a proved address (`account.ts` legs), or a pay link's key
//   /account/pay/confirm        -> 303 to Stripe's checkout
//   /account/withdraw           within 14 days of subscribing: refund, cancel, read-only
//   /stripe/webhook             a checkout or a subscription changed; Stripe is read back
import { handleLegPage, type LegFlow } from './account.js';
import type { OAuthEnv } from './consent.js';
import { mail, MAIL_ORIGIN, type Mail } from './mail.js';
import {
  challengeHead,
  challengeWidget,
  codePage,
  destructiveForm,
  emailInput,
  errorLine,
  expiredPage,
  field,
  formOf,
  hidden,
  html,
  page,
  SUPPORT_LINK,
} from './pages.js';
import { purgeFinished, purgeTenant } from './purge.js';
import { ENDED, PAYING, PENDING_TTL, type Access, type AccessNotice } from './registry.js';
import { newSecret, sha256Hex } from './secrets.js';
import { challengeSiteKey, resendEndpoint, signInConfigured } from './signin.js';
import {
  cancelSubscription,
  hosted,
  openCheckout,
  readSession,
  readSubscription,
  refundSubscription,
  signedByStripe,
  withdrawn,
  type StripeSubscription,
} from './stripe.js';
import { SUPPORT_NOTICE_TO } from './support.js';
import { createRegistryObject, isTenantId } from './tenants.js';
import { longDate } from './view.js';

export const PAY_ROUTE = '/account/pay';
export const PAY_EMAIL_ROUTE = '/account/pay/email';
export const PAY_CODE_ROUTE = '/account/pay/code';
export const PAY_CONFIRM_ROUTE = '/account/pay/confirm';
export const PAY_DONE_ROUTE = '/account/pay/done';
export const WITHDRAW_ROUTE = '/account/withdraw';
export const WITHDRAW_EMAIL_ROUTE = '/account/withdraw/email';
export const WITHDRAW_CODE_ROUTE = '/account/withdraw/code';
export const WITHDRAW_CONFIRM_ROUTE = '/account/withdraw/confirm';
export const STRIPE_WEBHOOK_ROUTE = '/stripe/webhook';

export const NOTICES_FROM = 'notices@rolerecord.com';

const DAY = 86_400_000;
/** H3: the right to withdraw runs this long from subscribing. */
const WITHDRAW_MS = 14 * DAY;
/** A pay link on the home card or in a tool answer, for an account with no address. */
const PAY_LINK_TTL = 7 * DAY;

const PRICE_LINE = 'USD 20 a year, VAT included. It renews each year until you cancel.';
const WITHDRAW_LINE = `You can withdraw within 14 days of subscribing and get your payment back in full, on the <a href="${WITHDRAW_ROUTE}">withdraw page</a>.`;

// --- access, for the Tenant object ---------------------------------------------

export const FULL_ACCESS: Access = { kind: 'full', until: null, renews: false, deleteAt: null, hasEmail: false };

export async function accessFor(env: Env, tenantId: string, hostedServer: boolean): Promise<Access> {
  return (await createRegistryObject(env).access(tenantId, Date.now(), hostedServer)) ?? FULL_ACCESS;
}

/** Where the account pays; one with no address gets a pay link with a key, replacing its last one. */
export async function payUrlFor(env: Env, tenantId: string, access: Access): Promise<string> {
  if (access.hasEmail) return `${MAIL_ORIGIN}${PAY_ROUTE}`;
  const now = Date.now();
  const key = newSecret('glp_');
  await createRegistryObject(env).beginPayLink(await sha256Hex(key), tenantId, now + PAY_LINK_TTL, now);
  return `${MAIL_ORIGIN}${PAY_ROUTE}?link=${key}`;
}

function nothingToPay(access: Access): boolean {
  return access.kind === 'full' || (access.kind === 'paid' && access.renews);
}

// --- pages ------------------------------------------------------------------------

interface StartParams {
  pending: string;
  siteKey: string;
  available: boolean;
  message?: string;
  address?: string;
}

function startPage(params: StartParams & { title: string; intro: string; action: string }): string {
  const siteKey = params.siteKey;
  const form = params.available
    ? `      <p>Enter the email address you sign in with. We will send you a six-digit
        code.</p>${errorLine(params.message)}
      <form method="post" action="${params.action}">
${hidden(params.pending)}
        <label for="email">Your email address</label>
        ${emailInput(params.address)}${challengeWidget(siteKey)}
        <button type="submit">Send me a code</button>
      </form>`
    : `      <p>This page is not available on this server. Write to ${SUPPORT_LINK}.</p>`;
  return page(
    params.title,
    params.available ? challengeHead(siteKey) : '',
    `      <h1>${params.title}</h1>
      <p>${params.intro}</p>
${form}`,
  );
}

function startParams(env: Env, pending: string, message?: string, address = ''): StartParams {
  return {
    pending,
    siteKey: challengeSiteKey(env),
    available: signInConfigured(env),
    address,
    ...(message === undefined ? {} : { message }),
  };
}

function plainPage(title: string, ...lines: string[]): string {
  return page(title, '', `      <h1>${title}</h1>\n${lines.map((line) => `      <p>${line}</p>`).join('\n')}`);
}

export function renderPayPage(params: StartParams): string {
  return startPage({ title: 'Pay for RoleRecord hosting', intro: `${PRICE_LINE} ${WITHDRAW_LINE}`, action: PAY_EMAIL_ROUTE, ...params });
}

export function renderWithdrawPage(params: StartParams): string {
  return startPage({
    title: 'Withdraw from RoleRecord hosting',
    intro: 'Within 14 days of subscribing you can withdraw: we refund your payment in full and cancel the subscription at once.',
    action: WITHDRAW_EMAIL_ROUTE,
    ...params,
  });
}

export function renderPayConfirmPage(pending: string, access: Access): string {
  const now =
    access.kind === 'read-only'
      ? `Your access ended on ${longDate(access.until ?? 0)}. Paying now gives it back at once.`
      : access.until === null
        ? null
        : `Your access runs until ${longDate(access.until)}. Paying now starts your paid year.`;
  return page(
    'Pay for RoleRecord hosting',
    '',
    `      <h1>Pay for RoleRecord hosting</h1>
      <p>${PRICE_LINE}</p>${now === null ? '' : `\n      <p>${now}</p>`}
      <p>Stripe takes the payment, sends your receipt and a notice before each renewal, and lets
        you cancel or change your payment details.</p>
      <p>${WITHDRAW_LINE}</p>
      <form method="post" action="${PAY_CONFIRM_ROUTE}">
${hidden(pending)}
        <button type="submit">Continue to payment</button>
      </form>`,
  );
}

export const PAY_EXPIRED_PAGE = expiredPage('That request has expired. Open the pay page again to start over.');
export const PAY_LINK_EXPIRED_PAGE = expiredPage('That pay link has expired. Ask your assistant to show your RoleRecord home for a new one.');
export const PAYMENT_UNAVAILABLE_PAGE = plainPage('Payment not available', 'The payment page could not be opened. Try again in a moment.');
export const NO_ACCOUNT_PAGE = plainPage(
  'No account',
  'No RoleRecord account uses this email address. Connect RoleRecord in your assistant first.',
);

export function renderNothingToPayPage(access: Access): string {
  return plainPage(
    'Nothing to pay',
    access.kind === 'paid' && access.until !== null
      ? `Your hosting is paid and renews on ${longDate(access.until)}.`
      : 'Your account has free hosting.',
  );
}

async function payStep(env: Env, tenantId: string | null, pending: string | null): Promise<Response> {
  if (tenantId === null) return html(NO_ACCOUNT_PAGE);
  const now = Date.now();
  const registry = createRegistryObject(env);
  const access = await registry.access(tenantId, now, true);
  if (access === null) return html(NO_ACCOUNT_PAGE);
  if (nothingToPay(access)) return html(renderNothingToPayPage(access));
  if (pending !== null) return html(renderPayConfirmPage(pending, access));
  const confirm = newSecret('glp_');
  await registry.beginLegConfirm('pay', await sha256Hex(confirm), tenantId, now + PENDING_TTL, now);
  return html(renderPayConfirmPage(confirm, access));
}

export const PAY_FLOW: LegFlow = {
  leg: 'pay',
  expiredPage: PAY_EXPIRED_PAGE,
  spent: ': once you show the account is yours, you can pay.',
  start: (env, pending, message, address) => renderPayPage(startParams(env, pending, message, address)),
  code: (params) => codePageFor(PAY_CODE_ROUTE, PAY_ROUTE, params),
  proved: (env, tenantId) => payStep(env, tenantId, null),
};

function codePageFor(action: string, start: string, params: { pending: string; message?: string }): string {
  return codePage({ action, address: null, again: `<a href="${start}">start again</a>`, ...params });
}

/** `?link=` is a pay link's key; without one, the address is proved by a code. */
export async function handlePayPage(request: Request, env: Env): Promise<Response> {
  const link = new URL(request.url).searchParams.get('link');
  if (link === null) return handleLegPage(PAY_FLOW, env);
  const target = await createRegistryObject(env).payTarget(await sha256Hex(link), Date.now());
  if (target === null) {
    return html(PAY_LINK_EXPIRED_PAGE, 400);
  }
  return payStep(env, target.tenantId, link);
}

export async function handlePayConfirm(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(PAY_EXPIRED_PAGE, 400);
  const registry = createRegistryObject(env);
  const now = Date.now();
  const target = await registry.payTarget(await sha256Hex(field(form, 'pending')), now);
  if (target === null) return html(PAY_EXPIRED_PAGE, 400);
  // The page may be an old tab: a payment since then leaves nothing to pay.
  const access = await registry.access(target.tenantId, now, true);
  if (access === null) return html(NO_ACCOUNT_PAGE);
  if (nothingToPay(access)) return html(renderNothingToPayPage(access));
  const origin = new URL(request.url).origin;
  let checkout: string;
  try {
    checkout = await openCheckout(env, {
      tenantId: target.tenantId,
      email: target.email,
      done: `${origin}${PAY_DONE_ROUTE}`,
      back: `${origin}${PAY_ROUTE}`,
    });
  } catch {
    return html(PAYMENT_UNAVAILABLE_PAGE, 502);
  }
  return new Response(null, { status: 303, headers: { location: checkout, 'cache-control': 'no-store' } });
}

export const PAID_PAGE = plainPage(
  'Thank you',
  'Your payment is through. Your assistant can save to your career record again within a minute, and Stripe mails your receipt.',
);

export function handlePayDone(): Response {
  return html(PAID_PAGE);
}

// --- withdrawing ------------------------------------------------------------------

export const WITHDRAW_EXPIRED_PAGE = expiredPage('That request has expired. Open the withdraw page again to start over.');
export const NOTHING_TO_WITHDRAW_PAGE = plainPage(
  'Nothing to withdraw',
  'This account has no subscription that started in the last 14 days. To cancel a subscription, use the link in Stripe’s receipt.',
  `Questions: ${SUPPORT_LINK}.`,
);

/** The account's subscription, while it can still be withdrawn from. */
async function withdrawable(env: Env, tenantId: string, now: number): Promise<StripeSubscription | null> {
  const id = await createRegistryObject(env).subscriptionOf(tenantId);
  if (id === null) return null;
  const subscription = await readSubscription(env, id);
  if (subscription === null || !PAYING.includes(subscription.status)) return null;
  return now - subscription.startedAt <= WITHDRAW_MS ? subscription : null;
}

export const WITHDRAW_FLOW: LegFlow = {
  leg: 'withdraw',
  expiredPage: WITHDRAW_EXPIRED_PAGE,
  spent: ': once you show the account is yours, you can withdraw.',
  start: (env, pending, message, address) => renderWithdrawPage(startParams(env, pending, message, address)),
  code: (params) => codePageFor(WITHDRAW_CODE_ROUTE, WITHDRAW_ROUTE, params),
  async proved(env, tenantId) {
    const now = Date.now();
    if (tenantId === null || (await withdrawable(env, tenantId, now)) === null) return html(NOTHING_TO_WITHDRAW_PAGE);
    const confirm = newSecret('glw_');
    await createRegistryObject(env).beginLegConfirm('withdraw', await sha256Hex(confirm), tenantId, now + PENDING_TTL, now);
    return html(renderWithdrawConfirmPage(confirm));
  },
};

export function renderWithdrawConfirmPage(pending: string): string {
  return page(
    'Withdraw',
    '',
    `      <h1>Withdraw</h1>
      <p>Choosing <strong>Withdraw</strong> refunds your payment in full and cancels your subscription now.</p>
      <p>Your career record then turns read-only: you can read and export it for 30 days, and then it is deleted
        unless you pay again.</p>
${destructiveForm(WITHDRAW_CONFIRM_ROUTE, pending, 'Withdraw', 'Keep my subscription')}`,
  );
}

export const WITHDRAW_UNFINISHED_PAGE = plainPage(
  'Not finished',
  `The refund or the cancellation could not be finished. Write to ${SUPPORT_LINK} and we finish it.`,
);

export function renderWithdrawnPage(deleteAt: number, mailed: boolean): string {
  return plainPage(
    'Withdrawn',
    `Your payment is refunded in full and your subscription is cancelled.${mailed ? ' We mailed you a confirmation.' : ''}`,
    `Your career record is read-only until ${longDate(deleteAt)}, when it is deleted. Ask your assistant to export it if you want a copy.`,
  );
}

export async function handleWithdrawConfirm(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (form === null) return html(WITHDRAW_EXPIRED_PAGE, 400);
  const registry = createRegistryObject(env);
  const now = Date.now();
  const outcome = await registry.confirmLeg('withdraw', await sha256Hex(field(form, 'pending')), now);
  if (outcome.kind === 'expired') return html(WITHDRAW_EXPIRED_PAGE, 400);
  const tenantId = outcome.tenantId;
  const subscription = tenantId === null ? null : await withdrawable(env, tenantId, now);
  if (tenantId === null || subscription === null) return html(NOTHING_TO_WITHDRAW_PAGE);
  try {
    await refundSubscription(env, subscription.id);
    await cancelSubscription(env, subscription.id);
  } catch {
    return html(WITHDRAW_UNFINISHED_PAGE, 502);
  }
  await registry.endAccessNow(tenantId, now);
  const deleteAt = (await registry.access(tenantId, now, true))?.deleteAt ?? now + 30 * DAY;
  const email = await registry.emailOf(tenantId);
  const mailed =
    email !== null &&
    (await sendMail(env, email, withdrawnMail(deleteAt)).then(
      () => true,
      () => false,
    ));
  // The Terms promise the confirmation: the operator sends it by hand.
  if (!mailed) {
    await sendMail(env, SUPPORT_NOTICE_TO, withdrawalUnconfirmedMail(tenantId)).catch(() => undefined);
  }
  return html(renderWithdrawnPage(deleteAt, mailed));
}

// --- Stripe's webhook ---------------------------------------------------------------

/**
 * The event names a checkout or a subscription; the subscription is read back
 * from Stripe and applied, so order and replays do not matter. 500 on a
 * failure, so Stripe retries.
 */
export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  const body = await request.text();
  const signed = await signedByStripe(
    env.STRIPE_WEBHOOK_SECRET ?? '',
    request.headers.get('stripe-signature'),
    body,
    Math.floor(Date.now() / 1000),
  );
  if (!signed) return new Response('signature refused\n', { status: 400 });
  let event: { type?: unknown; data?: { object?: { id?: unknown } } };
  try {
    event = JSON.parse(body) as typeof event;
  } catch {
    return new Response('unreadable\n', { status: 400 });
  }
  const id = event.data?.object?.id;
  if (typeof event.type !== 'string' || typeof id !== 'string') return new Response('ok\n');

  let subscriptionId: string | null = null;
  let checkoutTenant: string | null = null;
  if (event.type === 'checkout.session.completed') {
    const session = await readSession(env, id);
    subscriptionId = session?.subscription ?? null;
    checkoutTenant = session?.tenantId ?? null;
  } else if (event.type.startsWith('customer.subscription.')) {
    subscriptionId = id;
  }
  if (subscriptionId === null) return new Response('ok\n');
  const subscription = await readSubscription(env, subscriptionId);
  if (subscription === null) return new Response('ok\n');
  const tenantId = subscription.tenantId ?? checkoutTenant;
  if (tenantId === null || !isTenantId(tenantId)) return new Response('ok\n');

  const registry = createRegistryObject(env);
  const applied = await apply(env, tenantId, subscription, Date.now());
  // The account was deleted: nobody pays for a record that is gone.
  if (applied === null) {
    if (PAYING.includes(subscription.status)) await cancelSubscription(env, subscription.id);
    return new Response('ok\n');
  }
  if (applied.cancel !== null) await cancelSubscription(env, applied.cancel);
  if (applied.confirm !== null) {
    // Stripe sends several events per purchase at once; the key makes Resend send one mail.
    await sendMail(env, applied.confirm, confirmedMail(subscription), `confirmed-${subscription.id}`);
    await registry.confirmed(tenantId, subscription.id);
  }
  return new Response('ok\n');
}

/** Stripe's record applied; an ended one during a revoked voucher's notice is checked for a withdrawal (H6). */
async function apply(
  env: Env,
  tenantId: string,
  subscription: StripeSubscription,
  now: number,
): Promise<{ confirm: string | null; cancel: string | null } | null> {
  const registry = createRegistryObject(env);
  const refunded =
    ENDED.includes(subscription.status) && (await registry.voucherRevoked(tenantId)) && (await withdrawn(env, subscription.id));
  return registry.applySubscription(tenantId, { ...subscription, refunded }, now);
}

// --- the daily run --------------------------------------------------------------------

/**
 * H2 and H4: Stripe read back for subscriptions about to end, the payment mails
 * now due, and the deletion of accounts read-only for 30 days. Failures are
 * mailed to the operator with the accounts named; the thrown error, which the
 * platform logs, only counts them.
 */
export async function hostingDay(env: OAuthEnv, now: number): Promise<void> {
  if (!hosted(env)) return;
  const registry = createRegistryObject(env);
  const failures: string[] = [];
  const failed = (what: string, error: unknown): void => {
    failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  };
  for (const { tenantId, subId } of await registry.subscriptionsToCheck(now)) {
    try {
      const subscription = await readSubscription(env, subId);
      if (subscription !== null) await apply(env, tenantId, subscription, now);
    } catch (error) {
      failed(`reading the subscription of ${tenantId}`, error);
    }
  }
  const { notices, deletions } = await registry.accessDay(now, true);
  for (const notice of notices) {
    try {
      await sendMail(env, notice.email, noticeMail(notice));
      await registry.noticeSent(notice);
    } catch (error) {
      failed(`payment mail ${String(notice.stage)} for ${notice.tenantId}`, error);
    }
  }
  for (const tenantId of deletions) {
    try {
      const result = await purgeTenant(env, tenantId);
      if (!purgeFinished(result)) failed(`deletion of ${tenantId}`, JSON.stringify(result));
    } catch (error) {
      failed(`deletion of ${tenantId}`, error);
    }
  }
  if (failures.length === 0) return;
  await sendMail(env, SUPPORT_NOTICE_TO, dailyRunMail(now, failures)).catch(() => undefined);
  throw new Error(`rolerecord: the daily hosting run had ${String(failures.length)} failures; the operator was mailed.`);
}

// --- vouchers --------------------------------------------------------------------------

/** H6: revokes the voucher and mails the Terms' notice when access will end. */
export async function revokeVoucher(
  env: Env,
  tenantId: string,
  now: number,
): Promise<{ until: number | null; notice: 'sent' | 'failed' | 'none' } | false | null> {
  const revoked = await createRegistryObject(env).revokeVoucher(tenantId, now, hosted(env));
  if (!revoked) return revoked;
  const { email, until } = revoked;
  if (until === null || email === null) return { until, notice: 'none' };
  const sent = await sendMail(env, email, voucherEndsMail(until)).then(
    () => true,
    () => false,
  );
  // The notice runs from the mail: without it, the revoke is undone.
  if (!sent) await createRegistryObject(env).giveVoucher(tenantId);
  return { until, notice: sent ? 'sent' : 'failed' };
}

// --- mails ---------------------------------------------------------------------------

export function noticeMail(notice: Pick<AccessNotice, 'until'>): Mail {
  const date = longDate(notice.until);
  return mail(
    `Your RoleRecord access ends on ${date}`,
    `Your RoleRecord hosting ends on ${date}. To keep saving to your career record, pay USD 20 a year, VAT included:\n` +
      `${MAIL_ORIGIN}${PAY_ROUTE}\n\n` +
      `If you do not pay, your career record turns read-only on ${date}. You can still read and export it for 30 days, and then it is deleted.\n`,
  );
}

export function voucherEndsMail(until: number): Mail {
  const date = longDate(until);
  return mail(
    `Your free RoleRecord hosting ends on ${date}`,
    `We revoked your RoleRecord voucher, so your free hosting ends on ${date}. If your hosting is paid, nothing changes. If not, pay USD 20 a year, VAT included, to keep saving to your career record:\n` +
      `${MAIL_ORIGIN}${PAY_ROUTE}\n\n` +
      `Unpaid, your career record turns read-only on ${date}. You can still read and export it for 30 days, and then it is deleted.\n`,
  );
}

export function confirmedMail(subscription: Pick<StripeSubscription, 'periodEnd' | 'startedAt'>): Mail {
  return mail(
    'Your RoleRecord subscription is confirmed',
    `Thank you. Your RoleRecord hosting is paid until ${longDate(subscription.periodEnd)} and renews each year for USD 20, VAT included. ` +
      'Stripe sends your receipt and a notice before each renewal, and lets you cancel or change your payment details.\n\n' +
      `You can withdraw within 14 days, until ${longDate(subscription.startedAt + WITHDRAW_MS)}, and get your payment back in full:\n` +
      `${MAIL_ORIGIN}${WITHDRAW_ROUTE}\n`,
  );
}

/** To the operator: a withdrawal went through but its confirmation mail did not. */
export function withdrawalUnconfirmedMail(tenantId: string): Mail {
  return mail(
    'RoleRecord withdrawal not confirmed',
    `Account ${tenantId} withdrew, and its payment is refunded and its subscription cancelled, but the confirmation mail could not be sent. Send it by hand.\n`,
  );
}

/** To the operator: what the daily run could not do, account by account. */
export function dailyRunMail(now: number, failures: readonly string[]): Mail {
  return mail('RoleRecord daily run failed', `The daily hosting run of ${longDate(now)} could not finish:\n\n${failures.join('\n\n')}\n`);
}

export function withdrawnMail(deleteAt: number): Mail {
  return mail(
    'You withdrew from RoleRecord hosting',
    'Your RoleRecord subscription is cancelled and your payment is refunded in full.\n\n' +
      `Your career record is read-only now. You can read and export it until ${longDate(deleteAt)}, when it is deleted. ` +
      `To keep it, pay again:\n${MAIL_ORIGIN}${PAY_ROUTE}\n`,
  );
}

/** Throws on a failed send. */
async function sendMail(env: Env, to: string, { subject, text, html: body }: Mail, idempotencyKey?: string): Promise<void> {
  const response = await fetch(resendEndpoint(env), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY ?? ''}`,
      'content-type': 'application/json',
      ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
    },
    body: JSON.stringify({ from: NOTICES_FROM, to: [to], subject, text, html: body }),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`rolerecord: a mail could not be sent (${String(response.status)}).`);
}
