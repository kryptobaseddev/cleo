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
 *  3. The chain walk counts three or more links, stops on a cycle through its
 *     visited set, and stops at a link whose session is missing.
 *  4. The handoff reads only open tasks (never `queryTasks({})`, which loads
 *     every task row) and still reports the same blockers, bugs and suggestions.
 *
 * @task T14680
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, SessionLoadFilter, Task, TaskQueryFilters } from '@cleocode/contracts';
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
/** Every `queryTasks` call: its filters and how many rows came back. */
const taskQueries: { filters: TaskQueryFilters; rows: number }[] = [];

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
          if (prop === 'queryTasks') {
            return async (filters: TaskQueryFilters) => {
              const result = await target.queryTasks(filters);
              taskQueries.push({ filters, rows: result.tasks.length });
              return result;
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
import { getNativeTasksDb } from '../../store/sqlite.js';
import { computeDebrief, computeHandoff } from '../handoff.js';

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
  taskQueries.length = 0;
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

/**
 * Store sessions linked `[id, previousSessionId, nextSessionId]`. The rows go
 * in unlinked first: the link columns are foreign keys to other rows.
 */
async function storeChain(links: [string, string?, string?][]): Promise<void> {
  const accessor = await getTaskAccessor(tempDir);
  const base = { ...endedSession(0, false), debriefJson: undefined };
  for (const [id] of links)
    await accessor.upsertSingleSession({ ...base, id, name: id } as Session);
  for (const [id, previousSessionId, nextSessionId] of links) {
    await accessor.upsertSingleSession({
      ...base,
      id,
      name: id,
      ...(previousSessionId ? { previousSessionId } : {}),
      ...(nextSessionId ? { nextSessionId } : {}),
    } as Session);
  }
}

describe('debrief chain walk reads one link at a time (T14680)', () => {
  it('counts a chain of four links from its third session', async () => {
    await storeChain([
      ['ses_a', undefined, 'ses_b'],
      ['ses_b', 'ses_a', 'ses_c'],
      ['ses_c', 'ses_b', 'ses_d'],
      ['ses_d', 'ses_c'],
    ]);
    const debrief = await computeDebrief(tempDir, { sessionId: 'ses_c' });
    expect(debrief.chainPosition).toBe(3);
    expect(debrief.chainLength).toBe(4);
  });

  it('stops on a cycle through the visited set', async () => {
    // ses_x and ses_y point at each other both ways.
    await storeChain([
      ['ses_x', 'ses_y', 'ses_y'],
      ['ses_y', 'ses_x', 'ses_x'],
    ]);
    const debrief = await computeDebrief(tempDir, { sessionId: 'ses_x' });
    expect(debrief.chainPosition).toBe(2);
    expect(debrief.chainLength).toBe(2);
  });

  it('stops at a link whose session is missing', async () => {
    await storeChain([['ses_tail']]);
    // A legacy row can name a session that no longer exists; the foreign key
    // refuses writing one now, so write it with enforcement off.
    const db = getNativeTasksDb(tempDir)!;
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare("UPDATE tasks_sessions SET previous_session_id = 'ses_gone' WHERE id = ?").run(
      'ses_tail',
    );
    db.exec('PRAGMA foreign_keys = ON');

    const debrief = await computeDebrief(tempDir, { sessionId: 'ses_tail' });
    expect(debrief.chainPosition).toBe(2);
    expect(debrief.chainLength).toBe(2);
  });
});

/** A task row for the handoff tests. */
function task(id: string, status: Task['status'], extra: Partial<Task> = {}): Task {
  return { id, title: id, description: `${id} fixture`, status, priority: 'medium', ...extra };
}

describe('the handoff reads only open tasks (T14680)', () => {
  it('never loads every task row and reports the same open work', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < 40; i++) await accessor.upsertSingleTask(task(`T${1000 + i}`, 'done'));
    await accessor.upsertSingleTask(task('T2001', 'pending', { priority: 'high' }));
    await accessor.upsertSingleTask(task('T2002', 'blocked'));
    await accessor.upsertSingleTask(task('T2003', 'active', { labels: ['bug'] }));
    await accessor.upsertSingleTask(task('T2004', 'cancelled', { labels: ['bug'] }));
    await accessor.upsertSingleSession({
      ...endedSession(0, false),
      id: 'ses_open_tasks',
      status: 'active',
      endedAt: undefined,
    } as Session);
    taskQueries.length = 0;

    const handoff = await computeHandoff(tempDir, { sessionId: 'ses_open_tasks' });
    expect(handoff.openBlockers).toEqual(['T2002']);
    expect(handoff.openBugs).toEqual(['T2003']);
    expect([...handoff.nextSuggested].sort()).toEqual(['T2001', 'T2002', 'T2003']);

    expect(taskQueries.length).toBeGreaterThan(0);
    for (const call of taskQueries) {
      expect(call.filters.excludeStatus).toEqual(expect.arrayContaining(['done', 'cancelled']));
      expect(call.rows).toBeLessThanOrEqual(3);
    }
  });

  it('scopes an epic session to its open subtree', async () => {
    const accessor = await getTaskAccessor(tempDir);
    await accessor.upsertSingleTask(task('T3000', 'active', { type: 'epic' }));
    await accessor.upsertSingleTask(task('T3001', 'done', { parentId: 'T3000' }));
    await accessor.upsertSingleTask(task('T3002', 'blocked', { parentId: 'T3001' }));
    await accessor.upsertSingleTask(task('T3003', 'blocked'));
    await accessor.upsertSingleSession({
      ...endedSession(0, false),
      id: 'ses_epic',
      status: 'active',
      endedAt: undefined,
      scope: { type: 'epic', epicId: 'T3000' },
    } as Session);

    const handoff = await computeHandoff(tempDir, { sessionId: 'ses_epic' });
    // T3002 sits under a done parent: still in scope. T3003 is outside the epic.
    expect(handoff.openBlockers).toEqual(['T3002']);
    expect(handoff.nextSuggested).not.toContain('T3003');
    expect(handoff.nextSuggested).not.toContain('T3001');
  });
});
