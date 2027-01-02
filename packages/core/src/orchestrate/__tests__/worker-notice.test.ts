/**
 * The lead gets one message when a worker ends, and an unconfirmed one is called that (T16372).
 *
 * Real task store and the real AgentMBX adapter over a fake `agentmbx` process.
 *
 * @task T16372
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createAgentMbxClient, type MbxRunner } from '../agentmbx.js';
import { sendWorkerNotice } from '../worker-notice.js';
import {
  abandonWorkerRecord,
  isWorkerNoticeOpen,
  listWorkerRecords,
  markWorkerExited,
  reconcileWorkerExits,
  recordWorker,
  saveWorkerResult,
  type WorkerRecord,
} from '../worker-records.js';

const WORKER = 'ses_20261229000001_worker';

/** A fake `agentmbx` that stores one message per key. */
function agentmbx() {
  const box = { fail: false, calls: 0, messages: new Map<string, string>() };
  const runner: MbxRunner = async (args) => {
    if (args[0] !== 'send')
      return { missing: false, exitCode: 1, stdout: '', stderr: 'not expected' };
    box.calls += 1;
    if (box.fail) return { missing: false, exitCode: 1, stdout: '', stderr: 'no answer' };
    box.messages.set(args[args.indexOf('--idempotency-key') + 1] ?? '', args.join('\n'));
    return { missing: false, exitCode: 0, stdout: JSON.stringify({ id: 'message-1' }), stderr: '' };
  };
  return { box, client: createAgentMbxClient(runner, null) };
}

describe('notice about a finished worker (T16372)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Worker task', status: 'active', priority: 'medium' },
    ]);
    await env.accessor.upsertSingleSession({
      id: WORKER,
      name: 'worker',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  const start = (leadMailbox: string | null = 'proj-lead', instanceId = 'inst-1') =>
    recordWorker(
      {
        taskId: 'T001',
        instanceId,
        agentId: 'worker-T001',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox,
        sessionId: WORKER,
      },
      env.tempDir,
    );
  const stored = async (): Promise<WorkerRecord> => {
    const [record] = await listWorkerRecords(env.tempDir);
    if (!record) throw new Error('no worker record');
    return record;
  };
  /** AgentMBX is off in tests, so the end itself delivers nothing. */
  const end = (instanceId = 'inst-1') => markWorkerExited({ instanceId }, undefined, env.tempDir);
  const send = async (client: ReturnType<typeof agentmbx>['client']) =>
    sendWorkerNotice(await stored(), env.tempDir, client);

  it('sends what the worker reported, once', async () => {
    const { box, client } = agentmbx();
    await start();
    expect(await send(client)).toBeUndefined();
    await saveWorkerResult(
      WORKER,
      {
        status: 'blocked',
        source: 'report',
        recordedAt: new Date().toISOString(),
        report: {
          conclusion: 'half done',
          blocker: 'no access',
          proof: [{ command: 'pnpm test', exitCode: 1 }],
        },
      },
      env.tempDir,
      null,
    );
    await end();
    expect(await send(client)).toMatchObject({ state: 'delivered', messageId: 'message-1' });
    await send(client);
    expect(box.calls).toBe(1);
    const { recordId, leadNotice } = await stored();
    expect(leadNotice).toMatchObject({ state: 'delivered', messageId: 'message-1' });
    const message = box.messages.get(`cleo-worker-result:${recordId}`);
    expect(message).toContain('T001: worker ended, blocked');
    expect(message).toContain('blocker: no access');
    expect(message).toContain('proof: pnpm test => exit 1');
  });

  it('says so when CLEO derived the result', async () => {
    const { box, client } = agentmbx();
    await start();
    await end();
    await send(client);
    expect([...box.messages.values()][0]).toContain('It ended without a report');
  });

  it('calls a send without an answer unconfirmed and repeats it with the same key', async () => {
    const { box, client } = agentmbx();
    await start();
    await end();
    expect((await stored()).leadNotice).toMatchObject({ state: 'unconfirmed', checks: 1 });
    box.fail = true;
    expect(await send(client)).toMatchObject({
      state: 'unconfirmed',
      checks: 2,
      reason: expect.stringContaining('no answer'),
    });
    box.fail = false;
    await send(client);
    expect((await stored()).leadNotice).toMatchObject({ state: 'delivered', checks: 3 });
    expect(box.messages.size).toBe(1);
  });

  it('waits before it repeats, and stops after five sends', async () => {
    const { box, client } = agentmbx();
    box.fail = true;
    await start();
    await end();
    await reconcileWorkerExits(env.tempDir, () => false);
    expect((await stored()).leadNotice?.checks).toBe(1);
    for (let n = 0; n < 6; n += 1) await send(client);
    const record = await stored();
    expect(record.leadNotice).toMatchObject({ state: 'unconfirmed', checks: 5 });
    expect(isWorkerNoticeOpen(record)).toBe(false);
  });

  it('leaves a report that Orca relays to its own delivery', async () => {
    await start();
    await end();
    const record = await stored();
    expect(isWorkerNoticeOpen(record)).toBe(true);
    const report: WorkerRecord['report'] = {
      event: {
        messageId: 'msg_report',
        runtimeId: 'runtime_fixture',
        runId: 'run_fixture',
        orcaTaskId: 'task_fixture',
        dispatchId: 'ctx_fixture',
        senderHandle: 'worker_fixture',
        outcome: 'succeeded',
        body: 'done',
        reportPath: '/tmp/report.txt',
      },
      manifestId: 'report-fixture',
      manifestDigest: 'a'.repeat(64),
      reportText: 'done',
      reportDigest: 'b'.repeat(64),
      ingestedAt: new Date().toISOString(),
    };
    expect(isWorkerNoticeOpen({ ...record, report })).toBe(false);
  });

  it('sends nothing for a failed start or without a lead mailbox', async () => {
    const { box, client } = agentmbx();
    await abandonWorkerRecord(await start(), env.tempDir);
    expect((await stored()).leadNotice?.state).toBe('skipped');
    await send(client);
    await start(null, 'inst-2');
    await end('inst-2');
    for (const record of await listWorkerRecords(env.tempDir))
      await sendWorkerNotice(record, env.tempDir, client);
    expect(box.calls).toBe(0);
  });
});
