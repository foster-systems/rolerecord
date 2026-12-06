import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { EMPTY_DOCUMENT } from '@graphlog/core';
import { ACCESS_TOKEN_TTL } from '../src/oauth.js';
import {
  admin,
  auditEvents,
  buildTestDocument,
  call,
  callAs,
  careerOf,
  closeClients,
  connectAsPerson,
  connectedPerson,
  connectOverHttp,
  exportOf,
  enrolments,
  freshRuntime,
  inStore,
  isErrorOf,
  objectExists,
  registryEvents,
  restoreVia,
  stubFor,
  TENANT,
  textOf,
  workerFetch,
} from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

const ORIGIN = 'https://graphlog-next.test';

describe('the unauthenticated surface', () => {
  // A platform health check presents no credential.
  it('C104 - GET /healthz is 200 ok with no authentication', async () => {
    const response = await call('/healthz');
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    expect(response.headers.get('www-authenticate')).toBeNull();
  });

  it('C105 - the protected resource metadata names this server and its issuer', async () => {
    const response = await call('/.well-known/oauth-protected-resource/mcp');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['resource']).toBe(`${ORIGIN}/mcp`);
    expect(body['authorization_servers']).toEqual([ORIGIN]);

    const refused = await call('/mcp', { method: 'POST' });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
  });

  it('C106 - the authorization server metadata names the routes of the spec', async () => {
    const response = await call('/.well-known/oauth-authorization-server');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;

    expect(body['issuer']).toBe(ORIGIN);
    expect(body['authorization_endpoint']).toBe(`${ORIGIN}/authorize`);
    expect(body['token_endpoint']).toBe(`${ORIGIN}/token`);
    expect(body['registration_endpoint']).toBe(`${ORIGIN}/register`);
    expect(body['code_challenge_methods_supported']).toEqual(['S256']);
    expect(body['grant_types_supported']).toEqual(
      expect.arrayContaining(['authorization_code', 'refresh_token']),
    );
    expect(body['scopes_supported']).toEqual(['graphlog']);
  });

  // Discovery must name the host the request arrived on. The library resolves
  // the configured endpoint paths against the request origin; a configured
  // origin would break this.
  it('C490 - #56 the metadata names the host the request came on, on either host', async () => {
    const hosts = ['https://app.rolerecord.com', 'https://graphlog.test'];

    for (const host of hosts) {
      const other = hosts.find((one) => one !== host) ?? '';

      const server = await workerFetch(new Request(`${host}/.well-known/oauth-authorization-server`));
      expect(server.status).toBe(200);
      const serverText = await server.clone().text();
      const metadata = (await server.json()) as Record<string, unknown>;
      expect(metadata['issuer']).toBe(host);
      expect(metadata['authorization_endpoint']).toBe(`${host}/authorize`);
      expect(metadata['token_endpoint']).toBe(`${host}/token`);
      expect(metadata['registration_endpoint']).toBe(`${host}/register`);
      expect(metadata['revocation_endpoint']).toBe(`${host}/token`);
      expect(serverText).not.toContain(new URL(other).host);

      const resource = await workerFetch(
        new Request(`${host}/.well-known/oauth-protected-resource/mcp`),
      );
      expect(resource.status).toBe(200);
      const resourceText = await resource.clone().text();
      const resourceMetadata = (await resource.json()) as Record<string, unknown>;
      expect(resourceMetadata['resource']).toBe(`${host}/mcp`);
      expect(resourceMetadata['authorization_servers']).toEqual([host]);
      expect(resourceText).not.toContain(new URL(other).host);

      const refused = await workerFetch(new Request(`${host}/mcp`, { method: 'POST' }));
      expect(refused.status).toBe(401);
      const challenge = refused.headers.get('www-authenticate') ?? '';
      expect(challenge).toContain(`${host}/.well-known/oauth-protected-resource/mcp`);
      expect(challenge).not.toContain(new URL(other).host);
    }
  });

  // `clientRegistrationTTL` is configured because the library's default expires
  // a registered client after ninety days, which silently breaks connectors.
  it('C107 - a client registers and its secret never expires', async () => {
    const response = await call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        client_name: 'a connector',
        token_endpoint_auth_method: 'client_secret_post',
      }),
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(typeof body['client_id']).toBe('string');
    expect(typeof body['client_secret']).toBe('string');
    expect(body['client_secret_expires_at']).toBe(0);
  });

  it('C1542 - a client registration over 8 KiB is refused and stores nothing; claude.ai\'s is not', async () => {
    const register = (clientName: string): Promise<Response> => {
      callAs();
      return call('/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          client_name: clientName,
          token_endpoint_auth_method: 'client_secret_post',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        }),
      });
    };
    const refused = await register('x'.repeat(9 * 1024));
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as Record<string, unknown>)['error']).toBe('invalid_client_metadata');
    expect((await env.OAUTH_KV.list({ prefix: 'client:' })).keys).toEqual([]);
    expect(await registryEvents()).toEqual([]);

    expect((await register('Claude')).status).toBe(201);
  });

  it('C108 - an unauthenticated initialize is 401 and says nothing', async () => {
    const response = await call('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
      }),
    });

    expect(response.status).toBe(401);
    expect(await response.text()).toBe('');
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  it('C109 - an unissued bearer is 401, however well formed', async () => {
    const connection = await connectAsPerson();
    const [userId, grantId] = connection.accessToken.split(':');
    const forged = `${String(userId)}:${String(grantId)}:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`;

    for (const token of ['x', 'a:b:c', forged]) {
      const response = await call('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status, token).toBe(401);
      const body = await response.text();
      expect(body).not.toContain(connection.person.tenantId);
    }
  });

  // Expiry is a field in the token's KV record, so the record is aged in place.
  // The refusal happens in the OAuth provider, before the person's object.
  it('C110 - an expired token is refused without the store being opened', async () => {
    const { client, tenantId, connection } = await connectedPerson();
    await restoreVia(client, tenantId, buildTestDocument('Alex Rivera'));
    // The timing rows of earlier requests land after their answers, so they are not counted.
    const eventsBefore = (await auditEvents(tenantId)).filter((event) => event.ev !== 'http').length;

    const listed = await env.OAUTH_KV.list({ prefix: `token:${tenantId}:` });
    expect(listed.keys.length).toBeGreaterThan(0);
    for (const key of listed.keys) {
      const record = (await env.OAUTH_KV.get(key.name, { type: 'json' })) as Record<string, unknown>;
      await env.OAUTH_KV.put(
        key.name,
        JSON.stringify({ ...record, expiresAt: Math.floor(Date.now() / 1000) - 1 }),
      );
    }

    const response = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });

    expect(response.status).toBe(401);
    expect((await auditEvents(tenantId)).filter((event) => event.ev !== 'http').length).toBe(eventsBefore);
    expect(await inStore(tenantId, (store) => store.read())).not.toBeNull();
    expect(connection.expiresIn).toBe(ACCESS_TOKEN_TTL);
  });

  // Deletion revokes the grant, which deletes every token record under it, so
  // `/mcp` needs no registry read per call.
  it('C111 - a token for a deleted person is refused', async () => {
    const connection = await connectAsPerson();
    const tenantId = connection.person.tenantId;

    const deleted = await admin('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
    expect(deleted.status).toBe(200);

    const withAccess = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(withAccess.status).toBe(401);

    const withRefresh = await call('/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: connection.refreshToken,
        client_id: connection.client.clientId,
        ...(connection.client.clientSecret === undefined
          ? {}
          : { client_secret: connection.client.clientSecret }),
      }).toString(),
    });
    expect(withRefresh.status).toBe(400);

    expect(await enrolments()).toEqual([]);
  });
});

