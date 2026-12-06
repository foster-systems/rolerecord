// Every case goes down the real route. Write the surface record *after*
// connecting: any `initialize` or `tools/list` rewrites `had`. `connectAsPerson`
// mints a fresh registration each time, so reuse one access token to see one
// registration twice.
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { isStale, surfaceKey, type SurfaceMemory } from '../src/stale.js';
import { CLIENT_HEADER, type Tenant } from '../src/tenant.js';
import {
  auditEvents,
  closeClients,
  connectAsPerson,
  connectOverHttp,
  connectOverHttpAs,
  contentOf,
  enrol,
  freshRuntime,
  isErrorOf,
  MCP_URL,
  ORIGIN,
  stubFor,
  workerFetch,
} from './harness.js';

// OLD and OLDER are 16 lower-case hex, the shape the audit event validates, so
// an expected row is not one the strict shape dropped.
const NOW_ISO = '2026-09-20T09:00:00.000Z';
const OLD = 'deadbeefdeadbeef';
const OLDER = 'a1a1a1a1a1a1a1a1';

const VIEW_CAPABLE = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
};

// Read off `/healthz`, not the function that produces it, so the record matches
// what the object actually compares against.
async function currentSurface(): Promise<string> {
  const body = (await (await workerFetch(new Request(`${ORIGIN}/healthz`))).json()) as {
    surface: string | null;
  };
  expect(body.surface).toMatch(/^[0-9a-f]{16}$/);
  return body.surface ?? '';
}

function writeRecord(tenantId: string, client: string, record: SurfaceMemory): Promise<void> {
  return runInDurableObject(stubFor(tenantId), async (_instance: Tenant, state) => {
    await state.storage.put(surfaceKey(client), record);
  });
}

function readRecord(tenantId: string, client: string): Promise<SurfaceMemory | undefined> {
  return runInDurableObject(stubFor(tenantId), (_instance: Tenant, state) =>
    state.storage.get<SurfaceMemory>(surfaceKey(client)),
  );
}

function deleteRecord(tenantId: string, client: string): Promise<boolean> {
  return runInDurableObject(stubFor(tenantId), (_instance: Tenant, state) =>
    state.storage.delete(surfaceKey(client)),
  );
}

function recordKeys(tenantId: string): Promise<string[]> {
  return runInDurableObject(stubFor(tenantId), async (_instance: Tenant, state) => [
    ...(await state.storage.list({ prefix: 'surface:' })).keys(),
  ]);
}

function partsOf(result: unknown): string[] {
  return contentOf(result).map((part) => part.text ?? '');
}

function initializeObject(tenantId: string, headers: Record<string, string>): Promise<Response> {
  return runInDurableObject(stubFor(tenantId), (instance: Tenant) =>
    instance.fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'x', version: '0' },
          },
        }),
      }),
    ),
  );
}

async function seatedClient(
  capabilities?: Record<string, unknown>,
): Promise<{ client: Client; tenantId: string; clientId: string; accessToken: string }> {
  const person = await enrol();
  const connection = await connectAsPerson(person);
  const client =
    capabilities === undefined
      ? await connectOverHttp(connection.accessToken)
      : await connectOverHttpAs(connection.accessToken, capabilities);
  return {
    client,
    tenantId: person.tenantId,
    clientId: connection.client.clientId,
    accessToken: connection.accessToken,
  };
}

beforeEach(freshRuntime);
afterEach(closeClients);

describe('what a registration was last handed', () => {
  // Fails if the record moves somewhere `deleteAll()` does not reach.
  it('C879 - #49 a deletion takes the surface record with everything else', async () => {
    const { tenantId, clientId } = await seatedClient();
    expect(await recordKeys(tenantId)).toEqual([surfaceKey(clientId)]);

    await stubFor(tenantId).deleteEverything();
    expect(await recordKeys(tenantId)).toEqual([]);
  });

  // A record under a made-up key would be nudged for ever, so no usable client id writes nothing.
  it('C880 - #49 an initialize records the fingerprint it was answered with, and no client id records nothing', async () => {
    const surface = await currentSurface();
    const { tenantId, clientId, accessToken } = await seatedClient();
    expect(await readRecord(tenantId, clientId)).toEqual({ had: surface });

    await writeRecord(tenantId, clientId, { had: OLD });
    await connectOverHttp(accessToken);
    expect(await readRecord(tenantId, clientId)).toEqual({ had: surface });

    // No header (an older grant), and a value not in the OAuth library's shape.
    const person = await enrol('Bare Grant');
    expect((await initializeObject(person.tenantId, {})).status).toBe(200);
    expect((await initializeObject(person.tenantId, { [CLIENT_HEADER]: 'no!' })).status).toBe(200);
    expect(await recordKeys(person.tenantId)).toEqual([]);
  });
});

