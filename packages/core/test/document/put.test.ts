// The write path under containment (#67, AC2.1).
import { describe, expect, it } from 'vitest';
import {
  canonicalBytes,
  canonicalJson,
  DOCUMENT_BYTE_LIMIT,
  isRefusal,
  PROFILE_SCHEMA,
  putDocument,
  restoreDocument,
  validateDocument,
  validateProfileDocument,
  type ProfileDocument,
  type PutDocumentInput,
  type PutDocumentResult,
} from '@graphlog/core';

type Sent = Record<string, unknown>;

/** A whole document, every section present, with the parts a case cares about. */
function sent(parts: Sent = {}): Sent {
  return {
    header: { headline: 'Backend engineer, payments', summary: 'Ten years on payments.' },
    roles: [],
    careerBreaks: [],
    education: [],
    projects: [],
    skills: [],
    certifications: [],
    languages: [],
    stories: [],
    goals: [],
    ...parts,
  };
}

/** The same shape, as the document a `base` is. Only its counts and `changed` read it. */
function stored(parts: Sent = {}): ProfileDocument {
  return sent(parts) as unknown as ProfileDocument;
}

function role(parts: Sent = {}): Sent {
  return {
    title: 'Senior Backend Engineer',
    organization: 'Premco',
    start: '2020-03',
    description: 'ran the payments platform',
    skills: [],
    results: [],
    projects: [],
    ...parts,
  };
}

/** A project, in whichever of its two homes a case puts it (vocabulary 3). */
function project(parts: Sent = {}): Sent {
  return {
    name: 'Ledger rewrite',
    start: '2021-01',
    description: 'moved settlement off the nightly batch',
    skills: [],
    results: [],
    ...parts,
  };
}

/**
 * A project with no date at all - the shape rule 7 hints about. Written out
 * rather than as `project({ start: undefined })`, because an own key holding
 * `undefined` is not the same document as one without the key, and JSON never
 * carries one.
 */
function undatedProject(parts: Sent = {}): Sent {
  return {
    name: 'Payments API',
    description: 'the public API',
    skills: [],
    results: [],
    ...parts,
  };
}

function put(document: Sent, options: Partial<PutDocumentInput> = {}): PutDocumentResult {
  return putDocument({ base: null, document, ...options });
}

/**
 * A document carrying a key JavaScript would otherwise keep for itself.
 *
 * An object literal's `__proto__` sets the prototype instead of becoming a
 * field, so a case written the obvious way would not test what it looks like it
 * tests. A tool call arrives as JSON, and `JSON.parse` makes the same name an
 * ordinary own key - which is the shape `stripUnknown` has to cope with (C796,
 * C797).
 */
