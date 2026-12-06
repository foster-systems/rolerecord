// The file a person keeps and hands back. It is the same envelope the daily R2
// dump writes and the intake route accepts. `exportDocument` trusts the stored
// record; `restoreDocument` checks only the envelope and leaves the record to
// `putDocument`. The file holds the current record only, no versions, and no
// tenancy inside it, so a restore into another account reads back as written.
// Files written before the key was `record` carry it as `document`; both restore.
// Any other key, such as `applications` in older files, is not read.

import { RoleRecordRefusal } from '../model/refusal.js';
import type { ProfileDocument } from '../document/profile-document.js';

/** Versions from `OLDEST_UPGRADABLE_VERSION` are upgraded (`upgradeDocument`); older ones are refused with `PREDATES_PROFILE_DOCUMENT`. */
export const STORED_DOCUMENT_VERSION = 7;

/** The oldest version `upgradeDocument` reads. */
export const OLDEST_UPGRADABLE_VERSION = 5;

/**
 * The R2 dump is this plus the store's write counter, which the intake route
 * treats as optional, so a dump and an export restore the same way.
 */
export interface ExportDocument {
  /** Whose record it was when taken. A restore may move it to another account. */
  readonly tenantId: string;
  /** ISO 8601. */
  readonly exportedAt: string;
  readonly schemaVersion: number;
  readonly record: ProfileDocument;
}

// Every refusal here has `parameter` `export`, `import_career_record`'s argument:
// the Worker's audit `classify()` keys `document_rejected` on that, not on the wording.

/** The refusal's `reason`, compared verbatim by tests and printed as is by the intake route. */
export const PREDATES_PROFILE_DOCUMENT =
  'this export predates the career record; feed the source again';

type Record_ = Record<string, unknown>;

function isRecord(value: unknown): value is Record_ {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuseDocument(reason: string): never {
  throw new RoleRecordRefusal('export', reason);
}

export function exportDocument(document: ProfileDocument, tenantId: string, now: string): ExportDocument {
  return { tenantId, exportedAt: now, schemaVersion: STORED_DOCUMENT_VERSION, record: document };
}

/**
 * Returns `unknown` on purpose: only the envelope is checked, so the result
 * must go to `putDocument` before anything reads it. Writes nothing.
 */
export function restoreDocument(file: unknown): unknown {
  if (!isRecord(file)) refuseDocument('it is not an object.');

  const version = file['schemaVersion'];
  if (!isReadableVersion(version)) {
    if (typeof version === 'number' && version > STORED_DOCUMENT_VERSION) {
      refuseDocument(
        `it was written at schema version ${version}, and this build reads version ${STORED_DOCUMENT_VERSION}.`,
      );
    }
    refuseDocument(PREDATES_PROFILE_DOCUMENT);
  }

  const record = file['record'] ?? file['document'];
  if (!isRecord(record)) {
    refuseDocument('it carries no record. Check the file is the one export_career_record produced.');
  }

  return upgradeDocument(record, version);
}

/** A stored version this build reads, upgrading it when older. */
export function isReadableVersion(version: unknown): version is number {
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version >= OLDEST_UPGRADABLE_VERSION &&
    version <= STORED_DOCUMENT_VERSION
  );
}

const STEPS: readonly ((record: Record_) => unknown)[] = [
  // 5 to 6: `conflicts`, structured per source, become `comments`, free-text
  // notes, each conflict one comment worded from its own fields.
  (record) => {
    const { conflicts, ...rest } = record;
    if (conflicts === undefined) return rest;
    if (!Array.isArray(conflicts)) return record;
    return { ...rest, comments: conflicts.map(commentOf) };
  },
  // 6 to 7: `header.openToOffers` goes.
  (record) => {
    const header = record['header'];
    if (!isRecord(header) || !('openToOffers' in header)) return record;
    const { openToOffers: _gone, ...rest } = header;
    return { ...record, header: rest };
  },
];

/**
 * A record at an older stored version, in today's shape, one step per version.
 * Anything not an object, or not shaped as it should be, is passed through for
 * the validator to name.
 */
export function upgradeDocument(document: unknown, fromVersion: number): unknown {
  if (fromVersion < OLDEST_UPGRADABLE_VERSION) return document;
  let upgraded = document;
  for (let version = fromVersion; version < STORED_DOCUMENT_VERSION && isRecord(upgraded); version++) {
    upgraded = STEPS[version - OLDEST_UPGRADABLE_VERSION]!(upgraded);
  }
  return upgraded;
}

function commentOf(conflict: unknown): unknown {
  if (!isRecord(conflict)) return conflict;
  const variants = Array.isArray(conflict['variants']) ? conflict['variants'].filter(isRecord) : [];
  const said = variants
    .map((variant) => {
      const written = typeof variant['written'] === 'string' ? `, ${variant['written']}` : '';
      return `${String(variant['source'])}${written}: "${String(variant['value'])}"`;
    })
    .join('; ');
  const kind = conflict['kind'];
  const confirmed = conflict['confirmed'];
  const settled =
    conflict['status'] === 'confirmed'
      ? `they confirmed it${typeof confirmed === 'string' ? ` on ${confirmed}` : ''}`
      : 'not confirmed yet';
  return {
    about: conflict['about'],
    note:
      `Sources differ${typeof kind === 'string' && kind !== 'other' ? ` on the ${kind}` : ''}: ${said}. ` +
      `The record holds "${String(conflict['stored'])}"; ${settled}.`,
    ...(typeof confirmed === 'string' ? { date: confirmed } : {}),
  };
}
