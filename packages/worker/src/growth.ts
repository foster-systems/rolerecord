// Signed up, came back: the dashboard's growth section and its daily totals.
// Counts only; nothing here leaves with an id or a label.
import { createRegistryObject, createTenantObjects } from './tenants.js';
import type { GrowthDay, GrowthTotal } from './registry.js';

// The accounts `docs/hosting/data.md` names as ours.
export const TEST_LABELS: ReadonlySet<string> = new Set(['pot-a', 'pot-b', 'pot-c', 'directory-reviewer', 'agent-test']);

const DAY = 86_400_000;
const LOG_DAYS = 30;
// A week to come back before anyone counts as gone. Past day 29 the log no longer
// holds the whole of the days after sign-up, so "never" stops being knowable.
const SETTLED_FROM = 7;
const SETTLED_TO = 29;

export interface GrowthAccount {
  readonly enrolledAt: string;
  /** UTC days with a tool call, from the log's thirty days. */
  readonly days: readonly string[];
  readonly signIns: number;
}

export interface GrowthSummary {
  readonly accounts: number;
  readonly signedUp30: number;
  readonly monthly: number;
  readonly signIns: number;
  readonly signInAccounts: number;
  /** Signed up 7 to 29 days ago, and no tool call on any later day. */
  readonly neverBack: { readonly n: number; readonly of: number };
  /** Signed up longer ago, and no tool call in the log's thirty days. */
  readonly quiet: { readonly n: number; readonly of: number };
  /** Sign-ups per UTC day, only days with one. */
  readonly signups: readonly { readonly day: string; readonly n: number }[];
  /** Reached day 29 today: the last day each can be told apart, so the running total adds it. */
  readonly settledToday: { readonly n: number; readonly back: number };
}

const dayNumber = (ms: number): number => Math.floor(ms / DAY);
const dayText = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10);

export function summarize(accounts: readonly GrowthAccount[], now: number): GrowthSummary {
  const today = dayNumber(now);
  const rows = accounts.map((account) => {
    const signedUp = dayNumber(Date.parse(account.enrolledAt));
    return { ...account, signedUp, age: today - signedUp, back: account.days.some((day) => day > dayText(signedUp)) };
  });
  const count = (keep: (row: (typeof rows)[number]) => boolean): number => rows.filter(keep).length;
  const signups = new Map<number, number>();
  for (const { signedUp } of rows) signups.set(signedUp, (signups.get(signedUp) ?? 0) + 1);
  const settling = (row: (typeof rows)[number]): boolean => row.age >= SETTLED_FROM && row.age <= SETTLED_TO;
  return {
    accounts: rows.length,
    signedUp30: count((row) => row.age < LOG_DAYS),
    monthly: count((row) => row.days.length > 0),
    signIns: rows.reduce((sum, row) => sum + row.signIns, 0),
    signInAccounts: count((row) => row.signIns > 0),
    neverBack: { n: count((row) => settling(row) && !row.back), of: count(settling) },
    quiet: { n: count((row) => row.age > SETTLED_TO && row.days.length === 0), of: count((row) => row.age > SETTLED_TO) },
    signups: [...signups].sort(([a], [b]) => a - b).map(([day, n]) => ({ day: dayText(day), n })),
    settledToday: { n: count((row) => row.age === SETTLED_TO), back: count((row) => row.age === SETTLED_TO && row.back) },
  };
}

async function read(env: Env, now: number): Promise<GrowthSummary> {
  const since = new Date(now - LOG_DAYS * DAY).toISOString();
  const tenants = createTenantObjects(env);
  const enrolled = await createRegistryObject(env).list();
  const accounts = await Promise.all(
    enrolled
      .filter((one) => !TEST_LABELS.has(one.label))
      .map(async (one) => ({
        enrolledAt: one.enrolledAt,
        ...(await tenants.forTenant(one.tenantId).activity(since)),
      })),
  );
  return summarize(accounts, now);
}

export async function growth(
  env: Env,
  now: number,
): Promise<Omit<GrowthSummary, 'settledToday'> & { history: GrowthDay[]; total: GrowthTotal }> {
  const [{ settledToday: _, ...summary }, { days, total }] = await Promise.all([
    read(env, now),
    createRegistryObject(env).growthHistory(),
  ]);
  return { ...summary, history: days, total };
}

// The log forgets after thirty days; these totals name nobody, so they stay. A run
// that fails loses that day's accounts from the running total: the audit row says so.
export async function recordGrowthDay(env: Env, now: number): Promise<void> {
  const registry = createRegistryObject(env);
  try {
    const summary = await read(env, now);
    await registry.saveGrowthDay(
      { day: dayText(dayNumber(now)), accounts: summary.accounts, monthly: summary.monthly },
      { settled: summary.settledToday.n, cameBack: summary.settledToday.back },
    );
  } catch {
    await registry.record({ ev: 'audit', kind: 'growth_failed' });
  }
}
