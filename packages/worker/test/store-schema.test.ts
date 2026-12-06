// The only rollback this design has: a store whose contents no longer validate
// is reported by name, with the instruction to delete it and re-import. A whole
// section is removed from the stored JSON, which no column constraint polices:
// the damage a partial write or a hand-repair does.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildTestDocument,
  freshRuntime,
  inObject,
  inStore,
  TENANT,
} from './harness.js';

beforeEach(freshRuntime);

describe('a store whose rows no longer validate', () => {
  it('C56 - #25 #67 names the tenant and says to delete it and re-import', async () => {
    await inStore(TENANT, (store) =>
      store.update(() => ({ document: buildTestDocument(), note: 'the first write' })),
    );

    const removed = await inObject(TENANT, (sql) => {
      const row = sql
        .exec<{ body: string; [k: string]: SqlStorageValue }>(
          'select json(body) as body from document_version where version = 1',
        )
        .one();
      const document = JSON.parse(row.body) as Record<string, unknown>;
      const had = document['skills'] !== undefined;
      delete document['skills'];
      sql.exec(
        'update document_version set body = jsonb(?) where version = 1',
        JSON.stringify(document),
      );
      return had;
    });
    expect(removed).toBe(true);

    const message = await inStore(TENANT, (store) => {
      try {
        store.read();
        return 'read succeeded';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });

    expect(message).toContain(TENANT);
    expect(message).toContain('does not match the expected career record');
    expect(message).toContain('Delete it and re-import.');
  });
});
