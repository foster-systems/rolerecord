// One person, deleted everywhere. `POST /admin/delete` and the person's own
// leaving pages (`account.ts`) run this one function.
//
//   - grants: `revokeGrant` also deletes the grant's tokens, so the deletion takes
//     effect now rather than at token expiry. Before the object, so no live token
//     writes into it after it is gone.
//   - object: `Tenant.deleteEverything()` takes a bookmark, then `deleteAll()`.
//   - registry: one row, and that row in each of the registry's daily copies.
//   - dumps: the person's prefix in the bucket.
//   - subscription: a paying one is cancelled first, so nobody pays for a record that is gone.
//
// It runs in the Worker because the object is gone once `deleteEverything()`
// returns, and the bucket is shared.
import { deleteDumps } from './dumps.js';
import { ENDED } from './registry.js';
import { cancelSubscription, hosted, readSubscription } from './stripe.js';
import { createRegistryObject, createTenantObjects } from './tenants.js';
import type { OAuthEnv } from './consent.js';

// The operator's route answers with this verbatim.
export interface PurgeResult {
  readonly tenantId: string;
  readonly object: { readonly bookmark: string | null; readonly removed: { versions: number } };
  readonly registry: { readonly removed: number };
  readonly grants: { readonly revoked: number; readonly error?: string };
  readonly dumps: { readonly removed: number; readonly error?: string } | null;
  /** Registry copies rewritten without the person; `null` where no bucket is bound. */
  readonly registryCopies: { readonly rewritten: number; readonly error?: string } | null;
  /** Set when a paying subscription could not be cancelled: it would charge again. */
  readonly subscription?: { readonly error: string };
}

async function cancelPaying(env: OAuthEnv, tenantId: string): Promise<void> {
  if (!hosted(env)) return;
  const id = await createRegistryObject(env).subscriptionOf(tenantId);
  if (id === null) return;
  try {
    const subscription = await readSubscription(env, id);
    if (subscription !== null && !ENDED.includes(subscription.status)) await cancelSubscription(env, id);
  } catch (error) {
    // The row and its id go with the deletion: the error names the subscription to cancel by hand.
    throw new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// `createTenantObjects` throws on a malformed id. Grants, dumps and copies failures
// are reported, not thrown: rerunning finishes the job, and a refresh for an
// account with no registry row is refused (`oauth.ts`).
export async function purgeTenant(env: OAuthEnv, tenantId: string): Promise<PurgeResult> {
  let revoked = 0;
  let grantsError: string | null = null;
  try {
    revoked = await revokeGrants(env, tenantId);
  } catch (error) {
    grantsError = error instanceof Error ? error.message : String(error);
  }

  let subscriptionError: string | null = null;
  try {
    await cancelPaying(env, tenantId);
  } catch (error) {
    subscriptionError = error instanceof Error ? error.message : String(error);
  }

  const object = await createTenantObjects(env).removeTenant(tenantId);
  const registry = await createRegistryObject(env).remove(tenantId);

  let dumps: number | null = null;
  let dumpsError: string | null = null;
  try {
    dumps = await deleteDumps(env.DUMPS, tenantId);
  } catch (error) {
    dumpsError = error instanceof Error ? error.message : String(error);
  }

  let copies: number | null = null;
  let copiesError: string | null = null;
  try {
    copies = await createRegistryObject(env).forget(tenantId);
  } catch (error) {
    copiesError = error instanceof Error ? error.message : String(error);
  }

  // The person's own events went with their object, so the registry log records
  // the deletion, naming nobody. `purge_failed` makes an unfinished leg visible
  // when the person's page ran it, since nobody sees that page's errors.
  try {
    const registryObject = createRegistryObject(env);
    await registryObject.record({ ev: 'audit', kind: 'purged' });
    if (grantsError !== null || dumpsError !== null || copiesError !== null || subscriptionError !== null) {
      await registryObject.record({ ev: 'audit', kind: 'purge_failed' });
    }
  } catch {
    // A deletion is not failed by the log that watches it.
  }

  return {
    tenantId,
    object: { bookmark: object.bookmark, removed: object.removed },
    registry: { removed: registry ? 1 : 0 },
    grants: { revoked, ...(grantsError === null ? {} : { error: grantsError }) },
    dumps:
      dumps === null && dumpsError === null
        ? null
        : { removed: dumps ?? 0, ...(dumpsError === null ? {} : { error: dumpsError }) },
    registryCopies:
      copies === null && copiesError === null
        ? null
        : { rewritten: copies ?? 0, ...(copiesError === null ? {} : { error: copiesError }) },
    ...(subscriptionError === null ? {} : { subscription: { error: subscriptionError } }),
  };
}

export function purgeFinished(result: PurgeResult): boolean {
  return (
    result.grants.error === undefined &&
    (result.dumps === null || result.dumps.error === undefined) &&
    (result.registryCopies === null || result.registryCopies.error === undefined) &&
    result.subscription === undefined
  );
}

/** Every grant the person holds, with its tokens; their account stays. `POST /admin/signout` and `purgeTenant` run it. */
export async function revokeGrants(env: OAuthEnv, tenantId: string): Promise<number> {
  let revoked = 0;
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_PROVIDER.listUserGrants(tenantId, cursor === undefined ? {} : { cursor });
    for (const grant of page.items) {
      await env.OAUTH_PROVIDER.revokeGrant(grant.id, tenantId);
      revoked += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return revoked;
}
