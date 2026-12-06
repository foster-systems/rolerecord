// Drives the real routes; Turnstile and Resend are the only fakes. Each leg
// calls `callAs()`: RL_SIGNIN_IP allows two codes a minute per caller on a real
// clock, so one address would hit the budget before asserting anything.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  anAddress,
  call,
  callAs,
  closeClients,
  connectOverHttp,
  deletePage,
  enrolments,
  freshRuntime,
  leaveByEmail,
  pendingIn,
  postDeleteCode,
  postDeleteConfirm,
  postDeleteEmail,
  authorizePage,
  pkce,
  postSignInCode,
  postSignInEmail,
  registerClient,
  registryEvents,
  registryStub,
  registryText,
  sender,
  signInByEmail,
  storeTables,
  tenantForAddress,
  throughSetPage,
  textOf,
} from './harness.js';
import {
  DELETE_CODE_ROUTE,
  DELETE_CONFIRM_ROUTE,
  DELETE_EMAIL_ROUTE,
  DELETE_ROUTE,
  LEAVE_EXPIRED_PAGE,
  renderLeaveCodePage,
  renderLeaveConfirmPage,
  renderLeavePage,
  renderLeftPage,
  renderUnfinishedPage,
} from '../src/account.js';
import { LIMITED_ROUTES } from '../src/ratelimit.js';
import { narrationIn } from '../src/voice.js';
import { env } from 'cloudflare:workers';

beforeEach(freshRuntime);
afterEach(closeClients);

