// Worker secrets (`wrangler secret put`), which `wrangler types` cannot generate.
// Merged into both the global `Env` (handlers) and `Cloudflare.Env` (the `env`
// from `cloudflare:workers` the tests read).
interface RoleRecordSecrets {
  /** `x-graphlog-admin`. Absent means every admin route is refused; no person's token grants admin. */
  readonly ADMIN_SECRET?: string;

  // Email-code sign-in is off unless `signInConfigured` (`src/signin.ts`) finds
  // these; with `TURNSTILE_CHECK` off, `TURNSTILE_SECRET` is not needed.

  /** Send permission on `rolerecord.com`. Never in an audit event. */
  readonly RESEND_API_KEY?: string;

  /** For siteverify. */
  readonly TURNSTILE_SECRET?: string;

  /** HMAC key for `email_hash`, which finds an account not yet moved onto its address. Rotating it orphans those. */
  readonly EMAIL_HASH_KEY?: string;

  /** Signs Resend's `email.received` webhook (`src/support.ts`). Absent means the route refuses everything. */
  readonly RESEND_WEBHOOK_SECRET?: string;

  /** Hosting is paid while set (`src/stripe.ts` `hosted`); empty or absent means self-hosted, free and kept. */
  readonly STRIPE_API_KEY?: string;

  /** Signs Stripe's webhook (`/stripe/webhook`). */
  readonly STRIPE_WEBHOOK_SECRET?: string;

  /** Tests only: a stand-in for `https://api.stripe.com/v1`. */
  readonly STRIPE_API_BASE?: string;

  /** Tests only: a stand-in for `https://api.resend.com`. */
  readonly RESEND_API_BASE?: string;

  // The sign-in `vars` are generated as literal types, so redeclaring them here
  // would conflict; `src/signin.ts` reads them through a widened record.
}

interface Env extends RoleRecordSecrets {}
declare namespace Cloudflare {
  interface Env extends RoleRecordSecrets {}
}

// Files `wrangler.jsonc`'s `rules` bundle as modules.
declare module '*.woff2' {
  const bytes: ArrayBuffer;
  export default bytes;
}

declare module '*.png' {
  const bytes: ArrayBuffer;
  export default bytes;
}

declare module '*.txt' {
  const text: string;
  export default text;
}

declare module '*.css' {
  const text: string;
  export default text;
}

declare module '*.html' {
  const text: string;
  export default text;
}
