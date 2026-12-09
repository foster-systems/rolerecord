// Stripe, for hosted RoleRecord (`rolerecord/hosting.md` H3): Stripe Managed
// Payments sells the yearly subscription, renews it, sends its renewal notices
// and lets the person cancel or change payment details. The Worker opens a
// checkout, reads subscriptions back, cancels and refunds on a withdrawal.
//
// A webhook body only says what changed: the Worker reads the subscription from
// Stripe, so the order of events and replays cannot matter, and the account
// comes from Stripe's record of what the checkout was for.
import { digestsMatch } from './secrets.js';
import { hmacHex } from './signin.js';
import { TRIAL_MS, type Subscription } from './registry.js';

const STRIPE_API = 'https://api.stripe.com/v1';
/** Managed Payments is a plain Checkout field from this version on. */
const STRIPE_VERSION = '2026-04-22.dahlia';

/** H3: USD 20 a year, taxes included. Checkout uses the active price that matches. */
export const PRICE = { amount: 2000, currency: 'usd', interval: 'year', taxBehavior: 'inclusive' } as const;

/** Stripe's own libraries allow five minutes. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

/** H1: a new account's trial, where payments are on; elsewhere none, which is full access. */
export function trialFor(env: Env): { accessUntil?: number } {
  return hosted(env) ? { accessUntil: Date.now() + TRIAL_MS } : {};
}

/** Payments are configured: trial, payment and the deletion of unpaid accounts apply (H5.3). */
export function hosted(env: Env): boolean {
  return (env.STRIPE_API_KEY ?? '') !== '';
}

/** A subscription as the Worker reads it, with what the checkout put on it. */
export interface StripeSubscription extends Subscription {
  readonly tenantId: string | null;
  /** ms. */
  readonly startedAt: number;
}

interface SubscriptionBody {
  id: string;
  status: string;
  start_date: number;
  metadata?: Record<string, string>;
  cancel_at?: number | null;
  cancel_at_period_end?: boolean;
  current_period_end?: number;
  items?: { data?: { current_period_end?: number }[] };
  latest_invoice?: {
    payments?: { data: { status: string; amount_paid?: number; payment: { payment_intent?: string } }[] };
  } | null;
}

async function call(env: Env, method: string, path: string, form?: Record<string, string>, idempotencyKey?: string): Promise<Response> {
  return fetch(`${env.STRIPE_API_BASE || STRIPE_API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.STRIPE_API_KEY ?? ''}`,
      'stripe-version': STRIPE_VERSION,
      ...(form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
      ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
    },
    ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
  });
}

async function json<T>(env: Env, method: string, path: string, what: string, form?: Record<string, string>): Promise<T> {
  const response = await call(env, method, path, form);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`rolerecord: Stripe answered ${String(response.status)} to ${what}.`);
  }
  return (await response.json()) as T;
}

/** `null` when Stripe has no such subscription. */
export async function readSubscription(env: Env, id: string): Promise<StripeSubscription | null> {
  const response = await call(env, 'GET', `/subscriptions/${encodeURIComponent(id)}?expand[]=latest_invoice.payments`);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`rolerecord: Stripe answered ${String(response.status)} to reading a subscription.`);
  }
  const body = (await response.json()) as SubscriptionBody;
  const periodEnd = body.items?.data?.[0]?.current_period_end ?? body.current_period_end ?? body.start_date;
  return {
    id: body.id,
    status: body.status,
    periodEnd: periodEnd * 1000,
    renews: body.cancel_at_period_end !== true && (body.cancel_at ?? null) === null,
    tenantId: body.metadata?.['tenant'] ?? null,
    startedAt: body.start_date * 1000,
  };
}

function paidPayment(subscription: SubscriptionBody): { intent: string; amount: number | undefined } | undefined {
  const paid = subscription.latest_invoice?.payments?.data.find((one) => one.status === 'paid');
  const intent = paid?.payment.payment_intent;
  return intent === undefined ? undefined : { intent, amount: paid?.amount_paid };
}

/** H3's withdrawal, on the page or by support in Stripe: the paid invoice refunded in full. */
export async function withdrawn(env: Env, id: string): Promise<boolean> {
  const paid = paidPayment(await readExpanded(env, id));
  if (paid?.amount === undefined) return false;
  const refunds = await json<{ data: { amount: number; status: string }[] }>(
    env,
    'GET',
    `/refunds?payment_intent=${encodeURIComponent(paid.intent)}&limit=100`,
    'reading refunds',
  );
  const refunded = refunds.data.filter((one) => one.status === 'succeeded').reduce((sum, one) => sum + one.amount, 0);
  return refunded >= paid.amount;
}

