// Local R2 proves the mechanism only; the EU jurisdiction and the wall-clock schedule are proved on deploy.
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { runInDurableObject } from 'cloudflare:test';
import { STORED_DOCUMENT_VERSION, type ProfileDocument } from '@graphlog/core';
import {
  admin,
  auditEvents,
  bucketKeys,
  buildFullDocument,
  buildTestDocument,
  closeClients,
  dumpVia,
  enrol,
  freshRuntime,
  inStore,
  readDump,
  stubFor,
  TENANT,
  uuid,
} from './harness.js';
import { dumpDay, dumpKey, DUMP_HOUR_UTC, nextDumpAt } from '../src/dumps.js';
import type { Tenant } from '../src/tenant.js';
import lifecycleText from '../r2-lifecycle.json?raw';
import packageText from '../package.json?raw';
import wranglerText from '../wrangler.jsonc?raw';

beforeEach(freshRuntime);
afterEach(closeClients);

/** The runtime clears the alarm before calling the handler and runInDurableObject does not, so this clears it to see whether the handler re-armed. */
async function fireAlarm(tenantId: string): Promise<void> {
  await runInDurableObject(stubFor(tenantId), async (instance: Tenant, state) => {
    await state.storage.deleteAlarm();
    await instance.alarm();
  });
}

function store(tenantId: string, document: ProfileDocument): Promise<unknown> {
  return inStore(tenantId, (one) =>
    one.update(() => ({ document, note: 'the write under test' })),
  );
}

