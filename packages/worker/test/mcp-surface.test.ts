import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PROFILE_SCHEMA, PROFILE_SCHEMA_TEXT } from '@graphlog/core';
import { createServer } from '../src/server.js';
import { createMemoryStore } from '../src/store.js';
import { asChanges, buildFullDocument, isErrorOf, rawContentOf, textOf } from './harness.js';

const TENANT_ID = '00000001-0000-4000-8000-000000000000';
const NOW = '2026-10-02T09:00:00.000Z';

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

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS: Record<string, { title: string; annotations: Record<string, boolean> }> = {
  show_career_home: { title: 'RoleRecord', annotations: READ_ONLY },
  get_career_record: { title: 'Read career record', annotations: READ_ONLY },
  save_career_record: {
    title: 'Save career record',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  check_career_record: { title: 'Check career record', annotations: READ_ONLY },
  show_career_record: { title: 'Show career record', annotations: READ_ONLY },
  list_career_versions: { title: 'List record versions', annotations: READ_ONLY },
  restore_career_version: {
    title: 'Restore a record version',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  export_career_record: { title: 'Export career record', annotations: READ_ONLY },
  import_career_record: {
    title: 'Import career record',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  get_career_schema: { title: 'Read career record schema', annotations: READ_ONLY },
};

const { $schema: _s, $id: _i, $defs, ...RECORD } = PROFILE_SCHEMA as Record<string, unknown>;

describe('#247 the MCP surface [story:X1, X2]', () => {
  it('C1160 - #247 initialize names the server, its site and description, and declares tools and resources without listChanged, and no prompts', async () => {
    const client = await connect();
    const info = client.getServerVersion();
    expect(info).toMatchObject({ name: 'rolerecord', title: 'RoleRecord', version: '0.0.0', websiteUrl: 'https://rolerecord.com' });
    expect(typeof info?.description).toBe('string');
    expect(info).not.toHaveProperty('icons');
    const capabilities = client.getServerCapabilities();
    expect(capabilities?.tools).toEqual({ listChanged: false });
    expect(capabilities?.resources).toEqual({ listChanged: false });
    expect(capabilities?.prompts).toBeUndefined();
    const instructions = client.getInstructions() ?? '';
    for (const tool of Object.keys(TOOLS)) expect(instructions).toContain(tool);
    expect(instructions).not.toMatch(/guide/i);
  });

  it('C1161 - #247 tools/list is ten career tools in a fixed order, each with its title, all four annotations and a closed input schema in the default 2020-12 dialect', async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(TOOLS).sort());
    expect(tools.map((tool) => tool.name)).toEqual(Object.keys(TOOLS));
    for (const tool of tools) {
      expect(tool.name).toContain('career');
      expect(tool.inputSchema).not.toHaveProperty('$schema');
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(tool.title).toBe(TOOLS[tool.name]?.title);
      expect(tool.annotations).toEqual({ title: tool.title, ...TOOLS[tool.name]?.annotations });
      expect(tool.description).not.toMatch(/guide/i);
    }
  });

  // Clients cut server instructions and each description at 2,048 characters (official-guidance.md, S11).
  it('C1173 - #247 every text a client reads from the surface is under 2,000 characters', async () => {
    const client = await connect();
    const texts: Record<string, string> = {
      instructions: client.getInstructions() ?? '',
      'serverInfo.description': client.getServerVersion()?.description ?? '',
    };
    for (const tool of (await client.listTools()).tools) {
      texts[`${tool.name}.description`] = tool.description ?? '';
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [argument, schema] of Object.entries(properties)) {
        texts[`${tool.name}.${argument}`] = schema.description ?? '';
      }
    }
    for (const resource of (await client.listResources()).resources) {
      texts[`${resource.uri}.description`] = resource.description ?? '';
    }
    for (const [where, text] of Object.entries(texts)) expect(text.length, where).toBeLessThan(2000);
  });

  it('C1603 - tools/list has no get_career_subscription, and nothing a client reads speaks of paying, subscribing or access', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain('get_career_subscription');
    const read = JSON.stringify({ instructions: client.getInstructions(), info: client.getServerVersion(), tools, resources: (await client.listResources()).resources });
    expect(read).not.toMatch(/subscri|stripe|\bprice\b|\bpaying\b|\bpayment\b|free week|\btrial\b|access false|without access/i);
  });

  it('C1162 - #247 #595 the record schema is in tools/list once, strict, with $defs and $ref, as save_career_record\'s $defs.record', async () => {
    const { tools } = await (await connect()).listTools();
    const listed = JSON.stringify(tools);
    expect(listed.split('"careerBreaks":{').length - 1).toBe(1);
    expect(listed).not.toMatch(/"anyOf":\[\{"type":"string","pattern":[^\]]*\},\{"type":"string"\}\]/);
    const save = tools.find((tool) => tool.name === 'save_career_record');
    const input = save?.inputSchema as Record<string, unknown> & { properties: Record<string, unknown> };
    expect(input.$defs).toEqual({ ...($defs as object), record: RECORD });
    expect(JSON.stringify(input.$defs)).toContain('"$ref":"#/$defs/project"');
    expect(Object.keys(input.properties).sort()).toEqual(['baseVersion', 'changes', 'note']);
    for (const name of ['show_career_home', 'get_career_record', 'show_career_record', 'list_career_versions', 'export_career_record', 'get_career_schema']) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema).toEqual({ type: 'object', additionalProperties: false });
    }
    const restore = tools.find((tool) => tool.name === 'import_career_record');
    expect(JSON.stringify(restore?.inputSchema)).not.toContain('"careerBreaks":{');
  });

  it('C1163 - #247 #595 #424 rolerecord://schema, get_career_schema and save_career_record\'s $defs.record carry the same schema', async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources).toEqual([
      {
        uri: 'rolerecord://schema',
        name: 'career-record-schema',
        title: 'Career record schema',
        description: expect.any(String),
        mimeType: 'application/schema+json',
        annotations: { audience: ['assistant'] },
      },
      {
        uri: 'ui://rolerecord/career-record',
        name: 'career-record-view',
        title: 'Career record page',
        description: expect.any(String),
        mimeType: 'text/html;profile=mcp-app',
      },
      {
        uri: 'ui://rolerecord/home',
        name: 'career-home-view',
        title: 'RoleRecord home',
        description: expect.any(String),
        mimeType: 'text/html;profile=mcp-app',
      },
    ]);
    const read = await client.readResource({ uri: 'rolerecord://schema' });
    expect(read.contents[0]).toMatchObject({ text: PROFILE_SCHEMA_TEXT });
    const tool = await client.callTool({ name: 'get_career_schema', arguments: {} });
    expect(rawContentOf(tool)).toEqual([{ type: 'text', text: PROFILE_SCHEMA_TEXT }]);
  });

  it('C1165 - #247 a record that breaks the strict schema is refused by RoleRecord, naming the field', async () => {
    const client = await connect();
    const record = buildFullDocument() as unknown as { roles: { start?: string }[] };
    record.roles[0]!.start = '2019 spring';
    const result = await client.callTool({ name: 'save_career_record', arguments: { changes: asChanges(record), baseVersion: 0, note: 'first save' } });
    expect(isErrorOf(result)).toBe(true);
    expect(textOf(result)).toMatch(/^rolerecord: roles\[0\]\.start: /);
  });

  it('C1166 - #247 no result ends with a pointer, and the read hands the record under record', async () => {
    const client = await connect();
    const saved = await client.callTool({
      name: 'save_career_record',
      arguments: { changes: asChanges(buildFullDocument()), baseVersion: 0, note: 'first save' },
    });
    expect(isErrorOf(saved)).toBe(false);
    const read = await client.callTool({ name: 'get_career_record', arguments: {} });
    const body = JSON.parse(textOf(read)) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['version', 'updatedAt', 'experience', 'record']);
    for (const name of Object.keys(TOOLS)) {
      const result = await client.callTool({ name, arguments: name === 'restore_career_version' ? { version: 1 } : {} });
      for (const part of rawContentOf(result)) {
        if (part.type === 'text') expect(part.text).not.toMatch(/guide/i);
      }
    }
  });

  it('C1167 - #247 #343 an export imports back under the new names, the file holding its record under record', async () => {
    const client = await connect();
    await client.callTool({ name: 'save_career_record', arguments: { changes: asChanges(buildFullDocument()), baseVersion: 0, note: 'first save' } });
    const exported = await client.callTool({ name: 'export_career_record', arguments: {} });
    const file = rawContentOf(exported).find((part) => part.type === 'resource') as { resource: { text: string } };
    const parsed = JSON.parse(file.resource.text) as Record<string, unknown>;
    expect(parsed).toHaveProperty('record');
    expect(parsed).not.toHaveProperty('document');
    const imported = await client.callTool({ name: 'import_career_record', arguments: { export: parsed } });
    expect(isErrorOf(imported)).toBe(false);
    expect(JSON.parse(textOf(imported))).toMatchObject({ version: 2 });
  });
});

