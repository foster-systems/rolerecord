// Years of experience and time in each role, counted from the dates (#86).
//
// `computeExperience` is arithmetic over the roles' and the breaks' own dates
// and an as-of day passed in: calendar months completed, a month written to
// the month covered whole and a date written to the day counted to that day,
// a span still open counted to the as-of day, overlaps once, breaks out of
// the total, never overstated. These cases pin each
// convention in `src/document/tenure.ts` on the smallest document that shows
// it, and the last ones pin what it does not do: read any text, or change the
// document.
import { describe, expect, it } from 'vitest';
import {
  computeExperience,
  EMPTY_DOCUMENT,
  tenureShort,
  tenureText,
  type ProfileDocument,
} from '@graphlog/core';

const AS_OF = '2026-09-25';

type RoleDates = { start?: string; end?: string; title?: string };
type BreakDates = { start?: string; end?: string };

/** A document holding only the dates a case is about. */
function doc(roles: readonly RoleDates[], breaks: readonly BreakDates[] = []): ProfileDocument {
  return {
    ...EMPTY_DOCUMENT,
    roles: roles.map((one, i) => ({
      title: one.title ?? `Role ${String(i)}`,
      organization: `Org ${String(i)}`,
      ...(one.start === undefined ? {} : { start: one.start }),
      ...(one.end === undefined ? {} : { end: one.end }),
      description: '',
      skills: [],
      results: [],
      projects: [],
    })),
    careerBreaks: breaks.map((one) => ({
      type: 'sabbatical' as const,
      ...(one.start === undefined ? {} : { start: one.start }),
      ...(one.end === undefined ? {} : { end: one.end }),
      description: '',
    })),
  };
}

