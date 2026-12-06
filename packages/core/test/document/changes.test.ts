// A save names what it changes; everything else stays as stored (#595).
import { describe, expect, it } from 'vitest';
import {
  applyChanges,
  canonicalJson,
  isRefusal,
  putDocument,
  type ProfileDocument,
  type RecordChange,
} from '@graphlog/core';

type Sent = Record<string, unknown>;

function role(title: string, parts: Sent = {}): Sent {
  return {
    title,
    organization: 'Premco',
    start: '2020-03',
    description: 'ran the payments platform',
    skills: [],
    results: ['cut settlement time from two days to four hours'],
    projects: [
      {
        name: 'Ledger rewrite',
        start: '2021-01',
        description: 'moved settlement off the nightly batch',
        skills: [],
        results: [],
      },
    ],
    ...parts,
  };
}

/** A stored record with the parts a save most often rewords by accident: comments, stories, other roles. */
function stored(): ProfileDocument {
  return putDocument({
    base: null,
    document: {
      header: { headline: 'Backend engineer, payments', summary: 'Ten years on payments.' },
      roles: [role('Senior Backend Engineer'), role('Backend Engineer', { start: '2016-01', end: '2020-02' })],
      careerBreaks: [],
      education: [],
      projects: [],
      skills: ['Go'],
      certifications: [],
      languages: [],
      stories: [
        { title: 'A failed migration', situation: 'the first cut-over lost a day of payouts' },
        { title: 'Owning an outage', result: 'the postmortem became the team template' },
      ],
      goals: [],
      comments: [
        { about: 'the start date of the Premco role', note: 'CV says 2020-02, LinkedIn 2020-03; they confirmed 2020-03.' },
        { about: 'an application to a payments scale-up', note: 'They said they can start after two months of notice.' },
      ],
    },
  }).document;
}

function apply(base: ProfileDocument | null, changes: RecordChange[]): ProfileDocument {
  return putDocument({ base, document: applyChanges(base, changes) }).document;
}

function refusalOf(run: () => unknown): { parameter: string; reason: string } {
  try {
    run();
  } catch (error) {
    if (isRefusal(error)) return { parameter: error.parameter, reason: error.reason };
    throw error;
  }
  throw new Error('the call was expected to refuse and did not');
}

/** Every top-level part and every item, by path, in stored bytes. */
function partsOf(document: ProfileDocument): Map<string, string> {
  const parts = new Map<string, string>();
  for (const [key, value] of Object.entries(document)) {
    if (Array.isArray(value)) value.forEach((item, index) => parts.set(`${key}[${String(index)}]`, canonicalJson(item)));
    else parts.set(key, canonicalJson(value));
  }
  return parts;
}

function differing(before: ProfileDocument, after: ProfileDocument): string[] {
  const was = partsOf(before);
  const now = partsOf(after);
  return [...new Set([...was.keys(), ...now.keys()])].filter((path) => was.get(path) !== now.get(path)).sort();
}

