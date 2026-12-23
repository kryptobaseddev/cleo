/**
 * `cleo memory decision-get` and the recorder every new decision row carries (T15597).
 *
 * @task T15597
 */

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAgentExecution } from '../../agents/execution-learning.js';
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
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { storeDecision } from '../decisions.js';
import { memoryDecisionGet, memoryDecisionStore } from '../engine-compat.js';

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
  await seedTasks(env.accessor, [{ id: 'T001', title: 'Pick a store', status: 'pending' }]);
  for (const id of [SESSION, OTHER]) await bindTestSession(env, id);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('memory decision-get (T15597)', () => {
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

  it('a re-store that rewrites the rationale is credited to the call that rewrote it', async () => {
    callAs(SESSION, 'open-goal-decider');
    const id = await store();
    callAs(OTHER, 'worker');
    await storeDecision(env.tempDir, {
      type: 'technical',
      decision: 'Use SQLite',
      rationale: 'Rewritten by another agent',
      confidence: 'medium',
      _skipGate: true,
    });
    const got = await memoryDecisionGet({ id }, env.tempDir);
    expect(got.data).toMatchObject({
      rationale: 'Rewritten by another agent',
      recorder: { sessionId: OTHER, agentId: 'worker' },
    });
  });

  it('names the replacing decision', async () => {
    callAs(SESSION, 'a');
    const id = await store();
    const next = await store({ decision: 'Use Postgres instead', supersedes: id });
    expect((await memoryDecisionGet({ id }, env.tempDir)).data?.supersededBy).toBe(next);
  });

  it('a call served for a daemon connection never records the agent of the host', async () => {
    callAs('', 'host-daemon-agent');
    bindConnectionSession('conn-1', SESSION);
    const id = await runWithConnectionHandle('conn-1', () => store());
    const got = await memoryDecisionGet({ id }, env.tempDir);
    expect(got.data?.recorder).toEqual({ sessionId: SESSION, agentId: null });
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
