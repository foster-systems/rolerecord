// Three projects, one `npm test`.
//
// `node` is `packages/core`, which is pure and has always run in Node. `worker`
// runs inside `workerd`, configured by `packages/worker/vitest.config.ts` and
// the wrangler config beside it, because a Durable Object cannot be tested
// anywhere else.
//
// `packages/server` was the third leg of this until the Fly teardown
// (2026-09-12, #29 checkpoint 5b): its cases either moved into the `worker`
// project or retired with the filesystem they were about.
//
// The root `test` block holds nothing but `projects`: with projects declared,
// options here are not inherited, so `include`, `environment` and the aliases
// belong to the project that needs them.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          // Named for the package rather than for the runtime it happens to
          // need (it was `node` until #59): `worker` beside it is a package
          // name too, and one of the two being a runtime and the other a
          // package made `--project` a guess.
          name: 'core',
          include: ['packages/core/test/**/*.test.ts'],
          environment: 'node',
        },
        resolve: {
          alias: {
            '@graphlog/core': new URL('./packages/core/src/index.ts', import.meta.url).pathname,
          },
        },
      },
      './packages/worker/vitest.config.ts',
      // `scripts/` holds the generator, and since #67 it builds what
      // the server *enforces*: `build-schema.mjs` turns
      // `docs/profile-schema.json` into `packages/core/src/schema/profile-schema.ts`
      // - the file's bytes, their parse, and a validator Ajv compiled ahead of
      // time because workerd refuses to generate code at runtime - and into
      // `profile-input.ts`, the Zod twin the tools are published under. A
      // generated file that has drifted from its source is a deploy that ships
      // a stale one, so it is caught here by rebuilding both and comparing them
      // byte for byte - which needs the filesystem, which
      // neither `core` (pure, and `purity.test.ts` is what forbids it there)
      // nor `worker` (inside `workerd`) has. It is therefore also the only
      // place the schema file's bytes can be compared with the module that
      // carries them.
      {
        test: {
          name: 'scripts',
          include: ['scripts/**/*.test.mjs'],
          environment: 'node',
        },
        // The dashboard Worker imports its page as text, as wrangler's `Text` rule does.
        plugins: [
          {
            name: 'html-as-text',
            transform: (code: string, id: string) =>
              id.endsWith('.html') ? `export default ${JSON.stringify(code)};` : undefined,
          },
        ],
        resolve: {
          alias: {
            '@graphlog/core': new URL('./packages/core/src/index.ts', import.meta.url).pathname,
          },
        },
      },
    ],
  },
});
