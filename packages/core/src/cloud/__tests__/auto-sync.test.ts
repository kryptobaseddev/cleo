/**
 * Automatic main-brain sync (T13468): session end and the tick run
 * `cloud sync` without the user, throttled, single-flight, skipped when no
 * store syncs, and a failure becomes one `cloud status` warning.
 *
 * @task T13468
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CloudSyncResult, CloudSyncStreamResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_SYNC_INTERVAL_MS,
  AUTO_SYNC_TIMEOUT_MS,
  type AutoSyncOptions,
  autoCloudSync,
  autoSyncWarning,
  readAutoSyncState,
  W_AUTO_SYNC_FAILED,
} from '../auto-sync.js';

let dir: string;
let home: string;
let project: string;
const api = 'https://api.nexus.test';
const streamId = 'project:demo';

function synced(): CloudSyncResult {
  const project: CloudSyncStreamResult = {
    scope: 'project',
    streamId,
    status: 'synced',
    refused: null,
    skipped: [],
    sealed: 0,
    built: 0,
    sent: 0,
    duplicates: 0,
    received: 0,
    staged: 0,
    redelivered: 0,
    applied: 0,
    held: 0,
    conflicts: 0,
    after: 0,
    head: 0,
  };
  return {
    apiUrl: api,
    warnings: [],
    streams: [project, { ...project, scope: 'global', streamId: 'home:user' }],
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-auto-sync-'));
  home = join(dir, 'home');
  project = join(dir, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(home, { recursive: true });
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  vi.stubEnv('CLEO_NEXUS_API_URL', api);
  writeFileSync(
    join(project, '.cleo', 'nexus-link.json'),
    JSON.stringify({
      version: 1,
      links: {
        [api]: {
          apiUrl: api,
          localProjectId: 'demo',
          remoteProjectId: 'demo',
          organizationId: 'org',
          label: 'demo',
          streamId,
          linkedAt: new Date().toISOString(),
          replicaId: 'replica',
        },
      },
    }),
  );
  vi.stubEnv('CLEO_AUTO_SYNC_INTERVAL_MIN', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Seams: sync on, admitted, a free lock, and a counting sync. */
function seams(over: Partial<AutoSyncOptions> = {}) {
  const sync = vi.fn(async () => synced());
  const opts: AutoSyncOptions = {
    cleoHome: home,
    syncEnabled: async () => true,
    admit: async () => ({ release: async () => {} }),
    lock: async () => ({ release: async () => {} }),
    sync,
    // Behave as after T13549 releases sync.push/sync.pull.
    unreleasedFlags: new Set(),
    // Outside a test runner or CI (vitest itself sets VITEST and NODE_ENV=test).
    env: {},
    ...over,
  };
  return { opts, sync };
}

