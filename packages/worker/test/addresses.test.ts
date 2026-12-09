// The address finds the account; a row made before addresses were kept is found
// by its keyed hash once more, and moved onto the address. The registry's daily copy.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { dumpDay, KEPT_COPY_DAYS, REGISTRY_PREFIX, registryCopyKey } from '../src/dumps.js';
import type { Registry, RegistryCopy } from '../src/registry.js';
import {
  addressColumns,
  admin,
  anAddress,
  authorizePage,
  bucketKeys,
  closeClients,
  enrol,
  freshRuntime,
  hashOf,
  hashOnlyAccount,
  inRegistry,
  leaveByEmail,
  pendingIn,
  pkce,
  postAccessCode,
  postSignInCode,
  postSignInEmail,
  registerClient,
  registryStub,
  rowsHolding,
  sender,
  signInByEmail,
  tenantForAddress,
  useEnv,
} from './harness.js';

beforeEach(freshRuntime);
afterEach(closeClients);

async function readCopy(key: string): Promise<RegistryCopy> {
  const object = await env.DUMPS.get(key);
  expect(object, key).not.toBeNull();
  return (await object?.json()) as RegistryCopy;
}

function postJson(payload: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
}

describe('an account still on its hash', () => {
  it('C1384 - signing in finds it by the hash and moves it onto the address; it is found without the key after', async () => {
    const address = anAddress('before');
    const tenantId = await hashOnlyAccount(address);
    expect((await registryStub().status()).hashOnly).toBe(1);

    await signInByEmail(` ${address.toUpperCase()}`);

    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });
    expect((await registryStub().status())).toMatchObject({ enrolled: 1, withEmail: 1, hashOnly: 0 });

    useEnv({ EMAIL_HASH_KEY: '' });
    await signInByEmail(address);
    expect((await registryStub().status()).enrolled).toBe(1);
    expect(await tenantForAddress(address)).toBe(tenantId);
  });

  it('C1385 - without EMAIL_HASH_KEY sign-in is still offered, an account with its address is found, and no hash is stored', async () => {
    useEnv({ EMAIL_HASH_KEY: '' });
    const address = anAddress('keyless');
    await signInByEmail(address);
    const tenantId = (await tenantForAddress(address)) ?? '';
    expect(tenantId).not.toBe('');
    await signInByEmail(address);
    expect((await registryStub().status()).enrolled).toBe(1);
    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });
  });

  it('C1386 - the deletion page finds it by the hash and deletes it', async () => {
    const address = anAddress('leaving');
    const tenantId = await hashOnlyAccount(address);
    const left = await leaveByEmail(address);
    expect(left.lastPage).toContain('No account, career record or daily copy is left');
    expect(await registryStub().get(tenantId)).toBeNull();
  });

  it('C1387 - the delete pages move it onto the address when the code is right', async () => {
    const address = anAddress('deleting');
    const tenantId = await hashOnlyAccount(address);
    const key = 'k'.repeat(64);
    const now = Date.now();
    const registry = registryStub();
    await registry.beginLeg('delete', key, now + 60_000, now);
    await registry.beginEmailCode(key, address, await hashOf(address), 'c'.repeat(64), now + 60_000, now, 'b'.repeat(64));
    expect(await registry.checkLegCode('delete', key, 'c'.repeat(64), now)).toEqual({ kind: 'ready', tenantId });
    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });
  });

  it('C1388 - an address a row still holds as a hash cannot be linked to another account, and that row stays as it was', async () => {
    const address = anAddress('held');
    const holder = await hashOnlyAccount(address);
    const person = await enrol('Alice');
    const { challenge } = await pkce();
    const page = await authorizePage({ clientId: (await registerClient()).clientId, challenge });
    const linkHtml = await (await postAccessCode(page.pending ?? '', person.code)).text();
    const sent = await postSignInEmail(pendingIn(linkHtml) ?? '', address);
    const refused = await postSignInCode(pendingIn(await sent.text()) ?? '', sender.codeFor(address) ?? '');
    expect(refused.status).toBe(409);
    expect(await addressColumns(holder)).toEqual({ email: null, email_hash: await hashOf(address) });
    expect(await addressColumns(person.tenantId)).toEqual({ email: null, email_hash: null });
  });

  it('C1395 - on wake, a row holding both its address and its hash (from before every address was kept) drops the hash', async () => {
    const address = anAddress('both');
    const tenantId = await hashOnlyAccount(address);
    await inRegistry((sql) => sql.exec('update tenant set email = ? where id = ?', address, tenantId));
    await runInDurableObject(registryStub(), (_instance, state) => {
      state.abort('rolerecord: test restart');
    }).catch(() => undefined);
    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });
  });

  it('C1399 - on wake, a row whose address does not hash to its hash keeps the hash, which is what finds it, and drops the address', async () => {
    const linked = anAddress('linked-later');
    const stale = anAddress('stale');
    const tenantId = await hashOnlyAccount(linked);
    await inRegistry((sql) => sql.exec('update tenant set email = ? where id = ?', stale, tenantId));
    await runInDurableObject(registryStub(), (_instance, state) => {
      state.abort('rolerecord: test restart');
    }).catch(() => undefined);
    expect(await addressColumns(tenantId)).toEqual({ email: null, email_hash: await hashOf(linked) });
  });

  it('C1400 - a deletion takes the attempts in progress with the account\'s address', async () => {
    const address = anAddress('attempting');
    await signInByEmail(address);
    const tenantId = (await tenantForAddress(address)) ?? '';
    const now = Date.now();
    await registryStub().beginLeg('delete', 'p'.repeat(64), now + 60_000, now);
    await registryStub().beginEmailCode('p'.repeat(64), address, null, 'c'.repeat(64), now + 60_000, now, 'b'.repeat(64));
    expect(await rowsHolding(address)).toBe(2);
    await registryStub().remove(tenantId);
    expect(await rowsHolding(address)).toBe(0);

    const old = anAddress('old-attempting');
    const oldId = await hashOnlyAccount(old);
    await registryStub().beginLeg('delete', 'q'.repeat(64), now + 60_000, now);
    await registryStub().beginEmailCode('q'.repeat(64), anAddress('typed'), await hashOf(old), 'c'.repeat(64), now + 60_000, now, 'b'.repeat(64));
    await registryStub().beginLegConfirm('delete', 'r'.repeat(64), oldId, now + 60_000, now);
    const before = (await registryStub().status()).pending;
    await registryStub().remove(oldId);
    expect((await registryStub().status()).pending).toBe(before - 2);
  });

  it('C1389 - the operator\'s list counts the accounts with an address and those still on a hash', async () => {
    await hashOnlyAccount(anAddress('old'));
    await signInByEmail(anAddress('new'));
    await enrol('Access code');
    const list = (await (await admin('/admin/list')).json()) as { counts: unknown };
    expect(list.counts).toEqual({ enrolled: 3, withEmail: 1, hashOnly: 1 });
  });
});

