// Compares the `observability` block in `wrangler.jsonc` with the live settings
// of production and staging, which inherits it: a dashboard click or an
// old-branch deploy can leave something else in force, and the data promises
// are about what is in force. This, the address check and
// `turnstile-widget.test.ts` are the cases that leave `workerd`; they skip without
// `CLOUDFLARE_API_TOKEN`, so CI stays green.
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

interface Observability {
  enabled?: boolean;
  redact_query_string?: boolean;
  head_sampling_rate?: number;
  logs?: { enabled?: boolean; invocation_logs?: boolean; head_sampling_rate?: number };
  traces?: { enabled?: boolean };
}

function declared(): { name: string; observability: Observability } {
  return JSON.parse(wranglerText.replaceAll(/^\s*\/\/.*$/gm, '')) as {
    name: string;
    observability: Observability;
  };
}

const scripts = (): string[] => [declared().name, `${declared().name}-staging`];

describe('the observability posture', () => {
  it.skipIf(!configured).each(scripts())(
    'C241 - #29 the posture in wrangler.jsonc is the posture in force on the deploy: %s',
    async (script) => {
      const config = declared();
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}/settings`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status, `settings for ${script}`).toBe(200);
      const body = (await response.json()) as {
        success: boolean;
        result?: { observability?: Observability };
      };
      expect(body.success).toBe(true);
      const live = body.result?.observability ?? {};

      // Field by field: the platform fills in defaults this file omits.
      expect(live.enabled, 'observability.enabled').toBe(config.observability.enabled);

      // Removes the query string from both record types.
      expect(live.redact_query_string, 'redact_query_string').toBe(
        config.observability.redact_query_string,
      );

      // Removes the invocation record: the client address and its geolocation.
      expect(live.logs?.invocation_logs, 'logs.invocation_logs').toBe(
        config.observability.logs?.invocation_logs,
      );
      expect(live.logs?.enabled, 'logs.enabled').toBe(config.observability.logs?.enabled);

      // Traces are a per-request record and stay off; the config relies on the
      // platform default, so the live value is what is asserted.
      expect(live.traces?.enabled ?? false, 'traces.enabled').toBe(false);

      expect(Object.keys(config.observability).sort()).toEqual([
        'enabled',
        'logs',
        'redact_query_string',
      ]);
      expect(Object.keys(config.observability.logs ?? {}).sort()).toEqual([
        'enabled',
        'invocation_logs',
      ]);
    },
  );

  it.skipIf(!configured).each(scripts())(
    'C1284 - #580 the deploy answers at its custom domain only: no workers.dev address, no preview URLs: %s',
    async (script) => {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}/subdomain`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result?: { enabled?: boolean; previews_enabled?: boolean };
      };
      expect(body.result).toEqual({ enabled: false, previews_enabled: false });
    },
  );
});