describe('autoCloudSync (T13468)', () => {
  it('T15945 keeps a refusal visible while a different stream succeeds, then clears it on recovery', async () => {
    const response = synced();
    response.streams[1]!.status = 'refused';
    response.streams[1]!.refused = 'push refused';
    const now = new Date();
    const { opts } = seams({ now, sync: async () => response });
    expect(await autoCloudSync(project, 'tick', opts)).toBe('failed');
    expect(readAutoSyncState(home).lastError).toMatchObject({
      streamId: 'home:user',
      code: 'E_NEXUS_SYNC_REFUSED',
      message: 'push refused',
    });
    expect(readAutoSyncState(home).lastOkAt).toBeUndefined();
    expect(readAutoSyncState(home, streamId).lastOkAt).toBeDefined();
    expect(autoSyncWarning(home, [streamId, 'global'])?.message).toContain('home:user');
    expect(await autoCloudSync(project, 'tick', opts)).toBe('throttled');
    const later = new Date(now.getTime() + AUTO_SYNC_INTERVAL_MS);
    expect(await autoCloudSync(project, 'tick', seams({ now: later }).opts)).toBe('synced');
    expect(autoSyncWarning(home, [streamId, 'global'])).toBeNull();
  });

  it('T15945 never counts a disabled, unattached or paused stream as successful or failed', async () => {
    let now = new Date();
    for (const status of ['disabled', 'not-attached', 'paused'] as const) {
      const response = synced();
      for (const stream of response.streams) stream.status = status;
      const sync = vi.fn(async () => response);
      const { opts } = seams({ now, sync });
      expect(await autoCloudSync(project, 'tick', opts)).toBe('skipped');
      expect(readAutoSyncState(home, streamId).lastOkAt).toBeUndefined();
      expect(autoSyncWarning(home, [streamId, 'global'])).toBeNull();
      // The daemon ticks every minute: a skipped run waits for the interval too.
      opts.now = new Date(now.getTime() + 60_000);
      expect(await autoCloudSync(project, 'tick', opts)).toBe('throttled');
      expect(sync).toHaveBeenCalledTimes(1);
      now = new Date(now.getTime() + AUTO_SYNC_INTERVAL_MS);
    }
  });

  it('a held project is neither a success nor a failure, and waits for the interval (T16382)', async () => {
    let now = new Date();
    const broken = synced();
    broken.streams[0]!.status = 'failed';
    await autoCloudSync(project, 'tick', seams({ now, sync: async () => broken }).opts);
    expect(autoSyncWarning(home, [streamId])).not.toBeNull();
    const response = synced();
    Object.assign(response.streams[0]!, {
      status: 'refused',
      refused: 'on hold',
      refusedKind: 'held',
    });
    now = new Date(now.getTime() + AUTO_SYNC_INTERVAL_MS);
    const sync = vi.fn(async () => response);
    const { opts } = seams({ now, sync });
    expect(await autoCloudSync(project, 'tick', opts)).toBe('synced');
    expect(readAutoSyncState(home, streamId)).toEqual({
      lastAttemptAt: now.toISOString(),
      lastError: null,
    });
    expect(readAutoSyncState(home).lastOkAt).toBeDefined();
    // The advice to run the sync again went with the old failure.
    expect(autoSyncWarning(home, [streamId, 'global'])).toBeNull();
    opts.now = new Date(now.getTime() + 60_000);
    expect(await autoCloudSync(project, 'tick', opts)).toBe('throttled');
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('T15950 a skipped run uses its slot and keeps the last success and failure', async () => {
    const start = new Date();
    const response = synced();
    response.streams[1]!.status = 'refused';
    response.streams[1]!.refused = 'push refused';
    const first = seams({ now: start, sync: async () => response }).opts;
    expect(await autoCloudSync(project, 'tick', first)).toBe('failed');
    const before = [readAutoSyncState(home, streamId), readAutoSyncState(home)];
    const now = new Date(start.getTime() + AUTO_SYNC_INTERVAL_MS);
    const signedOut = async () => {
      throw Object.assign(new Error('sign in'), { code: 'E_NEXUS_NOT_SIGNED_IN' });
    };
    const { opts } = seams({ now, sync: signedOut });
    expect(await autoCloudSync(project, 'tick', opts)).toBe('skipped');
    const lastAttemptAt = now.toISOString();
    expect([readAutoSyncState(home, streamId), readAutoSyncState(home)]).toEqual(
      before.map((state) => ({ ...state, lastAttemptAt })),
    );
    expect(await autoCloudSync(project, 'tick', opts)).toBe('throttled');
  });

  it('T15950 never assigns legacy machine-wide evidence to a stream', async () => {
    const now = new Date();
    const legacy = {
      lastAttemptAt: now.toISOString(),
      lastOkAt: now.toISOString(),
      lastError: { at: now.toISOString(), code: 'E_OTHER', message: 'wrong project' },
    };
    writeFileSync(join(home, 'auto-sync.json'), JSON.stringify(legacy));
    expect(autoSyncWarning(home, [streamId, 'global'])).toBeNull();
    expect(readAutoSyncState(home, streamId)).toEqual({});
    const lock = vi.fn(async () => ({ release: async () => {} }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = autoCloudSync(
        project,
        'command',
        seams({ now, lock, writerActive: () => false }).opts,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(lock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4096);
      expect(await first).toBe('synced');
      expect(lock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    expect(readFileSync(join(home, 'auto-sync.json'), 'utf8')).toBe(JSON.stringify(legacy));
    // An older worker's next write cannot erase a current failure or retry delay.
    const later = new Date(now.getTime() + AUTO_SYNC_INTERVAL_MS);
    const response = synced();
    response.streams[0]!.status = 'failed';
    response.streams[0]!.refused = 'E_PROJECT: retry later';
    const attempt = seams({ now: later, sync: async () => response }).opts;
    expect(await autoCloudSync(project, 'command', attempt)).toBe('failed');
    writeFileSync(join(home, 'auto-sync.json'), JSON.stringify({ ...legacy, lastError: null }));
    expect(autoSyncWarning(home, [streamId, 'global'])?.message).toContain('E_PROJECT');
    expect(await autoCloudSync(project, 'command', attempt)).toBe('throttled');
  });

  it('no automatic trigger syncs under CI, VITEST or NODE_ENV=test (T13606)', async () => {
    for (const env of [{ CI: 'true' }, { VITEST: 'true' }, { NODE_ENV: 'test' }]) {
      for (const reason of ['session-end', 'tick', 'command'] as const) {
        const { opts, sync } = seams({ env });
        expect(await autoCloudSync(project, reason, opts)).toBe('disabled');
        expect(sync).not.toHaveBeenCalled();
      }
    }
    expect(readAutoSyncState(home).lastAttemptAt).toBeUndefined();
  });

  it('is inert while sync.push and sync.pull are unreleased: no state, no sync, no fetch (T13553)', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('no network in this test');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const unreleased = {
      ...seams().opts,
      unreleasedFlags: new Set(['sync.push', 'sync.pull']),
    };
    const { opts, sync } = seams();
    for (const reason of ['session-end', 'tick', 'command'] as const) {
      expect(await autoCloudSync(project, reason, { ...unreleased, sync })).toBe('disabled');
    }
    expect(sync).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readAutoSyncState(home).lastAttemptAt).toBeUndefined();
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('synced');
    vi.unstubAllGlobals();
  });

  it('session end runs one sync and records success', async () => {
    const { opts, sync } = seams();
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('synced');
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith(project);
    const s = readAutoSyncState(home);
    expect(s.lastOkAt).toBeDefined();
    expect(s.lastError).toBeNull();
    expect(autoSyncWarning(home)).toBeNull();
  });

  it('a failed sync is swallowed and becomes one cloud status warning, cleared by a success', async () => {
    const t0 = new Date('2026-10-10T00:00:00Z');
    const failing = seams({
      now: t0,
      sync: async () => {
        throw Object.assign(new Error('no answer'), { code: 'E_NEXUS_UNREACHABLE' });
      },
    });
    expect(await autoCloudSync(project, 'session-end', failing.opts)).toBe('failed');
    const w = autoSyncWarning(home);
    expect(w?.code).toBe(W_AUTO_SYNC_FAILED);
    expect(w?.message).toContain('E_NEXUS_UNREACHABLE');

    const ok = seams({ now: new Date(t0.getTime() + 2 * 60_000) });
    expect(await autoCloudSync(project, 'session-end', ok.opts)).toBe('synced');
    expect(autoSyncWarning(home)).toBeNull();
  });

  it('the tick throttles: no second sync within the interval, one after it', async () => {
    const t0 = new Date('2026-10-10T00:00:00Z');
    const a = seams({ now: t0 });
    expect(await autoCloudSync(project, 'tick', a.opts)).toBe('synced');
    const b = seams({ now: new Date(t0.getTime() + AUTO_SYNC_INTERVAL_MS - 1) });
    expect(await autoCloudSync(project, 'tick', b.opts)).toBe('throttled');
    expect(b.sync).not.toHaveBeenCalled();
    const c = seams({ now: new Date(t0.getTime() + AUTO_SYNC_INTERVAL_MS) });
    expect(await autoCloudSync(project, 'tick', c.opts)).toBe('synced');
  });

  it('CLEO_AUTO_SYNC_INTERVAL_MIN=0 turns the tick sync off; session end still syncs', async () => {
    vi.stubEnv('CLEO_AUTO_SYNC_INTERVAL_MIN', '0');
    const a = seams();
    expect(await autoCloudSync(project, 'tick', a.opts)).toBe('disabled');
    expect(a.sync).not.toHaveBeenCalled();
    expect(await autoCloudSync(project, 'session-end', a.opts)).toBe('synced');
  });

  it('a held lock means another process is syncing: no second sync', async () => {
    const { opts, sync } = seams({
      lock: async () => {
        throw new Error('lock held');
      },
    });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('busy');
    expect(sync).not.toHaveBeenCalled();
  });

  it('a sync that outlives its timeout keeps the lock until it settles (T13500)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let held = false;
      let released = 0;
      const lock = async () => {
        if (held) throw new Error('lock held');
        held = true;
        return {
          release: async () => {
            held = false;
            released += 1;
          },
        };
      };
      let finish: () => void = () => {};
      const sync = vi.fn(
        () => new Promise<CloudSyncResult>((resolve) => (finish = () => resolve(synced()))),
      );
      const start = new Date('2026-10-11T00:00:00Z');
      const { opts } = seams({ lock, sync, now: start });
      const first = autoCloudSync(project, 'session-end', opts);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_TIMEOUT_MS + 1);
      // The race has timed out, but the sync is still running: a second sync is busy.
      const later = new Date(start.getTime() + AUTO_SYNC_TIMEOUT_MS + 61_000);
      expect(await autoCloudSync(project, 'session-end', { ...opts, now: later })).toBe('busy');
      expect(sync).toHaveBeenCalledTimes(1);
      expect(released).toBe(0);
      finish();
      expect(await first).toBe('failed');
      expect(released).toBe(1);
      expect(readAutoSyncState(home).lastError?.code).toBe('E_AUTO_SYNC_TIMEOUT');
    } finally {
      vi.useRealTimers();
    }
  });

  it('two concurrent session ends sync once under the real lock', async () => {
    const sync = vi.fn(
      () => new Promise<CloudSyncResult>((resolve) => setTimeout(() => resolve(synced()), 50)),
    );
    const { lock: _lock, ...base } = seams({ sync }).opts;
    const outcomes = await Promise.all([
      autoCloudSync(project, 'session-end', base),
      autoCloudSync(project, 'session-end', base),
    ]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(outcomes.sort()).toEqual(['busy', 'synced']);
  });

  it('a lock lost mid-sync is abandoned, never released or thrown (T13468 LOW)', async () => {
    const release = vi.fn(async () => {});
    const abandon = vi.fn(async () => {});
    let lose: ((err: Error) => void) | undefined;
    const { opts } = seams({
      lock: async (onCompromised) => {
        lose = onCompromised;
        return { release, abandon };
      },
      sync: vi.fn(async () => {
        lose?.(new Error('lock compromised'));
        return synced();
      }),
    });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('synced');
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('skips quietly when no store has sync on', async () => {
    const { opts, sync } = seams({ syncEnabled: async () => false });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('skipped');
    expect(sync).not.toHaveBeenCalled();
    expect(autoSyncWarning(home)).toBeNull();
  });

  it('a signed-out device is a quiet skip, never a warning', async () => {
    const { opts } = seams({
      sync: async () => {
        throw Object.assign(new Error('sign in'), { code: 'E_NEXUS_NOT_SIGNED_IN' });
      },
    });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('skipped');
    expect(autoSyncWarning(home)).toBeNull();
  });

  it('under machine pressure the sync is deferred, not run', async () => {
    const { opts, sync } = seams({ admit: async () => null });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('deferred');
    expect(sync).not.toHaveBeenCalled();
  });

  it('a store another process is writing to defers the sync, so the writer goes first (T15192)', async () => {
    // The project store (not the global one under the CLEO home) has a writer.
    const { opts, sync } = seams({ writerActive: (db) => db !== join(home, 'cleo.db') });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('deferred');
    expect(sync).not.toHaveBeenCalled();
    // Nothing attempted: the next trigger is not throttled by this one.
    expect(readAutoSyncState(home).lastAttemptAt).toBeUndefined();
  });

  it('the default writer check reads the live writer leases: a fresh foreign lease defers, a lapsed one does not (T15192)', async () => {
    const db = new DatabaseSync(join(home, 'cleo.db'));
    db.exec(
      'CREATE TABLE _writer_leases (scope TEXT, lane TEXT, holder_pid INTEGER, heartbeat_at INTEGER, ttl_ms INTEGER, active INTEGER)',
    );
    db.prepare("INSERT INTO _writer_leases VALUES ('global', 'tasks', ?, ?, 30000, 1)").run(
      process.pid + 1,
      Date.now(),
    );
    const { opts, sync } = seams();
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('deferred');
    expect(sync).not.toHaveBeenCalled();
    // Its holder stopped heartbeating past the TTL: no writer.
    db.prepare('UPDATE _writer_leases SET heartbeat_at = ?').run(Date.now() - 60_000);
    db.close();
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('synced');
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('a manual cloud sync holding the machine lock makes the automatic one busy, never a warning (T15192)', async () => {
    const { opts } = seams({
      sync: async () => {
        throw Object.assign(new Error('another cloud sync is already running'), {
          code: 'E_NEXUS_VAULT_STORE_BUSY',
        });
      },
    });
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('busy');
    expect(autoSyncWarning(home)).toBeNull();
    expect(readAutoSyncState(home, streamId).lastAttemptAt).toBeUndefined();
    expect(await autoCloudSync(project, 'session-end', seams().opts)).toBe('synced');
  });

  it('the default sync-enabled check reads the real stores: absent stores are off', async () => {
    const { syncEnabled: _s, ...opts } = seams().opts;
    expect(await autoCloudSync(project, 'session-end', opts)).toBe('skipped');
  });
});
