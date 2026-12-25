/**
 * Read-only crash-worker inventory tests (`cleo doctor workers`, T15780).
 *
 * Covers:
 * - AC1: each dispatched worker has a row with task, last reported SHA, last
 *   heartbeat, and canonical outcome (`done`, `failed` with reason, `lost`,
 *   `unknown`), plus heartbeat refresh on open workers.
 * - AC2: one read-only call lists in-flight workers at the last unclean stop
 *   with structured provider failure kinds (such as `usage_limit`), while
 *   excluding workers that finished cleanly before the crash unless `all: true`.
 * - AC3: lost terminal (`ready/unverifiable` with no terminal & prior runtime /
 *   reboot), usage-limit failure, and a worker that pushed real commits to a
 *   git remote without reporting.
 *
 * Uses temp stores and temp git repositories only — never touches a live store.
 *
 * @task T15780
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type OrcaAttempt,
  orcaActiveWorkerPageSchema,
} from '@cleocode/contracts/orca-execution.js';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listWorkerRecords,
  markWorkerExited,
  recordWorker,
  recordWorkerReport,
  updateWorkerExecution,
} from '../../orchestrate/worker-records.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { tasksAgentInstances } from '../../store/schema/cleo-project/runtime.js';
import { tasksSessions } from '../../store/schema/cleo-project/tasks-core.js';
import { getDb } from '../../store/sqlite.js';
import { heartbeatProjectSession, renewStaleSessionClaims } from '../../task-work/claims.js';
import { classifyProviderFailure, inspectCrashWorkers } from '../crash-workers.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Worker',
      GIT_AUTHOR_EMAIL: 'worker@example.com',
      GIT_COMMITTER_NAME: 'Test Worker',
      GIT_COMMITTER_EMAIL: 'worker@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeOrcaAttempt(
  projectRoot: string,
  taskId: string,
  overrides: Partial<OrcaAttempt> & {
    dispatchId?: string | null;
    runtimeId?: string;
    worktreeBranch?: string;
    worktreePath?: string;
    workerSessionId?: string;
    instanceId?: string;
    agentId?: string;
    harness?: OrcaAttempt['launch']['harness'];
  } = {},
): OrcaAttempt {
  const worktreePath = overrides.worktreePath ?? join(projectRoot, 'wt', taskId);
  const worktreeBranch = overrides.worktreeBranch ?? `task/${taskId}`;
  const workerSessionId = overrides.workerSessionId ?? `ses_${taskId.toLowerCase()}`;
  const instanceId = overrides.instanceId ?? `inst-${taskId}`;
  const agentId = overrides.agentId ?? `agent-${taskId}`;
  const harness = overrides.harness ?? 'claude-code';
  const runtimeId = overrides.runtimeId ?? 'rt-before-crash';
  const prompt = `Execute ${taskId}`;
  return {
    backend: 'orca',
    version: 1,
    revision: overrides.revision ?? 0,
    context: {
      runtimeId,
      coordinatorHandle: 'coord-1',
      executionHostId: 'local',
    },
    launch: {
      projectId: 'proj-t15780',
      projectRoot,
      taskId,
      instanceId,
      workerSessionId,
      agentId,
      role: 'worker',
      protocol: 'implementation',
      worktreePath,
      worktreeBranch,
      projectHash: 'hash1234',
      lockToken: `lock-${taskId}`,
      prompt,
      harness,
      leadMailbox: 'lead-mbx',
    },
    promptDigest: createHash('sha256').update(prompt).digest('hex'),
    workspaceId: `folder::${worktreePath}`,
    workspaceSelector: worktreePath,
    state: overrides.state ?? 'ready',
    runId: overrides.runId ?? 'run_1',
    orcaTaskId: overrides.orcaTaskId ?? `orca_${taskId}`,
    dispatchId: overrides.dispatchId !== undefined ? overrides.dispatchId : `ctx_${taskId}`,
    retryOf: null,
    startRequestId: null,
    stopRequestId: null,
    failureCount: overrides.failureCount ?? 0,
    resourceState: overrides.resourceState ?? 'owned',
    lastReceipt: overrides.lastReceipt ?? null,
    lastError: overrides.lastError ?? null,
    observedAt: overrides.observedAt ?? '2026-12-25T15:50:00.000Z',
    ...(overrides.startRefusal ? { startRefusal: overrides.startRefusal } : {}),
  };
}

async function seedSession(
  projectRoot: string,
  id: string,
  opts: {
    status?: 'active' | 'ended' | 'orphaned' | 'suspended';
    startedAt?: string;
    endedAt?: string | null;
    lastActivity?: string | null;
    handoffJson?: string | null;
  } = {},
): Promise<void> {
  const db = await getDb(projectRoot);
  db.insert(tasksSessions)
    .values({
      id,
      name: `session-${id}`,
      status: opts.status ?? 'active',
      scopeJson: JSON.stringify({ type: 'global' }),
      startedAt: opts.startedAt ?? '2026-12-25T15:00:00.000Z',
      endedAt: opts.endedAt ?? null,
      lastActivity: opts.lastActivity ?? null,
      handoffJson: opts.handoffJson ?? null,
    })
    .run();
}

describe('T15780 crash-workers inventory', () => {
  let env: TestDbEnv;
  const extraDirs: string[] = [];

  beforeEach(async () => {
    env = await createTestDb();
    writeFileSync(
      join(env.tempDir, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id: 'proj-t15780', name: 'crash-workers-test' }),
    );
  });

  afterEach(async () => {
    await env.cleanup();
    while (extraDirs.length > 0) {
      const dir = extraDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies provider failure kinds including usage/spend limits, rate limits, auth, context, overloaded and timeout', () => {
    expect(classifyProviderFailure("You've reached your spend limit for this month")).toBe(
      'usage_limit',
    );
    expect(classifyProviderFailure('API error: usage limit exceeded (402 Payment Required)')).toBe(
      'usage_limit',
    );
    expect(classifyProviderFailure('Credit balance is too low to continue')).toBe('usage_limit');
    expect(classifyProviderFailure('rate_limit_error: 429 too many requests')).toBe('rate_limit');
    expect(classifyProviderFailure('401 Unauthorized: invalid_api_key')).toBe('auth_error');
    expect(classifyProviderFailure('context_length_exceeded: prompt is too long')).toBe(
      'context_limit',
    );
    expect(classifyProviderFailure('529 overloaded_error')).toBe('overloaded');
    expect(classifyProviderFailure('Request timed out (ETIMEDOUT)')).toBe('timeout');
    expect(classifyProviderFailure('anything', 'agent_unconfigured')).toBe('agent_unconfigured');
    expect(classifyProviderFailure('worker process crashed with SIGSEGV')).toBe('runtime_error');
    expect(classifyProviderFailure(null)).toBe('unknown');
  });

  it('AC3: reports a lost terminal (ready/unverifiable with no terminal and absent from roster), a usage-limit failure, an idle unknown worker, and a worker that pushed commits without reporting', async () => {
    // Initialize a real local git repository + bare origin remote inside tempDir.
    const bareRemote = mkdtempSync(join(tmpdir(), 'cleo-t15780-remote-'));
    extraDirs.push(bareRemote);
    git(bareRemote, 'init', '--bare');

    git(env.tempDir, 'init', '-b', 'main');
    git(env.tempDir, 'remote', 'add', 'origin', bareRemote);
    writeFileSync(join(env.tempDir, 'README.md'), '# base\n');
    git(env.tempDir, 'add', 'README.md');
    git(env.tempDir, 'commit', '-m', 'chore: initial base');
    git(env.tempDir, 'push', '-u', 'origin', 'main');

    // Create a branch for T300 and push 2 commits to origin/task/T300 without filing a worker report.
    git(env.tempDir, 'checkout', '-b', 'task/T300');
    writeFileSync(join(env.tempDir, 'feature-a.txt'), 'first commit\n');
    git(env.tempDir, 'add', 'feature-a.txt');
    git(env.tempDir, 'commit', '-m', 'feat: part 1');
    writeFileSync(join(env.tempDir, 'feature-b.txt'), 'second commit\n');
    git(env.tempDir, 'add', 'feature-b.txt');
    git(env.tempDir, 'commit', '-m', 'feat: part 2');
    const pushedSha = git(env.tempDir, 'rev-parse', 'HEAD');
    git(env.tempDir, 'push', '-u', 'origin', 'task/T300');
    git(env.tempDir, 'checkout', 'main');

    await seedTasks(env.accessor, [
      { id: 'T099', title: 'Finished cleanly before crash', status: 'done' },
      { id: 'T100', title: 'Lost terminal worker', status: 'active' },
      { id: 'T200', title: 'Usage limit review worker', status: 'active' },
      { id: 'T300', title: 'Pushed commits without reporting', status: 'active' },
      { id: 'T400', title: 'Idle Orca worker', status: 'active' },
    ]);

    await seedSession(env.tempDir, 'ses_t099', {
      status: 'ended',
      startedAt: '2026-12-25T13:00:00.000Z',
      endedAt: '2026-12-25T14:00:00.000Z',
      lastActivity: '2026-12-25T14:00:00.000Z',
    });
    await seedSession(env.tempDir, 'ses_t100', {
      status: 'active',
      startedAt: '2026-12-25T15:30:00.000Z',
      lastActivity: '2026-12-25T15:54:00.000Z',
    });
    await seedSession(env.tempDir, 'ses_t200', {
      status: 'active',
      startedAt: '2026-12-25T15:35:00.000Z',
      lastActivity: '2026-12-25T15:52:00.000Z',
    });
    await seedSession(env.tempDir, 'ses_t300', {
      status: 'orphaned',
      startedAt: '2026-12-25T15:40:00.000Z',
      lastActivity: '2026-12-25T15:55:00.000Z',
    });
    await seedSession(env.tempDir, 'ses_t400', {
      status: 'active',
      startedAt: '2026-12-25T15:42:00.000Z',
      lastActivity: '2026-12-25T15:53:00.000Z',
    });

    // Historical worker that finished cleanly before the 15:56Z reboot.
    const oldDone = await recordWorker(
      {
        taskId: 'T099',
        instanceId: 'inst-T099',
        agentId: 'agent-T099',
        provider: 'claude-code',
        pid: 10099,
        pgid: 10099,
        worktree: join(env.tempDir, 'wt', 'T099'),
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t099',
      },
      env.tempDir,
    );
    await env.accessor.appendLog({
      action: 'pr.link',
      taskId: 'T099',
      actor: 'fixture',
      timestamp: '2026-12-25T13:59:00.000Z',
      details: { headSha: 'deadbeef1234' },
    });
    await markWorkerExited({ instanceId: 'inst-T099' }, 'complete', env.tempDir);

    // Worker 1 (T100): Orca shows ready/unverifiable with no terminal.
    const wLost = await recordWorker(
      {
        taskId: 'T100',
        instanceId: 'inst-T100',
        agentId: 'agent-T100',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt', 'T100'),
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t100',
        execution: makeOrcaAttempt(env.tempDir, 'T100', {
          runtimeId: 'rt-live',
          dispatchId: 'ctx_T100',
          state: 'ready',
          observedAt: '2026-12-25T15:54:30.000Z',
        }),
      },
      env.tempDir,
    );

    // Worker 2 (T200): failed on spend / usage limit.
    const wSpend = await recordWorker(
      {
        taskId: 'T200',
        instanceId: 'inst-T200',
        agentId: 'agent-T200',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt', 'T200'),
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t200',
        execution: makeOrcaAttempt(env.tempDir, 'T200', {
          runtimeId: 'rt-live',
          dispatchId: 'ctx_T200',
          state: 'failed',
          resourceState: 'stopped',
          lastError: 'Review failed: You have reached your spend limit for this billing cycle',
          observedAt: '2026-12-25T15:52:30.000Z',
        }),
      },
      env.tempDir,
    );

    // Worker 3 (T300): pushed 2 commits to origin/task/T300, never reported, terminal vanished on reboot.
    const wPushed = await recordWorker(
      {
        taskId: 'T300',
        instanceId: 'inst-T300',
        agentId: 'agent-T300',
        provider: 'codex',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt', 'T300'),
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t300',
        execution: makeOrcaAttempt(env.tempDir, 'T300', {
          runtimeId: 'rt-before-crash',
          dispatchId: 'ctx_T300',
          harness: 'codex',
          state: 'ready',
          observedAt: '2026-12-25T15:55:10.000Z',
        }),
      },
      env.tempDir,
    );

    // Worker 4 (T400): Orca worker came back idle without reporting.
    const wIdle = await recordWorker(
      {
        taskId: 'T400',
        instanceId: 'inst-T400',
        agentId: 'agent-T400',
        provider: 'codex',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt', 'T400'),
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t400',
        execution: makeOrcaAttempt(env.tempDir, 'T400', {
          runtimeId: 'rt-live',
          dispatchId: 'ctx_T400',
          harness: 'codex',
          state: 'ready',
          observedAt: '2026-12-25T15:53:10.000Z',
        }),
      },
      env.tempDir,
    );

    // Pin timestamps to simulate the 2026-12-25 15:56Z host reboot.
    const db = await getDb(env.tempDir);
    db.update(tasksAgentInstances)
      .set({
        startedAt: '2026-12-25T13:00:00.000Z',
        lastHeartbeat: '2026-12-25T14:00:00.000Z',
        stoppedAt: '2026-12-25T14:00:00.000Z',
      })
      .where(eq(tasksAgentInstances.id, oldDone.recordId))
      .run();
    for (const [rec, startedAt, hb] of [
      [wLost, '2026-12-25T15:30:00.000Z', '2026-12-25T15:54:00.000Z'],
      [wSpend, '2026-12-25T15:35:00.000Z', '2026-12-25T15:52:00.000Z'],
      [wPushed, '2026-12-25T15:40:00.000Z', '2026-12-25T15:55:00.000Z'],
      [wIdle, '2026-12-25T15:42:00.000Z', '2026-12-25T15:53:00.000Z'],
    ] as const) {
      db.update(tasksAgentInstances)
        .set({ startedAt, lastHeartbeat: hb })
        .where(eq(tasksAgentInstances.id, rec.recordId))
        .run();
    }

    const orcaPage = orcaActiveWorkerPageSchema.parse({
      ok: true,
      _meta: { runtimeId: 'rt-live' },
      result: {
        scope: { source: 'all' },
        page: { total: 2, hasMore: false, nextCursor: null },
        workers: [
          {
            dispatchId: 'ctx_T100',
            taskId: 'orca_T100',
            runId: 'run_1',
            terminalState: 'active',
            workerState: 'ready',
            dispatchStatus: 'dispatched',
            projection: {
              dispatchId: 'ctx_T100',
              taskId: 'orca_T100',
              runId: 'run_1',
              host: { kind: 'local' },
              workspace: {
                kind: 'folder_or_worktree',
                id: `folder::${join(env.tempDir, 'wt', 'T100')}`,
              },
              provider: { id: 'claude' },
              stage: {
                worker: 'ready',
                dispatch: 'dispatched',
                detail: 'input_accepted',
                activity: 'unknown',
              },
              liveness: { verdict: 'unverifiable', reason: 'no_terminal' },
              outcome: 'in_progress',
            },
          },
          {
            dispatchId: 'ctx_T400',
            taskId: 'orca_T400',
            runId: 'run_1',
            terminalState: 'active',
            workerState: 'ready',
            dispatchStatus: 'dispatched',
            projection: {
              dispatchId: 'ctx_T400',
              taskId: 'orca_T400',
              runId: 'run_1',
              host: { kind: 'local' },
              workspace: {
                kind: 'folder_or_worktree',
                id: `folder::${join(env.tempDir, 'wt', 'T400')}`,
              },
              provider: { id: 'codex' },
              stage: {
                worker: 'ready',
                dispatch: 'dispatched',
                detail: 'idle',
                activity: 'idle',
              },
              liveness: { verdict: 'live', reason: null },
              outcome: 'in_progress',
            },
          },
        ],
      },
    });

    const beforeRecords = await listWorkerRecords(env.tempDir);
    const rebootAtMs = Date.parse('2026-12-25T15:56:00.000Z');

    const report = await inspectCrashWorkers(env.tempDir, {
      bootAtMs: () => rebootAtMs,
      readOrcaActiveWorkers: async () => orcaPage,
    });

    // Strictly read-only: worker records unchanged.
    expect(await listWorkerRecords(env.tempDir)).toEqual(beforeRecords);
    expect(report.authority).toBe('read-only');
    expect(report.scope).toBe('in-flight-at-unclean-stop');
    expect(report.coverage).toBe('complete');
    expect(report.lastUncleanStop.detected).toBe(true);
    expect(report.lastUncleanStop.source).toBe('host-reboot');

    // Historical cleanly-done T099 is excluded from default in-flight crash scope.
    expect(report.workers.map((w) => w.taskId)).not.toContain('T099');
    expect(report.summary).toEqual({
      total: 4,
      done: 0,
      failed: 1,
      lost: 2,
      unknown: 1,
      pushedWithoutReport: 1,
      failureKinds: { usage_limit: 1 },
    });

    const byTask = new Map(report.workers.map((row) => [row.taskId, row]));

    // 1. Lost terminal (ready/unverifiable with no_terminal).
    expect(byTask.get('T100')).toMatchObject({
      taskId: 'T100',
      lastReportedSha: null,
      lastHeartbeat: '2026-12-25T15:54:30.000Z',
      outcome: 'lost',
      failureKind: null,
      liveTerminal: false,
      inFlightAtStop: true,
    });
    expect(byTask.get('T100')?.outcomeReason).toMatch(/lost terminal.*no_terminal/i);

    // 2. Usage-limit failure.
    expect(byTask.get('T200')).toMatchObject({
      taskId: 'T200',
      lastReportedSha: null,
      lastHeartbeat: '2026-12-25T15:52:30.000Z',
      outcome: 'failed',
      failureKind: 'usage_limit',
      inFlightAtStop: true,
    });
    expect(byTask.get('T200')?.outcomeReason).toMatch(/usage_limit.*spend limit/i);

    // 3. Pushed commits to origin/task/T300 without reporting.
    expect(byTask.get('T300')).toMatchObject({
      taskId: 'T300',
      lastReportedSha: null,
      lastHeartbeat: '2026-12-25T15:55:10.000Z',
      outcome: 'lost',
      liveTerminal: false,
      inFlightAtStop: true,
      git: {
        branch: 'task/T300',
        worktreeState: 'gone',
        worktreeHeadSha: null,
        remoteRef: 'refs/remotes/origin/task/T300',
        remoteSha: pushedSha,
        commitsAheadOfBase: 2,
        pushedWithoutReport: true,
      },
    });
    expect(byTask.get('T300')?.outcomeReason).toContain(pushedSha.slice(0, 8));
    expect(byTask.get('T300')?.outcomeReason).toMatch(/pushed 2 commit\(s\).*without reporting/i);

    // 4. Idle Orca worker without report.
    expect(byTask.get('T400')).toMatchObject({
      taskId: 'T400',
      lastReportedSha: null,
      lastHeartbeat: '2026-12-25T15:53:10.000Z',
      outcome: 'unknown',
      liveTerminal: true,
      inFlightAtStop: true,
    });
    expect(byTask.get('T400')?.outcomeReason).toMatch(/idle without report/i);

    // `--all` includes historical cleanly-done T099 with its reported SHA.
    const allReport = await inspectCrashWorkers(env.tempDir, {
      all: true,
      bootAtMs: () => rebootAtMs,
      readOrcaActiveWorkers: async () => orcaPage,
    });
    expect(allReport.scope).toBe('all');
    const doneRow = allReport.workers.find((w) => w.taskId === 'T099');
    expect(doneRow).toMatchObject({
      taskId: 'T099',
      lastReportedSha: 'deadbeef1234',
      outcome: 'done',
      inFlightAtStop: false,
    });

    // Without a local record the live roster proves neither start time nor project ownership.
    const unbound = structuredClone(orcaPage);
    for (const row of unbound.result.workers) {
      if (!row) continue;
      row.dispatchId = row.projection.dispatchId = `unbound_${row.taskId}`;
    }
    unbound.result.workers[0]!.projection.workspace.id = env.tempDir;
    const options = {
      bootAtMs: () => rebootAtMs,
      readOrcaActiveWorkers: async () => unbound,
      skipGit: true,
    };
    const partial = await inspectCrashWorkers(env.tempDir, options);
    expect(partial.coverage).toBe('partial');
    expect(partial.gaps).toEqual(
      expect.arrayContaining(['orca-unbound-worker', 'orca-unbound-time-unknown']),
    );
    expect(partial.workers.every((w) => w.recordId !== null)).toBe(true);
    const history = await inspectCrashWorkers(env.tempDir, { ...options, all: true });
    expect(history.workers.filter((w) => w.recordId === null)).toMatchObject([
      { dispatchId: 'unbound_orca_T100', inFlightAtStop: false },
    ]);
  });

  it('limits crash scope to workers running or last heard from near the reboot', async () => {
    const boot = Date.parse('2026-12-25T16:00:00Z');
    const hour = 3_600_000;
    const at = (offset: number) => new Date(boot + offset).toISOString();
    const db = await getDb(env.tempDir);
    await seedTasks(env.accessor, [
      { id: 'T601', title: 'Old local exit', status: 'active' },
      { id: 'T602', title: 'Legacy exit without status', status: 'done' },
    ]);
    for (const [taskId, start, stop] of [
      ['T601', -71 * hour, -70 * hour],
      ['T602', -50 * hour, -49 * hour],
      ['T603', -hour, null],
      ['T604', hour, null],
      ['T605', -hour, -30_000],
      ['T606', -hour, hour],
    ] as const) {
      const worker = await recordWorker(
        {
          taskId,
          instanceId: taskId,
          agentId: taskId,
          provider: 'codex',
          pid: null,
          pgid: null,
          worktree: env.tempDir,
          leadMailbox: null,
          sessionId: null,
        },
        env.tempDir,
      );
      db.update(tasksAgentInstances)
        .set({
          startedAt: at(start),
          lastHeartbeat: at(stop ?? start),
          stoppedAt: stop === null ? null : at(stop),
          status: stop === null ? 'active' : 'stopped',
        })
        .where(eq(tasksAgentInstances.id, worker.recordId))
        .run();
    }
    const options = { bootAtMs: () => boot, skipOrca: true, skipGit: true };
    const report = await inspectCrashWorkers(env.tempDir, options);
    expect(report.lastUncleanStop.source).toBe('host-reboot');
    expect(report.workers.map((w) => w.taskId).sort()).toEqual(['T603', 'T605', 'T606']);
    const all = await inspectCrashWorkers(env.tempDir, { ...options, all: true });
    expect(all.workers.find((w) => w.taskId === 'T601')?.inFlightAtStop).toBe(false);
    expect(all.workers.find((w) => w.taskId === 'T602')).toMatchObject({
      inFlightAtStop: false,
      outcome: 'done',
    });
  });

  it('checks a live PID against its UTC process start and leaves missing evidence unknown', async () => {
    const worker = await recordWorker(
      {
        taskId: 'T610',
        instanceId: 'local',
        agentId: 'local',
        provider: 'codex',
        pid: 4242,
        pgid: 4242,
        worktree: env.tempDir,
        leadMailbox: null,
        sessionId: null,
      },
      env.tempDir,
    );
    const db = await getDb(env.tempDir);
    db.update(tasksAgentInstances)
      .set({ startedAt: '2026-12-25T16:00:00.500Z', lastHeartbeat: '2026-12-25T16:00:00.500Z' })
      .where(eq(tasksAgentInstances.id, worker.recordId))
      .run();
    const inspect = async (start: string | null) =>
      (
        await inspectCrashWorkers(env.tempDir, {
          skipOrca: true,
          skipGit: true,
          bootAtMs: () => Date.parse('2026-12-25T15:00:00Z'),
          isPidAlive: () => true,
          pidStartedAt: () => start,
        })
      ).workers[0];
    expect(await inspect('Fri Dec 25 16:00:00 2026')).toMatchObject({ liveTerminal: true });
    expect(await inspect(null)).toMatchObject({ liveTerminal: null, outcome: 'unknown' });
    expect(await inspect('Fri Dec 25 17:00:00 2026')).toMatchObject({
      liveTerminal: false,
      outcome: 'lost',
      outcomeReason: expect.stringMatching(/reused/i),
    });
  });

  it('AC1: throttles worker heartbeats, skips claim reads and extracts SHA from ingested reports', async () => {
    await seedTasks(env.accessor, [
      { id: 'T500', title: 'Heartbeat & SHA worker', status: 'pending' },
      { id: 'T501', title: 'Reported Orca worker', status: 'pending' },
    ]);
    await seedSession(env.tempDir, 'ses_t500', {
      status: 'active',
      startedAt: '2026-12-25T16:00:00.000Z',
    });
    await seedSession(env.tempDir, 'ses_t501', {
      status: 'active',
      startedAt: '2026-12-25T16:00:00.000Z',
    });

    const localWorker = await recordWorker(
      {
        taskId: 'T500',
        instanceId: 'inst-T500',
        agentId: 'agent-T500',
        provider: 'claude-code',
        pid: 424242,
        pgid: 424242,
        worktree: join(env.tempDir, 'wt', 'T500'),
        leadMailbox: null,
        sessionId: 'ses_t500',
      },
      env.tempDir,
    );
    const db = await getDb(env.tempDir);
    db.update(tasksAgentInstances)
      .set({ startedAt: '2026-12-25T16:00:00.000Z', lastHeartbeat: '2026-12-25T16:00:00.000Z' })
      .where(eq(tasksAgentInstances.id, localWorker.recordId))
      .run();

    const beatMs = Date.parse('2026-12-25T16:12:34.000Z');
    const updates = vi.spyOn(db, 'update');
    try {
      // The session is due, but no worker matches T501 yet.
      await heartbeatProjectSession(env.tempDir, 'ses_t501', beatMs);
      expect(updates).not.toHaveBeenCalledWith(tasksAgentInstances);
    } finally {
      updates.mockRestore();
    }
    await heartbeatProjectSession(env.tempDir, 'ses_t500', beatMs);
    const afterSessionBeat = (await listWorkerRecords(env.tempDir)).find(
      (r) => r.recordId === localWorker.recordId,
    );
    expect(afterSessionBeat?.lastHeartbeat).toBe('2026-12-25T16:12:34.000Z');

    await heartbeatProjectSession(env.tempDir, 'ses_t500', beatMs + 59_999);
    expect((await listWorkerRecords(env.tempDir))[0]?.lastHeartbeat).toBe(
      afterSessionBeat?.lastHeartbeat,
    );
    await heartbeatProjectSession(env.tempDir, 'ses_t500', beatMs + 60_000);
    await env.accessor.claimTask('T500', {
      sessionId: 'ses_t500',
      agentId: 'agent-T500',
      mode: 'acquire',
    });
    await env.accessor.updateTaskFields(
      'T500',
      { leaseExpiresAt: '2000-01-01T00:00:00.000Z' },
      { keepVersion: true },
    );
    expect(await renewStaleSessionClaims(env.tempDir, 'ses_t500', beatMs + 120_000)).toBe(1);
    expect((await listWorkerRecords(env.tempDir))[0]?.lastHeartbeat).toBe(
      '2026-12-25T16:13:34.000Z',
    );

    // Seed an Orca worker with a settled report carrying a commit SHA in its proof line.
    const wt501 = join(env.tempDir, 'wt', 'T501');
    mkdirSync(wt501, { recursive: true });
    await env.accessor.claimTask('T501', {
      sessionId: 'ses_t501',
      agentId: 'agent-T501',
      mode: 'acquire',
    });
    const orcaRec = await recordWorker(
      {
        taskId: 'T501',
        instanceId: 'inst-T501',
        agentId: 'agent-T501',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: wt501,
        leadMailbox: 'lead-mbx',
        sessionId: 'ses_t501',
        execution: makeOrcaAttempt(env.tempDir, 'T501', {
          runtimeId: 'rt-live',
          dispatchId: 'ctx_T501',
          state: 'ready',
          worktreePath: wt501,
          observedAt: '2026-12-25T16:10:00.000Z',
        }),
      },
      env.tempDir,
    );
    db.update(tasksAgentInstances)
      .set({ startedAt: '2026-12-25T16:00:00.000Z', lastHeartbeat: '2026-12-25T16:00:00.000Z' })
      .where(eq(tasksAgentInstances.id, orcaRec.recordId))
      .run();
    const reportText = [
      'Implementation complete. manifest:m-501',
      'conclusion: Fixed T501',
      'blocker: none',
      'proof: commit:9876543210fedcba',
    ].join('\n');
    await recordWorkerReport(
      orcaRec,
      {
        event: {
          messageId: 'msg-501',
          runtimeId: 'rt-live',
          runId: 'run_1',
          orcaTaskId: 'orca_T501',
          dispatchId: 'ctx_T501',
          senderHandle: 'worker-501',
          outcome: 'succeeded',
          body: 'Done',
          reportPath: join(wt501, 'report.md'),
        },
        manifestId: 'm-501',
        manifestDigest: createHash('sha256').update('m-501').digest('hex'),
        reportText,
        reportDigest: createHash('sha256').update(reportText).digest('hex'),
        ingestedAt: '2026-12-25T16:14:00.000Z',
      },
      env.tempDir,
    );

    // Also prove updateWorkerExecution refreshes lastHeartbeat.
    const refreshed = await updateWorkerExecution(
      (await listWorkerRecords(env.tempDir)).find((r) => r.recordId === orcaRec.recordId)!,
      {
        ...orcaRec.execution!,
        observedAt: '2026-12-25T16:16:00.000Z',
      },
      env.tempDir,
    );
    expect(refreshed.lastHeartbeat).toBe('2026-12-25T16:16:00.000Z');

    const report = await inspectCrashWorkers(env.tempDir, {
      all: true,
      skipGit: true,
      skipOrca: true,
      bootAtMs: () => Date.parse('2026-12-25T15:00:00.000Z'),
      isPidAlive: () => false,
    });
    const r500 = report.workers.find((w) => w.taskId === 'T500');
    expect(r500).toMatchObject({
      taskId: 'T500',
      lastReportedSha: null,
      lastHeartbeat: '2026-12-25T16:14:34.000Z',
      outcome: 'lost',
      liveTerminal: false,
    });
    const r501 = report.workers.find((w) => w.taskId === 'T501');
    expect(r501).toMatchObject({
      taskId: 'T501',
      lastReportedSha: '9876543210fedcba',
      lastHeartbeat: '2026-12-25T16:16:00.000Z',
      outcome: 'done',
    });
  });
});
