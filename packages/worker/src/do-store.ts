// One person's career in one Durable Object's SQLite. The object is the tenant:
// no query here can reach another person's data.
//
// Platform constraints:
//   - `sql.exec()` returns a cursor, not a promise, so reads stay synchronous.
//   - `ctx.storage.transactionSync(fn)` rolls back on a throw.
//   - Named parameters (`@id`) are refused; only positional `?` bindings work.
//
// The body is stored as `jsonb(?)` and read back with `json(body)`; selecting
// `body` raw returns SQLite's binary encoding. What goes in is always
// `canonicalJson`, so the size cap and `list_career_versions`' `bytes` measure
// the same bytes.
import {
  canonicalJson,
  DOCUMENT_BYTE_LIMIT,
  EMPTY_DOCUMENT,
  isReadableVersion,
  STORED_DOCUMENT_VERSION,
  upgradeDocument,
  validateProfileDocument,
  type ProfileDocument,
} from '@graphlog/core';
import {
  KEPT_VERSIONS,
  type DocumentStore,
  type DocumentWrite,
  type KeptVersion,
  type StoredDocument,
  type VersionSummary,
} from './store.js';

/** Matched by tests, not by users. */
export const UPDATE_CONFLICT = 'changed while this update was in flight';

/** `server.ts`'s `classify()` matches this constant to record `store_unreadable`. */
export const STORE_UNREADABLE = 'does not match the expected career record';

// ---------------------------------------------------------------------------
// the schema
// ---------------------------------------------------------------------------
//
// The current document is the row with the highest `version`; no column marks
// a row current, so nothing can disagree with `meta.version`. No index: every
// query is by the primary key or ordered by it. `if not exists` because the
// constructor runs on every wake.
const TABLES = [
  `create table if not exists meta (
     key text primary key,
     value text not null
   )`,
  `create table if not exists document_version (
     version integer primary key,
     body blob,
     note text,
     saved_at text
   )`,
];

/** Older data models' tables; their presence means the object needs migrating. */
const LEGACY_TABLES = ['event_link', 'event', 'entity', 'edge', 'node', 'edge_rule'] as const;

/** Tables an earlier build kept and this one does not: a wake drops them. */
const DROPPED_TABLES = ['application'] as const;

export type DroppedRows = Record<string, Record<string, SqlStorageValue>[]>;

interface VersionRow {
  [column: string]: SqlStorageValue;
  readonly version: number;
  readonly body: string;
  readonly note: string;
  readonly saved_at: string;
}

interface SummaryRow {
  [column: string]: SqlStorageValue;
  readonly version: number;
  readonly note: string;
  readonly saved_at: string;
  readonly bytes: number;
}

// ---------------------------------------------------------------------------
// the contract
// ---------------------------------------------------------------------------

export interface DoDocumentStore extends DocumentStore {
  counts(): { versions: number };
  /**
   * `meta.version` without reading the document. `read()` validates, so
   * `status()` and `version()` on the object use this to answer for a store
   * this build cannot open.
   */
  currentVersion(): number;
  schemaVersion(): number;
  /** The schema version this wake migrated from, or `null`; drives one audit line. */
  migratedOnThisWake(): number | null;
  /** The rows of each table this wake dropped; what a copy from history reads. */
  droppedOnThisWake(): DroppedRows;
  /**
   * The bookmark taken just before the last migration. `getCurrentBookmark()`
   * is exact where `getBookmarkForTime()` is only checkpoint-accurate.
   */
  migratedFromBookmark(): string | null;
}

export interface DoStoreOptions {
  /**
   * Taken by `Tenant` before construction because `getCurrentBookmark()` is
   * async and the store is not. Recorded only if a migration runs.
   */
  readonly bookmarkBeforeMigration?: string;
  readonly now?: () => string;
}

// ---------------------------------------------------------------------------
// reading meta before the store exists
// ---------------------------------------------------------------------------

/**
 * Runs before the DDL, so it checks `sqlite_master` first: selecting from a
 * missing `meta` is an error, not an empty answer.
 */
