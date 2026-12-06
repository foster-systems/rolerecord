// One Durable Object per person, named by tenant id under the EU jurisdiction.
// Its SQLite holds that person's document and audit log, and it serves `/mcp`
// itself so the store stays local and synchronous.
import { DurableObject } from 'cloudflare:workers';
import {
  exportDocument,
  isRefusal,
  putDocument,
  STORED_DOCUMENT_VERSION,
  type SectionCounts,
} from '@graphlog/core';
import {
  createAuditTable,
  createObjectAuditLog,
  neverThrows,
  type AuditEvent,
  type AuditRecord,
  type HttpEvent,
  type AuditSink,
  type ObjectAuditLog,
  CLIENT_LABEL,
} from './audit.js';
import { createDoStore, schemaMigrationPending, type DoDocumentStore, type DroppedRows } from './do-store.js';
import { dumpKey, nextDumpAt, type DumpDocument, type DumpResult } from './dumps.js';
import type { KeptVersion, StoredDocument, VersionSummary } from './store.js';
import { handleMcpRequest, MCP_ROUTE, rpcError } from './mcp.js';
import { accessFor, payUrlFor } from './hosting.js';
import { createServer, REGISTERED_TOOL_COUNT } from './server.js';
import {
  isStale,
  surfaceKey,
  surfaceMemoryOf,
  type SurfaceMemory,
} from './stale.js';
import { surfaceFingerprint } from './surface.js';
import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js';

export const UNNAMED_OBJECT =
  'rolerecord: a Tenant object must be addressed by name, with the tenant id';

export interface TenantStatus {
  readonly tenantId: string;
  /** `null` where the runtime does not report one. */
  readonly jurisdiction: string | null;
  readonly version: number;
  readonly schemaVersion: number;
  readonly rows: { versions: number };
  readonly databaseSize: number;
  /** The bookmark taken immediately before the last schema migration, if any. */
  readonly migratedFromBookmark: string | null;
  readonly auditEvents: number;
}

/** Correlation only. */
export const REQUEST_ID_HEADER = 'x-graphlog-rid';

// The OAuth client id the Worker read off the grant.
export const CLIENT_HEADER = 'x-graphlog-client';
/** Set by the Worker where payments are configured (`stripe.ts` `hosted`): access then applies. */
export const HOSTED_HEADER = 'x-graphlog-hosted';
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROTOCOL_DATE = /^\d{4}-\d{2}-\d{2}$/;
function labelOf(value: unknown): string | undefined {
  return typeof value === 'string' && CLIENT_LABEL.test(value) ? value : undefined;
}

// MCP Apps extension (SEP-1865). Only recorded on the `initialized` audit row.
function declaresViewSupport(capabilities: ClientCapabilities | undefined): boolean {
  const extension = capabilities?.extensions?.['io.modelcontextprotocol/ui'] as
    | { mimeTypes?: unknown }
    | undefined;
  if (extension === undefined) return false;
  const mimeTypes = extension.mimeTypes;
  if (!Array.isArray(mimeTypes)) return true;
  return mimeTypes.includes('text/html;profile=mcp-app');
}

const REQUEST_ID = /^[0-9a-f]{1,16}$/;
// A request this soon after the object started is the one it started for.
const STARTED_FOR_MS = 1000;

export interface TenantDeletion {
  readonly tenantId: string;
  readonly bookmark: string | null;
  readonly removed: { versions: number };
}

// A result, not a throw: an error crossing RPC loses its class, so the caller could
// not tell a refusal (400) from a fault (500). Faults still throw.
export type WriteOutcome =
  | {
      readonly ok: true;
      readonly previousVersion: number;
      readonly version: number;
      readonly hints: readonly string[];
      readonly counts: SectionCounts;
    }
  | { readonly ok: false; readonly parameter: string; readonly reason: string };

// Local `workerd` has no point-in-time recovery; tests must still reach destructive paths.
async function bookmarkOrNull(ctx: DurableObjectState): Promise<string | null> {
  try {
    return await ctx.storage.getCurrentBookmark();
  } catch {
    return null;
  }
}

