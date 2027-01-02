/**
 * A session that knows nothing finds plan, goal and next step (T16683).
 *
 * @task T16683
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectsWithGoalFor } from '../../plan/context.js';
import { runWithAnswerScope } from '../../sessions/connection-session-handle.js';
import { saveState } from '../../sessions/save-state.js';
import {
  createTestDb,
  seedLegacyTextAcceptance,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { createSession, resolveBoundSession } from '../../store/session-store.js';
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
      goal: 'keep-going (running): cleo goal resume keep-going',
      next: 'It goes on. (C2, first open criterion of goal keep-going)',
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
    expect(next).toBe(
      `Compare both copies. (saved within the last hour: cleo save --show ${saved.id})`,
    );
    // A later save without a step hides none.
    await saveState({ project: root, agent: 'agent-two', task: 'T001', text: 'Still at it.' });
    expect((await readOpenPlans(root, 'T001'))?.current?.next).toBe(next);
    goal(root, 'keep-going', 'T001', { updatedAt: Date.now() + 60_000 });
    expect((await readOpenPlans(root, 'T001'))?.current?.next).toMatch(/^It goes on/);
  });

  it('says how old the save is, and to check a step first when that is over a day (T16858)', async () => {
    await plan('T001', '# Recovery\n', 'recovery');
    const saved = await saveState({
      project: root,
      agent: 'agent-one',
      task: 'T001',
      text: 'Next: Compare both copies.',
    });
    const { computeBriefing } = await import('../../sessions/briefing.js');
    const { readPlans } = await import('../../plan/view.js');
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const [hours, age] of [
        [1.5, 'saved 1 hour ago'],
        [23.5, 'saved 23 hours ago'],
        [25, 'saved 1 day ago, check first whether it is done'],
        [75, 'saved 3 days ago, check first whether it is done'],
      ] as const) {
        vi.setSystemTime(start + hours * 3_600_000);
        const next = `Compare both copies. (${age}: cleo save --show ${saved.id})`;
        expect((await readOpenPlans(root, 'T001'))?.current?.next).toBe(next);
        const briefing = await computeBriefing(root, { prs: false });
        expect(briefing.resume?.plans?.current?.next).toBe(next);
        expect(JSON.stringify(await readPlans(root))).toContain(`"age":"${age}"`);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the first open criterion of the task when no goal carries the plan', async () => {
    await plan('T001', '# Recovery\n', 'recovery');
    for (const text of ['Nothing is lost', 'It is quick'])
      await seedLegacyTextAcceptance(env.accessor, 'T001', text);
    goal(root, 'done-already', 'T001', { status: 'complete' });
    expect((await readOpenPlans(root, 'T001'))?.current).toEqual({
      next: 'Nothing is lost (AC1, first open criterion of T001)',
    });
  });

  it('moves only a plan forward whose goal can go on, and never offers to resume one that cannot', async () => {
    await plan('T001', '# Recovery\n', 'recovery');
    await plan('T002', '# Newer\n', 'newer');
    goal(root, 'given-up', 'T001', { status: 'aborted' });
    expect((await readOpenPlans(root))?.lines[0]).toContain('newer');
    expect((await readOpenPlans(root, 'T001'))?.current?.goal).toBe(
      'given-up (aborted): cleo goal start given-up; to end it: cleo goal end given-up',
    );
    // One that can go on is taken before it.
    goal(root, 'keep-going', 'T001', { runId: 'bbbbbbbbbbbb', createdAt: 1_600_000_000_000 });
    expect((await readOpenPlans(root))?.current?.goal).toMatch(/^keep-going /);
  });

  it('finds the goal a plan names in the commands CLEO prints', async () => {
    goal(root, 'keep-going', 'T002');
    for (const [i, text] of [
      'cleo goal resume keep-going',
      'cleo-goal resume keep-going.',
      'cleo goal status --task T002',
      'cleo goal resume t002',
      'cleo goal status --text keep-going',
      'cleo-goal import --finish keep-going',
    ].entries()) {
      await plan('T001', `# Recovery ${i}\n\nGo on with ${text}\n`, `recovery-${i}`);
      expect((await readOpenPlans(root, 'T001'))?.current?.goal, text).toBe(
        'keep-going (running): cleo goal resume keep-going',
      );
    }
    await plan('T001', '# Last\n\nRun cleo goal resume keep-going-not.\n', 'last');
    expect((await readOpenPlans(root, 'T001'))?.current?.goal).toBeUndefined();
  });

  describe('a goal of another project', () => {
    let other: string;
    /** Shown apart, with the project and nothing to run. */
    const apart = (slug: string, project = 'thatproject') =>
      `goal ${slug} in project ${project} (running, as its files say), not work of this project`;
    const noneIn = (project: string) => `a goal in project ${project} that is not open there`;
    const local = (task: string) =>
      runWithAnswerScope(true, () => readOpenPlans(root, task)).then((plans) => plans?.current);

    beforeEach(async () => {
      other = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-plan-other-')));
      extra.push(other);
      goal(other, 't15098', 'T15098');
      const registry = await import('../../nexus/registry.js');
      const project = { name: 'thatproject', path: other };
      vi.spyOn(registry, 'nexusList').mockImplementation(async () => [
        project as Awaited<ReturnType<typeof registry.nexusList>>[number],
      ]);
    });

    it('is named when the plan names both, and only in an answer that stays here', async () => {
      await plan('T001', '# Recovery\n\nThe goal `t15098` lives in That Project.\n', 'recovery');
      expect(await local('T001')).toEqual({
        elsewhere: apart('t15098'),
      });
      for (const plans of [
        await readOpenPlans(root, 'T001'),
        await runWithAnswerScope(false, () => readOpenPlans(root, 'T001')),
      ])
        expect(plans).not.toHaveProperty('current');
    });

    it('is never found by a number or a part of a word', async () => {
      const cases = [
        // The number is one of this project's, whatever else the text names.
        ['T001', 'In That Project the goal is quality. See T15098.'],
        // The name stands inside other words.
        ['T002', 'The goal `t15098` is in xthatprojects.'],
      ] as const;
      for (const [task, text] of cases) {
        await plan(task, `# Plan ${task}\n\n${text}\n`, `plan-${task.toLowerCase()}`);
        expect(await local(task), text).toBeUndefined();
      }
      await plan('T001', '# Other\n\nThe goal of thatproject:T15098 goes on.\n', 'written-out');
      expect(await local('T001')).toEqual({ elsewhere: apart('t15098') });
    });

    it('is found by a goal command in the plan, with its name or a task of that project', async () => {
      const found = async (text: string, slug: string) => {
        await plan('T001', `# Recovery\n\n${text}\n`, slug);
        return (await local('T001'))?.elsewhere;
      };
      for (const [i, text] of [
        'In That Project: cleo goal resume t15098',
        `cd ${other} && cleo goal resume t15098`,
      ].entries())
        expect(await found(text, `named-${i}`), text).toBe(apart('t15098'));
      goal(other, 'count-the-stock', 'T777');
      for (const [i, text] of [
        `cd ${other} && cleo goal status --task T777`,
        'The work is in That Project.\n\nRun cleo goal status --task T777 there.',
      ].entries())
        expect(await found(text, `task-${i}`), text).toBe(apart('count-the-stock'));

      // T2 is a task of this project too: only a line that names the other one means its T2.
      await seedTasks(env.accessor, [{ id: 'T2', title: 'Has no goal yet' }]);
      goal(other, 'move-the-shop', 'T2');
      expect(
        await found('Like That Project does.\n\nThen cleo goal start T2.', 'own-number'),
      ).toBeUndefined();
      expect(await found('That Project: cleo goal status --task T2', 'its-number')).toBe(
        apart('move-the-shop'),
      );
    });

    it('is meant by a line that names its project, also when this project has the same name or number', async () => {
      await seedTasks(env.accessor, [{ id: 'T2', title: 'Has a goal here too' }]);
      goal(root, 'local-goal', 'T2');
      goal(root, 't15098', 'T002');
      goal(other, 'move-the-shop', 'T2');
      const found = async (text: string, slug: string) => {
        await plan('T001', `# Recovery\n\n${text}\n`, slug);
        const current = await local('T001');
        return current?.goal ?? current?.elsewhere;
      };
      expect(await found(`cd ${other} && cleo goal status --task T2`, 'number')).toBe(
        apart('move-the-shop'),
      );
      expect(await found(`cd ${other} && cleo goal resume t15098`, 'name')).toBe(apart('t15098'));
      // Without the other project on the line it is the goal of this one.
      expect(await found('That Project did so.\n\nRun cleo goal status --task T2.', 'mine')).toBe(
        'local-goal (running): cleo goal resume local-goal',
      );
      // The project on the line has no such goal: no other one stands in for it.
      const none = noneIn('thatproject');
      expect(await found(`cd ${other} && cleo goal resume local-goal`, 'nowhere')).toBe(none);
      const registry = await import('../../nexus/registry.js');
      const third = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-plan-third-')));
      extra.push(third);
      goal(third, 'count-the-stock', 'T777');
      const rows = [
        { name: 'thatproject', path: other },
        { name: 'thirdproject', path: third },
      ];
      vi.mocked(registry.nexusList).mockImplementation(
        async () => rows as Awaited<ReturnType<typeof registry.nexusList>>,
      );
      expect(
        await found(`Like Third Project.\n\ncd ${other} && cleo goal status --task T777`, 'third'),
      ).toBe(none);
    });

    it('gives a line with the folder of a project inside this one to that project', async () => {
      const inner = join(root, 'packages', 'lafs');
      mkdirSync(inner, { recursive: true });
      await seedTasks(env.accessor, [{ id: 'T2', title: 'Has a goal here too' }]);
      goal(root, 'keep-going', 'T2');
      goal(inner, 'mend-the-envelope', 'T2');
      const registry = await import('../../nexus/registry.js');
      vi.mocked(registry.nexusList).mockImplementation(
        async () =>
          [{ name: 'lafs', path: inner }] as Awaited<ReturnType<typeof registry.nexusList>>,
      );
      await plan('T001', `# Recovery\n\ncd ${inner} && cleo goal status --task T2\n`, 'inner');
      expect(await local('T001')).toEqual({ elsewhere: apart('mend-the-envelope', 'lafs') });
      await plan('T001', `# Recovery\n\ncd ${root} && cleo goal status --task T2\n`, 'outer');
      expect((await local('T001'))?.goal).toMatch(/^keep-going \(running\)/);
    });

    it('leaves a command to this project when a project is called like a word of its line', async () => {
      goal(root, 'keep-going', 'T002');
      goal(root, 'mend-the-door', 'T002');
      const registry = await import('../../nexus/registry.js');
      const rows = ['cleo', 'cleo-goal', 'project', 'thatproject'].map((name) => {
        const path = realpathSync(mkdtempSync(join(tmpdir(), `cleo-plan-${name}-`)));
        extra.push(path);
        return { name, path };
      });
      vi.mocked(registry.nexusList).mockImplementation(
        async () => rows as Awaited<ReturnType<typeof registry.nexusList>>,
      );
      for (const [i, text] of [
        'Run cleo goal resume keep-going',
        'cleo-goal resume keep-going',
        'In this project: cleo goal resume keep-going',
        'Project: cleo goal resume keep-going',
        'That Project reported it, so run cleo goal resume keep-going',
        `cd ${root} && cleo goal resume keep-going # as in project thatproject`,
      ].entries()) {
        await plan('T001', `# Recovery\n\n${text}\n`, `word-${i}`);
        expect((await local('T001'))?.goal, text).toBe(
          'keep-going (running): cleo goal resume keep-going',
        );
      }
      // A command that names no goal misses none.
      const there = rows[3]?.path;
      await plan('T001', `# Recovery\n\ncd ${there} && cleo goal status --open\n`, 'list');
      expect((await local('T001'))?.goal).toBeUndefined();
      await plan(
        'T001',
        '# Recovery\n\nIn project thatproject: cleo goal resume keep-going\n',
        'form',
      );
      expect(await local('T001')).toEqual({ elsewhere: noneIn('thatproject') });
    });

    it('sends a save here whose next step is not one of this plan (T16858)', async () => {
      await seedLegacyTextAcceptance(env.accessor, 'T001', 'The bread is baked');
      await plan('T001', '# Bread\n\nThat Project: cleo goal resume t15098\n', 'bread');
      // As `cleo save` in the other project writes its part for this one.
      await saveState({
        project: root,
        agent: 'lead-there',
        source: 'from:that-project-id:save',
        task: 'T001',
        text: 'Next: release the claim of the list',
      });
      const expected = {
        elsewhere: apart('t15098'),
        next: 'The bread is baked (AC1, first open criterion of T001)',
      };
      expect(await local('T001')).toEqual(expected);
      // A session bound in this project changes nothing.
      const bound = {
        id: 'ses_20261230000000_baaaaa',
        name: 'baker',
        status: 'active' as const,
        scope: { type: 'global' as const },
        taskWork: { taskId: 'T001', setAt: new Date().toISOString() },
        startedAt: new Date().toISOString(),
      };
      await createSession(bound, root);
      vi.stubEnv('CLEO_SESSION_ID', bound.id);
      expect((await resolveBoundSession(root, undefined, { readOnly: true }))?.session.id).toBe(
        bound.id,
      );
      expect(await local('T001')).toEqual(expected);
      // A save of this project counts as before.
      const own = await saveState({
        project: root,
        agent: 'baker',
        task: 'T001',
        text: 'Next: Knead',
      });
      expect((await local('T001'))?.next).toBe(
        `Knead (saved within the last hour: cleo save --show ${own.id})`,
      );
    });

    it('never becomes the goal or the next step here: briefing, focus and cleo plan say the same (T16858)', async () => {
      await seedLegacyTextAcceptance(env.accessor, 'T001', 'The bread is baked');
      await plan('T001', '# Bread\n\nThat Project: cleo goal resume t15098\n', 'bread');
      const expected = {
        elsewhere: apart('t15098'),
        next: 'The bread is baked (AC1, first open criterion of T001)',
      };
      expect(await local('T001')).toEqual(expected);
      const { computeBriefing } = await import('../../sessions/briefing.js');
      const { readPlans } = await import('../../plan/view.js');
      await runWithAnswerScope(true, async () => {
        const plans = (await computeBriefing(root, { prs: false })).resume?.plans;
        expect(plans?.current).toEqual(expected);
        const shown = JSON.stringify(await readPlans(root));
        expect(shown).toContain(apart('t15098'));
        expect(shown).toContain('The bread is baked');
        for (const text of [shown, JSON.stringify(plans)]) {
          expect(text).not.toContain(other);
          expect(text).not.toContain('cleo goal resume');
          expect(text).not.toContain('It goes on.');
        }
      });
    });

    it('is told to somebody who asks for a task number that is not one of this project', async () => {
      expect(await projectsWithGoalFor(root, 't15098')).toEqual([
        {
          project: 'thatproject',
          goals: ['t15098'],
          read: `cd ${other} && cleo goal status --task T15098`,
        },
      ]);
      expect(await projectsWithGoalFor(root, 'T7')).toEqual([]);
    });
  });
});
