// Operator intake: restores registry rows and whole documents. Re-runs overwrite,
// so a second run repairs. Access codes are stored only as SHA-256, so each
// restored row gets a fresh code, returned once and stored nowhere.
import {
  isReadableVersion,
  PREDATES_PROFILE_DOCUMENT,
  STORED_DOCUMENT_VERSION,
  upgradeDocument,
} from '@graphlog/core';
import { z } from 'zod';
import { newSecret, sha256Hex } from './secrets.js';
import { createRegistryObject, createTenantObjects, isTenantId } from './tenants.js';

const labelSchema = z.string().trim().min(1);

/**
 * A registry row without the code digest. `strictObject` refuses a
 * `codeDigest`: that caller thinks the old code still works and should be told.
 */
export const enrolmentImportSchema = z.strictObject({
  tenantId: z.uuid(),
  label: labelSchema,
  enrolledAt: z.iso.datetime(),
});

export const tenantsImportSchema = z.strictObject({
  tenants: z.array(enrolmentImportSchema).min(1),
});

const recordSchema = z.record(z.string(), z.unknown());

/**
 * The same envelope `dumps.ts` writes to R2, so a restore from a daily copy is
 * this request. `version` is never written; the store keeps its own counter.
 * The record, under `record` or under `document` in files written before, is
 * only checked for being an object; `putDocument` validates its content.
 * `applications`, in older files, is not read.
 */
export const documentImportSchema = z
  .strictObject({
    tenantId: z.uuid(),
    exportedAt: z.iso.datetime().optional(),
    schemaVersion: z.number().int().optional(),
    version: z.number().int().optional(),
    record: recordSchema.optional(),
    document: recordSchema.optional(),
    applications: z.unknown().optional(),
  })
  .refine((file) => (file.record ?? file.document) !== undefined, {
    message: 'the file carries no record',
    path: ['record'],
  });

// Fixed, not taken from the body: a version note is what the person is told changed.
export const INTAKE_NOTE = 'restored by the operator';

export interface IntakeJson {
  (value: unknown, status?: number): Response;
}

/**
 * A career record has no tenant field, so the envelope is the only claim of
 * whose it is. A mismatch is the migration mistake that gives one person
 * another's career.
 */
export function tenantMismatch(
  document: { readonly tenantId: string },
  tenantId: string,
): string | null {
  if (document.tenantId !== tenantId) {
    return `the document says it belongs to ${JSON.stringify(document.tenantId)} and the path says ${JSON.stringify(tenantId)}`;
  }
  return null;
}

// An absent version is accepted; `putDocument` is the check that matters then.
function refuseOldDocument(schemaVersion: number | undefined): string | null {
  if (schemaVersion === undefined || isReadableVersion(schemaVersion)) return null;
  if (schemaVersion > STORED_DOCUMENT_VERSION) {
    return (
      `it was written at schema version ${schemaVersion}, and this build reads version ` +
      `${STORED_DOCUMENT_VERSION}. Upgrade RoleRecord to read it.`
    );
  }
  return PREDATES_PROFILE_DOCUMENT;
}

// A re-run replaces each found row and mints another code; `replaced` says which.
export async function restoreTenants(env: Env, sent: unknown, json: IntakeJson): Promise<Response> {
  const parsed = tenantsImportSchema.safeParse(sent);
  if (!parsed.success) {
    return json({ error: 'the registry document was refused', detail: parsed.error.message }, 400);
  }

  // Refused before anything is written, so the whole body applies or none of it.
  const seen = new Set<string>();
  for (const row of parsed.data.tenants) {
    if (seen.has(row.tenantId)) {
      return json({ error: `the id ${JSON.stringify(row.tenantId)} appears twice` }, 400);
    }
    seen.add(row.tenantId);
  }

  const registry = createRegistryObject(env);
  const restored: {
    tenantId: string;
    label: string;
    enrolledAt: string;
    code: string;
    replaced: boolean;
  }[] = [];
  for (const row of parsed.data.tenants) {
    const code = newSecret('glg_');
    const outcome = await registry.restore({ ...row, codeDigest: await sha256Hex(code) });
    restored.push({ ...outcome.enrolment, code, replaced: outcome.replaced });
  }

  return json({
    restored,
    note:
      'each code is shown once and is never stored - only its SHA-256 is. These are new codes: ' +
      'the codes these people had on the old deployment were never stored anywhere either, so ' +
      'there was nothing to carry across. Send each person their new code with the new URL.',
  });
}

// Every write is a new version, so a re-run adds one; `previousVersion` shows it.
export async function restoreProfileDocument(
  env: Env,
  tenantId: string,
  sent: unknown,
  json: IntakeJson,
): Promise<Response> {
  if (!isTenantId(tenantId)) {
    return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  }
  // Read off the raw body first: an old-schema dump has no record key, and
  // the operator is owed `core`'s sentence, not a Zod message.
  const declared = (sent as Record<string, unknown> | null | undefined)?.['schemaVersion'];
  if (typeof declared === 'number') {
    const stated = refuseOldDocument(declared);
    if (stated !== null) {
      return json({ error: 'the document was refused', detail: stated }, 400);
    }
  }
  const parsed = documentImportSchema.safeParse(sent);
  if (!parsed.success) {
    return json({ error: 'the document was refused', detail: parsed.error.message }, 400);
  }
  // 409, not 400: the document is valid, just for somebody else.
  const mismatch = tenantMismatch(parsed.data, tenantId);
  if (mismatch !== null) {
    return json({ error: `refused a document for another person: ${mismatch}` }, 409);
  }

  const object = createTenantObjects(env).forTenant(tenantId);
  const record = parsed.data.record ?? parsed.data.document;
  const document = typeof declared === 'number' ? upgradeDocument(record, declared) : record;
  const outcome = await object.putDocument(document, INTAKE_NOTE);
  if (!outcome.ok) {
    return json(
      {
        error: 'the document was refused',
        parameter: outcome.parameter,
        detail: outcome.reason,
      },
      400,
    );
  }
  const status = await object.status();
  return json({
    tenantId,
    previousVersion: outcome.previousVersion,
    version: outcome.version,
    schemaVersion: status.schemaVersion,
    counts: status.rows,
    hints: outcome.hints,
    exportedAt: parsed.data.exportedAt ?? null,
  });
}

/**
 * `segments` is the path after `/admin/tenants`. `null` falls through to
 * `restore.ts`, then `admin.ts`'s 404.
 */
export async function handleIntake(
  request: Request,
  env: Env,
  segments: readonly string[],
  json: IntakeJson,
  body: (request: Request) => Promise<unknown>,
): Promise<Response | null> {
  if (segments.length === 0 && request.method === 'POST') {
    return restoreTenants(env, await body(request), json);
  }
  const [tenantId, leaf] = segments;
  if (segments.length === 2 && tenantId !== undefined) {
    if (leaf === 'document' && request.method === 'PUT') {
      return restoreProfileDocument(env, tenantId, await body(request), json);
    }
  }
  return null;
}
