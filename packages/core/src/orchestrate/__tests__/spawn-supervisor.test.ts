/**
 * Integration tests for the orchestrate-spawn timeout supervisor + auto-cleanup
 * pipeline (T9545, Saga T10176, Decision D010).
 *
 * Covers:
 * - {@link orchestrateSpawn} happy path — completes under
 *   {@link SPAWN_BUDGET_MS} and returns a success envelope.
 * - {@link orchestrateSpawn} timeout path — when an internal step hangs past
 *   the budget, the function returns `E_TIMEOUT` AND invokes the cleanup pass
 *   so no orphan worktree is left behind.
 *
 * @task T9545
 * @saga T10176
 */

import { ISOLATION_ENV_KEYS } from '@cleocode/contracts/branch-lock.js';
import type { EngineResult } from '@cleocode/contracts/engine-result.js';
import type { OrchestrateSpawnResult } from '@cleocode/contracts/operations/orchestrate.js';
import type { Task } from '@cleocode/contracts/task.js';
import type { DisposeOwnedWorktreeOptions, disposeOwnedWorktree } from '@cleocode/worktree';
import { describe, expect, it, vi } from 'vitest';
import { CleoError } from '../../errors.js';
import { buildSpawnPrompt } from '../../orchestration/spawn-prompt.js';
import { assertStoreNotRestoring } from '../../store/restore-marker.js';
import {
  E_WORKTREE_BUILD_SCHEMA,
  WorktreeBuildSchemaError,
} from '../../store/worktree-build-guard.js';
import { SPAWN_BUDGET_MS } from '../spawn-ops.js';
import type { WorkerRecord } from '../worker-records.js';

// ---------------------------------------------------------------------------
// Module-level mocks — must be declared before the import under test loads.
// ---------------------------------------------------------------------------

const destroyWorktreeMock = vi.fn();
const spawnWorktreeMock = vi.fn();
const validateSpawnReadinessMock = vi.fn();
const composeSpawnPayloadMock = vi.fn();
const getTaskAccessorMock = vi.fn();
const getActiveSessionMock = vi.fn();
const execFileSyncMock = vi.fn();
const execFileMock = vi.fn();
const existsSyncMock = vi.fn();
const acquireWorktreeTaskLockMock = vi.fn();
const releaseWorktreeTaskLockMock = vi.fn();
/**
 * T14483: the task lock's current token. The `disposeOwnedWorktree` stand-in
 * removes only while the caller's token still holds the lock, as the real one
 * does under the lock's mutex (covered in the worktree package).
 */
let currentLockToken: string | undefined;
const disposeOwnedWorktreeMock = vi.fn<typeof disposeOwnedWorktree>((opts) =>
  opts.lockToken === currentLockToken
    ? { outcome: 'removed', reason: 'removed', lockReleased: true }
    : {
        outcome: 'kept',
        reason: 'worktree kept: the lock is held by another token',
        lockReleased: false,
      },
);
const endSessionMock = vi.fn(async (..._args: unknown[]) => null);
const findOrcaWorkerMock = vi.fn<(taskId: string, cwd: string) => Promise<WorkerRecord | null>>(
  async () => null,
);

vi.mock('node:child_process', () => ({
  execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  // packages/worktree/src/git.ts imports both execFile and execFileSync;
  // mocking only execFileSync caused 'No "execFile" export' errors when
  // the worktree barrel was loaded via spawn-ops imports.
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    // spawn-ops.ts uses existsSync to gate runLintChangesets — the test
    // expects the script to "exist" so execFileSync is called.
    existsSync: (...args: unknown[]) => existsSyncMock(...args),
  };
});

vi.mock('@cleocode/worktree', async () => {
  const actual = await vi.importActual<typeof import('@cleocode/worktree')>('@cleocode/worktree');
  return {
    ...actual,
    destroyWorktree: (...args: unknown[]) => destroyWorktreeMock(...args),
    acquireWorktreeTaskLock: (...args: unknown[]) => acquireWorktreeTaskLockMock(...args),
    releaseWorktreeTaskLock: (...args: unknown[]) => releaseWorktreeTaskLockMock(...args),
    disposeOwnedWorktree: (opts: DisposeOwnedWorktreeOptions) => disposeOwnedWorktreeMock(opts),
  };
});

vi.mock('../../sentient/worktree-dispatch.js', () => ({
  spawnWorktree: (...args: unknown[]) => spawnWorktreeMock(...args),
}));

vi.mock('../../orchestration/validate-spawn.js', () => ({
  validateSpawnReadiness: (...args: unknown[]) => validateSpawnReadinessMock(...args),
}));

vi.mock('../../orchestration/spawn.js', () => ({
  composeSpawnPayload: (...args: unknown[]) => composeSpawnPayloadMock(...args),
}));

vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: (...args: unknown[]) => getTaskAccessorMock(...args),
}));

