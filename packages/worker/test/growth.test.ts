// The dashboard's growth section: counts of who signed up and came back.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import worker from '../src/index.js';
import { recordGrowthDay, summarize, type GrowthAccount } from '../src/growth.js';
import { admin, call, closeClients, connectedPerson, freshRuntime, inRegistry, registryEvents, registryStub } from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

const NOW = Date.parse('2026-11-06T12:00:00Z');
const daysAgo = (n: number): string => new Date(NOW - n * 86_400_000).toISOString();
const dayAgo = (n: number): string => daysAgo(n).slice(0, 10);
const account = (age: number, activeAgo: number[] = [], extra: Partial<GrowthAccount> = {}): GrowthAccount => ({
  enrolledAt: daysAgo(age),
  days: activeAgo.map(dayAgo),
  signIns: 0,
  ...extra,
});

async function runDay(on: typeof env, at: number): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime: at, cron: '0 4 * * *' }), on);
  await waitOnExecutionContext(ctx);
}

describe('the growth summary [story:O4]', () => {
  it('C1497 - never came back counts only accounts 7 to 29 days old with no tool call after their sign-up day', () => {
    const summary = summarize(
      [
        account(6),
        account(7),
        account(7, [7]),
        account(10, [3]),
        account(29),
        account(30),
      ],
      NOW,
    );
    expect(summary.neverBack).toEqual({ n: 3, of: 4 });
  });

  it('C1498 - gone quiet counts older accounts with no tool call in the log, and monthly any account with one', () => {
    const summary = summarize([account(30), account(90), account(90, [2]), account(1, [1]), account(1)], NOW);
    expect(summary.quiet).toEqual({ n: 2, of: 3 });
    expect(summary.monthly).toBe(2);
  });

  it('C1499 - counts sign-ins, sign-ups in thirty days and sign-ups per UTC day', () => {
    const summary = summarize(
      [
        account(0, [], { signIns: 2 }),
        account(4, [], { signIns: 1 }),
        account(5),
        account(4),
        account(29),
        account(30),
      ],
      NOW,
    );
    expect(summary).toMatchObject({ accounts: 6, signedUp30: 5, signIns: 3, signInAccounts: 2 });
    expect(summary.signups).toEqual([
      { day: '2026-10-07', n: 1 },
      { day: '2026-10-08', n: 1 },
      { day: '2026-11-01', n: 1 },
      { day: '2026-11-02', n: 2 },
      { day: '2026-11-06', n: 1 },
    ]);
  });

  it('C1500 - day 29 is settled today, split by whether the account came back', () => {
    const summary = summarize([account(28), account(29), account(29, [4]), account(30)], NOW);
    expect(summary.settledToday).toEqual({ n: 2, back: 1 });
  });
});

describe('the growth route', () => {
  it('C1501 - needs the admin secret, leaves out our test accounts and answers counts that name nobody', async () => {
    const someone = await connectedPerson('Dana Whitfield');
    await someone.client.callTool({ name: 'get_career_record', arguments: {} });
    const quiet = await connectedPerson('Rene Okafor');
    const ours = await connectedPerson('pot-a');
    await ours.client.callTool({ name: 'show_career_record', arguments: {} });

    expect((await call('/admin/growth')).status).toBe(401);
    const response = await admin('/admin/growth');
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const named of ['Dana', 'Rene', 'pot-a', someone.tenantId, quiet.tenantId, ours.tenantId]) {
      expect(text).not.toContain(named);
    }
    expect(JSON.parse(text)).toMatchObject({ accounts: 2, monthly: 1, signIns: 2, signInAccounts: 2, history: [] });
  });

  it('C1502 - the daily run keeps one row a day and one running total with no daily breakdown', async () => {
    const someone = await connectedPerson('Dana Whitfield');
    await someone.client.callTool({ name: 'get_career_record', arguments: {} });
    const today = Date.now();
    const day = (at: number): string => new Date(at).toISOString().slice(0, 10);
    const settle = (back: boolean): Promise<void> =>
      registryStub().saveGrowthDay(
        { day: day(today - 86_400_000), accounts: 1, monthly: 1 },
        { settled: 1, cameBack: back ? 1 : 0 },
      );
    await settle(true);
    await settle(true);
    const quiet = await connectedPerson('Rene Okafor');
    await inRegistry((sql) => {
      const reachedDay29 = new Date(today - 29 * 86_400_000).toISOString();
      for (const id of [someone.tenantId, quiet.tenantId]) sql.exec('update tenant set enrolled_at = ? where id = ?', reachedDay29, id);
    });
    await runDay(env, today);
    await runDay(env, today);
    await runDay(env, today + 86_400_000);

    const body = (await (await admin('/admin/growth')).json()) as { history: { day: string }[]; total: unknown };
    expect(body.history.map((row) => row.day)).toEqual([day(today - 86_400_000), day(today), day(today + 86_400_000)]);
    expect(body.history[1]).toEqual({ day: day(today), accounts: 2, monthly: 1 });
    // One already kept, then two who reached day 29 today: one came back. The next day adds nobody.
    expect(body.total).toEqual({ settled: 3, cameBack: 2 });
    expect(body).not.toHaveProperty('settledToday');
    const columns = await inRegistry((sql) => ({
      days: sql.exec<{ name: string }>("select name from pragma_table_info('growth_day')").toArray().map((row) => row.name),
      total: sql.exec<{ name: string }>("select name from pragma_table_info('growth_total')").toArray().map((row) => row.name),
      rows: sql.exec('select * from growth_total').toArray().length,
    }));
    expect(columns).toEqual({
      days: ['day', 'accounts', 'monthly'],
      total: ['id', 'day', 'settled', 'came_back'],
      rows: 1,
    });
  });

  it('C1507 - a daily run that cannot read an account writes nothing but says so in the log', async () => {
    await connectedPerson('Dana Whitfield');
    const refuse = { getByName: () => { throw new Error('object down'); }, idFromName: () => { throw new Error('object down'); } };
    const tenants = { ...refuse, jurisdiction: () => refuse };
    await recordGrowthDay({ ...env, TENANT: tenants } as unknown as Env, Date.now());
    const { history } = (await (await admin('/admin/growth')).json()) as { history: unknown[] };
    expect(history).toEqual([]);
    expect(await registryEvents()).toContainEqual(expect.objectContaining({ ev: 'audit', kind: 'growth_failed' }));
  });
});
