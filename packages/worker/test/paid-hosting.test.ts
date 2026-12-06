// The registry's guards around paid hosting that no story names: two
// subscriptions on one account, the daily run's Stripe re-check, and accounts
// made while payments were off.
import { beforeEach, describe, expect, it } from 'vitest';
import { purgeFinished, type PurgeResult } from '../src/purge.js';
import { TRIAL_MS } from '../src/registry.js';
import { freshRuntime, registryStub, uuid } from './harness.js';

beforeEach(freshRuntime);

const DAY = 86_400_000;
const NOW = 1_780_000_000_000;
const YEAR = 365 * DAY;

async function account(n: number, accessUntil?: number): Promise<string> {
  const tenantId = uuid(n);
  await registryStub().enrol({
    tenantId,
    label: `paid-${String(n)}`,
    codeDigest: `digest-${String(n)}`,
    enrolledAt: new Date(NOW).toISOString(),
    ...(accessUntil === undefined ? {} : { accessUntil }),
  });
  return tenantId;
}

const sub = (id: string, periodEnd: number, renews = true) => ({ id, status: 'active', periodEnd, renews });

describe('paid hosting guards', () => {
  it('C1843 - an account made while payments were off has full access once they are on', async () => {
    const tenantId = await account(1);
    expect((await registryStub().access(tenantId, NOW + 60 * DAY, true))?.kind).toBe('full');
    const { notices, deletions } = await registryStub().accessDay(NOW + 60 * DAY, true);
    expect(notices).toEqual([]);
    expect(deletions).toEqual([]);
  });

  it('C1844 - of two paying subscriptions the one paid further is kept, and the other cancelled while it renews', async () => {
    const tenantId = await account(2, NOW + TRIAL_MS);
    const registry = registryStub();
    expect(await registry.applySubscription(tenantId, sub('sub_a', NOW + YEAR), NOW)).toMatchObject({ cancel: null });

    // A second checkout, paid a little later: it wins and the first is cancelled.
    expect(await registry.applySubscription(tenantId, sub('sub_b', NOW + YEAR + DAY), NOW)).toMatchObject({ cancel: 'sub_a' });
    // A late event for the first changes nothing and names it again for cancelling.
    expect(await registry.applySubscription(tenantId, sub('sub_a', NOW + YEAR), NOW)).toEqual({ confirm: null, cancel: 'sub_a' });
    expect(await registry.subscriptionOf(tenantId)).toBe('sub_b');
    expect(await registry.access(tenantId, NOW, true)).toMatchObject({ kind: 'paid', until: NOW + YEAR + DAY, renews: true });
    // Its cancellation leaves the account's own subscription alone.
    await registry.applySubscription(tenantId, { ...sub('sub_a', NOW + YEAR), status: 'canceled' }, NOW);
    expect((await registry.access(tenantId, NOW, true))?.kind).toBe('paid');
  });

  it('C1845 - paying again in a year that will not renew starts the new year and cancels nothing', async () => {
    const tenantId = await account(3, NOW + TRIAL_MS);
    const registry = registryStub();
    await registry.applySubscription(tenantId, sub('sub_a', NOW + YEAR, false), NOW);
    expect(await registry.applySubscription(tenantId, sub('sub_b', NOW + 2 * YEAR), NOW + YEAR - DAY)).toMatchObject({ cancel: null });
    expect(await registry.access(tenantId, NOW + YEAR + 10 * DAY, true)).toMatchObject({ kind: 'paid', renews: true });
  });

  it('C1846 - the daily run re-checks subscriptions about to end or be deleted, never a trial', async () => {
    const trial = await account(4, NOW + TRIAL_MS);
    const paying = await account(5, NOW + TRIAL_MS);
    const registry = registryStub();
    await registry.applySubscription(paying, sub('sub_p', NOW + YEAR), NOW);

    expect(await registry.subscriptionsToCheck(NOW + YEAR - DAY)).toEqual([]);
    expect(await registry.subscriptionsToCheck(NOW + YEAR)).toEqual([{ tenantId: paying, subId: 'sub_p' }]);
    // A renewal read back in time keeps the account out of the run.
    await registry.applySubscription(paying, sub('sub_p', NOW + 2 * YEAR), NOW + YEAR);
    expect(await registry.subscriptionsToCheck(NOW + YEAR + 3 * DAY)).toEqual([]);
    expect((await registry.access(trial, NOW + YEAR, true))?.kind).toBe('read-only');
  });

  it('C1847 - a deletion that could not cancel a paying subscription is unfinished', () => {
    const done: PurgeResult = {
      tenantId: uuid(6),
      object: { bookmark: null, removed: { versions: 0 } },
      registry: { removed: 1 },
      grants: { revoked: 0 },
      dumps: null,
      registryCopies: null,
    };
    expect(purgeFinished(done)).toBe(true);
    expect(purgeFinished({ ...done, subscription: { error: 'stripe 503' } })).toBe(false);
  });
});
