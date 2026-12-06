// `/mcp` on the SDK's `WebStandardStreamableHTTPServerTransport`, shaped for a
// Durable Object answering:
//   - Stateless: transport and server are built per request; the object, one per
//     person, is the session.
//   - JSON responses, not SSE: an open stream keeps the object awake and billed.
//   - GET and DELETE get 405: a stateless GET opens an SSE stream nothing closes.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

export const MCP_ROUTE = '/mcp';

const ALLOW = 'POST, OPTIONS';

// Browser clients need CORS; one that cannot read `mcp-session-id` cannot tell a
// stateless server from a broken one.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
} as const;

const PREFLIGHT = {
  ...CORS,
  'Access-Control-Allow-Methods': ALLOW,
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version',
  'Access-Control-Max-Age': '86400',
} as const;

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}

export function rpcError(status: number, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: '2.0', error: { code, message }, id: null },
    { status, headers: { ...CORS, 'cache-control': 'no-store' } },
  );
}

// `null` for a POST. Called by the Worker before forwarding, so a GET never wakes an
// object, and again inside the object. Preflight is answered before the access check:
// browsers send no credentials on a preflight.
export function mcpMethodGate(request: Request): Response | null {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: PREFLIGHT });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...CORS, allow: ALLOW } });
  }
  return null;
}

// What one request carried, read for the audit before the transport consumes it.
// Decides nothing; an unparsable body yields no methods and the transport refuses it.
export interface McpRequestSeen {
  readonly methods: readonly string[];
  readonly protocol?: string;
  readonly calls: readonly McpToolCall[];
}

// The response carries no tool name, so a result is matched to its tool from here.
// `1` and `"1"` are different JSON-RPC ids; keep them apart in any index.
export interface McpToolCall {
  readonly id: string | number;
  readonly name: string;
}

export async function readMcpRequest(request: Request): Promise<McpRequestSeen> {
  try {
    const body: unknown = await request.clone().json();
    const messages = Array.isArray(body) ? body : [body];
    const methods: string[] = [];
    const calls: McpToolCall[] = [];
    let protocol: string | undefined;
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) continue;
      const method = (message as { method?: unknown }).method;
      if (typeof method !== 'string') continue;
      methods.push(method);
      if (method === 'initialize') {
        const version = (message as { params?: { protocolVersion?: unknown } }).params?.protocolVersion;
        if (typeof version === 'string') protocol = version;
      }
      if (method === 'tools/call') {
        // Skips notifications (no `id`) and non-string names (refused by the SDK).
        const id = (message as { id?: unknown }).id;
        const name = (message as { params?: { name?: unknown } }).params?.name;
        if ((typeof id === 'string' || typeof id === 'number') && typeof name === 'string') {
          calls.push({ id, name });
        }
      }
    }
    return protocol === undefined ? { methods, calls } : { methods, protocol, calls };
  } catch {
    return { methods: [], calls: [] };
  }
}

// `build` is a factory: a stateless transport cannot be reused, and a connected server
// cannot connect to another transport.
export async function handleMcpRequest(
  request: Request,
  build: () => McpServer,
  after?: (server: McpServer, seen: McpRequestSeen) => Promise<void>,
): Promise<Response> {
  const gated = mcpMethodGate(request);
  if (gated !== null) return gated;
  // Before the transport takes the body; `readMcpRequest` clones.
  const seen = after === undefined ? undefined : await readMcpRequest(request);

  // No `sessionIdGenerator` means stateless mode.
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  try {
    const server = build();
    await server.connect(transport);
    const response = withCors(await transport.handleRequest(request));
    // `after` reads what the client said at `initialize` off the server that answered.
    if (after !== undefined && seen !== undefined) await after(server, seen);
    return response;
  } catch (error) {
    // Never a tool failure (`guard` in `server.ts` handles those). Nothing of the
    // request is echoed back.
    return rpcError(500, -32603, error instanceof Error ? error.message : String(error));
  }
}
