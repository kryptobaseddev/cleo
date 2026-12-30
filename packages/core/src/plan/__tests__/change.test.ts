/**
 * A plan edited while its goal runs is said wherever the goal or the task is read (T16617, row R4).
 *
 * @task T16617
 */

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordNewDocIdentity, updateDocBySlug } from '../../docs/docs-update.js';
import { currentGoal } from '../../goal/current.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { taskShowOperation } from '../../tasks/show.js';
import { taskPlanChange } from '../change.js';
import { nextStepAfterEdit, planSteps } from '../steps.js';

const BEFORE = '# Recover the marker\n\n## Steps\n1. Write marker one\n2. Write marker two\n';
const AFTER = '# Recover the marker\n\n## Steps\n1. Write marker one\n2. Write marker three\n';

let env: TestDbEnv;
let goal: string;

/** Save the plan of T001 the way `cleo docs add` does. */
async function addPlan(body: string): Promise<void> {
  const bytes = Buffer.from(body);
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
    'task',
    'T001',
    'test',
    env.tempDir,
    { slug: 'marker-plan', type: 'plan' },
  );
  await recordNewDocIdentity(env.tempDir, { slug: 'marker-plan', authorAgentId: 'test', bytes });
}

/** A run of goal t001 with C1 proven and C2 open. */
function startRun(createdAt: number): void {
  mkdirSync(goal, { recursive: true });
  writeFileSync(
    join(goal, 'goal.yaml'),
    'schema: goal/v1\nid: t001\ntitle: Markers\ncleo: {tasks: [{id: T001}]}\ncriteria: []\n',
  );
  writeFileSync(
    join(goal, 'run.json'),
    JSON.stringify({
      runId: 'r1',
      title: 'Markers',
      status: 'running',
      revision: 3,
      turn: 2,
      createdAt,
      updatedAt: createdAt,
      harness: { name: 'claude' },
      sessionID: 'claude-1',
      criteria: { C1: { status: 'pass' }, C2: { status: 'fail' } },
      progress: { next: 'Write marker two' },
    }),
  );
}

const editPlan = (content: string) =>
  updateDocBySlug(env.tempDir, { slug: 'marker-plan', content });

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  await seedTasks(env.accessor, [{ id: 'T001', title: 'Markers', status: 'pending' }]);
  goal = join(env.tempDir, '.cleo', 'goals', 't001');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('the plan of a running goal (T16617)', () => {
  it('says nothing while the plan is the one the goal started with', async () => {
    await addPlan(BEFORE);
    startRun(Date.now() + 5);
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
    const shown = await currentGoal(realpathSync(env.tempDir), {});
    expect(shown).toMatchObject({ goal: 't001', step: 'Write marker two' });
    expect(shown).not.toHaveProperty('planChange');
  });

  it('names the new version and the new next step in briefing and show, and touches no proof', async () => {
    await addPlan(BEFORE);
    await new Promise((done) => setTimeout(done, 5));
    startRun(Date.now());
    await new Promise((done) => setTimeout(done, 5));
    const run = readFileSync(join(goal, 'run.json'), 'utf8');
    const saved = await editPlan(AFTER);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    const version = saved.ok ? saved.result.headVersionUid : undefined;
    const change = { plan: 'marker-plan', to: version, next: 'Write marker three' };

    expect(await taskPlanChange(env.tempDir, 'T001')).toMatchObject(change);
    const shown = await currentGoal(realpathSync(env.tempDir), {});
    expect(shown).toMatchObject({
      planChange: change,
      proven: 1,
      line: expect.stringContaining('PLAN CHANGED: cleo plan marker-plan'),
    });
    // The step the holder recorded before the edit is no longer the next one.
    expect(shown).not.toHaveProperty('step');
    expect(await taskShowOperation(env.tempDir, { taskId: 'T001' })).toMatchObject({
      success: true,
      data: { planChange: change },
    });
    expect(readFileSync(join(goal, 'run.json'), 'utf8')).toBe(run);
  });

  it('is silent again when the edit is taken back, and for a plan written after the start', async () => {
    startRun(Date.now() - 60_000);
    await addPlan(BEFORE);
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
    startRun(Date.now() + 5);
    await new Promise((done) => setTimeout(done, 10));
    await editPlan(AFTER);
    expect(await taskPlanChange(env.tempDir, 'T001')).not.toBeNull();
    await editPlan(BEFORE);
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
  });
});

describe('steps of a plan', () => {
  it('reads the list under a steps heading, else check boxes, else numbers, never code', () => {
    const texts = (markdown: string) => planSteps(markdown).map((step) => step.text);
    expect(texts('1. Risk\n\n## Next steps\n- Read\n- Build\n\n## Notes\n- No\n')).toEqual([
      'Read',
      'Build',
    ]);
    expect(planSteps('- [x] Read\n- [ ] Build\n')).toEqual([
      { text: 'Read', ticked: true },
      { text: 'Build', ticked: false },
    ]);
    expect(texts('```\n1. Code\n```\n1. Read\n2) Build\n')).toEqual(['Read', 'Build']);
    expect(texts('Only prose.\n')).toEqual([]);
  });

  it('goes on where the goal is, not at the first difference', () => {
    const steps = (...all: string[]) => all.map((text) => ({ text, ticked: false }));
    const at = (...proven: boolean[]) => proven.map((each) => ({ proven: each }));
    const old = steps('a', 'b', 'c');
    expect(nextStepAfterEdit(old, steps('a', 'b', 'x'), at(true, false, false))).toBe('b');
    expect(nextStepAfterEdit(old, steps('a', 'x', 'c'), at(true, false, false))).toBe('x');
    expect(nextStepAfterEdit(old, steps('a', 'b', 'c', 'd'), at(true))).toBe('d');
    expect(nextStepAfterEdit(old, old, at(true, false, false))).toBeNull();
  });
});