describe('#260 the surface states facts', () => {
  it('C1179 - #260 restore_career_version and import_career_record are not idempotent: each call stores a new version', async () => {
    const { tools } = await (await connect()).listTools();
    for (const name of ['restore_career_version', 'import_career_record']) {
      expect(tools.find((tool) => tool.name === name)?.annotations?.idempotentHint).toBe(false);
    }
  });

  it('C1180 - #260 no description in the record schema tells the assistant to leave a field out', async () => {
    const { tools } = await (await connect()).listTools();
    const descriptions: string[] = [];
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === 'description' && typeof value === 'string') descriptions.push(value);
          else collect(value);
        }
      }
    };
    collect(tools.map((tool) => tool.inputSchema));
    expect(descriptions.length).toBeGreaterThan(0);
    expect(descriptions.filter((text) => /leave (it|them) out/i.test(text))).toEqual([]);
  });

  it("C1186 - #274 #362 get_career_record's description leaves what the record holds to the schema", async () => {
    const { tools } = await (await connect()).listTools();
    const description = tools.find((tool) => tool.name === 'get_career_record')?.description ?? '';
    expect(description).not.toMatch(/\burl\b|\blinks?\b|\bemail\b|\bphone\b/i);
  });

  it("C1266 - #568 save_career_record's description names no hint about a role's skills", async () => {
    const { tools } = await (await connect()).listTools();
    const description = tools.find((tool) => tool.name === 'save_career_record')?.description ?? '';
    expect(description).toMatch(/hints name what was dropped, a blank headline and each item with no date\./);
    expect(description).not.toMatch(/its projects name/);
  });

  it("C1403 - show_career_record's description says the call itself shows the person their record, in the record view", async () => {
    const { tools } = await (await connect()).listTools();
    const description = tools.find((tool) => tool.name === 'show_career_record')?.description ?? '';
    expect(description).toMatch(/^Show the person their whole career record\. Calling it shows it to them:/);
    expect(description).toMatch(/the HTML page, for clients that show no views\.$/);
  });

  it('C1187 - #274 show_career_record counts only the lists, so a set lastCheckIn reads as no count', async () => {
    const client = await connect();
    const saved = await client.callTool({
      name: 'save_career_record',
      arguments: { changes: asChanges({ ...buildFullDocument(), lastCheckIn: '2026-09-28' }), baseVersion: 0, note: 'checked in' },
    });
    expect(isErrorOf(saved), textOf(saved)).toBe(false);
    const shown = await client.callTool({ name: 'show_career_record', arguments: {} });
    const summary = (rawContentOf(shown)[0] as { text: string }).text;
    expect(summary).toMatch(/^Version 1: roles \d+, careerBreaks \d+, .*goals \d+(, comments \d+)?\.$/);
    expect(summary).not.toContain('lastCheckIn');
    expect(summary).not.toContain('header');
  });
});

