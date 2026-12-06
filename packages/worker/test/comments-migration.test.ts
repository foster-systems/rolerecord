// An older store wakes into today's version: every kept version is upgraded,
// and the career is otherwise untouched.
import { abortAllDurableObjects } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildTestDocument, freshRuntime, inObject, inStore, meta, TENANT } from './harness.js';

beforeEach(freshRuntime);

const CONFLICT = {
  about: 'the title of the first role',
  kind: 'title',
  variants: [
    { value: 'Lead Engineer', source: 'CV' },
    { value: 'Senior Engineer', source: 'LinkedIn' },
  ],
  stored: 'Senior Engineer',
  status: 'unconfirmed',
};

describe('#247 a version 5 store', () => {
  it('C1172 - #247 migrates every kept version on its next wake, conflicts into comments', async () => {
    await inStore(TENANT, (store) => store.update(() => ({ document: buildTestDocument(), note: 'one' })));
    await inStore(TENANT, (store) => store.update(() => ({ document: buildTestDocument(), note: 'two' })));
    await inObject(TENANT, (sql) => {
      for (const row of sql
        .exec<{ version: number; body: string; [k: string]: SqlStorageValue }>(
          'select version, json(body) as body from document_version',
        )
        .toArray()) {
        const { comments: _gone, ...v5 } = JSON.parse(row.body) as Record<string, unknown>;
        sql.exec(
          'update document_version set body = jsonb(?) where version = ?',
          JSON.stringify({ ...v5, conflicts: [CONFLICT] }),
          row.version,
        );
      }
      sql.exec("update meta set value = '5' where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    const after = await inStore(TENANT, (store) => ({
      current: store.read().document,
      first: store.version(1)?.document,
      versions: store.versions().length,
    }));
    for (const document of [after.current, after.first]) {
      expect(document).not.toHaveProperty('conflicts');
      expect(document?.comments).toEqual([
        {
          about: 'the title of the first role',
          note: 'Sources differ on the title: CV: "Lead Engineer"; LinkedIn: "Senior Engineer". The record holds "Senior Engineer"; not confirmed yet.',
        },
      ]);
    }
    expect(after.versions).toBe(2);
    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe('7');
    expect(keys['migrated_from_schema_version']).toBe('5');
  });
});

describe('a version 6 store', () => {
  it('C1615 - migrates every kept version on its next wake, dropping header.openToOffers', async () => {
    await inStore(TENANT, (store) => store.update(() => ({ document: buildTestDocument(), note: 'one' })));
    await inStore(TENANT, (store) => store.update(() => ({ document: buildTestDocument('Lead'), note: 'two' })));
    await inObject(TENANT, (sql) => {
      for (const row of sql
        .exec<{ version: number; body: string; [k: string]: SqlStorageValue }>(
          'select version, json(body) as body from document_version',
        )
        .toArray()) {
        const v7 = JSON.parse(row.body) as { header: Record<string, unknown> };
        sql.exec(
          'update document_version set body = jsonb(?) where version = ?',
          JSON.stringify({ ...v7, header: { ...v7.header, openToOffers: true } }),
          row.version,
        );
      }
      sql.exec("update meta set value = '6' where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    const after = await inStore(TENANT, (store) => ({
      current: store.read().document,
      first: store.version(1)?.document,
    }));
    expect(after.current).toEqual(buildTestDocument('Lead'));
    expect(after.first).toEqual(buildTestDocument());
    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe('7');
    expect(keys['migrated_from_schema_version']).toBe('6');
  });
});
