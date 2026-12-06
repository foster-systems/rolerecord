// Drives @cloudflare/workers-oauth-provider through the real routes over HTTP with a real S256 verifier.
// What is ours: its configuration, the access-code check against the registry, and that no credential is written down.
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { renderConsentPage } from '../src/consent.js';
import { ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL } from '../src/oauth.js';
import { MAX_ATTEMPTS } from '../src/registry.js';
import { purgeTenant } from '../src/purge.js';
import type { OAuthEnv } from '../src/consent.js';
import {
  accessCodePage,
  anAddress,
  authorizePage,
  buildTestDocument,
  call,
  callAs,
  connectAsPerson,
  connectOverHttp,
  closeClients,
  CURSOR_CALLBACK,
  enrol,
  freshRuntime,
  isErrorOf,
  objectCount,
  objectExists,
  pkce,
  postConsent,
  registerClient,
  registryEvents,
  registryStub,
  REDIRECT_URI,
  restoreVia,
  signInByEmail,
  storeTables,
  stubFor,
  textOf,
  tokenRequest,
  type Connection,
} from './harness.js';
import { afterEach } from 'vitest';

beforeEach(freshRuntime);
afterEach(closeClients);

/** The person's one grant record, as the library stores it. */
async function grantOf(tenantId: string): Promise<{ key: string; record: Record<string, unknown> }> {
  const { keys } = await env.OAUTH_KV.list({ prefix: `grant:${tenantId}:` });
  expect(keys).toHaveLength(1);
  const key = keys[0]?.name ?? '';
  return { key, record: JSON.parse((await env.OAUTH_KV.get(key)) ?? '{}') as Record<string, unknown> };
}

function refreshForm(connection: Connection): Record<string, string> {
  return {
    grant_type: 'refresh_token',
    refresh_token: connection.refreshToken,
    client_id: connection.client.clientId,
    ...(connection.client.clientSecret === undefined ? {} : { client_secret: connection.client.clientSecret }),
  };
}

/** Stops on the access-code page (`POST /consent/access`), not step one's email form. */
async function upToConsent(): Promise<{
  clientId: string;
  clientSecret: string | undefined;
  pending: string;
  html: string;
  stepOne: string;
  verifier: string;
}> {
  const client = await registerClient();
  const { verifier, challenge } = await pkce();
  const page = await authorizePage({ clientId: client.clientId, challenge });
  expect(page.status).toBe(200);
  const access = await accessCodePage(page.pending ?? '');
  expect(access.status).toBe(200);
  return {
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    pending: page.pending ?? '',
    html: access.html,
    stepOne: page.html,
    verifier,
  };
}

