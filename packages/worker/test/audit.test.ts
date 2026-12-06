import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObjectAuditLog, type AuditEvent, type AuditRecord } from '../src/audit.js';
import type { Tenant } from '../src/tenant.js';
import {
  auditEvents,
  auditText,
  buildFullDocument,
  call,
  closeClients,
  connectedPerson,
  freshRuntime,
  inObject,
  isErrorOf,
  registryEvents,
  restoreVia,
  SECOND_TENANT,
  stubFor,
  TENANT,
  textOf,
  type Connection,
} from './harness.js';

/** A stored career with an undeclared key: the import hint quotes it back to the model, and the log must not carry it. */
function strayFieldFile(): Record<string, unknown> {
  const career = buildFullDocument();
  return {
    tenantId: TENANT,
    exportedAt: '2026-09-15T08:00:00.000Z',
    schemaVersion: 6,
    document: { ...career, roles: [{ ...career.roles[0], QQLEAKQQ: 'Acme Corp' }, career.roles[1]] },
  };
}

/** A career the import refuses; the refusal names the path `roles[0].start`, which the log must not carry. */
function fileThisBuildWillNotTake(): Record<string, unknown> {
  const career = buildFullDocument();
  return {
    tenantId: TENANT,
    exportedAt: '2026-09-15T08:00:00.000Z',
    schemaVersion: 6,
    document: { ...career, roles: [{ ...career.roles[0], start: 'last spring' }, career.roles[1]] },
  };
}

const DAY_MS = 86_400_000;

function toolEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    ev: 'tool',
    tool: 'export_career_record',
    outcome: 'ok',
    ms: 3,
    ...overrides,
  } as AuditEvent;
}

async function driveSession(): Promise<Connection> {
  const { client, connection } = await connectedPerson();
  // 1. a read on an empty store
  await client.callTool({ name: 'export_career_record', arguments: {} });
  // 2. a stored write whose hint quotes the undeclared key
  const stored = await client.callTool({
    name: 'import_career_record',
    arguments: { export: strayFieldFile() },
  });
  expect(isErrorOf(stored), textOf(stored)).toBe(false);
  expect(textOf(stored)).toContain('QQLEAKQQ');
  // 3. a read that hands the document back
  await client.callTool({ name: 'export_career_record', arguments: {} });
  // 4. a refused write whose message names a path in the career
  const declined = await client.callTool({
    name: 'import_career_record',
    arguments: { export: fileThisBuildWillNotTake() },
  });
  expect(isErrorOf(declined)).toBe(true);
  expect(textOf(declined)).toContain('roles[0].start');
  return connection;
}

beforeEach(freshRuntime);
afterEach(closeClients);

