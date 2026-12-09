// Turnstile and Resend are the fakes freshRuntime() installs; their real clients are tested at the bottom against a stubbed fetch.
// Each case uses a unique address and posts a code request from a caller of its own: RL_SIGNIN_IP allows two a minute.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accessCodePage,
  addressColumns,
  anAddress,
  auditEvents,
  authorizePage,
  call,
  callAs,
  closeClients,
  deletePage,
  connectOverHttp,
  enrol,
  freshRuntime,
  hashOf,
  inRegistry,
  ORIGIN,
  pendingIn,
  pkce,
  postAccessCode,
  postConsent,
  postDeleteCode,
  postDeleteEmail,
  postFinish,
  postForm,
  postSignInCode,
  postSignInEmail,
  registerClient,
  registryEvents,
  registryStub,
  registryText,
  REDIRECT_URI,
  sender,
  signInByEmail,
  tenantForAddress,
  throughSetPage,
  TURNSTILE_TOKEN,
  textOf,
  tokenRequest,
  useEnv,
  verifier,
  workerFetch,
} from './harness.js';
import {
  budgetAddress,
  CODE_SUBJECT,
  codeMail,
  isAddress,
  newCode,
  normaliseAddress,
  OUTBOX_PREFIX,
  RESEND_ENDPOINT,
  ResendSender,
  signInConfigured,
  signInDeps,
  TURNSTILE_ENDPOINT,
  TURNSTILE_FIELD,
  TURNSTILE_SCRIPT,
  TurnstileVerifier,
  useSignInDeps,
} from '../src/signin.js';
import { env } from 'cloudflare:workers';
import type { AuditRecord } from '../src/audit.js';
import { renderConsentPage, renderSignInPage } from '../src/consent.js';
import { CODES_PER_DAY, EMAIL_LABEL } from '../src/registry.js';
import { sha256Hex } from '../src/secrets.js';

beforeEach(freshRuntime);
afterEach(closeClients);

function authKinds(records: readonly AuditRecord[]): string[] {
  return records.flatMap((record) => (record.ev === 'auth' ? [record.kind] : []));
}

async function upToSignIn(): Promise<{ pending: string; html: string }> {
  const client = await registerClient();
  const { challenge } = await pkce();
  const page = await authorizePage({ clientId: client.clientId, challenge });
  expect(page.status).toBe(200);
  return { pending: page.pending ?? '', html: page.html };
}

async function upToCode(address: string): Promise<{ pending: string; code: string }> {
  const { pending } = await upToSignIn();
  const sent = await postSignInEmail(pending, address);
  expect(sent.status, (await sent.clone().text()).slice(0, 300)).toBe(200);
  const html = await sent.text();
  const code = sender.codeFor(normaliseAddress(address));
  expect(code).not.toBeNull();
  return { pending: pendingIn(html) ?? '', code: code ?? '' };
}

const LEGAL_LINKS = ['https://rolerecord.com/privacy', 'https://rolerecord.com/terms', 'https://rolerecord.com/pl/privacy', 'https://rolerecord.com/pl/terms'];

