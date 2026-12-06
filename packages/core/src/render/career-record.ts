// The career record page: a fixed template, pure, with no clock, locale, I/O or
// script. Everything the person typed goes through `esc`. A schema change
// updates this template in the same commit; C856 fails until `RENDERED_FIELDS`
// covers every schema property. `editable` marks each entry with its path and
// kind, and adds the buttons the record view wires; the page stays scriptless.
import type {
  Certification,
  RecordComment,
  Education,
  Goal,
  Language,
  ProfileDocument,
  Project,
  ResultGap,
  Role,
  Story,
  CareerBreak,
  WorkResult,
} from '../document/profile-document.js';
import { computeExperience, type Experience, type RoleTenure } from '../document/tenure.js';
import type { EntryKind } from './record-forms.js';

export const RENDERED_FIELDS: ReadonlySet<string> = new Set([
  // document
  'header',
  'roles',
  'careerBreaks',
  'education',
  'projects',
  'skills',
  'certifications',
  'languages',
  'stories',
  'goals',
  'lastCheckIn',
  // header
  'headline',
  'summary',
  'location',
  'industry',
  // role
  'title',
  'organization',
  'employmentType',
  'start',
  'end',
  'description',
  'results',
  // project
  'name',
  'url',
  // career break
  'type',
  // education
  'institution',
  'degree',
  'field',
  'grade',
  // certification
  'issuer',
  'issued',
  'expires',
  'identifier',
  // language
  'proficiency',
  'level',
  // story
  'situation',
  'task',
  'action',
  'result',
  // goal
  'statement',
  'targetTitles',
  'targetIndustries',
  'workModes',
  'locations',
  'horizon',
  'availableFrom',
  'status',
  // record comment
  'comments',
  'about',
  'note',
  'date',
  // result object; `result` is listed under story
  'whose',
  'contribution',
  'gaps',
]);