describe('the audit table against a real session [story:P2]', () => {
  it('C132 - no word of the career graph reaches the log', async () => {
    const { person } = await driveSession();
    const written = await auditText(person.tenantId);

    expect(written.length, 'the session recorded something at all').toBeGreaterThan(0);
    // Each marker must be in the career first, or a fixture edit leaves it passing while checking nothing.
    const career = JSON.stringify(buildFullDocument());
    for (const marker of [
      'Acme Corp',
      'Northwind Trading Ltd',
      'University of Warsaw',
      'Ledger rewrite',
      'Certified Kubernetes Administrator',
      'checkout latency',
      'Lead a platform team',
      'no lost entry',
    ]) {
      expect(career, `${marker} is not in the career this session writes`).toContain(marker);
      expect(written, `${marker} must not appear in the audit table`).not.toContain(marker);
    }
    expect(written).not.toContain('QQLEAKQQ');
    expect(written).not.toContain('roles[0]');
  });

  it('C133 - no credential presented reaches the log', async () => {
    const connection = await driveSession();
    const written = await auditText(connection.person.tenantId);
    const registry = JSON.stringify(await registryEvents());

    for (const credential of [
      connection.person.code,
      connection.client.clientSecret ?? 'no-client-secret',
      connection.accessToken,
      connection.refreshToken,
    ]) {
      expect(credential.length).toBeGreaterThan(8);
      expect(written, credential.slice(0, 6)).not.toContain(credential);
      expect(registry, credential.slice(0, 6)).not.toContain(credential);
    }
    expect(written).not.toContain('Bearer');
    expect(written).not.toContain('authorization');
    expect(written).not.toContain('glg_');
    expect(written).not.toContain('glp_');
  });

  // The positive half: "contains nothing" passes on an empty table.
  it('C134 - the log holds ids, counts and outcomes, and that is all', async () => {
    const { person } = await driveSession();
    const all = await auditEvents(person.tenantId);
    // The Worker's timing rows land after each answer; C1311 reads them.
    const records = all.filter((event) => event.ev !== 'http');

    const auth = records.filter((event) => event.ev === 'auth');
    expect(auth.map((event) => event.kind)).toEqual(['consent_granted', 'code_exchanged']);
    expect(auth.every((event) => event.person === person.tenantId)).toBe(true);
    // The connect carries the client's `initialized`, so the first tool call is fourth.
    expect(records.findIndex((event) => event.ev === 'tool')).toBe(3);
    const clientEvents = records.filter((event) => event.ev === 'client');
    expect(clientEvents.map((event) => event.kind)).toEqual(['initialized']);
    expect(clientEvents[0]?.person).toBe(person.tenantId);

    const tools = records.filter((event) => event.ev === 'tool');
    expect(tools.map((event) => event.tool)).toEqual([
      'export_career_record',
      'import_career_record',
      'export_career_record',
      'import_career_record',
    ]);
    // A store nobody has written hands over the empty shell, so the first read is `ok`.
    expect(tools.map((event) => event.outcome)).toEqual(['ok', 'ok', 'ok', 'error']);
    // `refused`, not `document_rejected`: the envelope was readable, a field inside it was not.
    expect(tools.at(-1)?.kind).toBe('refused');
    // A decline carries its size too, or it reads as a call that carried nothing.
    expect(tools[1]?.bytes).toBeGreaterThan(1000);
    expect(tools.at(-1)?.bytes).toBeGreaterThan(1000);
    expect(tools.every((event) => event.person === person.tenantId)).toBe(true);
    // One request id per POST.
    const rids = tools.map((event) => event.rid);
    expect(rids.every((rid) => typeof rid === 'string' && /^[0-9a-f]{1,16}$/.test(rid))).toBe(true);
    expect(new Set(rids).size).toBe(4);

    const allowed = new Set([
      't',
      'ev',
      'tool',
      'outcome',
      'ms',
      'rid',
      'person',
      'kind',
      'bytes',
      'counts',
      // `auth`
      'client',
      'n',
      // `client`
      'name',
      'ver',
      'views',
      'proto',
      // `http`
      'addr',
      'method',
      'route',
      'status',
      'rpc',
      'cold',
    ]);
    for (const record of all) {
      for (const key of Object.keys(record)) expect(allowed.has(key), key).toBe(true);
    }
  });

  it('C1311 - every /mcp request leaves the Worker’s timing: what it asked, its status and the answer’s size', async () => {
    const { client, tenantId, connection } = await connectedPerson();
    await client.callTool({ name: 'export_career_record', arguments: {} });
    const raw = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'get_career_record', arguments: {} },
      }),
    });
    const answer = await raw.arrayBuffer();

    // The timing rows land after each answer; wait for the third.
    const events = await vi.waitFor(async () => {
      const all = await auditEvents(tenantId);
      expect(all.filter((event) => event.ev === 'http')).toHaveLength(3);
      return all;
    });
    const http = events.filter((event) => event.ev === 'http');
    // The client's `notifications/initialized` asks for nothing and gets no row.
    expect(http.map((event) => event.rpc)).toEqual(['initialize', 'tools/call', 'tools/call']);
    expect(http.at(-1)).toMatchObject({
      route: '/mcp',
      method: 'POST',
      status: 200,
      tool: 'get_career_record',
      bytes: answer.byteLength,
      person: tenantId,
    });
    expect(http.every((event) => event.ms >= 0)).toBe(true);
    // The Worker's row and the object's row for one call share its request id.
    const tools = events.filter((event) => event.ev === 'tool');
    expect(http.slice(1).map((event) => event.rid)).toEqual(tools.map((event) => event.rid));
  });

  it('C1314 - a request is cold only when the object started for it', async () => {
    const { tenantId, connection } = await connectedPerson();
    const ask = (id: number) =>
      call('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'get_career_schema', arguments: {} } }),
      }).then((response) => response.arrayBuffer());
    // As if the object had just started, then as if an alarm or the operator's read had woken it 5 s earlier.
    const restart = (ago: number) =>
      runInDurableObject(stubFor(tenantId), (instance: Tenant) => {
        Object.assign(instance, { wokeFor: undefined, startedAt: Date.now() - ago });
      });

    await restart(0);
    await ask(1);
    await ask(2);
    await restart(5000);
    await ask(3);

    // The connect's `initialize` and these three; the timing rows land after each answer.
    const http = await vi.waitFor(async () => {
      const rows = (await auditEvents(tenantId)).filter((event) => event.ev === 'http');
      expect(rows).toHaveLength(4);
      return rows;
    });
    expect(http.slice(1).map((event) => event.cold)).toEqual([true, false, false]);
  });

  it('C146 - a store this server cannot read is a class, not a message', async () => {
    const { client, tenantId } = await connectedPerson();
    await restoreVia(client, tenantId, buildFullDocument());

    // The marker sits in the stored body, so a leak of the failure or the row would be findable.
    await inObject(tenantId, (sql) => {
      sql.exec(
        `update document_version set body = jsonb('{"header":{"headline":"x","summary":"",` +
          `"QQCORRUPTQQ":42},"roles":[],"careerBreaks":[],"education":[],"projects":[],` +
          `"skills":[],"certifications":[],"languages":[],"stories":[],"goals":[]}')`,
      );
    });

    const result = await client.callTool({ name: 'export_career_record', arguments: {} });
    expect(isErrorOf(result)).toBe(true);

    const tools = (await auditEvents(tenantId)).filter((event) => event.ev === 'tool');
    const last = tools.at(-1);
    expect(last).toMatchObject({
      tool: 'export_career_record',
      outcome: 'error',
      kind: 'store_unreadable',
    });
    const written = await auditText(tenantId);
    expect(written).not.toContain('QQCORRUPTQQ');
    expect(written).not.toContain('does not match the expected career record');
  });

  // server.ts wraps the sink in neverThrows; dropping the table makes the sink throw.
  it('C157 - a sink that throws does not reach the call it was watching', async () => {
    const { client, tenantId } = await connectedPerson();
    await restoreVia(client, tenantId, buildFullDocument());
    await inObject(tenantId, (sql) => {
      sql.exec('drop table audit');
    });

    const result = await client.callTool({ name: 'export_career_record', arguments: {} });

    expect(isErrorOf(result), textOf(result)).toBe(false);
    expect(textOf(result)).toContain('the whole career record as one file');
  });
});

