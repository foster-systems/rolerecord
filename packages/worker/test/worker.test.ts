// How a Tenant object learns whose it is, the schema migration on wake, and the
// routes the Worker serves.
import { abortAllDurableObjects, createExecutionContext, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_DOCUMENT, STORED_DOCUMENT_VERSION, type ProfileDocument } from '@graphlog/core';
import {
  buildTestDocument,
  failureOf,
  freshRuntime,
  inObject,
  inStore,
  meta,
  NOW,
  storeTables,
  stubFor,
  TENANT,
  workerFetch,
} from './harness.js';
import worker, { health } from '../src/index.js';
import wranglerText from '../wrangler.jsonc?raw';
import { UNNAMED_OBJECT, type Tenant } from '../src/tenant.js';
import { createTenantObjects, JURISDICTION } from '../src/tenants.js';

beforeEach(freshRuntime);

/** One document into one person's object, through the seam the tools use. */
function store(tenantId: string, document: ProfileDocument): Promise<unknown> {
  return inStore(tenantId, (one) => one.update(() => ({ document, note: 'the first write' })));
}

describe('the object knows whose it is', () => {
  // `ctx.id.name` is set for an id made with `idFromName`, so no call lets a
  // caller tell an object whose it is.
  it('C217 - #29 the object takes its tenant id from its own name, not from the caller', async () => {
    const [name, statusId, ownerRow] = await runInDurableObject(
      stubFor(TENANT),
      async (instance: Tenant, state) => [
        state.id.name ?? null,
        (await instance.status()).tenantId,
        state.storage.sql
          .exec<{ value: string; [k: string]: SqlStorageValue }>(
            "select value from meta where key = 'tenant_id'",
          )
          .one().value,
      ],
    );

    expect(name).toBe(TENANT);
    expect(statusId).toBe(TENANT);
    expect(ownerRow).toBe(TENANT);
    // An object reached by an id with no name has no tenant and refuses to start.
    const unnamed = env.TENANT.get(env.TENANT.newUniqueId()) as DurableObjectStub<Tenant>;
    expect(await failureOf(unnamed.version())).toContain(UNNAMED_OBJECT);
  });

  // The jurisdiction is part of the address: the same name outside `eu` is a
  // different object. Local `workerd` throws on `jurisdiction('eu')`, so locally
  // the case proves the fallback is reported in `/healthz`, never swallowed.
  it('C221 - #29 the EU namespace is asked for, and a fallback is reported rather than swallowed', async () => {
    const objects = createTenantObjects(env);

    expect(JURISDICTION).toBe('eu');
    if (objects.fallbackReason === null) {
      expect(objects.jurisdiction).toBe('eu');
    } else {
      expect(objects.jurisdiction).toBe('unrestricted');
      expect(objects.fallbackReason).toMatch(/[Jj]urisdiction/);
      expect((await health(env)).jurisdictionFallback).toBe(objects.fallbackReason);
    }
  });
});

