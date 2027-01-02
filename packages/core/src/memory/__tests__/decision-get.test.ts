/**
 * `cleo memory decision-get` and the recorder every new decision row carries (T15597).
 *
 * @task T15597
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAgentExecution } from '../../agents/execution-learning.js';
import { describeOperation } from '../../dispatch/describe-operation.js';
import { validateAgainstSchema } from '../../json-schema-validator.js';
import {
  bindConnectionSession,
  runWithConnectionHandle,
} from '../../sessions/connection-session-handle.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../../sessions/session-id.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { getDualScopeNativeDb, openDualScopeDb } from '../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { getBrainNativeDb } from '../../store/memory-sqlite.js';
import { getLinkedDecisions } from '../brain-links.js';
import { migrateClaudeMem } from '../claude-mem-migration.js';
import { storeDecision } from '../decisions.js';
import { memoryDecisionGet, memoryDecisionStore, memoryGraphNeighbors } from '../engine-compat.js';

const SESSION = 'ses_20261223000000_a1b2c3';
const OTHER = 'ses_20261223000000_d4e5f6';

let env: TestDbEnv;

/** Make this process the caller: its bound session and its agent id, or neither. */
function callAs(session: string, agent: string): void {
  for (const key of SESSION_ENV_KEY_PRECEDENCE) vi.stubEnv(key, '');
  vi.stubEnv('CLEO_SESSION_ID', session);
  vi.stubEnv('CLEO_AGENT_ID', agent);
}

