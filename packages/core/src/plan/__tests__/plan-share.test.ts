/**
 * `cleo plan`: save, find, and work on one plan with two agents of two harnesses (T16617).
 *
 * @task T16617
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PlanView } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordNewDocIdentity, updateDocBySlug } from '../../docs/docs-update.js';
import type { AgentMbxClient } from '../../orchestrate/agentmbx.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { closeBrainDb } from '../../store/memory-sqlite.js';
import { bindTerminalToSession, getSession } from '../../store/session-store.js';
import { addTask } from '../../tasks/add.js';
import { answerOwner, askOwner } from '../../tasks/owner-ask.js';
import { actOnPlan, takeCriterion } from '../act.js';
import { planLogNote } from '../log.js';
import { type AddDoc, type SavePlanInput, savePlan } from '../save.js';
import { readPlans } from '../view.js';

const ANNA = 'ses_20261230000000_aaaaaa';
const BERT = 'ses_20261230000000_bbbbbb';
const TEXT = '# Read lab reports\n\n## Steps\n1. Read the PDF\n2. Name the values\n3. Show them\n';

const MORE = `${TEXT}4. Print them\n`;

let env: TestDbEnv;

const addDoc: AddDoc = async ({ ownerId, slug, content }) => {
  const bytes = Buffer.from(content);
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
    'task',
    ownerId,
    'test',
    env.tempDir,
    { slug, type: 'plan' },
  );
  const { headVersionUid } = await recordNewDocIdentity(env.tempDir, {
    slug,
    authorAgentId: 'test',
    bytes,
  });
  return { success: true, data: { headVersionUid } };
};

async function save(input: Partial<SavePlanInput> = {}) {
  const saved = await savePlan(env.tempDir, { text: TEXT, ...input }, addDoc);
  if (!saved.success) throw new Error(JSON.stringify(saved.error));
  return saved.data;
}

async function show(query: string): Promise<PlanView> {
  const found = await readPlans(env.tempDir, { query });
  if (!found.success || !found.data.plan) throw new Error(JSON.stringify(found));
  return found.data.plan;
}

/** Act as the agent of a session from here on. */
const as = (session: string) => vi.stubEnv('CLEO_SESSION_ID', session);

/** The message each send carried. */
function mailbox() {
  const sent: { as: string; to: string; subject: string; body: string }[] = [];
  const client: Partial<AgentMbxClient> = {
    available: async () => true,
    send: async (input) => {
      sent.push({ as: input.as, to: input.to, subject: input.subject, body: input.body });
      return { ok: true, value: { id: 'm1' } };
    },
  };
  return { sent, client: client as AgentMbxClient };
}

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  // What a real project has: a task without enough criteria is refused.
  writeFileSync(
    join(env.cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { acceptance: { mode: 'block' } },
      lifecycle: { mode: 'strict' },
    }),
  );
  const now = new Date().toISOString();
  for (const [id, agent, source] of [
    [ANNA, 'anna', 'CLAUDE_CODE_SESSION_ID'],
    [BERT, 'bert', 'CODEX_THREAD_ID'],
  ] as const) {
    await env.accessor.upsertSingleSession({
      id,
      name: agent,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: now,
      lastActivity: now,
      agentHandle: agent,
      agentIdentifier: agent,
    });
    await bindTerminalToSession(id, env.tempDir, [
      { key: `env:${source}=${agent}-1`, source, kind: 'provider' },
    ]);
  }
  as(ANNA);
});

