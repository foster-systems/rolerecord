// The tenant id guard. A Durable Object name traverses nowhere, so isolation is
// the platform's addressing; the guard stays narrow so nothing can mint an
// object under a name that is not a minted tenant id.
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { ProfileDocument } from '@graphlog/core';
import {
  buildTestDocument,
  freshRuntime,
  headlineOf,
  inObject,
  inStore,
  objectCount,
  objectExists,
} from './harness.js';
import { createDoStore } from '../src/do-store.js';
import { createTenantObjects, isTenantId } from '../src/tenants.js';

const ID_A = '00000001-0000-4000-8000-000000000000';
const ID_B = '00000002-0000-4000-8000-000000000000';

// ID_A has no hex letters, so upper-casing it changes nothing; the lower-case
// rule needs an id that has some.
const LOWER_HEX_ID = 'abcdef01-1234-4def-89ab-cdef01234567';
const UPPER_HEX_ID = LOWER_HEX_ID.toUpperCase();

const THIRTY_SIX_NON_UUID = '0123456789abcdef0123456789abcdef0123';

const REJECTED = ['..', '../x', 'a/b', '', `${ID_A}/`, UPPER_HEX_ID, THIRTY_SIX_NON_UUID];

// None of these may ever become an object.
const TRAVERSAL = [
  '..',
  '.',
  '/',
  '',
  '../..',
  `../people/${ID_B}`,
  `..%2Fpeople%2F${ID_B}`,
  `/etc/${ID_B}`,
  `${ID_A}/../${ID_B}`,
  `${ID_A}\0`,
  `${ID_A}x`,
  `${ID_A} `,
  ` ${ID_A}`,
  `${ID_A}/graph.db`,
  UPPER_HEX_ID,
] as const;

const rejection = (value: string): string => `rolerecord: rejected tenant id ${JSON.stringify(value)}`;

function store(tenantId: string, document: ProfileDocument): Promise<unknown> {
  return inStore(tenantId, (one) => one.update(() => ({ document, note: 'the first write' })));
}

async function documentIn(tenantId: string): Promise<ProfileDocument | null> {
  const read = await inStore(tenantId, (one) => one.read());
  return read.version === 0 ? null : read.document;
}

beforeEach(freshRuntime);

describe('isTenantId', () => {
  it('C73 - accepts a fixed v4-shaped id and a real randomUUID()', () => {
    expect(isTenantId(ID_A)).toBe(true);
    expect(isTenantId(crypto.randomUUID())).toBe(true);
    expect(isTenantId(LOWER_HEX_ID)).toBe(true);
  });

  it('C74 - rejects traversal, empty, trailing-slash, upper-case and same-length non-UUID values', () => {
    for (const value of REJECTED) {
      expect(isTenantId(value)).toBe(false);
    }
  });
});

describe('forTenant [story:P1]', () => {
  // The object reads its own name from `ctx.id.name`, not from the caller.
  it('C75 - #29 the tenant id alone decides which object answers, and the object agrees', async () => {
    const objects = createTenantObjects(env);
    const document = buildTestDocument('Alex Rivera, engineer');

    await store(ID_A, document);

    expect(objects.forTenant(ID_A).id.toString()).toBe(
      objects.forTenant(ID_A).id.toString(),
    );
    expect(objects.forTenant(ID_A).id.toString()).not.toBe(objects.forTenant(ID_B).id.toString());

    const [name, ownerRow] = await inObject(ID_A, (sql, state) => [
      state.id.name ?? null,
      sql
        .exec<{ value: string; [k: string]: SqlStorageValue }>(
          "select value from meta where key = 'tenant_id'",
        )
        .one().value,
    ]);
    expect(name).toBe(ID_A);
    expect(ownerRow).toBe(ID_A);
    expect((await objects.forTenant(ID_A).readDocument()).document).toEqual(document);
  });

  it('C76 - one person sees their own document and nothing of the other', async () => {
    const objects = createTenantObjects(env);
    const documentA = buildTestDocument('Alex Rivera, engineer');

    await store(ID_A, documentA);

    expect(await documentIn(ID_B)).toBeNull();
    expect((await objects.forTenant(ID_B).readDocument()).version).toBe(0);
    expect((await objects.forTenant(ID_A).readDocument()).document).toEqual(documentA);
  });

  it('C77 - throws on every rejected id and creates nothing', async () => {
    const objects = createTenantObjects(env);
    const before = await objectCount();

    for (const value of REJECTED) {
      expect(() => objects.forTenant(value)).toThrow(rejection(value));
    }

    expect(await objectCount()).toBe(before);
  });

  // The refusal happens before the namespace is consulted: `forTenant` throws
  // synchronously and no object appears, not even an empty one.
  it('C199 - #25 T2.1 refuses every traversal shape before addressing any object', async () => {
    const objects = createTenantObjects(env);
    const documentB = buildTestDocument('Blair Quinn, radiographer', {
      title: 'Radiographer',
      organization: 'Meridian Health Trust',
    });
    await store(ID_B, documentB);

    const before = await objectCount();
    for (const value of TRAVERSAL) {
      expect(() => objects.forTenant(value)).toThrow(rejection(value));
      expect(() => objects.removeTenant(value)).toThrow(rejection(value));
    }
    expect(await objectCount()).toBe(before);

    expect((await objects.forTenant(ID_B).readDocument()).document).toEqual(documentB);
  });

  // A store built for A over B's storage is refused: the tenant id is written
  // inside the store as well as into the address.
  it('C200 - #25 T2.1 a store for one person never returns the other, whose object is beside it', async () => {
    const objects = createTenantObjects(env);
    const documentA = buildTestDocument('Alex Rivera, engineer');
    // No shared word, so a leak shows up whichever way it is looked for.
    const documentB = buildTestDocument('Blair Quinn, radiographer', {
      title: 'Radiographer',
      organization: 'Meridian Health Trust',
    });
    await store(ID_A, documentA);
    await store(ID_B, documentB);

    const readA = await objects.forTenant(ID_A).readDocument();
    expect(readA.document).toEqual(documentA);
    expect(headlineOf(readA.document)).toBe('Alex Rivera, engineer');

    // All of A's storage is searched, so a leak into `meta` or a kept version is caught too.
    const serialized = JSON.stringify(readA.document);
    for (const word of ['Blair Quinn', 'Radiographer', 'Meridian Health Trust']) {
      expect(serialized, `A's career names ${word}`).not.toContain(word);
    }
    expect((await objects.forTenant(ID_B).readDocument()).document).toEqual(documentB);

    await expect(
      inObject(ID_B, (_sql, state) => createDoStore(state, ID_A)),
    ).rejects.toThrowError(/belongs to another tenant/);
    expect((await objects.forTenant(ID_B).readDocument()).document).toEqual(documentB);
  });
});