describe('signing up and signing in [story:A2]', () => {
  it('C491 - #57 a new person signs up with an email code and reaches their empty career', async () => {
    const address = anAddress('newcomer');
    expect((await registryStub().status()).enrolled).toBe(0);
    expect(await tenantForAddress(address)).toBeNull();

    const connection = await signInByEmail(address);

    const status = await registryStub().status();
    expect(status.enrolled).toBe(1);
    expect(status.withEmail).toBe(1);
    const tenantId = await tenantForAddress(address);
    expect(tenantId).not.toBeNull();
    expect((await registryStub().list())[0]?.label).toBe(EMAIL_LABEL);

    const client = await connectOverHttp(connection.accessToken);
    const result = await client.callTool({ name: 'export_career_record', arguments: {} });
    expect(textOf(result)).toContain('version 0');

    // Recorded in their own object, not the shared registry, and by id only.
    const theirs = await auditEvents(tenantId ?? '');
    expect(authKinds(theirs)).toContain('signed_up');
    expect(JSON.stringify(theirs)).not.toContain(address);
  });

  it('C492 - #57 a returning person reaches the same account, however they type the address', async () => {
    const address = anAddress('returning');
    await signInByEmail(address);
    const first = await tenantForAddress(address);
    expect(first).not.toBeNull();

    await signInByEmail(`  ${address.toUpperCase()} `);

    expect((await registryStub().status()).enrolled).toBe(1);
    expect(await tenantForAddress(address)).toBe(first);
  });

  it('C493 - #57 five wrong codes end the sign-in, and the right one cannot revive it', async () => {
    const address = anAddress('guessed');
    const { pending, code } = await upToCode(address);

    // Not six digits, so not a guess: counting it would let a script burn someone's five attempts.
    const junk = await postSignInCode(pending, 'not-a-code');
    expect(junk.status).toBe(400);
    expect(await junk.text()).toContain('That code was not right');
    expect(authKinds(await registryEvents())).not.toContain('code_refused');

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const guess = String((Number(code) + attempt + 1) % 1_000_000).padStart(6, '0');
      const response = await postSignInCode(pending, guess);
      statuses.push(response.status);
      if (attempt === 4) expect(await response.text()).toContain('That connection request has expired');
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400]);

    const after = await postSignInCode(pending, code);
    expect(after.status).toBe(400);
    expect(await after.text()).toContain('That connection request has expired');

    expect((await registryStub().status()).enrolled).toBe(0);

    const kinds = authKinds(await registryEvents());
    expect(kinds).toContain('code_refused');
    expect(kinds).toContain('code_exhausted');
    expect(kinds.filter((kind) => kind === 'code_refused')).toHaveLength(4);
    expect(kinds.filter((kind) => kind === 'code_exhausted')).toHaveLength(1);
  });

  // The registry takes `now` per call, so the case ages the row instead of waiting.
  it('C494 - #57 a code past its ten minutes is refused as an expiry', async () => {
    const address = anAddress('slow');
    const { pending, code } = await upToCode(address);

    await inRegistry((sql) => {
      sql.exec('update pending set code_expires_at = ?', Date.now() - 1);
    });

    const response = await postSignInCode(pending, code);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('That connection request has expired');
    expect((await registryStub().status()).enrolled).toBe(0);
    expect((await registryStub().status()).pending).toBe(0);
  });

  it('C1491 - a code works for its whole ten minutes: its row lives as long as it', async () => {
    const address = anAddress('unhurried');
    const { pending, code } = await upToCode(address);
    // Nine minutes on: the row and the code both still live.
    await inRegistry((sql) => {
      sql.exec('update pending set expires_at = expires_at - 540000, code_expires_at = code_expires_at - 540000 where code_digest is not null');
    });
    const signedIn = await postSignInCode(pending, code);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.text()).toContain("You're set");
  });

  it('C495 - #57 a Turnstile token that does not verify sends no code at all', async () => {
    const address = anAddress('robot');
    verifier.answer = false;
    const { pending } = await upToSignIn();

    const response = await postSignInEmail(pending, address);

    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('The check did not pass. Try again.');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(html.replace(`value="${address}"`, '')).not.toContain(address);
    expect(sender.sent).toHaveLength(0);
    expect((await registryStub().status()).enrolled).toBe(0);
    expect(authKinds(await registryEvents())).toContain('turnstile_refused');

    // The token reached the verifier, so the refusal is the verifier's and not an unread field.
    expect(verifier.seen).toHaveLength(1);
    expect(verifier.seen[0]?.token).not.toBe('');
  });

  it('[story:A2.1] C1850 - a form without Turnstile\'s field, its script blocked, says so and sends nothing', async () => {
    const address = anAddress('blocked');
    const { pending } = await upToSignIn();

    const response = await postForm('/consent/email', { pending, email: address });

    expect(response.status).toBe(400);
    const html = (await response.text()).replace(/\s+/g, ' ');
    expect(html).toContain(
      'The security check from Cloudflare did not load. Reload the page; if it still fails, turn off blocking for this page or try another browser.',
    );
    expect(html).not.toContain('The check did not pass');
    expect(verifier.seen).toHaveLength(0);
    expect(sender.sent).toHaveLength(0);
    expect(authKinds(await registryEvents())).toContain('turnstile_missing');

    // An empty field is the script's, unfinished: the verifier's to refuse.
    verifier.answer = false;
    callAs();
    const empty = await postForm('/consent/email', { pending, email: address, [TURNSTILE_FIELD]: '' });
    expect(await empty.text()).toContain('The check did not pass. Try again.');
  });

  it('[story:A2.1] C1851 - every step one shows a refused request\'s address again, only in its field, on a page the browser does not keep', async () => {
    const address = anAddress('kept-typed');
    useEnv({ STRIPE_API_KEY: 'sk_test_rolerecord_stub', STRIPE_WEBHOOK_SECRET: 'whsec_test_rolerecord_stub' });
    const steps = [
      ['sign-in', async () => (await upToSignIn()).pending, '/consent/email'],
      ['delete', async () => (await deletePage()).pending ?? '', '/account/delete/email'],
      ['pay', async () => pendingIn(await (await call('/account/pay')).text()) ?? '', '/account/pay/email'],
      ['withdraw', async () => pendingIn(await (await call('/account/withdraw')).text()) ?? '', '/account/withdraw/email'],
    ] as const;
    for (const [flow, start, route] of steps) {
      callAs();
      const pending = await start();
      const refused = await postForm(route, { pending, email: ` ${address} ` });
      expect(refused.status, flow).toBe(400);
      expect(refused.headers.get('cache-control'), flow).toBe('no-store');
      const html = await refused.text();
      expect(html, flow).toContain('The security check from Cloudflare did not load.');
      expect(html, flow).toContain(`name="email" type="email" autocomplete="email" spellcheck="false" required value="${address}"`);
      expect(html.replace(`value="${address}"`, ''), flow).not.toContain(address);
    }
    expect(sender.sent).toEqual([]);
  });

  it('C1523 - Turnstile is told the caller\'s full IPv6 address, not its /64', async () => {
    const { pending } = await upToSignIn();
    const address = callAs('2001:db8:4:5:6:7:8:9');
    expect((await postSignInEmail(pending, anAddress('v6'))).status).toBe(200);
    expect(verifier.seen[0]?.ip).toBe(address);
  });

  it('C1528 - an address gets ten codes a day across sign-in and leaving; the eleventh is refused', async () => {
    const address = anAddress('insistent');
    for (let i = 0; i < CODES_PER_DAY; i += 1) {
      const pending = i % 2 === 0 ? (await upToSignIn()).pending : ((await deletePage()).pending ?? '');
      callAs();
      const post = i % 2 === 0 ? postSignInEmail : postDeleteEmail;
      expect((await post(pending, address)).status, `code ${String(i + 1)}`).toBe(200);
    }

    const { pending } = await upToSignIn();
    callAs();
    const refused = await postSignInEmail(pending, address);
    expect(refused.status).toBe(429);
    const html = await refused.text();
    expect(html).toContain('No code was sent. Try again after 00:00 UTC');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(sender.sent).toHaveLength(CODES_PER_DAY);
  });

  it('C1545 - a spent code budget says when it clears and how to reach support, in each flow\'s words', async () => {
    const address = anAddress('spent');
    const digest = await sha256Hex(address);
    await inRegistry((sql) =>
      sql.exec('insert into code_budget (digest, day, sent) values (?, ?, ?)', digest, new Date().toISOString().slice(0, 10), CODES_PER_DAY),
    );
    const steps = [
      ['sign-in', async () => (await upToSignIn()).pending, '/consent/email', 'or write to support@rolerecord.com.'],
      ['delete', async () => (await deletePage()).pending ?? '', '/account/delete/email', 'once you show the account is yours, we delete it.'],
    ] as const;
    for (const [flow, start, route, ending] of steps) {
      const pending = await start();
      callAs();
      const refused = await postForm(route, { pending, email: address, [TURNSTILE_FIELD]: TURNSTILE_TOKEN });
      expect(refused.status, flow).toBe(429);
      expect(refused.headers.get('cache-control'), flow).toBe('no-store');
      const html = (await refused.text()).replace(/\s+/g, ' ');
      expect(html, flow).toContain('No code was sent. Try again after 00:00 UTC');
      expect(html, flow).toContain(ending.replace('support@rolerecord.com', '<a href="mailto:support@rolerecord.com">support@rolerecord.com</a>'));
    }
    expect(sender.sent).toEqual([]);
  });

  it('C1533 - a budget key drops +tags on every domain, and Gmail\'s dots too', () => {
    expect(budgetAddress('me+cv@example.test')).toBe('me@example.test');
    expect(budgetAddress('m.e@example.test')).toBe('m.e@example.test');
    expect(budgetAddress('m.e+1@gmail.com')).toBe('me@gmail.com');
    expect(budgetAddress('m.e@googlemail.com')).toBe('me@gmail.com');
    expect(budgetAddress('me@gmail.com')).toBe('me@gmail.com');
  });

  it('C1534 - an address\'s plus tags and Gmail dots share its ten codes, yet sign in to accounts of their own', async () => {
    const me = `me${crypto.randomUUID().slice(0, 6)}`;
    const dotted = `${me.slice(0, 1)}.${me.slice(1)}@gmail.com`;
    await signInByEmail(`${me}+1@gmail.com`);
    await signInByEmail(dotted);
    const first = await tenantForAddress(`${me}+1@gmail.com`);
    const second = await tenantForAddress(dotted);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first).not.toBe(second);

    for (let i = 2; i < CODES_PER_DAY; i += 1) {
      const { pending } = await upToSignIn();
      callAs();
      expect((await postSignInEmail(pending, `${me}+${String(i)}@gmail.com`)).status).toBe(200);
    }
    const { pending } = await upToSignIn();
    callAs();
    expect((await postSignInEmail(pending, `${me}@gmail.com`)).status).toBe(429);
  });

  it('C1536 - a leaving flow\'s pending id posted to sign-in mails that flow\'s words; a confirm step\'s id mails nothing', async () => {
    const address = anAddress('leaving');
    const { pending } = await deletePage();
    callAs();
    expect((await postSignInEmail(pending ?? '', address)).status).toBe(200);
    const signIn = await upToSignIn();
    callAs();
    expect((await postSignInEmail(signIn.pending, anAddress('joining'))).status).toBe(200);
    expect(sender.sent.map((one) => one.purpose)).toEqual(['delete', 'sign-in']);

    const confirm = pendingIn(await (await postDeleteCode(pending ?? '', sender.codeFor(address) ?? '')).text());
    expect(confirm).not.toBeNull();
    callAs();
    expect((await postSignInEmail(confirm ?? '', address)).status).toBe(400);
    expect(sender.sent).toHaveLength(2);
  });

  it('C1530 - requests with made-up pending ids spend none of an address\'s codes', async () => {
    const address = anAddress('owner');
    for (let i = 0; i < 2 * CODES_PER_DAY; i += 1) {
      callAs();
      expect((await postSignInEmail(`glp_junk${String(i)}`, address)).status).toBe(400);
    }
    const { pending } = await upToSignIn();
    callAs();
    expect((await postSignInEmail(pending, address)).status).toBe(200);
    expect(sender.sent).toHaveLength(1);
  });

  it('C1531 - the code budget holds the address only as its SHA-256, with the day and the count', async () => {
    const address = anAddress('counted');
    const { pending } = await upToSignIn();
    expect((await postSignInEmail(pending, address)).status).toBe(200);
    const rows = await inRegistry((sql) => sql.exec('select * from code_budget').toArray());
    expect(rows).toEqual([{ digest: await sha256Hex(address), day: new Date().toISOString().slice(0, 10), sent: 1 }]);
  });

  it('C497 - #57 the access-code path still works, through the page that was added', async () => {
    const person = await enrol('Alice');
    const client = await registerClient();
    const { challenge } = await pkce();
    const page = await authorizePage({ clientId: client.clientId, challenge });
    const access = await accessCodePage(page.pending ?? '');
    expect(access.html).toContain('Your RoleRecord access code');

    const consented = await postConsent(page.pending ?? '', person.code);
    expect(consented.status).toBe(302);
    expect(new URL(consented.headers.get('location') ?? '').searchParams.get('code')).not.toBe('');

    const status = await registryStub().status();
    expect(status.enrolled).toBe(1);
    expect(status.withEmail).toBe(0);
  });

  // Checks the raw text of every table, and the local part alone, so a leak into any column fails.
  it('C1380 - the address is kept once, on its account, with no hash; no other registry row and no audit row holds it', async () => {
    const address = anAddress('private');
    const local = address.split('@')[0] ?? '';
    await signInByEmail(`  ${address.toUpperCase()} `);
    const tenantId = (await tenantForAddress(address)) ?? '';
    expect(tenantId).not.toBe('');

    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });
    const registry = await registryText();
    expect(registry.split('\n').filter((row) => row.includes(local))).toHaveLength(1);
    expect(registry).not.toContain(address.toUpperCase());
    expect(registry).not.toContain(await hashOf(address));

    const theirs = JSON.stringify(await auditEvents(tenantId));
    for (const needle of [address, local, 'example.test']) {
      expect(theirs, `audit contains ${needle}`).not.toContain(needle);
    }
    expect(theirs).toContain(tenantId);
  });
});

