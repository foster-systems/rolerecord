// The career record page (#71, F2.5): one template rendered from the document.
//
// Four properties, one case each. The fixture below sets every field of every
// schema object to a value that appears nowhere else, so "the field is
// rendered" is a search for that value in the page and not a guess about
// where the template put it.
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EMPTY_DOCUMENT,
  PROFILE_SCHEMA,
  PROFILE_SCHEMA_ROOT,
  RECORD_FORMS,
  RENDERED_FIELDS,
  renderCareerRecord,
  renderCareerRecordParts,
  showDate,
  type ProfileDocument,
} from '@graphlog/core';

/** The day the experience figures are counted to (#86): the page's only date that is not the person's. */
const AS_OF = '2026-09-25';

/** Every field set, every value distinctive. */
const FULL: ProfileDocument = {
  header: {
    name: 'NAME_v80',
    headline: 'HEADLINE_v1',
    summary: 'SUMMARY_v2',
    location: 'LOCATION_v3',
    industry: 'INDUSTRY_v4',
  },
  roles: [
    {
      title: 'ROLE_TITLE_v5',
      organization: 'ROLE_ORG_v6',
      employmentType: 'self_employed',
      location: 'ROLE_LOCATION_v7',
      start: '2021-03',
      end: '2023-11-05',
      description: 'ROLE_DESC_v8',
      skills: ['ROLE_SKILL_v9'],
      results: [
        'ROLE_RESULT_v10 by 40%',
        'grew the team, no measure kept',
        // A result object (#85): a team's, their part apart, both gaps open.
        { result: 'TEAM_RESULT_v62', whose: 'team', contribution: 'CONTRIB_v63', gaps: ['no_own_part', 'no_baseline'] },
      ],
      projects: [
        {
          name: 'NESTED_PROJECT_v12',
          organization: 'NESTED_ORG_v13',
          start: '2022',
          description: 'NESTED_DESC_v14',
          url: 'https://example.com/nested_v15',
          skills: ['NESTED_SKILL_v16'],
          // A result object in a nested project's results (#85).
          results: ['NESTED_RESULT_v17 3x', { result: 'PROJ_TEAM_RESULT_v64', whose: 'team', contribution: 'PROJ_CONTRIB_v65', gaps: ['no_baseline'] }],
        },
      ],
    },
  ],
  careerBreaks: [{ type: 'sabbatical', start: '2019-01', end: '2019-06', description: 'BREAK_DESC_v18' }],
  education: [
    {
      institution: 'INSTITUTION_v19',
      degree: 'DEGREE_v20',
      field: 'FIELD_v21',
      start: '1998',
      end: '2004',
      grade: 'GRADE_v22',
      description: 'EDU_DESC_v23',
      skills: ['EDU_SKILL_v24'],
    },
  ],
  projects: [
    {
      name: 'TOP_PROJECT_v25',
      organization: 'TOP_ORG_v26',
      start: '2026-05',
      description: 'TOP_DESC_v27',
      url: 'https://example.com/top_v28',
      skills: ['TOP_SKILL_v29'],
      // And in a top-level project's (#85).
      results: ['TOP_RESULT_v30 50%', { result: 'TOP_TEAM_RESULT_v66', whose: 'team', contribution: 'TOP_CONTRIB_v67', gaps: ['no_baseline'] }],
    },
  ],
  skills: ['SKILL_A_v31', 'SKILL_B_v32'],
  certifications: [
    {
      name: 'CERT_NAME_v33',
      issuer: 'CERT_ISSUER_v34',
      issued: '2023-06',
      expires: '2026-06',
      identifier: 'CERT_ID_v35',
      url: 'https://example.com/cert_v36',
      skills: ['CERT_SKILL_v37'],
    },
  ],
  languages: [{ name: 'LANGUAGE_v38', proficiency: 'full_professional', level: 'LEVEL_v39' }],
  stories: [
    {
      title: 'STORY_TITLE_v40',
      situation: 'STORY_SITUATION_v41',
      task: 'STORY_TASK_v42',
      action: 'STORY_ACTION_v43',
      result: 'STORY_RESULT_v44',
    },
  ],
  goals: [
    {
      statement: 'GOAL_STATEMENT_v45',
      targetTitles: ['GOAL_TITLE_v46'],
      targetIndustries: ['GOAL_INDUSTRY_v47'],
      workModes: ['remote', 'on_site'],
      locations: ['GOAL_LOCATION_v48'],
      horizon: 'GOAL_HORIZON_v49',
      availableFrom: '2026-09',
      status: 'active',
    },
  ],
  comments: [
    { about: 'COMMENT_ABOUT_v50', note: 'COMMENT_NOTE_v51', date: '2026-09-24' },
    { about: 'COMMENT_ABOUT_v52', note: 'COMMENT_NOTE_v53' },
  ],
  lastCheckIn: '2026-09-18',
};

