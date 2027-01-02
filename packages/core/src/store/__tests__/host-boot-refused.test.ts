/**
 * A sandbox that refuses the uptime, as that of Codex on macOS does, ends no command and
 * makes nothing look gone (T16665).
 *
 * @task T16665
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostBackgroundJobProbe,
  probeBackgroundJob,
  registerBackgroundJob,
} from '../../sessions/background-jobs.js';
import { computeBriefing } from '../../sessions/briefing.js';
import { inspectCrashWorkers } from '../../sessions/crash-workers.js';
import { parseHint } from '../../sessions/terminal-identity.js';
import { closeBrainDb } from '../memory-sqlite.js';
import { hostBootMs } from '../pid-alive.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

const sandbox = vi.hoisted(() => ({ refuses: true }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const uptime = (): number => {
    if (!sandbox.refuses) return actual.uptime();
    throw Object.assign(new Error('A system error occurred: uv_uptime returned EPERM'), {
      code: 'ERR_SYSTEM_ERROR',
    });
  };
  return { ...actual, default: { ...actual, uptime }, uptime };
});

let env: TestDbEnv;

beforeEach(async () => {
  sandbox.refuses = true;
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
});

afterEach(async () => {
  closeBrainDb();
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('a refused uptime (T16665)', () => {
  it('is an unknown boot time', () => {
    expect(hostBootMs()).toBeNull();
    expect(hostBackgroundJobProbe.bootAtMs()).toBeNull();
    sandbox.refuses = false;
    expect(hostBootMs()).toBeLessThanOrEqual(Date.now());
  });

  it('lets the briefing answer', async () => {
    const briefing = await computeBriefing(env.tempDir, { prs: false });
    expect(briefing).toHaveProperty('nextTasks');
  });

  it('registers and lists a job, and calls none gone by a reboot', async () => {
    const job = await registerBackgroundJob(env.tempDir, {
      command: 'node watch.js',
      purpose: 'Watch',
      restartHint: 'node watch.js',
      pid: process.pid,
      sessionId: 'ses_1',
    });
    expect(job.bootAt).toBeNull();
    expect(probeBackgroundJob(job).goneReason).toBeNull();
    const old = { ...job, bootAt: '2020-01-01T00:00:00.000Z' };
    expect(probeBackgroundJob(old).goneReason).toBeNull();
    sandbox.refuses = false;
    expect(probeBackgroundJob(old)).toMatchObject({ state: 'gone', goneReason: 'reboot' });
    // Registered in the sandbox, read outside of it: no reboot is claimed either.
    expect(probeBackgroundJob(job).goneReason).toBeNull();
  });

  it('is a named gap of the crash report', async () => {
    const report = await inspectCrashWorkers(env.tempDir, { skipOrca: true, skipGit: true });
    expect(JSON.stringify(report)).toContain('host-boot-time-unavailable');
  });

  it('trusts no stored harness hint, which could be from before the boot', () => {
    const hint = { pid: 4242, startedAt: new Date().toUTCString(), program: 'codex' };
    expect(parseHint(hint)).toBeNull();
    expect(parseHint(hint, 0)).toMatchObject({ entry: { pid: 4242 } });
  });
});
