/**
 * Session start reads the sessions table in bounded slices (T14453).
 *
 * `cleo session start` exhausted its 1.5 GB heap on a 2.2 GB store: the start
 * guard, chain link, predecessor update, predecessor debrief and the briefing's
 * last-handoff lookup each loaded EVERY session row, debrief and handoff JSON
 * included. A heap profile of a 4 380-session store copy put 1 745 of 2 212 MB
 * allocated in those whole-table loads.
 *
 * Proves, on a real store holding more ended sessions than one page:
 *  1. No `loadSessions` call made by session start is unfiltered, and none
 *     returns more than one page of rows.
 *  2. The chain link still names the newest ended same-scope session.
 *  3. `getLastHandoff` pages past ended sessions without a handoff to an older
 *     one that has it.
 *  4. A row whose scope JSON is malformed reads as global, as `rowToSession`
 *     reads it, instead of failing the scope filter for every row.
 *  5. Keyset paging finds every row when many sessions share one `endedAt`
 *     (the bulk end writes equal values).
 *
 * @task T14453
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, SessionLoadFilter } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// session start refreshes GLOBAL provider instruction files; never touch the
// developer's real files from a test.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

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

import { sessionStart } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { getLastHandoff } from '../handoff.js';

/** More than one page of ended sessions (the page size is 50). */
const ENDED_SESSIONS = 120;

let tempDir: string;

/** An ended global session; newer `index` ends later. Its debrief may omit the handoff. */
function endedSession(index: number, withHandoff: boolean, endedAtOverride?: string): Session {
  const endedAt = endedAtOverride ?? new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    id: `ses_seed_${String(index).padStart(4, '0')}`,
    name: `seed-${index}`,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: endedAt,
    endedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    // A large debrief: the payload whose whole-table load exhausted the heap.
    debriefJson: JSON.stringify({
      ...(withHandoff ? { handoff: { note: `handoff-${index}` } } : {}),
      padding: 'x'.repeat(4096),
    }),
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  loadCalls.length = 0;
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-t14453-'));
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

describe('session start reads sessions in bounded slices (T14453)', () => {
  it('never loads the whole sessions table and still chains to the newest ended session', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, true));
    }
    loadCalls.length = 0;

    const result = await sessionStart(tempDir, {
      scope: 'global',
      name: 'bounded',
      agentHandle: 'bounded',
    });
    expect(result.error?.message).toBeUndefined();
    expect(result.success).toBe(true);
    const newest = `ses_seed_${String(ENDED_SESSIONS - 1).padStart(4, '0')}`;
    expect(result.data?.previousSessionId).toBe(newest);

    expect(loadCalls.length).toBeGreaterThan(0);
    for (const call of loadCalls) {
      expect(call.filter).toBeDefined();
      expect(call.rows).toBeLessThanOrEqual(50);
    }
  });

  it('getLastHandoff pages past ended sessions that carry no handoff', async () => {
    const accessor = await getTaskAccessor(tempDir);
    // Only the oldest debrief holds a handoff; the 119 newer ones span three pages.
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, i === 0));
    }
    loadCalls.length = 0;

    const found = await getLastHandoff(tempDir, { type: 'global' });
    expect(found?.sessionId).toBe('ses_seed_0000');
    expect(found?.handoff).toEqual({ note: 'handoff-0' });
    expect(loadCalls.length).toBe(3);
    for (const call of loadCalls) expect(call.rows).toBeLessThanOrEqual(50);
  });

  it('reads a session with malformed scope JSON as global instead of failing (T14453)', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < 3; i++) await accessor.upsertSingleSession(endedSession(i, true));
    // The newest ended session carries scope JSON that does not parse.
    getNativeTasksDb(tempDir)!
      .prepare("UPDATE tasks_sessions SET scope_json = '{bad' WHERE id = ?")
      .run('ses_seed_0002');

    const found = await getLastHandoff(tempDir, { type: 'global' });
    expect(found?.sessionId).toBe('ses_seed_0002');

    const result = await sessionStart(tempDir, {
      scope: 'global',
      name: 'malformed',
      agentHandle: 'malformed',
    });
    expect(result.error?.message).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.data?.previousSessionId).toBe('ses_seed_0002');
  });

  it('pages every row when many ended sessions share one endedAt (T14453)', async () => {
    const accessor = await getTaskAccessor(tempDir);
    const sameInstant = new Date(Date.UTC(2026, 0, 1)).toISOString();
    // Only the lowest id holds a handoff: it sorts last, on the third page.
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, i === 0, sameInstant));
    }
    loadCalls.length = 0;

    const found = await getLastHandoff(tempDir, { type: 'global' });
    expect(found?.sessionId).toBe('ses_seed_0000');
    expect(loadCalls.length).toBe(3);
    for (const call of loadCalls) expect(call.rows).toBeLessThanOrEqual(50);
  });
});
