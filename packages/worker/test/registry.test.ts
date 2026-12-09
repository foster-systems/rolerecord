// An access code is never stored, only its SHA-256, and the comparison is
// constant-time over every row with no early exit.
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/secrets.js';
import { CODES_PER_DAY, MAX_ATTEMPTS, PENDING_TTL, type Registry } from '../src/registry.js';
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import {
  enrol,
  enrolments,
  freshRuntime,
  inRegistry,
  registryEvents,
  registryStub,
  uuid,
} from './harness.js';

beforeEach(freshRuntime);

const NOW = 1_780_000_000_000;

async function pending(id: string, at = NOW): Promise<string> {
  const key = await sha256Hex(id);
  await registryStub().beginAuthorization(key, '{"clientId":"c"}', at + PENDING_TTL, at);
  return key;
}

describe('hashSecret', () => {
  it('C65 - is stable, 64 lowercase hex characters, and changes with the input', async () => {
    const digest = await sha256Hex('glg_a-secret');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex('glg_a-secret')).toBe(digest);
    expect(await sha256Hex('glg_a-secrez')).not.toBe(digest);
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});

describe('finding a person by their access code', () => {
  // The lookup also decides the pending authorization: the two are one indivisible step.
  it('C66 - returns the record whose digest matches', async () => {
    const alice = await enrol('Alice');
    const bob = await enrol('Bob');
    const key = await pending('one');

    const outcome = await registryStub().consent(key, await sha256Hex(bob.code), NOW);

    expect(outcome).toEqual({ kind: 'granted', tenantId: bob.tenantId, request: '{"clientId":"c"}' });
    expect(bob.tenantId).not.toBe(alice.tenantId);
  });

  // A digest one character from a real one must be as wrong as a digest of nothing.
  it('C67 - returns null for an unknown, empty or near-miss secret, and never throws', async () => {
    const alice = await enrol('Alice');
    const real = await sha256Hex(alice.code);
    const nearMiss = `${real.slice(0, 63)}${real.endsWith('a') ? 'b' : 'a'}`;

    for (const digest of [await sha256Hex('glg_nobody'), await sha256Hex(''), nearMiss, '']) {
      const outcome = await registryStub().consent(await pending(`try-${digest}`), digest, NOW);
      expect(outcome.kind).toBe('retry');
    }
  });

  it('C68 - #57 #416 #382 #445 holds the account and its access, and no secret, and list hands back three', async () => {
    const alice = await enrol('Alice');

    const columns = await inRegistry((sql) =>
      sql
        .exec<{ name: string; [k: string]: SqlStorageValue }>(
          `select name from pragma_table_info('tenant')`,
        )
        .toArray()
        .map((row) => row.name)
        .sort(),
    );
    expect(columns).toEqual(['access_until', 'code_digest', 'confirmed_sub', 'email', 'email_hash', 'enrolled_at', 'id', 'label', 'notice_stage', 'read_only_since', 'renews', 'sub_id', 'voucher', 'voucher_until']);

    const stored = await inRegistry((sql) =>
      sql
        .exec<{ code_digest: string; [k: string]: SqlStorageValue }>('select * from tenant')
        .toArray(),
    );
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(alice.code);
    expect(stored[0]?.code_digest).toBe(await sha256Hex(alice.code));
    // Null, not empty, so the unique index holds while hand-enrolled rows have no address.
    expect(stored[0]?.['email_hash']).toBeNull();
    expect(stored[0]?.['email']).toBeNull();

    const listed = await enrolments();
    expect(listed).toEqual([
      { tenantId: alice.tenantId, label: 'Alice', enrolledAt: alice.enrolledAt },
    ]);
    expect(JSON.stringify(listed)).not.toContain(alice.code);
    expect(JSON.stringify(listed)).not.toContain('code_digest');
  });
});

describe('the table', () => {
  it('C69 - list is insertion order and get resolves by id', async () => {
    const first = await enrol('First');
    const second = await enrol('Second');
    const third = await enrol('Third');

    expect((await enrolments()).map((row) => row.label)).toEqual(['First', 'Second', 'Third']);
    expect(await registryStub().get(second.tenantId)).toEqual({
      tenantId: second.tenantId,
      label: 'Second',
      enrolledAt: second.enrolledAt,
    });
    expect(await registryStub().get(third.tenantId)).not.toBeNull();
    expect(await registryStub().get(uuid(77))).toBeNull();
    expect(first.tenantId).not.toBe(second.tenantId);
  });

  it('C70 - remove drops one person and leaves the other untouched', async () => {
    const alice = await enrol('Alice');
    const bob = await enrol('Bob');

    expect(await registryStub().remove(alice.tenantId)).toBe(true);

    expect((await enrolments()).map((row) => row.label)).toEqual(['Bob']);
    expect(await registryStub().get(alice.tenantId)).toBeNull();
    const outcome = await registryStub().consent(await pending('after'), await sha256Hex(alice.code), NOW);
    expect(outcome.kind).toBe('retry');
    expect(await registryStub().remove(alice.tenantId)).toBe(false);
    expect((await enrolments()).map((row) => row.label)).toEqual(['Bob']);
    expect(bob.label).toBe('Bob');
  });

  // The name resolves to one instance: two stubs are two references to one writer.
  it('C71 - a second stub is the same object and sees what the first wrote', async () => {
    const first = registryStub();
    const second = registryStub();
    const alice = await enrol('Alice');

    expect(await first.get(alice.tenantId)).not.toBeNull();
    expect(await second.get(alice.tenantId)).not.toBeNull();
    expect((await second.list()).length).toBe(1);
  });

  it('C72 - a registry nobody has enrolled into reads empty', async () => {
    expect(await enrolments()).toEqual([]);
    expect((await registryStub().status()).enrolled).toBe(0);
    expect((await registryStub().status()).pending).toBe(0);
  });

  // One object with one writer: no stale snapshot between stubs.
  it('C122 - #29 a stub taken before an enrolment still sees it', async () => {
    const before = registryStub();
    const alice = await enrol('Alice');
    expect(await before.get(alice.tenantId)).not.toBeNull();
  });

  it('C123 - #29 a write made through another stub is not lost', async () => {
    const alice = await enrol('Alice');
    await registryStub().remove(alice.tenantId);
    const bob = await enrol('Bob');
    expect((await registryStub().list()).map((row) => row.label)).toEqual(['Bob']);
    expect(bob.tenantId).not.toBe(alice.tenantId);
  });

  it('C127 - #29 a stub taken before a removal stops seeing the person', async () => {
    const alice = await enrol('Alice');
    const before = registryStub();
    await registryStub().remove(alice.tenantId);
    expect(await before.get(alice.tenantId)).toBeNull();
  });
});

describe('the pending authorization', () => {
  // Attempts are counted in the object, so two browsers posting the same pending
  // id cannot interleave past the ceiling.
  it('C148 - #29 five wrong codes are four refusals and one exhaustion', async () => {
    await enrol('Alice');
    const key = await pending('guessed');
    const wrong = await sha256Hex('glg_not-a-code');

    const outcomes = [];
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      outcomes.push(await registryStub().consent(key, wrong, NOW));
    }

    expect(outcomes.map((outcome) => outcome.kind)).toEqual([
      'retry',
      'retry',
      'retry',
      'retry',
      'exhausted',
    ]);
    expect(outcomes.slice(0, 4).map((outcome) => ('attempts' in outcome ? outcome.attempts : 0))).toEqual([
      1, 2, 3, 4,
    ]);
    expect((await registryStub().consent(key, wrong, NOW)).kind).toBe('expired');
    expect((await registryStub().status()).pending).toBe(0);
  });

  it('C94 - #29 a pending authorization past its expiry issues nothing, right code or not', async () => {
    const alice = await enrol('Alice');
    const key = await pending('stale');

    const outcome = await registryStub().consent(
      key,
      await sha256Hex(alice.code),
      NOW + PENDING_TTL + 1,
    );

    expect(outcome.kind).toBe('expired');
    expect((await registryStub().status()).pending).toBe(0);
  });

  it('C1524 - the sweep of expired attempts is found by an index, not a scan of every row', async () => {
    await pending('indexed');
    const plan = await inRegistry((sql) =>
      sql
        .exec<{ detail: string }>('explain query plan delete from pending where expires_at <= ?', NOW)
        .toArray()
        .map((row) => row.detail)
        .join('\n'),
    );
    expect(plan).toContain('pending_expires');
  });
});

