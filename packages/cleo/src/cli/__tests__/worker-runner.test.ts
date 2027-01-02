/**
 * T16849: the background runner through the built CLI. Real `cleo` processes, a real store, worktree
 * and start gate. `claude` is a shell script that writes one line per start and then waits, so
 * nothing is paid for.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { listWorkerRecords } from '@cleocode/core/orchestrate/worker-records';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnGroup } from './helpers/process-groups.js';
import {
  addTask,
  CLI,
  cleo,
  crash,
  holder,
  query,
  root,
  run,
  useRaceProject,
} from './helpers/start-race.js';

useRaceProject();

const log = () => join(root, 'starts.txt');
const starts = () =>
  existsSync(log()) ? readFileSync(log(), 'utf8').split('\n').filter(Boolean) : [];
/** As the daemon runs it: no session and no agent of its own. */
const nobody = () => ({
  PATH: `${join(root, 'bin')}:${process.env['PATH']}`,
  CLAUDE_CODE_SESSION_ID: undefined,
  CLEO_AGENT_ID: undefined,
});
const runner = (...args: string[]) =>
  run([process.execPath, CLI, 'sentient', ...args, '--json'], nobody());
const tick = async () => {
  const turn = await runner('tick');
  expect(turn.code, turn.label).toBe(0);
  return turn.body.data.outcome as { kind: string; taskId: string | null; detail: string };
};
const on = async (limit: number, ...scope: string[]) => {
  const what = scope.length > 0 ? scope : ['--all'];
  const answer = await runner(
    ...[
      'workers',
      'on',
      '--adapter',
      'claude-code',
      '--limit',
      String(limit),
      '--max-usd',
      '1',
      ...what,
    ],
  );
  expect(answer.code, answer.label).toBe(0);
  return answer.body.data.line as string;
};
const records = () => listWorkerRecords(root);
const open = async () => (await records()).filter((record) => record.stoppedAt === null);
async function task(id: string, depends: string[] = []) {
  const accessor = await addTask(id);
  const stored = (await accessor.loadSingleTask(id)) as Task;
  await accessor.upsertSingleTask({ ...stored, files: ['a.txt'], depends });
}
/** End the process of the one running worker, and wait until it is gone. */
async function endWorker() {
  const [worker] = await open();
  const pid = worker?.pid ?? 0;
  process.kill(-pid, 'SIGKILL');
  await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow(), 10_000);
}

