/**
 * Background job registry (T14923): a session registers a job with command,
 * purpose and restart hint; the gone list names jobs killed by a reboot or
 * whose process exited.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_JOBS_FILE,
  type BackgroundJobProbe,
  DEFAULT_JOB_HEARTBEAT_STALE_MS,
  heartbeatBackgroundJob,
  holdBackgroundJob,
  hostBackgroundJobProbe,
  listBackgroundJobs,
  listDiedBackgroundJobs,
  listGoneBackgroundJobs,
  probeBackgroundJob,
  registerBackgroundJob,
  releaseBackgroundJob,
  removeBackgroundJob,
} from '../background-jobs.js';

const BOOT = Date.parse('2026-12-14T00:00:00.000Z');

function probe(alive: ReadonlySet<number>, bootAt = BOOT): BackgroundJobProbe {
  return {
    isAlive: (pid) => alive.has(pid),
    startedAt: (pid) => `start-${pid}`,
    bootAtMs: () => bootAt,
  };
}

describe('background job registry (T14923)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-bgjobs-'));
    mkdirSync(join(root, '.cleo'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('stores command, purpose, restart hint, pid and session', async () => {
    const job = await registerBackgroundJob(
      root,
      {
        command: 'while true; do ./deploy.sh; sleep 60; done',
        purpose: 'deploy loop for staging',
        restartHint: 'nohup ./scripts/deploy-loop.sh &',
        pid: 4242,
        sessionId: 'ses_a',
      },
      probe(new Set([4242])),
    );
    expect(job).toMatchObject({
      command: 'while true; do ./deploy.sh; sleep 60; done',
      purpose: 'deploy loop for staging',
      restartHint: 'nohup ./scripts/deploy-loop.sh &',
      pid: 4242,
      sessionId: 'ses_a',
    });
    const onDisk = JSON.parse(readFileSync(join(root, BACKGROUND_JOBS_FILE), 'utf8'));
    expect(onDisk.jobs).toHaveLength(1);
    expect(onDisk.jobs[0].id).toBe(job.id);
  });

  it('refuses a job without a restart hint', async () => {
    await expect(
      registerBackgroundJob(root, {
        command: 'watch',
        purpose: 'p',
        restartHint: ' ',
        sessionId: 'ses_a',
      }),
    ).rejects.toThrow(/--restart is required/);
  });

  it('T15643: a recycled pid proves exit, but a missing start identity proves nothing', async () => {
    const p = probe(new Set([10]));
    const job = await registerBackgroundJob(
      root,
      {
        kind: 'watcher',
        owner: 'lead',
        target: '#42',
        pid: 10,
        command: 'watch',
        purpose: 'merge',
        restartHint: 'watch --pr 42',
        sessionId: 's',
      },
      p,
    );
    expect(await listBackgroundJobs(root, p)).toMatchObject([
      { pidStart: 'start-10', state: 'running' },
    ]);
    expect(await listGoneBackgroundJobs(root, { ...p, startedAt: () => 'new' })).toMatchObject([
      { id: job.id, state: 'gone', goneReason: 'pid-reused', restartHint: 'watch --pr 42' },
    ]);
    expect(probeBackgroundJob({ ...job, pidStart: undefined }, p).state).toBe('unknown');
    expect(probeBackgroundJob(job, { ...p, startedAt: () => null }).state).toBe('unknown');
    expect(probeBackgroundJob(job, { ...p, isAlive: () => null }).state).toBe('unknown');
  });

  it('T15643: local aliases and renamed hosts still detect exit and reboot', async () => {
    const p = probe(new Set([10]));
    const input = {
      command: 'watch',
      purpose: 'CI',
      restartHint: 'watch',
      sessionId: 'lead',
      target: 'T321',
      pid: 10,
    };
    const original = await registerBackgroundJob(root, input, p);
    expect(original.machineId).toMatch(/^[0-9a-f]{64}$/);
    const path = join(root, BACKGROUND_JOBS_FILE);
    writeFileSync(path, JSON.stringify({ jobs: [{ ...original, host: 'before-rename' }] }));
    for (const host of ['localhost', hostname().split('.')[0]]) {
      const job = await registerBackgroundJob(root, { ...input, host }, p);
      expect(job.machineId).toBe(original.machineId);
    }
    expect((await listBackgroundJobs(root, p)).map((job) => job.state)).toEqual(
      Array(3).fill('running'),
    );
    const dead = await listGoneBackgroundJobs(root, probe(new Set()));
    expect(dead.map((job) => job.goneReason)).toEqual(Array(3).fill('exited'));
    const reboot = probe(new Set([10]), BOOT + 3_600_000);
    expect((await listGoneBackgroundJobs(root, reboot)).map((job) => job.goneReason)).toEqual(
      Array(3).fill('reboot'),
    );
    expect(probeBackgroundJob({ ...original, machineId: '0'.repeat(64) }, reboot).state).toBe(
      'unknown',
    );
  });

  it('T15643: never probes remote work against local pids or local boot time', async () => {
    const p = { ...probe(new Set()), isAlive: vi.fn(() => false), startedAt: vi.fn(() => 'local') };
    const input = {
      command: 'run',
      purpose: 'deploy',
      restartHint: 'run again',
      sessionId: 's',
      target: 'T321',
      remoteId: 'dispatch-8',
      pid: 10,
    };
    await registerBackgroundJob(root, input, p);
    await registerBackgroundJob(root, { ...input, kind: 'worker', host: 'elsewhere.invalid' }, p);
    expect(await listBackgroundJobs(root, { ...p, bootAtMs: () => BOOT + 3600000 })).toMatchObject([
      { kind: 'remote', remoteId: 'dispatch-8', state: 'unknown' },
      { kind: 'worker', host: 'elsewhere.invalid', state: 'unknown' },
    ]);
    expect(p.startedAt).not.toHaveBeenCalled();
    expect(p.isAlive).not.toHaveBeenCalled();
  });

  it('T15643: validates tracked jobs and scrubs credentials before writing', async () => {
    const token = 'ghp_' + 'x'.repeat(36);
    const input = {
      command: `watch ${token}`,
      purpose: 'CI',
      restartHint: 'restart --token hidden-credential',
      sessionId: 'lead',
      target: 'T321',
    };
    await expect(registerBackgroundJob(root, { ...input, kind: 'other' })).rejects.toThrow(
      /--kind/,
    );
    await expect(registerBackgroundJob(root, { ...input, target: 'bad' })).rejects.toThrow(
      /--target/,
    );
    await expect(registerBackgroundJob(root, { ...input, kind: 'remote' })).rejects.toThrow(
      /--remote-id/,
    );
    await expect(registerBackgroundJob(root, { ...input, owner: ' ' })).rejects.toThrow(/owner/);
    expect(await registerBackgroundJob(root, input)).toMatchObject({
      owner: 'lead',
      kind: 'background',
      restartHint: 'restart --token [REDACTED]',
    });
    const text = readFileSync(join(root, BACKGROUND_JOBS_FILE), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain('hidden-credential');
    // A registration written by an older version must also be safe to display.
    const legacy = {
      ...(await listBackgroundJobs(root))[0],
      command: 'PASSWORD=hidden watch',
      restartHint: 'watch --token "hidden"',
    };
    writeFileSync(join(root, BACKGROUND_JOBS_FILE), JSON.stringify({ jobs: [legacy] }));
    expect(await listBackgroundJobs(root)).toMatchObject([
      { command: 'PASSWORD=[REDACTED] watch', restartHint: 'watch --token [REDACTED]' },
    ]);
  });

  it('lists as gone the jobs whose process exited, not the running ones', async () => {
    const alive = new Set([10, 20]);
    const p = probe(alive);
    const running = await registerBackgroundJob(
      root,
      { command: 'a', purpose: 'a', restartHint: 'ra', pid: 10, sessionId: 's' },
      p,
    );
    const exited = await registerBackgroundJob(
      root,
      { command: 'b', purpose: 'b', restartHint: 'rb', pid: 20, sessionId: 's' },
      p,
    );
    const noPid = await registerBackgroundJob(
      root,
      { command: 'c', purpose: 'c', restartHint: 'rc', sessionId: 's' },
      p,
    );
    alive.delete(20);

    const gone = await listGoneBackgroundJobs(root, p);
    expect(gone.map((j) => [j.id, j.goneReason, j.restartHint])).toEqual([
      [exited.id, 'exited', 'rb'],
    ]);
    const states = Object.fromEntries(
      (await listBackgroundJobs(root, p)).map((j) => [j.id, j.state]),
    );
    expect(states).toEqual({ [running.id]: 'running', [exited.id]: 'gone', [noPid.id]: 'unknown' });
  });

  it('lists every job as gone after a reboot, even when its pid was reused', async () => {
    await registerBackgroundJob(
      root,
      { command: 'a', purpose: 'a', restartHint: 'ra', pid: 10, sessionId: 's' },
      probe(new Set([10])),
    );
    await registerBackgroundJob(
      root,
      { command: 'c', purpose: 'c', restartHint: 'rc', sessionId: 's' },
      probe(new Set()),
    );
    const afterReboot = probe(new Set([10]), BOOT + 3_600_000);
    const gone = await listGoneBackgroundJobs(root, afterReboot);
    expect(gone.map((j) => [j.command, j.goneReason])).toEqual([
      ['a', 'reboot'],
      ['c', 'reboot'],
    ]);
  });

  it('removes a job by id and refuses an unknown id', async () => {
    const job = await registerBackgroundJob(
      root,
      { command: 'a', purpose: 'a', restartHint: 'ra', sessionId: 's' },
      probe(new Set()),
    );
    await removeBackgroundJob(root, job.id);
    expect(await listBackgroundJobs(root, probe(new Set()))).toEqual([]);
    await expect(removeBackgroundJob(root, job.id)).rejects.toThrow(/No background job/);
  });

  it('keeps intentional stops out of recovery through process exit, reboot and stale release', async () => {
    const alive = new Set([10]);
    const current = probe(alive);
    const reboot = probe(new Set([10]), BOOT + 3_600_000);
    const { id } = await registerBackgroundJob(
      root,
      {
        command: 'watch',
        purpose: 'merge watcher',
        restartHint: 'verify branch first',
        pid: 10,
        sessionId: 'ses_a',
      },
      current,
    );
    const first = await holdBackgroundJob(root, id, '  wait for deployment  ');
    expect(first.reason).toBe('wait for deployment');
    expect(await listBackgroundJobs(root, current)).toMatchObject([
      { state: 'running', restartHold: first },
    ]);
    alive.clear();
    for (const [p, expectedState] of [
      [current, 'gone'],
      [reboot, 'died-with-host'],
    ] as const) {
      expect(await listBackgroundJobs(root, p)).toMatchObject([
        { state: expectedState, restartHold: first },
      ]);
      expect(await listGoneBackgroundJobs(root, p)).toEqual([]);
    }
    await expect(holdBackgroundJob(root, id, 'overwrite')).rejects.toThrow(/already/);
    await releaseBackgroundJob(root, id, first.id);
    const second = await holdBackgroundJob(root, id, first.reason);
    await expect(releaseBackgroundJob(root, id, first.id)).rejects.toThrow(/changed/);
    expect(await listGoneBackgroundJobs(root, reboot)).toEqual([]);
    await releaseBackgroundJob(root, id, second.id);
    expect(await listGoneBackgroundJobs(root, reboot)).toMatchObject([
      { id, restartHint: 'verify branch first' },
    ]);
  });

  it('refuses empty reasons, missing jobs and invalid release ids', async () => {
    await expect(holdBackgroundJob(root, 'missing', ' ')).rejects.toThrow(/reason/);
    await expect(holdBackgroundJob(root, 'missing', 'later')).rejects.toThrow(/No background job/);
    await expect(releaseBackgroundJob(root, 'missing', '')).rejects.toThrow(/hold/);
  });

  it('T15779 AC1: records owner session, purpose, pid, host boot id and heartbeat', async () => {
    const startMs = Date.parse('2026-12-25T15:50:00.000Z');
    const p: BackgroundJobProbe = {
      ...probe(new Set([4242]), BOOT),
      bootId: () => 'boot-uuid-1',
      nowMs: () => startMs,
    };
    const job = await registerBackgroundJob(
      root,
      {
        kind: 'watcher',
        target: '#42',
        command: './watch-pr.sh 42',
        purpose: 'waiting on PR #42 CI',
        restartHint: './watch-pr.sh 42',
        pid: 4242,
        sessionId: 'ses_lead_1',
      },
      p,
    );
    expect(job).toMatchObject({
      sessionId: 'ses_lead_1',
      purpose: 'waiting on PR #42 CI',
      pid: 4242,
      bootId: 'boot-uuid-1',
      heartbeatAt: '2026-12-25T15:50:00.000Z',
    });

    const beatMs = startMs + 60_000;
    const updated = await heartbeatBackgroundJob(
      root,
      job.id,
      { purpose: 'waiting on PR #42 merge queue' },
      { ...p, nowMs: () => beatMs },
    );
    expect(updated).toMatchObject({
      id: job.id,
      sessionId: 'ses_lead_1',
      purpose: 'waiting on PR #42 merge queue',
      pid: 4242,
      bootId: 'boot-uuid-1',
      heartbeatAt: '2026-12-25T15:51:00.000Z',
    });

    // Real host probe populates a host boot id on darwin/linux and an ISO heartbeat.
    const realJob = await registerBackgroundJob(
      root,
      {
        command: 'node watcher.mjs',
        purpose: 'real host probe check',
        restartHint: 'node watcher.mjs',
        pid: process.pid,
        sessionId: 'ses_real',
      },
      hostBackgroundJobProbe,
    );
    expect(realJob.heartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    if (process.platform === 'darwin' || process.platform === 'linux') {
      expect(typeof realJob.bootId).toBe('string');
      expect(realJob.bootId?.length).toBeGreaterThan(0);
    }

    await expect(heartbeatBackgroundJob(root, job.id, { purpose: '   ' }, p)).rejects.toThrow(
      /--purpose/,
    );
    await expect(heartbeatBackgroundJob(root, 'job_missing', {}, p)).rejects.toThrow(
      /No background job/,
    );
  });

  it('T15779 AC2: boot id change reads died-with-host with last known purpose, never running', async () => {
    const startMs = Date.parse('2026-12-25T15:50:00.000Z');
    const beforeReboot: BackgroundJobProbe = {
      ...probe(new Set([4242]), BOOT),
      bootId: () => 'boot-before',
      nowMs: () => startMs,
    };
    const job = await registerBackgroundJob(
      root,
      {
        kind: 'watcher',
        target: '#99',
        command: './watch-pr.sh 99',
        purpose: 'initial purpose',
        restartHint: './watch-pr.sh 99',
        pid: 4242,
        sessionId: 'ses_old',
      },
      beforeReboot,
    );
    await heartbeatBackgroundJob(
      root,
      job.id,
      { purpose: 'waiting on PR #99 review verdict' },
      { ...beforeReboot, nowMs: () => startMs + 30_000 },
    );

    // Same boot + fresh heartbeat -> running.
    expect(
      await listBackgroundJobs(root, { ...beforeReboot, nowMs: () => startMs + 60_000 }),
    ).toMatchObject([{ id: job.id, state: 'running', goneReason: null }]);

    // Host rebooted (boot id changed) — even within bootAt tolerance and with matching pidStart.
    const afterReboot: BackgroundJobProbe = {
      ...probe(new Set([4242]), BOOT + 10_000),
      bootId: () => 'boot-after',
      nowMs: () => startMs + 60_000,
    };
    const [probed] = await listBackgroundJobs(root, afterReboot);
    expect(probed).toMatchObject({
      id: job.id,
      sessionId: 'ses_old',
      purpose: 'waiting on PR #99 review verdict',
      bootId: 'boot-before',
      state: 'died-with-host',
      goneReason: 'reboot',
    });
    expect(probed?.state).not.toBe('running');
    expect(await listDiedBackgroundJobs(root, afterReboot)).toMatchObject([
      {
        id: job.id,
        purpose: 'waiting on PR #99 review verdict',
        state: 'died-with-host',
        goneReason: 'reboot',
        restartCommand: './watch-pr.sh 99',
      },
    ]);
  });

  it('T15779 AC2: non-heartbeating live job stays running past TTL and never triggers rearm', async () => {
    const startMs = Date.parse('2026-12-25T15:50:00.000Z');
    const base: BackgroundJobProbe = {
      ...probe(new Set([5555]), BOOT),
      bootId: () => 'boot-same',
      nowMs: () => startMs,
      uptimeMs: () => 10_000,
    };
    const job = await registerBackgroundJob(
      root,
      {
        kind: 'watcher',
        target: '#42',
        command: './watch 42',
        purpose: 'Watch PR checks',
        restartHint: './watch 42',
        pid: 5555,
        sessionId: 'ses_lead',
      },
      base,
    );

    // 10 minutes later (past default 5 min TTL): never heartbeated, no TTL, PID still live.
    const laterProbe: BackgroundJobProbe = {
      ...base,
      nowMs: () => startMs + DEFAULT_JOB_HEARTBEAT_STALE_MS * 2,
      uptimeMs: () => 10_000 + DEFAULT_JOB_HEARTBEAT_STALE_MS * 2,
    };
    expect(await listBackgroundJobs(root, laterProbe)).toMatchObject([
      { id: job.id, state: 'running', goneReason: null },
    ]);
    expect(await listGoneBackgroundJobs(root, laterProbe)).toEqual([]);
    expect(await listDiedBackgroundJobs(root, laterProbe)).toEqual([]);
  });

  it('T15779 AC2: verified-alive pid outranks stale heartbeat; dead or unverifiable opt-in job reads died-with-host', async () => {
    const startMs = Date.parse('2026-12-25T15:50:00.000Z');
    const alive = new Set([5555]);
    const base: BackgroundJobProbe = {
      ...probe(alive, BOOT),
      bootId: () => 'boot-same',
      nowMs: () => startMs,
      uptimeMs: () => 10_000,
    };
    const withPid = await registerBackgroundJob(
      root,
      {
        command: './deploy-loop.sh',
        purpose: 'deploy loop for staging',
        restartHint: 'nohup ./deploy-loop.sh &',
        pid: 5555,
        heartbeatTtlMs: DEFAULT_JOB_HEARTBEAT_STALE_MS,
        sessionId: 'ses_old',
      },
      base,
    );
    const noPid = await registerBackgroundJob(
      root,
      {
        command: './helper.sh',
        purpose: 'waiting on deploy smoke',
        restartHint: './helper.sh',
        heartbeatTtlMs: DEFAULT_JOB_HEARTBEAT_STALE_MS,
        sessionId: 'ses_old',
      },
      base,
    );
    const explicitBeat = await registerBackgroundJob(
      root,
      {
        command: './watcher.sh',
        purpose: 'initial',
        restartHint: './watcher.sh',
        sessionId: 'ses_old',
      },
      base,
    );
    await heartbeatBackgroundJob(
      root,
      explicitBeat.id,
      { purpose: 'waiting on PR #100' },
      { ...base, nowMs: () => startMs + 1000, uptimeMs: () => 11_000 },
    );

    // Still within staleness window -> running (live pid) / unknown (no pid).
    const freshProbe: BackgroundJobProbe = {
      ...base,
      nowMs: () => startMs + DEFAULT_JOB_HEARTBEAT_STALE_MS - 1000,
      uptimeMs: () => 10_000 + DEFAULT_JOB_HEARTBEAT_STALE_MS - 1000,
    };
    expect((await listBackgroundJobs(root, freshProbe)).map((j) => [j.id, j.state])).toEqual([
      [withPid.id, 'running'],
      [noPid.id, 'unknown'],
      [explicitBeat.id, 'unknown'],
    ]);

    // Past staleness window: verified-alive PID stays running; unverifiable opt-in jobs read died-with-host.
    const staleProbe: BackgroundJobProbe = {
      ...base,
      nowMs: () => startMs + DEFAULT_JOB_HEARTBEAT_STALE_MS + 5000,
      uptimeMs: () => 10_000 + DEFAULT_JOB_HEARTBEAT_STALE_MS + 5000,
    };
    expect(await listBackgroundJobs(root, staleProbe)).toMatchObject([
      {
        id: withPid.id,
        purpose: 'deploy loop for staging',
        state: 'running',
        goneReason: null,
      },
      {
        id: noPid.id,
        purpose: 'waiting on deploy smoke',
        state: 'died-with-host',
        goneReason: 'stale-heartbeat',
      },
      {
        id: explicitBeat.id,
        purpose: 'waiting on PR #100',
        state: 'died-with-host',
        goneReason: 'stale-heartbeat',
      },
    ]);

    // Once the PID is dead, the stale opt-in job reads died-with-host (never running).
    alive.delete(5555);
    expect(await listBackgroundJobs(root, staleProbe)).toMatchObject([
      {
        id: withPid.id,
        purpose: 'deploy loop for staging',
        state: 'died-with-host',
        goneReason: 'stale-heartbeat',
      },
      { id: noPid.id, state: 'died-with-host', goneReason: 'stale-heartbeat' },
      { id: explicitBeat.id, state: 'died-with-host', goneReason: 'stale-heartbeat' },
    ]);

    // Held jobs stay excluded from died-job restart recovery.
    await holdBackgroundJob(root, noPid.id, 'Paused during migration');
    expect((await listDiedBackgroundJobs(root, staleProbe)).map((j) => j.id)).toEqual([
      withPid.id,
      explicitBeat.id,
    ]);
  });

  it('T15779 AC2: forward wall-clock jump does not falsely mark heartbeat-stamped job died-with-host', async () => {
    const startMs = Date.parse('2026-12-25T15:50:00.000Z');
    const base: BackgroundJobProbe = {
      ...probe(new Set(), BOOT),
      bootId: () => 'boot-same',
      nowMs: () => startMs,
      uptimeMs: () => 10_000,
    };
    const job = await registerBackgroundJob(
      root,
      {
        command: './helper.sh',
        purpose: 'waiting on CI',
        restartHint: './helper.sh',
        heartbeatTtlMs: 60_000,
        sessionId: 'ses_lead',
      },
      base,
    );

    // Wall clock jumps +15 minutes forward, while monotonic uptime only moves +10s.
    const clockJumpProbe: BackgroundJobProbe = {
      ...base,
      nowMs: () => startMs + 15 * 60_000,
      uptimeMs: () => 20_000,
    };
    expect(await listBackgroundJobs(root, clockJumpProbe)).toMatchObject([
      { id: job.id, state: 'unknown', goneReason: null },
    ]);
    expect(await listDiedBackgroundJobs(root, clockJumpProbe)).toEqual([]);

    // Once monotonic uptime actually elapses past the 60s TTL, it reads died-with-host.
    const trulyStaleProbe: BackgroundJobProbe = {
      ...base,
      nowMs: () => startMs + 15 * 60_000,
      uptimeMs: () => 75_000,
    };
    expect(await listBackgroundJobs(root, trulyStaleProbe)).toMatchObject([
      { id: job.id, state: 'died-with-host', goneReason: 'stale-heartbeat' },
    ]);
  });
});
