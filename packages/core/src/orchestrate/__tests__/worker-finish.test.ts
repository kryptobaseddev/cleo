/**
 * Ending a finished task's worker (T14805): leases, queue place and process group, run
 * twice safely, never signalling the caller, an ancestor or a reused pid.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { liveAgentLeases, writeAgentLease } from '../../resources/agent-lease.js';
import { type EndWorkerDeps, endTaskWorker } from '../worker-finish.js';
import { findSessionHarnessRoot, type ProcessTable } from '../worker-process.js';

const STARTED = '2026-12-10T10:00:00.000Z';
const STARTED_MS = Date.parse(STARTED);

function fakes(over: Partial<EndWorkerDeps> = {}) {
  const signals: Array<[number, string]> = [];
  const exited: string[] = [];
  let open = [{ instanceId: 'i1', pid: 4001, pgid: 4001, startedAt: STARTED }];
  const deps: Partial<EndWorkerDeps> = {
    runningWorkers: async () => open,
    markExited: async (id) => {
      exited.push(id);
      open = open.filter((w) => w.instanceId !== id);
    },
    releaseLeases: vi.fn(() => 1),
    dequeue: vi.fn(() => true),
    processStartMs: () => STARTED_MS + 2000,
    isCallerOrAncestor: () => false,
    leaseProcesses: () => [],
    otherTaskProcesses: () => new Set<number>(),
    callerPgid: () => null,
    signal: (t, s) => signals.push([t, s]),
    now: () => STARTED_MS + 60_000,
    ...over,
  };
  return { deps, signals, exited };
}

describe('endTaskWorker (T14805)', () => {
  it('releases the leases, drops the queue place, signals the group and closes the record', async () => {
    const { deps, signals, exited } = fakes();
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(res.leasesReleased).toBe(1);
    expect(res.dequeued).toBe(true);
    expect(res.workersEnded).toEqual(['i1']);
    expect(signals).toEqual([[-4001, 'SIGTERM']]);
    expect(exited).toEqual(['i1']);
  });

  it('is idempotent: a second call finds nothing to end', async () => {
    const { deps, signals } = fakes();
    await endTaskWorker('T1', '/proj', deps);
    const again = await endTaskWorker('T1', '/proj', {
      ...deps,
      releaseLeases: () => 0,
      dequeue: () => false,
    });
    expect(again).toMatchObject({
      leasesReleased: 0,
      dequeued: false,
      workersEnded: [],
      signalled: [],
    });
    expect(signals).toHaveLength(1);
  });

  it('leaves the caller and its ancestors running (a worker that completes its own task)', async () => {
    const { deps, signals, exited } = fakes({ isCallerOrAncestor: () => true });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.leftRunning).toEqual([4001]);
    expect(exited).toEqual(['i1']);
  });

  it('never signals a reused pid whose start time differs from the worker record', async () => {
    const { deps, signals, exited } = fakes({ processStartMs: () => STARTED_MS + 3_600_000 });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.signalled).toEqual([]);
    expect(exited).toEqual(['i1']);
  });

  it('does not signal a process that is already gone', async () => {
    const { deps, signals, exited } = fakes({ processStartMs: () => null });
    await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(exited).toEqual(['i1']);
  });

  it('falls back to the pid when the record has no process group', async () => {
    const { deps, signals } = fakes({
      runningWorkers: async () => [{ instanceId: 'i2', pid: 5005, pgid: null, startedAt: STARTED }],
    });
    await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([[5005, 'SIGTERM']]);
  });

  it('never signals pid 1 or a missing pid', async () => {
    const { deps, signals } = fakes({
      runningWorkers: async () => [
        { instanceId: 'i3', pid: 1, pgid: 1, startedAt: STARTED },
        { instanceId: 'i4', pid: null, pgid: null, startedAt: STARTED },
      ],
    });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.workersEnded).toEqual(['i3', 'i4']);
  });
});

describe('endTaskWorker from the lease, with leadWorker.v1 off (T14805 AC3)', () => {
  const noRecords = {
    runningWorkers: async () => [],
    markExited: async () => undefined,
    releaseLeases: () => 1,
    dequeue: () => false,
    processStartMs: () => STARTED_MS + 1000,
    isCallerOrAncestor: () => false,
    otherTaskProcesses: () => new Set<number>(),
    callerPgid: () => 100,
  } satisfies Partial<EndWorkerDeps>;

  it('signals the process group recorded on the lease when there is no worker record', async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...noRecords,
      leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
      signal: (t, s) => signals.push([t, s]),
    });
    expect(signals).toEqual([[-7001, 'SIGTERM']]);
    expect(res.signalled).toEqual([7001]);
  });

  it('never signals a group another task (or lane) records on its lease', async () => {
    const signals: Array<[number, string]> = [];
    await endTaskWorker('T1', '/proj', {
      ...noRecords,
      leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
      otherTaskProcesses: () => new Set([7001]),
      signal: (t, s) => signals.push([t, s]),
    });
    expect(signals).toEqual([]);
  });

  it("never signals the caller's own process group", async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...noRecords,
      leaseProcesses: () => [{ pid: 7001, pgid: 100, procStartedAtMs: STARTED_MS }],
      signal: (t, s) => signals.push([t, s]),
    });
    expect(signals).toEqual([]);
    expect(res.leftRunning).toEqual([100]);
  });

  it('signals a worker once when its record and its lease name the same group', async () => {
    const signals: Array<[number, string]> = [];
    await endTaskWorker('T1', '/proj', {
      ...noRecords,
      runningWorkers: async () => [{ instanceId: 'i1', pid: 7001, pgid: 7001, startedAt: STARTED }],
      leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
      signal: (t, s) => signals.push([t, s]),
    });
    expect(signals).toEqual([[-7001, 'SIGTERM']]);
  });

  it.skipIf(process.platform === 'win32')(
    "ends a real worker's own process group and leaves another task's running",
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'cleo-home-'));
      const proj = mkdtempSync(join(tmpdir(), 'lane-proj-'));
      const prevHome = process.env['CLEO_HOME'];
      process.env['CLEO_HOME'] = home;
      const worker = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      const bystander = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const exited = (c: typeof worker) =>
        new Promise<void>((r) =>
          c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r()),
        );
      try {
        const now = Date.now();
        const lease = (id: string, taskId: string, pid: number) => ({
          id,
          taskId,
          projectRoot: proj,
          sessionId: null,
          takenAtMs: now,
          expiresAtMs: now + 600_000,
          pid,
          pgid: pid,
          procStartedAtMs: now,
        });
        writeAgentLease(lease('l-worker', 'T1', worker.pid as number));
        writeAgentLease(lease('l-other', 'T2', bystander.pid as number));
        const res = await endTaskWorker('T1', proj, {
          runningWorkers: async () => [],
          markExited: async () => undefined,
        });
        expect(res.signalled).toEqual([worker.pid]);
        expect(res.leasesReleased).toBe(1);
        await exited(worker);
        expect(worker.signalCode).toBe('SIGTERM');
        expect(alive(bystander.pid as number)).toBe(true);
        expect(liveAgentLeases().map((l) => l.taskId)).toEqual(['T2']);
      } finally {
        worker.kill('SIGKILL');
        bystander.kill('SIGKILL');
        if (prevHome === undefined) delete process.env['CLEO_HOME'];
        else process.env['CLEO_HOME'] = prevHome;
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe('findSessionHarnessRoot (T14805)', () => {
  // 10 (cleo call) -> 20 (shell) -> 30 (harness, leads group 30) -> 40 (lead's shell)
  const table = (over: Partial<ProcessTable> = {}): ProcessTable => ({
    ppid: (pid) => ({ 10: 20, 20: 30, 30: 40, 40: 1 })[pid] ?? null,
    pgid: (pid) => ({ 10: 30, 20: 30, 30: 30, 40: 40 })[pid] ?? null,
    sessionEnv: (pid) => ({ 10: 'ses_w', 20: 'ses_w', 30: 'ses_w', 40: 'ses_lead' })[pid] ?? null,
    startMs: () => 123,
    ...over,
  });

  it('finds the topmost ancestor carrying the worker session and its own group', () => {
    expect(findSessionHarnessRoot('ses_w', 10, table())).toEqual({
      pid: 30,
      pgid: 30,
      procStartedAtMs: 123,
    });
  });

  it('records no group when the harness does not lead its group (an in-process subagent)', () => {
    const t = table({ pgid: () => 40 });
    expect(findSessionHarnessRoot('ses_w', 10, t)?.pgid).toBeNull();
  });

  it('finds nothing when no ancestor carries the session', () => {
    expect(findSessionHarnessRoot('ses_other', 10, table())).toBeNull();
  });
});
