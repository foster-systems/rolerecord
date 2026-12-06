// Resend's `email.received` webhook, signed the Svix way; the only outbound call is stubbed.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { RESEND_ENDPOINT } from '../src/signin.js';
import { sha256Hex } from '../src/secrets.js';
import {
  confirmationAddress,
  NOTICE_SUBJECT,
  RECEIVED_SUBJECT,
  receivedMail,
  RECEIVING_DASHBOARD,
  SUPPORT_ADDRESS,
  SUPPORT_HOOK_ROUTE,
  SUPPORT_NOTICE_TO,
  supportMail,
  webhookVerified,
} from '../src/support.js';
import { call, freshRuntime, useEnv } from './harness.js';

beforeEach(async () => {
  await freshRuntime();
  useEnv({ RL_CONSENT: { limit: () => Promise.resolve({ success: true }) } });
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

// The body is read and the reply made inside the call: neither can cross into the test's context.
function stubFetch(reply: () => Response): Sent[] {
  const calls: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    calls.push({ url: request.url, headers: request.headers, body: await request.text() });
    return reply();
  }) as typeof fetch;
  return calls;
}

const EMAIL_ID = '56761188-7520-42d8-8898-ff6fc54ce618';
const SENDER = 'someone@example.test';
const SUBJECT = 'A question about my account';

function received(type = 'email.received', fields: { from?: string; subject?: string; to?: string[]; cc?: string[]; bcc?: string[]; received_for?: string[] } = {}): string {
  return JSON.stringify({
    type,
    created_at: '2026-10-13T20:00:00.000Z',
    data: {
      email_id: EMAIL_ID,
      from: SENDER,
      to: [SUPPORT_ADDRESS],
      subject: SUBJECT,
      message_id: '<abc@example.test>',
      attachments: [],
      ...fields,
    },
  });
}

const encoder = new TextEncoder();

