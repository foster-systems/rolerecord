// The MCP surface: instructions, eleven tools, the schema resource and the two
// views, with no transport, so tests connect it in memory. All client-facing prose is in
// `surface-text.json`; every write goes through `putDocument`.
// Nothing here writes to stdout: that would be a line in Workers Logs.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  exportDocument,
  isRefusal,
  PROFILE_SCHEMA_TEXT,
  applyChanges,
  putDocument,
  refuse,
  restoreDocument,
  type RoleRecordRefusal,
  type ChangedParts,
  type SectionCounts,
  computeExperience,
  renderCareerRecord,
  renderCareerRecordParts,
} from '@graphlog/core';
import { neverThrows, nullAuditSink, type AuditSink } from './audit.js';

import { STORE_UNREADABLE, UPDATE_CONFLICT } from './do-store.js';
import { utf8Bytes } from './render.js';
import type { DocumentStore, DocumentWrite, StoredDocument } from './store.js';
import {
  checkCareerRecordPayloadSchema,
  exportCareerRecordPayloadSchema,
  getCareerRecordPayloadSchema,
  getCareerSchemaPayloadSchema,
  importCareerRecordPayloadSchema,
  listCareerVersionsPayloadSchema,
  restoreCareerVersionPayloadSchema,
  saveCareerRecordPayloadSchema,
  showCareerHomePayloadSchema,
  showCareerRecordPayloadSchema,
} from './payload.js';
import TEXT from './surface-text.json' with { type: 'json' };
import HOME_SHELL from './home-view.html';
import VIEW_SHELL from './record-view.html';
import type { Access } from './registry.js';
import {
  accessFacts,
  type AccessFacts,
  HOME_VIEW_URI,
  homeFacts,
  homeLine,
  homeView,
  readOnlyText,
  RECORD_VIEW_MIME_TYPE,
  RECORD_VIEW_URI,
  recordView,
} from './view.js';

export interface RequestContext {
  /** Up to 16 hex characters; the audit shape refuses anything else. */
  readonly rid: string;
}

export interface ServerDeps {
  readonly store: DocumentStore;
  readonly now: () => string;
  /** A record has no tenancy field; this names the export envelope and every audit row. */
  readonly tenantId: string;
  readonly audit?: AuditSink;
  /** Milliseconds, for durations only. */
  readonly nowMs?: () => number;
  readonly request?: RequestContext;
  /** The OAuth client asking; stamped into the audit by the caller. */
  readonly client?: string;
  /** The account's access (`rolerecord/hosting.md`); read only by the tools that need it. Absent: full access. */
  readonly access?: () => Promise<Access>;
  /** Where the account pays; asked only when an answer shows the link. */
  readonly payUrl?: (access: Access) => Promise<string>;
}

const FULL_ACCESS: Access = { kind: 'full', until: null, renews: false, deleteAt: null, hasEmail: false };

function accessNow(deps: ServerDeps): Promise<Access> {
  return deps.access === undefined ? Promise.resolve(FULL_ACCESS) : deps.access();
}

function owes(access: Access): boolean {
  return access.kind === 'trial' || access.kind === 'read-only' || (access.kind === 'paid' && !access.renews);
}

async function factsOf(deps: ServerDeps, access: Access): Promise<AccessFacts | null> {
  const payUrl = owes(access) && deps.payUrl !== undefined ? await deps.payUrl(access) : '';
  return accessFacts(access, payUrl);
}

/** H4: a write while access has ended. Its message is the whole answer. */
class ReadOnly extends Error {}

const INSTRUCTIONS = TEXT.instructions.join('\n');

export const SERVER_INFO = {
  name: 'rolerecord',
  title: TEXT.server.title,
  version: '0.0.0',
  description: TEXT.server.description,
  websiteUrl: 'https://rolerecord.com',
};

export const REGISTERED_TOOL_COUNT = 10;

export const PROFILE_SCHEMA_URI = 'rolerecord://schema';
export const PROFILE_SCHEMA_MIME_TYPE = 'application/schema+json';

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Never a message: errors name the person and refusals quote the failing field.
// `bytes` only on `import_career_record`: a size per save would track how big
// one person's career is.
interface ToolNote {
  bytes?: number;
}

