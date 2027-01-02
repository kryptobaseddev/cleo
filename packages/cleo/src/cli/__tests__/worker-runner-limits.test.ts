/**
 * T16869: what one worker of the background runner may use, what it used, and its end on demand.
 * A real store, worktree and start gate; `claude` is a shell script that prints what Claude Code
 * prints, so nothing is paid for.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { orchestrateSpawnExecute } from '@cleocode/core/orchestrate/spawn-ops';
import { listWorkerRecords } from '@cleocode/core/orchestrate/worker-records';
import { patchSentientState, readSentientState } from '@cleocode/core/sentient/state';
import { runTick } from '@cleocode/core/sentient/tick';
import { enableWorkerRunner, workerRunnerStatus } from '@cleocode/core/sentient/worker-runner';
import { bridgeSpawnAdapter, spawnRegistry } from '@cleocode/core/spawn/adapter-registry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnGroup } from './helpers/process-groups.js';
import { addTask, CLI, holder, root, run, useRaceProject } from './helpers/start-race.js';

useRaceProject();

const lines = (name: string) =>
  existsSync(join(root, name))
    ? readFileSync(join(root, name), 'utf8').split('\n').filter(Boolean)
    : [];
const starts = () => lines('starts.txt');
const statePath = () => join(root, '.cleo', 'sentient-state.json');
const cli = (...args: string[]) =>
  run([process.execPath, CLI, 'sentient', ...args, '--json'], {
    PATH: process.env['PATH'],
    CLAUDE_CODE_SESSION_ID: undefined,
    CLEO_AGENT_ID: undefined,
  });
const turn = () =>
  runTick({
    projectRoot: root,
    statePath: statePath(),
    reVerify: async () => ({ accepted: true }),
  });
const status = () => workerRunnerStatus(root, statePath());
const on = (limit = 1) =>
  enableWorkerRunner(root, statePath(), {
    adapter: 'claude-code',
    limit,
    maxUsd: 1.5,
    epicId: null,
  });
/** A time limit as short as a test needs; the command takes whole minutes. */
async function onForSeconds(seconds: number) {
  await on();
  await patchSentientState(statePath(), ({ workerRunner }) => ({
    workerRunner: workerRunner && { ...workerRunner, maxMinutes: seconds / 60 },
  }));
}
async function task(id: string) {
  const accessor = await addTask(id);
  const stored = (await accessor.loadSingleTask(id)) as Task;
  await accessor.upsertSingleTask({ ...stored, files: ['a.txt'] });
}
const record = async (id: string) =>
  (await listWorkerRecords(root)).find((worker) => worker.taskId === id);
const open = async () => (await listWorkerRecords(root)).filter((r) => r.stoppedAt === null);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** One turn that starts a worker, which has then begun to run. */
async function start() {
  const before = starts().length;
  expect(await turn()).toMatchObject({ kind: 'started' });
  await vi.waitFor(() => expect(starts()).toHaveLength(before + 1), 10_000);
}
/** Turns until the end of this task's worker is settled. */
async function settled(id: string, within = 40_000) {
  await vi.waitFor(
    async () => {
      await turn();
      expect((await record(id))?.runnerEnd).toBeDefined();
    },
    { timeout: within, interval: 300 },
  );
  return (await record(id))?.runnerEnd;
}
/** `claude` notes its arguments and its start, then does this. */
const claude = (script: string, then = script.replace('@child', `'${join(root, 'child.txt')}'`)) =>
  writeFileSync(
    join(root, 'bin/claude'),
    `#!/bin/sh\ncase "$1" in --version) echo 2.0.0; exit 0;; esac\necho "$*" >> '${join(root, 'args.txt')}'\n${then}\n`.replace(
      '@start',
      () => `echo "$$" >> '${join(root, 'starts.txt')}'`,
    ),
    { mode: 0o755 },
  );
const result = (usd: number, subtype = 'success') =>
  `echo '{"type":"result","subtype":"${subtype}","total_cost_usd":${usd}}'`;
/** Ends its turn when it is asked to, and prints its cost; its child, in a group of its own as Claude
 * Code does it, must go with it. */
const POLITE = `set -m; sleep 300 &\necho "$!" > @child\nbye() { ${result(0.9, 'error_during_execution')}; exit 0; }\ntrap bye INT\n@start\nwhile :; do sleep 0.1; done`;
/** Follows no signal it can refuse, nor does its child. */
const STUBBORN = `trap '' INT TERM\nset -m; sleep 300 &\necho "$!" > @child\n@start\nwhile :; do sleep 0.1; done`;