/** The record comments section's heading over `FULL`'s two entries. */
const COMMENTS_2 = '<h2>Record comments <span class="n">2</span></h2>';

/** Every distinctive value in `FULL`, found by walking it. */
function valuesOf(value: unknown): string[] {
  if (typeof value === 'string') return /_v\d+$/.test(value) || /_v\d+\b/.test(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(valuesOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(valuesOf);
  return [];
}

/** Every property name the schema states, at every depth. */
function propertyNames(node: unknown, into: Set<string>): Set<string> {
  if (node === null || typeof node !== 'object') return into;
  const record = node as Record<string, unknown>;
  const properties = record['properties'];
  if (properties !== undefined && typeof properties === 'object' && properties !== null) {
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      into.add(name);
      propertyNames(child, into);
    }
  }
  if (record['items'] !== undefined) propertyNames(record['items'], into);
  // The branches of an `anyOf` (#85): a result object's fields are the schema's too.
  if (Array.isArray(record['anyOf'])) for (const branch of record['anyOf']) propertyNames(branch, into);
  return into;
}

describe('the career record page (#71) [story:V2]', () => {
  // C853 - #71 (AC1.1). Every field's value is on the page - the header's
  // four, the role with a project nested inside it and a result under each,
  // the standalone project, and every other section - so nothing the person
  // stored is left out of what they are shown.
  it('C853 - #71 #89 #85 a full document renders every field value, nested projects and results included', () => {
    const page = renderCareerRecord(FULL, AS_OF);
    const expected = valuesOf(FULL);
    expect(expected.length).toBeGreaterThan(55);
    for (const value of expected) {
      expect(page, value).toContain(value.replace(/&/g, '&amp;'));
    }
    // The enumerations are shown as words, not as their stored spelling.
    expect(page).toContain('self employed');
    expect(page).toContain('full professional');
    expect(page).toContain('on site');
    expect(page).toContain('sabbatical');
    // Dates in the owner's shape; an open project reads "now".
    expect(page).toContain('Mar 2021 – 5 Nov 2023');
    expect(page).toContain('2022 – now');
    expect(page).toContain('May 2026 – now');
    // The nesting is visible: the nested project sits inside the role card,
    // the standalone one outside it.
    const roleAt = page.indexOf('<section class="role">');
    const roleEnd = page.indexOf('</section>', roleAt);
    expect(page.indexOf('NESTED_PROJECT_v12')).toBeGreaterThan(roleAt);
    expect(page.indexOf('NESTED_PROJECT_v12')).toBeLessThan(roleEnd);
    expect(page.indexOf('TOP_PROJECT_v25')).toBeGreaterThan(roleEnd);
    // A result is shown as it was written, whatever its words (#89).
    expect(page).toContain('<li>grew the team, no measure kept</li>');
    // Self-contained: no script, nothing fetched, and the same input gives the
    // same page (no clock anywhere in it).
    expect(page).not.toContain('<script');
    expect(/<link[^>]/i.test(page)).toBe(false);
    expect(page).not.toContain('@import');
    expect(renderCareerRecord(FULL, AS_OF)).toBe(page);
  });

  // C854 - #71 (AC1.2). The empty shell: ten sections, each present, each
  // marked as empty, so a person who has stored nothing sees the shape of what
  // will be there and a dropped section can never hide as "not shown".
  it('C854 - #71 the empty document renders every section with its empty state marked', () => {
    const page = renderCareerRecord(EMPTY_DOCUMENT, AS_OF);
    for (const heading of [
      'Roles',
      'Projects',
      'Education',
      'Certifications',
      'Languages',
      'Skills',
      'Goals',
      'Career breaks',
      'Stories',
    ]) {
      expect(page, heading).toContain(`<h2>${heading}</h2>`);
    }
    expect(page).toContain('<span class="gap">no headline</span>');
    expect(page).toContain('<span class="gap">no summary</span>');
    // Nine empty sections, each marked once; plus the two header gaps.
    expect(page.match(/class="gap"/g)?.length).toBe(11);
    const { style, body } = renderCareerRecordParts(EMPTY_DOCUMENT, AS_OF);
    expect(page).toContain(style);
    expect(page).toContain(body);
  });

  // C855 - #71 (AC1.3). Everything a person typed goes through the escaper,
  // in every position - a heading, a chip, a table cell, a link, a story.
  it('C855 - #71 markup in any field arrives escaped', () => {
    const hostile = '<img src=x onerror="alert(1)">&"\'';
    const doc: ProfileDocument = {
      ...FULL,
      header: { name: hostile, headline: hostile, summary: hostile, location: hostile, industry: hostile },
      roles: [
        {
          ...FULL.roles[0]!,
          title: hostile,
          organization: hostile,
          results: [hostile],
          skills: [hostile],
          projects: [{ ...FULL.roles[0]!.projects[0]!, name: hostile, url: `https://example.com/?q=${hostile}` }],
        },
      ],
      certifications: [{ ...FULL.certifications[0]!, name: hostile, identifier: hostile }],
      languages: [{ name: hostile, level: hostile }],
      stories: [{ title: hostile, situation: hostile, action: hostile }],
      goals: [{ ...FULL.goals[0]!, statement: hostile, targetTitles: [hostile] }],
    };
    const page = renderCareerRecord(doc, AS_OF);
    expect(page).not.toContain('<img');
    expect(page).not.toContain('onerror="');
    expect(page.match(/&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;&amp;&quot;&#39;/g)?.length).toBeGreaterThan(
      12,
    );
    // A URL is a link only when it is http(s); its text is escaped too.
    expect(page).toContain('href="https://example.com/?q=&lt;img');
    expect(showDate('2021-03-07')).toBe('7 Mar 2021');
    expect(showDate('not a date')).toBe('not a date');
  });

  // C856 - #71 (AC1.4). The schema's property names, walked at every depth,
  // all appear in the renderer's own list - so a field the schema gains fails
  // here until the page shows it. The list is checked the other way too: a
  // name the renderer claims that the schema does not have is a typo.
  it('C856 - #71 #85 every property the schema states is a field the renderer shows', () => {
    const stated = propertyNames(PROFILE_SCHEMA_ROOT, new Set<string>());
    expect(stated.size).toBeGreaterThan(40);
    const missing = [...stated].filter((name) => !RENDERED_FIELDS.has(name));
    expect(missing).toEqual([]);
    const invented = [...RENDERED_FIELDS].filter((name) => !stated.has(name));
    expect(invented).toEqual([]);
  });

  // C936 - #84 #101 #247. The record comments are on the page, in its last
  // section: each with what it concerns, its date when it has one, and its
  // note. A document with no comments renders the page it always did.
  it('C936 - #84 #101 #247 the record shows every comment in its last section, with its about, date and note', () => {
    const page = renderCareerRecord(FULL, AS_OF);
    const at = page.indexOf(COMMENTS_2);
    expect(at).toBeGreaterThan(page.indexOf('<h2>Stories'));

    const listed = page.slice(at);
    expect(listed).toContain(
      '<div class="item"><p><b>COMMENT_ABOUT_v50</b> <span class="meta">24 Sep 2026</span></p><p>COMMENT_NOTE_v51</p></div>',
    );
    expect(listed).toContain('<div class="item"><p><b>COMMENT_ABOUT_v52</b></p><p>COMMENT_NOTE_v53</p></div>');

    const hostile = '<b onclick="x">&';
    const escaped = renderCareerRecord({ ...FULL, comments: [{ about: hostile, note: hostile }] }, AS_OF);
    expect(escaped).not.toContain('<b onclick');
    expect(escaped.match(/&lt;b onclick=&quot;x&quot;&gt;&amp;/g)?.length).toBe(2);

    // None at all, or an empty list: the page without the section.
    const { comments: _, ...without } = FULL;
    const before = renderCareerRecord(without, AS_OF);
    expect(renderCareerRecord({ ...without, comments: [] }, AS_OF)).toBe(before);
    expect(before).not.toContain('Record comments');
    expect(renderCareerRecord(EMPTY_DOCUMENT, AS_OF)).not.toContain('Record comments');
  });

  // C1062 - #101 #247. The section says what it holds: its title is "Record
  // comments" with the count of every entry. It is one section, the page's
  // last; nothing about comments sits between the header and Roles.
  it('C1062 - #101 #247 the comments section is titled "Record comments" with every entry counted, and is the last section', () => {
    const page = renderCareerRecord(FULL, AS_OF);
    expect(page).toContain(`${COMMENTS_2}<div class="item">`);
    expect(page.split('Record comments').length).toBe(2);
    expect(page.indexOf(COMMENTS_2)).toBeGreaterThan(page.indexOf('<h2>Stories'));
    expect(page.indexOf('<h2>', page.indexOf(COMMENTS_2) + 1)).toBe(-1);
    expect(page).toContain('</header><h2>Roles');
    expect(page).not.toContain('not settled yet');
    expect(page).not.toContain('unconfirmed');

    // Only the section is added: the page without it is the page without comments.
    const { comments: _, ...without } = FULL;
    const at = page.indexOf(COMMENTS_2);
    const end = page.indexOf('</main>');
    expect(page.slice(0, at) + page.slice(end)).toBe(renderCareerRecord(without, AS_OF));

    const three = renderCareerRecord({ ...FULL, comments: [...FULL.comments!, FULL.comments![1]!] }, AS_OF);
    expect(three).toContain('<h2>Record comments <span class="n">3</span></h2>');
    const one = renderCareerRecord({ ...FULL, comments: [FULL.comments![1]!] }, AS_OF);
    expect(one).toContain('<h2>Record comments <span class="n">1</span></h2><div class="item">');
  });

  // C1064 - #101 #247. The comments are listed in the order they are stored.
  it('C1064 - #101 #247 comments are listed in stored order', () => {
    const [dated, undated] = FULL.comments!;
    const page = renderCareerRecord({
      ...FULL,
      comments: [{ ...undated!, about: 'SECOND' }, { ...dated!, about: 'FIRST' }, { ...undated!, about: 'THIRD' }],
    }, AS_OF);
    const order = ['SECOND', 'FIRST', 'THIRD'].map((about) => page.indexOf(`<b>${about}</b>`));
    expect(order.every((at) => at > page.indexOf('Record comments'))).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  // #89. Whether a result carries a measure is read out of its words, and the
  // page reads none; a missing date is a field that is not there, and stays
  // marked.
  it('C964 - #89 the career page marks no result for lacking a digit', () => {
    const { start: _start, end: _end, ...undatedRole } = FULL.roles[0]!;
    const page = renderCareerRecord({ ...FULL, roles: [{ ...undatedRole, results: ['grew the team'] }] }, AS_OF);
    expect(page).toContain('<li>grew the team</li>');
    expect(page).not.toContain('no number');
    expect(page).toContain('<span class="gap">no dates</span>');
  });

  // C993 - #85. A result object is shown as stored: the result, a tag when it
  // is a team's, a mark per gap like every other gap, and their own part under
  // it - so the person sees what a CV may claim of it. A line of text renders
  // exactly as it always has.
  it('C993 - #85 the career page tags a team result, shows their own part under it and marks each gap', () => {
    const page = renderCareerRecord(FULL, AS_OF);
    expect(page).toContain(
      '<li>TEAM_RESULT_v62 <span class="tag">team result</span> <span class="gap">own part not stated</span>' +
        ' <span class="gap">no baseline</span><div class="meta">own part: CONTRIB_v63</div></li>',
    );
    expect(page).toContain('<li>ROLE_RESULT_v10 by 40%</li>');

    const hostile = '<b>"x"</b>';
    const theirs = renderCareerRecord({
      ...FULL,
      roles: [
        {
          ...FULL.roles[0]!,
          results: [
            { result: 'close in 3 days', whose: 'theirs', gaps: ['no_baseline'] },
            { result: hostile, whose: 'team', contribution: hostile, gaps: [] },
          ],
        },
      ],
    }, AS_OF);
    expect(theirs).toContain('<li>close in 3 days <span class="gap">no baseline</span></li>');
    expect(theirs).toContain(
      '<li>&lt;b&gt;&quot;x&quot;&lt;/b&gt; <span class="tag">team result</span>' +
        '<div class="meta">own part: &lt;b&gt;&quot;x&quot;&lt;/b&gt;</div></li>',
    );
    expect(theirs).not.toContain(hostile);
  });

  it('C1108 - #236 the career page marks a result whose date is not known', () => {
    const page = renderCareerRecord({
      ...FULL,
      roles: [{ ...FULL.roles[0]!, results: [{ result: 'backlog cleared', whose: 'theirs', gaps: ['no_date'] }] }],
    }, AS_OF);
    expect(page).toContain('<li>backlog cleared <span class="gap">no date</span></li>');
  });

  // C1009 - #86. The page shows what a CV will say: their years of experience
  // under the headline with the months it runs between and the day it is
  // counted to, and each role's time beside its dates, both counted from the
  // dates as of the day passed in. A figure from a date known only to the
  // year is marked like a gap; a role with no start shows no time and the
  // header no line when no role can be counted. The summary is shown as it
  // was written, whatever years figure it holds (#89).
  it('C1009 - #86 the career page shows total experience with its as-of day in the header and each role\'s time beside its dates', () => {
    const page = renderCareerRecord(FULL, AS_OF);
    const header = page.slice(page.indexOf('<header>'), page.indexOf('</header>'));
    // Mar 2021 to 5 Nov 2023 is 2 years 8 months: an end written to the day
    // counts to that day. The range is the dates, as the role row writes
    // them, not a count: it ends in November, the month of its last day.
    expect(header).toContain(
      '<p class="meta">Experience <b>2 years 8 months</b> · Mar 2021 – Nov 2023 · as of 25 Sep 2026</p>',
    );
    expect(header.indexOf('Experience')).toBeLessThan(header.indexOf('SUMMARY_v2'));
    expect(page).toContain('<span class="d">Mar 2021 – 5 Nov 2023 · 2 years 8 months</span>');

    const { end: _end, ...open } = FULL.roles[0]!;
    const current: ProfileDocument = {
      ...FULL,
      header: { ...FULL.header, summary: 'Designer with 8 years of experience.' },
      roles: [
        { ...FULL.roles[0]!, start: '2016-06', end: '2022-03' },
        { ...open, title: 'LEAD_v70', start: '2022-04' },
        { ...FULL.roles[0]!, title: 'OLD_v71', start: '2012', end: '2014-06' },
      ],
    };
    const now = renderCareerRecord(current, AS_OF);
    // Dec 2012 to Jun 2014 is 19 months, counted short and marked; with Jun
    // 2016 to 25 Sep 2026, the months completed by that day, 123, that is
    // 142, less FULL's sabbatical of Jan to Jun 2019, now inside the first
    // role: 136. A career still going on runs to the as-of month.
    expect(now).toContain('Experience <b>11 years 4 months</b> · Dec 2012 – Sep 2026 · as of 25 Sep 2026 <span class="gap">approximate</span>');
    expect(now).toContain('Apr 2022 – now · 4 years 5 months</span>');
    expect(now).toContain('2012 – Jun 2014 · 1 year 7 months <span class="gap">year only</span></span>');
    expect(now).toContain('<p>Designer with 8 years of experience.</p>');
    // The day is the argument: the same day gives the same page, a later one a later figure.
    expect(renderCareerRecord(current, AS_OF)).toBe(now);
    expect(renderCareerRecord(current, '2027-09-01')).toContain('Apr 2022 – now · 5 years 5 months');

    const { start: _start, ...undated } = FULL.roles[0]!;
    const none = renderCareerRecord({ ...FULL, roles: [undated] }, AS_OF);
    expect(none).not.toContain('Experience');
    expect(none).toContain('<span class="d"><span class="gap">no start date</span> – 5 Nov 2023</span>');
    expect(renderCareerRecord(EMPTY_DOCUMENT, AS_OF)).not.toContain('Experience');
  });

  it("C1265 - #568 a role shows its skills together with its projects', each once, its own first", () => {
    const role = FULL.roles[0]!;
    const page = renderCareerRecord(
      {
        ...FULL,
        roles: [
          {
            ...role,
            skills: ['ROLE_ONLY_v70', 'SHARED_v71'],
            projects: [
              { ...role.projects[0]!, skills: ['SHARED_v71', 'PROJ_ONLY_v72'] },
              { ...role.projects[0]!, name: 'SECOND_v73', skills: ['PROJ_ONLY_v72', 'PROJ_TWO_v74'] },
            ],
          },
        ],
      },
      AS_OF,
    );
    const own = page.slice(page.indexOf('ROLE_DESC_v8'), page.indexOf('<h4>Projects</h4>'));
    expect(own).toContain(
      '<div class="chips"><span>ROLE_ONLY_v70</span><span>SHARED_v71</span><span>PROJ_ONLY_v72</span><span>PROJ_TWO_v74</span></div>',
    );
    const projects = page.slice(page.indexOf('<h4>Projects</h4>'));
    expect(projects).toContain('<div class="chips"><span>SHARED_v71</span><span>PROJ_ONLY_v72</span></div>');
  });

  it('C1098 - #179 the header shows the day of the last check-in, and nothing before the first', () => {
    expect(renderCareerRecord(FULL, AS_OF)).toContain('last check-in 18 Sep 2026');
    const { lastCheckIn: _last, ...none } = FULL;
    expect(renderCareerRecord(none, AS_OF)).not.toContain('check-in');
  });

  it('C1702 - the page is titled with their name, and its header says nothing of job offers', () => {
    const page = (header: Partial<ProfileDocument['header']>): string => {
      const { body } = renderCareerRecordParts({ ...FULL, header: { headline: 'HEADLINE_v1', summary: 'SUMMARY_v2', ...header } }, AS_OF);
      return body.slice(body.indexOf('<header>'), body.indexOf('</header>'));
    };
    expect(page({ name: 'Anna Miller' })).toContain('<h1>Anna Miller</h1>');
    expect(page({})).toContain('<h1>Career record</h1>');
    expect(page({ location: 'Lisbon' })).toContain('<div class="meta">Lisbon · last check-in');
    expect(page({})).not.toContain('job offers');
  });

  it('C1198 - #295 the empty page header holds its title and the gaps of the record, no framing', () => {
    const { body } = renderCareerRecordParts(EMPTY_DOCUMENT, AS_OF);
    const header = body.slice(body.indexOf('<header>'), body.indexOf('</header>'));
    const text = header
      .replace('<h1>Career record</h1>', '')
      .replace(/<span class="gap">[^<]*<\/span>/g, '')
      .replace(/<[^>]*>/g, '')
      .trim();
    expect(text).toBe('');
  });
});

describe('the career page at a phone\'s width (#533)', () => {
  const WORD = 'Unbreakable'.padEnd(40, 'w');
  const URL_LONG = `https://example.com/${'path-segment-'.repeat(8)}${WORD}`;
  const long = (tag: string): string => `${tag} ${WORD}`;
  const role = FULL.roles[0]!;
  const nested = role.projects[0]!;
  const LONG: ProfileDocument = {
    ...FULL,
    roles: [
      {
        ...role,
        title: long('role'),
        organization: WORD,
        description: long('desc'),
        results: [...role.results, long('result')],
        projects: [{ ...nested, name: long('project'), description: long('desc'), url: URL_LONG, results: [...nested.results, long('result')] }],
      },
    ],
    projects: [{ ...FULL.projects[0]!, name: WORD, url: URL_LONG, results: [long('result')] }],
    certifications: [{ ...FULL.certifications[0]!, name: WORD, issuer: WORD, identifier: WORD, url: URL_LONG }],
  };

  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it.each([390, 1000])('C1262 - #533 a record of long words and links fits %i px with no sideways scroll, every entry on the page', async (width) => {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.setContent(renderCareerRecord(LONG, AS_OF));
    // A string, as core's tests have no DOM types.
    const { scrollWidth, clientWidth, past, text } = (await page.evaluate(`(() => {
      const root = document.documentElement;
      const past = [...document.body.querySelectorAll('*')]
        .filter((el) => el.getBoundingClientRect().right > root.clientWidth + 0.5)
        .map((el) => el.outerHTML.slice(0, 80));
      return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, past, text: document.body.innerText };
    })()`)) as { scrollWidth: number; clientWidth: number; past: string[]; text: string };
    await page.close();
    expect(past).toEqual([]);
    expect(scrollWidth).toBe(clientWidth);
    for (const value of [...valuesOf(LONG), WORD, URL_LONG.replace('https://', '')]) expect(text, value).toContain(value);
  });
});

describe('the editable page the record view shows (#424)', () => {
  const KIND_AT: readonly (readonly [RegExp, string])[] = [
    [/^header$/, 'header'],
    [/^skills$/, 'skills'],
    [/\.results\[\d+\]$/, 'result'],
    [/(^|\.)projects\[\d+\]$/, 'project'],
    [/^roles\[\d+\]$/, 'role'],
    [/^education\[\d+\]$/, 'education'],
    [/^certifications\[\d+\]$/, 'certification'],
    [/^languages\[\d+\]$/, 'language'],
    [/^goals\[\d+\]$/, 'goal'],
    [/^careerBreaks\[\d+\]$/, 'careerBreak'],
    [/^stories\[\d+\]$/, 'story'],
    [/^comments\[\d+\]$/, 'comment'],
  ];

  const at = (record: unknown, path: string): unknown =>
    [...path.matchAll(/[A-Za-z_$][\w$]*|\[(\d+)\]/g)]
      .map((m) => (m[1] === undefined ? m[0] : Number(m[1])))
      .reduce<unknown>((value, key) => (value as Record<string | number, unknown> | undefined)?.[key], record);

  /** Every editable entry of a document, by path. */
  function entriesOf(document: ProfileDocument): string[] {
    const results = (path: string, items: readonly unknown[]): string[] => items.map((_, i) => `${path}.results[${String(i)}]`);
    const project = (path: string, one: { results: readonly unknown[] }): string[] => [path, ...results(path, one.results)];
    return [
      'header',
      'skills',
      ...document.roles.flatMap((role, i) => [
        `roles[${String(i)}]`,
        ...results(`roles[${String(i)}]`, role.results),
        ...role.projects.flatMap((one, j) => project(`roles[${String(i)}].projects[${String(j)}]`, one)),
      ]),
      ...document.projects.flatMap((one, i) => project(`projects[${String(i)}]`, one)),
      ...(['education', 'certifications', 'languages', 'goals', 'careerBreaks', 'stories', 'comments'] as const).flatMap(
        (name) => (document[name] ?? []).map((_, i) => `${name}[${String(i)}]`),
      ),
    ];
  }

  // C1301 - #424. Each entry of the record carries its path and kind, the path
  // names that entry in the record, and each list has its add button; the
  // page the model reads carries none of it.
  it('C1301 - #424 every entry is marked with its path and kind, every list can be added to, and the plain page carries none of it', () => {
    const { body } = renderCareerRecordParts(FULL, AS_OF, { editable: true });
    const marked = [...body.matchAll(/data-entry="([^"]+)" data-kind="([^"]+)"/g)].map(
      (m): [string, string] => [m[1] ?? '', m[2] ?? ''],
    );
    expect(marked.map(([path]) => path).sort()).toEqual(entriesOf(FULL).sort());
    for (const [path, kind] of marked) {
      expect(at(FULL, path), path).toBeDefined();
      expect(KIND_AT.find(([pattern]) => pattern.test(path))?.[1], path).toBe(kind);
      expect(Object.keys(RECORD_FORMS)).toContain(kind);
    }
    const adds = [...body.matchAll(/data-add="([^"]+)" data-kind="([^"]+)"/g)].map((m) => m[1] ?? '');
    for (const list of ['roles', 'projects', 'education', 'certifications', 'languages', 'goals', 'careerBreaks', 'stories', 'comments']) {
      expect(adds, list).toContain(list);
    }
    FULL.roles.forEach((role, i) => {
      expect(adds).toContain(`roles[${String(i)}].results`);
      expect(adds).toContain(`roles[${String(i)}].projects`);
      role.projects.forEach((_, j) => expect(adds).toContain(`roles[${String(i)}].projects[${String(j)}].results`));
    });
    expect(body).not.toContain('<script');

    const plain = renderCareerRecordParts(FULL, AS_OF).body;
    expect(plain).not.toContain('data-entry');
    expect(plain).not.toContain('<button');
    expect(renderCareerRecord(FULL, AS_OF)).toContain(plain);
  });

  type SchemaNode = {
    properties?: Record<string, SchemaNode>;
    required?: string[];
    items?: SchemaNode;
    enum?: string[];
    pattern?: string;
    type?: string;
    anyOf?: SchemaNode[];
    $ref?: string;
  };

  // C1302 - #424. Each form holds exactly the fields its entry has in the
  // schema, besides its nested lists and the lists the assistant keeps; each
  // field's control fits what the schema takes there, and a form marks
  // required just what the schema refuses blank.
  it('C1302 - #424 every form holds its entry\'s schema fields, each with a control that fits the schema', () => {
    const root = PROFILE_SCHEMA as SchemaNode & { $defs: Record<string, SchemaNode> };
    const props = root.properties ?? {};
    const item = (name: string): SchemaNode => props[name]?.items ?? {};
    const schemaOf: Record<keyof typeof RECORD_FORMS, SchemaNode> = {
      header: props['header'] ?? {},
      role: item('roles'),
      project: root.$defs['project'] ?? {},
      result: root.$defs['result']?.anyOf?.[1] ?? {},
      education: item('education'),
      certification: item('certifications'),
      language: item('languages'),
      skills: { properties: { skills: props['skills'] ?? {} }, required: ['skills'] },
      goal: item('goals'),
      careerBreak: item('careerBreaks'),
      story: item('stories'),
      comment: item('comments'),
    };
    const DATE = '^\\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\\d|3[01]))?)?$';
    for (const [kind, form] of Object.entries(RECORD_FORMS)) {
      const schema = schemaOf[kind as keyof typeof RECORD_FORMS];
      const names = [...form.fields.map((one) => one.name), ...form.children, ...(form.hidden ?? [])];
      expect(names.sort(), kind).toEqual(Object.keys(schema.properties ?? {}).sort());
      for (const one of form.fields) {
        const spec = schema.properties?.[one.name] ?? {};
        const required = (schema.required ?? []).includes(one.name);
        const where = `${kind}.${one.name}`;
        if (one.kind === 'choice') expect(one.options?.map(([value]) => value), where).toEqual(spec.enum);
        else if (one.kind === 'choices') expect(one.options?.map(([value]) => value), where).toEqual(spec.items?.enum);
        else if (one.kind === 'list') expect([spec.type, spec.items?.type, spec.items?.enum], where).toEqual(['array', 'string', undefined]);
        else if (one.kind === 'date') expect(spec.pattern, where).toBe(DATE);
        else if (one.kind === 'url') expect(spec.pattern, where).toBe('^https?://\\S+$');
        else expect([spec.type, spec.pattern ?? '\\S'], where).toEqual(['string', '\\S']);
        const blankRefused = required && (spec.pattern === '\\S' || spec.enum !== undefined);
        expect(one.required === true, where).toBe(blankRefused);
        expect(one.always === true, where).toBe(required && spec.type === 'string' && spec.pattern === undefined && spec.enum === undefined);
      }
    }
  });
});
