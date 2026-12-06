// Configuration of `@cloudflare/workers-oauth-provider`. Who the person is lives
// in `consent.ts`; what gets recorded in `events.ts`.
//
// The provider is built per request: its resource is the request's origin, and
// its callbacks' audit events must reach a Durable Object. The constructor does no I/O.
import { getOAuthApi, OAuthProvider, type OAuthHelpers, type OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';
import { GrantType, OAuthError } from '@cloudflare/workers-oauth-provider';
import { AUDIT_RPC_METHODS, REGISTERED_TOOLS, type HttpEvent } from './audit.js';
import { redirectAllowed } from './consent.js';
import { note } from './events.js';
import { MCP_ROUTE, mcpMethodGate, readMcpRequest, type McpRequestSeen } from './mcp.js';
import { limited } from './ratelimit.js';
import { CLIENT_HEADER, HOSTED_HEADER, REQUEST_ID_HEADER } from './tenant.js';
import { hosted } from './stripe.js';
import { createRegistryObject, createTenantObjects, isTenantId } from './tenants.js';

// A grant lives ninety days from sign-in, and each refresh moves that to ninety
// days from the refresh: a person who uses RoleRecord never reconnects.
export const ACCESS_TOKEN_TTL = 3_600;
export const REFRESH_TOKEN_TTL = 90 * 24 * 60 * 60;

export const SCOPE = 'graphlog';

const MAX_CLIENT_METADATA = 8192;

/** What the consent page puts in the grant, and all the API handler ever reads. */
interface GrantProps {
  readonly tenantId?: string;
  /** Stamped by `tokenExchangeCallback`; absent until the grant's next token exchange. */
  readonly clientId?: string;
}

// The library mints sixteen base62 characters; a forwarded header is checked, not trusted.
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The request as the person's object sees it: method, body, the headers the MCP
 * transport reads, and a request id. The bearer token is never forwarded, so it
 * cannot be recorded by accident on the far side.
 */
function forwarded(request: Request, client: string | undefined, rid: string, paid: boolean): Request {
  const headers = new Headers();
  for (const name of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version']) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (client !== undefined) headers.set(CLIENT_HEADER, client);
  headers.set(REQUEST_ID_HEADER, rid);
  if (paid) headers.set(HOSTED_HEADER, '1');
  return new Request(request, { headers });
}

// The clock moves only on I/O, so a time taken here, before the token is read,
// is when the request arrived.
const arrivals = new WeakMap<Request, number>();

export function markArrival(request: Request): void {
  arrivals.set(request, Date.now());
}

// A name outside the list, a retired tool's included, is `other`: the caller chose it.
function oneOf<T extends string>(allowed: readonly T[], value: string | undefined): T | 'other' | undefined {
  if (value === undefined) return undefined;
  return (allowed as readonly string[]).includes(value) ? (value as T) : 'other';
}

// Only requests that ask for something get a row: a caller's pings, notifications
// and unreadable bodies would push the person's older rows out of the capped log.
function requestEvent(
  fields: Pick<HttpEvent, 'rid' | 'person' | 'status' | 'ms' | 'bytes'>,
  seen: McpRequestSeen,
): HttpEvent | null {
  const rpc = oneOf(AUDIT_RPC_METHODS, seen.methods[0]);
  if (rpc === undefined || rpc === 'other' || rpc === 'ping' || rpc.startsWith('notifications/')) {
    return null;
  }
  const tool = oneOf(REGISTERED_TOOLS, seen.calls[0]?.name);
  return {
    ev: 'http',
    addr: 'unknown',
    method: 'POST',
    route: '/mcp',
    ...fields,
    rpc,
    ...(tool !== undefined ? { tool } : {}),
    ...(seen.methods.length > 1 ? { n: seen.methods.length } : {}),
  };
}

/**
 * `/mcp`, behind a valid access token. `ctx.props.tenantId` is set only by
 * `consent.ts` and no caller can write it: it is the one place a person is chosen.
 */
const mcpApiHandler = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext<GrantProps>,
  ): Promise<Response> {
    // The library matches api routes by path segment, so `/mcp/x` arrives here
    // too. It gets 404 (401 if unauthenticated, since the token is checked first).
    if (new URL(request.url).pathname !== MCP_ROUTE) {
      return new Response('404 not found\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const tenantId = ctx.props.tenantId;
    if (tenantId === undefined || !isTenantId(tenantId)) {
      // A grant with no usable person is a wiring bug, hence 500.
      await note(env, 'bearer_refused');
      return Response.json(
        {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'rolerecord: this grant names no person.' },
          id: null,
        },
        { status: 500, headers: { 'cache-control': 'no-store' } },
      );
    }
    // Gated here so a GET or DELETE never wakes an object; the object keeps the same gate.
    const gated = mcpMethodGate(request);
    if (gated !== null) return gated;
    // Keyed by person, not address. After the method gate and before the object
    // is addressed, so a flood never wakes it.
    const flooded = await limited(env, 'RL_MCP', tenantId);
    if (flooded !== null) return flooded;
    const arrived = arrivals.get(request);
    // Read here and again in the object: the Worker names the request, the object answers it.
    const seen = await readMcpRequest(request);
    // 16 hex characters, the widest the audit shape accepts. Stored only in the person's own audit table.
    const rid = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    const client = ctx.props.clientId;
    const tenant = createTenantObjects(env).forTenant(tenantId);
    // `fetch`, not RPC, so the 32 MiB RPC argument cap does not apply.
    const answer = await tenant.fetch(
      forwarded(request, typeof client === 'string' && CLIENT_ID.test(client) ? client : undefined, rid, hosted(env)),
    );
    // Read whole, so the time covers the answer and its size is known.
    const body = await answer.arrayBuffer();
    const event = requestEvent(
      {
        rid,
        person: tenantId,
        status: answer.status,
        // 0, not a later start, if the arrival was never marked: a wiring bug shows as zeros.
        ms: arrived === undefined ? 0 : Date.now() - arrived,
        bytes: body.byteLength,
      },
      seen,
    );
    if (event !== null) ctx.waitUntil(tenant.recordRequest(event).catch(() => undefined));
    return new Response(body, answer);
  },
};

// A registry that cannot answer lets the refresh through: an outage must not end every connection.
async function accountGone(env: Env, tenantId: string): Promise<boolean> {
  try {
    return (await createRegistryObject(env).get(tenantId)) === null;
  } catch {
    return false;
  }
}

/**
 * `defaultHandler` serves everything the library does not own; the library
 * injects `env.OAUTH_PROVIDER` into it.
 */
export function createOAuthProvider(
  env: Env,
  defaultHandler: ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>['fetch']> },
  origin: string,
): OAuthProvider<Env> {
  return new OAuthProvider<Env>(oauthOptions(env, defaultHandler, origin));
}

