import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PROFILE_SCHEMA, STORED_DOCUMENT_VERSION } from '@graphlog/core';
import * as payloads from '../src/payload.js';
import {
  exportCareerRecordPayloadSchema,
  getCareerRecordPayloadSchema,
  getCareerSchemaPayloadSchema,
  importCareerRecordPayloadSchema,
  listCareerVersionsPayloadSchema,
  restoreCareerVersionPayloadSchema,
  saveCareerRecordPayloadSchema,
  showCareerHomePayloadSchema,
  showCareerRecordPayloadSchema,
} from '../src/payload.js';

const RECORD: Record<string, unknown> = {
  header: { headline: 'Backend engineer, payments', summary: 'Ten years on payments.' },
  roles: [],
  careerBreaks: [],
  education: [],
  projects: [],
  skills: [],
  certifications: [],
  languages: [],
  stories: [],
  goals: [],
};

const WRITE = { changes: [{ path: 'header', value: RECORD['header'] }], baseVersion: 3, note: 'added the Premco role' };

describe('the tools that take nothing', () => {
  // The SDK rebuilds an `inputSchema` shape as its own plain object schema, so
  // unknown keys are stripped before a handler runs.
  it('C787 - #67 the seven tools that take no argument take an empty object', () => {
    for (const [name, schema] of [
      ['get_career_record', getCareerRecordPayloadSchema],
      ['get_career_schema', getCareerSchemaPayloadSchema],
      ['show_career_home', showCareerHomePayloadSchema],
      ['show_career_record', showCareerRecordPayloadSchema],
      ['list_career_versions', listCareerVersionsPayloadSchema],
      ['export_career_record', exportCareerRecordPayloadSchema],
    ] as const) {
      expect(schema.safeParse({}).success, name).toBe(true);
      expect(schema.safeParse({ profile: 'default' }).success, name).toBe(false);
    }
  });
});

describe('save_career_record (AC4.2)', () => {
  it('C788 - #67 #595 wants the changes, the base version and a note that says something', () => {
    expect(saveCareerRecordPayloadSchema.safeParse(WRITE).success).toBe(true);
    for (const key of ['changes', 'baseVersion', 'note']) {
      const { [key]: _absent, ...missing } = WRITE as Record<string, unknown>;
      expect(saveCareerRecordPayloadSchema.safeParse(missing).success, key).toBe(false);
    }
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, note: '   ' }).success).toBe(false);
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, changes: [] }).success).toBe(false);
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, record: RECORD }).success).toBe(false);
  });

  it('C789 - #67 takes base version 0, which is what a store never written reports', () => {
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, baseVersion: 0 }).success).toBe(true);
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, baseVersion: -1 }).success).toBe(false);
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, baseVersion: 1.5 }).success).toBe(false);
  });

  // The SDK's own refusal would only say "Invalid input"; `putDocument` refuses
  // by the deepest path instead.
  it('C790 - #67 #247 #595 takes any value at a path and leaves refusing it to the write path', () => {
    const role = {
      title: 'Senior Backend Engineer',
      organization: 'Premco',
      start: '2020-03',
      description: 'ran the payments platform',
      skills: [],
      results: [],
      projects: [],
    };
    const { goals: _absent, ...short } = RECORD;
    const { title: _untitled, ...untitled } = role;
    for (const value of [role, { ...role, seniority: 'senior' }, untitled, short, {}, 'my CV', null]) {
      expect(
        saveCareerRecordPayloadSchema.safeParse({ ...WRITE, changes: [{ path: 'roles[0]', value }] }).success,
        JSON.stringify(value).slice(0, 60),
      ).toBe(true);
    }
    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, changes: [{ path: 'roles[0]x', value: role }] }).success).toBe(true);

    expect(saveCareerRecordPayloadSchema.safeParse({ ...WRITE, baseVersion: 'three' }).success).toBe(
      false,
    );
  });
});

