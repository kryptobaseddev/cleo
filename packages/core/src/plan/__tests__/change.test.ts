/**
 * A plan edited while its goal runs is said wherever the goal or the task is read (T16617, row R4).
 *
 * @task T16617
 */

import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESUME_GOAL_BYTES, RESUME_GOAL_LINE_BYTES } from '@cleocode/contracts/goal-runtime.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordNewDocIdentity, updateDocBySlug } from '../../docs/docs-update.js';
import { currentGoal } from '../../goal/current.js';
import { goalStatus } from '../../goal/status.js';
import { drainWarnings } from '../../output.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { taskShowOperation } from '../../tasks/show.js';
import { checkedPlanChange, taskPlanChange } from '../change.js';
import { nextStepAfterEdit, planSteps } from '../steps.js';

const BEFORE = '# Recover the marker\n\n## Steps\n1. Write marker one\n2. Write marker two\n';
const AFTER = '# Recover the marker\n\n## Steps\n1. Write marker one\n2. Write marker three\n';

let env: TestDbEnv;
let goal: string;

/** Save the plan of T001 the way `cleo docs add` does. */
async function addPlan(body: string, slug = 'marker-plan'): Promise<void> {
  const bytes = Buffer.from(body);
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
    'task',
    'T001',
    'test',
    env.tempDir,
    { slug, type: 'plan' },
  );
  await recordNewDocIdentity(env.tempDir, { slug, authorAgentId: 'test', bytes });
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

  it('names version, next step and origin with texts of real length, within both limits (T16617, T16685)', async () => {
    /** A sentence of exactly `length` characters. */
    const long = (start: string, length = 200): string =>
      start
        .padEnd(length, ' and keep every reader informed')
        .slice(0, length - 1)
        .trimEnd()
        .padEnd(length, '.');
    const steps = (...all: string[]): string =>
      `# Recover the marker\n\n## Steps\n${all.map((text, i) => `${i + 1}. ${text}\n`).join('')}`;
    const added = long('Write marker three to the second shelf');
    await addPlan(steps(long('Write marker one'), long('Write marker two')));
    await new Promise((done) => setTimeout(done, 5));
    startRun(Date.now());
    const criterion = (id: string): string =>
      `  - {id: ${id}, statement: "${long(`${id} is proven`)}", check: {kind: verifier, ask: q}}\n`;
    writeFileSync(
      join(goal, 'goal.yaml'),
      `schema: goal/v1\nid: t001\ntitle: Markers\ncleo: {tasks: [{id: T001}]}\ncriteria:\n${criterion('C1')}${criterion('C2')}`,
    );
    const origins = ['recover-the-markers-of-the-shop', 'recover-the-markers-of-the-desk'];
    const run = JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8'));
    run.title = long('Recover every marker', 120);
    run.criteria = {
      C1: { status: 'pass', from: { goal: origins[0], run: 'r0', criterion: 'C1' } },
      C2: { status: 'fail', from: { goal: origins[1], run: 'r0', criterion: 'C1' } },
    };
    run.progress.next = long('Write marker two');
    writeFileSync(join(goal, 'run.json'), JSON.stringify(run));
    await new Promise((done) => setTimeout(done, 5));
    const saved = await editPlan(steps(long('Write marker one'), added));
    const version = saved.ok ? saved.result.headVersionUid : undefined;
    expect(version).toHaveLength(36);

    const shown = await currentGoal(realpathSync(env.tempDir), {});
    if (!shown || !('line' in shown) || !shown.line) throw new Error('no goal line');
    const { line, ...facts } = shown;
    const said = JSON.stringify(shown);
    for (const text of [version, added, ...origins, 'PLAN CHANGED: cleo plan marker-plan'])
      expect(said).toContain(text);
    expect(facts).toMatchObject({ next: { id: 'C2' }, proven: 1, total: 2 });
    expect(facts).not.toHaveProperty('step');
    expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(RESUME_GOAL_BYTES);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(RESUME_GOAL_LINE_BYTES);

    // More origins than the line can name: their number, and the command that lists them.
    run.criteria = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `C${i + 1}`,
        { status: 'fail', from: { goal: `${origins[0]}-${i}`, run: 'r0', criterion: 'C1' } },
      ]),
    );
    writeFileSync(join(goal, 'run.json'), JSON.stringify(run));
    const many = await currentGoal(realpathSync(env.tempDir), {});
    const all = many && 'line' in many ? (many.line ?? '') : '';
    expect(all).toContain('from 12 goals: cleo trace t001');
    expect(all).toContain(version);
    expect(Buffer.byteLength(all)).toBeLessThanOrEqual(RESUME_GOAL_LINE_BYTES);
  });

  it('still names version, step and origins in the fullest line, and says what it left out', async () => {
    const name = (word: string): string =>
      `${word}-the-markers-of-every-shelf-in-the-shop`.padEnd(60, 'x');
    const [slug, plan] = [name('recover'), name('plan')];
    await addPlan(BEFORE, plan);
    await new Promise((done) => setTimeout(done, 5));
    startRun(Date.now());
    const run = JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8'));
    const put = (id: string, over: object, proves = ''): void => {
      const dir = join(env.tempDir, '.cleo', 'goals', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'goal.yaml'),
        `schema: goal/v1\nid: ${id}\ntitle: Markers\nintent: {verbatim: Recover them}\noutcome: They are found.\nnon_goals: [none]\ncleo: {tasks: [{id: T001}]}\ncriteria:\n  - {id: C1, statement: It is found., check: {kind: verifier, ask: q}${proves}}\n  - {id: C2, statement: It stays found., check: {kind: verifier, ask: q}}\n`,
      );
      writeFileSync(
        join(dir, 'run.json'),
        JSON.stringify({ ...run, runId: id.slice(0, 12), ...over }),
      );
    };
    put('other-one', { updatedAt: 2 });
    put('other-two', { updatedAt: 1 });
    // The run proves a criterion the task no longer has, which takes the longest notice.
    const from = (from: string) => ({ goal: from, run: 'r0', criterion: 'C1' });
    put(
      slug,
      {
        title: 'Recover every marker '.repeat(8),
        status: 'paused',
        reason: 'waits for the key of the second shelf '.repeat(4),
        updatedAt: Date.now() + 1000,
        criteria: {
          C1: { status: 'pass', from: from(name('first')) },
          C2: { status: 'fail', from: from(name('second')) },
        },
      },
      ', proves: ["T001#AC9"]',
    );
    await new Promise((done) => setTimeout(done, 5));
    const step = 'Write marker three to the second shelf and keep every reader informed'.padEnd(
      200,
      '.',
    );
    const content = BEFORE.replace('Write marker two', step);
    const saved = await updateDocBySlug(env.tempDir, { slug: plan, content });
    const version = saved.ok ? saved.result.headVersionUid : undefined;
    const shown = await currentGoal(realpathSync(env.tempDir), {});
    if (!shown || !('line' in shown) || !shown.line) throw new Error('no goal line');
    expect(JSON.stringify(shown)).toContain(slug);
    for (const text of [
      version,
      `next step: ${step.slice(0, 100)}`,
      `from 2 goals: cleo trace ${slug}`,
      `PLAN CHANGED: cleo plan ${plan}`,
      'Check task criteria with cleo goal status --summary',
      'cut: reason, title: cleo goal status --open',
      'other open goals: cleo goal status --open',
    ])
      expect(shown.line).toContain(text);
    expect(Buffer.byteLength(shown.line)).toBeLessThanOrEqual(RESUME_GOAL_LINE_BYTES);
  });

  it('shows the edit of a second session to the session that runs the goal', async () => {
    const at = new Date().toISOString();
    for (const id of ['ses_20261230000000_aaaaaa', 'ses_20261230000000_bbbbbb'])
      await env.accessor.upsertSingleSession({
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: 'T001', setAt: at },
        startedAt: at,
        lastActivity: at,
      });
    const bin = join(env.tempDir, 'bin');
    mkdirSync(bin);
    const live = {
      schemaVersion: 1,
      goal: 't001',
      runId: 'r1',
      title: 'Markers',
      status: 'running',
      turn: 2,
      reason: null,
      criteria: [],
      proven: 1,
      total: 2,
      budget: { ratio: 0, parts: [] },
      verdict: null,
      blocker: null,
      updatedAt: Date.now(),
    };
    writeFileSync(join(bin, 'cleo-goal'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(live)}'\n`);
    chmodSync(join(bin, 'cleo-goal'), 0o755);
    const readInFirst = () => {
      vi.stubEnv('CLEO_SESSION_ID', 'ses_20261230000000_aaaaaa');
      return goalStatus({ projectRoot: env.tempDir, env: { PATH: bin } });
    };

    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261230000000_aaaaaa');
    await addPlan(BEFORE);
    startRun(Date.now() + 5);
    await new Promise((done) => setTimeout(done, 10));
    expect(await readInFirst()).not.toHaveProperty('data.planChange');

    vi.stubEnv('CLEO_SESSION_ID', 'ses_20261230000000_bbbbbb');
    const saved = await editPlan(AFTER);
    const version = saved.ok ? saved.result.headVersionUid : undefined;
    expect(await readInFirst()).toMatchObject({
      success: true,
      data: {
        live: { proven: 1, total: 2 },
        planChange: { plan: 'marker-plan', to: version, next: 'Write marker three' },
      },
    });
  });

  it('notices the plan of the epic above the task, and says when it cannot check', async () => {
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Epic', type: 'epic' },
      { id: 'T002', title: 'Markers', parentId: 'T001' },
    ]);
    await addPlan(BEFORE);
    startRun(Date.now() + 5);
    writeFileSync(
      join(goal, 'goal.yaml'),
      'schema: goal/v1\nid: t001\ntitle: Markers\ncleo: {tasks: [{id: T002}]}\ncriteria: []\n',
    );
    await new Promise((done) => setTimeout(done, 10));
    await editPlan(AFTER);
    expect(await taskPlanChange(env.tempDir, 'T002')).toMatchObject({ plan: 'marker-plan' });

    drainWarnings();
    const failed = await checkedPlanChange(() => Promise.reject(new Error('disk error')));
    expect(failed).toEqual({ change: null, unread: 'disk error' });
    expect(JSON.stringify(drainWarnings())).toContain('W_PLAN_NOT_CHECKED');
  });

  it('is silent again when the edit is taken back, and for a plan written after the start', async () => {
    startRun(Date.now() - 60_000);
    await addPlan(BEFORE);
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
    startRun(Date.now() + 5);
    await new Promise((done) => setTimeout(done, 10));
    await editPlan(AFTER);
    expect(await taskPlanChange(env.tempDir, 'T001')).not.toBeNull();
    const back = await editPlan(BEFORE);
    expect(back.ok, JSON.stringify(back)).toBe(true);
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
  });
});

describe('a plan put back to an earlier text before the start', () => {
  it('starts from the text that was current, not from the edit that was taken back', async () => {
    await addPlan(BEFORE);
    await editPlan(AFTER);
    await editPlan(BEFORE);
    startRun(Date.now() + 5);
    await new Promise((done) => setTimeout(done, 10));
    expect(await taskPlanChange(env.tempDir, 'T001')).toBeNull();
    await editPlan(AFTER.replace('marker one', 'marker zero'));
    expect(await taskPlanChange(env.tempDir, 'T001')).toMatchObject({ plan: 'marker-plan' });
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
