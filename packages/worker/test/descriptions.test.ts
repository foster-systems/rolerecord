// Asserts a property, not a string: every sentence real tool calls hand back is checked against
// POLICY_NARRATION in src/voice.ts, so a new clause narrating RoleRecord's policies fails.
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { createMemoryStore } from '../src/store.js';
import { narrationIn, POLICY_NARRATION } from '../src/voice.js';
import {
  buildFullDocument,
  buildTestDocument,
  contentOf,
  isErrorOf,
  textOf,
  asChanges,
} from './harness.js';

const TENANT_ID = '00000001-0000-4000-8000-000000000000';
const NOW = '2026-09-15T09:00:00.000Z';

const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
});

async function connect(): Promise<Client> {
  const store = createMemoryStore(null, { now: () => NOW });
  const server = createServer({ store, tenantId: TENANT_ID, now: () => NOW });
  const client = new Client({ name: 'graphlog-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  openClients.push(client);
  return client;
}

/**
 * One of everything the hints fire on, so the walk sees the worst sentences. A bare object, since
 * an undeclared field and an item with no `start` are what the type forbids.
 */
function hintyDocument(): Record<string, unknown> {
  return {
    header: { headline: '', summary: '' },
    roles: [
      {
        title: 'Engineer',
        organization: 'Acme Corp',
        description: 'Owned the ledger platform.',
        skills: ['TypeScript'],
        results: ['made the checkout a great deal faster'],
        projects: [
          {
            name: 'Ledger rewrite',
            description: 'Moved the ledger to a new schema.',
            skills: ['TypeScript'],
            results: ['fewer incidents than before'],
            // Not a field of a project: dropped with a hint, never refused.
            favourite: true,
          },
        ],
      },
    ],
    careerBreaks: [],
    education: [],
    projects: [],
    skills: ['TypeScript'],
    certifications: [{ name: 'Certified Kubernetes Administrator', skills: [] }],
    languages: [],
    stories: [],
    goals: [
      {
        statement: 'Lead a platform team.',
        targetTitles: [],
        targetIndustries: [],
        workModes: [],
        locations: [],
      },
    ],
    // Comments that contradict themselves and the document are stored as sent, with no hint (C967).
    comments: [
      {
        about: 'the title of the Acme Corp role',
        note: 'CV 2019 says Engineer, LinkedIn says Senior Engineer; the record holds Senior Engineer.',
        date: '2026-09-01',
      },
      { about: 'the checkout result at Acme Corp', note: 'The record holds a great deal faster.' },
    ],
  };
}

/** Read off live results, not copied from server.ts, so a changed sentence cannot hide behind a stale fixture. */
async function resultSentences(): Promise<{ where: string; text: string }[]> {
  const client = await connect();
  const said: { where: string; text: string }[] = [];
  const say = async (
    where: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<Client['callTool']>>> => {
    const result = await client.callTool({ name, arguments: args });
    expect(isErrorOf(result), `${where}: ${textOf(result)}`).toBe(false);
    said.push({ where, text: textOf(result) });
    return result;
  };

  await say('get_career_record on an empty store', 'get_career_record', {});
  await say('list_career_versions on an empty store', 'list_career_versions', {});
  const hinted = await say('save_career_record', 'save_career_record', {
    changes: asChanges(hintyDocument()),
    baseVersion: 0,
    note: 'the first draft, straight off the CV',
  });
  // Every hint kind must be present, or the walk proves nothing about it.
  const hintsOf = (result: unknown): string =>
    ((JSON.parse(textOf(result)) as { hints?: string[] }).hints ?? []).join('\n');
  for (const hint of [
    'header.headline: blank',
    'roles[0].projects[0].favourite: not a field of the record - dropped',
    'roles[0]: no date',
    'roles[0].projects[0]: no date',
  ]) {
    expect(hintsOf(hinted), hint).toContain(hint);
  }
  await say('get_career_record', 'get_career_record', {});
  await say('save_career_record again', 'save_career_record', {
    changes: asChanges(buildFullDocument()),
    baseVersion: 1,
    note: 'the whole CV, with the dates and the numbers in',
  });
  await say('list_career_versions', 'list_career_versions', {});
  await say('restore_career_version', 'restore_career_version', { version: 1 });
  const exported = await say('export_career_record', 'export_career_record', {});
  await say('import_career_record', 'import_career_record', { export: documentOf(exported) });
  return said;
}


/** The document is the resource part's own text, which textOf cannot see. */
function documentOf(result: unknown): unknown {
  const text = contentOf(result).find((part) => part.type === 'resource')?.resource?.text ?? '';
  expect(text.length, 'export_career_record attached no document').toBeGreaterThan(0);
  return JSON.parse(text);
}

async function refusalSentences(): Promise<{ where: string; text: string }[]> {
  const client = await connect();
  const stored = await client.callTool({
    name: 'save_career_record',
    arguments: { changes: asChanges(buildFullDocument()), baseVersion: 0, note: 'the whole CV' },
  });
  expect(isErrorOf(stored), textOf(stored)).toBe(false);

  const stale = await client.callTool({
    name: 'save_career_record',
    arguments: { changes: asChanges(buildTestDocument()), baseVersion: 0, note: 'one read behind' },
  });
  const blankField = await client.callTool({
    name: 'save_career_record',
    arguments: {
      changes: asChanges({ ...buildFullDocument(), skills: ['TypeScript', '   '] }),
      baseVersion: 1,
      note: 'a skill with nothing in it',
    },
  });
  const unkept = await client.callTool({ name: 'restore_career_version', arguments: { version: 9 } });
  const oldFile = await client.callTool({
    name: 'import_career_record',
    arguments: {
      export: {
        tenantId: TENANT_ID,
        exportedAt: NOW,
        schemaVersion: 4,
        document: buildFullDocument(),
      },
    },
  });

  const declined: [string, unknown][] = [
    ['a write built on a version that has moved', stale],
    ['a blank required text', blankField],
    ['a version that is not kept', unkept],
    ['an export from before the profile document', oldFile],
  ];
  for (const [where, result] of declined) {
    expect(isErrorOf(result), `${where}: ${textOf(result)}`).toBe(true);
  }
  return declined.map(([where, result]) => ({ where, text: textOf(result) }));
}

describe('what a client model reads [story:X2]', () => {
  // What to ask about a hint is the assistant's, so a hint carries no ask, rule or version to hold.
  it('C967 - #89 every hint a write can answer with is a plain fact about the write', async () => {
    const answers = (await resultSentences()).filter(({ where }) =>
      ['save_career_record', 'save_career_record again', 'import_career_record'].includes(where),
    );
    expect(answers).toHaveLength(3);
    const hints = answers.flatMap(
      ({ text }) => (JSON.parse(text) as { hints?: string[] }).hints ?? [],
    );
    expect(hints.length).toBeGreaterThan(4);
    for (const hint of hints) {
      expect(hint).toMatch(
        /^\S+: (not a field of the record - dropped(, \d+ (item|items|field|fields))?|blank|no date)$/,
      );
    }
  });

  it("C469 - #51 #59 #67 no tool answer or refusal narrates RoleRecord's policies", async () => {
    for (const { where, text } of [...(await resultSentences()), ...(await refusalSentences())]) {
      expect(narrationIn(text), `${where}: ${text}`).toEqual([]);
    }
  });

  // `import_career` is the name a rebuilt import would reach for first.
  it('C470 - #51 #59 #67 #68 #247 the instructions and every description are there, and none points to a guide', async () => {
    const client = await connect();

    const instructions = client.getInstructions() ?? '';
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions).not.toMatch(/guide/i);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(10);
    for (const tool of tools) {
      const description = tool.description ?? '';
      expect(description.length, tool.name).toBeGreaterThan(0);
      expect(description, tool.name).not.toMatch(/guide/i);
    }
    const { resources } = await client.listResources();
    expect(resources.length).toBeGreaterThan(0);
    for (const resource of resources) {
      expect(resource.description ?? '', resource.uri).not.toBe('');
      expect(resource.description ?? '', resource.uri).not.toMatch(/guide/i);
    }
    expect(tools.map((tool) => tool.name)).not.toContain('import_career');
  });

  // An answer stamped `rolerecord:` reads like a label a client repeats; a refusal keeps it so the client knows whose fault it is.
  it('C471 - #51 #59 #67 an answer never carries the rolerecord: prefix, and a refusal always does', async () => {
    for (const { where, text } of await resultSentences()) {
      expect(text.length, where).toBeGreaterThan(0);
      expect(text.toLowerCase(), where).not.toContain('rolerecord:');
    }
    for (const { where, text } of await refusalSentences()) {
      expect(text.startsWith('rolerecord: '), `${where}: ${text}`).toBe(true);
    }
  });

  // A mistyped phrase never matches and passes every case, so each phrase is proved to fire.
  // Whole words let `refused` stay listed without banning `refuse`.
  it('C472 - #51 every phrase in POLICY_NARRATION matches whole words, case-insensitively', () => {
    expect(POLICY_NARRATION.length).toBeGreaterThan(0);
    for (const phrase of POLICY_NARRATION) {
      // `toContain`, since `on the server` also reports `the server`.
      expect(narrationIn(`a sentence with ${phrase} in the middle of it`), phrase).toContain(phrase);
      expect(narrationIn(`A sentence opening ${phrase.toUpperCase()} loudly`), phrase).toContain(
        phrase,
      );
      expect(narrationIn(`nothing like it here`), phrase).toEqual([]);
    }
    expect(narrationIn('the servers are fine')).toEqual([]);
    expect(narrationIn('unrefusedly cheerful')).toEqual([]);
    expect(narrationIn('it stores none of it')).toEqual(['stores none']);
    // More than one at a time, in list order.
    expect(narrationIn('because the server stores nothing')).toEqual([
      'because',
      'stores nothing',
      'the server',
    ]);
  });
});
