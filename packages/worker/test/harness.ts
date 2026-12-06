// The store's API is synchronous and `update` takes a callback, so neither can
// cross RPC: `runInDurableObject` runs a function inside the real object, and
// whatever a case asserts has to be returned out of it.
import {
  abortAllDurableObjects,
  createExecutionContext,
  listDurableObjectIds,
  reset,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { ClientCapabilities, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { EMPTY_DOCUMENT, type ProfileDocument } from '@graphlog/core';
import type { AuditRecord } from '../src/audit.js';
import type { DoDocumentStore } from '../src/do-store.js';
import { REGISTRY_NAME, type Registry } from '../src/registry.js';
import {
  FakeVerifier,
  hmacHex,
  RecordingSender,
  TURNSTILE_FIELD,
  useSignInDeps,
} from '../src/signin.js';
import type { Tenant } from '../src/tenant.js';

import worker from '../src/index.js';

// --- who the suite calls from ---
// The OAuth routes rate-limit per `cf-connecting-ip` on small budgets, so each
// case gets an address of its own. The refusal cases hold one address on purpose.
let caller = newCaller();

function newCaller(): string {
  const octet = (): number => crypto.getRandomValues(new Uint8Array(1))[0] ?? 0;
  return `203.0.113.${String(octet())}.${String(octet())}${String(octet())}`;
}

/** Fresh per `freshRuntime()`. */
export function currentCaller(): string {
  return caller;
}

export function callAs(address?: string): string {
  caller = address ?? newCaller();
  return caller;
}

// --- running the Worker with vars of the case's own ---
// Mutating the bound env would leak into the next case, so with `useEnv` set
// requests go to the Worker's default export (the same module, same isolate)
// with the vars laid over the bound env. `freshRuntime()` clears them.
let envVars: Readonly<Record<string, unknown>> | null = null;

export function useEnv(vars: Readonly<Record<string, unknown>> | null): void {
  envVars = vars;
}

async function dispatch(request: Request): Promise<Response> {
  if (envVars === null) return exports.default.fetch(request);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...env, ...envVars } as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

/** Every helper goes through here, so one place decides what the rate limiter sees. */
export function workerFetch(request: Request): Promise<Response> {
  if (request.headers.get('cf-connecting-ip') !== null) {
    return dispatch(request);
  }
  const headers = new Headers(request.headers);
  headers.set('cf-connecting-ip', caller);
  return dispatch(new Request(request, { headers, redirect: request.redirect }));
}

export const NOW = '2026-08-03T09:00:00.000Z';
export const LATER = '2026-08-04T09:00:00.000Z';

export const uuid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

export const TENANT = uuid(1);
export const OTHER_TENANT = uuid(99);

/** In `server.ts` order. Retired names stay in `AUDIT_TOOLS` so old audit rows still read. */
export const TOOLS = [
  'show_career_home',
  'get_career_record',
  'save_career_record',
  'check_career_record',
  'show_career_record',
  'list_career_versions',
  'restore_career_version',
  'export_career_record',
  'import_career_record',
  'get_career_schema',
] as const;

/**
 * `abortAllDurableObjects()` after `reset()` makes the next call rerun the
 * constructor over empty storage. `listDurableObjectIds` still returns every id
 * ever created, so a case proving nothing was created compares before and after.
 */
export async function freshRuntime(): Promise<void> {
  callAs();
  useEnv(null);
  // Installed here, not per file, so a case that ignores sign-in still cannot reach Resend.
  sender.reset();
  verifier.reset();
  useSignInDeps({ sender, verifier });
  await reset();
  await abortAllDurableObjects();
  // `reset()` misses objects an earlier case evicted, so the one shared registry
  // is wiped by hand and evicted again.
  await runInDurableObject(registryStub(), async (_instance: Registry, state) => {
    await state.storage.deleteAll();
  });
  await abortAllDurableObjects();
}

export function stubFor(tenantId: string): DurableObjectStub<Tenant> {
  return env.TENANT.getByName(tenantId) as DurableObjectStub<Tenant>;
}

export function inStore<R>(
  tenantId: string,
  fn: (store: DoDocumentStore, state: DurableObjectState) => R,
): Promise<R> {
  return runInDurableObject(stubFor(tenantId), (instance: Tenant, state) => fn(instance.store, state));
}

export function inObject<R>(
  tenantId: string,
  fn: (sql: SqlStorage, state: DurableObjectState) => R,
): Promise<R> {
  return runInDurableObject(stubFor(tenantId), (_instance: Tenant, state) =>
    fn(state.storage.sql, state),
  );
}

/**
 * Not `expect(stub.method()).rejects`: a stub returns an RPC proxy, and `rejects`
 * pipelines a second call whose rejection goes unhandled.
 */
export function failureOf(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

export async function objectCount(): Promise<number> {
  return (await listDurableObjectIds(env.TENANT)).length;
}

/** By id, since the listing carries no names. */
export async function objectExists(tenantId: string): Promise<boolean> {
  const wanted = env.TENANT.idFromName(tenantId).toString();
  const ids = await listDurableObjectIds(env.TENANT);
  return ids.some((id) => id.toString() === wanted);
}

export function storeTables(tenantId: string): Promise<string[]> {
  return inObject(tenantId, (sql) =>
    sql
      .exec<{ name: string; [k: string]: SqlStorageValue }>(
        `select name from sqlite_master where type = 'table'
           and name not like 'sqlite\\_%' escape '\\'
           and name not like '\\_cf\\_%' escape '\\'
         order by name`,
      )
      .toArray()
      .map((row) => row.name),
  );
}

export function storeIndexes(tenantId: string): Promise<string[]> {
  return inObject(tenantId, (sql) =>
    sql
      .exec<{ name: string; [k: string]: SqlStorageValue }>(
        `select name from sqlite_master where type = 'index'
           and name not like 'sqlite\\_%' escape '\\'
           and name not like '\\_cf\\_%' escape '\\'
         order by name`,
      )
      .toArray()
      .map((row) => row.name),
  );
}

export function meta(tenantId: string): Promise<Record<string, string>> {
  return inObject(tenantId, (sql) =>
    Object.fromEntries(
      sql
        .exec<{ key: string; value: string; [k: string]: SqlStorageValue }>(
          'select key, value from meta',
        )
        .toArray()
        .map((row) => [row.key, row.value]),
    ),
  );
}

/**
 * A fixed value, not pipeline output, so store cases compare against a known
 * document. C815 holds both fixtures to `validateProfileDocument`.
 */
export function buildTestDocument(
  headline = 'Engineer at Acme Corp',
  role: { readonly title: string; readonly organization: string } = {
    title: 'Engineer',
    organization: 'Acme Corp',
  },
): ProfileDocument {
  return {
    ...EMPTY_DOCUMENT,
    header: { headline, summary: `Ten years of ${role.title.toLowerCase()} work.` },
    roles: [
      {
        title: role.title,
        organization: role.organization,
        start: '2020-01',
        end: '2021-01',
        description: `Worked on the ledger platform at ${role.organization}.`,
        skills: ['TypeScript'],
        results: ['cut cloud cost by 20% (EUR 50k to 40k a year, 2023)'],
        projects: [],
      },
    ],
    skills: ['TypeScript'],
  };
}

/**
 * All nine sections filled. A project sits in both homes, nested in a role and
 * top-level, so a case that flattens one into the other fails.
 */
export function buildFullDocument(headline = 'Staff Engineer, payments'): ProfileDocument {
  return {
    header: {
      headline,
      summary: 'Ten years in payments, latterly leading a platform team.',
      location: 'Warsaw, Poland',
      industry: 'fintech',
    },
    roles: [
      {
        title: 'Engineer',
        organization: 'Acme Corp',
        employmentType: 'full_time',
        location: 'Warsaw, Poland',
        start: '2020-01',
        end: '2021-01',
        description: 'Owned the ledger platform.',
        skills: ['TypeScript', 'Kubernetes'],
        results: ['cut checkout latency from 420ms to 180ms (2020)'],
        projects: [
          {
            name: 'Ledger rewrite',
            start: '2020-04',
            end: '2020-10',
            description: 'Moved the ledger to a new schema with no downtime.',
            url: 'https://example.test/ledger',
            skills: ['TypeScript'],
            results: ['no downtime and no lost entry over a six-month cutover'],
          },
        ],
      },
      {
        title: 'Staff Engineer',
        organization: 'Northwind Trading Ltd',
        employmentType: 'full_time',
        start: '2021-03',
        description: 'Leads the payments platform team of six.',
        skills: ['TypeScript'],
        results: ['revenue 1.5x in 18 months'],
        projects: [],
      },
    ],
    careerBreaks: [
      {
        type: 'other',
        start: '2021-01',
        end: '2021-03',
        description: 'Two months of parental leave.',
      },
    ],
    education: [
      {
        institution: 'University of Warsaw',
        degree: 'MSc',
        field: 'Computer Science',
        start: '2014-10',
        end: '2016-06',
        description: 'Thesis on distributed ledgers.',
        skills: ['Kubernetes'],
      },
    ],
    projects: [
      {
        name: 'pgstatsmon',
        organization: 'open source',
        start: '2019-05',
        description: 'A small exporter, written at weekends.',
        url: 'https://example.test/pgstatsmon',
        skills: ['Kubernetes'],
        results: ['adopted by 3 teams in its first year'],
      },
    ],
    skills: ['TypeScript', 'Kubernetes'],
    certifications: [
      {
        name: 'Certified Kubernetes Administrator',
        issuer: 'Cloud Native Computing Foundation',
        issued: '2022-10',
        identifier: 'CKA-2210-0042',
        skills: ['Kubernetes'],
      },
    ],
    languages: [
      { name: 'Polish', proficiency: 'native_or_bilingual' },
      { name: 'English', proficiency: 'full_professional', level: 'C1' },
    ],
    stories: [
      {
        title: 'Rewriting a ledger nobody could stop',
        situation: 'The ledger at Acme Corp could not be taken offline for a minute.',
        task: 'Move it to a new schema anyway.',
        action: 'Shipped a dual write and cut over one account at a time.',
        result: 'No downtime and no lost entry.',
      },
    ],
    goals: [
      {
        statement: 'Lead a platform team.',
        targetTitles: ['Engineering Manager', 'Head of Platform'],
        targetIndustries: ['fintech'],
        workModes: ['remote', 'hybrid'],
        locations: ['Warsaw, Poland'],
        horizon: '2027',
        status: 'active',
      },
    ],
  };
}

export function withHeadline(document: ProfileDocument, headline: string): ProfileDocument {
  return { ...document, header: { ...document.header, headline } };
}

export function headlineOf(document: ProfileDocument | null): string | undefined {
  return document?.header.headline;
}

// --- driving the OAuth flow, and `/mcp` behind it ---

export const ORIGIN = 'https://graphlog-next.test';
export const MCP_URL = `${ORIGIN}/mcp`;

/** Bound in `vitest.config.ts`; not the deployed one. */
export const ADMIN_SECRET = 'test-admin-secret';

/** claude.ai's own callback. */
export const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
export const CURSOR_CALLBACK = 'https://www.cursor.com/agents/mcp/oauth/callback';

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export function call(path: string, init: RequestInit = {}): Promise<Response> {
  return workerFetch(new Request(`${ORIGIN}${path}`, init));
}

export function admin(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined);
  headers.set('x-graphlog-admin', ADMIN_SECRET);
  return call(path, { ...init, headers });
}

export interface Enrolled {
  readonly tenantId: string;
  readonly label: string;
  readonly enrolledAt: string;
  readonly code: string;
}

export async function enrol(label = 'Alex Rivera'): Promise<Enrolled> {
  const response = await admin('/admin/enrol', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Enrolled;
}

export interface RegisteredClient {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly body: Record<string, unknown>;
}

/**
 * Each registration comes from its own address, as real clients do. Cases about
 * the `/register` budget call it directly from one address.
 */
export async function registerClient(
  metadata: Record<string, unknown> = {},
): Promise<RegisteredClient> {
  callAs();
  const response = await call('/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [REDIRECT_URI],
      client_name: 'graphlog-worker-test',
      token_endpoint_auth_method: 'client_secret_post',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...metadata,
    }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as Record<string, unknown>;
  const clientSecret = body['client_secret'];
  return {
    clientId: String(body['client_id']),
    ...(typeof clientSecret === 'string' ? { clientSecret } : {}),
    body,
  };
}

export async function authorizePage(params: {
  clientId: string;
  challenge: string;
  state?: string;
  redirectUri?: string;
  scope?: string;
}): Promise<{ status: number; html: string; pending: string | null }> {
  const url = new URL('/authorize', ORIGIN);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri ?? REDIRECT_URI);
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state ?? 'state-1');
  url.searchParams.set('scope', params.scope ?? 'graphlog');
  const response = await workerFetch(new Request(url.toString(), { redirect: 'manual' }));
  const html = await response.text();
  const match = /name="pending" value="([^"]*)"/.exec(html);
  return { status: response.status, html, pending: match?.[1] ?? null };
}

