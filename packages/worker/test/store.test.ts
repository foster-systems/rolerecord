// Runs inside `workerd`, so `transactionSync`, `jsonb`, the version counter and
// the mutex are the platform's own behaviour.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalBytes,
  canonicalJson,
  DOCUMENT_BYTE_LIMIT,
  EMPTY_DOCUMENT,
  STORED_DOCUMENT_VERSION,
  validateProfileDocument,
  type ProfileDocument,
} from '@graphlog/core';
import {
  buildFullDocument,
  buildTestDocument,
  freshRuntime,
  headlineOf,
  inObject,
  inStore,
  meta,
  OTHER_TENANT,
  storeIndexes,
  storeTables,
  TENANT,
  withHeadline,
} from './harness.js';
import { createDoStore, STORE_UNREADABLE, UPDATE_CONFLICT } from '../src/do-store.js';
import { createMemoryStore, KEPT_VERSIONS, type DocumentWrite } from '../src/store.js';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function write(document: ProfileDocument, note: string): DocumentWrite {
  return { document, note };
}

/** Fixtures are already canonical, so showing canonicalisation needs another key order. */
function reversedKeys(document: ProfileDocument): ProfileDocument {
  const entries = Object.entries(document).reverse();
  return Object.fromEntries(entries) as unknown as ProfileDocument;
}

function columnsOf(table: string): Promise<string[]> {
  return inObject(TENANT, (sql) =>
    sql
      .exec<{ name: string; [k: string]: SqlStorageValue }>(`PRAGMA table_info(${table})`)
      .toArray()
      .map((row) => row.name),
  );
}

