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

import { capEnvelopeData, ENVELOPE_DATA_BYTE_CAP } from '../../dispatch/mvi-projection.js';
import { sessionStart } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { loadOpenScopeTasks, OPEN_SCOPE_TASK_CAP } from '../../tasks/task-next.js';
import { writeFocusState } from '../focus-state-store.js';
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
    // A real description, so a summary row that drops it is tested (T14682 F3).
    description: `Long-form notes for ${id}: why it matters and how to verify it.`,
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
      // T15046: session start embeds the briefing only when asked.
      briefing: true,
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

    const { tasks: all, total, truncated } = await loadOpenScopeTasks(accessor, undefined);
    expect(all.map((t) => t.id).sort()).toEqual(['T9100', 'T9102', 'T9104']);
    expect({ total, truncated }).toEqual({ total: 3, truncated: false });
    // Summary rows leave out the free text a full read carries.
    const full = (await accessor.queryTasks({ ids: ['T9102'] })).tasks[0];
    expect(full?.description).toContain('Long-form notes for T9102');
    for (const t of all) expect(t.description).toBe('');

    const capped = await loadOpenScopeTasks(accessor, undefined, 2);
    expect(capped.tasks).toHaveLength(2);
    expect(capped.tasks.map((t) => t.id)).toEqual(all.slice(0, 2).map((t) => t.id));
    // A cut is never silent: the total and the flag say so.
    expect({ total: capped.total, truncated: capped.truncated }).toEqual({
      total: 3,
      truncated: true,
    });
  });

  it('reads a rooted scope without any finished row and through finished parents', async () => {
    await seedTaskFixture();
    const accessor = await getTaskAccessor(tempDir);
    taskCalls.length = 0;

    const scoped = await loadOpenScopeTasks(accessor, { type: 'epic', epicId: 'T9100' });
    expect(scoped.tasks.map((t) => t.id).sort()).toEqual(['T9100', 'T9102', 'T9104']);
    expect(scoped.total).toBe(3);
    // The finished T9101/T9103 are excluded in SQL, not loaded and dropped.
    for (const call of taskCalls) expect(call.rows).toBeLessThanOrEqual(3);
  });

  it('leaves an open task under an archived parent out of scope, as queryTasks({}) did', async () => {
    await seedTaskFixture();
    const accessor = await getTaskAccessor(tempDir);
    // T9105 is archived; T9106 is an open subtask under it.
    await accessor.upsertSingleTask(task('T9106', { parentId: 'T9105', type: 'subtask' }));

    const scoped = await loadOpenScopeTasks(accessor, { type: 'epic', epicId: 'T9100' });
    expect(scoped.tasks.map((t) => t.id)).not.toContain('T9106');
    // It is still open work in the global scope.
    expect((await loadOpenScopeTasks(accessor, undefined)).tasks.map((t) => t.id)).toContain(
      'T9106',
    );
  });
});

/** Open filler tasks, more than OPEN_SCOPE_TASK_CAP, ahead of the epic by position. */
const OPEN_FILLER = OPEN_SCOPE_TASK_CAP + 50;

/**
 * More open tasks than the cap (T14682): {@link OPEN_FILLER} root tasks at
 * positions 1..N, then epic T9300 (position N+100) with open children T9301
 * and T9302 past the cap by position. Raw inserts: thousands of accessor
 * writes would take minutes.
 */
async function seedPastTheCap(): Promise<void> {
  const accessor = await getTaskAccessor(tempDir);
  await accessor.upsertSingleTask(
    task('T9300', { type: 'epic', status: 'blocked', position: OPEN_FILLER + 100 }),
  );
  await accessor.upsertSingleTask(
    task('T9301', { parentId: 'T9300', position: OPEN_FILLER + 101 }),
  );
  await accessor.upsertSingleTask(
    task('T9302', { parentId: 'T9300', position: OPEN_FILLER + 102 }),
  );
  const db = getNativeTasksDb(tempDir)!;
  const insert = db.prepare(
    `INSERT INTO tasks_tasks (id, title, description, status, priority, type, position, created_at, updated_at)
     VALUES (?, ?, '', 'pending', 'medium', 'task', ?, ?, ?)`,
  );
  const at = new Date(Date.UTC(2026, 0, 1)).toISOString();
  db.exec('BEGIN');
  for (let i = 0; i < OPEN_FILLER; i++) insert.run(`T${20000 + i}`, `Filler ${i}`, i + 1, at, at);
  db.exec('COMMIT');
}

