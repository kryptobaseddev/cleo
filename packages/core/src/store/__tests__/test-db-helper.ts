/**
 * Shared test helper for initializing a tasks.db SQLite database.
 *
 * Replaces the legacy pattern of writing tasks.json fixtures.
 * Uses createSqliteDataAccessor to create a real SQLite database
 * with proper schema, then seeds test data via the accessor.
 *
 * @task T5244
 */

import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceItem, OperationExecutionContext, Task } from '@cleocode/contracts';
import { afterAll, beforeAll, vi } from 'vitest';
import { canonicalProjectId } from '../../nexus/identity.js';
import { registerProjectOnEncounter, worktreeScope } from '../../paths.js';
import { applyAcPlan, planAcUpdate } from '../../tasks/ac-table.js';
import { awaitBackgroundOps } from '../background-ops.js';
import type { DataAccessor } from '../data-accessor.js';
import { getNativeTasksDb, resetDbState } from '../sqlite.js';
import { createSqliteDataAccessor } from '../sqlite-data-accessor.js';
import { TEST_FOREIGN_KEYS_OFF_ENV } from '../sqlite-pragmas.js';
import { createMigratedStore } from './migrated-store.js';

function isWindowsCleanupError(error: unknown): boolean {
  if (process.platform !== 'win32' || typeof error !== 'object' || error === null) {
    return false;
  }

  const code = String((error as { code?: unknown }).code ?? '');
  return code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY';
}

function warnWindowsCleanupFailure(action: string, dir: string, error: unknown): void {
  console.warn(
    `[test-db-helper] Windows temp cleanup ${action} failed for ${dir}; leaving best-effort residue: ${String(error)}`,
  );
}

function cleanupTempDirBestEffort(tempDir: string): void {
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    return;
  } catch (error) {
    if (!isWindowsCleanupError(error)) {
      throw error;
    }

    const quarantineDir = `${tempDir}-cleanup-failed-${process.pid}-${Date.now()}`;
    try {
      renameSync(tempDir, quarantineDir);
      warnWindowsCleanupFailure('rm', `${tempDir} (quarantined at ${quarantineDir})`, error);
    } catch (quarantineError) {
      warnWindowsCleanupFailure('rm and quarantine', tempDir, quarantineError);
    }
  }
}

/**
 * The fixture's own operation lifetime, with no wall-clock deadline.
 * Without a caller lifetime, project registration (git probes plus a registry
 * write) starts a real 2 s budget, which a loaded CI runner can outlast (T15612).
 */
function fixtureExecution(projectRoot: string, projectId: string): OperationExecutionContext {
  const controller = new AbortController();
  return {
    identity: {
      projectId,
      projectRoot,
      actor: 'test-db-helper',
      operation: 'nexus.register-encounter',
      idempotencyKey: projectRoot,
    },
    deadlineAt: Number.MAX_SAFE_INTEGER,
    signal: controller.signal,
    resources: {},
    // Git probes pass this to a Node timer, whose largest delay is 2^31 - 1.
    remainingMs: () => 2_147_483_647,
    assertActive: () => controller.signal.throwIfAborted(),
    consume: () => {},
    close: () => controller.abort(),
  };
}

/** Result of creating a test database environment. */
export interface TestDbEnv {
  /** Temporary directory (the project root). */
  tempDir: string;
  /** Path to .cleo directory. */
  cleoDir: string;
  /** SQLite-backed DataAccessor. */
  accessor: DataAccessor;
  /** Clean up temp dir and close DB. */
  cleanup: () => Promise<void>;
}

/**
 * Create a temporary directory with an initialized tasks.db.
 *
 * Usage:
 * ```ts
 * let env: TestDbEnv;
 * beforeEach(async () => { env = await createTestDb(); });
 * afterEach(async () => { await env.cleanup(); });
 * ```
 */
