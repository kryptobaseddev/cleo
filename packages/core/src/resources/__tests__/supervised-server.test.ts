/**
 * Supervised servers (T15059): the memory ceiling on the physical footprint
 * (SIGTERM, then SIGKILL after the grace period), unknown footprints, the
 * maximum lifetime, the dispatch-end stops (task, worker_done, session, take-over
 * of the task), a supervisor killed with SIGKILL, pid reuse and the janitor's reaper.
 *
 * @task T15059
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopDispatchServers } from '../../orchestrate/orca-execution.js';
import {
  listBackgroundJobs,
  listGoneBackgroundJobs,
  registerBackgroundJob,
} from '../../sessions/background-jobs.js';
import {
  isSameProcess,
  parseFootprintOutput,
  parseProcStatusBytes,
  processStartMs,
  processTreeFootprint,
  treePids,
} from '../process-footprint.js';
import {
  decideDispatchEnd,
  decideServerStop,
  planServerLimits,
  reapOrphanedServers,
  SERVER_GUARD_SCRIPT,
  SERVER_UNMEASURED_LIMIT,
  serverNodeOptions,
  stopSupervisedServers,
  superviseServer,
} from '../supervised-server.js';

const GIB = 1024 ** 3;

/** A server that ignores SIGTERM, like the next-server of 2026-12-18. */
const STUBBORN = [
  process.execPath,
  '-e',
  "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
];

let root: string;
const spawned: ChildProcess[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-supervised-'));
  mkdirSync(join(root, '.cleo'));
});

afterEach(() => {
  for (const child of spawned.splice(0)) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  rmSync(root, { recursive: true, force: true });
});

interface Registered {
  sessionId?: string;
  ceilingBytes?: number;
  ttlMs?: number;
  taskId?: string | null;
  pid?: number;
  serverPid?: number | null;
  serverStartedAtMs?: number | null;
  supervisorStartedAtMs?: number | null;
}

async function register(o: Registered = {}): Promise<string> {
  const job = await registerBackgroundJob(root, {
    command: STUBBORN.join(' '),
    purpose: 'test server',
    restartHint: 'cleo run --class server -- node',
    sessionId: o.sessionId ?? 'ses_test',
    ...(o.pid !== undefined ? { pid: o.pid } : {}),
    server: {
      argv: STUBBORN,
      cwd: root,
      logPath: join(root, 'server.log'),
      heapMb: 256,
      ceilingBytes: o.ceilingBytes ?? 8 * GIB,
      idleMs: 60_000,
      ttlMs: o.ttlMs ?? 60_000,
      graceMs: 300,
      taskId: o.taskId === undefined ? 'T1' : o.taskId,
      ownerPid: null,
      serverPid: o.serverPid ?? null,
      serverStartedAtMs: o.serverStartedAtMs ?? null,
      supervisorStartedAtMs: o.supervisorStartedAtMs ?? null,
      stoppedAt: null,
      stopReason: null,
      peakFootprintBytes: 0,
    },
  });
  return job.id;
}

function ready(): boolean {
  try {
    return statSync(join(root, 'server.log')).size > 0;
  } catch {
    return false;
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, 25));
  }
  return check();
}

/** A stubborn process as its own group, the way the guard leads one. */
function spawnGroup(): ChildProcess {
  const child = spawn(STUBBORN[0] as string, STUBBORN.slice(1), {
    detached: true,
    stdio: 'ignore',
  });
  spawned.push(child);
  return child;
}

const quiet = { sampleMs: 20, notify: async () => undefined, dispatchEnd: async () => null };

describe('decideServerStop (T15059)', () => {
  const base = {
    nowMs: 1000,
    startedAtMs: 0,
    lastOutputAtMs: 900,
    footprintBytes: 1 as number | null,
    unknownSamples: 0,
    ownerAlive: true,
  };
  const limits = { ceilingBytes: 10, ttlMs: 5000, idleMs: 500 };

  it('runs on under every limit', () => {
    expect(decideServerStop(base, limits)).toBeNull();
  });

  it('stops a tree over its memory ceiling first', () => {
    expect(decideServerStop({ ...base, footprintBytes: 11, nowMs: 9000 }, limits)).toBe('ceiling');
  });

  it('never reads an unknown footprint as 0 bytes: it stops after repeated failures', () => {
    const unknown = { ...base, footprintBytes: null };
    expect(
      decideServerStop({ ...unknown, unknownSamples: SERVER_UNMEASURED_LIMIT - 1 }, limits),
    ).toBeNull();
    expect(decideServerStop({ ...unknown, unknownSamples: SERVER_UNMEASURED_LIMIT }, limits)).toBe(
      'unmeasured',
    );
  });

  it('stops at its maximum lifetime', () => {
    expect(decideServerStop({ ...base, nowMs: 5000, lastOutputAtMs: 4900 }, limits)).toBe('ttl');
  });

  it('stops after its idle window without output', () => {
    expect(decideServerStop({ ...base, lastOutputAtMs: 400 }, limits)).toBe('idle');
  });

  it('stops when the agent that started it exits', () => {
    expect(decideServerStop({ ...base, ownerAlive: false }, limits)).toBe('owner-exited');
  });
});

