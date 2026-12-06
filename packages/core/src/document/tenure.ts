// Years of experience and time per role, computed on every read from the
// roles' and breaks' structured dates as of a caller-given day; never stored,
// never read from free text. Conventions:
//   - A role counts calendar months completed, from its start to the day after
//     its written end. A month-precision date covers its month.
//   - With no end, or an end after the as-of day, it counts to the as-of day,
//     which is not over: never "10 years" a week early.
//   - The total counts days covered once across overlapping roles, minus
//     breaks. Each run counts whole months; leftover days from all runs
//     together count a month per 31.
//   - A break shortens only the total, never a role's own time. With no end it
//     runs to the as-of day.
//   - Never overstate: a year-only date gives a role the shortest span and a
//     break the longest; both mark `approximate`.
//   - Spans are never negative. A role with no start, an end before its start,
//     or a start after the as-of day counts nothing. An unplaceable break is
//     not taken out, so the total may be high; its `counting` line says so.
//   - Only roles count as experience.
//   - `from`/`to` are the months of the first and last day counted, as a CV
//     writes dates, not a count.
// Every inexact date gets one `counting` line, `roles[2]: no start - not counted`.
import type { ProfileDocument } from './profile-document.js';

export interface TenureFigure {
  readonly months: number;
  readonly text: string;
  readonly short: string;
}

export interface ExperienceTotal extends TenureFigure {
  /** `YYYY-MM`; absent when no month is counted. */
  readonly from?: string;
  /** `YYYY-MM`: the written end month, or for an ongoing role the month of the day before as-of. */
  readonly to?: string;
  /** A date was not counted exactly; `counting` says which. */
  readonly approximate: boolean;
}

/** Same order as `document.roles`. */
export interface RoleTenure {
  readonly title: string;
  readonly organization: string;
  /** No end and not starting after as-of. A role with neither date is current but not counted. */
  readonly current: boolean;
  readonly from?: string;
  readonly to?: string;
  readonly months?: number;
  readonly text?: string;
  readonly short?: string;
  /** Start or end is year only. */
  readonly approximate: boolean;
}

export interface Experience {
  readonly asOf: string;
  readonly total: ExperienceTotal;
  readonly roles: readonly RoleTenure[];
  readonly counting: readonly string[];
}

/** year * 12 + (month - 1). */
type Month = number;

/** month * 32 + day, so days sort in calendar order. */
type Day = number;

/** Half-open: `to` is the first day not in it. */
interface Span {
  readonly from: Day;
  readonly to: Day;
}

/** The earliest and latest month a partial date can mean. */
interface Dated {
  readonly lo: Month;
  readonly hi: Month;
  readonly yearOnly: boolean;
  readonly day?: number;
}

const DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/;

function monthsOf(date: string): Dated | null {
  const m = DATE_RE.exec(date);
  if (m === null) return null;
  const year = Number(m[1]);
  if (m[2] === undefined) return { lo: year * 12, hi: year * 12 + 11, yearOnly: true };
  const month = year * 12 + Number(m[2]) - 1;
  return { lo: month, hi: month, yearOnly: false, ...(m[3] === undefined ? {} : { day: Number(m[3]) }) };
}

function present(date: string | undefined): date is string {
  return date !== undefined && date !== '';
}

function showMonth(month: Month): string {
  const year = Math.floor(month / 12);
  return `${String(year).padStart(4, '0')}-${String((month % 12) + 1).padStart(2, '0')}`;
}