describe('the dropped columns', () => {
  it('C1606 - an old-shape registry loses the columns nothing reads and the retired subscribe pages\' pending rows on wake, and keeps every account and sign-in', async () => {
    const alice = await enrol('Alice');
    const signIn = await pending('a sign-in');
    await inRegistry((sql) => {
      for (const column of ['free', 'confirmed', 'notices', 'trial', 'trial_warned', 'no_statistics']) {
        sql.exec(`alter table tenant add column ${column} integer not null default 0`);
      }
      for (const column of ['subscription', 'sub_status', 'paid_until', 'lapsed_at', 'free_until', 'price_currency', 'price_interval', 'ends_at']) {
        sql.exec(`alter table tenant add column ${column} text`);
      }
      sql.exec('alter table tenant add column price_amount integer');
      sql.exec("update tenant set free = 1, free_until = '2026-11-01', sub_status = 'active'");
      for (const column of ['paying', 'free_week']) sql.exec(`alter table growth_day add column ${column} integer not null default 0`);
      sql.exec("insert into growth_day (day, accounts, monthly, paying, free_week) values ('2026-11-01', 3, 2, 1, 1)");
      for (const [key, request] of [['l', 'subscribe:link'], ['s', 'subscribe'], ['c', 'subscribe:confirm'], ['w', 'withdraw'], ['x', 'withdraw:confirm'], ['d', 'delete']]) {
        sql.exec('insert into pending (key, request, expires_at, attempts, tenant_id) values (?, ?, ?, 0, ?)', key, request, Date.now() + 60_000, alice.tenantId);
      }
    });

    await abortAllDurableObjects();
    expect(await enrolments()).toEqual([{ tenantId: alice.tenantId, label: 'Alice', enrolledAt: alice.enrolledAt }]);

    const after = await inRegistry((sql) => ({
      tenant: sql.exec('select * from tenant limit 0').columnNames.slice().sort(),
      growth: sql.exec('select * from growth_day').toArray(),
      pending: sql.exec<{ request: string }>('select request from pending order by request').toArray().map((row) => row.request),
    }));
    expect(after.tenant).toEqual(['access_until', 'code_digest', 'confirmed_sub', 'email', 'email_hash', 'enrolled_at', 'id', 'label', 'notice_stage', 'read_only_since', 'renews', 'sub_id', 'voucher', 'voucher_until']);
    expect(after.growth).toEqual([{ day: '2026-11-01', accounts: 3, monthly: 2 }]);
    expect(after.pending).toEqual(['delete', 'withdraw', 'withdraw:confirm', '{"clientId":"c"}']);
    expect((await registryStub().consent(signIn, await sha256Hex(alice.code), NOW)).kind).toBe('granted');
  });
});