describe('what a stale registration gets', () => {
  it('C893 - #78 #83 a stale registration\'s tool results are exactly what a current one gets, and the row is still raised', async () => {
    const stale = await seatedClient();
    await writeRecord(stale.tenantId, stale.clientId, { had: OLD });
    const current = await seatedClient();

    for (const name of [
      'get_career_record',
      'show_career_record',
      'add_career_facts',
      'get_document',
    ]) {
      const fromStale = await stale.client.callTool({ name, arguments: {} });
      const fromCurrent = await current.client.callTool({ name, arguments: {} });
      expect(partsOf(fromStale), name).toEqual(partsOf(fromCurrent));
      expect(isErrorOf(fromStale), name).toBe(isErrorOf(fromCurrent));
    }
    const document = await stale.client.callTool({ name: 'get_career_record', arguments: {} });
    expect(() => JSON.parse(partsOf(document)[0] ?? '') as unknown).not.toThrow();
    const shown = await stale.client.callTool({ name: 'show_career_record', arguments: {} });
    expect(partsOf(shown)).toHaveLength(2);
    const old = await stale.client.callTool({ name: 'get_document', arguments: {} });
    expect(isErrorOf(old)).toBe(true);
    expect((partsOf(old)[0] ?? '').toLowerCase()).toContain('not found');
    expect(partsOf(shown)[1]).toContain('<!doctype html>');

    const raised = (await auditEvents(stale.tenantId))
      .filter((event) => event.ev === 'client')
      .filter((event) => event.kind === 'stale');
    expect(raised).toHaveLength(1);
    const quiet = (await auditEvents(current.tenantId))
      .filter((event) => event.ev === 'client')
      .filter((event) => event.kind === 'stale');
    expect(quiet).toHaveLength(0);
  });
});

