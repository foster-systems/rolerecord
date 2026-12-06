// The operator's routes: enrol, list, delete, audit, behind one secret.
// `scripts/admin.mjs` is the command line in front of them.
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/secrets.js';
import {
  admin,
  ADMIN_SECRET,
  auditEvents,
  bucketKeys,
  buildTestDocument,
  call,
  careerOf,
  dumpVia,
  closeClients,
  connectAsPerson,
  connectedPerson,
  connectOverHttp,
  enrol,
  enrolments,
  freshRuntime,
  inRegistry,
  inStore,
  objectExists,
  registryEvents,
  registryStub,
  restoreVia,
  signInByEmail,
  storeTables,
  textOf,
  uuid,
} from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

async function kvKeysFor(tenantId: string): Promise<string[]> {
  const listed = await env.OAUTH_KV.list();
  return listed.keys.map((key) => key.name).filter((name) => name.includes(tenantId));
}

describe('the door on the admin route', () => {
  // The route is on the public internet: one secret in one header, compared in
  // constant time; closed when unset; every wrong answer is one empty 401.
  it('C230 - #29 the admin route is closed without the secret, and one answer for every wrong one', async () => {
    await enrol('Alice');

    const refusals = await Promise.all([
      call('/admin/list'),
      call('/admin/list', { headers: { 'x-graphlog-admin': '' } }),
      call('/admin/list', { headers: { 'x-graphlog-admin': 'wrong' } }),
      call('/admin/list', { headers: { 'x-graphlog-admin': ADMIN_SECRET.slice(0, -1) } }),
      call('/admin/list', { headers: { authorization: `Bearer ${ADMIN_SECRET}` } }),
      call('/admin/enrol', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Intruder' }),
      }),
      call('/admin/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: uuid(1) }),
      }),
      call('/admin/audit'),
    ]);

    const bodies: string[] = [];
    for (const response of refusals) {
      expect(response.status).toBe(401);
      bodies.push(await response.text());
    }
    expect(new Set(bodies)).toEqual(new Set(['']));

    expect((await enrolments()).map((row) => row.label)).toEqual(['Alice']);

    const connection = await connectAsPerson();
    const withToken = await call('/admin/list', {
      headers: { 'x-graphlog-admin': connection.accessToken },
    });
    expect(withToken.status).toBe(401);
  });
});

describe('enrol and list [story:O2]', () => {
  // The registry keeps only the code's digest, so this response is its only copy.
  it('C233 - #29 #445 enrol mints a person, shows the code once, and list never shows it', async () => {
    const response = await admin('/admin/enrol', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Alex Rivera' }),
    });
    expect(response.status).toBe(200);
    const enrolled = (await response.json()) as Record<string, string>;

    expect(Object.keys(enrolled).sort()).toEqual([
      'code',
      'enrolledAt',
      'label',
      'note',
      'tenantId',
    ]);
    expect(enrolled['code']).toMatch(/^glg_[A-Za-z0-9_-]{43}$/);
    expect(enrolled['label']).toBe('Alex Rivera');
    expect(enrolled['note']).toContain('shown once');

    const listed = await admin('/admin/list');
    const body = await listed.text();
    expect(listed.status).toBe(200);
    expect(body).toContain(String(enrolled['tenantId']));
    expect(body).toContain('Alex Rivera');
    expect(body).not.toContain(String(enrolled['code']));

    // The id is a primary key and the digest unique: never a second row for one person.
    const noLabel = await admin('/admin/enrol', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noLabel.status).toBe(400);
  });

  it('C232 - #29 #445 list is the whole list, in enrolment order, and its counts', async () => {
    const first = await enrol('First');
    const second = await enrol('Second');

    const body = (await (await admin('/admin/list')).json()) as {
      enrolled: { tenantId: string; label: string; enrolledAt: string }[];
      counts: unknown;
    };

    expect(Object.keys(body)).toEqual(['enrolled', 'counts']);
    expect(body.counts).toEqual({ enrolled: 2, withEmail: 0, hashOnly: 0 });
    expect(body.enrolled.map((row) => row.label)).toEqual(['First', 'Second']);
    expect(Object.keys(body.enrolled[0] ?? {}).sort()).toEqual([
      'enrolledAt',
      'label',
      'tenantId',
    ]);
    expect(body.enrolled[0]?.tenantId).toBe(first.tenantId);
    expect(body.enrolled[1]?.tenantId).toBe(second.tenantId);
  });
});

