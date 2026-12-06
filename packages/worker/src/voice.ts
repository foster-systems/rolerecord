// Tool answers and refusals state facts about the call and never explain
// RoleRecord: a model repeats what it is told, so a policy becomes what the person
// hears. `descriptions.test.ts` asserts none of these phrases appear. Each is a
// tell of a text explaining itself: a reason, a storage policy, RoleRecord's
// behaviour narrated back, or the server's existence.
export const POLICY_NARRATION: readonly string[] = [
  'because',
  'by design',
  'deliberately',
  'stores no',
  'stores none',
  'stores nothing',
  'refuses',
  'refused',
  'the server',
  'on the server',
  'for good',
  'cannot be undone',
];

/** Whole-word and case-insensitive, in list order. */
export function narrationIn(text: string): string[] {
  return POLICY_NARRATION.filter((phrase) =>
    new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text),
  );
}
