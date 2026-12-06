import { describe, expect, it } from 'vitest';
import { canonicalBytes, canonicalJson, PROFILE_SCHEMA_ROOT, PROFILE_SCHEMA_TEXT } from '@graphlog/core';

/** The file itself, unresolved: what `PROFILE_SCHEMA_ROOT` is made from. */
const FILE = JSON.parse(PROFILE_SCHEMA_TEXT) as {
  $defs: { project: { properties: Record<string, unknown> }; result: unknown };
};

/**
 * Every key here is deliberately out of the schema's order - the header after
 * the roles, a role's `projects` before its `title` - so that what the
 * canonical form does is visible in the fixture rather than only in the
 * assertion. The role carries a nested project and the document carries a
 * standalone one, which is the pair `$defs.project` exists for.
 */
const SCRAMBLED = {
  goals: [],
  roles: [
    {
      results: ['cut cloud cost by 20% (EUR 50k to 40k a year, 2023)'],
      projects: [
        {
          results: [],
          description: 'moved settlement off the nightly batch',
          name: 'Ledger rewrite',
          skills: ['PostgreSQL'],
        },
      ],
      skills: ['Rust', 'PostgreSQL'],
      description: 'ran the payments platform',
      start: '2020-03',
      organization: 'Premco',
      title: 'Senior Backend Engineer',
    },
  ],
  header: { summary: 'Ten years on payments.', headline: 'Backend engineer, payments' },
  careerBreaks: [],
  education: [],
  projects: [
    {
      skills: [],
      name: 'pgstatsmon',
      results: [],
      description: 'a small exporter, written at weekends',
      organization: 'open source',
    },
  ],
  skills: ['Rust', 'PostgreSQL'],
  certifications: [],
  languages: [],
  stories: [],
};

const CANONICAL =
  '{"header":{"headline":"Backend engineer, payments","summary":"Ten years on payments."},' +
  '"roles":[{"title":"Senior Backend Engineer","organization":"Premco",' +
  '"start":"2020-03","description":"ran the payments platform","skills":["Rust","PostgreSQL"],' +
  '"results":["cut cloud cost by 20% (EUR 50k to 40k a year, 2023)"],' +
  '"projects":[{"name":"Ledger rewrite","description":"moved settlement off the nightly batch",' +
  '"skills":["PostgreSQL"],"results":[]}]}],' +
  '"careerBreaks":[],"education":[],' +
  '"projects":[{"name":"pgstatsmon","organization":"open source",' +
  '"description":"a small exporter, written at weekends","skills":[],"results":[]}],' +
  '"skills":["Rust","PostgreSQL"],' +
  '"certifications":[],"languages":[],"stories":[],"goals":[]}';

describe('canonicalJson', () => {
  it('C733 - #67 writes every object in the schema file property order, with no whitespace', () => {
    expect(canonicalJson(SCRAMBLED)).toBe(CANONICAL);
  });

  it('C734 - #67 is the same bytes whatever order the keys arrived in', () => {
    const reordered = {
      header: { headline: SCRAMBLED.header.headline, summary: SCRAMBLED.header.summary },
      skills: SCRAMBLED.skills,
      roles: SCRAMBLED.roles.map((role) => ({
        skills: role.skills,
        title: role.title,
        results: role.results,
        projects: role.projects.map((one) => ({
          skills: one.skills,
          results: one.results,
          name: one.name,
          description: one.description,
        })),
        organization: role.organization,
        description: role.description,
        start: role.start,
      })),
      careerBreaks: [],
      education: [],
      projects: SCRAMBLED.projects.map((one) => ({
        results: one.results,
        organization: one.organization,
        description: one.description,
        skills: one.skills,
        name: one.name,
      })),
      certifications: [],
      languages: [],
      stories: [],
      goals: [],
    };
    expect(canonicalJson(reordered)).toBe(CANONICAL);
  });

  // Was asserted over `skills`, which held `{ id, name }` objects until #67's
  // containment pass made a skill a plain name; two projects say the same thing
  // and say it about the section whose order a CV render actually depends on.
  it('C735 - #67 never touches the order of an array: the assistant owns it', () => {
    const role = SCRAMBLED.roles[0]!;
    const two = [...role.projects, { name: 'Card tokens', description: '', skills: [], results: [] }];
    const forwards = canonicalJson({ ...SCRAMBLED, roles: [{ ...role, projects: two }] });
    const backwards = canonicalJson({
      ...SCRAMBLED,
      roles: [{ ...role, projects: [...two].reverse() }],
    });
    expect(forwards).not.toBe(backwards);
    expect(backwards).toContain('"projects":[{"name":"Card tokens"');
  });

  it('C736 - #67 keeps a key the schema does not know about, after the ones it does', () => {
    const written = canonicalJson({ seniority: 'staff', header: { headline: 'x', summary: '' } });
    expect(written).toBe('{"header":{"headline":"x","summary":""},"seniority":"staff"}');
  });

  it('C737 - #67 counts UTF-8 bytes, not UTF-16 units', () => {
    const document = { header: { headline: 'Łódź', summary: '' } };
    expect(canonicalJson(document)).toBe('{"header":{"headline":"Łódź","summary":""}}');
    // `Ł`, `ó` and `ź` are two bytes each: 43 characters, 46 bytes.
    expect(canonicalJson(document).length).toBe(43);
    expect(canonicalBytes(document)).toBe(46);
  });

  // AC1.1's whole point, measured: the project object is stated once and used
  // in two homes, so the same project has to weigh the same in both. If the
  // `$ref` were left unresolved the nested one would fall through `ordered`
  // untouched - keys in the order they arrived - and a project would canonicalise
  // one way inside a role and another way outside it.
  it('C824 - #67 orders a nested project exactly as a standalone one, byte for byte', () => {
    const scrambled = {
      results: ['settlement in 4 minutes, from 6 hours'],
      url: 'https://example.org/ledger',
      name: 'Ledger rewrite',
      skills: ['PostgreSQL'],
      description: 'moved settlement off the nightly batch',
      start: '2021',
      organization: 'Premco',
      end: '2022',
    };
    const project =
      '{"name":"Ledger rewrite","organization":"Premco","start":"2021","end":"2022",' +
      '"description":"moved settlement off the nightly batch","url":"https://example.org/ledger",' +
      '"skills":["PostgreSQL"],"results":["settlement in 4 minutes, from 6 hours"]}';

    expect(canonicalJson({ roles: [{ projects: [scrambled] }] })).toBe(
      `{"roles":[{"projects":[${project}]}]}`,
    );
    expect(canonicalJson({ projects: [scrambled] })).toBe(`{"projects":[${project}]}`);
  });
});

