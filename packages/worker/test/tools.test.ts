// The tools over `createMemoryStore()` and an in-memory transport: the same
// handlers `workerd` runs, without OAuth per call. `mcp.test.ts` covers the real route.
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  EMPTY_DOCUMENT,
  PROFILE_SCHEMA_TEXT,
  STORED_DOCUMENT_VERSION,
  type ProfileDocument,
  canonicalJson,
} from '@graphlog/core';
import {
  AUDIT_TOOL_OUTCOMES,
  AUDIT_TOOLS,
  type AuditEvent,
  type AuditSink,
  REGISTERED_TOOLS,
} from '../src/audit.js';
import {
  createServer,
  PROFILE_SCHEMA_MIME_TYPE,
  PROFILE_SCHEMA_URI,
} from '../src/server.js';
import { createMemoryStore, KEPT_VERSIONS, type DocumentStore } from '../src/store.js';
import TEXT from '../src/surface-text.json' with { type: 'json' };
import {
  buildFullDocument,
  buildTestDocument,
  contentOf,
  expectOk,
  isErrorOf,
  NOW,
  resourceTextOf,
  TENANT,
  textOf,
  TOOLS,
  withHeadline,
  asChanges,
} from './harness.js';

const NO_EXPERIENCE = {
  asOf: NOW.slice(0, 10),
  total: { months: 0, text: '0 months', short: '0 months', approximate: false },
  roles: [],
  counting: [],
};

interface Seat {
  readonly client: Client;
  readonly store: DocumentStore;
  readonly logged: AuditEvent[];
}

