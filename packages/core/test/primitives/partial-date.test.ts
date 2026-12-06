import { describe, expect, it } from 'vitest';
import { daysInMonth, earliestDay, isRealDate, latestDay, partialDateSchema } from '@graphlog/core';

describe('daysInMonth', () => {
  it('handles ordinary months', () => {
    expect(daysInMonth(2021, 1)).toBe(31);
    expect(daysInMonth(2021, 4)).toBe(30);
  });

  it('handles leap years including the century rules', () => {
    expect(daysInMonth(2021, 2)).toBe(28);
    expect(daysInMonth(2020, 2)).toBe(29);
    expect(daysInMonth(1900, 2)).toBe(28);
    expect(daysInMonth(2000, 2)).toBe(29);
  });
});

describe('isRealDate', () => {
  it('accepts every precision', () => {
    expect(isRealDate('2019')).toBe(true);
    expect(isRealDate('2019-03')).toBe(true);
    expect(isRealDate('2019-03-14')).toBe(true);
  });

  it('rejects days that do not exist', () => {
    expect(isRealDate('2019-02-30')).toBe(false);
    expect(isRealDate('2021-02-29')).toBe(false);
    expect(isRealDate('2020-02-29')).toBe(true);
  });
});

describe('partialDateSchema', () => {
  it.each(['2019', '2019-03', '2019-03-14'])('accepts %s', (value) => {
    expect(partialDateSchema.safeParse(value).success).toBe(true);
  });

  it.each(['19', '2019-3', '2019-13', '2019-00', '2019-03-32', '2019/03', 'March 2019', ''])(
    'rejects %s',
    (value) => {
      expect(partialDateSchema.safeParse(value).success).toBe(false);
    },
  );

  it('rejects a well-formed but impossible day', () => {
    expect(partialDateSchema.safeParse('2019-02-31').success).toBe(false);
  });
});

describe('earliestDay / latestDay', () => {
  it('expands a bare year to its full span', () => {
    expect(earliestDay('2019')).toBe('2019-01-01');
    expect(latestDay('2019')).toBe('2019-12-31');
  });

  it('expands a year-month to that month', () => {
    expect(earliestDay('2019-03')).toBe('2019-03-01');
    expect(latestDay('2019-03')).toBe('2019-03-31');
    expect(latestDay('2019-02')).toBe('2019-02-28');
    expect(latestDay('2020-02')).toBe('2020-02-29');
  });

  it('leaves a full date alone', () => {
    expect(earliestDay('2019-03-14')).toBe('2019-03-14');
    expect(latestDay('2019-03-14')).toBe('2019-03-14');
  });

  it('produces bounds that compare correctly as plain strings', () => {
    expect(earliestDay('2019') <= latestDay('2019-06')).toBe(true);
    expect(earliestDay('2020') <= latestDay('2019')).toBe(false);
  });
});
