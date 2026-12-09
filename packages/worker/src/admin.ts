// Operator routes; `scripts/admin.mjs` is the CLI in front of them.
// All of them sit behind `ADMIN_SECRET` in one header, compared in constant time.
// A deployment without the secret refuses every route, and no bearer token grants
// admin. Every refusal is the same bare 401, so a caller learns only that the route exists.
import { listDumps } from './dumps.js';
import { growth, TEST_LABELS } from './growth.js';
import { handleIntake } from './intake.js';
import { purgeTenant, revokeGrants } from './purge.js';
import { handleRestore } from './restore.js';
import { secretsMatch, sha256Hex, newSecret } from './secrets.js';
import { budgetAddress, isAddress, normaliseAddress } from './signin.js';
import { createRegistryObject, createTenantObjects, isTenantId } from './tenants.js';
import { revokeVoucher } from './hosting.js';
import { trialFor } from './stripe.js';
import type { OAuthEnv } from './consent.js';

export const ADMIN_PREFIX = '/admin/';

// Compared, never recorded.
export const ADMIN_HEADER = 'x-graphlog-admin';

function json(value: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(value, null, 2)}\n`, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function refused(): Response {
  return new Response(null, { status: 401, headers: { 'cache-control': 'no-store' } });
}

async function isOperator(request: Request, env: Env): Promise<boolean> {
  const expected = env.ADMIN_SECRET;
  if (expected === undefined || expected === '') return false;
  const offered = request.headers.get(ADMIN_HEADER);
  if (offered === null || offered === '') return false;
  return secretsMatch(offered, expected);
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const parsed = await rawBody(request);
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

// `undefined` when not JSON. Tenant routes validate the raw value so a non-object
// body is refused by the schema by name, not flattened into `{}`.
async function rawBody(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}

function stringField(record: Record<string, unknown>, name: string): string {
  const value = record[name];
  return typeof value === 'string' ? value : '';
}

// For a person who asked too often, or whom someone else locked out (`CODES_PER_DAY`).
// The answer says only whether that address had a budget: never the address.
async function resetCodes(env: Env, raw: string): Promise<Response> {
  const address = normaliseAddress(raw);
  if (!isAddress(address)) return json({ error: 'reset-codes needs an email address' }, 400);
  return json({ reset: await createRegistryObject(env).resetCodes(await sha256Hex(budgetAddress(address))) });
}

// The code is shown once: the registry keeps only its SHA-256.
async function enrol(env: Env, label: string): Promise<Response> {
  if (label === '') return json({ error: 'enrol needs a label' }, 400);
  const tenantId = crypto.randomUUID();
  const code = newSecret('glg_');
  const enrolledAt = new Date().toISOString();
  try {
    const enrolled = await createRegistryObject(env).enrol({
      tenantId,
      label,
      codeDigest: await sha256Hex(code),
      enrolledAt,
      ...trialFor(env),
    });
    return json({
      ...enrolled,
      code,
      note: 'that code is shown once and is never stored - only its SHA-256 is. Send it to the person now; a lost one is replaced by deleting and re-enrolling.',
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 409);
  }
}

// Durable Objects cannot be listed, so the registry's table is the only list of people.
// `hashOnly` is how many accounts still need `EMAIL_HASH_KEY` to be found.
async function list(env: Env): Promise<Response> {
  const registry = createRegistryObject(env);
  const { enrolled, withEmail, hashOnly } = await registry.status();
  return json({ enrolled: await registry.list(), counts: { enrolled, withEmail, hashOnly } });
}

async function registryCopy(env: Env): Promise<Response> {
  const registry = createRegistryObject(env);
  const result = await registry.copy();
  const due = await registry.copyDue();
  return json({ ...result, due: due === null ? null : new Date(due).toISOString() });
}

// With a tenant id, that account's row alone; without, every row in the copy goes back to that day.
async function registryRestore(env: Env, key: string, tenantId: string): Promise<Response> {
  if (key === '') return json({ error: 'registry-restore needs a key from registry-copies' }, 400);
  if (tenantId !== '' && !isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  try {
    const restored = await createRegistryObject(env).restoreCopy(key, tenantId === '' ? null : tenantId);
    if (restored === null) return json({ error: `no registry copy ${JSON.stringify(key)}` }, 404);
    return json({ key, restored });
  } catch (error) {
    return json({ key, error: error instanceof Error ? error.message : String(error) }, 409);
  }
}

async function remove(env: OAuthEnv, tenantId: string): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  return json(await purgeTenant(env, tenantId));
}

async function giveVoucher(env: Env, tenantId: string): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  if (!(await createRegistryObject(env).giveVoucher(tenantId))) return json({ error: `no account ${tenantId}` }, 404);
  return json({ tenantId, voucher: true });
}

async function voucherRevoke(env: Env, tenantId: string): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  const revoked = await revokeVoucher(env, tenantId, Date.now());
  if (revoked === null) return json({ error: `no account ${tenantId}` }, 404);
  if (revoked === false) return json({ error: `${tenantId} has no voucher, or it is already revoked` }, 409);
  if (revoked.notice === 'failed') {
    return json({ error: 'the notice mail could not be sent, so the voucher stays; revoke again later' }, 502);
  }
  return json({ tenantId, ...revoked });
}

async function signOut(env: OAuthEnv, tenantId: string): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  return json({ tenantId, revoked: await revokeGrants(env, tenantId) });
}

// Without `afterMs` the object dumps inline. With it, the object's alarm is moved
// instead, which is how `docs/hosting/data.md` checks that alarms still run after a deploy.
async function dumpNow(env: Env, tenantId: string, afterMs: number | null): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  const object = createTenantObjects(env).forTenant(tenantId);
  if (afterMs !== null) {
    return json({ tenantId, scheduledAt: new Date(await object.scheduleDump(afterMs)).toISOString() });
  }
  const result = await object.dump();
  const due = await object.dumpDue();
  return json({ ...result, due: due === null ? null : new Date(due).toISOString() });
}

async function dumps(env: Env, tenantId: string): Promise<Response> {
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  if (env.DUMPS === undefined) return json({ tenantId, bucket: null, dumps: [] });
  return json({ tenantId, bucket: 'bound', dumps: await listDumps(env.DUMPS, tenantId) });
}

// Without a tenant, the registry's table: events raised before anybody was known.
async function audit(env: Env, tenantId: string, limit: number): Promise<Response> {
  if (tenantId === '') {
    return json({ scope: 'registry', events: await createRegistryObject(env).events(limit) });
  }
  if (!isTenantId(tenantId)) return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  return json({
    scope: tenantId,
    events: await createTenantObjects(env).forTenant(tenantId).auditEvents(limit),
  });
}

const METRIC_DAYS = 30;
// Who called is the id; the rest only repeats what the route and the id say.
const UNSHOWN = new Set(['person', 'addr', 'method', 'route', 'client']);

// Every person's requests and tool calls since `days` ago, under their id only:
// no label, so the dashboard shows nobody's name.
async function metrics(env: Env, days: number): Promise<Response> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const tenants = createTenantObjects(env);
  const enrolled = await createRegistryObject(env).list();
  const people = await Promise.all(
    enrolled.map(async (person) => ({
      id: person.tenantId,
      test: TEST_LABELS.has(person.label),
      events: (await tenants.forTenant(person.tenantId).metricEvents(since)).map((event) =>
        Object.fromEntries(Object.entries(event).filter(([key]) => !UNSHOWN.has(key))),
      ),
    })),
  );
  return json({ generatedAt: new Date().toISOString(), since, people });
}

export async function handleAdmin(request: Request, env: OAuthEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(ADMIN_PREFIX)) return null;
  if (!(await isOperator(request, env))) return refused();

  const route = url.pathname.slice(ADMIN_PREFIX.length);

  // Tenant routes have a path shape rather than a name, so they match first, by segments.
  const segments = route.split('/');
  if (segments[0] === 'tenants') {
    const under = segments.slice(1);
    const intake = await handleIntake(request, env, under, json, rawBody);
    if (intake !== null) return intake;
    const recovery = await handleRestore(request, env, under, json, rawBody);
    if (recovery !== null) return recovery;
  }

  if (route === 'enrol' && request.method === 'POST') {
    return enrol(env, stringField(await body(request), 'label'));
  }
  if (route === 'list' && request.method === 'GET') {
    return list(env);
  }
  if (route === 'delete' && request.method === 'POST') {
    return remove(env, stringField(await body(request), 'tenantId'));
  }
  if (route === 'voucher' && request.method === 'POST') {
    return giveVoucher(env, stringField(await body(request), 'tenantId'));
  }
  if (route === 'voucher-revoke' && request.method === 'POST') {
    return voucherRevoke(env, stringField(await body(request), 'tenantId'));
  }
  if (route === 'signout' && request.method === 'POST') {
    return signOut(env, stringField(await body(request), 'tenantId'));
  }
  if (route === 'reset-codes' && request.method === 'POST') {
    return resetCodes(env, stringField(await body(request), 'address'));
  }
  if (route === 'dump' && request.method === 'POST') {
    const sent = await body(request);
    const after = sent['afterMs'];
    return dumpNow(
      env,
      stringField(sent, 'tenantId'),
      typeof after === 'number' && Number.isSafeInteger(after) ? after : null,
    );
  }
  if (route === 'dumps' && request.method === 'GET') {
    return dumps(env, url.searchParams.get('tenant') ?? '');
  }
  if (route === 'registry-copy' && request.method === 'POST') {
    return registryCopy(env);
  }
  if (route === 'registry-copies' && request.method === 'GET') {
    if (env.DUMPS === undefined) return json({ bucket: null, copies: [] });
    return json({ bucket: 'bound', copies: await createRegistryObject(env).copies() });
  }
  if (route === 'registry-restore' && request.method === 'POST') {
    const sent = await body(request);
    return registryRestore(env, stringField(sent, 'key'), stringField(sent, 'tenantId'));
  }
  if (route === 'audit' && request.method === 'GET') {
    const tenant = url.searchParams.get('tenant') ?? '';
    const asked = Number(url.searchParams.get('limit') ?? '100');
    const limit = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, 1000) : 100;
    return audit(env, tenant, limit);
  }
  if (route === 'metrics' && request.method === 'GET') {
    const asked = Number(url.searchParams.get('days') ?? '7');
    return metrics(env, Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, METRIC_DAYS) : 7);
  }
  if (route === 'growth' && request.method === 'GET') {
    const now = Date.now();
    return json({ generatedAt: new Date(now).toISOString(), ...(await growth(env, now)) });
  }
  return json(
    {
      error: 'unknown admin route',
      routes: [
        'POST enrol',
        'GET list',
        'POST delete',
        'POST signout',
        'POST reset-codes',
        'POST voucher',
        'POST voucher-revoke',
        'GET audit',
        'GET metrics',
        'GET growth',
        'POST dump',
        'GET dumps',
        'POST registry-copy',
        'GET registry-copies',
        'POST registry-restore',
        'POST tenants',
        'PUT tenants/{id}/document',
        'GET tenants/{id}/bookmark',
        'POST tenants/{id}/restore',
        'POST tenants/{id}/history',
      ],
    },
    404,
  );
}