// The `rolerecord:` prefix marks a fault the client must act on, apart from a result.
function refusalText(refusal: RoleRecordRefusal): string {
  return `rolerecord: ${refusal.message}`;
}

function failureResult(error: unknown): CallToolResult {
  return errorResult(isRefusal(error) ? refusalText(error) : messageOf(error));
}

type ToolName = ReadToolName | WriteToolName;

type ReadToolName =
  | 'show_career_home'
  | 'get_career_record'
  | 'check_career_record'
  | 'show_career_record'
  | 'list_career_versions'
  | 'export_career_record'
  | 'get_career_schema';

type WriteToolName =
  | 'save_career_record'
  | 'restore_career_version'
  | 'import_career_record';

type ErrorKind =
  | 'store_unreadable'
  | 'store_unwritable'
  | 'document_rejected'
  | 'refused'
  | 'write_conflict'
  | 'read_only'
  | 'unknown';

// The message is read here and never recorded. Durable Object failures (storage
// cap, CPU-limit reset) have no sentinel yet and land in `unknown`.
function classify(error: unknown): ErrorKind {
  if (error instanceof ReadOnly) return 'read_only';
  const message = messageOf(error);
  // First: a rejected file contains `store_unreadable`'s sentinel text, but the
  // store is fine.
  if (isRefusal(error) && error.parameter === 'export') return 'document_rejected';
  if (isRefusal(error)) return 'refused';
  if (message.includes('is not valid JSON') || message.includes(STORE_UNREADABLE)) {
    return 'store_unreadable';
  }
  if (message.includes('ENOSPC') || message.includes('EACCES') || message.includes('EROFS')) {
    return 'store_unwritable';
  }
  // Trap: the stale-`baseVersion` refusal is a plain `Error`; as a refusal it
  // would be classed `refused` above and hide how often writes race.
  if (message.includes(UPDATE_CONFLICT)) return 'write_conflict';
  return 'unknown';
}

// A thrown failure must reach the model as a message, never a protocol crash.
// The only place a tool event is raised: MCP answers `200` either way.
function guard(
  deps: ServerDeps,
  tool: ToolName,
  run: (note: ToolNote) => CallToolResult,
): CallToolResult {
  const clock = deps.nowMs ?? Date.now;
  const note: ToolNote = {};
  const started = clock();
  let outcome: ToolOutcome = 'ok';
  let kind: ErrorKind | undefined;
  try {
    const result = run(note);
    [outcome, kind] = readOutcome(result);
    return result;
  } catch (error) {
    outcome = 'error';
    kind = classify(error);
    return failureResult(error);
  } finally {
    record(deps, tool, note, outcome, kind, Math.max(0, Math.round(clock() - started)));
  }
}

async function guardAsync(
  deps: ServerDeps,
  tool: ToolName,
  run: (note: ToolNote) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const clock = deps.nowMs ?? Date.now;
  const note: ToolNote = {};
  const started = clock();
  let outcome: ToolOutcome = 'ok';
  let kind: ErrorKind | undefined;
  try {
    const result = await run(note);
    [outcome, kind] = readOutcome(result);
    return result;
  } catch (error) {
    outcome = 'error';
    kind = classify(error);
    return failureResult(error);
  } finally {
    record(deps, tool, note, outcome, kind, Math.max(0, Math.round(clock() - started)));
  }
}

type ToolOutcome = 'ok' | 'error';

function readOutcome(result: CallToolResult): [ToolOutcome, ErrorKind | undefined] {
  if (result.isError !== true) return ['ok', undefined];
  // Safety net: no handler returns an error result today; refusals throw.
  return ['error', 'unknown'];
}

function record(
  deps: ServerDeps,
  tool: ToolName,
  note: ToolNote,
  outcome: ToolOutcome,
  kind: ErrorKind | undefined,
  ms: number,
): void {
  neverThrows(deps.audit ?? nullAuditSink).record({
    ev: 'tool',
    tool,
    outcome,
    ms,
    ...(kind !== undefined ? { kind } : {}),
    ...(note.bytes !== undefined ? { bytes: note.bytes } : {}),
    ...(deps.request !== undefined ? { rid: deps.request.rid } : {}),
    person: deps.tenantId,
  });
}