vi.mock('../../store/session-store.js', () => ({
  getActiveSession: (...args: unknown[]) => getActiveSessionMock(...args),
  resolveCurrentSession: (...args: unknown[]) => getActiveSessionMock(...args),
  // T12502: spawn claims the task for the child session (orchestrator hand-off
  // lookup) and ends a session it created for a refused spawn.
  resolveBoundSession: async () => null,
  endSession: (...args: unknown[]) => endSessionMock(...args),
}));

vi.mock('../../paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../paths.js')>('../../paths.js');
  return {
    ...actual,
    getProjectRoot: (root?: string) => root ?? '/tmp/cleo-spawn-test-root',
  };
});

// T14455 — both spawn entry points now read the stored Orca custody record
// (`findOrcaWorker`) before they provision anything. That read opens the
// project store, and this file's `existsSync` mock reports the vitest sandbox
// marker (`.cleo-test-sandbox`) absent unless a case arms it, so the
// worktree-build guard refuses the migration and spawn fails early. Custody
// refusal itself is covered end-to-end by orca-worker-custody.test.ts, where
// the record store is a real sandbox store; here it is a dependency to stub.
vi.mock('../worker-records.js', async () => {
  const actual =
    await vi.importActual<typeof import('../worker-records.js')>('../worker-records.js');
  return {
    ...actual,
    findOrcaWorker: (taskId: string, cwd: string) => findOrcaWorkerMock(taskId, cwd),
    // T16853: reads the same store for the task's earlier workers; worker-records.test.ts covers it.
    settleTaskWorkers: async () => undefined,
  };
});

