// The `Registry` Durable Object: one instance per deployment, the list of who is
// enrolled (Durable Objects cannot be listed), the address each account signs in
// with, the audit log for events before a person is known, and pending
// authorizations so wrong codes can be counted. Its daily copy is in R2.
//
// An access code is never stored, only its SHA-256 digest, and lookups compare
// every row in constant time with no early exit. The sign-in methods read no
// clock: `now` arrives with every call that needs one.
import { DurableObject } from 'cloudflare:workers';
import {
  createAuditTable,
  createObjectAuditLog,
  type AuditEvent,
  type AuditRecord,
  type ObjectAuditLog,
} from './audit.js';
import {
  dumpDay,
  KEPT_COPY_DAYS,
  listPrefix,
  nextDumpAt,
  registryCopyKey,
  REGISTRY_PREFIX,
  type DumpListing,
} from './dumps.js';
import { digestsMatch } from './secrets.js';
import { CODE_ATTEMPTS, hmacHex, normaliseAddress, type CodeMailPurpose } from './signin.js';

/** A name, not a unique id, so every isolate finds the same instance. */
export const REGISTRY_NAME = 'registry';

/** What an operator's list shows. Never the code digest, the address or its hash. */
export interface Enrolment {
  readonly tenantId: string;
  readonly label: string;
  readonly enrolledAt: string;
}

export interface GrowthDay {
  readonly day: string;
  readonly accounts: number;
  readonly monthly: number;
}

/** Accounts that reached day 29 since daily totals began, and how many of them had come back. */
export interface GrowthTotal {
  readonly settled: number;
  readonly cameBack: number;
}

export interface EnrolmentRow extends Enrolment {
  readonly codeDigest: string;
  /** The trial's end (H1); absent where payments are off, which is full access for good. */
  readonly accessUntil?: number;
}

export interface RegistryStatus {
  readonly jurisdiction: string | null;
  readonly enrolled: number;
  readonly withEmail: number;
  /** Rows found only by `EMAIL_HASH_KEY` until their person proves the address again. */
  readonly hashOnly: number;
  readonly pending: number;
  readonly auditEvents: number;
}

/** The registry's daily copy: every account row, all columns, as stored. */
export interface RegistryCopy {
  readonly exportedAt: string;
  readonly tenants: readonly Record<string, SqlStorageValue>[];
}

export interface RegistryCopyResult {
  readonly key: string | null;
  readonly bytes: number;
  /** Copies older than `KEPT_COPY_DAYS`, by the key's day, deleted on the way. */
  readonly expired: number;
  readonly outcome: 'written' | 'unconfigured';
}

/**
 * `retry` and `exhausted` look the same to the browser but differ here, so the
 * log can say somebody is guessing an access code.
 */
export type ConsentOutcome =
  | { readonly kind: 'granted'; readonly tenantId: string; readonly request: string }
  | { readonly kind: 'retry'; readonly attempts: number }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'expired' };

export type EmailOutcome =
  | {
      readonly kind: 'granted';
      readonly tenantId: string;
      readonly request: string;
      /** `signed_up` minted the row, `linked` attached the address to an access-code account. */
      readonly how: 'signed_up' | 'returning' | 'linked';
    }
  | { readonly kind: 'retry'; readonly attempts: number }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'expired' };

/** The row `checkEmailCode` inserts if the address is new. */
export interface NewTenant {
  readonly tenantId: string;
  readonly label: string;
  /**
   * `code_digest` is `not null unique`; a self-signed-up account has no access
   * code, so this is random bytes with no known preimage and can never match.
   */
  readonly codeDigest: string;
  readonly enrolledAt: string;
  /** As on `EnrolmentRow`. */
  readonly accessUntil?: number;
}

/**
 * `tenantId` is `null` when the verified address has no account. The delete
 * leg's pages look the same either way.
 */
export type LegOutcome =
  | { readonly kind: 'ready'; readonly tenantId: string | null }
  | { readonly kind: 'retry'; readonly attempts: number }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'expired' };

/**
 * The account pages that prove an address with a code: deleting the account,
 * paying for hosting and withdrawing from it. Their pending rows carry the leg
 * while the code is pending and `<leg>:confirm` on the last step; `pay:link`
 * is a pay link a mail or a tool answer gives. Every method checks the marker
 * it expects, so one flow's id never reaches another or `JSON.parse`.
 */
export type Leg = 'delete' | 'pay' | 'withdraw';
const LEGS: readonly string[] = ['delete', 'pay', 'withdraw'] satisfies readonly Leg[];
const confirmOf = (leg: Leg): string => `${leg}:confirm`;
const PAY_LINK = 'pay:link';
const LEG_MARKERS: readonly string[] = [...LEGS, ...LEGS.map((leg) => `${leg}:confirm`), PAY_LINK];

const DAY = 86_400_000;
/** `rolerecord/hosting.md` H1: the first sign-in starts a trial this long. */
export const TRIAL_MS = 14 * DAY;
/** H4: read-only this long after access ends, then deleted. */
export const READ_ONLY_MS = 30 * DAY;
/** H6: a revoked voucher keeps access this long, the Terms' notice. */
export const VOUCHER_NOTICE_MS = 30 * DAY;
/** A renewing subscription past its period end keeps access this long for Stripe's renewal to arrive. */
export const RENEWAL_GRACE_MS = 2 * DAY;
/** H2: payment mails this many days before access ends, in order. */
export const NOTICE_DAYS = [7, 4, 1] as const;
/** Stripe statuses that keep access: `past_due` while Stripe retries the renewal (H3.4). */
export const PAYING: readonly string[] = ['active', 'trialing', 'past_due'];
export const ENDED: readonly string[] = ['canceled', 'unpaid', 'incomplete_expired'];

/** A revoked voucher: where its notice goes, and when it ends; `until` is null on a server with no payments. */
export interface VoucherRevoked {
  readonly email: string | null;
  readonly until: number | null;
}

/** What an account may do now. `full`: a voucher, or a server with no payments; `trial`: the trial, or a revoked voucher's notice. */
export interface Access {
  readonly kind: 'full' | 'trial' | 'paid' | 'read-only';
  /** When access ends (`trial`, `paid`) or ended (`read-only`); ms. */
  readonly until: number | null;
  readonly renews: boolean;
  /** `read-only` only; ms. */
  readonly deleteAt: number | null;
  /** The account has an address; one without gets its pay link with a key in it (H2). */
  readonly hasEmail: boolean;
}