describe('the schema migration on wake', () => {
  // Migration is per object, lazily on first wake. `getBookmarkForTime()` can be
  // minutes early, so the bookmark is `getCurrentBookmark()` taken before the
  // store exists. Local `workerd` returns an all-zero bookmark, so only that one
  // was taken and kept is asserted.
  it('C218 - #29 a migration takes getCurrentBookmark() before it runs and records it', async () => {
    await store(TENANT, buildTestDocument());
    expect((await meta(TENANT))['migrated_from_bookmark']).toBeUndefined();

    // Version 0 is the absence of the key. The `entity` table is needed too: an
    // object holding a document and no older model's table refuses to open (C665).
    await inObject(TENANT, (sql) => {
      sql.exec('create table entity (kind text not null, key text not null)');
      sql.exec("delete from meta where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    expect((await stubFor(TENANT).readDocument()).version).toBe(0);

    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe(String(STORED_DOCUMENT_VERSION));
    expect(keys['migrated_from_schema_version']).toBe('0');
    expect(typeof keys['migrated_from_bookmark']).toBe('string');
    expect(keys['migrated_from_bookmark']).not.toBe('');
    expect(await inStore(TENANT, (one) => one.migratedFromBookmark())).toBe(
      keys['migrated_from_bookmark'],
    );
  });

  // There is no honest mapping from the event model to a profile document, so
  // the event tables are dropped and the object wakes as a never-written store.
  it('C816 - #67 an object at schema 4 wakes at the current schema as a never-written store, with one audit line', async () => {
    await store(TENANT, buildTestDocument());

    await inObject(TENANT, (sql) => {
      // The event model's tables, one row each.
      sql.exec(`create table entity (
         kind text not null, key text not null, body text not null,
         created_at text not null, updated_at text not null,
         primary key (kind, key))`);
      sql.exec(`create table event (
         id integer primary key, date text not null, description text not null,
         created_at text not null, updated_at text not null)`);
      sql.exec(`create table event_link (
         event_id integer not null references event(id) on delete cascade,
         kind text not null, key text not null,
         foreign key (kind, key) references entity(kind, key),
         primary key (event_id, kind, key))`);
      sql.exec('create index event_link_entity on event_link(kind, key)');
      sql.exec(
        'insert into entity (kind, key, body, created_at, updated_at) values (?, ?, ?, ?, ?)',
        'profile',
        'default-job-profile',
        '{"name":"Alex Rivera","description":""}',
        NOW,
        NOW,
      );
      sql.exec(
        'insert into event (id, date, description, created_at, updated_at) values (?, ?, ?, ?, ?)',
        1,
        '2020-01',
        'Started as Engineer at Acme Corp.',
        NOW,
        NOW,
      );
      sql.exec(
        'insert into event_link (event_id, kind, key) values (?, ?, ?)',
        1,
        'profile',
        'default-job-profile',
      );
      // A schema-4 object had no document versions.
      sql.exec('delete from document_version');
      sql.exec("update meta set value = '4' where key = 'schema_version'");
      sql.exec("update meta set value = '3' where key = 'version'");
      sql.exec("insert into meta (key, value) values ('next_event_id', '2')");
      sql.exec("delete from meta where key = 'migrated_from_bookmark'");
      sql.exec("delete from meta where key = 'migrated_from_schema_version'");
    });
    expect((await meta(TENANT))['schema_version']).toBe('4');
    expect(await storeTables(TENANT)).toContain('entity');

    await abortAllDurableObjects();

    const read = await stubFor(TENANT).readDocument();

    expect(read.version).toBe(0);
    expect(read.updatedAt).toBeNull();
    expect(read.document).toEqual(EMPTY_DOCUMENT);

    expect(await storeTables(TENANT)).toEqual(['audit', 'document_version', 'meta']);
    expect(await inStore(TENANT, (one) => one.counts())).toEqual({ versions: 0 });

    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe(String(STORED_DOCUMENT_VERSION));
    expect(STORED_DOCUMENT_VERSION).toBe(7);
    expect(keys['migrated_from_schema_version']).toBe('4');
    expect(keys['version']).toBe('0');
    // The event model's counter is not carried forward: its ids named things that
    // no longer exist.
    expect(keys['next_event_id']).toBeUndefined();
    expect(keys['next_item_id']).toBeUndefined();
    // Local `workerd` returns an all-zero placeholder bookmark; only that one was
    // taken and kept is asserted.
    expect(typeof keys['migrated_from_bookmark']).toBe('string');
    expect(keys['migrated_from_bookmark']).not.toBe('');

    const status = await stubFor(TENANT).status();
    expect(status.schemaVersion).toBe(STORED_DOCUMENT_VERSION);
    expect(status.rows).toEqual({ versions: 0 });
    expect(status.migratedFromBookmark).toBe(keys['migrated_from_bookmark']);

    const migrations = (await stubFor(TENANT).auditEvents()).filter(
      (row) => row.ev === 'audit' && row.kind === 'migrated',
    );
    expect(migrations).toHaveLength(1);
    expect(migrations[0]).toMatchObject({ ev: 'audit', kind: 'migrated', n: 4 });

    // A second wake does not migrate again.
    await abortAllDurableObjects();
    await stubFor(TENANT).readDocument();
    expect(await meta(TENANT)).toEqual(keys);
    expect(
      (await stubFor(TENANT).auditEvents()).filter(
        (row) => row.ev === 'audit' && row.kind === 'migrated',
      ),
    ).toHaveLength(1);

    const written = await store(TENANT, buildTestDocument());
    expect((written as { version: number }).version).toBe(1);
  });

  // A build older than the object refuses to open it rather than guess its
  // shape; `wrangler rollback` makes that a one-command mistake.
  it('C219 - #29 an object written by a newer build refuses to open', async () => {
    await store(TENANT, buildTestDocument());
    await inObject(TENANT, (sql) => {
      sql.exec("update meta set value = '99' where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    expect(await failureOf(stubFor(TENANT).readDocument())).toMatch(
      new RegExp(
        `written at schema version 99, and this build reads version ${String(STORED_DOCUMENT_VERSION)}`,
      ),
    );
  });

  // The repair for C219's object is deletion, so `countRows` in `tenant.ts` is raw
  // SQL that catches: counting through the store would make the object undeletable.
  it('C822 - #67 an object written by a newer build is still deletable, with its count', async () => {
    await store(TENANT, buildTestDocument());
    await inObject(TENANT, (sql) => {
      sql.exec("update meta set value = '99' where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    const removed = await stubFor(TENANT).deleteEverything();
    expect(removed.removed).toEqual({ versions: 1 });
    expect(await storeTables(TENANT)).toEqual([]);
  });

  // `status()` reads the version off `meta`, not a validated read, so an
  // operator (and `restore.ts`) can still ask a damaged object what it is.
  it('C821 - #67 status() answers for an object whose stored document no longer fits the schema', async () => {
    await store(TENANT, buildTestDocument());
    // A required section taken off the stored body, the damage of C812.
    await inObject(TENANT, (sql) => {
      sql.exec(
        'update document_version set body = jsonb(?) where version = 1',
        JSON.stringify({ header: { headline: 'still here', summary: '' } }),
      );
    });

    expect(await failureOf(stubFor(TENANT).readDocument())).toMatch(/Delete it and re-import\./);

    const status = await stubFor(TENANT).status();
    expect(status.version).toBe(1);
    expect(status.schemaVersion).toBe(STORED_DOCUMENT_VERSION);
    expect(status.rows).toEqual({ versions: 1 });
    expect(await stubFor(TENANT).version()).toBe(1);
  });

  // A missing `meta.schema_version` reads as 0, and the upgrade empties
  // everything below 5. A store holding a document and no older model's table
  // is a schema-6 store that cannot say so: it refuses rather than emptying.
  it('C665 - #59 #67 an object holding a document with no schema version refuses rather than emptying', async () => {
    const document = buildTestDocument();
    await store(TENANT, document);
    const before = await meta(TENANT);

    await inObject(TENANT, (sql) => {
      sql.exec("delete from meta where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    expect(await failureOf(stubFor(TENANT).readDocument())).toMatch(
      /meta\.schema_version is missing or wrong/,
    );
    const after = await meta(TENANT);
    expect(after['migrated_from_bookmark']).toBeUndefined();
    expect(after['migrated_from_schema_version']).toBeUndefined();
    expect(after['version']).toBe(before['version']);

    await inObject(TENANT, (sql) => {
      sql.exec("insert into meta (key, value) values ('schema_version', ?)", '6');
    });
    await abortAllDurableObjects();
    expect((await stubFor(TENANT).readDocument()).document).toEqual(document);
  });

  // An absent version row reads as 0, but with no legacy table and no document
  // the object is fresh: stamp the version, drop nothing, log no `migrated` line.
  // C218 keeps its `entity` table so it still migrates; this case notices if it goes.
  it('C700 - #59 #67 an object with no schema version and no legacy table is fresh, not migrated', async () => {
    // A build that never wrote a version row, or a row lost.
    expect((await stubFor(TENANT).readDocument()).version).toBe(0);
    await inObject(TENANT, (sql) => {
      sql.exec("delete from meta where key = 'schema_version'");
    });
    expect(await storeTables(TENANT)).not.toContain('entity');
    await abortAllDurableObjects();

    expect((await stubFor(TENANT).readDocument()).version).toBe(0);
    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe(String(STORED_DOCUMENT_VERSION));
    expect(keys['migrated_from_schema_version']).toBeUndefined();
    expect(keys['migrated_from_bookmark']).toBeUndefined();

    expect(await storeTables(TENANT)).toEqual(['audit', 'document_version', 'meta']);

    // A `migrated` line reads as "came off the older model", false on a first connection.
    expect(
      (await stubFor(TENANT).auditEvents()).filter(
        (row) => row.ev === 'audit' && row.kind === 'migrated',
      ),
    ).toHaveLength(0);

    const document = buildTestDocument();
    await store(TENANT, document);
    await abortAllDurableObjects();
    expect((await stubFor(TENANT).readDocument()).document).toEqual(document);
  });
});

describe('the Worker in front [story:P1]', () => {
  // `/healthz` reads no body, query string or header: the observability posture
  // in `wrangler.jsonc` keeps those out of the platform's records. The route
  // list is the assertion: these answer, nothing else does.
  it('C220 - #29 /healthz answers, and the Worker serves exactly the routes it claims', async () => {
    const response = await workerFetch(new Request('https://graphlog.test/healthz'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['ok']).toBe(true);
    expect(body['service']).toBe('rolerecord');
    expect(body['schemaVersion']).toBe(STORED_DOCUMENT_VERSION);
    expect(body['jurisdiction']).toBe(createTenantObjects(env).jurisdiction);
    // `surface` is always present: 16 lower-case hex, or `null` if it cannot be computed.
    expect(Object.keys(body).sort()).toEqual([
      'jurisdiction',
      'jurisdictionFallback',
      'ok',
      'schemaVersion',
      'service',
      'surface',
    ]);
    expect(body['surface']).toMatch(/^[0-9a-f]{16}$/);

    // None is a 404; the refusals are C223's and C230's.
    const served: [string, string, number[]][] = [
      ['GET', '/.well-known/oauth-authorization-server', [200]],
      ['GET', '/.well-known/oauth-protected-resource/mcp', [200]],
      ['GET', '/authorize', [302, 400]],
      ['POST', '/consent', [400]],
      ['POST', '/token', [400, 401]],
      ['POST', '/register', [201, 400]],
      ['POST', '/mcp', [401]],
      ['GET', '/admin/list', [401]],
    ];
    for (const [method, path, statuses] of served) {
      const answered = await workerFetch(
        new Request(`https://graphlog.test${path}`, { method }),
      );
      expect(statuses, `${method} ${path} answered ${String(answered.status)}`).toContain(
        answered.status,
      );
    }

    // The OAuth library matches an api route by path segment, so `/mcp/x`
    // without a token is a 401 and `/mcp2` a 404.
    for (const path of ['/', '/authorise', '/admin', '/adminx/list', '/mcp2']) {
      const other = await workerFetch(new Request(`https://graphlog.test${path}`));
      expect(other.status, path).toBe(404);
    }
    const below = await workerFetch(
      new Request('https://graphlog.test/mcp/x', { method: 'POST' }),
    );
    expect(below.status).toBe(401);
  });
});

describe('one address', () => {
  it('C1511 - plain http is sent to https, so the OAuth resource is always https', async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request('http://graphlog.test/healthz?x=1', { method: 'POST' }), env, ctx);
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://graphlog.test/healthz?x=1');
  });

  it('C1282 - #580 wrangler.jsonc turns off the workers.dev address and its preview URLs', () => {
    const config = JSON.parse(wranglerText.replaceAll(/^\s*\/\/.*$/gm, '')) as Record<string, unknown>;
    expect(config['workers_dev']).toBe(false);
    expect(config['preview_urls']).toBe(false);
    expect(config['routes']).toEqual([
      { pattern: 'app.rolerecord.com', custom_domain: true },
      { pattern: 'career.graphlog.ai', custom_domain: true },
    ]);
  });

  it('C1283 - #580 a /mcp request to a workers.dev host writes no log line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await workerFetch(new Request('https://graphlog-next.someone.workers.dev/mcp', { method: 'POST' }));
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
