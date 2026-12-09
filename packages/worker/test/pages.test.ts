import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import latin from '../../site/public/fonts/bricolage-grotesque-latin.woff2';
import latinExt from '../../site/public/fonts/bricolage-grotesque-latin-ext.woff2';
import TOKENS from '../../site/tokens.css';
import { PAGES } from './catalogue.js';
import { LIMITED_ROUTES } from '../src/ratelimit.js';
import { anAddress, authorizePage, call, closeClients, connectedPerson, deletePage, freshRuntime, ORIGIN, REDIRECT_URI, pendingIn, pkce, postDeleteCode, postDeleteEmail, postForm, postSignInCode, postSignInEmail, registerClient, sender, TURNSTILE_TOKEN } from './harness.js';
import { TURNSTILE_FIELD } from '../src/signin.js';

beforeEach(freshRuntime);
afterEach(closeClients);
describe('the pages a person sees [story:X3]', () => {
  it('C1234 - #446 every page takes the landing design: its type, colours in light and dark, and the mark', () => {
    for (const [where, html] of Object.entries(PAGES)) {
      expect(html, where).toContain('src:url(/fonts/bricolage-grotesque-latin.woff2) format("woff2")');
      expect(html, where).toContain('--font:"Bricolage Grotesque"');
      expect(html, where).toContain('--desk:#eef1f3');
      expect(html, where).toMatch(/@media\(prefers-color-scheme:dark\)\{:root\{[^}]*--desk:#0f141a/);
      expect(html, where).toMatch(/<header class="brand">\s*<svg viewBox="0 0 26 26" aria-hidden="true">/);
      expect(html, where).toMatch(/<main class="sheet">/);
    }
  });

  it('C1235 - #446 every page has one task: at most one form that is not a quiet link', () => {
    for (const [where, html] of Object.entries(PAGES)) {
      const primary = html.match(/<form(?! class="quiet")[^>]*>/g) ?? [];
      expect(primary.length, where).toBeLessThanOrEqual(1);
    }
  });

  it('C1236 - #446 the connector serves the font from its own origin, cached for good, with its licence', async () => {
    for (const [name, bytes] of [
      ['bricolage-grotesque-latin.woff2', latin],
      ['bricolage-grotesque-latin-ext.woff2', latinExt],
    ] as const) {
      const response = await call(`/fonts/${name}`);
      expect(response.status, name).toBe(200);
      expect(response.headers.get('content-type'), name).toBe('font/woff2');
      expect(response.headers.get('cache-control'), name).toBe('public, max-age=31536000, immutable');
      expect(new Uint8Array(await response.arrayBuffer()), name).toEqual(new Uint8Array(bytes));
    }
    const licence = await call('/fonts/bricolage-grotesque-OFL.txt');
    expect(licence.status).toBe(200);
    expect(licence.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await licence.text()).toContain('SIL OPEN FONT LICENSE');

    expect((await call('/fonts/caveat-latin.woff2')).status).toBe(404);
    expect((await call('/fonts/', { method: 'POST' })).status).toBe(404);
  });

  it('C1237 - #452 the button that cannot be undone looks destructive, and keeping is a visible way out', () => {
    const style = PAGES['sign-in'] ?? '';
    expect(style).toMatch(/\.danger[^{]*\{[^}]*background:var\(--red\)/);
    const html = (PAGES['delete confirm'] ?? '').replace(/\s+/g, ' ');
    expect(html).toContain('<button type="submit" class="danger">Delete everything</button>');
    expect(html).toContain('<a class="secondary" href="https://rolerecord.com">Keep my account</a>');
    expect(html).not.toContain('close this page');
    const danger = Object.entries(PAGES).filter(([, page]) => page.includes('class="danger"')).map(([where]) => where);
    expect(danger).toEqual(['delete confirm', 'withdraw confirm']);
    expect((PAGES['withdraw confirm'] ?? '').replace(/\s+/g, ' ')).toContain('<a class="secondary" href="https://rolerecord.com">Keep my subscription</a>');
  });

  it('C1238 - #452 no page shows a date as a machine writes it', () => {
    for (const [where, html] of Object.entries(PAGES)) expect(visible(html), where).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('C1604 - only the pay and withdraw pages speak of paying, and no page of a free week', () => {
    for (const [where, html] of Object.entries(PAGES)) {
      expect(visible(html), where).not.toMatch(/free week/i);
      if (/^(pay|paid|withdraw|nothing to)/.test(where)) continue;
      expect(visible(html), where).not.toMatch(/\$\d|price|pricing|subscri|withdraw|refund|payment|checkout/i);
    }
  });

  it('C1239 - #452 the access-code page links the terms, the privacy policy and the way back to the email sign-in', async () => {
    const access = (PAGES['access code'] ?? '').replace(/\s+/g, ' ');
    expect(access).toContain('<a href="https://rolerecord.com/terms" target="_blank" rel="noopener">Terms</a>');
    expect(access).toContain('<a href="https://rolerecord.com/privacy" target="_blank" rel="noopener">Privacy policy</a>');
    expect(access).toContain('<a href="https://rolerecord.com/pl/terms" target="_blank" rel="noopener">Regulamin</a>');
    expect(access).toContain('<a href="https://rolerecord.com/pl/privacy" target="_blank" rel="noopener">Polityka prywatności</a>');
    expect(access).toMatch(/<form class="quiet" method="post" action="\/consent\/signin"> <input type="hidden" name="pending" value="p"> <button type="submit">[^<]*email address<\/button>/);

    const client = await registerClient();
    const { challenge } = await pkce();
    const signIn = await authorizePage({ clientId: client.clientId, challenge });
    const back = await postForm('/consent/signin', { pending: signIn.pending ?? '' });
    expect(back.status).toBe(200);
    const html = await back.text();
    expect(html).toContain('<h1>Connect to RoleRecord</h1>');
    expect(pendingIn(html)).toBe(signIn.pending);
    expect(LIMITED_ROUTES['/consent/signin']).toBe('RL_CONSENT');
  });

  it('C1240 - #452 the sign-in form comes first; the privacy bullets sit under its button', () => {
    for (const where of ['sign-in', 'sign-in, unavailable']) {
      const html = PAGES[where] ?? '';
      const first = Math.min(...['<form method="post"', 'Signing in by email is not available'].map((at) => html.indexOf(at)).filter((at) => at >= 0));
      expect(first, where).toBeGreaterThan(0);
      expect(html.indexOf('<ul>'), where).toBeGreaterThan(first);
    }
    const html = PAGES['sign-in'] ?? '';
    expect(html.indexOf('<ul>')).toBeGreaterThan(html.indexOf('Send me a code</button>'));
  });

  it('C1241 - #452 every code page offers the code from the mail and says what to do if it has not arrived', () => {
    for (const where of ['email code', 'delete code']) {
      const html = (PAGES[where] ?? '').replace(/\s+/g, ' ');
      expect(html, where).toContain('inputmode="numeric" autocomplete="one-time-code"');
      expect(html, where).toMatch(/If it has not arrived within a minute, (start again from your assistant|<a href="\/[a-z/]+">start again<\/a>)\./);
    }
    expect(PAGES['delete code']).toContain('<a href="/account/delete">start again</a>');
  });

  it('C1242 - #452 the pages call the client one thing: your assistant', async () => {
    for (const [where, html] of Object.entries(PAGES)) {
      expect(visible(html), where).not.toMatch(/\bapps?\b|\bclients?\b/i);
    }
    expect(visible(PAGES['connect expired'] ?? '')).toContain('Start again from your assistant.');
    expect(visible(PAGES["you're set"] ?? '')).toContain('Continue to your assistant');
  });

  it('C1405 - You\'re set names the one word that opens RoleRecord before it sends the person back to their assistant', () => {
    const html = PAGES["you're set"] ?? '';
    expect(html).toContain('<span aria-live="polite">RoleRecord</span>');
    expect(html.indexOf('class="say"')).toBeLessThan(html.indexOf('Continue to your assistant'));
  });

  it('C1243 - #452 one layout: a fixed field-to-button gap, Turnstile only when it asks, a wider sheet, smaller titles on a phone', () => {
    const html = PAGES['sign-in'] ?? '';
    expect(html).toContain('<div class="cf-turnstile" data-sitekey="site" data-appearance="interaction-only"></div>');
    expect(html).toMatch(/\nform\{display:grid\}/);
    expect(html).toContain('[data-sitekey]{margin:var(--gap) 0 calc(-1 * var(--gap))}');
    expect(html).toContain('input:not([type="hidden"])~button{margin-top:var(--gap-button)}');
    expect(html).toContain('.brand,.sheet{width:min(var(--card),100%)');
    expect(html).toContain('h1{font-size:var(--text-title);');
    expect(TOKENS).toContain('--card:52rem;');
    expect(TOKENS).toMatch(/@media\(max-width:520px\)\{:root\{--text-title:1\.5rem;/);
  });

  it('C1244 - #454 every page inlines tokens.css whole and once, and its own style defines no token or colour', () => {
    for (const [where, html] of Object.entries(PAGES)) {
      const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
      expect(style.split(TOKENS).length - 1, where).toBe(1);
      const own = style.replace(TOKENS, '');
      expect(own, where).not.toMatch(/--[\w-]+:/);
      expect(own, where).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
  });

  it('C1245 - #454 the browser paints around every page the desk token, light and dark', () => {
    const light = /:root\{[^}]*--desk:(#[0-9a-f]+)/.exec(TOKENS)?.[1];
    const dark = /prefers-color-scheme:dark\)\{:root[^{]*\{[^}]*--desk:(#[0-9a-f]+)/.exec(TOKENS)?.[1];
    expect(light).toBeTruthy();
    expect(dark).toBeTruthy();
    for (const [where, html] of Object.entries(PAGES)) {
      expect(html, where).toContain(`<meta name="theme-color" content="${light}" media="(prefers-color-scheme: light)">`);
      expect(html, where).toContain(`<meta name="theme-color" content="${dark}" media="(prefers-color-scheme: dark)">`);
    }
  });

  it('C1246 - #454 every web or email address a person reads on a page is a link', () => {
    for (const [where, html] of Object.entries(PAGES)) {
      const unlinked = visible(html.replace(/<a [^>]*>[\s\S]*?<\/a>/g, ' '));
      expect(unlinked, where).not.toMatch(/https?:\/\/|[\w.+-]+@[\w-]+\.[a-z]{2,}|\b[\w-]+\.(?:ai|com)\b/i);
    }
    expect(PAGES['delete, unavailable']).toContain('<a href="mailto:support@rolerecord.com">support@rolerecord.com</a>');
  });

  it('C1252 - #466 a link that leaves a flow opens a new tab with noopener; the flow\'s own steps stay in the tab', () => {
    const LEGAL = ['https://rolerecord.com/terms', 'https://rolerecord.com/privacy', 'https://rolerecord.com/pl/terms', 'https://rolerecord.com/pl/privacy'];
    const leaving: Record<string, string[]> = {
      'sign-in': LEGAL,
      'sign-in, check blocked': LEGAL,
      'access code': LEGAL,
    };
    for (const [where, html] of Object.entries(PAGES)) {
      const anchors = [...html.matchAll(/<a ([^>]*)>/g)].map(([, attributes]) => attributes ?? '');
      const opened = anchors.filter((a) => a.includes('target="_blank"'));
      expect(opened.map((a) => /href="([^"]*)"/.exec(a)?.[1]).sort(), where).toEqual([...(leaving[where] ?? [])].sort());
      for (const a of opened) expect(a, where).toMatch(/^href="https:\/\/[^"]+" target="_blank" rel="noopener"$/);
      for (const a of anchors.filter((x) => !opened.includes(x))) {
        expect(a, where).toMatch(/^(class="secondary" href="https:\/\/rolerecord\.com"|href="(\/[^"]*|mailto:[^"]+)")$/);
      }
    }
  });

  it('C1253 - #466 a code page that carries no address is sent for the browser to keep, and its code still goes through', async () => {
    const address = anAddress('returns');
    await connect(address);
    const first = await deletePage();
    const sent = await postDeleteEmail(first.pending ?? '', address);
    expect(sent.status).toBe(200);
    expect(sent.headers.get('cache-control')).toBe('private, no-cache');
    const kept = await sent.text();

    const confirmed = await postDeleteCode(pendingIn(kept) ?? '', sender.codeFor(address) ?? '');
    expect(confirmed.status).toBe(200);
    expect(confirmed.headers.get('cache-control')).toBe('private, no-cache');
    expect(await confirmed.text()).toContain('action="/account/delete/confirm"');
  });

  it('C1254 - #466 the pages that carry the proved address, wrong codes included, are not kept by the browser', async () => {
    const address = anAddress('kept');
    const { codePage, wrong } = await connect(address);
    expect(codePage.headers.get('cache-control')).toBe('no-store');
    for (const answer of wrong) expect([answer.status, answer.headers.get('cache-control')]).toEqual([400, 'no-store']);
  });
});

/** A new person through the connect flow's sign-in to You're set. */
async function connect(address: string): Promise<{ codePage: Response; wrong: Response[] }> {
  const client = await registerClient();
  const { challenge } = await pkce();
  const signIn = await authorizePage({ clientId: client.clientId, challenge });
  const codePage = await postSignInEmail(signIn.pending ?? '', address);
  const page = await codePage.clone().text();
  const wrong = [await postSignInCode(pendingIn(page) ?? '', 'x', page), await postSignInCode(pendingIn(page) ?? '', wrongCode(address), page)];
  await postSignInCode(pendingIn(page) ?? '', sender.codeFor(address) ?? '', page);
  return { codePage, wrong };
}

function wrongCode(address: string): string {
  return (sender.codeFor(address) ?? '000000').replace(/^./, (d) => String((Number(d) + 1) % 10));
}

/** What a person reads: the page without its style and tags. */
function visible(html: string): string {
  return html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

describe('framing', () => {
  it('C1539 - no other site can frame a page the connector serves; the MCP views are not pages and are unchanged', async () => {
    const client = await registerClient();
    const { challenge } = await pkce();
    const authorize = new URL('/authorize', ORIGIN);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      scope: 'graphlog',
    })) authorize.searchParams.set(name, value);
    const responses = {
      authorize: await call(`${authorize.pathname}${authorize.search}`),
      delete: await call('/account/delete'),
      'expired step': await postForm('/consent/code', { pending: 'glp_junk', code: '123456' }),
    };
    for (const [where, response] of Object.entries(responses)) {
      expect(response.headers.get('content-type'), where).toContain('text/html');
      expect(response.headers.get('content-security-policy'), where).toBe("frame-ancestors 'none'");
    }
    expect(responses.authorize.status).toBe(200);

    const { client: mcp } = await connectedPerson();
    const view = await mcp.readResource({ uri: 'ui://rolerecord/home' });
    expect(JSON.stringify(view)).not.toContain('frame-ancestors');
  });
});