describe('a path nothing serves', () => {
  it('C1552 - answers 404 not found and names no product, at every layer', async () => {
    const { accessToken } = await connectAsPerson();
    const answers = [
      await call('/admin'),
      await call('/mcp/x', { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } }),
      await stubFor(TENANT).fetch(`${ORIGIN}/other`),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(await answer.text()).toBe('404 not found\n');
    }
  });
});

describe('the payment routes', () => {
  it('C1608 - are gone: each answers 404 like any path nothing serves, and the operator has no free or unfree', async () => {
    const answers = [
      ...['/subscribe', '/subscribe/done', '/account/withdraw'].map((path) => call(path)),
      ...['/stripe/webhook', '/subscribe/email', '/subscribe/code', '/subscribe/confirm', '/account/withdraw/email', '/account/withdraw/code', '/account/withdraw/confirm'].map((path) =>
        call(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'pending=glp_x' }),
      ),
    ];
    for (const answer of await Promise.all(answers)) {
      expect(answer.status, answer.url).toBe(404);
      expect(await answer.text(), answer.url).toBe('404 not found\n');
    }
    for (const route of ['free', 'unfree']) {
      const answer = await admin(`/admin/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: TENANT }) });
      expect(answer.status, route).toBe(404);
      expect(((await answer.json()) as { routes: string[] }).routes.join(' '), route).not.toMatch(/free/);
    }
  });
});

describe('what a token reaches', () => {
  it('C114 - each token reads only its own graph', async () => {
    const alice = await connectedPerson('Alice');
    const bob = await connectedPerson('Bob');

    await restoreVia(
      alice.client,
      alice.tenantId,
      buildTestDocument('Alice Aardvark', { title: 'Engineer', organization: 'Acme Corp' }),
    );
    await restoreVia(
      bob.client,
      bob.tenantId,
      buildTestDocument('Bob Barker', { title: 'Analyst', organization: 'Globex' }),
    );

    const alicesCareer = await careerOf(alice.client);
    const bobsCareer = await careerOf(bob.client);

    expect(alicesCareer).toContain('Alice Aardvark');
    expect(alicesCareer).not.toContain('Bob Barker');
    expect(alicesCareer).not.toContain('Globex');
    expect(bobsCareer).toContain('Bob Barker');
    expect(bobsCareer).not.toContain('Alice Aardvark');
    expect(bobsCareer).not.toContain('Acme Corp');

    expect(alice.tenantId).not.toBe(bob.tenantId);
    expect(await objectExists(alice.tenantId)).toBe(true);
    expect(await objectExists(bob.tenantId)).toBe(true);
  });

  // Guards against an empty read falling through to somebody else's career.
  it('C115 - #67 a tenant that has stored nothing reads the empty shell, not somebody else', async () => {
    const alice = await connectedPerson('Alice');
    await restoreVia(alice.client, alice.tenantId, buildTestDocument('Alice Aardvark'));

    const bob = await connectedPerson('Bob');
    const result = await bob.client.callTool({ name: 'export_career_record', arguments: {} });

    expect(isErrorOf(result), textOf(result)).toBe(false);
    expect(exportOf(result)?.record).toEqual(EMPTY_DOCUMENT);
    expect(JSON.stringify(result)).not.toContain('Alice');
  });
});
