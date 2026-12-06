// What the record view's edit and add forms hold, per kind of entry. Pure data:
// the view builds each form from it, and the server's schema check is the only
// validation. C1302 fails until every schema property of an entry is a field
// here, one of its `children` or `hidden`, and each field matches the schema.

export type FieldKind = 'text' | 'long' | 'date' | 'url' | 'list' | 'choice' | 'choices';

export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly kind: FieldKind;
  /** The schema requires a non-blank value. */
  readonly required?: boolean;
  /** The schema requires the field but takes it blank: an empty one is stored as "". */
  readonly always?: boolean;
  readonly options?: readonly (readonly [value: string, label: string])[];
  /** One item of a list, as its add field names it: "a skill". */
  readonly item?: string;
  /** Shown, and stored, only while that other field holds that value. */
  readonly when?: readonly [field: string, value: string];
}

export interface EntryForm {
  /** What one entry is called on its form: "Add role", "Edit role". */
  readonly noun: string;
  readonly fields: readonly FormField[];
  /** Nested lists, kept as stored on an edit and empty on an add. */
  readonly children: readonly string[];
  /** Lists the assistant keeps and the form does not show, kept like `children`. */
  readonly hidden?: readonly string[];
}

export type EntryKind =
  | 'header'
  | 'role'
  | 'project'
  | 'result'
  | 'education'
  | 'certification'
  | 'language'
  | 'skills'
  | 'goal'
  | 'careerBreak'
  | 'story'
  | 'comment';

const EMPLOYMENT = [
  ['full_time', 'Full time'],
  ['part_time', 'Part time'],
  ['contract', 'Contract'],
  ['freelance', 'Freelance'],
  ['internship', 'Internship'],
  ['self_employed', 'Self employed'],
  ['volunteer', 'Volunteer'],
  ['temporary', 'Temporary'],
  ['apprenticeship', 'Apprenticeship'],
] as const;

const PROFICIENCY = [
  ['elementary', 'Elementary'],
  ['limited_working', 'Limited working'],
  ['professional_working', 'Professional working'],
  ['full_professional', 'Full professional'],
  ['native_or_bilingual', 'Native or bilingual'],
] as const;

const BREAK = [
  ['study', 'Study'],
  ['travel', 'Travel'],
  ['layoff', 'Layoff'],
  ['relocation', 'Relocation'],
  ['sabbatical', 'Sabbatical'],
  ['other', 'Other'],
] as const;

const field = (
  name: string,
  label: string,
  kind: FieldKind,
  more: Pick<FormField, 'required' | 'always' | 'options' | 'item' | 'when'> = {},
): FormField => ({ name, label, kind, ...more });

const required = { required: true };
const always = { always: true };
const skills = field('skills', 'Skills', 'list', { item: 'a skill' });

export const RECORD_FORMS: Readonly<Record<EntryKind, EntryForm>> = {
  header: {
    noun: 'name and headline',
    fields: [
      field('name', 'Name', 'text'),
      field('headline', 'Headline', 'text', always),
      field('summary', 'Summary', 'long', always),
      field('location', 'Location', 'text'),
      field('industry', 'Industry', 'text'),
    ],
    children: [],
  },
  role: {
    noun: 'role',
    fields: [
      field('title', 'Title', 'text', required),
      field('organization', 'Organization', 'text', required),
      field('employmentType', 'Employment type', 'choice', { options: EMPLOYMENT }),
      field('location', 'Location', 'text'),
      field('start', 'Start', 'date'),
      field('end', 'End (empty if current)', 'date'),
      field('description', 'Description', 'long', always),
      skills,
    ],
    children: ['results', 'projects'],
  },
  project: {
    noun: 'project',
    fields: [
      field('name', 'Name', 'text', required),
      field('organization', 'Organization', 'text'),
      field('start', 'Start', 'date'),
      field('end', 'End (empty if ongoing)', 'date'),
      field('description', 'Description', 'long', always),
      field('url', 'Link', 'url'),
      skills,
    ],
    children: ['results'],
  },
  result: {
    noun: 'result',
    fields: [
      field('result', 'What changed', 'long', required),
      field('whose', 'Whose result', 'choice', {
        required: true,
        options: [
          ['theirs', 'Mine'],
          ['team', 'The team’s'],
        ],
      }),
      field('contribution', 'My part in it', 'text', { when: ['whose', 'team'] }),
    ],
    children: [],
    hidden: ['gaps'],
  },
  education: {
    noun: 'education',
    fields: [
      field('institution', 'Institution', 'text', required),
      field('degree', 'Degree', 'text'),
      field('field', 'Field', 'text'),
      field('start', 'Start', 'date'),
      field('end', 'End', 'date'),
      field('grade', 'Grade', 'text'),
      field('description', 'Description', 'long', always),
      skills,
    ],
    children: [],
  },
  certification: {
    noun: 'certification',
    fields: [
      field('name', 'Name', 'text', required),
      field('issuer', 'Issuer', 'text'),
      field('issued', 'Issued', 'date'),
      field('expires', 'Expires', 'date'),
      field('identifier', 'Credential ID', 'text'),
      field('url', 'Link', 'url'),
      skills,
    ],
    children: [],
  },
  language: {
    noun: 'language',
    fields: [
      field('name', 'Language', 'text', required),
      field('proficiency', 'Proficiency', 'choice', { options: PROFICIENCY }),
      field('level', 'Level, such as C1', 'text'),
    ],
    children: [],
  },
  skills: {
    noun: 'skills',
    fields: [skills],
    children: [],
  },
  goal: {
    noun: 'goal',
    fields: [
      field('statement', 'Goal', 'long', required),
      field('status', 'Status', 'choice', {
        required: true,
        options: [
          ['active', 'Active'],
          ['reached', 'Reached'],
          ['dropped', 'Dropped'],
        ],
      }),
      field('targetTitles', 'Titles', 'list', { item: 'a title' }),
      field('targetIndustries', 'Industries', 'list', { item: 'an industry' }),
      field('workModes', 'Work mode', 'choices', {
        options: [
          ['remote', 'Remote'],
          ['hybrid', 'Hybrid'],
          ['on_site', 'On site'],
        ],
      }),
      field('locations', 'Locations', 'list', { item: 'a location' }),
      field('horizon', 'By when', 'date'),
      field('availableFrom', 'Available from', 'date'),
    ],
    children: [],
  },
  careerBreak: {
    noun: 'career break',
    fields: [
      field('type', 'Kind', 'choice', { required: true, options: BREAK }),
      field('start', 'Start', 'date'),
      field('end', 'End', 'date'),
      field('description', 'Description', 'long', always),
    ],
    children: [],
  },
  story: {
    noun: 'story',
    fields: [
      field('title', 'Title', 'text', required),
      field('situation', 'Situation', 'long'),
      field('task', 'Task', 'long'),
      field('action', 'Action', 'long'),
      field('result', 'Result', 'long'),
    ],
    children: [],
  },
  comment: {
    noun: 'comment',
    fields: [
      field('about', 'About', 'text', required),
      field('note', 'Note', 'long', required),
      field('date', 'Date', 'date'),
    ],
    children: [],
  },
};