function readExpanded(env: Env, id: string): Promise<SubscriptionBody> {
  return json<SubscriptionBody>(
    env,
    'GET',
    `/subscriptions/${encodeURIComponent(id)}?expand[]=latest_invoice.payments`,
    'reading a subscription',
  );
}

/** The checkout session's subscription and the account it was opened for. */
export async function readSession(env: Env, id: string): Promise<{ subscription: string | null; tenantId: string | null } | null> {
  const response = await call(env, 'GET', `/checkout/sessions/${encodeURIComponent(id)}`);
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`rolerecord: Stripe answered ${String(response.status)} to reading a checkout.`);
  }
  const body = (await response.json()) as { subscription?: string | { id: string } | null; client_reference_id?: string | null };
  const subscription = body.subscription ?? null;
  return {
    subscription: typeof subscription === 'string' || subscription === null ? subscription : subscription.id,
    tenantId: body.client_reference_id ?? null,
  };
}

/** The hosted checkout's URL for one account's yearly subscription. */
export async function openCheckout(
  env: Env,
  request: { tenantId: string; email: string | null; done: string; back: string },
): Promise<string> {
  const prices = await json<{ data: { id: string; unit_amount?: number | null; currency?: string; recurring?: { interval?: string } | null; tax_behavior?: string }[] }>(
    env,
    'GET',
    `/prices?active=true&type=recurring&currency=${PRICE.currency}&limit=100`,
    'reading the prices',
  );
  const price = prices.data.find(
    (one) =>
      one.unit_amount === PRICE.amount &&
      one.currency === PRICE.currency &&
      one.recurring?.interval === PRICE.interval &&
      one.tax_behavior === PRICE.taxBehavior,
  );
  if (price === undefined) throw new Error('rolerecord: Stripe has no active yearly price of USD 20, taxes included.');
  const session = await json<{ url: string }>(env, 'POST', '/checkout/sessions', 'opening a checkout', {
    mode: 'subscription',
    'line_items[0][price]': price.id,
    'line_items[0][quantity]': '1',
    'managed_payments[enabled]': 'true',
    client_reference_id: request.tenantId,
    'subscription_data[metadata][tenant]': request.tenantId,
    success_url: request.done,
    cancel_url: request.back,
    ...(request.email === null ? {} : { customer_email: request.email }),
  });
  return session.url;
}

/** Ends it now, without a refund. */
export async function cancelSubscription(env: Env, id: string): Promise<void> {
  await json(env, 'DELETE', `/subscriptions/${encodeURIComponent(id)}`, 'cancelling a subscription');
}

/** Refunds the subscription's latest paid invoice in full; a payment refunded already counts as done. */
export async function refundSubscription(env: Env, id: string): Promise<void> {
  const intent = paidPayment(await readExpanded(env, id))?.intent;
  if (intent === undefined) throw new Error('rolerecord: the subscription has no paid invoice to refund.');
  const response = await call(env, 'POST', '/refunds', { payment_intent: intent }, `refund-${intent}`);
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const body = (await response.json().catch(() => ({}))) as { error?: { code?: string } };
  if (body.error?.code === 'charge_already_refunded') return;
  throw new Error(`rolerecord: Stripe answered ${String(response.status)} to refunding.`);
}

/**
 * `Stripe-Signature: t=<seconds>,v1=<hex>[,v1=…]`, HMAC-SHA256 of `<t>.<body>`
 * under the endpoint's secret. https://docs.stripe.com/webhooks#verify-manually
 */
export async function signedByStripe(secret: string, header: string | null, body: string, nowSeconds: number): Promise<boolean> {
  if (secret === '' || header === null) return false;
  let at = '';
  const offered: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.split('=', 2);
    if (key === 't' && value !== undefined) at = value;
    if (key === 'v1' && value !== undefined) offered.push(value);
  }
  if (!/^\d+$/.test(at) || Math.abs(nowSeconds - Number(at)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${at}.${body}`);
  return offered.some((one) => digestsMatch(one, expected));
}