describe('the sink itself', () => {
  function withLog<R>(
    fn: (
      log: ReturnType<typeof createObjectAuditLog>,
      clock: { ms: number },
      sql: SqlStorage,
    ) => R,
    options: { readonly maxBytes?: number; readonly retentionDays?: number } = {},
    tenantId: string = TENANT,
  ): Promise<R> {
    return inObject(tenantId, (sql, state) => {
      const clock = { ms: Date.parse('2026-08-03T09:00:00.000Z') };
      const log = createObjectAuditLog(state, {
        tenantId,
        now: () => clock.ms,
        ...options,
      });
      return fn(log, clock, sql);
    });
  }

  it('C142 - a declared event is written whole, with a timestamp', async () => {
    const written = await withLog((log) => {
      log.record(toolEvent({ bytes: 1234 }));
      return log.events();
    });

    expect(written).toHaveLength(1);
    const [record] = written as [AuditRecord];
    expect(record).toEqual({
      t: '2026-08-03T09:00:00.000Z',
      ev: 'tool',
      tool: 'export_career_record',
      outcome: 'ok',
      ms: 3,
      bytes: 1234,
    });
  });

  it('C1313 - since returns the events from that moment on, oldest first', async () => {
    const kept = await withLog((log, clock) => {
      log.record(toolEvent({ ms: 1 }));
      clock.ms += 86_400_000;
      log.record(toolEvent({ ms: 2 }));
      clock.ms += 1;
      log.record(toolEvent({ ms: 3 }));
      return log.since('2026-08-04T09:00:00.000Z');
    });

    expect(kept.map((event) => [event.t, event.ev === 'tool' ? event.ms : null])).toEqual([
      ['2026-08-04T09:00:00.000Z', 2],
      ['2026-08-04T09:00:00.001Z', 3],
    ]);
  });

  it('C136 - an event carrying a field the shape does not name is not written', async () => {
    const [written, text] = await withLog((log, _clock, sql) => {
      log.record({ ...toolEvent(), employer: 'QQSECRETQQ' } as unknown as AuditEvent);
      return [
        log.events(),
        sql
          .exec<{ event: string; [k: string]: SqlStorageValue }>('select event from audit')
          .toArray()
          .map((row) => row.event)
          .join('\n'),
      ] as const;
    });

    expect(written).toEqual([{ t: '2026-08-03T09:00:00.000Z', ev: 'audit', kind: 'dropped' }]);
    expect(text).not.toContain('QQSECRETQQ');
    expect(text).not.toContain('employer');
  });

  // One object per person: an event naming someone else would be a row in the wrong database.
  it('C227 - #29 an event naming another person is refused by this person\'s log', async () => {
    const written = await withLog((log) => {
      log.record(toolEvent({ person: SECOND_TENANT }));
      log.record(toolEvent({ person: TENANT }));
      return log.events();
    });

    expect(written.map((record) => record.ev)).toEqual(['audit', 'tool']);
    expect(written[0]).toMatchObject({ ev: 'audit', kind: 'dropped' });
    expect(JSON.stringify(written)).not.toContain(SECOND_TENANT);
  });

  // A dropped table is the state a deletion leaves behind.
  it('C138 - a write that cannot happen does not reach the caller', async () => {
    const outcome = await withLog((log, _clock, sql) => {
      sql.exec('drop table audit');
      try {
        log.record(toolEvent());
        return 'returned';
      } catch (error) {
        return `threw: ${error instanceof Error ? error.message : String(error)}`;
      }
    });

    expect(outcome).toBe('returned');
  });

  // Refusing the newest would let one burst blind the log.
  it('C139 - the ceiling discards the oldest events and keeps recording the newest', async () => {
    const [count, events] = await withLog(
      (log) => {
        for (let i = 0; i < 200; i += 1) log.record(toolEvent({ ms: i }));
        return [log.count(), log.events()] as const;
      },
      { maxBytes: 4096 },
    );

    expect(count).toBeLessThan(200);
    expect(count).toBeGreaterThan(0);
    const tools = events.filter((event) => event.ev === 'tool');
    expect(tools.at(-1)?.ms).toBe(199);
    expect(tools[0]?.ms).toBeGreaterThan(0);
    const capped = events
      .filter((event) => event.ev === 'audit')
      .filter((event) => event.kind === 'capped');
    expect(capped.length).toBeGreaterThan(0);
    expect(capped.every((event) => (event.n ?? 0) > 0)).toBe(true);
  });

  // One of each rare kind an operator reads after an attack, a deletion or a failed daily job.
  const RARE: readonly AuditEvent[] = [
    { ev: 'auth', kind: 'code_sent' },
    { ev: 'auth', kind: 'code_exhausted', n: 5 },
    { ev: 'auth', kind: 'signed_up' },
    { ev: 'audit', kind: 'purged' },
    { ev: 'audit', kind: 'purge_failed' },
    { ev: 'audit', kind: 'dump_failed' },
    { ev: 'audit', kind: 'growth_failed' },
  ];

  function flooded(flood: AuditEvent, maxBytes = 4096) {
    return withLog(
      (log, _clock, sql) => {
        for (const event of RARE) log.record(event);
        for (let i = 0; i < 300; i += 1) log.record(flood);
        const events = log.events();
        return {
          kinds: events.map((event) => ('kind' in event ? event.kind : undefined)),
          capped: events.filter((event) => event.ev === 'audit' && event.kind === 'capped').length,
          bytes: Number(sql.exec<{ b: number }>('select sum(length(event) + length(t) + 16) as b from audit').one().b),
        };
      },
      { maxBytes },
    );
  }

  it('C1526 - a flood of refusals past the ceiling evicts only refusals; every rare kind survives', async () => {
    const { kinds, capped, bytes } = await flooded({ ev: 'auth', kind: 'consent_expired' });
    expect(kinds).toEqual(expect.arrayContaining(RARE.map((event) => ('kind' in event ? event.kind : ''))));
    expect(kinds).toContain('consent_expired');
    expect(capped).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(4096);
  });

  it('C1550 - a flood of code_sent or code_refused, which a Turnstile solve can buy, keeps every purged and failed-job row', async () => {
    for (const flood of [{ ev: 'auth', kind: 'code_sent' }, { ev: 'auth', kind: 'code_refused', n: 1 }] as const) {
      const { kinds, bytes } = await flooded(flood);
      expect(kinds, flood.kind).toEqual(expect.arrayContaining(['purged', 'purge_failed', 'dump_failed', 'growth_failed', 'code_exhausted']));
      expect(bytes, flood.kind).toBeLessThanOrEqual(4096);
    }
  });

  it('C1547 - a flood of consent_exhausted evicts no guess, exhaustion or deletion', async () => {
    const kinds = await withLog(
      (log) => {
        log.record({ ev: 'auth', kind: 'code_refused', n: 1 });
        log.record({ ev: 'auth', kind: 'code_exhausted', n: 5 });
        log.record({ ev: 'audit', kind: 'purged' });
        for (let i = 0; i < 300; i += 1) log.record({ ev: 'auth', kind: 'consent_exhausted', n: 5 });
        return log.events().map((event) => ('kind' in event ? event.kind : undefined));
      },
      { maxBytes: 4096 },
    );
    expect(kinds).toEqual(expect.arrayContaining(['code_refused', 'code_exhausted', 'purged', 'capped']));
  });

  it('C1527 - rows all of one kind past the ceiling give way oldest first, and the bound holds', async () => {
    const maxBytes = 2048;
    const [first, last, bytes] = await withLog(
      (log, _clock, sql) => {
        for (let i = 0; i < 200; i += 1) log.record({ ev: 'auth', kind: 'code_sent', n: i });
        const sent = log.events().filter((event) => event.ev === 'auth');
        return [
          sent[0]?.n,
          sent.at(-1)?.n,
          Number(sql.exec<{ b: number }>('select sum(length(event) + length(t) + 16) as b from audit').one().b),
        ] as const;
      },
      { maxBytes },
    );
    expect(first).toBeGreaterThan(0);
    expect(last).toBe(199);
    expect(bytes).toBeLessThanOrEqual(maxBytes);
  });

  // The thirty days docs/hosting/data-promises.md promises, swept on the first write of a new day.
  it('C140 - retention drops what is past it and keeps what is not', async () => {
    const events = await withLog(
      (log, clock) => {
        log.record(toolEvent({ ms: 1 }));
        clock.ms += 29 * DAY_MS;
        log.record(toolEvent({ ms: 2 }));
        clock.ms += 2 * DAY_MS;
        log.record(toolEvent({ ms: 3 }));
        return log.events();
      },
      { retentionDays: 30 },
    );

    const tools = events.filter((event) => event.ev === 'tool');
    expect(tools.map((event) => event.ms)).toEqual([2, 3]);
    const pruned = events
      .filter((event) => event.ev === 'audit')
      .filter((event) => event.kind === 'pruned');
    expect(pruned).toHaveLength(1);
    expect(pruned[0]?.n).toBe(1);
  });
});