describe('a capped briefing keeps its scope and focus, and says it was capped (T14682)', () => {
  it('lists a scoped epic whose tasks lie past the global cap, and warns that ranking was capped', async () => {
    await seedPastTheCap();
    const { computeBriefing } = await import('../briefing.js');

    const scopedBriefing = await computeBriefing(tempDir, {
      scope: 'epic:T9300',
      maxNextTasks: 10,
    });
    // The epic holds 3 open tasks, far under the cap: its scope is read rooted.
    expect(scopedBriefing.nextTasks.map((next) => next.id).sort()).toEqual(['T9301', 'T9302']);
    expect(scopedBriefing.taskCap).toEqual({
      cap: OPEN_SCOPE_TASK_CAP,
      scopeTotal: 3,
      globalTotal: OPEN_FILLER + 3,
    });
    const ranking = scopedBriefing.warnings?.find((w) => w.startsWith('W_TASKS_CAPPED'));
    expect(ranking).toContain('ranking leverage');
    expect(ranking).toContain('project');
    expect(ranking).not.toContain('tasks past the cap are not listed');

    const globalBriefing = await computeBriefing(tempDir, { scope: 'global' });
    expect(globalBriefing.taskCap).toEqual({
      cap: OPEN_SCOPE_TASK_CAP,
      scopeTotal: OPEN_FILLER + 3,
    });
    const capped = globalBriefing.warnings?.find((w) => w.startsWith('W_TASKS_CAPPED'));
    expect(capped).toContain(`the first ${OPEN_SCOPE_TASK_CAP} of ${OPEN_FILLER + 3} open tasks`);
    expect(capped).toContain('resume.open');
    expect(capped).toContain(
      'cleo session board --limit 5 --no-git-page --no-prs --field /data/tasks',
    );
    expect(capped).toContain('cleo_session_board {"limit":5,"gitPage":false,"prs":false}');
    expect(capped).toContain('coverage.nextCursor');
    expect(Object.values(globalBriefing.resume!.open).reduce((n, count) => n + count, 0)).toBe(
      OPEN_FILLER + 3,
    );
  });

  it('keeps a focused task that lies past the cap as the current task', async () => {
    await seedPastTheCap();
    const accessor = await getTaskAccessor(tempDir);
    await writeFocusState(accessor, 'ses_focus_past_cap', {
      currentTask: 'T9302',
      currentPhase: null,
      blockedUntil: null,
      sessionNote: null,
      sessionNotes: [],
      nextAction: null,
      primarySession: 'ses_focus_past_cap',
    });
    const { computeBriefing } = await import('../briefing.js');

    const briefing = await computeBriefing(tempDir, {
      scope: 'global',
      activeSessionId: 'ses_focus_past_cap',
    });
    expect(briefing.currentTask?.id).toBe('T9302');
    expect(briefing.staleFocus).toBeUndefined();
  });
});

