/**
 * Orca retry fencing across REAL processes (T14494).
 *
 * `orca-worker-custody.test.ts` races two retries as promises in one process,
 * where one SQLite connection and one event loop order every write. This suite
 * runs two separate `node` processes, each with its own connection to one
 * temporary CLEO store, retrying the same failed Dispatch, released together
 * from a barrier file. Each child injects an Orca runner that answers from
 * recorded fixture replies and appends every `worker-start` to a shared launch
 * log, so no real Orca worker is ever started.
 *
 * Exactly one retry may reserve the successor and launch; the other must be
 * refused by a documented custody fence before it reaches Orca:
 * - free races: whichever fence the timing reaches (the observation CAS in
 *   `updateWorkerExecution`, settlement, or the reservation) refuses the loser;
 * - staged race: both processes are parked by `setRetryReservationProbe`
 *   INSIDE their reservation transactions, past the predecessor check and
 *   immediately before the retiring `UPDATE`, then released together. The
 *   first is parked on its read snapshot while the second observes (a write),
 *   so when both run the `UPDATE`, SQLite refuses the stale snapshot with
 *   `SQLITE_BUSY_SNAPSHOT`, which `recordWorker` reports as a lost reservation.
 *
 * Removing the `metadataJson` + `stoppedAt` predicate from that `UPDATE` leaves
 * this suite green (checked by hand for T14494): across processes, SQLite's WAL
 * snapshot isolation refuses the stale writer before the predicate is
 * evaluated. The predicate is defence in depth; the cross-process fence this
 * suite proves is the reservation transaction itself.
 *
 * The children import the COMPILED modules from `packages/core/dist/` and
 * `packages/adapters/dist/` (build first); without a build the suite is skipped
 * with a reason, as in `task-claims-multiprocess.test.ts`.
 *
 * @task T14494
 * @epic T14451
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrcaExecutionBackend } from '@cleocode/adapters/orca-execution';
import type { OrcaCommandResult, OrcaLaunch } from '@cleocode/contracts/orca-execution.js';
import {
  computeProjectHash,
  readDeclaredProjectIdentity,
  resolveTaskWorktreePath,
} from '@cleocode/paths';
import { acquireWorktreeTaskLock } from '@cleocode/worktree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fixtureContext,
  fixtureLaunch,
  fixtureReleasedShow,
  fixtureRunner,
  fixtureShow,
  fixtureStart,
  orcaFixture,
  runOrcaFixture,
} from '../../../../adapters/src/__tests__/orca-execution-fixture.js';
import { requireSpawnSession } from '../../spawn/agent-identity.js';
import { runRacingChildren } from '../../store/__tests__/race-store-children.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getDbPath, resetDbState } from '../../store/sqlite.js';
import { launchOrcaWorker } from '../orca-execution.js';
import { listWorkerRecords, type WorkerRecord } from '../worker-records.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGES_ROOT = resolve(__dirname, '..', '..', '..', '..');
const ORCA_EXECUTION_DIST = join(PACKAGES_ROOT, 'core', 'dist', 'orchestrate', 'orca-execution.js');
const ORCA_BACKEND_DIST = join(PACKAGES_ROOT, 'adapters', 'dist', 'orca-execution.js');

const DIST_MISSING = ![ORCA_EXECUTION_DIST, ORCA_BACKEND_DIST].every((p) => existsSync(p));
if (DIST_MISSING) {
  process.stderr.write(
    'orca-retry-multiprocess: SKIPPED — packages/core/dist or packages/adapters/dist is not built ' +
      '(run `pnpm --filter @cleocode/adapters... run build`).\n',
  );
}

/** The reservation fence in `recordWorker`: another process won the predecessor. */
const RESERVATION_REFUSAL = 'Orca retry reservation lost; no new launch is authorized.';

/**
 * Every documented custody refusal a losing retry may receive, by the fence
 * that raises it. Each fails closed before `worker-start`; a raw SQLite or
 * runner error is never one of them.
 */
