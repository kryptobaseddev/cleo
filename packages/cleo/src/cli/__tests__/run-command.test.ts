/**
 * `cleo run` CLI surface (T12979): flags after `--` belong to the child, and
 * the runner's exit code mirrors the child's outcome. `--passthrough` (#1777
 * R7) leaves stdout to the child and reports only on stderr. The heap and
 * worker plan is reported (T13122).
 *
 * @task T12979
 * @task T13122
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admissionCapacityBytes,
  admissionDir,
  GIB,
  type LedgerEntry,
  LIGHT_TREE_CEILING_BYTES,
  planRunFootprint,
} from '@cleocode/core/resources/admission-ledger.js';
import { writeRunJob } from '@cleocode/core/resources/run-admission.js';
import type {
  RunGovernedOptions,
  RunGovernedResult,
} from '@cleocode/core/resources/run-governed.js';
import { runCommand as runCitty } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Never spawn a real command from this file, even if the refusal regresses.
const runGoverned = vi.hoisted(() =>
  vi.fn<(opts: RunGovernedOptions) => Promise<RunGovernedResult>>(),
);
vi.mock('@cleocode/core/resources/run-governed.js', () => ({ runGoverned }));

import { GovernedRunInTestRunnerError } from '@cleocode/core/tasks/tool-runner-guard.js';
import { runCommand, runExitCode } from '../commands/run.js';
import { extractIdempotencyKeyArg } from '../idempotency-context.js';

describe('cleo run argv', () => {
  it('leaves --idempotency-key after -- to the child command', () => {
    const r = extractIdempotencyKeyArg(['run', '--', 'tool', '--idempotency-key', 'k1']);
    expect(r.idempotencyKey).toBeUndefined();
    expect(r.argv).toEqual(['run', '--', 'tool', '--idempotency-key', 'k1']);
  });

  it('still reads a cleo --idempotency-key before --', () => {
    const r = extractIdempotencyKeyArg(['add', '--idempotency-key', 'k2', 'x']);
    expect(r.idempotencyKey).toBe('k2');
    expect(r.argv).toEqual(['add', 'x']);
  });
});

describe('runExitCode', () => {
  it('mirrors the child: code, 128+signal, 127 when it could not start', () => {
    expect(runExitCode({ exitCode: 0, signal: null, spawnError: null })).toBe(0);
    expect(runExitCode({ exitCode: 3, signal: null, spawnError: null })).toBe(3);
    expect(runExitCode({ exitCode: null, signal: 'SIGTERM', spawnError: null })).toBe(143);
    expect(runExitCode({ exitCode: null, signal: 'SIGKILL', spawnError: null })).toBe(137);
    expect(runExitCode({ exitCode: null, signal: null, spawnError: 'ENOENT' })).toBe(127);
  });
});

describe('cleo run refuses watchers (#1777 round 6)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    runGoverned.mockReset();
  });

  it.each([
    [['turbo', 'run', 'dev']],
    [['pnpm', 'dev']],
    [['vitest', '--ui']],
    [['nx', 'run', 'app:serve']],
  ])('%j exits E_VALIDATION (6) without admission', async (argv) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const run = runCommand.run as (ctx: {
      args: Record<string, unknown>;
      rawArgs: string[];
    }) => Promise<void>;
    await expect(run({ args: { wait: false }, rawArgs: ['--', ...argv] })).rejects.toThrow(
      'exit 6',
    );
    expect(exit).toHaveBeenCalledWith(6);
    expect(runGoverned).not.toHaveBeenCalled();
  });
});

type RunCtx = { args: Record<string, unknown>; rawArgs: string[] };
const invoke = (args: Record<string, unknown>, argv: readonly string[]): Promise<void> =>
  (runCommand.run as (ctx: RunCtx) => Promise<void>)({
    args: { wait: false, ...args },
    rawArgs: ['--', ...argv],
  });

function exited(
  over: Partial<Extract<RunGovernedResult, { kind: 'exited' }>> = {},
): RunGovernedResult {
  return {
    kind: 'exited',
    class: 'test-run',
    command: 'npx vitest run',
    exitCode: 0,
    signal: null,
    spawnError: null,
    durationMs: 5,
    waitedMs: 0,
    pausedMs: 0,
    pauses: 0,
    slot: 0,
    ungoverned: null,
    runnerSignal: null,
    queued: false,
    ...over,
  };
}

/**
 * Every variable the heavy-tool plan reads (T13122), blanked so a developer's
 * shell profile cannot turn a quiet run into a clamp warning.
 */