/** The helpers `env.OAUTH_PROVIDER` holds in a request, for code outside one (the daily run). */
export function oauthHelpers(
  env: Env,
  defaultHandler: ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>['fetch']> },
  origin: string,
): OAuthHelpers {
  return getOAuthApi(oauthOptions(env, defaultHandler, origin), env);
}

/** `origin` makes the resource every token is bound to, so it must be the origin clients connect to. */
function oauthOptions(
  env: Env,
  defaultHandler: ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>['fetch']> },
  origin: string,
): OAuthProviderOptions<Env> {
  const options: OAuthProviderOptions<Env> = {
    resourceMetadata: { resource: `${origin}${MCP_ROUTE}` },
    // `ctx.props` is `unknown` on `ExecutionContext`, so a handler that narrows
    // it does not match `ExportedHandlerWithFetch`. The cast is type-only.
    apiHandlers: { [MCP_ROUTE]: mcpApiHandler as never },
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    scopesSupported: [SCOPE],
    accessTokenTTL: ACCESS_TOKEN_TTL,
    refreshTokenTTL: REFRESH_TOKEN_TTL,
    refreshTokenIdleTTL: REFRESH_TOKEN_TTL,
    // `allowPlainPKCE` stays at its default, false: S256 only.

    // The only hook into `/token`. Returning nothing keeps the props and TTLs as configured.
    tokenExchangeCallback: async ({ grantType, userId, clientId, props }) => {
      const grant = props as GrantProps | undefined;
      const tenantId = grant?.tenantId ?? userId;
      // A deleted account, whose grants leg failed: `invalid_grant` makes the
      // library revoke the grant. Before `note`, which would recreate its object.
      if (grantType === GrantType.REFRESH_TOKEN && (await accountGone(env, tenantId))) {
        throw new OAuthError('invalid_grant', { description: 'this account no longer exists' });
      }
      await note(
        env,
        grantType === GrantType.REFRESH_TOKEN ? 'token_refreshed' : 'code_exchanged',
        { tenantId, clientId },
      );
      // Stamped on both exchange kinds, so an older grant picks it up at its next refresh.
      if (grant?.clientId === clientId) return;
      return { newProps: { ...(grant ?? {}), tenantId, clientId } };
    },

    // The library mints the client id after this callback, so the event cannot carry it.
    // Registrations never expire, so their size is bounded here; claude.ai's is a few hundred bytes.
    clientRegistrationCallback: async ({ clientMetadata }) => {
      if (JSON.stringify(clientMetadata).length > MAX_CLIENT_METADATA) {
        return { code: 'invalid_client_metadata', description: 'client metadata over 8 KiB' };
      }
      const uris = clientMetadata['redirect_uris'];
      if (!Array.isArray(uris) || !uris.some((uri) => typeof uri === 'string' && redirectAllowed(uri))) {
        await note(env, 'redirect_refused');
        return {
          code: 'invalid_redirect_uri',
          description: "redirect_uris must include a supported client's callback or a loopback one",
        };
      }
      await note(env, 'client_registered');
      return undefined;
    },

    // Must stay: the library's default `onError` is `console.warn`, which would
    // log per request what the caller sent. Refusals are recorded by
    // `noteRefusal` instead, because this hook is synchronous and a DO write is not.
    onError: (): void => {
      // Nothing, on purpose.
    },
  };
  // `undefined` means a registered client never expires, so
  // `client_secret_expires_at` is `0`. The library default is ninety days,
  // which would silently break a connector. Assigned through an index signature
  // because `exactOptionalPropertyTypes` refuses an explicit `undefined`, and
  // the library reads the key's presence.
  (options as unknown as Record<string, unknown>)['clientRegistrationTTL'] = undefined;
  return options;
}

/**
 * `/token` refusals, recorded as a class from the response status, where the
 * audit write can be awaited. Nothing of the request reaches the record. A
 * refused caller is nobody, so it goes to the registry's log. A refused `/mcp`
 * call is not recorded: it has no budget before the token check, and a row each
 * would let anyone flood the one registry.
 */
export async function noteRefusal(
  env: Env,
  request: Request,
  response: Response,
): Promise<void> {
  if (response.status !== 400 && response.status !== 401 && response.status !== 403) return;
  if (new URL(request.url).pathname === '/token') await note(env, 'grant_refused');
}
