// The window is sixty seconds of wall clock inside the platform's limiter and
// no fake timer reaches it, so these cases prove the refusal, not recovery.
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import wranglerText from '../wrangler.jsonc?raw';
import {
  auditEvents,
  authorizePage,
  call,
  callAs,
  closeClients,
  connectAsPerson,
  currentCaller,
  freshRuntime,
  MCP_URL,
  objectCount,
  pkce,
  postConsent,
  registerClient,
  registryEvents,
  workerFetch,
} from './harness.js';
import { callerKey, RATE_LIMITS } from '../src/ratelimit.js';

beforeEach(freshRuntime);
afterEach(closeClients);

async function hammerRegister(times: number): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) {
    const response = await call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        client_name: `flood-${String(i)}`,
        token_endpoint_auth_method: 'client_secret_post',
      }),
    });
    statuses.push(response.status);
  }
  return statuses;
}

describe('the browser and client legs carry a budget [story:A1]', () => {
  // Shown on `/register` because it has the strictest budget: two a minute.
  it('C236 - #29 one caller floods their own bucket and nobody else’s', async () => {
    const flooder = callAs('198.51.100.7');
    const statuses = await hammerRegister(RATE_LIMITS['RL_REGISTER']?.limit ?? 2);
    expect(statuses.every((status) => status === 201), statuses.join(',')).toBe(true);

    const refused = await call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    });
    expect(refused.status).toBe(429);
    expect((await hammerRegister(1))[0]).toBe(429);
    expect(currentCaller()).toBe(flooder);

    callAs('198.51.100.8');
    expect((await hammerRegister(1))[0]).toBe(201);
  });

  it('C237 - #29 each route has its own budget', async () => {
    // `registerClient` rotates the address, so the flood's address is set after it.
    const client = await registerClient();
    const { challenge } = await pkce();
    callAs('198.51.100.9');

    await hammerRegister((RATE_LIMITS['RL_REGISTER']?.limit ?? 2) + 1);
    expect((await hammerRegister(1))[0]).toBe(429);

    const page = await authorizePage({ clientId: client.clientId, challenge });
    expect(page.status).toBe(200);
    const consented = await postConsent(page.pending ?? '', 'glg_not-the-code');
    expect(consented.status).toBe(400);
  });

  // Refusals are not recorded: an event per refusal would go to the
  // single-instance registry, so a flood would become a flood of writes.
  it('C238 - #29 the refusal is a bare 429 with a retry-after, and is not recorded', async () => {
    callAs('198.51.100.10');
    // Read the log after the budget is spent: each successful registration
    // raises `client_registered` itself.
    await hammerRegister((RATE_LIMITS['RL_REGISTER']?.limit ?? 2) + 1);
    const before = (await registryEvents()).length;

    const refused = await call('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toBe('');
    expect(refused.headers.get('retry-after')).toBe('60');
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
    expect(refused.headers.get('cache-control')).toBe('no-store');

    const after = await registryEvents();
    expect(after.length).toBe(before);
    expect(JSON.stringify(after)).not.toContain('198.51.100.10');
  });

  // `/mcp` is keyed by the person, since the grant has settled who is calling.
  it('C239 - #29 /mcp is budgeted per person, and a refused call records nothing', async () => {
    const alex = await connectAsPerson();
    const budget = RATE_LIMITS['RL_MCP']?.limit ?? 60;

    const post = (token: string): Promise<Response> =>
      workerFetch(
        new Request(MCP_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
      );

    const statuses: number[] = [];
    for (let i = 0; i < budget; i++) statuses.push((await post(alex.accessToken)).status);
    expect(statuses.filter((status) => status === 429).length, statuses.join(',')).toBe(0);

    // The timing rows of earlier requests land after their answers, so they are not counted.
    const eventsBefore = (await auditEvents(alex.person.tenantId)).filter((event) => event.ev !== 'http').length;
    const objectsBefore = await objectCount();
    const flooded = await post(alex.accessToken);
    expect(flooded.status).toBe(429);
    expect(await flooded.text()).toBe('');

    // The refusal happens in the Worker; the object is never asked.
    expect((await auditEvents(alex.person.tenantId)).filter((event) => event.ev !== 'http').length).toBe(eventsBefore);
    expect(await objectCount()).toBe(objectsBefore);

    const bo = await connectAsPerson();
    expect((await post(bo.accessToken)).status).toBe(200);
  });

  it('C1521 - an IPv6 caller is keyed by its /64; IPv4 and an unknown caller by themselves', () => {
    const keyOf = (address: string | null): string =>
      callerKey(new Request('https://x.test/', address === null ? {} : { headers: { 'cf-connecting-ip': address } }));
    expect(keyOf('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(keyOf('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(keyOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(keyOf('::1')).toBe('0:0:0:0::/64');
    expect(keyOf('198.51.100.7')).toBe('198.51.100.7');
    expect(keyOf(null)).toBe('unknown');
  });

  it('C1549 - a malformed IPv6 header is its own key, never a throw', () => {
    for (const address of ['1:2:3:4:5:6:7:8::1', '1::2::3', '1:2:3', ':::', 'g:h:i:j::1']) {
      expect(callerKey(new Request('https://x.test/', { headers: { 'cf-connecting-ip': address } })), address).toBe(address);
    }
  });

  it('C1522 - addresses in one IPv6 /64 share one budget; the next /64 has its own', async () => {
    const net = (crypto.getRandomValues(new Uint16Array(1))[0] ?? 0).toString(16);
    const statuses: number[] = [];
    for (const host of ['1', '2', '3']) {
      callAs(`2001:db8:${net}:2::${host}`);
      statuses.push(...(await hammerRegister(1)));
    }
    expect(statuses).toEqual([201, 201, 429]);
    callAs(`2001:db8:${net}:3::1`);
    expect(await hammerRegister(1)).toEqual([201]);
  });

  // A binding with the wrong limit still refuses, just at the wrong number, and
  // nothing else in the suite would see it.
  it('C240 - #29 the budgets in the code are the budgets in wrangler.jsonc', () => {
    const config = JSON.parse(
      wranglerText.replaceAll(/^\s*\/\/.*$/gm, ''),
    ) as { ratelimits?: { name: string; namespace_id: string; simple: { limit: number; period: number } }[] };
    const declared = config.ratelimits ?? [];
    expect(declared.length).toBe(Object.keys(RATE_LIMITS).length);

    for (const binding of declared) {
      const expected = RATE_LIMITS[binding.name];
      expect(expected, `${binding.name} is not in RATE_LIMITS`).toBeDefined();
      expect(binding.simple.limit, binding.name).toBe(expected?.limit);
      expect(binding.simple.period, binding.name).toBe(expected?.period);
      // The binding's schema allows only ten or sixty seconds.
      expect([10, 60], binding.name).toContain(binding.simple.period);
      // Distinct namespaces, or two routes silently share one bucket.
      expect(declared.filter((other) => other.namespace_id === binding.namespace_id).length).toBe(1);
    }
  });
});
