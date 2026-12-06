// A value that moves when the surface did not would mark every client stale
// after every deploy; one that stands still when a description changed would
// mark nobody. The "it moves" legs use servers built here, never by editing
// `surface-text.json`.
import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { fingerprintOf, surfaceFingerprint, surfaceServer } from '../src/surface.js';

/** Built by hand: `createServer` publishes fixed text by design. */
function statedServer(instructions: string, description: string): McpServer {
  const server = new McpServer({ name: 'RoleRecord', version: '0.0.0' }, { instructions });
  server.registerTool('get_career_record', { description, inputSchema: {} }, () => ({
    content: [{ type: 'text', text: 'ok' }],
  }));
  return server;
}

describe('the surface fingerprint [story:X1]', () => {
  it('C878 - #49 #247 one build has one fingerprint, and any change to what a client is handed moves it', async () => {
    const first = await fingerprintOf([surfaceServer()]);
    const second = await fingerprintOf([surfaceServer()]);

    // Of the surface, not of the server objects: a stored value is compared
    // with one computed in another isolate on another day.
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(first);
    expect(await surfaceFingerprint()).toBe(first);

    const stated = await fingerprintOf([statedServer('read the schema once', 'the whole career')]);
    expect(stated).toMatch(/^[0-9a-f]{16}$/);
    expect(await fingerprintOf([statedServer('read the schema twice', 'the whole career')])).not.toBe(
      stated,
    );
    expect(await fingerprintOf([statedServer('read the schema once', 'the whole career, again')])).not.toBe(
      stated,
    );
  });

  // A hash over `JSON.stringify` alone would see key order and mark every
  // client stale over nothing.
  it('C889 - #49 the same surface written in a different key order is the same fingerprint', async () => {
    const metaServer = (meta: Record<string, unknown>): McpServer => {
      const server = new McpServer({ name: 'RoleRecord', version: '0.0.0' }, {});
      server.registerTool(
        'show_career_record',
        { description: 'their whole career as one page', inputSchema: {}, _meta: meta },
        () => ({ content: [{ type: 'text', text: 'ok' }] }),
      );
      return server;
    };
    const one = await fingerprintOf([
      metaServer({ ui: { resourceUri: 'ui://rolerecord/career-record' }, 'ui/resourceUri': 'ui://rolerecord/career-record' }),
    ]);
    const other = await fingerprintOf([
      metaServer({ 'ui/resourceUri': 'ui://rolerecord/career-record', ui: { resourceUri: 'ui://rolerecord/career-record' } }),
    ]);
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(other).toBe(one);

    expect(
      await fingerprintOf([metaServer({ ui: { resourceUri: 'ui://rolerecord/other' } })]),
    ).not.toBe(one);
  });
});
