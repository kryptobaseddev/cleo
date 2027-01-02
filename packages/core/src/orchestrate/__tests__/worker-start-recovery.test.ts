/**
 * A worker start that was cut off, and workers from before a restart (T16855).
 *
 * Real store, real gate, real waiting processes. The harness is a shell that writes one line per
 * start; the starting process is one that has really ended.
 *
 * @task T16855
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CLEOSpawnContext } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpawnExecGate } from '../../../../adapters/src/providers/shared/signing-env.js';
import { bridgeSpawnAdapter } from '../../spawn/adapter-registry.js';
import { requireSpawnSession } from '../../spawn/agent-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getSession } from '../../store/session-store.js';
import {
  assessWorkerProcess,
  listWorkerRecords,
  reconcileWorkerExits,
  recordWorker,
  saveWorkerProcess,
  settleTaskWorkers,
  type WorkerRecord,
  waitForTaskWorker,
} from '../worker-records.js';

vi.mock('../agentmbx.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agentmbx.js')>();
  const { runMbxFixture } = await import(
    '../../../../adapters/src/__tests__/orca-execution-fixture.js'
  );
  const client = actual.createAgentMbxClient(runMbxFixture);
  return { ...actual, createAgentMbxClient: () => client };
});

describe.skipIf(process.platform === 'win32')('a start that was cut off (T16855)', () => {
  let env: TestDbEnv;
  let waiting: ChildProcess | undefined;
  let gateDir: string;
  let log: string;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Spawned', status: 'pending', priority: 'medium' },
    ]);
    gateDir = join(env.tempDir, 'gate');
    log = join(env.tempDir, 'starts.txt');
    waiting = undefined;
  });

  afterEach(async () => {
    if (waiting?.pid && waiting.exitCode === null && waiting.signalCode === null)
      process.kill(-waiting.pid, 'SIGKILL');
    await env.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const starts = () =>
    existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
  const claim = async () => (await env.accessor.loadSingleTask('T001'))?.claim;
  const ended = (child: ChildProcess) =>
    child.exitCode !== null
      ? Promise.resolve(child.exitCode)
      : new Promise<number | null>((resolve) => child.once('exit', resolve));
  async function stored(): Promise<WorkerRecord> {
    const [record] = await listWorkerRecords(env.tempDir);
    if (!record) throw new Error('no record');
    return record;
  }

  /** Change what the one record says. */
  async function change(edit: (meta: Record<string, unknown>) => void, startedAt?: string) {
    const { tasksAgentInstances } = await import('../../store/schema/cleo-project/runtime.js');
    const { getDb } = await import('../../store/sqlite.js');
    const db = await getDb(env.tempDir);
    const meta = JSON.parse(db.select().from(tasksAgentInstances).get()?.metadataJson ?? '{}');
    edit(meta);
    db.update(tasksAgentInstances)
      .set({
        metadataJson: JSON.stringify(meta),
        ...(startedAt ? { startedAt, lastHeartbeat: startedAt } : {}),
      })
      .run();
  }

  /** The record of a start, as it is before the adapter runs. */
  async function reserve(byRunner?: string, before = async (_sessionId: string) => {}) {
    const session = await requireSpawnSession(env.tempDir, 'T001');
    if (!session.ok) throw new Error(session.message);
    mkdirSync(gateDir);
    await before(session.identity.sessionId);
    return recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-1',
        agentId: 'worker-T001',
        provider: 'fake-provider',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: null,
        sessionId: session.identity.sessionId,
        gateDir,
        ...(byRunner ? { byRunner } : {}),
      },
      env.tempDir,
    );
  }

  /** The new process, which waits at the gate. */
  function launch() {
    const gate = createSpawnExecGate('/bin/sh', ['-c', `echo started >> '${log}'; sleep 60`], {
      allocate: () => gateDir,
      release: () => undefined,
    });
    waiting = spawn(gate.command, gate.args, { detached: true, stdio: 'ignore' });
    return waiting;
  }

  /** The sweep of a caller that starts workers itself. */
  const sweep = () => reconcileWorkerExits(env.tempDir, undefined, true);

  /** From here on the starting process is one that has ended. */
  const starterDies = () =>
    change((meta) => {
      const { pid } = spawnSync(process.execPath, ['-e', '0']);
      meta['starter'] = { ...(meta['starter'] as object), pid };
    });

  it('takes the start back when no process came to the gate', async () => {
    await reserve();
    await starterDies();
    expect(await reconcileWorkerExits(env.tempDir)).toMatchObject([{ exitStatus: 'failed' }]);
    expect(await claim()).toBeUndefined();
    expect(starts()).toBe(0);
  });

  it('ends a waiting process that is not on the record', async () => {
    await reserve();
    const child = launch();
    await starterDies();
    await settleTaskWorkers('T001', env.tempDir);
    expect(await ended(child)).toBe(75);
    expect(starts()).toBe(0);
    expect((await stored()).stoppedAt).not.toBeNull();
    expect(await claim()).toBeUndefined();
  });

  it('gives the signal again to a process that is on the record, for one start', async () => {
    const record = await reserve();
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    await starterDies();
    const held = await claim();

    await expect(settleTaskWorkers('T001', env.tempDir)).rejects.toThrow('still runs');
    for (let i = 0; i < 3; i++) expect(await sweep()).toEqual([]);
    await vi.waitFor(() => expect(starts()).toBe(1));
    // The signal of a runner that comes back late changes nothing.
    mkdirSync(gateDir, { recursive: true });
    writeFileSync(join(gateDir, 'release'), '1');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(starts()).toBe(1);
    expect(await stored()).toMatchObject({ pid: child.pid, pgid: child.pid, stoppedAt: null });
    expect((await stored()).starter).toBeUndefined();
    expect(await claim()).toEqual(held);
  });

  it('starts nothing for a command that only reads', async () => {
    const record = await reserve();
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    await starterDies();
    const { orchestrateStatus } = await import('../query-ops.js');
    expect((await orchestrateStatus(undefined, env.tempDir)).success).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(starts()).toBe(0);
    expect(await stored()).toMatchObject({ stoppedAt: null, starter: { gateDir } });
    // The sweep of a caller that starts workers lets it go on.
    expect(await sweep()).toEqual([]);
    await vi.waitFor(() => expect(starts()).toBe(1));
  });

  it('ends an outdated start: its lease has run out', async () => {
    const record = await reserve();
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    await starterDies();
    const { setClaimClock } = await import('../../store/task-claim.js');
    setClaimClock(() => Date.now() + 3 * 24 * 60 * 60_000);
    try {
      expect(await sweep()).toMatchObject([{ exitStatus: 'failed' }]);
    } finally {
      setClaimClock(null);
    }
    expect(await ended(child)).toBe(75);
    expect(starts()).toBe(0);
  });

  it('leaves a start alone whose signal was already written', async () => {
    const record = await reserve();
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    writeFileSync(join(gateDir, 'release'), '1');
    await starterDies();
    expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);
    await vi.waitFor(() => expect(starts()).toBe(1));
    expect(await assessWorkerProcess(await stored(), env.tempDir)).toBe('running');
  });

  it('ends the waiting process when the claim of its start is gone', async () => {
    const record = await reserve();
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    await starterDies();
    await change((meta) => {
      meta['dispatchClaimEpoch'] = 99;
    });
    expect(await reconcileWorkerExits(env.tempDir)).toHaveLength(1);
    expect(await ended(child)).toBe(75);
    expect(starts()).toBe(0);
  });

  it('does not touch a start that is under way', async () => {
    const record = await reserve();
    const child = launch();
    expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);
    await expect(settleTaskWorkers('T001', env.tempDir)).rejects.toThrow('is being started');
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);
    expect(starts()).toBe(0);
    expect(child.exitCode).toBeNull();
  });

  it('refuses the process of a start whose record was closed', async () => {
    const record = await reserve();
    await starterDies();
    await reconcileWorkerExits(env.tempDir);
    await expect(saveWorkerProcess(record.recordId, 4242, env.tempDir)).rejects.toThrow('closed');
  });

  it.each([
    'taken over',
    'run out',
  ])('refuses the process of a start whose claim was %s', async (how) => {
    const record = await reserve();
    if (how === 'taken over')
      await change((meta) => {
        meta['dispatchClaimEpoch'] = Number(meta['dispatchClaimEpoch']) - 1;
      });
    const { setClaimClock } = await import('../../store/task-claim.js');
    if (how === 'run out') setClaimClock(() => Date.now() + 24 * 60 * 60_000);
    try {
      await expect(saveWorkerProcess(record.recordId, 4242, env.tempDir)).rejects.toThrow('claim');
    } finally {
      setClaimClock(null);
    }
    expect((await stored()).pid).toBeNull();
  });

  it('records no start of the runner whose claim is gone', async () => {
    await expect(
      reserve('now', async (sessionId) => {
        await env.accessor.unclaimTask('T001', { sessionId });
      }),
    ).rejects.toThrow('claim of this start');
    expect(await listWorkerRecords(env.tempDir)).toEqual([]);
  });

  it('opens the gate for no start of the runner without a generation', async () => {
    const record = await reserve('now');
    const child = launch();
    await change((meta) => {
      delete meta['dispatchClaimEpoch'];
    });
    await expect(saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir)).rejects.toThrow(
      'claim',
    );
    expect(starts()).toBe(0);
  });

  it('lets the runner finish only a start of the setting that still stands', async () => {
    const statePath = join(env.tempDir, '.cleo', 'sentient-state.json');
    const { patchSentientState } = await import('../../sentient/state.js');
    const { runTick } = await import('../../sentient/tick.js');
    const turn = async (enabledAt: string | null) => {
      const setting = {
        adapter: 'claude-code',
        limit: 1,
        perDay: 1,
        maxUsd: 1,
        maxMinutes: 30,
        epicId: null,
      };
      await patchSentientState(statePath, {
        workerRunner: enabledAt ? { ...setting, enabledAt } : null,
      });
      await runTick({ projectRoot: env.tempDir, statePath });
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    const record = await reserve('first');
    const child = launch();
    await saveWorkerProcess(record.recordId, child.pid ?? 0, env.tempDir);
    await starterDies();
    for (const other of [null, 'second']) {
      await turn(other);
      expect(starts()).toBe(0);
    }
    await turn('first');
    await vi.waitFor(() => expect(starts()).toBe(1));
  });

  describe('after a restart of the computer', () => {
    const LONG_AGO = '2020-01-01T00:00:00.000Z';
    async function beforeRestart(lastActivity: string) {
      const record = await reserve();
      await change((meta) => {
        meta['boot'] = 'an-earlier-boot';
        // Its number now belongs to a living process.
        meta['pid'] = process.pid;
        delete meta['starter'];
      }, LONG_AGO);
      const session = await getSession(record.sessionId ?? '', env.tempDir);
      if (!session) throw new Error('no session');
      await env.accessor.upsertSingleSession({ ...session, lastActivity });
    }

    it('closes the record by itself and frees the claim', async () => {
      await beforeRestart(LONG_AGO);
      await settleTaskWorkers('T001', env.tempDir);
      expect((await stored()).stoppedAt).not.toBeNull();
      expect(await claim()).toBeUndefined();
    });

    it('leaves a worker alone that was seen since: it runs on a clone of this machine', async () => {
      await beforeRestart(new Date().toISOString());
      expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);
      expect(await claim()).toBeDefined();
    });

    it('leaves a worker of another place alone', async () => {
      await beforeRestart(LONG_AGO);
      await change((meta) => {
        meta['place'] = 'a-container';
      });
      expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);
      expect(await claim()).toBeDefined();
    });
  });

  it('does not end a session that took a newer claim seconds after the stop', async () => {
    const record = await reserve();
    const sessionId = record.sessionId ?? '';
    await starterDies();
    const { markWorkerExited } = await import('../worker-records.js');
    await markWorkerExited({ instanceId: 'inst-1' }, undefined, env.tempDir);
    const session = await getSession(sessionId, env.tempDir);
    if (!session) throw new Error('no session');
    await env.accessor.upsertSingleSession({ ...session, status: 'active' });
    await env.accessor.unclaimTask('T001', { sessionId });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await env.accessor.claimTask('T001', { sessionId, agentId: 'agent-t001', mode: 'acquire' });
    await expect(settleTaskWorkers('T001', env.tempDir)).rejects.toThrow('used again');
    expect((await getSession(sessionId, env.tempDir))?.status).toBe('active');
  });

  it('hands the gate and its folder on to the provider', async () => {
    const spawned = vi.fn(async () => ({
      instanceId: 'i',
      taskId: 'T001',
      providerId: 'p',
      status: 'running' as const,
      startTime: '',
    }));
    const adapter = bridgeSpawnAdapter('p', {
      startGate: true,
      canSpawn: async () => true,
      spawn: spawned,
      listRunning: async () => [],
      terminate: async () => undefined,
    });
    expect(adapter.startGate).toBe(true);
    const scratch = { allocate: () => gateDir, release: () => undefined };
    const context: CLEOSpawnContext = {
      taskId: 'T001',
      protocol: 'implementation',
      prompt: '',
      provider: 'p',
      options: { prompt: '' },
      tokenResolution: { resolved: [], unresolved: [], totalTokens: 0 },
      scratch,
    };
    await adapter.spawn(context);
    expect(spawned).toHaveBeenCalledWith(expect.objectContaining({ scratch }));
  });

  it('says for which worker it waits, and that the limit is over', async () => {
    await reserve();
    const waited: string[] = [];
    const onWait = (worker: WorkerRecord) => waited.push(worker.instanceId);
    expect(await waitForTaskWorker('T001', env.tempDir, { onWait, pollMs: 10, limitMs: 80 })).toBe(
      false,
    );
    expect(waited).toEqual(['inst-1']);
  });
});
