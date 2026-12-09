// The audit log, in the person's own Durable Object. The event shape is closed:
// every variant is a strict zod object and an event with an unknown field is
// dropped, not trimmed, so there is nowhere to put a CV, a message or a token.
//
// - `record` never throws; it is called from a `finally` inside a tool call.
// - The table stays under `maxBytes` and rows past `retentionDays` are swept: it
//   shares SQLite with the person's graph, and a full object cannot be written.
// - An event naming another person is refused: the table is the person.
// - `addr` is never filled: the Worker does not read the caller's IP.
import { z } from 'zod';

// Never the request path: `/authorize` carries `state` and `redirect_uri`, the
// consent redirect carries the code, and an unmatched path is a stranger's text.
export const AUDIT_ROUTES = [
  '/healthz',
  '/mcp',
  '/consent',
  '/authorize',
  '/token',
  '/register',
  '/revoke',
  '/.well-known',
  'other',
] as const;

export const AUDIT_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'other',
] as const;

// An allowlist: the method is a string the client chose.
export const AUDIT_RPC_METHODS = [
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
  'other',
] as const;

// Trap: add a tool's name to `REGISTERED_TOOLS` in the same commit as its registration. A name
// outside this closed enum does not fall back to `other`; the event is dropped
// and only a nameless `dropped` row remains. Names of removed tools stay so
// their rows still validate as themselves.
export const REGISTERED_TOOLS = [
  'show_career_home',
  'get_career_record',
  'save_career_record',
  'check_career_record',
  'show_career_record',
  'list_career_versions',
  'restore_career_version',
  'export_career_record',
  'import_career_record',
  'get_career_schema',
] as const;

export const AUDIT_TOOLS = [
  ...REGISTERED_TOOLS,
  // --- no longer registered ---
  'get_career_subscription',
  'save_career_applications',
  'list_career_applications',
  'get_career_application',
  'get_career_guide',
  'put_document',
  'list_versions',
  'restore_version',
  'export_career',
  'restore_career',
  'get_document',
  'import_career',
  'find_entities',
  'get_entity',
  'get_profile',
  'add_event',
  'amend_event',
  'delete_event',
  'amend_entity',
  'delete_entity',
  'other',
] as const;

// `empty_store` is no longer raised; kept for existing rows.
export const AUDIT_TOOL_OUTCOMES = ['ok', 'empty_store', 'error'] as const;

// Error classes, never error messages: messages carry the person's id, file
// names and quoted payloads.
export const AUDIT_ERROR_KINDS = [
  'store_unreadable',
  'store_unwritable',
  'document_rejected',
  // `refused`: a bad field or an unknown version, nothing written; apart from
  // `document_rejected` (a bad whole file) so the two can be told apart.
  // `write_conflict`: another write landed first; the caller may retry.
  // `read_only`: the account's access ended (`rolerecord/hosting.md` H4).
  'refused',
  'write_conflict',
  'read_only',
  'unknown',
] as const;

// No variant has a field an email address could go in. Events naming a tenant
// land in that person's object; refusals name nobody and go to the registry's
// log, which refuses a named event.
export const AUDIT_AUTH_KINDS = [
  'client_registered',
  'authorize_started',
  'redirect_refused',
  'consent_granted',
  'consent_refused',
  'consent_exhausted',
  'consent_expired',
  'code_exchanged',
  'token_refreshed',
  'token_revoked',
  'grant_refused',
  'bearer_refused',
  'turnstile_refused',
  'turnstile_missing',
  'code_sent',
  'code_send_failed',
  'code_refused',
  'code_exhausted',
  'signed_up',
  'email_linked',
] as const;

// Housekeeping events. `dumped`/`dump_failed` record the daily copy to R2, the
// one thing that moves a person's data off their object; `n` is its size.
export const AUDIT_SELF_KINDS = [
  'started',
  'dropped',
  'capped',
  'pruned',
  'purged',
  // A deletion whose grants or copies leg failed: rerun the same deletion with
  // the same id. Written beside `purged`, not instead of it.
  'purge_failed',
  'dumped',
  'dump_failed',
  // `n` is the schema version the object was migrated from.
  'migrated',
  // The daily growth totals could not be read or kept (`growth.ts`).
  'growth_failed',
] as const;

const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDRESS = /^(unknown|[0-9a-f]{12})$/;
const REQUEST_ID = /^[0-9a-f]{1,16}$/;
// Exactly a UUID: a looser allowlist leaves room for a stranger's text, such as an
// email address. Trap: the OAuth library mints base62 ids, which this refuses.
const CLIENT_ID = PERSON_ID;

const person = z.string().regex(PERSON_ID);
const whole = z.int().min(0);

