/**
 * Session list reads stay bounded, and the T14853 session-lifecycle gaps are
 * covered (T14860).
 *
 * T14853 bounded every session read on the mutation path but left two reads
 * that still materialised the whole table: core `listSessions` (no status, or
 * status ended) and the CLI's `cleo session list` (engine `sessionList`). Both
 * loaded every row, debrief and handoff JSON included, then sorted and sliced
 * in memory: the same heap exhaustion on a 3 GB store.
 *
 * On a real store holding many large ended sessions plus a few active ones:
 *  1. `listSessions` with a limit orders and limits in SQL, newest first, and
 *     reads at most `limit` rows, with or without a status.
 *  2. `sessionList` pages in SQL and still reports total, filtered, truncated
 *     and the page metadata exactly as before, for active, status, all and
 *     offset paging.
 *  3. The DataAccessor window (newestStarted) and count (countSessions) agree
 *     with each other and with a full read.
 * It also asserts what the T14853 tests only checked loosely: endStaleSessions
 * ends exactly the stale sessions, endSession through the bound-session path
 * reads and ends only the bound row, and sessionStatus picks the newest active
 * session when the caller is unbound.
 *
 * @task T14860
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, SessionLoadFilter } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Every `loadSessions` call: the filter it passed and how many rows came back. */
const loadCalls: { filter: SessionLoadFilter | undefined; rows: number }[] = [];