describe('the pages', () => {
  it('C499 - #57 Turnstile is on step one only, and it is the only host any page names', async () => {
    const { pending, html } = await upToSignIn();

    expect(html).toContain(`<script src="${TURNSTILE_SCRIPT}" async defer></script>`);
    expect(html).toContain('class="cf-turnstile" data-sitekey="1x00000000000000000000AA"');
    expect(html).toContain('<form method="post" action="/consent/email">');
    expect(html).toContain('Have an access code?');
    for (const found of html.match(/https:\/\/[^"'\s]+/g) ?? []) {
      expect(found.startsWith('https://challenges.cloudflare.com/') || LEGAL_LINKS.includes(found), found).toBe(true);
    }
    expect(html).not.toContain('http://');

    const access = await accessCodePage(pending);
    expect(access.html).not.toContain('<script');
    for (const found of access.html.match(/https:\/\/[^"'\s]+/g) ?? []) expect(LEGAL_LINKS, found).toContain(found);

    const address = anAddress('quiet');
    const sent = await postSignInEmail(pending, address);
    const step = await sent.text();
    expect(step).toContain('<form method="post" action="/consent/code">');
    expect(step).not.toContain('<script');
    expect(step).not.toContain('https://');
    // #444: the address only in the hidden field that carries it to the checkout.
    expect(step).toContain(`<input type="hidden" name="email" value="${address}">`);
    expect(step.replace(`value="${address}"`, '')).not.toContain(address);
    expect(step).not.toContain(sender.codeFor(address) ?? 'no-code-was-sent');
  });

  // completeAuthorization runs only when the person leaves step three, so step three carries no authorization code.
  it('C500 - #57 an access-code person links an address to the account they already have', async () => {
    const person = await enrol('Alice');
    const address = anAddress('linking');
    const client = await registerClient();
    const { verifier: pkceVerifier, challenge } = await pkce();
    const page = await authorizePage({ clientId: client.clientId, challenge });

    const stepThree = await postAccessCode(page.pending ?? '', person.code);
    expect(stepThree.status).toBe(200);
    const linkHtml = await stepThree.text();
    expect(linkHtml).toContain('<h1>Signed in</h1>');
    expect(linkHtml).toContain('link an email address to this account');
    expect(linkHtml).toContain('action="/consent/finish"');
    expect(linkHtml).not.toContain('claude.ai');
    expect(linkHtml).not.toContain('code=');

    const finish = pendingIn(linkHtml) ?? '';
    const sent = await postSignInEmail(finish, address);
    expect(sent.status, (await sent.clone().text()).slice(0, 300)).toBe(200);
    const codePending = pendingIn(await sent.text()) ?? '';

    const done = await throughSetPage(await postSignInCode(codePending, sender.codeFor(address) ?? ''));
    expect(done.status).toBe(302);

    const status = await registryStub().status();
    expect(status.enrolled).toBe(1);
    expect(status.withEmail).toBe(1);
    expect(await tenantForAddress(address)).toBe(person.tenantId);
    expect(authKinds(await auditEvents(person.tenantId))).toContain('email_linked');

    const authCode =
      new URL(done.headers.get('location') ?? '').searchParams.get('code') ?? '';
    expect(authCode).not.toBe('');
    const token = await tokenRequest({
      grant_type: 'authorization_code',
      code: authCode,
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
      ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }),
      code_verifier: pkceVerifier,
    });
    expect(token.status, JSON.stringify(token.body)).toBe(200);
  });

  it('C501 - #57 the finish id redirects once and is spent', async () => {
    const person = await enrol('Alice');
    const client = await registerClient();
    const { challenge } = await pkce();
    const page = await authorizePage({ clientId: client.clientId, challenge });
    const stepThree = await postAccessCode(page.pending ?? '', person.code);
    const finish = pendingIn(await stepThree.text()) ?? '';
    expect(finish).toMatch(/^glf_[A-Za-z0-9_-]{43}$/);

    const first = await postFinish(finish);
    expect(first.status).toBe(302);

    const second = await postFinish(finish);
    expect(second.status).toBe(400);
    expect(await second.text()).toContain('That connection request has expired');
  });
});

describe('a form posted from another site', () => {
  const STEPS = ['/consent/signin', '/consent/email', '/account/delete/email', '/account/delete/confirm'];

  function postFrom(path: string, origin: string | null, fields: Record<string, string>): Promise<Response> {
    callAs();
    return call(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(origin === null ? {} : { origin }),
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    });
  }

  it('C1537 - a browser step posted with another origin, or the opaque null one, is refused and touches nothing', async () => {
    const address = anAddress('victim');
    const { pending } = await upToSignIn();
    const before = await registryText();
    for (const origin of ['https://evil.example', 'null']) {
      for (const path of STEPS) {
        const refused = await postFrom(path, origin, { pending, email: address, [TURNSTILE_FIELD]: TURNSTILE_TOKEN });
        expect(refused.status, `${origin} ${path}`).toBe(403);
        expect(await refused.text(), `${origin} ${path}`).toContain('Request expired');
      }
    }
    expect(await registryText()).toBe(before);
    expect(sender.sent).toEqual([]);
    expect(verifier.seen).toEqual([]);
  });

  it('C1538 - the same steps posted from this origin, or with no origin, work as before', async () => {
    for (const origin of [ORIGIN, null]) {
      const address = anAddress('owner');
      const { pending } = await upToSignIn();
      expect((await postFrom('/consent/signin', origin, { pending })).status, String(origin)).toBe(200);
      const sent = await postFrom('/consent/email', origin, { pending, email: address, [TURNSTILE_FIELD]: TURNSTILE_TOKEN });
      expect(sent.status, String(origin)).toBe(200);
      expect(sender.codeFor(address), String(origin)).not.toBeNull();
      const leaving = (await deletePage()).pending ?? '';
      const left = await postFrom('/account/delete/email', origin, { pending: leaving, email: address, [TURNSTILE_FIELD]: TURNSTILE_TOKEN });
      expect(left.status, String(origin)).toBe(200);
    }
  });
});

describe('the two clients, against what the vendors document', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubFetch(reply: Response): { calls: Request[] } {
    const calls: Request[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      calls.push(request);
      return reply.clone();
    }) as typeof fetch;
    return { calls };
  }

  // Pinned to https://resend.com/docs/api-reference/emails/send-email.
  it('C502 - #57 ResendSender posts the documented Resend request', async () => {
    const stub = stubFetch(Response.json({ id: 'a-message-id' }, { status: 200 }));

    await new ResendSender('re_test_key', 'sign-in@rolerecord.com').send('alex@example.test', '123456', 'delete');

    expect(stub.calls).toHaveLength(1);
    const request = stub.calls[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe(RESEND_ENDPOINT);
    expect(request?.headers.get('authorization')).toBe('Bearer re_test_key');
    expect(request?.headers.get('content-type')).toBe('application/json');
    const body = (await request?.json()) as Record<string, unknown>;
    expect(body).toEqual({
      from: 'sign-in@rolerecord.com',
      to: ['alex@example.test'],
      subject: CODE_SUBJECT,
      text: codeMail('123456', 'delete').text,
      html: codeMail('123456', 'delete').html,
    });
    expect(String(body['text'])).toContain('It confirms deleting your RoleRecord account.');

    // A throw, so the caller can say "not sent" instead of claiming a code is on its way.
    stubFetch(new Response('nope', { status: 422 }));
    await expect(
      new ResendSender('re_test_key', 'sign-in@rolerecord.com').send('alex@example.test', '123456', 'sign-in'),
    ).rejects.toThrow('could not be sent');
  });

  // Pinned to https://developers.cloudflare.com/turnstile/get-started/server-side-validation/.
  it('C503 - #57 TurnstileVerifier posts the documented siteverify request', async () => {
    const stub = stubFetch(Response.json({ success: true, hostname: 'app.rolerecord.com' }));

    expect(await new TurnstileVerifier('0x-secret').verify('a-token', '203.0.113.5')).toBe(true);

    expect(stub.calls).toHaveLength(1);
    const request = stub.calls[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe(TURNSTILE_ENDPOINT);
    expect(request?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const sent = new URLSearchParams(await (request?.text() ?? Promise.resolve('')));
    expect([...sent.keys()].sort()).toEqual(['remoteip', 'response', 'secret']);
    expect(sent.get('secret')).toBe('0x-secret');
    expect(sent.get('response')).toBe('a-token');
    expect(sent.get('remoteip')).toBe('203.0.113.5');

    const noIp = stubFetch(Response.json({ success: true }));
    await new TurnstileVerifier('0x-secret').verify('a-token', undefined);
    expect([...new URLSearchParams(await (noIp.calls[0]?.text() ?? '')).keys()].sort()).toEqual([
      'response',
      'secret',
    ]);

    stubFetch(Response.json({ success: false, 'error-codes': ['invalid-input-response'] }));
    expect(await new TurnstileVerifier('0x-secret').verify('a-token', undefined)).toBe(false);
    stubFetch(new Response('', { status: 500 }));
    expect(await new TurnstileVerifier('0x-secret').verify('a-token', undefined)).toBe(false);
    globalThis.fetch = (() => Promise.reject(new Error('unreachable'))) as unknown as typeof fetch;
    expect(await new TurnstileVerifier('0x-secret').verify('a-token', undefined)).toBe(false);
    const none = stubFetch(Response.json({ success: true }));
    expect(await new TurnstileVerifier('0x-secret').verify('', undefined)).toBe(false);
    expect(none.calls).toHaveLength(0);
  });

  // Normalisation must not canonicalise: dots and +tags are the mail server's business, and folding them could hand one person's graph to another.
  it('C504 - #57 the address is trimmed and lower-cased only, and the code is six uniform digits', () => {
    expect(normaliseAddress('  Alex.Rivera+CV@Example.TEST ')).toBe('alex.rivera+cv@example.test');
    expect(normaliseAddress('a.b@example.test')).not.toBe(normaliseAddress('ab@example.test'));
    expect(normaliseAddress('a+x@example.test')).not.toBe(normaliseAddress('a@example.test'));

    for (const good of ['a@b.co', 'alex.rivera+cv@example.test', `${'a'.repeat(60)}@example.test`]) {
      expect(isAddress(good), good).toBe(true);
    }
    for (const bad of [
      '',
      'alex',
      'alex@',
      '@example.test',
      'alex@example',
      'alex@.test',
      'alex@example.',
      'a b@example.test',
      'a@b.co, c@d.co',
      '"alex"@example.test',
      `${'a'.repeat(250)}@example.test`,
    ]) {
      expect(isAddress(bad), bad).toBe(false);
    }

    const codes = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      const code = newCode();
      expect(code).toMatch(/^[0-9]{6}$/);
      codes.add(code);
    }
    expect(codes.size).toBeGreaterThan(900);
  });

  // Asserted on signInConfigured and renderSignInPage: mutating the runtime's env would leak into later cases.
  it('C1381 - all three or none: an unconfigured deployment offers only the access code; EMAIL_HASH_KEY is not one', () => {
    const full = {
      RESEND_API_KEY: 'k',
      TURNSTILE_SECRET: 's',
      TURNSTILE_SITE_KEY: 'site',
    };
    expect(signInConfigured(full as unknown as Env)).toBe(true);
    for (const missing of Object.keys(full)) {
      const partial = { ...full, [missing]: '' };
      expect(signInConfigured(partial as unknown as Env), missing).toBe(false);
    }
    expect(signInConfigured({} as unknown as Env)).toBe(false);

    const off = renderSignInPage({ pending: 'glp_x', siteKey: '', available: false });
    expect(off).toContain('Signing in by email is not available on this server');
    expect(off).toContain('Have an access code?');
    expect(off).not.toContain('<script');
    for (const found of off.match(/https:\/\/[^"'\s]+/g) ?? []) expect(LEGAL_LINKS, found).toContain(found);
    expect(off).not.toContain('action="/consent/email"');
  });

  it('C1548 - the sign-in and access-code pages say to go on only if the person started connecting just now', () => {
    const line = 'Go on only if you started connecting RoleRecord yourself, just now.';
    for (const [where, html] of [
      ['sign-in', renderSignInPage({ pending: 'p', siteKey: 's', available: true })],
      ['sign-in, unavailable', renderSignInPage({ pending: 'p', siteKey: '', available: false })],
      ['access code', renderConsentPage({ pending: 'p' })],
    ] as const) {
      expect(html.replace(/\s+/g, ' '), where).toContain(line);
      expect(html, where).not.toMatch(/Claude/);
    }
  });

  it('C1382 - #410 the sign-in page asks for acceptance next to its button, and says the address is kept to know the account', () => {
    const html = renderSignInPage({ pending: 'glp_x', siteKey: 'site', available: true }).replace(/\s+/g, ' ');
    expect(html).toContain(
      '<button type="submit">Send me a code</button> <p class="note">By continuing you agree to the <a href="https://rolerecord.com/terms" target="_blank" rel="noopener">Terms</a> and have read the <a href="https://rolerecord.com/privacy" target="_blank" rel="noopener">Privacy policy</a>, both last changed 9 December 2026.</p> </form>',
    );
    expect(html).toContain('We keep your email address to know which account is yours');
    expect(html).not.toContain('keyed hash');
    expect(html).not.toMatch(/<strong>not<\/strong> stored/);
    expect(html).toMatch(/its own provider, under that provider's terms and your settings there, training included/);
    const access = renderConsentPage({ pending: 'glp_x' }).replace(/\s+/g, ' ');
    expect(access).toContain(
      '<button type="submit">Connect</button> <p class="note">By continuing you agree to the <a href="https://rolerecord.com/terms" target="_blank" rel="noopener">Terms</a> and have read the <a href="https://rolerecord.com/privacy" target="_blank" rel="noopener">Privacy policy</a>, both last changed 9 December 2026.</p> </form>',
    );
  });

  it('C1610 - the sign-in disclosure says the service is free and the address is used only for the account, nothing of job offers or statistics', () => {
    const html = renderSignInPage({ pending: 'glp_x', siteKey: 'site', available: true }).replace(/\s+/g, ' ');
    expect(html).toContain('use it only to sign you in and to write to you about your account.');
    expect(html).toContain('RoleRecord is free.');
    expect(html).not.toMatch(/job offer|statistic|employer|job board|anonymous/i);
  });

  it('#415 the sign-in and access-code pages name the Polish terms and privacy policy beside the English ones', () => {
    const html = renderSignInPage({ pending: 'glp_x', siteKey: 'site', available: true }).replace(/\s+/g, ' ');
    expect(html).toContain('<a href="https://rolerecord.com/pl/terms" target="_blank" rel="noopener">Regulamin</a>');
    expect(html).toContain('<a href="https://rolerecord.com/pl/privacy" target="_blank" rel="noopener">Polityka prywatności</a>');
    expect(renderConsentPage({ pending: 'glp_x' }).replace(/\s+/g, ' ')).toContain('rolerecord.com/pl/terms');
  });
});

describe('the local outbox (#232)', () => {
  const LOCAL = 'http://127.0.0.1:8787';
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  let logged: string[] = [];
  let outbound: string[] = [];

  beforeEach(() => {
    logged = [];
    outbound = [];
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      outbound.push(request.url);
      return realFetch(request);
    }) as typeof fetch;
    useSignInDeps(null);
    useEnv({ TURNSTILE_CHECK: 'off' });
  });
  afterEach(() => {
    console.log = realLog;
    globalThis.fetch = realFetch;
  });

  function codeIn(address: string): string {
    const line = logged.filter((one) => one.startsWith(OUTBOX_PREFIX)).at(-1) ?? '';
    const sent = JSON.parse(line.slice(OUTBOX_PREFIX.length)) as { to: string; code: string };
    expect(sent.to).toBe(address);
    return sent.code;
  }

  function postLocal(path: string, fields: Record<string, string>): Promise<Response> {
    return workerFetch(
      new Request(`${LOCAL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
        redirect: 'manual',
      }),
    );
  }

  it('C1103 - #232 a loopback origin writes the code to the log; every other origin sends it by Resend', async () => {
    for (const url of ['http://127.0.0.1:8787/x', 'http://localhost:8787/x', 'http://[::1]:8787/x']) {
      const { sender: local } = signInDeps(env, new Request(url));
      expect(local, url).not.toBeInstanceOf(ResendSender);
      await local.send('alex@example.test', '123456', 'sign-in');
      expect(codeIn('alex@example.test')).toBe('123456');
    }
    expect(outbound).toHaveLength(0);
    for (const url of [
      'https://app.rolerecord.com/x',
      'http://app.rolerecord.com/x',
      'https://127.0.0.1.example.test/x',
      'https://localhost.example.test/x',
    ]) {
      expect(signInDeps(env, new Request(url)).sender, url).toBeInstanceOf(ResendSender);
    }
  });

  it('C1104 - #232 on a loopback origin a person signs up by email and deletes the account, with no fake and no mail', async () => {
    const address = anAddress('local');
    const client = await registerClient();
    const { challenge } = await pkce();
    const page = await authorizePage({ clientId: client.clientId, challenge });

    callAs();
    const sent = await postLocal('/consent/email', { pending: page.pending ?? '', email: address });
    expect(sent.status, (await sent.clone().text()).slice(0, 300)).toBe(200);
    const signedIn = await postLocal('/consent/code', {
      pending: pendingIn(await sent.text()) ?? '',
      code: codeIn(address),
    });
    expect((await throughSetPage(signedIn)).status).toBe(302);
    const tenantId = await tenantForAddress(address);
    expect(tenantId).not.toBeNull();

    callAs();
    const first = await workerFetch(new Request(`${LOCAL}/account/delete`));
    const asked = await postLocal('/account/delete/email', {
      pending: pendingIn(await first.text()) ?? '',
      email: address,
    });
    expect(asked.status).toBe(200);
    const confirm = await postLocal('/account/delete/code', {
      pending: pendingIn(await asked.text()) ?? '',
      code: codeIn(address),
    });
    expect(confirm.status).toBe(200);
    const done = await postLocal('/account/delete/confirm', { pending: pendingIn(await confirm.text()) ?? '' });
    expect(done.status).toBe(200);

    expect(await tenantForAddress(address)).toBeNull();
    expect(await registryText()).not.toContain(tenantId ?? '');
    expect(outbound.filter((url) => !url.startsWith(LOCAL))).toHaveLength(0);
  });
});
