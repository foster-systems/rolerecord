// `TURNSTILE_CHECK: "off"` in `wrangler.jsonc` switches the check off with no
// code change. The suite binds it on (`vitest.config.ts`); cases here lay the
// var over the bound env with `useEnv`, so both settings run the real Worker.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  anAddress,
  authorizePage,
  callAs,
  closeClients,
  connectOverHttp,
  deletePage,
  enrol,
  freshRuntime,
  leaveByEmail,
  pkce,
  postAccessCode,
  postDeleteEmail,
  postSignInEmail,
  registerClient,
  registryEvents,
  registryStub,
  sender,
  signInByEmail,
  storeTables,
  tenantForAddress,
  textOf,
  useEnv,
  verifier,
} from './harness.js';
import {
  challengeSiteKey,
  signInConfigured,
  TURNSTILE_SCRIPT,
  turnstileCheckOn,
} from '../src/signin.js';
import { renderLinkPage, renderSignInPage } from '../src/consent.js';
import { DELETE_EMAIL_ROUTE, renderLeavePage } from '../src/account.js';
import { CODES_PER_DAY } from '../src/registry.js';
import wranglerText from '../wrangler.jsonc?raw';

beforeEach(freshRuntime);
afterEach(closeClients);

const OFF = { TURNSTILE_CHECK: 'off' } as const;
const ON = { TURNSTILE_CHECK: 'on' } as const;

function envWith(vars: Record<string, string>): Env {
  return vars as unknown as Env;
}

async function upToSignIn(): Promise<{ pending: string; html: string }> {
  const client = await registerClient();
  const { challenge } = await pkce();
  const page = await authorizePage({ clientId: client.clientId, challenge });
  expect(page.status, page.html.slice(0, 200)).toBe(200);
  return { pending: page.pending ?? '', html: page.html };
}