describe('restore_career_version and import_career_record (AC4.4, AC4.5)', () => {
  it('C791 - #67 restore_career_version wants a whole number and leaves the range to the tool', () => {
    expect(restoreCareerVersionPayloadSchema.safeParse({ version: 3 }).success).toBe(true);
    expect(restoreCareerVersionPayloadSchema.safeParse({ version: 99 }).success).toBe(true);
    expect(restoreCareerVersionPayloadSchema.safeParse({ version: 2.5 }).success).toBe(false);
    expect(restoreCareerVersionPayloadSchema.safeParse({ version: '3' }).success).toBe(false);
    expect(restoreCareerVersionPayloadSchema.safeParse({}).success).toBe(false);
  });

  it('C792 - #67 import_career_record takes the export envelope whole, document and all', () => {
    const file = {
      tenantId: 'tenant-1',
      exportedAt: '2026-09-16T12:00:00.000Z',
      schemaVersion: STORED_DOCUMENT_VERSION,
      document: RECORD,
    };
    expect(importCareerRecordPayloadSchema.safeParse({ export: file }).success).toBe(true);
    expect(importCareerRecordPayloadSchema.safeParse({}).success).toBe(false);
    // `restoreDocument` checks the envelope's keys; `putDocument` the document.
    expect(
      importCareerRecordPayloadSchema.safeParse({ export: { ...file, document: {} } }).success,
    ).toBe(true);
    expect(importCareerRecordPayloadSchema.safeParse({ export: { ...file, tenantId: 7 } }).success).toBe(
      true,
    );
    expect(importCareerRecordPayloadSchema.safeParse({ export: 'file' }).success).toBe(false);
  });

  // The daily R2 dump adds the store's version counter; `restoreDocument` gates the schema version.
  it('C793 - #67 lets the envelope carry an extra key and any schema version', () => {
    const file = {
      tenantId: 'tenant-1',
      exportedAt: '2026-09-16T12:00:00.000Z',
      schemaVersion: 4,
      document: RECORD,
      version: 12,
    };
    const parsed = importCareerRecordPayloadSchema.safeParse({ export: file });
    expect(parsed.success).toBe(true);
    expect((parsed.data?.export as Record<string, unknown>)['version']).toBe(12);
  });
});

describe('what a client is shown', () => {
  // The published JSON Schema, not the Zod object, is what a client model reads.
  it('C794 - #67 #247 #595 every argument carries its sentence and the record is the strict schema itself, under $defs', () => {
    const published = z.toJSONSchema(saveCareerRecordPayloadSchema, { io: 'input' }) as unknown as {
      properties: Record<string, { description?: string; items?: { properties: Record<string, { description?: string }>; required: string[] } }>;
      required: string[];
      $defs: Record<string, { properties?: Record<string, unknown> }>;
    };
    expect(published.required.sort()).toEqual(['baseVersion', 'changes', 'note']);
    for (const argument of ['changes', 'baseVersion', 'note']) {
      expect(published.properties[argument]?.description ?? '', argument).not.toBe('');
    }
    const change = published.properties['changes']?.items;
    expect(change?.required.sort()).toEqual(['path', 'value']);
    for (const part of ['path', 'value']) expect(change?.properties[part]?.description ?? '', part).not.toBe('');

    const { $schema: _schema, $id: _id, $defs, ...record } = PROFILE_SCHEMA as Record<string, unknown>;
    expect(published.$defs).toEqual({ ...($defs as object), record });
    for (const section of Object.keys(RECORD)) {
      expect(published.$defs['record']?.properties?.[section], section).toBeDefined();
    }

    const imported = z.toJSONSchema(importCareerRecordPayloadSchema, { io: 'input' }) as unknown as {
      properties: Record<string, { description?: string }>;
    };
    expect(imported.properties['export']?.description ?? '').not.toBe('');
  });

  it('C795 - #67 #247 the tool layer publishes ten payloads and nothing of the retired tools', async () => {
    const core = (await import('@graphlog/core')) as unknown as Record<string, unknown>;
    const surface = payloads as unknown as Record<string, unknown>;
    for (const here of [
      'getCareerRecordPayloadSchema',
      'getCareerSchemaPayloadSchema',
      'saveCareerRecordPayloadSchema',
      'checkCareerRecordPayloadSchema',
      'showCareerHomePayloadSchema',
      'showCareerRecordPayloadSchema',
      'listCareerVersionsPayloadSchema',
      'restoreCareerVersionPayloadSchema',
      'exportCareerRecordPayloadSchema',
      'importCareerRecordPayloadSchema',
    ]) {
      expect(surface[here], here).toBeDefined();
      expect(core[here], here).toBeUndefined();
    }
    for (const gone of [
      'getCareerSubscriptionPayloadSchema',
      'saveCareerApplicationsPayloadSchema',
      'listCareerApplicationsPayloadSchema',
      'getCareerApplicationPayloadSchema',
      'getDocumentPayloadSchema',
      'putDocumentPayloadSchema',
      'listVersionsPayloadSchema',
      'restoreVersionPayloadSchema',
      'exportCareerPayloadSchema',
      'restoreCareerPayloadSchema',
      'profileDocumentInputSchema',
      'addEventPayloadSchema',
      'amendEventPayloadSchema',
      'deleteEventPayloadSchema',
      'amendEntityPayloadSchema',
      'deleteEntityPayloadSchema',
      'findEntitiesPayloadSchema',
      'getEntityPayloadSchema',
      'getProfilePayloadSchema',
      'timelineViewPayloadSchema',
      'exportPayloadSchema',
      'restorePayloadSchema',
    ]) {
      expect(surface[gone], gone).toBeUndefined();
      expect(core[gone], gone).toBeUndefined();
    }
  });
});
