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
/** Every task read (T14679): the method, its filter or ids, and the rows it returned. */
const taskCalls: { method: string; arg: unknown; rows: number }[] = [];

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
              taskCalls.push({ method: 'queryTasks', arg: filters, rows: result.tasks.length });
              return result;
            };
          }
          if (prop === 'loadTasks') {
            return async (ids: string[]) => {
              const rows = await target.loadTasks(ids);
              taskCalls.push({ method: 'loadTasks', arg: ids, rows: rows.length });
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
import { loadOpenScopeTasks } from '../../tasks/task-next.js';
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
  taskCalls.length = 0;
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

/** A task row for the T14679 fixture. */
function task(id: string, overrides: Partial<Task>): Task {
  const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
  return {
    id,
    title: `Work item ${id}`,
    description: '',
    status: 'pending',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  } as Task;
}

/** Finished filler tasks: the population a whole-table read would load. */
const FINISHED_FILLER = 150;

/**
 * T9100 (epic, open: blocked)
 *   T9101 done
 *   T9102 pending, depends on T9110 (done, outside the epic)
 *   T9103 done
 *     T9104 pending subtask (in scope only through the finished T9103)
 *   T9105 archived (never counted)
 */
async function seedTaskFixture(): Promise<void> {
  const accessor = await getTaskAccessor(tempDir);
  const rows: Task[] = [
    task('T9110', { status: 'done' }),
    // Blocked, so the epic is not ranked into nextTasks (activeEpics drops those).
    task('T9100', { type: 'epic', title: 'Billing rewrite', status: 'blocked' }),
    task('T9101', { parentId: 'T9100', status: 'done' }),
    task('T9102', { parentId: 'T9100', depends: ['T9110'] }),
    task('T9103', { parentId: 'T9100', status: 'done' }),
    task('T9104', { parentId: 'T9103', type: 'subtask' }),
    task('T9105', { parentId: 'T9100', status: 'archived' }),
  ];
  for (let i = 0; i < FINISHED_FILLER; i++) {
    rows.push(task(`T${9200 + i}`, { status: i % 3 === 0 ? 'cancelled' : 'done' }));
  }
  for (const row of rows) await accessor.upsertSingleTask(row);
  // The last session suggested a finished task and an open one.
  await accessor.upsertSingleSession({
    ...endedSession(0, false),
    handoffJson: JSON.stringify({ nextSuggested: ['T9110', 'T9102'] }),
  });
}

describe('session start briefing reads tasks in bounded slices (T14679)', () => {
  it('loads no more task rows than the open tasks, however many are finished', async () => {
    await seedTaskFixture();
    taskCalls.length = 0;

    const result = await sessionStart(tempDir, {
      scope: 'global',
      name: 'tasks-bounded',
      agentHandle: 'tasks-bounded',
    });
    expect(result.error?.message).toBeUndefined();
    expect(result.success).toBe(true);

    expect(taskCalls.length).toBeGreaterThan(0);
    // Three open tasks (T9100, T9102, T9104); every read is filtered and none
    // returns the finished population.
    for (const call of taskCalls) {
      if (call.method === 'queryTasks') expect(call.arg).not.toEqual({});
      expect(call.rows).toBeLessThanOrEqual(3);
    }
  });

  it('still reports epic completion, scope, readiness and live handoff status exactly', async () => {
    await seedTaskFixture();
    const { computeBriefing } = await import('../briefing.js');

    const global = await computeBriefing(tempDir, { scope: 'global', maxEpics: 10 });
    // 4 counted descendants (archived T9105 excluded), 2 of them finished.
    expect(global.activeEpics.find((epic) => epic.id === 'T9100')?.completionPercent).toBe(50);
    // T9102's dependency T9110 is done (read by id), so T9102 is ready.
    expect(global.nextTasks.map((next) => next.id)).toEqual(
      expect.arrayContaining(['T9102', 'T9104']),
    );
    expect(global.lastSession?.nextSuggestedLive).toEqual([
      { id: 'T9110', status: 'done', stale: true },
      { id: 'T9102', status: 'pending', stale: false },
    ]);

    // T9104 is in the epic's scope through its finished parent T9103.
    const scoped = await computeBriefing(tempDir, { scope: 'epic:T9100', maxNextTasks: 10 });
    expect(scoped.nextTasks.map((next) => next.id).sort()).toEqual(['T9102', 'T9104']);
  });
});

describe('loadOpenScopeTasks is filtered in SQL, capped and summary-only (T14682)', () => {
  it('reads open summary rows only, in default order, up to the cap', async () => {
    await seedTaskFixture();
    const accessor = await getTaskAccessor(tempDir);
    taskCalls.length = 0;

    const all = await loadOpenScopeTasks(accessor, undefined);
    expect(all.map((t) => t.id).sort()).toEqual(['T9100', 'T9102', 'T9104']);
    // Summary rows: the free text is left out.
    for (const t of all) expect(t.description).toBe('');

    const capped = await loadOpenScopeTasks(accessor, undefined, 2);
    expect(capped).toHaveLength(2);
    expect(capped.map((t) => t.id)).toEqual(all.slice(0, 2).map((t) => t.id));
  });

  it('reads a rooted scope without any finished row and through finished parents', async () => {
    await seedTaskFixture();
    const accessor = await getTaskAccessor(tempDir);
    taskCalls.length = 0;

    const scoped = await loadOpenScopeTasks(accessor, { type: 'epic', epicId: 'T9100' });
    expect(scoped.map((t) => t.id).sort()).toEqual(['T9100', 'T9102', 'T9104']);
    // The finished T9101/T9103 are excluded in SQL, not loaded and dropped.
    for (const call of taskCalls) expect(call.rows).toBeLessThanOrEqual(3);
  });

  it('leaves an open task under an archived parent out of scope, as queryTasks({}) did', async () => {
    await seedTaskFixture();
    const accessor = await getTaskAccessor(tempDir);
    // T9105 is archived; T9106 is an open subtask under it.
    await accessor.upsertSingleTask(task('T9106', { parentId: 'T9105', type: 'subtask' }));

    const scoped = await loadOpenScopeTasks(accessor, { type: 'epic', epicId: 'T9100' });
    expect(scoped.map((t) => t.id)).not.toContain('T9106');
    // It is still open work in the global scope.
    expect((await loadOpenScopeTasks(accessor, undefined)).map((t) => t.id)).toContain('T9106');
  });
});