async function mcpWith(accessToken: string): Promise<number> {
  const response = await call('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  return response.status;
}

async function anAccount(name: string): Promise<{
  address: string;
  tenantId: string;
  accessToken: string;
}> {
  callAs();
  const address = anAddress(name);
  const connection = await signInByEmail(address);
  const tenantId = await tenantForAddress(address);
  expect(tenantId).not.toBeNull();
  // So the deletion has a document to take, not only a row.
  const client = await connectOverHttp(connection.accessToken);
  expect(textOf(await client.callTool({ name: 'get_career_record', arguments: {} }))).not.toBe('');
  await client.close();
  return { address, tenantId: tenantId ?? '', accessToken: connection.accessToken };
}

describe('a person leaves by themselves [story:A4]', () => {
  it('C871 - #76 the email code, a confirmation, and the account and everything in it are gone', async () => {
    const { address, tenantId, accessToken } = await anAccount('leaver');
    expect(await mcpWith(accessToken)).toBe(200);
    expect((await enrolments()).map((row) => row.tenantId)).toContain(tenantId);

    callAs();
    const walk = await leaveByEmail(address);

    expect(walk.statuses).toEqual([200, 200, 200, 200]);
    expect(walk.code).not.toBeNull();
    expect(walk.first).toContain('Delete your RoleRecord account');
    expect(walk.codePage).toContain('Enter your code');
    expect(walk.confirmPage).toContain('Delete everything');
    expect(walk.confirmPage).toContain('every kept version of it');
    expect(walk.confirmPage).toContain('Every daily copy of your career record.');
    expect(walk.lastPage).toContain('Deleted');
    expect(walk.lastPage).toContain('thirty days');

    expect((await enrolments()).map((row) => row.tenantId)).not.toContain(tenantId);
    expect(await tenantForAddress(address)).toBeNull();
    expect(await storeTables(tenantId)).toEqual([]);
    // Tokens are revoked, not left to expire.
    expect(await mcpWith(accessToken)).toBe(401);
    const kinds = (await registryEvents()).map((event) =>
      event.ev === 'audit' ? event.kind : event.ev,
    );
    expect(kinds).toContain('purged');
    expect(await registryText()).not.toContain(address);
  });

  it('C872 - #76 a wrong code deletes nothing, and the right one after it still has to be confirmed', async () => {
    const { address, tenantId, accessToken } = await anAccount('mistyper');

    callAs();
    const first = await deletePage();
    const sent = await postDeleteEmail(first.pending ?? '', address);
    const codePage = await sent.text();
    const code = sender.codeFor(address) ?? '';

    const wrong = await postDeleteCode(pendingIn(codePage) ?? '', code === '000000' ? '111111' : '000000');
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('That code was not right');

    expect((await enrolments()).map((row) => row.tenantId)).toContain(tenantId);
    expect(await storeTables(tenantId)).toContain('document_version');
    expect(await mcpWith(accessToken)).toBe(200);

    const right = await postDeleteCode(pendingIn(codePage) ?? '', code);
    expect(right.status).toBe(200);
    const confirmPage = await right.text();
    expect(confirmPage).toContain('Delete everything');
    expect(await storeTables(tenantId)).toContain('document_version');
    expect(await mcpWith(accessToken)).toBe(200);

    expect((await postDeleteConfirm(pendingIn(confirmPage) ?? '')).status).toBe(200);
    expect(await storeTables(tenantId)).toEqual([]);
    expect(await mcpWith(accessToken)).toBe(401);

    expect((await postDeleteConfirm(pendingIn(confirmPage) ?? '')).status).toBe(400);
  });

  // Never reveal whether an account exists.
  it('C873 - #76 an address with no account walks the same pages to the same last page', async () => {
    const { address } = await anAccount('known');
    const stranger = anAddress('stranger');
    expect(await tenantForAddress(stranger)).toBeNull();
    const enrolledBefore = (await enrolments()).length;

    callAs();
    const unknown = await leaveByEmail(stranger);
    callAs();
    const known = await leaveByEmail(address);

    // Pending ids are fresh per attempt and the only thing that may differ.
    const withoutSecrets = (html: string): string => html.replace(/value="[^"]*"/g, 'value=""');
    expect(unknown.statuses).toEqual(known.statuses);
    expect(withoutSecrets(unknown.codePage)).toEqual(withoutSecrets(known.codePage));
    expect(withoutSecrets(unknown.confirmPage)).toEqual(withoutSecrets(known.confirmPage));
    expect(unknown.lastPage).toEqual(known.lastPage);
    expect(unknown.code).not.toBeNull();
    expect((await enrolments()).length).toBe(enrolledBefore - 1);
  });

  // Asserted on the renderer: mutating `env` would leak into the next case.
  it('C874 - #76 the delete page is unavailable, and says so, where email sign-in is unconfigured', async () => {
    const off = renderLeavePage({ pending: '', siteKey: '', available: false });
    expect(off).toContain('not available on this server');
    expect(off).toContain('support@rolerecord.com');
    expect(off).not.toContain('<script');
    expect(off).not.toContain('https://');
    expect(off).not.toContain(`action="${DELETE_EMAIL_ROUTE}"`);

    const on = renderLeavePage({ pending: 'gld_x', siteKey: 'site', available: true });
    expect(on).toContain(`action="${DELETE_EMAIL_ROUTE}"`);
    expect(on).toContain('cf-turnstile');
    expect([...on.matchAll(/https:\/\/[^"]+/g)].map((match) => match[0])).toEqual([
      'https://challenges.cloudflare.com/turnstile/v0/api.js',
    ]);
    for (const secretPage of [
      renderLeaveCodePage({ pending: 'gld_x' }),
      renderLeaveConfirmPage({ pending: 'glx_x' }),
      renderLeftPage(),
      renderUnfinishedPage(),
    ]) {
      expect(secretPage).not.toContain('<script');
      expect(secretPage).not.toMatch(/\bsrc=/);
      for (const found of secretPage.match(/https:\/\/[^"]+/g) ?? []) expect(found).toBe('https://rolerecord.com');
    }
  });

  it('C875 - #76 every string on the leaving pages says what to do and never why', async () => {
    const pages: Record<string, string> = {
      'step one': renderLeavePage({ pending: 'gld_x', siteKey: 'site', available: true }),
      'step one, unavailable': renderLeavePage({ pending: '', siteKey: '', available: false }),
      'step one, refused': renderLeavePage({
        pending: 'gld_x',
        siteKey: 'site',
        available: true,
        message: 'The check did not pass. Try again.',
      }),
      'the code': renderLeaveCodePage({ pending: 'gld_x' }),
      'the code, refused': renderLeaveCodePage({
        pending: 'gld_x',
        message: 'That code was not right. Check it and try again.',
      }),
      confirm: renderLeaveConfirmPage({ pending: 'glx_x' }),
      done: renderLeftPage(),
      'done, with a leg left over': renderUnfinishedPage(),
      expired: LEAVE_EXPIRED_PAGE,
    };
    for (const [where, text] of Object.entries(pages)) {
      expect(narrationIn(text), `${where}: ${text}`).toEqual([]);
    }

    for (const route of [DELETE_ROUTE, DELETE_EMAIL_ROUTE, DELETE_CODE_ROUTE, DELETE_CONFIRM_ROUTE]) {
      expect(LIMITED_ROUTES[route as keyof typeof LIMITED_ROUTES]).toBe('RL_CONSENT');
    }
  });

  it('C1188 - #277 the confirmation says what outlives the deletion, in the same words as the done page', () => {
    const outlives = (page: string) =>
      page.match(/<p>Your record outlives this[^<]*<\/p>/)?.[0].replace(/\s+/g, ' ');
    const confirm = renderLeaveConfirmPage({ pending: 'glx_x' });
    expect(outlives(confirm)).toContain('thirty days of point-in-time history');
    expect(outlives(confirm)).toBe(outlives(renderLeftPage()));
    expect(confirm).not.toContain('held back');
    expect(confirm).not.toContain('no undo');
    expect(confirm.indexOf('outlives')).toBeLessThan(confirm.indexOf('<form'));
  });

  // Both flows share one pending table; an id minted for one must not complete the other.
  it('C876 - #76 a leaving id cannot sign anybody in, and a sign-in id cannot delete anybody', async () => {
    const { address, tenantId, accessToken } = await anAccount('crosser');

    callAs();
    const first = await deletePage();
    const sent = await postDeleteEmail(first.pending ?? '', address);
    const codePage = await sent.text();
    const leaving = pendingIn(codePage) ?? '';
    const code = sender.codeFor(address) ?? '';

    const crossed = await postSignInCode(leaving, code);
    expect(crossed.status).toBe(400);
    expect(await crossed.text()).toContain('expired');
    expect((await registryStub().status()).enrolled).toBeGreaterThan(0);

    const confirmPage = await (await postDeleteCode(leaving, code)).text();
    expect((await postDeleteConfirm(pendingIn(confirmPage) ?? '')).status).toBe(200);
    expect(await storeTables(tenantId)).toEqual([]);
    expect(await mcpWith(accessToken)).toBe(401);

    // Both guards are walked: `confirmLeg` and `checkLegCode` check separately.
    callAs();
    const other = anAddress('signer');
    const client = await registerClient();
    const { challenge } = await pkce();
    const consent = await authorizePage({ clientId: client.clientId, challenge });
    expect(consent.status, consent.html.slice(0, 200)).toBe(200);
    const authorizing = consent.pending ?? '';
    expect(authorizing).not.toBe('');

    const asConfirmation = await postDeleteConfirm(authorizing);
    expect(asConfirmation.status).toBe(400);
    expect(await asConfirmation.text()).toContain('expired');
    const asLeaving = await postDeleteCode(authorizing, '123456');
    expect(asLeaving.status).toBe(400);
    expect(await asLeaving.text()).toContain('expired');

    const toOther = await postSignInEmail(authorizing, other);
    expect(toOther.status, (await toOther.clone().text()).slice(0, 200)).toBe(200);
    const otherCodePage = await toOther.text();
    const signedIn = await throughSetPage(
      await postSignInCode(pendingIn(otherCodePage) ?? '', sender.codeFor(other) ?? '', otherCodePage),
    );
    expect(signedIn.status, (await signedIn.clone().text()).slice(0, 200)).toBe(302);
    expect(await tenantForAddress(other)).not.toBeNull();
  });

  // `purgeTenant` reports a failed leg instead of throwing; the page must not say
  // "gone" when part of it is still there.
  it('C877 - #76 a deletion with a leg left over says what is still there, and the log says so too', async () => {
    const { address, tenantId } = await anAccount('unlucky');

    callAs();
    const first = await deletePage();
    const sent = await postDeleteEmail(first.pending ?? '', address);
    const codePage = await sent.text();
    const code = sender.codeFor(address) ?? '';
    const confirmPage = await (await postDeleteCode(pendingIn(codePage) ?? '', code)).text();

    // Swapping the binding is the only way to make R2 fail inside the runtime;
    // `finally` restores it for later cases.
    const holder = env as unknown as { DUMPS: unknown };
    const original = holder.DUMPS;
    holder.DUMPS = {
      list: (): Promise<never> => Promise.reject(new Error(`no such bucket for ${tenantId}`)),
    };
    let done: Response;
    try {
      done = await postDeleteConfirm(pendingIn(confirmPage) ?? '');
    } finally {
      holder.DUMPS = original;
    }

    const lastPage = await done.text();
    expect(done.status).toBe(200);
    expect(lastPage).toContain('still there');
    expect(lastPage).toContain('support@rolerecord.com');
    expect(lastPage).not.toContain('No account, career record or daily copy is left');

    expect(await storeTables(tenantId)).toEqual([]);
    expect(await tenantForAddress(address)).toBeNull();

    const kinds = (await registryEvents()).map((event) =>
      event.ev === 'audit' ? event.kind : event.ev,
    );
    expect(kinds).toContain('purged');
    expect(kinds).toContain('purge_failed');
    expect(await registryText()).not.toContain('no such bucket');
  });
});
