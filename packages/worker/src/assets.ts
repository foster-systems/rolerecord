// The pages' font, from the files `packages/site` ships, served on this origin
// so a page loads nothing from another host; and the mails' mark (`mail.ts`).
import latin from '../../site/public/fonts/bricolage-grotesque-latin.woff2';
import latinExt from '../../site/public/fonts/bricolage-grotesque-latin-ext.woff2';
import licence from '../../site/public/fonts/bricolage-grotesque-OFL.txt';
import { MARK_DARK_PATH, MARK_PATH } from './mail.js';
import markDark from './mark-dark.png';
import mark from './mark.png';

const FILES = new Map<string, readonly [ArrayBuffer | string, string]>([
  ['/fonts/bricolage-grotesque-latin.woff2', [latin, 'font/woff2']],
  ['/fonts/bricolage-grotesque-latin-ext.woff2', [latinExt, 'font/woff2']],
  ['/fonts/bricolage-grotesque-OFL.txt', [licence, 'text/plain; charset=utf-8']],
  [MARK_PATH, [mark, 'image/png']],
  [MARK_DARK_PATH, [markDark, 'image/png']],
]);

export function assetFile(pathname: string): Response | null {
  const file = FILES.get(pathname);
  if (file === undefined) return null;
  return new Response(file[0], {
    headers: { 'content-type': file[1], 'cache-control': 'public, max-age=31536000, immutable' },
  });
}