describe('delete [story:O2]', () => {
  // Deleting the object takes their graph, `meta` and audit table in one statement.
  it('C120 - an enrolled person is minted, used, and deleted without trace', async () => {
    const { client, tenantId, connection } = await connectedPerson('Alex Rivera');
    await restoreVia(client, tenantId, buildTestDocument('Alex Rivera'));
    expect(await careerOf(client)).toContain('Alex Rivera');
    expect((await auditEvents(tenantId)).length).toBeGreaterThan(0);
    expect((await kvKeysFor(tenantId)).length).toBeGreaterThan(0);
    const dumped = await dumpVia(tenantId);
    expect(dumped['outcome']).toBe('written');
    expect(await bucketKeys()).toEqual([dumped['key']]);

    const deleted = await admin('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
    expect(deleted.status).toBe(200);
    const report = (await deleted.json()) as Record<string, unknown>;

    expect(Object.keys(report).sort()).toEqual([
      'dumps',
      'grants',
      'object',
      'registry',
      'registryCopies',
      'tenantId',
    ]);
    expect(report['tenantId']).toBe(tenantId);
    expect(report['registry']).toEqual({ removed: 1 });
    expect(report['grants']).toEqual({ revoked: 1 });
    expect(report['dumps']).toEqual({ removed: 1 });
    expect(report['registryCopies']).toEqual({ rewritten: 0 });
    const object = report['object'] as { bookmark: string | null; removed: Record<string, number> };
    expect(object.removed.versions).toBeGreaterThan(0);
    // Local `workerd` has no point-in-time recovery and returns an all-zero
    // stub, so only that a bookmark was taken is asserted.
    expect(typeof object.bookmark === 'string' || object.bookmark === null).toBe(true);

    expect(await enrolments()).toEqual([]);
    expect(await storeTables(tenantId)).toEqual([]);
    expect(await inStore(tenantId, (store) => store.read().version)).toBe(0);
    expect(await kvKeysFor(tenantId)).toEqual([]);
    expect(await bucketKeys()).toEqual([]);
    const after = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(after.status).toBe(401);

    // The person's events went with their object; only the registry log, which
    // names nobody, can record the deletion.
    const events = await registryEvents();
    expect(events.some((event) => event.ev === 'audit' && event.kind === 'purged')).toBe(true);
    expect(JSON.stringify(events)).not.toContain(tenantId);
  });

  it('C195 - #25 deleting one person removes their grants and tokens and nobody else’s', async () => {
    const alice = await connectedPerson('Alice');
    const bob = await connectedPerson('Bob');
    await alice.client.callTool({ name: 'export_career_record', arguments: {} });
    await bob.client.callTool({ name: 'export_career_record', arguments: {} });

    const bobKeysBefore = await kvKeysFor(bob.tenantId);
    expect(bobKeysBefore.length).toBeGreaterThan(0);

    await admin('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: alice.tenantId }),
    });

    expect(await kvKeysFor(alice.tenantId)).toEqual([]);
    expect(await kvKeysFor(bob.tenantId)).toEqual(bobKeysBefore);
    expect((await enrolments()).map((row) => row.label)).toEqual(['Bob']);
    expect(await objectExists(bob.tenantId)).toBe(true);
    expect((await bob.client.listTools()).tools.length).toBeGreaterThan(0);

    const bad = await admin('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: '../../etc/passwd' }),
    });
    expect(bad.status).toBe(400);
    expect((await enrolments()).length).toBe(1);
  });
});

