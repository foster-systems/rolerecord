import { describe, expect, it } from 'vitest';
import markDark from '../src/mark-dark.png';
import mark from '../src/mark.png';
import { MAIL_ORIGIN, MARK_DARK_PATH, MARK_PATH } from '../src/mail.js';
import { CODE_SUBJECT, codeMail } from '../src/signin.js';
import { MAILS } from './catalogue.js';
import { call } from './harness.js';

describe('the mails RoleRecord sends [story:A2, X3]', () => {
  it('C1247 - #463 every mail takes the landing design as HTML beside its plain-text part', () => {
    for (const [where, { subject, text, html }] of Object.entries(MAILS)) {
      expect(html, where).toMatch(/^<!doctype html>/);
      expect(html, where).toContain('<meta name="color-scheme" content="light dark">');
      expect(html, where).toMatch(/@media\(prefers-color-scheme:dark\)\{\.desk\{background:#0f141a!important\}/);
      expect(html, where).toContain('background:#eef1f3');
      expect(html, where).toContain(`<img class="mark" src="${MAIL_ORIGIN}${MARK_PATH}" width="26" height="26" alt=""`);
      expect(html, where).toContain(`<img class="mark-dark" src="${MAIL_ORIGIN}${MARK_DARK_PATH}" width="26" height="26" alt=""`);
      expect(html, where).toContain('RoleRecord');
      expect(html, where).toContain("font-family:'Bricolage Grotesque'");
      expect(words(html.slice(html.indexOf('<h1'), html.indexOf('</h1>'))), where).toBe(subject);
      expect(html, where).not.toMatch(/<script|<svg|var\(--/);
      expect(text, where).not.toMatch(/</);
    }
  });

  it('C1248 - #463 the HTML part of every mail but the code says what its plain-text part says, every address a link', () => {
    for (const [where, { text, html }] of Object.entries(MAILS)) {
      if (where === 'code') continue;
      const body = html.slice(html.indexOf('</h1>'));
      expect(words(body), where).toBe(words(text));
      for (const address of text.match(/https:\/\/\S*[^\s.,;:]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? []) {
        const href = address.startsWith('https://') ? address : `mailto:${address}`;
        expect(html, where).toContain(`href="${href}"`);
      }
      expect(html, where).toContain(`>${escaped(text.split('\n\n')[0]?.replace(/\s+/g, ' ').trim() ?? '')}</div>`);
    }
  });

  it('C1249 - #463 the code mail shows the six digits large, as one word a tap or double-click selects whole', () => {
    const mail = codeMail('012345', 'sign-in');
    expect(mail.subject).toBe(CODE_SUBJECT);
    expect(mail.text).toBe(
      'Your RoleRecord code is 012345. It works for ten minutes. It signs your assistant in to RoleRecord.\n\n' +
        'Never give it to anyone; we never ask for it. If you did not ask for it, ignore this mail.\n',
    );
    const cell = mail.html.match(/<td class="code" style="([^"]*)">([^<]*)<\/td>/);
    expect(cell?.[2]).toBe('012345');
    expect(cell?.[1]).toContain('user-select:all');
    expect(cell?.[1]).toContain('-webkit-user-select:all');
    expect(Number(cell?.[1]?.match(/font-size:(\d+)px/)?.[1])).toBeGreaterThanOrEqual(32);
    expect(mail.html.match(/012345/g)).toHaveLength(2);
    expect(mail.html).toContain('It works for ten minutes.');
  });

  it('C1535 - the code mail says what its code does, and never to give it to anyone', () => {
    const says = {
      'sign-in': 'It signs your assistant in to RoleRecord.',
      link: 'It links this address to your RoleRecord account.',
      delete: 'It confirms deleting your RoleRecord account.',
    } as const;
    for (const [purpose, sentence] of Object.entries(says)) {
      const { text, html } = codeMail('012345', purpose as keyof typeof says);
      for (const line of [sentence, 'Never give it to anyone; we never ask for it.', 'If you did not ask for it, ignore this mail.']) {
        expect(text, purpose).toContain(line);
        expect(words(html), purpose).toContain(line);
      }
      for (const other of Object.values(says).filter((one) => one !== sentence)) expect(text, purpose).not.toContain(other);
    }
  });

  it('C1250 - #463 the Worker serves the mails\' mark, light and dark, cached for good', async () => {
    for (const [path, bytes] of [
      [MARK_PATH, mark],
      [MARK_DARK_PATH, markDark],
    ] as const) {
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-type'), path).toBe('image/png');
      expect(response.headers.get('cache-control'), path).toBe('public, max-age=31536000, immutable');
      expect(new Uint8Array(await response.arrayBuffer()), path).toEqual(new Uint8Array(bytes));
    }
  });

  it('C1605 - the Worker\'s mails are the code, support\'s two and paid hosting\'s six', () => {
    expect(Object.keys(MAILS)).toEqual(['code', 'support', 'support received', 'payment notice', 'subscription confirmed', 'voucher ends', 'withdrawn', 'withdrawal not confirmed', 'daily run failed']);
  });

  it('C1494 - no mail asks a question', () => {
    for (const [where, { subject, text }] of Object.entries(MAILS)) {
      expect(`${subject}\n${text}`, where).not.toContain('?');
    }
  });

  it('C1251 - #463 each mail\'s parts are pinned', async () => {
    for (const [where, { subject, text, html }] of Object.entries(MAILS)) {
      const name = where.replace(/[^a-z0-9]+/gi, '-');
      await expect(`${subject}\n\n${text}`).toMatchFileSnapshot(`./mails/${name}.txt`);
      await expect(html).toMatchFileSnapshot(`./mails/${name}.html`);
    }
  });
});

function escaped(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** What a person reads, as words: tags out, entities back, whitespace one space. */
function words(value: string): string {
  return value
    .replace(/<\/(p|td|h1)>|<br>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
