/**
 * T15912: two agents that run the same printed `cleo claim adopt` command. Real
 * CLI processes on one real store: one adopts every task, the other nothing.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { closeOrphanedSessions } from '@cleocode/core/sessions/orphan-recovery';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const CLI = join(import.meta.dirname, '../../../dist/cli/index.js');
const PROJECT = 'claim-adopt-race';
const AGENTS = ['ses_20261226110001_agent1', 'ses_20261226110002_agent2'] as const;
const ROUNDS = 6;
let root: string;

async function addSession(id: string) {
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  await (await getTaskAccessor(root)).upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  } as Session);
}

/** A session whose recorded process is gone, holding six tasks. */
async function crash(round: number) {
  const id = `ses_2026122612000${round}_crash${round}`;
  const key = `env:CLAUDE_CODE_SESSION_ID=${id}`;
  await addSession(id);
  await bindTerminalToSession(id, root, [
    { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
    {
      key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${key}`,
      source: 'process',
      kind: 'harness',
    },
  ]);
  const accessor = await getTaskAccessor(root);
  const at = new Date().toISOString();
  const taskIds = Array.from({ length: 6 }, (_, i) => `T${6000 + round * 10 + i}`);
  for (const taskId of taskIds) {
    await accessor.upsertSingleTask({
      id: taskId,
      title: `Work ${taskId}`,
      description: 'Fixture',
      status: 'pending',
      type: 'task',
      priority: 'high',
      createdAt: at,
      updatedAt: at,
    } as Task);
    await accessor.claimTask(taskId, { sessionId: id, agentId: null, mode: 'acquire' });
  }
  return { id, taskIds };
}

/** `cleo claim adopt` in its own process, on throwaway homes only. */
async function adopt(orphan: string, agent: string, nodeArgs: string[] = []) {
  const home = join(root, 'home');
  const child = spawn(process.execPath, [...nodeArgs, CLI, 'claim', 'adopt', orphan], {
    cwd: root,
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      CLEO_HOME: home,
      CLEO_SESSION_ID: agent,
      CLEO_WARM: '0',
      CLEO_AGENTMBX_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  const [code, signal] = await once(child, 'close');
  return { agent, code, signal, stdout };
}

const holders = (taskIds: string[]) =>
  taskIds.map(
    (id) =>
      getNativeTasksDb(root)!
        .prepare('SELECT claimed_by_session AS holder FROM tasks_tasks WHERE id = ?')
        .get(id)?.['holder'],
  );

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-adopt-race-')));
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root }).status).toBe(0);
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, 'home'));
  for (const key of ['CLEO_SESSION_ID', 'CLEO_AGENT_ID', 'CLAUDE_CODE_SESSION_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Adopt race' }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  for (const agent of AGENTS) await addSession(agent);
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([
  'closed',
  'active',
] as const)('gives every task of a crashed session that is still %s to one of two racing agents', async (state) => {
  for (let round = 0; round < ROUNDS; round++) {
    const { id, taskIds } = await crash(round);
    if (state === 'closed') await closeOrphanedSessions(root);
    const runs = await Promise.all(AGENTS.map((agent) => adopt(id, agent)));
    const label = `round ${round}: ${runs.map((run) => run.stdout).join('')}`;
    expect(runs.map((run) => run.code).sort(), label).toEqual([0, 35]);
    const winner = runs.find((run) => run.code === 0)!;
    const loser = runs.find((run) => run.code === 35)!;
    expect(JSON.parse(winner.stdout).data, label).toEqual({
      sessionId: id,
      adopted: taskIds,
      skipped: [],
    });
    expect(JSON.parse(loser.stdout), label).toMatchObject({
      success: false,
      error: {
        codeName: 'E_TASK_CLAIMED',
        message: expect.stringContaining(`already adopted by ${winner.agent}`),
        fix: expect.stringContaining('cleo '),
      },
    });
    expect(holders(taskIds), label).toEqual(taskIds.map(() => winner.agent));
  }
  // Two adopters that wait on each other's store lock stall 30 s a round and miss this.
}, 90_000);

it('moves nothing when the adopter dies halfway, and the next adopter gets every task', async () => {
  const { id, taskIds } = await crash(0);
  await closeOrphanedSessions(root);
  // SIGKILL the real process as it writes its third claim.
  const preload = join(root, 'die.cjs');
  writeFileSync(
    preload,
    `const { DatabaseSync } = require('node:sqlite');
const prepare = DatabaseSync.prototype.prepare;
let claims = 0;
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  if (/^update "tasks_tasks" set .*"claimed_by_session"/i.test(sql) && ++claims === 3)
    process.kill(process.pid, 'SIGKILL');
  return prepare.call(this, sql, ...rest);
};
`,
  );
  const dead = await adopt(id, AGENTS[0], ['--require', preload]);
  expect(dead.signal, dead.stdout).toBe('SIGKILL');
  expect(holders(taskIds)).toEqual(taskIds.map(() => null));
  const next = await adopt(id, AGENTS[1]);
  expect(next.code, next.stdout).toBe(0);
  expect(holders(taskIds)).toEqual(taskIds.map(() => AGENTS[1]));
}, 60_000);