describe('reset-codes', () => {
  it('C1546 - support resets an address\'s spent codes for today, by any variant of it, and learns nothing else', async () => {
    const tag = crypto.randomUUID().slice(0, 6);
    const address = `me${tag}@gmail.com`;
    const [mine, theirs] = [await sha256Hex(address), await sha256Hex('someone.else@example.test')];
    const today = new Date().toISOString().slice(0, 10);
    await inRegistry((sql) =>
      sql.exec('insert into code_budget (digest, day, sent) values (?, ?, 10), (?, ?, 3)', mine, today, theirs, today),
    );
    const reset = (body: unknown): Promise<Response> =>
      admin('/admin/reset-codes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const done = await reset({ address: ` M.E${tag}+Help@GoogleMail.com ` });
    expect(done.status).toBe(200);
    const text = await done.text();
    expect(JSON.parse(text)).toEqual({ reset: true });
    expect(text.toLowerCase()).not.toContain(tag);
    expect(await inRegistry((sql) => sql.exec('select sent from code_budget').toArray())).toEqual([{ sent: 3 }]);
    expect(await (await reset({ address })).json()).toEqual({ reset: false });
    expect((await reset({ address: 'not an address' })).status).toBe(400);
    expect((await call('/admin/reset-codes', { method: 'POST', body: JSON.stringify({ address }) })).status).toBe(401);

    await signInByEmail(address);
  });
});

describe('signout [story:O2]', () => {
  it('C1510 - signout ends every grant of one person and leaves the account and record', async () => {
    const alice = await connectedPerson('Alice');
    await restoreVia(alice.client, alice.tenantId, buildTestDocument('Alice'));
    const second = await connectAsPerson(alice.connection.person);
    const bob = await connectedPerson('Bob');

    const response = await admin('/admin/signout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: alice.tenantId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tenantId: alice.tenantId, revoked: 2 });

    expect(await kvKeysFor(alice.tenantId)).toEqual([]);
    for (const token of [alice.connection.accessToken, second.accessToken]) {
      const refused = await call('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(refused.status).toBe(401);
    }

    expect((await enrolments()).map((row) => row.label).sort()).toEqual(['Alice', 'Bob']);
    expect(await objectExists(alice.tenantId)).toBe(true);
    const again = await connectAsPerson(alice.connection.person);
    const client = await connectOverHttp(again.accessToken);
    expect(await careerOf(client)).toContain('Alice');
    expect(await bob.client.listTools()).toHaveProperty('tools');

    const malformed = await admin('/admin/signout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: 'not-an-id' }),
    });
    expect(malformed.status).toBe(400);
  });
});

describe('removed routes', () => {
  it('C1616 - nostats is an unknown route, and no route lists it', async () => {
    const { tenantId } = await enrol('First');
    const response = await admin('/admin/nostats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string; routes: string[] };
    expect(body.error).toBe('unknown admin route');
    expect(body.routes.join(' ')).not.toMatch(/stat/);
  });
});

describe('audit', () => {
  // Events raised before anybody is known go to the registry's table.
  it('C235 - #29 the audit route reads the person’s table, and the registry’s without one', async () => {
    const { client, tenantId } = await connectedPerson();
    await client.callTool({ name: 'export_career_record', arguments: {} });

    const mine = (await (await admin(`/admin/audit?tenant=${tenantId}`)).json()) as {
      scope: string;
      events: { ev: string; kind?: string; person?: string }[];
    };
    expect(mine.scope).toBe(tenantId);
    expect(mine.events.map((event) => event.ev).filter((ev) => ev !== 'http')).toEqual([
      'auth',
      'auth',
      'client',
      'tool',
    ]);
    expect(mine.events.every((event) => event.person === undefined || event.person === tenantId)).toBe(
      true,
    );

    const registry = (await (await admin('/admin/audit')).json()) as {
      scope: string;
      events: { ev: string; kind?: string; person?: string }[];
    };
    expect(registry.scope).toBe('registry');
    expect(registry.events.map((event) => event.kind)).toEqual([
      'client_registered',
      'authorize_started',
    ]);
    expect(registry.events.every((event) => event.person === undefined)).toBe(true);
    expect(JSON.stringify(registry.events)).not.toContain(tenantId);

    expect((await admin('/admin/audit?tenant=not-an-id')).status).toBe(400);
    const unknown = await admin('/admin/nothing');
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain('unknown admin route');
    expect((await registryStub().status()).enrolled).toBe(1);
  });
});

describe('metrics', () => {
  it('C1312 - the metrics route needs the admin secret and names people by id only', async () => {
    const someone = await connectedPerson('Dana Whitfield');
    await someone.client.callTool({ name: 'get_career_record', arguments: {} });
    const ours = await connectedPerson('pot-a');
    await ours.client.callTool({ name: 'show_career_record', arguments: {} });

    expect((await call('/admin/metrics')).status).toBe(401);
    expect((await call('/admin/metrics', { headers: { 'x-graphlog-admin': 'wrong' } })).status).toBe(401);

    const response = await admin('/admin/metrics?days=400');
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text) as {
      since: string;
      people: { id: string; test: boolean; events: Record<string, unknown>[] }[];
    };
    // Clamped to the log's thirty days.
    const span = Date.now() - Date.parse(body.since);
    expect(span).toBeGreaterThanOrEqual(30 * 86_400_000 - 60_000);
    expect(span).toBeLessThanOrEqual(30 * 86_400_000 + 60_000);
    expect(text).not.toContain('Dana');
    expect(text).not.toContain('pot-a');
    expect(body.people.map((person) => [person.id, person.test])).toEqual([
      [someone.tenantId, false],
      [ours.tenantId, true],
    ]);
    const mine = body.people[0]?.events ?? [];
    expect(mine.some((event) => event['ev'] === 'http' && event['tool'] === 'get_career_record')).toBe(true);
    expect(mine.some((event) => event['ev'] === 'tool' && event['tool'] === 'get_career_record')).toBe(true);
    for (const event of body.people.flatMap((person) => person.events)) {
      expect(event['ev']).not.toBe('auth');
      for (const hidden of ['person', 'addr', 'method', 'route', 'client']) expect(event).not.toHaveProperty(hidden);
    }
  });
});
