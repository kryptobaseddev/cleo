/**
 * T15876: a helper that inherited the lead's agent name starts a session while the
 * lead starts a task or adopts a crashed session. Real CLI processes on one store:
 * one session ends up with the key and the tasks, and it exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const CLI = join(import.meta.dirname, '../../../dist/cli/index.js');
const PROJECT = 'start-race';
const ROUNDS = 5;
/** Below init, so the harness running this suite is no ancestor of the CLI. */
const NEUTRAL = `/bin/sh -c 'while kill -0 "$0" 2>/dev/null; do sleep 0.01; done; "$@" 3>&-; echo $? >&3' $$ "$@" &`;
let root: string;

/** One `cleo` command as agent `lead` of one Claude conversation, on throwaway homes only. */
async function cleo(...args: string[]) {
  const home = join(root, 'home');
  const child = spawn('/bin/sh', ['-c', NEUTRAL, 'neutral', process.execPath, CLI, ...args], {
    cwd: root,
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      CLEO_HOME: home,
      CLAUDE_CODE_SESSION_ID: 'race-conversation',
      CLEO_AGENT_ID: 'lead',
      CLEO_WARM: '0',
      CLEO_NATIVE: '0',
      CLEO_AGENTMBX_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const read = ['', '', '', ''];
  for (const fd of [1, 2, 3])
    child.stdio[fd]?.on('data', (chunk) => {
      read[fd] += chunk;
    });
  await once(child, 'close');
  const label = `cleo ${args.join(' ')} [${read[3]?.trim()}]: ${read[1]}${read[2]}`;
  return { code: Number(read[3]), label, body: JSON.parse(read[1] || '{}') };
}

const helperStart = () =>
  cleo('session', 'start', '--scope', 'global', '--name', 'helper', '--agent', 'helper');

const query = (sql: string) => getNativeTasksDb(root)!.prepare(sql).all();

async function addTask(id: string) {
  const at = new Date().toISOString();
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleTask({
    id,
    title: `Work ${id}`,
    description: 'Fixture',
    status: 'pending',
    type: 'task',
    priority: 'high',
    createdAt: at,
    updatedAt: at,
  } as Task);
  return accessor;
}

/** A session of another conversation whose recorded process is gone, holding `taskId`. */
async function crash(id: string, taskId: string) {
  const accessor = await addTask(taskId);
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  await accessor.upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  } as Session);
  const key = `env:CLAUDE_CODE_SESSION_ID=${id}`;
  await bindTerminalToSession(id, root, [
    { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
    {
      key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${key}`,
      source: 'process',
      kind: 'harness',
    },
  ]);
  await accessor.claimTask(taskId, { sessionId: id, agentId: null, mode: 'acquire' });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-start-race-')));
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
    formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Start race' }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  await getTaskAccessor(root);
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it.each([
  'starts a task',
  'adopts a crashed session',
] as const)('leaves one existing holder when the lead %s during a helper’s start', async (work) => {
  for (let round = 0; round < ROUNDS; round++) {
    const taskId = `T${7000 + round}`;
    const orphan = `ses_2026010100000${round}_c4a5${round}0`;
    if (work === 'starts a task') await addTask(taskId);
    else await crash(orphan, taskId);

    const [lead, helper] = await Promise.all([
      work === 'starts a task' ? cleo('start', taskId) : cleo('claim', 'adopt', orphan),
      helperStart(),
    ]);
    const label = `round ${round}: ${lead.label}\n${helper.label}`;
    expect(lead.code, label).toBe(0);
    if (helper.code !== 0) expect(helper.body.error.codeName, label).toBe('E_SESSION_CONFLICT');

    const [bound] = query(
      "SELECT session_id AS id FROM session_terminal_bindings WHERE binding_key = 'env:CLAUDE_CODE_SESSION_ID=race-conversation|agent:lead'",
    );
    expect(
      helper.code === 0 ? helper.body.data.id : helper.body.error.details.activeSessionId,
      label,
    ).toBe(bound?.['id']);
    expect(
      query(
        `SELECT t.claimed_by_session AS holder, s.status FROM tasks_tasks t LEFT JOIN tasks_sessions s ON s.id = t.claimed_by_session WHERE t.id = '${taskId}'`,
      ),
      label,
    ).toEqual([{ holder: bound?.['id'], status: 'active' }]);
    const ended = await cleo('session', 'end');
    expect(ended.code, ended.label).toBe(0);
  }
}, 180_000);
