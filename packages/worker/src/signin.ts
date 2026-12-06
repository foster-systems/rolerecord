// Signing in with an email code: Turnstile says a person filled the form,
// Resend carries the code. Both are interfaces with a fake for the suite.
//
// - The address finds the account: the registry keeps it as the account's, and
//   it goes only to the sender.
//   An account made before that is found by the address's HMAC with the
//   `EMAIL_HASH_KEY` secret, and moved onto the address when it is next proved.
// - The code: six digits, unbiased, stored as SHA-256, compared in constant
//   time, single use, ten minutes, five attempts.
//
// Resend: https://resend.com/docs/api-reference/emails/send-email
// Turnstile: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
import { codeBlock, mail, paragraphs, type Mail } from './mail.js';

/** Carries one code to one address. The address goes no further than `send`. */
export interface Sender {
  send(to: string, code: string, purpose: CodeMailPurpose): Promise<void>;
}

/** What a mailed code does, from its pending row (`Registry.beginEmailCode`). */
export type CodeMailPurpose = 'sign-in' | 'link' | 'delete' | 'pay' | 'withdraw';

const CODE_DOES: Readonly<Record<CodeMailPurpose, string>> = {
  'sign-in': 'It signs your assistant in to RoleRecord.',
  link: 'It links this address to your RoleRecord account.',
  delete: 'It confirms deleting your RoleRecord account.',
  pay: 'It opens the payment for your RoleRecord hosting.',
  withdraw: 'It confirms withdrawing from your RoleRecord subscription.',
};

export interface Verifier {
  verify(token: string, ip: string | undefined): Promise<boolean>;
}

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/** Where every mail is sent: Resend, or the stand-in `RESEND_API_BASE` names. */
export function resendEndpoint(env: Env): string {
  return env.RESEND_API_BASE ? `${env.RESEND_API_BASE}/emails` : RESEND_ENDPOINT;
}
export const TURNSTILE_ENDPOINT = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** The only external reference any page here makes. */
export const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
export const TURNSTILE_FIELD = 'cf-turnstile-response';

export const DEFAULT_SIGN_IN_FROM = 'sign-in@rolerecord.com';

/** Nothing about the person is in the subject or the body. */
export const CODE_SUBJECT = 'Your RoleRecord code';
export function codeMail(code: string, purpose: CodeMailPurpose): Mail {
  const about = `It works for ten minutes. ${CODE_DOES[purpose]}\n\nNever give it to anyone; we never ask for it. If you did not ask for it, ignore this mail.\n`;
  return mail(CODE_SUBJECT, `Your RoleRecord code is ${code}. ${about}`, `${codeBlock(code)}\n${paragraphs(about)}`);
}

/**
 * A failed send throws, so no page claims a code is on its way. The response
 * body stays out of the error: it is the vendor's text about an address.
 * No `Idempotency-Key`: a retried sign-in mints a new code.
 */
export class ResendSender implements Sender {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly endpoint = RESEND_ENDPOINT,
  ) {}

  async send(to: string, code: string, purpose: CodeMailPurpose): Promise<void> {
    const { subject, text, html } = codeMail(code, purpose);
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: this.from,
        to: [to],
        subject,
        text,
        html,
      }),
    });
    if (!response.ok) {
      throw new Error(`rolerecord: the code could not be sent (${String(response.status)}).`);
    }
  }
}

// Fails closed: an unreachable siteverify answers false, since this route sends mail on a stranger's say-so.
export class TurnstileVerifier implements Verifier {
  constructor(private readonly secret: string) {}

  async verify(token: string, ip: string | undefined): Promise<boolean> {
    if (token === '') return false;
    const form = new URLSearchParams({ secret: this.secret, response: token });
    if (ip !== undefined && ip !== '') form.set('remoteip', ip);
    try {
      const response = await fetch(TURNSTILE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      if (!response.ok) return false;
      const body = (await response.json()) as { success?: unknown };
      return body.success === true;
    } catch {
      return false;
    }
  }
}

/** What `LogSender` puts before each code it writes, for `dev-mcp.mjs code` to find. */
export const OUTBOX_PREFIX = 'rolerecord-outbox ';

// The local server's mail: the code goes to the Worker's log, which `dev-mcp.mjs` reads back.
export class LogSender implements Sender {
  async send(to: string, code: string): Promise<void> {
    console.log(`${OUTBOX_PREFIX}${JSON.stringify({ to, code })}`);
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Only `wrangler dev` serves a loopback origin; production is routed by hostname, so never true there.
export function isLoopback(request: Request): boolean {
  return LOOPBACK.has(new URL(request.url).hostname);
}

/** A sender that delivers nowhere and remembers everything. Tests only. */
export class RecordingSender implements Sender {
  readonly sent: { to: string; code: string; purpose: CodeMailPurpose }[] = [];
  failing = false;

  async send(to: string, code: string, purpose: CodeMailPurpose): Promise<void> {
    if (this.failing) throw new Error('rolerecord: the code could not be sent (fake).');
    this.sent.push({ to, code, purpose });
  }

  codeFor(to: string): string | null {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      const one = this.sent[i];
      if (one !== undefined && one.to === to) return one.code;
    }
    return null;
  }

  reset(): void {
    this.sent.length = 0;
    this.failing = false;
  }
}

/** A verifier that answers whatever it was told to. Tests only. */
export class FakeVerifier implements Verifier {
  readonly seen: { token: string; ip: string | undefined }[] = [];
  answer = true;

