import { z } from 'zod';

/** A date at the precision the person knew it: YYYY, YYYY-MM or YYYY-MM-DD. Never pad missing parts. */
export type PartialDate = string;

export const PARTIAL_DATE_RE = /^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

/** `month` is 1-based. */
export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Shape-checks and then calendar-checks, so 2019-02-31 is rejected. */
export function isRealDate(value: string): boolean {
  if (!PARTIAL_DATE_RE.test(value)) return false;
  if (value.length !== 10) return true;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return day <= daysInMonth(year, month);
}

export const partialDateSchema = z
  .string()
  .regex(PARTIAL_DATE_RE, 'expected YYYY, YYYY-MM, or YYYY-MM-DD')
  .refine(isRealDate, 'not a real calendar date');

/** The first day the partial date could mean, as YYYY-MM-DD. */
export function earliestDay(date: PartialDate): string {
  if (date.length === 4) return `${date}-01-01`;
  if (date.length === 7) return `${date}-01`;
  return date;
}

/** The last day the partial date could mean, as YYYY-MM-DD. */
export function latestDay(date: PartialDate): string {
  if (date.length === 4) return `${date}-12-31`;
  if (date.length === 7) {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    return `${date}-${String(daysInMonth(year, month)).padStart(2, '0')}`;
  }
  return date;
}