describe('the code budget', () => {
  it('C1529 - ten codes a UTC day per address; the next day starts again, and no earlier day is kept', async () => {
    const budget = await sha256Hex('someone@example.test');
    const code = (at: number) => async (key: string) =>
      registryStub().beginEmailCode(key, 'someone@example.test', null, 'c'.repeat(64), at + 60_000, at, budget);
    const today = code(NOW);
    const outcomes = [];
    for (let i = 0; i <= CODES_PER_DAY; i += 1) outcomes.push(await today(await pending(`today${String(i)}`)));
    expect(outcomes.slice(0, CODES_PER_DAY).every((one) => one === 'sign-in')).toBe(true);
    expect(outcomes.at(-1)).toBe('limited');

    const tomorrow = NOW + 86_400_000;
    expect(await code(tomorrow)(await pending('tomorrow', tomorrow))).toBe('sign-in');

    const rows = (): Promise<unknown[]> => inRegistry((sql) => sql.exec('select day, sent from code_budget').toArray());
    expect(await rows()).toEqual([{ day: new Date(tomorrow).toISOString().slice(0, 10), sent: 1 }]);

    await runInDurableObject(registryStub(), async (instance: Registry) => instance.alarm());
    expect(await rows()).toEqual([]);
  });
});

describe('the registry log', () => {
  // An event about a person belongs in their own object, where their deletion
  // takes it; the registry drops one that names anybody, whole.
  it('C231 - #29 the registry log names nobody, and refuses an event that does', async () => {
    await registryStub().record({ ev: 'auth', kind: 'authorize_started' });
    await registryStub().record({ ev: 'auth', kind: 'consent_granted', person: uuid(5) });

    const events = await registryEvents();
    expect(events.map((event) => event.ev)).toEqual(['auth', 'audit']);
    expect(events[0]).toMatchObject({ ev: 'auth', kind: 'authorize_started' });
    expect(events[1]).toMatchObject({ ev: 'audit', kind: 'dropped' });
    expect(JSON.stringify(events)).not.toContain(uuid(5));
  });
});