describe('years of experience from the dates (#86) [story:R1]', () => {
  // C1000 - #86. Two jobs held at once count their shared months once, and a
  // month two roles meet in (one ends in June, the next starts in June) once.
  it('C1000 - #86 overlapping roles count their shared months once, in the total only', () => {
    const x = computeExperience(
      doc([
        { start: '2016-06', end: '2020-05' }, // 48 months
        { start: '2019-01', end: '2021-12' }, // 36 months, 17 of them shared
        { start: '2021-12', end: '2022-11' }, // 12 months, Dec 2021 shared
      ]),
      AS_OF,
    );
    expect(x.total).toEqual({
      months: 78,
      text: '6 years 6 months',
      short: '6+ years',
      from: '2016-06',
      to: '2022-11',
      approximate: false,
    });
    // Each role's own time is its own dates, overlap or not.
    expect(x.roles.map((one) => one.months)).toEqual([48, 36, 12]);
    expect(x.roles[0]).toEqual({
      title: 'Role 0',
      organization: 'Org 0',
      current: false,
      from: '2016-06',
      to: '2020-05',
      months: 48,
      text: '4 years',
      short: '4 years',
      approximate: false,
    });
    expect(x.counting).toEqual([]);
  });

  // C1001 - #86. A recorded break is taken out of the total: one inside a job
  // takes its months out, one between jobs covers months no role did and
  // changes nothing. A role's own time is not shortened by a break in it.
  it('C1001 - #86 a career break inside a role is taken out of the total, one between roles changes nothing, and neither shortens a role', () => {
    const roles = [
      { start: '2015-01', end: '2018-12' }, // 48 months
      { start: '2020-01', end: '2021-12' }, // 24 months
    ];
    const plain = computeExperience(doc(roles), AS_OF);
    expect(plain.total.months).toBe(72);

    const between = computeExperience(doc(roles, [{ start: '2019-01', end: '2019-12' }]), AS_OF);
    expect(between.total.months).toBe(72);
    expect(between.total).toMatchObject({ from: '2015-01', to: '2021-12', approximate: false });

    const inside = computeExperience(doc(roles, [{ start: '2016-03', end: '2016-08' }]), AS_OF);
    expect(inside.total).toMatchObject({ months: 66, text: '5 years 6 months', short: '5+ years' });
    expect(inside.roles.map((one) => one.months)).toEqual([48, 24]);

    // Partly inside: only the months a role covered come out.
    const across = computeExperience(doc(roles, [{ start: '2018-10', end: '2019-03' }]), AS_OF);
    expect(across.total.months).toBe(69);
    // At the edges: the first and last month counted move with it.
    const edge = computeExperience(doc(roles, [{ start: '2014-06', end: '2015-02' }]), AS_OF);
    expect(edge.total).toMatchObject({ months: 70, from: '2015-03' });
  });

  // C1002 - #86. A role with no end is current and counts the months
  // completed by the as-of day: its start month whole, the as-of month not.
  // A written span with days counts to the day: 31 Jan to 1 Feb is no whole
  // month (review of 2026-09-25: it was 2). The pilot's own shape:
  // roles from 2016-06 to 25 Sep 2026 are ten years and three months, never
  // the "8 years" a 2024 CV said.
  it('C1002 - #86 a current role counts the months completed by the as-of day and a written span with days counts to the day', () => {
    const x = computeExperience(doc([{ start: '2016-06', end: '2022-03' }, { start: '2022-04-11' }]), AS_OF);
    expect(x.asOf).toBe(AS_OF);
    expect(x.total).toEqual({
      months: 123,
      text: '10 years 3 months',
      short: '10+ years',
      from: '2016-06',
      to: '2026-09',
      approximate: false,
    });
    expect(x.roles[1]).toMatchObject({
      current: true,
      from: '2022-04',
      to: '2026-09',
      months: 53,
      text: '4 years 5 months',
      short: '4+ years',
    });
    expect(x.roles[0]?.current).toBe(false);
    // Two days are no whole month, even across a month's end.
    const twoDays = computeExperience(doc([{ start: '2020-01-31', end: '2020-02-01' }]), AS_OF);
    expect(twoDays.total).toEqual({ months: 0, text: '0 months', short: '0 months', approximate: false });
    expect(twoDays.roles[0]).toMatchObject({ from: '2020-01', to: '2020-02', months: 0 });
    // Written to the month, a span covers both its months.
    expect(computeExperience(doc([{ start: '2020-01', end: '2020-02' }]), AS_OF).total.months).toBe(2);
    // Counted to the day asked for: the same record a year later is a year more.
    expect(computeExperience(doc([{ start: '2016-06' }]), '2027-09-25').total.text).toBe('11 years 3 months');
  });

  // C1003 - #86. The short form rounds down, always: 9 years 7 months is
  // "9+ years", never "10"; "10 years" only for exactly ten; months under a
  // year; one of each is singular. Through the count, a current role from
  // Feb 2017 is 9 years 7 months on 25 Sep 2026.
  it('C1003 - #86 the short form rounds down: 9 years 7 months is 9+ years, never 10, and exactly N years is N years', () => {
    expect(tenureText(115)).toBe('9 years 7 months');
    expect(tenureShort(115)).toBe('9+ years');
    expect(tenureShort(119)).toBe('9+ years');
    expect(tenureShort(120)).toBe('10 years');
    expect(tenureText(120)).toBe('10 years');
    expect(tenureShort(121)).toBe('10+ years');
    expect(tenureText(12)).toBe('1 year');
    expect(tenureShort(12)).toBe('1 year');
    expect(tenureText(13)).toBe('1 year 1 month');
    expect(tenureShort(13)).toBe('1+ years');
    expect(tenureText(7)).toBe('7 months');
    expect(tenureShort(7)).toBe('7 months');
    expect(tenureText(1)).toBe('1 month');
    expect(tenureShort(11)).toBe('11 months');
    expect(tenureText(0)).toBe('0 months');
    expect(tenureShort(0)).toBe('0 months');
    for (let months = 0; months < 600; months += 1) {
      const short = tenureShort(months);
      const years = Number(/^(\d+)\+? years?$/.exec(short)?.[1] ?? 0);
      expect(years * 12, short).toBeLessThanOrEqual(months);
    }
    // And through the count: Feb 2017 to 25 Sep 2026 is 9 years 7 months completed.
    const x = computeExperience(doc([{ start: '2017-02' }]), AS_OF);
    expect(x.total).toMatchObject({ months: 115, text: '9 years 7 months', short: '9+ years' });
    const under = computeExperience(doc([{ start: '2026-03' }]), AS_OF);
    expect(under.total).toMatchObject({ months: 6, text: '6 months', short: '6 months' });
    const exact = computeExperience(doc([{ start: '2016-09' }]), AS_OF);
    expect(exact.total).toMatchObject({ months: 120, text: '10 years', short: '10 years' });
  });

  // C1004 - #86. A date known only to the year never overstates: a role
  // counts the shortest span its dates allow (from December of a start year,
  // to January of an end year), a break takes out the longest (January to
  // December), and each is said in `counting` and marked approximate.
  it('C1004 - #86 a year-only date counts the shortest span for a role and the longest for a break, marked approximate', () => {
    const x = computeExperience(doc([{ start: '2016', end: '2019' }, { start: '2019-06' }]), AS_OF);
    expect(x.roles[0]).toMatchObject({ from: '2016-12', to: '2019-01', months: 26, approximate: true });
    expect(x.roles[1]).toMatchObject({ months: 87, approximate: false });
    expect(x.total).toMatchObject({ months: 26 + 87, from: '2016-12', to: '2026-09', approximate: true });
    expect(x.counting).toEqual([
      'roles[0].start: year only - counted from 2016-12',
      'roles[0].end: year only - counted to 2019-01',
    ]);

    // One year to the same year, or a year to a month in it: one month, the earliest both can mean.
    const same = computeExperience(doc([{ start: '2019', end: '2019' }, { start: '2021', end: '2021-03' }]), AS_OF);
    expect(same.roles.map((one) => [one.from, one.to, one.months])).toEqual([
      ['2019-01', '2019-01', 1],
      ['2021-03', '2021-03', 1],
    ]);
    // A year-only start in the as-of year may be the as-of month: no whole month yet.
    const thisYear = computeExperience(doc([{ start: '2026' }]), AS_OF);
    expect(thisYear.roles[0]).toMatchObject({ current: true, from: '2026-09', months: 0, text: '0 months', approximate: true });
    expect(thisYear.roles[0]?.to).toBe('2026-09');
    expect(thisYear.counting).toEqual(['roles[0].start: year only - counted from 2026-09']);
    // A year-only end after the as-of month is after it whatever month it means: exact.
    expect(computeExperience(doc([{ start: '2025-01', end: '2027' }]), AS_OF)).toMatchObject({
      total: { months: 20, approximate: false },
      counting: [],
    });

    const away = computeExperience(doc([{ start: '2015-01', end: '2020-12' }], [{ start: '2017', end: '2017' }]), AS_OF);
    expect(away.total).toMatchObject({ months: 72 - 12, approximate: true });
    expect(away.roles[0]).toMatchObject({ months: 72, approximate: false });
    expect(away.counting).toEqual([
      'careerBreaks[0].start: year only - taken out from 2017-01',
      'careerBreaks[0].end: year only - taken out to 2017-12',
    ]);
  });

  // C1005 - #86. A role or a break with no start cannot be placed: it counts
  // nothing, is said, and makes the total approximate. The role is still
  // listed, in document order, with no figure of its own; a break's line says
  // its months stay in the total (C1015).
  it('C1005 - #86 an undated role or break counts nothing, is listed in counting and makes the total approximate', () => {
    const x = computeExperience(
      doc([{ start: '2020-01', end: '2020-12' }, {}, { end: '2023-05' }], [{}, { end: '2020-06' }]),
      AS_OF,
    );
    expect(x.total).toMatchObject({ months: 12, approximate: true });
    expect(x.roles).toHaveLength(3);
    expect(x.roles[1]).toEqual({ title: 'Role 1', organization: 'Org 1', current: true, approximate: false });
    expect(x.roles[2]).toEqual({ title: 'Role 2', organization: 'Org 2', current: false, approximate: false });
    expect(x.counting).toEqual([
      'roles[1]: no start - not counted',
      'roles[2]: no start - not counted',
      'careerBreaks[0]: no start - not taken out, its months stay in the total',
      'careerBreaks[1]: no start - not taken out, its months stay in the total',
    ]);
  });

  // C1006 - #86. The edges, each a plain fact about the dates: an end before
  // its start counts nothing; a role starting after the as-of day has not
  // begun, counts nothing, is exact and is not current; an end after it
  // counts to the as-of day; a break with no end is still going on, takes
  // out every month to the as-of one and says so (C1016); a break over no
  // role takes nothing out; a span is never negative.
  it('C1006 - #86 an end before its start, a start after the as-of day, an end after it and an open break are each counted by the dates alone', () => {
    const x = computeExperience(
      doc([
        { start: '2021-05', end: '2020-01' },
        { start: '2027-01' },
        { start: '2027-01', end: '2026-12' },
        { start: '2025-01', end: '2027-06' },
      ]),
      AS_OF,
    );
    expect(x.roles[0]).toEqual({ title: 'Role 0', organization: 'Org 0', current: false, approximate: false });
    expect(x.roles[1]).toMatchObject({ current: false });
    expect(x.roles[1]?.months).toBeUndefined();
    expect(x.roles[3]).toMatchObject({ from: '2025-01', to: '2026-09', months: 20 });
    expect(x.counting).toEqual([
      'roles[0]: end before start - not counted',
      'roles[1]: starts after asOf - not counted',
      'roles[2]: end before start - not counted',
    ]);
    expect(x.total).toMatchObject({ months: 20, approximate: true });
    // A future role alone leaves the figure exact: nothing is unknown, it has not begun.
    expect(computeExperience(doc([{ start: '2020-01', end: '2020-12' }, { start: '2027-01' }]), AS_OF).total).toMatchObject({
      months: 12,
      approximate: false,
    });

    const open = computeExperience(doc([{ start: '2020-01' }], [{ start: '2026-04' }]), AS_OF);
    expect(open.total).toMatchObject({ months: 80 - 5, to: '2026-03', approximate: false });
    expect(open.roles[0]?.months).toBe(80);
    expect(open.counting).toEqual(['careerBreaks[0]: no end - taken out to 2026-09']);

    const nothing = computeExperience(
      doc([{ start: '2020-01', end: '2020-12' }], [{ start: '2010-01', end: '2011-01' }, { start: '2027-01' }, { start: '2022-05', end: '2021-01' }]),
      AS_OF,
    );
    expect(nothing.total).toMatchObject({ months: 12, from: '2020-01', to: '2020-12' });
    expect(nothing.counting).toEqual(['careerBreaks[2]: end before start - not taken out, its months stay in the total']);

    // A break covering every month worked leaves nothing, never less.
    const all = computeExperience(doc([{ start: '2020-01', end: '2020-12' }], [{ start: '2019-01', end: '2021-12' }]), AS_OF);
    expect(all.total).toEqual({ months: 0, text: '0 months', short: '0 months', approximate: false });
  });

  // C1014 - #86. The anniversary month is not a year yet: a role from October
  // 2016 is 9 years 11 months on 25 Sep 2026, "9+ years", and "10 years" from
  // 1 Oct 2026. A start or an end written to the day counts to that day, so a
  // role from 30 Sep 2016 has not completed its September on the 25th. A
  // written end counts to the day after it (C1017), one after the as-of day
  // to the as-of day. A role starting this
  // month has no whole month yet. (Review of 2026-09-25: the as-of month was
  // counted whole and gave "10 years" in the anniversary month.)
  it('C1014 - #86 the as-of month is not counted whole: a role from Oct 2016 is 9+ years on 25 Sep 2026 and 10 years from 1 Oct 2026', () => {
    const october = doc([{ start: '2016-10' }]);
    expect(computeExperience(october, AS_OF).total).toMatchObject({ months: 119, text: '9 years 11 months', short: '9+ years' });
    expect(computeExperience(october, '2026-09-30').total.short).toBe('9+ years');
    expect(computeExperience(october, '2026-10-01').total).toMatchObject({ months: 120, text: '10 years', short: '10 years' });

    // To the day, when the start has one.
    expect(computeExperience(doc([{ start: '2016-09-30' }]), AS_OF).total).toMatchObject({ months: 119, short: '9+ years' });
    expect(computeExperience(doc([{ start: '2016-09-30' }]), '2026-09-30').total).toMatchObject({ months: 120, short: '10 years' });
    expect(computeExperience(doc([{ start: '2016-09-01' }]), AS_OF).total).toMatchObject({ months: 120, short: '10 years' });
    expect(computeExperience(doc([{ start: '2016-10-31' }]), '2026-09-01').total).toMatchObject({ months: 118, text: '9 years 10 months' });
    // An end written to a day in the as-of month counts to that day; one after the as-of day, to the as-of day.
    expect(computeExperience(doc([{ start: '2016-09-20', end: '2026-09-10' }]), AS_OF).total.months).toBe(119);
    expect(computeExperience(doc([{ start: '2016-09-20', end: '2026-12-31' }]), AS_OF).total.months).toBe(120);
    // A written end before the as-of month, to the month: both months counted.
    expect(computeExperience(doc([{ start: '2016-06', end: '2026-08' }]), AS_OF).total.months).toBe(123);
    // An end written as the as-of month is not over yet either.
    expect(computeExperience(doc([{ start: '2016-10', end: '2026-09' }]), AS_OF).total.short).toBe('9+ years');

    // A role starting this month: current, no whole month yet.
    const fresh = computeExperience(doc([{ start: '2026-09-01' }]), AS_OF);
    expect(fresh.roles[0]).toEqual({
      title: 'Role 0',
      organization: 'Org 0',
      current: true,
      from: '2026-09',
      to: '2026-09',
      months: 0,
      text: '0 months',
      short: '0 months',
      approximate: false,
    });
    expect(fresh.total).toEqual({ months: 0, text: '0 months', short: '0 months', approximate: false });

    // Never more whole years than have passed, on any day of a year, for a start on any day.
    for (let day = 1; day <= 28; day += 3) {
      for (let month = 1; month <= 12; month += 1) {
        const asOf = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        for (const start of ['2016-01', '2016-06', '2016-12', '2016-06-15', '2016-12-28']) {
          const x = computeExperience(doc([{ start }]), asOf);
          const [sy, sm, sd = 1] = start.split('-').map(Number) as [number, number, number?];
          const elapsed = (2026 - sy) * 12 + (month - sm) - (day < sd ? 1 : 0);
          // Exactly what a calendar counts to the as-of day, which is not over:
          // no slack for the as-of month counted whole, and no undercount.
          expect(x.total.months, `${start} as of ${asOf}`).toBe(calendarMonths(start, dayBefore(asOf)));
          expect(x.total.months, `${start} as of ${asOf}`).toBe(elapsed);
          expect(Math.floor(x.total.months / 12) * 12, `${start} as of ${asOf}`).toBeLessThanOrEqual(Math.max(0, elapsed));
        }
      }
    }

    // And for a finished role: never more months than a calendar counts from
    // its start to the day after its end, whatever the as-of day after it.
    for (const start of ['2016-01', '2016-06', '2016-06-15', '2016-09-28', '2016-10-26', '2016-12-28']) {
      for (let month = 1; month <= 12; month += 1) {
        for (const endDay of [1, 10, 14, 25, 28, 30]) {
          const end = `2026-${String(month).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
          const exact = calendarMonths(start, end);
          for (const asOf of ['2026-12-31', '2027-01-01', '2030-06-15']) {
            const x = computeExperience(doc([{ start, end }]), asOf);
            expect(x.total.months, `${start} to ${end} as of ${asOf}`).toBe(exact);
            expect(x.roles[0]?.months, `${start} to ${end} as of ${asOf}`).toBe(exact);
          }
        }
      }
    }
  });

  // C1017 - #86. A finished role written to the day counts to the day after
  // its end, the same on every read: it does not grow once its end month has
  // passed, and 9 years 10 months is never "10 years". A month-only end still
  // counts its month. (Review of 2026-09-25: a written end before the as-of
  // month counted both months whole, 118 months became 120 on 1 Oct, and
  // ending a role could give more than keeping it open.)
  it('C1017 - #86 a finished role written to the day counts the same before and after its end month passes, never 10 years for 9 years 10 months', () => {
    const finished = doc([{ start: '2016-10-26', end: '2026-09-10' }]);
    for (const asOf of [AS_OF, '2026-10-01', '2031-01-01']) {
      expect(computeExperience(finished, asOf).total, asOf).toMatchObject({
        months: 118,
        text: '9 years 10 months',
        short: '9+ years',
        from: '2016-10',
        to: '2026-09',
      });
    }
    // The whole last day is worked: 1 Oct 2016 to 30 Sep 2026 is ten years once it is over.
    const full = doc([{ start: '2016-10-01', end: '2026-09-30' }]);
    expect(computeExperience(full, '2026-09-30').total.months).toBe(119);
    expect(computeExperience(full, '2026-10-01').total).toMatchObject({ months: 120, short: '10 years', to: '2026-09' });
    expect(computeExperience(full, '2027-03-01').total.months).toBe(120);
    // Ending earlier never counts more than staying open.
    expect(computeExperience(doc([{ start: '2016-09-30', end: '2026-08-31' }]), AS_OF).total).toMatchObject({ months: 119, short: '9+ years' });
    expect(computeExperience(doc([{ start: '2016-09-30' }]), AS_OF).total).toMatchObject({ months: 119, short: '9+ years' });
    expect(computeExperience(doc([{ start: '2016-10-15', end: '2026-09-10' }]), '2026-10-02').total).toMatchObject({ months: 118, short: '9+ years' });
    expect(computeExperience(doc([{ start: '2016-09', end: '2026-08-10' }]), AS_OF).total).toMatchObject({ months: 119, short: '9+ years' });
    // Two years less a few days is one year and eleven months.
    expect(computeExperience(doc([{ start: '2020-09-19', end: '2022-09-14' }]), '2026-01-01').total).toMatchObject({ months: 23, short: '1+ years' });
    // A start written to the day and an end written to the month: to the end of that month.
    expect(computeExperience(doc([{ start: '2016-09-30', end: '2026-08' }]), AS_OF).total.months).toBe(119);
  });

  // C1018 - #86. Roles and breaks are placed by the days they cover, so a
  // start written to the day neither drops a month it worked nor lets another
  // role or a break count one twice. (Review of 2026-09-25: a role from 30
  // Sep 2016 was placed to Jul 2026, so a role in Aug 2026 made the total
  // "10 years" for 9 years 11 months, a break in Aug 2026 took nothing out,
  // and a role ending in its start month lost Aug 2026 from the total.)
  it('C1018 - #86 a start written to the day is placed by its days: another role or a break in the month before the as-of month is counted once', () => {
    const alone = computeExperience(doc([{ start: '2016-09-30' }]), AS_OF);
    expect(alone.roles[0]).toMatchObject({ from: '2016-09', to: '2026-09', months: 119 });
    expect(alone.total).toMatchObject({ months: 119, from: '2016-09', to: '2026-09' });

    const overlap = computeExperience(doc([{ start: '2016-09-30' }, { start: '2026-08', end: '2026-08' }]), AS_OF);
    expect(overlap.total).toMatchObject({ months: 119, text: '9 years 11 months', short: '9+ years', to: '2026-09' });

    const away = computeExperience(doc([{ start: '2016-09-30' }], [{ start: '2026-08', end: '2026-08' }]), AS_OF);
    expect(away.total).toMatchObject({ months: 118, to: '2026-09', approximate: false });
    expect(away.roles[0]?.months).toBe(119);

    const before = computeExperience(doc([{ start: '2016-06', end: '2016-09' }, { start: '2016-09-30' }]), AS_OF);
    expect(before.total).toMatchObject({ months: 123, text: '10 years 3 months', from: '2016-06', to: '2026-09', approximate: false });

    const mid = computeExperience(doc([{ start: '2016-06-15' }]), '2026-09-10');
    expect(mid.total).toMatchObject({ months: 122, from: '2016-06', to: '2026-09' });
    expect(mid.roles[0]).toMatchObject({ to: '2026-09', months: 122 });

    // A month-only role in the last, partly worked month of a finished role written to the day is counted once.
    const tail = computeExperience(doc([{ start: '2016-09-10', end: '2026-06-20' }, { start: '2026-06', end: '2026-06' }]), AS_OF);
    expect(tail.total.months).toBe(calendarMonths('2016-09-10', '2026-06-30'));
  });

  // C1020 - #86. Each run of days counts its whole months and the days left
  // over from all of them are counted together, a month for every 31, so a
  // gap between jobs or a break takes out no more than its own days. (Review
  // of 2026-09-25: each run floored on its own, a one-month break took out
  // two months and weekend gaps between three jobs cost a month.)
  it('C1020 - #86 a gap between roles or a break takes out no more than its own days: the days left over from every run are counted together', () => {
    const open = computeExperience(doc([{ start: '2016-06-15' }]), AS_OF).total;
    expect(open.months).toBe(123);
    const away = computeExperience(doc([{ start: '2016-06-15' }], [{ start: '2020-03', end: '2020-03' }]), AS_OF);
    expect(away.total).toMatchObject({ months: 122, text: '10 years 2 months', approximate: false });
    expect(away.roles[0]?.months).toBe(123);

    // Weekend gaps between three jobs written to the day cost no whole month.
    const jobs = doc([
      { start: '2016-04-01', end: '2019-03-29' },
      { start: '2019-04-01', end: '2021-06-30' },
      { start: '2021-07-05' },
    ]);
    const continuous = computeExperience(doc([{ start: '2016-04' }]), AS_OF).total.months;
    expect(continuous).toBe(125);
    expect(computeExperience(jobs, AS_OF).total).toMatchObject({ months: 125, from: '2016-04', to: '2026-09' });
    // A one-day gap is one day, not a month.
    const gap = computeExperience(doc([{ start: '2016-04-01', end: '2019-04-13' }, { start: '2019-04-15' }]), AS_OF);
    const none = computeExperience(doc([{ start: '2016-04-01', end: '2019-04-14' }, { start: '2019-04-15' }]), AS_OF);
    expect(gap.total.months).toBe(none.total.months);

    // Still low, never high: gaps of a few days between up to five jobs lose
    // at most one month against the same career with the gaps filled, and
    // never count more than it.
    for (let i = 0; i < 400; i += 1) {
      let at = Date.UTC(2010 + (i % 5), i % 12, 1 + (i % 28));
      const roles: RoleDates[] = [];
      for (let k = 0; k < 2 + (i % 4); k += 1) {
        const end = at + (30 + ((i * 37 + k * 101) % 900)) * 86_400_000;
        roles.push({ start: isoDay(at), end: isoDay(end) });
        at = end + (1 + ((i + k) % 6)) * 86_400_000;
      }
      const split = computeExperience(doc(roles), AS_OF).total.months;
      const filled = computeExperience(doc([...roles, { start: roles[0]!.start!, end: roles[roles.length - 1]!.end! }]), AS_OF).total.months;
      expect(split, JSON.stringify(roles)).toBeLessThanOrEqual(filled);
      expect(filled - split, JSON.stringify(roles)).toBeLessThanOrEqual(1);
    }
  });

  // C1021 - #86. The range beside a figure is the dates it runs between, as
  // a CV writes a role's dates, not a count: from the month of the first day
  // counted to the month of the last - a written end's own month, or the
  // month of the day before the as-of day while it is still going on.
  // (Review of 2026-09-25: the last month completed ended a current career
  // in August on 25 Sep and a role ending 5 Nov in October, beside a row
  // that said November.)
  it('C1021 - #86 the range beside a figure is the months of its first and last day counted: a career still going on runs to the as-of month, a written end to its own month', () => {
    const now = computeExperience(doc([{ start: '2016-06' }]), AS_OF);
    expect(now.total).toMatchObject({ months: 123, from: '2016-06', to: '2026-09' });
    expect(now.roles[0]).toMatchObject({ current: true, from: '2016-06', to: '2026-09' });
    // On the 1st, the as-of day is not over: the last day counted is the 30th before it.
    expect(computeExperience(doc([{ start: '2016-06' }]), '2026-10-01').total).toMatchObject({ months: 124, to: '2026-09' });

    const ended = computeExperience(doc([{ start: '2021-03', end: '2023-11-05' }, { start: '2012', end: '2014' }]), AS_OF);
    expect(ended.roles[0]).toMatchObject({ from: '2021-03', to: '2023-11', months: 32 });
    expect(ended.roles[1]).toMatchObject({ from: '2012-12', to: '2014-01', months: 14, approximate: true });
    expect(ended.total).toMatchObject({ from: '2012-12', to: '2023-11' });
    expect(computeExperience(doc([{ start: '2016-06', end: '2022-03' }]), AS_OF).total).toMatchObject({ from: '2016-06', to: '2022-03', months: 70 });
    // An end in the as-of month before the as-of day ends in that month.
    expect(computeExperience(doc([{ start: '2016-10-26', end: '2026-09-10' }]), AS_OF).total).toMatchObject({ months: 118, to: '2026-09' });

    // The range is dates, not a count: a start late in its month shows its
    // month and the count is the months completed, 9 years 11 months.
    const late = computeExperience(doc([{ start: '2016-09-30' }]), AS_OF).total;
    expect(late).toMatchObject({ months: 119, text: '9 years 11 months', short: '9+ years', from: '2016-09', to: '2026-09' });
  });

  // C1022 - #86. A break written to the day is placed by its days, as a role
  // is, so it takes out what the same days left as a gap between two roles
  // would; one written to the month still takes out its whole month (C1020).
  // (Review of 2026-09-25: every break took out whole months, so a 2-day
  // break cost 2 months and four days off turned "10 years" into "9+ years".)
  it('C1022 - #86 a break written to the day takes out its own days, the same as a gap of those days between roles', () => {
    const year = computeExperience(doc([{ start: '2016-01-01', end: '2016-12-31' }], [{ start: '2016-06-30', end: '2016-07-01' }]), AS_OF);
    const yearGap = computeExperience(doc([{ start: '2016-01-01', end: '2016-06-29' }, { start: '2016-07-02', end: '2016-12-31' }]), AS_OF);
    expect(year.total).toMatchObject({ months: 11, approximate: false });
    expect(year.total.months).toBe(yearGap.total.months);
    expect(year.roles[0]?.months).toBe(12);

    const decade = computeExperience(doc([{ start: '2016-10' }], [{ start: '2021-03-30', end: '2021-04-02' }]), '2026-10-05');
    const decadeGap = computeExperience(doc([{ start: '2016-10', end: '2021-03-29' }, { start: '2021-04-03' }]), '2026-10-05');
    expect(decade.total).toMatchObject({ months: 120, short: '10 years', approximate: false });
    expect(decade.total.months).toBe(decadeGap.total.months);
    expect(decade.counting).toEqual([]);

    expect(computeExperience(doc([{ start: '2016-01' }], [{ start: '2020-03-15', end: '2020-03-16' }]), AS_OF).total.months).toBe(128);
    // A break in the as-of month leaves the range at the as-of month when days after it are counted.
    expect(computeExperience(doc([{ start: '2016-01' }], [{ start: '2026-09-01', end: '2026-09-10' }]), AS_OF).total).toMatchObject({ months: 128, to: '2026-09' });
    // A break starting on the as-of day has taken out no day yet.
    const today = computeExperience(doc([{ start: '2016-09-10' }], [{ start: '2026-09-25' }]), AS_OF);
    expect(today.total).toMatchObject({ months: 120, to: '2026-09' });
    expect(today.counting).toEqual([]);
  });

  // C1023 - #86. A role begun on the as-of day, or in the as-of month read on
  // the 1st, is current and has counted no day: 0 months and no range, never
  // a range that ends before it starts. (Review of 2026-09-25: a role from
  // 2026-09 read on 1 Sep 2026 showed from 2026-09 to 2026-08.)
  it('C1023 - #86 a role that has counted no day yet shows no range: a start in the as-of month read on the 1st', () => {
    const zero = { title: 'Role 0', organization: 'Org 0', current: true, months: 0, text: '0 months', short: '0 months' };
    expect(computeExperience(doc([{ start: '2026-09' }]), '2026-09-01').roles[0]).toEqual({ ...zero, approximate: false });
    expect(computeExperience(doc([{ start: '2026-09-01' }]), '2026-09-01').roles[0]).toEqual({ ...zero, approximate: false });
    expect(computeExperience(doc([{ start: '2026-09-25' }]), AS_OF).roles[0]).toEqual({ ...zero, approximate: false });
    const yearOnly = computeExperience(doc([{ start: '2024' }]), '2024-06-01');
    expect(yearOnly.roles[0]).toEqual({ ...zero, approximate: true });
    expect(yearOnly.total).toEqual({ months: 0, text: '0 months', short: '0 months', approximate: true });
    // The next day it has a range.
    expect(computeExperience(doc([{ start: '2026-09' }]), '2026-09-02').roles[0]).toMatchObject({ from: '2026-09', to: '2026-09', months: 0 });
  });

  // C1019 - #86. Two dates in the same month are ordered by their days when
  // both have one: a role from 28 Sep has not begun on 25 Sep and is not
  // current, and a role or a break from 20 Mar to 10 Mar ends before it
  // starts. (Review of 2026-09-25: both compared months only.)
  it('C1019 - #86 dates in the same month are ordered by their days: a role from later in the as-of month is not current, and an end days before its start is before it', () => {
    const later = computeExperience(doc([{ start: '2026-09-28' }]), AS_OF);
    expect(later.roles[0]).toEqual({ title: 'Role 0', organization: 'Org 0', current: false, approximate: false });
    expect(later.counting).toEqual(['roles[0]: starts after asOf - not counted']);
    expect(later.total).toMatchObject({ months: 0, approximate: false });
    // Starting on the as-of day it has begun.
    expect(computeExperience(doc([{ start: '2026-09-25' }]), AS_OF).roles[0]).toMatchObject({ current: true, months: 0 });

    const backwards = computeExperience(doc([{ start: '2020-03-20', end: '2020-03-10' }]), AS_OF);
    expect(backwards.roles[0]).toEqual({ title: 'Role 0', organization: 'Org 0', current: false, approximate: false });
    expect(backwards.counting).toEqual(['roles[0]: end before start - not counted']);

    const gap = computeExperience(doc([{ start: '2019-01', end: '2021-12' }], [{ start: '2020-03-20', end: '2020-03-10' }]), AS_OF);
    expect(gap.total).toMatchObject({ months: 36, approximate: true });
    expect(gap.counting).toEqual(['careerBreaks[0]: end before start - not taken out, its months stay in the total']);
    // A break from later in the as-of month takes nothing out yet.
    const soon = computeExperience(doc([{ start: '2016-09-10' }], [{ start: '2026-09-28' }]), AS_OF);
    expect(soon.total.months).toBe(120);
    expect(soon.counting).toEqual([]);
  });

  // C1015 - #86. A break that cannot be placed - no start, or an end before
  // its start - is not taken out, so the total may be high, not low: its line
  // says its months stay in the total, so the assistant can tell it from a
  // total that is only low. A year-only break over no counted month changes
  // nothing and says nothing.
  it('C1015 - #86 a break that cannot be placed says its months stay in the total, and a year-only break over no role says nothing', () => {
    const unplaced = computeExperience(doc([{ start: '2016-06' }], [{ end: '2020-12' }]), AS_OF);
    expect(unplaced.total).toMatchObject({ months: 123, short: '10+ years', approximate: true });
    expect(unplaced.counting).toEqual(['careerBreaks[0]: no start - not taken out, its months stay in the total']);
    const backwards = computeExperience(doc([{ start: '2016-06' }], [{ start: '2021-06', end: '2020-12' }]), AS_OF);
    expect(backwards.total).toMatchObject({ months: 123, approximate: true });
    expect(backwards.counting).toEqual(['careerBreaks[0]: end before start - not taken out, its months stay in the total']);

    // Before any role, or after a role ended: nothing to take out, whatever month the year means.
    const before = computeExperience(doc([{ start: '2016-06' }], [{ start: '2010', end: '2012' }]), AS_OF);
    expect(before.total).toMatchObject({ months: 123, approximate: false });
    expect(before.counting).toEqual([]);
    // One that does meet a role is still said.
    const meets = computeExperience(doc([{ start: '2016-06' }], [{ start: '2015', end: '2016' }]), AS_OF);
    expect(meets.total).toMatchObject({ months: 123 - 7, from: '2017-01', approximate: true });
    expect(meets.counting).toEqual([
      'careerBreaks[0].start: year only - taken out from 2015-01',
      'careerBreaks[0].end: year only - taken out to 2016-12',
    ]);
  });

  // C1016 - #86. A break with no end is still going on and takes out every
  // month to the as-of one; when that takes out months a role counted, the
  // line says so with the month it runs to, since the total is then short of
  // a current role's own time. A break with no end over no counted month
  // says nothing. (Review of 2026-09-25: an open break silently took 6.5
  // years out of a current role's total.)
  it('C1016 - #86 a break with no end that takes out counted months is said, with the month it is taken out to', () => {
    const x = computeExperience(doc([{ start: '2016-06' }], [{ start: '2020-01' }]), AS_OF);
    expect(x.total).toEqual({
      months: 43,
      text: '3 years 7 months',
      short: '3+ years',
      from: '2016-06',
      to: '2019-12',
      approximate: false,
    });
    expect(x.roles[0]).toMatchObject({ current: true, months: 123 });
    expect(x.counting).toEqual(['careerBreaks[0]: no end - taken out to 2026-09']);

    // A new current role after a break left open.
    const later = computeExperience(doc([{ start: '2016-06', end: '2023-01' }, { start: '2024-02' }], [{ start: '2023-01' }]), AS_OF);
    expect(later.total).toMatchObject({ months: 79, to: '2022-12' });
    expect(later.roles[1]).toMatchObject({ current: true, months: 31 });
    expect(later.counting).toEqual(['careerBreaks[0]: no end - taken out to 2026-09']);

    // On a break now, after the last role ended: nothing counted is taken out.
    const now = computeExperience(doc([{ start: '2016-06', end: '2025-12' }], [{ start: '2026-01' }]), AS_OF);
    expect(now.total).toMatchObject({ months: 115, approximate: false });
    expect(now.counting).toEqual([]);
  });

  // C1007 - #86 #89. The count reads dates and nothing else: a summary saying
  // "8 years of experience" and a description saying "since 2019" change
  // nothing, and neither is flagged. The document is not changed, and the
  // same document and day give the same answer.
  it('C1007 - #86 #89 the count reads no text and changes nothing: a stale years figure in the summary or a description makes no difference', () => {
    const dated = doc([{ start: '2016-06', end: '2020-12' }, { start: '2021-01' }]);
    const worded: ProfileDocument = {
      ...dated,
      header: { headline: 'Designer', summary: 'Designer with 8 years of experience.' },
      roles: dated.roles.map((one) => ({ ...one, description: 'Design lead since 2019, for the last 2.5 years.' })),
    };
    const frozen = structuredClone(worded);
    deepFreeze(frozen);
    const x = computeExperience(frozen, AS_OF);
    expect(x).toEqual(computeExperience(dated, AS_OF));
    expect(x.counting).toEqual([]);
    expect(frozen).toEqual(worded);
    expect(computeExperience(frozen, AS_OF)).toEqual(x);
    expect(JSON.stringify(x)).not.toContain('8 years');
  });

  // C1008 - #86. The empty shell counts nothing and says nothing about it.
  it('C1008 - #86 the empty document is zero months with nothing to say', () => {
    expect(computeExperience(EMPTY_DOCUMENT, AS_OF)).toEqual({
      asOf: AS_OF,
      total: { months: 0, text: '0 months', short: '0 months', approximate: false },
      roles: [],
      counting: [],
    });
  });
});

/**
 * Months a calendar counts from `start` to the day after `end`, by adding
 * months to the start day until it passes that day: the reference the sweep
 * is checked against, independent of the code under test. Start days are
 * 28 or less, so adding a month never rolls into the next.
 */
function calendarMonths(start: string, end: string): number {
  const [sy, sm, sd = 1] = start.split('-').map(Number) as [number, number, number?];
  const [ey, em, ed] = end.split('-').map(Number) as [number, number, number];
  const after = Date.UTC(ey, em - 1, ed + 1);
  let n = 0;
  while (Date.UTC(sy, sm - 1 + n + 1, sd) <= after) n += 1;
  return n;
}

/** A UTC time as its day, `YYYY-MM-DD`. */
function isoDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** The day before a `YYYY-MM-DD` day, `YYYY-MM-DD`. */
function dayBefore(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}