function withDocument(
  deps: ServerDeps,
  tool: ReadToolName,
  run: (stored: StoredDocument) => CallToolResult,
): CallToolResult {
  return guard(deps, tool, () => run(deps.store.read()));
}

interface WriteReport {
  readonly stored: SectionCounts;
  readonly changed: ChangedParts;
  /** Absent on `restore_career_version`: the person chose that version as it was. */
  readonly hints?: readonly string[];
}

interface WriteOutcome {
  readonly write: DocumentWrite;
  readonly report: WriteReport;
}

// The whole read-decide-save runs inside `store.update`, serialized per person
// and version-checked. A throwing callback saves nothing, so the stale
// `baseVersion` check must stay inside it.
async function serializedWrite(
  deps: ServerDeps,
  tool: WriteToolName,
  apply: (current: StoredDocument, note: ToolNote) => WriteOutcome,
): Promise<CallToolResult> {
  return guardAsync(deps, tool, async (note) => {
    const access = await accessNow(deps);
    if (access.kind === 'read-only') {
      throw new ReadOnly(`rolerecord: ${readOnlyText(access, deps.payUrl === undefined ? '' : await deps.payUrl(access))}`);
    }
    // A box, not a `let`: TypeScript would keep a `let` narrowed to `null`
    // across the closure's assignment.
    const box: { outcome: WriteOutcome | null } = { outcome: null };
    const after = await deps.store.update((current) => {
      box.outcome = apply(current, note);
      return box.outcome.write;
    });
    if (box.outcome === null) throw new Error('rolerecord: a write returned without storing.');
    return jsonResult({ version: after.version, ...box.outcome.report });
  });
}

// `null`, not the empty shell, on a never-written store: "nothing was there"
// and "every section was empty" are different counts.
function baseOf(current: StoredDocument): StoredDocument['document'] | null {
  return current.version === 0 ? null : current.document;
}

// `packages/core` has no clock of its own.
function asOfDay(deps: ServerDeps): string {
  return deps.now().slice(0, 10);
}

// Always show `comments`, so a record with none still shows where the first
// one goes.
function withComments(document: StoredDocument['document']): StoredDocument['document'] {
  return document.comments === undefined ? { ...document, comments: [] } : document;
}

// A plain `Error`, not a refusal: see `classify`.
function staleWrite(stored: number): Error {
  return new Error(
    `rolerecord: the record ${UPDATE_CONFLICT}; it is at version ${String(stored)} - ` +
      'read it again and resend',
  );
}

// Pretty-printed: people read these in the chat window.
function jsonResult(value: unknown): CallToolResult {
  return textResult(JSON.stringify(value, null, 2));
}