// What a client declares at `initialize` and when it fetches `tools/list`: the
// only way to see how a host such as claude.ai behaves. `name` and `ver` are the
// client's own words, so a value outside `CLIENT_LABEL` drops the event.
export const AUDIT_CLIENT_KINDS = ['initialized', 'tools_listed', 'stale'] as const;
const OAUTH_CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const CLIENT_LABEL = /^[A-Za-z0-9 ._\/+()-]{1,40}$/;
const PROTOCOL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const clientLabel = z.string().regex(CLIENT_LABEL);
const SURFACE_FINGERPRINT = /^[0-9a-f]{16}$/;
const fingerprint = z.string().regex(SURFACE_FINGERPRINT);

// One `/mcp` request as the Worker saw it: `ms` from arrival to the whole answer,
// `bytes` the answer's size, `cold` on a request the person's object started for.
const httpEvent = z.strictObject({
  ev: z.literal('http'),
  rid: z.string().regex(REQUEST_ID),
  addr: z.string().regex(ADDRESS),
  method: z.enum(AUDIT_METHODS),
  route: z.enum(AUDIT_ROUTES),
  status: z.int().min(100).max(599),
  ms: whole,
  bytes: whole,
  person: person.optional(),
  rpc: z.enum(AUDIT_RPC_METHODS).optional(),
  tool: z.enum(AUDIT_TOOLS).optional(),
  /** JSON-RPC messages in a batch body. */
  n: whole.optional(),
  cold: z.boolean().optional(),
});

// No content and no per-write size: `bytes` is only on `import_career_record`.
// The answer's size is on the `http` event.
const toolEvent = z.strictObject({
  ev: z.literal('tool'),
  tool: z.enum(AUDIT_TOOLS),
  outcome: z.enum(AUDIT_TOOL_OUTCOMES),
  ms: whole,
  rid: z.string().regex(REQUEST_ID).optional(),
  person: person.optional(),
  kind: z.enum(AUDIT_ERROR_KINDS).optional(),
  bytes: whole.optional(),
});

const authEvent = z.strictObject({
  ev: z.literal('auth'),
  kind: z.enum(AUDIT_AUTH_KINDS),
  rid: z.string().regex(REQUEST_ID).optional(),
  addr: z.string().regex(ADDRESS).optional(),
  person: person.optional(),
  client: z.string().regex(CLIENT_ID).optional(),
  n: whole.optional(),
});

// The log observing itself, so a gap is distinguishable from a quiet hour.
const selfEvent = z.strictObject({
  ev: z.literal('audit'),
  kind: z.enum(AUDIT_SELF_KINDS),
  n: whole.optional(),
});

// `views`: the client declared the MCP Apps extension. `n` on `tools_listed`:
// tools registered on that request. `had`/`surface` on `stale` must be real
// fingerprints, never placeholders: a refused value silently drops the event.
const clientEvent = z.strictObject({
  ev: z.literal('client'),
  kind: z.enum(AUDIT_CLIENT_KINDS),
  client: z.string().regex(OAUTH_CLIENT_ID).optional(),
  person: person.optional(),
  rid: z.string().regex(REQUEST_ID).optional(),
  name: clientLabel.optional(),
  ver: clientLabel.optional(),
  views: z.boolean().optional(),
  proto: z.string().regex(PROTOCOL_DATE).optional(),
  n: whole.optional(),
  had: fingerprint.optional(),
  surface: fingerprint.optional(),
});

const auditEventSchema = z.discriminatedUnion('ev', [
  httpEvent,
  toolEvent,
  authEvent,
  selfEvent,
  clientEvent,
]);

export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditRecord = AuditEvent & { readonly t: string };
export type HttpEvent = z.infer<typeof httpEvent>;
export type AuditRoute = (typeof AUDIT_ROUTES)[number];
export type AuditTool = (typeof AUDIT_TOOLS)[number];

export interface AuditSink {
  record(event: AuditEvent): void;
}

// Events are raised inside a `finally`, where a throw would replace the tool's
// result; this makes that safe for any sink.
export function neverThrows(sink: AuditSink): AuditSink {
  return {
    record(event: AuditEvent): void {
      try {
        sink.record(event);
      } catch {}
    },
  };
}

export const nullAuditSink: AuditSink = {
  record(): void {},
};

// ---------------------------------------------------------------------------
// the table
// ---------------------------------------------------------------------------

// `autoincrement` so a trimmed row's id is never reused. `t` is ISO, so string
// order is time order.
const AUDIT_TABLES = [
  `create table if not exists audit (
     seq integer primary key autoincrement,
     t text not null,
     ev text not null,
     event text not null
   )`,
  `create index if not exists audit_t on audit(t)`,
];

// Created on first wake, so "nothing happened" and "no log" are distinguishable.
export function createAuditTable(ctx: DurableObjectState): void {
  for (const statement of AUDIT_TABLES) ctx.storage.sql.exec(statement);
}

export interface ObjectAuditLogDeps {
  /** An event naming anybody else is refused. `null` in the Registry: no event may name a person. */
  readonly tenantId: string | null;
  readonly now: () => number;
  readonly retentionDays?: number;
  /** Bytes of stored event text. */
  readonly maxBytes?: number;
}

