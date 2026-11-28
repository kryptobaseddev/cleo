/**
 * Session end reads one session row at a time (T14680).
 *
 * `cleo session end` aborted at the 1.5 GB heap on a large store AFTER its
 * write committed: the `--session` lookup, the summarization read, the
 * debrief, handoff and persist lookups and the chain walk each loaded EVERY
 * session row, debrief and handoff JSON included.
 *
 * Proves, on a real store holding more ended sessions than one page:
 *  1. Every `loadSessions` call made by session end and its debrief is
 *     filtered by id and returns at most one row.
 *  2. The debrief still walks the chain to the predecessor session start linked.
 *
 * @task T14680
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

import { sessionComputeDebrief, sessionEnd, sessionStart } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';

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
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-t14680-'));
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

describe('session end reads sessions one row at a time (T14680)', () => {
  it('ends the session and computes its debrief without a whole-table load', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, true));
    }
    const started = await sessionStart(tempDir, {
      scope: 'global',
      name: 'bounded-end',
      agentHandle: 'bounded-end',
    });
    expect(started.error?.message).toBeUndefined();
    const sessionId = started.data!.id;
    loadCalls.length = 0;

    const ended = await sessionEnd(tempDir, 'done', { sessionId });
    expect(ended.error?.message).toBeUndefined();
    expect(ended.data?.ended).toBe(true);
    const debrief = await sessionComputeDebrief(tempDir, sessionId, { note: 'bounded' });
    expect(debrief.error?.message).toBeUndefined();
    // Chained to the newest seeded session, which has no predecessor.
    expect(debrief.data?.chainPosition).toBe(2);
    expect(debrief.data?.chainLength).toBe(2);

    expect(loadCalls.length).toBeGreaterThan(0);
    for (const call of loadCalls) {
      expect(call.filter?.id).toBeDefined();
      expect(call.rows).toBeLessThanOrEqual(1);
    }
  });
});
