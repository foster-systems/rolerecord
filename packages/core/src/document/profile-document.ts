// TypeScript types for `docs/profile-schema.json`. A field added to the schema
// and missed here is caught by review only; no test covers that direction.
//
// Every array is required, `[]` when empty, except `comments`: stored documents
// may lack it and every read is validated. No item has an id or points at
// another; `Project` sits either in a role's `projects` or the top-level ones,
// and does not nest further.

/** No `career_break`: breaks have their own section. */
export type EmploymentType =
  | 'full_time'
  | 'part_time'
  | 'contract'
  | 'freelance'
  | 'internship'
  | 'self_employed'
  | 'volunteer'
  | 'temporary'
  | 'apprenticeship';

/** No health or family types on purpose: the product does not store that classification. `other` covers them. */
export type CareerBreakType =
  | 'study'
  | 'travel'
  | 'layoff'
  | 'relocation'
  | 'sabbatical'
  | 'other';

export type LanguageProficiency =
  | 'elementary'
  | 'limited_working'
  | 'professional_working'
  | 'full_professional'
  | 'native_or_bilingual';

export type WorkMode = 'remote' | 'hybrid' | 'on_site';

export type GoalStatus = 'active' | 'reached' | 'dropped';

export type ResultWhose = 'theirs' | 'team';

export type ResultGap = 'no_baseline' | 'no_own_part' | 'no_date';

/** Nothing in code reads the texts. */
export interface ResultDetail {
  readonly result: string;
  readonly whose: ResultWhose;
  readonly contribution?: string;
  readonly gaps: readonly ResultGap[];
}

/** A plain string when it is theirs and nothing is open; told apart by JSON type alone. */
export type WorkResult = string | ResultDetail;

/** No email, phone or personal link on purpose: the client adds them at render time. */
export interface ProfileHeader {
  readonly name?: string;
  readonly headline: string;
  readonly summary: string;
  readonly location?: string;
  readonly industry?: string;
}

/** No date is required anywhere and none is invented; an undated role is hinted, not refused. */
export interface Role {
  readonly title: string;
  readonly organization: string;
  readonly employmentType?: EmploymentType;
  readonly location?: string;
  readonly start?: string;
  readonly end?: string;
  readonly description: string;
  /** Each also in the top-level list; the assistant keeps them in step. */
  readonly skills: readonly string[];
  readonly results: readonly WorkResult[];
  readonly projects: readonly Project[];
}

export interface CareerBreak {
  readonly type: CareerBreakType;
  readonly start?: string;
  readonly end?: string;
  readonly description: string;
}

export interface Education {
  readonly institution: string;
  readonly degree?: string;
  readonly field?: string;
  readonly start?: string;
  readonly end?: string;
  readonly grade?: string;
  readonly description: string;
  readonly skills: readonly string[];
}

/**
 * One type in both homes, so a project moves between them untouched.
 * `organization` is the client, also on a nested project (an agency's role).
 */
export interface Project {
  readonly name: string;
  readonly organization?: string;
  readonly start?: string;
  readonly end?: string;
  readonly description: string;
  readonly url?: string;
  readonly skills: readonly string[];
  readonly results: readonly WorkResult[];
}

export interface Certification {
  readonly name: string;
  readonly issuer?: string;
  readonly issued?: string;
  readonly expires?: string;
  readonly identifier?: string;
  readonly url?: string;
  readonly skills: readonly string[];
}

/** `level` keeps the source's own wording ("B2"), which mapping to `proficiency` would lose. */
export interface Language {
  readonly name: string;
  readonly proficiency?: LanguageProficiency;
  readonly level?: string;
}

/** One STAR episode, never rendered into a CV. Unlinked: `situation` says which job. */
export interface Story {
  readonly title: string;
  readonly situation?: string;
  readonly task?: string;
  readonly action?: string;
  readonly result?: string;
}

/** No field for pay, age, nationality, visa, gender, health or family, on purpose. */
export interface Goal {
  readonly statement: string;
  readonly targetTitles: readonly string[];
  readonly targetIndustries: readonly string[];
  readonly workModes: readonly WorkMode[];
  readonly locations: readonly string[];
  readonly horizon?: string;
  readonly availableFrom?: string;
  readonly status: GoalStatus;
}

/** A record comment: an important fact for working with the record that no field holds. */
export interface RecordComment {
  readonly about: string;
  readonly note: string;
  /** Partial date. */
  readonly date?: string;
}

export interface ProfileDocument {
  readonly header: ProfileHeader;
  readonly roles: readonly Role[];
  readonly careerBreaks: readonly CareerBreak[];
  readonly education: readonly Education[];
  /** Projects that belong to no role. */
  readonly projects: readonly Project[];
  /** The canonical list of every skill in the document. */
  readonly skills: readonly string[];
  readonly certifications: readonly Certification[];
  readonly languages: readonly Language[];
  readonly stories: readonly Story[];
  readonly goals: readonly Goal[];
  /** Latest weekly check-in, `YYYY-MM-DD`. */
  readonly lastCheckIn?: string;
  readonly comments?: readonly RecordComment[];
}

/**
 * What a never-written store reads as. Frozen two levels deep because stores
 * return this very object and one isolate serves many tenants: a mutation
 * would leak into every tenant's next empty read.
 */
export const EMPTY_DOCUMENT: ProfileDocument = Object.freeze({
  header: Object.freeze({ headline: '', summary: '' }),
  roles: Object.freeze([]),
  careerBreaks: Object.freeze([]),
  education: Object.freeze([]),
  projects: Object.freeze([]),
  skills: Object.freeze([]),
  certifications: Object.freeze([]),
  languages: Object.freeze([]),
  stories: Object.freeze([]),
  goals: Object.freeze([]),
});