describe.skipIf(process.platform === 'win32')('the background runner (T16849)', () => {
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

  it('starts nobody until it is switched on with an adapter and a limit', async () => {
    expect(await tick()).toMatchObject({ kind: 'off' });
    for (const args of [
      ['--adapter', 'claude-code', '--all'],
      ['--limit', '1', '--max-usd', '1', '--all'],
      ['--adapter', 'claude-code', '--limit', '0', '--max-usd', '1', '--all'],
      ['--adapter', 'claude-code', '--limit', 'many', '--max-usd', '1', '--all'],
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1', '--per-day', '0', '--all'],
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1', '--per-day', 'x', '--all'],
      ['--adapter', 'opencode', '--limit', '1', '--max-usd', '1', '--all'],
      // What may be started must be said, and once.
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1'],
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1', '--all', '--epic', 'T7001'],
      // No epic.
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1', '--epic', 'T7001'],
      ['--adapter', 'claude-code', '--limit', '1', '--max-usd', '1', '--epic', 'T9999'],
    ])
      expect((await runner('workers', 'on', ...args)).code, args.join(' ')).not.toBe(0);
    expect(await tick()).toMatchObject({ kind: 'off' });
    expect(starts()).toEqual([]);

    expect(await on(1)).toContain(
      'ON. claude-code, EVERY ready task, 0 of at most 1 run now, 0 of 10 started in 24 hours.',
    );
    const off = await runner('workers', 'off');
    expect(off.body.data.line, off.label).toContain('off');
    expect(await tick()).toMatchObject({ kind: 'off' });
    expect(starts()).toEqual([]);
  }, 120_000);

  it('starts one worker, records it, and counts a running one as neither done nor failed', async () => {
    await task('T7002');
    await on(1);
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7001' });
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    const [worker] = await open();
    expect(worker).toMatchObject({ taskId: 'T7001', attempt: 1, claimEpoch: 1, runner: 'open' });
    expect(worker?.sessionId).toBe(starts()[0]);
    expect(holder('T7001')).toBe(worker?.sessionId);

    for (let turn = 0; turn < 2; turn++) expect(await tick()).toMatchObject({ kind: 'waiting' });
    expect(starts()).toHaveLength(1);
    const status = await runner('status');
    expect(status.body.data, status.label).toMatchObject({
      stats: { tasksCompleted: 0, tasksFailed: 0 },
      workers: { line: expect.stringContaining('1 of at most 1 run now') },
    });
    const seen = await cleo('orchestrate', 'status');
    expect(seen.label).toContain('ON. claude-code, EVERY ready task, 1 of at most 1');
  }, 120_000);

  it('does not pay twice for a worker that ended without a result, and goes on with the next', async () => {
    await task('T7002');
    await on(1);
    await tick();
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    await endWorker();
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7002' });
    await vi.waitFor(() => expect(starts()).toHaveLength(2), 10_000);
    expect(holder('T7001')).toBeNull();
    const status = await runner('workers', 'status');
    expect(status.body.data.held, status.label).toMatchObject([{ taskId: 'T7001' }]);

    await endWorker();
    expect(await tick()).toMatchObject({ kind: 'stuck', taskId: 'T7002' });
    expect(starts()).toHaveLength(2);
    await runner('workers', 'retry', 'T7001');
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7001' });
    expect((await open())[0]).toMatchObject({ taskId: 'T7001', attempt: 2 });
  }, 180_000);

  it.each([
    'a subfolder',
    'a linked worktree',
  ])('means the project, not the folder, from %s', async (where) => {
    const folder = where === 'a subfolder' ? join(root, 'docs/deep') : join(root, 'home/linked');
    if (where === 'a subfolder') mkdirSync(folder, { recursive: true });
    else
      expect(
        spawnSync('git', ['worktree', 'add', '-q', folder, '-b', 'linked'], { cwd: root }).status,
      ).toBe(0);
    const there = (...args: string[]) =>
      run(
        [
          '/bin/sh',
          '-c',
          'cd "$0" && exec "$@"',
          folder,
          process.execPath,
          CLI,
          'sentient',
          ...args,
          '--json',
        ],
        nobody(),
      );
    const set = await there(
      'workers',
      'on',
      '--adapter',
      'claude-code',
      '--limit',
      '1',
      '--max-usd',
      '1',
      '--all',
    );
    expect(set.code, set.label).toBe(0);
    expect((await runner('workers', 'status')).body.data.runner).toEqual(set.body.data.runner);
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7001' });
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    await endWorker();
    await tick();
    const seen = await there('workers', 'status');
    expect(seen.body.data.held, seen.label).toMatchObject([{ taskId: 'T7001' }]);
    // Setting it anew from there forgets no hold.
    await there(
      'workers',
      'on',
      '--adapter',
      'claude-code',
      '--limit',
      '1',
      '--max-usd',
      '1',
      '--all',
    );
    await there('tick');
    expect(starts()).toHaveLength(1);
    await there('workers', 'retry', 'T7001');
    expect((await runner('workers', 'status')).body.data.held).toEqual([]);
    const off = await there('workers', 'off');
    expect(off.code, off.label).toBe(0);
    expect((await runner('workers', 'status')).body.data.runner).toBeNull();
    expect(await tick()).toMatchObject({ kind: 'off' });
    expect(starts()).toHaveLength(1);
    expect(existsSync(join(folder, '.cleo/sentient-state.json'))).toBe(false);
  }, 180_000);

  it('looks past a leftover .cleo of a subfolder that is no project', async () => {
    const sub = join(root, 'sub');
    mkdirSync(join(sub, '.cleo'), { recursive: true });
    writeFileSync(join(sub, '.cleo/sentient-state.json'), '{"killSwitch":true}');
    await on(1);
    const off = await run(
      ['/bin/sh', '-c', 'cd "$0" && exec "$@"', sub, process.execPath, CLI].concat([
        'sentient',
        'workers',
        'off',
        '--json',
      ]),
      nobody(),
    );
    expect(off.code, off.label).toBe(0);
    expect(off.body.data.projectRoot).toBe(root);
    expect(await tick()).toMatchObject({ kind: 'off' });
    expect(starts()).toEqual([]);
  }, 120_000);

  it('refuses when CLEO_DIR or CLEO_ROOT name another project than --project', async () => {
    const other = join(root, 'home/other');
    mkdirSync(join(other, '.cleo'), { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: other }).status).toBe(0);
    await on(1);
    for (const pin of [{ CLEO_DIR: join(other, '.cleo') }, { CLEO_ROOT: other }])
      for (const verb of ['off', 'status']) {
        const answer = await run(
          [process.execPath, CLI, 'sentient', 'workers', verb, '--project', root, '--json'],
          { ...nobody(), ...pin },
        );
        expect(answer.code, answer.label).not.toBe(0);
        expect(answer.label).toContain('Two projects are named');
        expect(answer.label).toContain(other);
      }
    expect(existsSync(join(other, '.cleo/sentient-state.json'))).toBe(false);
    expect((await runner('workers', 'status')).body.data.runner).toMatchObject({ limit: 1 });
  }, 120_000);

  it('refuses a folder outside every project, and names it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'cleo-no-project-'));
    try {
      const env = { ...nobody(), CLEO_ROOT: undefined, CLEO_DIR: undefined };
      for (const verb of ['off', 'status']) {
        const answer = await run(
          [process.execPath, CLI, 'sentient', 'workers', verb, '--project', folder, '--json'],
          env,
        );
        expect(answer.code, answer.label).not.toBe(0);
        expect(answer.label).toContain(`${folder} belongs to no CLEO project`);
      }
    } finally {
      rmSync(folder, { recursive: true });
    }
  }, 60_000);

  it('leaves a task alone that another session left with its claim', async () => {
    await crash('ses_20260101000000_c4a500', 'T7000');
    query(
      "UPDATE tasks_tasks SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = 'T7000' RETURNING id",
    );
    await on(3);
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7001' });
    expect(await tick()).toMatchObject({ kind: 'no-task' });
    expect(holder('T7000')).toBe('ses_20260101000000_c4a500');
  }, 120_000);

  it('starts only tasks of the epic it was given', async () => {
    const accessor = await addTask('T7010');
    const epic = (await accessor.loadSingleTask('T7010')) as Task;
    await accessor.upsertSingleTask({ ...epic, type: 'epic' });
    await task('T7011');
    const child = (await accessor.loadSingleTask('T7011')) as Task;
    await accessor.upsertSingleTask({ ...child, parentId: 'T7010' });
    expect(await on(3, '--epic', 'T7010')).toContain('epic T7010, 0 of at most 3');
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7011' });
    // T7001 is ready and older, but lies outside.
    expect(await tick()).toMatchObject({ kind: 'no-task' });
  }, 120_000);

  it('starts a dependent task once, after the first is done', async () => {
    await task('T7002', ['T7001']);
    await on(2);
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7001' });
    expect(await tick()).toMatchObject({ kind: 'no-task' });
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 10_000);
    const accessor = await getTaskAccessor(root);
    const done = (await accessor.loadSingleTask('T7001')) as Task;
    await accessor.upsertSingleTask({ ...done, status: 'done', claim: undefined });
    await endWorker();
    expect(await tick()).toMatchObject({ kind: 'started', taskId: 'T7002' });
    expect(await tick()).toMatchObject({ kind: 'no-task' });
    await vi.waitFor(() => expect(starts()).toHaveLength(2), 10_000);
  }, 180_000);

  it.each([
    0, 5, 20, 60,
  ])('gives one start and one holder when the runner is killed %i ms after the record', async (delay) => {
    await on(1);
    const home = join(root, 'home');
    const killed = spawnGroup(process.execPath, [CLI, 'sentient', 'tick'], {
      cwd: root,
      env: {
        ...nobody(),
        HOME: home,
        CLEO_HOME: home,
        CLEO_WARM: '0',
        CLEO_NATIVE: '0',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_DAEMON_DISABLE: '1',
      },
      stdio: 'ignore',
    });
    const gone = new Promise((resolve) => killed.once('exit', resolve));
    await vi.waitFor(() => expect(query('SELECT id FROM tasks_agent_instances')).toHaveLength(1), {
      timeout: 60_000,
      interval: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, delay));
    killed.kill('SIGKILL');
    await gone;

    // Its locks count as left behind after a minute; here that minute is over.
    const old = new Date(Date.now() - 120_000);
    for (const name of readdirSync(join(root, '.cleo')).filter((file) => file.endsWith('.lock')))
      utimesSync(join(root, '.cleo', name), old, old);

    // The next turns finish that start, or take it back and wait before they try again.
    await vi.waitFor(async () => {
      await tick();
      expect(
        starts().length + (await records()).filter((r) => r.stoppedAt !== null).length,
      ).toBeGreaterThan(0);
    }, 90_000);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(starts().length).toBeLessThanOrEqual(1);
    const running = await open();
    expect(running).toHaveLength(starts().length);
    expect(holder('T7001')).toBe(running[0]?.sessionId ?? null);
  }, 180_000);
});
