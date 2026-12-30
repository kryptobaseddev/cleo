/**
 * The claims on the tasks of a goal that another session took over (T16660).
 *
 * @task T16660
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import type { Session, SessionStatus } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readHeldWork } from '../../sessions/orphan-recovery.js';
import { readProcessEntry, TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { formerGoalHolder, goalHolderSeenAt } from '../start-authority.js';
import { moveGoalClaims } from '../task-claims.js';

const OLD = 'ses_20260929000001_aaaaaa';
const NEW = 'ses_20260929000002_bbbbbb';

let env: TestDbEnv;
const children: ChildProcess[] = [];

const session = async (
  id: string,
  status: SessionStatus = 'active',
  now = new Date().toISOString(),
): Promise<void> => {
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
async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

/** The old session holds the tasks from a real process, last seen 10 minutes ago. */
async function holder(...taskIds: string[]): Promise<ChildProcess> {
  const child = spawn('sleep', ['120'], { stdio: 'ignore' });
  children.push(child);
  await once(child, 'spawn');
  const now = new Date(Date.now() - 10 * 60_000).toISOString();
  await session(OLD, 'active', now);
  const entry = readProcessEntry(child.pid as number);
  await bindTerminalToSession(OLD, env.tempDir, [
    {
      key: `harness:claude:${entry?.pid}@${entry?.startedAt}`,
      source: 'process',
      kind: 'harness',
    },
  ]);
  for (const id of taskIds)
    await env.accessor.claimTask(id, {
      sessionId: OLD,
      agentId: 'agent-old',
      mode: 'acquire',
      now,
    });
  return child;
}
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
  vi.stubEnv('HOME', env.tempDir);
  vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
  await session(OLD);
  await session(NEW);
  vi.stubEnv('CLEO_SESSION_ID', NEW);
});

afterEach(async () => {
  await Promise.all(children.splice(0).map(kill));
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('moveGoalClaims (T16660)', () => {
  it('moves the claims of a killed session with the audit of a take-over, and no other task', async () => {
    await kill(await holder('T001', 'T003'));
    expect(await moveGoalClaims(env.tempDir, ['T001', 'T002'], OLD)).toEqual({
      moved: [{ taskId: 'T001', from: OLD }],
      kept: [],
    });
    expect([await holderOf('T001'), await holderOf('T003')]).toEqual([NEW, OLD]);
    const audit = await takeOvers();
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({
      proof: { state: 'gone', reason: 'process-gone' },
    });
    // The second run finds nothing left to do.
    expect(await moveGoalClaims(env.tempDir, ['T001', 'T002'], OLD)).toBeUndefined();
  });

  it('leaves the claim with a holder that works, and names it', async () => {
    await holder('T001');
    const claims = await moveGoalClaims(env.tempDir, ['T001'], OLD);
    expect(claims).toMatchObject({
      moved: [],
      kept: [
        {
          taskId: 'T001',
          holder: { sessionId: OLD, agentId: 'agent-old' },
          why: 'its holder still works',
          fix: 'Ask agent-old to release it: cleo unclaim T001',
        },
      ],
    });
    // A live lease is taken only by the owner's decision, so that way is never proposed.
    expect(JSON.stringify(claims)).not.toContain('force-claim');
    expect(await holderOf('T001')).toBe(OLD);
    expect(await takeOvers()).toEqual([]);
  });

  it.each([
    [NEW, 'its holder is gone, but did not hold the goal'],
    [null, 'its holder is gone, but CLEO cannot tell whether it held the goal'],
  ])('leaves the claim of a killed worker, and names the command (old goal holder %s)', async (former, why) => {
    await kill(await holder('T001'));
    expect(await moveGoalClaims(env.tempDir, ['T001'], former)).toEqual({
      moved: [],
      kept: [
        {
          taskId: 'T001',
          holder: { sessionId: OLD, agentId: 'agent-old' },
          why,
          fix: 'Whoever goes on with the task runs: cleo claim T001 --take-over',
        },
      ],
    });
    expect(await holderOf('T001')).toBe(OLD);
    // It stays visible on resume, with the command that adopts all its work.
    expect(JSON.stringify(await readHeldWork(env.tempDir))).toContain(`cleo claim adopt ${OLD}`);
    expect(await takeOvers()).toEqual([]);
  });

  it('knows the old goal holder by its harness session, not an agent that shared it', async () => {
    const key = 'env:CODEX_THREAD_ID=native-1';
    const source = 'CODEX_THREAD_ID';
    await bindTerminalToSession(NEW, env.tempDir, [
      { key: `${key}|agent:worker`, source, kind: 'agent' },
    ]);
    expect(await formerGoalHolder(env.tempDir, 'codex', 'native-1')).toBeNull();
    await bindTerminalToSession(OLD, env.tempDir, [{ key, source, kind: 'provider' }]);
    expect(await formerGoalHolder(env.tempDir, 'codex', 'native-1')).toBe(OLD);
    expect(await formerGoalHolder(env.tempDir, 'claude', 'native-1')).toBeNull();
    // When that session last worked, while it is open (T16686).
    const seen = await goalHolderSeenAt(env.tempDir, 'codex', 'native-1');
    expect(Date.now() - (seen ?? 0)).toBeLessThan(60_000);
    expect(await goalHolderSeenAt(env.tempDir, 'codex', 'native-2')).toBeNull();
    await session(OLD, 'ended');
    expect(await goalHolderSeenAt(env.tempDir, 'codex', 'native-1')).toBeNull();
    expect(await formerGoalHolder(env.tempDir, 'codex', 'native-2')).toBeNull();
  });

  it('says what a caller without a session has to do', async () => {
    await kill(await holder('T001'));
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    expect(await moveGoalClaims(env.tempDir, ['T001'], OLD)).toMatchObject({
      moved: [],
      kept: [
        {
          taskId: 'T001',
          fix: expect.stringMatching(/cleo session start.*Then run: cleo claim T001 --take-over$/),
        },
      ],
    });
    expect(await holderOf('T001')).toBe(OLD);
  });
});
