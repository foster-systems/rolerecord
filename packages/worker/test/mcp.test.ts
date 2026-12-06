// `/mcp` beyond OAuth: which object answers, what it refuses, and what an
// unauthenticated caller can learn.
import { abortAllDurableObjects } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CAREER_RECORD_STYLE, EMPTY_DOCUMENT, RECORD_FORMS, STORED_DOCUMENT_VERSION } from '@graphlog/core';
import { REGISTERED_TOOL_COUNT } from '../src/server.js';
import {
  auditEvents,
  buildTestDocument,
  closeClients,
  connectAsPerson,
  connectedPerson,
  connectOverHttp,
  contentOf,
  enrol,
  freshRuntime,
  inStore,
  isErrorOf,
  MCP_URL,
  objectCount,
  SECOND_TENANT,
  stubFor,
  TENANT,
  textOf,
  TOOLS,
  workerFetch,
  connectOverHttpAs,
  restoreVia,
  buildFullDocument,
} from './harness.js';

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
});

// Streamable HTTP requires a POST to accept both; the SDK answers 406 otherwise.
const ACCEPT = 'application/json, text/event-stream';

function post(headers: Record<string, string>, body = INITIALIZE): Promise<Response> {
  return workerFetch(
    new Request(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: ACCEPT, ...headers },
      body,
    }),
  );
}

/** Every tool name registered and since removed. No alias stands in for one. */
const RETIRED_TOOLS = [
  'render_cv',
  'view_graph',
  'get_cv_template',
  'import_graph',
  'get_timeline',
  'query_graph',
  'add_facts',
  'amend_node',
  'delete_node',
  'export_graph',
  'restore_graph',
  'get_career',
  'search_career',
  'add_career_facts',
  'amend_career_entry',
  'delete_career_entry',
  'import_career',
  'find_entities',
  'get_entity',
  'get_profile',
  'add_event',
  'amend_event',
  'delete_event',
  'amend_entity',
  'delete_entity',
  'timeline_refresh',
  'get_document',
  'put_document',
  'list_versions',
  'restore_version',
  'export_career',
  'restore_career',
] as const;

/** A whole tool name, so `export_career_record` does not count as `export_career`. */
function wholeName(name: string): RegExp {
  return new RegExp(`(?<!\\w)${name}(?!\\w)`);
}

beforeEach(freshRuntime);
afterEach(closeClients);

