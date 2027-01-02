/**
 * `cleo focus` carries the task's newest notes (T15044).
 *
 * Drives the real {@link FocusHandler} against a real test store.
 *
 * @task T15044
 */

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
import { createAttachmentStore } from '../../../../../core/src/store/attachment-store.js';
import { closeBrainDb } from '../../../../../core/src/store/memory-sqlite.js';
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

  it('names an attached plan with its title and the command that opens it (T16615)', async () => {
    const body = Buffer.from('# Reader plan\n\nSteps.\n');
    await createAttachmentStore().put(
      body,
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: body.byteLength },
      'task',
      'T001',
      'test',
      env.tempDir,
      { slug: 'reader-plan', type: 'plan' },
    );
    const plansOf = async (id: string) =>
      ((await new FocusHandler().query('show', { id })).data as { plans?: { lines: string[] } })
        .plans;
    expect((await plansOf('T001'))?.lines).toEqual([
      'Reader plan (T001, draft): cleo docs fetch reader-plan',
    ]);
    expect(await plansOf('T002')).toBeUndefined();
  });

  it('omits recentNotes when the task has none', async () => {
    const res = await new FocusHandler().query('show', { id: 'T002' });
    expect(res.success).toBe(true);
    expect((res.data as { recentNotes?: string[] }).recentNotes).toBeUndefined();
  });
});
