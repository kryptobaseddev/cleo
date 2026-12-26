/**
 * T12684 — every focus read that reports or acts on the current task goes
 * through `readLiveFocus`, so no reader (inject, bootstrap, orchestrator
 * startup, stats, validation, attention, drift) surfaces a finished task.
 *
 * @task T12684
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskWorkState } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectTasks } from '../../inject/index.js';
import { buildBrainState } from '../../orchestration/bootstrap.js';
import { type DataAccessor, getTaskAccessor } from '../../store/data-accessor.js';
import { createSession } from '../../store/session-store.js';
import { resetDbState } from '../../store/sqlite.js';
import { currentTask } from '../../task-work/index.js';
import { taskComplete } from '../../tasks/complete.js';
import { focusStateKey, LEGACY_FOCUS_STATE_KEY, readLiveFocus } from '../focus-state-store.js';

const roots: string[] = [];

async function scratchProject(): Promise<{ root: string; acc: DataAccessor }> {
  const root = mkdtempSync(join(tmpdir(), 'cleo-t12684-'));
  roots.push(root);
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(
    join(root, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: 'proj-t12684', projectHash: 'hash-t12684' }),
  );
  const acc = await getTaskAccessor(root);
  const tasks: Array<[string, 'done' | 'cancelled' | 'archived' | 'pending']> = [
    ['T1', 'done'],
    ['T2', 'cancelled'],
    ['T3', 'pending'],
    ['T5', 'archived'],
  ];
  for (const [id, status] of tasks)
    await acc.upsertSingleTask({
      id,
      title: `task ${id}`,
      description: 'T12684 fixture',
      status,
      priority: 'medium',
      acceptance: ['first', 'second', 'third'],
      createdAt: '2026-09-18T00:00:00Z',
    });
  return { root, acc };
}

const focusOn = (currentTask: string): TaskWorkState =>
  ({ currentTask, currentPhase: null, sessionNote: 'kept', nextAction: null }) as TaskWorkState;

beforeEach(() => {
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  resetDbState();
});

afterEach(() => {
  resetDbState();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('readLiveFocus — the one validating focus reader', () => {
  it.each([
    ['T1', 'done'],
    ['T2', 'cancelled'],
    ['T5', 'archived'],
    ['T404', 'missing'],
  ])('a pointer at %s (%s) is null + staleFocus, the blob kept', async (id, status) => {
    const { acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn(id));
    const live = await readLiveFocus(acc, null);
    expect(live.currentTask).toBeNull();
    expect(live.staleFocus).toEqual({ taskId: id, status });
    expect(live.state?.sessionNote).toBe('kept');
  });

  it('a workable pointer is the current task', async () => {
    const { acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn('T3'));
    expect(await readLiveFocus(acc, null)).toMatchObject({ currentTask: 'T3', staleFocus: null });
  });
});

describe("another session's completion", () => {
  it("leaves session B's key untouched, but B is reported stale", async () => {
    const { root, acc } = await scratchProject();
    // T12501: an env id binds only when its session row exists.
    for (const id of ['ses_a', 'ses_b'])
      await createSession(
        {
          id,
          name: id,
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: new Date().toISOString(),
        },
        root,
      );
    await acc.setMetaValue(focusStateKey('ses_a'), focusOn('T3'));
    await acc.setMetaValue(focusStateKey('ses_b'), focusOn('T3'));

    vi.stubEnv('CLEO_SESSION_ID', 'ses_a');
    const done = await taskComplete(root, 'T3');
    expect(done.error).toBeUndefined();

    // B's stored pointer is B's to change — completion by A does not touch it.
    const raw = await acc.getMetaValue<TaskWorkState>(focusStateKey('ses_b'));
    expect(raw?.currentTask).toBe('T3');
    // …but every reader reports it stale, never current.
    expect(await readLiveFocus(acc, 'ses_b')).toMatchObject({
      currentTask: null,
      staleFocus: { taskId: 'T3', status: 'done' },
    });
    vi.stubEnv('CLEO_SESSION_ID', 'ses_b');
    const current = await currentTask(root, acc);
    expect(current.currentTask).toBeNull();
    expect(current.staleFocus).toEqual({ taskId: 'T3', status: 'done' });
  });
});

describe('inject and bootstrap never put a finished task into agent context', () => {
  it('inject --focused-only on a cancelled focus injects no finished task', async () => {
    const { root, acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn('T2'));
    const result = (await injectTasks({ focusedOnly: true, cwd: root }, acc)) as {
      tasks: Array<{ id: string; status: string }>;
    };
    // Only the workable task; no done, cancelled or archived one.
    expect(result.tasks.map((t) => t.id)).toEqual(['T3']);
  });

  it('bootstrap has no current task when the focus points at a done task', async () => {
    const { root, acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn('T1'));
    const brain = await buildBrainState(root, { speed: 'fast' }, acc);
    expect(brain.currentTask).toBeUndefined();
  });

  it('bootstrap keeps a workable current task', async () => {
    const { root, acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn('T3'));
    const brain = await buildBrainState(root, { speed: 'fast' }, acc);
    expect(brain.currentTask).toMatchObject({ id: 'T3' });
  });
});

// The per-call source scan lives in focus-reader-scan-T12698.test.ts.

describe('readLiveFocus reads the pointed status alone (T15079)', () => {
  it.each([
    ['T1', 'done'],
    ['T5', 'archived'],
    ['T404', 'missing'],
    ['T3', null],
  ])('a pointer at %s reads as %s without loading the task row', async (id, stale) => {
    const { acc } = await scratchProject();
    await acc.setMetaValue(LEGACY_FOCUS_STATE_KEY, focusOn(id));
    const statusOnly = new Proxy(acc, {
      get(target, key) {
        if (key === 'loadSingleTask') throw new Error('readLiveFocus loaded the whole task row');
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const live = await readLiveFocus(statusOnly, null);
    expect(live.staleFocus?.status ?? null).toBe(stale);
    expect(live.currentTask).toBe(stale ? null : id);
  });

  it('loadTaskStatus returns the derived status, archived included, or null', async () => {
    const { acc } = await scratchProject();
    expect(await acc.loadTaskStatus?.('T1')).toBe('done');
    expect(await acc.loadTaskStatus?.('T5')).toBe('archived');
    expect(await acc.loadTaskStatus?.('T3')).toBe('pending');
    expect(await acc.loadTaskStatus?.('T404')).toBeNull();
  });
});