const PLAN_INPUTS = [
  'NODE_OPTIONS',
  'VITEST_MAX_WORKERS',
  'JEST_MAX_WORKERS',
  'RUST_TEST_THREADS',
  'CARGO_BUILD_JOBS',
  'GOMAXPROCS',
  'PYTEST_XDIST_AUTO_NUM_WORKERS',
  'npm_config_workspace_concurrency',
  'pnpm_config_workspace_concurrency',
  'MAKEFLAGS',
  'CLEO_HEAVY_HEAP_MB',
  'CLEO_HEAVY_WORKERS',
  'CLEO_HEAVY_WORKSPACE_CONCURRENCY',
] as const;

describe('cleo run --passthrough (#1777 R7)', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    for (const name of PLAN_INPUTS) vi.stubEnv(name, '');
    out = [];
    err = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runGoverned.mockReset();
  });

  const argv = ['npx', 'vitest', 'run', 'a.test.ts'];
  const opts = (): RunGovernedOptions => runGoverned.mock.calls[0]?.[0] as RunGovernedOptions;

  it.each([
    ['status'],
    ['--json', 'status'],
    ['status', '--json'],
  ])('run %s reports reservations, samples and priority order without exposing command data', async (...rawArgs) => {
    const home = mkdtempSync(join(tmpdir(), 'cleo-run-status-'));
    vi.stubEnv('CLEO_HOME', home);
    try {
      const now = Date.now();
      const job: LedgerEntry = {
        id: 'routine',
        nonce: 'private-token',
        pid: 50001,
        host: 'h',
        startedAt: null,
        label: 'run:test-run',
        command: 'private-command',
        cwd: '/private-dir',
        footprintBytes: 24 * GIB,
        state: 'waiting',
        enqueuedAtMs: now - 100,
        admittedAtMs: null,
        heartbeatAtMs: now,
        toolGroups: [],
      };
      const entries: LedgerEntry[] = [
        job,
        {
          ...job,
          id: 'holder',
          pid: process.pid,
          state: 'admitted',
          admittedAtMs: now,
          chargedBytes: GIB,
          measuredPeakBytes: 0.8 * GIB,
        },
        { ...job, id: 'urgent', pid: 50002, priority: 'urgent', enqueuedAtMs: now },
      ];
      mkdirSync(admissionDir(), { recursive: true });
      writeFileSync(join(admissionDir(), 'ledger.json'), JSON.stringify({ entries }));
      writeRunJob({
        id: 'running',
        pid: process.pid,
        runnerStart: null,
        childPid: null,
        childStart: null,
        class: 'test-run',
        command: job.command,
        cwd: home,
        startedAtMs: now,
        sessionId: null,
        pausedAtMs: null,
        pausable: false,
        heartbeatAtMs: now,
        measuredRssBytes: 0.6 * GIB,
      });
      await runCitty(runCommand, { rawArgs });
      expect(runGoverned).not.toHaveBeenCalled();
      expect(JSON.parse(out.join(''))).toMatchObject({
        success: true,
        data: {
          jobs: [
            {
              id: 'routine',
              queuePosition: 2,
              reservedBytes: 0,
              requestedBytes: 24 * GIB,
              measuredRssBytes: null,
            },
            {
              id: 'holder',
              queuePosition: null,
              reservedBytes: GIB,
              burstReserveBytes: Math.ceil(
                (Math.min(24 * GIB, admissionCapacityBytes()) - GIB) / 2,
              ),
              measuredPeakBytes: 0.8 * GIB,
              measuredRssBytes: 0.6 * GIB,
            },
            { id: 'urgent', queuePosition: 1, reservedBytes: 0 },
          ],
        },
      });
      expect(out.join('')).not.toContain('private-');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects a bare command other than status with the missing -- validation error', async () => {
    await expect(runCitty(runCommand, { rawArgs: ['vitest'] })).rejects.toThrow('exit 6');
    expect(JSON.parse(out.join(''))).toMatchObject({
      success: false,
      error: { codeName: 'E_VALIDATION', message: 'cleo run needs a command after --' },
    });
    expect(runGoverned).not.toHaveBeenCalled();
  });

  it('keeps status after -- as the child command', async () => {
    runGoverned.mockResolvedValue(exited());
    await runCitty(runCommand, { rawArgs: ['--', 'status'] });
    expect(opts().argv).toEqual(['status']);
  });

  it('bounds a registered remote waiter locally and leaves the remote payload unchanged', async () => {
    const runner = 'scripts/hel1/run';
    vi.stubEnv('CLEO_REMOTE_RUNNER', join(process.cwd(), runner));
    const argv = [
      runner,
      '--host',
      'hel1',
      '--id',
      'build-42',
      '--sha',
      '0123456789abcdef',
      '--mem',
      '16',
      '--overlay',
      'next.config.ts',
      '--cmd',
      'cleo run --class full-build -- pnpm run build',
      '--wait',
    ];
    runGoverned.mockResolvedValue(exited());
    await invoke({}, argv);
    expect(opts()).toMatchObject({
      argv,
      cls: 'light',
      footprintBytes: GIB,
      treeCeilingBytes: LIGHT_TREE_CEILING_BYTES,
    });
    const measured = planRunFootprint(
      'light',
      argv,
      process.env,
      64,
      undefined,
      undefined,
      process.cwd(),
      undefined,
      {
        commandPeak: () => 1024,
      },
    );
    expect(measured.footprintBytes).toBe(256 * 1024 ** 2);
  });

  it('keeps an unregistered runner on the ordinary admission path', async () => {
    vi.stubEnv('CLEO_REMOTE_RUNNER', undefined);
    runGoverned.mockResolvedValue(exited());
    await invoke({}, ['scripts/hel1/run', '--host', 'hel1', '--wait']);
    expect(opts().cls).toBe('scoped-build');
  });

  it.each([
    [['scripts/hel1/run', '--host', 'hel1']],
    [['scripts/hel1/run', '--host', 'localhost', '--wait']],
    [['scripts/hel1/run', '--', '--host', 'hel1', '--wait']],
    [['scripts/hel1/run', '--cmd', '--wait', '--host', 'hel1']],
    [['scripts/hel1/run', '--overlay', '--wait', '--host', 'hel1']],
    [['scripts/hel1/run', '--host', 'local', '--host', 'hel1', '--wait']],
    [['other/scripts/hel1/run', '--host', 'hel1', '--wait']],
  ])('does not infer a remote waiter for %j', async (argv) => {
    vi.stubEnv('CLEO_REMOTE_RUNNER', join(process.cwd(), 'scripts/hel1/run'));
    runGoverned.mockResolvedValue(exited());
    await invoke({}, argv);
    expect(opts().cls).toBe('scoped-build');
  });

  it.each([
    [['scripts/hel1/run', '--host', 'hel1', '--wait']],
    [['pnpm', 'run', 'build', '--host', 'hel1', '--wait']],
  ])('never downgrades an explicit full-build for %j', async (argv) => {
    vi.stubEnv('CLEO_REMOTE_RUNNER', join(process.cwd(), 'scripts/hel1/run'));
    runGoverned.mockResolvedValue(exited());
    await invoke({ class: 'full-build' }, argv);
    expect(opts().cls).toBe('full-build');
  });

  it('success: the child gets the stdio, and cleo run writes nothing at all', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ passthrough: true }, argv);
    expect(opts()).toMatchObject({ passthrough: true, foreground: false, argv });
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });

  it.each([
    { throws: false, wait: true },
    { throws: true, wait: true },
    { throws: false, wait: false },
  ])('a push reserves only light memory and always queues its hook (throws: $throws, outer wait: $wait)', async ({
    throws,
    wait,
  }) => {
    const project = mkdtempSync(join(tmpdir(), 'cleo-push-cli-'));
    let temporary = '';
    try {
      execFileSync('git', ['init', '-q', project]);
      writeFileSync(join(project, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });
      runGoverned.mockImplementation(async (options) => {
        const config = options.argv.find((word) => word.startsWith('core.hooksPath='));
        if (config === undefined) throw new Error('missing isolated hook');
        temporary = config.slice('core.hooksPath='.length);
        expect(options.footprintBytes).toBe(1024 ** 3);
        expect(options.hookKey).toBeUndefined();
        expect(readFileSync(join(temporary, 'pre-push'), 'utf8')).toContain(
          `'run' '--wait' '--timeout' '${wait ? '17' : '1800'}' '--urgent' '--passthrough'`,
        );
        if (throws) throw new Error('spawn failed');
        return exited({ class: 'scoped-build' });
      });
      const result = invoke(
        {
          class: 'build',
          wait,
          ...(wait ? { timeout: '17' } : {}),
          urgent: true,
          passthrough: true,
        },
        ['git', '-C', project, 'push'],
      );
      if (throws) await expect(result).rejects.toThrow('exit 1');
      else await result;
      expect(temporary).not.toBe('');
      expect(existsSync(temporary)).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('--no-pause asks runGoverned for a run that is never paused; the default does not (T14075)', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ passthrough: true, pause: false }, argv);
    expect(opts()).toMatchObject({ noPause: true });
    runGoverned.mockClear();
    await invoke({ passthrough: true }, argv);
    expect(opts().noPause).toBeUndefined();
  });

  it('interrupted while queued: E_RUN_INTERRUPTED on stderr, exit 128 + the signal (T13681)', async () => {
    runGoverned.mockResolvedValue({
      kind: 'interrupted',
      signal: 'SIGTERM',
      waitedMs: 780_000,
      class: 'test-run',
      command: 'npx vitest run',
    });
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow('exit 143');
    expect(out).toEqual([]);
    expect(err.join('')).toContain('E_RUN_INTERRUPTED');
    expect(err.join('')).toContain('interrupted by SIGTERM while waiting in the queue');
  });

  it.each([
    [{ exitCode: 3 }, 3, 'E_COMMAND_FAILED: command exited with 3'],
    [
      { exitCode: null, signal: 'SIGTERM' as const },
      143,
      'E_COMMAND_FAILED: command killed by SIGTERM',
    ],
  ])('a failed child (%j): its code passes through, one stderr line, nothing on stdout', async (over, code, line) => {
    runGoverned.mockResolvedValue(exited(over));
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow(`exit ${code}`);
    expect(out).toEqual([]);
    expect(err).toEqual([`[cleo run] ${line}\n`]);
  });

  it('a command that could not start exits 127 with its envelope on stderr', async () => {
    runGoverned.mockResolvedValue(exited({ exitCode: null, spawnError: 'spawn nope ENOENT' }));
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow('exit 127');
    expect(out).toEqual([]);
    expect(err.join('')).toContain('E_COMMAND_FAILED');
    expect(err.join('')).toContain('spawn nope ENOENT');
  });

  it('a deferral exits 75 with its details on stderr and nothing on stdout', async () => {
    runGoverned.mockResolvedValue({
      kind: 'deferred',
      reason: 'no slot free',
      details: {
        class: 'test-run',
        reason: 'no slot free',
        retryAfterMs: 1000,
        queuePosition: null,
        pressure: { state: 'ok', score: 0, reason: 'ok', memAvailableBytes: null },
        running: [],
      },
      alternatives: [{ action: 'retry', command: 'cleo run -- npx vitest run a.test.ts' }],
      fix: 'Continue other work, or re-run with --wait to queue.',
    });
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow('exit 75');
    expect(out).toEqual([]);
    expect(err.join('')).toContain('E_RESOURCE_DEFERRED');
    expect(err.join('')).toContain('no slot free');
  });

  it('a runner error goes to stderr (exit 1), never into the child stdout (R8-2)', async () => {
    runGoverned.mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied, rmdir '/home/run/jobs/x.json'"), {
        code: 'EACCES',
      }),
    );
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow('exit 1');
    expect(out).toEqual([]);
    expect(err.join('')).toContain('cleo run failed: EACCES');
  });

  it('invalid input goes to stderr too', async () => {
    await expect(invoke({ passthrough: true }, [])).rejects.toThrow('exit 6');
    expect(out).toEqual([]);
    expect(err.join('')).toContain('cleo run needs a command after --');
    expect(runGoverned).not.toHaveBeenCalled();
  });

  it('stays quiet: progress (info) notices are dropped, warnings are printed', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ passthrough: true }, argv);
    opts().notice?.('admitted after 3s in the test-run queue', 'info');
    opts().notice?.('paused: machine at backoff', 'warn');
    expect(err).toEqual(['[cleo run] paused: machine at backoff\n']);
  });

  // #1777 R7 narrowed by T13681: a run that waited in the queue says so, twice;
  // one admitted at once stays byte-silent (the test above and the success test).
  it('a queued run prints its admission and, on success, one exited line (T13681)', async () => {
    runGoverned.mockImplementation(async (o: RunGovernedOptions) => {
      o.notice?.('admitted after 5s in the queue', 'warn');
      return exited({ waitedMs: 5_000, durationMs: 3_000, queued: true });
    });
    await invoke({ passthrough: true, wait: true }, argv);
    expect(out).toEqual([]);
    expect(err).toEqual([
      '[cleo run] admitted after 5s in the queue\n',
      '[cleo run] exited 0 after 3s\n',
    ]);
  });

  it('a slow-setup run that never queued prints neither line, whatever its waitedMs (T13681)', async () => {
    runGoverned.mockResolvedValue(exited({ waitedMs: 4_000, durationMs: 3_000, queued: false }));
    await invoke({ passthrough: true, wait: true }, argv);
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });

  it('T13122: an inherited heap above the budget is clamped, and that warning shows under --passthrough', async () => {
    vi.stubEnv('NODE_OPTIONS', '--enable-source-maps --max-old-space-size=999999');
    runGoverned.mockResolvedValue(exited());
    await invoke({ passthrough: true }, argv);
    const childHeap = /--max-old-space-size=(\d+)/.exec(opts().env.NODE_OPTIONS ?? '')?.[1];
    expect(Number(childHeap)).toBeLessThan(999999);
    expect(opts().env.NODE_OPTIONS).toMatch(/^--enable-source-maps --max-old-space-size=\d+$/);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^\[cleo run\] planned resources: heap \d+ MiB .*clamped NODE_OPTIONS/);
  });

  it('T13122: the envelope names the heap and worker plan the child got', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({}, argv);
    const envelope = JSON.parse(out.join('')) as {
      data: { resources: { heapMb: number; workers: number; heapSource: string } };
    };
    expect(envelope.data.resources.heapSource).toBe('default');
    expect(opts().env.NODE_OPTIONS).toBe(`--max-old-space-size=${envelope.data.resources.heapMb}`);
    expect(opts().env.VITEST_MAX_WORKERS).toBe(String(envelope.data.resources.workers));
    // Both spellings, whatever the launcher (an npx-run script may call pnpm -r).
    expect(opts().env.pnpm_config_workspace_concurrency).toBe('1');
    expect(opts().env.npm_config_workspace_concurrency).toBe('1');
    expect(err[0]).toMatch(/^\[cleo run\] planned resources: heap \d+ MiB \(CLEO default\)/);
  });

  it('T13367: a two-file biome check, even under --class build, asks the ledger for 1 GiB and says why', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ class: 'build' }, ['pnpm', 'biome', 'check', 'a.ts', 'b.ts']);
    expect(opts()).toMatchObject({
      cls: 'scoped-build',
      footprintBytes: 1024 ** 3,
      footprintReason: 'biome check on 2 named paths',
    });
    expect(opts().env.NODE_OPTIONS).toBe(process.env.NODE_OPTIONS);
    expect(err).toContain('[cleo run] charged footprint: 1.0 GiB: biome check on 2 named paths\n');
  });

  it('T14090: node <corepack pnpm.cjs> install carries the install resources plan, never "runs no heavy tool"', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ class: 'install' }, [
      'node',
      '/Users/u/.cache/node/corepack/v1/pnpm/10.34.5/bin/pnpm.cjs',
      'install',
      '--frozen-lockfile',
    ]);
    expect(opts().footprintReason).not.toMatch(/runs no heavy tool/);
    expect(err.join('')).toMatch(/planned resources: /);
    expect(err.join('')).not.toMatch(/runs no heavy tool/);
    const envelope = JSON.parse(out.join('')) as { data?: { resources?: unknown } };
    expect(envelope.data?.resources).toBeDefined();
  });

  it('without --passthrough every notice is printed', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({}, argv);
    opts().notice?.('admitted after 3s in the test-run queue', 'info');
    expect(err).toContain('[cleo run] admitted after 3s in the test-run queue\n');
    expect(opts()).toMatchObject({ passthrough: false, foreground: false });
  });

  describe('a terminal on stdin', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    beforeEach(() => {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    });
    afterEach(() => {
      if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
      else Reflect.deleteProperty(process.stdin, 'isTTY');
    });

    it('--passthrough keeps the child in the foreground group (spawned detached: false)', async () => {
      runGoverned.mockResolvedValue(exited());
      await invoke({ passthrough: true }, argv);
      expect(opts()).toMatchObject({ passthrough: true, foreground: true });
    });

    it('without --passthrough the layout is unchanged', async () => {
      runGoverned.mockResolvedValue(exited());
      await invoke({}, argv);
      expect(opts()).toMatchObject({ foreground: false });
    });
  });
});