function asJson(document: Sent): Sent {
  return JSON.parse(JSON.stringify(document)) as Sent;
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

describe('stripUnknown (vocabulary 4)', () => {
  it('C740 - #67 drops a field the document does not have and says it dropped it', () => {
    const answer = put(sent({ profileLabel: 'work' }));
    expect(answer.document).not.toHaveProperty('profileLabel');
    expect(answer.hints).toEqual(['profileLabel: not a field of the record - dropped']);
  });

  it('C741 - #67 names the whole path of a dropped field inside an item', () => {
    const answer = put(sent({ roles: [role(), role({ seniority: 'staff', tools: 'vim' })] }));
    expect(answer.hints).toEqual([
      'roles[1].seniority: not a field of the record - dropped',
      'roles[1].tools: not a field of the record - dropped',
    ]);
    expect(answer.document.roles[1]).not.toHaveProperty('seniority');
  });

  it('C848 - #67 drops a blank optional text as nothing said, and still refuses a blank required one', () => {
    // A model that writes `degree: ""` for a course with no qualification named
    // has said nothing, not written something wrong; losing the whole CV over an
    // empty string is decided-against 29's failure. Something that has to be
    // there is a different matter, and stays a refusal.
    const answer = put(sent({ education: [{ institution: 'Northern Data School', degree: '   ', start: '2022-09', description: '', skills: [] }] }));
    expect(answer.document.education[0]).not.toHaveProperty('degree');
    expect(answer.document.education[0]?.institution).toBe('Northern Data School');
    expect(answer.hints).not.toContain('education[0].degree: not a field of the record - dropped');

    expect(
      refusalOf(() => put(sent({ education: [{ institution: '  ', degree: 'MSc', start: '2022-09', description: '', skills: [] }] }))),
    ).toEqual({ parameter: 'education[0].institution', reason: 'blank' });
  });

  it('C742 - #67 keeps every field the schema does know about', () => {
    const full = role({
      employmentType: 'full_time',
      location: 'Warsaw, Poland',
      end: '2024-01-31',
      skills: ['Rust'],
      results: ['cut cloud cost by 20% (EUR 50k to 40k a year, 2023)'],
    });
    const answer = put(sent({ roles: [full] }));
    expect(answer.document.roles[0]).toEqual(full);
  });

  // The walkers reach a project in both of its homes because
  // `PROFILE_SCHEMA_ROOT` arrives with `$defs.project` inlined at each use site
  // (C824, C825). Unresolved, a `$ref` node carries no `type`, every walker
  // would fall through it, and this key would survive the strip only to be
  // refused whole by `additionalProperties: false` - the one thing this step
  // exists to prevent.
  it('C833 - #67 drops an unknown field inside a nested project, naming its path', () => {
    const answer = put(
      sent({ roles: [role({ projects: [project({ client: 'Acme' })] })] }),
    );
    expect(answer.hints).toEqual([
      'roles[0].projects[0].client: not a field of the record - dropped',
    ]);
    expect(answer.document.roles[0]?.projects[0]).not.toHaveProperty('client');
  });

  // With no item ids there is no diff, so a mis-nested subtree is otherwise one
  // quiet line: "dropped" alone reads like a stray key, and the person never
  // learns that four projects went with it (vocabulary 4).
  it('C829 - #67 says how much went with a dropped array or object', () => {
    const answer = put(
      sent({
        roles: [role({ manager: { name: 'Ada', email: 'ada@example.com' } })],
        education: [
          {
            institution: 'AGH',
            start: '2012',
            description: '',
            skills: [],
            projects: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
          },
        ],
      }),
    );
    expect(answer.hints).toEqual([
      'roles[0].manager: not a field of the record - dropped, 2 fields',
      'education[0].projects: not a field of the record - dropped, 3 items',
    ]);

    const one = put(
      sent({ roles: [role({ awards: ['Team of the year'], mentor: { name: 'Ada' } })] }),
    );
    expect(one.hints).toEqual([
      'roles[0].awards: not a field of the record - dropped, 1 item',
      'roles[0].mentor: not a field of the record - dropped, 1 field',
    ]);
  });

  // The schema is `JSON.parse` output and so is the document, so both carry
  // `Object.prototype`, and "is this a field of the document?" asked with
  // `properties[key]` answers yes for six names nobody put there. The write was
  // then refused whole by the schema - the exact thing this step exists to
  // prevent - and the refusal named the object rather than the key.
  it.each(['toString', 'constructor', 'hasOwnProperty', 'valueOf', 'isPrototypeOf'])(
    'C796 - #67 drops a field named %s like any other the document does not have',
    (key) => {
      const answer = put(asJson(sent({ roles: [{ ...role(), [key]: 'x' }] })));
      expect(answer.hints).toEqual([`roles[0].${key}: not a field of the record - dropped`]);
      expect(Object.hasOwn(answer.document.roles[0] as object, key)).toBe(false);
    },
  );

  it('C797 - #67 drops a field named __proto__ and says so, changing nothing else', () => {
    const answer = put(asJson(sent({ roles: [{ ...role(), ['__proto__']: { polluted: true } }] })));
    expect(answer.hints).toEqual([
      'roles[0].__proto__: not a field of the record - dropped, 1 field',
    ]);
    expect(Object.hasOwn(answer.document.roles[0] as object, '__proto__')).toBe(false);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});

describe('applyDefaults (vocabulary 4)', () => {
  const goal = {
    statement: 'lead a payments team',
    targetTitles: [],
    targetIndustries: [],
    workModes: [],
    locations: [],
  };

  it('C743 - #67 fills a goal status the write left out, which the schema requires', () => {
    const answer = put(sent({ goals: [goal] }));
    expect(answer.document.goals[0]?.status).toBe('active');
  });

  it('C744 - #67 leaves a status the write states alone', () => {
    const answer = put(sent({ goals: [{ ...goal, status: 'reached' }] }));
    expect(answer.document.goals[0]?.status).toBe('reached');
  });

  // An array left off an item says nothing about the item, so it is filled
  // rather than refused - the same leniency an unknown key gets, and for the
  // same reason: a whole CV is too much to lose over a key the model omitted.
  // The nine top-level sections are the exception (C758): leaving `roles` off
  // would silently delete a career, which decided against 4 forbids.
  it('C828 - #67 fills an array the write left out, at every depth below the sections', () => {
    const answer = put(
      sent({
        roles: [
          {
            title: 'Senior Backend Engineer',
            organization: 'Premco',
            start: '2020-03',
            description: 'ran the payments platform',
            projects: [{ name: 'Ledger rewrite', start: '2021-01', description: '' }],
          },
        ],
        education: [{ institution: 'AGH', start: '2012', description: '' }],
        certifications: [{ name: 'AWS Certified Developer', issued: '2022' }],
        goals: [{ statement: 'lead a payments team', horizon: '2027' }],
      }),
    );

    expect(answer.document.roles[0]).toEqual({
      title: 'Senior Backend Engineer',
      organization: 'Premco',
      start: '2020-03',
      description: 'ran the payments platform',
      skills: [],
      results: [],
      projects: [{ name: 'Ledger rewrite', start: '2021-01', description: '', skills: [], results: [] }],
    });
    expect(answer.document.education[0]?.skills).toEqual([]);
    expect(answer.document.certifications[0]?.skills).toEqual([]);
    expect(answer.document.goals[0]).toEqual({
      statement: 'lead a payments team',
      targetTitles: [],
      targetIndustries: [],
      workModes: [],
      locations: [],
      horizon: '2027',
      status: 'active',
    });
    expect(answer.hints).toEqual([]);
  });
});

describe('validateDocument (vocabulary 4 and 8)', () => {
  it('C758 - #67 refuses a document missing a top-level section, naming it', () => {
    const whole = sent();
    delete whole['careerBreaks'];
    expect(refusalOf(() => put(whole))).toEqual({ parameter: 'careerBreaks', reason: 'missing' });
  });

  it('C759 - #67 names the deepest path that failed, in the spelling a caller writes', () => {
    const whole = sent({ roles: [role(), role(), role({ start: '2020-13' })] });
    delete whole['languages'];
    expect(refusalOf(() => put(whole))).toEqual({
      parameter: 'roles[2].start',
      reason: 'not a partial date',
    });
  });

  it('C760 - #67 refuses a date the calendar does not have, which the pattern cannot see', () => {
    expect(refusalOf(() => put(sent({ roles: [role({ start: '2019-02-31' })] })))).toEqual({
      parameter: 'roles[0].start',
      reason: 'not a real calendar date',
    });
  });

  // A required text is only refused when blank: what a value means is the
  // assistant's to judge, and an organisation may be called "Unknown".
  it.each(['Unknown', 'inconnu', 'n/a', 'TBD', '-'])(
    'C1100 - #91 stores %s where a required text belongs, as sent',
    (value) => {
      const answer = put(sent({ roles: [role({ organization: value })] }));
      expect(answer.document.roles[0]?.organization).toBe(value);
    },
  );

  it('C762 - #67 refuses a required text that is blank after trimming', () => {
    expect(refusalOf(() => put(sent({ roles: [role({ organization: '   ' })] })))).toEqual({
      parameter: 'roles[0].organization',
      reason: 'blank',
    });
  });

  it('C763 - #67 never refuses the headline or the summary, blank or not', () => {
    const answer = put(sent({ header: { headline: '', summary: '' } }));
    expect(answer.document.header).toEqual({ headline: '', summary: '' });
    const placeholder = put(sent({ header: { headline: 'n/a', summary: 'tbd' } }));
    expect(placeholder.document.header).toEqual({ headline: 'n/a', summary: 'tbd' });
    expect(placeholder.hints).toEqual([]);
  });

  it('C764 - #67 says which values an enum allows', () => {
    expect(refusalOf(() => put(sent({ roles: [role({ employmentType: 'permanent' })] })))).toEqual({
      parameter: 'roles[0].employmentType',
      reason:
        'not one of full_time, part_time, contract, freelance, internship, self_employed, volunteer, temporary, apprenticeship',
    });
  });

  it('C837 - #67 refuses a url that is not a whole http or https address', () => {
    expect(refusalOf(() => put(sent({ projects: [project({ url: 'example.com/ledger' })] })))).toEqual({
      parameter: 'projects[0].url',
      reason: 'not a whole http or https address',
    });
    expect(
      refusalOf(() =>
        put(sent({ certifications: [{ name: 'AWS', skills: [], url: 'ftp://aws.example' }] })),
      ),
    ).toEqual({ parameter: 'certifications[0].url', reason: 'not a whole http or https address' });
  });

  // A skill name nested on a role, a course or a certification is a required
  // text. The refusal names the path the caller wrote, not the canonical list:
  // until the containment pass a blank was appended to `skills` first and
  // refused at `skills[0].name`, an entry their document did not contain.
  it('C803 - #67 refuses a blank skill name at the path that named it', () => {
    const blank = { reason: 'blank' };
    expect(refusalOf(() => put(sent({ roles: [role({ skills: ['  '] })] })))).toEqual({
      parameter: 'roles[0].skills[0]',
      ...blank,
    });
    expect(
      refusalOf(() => put(sent({ certifications: [{ name: 'AWS Certified Developer', skills: [' '] }] }))),
    ).toEqual({ parameter: 'certifications[0].skills[0]', ...blank });
    expect(
      refusalOf(() =>
        put(sent({ education: [{ institution: 'AGH', start: '2012', description: '', skills: ['   '] }] })),
      ),
    ).toEqual({ parameter: 'education[0].skills[0]', ...blank });
  });

  it('C1101 - #91 stores a nested skill name and a nested project name as sent', () => {
    const answer = put(
      sent({
        roles: [role({ skills: ['unknown'], projects: [project({ name: 'tbd' })] })],
        certifications: [{ name: 'AWS Certified Developer', skills: ['n/a'] }],
      }),
    );
    expect(answer.document.roles[0]?.projects[0]?.name).toBe('tbd');
    expect(answer.document.roles[0]?.skills).toEqual(['unknown']);
    expect(answer.document.certifications[0]?.skills).toEqual(['n/a']);
  });

  // Called on its own, because `putDocument` drops an unknown field before this
  // ever sees it (C740). The keyword still has to name the key: a reason that
  // says "not a field of the record" over a path that names the object leaves
  // the caller to guess which of seven keys to take out.
  it('C802 - #67 names the field an object should not have, not the object', () => {
    const whole = sent({ roles: [{ ...role(), seniority: 'staff' }] });
    expect(refusalOf(() => validateDocument(whole))).toEqual({
      parameter: 'roles[0].seniority',
      reason: 'not a field of the record',
    });
  });
});

// The two cases that stand where `resolveReferences` stood. They look like
// C762 and C760 one level down, and that is the point: they are what proves
// phase A's `$ref` resolution reached `validateDocument`'s walk and not only
// the canonicaliser. With an unresolved `$ref` the project node has no `type`,
// `checkTexts` falls straight through it, and a blank name inside a role would
// be stored (AC2.1).
describe('containment (vocabulary 3)', () => {
  it('C830 - #67 refuses a blank name inside a nested project, at the deepest path', () => {
    expect(
      refusalOf(() => put(sent({ roles: [role({ projects: [project({ name: '   ' })] })] }))),
    ).toEqual({ parameter: 'roles[0].projects[0].name', reason: 'blank' });
  });

  it('C831 - #67 refuses a bad start inside a nested project, at the deepest path', () => {
    expect(
      refusalOf(() => put(sent({ roles: [role({ projects: [project({ start: '2020-13' })] })] }))),
    ).toEqual({ parameter: 'roles[0].projects[0].start', reason: 'not a partial date' });

    expect(
      refusalOf(() =>
        put(sent({ roles: [role({ projects: [project({ start: '2019-02-31' })] })] })),
      ),
    ).toEqual({ parameter: 'roles[0].projects[0].start', reason: 'not a real calendar date' });
  });

  // One shape, two homes: a project moves between them without being rewritten,
  // and canonical JSON is where that has to be visible. `$defs.project` is
  // inlined at both use sites with its own key order, so the same project
  // written in any order weighs the same and reads the same wherever it sits -
  // which is what `sizeCheck` and `list_career_versions`' `bytes` both rest on.
  it('C834 - #67 gives a nested project and a standalone one the same canonical bytes', () => {
    const inOrder = {
      name: 'Ledger rewrite',
      organization: 'Premco',
      start: '2021-01',
      end: '2021-11',
      description: 'moved settlement off the nightly batch',
      url: 'https://example.com/ledger',
      skills: ['PostgreSQL'],
      results: ['settlement in 4 minutes, from 6 hours'],
    };
    const scrambled = {
      results: inOrder.results,
      skills: inOrder.skills,
      url: inOrder.url,
      description: inOrder.description,
      end: inOrder.end,
      start: inOrder.start,
      organization: inOrder.organization,
      name: inOrder.name,
    };

    const answer = put(sent({ roles: [role({ projects: [scrambled] })], projects: [scrambled] }));
    const line = canonicalJson(answer.document);
    const fragment = JSON.stringify(inOrder);

    expect(line.split(fragment).length - 1).toBe(2);
    expect(line).not.toContain(JSON.stringify(scrambled));
  });
});

describe('sizeCheck (constraint 2)', () => {
  it('C768 - #67 caps a document at 256 KB, an eighth of the row it is stored in', () => {
    expect(DOCUMENT_BYTE_LIMIT).toBe(262144);
  });

  // The mirror of C769, which is the half of the boundary a wrong comparison
  // still passes: a document of exactly the cap fits.
  it('C805 - #67 stores a document of exactly the cap', () => {
    const shell = sent({ header: { headline: 'H', summary: '' }, roles: [role()] });
    const room = DOCUMENT_BYTE_LIMIT - canonicalBytes(put(shell).document);
    const answer = put(
      sent({ header: { headline: 'H', summary: 'y'.repeat(room) }, roles: [role()] }),
    );
    expect(canonicalBytes(answer.document)).toBe(DOCUMENT_BYTE_LIMIT);
  });

  it('C769 - #67 refuses a document over the cap, naming the size and the cap', () => {
    const refusal = refusalOf(() =>
      put(sent({ roles: [role({ description: 'x'.repeat(DOCUMENT_BYTE_LIMIT) })] })),
    );
    expect(refusal.parameter).toBe('record');
    expect(refusal.reason).toMatch(
      /^2\d{5} bytes of JSON, over the 262144-byte limit; take some of the text out and send it again$/,
    );
  });
});

describe('sectionCounts (vocabulary 7)', () => {
  // With no ids there is no diff, and this is the one check that needs none: a
  // role the model dropped while re-emitting the whole document is visible to
  // the person in the same turn.
  it('C835 - #67 counts every section against the document it replaces', () => {
    const base = stored({
      roles: [role({ projects: [project(), project({ name: 'Payments API' })] })],
      education: [{ institution: 'AGH', start: '2012', description: '', skills: [] }],
      projects: [project({ name: 'pgstatsmon' })],
      skills: ['PostgreSQL', 'Rust'],
    });
    const answer = put(
      sent({
        roles: [role({ projects: [project()] })],
        projects: [project({ name: 'pgstatsmon' }), project({ name: 'dotfiles' })],
        skills: ['PostgreSQL'],
      }),
      { base },
    );

    expect(answer.counts).toEqual({
      roles: { count: 1, was: 1 },
      careerBreaks: { count: 0, was: 0 },
      education: { count: 0, was: 1 },
      projects: { nested: 1, standalone: 2, was: { nested: 2, standalone: 1 } },
      skills: { count: 1, was: 2 },
      certifications: { count: 0, was: 0 },
      languages: { count: 0, was: 0 },
      stories: { count: 0, was: 0 },
      goals: { count: 0, was: 0 },
      comments: { count: 0, was: 0 },
    });
    // The schema file's section order, so the answer reads top to bottom the
    // way the document does.
    expect(Object.keys(answer.counts)).toEqual([
      'roles',
      'careerBreaks',
      'education',
      'projects',
      'skills',
      'certifications',
      'languages',
      'stories',
      'goals',
      'comments',
    ]);
  });

  // `was` is absent rather than zero on a never-written store: "nothing was
  // there" and "four were there" are different sentences, and a zero would read
  // as the second.
  it('C836 - #67 leaves was out on a store that has never been written', () => {
    const answer = put(sent({ roles: [role({ projects: [project()] })] }));
    expect(answer.counts).toEqual({
      roles: { count: 1 },
      careerBreaks: { count: 0 },
      education: { count: 0 },
      projects: { nested: 1, standalone: 0 },
      skills: { count: 0 },
      certifications: { count: 0 },
      languages: { count: 0 },
      stories: { count: 0 },
      goals: { count: 0 },
      comments: { count: 0 },
    });
  });
});

describe('changed (#317)', () => {
  // Counts alone miss an item edited in place: the record keeps its size.
  it('C1193 - #317 names each part a write changed, with its new, edited or removed items, and nothing it left as it was', () => {
    const base = stored({
      roles: [role(), role({ organization: 'Acme' })],
      skills: ['PostgreSQL', 'Rust'],
      comments: [comment({ note: 'First.' }), comment({ note: 'Second.' })],
    });
    const answer = put(
      sent({
        header: { headline: 'Staff engineer, payments', summary: 'Ten years on payments.' },
        roles: [role({ organization: 'Acme' }), role({ results: ['cut settlement time'] })],
        skills: ['Rust', 'PostgreSQL'],
        comments: [
          { date: '2026-09-01', note: 'First.', about: 'the title of the 2020 role at Premco' },
          comment({ note: 'Second. And more.' }),
          comment({ note: 'Third.' }),
          comment({ note: 'Fourth.' }),
        ],
        lastCheckIn: '2026-10-02',
      }),
      { base },
    );

    expect(answer.changed).toEqual({ header: 1, roles: 1, comments: 3, lastCheckIn: 1 });
    expect(answer.counts.comments).toEqual({ count: 4, was: 2 });

    const same = sent({ comments: [comment()] });
    expect(put(same, { base: stored(same) }).changed).toEqual({});
    expect(put(sent(), { base: stored({ comments: [comment(), comment({ note: 'Second.' })] }) }).changed).toEqual({
      comments: 2,
    });
  });

  it('C1194 - #317 on a never-written store counts every item and header field it stores', () => {
    const answer = put(sent({ roles: [role()], skills: ['Rust'] }));
    expect(answer.changed).toEqual({ header: 2, roles: 1, skills: 1 });
  });
});

describe('collectHints (vocabulary 7)', () => {
  it('C771 - #67 #89 hints a blank headline and refuses nothing about it', () => {
    const answer = put(sent({ header: { headline: '  ', summary: 'Ten years on payments.' } }));
    expect(answer.hints).toEqual(['header.headline: blank']);
  });

  it('C772 - #67 #89 hints a project, a certification and a goal carrying no date at all', () => {
    const answer = put(
      sent({
        projects: [project(), undatedProject()],
        certifications: [{ name: 'AWS Certified Solutions Architect - Associate', skills: [] }],
        goals: [
          {
            statement: 'lead a payments team',
            targetTitles: [],
            targetIndustries: [],
            workModes: [],
            locations: [],
            horizon: '2027',
          },
          {
            statement: 'speak at a conference',
            targetTitles: [],
            targetIndustries: [],
            workModes: [],
            locations: [],
          },
        ],
      }),
    );
    expect(answer.hints).toEqual([
      'projects[1]: no date',
      'certifications[0]: no date',
      'goals[1]: no date',
    ]);
  });

  // The other three of rule 7's six kinds, plus the nested home of the fourth.
  it('C838 - #67 #89 hints a role, a career break, a course and a nested project with no date', () => {
    const answer = put(
      sent({
        roles: [
          {
            title: 'Senior Backend Engineer',
            organization: 'Premco',
            description: 'ran the payments platform',
            skills: [],
            results: [],
            projects: [undatedProject({ name: 'Ledger rewrite' })],
          },
        ],
        careerBreaks: [{ type: 'travel', description: 'six months away' }],
        education: [{ institution: 'AGH', description: '', skills: [] }],
      }),
    );
    expect(answer.hints).toEqual([
      'roles[0]: no date',
      'roles[0].projects[0]: no date',
      'careerBreaks[0]: no date',
      'education[0]: no date',
    ]);
  });

  it('C1263 - #568 a role whose skills lack ones its projects name gets no hint', () => {
    const answer = put(
      sent({ roles: [role({ skills: ['Go'], projects: [project({ skills: ['Go', 'Kafka'] })] })] }),
    );
    expect(answer.hints).toEqual([]);
  });

  it('C773 - #67 says nothing when there is nothing to say', () => {
    const answer = put(sent({ roles: [role({ results: ['revenue 1.5x in 18 months'] })] }));
    expect(answer.hints).toEqual([]);
  });

  it('C774 - #67 #89 puts what it did to the document first, then the blank headline, then the items with no date', () => {
    const answer = put(
      sent({
        header: { headline: '', summary: '' },
        roles: [role({ seniority: 'staff', skills: ['Rust'], results: ['made it faster'] })],
        projects: [undatedProject({ name: 'Ledger rewrite' })],
      }),
    );
    expect(answer.hints).toEqual([
      'roles[0].seniority: not a field of the record - dropped',
      'header.headline: blank',
      'projects[0]: no date',
    ]);
  });

  // What a write can say is what happened to the document and what its fields
  // hold, never what to ask: a result's words are not read at all.
  it("C962 - #89 the write's hints are bare facts: a dropped field, a blank headline, an item with no date", () => {
    const answer = put(
      sent({
        header: { headline: ' ', summary: '', nickname: 'Pete' },
        roles: [
          {
            title: 'Senior Backend Engineer',
            organization: 'Premco',
            description: 'ran the payments platform',
            skills: [],
            results: ['made settlement much faster'],
            projects: [undatedProject({ results: ['a lot fewer pages'] })],
          },
        ],
        careerBreaks: [{ type: 'travel', description: 'six months away' }],
        education: [{ institution: 'AGH', description: '', skills: [] }],
        projects: [undatedProject({ name: 'pgstatsmon', results: ['a few stars'] })],
        certifications: [{ name: 'AWS Certified Solutions Architect - Associate', skills: [] }],
        goals: [
          {
            statement: 'lead a payments team',
            targetTitles: [],
            targetIndustries: [],
            workModes: [],
            locations: [],
          },
        ],
      }),
    );
    expect(answer.hints).toEqual([
      'header.nickname: not a field of the record - dropped',
      'header.headline: blank',
      'roles[0]: no date',
      'roles[0].projects[0]: no date',
      'careerBreaks[0]: no date',
      'education[0]: no date',
      'projects[0]: no date',
      'certifications[0]: no date',
      'goals[0]: no date',
    ]);
    expect(answer.hints.filter((one) => one.includes(' - ask'))).toEqual([]);
    expect(answer.hints.filter((one) => one.includes('results'))).toEqual([]);
  });
});

describe('putDocument end to end [story:R2]', () => {
  it('C775 - #67 stores every array in the order it was sent and never sorts one', () => {
    const roles = [
      role({ organization: 'Acme', start: '2024-02' }),
      role({
        organization: 'Premco',
        start: '2020-03',
        projects: [project({ name: 'Ledger rewrite' }), project({ name: 'Payments API' })],
      }),
      role({ organization: 'Initech', start: '2016-01' }),
    ];
    const answer = put(sent({ roles, skills: ['Rust', 'PostgreSQL'] }));
    expect(answer.document.roles.map((one) => one.organization)).toEqual([
      'Acme',
      'Premco',
      'Initech',
    ]);
    expect(answer.document.roles[1]?.projects.map((one) => one.name)).toEqual([
      'Ledger rewrite',
      'Payments API',
    ]);
    expect(answer.document.skills).toEqual(['Rust', 'PostgreSQL']);
    expect(canonicalJson(answer.document)).toContain('"organization":"Acme"');
  });

  it('C776 - #67 leaves the document it was handed exactly as it found it', () => {
    const document = sent({
      roles: [role({ skills: ['Rust'], seniority: 'staff', projects: [project()] })],
    });
    const before = structuredClone(document);
    put(document);
    expect(document).toEqual(before);
  });

  it('C777 - #67 #317 returns a document the schema accepts, whatever the write left out', () => {
    const answer = put(
      sent({
        roles: [role({ skills: ['Rust'], projects: [{ name: 'Ledger rewrite', description: '' }] })],
        goals: [
          {
            statement: 'lead a payments team',
            targetTitles: ['Engineering Manager'],
            targetIndustries: ['fintech'],
            workModes: ['hybrid'],
            locations: ['Warsaw'],
          },
        ],
      }),
    );
    expect(validateProfileDocument(answer.document)).toBe(true);
    expect(Object.keys(answer)).toEqual(['document', 'hints', 'counts', 'changed', 'empty']);
  });

  // Facts for the review before an onboarding save: what each entry lacks, by the schema alone.
  it('C1223 - #422 lists each entry\'s empty fields by path, nested projects too, and leaves out a full entry', () => {
    const answer = put(
      sent({
        roles: [
          role({
            employmentType: 'full_time',
            location: 'Warsaw',
            end: '2024-06',
            skills: ['Rust'],
            results: ['cut settlement time from 6 hours to 40 minutes'],
            projects: [project({ description: ' ', results: [{ result: 'p99 under 200 ms', whose: 'team', gaps: [] }] })],
          }),
        ],
        certifications: [{ name: 'AWS Certified Developer', issued: '2022-05', skills: [] }],
        languages: [{ name: 'Polish', proficiency: 'native_or_bilingual', level: 'C2' }],
      }),
    );
    expect(answer.empty).toEqual({
      'roles[0].projects[0]': ['organization', 'end', 'description', 'url', 'skills'],
      'certifications[0]': ['issuer', 'expires', 'identifier', 'url', 'skills'],
    });
  });
});

// --- record comments (#84, #247) ------------------------------------------------

/** One record comment. */
function comment(parts: Sent = {}): Sent {
  return {
    about: 'the title of the 2020 role at Premco',
    note: 'CV 2021 says Backend Engineer, LinkedIn says Senior Backend Engineer; they confirmed Backend Engineer.',
    date: '2026-09-01',
    ...parts,
  };
}

describe('comments (#84, #247)', () => {
  it('C934 - #84 #247 comments is optional and checked like every other section', () => {
    // Absent stays absent: a document without the section is stored as it was.
    const plain = put(sent({ roles: [role()] }));
    expect(plain.document).not.toHaveProperty('comments');
    expect(validateProfileDocument(plain.document)).toBe(true);

    // The date is optional.
    const bare = put(sent({ roles: [role()], comments: [{ about: 'x', note: 'y' }] }));
    expect(bare.document.comments?.[0]).toEqual({ about: 'x', note: 'y' });

    expect(refusalOf(() => put(sent({ comments: [comment({ note: '  ' })] })))).toEqual({
      parameter: 'comments[0].note',
      reason: 'blank',
    });
    expect(refusalOf(() => put(sent({ comments: [comment({ about: '  ' })] })))).toEqual({
      parameter: 'comments[0].about',
      reason: 'blank',
    });
    expect(refusalOf(() => put(sent({ comments: [comment({ date: '2026-02-30' })] })))).toEqual({
      parameter: 'comments[0].date',
      reason: 'not a real calendar date',
    });
    expect(refusalOf(() => put(sent({ comments: [comment({ date: 'yesterday' })] })))).toEqual({
      parameter: 'comments[0].date',
      reason: 'not a partial date',
    });

    // A schema 6 export without the section restores.
    const file = { tenantId: 't', exportedAt: '2026-09-01T00:00:00.000Z', schemaVersion: 6, document: sent({ roles: [role()] }) };
    const restored = put(restoreDocument(file) as Sent);
    expect(restored.document).not.toHaveProperty('comments');
    expect(restored.counts.comments).toEqual({ count: 0 });
  });

  // What a note says, whether it matches the record and whether it is still
  // true: all of it is the assistant's to check, and none of it is read here.
  it('C960 - #89 #247 putDocument stores comments as sent and answers with no hint about them', () => {
    const document = sent({
      roles: [role({ results: ['settlement under an hour'] })],
      comments: [
        comment(),
        comment({ about: 'settlement time', note: 'CV 2019 says 35 minutes, CV 2024 says under an hour; the record holds under an hour.' }),
        { about: 'the whole record', note: 'Contract work through 2018 is left out on purpose.' },
        // A note about a fact the record does not hold.
        comment({ about: 'branches', note: 'Deployed at 5 branches.' }),
      ],
    });
    const before = structuredClone(document);
    const answer = put(document, { base: stored({ roles: [role()] }) });
    expect(answer.document).toEqual(document);
    expect(answer.hints).toEqual([]);
    expect(answer.counts.comments).toEqual({ count: 4, was: 0 });
    expect(document).toEqual(before);
    expect(put(document).counts.comments).toEqual({ count: 4 });
  });

  it('C961 - #89 #247 comments are plain data: counts say they shrank, a date is stored as sent', () => {
    // Left out of a whole-document write, the comments are gone, and the counts
    // are what say so.
    const base = stored({ roles: [role()], comments: [comment(), comment({ about: 'another' })] });
    const shrunk = put(sent({ roles: [role()] }), { base });
    expect(shrunk.counts.comments).toEqual({ count: 0, was: 2 });
    expect(shrunk.hints.filter((one) => one.startsWith('comments'))).toEqual([]);
    const kept = put(sent({ roles: [role()], comments: [comment(), comment({ about: 'another' })] }), { base });
    expect(kept.counts.comments).toEqual({ count: 2, was: 2 });
    expect(put(sent({ roles: [role()], comments: [comment()] })).counts.comments).toEqual({ count: 1 });

    // A date is the assistant's to write: none is added, none is taken away.
    const dates = put(
      sent({
        roles: [role()],
        comments: [{ about: 'sent without a date', note: 'x' }, comment({ about: 'sent with a date', date: '2026-09-01' })],
      }),
      { base: stored({ comments: [comment({ date: '2026-08-15' })] }) },
    );
    expect(dates.document.comments?.[0]).not.toHaveProperty('date');
    expect(dates.document.comments?.[1]?.date).toBe('2026-09-01');
    expect(dates.hints).toEqual([]);
  });
});

// #85. A result is a line of text or a result object - result, whose,
// contribution, gaps - and the write treats the object like every other
// object: stripped, defaulted, validated and text-checked, the branch picked by
// the value's JSON type alone. Whether a result has a baseline, is a team's or
// repeats another is the assistant's to judge; nothing here reads what a result says.
describe('a result object (#85)', () => {
  const team = { result: 'stock errors down from 3% to 1%', whose: 'team', contribution: 'wrote the release checklist', gaps: ['no_own_part'] };
  const theirs = { result: 'month-end close takes about 3 days', whose: 'theirs' };

  it('C987 - #85 a result is a line of text or a result object - result, whose, contribution, gaps - in a role and in both homes of a project, and a document of lines alone is stored exactly as before', () => {
    const results = ['cut invoice errors from 40 to 12 a month', team, theirs];
    const document = sent({
      roles: [role({ results, projects: [project({ results })] })],
      projects: [project({ results })],
    });
    const answer = put(document);
    const filled = ['cut invoice errors from 40 to 12 a month', team, { ...theirs, gaps: [] }];
    expect(answer.document.roles[0]?.results).toEqual(filled);
    expect(answer.document.roles[0]?.projects[0]?.results).toEqual(filled);
    expect(answer.document.projects[0]?.results).toEqual(filled);
    expect(answer.hints).toEqual([]);
    expect(validateProfileDocument(answer.document)).toBe(true);

    const lines = sent({
      roles: [role({ results: ['cut cloud cost by 20%'], projects: [project({ results: ['revenue 1.5x in 18 months'] })] })],
      projects: [project({ results: ['team velocity up 15% over two quarters'] })],
    });
    expect(put(lines).document).toEqual(lines);
  });

  it('C988 - #85 a result object sent without gaps gets [], a field it does not have is dropped and named by its path, and a blank contribution is dropped', () => {
    const extra = { ...theirs, baseline: '5 days' };
    const answer = put(
      sent({
        roles: [role({ results: ['a line', extra], projects: [project({ results: [extra] })] })],
        projects: [project({ results: [{ ...team, contribution: '   ' }, extra] })],
      }),
    );
    expect(answer.hints).toEqual([
      'roles[0].results[1].baseline: not a field of the record - dropped',
      'roles[0].projects[0].results[0].baseline: not a field of the record - dropped',
      'projects[0].results[1].baseline: not a field of the record - dropped',
    ]);
    expect(answer.document.roles[0]?.results[1]).toEqual({ ...theirs, gaps: [] });
    expect(answer.document.roles[0]?.projects[0]?.results[0]).toEqual({ ...theirs, gaps: [] });
    expect(answer.document.projects[0]?.results[0]).toEqual({ result: team.result, whose: 'team', gaps: ['no_own_part'] });
  });

  it('C989 - #85 a result that does not fit is refused at its deepest path', () => {
    const at = (result: unknown) => refusalOf(() => put(sent({ roles: [role({ results: [result] })] })));
    expect(at({ whose: 'team', gaps: [] })).toEqual({ parameter: 'roles[0].results[0].result', reason: 'missing' });
    expect(at({ result: 'x', gaps: [] })).toEqual({ parameter: 'roles[0].results[0].whose', reason: 'missing' });
    expect(at({ ...team, whose: 'mine' })).toEqual({
      parameter: 'roles[0].results[0].whose',
      reason: 'not one of theirs, team',
    });
    expect(at({ ...theirs, gaps: ['no_period'] })).toEqual({
      parameter: 'roles[0].results[0].gaps[0]',
      reason: 'not one of no_baseline, no_own_part, no_date',
    });
    expect(at({ ...theirs, result: '  ' })).toEqual({ parameter: 'roles[0].results[0].result', reason: 'blank' });
    expect(at(42)).toEqual({ parameter: 'roles[0].results[0]', reason: 'not a line of text or an object' });
    expect(at(['a line'])).toEqual({ parameter: 'roles[0].results[0]', reason: 'not a line of text or an object' });
    expect(at(null)).toEqual({ parameter: 'roles[0].results[0]', reason: 'not a line of text or an object' });
    expect(at('  ')).toEqual({ parameter: 'roles[0].results[0]', reason: 'blank' });
    expect(
      refusalOf(() => put(sent({ projects: [project({ results: [{ ...theirs, whose: 'mine' }] })] }))),
    ).toEqual({ parameter: 'projects[0].results[0].whose', reason: 'not one of theirs, team' });
  });

  it("C990 - #85 the write reads no result's text: wording, a near-duplicate or a \"we\" changes no hint, no count and no field", () => {
    const worded = [
      ['we moved to weekly releases'],
      ['releases now weekly'],
      ['releases went from monthly to weekly'],
      ['releases went from monthly to weekly', 'releases went from monthly to weekly.'],
    ];
    const answers = worded.map((results) => put(sent({ roles: [role({ results })] }), { base: stored({ roles: [role()] }) }));
    for (const [i, answer] of answers.entries()) {
      expect(answer.hints).toEqual([]);
      expect(answer.document.roles[0]?.results).toEqual(worded[i]);
      expect(answer.counts).toEqual({ ...answers[0]?.counts });
    }

    // An object the assistant marked theirs stays theirs whatever it says, and
    // no gap is added to one that states none.
    const we = { result: 'we cut the review queue from 9 days to 2', whose: 'theirs', gaps: [] };
    const bare = { result: 'review queue at 2 days', whose: 'team', gaps: [] };
    const answer = put(sent({ roles: [role({ results: [we, bare] })] }));
    expect(answer.document.roles[0]?.results).toEqual([we, bare]);
    expect(answer.hints).toEqual([]);
  });

  it('C1107 - #236 a result whose date is not known is stored with the gap no_date, beside the others', () => {
    const undated = { result: 'onboarding time down to 12 days', whose: 'theirs', gaps: ['no_date'] };
    const both = { result: 'support backlog cleared', whose: 'team', gaps: ['no_own_part', 'no_date'] };
    const answer = put(sent({ roles: [role({ results: [undated], projects: [project({ results: [both] })] })], projects: [project({ results: [undated] })] }));
    expect(answer.document.roles[0]?.results).toEqual([undated]);
    expect(answer.document.roles[0]?.projects[0]?.results).toEqual([both]);
    expect(answer.document.projects[0]?.results).toEqual([undated]);
    expect(answer.hints).toEqual([]);
    expect(validateProfileDocument(answer.document)).toBe(true);
  });

  it('C1097 - #179 lastCheckIn is optional, stored as sent and calendar-checked', () => {
    expect(put(sent()).document).not.toHaveProperty('lastCheckIn');
    expect(put(sent({ lastCheckIn: '2026-09-25' })).document.lastCheckIn).toBe('2026-09-25');
    expect(refusalOf(() => put(sent({ lastCheckIn: '2026-02-30' })))).toEqual({
      parameter: 'lastCheckIn',
      reason: 'not a real calendar date',
    });
  });
});


describe('#266 the record holds only what was told', () => {
  it('C1183 - #266 a story needs only its title: one told in part is stored with the parts told and nothing else', () => {
    const titled = { title: 'The weekend cut-over' };
    const partly = { title: 'The audit we passed', result: 'No findings.' };
    const answer = put(sent({ stories: [titled, partly] }));
    expect(answer.document.stories).toEqual([titled, partly]);
    expect(answer.hints).toEqual([]);
    expect(refusalOf(() => put(sent({ stories: [{ situation: 'x' }] })))).toEqual({
      parameter: 'stories[0].title',
      reason: 'missing',
    });
  });

  it('C1185 - #274 every optional field in the schema, $defs included, says when it is absent', () => {
    const silent: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${path}[${index}]`));
      if (!node || typeof node !== 'object') return;
      const { properties, required = [] } = node as {
        properties?: Record<string, { description?: string }>;
        required?: string[];
      };
      for (const [key, field] of Object.entries(properties ?? {})) {
        if (!required.includes(key) && !/\babsent\b/i.test(field.description ?? '')) silent.push(`${path}.${key}`);
      }
      for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
    };
    walk(PROFILE_SCHEMA, '');
    expect(silent).toEqual([]);
  });
});

describe('#303 a field description says what its own field holds', () => {
  it('C1192 - #303 no field description says what goes in, or what is held by, another field of its object', () => {
    const crossing: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${path}[${index}]`));
      if (!node || typeof node !== 'object') return;
      const properties = (node as { properties?: Record<string, { description?: string; items?: unknown }> })
        .properties;
      for (const [key, field] of Object.entries(properties ?? {})) {
        const texts = [field.description, (field.items as { description?: string } | undefined)?.description];
        for (const sibling of Object.keys(properties ?? {}).filter((name) => name !== key)) {
          const assigns = new RegExp(`\\bin (the )?${sibling}\\b|\\b${sibling} (then )?holds?\\b`);
          if (texts.some((text) => text && assigns.test(text))) crossing.push(`${path}.${key} -> ${sibling}`);
        }
      }
      for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
    };
    walk(PROFILE_SCHEMA, '');
    expect(crossing).toEqual([]);
  });
});