describe('limits and heap (T15059)', () => {
  it('derives the heap from RAM and caps the ceiling at half of RAM', () => {
    const limits = planServerLimits({}, 64 * GIB);
    expect(limits.heapMb).toBe(4096);
    expect(limits.ceilingBytes).toBe(16 * GIB);
    expect(planServerLimits({ ceilingMb: 1_000_000 }, 64 * GIB).ceilingBytes).toBe(32 * GIB);
  });

  it('refuses a non-positive limit', () => {
    expect(() => planServerLimits({ ttlMinutes: 0 })).toThrow(/--ttl-min/);
  });

  it('keeps a stricter inherited heap and lowers a looser one', () => {
    expect(serverNodeOptions('--max-old-space-size=512', 4096, 65536)).toBe(
      '--max-old-space-size=512',
    );
    expect(serverNodeOptions('--inspect --max-old-space-size=16384', 4096, 65536)).toBe(
      '--inspect --max-old-space-size=4096',
    );
    expect(serverNodeOptions(undefined, 4096, 65536)).toBe('--max-old-space-size=4096');
  });
});

describe('physical footprint (T15059)', () => {
  it('reads the macOS phys_footprint of every process', () => {
    const out = [
      'node [101]: 64-bit    Footprint: 61000000000 B (16384 bytes per page)',
      'node [102]: 64-bit    Footprint: 2048 B (16384 bytes per page)',
      'Summary Footprint: 61000002048 B',
    ].join('\n');
    expect([...parseFootprintOutput(out)]).toEqual([
      [101, 61_000_000_000],
      [102, 2048],
    ]);
  });

  it('counts Linux swap with resident memory', () => {
    expect(parseProcStatusBytes('Name:\tnode\nVmRSS:\t  1000 kB\nVmSwap:\t60000000 kB\n')).toBe(
      (1000 + 60_000_000) * 1024,
    );
    expect(parseProcStatusBytes('VmRSS: 1000 kB\nVmSwap: 0 kB')).toBe(1000 * 1024);
    expect(parseProcStatusBytes('VmRSS: 1000 kB')).toBeNull();
    expect(parseProcStatusBytes('VmRSS: 1000 kB', false)).toBe(1000 * 1024);
    expect(parseProcStatusBytes('Name:\tzombie\n')).toBeNull();
  });

  it('walks the process tree', () => {
    expect(treePids('1 0\n10 1\n11 10\n12 11\n20 1\n', 10).sort()).toEqual([10, 11, 12]);
    expect(treePids('1 0\n', 10)).toEqual([]);
  });

  it('measures a live tree, and reads a gone one as unknown', () => {
    expect(processTreeFootprint(process.pid)).toBeGreaterThan(0);
    expect(processTreeFootprint(2 ** 22 + 12345)).toBeNull();
  });

  it('never takes a reused pid for the recorded process', () => {
    expect(isSameProcess(42, 1_000_000, () => 1_000_000 + 60_000)).toBe(false);
    expect(isSameProcess(42, null, () => 1_000_000)).toBe(false);
    expect(isSameProcess(42, 1_000_000, () => 1_000_000 + 1000)).toBe(true);
    const started = processStartMs(process.pid);
    expect(started).not.toBeNull();
    expect(isSameProcess(process.pid, started)).toBe(true);
  });
});

