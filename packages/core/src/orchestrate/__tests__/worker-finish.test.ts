/**
 * Ending a finished task's worker (T14805): leases, queue place and process group, run
 * twice safely, never signalling the caller, an ancestor or a reused pid.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveAgentLeases, writeAgentLease } from '../../resources/agent-lease.js';
import {
  type EndWorkerDeps,
  endSessionWorker,
  endTaskWorker,
  isSafeSignalTarget,
  ownProcessGroup,
  WORKER_REPORT_WAIT_MS,
} from '../worker-finish.js';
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
    groupAlive: () => false,
    signal: (t, s) => {
      signals.push([t, s]);
      return true;
    },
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

  it("stops the supervised servers the task's worker started (T15059)", async () => {
    const scopes: unknown[] = [];
    const { deps } = fakes({
      stopServers: async (_root, scope) => {
        scopes.push(scope);
        return ['job_1'];
      },
    });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(scopes).toEqual(['T1']);
    expect(res.serversStopped).toEqual(['job_1']);
    const bySession = await endSessionWorker('ses_1', '/proj', deps);
    expect(scopes).toEqual(['T1', { sessionId: 'ses_1' }]);
    expect(bySession.serversStopped).toEqual(['job_1']);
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
    // Its record stays open: it still has its report to store, and its exit closes it.
    expect(exited).toEqual([]);
    expect(res.workersEnded).toEqual([]);
  });

  it('knows a worker that completes its own task by its session, outside its process tree', async () => {
    const own = { pid: 4001, pgid: 4001, sessionId: 'ses_worker' };
    const over = {
      runningWorkers: async () => [{ ...own, instanceId: 'i1', startedAt: STARTED }],
      leaseProcesses: () => [{ ...own, procStartedAtMs: STARTED_MS }],
    };
    const self = fakes({ ...over, callerSession: () => 'ses_worker' });
    expect((await endTaskWorker('T1', '/proj', self.deps)).leftRunning).toEqual([4001]);
    expect(self.signals).toEqual([]);
    expect(self.exited).toEqual([]);

    const lead = fakes({ ...over, callerSession: () => 'ses_lead' });
    await endTaskWorker('T1', '/proj', lead.deps);
    expect(lead.signals).toEqual([[-4001, 'SIGTERM']]);
    expect(lead.exited).toEqual(['i1']);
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

  it('signals nothing and keeps record and lease when ps fails (T16366)', async () => {
    const { deps, signals, exited } = fakes({
      processStartMs: () => 'unknown',
      groupAlive: () => true,
      stopServers: vi.fn(async () => []),
    });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(exited).toEqual([]);
    expect(deps.releaseLeases).not.toHaveBeenCalled();
    expect(deps.stopServers).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      signalled: [],
      workersEnded: [],
      putOff: [{ target: 4001, reason: 'unknown' }],
    });
    // The next call, with ps back, ends it.
    await endTaskWorker('T1', '/proj', { ...deps, processStartMs: () => STARTED_MS });
    expect(signals).toEqual([[-4001, 'SIGTERM']]);
    expect(exited).toEqual(['i1']);
  });

  it('leaves a worker that closes its own task alone when ps fails, with no time limit (T16366)', async () => {
    const putOffEnd = vi.fn(async () => undefined);
    const { deps, signals, exited } = fakes({
      runningWorkers: async () => [
        {
          recordId: 'r1',
          instanceId: 'i1',
          pid: 4001,
          pgid: 4001,
          startedAt: STARTED,
          sessionId: 'ses_worker',
        },
      ],
      callerSession: () => 'ses_worker',
      processStartMs: () => 'unknown',
      putOffEnd,
    });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(res).toMatchObject({ leftRunning: [4001], putOff: [] });
    expect(putOffEnd).not.toHaveBeenCalled();
    expect(signals).toEqual([]);
    expect(exited).toEqual([]);
  });

  it('signals nothing when ps cannot say whether the process is the caller (T16366)', async () => {
    const { deps, signals, exited } = fakes({ isCallerOrAncestor: () => 'unknown' });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(exited).toEqual([]);
    expect(res.putOff).toEqual([{ target: 4001, reason: 'unknown' }]);
  });

  it('tells a gone process from a ps that may not run (T16366)', async () => {
    if (process.platform === 'win32') return;
    const child = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
    const pid = child.pid as number;
    const gone = new Promise((done) => child.once('exit', done));
    const { deps, exited } = fakes({
      runningWorkers: async () => [
        { instanceId: 'i1', pid, pgid: pid, startedAt: new Date().toISOString() },
      ],
    });
    const { processStartMs: _start, isCallerOrAncestor: _caller, ...real } = deps;
    const path = process.env['PATH'];
    try {
      process.env['PATH'] = '/nonexistent';
      expect((await endTaskWorker('T1', '/proj', real)).putOff).toEqual([
        { target: pid, reason: 'unknown' },
      ]);
      expect(exited).toEqual([]);
      child.kill('SIGKILL');
      await gone;
      expect((await endTaskWorker('T1', '/proj', real)).workersEnded).toEqual(['i1']);
    } finally {
      process.env['PATH'] = path;
      child.kill('SIGKILL');
    }
  });

  describe('a worker that still writes its report when someone else closes its task (T16366)', () => {
    const worker = {
      recordId: 'r1',
      instanceId: 'i1',
      pid: 4001,
      pgid: 4001,
      startedAt: STARTED,
      sessionId: 'ses_worker',
    };
    const lease = { pid: 4002, pgid: 4002, procStartedAtMs: STARTED_MS, sessionId: 'ses_worker' };

    it('gets 60 seconds: nothing is signalled, its record and leases stay', async () => {
      const putOffEnd = vi.fn(async () => undefined);
      const { deps, signals, exited } = fakes({
        runningWorkers: async () => [worker],
        leaseProcesses: () => [lease],
        putOffEnd,
      });
      const res = await endTaskWorker('T1', '/proj', deps);
      expect(signals).toEqual([]);
      expect(exited).toEqual([]);
      expect(deps.releaseLeases).not.toHaveBeenCalled();
      expect(res.putOff).toEqual([{ target: 4001, reason: 'report' }]);
      const due = new Date(STARTED_MS + 60_000 + WORKER_REPORT_WAIT_MS).toISOString();
      expect(putOffEnd).toHaveBeenCalledExactlyOnceWith('/proj', 'T1', 'r1', due);
    });

    it.each([
      ['its report is stored', { ...worker, reported: true }],
      ['its time is up', { ...worker, endDueAt: STARTED }],
    ])('is ended once %s', async (_why, record) => {
      const putOffEnd = vi.fn(async () => undefined);
      const { deps, signals, exited } = fakes({ runningWorkers: async () => [record], putOffEnd });
      const res = await endTaskWorker('T1', '/proj', deps);
      expect(signals).toEqual([[-4001, 'SIGTERM']]);
      expect(exited).toEqual(['i1']);
      expect(res.putOff).toEqual([]);
      expect(putOffEnd).not.toHaveBeenCalled();
    });
  });

  it('falls back to the pid when the record has no process group', async () => {
    const { deps, signals } = fakes({
      runningWorkers: async () => [{ instanceId: 'i2', pid: 5005, pgid: null, startedAt: STARTED }],
    });
    await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([[5005, 'SIGTERM']]);
  });

  it('dry run (T15063): proves and reports the group, but signals, closes and releases nothing', async () => {
    const { deps, signals, exited } = fakes();
    const res = await endTaskWorker('T1', '/proj', deps, { dryRun: true });
    expect(res).toMatchObject({
      leasesReleased: 0,
      dequeued: false,
      workersEnded: ['i1'],
      signalled: [4001],
    });
    expect(signals).toEqual([]);
    expect(exited).toEqual([]);
    expect(deps.releaseLeases).not.toHaveBeenCalled();
    expect(deps.dequeue).not.toHaveBeenCalled();
  });

  it('dry run (T15063 AC2): plans no signal for a process it cannot prove is the worker', async () => {
    const { deps, signals } = fakes({ processStartMs: () => STARTED_MS + 3_600_000 });
    const res = await endTaskWorker('T1', '/proj', deps, { dryRun: true });
    expect(res.signalled).toEqual([]);
    expect(signals).toEqual([]);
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
    groupAlive: () => false,
  } satisfies Partial<EndWorkerDeps>;

  it('signals the process group recorded on the lease when there is no worker record', async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...noRecords,
      leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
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
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(signals).toEqual([]);
  });

  it("never signals the caller's own process group", async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...noRecords,
      leaseProcesses: () => [{ pid: 7001, pgid: 100, procStartedAtMs: STARTED_MS }],
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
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
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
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

describe('a group whose leader exited (T14805, T16366)', () => {
  const base = {
    runningWorkers: async () => [],
    markExited: async () => undefined,
    releaseLeases: () => 1,
    dequeue: () => false,
    processStartMs: () => null, // the leader is gone
    isCallerOrAncestor: () => false,
    otherTaskProcesses: () => new Set<number>(),
    callerPgid: () => 100,
    groupMembers: () => [{ pid: 7002, startedMs: STARTED_MS + 5000 }],
    now: () => STARTED_MS + 60_000,
    leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
  } satisfies Partial<EndWorkerDeps>;

  it('still signals the group while it has live members', async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => true,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(signals).toEqual([[-7001, 'SIGTERM']]);
    expect(res.signalled).toEqual([7001]);
    expect(res.leftRunning).toEqual([]);
  });

  const ended = { pid: 7001, pgid: 7001, startedAt: STARTED, instanceId: 'i1' };
  const at = (seconds: number) => ({ pid: 7002, startedMs: STARTED_MS + seconds * 1000 });

  it('ends what a stopped worker left behind, and does not close its record again', async () => {
    const signal = vi.fn(() => true);
    const res = await endTaskWorker('T1', '/proj', {
      ...base,
      runningWorkers: async () => [
        { ...ended, stoppedAt: new Date(STARTED_MS + 10_000).toISOString() },
      ],
      leaseProcesses: () => [],
      groupAlive: () => true,
      signal,
    });
    expect(signal).toHaveBeenCalledExactlyOnceWith(-7001, 'SIGTERM');
    expect(res.workersEnded).toEqual([]);
  });

  it.each([
    ['the number was used again after the worker ended', [at(5), at(30)]],
    ['a member is older than the worker', [at(5), at(-3600)]],
    ['a member has no start time', [at(5), { pid: 7003, startedMs: null }]],
  ])('signals nothing and reports the group when %s', async (_why, members) => {
    const signal = vi.fn(() => true);
    const res = await endTaskWorker('T1', '/proj', {
      ...base,
      runningWorkers: async () => [
        { ...ended, stoppedAt: new Date(STARTED_MS + 10_000).toISOString() },
      ],
      groupAlive: () => true,
      groupMembers: () => members,
      signal,
    });
    expect(signal).not.toHaveBeenCalled();
    expect(res.leftRunning).toEqual([7001]);
  });

  it('signals nothing and keeps the lease when ps cannot list the group', async () => {
    const signal = vi.fn(() => true);
    const releaseLeases = vi.fn(() => 1);
    const res = await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => true,
      groupMembers: () => 'unknown',
      signal,
      releaseLeases,
    });
    expect(signal).not.toHaveBeenCalled();
    expect(releaseLeases).not.toHaveBeenCalled();
    expect(res.putOff).toEqual([{ target: 7001, reason: 'unknown' }]);
  });

  it('signals nothing once the group is empty', async () => {
    const signals: Array<[number, string]> = [];
    const res = await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => false,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(signals).toEqual([]);
    expect(res.leftRunning).toEqual([]);
  });

  it("never signals the caller's own group, or one another task's lease records", async () => {
    const signals: Array<[number, string]> = [];
    await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => true,
      callerPgid: () => 7001,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => true,
      otherTaskProcesses: () => new Set([7001]),
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    await endTaskWorker('T1', '/proj', {
      ...base,
      groupAlive: () => true,
      otherTaskProcesses: () => new Set([7002]), // a leased member
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(signals).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'ends the surviving child of a real worker whose leader already exited',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'cleo-home-'));
      const proj = mkdtempSync(join(tmpdir(), 'lane-proj-'));
      const prevHome = process.env['CLEO_HOME'];
      process.env['CLEO_HOME'] = home;
      // The leader starts a child in its own group and exits at once.
      const leader = spawn('sh', ['-c', 'sleep 30 & echo $!'], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      leader.stdout.on('data', (d) => (out += d));
      // Wait for the pid line itself, not just 'exit': exit can fire before stdout is read, and
      // an empty read made childPid 0, whose SIGKILL in the finally below killed the whole test
      // group (T14906). Not 'close' either: the backgrounded sleep keeps stdout open.
      await new Promise<void>((r) => {
        const check = (): void => {
          if (out.includes('\n')) r();
        };
        leader.stdout.on('data', check);
        check();
      });
      await new Promise<void>((r) =>
        leader.exitCode !== null ? r() : leader.once('exit', () => r()),
      );
      leader.stdout.destroy();
      const childPid = Number(out.trim());
      expect(
        Number.isInteger(childPid) && childPid > 1,
        'orphan pid read: ' + JSON.stringify(out),
      ).toBe(true);
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        expect(alive(childPid)).toBe(true);
        const now = Date.now();
        writeAgentLease({
          id: 'l-orphaned',
          taskId: 'T1',
          projectRoot: proj,
          sessionId: null,
          takenAtMs: now,
          expiresAtMs: now + 600_000,
          pid: leader.pid as number,
          pgid: leader.pid as number,
          procStartedAtMs: now,
        });
        const res = await endTaskWorker('T1', proj, {
          runningWorkers: async () => [],
          markExited: async () => undefined,
        });
        expect(res.signalled).toEqual([leader.pid]);
        for (let i = 0; i < 100 && alive(childPid); i++)
          await new Promise((r) => setTimeout(r, 50));
        expect(alive(childPid)).toBe(false);
      } finally {
        try {
          if (Number.isInteger(childPid) && childPid > 1) process.kill(childPid, 'SIGKILL');
        } catch {
          // already gone
        }
        if (prevHome === undefined) delete process.env['CLEO_HOME'];
        else process.env['CLEO_HOME'] = prevHome;
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

describe('signalling never reaches the caller or its group (T14906)', () => {
  const self = { pid: 4242, pgid: 4200 };

  it.each([
    [0, 'process.kill(0) is the caller group'],
    [-0, 'negative zero'],
    [1, 'init'],
    [-1, 'every process the user owns'],
    [4242, 'the caller'],
    [-4242, 'a group led by the caller'],
    [4200, 'the caller group leader'],
    [-4200, 'the caller group'],
    [Number.NaN, 'an unparsed pid'],
    [12.5, 'a non-integer'],
  ])('refuses %s (%s)', (target) => {
    expect(isSafeSignalTarget(target, self)).toBe(false);
  });

  it('allows a foreign pid or group', () => {
    expect(isSafeSignalTarget(7001, self)).toBe(true);
    expect(isSafeSignalTarget(-7001, self)).toBe(true);
    expect(isSafeSignalTarget(-7001, { pid: 4242, pgid: null })).toBe(true);
  });

  it('reports a refused signal as left running, not signalled', async () => {
    const res = await endTaskWorker('T1', '/proj', {
      runningWorkers: async () => [],
      markExited: async () => undefined,
      releaseLeases: () => 0,
      dequeue: () => false,
      processStartMs: () => STARTED_MS,
      isCallerOrAncestor: () => false,
      otherTaskProcesses: () => new Set<number>(),
      callerPgid: () => null,
      leaseProcesses: () => [{ pid: 7001, pgid: 7001, procStartedAtMs: STARTED_MS }],
      signal: () => false,
    });
    expect(res.signalled).toEqual([]);
    expect(res.leftRunning).toEqual([7001]);
  });

  describe.skipIf(process.platform === 'win32')('with a sentinel in the test process group', () => {
    // Any kill aimed at this group (0, -pgid, -1) would end the sentinel and the test runner
    // with it. The spy decides with its OWN check, not the production isSafeSignalTarget: if
    // that regresses, the spy swallows the kill and records it, and the assertions below fail
    // cleanly instead of the runner dying (T14907).
    const realKill = process.kill.bind(process);
    const testPgid = Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim(),
    );
    const forbidden = (pid: number): boolean =>
      !Number.isInteger(pid) ||
      Math.abs(pid) <= 1 ||
      Math.abs(pid) === process.pid ||
      Math.abs(pid) === testPgid;
    let attempts: number[] = [];
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    beforeEach(() => {
      attempts = [];
      spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
        if (sig !== 0 && sig !== undefined && forbidden(pid)) {
          attempts.push(pid);
          return true;
        }
        return realKill(pid, sig as NodeJS.Signals);
      }) as typeof process.kill);
    });
    afterEach(() => spy?.mockRestore());

    it('leaves a same-group sentinel alive when its lease names our group and callerPgid is unknown', async () => {
      const pgid = ownProcessGroup();
      expect(pgid, 'the test needs its own group id').not.toBeNull();
      const home = mkdtempSync(join(tmpdir(), 'cleo-home-'));
      const proj = mkdtempSync(join(tmpdir(), 'lane-proj-'));
      const prevHome = process.env['CLEO_HOME'];
      process.env['CLEO_HOME'] = home;
      // Not detached: the sentinel shares the test process group.
      const sentinel = spawn('sleep', ['30'], { stdio: 'ignore' });
      const sentinelPid = sentinel.pid as number;
      const alive = (pid: number): boolean => {
        try {
          realKill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        const now = Date.now();
        // A corrupt or hostile lease that records our own group as the worker's.
        writeAgentLease({
          id: 'l-own-group',
          taskId: 'T1',
          projectRoot: proj,
          sessionId: null,
          takenAtMs: now,
          expiresAtMs: now + 600_000,
          pid: sentinelPid,
          pgid: pgid as number,
          procStartedAtMs: now,
        });
        const res = await endTaskWorker('T1', proj, {
          runningWorkers: async () => [],
          markExited: async () => undefined,
          // ps failed: neither the ancestor walk nor the group check in endProcess can see
          // our group, so only the signal guard stands between the lease and a group kill.
          callerPgid: () => null,
          isCallerOrAncestor: () => false,
        });
        expect(attempts, 'a kill aimed at the test group was attempted').toEqual([]);
        expect(res.signalled).toEqual([]);
        expect(res.leftRunning).toEqual([pgid]);
        await new Promise((r) => setTimeout(r, 200));
        expect(alive(sentinelPid)).toBe(true);
        expect(alive(process.pid)).toBe(true);
      } finally {
        sentinel.kill('SIGKILL');
        if (prevHome === undefined) delete process.env['CLEO_HOME'];
        else process.env['CLEO_HOME'] = prevHome;
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
      }
    }, 15_000);

    it('a regressed guard fails the test cleanly: the spy records the group kill and the runner survives', async () => {
      const pgid = ownProcessGroup() as number;
      // A signal seam with no guard at all, as the code was before T14906.
      const res = await endTaskWorker('T1', '/proj', {
        runningWorkers: async () => [],
        markExited: async () => undefined,
        releaseLeases: () => 0,
        dequeue: () => false,
        processStartMs: () => STARTED_MS,
        isCallerOrAncestor: () => false,
        otherTaskProcesses: () => new Set<number>(),
        callerPgid: () => null,
        leaseProcesses: () => [{ pid: 7001, pgid, procStartedAtMs: STARTED_MS }],
        signal: (target, sig) => {
          process.kill(target, sig);
          return true;
        },
      });
      expect(attempts).toEqual([-pgid]);
      expect(res.signalled).toEqual([pgid]);
      expect(() => realKill(process.pid, 0)).not.toThrow();
    });
  });
});

describe('endSessionWorker: an explicit session end (T14805)', () => {
  const lease = (sessionId: string, pgid: number) => ({
    pid: pgid,
    pgid,
    procStartedAtMs: STARTED_MS,
    sessionId,
  });
  const common = {
    runningWorkers: async () => [],
    markExited: async () => undefined,
    dequeue: () => true,
    processStartMs: () => STARTED_MS + 1000,
    isCallerOrAncestor: () => false,
    callerPgid: () => 100,
    groupAlive: () => true,
  } satisfies Partial<EndWorkerDeps>;

  it("signals only the ended session's group, leaves worker records and the queue alone", async () => {
    const signals: Array<[number, string]> = [];
    const scopes: unknown[] = [];
    const res = await endSessionWorker('ses_a', '/proj', {
      ...common,
      leaseProcesses: (_root, scope) => {
        scopes.push(scope);
        return [lease('ses_a', 8001)];
      },
      otherTaskProcesses: () => new Set([8002]),
      releaseLeases: () => 1,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(scopes).toEqual([{ sessionId: 'ses_a' }]);
    expect(signals).toEqual([[-8001, 'SIGTERM']]);
    expect(res.workersEnded).toEqual([]);
    expect(res.dequeued).toBe(false);
  });

  it("never signals a group another session's lease records, or the caller's", async () => {
    const signals: Array<[number, string]> = [];
    await endSessionWorker('ses_a', '/proj', {
      ...common,
      leaseProcesses: () => [lease('ses_a', 8002)],
      otherTaskProcesses: () => new Set([8002]),
      releaseLeases: () => 1,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    await endSessionWorker('ses_a', '/proj', {
      ...common,
      leaseProcesses: () => [lease('ses_a', 100)],
      otherTaskProcesses: () => new Set<number>(),
      releaseLeases: () => 1,
      signal: (t, s) => {
        signals.push([t, s]);
        return true;
      },
    });
    expect(signals).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    "ends one session's real group and leaves another session's running",
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'cleo-home-'));
      const proj = mkdtempSync(join(tmpdir(), 'lane-proj-'));
      const prevHome = process.env['CLEO_HOME'];
      process.env['CLEO_HOME'] = home;
      const mine = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      const theirs = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        const now = Date.now();
        const put = (id: string, sessionId: string, pid: number) =>
          writeAgentLease({
            id,
            taskId: 'T-' + id,
            projectRoot: proj,
            sessionId,
            takenAtMs: now,
            expiresAtMs: now + 600_000,
            pid,
            pgid: pid,
            procStartedAtMs: now,
          });
        put('a', 'ses_a', mine.pid as number);
        put('b', 'ses_b', theirs.pid as number);
        const res = await endSessionWorker('ses_a', proj);
        expect(res.signalled).toEqual([mine.pid]);
        for (let i = 0; i < 100 && alive(mine.pid as number); i++)
          await new Promise((r) => setTimeout(r, 50));
        expect(alive(mine.pid as number)).toBe(false);
        expect(alive(theirs.pid as number)).toBe(true);
        expect(liveAgentLeases().map((l) => l.sessionId)).toEqual(['ses_b']);
      } finally {
        mine.kill('SIGKILL');
        theirs.kill('SIGKILL');
        if (prevHome === undefined) delete process.env['CLEO_HOME'];
        else process.env['CLEO_HOME'] = prevHome;
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
