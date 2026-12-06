// The store contract the tools see. `DoDocumentStore` implements it in the
// person's Durable Object; `createMemoryStore` implements it for tests. Reads stay
// synchronous because the MCP server runs inside the object.
import { canonicalBytes, EMPTY_DOCUMENT, type ProfileDocument } from '@graphlog/core';

/**
 * Durable Object SQLite caps a row at 2 MB and each version is one row. The
 * eighth write deletes the lowest version.
 */
export const KEPT_VERSIONS = 7;

export interface StoredDocument {
  readonly document: ProfileDocument;
  /** 0 on an empty store, otherwise the number of the version holding `document`. */
  readonly version: number;
  /** ISO 8601; `null` at version 0. */
  readonly updatedAt: string | null;
}

export interface VersionSummary {
  readonly version: number;
  readonly savedAt: string;
  readonly note: string;
  /**
   * UTF-8 bytes of the version's canonical JSON. Kept in the summary so listing
   * versions does not read, parse and validate every stored document.
   */
  readonly bytes: number;
}

export interface KeptVersion extends VersionSummary {
  readonly document: ProfileDocument;
}

export interface DocumentWrite {
  readonly document: ProfileDocument;
  readonly note: string;
}

export interface DocumentStore {
  /** Never `null`: an empty store answers `EMPTY_DOCUMENT` at version 0. */
  read(): StoredDocument;
  /**
   * The only way into the store: a serialized read-modify-write. A callback
   * that throws writes nothing. Returns the store after the write.
   */
  update(
    fn: (current: StoredDocument) => DocumentWrite | Promise<DocumentWrite>,
  ): Promise<StoredDocument>;
  /** Newest first, including the current one. */
  versions(): VersionSummary[];
  /** `null` when that number is not kept. */
  version(n: number): KeptVersion | null;
}

export interface MemoryStoreOptions {
  readonly now?: () => string;
  /** The note the seeded version carries, when `initial` is given. */
  readonly note?: string;
}

/**
 * The tool tests run only against this, so it must mirror the object's promises:
 * the empty shell at version 0, seven kept versions with the lowest pruned, and
 * the write mutex (without it a lost update passes silently).
 */
export function createMemoryStore(
  initial: ProfileDocument | null = null,
  options: MemoryStoreOptions = {},
): DocumentStore {
  const now = options.now ?? ((): string => new Date().toISOString());
  const kept: KeptVersion[] = [];
  let version = 0;
  // Same chain as `do-store.ts`. `.then(run, run)` so a handler that threw does
  // not wedge the queue.
  let chain: Promise<unknown> = Promise.resolve();

  function keep(write: DocumentWrite, savedAt: string): void {
    version += 1;
    kept.push({
      version,
      savedAt,
      note: write.note,
      bytes: canonicalBytes(write.document),
      document: write.document,
    });
    while (kept.length > KEPT_VERSIONS) kept.shift();
  }

  if (initial !== null) {
    keep({ document: initial, note: options.note ?? 'seeded' }, now());
  }

  function read(): StoredDocument {
    const current = kept[kept.length - 1];
    if (current === undefined) {
      return { document: EMPTY_DOCUMENT, version: 0, updatedAt: null };
    }
    return {
      document: current.document,
      version: current.version,
      updatedAt: current.savedAt,
    };
  }

  return {
    read,

    update(fn): Promise<StoredDocument> {
      const run = async (): Promise<StoredDocument> => {
        const write = await fn(read());
        keep(write, now());
        return read();
      };
      const settled = chain.then(run, run);
      chain = settled.catch(() => undefined);
      return settled;
    },

    versions(): VersionSummary[] {
      return kept
        .map(({ version: n, savedAt, note, bytes }) => ({ version: n, savedAt, note, bytes }))
        .reverse();
    },

    version(n: number): KeptVersion | null {
      return kept.find((one) => one.version === n) ?? null;
    },
  };
}
