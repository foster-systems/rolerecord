// Acceptance tests for RoleRecord hosting, trial, payment, read-only/deletion,
// self-hosting toggle, vouchers, and legacy support mail (H1.1, H1.2, H2.1-H2.3,
// H3.1, H3.3-H3.6, H4.2, H4.3, H5.3, H6.2, H6.3, X4.4).
import {
  abortAllDurableObjects,
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { hmacHex, RESEND_ENDPOINT, TURNSTILE_FIELD } from '../src/signin.js';
import { SUPPORT_HOOK_ROUTE, SUPPORT_NOTICE_TO } from '../src/support.js';
import { longDate } from '../src/view.js';
import {
  admin,
  anAddress,
  authorizePage,
  bucketKeys,
  buildTestDocument,
  call,
  callAs,
  closeClients,
  connectOverHttp,
  dumpVia,
  enrol,
  freshRuntime,
  inRegistry,
  isErrorOf,
  MCP_URL,
  pendingIn,
  pkce,
  postForm,
  postSignInCode,
  postSignInEmail,
  readDump,
  registerClient,
  registryStub,
  sender,
  signInByEmail,
  storeTables,
  tenantForAddress,
  textOf,
  throughSetPage,
  tokenRequest,
  TURNSTILE_TOKEN,
  useEnv,
  workerFetch,
} from './harness.js';

const DAY = 86_400_000;
const STRIPE_API_KEY = 'sk_test_rolerecord_stub';
const STRIPE_WEBHOOK_SECRET = 'whsec_test_rolerecord_stub';
const HOSTED_ENV: Readonly<Record<string, unknown>> = {
  STRIPE_API_KEY,
  STRIPE_WEBHOOK_SECRET,
};
const SELF_HOSTED_ENV: Readonly<Record<string, unknown>> = {
  STRIPE_API_KEY: '',
  STRIPE_WEBHOOK_SECRET: '',
};

interface StripeCall {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly params: Record<string, string>;
}

interface SentMail {
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly headers?: Record<string, string>;
}

interface StubSubscription {
  id: string;
  status: string;
  tenantId: string;
  startedAt: number;
  paidUntil: number;
  endsAt: number | null;
  cancelAtPeriodEnd: boolean;
  paymentIntent: string;
}

const realFetch = globalThis.fetch;
let stripeCalls: StripeCall[] = [];
let sentMails: SentMail[] = [];
let subscriptions = new Map<string, StubSubscription>();
let checkoutSessions = new Map<string, { id: string; tenantId: string; subscription: string | null }>();
let refunds = new Map<string, { amount: number; status: string }[]>();
let seq = 0;

function putSubscription(input: {
  id: string;
  tenantId: string;
  status?: string;
  startedAt?: number;
  paidUntil?: number;
  endsAt?: number | null;
  cancelAtPeriodEnd?: boolean;
  paymentIntent?: string;
}): StubSubscription {
  const now = Date.now();
  const sub: StubSubscription = {
    id: input.id,
    status: input.status ?? 'active',
    tenantId: input.tenantId,
    startedAt: input.startedAt ?? now,
    paidUntil: input.paidUntil ?? now + 365 * DAY,
    endsAt: input.endsAt ?? null,
    cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? (input.endsAt !== undefined && input.endsAt !== null),
    paymentIntent: input.paymentIntent ?? `pi_${input.id}`,
  };
  subscriptions.set(sub.id, sub);
  return sub;
}

function serializeSubscription(sub: StubSubscription): Record<string, unknown> {
  return {
    id: sub.id,
    object: 'subscription',
    status: sub.status,
    start_date: Math.floor(sub.startedAt / 1000),
    metadata: { tenant: sub.tenantId },
    cancel_at: sub.endsAt === null ? null : Math.floor(sub.endsAt / 1000),
    cancel_at_period_end: sub.cancelAtPeriodEnd,
    items: {
      data: [
        {
          current_period_end: Math.floor(sub.paidUntil / 1000),
          price: {
            id: 'price_rolerecord_yearly',
            unit_amount: 2000,
            currency: 'usd',
            recurring: { interval: 'year' },
            tax_behavior: 'inclusive',
          },
        },
      ],
    },
    latest_invoice: {
      id: `in_${sub.id}`,
      payment_intent: sub.paymentIntent,
      payments: {
        data: [{ status: 'paid', amount_paid: 2000, payment: { payment_intent: sub.paymentIntent } }],
      },
    },
  };
}

/** A refund on the payment, as Stripe's dashboard or the withdraw page makes one. */
function refund(intent: string, amount: number, status = 'succeeded'): void {
  refunds.set(intent, [...(refunds.get(intent) ?? []), { amount, status }]);
}

function installFetchStub(): void {
  stripeCalls = [];
  sentMails = [];
  subscriptions = new Map();
  checkoutSessions = new Map();
  refunds = new Map();
  seq = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    const bodyText = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();

    if (request.url === RESEND_ENDPOINT && request.method === 'POST') {
      const payload = JSON.parse(bodyText) as {
        from?: string;
        to?: string[];
        subject?: string;
        text?: string;
        html?: string;
        headers?: Record<string, string>;
      };
      sentMails.push({
        from: payload.from ?? '',
        to: payload.to ?? [],
        subject: payload.subject ?? '',
        text: payload.text ?? '',
        html: payload.html ?? '',
        ...(payload.headers === undefined ? {} : { headers: payload.headers }),
      });
      return Response.json({ id: `mail_${String(++seq)}` });
    }

    if (url.origin === 'https://api.stripe.com' && url.pathname.startsWith('/v1/')) {
      const path = url.pathname.slice('/v1'.length);
      const params =
        request.method === 'POST' ? Object.fromEntries(new URLSearchParams(bodyText).entries()) : {};
      stripeCalls.push({ method: request.method, path, query: url.search, params });

      if (request.method === 'GET' && path === '/prices') {
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'price_rolerecord_yearly',
              active: true,
              currency: 'usd',
              unit_amount: 2000,
              recurring: { interval: 'year' },
              tax_behavior: 'inclusive',
            },
          ],
        });
      }

      if (request.method === 'POST' && path === '/checkout/sessions') {
        const id = `cs_test_${String(++seq)}`;
        checkoutSessions.set(id, {
          id,
          tenantId: params['client_reference_id'] ?? '',
          subscription: null,
        });
        return Response.json({
          id,
          object: 'checkout.session',
          url: `https://checkout.stripe.com/c/pay/${id}`,
          client_reference_id: params['client_reference_id'] ?? null,
        });
      }

      const sessionMatch = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
      if (request.method === 'GET' && sessionMatch?.[1] !== undefined) {
        const found = checkoutSessions.get(decodeURIComponent(sessionMatch[1]));
        if (found === undefined) return Response.json({ error: { message: 'not found' } }, { status: 404 });
        return Response.json({
          id: found.id,
          object: 'checkout.session',
          client_reference_id: found.tenantId,
          subscription: found.subscription,
        });
      }

      const subMatch = /^\/subscriptions\/([^/]+)$/.exec(path);
      if (subMatch?.[1] !== undefined) {
        const found = subscriptions.get(decodeURIComponent(subMatch[1]));
        if (found === undefined) return Response.json({ error: { message: 'not found' } }, { status: 404 });
        if (request.method === 'GET') return Response.json(serializeSubscription(found));
        if (request.method === 'DELETE') {
          found.status = 'canceled';
          return Response.json(serializeSubscription(found));
        }
      }

      if (request.method === 'GET' && path === '/refunds') {
        return Response.json({ object: 'list', data: refunds.get(url.searchParams.get('payment_intent') ?? '') ?? [] });
      }

      if (request.method === 'POST' && path === '/refunds') {
        refund(params['payment_intent'] ?? '', 2000);
        return Response.json({
          id: `re_test_${String(++seq)}`,
          status: 'succeeded',
          payment_intent: params['payment_intent'] ?? '',
        });
      }

      return Response.json({ error: { message: `unhandled stripe ${request.method} ${path}` } }, { status: 404 });
    }

    throw new Error(`unexpected outbound fetch in test: ${request.method} ${request.url}`);
  }) as typeof fetch;
}