// `table_info.pk` is 0 outside the key, else the 1-based position within it.
function primaryKeyOf(table: string): Promise<string[]> {
  return inObject(TENANT, (sql) =>
    sql
      .exec<{ name: string; pk: number; [k: string]: SqlStorageValue }>(
        `PRAGMA table_info(${table})`,
      )
      .toArray()
      .filter((row) => Number(row.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((row) => row.name),
  );
}

beforeEach(freshRuntime);

describe('the Durable Object store [story:R4]', () => {
  // Not null: every tool reads the document, and a null would branch all of them.
  it('C33 - #25 #67 read() on an object nobody has written to is the empty shell at version 0', async () => {
    const [stored, counts] = await inStore(TENANT, (store) => [store.read(), store.counts()]);
    expect(stored.document).toEqual(EMPTY_DOCUMENT);
    expect(stored.version).toBe(0);
    expect(stored.updatedAt).toBeNull();
    expect(counts).toEqual({ versions: 0 });
    expect(await storeTables(TENANT)).toEqual(['audit', 'document_version', 'meta']);
  });

  it('C1517 - an object that still holds job applications loses them, and keeps its record, on its next wake; that wake holds their rows', async () => {
    const document = buildTestDocument();
    await inStore(TENANT, (store) => store.update(() => write(document, 'first')));
    await inObject(TENANT, (sql) => {
      sql.exec('create table application (id integer primary key, company text not null)');
      sql.exec("insert into application (company) values ('Premco')");
    });
    expect(await storeTables(TENANT)).toEqual(['application', 'audit', 'document_version', 'meta']);

    const [stored, dropped] = await inObject(TENANT, (_sql, state) => {
      const store = createDoStore(state, TENANT);
      return [store.read(), store.droppedOnThisWake()] as const;
    });
    expect(await storeTables(TENANT)).toEqual(['audit', 'document_version', 'meta']);
    expect(stored.document).toEqual(document);
    expect(stored.version).toBe(1);
    expect(dropped).toEqual({ application: [{ id: 1, company: 'Premco' }] });
    expect(await inObject(TENANT, (_sql, state) => createDoStore(state, TENANT).droppedOnThisWake())).toEqual({});
  });

  it('C34 - #25 #67 a write then a read round trips, compared with toEqual', async () => {
    const document = buildFullDocument();
    const stored = await inStore(TENANT, async (store) => {
      await store.update(() => write(document, 'the whole CV'));
      return store.read();
    });
    expect(stored.document).toEqual(document);
    expect(stored.version).toBe(1);
    expect(typeof stored.updatedAt).toBe('string');
  });

  // Byte equality of the canonical JSON, not just deep equality: the size cap
  // and `bytes` in list_career_versions count those bytes.
  it('C807 - #67 a document round trips through jsonb(?) and json(body), byte for byte', async () => {
    // Not in schema order: in schema order canonicalJson equals JSON.stringify,
    // and the byte check below would pass without any canonicalisation.
    const document = reversedKeys(buildFullDocument('Grüße "quoted" \\ backslash → 日本語 😀'));
    expect(JSON.stringify(document)).not.toBe(canonicalJson(document));

    const [stored, typeOfBody, raw] = await inStore(TENANT, async (store, state) => {
      await store.update(() => write(document, 'every section'));
      return [
        store.read(),
        state.storage.sql
          .exec<{ t: string; [k: string]: SqlStorageValue }>(
            'select typeof(body) as t from document_version where version = 1',
          )
          .one().t,
        state.storage.sql
          .exec<{ body: string; [k: string]: SqlStorageValue }>(
            'select json(body) as body from document_version where version = 1',
          )
          .one().body,
      ] as const;
    });

    expect(typeOfBody).toBe('blob');
    expect(stored.document).toEqual(document);
    expect(canonicalJson(stored.document)).toBe(canonicalJson(document));
    // The row holds the canonical spelling, so a version's reported bytes are the row's.
    expect(raw).toBe(canonicalJson(document));
    expect(raw).not.toBe(JSON.stringify(document));
  });

  // No `entity` table: the migration guard (C665) checks for one.
  it('C808 - #67 an object on first wake carries the document schema and nothing of the event model', async () => {
    await inStore(TENANT, (store) =>
      store.update(() => write(buildTestDocument(), 'first')),
    );

    // `audit` is created with the store, so an empty log differs from no log.
    expect(await storeTables(TENANT)).toEqual(['audit', 'document_version', 'meta']);
    // `document_version` needs no index: every query is by its primary key.
    expect(await storeIndexes(TENANT)).toEqual(['audit_t']);

    expect(await columnsOf('meta')).toEqual(['key', 'value']);
    expect(await columnsOf('document_version')).toEqual([
      'version',
      'body',
      'note',
      'saved_at',
    ]);
    // No column marks the current row: it is the highest version, so it cannot
    // disagree with `meta.version`.
    expect(await primaryKeyOf('document_version')).toEqual(['version']);

    const keys = await meta(TENANT);
    expect(keys['schema_version']).toBe(String(STORED_DOCUMENT_VERSION));
    expect(STORED_DOCUMENT_VERSION).toBe(7);
    expect(keys['tenant_id']).toBe(TENANT);
    expect(keys['version']).toBe('1');
    expect(keys['next_event_id']).toBeUndefined();
    expect(keys['next_item_id']).toBeUndefined();
    expect(Object.keys(keys).sort()).toEqual(['schema_version', 'tenant_id', 'version']);
  });

  // Cloudflare caps a Durable Object SQLite row at 2 MB, and each version is one row.
  it('C809 - #67 the eighth write leaves exactly seven versions, and the lowest is the one gone', async () => {
    const [versions, current, rows] = await inStore(TENANT, async (store) => {
      for (let n = 1; n <= 8; n += 1) {
        await store.update(() =>
          write(withHeadline(buildTestDocument(), `headline ${String(n)}`), `note ${String(n)}`),
        );
      }
      return [store.versions(), store.read(), store.counts()] as const;
    });

    expect(rows).toEqual({ versions: KEPT_VERSIONS });
    expect(KEPT_VERSIONS).toBe(7);
    expect(versions.map((one) => one.version)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(versions.map((one) => one.note)).toEqual([
      'note 8',
      'note 7',
      'note 6',
      'note 5',
      'note 4',
      'note 3',
      'note 2',
    ]);
    expect(current.version).toBe(8);
    expect(headlineOf(current.document)).toBe('headline 8');
    expect(await inStore(TENANT, (store) => store.version(1))).toBeNull();
    expect((await meta(TENANT))['version']).toBe('8');
  });

  // The second headline is multibyte: `bytes` counts UTF-8, not UTF-16 units.
  it('C810 - #67 versions() lists what was kept, newest first, and version(n) hands one back whole', async () => {
    const first = buildTestDocument('the first headline');
    const second = buildFullDocument('the second headline, 日本語 😀');

    const [summaries, one, two, missing] = await inStore(TENANT, async (store) => {
      await store.update(() => write(first, 'the first write'));
      await store.update(() => write(second, 'the whole CV'));
      return [store.versions(), store.version(1), store.version(2), store.version(99)] as const;
    });

    expect(summaries.map((s) => s.version)).toEqual([2, 1]);
    expect(summaries.map((s) => s.note)).toEqual(['the whole CV', 'the first write']);
    for (const summary of summaries) expect(typeof summary.savedAt).toBe('string');
    expect(Object.keys(summaries[0] ?? {}).sort()).toEqual(['bytes', 'note', 'savedAt', 'version']);
    expect(summaries.map((s) => s.bytes)).toEqual([canonicalBytes(second), canonicalBytes(first)]);
    expect(canonicalBytes(second)).toBeGreaterThan(canonicalJson(second).length);

    expect(one?.document).toEqual(first);
    expect(two?.document).toEqual(second);
    expect(one?.note).toBe('the first write');
    expect(one?.bytes).toBe(canonicalBytes(first));
    expect(two?.bytes).toBe(canonicalBytes(second));
    // `null`, not a throw: the tool answers with the kept range.
    expect(missing).toBeNull();
  });

  it('C812 - #67 a version whose body no longer fits the schema is refused on the way out', async () => {
    await inStore(TENANT, (store) =>
      store.update(() => write(buildTestDocument(), 'first')),
    );
    // A missing required section: damage no column constraint can catch.
    await inObject(TENANT, (sql) => {
      sql.exec(
        'update document_version set body = jsonb(?) where version = 1',
        JSON.stringify({ header: { headline: 'still here', summary: '' } }),
      );
    });

    await expect(inStore(TENANT, (store) => store.read())).rejects.toThrowError(
      new RegExp(TENANT),
    );
    await expect(inStore(TENANT, (store) => store.read())).rejects.toThrowError(
      /Delete it and re-import\./,
    );
  });

  it('C38 - #25 #67 a write then another write: read() returns the second alone', async () => {
    const first = buildTestDocument('the first headline');
    const second = buildFullDocument('the second headline');

    const [stored, versions] = await inStore(TENANT, async (store) => {
      await store.update(() => write(first, 'first'));
      await store.update(() => write(second, 'second'));
      return [store.read(), store.versions().length] as const;
    });

    expect(stored.document).toEqual(second);
    expect(stored.version).toBe(2);
    expect(versions).toBe(2);
  });

  it('C815 - #67 both document fixtures are documents the schema accepts', () => {
    for (const document of [EMPTY_DOCUMENT, buildTestDocument(), buildFullDocument()]) {
      expect(validateProfileDocument(document), JSON.stringify(validateProfileDocument.errors)).toBe(
        true,
      );
    }
    const full = buildFullDocument();
    expect(full.roles.flatMap((role) => role.projects).length).toBe(1);
    expect(full.projects.length).toBe(1);
  });
});

describe('what the store refuses', () => {
  // `meta.tenant_id` is the only tenant check: it catches a restore or import
  // under the wrong id.
  it('C184 - #25 #67 a store built for one tenant over another tenant’s object refuses', async () => {
    await inStore(TENANT, (store) =>
      store.update(() => write(buildTestDocument(), 'first')),
    );

    await expect(
      inObject(TENANT, (_sql, state) => createDoStore(state, OTHER_TENANT)),
    ).rejects.toThrowError(/belongs to another tenant/);
  });

  // The store re-checks schema and cap: a body that bypassed `putDocument` would
  // otherwise be stored and then refused on every read (C812).
  it('C820 - #67 a save that bypassed putDocument is refused on the schema and on the cap', async () => {
    const notADocument = {
      header: { headline: 'no sections', summary: '' },
    } as unknown as ProfileDocument;
    await expect(
      inStore(TENANT, (store) => store.update(() => write(notADocument, 'straight in'))),
    ).rejects.toThrowError(new RegExp(STORE_UNREADABLE));

    // Schema-valid, but over the cap.
    const huge = withHeadline(buildTestDocument(), 'a'.repeat(DOCUMENT_BYTE_LIMIT + 1));
    await expect(
      inStore(TENANT, (store) => store.update(() => write(huge, 'far too much'))),
    ).rejects.toThrowError(new RegExp(String(DOCUMENT_BYTE_LIMIT)));

    expect(await inStore(TENANT, (store) => store.counts())).toEqual({ versions: 0 });
    expect(await inStore(TENANT, (store) => store.read().version)).toBe(0);
  });
});

describe('update', () => {
  // A Durable Object serializes storage operations, not handlers across an
  // `await`, so the store needs its own lock.
  it('C185 - #25 #12 #67 two overlapping updates on one tenant apply in order', async () => {
    await inStore(TENANT, (store) =>
      store.update(() =>
        write(buildTestDocument('the first headline'), 'first'),
      ),
    );

    const [order, headline, version] = await inStore(TENANT, async (store) => {
      const seen: string[] = [];
      const first = store.update(async (current) => {
        seen.push(`first read ${String(headlineOf(current.document))}`);
        await tick();
        seen.push('first write');
        return write(withHeadline(current.document, 'First'), 'first change');
      });
      const second = store.update(async (current) => {
        seen.push(`second read ${String(headlineOf(current.document))}`);
        await tick();
        seen.push('second write');
        return write(withHeadline(current.document, 'Second'), 'second change');
      });
      await Promise.all([first, second]);
      const stored = store.read();
      return [seen, headlineOf(stored.document), stored.version] as const;
    });

    expect(order).toEqual([
      'first read the first headline',
      'first write',
      'second read First',
      'second write',
    ]);
    expect(headline).toBe('Second');
    expect(version).toBe(3);
  });

  // The `meta` version backs the per-instance mutex: two stores over one storage
  // (`Tenant` rebuilds its store after a deletion) have separate chains.
  // `classify()` matches `UPDATE_CONFLICT` by substring to record `write_conflict`.
  it('C186 - #25 #12 #67 a save built on a version that has moved on is refused, in those words', async () => {
    const [outcomes, headline, version] = await inStore(TENANT, async (store, state) => {
      await store.update(() =>
        write(buildTestDocument('the first headline'), 'first'),
      );
      const other = createDoStore(state, TENANT);

      const settle = async (call: Promise<unknown>): Promise<string> =>
        call.then(
          () => 'saved',
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );

      const winner = store.update(async (current) => {
        await tick();
        return write(withHeadline(current.document, 'Winner'), 'the winner');
      });
      const loser = other.update(async (current) => {
        await tick();
        return write(withHeadline(current.document, 'Loser'), 'the loser');
      });
      const results = await Promise.all([settle(winner), settle(loser)]);
      const stored = store.read();
      return [results, headlineOf(stored.document), stored.version] as const;
    });

    expect(outcomes[0]).toBe('saved');
    expect(outcomes[1]).toMatch(new RegExp(UPDATE_CONFLICT));
    expect(UPDATE_CONFLICT).toBe('changed while this update was in flight');
    expect(headline).toBe('Winner');
    expect(version).toBe(2);
  });

  it('C187 - #25 #67 update on a store with nothing in it is handed the empty shell at version 0', async () => {
    const [handed, written, readBack] = await inStore(TENANT, async (store) => {
      let seen = { document: EMPTY_DOCUMENT as ProfileDocument, version: -1 };
      const after = await store.update((current) => {
        seen = { document: current.document, version: current.version };
        return write(buildTestDocument('the first headline'), 'the first write');
      });
      return [seen, after, store.read()] as const;
    });

    expect(handed.document).toEqual(EMPTY_DOCUMENT);
    expect(handed.version).toBe(0);
    expect(headlineOf(written.document)).toBe('the first headline');
    expect(written.version).toBe(1);
    expect(readBack).toEqual(written);
  });
});

// Tool tests run over `createMemoryStore`, so it must keep every promise the
// object makes.
describe('the in-memory store', () => {
  // Without the mutex, overlapping tool calls would lose an update silently.
  it('C813 - #67 the memory store answers the empty shell, the pruning and the mutex as the object does', async () => {
    const store = createMemoryStore();
    const empty = store.read();
    expect(empty.document).toEqual(EMPTY_DOCUMENT);
    expect(empty.version).toBe(0);
    expect(empty.updatedAt).toBeNull();
    expect(store.versions()).toEqual([]);
    expect(store.version(1)).toBeNull();

    await store.update(() => write(buildFullDocument(), 'the whole CV'));
    expect(store.read().version).toBe(1);
    expect(typeof store.read().updatedAt).toBe('string');

    await store.update(() => write(buildTestDocument(), 'yesterday’s copy'));
    expect(store.read().version).toBe(2);

    for (let n = 3; n <= 8; n += 1) {
      await store.update((current) =>
        write(withHeadline(current.document, `headline ${String(n)}`), `note ${String(n)}`),
      );
    }
    expect(store.versions().map((one) => one.version)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(store.version(1)).toBeNull();
    expect(store.version(2)?.note).toBe('yesterday’s copy');
    expect(store.read().version).toBe(8);

    const serialized = createMemoryStore();
    const seen: string[] = [];
    const first = serialized.update(async (current) => {
      seen.push(`first read ${String(headlineOf(current.document))}`);
      await tick();
      seen.push('first write');
      return write(withHeadline(buildTestDocument(), 'First'), 'first change');
    });
    const second = serialized.update(async (current) => {
      seen.push(`second read ${String(headlineOf(current.document))}`);
      await tick();
      seen.push('second write');
      return write(withHeadline(current.document, 'Second'), 'second change');
    });
    await Promise.all([first, second]);

    expect(seen).toEqual(['first read ', 'first write', 'second read First', 'second write']);
    expect(headlineOf(serialized.read().document)).toBe('Second');
    expect(serialized.read().version).toBe(2);
  });

  it('C814 - #67 a memory store seeded with a document starts at version 1', () => {
    const document = buildFullDocument();
    const store = createMemoryStore(document, {
      now: () => '2026-09-16T09:00:00.000Z',
      note: 'seeded by a test',
    });

    const stored = store.read();
    expect(stored.document).toEqual(document);
    expect(stored.version).toBe(1);
    expect(stored.updatedAt).toBe('2026-09-16T09:00:00.000Z');
    expect(store.versions()).toEqual([
      {
        version: 1,
        savedAt: '2026-09-16T09:00:00.000Z',
        note: 'seeded by a test',
        bytes: canonicalBytes(document),
      },
    ]);
    expect(store.version(1)?.document).toEqual(document);
  });

  // One frozen `EMPTY_DOCUMENT` is shared by every tenant in the isolate, so
  // mutating it would leak across people.
  it('C819 - #67 the empty shell both stores hand out cannot be changed by whoever read it', async () => {
    expect(Object.isFrozen(EMPTY_DOCUMENT)).toBe(true);
    expect(Object.isFrozen(EMPTY_DOCUMENT.roles)).toBe(true);
    expect(Object.isFrozen(EMPTY_DOCUMENT.header)).toBe(true);

    const memory = createMemoryStore();
    const fromMemory = memory.read().document;
    const fromObject = await inStore(OTHER_TENANT, (store) => store.read().document);
    for (const document of [fromMemory, fromObject]) {
      expect(document).toEqual(EMPTY_DOCUMENT);
      // The cast bypasses the type; the freeze guards untyped code.
      expect(() =>
        (document.roles as unknown as unknown[]).push({ title: 'Engineer' }),
      ).toThrowError(
        TypeError,
      );
    }

    expect(await inStore(TENANT, (store) => store.read().document)).toEqual(EMPTY_DOCUMENT);
    expect(EMPTY_DOCUMENT.roles).toEqual([]);
  });
});
