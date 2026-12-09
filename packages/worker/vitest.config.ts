// The Workers-runtime test project (#29, T3.6).
//
// These tests do not run in Node with a mock. `cloudflareTest` starts the real
// `workerd` from the wrangler config below, so the Durable Object under test is
// a Durable Object, its SQLite is the runtime's SQLite, and `transactionSync`,
// the foreign keys and the version counter are the platform's behaviour rather
// than a stand-in for it. That is the whole reason #25's store cases are worth
// re-pointing here at all.
//
// One local-mode gap to know about, and it is the same one #27 hit:
// jurisdictions are not implemented in `workerd`, so `jurisdiction('eu')`
// throws here and `tenants.ts` falls back to the unrestricted namespace and
// says so. `ctx.id.jurisdiction` therefore reads null in this suite and `"eu"`
// on the edge. The EU placement is proved by a deploy, not by a test.
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The one secret this Worker has is not in `wrangler.jsonc` - it is set with
// `wrangler secret put` and appears in no file in this repository - so the
// suite binds its own. This value is the test's and is not the deployed one.
//
// Checkpoint 2's `ACCESS_CODE` and `ACCESS_TENANT` are gone with the static
// guard they configured. There is nothing to bind in their place: a person's
// credential is now an access code the registry issued and a token the OAuth
// provider minted, and the suite makes both by running the real flow.
// #57 adds four. They are what `signInConfigured` checks, so binding them is
// what turns the email sign-in *on* for the suite; the two outbound clients
// they configure are replaced by the harness's fakes, so no value here is ever
// presented to anybody. `TURNSTILE_SITE_KEY` is a var and is `""` in
// `wrangler.jsonc` until the widget exists, so the suite has to supply one or
// step one would render as "not available on this server".
const TEST_BINDINGS = {
  ADMIN_SECRET: 'test-admin-secret',
  RESEND_API_KEY: 'test-resend-key',
  TURNSTILE_SECRET: 'test-turnstile-secret',
  EMAIL_HASH_KEY: 'test-email-hash-key',
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  // #90. The suite binds the Turnstile check on, as production ships it
  // (#173). The cases for the check switched off run the Worker with an env of
  // their own (`useEnv`, `test/harness.ts`) rather than flipping this binding,
  // so neither setting can leak into the other.
  TURNSTILE_CHECK: 'on',

  RESEND_WEBHOOK_SECRET: 'whsec_Z3JhcGhsb2ctdGVzdC13ZWJob29rLXNlY3JldC00MTc=',
};

// The tests that talk to Cloudflare rather than to `workerd`:
// `observability.test.ts` reads the deployed Worker's settings back from the
// platform API and compares them with `wrangler.jsonc`, because #27's closing
// note on question 8 was that the promise about what is recorded per request
// should be enforced by a test and not by a comment in a config file;
// `turnstile-widget.test.ts` checks the widget lists every host served.
//
// The credential comes from the environment of whoever is running the suite -
// this file executes in Node, the test does not - and is bound only when it is
// there. It is never written to a file, never committed, and never logged; the
// test skips itself when the binding is absent, which is what CI and a fresh
// clone get. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are the names
// Wrangler itself reads, so there is nothing extra for an operator to set.
const platform: Record<string, string> = {};
if (process.env['CLOUDFLARE_API_TOKEN'] !== undefined && process.env['CLOUDFLARE_API_TOKEN'] !== '') {
  platform['CF_API_TOKEN'] = process.env['CLOUDFLARE_API_TOKEN'];
}
if (process.env['CLOUDFLARE_ACCOUNT_ID'] !== undefined && process.env['CLOUDFLARE_ACCOUNT_ID'] !== '') {
  platform['CF_ACCOUNT_ID'] = process.env['CLOUDFLARE_ACCOUNT_ID'];
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { ...TEST_BINDINGS, ...platform } },
    }),
  ],
  test: {
    name: 'worker',
    include: ['test/**/*.test.ts'],
  },
  resolve: {
    alias: {
      '@graphlog/core': new URL('../core/src/index.ts', import.meta.url).pathname,
    },
  },
});
