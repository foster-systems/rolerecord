// After the email code or the access code every account is set, with full
// access from then on. No payment on the way in, and nothing that runs out.
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import {
  anAddress,
  asChanges,
  buildTestDocument,
  connectAsPerson,
  enrol,
  authorizePage,
  callAs,
  closeClients,
  connectOverHttp,
  freshRuntime,
  isErrorOf,
  pendingIn,
  pkce,
  postFinish,
  postSignInCode,
  postSignInEmail,
  REDIRECT_URI,
  registerClient,
  type RegisteredClient,
  rowsHolding,
  sender,
  textOf,
  tokenRequest,
} from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

interface Attempt {
  /** The response to the six digits. */
  readonly answer: Response;
  readonly page: string;
  readonly client: RegisteredClient;
  readonly verifier: string;
}

/** A connect from the authorize page through the email code, stopping at what the code answers. */
async function connect(address: string): Promise<Attempt> {
  callAs();
  const client = await registerClient();
  const { verifier, challenge } = await pkce();
  const authorize = await authorizePage({ clientId: client.clientId, challenge });
  const sent = await postSignInEmail(authorize.pending ?? '', address);
  expect(sent.status, (await sent.clone().text()).slice(0, 300)).toBe(200);
  const codePage = await sent.text();
  const answer = await postSignInCode(
    pendingIn(codePage) ?? '',
    sender.codeFor(address.trim().toLowerCase()) ?? '',
    codePage,
  );
  return { answer, page: await answer.clone().text(), client, verifier };
}

/** The grant's redirect exchanged for a token, then the tools over it. */
async function toolsAfter(granted: Response, attempt: Attempt) {
  expect(granted.status, (await granted.clone().text()).slice(0, 300)).toBe(302);
  const location = new URL(granted.headers.get('location') ?? '');
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
  const { status, body } = await tokenRequest({
    grant_type: 'authorization_code',
    code: location.searchParams.get('code') ?? '',
    redirect_uri: REDIRECT_URI,
    client_id: attempt.client.clientId,
    ...(attempt.client.clientSecret === undefined ? {} : { client_secret: attempt.client.clientSecret }),
    code_verifier: attempt.verifier,
  });
  expect(status, JSON.stringify(body)).toBe(200);
  return connectOverHttp(String(body['access_token']));
}

const isSetPage = (html: string): boolean => /You.re set/.test(html) && html.includes('action="/consent/finish"');

const DAY = 86_400_000;

type Tools = Awaited<ReturnType<typeof toolsAfter>>;

async function save(client: Tools, baseVersion = 0) {
  return client.callTool({
    name: 'save_career_record',
    arguments: { baseVersion, note: 'a record', changes: asChanges(buildTestDocument()) },
  });
}

/** The daily cron, as the platform runs it, `days` from now. */
async function dailyRunIn(days: number): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime: Date.now() + days * DAY, cron: '0 4 * * *' }), env);
  await waitOnExecutionContext(ctx);
}

/** Saves now, then again after eight days of daily runs, each a new version. */
async function keepsSaving(client: Tools): Promise<void> {
  const first = await save(client);
  expect(isErrorOf(first), textOf(first)).toBe(false);
  for (let day = 1; day <= 8; day += 1) await dailyRunIn(day);
  const later = await save(client, 1);
  expect(isErrorOf(later), textOf(later)).toBe(false);
  expect(JSON.parse(textOf(later))).toMatchObject({ version: 2 });
}

describe('every account is set, with nothing to pay and nothing that runs out [story:A2, A3]', () => {
  it('C1411 - a new person gets You\'re set and the grant, with no price, free week or subscribing on the page', async () => {
    const attempt = await connect(anAddress('new'));
    expect(attempt.answer.status).toBe(200);
    expect(isSetPage(attempt.page)).toBe(true);
    const read = attempt.page.replace(/<(style|script)>[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ');
    expect(read).toContain("You're set");
    expect(read).not.toMatch(/\$\d|price|free week|subscri|pricing|card/i);
    const granted = await postFinish(pendingIn(attempt.page) ?? '');
    expect(granted.status).toBe(302);
  });

  it('C1600 - a new email account saves at once and keeps saving after seven days and more', async () => {
    const attempt = await connect(anAddress('keeps'));
    await keepsSaving(await toolsAfter(await postFinish(pendingIn(attempt.page) ?? ''), attempt));
  });

  it('C1601 - an access-code account with no address saves at once and keeps saving after seven days and more', async () => {
    const connection = await connectAsPerson(await enrol('no address'));
    await keepsSaving(await connectOverHttp(connection.accessToken));
  });

  it('C1602 - a returning email account gets You\'re set again, as on its first sign-in', async () => {
    const address = anAddress('returning');
    const first = await connect(address);
    expect((await postFinish(pendingIn(first.page) ?? '')).status).toBe(302);
    await dailyRunIn(8);
    const again = await connect(address);
    expect(isSetPage(again.page)).toBe(true);
  });

  it('C1416 - You\'re set carries no address, and the registry holds the proved address only on the account', async () => {
    const address = anAddress('private');
    const attempt = await connect(address);
    expect(attempt.page).not.toContain(address);
    expect(await rowsHolding(address)).toBe(1);
  });
});
