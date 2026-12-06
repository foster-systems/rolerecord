// The export envelope (#67, AC2.3).
import { describe, expect, it } from 'vitest';
import {
  EMPTY_DOCUMENT,
  exportDocument,
  isRefusal,
  PREDATES_PROFILE_DOCUMENT,
  putDocument,
  restoreDocument,
  STORED_DOCUMENT_VERSION,
  type ProfileDocument,
} from '@graphlog/core';

const NOW = '2026-09-16T12:00:00.000Z';

// A career with work in both of a project's homes (vocabulary 3): one inside
// the role it was run in, one standing on its own. An envelope that flattened
// or dropped either would be a career the person could not get back.
const CAREER: ProfileDocument = {
  header: { headline: 'Backend engineer, payments', summary: 'Ten years on payments.' },
  roles: [
    {
      title: 'Senior Backend Engineer',
      organization: 'Premco',
      start: '2020-03',
      description: 'ran the payments platform',
      skills: ['PostgreSQL'],
      results: ['cut cloud cost by 20% (EUR 50k to 40k a year, 2023)'],
      projects: [
        {
          name: 'Ledger rewrite',
          description: 'moved settlement off the nightly batch',
          skills: ['PostgreSQL'],
          results: ['settlement in 4 minutes, from 6 hours'],
        },
      ],
    },
  ],
  careerBreaks: [],
  education: [],
  projects: [
    {
      name: 'pgstatsmon',
      organization: 'open source',
      description: 'a small exporter, written at weekends',
      skills: ['PostgreSQL'],
      results: [],
    },
  ],
  skills: ['PostgreSQL'],
  certifications: [],
  languages: [],
  stories: [],
  goals: [],
};

function refusalOf(run: () => unknown): { parameter: string; reason: string } {
  try {
    run();
  } catch (error) {
    if (isRefusal(error)) return { parameter: error.parameter, reason: error.reason };
    throw error;
  }
  throw new Error('the call was expected to refuse and did not');
}