vi.mock('../../store/data-accessor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/data-accessor.js')>();
  return {
    ...actual,
    getTaskAccessor: async (...args: Parameters<typeof actual.getTaskAccessor>) => {
      const accessor = await actual.getTaskAccessor(...args);
      return new Proxy(accessor, {
        get(target, prop, receiver) {
          if (prop === 'loadSessions') {
            return async (filter?: SessionLoadFilter) => {
              const rows = await target.loadSessions(filter);
              loadCalls.push({ filter, rows: rows.length });
              return rows;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

import { sessionList } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { endSession, endStaleSessions, listSessions, sessionStatus } from '../index.js';

/** Many ended sessions, each with a large debrief: the payload that exhausted the heap. */
const ENDED_SESSIONS = 60;
const ACTIVE_OLD = ['ses_active_old_a', 'ses_active_old_b'];
const ACTIVE_MID = 'ses_active_mid';
const ACTIVE_NEW = 'ses_active_new';
const TOTAL = ENDED_SESSIONS + ACTIVE_OLD.length + 2;
const DAY_MS = 86_400_000;

let tempDir: string;

/** Seeds start in January 2026, before every active session below; session `index` started `index` minutes after a fixed epoch, so a larger index is newer. */
function endedSession(index: number): Session {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    id: 'ses_seed_' + String(index).padStart(4, '0'),
    name: 'seed-' + index,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt,
    endedAt: new Date(Date.UTC(2026, 0, 1, 0, index, 30)).toISOString(),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    debriefJson: JSON.stringify({ handoff: { note: 'h-' + index }, padding: 'x'.repeat(8192) }),
  } as Session;
}

function activeSession(id: string, startedAt: string): Session {
  return {
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session;
}

/** No load may be unfiltered, and none may return the whole table. */
function expectBounded(maxRows: number = TOTAL - 1): void {
  expect(loadCalls.length).toBeGreaterThan(0);
  for (const call of loadCalls) {
    expect(call.filter).toBeDefined();
    expect(call.rows).toBeLessThanOrEqual(maxRows);
  }
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  loadCalls.length = 0;
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-t14860-'));
  const cleoDir = join(tempDir, '.cleo');
  await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const accessor = await getTaskAccessor(tempDir);
  for (let i = 0; i < ENDED_SESSIONS; i++) await accessor.upsertSingleSession(endedSession(i));
  const now = Date.now();
  // Two long-idle active sessions (stale), then two recent ones.
  await accessor.upsertSingleSession(
    activeSession(ACTIVE_OLD[0] as string, new Date(now - 90 * DAY_MS).toISOString()),
  );
  await accessor.upsertSingleSession(
    activeSession(ACTIVE_OLD[1] as string, new Date(now - 80 * DAY_MS).toISOString()),
  );
  await accessor.upsertSingleSession(
    activeSession(ACTIVE_MID, new Date(now - 10 * 60_000).toISOString()),
  );
  await accessor.upsertSingleSession(
    activeSession(ACTIVE_NEW, new Date(now - 5 * 60_000).toISOString()),
  );
  loadCalls.length = 0;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
    () => {},
  );
});

describe('listSessions orders and limits in SQL (T14860)', () => {
  it('with no status, a limit reads only the newest rows, newest first', async () => {
    const rows = await listSessions(tempDir, { limit: 3 });
    expect(rows.map((s) => s.id)).toEqual([ACTIVE_NEW, ACTIVE_MID, ACTIVE_OLD[1]]);
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.filter?.newestStarted).toEqual({ limit: 3 });
    expect(loadCalls[0]?.rows).toBe(3);
  });

  it('status ended with a limit reads only the limit, newest first', async () => {
    const rows = await listSessions(tempDir, { status: 'ended', limit: 4 });
    expect(rows.map((s) => s.id)).toEqual([
      'ses_seed_0059',
      'ses_seed_0058',
      'ses_seed_0057',
      'ses_seed_0056',
    ]);
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.filter?.status).toBe('ended');
    expect(loadCalls[0]?.rows).toBe(4);
  });

  it('a limit larger than the table returns every row', async () => {
    const rows = await listSessions(tempDir, { limit: 1000 });
    expect(rows).toHaveLength(TOTAL);
    expect(rows[0]?.id).toBe(ACTIVE_NEW);
    expect(rows[TOTAL - 1]?.id).toBe('ses_seed_0000');
  });

  it('without a limit it still lists every matching row, newest first', async () => {
    const all = await listSessions(tempDir, {});
    expect(all).toHaveLength(TOTAL);
    const stamps = all.map((s) => Date.parse(s.startedAt));
    expect(stamps).toEqual([...stamps].sort((a, b) => b - a));
    const ended = await listSessions(tempDir, { status: 'ended' });
    expect(ended).toHaveLength(ENDED_SESSIONS);
    expect(ended.every((s) => s.status === 'ended')).toBe(true);
  });

  it('breaks a startedAt tie on id, so the limited page is stable', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const tie = '2030-01-01T00:00:00.000Z';
    await accessor.upsertSingleSession(activeSession('ses_tie_a', tie));
    await accessor.upsertSingleSession(activeSession('ses_tie_b', tie));
    const rows = await listSessions(tempDir, { limit: 2 });
    expect(rows.map((s) => s.id)).toEqual(['ses_tie_b', 'ses_tie_a']);
  });
});

describe('cleo session list (sessionList) pages in SQL (T14860)', () => {
  it('the default page is the 10 newest rows, with the totals of the whole table', async () => {
    const result = await sessionList(tempDir, {});
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions).toHaveLength(10);
    expect(result.data.sessions[0]?.id).toBe(ACTIVE_NEW);
    expect(result.data.total).toBe(TOTAL);
    expect(result.data.filtered).toBe(TOTAL);
    expect(result.data._meta).toEqual({ truncated: true, total: TOTAL });
    expect(result.page).toMatchObject({ mode: 'offset', limit: 10, offset: 0, total: TOTAL });
    expectBounded(10);
  });

  it('never calls an unfiltered loadSessions, whatever the params', async () => {
    for (const params of [
      {},
      { active: true },
      { active: false },
      { status: 'ended' },
      { all: true, limit: 5, offset: 5 },
    ]) {
      loadCalls.length = 0;
      await sessionList(tempDir, params);
      expect(loadCalls.length).toBeGreaterThan(0);
      for (const call of loadCalls) {
        expect(call.filter).toBeDefined();
        expect(call.rows).toBeLessThanOrEqual(10);
      }
    }
  });

  it('active=true lists the four active sessions, newest first', async () => {
    const result = await sessionList(tempDir, { active: true });
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions.map((s) => s.id)).toEqual([
      ACTIVE_NEW,
      ACTIVE_MID,
      ACTIVE_OLD[1],
      ACTIVE_OLD[0],
    ]);
    expect(result.data.total).toBe(TOTAL);
    expect(result.data.filtered).toBe(4);
    expect(result.data._meta.truncated).toBe(false);
  });

  it('active=false lists the ended sessions only', async () => {
    const result = await sessionList(tempDir, { active: false, limit: 3 });
    if (!result.success) throw new Error('sessionList failed');
    expect(result.data.sessions.map((s) => s.id)).toEqual([
      'ses_seed_0059',
      'ses_seed_0058',
      'ses_seed_0057',
    ]);
    expect(result.data.filtered).toBe(ENDED_SESSIONS);
    expect(result.data._meta.truncated).toBe(true);
  });

  it('an explicit status wins over active, and an unknown status matches nothing', async () => {
    const ended = await sessionList(tempDir, { status: 'ended', active: true, limit: 2 });
    if (!ended.success) throw new Error('sessionList failed');
    expect(ended.data.filtered).toBe(ENDED_SESSIONS);
    expect(ended.data.sessions.every((s) => s.status === 'ended')).toBe(true);

    loadCalls.length = 0;
    const none = await sessionList(tempDir, { status: 'no-such-status' });
    if (!none.success) throw new Error('sessionList failed');
    expect(none.data.sessions).toEqual([]);
    expect(none.data.filtered).toBe(0);
    expect(none.data._meta.truncated).toBe(false);
    expect(none.page).toEqual({ mode: 'none' });
    expect(loadCalls).toHaveLength(0);
  });

  it('offset paging walks the newest-first order without overlap', async () => {
    const first = await sessionList(tempDir, { limit: 5, offset: 0 });
    const second = await sessionList(tempDir, { limit: 5, offset: 5 });
    if (!first.success || !second.success) throw new Error('sessionList failed');
    const ids = [...first.data.sessions, ...second.data.sessions].map((s) => s.id);
    expect(new Set(ids).size).toBe(10);
    const full = await listSessions(tempDir, { limit: 10 });
    expect(ids).toEqual(full.map((s) => s.id));
    expect(second.data._meta.truncated).toBe(true);
    expect(second.page).toMatchObject({ mode: 'offset', limit: 5, offset: 5, hasMore: true });
  });

  it('limit 0 returns every match, and an offset past the end returns an empty page', async () => {
    const everything = await sessionList(tempDir, { limit: 0 });
    if (!everything.success) throw new Error('sessionList failed');
    expect(everything.data.sessions).toHaveLength(TOTAL);
    expect(everything.data._meta.truncated).toBe(false);

    const past = await sessionList(tempDir, { limit: 5, offset: TOTAL + 10 });
    if (!past.success) throw new Error('sessionList failed');
    expect(past.data.sessions).toEqual([]);
    expect(past.data._meta.truncated).toBe(true);
    expect(past.page).toMatchObject({ mode: 'offset', hasMore: false });
  });
});

