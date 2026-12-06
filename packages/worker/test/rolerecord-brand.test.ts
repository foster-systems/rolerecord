// Acceptance test for the RoleRecord connector host redirect (X4.3).
import { describe, expect, it } from 'vitest';
import { workerFetch } from './harness.js';

describe('RoleRecord rebrand (X4)', () => {
  it('[story:X4.3] every URL on career.graphlog.ai redirects 301 to the same path on app.rolerecord.com', async () => {
    for (const path of ['/mcp?foo=bar', '/account/delete']) {
      const response = await workerFetch(
        new Request(`https://career.graphlog.ai${path}`, { redirect: 'manual' }),
      );
      expect(response.status, `https://career.graphlog.ai${path} should redirect 301`).toBe(301);
      expect(response.headers.get('location')).toBe(`https://app.rolerecord.com${path}`);
    }

    const plainHttp = await workerFetch(
      new Request('http://career.graphlog.ai/mcp?foo=bar', { redirect: 'manual' }),
    );
    expect(plainHttp.status, 'http://career.graphlog.ai/mcp?foo=bar should redirect 301 in one hop').toBe(301);
    expect(plainHttp.headers.get('location')).toBe('https://app.rolerecord.com/mcp?foo=bar');
  });
});
