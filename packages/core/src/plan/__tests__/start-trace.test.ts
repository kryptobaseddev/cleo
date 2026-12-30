/**
 * A plan becomes a goal and one call shows what belongs together (T16618).
 *
 * @task T16618
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalContract, GoalPlanLink } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { recordNewDocIdentity, updateDocBySlug } from '../../docs/docs-update.js';
import { buildGoalDraft, draftGoal, renderGoalYaml } from '../../goal/draft.js';
import { goalStatus } from '../../goal/status.js';
import { trace } from '../../goal/trace.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { addTask } from '../../tasks/add.js';
import { startPlan } from '../start.js';

let env: TestDbEnv;
let root: string;
/** No goal runtime: the report still names goals and plans. */
const NO_RUNTIME = { PATH: '/nonexistent' };

async function task(title: string, acceptance: string[]): Promise<string> {
  const input = {
    title,
    description: `${title} fixture`,
    acceptance,
    skipContainmentInvariant: true,
  };
  return (await addTask(input, root, env.accessor)).task.id;
}

async function plan(owner: string, body: string, slug?: string): Promise<string> {
  const bytes = Buffer.from(body, 'utf-8');
  const blob = { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length } as const;
  const extras = { ...(slug && { slug }), type: 'plan' };
  const { id } = await createAttachmentStore().put(
    bytes,
    blob,
    'task',
    owner,
    'test',
    root,
    extras,
  );
  // The first version, as cleo docs add records it.
  if (slug) await recordNewDocIdentity(root, { slug, authorAgentId: 'test', bytes });
  return id;
}

const update = async (slug: string, change: { content?: string; status?: string }) => {
  const done = await updateDocBySlug(root, { slug, ...change });
  expect(done.ok, JSON.stringify(done)).toBe(true);
};

const goalFile = (slug: string, name: string): string =>
  join(root, '.opencode', 'goals', slug, name);

/** A goal on disk with its run, as CLEO Goal writes one. */
function putGoal(contract: GoalContract, run: object): void {
  mkdirSync(join(root, '.opencode', 'goals', contract.id), { recursive: true });
  writeFileSync(goalFile(contract.id, 'goal.yaml'), renderGoalYaml(contract));
  const facts = { status: 'running', updatedAt: 1, turn: 1, criteria: {}, ...run };
  writeFileSync(goalFile(contract.id, 'run.json'), JSON.stringify(facts));
}

const ok = <T>(result: { success: true; data: T } | { success: false; error: object }): T => {
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data;
};

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  vi.stubEnv('CLEO_DIR', env.cleoDir);
});