describe('an explicit --class asserts a bounded job (#1777 R7-2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    runGoverned.mockReset();
  });

  it('skips the watcher refusal', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    runGoverned.mockResolvedValue(exited({ class: 'scoped-build' }));
    await invoke({ class: 'build' }, ['pnpm', 'dev']);
    expect(runGoverned).toHaveBeenCalledTimes(1);
    expect(runGoverned.mock.calls[0]?.[0]).toMatchObject({
      cls: 'scoped-build',
      argv: ['pnpm', 'dev'],
    });
  });
});

describe('cleo run refuses accidental whole-suite runs (T13236)', () => {
  let err: string[];
  beforeEach(() => {
    for (const name of PLAN_INPUTS) vi.stubEnv(name, '');
    err = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runGoverned.mockReset();
  });

  it.each([
    [['pnpm', 'exec', 'vitest', 'run']],
    [['npx', 'vitest', 'run', '--reporter', 'json']],
    [['pnpm', 'exec', 'vitest', 'run', '']],
    [['pnpm', 'exec', 'vitest', 'run', '.']],
    // This package's (and the root's) `test` script is a vitest run.
    [['pnpm', 'test']],
  ])('%j (an empty file list) exits 6 naming the remedy, without admission', async (argv) => {
    await expect(invoke({ passthrough: true }, argv)).rejects.toThrow('exit 6');
    expect(runGoverned).not.toHaveBeenCalled();
    const text = err.join('');
    expect(text).toContain('would run the whole suite');
    expect(text).toContain('--whole-suite');
  });

  it('--whole-suite lets a deliberate whole-suite run through', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({ 'whole-suite': true }, ['pnpm', 'exec', 'vitest', 'run']);
    expect(runGoverned).toHaveBeenCalledTimes(1);
  });

  it('a run that names a file is not refused', async () => {
    runGoverned.mockResolvedValue(exited());
    await invoke({}, ['pnpm', 'exec', 'vitest', 'run', 'src/a.test.ts']);
    expect(runGoverned).toHaveBeenCalledTimes(1);
  });

  it('inside a test runner the governed runner refusal exits 8 with its code on stderr', async () => {
    runGoverned.mockRejectedValue(
      new GovernedRunInTestRunnerError('npx vitest run a.test.ts', 'VITEST'),
    );
    await expect(
      invoke({ passthrough: true }, ['npx', 'vitest', 'run', 'a.test.ts']),
    ).rejects.toThrow('exit 8');
    expect(err.join('')).toContain('E_RUN_SPAWN_IN_TEST_RUNNER');
  });
});
