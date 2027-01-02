/**
 * T16849: what the background runner pays for. Every case counts the workers that really started:
 * a real store, worktree and start gate, and a shell script as `claude` that writes one line per
 * start. The turns run in this process, so that a case can say what the check of a worker's work
 * answers, and what happens while it runs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { listWorkerRecords, saveWorkerResult } from '@cleocode/core/orchestrate/worker-records';
import { patchSentientState, readSentientState } from '@cleocode/core/sentient/state';
import { runTick, type TickOptions } from '@cleocode/core/sentient/tick';
import {
  disableWorkerRunner,
  enableWorkerRunner,
  retryRunnerTask,
  type WorkerRunnerRequest,
  workerRunnerStatus,
} from '@cleocode/core/sentient/worker-runner';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addTask, holder, PACKAGE, query, root, useRaceProject } from './helpers/start-race.js';

useRaceProject();

const log = () => join(root, 'starts.txt');
const starts = () =>
  existsSync(log()) ? readFileSync(log(), 'utf8').split('\n').filter(Boolean) : [];
const statePath = () => join(root, '.cleo', 'sentient-state.json');
const state = () => readSentientState(statePath());
const on = (request: Partial<WorkerRunnerRequest> = {}) =>
  enableWorkerRunner(root, statePath(), {
    adapter: 'claude-code',
    limit: 1,
    maxUsd: 1,
    epicId: null,
    ...request,
  });
const line = async () => (await workerRunnerStatus(root, statePath())).line;
const held = async () =>
  (await workerRunnerStatus(root, statePath())).held.map(({ taskId }) => taskId).sort();
const open = async () => (await listWorkerRecords(root)).filter((r) => r.stoppedAt === null);
const accepted: TickOptions['reVerify'] = async () => ({ accepted: true });
const turn = (reVerify = accepted) =>
  runTick({ projectRoot: root, statePath: statePath(), reVerify });

async function task(id: string, fields: Partial<Task> = {}) {
  const accessor = await addTask(id);
  const stored = (await accessor.loadSingleTask(id)) as Task;
  await accessor.upsertSingleTask({ ...stored, files: ['a.txt'], ...fields });
}
async function change(id: string, fields: Partial<Task>) {
  const accessor = await getTaskAccessor(root);
  const stored = (await accessor.loadSingleTask(id)) as Task;
  await accessor.upsertSingleTask({ ...stored, ...fields });
}
/** One turn that must start a worker for `id`, and really does. */
async function startsWorkerFor(id: string, reVerify = accepted) {
  const before = starts().length;
  expect(await turn(reVerify)).toMatchObject({ kind: 'started', taskId: id });
  await vi.waitFor(() => expect(starts()).toHaveLength(before + 1), 10_000);
}
/** End every running worker; with a status, each reports it first. */
async function endWorkers(status?: 'complete' | 'blocked' | 'failed') {
  for (const { pid, sessionId } of await open()) {
    if (status)
      await saveWorkerResult(
        sessionId ?? '',
        { status, source: 'report', recordedAt: new Date().toISOString() },
        root,
        null,
      );
    process.kill(-(pid ?? 0), 'SIGKILL');
    await vi.waitFor(() => expect(() => process.kill(-(pid ?? 0), 0)).toThrow(), 10_000);
  }
}
/** Let every repeated check and every later try be due now. */
const due = () =>
  query(
    `UPDATE tasks_agent_instances SET metadata_json = json_replace(metadata_json, '$.runnerCheck.nextAt', 0) RETURNING id`,
  ) &&
  query(
    `UPDATE tasks_agent_instances SET metadata_json = json_replace(metadata_json, '$.runnerEnd.retryAt', 0)
     WHERE json_extract(metadata_json, '$.runnerEnd.outcome') = 'retry' RETURNING id`,
  );