// The resolution lives in the export rather than in one caller, because four
// walkers read it: `ordered` here, and `strip`, `withDefaults` and `checkTexts`
// in `put.ts`. Every one of them branches on `node.type`, and a `$ref` node has
// none - so an unresolved one would be a silent hole in all four at once, and
// the suite would stay green about it. This is the case that says the hole is
// closed where it has to be closed.
describe('PROFILE_SCHEMA_ROOT (vocabulary 1)', () => {
  it('C825 - #67 #85 hands every walker a schema with no $ref left in it', () => {
    // The file itself does state them - the project twice, the result (#85) in
    // a role and in the project - or this case proves nothing.
    expect(JSON.stringify(FILE).match(/"\$ref"/g)).toHaveLength(4);
    expect(JSON.stringify(PROFILE_SCHEMA_ROOT)).not.toContain('$ref');
    expect(JSON.stringify(PROFILE_SCHEMA_ROOT)).not.toContain('$defs');

    const project = FILE.$defs.project;
    const nested = PROFILE_SCHEMA_ROOT.properties?.roles?.items?.properties?.projects?.items;
    const standalone = PROFILE_SCHEMA_ROOT.properties?.projects?.items;

    // Each home holds the project as the file defines it, its results' items
    // resolved to `$defs.result` in turn.
    const { results: _nestedResults, ...nestedRest } = nested?.properties ?? {};
    const { results: _standaloneResults, ...standaloneRest } = standalone?.properties ?? {};
    const { results: _fileResults, ...fileRest } = project.properties;
    expect(nestedRest).toEqual(fileRest);
    expect(standaloneRest).toEqual(fileRest);
    expect(nested?.properties?.results?.items).toEqual(FILE.$defs.result);
    expect(standalone?.properties?.results?.items).toEqual(FILE.$defs.result);
    expect(nested).toEqual(standalone);
    expect(
      PROFILE_SCHEMA_ROOT.properties?.roles?.items?.properties?.results?.items?.anyOf?.map(
        (branch) => branch.type,
      ),
    ).toEqual(['string', 'object']);
    // The keys a walker reads are there, in the definition's own order.
    expect(Object.keys(nested?.properties ?? {})).toEqual([
      'name',
      'organization',
      'start',
      'end',
      'description',
      'url',
      'skills',
      'results',
    ]);
    expect(nested?.required).toContain('name');
    expect(nested?.properties?.name?.pattern).toBe('\\S');
  });
});

// #85. A result object is keyed like any other object - result, whose,
// contribution, gaps - in all three of a result's homes, because `ordered`
// picks the anyOf branch by the value's JSON type; a line of text is left as
// it is, so a document of lines alone weighs exactly what it did.
describe('a result object (#85)', () => {
  it("C991 - #85 a result object's keys go in the schema's order in all three homes, and a document of lines alone keeps its canonical JSON", () => {
    const scrambled = { gaps: ['no_own_part'], contribution: 'ran the drill', whose: 'team', result: 'uptime 99.9%' };
    const inOrder = '{"result":"uptime 99.9%","whose":"team","contribution":"ran the drill","gaps":["no_own_part"]}';

    expect(canonicalJson({ roles: [{ results: ['a line', scrambled] }] })).toBe(
      `{"roles":[{"results":["a line",${inOrder}]}]}`,
    );
    expect(canonicalJson({ roles: [{ projects: [{ results: [scrambled] }] }] })).toBe(
      `{"roles":[{"projects":[{"results":[${inOrder}]}]}]}`,
    );
    expect(canonicalJson({ projects: [{ results: [scrambled] }] })).toBe(`{"projects":[{"results":[${inOrder}]}]}`);

    const reordered = { result: 'uptime 99.9%', whose: 'team', contribution: 'ran the drill', gaps: ['no_own_part'] };
    expect(canonicalBytes({ roles: [{ results: [scrambled] }] })).toBe(
      canonicalBytes({ roles: [{ results: [reordered] }] }),
    );

    // Lines alone: the same bytes as before #85, written out.
    expect(canonicalJson({ roles: [{ results: ['cut cloud cost by 20%'], title: 'Engineer' }] })).toBe(
      '{"roles":[{"title":"Engineer","results":["cut cloud cost by 20%"]}]}',
    );
  });
});