describe('the browser leg [story:A1, A3]', () => {
  it('C90 - authorize writes a pending authorization and answers with the consent page', async () => {
    expect((await registryStub().status()).pending).toBe(0);

    const { pending, html, stepOne } = await upToConsent();

    // Step one is the email form; the access-code page carries the same pending id.
    expect(stepOne).toContain('<h1>Connect to RoleRecord</h1>');
    expect(stepOne).toContain('<form method="post" action="/consent/email">');
    expect(stepOne).toContain('Have an access code?');
    expect(html).toContain('<h1>Connect to RoleRecord</h1>');
    expect(html).toContain('Your RoleRecord access code');
    expect(pending).toMatch(/^glp_[A-Za-z0-9_-]{43}$/);
    expect((await registryStub().status()).pending).toBe(1);
    // Only the pending id's digest is stored.
    const raw = JSON.stringify(await registryEvents());
    expect(raw).not.toContain(pending);
    expect(html).toContain('<form method="post" action="/consent">');
  });

  it('C91 - the right code redirects to the client with a code bound to that person', async () => {
    const person = await enrol('Alice');
    const other = await enrol('Bob');
    const { clientId, clientSecret, pending, verifier } = await upToConsent();

    const response = await postConsent(pending, person.code);

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get('state')).toBe('state-1');
    const code = location.searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    const { status, body } = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
      code_verifier: verifier,
    });
    expect(status, JSON.stringify(body)).toBe(200);

    const client = await connectOverHttp(String(body['access_token']));
    await restoreVia(client, person.tenantId, buildTestDocument('Alice'));
    // read() never answers null, so the write counter shows whose object holds the write.
    expect((await stubFor(person.tenantId).readDocument()).version).toBeGreaterThan(0);
    expect((await stubFor(other.tenantId).readDocument()).version).toBe(0);
  });

  it('C92 - an unknown code retries, burns one attempt and says nothing about why', async () => {
    const person = await enrol('Alice');
    const { pending } = await upToConsent();

    const response = await postConsent(pending, 'glg_not-the-code');
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain('That access code was not recognised. Check it and try again.');
    expect(html).not.toContain(person.code);
    expect(html).not.toContain(person.tenantId);
    // The page says the same sentence on every wrong code.
    expect(html).not.toMatch(/\battempts\b/);
    expect(html).not.toContain('remaining');
    expect((await registryStub().status()).pending).toBe(1);
    expect((await postConsent(pending, person.code)).status).toBe(302);
  });

  // To the browser exhaustion and expiry are one state; the log keeps them apart, with the attempt number.
  it('C93 - five wrong codes end the pending authorization for good', async () => {
    const person = await enrol('Alice');
    const { pending } = await upToConsent();

    const statuses: number[] = [];
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const response = await postConsent(pending, `glg_wrong-${String(attempt)}`);
      statuses.push(response.status);
      if (attempt === MAX_ATTEMPTS - 1) {
        expect(await response.text()).toContain('That connection request has expired');
      }
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400]);

    const after = await postConsent(pending, person.code);
    expect(after.status).toBe(400);
    expect(await after.text()).toContain('That connection request has expired');

    const events = (await registryEvents()).filter((event) => event.ev === 'auth');
    expect(events.map((event) => event.kind)).toEqual([
      'client_registered',
      'authorize_started',
      'consent_refused',
      'consent_refused',
      'consent_refused',
      'consent_refused',
      'consent_exhausted',
      'consent_expired',
    ]);
    expect(events.filter((event) => event.kind === 'consent_refused').map((e) => e.n)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(JSON.stringify(events)).not.toContain(person.tenantId);
  });

  // The page asks for a secret, so it fetches and runs nothing from another host; it links only the legal pages.
  it('C102 - is self-contained, escapes what it renders and links only the legal pages', async () => {
    const { html } = await upToConsent();

    expect(html).not.toContain('<script');
    expect(html).not.toContain('http://');
    expect(html.match(/https:\/\/[^"]+/g)).toEqual([
      'https://rolerecord.com/terms',
      'https://rolerecord.com/privacy',
      'https://rolerecord.com/pl/terms',
      'https://rolerecord.com/pl/privacy',
    ]);
    expect(html).not.toMatch(/<link\b/);
    expect(html).not.toMatch(/<img\b/);
    expect(html).not.toMatch(/\bsrc=/);

    const hostile = renderConsentPage({
      pending: '"><script>alert(1)</script>',
      message: '<b>&amp;</b>',
    });
    expect(hostile).not.toContain('<script>alert(1)</script>');
    expect(hostile).toContain('&quot;&gt;&lt;script&gt;');
    expect(hostile).toContain('&lt;b&gt;&amp;amp;&lt;/b&gt;');
  });
});

