import { describe, expect, it } from 'vitest';
import { EMPTY_DOCUMENT, validateProfileDocument } from '@graphlog/core';

describe('the empty document (AC1.4)', () => {
  it('C738 - #67 is a header with a blank headline and summary and nine empty arrays', () => {
    expect(EMPTY_DOCUMENT).toEqual({
      header: { headline: '', summary: '' },
      roles: [],
      careerBreaks: [],
      education: [],
      projects: [],
      skills: [],
      certifications: [],
      languages: [],
      stories: [],
      goals: [],
    });
  });

  it('C739 - #67 is accepted by the schema exactly as it stands', () => {
    expect(validateProfileDocument(EMPTY_DOCUMENT)).toBe(true);
    expect(validateProfileDocument.errors ?? []).toEqual([]);
  });
});