function expectNoChallenge(html: string, what: string): void {
  expect(html, what).not.toContain('cf-turnstile');
  expect(html, what).not.toContain('<script');
  expect(html, what).not.toContain('challenges.cloudflare.com');
  for (const found of html.match(/https:\/\/[^"'\s]+/g) ?? []) {
    expect(['https://rolerecord.com/privacy', 'https://rolerecord.com/terms', 'https://rolerecord.com/pl/privacy', 'https://rolerecord.com/pl/terms'], what).toContain(found);
  }
}

function expectChallenge(html: string, what: string): void {
  expect(html, what).toContain('class="cf-turnstile" data-sitekey="1x00000000000000000000AA"');
  expect(html, what).toContain(`<script src="${TURNSTILE_SCRIPT}" async defer></script>`);
}

// The limiter's window is the wall-clock minute, so a budget spent across the
// boundary gets a 200 where a 429 is asserted.
async function withinOneMinute(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 3_000) await new Promise((resolve) => setTimeout(resolve, left + 50));
}

function declaredVars(): Record<string, string> {
  const config = JSON.parse(wranglerText.replaceAll(/^\s*\/\/.*$/gm, '')) as {
    vars?: Record<string, string>;
  };
  return config.vars ?? {};
}

describe('the switch', () => {
  // Fails closed: a mistyped switch must leave the form guarded.
  it('C968 - #90 only the exact string "off" switches the check off; absent, "on" and anything else leave it on', () => {
    expect(turnstileCheckOn(envWith({ TURNSTILE_CHECK: 'off' }))).toBe(false);
    expect(turnstileCheckOn(envWith({}))).toBe(true);
    for (const value of ['on', '', 'OFF', 'Off', ' off', 'off ', 'false', '0', 'no', 'disabled']) {
      expect(turnstileCheckOn(envWith({ TURNSTILE_CHECK: value })), JSON.stringify(value)).toBe(true);
    }
    expect(turnstileCheckOn({ TURNSTILE_CHECK: false } as unknown as Env)).toBe(true);

    const keyed = { TURNSTILE_SITE_KEY: 'site' };
    expect(challengeSiteKey(envWith({ ...keyed, TURNSTILE_CHECK: 'off' }))).toBe('');
    expect(challengeSiteKey(envWith({ ...keyed, TURNSTILE_CHECK: 'on' }))).toBe('site');
    expect(challengeSiteKey(envWith(keyed))).toBe('site');
  });

  // With the check off, the mail and hash keys alone decide: they deliver a code
  // and keep the person.
  it('C1383 - sign-in needs all three values with the check on and only the mail key with it off; never EMAIL_HASH_KEY', () => {
    const full = {
      RESEND_API_KEY: 'k',
      TURNSTILE_SECRET: 's',
      TURNSTILE_SITE_KEY: 'site',
    };
    for (const on of [{ ...full, TURNSTILE_CHECK: 'on' }, full, { ...full, TURNSTILE_CHECK: 'OFF' }]) {
      expect(signInConfigured(envWith(on))).toBe(true);
      for (const missing of Object.keys(full)) {
        expect(signInConfigured(envWith({ ...on, [missing]: '' })), `on, no ${missing}`).toBe(false);
      }
    }

    const off = { ...full, TURNSTILE_CHECK: 'off' };
    expect(signInConfigured(envWith(off))).toBe(true);
    expect(signInConfigured(envWith({ RESEND_API_KEY: 'k', TURNSTILE_CHECK: 'off' }))).toBe(true);
    expect(signInConfigured(envWith({ ...off, TURNSTILE_SECRET: '', TURNSTILE_SITE_KEY: '' }))).toBe(true);
    expect(signInConfigured(envWith({ ...off, RESEND_API_KEY: '' })), 'off, no RESEND_API_KEY').toBe(false);
    expect(signInConfigured(envWith({ TURNSTILE_CHECK: 'off' }))).toBe(false);
  });

  it('C1093 - #173 wrangler.jsonc ships the check on with the site key, and sign-in then needs all three values', () => {
    const vars = declaredVars();
    expect(vars['TURNSTILE_CHECK']).toBe('on');
    expect(vars['TURNSTILE_SITE_KEY'] ?? '').not.toBe('');
    expect(turnstileCheckOn(envWith(vars))).toBe(true);
    expect(challengeSiteKey(envWith(vars))).toBe(vars['TURNSTILE_SITE_KEY']);
    const keys = { RESEND_API_KEY: 'k' };
    expect(signInConfigured(envWith({ ...vars, ...keys }))).toBe(false);
    expect(signInConfigured(envWith({ ...vars, ...keys, TURNSTILE_SECRET: 's' }))).toBe(true);
  });
});

describe('the check as shipped (#173)', () => {
  const SHIPPED = { TURNSTILE_CHECK: declaredVars()['TURNSTILE_CHECK'] ?? '' };

  it('C1094 - #173 with the shipped switch, sign-in, the link offer and the delete page all carry the widget', async () => {
    useEnv(SHIPPED);
    expectChallenge((await upToSignIn()).html, 'step one');

    const person = await enrol('Alice');
    const { pending } = await upToSignIn();
    const linkPage = await (await postAccessCode(pending, person.code)).text();
    expect(linkPage).toContain('<form method="post" action="/consent/email">');
    expectChallenge(linkPage, 'link offer');

    expectChallenge((await deletePage()).html, 'delete page');
  });

  it('C1095 - #173 with the shipped switch, a refused token sends no code from sign-in or the delete page', async () => {
    useEnv(SHIPPED);
    verifier.answer = false;

    const signIn = await postSignInEmail((await upToSignIn()).pending, anAddress('robot'));
    expect(signIn.status).toBe(400);
    expect(await signIn.text()).toContain('The check did not pass. Try again.');

    const leave = await postDeleteEmail((await deletePage()).pending ?? '', anAddress('robot-leaving'));
    expect(leave.status).toBe(400);
    expect(await leave.text()).toContain('The check did not pass. Try again.');

    expect(verifier.seen).toHaveLength(2);
    expect(sender.sent).toHaveLength(0);
  });
});

describe('the pages', () => {
  it('C971 - #90 step one at /authorize has no widget and loads no script with the check off, and has both with it on', async () => {
    useEnv(OFF);
    const off = await upToSignIn();
    expect(off.html).toContain('<form method="post" action="/consent/email">');
    expect(off.html).toContain('name="email"');
    expect(off.html).toContain('Have an access code?');
    expect(off.html).not.toContain('not available on this server');
    expectNoChallenge(off.html, 'step one, off');

    for (const vars of [ON, { TURNSTILE_CHECK: 'OFF' }, {}]) {
      useEnv(vars);
      const on = await upToSignIn();
      expect(on.html).toContain('<form method="post" action="/consent/email">');
      expectChallenge(on.html, `step one, ${JSON.stringify(vars)}`);
    }
  });

  it('C972 - #90 the link offer after an access code has no widget with the check off and has it with the check on', async () => {
    const person = await enrol('Alice');
    for (const [vars, on] of [
      [OFF, false],
      [ON, true],
    ] as const) {
      useEnv(vars);
      callAs();
      const { pending } = await upToSignIn();
      const response = await postAccessCode(pending, person.code);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('Signed in');
      expect(html).toContain('<form method="post" action="/consent/email">');
      if (on) expectChallenge(html, 'link page, on');
      else expectNoChallenge(html, 'link page, off');
    }
  });

  it('C973 - #90 the delete page has no widget and loads no script with the check off, and has both with it on', async () => {
    useEnv(OFF);
    const off = await deletePage();
    expect(off.status).toBe(200);
    expect(off.html).toContain(`<form method="post" action="${DELETE_EMAIL_ROUTE}">`);
    expect(off.pending).not.toBeNull();
    expectNoChallenge(off.html, 'delete page, off');

    useEnv(ON);
    const on = await deletePage();
    expect(on.html).toContain(`<form method="post" action="${DELETE_EMAIL_ROUTE}">`);
    expectChallenge(on.html, 'delete page, on');
  });

  it('C974 - #90 all three step-one renderers draw no widget and no script for an empty site key and both for a real one', () => {
    const drawn = {
      'sign-in': (siteKey: string) => renderSignInPage({ pending: 'glp_x', siteKey, available: true }),
      link: (siteKey: string) => renderLinkPage({ finish: 'glf_x', siteKey, available: true }),
      leave: (siteKey: string) => renderLeavePage({ pending: 'gld_x', siteKey, available: true }),
    };
    for (const [name, render] of Object.entries(drawn)) {
      const off = render('');
      expect(off, name).toContain('name="email"');
      expect(off, name).toContain('<button type="submit">Send me a code</button>');
      expectNoChallenge(off, name);
      expect(off, name).toMatch(/required>\n\s+<button type="submit">Send me a code/);

      const on = render('site');
      expect(on, name).toContain('class="cf-turnstile" data-sitekey="site"');
      const hosts = [...on.matchAll(/https:\/\/[^"]+/g)].map((match) => match[0]);
      expect(hosts.filter((url) => !url.startsWith('https://rolerecord.com/')), name).toEqual([TURNSTILE_SCRIPT]);
    }
  });
});

describe('the code request', () => {
  it('C975 - #90 with the check off, a new person signs in by emailed code end to end and siteverify is never called', async () => {
    useEnv(OFF);
    const address = anAddress('desktop');
    const connection = await signInByEmail(address);

    expect(connection.accessToken).not.toBe('');
    expect(await tenantForAddress(address)).not.toBeNull();
    const client = await connectOverHttp(connection.accessToken);
    expect(textOf(await client.callTool({ name: 'get_career_record', arguments: {} }))).not.toBe('');
    await client.close();

    expect(verifier.seen).toHaveLength(0);
    expect(sender.sent.map((one) => one.to)).toEqual([address]);

    // A form with no token, which is what a page with no widget posts.
    callAs();
    const { pending } = await upToSignIn();
    const second = anAddress('no-token');
    const response = await postSignInEmail(pending, second, '');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Enter your code');
    expect(sender.codeFor(second)).not.toBeNull();
    expect(verifier.seen).toHaveLength(0);
  });

  it('C976 - #90 with the check on a refused token still sends no code; with it off the verifier is not asked', async () => {
    verifier.answer = false;

    useEnv(ON);
    const on = await upToSignIn();
    const refusedAddress = anAddress('robot');
    const refused = await postSignInEmail(on.pending, refusedAddress);
    expect(refused.status).toBe(400);
    const refusedHtml = await refused.text();
    expect(refusedHtml).toContain('The check did not pass. Try again.');
    expectChallenge(refusedHtml, 'refused step one');
    expect(verifier.seen).toHaveLength(1);
    expect(sender.sent).toHaveLength(0);
    expect(
      (await registryEvents()).flatMap((record) => (record.ev === 'auth' ? [record.kind] : [])),
    ).toContain('turnstile_refused');

    useEnv(OFF);
    callAs();
    const off = await upToSignIn();
    const address = anAddress('person');
    const sent = await postSignInEmail(off.pending, address);
    expect(sent.status).toBe(200);
    expect(verifier.seen).toHaveLength(1);
    expect(sender.codeFor(address)).not.toBeNull();
  });

  it('C1532 - with the check off, an address still gets at most ten codes a day', async () => {
    useEnv(OFF);
    const address = anAddress('insistent');
    for (let i = 0; i < CODES_PER_DAY; i += 1) {
      const { pending } = await upToSignIn();
      callAs();
      expect((await postSignInEmail(pending, address, '')).status).toBe(200);
    }
    const { pending } = await upToSignIn();
    callAs();
    const refused = await postSignInEmail(pending, address, '');
    expect(refused.status).toBe(429);
    const html = await refused.text();
    expect(html).toContain('No code was sent. Try again after 00:00 UTC');
    expectNoChallenge(html, 'refused step one, off');
    expect(sender.sent).toHaveLength(CODES_PER_DAY);
    expect(verifier.seen).toHaveLength(0);
  });

  // With Turnstile off, this budget and the per-address one are all that stand
  // between a stranger and the mail.
  it('C978 - #90 with the check off, a third code from one caller inside a minute is still refused', async () => {
    useEnv(OFF);
    // `registerClient` moves to a caller of its own each time; the email posts must share one.
    const pages = [await upToSignIn(), await upToSignIn(), await upToSignIn()];
    await withinOneMinute();
    callAs();
    const addresses = [anAddress('one'), anAddress('two'), anAddress('three')];

    const statuses: number[] = [];
    for (const [index, page] of pages.entries()) {
      statuses.push((await postSignInEmail(page.pending, addresses[index] ?? '', '')).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect(sender.sent.map((one) => one.to)).toEqual(addresses.slice(0, 2));
    expect(verifier.seen).toHaveLength(0);
  });

  it('C979 - #90 with the check off, a person deletes their account end to end and siteverify is never called', async () => {
    useEnv(OFF);
    callAs();
    const address = anAddress('leaver');
    await signInByEmail(address);
    const tenantId = (await tenantForAddress(address)) ?? '';
    expect(tenantId).not.toBe('');
    const before = (await registryStub().status()).enrolled;

    callAs();
    const walk = await leaveByEmail(address);
    expect(walk.statuses).toEqual([200, 200, 200, 200]);
    expectNoChallenge(walk.first, 'delete page, off');
    expect(walk.codePage).toContain('Enter your code');
    expect(walk.lastPage).toContain('Deleted');
    expect(await tenantForAddress(address)).toBeNull();
    expect(await storeTables(tenantId)).toEqual([]);
    expect((await registryStub().status()).enrolled).toBe(before - 1);
    expect(verifier.seen).toHaveLength(0);

    useEnv(ON);
    verifier.answer = false;
    callAs();
    const page = await deletePage();
    const refused = await postDeleteEmail(page.pending ?? '', anAddress('robot'));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('The check did not pass. Try again.');
    expect(verifier.seen).toHaveLength(1);
  });
});
