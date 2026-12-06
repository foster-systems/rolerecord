// The daily disaster copies in EU R2, each written by its object's own alarm:
// Durable Objects cannot be listed, so there is no central job. Deletion is in `purge.ts`.
//
// - A person's document (`tenant.ts`): `tenants/<tenantId>/<YYYY-MM-DD>.json`.
// - The registry's accounts (`registry.ts`): `registry/<YYYY-MM-DD>.json`.
//
// One object per day: a second dump that day replaces the first, so bucket size
// follows retention, not wake frequency. Point-in-time recovery, not these
// copies, is the history. `wrangler r2 object get` reads local storage unless given `--remote`.
import type { ExportDocument } from '@graphlog/core';

// A fixed off-peak slot, so the dump key is the day and a second run that day replaces.
export const DUMP_HOUR_UTC = 3;

/** As `r2-lifecycle.json`, which counts from the upload; `registry.ts` also counts by the key's day. */
export const KEPT_COPY_DAYS = 7;

export function nextDumpAt(now: number): number {
  const at = new Date(now);
  at.setUTCHours(DUMP_HOUR_UTC, 0, 0, 0);
  if (at.getTime() <= now) at.setUTCDate(at.getUTCDate() + 1);
  return at.getTime();
}

export const REGISTRY_PREFIX = 'registry/';

export function registryCopyKey(at: Date): string {
  return `${REGISTRY_PREFIX}${dumpDay(at)}.json`;
}

// One prefix per person, so a deletion is a prefix scan.
export function dumpPrefix(tenantId: string): string {
  return `tenants/${tenantId}/`;
}

// UTC.
export function dumpDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

export function dumpKey(tenantId: string, at: Date): string {
  return `${dumpPrefix(tenantId)}${dumpDay(at)}.json`;
}

// `core`'s export envelope plus the store's write counter. One shape for the
// person's export, the daily copy and the intake, so restoring from either is the
// same request. Intake reads `version` and never writes it.
export interface DumpDocument extends ExportDocument {
  readonly version: number;
}

export interface DumpResult {
  readonly tenantId: string;
  readonly key: string | null;
  readonly bytes: number;
  readonly ms: number;
  /** `"empty"`: nothing stored; `"unconfigured"`: no bucket bound. */
  readonly outcome: 'written' | 'empty' | 'unconfigured';
}

export interface DumpListing {
  readonly key: string;
  readonly size: number;
  readonly uploaded: string;
}

export function listDumps(bucket: R2Bucket | undefined, tenantId: string): Promise<DumpListing[]> {
  return listPrefix(bucket, dumpPrefix(tenantId));
}

export async function listPrefix(bucket: R2Bucket | undefined, prefix: string): Promise<DumpListing[]> {
  if (bucket === undefined) return [];
  const out: DumpListing[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const object of page.objects) {
      out.push({ key: object.key, size: object.size, uploaded: object.uploaded.toISOString() });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// `null` where no bucket is bound: "nowhere to look" is not "there were none".
export async function deleteDumps(
  bucket: R2Bucket | undefined,
  tenantId: string,
): Promise<number | null> {
  if (bucket === undefined) return null;
  const keys = (await listDumps(bucket, tenantId)).map((one) => one.key);
  // R2 `delete` takes up to 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) {
    await bucket.delete(keys.slice(i, i + 1000));
  }
  return keys.length;
}