async function seat(
  initial: ProfileDocument | null = null,
  now: () => string = () => NOW,
): Promise<Seat> {
  const store = createMemoryStore(initial, { now });
  const logged: AuditEvent[] = [];
  const audit: AuditSink = {
    record(event: AuditEvent): void {
      logged.push(event);
    },
  };
  const server = createServer({ store, tenantId: TENANT, now, audit });
  const client = new Client({ name: 'graphlog-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, store, logged };
}

async function call(
  seated: Seat,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await seated.client.callTool({ name, arguments: args });
  expect(isErrorOf(result), `${name}: ${textOf(result)}`).toBe(false);
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

async function refuse(
  seated: Seat,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = await seated.client.callTool({ name, arguments: args });
  expect(isErrorOf(result), `${name} was taken: ${textOf(result)}`).toBe(true);
  return textOf(result);
}

/** Reads, then writes against what it read, as every client must. */
async function put(
  seated: Seat,
  document: ProfileDocument,
  note = 'the whole career',
): Promise<Record<string, unknown>> {
  const current = await call(seated, 'get_career_record');
  return call(seated, 'save_career_record', { changes: asChanges(document), baseVersion: current['version'], note });
}

function exportedPart(result: unknown): { uri?: string; text?: string } {
  return contentOf(result).find((part) => part.type === 'resource')?.resource ?? {};
}

function exportedDocument(result: unknown): {
  exportedAt: string;
  schemaVersion: number;
  record: ProfileDocument;
} {
  const text = exportedPart(result).text ?? '';
  expect(text.length, 'export_career_record attached no document').toBeGreaterThan(0);
  return JSON.parse(text) as {
    exportedAt: string;
    schemaVersion: number;
    record: ProfileDocument;
  };
}

/** Two record comments: the Acme title settled, and a note about the whole record without a date. */
function withComments(document: ProfileDocument): ProfileDocument {
  return {
    ...document,
    comments: [
      {
        about: 'the title of the 2020-2021 role at Acme Corp',
        note: 'CV 2021 says Engineer, LinkedIn says Senior Engineer; they confirmed Engineer.',
        date: '2026-09-01',
      },
      { about: 'the whole record', note: 'Contract work before 2018 is left out on purpose.' },
    ],
  };
}

describe('the tools [story:R1, R2, R3, R4, R5]', () => {
  // No description is pinned here: C470 holds their rules.
  it('C669 - #67 #68 #71 #77 #83 #84 #89 #85 #86 #87 #247 the ten tools are registered in order with the parameters and annotations they publish', async () => {
    const { tools } = await (await seat()).client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([...TOOLS]);
    // The Worker's request rows name only these; any other name is `other`.
    expect([...REGISTERED_TOOLS]).toEqual([...TOOLS]);

    // Without `note` a version has no history line; without `baseVersion`, no stale check.
    const required = (name: string): string[] =>
      (tools.find((tool) => tool.name === name)?.inputSchema as { required?: string[] }).required ??
      [];
    const properties = (name: string): string[] =>
      Object.keys(
        (tools.find((tool) => tool.name === name)?.inputSchema as { properties?: Record<string, unknown> })
          .properties ?? {},
      );
    expect(required('save_career_record').sort()).toEqual(['baseVersion', 'changes', 'note']);
    expect(required('restore_career_version')).toEqual(['version']);
    expect(required('import_career_record')).toEqual(['export']);
    expect(required('check_career_record')).toEqual(['record']);
    // An argument nobody needs is one a model has to decide about.
    for (const name of [
      'show_career_home',
      'get_career_record',
      'list_career_versions',
      'export_career_record',
      'get_career_schema',
      'show_career_record',
    ]) {
      expect(required(name), name).toEqual([]);
      expect(properties(name), name).toEqual([]);
    }

    const annotations = (name: string): Record<string, unknown> =>
      (tools.find((tool) => tool.name === name)?.annotations ?? {}) as Record<string, unknown>;
    for (const name of [
      'show_career_home',
      'get_career_record',
      'list_career_versions',
      'export_career_record',
      'get_career_schema',
      'show_career_record',
      'check_career_record',
    ]) {
      expect(annotations(name)['readOnlyHint'], name).toBe(true);
    }
    expect(annotations('save_career_record')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(annotations('import_career_record')).toMatchObject({
      destructiveHint: true,
      idempotentHint: false,
    });
  });

  // A `.describe()` applied before a wrapper publishes at `anyOf[0].description`,
  // which no client shows, so this is shallow on purpose. Read off `listTools`,
  // not the Zod schema: the SDK rebuilds the schema on its way out.
  it('C675 - #67 #247 every published parameter carries its own description a client can read', async () => {
    const { tools } = await (await seat()).client.listTools();
    const schemaOf = (name: string): Record<string, unknown> =>
      (tools.find((tool) => tool.name === name)?.inputSchema ?? {}) as Record<string, unknown>;

    const properties = (schema: Record<string, unknown>): Record<string, { description?: string }> =>
      (schema['properties'] ?? {}) as Record<string, { description?: string }>;

    for (const where of [
      'save_career_record',
      'check_career_record',
      'restore_career_version',
      'import_career_record',
    ]) {
      const published = properties(schemaOf(where));
      expect(Object.keys(published).length, where).toBeGreaterThan(0);
      for (const [name, property] of Object.entries(published)) {
        expect(property.description ?? '', `${where}.${name}`).not.toBe('');
      }
    }

    // The record's description is the schema file's root sentence, so the two cannot drift.
    const record = (schemaOf('save_career_record')['$defs'] as Record<string, { description?: string }>)['record'];
    const recordDescription = record?.description ?? '';
    expect(recordDescription).not.toBe('');
    expect(PROFILE_SCHEMA_TEXT).toContain(JSON.stringify(recordDescription).slice(1, -1));

    const sections = (record ?? {}) as {
      properties?: Record<string, { description?: string; items?: { description?: string } }>;
    };
    for (const section of ['roles', 'projects', 'skills', 'stories', 'goals']) {
      expect(sections.properties?.[section]?.description ?? '', section).not.toBe('');
    }
  });

  // `AUDIT_TOOLS` is closed, so a tool missing from it records nothing while the
  // call still works. `tsc` catches a registered name missing from the enum; this
  // case proves the name reaches the row. Retired names stay for rows already stored.
  it('C670 - #67 #71 #83 #247 every one of the ten raises a tool event under its own name', async () => {
    const seated = await seat();

    await call(seated, 'get_career_record');
    expectOk(await seated.client.callTool({ name: 'show_career_home', arguments: {} }));
    await put(seated, buildFullDocument());
    await call(seated, 'check_career_record', { record: buildFullDocument() });
    // Text, not JSON, so not through `call`.
    const shown = await seated.client.callTool({ name: 'show_career_record', arguments: {} });
    expect(isErrorOf(shown), textOf(shown)).toBe(false);
    await call(seated, 'list_career_versions');
    await call(seated, 'restore_career_version', { version: 1 });
    const exported = await seated.client.callTool({ name: 'export_career_record', arguments: {} });
    await seated.client.callTool({
      name: 'import_career_record',
      arguments: { export: exportedDocument(exported) },
    });
    expectOk(await seated.client.callTool({ name: 'get_career_schema', arguments: {} }));

    // `put` reads before it writes, so the list carries one extra
    // `get_career_record` in front of the write.
    expect(seated.logged.map((one) => (one as { tool?: string }).tool)).toEqual([
      'get_career_record',
      ...TOOLS,
    ]);
    expect(seated.logged.every((one) => (one as { person?: string }).person === TENANT)).toBe(true);
    expect(seated.logged.filter((one) => (one as { outcome?: string }).outcome !== 'ok')).toEqual(
      [],
    );
    // Only the import logs bytes: per-save byte counts would track one person's career size.
    const bytes = seated.logged.filter((one) => (one as { bytes?: number }).bytes !== undefined);
    expect(bytes.map((one) => (one as { tool?: string }).tool)).toEqual(['import_career_record']);

    // `timeline_refresh` was never in the enum.
    for (const retired of [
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
    ]) {
      expect(AUDIT_TOOLS, retired).toContain(retired);
      expect(TOOLS, retired).not.toContain(retired);
    }
    expect(AUDIT_TOOLS).not.toContain('timeline_refresh');
    expect(AUDIT_TOOL_OUTCOMES).toContain('empty_store');
  });

  it('C839 - #67 get_career_record on an empty store is the empty shell at version 0', async () => {
    const seated = await seat();

    const read = await call(seated, 'get_career_record');
    expect(read).toEqual({
      version: 0,
      updatedAt: null,
      experience: NO_EXPERIENCE,
      record: { ...EMPTY_DOCUMENT, comments: [] },
    });
    expect(read['record']).toEqual({
      header: { headline: '', summary: '' },
      roles: [],
      careerBreaks: [],
      education: [],
      projects: [],
      skills: [],
      certifications: [],
      languages: [],
      stories: [],
      goals: [],
      comments: [],
    });
    expect(seated.logged.map((one) => (one as { outcome?: string }).outcome)).toEqual(['ok']);

    expect(await call(seated, 'list_career_versions')).toEqual({ current: 0, versions: [] });
    const exported = await seated.client.callTool({ name: 'export_career_record', arguments: {} });
    expect(isErrorOf(exported), textOf(exported)).toBe(false);
    expect(exportedDocument(exported).record).toEqual(EMPTY_DOCUMENT);
  });

  it('C921 - #83 at version 0 the answer is one text part, the empty shell, and a write moves it to version 1', async () => {
    const seated = await seat();
    const parts = contentOf(await seated.client.callTool({ name: 'get_career_record', arguments: {} }));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.type).toBe('text');
    expect(JSON.parse(parts[0]?.text ?? '')).toEqual({
      version: 0,
      updatedAt: null,
      experience: NO_EXPERIENCE,
      record: { ...EMPTY_DOCUMENT, comments: [] },
    });

    await put(seated, buildTestDocument(), 'the first write');
    expect((await call(seated, 'get_career_record'))['version']).toBe(1);
  });

  // With no item ids there is no diff: the counts are what show a role dropped
  // while re-emitting the record. `projects` is two numbers, never a total, so
  // flattening into the top level shows.
  it('C840 - #67 #89 save_career_record answers with what it stored, projects in both homes', async () => {
    const seated = await seat();

    // No `was` on a first write: "nothing was there" differs from "every section was empty".
    const first = await put(seated, buildFullDocument(), 'the CV, whole');
    expect(first['version']).toBe(1);
    expect(first['stored']).toEqual({
      roles: { count: 2 },
      careerBreaks: { count: 1 },
      education: { count: 1 },
      projects: { nested: 1, standalone: 1 },
      skills: { count: 2 },
      certifications: { count: 1 },
      languages: { count: 2 },
      stories: { count: 1 },
      goals: { count: 1 },
      comments: { count: 0 },
    });
    // No hint: the write reads no result's words.
    expect(first['hints']).toEqual([]);

    const career = buildFullDocument();
    const shrunk: ProfileDocument = { ...career, roles: [career.roles[1] as never] };
    const second = await put(seated, shrunk, 'dropped a job by mistake');
    expect(second['version']).toBe(2);
    expect(second['stored']).toMatchObject({
      roles: { count: 1, was: 2 },
      projects: { nested: 0, standalone: 1, was: { nested: 1, standalone: 1 } },
    });

    expect(seated.store.read().document.roles).toHaveLength(1);
    expect(seated.store.read().version).toBe(2);
  });

  it('C851 - #68 #89 one thin document comes back with every hint kind and projects in both homes', async () => {
    const seated = await seat();

    // Not a `ProfileDocument`: the unknown field is what a model's best guess sends.
    const thin: Record<string, unknown> = {
      header: { headline: '', summary: 'Ten years on payment systems.' },
      roles: [
        {
          title: 'Backend Engineer',
          organization: 'Premco',
          description: 'Ran the payments platform and the team around it.',
          // No `start` or `end`: the date hint.
          skills: [],
          // No digit, and no hint for it.
          results: ['led the migration off the old gateway'],
          projects: [],
          // An unknown scalar: dropped, with no item or field count in the hint.
          seniority: 'staff',
        },
      ],
      careerBreaks: [],
      education: [],
      // Both top-level (the flattening); only the first is dated.
      projects: [
        {
          name: 'Gateway cutover',
          description: 'Moved every merchant onto the new processor.',
          start: '2023',
          skills: [],
          results: ['moved 400 merchants in 9 months'],
        },
        {
          name: 'Open ledger',
          description: 'A small double-entry library, used by two other teams.',
          skills: [],
          results: ['2 teams adopted it'],
        },
      ],
      skills: [],
      certifications: [],
      languages: [],
      stories: [],
      goals: [],
    };

    const current = await call(seated, 'get_career_record');
    const answer = await call(seated, 'save_career_record', {
      changes: asChanges(thin),
      baseVersion: current['version'],
      note: 'the CV as it arrived',
    });
    expect(answer['version']).toBe(1);

    expect(answer['stored']).toEqual({
      roles: { count: 1 },
      careerBreaks: { count: 0 },
      education: { count: 0 },
      projects: { nested: 0, standalone: 2 },
      skills: { count: 0 },
      certifications: { count: 0 },
      languages: { count: 0 },
      stories: { count: 0 },
      goals: { count: 0 },
      comments: { count: 0 },
    });

    const hints = answer['hints'] as string[];
    expect(hints).toEqual([
      'roles[0].seniority: not a field of the record - dropped',
      'header.headline: blank',
      'roles[0]: no date',
      'projects[1]: no date',
    ]);

    // Per kind, so a failure names the missing fact.
    for (const kind of ['not a field of the record - dropped', ': blank', ': no date']) {
      expect(
        hints.some((hint) => hint.includes(kind)),
        kind,
      ).toBe(true);
    }

    expect(Object.keys(seated.store.read().document.roles[0] ?? {})).not.toContain('seniority');
  });

  it('C1224 - #422 check_career_record answers what a save would, with each entry\'s empty fields, and stores nothing', async () => {
    const seated = await seat();
    const draft = { ...buildTestDocument(), certifications: [{ name: 'AWS Certified Developer', skills: [] }] };
    const checked = await call(seated, 'check_career_record', { record: { ...draft, seniority: 'staff' } });
    expect(Object.keys(checked)).toEqual(['hints', 'empty']);
    expect(checked['hints']).toContain('seniority: not a field of the record - dropped');
    expect(checked['hints']).toContain('certifications[0]: no date');
    expect((checked['empty'] as Record<string, string[]>)['certifications[0]']).toEqual([
      'issuer',
      'issued',
      'expires',
      'identifier',
      'url',
      'skills',
    ]);
    expect(seated.store.read().version).toBe(0);

    const refused = await refuse(seated, 'check_career_record', { record: { ...draft, roles: [{ title: 'x' }] } });
    expect(refused).toMatch(/^rolerecord: roles\[0\]\./);
    expect(seated.store.read().version).toBe(0);
  });

  // Checked inside `store.update`'s callback, so no write built on version N
  // lands on N+1, and a callback that throws stores nothing.
  it('C841 - #67 a save_career_record quoting a version that has moved is not stored', async () => {
    const seated = await seat();
    await put(seated, buildTestDocument(), 'the first write');
    const current = seated.store.read();
    expect(current.version).toBe(1);

    const stale = await refuse(seated, 'save_career_record', {
      changes: asChanges(withHeadline(buildTestDocument(), 'written against the version before')),
      baseVersion: 0,
      note: 'a second client, one read behind',
    });
    expect(stale).toBe(
      'rolerecord: the record changed while this update was in flight; it is at version 1 - ' +
        'read it again and resend',
    );

    expect(seated.store.read()).toEqual(current);
    expect(seated.store.versions()).toHaveLength(1);
    expect(seated.logged.at(-1)).toMatchObject({
      tool: 'save_career_record',
      outcome: 'error',
      kind: 'write_conflict',
    });

    const ok = await put(seated, withHeadline(buildTestDocument(), 'read again'), 'resent');
    expect(ok['version']).toBe(2);
  });

  // `bytes` and `current` come off the version rows, not a parse, so one version
  // that fails to parse cannot take the listing down.
  it('C842 - #67 list_career_versions is newest first, with the note and the bytes', async () => {
    const seated = await seat();
    await put(seated, buildTestDocument(), 'the first write');
    await put(seated, buildFullDocument(), 'the whole CV');

    const listed = await call(seated, 'list_career_versions');
    expect(listed['current']).toBe(2);
    const versions = listed['versions'] as {
      version: number;
      savedAt: string;
      note: string;
      bytes: number;
    }[];
    expect(versions.map((one) => one.version)).toEqual([2, 1]);
    expect(versions.map((one) => one.note)).toEqual(['the whole CV', 'the first write']);
    expect(versions.every((one) => one.savedAt === NOW)).toBe(true);
    expect(versions[0]?.bytes).toBeGreaterThan(versions[1]?.bytes ?? 0);
    expect(versions[1]?.bytes).toBeGreaterThan(100);
    expect(Object.keys(versions[0] ?? {}).sort()).toEqual([
      'bytes',
      'note',
      'savedAt',
      'version',
    ]);
  });

  // A restore goes through `putDocument`, so a kept version that no longer fits
  // the schema is declined. Counts are against the replaced document; no hints,
  // since the version was hinted when written.
  it('C843 - #67 restore_career_version stores a kept version again and declines one that is not kept', async () => {
    const seated = await seat();
    await put(seated, buildFullDocument(), 'the whole CV');
    await put(seated, buildTestDocument(), 'trimmed it right down');

    const restored = await call(seated, 'restore_career_version', { version: 1 });
    expect(restored['version']).toBe(3);
    expect(restored['stored']).toMatchObject({
      roles: { count: 2, was: 1 },
      projects: { nested: 1, standalone: 1, was: { nested: 0, standalone: 0 } },
    });
    expect(restored['hints']).toBeUndefined();
    expect(seated.store.read().document).toEqual(buildFullDocument());
    expect(seated.store.versions()[0]?.note).toBe('restored version 1');

    // Kept versions are contiguous, so a range says the same as the list.
    expect(await refuse(seated, 'restore_career_version', { version: 9 })).toBe(
      'rolerecord: version: 9 is not a kept version; 1 to 3 are kept',
    );
    expect(seated.store.read().version).toBe(3);

    const fresh = await seat();
    expect(await refuse(fresh, 'restore_career_version', { version: 1 })).toBe(
      'rolerecord: version: 1 is not a kept version; nothing has been stored yet',
    );
  });

  it('C1091 - #93 emptying the record keeps the replaced version, restorable until six more writes', async () => {
    // "Until six more writes" is this number less one.
    expect(KEPT_VERSIONS).toBe(7);
    const seated = await seat();
    await put(seated, buildFullDocument(), 'the whole CV');
    const emptied = await put(seated, { ...EMPTY_DOCUMENT, comments: [] }, 'emptied the record');
    expect(emptied['version']).toBe(2);
    expect(emptied['stored']).toMatchObject({ roles: { count: 0, was: 2 } });

    for (const n of [3, 4, 5, 6, 7]) await put(seated, { ...EMPTY_DOCUMENT, comments: [] }, `write ${String(n)}`);
    await call(seated, 'restore_career_version', { version: 1 });
    expect(seated.store.read().document).toEqual(buildFullDocument());

    expect(await refuse(seated, 'restore_career_version', { version: 1 })).toBe(
      'rolerecord: version: 1 is not a kept version; 2 to 8 are kept',
    );
  });

  // The person is told what was stored: an item edited beyond what they agreed to must show.
  it('C1195 - #317 every write answers with what it changed against the version it replaced', async () => {
    const seated = await seat();
    const before = withComments(buildFullDocument());
    await put(seated, before, 'the whole CV and its comments');

    const [first, second] = before.comments ?? [];
    const after: ProfileDocument = {
      ...before,
      comments: [
        first as never,
        { ...second, note: `${second?.note ?? ''} One more sentence.` } as never,
        { about: 'the whole record', note: 'Open to hybrid work.' },
      ],
    };
    const saved = await put(seated, after, 'the answers they agreed to store');
    expect(saved['changed']).toEqual({ comments: 2 });
    expect(saved['stored']).toMatchObject({ comments: { count: 3, was: 2 } });

    expect((await put(seated, after, 'nothing new'))['changed']).toEqual({});
    expect((await call(seated, 'restore_career_version', { version: 1 }))['changed']).toEqual({ comments: 2 });
    const imported = await call(seated, 'import_career_record', {
      export: { tenantId: TENANT, exportedAt: NOW, schemaVersion: STORED_DOCUMENT_VERSION, record: after },
    });
    expect(imported['changed']).toEqual({ comments: 2 });
  });

  it('C1274 - #595 save_career_record stores what its changes name and every other item byte for byte as stored', async () => {
    const seated = await seat();
    await put(seated, withComments(buildFullDocument()), 'the CV, whole');
    const before = seated.store.read();
    const comments = before.document.comments ?? [];
    const added = { about: 'the whole record', note: 'Certifications still to add.' };
    const saved = await call(seated, 'save_career_record', {
      changes: [{ path: `comments[${String(comments.length)}]`, value: added }],
      baseVersion: before.version,
      note: 'noted the certifications left to add',
    });
    expect(saved['changed']).toEqual({ comments: 1 });
    const after = seated.store.read();
    expect(after.version).toBe(before.version + 1);
    expect(canonicalJson(after.document.comments)).toBe(canonicalJson([...comments, added]));
    expect(canonicalJson({ ...after.document, comments: [] })).toBe(canonicalJson({ ...before.document, comments: [] }));

    const refused = await refuse(seated, 'save_career_record', {
      changes: [{ path: 'stories[40]', value: null }],
      baseVersion: after.version,
      note: 'a removal of nothing',
    });
    expect(refused).toBe('rolerecord: changes[0].path: nothing stored there to remove');
    expect(seated.store.read().version).toBe(after.version);
  });

  // The clock moves between writes, so a date the server supplied would show.
  it('C965 - #89 #247 save_career_record stores a comment date exactly as sent, and restores carry it unchanged', async () => {
    let now = NOW;
    const seated = await seat(null, () => now);
    const answered = withComments(buildFullDocument());

    await put(seated, buildFullDocument(), 'the whole CV, before any comment was recorded');
    now = '2026-09-24T12:00:00.000Z';
    const written = await put(seated, answered, 'the comments they confirmed');
    expect(written['hints']).toEqual([]);
    const read = (await call(seated, 'get_career_record'))['record'] as ProfileDocument;
    expect(read.comments).toEqual(answered.comments);
    expect(read.comments?.[0]?.date).toBe('2026-09-01');
    expect(read.comments?.[1]).not.toHaveProperty('date');

    now = '2026-09-25T12:00:00.000Z';
    const dropped = await put(seated, { ...buildFullDocument(), comments: [] }, 'a correction that cleared the comments');
    expect(dropped['stored']).toMatchObject({ comments: { count: 0, was: 2 } });
    expect(JSON.stringify(dropped['hints'])).not.toContain('comments');

    await call(seated, 'restore_career_version', { version: 2 });
    expect(JSON.stringify(seated.store.read().document.comments)).toBe(JSON.stringify(answered.comments));
    const restored = await call(seated, 'import_career_record', {
      export: {
        tenantId: TENANT,
        exportedAt: NOW,
        schemaVersion: STORED_DOCUMENT_VERSION,
        record: answered,
      },
    });
    expect(restored['hints']).toEqual([]);
    expect(JSON.stringify(seated.store.read().document.comments)).toBe(JSON.stringify(answered.comments));
  });

  it('C998 - #85 over the real route a check-in result objects are stored as sent, read back, shown on the page and carried through an export, and a version of lines alone still restores', async () => {
    const seated = await seat();
    const lines = buildFullDocument();
    await put(seated, lines, 'the whole CV, lines alone');

    const [first, ...rest] = lines.roles;
    const checkedIn: ProfileDocument = {
      ...lines,
      roles: [
        {
          ...first!,
          results: [
            ...first!.results,
            { result: 'stock errors down from 3% to 1%', whose: 'team', contribution: 'wrote the release checklist', gaps: [] },
            { result: 'month-end close takes about 3 days', whose: 'theirs', gaps: ['no_baseline'] },
            { result: 'onboarding moved to a self-serve portal', whose: 'team', gaps: ['no_own_part'] },
          ],
        },
        ...rest,
      ],
    };
    const written = await put(seated, checkedIn, 'the check-in');
    expect(written['hints']).toEqual([]);

    const read = (await call(seated, 'get_career_record'))['record'] as ProfileDocument;
    expect(read.roles[0]?.results).toEqual(checkedIn.roles[0]?.results);

    const current = await call(seated, 'get_career_record');
    const filled = await call(seated, 'save_career_record', {
      changes: [
        { path: `roles[0].results[${String(checkedIn.roles[0]!.results.length)}]`, value: { result: 'queue at 2 days', whose: 'theirs' } },
      ],
      baseVersion: current['version'],
      note: 'one more, sent without gaps',
    });
    expect(filled['hints']).toEqual([]);
    const withFilled = (await call(seated, 'get_career_record'))['record'] as ProfileDocument;
    expect(withFilled.roles[0]?.results.at(-1)).toEqual({ result: 'queue at 2 days', whose: 'theirs', gaps: [] });

    const shown = await seated.client.callTool({ name: 'show_career_record', arguments: {} });
    const [, page] = contentOf(shown).map((part) => part.text ?? '');
    for (const mark of ['team result', 'own part: wrote the release checklist', 'no baseline', 'own part not stated']) {
      expect(page, mark).toContain(mark);
    }

    const exported = exportedDocument(await seated.client.callTool({ name: 'export_career_record', arguments: {} }));
    expect(exported.record.roles[0]?.results).toEqual(withFilled.roles[0]?.results);
    const moved = await seat();
    const restored = await call(moved, 'import_career_record', { export: exported });
    expect(restored['hints']).toEqual([]);
    expect(moved.store.read().document.roles[0]?.results).toEqual(withFilled.roles[0]?.results);

    await call(seated, 'restore_career_version', { version: 1 });
    expect(seated.store.read().document.roles[0]?.results).toEqual(lines.roles[0]?.results);

    const again = await call(seated, 'get_career_record');
    const bad = await refuse(seated, 'save_career_record', {
      changes: [{ path: 'roles[0].results', value: [{ result: 'x', whose: 'theirs', gaps: ['no_period'] }] }],
      baseVersion: again['version'],
      note: 'a gap this build does not know',
    });
    expect(bad).toBe('rolerecord: roles[0].results[0].gaps[0]: not one of no_baseline, no_own_part, no_date');
  });

  it('C1424 - show_career_home counts the record for the home, and says the same to the model', async () => {
    const empty = await seat();
    const none = await empty.client.callTool({ name: 'show_career_home', arguments: {} });
    expect(isErrorOf(none), textOf(none)).toBe(false);
    expect(textOf(none)).toBe(
      'Career record: nothing stored yet.',
    );
    expect((none as { structuredContent?: unknown }).structuredContent).toEqual({ version: 0, updatedAt: null, comments: 0 });

    const seated = await seat(withComments(buildFullDocument()));
    const shown = await seated.client.callTool({ name: 'show_career_home', arguments: {} });
    expect(textOf(shown)).toMatch(
      /^Career record: version 1, saved \S+, 2 record comments\.$/,
    );
    expect((shown as { structuredContent?: unknown }).structuredContent).toEqual({
      version: 1,
      updatedAt: expect.any(String),
      comments: 2,
    });
  });

  it('C1425 - the home view resource is the MCP App with its words and prompts filled in, copying prompts and asking for no network', async () => {
    const seated = await seat();
    const read = await seated.client.readResource({ uri: 'ui://rolerecord/home' });
    const view = read.contents[0] as { mimeType: string; text: string; _meta?: unknown };
    expect(view.mimeType).toBe('text/html;profile=mcp-app');
    expect(view._meta).toEqual({ ui: { permissions: { clipboardWrite: {} } } });
    expect(view.text).not.toMatch(/\/\*[A-Z_]+\*\//);
    expect(view.text).toContain(JSON.stringify(TEXT.home));
    expect(view.text).toContain('navigator.clipboard.writeText');
    expect(view.text).not.toContain("request('ui/message'");
    expect(view.text).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|(src|href)="http/);
  });

  it('C938 - #84 #101 #247 show_career_record lists the record comments and counts them', async () => {
    const seated = await seat(withComments(buildFullDocument()));
    const shown = await seated.client.callTool({ name: 'show_career_record', arguments: {} });
    expect(isErrorOf(shown), textOf(shown)).toBe(false);
    const [line, page] = contentOf(shown).map((part) => part.text ?? '');
    expect(line).toContain('comments 2');
    expect(page).toContain('<h2>Record comments <span class="n">2</span></h2>');
    expect(page).toContain('the title of the 2020-2021 role at Acme Corp');
    expect(page).toContain('CV 2021 says Engineer, LinkedIn says Senior Engineer; they confirmed Engineer.');
    expect(page).toContain('Contract work before 2018 is left out on purpose.');
    expect(page).not.toContain('not settled yet');
  });

  // The read adds `comments` so a model writing back what it read keeps the
  // section; what is stored does not change.
  it('C948 - #84 #247 get_career_record shows comments on every read, [] when none is stored, and stores nothing for it', async () => {
    const seated = await seat();
    const shell = await call(seated, 'get_career_record');
    expect(Object.keys(shell['record'] as object).at(-1)).toBe('comments');
    expect((shell['record'] as ProfileDocument).comments).toEqual([]);

    const career = buildFullDocument();
    expect(career.comments).toBeUndefined();
    await put(seated, career, 'no comments');
    const plain = await call(seated, 'get_career_record');
    expect(plain['record']).toEqual({ ...career, comments: [] });
    expect(Object.keys(plain['record'] as object).at(-1)).toBe('comments');
    const versions = await call(seated, 'list_career_versions');
    const [latest] = versions['versions'] as { version: number; bytes: number }[];
    expect(latest?.bytes).toBe(new TextEncoder().encode(JSON.stringify(career)).byteLength);

    const commented = withComments(career);
    await put(seated, commented, 'with comments');
    const read = await call(seated, 'get_career_record');
    expect(read['record']).toEqual(commented);
  });

  // The body is the bytes of `docs/profile-schema.json` as generated into
  // `packages/core`, not a re-serialisation, so clients and
  // `validateProfileDocument` are held to one file.
  it('C844 - #67 #568 #424 the document schema is served as a resource, byte for byte, beside the record view', async () => {
    const seated = await seat();

    const { resources } = await seated.client.listResources();
    expect(resources.map((one) => one.uri)).toEqual([PROFILE_SCHEMA_URI, 'ui://rolerecord/career-record', 'ui://rolerecord/home']);
    // The literal, not `PROFILE_SCHEMA_MIME_TYPE`: comparing with the constant
    // that produced it would stay green if the constant changed.
    expect(resources[0]?.mimeType).toBe('application/schema+json');
    expect(PROFILE_SCHEMA_MIME_TYPE).toBe('application/schema+json');
    expect(resources[0]?.name ?? '').not.toBe('');
    expect(resources[0]?.description ?? '').not.toBe('');

    const read = await seated.client.readResource({ uri: PROFILE_SCHEMA_URI });
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]?.uri).toBe(PROFILE_SCHEMA_URI);
    expect(read.contents[0]?.mimeType).toBe('application/schema+json');
    expect(resourceTextOf(read.contents[0])).toBe(PROFILE_SCHEMA_TEXT);

    const schema = JSON.parse(resourceTextOf(read.contents[0])) as { $id?: string };
    expect(schema.$id).toBe('https://rolerecord.com/schema/profile/9');
  });

  // One case, not six: the property is the path, each step reading what the one
  // before wrote. Six cases rebuilt from a fixture would prove six things about a fixture.
  it('C672 - #67 #89 a career written whole, corrected, undone, exported and moved', async () => {
    const seated = await seat();

    const empty = await call(seated, 'get_career_record');
    expect(empty).toMatchObject({ version: 0, updatedAt: null });

    const career = buildFullDocument();
    const written = await call(seated, 'save_career_record', {
      changes: asChanges(career),
      baseVersion: empty['version'],
      note: 'the CV, whole',
    });
    expect(written['version']).toBe(1);
    expect(written['hints']).toEqual([]);

    // What was sent, byte for byte: the server sorts and invents nothing, bar
    // the `comments: []` every read adds.
    const stored = await call(seated, 'get_career_record');
    expect(stored['record']).toEqual({ ...career, comments: [] });
    expect(stored).toMatchObject({ version: 1, updatedAt: NOW });

    const corrected = await call(seated, 'save_career_record', {
      changes: asChanges(withHeadline(career, 'Head of Platform, payments')),
      baseVersion: stored['version'],
      note: 'fixed the headline',
    });
    expect(corrected['version']).toBe(2);
    expect(
      ((await call(seated, 'get_career_record'))['record'] as ProfileDocument).header.headline,
    ).toBe('Head of Platform, payments');

    const listed = await call(seated, 'list_career_versions');
    expect((listed['versions'] as { note: string }[]).map((one) => one.note)).toEqual([
      'fixed the headline',
      'the CV, whole',
    ]);

    await call(seated, 'restore_career_version', { version: 1 });
    const back = await call(seated, 'get_career_record');
    expect(back['version']).toBe(3);
    expect(back['record']).toEqual({ ...career, comments: [] });

    const exported = await seated.client.callTool({ name: 'export_career_record', arguments: {} });
    const file = exportedDocument(exported);
    expect(file.schemaVersion).toBe(STORED_DOCUMENT_VERSION);
    expect(file.record).toEqual(career);
    // Clients key attachment handling off the scheme; the dated filename is what
    // the person sees in their downloads when they keep two.
    expect(exportedPart(exported).uri).toBe(
      `rolerecord://export/rolerecord-export-${file.exportedAt.slice(0, 10)}.json`,
    );
    expect(file.exportedAt.slice(0, 10)).toBe(NOW.slice(0, 10));
    expect(textOf(exported)).toContain('the whole career record as one file');

    const second = await seat();
    const restored = await call(second, 'import_career_record', { export: file });
    expect(restored['version']).toBe(1);
    expect(second.store.read().document).toEqual(career);
    expect(second.store.versions()[0]?.note).toBe('restored from export');
    expect(restored['stored']).toMatchObject({ roles: { count: 2 } });
    expect(restored['hints']).toEqual([]);
  });

  it('C1210 - #343 import_career_record takes a file that holds its record under document, as exported before', async () => {
    const career = buildFullDocument();
    const older = {
      tenantId: TENANT,
      exportedAt: NOW,
      schemaVersion: STORED_DOCUMENT_VERSION,
      document: career,
    };
    const seated = await seat();
    const restored = await call(seated, 'import_career_record', { export: older });
    expect(restored['version']).toBe(1);
    expect(seated.store.read().document).toEqual(career);

    const { document: _record, ...empty } = older;
    expect(await refuse(seated, 'import_career_record', { export: empty })).toBe(
      'rolerecord: export: it carries no record. Check the file is the one export_career_record produced.',
    );
    expect(seated.logged.map((one) => (one as { kind?: string }).kind).at(-1)).toBe('document_rejected');
  });

  it('C1514 - import_career_record takes a file that still carries job applications, and keeps only its record', async () => {
    const career = buildFullDocument();
    const older = {
      tenantId: TENANT,
      exportedAt: NOW,
      schemaVersion: STORED_DOCUMENT_VERSION,
      record: career,
      applications: [{ id: 1, company: 'Premco', role: 'Staff Engineer', status: 'submitted' }],
    };
    const seated = await seat();
    const restored = await call(seated, 'import_career_record', { export: older });
    expect(Object.keys(restored).sort()).toEqual(['changed', 'hints', 'stored', 'version']);
    expect(seated.store.read().document).toEqual(career);
  });

  it('C1212 - #343 the export line names the career record and the record version it holds', async () => {
    const seated = await seat();
    await put(seated, buildFullDocument(), 'first save');
    const exported = await seated.client.callTool({ name: 'export_career_record', arguments: {} });
    const text = exportedPart(exported).text ?? '';
    expect(contentOf(exported)[0]?.text).toBe(
      `the whole career record as one file: rolerecord-export-${NOW.slice(0, 10)}.json, ` +
        `${String(new TextEncoder().encode(text).length)} bytes, record version 1.`,
    );
  });

  // `store.update` saves only what the callback returns, so no half write lands.
  // The published Zod schema refuses almost nothing on purpose, so bad documents
  // reach `putDocument` and get RoleRecord's sentence, not the SDK's "Invalid input".
  it('C673 - #67 a declined write names the deepest path and leaves the store alone', async () => {
    const seated = await seat();
    await put(seated, buildFullDocument(), 'the CV, whole');
    const before = seated.store.read();

    const career = buildFullDocument();
    const save = async (changes: unknown): Promise<string> =>
      refuse(seated, 'save_career_record', {
        changes,
        baseVersion: before.version,
        note: 'a record this build will not take',
      });
    const write = async (document: object): Promise<string> => save(asChanges(document));

    // A section is never left out of what is stored: removing one is refused.
    expect(await save([{ path: 'goals', value: null }])).toBe('rolerecord: goals: missing');

    expect(
      await write({
        ...career,
        careerBreaks: [{ ...career.careerBreaks[0], type: 'parenting' }],
      }),
    ).toContain('careerBreaks[0].type');

    // The deepest path: proves `$ref` resolution reached the walkers, not only the canonicaliser.
    expect(
      await write({
        ...career,
        roles: [
          { ...career.roles[0], projects: [{ ...career.roles[0]?.projects?.[0], name: '  ' }] },
          career.roles[1],
        ],
      }),
    ).toBe('rolerecord: roles[0].projects[0].name: blank');

    // `format` is barred from the schema file, so the calendar check lives in `validateDocument`.
    expect(await write({ ...career, roles: [{ ...career.roles[0], start: '2020-13' }, career.roles[1]] })).toBe(
      'rolerecord: roles[0].start: not a partial date',
    );

    expect(seated.store.read()).toEqual(before);
    expect(seated.store.versions()).toHaveLength(1);

    // `refused`, not `document_rejected`: that kind is `restoreDocument`'s check
    // on a whole file, kept apart so an operator can tell a bad file from a bad field.
    const declined = seated.logged.filter(
      (one) => (one as { outcome?: string }).outcome === 'error',
    );
    expect(declined.map((one) => (one as { kind?: string }).kind)).toEqual(
      new Array(4).fill('refused'),
    );

    const repaired = await put(seated, withHeadline(career, 'read again'), 'fixed and resent');
    expect(repaired['version']).toBe(2);
  });

  it('C1010 - #86 get_career_record answers with experience counted from the dates as of today, and stores nothing of it', async () => {
    let clock = '2026-09-25T08:00:00.000Z';
    const seated = await seat(null, () => clock);
    const career: ProfileDocument = {
      ...buildFullDocument(),
      header: { headline: 'Design lead', summary: 'Designer with 8 years of experience.' },
      roles: [
        { ...buildFullDocument().roles[0]!, start: '2016-06', end: '2022-03', projects: [] },
        {
          ...buildFullDocument().roles[1]!,
          start: '2022-04',
          description: 'Design lead since 2019, for the last two and a half years.',
        },
      ],
      careerBreaks: [],
    };
    await put(seated, career, 'two roles');
    const before = await call(seated, 'list_career_versions');

    const read = await call(seated, 'get_career_record');
    expect(Object.keys(read)).toEqual(['version', 'updatedAt', 'experience', 'record']);
    expect(read['experience']).toEqual({
      asOf: '2026-09-25',
      total: {
        months: 123,
        text: '10 years 3 months',
        short: '10+ years',
        from: '2016-06',
        to: '2026-09',
        approximate: false,
      },
      roles: [
        {
          title: 'Engineer',
          organization: 'Acme Corp',
          current: false,
          from: '2016-06',
          to: '2022-03',
          months: 70,
          text: '5 years 10 months',
          short: '5+ years',
          approximate: false,
        },
        {
          title: 'Staff Engineer',
          organization: 'Northwind Trading Ltd',
          current: true,
          from: '2022-04',
          to: '2026-09',
          months: 53,
          text: '4 years 5 months',
          short: '4+ years',
          approximate: false,
        },
      ],
      counting: [],
    });
    expect(read['record']).toEqual({ ...career, comments: [] });
    expect(seated.store.read().document).toEqual(career);
    expect(await call(seated, 'list_career_versions')).toEqual(before);
    expect(read['version']).toBe(1);

    clock = '2027-09-25T08:00:00.000Z';
    const later = await call(seated, 'get_career_record');
    expect(later['experience']).toMatchObject({
      asOf: '2027-09-25',
      total: { text: '11 years 3 months', short: '11+ years', to: '2027-09' },
    });
    expect(later['record']).toEqual(read['record']);
    expect(later['version']).toBe(1);
  });

  it('C1012 - #86 show_career_record shows total experience as of today and each role\'s time beside its dates', async () => {
    const seated = await seat(null, () => '2026-09-25T08:00:00.000Z');
    const career = buildFullDocument();
    await put(seated, career, 'the whole career');
    const [, page] = contentOf(await seated.client.callTool({ name: 'show_career_record', arguments: {} })).map(
      (part) => part.text ?? '',
    );
    const read = (await call(seated, 'get_career_record'))['experience'] as {
      total: { text: string };
      roles: { text?: string }[];
    };
    // Jan 2020 to Jan 2021 is 13 months and Mar 2021 to 25 Sep 2026, the
    // months completed by that day, is 66; the leave of Jan to Mar 2021 takes
    // out the two of them a role covered: 77. Still going on, the range runs
    // to the as-of month.
    expect(read.total.text).toBe('6 years 5 months');
    expect(page).toContain(`Experience <b>${read.total.text}</b> · Jan 2020 – Sep 2026 · as of 25 Sep 2026`);
    expect(page).toContain(`Jan 2020 – Jan 2021 · ${read.roles[0]?.text ?? ''}</span>`);
    expect(page).toContain(`Mar 2021 – now · ${read.roles[1]?.text ?? ''}</span>`);
    expect(seated.store.read().document).toEqual(career);
  });
});

describe('get_career_schema [story:R3]', () => {
  it('C1053 - #95 get_career_schema returns the schema, the same text as the resource, and takes nothing', async () => {
    const { client } = await seat();

    const parts = contentOf(await client.callTool({ name: 'get_career_schema', arguments: {} }));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.text === PROFILE_SCHEMA_TEXT).toBe(true);
    const read = await client.readResource({ uri: PROFILE_SCHEMA_URI });
    expect(read.contents.map((part) => resourceTextOf(part))).toEqual([PROFILE_SCHEMA_TEXT]);

    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === 'get_career_schema')?.inputSchema as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
  });
});
