/**
 * A session that knows nothing finds plan, goal and next step (T16683).
 *
 * @task T16683
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveState } from '../../sessions/save-state.js';
import {
  createTestDb,
  seedLegacyTextAcceptance,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { readOpenPlans } from '../open-plans.js';

let env: TestDbEnv;
let root: string;
const extra: string[] = [];

async function plan(owner: string, body: string, slug: string): Promise<void> {
  const bytes = Buffer.from(body, 'utf-8');
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
    'task',
    owner,
    'test',
    root,
    { slug, type: 'plan' },
  );
}

/** A goal with one proven and one open criterion, as the runtime leaves its files. */
function goal(project: string, slug: string, task: string, over: object = {}): void {
  const dir = join(project, '.cleo', 'goals', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'goal.yaml'),
    [
      'schema: goal/v1',
      `id: ${slug}`,
      'title: Recover the work',
      'intent: {verbatim: Recover it}',
      'outcome: It is recovered.',
      'non_goals: [none]',
      `cleo: {tasks: [${task}]}`,
      'criteria:',
      '  - {id: C1, statement: It is found., check: {kind: verifier, ask: q}}',
      '  - {id: C2, statement: It goes on., check: {kind: verifier, ask: q}}',
      '',
    ].join('\n'),
  );
  const run = {
    version: 1,
    slug,
    title: 'Recover the work',
    runId: 'aaaaaaaaaaaa',
    revision: 1,
    status: 'running',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    turn: 1,
    bound: { harness: 'codex', sessionID: 'native-1', at: 1 },
    criteria: { C1: { status: 'pass' }, C2: { status: 'unknown' } },
    ...over,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run));
}

beforeEach(async () => {
  env = await createTestDb();
  root = realpathSync(env.tempDir);
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('HOME', join(root, 'home'));
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Recovery' },
    { id: 'T002', title: 'Other work' },
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeBrainDb();
  vi.unstubAllEnvs();
  for (const dir of extra.splice(0)) rmSync(dir, { recursive: true, force: true });
  await env.cleanup();
});

describe('the work of the current plan (T16683)', () => {
  it('brings a session that knows nothing to plan, goal and next step with one briefing', async () => {
    await plan('T001', '# Recovery after a crash\n', 'recovery');
    // Newer, but nothing carries it.
    await plan('T002', '# Something else\n', 'other');
    goal(root, 'keep-going', 'T001');
    const { computeBriefing } = await import('../../sessions/briefing.js');
    const plans = (await computeBriefing(root, { prs: false })).resume?.plans;
    expect(plans?.lines[0]).toBe('Recovery after a crash (T001, draft): cleo docs fetch recovery');
    expect(plans?.current).toEqual({
      goal: 'keep-going (running, 1/2, codex): cleo goal resume keep-going',
      next: 'C2 It goes on. (first open criterion of goal keep-going)',
    });
    // cleo focus and cleo plan read the same.
    expect((await readOpenPlans(root, 'T001'))?.current).toEqual(plans?.current);
    const { taskPlan } = await import('../../tasks/plan.js');
    expect(await taskPlan(root)).toMatchObject({ data: { plans: { current: plans?.current } } });
  });

  it('takes the step of the last save about the plan until the goal has moved on', async () => {
    await plan('T001', '# Recovery\n', 'recovery');
    goal(root, 'keep-going', 'T001');
    const saved = await saveState({
      project: root,
      agent: 'agent-one',
      task: 'T001',
      text: 'The copy works.\n**Next step:** Compare both copies.\nMore text.',
    });
    const next = (await readOpenPlans(root, 'T001'))?.current?.next;
    expect(next).toMatch(/^Compare both copies\. \(saved by agent-one at .*cleo save --show /);
    expect(next).toContain(saved.id);
    goal(root, 'keep-going', 'T001', { updatedAt: Date.now() + 60_000 });
    expect((await readOpenPlans(root, 'T001'))?.current?.next).toMatch(/^C2 /);
  });

  it('names the first open criterion of the task when no goal carries the plan', async () => {
    await plan('T001', '# Recovery\n', 'recovery');
    for (const text of ['Nothing is lost', 'It is quick'])
      await seedLegacyTextAcceptance(env.accessor, 'T001', text);
    goal(root, 'done-already', 'T001', { status: 'complete' });
    expect((await readOpenPlans(root, 'T001'))?.current).toEqual({
      next: 'AC1 Nothing is lost (first open criterion of T001)',
    });
  });

  it('finds the goal of another project the plan names, and none it does not', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-plan-other-')));
    extra.push(other);
    goal(other, 't15098', 'T15098');
    const registry = await import('../../nexus/registry.js');
    const project = { name: 'thatproject', path: other };
    vi.spyOn(registry, 'nexusList').mockImplementation(async () => [
      project as Awaited<ReturnType<typeof registry.nexusList>>[number],
    ]);
    await plan('T001', '# Recovery\n\nThe goal `t15098` lives in That Project.\n', 'recovery');
    await plan('T002', '# Release\n\nThe goal is a faster release.\n', 'release');
    expect((await readOpenPlans(root, 'T001'))?.current).toMatchObject({
      goal: `t15098 (running, 1/2, codex, project thatproject): cd ${other} && cleo goal resume t15098`,
      next: 'C2 It goes on. (first open criterion of goal t15098)',
    });
    expect((await readOpenPlans(root, 'T002'))?.current).not.toHaveProperty('goal');
  });
});