describe('the door [story:X1]', () => {
  // RFC 6750: no credential gets the bare challenge, a bad one `invalid_token`.
  // Within each half every way of being wrong is one answer, naming nobody.
  it('C223 - #29 /mcp refuses a caller without a token, and reaches no object', async () => {
    const connection = await connectAsPerson();
    const token = connection.accessToken;
    const before = await objectCount();

    const noCredential = await Promise.all([
      post({}),
      post({ authorization: token }),
      post({ authorization: `Basic ${token}` }),
    ]);
    const badToken = await Promise.all([
      post({ authorization: 'Bearer not-a-token' }),
      // A prefix of the real token: an early-exit comparison would answer it faster.
      post({ authorization: `Bearer ${token.slice(0, -1)}` }),
    ]);

    const bodies: string[] = [];
    for (const response of [...noCredential, ...badToken]) {
      expect(response.status).toBe(401);
      bodies.push(await response.text());
    }
    expect(new Set(bodies.slice(0, 3)).size).toBe(1);
    expect(new Set(bodies.slice(3)).size).toBe(1);
    expect(noCredential[0]?.headers.get('www-authenticate')).toContain('resource_metadata=');
    for (const body of bodies) {
      expect(body).not.toContain(token);
      expect(body).not.toContain(connection.person.tenantId);
      expect(body).not.toContain(connection.person.code);
    }

    expect(await objectCount()).toBe(before);
  });

  // Exactly these: an extra name is a tool registered without a
  // description, a catalogue entry or an audit enum line.
  it('C224 - #29 #67 #71 #247 #424 an access token opens /mcp and the registered tools are there', async () => {
    const { client } = await connectedPerson();

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOLS].sort());
    expect(tools).toHaveLength(TOOLS.length);
    expect(client.getServerVersion()).toMatchObject({
      name: 'rolerecord',
      title: 'RoleRecord',
      version: '0.0.0',
    });
    expect(client.getInstructions() ?? '').toContain('get_career_record');

    const { resources } = await client.listResources();
    expect(resources.map((one) => one.uri)).toEqual(['rolerecord://schema', 'ui://rolerecord/career-record', 'ui://rolerecord/home']);
  });

  it('C850 - #68 #71 #77 #247 #424 show_career_record names the record view, show_career_home the home, and no other tool carries view metadata', async () => {
    const { client } = await connectedPerson();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(TOOLS.length);
    const views: Record<string, string> = {
      show_career_record: 'ui://rolerecord/career-record',
      show_career_home: 'ui://rolerecord/home',
    };
    for (const tool of tools) {
      const meta = (tool as { _meta?: Record<string, unknown> })._meta ?? {};
      const uri = views[tool.name];
      expect(meta['ui'], tool.name).toEqual(uri === undefined ? undefined : { resourceUri: uri });
      expect(meta['ui/resourceUri'], tool.name).toBe(uri);
    }
  });

  // One OAuth registration is shared by several clients, so the answer cannot
  // depend on what a client declared: every client gets the page and the view.
  it('C852 - #71 #77 #424 show_career_record answers every client alike: the page as text, the view its data', async () => {
    const { client: plain, connection, tenantId } = await connectedPerson();
    await restoreVia(plain, tenantId, buildFullDocument());

    const plainTools = (await plain.listTools()).tools;
    expect(plainTools.map((tool) => tool.name)).not.toContain('career_record_html');
    const views = ['rolerecord://schema', 'ui://rolerecord/career-record', 'ui://rolerecord/home'];
    expect((await plain.listResources()).resources.map((one) => one.uri)).toEqual(views);

    const fallback = await plain.callTool({ name: 'show_career_record', arguments: {} });
    expect(fallback.isError).not.toBe(true);
    const parts = contentOf(fallback);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.text).toMatch(/^Version \d+: roles [1-9]\d*, careerBreaks \d+, education \d+, projects \d+/);
    expect(parts[1]?.text).toContain('<!doctype html>');
    expect(parts[1]?.text).toContain('<section class="role">');
    expect(parts[1]?.text).not.toContain('<script');
    expect(parts[1]?.text).not.toContain('data-entry');
    const data = fallback.structuredContent as { version: number; record: { roles: unknown[] }; page: string };
    expect(data.version).toBeGreaterThan(0);
    expect(data.record.roles).toHaveLength(buildFullDocument().roles.length);
    expect(data.page).toContain('<section class="role" data-entry="roles[0]" data-kind="role">');
    expect(data.page).not.toContain('<script');

    const second = await connectAsPerson(connection.person);
    const capable = await connectOverHttpAs(second.accessToken, {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
    });
    expect((await capable.listTools()).tools).toEqual(plainTools);
    expect((await capable.listResources()).resources.map((one) => one.uri)).toEqual(views);

    const shown = await capable.callTool({ name: 'show_career_record', arguments: {} });
    expect(shown.isError).not.toBe(true);
    expect(contentOf(shown).map((part) => part.text)).toEqual(parts.map((part) => part.text));
    expect(shown.structuredContent).toEqual(fallback.structuredContent);
  });

  // The view is one HTML document: the record page's style, the forms, and a
  // script that talks only to its host. Its CSP is the spec's default: no network.
  it('C1300 - #424 the record view resource is the MCP App, its forms filled in, asking for no network', async () => {
    const { client } = await connectedPerson();
    const read = await client.readResource({ uri: 'ui://rolerecord/career-record' });
    expect(read.contents).toHaveLength(1);
    const view = read.contents[0] as { uri: string; mimeType: string; text: string; _meta?: unknown };
    expect(view.uri).toBe('ui://rolerecord/career-record');
    expect(view.mimeType).toBe('text/html;profile=mcp-app');
    expect(view._meta).toBeUndefined();
    expect(view.text.startsWith('<!doctype html>')).toBe(true);
    expect(view.text).not.toMatch(/\/\*[A-Z_]+\*\//);
    expect(view.text).toContain(CAREER_RECORD_STYLE);
    expect(view.text).toContain(JSON.stringify(RECORD_FORMS));
    expect(view.text).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|(src|href)="http/);
  });

  // `docs/hosting/sign-in-and-support.md` reads these events to learn, per host, when the tool list is
  // refreshed.
  it('C859 - #49 a client\'s initialize and its tool-list fetch are audit events, with what it declared', async () => {
    const { client: plain, connection, tenantId } = await connectedPerson();
    await plain.listTools();

    const capable = await connectOverHttpAs((await connectAsPerson(connection.person)).accessToken, {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
    });
    await capable.listTools();

    const events = (await auditEvents(tenantId)).filter((event) => event.ev === 'client');
    const initialized = events.filter((event) => event.kind === 'initialized');
    const listed = events.filter((event) => event.kind === 'tools_listed');
    expect(initialized).toHaveLength(2);
    expect(listed).toHaveLength(2);

    // Never an address.
    for (const event of initialized) {
      expect(event.name).toBe('graphlog-worker-test');
      expect(event.ver).toBe('0.0.0');
      expect(event.person).toBe(tenantId);
      expect(event.client).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
      expect(event.proto).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(initialized.map((event) => event.views)).toEqual([false, true]);
    expect(new Set(initialized.map((event) => event.client)).size).toBe(2);

    expect(listed.map((event) => event.n)).toEqual([TOOLS.length, TOOLS.length]);
    expect(listed.map((event) => event.client)).toEqual(initialized.map((event) => event.client));
  });

  // `REGISTERED_TOOL_COUNT` exists because the SDK's registry is private; this
  // catches a tool added without updating it.
  it('C860 - #49 the tool count the audit states is what tools/list answers, whatever the client declared', async () => {
    const { client: plain, connection } = await connectedPerson();
    expect((await plain.listTools()).tools).toHaveLength(REGISTERED_TOOL_COUNT);
    const capable = await connectOverHttpAs((await connectAsPerson(connection.person)).accessToken, {
      extensions: { 'io.modelcontextprotocol/ui': {} },
    });
    expect((await capable.listTools()).tools).toHaveLength(REGISTERED_TOOL_COUNT);
  });

  // The route half: the person's own audit table has nothing to say about a
  // call that was never served.
  it('C480 - #53 #59 #65 #67 #83 #247 every removed tool is off the surface down the real route, and no row names one', async () => {
    const { client, tenantId } = await connectedPerson();
    await client.callTool({ name: 'export_career_record', arguments: {} });

    const removed = RETIRED_TOOLS;
    const { tools } = await client.listTools();
    for (const name of removed) {
      expect(tools.map((tool) => tool.name), name).not.toContain(name);

      const gone = await client.callTool({ name, arguments: {} });
      expect(isErrorOf(gone), name).toBe(true);
      expect(textOf(gone).toLowerCase(), name).toContain('not found');
    }

    // An unserved call raises no tool event, so the export's is the only row.
    const events = await auditEvents(tenantId);
    const calls = events.filter((event) => event.ev === 'tool');
    expect(calls.map((event) => (event as { tool?: string }).tool)).toEqual(['export_career_record']);
    const written = JSON.stringify(events);
    // Whole names: a row naming `export_career_record` does not name `export_career`.
    for (const name of removed) expect(written, name).not.toMatch(wholeName(name));
    expect(written).not.toContain('renderKind');
  });

  // The tenant is the object's name, chosen by the Worker; a header naming
  // somebody else is not read.
  it('C225 - #29 the caller cannot choose whose object answers, and two people are two objects', async () => {
    const other = await enrol('Somebody Else');
    const connection = await connectAsPerson();
    const tenantId = connection.person.tenantId;
    const client = await connectOverHttp(connection.accessToken, {
      'x-graphlog-tenant': other.tenantId,
    });
    const file = {
      tenantId: connection.person.tenantId,
      exportedAt: '2026-09-15T08:00:00.000Z',
      schemaVersion: STORED_DOCUMENT_VERSION,
      document: buildTestDocument('Alex Rivera, engineer'),
    };
    await client.callTool({ name: 'import_career_record', arguments: { export: file } });

    // Nothing written reads as version 0 and the empty shell.
    expect(await inStore(tenantId, (store) => store.read().version)).toBe(1);
    expect(await inStore(tenantId, (store) => store.read().document.header.headline)).toBe(
      'Alex Rivera, engineer',
    );
    expect(await inStore(other.tenantId, (store) => store.read().version)).toBe(0);
    expect(await inStore(other.tenantId, (store) => store.read().document)).toEqual(EMPTY_DOCUMENT);

    const direct = await stubFor(other.tenantId).fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: ACCEPT },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'export_career_record', arguments: {} },
        }),
      }),
    );
    const answer = (await direct.json()) as { result?: unknown };
    expect(isErrorOf(answer.result)).toBe(false);
    expect(JSON.stringify(answer.result)).not.toContain('Alex Rivera');
    expect(contentOf(answer.result).some((part) => part.type === 'resource')).toBe(true);
  });

  // GET matters: in stateless mode the transport answers a GET with a standalone
  // SSE stream nothing closes, keeping the Durable Object awake. The spec allows
  // 405. The preflight is the OAuth library's, which answers `*` for methods.
  it('C226 - #29 /mcp serves POST, answers the preflight, and refuses the rest', async () => {
    const connection = await connectAsPerson();
    const before = await objectCount();
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await workerFetch(
        new Request(MCP_URL, {
          method,
          headers: {
            authorization: `Bearer ${connection.accessToken}`,
            accept: 'text/event-stream',
          },
        }),
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow'), method).toBe('POST, OPTIONS');
    }

    // A browser sends no credentials on a preflight.
    const preflight = await workerFetch(
      new Request(MCP_URL, { method: 'OPTIONS', headers: { origin: 'https://claude.ai' } }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).not.toBeNull();
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://claude.ai');

    // The gate is in the Worker, so no object wakes.
    expect(await objectCount()).toBe(before);
  });

  // The request id is a header anyone can set, and the audit shape refuses a
  // malformed one; dropping the event with it would let the header erase a call.
  it('C229 - #29 a malformed request id costs the correlation, not the event', async () => {
    const direct = await stubFor(TENANT).fetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: ACCEPT,
          'x-graphlog-rid': 'not a request id',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'export_career_record', arguments: {} },
        }),
      }),
    );
    expect(direct.status).toBe(200);

    const events = await auditEvents(TENANT);
    expect(events.map((event) => event.ev)).toEqual(['tool']);
    const tools = events.filter((event) => event.ev === 'tool');
    // `ok`, not `empty_store`: an unwritten store exports an empty career.
    expect(tools[0]).toMatchObject({ tool: 'export_career_record', outcome: 'ok' });
    expect(tools[0]?.rid).toBeUndefined();
  });

  // C219's state: rows written by a newer build, a one-command mistake with
  // `wrangler rollback`.
  it('C228 - #29 an object that refuses to open answers /mcp with a refusal, not a crash', async () => {
    const connection = await connectAsPerson();
    const tenantId = connection.person.tenantId;
    await inStore(tenantId, (store) =>
      store.update(() => ({ document: buildTestDocument(), note: 'the first write' })),
    );
    await stubFor(tenantId).status();
    await inStore(tenantId, (_store, state) => {
      state.storage.sql.exec("update meta set value = '99' where key = 'schema_version'");
    });
    await abortAllDurableObjects();

    const response = await post({ authorization: `Bearer ${connection.accessToken}` });

    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: { code?: number; message?: string } };
    expect(body.error?.code).toBe(-32603);
    expect(body.error?.message).toMatch(/schema version 99/);
  });
});