async function sign(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const raw = Uint8Array.from(atob(secret.slice('whsec_'.length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

async function hook(body: string, overrides: Record<string, string> = {}): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'svix-id': 'msg_test',
    'svix-timestamp': timestamp,
    'svix-signature': await sign(env.RESEND_WEBHOOK_SECRET ?? '', 'msg_test', timestamp, body),
    ...overrides,
  };
  return call(SUPPORT_HOOK_ROUTE, { method: 'POST', headers, body });
}

describe('mail to support@rolerecord.com (#417) [story:O1]', () => {
  // The vector from https://docs.svix.com/receiving/verifying-payloads/how-manual.
  it('C1221 - #417 the webhook signature is checked the way Svix documents it', async () => {
    const headers = new Headers({
      'svix-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      'svix-timestamp': '1614265330',
      'svix-signature': 'v1,bm9ldHUjKzFob2VudXRob2VodWUzMjRvdWVvdW9ldQo= v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    });
    const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const body = '{"test": 2432232314}';
    expect(await webhookVerified(secret, headers, body, 1614265330)).toBe(true);
    expect(await webhookVerified(secret, headers, `${body} `, 1614265330)).toBe(false);
    expect(await webhookVerified(secret, headers, body, 1614265330 + 301)).toBe(false);
    headers.set('svix-signature', 'v1,bm9ldHUjKzFob2VudXRob2VodWUzMjRvdWVvdW9ldQo=');
    expect(await webhookVerified(secret, headers, body, 1614265330)).toBe(false);
  });

  it('C1222 - #417 a received mail sends the operator a notice with its link and id, and nothing of the mail', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-notice' }));

    const response = await hook(received());

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    const request = calls[0]!;
    expect(request.url).toBe(RESEND_ENDPOINT);
    expect(request.headers.get('authorization')).toBe(`Bearer ${env.RESEND_API_KEY ?? ''}`);
    // Resend retries a webhook; one key per mail makes the retry send nothing new.
    expect(request.headers.get('idempotency-key')).toBe(`support-notice/${EMAIL_ID}`);
    const sent = request.body;
    const body = JSON.parse(sent) as Record<string, unknown>;
    expect(body['from']).toBe(SUPPORT_ADDRESS);
    expect(body['to']).toEqual([SUPPORT_NOTICE_TO]);
    expect(body['subject']).toBe(NOTICE_SUBJECT);
    expect(String(body['text'])).toContain(RECEIVING_DASHBOARD);
    expect(String(body['text'])).toContain(EMAIL_ID);
    expect(body['html']).toBe(supportMail(EMAIL_ID).html);
    for (const content of [SENDER, SUBJECT, 'abc@example.test']) expect(sent).not.toContain(content);
  });

  it('C1275 - #417 a missing, wrong or stale signature is refused and sends nothing', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-notice' }));
    const body = received();

    expect((await hook(body, { 'svix-signature': '' })).status).toBe(401);
    expect((await hook(body, { 'svix-signature': 'v1,AAAA' })).status).toBe(401);
    expect((await hook(body, { 'svix-timestamp': String(Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('C1276 - #417 another event, or a mail without an id, sends nothing', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-notice' }));

    expect((await hook(received('email.delivered'))).status).toBe(204);
    expect((await hook(JSON.stringify({ type: 'email.received', data: { email_id: 'not an id', to: [SUPPORT_ADDRESS] } }))).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('C1818 - mail to another receiving domain on the account sends nothing and is not retried', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-mail' }));

    for (const fields of [
      { to: ['support@mail.foster.systems'] },
      { to: ['support@mail.foster.systems'], cc: ['support@foster.systems'] },
      { to: [], received_for: ['support@rolerecord.com.example.test'] },
      { to: ['support@notrolerecord.com', 'support@mail.rolerecord.com'] },
    ]) {
      expect((await hook(received('email.received', fields))).status, JSON.stringify(fields)).toBe(204);
    }
    expect((await hook(JSON.stringify({ type: 'email.received', data: { email_id: EMAIL_ID, from: SENDER } }))).status).toBe(204);
    expect(calls).toHaveLength(0);
  });

  it('C1819 - mail naming a rolerecord.com address in to, cc, bcc or received_for, case-insensitively, is support mail', async () => {
    for (const fields of [
      { to: ['Support@GraphLog.AI'] },
      { to: ['RoleRecord Support <support@rolerecord.com>'] },
      { to: ['sign-in@rolerecord.com'] },
      { to: ['support@mail.foster.systems'], cc: [SUPPORT_ADDRESS] },
      { to: ['someone-else@example.test'], bcc: [SUPPORT_ADDRESS] },
      { to: ['a-list@example.test'], received_for: [SUPPORT_ADDRESS] },
    ]) {
      const calls = stubFetch(() => Response.json({ id: 'a-mail' }));
      expect((await hook(received('email.received', fields))).status, JSON.stringify(fields)).toBe(200);
      expect(calls.map((one) => (JSON.parse(one.body) as { to: string[] }).to), JSON.stringify(fields)).toEqual([[SUPPORT_NOTICE_TO], [SENDER]]);
    }
  });

  it('C1225 - #417 a notice Resend refuses is a 502, so the webhook is retried', async () => {
    stubFetch(() => new Response('nope', { status: 500 }));
    expect((await hook(received())).status).toBe(502);
  });

  it('C1277 - #417 without the webhook secret the route refuses everything', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-notice' }));
    const body = received();
    const signed = await hook(body);
    expect(signed.status).toBe(200);

    useEnv({ RESEND_WEBHOOK_SECRET: '' });
    expect((await hook(body)).status).toBe(503);
    expect(calls).toHaveLength(2);
  });

  it('C1484 - the sender gets a confirmation at once, marked automatic, with nothing of their mail', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-mail' }));

    expect((await hook(received('email.received', { from: `Some One <${SENDER}>` }))).status).toBe(200);

    expect(calls).toHaveLength(2);
    const request = calls[1]!;
    expect(request.url).toBe(RESEND_ENDPOINT);
    const body = JSON.parse(request.body) as { from: string; to: string[]; subject: string; text: string; html: string; headers: Record<string, string> };
    expect(body.from).toBe(SUPPORT_ADDRESS);
    expect(body.to).toEqual([SENDER]);
    expect(body.subject).toBe(RECEIVED_SUBJECT);
    expect(body.text).toBe(receivedMail().text);
    expect(body.html).toBe(receivedMail().html);
    expect(body.headers['Auto-Submitted']).toBe('auto-replied');
    expect(body.headers['X-Auto-Response-Suppress']).toBe('All');
    for (const content of [SUBJECT, 'abc@example.test', EMAIL_ID]) expect(request.body).not.toContain(content);
  });

  it('C1485 - an automated sender, our own address or an unreadable one gets no confirmation; the operator still hears', async () => {
    const automated = [
      { from: 'MAILER-DAEMON@mail.example.test' },
      { from: 'Postmaster <postmaster@example.test>' },
      { from: 'no-reply@example.test' },
      { from: 'do_not_reply+abc@example.test' },
      { from: 'bounces-123@example.test' },
      { from: 'notices@rolerecord.com' },
      { from: 'support@foster.systems' },
      { from: 'not an address' },
      { from: SENDER, subject: 'Out of office: back on Monday' },
      { from: SENDER, subject: 'Re: Automatic reply: We have your mail' },
      { from: SENDER, subject: 'Undeliverable: We have your mail' },
      { from: SENDER, subject: 'Nieobecność w biurze' },
      { from: SENDER, subject: 'Delivery Status Notification (Failure)' },
      { from: SENDER, subject: 'Mail delivery failed: returning message to sender' },
      { from: SENDER, subject: 'Undelivered Mail Returned to Sender' },
      { from: SENDER, subject: 'failure notice' },
    ];
    for (const fields of automated) {
      const calls = stubFetch(() => Response.json({ id: 'a-mail' }));
      expect((await hook(received('email.received', fields))).status, fields.from).toBe(200);
      expect(calls.map((one) => (JSON.parse(one.body) as { to: string[] }).to), JSON.stringify(fields)).toEqual([[SUPPORT_NOTICE_TO]]);
    }
    expect(confirmationAddress('alerts.fan@example.test', 'Hello')).toBeNull();
    expect(confirmationAddress('alertsfan@example.test', 'Hello')).toBe('alertsfan@example.test');
    for (const person of [
      'Out of stock question',
      'Undelivered code',
      'Mail delivery problem: my code never came',
      'Delivery failure of the sign-in code',
      'Delivery status of my refund?',
      'Returned mail, your notice bounced',
      'Auto: renewal question',
      'Re: Nieobecność w pracy, proszę o usunięcie danych',
      'Mail delivery failed for my code, please help',
      'Delivery has failed for my refund',
      'Delivery status notification never arrived for me',
      'Mail delivery subsystem blocked my reply - help',
    ]) {
      expect(confirmationAddress('Ana <ana@example.test>', person), person).toBe('ana@example.test');
    }
  });

  it('C1493 - past the flood bound the operator still hears, and no confirmation goes', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-mail' }));
    useEnv({ RL_CONSENT: { limit: () => Promise.resolve({ success: false }) } });

    expect((await hook(received())).status).toBe(200);
    expect(calls.map((one) => (JSON.parse(one.body) as { to: string[] }).to)).toEqual([[SUPPORT_NOTICE_TO]]);
  });

  it('C1486 - a confirmation Resend fails to send is retried by the webhook; an address it refuses is not', async () => {
    for (const [failure, answer] of [[500, 502], [429, 502], [422, 200], [409, 200]] as const) {
      const calls: Sent[] = stubFetch(() => (calls.length === 2 ? new Response('nope', { status: failure }) : Response.json({ id: 'a-mail' })));
      expect((await hook(received())).status, String(failure)).toBe(answer);
    }
  });

  it('C1487 - one key per sender per hour, the same payload each time, so a sender that keeps writing gets one confirmation an hour', async () => {
    const calls = stubFetch(() => Response.json({ id: 'a-mail' }));
    const key = (index: number): string => calls[index]?.headers.get('idempotency-key') ?? '';

    await hook(received('email.received', { from: SENDER, subject: 'First' }));
    await hook(received('email.received', { from: SENDER.toUpperCase(), subject: 'Second' }));
    await hook(received('email.received', { from: 'other@example.test' }));

    const hour = new Date().toISOString().slice(0, 13);
    expect(key(1)).toBe(`support-received/${await sha256Hex(SENDER)}/${hour}`);
    expect(key(3)).toBe(key(1));
    expect(key(5)).not.toBe(key(1));
    expect(calls[3]?.body).toBe(calls[1]?.body);
    for (const index of [1, 3, 5]) expect(key(index)).not.toContain('example.test');
  });
});