describe('#286 a description says what a field holds, never how to write it', () => {
  async function surfaceProse(): Promise<string[]> {
    const client = await connect();
    const { tools } = await client.listTools();
    const prose = [client.getInstructions() ?? ''];
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === 'description' && typeof value === 'string') prose.push(value);
          else collect(value);
        }
      }
    };
    collect(tools);
    return prose;
  }

  it('C1189 - #286 no description bans a duration in text, which no save refuses', async () => {
    expect((await surfaceProse()).filter((text) => /no text holds|years-of-experience/i.test(text))).toEqual([]);
  });

  it('C1190 - #286 no description says how long a record comment stays or what to keep in mind', async () => {
    expect((await surfaceProse()).filter((text) => /stays until|keep in mind|for working with/i.test(text))).toEqual(
      [],
    );
  });

  it('C1191 - #286 no description sets a voice or a line count for text', async () => {
    expect((await surfaceProse()).filter((text) => /\bvoice\b|in one line|one-line/i.test(text))).toEqual([]);
  });

  // The career page is an HTML document; the record never is (surface-and-skill.md 8).
  it('C1209 - #343 no description calls the career record a document', async () => {
    expect((await surfaceProse()).filter((text) => /(?<!HTML )\bdocument\b/i.test(text))).toEqual([]);
  });

  it('C1213 - #343 no description calls the career record their whole career, or names it twice', async () => {
    expect((await surfaceProse()).filter((text) => /\bwhole career\b(?! record)|\bcareer or record\b/i.test(text))).toEqual([]);
  });
});