/** A subscription as Stripe holds it, read by `stripe.ts`. */
export interface Subscription {
  readonly id: string;
  readonly status: string;
  /** The end of the paid period; ms. */
  readonly periodEnd: number;
  readonly renews: boolean;
  /** Ended and refunded in full: a withdrawal, which also ends a revoked voucher's notice. Read only during one. */
  readonly refunded?: boolean;
}

export interface AccessNotice {
  readonly tenantId: string;
  readonly email: string;
  /** 1, 2 or 3: the index into `NOTICE_DAYS`, plus one. */
  readonly stage: number;
  readonly until: number;
}

/** Milliseconds. */
export const PENDING_TTL = 300_000;
/** Wrong codes against one pending authorization before it is dead. */
export const MAX_ATTEMPTS = 5;
/** Code mails one address gets per UTC day, whatever the flow: bounds guessing to fifty tries a day. */
export const CODES_PER_DAY = 10;

/** Constant, never derived from the address, so the operator's list never shows one. */
export const EMAIL_LABEL = 'email';

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// Access (`rolerecord/hosting.md`): `access_until` ends the trial or the paid
// year; `voucher_until` ends a revoked voucher; `read_only_since` is set when access ends unpaid; `notice_stage` counts
// the payment mails sent for this `access_until`; `confirmed_sub` is the
// subscription whose confirmation mail went out.
const ACCESS_COLUMNS: { column: string; declaration: string }[] = [
  { column: 'access_until', declaration: 'integer' },
  { column: 'voucher', declaration: 'integer not null default 0' },
  { column: 'voucher_until', declaration: 'integer' },
  { column: 'read_only_since', declaration: 'integer' },
  { column: 'renews', declaration: 'integer not null default 0' },
  { column: 'sub_id', declaration: 'text' },
  { column: 'notice_stage', declaration: 'integer not null default 0' },
  { column: 'confirmed_sub', declaration: 'text' },
];

const TABLES = [
  `create table if not exists tenant (
     id text primary key,
     label text not null,
     code_digest text not null unique,
     enrolled_at text not null,
     email_hash text,
     email text,
     ${ACCESS_COLUMNS.map((one) => `${one.column} ${one.declaration}`).join(',\n     ')}
   )`,
  // `key` is the SHA-256 of the pending id the browser holds, not the id itself.
  `create table if not exists pending (
     key text primary key,
     request text not null,
     expires_at integer not null,
     attempts integer not null,
     email_hash text,
     code_digest text,
     code_expires_at integer,
     code_attempts integer not null default 0,
     tenant_id text,
     email text
   )`,
  // Code mails per address per UTC day, keyed by the address's SHA-256; deleted the next day.
  `create table if not exists code_budget (
     digest text not null,
     day text not null,
     sent integer not null,
     primary key (digest, day)
   )`,
  // Totals that name nobody (`growth.ts`): one row per UTC day, and one running
  // total with no daily breakdown, which could be matched to a sign-up date.
  `create table if not exists growth_day (
     day text primary key,
     accounts integer not null,
     monthly integer not null
   )`,
  `create table if not exists growth_total (
     id integer primary key check (id = 1),
     day text not null,
     settled integer not null,
     came_back integer not null
   )`,
];

// Tables and columns nothing reads any more, dropped on wake.
const DROPPED_TABLES = ['free_code'];
const DROPPED_COLUMNS = [
  ...[
    'free_warned',
    'free_year',
    'free',
    'subscription',
    'sub_status',
    'paid_until',
    'confirmed',
    'lapsed_at',
    'notices',
    'free_until',
    'price_amount',
    'price_currency',
    'price_interval',
    'ends_at',
    'trial',
    'trial_warned',
    'no_statistics',
  ].map((column) => ({ table: 'tenant', column })),
  { table: 'pending', column: 'free_digest' },
  { table: 'growth_day', column: 'paying' },
  { table: 'growth_day', column: 'free_week' },
];
/** Pending rows of the payment pages, which no route serves. */
const DROPPED_MARKERS = ['subscribe', 'subscribe:confirm', 'subscribe:link'];

// `create table if not exists` does not widen an existing table, so columns
// added later are added on wake. `addColumn` is idempotent.
const ADDED_COLUMNS: { table: string; column: string; declaration: string }[] = [
  { table: 'tenant', column: 'email_hash', declaration: 'text' },
  { table: 'tenant', column: 'email', declaration: 'text' },
  { table: 'pending', column: 'email_hash', declaration: 'text' },
  { table: 'pending', column: 'code_digest', declaration: 'text' },
  { table: 'pending', column: 'code_expires_at', declaration: 'integer' },
  { table: 'pending', column: 'code_attempts', declaration: 'integer not null default 0' },
  { table: 'pending', column: 'tenant_id', declaration: 'text' },
  { table: 'pending', column: 'email', declaration: 'text' },
  ...ACCESS_COLUMNS.map((one) => ({ table: 'tenant', ...one })),
];

// SQLite refuses `unique` on an added column; a unique index is the same
// constraint and admits any number of nulls. After `moveOntoAddresses`, so no
// two rows hold one address when it is made.
const INDEXES = [
  'create unique index if not exists tenant_email_hash on tenant (email_hash)',
  'create unique index if not exists tenant_email on tenant (email)',
  'create index if not exists pending_expires on pending (expires_at)',
];

/**
 * A row holds its address or its hash, never both. A row that has both keeps
 * the address when it hashes to the row's hash; otherwise the
 * hash is what finds the account and the address was only for notices, so the
 * address goes. Without the key nothing can be compared, so only an address on
 * two rows goes from the rows that still have a hash. Idempotent, on every wake.
 */
