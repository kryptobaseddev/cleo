/** T14458: durable report ingress against real stores and an injected Orca process boundary. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { OrcaExecutionBackend } from '@cleocode/adapters/orca-execution';
import type { OrcaLaunch } from '@cleocode/contracts/orca-execution.js';
import {
  orcaReplySchema,
  orcaReportMessageSchema,
  orcaReportSourceSchema,
} from '@cleocode/contracts/orca-execution.js';
import {
  computeProjectHash,
  readDeclaredProjectIdentity,
  resolveTaskWorktreePath,
} from '@cleocode/paths';
import { acquireWorktreeTaskLock, readWorktreeTaskLock } from '@cleocode/worktree';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fixtureContext,
  fixtureLaunch,
  fixtureMail,
  fixtureMbxRunner,
  fixtureReleasedShow,
  fixtureReply,
  fixtureReportDispatch,
  fixtureReportInbox,
  fixtureRunner,
  fixtureShow,
  fixtureStart,
  orcaFixture,
  runMbxFixture,
  runOrcaFixture,
} from '../../../../adapters/src/__tests__/orca-execution-fixture.js';
import { hooks } from '../../hooks/registry.js';
import { pipelineManifestAppend } from '../../memory/pipeline-manifest-sqlite.js';
import { listBackgroundJobs, registerBackgroundJob } from '../../sessions/background-jobs.js';
import { gcSessions } from '../../sessions/index.js';
import { requireSpawnSession } from '../../spawn/agent-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { tasksAgentInstances } from '../../store/schema/cleo-project/runtime.js';
import { getSession, setSessionSpawnedBy } from '../../store/session-store.js';
import { getDb, getNativeTasksDb } from '../../store/sqlite.js';
import { claimClockNow, isLiveClaim, setClaimClock } from '../../store/task-claim.js';
import { releaseOwnClaim, renewTaskClaim } from '../../task-work/claims.js';
import { ingestedWorkerReports } from '../../worktree/in-use-probe.js';
import * as ownProject from '../../worktree/own-project.js';
import { createAgentMbxClient } from '../agentmbx.js';
import {
  ingestOrcaWorkerReport,
  launchOrcaWorker,
  observeOrcaWorker,
  orchestrateOrcaWorker,
  relayOrcaWorkerReport,
  retireSettledOrcaWorkerSession,
  retryOrcaWorker,
} from '../orca-execution.js';
import {
  listWorkerRecords,
  markWorkerExited,
  reconcileWorkerExits,
  type WorkerRecord,
} from '../worker-records.js';

const REPORT =
  'Implementation complete. manifest:report-fixture\nconclusion: Implemented the assigned change.\nblocker: none\nproof: vitest worker.test.ts => exit 0\nproof: src/worker.ts';

describe('Orca canonical worker report ingress', () => {
  let env: TestDbEnv;
  let launch: OrcaLaunch;
  let record: WorkerRecord;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_AGENT_ID', 'fixture-coordinator');
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', realpathSync(join(env.tempDir, '.cleo-home')));
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Ingest worker report', status: 'pending', priority: 'medium' },
      { id: 'T002', title: 'Another task', status: 'pending', priority: 'medium' },
    ]);
    const session = await requireSpawnSession(env.tempDir, 'T001');
    if (!session.ok) throw new Error(session.message);
    const projectHash = computeProjectHash(env.tempDir);
    const worktreePath = resolveTaskWorktreePath(projectHash, 'T001');
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, 'worker-report.txt'), REPORT);
    writeFileSync(join(worktreePath, 'dirty.txt'), 'owner work');
    const lock = acquireWorktreeTaskLock({
      projectHash,
      taskId: 'T001',
      holder: { sessionId: session.identity.sessionId, agentId: session.identity.agentId },
    });
    launch = {
      ...fixtureLaunch,
      projectId: readDeclaredProjectIdentity(env.tempDir)?.projectId ?? 'missing',
      projectRoot: env.tempDir,
      projectHash,
      worktreePath,
      workerSessionId: session.identity.sessionId,
      agentId: session.identity.agentId,
      lockToken: lock.record.token,
    };
    orcaFixture.launch = launch;
    orcaFixture.start = fixtureStart();
    orcaFixture.show = fixtureShow();
    orcaFixture.inbox = fixtureReportInbox();
    orcaFixture.currentDispatch = fixtureReportDispatch();
    fixtureRunner.mockReset().mockImplementation(runOrcaFixture);
    fixtureMail.bodies.clear();
    fixtureMail.failBefore = false;
    fixtureMail.loseAck = false;
    fixtureMbxRunner.mockReset().mockImplementation(runMbxFixture);
    record = await launchOrcaWorker(
      launch,
      fixtureContext,
      new OrcaExecutionBackend(fixtureRunner),
    );
    const manifest = await pipelineManifestAppend(
      {
        id: 'report-fixture',
        file: 'report-fixture.md',
        title: 'Worker result',
        date: '2026-11-11',
        status: 'completed',
        agent_type: 'implementation',
        topics: ['orca'],
        actionable: false,
        linked_tasks: ['T001'],
      },
      env.tempDir,
    );
    expect(manifest.success).toBe(true);
    fixtureRunner.mockClear();
  });

  afterEach(async () => {
    setClaimClock(null);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  async function ingest(): Promise<WorkerRecord> {
    return ingestOrcaWorkerReport(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
      'msg_report',
      createAgentMbxClient(fixtureMbxRunner),
    );
  }

  async function expectCustody(grant: 'held' | 'released' = 'held'): Promise<void> {
    const task = await env.accessor.loadSingleTask('T001');
    expect(task?.status).toBe(grant === 'held' ? 'active' : 'pending');
    expect(task?.verification?.gates?.implemented).not.toBe(true);
    if (grant === 'released') expect(task?.claim).toBeUndefined();
    else
      expect(task?.claim).toMatchObject({
        sessionId: launch.workerSessionId,
        agentId: launch.agentId,
      });
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    expect(readFileSync(join(launch.worktreePath, 'dirty.txt'), 'utf8')).toBe('owner work');
    const [stored] = await listWorkerRecords(env.tempDir);
    expect(stored).toMatchObject({
      pid: null,
      pgid: null,
      stoppedAt: null,
      execution: record.execution,
    });
    expect(fixtureRunner.mock.calls.map(([, args]) => args[1])).not.toContain('check');
    expect(
      fixtureRunner.mock.calls.every(([, args]) =>
        ['inbox', 'dispatch-show', 'worker-show'].includes(args[1] ?? ''),
      ),
    ).toBe(true);
  }

  it('T15886 releases the completed dispatch once so round two can claim immediately', async () => {
    const { taskClaim } = await import('../../tasks/engine-wrap-ops.js');
    const second = await requireSpawnSession(env.tempDir, 'T002');
    if (!second.ok) throw new Error(second.message);
    const before = (await env.accessor.loadSingleTask('T001'))?.claim;
    fixtureMail.failBefore = true;
    expect((await ingest()).reportDelivery?.state).toBe('pending');
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    vi.stubEnv('CLEO_SESSION_ID', second.identity.sessionId);
    vi.stubEnv('CLEO_AGENT_ID', second.identity.agentId);
    const acquired = await taskClaim(env.tempDir, { taskId: 'T001' });
    expect(acquired.success).toBe(true);
    const next = (await env.accessor.loadSingleTask('T001'))?.claim;
    expect(next?.sessionId).toBe(second.identity.sessionId);
    expect(next?.epoch).toBeGreaterThan(before?.epoch ?? 0);
    fixtureMail.failBefore = false;
    expect((await ingest()).reportDelivery?.state).toBe('delivered');
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(next);
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['orca_worker_claim_released'],
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.sessionId).toBe(launch.workerSessionId);
    expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({
      dispatchId: 'ctx_fixture',
      epoch: before?.epoch,
    });
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    expect(readFileSync(join(launch.worktreePath, 'dirty.txt'), 'utf8')).toBe('owner work');
  });

  it('T15886 ingests a late report without stopping a successor server for the same task', async () => {
    // No PIDs. Exercise the real job registry and cleanup without spawning a server.
    for (const sessionId of [launch.workerSessionId, 'ses_successor']) {
      await registerBackgroundJob(env.tempDir, {
        sessionId,
        command: 'node server.js',
        purpose: 'dispatch server',
        restartHint: 'cleo run --class server -- node server.js',
        server: {
          taskId: launch.taskId,
          argv: ['node', 'server.js'],
          cwd: env.tempDir,
          logPath: join(env.tempDir, 'server.log'),
          heapMb: 256,
          ceilingBytes: 1024 ** 3,
          idleMs: 60_000,
          ttlMs: 60_000,
          graceMs: 300,
          ownerPid: null,
          serverPid: null,
          serverStartedAtMs: null,
          supervisorStartedAtMs: null,
          stoppedAt: null,
          stopReason: null,
          peakFootprintBytes: 0,
        },
      });
    }
    expect(await listBackgroundJobs(env.tempDir)).toHaveLength(2);
    await ingest();
    await ingest();
    expect((await listBackgroundJobs(env.tempDir)).map((job) => job.sessionId)).toEqual([
      'ses_successor',
    ]);
  });

  it.each([
    'claim',
    'start',
  ])('T15886 settles after the dispatched worker repeats %s', async (command) => {
    vi.stubEnv('CLEO_SESSION_ID', launch.workerSessionId);
    vi.stubEnv('CLEO_AGENT_ID', launch.agentId);
    const before = (await env.accessor.loadSingleTask('T001'))?.claim;
    if (command === 'claim') {
      const { taskClaim } = await import('../../tasks/engine-wrap-ops.js');
      expect((await taskClaim(env.tempDir, { taskId: 'T001' })).success).toBe(true);
    } else {
      const { startTask } = await import('../../task-work/index.js');
      await startTask('T001', env.tempDir, env.accessor);
    }
    const after = (await env.accessor.loadSingleTask('T001'))?.claim;
    expect(after?.epoch).toBe((before?.epoch ?? 0) + 1);
    await expect(
      env.accessor.claimTask('T001', {
        sessionId: launch.workerSessionId,
        agentId: launch.agentId,
        mode: 'renew',
        expectedEpoch: before?.epoch,
      }),
    ).rejects.toMatchObject({ code: 35, details: { field: 'claimEpoch' } });
    expect((await ingest()).reportDelivery?.state).toBe('delivered');
    await expectCustody('released');
  });

  it('T15886 rolls back a reacquire when the dispatch epoch cannot advance', async () => {
    const before = (await env.accessor.loadSingleTask('T001'))?.claim;
    getNativeTasksDb(env.tempDir)!.exec(
      "CREATE TRIGGER skip_epoch BEFORE UPDATE OF metadata_json ON tasks_agent_instances WHEN json_extract(NEW.metadata_json, '$.dispatchClaimEpoch') > json_extract(OLD.metadata_json, '$.dispatchClaimEpoch') BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(
      env.accessor.claimTask('T001', {
        sessionId: launch.workerSessionId,
        agentId: launch.agentId,
        mode: 'acquire',
      }),
    ).rejects.toThrow('Worker claim changed during acquisition');
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(before);
    expect((await ingest()).reportDelivery?.state).toBe('delivered');
  });

  it.each([
    'release',
    'expiry',
    'force',
  ])('T15886 refuses a delayed report for a later grant to the same worker after %s', async (reason) => {
    if (reason === 'release')
      await releaseOwnClaim(env.accessor, 'T001', launch.workerSessionId, launch.agentId);
    if (reason === 'expiry') setClaimClock(() => Date.now() + 86_400_000);
    const replacement = await env.accessor.claimTask('T001', {
      sessionId: launch.workerSessionId,
      agentId: launch.agentId,
      mode: reason === 'force' ? 'force' : 'acquire',
      now: claimClockNow(),
    });
    expect(isLiveClaim(replacement ?? undefined)).toBe(true);
    // Reacquiring a replacement grant cannot reattach the old dispatch.
    const current = await env.accessor.claimTask('T001', {
      sessionId: launch.workerSessionId,
      agentId: launch.agentId,
      mode: 'acquire',
      now: claimClockNow(),
    });
    await expect(ingest()).rejects.toThrow(/claim/);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(current);
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    expect(fixtureMail.bodies.size).toBe(0);
  });

  it('T15886 retains the original claim when a legacy dispatch has no epoch', async () => {
    (await getDb(env.tempDir))
      .update(tasksAgentInstances)
      .set({
        metadataJson: sql`json_remove(${tasksAgentInstances.metadataJson}, '$.dispatchClaimEpoch')`,
      })
      .where(eq(tasksAgentInstances.id, record.recordId))
      .run();
    expect((await ingest()).report?.event.outcome).toBe('succeeded');
    await expectCustody();
  });

  it('T15886 rolls the claim, report and delivery back together on audit failure', async () => {
    getNativeTasksDb(env.tempDir)!.exec(
      "CREATE TRIGGER reject_release BEFORE INSERT ON tasks_audit_log WHEN NEW.action='orca_worker_claim_released' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END",
    );
    await expect(ingest()).rejects.toThrow(/fixture audit failure|insert into .*tasks_audit_log/i);
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    expect(fixtureMail.bodies.size).toBe(0);
    await expectCustody();
  });

  it('keeps a blocked result the Orca worker stored itself after its resources are released (T16367)', async () => {
    const { storeWorkerResult } = await import('../worker-result.js');
    const text =
      'Implementation blocked. manifest:none\nconclusion: Nothing changed.\nblocker: No registry access.\nproof: src/worker.ts';
    expect(await storeWorkerResult(launch.workerSessionId, text, env.tempDir)).toMatchObject({
      success: true,
    });
    orcaFixture.show = fixtureReleasedShow();
    const exited = await observeOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(exited.report).toBeUndefined();
    expect(exited.result).toMatchObject({
      status: 'blocked',
      source: 'report',
      report: { blocker: 'No registry access.' },
    });
  });

  it('keeps report and resource evidence separate from task acceptance', async () => {
    const stop = vi.spyOn(hooks, 'dispatch');
    const settled = await ingest();
    expect(settled.report).toMatchObject({
      manifestId: 'report-fixture',
      reportText: REPORT,
      reportDigest: createHash('sha256').update(REPORT).digest('hex'),
      event: {
        messageId: 'msg_report',
        runtimeId: fixtureContext.runtimeId,
        runId: 'run_fixture',
        orcaTaskId: 'task_fixture',
        dispatchId: 'ctx_fixture',
        body: 'Implemented the change. Checks passed. Review remains.',
      },
    });
    expect(settled.report?.manifestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect((await listWorkerRecords(env.tempDir))[0]).toEqual(settled);
    expect(
      await markWorkerExited({ instanceId: record.instanceId }, undefined, env.tempDir),
    ).toMatchObject({ emitted: false });
    expect(await reconcileWorkerExits(env.tempDir, () => false)).toEqual([]);
    expect(stop).not.toHaveBeenCalledWith('SubagentStop', expect.anything());
    await expectCustody('released');
  });

  it('names only an ingested report digest for worktree disposal (T14688)', async () => {
    // The fixture store has no tracked project.json, so the own-project check
    // would fail closed; this test is about which digests are named.
    const ownStore = vi.spyOn(ownProject, 'isOwnProjectStore').mockReturnValue(true);
    const digest = createHash('sha256').update(REPORT).digest('hex');
    // Un-ingested: the worker record exists but CLEO read no report.
    expect(
      (await ingestedWorkerReports(env.tempDir, [launch.worktreePath]))(launch.worktreePath),
    ).toEqual([]);
    // Rejected (blocked): nothing is stored, so its temp/ copy keeps the worktree.
    writeFileSync(
      join(launch.worktreePath, 'worker-report.txt'),
      REPORT.replace('complete.', 'blocked.').replace('blocker: none', 'blocker: tests failed'),
    );
    await expect(ingest()).rejects.toMatchObject({ code: 'E_ORCA_REPORT_OUTCOME' });
    expect(
      (await ingestedWorkerReports(env.tempDir, [launch.worktreePath]))(launch.worktreePath),
    ).toEqual([]);
    // Ingested: the stored digest is named for this checkout only.
    writeFileSync(join(launch.worktreePath, 'worker-report.txt'), REPORT);
    await ingest();
    const lookup = await ingestedWorkerReports(env.tempDir, [launch.worktreePath]);
    expect(lookup(launch.worktreePath)).toEqual([digest]);
    expect(lookup(join(launch.worktreePath, '..', 'T002'))).toEqual([]);
    // T14687: no candidate checkout reads nothing, not even the own-project check.
    ownStore.mockClear();
    expect((await ingestedWorkerReports(env.tempDir, []))(launch.worktreePath)).toEqual([]);
    expect(ownStore).not.toHaveBeenCalled();
  });

  it.each([
    199, 200, 529,
  ])('ingests the exact report behind %i newer inbox messages', async (newerMessages) => {
    orcaFixture.inbox = fixtureReportInbox({}, newerMessages);
    expect((await ingest()).report?.event.messageId).toBe('msg_report');
    const inboxCalls = fixtureRunner.mock.calls.filter(([, args]) => args[1] === 'inbox');
    expect(inboxCalls.map(([, args]) => args[args.indexOf('--limit') + 1])).toEqual(
      newerMessages < 200 ? ['200'] : newerMessages < 400 ? ['200', '400'] : ['200', '400', '800'],
    );
    await expectCustody('released');
  });

  it('exhausts history before refusing a message id that is absent', async () => {
    orcaFixture.inbox = fixtureReportInbox({ messageId: 'msg_other' }, 529);
    await expect(ingest()).rejects.toMatchObject({
      code: 'E_ORCA_REPORT_SOURCE',
      message: expect.stringContaining('absent from the exhausted Run inbox'),
      fix: expect.stringContaining('run:run_fixture'),
    });
    expect(fixtureRunner.mock.calls.filter(([, args]) => args[1] === 'inbox')).toHaveLength(3);
    await expectCustody();
  });

  it('does not claim absence when its bounded history search is incomplete', async () => {
    fixtureRunner.mockImplementation(async (...args) => {
      if (args[1][1] !== 'inbox') return runOrcaFixture(...args);
      const source = orcaReportSourceSchema.parse(JSON.parse(orcaFixture.inbox.stdout));
      const limit = Number(args[1][args[1].indexOf('--limit') + 1]);
      source.result.messages = Array.from({ length: limit }, (_, index) => ({
        id: `noise_${index}`,
      }));
      return { ...orcaFixture.inbox, stdout: JSON.stringify(source) };
    });
    await expect(ingest()).rejects.toMatchObject({
      code: 'E_ORCA_REPORT_SOURCE',
      message: expect.stringContaining('older history remains unsearched'),
      fix: expect.stringContaining('--limit 25600'),
    });
    expect(fixtureRunner.mock.calls).toHaveLength(7);
    await expectCustody();
  });

  it('ignores unrelated malformed inbox rows but validates the target row', async () => {
    const source = orcaReportSourceSchema.parse(JSON.parse(orcaFixture.inbox.stdout));
    source.result.messages?.unshift(
      null,
      42,
      'unrelated',
      {},
      { id: 'msg_unrelated', body: false },
    );
    orcaFixture.inbox = { ...orcaFixture.inbox, stdout: JSON.stringify(source) };
    expect((await ingest()).report?.event.messageId).toBe('msg_report');
    source.result.messages = [{ id: 'msg_report', body: false }];
    orcaFixture.inbox = { ...orcaFixture.inbox, stdout: JSON.stringify(source) };
    await expect(ingest()).rejects.toMatchObject({
      code: 'E_ORCA_REPORT_SOURCE',
      message: expect.stringContaining('body'),
    });
    await expectCustody('released');
  });

  it.each([
    'command failure',
    'invalid JSON',
    'schema issues',
    'runtime drift',
    'missing messages',
    'malformed target',
    'malformed payload',
    'transport failure',
  ])('retains subprocess diagnostics in the public refusal for %s', async (reason) => {
    orcaFixture.inbox = { ...orcaFixture.inbox, stderr: 'source diagnostic', exitCode: 17 };
    let issue = 'did not exit successfully';
    if (reason === 'invalid JSON') {
      orcaFixture.inbox.stdout = '{broken';
      issue = 'JSON';
    } else if (reason === 'schema issues') {
      orcaFixture.inbox.stdout = JSON.stringify({ ok: true, _meta: { runtimeId: 42 }, result: {} });
      issue = 'runtimeId';
    } else if (reason === 'runtime drift') {
      orcaFixture.inbox = {
        ...fixtureReportInbox({ runtimeId: 'runtime_other' }),
        stderr: 'source diagnostic',
      };
      issue = 'runtime_other';
    } else if (reason === 'missing messages') {
      const source = orcaReportSourceSchema.parse(JSON.parse(orcaFixture.inbox.stdout));
      delete source.result.messages;
      orcaFixture.inbox = { ...orcaFixture.inbox, stdout: JSON.stringify(source), exitCode: 0 };
      issue = 'messages array';
    } else if (reason === 'malformed target' || reason === 'malformed payload') {
      const source = orcaReportSourceSchema.parse(JSON.parse(orcaFixture.inbox.stdout));
      const message = orcaReportMessageSchema.parse(source.result.messages?.[0]);
      source.result.messages =
        reason === 'malformed target'
          ? [{ id: 'msg_report', body: false }]
          : [{ ...message, payload: '{broken' }];
      orcaFixture.inbox = { ...orcaFixture.inbox, stdout: JSON.stringify(source), exitCode: 0 };
      issue = reason === 'malformed target' ? 'body' : 'report-path payload';
    } else if (reason === 'transport failure') {
      orcaFixture.inbox.exitCode = null;
    }
    const refused = await orchestrateOrcaWorker(
      { action: 'ingest-report', recordId: record.recordId, messageId: 'msg_report' },
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(refused).toMatchObject({
      success: false,
      error: {
        code: 'E_ORCA_REPORT_SOURCE',
        message: expect.stringContaining(`"exitCode":${orcaFixture.inbox.exitCode}`),
      },
    });
    expect(refused).toMatchObject({
      error: { message: expect.stringContaining('source diagnostic') },
    });
    expect(refused).toMatchObject({ error: { message: expect.stringContaining(issue) } });
    await expectCustody();
  });

  it('deduplicates concurrent delivery, CLI restart and a second event for the same logical report', async () => {
    const [first, concurrent] = await Promise.all([ingest(), ingest()]);
    expect(concurrent.report).toEqual(first.report);
    rmSync(join(launch.worktreePath, 'worker-report.txt'));
    expect((await ingest()).report).toEqual(first.report);
    writeFileSync(join(launch.worktreePath, 'worker-report.txt'), REPORT);
    orcaFixture.inbox = fixtureReportInbox({ messageId: 'msg_duplicate' });
    const duplicate = await ingestOrcaWorkerReport(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
      'msg_duplicate',
      createAgentMbxClient(fixtureMbxRunner),
    );
    expect(duplicate.report).toEqual(first.report);
    const observed = await observeOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(observed.report).toEqual(first.report);
    expect(await listWorkerRecords(env.tempDir)).toHaveLength(1);
  });

  it.each([
    ['missing proof', REPORT.replace(/\nproof: .*/g, ''), 'E_WORKER_REPORT_PROOF'],
    ['invalid proof', REPORT.replace('=> exit 0', '=> exit 1'), 'E_WORKER_REPORT_PROOF'],
    [
      'placeholder proof',
      REPORT.replace('vitest worker.test.ts => exit 0', '<cmd> => exit 0'),
      'E_WORKER_REPORT_PROOF',
    ],
    ['oversized report', REPORT.replace('assigned change.', 'word '.repeat(120)), 'E_VALIDATION'],
    ['wrong protocol', REPORT.replace('Implementation', 'Research'), 'E_ORCA_REPORT_OUTCOME'],
    [
      'blocked work',
      REPORT.replace('complete.', 'blocked.').replace('blocker: none', 'blocker: tests failed'),
      'E_ORCA_REPORT_OUTCOME',
    ],
    [
      'missing manifest',
      REPORT.replace('manifest:report-fixture', 'manifest:absent'),
      'E_ORCA_REPORT_MANIFEST',
    ],
  ])('refuses %s without changing task or resource state', async (_reason, report, code) => {
    writeFileSync(join(launch.worktreePath, 'worker-report.txt'), report);
    await expect(ingest()).rejects.toMatchObject({ code });
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    await expectCustody();
  });

  it.each([
    ['wrong runtime', { runtimeId: 'runtime_other' }],
    ['wrong Run', { runId: 'run_other' }],
    ['wrong Task', { orcaTaskId: 'task_other' }],
    ['stale Dispatch', { dispatchId: 'ctx_old' }],
    ['failed outcome', { outcome: 'failed' as const }],
  ])('refuses %s even when the canonical report claims success', async (_reason, change) => {
    orcaFixture.inbox = fixtureReportInbox(change);
    await expect(ingest()).rejects.toThrow();
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    await expectCustody();
  });

  it.each([
    'ctx_replacement',
    'cancelled',
    'wrong-sender',
    'old-contract',
    'unparseable',
    'missing-path',
  ])('refuses unproven current delivery: %s', async (reason) => {
    if (reason === 'ctx_replacement') orcaFixture.currentDispatch = fixtureReportDispatch(reason);
    else if (reason === 'cancelled')
      orcaFixture.currentDispatch = fixtureReportDispatch('ctx_fixture', reason);
    else if (reason === 'unparseable')
      orcaFixture.inbox = { stdout: '{broken', stderr: '', exitCode: 0 };
    else {
      const source = orcaReportSourceSchema.parse(JSON.parse(orcaFixture.inbox.stdout));
      const message = orcaReportMessageSchema.parse(source.result.messages?.[0]);
      if (reason === 'wrong-sender') {
        message.from_handle = 'term_other';
        message.sender_pane_key = 'pane_other';
      }
      if (reason === 'old-contract') message.delivery_contract = 'legacy';
      if (reason === 'missing-path')
        message.payload = JSON.stringify({
          taskId: 'task_fixture',
          dispatchId: 'ctx_fixture',
          outcome: 'succeeded',
        });
      source.result.messages = [message];
      orcaFixture.inbox = { stdout: JSON.stringify(source), stderr: '', exitCode: 0 };
    }
    await expect(ingest()).rejects.toThrow();
    await expectCustody();
  });

  it('refuses a missing report or an escaping symlink instead of parsing transport prose', async () => {
    rmSync(join(launch.worktreePath, 'worker-report.txt'));
    await expect(ingest()).rejects.toMatchObject({ code: 'E_ORCA_REPORT_FILE' });
    writeFileSync(join(env.tempDir, 'outside-report'), REPORT);
    symlinkSync(
      join(env.tempDir, 'outside-report'),
      join(launch.worktreePath, 'worker-report.txt'),
    );
    await expect(ingest()).rejects.toMatchObject({ code: 'E_ORCA_REPORT_FILE' });
    await expectCustody();
  });

  it('refuses replacing a settled logical report with a different event or proof', async () => {
    const first = await ingest();
    orcaFixture.inbox = fixtureReportInbox({ messageId: 'msg_changed' });
    writeFileSync(
      join(launch.worktreePath, 'worker-report.txt'),
      REPORT.replace('src/worker.ts', 'src/changed.ts'),
    );
    await expect(
      ingestOrcaWorkerReport(
        record.recordId,
        env.tempDir,
        new OrcaExecutionBackend(fixtureRunner),
        'msg_changed',
        createAgentMbxClient(fixtureMbxRunner),
      ),
    ).rejects.toThrow('different worker report');
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toEqual(first.report);
    await expectCustody('released');
  });

  it.each([
    'wrong task',
    'unfinished',
    'wrong protocol',
  ])('refuses a manifest with %s', async (reason) => {
    const manifest = await pipelineManifestAppend(
      {
        id: 'wrong-report',
        file: 'wrong-report.md',
        title: 'Another result',
        date: '2026-11-11',
        status: reason === 'unfinished' ? 'partial' : 'completed',
        agent_type: reason === 'wrong protocol' ? 'research' : 'implementation',
        topics: [],
        actionable: false,
        linked_tasks: [reason === 'wrong task' ? 'T002' : 'T001'],
      },
      env.tempDir,
    );
    expect(manifest.success).toBe(true);
    writeFileSync(
      join(launch.worktreePath, 'worker-report.txt'),
      REPORT.replace('report-fixture', 'wrong-report'),
    );
    await expect(ingest()).rejects.toMatchObject({
      code: 'E_ORCA_REPORT_MANIFEST',
      fix: expect.stringContaining(
        'completed implementation manifest whose linked_tasks includes T001',
      ),
    });
    await expectCustody();
  });

  it('accepts the assigned task anywhere in the manifest linked_tasks', async () => {
    const manifest = await pipelineManifestAppend(
      {
        id: 'multi-task-report',
        file: 'multi-task-report.md',
        title: 'Multiple task result',
        date: '2026-11-11',
        status: 'completed',
        agent_type: 'implementation',
        topics: ['orca'],
        actionable: false,
        linked_tasks: ['T002', 'T001'],
      },
      env.tempDir,
    );
    expect(manifest.success).toBe(true);
    writeFileSync(
      join(launch.worktreePath, 'worker-report.txt'),
      REPORT.replace('report-fixture', 'multi-task-report'),
    );
    expect((await ingest()).report?.manifestId).toBe('multi-task-report');
    await expectCustody('released');
  });

  it.each([
    'before validation',
    'before commit',
  ])('refuses a claim that expires %s', async (when) => {
    const expire = () => setClaimClock(() => Date.now() + 86_400_000);
    if (when === 'before validation') expire();
    else {
      const manifests = await import('../../memory/pipeline-manifest-sqlite.js');
      const read = manifests.readManifestEntries;
      vi.spyOn(manifests, 'readManifestEntries').mockImplementationOnce(async (...args) => {
        const entries = await read(...args);
        expire();
        return entries;
      });
    }
    await expect(ingest()).rejects.toThrow(/claim/);
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    setClaimClock(null);
    await expectCustody();
  });

  it('retains report settlement when an earlier resource observation returns after ingestion', async () => {
    const backend = new OrcaExecutionBackend(fixtureRunner);
    const records = await import('../worker-records.js');
    const update = records.updateWorkerExecution;
    let settled: WorkerRecord | undefined;
    vi.spyOn(records, 'updateWorkerExecution').mockImplementationOnce(async (...args) => {
      settled = await ingest();
      return update(...args);
    });
    const observed = await observeOrcaWorker(record.recordId, env.tempDir, backend);
    expect(observed.report).toEqual(settled?.report);
    expect(observed.report?.reportText).toBe(REPORT);
    expect(observed.stoppedAt).toBeNull();
  });

  it('refuses a worker record read under a different portable project identity', async () => {
    const paths = await import('@cleocode/paths');
    const identity = paths.readDeclaredProjectIdentity(env.tempDir);
    if (!identity) throw new Error('Missing fixture project');
    vi.spyOn(paths, 'readDeclaredProjectIdentity').mockReturnValue({
      ...identity,
      projectId: 'project_other',
    });
    await expect(ingest()).rejects.toMatchObject({ code: 'E_ORCA_REPORT_IDENTITY' });
    expect((await listWorkerRecords(env.tempDir))[0]?.report).toBeUndefined();
    await expectCustody();
  });

  it.each([
    'report-first',
    'release-first',
  ])('settles PID-less resource exit and report independently: %s', async (order) => {
    const stop = vi.spyOn(hooks, 'dispatch');
    if (order === 'report-first') await ingest();
    orcaFixture.show = fixtureReleasedShow();
    const exited = await observeOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(exited).toMatchObject({
      pid: null,
      pgid: null,
      resourceRelease: { dispatchId: 'ctx_fixture' },
      execution: { resourceState: 'stopped' },
    });
    expect(exited.stoppedAt).toBe(exited.resourceRelease?.releasedAt);
    expect(exited.resourceRelease?.receipt).toBe(orcaFixture.show.stdout);
    if (order === 'release-first') expect(exited.report).toBeUndefined();
    // T16367: a derived result gives way to the report that arrives after the release.
    expect(exited.result).toMatchObject(
      order === 'release-first'
        ? { status: 'partial', source: 'derived' }
        : { status: 'complete', source: 'report', manifestId: 'report-fixture' },
    );
    const settled = await ingest();
    expect(settled.result).toMatchObject({ status: 'complete', source: 'report' });
    expect(settled.report?.reportText).toBe(REPORT);
    expect(settled.reportDelivery?.state).toBe('delivered');
    await observeOrcaWorker(record.recordId, env.tempDir, new OrcaExecutionBackend(fixtureRunner));
    const stops = stop.mock.calls.filter(([event]) => event === 'SubagentStop');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.[2]).toMatchObject({
      taskId: 'T001',
      status: 'partial',
      metadata: { pid: null, backend: 'orca', dispatchId: 'ctx_fixture' },
    });
    expect((await env.accessor.loadSingleTask('T001'))?.status).toBe('pending');
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    expect(readFileSync(join(launch.worktreePath, 'dirty.txt'), 'utf8')).toBe('owner work');
    expect(fixtureMail.bodies.size).toBe(1);
  });

  it.each([
    'owned',
    'retained',
    'unknown',
    'foreign-release',
  ])('keeps a done chat worker open without exact resource exit proof: %s', async (state) => {
    await ingest();
    const stop = vi.spyOn(hooks, 'dispatch');
    const source = orcaReplySchema.parse(JSON.parse(fixtureReleasedShow().stdout));
    if (!source.result?.worker || !source.result.projection?.resource || !source.result.observation)
      throw new Error('Incomplete release fixture');
    source.result.worker.state = 'completed';
    if (state === 'foreign-release')
      source.result.projection.resource.ownerDispatchId = 'ctx_foreign';
    else {
      source.result.projection.resource.state = state;
      source.result.observation.status = 'live';
    }
    orcaFixture.show = fixtureReply(source.result);
    const observed = await observeOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    expect(observed.stoppedAt).toBeNull();
    expect(observed.resourceRelease).toBeUndefined();
    expect(stop.mock.calls.filter(([event]) => event === 'SubagentStop')).toHaveLength(0);
    expect(observed.reportDelivery?.state).toBe('delivered');
  });

  it('retains custody after physical exit and retires it atomically for an exact retry', async () => {
    orcaFixture.show = fixtureReleasedShow();
    const exited = await observeOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    await expect(
      launchOrcaWorker(launch, fixtureContext, new OrcaExecutionBackend(fixtureRunner)),
    ).rejects.toThrow('custody already exists');
    orcaFixture.start = fixtureStart('ready', 0, 'ctx_retry');
    const retry = await retryOrcaWorker(
      record.recordId,
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
    );
    const predecessor = (await listWorkerRecords(env.tempDir)).find(
      (worker) => worker.recordId === record.recordId,
    );
    expect(predecessor?.stoppedAt).toBe(exited.stoppedAt);
    expect(predecessor?.retiredAt).toBeDefined();
    expect(retry.execution?.retryOf).toBe('ctx_fixture');
    expect(retry.resourceRelease).toBeUndefined();
    expect(retry.reportDelivery).toBeUndefined();
  });

  async function reopenForReview() {
    await ingest();
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    await env.accessor.claimTask('T001', {
      sessionId: launch.workerSessionId,
      agentId: launch.agentId,
      mode: 'acquire',
    });
  }

  it('retires a settled Orca session only after release, report and claim release (T14690 AC1)', async () => {
    const session = launch.workerSessionId;
    await setSessionSpawnedBy(session, 'ses_fixture_coordinator', env.tempDir);
    const sweep = (days: number) =>
      gcSessions(
        env.tempDir,
        { maxAgeDays: 3, workers: true, dryRun: true },
        { callerSessionId: null, now: Date.now() + days * 86_400_000 },
      );
    // Unreleased custody: never retired, and never swept however idle.
    await reopenForReview();
    expect((await sweep(10)).orphaned).toEqual([]);
    orcaFixture.show = fixtureReleasedShow();
    const backend = new OrcaExecutionBackend(fixtureRunner);
    // Released with a report, but the claim lives: a follow-up dispatch reopened
    // on this worker keeps the same session and claim, so nothing is retired.
    await observeOrcaWorker(record.recordId, env.tempDir, backend);
    expect((await getSession(session, env.tempDir))?.status).toBe('active');
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    // Released custody is now sweepable once idle past the bound.
    expect((await sweep(10)).orphaned).toEqual([session]);
    // The claim is released (task closed or reassigned): the next observation retires.
    expect(await releaseOwnClaim(env.accessor, 'T001', session, launch.agentId)).toBe(true);
    await observeOrcaWorker(record.recordId, env.tempDir, backend);
    expect((await getSession(session, env.tempDir))?.status).toBe('orphaned');
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')).toBeNull();
  });

  it('keeps a done worker whose lease expired so a follow-up can renew and retry (T14690 AC1)', async () => {
    const session = launch.workerSessionId;
    await setSessionSpawnedBy(session, 'ses_fixture_coordinator', env.tempDir);
    await reopenForReview();
    orcaFixture.show = fixtureReleasedShow();
    const backend = new OrcaExecutionBackend(fixtureRunner);
    await observeOrcaWorker(record.recordId, env.tempDir, backend);
    // Review takes longer than the lease: the claim expires but is not released.
    const later = Date.now() + 86_400_000;
    setClaimClock(() => later);
    await observeOrcaWorker(record.recordId, env.tempDir, backend);
    expect((await getSession(session, env.tempDir))?.status).toBe('active');
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    expect(isLiveClaim((await env.accessor.loadSingleTask('T001'))?.claim)).toBe(false);
    // The follow-up renews its claim (renewal stamps the wall clock), then
    // retries; the retry's own observation keeps the session too.
    setClaimClock(null);
    await renewTaskClaim(env.accessor, 'T001', { sessionId: session, agentId: launch.agentId });
    orcaFixture.start = fixtureStart('ready', 0, 'ctx_retry');
    const retry = await retryOrcaWorker(record.recordId, env.tempDir, backend);
    expect(retry.execution?.retryOf).toBe('ctx_fixture');
    expect(retry.sessionId).toBe(session);
    expect((await getSession(session, env.tempDir))?.status).toBe('active');
    expect(readWorktreeTaskLock(launch.projectHash, 'T001')?.token).toBe(launch.lockToken);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(session);
  });

  it('never retires an Orca session that a retry successor shares (T14690 AC1)', async () => {
    const session = launch.workerSessionId;
    await setSessionSpawnedBy(session, 'ses_fixture_coordinator', env.tempDir);
    await reopenForReview();
    orcaFixture.show = fixtureReleasedShow();
    const backend = new OrcaExecutionBackend(fixtureRunner);
    await observeOrcaWorker(record.recordId, env.tempDir, backend);
    orcaFixture.start = fixtureStart('ready', 0, 'ctx_retry');
    const retry = await retryOrcaWorker(record.recordId, env.tempDir, backend);
    expect(retry.sessionId).toBe(session);
    const [predecessor] = (await listWorkerRecords(env.tempDir)).filter(
      (w) => w.recordId === record.recordId,
    );
    if (!predecessor) throw new Error('Missing predecessor');
    expect(await releaseOwnClaim(env.accessor, 'T001', session, launch.agentId)).toBe(true);
    expect(await retireSettledOrcaWorkerSession(predecessor, env.tempDir)).toBe(false);
    expect((await getSession(session, env.tempDir))?.status).toBe('active');
  });

  it('keeps a legacy worker without leadMailbox readable after report ingestion', async () => {
    (await getDb(env.tempDir))
      .update(tasksAgentInstances)
      .set({ metadataJson: sql`json_remove(${tasksAgentInstances.metadataJson}, '$.leadMailbox')` })
      .where(eq(tasksAgentInstances.id, record.recordId))
      .run();
    expect((await listWorkerRecords(env.tempDir))[0]?.leadMailbox).toBeNull();

    const settled = await ingest();
    expect(settled.reportDelivery).toMatchObject({ mailbox: null, state: 'pending' });
    expect(settled.reportDelivery?.lastError).toContain('No valid lead mailbox');
    expect(settled.report?.reportText).toBe(REPORT);
    expect(await listWorkerRecords(env.tempDir)).toEqual([settled]);
    expect(fixtureMbxRunner).not.toHaveBeenCalled();
  });

  it.each([
    'direct',
    'CLI',
  ])('delivers one logical report through %s ingress and repeated notifications', async (ingress) => {
    if (ingress === 'CLI') {
      const result = await orchestrateOrcaWorker(
        { action: 'ingest-report', recordId: record.recordId, messageId: 'msg_report' },
        env.tempDir,
        new OrcaExecutionBackend(fixtureRunner),
        createAgentMbxClient(fixtureMbxRunner),
      );
      expect(result.success).toBe(true);
    } else await ingest();
    const [first] = await listWorkerRecords(env.tempDir);
    if (!first) throw new Error('Missing stored report fixture');
    const key = `cleo-orca-report:${createHash('sha256')
      .update(
        JSON.stringify([fixtureContext.runtimeId, 'run_fixture', 'ctx_fixture', 'msg_report']),
      )
      .digest('hex')}`;
    expect(first.reportDelivery).toMatchObject({
      key,
      mailbox: 'fixture-lead',
      state: 'delivered',
      messageId: 'mbx-1',
    });
    const orcaCalls = fixtureRunner.mock.calls.length;
    const relayed = await orchestrateOrcaWorker(
      { action: 'relay-report', recordId: record.recordId },
      env.tempDir,
      new OrcaExecutionBackend(fixtureRunner),
      createAgentMbxClient(fixtureMbxRunner),
    );
    expect(relayed.success).toBe(true);
    expect(fixtureRunner).toHaveBeenCalledTimes(orcaCalls);
    await ingest();
    expect(fixtureMbxRunner).toHaveBeenCalledTimes(1);
    expect([...fixtureMail.bodies.values()]).toEqual([REPORT]);
    const args = fixtureMbxRunner.mock.calls[0]?.[0];
    expect(args).toContain(key);
    expect(args?.slice(0, 5)).toEqual(['send', '--as', 'fixture-lead', '--to', 'fixture-lead']);
    await expectCustody('released');
  });

  it.each([
    'pending',
    'missing',
  ])('delivers exactly once when two processes relay a report with a %s outbox', async (outbox) => {
    fixtureMail.failBefore = true;
    const pending = await ingest();
    expect(pending.reportDelivery?.state).toBe('pending');
    if (outbox === 'missing') {
      (await getDb(env.tempDir))
        .update(tasksAgentInstances)
        .set({
          metadataJson: sql`json_remove(${tasksAgentInstances.metadataJson}, '$.reportDelivery')`,
        })
        .where(eq(tasksAgentInstances.id, record.recordId))
        .run();
      expect((await listWorkerRecords(env.tempDir))[0]?.reportDelivery).toBeUndefined();
    }
    const raceDir = join(env.tempDir, 'report-race');
    const mailboxDir = join(raceDir, 'mailbox');
    const requestsDir = join(raceDir, 'requests');
    const reservationsDir = join(raceDir, 'reservations');
    mkdirSync(mailboxDir, { recursive: true });
    mkdirSync(requestsDir);
    mkdirSync(reservationsDir);
    // Resolve source like Vitest so fresh worktrees exercise the race without a build.
    const child = `
      import { existsSync, linkSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
      import { registerHooks } from 'node:module';
      import { join } from 'node:path';
      import { setTimeout as delay } from 'node:timers/promises';
      import { pathToFileURL } from 'node:url';
      import { transformSync } from ${JSON.stringify(import.meta.resolve('esbuild'))};
      const { cleoWorkspaceSubpathAliases } = await import(${JSON.stringify(new URL('../../../../../vitest-workspace-resolver.ts', import.meta.url).href)});
      const [alias] = cleoWorkspaceSubpathAliases();
      registerHooks({
        resolve(specifier, context, nextResolve) {
          const source = alias.customResolver(specifier);
          if (source) return nextResolve(pathToFileURL(source).href, context);
          if (specifier.startsWith('.') && specifier.endsWith('.js')) {
            const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
            if (existsSync(ts) && !existsSync(new URL(specifier, context.parentURL))) return nextResolve(ts.href, context);
          }
          return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
          if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
            source: transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'ts', format: 'esm' }).code };
          return nextLoad(url, context);
        },
      });
      const { relayOrcaWorkerReport } = await import(${JSON.stringify(new URL('../orca-execution.ts', import.meta.url).href)});
      const { createAgentMbxClient } = await import(${JSON.stringify(new URL('../agentmbx.ts', import.meta.url).href)});
      let sending = false;
      if (process.env.REPORT_OUTBOX === 'missing') {
        const { getDb, getNativeTasksDb } = await import(${JSON.stringify(new URL('../../store/sqlite.ts', import.meta.url).href)});
        await getDb(process.env.REPORT_PROJECT);
        const db = getNativeTasksDb(process.env.REPORT_PROJECT);
        const prepare = db.prepare.bind(db);
        db.prepare = (statement, ...args) => {
          if (!sending && statement === 'BEGIN IMMEDIATE') {
            // Both relays must reach recordWorkerReport before either transaction begins.
            writeFileSync(join(process.env.REPORT_RESERVATIONS, String(process.pid)), '');
            const deadline = Date.now() + 15000;
            while (readdirSync(process.env.REPORT_RESERVATIONS).length < 2) {
              if (Date.now() > deadline) throw new Error('Both relays must reserve the missing outbox');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
            }
          }
          return prepare(statement, ...args);
        };
      }
      const runner = async (args) => {
        sending = true;
        if (args[0] !== 'send') throw new Error('Unexpected mailbox command: ' + args[0]);
        const key = args[args.indexOf('--idempotency-key') + 1];
        const body = args[args.indexOf('-m') + 1];
        if (!key || !body) throw new Error('Missing report key or body');
        writeFileSync(join(process.env.REPORT_REQUESTS, String(process.pid)), JSON.stringify(args));
        const deadline = Date.now() + 15000;
        while (readdirSync(process.env.REPORT_REQUESTS).length < 2) {
          if (Date.now() > deadline) throw new Error('Both relays must reach send before either returns');
          await delay(10);
        }
        const file = join(process.env.REPORT_MAILBOX, encodeURIComponent(key));
        const candidate = file + '.' + process.pid;
        writeFileSync(candidate, JSON.stringify({ id: 'mbx-' + process.pid, body }));
        let duplicate = false;
        try {
          linkSync(candidate, file);
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
          duplicate = true;
        } finally {
          unlinkSync(candidate);
        }
        const message = JSON.parse(readFileSync(file, 'utf8'));
        if (message.body !== body) throw new Error('Replayed key changed report bytes');
        return { missing: false, exitCode: 0, stderr: '', stdout: JSON.stringify({ id: message.id, duplicate }) };
      };
      const record = await relayOrcaWorkerReport(process.env.REPORT_RECORD, process.env.REPORT_PROJECT, createAgentMbxClient(runner));
      process.stdout.write(JSON.stringify(record.reportDelivery));
      process.exit(0);
    `;
    const results = await Promise.allSettled(
      [0, 1].map(() =>
        promisify(execFile)(process.execPath, ['--input-type=module', '--eval', child], {
          cwd: env.tempDir,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            REPORT_RECORD: record.recordId,
            REPORT_PROJECT: env.tempDir,
            REPORT_REQUESTS: requestsDir,
            REPORT_MAILBOX: mailboxDir,
            REPORT_OUTBOX: outbox,
            REPORT_RESERVATIONS: reservationsDir,
          },
        }),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    const [stored] = await listWorkerRecords(env.tempDir);
    expect(stored?.reportDelivery).toMatchObject({
      state: 'delivered',
      key: pending.reportDelivery?.key,
      lastError: null,
    });
    for (const result of results) {
      if (result.status === 'fulfilled')
        expect(JSON.parse(result.value.stdout)).toEqual(stored?.reportDelivery);
    }
    const requests = readdirSync(requestsDir);
    expect(requests).toHaveLength(2);
    expect(readdirSync(reservationsDir)).toHaveLength(outbox === 'missing' ? 2 : 0);
    for (const request of requests)
      expect(JSON.parse(readFileSync(join(requestsDir, request), 'utf8'))).toEqual(
        expect.arrayContaining([pending.reportDelivery?.key, REPORT]),
      );
    const mail = readdirSync(mailboxDir);
    expect(mail).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(mailboxDir, mail[0] ?? ''), 'utf8'))).toEqual({
      id: stored?.reportDelivery?.messageId,
      body: REPORT,
    });
    await expectCustody('released');
  });

  it.each([
    'mailbox unavailable',
    'acknowledgement lost',
  ])('retries %s from the outbox after CLI restart and resource exit', async (failure) => {
    fixtureMail.failBefore = failure === 'mailbox unavailable';
    fixtureMail.loseAck = failure === 'acknowledgement lost';
    const first = await ingest();
    expect(first.reportDelivery?.state).toBe('pending');
    expect(first.reportDelivery?.lastError).toContain(failure);
    if (fixtureMail.loseAck) {
      // The send committed even though no attempt returned a receipt.
      expect([...fixtureMail.bodies.values()]).toEqual([REPORT]);
      const [stored] = await listWorkerRecords(env.tempDir);
      expect(stored?.reportDelivery?.lastError).toMatch(/^UNDELIVERED: .*unconfirmed/);
      expect(stored?.reportDelivery?.lastError).not.toContain('did not receive');
    }
    orcaFixture.show = fixtureReleasedShow();
    await observeOrcaWorker(record.recordId, env.tempDir, new OrcaExecutionBackend(fixtureRunner));
    rmSync(join(launch.worktreePath, 'worker-report.txt'));
    fixtureRunner.mockClear();
    fixtureMail.failBefore = false;
    fixtureMail.loseAck = false;
    const delivered = await relayOrcaWorkerReport(
      record.recordId,
      env.tempDir,
      createAgentMbxClient(fixtureMbxRunner),
    );
    expect(delivered.reportDelivery).toMatchObject({
      state: 'delivered',
      key: first.reportDelivery?.key,
      lastError: null,
    });
    expect(delivered.resourceRelease).toBeDefined();
    expect(fixtureRunner).not.toHaveBeenCalled();
    expect(fixtureMail.bodies.size).toBe(1);
    expect(
      fixtureMbxRunner.mock.calls.map(([args]) => args[args.indexOf('--idempotency-key') + 1]),
    ).toEqual(
      // A lost acknowledgement reads as a killed (timed-out) send, which is retried
      // with the same key (T14807): 3 attempts at ingest, then the relay's one.
      Array(failure === 'acknowledgement lost' ? 4 : 2).fill(first.reportDelivery?.key),
    );
  });

  describe('a timed-out report send (T14807)', () => {
    function timingOutClient(timeouts: number) {
      let left = timeouts;
      const runner = vi.fn(async (args: readonly string[]) =>
        args[0] === 'send' && left-- > 0
          ? { exitCode: null, stdout: '', stderr: '', missing: false }
          : runMbxFixture(args),
      );
      return { runner, client: createAgentMbxClient(runner) };
    }
    const sendKeys = (runner: ReturnType<typeof timingOutClient>['runner']) =>
      runner.mock.calls
        .filter(([args]) => args[0] === 'send')
        .map(([args]) => args[args.indexOf('--idempotency-key') + 1]);

    it('is retried with backoff and the same key, and delivered once', async () => {
      fixtureMail.failBefore = true;
      const first = await ingest();
      expect(first.reportDelivery?.state).toBe('pending');
      fixtureMail.failBefore = false;
      const { runner, client } = timingOutClient(2);
      const sleep = vi.fn(async () => {});
      const delivered = await relayOrcaWorkerReport(record.recordId, env.tempDir, client, {
        sleep,
      });
      expect(delivered.reportDelivery).toMatchObject({ state: 'delivered', lastError: null });
      expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 2000]);
      expect(sendKeys(runner)).toEqual(Array(3).fill(first.reportDelivery?.key));
      expect(fixtureMail.bodies.size).toBe(1);
    });

    it('that never answers stays stored and pending, flagged UNDELIVERED with the retry command', async () => {
      fixtureMail.failBefore = true;
      await ingest();
      fixtureMail.failBefore = false;
      const { runner, client } = timingOutClient(99);
      const sleep = vi.fn(async () => {});
      const kept = await relayOrcaWorkerReport(record.recordId, env.tempDir, client, { sleep });
      expect(kept.reportDelivery?.state).toBe('pending');
      expect(kept.reportDelivery?.lastError).toMatch(
        /^UNDELIVERED: .*unconfirmed.*T001 after 3 attempts/,
      );
      expect(kept.reportDelivery?.lastError).toContain('relay-report ' + record.recordId);
      expect(sendKeys(runner)).toHaveLength(3);
      expect(fixtureMail.bodies.size).toBe(0);
      const stored = (await listWorkerRecords(env.tempDir))[0]?.reportDelivery;
      expect(stored?.state).toBe('pending');
      expect(stored?.lastError).toMatch(/^UNDELIVERED: /);
    });

    it('a single timed-out attempt is flagged UNDELIVERED too (T14808)', async () => {
      fixtureMail.failBefore = true;
      await ingest();
      fixtureMail.failBefore = false;
      const { runner, client } = timingOutClient(99);
      const kept = await relayOrcaWorkerReport(record.recordId, env.tempDir, client, {
        backoffMs: [],
        sleep: async () => {},
      });
      expect(kept.reportDelivery?.state).toBe('pending');
      expect(kept.reportDelivery?.lastError).toMatch(
        /^UNDELIVERED: .*unconfirmed.*T001 after 1 attempt \(/,
      );
      expect(sendKeys(runner)).toHaveLength(1);
      const stored = (await listWorkerRecords(env.tempDir))[0]?.reportDelivery;
      expect(stored?.lastError).toMatch(/^UNDELIVERED: /);
    });

    it('is not retried when the mailbox answers with a refusal', async () => {
      fixtureMail.failBefore = true;
      await ingest();
      const { runner, client } = timingOutClient(0);
      const sleep = vi.fn(async () => {});
      const kept = await relayOrcaWorkerReport(record.recordId, env.tempDir, client, { sleep });
      expect(kept.reportDelivery?.state).toBe('pending');
      expect(sleep).not.toHaveBeenCalled();
      expect(sendKeys(runner)).toHaveLength(1);
    });
  });

  it('replays the provider key after a crash between mail acceptance and saving its acknowledgement', async () => {
    const workers = await import('../worker-records.js');
    const crash = vi
      .spyOn(workers, 'recordWorkerReportDelivery')
      .mockRejectedValueOnce(new Error('simulated CLI crash'));
    await expect(ingest()).rejects.toThrow('simulated CLI crash');
    expect(fixtureMail.bodies.size).toBe(1);
    expect((await listWorkerRecords(env.tempDir))[0]?.reportDelivery?.state).toBe('pending');
    crash.mockRestore();
    const restored = await relayOrcaWorkerReport(
      record.recordId,
      env.tempDir,
      createAgentMbxClient(fixtureMbxRunner),
    );
    expect(restored.reportDelivery?.state).toBe('delivered');
    expect(fixtureMail.bodies.size).toBe(1);
    const delivery = restored.reportDelivery;
    if (!delivery) throw new Error('Missing delivery receipt');
    const unchanged = await workers.recordWorkerReportDelivery(
      record.recordId,
      {
        ...delivery,
        state: 'pending',
        messageId: null,
        deliveredAt: null,
        lastError: 'late failed acknowledgement',
      },
      env.tempDir,
    );
    expect(unchanged.reportDelivery).toEqual(delivery);
    await expect(
      workers.recordWorkerReportDelivery(
        record.recordId,
        { ...delivery, mailbox: 'another-lead' },
        env.tempDir,
      ),
    ).rejects.toThrow('does not match');
  });

  it('requires message ids only for ingest-report requests', async () => {
    const backend = new OrcaExecutionBackend(fixtureRunner);
    expect(
      await orchestrateOrcaWorker(
        { action: 'ingest-report', recordId: record.recordId },
        env.tempDir,
        backend,
      ),
    ).toMatchObject({ success: false, error: { code: 'E_INVALID_INPUT' } });
    expect(
      await orchestrateOrcaWorker(
        { action: 'show', recordId: record.recordId, messageId: 'msg_report' },
        env.tempDir,
        backend,
      ),
    ).toMatchObject({ success: false, error: { code: 'E_INVALID_INPUT' } });
    expect(fixtureRunner).not.toHaveBeenCalled();
  });
});