export function postForm(path: string, fields: Record<string, string>): Promise<Response> {
  return call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
}

export function pendingIn(html: string): string | null {
  return /name="pending" value="([^"]*)"/.exec(html)?.[1] ?? null;
}

export async function accessCodePage(pending: string): Promise<{ status: number; html: string }> {
  const response = await postForm('/consent/access', { pending });
  return { status: response.status, html: await response.text() };
}

export function postAccessCode(pending: string, secret: string): Promise<Response> {
  return postForm('/consent', { pending, secret });
}

export function postFinish(finish: string): Promise<Response> {
  return postForm('/consent/finish', { pending: finish });
}

/**
 * The access code through the link-an-address page to the final 302.
 * `postAccessCode` is the single post, for cases about that page.
 */
export async function postConsent(pending: string, secret: string): Promise<Response> {
  const response = await postAccessCode(pending, secret);
  if (response.status !== 200) return response;
  const body = await response.text();
  if (!body.includes('action="/consent/finish"')) {
    return new Response(body, { status: response.status, headers: response.headers });
  }
  return throughSetPage(await postFinish(pendingIn(body) ?? ''));
}

// --- signing in with an email code ---
// `useSignInDeps` puts these fakes in front of Resend and Turnstile for every
// case; the real clients are tested in `signin.test.ts` against a stubbed `fetch`.

