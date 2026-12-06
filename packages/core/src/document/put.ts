// Everything a write does to a career record before it is stored. Every write
// path goes through `putDocument`; nothing here reads a clock or the store.
//
// The step order is load-bearing:
//   1. `stripUnknown`: unknown fields are dropped and hinted, not refused, and
//      later steps may assume the shape.
//   2. `applyDefaults`: makes an omitted default or nested array valid.
//   3. `validateDocument`: fits the schema or is refused by the deepest path.
//   4. `sizeCheck`, `sectionCounts`, `collectHints`, `emptyFields` read a
//      well-shaped document.
//
// The Worker adds the `rolerecord:` prefix to refusals; do not add it here.

import { formatPath, refuse } from '../model/refusal.js';
import {
  branchFor,
  canonicalBytes,
  PROFILE_SCHEMA_ROOT,
  type SchemaNode,
} from '../primitives/canonical-json.js';
import { isRealDate, PARTIAL_DATE_RE } from '../primitives/partial-date.js';
import { validateProfileDocument, type ProfileSchemaError } from '../schema/profile-schema.js';
import type { ProfileDocument } from './profile-document.js';

export interface PutDocumentInput {
  /**
   * What is stored now, `null` on a never-written store. Read only for the
   * `was` counts and `changed`; the stored result never depends on it.
   */
  readonly base: ProfileDocument | null;
  readonly document: unknown;
}

export interface SectionCount {
  readonly count: number;
  /** Absent on a never-written store. */
  readonly was?: number;
}

/** Never summed: a single total would hide a CV flattened into the top-level section. */
export interface ProjectCounts {
  readonly nested: number;
  readonly standalone: number;
  readonly was?: { readonly nested: number; readonly standalone: number };
}

export type SectionCounts = {
  readonly [K in Exclude<Section, 'projects'>]: SectionCount;
} & { readonly projects: ProjectCounts };

export interface PutDocumentResult {
  readonly document: ProfileDocument;
  readonly hints: readonly string[];
  /** Sent as `stored` on the wire. */
  readonly counts: SectionCounts;
  readonly changed: ChangedParts;
  readonly empty: EmptyFields;
}

/** Each entry, by its path, with the schema fields it holds no value in; an entry that fills them all is absent. */
export type EmptyFields = Readonly<Record<string, readonly string[]>>;

/**
 * Each top-level part that differs from `base`: for a section, its items new,
 * edited or removed (an edit counts once; order alone is no change); for the
 * header, its fields that differ; for a single value, 1. Parts left as they
 * were are absent.
 */
export type ChangedParts = Readonly<Record<string, number>>;

/** In the schema's property order. `comments` may be absent and then counts 0. */
export const SECTIONS = [
  'roles',
  'careerBreaks',
  'education',
  'projects',
  'skills',
  'certifications',
  'languages',
  'stories',
  'goals',
  'comments',
] as const;

export type Section = (typeof SECTIONS)[number];

/** Each kept version is one Durable Object SQLite row (2 MB cap), and 256 KB is about what a model reads whole. */
export const DOCUMENT_BYTE_LIMIT = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arrayAt(document: Record<string, unknown>, key: string): readonly unknown[] {
  const items = document[key];
  return Array.isArray(items) ? items : [];
}

/** Object items only, each with its real index. */
function itemsOf(
  document: Record<string, unknown>,
  key: string,
): readonly { readonly item: Record<string, unknown>; readonly index: number }[] {
  const found: { item: Record<string, unknown>; index: number }[] = [];
  arrayAt(document, key).forEach((item, index) => {
    if (isRecord(item)) found.push({ item, index });
  });
  return found;
}

