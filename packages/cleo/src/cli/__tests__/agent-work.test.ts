/**
 * T16851: `cleo agent work` through the built CLI, with a real store, worktree and start gate and a
 * shell script as `claude` that writes one line per start. It must start workers only through the
 * one background runner, so what counts here is how many really started.
 */
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { listWorkerRecords } from '@cleocode/core/orchestrate/worker-records';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { acquireLock } from '@cleocode/core/store/lock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnGroup } from './helpers/process-groups.js';
import {
  addTask,
  CLI,
  crash,
  holder,
  PACKAGE,
  query,
  root,
  run,
  useRaceProject,
} from './helpers/start-race.js';

useRaceProject();

const log = () => join(root, 'starts.txt');
const starts = () =>
  existsSync(log()) ? readFileSync(log(), 'utf8').split('\n').filter(Boolean) : [];
const nobody = () => ({
  PATH: `${join(root, 'bin')}:${process.env['PATH']}`,
  CLAUDE_CODE_SESSION_ID: undefined,
  CLEO_AGENT_ID: undefined,
});
const cli = async (...args: string[]) => run([process.execPath, CLI, ...args], nobody());
const open = async () => (await listWorkerRecords(root)).filter((r) => r.stoppedAt === null);
const on = async (...args: string[]) => {
  const set = await cli(
    ...['sentient', 'workers', 'on', '--adapter', 'claude-code', '--limit', '1', '--max-usd', '1'],
    ...(args.length > 0 ? args : ['--all']),
  );
  expect(set.code, set.label).toBe(0);
};
async function task(id: string, fields: Partial<Task> = {}) {
  const accessor = await addTask(id);
  const stored = (await accessor.loadSingleTask(id)) as Task;
  await accessor.upsertSingleTask({ ...stored, files: ['a.txt'], ...fields });
}
async function change(id: string, fields: Partial<Task>) {
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleTask({
    ...((await accessor.loadSingleTask(id)) as Task),
    ...fields,
  });
}
const rounds = (ms = 5_000) => new Promise((resolve) => setTimeout(resolve, ms));
/** The ways a shell reaches the CLI: straight, through the JS shim, and through the installed launcher. */
const LAUNCHERS = {
  cli: [process.execPath, CLI],
  'bin/cleo.js': [process.execPath, join(PACKAGE, 'bin/cleo.js')],
  'launcher.sh': ['/bin/sh', '-c', '. "$CLEO_PKG_DIR/bin/launcher.sh"', 'cleo'],
} as const;
/** The command as somebody leaves it running: a round every second, and what it says. */
const work = (...args: string[]) => workBy('cli', ...args);
function workBy(launcher: keyof typeof LAUNCHERS, ...args: string[]) {
  const home = join(root, 'home');
  const [program, ...before] = LAUNCHERS[launcher];
  const child = spawnGroup(
    program,
    [...before, 'agent', 'work', 'looper', '--poll-interval', '1000', '--human', ...args],
    {
      cwd: root,
      env: {
        ...nobody(),
        CLEO_PKG_DIR: PACKAGE,
        HOME: home,
        CLEO_HOME: home,
        CLEO_WARM: '0',
        CLEO_NATIVE: '0',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_DAEMON_DISABLE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let said = '';
  for (const stream of [child.stdout, child.stderr])
    stream?.on('data', (chunk) => {
      said += chunk;
    });
  return {
    said: () => said,
    kill: () => child.kill('SIGINT'),
    /** Ctrl-C as a terminal sends it: to every process of the group. */
    ctrlC: () => process.kill(-(child.pid ?? 0), 'SIGINT'),
    exited: once(child, 'exit').then(([code, signal]) => code ?? signal),
    async stop() {
      const gone = once(child, 'exit');
      child.kill('SIGTERM');
      expect((await gone)[0], said).toBe(0);
    },
  };
}

describe.skipIf(process.platform === 'win32')('cleo agent work (T16851)', () => {
  beforeEach(async () => {
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: root,
      });
    writeFileSync(join(root, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    expect(git('commit', '-q', '--no-verify', '-m', 'first').status).toBe(0);
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(root, 'bin/claude'),
      `#!/bin/sh\ncase "$1" in --version) echo 2.0.0; exit 0;; esac\necho "$CLEO_SESSION_ID" >> '${log()}'\nexec sleep 120\n`,
      { mode: 0o755 },
    );
    await task('T7001');
    const agent = await cli(
      ...['agent', 'register', '--id', 'looper', '--name', 'Looper', '--api-key', 'sk_test_looper'],
    );
    expect(agent.code, agent.label).toBe(0);
  });

  afterEach(async () => {
    for (const { pid } of await open()) {
      try {
        if (pid) process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });

  it('refuses --execute while background workers are off, or set to something else', async () => {
    const refused = async (why: string, ...args: string[]) => {
      const answer = await cli('agent', 'work', 'looper', ...args);
      expect(answer.code, answer.label).not.toBe(0);
      expect(answer.label).toContain(why);
    };
    await refused('switched off', '--execute');
    await refused('--poll-interval must be', '--poll-interval', 'soon');
    await on();
    await refused('use claude-code, not codex', '--execute', '--adapter', 'codex');
    await task('T7010', { type: 'epic' });
    await on('--epic', 'T7010');
    await refused('epic T7010, not on T7020', '--execute', '--epic', 'T7020');
    expect(starts()).toEqual([]);
  }, 120_000);

  it('starts the first ready task once, and no more than the limit together with a daemon', async () => {
    await task('T7002');
    await on();
    const loop = work('--execute');
    await vi.waitFor(() => expect(starts(), loop.said()).toHaveLength(1), 30_000);
    await Promise.all([cli('sentient', 'tick'), cli('sentient', 'tick'), rounds()]);
    expect(starts(), loop.said()).toHaveLength(1);
    const [worker] = await open();
    expect(worker).toMatchObject({ taskId: 'T7001', attempt: 1, runner: 'open' });
    expect(holder('T7001')).toBe(worker?.sessionId);
    const status = await cli('sentient', 'workers', 'status');
    expect(status.label).not.toContain('No daemon is at work');

    await loop.stop();
    expect(loop.said()).toContain('started T7001');
    // The worker outlives the loop.
    expect(() => process.kill(worker?.pid ?? 0, 0)).not.toThrow();
  }, 120_000);

  it('only names the task without --execute, also while background workers are on', async () => {
    await on();
    const loop = work();
    await vi.waitFor(() => expect(loop.said()).toContain('Task available: T7001'), 30_000);
    await rounds(3_000);
    await loop.stop();
    expect(loop.said().match(/Task available/g)).toHaveLength(1);
    expect(starts()).toEqual([]);
    expect(await listWorkerRecords(root)).toEqual([]);
  }, 60_000);

  it("passes over a task with another session's expired claim, in every round", async () => {
    await crash('ses_20260101000000_c4a500', 'T7000');
    query(
      "UPDATE tasks_tasks SET files_json = '[\"a.txt\"]', priority = 'critical', lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = 'T7000' RETURNING id",
    );
    await on('--all', '--limit', '2');
    const loop = work('--execute');
    await vi.waitFor(() => expect(starts(), loop.said()).toHaveLength(1), 30_000);
    await rounds();
    await loop.stop();
    expect(starts()).toHaveLength(1);
    expect((await listWorkerRecords(root)).map(({ taskId }) => taskId)).toEqual(['T7001']);
    expect(holder('T7000')).toBe('ses_20260101000000_c4a500');
    expect(loop.said()).not.toContain('T7000');
  }, 120_000);

  it.each(
    (Object.keys(LAUNCHERS) as (keyof typeof LAUNCHERS)[]).flatMap((launcher) => [
      { launcher, when: 'between two rounds' },
      { launcher, when: 'during a start' },
    ]),
  )('takes one Ctrl-C as one through $launcher, $when', async ({ launcher, when }) => {
    await on();
    if (when === 'between two rounds') await change('T7001', { waitingOn: 'owner' });
    const loop = workBy(launcher, '--execute');
    if (when === 'between two rounds')
      await vi.waitFor(() => expect(loop.said()).toContain('no-task'), 30_000);
    else
      await vi.waitFor(() => expect(holder('T7001'), loop.said()).not.toBeNull(), {
        timeout: 30_000,
        interval: 5,
      });
    loop.ctrlC();
    expect(await loop.exited, loop.said()).toBe(0);
    await rounds(500);
    // The start is through or taken back; nothing is left half done.
    const running = await open();
    expect(running, loop.said()).toHaveLength(starts().length);
    for (const { pid } of running) expect(() => process.kill(pid ?? 0, 0)).not.toThrow();
    expect(holder('T7001')).toBe(running[0]?.sessionId ?? null);
  }, 120_000);

  it('ends at once on a second Ctrl-C a moment later, and the next turn cleans up', async () => {
    await on();
    // The start waits for this lock just before its gate opens.
    const decided = await acquireLock(join(root, '.cleo/worker-runner-start'));
    const loop = work('--execute');
    await vi.waitFor(async () => expect(await open(), loop.said()).toHaveLength(1), 30_000);
    loop.kill();
    await rounds(1_300);
    loop.kill();
    expect(await loop.exited, loop.said()).toBe(130);
    await decided();
    expect((await cli('sentient', 'tick')).code).toBe(0);
    expect(starts()).toEqual([]);
    expect(await open()).toEqual([]);
    expect(holder('T7001')).toBeNull();
  }, 60_000);

  it('names the task of the epic the switch is set to, and refuses an epic without work', async () => {
    await task('T7010', { type: 'epic' });
    await task('T7011', { parentId: 'T7010', priority: 'low' });
    await on('--epic', 'T7010');
    const loop = work();
    await vi.waitFor(() => expect(loop.said()).toContain('Task available: T7011'), 30_000);
    await loop.stop();
    expect(loop.said()).not.toContain('T7001');
    const unknown = await cli('agent', 'work', 'looper', '--epic', 'T9999');
    expect(unknown.code, unknown.label).not.toBe(0);
    expect(unknown.label).toContain('T9999 is no epic of this project');
  }, 60_000);

  it('starts nobody after an off, and goes on once it is on again', async () => {
    await task('T7002', { depends: ['T7001'] });
    await task('T7010', { type: 'epic' });
    await on('--epic', 'T7010');
    const loop = work('--execute');
    await vi.waitFor(() => expect(loop.said()).toContain('no-task'), 30_000);
    expect((await cli('sentient', 'workers', 'off')).code).toBe(0);
    await vi.waitFor(() => expect(loop.said()).toContain('nothing starts'), 30_000);
    await rounds(2_000);
    expect(starts()).toEqual([]);
    await on();
    await vi.waitFor(() => expect(starts(), loop.said()).toHaveLength(1), 30_000);
    await loop.stop();
  }, 120_000);
});
