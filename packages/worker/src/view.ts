// The two MCP Apps. The record view, which `show_career_record` opens where
// the host renders views, shows the editable page from the tool's
// `structuredContent` and saves through the host with `save_career_record`.
// The home, which `show_career_home` opens, shows counts and copies prompts.
// Pure, so the view harness (`scripts/view.test.mjs`) builds the same document.
import { CAREER_RECORD_STYLE, RECORD_FORMS } from '@graphlog/core';
import type { Access } from './registry.js';
import TEXT from './surface-text.json' with { type: 'json' };

export const RECORD_VIEW_URI = 'ui://rolerecord/career-record';
export const RECORD_VIEW_MIME_TYPE = 'text/html;profile=mcp-app';

// `<` escaped so no text can close the script element.
const json = (value: unknown): string => JSON.stringify(value).replaceAll('<', '\\u003c');

/** `shell` is `record-view.html`; what the view tells the assistant is `surface-text.json`'s `view`. */
export function recordView(shell: string): string {
  return shell
    .replace('/*RECORD_STYLE*/', () => CAREER_RECORD_STYLE)
    .replace('/*RECORD_FORMS*/', () => json(RECORD_FORMS))
    .replace('/*VIEW_TEXT*/', () => json(TEXT.view));
}

export const HOME_VIEW_URI = 'ui://rolerecord/home';

/** `shell` is `home-view.html`; its words and prompts are `surface-text.json`'s `home`. */
export function homeView(shell: string): string {
  return shell.replace('/*HOME_TEXT*/', () => json(TEXT.home));
}

export interface HomeFacts {
  readonly version: number;
  readonly updatedAt: string | null;
  readonly comments: number;
}

/** Counts only: what the home card and the assistant read. */
export function homeFacts(stored: {
  readonly version: number;
  readonly updatedAt: string | null;
  readonly document: { readonly comments?: readonly unknown[] };
}): HomeFacts {
  return {
    version: stored.version,
    updatedAt: stored.updatedAt,
    comments: stored.document.comments?.length ?? 0,
  };
}

/** The line the assistant and a text-only client read. */
export function homeLine(home: HomeFacts, access: AccessFacts | null = null): string {
  const record =
    home.version === 0
      ? 'Career record: nothing stored yet.'
      : `Career record: version ${String(home.version)}, saved ${String(home.updatedAt)}, ${String(home.comments)} record comments.`;
  if (access === null) return record;
  return `${record} ${access.line}${access.payUrl === null ? '' : ` ${access.payLabel}: ${access.payUrl}`}`;
}

/** What the home card and the record view say about access (`rolerecord/hosting.md`); null with a voucher or no payments. */
export interface AccessFacts {
  readonly kind: 'trial' | 'paid' | 'read-only';
  readonly line: string;
  /** Null while the subscription renews. */
  readonly payUrl: string | null;
  readonly payLabel: string;
}

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');

/** The one date format every page, mail and view uses: "20 December 2026". */
export function longDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function accessFacts(access: Access, payUrl: string): AccessFacts | null {
  if (access.kind === 'full' || access.until === null) return null;
  const payLabel = TEXT.access.pay;
  if (access.kind === 'read-only') {
    const line = fill(TEXT.access.ended, { ended: longDate(access.until), deleteAt: longDate(access.deleteAt ?? access.until) });
    return { kind: access.kind, line, payUrl, payLabel };
  }
  const date = longDate(access.until);
  if (access.kind === 'trial') return { kind: access.kind, line: fill(TEXT.access.trial, { date }), payUrl, payLabel };
  return access.renews
    ? { kind: access.kind, line: fill(TEXT.access.renews, { date }), payUrl: null, payLabel }
    : { kind: access.kind, line: fill(TEXT.access.ends, { date }), payUrl, payLabel };
}

/** H4.1: what a write tool answers once access has ended. */
export function readOnlyText(access: Access, payUrl: string): string {
  const ended = access.until ?? 0;
  return fill(TEXT.access.refusal, { ended: longDate(ended), deleteAt: longDate(access.deleteAt ?? ended), url: payUrl });
}