export const sender = new RecordingSender();
/** Set `.answer = false` for the refusal case. */
export const verifier = new FakeVerifier();

/** The fake accepts any non-empty string; the shape is real. */
export const TURNSTILE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

export function postSignInEmail(
  pending: string,
  email: string,
  token: string = TURNSTILE_TOKEN,
): Promise<Response> {
  return postForm('/consent/email', { pending, email, [TURNSTILE_FIELD]: token });
}

/** `page` is the code page, whose form may carry the proved address. */
export function postSignInCode(pending: string, code: string, page = ''): Promise<Response> {
  const email = /name="email" value="([^"]*)"/.exec(page)?.[1];
  return postForm('/consent/code', { pending, code, ...(email === undefined ? {} : { email }) });
}

/** A response after the email code, followed to the grant's 302 through "You're set". */
export async function throughSetPage(response: Response): Promise<Response> {
  if (response.status !== 200) return response;
  const body = await response.text();
  if (body.includes('action="/consent/finish"')) return postFinish(pendingIn(body) ?? '');
  return new Response(body, { status: response.status, headers: response.headers });
}

export async function signInByEmail(
  address: string,
  options: { client?: RegisteredClient; redirectUri?: string } = {},
): Promise<Connection & { address: string }> {
  const client = options.client ?? (await registerClient());
  const redirectUri = options.redirectUri ?? REDIRECT_URI;
  const { verifier: pkceVerifier, challenge } = await pkce();
  const page = await authorizePage({ clientId: client.clientId, challenge, redirectUri });
  expect(page.status, page.html.slice(0, 200)).toBe(200);

  const sent = await postSignInEmail(page.pending ?? '', address);
  expect(sent.status, (await sent.clone().text()).slice(0, 300)).toBe(200);
  const codePage = await sent.text();
  const code = sender.codeFor(address.trim().toLowerCase());
  expect(code, `no code was sent to ${address}`).not.toBeNull();

  const consented = await throughSetPage(await postSignInCode(pendingIn(codePage) ?? '', code ?? '', codePage));
  expect(consented.status, (await consented.clone().text()).slice(0, 300)).toBe(302);
  const location = new URL(consented.headers.get('location') ?? '');
  expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
  expect(location.searchParams.get('state')).toBe('state-1');
  const authCode = location.searchParams.get('code') ?? '';
  expect(authCode).not.toBe('');

  const { status, body } = await tokenRequest({
    grant_type: 'authorization_code',
    code: authCode,
    redirect_uri: redirectUri,
    client_id: client.clientId,
    ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }),
    code_verifier: pkceVerifier,
  });
  expect(status, JSON.stringify(body)).toBe(200);

  return {
    address,
    person: { tenantId: '', label: 'email', enrolledAt: '', code: '' },
    client,
    accessToken: String(body['access_token']),
    refreshToken: String(body['refresh_token']),
    expiresIn: Number(body['expires_in']),
    verifier: pkceVerifier,
  };
}

