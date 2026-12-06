// A short hash of everything this build hands an MCP client, so the server can
// tell a client still holding an older tool list or instructions.
//
// Read through the server's own `tools/list` and `resources/list` over an
// in-memory client, not `McpServer._registeredTools` (private, SDK-internal).
// Resource bodies are excluded: they are read on demand. Resource metadata is in.
// The server version is the constant `0.0.0`; wiring it to `package.json` would
// mark every client stale on every release.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { sha256Hex } from './secrets.js';
import { createServer } from './server.js';
import { createMemoryStore } from './store.js';

// 64 bits: a change detector, not a signature; short enough for `/healthz` and audit rows.
const FINGERPRINT_LENGTH = 16;

interface SurfaceRecord {
  readonly server: unknown;
  readonly instructions: string | null;
  readonly tools: readonly unknown[];
  readonly resources: readonly unknown[];
}

// Keys sorted at every level; arrays keep order (tool order is part of the surface).
// Not `canonicalJson` from `@graphlog/core`: that orders keys by the profile schema.
function sortedDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedDeep);
  if (typeof value !== 'object' || value === null) return value;
  const entries = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(entries).sort()) {
    const member = entries[key];
    if (member === undefined) continue;
    sorted[key] = sortedDeep(member);
  }
  return sorted;
}

// `McpServer` declares `resources` only once one is registered, and a test server
// may register neither list, hence the capability guards.
async function readSurface(server: McpServer): Promise<SurfaceRecord> {
  const client = new Client({ name: 'rolerecord-surface', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const capabilities = client.getServerCapabilities();
    // `McpServer` never paginates these lists.
    const tools = capabilities?.tools === undefined ? [] : (await client.listTools()).tools;
    const resources =
      capabilities?.resources === undefined ? [] : (await client.listResources()).resources;
    return {
      server: client.getServerVersion() ?? null,
      instructions: client.getInstructions() ?? null,
      tools,
      resources,
    };
  } finally {
    await client.close();
  }
}

// Takes servers so tests can feed altered ones. Throws; `surfaceFingerprint` contains it.
export async function fingerprintOf(servers: readonly McpServer[]): Promise<string> {
  const surfaces: SurfaceRecord[] = [];
  for (const server of servers) surfaces.push(await readSurface(server));
  const digest = await sha256Hex(JSON.stringify(sortedDeep({ surfaces })));
  return digest.slice(0, FINGERPRINT_LENGTH);
}

const SURFACE_NOW = '2026-01-01T00:00:00.000Z';
// Nobody's: no request ever reaches a server built here.
const SURFACE_TENANT_ID = '00000000-0000-4000-8000-000000000000';

// Throwaway server; its empty store exists only because `createServer` requires one.
export function surfaceServer(): McpServer {
  return createServer({
    store: createMemoryStore(null, { now: () => SURFACE_NOW }),
    tenantId: SURFACE_TENANT_ID,
    now: () => SURFACE_NOW,
  });
}

// Per isolate: the surface is a build-time constant. Holds the resolved value, never a
// promise, which would be shared across request contexts. A failure is memoized too.
let memo: string | null | undefined;

// Never throws: `null` when it cannot be computed. Consumers must not substitute a
// placeholder, which would leave a registration mismatched for ever.
export async function surfaceFingerprint(): Promise<string | null> {
  if (memo !== undefined) return memo;
  let resolved: string | null;
  try {
    resolved = await fingerprintOf([surfaceServer()]);
  } catch {
    resolved = null;
  }
  memo = resolved;
  return resolved;
}
