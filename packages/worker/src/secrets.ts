// No issued secret is ever stored: only its SHA-256 digest, so a leaked registry
// authorizes nobody. Comparisons are constant-time; `===` leaks how much matched.

const encoder = new TextEncoder();

/** Lower-case hex. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Synchronous, so a Durable Object can compare with no `await` between its read
// and its write. The length guard keeps a malformed row from throwing.
export function digestsMatch(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

// Digests first: `timingSafeEqual` refuses unequal lengths, and refusing early leaks the length.
export async function secretsMatch(offered: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(offered)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// The prefix (`glg_` for an access code) makes a secret recognisable when pasted.
export function newSecret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64url = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${prefix}${base64url}`;
}
