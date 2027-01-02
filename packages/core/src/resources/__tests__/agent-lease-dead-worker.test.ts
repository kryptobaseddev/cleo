/**
 * T15947: a spawned worker killed in a crash frees its slot after the grace, and only on
 * proof. The workers are real processes this file starts and kills.
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AgentSessionLease,
  agentLeaseDir,
  DEAD_PROCESS_GRACE_MS,
  liveAgentLeases,
  setAgentLeaseProcess,
  unexpiredAgentLeases,
  updateAgentLease,
  writeAgentLease,
} from '../agent-lease.js';
import type { ResourceSample } from '../backend.js';
import { _resetGovernorStateForTest, takeAgentSessionLease } from '../governor.js';

const MINUTE = 60_000;
const GB = 1024 ** 3;
const pressure = { avg10: 0, avg60: 0, avg300: 0, totalUs: 0 };
const SAMPLE: ResourceSample = {
  sampledAtMs: 1,
  pressureAvailable: true,
  memAvailableBytes: 14 * GB,
  globalPressure: { some: pressure, full: pressure },
  slicePressure: null,
  walObservations: [],
};
const OPTS = { sample: SAMPLE, cpuCount: 16, totalMemBytes: 64 * GB, agentMaxSessions: 1 } as const;

let home: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleo-dead-worker-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_RESOURCES_MODE', 'local');
  _resetGovernorStateForTest();
});

afterEach(async () => {
  await Promise.all(children.splice(0).map(kill));
  vi.unstubAllEnvs();
  _resetGovernorStateForTest();
  rmSync(home, { recursive: true, force: true });
});

/** A worker in its own process group, as spawn-execute starts one. */
async function worker(withChild = false): Promise<number> {
  const command = withChild ? 'sleep 120 & echo $!; wait' : 'exec sleep 120';
  const child = spawn('sh', ['-c', command], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  // Wait for the child to join the group before killing its parent.
  if (withChild) await once(child.stdout, 'data');
  else await once(child, 'spawn');
  return child.pid as number;
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
}

/** A lease the worker's first heartbeat recorded process `pid` on. */
function hold(pid: number | null, over: Partial<AgentSessionLease> = {}): void {
  writeAgentLease({
    id: 'L1',
    taskId: 'T1',
    projectRoot: home,
    sessionId: 'ses_worker',
    takenAtMs: Date.now() - 12 * MINUTE,
    expiresAtMs: Date.now() + 30 * MINUTE,
    ...over,
  });
  if (pid !== null)
    setAgentLeaseProcess('L1', { pid, pgid: pid, procStartedAtMs: Date.now() - 12 * MINUTE });
}

/** A running process of another user, which signal 0 answers with EPERM. */
function notOurs(): number {
  const pids = execFileSync('ps', ['-axo', 'pid='], { encoding: 'utf8' }).split('\n').map(Number);
  const found = pids.find((pid) => {
    if (pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  });
  if (found === undefined) throw new Error('no process of another user to probe');
  return found;
}

/** Put the lease's last renewal `ms` back. */
function quiet(ms: number): void {
  const at = new Date(Date.now() - ms);
  utimesSync(join(agentLeaseDir(), 'L1.json'), at, at);
}

const pastGrace = DEAD_PROCESS_GRACE_MS + MINUTE;
const counted = (): number => liveAgentLeases().length;

describe('a killed worker frees its agent-session slot (T15947)', () => {
  it('frees it once the grace is over, and the next spawn is admitted', async () => {
    hold(await worker());
    quiet(pastGrace);
    expect(counted()).toBe(1);
    await kill(children[0] as ChildProcess);
    quiet(MINUTE);
    expect(counted()).toBe(1); // within the grace
    expect('deferral' in (await takeAgentSessionLease('T2', home, MINUTE, OPTS))).toBe(true);
    quiet(pastGrace);
    expect(counted()).toBe(0);
    const next = await takeAgentSessionLease('T2', home, MINUTE, OPTS);
    expect('lease' in next && next.lease?.taskId).toBe('T2');
  });

  it('keeps the slot of a pid that is in use again, by this user or another', async () => {
    const reused = await worker();
    hold(reused, { takenAtMs: Date.now() - 60 * MINUTE });
    quiet(pastGrace);
    expect(counted()).toBe(1);
    const foreign = notOurs();
    updateAgentLease('L1', (cur) => ({ ...cur, pid: foreign, pgid: null }));
    quiet(pastGrace);
    expect(counted()).toBe(1);
  });

  it('keeps the slot when the probe fails', async () => {
    hold(await worker());
    await kill(children[0] as ChildProcess);
    quiet(pastGrace);
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('unreadable'), { code: 'EINVAL' });
    });
    expect(counted()).toBe(1);
    probe.mockRestore();
    expect(counted()).toBe(0);
  });

  it('keeps the slot of another host, and of a lease that names no host or start', async () => {
    hold(await worker());
    await kill(children[0] as ChildProcess);
    const recorded = unexpiredAgentLeases()[0] as AgentSessionLease;
    for (const over of [
      { procHost: 'another.0' },
      { procHost: undefined },
      { procStartedAtMs: null },
    ]) {
      writeAgentLease({ ...recorded, ...over });
      quiet(pastGrace);
      expect(counted()).toBe(1);
    }
  });

  it('keeps the slot while the worker left something running in its own group', async () => {
    hold(await worker(true));
    const group = children[0]?.pid as number;
    await kill(children[0] as ChildProcess);
    quiet(pastGrace);
    expect(counted()).toBe(1);
    process.kill(-group, 'SIGKILL');
    await vi.waitFor(() => expect(counted()).toBe(0));
  });

  it('keeps the slot of a spawn that has recorded no process yet', async () => {
    hold(null, { sessionId: null });
    quiet(pastGrace);
    expect(counted()).toBe(1);
  });

  it('a spawn that takes over the lease of a dead worker starts without its process', async () => {
    hold(await worker());
    await kill(children[0] as ChildProcess);
    quiet(MINUTE);
    const again = await takeAgentSessionLease('T1', home, 30 * MINUTE, OPTS);
    expect(again).toMatchObject({ reused: true, lease: { pid: null, procProbed: false } });
    quiet(pastGrace);
    expect(counted()).toBe(1);
  });

  it('a probe that finds none clears a dead process, never a live one', async () => {
    const pid = await worker();
    hold(pid);
    setAgentLeaseProcess('L1', null);
    expect(unexpiredAgentLeases()[0]?.pid).toBe(pid);
    await kill(children[0] as ChildProcess);
    setAgentLeaseProcess('L1', null);
    quiet(pastGrace);
    expect(liveAgentLeases()[0]?.pid).toBeNull();
  });

  it('a refused spawn names the holder, its age and when the slot is freed', async () => {
    hold(await worker());
    await kill(children[0] as ChildProcess);
    quiet(MINUTE);
    const refused = await takeAgentSessionLease('T2', home, MINUTE, OPTS);
    const reason = 'deferral' in refused ? refused.deferral.reason : '';
    expect(reason).toContain('held by T1 (ses_worker, 12 min)');
    const at = Date.parse(/freed at (\S+),/.exec(reason)?.[1] ?? '');
    expect(at - Date.now()).toBeGreaterThan(3 * MINUTE);
    expect(at - Date.now()).toBeLessThanOrEqual(4 * MINUTE + 1_000);
  });
});