const RECORD_VIEW = recordView(VIEW_SHELL);
const HOME_VIEW = homeView(HOME_SHELL);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });

  // The order they are registered in is the order a client meets them.
  server.registerTool(
    'show_career_home',
    {
      title: TEXT.tools.show_career_home.title,
      description: TEXT.tools.show_career_home.description,
      inputSchema: showCareerHomePayloadSchema,
      annotations: { title: TEXT.tools.show_career_home.title, ...READ_ONLY },
      _meta: { ui: { resourceUri: HOME_VIEW_URI }, 'ui/resourceUri': HOME_VIEW_URI },
    },
    () =>
      guardAsync(deps, 'show_career_home', async () => {
        const home = homeFacts(deps.store.read());
        const access = await factsOf(deps, await accessNow(deps));
        return { content: [{ type: 'text', text: homeLine(home, access) }], structuredContent: { ...home, ...(access === null ? {} : { access }) } };
      }),
  );

  server.registerTool(
    'get_career_record',
    {
      title: TEXT.tools.get_career_record.title,
      description: TEXT.tools.get_career_record.description,
      inputSchema: getCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.get_career_record.title, ...READ_ONLY },
    },
    () =>
      withDocument(deps, 'get_career_record', (stored) =>
        jsonResult({
          version: stored.version,
          updatedAt: stored.updatedAt,
          experience: computeExperience(stored.document, asOfDay(deps)),
          record: withComments(stored.document),
        }),
      ),
  );

  server.registerTool(
    'save_career_record',
    {
      title: TEXT.tools.save_career_record.title,
      description: TEXT.tools.save_career_record.description,
      inputSchema: saveCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.save_career_record.title, ...WRITE },
    },
    ({ changes, baseVersion, note }) =>
      serializedWrite(deps, 'save_career_record', (current) => {
        if (current.version !== baseVersion) throw staleWrite(current.version);
        const base = baseOf(current);
        const written = putDocument({ base, document: applyChanges(base, changes) });
        return {
          write: { document: written.document, note },
          report: { stored: written.counts, changed: written.changed, hints: written.hints },
        };
      }),
  );

  // A save's whole write path, with nothing read or stored.
  server.registerTool(
    'check_career_record',
    {
      title: TEXT.tools.check_career_record.title,
      description: TEXT.tools.check_career_record.description,
      inputSchema: checkCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.check_career_record.title, ...READ_ONLY },
    },
    ({ record }) =>
      guard(deps, 'check_career_record', () => {
        const checked = putDocument({ base: null, document: record });
        return jsonResult({ hints: checked.hints, empty: checked.empty });
      }),
  );

  server.registerTool(
    'show_career_record',
    {
      title: TEXT.tools.show_career_record.title,
      description: TEXT.tools.show_career_record.description,
      inputSchema: showCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.show_career_record.title, ...READ_ONLY },
      // Both keys, as the MCP Apps SDK writes them: some hosts read the older one.
      _meta: { ui: { resourceUri: RECORD_VIEW_URI }, 'ui/resourceUri': RECORD_VIEW_URI },
    },
    () =>
      guardAsync(deps, 'show_career_record', async () => {
        const stored = deps.store.read();
        const access = await accessNow(deps);
        const editable = access.kind !== 'read-only';
        const notice = editable ? null : await factsOf(deps, access);
        const counts = Object.entries(stored.document)
          .flatMap(([key, value]) => (Array.isArray(value) ? [`${key} ${value.length}`] : []))
          .join(', ');
        const record = withComments(stored.document);
        // `content` is the model's and a text-only host's; the view reads
        // `structuredContent`, which stays out of the model's context.
        return {
          content: [
            { type: 'text', text: `Version ${stored.version}: ${counts}.${notice === null ? '' : ` ${notice.line}`}` },
            { type: 'text', text: renderCareerRecord(stored.document, asOfDay(deps)) },
          ],
          structuredContent: {
            version: stored.version,
            record,
            page: renderCareerRecordParts(record, asOfDay(deps), { editable }).body,
            editable,
            notice,
          },
        };
      }),
  );

  // The history is read off the version rows, never their bodies, so one
  // unreadable version cannot take the listing down.
  server.registerTool(
    'list_career_versions',
    {
      title: TEXT.tools.list_career_versions.title,
      description: TEXT.tools.list_career_versions.description,
      inputSchema: listCareerVersionsPayloadSchema,
      annotations: { title: TEXT.tools.list_career_versions.title, ...READ_ONLY },
    },
    () =>
      guard(deps, 'list_career_versions', () => {
        const versions = deps.store.versions();
        return jsonResult({ current: versions[0]?.version ?? 0, versions });
      }),
  );

  // An undo is an ordinary write; its counts are taken against the record it replaced.
  server.registerTool(
    'restore_career_version',
    {
      title: TEXT.tools.restore_career_version.title,
      description: TEXT.tools.restore_career_version.description,
      inputSchema: restoreCareerVersionPayloadSchema,
      annotations: { title: TEXT.tools.restore_career_version.title, ...WRITE },
    },
    ({ version }) =>
      serializedWrite(deps, 'restore_career_version', (current) => {
        const kept = deps.store.version(version);
        if (kept === null) refuseUnkept(deps, version);
        const written = putDocument({ base: baseOf(current), document: kept.document });
        return {
          write: { document: written.document, note: `restored version ${String(version)}` },
          report: { stored: written.counts, changed: written.changed },
        };
      }),
  );

  server.registerTool(
    'export_career_record',
    {
      title: TEXT.tools.export_career_record.title,
      description: TEXT.tools.export_career_record.description,
      inputSchema: exportCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.export_career_record.title, ...READ_ONLY },
    },
    () =>
      withDocument(deps, 'export_career_record', (stored) => {
        const file = exportDocument(stored.document, deps.tenantId, deps.now());
        const text = JSON.stringify(file, null, 2);
        const filename = `rolerecord-export-${file.exportedAt.slice(0, 10)}.json`;
        return {
          content: [
            {
              type: 'text',
              text:
                `the whole career record as one file: ${filename}, ` +
                `${String(utf8Bytes(text))} bytes, record version ${String(stored.version)}.`,
            },
            {
              type: 'resource',
              resource: { uri: `rolerecord://export/${filename}`, mimeType: 'application/json', text },
            },
          ],
        };
      }),
  );

  // `restoreDocument` checks the envelope; the record inside goes through `putDocument`.
  server.registerTool(
    'import_career_record',
    {
      title: TEXT.tools.import_career_record.title,
      description: TEXT.tools.import_career_record.description,
      inputSchema: importCareerRecordPayloadSchema,
      annotations: { title: TEXT.tools.import_career_record.title, ...WRITE },
    },
    // `export` is a reserved word; the wire key is untouched.
    ({ export: file }) =>
      serializedWrite(deps, 'import_career_record', (current, note) => {
        // The size first, so a refused file is still recorded as having arrived.
        note.bytes = utf8Bytes(JSON.stringify(file));
        const written = putDocument({ base: baseOf(current), document: restoreDocument(file) });
        return {
          write: { document: written.document, note: 'restored from export' },
          report: { stored: written.counts, changed: written.changed, hints: written.hints },
        };
      }),
  );

  // The same bytes of `docs/profile-schema.json` as the tool, the resource and
  // `save_career_record`'s `$defs.record`.
  server.registerTool(
    'get_career_schema',
    {
      title: TEXT.tools.get_career_schema.title,
      description: TEXT.tools.get_career_schema.description,
      inputSchema: getCareerSchemaPayloadSchema,
      annotations: { title: TEXT.tools.get_career_schema.title, ...READ_ONLY },
    },
    () => guard(deps, 'get_career_schema', () => textResult(PROFILE_SCHEMA_TEXT)),
  );

  server.registerResource(
    'career-record-schema',
    PROFILE_SCHEMA_URI,
    {
      title: TEXT.resources[PROFILE_SCHEMA_URI].title,
      description: TEXT.resources[PROFILE_SCHEMA_URI].description,
      mimeType: PROFILE_SCHEMA_MIME_TYPE,
      annotations: { audience: ['assistant'] },
    },
    () => ({
      contents: [{ uri: PROFILE_SCHEMA_URI, mimeType: PROFILE_SCHEMA_MIME_TYPE, text: PROFILE_SCHEMA_TEXT }],
    }),
  );

  server.registerResource(
    'career-record-view',
    RECORD_VIEW_URI,
    {
      title: TEXT.resources[RECORD_VIEW_URI].title,
      description: TEXT.resources[RECORD_VIEW_URI].description,
      mimeType: RECORD_VIEW_MIME_TYPE,
    },
    () => ({
      contents: [{ uri: RECORD_VIEW_URI, mimeType: RECORD_VIEW_MIME_TYPE, text: RECORD_VIEW }],
    }),
  );

  server.registerResource(
    'career-home-view',
    HOME_VIEW_URI,
    {
      title: TEXT.resources[HOME_VIEW_URI].title,
      description: TEXT.resources[HOME_VIEW_URI].description,
      mimeType: RECORD_VIEW_MIME_TYPE,
    },
    () => ({
      contents: [
        { uri: HOME_VIEW_URI, mimeType: RECORD_VIEW_MIME_TYPE, text: HOME_VIEW, _meta: { ui: { permissions: { clipboardWrite: {} } } } },
      ],
    }),
  );

  // We never send a list-changed notification: a client refreshes on its own.
  server.server.registerCapabilities({
    tools: { listChanged: false },
    resources: { listChanged: false },
  });

  return server;
}

// Kept versions are contiguous (pruning drops the lowest), so a range says it all.
function refuseUnkept(deps: ServerDeps, version: number): never {
  const kept = deps.store.versions();
  const oldest = kept[kept.length - 1];
  const newest = kept[0];
  if (oldest === undefined || newest === undefined) {
    refuse('version', `${String(version)} is not a kept version; nothing has been stored yet`);
  }
  refuse(
    'version',
    `${String(version)} is not a kept version; ${String(oldest.version)} to ` +
      `${String(newest.version)} are kept`,
  );
}