export function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2021`, `Mar 2021` or `3 Mar 2021`; anything else unchanged. */
export function showDate(date: string): string {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(date);
  if (m === null) return date;
  const year = m[1] ?? '';
  const month = m[2] === undefined ? undefined : MONTHS[Number(m[2]) - 1];
  const day = m[3] === undefined ? undefined : String(Number(m[3]));
  if (month === undefined) return year;
  if (day === undefined) return `${month} ${year}`;
  return `${day} ${month} ${year}`;
}

function gap(what: string): string {
  return `<span class="gap">${esc(what)}</span>`;
}

/** `null` renders the plain page. */
type Edit = true | null;

function entry(edit: Edit, path: string, kind: EntryKind): string {
  return edit === null ? '' : ` data-entry="${esc(path)}" data-kind="${kind}"`;
}

function editButton(edit: Edit, label = 'Edit'): string {
  return edit === null ? '' : `<button type="button" class="ed" data-act="edit">${label}</button>`;
}

function addButton(edit: Edit, list: string, kind: EntryKind, label: string): string {
  return edit === null
    ? ''
    : `<button type="button" class="add" data-add="${esc(list)}" data-kind="${kind}">+ ${esc(label)}</button>`;
}

/** No end reads "now": the schema's open role. */
function openSpan(start: string | undefined, end: string | undefined): string {
  if (start !== undefined && start !== '') {
    return `${esc(showDate(start))} – ${end === undefined || end === '' ? 'now' : esc(showDate(end))}`;
  }
  if (end !== undefined && end !== '') return `${gap('no start date')} – ${esc(showDate(end))}`;
  return gap('no dates');
}

function closedSpan(start: string | undefined, end: string | undefined): string {
  const a = start !== undefined && start !== '';
  const b = end !== undefined && end !== '';
  if (a && b) return `${esc(showDate(start))} – ${esc(showDate(end))}`;
  if (a) return `from ${esc(showDate(start))}`;
  if (b) return `${gap('no start date')} – ${esc(showDate(end))}`;
  return gap('no dates');
}

function chips(names: readonly string[]): string {
  if (names.length === 0) return '';
  return `<div class="chips">${names.map((one) => `<span>${esc(one)}</span>`).join('')}</div>`;
}

const GAP_MARK: Readonly<Record<ResultGap, string>> = {
  no_baseline: 'no baseline',
  no_own_part: 'own part not stated',
  no_date: 'no date',
};

function results(items: readonly WorkResult[], path: string, edit: Edit): string {
  if (items.length === 0) return '';
  const lines = items
    .map((one, i) => {
      const at = entry(edit, `${path}.results[${String(i)}]`, 'result');
      if (typeof one === 'string') return `<li${at}>${esc(one)}${editButton(edit)}</li>`;
      const team = one.whose === 'team' ? ' <span class="tag">team result</span>' : '';
      const marks = one.gaps
        .map((g) => ` ${gap(GAP_MARK[g] ?? String(g).replaceAll('_', ' '))}`)
        .join('');
      const own =
        one.contribution === undefined
          ? ''
          : `<div class="meta">own part: ${esc(one.contribution)}</div>`;
      return `<li${at}>${esc(one.result)}${team}${marks}${editButton(edit)}${own}</li>`;
    })
    .join('');
  return `<ul class="res">${lines}</ul>`;
}

function link(url: string | undefined): string {
  if (url === undefined || url === '') return '';
  if (!/^https?:\/\//i.test(url)) return esc(url);
  const shown = url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  return `<a href="${esc(url)}" rel="noopener noreferrer">${esc(shown)}</a>`;
}

function meta(parts: readonly (string | undefined)[]): string {
  const shown = parts.filter((one): one is string => one !== undefined && one !== '');
  return shown.length === 0 ? '' : `<div class="meta">${shown.join(' · ')}</div>`;
}

function paragraph(text: string, missing: string): string {
  return text === '' ? `<p>${gap(missing)}</p>` : `<p>${esc(text)}</p>`;
}

const EMPLOYMENT: Record<string, string> = {
  full_time: 'full time',
  part_time: 'part time',
  contract: 'contract',
  freelance: 'freelance',
  internship: 'internship',
  self_employed: 'self employed',
  volunteer: 'volunteer',
  temporary: 'temporary',
  apprenticeship: 'apprenticeship',
};

const PROFICIENCY: Record<string, string> = {
  elementary: 'elementary',
  limited_working: 'limited working',
  professional_working: 'professional working',
  full_professional: 'full professional',
  native_or_bilingual: 'native or bilingual',
};

const WORK_MODE: Record<string, string> = { remote: 'remote', hybrid: 'hybrid', on_site: 'on site' };

const BREAK: Record<string, string> = {
  study: 'study',
  travel: 'travel',
  layoff: 'layoff',
  relocation: 'relocation',
  sabbatical: 'sabbatical',
  other: 'career break',
};

function word(table: Record<string, string>, value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  return esc(table[value] ?? value.replaceAll('_', ' '));
}

function project(one: Project, path: string, edit: Edit): string {
  return [
    `<div class="proj"${entry(edit, path, 'project')}>`,
    editButton(edit),
    `<div class="row"><b>${esc(one.name)}</b><span class="d">${openSpan(one.start, one.end)}</span></div>`,
    meta([one.organization === undefined ? undefined : esc(one.organization), link(one.url)]),
    paragraph(one.description, 'no description'),
    results(one.results, path, edit),
    chips(one.skills),
    addButton(edit, `${path}.results`, 'result', 'Result'),
    '</div>',
  ].join('');
}

function roleTime(tenure: RoleTenure | undefined): string {
  if (tenure?.text === undefined) return '';
  return ` · ${esc(tenure.text)}${tenure.approximate ? ` ${gap('year only')}` : ''}`;
}

function experienceLine(experience: Experience): string {
  const { total } = experience;
  if (total.from === undefined || total.to === undefined) return '';
  return `<p class="meta">Experience <b>${esc(total.text)}</b> · ${esc(showDate(total.from))} – ${esc(
    showDate(total.to),
  )} · as of ${esc(showDate(experience.asOf))}${total.approximate ? ` ${gap('approximate')}` : ''}</p>`;
}

function role(one: Role, tenure: RoleTenure | undefined, path: string, edit: Edit): string {
  return [
    `<section class="role"${entry(edit, path, 'role')}>`,
    editButton(edit),
    `<div class="row"><h3>${esc(one.title)}</h3><span class="d">${openSpan(one.start, one.end)}${roleTime(tenure)}</span></div>`,
    meta([
      esc(one.organization),
      one.location === undefined ? undefined : esc(one.location),
      word(EMPLOYMENT, one.employmentType),
    ]),
    paragraph(one.description, 'no description'),
    results(one.results, path, edit),
    chips([...new Set([...one.skills, ...one.projects.flatMap((project) => project.skills)])]),
    one.projects.length === 0
      ? ''
      : `<h4>Projects</h4>${one.projects.map((p, i) => project(p, `${path}.projects[${String(i)}]`, edit)).join('')}`,
    edit === null
      ? ''
      : `<div class="adds">${addButton(edit, `${path}.results`, 'result', 'Result')}${addButton(edit, `${path}.projects`, 'project', 'Project')}</div>`,
    '</section>',
  ].join('');
}

function education(one: Education, path: string, edit: Edit): string {
  return [
    `<div class="item"${entry(edit, path, 'education')}>`,
    editButton(edit),
    `<div class="row"><b>${esc(one.institution)}</b><span class="d">${closedSpan(one.start, one.end)}</span></div>`,
    meta([
      one.degree === undefined ? undefined : esc(one.degree),
      one.field === undefined ? undefined : esc(one.field),
      one.grade === undefined ? undefined : `grade ${esc(one.grade)}`,
    ]),
    one.description === '' ? '' : `<p>${esc(one.description)}</p>`,
    chips(one.skills),
    '</div>',
  ].join('');
}

function certification(one: Certification, path: string, edit: Edit): string {
  const dates = [
    one.issued === undefined ? undefined : esc(showDate(one.issued)),
    one.expires === undefined ? undefined : `expires ${esc(showDate(one.expires))}`,
  ].filter((part): part is string => part !== undefined);
  return [
    `<div class="item"${entry(edit, path, 'certification')}>`,
    editButton(edit),
    `<div class="row"><b>${esc(one.name)}</b><span class="d">${dates.join(' · ')}</span></div>`,
    meta([
      one.issuer === undefined ? undefined : esc(one.issuer),
      one.identifier === undefined ? undefined : esc(one.identifier),
      link(one.url),
    ]),
    chips(one.skills),
    '</div>',
  ].join('');
}

function languages(items: readonly Language[], edit: Edit): string {
  const rows = items
    .map(
      (one, i) =>
        `<tr${entry(edit, `languages[${String(i)}]`, 'language')}><td><b>${esc(one.name)}</b></td><td>${[
          one.level === undefined ? undefined : esc(one.level),
          word(PROFICIENCY, one.proficiency),
        ]
          .filter((part): part is string => part !== undefined)
          .join(' · ')}${editButton(edit)}</td></tr>`,
    )
    .join('');
  return `<table><tr><th>Language</th><th>Level</th></tr>${rows}</table>`;
}

function goal(one: Goal, path: string, edit: Edit): string {
  const list = (values: readonly string[]): string =>
    values.length === 0 ? '—' : values.map(esc).join(', ');
  return [
    `<div class="item"${entry(edit, path, 'goal')}>`,
    editButton(edit),
    `<p><b>${esc(one.statement)}</b> <span class="tag">${esc(one.status)}</span></p>`,
    '<table>',
    `<tr><td class="k">Titles</td><td>${list(one.targetTitles)}</td></tr>`,
    `<tr><td class="k">Industries</td><td>${list(one.targetIndustries)}</td></tr>`,
    `<tr><td class="k">Work mode</td><td>${
      one.workModes.length === 0 ? '—' : one.workModes.map((mode) => word(WORK_MODE, mode) ?? '').join(', ')
    }</td></tr>`,
    `<tr><td class="k">Locations</td><td>${list(one.locations)}</td></tr>`,
    `<tr><td class="k">Horizon</td><td>${one.horizon === undefined ? '—' : esc(one.horizon)}</td></tr>`,
    `<tr><td class="k">Available from</td><td>${
      one.availableFrom === undefined ? '—' : esc(showDate(one.availableFrom))
    }</td></tr>`,
    '</table>',
    '</div>',
  ].join('');
}

function careerBreak(one: CareerBreak, path: string, edit: Edit): string {
  return [
    `<div class="item"${entry(edit, path, 'careerBreak')}>`,
    editButton(edit),
    `<div class="row"><b>${word(BREAK, one.type) ?? ''}</b><span class="d">${closedSpan(one.start, one.end)}</span></div>`,
    paragraph(one.description, 'no description'),
    '</div>',
  ].join('');
}

function story(one: Story, path: string, edit: Edit): string {
  const part = (label: string, value: string | undefined, missing?: string): string =>
    value === undefined || value === ''
      ? missing === undefined
        ? ''
        : `<dt>${label}</dt><dd>${gap(missing)}</dd>`
      : `<dt>${label}</dt><dd>${esc(value)}</dd>`;
  return [
    `<div class="item story"${entry(edit, path, 'story')}>`,
    editButton(edit),
    `<h3>${esc(one.title)}</h3>`,
    '<dl>',
    part('Situation', one.situation, 'no situation'),
    part('Task', one.task),
    part('Action', one.action, 'no action'),
    part('Result', one.result, 'no result'),
    '</dl>',
    '</div>',
  ].join('');
}

function comment(one: RecordComment, path: string, edit: Edit): string {
  const date = one.date === undefined ? '' : ` <span class="meta">${esc(showDate(one.date))}</span>`;
  return `<div class="item"${entry(edit, path, 'comment')}>${editButton(edit)}<p><b>${esc(one.about)}</b>${date}</p><p>${esc(one.note)}</p></div>`;
}

function commentSection(items: readonly RecordComment[] | undefined, edit: Edit): string {
  const all = items ?? [];
  if (all.length === 0) return '';
  return section(
    'Record comments',
    all.length,
    all.map((one, i) => comment(one, `comments[${String(i)}]`, edit)).join(''),
    '',
    addButton(edit, 'comments', 'comment', 'Comment'),
  );
}

function section(title: string, count: number, body: string, empty: string, add = ''): string {
  return `<h2>${esc(title)}${count > 0 ? ` <span class="n">${count}</span>` : ''}</h2>${
    count === 0 ? `<p class="meta">${gap(empty)}</p>` : body
  }${add}`;
}

function skillSection(skills: readonly string[], edit: Edit): string {
  const body = section('Skills', skills.length, chips(skills), 'no skills yet');
  return edit === null ? body : `<div${entry(edit, 'skills', 'skills')}>${editButton(edit, 'Add or remove skills')}${body}</div>`;
}

export const CAREER_RECORD_STYLE = `
:root{--bg:#fbfaf7;--fg:#1f2328;--mut:#57606a;--line:#e6e2da;--card:#ffffff;
--acc:#3b6ea5;--acc-soft:#dbe7f6;--role:#c9dcf3;--proj:#e2d6f3;--res:#2f8f7a;--chip:#e6effa;--chip-fg:#274b76;
--warn:#a4581c;--warn-bg:#fdebd7;--head:#f3efe8;--tag:#e7f4ee;--tag-fg:#2b6a52}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#171819;--fg:#e8e6e1;--mut:#a3a29c;--line:#31332f;--card:#1f2123;
--acc:#8fb4e3;--acc-soft:#22344c;--role:#2b4160;--proj:#3a2f55;--res:#7fd1bb;--chip:#22334a;--chip-fg:#cfe0f7;
--warn:#f0b073;--warn-bg:#3d2a15;--head:#232527;--tag:#1f3a30;--tag-fg:#a9dcc6}}
:root[data-theme="dark"]{--bg:#171819;--fg:#e8e6e1;--mut:#a3a29c;--line:#31332f;--card:#1f2123;
--acc:#8fb4e3;--acc-soft:#22344c;--role:#2b4160;--proj:#3a2f55;--res:#7fd1bb;--chip:#22334a;--chip-fg:#cfe0f7;
--warn:#f0b073;--warn-bg:#3d2a15;--head:#232527;--tag:#1f3a30;--tag-fg:#a9dcc6}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-wrap:anywhere}
main{max-width:860px;margin:0 auto;padding:32px 16px 64px}
header{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--acc);border-radius:10px;padding:18px 20px}
h1{margin:0 0 4px;font-size:28px}
h2{margin:36px 0 12px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--acc);
border-bottom:2px solid var(--acc-soft);padding-bottom:6px}
h2 .n{color:var(--mut);font-weight:500;letter-spacing:0}
h3{margin:0;font-size:18px}
h4{margin:18px 0 8px;font-size:13px;color:var(--mut);text-transform:uppercase;letter-spacing:.06em}
.head{font-weight:600;color:var(--acc);margin:4px 0}
.meta{color:var(--mut);font-size:13px}
.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline}
.d{color:var(--mut);font-size:13px;white-space:nowrap}
.role{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--role);border-radius:10px;padding:18px;margin-bottom:14px}
.proj{border-left:3px solid var(--proj);padding:6px 0 6px 14px;margin:10px 0}
.proj p{margin:4px 0}
.res{margin:8px 0;padding-left:18px}
.res li{margin:2px 0}
.res li::marker{color:var(--res);font-weight:700}
.chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px}
.chips span{background:var(--chip);color:var(--chip-fg);border-radius:4px;padding:1px 7px;font-size:12px}
.gap{background:var(--warn-bg);color:var(--warn);border-radius:4px;padding:0 6px;font-size:12px;font-weight:600;white-space:nowrap}
.tag{background:var(--tag);color:var(--tag-fg);border-radius:4px;padding:0 6px;font-size:12px;font-weight:600}
.item{margin:10px 0}
.story{background:var(--card);border:1px solid var(--line);border-left:5px solid var(--proj);border-radius:10px;padding:14px 18px}
.story dl{margin:8px 0 0}
.story dt{font-weight:600;color:var(--mut);font-size:12px;text-transform:uppercase;letter-spacing:.06em;margin-top:8px}
.story dd{margin:2px 0 0}
table{border-collapse:collapse;width:100%;font-size:14px}
td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-weight:500;background:var(--head)}
th,.k{overflow-wrap:normal}
a{color:var(--acc)}
`.trim();

/** `asOf` is `YYYY-MM-DD`. */
export function renderCareerRecordParts(
  document: ProfileDocument,
  asOf: string,
  options: { editable?: boolean } = {},
): { style: string; body: string } {
  const edit: Edit = options.editable === true ? true : null;
  const h = document.header;
  const experience = computeExperience(document, asOf);
  const list = <T>(
    items: readonly T[],
    name: string,
    one: (item: T, path: string, edit: Edit) => string,
  ): string => items.map((item, i) => one(item, `${name}[${String(i)}]`, edit)).join('');
  const body = [
    '<main>',
    `<header${entry(edit, 'header', 'header')}>`,
    editButton(edit),
    `<h1>${h.name === undefined ? 'Career record' : esc(h.name)}</h1>`,
    `<p class="head">${h.headline === '' ? gap('no headline') : esc(h.headline)}</p>`,
    meta([
      h.location === undefined ? undefined : esc(h.location),
      h.industry === undefined ? undefined : esc(h.industry),
      document.lastCheckIn === undefined ? undefined : `last check-in ${esc(showDate(document.lastCheckIn))}`,
    ]),
    experienceLine(experience),
    paragraph(h.summary, 'no summary'),
    '</header>',
    section(
      'Roles',
      document.roles.length,
      document.roles.map((one, i) => role(one, experience.roles[i], `roles[${String(i)}]`, edit)).join(''),
      'no roles yet',
      addButton(edit, 'roles', 'role', 'Role'),
    ),
    section(
      'Projects',
      document.projects.length,
      list(document.projects, 'projects', project),
      'no projects outside a role',
      addButton(edit, 'projects', 'project', 'Project'),
    ),
    section(
      'Education',
      document.education.length,
      list(document.education, 'education', education),
      'no education yet',
      addButton(edit, 'education', 'education', 'Education'),
    ),
    section(
      'Certifications',
      document.certifications.length,
      list(document.certifications, 'certifications', certification),
      'no certifications yet',
      addButton(edit, 'certifications', 'certification', 'Certification'),
    ),
    section(
      'Languages',
      document.languages.length,
      languages(document.languages, edit),
      'no languages yet',
      addButton(edit, 'languages', 'language', 'Language'),
    ),
    skillSection(document.skills, edit),
    section(
      'Goals',
      document.goals.length,
      list(document.goals, 'goals', goal),
      'no goals yet',
      addButton(edit, 'goals', 'goal', 'Goal'),
    ),
    section(
      'Career breaks',
      document.careerBreaks.length,
      list(document.careerBreaks, 'careerBreaks', careerBreak),
      'none',
      addButton(edit, 'careerBreaks', 'careerBreak', 'Career break'),
    ),
    section(
      'Stories',
      document.stories.length,
      list(document.stories, 'stories', story),
      'none yet',
      addButton(edit, 'stories', 'story', 'Story'),
    ),
    commentSection(document.comments, edit),
    '</main>',
  ].join('');
  return { style: CAREER_RECORD_STYLE, body };
}

export function renderCareerRecord(document: ProfileDocument, asOf: string): string {
  const { style, body } = renderCareerRecordParts(document, asOf);
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>Career record</title>',
    `<style>${style}</style>`,
    '</head><body>',
    body,
    '</body></html>',
  ].join('');
}
