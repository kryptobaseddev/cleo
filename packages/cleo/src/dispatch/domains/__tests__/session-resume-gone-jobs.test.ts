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
        state: 'gone',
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