const runs = (text: string): Set<string> => {
  const words = text.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? [];
  return new Set(words.slice(0, -5).map((_, at) => words.slice(at, at + 6).join(' ')));
};
const shared = (a: string, b: string): string[] => [...runs(a)].filter((run) => runs(b).has(run));

async function surface(): Promise<{
  server: string;
  instructions: string;
  tools: Record<string, Tool>;
  resource: string;
}> {
  const client = await connect();
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  return {
    server: client.getServerVersion()?.description ?? '',
    instructions: client.getInstructions() ?? '',
    tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
    resource: resources[0]?.description ?? '',
  };
}

describe('#333 each fact on the surface is stated once, where surface-and-skill.md 8 puts it', () => {
  it("C1199 - #333 get_career_record's description leaves what comments hold to the schema", async () => {
    const { tools } = await surface();
    const comments = (PROFILE_SCHEMA as { properties: { comments: { description: string } } }).properties.comments;
    expect(shared(tools['get_career_record']?.description ?? '', comments.description)).toEqual([]);
  });

  it('C1200 - #333 only list_career_versions says how many versions are kept', async () => {
    const { tools } = await surface();
    const counting = Object.values(tools)
      .filter((tool) => /\bseven\b/i.test(tool.description ?? ''))
      .map((tool) => tool.name);
    expect(counting).toEqual(['list_career_versions']);
  });

  it("C1201 - #333 only the instructions relate get_career_schema, rolerecord://schema and save_career_record's record", async () => {
    const { instructions, tools, resource } = await surface();
    for (const name of ['get_career_schema', 'rolerecord://schema', 'save_career_record']) {
      expect(instructions).toContain(name);
    }
    expect(tools['get_career_schema']?.description ?? '').not.toMatch(/rolerecord:\/\/schema|save_career_record/);
    expect(resource).not.toMatch(/get_career_schema|save_career_record/);
    expect(resource).not.toMatch(/holds|format|absent/);
  });

  it('C1202 - #333 what a result holds and which form it takes is said in $defs.result alone', () => {
    const schema = PROFILE_SCHEMA as {
      properties: { roles: { items: { properties: { results: { description: string } } } } };
      $defs: { project: { properties: { results: { description: string } } }; result: { description: string } };
    };
    const role = schema.properties.roles.items.properties.results.description;
    const project = schema.$defs.project.properties.results.description;
    const result = schema.$defs.result.description;
    expect(result).toMatch(/line of text/);
    expect(result).toMatch(/result object/);
    expect(shared(role, project)).toEqual([]);
    expect(shared(role, result)).toEqual([]);
    expect(shared(project, result)).toEqual([]);
  });

  it("C1203 - #333 a tool's description and its arguments' descriptions share no clause", async () => {
    const { tools } = await surface();
    for (const tool of Object.values(tools)) {
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (tool.name === 'save_career_record' && name === 'record') continue;
        const description = (property as { description?: string }).description ?? '';
        expect(shared(tool.description ?? '', description), `${tool.name}.${name}`).toEqual([]);
      }
    }
    expect(tools['save_career_record']?.description ?? '').toMatch(/refused when the record changed since baseVersion/);
  });
});

describe('#336 get_career_schema says what it serves', () => {
  it("C1204 - #336 get_career_schema's description names the requests it serves", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === 'get_career_schema')?.description ?? '';
    expect(description).toMatch(/It serves \w/);
  });
});