// --- leaving by yourself ---

export async function deletePage(): Promise<{
  status: number;
  html: string;
  pending: string | null;
}> {
  const response = await call('/account/delete');
  const html = await response.text();
  return { status: response.status, html, pending: pendingIn(html) };
}

export function postDeleteEmail(
  pending: string,
  email: string,
  token: string = TURNSTILE_TOKEN,
): Promise<Response> {
  return postForm('/account/delete/email', { pending, email, [TURNSTILE_FIELD]: token });
}

export function postDeleteCode(pending: string, code: string): Promise<Response> {
  return postForm('/account/delete/code', { pending, code });
}

export function postDeleteConfirm(pending: string): Promise<Response> {
  return postForm('/account/delete/confirm', { pending });
}

/** Every page walked, so cases can compare a known and an unknown address byte for byte. */
export async function leaveByEmail(address: string): Promise<{
  first: string;
  code: string | null;
  codePage: string;
  confirmPage: string;
  lastPage: string;
  statuses: number[];
}> {
  const first = await deletePage();
  const sent = await postDeleteEmail(first.pending ?? '', address);
  const codePage = await sent.text();
  const code = sender.codeFor(address.trim().toLowerCase());
  const confirmed = await postDeleteCode(pendingIn(codePage) ?? '', code ?? '000000');
  const confirmPage = await confirmed.text();
  const done = await postDeleteConfirm(pendingIn(confirmPage) ?? '');
  const lastPage = await done.text();
  return {
    first: first.html,
    code,
    codePage,
    confirmPage,
    lastPage,
    statuses: [first.status, sent.status, confirmed.status, done.status],
  };
}