describe('the registry\'s daily copy [story:P2, O3]', () => {
  it('C1492 - its alarm takes an abandoned attempt and its address away', async () => {
    const stub = registryStub();
    await runInDurableObject(stub, async (instance: Registry, state) => {
      state.storage.sql.exec(
        `insert into pending (key, request, expires_at, attempts, email) values ('abandoned', 'x', ?, 0, 'left@example.test')`,
        Date.now() - 1,
      );
      await instance.alarm();
      expect(state.storage.sql.exec(`select key from pending where key = 'abandoned'`).toArray()).toEqual([]);
    });
  });

  it('C1390 - holds every account row, its address included, under registry/<day>.json; its alarm is set', async () => {
    const address = anAddress('copied');
    await signInByEmail(address);
    const tenantId = (await tenantForAddress(address)) ?? '';

    const taken = (await (await admin('/admin/registry-copy', { method: 'POST' })).json()) as Record<string, unknown>;
    expect(taken).toMatchObject({ key: registryCopyKey(new Date()), outcome: 'written', expired: 0 });
    expect(taken['due']).toMatch(/T03:00:00\.000Z$/);

    const copy = await readCopy(String(taken['key']));
    expect(copy.tenants).toEqual([expect.objectContaining({ id: tenantId, email: address, email_hash: null })]);
    expect(Object.keys(copy)).toEqual(['exportedAt', 'tenants']);

    const listed = (await (await admin('/admin/registry-copies')).json()) as { copies: { key: string }[] };
    expect(listed.copies.map((one) => one.key)).toEqual([taken['key']]);
  });

  it('C1391 - a copy the kept days old or older, by its day, is deleted when the next is written', async () => {
    const old = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - KEPT_COPY_DAYS * 86_400_000))}.json`;
    const kept = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - (KEPT_COPY_DAYS - 1) * 86_400_000))}.json`;
    for (const key of [old, kept]) await env.DUMPS.put(key, JSON.stringify({ exportedAt: '', tenants: [], freeCodes: [] }));
    const taken = await registryStub().copy();
    expect(taken.expired).toBe(1);
    expect((await bucketKeys()).sort()).toEqual([kept, registryCopyKey(new Date())].sort());
  });

  it('C1392 - a person\'s deletion takes their row out of every copy', async () => {
    const leaving = anAddress('leaving');
    const staying = anAddress('staying');
    await signInByEmail(leaving);
    await signInByEmail(staying);
    const tenantId = (await tenantForAddress(leaving)) ?? '';
    const yesterday = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - 86_400_000))}.json`;
    const today = (await registryStub().copy()).key ?? '';
    await env.DUMPS.put(yesterday, (await (await env.DUMPS.get(today))?.text()) ?? '');

    const report = (await (await admin('/admin/delete', postJson({ tenantId }))).json()) as Record<string, unknown>;
    expect(report['registryCopies']).toEqual({ rewritten: 2 });
    for (const key of [today, yesterday]) {
      const copy = await readCopy(key);
      expect(JSON.stringify(copy)).not.toContain(leaving);
      expect(copy.tenants).toEqual([expect.objectContaining({ email: staying })]);
    }
  });

  it('C1401 - two deletions at once, and a deletion during a copy, leave neither person in any copy', async () => {
    const one = anAddress('one');
    const two = anAddress('two');
    await signInByEmail(one);
    await signInByEmail(two);
    const oneId = (await tenantForAddress(one)) ?? '';
    const twoId = (await tenantForAddress(two)) ?? '';
    const yesterday = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - 86_400_000))}.json`;
    const today = (await registryStub().copy()).key ?? '';
    await env.DUMPS.put(yesterday, (await (await env.DUMPS.get(today))?.text()) ?? '');

    const copying = registryStub().copy();
    await Promise.all([
      registryStub().remove(oneId).then(() => registryStub().forget(oneId)),
      registryStub().remove(twoId).then(() => registryStub().forget(twoId)),
    ]);
    await copying;
    for (const key of [today, yesterday]) {
      const copy = JSON.stringify(await readCopy(key));
      expect(copy, key).not.toContain(one);
      expect(copy, key).not.toContain(two);
    }
  });

  it('C1402 - a full restore while a person is being deleted leaves them in neither the registry nor any copy', async () => {
    const leaving = anAddress('leaving');
    await signInByEmail(leaving);
    const tenantId = (await tenantForAddress(leaving)) ?? '';
    const key = (await registryStub().copy()).key ?? '';
    await registryStub().remove(tenantId);
    await Promise.all([registryStub().restoreCopy(key), registryStub().forget(tenantId)]);
    expect(await tenantForAddress(leaving)).toBeNull();
    expect(JSON.stringify(await readCopy(key))).not.toContain(leaving);
  });

  it('C1393 - restoring a copy puts every row back as it was; a key outside registry/ or no copy is refused', async () => {
    const address = anAddress('restored');
    await signInByEmail(address);
    const tenantId = (await tenantForAddress(address)) ?? '';
    const key = (await registryStub().copy()).key ?? '';
    await inRegistry((sql) => sql.exec('delete from tenant'));
    expect(await tenantForAddress(address)).toBeNull();

    const restored = await admin('/admin/registry-restore', postJson({ key }));
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ key, restored: { tenants: 1 } });
    expect(await tenantForAddress(address)).toBe(tenantId);
    expect(await addressColumns(tenantId)).toEqual({ email: address, email_hash: null });

    expect((await admin('/admin/registry-restore', postJson({ key: `tenants/${tenantId}/x.json` }))).status).toBe(404);
    expect((await admin('/admin/registry-restore', postJson({ key, tenantId: 'nobody' }))).status).toBe(400);
    expect((await admin('/admin/registry-restore', postJson({ key: `${REGISTRY_PREFIX}none.json` }))).status).toBe(404);
    expect((await admin('/admin/registry-restore', postJson({}))).status).toBe(400);
  });

  it('C1453 - a copy written while free codes existed restores, and a deletion rewrites it without them', async () => {
    const leaving = anAddress('old-leaving');
    const staying = anAddress('old-staying');
    await signInByEmail(leaving);
    await signInByEmail(staying);
    const leavingId = (await tenantForAddress(leaving)) ?? '';
    const today = (await registryStub().copy()).key ?? '';
    const current = await readCopy(today);
    const key = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - 86_400_000))}.json`;
    const old = {
      exportedAt: current.exportedAt,
      tenants: current.tenants.map((row) => ({ ...row, free_warned: 0, free_year: 0 })),
      freeCodes: [{ digest: 'd', label: 'a friend', minted_at: '2026-10-14', spent_at: null, spent_by: null }],
    };
    await env.DUMPS.put(key, JSON.stringify(old));
    await inRegistry((sql) => sql.exec('delete from tenant'));

    const restored = await admin('/admin/registry-restore', postJson({ key }));
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ key, restored: { tenants: 2 } });
    expect(await tenantForAddress(leaving)).toBe(leavingId);

    expect((await admin('/admin/delete', postJson({ tenantId: leavingId }))).status).toBe(200);
    const rewritten = await readCopy(key);
    expect(Object.keys(rewritten)).toEqual(['exportedAt', 'tenants']);
    expect(rewritten.tenants).toEqual([expect.objectContaining({ email: staying })]);
  });

  it('C1607 - a copy holding columns nothing reads restores into the new shape, and a deletion rewrites it', async () => {
    const leaving = anAddress('paid-leaving');
    const staying = anAddress('paid-staying');
    await signInByEmail(leaving);
    await signInByEmail(staying);
    const leavingId = (await tenantForAddress(leaving)) ?? '';
    const current = await readCopy((await registryStub().copy()).key ?? '');
    expect(Object.keys(current.tenants[0] ?? {}).sort()).toEqual(['access_until', 'code_digest', 'confirmed_sub', 'email', 'email_hash', 'enrolled_at', 'id', 'label', 'notice_stage', 'read_only_since', 'renews', 'sub_id', 'voucher', 'voucher_until']);
    const key = `${REGISTRY_PREFIX}${dumpDay(new Date(Date.now() - 86_400_000))}.json`;
    const billing = { free: 1, free_until: '2026-11-01', trial: 1, trial_warned: 0, subscription: 'sub_x', sub_status: 'active', paid_until: null, price_amount: 2900, price_currency: 'usd', price_interval: 'year', ends_at: null, confirmed: 1, lapsed_at: null, notices: 0, no_statistics: 1 };
    await env.DUMPS.put(key, JSON.stringify({ exportedAt: current.exportedAt, tenants: current.tenants.map((row) => ({ ...row, ...billing })) }));
    await inRegistry((sql) => sql.exec('delete from tenant'));

    const restored = await admin('/admin/registry-restore', postJson({ key }));
    expect(await restored.json()).toEqual({ key, restored: { tenants: 2 } });
    expect(await tenantForAddress(leaving)).toBe(leavingId);
    expect(await inRegistry((sql) => sql.exec('select * from tenant limit 0').columnNames.length)).toBe(14);

    expect((await admin('/admin/delete', postJson({ tenantId: leavingId }))).status).toBe(200);
    expect((await readCopy(key)).tenants).toEqual([expect.objectContaining({ email: staying })]);
  });

  it('C1396 - restoring one account from a copy leaves every other row as it is now', async () => {
    const back = anAddress('back');
    const other = anAddress('other');
    await signInByEmail(back);
    await signInByEmail(other);
    const backId = (await tenantForAddress(back)) ?? '';
    const otherId = (await tenantForAddress(other)) ?? '';
    const key = (await registryStub().copy()).key ?? '';
    await inRegistry((sql) => sql.exec('delete from tenant where id = ?', backId));
    await inRegistry((sql) => sql.exec("update tenant set label = 'changed since' where id = ?", otherId));

    const restored = await admin('/admin/registry-restore', postJson({ key, tenantId: backId }));
    expect(await restored.json()).toEqual({ key, restored: { tenants: 1 } });
    expect(await tenantForAddress(back)).toBe(backId);
    expect((await registryStub().get(otherId))?.label).toBe('changed since');
  });

  it('C1394 - a restore that would put an address on a second row changes nothing', async () => {
    const address = anAddress('twice');
    await signInByEmail(address);
    const before = (await tenantForAddress(address)) ?? '';
    const key = (await registryStub().copy()).key ?? '';
    await inRegistry((sql) => sql.exec('update tenant set id = ? where id = ?', crypto.randomUUID(), before));
    const after = await tenantForAddress(address);

    const refused = await admin('/admin/registry-restore', postJson({ key }));
    expect(refused.status).toBe(409);
    expect((await registryStub().status()).enrolled).toBe(1);
    expect(await tenantForAddress(address)).toBe(after);
  });
});
