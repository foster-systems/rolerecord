// No `Buffer` without `nodejs_compat`; `TextEncoder` gives the same count.
const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}
