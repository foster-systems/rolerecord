// An older stored record in today's shape: version 5's `conflicts` become
// `comments`; version 6's `header.openToOffers` goes.
import { describe, expect, it } from 'vitest';
import { restoreDocument, STORED_DOCUMENT_VERSION, upgradeDocument } from '../../src/index.js';

const CONFLICT = {
  about: 'the title of the 2016-2019 role at Harbourline',
  kind: 'title',
  variants: [
    { value: 'Lead Engineer', source: 'CV', written: '2021' },
    { value: 'Senior Engineer', source: 'LinkedIn' },
  ],
  stored: 'Senior Engineer',
  status: 'confirmed',
  confirmed: '2026-09-30',
};

describe('#247 upgrading a version 5 record [story:R5]', () => {
  it('C1170 - #247 each conflict becomes one comment worded from its fields, and nothing else changes', () => {
    const upgraded = upgradeDocument({ skills: ['Go'], conflicts: [CONFLICT, { ...CONFLICT, kind: 'other', status: 'unconfirmed', confirmed: undefined }] }, 5);
    expect(upgraded).toEqual({
      skills: ['Go'],
      comments: [
        {
          about: 'the title of the 2016-2019 role at Harbourline',
          note: 'Sources differ on the title: CV, 2021: "Lead Engineer"; LinkedIn: "Senior Engineer". The record holds "Senior Engineer"; they confirmed it on 2026-09-30.',
          date: '2026-09-30',
        },
        {
          about: 'the title of the 2016-2019 role at Harbourline',
          note: 'Sources differ: CV, 2021: "Lead Engineer"; LinkedIn: "Senior Engineer". The record holds "Senior Engineer"; not confirmed yet.',
        },
      ],
    });
    expect(upgradeDocument({ skills: [] }, 5)).toEqual({ skills: [] });
    const current = { skills: [], comments: [] };
    expect(upgradeDocument(current, STORED_DOCUMENT_VERSION)).toBe(current);
  });

  it('C1171 - #247 a version 5 export restores in today\'s shape; a version 4 one is still refused', () => {
    const restored = restoreDocument({ tenantId: 'x', exportedAt: '2026-10-02', schemaVersion: 5, document: { skills: [], conflicts: [CONFLICT] } });
    expect(restored).toMatchObject({ comments: [{ about: CONFLICT.about }] });
    expect(restored).not.toHaveProperty('conflicts');
    expect(() => restoreDocument({ tenantId: 'x', exportedAt: '2026-10-02', schemaVersion: 4, document: {} })).toThrow(/predates/);
  });
});

describe('upgrading a version 6 record', () => {
  it('C1612 - the header loses openToOffers and nothing else changes; a version 5 record takes both steps', () => {
    const header = { name: 'Anna Miller', headline: 'Engineer', summary: 'Builds things.' };
    expect(upgradeDocument({ header: { ...header, openToOffers: true }, skills: ['Go'] }, 6)).toEqual({ header, skills: ['Go'] });
    expect(upgradeDocument({ header: { ...header, openToOffers: false }, conflicts: [CONFLICT] }, 5)).toEqual({
      header,
      comments: [expect.objectContaining({ about: CONFLICT.about })],
    });
    const without = { header, skills: [] };
    expect(upgradeDocument(without, 6)).toEqual(without);
    expect(upgradeDocument({ header: 'nonsense' }, 6)).toEqual({ header: 'nonsense' });
    for (let version = 5; version < STORED_DOCUMENT_VERSION; version++) expect(() => upgradeDocument({ header }, version), String(version)).not.toThrow();
  });

  it('C1613 - an export restores from versions 5, 6 and 7 in today\'s shape; 4 and 8 are refused', () => {
    const header = { headline: 'Engineer', summary: 'Builds things.' };
    for (const schemaVersion of [5, 6, 7]) {
      const record = { header: schemaVersion === 7 ? header : { ...header, openToOffers: true } };
      expect(restoreDocument({ tenantId: 'x', exportedAt: '2026-11-11', schemaVersion, record }), String(schemaVersion)).toEqual({ header });
    }
    expect(STORED_DOCUMENT_VERSION).toBe(7);
    for (const schemaVersion of [4, 8]) {
      expect(() => restoreDocument({ tenantId: 'x', exportedAt: '2026-11-11', schemaVersion, record: { header } }), String(schemaVersion)).toThrow();
    }
  });
});