/** Reads the bound key rather than repeating it, so the suite and the Worker cannot disagree. */
export function hashOf(address: string): Promise<string> {
  return hmacHex(env.EMAIL_HASH_KEY ?? '', address.trim().toLowerCase());
}

export async function tenantForAddress(address: string): Promise<string | null> {
  return (await registryStub().findByEmail(address.trim().toLowerCase()))?.tenantId ?? null;
}

/** An account as it was before addresses were kept: found only by the address's keyed hash. */
export async function hashOnlyAccount(address: string, label = 'email'): Promise<string> {
  const tenantId = crypto.randomUUID();
  const hash = await hashOf(address);
  await inRegistry((sql) =>
    sql.exec(
      'insert into tenant (id, label, code_digest, enrolled_at, email_hash) values (?, ?, ?, ?, ?)',
      tenantId,
      label,
      crypto.randomUUID(),
      new Date().toISOString(),
      hash,
    ),
  );
  return tenantId;
}

export function addressColumns(tenantId: string): Promise<{ email: string | null; email_hash: string | null } | null> {
  return inRegistry(
    (sql) =>
      sql
        .exec<{ email: string | null; email_hash: string | null }>(
          'select email, email_hash from tenant where id = ?',
          tenantId,
        )
        .toArray()[0] ?? null,
  );
}

/** Rows of the registry that hold `address`, any table. */
export async function rowsHolding(address: string): Promise<number> {
  return (await registryText()).split('\n').filter((row) => row.includes(address)).length;
}

/** Unique, so no case spends another's code budget. */
export function anAddress(name = 'person'): string {
  const tag = crypto.randomUUID().slice(0, 8);
  return `${name}.${tag}@example.test`;
}