describe('#337 each goal holds what they gave for it', () => {
  const goal = (
    PROFILE_SCHEMA as {
      properties: {
        goals: { items: { description: string; properties: { horizon: { description: string } } } };
      };
    }
  ).properties.goals.items;

  it('C1205 - #337 a goal holds only the targets and dates they give for that goal', () => {
    expect(goal.description).toMatch(/only the titles, industries, ways of working, places and dates they give for this goal/);
  });

  it('C1216 - #397 each direction they name or weigh is a goal of its own', () => {
    const goals = (PROFILE_SCHEMA as { properties: { goals: { description: string } } }).properties.goals;
    expect(goals.description).toMatch(/one entry per direction they name or weigh/);
  });

  it('C1206 - #337 a horizon is a date they name, never one counted from a span', () => {
    expect(goal.properties.horizon.description).toMatch(/a calendar date they name/);
    expect(goal.properties.horizon.description).toMatch(/counted from a span/);
  });
});

describe('#407 each skill sits on every entry that names it', () => {
  type Described = { description: string };
  const schema = PROFILE_SCHEMA as {
    properties: {
      skills: Described;
      roles: { items: { properties: { skills: Described } } };
      education: { items: { properties: { skills: Described } } };
      certifications: { items: { properties: { skills: Described } } };
    };
    $defs: { project: { properties: { skills: Described } } };
  };

  it('C1219 - #407 an entry holds every listed skill its name or lines name, and the list every skill an entry names', () => {
    for (const field of [
      schema.properties.roles.items.properties.skills,
      schema.properties.education.items.properties.skills,
      schema.properties.certifications.items.properties.skills,
      schema.$defs.project.properties.skills,
    ]) {
      expect(field.description).toMatch(
        /^Each skill from the top-level list that this \w+'s (title|name) or a source's lines about /,
      );
    }
    expect(schema.properties.skills.description).toMatch(
      /each one a role, project, course or certification names that no listed one covers/,
    );
  });

  it('C1220 - #412 #362 an entry holds every listed skill whose work its name or lines describe, in other words than the list, said once', () => {
    expect(schema.properties.skills.description).toMatch(/shows a skill when what it describes is that skill or part of it, whatever its words/);
    for (const field of [
      schema.properties.roles.items.properties.skills,
      schema.properties.education.items.properties.skills,
      schema.properties.certifications.items.properties.skills,
      schema.$defs.project.properties.skills,
    ]) {
      expect(field.description).toMatch(/ show; empty when none does\.$/);
      expect(field.description).not.toMatch(/whatever its words/);
    }
  });

  it("C1264 - #568 a role's skills are only those its title or its own lines show, not its projects'", () => {
    const description = schema.properties.roles.items.properties.skills.description;
    expect(description).toMatch(/this role's title or a source's lines about the role itself, not its projects, show/);
    expect(description).not.toMatch(/included/);
  });
});