describe('superviseServer (T15059)', () => {
  it('stops a server over its ceiling with SIGTERM, then SIGKILL after the grace period, and reports it', async () => {
    const id = await register({ ceilingBytes: GIB });
    const notify = vi.fn(async () => undefined);
    const outcome = await superviseServer(root, id, {
      // Over the ceiling once the server has installed its SIGTERM handler.
      deps: { ...quiet, sample: () => (ready() ? 2 * GIB : 1), notify },
    });
    expect(outcome).toEqual({ reason: 'ceiling', peakFootprintBytes: 2 * GIB, killed: true });
    const [job] = await listBackgroundJobs(root);
    expect(job?.server?.stopReason).toBe('ceiling');
    expect(job?.state).toBe('gone');
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      expect.stringMatching(
        new RegExp(
          `^Supervised server ${id} stopped \\(ceiling\\): .*memory ceiling.*Log: .*server\\.log$`,
        ),
      ),
    );
    expect(JSON.stringify(notify.mock.calls.map((call: unknown[]) => call[1]))).not.toContain(
      'setInterval',
    );
  });

  it('stops a server whose footprint cannot be read, instead of reading it as 0 bytes', async () => {
    const id = await register();
    const outcome = await superviseServer(root, id, { deps: { ...quiet, sample: () => null } });
    expect(outcome.reason).toBe('unmeasured');
    const [job] = await listBackgroundJobs(root);
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
  });

  it('stops a server at its maximum lifetime', async () => {
    const id = await register({ ttlMs: 100 });
    const outcome = await superviseServer(root, id, { deps: { ...quiet, sample: () => 1 } });
    expect(outcome.reason).toBe('ttl');
    const [job] = await listBackgroundJobs(root);
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
  });

  it('stops the server when another session takes its task over, and says so', async () => {
    const id = await register();
    const outcome = await superviseServer(root, id, {
      deps: {
        ...quiet,
        sample: () => 1,
        dispatchCheckMs: 0,
        dispatchEnd: async () => 'task-taken-over',
      },
    });
    expect(outcome.reason).toBe('task-taken-over');
    expect(readFileSync(join(root, 'server.log'), 'utf8')).toContain(
      `Supervised server ${id} stopped (task-taken-over): another session claimed its task T1;`,
    );
    const [job] = await listBackgroundJobs(root);
    expect(job?.server?.stopReason).toBe('task-taken-over');
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
  });

  describe('the end of a dispatch', () => {
    const now = '2026-12-29T01:00:00.000Z';
    const claim = (sessionId: string, leaseExpiresAt: string) => ({
      sessionId,
      agentId: null,
      claimedAt: '2026-12-29T00:00:00.000Z',
      leaseExpiresAt,
    });
    const live = '2026-12-29T01:10:00.000Z';
    const expired = '2026-12-29T00:30:00.000Z';
    const active = { status: 'active' } as const;

    it.each([
      ['its own claim is live', claim('ses_a', live)],
      ['its own lease expired', claim('ses_a', expired)],
      ['the session claimed another task and released this one', undefined],
      ['an expired claim of another session is left', claim('ses_b', expired)],
    ])('is not reached while %s', (_name, held) => {
      const task = { status: 'pending', claim: held } as const;
      expect(decideDispatchEnd('ses_a', active, task, now)).toBeNull();
    });

    it('is reached with the session, the task or a take-over', () => {
      const open = { status: 'active', claim: claim('ses_a', live) } as const;
      expect(decideDispatchEnd('ses_a', { status: 'ended' }, open, now)).toBe('session-ended');
      expect(decideDispatchEnd('ses_a', { status: 'orphaned' }, null, now)).toBe('session-ended');
      for (const status of ['done', 'cancelled'] as const) {
        expect(decideDispatchEnd('ses_a', active, { status }, now)).toBe('task-closed');
      }
      const taken = { status: 'active', claim: claim('ses_b', live) } as const;
      expect(decideDispatchEnd('ses_a', active, taken, now)).toBe('task-taken-over');
    });
  });

  it("stops the server when its worker's dispatch ends, and drops the job", async () => {
    const id = await register({ taskId: 'T7' });
    const other = await register({ taskId: 'T8' });
    const stop = new AbortController();
    let serverPid = 0;
    let goneProbes = 0;
    const running = superviseServer(root, id, {
      stop: stop.signal,
      deps: {
        ...quiet,
        sample: (pid) => {
          serverPid = pid;
          return 1;
        },
        // Keep a descendant visible for one probe after the real group disappears.
        groupAlive: (pgid) => {
          if (groupAlive(pgid)) return true;
          goneProbes++;
          return goneProbes === 1;
        },
      },
    });
    // Sampling starts after registration. The server prints only after installing its handler.
    expect(await until(() => serverPid > 1 && ready())).toBe(true);
    const job = (await listBackgroundJobs(root)).find((j) => j.id === id);
    expect(job?.server?.serverPid).toBe(serverPid);

    const signalled: number[] = [];
    const stopped = await stopSupervisedServers(root, 'T7', {
      sameProcess: () => true,
      groupAlive,
      signal: (pid) => {
        signalled.push(pid);
        stop.abort();
      },
      signalGroup: () => true,
      now: () => Date.now(),
    });
    expect(stopped).toEqual([id]);
    expect(signalled).toEqual([process.pid]);
    expect(await running).toMatchObject({ reason: 'dispatch-ended', killed: true });
    expect(goneProbes).toBeGreaterThanOrEqual(2);
    expect(groupAlive(serverPid)).toBe(false);
    expect((await listBackgroundJobs(root)).map((j) => j.id)).toEqual([other]);
  });
});