const CUSTODY_REFUSALS: readonly string[] = [
  // loadOrcaWorker: the winner already retired the predecessor.
  'No open Orca worker record matches that id.',
  // updateWorkerExecution: the observation read or CAS lost to the other process.
  'Worker execution changed; reload the exact record before recovery.',
  'Worker execution reservation lost; no new operation is authorized.',
  // settleOrcaWorkerResource: the other process wrote between observation and settlement.
  'Orca resource observation changed; reload the exact worker.',
  // retryOrcaWorker: the observed predecessor is no longer eligible.
  'The predecessor has no confirmed resource-free failure or stop eligible for retry.',
  // recordWorker: the predecessor check, the CAS, or a stale snapshot at the CAS.
  'Orca predecessor changed; reload its exact worker record before retry.',
  RESERVATION_REFUSAL,
];

/** The result a child prints after its retry. */
interface RetryResult {
  readonly ok: boolean;
  readonly pid: number;
  readonly role: string;
  readonly recordId?: string;
  readonly dispatchId?: string | null;
  readonly message?: string;
  /** `errcode` (else `code`) of the thrown error and each `cause`, for diagnosis. */
  readonly errcodes?: readonly (number | string | null)[];
}

/** One `worker-start` the injected runner received. */
interface LaunchEntry {
  readonly pid: number;
  readonly args: readonly string[];
}

/**
 * Child program: load the compiled retry path, warm the store connection,
 * signal readiness, wait for the start barrier, then retry with an injected
 * runner that answers from recorded replies and logs every launch.
 *
 * With `ROLE` set (staged race), each child installs a reservation probe that
 * marks it parked at the CAS and blocks synchronously, inside the transaction,
 * until both are parked. The `second` child starts its retry only once the
 * `first` is parked there.
 */
const CHILD = `
  const fs = require('node:fs');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const env = process.env;
  const responses = JSON.parse(fs.readFileSync(env.ORCA_RESPONSES, 'utf8'));
  const limit = 20_000;
  const waitFor = (files) => new Promise((res, rej) => {
    const deadline = Date.now() + limit;
    const tick = () => {
      if (files.every((f) => fs.existsSync(f))) return res();
      if (Date.now() > deadline) return rej(new Error('barrier timeout: ' + files.join(', ')));
      setTimeout(tick, 2);
    };
    tick();
  });
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const waitForSync = (files) => {
    const deadline = Date.now() + limit;
    while (!files.every((f) => fs.existsSync(f))) {
      if (Date.now() > deadline) throw new Error('barrier timeout: ' + files.join(', '));
      sleep(2);
    }
  };
  const marker = (role) => path.join(env.STAGE_DIR, role + '-at-cas');
  const runner = async (_executable, args) => {
    const key = ['account', 'terminal', 'agent-context', 'status', 'worktree'].includes(args[0])
      ? args[0]
      : args[1];
    if (key === 'worker-start') {
      fs.appendFileSync(env.LAUNCH_LOG, JSON.stringify({ pid: process.pid, args }) + '\\n');
    }
    const reply = responses[key];
    if (!reply) throw new Error('Unexpected fixture command: ' + args.join(' '));
    return reply;
  };
  (async () => {
    const { launchOrcaWorker, retryOrcaWorker } = await import(
      pathToFileURL(env.ORCA_EXECUTION_DIST).href
    );
    const { OrcaExecutionBackend } = await import(pathToFileURL(env.ORCA_BACKEND_DIST).href);
    const { listWorkerRecords, setRetryReservationProbe } = await import(
      pathToFileURL(path.join(path.dirname(env.ORCA_EXECUTION_DIST), 'worker-records.js')).href
    );
    await listWorkerRecords(env.PROJECT_ROOT);
    await waitForGo();
    const role = env.ROLE || 'free';
    if (env.ROLE) {
      // Park inside the reservation transaction, just before the CAS / INSERT,
      // until both processes are there (or immediately after an unrelated write
      // in single-launcher tests).
      setRetryReservationProbe(() => {
        if (env.UNRELATED_WRITE) {
          // Invalidate even the latest reader's WAL snapshot without changing custody.
          const other = new (require('node:sqlite').DatabaseSync)(env.UNRELATED_WRITE);
          try {
            other.exec('CREATE TABLE unrelated_write (id INTEGER)');
          } finally {
            other.close();
          }
        }
        fs.writeFileSync(marker(role), '');
        if (!env.SINGLE_LAUNCHER) {
          waitForSync([marker('first'), marker('second')]);
        }
      });
      if (role === 'second') await waitFor([marker('first')]);
    }
    try {
      const record = env.LAUNCH_JSON
        ? await (() => {
            const payload = JSON.parse(fs.readFileSync(env.LAUNCH_JSON, 'utf8'));
            return launchOrcaWorker(
              { ...payload.launch, instanceId: payload.launch.instanceId + '-' + role },
              payload.context,
              new OrcaExecutionBackend(runner),
            );
          })()
        : await retryOrcaWorker(
            env.RECORD_ID,
            env.PROJECT_ROOT,
            new OrcaExecutionBackend(runner),
          );
      process.stdout.write(JSON.stringify({
        ok: true,
        pid: process.pid,
        role,
        recordId: record.recordId,
        dispatchId: record.execution ? record.execution.dispatchId : null,
      }) + '\\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({
        ok: false,
        pid: process.pid,
        role,
        message: String((e && e.message) || e),
        errcodes: (() => {
          const codes = [];
          for (let c = e, d = 0; c && d < 10; c = c.cause, d++) codes.push(c.errcode ?? c.code ?? null);
          return codes;
        })(),
      }) + '\\n');
    }
  })().then(
    () => process.exit(0),
    (e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(2); },
  );
`;