/** Store a decision and return its id. */
async function store(params: Partial<Parameters<typeof memoryDecisionStore>[0]> = {}) {
  const result = await memoryDecisionStore(
    { decision: 'Use SQLite', rationale: 'One file', ...params },
    env.tempDir,
  );
  expect(result.success).toBe(true);
  return (result.data as { id: string }).id;
}

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_HOME', join(env.tempDir, 'home'));
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Pick a store', status: 'pending' },
    { id: 'T002', title: 'Ship the store', status: 'pending' },
  ]);
  for (const id of [SESSION, OTHER]) await bindTestSession(env, id);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('memory decision-get (T15597)', () => {
  it.each([
    'project',
    'global',
  ] as const)('describes the %s decision and its successor (T16154)', async (scope) => {
    const contract = describeOperation('memory.decision.get')?.outputContract;
    assert(contract);
    callAs('', '');
    const id = await store({ scope, confirmationState: 'accepted' });
    const next = await store({
      scope,
      decision: 'Move to Postgres',
      confirmationState: 'accepted',
      supersedes: id,
    });
    const previous = (await memoryDecisionGet({ id, scope }, env.tempDir)).data;
    const current = (await memoryDecisionGet({ id: next, scope }, env.tempDir)).data;
    expect(previous).toMatchObject({ scope, confirmationState: 'superseded', supersededBy: next });
    expect(current).toMatchObject({
      scope,
      supersededBy: null,
      recorder: { agentId: null, sessionId: null },
    });
    const { dataSchema, fieldPointers } = contract;
    validateAgainstSchema(previous, dataSchema);
    validateAgainstSchema(current, dataSchema);
    expect(() => validateAgainstSchema({ ...current, scope: 'merged' }, dataSchema)).toThrow();
    expect(() => validateAgainstSchema({ ...previous, recorder: {} }, dataSchema)).toThrow();
    expect(fieldPointers).toEqual(
      expect.arrayContaining([
        '/data/confirmationState',
        '/data/supersededBy',
        '/data/scope',
        '/data/recorder/sessionId',
        '/data/recorder/agentId',
      ]),
    );
  });

  it('returns the agreed shape with the bound session and CLEO_AGENT_ID', async () => {
    callAs(SESSION, 'open-goal-decider');
    const id = await store({ taskId: 'T001', confirmationState: 'accepted' });
    const got = await memoryDecisionGet({ id }, env.tempDir);
    expect(got.data).toEqual({
      id,
      decision: 'Use SQLite',
      rationale: 'One file',
      decidedBy: 'agent',
      confirmationState: 'accepted',
      linkedTask: 'T001',
      scope: 'project',
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      supersededBy: null,
      recorder: { sessionId: SESSION, agentId: 'open-goal-decider' },
    });
  });

  it('records null for an unbound call and an unset agent, though sessions are active', async () => {
    callAs('', '');
    const got = await memoryDecisionGet({ id: await store() }, env.tempDir);
    expect(got.data?.recorder).toEqual({ sessionId: null, agentId: null });
  });

  it('a legacy row returns null for both', async () => {
    callAs(SESSION, 'someone');
    const brain = await getBrainAccessor(env.tempDir);
    await brain.addDecision({
      id: 'D900',
      type: 'technical',
      decision: 'Written before T15597',
      rationale: 'Old row',
      confidence: 'medium',
    });
    const got = await memoryDecisionGet({ id: 'D900' }, env.tempDir);
    expect(got.data?.recorder).toEqual({ sessionId: null, agentId: null });
  });

  /** Store the same decision again, past the similarity gate, as the current caller. */
  const restore = (extra: Partial<Parameters<typeof storeDecision>[1]> = {}) =>
    storeDecision(env.tempDir, {
      type: 'technical',
      decision: 'Use SQLite',
      rationale: 'Rewritten',
      confidence: 'medium',
      _skipGate: true,
      ...extra,
    });

  it('a re-store as proposed by the decider never reads as its approval', async () => {
    callAs(OTHER, 'worker');
    const id = await store({ taskId: 'T001', confirmationState: 'accepted', decidedBy: 'council' });
    callAs(SESSION, 'open-goal-decider');
    await restore({ confirmationState: 'proposed' });
    expect((await memoryDecisionGet({ id }, env.tempDir)).data).toMatchObject({
      confirmationState: 'proposed',
      decidedBy: 'agent',
      linkedTask: null,
      recorder: { sessionId: SESSION, agentId: 'open-goal-decider' },
    });
  });

  it('a re-store that states no state keeps it and never gains the new recorder', async () => {
    callAs(OTHER, 'worker');
    const id = await store({ taskId: 'T001', confirmationState: 'accepted' });
    callAs(SESSION, 'open-goal-decider');
    await restore({ rationale: 'One file' });
    const kept = { confirmationState: 'accepted', linkedTask: 'T001' };
    expect((await memoryDecisionGet({ id }, env.tempDir)).data).toMatchObject({
      ...kept,
      recorder: { sessionId: OTHER, agentId: 'worker' },
    });
    await restore();
    expect((await memoryDecisionGet({ id }, env.tempDir)).data).toMatchObject({
      ...kept,
      rationale: 'Rewritten',
      recorder: { sessionId: null, agentId: null },
    });
  });

  it.each(['project', 'global'] as const)('a swept %s row reads as superseded', async (scope) => {
    callAs(SESSION, 'a');
    const id = await store({ confirmationState: 'accepted', scope });
    const db =
      scope === 'global'
        ? getDualScopeNativeDb(await openDualScopeDb('global'))
        : getBrainNativeDb(env.tempDir);
    db?.prepare('UPDATE main.brain_decisions SET invalid_at = ? WHERE id = ?').run(
      '2026-12-01 00:00:00',
      id,
    );
    expect((await memoryDecisionGet({ id, scope }, env.tempDir)).data).toMatchObject({
      confirmationState: 'superseded',
      supersededBy: null,
    });
  });

  it('names the replacing decision', async () => {
    callAs(SESSION, 'a');
    const id = await store({ confirmationState: 'accepted' });
    const next = await store({
      decision: 'Use Postgres instead',
      supersedes: id,
      confirmationState: 'accepted',
    });
    expect((await memoryDecisionGet({ id }, env.tempDir)).data).toMatchObject({
      confirmationState: 'superseded',
      supersededBy: next,
    });
  });

  it('a call served for a daemon connection never records the agent of the host', async () => {
    callAs('', 'host-daemon-agent');
    bindConnectionSession('conn-1', SESSION);
    const id = await runWithConnectionHandle('conn-1', () => store());
    const got = await memoryDecisionGet({ id }, env.tempDir);
    expect(got.data?.recorder).toEqual({ sessionId: SESSION, agentId: null });

    callAs(SESSION, 'host-daemon-agent');
    const unbound = await runWithConnectionHandle('conn-2', () => store({ decision: 'Use pnpm' }));
    expect((await memoryDecisionGet({ id: unbound }, env.tempDir)).data?.recorder).toEqual({
      sessionId: null,
      agentId: null,
    });
  });

  it('decisions imported from claude-mem carry the importing call', async () => {
    const sourcePath = join(env.tempDir, 'claude-mem.db');
    const source = new DatabaseSync(sourcePath);
    source.exec(
      `CREATE TABLE observations (id INTEGER PRIMARY KEY, type TEXT, title TEXT, subtitle TEXT,
         narrative TEXT, facts TEXT, concepts TEXT, project TEXT, files_read TEXT,
         files_modified TEXT, created_at TEXT, updated_at TEXT);
       INSERT INTO observations (id, type, title, created_at)
         VALUES (1, 'decision', 'Use ESM', '2026-01-10 09:00:00');`,
    );
    callAs(SESSION, 'importer');
    await migrateClaudeMem(env.tempDir, { sourcePath });
    source.exec(
      `INSERT INTO observations (id, type, title, created_at)
         VALUES (2, 'decision', 'Use pnpm', '2026-01-10 09:00:00');`,
    );
    source.close();
    callAs('', '');
    await migrateClaudeMem(env.tempDir, { sourcePath });
    const recorderOf = async (id: string) =>
      (await memoryDecisionGet({ id }, env.tempDir)).data?.recorder;
    expect(await recorderOf('CMD-1')).toEqual({ sessionId: SESSION, agentId: 'importer' });
    expect(await recorderOf('CMD-2')).toEqual({ sessionId: null, agentId: null });
  });

  it('agent execution rows carry the recorder too', async () => {
    callAs(SESSION, 'lead');
    const row = await recordAgentExecution(
      {
        agentId: 'agt_1',
        agentType: 'executor',
        taskId: 'T001',
        taskType: 'task',
        outcome: 'success',
      },
      env.tempDir,
    );
    expect(row).toMatchObject({ recorderSessionId: SESSION, recorderAgentId: 'lead' });
  });

  it('reads the global store only when asked, and never falls through to it', async () => {
    callAs(SESSION, 'open-goal-decider');
    const id = await store({ scope: 'global' });
    const global = await memoryDecisionGet({ id, scope: 'global' }, env.tempDir);
    expect(global.data).toMatchObject({
      id,
      scope: 'global',
      linkedTask: null,
      recorder: { sessionId: SESSION, agentId: 'open-goal-decider' },
    });
    const project = await memoryDecisionGet({ id }, env.tempDir);
    expect(project.error).toMatchObject({ code: 'E_NOT_FOUND', fix: expect.any(String) });
  });
});

