// What each OAuth client registration was last handed, compared with this
// build's surface fingerprint (`surface.ts`). A mismatch raises one audit row,
// `client kind=stale`, once per registration per deploy (`tenant.ts`).
//
// The key is the client id, i.e. an account's connector registration, shared by
// claude.ai web, desktop and mobile and by all its conversations. Any
// `initialize` or `tools/list` from it rewrites the record, so the measure
// undercounts conversations still holding an old tool list.

// In the object's key-value storage, so `deleteAll()` takes it and no export
// includes it.
export function surfaceKey(client: string): string {
  return `surface:${client}`;
}

export interface SurfaceMemory {
  /** Only ever the current fingerprint, never a placeholder, or the registration stays mismatched for ever. */
  readonly had: string;
  /** The current fingerprint when `client kind=stale` was last raised; dedupes it per deploy. */
  readonly warned?: string;
}

// Checked, not trusted: an earlier build may have written another shape.
export function surfaceMemoryOf(value: unknown): SurfaceMemory | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const had = (value as { had?: unknown }).had;
  if (typeof had !== 'string' || had === '') return undefined;
  const warned = (value as { warned?: unknown }).warned;
  return typeof warned === 'string' ? { had, warned } : { had };
}

// An uncomputable fingerprint (`null`) or no record is never stale.
export function isStale(record: SurfaceMemory | undefined, current: string | null): boolean {
  return current !== null && record !== undefined && record.had !== current;
}