  async verify(token: string, ip: string | undefined): Promise<boolean> {
    this.seen.push({ token, ip });
    return this.answer;
  }

  reset(): void {
    this.seen.length = 0;
    this.answer = true;
  }
}

export interface SignInDeps {
  readonly sender: Sender;
  readonly verifier: Verifier;
}

// The test seam: the vitest Workers pool runs the Worker in the suite's isolate,
// so they share this module. Bindings carry only JSON and the plugin has no
// `fetchMock`, so there is no other way in. Nothing in `src` may call
// `useSignInDeps`; a test asserts it.
let override: SignInDeps | null = null;

/** Tests only; `null` restores the real clients. */
export function useSignInDeps(deps: SignInDeps | null): void {
  override = deps;
}

// `wrangler types` types a var as its literal value in `wrangler.jsonc`; the
// runtime value is whatever the deploy or test binds, so read it widened.
function varOf(env: Env, name: 'TURNSTILE_SITE_KEY' | 'SIGN_IN_FROM' | 'TURNSTILE_CHECK'): string {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}

export function turnstileSiteKey(env: Env): string {
  return varOf(env, 'TURNSTILE_SITE_KEY');
}

/**
 * Fails closed: only the exact string `"off"` turns the check off; absent or a
 * typo leaves it on. Off means no widget, no script and no siteverify; the
 * address check, budgets and code are unchanged.
 */
export function turnstileCheckOn(env: Env): boolean {
  return varOf(env, 'TURNSTILE_CHECK') !== 'off';
}

// `''` means no widget and no script; renderers take this value and never read the env.
export function challengeSiteKey(env: Env): string {
  return turnstileCheckOn(env) ? turnstileSiteKey(env) : '';
}

// Missing any needed value serves the access-code path only, rather than a form
// that cannot work. With the check off, the Turnstile values are not needed.
// `EMAIL_HASH_KEY` is not one: without it only accounts still on a hash are not found.
export function signInConfigured(env: Env): boolean {
  const delivers = (env.RESEND_API_KEY ?? '') !== '';
  if (!turnstileCheckOn(env)) return delivers;
  return delivers && (env.TURNSTILE_SECRET ?? '') !== '' && turnstileSiteKey(env) !== '';
}

export function signInDeps(env: Env, request: Request): SignInDeps {
  if (override !== null) return override;
  return {
    sender: isLoopback(request) ? new LogSender() : new ResendSender(env.RESEND_API_KEY ?? '', signInFrom(env), resendEndpoint(env)),
    verifier: new TurnstileVerifier(env.TURNSTILE_SECRET ?? ''),
  };
}

export function signInFrom(env: Env): string {
  const configured = varOf(env, 'SIGN_IN_FROM');
  return configured === '' ? DEFAULT_SIGN_IN_FROM : configured;
}

// ---------------------------------------------------------------------------
// the address, and what is kept of it
// ---------------------------------------------------------------------------

/** RFC 5321's longest address. */
export const MAX_ADDRESS = 254;

// Never strip dots or `+tags`: guessing two addresses are one person can hand one person's record to another.
export function normaliseAddress(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * The daily code budget's key only, never an account's: one mailbox's `+tags`,
 * and on Gmail its dots, count as one, so variants cannot multiply its codes.
 */
export function budgetAddress(address: string): string {
  const at = address.lastIndexOf('@');
  const local = address.slice(0, at).replace(/\+.*$/, '');
  const domain = address.slice(at + 1);
  return domain === 'gmail.com' || domain === 'googlemail.com'
    ? `${local.replaceAll('.', '')}@gmail.com`
    : `${local}@${domain}`;
}

// Deliberately loose: delivery is the real test, and a strict pattern would refuse real mailboxes.
export function isAddress(value: string): boolean {
  if (value.length === 0 || value.length > MAX_ADDRESS) return false;
  if (/[\s<>",;]/.test(value)) return false;
  const parts = value.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (local === undefined || domain === undefined) return false;
  if (local === '' || domain === '') return false;
  return domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
}

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Address callers normalise first, as `emailHashOf` does.
export async function hmacHex(key: string, value: string): Promise<string> {
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', material, encoder.encode(value)));
}

export async function emailHashOf(env: Env, raw: string): Promise<string> {
  return hmacHex(env.EMAIL_HASH_KEY ?? '', normaliseAddress(raw));
}

// ---------------------------------------------------------------------------
// the code
// ---------------------------------------------------------------------------

export const CODE_TTL = 600_000;
/** Wrong codes before the sign-in is dead. */
export const CODE_ATTEMPTS = 5;
export const CODE_DIGITS = 6;

const CODE_SPACE = 10 ** CODE_DIGITS;
// Draws at or above the largest multiple of the code space in a uint32 are
// redrawn, so `% CODE_SPACE` is uniform.
const CODE_CEILING = Math.floor(2 ** 32 / CODE_SPACE) * CODE_SPACE;

export function newCode(): string {
  const draw = new Uint32Array(1);
  let value = CODE_CEILING;
  while (value >= CODE_CEILING) {
    crypto.getRandomValues(draw);
    value = draw[0] ?? 0;
  }
  return String(value % CODE_SPACE).padStart(CODE_DIGITS, '0');
}

export function isCode(value: string): boolean {
  return new RegExp(`^[0-9]{${String(CODE_DIGITS)}}$`).test(value);
}
