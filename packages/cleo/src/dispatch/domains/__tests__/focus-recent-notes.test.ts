/**
 * `cleo focus` carries the task's newest notes (T15044).
 *
 * Drives the real {@link FocusHandler} against a real test store.
 *
 * @task T15044
 */

import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectRootRef = { current: '/unset' };

vi.mock('../../../../../core/src/project-scope.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/project-scope.js')>(
    '../../../../../core/src/project-scope.js',
  );
  return {
    ...actual,
    getProjectRoot: vi.fn(() => projectRootRef.current),
  };
});

import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { closeBrainDb } from '../../../../../core/src/store/memory-sqlite.js';
import { focusCommand } from '../../../cli/commands/focus.js';
import { resetProjectionOptOut, setProjectionOptOut } from '../../../cli/projection-context.js';
import * as cli from '../../adapters/cli.js';
import { FocusHandler } from '../focus.js';

describe('focus recentNotes (T15044)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    projectRootRef.current = env.tempDir;
    closeBrainDb();
    const notes = Array.from({ length: 7 }, (_, i) => `note ${i + 1}`);
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Epic', type: 'epic' },
      { id: 'T001', title: 'With notes', type: 'task', parentId: 'T100', notes },
      {
        id: 'T003',
        title: 'Old hold',
        type: 'task',
        parentId: 'T100',
        notes: ['Do not merge PR 77 until QA signs off', ...notes],
      },
      { id: 'T002', title: 'No notes', type: 'task', parentId: 'T100' },
    ]);
  });

  afterEach(async () => {
    closeBrainDb();
    await env.cleanup();
  });

  it('includes the newest five notes, oldest first', async () => {
    const res = await new FocusHandler().query('show', { id: 'T001' });
    expect(res.success).toBe(true);
    const data = res.data as { recentNotes?: string[] };
    expect(data.recentNotes).toEqual(['note 3', 'note 4', 'note 5', 'note 6', 'note 7']);
  });

  it('keeps a hold older than the newest five notes (T15671)', async () => {
    const res = await new FocusHandler().query('show', { id: 'T003' });
    expect((res.data as { recentNotes?: string[] }).recentNotes).toEqual([
      'Do not merge PR 77 until QA signs off',
      ...['note 3', 'note 4', 'note 5', 'note 6', 'note 7'],
    ]);
  });

  it('returns every note for the lead view (T15671)', async () => {
    const res = await new FocusHandler().query('show', { id: 'T001', allNotes: true });
    expect((res.data as { recentNotes?: string[] }).recentNotes).toHaveLength(7);
  });

  it('asks for every note only with --full, as show --full returns (T15671)', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(focusCommand, { rawArgs: ['T001'] });
      expect(dispatch.mock.lastCall?.[3]).toEqual({ id: 'T001' });
      setProjectionOptOut(true);
      await runCommand(focusCommand, { rawArgs: ['T001'] });
      expect(dispatch.mock.lastCall?.[3]).toEqual({ id: 'T001', allNotes: true });
    } finally {
      resetProjectionOptOut();
      dispatch.mockRestore();
    }
  });

  it('omits recentNotes when the task has none', async () => {
    const res = await new FocusHandler().query('show', { id: 'T002' });
    expect(res.success).toBe(true);
    expect((res.data as { recentNotes?: string[] }).recentNotes).toBeUndefined();
  });
});