export interface ObjectAuditLog extends AuditSink {
  /** Applies retention now. Returns rows removed. */
  prune(): number;
  /** Oldest first. */
  events(limit?: number): AuditRecord[];
  /** Oldest first, from `t` on. */
  since(t: string): AuditRecord[];
  count(): number;
}

const DAY_MS = 86_400_000;
// The sweep is daily, so a row lives up to a day more: `privacy.md` says at most 30.
const DEFAULT_RETENTION_DAYS = 29;
// Roughly two thousand tool calls, each a `tool` and an `http` row.
const DEFAULT_MAX_BYTES = 1024 * 1024;
// Trim below the ceiling so a flood costs one trim per fifth, not one per event.
const TRIM_TARGET = 0.8;

// A row's kind for the ceiling: its `ev`, and its `kind` where it has one.
const KIND = `ev || ':' || coalesce(json_extract(event, '$.kind'), '')`;

export function createObjectAuditLog(
  ctx: DurableObjectState,
  deps: ObjectAuditLogDeps,
): ObjectAuditLog {
  const sql = ctx.storage.sql;
  const retentionDays = deps.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  let prunedDay = '';

  const usedBytes = (): number =>
    Number(
      sql
        .exec<{ b: number | null; [k: string]: SqlStorageValue }>(
          'select coalesce(sum(length(event) + length(t) + 16), 0) as b from audit',
        )
        .one().b ?? 0,
    );

  const insert = (record: AuditRecord): void => {
    sql.exec(
      'insert into audit (t, ev, event) values (?, ?, ?)',
      record.t,
      record.ev,
      JSON.stringify(record),
    );
  };

  const stamp = (event: AuditEvent): AuditRecord => ({
    t: new Date(deps.now()).toISOString(),
    ...event,
  });

  const sweep = (): number => {
    const cutoff = new Date(deps.now() - retentionDays * DAY_MS).toISOString();
    return sql.exec('delete from audit where t < ?', cutoff).rowsWritten;
  };

  // Discards old events, never refuses the newest: blinding the record is the
  // first move of anybody about to do something worth recording. The most
  // numerous kind gives way, its oldest tenth at a time, so a flood of any kind
  // evicts itself and rare rows, such as a deletion, outlast it.
  const makeRoom = (): number => {
    const budget = Math.floor(maxBytes * TRIM_TARGET);
    let discarded = 0;
    while (usedBytes() > budget) {
      const dropped = sql.exec(
        `with top as (select ${KIND} as k, count(*) as n from audit group by k order by n desc, min(seq) limit 1)
         delete from audit where seq in (
           select seq from audit where ${KIND} = (select k from top) order by seq
           limit max(1, (select n from top) / 10)
         )`,
      ).rowsWritten;
      if (dropped === 0) break;
      discarded += dropped;
    }
    return discarded;
  };

  const append = (event: AuditEvent): void => {
    insert(stamp(event));
    if (usedBytes() <= maxBytes) return;
    const discarded = makeRoom();
    // A gap in the record has to be visible in the record.
    if (discarded > 0) insert(stamp({ ev: 'audit', kind: 'capped', n: discarded }));
  };

  const prune = (): number => sweep();

  return {
    record(event: AuditEvent): void {
      // A log that cannot be written is a lost event, never a failed tool call.
      try {
        const today = new Date(deps.now()).toISOString().slice(0, 10);
        if (prunedDay !== today) {
          prunedDay = today;
          const swept = sweep();
          if (swept > 0) append({ ev: 'audit', kind: 'pruned', n: swept });
        }
        const parsed = auditEventSchema.safeParse(event);
        if (!parsed.success) {
          // Never written in any form: the undeclared field is exactly what
          // must not land here.
          append({ ev: 'audit', kind: 'dropped' });
          return;
        }
        const named = 'person' in parsed.data ? parsed.data.person : undefined;
        if (named !== undefined && named !== deps.tenantId) {
          append({ ev: 'audit', kind: 'dropped' });
          return;
        }
        append(parsed.data);
      } catch {}
    },
    prune,
    events(limit?: number): AuditRecord[] {
      const rows =
        limit === undefined
          ? sql
              .exec<{ event: string; [k: string]: SqlStorageValue }>(
                'select event from audit order by seq',
              )
              .toArray()
          : sql
              .exec<{ event: string; [k: string]: SqlStorageValue }>(
                'select event from audit order by seq desc limit ?',
                limit,
              )
              .toArray()
              .reverse();
      return rows.map((row) => JSON.parse(row.event) as AuditRecord);
    },
    since(t: string): AuditRecord[] {
      return sql
        .exec<{ event: string; [k: string]: SqlStorageValue }>(
          'select event from audit where t >= ? order by seq',
          t,
        )
        .toArray()
        .map((row) => JSON.parse(row.event) as AuditRecord);
    },
    count(): number {
      return Number(
        sql.exec<{ n: number; [k: string]: SqlStorageValue }>('select count(*) as n from audit').one()
          .n,
      );
    },
  };
}