describe('#362 each fact on the surface is stated once and agrees with the schema', () => {
  /** Every text a client reads from the surface but the record schema's fields, by where it sits. */
  async function texts(): Promise<Record<string, string>> {
    const { server, instructions, tools, resource } = await surface();
    const said: Record<string, string> = {
      'serverInfo.description': server,
      instructions,
      'rolerecord://schema': resource,
      'record schema': (PROFILE_SCHEMA as { description: string }).description,
    };
    for (const tool of Object.values(tools)) {
      said[tool.name] = tool.description ?? '';
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (tool.name === 'save_career_record' && name === 'record') continue;
        said[`${tool.name}.${name}`] = (property as { description?: string }).description ?? '';
      }
    }
    return said;
  }

  it('C1255 - #362 a date field that names its format names every precision its pattern takes', () => {
    const partialDate = (PROFILE_SCHEMA as { properties: { roles: { items: { properties: { start: { pattern: string } } } } } })
      .properties.roles.items.properties.start.pattern;
    const formats: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const field = node as { pattern?: string; description?: string };
      if (field.pattern === partialDate && /YYYY/.test(field.description ?? '')) formats.push(field.description ?? '');
      Object.values(node).forEach(walk);
    };
    walk(PROFILE_SCHEMA);
    expect(formats.length).toBeGreaterThan(0);
    for (const description of formats) expect(description).toMatch(/YYYY, YYYY-MM or YYYY-MM-DD/);
  });

  it('C1256 - #362 #620 each Returns {...} names the keys its result carries, and "as T does" only where T returns the same', async () => {
    const client = await connect();
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
      const result = await client.callTool({ name, arguments: args });
      expect(isErrorOf(result), `${name}: ${textOf(result)}`).toBe(false);
      return result;
    };
    const results: Record<string, unknown> = {
      save_career_record: await call('save_career_record', { changes: asChanges(buildFullDocument()), baseVersion: 0, note: 'first save' }),
      get_career_record: await call('get_career_record'),
      check_career_record: await call('check_career_record', { record: buildFullDocument() }),
      list_career_versions: await call('list_career_versions'),
      restore_career_version: await call('restore_career_version', { version: 1 }),
    };
    const file = rawContentOf(await call('export_career_record')).find((part) => part.type === 'resource') as {
      resource: { text: string };
    };
    results['import_career_record'] = await call('import_career_record', { export: JSON.parse(file.resource.text) });

    const { tools } = await surface();
    const returns = (name: string): string[] | undefined =>
      tools[name]?.description?.match(/Returns \{([^}]*)\}/)?.[1]?.split(', ');
    for (const [name, result] of Object.entries(results)) {
      expect(returns(name), name).toEqual(Object.keys(JSON.parse(textOf(result)) as object));
      const like = tools[name]?.description?.match(/Returns \{[^}]*\} as (\w+) does/)?.[1];
      if (like !== undefined) expect(returns(name), `${name} as ${like}`).toEqual(returns(like));
    }
  });

  it('C1257 - #362 the record schema is closed at every object, and no surface text calls it open', async () => {
    const open: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== 'object') return;
      const object = node as { type?: string; additionalProperties?: unknown };
      if (object.type === 'object' && object.additionalProperties !== false) open.push(path);
      for (const [key, value] of Object.entries(node)) walk(value, `${path}/${key}`);
    };
    walk(PROFILE_SCHEMA, '#');
    expect(open).toEqual([]);
    const said = await texts();
    expect(Object.keys(said).filter((where) => /\bopen\b/i.test(said[where] ?? ''))).toEqual([]);
  });

  it('C1258 - #362 no two texts of the surface share a clause', async () => {
    const said = Object.entries(await texts());
    for (const [at, [where, text]] of said.entries()) {
      for (const [other, otherText] of said.slice(at + 1)) {
        expect(shared(text, otherText), `${where} and ${other}`).toEqual([]);
      }
    }
  });

  it('C1259 - #362 the tasks the record is the source for are named once, in the instructions', async () => {
    const said = await texts();
    expect(Object.keys(said).filter((where) => /cover letter/i.test(said[where] ?? ''))).toEqual(['instructions']);
  });

  it('C1260 - #362 one term per concept, and no description restates an annotation', async () => {
    const said = await texts();
    expect(Object.keys(said).filter((where) => /résumé|their data|\bit (reads only|stores nothing)\b/i.test(said[where] ?? ''))).toEqual([]);
  });

  it("C1261 - #362 the record schema's description claims nothing of its fields that a field contradicts", () => {
    expect((PROFILE_SCHEMA as { description: string }).description).not.toMatch(/identifier|points at/);
  });
});
