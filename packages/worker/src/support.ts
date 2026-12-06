// Resend receives support@rolerecord.com and keeps the mail. Its `email.received`
// webhook lands here and becomes a notice to the operator carrying the mail's
// id and nothing of the mail itself; it is read and answered with
// `scripts/support.mjs`. The sender gets a confirmation at once
// (Brazil's Decree 7.962/2013 art. 4 VI, art. 5 §4).
//
// Webhook: https://resend.com/docs/dashboard/receiving/create-receiving-webhook
// Signature: https://docs.svix.com/receiving/verifying-payloads/how-manual
import { digestsMatch, sha256Hex } from './secrets.js';
import { mail, type Mail } from './mail.js';
import { limited } from './ratelimit.js';
import { resendEndpoint } from './signin.js';

export const SUPPORT_HOOK_ROUTE = '/hooks/support';
export const SUPPORT_ADDRESS = 'support@rolerecord.com';
export const SUPPORT_NOTICE_TO = 'support@foster.systems';
export const RECEIVING_DASHBOARD = 'https://resend.com/emails/receiving';
export const NOTICE_SUBJECT = 'New mail to support@rolerecord.com';
export const RECEIVED_SUBJECT = 'We have your mail';

const TOLERANCE_SECONDS = 300;
const EMAIL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();

// The webhook carries no headers, and the Worker's key cannot read them, so an automated sender is known by these.
const OUR_DOMAIN = /@(?:[a-z0-9-]+\.)*(?:rolerecord\.com|graphlog\.ai|foster\.systems)$/;
const AUTOMATED_ADDRESS =
  /^(?:mailer-daemon|mailer|postmaster|bounces?|no[-_.]?reply|do[-_.]?not[-_.]?reply|notify|notifications?|alerts?|news|newsletters?|updates|auto[-_.]?(?:reply|responder))(?:[-_.+][^@]*)?@/;
// The system forms only, each a whole subject or followed by a colon: a person writes "Undelivered code".
const AUTOMATED_SUBJECT =
  /^(?:(?:re|fwd?|aw|odp):\s*)*(?:auto(?:matic)?[ -]?(?:reply|response|answer)|out of (?:the )?office|undeliverable|returned mail|nieobecność(?: w biurze)?|automatyczna odpowiedź|abwesenheit|resposta automática|réponse automatique|delivery status notification(?: \(\w+\))?|delivery has failed to these recipients(?: or groups)?|undelivered mail returned to sender|mail delivery (?:failed|subsystem)|failure notice)\s*(?::|$)/i;

export function supportMail(emailId: string): Mail {
  return mail(
    NOTICE_SUBJECT,
    `A new mail to ${SUPPORT_ADDRESS} is in Resend: ${RECEIVING_DASHBOARD}\n` +
      `Its id: ${emailId}\n` +
      `Read it: node scripts/support.mjs show ${emailId}\n`,
  );
}

export function receivedMail(): Mail {
  return mail(
    RECEIVED_SUBJECT,
    `We have your mail to ${SUPPORT_ADDRESS}. A person reads it and answers you by email. ` +
      `This confirmation is automatic.\n`,
  );
}

function bareAddress(value: string): string {
  return (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim().toLowerCase();
}

/** The account's webhook fires for every receiving domain on it; our mail names a rolerecord.com or graphlog.ai address. */
export function toRoleRecord(data: Record<string, unknown>): boolean {
  return ['to', 'cc', 'bcc', 'received_for'].some((field) => {
    const addresses = data[field];
    return Array.isArray(addresses) && addresses.some((one) => typeof one === 'string' && /@(?:rolerecord\.com|graphlog\.ai)$/.test(bareAddress(one)));
  });
}

/** Where the confirmation of a received mail goes; null for an automated sender, or none we can read. */
export function confirmationAddress(from: unknown, subject: unknown): string | null {
  if (typeof from !== 'string') return null;
  const address = bareAddress(from);
  if (!/^[^\s@]+@[^\s@]+$/.test(address)) return null;
  if (OUR_DOMAIN.test(address) || AUTOMATED_ADDRESS.test(address)) return null;
  if (typeof subject === 'string' && AUTOMATED_SUBJECT.test(subject.trim())) return null;
  return address;
}

export async function webhookVerified(
  secret: string,
  headers: Headers,
  body: string,
  nowSeconds: number,
): Promise<boolean> {
  const id = headers.get('svix-id') ?? '';
  const timestamp = headers.get('svix-timestamp') ?? '';
  if (id === '' || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const raw = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestamp}.${body}`)));
  const expected = `v1,${btoa(String.fromCharCode(...mac))}`;
  return (headers.get('svix-signature') ?? '').split(' ').some((offered) => digestsMatch(offered, expected));
}

function status(code: number): Response {
  return new Response(null, { status: code });
}

function send(env: Env, to: string, { subject, text, html }: Mail, idempotencyKey: string, headers?: Record<string, string>): Promise<Response> {
  return fetch(resendEndpoint(env), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY ?? ''}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({
      from: SUPPORT_ADDRESS,
      to: [to],
      subject,
      text,
      html,
      ...(headers === undefined ? {} : { headers }),
    }),
  });
}

/**
 * RFC 3834's mark, so an auto-responder stays quiet. Resend keeps a key for 24 hours and sends once
 * per key, so one key per sender per hour ends a loop with one that does not, and stores nothing here.
 */
async function confirm(env: Env, to: string): Promise<Response> {
  const hour = new Date().toISOString().slice(0, 13);
  return send(env, to, receivedMail(), `support-received/${await sha256Hex(to)}/${hour}`, {
    'Auto-Submitted': 'auto-replied',
    'X-Auto-Response-Suppress': 'All',
  });
}

export async function handleSupportHook(request: Request, env: Env): Promise<Response> {
  const secret = env.RESEND_WEBHOOK_SECRET ?? '';
  if (secret === '' || (env.RESEND_API_KEY ?? '') === '') return status(503);
  const body = await request.text();
  if (!(await webhookVerified(secret, request.headers, body, Math.floor(Date.now() / 1000)))) return status(401);

  const event = JSON.parse(body) as { type?: unknown; data?: { email_id?: unknown; from?: unknown; subject?: unknown } };
  if (event.type !== 'email.received' || !toRoleRecord(event.data ?? {})) return status(204);
  const emailId = event.data?.email_id;
  if (typeof emailId !== 'string' || !EMAIL_ID.test(emailId)) return status(400);

  // Resend retries a webhook that failed; the key makes a retried notice one mail.
  const notice = await send(env, SUPPORT_NOTICE_TO, supportMail(emailId), `support-notice/${emailId}`);
  if (!notice.ok) return status(502);

  const to = confirmationAddress(event.data?.from, event.data?.subject);
  if (to === null) return status(200);
  // Caps a flood of forged senders, whose bounces count on the Resend account that sends the sign-in codes.
  if ((await limited(env, 'RL_CONSENT', 'support-confirmation')) !== null) return status(200);
  const confirmed = await confirm(env, to);
  // Worth a retry only when Resend failed or is busy; an address it refuses stays refused.
  return status(confirmed.status >= 500 || confirmed.status === 429 ? 502 : 200);
}