function pathOf(segments: readonly (string | number)[]): string {
  return formatPath(segments);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// --- 1. unknown fields ------------------------------------------------------

export interface StripUnknownResult {
  readonly document: unknown;
  readonly hints: readonly string[];
}

/**
 * Drops unknown fields with one hint each, so a model that guessed a field
 * name learns the schema. The hint counts what a dropped subtree held, else a
 * mis-nested subtree reads like a stray key. Shape mismatches pass through for
 * `validateDocument` to refuse.
 */
export function stripUnknown(document: unknown): StripUnknownResult {
  const hints: string[] = [];
  return { document: strip(document, PROFILE_SCHEMA_ROOT, [], hints), hints };
}

function droppedTail(value: unknown): string {
  if (Array.isArray(value)) return `, ${plural(value.length, 'item', 'items')}`;
  if (isRecord(value)) return `, ${plural(Object.keys(value).length, 'field', 'fields')}`;
  return '';
}

function strip(
  value: unknown,
  schema: SchemaNode | undefined,
  path: readonly (string | number)[],
  hints: string[],
): unknown {
  const node = branchFor(schema, value);
  if (node === undefined) return value;

  if (node.type === 'array') {
    if (!Array.isArray(value)) return value;
    return value.map((item, index) => strip(item, node.items, [...path, index], hints));
  }

  if (node.type === 'object') {
    if (!isRecord(value)) return value;
    const properties = node.properties ?? {};
    // `Object.hasOwn`, or a `toString` key would match `Object.prototype` and
    // escape stripping. `kept` has no prototype, or a `__proto__` key would hit
    // the setter and vanish without a hint.
    const kept: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, child] of Object.entries(value)) {
      const childNode = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (childNode === undefined) {
        hints.push(
          `${pathOf([...path, key])}: not a field of the record - dropped${droppedTail(child)}`,
        );
        continue;
      }
      // A blank optional text with a non-blank pattern is dropped, not refused,
      // so `degree: ""` does not cost the whole write. Blank required texts are
      // still refused.
      const optionalBlank =
        typeof child === 'string' &&
        child.trim() === '' &&
        childNode.pattern !== undefined &&
        !(node.required ?? []).includes(key);
      if (optionalBlank) continue;
      kept[key] = strip(child, childNode, [...path, key], hints);
    }
    return kept;
  }

  return value;
}

// --- 2. the defaults ---------------------------------------------------------

/**
 * Fills schema defaults and omitted nested arrays. Applied here, not in Zod,
 * because not every write path parses with Zod. Top-level sections are never
 * filled: a missing `roles` must be refused, not silently delete a career.
 */
export function applyDefaults(document: unknown): unknown {
  return withDefaults(document, PROFILE_SCHEMA_ROOT, true);
}

function withDefaults(value: unknown, schema: SchemaNode | undefined, root = false): unknown {
  const node = branchFor(schema, value);
  if (node === undefined) return value;

  if (node.type === 'array') {
    if (!Array.isArray(value)) return value;
    return value.map((item) => withDefaults(item, node.items));
  }

  if (node.type === 'object') {
    if (!isRecord(value)) return value;
    const filled: Record<string, unknown> = { ...value };
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (filled[key] !== undefined) {
        filled[key] = withDefaults(filled[key], child);
        continue;
      }
      if (child.default !== undefined) {
        filled[key] = child.default;
        continue;
      }
      if (child.type === 'array' && !root) filled[key] = [];
    }
    return filled;
  }

  return value;
}

// --- 3. the schema -----------------------------------------------------------

/**
 * Ajv checks the shape; calendar validity (`2019-02-31`) is checked here. The
 * schema uses `pattern`, not `format`, because `format` would need a runtime
 * helper in the precompiled validator.
 */
export function validateDocument(document: unknown): void {
  if (!validateProfileDocument(document)) {
    refuseFromSchemaErrors(validateProfileDocument.errors ?? []);
  }
  checkDates(document, PROFILE_SCHEMA_ROOT, []);
}

function checkDates(
  value: unknown,
  schema: SchemaNode | undefined,
  path: readonly (string | number)[],
): void {
  const node = branchFor(schema, value);
  if (node === undefined) return;

  if (node.type === 'array' && Array.isArray(value)) {
    value.forEach((item, index) => checkDates(item, node.items, [...path, index]));
    return;
  }

  if (node.type === 'object' && isRecord(value)) {
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (Object.hasOwn(value, key)) checkDates(value[key], child, [...path, key]);
    }
    return;
  }

  if (typeof value !== 'string') return;
  if (node.pattern === PARTIAL_DATE_PATTERN && !isRealDate(value)) {
    refuse(pathOf(path), 'not a real calendar date');
  }
}

/** Must match the schema file's spelling exactly. */
const NON_BLANK = '\\S';
const PARTIAL_DATE_PATTERN = PARTIAL_DATE_RE.source;
const ABSOLUTE_URL = '^https?://\\S+$';

/** Of Ajv's `allErrors`, the deepest path wins; at equal depth, the higher keyword rank. */
function refuseFromSchemaErrors(errors: readonly ProfileSchemaError[]): never {
  let best: { path: string; depth: number; rank: number; reason: string } | null = null;
  for (const error of errors) {
    const described = describeSchemaError(error);
    if (best === null || described.depth > best.depth) {
      best = described;
      continue;
    }
    if (described.depth === best.depth && described.rank > best.rank) best = described;
  }
  if (best === null) refuse('record', 'it does not fit the schema');
  refuse(best.path, best.reason);
}

const KEYWORD_RANK: Readonly<Record<string, number>> = {
  pattern: 3,
  enum: 3,
  // A value fitting no `anyOf` branch fails `type` per branch and `anyOf` once
  // at the same path; the `anyOf` reason says it all.
  anyOf: 2.5,
  required: 2,
  type: 2,
  additionalProperties: 1,
};

