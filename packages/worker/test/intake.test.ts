// The operator's intake: registry rows and documents put into a person's object
// with their ids, labels and enrolment dates intact.
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { runInDurableObject } from 'cloudflare:test';
import { canonicalJson, STORED_DOCUMENT_VERSION, type ProfileDocument } from '@graphlog/core';
import {
  admin,
  buildFullDocument,
  buildTestDocument,
  call,
  closeClients,
  connectAsPerson,
  enrolments,
  freshRuntime,
  inStore,
  stubFor,
  uuid,
} from './harness.js';
import { KEPT_VERSIONS } from '../src/store.js';
import type { Tenant } from '../src/tenant.js';

beforeEach(freshRuntime);
afterEach(closeClients);

const ALICE = uuid(1);
const BOB = uuid(2);

interface Restored {
  readonly tenantId: string;
  readonly label: string;
  readonly enrolledAt: string;
  readonly code: string;
  readonly replaced: boolean;
}

async function postTenants(body: unknown): Promise<Response> {
  return admin('/admin/tenants', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function restoreTenants(
  rows: readonly { tenantId: string; label: string; enrolledAt: string }[],
): Promise<Restored[]> {
  const response = await postTenants({ tenants: rows });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { restored: Restored[] }).restored;
}

async function putDocument(tenantId: string, document: unknown): Promise<Response> {
  return admin(`/admin/tenants/${tenantId}/document`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(document),
  });
}

async function storedFor(tenantId: string): Promise<ProfileDocument | null> {
  const read = await stubFor(tenantId).readDocument();
  return read.version === 0 ? null : read.document;
}

/** One person's row as an export writes it: no digest. */
function row(tenantId: string, label: string, enrolledAt = '2026-08-01T10:00:00.000Z') {
  return { tenantId, label, enrolledAt };
}