beforeEach(async () => {
  await freshRuntime();
  useEnv(HOSTED_ENV);
  installFetchStub();
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await closeClients();
});

async function runDay(at: number, envOverrides: Readonly<Record<string, unknown>> = HOSTED_ENV): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(
    createScheduledController({ scheduledTime: at, cron: '0 4 * * *' }),
    { ...env, ...envOverrides } as unknown as Env,
  );
  await waitOnExecutionContext(ctx);
}

async function postStripeEvent(
  event: { type: string; object: Record<string, unknown> },
  secret = STRIPE_WEBHOOK_SECRET,
): Promise<Response> {
  const body = JSON.stringify({
    id: `evt_test_${String(++seq)}`,
    object: 'event',
    type: event.type,
    created: Math.floor(Date.now() / 1000),
    data: { object: event.object },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = await hmacHex(secret, `${String(ts)}.${body}`);
  return call('/stripe/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${String(ts)},v1=${sig}` },
    body,
  });
}

async function activateSubscription(
  tenantId: string,
  options: {
    id?: string;
    status?: string;
    startedAt?: number;
    paidUntil?: number;
    endsAt?: number | null;
    cancelAtPeriodEnd?: boolean;
    paymentIntent?: string;
  } = {},
): Promise<StubSubscription> {
  const sub = putSubscription({
    id: options.id ?? `sub_${tenantId.slice(0, 8)}_${String(++seq)}`,
    tenantId,
    ...options,
  });
  const response = await postStripeEvent({
    type: 'customer.subscription.updated',
    object: { id: sub.id, object: 'subscription' },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return sub;
}

async function saveRecord(client: Client, note = 'update'): Promise<unknown> {
  const read = await client.callTool({ name: 'get_career_record', arguments: {} });
  const version = isErrorOf(read) ? 0 : (JSON.parse(textOf(read)) as { version: number }).version;
  return client.callTool({
    name: 'save_career_record',
    arguments: {
      baseVersion: version,
      note,
      changes: [{ path: 'skills', value: ['TypeScript'] }],
    },
  });
}

function humanDateVariants(ms: number): string[] {
  const dates = [new Date(ms), new Date(ms - 60_000), new Date(ms + 60_000)];
  return dates.flatMap((d) => [
    d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
    d.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
    d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }),
  ]);
}

function hasHumanDate(text: string, ms: number): boolean {
  return humanDateVariants(ms).some((variant) => text.includes(variant));
}

function mailsTo(address: string): SentMail[] {
  return sentMails.filter((m) => m.to.includes(address));
}

function paymentMailsTo(address: string): SentMail[] {
  return mailsTo(address).filter(
    (m) =>
      /\/account\/pay/i.test(`${m.text}\n${m.html}`) &&
      !/withdraw|refund|cancel|confirmed/i.test(m.subject),
  );
}

async function createTrialPerson(prefix = 'trial'): Promise<{
  address: string;
  tenantId: string;
  client: Client;
  accessToken: string;
  refreshToken: string;
  createdAt: number;
}> {
  const address = anAddress(prefix);
  const createdAt = Date.now();
  const conn = await signInByEmail(address);
  const tenantId = (await tenantForAddress(address)) ?? '';
  expect(tenantId).not.toBe('');
  const client = await connectOverHttp(conn.accessToken);
  return {
    address,
    tenantId,
    client,
    accessToken: conn.accessToken,
    refreshToken: conn.refreshToken,
    createdAt,
  };
}

async function postJsonAdmin(path: string, payload: unknown): Promise<Response> {
  return admin(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

describe('RoleRecord hosting, trial, billing, self-hosting and vouchers', () => {
  it('[story:H1.1] first sign-in starts a 14-day trial with no payment details and an account gets only one trial', async () => {
    const address = anAddress('h11');
    const client = await registerClient();
    const { verifier, challenge } = await pkce();
    const start = Date.now();

    const auth = await authorizePage({ clientId: client.clientId, challenge });
    expect(auth.status).toBe(200);
    expect(auth.html).not.toMatch(/card number|credit card|cvv|stripe\.com\/checkout/i);

    const sent = await postSignInEmail(auth.pending ?? '', address);
    expect(sent.status).toBe(200);
    const codePage = await sent.text();
    const code = sender.codeFor(address);
    expect(code).not.toBeNull();

    const setResp = await postSignInCode(pendingIn(codePage) ?? '', code ?? '', codePage);
    expect(setResp.status).toBe(200);
    const finished = await throughSetPage(setResp);
    expect(finished.status).toBe(302);
    expect(stripeCalls).toHaveLength(0);

    const authCode = new URL(finished.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const { status, body } = await tokenRequest({
      grant_type: 'authorization_code',
      code: authCode,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      client_id: client.clientId,
      ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }),
      code_verifier: verifier,
    });
    expect(status).toBe(200);
    const mcp = await connectOverHttp(String(body['access_token']));

    // Day 13: still in trial, writes succeed
    await runDay(start + 13 * DAY);
    expect(isErrorOf(await saveRecord(mcp, 'day 13'))).toBe(false);

    // Past day 14: trial ends, writes refused
    await runDay(start + 14 * DAY + 60_000);
    expect(isErrorOf(await saveRecord(mcp, 'day 15'))).toBe(true);

    // Signing in again with the same account does NOT start a second trial
    callAs();
    const secondConn = await signInByEmail(address);
    const mcp2 = await connectOverHttp(secondConn.accessToken);
    expect(isErrorOf(await saveRecord(mcp2, 'second sign-in'))).toBe(true);
  });

  it('[story:H1.2] during the 14-day trial every tool and view works as for a paid account', async () => {
    const { client, createdAt } = await createTrialPerson('h12');

    const home = await client.callTool({ name: 'show_career_home', arguments: {} });
    expect(isErrorOf(home), textOf(home)).toBe(false);

    const schema = await client.callTool({ name: 'get_career_schema', arguments: {} });
    expect(isErrorOf(schema), textOf(schema)).toBe(false);

    const initialRead = await client.callTool({ name: 'get_career_record', arguments: {} });
    expect(isErrorOf(initialRead), textOf(initialRead)).toBe(false);

    const checked = await client.callTool({
      name: 'check_career_record',
      arguments: { record: buildTestDocument() },
    });
    expect(isErrorOf(checked), textOf(checked)).toBe(false);

    const saved1 = await client.callTool({
      name: 'save_career_record',
      arguments: {
        baseVersion: 0,
        note: 'first',
        changes: [
          { path: 'header', value: buildTestDocument().header },
          { path: 'roles', value: buildTestDocument().roles },
          { path: 'skills', value: ['TypeScript'] },
        ],
      },
    });
    expect(isErrorOf(saved1), textOf(saved1)).toBe(false);

    const saved2 = await saveRecord(client, 'second');
    expect(isErrorOf(saved2), textOf(saved2)).toBe(false);

    const shown = await client.callTool({ name: 'show_career_record', arguments: {} });
    expect(isErrorOf(shown), textOf(shown)).toBe(false);
    const shownStructured = (shown as { structuredContent?: { editable?: boolean; page?: string } }).structuredContent;
    expect(shownStructured?.editable).not.toBe(false);

    const versions = await client.callTool({ name: 'list_career_versions', arguments: {} });
    expect(isErrorOf(versions), textOf(versions)).toBe(false);

    const restored = await client.callTool({ name: 'restore_career_version', arguments: { version: 1 } });
    expect(isErrorOf(restored), textOf(restored)).toBe(false);

    const exported = await client.callTool({ name: 'export_career_record', arguments: {} });
    expect(isErrorOf(exported), textOf(exported)).toBe(false);
    const exportResource = (exported as { content?: { type: string; resource?: { text?: string } }[] }).content?.find(
      (p) => p.type === 'resource',
    )?.resource?.text;
    expect(exportResource).toBeDefined();

    const imported = await client.callTool({
      name: 'import_career_record',
      arguments: { export: JSON.parse(exportResource ?? '{}') },
    });
    expect(isErrorOf(imported), textOf(imported)).toBe(false);

    const resources = await client.listResources();
    expect(resources.resources).toHaveLength(3);
    for (const res of resources.resources) {
      const content = await client.readResource({ uri: res.uri });
      expect(content.contents.length).toBeGreaterThan(0);
    }

    // Confirm this really was a 14-day trial (ends after day 14) rather than unrestricted free mode
    await runDay(createdAt + 14 * DAY + 60_000);
    expect(isErrorOf(await saveRecord(client, 'after trial'))).toBe(true);
  });

  it('[story:H2.1] 7 days before access ends (trial day 7 or cancelled paid year), email gets a payment email with pay link and end date', async () => {
    // 1. Trial day 7 (7 days before 14-day trial ends)
    const trial = await createTrialPerson('h21-trial');
    const trialEnd = trial.createdAt + 14 * DAY;

    await runDay(trial.createdAt + 6 * DAY);
    expect(paymentMailsTo(trial.address)).toHaveLength(0);

    await runDay(trial.createdAt + 7 * DAY + 60_000);
    const trialMails = paymentMailsTo(trial.address);
    expect(trialMails).toHaveLength(1);
    const firstMail = trialMails[0]!;
    expect(`${firstMail.text}\n${firstMail.html}`).toMatch(/\/account\/pay/);
    expect(hasHumanDate(`${firstMail.subject}\n${firstMail.text}\n${firstMail.html}`, trialEnd)).toBe(true);

    // 2. Paid year whose subscription is set to end (cancel_at_period_end)
    const paid = await createTrialPerson('h21-paid');
    const paidEnd = paid.createdAt + 365 * DAY;
    await activateSubscription(paid.tenantId, {
      status: 'active',
      startedAt: paid.createdAt,
      paidUntil: paidEnd,
      endsAt: paidEnd,
      cancelAtPeriodEnd: true,
    });

    await runDay(paidEnd - 8 * DAY);
    expect(paymentMailsTo(paid.address)).toHaveLength(0);

    await runDay(paidEnd - 7 * DAY + 60_000);
    const paidMails = paymentMailsTo(paid.address);
    expect(paidMails).toHaveLength(1);
    const paidNotice = paidMails[0]!;
    expect(`${paidNotice.text}\n${paidNotice.html}`).toMatch(/\/account\/pay/);
    expect(hasHumanDate(`${paidNotice.subject}\n${paidNotice.text}\n${paidNotice.html}`, paidEnd)).toBe(true);
  });

  it('[story:H2.2] if still unpaid, reminders follow 4 days before access ends (trial day 10) and 1 day before (trial day 13)', async () => {
    const { address, createdAt } = await createTrialPerson('h22');
    const trialEnd = createdAt + 14 * DAY;

    await runDay(createdAt + 7 * DAY + 60_000);
    expect(paymentMailsTo(address)).toHaveLength(1);

    await runDay(createdAt + 9 * DAY);
    expect(paymentMailsTo(address)).toHaveLength(1);

    await runDay(createdAt + 10 * DAY + 60_000);
    expect(paymentMailsTo(address)).toHaveLength(2);

    await runDay(createdAt + 12 * DAY);
    expect(paymentMailsTo(address)).toHaveLength(2);

    await runDay(createdAt + 13 * DAY + 60_000);
    const all = paymentMailsTo(address);
    expect(all).toHaveLength(3);
    for (const mail of all) {
      expect(`${mail.text}\n${mail.html}`).toMatch(/\/account\/pay/);
      expect(hasHumanDate(`${mail.subject}\n${mail.text}\n${mail.html}`, trialEnd)).toBe(true);
    }

    // Re-running same day does not send duplicates
    await runDay(createdAt + 13 * DAY + 3_600_000);
    expect(paymentMailsTo(address)).toHaveLength(3);
  });

  it('[story:H2.3] no payment email or reminder is sent to a renewing subscription or a voucher account', async () => {
    const renewing = await createTrialPerson('h23-renew');
    const paidEnd = renewing.createdAt + 365 * DAY;
    await activateSubscription(renewing.tenantId, {
      status: 'active',
      startedAt: renewing.createdAt,
      paidUntil: paidEnd,
      endsAt: null,
      cancelAtPeriodEnd: false,
    });

    const vouchered = await createTrialPerson('h23-voucher');
    const voucherResp = await postJsonAdmin('/admin/voucher', { tenantId: vouchered.tenantId });
    expect(voucherResp.status, await voucherResp.clone().text()).toBe(200);

    for (const offsetDays of [7, 10, 13, 15, 358, 361, 364]) {
      await runDay(renewing.createdAt + offsetDays * DAY + 60_000);
    }

    expect(paymentMailsTo(renewing.address)).toHaveLength(0);
    expect(paymentMailsTo(vouchered.address)).toHaveLength(0);
    expect(isErrorOf(await saveRecord(vouchered.client, 'still writable'))).toBe(false);
  });

  it('[story:H3.1] pay link opens a Stripe Managed Payments checkout for a yearly USD 20 tax-included subscription for the signed-in account', async () => {
    const { address, tenantId } = await createTrialPerson('h31');

    callAs();
    const first = await call('/account/pay');
    expect(first.status).toBe(200);
    let pageHtml = await first.text();

    if (!pageHtml.includes('action="/account/pay/confirm"')) {
      const sent = await postForm('/account/pay/email', {
        pending: pendingIn(pageHtml) ?? '',
        email: address,
        [TURNSTILE_FIELD]: TURNSTILE_TOKEN,
      });
      expect(sent.status, await sent.clone().text()).toBe(200);
      const codePage = await sent.text();
      const code = sender.codeFor(address);
      expect(code).not.toBeNull();
      const verified = await postForm('/account/pay/code', {
        pending: pendingIn(codePage) ?? '',
        code: code ?? '',
      });
      expect(verified.status, await verified.clone().text()).toBe(200);
      pageHtml = await verified.text();
    }

    const confirmPending = pendingIn(pageHtml);
    expect(confirmPending).not.toBeNull();
    const checkoutResp = await postForm('/account/pay/confirm', { pending: confirmPending ?? '' });
    expect(checkoutResp.status, await checkoutResp.clone().text()).toBe(303);
    expect(checkoutResp.headers.get('location')).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const created = stripeCalls.find((c) => c.method === 'POST' && c.path === '/checkout/sessions');
    expect(created, `expected POST /checkout/sessions, saw: ${JSON.stringify(stripeCalls)}`).toBeDefined();
    expect(created?.params['mode']).toBe('subscription');
    expect(created?.params['managed_payments[enabled]']).toBe('true');
    expect(created?.params['client_reference_id']).toBe(tenantId);
    expect(created?.params['subscription_data[metadata][tenant]']).toBe(tenantId);
    expect(created?.params['customer_email']).toBe(address);
    expect(created?.params['line_items[0][price]']).toBe('price_rolerecord_yearly');
    expect(created?.params['line_items[0][quantity]']).toBe('1');
  });

  it('[story:H3.3] subscription renews yearly via Stripe Managed Payments without our server sending a renewal notice', async () => {
    const { address, tenantId, client, createdAt } = await createTrialPerson('h33');
    const year1End = createdAt + 365 * DAY;
    const sub = await activateSubscription(tenantId, {
      status: 'active',
      startedAt: createdAt,
      paidUntil: year1End,
      endsAt: null,
    });
    const mailsAfterActivation = mailsTo(address).length;

    // Stripe renews the subscription for year 2 and delivers subscription.updated
    const year2End = year1End + 365 * DAY;
    await activateSubscription(tenantId, {
      id: sub.id,
      status: 'active',
      startedAt: createdAt,
      paidUntil: year2End,
      endsAt: null,
    });

    await runDay(year1End + 5 * DAY);
    expect(isErrorOf(await saveRecord(client, 'year 2'))).toBe(false);
    // Our server does not send renewal notices (Stripe Managed Payments handles them)
    expect(mailsTo(address).length).toBe(mailsAfterActivation);

    const home = await client.callTool({ name: 'show_career_home', arguments: {} });
    const homeDump = JSON.stringify(home);
    expect(
      homeDump.includes(new Date(year2End).toISOString().slice(0, 10)) || hasHumanDate(homeDump, year2End),
      `home should reflect year 2 renewal date, got: ${homeDump}`,
    ).toBe(true);
  });

  it('[story:H3.4] access ends when a cancelled subscription reaches period end or a failed renewal exhausts Stripe retries, then H4 applies', async () => {
    // 1. Cancelled subscription: active until paid year ends, then read-only (H4)
    const cancelled = await createTrialPerson('h34-cancel');
    const yearEnd = cancelled.createdAt + 365 * DAY;
    const cancelSub = await activateSubscription(cancelled.tenantId, {
      status: 'active',
      startedAt: cancelled.createdAt,
      paidUntil: yearEnd,
      endsAt: yearEnd,
      cancelAtPeriodEnd: true,
    });
    expect(isErrorOf(await saveRecord(cancelled.client, 'still in paid year'))).toBe(false);

    await activateSubscription(cancelled.tenantId, {
      id: cancelSub.id,
      status: 'canceled',
      startedAt: cancelled.createdAt,
      paidUntil: yearEnd,
      endsAt: yearEnd,
    });
    expect(isErrorOf(await saveRecord(cancelled.client, 'after cancel'))).toBe(true);
    expect(isErrorOf(await cancelled.client.callTool({ name: 'get_career_record', arguments: {} }))).toBe(false);

    // 2. Renewal payment failure: past_due keeps access during Stripe retries, unpaid ends access -> H4
    const failed = await createTrialPerson('h34-retry');
    const retryEnd = failed.createdAt + 365 * DAY;
    const retrySub = await activateSubscription(failed.tenantId, {
      status: 'past_due',
      startedAt: failed.createdAt,
      paidUntil: retryEnd,
      endsAt: null,
    });
    expect(isErrorOf(await saveRecord(failed.client, 'during retries'))).toBe(false);

    await activateSubscription(failed.tenantId, {
      id: retrySub.id,
      status: 'unpaid',
      startedAt: failed.createdAt,
      paidUntil: retryEnd,
      endsAt: null,
    });
    expect(isErrorOf(await saveRecord(failed.client, 'after retries exhausted'))).toBe(true);
    expect(isErrorOf(await failed.client.callTool({ name: 'export_career_record', arguments: {} }))).toBe(false);
  });

  it('[story:H3.5] subscribing while the record is read-only (H4) restores full access at once', async () => {
    const { tenantId, client, createdAt } = await createTrialPerson('h35');
    expect(isErrorOf(await saveRecord(client, 'v1'))).toBe(false);

    await runDay(createdAt + 14 * DAY + 60_000);
    expect(isErrorOf(await saveRecord(client, 'blocked while read-only'))).toBe(true);

    // Subscribe while read-only -> full access restored immediately
    const paidStart = createdAt + 20 * DAY;
    await activateSubscription(tenantId, {
      status: 'active',
      startedAt: paidStart,
      paidUntil: paidStart + 365 * DAY,
    });

    const restored = await saveRecord(client, 'v2 after subscribing');
    expect(isErrorOf(restored), textOf(restored)).toBe(false);

    // Past the old 30-day deletion date, the now-paid account is NOT deleted
    await runDay(createdAt + 50 * DAY);
    expect(await registryStub().get(tenantId)).not.toBeNull();
    expect(isErrorOf(await saveRecord(client, 'v3 still active'))).toBe(false);
  });

  it('[story:H3.6] within 14 days of subscribing, /account/withdraw refunds in full, cancels immediately, sends confirmation email, and ends access as in H4', async () => {
    const { address, tenantId, client } = await createTrialPerson('h36');
    expect(isErrorOf(await saveRecord(client, 'v1'))).toBe(false);

    const paymentIntent = 'pi_h36_first_payment';
    const sub = await activateSubscription(tenantId, {
      status: 'active',
      startedAt: Date.now(),
      paidUntil: Date.now() + 365 * DAY,
      paymentIntent,
    });
    const mailsBeforeWithdraw = mailsTo(address).length;

    callAs();
    const startPage = await call('/account/withdraw');
    expect(startPage.status).toBe(200);
    const startPending = pendingIn(await startPage.text());
    expect(startPending).not.toBeNull();

    const sent = await postForm('/account/withdraw/email', {
      pending: startPending ?? '',
      email: address,
      [TURNSTILE_FIELD]: TURNSTILE_TOKEN,
    });
    expect(sent.status, await sent.clone().text()).toBe(200);
    const codeHtml = await sent.text();
    const code = sender.codeFor(address);
    expect(code).not.toBeNull();

    const verified = await postForm('/account/withdraw/code', {
      pending: pendingIn(codeHtml) ?? '',
      code: code ?? '',
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const confirmPending = pendingIn(await verified.text());
    expect(confirmPending).not.toBeNull();

    const done = await postForm('/account/withdraw/confirm', { pending: confirmPending ?? '' });
    expect(done.status, await done.clone().text()).toBe(200);

    // Full refund + immediate cancellation in Stripe
    const refundCall = stripeCalls.find((c) => c.method === 'POST' && c.path === '/refunds');
    expect(refundCall, 'expected full refund call to Stripe').toBeDefined();
    expect(refundCall?.params['payment_intent']).toBe(paymentIntent);
    expect(refundCall?.params['amount'] === undefined || refundCall.params['amount'] === '2000').toBe(true);

    const cancelCall = stripeCalls.find((c) => c.method === 'DELETE' && c.path === `/subscriptions/${sub.id}`);
    expect(cancelCall, 'expected immediate subscription cancellation in Stripe').toBeDefined();

    // Confirmation email sent
    const newMails = mailsTo(address).slice(mailsBeforeWithdraw);
    expect(newMails.length).toBeGreaterThanOrEqual(1);
    const confirmText = newMails.map((m) => `${m.subject}\n${m.text}\n${m.html}`).join('\n');
    expect(confirmText).toMatch(/withdraw|refund|cancel/i);

    // Access ends as in H4: read-only now, deleted 30 days later
    const refused = await saveRecord(client, 'blocked after withdraw');
    expect(isErrorOf(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/\/account\/pay/);
    expect(isErrorOf(await client.callTool({ name: 'get_career_record', arguments: {} }))).toBe(false);
    expect(isErrorOf(await client.callTool({ name: 'export_career_record', arguments: {} }))).toBe(false);

    await runDay(Date.now() + 30 * DAY + 60_000);
    expect(await registryStub().get(tenantId)).toBeNull();

    // After 14 days, withdrawal is refused and nothing is refunded
    const old = await createTrialPerson('h36-old');
    await activateSubscription(old.tenantId, {
      status: 'active',
      startedAt: Date.now() - 16 * DAY,
      paidUntil: Date.now() + 349 * DAY,
      paymentIntent: 'pi_h36_old',
    });
    const refundsBefore = stripeCalls.filter((c) => c.method === 'POST' && c.path === '/refunds').length;
    callAs();
    const oldStart = await call('/account/withdraw');
    const oldSent = await postForm('/account/withdraw/email', {
      pending: pendingIn(await oldStart.text()) ?? '',
      email: old.address,
      [TURNSTILE_FIELD]: TURNSTILE_TOKEN,
    });
    const oldCodeHtml = await oldSent.text();
    const oldVerified = await postForm('/account/withdraw/code', {
      pending: pendingIn(oldCodeHtml) ?? '',
      code: sender.codeFor(old.address) ?? '',
    });
    expect(await oldVerified.text()).not.toContain('action="/account/withdraw/confirm"');
    expect(stripeCalls.filter((c) => c.method === 'POST' && c.path === '/refunds')).toHaveLength(refundsBefore);
  });

  it('[story:H4.2] reading, showing, checking and exporting the record keep working while read-only', async () => {
    const { client, createdAt } = await createTrialPerson('h42');
    expect(
      isErrorOf(
        await client.callTool({
          name: 'save_career_record',
          arguments: {
            baseVersion: 0,
            note: 'v1',
            changes: [
              { path: 'header', value: buildTestDocument().header },
              { path: 'roles', value: buildTestDocument().roles },
              { path: 'skills', value: ['TypeScript'] },
            ],
          },
        }),
      ),
    ).toBe(false);

    await runDay(createdAt + 14 * DAY + 60_000);
    // Confirm the account is genuinely read-only
    expect(isErrorOf(await saveRecord(client, 'blocked'))).toBe(true);

    for (const tool of [
      { name: 'get_career_record', arguments: {} },
      { name: 'show_career_record', arguments: {} },
      { name: 'show_career_home', arguments: {} },
      { name: 'check_career_record', arguments: { record: buildTestDocument() } },
      { name: 'list_career_versions', arguments: {} },
      { name: 'export_career_record', arguments: {} },
      { name: 'get_career_schema', arguments: {} },
    ]) {
      const result = await client.callTool(tool);
      expect(isErrorOf(result), `${tool.name}: ${textOf(result)}`).toBe(false);
    }
  });

  it('[story:H4.3] 30 days after access ends, an unpaid account is deleted as in A4: grants/tokens revoked, record, versions and backup copies deleted', async () => {
    const { address, tenantId, client, accessToken, refreshToken, createdAt } = await createTrialPerson('h43');
    expect(
      isErrorOf(
        await client.callTool({
          name: 'save_career_record',
          arguments: {
            baseVersion: 0,
            note: 'v1',
            changes: [
              { path: 'header', value: buildTestDocument().header },
              { path: 'roles', value: buildTestDocument().roles },
              { path: 'skills', value: ['TypeScript'] },
            ],
          },
        }),
      ),
    ).toBe(false);

    // Create both an account dump and a registry backup copy in R2
    await dumpVia(tenantId);
    const copyResp = await postJsonAdmin('/admin/registry-copy', {});
    expect(copyResp.status).toBe(200);
    expect((await bucketKeys()).some((k) => k.includes(tenantId))).toBe(true);

    const trialEnd = createdAt + 14 * DAY;
    await runDay(trialEnd + 60_000);

    // Day 29 after access ends: still kept
    await runDay(trialEnd + 29 * DAY);
    expect(await registryStub().get(tenantId)).not.toBeNull();
    expect(isErrorOf(await client.callTool({ name: 'get_career_record', arguments: {} }))).toBe(false);

    // Day 30 after access ends: deleted completely as in A4
    await runDay(trialEnd + 30 * DAY + 60_000);

    expect(await registryStub().get(tenantId)).toBeNull();
    expect(await tenantForAddress(address)).toBeNull();

    // OAuth tokens and grants revoked
    const mcpResp = await workerFetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    expect(mcpResp.status).toBe(401);

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: 'unknown-or-registered',
    });
    expect(refreshed.status).toBeGreaterThanOrEqual(400);

    // Career record and versions deleted
    expect(await storeTables(tenantId)).toEqual([]);

    // R2 backup copies and registry backup rows deleted
    const remainingKeys = await bucketKeys();
    expect(remainingKeys.filter((k) => k.includes(tenantId))).toEqual([]);
    for (const key of remainingKeys.filter((k) => k.startsWith('registry/'))) {
      const dump = JSON.stringify(await readDump(key));
      expect(dump).not.toContain(tenantId);
      expect(dump).not.toContain(address);
    }
  });

  it('[story:H5.3] self-hosted server (no Stripe configured) has no trial, payment or deletion of unpaid accounts', async () => {
    // 1. Self-hosted mode (Stripe unconfigured)
    useEnv(SELF_HOSTED_ENV);
    const selfHosted = await createTrialPerson('h53-self');
    expect(isErrorOf(await saveRecord(selfHosted.client, 'self-hosted v1'))).toBe(false);

    // Advance well past trial + 30-day deletion window
    for (const d of [7, 10, 13, 15, 50]) {
      await runDay(selfHosted.createdAt + d * DAY + 60_000, SELF_HOSTED_ENV);
    }
    expect(mailsTo(selfHosted.address)).toHaveLength(0);
    expect(await registryStub().get(selfHosted.tenantId)).not.toBeNull();
    expect(isErrorOf(await saveRecord(selfHosted.client, 'self-hosted day 50'))).toBe(false);

    // Payment routes do not open checkout on self-hosted server
    const payResp = await call('/account/pay');
    expect(payResp.status === 404 || !(await payResp.text()).includes('action="/account/pay/confirm"')).toBe(true);

    // 2. Contrast: with Stripe configured, hosted mode DOES enforce the 14-day trial
    useEnv(HOSTED_ENV);
    const hosted = await createTrialPerson('h53-hosted');
    await runDay(hosted.createdAt + 14 * DAY + 60_000, HOSTED_ENV);
    expect(isErrorOf(await saveRecord(hosted.client, 'hosted expired'))).toBe(true);
  });

  it('[story:H6.2] revoking a voucher mails the notice and ends access 30 days later as in H4: read-only, then deletion 30 days after that unless paid', async () => {
    const revoke = async (tenantId: string): Promise<{ until: number | null; notice: string }> => {
      expect((await postJsonAdmin('/admin/voucher', { tenantId })).status).toBe(200);
      const response = await postJsonAdmin('/admin/voucher-revoke', { tenantId });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as { until: number | null; notice: string };
    };

    // 1. Unpaid: the notice goes out, access runs 30 more days, then H4
    const unpaid = await createTrialPerson('h62-unpaid');
    const revokedAt = Date.now();
    const { until, notice } = await revoke(unpaid.tenantId);
    expect(until).not.toBeNull();
    const end = until ?? 0;
    expect(end - revokedAt).toBeGreaterThanOrEqual(30 * DAY);
    expect(end - Date.now()).toBeLessThanOrEqual(30 * DAY);
    expect(notice).toBe('sent');
    const revokeMails = mailsTo(unpaid.address).filter((m) => m.subject.startsWith('Your free RoleRecord hosting ends'));
    expect(revokeMails).toHaveLength(1);
    expect(revokeMails[0]?.subject).toBe(`Your free RoleRecord hosting ends on ${longDate(end)}`);
    expect(revokeMails[0]?.text).toContain('/account/pay');
    const home = textOf(await unpaid.client.callTool({ name: 'show_career_home', arguments: {} }));
    expect(home).toContain(`Free hosting until ${longDate(end)}`);
    expect(home).toMatch(/\/account\/pay/);

    await runDay(end - 60_000);
    expect(isErrorOf(await saveRecord(unpaid.client, 'saves the day before'))).toBe(false);
    await runDay(end + 60_000);
    const blocked = await saveRecord(unpaid.client, 'blocked after the notice');
    expect(isErrorOf(blocked)).toBe(true);
    expect(textOf(blocked)).toMatch(/\/account\/pay/);
    expect(isErrorOf(await unpaid.client.callTool({ name: 'get_career_record', arguments: {} }))).toBe(false);
    expect(isErrorOf(await unpaid.client.callTool({ name: 'export_career_record', arguments: {} }))).toBe(false);
    await runDay(end + 29 * DAY);
    expect(await registryStub().get(unpaid.tenantId)).not.toBeNull();
    await runDay(end + 30 * DAY + 60_000);
    expect(await registryStub().get(unpaid.tenantId)).toBeNull();

    // 2. Paid during the notice: write access stays and the account is not deleted
    const paid = await createTrialPerson('h62-paid');
    await revoke(paid.tenantId);
    await activateSubscription(paid.tenantId, { startedAt: revokedAt + 5 * DAY, paidUntil: revokedAt + 370 * DAY });
    await runDay(revokedAt + 65 * DAY);
    expect(await registryStub().get(paid.tenantId)).not.toBeNull();
    expect(isErrorOf(await saveRecord(paid.client, 'paid after revoke'))).toBe(false);
  });

  it('C1849 - a revoked voucher keeps access to its day whatever Stripe sends, then ends unless paid on; a withdrawal, on the page or refunded in Stripe, ends it at once, a failed mail undoes it, a second revoke is refused', async () => {
    const revoke = async (tenantId: string): Promise<{ until: number | null; notice: string }> => {
      expect((await postJsonAdmin('/admin/voucher', { tenantId })).status).toBe(200);
      const response = await postJsonAdmin('/admin/voucher-revoke', { tenantId });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as { until: number | null; notice: string };
    };
    const noticesTo = (address: string): SentMail[] =>
      mailsTo(address).filter((m) => m.subject.startsWith('Your free RoleRecord hosting ends'));
    const start = Date.now();

    // No address: the date is set and nothing is mailed
    const enrolled = await enrol('h62-no-address');
    const silent = await revoke(enrolled.tenantId);
    expect(silent.notice).toBe('none');
    expect((await registryStub().access(enrolled.tenantId, Date.now(), true))?.until).toBe(silent.until);

    // A subscription cancelled and ended during the notice cannot cut it short
    const ending = await createTrialPerson('h62-ending');
    const sub = await activateSubscription(ending.tenantId, { paidUntil: start + 3 * DAY, cancelAtPeriodEnd: true });
    const short = await revoke(ending.tenantId);
    expect(short.notice).toBe('sent');
    expect(noticesTo(ending.address)).toHaveLength(1);
    putSubscription({ ...sub, status: 'canceled' });
    await postStripeEvent({ type: 'customer.subscription.deleted', object: { id: sub.id, object: 'subscription' } });
    await runDay(start + 5 * DAY);
    expect(isErrorOf(await saveRecord(ending.client, 'within the notice'))).toBe(false);
    await runDay((short.until ?? 0) + 3 * DAY);
    expect(isErrorOf(await saveRecord(ending.client, 'after the notice'))).toBe(true);

    // A renewing subscription stays linked: it renews past the notice and access goes on
    const renewing = await createTrialPerson('h62-renewing');
    const live = await activateSubscription(renewing.tenantId, { paidUntil: start + 10 * DAY });
    const notice = await revoke(renewing.tenantId);
    expect(notice.notice).toBe('sent');
    expect(await registryStub().subscriptionOf(renewing.tenantId)).toBe(live.id);
    await activateSubscription(renewing.tenantId, { id: live.id, paidUntil: start + 375 * DAY });
    await runDay(start + 35 * DAY);
    expect(isErrorOf(await saveRecord(renewing.client, 'renewed past the notice'))).toBe(false);

    // A renewal that fails during the notice: the notice runs on, with the pay link
    const failing = await createTrialPerson('h62-failing');
    const due = await activateSubscription(failing.tenantId, { paidUntil: start + 10 * DAY });
    const failingNotice = await revoke(failing.tenantId);
    putSubscription({ ...due, status: 'unpaid' });
    await postStripeEvent({ type: 'customer.subscription.updated', object: { id: due.id, object: 'subscription' } });
    expect(await registryStub().access(failing.tenantId, Date.now(), true)).toMatchObject({ kind: 'trial', until: failingNotice.until });

    // A withdrawal ends access and the notice at once: on the page, or refunded and cancelled in Stripe
    const withdrawing = await createTrialPerson('h62-withdrawing');
    await revoke(withdrawing.tenantId);
    await registryStub().endAccessNow(withdrawing.tenantId, Date.now());
    expect((await registryStub().access(withdrawing.tenantId, Date.now(), true))?.kind).toBe('read-only');
    const cancelInStripe = async (tenantId: string, options: { refundFirst?: number; refundAfter?: number }): Promise<void> => {
      const sub = await activateSubscription(tenantId, { paidUntil: start + 365 * DAY });
      await revoke(tenantId);
      if (options.refundFirst !== undefined) refund(sub.paymentIntent, options.refundFirst);
      putSubscription({ ...sub, status: 'canceled' });
      await postStripeEvent({ type: 'customer.subscription.deleted', object: { id: sub.id, object: 'subscription' } });
      if (options.refundAfter !== undefined) refund(sub.paymentIntent, options.refundAfter);
    };
    const bySupport = await createTrialPerson('h62-withdrawing-by-support');
    await cancelInStripe(bySupport.tenantId, { refundFirst: 2000 });
    expect((await registryStub().access(bySupport.tenantId, Date.now(), true))?.kind).toBe('read-only');
    expect(isErrorOf(await saveRecord(bySupport.client, 'withdrawn by support'))).toBe(true);
    // Cancelled first, refunded after: the daily run reads it back and ends the notice
    const refundedLate = await createTrialPerson('h62-refunded-late');
    await cancelInStripe(refundedLate.tenantId, { refundAfter: 2000 });
    expect((await registryStub().access(refundedLate.tenantId, Date.now(), true))?.kind).toBe('trial');
    await runDay(start + 2 * DAY);
    expect((await registryStub().access(refundedLate.tenantId, start + 2 * DAY, true))?.kind).toBe('read-only');
    // A partial refund is no withdrawal: the notice runs on
    const partly = await createTrialPerson('h62-partly-refunded');
    await cancelInStripe(partly.tenantId, { refundFirst: 500 });
    await runDay(start + 2 * DAY);
    expect((await registryStub().access(partly.tenantId, start + 2 * DAY, true))?.kind).toBe('trial');

    // A subscription that ended while the voucher held: a later revoke shows the date and the pay link
    const lapsed = await createTrialPerson('h62-lapsed');
    expect((await postJsonAdmin('/admin/voucher', { tenantId: lapsed.tenantId })).status).toBe(200);
    const old = await activateSubscription(lapsed.tenantId, { paidUntil: start + 3 * DAY });
    putSubscription({ ...old, status: 'canceled' });
    await postStripeEvent({ type: 'customer.subscription.deleted', object: { id: old.id, object: 'subscription' } });
    const lapsedResponse = await postJsonAdmin('/admin/voucher-revoke', { tenantId: lapsed.tenantId });
    const lapsedUntil = ((await lapsedResponse.json()) as { until: number }).until;
    expect(await registryStub().access(lapsed.tenantId, start + 10 * DAY, true)).toMatchObject({ kind: 'trial', until: lapsedUntil });
    // Past its day, before the daily run: access has ended
    expect((await registryStub().access(lapsed.tenantId, lapsedUntil + 60_000, true))?.kind).toBe('read-only');

    // A failed notice mail undoes the revoke, so a retry starts the 30 days again
    const unmailed = await createTrialPerson('h62-unmailed');
    expect((await postJsonAdmin('/admin/voucher', { tenantId: unmailed.tenantId })).status).toBe(200);
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      new Request(input as RequestInfo, init).url === RESEND_ENDPOINT
        ? new Response('down', { status: 500 })
        : stub(input, init)) as typeof fetch;
    expect((await postJsonAdmin('/admin/voucher-revoke', { tenantId: unmailed.tenantId })).status).toBe(502);
    globalThis.fetch = stub;
    expect((await registryStub().access(unmailed.tenantId, Date.now(), true))?.kind).toBe('full');
    expect((await postJsonAdmin('/admin/voucher-revoke', { tenantId: unmailed.tenantId })).status).toBe(200);
    expect(noticesTo(unmailed.address)).toHaveLength(1);

    // A second revoke is refused and mails nothing; giving a voucher again undoes the revoke
    expect((await postJsonAdmin('/admin/voucher-revoke', { tenantId: renewing.tenantId })).status).toBe(409);
    expect(noticesTo(renewing.address)).toHaveLength(1);
    const undone = await createTrialPerson('h62-undone');
    const first = await revoke(undone.tenantId);
    expect((await postJsonAdmin('/admin/voucher', { tenantId: undone.tenantId })).status).toBe(200);
    await runDay((first.until ?? 0) + 60_000);
    expect(isErrorOf(await saveRecord(undone.client, 'voucher given back'))).toBe(false);

    // A server with no payments: the voucher goes, nothing ends, nothing is mailed
    useEnv(SELF_HOSTED_ENV);
    const selfHosted = await createTrialPerson('h62-self');
    expect(await revoke(selfHosted.tenantId)).toMatchObject({ until: null, notice: 'none' });
    expect(noticesTo(selfHosted.address)).toHaveLength(0);
    expect((await postJsonAdmin('/admin/voucher-revoke', { tenantId: selfHosted.tenantId })).status).toBe(409);
  }, 30_000);

  it('[story:H6.3] every account that exists when paid hosting starts gets a voucher', async () => {
    const enrolled = await enrol('Pre-existing enrolled');
    const existingEmail = await createTrialPerson('h63-existing');
    expect(isErrorOf(await saveRecord(existingEmail.client, 'before paid hosting'))).toBe(false);

    // Reset Registry schema back to the pre-paid-hosting 6-column tenant table while keeping existing rows
    await inRegistry((sql) => {
      const tables = sql
        .exec<{ name: string }>(
          `select name from sqlite_master where type = 'table'
           and name not like 'sqlite\\_%' escape '\\'
           and name not like '\\_cf\\_%' escape '\\'`,
        )
        .toArray()
        .map((r) => r.name);
      for (const name of tables) {
        if (!['tenant', 'pending', 'code_budget', 'audit', 'growth_day', 'growth_meta'].includes(name)) {
          sql.exec(`drop table if exists "${name}"`);
        }
      }
      const rows = sql
        .exec<{
          id: string;
          label: string;
          code_digest: string;
          enrolled_at: string;
          email_hash: string | null;
          email: string | null;
        }>('select id, label, code_digest, enrolled_at, email_hash, email from tenant')
        .toArray();
      sql.exec('drop table tenant');
      sql.exec(
        `create table tenant (
           id text primary key,
           label text not null,
           code_digest text not null unique,
           enrolled_at text not null,
           email_hash text,
           email text
         )`,
      );
      for (const r of rows) {
        sql.exec(
          'insert into tenant (id, label, code_digest, enrolled_at, email_hash, email) values (?, ?, ?, ?, ?, ?)',
          r.id,
          r.label,
          r.code_digest,
          r.enrolled_at,
          r.email_hash,
          r.email,
        );
      }
    });
    await abortAllDurableObjects();

    // Wake Registry under hosted mode
    const listed = await admin('/admin/list');
    expect(listed.status).toBe(200);

    // Create a brand-new account AFTER paid hosting started -> should get trial, NOT voucher
    const newcomer = await createTrialPerson('h63-new');

    // Advance well past 14-day trial and 30-day deletion window
    const t0 = newcomer.createdAt;
    for (const d of [7, 10, 13, 15, 50]) {
      await runDay(t0 + d * DAY + 60_000);
    }

    // Pre-existing accounts kept full access with zero payment emails
    expect(await registryStub().get(enrolled.tenantId)).not.toBeNull();
    expect(await registryStub().get(existingEmail.tenantId)).not.toBeNull();
    expect(paymentMailsTo(existingEmail.address)).toHaveLength(0);
    expect(isErrorOf(await saveRecord(existingEmail.client, 'still vouchered at day 50'))).toBe(false);

    // Newcomer was NOT swept into the voucher migration (trial ended & unpaid account deleted)
    expect(await registryStub().get(newcomer.tenantId)).toBeNull();
  });

  it('[story:X4.4] mail to the old @graphlog.ai addresses still reaches O1 support handling alongside @rolerecord.com', async () => {
    useEnv({
      ...HOSTED_ENV,
      RL_CONSENT: { limit: () => Promise.resolve({ success: true }) },
    });

    const encoder = new TextEncoder();
    const signSvix = async (secret: string, id: string, timestamp: string, body: string): Promise<string> => {
      const raw = Uint8Array.from(atob(secret.slice('whsec_'.length)), (c) => c.charCodeAt(0));
      const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestamp}.${body}`)));
      return `v1,${btoa(String.fromCharCode(...mac))}`;
    };

    const sendHook = async (toAddress: string, emailId: string, fromAddress: string): Promise<Response> => {
      const body = JSON.stringify({
        type: 'email.received',
        created_at: new Date().toISOString(),
        data: {
          email_id: emailId,
          from: fromAddress,
          to: [toAddress],
          subject: 'Help with my account',
          message_id: `<${emailId}@example.test>`,
          attachments: [],
        },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await signSvix(env.RESEND_WEBHOOK_SECRET ?? '', `msg_${emailId}`, ts, body);
      return call(SUPPORT_HOOK_ROUTE, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'svix-id': `msg_${emailId}`,
          'svix-timestamp': ts,
          'svix-signature': sig,
        },
        body,
      });
    };

    // 1. Mail to old @graphlog.ai address still reaches O1 (operator alert + auto-confirmation from support@rolerecord.com)
    const oldId = '11111111-1111-4111-8111-111111111111';
    const senderOld = 'legacy-sender@example.test';
    const respOld = await sendHook('support@graphlog.ai', oldId, senderOld);
    expect(respOld.status).toBe(200);
    const oldAlert = sentMails.find((m) => m.to.includes(SUPPORT_NOTICE_TO) && m.text.includes(oldId));
    expect(oldAlert, 'operator alert for mail to support@graphlog.ai').toBeDefined();
    expect(oldAlert?.from).toBe('support@rolerecord.com');
    const oldConfirm = sentMails.find((m) => m.to.includes(senderOld));
    expect(oldConfirm, 'auto-confirmation for mail to support@graphlog.ai').toBeDefined();
    expect(oldConfirm?.from).toBe('support@rolerecord.com');
    expect(oldConfirm?.headers?.['Auto-Submitted']).toBe('auto-replied');

    // 2. Mail to new @rolerecord.com address also reaches O1
    const newId = '22222222-2222-4222-8222-222222222222';
    const senderNew = 'new-sender@example.test';
    const respNew = await sendHook('support@rolerecord.com', newId, senderNew);
    expect(respNew.status).toBe(200);
    expect(sentMails.some((m) => m.to.includes(SUPPORT_NOTICE_TO) && m.text.includes(newId))).toBe(true);
    expect(sentMails.some((m) => m.to.includes(senderNew) && m.from === 'support@rolerecord.com')).toBe(true);
  });
});