/** `claude` writes its line; then it stays, or ends at once as one that is not logged in. */
function claude(then: string) {
  writeFileSync(
    join(root, 'bin/claude'),
    `#!/bin/sh\ncase "$1" in --version) echo 2.0.0; exit 0;; esac\necho "$CLEO_SESSION_ID" >> '${log()}'\n${then}\n`,
  );
  chmodSync(join(root, 'bin/claude'), 0o755);
}

describe.skipIf(process.platform === 'win32')(
  'what the background runner pays for (T16849)',
  () => {
    beforeEach(async () => {
      const git = (...args: string[]) =>
        spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
          cwd: root,
        });
      writeFileSync(join(root, 'a.txt'), 'a\n');
      git('add', 'a.txt');
      expect(git('commit', '-q', '--no-verify', '-m', 'first').status).toBe(0);
      mkdirSync(join(root, 'bin'));
      claude('exec sleep 120');
      vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env['PATH']}`);
      for (const [key, value] of Object.entries({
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

    it('1: pays once while the check of finished work cannot run, and then holds the task', async () => {
      const busy: TickOptions['reVerify'] = async () => ({ accepted: false, pending: true });
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('complete');
      for (let i = 0; i < 10; i++) {
        await turn(busy);
        await due();
      }
      expect(starts()).toHaveLength(1);
      expect(await held()).toEqual(['T7001']);
    }, 120_000);

    it('1: holds a finished task that stays open once the check has run after all', async () => {
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('complete');
      expect(await turn(async () => ({ accepted: false, pending: true }))).toMatchObject({
        kind: 'backoff',
      });
      await due();
      for (let i = 0; i < 3; i++) await turn();
      expect(starts()).toHaveLength(1);
      expect(await held()).toEqual(['T7001']);
    }, 120_000);

    it('2: pays nobody again after a turn that died while it settled two workers', async () => {
      await task('T7002');
      await on({ limit: 2 });
      await startsWorkerFor('T7001');
      await startsWorkerFor('T7002');
      await endWorkers('complete');
      // The first is settled; the turn is gone while the second is checked.
      let checks = 0;
      await new Promise<void>((died) => {
        void turn(async () => {
          if (++checks === 1) return { accepted: true };
          died();
          return new Promise(() => undefined);
        });
      });
      rmSync(join(root, '.cleo/worker-runner.lock'), { recursive: true });
      for (let i = 0; i < 3; i++) await turn();
      expect(starts()).toHaveLength(2);
      expect(await held()).toEqual(['T7001', 'T7002']);
    }, 120_000);

    it('2: pays for a second try of a failed worker, and for no third', async () => {
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('failed');
      expect(await turn()).toMatchObject({ kind: 'failure', taskId: 'T7001' });
      await turn();
      expect(starts()).toHaveLength(1);
      await due();
      await startsWorkerFor('T7001');
      await endWorkers('failed');
      for (let i = 0; i < 3; i++) {
        await turn();
        await due();
      }
      expect(starts()).toHaveLength(2);
      expect(await held()).toEqual(['T7001']);
      expect((await state()).stats).toMatchObject({ tasksFailed: 2 });
    }, 120_000);

    it.each(['lost', 'damaged'])('2: keeps its holds when the state file is %s', async (how) => {
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('blocked');
      await turn();
      if (how === 'lost') rmSync(statePath());
      else writeFileSync(statePath(), '{"workerRunner": {');
      expect(await turn()).toMatchObject({ kind: 'off' });
      await on();
      expect(await held()).toEqual(['T7001']);
      await turn();
      expect(starts()).toHaveLength(1);
      expect(await retryRunnerTask(root, statePath(), 'T7001')).toBe(true);
      await startsWorkerFor('T7001');
    }, 120_000);

    it('3: holds a task at once whose finished work fails the check', async () => {
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('complete');
      const fails: TickOptions['reVerify'] = async () => ({ accepted: false });
      expect(await turn(fails)).toMatchObject({ kind: 'stuck', taskId: 'T7001' });
      await due();
      for (let i = 0; i < 3; i++) await turn(fails);
      expect(starts()).toHaveLength(1);
      expect(await held()).toEqual(['T7001']);
    }, 120_000);

    it('4: starts nobody after an off during the check, and settles that end all the same', async () => {
      await task('T7002');
      await on();
      await startsWorkerFor('T7001');
      await endWorkers('complete');
      await turn(async () => {
        await disableWorkerRunner(statePath());
        return { accepted: true };
      });
      await turn();
      expect(starts()).toHaveLength(1);
      await on();
      await startsWorkerFor('T7002');
      expect(await held()).toEqual(['T7001']);
    }, 120_000);

    it('4: starts nobody after an off while the worktree is made', async () => {
      mkdirSync(join(root, '.git/hooks'), { recursive: true });
      const off = `import('${join(PACKAGE, '../core/dist/sentient/worker-runner.js')}').then((m) => m.disableWorkerRunner('${statePath()}'))`;
      writeFileSync(
        join(root, '.git/hooks/post-checkout'),
        `#!/bin/sh\n'${process.execPath}' --input-type=module -e "${off}"\n`,
        { mode: 0o755 },
      );
      await on();
      expect(await turn()).toMatchObject({ kind: 'waiting', taskId: 'T7001' });
      expect((await state()).workerRunner).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(starts()).toEqual([]);
      expect(await open()).toEqual([]);
    }, 120_000);

    it('4: answers an off only when a start that is being decided is through or withdrawn', async () => {
      await on();
      for (const [i, delay] of [0, 30, 90, 200, 400].entries()) {
        const id = `T71${i}0`;
        await change(i === 0 ? 'T7001' : `T71${i - 1}0`, { status: 'cancelled', claim: undefined });
        await task(id);
        await on();
        const before = starts().length;
        const turned = turn();
        // From the moment the process waits at the gate, the decision is near.
        await vi.waitFor(async () => expect(await open()).toHaveLength(1), {
          timeout: 20_000,
          interval: 5,
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
        await disableWorkerRunner(statePath());
        const through = (await open()).filter((worker) => worker.pid !== null).length;
        await turned;
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(starts().length - before, `off after ${delay} ms`).toBe(through);
        await endWorkers('blocked');
        await turn();
      }
    }, 180_000);

    it('4: ends the process at the gate when the switch goes off after the last decision', async () => {
      // As after a sleep of the computer: the lock of the decision was lost, so an off is over.
      const { orchestrateSpawnExecute } = await import('@cleocode/core/orchestrate/spawn-ops');
      const { enabledAt } = await on();
      const recorded: (number | null | undefined)[] = [];
      const answer = await orchestrateSpawnExecute(
        'T7001',
        'claude-code',
        undefined,
        root,
        undefined,
        {
          autoComplete: false,
          byRunner: {
            switchedOnAt: enabledAt,
            maxUsd: 1,
            maxMinutes: 30,
            wanted: async () => recorded.push((await open())[0]?.pid) === 1,
            admit: async () => async () => undefined,
          },
        },
      );
      // The adapter reports the ended process; the runner reads that as no start.
      expect(answer.data).toMatchObject({ status: 'failed' });
      // Asked before the record, and again once the waiting process was on it.
      expect(recorded).toEqual([undefined, expect.any(Number)]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(starts()).toEqual([]);
      expect(await open()).toEqual([]);
      expect(holder('T7001')).toBeNull();
    }, 60_000);

    it('4: lets an off wait for the decision about a start', async () => {
      const { acquireLock } = await import('@cleocode/core/store/lock');
      await on();
      const decided = await acquireLock(join(root, '.cleo/worker-runner-start'));
      let answered = false;
      const off = disableWorkerRunner(statePath()).then(() => {
        answered = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await state()).workerRunner).toBeNull();
      expect(answered).toBe(false);
      await decided();
      await off;
    }, 60_000);

    it('4: loses no write when several processes write the state at once', async () => {
      const script = `import { incrementStats } from '${join(PACKAGE, '../core/dist/sentient/state.js')}';
      for (let i = 0; i < 150; i++) await incrementStats('${statePath()}', { tasksPicked: 1 });`;
      const writers = [1, 2, 3].map(async () => {
        const writer = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: 'inherit',
        });
        return (await once(writer, 'exit'))[0];
      });
      await on();
      await disableWorkerRunner(statePath());
      expect(await Promise.all(writers)).toEqual([0, 0, 0]);
      expect(await state()).toMatchObject({ workerRunner: null, stats: { tasksPicked: 450 } });
    }, 120_000);

    it('5: stops after three workers in a row without a result, until it is switched on again', async () => {
      claude('exit 1');
      for (const id of ['T7002', 'T7003', 'T7004', 'T7005']) await task(id);
      await on();
      for (let i = 0; i < 8; i++) {
        await turn();
        for (const { pid } of await open())
          await vi.waitFor(() => expect(() => process.kill(-(pid ?? 0), 0)).toThrow(), 10_000);
      }
      expect(starts()).toHaveLength(3);
      expect(await line()).toMatch(
        /PAUSED: 3 workers in a row ended without a result, last for T7003/,
      );
      await on();
      await startsWorkerFor('T7004');
    }, 120_000);

    it.each([
      'done',
      'cancelled',
      'archived',
    ] as const)('6: starts nobody once its epic is %s', async (status) => {
      await task('T7010', { type: 'epic' });
      await task('T7011', { parentId: 'T7010' });
      await on({ epicId: 'T7010' });
      if (status === 'archived')
        query("UPDATE tasks_tasks SET status = 'archived' WHERE id = 'T7010' RETURNING id");
      else await change('T7010', { status });
      expect(await turn()).toMatchObject({ kind: 'waiting', detail: `T7010 is ${status}` });
      expect(starts()).toEqual([]);
      expect(await line()).toContain(`nothing starts: T7010 is ${status}`);
    }, 60_000);

    it('7: leaves out what waits for somebody, and everything below it', async () => {
      await change('T7001', { waitingOn: 'owner' });
      await task('T7002', { labels: ['Owner-Decision'] });
      await task('T7003', { blockedBy: 'the lab sends the file' });
      await task('T7010', { type: 'epic', waitingOn: 'person' });
      await task('T7011', { parentId: 'T7010' });
      await on({ limit: 5 });
      expect(await turn()).toMatchObject({ kind: 'no-task' });
      expect(starts()).toEqual([]);
      await change('T7001', { waitingOn: null });
      await startsWorkerFor('T7001');
    }, 60_000);

    it('8: finds the work of its epic behind 520 newer tasks', async () => {
      await task('T7010', { type: 'epic' });
      await task('T7011', { parentId: 'T7010' });
      query(
        `WITH RECURSIVE n(i) AS (SELECT 8000 UNION ALL SELECT i + 1 FROM n WHERE i < 8519)
       INSERT INTO tasks_tasks (id, title, description, status, type, priority, created_at, updated_at, position)
       SELECT 'T' || i, 'Other ' || i, 'Fixture', 'pending', 'task', 'critical', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', -1 FROM n RETURNING id`,
      );
      await on({ epicId: 'T7010' });
      await startsWorkerFor('T7011');
    }, 60_000);

    it('starts no more than its number for one day, and names the starts by others', async () => {
      await task('T7002');
      await task('T7003');
      await on({ limit: 5, perDay: 2 });
      await startsWorkerFor('T7001');
      await startsWorkerFor('T7002');
      expect(await turn()).toMatchObject({
        kind: 'waiting',
        detail: '2 of 2 starts in 24 hours are used',
      });
      expect(starts()).toHaveLength(2);
      expect(await line()).toContain('2 of 2 started in 24 hours.');
      query(
        "UPDATE tasks_agent_instances SET metadata_json = json_remove(metadata_json, '$.runner') WHERE task_id = 'T7001' RETURNING id",
      );
      expect(await line()).toContain('1 of 2 started in 24 hours (1 more started by hand)');
      await change('T7001', { status: 'done', claim: undefined });
      await endWorkers('blocked');
      await startsWorkerFor('T7003');
    }, 60_000);

    it('counts the starts of the last 24 hours, not of the calendar day', async () => {
      await on({ perDay: 1 });
      await startsWorkerFor('T7001');
      await endWorkers('blocked');
      await turn();
      await task('T7002');
      const startedAgo = (hours: number) =>
        query(
          `UPDATE tasks_agent_instances SET started_at = '${new Date(Date.now() - hours * 3_600_000).toISOString()}' RETURNING id`,
        );
      startedAgo(23.9);
      expect(await turn()).toMatchObject({ kind: 'waiting' });
      startedAgo(24.1);
      await startsWorkerFor('T7002');
    }, 60_000);

    it('says that no daemon is at work, and when the lane limit is lower', async () => {
      await on({ limit: 5 });
      expect(await line()).toContain('never more than 2, the lane limit');
      expect(await line()).toContain('No daemon is at work');
      await patchSentientState(statePath(), {
        pid: process.pid,
        lastCronFiredAt: new Date().toISOString(),
      });
      await on({ limit: 2 });
      expect(await line()).not.toMatch(/No daemon|lane/);
    }, 60_000);

    it('goes by priority, then by the number of the id, and by subtasks before their parent', async () => {
      await change('T7001', { priority: 'low' });
      await task('T10000', { priority: 'high' });
      await task('T9000', { priority: 'high' });
      await task('T9001', { type: 'subtask', parentId: 'T9000', priority: 'low' });
      await on({ limit: 10 });
      for (const id of ['T10000', 'T7001', 'T9001']) {
        await startsWorkerFor(id);
        await endWorkers('blocked');
      }
      await turn();
      expect(starts()).toHaveLength(3);
      await change('T9001', { status: 'done' });
      await startsWorkerFor('T9000');
    }, 120_000);

    it('passes over a task without files and says so', async () => {
      await change('T7001', { files: [] });
      await task('T7002');
      await on();
      await startsWorkerFor('T7002');
      expect((await workerRunnerStatus(root, statePath(), true)).passedOver).toMatchObject([
        { taskId: 'T7001', reason: expect.stringContaining('file scope') },
      ]);
      expect((await state()).killSwitch).toBe(false);
    }, 60_000);

    it('keeps a hold when the clock was set back after an earlier end', async () => {
      await on({ limit: 2 });
      await startsWorkerFor('T7001');
      await endWorkers('failed');
      await turn();
      // As if the first start was made by a clock two hours ahead.
      const ahead = new Date(Date.now() + 2 * 3_600_000).toISOString();
      query(
        `UPDATE tasks_agent_instances SET started_at = '${ahead}', stopped_at = '${ahead}' RETURNING id`,
      );
      await due();
      await startsWorkerFor('T7001');
      await endWorkers('failed');
      for (let i = 0; i < 4; i++) {
        await turn();
        await due();
      }
      expect(starts()).toHaveLength(2);
      expect(await held()).toEqual(['T7001']);
    }, 120_000);

    it('settles a worker of an earlier setting without a count against the new one', async () => {
      await on();
      const earlier = (await state()).workerRunner;
      await startsWorkerFor('T7001');
      const [worker] = await open();
      expect(worker).toMatchObject({ runner: 'open', runnerSwitch: earlier?.enabledAt });
      expect((await on()).enabledAt).not.toBe(earlier?.enabledAt);
      await endWorkers();
      await turn();
      expect(await held()).toEqual(['T7001']);
      expect(starts()).toHaveLength(1);
    }, 60_000);
  },
);
