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
  holdBackgroundJob,
  inspectBackgroundJob,
  listBackgroundJobs,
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

  it.skipIf(process.platform === 'win32')(
    'T16110: a live job reads as running when ps takes longer than a second',
    async () => {
      const slow = join(root, 'ps');
      writeFileSync(slow, '#!/bin/sh\nsleep 1.5\nPATH=/usr/bin:/bin\nexec ps "$@"\n', {
        mode: 0o755,
      });
      vi.stubEnv('PATH', `${root}:${process.env['PATH']}`);
      try {
        const job = await registerBackgroundJob(root, {
          command: 'watch',
          purpose: 'p',
          restartHint: 'r',
          pid: process.pid,
          sessionId: 'ses_a',
        });
        expect(job.pidStart).toEqual(expect.any(String));
        expect(await listBackgroundJobs(root)).toMatchObject([{ id: job.id, state: 'running' }]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
    20_000,
  );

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
    const unrecorded = probeBackgroundJob({ ...job, pidStart: undefined }, p);
    expect(inspectBackgroundJob(unrecorded)).toMatchObject({
      state: 'unknown',
      unknownReason: expect.stringContaining(
        'pid 10 is alive, but its start time was not recorded',
      ),
    });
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
    for (const p of [current, reboot]) {
      expect(await listBackgroundJobs(root, p)).toMatchObject([
        { state: 'gone', restartHold: first },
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
});