afterEach(async () => {
  closeBrainDb();
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('cleo plan save (T16617 AC1)', () => {
  it('makes task, document and links in one step, and the reopen line finds it', async () => {
    const saved = await save();
    expect(saved).toMatchObject({
      plan: 'read-lab-reports',
      created: true,
      reopen: 'cleo plan read-lab-reports',
    });
    const plan = await show('read-lab-reports');
    expect(plan).toMatchObject({
      title: 'Read lab reports',
      taskId: saved.taskId,
      state: 'draft',
      progress: { proven: 0, total: 3 },
      next: { text: 'Read the PDF', source: 'criterion', ref: 'AC1' },
      version: saved.version,
    });
    expect((await show(saved.taskId.toLowerCase())).ref).toBe('read-lab-reports');
    expect((await show('lab reports')).ref).toBe('read-lab-reports');
  });

  it('changes the same plan, adds new steps and keeps every criterion that was there', async () => {
    const first = await save();
    const again = await save();
    expect(again).toMatchObject({ created: false, changed: false, taskId: first.taskId });
    const other = TEXT.replace('Show them', 'Print them');
    for (const base of [undefined, 'old-version'])
      expect(
        await savePlan(env.tempDir, { text: other, plan: first.plan, base }, addDoc),
      ).toMatchObject({ success: false, error: { code: 'E_CONFLICT', exitCode: 23 } });
    const changed = await save({
      plan: first.plan,
      base: first.version ?? undefined,
      text: TEXT.replace('Show them', 'Print them'),
    });
    expect(changed).toMatchObject({
      taskId: first.taskId,
      changed: true,
      addedSteps: ['Print them'],
      leftSteps: ['Show them'],
    });
    expect(changed.version).not.toBe(first.version);
    expect((await show(first.plan)).steps.map((step) => step.text)).toEqual([
      'Read the PDF',
      'Name the values',
      'Show them',
      'Print them',
    ]);
  });

  it('goes on after a save that was cut off between task and document', async () => {
    const broken: AddDoc = async () => ({
      success: false,
      error: { code: 'E_CUT', message: 'cut off' },
    });
    expect(await savePlan(env.tempDir, { text: TEXT }, broken)).toMatchObject({ success: false });
    const tasks = async () => (await env.accessor.queryTasks({ search: 'Read lab reports' })).total;
    const before = await tasks();
    await save();
    expect(await tasks()).toBe(before);
  });

  it('catches up on steps when a save was cut off after the document', async () => {
    const { plan, taskId } = await save();
    const updated = await updateDocBySlug(env.tempDir, { slug: plan, content: MORE });
    expect(updated.ok, JSON.stringify(updated)).toBe(true);
    expect(await save({ text: MORE })).toMatchObject({
      changed: false,
      addedSteps: ['Print them'],
    });
    expect((await env.accessor.loadSingleTask(taskId))?.acceptance).toContain('Print them');
  });

  it('writes no other text over a plan without a version history', async () => {
    const { taskId } = await save({ text: '# Other work\n\n1. Do\n' });
    const bytes = Buffer.from(TEXT);
    await createAttachmentStore().put(
      bytes,
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.byteLength },
      'task',
      taskId,
      'test',
      env.tempDir,
      { slug: 'read-lab-reports', type: 'plan' },
    );
    expect(await savePlan(env.tempDir, { text: MORE }, addDoc)).toMatchObject({
      success: false,
      error: { code: 'E_CONFLICT', fix: expect.stringContaining('cleo docs migrate') },
    });
  });

  it('keeps a plan that waits for the owner waiting', async () => {
    const { plan, version } = await save();
    const set = await updateDocBySlug(env.tempDir, { slug: plan, status: 'proposed' });
    expect(set.ok, JSON.stringify(set)).toBe(true);
    await save({ text: MORE, plan, base: (await show(plan)).version ?? version ?? undefined });
    expect((await show(plan)).state).toBe('waiting-for-owner');
  });

  it('refuses an empty text, an unknown plan and a task that is not there', async () => {
    const code = async (input: SavePlanInput) => {
      const result = await savePlan(env.tempDir, input, addDoc);
      return result.success ? null : result.error.code;
    };
    expect(await code({ text: ' \n' })).toBe('E_VALIDATION');
    expect(await code({ text: TEXT, plan: 'no-such-plan' })).toBe('E_NOT_FOUND');
    expect(await code({ text: TEXT, taskId: 'T999' })).toBe('E_NOT_FOUND');
  });
});

describe('cleo plan <words>', () => {
  it('lists every open plan, names several matches, and fails when there is none', async () => {
    await save();
    await save({ text: '# Print lab reports\n\n1. Print\n' });
    const all = await readPlans(env.tempDir);
    expect(all).toMatchObject({ success: true, data: { total: 2 } });
    const several = await readPlans(env.tempDir, { query: 'lab reports' });
    expect(several.success && several.data.plan).toBeUndefined();
    expect(several.success && several.data.plans.map((plan) => plan.ref).sort()).toEqual([
      'print-lab-reports',
      'read-lab-reports',
    ]);
    for (const query of ['T999', 'no-such-plan', 'zebra quarry'])
      expect(await readPlans(env.tempDir, { query })).toEqual({
        success: false,
        error: {
          code: 'E_NOT_FOUND',
          exitCode: 4,
          message: `No plan matches "${query}"`,
          fix: 'cleo plan',
        },
      });
  });
});

describe('two agents of two harnesses on one plan (T16617 AC2, AC4, row R6)', () => {
  it('shows who does which step, refuses a second taker by name and gives the next free step', async () => {
    const { plan, taskId } = await save();
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({
      success: true,
      data: { steps: ['AC1'], mail: 'nobody else holds a step' },
    });
    as(BERT);
    const refused = await actOnPlan(env.tempDir, 'joined', { plan, step: 'ac1' });
    expect(refused).toMatchObject({
      success: false,
      error: { code: 'E_TASK_CLAIMED', message: expect.stringContaining('held by anna until') },
    });
    const { sent, client } = mailbox();
    const joined = await actOnPlan(env.tempDir, 'joined', { plan }, client);
    expect(joined).toMatchObject({ success: true, data: { steps: ['AC2'], mail: 'told anna' } });
    expect(sent).toEqual([
      {
        as: 'bert',
        to: 'anna',
        subject: `plan read-lab-reports (${taskId})`,
        body: 'bert (codex) joined AC2. See cleo plan read-lab-reports',
      },
    ]);
    const seen = await show(plan);
    expect(seen).toMatchObject({
      state: 'active',
      people: ['anna (claude-code)', 'bert (codex)'],
      next: { ref: 'AC3' },
    });
    expect(seen.steps.map((step) => step.holder?.agent)).toEqual(['anna', 'bert', undefined]);
    // Every session sees the log on the task itself.
    const notes = (await env.accessor.loadSingleTask(seen.taskId ?? ''))?.notes ?? [];
    expect(notes.at(-1)).toContain('[plan read-lab-reports] bert (codex,');
  });

  it('frees the step of an agent that is gone, and hands over with what is open', async () => {
    const { plan } = await save();
    await actOnPlan(env.tempDir, 'joined', { plan });
    const anna = await getSession(ANNA, env.tempDir);
    if (!anna) throw new Error('no session');
    await env.accessor.upsertSingleSession({
      ...anna,
      status: 'ended',
      endedAt: new Date().toISOString(),
    });
    as(BERT);
    expect((await show(plan)).steps[0]?.holder).toMatchObject({ agent: 'anna', live: false });
    expect(await actOnPlan(env.tempDir, 'joined', { plan, step: 'AC1' })).toMatchObject({
      success: true,
    });
    const handed = await actOnPlan(env.tempDir, 'handed over', { plan, text: 'page 3 is open' });
    expect(handed).toMatchObject({ success: true, data: { steps: ['AC1'] } });
    const after = await show(plan);
    expect(after.steps[0]?.holder).toBeNull();
    expect(after.log.at(-1)).toMatchObject({
      agent: 'bert',
      harness: 'codex',
      event: 'handed over',
      step: 'AC1',
      text: 'page 3 is open',
    });
  });

  it('gives a step reported done to nobody by itself (review of #4077)', async () => {
    const { plan } = await save();
    await actOnPlan(env.tempDir, 'joined', { plan });
    await actOnPlan(env.tempDir, 'done', { plan });
    const seen = await show(plan);
    expect(seen.steps[0]).toMatchObject({ done: false, reported: { agent: 'anna' } });
    expect(seen.next?.ref).toBe('AC2');
    as(BERT);
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({
      success: true,
      data: { steps: ['AC2'] },
    });
    expect(await actOnPlan(env.tempDir, 'joined', { plan, step: 'AC1' })).toMatchObject({
      success: true,
    });
    for (const step of ['AC1', 'AC2']) await actOnPlan(env.tempDir, 'done', { plan, step });
    await actOnPlan(env.tempDir, 'joined', { plan, step: 'AC3' });
    await actOnPlan(env.tempDir, 'done', { plan, step: 'AC3' });
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('waiting for proof: AC1 (bert), AC2 (bert)') },
    });
  });

  it('lets exactly one of two agents take a step they want at the same moment', async () => {
    const { plan, taskId } = await save();
    const take = (sessionId: string, agent: string) => {
      const by = { sessionId, agent, harness: null };
      const note = planLogNote(plan, by, 'joined', { step: 'AC1' });
      return takeCriterion(env.tempDir, { ref: plan, taskId }, 'AC1', by, note);
    };
    const taken = await Promise.all([take(ANNA, 'anna'), take(BERT, 'bert')]);
    expect(taken.filter((holder) => holder === null)).toHaveLength(1);
    const lost = taken.find((holder) => holder !== null);
    expect((await show(plan)).steps[0]?.holder?.agent).toBe(lost?.agent);
  });

  it('names no session to a reader', async () => {
    const { plan } = await save();
    await actOnPlan(env.tempDir, 'joined', { plan });
    expect(JSON.stringify(await readPlans(env.tempDir, { query: plan }))).not.toContain(ANNA);
  });

  it('reports a step done without calling it proven', async () => {
    const { plan, taskId } = await save();
    await actOnPlan(env.tempDir, 'joined', { plan });
    expect(await actOnPlan(env.tempDir, 'done', { plan, text: 'all pages' })).toMatchObject({
      success: true,
      data: { next: `cleo done ${taskId} --plan`, plan: { progress: { proven: 0 } } },
    });
    expect(await actOnPlan(env.tempDir, 'left', { plan })).toMatchObject({
      success: false,
      error: { message: 'You hold no step of plan read-lab-reports' },
    });
  });

  it('takes a child task through its claim lease', async () => {
    const { plan, taskId } = await save();
    const child = await addTask(
      {
        title: 'Scan the page',
        type: 'task',
        parentId: (await env.accessor.loadSingleTask(taskId))?.parentId ?? null,
        description: 'A step with a task of its own',
        acceptance: ['a', 'b', 'c'],
        forceDuplicate: true,
      },
      env.tempDir,
    );
    // A plan on the epic has the tasks under it as its steps.
    const epic = child.task.parentId ?? '';
    await save({ text: '# Whole project\n\nProse only.\n', taskId: epic });
    const whole = await show('whole-project');
    expect(whole.steps.map((step) => step.ref)).toContain(child.task.id);
    const joined = await actOnPlan(env.tempDir, 'joined', {
      plan: 'whole-project',
      step: child.task.id,
    });
    expect(joined, JSON.stringify(joined)).toMatchObject({ success: true });
    expect((await env.accessor.loadSingleTask(child.task.id))?.claim?.sessionId).toBe(ANNA);
    as(BERT);
    expect(
      await actOnPlan(env.tempDir, 'joined', { plan: 'whole-project', step: child.task.id }),
    ).toMatchObject({ success: false, error: { code: 'E_TASK_CLAIMED' } });
    expect(plan).toBe('read-lab-reports');
  });
});