function describeSchemaError(error: ProfileSchemaError): {
  path: string;
  depth: number;
  rank: number;
  reason: string;
} {
  // Ajv reports `required` and `additionalProperties` on the parent object;
  // extend the path to the field. Push the segment rather than editing the
  // pointer: an invented field name may contain `/` or `~`.
  const deeper =
    error.keyword === 'required'
      ? error.params['missingProperty']
      : error.keyword === 'additionalProperties'
        ? error.params['additionalProperty']
        : undefined;
  const segments = pointerSegments(error.instancePath);
  if (typeof deeper === 'string') segments.push(deeper);
  return {
    path: segments.length === 0 ? 'record' : pathOf(segments),
    depth: segments.length,
    rank: KEYWORD_RANK[error.keyword] ?? 0,
    reason: schemaReason(error),
  };
}

function schemaReason(error: ProfileSchemaError): string {
  if (error.keyword === 'required') return 'missing';
  if (error.keyword === 'additionalProperties') return 'not a field of the record';
  if (error.keyword === 'anyOf') return 'not a line of text or an object';
  if (error.keyword === 'type') {
    const type = error.params['type'];
    return typeof type === 'string' ? `not ${article(type)} ${type}` : 'not the right type';
  }
  if (error.keyword === 'enum') {
    const allowed = error.params['allowedValues'];
    return Array.isArray(allowed)
      ? `not one of ${allowed.join(', ')}`
      : 'not one of the values allowed';
  }
  if (error.keyword === 'pattern') {
    const pattern = error.params['pattern'];
    if (typeof pattern === 'string') return patternReason(pattern);
  }
  return error.message ?? 'not what the schema allows';
}

function patternReason(pattern: string): string {
  if (pattern === PARTIAL_DATE_PATTERN) return 'not a partial date';
  if (pattern === ABSOLUTE_URL) return 'not a whole http or https address';
  if (pattern === NON_BLANK) return 'blank';
  return `not of the form ${pattern}`;
}

function article(word: string): string {
  return 'aeiou'.includes(word.charAt(0)) ? 'an' : 'a';
}

/** Numeric segments become numbers so `formatPath` writes `roles[2]`. */
function pointerSegments(pointer: string): (string | number)[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((raw) => {
      const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      return /^\d+$/.test(segment) ? Number(segment) : segment;
    });
}

// --- 4. the size of the thing -----------------------------------------------

/** Measured on the document as stored: after stripping and defaults. */
export function sizeCheck(document: unknown): void {
  const bytes = canonicalBytes(document);
  if (bytes <= DOCUMENT_BYTE_LIMIT) return;
  refuse(
    'record',
    `${bytes} bytes of JSON, over the ${DOCUMENT_BYTE_LIMIT}-byte limit; take some of the text out and send it again`,
  );
}

// --- 5. what was stored ------------------------------------------------------

/**
 * With no item ids there is no diff; `{ count: 3, was: 4 }` is how a dropped
 * item shows. `was` is absent, not zero, on a never-written store.
 */
export function sectionCounts(document: unknown, base: ProfileDocument | null): SectionCounts {
  const now = isRecord(document) ? document : {};
  const before = base === null ? null : (base as unknown as Record<string, unknown>);

  const counts: Record<string, unknown> = {};
  for (const section of SECTIONS) {
    if (section === 'projects') {
      const projects: ProjectCounts = {
        nested: nestedProjectCount(now),
        standalone: arrayAt(now, 'projects').length,
        ...(before === null
          ? {}
          : {
              was: {
                nested: nestedProjectCount(before),
                standalone: arrayAt(before, 'projects').length,
              },
            }),
      };
      counts[section] = projects;
      continue;
    }
    counts[section] = {
      count: arrayAt(now, section).length,
      ...(before === null ? {} : { was: arrayAt(before, section).length }),
    } satisfies SectionCount;
  }
  return counts as SectionCounts;
}

function nestedProjectCount(document: Record<string, unknown>): number {
  let nested = 0;
  for (const { item } of itemsOf(document, 'roles')) nested += arrayAt(item, 'projects').length;
  return nested;
}

function changedParts(document: ProfileDocument, base: ProfileDocument | null): ChangedParts {
  const now = document as unknown as Record<string, unknown>;
  const before = (base ?? {}) as Record<string, unknown>;
  const changed: Record<string, number> = {};
  for (const part of new Set([...Object.keys(now), ...Object.keys(before)])) {
    const n = changedIn(now[part], before[part]);
    if (n > 0) changed[part] = n;
  }
  return changed;
}