describe.skipIf(process.platform === 'win32')('the limits of a background worker (T16869)', () => {
  beforeEach(async () => {
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: root,
      });
    writeFileSync(join(root, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    expect(git('commit', '-q', '--no-verify', '-m', 'first').status).toBe(0);
    mkdirSync(join(root, 'bin'));
    claude('@start\nexec sleep 120');
    for (const [key, value] of Object.entries({
      PATH: `${join(root, 'bin')}:${process.env['PATH']}`,
      CLEO_AGENTMBX_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
    }))
      vi.stubEnv(key, value);
    await task('T7001');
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

  it('starts nobody without a dollar limit, nor with a harness that has none', async () => {
    const base = ['workers', 'on', '--limit', '1', '--all'];
    for (const [args, why] of [
      [['--adapter', 'claude-code'], 'max-usd'],
      [['--adapter', 'claude-code', '--max-usd', '0'], 'max-usd'],
      [['--adapter', 'claude-code', '--max-usd', 'some'], 'max-usd'],
      [['--adapter', 'claude-code', '--max-usd', '1', '--max-minutes', '0'], 'max-minutes'],
    ] as const) {
      const answer = await cli(...base, ...args);
      expect(answer.code, answer.label).not.toBe(0);
      expect(answer.label).toContain(why);
    }
    spawnRegistry.register(
      bridgeSpawnAdapter('unlimited', {
        startGate: true,
        canSpawn: async () => true,
        spawn: async () => Promise.reject(new Error('never')),
        listRunning: async () => [],
        terminate: async () => undefined,
      }),
    );
    await expect(
      enableWorkerRunner(root, statePath(), {
        adapter: 'unlimited',
        limit: 1,
        maxUsd: 1,
        epicId: null,
      }),
    ).rejects.toThrow('cannot give it a dollar limit');
    // A switch of an older kind has no dollar limit: it is off.
    await on();
    await patchSentientState(statePath(), ({ workerRunner }) => ({
      workerRunner: workerRunner && { ...workerRunner, maxUsd: 0 },
    }));
    expect((await readSentientState(statePath())).workerRunner).toBeNull();
    expect(await turn()).toMatchObject({ kind: 'off' });
    expect(starts()).toEqual([]);
  }, 120_000);

  it('gives the worker its dollars, and keeps its cost and duration', async () => {
    // Only the first one says what it used.
    claude(
      `@start\n[ -e '${join(root, 'said')}' ] || ${result(0.42)}\ntouch '${join(root, 'said')}'`,
    );
    await task('T7002');
    await on();
    await start();
    expect(lines('args.txt')[0]).toContain('--max-budget-usd 1.5');
    const end = await settled('T7001');
    expect(end).toMatchObject({ outcome: 'held', usd: 0.42, durationMs: expect.any(Number) });
    expect(readdirSync(join(root, '.cleo/worker-output'))).not.toContain(
      (await record('T7001'))?.instanceId,
    );
    expect((await status()).line).toContain(
      'At most about $1.5 and 30 minutes per worker, 10 start(s) a day, so about $15 a day.',
    );

    // One that says nothing is unknown, not free.
    await vi.waitFor(async () => {
      await turn();
      expect((await record('T7002'))?.runnerEnd).toMatchObject({ usd: null });
    }, 30_000);
    const { recentUse, line } = await status();
    expect(recentUse).toMatchObject({ unknown: 1, running: 0 });
    expect(line).toMatch(/about \$0\.42 for 1 ended worker\(s\), unknown for 1 ended worker/);
  }, 120_000);

  it('holds the task of a worker that reached its dollars', async () => {
    claude(`@start\n${result(1.53, 'error_max_budget_usd')}\nexit 1`);
    await on();
    await start();
    expect(await settled('T7001')).toMatchObject({
      outcome: 'held',
      usd: 1.53,
      attempts: 0,
      reason: expect.stringContaining('dollar limit'),
    });
    await turn();
    expect(starts()).toHaveLength(1);
  }, 60_000);

  it('ends a worker after its time, also when nobody is left who started it', async () => {
    claude(POLITE);
    await onForSeconds(3);
    // A process of its own starts it, and is gone.
    expect((await cli('tick')).code).toBe(0);
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    const pid = Number(starts()[0]);
    const child = Number(lines('child.txt')[0]);
    expect(alive(child)).toBe(true);
    await vi.waitFor(() => expect([alive(pid), alive(child)]).toEqual([false, false]), 30_000);
    expect(await settled('T7001')).toMatchObject({
      outcome: 'held',
      usd: 0.9,
      attempts: 0,
      reason: expect.stringContaining('over its time limit'),
    });
    expect(holder('T7001')).toBeNull();
    await turn();
    expect(starts()).toHaveLength(1);
  }, 120_000);

  it('kills a worker that ignores the end of its time, with its children', async () => {
    claude(STUBBORN);
    await onForSeconds(2);
    await start();
    const pid = Number(starts()[0]);
    const child = Number(lines('child.txt')[0]);
    await vi.waitFor(() => expect([alive(pid), alive(child)]).toEqual([false, false]), 40_000);
    expect(await settled('T7001')).toMatchObject({
      outcome: 'held',
      usd: null,
      reason: expect.stringContaining('over its time limit'),
    });
  }, 120_000);

  it.each([
    ['left when asked', POLITE, 0.9],
    ['killed', STUBBORN, null],
  ])(
    'off --now ends a running worker: %s',
    async (how, script, usd) => {
      claude(script);
      await on();
      await start();
      const pid = Number(starts()[0]);
      const child = Number(lines('child.txt')[0]);
      const plain = await cli('workers', 'off');
      expect(plain.label).toContain('1 of them still running');
      expect(alive(pid)).toBe(true);

      const now = await cli('workers', 'off', '--now');
      expect(now.code, now.label).toBe(0);
      expect(now.label).toContain(`(T7001, ${how})`);
      expect([alive(pid), alive(child)]).toEqual([false, false]);
      expect(await open()).toEqual([]);
      expect((await record('T7001'))?.runnerEnd).toMatchObject({
        outcome: 'held',
        usd,
        reason: expect.stringContaining('off --now'),
      });
      expect(holder('T7001')).toBeNull();
      expect((await cli('workers', 'off', '--now')).label).toContain('None was running');
      await on();
      await turn();
      expect(starts()).toHaveLength(1);
    },
    120_000,
  );

  it('counts and ends what a worker left behind when it ended early', async () => {
    claude(
      `@start\n${result(0.3)}\nset -m; ('${process.execPath}' -e 'setTimeout(() => 0, 300000)' & echo "$!" >> @child)\nexit 0`,
    );
    await task('T7002');
    await on();
    await start();
    const pid = Number(starts()[0]);
    await vi.waitFor(
      () => expect([alive(pid), lines('child.txt').length]).toEqual([false, 1]),
      10_000,
    );
    const child = Number(lines('child.txt')[0]);
    // Something of it still runs, so the one place is taken.
    await turn();
    expect(starts()).toHaveLength(1);
    expect(alive(child)).toBe(true);
    const now = await cli('workers', 'off', '--now');
    expect(now.code, now.label).toBe(0);
    expect(now.label).toContain('(T7001, left when asked)');
    expect(alive(child)).toBe(false);
    expect((await record('T7001'))?.runnerEnd).toMatchObject({ outcome: 'held', usd: 0.3 });
  }, 120_000);

  it('sends no further signal once the number belongs to another process', async () => {
    const { endWorkerProcess } = await import('@cleocode/core/orchestrate/worker-limits');
    const other = spawnGroup('/bin/sh', ['-c', "trap '' INT; sleep 60 & wait; wait"], {
      cwd: root,
      stdio: 'ignore',
    });
    const pid = other.pid ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 300));
    let asked = 0;
    await endWorkerProcess(pid, async () => ++asked === 1);
    expect(asked).toBe(2);
    expect(alive(pid)).toBe(true);
    expect(other.signalCode).toBeNull();
  }, 60_000);

  it('off --now leaves a worker alone that somebody started by hand', async () => {
    const answer = await orchestrateSpawnExecute('T7001', 'claude-code', undefined, root);
    expect(answer.success, JSON.stringify(answer)).toBe(true);
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    expect(lines('args.txt')[0]).not.toContain('--max-budget-usd');
    const now = await cli('workers', 'off', '--now');
    expect(now.code, now.label).toBe(0);
    expect(alive(Number(starts()[0]))).toBe(true);
    expect((await status()).line).toContain('1 worker(s) started by hand are running');
  }, 60_000);
});
