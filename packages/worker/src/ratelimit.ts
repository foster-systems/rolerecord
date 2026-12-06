// Workers rate limiting bindings, one per budget, declared in `wrangler.jsonc`.
// `period` can only be 10 or 60 s, and counts are per location and eventually
// consistent: a bound on a flood, not accounting. Hourly budgets cannot be
// expressed, so `/register` and `RL_SIGNIN_IP` take the strictest per-minute
// limit that still lets a person retry. Turnstile bounds callers; these bound one caller.
// An address's daily code budget is the registry's (`CODES_PER_DAY`).
//
// OAuth and browser routes are keyed by `cf-connecting-ip`, never stored, logged
// or audited; an IPv6 address by its /64, which one home or office usually holds whole.
// A forged header can only evade the limit, not spend another's bucket.

export const LIMITED_ROUTES = {
  '/authorize': 'RL_AUTHORIZE',
  '/consent': 'RL_CONSENT',
  // Shared binding, but keyed by `${pathname}:${caller}`, so each path counts on its own.
  '/consent/email': 'RL_CONSENT',
  '/consent/code': 'RL_CONSENT',
  '/consent/access': 'RL_CONSENT',
  '/consent/signin': 'RL_CONSENT',
  '/consent/finish': 'RL_CONSENT',
  '/account/delete': 'RL_CONSENT',
  '/account/delete/email': 'RL_CONSENT',
  '/account/delete/code': 'RL_CONSENT',
  '/account/delete/confirm': 'RL_CONSENT',
  '/account/pay': 'RL_CONSENT',
  '/account/pay/email': 'RL_CONSENT',
  '/account/pay/code': 'RL_CONSENT',
  '/account/pay/confirm': 'RL_CONSENT',
  '/account/withdraw': 'RL_CONSENT',
  '/account/withdraw/email': 'RL_CONSENT',
  '/account/withdraw/code': 'RL_CONSENT',
  '/account/withdraw/confirm': 'RL_CONSENT',
  '/token': 'RL_TOKEN',
  '/register': 'RL_REGISTER',
} as const;

export const RL_SIGNIN_IP = 'RL_SIGNIN_IP';

export type LimitedRoute = keyof typeof LIMITED_ROUTES;

// Must match `wrangler.jsonc`; C240 asserts it.
export const RATE_LIMITS: Readonly<Record<string, { limit: number; period: 10 | 60 }>> = {
  RL_AUTHORIZE: { limit: 7, period: 60 },
  RL_CONSENT: { limit: 10, period: 60 },
  RL_TOKEN: { limit: 4, period: 60 },
  RL_REGISTER: { limit: 2, period: 60 },
  RL_MCP: { limit: 60, period: 60 },
  RL_SIGNIN_IP: { limit: 2, period: 60 },
};

// The only place this Worker reads a caller's address.
export const ADDRESS_HEADER = 'cf-connecting-ip';

export const UNKNOWN_CALLER = 'unknown';

export function callerKey(request: Request): string {
  const address = request.headers.get(ADDRESS_HEADER);
  if (address === null || address === '') return UNKNOWN_CALLER;
  return address.includes(':') && !address.includes('.') ? prefix64(address) : address;
}

// A malformed value, which only a caller off Cloudflare's edge can send, is its own key.
function prefix64(address: string): string {
  const [head = '', tail, ...rest] = address.toLowerCase().split('::');
  const before = head === '' ? [] : head.split(':');
  const after = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - before.length - after.length;
  const groups = tail === undefined ? before : [...before, ...Array<string>(Math.max(0, missing)).fill('0'), ...after];
  if (rest.length > 0 || groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return address;
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

// The CORS header keeps a browser from seeing an opaque failure instead of a 429.
// Deliberately not audited: each event would be a write to the single-instance
// registry, so a flood would become a flood of registry writes.
export function tooManyRequests(period: number): Response {
  return new Response(null, {
    status: 429,
    headers: {
      'retry-after': String(period),
      'cache-control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function limiter(env: Env, binding: string): RateLimit | undefined {
  const value = (env as unknown as Record<string, unknown>)[binding];
  return typeof value === 'object' && value !== null && 'limit' in value
    ? (value as RateLimit)
    : undefined;
}

// An unconfigured binding lets the request through.
export async function limited(env: Env, binding: string, key: string): Promise<Response | null> {
  const rl = limiter(env, binding);
  if (rl === undefined) return null;
  const { success } = await rl.limit({ key });
  return success ? null : tooManyRequests(RATE_LIMITS[binding]?.period ?? 60);
}

export async function limitedRoute(
  env: Env,
  request: Request,
  pathname: string,
): Promise<Response | null> {
  // Refusing a preflight would only break the request it precedes.
  if (request.method === 'OPTIONS') return null;
  const binding = LIMITED_ROUTES[pathname as LimitedRoute];
  if (binding === undefined) return null;
  return limited(env, binding, `${pathname}:${callerKey(request)}`);
}
