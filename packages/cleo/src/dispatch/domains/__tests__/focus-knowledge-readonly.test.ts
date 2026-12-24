/**
 * `cleo focus` reads knowledge and never repairs it (T15660).
 *
 * Drives the real {@link FocusHandler} against a real test store that holds
 * defects `cleo doctor knowledge --fix` would repair.
 *
 * @task T15660
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectRootRef = { current: '/unset' };

vi.mock('../../../../../core/src/project-scope.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/project-scope.js')>(
    '../../../../../core/src/project-scope.js',
  );
  return { ...actual, getProjectRoot: vi.fn(() => projectRootRef.current) };
});

import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import {
  closeBrainDb,
  getBrainDb,
  getBrainNativeDb,
} from '../../../../../core/src/store/memory-sqlite.js';
import { getNexusDb } from '../../../../../core/src/store/nexus-sqlite.js';
import { FocusHandler } from '../focus.js';

describe('focus leaves knowledge unchanged (T15660)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    projectRootRef.current = env.tempDir;
    closeBrainDb();
    await seedTasks(env.accessor, [{ id: 'T001', title: 'Work', type: 'task' }]);
    await getBrainDb(env.tempDir);
    await getNexusDb(env.tempDir);
  });

  afterEach(async () => {
    closeBrainDb();
    await env.cleanup();
  });

  it('changes no row and names the command that applies the pending repairs', async () => {
    const db = getBrainNativeDb(env.tempDir)!;
    db.exec(`INSERT INTO main.brain_decisions
        (id, type, decision, rationale, confidence, superseded_by, invalid_at, outcome)
      VALUES
        ('D1', 'architecture', 'Probe the commit.', 'Self-linked.', 'high', 'D1', '2026-10-28', 'superseded'),
        ('D2', 'architecture', 'Cut weekly.', 'Self-linked too.', 'high', 'D2', '2026-10-28', 'superseded');
      INSERT INTO main.brain_observations (id, type, title, narrative)
      VALUES ('O-stub', 'discovery', 'Task complete: T100', 'Task T100 completed with status: undefined')`);
    const rows = () =>
      [
        'SELECT * FROM main.brain_decisions ORDER BY id',
        'SELECT * FROM main.brain_observations ORDER BY id',
        "SELECT * FROM main._nexus_meta WHERE key LIKE 'knowledge%'",
      ].map((sql) => db.prepare(sql).all());
    const before = rows();

    const result = await new FocusHandler().query('show', { id: 'T001' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      knowledgeHealth: {
        pendingRepairs: { count: 2, command: 'cleo doctor knowledge --fix --actor <agent>' },
      },
    });
    expect(rows()).toEqual(before);
  });
});
