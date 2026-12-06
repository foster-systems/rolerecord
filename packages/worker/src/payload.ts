// The record is published as `docs/profile-schema.json` itself, under
// `save_career_record`'s `$defs.record`, beside the schema's own `$defs`; a
// change's value is parsed as `unknown`: the SDK checks arguments before a
// handler runs, and a bad value must reach `applyChanges` and `putDocument`,
// whose refusals name the path or field. The export is a loose object for the
// same reason; `restoreDocument` checks it.
// No `$schema` is published, so clients read JSON Schema 2020-12, the record's dialect.
import { z } from 'zod';
import { PROFILE_SCHEMA } from '@graphlog/core';
import TEXT from './surface-text.json' with { type: 'json' };

const { $schema: _schema, $id: _id, $defs, ...RECORD_SCHEMA } = PROFILE_SCHEMA as Record<string, unknown>;
// `undefined` takes a key the converter writes out of the published schema.
const DIALECT = { $schema: undefined };
const noArguments = () => z.strictObject({}).meta({ ...DIALECT, properties: undefined });

export const getCareerRecordPayloadSchema = noArguments();
export const getCareerSchemaPayloadSchema = noArguments();
export const listCareerVersionsPayloadSchema = noArguments();
export const exportCareerRecordPayloadSchema = noArguments();
export const showCareerHomePayloadSchema = noArguments();
export const showCareerRecordPayloadSchema = noArguments();

/** `baseVersion` takes 0: a store nobody has written reports version 0, and the first save quotes it. */
export const saveCareerRecordPayloadSchema = z
  .strictObject({
    baseVersion: z
      .number()
      .int()
      .min(0)
      .describe(TEXT.tools.save_career_record.arguments.baseVersion),
    note: z
      .string()
      .trim()
      .min(1)
      .describe(TEXT.tools.save_career_record.arguments.note),
    changes: z
      .array(
        z.strictObject({
          path: z.string().describe(TEXT.tools.save_career_record.arguments.path),
          value: z.unknown().describe(TEXT.tools.save_career_record.arguments.value),
        }),
      )
      .min(1)
      .describe(TEXT.tools.save_career_record.arguments.changes),
  })
  .meta({ ...DIALECT, $defs: { ...($defs as object), record: RECORD_SCHEMA } });
export type SaveCareerRecordPayload = z.infer<typeof saveCareerRecordPayloadSchema>;

/** A loose object, as the export: the one published copy of the record's schema is `save_career_record`'s. */
export const checkCareerRecordPayloadSchema = z
  .strictObject({
    record: z.looseObject({}).describe(TEXT.tools.check_career_record.arguments.record),
  })
  .meta(DIALECT);
export type CheckCareerRecordPayload = z.infer<typeof checkCareerRecordPayloadSchema>;

/** A version outside the kept range is the tool's to refuse, with the range. */
export const restoreCareerVersionPayloadSchema = z
  .strictObject({
    version: z
      .number()
      .int()
      .describe(TEXT.tools.restore_career_version.arguments.version),
  })
  .meta(DIALECT);
export type RestoreCareerVersionPayload = z.infer<typeof restoreCareerVersionPayloadSchema>;

export const importCareerRecordPayloadSchema = z
  .strictObject({
    export: z
      .looseObject({})
      .describe(TEXT.tools.import_career_record.arguments.export),
  })
  .meta(DIALECT);
export type ImportCareerRecordPayload = z.infer<typeof importCareerRecordPayloadSchema>;