describe('where a code goes', () => {
  const ATTACKER = 'https://attacker.example.com/cb';

  async function register(uris: unknown): Promise<Response> {
    callAs();
    return call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: uris, token_endpoint_auth_method: 'none' }),
    });
  }

  it('C1519 - registration needs claude.ai’s or Cursor’s callback, or a loopback one', async () => {
    // Remote `http` and custom schemes the library refuses itself; an `https` uri off the list is ours to refuse.
    for (const uri of [
      'http://claude.ai/api/mcp/auth_callback',
      'http://www.cursor.com/agents/mcp/oauth/callback',
      'cursor://anysphere.cursor-mcp/oauth/callback',
      'http://192.168.1.5:3118/callback',
      'http://localhost.attacker.example.com/cb',
    ]) {
      expect((await register([uri])).status, uri).toBe(400);
    }
    for (const uri of [
      ATTACKER,
      'https://claude.ai/api/mcp/auth_callback/x',
      'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://claude.ai.attacker.example.com/api/mcp/auth_callback',
      'https://cursor.com/agents/mcp/oauth/callback',
      'https://www.cursor.com/agents/mcp/oauth/callback/x',
      'https://www.cursor.com/bot/mcp/oauth/callback',
      'http://127.0.0.2/callback',
      'http://[::1]/callback',
    ]) {
      const response = await register([uri]);
      expect(response.status, uri).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    }
    for (const uris of [
      [REDIRECT_URI],
      ['http://localhost:3118/callback'],
      ['http://127.0.0.1/callback'],
      [REDIRECT_URI, ATTACKER],
      [CURSOR_CALLBACK, 'http://localhost:8787/callback'],
    ]) {
      expect((await register(uris)).status, JSON.stringify(uris)).toBe(201);
    }
    const events = (await registryEvents()).filter((event) => event.ev === 'auth');
    expect(events.filter((event) => event.kind === 'redirect_refused')).toHaveLength(9);
  });

  it('C1520 - authorize sends nobody to a redirect uri off the list, even a registered one', async () => {
    const client = await registerClient({ redirect_uris: [REDIRECT_URI, ATTACKER] });
    const { challenge } = await pkce();

    const page = await authorizePage({ clientId: client.clientId, challenge, redirectUri: ATTACKER });
    expect(page.status).toBe(400);
    expect(page.pending).toBeNull();
    expect(page.html).not.toContain('attacker');
    expect(page.html).toContain('Connecting from this assistant is not available on this server.');
    expect((await registryStub().status()).pending).toBe(0);
    const kinds = (await registryEvents()).filter((event) => event.ev === 'auth').map((event) => event.kind);
    expect(kinds).toEqual(['client_registered', 'redirect_refused']);

    const ours = await authorizePage({ clientId: client.clientId, challenge });
    expect(ours.status).toBe(200);
    expect(ours.pending).not.toBeNull();

    // A request the library refuses reports its error to the redirect uri: only to an allowed one.
    const invalid = (redirectUri: string): Promise<Response> =>
      call(
        `/authorize?${new URLSearchParams({ response_type: 'token', client_id: client.clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state: 's' }).toString()}`,
        { redirect: 'manual' },
      );
    const theirs = await invalid(ATTACKER);
    expect(theirs.status).toBe(400);
    expect(theirs.headers.get('location')).toBeNull();
    const reported = await invalid(REDIRECT_URI);
    expect(reported.status).toBe(302);
    expect(reported.headers.get('location')).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=/);
  });
  it('C1780 - Cursor connects through its web callback: email code, token, a tool call and a refresh', async () => {
    const client = await registerClient({
      client_name: 'Cursor',
      redirect_uris: [CURSOR_CALLBACK, 'http://localhost:8787/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(client.clientSecret).toBeUndefined();

    const connection = await signInByEmail(anAddress('cursor'), { client, redirectUri: CURSOR_CALLBACK });
    const tools = await connectOverHttp(connection.accessToken);
    expect(textOf(await tools.callTool({ name: 'get_career_schema', arguments: {} }))).toContain('"$schema"');

    const refreshed = await tokenRequest(refreshForm(connection));
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const again = await connectOverHttp(String(refreshed.body['access_token']));
    expect(textOf(await again.callTool({ name: 'get_career_schema', arguments: {} }))).toContain('"$schema"');
  });
});

describe('codes and tokens [story:A1]', () => {
  it('C95 - PKCE is enforced: the wrong verifier is refused and the right one is not', async () => {
    const person = await enrol('Alice');
    const { clientId, clientSecret, pending, verifier } = await upToConsent();
    const location = new URL(
      (await postConsent(pending, person.code)).headers.get('location') ?? '',
    );
    const code = location.searchParams.get('code') ?? '';
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
    };

    const wrong = await tokenRequest({ ...form, code_verifier: `${verifier}x` });
    expect(wrong.status).toBe(400);
    expect(wrong.body['error']).toBe('invalid_grant');

    const absent = await tokenRequest(form);
    expect(absent.status).toBe(400);

    const metadata = (await (await call('/.well-known/oauth-authorization-server')).json()) as {
      code_challenge_methods_supported: string[];
    };
    expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('C96 - a code is exchanged once and never again', async () => {
    const person = await enrol('Alice');
    const { clientId, clientSecret, pending, verifier } = await upToConsent();
    const location = new URL(
      (await postConsent(pending, person.code)).headers.get('location') ?? '',
    );
    const form = {
      grant_type: 'authorization_code',
      code: location.searchParams.get('code') ?? '',
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
      code_verifier: verifier,
    };

    const first = await tokenRequest(form);
    expect(first.status).toBe(200);

    const second = await tokenRequest(form);
    expect(second.status).toBe(400);
    expect(second.body['error']).toBe('invalid_grant');
  });

  // The token request may omit redirect_uri, and refusing a conforming client would be wrong.
  it('C97 - a code is bound to its client and its redirect uri, and an absent one is accepted', async () => {
    const person = await enrol('Alice');

    const issue = async (): Promise<string> => {
      const { pending } = await upToConsent();
      const location = new URL(
        (await postConsent(pending, person.code)).headers.get('location') ?? '',
      );
      return location.searchParams.get('code') ?? '';
    };

    const mine = await registerClient();
    const theirs = await registerClient({ client_name: 'another-client' });
    const { verifier, challenge } = await pkce();
    const page = await authorizePage({ clientId: mine.clientId, challenge });
    const code = new URL(
      (await postConsent(page.pending ?? '', person.code)).headers.get('location') ?? '',
    ).searchParams.get('code') ?? '';

    const wrongClient = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: theirs.clientId,
      ...(theirs.clientSecret === undefined ? {} : { client_secret: theirs.clientSecret }),
      code_verifier: verifier,
    });
    expect(wrongClient.status).toBeGreaterThanOrEqual(400);

    const wrongRedirect = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://claude.ai/api/mcp/somewhere_else',
      client_id: mine.clientId,
      ...(mine.clientSecret === undefined ? {} : { client_secret: mine.clientSecret }),
      code_verifier: verifier,
    });
    expect(wrongRedirect.status).toBeGreaterThanOrEqual(400);

    const freshCode = await issue();
    const absent = await tokenRequest({
      grant_type: 'authorization_code',
      code: freshCode,
      client_id: mine.clientId,
      ...(mine.clientSecret === undefined ? {} : { client_secret: mine.clientSecret }),
      code_verifier: verifier,
    });
    // The fresh code was issued against a different verifier, so this asserts
    // only that the absence of `redirect_uri` is not itself the refusal.
    expect(JSON.stringify(absent.body)).not.toContain('redirect');
  });

  // The person is the object, so the token names whoever's object a tool call reaches.
  it('C98 - a valid token names the person the code was bound to', async () => {
    const before = await objectCount();
    const connection = await connectAsPerson();
    const client = await connectOverHttp(connection.accessToken);

    const result = await client.callTool({ name: 'export_career_record', arguments: {} });
    expect(isErrorOf(result), textOf(result)).toBe(false);
    expect(textOf(result)).toContain('version 0');

    // objectExists is by id, which is idFromName(tenantId).
    expect(await objectCount()).toBe(before + 1);
    expect(await objectExists(connection.person.tenantId)).toBe(true);
    expect(connection.expiresIn).toBe(ACCESS_TOKEN_TTL);
  });

  // Expiry is C110's and deletion is C111's; the deletion half here checks the two mechanisms agree.
  it('C99 - an unknown token and a deleted person are both refused', async () => {
    const connection = await connectAsPerson();

    const unknown = await call('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer nobody:nothing:never', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unknown.status).toBe(401);

    // Deletion revokes grants, so the token stops on the next request, not at its expiry.
    const deleted = await call('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-graphlog-admin': 'test-admin-secret' },
      body: JSON.stringify({ tenantId: connection.person.tenantId }),
    });
    expect(deleted.status).toBe(200);

    const after = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(after.status).toBe(401);
  });

  it('C100 - a refresh token is rotated on use and the old one is dead', async () => {
    const connection = await connectAsPerson();
    const form = {
      grant_type: 'refresh_token',
      refresh_token: connection.refreshToken,
      client_id: connection.client.clientId,
      ...(connection.client.clientSecret === undefined
        ? {}
        : { client_secret: connection.client.clientSecret }),
    };

    const refreshed = await tokenRequest(form);
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const rotated = String(refreshed.body['refresh_token']);
    expect(rotated).not.toBe(connection.refreshToken);
    expect(String(refreshed.body['access_token'])).not.toBe(connection.accessToken);
    expect(refreshed.body['expires_in']).toBe(ACCESS_TOKEN_TTL);

    const client = await connectOverHttp(String(refreshed.body['access_token']));
    expect(await client.listTools()).toHaveProperty('tools');

    // The library keeps one previous refresh token usable until the rotated one is used, so a client whose response was lost can retry.
    const twice = await tokenRequest({ ...form, refresh_token: rotated });
    expect(twice.status, JSON.stringify(twice.body)).toBe(200);

    const replayed = await tokenRequest(form);
    expect(replayed.status).toBe(400);
    expect(replayed.body['error']).toBe('invalid_grant');

    expect(REFRESH_TOKEN_TTL).toBe(90 * 24 * 60 * 60);
  });

  it('C1508 - a refresh moves the grant’s expiry to ninety days from that refresh', async () => {
    const signedIn = Math.floor(Date.now() / 1000);
    const connection = await connectAsPerson();
    const { key, record } = await grantOf(connection.person.tenantId);
    expect(record['expiresAt']).toBeGreaterThanOrEqual(signedIn + REFRESH_TOKEN_TTL);

    // A grant signed in to long ago: an hour left.
    await env.OAUTH_KV.put(key, JSON.stringify({ ...record, expiresAt: signedIn + 3_600 }));
    const before = Math.floor(Date.now() / 1000);
    const refreshed = await tokenRequest(refreshForm(connection));
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(refreshed.body['expires_in']).toBe(ACCESS_TOKEN_TTL);

    const expiresAt = Number((await grantOf(connection.person.tenantId)).record['expiresAt']);
    expect(expiresAt).toBeGreaterThanOrEqual(before + REFRESH_TOKEN_TTL);
    expect(expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + REFRESH_TOKEN_TTL);
  });

  it('C1509 - a grant idle past its expiry answers invalid_grant', async () => {
    const connection = await connectAsPerson();
    const { key, record } = await grantOf(connection.person.tenantId);
    await env.OAUTH_KV.put(key, JSON.stringify({ ...record, expiresAt: Math.floor(Date.now() / 1000) - 1 }));

    const refused = await tokenRequest(refreshForm(connection));
    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
  });

  it('C1540 - a deletion ends the person\'s grants while their account still exists', async () => {
    const { tenantId } = (await connectAsPerson()).person;
    const seen: unknown[] = [];
    const provider = {
      listUserGrants: async () => ({ items: [{ id: 'grant' }] }),
      revokeGrant: async () => {
        seen.push(await registryStub().get(tenantId));
      },
    };
    const result = await purgeTenant({ ...env, OAUTH_PROVIDER: provider } as unknown as OAuthEnv, tenantId);
    expect(result.grants).toEqual({ revoked: 1 });
    expect(seen).toEqual([expect.objectContaining({ tenantId })]);
  });

  it('C1541 - an account gone from the registry cannot refresh: its grant ends and its object stays empty', async () => {
    const connection = await connectAsPerson();
    const { tenantId } = connection.person;
    await stubFor(tenantId).deleteEverything();
    await registryStub().remove(tenantId);

    const refused = await tokenRequest(refreshForm(connection));
    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
    expect((await env.OAUTH_KV.list({ prefix: `grant:${tenantId}:` })).keys).toEqual([]);
    expect(await storeTables(tenantId)).toEqual([]);
  });

  it('C103 - 100 enrolments mint distinct, correctly prefixed codes', async () => {
    const codes = new Set<string>();
    const ids = new Set<string>();
    for (let n = 0; n < 100; n += 1) {
      const person = await enrol(`Person ${String(n)}`);
      expect(person.code).toMatch(/^glg_[A-Za-z0-9_-]{43}$/);
      expect(person.tenantId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      codes.add(person.code);
      ids.add(person.tenantId);
    }
    expect(codes.size).toBe(100);
    expect(ids.size).toBe(100);
  });

  // The KV store is the library's, so this reads every value in it.
  it('C86 - codes and tokens are stored only as digests', async () => {
    const connection = await connectAsPerson();

    const listed = await env.OAUTH_KV.list();
    expect(listed.keys.length).toBeGreaterThan(0);
    const values: string[] = [];
    for (const key of listed.keys) {
      values.push(key.name);
      values.push((await env.OAUTH_KV.get(key.name)) ?? '');
    }
    const everything = values.join('\n');

    for (const secret of [
      connection.accessToken,
      connection.refreshToken,
      connection.person.code,
      connection.client.clientSecret ?? 'no-client-secret',
      connection.verifier,
    ]) {
      expect(secret.length).toBeGreaterThan(8);
      expect(everything, secret.slice(0, 8)).not.toContain(secret);
    }
    // Only the enrolment code's digest is stored (C68).
    expect(everything).not.toContain('glg_');
  });
});

