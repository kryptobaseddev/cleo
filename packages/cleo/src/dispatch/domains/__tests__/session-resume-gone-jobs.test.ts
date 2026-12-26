/**
 * T14923: `cleo session resume` lists the registered background jobs whose
 * process is gone, with their restart hints.
 *
 * @task T14923
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'cleo-resume-jobs-'));

vi.mock('@cleocode/core/project-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: () => root,
}));
vi.mock('@cleocode/core/session/engine-ops', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/session/engine-ops')>()),
  sessionResume: vi.fn(async (_root: string, id: string) => ({
    success: true,
    data: { id, status: 'active' },
  })),
}));

import { SessionHandler } from '../session.js';

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('session resume lists gone background jobs (T14923)', () => {
  it('T15363: distinguishes a deliberate hold from a restart after a reboot in a fresh handler', async () => {
    const { registerBackgroundJob } = await import('@cleocode/core/sessions/background-jobs.js');
    mkdirSync(join(root, '.cleo'), { recursive: true });
    const { id } = await registerBackgroundJob(
      root,
      {
        command: './watch-private.sh',
        purpose: 'merge watcher',
        restartHint: 'restart-private',
        sessionId: 'old',
      },
      { bootAtMs: () => 0, isAlive: () => false },
    );
    const handler = new SessionHandler();
    expect(handler.getSupportedOperations().query).toContain('job.list');
    expect(handler.getSupportedOperations().mutate).toEqual(
      expect.arrayContaining(['job.hold', 'job.release']),
    );
    const reason = 'Wait for deployment';
    expect((await handler.query('job.hold', { id, reason })).success).toBe(false);
    expect((await handler.mutate('job.hold', { id, reason })).success).toBe(true);
    const fresh = new SessionHandler();
    const result = await fresh.mutate('resume', { sessionId: 'successor' });
    expect(result.data).toMatchObject({
      registeredJobs: {
        counts: { held: 1 },
        preview: [{ id, state: 'died-with-host', holdReason: reason }],
      },
      goneBackgroundJobs: [],
    });
    const inspected = await fresh.query('job.list', { id, gone: true });
    expect(inspected.data).toMatchObject({
      jobs: [{ id, state: 'died-with-host', restartHold: { reason } }],
    });
    expect(JSON.stringify([result.data, inspected.data])).not.toContain('private');
    const { listBackgroundJobs } = await import('@cleocode/core/sessions/background-jobs.js');
    const holdId = (await listBackgroundJobs(root)).find((job) => job.id === id)?.restartHold?.id;
    expect(holdId).toBeTruthy();
    expect((await fresh.mutate('job.release', { id, holdId: 'stale' })).success).toBe(false);
    expect((await fresh.mutate('job.release', { id, holdId })).success).toBe(true);
    expect((await fresh.mutate('resume', { sessionId: 'successor' })).data).toMatchObject({
      goneBackgroundJobs: [{ id, restartHint: 'restart-private' }],
    });
  });

  it('returns each gone job with its restart hint', async () => {
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'background-jobs.json'),
      JSON.stringify({
        jobs: [
          {
            id: 'job_deadbeef',
            command: './watch.sh',
            purpose: 'cron watcher',
            restartHint: 'nohup ./watch.sh &',
            pid: null,
            sessionId: 'ses_x',
            registeredAt: '2000-01-01T00:00:00.000Z',
            // A boot long before this machine's current one: a reboot since.
            bootAt: '2000-01-01T00:00:00.000Z',
          },
        ],
      }),
    );

    const res = await new SessionHandler().mutate('resume', { sessionId: 'ses_x' });

    expect(res.success).toBe(true);
    const data = res.data as { id: string; goneBackgroundJobs: Array<Record<string, unknown>> };
    expect(data.id).toBe('ses_x');
    expect(data.goneBackgroundJobs).toEqual([
      expect.objectContaining({
        id: 'job_deadbeef',
        restartHint: 'nohup ./watch.sh &',
        state: 'died-with-host',
        goneReason: 'reboot',
      }),
    ]);
  });
});

describe('session resume with an unreadable job registry (T14923)', () => {
  it('still resumes and reports a warning instead of hiding the failure', async () => {
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'background-jobs.json'), '{not json');

    const res = await new SessionHandler().mutate('resume', { sessionId: 'ses_x' });

    expect(res.success).toBe(true);
    const data = res.data as { goneBackgroundJobs: unknown[]; backgroundJobsWarning?: string };
    expect(data.goneBackgroundJobs).toEqual([]);
    expect(data.backgroundJobsWarning).toMatch(/background-jobs\.json is unreadable/);
  });
});