describe('the migration intake [story:O3]', () => {
  it('C248 - #29 #67 #445 two people, their ids, labels and documents, moved and connected', async () => {
    const restored = await restoreTenants([
      row(ALICE, 'Alice Aardvark', '2026-07-01T09:00:00.000Z'),
      row(BOB, 'Bob Barker', '2026-07-02T09:00:00.000Z'),
    ]);

    expect(restored.map((one) => one.tenantId)).toEqual([ALICE, BOB]);
    expect(await enrolments()).toEqual([
      { tenantId: ALICE, label: 'Alice Aardvark', enrolledAt: '2026-07-01T09:00:00.000Z' },
      { tenantId: BOB, label: 'Bob Barker', enrolledAt: '2026-07-02T09:00:00.000Z' },
    ]);

    const documentFor = (tenantId: string): ProfileDocument =>
      tenantId === ALICE
        ? buildTestDocument('Alice Aardvark, engineer')
        : buildTestDocument('Bob Barker, analyst', {
            title: 'Analyst',
            organization: 'Globex',
          });

    for (const person of restored) {
      const response = await putDocument(person.tenantId, {
        tenantId: person.tenantId,
        exportedAt: '2026-09-16T08:00:00.000Z',
        schemaVersion: STORED_DOCUMENT_VERSION,
        version: 3,
        document: documentFor(person.tenantId),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const report = (await response.json()) as Record<string, unknown>;
      expect(report['previousVersion']).toBe(0);
      expect(report['version']).toBe(1);
      expect(report['counts']).toEqual({ versions: 1 });
      expect(report['schemaVersion']).toBe(STORED_DOCUMENT_VERSION);
    }

    for (const person of restored) {
      expect(await storedFor(person.tenantId)).toEqual(documentFor(person.tenantId));
    }
    expect(JSON.stringify(await storedFor(ALICE))).not.toContain('Bob Barker');

    const connection = await connectAsPerson(restored[0]);
    expect(connection.accessToken).not.toBe('');
  });

  // A code is stored only as its SHA-256, so there is nothing to carry across;
  // a row offering a digest is refused rather than silently given a new code.
  it('C249 - #29 a fresh access code per person, and a row carrying a digest is refused', async () => {
    const withDigest = await postTenants({
      tenants: [{ ...row(ALICE, 'Alice Aardvark'), codeDigest: 'a'.repeat(64) }],
    });
    expect(withDigest.status).toBe(400);
    expect(await enrolments()).toEqual([]);

    const [alice] = await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    expect(alice?.code).toMatch(/^glg_[A-Za-z0-9_-]{43}$/);
    expect(alice?.replaced).toBe(false);

    const connection = await connectAsPerson({
      tenantId: ALICE,
      label: 'Alice Aardvark',
      enrolledAt: '2026-08-01T10:00:00.000Z',
      code: alice?.code ?? '',
    });
    expect(connection.accessToken).not.toBe('');

    const stored = await admin('/admin/list');
    expect(await stored.text()).not.toContain(alice?.code ?? 'no code');
  });

  // A half-failed migration is repaired by running it again. A write is a
  // version, so the re-run adds one and the older stays as the person's undo.
  it('C250 - #29 #67 #445 a re-run stores the same document as one more version, and a newer code', async () => {
    const document = buildTestDocument('Alice Aardvark, engineer');
    const file = { tenantId: ALICE, document };

    const first = await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    expect((await putDocument(ALICE, file)).status).toBe(200);

    const second = await restoreTenants([row(ALICE, 'Alice A. Aardvark')]);
    const again = await putDocument(ALICE, file);
    expect(again.status).toBe(200);

    expect(await enrolments()).toEqual([
      { tenantId: ALICE, label: 'Alice A. Aardvark', enrolledAt: '2026-08-01T10:00:00.000Z' },
    ]);
    expect(second[0]?.replaced).toBe(true);

    const report = (await again.json()) as Record<string, unknown>;
    expect(report['previousVersion']).toBe(1);
    expect(report['version']).toBe(2);
    expect(report['counts']).toEqual({ versions: 2 });

    expect(await storedFor(ALICE)).toEqual(document);
    const kept = await stubFor(ALICE).documentVersions();
    expect(kept.map((one) => one.version)).toEqual([2, 1]);
    expect(kept.map((one) => one.note)).toEqual([
      'restored by the operator',
      'restored by the operator',
    ]);

    // The registry keeps one digest per person, the newest.
    const newest = await connectAsPerson({
      tenantId: ALICE,
      label: 'Alice A. Aardvark',
      enrolledAt: '2026-08-01T10:00:00.000Z',
      code: second[0]?.code ?? '',
    });
    expect(newest.accessToken).not.toBe('');
    expect(first[0]?.code).not.toBe(second[0]?.code);
  });

  // Driven inside the object: two `PUT`s are serialized by the input gate and
  // could not overlap. Whichever settles first, one write went 0 -> 1 and the
  // other 1 -> 2.
  it('C823 - #67 two writes in flight at once each report the version they were built on', async () => {
    const document = buildTestDocument('Alice Aardvark, engineer');

    const moves = await runInDurableObject(stubFor(ALICE), async (instance: Tenant) => {
      const first = instance.putDocument(document, 'the first file');
      const second = instance.putDocument(document, 'the second file');
      const outcomes = await Promise.all([first, second]);
      return outcomes.map((outcome) =>
        outcome.ok
          ? `${String(outcome.previousVersion)} -> ${String(outcome.version)}`
          : `refused: ${outcome.reason}`,
      );
    });

    expect([...moves].sort()).toEqual(['0 -> 1', '1 -> 2']);
    expect((await stubFor(ALICE).documentVersions()).map((one) => one.version)).toEqual([2, 1]);
  });

  // A profile document has no tenant field, so the envelope's id is the only
  // comparison against the path.
  it('C251 - #67 a document belonging to another person is refused, and nothing is written', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark'), row(BOB, 'Bob Barker')]);
    const bobs = buildTestDocument('Bob Barker, analyst', {
      title: 'Analyst',
      organization: 'Globex',
    });

    const wrongPath = await putDocument(ALICE, { tenantId: BOB, document: bobs });
    expect(wrongPath.status).toBe(409);
    expect(((await wrongPath.json()) as { error: string }).error).toContain('another person');

    // Refused before the object: Alice's has never been written to.
    expect(await storedFor(ALICE)).toBeNull();
  });

  // The document is checked by the same `putDocument` every tool call uses, so
  // the operator gets the deepest path that does not fit, not a 500.
  it('C252 - #29 #67 the registry envelope and the document are both refused with what was wrong', async () => {
    const notJson = await postTenants('{');
    expect(notJson.status).toBe(400);

    // A label is trimmed and non-blank.
    for (const bad of [
      { tenants: [] },
      { tenants: [{ tenantId: 'not-a-uuid', label: 'Alice', enrolledAt: '2026-07-01T09:00:00.000Z' }] },
      { tenants: [{ tenantId: ALICE, label: '   ', enrolledAt: '2026-07-01T09:00:00.000Z' }] },
      { tenants: [{ tenantId: ALICE, label: 'Alice', enrolledAt: 'last Tuesday' }] },
      { tenants: [row(ALICE, 'Alice'), row(ALICE, 'Alice again')] },
    ]) {
      const response = await postTenants(bad);
      expect(response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await enrolments()).toEqual([]);

    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document = buildTestDocument('Alice Aardvark, engineer');

    const noDocument = await putDocument(ALICE, { tenantId: ALICE });
    expect(noDocument.status).toBe(400);
    expect(((await noDocument.json()) as { error: string }).error).toContain(
      'the document was refused',
    );

    // The path is named to the depth of the mistake.
    const broken = {
      ...document,
      roles: document.roles.map((role) => ({ ...role, title: undefined })),
    };
    const refused = await putDocument(ALICE, { tenantId: ALICE, document: broken });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { error: string; parameter: string; detail: string };
    expect(body.error).toContain('the document was refused');
    expect(body.parameter).toBe('roles[0].title');
    expect(body.detail).toBe('missing');

    // A partial date is a `pattern` that `2019-02-31` matches, so the calendar
    // check is `validateDocument`'s own, and it walks into a role's `projects[]`.
    const impossible = {
      ...document,
      roles: document.roles.map((role) => ({
        ...role,
        projects: [
          {
            name: 'A project that ran in a February that does not exist',
            start: '2019-02-31',
            description: '',
            skills: [],
            results: [],
          },
        ],
      })),
    };
    const alsoRefused = await putDocument(ALICE, { tenantId: ALICE, document: impossible });
    expect(alsoRefused.status).toBe(400);
    const second = (await alsoRefused.json()) as { parameter: string; detail: string };
    expect(second.parameter).toBe('roles[0].projects[0].start');
    expect(second.detail).toBe('not a real calendar date');

    const badPath = await putDocument('../../etc', { tenantId: ALICE, document });
    expect(badPath.status).toBe(404);

    expect(await storedFor(ALICE)).toBeNull();
  });

  // The route mints, renumbers and re-points nothing: an operator putting a copy
  // back relies on that. The undated comment must arrive undated.
  it('C818 - #67 #84 #343 a whole document goes in through the intake as a version, unchanged', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document: ProfileDocument = {
      ...buildFullDocument('Alice Aardvark, staff engineer'),
      comments: [
        {
          about: 'the title of the 2020-2021 role at Acme Corp',
          note: 'CV 2021 says Engineer, LinkedIn says Senior Engineer; they confirmed Engineer.',
        },
      ],
    };

    const response = await putDocument(ALICE, {
      tenantId: ALICE,
      exportedAt: '2026-09-16T08:00:00.000Z',
      schemaVersion: STORED_DOCUMENT_VERSION,
      version: 7,
      record: document,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const report = (await response.json()) as Record<string, unknown>;
    expect(report['schemaVersion']).toBe(STORED_DOCUMENT_VERSION);
    expect(report['counts']).toEqual({ versions: 1 });
    expect(report['exportedAt']).toBe('2026-09-16T08:00:00.000Z');
    // A migration is the one moment nobody reads the hints, so the route hands
    // them over and `migrate.mjs` prints them.
    expect(Array.isArray(report['hints'])).toBe(true);

    // The canonical bytes catch a field dropped, defaulted or reordered on the way.
    const stored = await storedFor(ALICE);
    expect(stored).toEqual(document);
    expect(canonicalJson(stored)).toBe(canonicalJson(document));
    expect(stored?.roles.flatMap((role) => role.projects).length).toBe(1);
    expect(stored?.projects.length).toBe(1);
    const read = await stubFor(ALICE).readDocument();
    expect(read.version).toBe(1);

    expect((await stubFor(ALICE).documentVersions())[0]?.note).toBe('restored by the operator');
  });

  it('C1211 - #343 the intake takes the record under record, under document as filed before, and refuses a file with neither', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const first = buildTestDocument('Alice Aardvark, engineer');
    const envelope = { tenantId: ALICE, schemaVersion: STORED_DOCUMENT_VERSION };

    const current = await putDocument(ALICE, { ...envelope, record: first });
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await storedFor(ALICE)).toEqual(first);

    const second = buildTestDocument('Alice Aardvark, staff engineer');
    const older = await putDocument(ALICE, { ...envelope, document: second });
    expect(older.status, await older.clone().text()).toBe(200);
    expect(await storedFor(ALICE)).toEqual(second);

    const neither = await putDocument(ALICE, envelope);
    expect(neither.status).toBe(400);
    expect(await storedFor(ALICE)).toEqual(second);
  });

  it('C1515 - the intake takes a daily copy that still carries job applications, and keeps only its record', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const record = buildTestDocument('Alice Aardvark, engineer');
    const copy = { tenantId: ALICE, schemaVersion: STORED_DOCUMENT_VERSION, version: 3, record, applications: [{ id: 1, company: 'Premco' }] };
    const response = await putDocument(ALICE, copy);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(Object.keys((await response.json()) as object)).not.toContain('applications');
    expect(await storedFor(ALICE)).toEqual(record);
  });

  it('C1488 - removing a text as data.md says: seven writes of the cleaned copy leave it in no kept version', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const secret = 'a break for my health';
    const envelope = { tenantId: ALICE, schemaVersion: STORED_DOCUMENT_VERSION };
    expect((await putDocument(ALICE, { ...envelope, record: buildTestDocument(`Engineer, after ${secret}`) })).status).toBe(200);

    const cleaned = { ...envelope, record: buildTestDocument('Engineer') };
    for (let write = 0; write < KEPT_VERSIONS; write += 1) expect((await putDocument(ALICE, cleaned)).status).toBe(200);

    const kept = await inStore(ALICE, (store) => store.versions().map((one) => store.version(one.version)));
    expect(kept).toHaveLength(KEPT_VERSIONS);
    expect(JSON.stringify(kept)).not.toContain(secret);
  });

  // The version is checked before the body: an archived dump has no `document`
  // key and would otherwise get a Zod message instead of `core`'s sentence. No
  // version at all is a hand-written file, and `putDocument` checks it.
  it('C664 - #67 the intake refuses a document that states a schema version this build does not read', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document = buildTestDocument('Alice Aardvark, engineer');

    // An archived dump, body and all, as `tenants/<id>/<date>.json` holds it.
    const archived = await putDocument(ALICE, {
      tenantId: ALICE,
      exportedAt: '2026-09-15T03:00:00.000Z',
      schemaVersion: 4,
      version: 9,
      graph: {
        entities: [{ kind: 'profile', key: 'default-job-profile', name: 'Alice Aardvark' }],
        events: [{ id: 1, date: '2020-01', description: 'Started as Engineer.', links: [] }],
        nextEventId: 2,
      },
    });
    expect(archived.status).toBe(400);
    expect(((await archived.json()) as { detail: string }).detail).toBe(
      'this export predates the career record; feed the source again',
    );

    const old = await putDocument(ALICE, { tenantId: ALICE, schemaVersion: 4, document });
    expect(old.status).toBe(400);
    expect(((await old.json()) as { detail: string }).detail).toBe(
      'this export predates the career record; feed the source again',
    );

    const newer = await putDocument(ALICE, { tenantId: ALICE, schemaVersion: STORED_DOCUMENT_VERSION + 1, document });
    expect(newer.status).toBe(400);
    expect(((await newer.json()) as { detail: string }).detail).toContain('Upgrade RoleRecord');

    expect(await storedFor(ALICE)).toBeNull();

    const unversioned = await putDocument(ALICE, { tenantId: ALICE, document });
    expect(unversioned.status, await unversioned.clone().text()).toBe(200);
    expect(await storedFor(ALICE)).toEqual(document);
  });

  it('C1614 - the intake takes a version 6 dump and stores its record without openToOffers', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document = buildTestDocument('Alice Aardvark, engineer');
    const v6 = { ...document, header: { ...document.header, openToOffers: true } };
    const response = await putDocument(ALICE, { tenantId: ALICE, schemaVersion: 6, record: v6 });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await storedFor(ALICE)).toEqual(document);
  });

  // `workerd` has no point-in-time recovery (as in C218 and C222), so the storage
  // calls throw locally; the throw must become a 409 with the runtime's reason.
  it('C255 - #29 bookmark and restore are wired, and say so when the runtime has no history', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document = buildTestDocument('Alice Aardvark, engineer');
    await inStore(ALICE, (one) =>
      one.update(() => ({ document, note: 'the first write' })),
    );

    // `getCurrentBookmark()` answers an all-zero placeholder here, which the route
    // must name rather than hand over as spendable.
    const now = await admin(`/admin/tenants/${ALICE}/bookmark`);
    expect(now.status).toBe(200);
    const nowBody = (await now.json()) as { bookmark: string; placeholder: boolean; note: string };
    expect(nowBody.placeholder).toBe(true);
    expect(nowBody.bookmark).toMatch(/^[0-]+$/);
    expect(nowBody.note).toContain('no point-in-time recovery');

    const then = await admin(`/admin/tenants/${ALICE}/bookmark?at=2026-09-01T00:00:00.000Z`);
    expect(then.status).toBe(409);
    expect(((await then.json()) as { error: string }).error).toContain(
      'does not implement point-in-time recovery',
    );

    const nonsense = await admin(`/admin/tenants/${ALICE}/bookmark?at=last%20Tuesday`);
    expect(nonsense.status).toBe(400);

    const empty = await admin(`/admin/tenants/${ALICE}/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(empty.status).toBe(400);

    const attempted = await admin(`/admin/tenants/${ALICE}/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookmark: '0000000000000000-0000000000000000' }),
    });
    expect(attempted.status).toBe(409);
    expect(((await attempted.json()) as { restored: boolean }).restored).toBe(false);

    expect(await storedFor(ALICE)).toEqual(document);

    expect((await admin('/admin/tenants/not-a-uuid/bookmark')).status).toBe(400);
  });

  it('C1810 - a copy from history is wired, refuses bad input, and changes nothing where the runtime has no history', async () => {
    await restoreTenants([row(ALICE, 'Alice Aardvark')]);
    const document = buildTestDocument('Alice Aardvark, engineer');
    await inStore(ALICE, (one) => one.update(() => ({ document, note: 'the first write' })));
    const history = (tenantId: string, body: unknown) =>
      admin(`/admin/tenants/${tenantId}/history`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const attempted = await history(ALICE, { at: '2026-09-01T00:00:00.000Z' });
    expect(attempted.status).toBe(409);
    expect(((await attempted.json()) as { error: string }).error).toContain('does not implement point-in-time recovery');
    expect((await history(ALICE, { at: 'last Tuesday' })).status).toBe(400);
    expect((await history(ALICE, {})).status).toBe(400);
    expect((await history('not-a-uuid', { at: '2026-09-01T00:00:00.000Z' })).status).toBe(400);
    expect(await storedFor(ALICE)).toEqual(document);
  });

  // C230's rule: one secret in one header, one empty answer for every way of
  // not being the operator.
  it('C254 - #29 the intake is behind the operator’s secret, like everything else', async () => {
    const refusals = await Promise.all([
      call('/admin/tenants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenants: [row(ALICE, 'Intruder')] }),
      }),
      call(`/admin/tenants/${ALICE}/document`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tenantId: ALICE,
          document: buildTestDocument('Intruder, engineer'),
        }),
      }),
      call('/admin/tenants', { headers: { 'x-graphlog-admin': 'wrong' } }),
    ]);
    for (const response of refusals) {
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    }
    expect(await enrolments()).toEqual([]);
  });
});
