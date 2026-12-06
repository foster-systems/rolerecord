// End to end over the real routes inside `workerd`: dynamic registration, the
// consent page, a real S256 verifier, a real token and the SDK's own `Client`.
import { abortAllDurableObjects } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { type ProfileDocument } from '@graphlog/core';
import {
  auditEvents,
  buildFullDocument,
  buildTestDocument,
  call,
  careerOf,
  closeClients,
  connectAsPerson,
  connectedPerson,
  connectOverHttp,
  exportOf,
  enrolments,
  freshRuntime,
  isErrorOf,
  objectExists,
  registryEvents,
  restoreVia,
  expectOk,
  storeTables,
  TOOLS,
  textOf,
  tokenRequest,
  asChanges,
} from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

describe('the whole thing, over the real routes', () => {
  it('C117 - #67 the whole dance and the whole tool flow over one socket', async () => {
    const { client, tenantId, connection } = await connectedPerson('Alex Rivera');

    expect(connection.accessToken.split(':')).toHaveLength(3);
    expect(connection.refreshToken.split(':')).toHaveLength(3);
    expect(connection.expiresIn).toBe(3600);
    expect(connection.client.body['client_secret_expires_at']).toBe(0);

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort());

    const career = buildFullDocument('Alex Rivera');
    const empty = JSON.parse(
      textOf(expectOk(await client.callTool({ name: 'get_career_record', arguments: {} }))),
    ) as { version: number; record: ProfileDocument };
    expect(empty).toMatchObject({ version: 0 });
    expect(empty.record.roles).toEqual([]);

    const written = JSON.parse(
      textOf(
        expectOk(
          await client.callTool({
            name: 'save_career_record',
            arguments: { changes: asChanges(career), baseVersion: 0, note: 'the whole CV' },
          }),
        ),
      ),
    ) as { version: number; stored: { roles: { count: number } } };
    expect(written).toMatchObject({ version: 1, stored: { roles: { count: 2 } } });

    const read = JSON.parse(
      textOf(expectOk(await client.callTool({ name: 'get_career_record', arguments: {} }))),
    ) as { version: number; record: ProfileDocument };
    expect(read.record).toEqual({ ...career, comments: [] });

    const history = JSON.parse(
      textOf(expectOk(await client.callTool({ name: 'list_career_versions', arguments: {} }))),
    ) as { current: number; versions: { note: string }[] };
    expect(history.current).toBe(1);
    expect(history.versions.map((one) => one.note)).toEqual(['the whole CV']);

    const undone = JSON.parse(
      textOf(
        expectOk(await client.callTool({ name: 'restore_career_version', arguments: { version: 1 } })),
      ),
    ) as { version: number };
    expect(undone.version).toBe(2);

    const exported = await client.callTool({ name: 'export_career_record', arguments: {} });
    expect(isErrorOf(exported)).toBe(false);
    expect(textOf(exported)).toContain('the whole career record as one file');
    expect(exportOf(exported)?.record).toEqual(career);
    await restoreVia(client, tenantId, career);

    const events = await auditEvents(tenantId);
    expect(events.filter((event) => event.ev === 'auth').map((event) => event.kind)).toEqual([
      'consent_granted',
      'code_exchanged',
    ]);
    expect(
      events.every((event) => !('person' in event) || event.person === tenantId),
    ).toBe(true);
  });

  // `abortAllDurableObjects()` evicts every live instance, so only storage survives.
  it('C118 - #67 a record stored before a restart is read after it', async () => {
    const { client, tenantId, connection } = await connectedPerson();
    const career = buildFullDocument('Alex Rivera');
    await restoreVia(client, tenantId, career);
    const before = exportOf(await client.callTool({ name: 'export_career_record', arguments: {} }));
    await client.close();

    await abortAllDurableObjects();

    const second = await connectOverHttp(connection.accessToken);
    const after = await second.callTool({ name: 'export_career_record', arguments: {} });

    expect(isErrorOf(after)).toBe(false);
    expect(exportOf(after)?.record).toEqual(before?.record);
    expect(exportOf(after)?.record).toEqual(career);
    expect(await objectExists(tenantId)).toBe(true);
  });

  // The registry object is evicted too, so the enrolment row comes back from storage.
  it('C119 - the tokens issued before a restart still work after it', async () => {
    const connection = await connectAsPerson();

    await abortAllDurableObjects();

    const client = await connectOverHttp(connection.accessToken);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: connection.refreshToken,
      client_id: connection.client.clientId,
      ...(connection.client.clientSecret === undefined
        ? {}
        : { client_secret: connection.client.clientSecret }),
    });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);

    expect((await enrolments()).map((row) => row.tenantId)).toEqual([
      connection.person.tenantId,
    ]);
  });

  it('C121 - the deployment holds the registry, one object per person, and nothing else', async () => {
    const { client, tenantId } = await connectedPerson('Alex Rivera');
    await restoreVia(client, tenantId, buildFullDocument('Alex Rivera'));

    expect((await enrolments()).map((row) => row.label)).toEqual(['Alex Rivera']);
    expect(JSON.stringify(await registryEvents())).not.toContain(tenantId);

    expect(await storeTables(tenantId)).toEqual(['audit', 'document_version', 'meta']);

    // `client:` is the registration, `grant:` the authorization, `token:` the access token.
    const listed = await env.OAUTH_KV.list();
    const prefixes = new Set(listed.keys.map((key) => key.name.split(':')[0]));
    expect([...prefixes].sort()).toEqual(['client', 'grant', 'token']);
    const values: string[] = [];
    for (const key of listed.keys) values.push((await env.OAUTH_KV.get(key.name)) ?? '');
    const everything = values.join('\n');
    for (const marker of ['Northwind', 'Alex Rivera', 'Acme Corp', 'Ledger rewrite']) {
      expect(everything, marker).not.toContain(marker);
    }
  });

  // Two SQLite databases in two objects; the addressing that reaches one cannot name the other.
  it('C201 - #25 T2.1 two people import over the same server and each sees only their own', async () => {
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

    for (const [who, mine, theirs] of [
      [alice, 'Alice Aardvark', 'Bob Barker'],
      [bob, 'Bob Barker', 'Alice Aardvark'],
    ] as const) {
      const career = await careerOf(who.client);
      expect(career).toContain(mine);
      expect(career).not.toContain(theirs);
    }

    expect(alice.tenantId).not.toBe(bob.tenantId);
    expect(JSON.stringify(await auditEvents(alice.tenantId))).not.toContain(bob.tenantId);
    expect(JSON.stringify(await auditEvents(bob.tenantId))).not.toContain(alice.tenantId);

    // Bob's token with a header naming Alice still lands in Bob's object.
    const forged = await connectOverHttp(bob.connection.accessToken, {
      'x-graphlog-tenant': alice.tenantId,
    });
    expect(await careerOf(forged)).toContain('Bob Barker');

    await call('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-graphlog-admin': 'test-admin-secret' },
      body: JSON.stringify({ tenantId: alice.tenantId }),
    });
    expect(await careerOf(bob.client)).toContain('Bob Barker');
    expect(await storeTables(alice.tenantId)).toEqual([]);
  });
});