export async function createTestDb(): Promise<TestDbEnv> {
  const tempDir = mkdtempSync(join(tmpdir(), 'cleo-test-'));
  // Drain any best-effort background ops left in flight by a PRIOR test before
  // we reset the singleton — otherwise a detached graph/LOOM write from the
  // last test can land on this fixture's fresh connection and corrupt its reads
  // (T10490: the intermittent pipeline-stage shard failure class).
  await awaitBackgroundOps();
  // Reset singleton to avoid cross-test contamination
  resetDbState();

  // Write test config that disables session enforcement and lifecycle enforcement
  // so unit tests don't require active sessions or pipeline stage validation.
  const cleoDir = join(tempDir, '.cleo');
  const cleoHome = join(tempDir, '.cleo-home');
  mkdirSync(cleoDir, { recursive: true });
  mkdirSync(cleoHome, { recursive: true });
  // Before CLEO_DIR names this folder: late work of a prior test may open the store there.
  await createMigratedStore(join(cleoDir, 'cleo.db'));
  // validateProjectRoot (T1864/T9092) requires a real .git/ directory sibling
  // alongside .cleo/ as the legacy-fallback acceptance marker. Tests that call
  // getProjectRoot() with this tempDir will fail with E_INVALID_PROJECT_ROOT
  // without it. A .git FILE (gitlink) is intentionally rejected; only a
  // directory is accepted.
  mkdirSync(join(tempDir, '.git'), { recursive: true });
  const configContent = JSON.stringify({
    enforcement: {
      session: { requiredForMutate: false },
      acceptance: { mode: 'off' },
    },
    lifecycle: { mode: 'off' },
    verification: { enabled: false },
  });
  writeFileSync(join(cleoDir, 'config.json'), configContent);
  const { id: projectId } = await canonicalProjectId(tempDir);
  writeFileSync(
    join(cleoDir, 'project-info.json'),
    JSON.stringify(
      {
        $schema: './schemas/project-info.schema.json',
        schemaVersion: '1.0.0',
        projectId,
        projectHash: projectId,
        cleoVersion: 'test',
        lastUpdated: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  // Verify write succeeded
  const { readdirSync } = await import('node:fs');
  const contents = readdirSync(cleoDir);
  if (!contents.includes('config.json')) {
    throw new Error(
      `createTestDb: config.json not found in ${cleoDir} after write (contents: ${JSON.stringify(contents)})`,
    );
  }

  // In integration runners CLEO_ROOT may point at the real project root; force
  // sqlite path resolution to this isolated fixture while opening the DB.
  const previousCleoDir = process.env['CLEO_DIR'];
  const previousCleoHome = process.env['CLEO_HOME'];
  process.env['CLEO_DIR'] = cleoDir;
  process.env['CLEO_HOME'] = cleoHome;
  let accessor: DataAccessor;
  try {
    const execution = fixtureExecution(tempDir, projectId);
    await worktreeScope.run({ worktreeRoot: tempDir, projectHash: projectId, execution }, () =>
      registerProjectOnEncounter(tempDir, projectId),
    );
    accessor = await createSqliteDataAccessor(tempDir);
  } catch (error) {
    if (previousCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = previousCleoDir;
    if (previousCleoHome === undefined) delete process.env['CLEO_HOME'];
    else process.env['CLEO_HOME'] = previousCleoHome;
    throw error;
  }

  // Verify config.json still exists after DB initialization
  const { readdirSync: readdirSync2 } = await import('node:fs');
  const contentsAfterDb = readdirSync2(cleoDir);
  if (!contentsAfterDb.includes('config.json')) {
    throw new Error(
      `createTestDb: config.json DELETED by createSqliteDataAccessor! ${cleoDir}: ${JSON.stringify(contentsAfterDb)}`,
    );
  }

  return {
    tempDir,
    cleoDir,
    accessor,
    cleanup: async () => {
      // Flush this test's best-effort background ops before closing/resetting
      // so none survives into the next test (T10490).
      await awaitBackgroundOps();
      await accessor.close();
      resetDbState();
      if (previousCleoDir === undefined) delete process.env['CLEO_DIR'];
      else process.env['CLEO_DIR'] = previousCleoDir;
      if (previousCleoHome === undefined) delete process.env['CLEO_HOME'];
      else process.env['CLEO_HOME'] = previousCleoHome;
      // Windows can release SQLite file handles a tick later than closeDb()
      // returns. Retry first; if Windows still reports an EPERM/EBUSY cleanup
      // race, quarantine/warn instead of failing an otherwise-passed test.
      cleanupTempDirBestEffort(tempDir);
    },
  };
}

/**
 * Build full Task objects from a list of task partials.
 * Useful for seeding test data via accessor.upsertSingleTask().
 *
 * T877: pipeline_stage is auto-defaulted based on status so test fixtures
 * satisfy the structural invariant enforced by the SQLite trigger
 * `trg_tasks_status_pipeline_insert`:
 *   - status='done'       → pipeline_stage='contribution'
 *   - status='cancelled'  → pipeline_stage='cancelled'
 *   - otherwise           → whatever the caller supplied (default null)
 * Explicit pipelineStage on the partial always wins.
 */
export function makeTasks(tasks: Array<Partial<Task> & { id: string }>): Task[] {
  return tasks.map((t) => {
    const status = t.status ?? 'pending';
    // Derive a terminal pipelineStage when caller left it unset but chose a
    // terminal status — keeps fixtures compatible with T877 triggers without
    // forcing every seed site to know about the invariant.
    let pipelineStage: string | null | undefined = t.pipelineStage;
    if (pipelineStage === undefined || pipelineStage === null) {
      if (status === 'done') pipelineStage = 'contribution';
      else if (status === 'cancelled') pipelineStage = 'cancelled';
      else pipelineStage = t.pipelineStage ?? undefined;
    }

    return {
      title: t.title ?? `Task ${t.id}`,
      description: t.description ?? undefined,
      status,
      priority: t.priority ?? 'medium',
      createdAt: t.createdAt ?? new Date().toISOString(),
      ...t,
      pipelineStage,
    } as Task;
  });
}

/**
 * Seed tasks into the test database via the accessor.
 *
 * Uses a two-pass approach to avoid foreign key violations:
 * 1. First pass: upsert all tasks without dependencies so FK targets exist
 * 2. Second pass: upsert tasks again with dependencies (all FK targets now exist)
 * 3. Initialize metadata for the test environment
 */
export async function seedTasks(
  accessor: DataAccessor,
  tasks: Array<Partial<Task> & { id: string }>,
): Promise<void> {
  // Initialize metadata even for empty task sets
  await accessor.setMetaValue('schema_version', '2.10.0');

  if (tasks.length === 0) {
    return;
  }

  // Build full Task objects from partials
  const fullTasks = makeTasks(tasks);

  // Pass 1: Upsert all tasks without dependencies so FK targets exist
  for (const task of fullTasks) {
    await accessor.upsertSingleTask({ ...task, depends: undefined });
  }

  // T14268: a task seeded `active` also carries a live claim lease, the
  // derived in-progress signal once stored `active` is retired (D11230).
  for (const task of fullTasks) {
    if (task.status === 'active') await leaseTestTask(accessor, task.id);
  }

  // Pass 2: Upsert tasks again with dependencies (all FK targets now exist)
  const hasDeps = tasks.some((t) => t.depends && t.depends.length > 0);
  if (hasDeps) {
    for (const task of fullTasks) {
      if (task.depends && task.depends.length > 0) {
        await accessor.upsertSingleTask(task);
      }
    }
  }
}

/** Expiry of a {@link leaseTestTask} lease: far enough that no test outlives it. */
export const TEST_LEASE_EXPIRES_AT = '2999-01-01T00:00:00.000Z';

/**
 * Give a seeded task a live claim lease held by the bound test session
 * (T14268). A test that means "this task is in progress" seeds it `active`
 * through {@link seedTasks}, which calls this; a test seeding by another path
 * calls it directly. Once stored `active` is retired (owner decision D11230),
 * the lease is what makes the task read `active`, so the test holds under both
 * models. The task's version is kept, so no `updatedAt` assertion moves.
 *
 * @param accessor - The test database accessor.
 * @param taskId - The seeded task.
 */
export async function leaseTestTask(accessor: DataAccessor, taskId: string): Promise<void> {
  await accessor.updateTaskFields(
    taskId,
    {
      claimedBySession: BOUND_TEST_SESSION_ID,
      claimedByAgent: null,
      claimedAt: '2026-01-01T00:00:00.000Z',
      leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
    },
    { keepVersion: true },
  );
}

/**
 * Give seeded tasks a live claim lease held by the bound test session
 * (T14268), for tests that seed through `createTask` or a migration rather
 * than {@link seedTasks}: call it with the ids the test seeds `active`, once
 * the rows exist. Holds under both models, like {@link leaseTestTask}.
 *
 * @param ids - The tasks to lease.
 * @param cwd - Project root of the test database (default: the resolved one).
 */
export function leaseTestTasks(ids: readonly string[], cwd?: string): void {
  const db = getNativeTasksDb(cwd);
  if (!db) throw new Error('leaseTestTasks: the test tasks database is not open');
  const lease = db.prepare(
    `UPDATE tasks_tasks SET claimed_by_session = ?, claimed_at = ?, lease_expires_at = ?
      WHERE id = ?`,
  );
  for (const id of ids) {
    lease.run(BOUND_TEST_SESSION_ID, '2026-01-01T00:00:00.000Z', TEST_LEASE_EXPIRES_AT, id);
  }
}

/** Session id {@link bindTestSession} binds by default (T12501). */
export const BOUND_TEST_SESSION_ID = 'ses_20260930000000_b0b0b0';

/**
 * Bind the test process to an active session in `env`'s store (T12501).
 *
 * Focus writes (`cleo start` / `stop`, pivot, analyze auto-start) require a
 * bound session: an unbound caller is refused with `E_SESSION_UNBOUND` instead
 * of writing the shared legacy focus key. This inserts an active session row
 * and names it through `CLEO_SESSION_ID` (via `vi.stubEnv`); `env.cleanup()`
 * restores the previous value.
 *
 * @param env - The test store.
 * @param sessionId - Session id to create and bind.
 * @returns The bound session id.
 * @task T12501
 */
export async function bindTestSession(
  env: TestDbEnv,
  sessionId: string = BOUND_TEST_SESSION_ID,
): Promise<string> {
  const now = new Date().toISOString();
  await env.accessor.upsertSingleSession({
    id: sessionId,
    name: 'bound-test-session',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: now,
    lastActivity: now,
  });
  // vi.stubEnv, so `vi.unstubAllEnvs()` also restores it; cleanup restores it
  // explicitly too, so the id never leaks into the next test or file.
  const previous = process.env['CLEO_SESSION_ID'];
  vi.stubEnv('CLEO_SESSION_ID', sessionId);
  const cleanup = env.cleanup;
  env.cleanup = async () => {
    vi.stubEnv('CLEO_SESSION_ID', previous);
    await cleanup();
  };
  return sessionId;
}

/**
 * Opt the calling test file out of foreign keys (T13228). For fixtures that
 * deliberately seed rows out of FK order or with orphan references; every
 * other test runs with foreign keys ON, as production does. Call it at the
 * top level of the file: it sets the opt-out before the first store opens
 * and removes it after the last test.
 */
export function optOutOfForeignKeys(): void {
  let prev: string | undefined;
  beforeAll(() => {
    prev = process.env[TEST_FOREIGN_KEYS_OFF_ENV];
    process.env[TEST_FOREIGN_KEYS_OFF_ENV] = '1';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env[TEST_FOREIGN_KEYS_OFF_ENV];
    else process.env[TEST_FOREIGN_KEYS_OFF_ENV] = prev;
  });
}

/**
 * Append a text criterion to a task the way writes stored it before T12292
 * refused typed gate JSON as text: the string goes into `acceptance_json` and
 * projects as a `text` AC row. Used to seed legacy gate-JSON text rows (T14635).
 */
export async function seedLegacyTextAcceptance(
  accessor: DataAccessor,
  taskId: string,
  text: string,
): Promise<void> {
  const task = await accessor.loadSingleTask(taskId);
  if (!task) throw new Error(`seedLegacyTextAcceptance: no task ${taskId}`);
  const acceptance: AcceptanceItem[] = [...((task.acceptance ?? []) as AcceptanceItem[]), text];
  await accessor.transaction(async (tx) => {
    await tx.updateTaskFields(taskId, { acceptanceJson: JSON.stringify(acceptance) });
    await applyAcPlan(tx, taskId, planAcUpdate(taskId, await tx.getAcRows(taskId), acceptance));
  });
}