// An unread body makes `workerd` log "Can't read from request stream after response
// has been sent". Read it, not `cancel()`: the Worker is still pumping it across RPC.
async function discardBody(request: Request): Promise<void> {
  try {
    await request.text();
  } catch {
    // Already consumed, or never had one.
  }
}

// Raw SQL, not the store: deletion must work on an object the store refuses to open.
function countRows(ctx: DurableObjectState): { versions: number } {
  try {
    return {
      versions: Number(
        ctx.storage.sql.exec<{ n: number }>('select count(*) as n from document_version').one().n,
      ),
    };
  } catch {
    // No table: deleted, or refused to open.
    return { versions: 0 };
  }
}

export interface HistoryCopy {
  readonly copy: DumpDocument;
  readonly dropped: DroppedRows;
}

export class Tenant extends DurableObject<Env> {
  // Runs after the tool result exists; a throw here would turn it into a 500.
  private async rememberSurface(key: string, record: SurfaceMemory): Promise<void> {
    try {
      await this.ctx.storage.put(key, record);
    } catch {
      // Bookkeeping only; the next call writes it again.
    }
  }

  // Keys no build writes any more. Removed once per instance; a failure retries next instance.
  private retiredKeysGone = false;

  private async dropRetiredKeys(): Promise<void> {
    if (this.retiredKeysGone) return;
    try {
      const names = await this.ctx.storage.list({ prefix: 'client-name:' });
      await this.ctx.storage.delete(['tip:tool-access', ...names.keys()]);
      this.retiredKeysGone = true;
    } catch {
      // Never worth a refusal.
    }
  }