describe('the daily dump [story:P2, O3]', () => {
  it('C242 - #29 #67 #343 #620 the alarm writes the person’s document to R2, in the export shape', async () => {
    const document = buildTestDocument('Alex Rivera, engineer');
    await store(TENANT, document);
    expect(await bucketKeys()).toEqual([]);

    await fireAlarm(TENANT);

    const keys = await bucketKeys();
    expect(keys.length).toBe(1);
    const key = keys[0] ?? '';

    // One copy per day, sorting lexically, nothing that needs escaping.
    expect(key).toBe(dumpKey(TENANT, new Date()));
    expect(key.startsWith(`tenants/${TENANT}/`)).toBe(true);
    expect(key.endsWith(`${dumpDay(new Date())}.json`)).toBe(true);
    expect(key).not.toContain(':');

    // The export envelope plus the write counter: the person's file, the disaster copy and the intake are one shape.
    const dumped = await readDump(key);
    expect(Object.keys(dumped).sort()).toEqual([
      'exportedAt',
      'record',
      'schemaVersion',
      'tenantId',
      'version',
    ]);
    expect(dumped['tenantId']).toBe(TENANT);
    expect(dumped['version']).toBe((await inStore(TENANT, (one) => one.read())).version);
    expect(dumped['record']).toEqual(JSON.parse(JSON.stringify(document)));
    expect(typeof dumped['exportedAt']).toBe('string');

    // Re-arming is what makes "daily" true with no scheduler.
    const due = await stubFor(TENANT).dumpDue();
    expect(due).not.toBeNull();
    expect(new Date(due ?? 0).getUTCHours()).toBe(DUMP_HOUR_UTC);
    expect(due ?? 0).toBeGreaterThan(Date.now());
  });

  it('C277 - #31 #67 the daily copy is a current-version career, and it restores unchanged', async () => {
    const document = buildFullDocument('Alex Rivera, staff engineer');
    await store(TENANT, document);

    await fireAlarm(TENANT);
    const key = (await bucketKeys())[0] ?? '';
    const dumped = await readDump(key);

    expect(dumped['schemaVersion']).toBe(STORED_DOCUMENT_VERSION);
    // A dump that dropped a section would still look well formed.
    const inside = dumped['record'] as Record<string, unknown[]>;
    for (const section of [
      'roles',
      'careerBreaks',
      'education',
      'projects',
      'skills',
      'certifications',
      'languages',
      'stories',
      'goals',
    ]) {
      expect(inside[section]?.length, section).toBeGreaterThan(0);
    }
    expect(dumped['record']).toEqual(JSON.parse(JSON.stringify(document)));

    // Emptied first, so what comes back came out of the bucket.
    await stubFor(TENANT).deleteEverything();
    expect((await inStore(TENANT, (one) => one.read())).version).toBe(0);
    const outcome = await stubFor(TENANT).putDocument(
      dumped['record'],
      'restored from the daily copy',
    );
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect((await inStore(TENANT, (one) => one.read())).document).toEqual(document);

    // Emptied first, so `was` is absent: "nothing was there" is not "every section was empty".
    // `projects` splits nested from standalone, so a CV flattened out of its roles would show.
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.counts).toEqual({
      roles: { count: 2 },
      careerBreaks: { count: 1 },
      education: { count: 1 },
      projects: { nested: 1, standalone: 1 },
      skills: { count: 2 },
      certifications: { count: 1 },
      languages: { count: 2 },
      stories: { count: 1 },
      goals: { count: 1 },
      comments: { count: 0 },
    });

    // A write onto an existing document reports what was there, so a restore that shrinks a career says so.
    const again = await stubFor(TENANT).putDocument(dumped['record'], 'restored again');
    expect(again.ok, JSON.stringify(again)).toBe(true);
    if (!again.ok) throw new Error(again.reason);
    expect(again.counts).toEqual({
      roles: { count: 2, was: 2 },
      careerBreaks: { count: 1, was: 1 },
      education: { count: 1, was: 1 },
      projects: { nested: 1, standalone: 1, was: { nested: 1, standalone: 1 } },
      skills: { count: 2, was: 2 },
      certifications: { count: 1, was: 1 },
      languages: { count: 2, was: 2 },
      stories: { count: 1, was: 1 },
      goals: { count: 1, was: 1 },
      comments: { count: 0, was: 0 },
    });
  });

  // A dump of an empty object would claim the person had no data.
  it('C243 - #29 a second dump the same day replaces the first, and an empty object writes none', async () => {
    const empty = uuid(77);
    await stubFor(empty).buildSchemaVersion();
    await fireAlarm(empty);
    expect(await bucketKeys()).toEqual([]);
    // Nothing to copy, no version and no audit row, so it does not re-arm.
    expect(await stubFor(empty).dumpDue()).toBeNull();

    await store(TENANT, buildTestDocument('Alex Rivera, engineer'));
    await fireAlarm(TENANT);
    const first = await bucketKeys();
    expect(first.length).toBe(1);
    const firstVersion = (await readDump(first[0] ?? ''))['version'];

    await store(TENANT, buildTestDocument('Alex Rivera Jr, engineer'));
    await fireAlarm(TENANT);

    const second = await bucketKeys();
    expect(second).toEqual(first);
    const dumped = await readDump(second[0] ?? '');
    expect(dumped['version']).not.toBe(firstVersion);
    expect(JSON.stringify(dumped['record'])).toContain('Alex Rivera Jr');
  });

  // stillHere is all that stops a deleted object waking daily forever; each `or` arm is tested alone.
  // The document arm needs the bucket unbound: a successful dump writes a `dumped` audit row, which keeps the alarm alive by itself.
  it('C817 - #67 the alarm re-arms for a person holding a document and no audit rows', async () => {
    const person = uuid(78);
    await store(person, buildTestDocument('Alex Rivera, engineer'));
    expect(await auditEvents(person)).toEqual([]);
    expect(await inStore(person, (one) => one.counts())).toEqual({ versions: 1 });

    await runInDurableObject(stubFor(person), async (instance: Tenant, state) => {
      const holder = instance as unknown as { env: { DUMPS: unknown } };
      const original = holder.env.DUMPS;
      holder.env.DUMPS = undefined;
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
      } finally {
        holder.env.DUMPS = original;
      }
    });

    expect(await bucketKeys()).toEqual([]);
    expect(await auditEvents(person)).toEqual([]);
    const unconfigured = await stubFor(person).dumpDue();
    expect(unconfigured, 'a person with a document stopped getting a daily copy').not.toBeNull();
    expect(new Date(unconfigured ?? 0).getUTCHours()).toBe(DUMP_HOUR_UTC);

    await fireAlarm(person);
    const due = await stubFor(person).dumpDue();
    expect(due).not.toBeNull();
    expect(new Date(due ?? 0).getUTCHours()).toBe(DUMP_HOUR_UTC);

    // The other arm: audit rows and no document.
    const logged = uuid(79);
    await stubFor(logged).recordAuth({ ev: 'auth', kind: 'code_exchanged', person: logged });
    expect((await auditEvents(logged)).length).toBeGreaterThan(0);
    await fireAlarm(logged);
    expect(await stubFor(logged).dumpDue()).not.toBeNull();
    expect(await bucketKeys()).toEqual([dumpKey(person, new Date())]);
  });

  it('C1490 - the daily alarm drops a log past its 30 days even where nothing else is written', async () => {
    const logged = uuid(90);
    await stubFor(logged).recordAuth({ ev: 'auth', kind: 'code_exchanged', person: logged });
    await runInDurableObject(stubFor(logged), (_instance: Tenant, state) => {
      state.storage.sql.exec('update audit set t = ?', new Date(Date.now() - 31 * 86_400_000).toISOString());
    });
    await fireAlarm(logged);
    expect(await auditEvents(logged)).toEqual([]);
  });

  it('C244 - #29 a deletion removes the dumps, disarms the alarm, and reports the count', async () => {
    const { tenantId } = await enrol('Alex Rivera');
    await store(tenantId, buildTestDocument('Alex Rivera, engineer'));
    await fireAlarm(tenantId);
    expect((await bucketKeys()).length).toBe(1);
    expect(await stubFor(tenantId).dumpDue()).not.toBeNull();

    // Somebody else's copy, to prove the scan is by prefix.
    const other = await enrol('Bo');
    await store(other.tenantId, buildTestDocument('Bo Nguyen, analyst'));
    await fireAlarm(other.tenantId);
    expect((await bucketKeys()).length).toBe(2);

    const response = await admin('/admin/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
    expect(response.status).toBe(200);
    const report = (await response.json()) as Record<string, unknown>;
    expect(report['dumps']).toEqual({ removed: 1 });
    // Local workerd has no point-in-time recovery and returns an all-zero stub, so only that one was taken is asserted.
    const object = report['object'] as { bookmark: string | null };
    expect(typeof object.bookmark === 'string' || object.bookmark === null).toBe(true);

    expect(await bucketKeys()).toEqual([dumpKey(other.tenantId, new Date())]);
    expect(await stubFor(tenantId).dumpDue()).toBeNull();
  });

  // `afterMs` proves the alarm itself, not just the function.
  it('C245 - #29 the operator can take a copy, schedule one, and list what is there', async () => {
    const person = await enrol('Alex Rivera');
    await store(person.tenantId, buildTestDocument('Alex Rivera, engineer'));

    const taken = await dumpVia(person.tenantId);
    expect(taken['outcome']).toBe('written');
    expect(taken['key']).toBe(dumpKey(person.tenantId, new Date()));
    expect(Number(taken['bytes'])).toBeGreaterThan(0);

    const listed = await admin(`/admin/dumps?tenant=${person.tenantId}`);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { bucket: string; dumps: { key: string }[] };
    expect(body.bucket).toBe('bound');
    expect(body.dumps.map((one) => one.key)).toEqual([taken['key']]);

    const scheduled = await dumpVia(person.tenantId, 5_000);
    const at = Date.parse(String(scheduled['scheduledAt']));
    expect(at).toBeGreaterThan(Date.now());
    expect(at).toBeLessThan(Date.now() + 60_000);
    expect(await stubFor(person.tenantId).dumpDue()).toBe(at);

    const bad = await admin('/admin/dump', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId: '../../etc/passwd' }),
    });
    expect(bad.status).toBe(400);
    expect(await admin('/admin/dumps?tenant=nope').then((one) => one.status)).toBe(400);
  });

  // Recorded as a class with a size: a key carries their id, and an R2 error message carries the key.
  it('C246 - #29 a dump is recorded in the person’s own log, and a failure is too', async () => {
    await store(TENANT, buildTestDocument('Alex Rivera, engineer'));
    await fireAlarm(TENANT);

    const events = await auditEvents(TENANT);
    const dumped = events.filter((event) => event.ev === 'audit' && event.kind === 'dumped');
    expect(dumped.length).toBe(1);
    expect(Number((dumped[0] as { n?: number }).n)).toBeGreaterThan(0);
    expect(JSON.stringify(dumped)).not.toContain('tenants/');

    // The alarm catches, so the platform does not retry a copy that is taken again tomorrow.
    await runInDurableObject(stubFor(TENANT), async (instance: Tenant) => {
      const broken = {
        put: (): Promise<never> => Promise.reject(new Error(`no such bucket for ${TENANT}`)),
      };
      // `env` is protected on DurableObject; reaching past it is the only way to make R2 fail inside the runtime.
      const holder = instance as unknown as { env: { DUMPS: unknown } };
      const original = holder.env.DUMPS;
      holder.env.DUMPS = broken;
      try {
        await instance.alarm();
      } finally {
        holder.env.DUMPS = original;
      }
    });

    const after = await auditEvents(TENANT);
    const failed = after.filter((event) => event.ev === 'audit' && event.kind === 'dump_failed');
    expect(failed.length).toBe(1);
    expect(JSON.stringify(failed)).not.toContain('no such bucket');
  });

  it('C247 - #29 the next dump is the next 03:00 UTC, strictly after now', () => {
    const before = Date.parse('2026-09-12T02:59:59.000Z');
    expect(new Date(nextDumpAt(before)).toISOString()).toBe('2026-09-12T03:00:00.000Z');

    // Exactly on the hour goes to tomorrow, so an alarm cannot re-arm for its own instant.
    const on = Date.parse('2026-09-12T03:00:00.000Z');
    expect(new Date(nextDumpAt(on)).toISOString()).toBe('2026-09-13T03:00:00.000Z');
    expect(new Date(nextDumpAt(Date.parse('2026-09-12T03:00:01.000Z'))).toISOString()).toBe(
      '2026-09-13T03:00:00.000Z',
    );
    expect(new Date(nextDumpAt(Date.parse('2026-09-30T12:00:00.000Z'))).toISOString()).toBe(
      '2026-10-01T03:00:00.000Z',
    );
  });

  // The deploy applies the rule, so this file is the rule, not a dashboard setting.
  it('C1099 - #181 every daily copy is deleted 7 days after it is written, by a rule the deploy applies', () => {
    const { rules } = JSON.parse(lifecycleText) as {
      rules: {
        enabled: boolean;
        conditions: { prefix: string };
        deleteObjectsTransition: { condition: { type: string; maxAge: number } };
      }[];
    };
    expect(rules.length).toBe(1);
    expect(rules[0]?.enabled).toBe(true);
    expect(rules[0]?.conditions.prefix).toBe('');
    expect(rules[0]?.deleteObjectsTransition.condition).toEqual({ type: 'Age', maxAge: 7 * 86_400 });

    const deploy = (JSON.parse(packageText) as { scripts: { deploy: string } }).scripts.deploy;
    expect(deploy).toContain('wrangler r2 bucket lifecycle set graphlog-next-dumps --file r2-lifecycle.json -J eu -y');
    expect(wranglerText).toContain(
      '{ "binding": "DUMPS", "bucket_name": "graphlog-next-dumps", "jurisdiction": "eu" }',
    );
  });
});