function changedIn(now: unknown, before: unknown): number {
  if (Array.isArray(now) || Array.isArray(before)) {
    // Without item ids, an edited item is one gone and one new.
    const left = new Map<string, number>();
    const was = Array.isArray(before) ? before : [];
    for (const item of was) {
      const key = canonical(item);
      left.set(key, (left.get(key) ?? 0) + 1);
    }
    let added = 0;
    for (const item of Array.isArray(now) ? now : []) {
      const key = canonical(item);
      const kept = left.get(key) ?? 0;
      if (kept > 0) left.set(key, kept - 1);
      else added += 1;
    }
    const gone = was.length - (Array.isArray(now) ? now.length : 0) + added;
    return Math.max(added, gone);
  }
  if (isRecord(now) || isRecord(before)) {
    const a = isRecord(now) ? now : {};
    const b = isRecord(before) ? before : {};
    let changed = 0;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (canonical(a[key]) !== canonical(b[key])) changed += 1;
    }
    return changed;
  }
  return canonical(now) === canonical(before) ? 0 : 1;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isRecord(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner,
  );
}

// --- 6. hints ----------------------------------------------------------------

const START_AND_END = ['start', 'end'] as const;

const DATE_KINDS: readonly { readonly section: string; readonly fields: readonly string[] }[] = [
  { section: 'careerBreaks', fields: START_AND_END },
  { section: 'education', fields: START_AND_END },
  { section: 'projects', fields: START_AND_END },
  { section: 'certifications', fields: ['issued', 'expires'] },
  { section: 'goals', fields: ['horizon', 'availableFrom'] },
];

/**
 * Facts only, never what to ask: a blank headline and items with no date. Hint
 * order is fixed: dropped fields (from `stripUnknown`), the headline, then each
 * role with its nested projects, then dateless items in section order.
 */
export function collectHints(document: unknown): string[] {
  const hints: string[] = [];
  if (!isRecord(document)) return hints;

  const header = document['header'];
  if (
    isRecord(header) &&
    typeof header['headline'] === 'string' &&
    header['headline'].trim() === ''
  ) {
    hints.push('header.headline: blank');
  }

  for (const { item, index } of itemsOf(document, 'roles')) {
    datelessHint(item, ['roles', index], START_AND_END, hints);
    for (const project of itemsOf(item, 'projects')) {
      datelessHint(project.item, ['roles', index, 'projects', project.index], START_AND_END, hints);
    }
  }
  for (const kind of DATE_KINDS) {
    for (const { item, index } of itemsOf(document, kind.section)) {
      datelessHint(item, [kind.section, index], kind.fields, hints);
    }
  }

  return hints;
}

function datelessHint(
  item: Record<string, unknown>,
  path: readonly (string | number)[],
  fields: readonly string[],
  hints: string[],
): void {
  if (fields.some((field) => typeof item[field] === 'string')) return;
  hints.push(`${pathOf(path)}: no date`);
}

// --- 7. empty fields --------------------------------------------------------

/**
 * Every entry: an object item of a list whose items the schema makes objects,
 * nested ones too (a role's projects). A field is empty when it is absent, a
 * blank text or an empty list. A result may be text, so results are not entries.
 */
export function emptyFields(document: unknown): Record<string, string[]> {
  const empty: Record<string, string[]> = {};
  if (!isRecord(document)) return empty;
  entriesIn(document, PROFILE_SCHEMA_ROOT, [], empty);
  return empty;
}

function entriesIn(
  holder: Record<string, unknown>,
  node: SchemaNode,
  path: readonly (string | number)[],
  empty: Record<string, string[]>,
): void {
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const entry = child.type === 'array' ? child.items : undefined;
    if (entry?.type !== 'object') continue;
    for (const { item, index } of itemsOf(holder, key)) {
      const at = [...path, key, index];
      const blank = Object.keys(entry.properties ?? {}).filter((field) => isEmpty(item[field]));
      if (blank.length > 0) empty[pathOf(at)] = blank;
      entriesIn(item, entry, at, empty);
    }
  }
}

function isEmpty(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  return Array.isArray(value) && value.length === 0;
}

// --- the whole write ---------------------------------------------------------

/** Returns the document to store or throws a `RoleRecordRefusal`; never a partial write. */
export function putDocument(input: PutDocumentInput): PutDocumentResult {
  const stripped = stripUnknown(input.document);
  const defaulted = applyDefaults(stripped.document);

  validateDocument(defaulted);
  const document = defaulted as ProfileDocument;
  sizeCheck(document);

  return {
    document,
    hints: [...stripped.hints, ...collectHints(document)],
    counts: sectionCounts(document, input.base),
    changed: changedParts(document, input.base),
    empty: emptyFields(document),
  };
}