describe('a plan for the owner (T16617 AC3)', () => {
  it('is started by nobody before the answer, and by any agent after it', async () => {
    const { plan, question = '' } = await save({ owner: true });
    expect(await show(plan)).toMatchObject({
      state: 'waiting-for-owner',
      waitsFor: { read: `cleo ask show ${question}` },
    });
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('waits') },
    });
    as(BERT);
    await answerOwner(env.tempDir, { decisionId: question, option: 'Start', via: 'ask-tool' });
    expect((await show(plan)).state).toBe('approved');
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({ success: true });
  });

  it('waits for a later question about an approved plan, and goes on after its answer', async () => {
    const { plan, taskId, question = '' } = await save({ owner: true });
    as(BERT);
    const answer = (decisionId: string, option: string) =>
      answerOwner(env.tempDir, { decisionId, option, via: 'ask-tool' });
    await answer(question, 'Start');
    expect((await show(plan)).state).toBe('approved');
    as(ANNA);
    const later = await askOwner(env.tempDir, taskId, {
      question: `Which lab goes first in ${plan}?`,
      options: [
        { label: 'North', description: 'North first.' },
        { label: 'South', description: 'South first.' },
      ],
      recommended: 'North',
    });
    expect(await show(plan)).toMatchObject({
      state: 'waiting-for-owner',
      waitsFor: { read: `cleo ask show ${later.decisionId}` },
    });
    as(BERT);
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({
      success: false,
      error: { fix: `cleo ask show ${later.decisionId}` },
    });
    await answer(later.decisionId, 'North');
    expect(await actOnPlan(env.tempDir, 'joined', { plan })).toMatchObject({ success: true });
  });

  it('waits again when the text changes after the approval, and asks once per text', async () => {
    const first = await save({ owner: true });
    expect((await save({ owner: true })).question).toBe(first.question);
    as(BERT);
    await answerOwner(env.tempDir, {
      decisionId: first.question ?? '',
      option: 'Start',
      via: 'ask-tool',
    });
    await save({ text: MORE, plan: first.plan, base: first.version ?? undefined });
    expect(await show(first.plan)).toMatchObject({
      state: 'waiting-for-owner',
      waitsFor: { what: 'the owner: the plan was changed since they approved it' },
    });
    const again = await save({ text: MORE, owner: true });
    expect(again.question).not.toBe(first.question);
  });

  it('asks about an edited plan while the first question is still open', async () => {
    const first = await save({ owner: true });
    const second = await save({
      text: MORE,
      plan: first.plan,
      base: first.version ?? undefined,
      owner: true,
    });
    expect(second).toMatchObject({ changed: true, addedSteps: ['Print them'] });
    expect(second.question).not.toBe(first.question);
    as(BERT);
    const start = (decisionId = '') =>
      answerOwner(env.tempDir, { decisionId, option: 'Start', via: 'ask-tool' });
    await start(second.question);
    // The first question names the plan too, so it holds until it has an answer.
    expect((await show(first.plan)).waitsFor?.read).toBe(`cleo ask show ${first.question}`);
    await start(first.question);
    expect((await show(first.plan)).state).toBe('approved');
  });

  it('stays shut when the owner wants a change', async () => {
    const { plan, question = '' } = await save({ owner: true });
    as(BERT);
    await answerOwner(env.tempDir, { decisionId: question, option: 'Change', via: 'ask-tool' });
    expect(await show(plan)).toMatchObject({
      state: 'waiting-for-owner',
      waitsFor: { what: 'the owner asked for a change of the plan' },
    });
  });
});