describe('the accessor window and count agree (T14860)', () => {
  it('countSessions matches a full read for every filter', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const everything = await accessor.loadSessions();
    expect(await accessor.countSessions()).toBe(everything.length);
    expect(await accessor.countSessions({})).toBe(everything.length);
    expect(await accessor.countSessions({ status: 'active' })).toBe(4);
    expect(await accessor.countSessions({ status: 'ended' })).toBe(ENDED_SESSIONS);
    expect(await accessor.countSessions({ excludeStatus: 'active' })).toBe(ENDED_SESSIONS);
    expect(await accessor.countSessions({ id: ACTIVE_NEW })).toBe(1);
    expect(await accessor.countSessions({ id: 'ses_missing' })).toBe(0);
    expect(await accessor.countSessions({ withHandoff: true })).toBe(ENDED_SESSIONS);
  });

  it('newestStarted skips offset rows and caps at limit, newest first', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const page = await accessor.loadSessions({ newestStarted: { limit: 3, offset: 2 } });
    expect(page.map((s) => s.id)).toEqual([ACTIVE_OLD[1], ACTIVE_OLD[0], 'ses_seed_0059']);
    const none = await accessor.loadSessions({ newestStarted: { limit: 3, offset: TOTAL } });
    expect(none).toEqual([]);
    const narrowed = await accessor.loadSessions({
      status: 'active',
      newestStarted: { limit: 2 },
    });
    expect(narrowed.map((s) => s.id)).toEqual([ACTIVE_NEW, ACTIVE_MID]);
  });
});

