/**
 * The claims on the tasks of a goal that another session took over (T16655).
 *
 * @task T16655
 */

import type { Session, SessionStatus } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { moveGoalClaims } from '../task-claims.js';

const OLD = 'ses_20260929000001_aaaaaa';
const NEW = 'ses_20260929000002_bbbbbb';

let env: TestDbEnv;

const session = async (id: string, status: SessionStatus = 'active'): Promise<void> => {
  const now = new Date().toISOString();
  const row: Session = {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: now,
    lastActivity: now,
  };
  await env.accessor.upsertSingleSession(row);
};
const claimBy = (taskId: string, sessionId: string) =>
  env.accessor.claimTask(taskId, { sessionId, agentId: 'agent-old', mode: 'acquire' });
const holderOf = async (taskId: string) =>
  (await env.accessor.loadSingleTask(taskId))?.claim?.sessionId;
const takeOvers = () =>
  env.accessor.queryAuditLog({ taskIds: ['T001', 'T002'], actions: ['task_claim_takeover'] });

beforeEach(async () => {
  for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
  for (const name of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR', 'CLEO_AGENT_ID'])
    vi.stubEnv(name, undefined);
  env = await createTestDb();
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'One', status: 'pending' },
    { id: 'T002', title: 'Two', status: 'pending' },
    { id: 'T003', title: 'Of no goal', status: 'pending' },
  ]);
  await session(OLD);
  await session(NEW);
  vi.stubEnv('CLEO_SESSION_ID', NEW);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('moveGoalClaims (T16655)', () => {
  it('moves the claims of an ended session with the audit of a take-over, and no other task', async () => {
    for (const id of ['T001', 'T003']) await claimBy(id, OLD);
    await session(OLD, 'ended');
    expect(await moveGoalClaims(env.tempDir, ['T001', 'T002'])).toEqual({
      moved: [{ taskId: 'T001', from: OLD }],
      kept: [],
    });
    expect([await holderOf('T001'), await holderOf('T003')]).toEqual([NEW, OLD]);
    const audit = await takeOvers();
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({
      proof: { state: 'gone', reason: 'session-ended' },
    });
    // The second run finds nothing left to do.
    expect(await moveGoalClaims(env.tempDir, ['T001', 'T002'])).toBeUndefined();
  });

  it('leaves the claim with a holder that works, and names it', async () => {
    await bindTerminalToSession(OLD, env.tempDir, [
      { key: 'env:CODEX_THREAD_ID=native-1', source: 'CODEX_THREAD_ID', kind: 'provider' },
    ]);
    await claimBy('T001', OLD);
    const claims = await moveGoalClaims(env.tempDir, ['T001']);
    expect(claims).toMatchObject({
      moved: [],
      kept: [{ taskId: 'T001', holder: { sessionId: OLD, agentId: 'agent-old' } }],
    });
    // A live lease is taken only by the owner's decision, so that way is never proposed.
    expect(JSON.stringify(claims)).not.toContain('force-claim');
    expect(await holderOf('T001')).toBe(OLD);
    expect(await takeOvers()).toEqual([]);
  });

  it('says what a caller without a session has to do', async () => {
    await claimBy('T001', OLD);
    await session(OLD, 'ended');
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    expect(await moveGoalClaims(env.tempDir, ['T001'])).toMatchObject({
      moved: [],
      kept: [{ taskId: 'T001', fix: expect.stringContaining('cleo session start') }],
    });
    expect(await holderOf('T001')).toBe(OLD);
  });
});