describe('applyChanges [story:R2]', () => {
  it('C1267 - #595 a save leaves every item it was not given byte for byte as stored', () => {
    const base = stored();
    const result = 'cut payout errors by half (2024)';
    const after = apply(base, [{ path: 'roles[0].projects[0].results[0]', value: result }]);
    expect(after.roles[0]?.projects[0]?.results).toEqual([result]);
    expect(differing(base, after)).toEqual(['roles[0]']);
    const { projects: before, ...restBefore } = base.roles[0] as unknown as Sent;
    const { projects: now, ...restNow } = after.roles[0] as unknown as Sent;
    expect(canonicalJson(restNow)).toBe(canonicalJson(restBefore));
    expect(now).not.toEqual(before);
    expect(canonicalJson(after.comments)).toBe(canonicalJson(base.comments));
    expect(canonicalJson(after.stories)).toBe(canonicalJson(base.stories));
  });

  it('C1268 - #595 an index one past the end adds an item; null removes one; paths name the stored record', () => {
    const base = stored();
    const comment = { about: 'the whole record', note: 'Certifications still to add.' };
    const after = apply(base, [
      { path: 'comments[2]', value: comment },
      { path: 'comments[3]', value: { about: 'the goals', note: 'Goals still to add.' } },
      { path: 'stories[0]', value: null },
      { path: 'roles[0]', value: null },
      { path: 'roles[1].end', value: null },
    ]);
    expect(after.comments?.slice(0, 2)).toEqual(base.comments);
    expect(after.comments?.[2]).toEqual(comment);
    expect(after.comments).toHaveLength(4);
    expect(after.stories).toEqual([base.stories[1]]);
    expect(after.roles).toHaveLength(1);
    expect(after.roles[0]?.title).toBe('Backend Engineer');
    expect(after.roles[0]).not.toHaveProperty('end');
    expect(differing(base, after)).toEqual(['comments[2]', 'comments[3]', 'roles[0]', 'roles[1]', 'stories[0]', 'stories[1]']);
  });

  it('C1269 - #595 removals in one save each name an item of the stored record', () => {
    const base = stored();
    const after = apply(base, [
      { path: 'comments[0]', value: null },
      { path: 'comments[1]', value: null },
      { path: 'stories[1]', value: { title: 'Owning an outage', result: 'the postmortem became the template' } },
    ]);
    expect(after.comments).toEqual([]);
    expect(after.stories[0]).toEqual(base.stories[0]);
    expect(after.stories[1]?.result).toBe('the postmortem became the template');
  });

  it('C1270 - #595 a never-written record takes whole sections and the header', () => {
    const after = apply(null, [
      { path: 'header', value: { headline: 'Data engineer', summary: 'Pipelines.' } },
      { path: 'roles', value: [role('Data Engineer')] },
      { path: 'comments', value: [{ about: 'the whole record', note: 'Education still to add.' }] },
    ]);
    expect(after.header.headline).toBe('Data engineer');
    expect(after.roles).toHaveLength(1);
    expect(after.comments).toHaveLength(1);
    expect(after.stories).toEqual([]);
  });

  it('C1271 - #595 a record stored without comments takes its first comment at comments[0]', () => {
    const { comments: _comments, ...withoutComments } = stored();
    const base = withoutComments as ProfileDocument;
    const after = apply(base, [{ path: 'comments[0]', value: { about: 'the whole record', note: 'Goals still to add.' } }]);
    expect(after.comments).toHaveLength(1);
    expect(apply(base, [{ path: 'stories[0]', value: null }])).not.toHaveProperty('comments');
  });

  it('C1272 - #595 a change that names nothing stored, or overlaps another, is refused by its path', () => {
    const base = stored();
    expect(refusalOf(() => applyChanges(base, [{ path: 'roles[3]', value: role('X') }]))).toEqual({
      parameter: 'changes[0].path',
      reason: 'roles has 2 items; roles[2] adds one',
    });
    expect(refusalOf(() => applyChanges(base, [{ path: 'stories[2]', value: null }]))).toEqual({
      parameter: 'changes[0].path',
      reason: 'nothing stored there to remove',
    });
    expect(refusalOf(() => applyChanges(base, [{ path: 'roles[5].title', value: 'X' }]))).toEqual({
      parameter: 'changes[0].path',
      reason: 'roles[5] is not in the record',
    });
    expect(refusalOf(() => applyChanges(base, [{ path: 'roles.title', value: 'X' }]))).toEqual({
      parameter: 'changes[0].path',
      reason: 'roles is a list; name an item, such as roles[0]',
    });
    expect(refusalOf(() => applyChanges(base, [{ path: 'header.headline.x', value: 'X' }]))).toEqual({
      parameter: 'changes[0].path',
      reason: 'header.headline holds a value, not fields or items',
    });
    expect(refusalOf(() => applyChanges(base, [{ path: 'roles[0', value: 'X' }])).parameter).toBe('changes[0].path');
    expect(
      refusalOf(() =>
        applyChanges(base, [
          { path: 'roles[0]', value: role('X') },
          { path: 'roles[0].title', value: 'Y' },
        ]),
      ),
    ).toEqual({ parameter: 'changes[1].path', reason: 'overlaps changes[0].path, roles[0]' });
    expect(refusalOf(() => applyChanges(base, [{ path: 'stories[0]' } as RecordChange])).parameter).toBe(
      'changes[0].value',
    );
  });

  it('C1273 - #595 a path segment never reaches an object prototype', () => {
    const base = stored();
    const sent = JSON.parse('[{"path":"header.__proto__","value":{"polluted":true}}]') as RecordChange[];
    const after = applyChanges(base, sent) as Sent;
    expect(({} as Sent)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(after['header'])).toBe(Object.prototype);
  });
});