describe('session lifecycle gaps left by T14853 (T14860)', () => {
  it('endStaleSessions ends exactly the stale sessions and no others', async () => {
    const result = await endStaleSessions(
      tempDir,
      { stale: '30d', staleAgeMs: 30 * DAY_MS, apply: true },
      {
        callerSessionId: null,
        isAlive: () => false,
        isHarnessLive: () => false,
        requestBackup: async () => undefined,
      },
    );
    expect([...result.ended].sort()).toEqual([...ACTIVE_OLD].sort());
    expect(result.excluded).toEqual([]);
    expect(result.recent).toBe(2);
    expect(result.failed).toBeUndefined();
    expect(result.dryRun).toBe(false);
    expect(result.backupRequested).toBe(true);

    const accessor = await getTaskAccessor(tempDir);
    for (const id of ACTIVE_OLD) {
      const [row] = await accessor.loadSessions({ id });
      expect(row?.status).toBe('ended');
      expect(row?.endedAt).toBeTruthy();
    }
    const stillActive = await accessor.loadSessions({ status: 'active' });
    expect(stillActive.map((s) => s.id).sort()).toEqual([ACTIVE_MID, ACTIVE_NEW].sort());
  });

  it('endStaleSessions without apply names the stale sessions and writes nothing', async () => {
    const result = await endStaleSessions(
      tempDir,
      { stale: '30d', staleAgeMs: 30 * DAY_MS },
      { callerSessionId: null, isAlive: () => false, isHarnessLive: () => false },
    );
    expect([...result.ended].sort()).toEqual([...ACTIVE_OLD].sort());
    expect(result.dryRun).toBe(true);
    const accessor = await getTaskAccessor(tempDir);
    expect(await accessor.countSessions({ status: 'active' })).toBe(4);
  });

  it('endStaleSessions never ends the caller, even when it is stale', async () => {
    const result = await endStaleSessions(
      tempDir,
      { stale: '30d', staleAgeMs: 30 * DAY_MS, apply: true },
      {
        callerSessionId: ACTIVE_OLD[0] as string,
        isAlive: () => false,
        isHarnessLive: () => false,
        requestBackup: async () => undefined,
      },
    );
    expect(result.ended).toEqual([ACTIVE_OLD[1]]);
    expect(result.excluded).toEqual([{ sessionId: ACTIVE_OLD[0], reason: 'caller' }]);
    const accessor = await getTaskAccessor(tempDir);
    const [kept] = await accessor.loadSessions({ id: ACTIVE_OLD[0] as string });
    expect(kept?.status).toBe('active');
  });

  it('endSession through the bound-session path reads and ends only the bound row', async () => {
    vi.stubEnv('CLEO_SESSION_ID', ACTIVE_MID);
    loadCalls.length = 0;
    const ended = await endSession(tempDir, {});
    expect(ended.id).toBe(ACTIVE_MID);
    expect(ended.status).toBe('ended');
    expectBounded(1);
    for (const call of loadCalls) expect(call.filter?.id).toBe(ACTIVE_MID);

    const accessor = await getTaskAccessor(tempDir);
    const [row] = await accessor.loadSessions({ id: ACTIVE_MID });
    expect(row?.status).toBe('ended');
    // The other active sessions are untouched: the implicit target is never "the newest".
    const others = await accessor.loadSessions({ status: 'active' });
    expect(others.map((s) => s.id).sort()).toEqual([...ACTIVE_OLD, ACTIVE_NEW].sort());
  });

  it('sessionStatus picks the newest active session when the caller is unbound', async () => {
    const session = await sessionStatus(tempDir, {});
    expect(session?.id).toBe(ACTIVE_NEW);
    expectBounded(4);
    for (const call of loadCalls) expect(call.filter?.status).toBe('active');
  });

  it('sessionStatus prefers the bound session over a newer active one', async () => {
    vi.stubEnv('CLEO_SESSION_ID', ACTIVE_MID);
    const session = await sessionStatus(tempDir, {});
    expect(session?.id).toBe(ACTIVE_MID);
  });
});
