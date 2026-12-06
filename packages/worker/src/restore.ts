// Point-in-time recovery for one person's Durable Object SQLite.
//
//   GET  /admin/tenants/{id}/bookmark[?at=<iso>]   a bookmark, now or then
//   POST /admin/tenants/{id}/restore  {bookmark}    that person's storage, back
//   POST /admin/tenants/{id}/history  {at}          a copy as it was then; storage swaps there and back
//
// Cloudflare keeps thirty days of history and exposes it only on the object's
// storage handle: no Wrangler command, no dashboard. Restore returns an undo
// bookmark, so a restore to the wrong moment is itself undoable.
// `onNextSessionRestoreBookmark()` only takes effect on the object's next session,
// so the object aborts; the rejected call is the success signal. The abort can break
// the stub it went through, so every step after one opens a fresh stub.
// Local `workerd` has no point-in-time recovery; its refusal is reported, never swallowed.
import { dumpKey } from './dumps.js';
import type { HistoryCopy, Tenant } from './tenant.js';
import { createTenantObjects, isTenantId } from './tenants.js';

export interface RestoreJson {
  (value: unknown, status?: number): Response;
}

function noRecovery(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The calls a restore makes on a person's object; a fake in tests. */
export type RecoveryObject = Pick<Tenant, 'bookmarkAt' | 'prepareRestore' | 'restart' | 'status' | 'historyCopy' | 'dump'>;

function opener(env: Env, tenantId: string): () => RecoveryObject {
  return () => createTenantObjects(env).forTenant(tenantId) as unknown as RecoveryObject;
}

// Expected to reject: the abort takes this call with it. Resolving means no restore.
async function restarted(object: RecoveryObject): Promise<boolean> {
  try {
    await object.restart();
    return false;
  } catch {
    return true;
  }
}

// `at` resolves to the nearest checkpoint at or before it, which can be minutes earlier.
export async function bookmarkFor(
  env: Env,
  tenantId: string,
  at: string | null,
  json: RestoreJson,
): Promise<Response> {
  if (!isTenantId(tenantId)) {
    return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  }
  if (at !== null && Number.isNaN(Date.parse(at))) {
    return json({ error: `at must be a time this runtime can parse, not ${JSON.stringify(at)}` }, 400);
  }
  const object = createTenantObjects(env).forTenant(tenantId);
  try {
    const bookmark = at === null ? await object.bookmarkNow() : await object.bookmarkAt(at);
    // Without point-in-time recovery `getCurrentBookmark()` does not throw; it
    // returns an all-zero string, which must not look spendable.
    const placeholder = /^[0-]+$/.test(bookmark);
    return json({
      tenantId,
      at,
      bookmark,
      placeholder,
      note: placeholder
        ? 'this runtime has no point-in-time recovery and returned a placeholder: there is no history here to restore from.'
        : at === null
          ? 'the state as of now. Keep it before doing anything destructive.'
          : 'the nearest checkpoint at or before that time, which can be minutes earlier.',
    });
  } catch (error) {
    return json({ tenantId, bookmark: null, error: noRecovery(error) }, 409);
  }
}

// Recovery is over the whole SQLite, so the person's audit table goes back too.
export async function restoreBookmark(
  env: Env,
  tenantId: string,
  bookmark: string,
  json: RestoreJson,
): Promise<Response> {
  if (!isTenantId(tenantId)) {
    return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  }
  if (bookmark === '') {
    return json({ error: 'restore needs a bookmark; get one from GET .../bookmark' }, 400);
  }
  const open = opener(env, tenantId);

  let undo: string;
  try {
    undo = await open().prepareRestore(bookmark);
  } catch (error) {
    return json({ tenantId, restored: false, error: noRecovery(error) }, 409);
  }

  if (!(await restarted(open()))) {
    return json(
      { tenantId, restored: false, error: 'the object did not restart; the restore did not take effect' },
      500,
    );
  }

  // The first session after the mark, so this reads the restored storage.
  const status = await open().status();
  return json({
    tenantId,
    restored: true,
    bookmark,
    undoBookmark: undo,
    status,
    note: 'undoBookmark is the state as it was immediately before this restore.',
  });
}

export interface HistoryAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

// History is readable only in place: restore to `at`, read, restore to the moment before.
// Anything the object records in between, a save or a sign-in, is lost.
export async function readHistory(
  open: () => RecoveryObject,
  tenantId: string,
  at: string,
  forgetTodaysCopy: () => Promise<void>,
): Promise<HistoryAnswer> {
  let undo: string;
  let before: number;
  try {
    before = (await open().status()).version;
    undo = await open().prepareRestore(await open().bookmarkAt(at));
  } catch (error) {
    return { status: 409, body: { tenantId, error: noRecovery(error) } };
  }
  const stuck = (error: string): HistoryAnswer => ({ status: 500, body: { tenantId, error, undoBookmark: undo } });

  if (!(await restarted(open()))) {
    // Still set to restore `at` on its next start; this points it back at the moment before.
    await open().prepareRestore(undo).catch(() => {});
    return stuck(`the object did not restart; nothing was read. If its record shows ${at}, restore undoBookmark`);
  }

  let read: HistoryCopy | null = null;
  let failure = '';
  try {
    read = await open().historyCopy(at);
  } catch (error) {
    failure = noRecovery(error);
  }

  let back = false;
  try {
    await open().prepareRestore(undo);
    // `restarted` takes any rejection for the abort, so the version says whether it came back.
    back = (await restarted(open())) && (await open().status()).version === before;
  } catch {}
  if (!back) return stuck(`the object may still hold ${at}; restore undoBookmark now`);

  // An alarm due at `at` may have written today's copy from that moment.
  let warning = {};
  try {
    if ((await open().dump()).outcome === 'empty') await forgetTodaysCopy();
  } catch {
    warning = { warning: "today's daily copy may hold that moment; run dump for this account" };
  }

  if (read === null) return { status: 500, body: { tenantId, error: failure, ...warning } };
  return { status: 200, body: { tenantId, at, ...read, ...warning } };
}

export async function historyCopy(env: Env, tenantId: string, at: string, json: RestoreJson): Promise<Response> {
  if (!isTenantId(tenantId)) {
    return json({ error: `rejected tenant id ${JSON.stringify(tenantId)}` }, 400);
  }
  if (Number.isNaN(Date.parse(at))) {
    return json({ error: `at must be a time this runtime can parse, not ${JSON.stringify(at)}` }, 400);
  }
  const answer = await readHistory(opener(env, tenantId), tenantId, new Date(at).toISOString(), async () => {
    await env.DUMPS?.delete(dumpKey(tenantId, new Date()));
  });
  return json(answer.body, answer.status);
}

// `segments` is the path after `/admin/tenants`.
export async function handleRestore(
  request: Request,
  env: Env,
  segments: readonly string[],
  json: RestoreJson,
  body: (request: Request) => Promise<unknown>,
): Promise<Response | null> {
  const [tenantId, leaf] = segments;
  if (segments.length !== 2 || tenantId === undefined) return null;
  if (leaf === 'bookmark' && request.method === 'GET') {
    return bookmarkFor(env, tenantId, new URL(request.url).searchParams.get('at'), json);
  }
  if (leaf === 'history' && request.method === 'POST') {
    const sent = await body(request);
    const at = typeof sent === 'object' && sent !== null ? (sent as Record<string, unknown>)['at'] : '';
    return historyCopy(env, tenantId, typeof at === 'string' ? at : '', json);
  }
  if (leaf === 'restore' && request.method === 'POST') {
    const sent = await body(request);
    const asked =
      typeof sent === 'object' && sent !== null ? (sent as Record<string, unknown>)['bookmark'] : '';
    return restoreBookmark(env, tenantId, typeof asked === 'string' ? asked : '', json);
  }
  return null;
}
