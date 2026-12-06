// Every mail RoleRecord sends, as `docs/design/rules.md` section 6 says.
import { env } from 'cloudflare:workers';
import TOKENS from '../../site/tokens.css';

export interface Mail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/**
 * Mail has no request to take an origin from, so its links and images name the
 * deployment's address, the `MAIL_ORIGIN` var (`docs/hosting/addresses.md`).
 */
export const MAIL_ORIGIN: string = env.MAIL_ORIGIN;
/** The mark of `pages.ts` at three times its size, for clients that show no SVG; in `--green`, light and dark. */
export const MARK_PATH = '/mark.png';
export const MARK_DARK_PATH = '/mark-dark.png';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tokens(block: RegExp): Record<string, string> {
  const body = TOKENS.match(block)?.[1] ?? '';
  return Object.fromEntries([...body.matchAll(/--([\w-]+):([^;]+)/g)].map(([, name, value]) => [name, value?.trim()]));
}

const LIGHT = tokens(/^:root\{([^}]*)\}/m);
const DARK = tokens(/prefers-color-scheme:dark\)\{:root\{([^}]*)\}/);
const FONT = (LIGHT['font'] ?? '').replace(/"/g, "'");

// Classic Outlook sets text in Times when the first family is a web font; it reads only the `mso` block.
const FONT_STYLE = `@media screen{@font-face{font-family:"Bricolage Grotesque";font-style:normal;font-weight:200 800;font-display:swap;src:url(${MAIL_ORIGIN}/fonts/bricolage-grotesque-latin.woff2) format("woff2")}}`;

const STYLE = `:root{color-scheme:light dark;supported-color-schemes:light dark}
@media(prefers-color-scheme:dark){.desk{background:${DARK['desk']}!important}.sheet{background:${DARK['sheet']}!important;border-color:${DARK['line']}!important}.ink{color:${DARK['ink']}!important}.link{color:${DARK['green-ink']}!important}.code{background:${DARK['green-wash']}!important;color:${DARK['ink']}!important}.mark{display:none!important}.mark-dark{display:inline-block!important}}
@media(max-width:520px){.sheet{padding:28px 20px 16px!important}.title{font-size:22px!important}}`;

const TEXT = `font-family:${FONT};font-size:17px;line-height:1.5;color:${LIGHT['ink']}`;

/** The whole mail: the text part's first paragraph is the inbox's preview line; `body` is the card's HTML under the subject. */
export function mail(subject: string, text: string, body = paragraphs(text)): Mail {
  const preview = escapeHtml((text.split(/\n\s*\n/)[0] ?? '').replace(/\s+/g, ' ').trim());
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <meta name="format-detection" content="telephone=no, date=no, address=no, email=no">
    <title>${escapeHtml(subject)}</title>
    <style>${FONT_STYLE}</style>
    <style>
${STYLE}
    </style>
    <!--[if mso]><style>*{font-family:Arial,sans-serif!important}</style><![endif]-->
  </head>
  <body class="desk" style="margin:0;padding:0;background:${LIGHT['desk']}">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${preview}</div>
    <table role="presentation" class="desk" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${LIGHT['desk']}">
      <tr><td align="center" style="padding:24px 16px 48px">
        <!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
          <tr><td class="ink" style="padding:0 0 24px;font-family:${FONT};font-size:19px;font-weight:700;line-height:26px;letter-spacing:-.01em;color:${LIGHT['ink']}">
            <img class="mark" src="${MAIL_ORIGIN}${MARK_PATH}" width="26" height="26" alt="" style="display:inline-block;vertical-align:top;border:0;margin-right:9px"><!--[if !mso]><!--><img class="mark-dark" src="${MAIL_ORIGIN}${MARK_DARK_PATH}" width="26" height="26" alt="" style="display:none;vertical-align:top;border:0;margin-right:9px"><!--<![endif]-->RoleRecord
          </td></tr>
          <tr><td class="sheet" style="padding:36px 32px 20px;background:${LIGHT['sheet']};border:1px solid ${LIGHT['line']};border-radius:6px">
            <h1 class="ink title" style="margin:0 0 18px;font-family:${FONT};font-size:30px;font-weight:800;line-height:1.1;letter-spacing:-.035em;color:${LIGHT['ink']}">${linked(subject)}</h1>
${body}
          </td></tr>
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td></tr>
    </table>
  </body>
</html>
`;
  return { subject, text, html };
}

// Our own copy, never a person's: a web or email address in it becomes a link.
const ADDRESS = /https:\/\/\S*[^\s.,;:]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function linked(line: string): string {
  let html = '';
  let at = 0;
  for (const found of line.matchAll(ADDRESS)) {
    const address = found[0];
    const href = address.startsWith('https://') ? address : `mailto:${address}`;
    html += `${escapeHtml(line.slice(at, found.index))}<a class="link" href="${escapeHtml(href)}" style="color:${LIGHT['green-ink']};text-decoration:underline;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(address)}</a>`;
    at = found.index + address.length;
  }
  return html + escapeHtml(line.slice(at));
}

/** The text part's paragraphs as the card's; a single line break stays one. */
export function paragraphs(text: string): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => `            <p class="ink" style="margin:0 0 16px;${TEXT}">${paragraph.split('\n').map(linked).join('<br>')}</p>`)
    .join('\n');
}

/** Large, and one word: a double-click or a tap selects all of it. */
export function codeBlock(code: string): string {
  return `            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px"><tr><td class="code" style="padding:14px 16px 14px 22px;background:${LIGHT['green-wash']};border-radius:10px;font-family:${FONT};font-size:40px;font-weight:800;line-height:1;letter-spacing:.12em;font-variant-numeric:tabular-nums;color:${LIGHT['ink']};-webkit-user-select:all;user-select:all">${escapeHtml(code)}</td></tr></table>`;
}