export function registryText(): Promise<string> {
  return inRegistry((sql) => {
    const values: string[] = [];
    for (const statement of [
      `select id || ' ' || label || ' ' || code_digest || ' ' || enrolled_at || ' ' ||
              coalesce(email_hash, '') || ' ' || coalesce(email, '') as v from tenant`,
      `select key || ' ' || request || ' ' || coalesce(email, '') || ' ' || coalesce(email_hash, '') || ' ' ||
              coalesce(code_digest, '') || ' ' || coalesce(tenant_id, '') as v from pending`,
      `select t || ' ' || ev || ' ' || event as v from audit`,
    ]) {
      for (const row of sql.exec<{ v: string; [k: string]: SqlStorageValue }>(statement).toArray()) {
        values.push(row.v);
      }
    }
    return values.join('\n');
  });
}

export async function tokenRequest(
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call('/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body };
}

export interface Connection {
  readonly person: Enrolled;
  readonly client: RegisteredClient;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly verifier: string;
}

export async function connectAsPerson(person?: Enrolled): Promise<Connection> {
  const who = person ?? (await enrol());
  const client = await registerClient();
  const { verifier, challenge } = await pkce();
  const page = await authorizePage({ clientId: client.clientId, challenge });
  expect(page.status, page.html.slice(0, 200)).toBe(200);
  expect(page.pending).not.toBeNull();

  const consented = await postConsent(page.pending ?? '', who.code);
  expect(consented.status, await consented.clone().text()).toBe(302);
  const location = new URL(consented.headers.get('location') ?? '');
  const code = location.searchParams.get('code') ?? '';
  expect(code).not.toBe('');

  const { status, body } = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: client.clientId,
    ...(client.clientSecret === undefined ? {} : { client_secret: client.clientSecret }),
    code_verifier: verifier,
  });
  expect(status, JSON.stringify(body)).toBe(200);

  return {
    person: who,
    client,
    accessToken: String(body['access_token']),
    refreshToken: String(body['refresh_token']),
    expiresIn: Number(body['expires_in']),
    verifier,
  };
}

/**
 * Not `StreamableHTTPClientTransport`: it uses the global `fetch`, and the Worker
 * under test is `exports.default`, not the network.
 */