describe('session start returns the session record unless --briefing (T15046)', () => {
  /** UTF-8 bytes of a value's JSON. */
  const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

  it.each([
    true,
    false,
  ])('T15478 discards predecessor PR verdicts on --briefing (debrief %s)', async (rich) => {
    const accessor = await getTaskAccessor(tempDir);
    const handoff = { nextAction: 'Merge #3277', actionPrStatus: 'verified-open' };
    const pred = {
      ...endedSession(1, false),
      debriefJson: rich ? JSON.stringify({ handoff }) : undefined,
      handoffJson: JSON.stringify(handoff),
    };
    await accessor.upsertSingleSession(pred);
    const result = await sessionStart(tempDir, {
      scope: 'global',
      agentHandle: 'reader',
      briefing: true,
    });
    const safe = { ...handoff, actionPrStatus: 'unknown' };
    expect(result.data).toMatchObject({
      previousSessionId: pred.id,
      ...(rich ? { previousDebrief: { handoff: safe } } : { previousHandoff: safe }),
    });
    const [source] = await accessor.loadSessions({ id: pred.id });
    expect(source?.handoffJson).toBe(pred.handoffJson);
    if (rich) expect(source?.debriefJson).toBe(pred.debriefJson);
  });

  it('stays under the envelope cap on a large store; --briefing embeds the briefing', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, true));
    }
    await seedTaskFixture();
    // The newest ended session carries a 1 MB debrief: what an embedded
    // predecessor debrief used to put in every session start.
    await accessor.upsertSingleSession({
      ...endedSession(ENDED_SESSIONS, true),
      debriefJson: JSON.stringify({ handoff: { note: 'big' }, padding: 'x'.repeat(1_000_000) }),
    });

    const plain = await sessionStart(tempDir, { scope: 'global', agentHandle: 'plain' });
    expect(plain.error?.message).toBeUndefined();
    const data: Record<string, unknown> = { ...plain.data };
    expect(data['briefing']).toBeUndefined();
    expect(data['previousDebrief']).toBeUndefined();
    expect(data['_next']).toEqual({ briefing: 'cleo briefing' });
    expect(bytes(data)).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);

    const withBriefing = await sessionStart(tempDir, {
      scope: 'global',
      agentHandle: 'with-briefing',
      briefing: true,
    });
    expect(withBriefing.error?.message).toBeUndefined();
    const full: Record<string, unknown> = { ...withBriefing.data };
    expect(full['briefing']).toBeDefined();
    expect(full['previousDebrief']).toBeDefined();
    expect(bytes(full)).toBeGreaterThan(1_000_000);
    // The dispatch cap cuts that opt-in payload too, and says where the rest is.
    const capped = capEnvelopeData(full, { fullView: 'cleo briefing --full' });
    expect(capped.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    expect((capped.data as Record<string, unknown>)['id']).toBe(full['id']);
  });
});

describe('briefing on a large fixture store stays under the envelope cap (T15046)', () => {
  /** UTF-8 bytes of a value's JSON. */
  const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

  it('caps the default briefing, names its full view, and the full briefing keeps every byte', async () => {
    const accessor = await getTaskAccessor(tempDir);
    for (let i = 0; i < ENDED_SESSIONS; i++) {
      await accessor.upsertSingleSession(endedSession(i, true));
    }
    await seedTaskFixture();
    await seedPastTheCap();
    // The newest ended session carries a 200 KB handoff note.
    const note = 'n'.repeat(200_000);
    await accessor.upsertSingleSession({
      ...endedSession(ENDED_SESSIONS, false),
      handoffJson: JSON.stringify({ note, nextSuggested: ['T9102'] }),
    });
    const { computeBriefing } = await import('../briefing.js');

    const briefing = await computeBriefing(tempDir, { scope: 'global' });
    // The full view (`cleo briefing --full` skips cap and token budget) is the whole briefing.
    expect(briefing.lastSession?.handoff.note).toBe(note);
    expect(bytes(briefing)).toBeGreaterThan(ENVELOPE_DATA_BYTE_CAP);

    const capped = capEnvelopeData(briefing, { fullView: 'cleo briefing --full' });
    expect(capped.capped).toBe(true);
    expect(capped.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    const out = capped.data as Record<string, unknown>;
    expect(out['_truncated']).toBe(true);
    expect(out['_capped']).toMatchObject({
      fullView: 'cleo briefing --full',
      originalBytes: bytes(briefing),
    });
    // The cut hit the oversized handoff note, not the small sections.
    expect((out['_capped'] as { trimmed: string[] }).trimmed).toContain('/lastSession');
  });
});
