/**
 * Supervised servers (T15059): the memory ceiling (SIGTERM, then SIGKILL after
 * the grace period), the maximum lifetime, the idle window and the stop when
 * the worker's dispatch ends.
 *
 * @task T15059
 */

import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBackgroundJobs, registerBackgroundJob } from '../../sessions/background-jobs.js';
import {
  decideServerStop,
  planServerLimits,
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-supervised-'));
  mkdirSync(join(root, '.cleo'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function register(
  limits: Partial<{ ceilingBytes: number; ttlMs: number; idleMs: number; graceMs: number }>,
  taskId = 'T1',
): Promise<string> {
  const job = await registerBackgroundJob(root, {
    command: STUBBORN.join(' '),
    purpose: 'test server',
    restartHint: 'cleo run --class server -- node',
    sessionId: 'ses_test',
    server: {
      argv: STUBBORN,
      cwd: root,
      logPath: join(root, 'server.log'),
      heapMb: 256,
      ceilingBytes: limits.ceilingBytes ?? 8 * GIB,
      idleMs: limits.idleMs ?? 60_000,
      ttlMs: limits.ttlMs ?? 60_000,
      graceMs: limits.graceMs ?? 300,
      taskId,
      ownerPid: null,
      serverPid: null,
      stoppedAt: null,
      stopReason: null,
      peakRssBytes: 0,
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

describe('decideServerStop (T15059)', () => {
  const base = { nowMs: 1000, startedAtMs: 0, lastOutputAtMs: 900, rssBytes: 1, ownerAlive: true };
  const limits = { ceilingBytes: 10, ttlMs: 5000, idleMs: 500 };

  it('runs on under every limit', () => {
    expect(decideServerStop(base, limits)).toBeNull();
  });

  it('stops a tree over its memory ceiling first', () => {
    expect(decideServerStop({ ...base, rssBytes: 11, nowMs: 9000 }, limits)).toBe('ceiling');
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

describe('planServerLimits (T15059)', () => {
  it('derives the heap from RAM and caps the ceiling at half of RAM', () => {
    const limits = planServerLimits({}, 64 * GIB);
    expect(limits.heapMb).toBe(4096);
    expect(limits.ceilingBytes).toBe(16 * GIB);
    expect(planServerLimits({ ceilingMb: 1_000_000 }, 64 * GIB).ceilingBytes).toBe(32 * GIB);
  });

  it('refuses a non-positive limit', () => {
    expect(() => planServerLimits({ ttlMinutes: 0 })).toThrow(/--ttl-min/);
  });
});

describe('superviseServer (T15059)', () => {
  it('stops a server over its ceiling with SIGTERM, then SIGKILL after the grace period, and reports it', async () => {
    const id = await register({ ceilingBytes: GIB });
    const notify = vi.fn(async () => undefined);
    const outcome = await superviseServer(root, id, {
      // Over the ceiling once the server has installed its SIGTERM handler.
      deps: { sample: () => (ready() ? 2 * GIB : 0), sampleMs: 20, notify },
    });
    expect(outcome).toEqual({ reason: 'ceiling', peakRssBytes: 2 * GIB, killed: true });
    const [job] = await listBackgroundJobs(root);
    expect(job?.server?.stopReason).toBe('ceiling');
    expect(job?.server?.stoppedAt).not.toBeNull();
    expect(job?.state).toBe('gone');
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      expect.stringContaining('memory ceiling'),
    );
  });

  it('stops a server at its maximum lifetime', async () => {
    const id = await register({ ttlMs: 100 });
    const outcome = await superviseServer(root, id, {
      deps: { sample: () => 0, sampleMs: 20, notify: async () => undefined },
    });
    expect(outcome.reason).toBe('ttl');
    const [job] = await listBackgroundJobs(root);
    expect(job?.server?.stopReason).toBe('ttl');
    expect(groupAlive(job?.server?.serverPid ?? 0)).toBe(false);
  });

  it("stops the server when its worker's dispatch ends, and drops the job", async () => {
    const id = await register({}, 'T7');
    const other = await register({}, 'T8');
    const stop = new AbortController();
    const notify = vi.fn(async () => undefined);
    const running = superviseServer(root, id, {
      stop: stop.signal,
      deps: { sample: () => 0, sampleMs: 20, notify },
    });
    // Wait until the supervisor has recorded the server.
    let serverPid: number | null = null;
    for (let i = 0; i < 100 && serverPid === null; i++) {
      await new Promise((done) => setTimeout(done, 20));
      serverPid =
        (await listBackgroundJobs(root)).find((j) => j.id === id)?.server?.serverPid ?? null;
    }
    expect(serverPid).not.toBeNull();

    const signalled: number[] = [];
    const stopped = await stopSupervisedServers(root, 'T7', {
      isAlive: () => true,
      signal: (pid) => {
        signalled.push(pid);
        stop.abort();
      },
      signalGroup: () => true,
    });
    expect(stopped).toEqual([id]);
    expect(signalled).toEqual([process.pid]);
    const outcome = await running;
    expect(outcome.reason).toBe('dispatch-ended');
    expect(groupAlive(serverPid ?? 0)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect((await listBackgroundJobs(root)).map((j) => j.id)).toEqual([other]);
  });
});
