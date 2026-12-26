/**
 * Tests for task show.
 * @task T4460
 * @epic T4454
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyProjectionPlan } from '../../dispatch/mvi-projection.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { applyAcPlan, planAcUpdate } from '../ac-table.js';
import { showTask, taskShow, taskShowOperation } from '../show.js';

describe('showTask', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('shows a task by ID', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Test task',
        status: 'pending',
        priority: 'high',
        description: 'Detailed info',
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await showTask('T001', env.tempDir, accessor);
    expect(result.id).toBe('T001');
    expect(result.title).toBe('Test task');
    expect(result.description).toBe('Detailed info');
  });

  describe('recent notes (T15325)', () => {
    const taskId = 'T001';

    it('makes a pinned note read at least 10x smaller than a saturated bare show (T15840)', async () => {
      const notes = ['initial', 'Release paused — wait for QA.\n保留', 'new evidence'];
      const acceptance = Array.from(
        { length: 40 },
        (_, i) => `Scenario ${i}: ${'Verify the persisted checkpoint after recovery. '.repeat(8)}`,
      );
      await seedTasks(accessor, [{ id: taskId, notes, acceptance }]);
      await accessor.transaction((tx) =>
        applyAcPlan(tx, taskId, planAcUpdate(taskId, [], acceptance)),
      );
      const bare = await taskShowOperation(env.tempDir, { taskId });
      const pinned = await taskShowOperation(env.tempDir, {
        taskId,
        recentNotes: 1,
        beforeNote: 2,
      });
      if (!bare.success) throw new Error(bare.error.message);
      if (!pinned.success) throw new Error(pinned.error.message);
      const original = applyProjectionPlan(bare.data, 'tasks.show', 'mvi');
      const slim = applyProjectionPlan(pinned.data, 'tasks.show', 'mvi');
      const full = applyProjectionPlan(pinned.data, 'tasks.show', 'full');
      expect(full).toBe(pinned.data);
      expect(full).toMatchObject({ task: { notes }, acRows: expect.any(Array) });
      expect(original).toHaveProperty('acRows.length', acceptance.length);
      expect(slim).toHaveProperty('task.notePage.items', [notes[1]]);
      expect(Buffer.byteLength(JSON.stringify(slim)) * 10).toBeLessThanOrEqual(
        Buffer.byteLength(JSON.stringify(original)),
      );
      expect(slim).toEqual({
        task: {
          id: taskId,
          title: pinned.data.task.title,
          status: pinned.data.task.status,
          scope: pinned.data.task.scope,
          notePage: pinned.data.task.notePage,
          _withheld: expect.objectContaining({ notes: Buffer.byteLength(JSON.stringify(notes)) }),
        },
        _withheld: expect.objectContaining({
          acRows: expect.any(Number),
          view: expect.any(Number),
        }),
      });
      expect(applyProjectionPlan(slim, 'tasks.show', 'mvi')).toEqual(slim);
    });

    it('keeps full evidence while projecting just the requested page', async () => {
      const notes = ['initial rejection', 'large '.repeat(2000), 'correction', 'verified'];
      await seedTasks(accessor, [{ id: taskId, notes }]);
      const plain = await taskShowOperation(env.tempDir, { taskId });
      expect(plain).toMatchObject({ success: true, data: { task: { notes } } });
      if (!plain.success) throw new Error(plain.error.message);
      expect(plain.data.task).not.toHaveProperty('notePage');

      const result = await taskShowOperation(env.tempDir, {
        taskId,
        recentNotes: 2,
        relations: true,
      });
      if (!result.success) throw new Error(result.error.message);
      expect(result.data.task.notes).toEqual(notes);
      const page = result.data.task.notePage;
      expect(page).toEqual({ items: notes.slice(2), total: 4, nextBeforeNote: 2 });
      const projected = applyProjectionPlan(result.data, 'tasks.show', 'mvi');
      expect(projected).toMatchObject({
        task: { notePage: page, _withheld: { notes: expect.any(Number) } },
        relations: { depends: [] },
      });
      expect(projected).not.toHaveProperty('task.notes');

      await seedTasks(accessor, [{ id: taskId, notes: [...notes, 'new observation'] }]);
      const older = await taskShowOperation(env.tempDir, {
        taskId,
        history: true,
        recentNotes: 2,
        beforeNote: page?.nextBeforeNote ?? undefined,
      });
      expect(older).toMatchObject({
        success: true,
        data: {
          task: { notePage: { items: notes.slice(0, 2), total: 5, nextBeforeNote: null } },
        },
      });
      if (!older.success) throw new Error(older.error.message);
      expect(applyProjectionPlan(older.data, 'tasks.show', 'mvi')).toHaveProperty('history');
    });

    it('follows only the records after a pin, including an append during recovery (T15765)', async () => {
      const history = ['unrelated', 'STOP release pending review'];
      const updates = Array.from({ length: 41 }, (_, i) => `update ${i}`);
      await seedTasks(accessor, [{ id: taskId, notes: [...history, ...updates] }]);
      const pinned = await taskShowOperation(env.tempDir, {
        taskId,
        recentNotes: 1,
        beforeNote: 2,
      });
      if (!pinned.success) throw new Error(pinned.error.message);
      const pin = pinned.data.task.notePage;
      expect(pin).toEqual({
        items: [history[1]],
        total: 43,
        nextBeforeNote: 1,
        newer: { count: 41, params: { taskId, recentNotes: 20, beforeNote: 22 } },
      });
      const projected = applyProjectionPlan(pinned.data, 'tasks.show', 'mvi');
      expect(projected).toHaveProperty('task.notePage', pin);
      expect(projected).not.toHaveProperty('task.notes');
      expect(JSON.stringify(projected)).not.toContain(updates[0]);

      const final = 'Combine the two changes before review';
      await seedTasks(accessor, [{ id: taskId, notes: [...history, ...updates, final] }]);
      const seen: string[] = [];
      let next = pin?.newer;
      for (const count of [41, 22, 2]) {
        expect(next?.count).toBe(count);
        if (!next) throw new Error('missing forward read');
        const page = await taskShowOperation(env.tempDir, next.params);
        if (!page.success) throw new Error(page.error.message);
        const batch = page.data.task.notePage;
        if (!batch) throw new Error('missing page');
        expect(batch.nextBeforeNote).toBe(history.length + seen.length);
        expect(batch.items.length).toBe(Math.min(count, 20));
        seen.push(...batch.items);
        next = batch.newer;
      }
      expect(seen).toEqual([...updates, final]);
      expect(next).toBeUndefined();
    });

    it('discloses empty and single-note histories without inventing a continuation', async () => {
      for (const items of [[], ['single']]) {
        await seedTasks(accessor, [{ id: taskId, notes: items }]);
        const result = await taskShowOperation(env.tempDir, { taskId, recentNotes: 20 });
        expect(result).toMatchObject({
          success: true,
          data: { task: { notePage: { items, total: items.length, nextBeforeNote: null } } },
        });
      }
    });

    it('refuses invalid page sizes, unpaired positions and stale bounds', async () => {
      await seedTasks(accessor, [{ id: taskId, notes: ['one'] }]);
      for (const params of [
        { recentNotes: 0 },
        { recentNotes: 1.5 },
        { recentNotes: 21 },
        { beforeNote: 1 },
        { recentNotes: 1, beforeNote: -1 },
        { recentNotes: 1, beforeNote: 2 },
      ]) {
        const result = await taskShowOperation(env.tempDir, { taskId, ...params });
        expect(result).toMatchObject({ success: false, error: { code: 'E_VALIDATION' } });
      }
    });
  });

  it('throws if task not found', async () => {
    await seedTasks(accessor, []);

    await expect(showTask('T999', env.tempDir, accessor)).rejects.toThrow('Task not found');
  });

  // ---------------------------------------------------------------------------
  // T10109 — Malformed task ID handling. `cleo show T932EP` historically
  // surfaced a KeyError 'data' instead of a clean LAFS envelope. The fix is
  // two-layered:
  //   1. Dispatch middleware (sanitizeTaskId) already rejects malformed IDs
  //      with E_VALIDATION_FAILED before the core handler runs.
  //   2. Core showTask defensively rejects format-violating IDs so direct
  //      callers (tests, in-process consumers, future API surfaces) get the
  //      same hard guard.
  // These tests lock in (2): every non-canonical input throws a CleoError
  // with INVALID_INPUT, never a TypeError / KeyError / silent DB miss.
  // ---------------------------------------------------------------------------

  describe('malformed task ID (T10109)', () => {
    const invalidIds = [
      ['T932EP', 'epic-suffixed orphan ID'],
      ['T-foo', 'dash-separator'],
      ['t9999', 'lowercase prefix'],
      ['T', 'prefix only, no digits'],
      ['TASKABC', 'non-digit body'],
      ['garbage', 'no prefix'],
      ['T123abc', 'digits then letters'],
      ['T 123', 'whitespace in middle'],
    ];

    for (const [input, label] of invalidIds) {
      it(`rejects ${label} (${JSON.stringify(input)}) with Invalid task ID format`, async () => {
        await seedTasks(accessor, []);
        await expect(showTask(input, env.tempDir, accessor)).rejects.toThrow(
          /Invalid task ID format/i,
        );
      });
    }

    it('rejects empty string with Task ID is required', async () => {
      await seedTasks(accessor, []);
      await expect(showTask('', env.tempDir, accessor)).rejects.toThrow(/Task ID is required/i);
    });

    it('accepts T0 as format-valid but returns Task not found when absent', async () => {
      // T0 matches the format pattern (T followed by digits) — it should fall
      // through to the not-found path, NOT be rejected as malformed.
      await seedTasks(accessor, []);
      await expect(showTask('T0', env.tempDir, accessor)).rejects.toThrow('Task not found: T0');
    });
  });

  // ---------------------------------------------------------------------------
  // T10109 — EngineResult wrapper contract. `taskShow` is the dispatch-layer
  // entry point; it MUST always resolve to a structured EngineResult (never
  // throw, never KeyError). These tests confirm every malformed input maps
  // to `{ success: false, error: { code, message } }` — the LAFS envelope
  // contract that consumers (CLI, MCP, HTTP) depend on.
  // ---------------------------------------------------------------------------

  describe('taskShow EngineResult envelope (T10109)', () => {
    it('returns success envelope for valid existing ID', async () => {
      await seedTasks(accessor, [
        {
          id: 'T001',
          title: 'Test',
          status: 'pending',
          priority: 'medium',
          createdAt: new Date().toISOString(),
        },
      ]);
      const result = await taskShow(env.tempDir, 'T001');
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data?.task.id).toBe('T001');
      }
    });

    it.each([
      ['T932EP', 'epic-suffixed orphan'],
      ['T-foo', 'dash-separator'],
      ['t9999', 'lowercase prefix'],
      ['T', 'prefix only'],
      ['TASKABC', 'non-digit body'],
      ['garbage', 'no prefix'],
      ['T123abc', 'digits then letters'],
      ['T 123', 'whitespace in middle'],
    ])('returns structured error envelope (not KeyError) for malformed input %j (%s)', async (input) => {
      await seedTasks(accessor, []);
      const result = await taskShow(env.tempDir, input);
      // Critical: never throws, always returns structured envelope
      expect(result).toBeDefined();
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error('Expected failure result for malformed input');
      }
      expect(result.error).toBeDefined();
      expect(typeof result.error.code).toBe('string');
      expect(typeof result.error.message).toBe('string');
      // The message should reference task ID format, not a generic DB miss
      expect(result.error.message).toMatch(/invalid task id format/i);
    });

    it('returns structured envelope for empty string', async () => {
      await seedTasks(accessor, []);
      const result = await taskShow(env.tempDir, '');
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error('Expected failure result for empty string');
      }
      expect(result.error.message).toMatch(/task id is required/i);
    });

    it('returns NOT_FOUND envelope for well-formed but absent ID', async () => {
      await seedTasks(accessor, []);
      const result = await taskShow(env.tempDir, 'T0');
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error('Expected failure result for missing task');
      }
      // Format-valid IDs that miss the DB get the NOT_FOUND surface, NOT
      // INVALID_INPUT — preserving the existing contract.
      expect(result.error.message).toMatch(/not found/i);
    });
  });

  it('includes children list', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Epic',
        status: 'active',
        priority: 'high',
        type: 'epic',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Child 1',
        status: 'pending',
        priority: 'medium',
        parentId: 'T001',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T003',
        title: 'Child 2',
        status: 'pending',
        priority: 'medium',
        parentId: 'T001',
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await showTask('T001', env.tempDir, accessor);
    expect(result.children).toEqual(['T002', 'T003']);
  });

  it('includes dependency status', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Dependency',
        status: 'done',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Blocked task',
        status: 'pending',
        priority: 'medium',
        depends: ['T001'],
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await showTask('T002', env.tempDir, accessor);
    expect(result.dependencyStatus).toHaveLength(1);
    expect(result.dependencyStatus![0]).toEqual({
      id: 'T001',
      status: 'done',
      title: 'Dependency',
    });
  });

  it('includes hierarchy path', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Epic',
        status: 'active',
        priority: 'high',
        type: 'epic',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Task',
        status: 'pending',
        priority: 'medium',
        parentId: 'T001',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T003',
        title: 'Subtask',
        status: 'pending',
        priority: 'medium',
        parentId: 'T002',
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await showTask('T003', env.tempDir, accessor);
    expect(result.hierarchyPath).toEqual(['T001', 'T002', 'T003']);
  });
});