describe('the export envelope (AC2.3) [story:R5]', () => {
  it('C778 - #67 #343 #620 writes schema 7 with the tenant, the timestamp and the record', () => {
    expect(STORED_DOCUMENT_VERSION).toBe(7);
    expect(exportDocument(CAREER, 'tenant-1', NOW)).toEqual({
      tenantId: 'tenant-1',
      exportedAt: NOW,
      schemaVersion: 7,
      record: CAREER,
    });
  });

  // The owner's decision (decided against 25): the kept versions are the
  // store's undo history and mean nothing outside the object that keeps them,
  // so the file is the current document, and a person
  // reading it sees their career rather than eight copies of it.
  it('C779 - #67 #343 #620 carries the current record and nothing of the kept versions', () => {
    expect(Object.keys(exportDocument(CAREER, 'tenant-1', NOW))).toEqual([
      'tenantId',
      'exportedAt',
      'schemaVersion',
      'record',
    ]);
  });

  it('C1513 - restores the record out of an older file that carries job applications, and reads nothing else', () => {
    const file = { ...exportDocument(CAREER, 'tenant-1', NOW), applications: [{ company: 'Lumen', role: 'Staff engineer' }] };
    expect(restoreDocument(file)).toEqual(CAREER);
  });

  // Was "ids and order exactly" until #67 dropped every item id (vocabulary 3):
  // with nothing to check identity by, what a round trip has to preserve is the
  // whole document, nesting and array order included.
  it('C780 - #67 restores the document out of a file it wrote, nesting and order exactly', () => {
    expect(restoreDocument(exportDocument(CAREER, 'tenant-1', NOW))).toEqual(CAREER);
  });

  it('C781 - #67 takes a file from another account, since a person may move', () => {
    const restored = restoreDocument(exportDocument(CAREER, 'somebody-else', NOW)) as ProfileDocument;
    expect(restored.roles.map((role) => role.organization)).toEqual(['Premco']);
    expect(restored.roles[0]?.projects.map((one) => one.name)).toEqual(['Ledger rewrite']);
    expect(restored.projects.map((one) => one.name)).toEqual(['pgstatsmon']);
  });

  it('C782 - #67 #343 names export as the parameter on every file it will not take', () => {
    // The audit classifier has this to go on and nothing else: every path out
    // of `restoreDocument` has to agree, or a restore that fails is logged as
    // something else entirely.
    const files: unknown[] = [
      'a file',
      42,
      null,
      [],
      { schemaVersion: 4, document: {} },
      { schemaVersion: 8, document: {} },
      { schemaVersion: 7 },
      { schemaVersion: 7, record: 'a career' },
      { schemaVersion: 6, document: 'a career' },
      { schemaVersion: 5, document: 'a career' },
    ];
    for (const file of files) expect(refusalOf(() => restoreDocument(file)).parameter).toBe('export');
  });

  it('C783 - #67 refuses an export from before the profile document, word for word', () => {
    for (const schemaVersion of [undefined, 0, 1, 2, 3, 4]) {
      const refusal = refusalOf(() => restoreDocument({ schemaVersion, document: {} }));
      expect(refusal.reason).toBe(PREDATES_PROFILE_DOCUMENT);
    }
    expect(PREDATES_PROFILE_DOCUMENT).toBe(
      'this export predates the career record; feed the source again',
    );
  });

  it('C784 - #67 refuses a file a newer build wrote, saying which version it reads', () => {
    expect(refusalOf(() => restoreDocument({ schemaVersion: 8, document: {} })).reason).toMatch(
      /written at schema version 8, and this build reads version 7/,
    );
  });

  it('C785 - #67 #343 refuses a file that is not one, and one with no record in it', () => {
    expect(refusalOf(() => restoreDocument('a file')).reason).toMatch(/not an object/);
    expect(refusalOf(() => restoreDocument({ schemaVersion: 7 })).reason).toMatch(
      /carries no record/,
    );
  });

  // The door checks the envelope and hands the rest on: what is *in* the
  // document is `putDocument`'s to say in mode `restore`, which answers with
  // the deepest path that does not fit rather than with one sentence about the
  // whole file (AC4.5). So a well-formed envelope around a career that would be
  // refused still gets through here - and the empty shell, which is what a
  // brand-new account exports, comes back untouched.
  it('C786 - #67 hands the document on without looking inside it', () => {
    expect(restoreDocument(exportDocument(EMPTY_DOCUMENT, 'tenant-1', NOW))).toEqual(EMPTY_DOCUMENT);
    const nonsense = { schemaVersion: 7, record: { roles: 'all of them' } };
    expect(restoreDocument(nonsense)).toEqual({ roles: 'all of them' });
  });

  it('C1207 - #343 a file that holds its record under document, as exported before, still imports', () => {
    const { record, ...envelope } = exportDocument(CAREER, 'tenant-1', NOW);
    expect(restoreDocument({ ...envelope, document: record })).toEqual(CAREER);
    expect(restoreDocument({ ...envelope, schemaVersion: 5, document: { skills: ['Go'] } })).toEqual({
      skills: ['Go'],
    });
  });

  it('C1701 - a record without a name still restores and stores unchanged; one with a name keeps it', () => {
    const before = putDocument({ base: null, document: restoreDocument(exportDocument(CAREER, 'tenant-1', NOW)) });
    expect(before.document).toEqual(CAREER);
    expect(before.hints.filter((hint) => hint.startsWith('header'))).toEqual([]);

    const header = { ...CAREER.header, name: 'Anna Miller' };
    const after = putDocument({ base: CAREER, document: restoreDocument(exportDocument({ ...CAREER, header }, 'tenant-1', NOW)) });
    expect(after.document.header).toEqual(header);
  });

  it('C1208 - #343 no refusal of a file calls the record a document', () => {
    const files: unknown[] = ['a file', { schemaVersion: 4 }, { schemaVersion: 8 }, { schemaVersion: 7 }];
    for (const file of files) expect(refusalOf(() => restoreDocument(file)).reason).not.toMatch(/document/i);
  });
});