describe('what the operator sees [story:O4]', () => {
  // The next deploy is simulated by rewriting `warned`, which is what a deploy
  // does to the comparison.
  it('C885 - #49 three calls from one stale registration raise one stale row, and the next deploy raises another', async () => {
    const surface = await currentSurface();
    const { client, tenantId, clientId } = await seatedClient();
    await writeRecord(tenantId, clientId, { had: OLD });

    for (let call = 0; call < 3; call += 1) {
      expect(isErrorOf(await client.callTool({ name: 'get_career_record', arguments: {} }))).toBe(false);
    }

    const stale = (await auditEvents(tenantId))
      .filter((event) => event.ev === 'client')
      .filter((event) => event.kind === 'stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]?.client).toBe(clientId);
    expect(stale[0]?.person).toBe(tenantId);
    expect(stale[0]?.had).toBe(OLD);
    expect(stale[0]?.surface).toBe(surface);
    // Only an initialize or a tool-list fetch moves `had`.
    expect(await readRecord(tenantId, clientId)).toEqual({ had: OLD, warned: surface });

    await writeRecord(tenantId, clientId, { had: OLD, warned: OLDER });
    await client.callTool({ name: 'get_career_record', arguments: {} });
    const after = (await auditEvents(tenantId))
      .filter((event) => event.ev === 'client')
      .filter((event) => event.kind === 'stale');
    expect(after).toHaveLength(2);
  });
});

describe('what the record must not break', () => {
  function postRaw(accessToken: string, body: unknown): Promise<Response> {
    return workerFetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it('C890 - #49 an error envelope, a batch and a notification survive a stale registration', async () => {
    const { tenantId, clientId, accessToken } = await seatedClient(VIEW_CAPABLE);
    await writeRecord(tenantId, clientId, { had: OLD });

    const refused = await postRaw(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_career_record', arguments: 'nope' },
    });
    expect(refused.status).toBe(200);
    const envelope = (await refused.json()) as { error?: { code?: number }; result?: unknown };
    expect(envelope.error?.code).toBeTypeOf('number');
    expect(envelope.result).toBeUndefined();

    const batch = await postRaw(accessToken, [
      { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'get_career_record', arguments: {} } },
      { jsonrpc: '2.0', id: 'b', method: 'tools/list' },
    ]);
    expect(batch.status).toBe(200);
    const answers = (await batch.json()) as {
      id: string;
      result: { content?: { text?: string }[]; tools?: unknown[] };
    }[];
    expect(Array.isArray(answers)).toBe(true);
    const textsOf = (id: string): string[] =>
      contentOf(answers.find((answer) => answer.id === id)?.result).map((part) => part.text ?? '');
    expect(textsOf('a')).toHaveLength(1);
    expect(() => JSON.parse(textsOf('a')[0] ?? '') as unknown).not.toThrow();
    expect(textsOf('b')).toEqual([]);
    expect(answers.find((answer) => answer.id === 'b')?.result.tools).toHaveLength(10);

    const notification = await postRaw(accessToken, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe('');
  });

  it('C891 - #49 an unavailable fingerprint is not staleness', () => {
    expect(isStale({ had: OLD }, null)).toBe(false);
    expect(isStale({ had: OLD, warned: OLDER }, null)).toBe(false);
    expect(isStale(undefined, 'a1a1a1a1a1a1a1a1')).toBe(false);
    expect(isStale({ had: OLD }, 'a1a1a1a1a1a1a1a1')).toBe(true);
  });

  // One access token throughout, which is what makes it one registration.
  it('C886 - #49 #77 #424 one registration, two declarations, one surface: the same page, and one record', async () => {
    const surface = await currentSurface();
    const person = await enrol();
    const connection = await connectAsPerson(person);
    const tenantId = person.tenantId;
    const clientId = connection.client.clientId;

    const capable = await connectOverHttpAs(connection.accessToken, VIEW_CAPABLE);
    const plain = await connectOverHttp(connection.accessToken);
    const capableTools = (await capable.listTools()).tools;
    const plainTools = (await plain.listTools()).tools;
    expect(capableTools.map((tool) => tool.name)).toEqual(plainTools.map((tool) => tool.name));
    expect(capableTools).toHaveLength(10);
    expect(capableTools).toEqual(plainTools);
    const views = ['rolerecord://schema', 'ui://rolerecord/career-record', 'ui://rolerecord/home'];
    expect((await capable.listResources()).resources.map((one) => one.uri)).toEqual(views);
    expect((await plain.listResources()).resources.map((one) => one.uri)).toEqual(views);

    for (const client of [capable, plain, capable]) {
      const shown = await client.callTool({ name: 'show_career_record', arguments: {} });
      const parts = contentOf(shown);
      expect(parts).toHaveLength(2);
      expect(parts[0]?.text).toMatch(/^Version \d+: /);
      expect(parts[1]?.text).toContain('<!doctype html>');
    }

    await writeRecord(tenantId, clientId, { had: OLD });
    expect(partsOf(await capable.callTool({ name: 'get_career_record', arguments: {} }))).toHaveLength(1);
    expect(partsOf(await plain.callTool({ name: 'get_career_record', arguments: {} }))).toHaveLength(1);
    const raised = (await auditEvents(tenantId))
      .filter((event) => event.ev === 'client')
      .filter((event) => event.kind === 'stale');
    expect(raised).toHaveLength(1);
    expect(raised[0]?.surface).toBe(surface);
  });
});

describe('what the Tool access tip left behind', () => {
  beforeEach(freshRuntime);

  it('C1169 - #247 the next request removes the client names and the tip date the tip stored', async () => {
    const person = await enrol();
    await runInDurableObject(stubFor(person.tenantId), async (_instance: Tenant, state) => {
      await state.storage.put({ 'client-name:abc': 'Anthropic/ClaudeAI', 'tip:tool-access': NOW_ISO });
    });
    await abortAllDurableObjects();
    expect((await initializeObject(person.tenantId, {})).status).toBe(200);
    const left = await runInDurableObject(stubFor(person.tenantId), async (_instance: Tenant, state) => [
      ...(await state.storage.list({ prefix: 'client-name:' })).keys(),
      ...((await state.storage.get('tip:tool-access')) === undefined ? [] : ['tip:tool-access']),
    ]);
    expect(left).toEqual([]);
  });
});