vi.mock('../../logger.js', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// Avoid expensive composer/agents subsystem imports — they perform DB I/O
// that is irrelevant to the supervisor tests. The stub satisfies the
// `.close()` contract on the finally block in `composeSpawnForTask`.
vi.mock('../plan.js', () => ({
  openAgentRegistryDbForComposer: vi.fn(async () => ({ close: () => undefined })),
}));

// T14338: the agent-session lease samples the host before it admits. On macOS
// that sample runs `sysctl` through `execFile`, which the child_process mock
// above never calls back, so every spawn hung to the 180 s test timeout; and
// the mocked `existsSync` (true in the --resume cases) sent the lease reader
// to `readdir` a lease directory that only an earlier Linux spawn had made.
// Admission is not under test here: the lease takes its ungoverned outcome.
vi.mock('../../resources/governor.js', async () => {
  const actual = await vi.importActual<typeof import('../../resources/governor.js')>(
    '../../resources/governor.js',
  );
  return {
    ...actual,
    takeAgentSessionLease: async () => ({ lease: null, reused: false }),
    // T14490: orchestrateSpawnExecute takes its own agent-session slot directly
    // before the custody read. Admission is not under test — the slot is granted
    // so a store-refusal case reaches the catch it targets.
    governor: {
      tryAcquire: async () => ({
        deferred: false,
        class: 'agent-session',
        slot: 0,
        acquiredAtMs: Date.now(),
        release: async () => undefined,
      }),
    },
  };
});

// Imported AFTER the mocks so the orchestrate spawn binding uses them.
const { orchestrateSpawn, orchestrateSpawnExecute, runLintChangesets } = await import(
  '../spawn-ops.js'
);

// ---------------------------------------------------------------------------
// runLintChangesets — T10448 pre-spawn hygiene gate
// ---------------------------------------------------------------------------

describe('runLintChangesets — changeset hygiene gate (T10448)', () => {
  it('returns ok=true when the linter exits 0', () => {
    execFileSyncMock.mockReset();
    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValueOnce(true);
    execFileSyncMock.mockReturnValueOnce(
      'lint-changesets: 2 entry/entries validated successfully.\n',
    );

    const result = runLintChangesets('/tmp/cleo-spawn-test-root');
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(execFileSyncMock).toHaveBeenCalledWith(
      process.execPath,
      ['/tmp/cleo-spawn-test-root/scripts/lint-changesets.mjs'],
      {
        cwd: '/tmp/cleo-spawn-test-root',
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  });

  it('returns ok=false with stderr when the linter exits non-zero', () => {
    execFileSyncMock.mockReset();
    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValueOnce(true);
    const err = new Error('Command failed: node scripts/lint-changesets.mjs') as Error & {
      stderr?: string;
      stdout?: string;
      status?: number;
    };
    err.stderr = 'lint-changesets: FAIL — 1 of 3 entries rejected.\n';
    err.stdout = '';
    err.status = 1;
    execFileSyncMock.mockImplementationOnce(() => {
      throw err;
    });

    const result = runLintChangesets('/tmp/cleo-spawn-test-root');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('FAIL');
    expect(result.error).toContain('entries rejected');
  });

  it('returns ok=true when the script is absent (non-monorepo graceful degradation)', () => {
    execFileSyncMock.mockReset();
    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValueOnce(false);
    // The function checks existsSync before calling execFileSync.
    // In the test environment the script path does not exist, so
    // execFileSync should NOT be called.
    const result = runLintChangesets('/nonexistent-project-root');
    expect(result.ok).toBe(true);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SPAWN_BUDGET_MS — T9823 regression lock
// ---------------------------------------------------------------------------

describe('SPAWN_BUDGET_MS (T9823 regression lock)', () => {
  it('is pinned at 180_000ms so large-repo `git worktree add` can complete', () => {
    // The legacy 60s budget caused E_WORKTREE_PROVISION_FAILED on every spawn
    // against the cleocode monorepo (10k+ files). T9823 bumped to 180s.
    expect(SPAWN_BUDGET_MS).toBe(180_000);
  });

  it('is strictly larger than the legacy 60s budget that caused T9823', () => {
    expect(SPAWN_BUDGET_MS).toBeGreaterThan(60_000);
  });

  it('mirrors DEFAULT_GIT_TIMEOUT_MS so per-subprocess + overall budgets stay aligned', async () => {
    const { DEFAULT_GIT_TIMEOUT_MS } = await import('@cleocode/worktree');
    expect(SPAWN_BUDGET_MS).toBe(DEFAULT_GIT_TIMEOUT_MS);
  });
});

// ---------------------------------------------------------------------------
// orchestrateSpawn — happy path and timeout-with-cleanup
// ---------------------------------------------------------------------------

describe('orchestrateSpawn — supervisor end-to-end (T9545 / Saga T10176)', () => {
  /** Build a no-op task-accessor stub for the validate step. */
  const stubAccessor = (): unknown => ({
    loadSingleTask: vi.fn(async () => ({ id: 'T9999', parentId: null })),
    appendLog: vi.fn(async () => undefined),
    // T12500: spawn allocates the child's OWN session (no orchestrator
    // fallback), so the stub must support the allocation round-trip.
    loadSessions: vi.fn(async () => []),
    upsertSingleSession: vi.fn(async () => undefined),
    // T12502: spawn takes the child session's claim lease.
    claimTask: vi.fn(async () => null),
  });

  it('returns E_TIMEOUT within the spawn budget when the custody read hangs', async () => {
    findOrcaWorkerMock.mockClear();
    getTaskAccessorMock.mockClear();
    spawnWorktreeMock.mockClear();
    destroyWorktreeMock.mockClear();
    const readStarted = new Promise<void>((resolve) => {
      findOrcaWorkerMock.mockImplementationOnce(() => {
        resolve();
        return new Promise<never>(() => undefined);
      });
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const startedAt = Date.now();
      const pending = orchestrateSpawn('T9999').then((result) => {
        settled = true;
        return result;
      });
      await readStarted;
      await vi.advanceTimersByTimeAsync(SPAWN_BUDGET_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(await pending).toMatchObject({ success: false, error: { code: 'E_TIMEOUT' } });
      expect(Date.now() - startedAt).toBe(SPAWN_BUDGET_MS);
      expect(getTaskAccessorMock).not.toHaveBeenCalled();
      expect(spawnWorktreeMock).not.toHaveBeenCalled();
      expect(destroyWorktreeMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes under the spawn budget and returns a success envelope (happy path)', async () => {
    destroyWorktreeMock.mockReset();
    spawnWorktreeMock.mockReset();
    validateSpawnReadinessMock.mockReset();
    composeSpawnPayloadMock.mockReset();
    getTaskAccessorMock.mockReset();
    getActiveSessionMock.mockReset();

    getTaskAccessorMock.mockResolvedValue(stubAccessor());
    getActiveSessionMock.mockResolvedValue({ id: 'sess-1' });
    validateSpawnReadinessMock.mockResolvedValue({ ready: true, issues: [] });
    spawnWorktreeMock.mockResolvedValue({
      path: '/tmp/wt/T9999',
      branch: 'task/T9999',
      taskId: 'T9999',
      baseRef: 'main',
      projectHash: 'deadbeef',
      createdAt: new Date().toISOString(),
      locked: false,
      envVars: {},
      preamble: '',
      appliedExcludePatterns: [],
    });
    composeSpawnPayloadMock.mockResolvedValue({
      atomicity: { allowed: true },
      prompt: '# spawn prompt for T9999',
      agentId: 'cleo-worker',
      role: 'worker',
      tier: 0,
      harnessHint: null,
      meta: { protocol: 'rcasd', composerVersion: '3.0.0' },
      taskId: 'T9999',
    });

    const startedAt = Date.now();
    const result = await orchestrateSpawn('T9999');
    const elapsed = Date.now() - startedAt;

    expect(result.success).toBe(true);
    expect(elapsed).toBeLessThan(SPAWN_BUDGET_MS);
    // Cleanup must NOT have run on the happy path.
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });

  it('returns E_TIMEOUT AND runs auto-cleanup when a pipeline step hangs past the budget', async () => {
    // We can't wait the real 60s — override SPAWN_BUDGET_MS via a short-circuited
    // spawnWorktree that rejects with the supervisor's E_TIMEOUT shape. This
    // proves the catch handler triggers auto-cleanup with the captured partial.
    destroyWorktreeMock.mockReset();
    spawnWorktreeMock.mockReset();
    validateSpawnReadinessMock.mockReset();
    composeSpawnPayloadMock.mockReset();
    getTaskAccessorMock.mockReset();
    getActiveSessionMock.mockReset();

    getTaskAccessorMock.mockResolvedValue(stubAccessor());
    getActiveSessionMock.mockResolvedValue({ id: 'sess-1' });
    validateSpawnReadinessMock.mockResolvedValue({ ready: true, issues: [] });

    // First spawnWorktree call: succeed and populate partial state, then
    // composeSpawnPayload throws the supervisor's E_TIMEOUT-shaped error so
    // the catch block runs cleanup against the captured worktree path.
    spawnWorktreeMock.mockResolvedValue({
      path: '/tmp/wt/T9999',
      branch: 'task/T9999',
      taskId: 'T9999',
      baseRef: 'main',
      projectHash: 'deadbeef',
      createdAt: new Date().toISOString(),
      locked: false,
      envVars: {},
      preamble: '',
      appliedExcludePatterns: [],
      lock: { status: 'acquired', lockPath: '/x.lock', record: { token: 'tok-timeout' } },
    });
    // T14483: the spawn still holds the lock it created the worktree under.
    currentLockToken = 'tok-timeout';
    disposeOwnedWorktreeMock.mockClear();

    // T13510: the pre-provision atomicity check composes first and passes.
    composeSpawnPayloadMock.mockResolvedValueOnce({
      atomicity: { allowed: true },
      prompt: '',
      agentId: 'cleo-worker',
      role: 'worker',
      tier: 0,
      harnessHint: null,
      meta: { protocol: 'rcasd', composerVersion: '3.0.0' },
      taskId: 'T9999',
    });
    composeSpawnPayloadMock.mockImplementationOnce(() => {
      const err = new Error(
        `E_TIMEOUT: spawn pipeline step 'compose-prompt' aborted (budget ${SPAWN_BUDGET_MS}ms exceeded)`,
      );
      (err as Error & { code?: string }).code = 'E_TIMEOUT';
      throw err;
    });

    const result = await orchestrateSpawn('T9999');

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(result.error?.details).toBeDefined();
    const details = result.error?.details as {
      taskId: string;
      step: string;
      partial: { worktreePath?: string };
      cleanup?: { attempted: boolean; worktreeRemoved: boolean };
    };
    expect(details.taskId).toBe('T9999');
    expect(details.step).toBe('compose-prompt');
    expect(details.partial.worktreePath).toBe('/tmp/wt/T9999');
    // Saga T10176 / D010 — cleanup MUST have run automatically.
    expect(details.cleanup).toBeDefined();
    expect(details.cleanup?.attempted).toBe(true);
    expect(details.cleanup?.worktreeRemoved).toBe(true);
    // T14483: the exact path, branch and token this spawn created, never by task id.
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
    expect(disposeOwnedWorktreeMock).toHaveBeenCalledTimes(1);
    expect(disposeOwnedWorktreeMock).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      taskId: 'T9999',
      worktreePath: '/tmp/wt/T9999',
      branch: 'task/T9999',
      lockToken: 'tok-timeout',
      projectRoot: '/tmp/cleo-spawn-test-root',
      reason: 'spawn-timeout-cleanup',
    });
  });
});

describe('orchestrateSpawn — worktree lock safety (T12506 review)', () => {
  const stubAccessor = (): unknown => ({
    loadSingleTask: vi.fn(
      async (): Promise<Task> => ({
        id: 'T9999',
        title: 'Resume worker fixture',
        parentId: null,
        status: 'pending',
        priority: 'medium',
        createdAt: '2026-11-10T00:00:00Z',
      }),
    ),
    appendLog: vi.fn(async () => undefined),
    loadSessions: vi.fn(async () => []),
    upsertSingleSession: vi.fn(async () => undefined),
    // T12502: spawn takes the child session's claim lease.
    claimTask: vi.fn(async () => null),
  });
  const lockRecord = { token: 'tok-1' };
  const wtResult = (over: Record<string, unknown> = {}) => ({
    path: '/tmp/wt/T9999',
    branch: 'task/T9999',
    taskId: 'T9999',
    baseRef: 'main',
    projectHash: 'deadbeef',
    createdAt: new Date().toISOString(),
    locked: false,
    reused: false,
    envVars: {},
    preamble: '',
    appliedExcludePatterns: [],
    lock: { status: 'acquired', lockPath: '/x.lock', record: lockRecord },
    ...over,
  });
  const reset = (): void => {
    for (const m of [
      destroyWorktreeMock,
      spawnWorktreeMock,
      validateSpawnReadinessMock,
      composeSpawnPayloadMock,
      getTaskAccessorMock,
      getActiveSessionMock,
      acquireWorktreeTaskLockMock,
      releaseWorktreeTaskLockMock,
      execFileSyncMock,
      existsSyncMock,
    ]) {
      m.mockReset();
    }
    disposeOwnedWorktreeMock.mockClear();
    currentLockToken = 'tok-1';
    getTaskAccessorMock.mockResolvedValue(stubAccessor());
    getActiveSessionMock.mockResolvedValue({ id: 'sess-1' });
    validateSpawnReadinessMock.mockResolvedValue({ ready: true, issues: [] });
    // T13510: the atomicity pre-check composes before provisioning; allow it by default.
    composeSpawnPayloadMock.mockResolvedValue({
      ...atomicityRefusal,
      atomicity: { allowed: true },
    });
  };
  const atomicityRefusal = {
    atomicity: { allowed: false, code: 'E_ATOMICITY_NO_SCOPE', message: 'no scope' },
    prompt: '',
    agentId: 'cleo-worker',
    role: 'worker',
    tier: 0,
    harnessHint: null,
    meta: { protocol: 'rcasd', composerVersion: '3.0.0' },
    taskId: 'T9999',
  };

  it('a lock I/O failure (e.g. link ENOTSUP/EACCES) never triggers destroyWorktree (item 1)', async () => {
    reset();
    spawnWorktreeMock.mockRejectedValue(
      Object.assign(new Error('E_WORKTREE_LOCKED: could not take the worktree lock (EACCES)'), {
        code: 'E_WORKTREE_LOCKED',
        exitCode: 25,
        holder: null,
        reason: 'lock-unavailable',
        lockPath: '/x.lock',
        fix: 'fix',
      }),
    );
    const result = await orchestrateSpawn('T9999');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_WORKTREE_LOCKED');
    expect(result.error?.exitCode).toBe(25);
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });

  it('a spawn failing after the claim ends the child session it created (T12502)', async () => {
    reset();
    endSessionMock.mockClear();
    spawnWorktreeMock.mockRejectedValue(new Error('ENOTSUP: operation not supported, link'));
    const result = await orchestrateSpawn('T9999');
    expect(result.success).toBe(false);
    expect(endSessionMock).toHaveBeenCalledWith(
      expect.stringMatching(/^ses_/),
      'spawn failed before dispatch',
      expect.any(String),
    );
  });

  it('a generic provisioning error on a pre-existing worktree never triggers destroyWorktree (item 1)', async () => {
    reset();
    spawnWorktreeMock.mockRejectedValue(new Error('ENOTSUP: operation not supported, link'));
    const result = await orchestrateSpawn('T9999');
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_WORKTREE_PROVISION_FAILED');
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });

  it('reports the cleanup createWorktree ran under the lock and never removes after it (T14407)', async () => {
    reset();
    // createWorktree removed its fresh worktree before releasing the task
    // lock; by now a concurrent re-spawn may own the path.
    spawnWorktreeMock.mockRejectedValue(
      Object.assign(new Error('post-create hook failed'), {
        freshWorktreeCreated: true,
        cleanup: { taskId: 'T9999', worktreeRemoved: true, branchDeleted: true },
      }),
    );
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe('E_WORKTREE_PROVISION_FAILED');
    expect(result.error?.details).toMatchObject({ cleanup: 'Orphan worktree cleaned up' });
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });

  it('releases the lock when the spawn fails after provisioning, so a retry is not exit 25 (item 2a)', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    // The pre-check passes; the post-provision guard refuses (task edited in between).
    composeSpawnPayloadMock
      .mockResolvedValueOnce({ ...atomicityRefusal, atomicity: { allowed: true } })
      .mockResolvedValueOnce(atomicityRefusal);
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe('E_ATOMICITY_NO_SCOPE');
    expect(releaseWorktreeTaskLockMock).toHaveBeenCalledWith('deadbeef', 'T9999', 'tok-1');
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });

  it('T13510 — an atomicity refusal stops the spawn before any worktree or claim', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    composeSpawnPayloadMock.mockResolvedValue(atomicityRefusal);
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe('E_ATOMICITY_NO_SCOPE');
    expect(spawnWorktreeMock).not.toHaveBeenCalled();
    expect(acquireWorktreeTaskLockMock).not.toHaveBeenCalled();
  });

  it('keeps the lock with the agent on success', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    composeSpawnPayloadMock.mockResolvedValue({
      ...atomicityRefusal,
      atomicity: { allowed: true },
    });
    const result = await orchestrateSpawn('T9999');
    expect(result.success).toBe(true);
    expect(releaseWorktreeTaskLockMock).not.toHaveBeenCalled();
  });

  it('writes the MCP profile into the worktree for both harnesses, whoever starts the worker (T15081)', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    const accessor = stubAccessor() as { loadSingleTask: ReturnType<typeof vi.fn> };
    const task = await accessor.loadSingleTask();
    accessor.loadSingleTask.mockResolvedValue({ ...task, labels: ['mcp:playwright'] });
    getTaskAccessorMock.mockResolvedValue(accessor);
    const applied = { servers: ['mbx', 'playwright'], missing: [], applied: true };
    const prepare = vi.fn(async (harness: string) => {
      if (harness === 'codex') throw new Error('disk full');
      return applied;
    });
    const spawn = (noWorktree: boolean) =>
      orchestrateSpawn(
        'T9999',
        ...([undefined, undefined, undefined, noWorktree] as const),
        ...([undefined, undefined, undefined, undefined, undefined] as const),
        ...([undefined, undefined, undefined, undefined, undefined] as const),
        prepare,
      );
    const result = await spawn(false);
    const servers = ['mbx', 'playwright'];
    expect(prepare.mock.calls).toEqual([
      ['claude-code', '/tmp/wt/T9999', servers],
      ['codex', '/tmp/wt/T9999', servers],
    ]);
    // A profile that cannot be written is said, and the worker still starts.
    expect(result).toMatchObject({
      success: true,
      data: {
        worktreeMcp: {
          'claude-code': applied,
          codex: { applied: false, warning: expect.stringContaining('disk full') },
        },
      },
    });
    prepare.mockClear();
    expect((await spawn(true)).success).toBe(true);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('--resume takes the lock, never unlocks git, never destroys on timeout (item 2c)', async () => {
    reset();
    existsSyncMock.mockReturnValue(true);
    acquireWorktreeTaskLockMock.mockReturnValue({
      status: 'reentered',
      lockPath: '/x.lock',
      record: { token: 'tok-resume' },
    });
    composeSpawnPayloadMock.mockResolvedValueOnce({
      ...atomicityRefusal,
      atomicity: { allowed: true },
    });
    composeSpawnPayloadMock.mockImplementationOnce(() => {
      throw Object.assign(new Error(`E_TIMEOUT: step 'compose-prompt' aborted`), {
        code: 'E_TIMEOUT',
      });
    });
    const result = await orchestrateSpawn(
      'T9999',
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      true,
    );
    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(acquireWorktreeTaskLockMock).toHaveBeenCalledTimes(1);
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
    const unlockCalls = execFileSyncMock.mock.calls.filter(
      (c) => Array.isArray(c[1]) && (c[1] as string[]).includes('unlock'),
    );
    expect(unlockCalls).toHaveLength(0);
    expect(releaseWorktreeTaskLockMock).toHaveBeenCalledWith(
      expect.any(String),
      'T9999',
      'tok-resume',
    );
  });

  it('a late timeout after a re-spawn took the task lock removes nothing (T14483)', async () => {
    reset();
    // This spawn created the worktree under lock tok-1, then stalled.
    spawnWorktreeMock.mockResolvedValue(wtResult());
    composeSpawnPayloadMock.mockResolvedValueOnce({
      ...atomicityRefusal,
      atomicity: { allowed: true },
    });
    composeSpawnPayloadMock.mockImplementationOnce(() => {
      throw Object.assign(new Error(`E_TIMEOUT: step 'compose-prompt' aborted`), {
        code: 'E_TIMEOUT',
      });
    });
    // Meanwhile its session was abandoned and a newer spawn re-spawned the
    // task: it holds the lock (tok-2) and works in the same checkout.
    currentLockToken = 'tok-2';

    const result = await orchestrateSpawn('T9999');

    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
    expect(disposeOwnedWorktreeMock).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: '/tmp/wt/T9999', lockToken: 'tok-1' }),
    );
    expect(result.error?.details).toMatchObject({
      cleanup: { attempted: false, worktreeRemoved: false, notOwned: true },
    });
    // Only its own token is released, which leaves the re-spawn's lock alone.
    expect(releaseWorktreeTaskLockMock).toHaveBeenCalledWith('deadbeef', 'T9999', 'tok-1');
    expect(releaseWorktreeTaskLockMock).toHaveBeenCalledTimes(1);
  });

  it('a timeout reports the path and branch of its own worktree when the disposal keeps it (T16591)', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    composeSpawnPayloadMock.mockResolvedValueOnce({
      ...atomicityRefusal,
      atomicity: { allowed: true },
    });
    composeSpawnPayloadMock.mockImplementationOnce(() => {
      throw Object.assign(new Error(`E_TIMEOUT: step 'compose-prompt' aborted`), {
        code: 'E_TIMEOUT',
      });
    });
    const reason = 'held: worktree.holdRemoval is on';
    disposeOwnedWorktreeMock.mockReturnValueOnce({
      outcome: 'kept',
      reason,
      lockReleased: false,
      disposal: { worktreePath: '/tmp/wt/T9999', removed: false, keptReason: reason },
    });

    const result = await orchestrateSpawn('T9999');

    const error = `Worktree kept: /tmp/wt/T9999 (branch task/T9999): ${reason}`;
    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(result.error?.details).toMatchObject({
      cleanup: { attempted: true, worktreeRemoved: false, error },
    });
    expect(result.error?.details).not.toHaveProperty('cleanup.notOwned');
    expect(result.error?.fix).toContain(error);
  });

  it('a timeout while provisioning names the worktree it may have left (T16591)', async () => {
    reset();
    // The supervisor gives up on a step; createWorktree goes on in the background.
    spawnWorktreeMock.mockRejectedValue(
      Object.assign(new Error(`E_TIMEOUT: step 'provision-worktree' aborted`), {
        code: 'E_TIMEOUT',
      }),
    );
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(result.error?.details).toMatchObject({
      step: 'provision-worktree',
      expectedWorktree: { path: expect.stringMatching(/T9999$/), branch: 'task/T9999' },
    });
    expect(result.error?.fix).toContain('may still be running or may have left a worktree at');
    expect(result.error?.fix).toContain('(branch task/T9999)');
    expect(result.error?.fix).not.toContain('removed');
    expect(disposeOwnedWorktreeMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a compose error', () => Promise.reject(new Error('composer broke')), 'E_GENERAL'],
    ['the second atomicity check', () => Promise.resolve(atomicityRefusal), 'E_ATOMICITY_NO_SCOPE'],
  ])('%s after provisioning names the worktree it leaves (T16591)', async (_name, compose, code) => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult());
    composeSpawnPayloadMock
      .mockResolvedValueOnce({ ...atomicityRefusal, atomicity: { allowed: true } })
      .mockImplementationOnce(compose);
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe(code);
    expect(result.error?.details).toMatchObject({
      worktree: { path: '/tmp/wt/T9999', branch: 'task/T9999' },
    });
    expect(result.error?.fix).toContain('Worktree kept: /tmp/wt/T9999 (branch task/T9999)');
  });

  it('a timeout with a re-attached worktree says it was kept, not removed (T16591)', async () => {
    reset();
    spawnWorktreeMock.mockResolvedValue(wtResult({ reused: true }));
    composeSpawnPayloadMock
      .mockResolvedValueOnce({ ...atomicityRefusal, atomicity: { allowed: true } })
      .mockRejectedValueOnce(
        Object.assign(new Error(`E_TIMEOUT: step 'compose-prompt' aborted`), {
          code: 'E_TIMEOUT',
        }),
      );
    const result = await orchestrateSpawn('T9999');
    expect(result.error?.code).toBe('E_TIMEOUT');
    expect(disposeOwnedWorktreeMock).not.toHaveBeenCalled();
    expect(result.error?.details).toMatchObject({
      worktree: { path: '/tmp/wt/T9999', branch: 'task/T9999' },
    });
    expect(result.error?.fix).toContain('Worktree kept: /tmp/wt/T9999 (branch task/T9999)');
    expect(result.error?.fix).not.toContain('removed');
  });

  it('T14126: a --resume packet carries every isolation variable its prompt exports', async () => {
    reset();
    composeSpawnPayloadMock.mockImplementation(
      (
        ...[_db, task, options]: Parameters<
          typeof import('../../orchestration/spawn.js').composeSpawnPayload
        >
      ) => ({
        ...atomicityRefusal,
        atomicity: { allowed: true },
        prompt: buildSpawnPrompt({
          ...options,
          task,
          protocol: options?.protocol ?? 'implementation',
          projectRoot: options?.projectRoot ?? '/tmp/cleo-spawn-test-root',
        }).prompt,
      }),
    );
    existsSyncMock.mockReturnValue(true);
    acquireWorktreeTaskLockMock.mockReturnValue({
      status: 'reentered',
      lockPath: '/x.lock',
      record: { token: 'tok-resume' },
    });
    const result = await orchestrateSpawn(
      'T9999',
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      true,
    );
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const binding = result.data as OrchestrateSpawnResult;
    expect(binding.workerSession).toMatchObject({
      sessionId: binding.sessionId,
      agentId: binding.agentId,
    });
    expect(binding.prompt).toContain(`**Worker Session**: \`${binding.workerSession?.sessionId}\``);
    expect(binding.prompt).toContain(
      `CLEO_SESSION_ID='${binding.workerSession?.sessionId}' CLEO_AGENT_ID='${binding.workerSession?.agentId}'`,
    );
    expect(binding.prompt).toContain(
      'Do not start another session, re-claim the task, or force-claim it',
    );
    const env = (result.data as { worktreeEnv: Record<string, string> }).worktreeEnv;
    const path = (result.data as { worktreeCwd: string }).worktreeCwd;
    for (const key of ISOLATION_ENV_KEYS.filter((k) => k !== 'CLEO_AGENT_ID')) {
      expect(env[key], key).toBeTruthy();
    }
    expect(env).toMatchObject({
      CLEO_WORKTREE_ROOT: path,
      CLEO_AGENT_CWD: path,
      CLEO_WORKTREE_BRANCH: 'task/T9999',
      CLEO_AGENT_ROLE: 'worker',
    });
    // The spawned agent's OWN session (T11343, T12500), the one the resume lock
    // holds, never the orchestrator's active session ('sess-1' here).
    const sessionId = (result.data as { sessionId?: string }).sessionId;
    expect(sessionId).toBeTruthy();
    expect(env['CLEO_SESSION_ID']).toBe(sessionId);
    expect(env['CLEO_SESSION_ID']).not.toBe('sess-1');
    expect(env['CLEO_BRANCH_PROTECTION']).toMatch(/^(strict|unavailable)$/);
    // The agent id is exported whenever one was allocated, as the prompt does.
    const agentId = (result.data as { agentId?: string | null }).agentId;
    if (agentId) expect(env['CLEO_AGENT_ID']).toBe(agentId);
  });

  it('--resume against a live foreign holder is refused with exit 25', async () => {
    reset();
    existsSyncMock.mockReturnValue(true);
    acquireWorktreeTaskLockMock.mockImplementation(() => {
      throw Object.assign(new Error('E_WORKTREE_LOCKED: held'), {
        code: 'E_WORKTREE_LOCKED',
        exitCode: 25,
        holder: { sessionId: 'ses_other' },
        reason: 'held',
        lockPath: '/x.lock',
        fix: 'wait',
      });
    });
    const result = await orchestrateSpawn(
      'T9999',
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      true,
    );
    expect(result.error?.code).toBe('E_WORKTREE_LOCKED');
    expect(result.error?.exitCode).toBe(25);
    expect(destroyWorktreeMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Store refusals reach the spawn envelope (T14490)
// ---------------------------------------------------------------------------

describe('store refusals keep their own code and fix (T14490)', () => {
  /**
   * The real `E_STORE_RESTORING` refusal a store open raises while another
   * process replaces it (T13258). The fs mock reports the marker present and
   * the marker file is unreadable, which {@link assertStoreNotRestoring} treats
   * as held — the refusal keeps its own message and fix.
   */
  const storeRestoringRefusal = (): CleoError => {
    existsSyncMock.mockReturnValue(true);
    try {
      assertStoreNotRestoring('/tmp/cleo-spawn-test-root/.cleo/cleo.db', 0);
    } catch (err) {
      if (!(err instanceof CleoError)) throw err;
      return err;
    } finally {
      existsSyncMock.mockReset();
    }
    throw new Error('assertStoreNotRestoring did not refuse');
  };

  /** Both store refusals the custody read can raise before adapter preflight. */
  const storeRefusals = (): Array<{ codeName: string; refusal: CleoError }> => [
    { codeName: 'E_STORE_RESTORING', refusal: storeRestoringRefusal() },
    {
      codeName: E_WORKTREE_BUILD_SCHEMA,
      refusal: new WorktreeBuildSchemaError(
        'the store is missing pending migration 20260929000000_slice-2-union-shape',
      ),
    },
  ];

  /**
   * Assert the envelope carries the refusal's own code name, message, exit
   * code and fix — never the generic catalog code, `E_SPAWN_FAILED` or
   * `E_GENERAL`.
   */
  const expectStoreRefusal = (result: EngineResult, refusal: CleoError, codeName: string): void => {
    expect(result.success, codeName).toBe(false);
    if (result.success) return;
    expect(result.error.code, codeName).toBe(codeName);
    expect(result.error.code, codeName).not.toBe('E_SPAWN_FAILED');
    expect(result.error.code, codeName).not.toBe('E_GENERAL');
    expect(result.error.code, codeName).not.toBe(refusal.toLAFSError().code);
    expect(result.error.exitCode, codeName).toBe(refusal.code);
    expect(result.error.message, codeName).toBe(refusal.message);
    expect(result.error.message, codeName).toContain(codeName);
    expect(result.error.fix, codeName).toBe(refusal.fix);
    expect(result.error.fix, codeName).toBeTruthy();
  };

  it('orchestrateSpawn returns the custody read store refusal (AC1)', async () => {
    for (const { codeName, refusal } of storeRefusals()) {
      findOrcaWorkerMock.mockRejectedValueOnce(refusal);
      const result = await orchestrateSpawn('T9999');
      expectStoreRefusal(result, refusal, codeName);
    }
  });

  it('orchestrateSpawnExecute returns the custody read store refusal (AC1)', async () => {
    for (const { codeName, refusal } of storeRefusals()) {
      findOrcaWorkerMock.mockRejectedValueOnce(refusal);
      const result = await orchestrateSpawnExecute('T9999');
      expectStoreRefusal(result, refusal, codeName);
    }
  });
});
