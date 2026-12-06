// The one spelling of a document that bytes are counted on, so the size cap and
// `list_career_versions` report the same number. Keys follow the schema's
// property order (stored key order is not guaranteed); array order is never
// touched, because the assistant owns it.

import { PROFILE_SCHEMA } from '../schema/profile-schema.js';

/**
 * A typed view of the generated (`any`) schema for the walkers here and in `put.ts`.
 *
 * No `$ref` on purpose: walkers branch on `node.type`, and an unresolved `$ref`
 * has none, so its subtree would be skipped silently. `anyOf` branches have
 * distinct JSON types; walkers pick one with `branchFor`.
 */
export interface SchemaNode {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
  readonly required?: readonly string[];
  readonly enum?: readonly string[];
  readonly pattern?: string;
  readonly default?: unknown;
  readonly description?: string;
  readonly anyOf?: readonly SchemaNode[];
}

/** A node of the schema file as it is written, `$ref` and `$defs` included. */
interface SchemaFileNode extends Record<string, unknown> {
  readonly $ref?: string;
  readonly $defs?: Record<string, SchemaFileNode>;
  readonly properties?: Record<string, SchemaFileNode>;
  readonly items?: SchemaFileNode;
  readonly anyOf?: SchemaFileNode[];
}

/** The only pointer this resolver understands: a named entry of the root `$defs`. */
const REF_PREFIX = '#/$defs/';

/**
 * Deliberately narrow: anything but a bare `#/$defs/<name>` throws at module
 * load rather than leaving a subtree unwalked. Sibling keywords are refused,
 * not merged, because a merge would change property order, which canonical
 * JSON depends on. Key order is preserved as written.
 */
function resolveRefs(
  node: SchemaFileNode,
  defs: Record<string, SchemaFileNode>,
  seen: readonly string[],
): SchemaNode {
  const ref = node.$ref;
  if (typeof ref === 'string') {
    const keys = Object.keys(node);
    if (keys.length !== 1) {
      throw new Error(`the schema states ${ref} beside ${keys.join(', ')}; a $ref stands alone here.`);
    }
    if (!ref.startsWith(REF_PREFIX)) {
      throw new Error(`the schema states ${ref}; only ${REF_PREFIX}<name> is understood here.`);
    }
    if (seen.includes(ref)) {
      throw new Error(`the schema's ${ref} leads back to itself.`);
    }
    const target = defs[ref.slice(REF_PREFIX.length)];
    if (target === undefined) {
      throw new Error(`the schema states ${ref}, which $defs does not hold.`);
    }
    return resolveRefs(target, defs, [...seen, ref]);
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$defs') continue;
    if (key === 'properties') {
      const properties: Record<string, SchemaNode> = {};
      for (const [name, child] of Object.entries(value as Record<string, SchemaFileNode>)) {
        properties[name] = resolveRefs(child, defs, seen);
      }
      out[key] = properties;
      continue;
    }
    if (key === 'items') {
      out[key] = resolveRefs(value as SchemaFileNode, defs, seen);
      continue;
    }
    if (key === 'anyOf') {
      out[key] = (value as SchemaFileNode[]).map((branch) => resolveRefs(branch, defs, seen));
      continue;
    }
    out[key] = value;
  }
  return out as SchemaNode;
}

export const PROFILE_SCHEMA_ROOT: SchemaNode = resolveRefs(
  PROFILE_SCHEMA as SchemaFileNode,
  (PROFILE_SCHEMA as SchemaFileNode).$defs ?? {},
  [],
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `anyOf` branch the value's JSON type selects, or the node itself when it
 * has no `anyOf`. `undefined` when no branch matches: walkers pass the value
 * through and the validator refuses it.
 */
export function branchFor(node: SchemaNode | undefined, value: unknown): SchemaNode | undefined {
  if (node?.anyOf === undefined) return node;
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  return node.anyOf.find((branch) => branch.type === kind);
}

/** Unknown keys are kept, last: dropping one would under-report the size. */
function ordered(value: unknown, schema: SchemaNode | undefined): unknown {
  const node = branchFor(schema, value);
  if (Array.isArray(value)) return value.map((item) => ordered(item, node?.items));
  if (!isRecord(value)) return value;

  const properties = node?.properties;
  const out: Record<string, unknown> = {};
  if (properties !== undefined) {
    for (const key of Object.keys(properties)) {
      if (Object.hasOwn(value, key)) out[key] = ordered(value[key], properties[key]);
    }
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(out, key)) out[key] = ordered(value[key], undefined);
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(ordered(value, PROFILE_SCHEMA_ROOT));
}

/** UTF-8 bytes, not `String.length` (UTF-16 units). */
export function canonicalBytes(value: unknown): number {
  return new TextEncoder().encode(canonicalJson(value)).length;
}
