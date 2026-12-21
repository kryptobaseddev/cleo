/**
 * Background job registry (T14923): a session registers a job with command,
 * purpose and restart hint; the gone list names jobs killed by a reboot or
 * whose process exited.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKGROUND_JOBS_FILE,
  type BackgroundJobProbe,
  holdBackgroundJob,
  listBackgroundJobs,
  listGoneBackgroundJobs,
  registerBackgroundJob,
  releaseBackgroundJob,
  removeBackgroundJob,
} from '../background-jobs.js';

const BOOT = Date.parse('2026-12-14T00:00:00.000Z');

function probe(alive: ReadonlySet<number>, bootAt = BOOT): BackgroundJobProbe {
  return { isAlive: (pid) => alive.has(pid), bootAtMs: () => bootAt };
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
