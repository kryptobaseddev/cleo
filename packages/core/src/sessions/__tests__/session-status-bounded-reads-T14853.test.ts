/**
 * Session status and the session-lifecycle reads stay bounded (T14853).
 *
 * `cleo add` exited 134 (V8 OOM at the 1536 MB cap) on a 3.1 GB store: every
 * mutation runs session enforcement, which called `sessionStatus`, which
 * loaded EVERY session row with its debrief and handoff JSON (779 MB of
 * session rows). The process aborted before the add could even report its
 * validation error. T14453 bounded `session start`; this proves the
 * remaining mutation-path reads are bounded too.
 *
 * On a real store holding many large ended sessions plus one active session:
 *  1. `sessionStatus` / `getActiveSessionInfo` (the enforcement read) make no
 *     unfiltered `loadSessions` call and still find the bound session.
 *  2. `resumeSession`, `endSession` with an id, `listSessions` with a status
 *     and `endStaleSessions` read only the rows they need, with the same
 *     results as before.
 *
 * @task T14853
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

import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  endSession,
  endStaleSessions,
  listSessions,
  resumeSession,
  sessionStatus,
} from '../index.js';
import { getActiveSessionInfo } from '../session-enforcement.js';

/** Many ended sessions, each with a large debrief: the payload that exhausted the heap. */
const ENDED_SESSIONS = 120;
const ACTIVE_ID = 'ses_active_0001';

let tempDir: string;

function endedSession(index: number): Session {
  const endedAt = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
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
    debriefJson: JSON.stringify({ handoff: { note: `h-${index}` }, padding: 'x'.repeat(8192) }),
  } as Session;
}

function activeSession(): Session {
  const startedAt = new Date().toISOString();
  return {
    id: ACTIVE_ID,
    name: 'active-one',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session;
}

/** No call may be unfiltered, and none may return the whole table. */
function expectBounded(): void {
  expect(loadCalls.length).toBeGreaterThan(0);
  for (const call of loadCalls) {
    expect(call.filter).toBeDefined();
    expect(call.rows).toBeLessThan(ENDED_SESSIONS);
  }
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  loadCalls.length = 0;
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-t14853-'));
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
  await accessor.upsertSingleSession(activeSession());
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

describe('session reads on the mutation path stay bounded (T14853)', () => {
  it('sessionStatus (the enforcement read for every mutation) never loads the whole table', async () => {
    expect(await sessionStatus(tempDir, {})).toBeNull();
    expect(await getActiveSessionInfo(tempDir)).toBeNull();
    vi.stubEnv('CLEO_SESSION_ID', ACTIVE_ID);
    expect((await sessionStatus(tempDir, {}))?.id).toBe(ACTIVE_ID);
    expect((await getActiveSessionInfo(tempDir))?.id).toBe(ACTIVE_ID);
    expect(loadCalls).toHaveLength(0);
  });

  it('sessionStatus returns null, still bounded, when no session is active', async () => {
    const accessor = await getTaskAccessor(tempDir);
    await accessor.upsertSingleSession({
      ...activeSession(),
      status: 'ended',
      endedAt: new Date().toISOString(),
    } as Session);
    loadCalls.length = 0;
    expect(await sessionStatus(tempDir, {})).toBeNull();
    expect(loadCalls).toHaveLength(0);
  });

  it('resumeSession reads only the target row and reactivates an ended session', async () => {
    const resumed = await resumeSession(tempDir, { sessionId: 'ses_seed_0005' });
    expect(resumed.id).toBe('ses_seed_0005');
    expect(resumed.status).toBe('active');
    expectBounded();
    for (const call of loadCalls.filter((c) => c.filter?.id)) expect(call.rows).toBe(1);
  });

  it('resumeSession still reports an unknown id as not found', async () => {
    await expect(resumeSession(tempDir, { sessionId: 'ses_missing' })).rejects.toThrow(
      /Session not found/,
    );
    expectBounded();
  });

  it('endSession with an explicit id reads only that row', async () => {
    const ended = await endSession(tempDir, { sessionId: ACTIVE_ID });
    expect(ended.id).toBe(ACTIVE_ID);
    expect(ended.status).toBe('ended');
    expectBounded();
  });

  it('listSessions with a status narrows in SQL; without one it still lists everything', async () => {
    const active = await listSessions(tempDir, { status: 'active' });
    expect(active.map((s) => s.id)).toEqual([ACTIVE_ID]);
    expectBounded();

    const all = await listSessions(tempDir, {});
    expect(all.length).toBe(ENDED_SESSIONS + 1);
  });

  it('endStaleSessions reads only active rows', async () => {
    const result = await endStaleSessions(tempDir, { stale: '30d', staleAgeMs: 30 * 86_400_000 });
    expect(result).toBeDefined();
    expectBounded();
  });
});