afterEach(async () => {
  closeBrainDb();
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('cleo plan start (T16618)', () => {
  it('drafts the goal from the criteria of the owner task and links both ways', async () => {
    const id = await task('Reader', ['It reads', 'It is fast']);
    await plan(id, '# The reader plan\n', 'reader-plan');

    const made = ok(await startPlan(root, id.toLowerCase()));
    const goal = id.toLowerCase();
    expect(made).toMatchObject({
      ...{ goal, created: true, status: 'draft', task: id, criteria: 2 },
      next: `cleo goal start ${goal}`,
      plan: { ref: 'reader-plan', title: 'The reader plan', tasks: [id], state: 'draft' },
    });
    const contract: GoalContract = parse(readFileSync(goalFile(goal, 'goal.yaml'), 'utf8'));
    expect(contract.meta.plan).toMatchObject({ ref: 'reader-plan', task: id });

    // Again, by the plan's own name: the same goal, and not one byte written.
    const before = readFileSync(goalFile(goal, 'goal.yaml'), 'utf8');
    expect(ok(await startPlan(root, 'reader-plan'))).toMatchObject({ goal, created: false });
    expect(readFileSync(goalFile(goal, 'goal.yaml'), 'utf8')).toBe(before);

    // From the goal, the task, the plan and a criterion the same links are seen.
    const row = { goal, status: 'draft', tasks: [id], plans: ['reader-plan'] };
    for (const what of [goal, id, 'reader-plan', `${id}#AC2`]) {
      const seen = ok(await trace(root, what));
      expect(seen.goals, what).toMatchObject([row]);
      expect(seen.plans, what).toMatchObject([{ ref: 'reader-plan', goals: [goal] }]);
      expect(
        seen.tasks.map((one) => one.id),
        what,
      ).toEqual([id]);
    }
    const one = ok(await trace(root, `${id}#AC2`));
    expect(one.asked).toEqual({ kind: 'criterion', id: `${id}#AC2` });
    expect(one.goals[0]?.criteria).toEqual([
      { id: 'C2', status: 'unknown', proves: [`${id}#AC2`] },
    ]);
    expect(one.tasks[0]?.criteria).toEqual([
      { id: 'AC2', text: 'It is fast', provedBy: [{ at: `${goal}#C2`, status: 'unknown' }] },
    ]);
  });

  it('makes one goal when two sessions start the plan at once', async () => {
    const id = await task('Reader', ['It reads']);
    await plan(id, '# Plan\n', 'reader-plan');
    const both = (await Promise.all([startPlan(root, id), startPlan(root, id)])).map(ok);
    expect(both.map(({ created }) => created).sort()).toEqual([false, true]);
    expect(new Set(both.map(({ goal }) => goal)).size).toBe(1);
  });

  it('writes nothing for a plan that is missing, ambiguous, proposed or without criteria', async () => {
    const id = await task('Reader', ['It reads']);
    const code = async (what: string) => {
      const result = await startPlan(root, what);
      return result.success ? 'made' : result.error.code;
    };
    expect(await code(id)).toBe('E_NOT_FOUND');
    expect(await code('no-such-plan')).toBe('E_NOT_FOUND');
    await plan(id, '# One\n', 'plan-one');
    await update('plan-one', { status: 'proposed' });
    expect(await code(id)).toBe('E_PLAN_NOT_STARTABLE');
    await plan(id, '# Two\n', 'plan-two');
    expect(await code(id)).toBe('E_VALIDATION');
    expect((await trace(root, id)).success).toBe(true);
    expect(ok(await trace(root, id)).goals).toEqual([]);
    expect(await code('plan-two')).toBe('made');
  });
});

it('links the text the plan has after an edit was taken back, and names a goal in the way (T16618)', async () => {
  const id = await task('Reader', ['It reads']);
  const first = '# Plan\n\nThe first text.\n';
  await plan(id, first, 'plan-one');
  await update('plan-one', { content: '# Plan\n\nAn edit.\n' });
  await update('plan-one', { content: first });
  ok(await startPlan(root, 'plan-one'));
  const file = goalFile(id.toLowerCase(), 'goal.yaml');
  const before = readFileSync(file, 'utf8');
  const contract: GoalContract = parse(before);
  const version = createHash('sha256').update(first).digest('hex');
  expect(contract.meta.plan).toMatchObject({ ref: 'plan-one', version });
  const status = await goalStatus({ projectRoot: root, taskId: id, env: NO_RUNTIME });
  expect(ok(status)).not.toHaveProperty('planChange');

  // The task has one goal folder, so a second plan of it gets none.
  await plan(id, '# Two\n', 'plan-two');
  expect(await startPlan(root, 'plan-two')).toMatchObject({
    error: {
      code: 'E_PLAN_GOAL_TAKEN',
      message: expect.stringContaining('made from plan plan-one'),
      fix: `cleo goal status --task ${id}`,
    },
  });
  expect(readFileSync(file, 'utf8')).toBe(before);
});

describe('cleo goal status --task (T16618)', () => {
  it('names the plan of a task without a goal and how to start it, then the goal and a change', async () => {
    const id = await task('Reader', ['It reads']);
    await plan(id, '# Plan\n', 'reader-plan');
    const read = async () =>
      ok(await goalStatus({ projectRoot: root, taskId: id, env: NO_RUNTIME }));
    const view = { ref: 'reader-plan', title: 'Plan', read: 'cleo plan reader-plan' };
    expect(await read()).toMatchObject({
      goals: [],
      plans: [{ ...view, start: 'cleo plan start reader-plan' }],
    });

    ok(await startPlan(root, id));
    const started = await read();
    expect(started.goals).toMatchObject([{ plans: [{ ref: 'reader-plan' }] }]);
    expect(started).not.toHaveProperty('planChange');
    expect(started.plans?.[0]).not.toHaveProperty('start');

    // A draft has no run, so only the version in its link can show the edit.
    await update('reader-plan', { content: '# Plan\n\nAnother step.\n' });
    const planChange = { plan: 'reader-plan', read: 'cleo plan reader-plan' };
    expect(await read()).toMatchObject({ planChange });
    expect(ok(await startPlan(root, id))).toMatchObject({ created: false, planChange });
    // Put back to the text the goal was made from, the plan has not changed.
    await update('reader-plan', { content: '# Plan\n' });
    expect(await read()).not.toHaveProperty('planChange');
  });

  it('offers no second goal for a task whose goal names no plan', async () => {
    const id = await task('Reader', ['It reads']);
    await plan(id, '# Plan\n', 'reader-plan');
    ok(await draftGoal([id], { projectRoot: root }));
    const status = ok(await goalStatus({ projectRoot: root, taskId: id, env: NO_RUNTIME }));
    expect(status.plans).toHaveLength(1);
    expect(status.plans?.[0]).not.toHaveProperty('start');
    expect(ok(await startPlan(root, id))).toMatchObject({ created: false });
  });
});

describe('cleo trace (T16618)', () => {
  it('never links a task number that a plan only mentions (T16629)', async () => {
    const id = await task('Reader', ['It reads']);
    const other = await task('Unrelated', ['Something else']);
    const body = `# Plan\n\nWaits for ${other} of open-goal and for T9999 of axiom-app.\n`;
    await plan(id, body, 'reader-plan');
    ok(await startPlan(root, id));
    const seen = ok(await trace(root, 'reader-plan'));
    expect(seen.tasks.map((one) => one.id)).toEqual([id]);
    expect(ok(await trace(root, other))).toMatchObject({ goals: [], plans: [] });
    expect(await trace(root, 'T9999')).toMatchObject({ error: { code: 'E_NOT_FOUND' } });
    expect(seen.project).not.toBe('');
  });

  it('follows a criterion through a split, from the old goal and from the new one', async () => {
    const id = await task('Reader', ['It reads', 'It is fast']);
    const rows = await env.accessor.getAcRows(id);
    const loaded = await env.accessor.loadSingleTask(id);
    if (!loaded) throw new Error('no task');
    const link: GoalPlanLink = { ref: 'gone-plan', version: 'x', task: id, title: 'Gone plan' };
    const old = buildGoalDraft([{ task: loaded, rows }], [], { root, id: 'old', plan: link });
    const [first, second] = old.criteria;
    if (!first || !second) throw new Error('two criteria');
    const moved = { ...old, id: 'new', criteria: [{ ...second, id: 'C1' }] };
    const origin = [{ goal: 'old', run: 'r1', lock: 'l', criterion: 'C2', as: 'C1' }];
    putGoal(old, {
      runId: 'r1',
      criteria: { C1: { status: 'pass' } },
      became: [{ move: 'm1', goal: 'new', run: 'r2', criteria: { C2: 'C1' } }],
    });
    putGoal(
      { ...moved, meta: { ...old.meta, origin } },
      { runId: 'r2', criteria: { C1: { status: 'fail' } } },
    );

    for (const what of ['old', 'new', id]) {
      const { goals } = ok(await trace(root, what));
      const by = new Map(goals.map((goal) => [goal.goal, goal]));
      expect([...by.keys()].sort(), what).toEqual(['new', 'old']);
      expect(by.get('old')).toMatchObject({ became: ['new'], from: [], criteria: [{ id: 'C1' }] });
      expect(by.get('new')).toMatchObject({
        from: ['old'],
        criteria: [{ id: 'C1', status: 'fail', cameFrom: ['old#C2'] }],
      });
    }
    // Asked by its old place, the criterion is shown where it stands now, once.
    const { goals, tasks, plans } = ok(await trace(root, 'old#C2'));
    expect(goals.flatMap((goal) => goal.criteria.map((c) => `${goal.goal}#${c.id}`))).toEqual([
      'new#C1',
    ]);
    expect(tasks[0]?.criteria).toMatchObject([{ id: 'AC2', provedBy: [{ at: 'new#C1' }] }]);
    // The document is gone; the goal still says which plan it was.
    expect(plans).toMatchObject([{ ref: 'gone-plan', title: 'Gone plan', state: null }]);
  });

  it('shows a goal in the archive, names one it cannot read, and refuses an unknown name', async () => {
    const id = await task('Reader', ['It reads']);
    ok(await draftGoal([id], { projectRoot: root }));
    const slug = id.toLowerCase();
    mkdirSync(join(root, '.opencode', 'goals-archive'), { recursive: true });
    renameSync(
      join(root, '.opencode', 'goals', slug),
      join(root, '.opencode', 'goals-archive', slug),
    );
    mkdirSync(join(root, '.opencode', 'goals', 'broken'), { recursive: true });
    writeFileSync(goalFile('broken', 'goal.yaml'), 'criteria: [');
    expect(ok(await trace(root, id))).toMatchObject({
      goals: [{ goal: slug }],
      unread: ['broken'],
    });
    for (const what of ['nothing-here', `${id}#AC9`, `${slug}#C9`])
      expect(await trace(root, what), what).toMatchObject({ error: { code: 'E_NOT_FOUND' } });
    rmSync(join(root, '.opencode'), { recursive: true });
    // An id in lower case is the task when no goal has that name.
    expect(ok(await trace(root, slug)).asked).toEqual({ kind: 'task', id });
  });
});
