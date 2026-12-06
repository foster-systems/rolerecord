// A save names what it changes; every part it does not name is the stored one,
// the same object, so it is stored again byte for byte.
//
// Every path names the record at the save's base version. Writes go first,
// in path order, so successive appends to one list land in turn; removals
// last, in reverse path order, so no removal shifts an index another change
// still names.

import { formatPath, refuse } from '../model/refusal.js';
import { EMPTY_DOCUMENT, type ProfileDocument } from './profile-document.js';

export interface RecordChange {
  /** Where in the record, as `formatPath` writes it: `header`, `roles[0].projects[2]`. */
  readonly path: string;
  /** What goes there; `null` removes what the path names. */
  readonly value: unknown;
}

type Segment = string | number;
type Container = Record<string, unknown> | unknown[];

const PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;
const SEGMENT_RE = /[A-Za-z_$][\w$]*|\[(\d+)\]/g;

/**
 * The record the changes leave, for `putDocument` to strip, fill and validate.
 * `base` is `null` on a never-written store.
 */
export function applyChanges(base: ProfileDocument | null, changes: readonly RecordChange[]): unknown {
  const parsed = changes.map((change, index) => {
    if (typeof change.path !== 'string' || !PATH_RE.test(change.path)) {
      refuse(`changes[${String(index)}].path`, 'not a path into the record, such as roles[0].projects[2]');
    }
    if (change.value === undefined) refuse(`changes[${String(index)}].value`, 'missing; null removes');
    return { index, segments: segmentsOf(change.path), value: change.value };
  });

  for (const later of parsed) {
    const outer = parsed.find((earlier) => earlier.index < later.index && overlaps(earlier.segments, later.segments));
    if (outer !== undefined) {
      refuse(
        `changes[${String(later.index)}].path`,
        `overlaps changes[${String(outer.index)}].path, ${formatPath(outer.segments)}`,
      );
    }
  }

  const root: Record<string, unknown> = { ...(base ?? EMPTY_DOCUMENT) };
  const writes = parsed.filter((change) => change.value !== null).sort((a, b) => compare(a.segments, b.segments));
  const removals = parsed.filter((change) => change.value === null).sort((a, b) => compare(b.segments, a.segments));
  for (const change of [...writes, ...removals]) {
    const at = `changes[${String(change.index)}].path`;
    const parent = openParent(root, change.segments, at);
    const last = change.segments[change.segments.length - 1] as Segment;
    if (change.value === null) remove(parent, last, at);
    else write(parent, last, change.value, change.segments, at);
  }
  return root;
}

function segmentsOf(path: string): Segment[] {
  return [...path.matchAll(SEGMENT_RE)].map((match) =>
    match[1] === undefined ? match[0] : Number(match[1]),
  );
}

function overlaps(a: readonly Segment[], b: readonly Segment[]): boolean {
  const shorter = Math.min(a.length, b.length);
  return a.slice(0, shorter).every((segment, index) => segment === b[index]);
}

function compare(a: readonly Segment[], b: readonly Segment[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const x = a[index] as Segment;
    const y = b[index] as Segment;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return a.length - b.length;
}

function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null;
}

function own(container: Container, segment: Segment): unknown {
  return Object.hasOwn(container, segment) ? (container as Record<Segment, unknown>)[segment] : undefined;
}

function put(container: Container, segment: Segment, value: unknown): void {
  Object.defineProperty(container, segment, { value, enumerable: true, writable: true, configurable: true });
}

/** Walks to the container the last segment sits in, copying each step so the stored record is never touched. */
function openParent(root: Record<string, unknown>, segments: readonly Segment[], at: string): Container {
  let container: Container = root;
  for (let depth = 0; depth < segments.length - 1; depth += 1) {
    const segment = segments[depth] as Segment;
    checkKind(container, segment, segments.slice(0, depth), at);
    let child = own(container, segment);
    // `comments` is the one optional list; the read shows it as [] when absent.
    if (child === undefined && depth === 0 && segment === 'comments') child = [];
    const here = formatPath(segments.slice(0, depth + 1));
    if (child === undefined) refuse(at, `${here} is not in the record`);
    if (!isContainer(child)) refuse(at, `${here} holds a value, not fields or items`);
    const copy: Container = Array.isArray(child) ? [...child] : { ...child };
    put(container, segment, copy);
    container = copy;
  }
  checkKind(container, segments[segments.length - 1] as Segment, segments.slice(0, -1), at);
  return container;
}

function checkKind(container: Container, segment: Segment, where: readonly Segment[], at: string): void {
  if (Array.isArray(container) && typeof segment !== 'number') {
    refuse(at, `${formatPath(where)} is a list; name an item, such as ${formatPath([...where, 0])}`);
  }
  if (!Array.isArray(container) && typeof segment === 'number') {
    refuse(at, `${formatPath(where)} is not a list`);
  }
}

function write(parent: Container, last: Segment, value: unknown, segments: readonly Segment[], at: string): void {
  if (Array.isArray(parent) && typeof last === 'number') {
    if (last > parent.length) {
      const list = segments.slice(0, -1);
      refuse(at, `${formatPath(list)} has ${String(parent.length)} items; ${formatPath([...list, parent.length])} adds one`);
    }
    parent[last] = value;
    return;
  }
  put(parent, last, value);
}

function remove(parent: Container, last: Segment, at: string): void {
  if (own(parent, last) === undefined) refuse(at, 'nothing stored there to remove');
  if (Array.isArray(parent)) parent.splice(last as number, 1);
  else delete (parent as Record<string, unknown>)[last];
}