export function schemaMigrationPending(ctx: DurableObjectState): boolean {
  const sql = ctx.storage.sql;
  const created = sql
    .exec("select 1 as present from sqlite_master where type = 'table' and name = 'meta'")
    .toArray();
  if (created.length === 0) return false;
  const rows = sql
    .exec<{ value: string; [k: string]: SqlStorageValue }>(
      "select value from meta where key = 'schema_version'",
    )
    .toArray();
  return Number(rows[0]?.value ?? '0') !== STORED_DOCUMENT_VERSION;
}

// ---------------------------------------------------------------------------
// the store
// ---------------------------------------------------------------------------

/**
 * Construction creates the schema, checks ownership and migrates, all
 * synchronously; `Tenant` calls it inside `blockConcurrencyWhile` so no request
 * sees a half-migrated object.
 */
export function createDoStore(
  ctx: DurableObjectState,
  tenantId: string,
  options: DoStoreOptions = {},
): DoDocumentStore {
  const sql = ctx.storage.sql;
  const now = options.now ?? ((): string => new Date().toISOString());

  function readMeta(key: string): string | undefined {
    return sql
      .exec<{ value: string; [k: string]: SqlStorageValue }>(
        'select value from meta where key = ?',
        key,
      )
      .toArray()[0]?.value;
  }

  function writeMeta(key: string, value: string): void {
    sql.exec(
      'insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
      key,
      value,
    );
  }

  function hasLegacyTables(): boolean {
    return (
      sql
        .exec(
          `select name from sqlite_master where type = 'table' and name in (${LEGACY_TABLES.map(
            () => '?',
          ).join(', ')})`,
          ...LEGACY_TABLES,
        )
        .toArray().length > 0
    );
  }

  function holdsDocumentRows(): boolean {
    const present = sql
      .exec(
        "select 1 as present from sqlite_master where type = 'table' and name = 'document_version'",
      )
      .toArray();
    if (present.length === 0) return false;
    return sql.exec('select 1 as present from document_version limit 1').toArray().length > 0;
  }

  // -------------------------------------------------------------------------
  // reading
  // -------------------------------------------------------------------------

  function rowAt(version: number): VersionRow | undefined {
    return sql
      .exec<VersionRow>(
        'select version, json(body) as body, note, saved_at from document_version where version = ?',
        version,
      )
      .toArray()[0];
  }

  function topRow(): VersionRow | undefined {
    return sql
      .exec<VersionRow>(
        `select version, json(body) as body, note, saved_at from document_version
         order by version desc limit 1`,
      )
      .toArray()[0];
  }

  /** The first schema error only: an operator deciding whether to delete the object. */
  function schemaComplaint(): string {
    const first = validateProfileDocument.errors?.[0];
    if (first === undefined) return 'it is not a career record';
    const where = first.instancePath === '' ? 'the document' : first.instancePath;
    return `${where} ${first.message ?? 'does not fit the schema'}`;
  }

  /** Every read is validated: the rows are only as good as whatever wrote them. */
  function documentOf(row: VersionRow): ProfileDocument {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.body);
    } catch (error) {
      throw new Error(
        `rolerecord: the stored career for ${JSON.stringify(tenantId)} ${STORE_UNREADABLE} ` +
          `(${error instanceof Error ? error.message : String(error)}). Delete it and re-import.`,
      );
    }
    if (!validateProfileDocument(parsed)) {
      throw new Error(
        `rolerecord: the stored career for ${JSON.stringify(tenantId)} ${STORE_UNREADABLE} ` +
          `(${schemaComplaint()}). Delete it and re-import.`,
      );
    }
    return parsed as ProfileDocument;
  }

  function version(): number {
    return Number(readMeta('version') ?? '0');
  }

  function read(): StoredDocument {
    const row = topRow();
    if (row === undefined) {
      return {
        document: EMPTY_DOCUMENT,
        // Read, not a literal 0, so `read()` and `save()`'s stale check always
        // use the same number; a mismatch would refuse every update.
        version: version(),
        updatedAt: null,
      };
    }
    return {
      document: documentOf(row),
      // `meta.version` is the authority for the stale check.
      version: version(),
      updatedAt: row.saved_at,
    };
  }

  // -------------------------------------------------------------------------
  // writing
  // -------------------------------------------------------------------------

  /** A range delete over the primary key, not a `not in` scan. */
  function prune(): void {
    sql.exec(
      `delete from document_version
         where version < (select min(version) from
           (select version from document_version order by version desc limit ?))`,
      KEPT_VERSIONS,
    );
  }

  function save(write: DocumentWrite, expectedVersion: number | undefined): void {
    // Backstop for callers that bypass `putDocument`. Because every read
    // validates, storing an invalid body would lock the person out of their
    // store until an operator deletes the object.
    const body = canonicalJson(write.document);
    if (!validateProfileDocument(write.document)) {
      throw new Error(
        `rolerecord: refused to write a career that ${STORE_UNREADABLE} (${schemaComplaint()}).`,
      );
    }
    const bytes = new TextEncoder().encode(body).length;
    if (bytes > DOCUMENT_BYTE_LIMIT) {
      throw new Error(
        `rolerecord: refused to write a career of ${bytes} bytes of JSON, over the ` +
          `${DOCUMENT_BYTE_LIMIT}-byte limit.`,
      );
    }
    ctx.storage.transactionSync(() => {
      const current = version();
      if (expectedVersion !== undefined && current !== expectedVersion) {
        throw new Error(
          `rolerecord: the stored record ${UPDATE_CONFLICT} (it is at version ${current}, not ` +
            `${expectedVersion}). Read it again and retry.`,
        );
      }
      const next = current + 1;
      sql.exec(
        'insert into document_version (version, body, note, saved_at) values (?, jsonb(?), ?, ?)',
        next,
        body,
        write.note,
        now(),
      );
      prune();
      writeMeta('version', String(next));
    });
  }

  // -------------------------------------------------------------------------
  // the per-object schema migration
  // -------------------------------------------------------------------------

  let migratedThisWake: number | null = null;

  /**
   * Runs lazily on the first wake after a deploy. Older models do not map onto
   * the document, so their tables are dropped and the object reads as empty at
   * version 0. Three cases:
   *
   *   0. version 5 or later: every kept version is rewritten by
   *      `upgradeDocument`; recorded as a migration.
   *   1. legacy tables present: drop them, reset counters, record the migration.
   *   2. no legacy tables, no document rows: a fresh object; stamp the version,
   *      do not log a migration.
   *   3. no legacy tables but document rows: `meta.schema_version` is missing or
   *      wrong on a current store. Refuse; migrating would empty a real career.
   */
  function upgradeSchema(): void {
    const stored = Number(readMeta('schema_version') ?? '0');
    if (stored === STORED_DOCUMENT_VERSION) return;
    if (stored > STORED_DOCUMENT_VERSION) {
      throw new Error(
        `rolerecord: the store for ${JSON.stringify(tenantId)} was written at schema version ` +
          `${stored}, and this build reads version ${STORED_DOCUMENT_VERSION}. Upgrade RoleRecord to read it.`,
      );
    }
    if (isReadableVersion(stored) && !hasLegacyTables()) {
      ctx.storage.transactionSync(() => {
        const rows = sql
          .exec<{ version: number; body: string; [k: string]: SqlStorageValue }>(
            'select version, json(body) as body from document_version',
          )
          .toArray();
        for (const row of rows) {
          const upgraded = canonicalJson(upgradeDocument(JSON.parse(row.body), stored));
          sql.exec('update document_version set body = jsonb(?) where version = ?', upgraded, row.version);
        }
        if (options.bookmarkBeforeMigration !== undefined) {
          writeMeta('migrated_from_bookmark', options.bookmarkBeforeMigration);
        }
        writeMeta('migrated_from_schema_version', String(stored));
        writeMeta('schema_version', String(STORED_DOCUMENT_VERSION));
      });
      migratedThisWake = stored;
      return;
    }
    if (!hasLegacyTables()) {
      if (holdsDocumentRows()) {
        throw new Error(
          `rolerecord: the store for ${JSON.stringify(tenantId)} says schema version ${stored}, and ` +
            `it holds a stored document and none of the older models' tables, so it is a version ` +
            `${STORED_DOCUMENT_VERSION} store whose meta.schema_version is missing or wrong. Repair ` +
            'that row rather than migrating it; migrating would empty the career.',
        );
      }
      writeMeta('schema_version', String(STORED_DOCUMENT_VERSION));
      return;
    }
    ctx.storage.transactionSync(() => {
      for (const table of LEGACY_TABLES) sql.exec(`drop table if exists ${table}`);
      for (const statement of TABLES) sql.exec(statement);
      sql.exec('delete from document_version');
      writeMeta('version', '0');
      sql.exec("delete from meta where key = 'next_event_id'");
      if (options.bookmarkBeforeMigration !== undefined) {
        writeMeta('migrated_from_bookmark', options.bookmarkBeforeMigration);
      }
      writeMeta('migrated_from_schema_version', String(stored));
      writeMeta('schema_version', String(STORED_DOCUMENT_VERSION));
    });
    migratedThisWake = stored;
  }

  // -------------------------------------------------------------------------
  // initialisation, once per wake
  // -------------------------------------------------------------------------

  for (const statement of TABLES) sql.exec(statement);
  const droppedThisWake: DroppedRows = {};
  for (const table of DROPPED_TABLES) {
    const present = sql.exec("select 1 from sqlite_master where type = 'table' and name = ?", table).toArray();
    if (present.length === 0) continue;
    droppedThisWake[table] = sql.exec(`select * from ${table}`).toArray();
    sql.exec(`drop table ${table}`);
  }

  const owner = readMeta('tenant_id');
  if (owner === undefined) {
    writeMeta('tenant_id', tenantId);
    writeMeta('version', readMeta('version') ?? '0');
    writeMeta('schema_version', String(STORED_DOCUMENT_VERSION));
  } else if (owner !== tenantId) {
    // Backstop against a restore or import performed under the wrong id.
    throw new Error(
      `rolerecord: this store belongs to another tenant, not ${JSON.stringify(tenantId)}.`,
    );
  }
  upgradeSchema();

  // A Durable Object's input gate serializes storage operations, not request
  // handlers across a non-storage `await`. Without this chain two overlapping
  // `update`s interleave and one is lost.
  let chain: Promise<unknown> = Promise.resolve();

  return {
    read,

    update(fn): Promise<StoredDocument> {
      const run = async (): Promise<StoredDocument> => {
        const before = read();
        const write = await fn(before);
        save(write, before.version);
        return read();
      };
      // `.then(run, run)` so a handler that threw does not wedge the queue.
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    },

    versions(): VersionSummary[] {
      // No document parse per row. `length()` of the blob cast counts bytes;
      // over text it would count characters.
      return sql
        .exec<SummaryRow>(
          `select version, note, saved_at, length(cast(json(body) as blob)) as bytes
             from document_version order by version desc`,
        )
        .toArray()
        .map((row) => ({
          version: Number(row.version),
          savedAt: row.saved_at,
          note: row.note,
          bytes: Number(row.bytes),
        }));
    },

    version(n: number): KeptVersion | null {
      const row = rowAt(n);
      if (row === undefined) return null;
      return {
        version: Number(row.version),
        savedAt: row.saved_at,
        note: row.note,
        bytes: new TextEncoder().encode(row.body).length,
        document: documentOf(row),
      };
    },

    currentVersion(): number {
      return version();
    },

    counts(): { versions: number } {
      return {
        versions: Number(
          sql
            .exec<{ n: number; [k: string]: SqlStorageValue }>(
              'select count(*) as n from document_version',
            )
            .one().n,
        ),
      };
    },

    schemaVersion(): number {
      return Number(readMeta('schema_version') ?? '0');
    },

    migratedOnThisWake(): number | null {
      return migratedThisWake;
    },

    droppedOnThisWake(): DroppedRows {
      return droppedThisWake;
    },

    migratedFromBookmark(): string | null {
      return readMeta('migrated_from_bookmark') ?? null;
    },
  };
}