export class WorkerMcpTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  readonly statuses: number[] = [];

  constructor(
    private readonly accessToken: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  async start(): Promise<void> {
    // Nothing to open: every message is its own request.
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const response = await workerFetch(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${this.accessToken}`,
          ...this.headers,
        },
        body: JSON.stringify(message),
      }),
    );
    this.statuses.push(response.status);
    if (response.status === 202) return;
    if (!response.ok) {
      throw new Error(`${String(response.status)}: ${await response.text()}`);
    }
    const body: unknown = await response.json();
    for (const one of Array.isArray(body) ? body : [body]) {
      this.onmessage?.(one as JSONRPCMessage);
    }
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

const openClients: Client[] = [];

export async function connectOverHttp(
  accessToken: string,
  headers: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: 'graphlog-worker-test', version: '0.0.0' });
  await client.connect(new WorkerMcpTransport(accessToken, headers));
  openClients.push(client);
  return client;
}

/** A client declaring its own capabilities at `initialize`, e.g. the MCP Apps extension. */
export async function connectOverHttpAs(
  accessToken: string,
  capabilities: ClientCapabilities,
  headers: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: 'graphlog-worker-test', version: '0.0.0' }, { capabilities });
  await client.connect(new WorkerMcpTransport(accessToken, headers));
  openClients.push(client);
  return client;
}

export async function connectedPerson(
  label?: string,
): Promise<{ client: Client; tenantId: string; connection: Connection }> {
  const connection = await connectAsPerson(label === undefined ? undefined : await enrol(label));
  return {
    client: await connectOverHttp(connection.accessToken),
    tenantId: connection.person.tenantId,
    connection,
  };
}

export async function closeClients(): Promise<void> {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
}

// --- reading tool results ---

export interface ContentPart {
  readonly type: string;
  readonly text?: string;
  readonly resource?: { readonly uri?: string; readonly mimeType?: string; readonly text?: string };
}

export function rawContentOf(result: unknown): readonly ContentPart[] {
  return (result as { content?: readonly ContentPart[] }).content ?? [];
}

export const contentOf = rawContentOf;

export function textOf(result: unknown): string {
  return contentOf(result)
    .map((part) => part.text ?? '')
    .join('\n');
}

/** Puts a whole career in through `/mcp` rather than the store; the pair of `careerOf`. */
export async function restoreVia(
  client: Client,
  tenantId: string,
  document: ProfileDocument,
  exportedAt = NOW,
): Promise<unknown> {
  const result = await client.callTool({
    name: 'import_career_record',
    arguments: { export: { tenantId, exportedAt, schemaVersion: 6, document } },
  });
  expect(isErrorOf(result), textOf(result)).toBe(false);
  return result;
}

export function exportOf(
  result: unknown,
): { tenantId: string; record: ProfileDocument } | null {
  const text = contentOf(result).find((part) => part.type === 'resource')?.resource?.text;
  return text === undefined
    ? null
    : (JSON.parse(text) as { tenantId: string; record: ProfileDocument });
}

export async function careerOf(client: Client): Promise<string> {
  return JSON.stringify(await client.callTool({ name: 'export_career_record', arguments: {} }));
}

/** Narrowed, not cast: a part that arrived as a blob reads as '' and fails the comparison. */
export function resourceTextOf(part: unknown): string {
  if (part === null || typeof part !== 'object' || !('text' in part)) return '';
  const text = (part as { text: unknown }).text;
  return typeof text === 'string' ? text : '';
}

export function isErrorOf(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

// --- reading the audit table ---

export function auditEvents(tenantId: string = TENANT): Promise<AuditRecord[]> {
  return runInDurableObject(stubFor(tenantId), (instance: Tenant) => instance.audit.events());
}

export function auditText(tenantId: string = TENANT): Promise<string> {
  return inObject(tenantId, (sql) =>
    sql
      .exec<{ t: string; ev: string; event: string; [k: string]: SqlStorageValue }>(
        'select t, ev, event from audit order by seq',
      )
      .toArray()
      .map((row) => `${row.t} ${row.ev} ${row.event}`)
      .join('\n'),
  );
}

export function storedText(tenantId: string = TENANT): Promise<string> {
  return inObject(tenantId, (sql) => {
    const values: string[] = [];
    for (const statement of [
      'select key || " " || value as v from meta',
      'select version || " " || json(body) || " " || note || " " || saved_at as v from document_version',
    ]) {
      for (const row of sql.exec<{ v: string; [k: string]: SqlStorageValue }>(statement).toArray()) {
        values.push(row.v);
      }
    }
    return values.join('\n');
  });
}

export const SECOND_TENANT = uuid(2);

export function expectOk(result: unknown): unknown {
  expect(isErrorOf(result), textOf(result)).toBe(false);
  return result;
}

// --- reading the registry ---

/** Local `workerd` has no jurisdictions, so this is the object `createRegistryObject` reaches. */
export function registryStub(): DurableObjectStub<Registry> {
  return env.REGISTRY.getByName(REGISTRY_NAME) as DurableObjectStub<Registry>;
}

export function inRegistry<R>(
  fn: (sql: SqlStorage, state: DurableObjectState) => R,
): Promise<R> {
  return runInDurableObject(registryStub(), (_instance: Registry, state) =>
    fn(state.storage.sql, state),
  );
}

/** Events raised before a person is known. */
export function registryEvents(limit?: number): Promise<AuditRecord[]> {
  return registryStub().events(limit);
}

export function enrolments(): Promise<
  { tenantId: string; label: string; enrolledAt: string }[]
> {
  return registryStub().list();
}

// --- reading the R2 bucket ---
// Local R2 cannot show the EU jurisdiction; only the deploy proves it.

export async function bucketKeys(): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.DUMPS.list(cursor === undefined ? {} : { cursor });
    for (const object of page.objects) out.push(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return out.sort();
}

export async function readDump(key: string): Promise<Record<string, unknown>> {
  const object = await env.DUMPS.get(key);
  expect(object, `no object at ${key}`).not.toBeNull();
  return (await object?.json()) as Record<string, unknown>;
}

export async function dumpVia(
  tenantId: string,
  afterMs?: number,
): Promise<Record<string, unknown>> {
  const response = await admin('/admin/dump', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, ...(afterMs === undefined ? {} : { afterMs }) }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** A whole record as a save's changes: each top-level part, whole. */
export function asChanges(record: object): { path: string; value: unknown }[] {
  return Object.entries(record).map(([path, value]) => ({ path, value }));
}
