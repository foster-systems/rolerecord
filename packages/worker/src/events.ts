// An event that names a person goes into that person's object; one raised before
// a person is known goes to the registry, which refuses a named event. That is
// the deletion promise: every record naming somebody dies with their object.
//
// A client id is recorded only in the shape the library mints: `getClient` sees
// whatever a caller sent, and that is room for an email address.
import type { AuditEvent } from './audit.js';
import { createRegistryObject, createTenantObjects, isTenantId } from './tenants.js';

const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type AuthKind = Extract<AuditEvent, { ev: 'auth' }>['kind'];

export interface AuthDetail {
  /** Decides which object the event lands in. */
  readonly tenantId?: string;
  readonly clientId?: string;
  readonly n?: number;
}

export function authEvent(kind: AuthKind, detail: AuthDetail = {}): AuditEvent {
  return {
    ev: 'auth',
    kind,
    ...(detail.tenantId !== undefined && isTenantId(detail.tenantId)
      ? { person: detail.tenantId }
      : {}),
    ...(detail.clientId !== undefined && CLIENT_ID.test(detail.clientId)
      ? { client: detail.clientId }
      : {}),
    ...(detail.n !== undefined ? { n: detail.n } : {}),
  };
}

// Never throws: a log that can fail an OAuth connection is worse than a lost row.
export async function note(env: Env, kind: AuthKind, detail: AuthDetail = {}): Promise<void> {
  const event = authEvent(kind, detail);
  try {
    if (detail.tenantId !== undefined && isTenantId(detail.tenantId)) {
      await createTenantObjects(env).forTenant(detail.tenantId).recordAuth(event);
      return;
    }
    await createRegistryObject(env).record(event);
  } catch {}
}
