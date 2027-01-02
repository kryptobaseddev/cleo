/**
 * Thin CLI handler tests for `cleo doctor workers` (T15780).
 *
 * Core's `inspectCrashWorkers` and the Orca adapter are mocked so this verifies
 * CLI flag forwarding, lazy loading, and LAFS envelope output deterministically.
 *
 * @task T15780
 */

import type { CrashWorkersReport } from '@cleocode/contracts/crash-workers.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({ inspectCrashWorkers: vi.fn() }));
const paths = vi.hoisted(() => ({
  getProjectRoot: vi.fn(() => '/worktree/T15780'),
  resolveCleoDir: vi.fn(() => '/repo/.cleo'),
  resolveStoreOwnerRoot: vi.fn(() => '/repo'),
}));
const orca = vi.hoisted(() => ({ activeWorkers: vi.fn() }));
const renderers = vi.hoisted(() => ({ cliOutput: vi.fn() }));

vi.mock('@cleocode/core/sessions/crash-workers.js', () => core);
vi.mock('@cleocode/core/paths.js', () => paths);
vi.mock('@cleocode/adapters/orca-execution', () => ({
  OrcaExecutionBackend: class {
    activeWorkers = orca.activeWorkers;
  },
}));
vi.mock('../../renderers/index.js', () => renderers);

import { doctorWorkersCommand } from '../doctor-workers.js';

type Run = (ctx: { args: Record<string, unknown> }) => Promise<void>;
const run = (args: Record<string, unknown> = {}) =>
  (doctorWorkersCommand as unknown as { run: Run }).run({ args });

function sampleReport(overrides: Partial<CrashWorkersReport> = {}): CrashWorkersReport {
  return {
    authority: 'read-only',
    scope: 'in-flight-at-unclean-stop',
    coverage: 'complete',
    gaps: [],
    lastUncleanStop: {
      detected: true,
      at: '2026-12-25T15:56:00.000Z',
      source: 'host-reboot',
      sessionId: null,
      detail: 'host rebooted with 3 open worker record(s)',
    },
    summary: {
      total: 3,
      done: 0,
      failed: 1,
      lost: 2,
      unknown: 0,
      pushedWithoutReport: 1,
      failureKinds: { usage_limit: 1 },
    },
    workers: [],
    ...overrides,
  };
}

beforeEach(() => {
  process.exitCode = undefined;
  paths.getProjectRoot.mockReturnValue('/worktree/T15780');
  paths.resolveStoreOwnerRoot.mockReturnValue('/repo');
});

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});

describe('cleo doctor workers', () => {
  it('runs read-only crash-worker inspection on the store owner root and emits summary message', async () => {
    const report = sampleReport();
    core.inspectCrashWorkers.mockResolvedValue(report);

    await run({});

    expect(paths.resolveStoreOwnerRoot).toHaveBeenCalledWith('/worktree/T15780');
    expect(core.inspectCrashWorkers).toHaveBeenCalledWith(
      '/repo',
      expect.objectContaining({
        all: false,
        skipOrca: false,
        skipGit: false,
        readOrcaActiveWorkers: expect.any(Function),
      }),
    );
    const passed = core.inspectCrashWorkers.mock.calls[0]?.[1] as {
      readOrcaActiveWorkers: (root: string) => Promise<unknown>;
    };
    orca.activeWorkers.mockResolvedValue('orca-unavailable');
    await expect(passed.readOrcaActiveWorkers('/repo')).resolves.toBe('orca-unavailable');
    expect(orca.activeWorkers).toHaveBeenCalledExactlyOnceWith('/repo');

    expect(renderers.cliOutput).toHaveBeenCalledWith(
      report,
      expect.objectContaining({
        command: 'doctor',
        operation: 'doctor.workers.run',
        message:
          '3 worker(s): 0 done, 1 failed, 2 lost, 0 unknown, 1 pushed without reporting (coverage: complete).',
      }),
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('forwards --all, --skip-orca, and --skip-git without instantiating Orca', async () => {
    const report = sampleReport({
      scope: 'all',
      summary: {
        total: 1,
        done: 1,
        failed: 0,
        lost: 0,
        unknown: 0,
        pushedWithoutReport: 0,
        failureKinds: {},
      },
    });
    core.inspectCrashWorkers.mockResolvedValue(report);

    await run({ all: true, 'skip-orca': true, 'skip-git': true });

    expect(core.inspectCrashWorkers).toHaveBeenCalledWith('/repo', {
      all: true,
      skipOrca: true,
      skipGit: true,
      readOrcaActiveWorkers: undefined,
    });
    expect(orca.activeWorkers).not.toHaveBeenCalled();
    expect(renderers.cliOutput).toHaveBeenCalledWith(
      report,
      expect.objectContaining({
        message: '1 worker(s): 1 done, 0 failed, 0 lost, 0 unknown (coverage: complete).',
      }),
    );
  });
});
