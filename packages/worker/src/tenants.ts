// One Durable Object per person, and the only tenant id guard in the Worker.
// Anything but a lower-case UUID is refused before any object is addressed,
// because an addressed object is an object that exists.
//
// The jurisdiction is part of the address: the same name resolves to a
// different object outside `eu`, so a person's graph cannot be reached elsewhere.
import { REGISTRY_NAME, type Registry } from './registry.js';
import type { Tenant, TenantDeletion } from './tenant.js';

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const JURISDICTION = 'eu';

export function isTenantId(value: string): boolean {
  return TENANT_ID.test(value);
}

export interface TenantObjects {
  /** Throws on an id that is not a tenant id. */
  forTenant(tenantId: string): DurableObjectStub<Tenant>;
  removeTenant(tenantId: string): Promise<TenantDeletion>;
  /** `"eu"`, or `"unrestricted"` where the runtime has no jurisdictions. */
  readonly jurisdiction: string;
  /** Never swallowed: local `workerd` has no jurisdictions, and a deployed fallback must be visible. */
  readonly fallbackReason: string | null;
}

// The guard and the address together, so no entry point has one without the other.
function checked(tenantId: string): string {
  if (!isTenantId(tenantId)) {
    throw new Error(`rolerecord: rejected tenant id ${JSON.stringify(tenantId)}`);
  }
  return tenantId;
}

export interface Placed<T extends Rpc.DurableObjectBranded | undefined> {
  readonly namespace: DurableObjectNamespace<T>;
  readonly jurisdiction: string;
  readonly fallbackReason: string | null;
}

// The registry holds operator-typed labels, so it lives in the EU with the graphs.
export function placeInEu<T extends Rpc.DurableObjectBranded | undefined>(
  namespace: DurableObjectNamespace<T>,
): Placed<T> {
  try {
    return {
      namespace: namespace.jurisdiction(JURISDICTION),
      jurisdiction: JURISDICTION,
      fallbackReason: null,
    };
  } catch (error) {
    return {
      namespace,
      jurisdiction: 'unrestricted',
      fallbackReason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createRegistryObject(env: Env): DurableObjectStub<Registry> {
  const placed = placeInEu(env.REGISTRY);
  return placed.namespace.get(placed.namespace.idFromName(REGISTRY_NAME));
}

export function createTenantObjects(env: Env): TenantObjects {
  const placed = placeInEu(env.TENANT);
  const namespace = placed.namespace;
  const { jurisdiction, fallbackReason } = placed;

  function forTenant(tenantId: string): DurableObjectStub<Tenant> {
    return namespace.get(namespace.idFromName(checked(tenantId)));
  }

  return {
    forTenant,
    // Not `async`: a bad id must throw before a promise exists, so a caller who
    // forgot to await still cannot have addressed anything.
    removeTenant(tenantId: string): Promise<TenantDeletion> {
      return forTenant(tenantId).deleteEverything();
    },
    jurisdiction,
    fallbackReason,
  };
}