function plural(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? '' : 's'}`;
}

/** `10 years 4 months`, `1 year`, `7 months`, `0 months`. */
export function tenureText(months: number): string {
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (years === 0) return plural(rest, 'month');
  if (rest === 0) return plural(years, 'year');
  return `${plural(years, 'year')} ${plural(rest, 'month')}`;
}

/** Whole years rounded down: `9+ years`, `10 years`, `7 months`. */
export function tenureShort(months: number): string {
  const years = Math.floor(months / 12);
  if (years === 0) return plural(months, 'month');
  if (months % 12 === 0) return plural(years, 'year');
  return `${String(years)}+ years`;
}

function figure(months: number): TenureFigure {
  return { months, text: tenureText(months), short: tenureShort(months) };
}

function day(month: Month, of: number): Day {
  return month * 32 + of;
}

function monthOfDay(at: Day): Month {
  return Math.floor(at / 32);
}

function daysIn(month: Month): number {
  const m = month % 12;
  if (m === 1) {
    const year = Math.floor(month / 12);
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m] ?? 31;
}

/** The end day itself is worked. */
function dayAfter(month: Month, of: number): Day {
  return of >= daysIn(month) ? day(month + 1, 1) : day(month, of + 1);
}

/** 1 Oct 2016 to 1 Oct 2026 is 120; 30 Sep 2016 to 25 Sep 2026 is 119. */
function completed(span: Span): number {
  const whole = monthOfDay(span.to) - monthOfDay(span.from);
  return Math.max(0, whole - ((span.to % 32) < (span.from % 32) ? 1 : 0));
}

/** The months of its first and last day (the day before `to`). */
function spanMonths(span: Span): { from: Month; to: Month } {
  return { from: monthOfDay(span.from), to: span.to % 32 === 1 ? monthOfDay(span.to) - 1 : monthOfDay(span.to) };
}

function ordinal(at: Day): number {
  const month = monthOfDay(at);
  return Date.UTC(Math.floor(month / 12), month % 12, at % 32) / 86_400_000;
}

/** Days past the span's completed months; always under 31. */
function leftover(span: Span): number {
  const whole = completed(span);
  const month = monthOfDay(span.from) + whole;
  const of = span.from % 32;
  const anchor = of <= daysIn(month) ? day(month, of) : day(month + 1, 1);
  return Math.max(0, ordinal(span.to) - ordinal(anchor));
}

/** Touching spans merge into one. */
function merge(spans: readonly Span[]): Span[] {
  const sorted = [...spans].filter((one) => one.to > one.from).sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const one of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && one.from <= last.to) {
      out[out.length - 1] = { from: last.from, to: Math.max(last.to, one.to) };
    } else {
      out.push(one);
    }
  }
  return out;
}

/** Both inputs must be merged. */
function subtract(keep: readonly Span[], remove: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const span of keep) {
    let from = span.from;
    for (const cut of remove) {
      if (cut.to <= from || cut.from >= span.to) continue;
      if (cut.from > from) out.push({ from, to: cut.from });
      from = Math.max(from, cut.to);
      if (from >= span.to) break;
    }
    if (from < span.to) out.push({ from, to: span.to });
  }
  return out;
}

/** Leftover days are pooled across spans, a month per 31, so a gap costs only its own days and never overstates. */
function monthsIn(spans: readonly Span[]): number {
  const whole = spans.reduce((sum, span) => sum + completed(span), 0);
  const days = spans.reduce((sum, span) => sum + leftover(span), 0);
  return whole + Math.floor(days / 31);
}

interface AsOf {
  readonly month: Month;
  readonly day?: number;
}

/** Same month, both to the day, end earlier than start. */
function dayBefore(start: Dated, end: Dated | AsOf): boolean {
  const endMonth = 'lo' in end ? end.lo : end.month;
  return start.lo === endMonth && start.day !== undefined && end.day !== undefined && start.day > end.day;
}

/** The shortest span the role's dates allow, or why there is none. */
function roleTime(
  start: string,
  end: string | undefined,
  asOf: AsOf,
): { span: Span; toAsOf: boolean } | { none: 'end before start' | 'starts after asOf' } | null {
  const now = asOf.month;
  const s = monthsOf(start);
  const e = present(end) ? monthsOf(end) : null;
  if (s === null || (present(end) && e === null)) return null;
  if (e !== null && (s.lo > e.hi || dayBefore(s, e))) return { none: 'end before start' };
  if (s.lo > now || dayBefore(s, asOf)) return { none: 'starts after asOf' };
  // The as-of day is not over; with no day, its month is not.
  const until = day(now, asOf.day ?? 1);
  // Year-only start: December of it, or the as-of month if earlier.
  const from = s.yearOnly ? day(Math.min(s.hi, now), 1) : day(s.lo, s.day ?? 1);
  if (e === null) return { span: { from, to: until }, toAsOf: true };
  // Year-only end: to February of it (January counted).
  const after = (month: Month): Day => (e.day === undefined ? day(month + 1, 1) : dayAfter(month, e.day));
  const written = after(e.lo);
  if (written > until) return { span: { from, to: until }, toAsOf: true };
  if (written > from) return { span: { from, to: written }, toAsOf: false };
  // The dates' ranges overlap ("2019" to "2019-03"): take the earliest month
  // both can mean, so the answer is stable across reads.
  const one = Math.max(s.lo, e.lo);
  const first = s.yearOnly ? day(one, 1) : day(one, s.day ?? 1);
  const last = e.yearOnly ? day(one + 1, 1) : after(one);
  return { span: { from: first, to: Math.min(last, until) }, toAsOf: false };
}

/** `asOf` may be any partial date. */
export function computeExperience(document: ProfileDocument, asOf: string): Experience {
  const asOfDate = monthsOf(asOf);
  if (asOfDate === null) throw new Error(`asOf is not a date: ${asOf}`);
  const now = asOfDate.lo;
  const at: AsOf = { month: now, ...(asOfDate.day === undefined ? {} : { day: asOfDate.day }) };
  const until = day(now, at.day ?? 1);
  const roleLines: string[] = [];
  let approximate = false;

  const worked: Span[] = [];
  const roles = document.roles.map((role, i): RoleTenure => {
    const path = `roles[${String(i)}]`;
    const open = !present(role.end);
    const base = { title: role.title, organization: role.organization };
    if (!present(role.start)) {
      roleLines.push(`${path}: no start - not counted`);
      approximate = true;
      return { ...base, current: open, approximate: false };
    }
    const placed = roleTime(role.start, role.end, at);
    if (placed === null) return { ...base, current: open, approximate: false };
    if ('none' in placed) {
      roleLines.push(`${path}: ${placed.none} - not counted`);
      if (placed.none === 'end before start') approximate = true;
      return { ...base, current: open && placed.none !== 'starts after asOf', approximate: false };
    }
    const { span, toAsOf } = placed;
    const months = completed(span);
    const shown = spanMonths(span);
    // No day counted yet (begun on the as-of day): no range.
    const range = span.to > span.from ? { from: showMonth(shown.from), to: showMonth(shown.to) } : {};
    const startYearOnly = role.start.length === 4;
    // A year-only end not before the as-of month is exact: counted to as-of.
    const endYearOnly = present(role.end) && role.end.length === 4 && !toAsOf;
    if (startYearOnly) roleLines.push(`${path}.start: year only - counted from ${showMonth(shown.from)}`);
    if (endYearOnly) roleLines.push(`${path}.end: year only - counted to ${showMonth(shown.to)}`);
    const yearOnly = startYearOnly || endYearOnly;
    if (yearOnly) approximate = true;
    worked.push(span);
    return {
      ...base,
      current: open,
      ...range,
      ...figure(months),
      approximate: yearOnly,
    };
  });

  const allWorked = merge(worked);
  const breakLines: string[] = [];
  const away: Span[] = [];
  document.careerBreaks.forEach((one, i) => {
    const path = `careerBreaks[${String(i)}]`;
    if (!present(one.start)) {
      breakLines.push(`${path}: no start - not taken out, its months stay in the total`);
      approximate = true;
      return;
    }
    const s = monthsOf(one.start);
    const e: Dated | null = present(one.end) ? monthsOf(one.end) : { lo: now, hi: now, yearOnly: false };
    if (s === null || e === null) return;
    if (present(one.end) && (s.lo > e.hi || dayBefore(s, e))) {
      breakLines.push(`${path}: end before start - not taken out, its months stay in the total`);
      approximate = true;
      return;
    }
    if (s.lo > now || dayBefore(s, at)) return;
    // The longest span the dates allow, so the total is never overstated.
    const last = Math.min(e.hi, now);
    const end = e.day === undefined ? day(last + 1, 1) : dayAfter(e.lo, e.day);
    const span = { from: day(s.lo, s.day ?? 1), to: Math.min(end, until) };
    if (span.to <= span.from) return;
    away.push(span);
    // A break over no counted month changes nothing and gets no line.
    if (monthsIn(subtract(allWorked, [span])) === monthsIn(allWorked)) return;
    const endYearOnly = e.yearOnly && e.lo < now;
    if (s.yearOnly) breakLines.push(`${path}.start: year only - taken out from ${showMonth(s.lo)}`);
    if (endYearOnly) breakLines.push(`${path}.end: year only - taken out to ${showMonth(last)}`);
    if (s.yearOnly || endYearOnly) approximate = true;
    if (!present(one.end)) breakLines.push(`${path}: no end - taken out to ${showMonth(last)}`);
  });

  const counted = subtract(allWorked, merge(away));
  const months = monthsIn(counted);
  const first = counted[0];
  const final = counted[counted.length - 1];
  const total: ExperienceTotal = {
    ...figure(months),
    ...(months === 0 || first === undefined || final === undefined
      ? {}
      : { from: showMonth(spanMonths(first).from), to: showMonth(spanMonths(final).to) }),
    approximate,
  };
  return { asOf, total, roles, counting: [...roleLines, ...breakLines] };
}
