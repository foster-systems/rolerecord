// `readHistory`'s order and failure answers. Local `workerd` has no point-in-time
// recovery, so the object is a script of what production's would answer.
import { describe, expect, it } from 'vitest';
import type { DumpResult } from '../src/dumps.js';
import { readHistory, type RecoveryObject } from '../src/restore.js';
import type { HistoryCopy, TenantStatus } from '../src/tenant.js';

const TENANT = '9c857230-fb10-4349-9236-8cadd38d32d8';
const AT = '2026-11-06T21:37:54.000Z';
const READ: HistoryCopy = {
  copy: { tenantId: TENANT, exportedAt: AT, schemaVersion: 7, version: 3, record: {} } as unknown as HistoryCopy['copy'],
  dropped: { application: [{ id: 1, company: 'Premco' }] },
};

interface Script {
  firstRestart?: 'aborts' | 'resolves';
  read?: 'ok' | 'throws';
  wayBack?: 'ok' | 'throws';
  dump?: DumpResult['outcome'] | 'throws';
  versionAfter?: number;
}

function scripted(script: Script = {}) {
  const calls: string[] = [];
  let restarts = 0;
  const object: RecoveryObject = {
    bookmarkAt: async (at) => (calls.push(`bookmarkAt ${at}`), 'then'),
    prepareRestore: async (bookmark) => {
      calls.push(`prepareRestore ${bookmark}`);
      if (bookmark === 'before' && script.wayBack === 'throws') throw new Error('storage gone');
      return 'before';
    },
    restart: async () => {
      calls.push('restart');
      restarts += 1;
      if (restarts === 1 && script.firstRestart === 'resolves') return;
      throw new Error('aborted');
    },
    status: async () => {
      calls.push('status');
      return { version: restarts < 2 ? 3 : (script.versionAfter ?? 3) } as TenantStatus;
    },
    historyCopy: async (at) => {
      calls.push(`historyCopy ${at}`);
      if (script.read === 'throws') throw new Error('unreadable');
      return READ;
    },
    dump: async () => {
      calls.push('dump');
      if (script.dump === 'throws') throw new Error('r2 down');
      return { tenantId: TENANT, key: null, bytes: 0, ms: 0, outcome: script.dump ?? 'written' };
    },
  };
  const forget = async () => {
    calls.push('forget');
  };
  return { calls, read: () => readHistory(() => object, TENANT, AT, forget) };
}

describe('a copy from history [story:O3]', () => {
  it('C1812 - restores to the time, reads it, restores the moment before, then retakes today\'s copy', async () => {
    const run = scripted();
    expect(await run.read()).toEqual({ status: 200, body: { tenantId: TENANT, at: AT, ...READ } });
    expect(run.calls).toEqual([
      'status',
      `bookmarkAt ${AT}`,
      'prepareRestore then',
      'restart',
      `historyCopy ${AT}`,
      'prepareRestore before',
      'restart',
      'status',
      'dump',
    ]);
  });

  it('C1813 - a read that fails still goes back, and says why it failed', async () => {
    const run = scripted({ read: 'throws' });
    expect(await run.read()).toEqual({ status: 500, body: { tenantId: TENANT, error: 'unreadable' } });
    expect(run.calls).toContain('prepareRestore before');
    expect(run.calls.filter((call) => call === 'restart')).toHaveLength(2);
  });

  it('C1814 - a way back that fails names the bookmark to restore', async () => {
    const run = scripted({ wayBack: 'throws' });
    expect(await run.read()).toEqual({
      status: 500,
      body: { tenantId: TENANT, error: `the object may still hold ${AT}; restore undoBookmark now`, undoBookmark: 'before' },
    });
    expect(run.calls).not.toContain('dump');
  });

  it('C1817 - a way back whose object answers another version than before is not taken for success', async () => {
    const run = scripted({ versionAfter: 2 });
    expect(await run.read()).toEqual({
      status: 500,
      body: { tenantId: TENANT, error: `the object may still hold ${AT}; restore undoBookmark now`, undoBookmark: 'before' },
    });
    expect(run.calls).not.toContain('dump');
  });

  it('C1815 - an object that does not restart is pointed back at the moment before, nothing is read, and the undo is named', async () => {
    const run = scripted({ firstRestart: 'resolves' });
    expect(await run.read()).toEqual({
      status: 500,
      body: { tenantId: TENANT, error: `the object did not restart; nothing was read. If its record shows ${AT}, restore undoBookmark`, undoBookmark: 'before' },
    });
    expect(run.calls).toEqual(['status', `bookmarkAt ${AT}`, 'prepareRestore then', 'restart', 'prepareRestore before']);
  });

  it('C1816 - an empty record deletes today\'s copy, and a failed retake is a warning beside the read', async () => {
    const empty = scripted({ dump: 'empty' });
    expect((await empty.read()).status).toBe(200);
    expect(empty.calls.slice(-2)).toEqual(['dump', 'forget']);

    const failed = scripted({ dump: 'throws' });
    expect(await failed.read()).toEqual({
      status: 200,
      body: { tenantId: TENANT, at: AT, ...READ, warning: "today's daily copy may hold that moment; run dump for this account" },
    });
  });
});