describe('a repeated decision and the task it names (T16184)', () => {
  const repeat = (extra: Partial<Parameters<typeof storeDecision>[1]> = {}) =>
    storeDecision(env.tempDir, {
      type: 'technical',
      decision: 'Use SQLite',
      rationale: 'One file',
      confidence: 'medium',
      ...extra,
    });
  const read = async (id: string) => (await memoryDecisionGet({ id }, env.tempDir)).data;
  /** The task and epic edges of a decision, one entry for each edge. */
  const linkedTo = async (id: string) => {
    const result = await memoryGraphNeighbors({ nodeId: `decision:${id}` }, env.tempDir);
    const { neighbors } = result.data as { neighbors: Array<{ id: string }> };
    return neighbors
      .map((n) => n.id)
      .filter((n) => /^(task|epic):/.test(n))
      .sort();
  };

  it('fills an empty task and epic, and the first recorder does not vouch for them', async () => {
    callAs(OTHER, 'approver');
    const id = await store({ confirmationState: 'accepted' });
    callAs(SESSION, 'worker');
    const again = await repeat({ contextTaskId: 'T002', contextEpicId: 'T001' });
    expect(again).toMatchObject({
      id,
      contextTaskId: 'T002',
      contextEpicId: 'T001',
      originLinks: {
        linked: [
          { kind: 'task', id: 'T002' },
          { kind: 'epic', id: 'T001' },
        ],
        notLinked: [],
      },
    });
    expect(await linkedTo(id)).toEqual(['epic:T001', 'task:T002']);
    expect(await read(id)).toMatchObject({
      linkedTask: 'T002',
      recorder: { sessionId: null, agentId: null },
    });
  });

  it('keeps the first task, links the new one, and the new task finds the decision', async () => {
    callAs(SESSION, 'worker');
    const id = await store({ taskId: 'T001' });
    const again = await memoryDecisionStore(
      { decision: 'Use SQLite', rationale: 'One file', taskId: 'T002' },
      env.tempDir,
    );
    expect(again.data).toMatchObject({
      id,
      originLinks: { linked: [{ kind: 'task', id: 'T002' }], notLinked: [] },
    });
    expect(await read(id)).toMatchObject({
      linkedTask: 'T001',
      recorder: { sessionId: SESSION, agentId: 'worker' },
    });
    expect(await linkedTo(id)).toEqual(['task:T001', 'task:T002']);
    expect((await getLinkedDecisions(env.tempDir, 'T002')).map((d) => d.id)).toEqual([id]);
  });

  it('adds no second link for a task it already has', async () => {
    callAs(SESSION, 'worker');
    const id = await store({ taskId: 'T001' });
    for (const contextTaskId of ['T001', 'T002', 'T002']) await repeat({ contextTaskId });
    expect(await linkedTo(id)).toEqual(['task:T001', 'task:T002']);
    const links = await (await getBrainAccessor(env.tempDir)).getLinksForMemory('decision', id);
    expect(links.map((l) => l.taskId)).toEqual(['T002']);
  });

  it('links nothing to an unknown task and says so', async () => {
    callAs(SESSION, 'worker');
    const id = await store();
    const again = await repeat({ contextTaskId: 'T999' });
    expect(again.originLinks).toEqual({
      linked: [],
      notLinked: [{ kind: 'task', id: 'T999', reason: 'no such task' }],
    });
    expect(await linkedTo(id)).toEqual([]);
    expect(await read(id)).toMatchObject({ linkedTask: null });
  });

  it.each([
    ['T002', 'T002', { linked: [{ kind: 'task', id: 'T002' }], notLinked: [] }],
    [
      'T999',
      null,
      { linked: [], notLinked: [{ kind: 'task', id: 'T999', reason: 'no such task' }] },
    ],
  ])('accepting for %s records the approver and that task', async (contextTaskId, linkedTask, originLinks) => {
    callAs(OTHER, 'worker');
    const id = await store({ taskId: 'T001' });
    callAs(SESSION, 'open-goal-decider');
    const again = await repeat({ contextTaskId, confirmationState: 'accepted' });
    expect(again).toMatchObject({ id, originLinks });
    expect(await read(id)).toMatchObject({
      linkedTask,
      confirmationState: 'accepted',
      recorder: { sessionId: SESSION, agentId: 'open-goal-decider' },
    });
  });

  it('writes the links of a named task with autoCapture off, also on the first store', async () => {
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({ brain: { autoCapture: false } }),
    );
    callAs(SESSION, 'worker');
    const id = await store({ taskId: 'T001' });
    expect(await linkedTo(id)).toEqual(['task:T001']);
    await repeat({ contextTaskId: 'T002' });
    expect(await linkedTo(id)).toEqual(['task:T001', 'task:T002']);
  });
});