/** The last JSON line a child printed. */
function lastJson(stdout: string): RetryResult {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '{}') as RetryResult;
}

/** Replies the injected child runner serves, keyed as the child dispatches them. */
async function recordedReplies(): Promise<Record<string, OrcaCommandResult>> {
  const argvByKey: Record<string, readonly string[]> = {
    account: ['account'],
    terminal: ['terminal'],
    'agent-context': ['agent-context'],
    status: ['status'],
    worktree: ['worktree'],
    'run-current': ['orchestration', 'run-current'],
    'worker-show': ['orchestration', 'worker-show'],
    'worker-start': ['orchestration', 'worker-start'],
  };
  const replies: Record<string, OrcaCommandResult> = {};
  for (const [key, argv] of Object.entries(argvByKey)) {
    replies[key] = await runOrcaFixture('orca', argv, '.');
  }
  return replies;
}

describe.skipIf(DIST_MISSING)('Orca retry reservation — real processes (T14494)', () => {
  let env: TestDbEnv;
  let launch: OrcaLaunch;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_AGENT_ID', 'fixture-coordinator');
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', realpathSync(join(env.tempDir, '.cleo-home')));
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Canonical Orca assignment', status: 'pending', priority: 'medium' },
    ]);
    const session = await requireSpawnSession(env.tempDir, 'T001');
    if (!session.ok) throw new Error(session.message);
    const projectHash = computeProjectHash(env.tempDir);
    const worktreePath = resolveTaskWorktreePath(projectHash, 'T001');
    mkdirSync(worktreePath, { recursive: true });
    const lock = acquireWorktreeTaskLock({
      projectHash,
      taskId: 'T001',
      holder: { sessionId: session.identity.sessionId, agentId: session.identity.agentId },
    });
    launch = {
      ...fixtureLaunch,
      projectId: readDeclaredProjectIdentity(env.tempDir)?.projectId ?? 'missing-project',
      projectRoot: env.tempDir,
      projectHash,
      worktreePath,
      workerSessionId: session.identity.sessionId,
      agentId: session.identity.agentId,
      lockToken: lock.record.token,
    };
    orcaFixture.launch = launch;
    orcaFixture.show = fixtureShow();
    orcaFixture.helperShows = {};
    orcaFixture.capabilities = [
      'orchestration.contract.v1',
      'orchestration.worker-stop-helpers.v1',
    ];
    fixtureRunner.mockReset().mockImplementation(runOrcaFixture);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetDbState();
    await env.cleanup();
  });

  /**
   * Launch a failed, resource-released predecessor and stage the race inputs.
   * @param name - Race directory name under the temporary project.
   */
  async function prepareRace(name: string): Promise<{
    predecessor: WorkerRecord;
    childEnv: NodeJS.ProcessEnv;
    workDir: string;
    launchLog: string;
  }> {
    orcaFixture.start = fixtureStart('failed', 1);
    const predecessor = await launchOrcaWorker(
      launch,
      fixtureContext,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(predecessor.execution).toMatchObject({ state: 'failed', dispatchId: 'ctx_fixture' });
    orcaFixture.show = fixtureReleasedShow();
    orcaFixture.start = fixtureStart('ready', 1, 'ctx_retry');
    const workDir = join(env.tempDir, name);
    const stageDir = join(workDir, 'stage');
    mkdirSync(stageDir, { recursive: true });
    const responsesFile = join(workDir, 'responses.json');
    const launchLog = join(workDir, 'launches.jsonl');
    writeFileSync(responsesFile, JSON.stringify(await recordedReplies()));
    writeFileSync(launchLog, '');
    return {
      predecessor,
      workDir,
      launchLog,
      childEnv: {
        ...process.env,
        PROJECT_ROOT: env.tempDir,
        ROLE: undefined,
        UNRELATED_WRITE: undefined,
        RECORD_ID: predecessor.recordId,
        ORCA_RESPONSES: responsesFile,
        LAUNCH_LOG: launchLog,
        STAGE_DIR: stageDir,
        ORCA_EXECUTION_DIST,
        ORCA_BACKEND_DIST,
      },
    };
  }

  /** Assert one winner, one launch from the winner's process, and one open successor. */
  async function expectSingleReservation(
    results: readonly RetryResult[],
    launchLog: string,
    predecessor: WorkerRecord,
  ): Promise<{ winner: RetryResult; loser: RetryResult }> {
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners, JSON.stringify(results)).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0] as RetryResult;
    const loser = losers[0] as RetryResult;
    expect(winner.dispatchId).toBe('ctx_retry');

    const launches = readFileSync(launchLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LaunchEntry);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.pid).toBe(winner.pid);
    expect(launches[0]?.args).toContain('--retry-of');
    expect(launches[0]?.args).toContain('ctx_fixture');

    resetDbState();
    const records = await listWorkerRecords(env.tempDir);
    expect(records).toHaveLength(2);
    const open = records.filter((record) => record.stoppedAt === null);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      recordId: winner.recordId,
      execution: { state: 'ready', dispatchId: 'ctx_retry', retryOf: 'ctx_fixture' },
    });
    const previous = records.find((record) => record.recordId === predecessor.recordId);
    expect(previous?.stoppedAt).not.toBeNull();
    expect(previous?.execution).toMatchObject({ dispatchId: 'ctx_fixture', state: 'failed' });
    return { winner, loser };
  }

  it.each([
    1, 2, 3,
  ])('free race %i: two processes retry one Dispatch at once; exactly one reserves and launches', async (round) => {
    const { predecessor, childEnv, workDir, launchLog } = await prepareRace(`free-${round}`);
    const outcomes = await runRacingChildren(
      [childEnv, childEnv].map((env) => ({ script: CHILD, env })),
      workDir,
    );
    const { loser } = await expectSingleReservation(outcomes.map(lastJson), launchLog, predecessor);
    expect(CUSTODY_REFUSALS, `loser errcodes ${JSON.stringify(loser.errcodes)}`).toContain(
      loser.message,
    );
  }, 90_000);

  it.each([
    false,
    true,
  ])('staged race: both processes park at the reservation CAS; exactly one UPDATE wins (unrelated write: %s)', async (interfere) => {
    const { predecessor, childEnv, workDir, launchLog } = await prepareRace('staged');
    const outcomes = await runRacingChildren(
      [
        { script: CHILD, env: { ...childEnv, ROLE: 'first' } },
        {
          script: CHILD,
          env: {
            ...childEnv,
            ROLE: 'second',
            UNRELATED_WRITE: interfere ? getDbPath(env.tempDir) : undefined,
          },
        },
      ],
      workDir,
    );
    const { winner, loser } = await expectSingleReservation(
      outcomes.map(lastJson),
      launchLog,
      predecessor,
    );
    // Both were parked at the CAS together. The first's read snapshot predates
    // the second's observation write, so SQLite refuses the first's UPDATE.
    expect(winner.role).toBe('second');
    expect(loser.role).toBe('first');
    expect(loser.message, `loser errcodes ${JSON.stringify(loser.errcodes)}`).toBe(
      RESERVATION_REFUSAL,
    );
  }, 90_000);

  it.each([
    false,
    true,
  ])('first launch (no predecessor, T15864): two processes race with unrelated write=%s; exactly one launches and no raw SQLITE_BUSY leaks', async (interfere) => {
    orcaFixture.start = fixtureStart('ready', 0, 'ctx_first');
    const workDir = join(env.tempDir, `first-launch-${interfere ? 'unrelated' : 'clean'}`);
    const stageDir = join(workDir, 'stage');
    mkdirSync(stageDir, { recursive: true });
    const responsesFile = join(workDir, 'responses.json');
    const launchLog = join(workDir, 'launches.jsonl');
    const launchJson = join(workDir, 'launch.json');
    writeFileSync(responsesFile, JSON.stringify(await recordedReplies()));
    writeFileSync(launchLog, '');
    writeFileSync(launchJson, JSON.stringify({ launch, context: fixtureContext }));

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PROJECT_ROOT: env.tempDir,
      ROLE: undefined,
      UNRELATED_WRITE: undefined,
      SINGLE_LAUNCHER: undefined,
      RECORD_ID: undefined,
      LAUNCH_JSON: launchJson,
      ORCA_RESPONSES: responsesFile,
      LAUNCH_LOG: launchLog,
      STAGE_DIR: stageDir,
      ORCA_EXECUTION_DIST,
      ORCA_BACKEND_DIST,
    };

    const outcomes = await runRacingChildren(
      [
        { script: CHILD, env: { ...baseEnv, ROLE: 'first' } },
        {
          script: CHILD,
          env: {
            ...baseEnv,
            ROLE: 'second',
            UNRELATED_WRITE: interfere ? getDbPath(env.tempDir) : undefined,
          },
        },
      ],
      workDir,
    );

    const results = outcomes.map(lastJson);
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners, JSON.stringify(results)).toHaveLength(1);
    expect(losers, JSON.stringify(results)).toHaveLength(1);

    const winner = winners[0] as RetryResult;
    const loser = losers[0] as RetryResult;
    expect(winner.dispatchId).toBe('ctx_first');
    expect(loser.message, `loser errcodes ${JSON.stringify(loser.errcodes)}`).toBe(
      `Execution custody already exists for ${launch.taskId}; inspect its worker record before recovery.`,
    );
    for (const code of loser.errcodes ?? []) {
      if (typeof code === 'number') {
        expect(code & 0xff).not.toBe(5);
      }
    }

    const launches = readFileSync(launchLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LaunchEntry);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.pid).toBe(winner.pid);
    expect(launches[0]?.args).not.toContain('--retry-of');

    resetDbState();
    const records = await listWorkerRecords(env.tempDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      recordId: winner.recordId,
      stoppedAt: null,
      execution: { state: 'ready', dispatchId: 'ctx_first', retryOf: null },
    });
  }, 90_000);

  it('first launch (no predecessor, T15864): an unrelated concurrent WAL commit never refuses a single fresh launch', async () => {
    orcaFixture.start = fixtureStart('ready', 0, 'ctx_first');
    const workDir = join(env.tempDir, 'first-launch-single-unrelated');
    const stageDir = join(workDir, 'stage');
    mkdirSync(stageDir, { recursive: true });
    const responsesFile = join(workDir, 'responses.json');
    const launchLog = join(workDir, 'launches.jsonl');
    const launchJson = join(workDir, 'launch.json');
    writeFileSync(responsesFile, JSON.stringify(await recordedReplies()));
    writeFileSync(launchLog, '');
    writeFileSync(launchJson, JSON.stringify({ launch, context: fixtureContext }));

    const outcomes = await runRacingChildren(
      [
        {
          script: CHILD,
          env: {
            ...process.env,
            PROJECT_ROOT: env.tempDir,
            ROLE: 'first',
            SINGLE_LAUNCHER: '1',
            UNRELATED_WRITE: getDbPath(env.tempDir),
            RECORD_ID: undefined,
            LAUNCH_JSON: launchJson,
            ORCA_RESPONSES: responsesFile,
            LAUNCH_LOG: launchLog,
            STAGE_DIR: stageDir,
            ORCA_EXECUTION_DIST,
            ORCA_BACKEND_DIST,
          },
        },
      ],
      workDir,
    );

    const results = outcomes.map(lastJson);
    expect(results).toHaveLength(1);
    const result = results[0] as RetryResult;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.dispatchId).toBe('ctx_first');

    const launches = readFileSync(launchLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LaunchEntry);
    expect(launches).toHaveLength(1);
    expect(launches[0]?.pid).toBe(result.pid);

    resetDbState();
    const records = await listWorkerRecords(env.tempDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      recordId: result.recordId,
      stoppedAt: null,
      execution: { state: 'ready', dispatchId: 'ctx_first', retryOf: null },
    });
  }, 90_000);
});
