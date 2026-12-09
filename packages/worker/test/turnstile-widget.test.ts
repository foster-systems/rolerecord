// The Turnstile widget's hostnames live in Cloudflare, not in this repository.
// A host the widget does not list gets no token in any browser, so every sign-in
// there is refused. Skips without `CLOUDFLARE_API_TOKEN`, as `observability.test.ts` does.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import wranglerText from '../wrangler.jsonc?raw';

interface PlatformEnv {
  readonly CF_API_TOKEN?: string;
  readonly CF_ACCOUNT_ID?: string;
}

const platform = env as unknown as PlatformEnv;
const token = platform.CF_API_TOKEN ?? '';
const account = platform.CF_ACCOUNT_ID ?? '';
const configured = token !== '' && account !== '';

interface Deploy {
  vars: { TURNSTILE_SITE_KEY: string };
  routes: { pattern: string }[];
}

const config = JSON.parse(wranglerText.replaceAll(/^\s*\/\/.*$/gm, '')) as Deploy & { env: { staging: Deploy } };

// Cloudflare: a listed domain covers its subdomains.
function covers(domains: string[], host: string): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

describe('the Turnstile widget', () => {
  it.skipIf(!configured).each([
    ['production', config],
    ['staging', config.env.staging],
  ] as const)('C1852 - lists every host %s serves', async (_name, deploy) => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/challenges/widgets/${deploy.vars.TURNSTILE_SITE_KEY}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; result?: { domains?: string[] } };
    expect(body.success).toBe(true);
    const domains = body.result?.domains ?? [];
    expect(deploy.routes.length).toBeGreaterThan(0);
    for (const { pattern } of deploy.routes) expect(covers(domains, pattern), `${pattern} in ${domains.join(', ')}`).toBe(true);
  });
});