async function moveOntoAddresses(sql: SqlStorage, key: string): Promise<void> {
  if (key !== '') {
    const both = sql
      .exec<{ id: string; email: string; email_hash: string }>(
        'select id, email, email_hash from tenant where email is not null and email_hash is not null',
      )
      .toArray();
    for (const row of both) {
      const matches = (await hmacHex(key, normaliseAddress(row.email))) === row.email_hash;
      sql.exec(
        `update tenant set ${matches ? 'email_hash' : 'email'} = null where id = ?`,
        row.id,
      );
    }
  }
  sql.exec(
    `update tenant set email = null
      where email_hash is not null
        and email in (select email from tenant where email is not null group by email having count(*) > 1)`,
  );
}

/** `select * ... limit 0` instead of a pragma, so nothing depends on which pragmas a DO permits. */
function columnsOf(sql: SqlStorage, table: string): readonly string[] {
  return sql.exec(`select * from ${table} limit 0`).columnNames;
}

function addColumn(sql: SqlStorage, table: string, column: string, declaration: string): void {
  if (!columnsOf(sql, table).includes(column)) sql.exec(`alter table ${table} add column ${column} ${declaration}`);
}

interface TenantRow {
  readonly id: string;
  readonly label: string;
  readonly code_digest: string;
  readonly enrolled_at: string;
  readonly [column: string]: SqlStorageValue;
}

interface AccessRow {
  readonly email: string | null;
  readonly access_until: number | null;
  readonly voucher: number;
  readonly voucher_until: number | null;
  readonly read_only_since: number | null;
  readonly renews: number;
  readonly sub_id: string | null;
  readonly confirmed_sub: string | null;
  readonly [column: string]: SqlStorageValue;
}

function accessOf(row: AccessRow, now: number, hosted: boolean): Access {
  const hasEmail = row.email !== null;
  if (hosted && row.voucher === 1 && row.voucher_until !== null) {
    // A revoked voucher's notice: free until then, unless paid at least as far; past it, as the daily run leaves it.
    const after = { ...row, voucher: 0, voucher_until: null };
    if (now >= row.voucher_until) {
      return accessOf({ ...after, access_until: Math.max(row.access_until ?? 0, row.voucher_until) }, now, true);
    }
    const paid = accessOf(after, now, true);
    const paysOn = paid.kind === 'paid' && (paid.renews || (paid.until ?? 0) >= row.voucher_until);
    return paysOn ? paid : { kind: 'trial', until: row.voucher_until, renews: false, deleteAt: null, hasEmail };
  }
  if (!hosted || row.voucher === 1 || row.access_until === null) {
    return { kind: 'full', until: null, renews: false, deleteAt: null, hasEmail };
  }
  const renews = row.renews === 1;
  const ended = row.read_only_since ?? (!renews && now >= row.access_until ? row.access_until : null);
  if (ended !== null) return { kind: 'read-only', until: ended, renews: false, deleteAt: ended + READ_ONLY_MS, hasEmail };
  return { kind: row.sub_id === null ? 'trial' : 'paid', until: row.access_until, renews, deleteAt: null, hasEmail };
}

interface PendingRow {
  readonly request: string;
  readonly expires_at: number;
  readonly attempts: number;
  readonly email_hash: string | null;
  readonly code_digest: string | null;
  readonly code_expires_at: number | null;
  readonly code_attempts: number;
  readonly tenant_id: string | null;
  readonly email: string | null;
  readonly [column: string]: SqlStorageValue;
}

const ENROLMENT_COLUMNS = 'id, label, enrolled_at';

function toEnrolment(row: TenantRow): Enrolment {
  return { tenantId: row.id, label: row.label, enrolledAt: row.enrolled_at };
}

/**
 * Consent-leg methods answer `expired` for a leg row (delete, pay, withdraw) and leave it alone, so
 * posting one flow's id to the other's route cannot end the flow it belongs to.
 */
function notSignIn(row: PendingRow): boolean {
  return LEG_MARKERS.includes(row.request);
}

async function readCopy(bucket: R2Bucket, key: string): Promise<RegistryCopy | null> {
  const object = await bucket.get(key);
  if (object === null) return null;
  const parsed = (await object.json()) as Partial<RegistryCopy>;
  if (!Array.isArray(parsed.tenants) || typeof parsed.exportedAt !== 'string') {
    throw new Error(`rolerecord: ${key} is not a registry copy.`);
  }
  return parsed as RegistryCopy;
}