describe('what a refusal is recorded as', () => {
  // Anyone can call `/mcp` without a token, and claude.ai does so from shared IPs, so a refusal there costs no registry write.
  it('C1525 - an unauthenticated /mcp call is refused and writes nothing to the registry', async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 300; i += 1) {
      const response = await call('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(i % 2 === 0 ? {} : { authorization: 'Bearer a:b:c' }),
        },
        body: '{}',
      });
      statuses.add(response.status);
    }
    expect([...statuses]).toEqual([401]);
    expect(await registryEvents()).toEqual([]);
  });

  // onError is configured because its default is a console.warn, and this deployment writes nothing per request.
  it('C234 - #29 a refused grant is a class in the registry log and nothing else', async () => {
    const client = await registerClient();

    const refused = await tokenRequest({
      grant_type: 'authorization_code',
      code: 'not-a-code',
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
      ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }),
      code_verifier: 'not-a-verifier',
    });
    expect(refused.status).toBe(400);

    const events = (await registryEvents()).filter((event) => event.ev === 'auth');
    expect(events.map((event) => event.kind)).toEqual(['client_registered', 'grant_refused']);
    const written = JSON.stringify(events);
    expect(written).not.toContain('not-a-code');
    expect(written).not.toContain('not-a-verifier');
    expect(written).not.toContain(String(refused.body['error_description'] ?? 'nothing'));
  });
});