  private tenantId = '';
  // Undefined after `deleteEverything()`: `deleteAll()` drops the tables, so the next
  // use rebuilds the schema, and an untouched object stays empty.
  private documentStore: DoDocumentStore | undefined;
  // Rebuilt like the store after `deleteAll()`.
  private auditLog: ObjectAuditLog | undefined;
  // Unnamed object, or rows from a newer build. `store` rethrows it.
  private failure: Error | undefined;
  // The `/mcp` request this object started for, so its timing can say so. One that finds
  // it already woken by an alarm, a page or the operator's read did not pay the start.
  private wokeFor: string | undefined;
  private readonly startedAt = Date.now();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Schema creation and migration run before any request is served.
    // Never let this callback reject: that breaks the input gate and logs an unhandled
    // rejection. Record the failure; `store` rethrows it and the object stays deletable.
    ctx.blockConcurrencyWhile(async () => {
      try {
        const name = ctx.id.name;
        if (name === undefined || name === '') {
          throw new Error(`${UNNAMED_OBJECT}.`);
        }
        this.tenantId = name;
        // The undo for a bad migration, so taken before it. `getCurrentBookmark()` is
        // exact; `getBookmarkForTime()` snaps to a checkpoint minutes earlier.
        const bookmark = schemaMigrationPending(ctx) ? await bookmarkOrNull(ctx) : null;
        this.documentStore = createDoStore(
          ctx,
          name,
          bookmark === null ? {} : { bookmarkBeforeMigration: bookmark },
        );
        // Here, not on first event: "nothing happened" differs from "no log".
        createAuditTable(ctx);
        // Says why the person's log starts empty after a migration.
        const migrated = this.documentStore.migratedOnThisWake();
        if (migrated !== null) {
          neverThrows(this.audit).record({ ev: 'audit', kind: 'migrated', n: migrated });
        }
        // `setAlarm` replaces: re-arming on every wake would keep postponing the dump.
        if ((await ctx.storage.getAlarm()) === null) {
          await ctx.storage.setAlarm(nextDumpAt(Date.now()));
        }
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
      }
    });
  }

  // Public for tests via `runInDurableObject`: `update` takes a callback, which RPC cannot carry.
  get store(): DoDocumentStore {
    if (this.failure !== undefined) throw this.failure;
    if (this.documentStore === undefined) {
      this.documentStore = createDoStore(this.ctx, this.tenantId);
      createAuditTable(this.ctx);
    }
    return this.documentStore;
  }

  // Not behind `store`: an object that refuses to open must still record.
  get audit(): ObjectAuditLog {
    if (this.auditLog === undefined) {
      createAuditTable(this.ctx);
      this.auditLog = createObjectAuditLog(this.ctx, {
        tenantId: this.tenantId,
        now: () => Date.now(),
      });
    }
    return this.auditLog;
  }

  // --- the MCP surface -----------------------------------------------------

  // The Worker has authenticated the caller; the tenant is this object's name.
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== MCP_ROUTE) {
      await discardBody(request);
      return new Response('404 not found\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (this.failure !== undefined) {
      // 503: an operator repairs this, not the caller.
      await discardBody(request);
      return rpcError(503, -32603, this.failure.message);
    }
    // A malformed id would make the audit refuse the whole event, letting a caller
    // erase their own calls from the record. Drop the id instead.
    const offered = request.headers.get(REQUEST_ID_HEADER);
    const rid = offered !== null && REQUEST_ID.test(offered) ? offered : undefined;
    this.wokeFor ??= Date.now() - this.startedAt < STARTED_FOR_MS ? (rid ?? '') : '';
    const namedClient = request.headers.get(CLIENT_HEADER);
    const client = namedClient !== null && CLIENT_ID.test(namedClient) ? namedClient : undefined;
    const paid = request.headers.get(HOSTED_HEADER) === '1';
    // Async facts are read before the server is built; the build is synchronous.
    await this.dropRetiredKeys();
    const surface = await surfaceFingerprint();
    const remembered =
      client === undefined || surface === null
        ? undefined
        : surfaceMemoryOf(await this.ctx.storage.get(surfaceKey(client)));
    const stale = isStale(remembered, surface);
    const audit: AuditSink = neverThrows(this.audit);
    return handleMcpRequest(
      request,
      () =>
        createServer({
          store: this.store,
          now: () => new Date().toISOString(),
          tenantId: this.tenantId,
          audit,
          access: () => accessFor(this.env, this.tenantId, paid),
          payUrl: (access) => payUrlFor(this.env, this.tenantId, access),
          ...(rid !== undefined ? { request: { rid } } : {}),
          ...(client !== undefined ? { client } : {}),
        }),
      async (server, seen) => {
        // A client name that fails `CLIENT_LABEL` drops the field, never the event.
        const who = {
          ...(client !== undefined ? { client } : {}),
          person: this.tenantId,
          ...(rid !== undefined ? { rid } : {}),
        };
        if (seen.methods.includes('initialize')) {
          const info = server.server.getClientVersion();
          const name = labelOf(info?.name);
          const ver = labelOf(info?.version);
          audit.record({
            ev: 'client',
            kind: 'initialized',
            ...who,
            ...(name !== undefined ? { name } : {}),
            ...(ver !== undefined ? { ver } : {}),
            views: declaresViewSupport(server.server.getClientCapabilities()),
            ...(seen.protocol !== undefined && PROTOCOL_DATE.test(seen.protocol)
              ? { proto: seen.protocol }
              : {}),
          });
        }
        if (seen.methods.includes('tools/list')) {
          audit.record({
            ev: 'client',
            kind: 'tools_listed',
            ...who,
            n: REGISTERED_TOOL_COUNT,
          });
        }
        // No record without a client id or fingerprint: a placeholder is worse than none.
        if (client !== undefined && surface !== null) {
          if (seen.methods.includes('initialize') || seen.methods.includes('tools/list')) {
            // This request cures staleness. `warned` is kept; only a deploy changes it.
            const written: SurfaceMemory =
              remembered?.warned === undefined
                ? { had: surface }
                : { had: surface, warned: remembered.warned };
            await this.rememberSurface(surfaceKey(client), written);
          } else if (stale && remembered !== undefined && seen.calls.length > 0) {
            // A tool called against an old surface; once per registration per deploy.
            if (remembered.warned !== surface) {
              audit.record({
                ev: 'client',
                kind: 'stale',
                ...who,
                had: remembered.had,
                surface,
              });
              await this.rememberSurface(surfaceKey(client), {
                had: remembered.had,
                warned: surface,
              } satisfies SurfaceMemory);
            }
          }
        }
      },
    );
  }

  // --- what the Worker in front calls over RPC -----------------------------

  /** Never `null`: nothing stored reads as the empty shell at version 0. */
  async readDocument(): Promise<StoredDocument> {
    return this.store.read();
  }

  /** Newest first. */
  async documentVersions(): Promise<VersionSummary[]> {
    return this.store.versions();
  }

  async documentVersion(n: number): Promise<KeptVersion | null> {
    return this.store.version(n);
  }

  // Held to the same schema as a tool write. No caller-supplied base version is checked;
  // such a check belongs inside the `update` callback, not before the RPC, or it races.
  async putDocument(document: unknown, note: string): Promise<WriteOutcome> {
    try {
      // Read inside the callback, when this write's turn comes, not before it queues.
      let previousVersion = 0;
      // A box, not a `let`: TypeScript would narrow a `let` assigned in a closure to `null`.
      const put: { outcome: { hints: readonly string[]; counts: SectionCounts } | null } = {
        outcome: null,
      };
      const after = await this.store.update((current) => {
        previousVersion = current.version;
        const written = putDocument({
          // `null`, not the empty shell: "nothing was there" and "every section was
          // empty" count differently.
          base: current.version === 0 ? null : current.document,
          document,
        });
        // This crosses Durable Object RPC, which refuses prototypeless objects.
        put.outcome = { hints: [...written.hints], counts: { ...written.counts } };
        return { document: written.document, note };
      });
      if (put.outcome === null) throw new Error('rolerecord: a write returned without storing.');
      return {
        ok: true,
        previousVersion,
        version: after.version,
        ...put.outcome,
      };
    } catch (error) {
      if (isRefusal(error)) {
        return { ok: false, parameter: error.parameter, reason: error.reason };
      }
      throw error;
    }
  }

  // Not `read().version`: `read()` validates, so an unparsable document would break diagnosis.
  async version(): Promise<number> {
    return this.store.currentVersion();
  }

  async status(): Promise<TenantStatus> {
    return {
      tenantId: this.tenantId,
      // From the running object, so EU placement is checked, not assumed.
      jurisdiction: this.ctx.id.jurisdiction ?? null,
      // Not `read()`: see `version()`.
      version: this.store.currentVersion(),
      schemaVersion: this.store.schemaVersion(),
      rows: this.store.counts(),
      databaseSize: this.ctx.storage.sql.databaseSize,
      migratedFromBookmark: this.store.migratedFromBookmark(),
      auditEvents: this.audit.count(),
    };
  }

  // OAuth runs in the Worker; its events land here so deletion takes them too.
  // The sink refuses an event naming another person.
  async recordAuth(event: AuditEvent): Promise<void> {
    neverThrows(this.audit).record(event);
  }

  /** Oldest first. */
  async auditEvents(limit?: number): Promise<AuditRecord[]> {
    return this.audit.events(limit);
  }

  // The Worker's timing of one `/mcp` request, sent after the answer went out.
  async recordRequest(event: HttpEvent): Promise<void> {
    neverThrows(this.audit).record({ ...event, cold: event.rid === this.wokeFor });
  }

  /** What `/admin/metrics` reads: requests, tool calls, clients and the daily copy's size. */
  async metricEvents(since: string): Promise<AuditRecord[]> {
    return this.audit.since(since).filter((event) => event.ev !== 'auth');
  }

  /** What `growth.ts` reads: UTC days with a tool call, and how often the person signed in. */
  async activity(since: string): Promise<{ days: string[]; signIns: number }> {
    const events = this.audit.since(since);
    return {
      days: [...new Set(events.filter((event) => event.ev === 'tool').map((event) => event.t.slice(0, 10)))],
      signIns: events.filter((event) => event.ev === 'auth' && event.kind === 'consent_granted').length,
    };
  }

  // --- the daily copy to R2 ------------------------------------------------

  // The export document plus the version, so person, intake and recovery share one shape.
  // Nothing stored writes nothing; a stored empty shell is a version and is dumped.
  async dump(): Promise<DumpResult> {
    const startedAt = Date.now();
    const bucket = this.env.DUMPS;
    if (bucket === undefined) {
      return { tenantId: this.tenantId, key: null, bytes: 0, ms: 0, outcome: 'unconfigured' };
    }
    const stored = this.store.read();
    if (stored.version === 0) {
      return {
        tenantId: this.tenantId,
        key: null,
        bytes: 0,
        ms: Date.now() - startedAt,
        outcome: 'empty',
      };
    }
    const at = new Date();
    const document = this.dumpDocument(stored, at.toISOString());
    const body = JSON.stringify(document);
    const key = dumpKey(this.tenantId, at);
    await bucket.put(key, body, { httpMetadata: { contentType: 'application/json' } });
    return {
      tenantId: this.tenantId,
      key,
      bytes: new TextEncoder().encode(body).length,
      ms: Date.now() - startedAt,
      outcome: 'written',
    };
  }

  private dumpDocument(stored: StoredDocument, at: string): DumpDocument {
    return {
      ...exportDocument(stored.document, this.tenantId, at),
      version: stored.version,
    };
  }

  // Re-arms only while the object holds a version or an audit row, so an
  // empty one stops until something wakes it. Failures become an audit row, not a throw: no platform retry, no log line.
  override async alarm(): Promise<void> {
    try {
      // Rows otherwise go only when one is written, and a quiet person's log gets none.
      this.audit.prune();
    } catch {}
    try {
      const result = await this.dump();
      if (result.outcome === 'written') {
        neverThrows(this.audit).record({ ev: 'audit', kind: 'dumped', n: result.bytes });
      }
    } catch {
      // No message: an R2 error can carry the key, which carries the person's id.
      neverThrows(this.audit).record({ ev: 'audit', kind: 'dump_failed' });
    }
    const rows = countRows(this.ctx);
    const stillHere = rows.versions > 0 || this.audit.count() > 0;
    if (stillHere) await this.ctx.storage.setAlarm(nextDumpAt(Date.now()));
  }

  async dumpDue(): Promise<number | null> {
    return (await this.ctx.storage.getAlarm()) ?? null;
  }

  // Lets `docs/hosting/data.md` prove the alarm path itself after a deploy.
  async scheduleDump(afterMs: number): Promise<number> {
    const at = Date.now() + Math.max(0, afterMs);
    await this.ctx.storage.setAlarm(at);
    return at;
  }

  // --- point-in-time recovery ----------------------------------------------
  // None of these catches: where recovery is missing, `restore.ts` reports the refusal.

  async bookmarkNow(): Promise<string> {
    return this.ctx.storage.getCurrentBookmark();
  }

  // Resolves to the nearest checkpoint at or before `at`, possibly minutes earlier.
  async bookmarkAt(at: string): Promise<string> {
    return this.ctx.storage.getBookmarkForTime(new Date(at));
  }

  // Takes effect after `restart()`; split so this call can still answer.
  async prepareRestore(bookmark: string): Promise<string> {
    return this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
  }

  // In the session after a restore, so it reads that moment, dropped tables included.
  async historyCopy(at: string): Promise<HistoryCopy> {
    return {
      copy: this.dumpDocument(this.store.read(), at),
      dropped: this.store.droppedOnThisWake(),
    };
  }

  // Rejects on the caller's side by design; `restore.ts` treats rejection as success.
  async restart(): Promise<void> {
    this.ctx.abort('rolerecord: restarting to restore a bookmark');
  }

  // Bookmark first, so a mistaken delete can be undone. Registry, R2 and KV are
  // cleaned by the Worker (`admin.ts`).
  async deleteEverything(): Promise<TenantDeletion> {
    const bookmark = await bookmarkOrNull(this.ctx);
    const removed = countRows(this.ctx);
    // Do not rely on `deleteAll()` to drop the alarm.
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.documentStore = undefined;
    this.auditLog = undefined;
    this.failure = undefined;
    return { tenantId: this.tenantId, bookmark, removed };
  }

  /** Lets a deploy be checked without a document. */
  async buildSchemaVersion(): Promise<number> {
    return STORED_DOCUMENT_VERSION;
  }
}