describe('a server never outlives its supervisor (T15059)', () => {
  it('stops the server when its supervisor is killed with SIGKILL', async () => {
    // The supervisor: holds the guard's stdin pipe, like superviseServer does.
    const supervisor = spawn(
      process.execPath,
      [
        '-e',
        [
          "const { spawn } = process.getBuiltinModule('node:child_process');",
          "const g = spawn(process.execPath, ['-e', process.env.GUARD], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, CLEO_SERVER_GUARD: process.env.SPEC } });",
          'console.log(g.pid);',
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      ],
      {
        env: {
          ...process.env,
          GUARD: SERVER_GUARD_SCRIPT,
          SPEC: JSON.stringify({ argv: STUBBORN, graceMs: 300 }),
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    spawned.push(supervisor);
    const guardPid = await new Promise<number>((done) =>
      supervisor.stdout?.once('data', (b: Buffer) => done(Number(String(b).trim()))),
    );
    expect(groupAlive(guardPid)).toBe(true);
    // Let the server install its SIGTERM handler: only SIGKILL stops it then.
    await new Promise((done) => setTimeout(done, 400));
    supervisor.kill('SIGKILL');
    expect(await until(() => !groupAlive(guardPid))).toBe(true);
  });
});

describe('stops by recorded pid and start time (T15059)', () => {
  it('stops a dispatch through worker_done, signalling the supervisor it recorded', async () => {
    const supervisor = spawnGroup();
    const pid = supervisor.pid as number;
    await until(() => processStartMs(pid) !== null);
    const id = await register({ taskId: 'T9', pid, supervisorStartedAtMs: processStartMs(pid) });
    expect(await stopDispatchServers(root, 'T9')).toEqual([id]);
    // The stubborn stand-in ignores SIGTERM: the signal was delivered, nothing else killed.
    expect(await listBackgroundJobs(root)).toEqual([]);
  });

  it('T15886 leaves the next worker and a sibling task running on delayed cleanup', async () => {
    const finished = await register({ taskId: 'T9' });
    const next = await register({ taskId: 'T9', sessionId: 'ses_next' });
    const sibling = await register({ taskId: 'T8' });
    expect(await stopDispatchServers(root, 'T9', 'ses_test')).toEqual([finished]);
    expect((await listBackgroundJobs(root)).map((j) => j.id).sort()).toEqual(
      [next, sibling].sort(),
    );
  });

  it('signals nothing when a recorded pid now belongs to another process', async () => {
    const id = await register({
      pid: 4242,
      serverPid: 4343,
      supervisorStartedAtMs: 1,
      serverStartedAtMs: 1,
    });
    const signal = vi.fn();
    const signalGroup = vi.fn(() => true);
    const stopped = await stopSupervisedServers(root, 'T1', {
      sameProcess: () => false,
      groupAlive: () => true,
      signal,
      signalGroup,
      now: () => Date.now(),
    });
    expect(stopped).toEqual([id]);
    expect(signal).not.toHaveBeenCalled();
    expect(signalGroup).not.toHaveBeenCalled();
  });

  it('the janitor stops a server whose supervisor died, and resume lists it even with no task', async () => {
    const server = spawnGroup();
    const serverPid = server.pid as number;
    await new Promise((done) => setTimeout(done, 300));
    const id = await register({
      taskId: null,
      pid: 2 ** 22 + 777,
      supervisorStartedAtMs: 1,
      serverPid,
      serverStartedAtMs: processStartMs(serverPid),
    });
    const notify = vi.fn(async () => undefined);
    const reaped = await reapOrphanedServers(
      root,
      {
        sameProcess: (pid, at) => isSameProcess(pid, at),
        groupAlive,
        signal: () => undefined,
        signalGroup: (pgid, sig) => {
          process.kill(-pgid, sig);
          return true;
        },
        now: () => Date.now(),
      },
      notify,
    );
    expect(reaped).toEqual([id]);
    expect(await until(() => !groupAlive(serverPid))).toBe(true);
    const gone = await listGoneBackgroundJobs(root);
    expect(gone.map((j) => [j.id, j.server?.stopReason])).toEqual([[id, 'supervisor-lost']]);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      expect.stringContaining('supervisor died'),
    );
  });
});