describe('removeTenant', () => {
  it('C78 - removes one person and leaves the other intact', async () => {
    const objects = createTenantObjects(env);
    const documentA = buildTestDocument('Alex Rivera, engineer');
    const documentB = buildTestDocument('Blair Quinn, radiographer');
    await store(ID_A, documentA);
    await store(ID_B, documentB);

    const report = await objects.removeTenant(ID_A);

    expect(report.tenantId).toBe(ID_A);
    expect(report.removed.versions).toBeGreaterThan(0);
    expect(await documentIn(ID_A)).toBeNull();
    expect((await objects.forTenant(ID_B).readDocument()).document).toEqual(documentB);
  });

  // `deleteAll()` drops the tables as well as the rows; a live instance must
  // not fail on the next query or write a fresh schema over the deletion.
  it('C188 - #25 removes a tenant whose store has already been read and written', async () => {
    const objects = createTenantObjects(env);
    const stub = objects.forTenant(ID_A);
    await store(ID_A, buildTestDocument('Alex Rivera, engineer'));
    expect((await stub.readDocument()).version).toBe(1);

    await objects.removeTenant(ID_A);

    expect((await stub.readDocument()).version).toBe(0);
    expect(await stub.version()).toBe(0);
    expect((await stub.readDocument()).version).toBe(0);
  });

  it('C79 - throws on every rejected id and deletes nothing', async () => {
    const objects = createTenantObjects(env);
    const documentA = buildTestDocument('Alex Rivera, engineer');
    const documentB = buildTestDocument('Blair Quinn, radiographer');
    await store(ID_A, documentA);
    await store(ID_B, documentB);

    for (const value of REJECTED) {
      expect(() => objects.removeTenant(value)).toThrow(rejection(value));
    }

    expect((await objects.forTenant(ID_A).readDocument()).document).toEqual(documentA);
    expect((await objects.forTenant(ID_B).readDocument()).document).toEqual(documentB);
  });

  // Local `workerd` has no point-in-time recovery and returns an all-zero
  // bookmark, so only that one was taken is asserted.
  it('C222 - #29 deletion takes a bookmark first and leaves nothing in the object', async () => {
    const objects = createTenantObjects(env);
    // Two versions, so `removed` is a real count, not a 1 by coincidence.
    await store(ID_A, buildTestDocument('Alex Rivera, engineer'));
    await store(ID_A, buildTestDocument('Alex Rivera, staff engineer'));
    const before = await inObject(ID_A, (sql) =>
      sql
        .exec<{ name: string; [k: string]: SqlStorageValue }>(
          `select name from sqlite_master where type = 'table'
             and name not like 'sqlite\\_%' escape '\\'
             and name not like '\\_cf\\_%' escape '\\'`,
        )
        .toArray()
        .map((row) => row.name)
        .sort(),
    );
    expect(before).toEqual(['audit', 'document_version', 'meta']);

    const report = await objects.removeTenant(ID_A);

    expect(typeof report.bookmark).toBe('string');
    expect(report.bookmark).not.toBe('');
    expect(report.removed).toEqual({ versions: 2 });

    // Raw storage, never the store: opening the store would rebuild the schema.
    const after = await inObject(ID_A, (sql) =>
      sql
        .exec<{ name: string; [k: string]: SqlStorageValue }>(
          `select name from sqlite_master where type = 'table'
             and name not like 'sqlite\\_%' escape '\\'
             and name not like '\\_cf\\_%' escape '\\'`,
        )
        .toArray()
        .map((row) => row.name),
    );
    expect(after).toEqual([]);
    expect(await objectExists(ID_A)).toBe(true);
  });
});