export class Registry extends DurableObject<Env> {
  private log: ObjectAuditLog | undefined;
  private copying: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const statement of TABLES) ctx.storage.sql.exec(statement);
      // H6.3: every account that exists when paid hosting starts gets a voucher.
      const paidHostingStarts = !columnsOf(ctx.storage.sql, 'tenant').includes('voucher');
      // Before the indexes, which name an added column.
      for (const one of ADDED_COLUMNS) addColumn(ctx.storage.sql, one.table, one.column, one.declaration);
      if (paidHostingStarts) ctx.storage.sql.exec('update tenant set voucher = 1');
      for (const table of DROPPED_TABLES) ctx.storage.sql.exec(`drop table if exists ${table}`);
      for (const one of DROPPED_COLUMNS) {
        if (columnsOf(ctx.storage.sql, one.table).includes(one.column)) {
          ctx.storage.sql.exec(`alter table ${one.table} drop column ${one.column}`);
        }
      }
      ctx.storage.sql.exec(
        `delete from pending where request in (${DROPPED_MARKERS.map(() => '?').join(', ')})`,
        ...DROPPED_MARKERS,
      );
      await moveOntoAddresses(ctx.storage.sql, env.EMAIL_HASH_KEY ?? '');
      for (const statement of INDEXES) ctx.storage.sql.exec(statement);
      createAuditTable(ctx);
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(nextDumpAt(Date.now()));
    });
  }

  /**
   * `tenantId: null` refuses any event naming a person, so this shared table
   * never holds a record a person's deletion would fail to remove.
   */
  private get audit(): ObjectAuditLog {
    this.log ??= createObjectAuditLog(this.ctx, { tenantId: null, now: () => Date.now() });
    return this.log;
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  // --- enrolment -----------------------------------------------------------

  /** Throws on a duplicate id or digest rather than creating a second row. */
  async enrol(row: EnrolmentRow): Promise<Enrolment> {
    this.sql.exec(
      'insert into tenant (id, label, code_digest, enrolled_at, access_until) values (?, ?, ?, ?, ?)',
      row.tenantId,
      row.label,
      row.codeDigest,
      row.enrolledAt,
      row.accessUntil ?? null,
    );
    return { tenantId: row.tenantId, label: row.label, enrolledAt: row.enrolledAt };
  }

  /** An upsert, unlike `enrol`, so a half-failed migration can be rerun. */
  async restore(row: EnrolmentRow): Promise<{ enrolment: Enrolment; replaced: boolean }> {
    const replaced =
      this.sql.exec('select 1 from tenant where id = ?', row.tenantId).toArray().length > 0;
    this.sql.exec(
      `insert into tenant (id, label, code_digest, enrolled_at) values (?, ?, ?, ?)
       on conflict(id) do update set label = excluded.label,
                                     code_digest = excluded.code_digest,
                                     enrolled_at = excluded.enrolled_at`,
      row.tenantId,
      row.label,
      row.codeDigest,
      row.enrolledAt,
    );
    const stored = this.sql
      .exec<TenantRow>(`select ${ENROLMENT_COLUMNS} from tenant where id = ?`, row.tenantId)
      .one();
    return { enrolment: toEnrolment(stored), replaced };
  }

  async list(): Promise<Enrolment[]> {
    return this.sql
      .exec<TenantRow>(`select ${ENROLMENT_COLUMNS} from tenant order by rowid`)
      .toArray()
      .map(toEnrolment);
  }

  /** A second run on one day replaces its row and adds nothing to the running total. */
  async saveGrowthDay(day: GrowthDay, total: GrowthTotal): Promise<void> {
    this.sql.exec(
      'insert or replace into growth_day (day, accounts, monthly) values (?, ?, ?)',
      day.day,
      day.accounts,
      day.monthly,
    );
    this.sql.exec(
      `insert into growth_total (id, day, settled, came_back) values (1, ?, ?, ?)
       on conflict (id) do update set day = excluded.day,
                                      settled = settled + excluded.settled,
                                      came_back = came_back + excluded.came_back
       where day < excluded.day`,
      day.day,
      total.settled,
      total.cameBack,
    );
  }

  async growthHistory(): Promise<{ days: GrowthDay[]; total: GrowthTotal }> {
    const days = this.sql
      .exec<{ day: string; accounts: number; monthly: number }>('select day, accounts, monthly from growth_day order by day')
      .toArray()
      .map((row) => ({ day: row.day, accounts: row.accounts, monthly: row.monthly }));
    const total = this.sql
      .exec<{ settled: number; came_back: number }>('select settled, came_back from growth_total')
      .toArray()[0];
    return { days, total: { settled: total?.settled ?? 0, cameBack: total?.came_back ?? 0 } };
  }

  async get(tenantId: string): Promise<Enrolment | null> {
    const rows = this.sql
      .exec<TenantRow>(`select ${ENROLMENT_COLUMNS} from tenant where id = ?`, tenantId)
      .toArray();
    return rows[0] === undefined ? null : toEnrolment(rows[0]);
  }

  /** A wrong access code: one of the pending authorization's `attempts`. */
  private wrongTry(
    key: string,
    record: PendingRow,
  ): { kind: 'retry'; attempts: number } | { kind: 'exhausted' } {
    const attempts = record.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      this.sql.exec('delete from pending where key = ?', key);
      return { kind: 'exhausted' };
    }
    this.sql.exec('update pending set attempts = ? where key = ?', attempts, key);
    return { kind: 'retry', attempts };
  }

  /** Takes any attempt naming the account or its address, so nothing here names the person after. */
  async remove(tenantId: string): Promise<boolean> {
    return this.removeRows(tenantId);
  }

  private removeRows(tenantId: string): boolean {
    this.sql.exec(
      `delete from pending
        where tenant_id = ?1
           or email = (select email from tenant where id = ?1)
           or email_hash = (select email_hash from tenant where id = ?1)`,
      tenantId,
    );
    return this.sql.exec('delete from tenant where id = ?', tenantId).rowsWritten > 0;
  }

  // --- the browser leg -----------------------------------------------------

  /** Expired rows are swept here on the way in, and by the daily alarm. */
  async beginAuthorization(key: string, request: string, expiresAt: number, now: number): Promise<void> {
    this.sql.exec('delete from pending where expires_at <= ?', now);
    this.sql.exec(
      `insert into pending (key, request, expires_at, attempts) values (?, ?, ?, 0)
       on conflict(key) do update set request = excluded.request,
                                      expires_at = excluded.expires_at,
                                      attempts = 0`,
      key,
      request,
      expiresAt,
    );
  }

  /**
   * No `await` in this method: the input gate makes the read, count and write
   * indivisible, so two browsers posting one pending id cannot interleave. The
   * code is compared against every digest with no early exit.
   */
  async consent(key: string, codeDigest: string, now: number): Promise<ConsentOutcome> {
    const record = this.pendingRow(key);
    if (record !== undefined && notSignIn(record)) return { kind: 'expired' };
    if (record === undefined || record.expires_at <= now) {
      if (record !== undefined) this.sql.exec('delete from pending where key = ?', key);
      return { kind: 'expired' };
    }

    let matched: TenantRow | null = null;
    for (const tenant of this.sql
      .exec<TenantRow>('select id, label, code_digest, enrolled_at from tenant')
      .toArray()) {
      if (digestsMatch(codeDigest, tenant.code_digest)) matched = tenant;
    }

    if (matched === null) return this.wrongTry(key, record);

    // Spent whether or not the redirect reaches the browser.
    this.sql.exec('delete from pending where key = ?', key);
    return { kind: 'granted', tenantId: matched.id, request: record.request };
  }

  // --- the email-code leg --------------------------------------------------

  /**
   * Only the code's digest is stored, beside the address it went to and, for
   * rows not yet moved off their hash, the address's keyed hash. A second
   * request replaces the first code and resets the count, so two codes are
   * never valid at once. No `await`: the day's budget is read and spent in one
   * step, and only for a live pending row, so made-up ids spend nothing.
   * Answers what the code does, for the mail to say; a confirm step takes no code.
   */
  async beginEmailCode(
    key: string,
    email: string,
    emailHash: string | null,
    codeDigest: string,
    codeExpiresAt: number,
    now: number,
    budgetDigest: string,
  ): Promise<CodeMailPurpose | 'expired' | 'limited'> {
    const record = this.pendingRow(key);
    if (record !== undefined && notSignIn(record) && !LEGS.includes(record.request)) return 'expired';
    if (record === undefined || record.expires_at <= now) {
      if (record !== undefined) this.sql.exec('delete from pending where key = ?', key);
      return 'expired';
    }
    const today = utcDay(now);
    this.sql.exec('delete from code_budget where day < ?', today);
    const sent =
      this.sql
        .exec<{ sent: number }>('select sent from code_budget where digest = ? and day = ?', budgetDigest, today)
        .toArray()[0]?.sent ?? 0;
    if (sent >= CODES_PER_DAY) return 'limited';
    this.sql.exec(
      `insert into code_budget (digest, day, sent) values (?, ?, 1)
       on conflict(digest, day) do update set sent = sent + 1`,
      budgetDigest,
      today,
    );
    this.sql.exec(
      `update pending set email = ?, email_hash = ?, code_digest = ?, code_expires_at = ?, expires_at = ?, code_attempts = 0
       where key = ?`,
      email,
      emailHash,
      codeDigest,
      codeExpiresAt,
      codeExpiresAt,
      key,
    );
    if (LEGS.includes(record.request)) return record.request as Leg;
    return record.tenant_id === null ? 'sign-in' : 'link';
  }

  /** Clears an address's code budget, by the digest `beginEmailCode` keys it on. */
  async resetCodes(budgetDigest: string): Promise<boolean> {
    return this.sql.exec('delete from code_budget where digest = ?', budgetDigest).rowsWritten > 0;
  }

  /**
   * No `await`, as in `consent()`. Grants by linking (row carries `tenant_id`),
   * returning (the address, or its hash, already on a row) or signing up
   * (minted from `newTenant`).
   */
  async checkEmailCode(key: string, codeDigest: string, now: number, newTenant: NewTenant): Promise<EmailOutcome> {
    const record = this.pendingRow(key);
    if (record !== undefined && notSignIn(record)) return { kind: 'expired' };
    if (
      record === undefined ||
      record.expires_at <= now ||
      record.code_digest === null ||
      record.code_expires_at === null ||
      record.code_expires_at <= now ||
      record.email === null
    ) {
      if (record !== undefined) this.sql.exec('delete from pending where key = ?', key);
      return { kind: 'expired' };
    }

    if (!digestsMatch(codeDigest, record.code_digest)) {
      const attempts = record.code_attempts + 1;
      if (attempts >= CODE_ATTEMPTS) {
        this.sql.exec('delete from pending where key = ?', key);
        return { kind: 'exhausted' };
      }
      this.sql.exec('update pending set code_attempts = ? where key = ?', attempts, key);
      return { kind: 'retry', attempts };
    }

    this.sql.exec('delete from pending where key = ?', key);
    const granted = this.grantByEmail(record, record.email, newTenant);
    return { kind: 'granted', ...granted };
  }

  /** Throws when the address is on another account; the caller says only that it is in use. */
  private grantByEmail(
    record: PendingRow,
    email: string,
    newTenant: NewTenant,
  ): { tenantId: string; request: string; how: 'signed_up' | 'returning' | 'linked' } {
    const found = this.accountFor(email, record.email_hash);
    if (record.tenant_id !== null) {
      if (found !== null && found !== record.tenant_id) {
        throw new Error('rolerecord: that address is on another account.');
      }
      this.takeAddress(record.tenant_id, email);
      return { tenantId: record.tenant_id, request: record.request, how: 'linked' };
    }

    if (found !== null) {
      this.takeAddress(found, email);
      return { tenantId: found, request: record.request, how: 'returning' };
    }

    this.sql.exec(
      'insert into tenant (id, label, code_digest, enrolled_at, email, access_until) values (?, ?, ?, ?, ?, ?)',
      newTenant.tenantId,
      newTenant.label,
      newTenant.codeDigest,
      newTenant.enrolledAt,
      email,
      newTenant.accessUntil ?? null,
    );
    return { tenantId: newTenant.tenantId, request: record.request, how: 'signed_up' };
  }

  /** The account by its address, else by the hash of a row not yet moved off it. */
  private accountFor(email: string, emailHash: string | null): string | null {
    const byEmail = this.sql.exec<TenantRow>('select id from tenant where email = ?', email).toArray()[0];
    if (byEmail !== undefined) return byEmail.id;
    if (emailHash === null) return null;
    const byHash = this.sql.exec<TenantRow>('select id from tenant where email_hash = ?', emailHash).toArray()[0];
    return byHash?.id ?? null;
  }

  /** The proved address becomes the row's, and its hash goes, in one write. */
  private takeAddress(tenantId: string, email: string): void {
    this.sql.exec('update tenant set email = ?, email_hash = null where id = ?', email, tenantId);
  }

  /** For operators and tests; the flows look up inside `checkEmailCode` and `checkLegCode`. */
  async findByEmail(email: string): Promise<Enrolment | null> {
    const rows = this.sql
      .exec<TenantRow>(`select ${ENROLMENT_COLUMNS} from tenant where email = ?`, email)
      .toArray();
    return rows[0] === undefined ? null : toEnrolment(rows[0]);
  }

  /**
   * Holds a granted access-code consent while the page offers to link an
   * address. A new key, so the consent page's pending id stays single use.
   */
  async beginFinish(
    key: string,
    request: string,
    tenantId: string,
    expiresAt: number,
    now: number,
  ): Promise<void> {
    this.sql.exec('delete from pending where expires_at <= ?', now);
    this.sql.exec(
      `insert into pending (key, request, expires_at, attempts, tenant_id)
       values (?, ?, ?, 0, ?)
       on conflict(key) do update set request = excluded.request,
                                      expires_at = excluded.expires_at,
                                      tenant_id = excluded.tenant_id`,
      key,
      request,
      expiresAt,
      tenantId,
    );
  }

  async finish(
    key: string,
    now: number,
  ): Promise<{ kind: 'granted'; tenantId: string; request: string } | { kind: 'expired' }> {
    const record = this.pendingRow(key);
    if (record !== undefined && notSignIn(record)) return { kind: 'expired' };
    if (record === undefined || record.expires_at <= now || record.tenant_id === null) {
      if (record !== undefined) this.sql.exec('delete from pending where key = ?', key);
      return { kind: 'expired' };
    }
    this.sql.exec('delete from pending where key = ?', key);
    return { kind: 'granted', tenantId: record.tenant_id, request: record.request };
  }

  // --- the account legs ----------------------------------------------------

  /** The code is minted onto this row by `beginEmailCode`, as on the consent leg. */
  async beginLeg(leg: Leg, key: string, expiresAt: number, now: number): Promise<void> {
    await this.beginAuthorization(key, leg, expiresAt, now);
  }

  /**
   * No `await`, as in `consent()`. Never inserts a row: an address with no
   * account answers `ready` with `tenantId: null`, so the page reveals nothing.
   */
  async checkLegCode(leg: Leg, key: string, codeDigest: string, now: number): Promise<LegOutcome> {
    const record = this.pendingRow(key);
    if (
      record === undefined ||
      record.expires_at <= now ||
      record.request !== leg ||
      record.code_digest === null ||
      record.code_expires_at === null ||
      record.code_expires_at <= now ||
      record.email === null
    ) {
      if (record !== undefined && record.request === leg) {
        this.sql.exec('delete from pending where key = ?', key);
      }
      return { kind: 'expired' };
    }

    if (!digestsMatch(codeDigest, record.code_digest)) {
      const attempts = record.code_attempts + 1;
      if (attempts >= CODE_ATTEMPTS) {
        this.sql.exec('delete from pending where key = ?', key);
        return { kind: 'exhausted' };
      }
      this.sql.exec('update pending set code_attempts = ? where key = ?', attempts, key);
      return { kind: 'retry', attempts };
    }

    this.sql.exec('delete from pending where key = ?', key);
    const found = this.accountFor(record.email, record.email_hash);
    if (found !== null) this.takeAddress(found, record.email);
    return { kind: 'ready', tenantId: found };
  }

  /** A new key for the confirmation step, as in `beginFinish`; `tenantId` may be null. */
  async beginLegConfirm(leg: Leg, key: string, tenantId: string | null, expiresAt: number, now: number): Promise<void> {
    this.sql.exec('delete from pending where expires_at <= ?', now);
    this.sql.exec(
      `insert into pending (key, request, expires_at, attempts, tenant_id)
       values (?, ?, ?, 0, ?)
       on conflict(key) do update set request = excluded.request,
                                      expires_at = excluded.expires_at,
                                      tenant_id = excluded.tenant_id`,
      key,
      confirmOf(leg),
      expiresAt,
      tenantId,
    );
  }

  /** One-shot. */
  async confirmLeg(
    leg: Leg,
    key: string,
    now: number,
  ): Promise<{ kind: 'ready'; tenantId: string | null } | { kind: 'expired' }> {
    const record = this.pendingRow(key);
    if (record === undefined || record.expires_at <= now || record.request !== confirmOf(leg)) {
      if (record !== undefined && record.request === confirmOf(leg)) {
        this.sql.exec('delete from pending where key = ?', key);
      }
      return { kind: 'expired' };
    }
    this.sql.exec('delete from pending where key = ?', key);
    return { kind: 'ready', tenantId: record.tenant_id };
  }

  /** A pay link opens the payment step for its account, with no code, until it expires. */
  async beginPayLink(key: string, tenantId: string, expiresAt: number, now: number): Promise<void> {
    this.sql.exec('delete from pending where expires_at <= ? or (request = ? and tenant_id = ?)', now, PAY_LINK, tenantId);
    this.sql.exec(
      'insert into pending (key, request, expires_at, attempts, tenant_id) values (?, ?, ?, 0, ?)',
      key,
      PAY_LINK,
      expiresAt,
      tenantId,
    );
  }

  /** Not one-shot: a checkout left unpaid can be opened again from the same page or link. */
  async payTarget(key: string, now: number): Promise<{ tenantId: string; email: string | null } | null> {
    const record = this.pendingRow(key);
    if (
      record === undefined ||
      record.expires_at <= now ||
      (record.request !== PAY_LINK && record.request !== confirmOf('pay')) ||
      record.tenant_id === null
    ) {
      return null;
    }
    const row = this.sql
      .exec<TenantRow>('select email from tenant where id = ?', record.tenant_id)
      .toArray()[0];
    return row === undefined ? null : { tenantId: record.tenant_id, email: (row['email'] as string | null) ?? null };
  }

  // --- access (`rolerecord/hosting.md`) --------------------------------------

  /** `hosted`: payments are configured; a server without them gives everyone full access (H5.3). */
  async access(tenantId: string, now: number, hosted: boolean): Promise<Access | null> {
    const row = this.accessRow(tenantId);
    if (row === undefined) return null;
    return accessOf(row, now, hosted);
  }

  async emailOf(tenantId: string): Promise<string | null> {
    return this.accessRow(tenantId)?.email ?? null;
  }

  /** A revoked voucher's notice runs (H6). */
  async voucherRevoked(tenantId: string): Promise<boolean> {
    return (this.accessRow(tenantId)?.voucher_until ?? null) !== null;
  }

  /** The account's current subscription id, or null. */
  async subscriptionOf(tenantId: string): Promise<string | null> {
    return this.accessRow(tenantId)?.sub_id ?? null;
  }

  /**
   * Stripe's record of a subscription, applied. `confirm`: the address for the
   * confirmation mail the first time this subscription gives access. Of two
   * paying subscriptions the one paid further wins; `cancel` names the other
   * while it still renews, so nobody pays twice.
   */
  async applySubscription(
    tenantId: string,
    subscription: Subscription,
    now: number,
  ): Promise<{ confirm: string | null; cancel: string | null } | null> {
    const row = this.accessRow(tenantId);
    if (row === undefined) return null;
    if (PAYING.includes(subscription.status)) {
      const held = row.sub_id !== null && row.sub_id !== subscription.id && row.read_only_since === null;
      if (held && (row.access_until ?? 0) >= subscription.periodEnd) {
        return { confirm: null, cancel: subscription.renews ? subscription.id : null };
      }
      this.sql.exec(
        `update tenant set sub_id = ?, renews = ?, read_only_since = null,
                notice_stage = case when access_until = ?3 then notice_stage else 0 end,
                access_until = ?3
          where id = ?4`,
        subscription.id,
        subscription.renews ? 1 : 0,
        subscription.periodEnd,
        tenantId,
      );
      const first = row.confirmed_sub !== subscription.id && row.email !== null;
      return { confirm: first ? row.email : null, cancel: held && row.renews === 1 ? row.sub_id : null };
    }
    if (ENDED.includes(subscription.status) && row.sub_id === subscription.id) {
      if (subscription.refunded === true) await this.endAccessNow(tenantId, now);
      else this.endAccess(tenantId, now);
    }
    return { confirm: null, cancel: null };
  }

  /** The confirmation mail for this subscription went out. */
  async confirmed(tenantId: string, subscriptionId: string): Promise<void> {
    this.sql.exec('update tenant set confirmed_sub = ? where id = ?', subscriptionId, tenantId);
  }

  /** A withdrawal: access ends now, a revoked voucher's notice with it; a voucher keeps it. */
  async endAccessNow(tenantId: string, now: number): Promise<boolean> {
    this.sql.exec('update tenant set voucher = 0, voucher_until = null where id = ? and voucher_until is not null', tenantId);
    return this.endAccess(tenantId, now);
  }

  /** The paid access ends now; a voucher, or a revoked one's notice, still runs. */
  private endAccess(tenantId: string, now: number): boolean {
    return (
      this.sql.exec(
        `update tenant set read_only_since = case when voucher = 0 then coalesce(read_only_since, ?1) end,
                access_until = min(coalesce(access_until, ?1), ?1), renews = 0
          where id = ?2`,
        now,
        tenantId,
      ).rowsWritten > 0
    );
  }

  /** H6: free hosting with no end and no payment mails; it also undoes a revoke. */
  async giveVoucher(tenantId: string): Promise<boolean> {
    return (
      this.sql.exec('update tenant set voucher = 1, voucher_until = null, read_only_since = null where id = ?', tenantId)
        .rowsWritten > 0
    );
  }

  /**
   * The Terms' notice: the voucher keeps access `VOUCHER_NOTICE_MS` more, then
   * the daily run ends it (`accessDay`). A server with no payments drops it at
   * once. Null: no account; false: no voucher, or one already revoked.
   */
  async revokeVoucher(tenantId: string, now: number, hosted: boolean): Promise<VoucherRevoked | false | null> {
    const row = this.accessRow(tenantId);
    if (row === undefined) return null;
    if (row.voucher === 0 || row.voucher_until !== null) return false;
    if (!hosted) {
      this.sql.exec('update tenant set voucher = 0 where id = ?', tenantId);
      return { email: row.email, until: null };
    }
    const until = now + VOUCHER_NOTICE_MS;
    this.sql.exec('update tenant set voucher_until = ? where id = ?', until, tenantId);
    return { email: row.email, until };
  }

  /**
   * Accounts the daily run would end or delete that hold a subscription, and
   * revoked vouchers' with one: it reads each back from Stripe first, so a missed
   * webhook never ends a paid one, and a withdrawal refunded late still ends a notice.
   */
  async subscriptionsToCheck(now: number): Promise<{ tenantId: string; subId: string }[]> {
    return this.sql
      .exec<{ id: string; sub_id: string }>(
        `select id, sub_id from tenant
          where sub_id is not null
            and (voucher = 1 and voucher_until is not null
                 or voucher = 0 and access_until is not null
                    and (read_only_since is null and ? >= access_until
                         or read_only_since is not null and ? >= read_only_since + ?))`,
        now,
        now,
        READ_ONLY_MS,
      )
      .toArray()
      .map((row) => ({ tenantId: row.id, subId: row.sub_id }));
  }

  /**
   * The daily run (H2, H4, H6): ends revoked vouchers and access that ran out, lists the payment mails
   * now due (`noticeSent` marks each once it is out) and names the accounts
   * whose read-only month is over. Reads no clock: `now` is the run's.
   */
  async accessDay(now: number, hosted: boolean): Promise<{ notices: AccessNotice[]; deletions: string[] }> {
    if (!hosted) return { notices: [], deletions: [] };
    this.sql.exec(
      `update tenant set voucher = 0, voucher_until = null, read_only_since = null,
              access_until = max(coalesce(access_until, 0), voucher_until)
        where voucher = 1 and voucher_until is not null and ? >= voucher_until`,
      now,
    );
    this.sql.exec(
      `update tenant set read_only_since = access_until, renews = 0
        where voucher = 0 and read_only_since is null and access_until is not null
          and ? >= access_until + case when renews = 1 then ? else 0 end`,
      now,
      RENEWAL_GRACE_MS,
    );
    const deletions = this.sql
      .exec<{ id: string }>(
        'select id from tenant where voucher = 0 and read_only_since is not null and ? >= read_only_since + ?',
        now,
        READ_ONLY_MS,
      )
      .toArray()
      .map((row) => row.id);
    const notices: AccessNotice[] = [];
    const due = this.sql
      .exec<{ id: string; email: string; access_until: number; notice_stage: number }>(
        `select id, email, access_until, notice_stage from tenant
          where voucher = 0 and read_only_since is null and renews = 0
            and access_until is not null and email is not null and access_until > ?`,
        now,
      )
      .toArray();
    for (const row of due) {
      const left = row.access_until - now;
      const stage = NOTICE_DAYS.reduce((reached, days, i) => (left <= days * DAY ? i + 1 : reached), 0);
      if (stage <= row.notice_stage) continue;
      notices.push({ tenantId: row.id, email: row.email, stage, until: row.access_until });
    }
    return { notices, deletions };
  }

  /** For the `access_until` it was sent about; a later period starts again at none. */
  async noticeSent(notice: AccessNotice): Promise<void> {
    this.sql.exec(
      'update tenant set notice_stage = max(notice_stage, ?) where id = ? and access_until = ?',
      notice.stage,
      notice.tenantId,
      notice.until,
    );
  }

  private accessRow(tenantId: string): AccessRow | undefined {
    return this.sql
      .exec<AccessRow>(
        `select email, access_until, voucher, voucher_until, read_only_since, renews, sub_id, confirmed_sub
           from tenant where id = ?`,
        tenantId,
      )
      .toArray()[0];
  }

  private pendingRow(key: string): PendingRow | undefined {
    return this.sql
      .exec<PendingRow>(
        `select request, expires_at, attempts, email, email_hash, code_digest, code_expires_at,
                code_attempts, tenant_id
           from pending where key = ?`,
        key,
      )
      .toArray()[0];
  }

  // --- the daily copy to R2 ------------------------------------------------

  // Writing a copy and rewriting the copies each read and then await R2, so
  // they run one at a time: a deletion's rewrite never races a copy, or another
  // deletion's rewrite, back into holding the person.
  private serially<T>(run: () => Promise<T>): Promise<T> {
    const next = this.copying.then(run, run);
    this.copying = next.catch(() => undefined);
    return next;
  }

  copy(): Promise<RegistryCopyResult> {
    return this.serially(() => this.writeCopy());
  }

  private async writeCopy(): Promise<RegistryCopyResult> {
    const bucket = this.env.DUMPS;
    if (bucket === undefined) return { key: null, bytes: 0, expired: 0, outcome: 'unconfigured' };
    const at = new Date();
    const copy: RegistryCopy = {
      exportedAt: at.toISOString(),
      tenants: this.sql.exec('select * from tenant order by rowid').toArray(),
    };
    const body = JSON.stringify(copy);
    const key = registryCopyKey(at);
    await bucket.put(key, body, { httpMetadata: { contentType: 'application/json' } });
    // A deletion rewrites every copy, which restarts the lifecycle's clock, so the key's day decides.
    const oldest = `${REGISTRY_PREFIX}${dumpDay(new Date(at.getTime() - KEPT_COPY_DAYS * 86_400_000))}.json`;
    const expired = (await listPrefix(bucket, REGISTRY_PREFIX)).map((one) => one.key).filter((one) => one <= oldest);
    if (expired.length > 0) await bucket.delete(expired);
    return { key, bytes: new TextEncoder().encode(body).length, expired: expired.length, outcome: 'written' };
  }

  async copies(): Promise<DumpListing[]> {
    return listPrefix(this.env.DUMPS, REGISTRY_PREFIX);
  }

  /**
   * A deleted person's row out of every copy; `null` where no
   * bucket is bound. Removes the rows again first, so a restore that ran
   * between `remove` and this cannot leave the person in the registry.
   */
  forget(tenantId: string): Promise<number | null> {
    return this.serially(() => {
      this.removeRows(tenantId);
      return this.rewriteCopies(tenantId);
    });
  }

  private async rewriteCopies(tenantId: string): Promise<number | null> {
    const bucket = this.env.DUMPS;
    if (bucket === undefined) return null;
    let rewritten = 0;
    for (const { key } of await listPrefix(bucket, REGISTRY_PREFIX)) {
      const copy = await readCopy(bucket, key);
      if (copy === null) continue;
      const tenants = copy.tenants.filter((row) => row['id'] !== tenantId);
      if (tenants.length === copy.tenants.length) continue;
      await bucket.put(key, JSON.stringify({ exportedAt: copy.exportedAt, tenants }), {
        httpMetadata: { contentType: 'application/json' },
      });
      rewritten += 1;
    }
    return rewritten;
  }

  /**
   * Every row in the copy back as it was then, by id, or only one account's
   * row; rows the copy does not hold stay. All or nothing. `null` when there
   * is no such copy.
   */
  restoreCopy(key: string, tenantId: string | null = null): Promise<{ tenants: number } | null> {
    return this.serially(() => this.restoreRows(key, tenantId));
  }

  private async restoreRows(key: string, tenantId: string | null): Promise<{ tenants: number } | null> {
    const bucket = this.env.DUMPS;
    if (bucket === undefined || !key.startsWith(REGISTRY_PREFIX)) return null;
    const copy = await readCopy(bucket, key);
    if (copy === null) return null;
    const tenants = copy.tenants.filter((row) => tenantId === null || row['id'] === tenantId);
    this.ctx.storage.transactionSync(() => {
      const known = columnsOf(this.sql, 'tenant');
      for (const row of tenants) {
        const columns = Object.keys(row).filter((one) => known.includes(one));
        // Not `or replace`: an address or digest now on another row throws and rolls back, never deletes that row.
        this.sql.exec(
          `insert into tenant (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})
           on conflict(id) do update set ${columns.map((one) => `${one} = excluded.${one}`).join(', ')}`,
          ...columns.map((one) => row[one] ?? null),
        );
      }
    });
    return { tenants: tenants.length };
  }

  // Failures become an audit row naming nobody, not a throw: no platform retry, no log line.
  override async alarm(): Promise<void> {
    this.sql.exec('delete from pending where expires_at <= ?', Date.now());
    this.sql.exec('delete from code_budget where day < ?', utcDay(Date.now()));
    try {
      const result = await this.copy();
      if (result.outcome === 'written') this.audit.record({ ev: 'audit', kind: 'dumped', n: result.bytes });
    } catch {
      this.audit.record({ ev: 'audit', kind: 'dump_failed' });
    }
    await this.ctx.storage.setAlarm(nextDumpAt(Date.now()));
  }

  async copyDue(): Promise<number | null> {
    return (await this.ctx.storage.getAlarm()) ?? null;
  }

  // --- the log -------------------------------------------------------------

  async record(event: AuditEvent): Promise<void> {
    this.audit.record(event);
  }

  async events(limit?: number): Promise<AuditRecord[]> {
    return this.audit.events(limit);
  }

  async status(): Promise<RegistryStatus> {
    const count = (from: string): number =>
      Number(this.sql.exec<{ n: number; [k: string]: SqlStorageValue }>(`select count(*) as n from ${from}`).one().n);
    return {
      jurisdiction: this.ctx.id.jurisdiction ?? null,
      enrolled: count('tenant'),
      withEmail: count('tenant where email is not null'),
      hashOnly: count('tenant where email_hash is not null'),
      pending: count('pending'),
      auditEvents: this.audit.count(),
    };
  }
}
