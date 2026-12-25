/**
 * T15779 AC3: The first briefing after an unclean stop lists background jobs
 * and watchers that died with the host (reboot or stale heartbeat) with their
 * last known purpose and restart command.
 *
 * @task T15779
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
  createDataAccessor: vi.fn(),
}));

vi.mock('../handoff.js', () => ({
  getLastHandoff: vi.fn().mockResolvedValue(null),
  getProjectHandoff: vi.fn().mockResolvedValue({ workstreams: [], sessionsRead: 0 }),
  readHandoffWindow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lifecycle/pipeline.js', () => ({
  getPipeline: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../memory/lessons.js', () => ({
  listLessons: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../memory/brain-retrieval.js', () => ({
  searchBrainCompact: vi.fn().mockResolvedValue({ results: [], total: 0, tokensEstimated: 0 }),
  buildRetrievalBundle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../memory/session-memory.js', () => ({
  getSessionMemoryContext: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', () => ({
  loadConfig: vi.fn().mockResolvedValue({ briefing: { opportunisticDream: false } }),
}));

import { capEnvelopeData } from '../../dispatch/mvi-projection.js';
import { renderBriefing } from '../../render/session/briefing.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  BACKGROUND_JOBS_FILE,
  heartbeatBackgroundJob,
  holdBackgroundJob,
  hostBackgroundJobProbe,
  registerBackgroundJob,
} from '../background-jobs.js';
import { computeBriefing } from '../briefing.js';

function setupMockAccessor(): void {
  const meta: Record<string, unknown> = {
    focus_state: { currentTask: null, currentPhase: null },
    file_meta: { schemaVersion: '2.10.0' },
  };
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue({
    loadSessions: vi.fn().mockResolvedValue([]),
    saveSessions: vi.fn().mockResolvedValue(undefined),
    getActiveSession: vi.fn().mockResolvedValue(null),
    resolveCurrentSession: vi.fn().mockResolvedValue(null),
    upsertSingleSession: vi.fn().mockResolvedValue(undefined),
    removeSingleSession: vi.fn().mockResolvedValue(undefined),
    queryTasks: vi.fn().mockResolvedValue({ tasks: [], total: 0 }),
    loadSingleTask: vi.fn().mockResolvedValue(null),
    getMetaValue: vi.fn().mockImplementation((key: string) => Promise.resolve(meta[key] ?? null)),
    setMetaValue: vi.fn().mockResolvedValue(undefined),
    loadArchive: vi.fn().mockResolvedValue(null),
    saveArchive: vi.fn().mockResolvedValue(undefined),
    appendLog: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    engine: 'sqlite' as const,
  });
}

describe('computeBriefing died background jobs (T15779 AC3)', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    setupMockAccessor();
    root = mkdtempSync(join(tmpdir(), 'cleo-briefing-died-jobs-'));
    mkdirSync(join(root, '.cleo'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('omits diedJobs when no background job registry exists', async () => {
    const briefing = await computeBriefing(root);
    expect(briefing.diedJobs).toBeUndefined();
    expect(briefing.warnings?.some((w) => w.includes('W_DIED_BACKGROUND_JOBS'))).toBeFalsy();
  });

  it('lists reboot-died and stale-heartbeat jobs with restartCommand, excludes running and held jobs', async () => {
    const preRebootProbe = {
      isAlive: () => true,
      startedAt: () => 'start-101',
      bootAtMs: () => Date.parse('2020-01-01T00:00:00.000Z'),
      bootId: () => 'pre-reboot-boot-uuid-0001',
      nowMs: () => Date.parse('2020-01-01T00:10:00.000Z'),
    };
    const rebooted = await registerBackgroundJob(
      root,
      {
        kind: 'watcher',
        target: '#42',
        command: './scripts/watch-pr.sh 42',
        purpose: 'initial merge watcher',
        restartHint: './scripts/watch-pr.sh 42 --resume',
        pid: 101,
        sessionId: 'ses_crashed_lead',
      },
      preRebootProbe,
    );
    await heartbeatBackgroundJob(
      root,
      rebooted.id,
      { purpose: 'waiting on PR #42 merge checks' },
      { ...preRebootProbe, nowMs: () => Date.parse('2020-01-01T00:12:00.000Z') },
    );

    // Same boot, opt-in stale heartbeat with unverifiable PID (older than 5 min default).
    const staleProbe = {
      isAlive: hostBackgroundJobProbe.isAlive,
      startedAt: hostBackgroundJobProbe.startedAt,
      bootAtMs: hostBackgroundJobProbe.bootAtMs,
      bootId: hostBackgroundJobProbe.bootId,
      nowMs: () => Date.now() - 15 * 60_000,
    };
    const stale = await registerBackgroundJob(
      root,
      {
        command: './scripts/deploy-loop.sh',
        purpose: 'deploy loop for staging',
        restartHint: 'nohup ./scripts/deploy-loop.sh &',
        heartbeatTtlMs: 60_000,
        sessionId: 'ses_crashed_lead',
      },
      staleProbe,
    );

    // Non-heartbeating live job registered 15 minutes ago: must stay running and never appear in diedJobs.
    await registerBackgroundJob(
      root,
      {
        command: 'node long-running-watcher.mjs',
        purpose: 'live non-heartbeating watcher',
        restartHint: 'node long-running-watcher.mjs',
        pid: process.pid,
        sessionId: 'ses_current',
      },
      staleProbe,
    );

    // Held pre-reboot job: must never suggest a restart command in briefing.diedJobs.
    const held = await registerBackgroundJob(
      root,
      {
        command: './scripts/held-job.sh',
        purpose: 'deliberately paused job',
        restartHint: './scripts/held-job.sh --secret-hint',
        pid: 202,
        sessionId: 'ses_crashed_lead',
      },
      preRebootProbe,
    );
    await holdBackgroundJob(root, held.id, 'Wait for schema freeze');

    // Currently healthy running job on this host: must not appear in diedJobs.
    await registerBackgroundJob(
      root,
      {
        command: 'node current-helper.mjs',
        purpose: 'live helper on current boot',
        restartHint: 'node current-helper.mjs',
        pid: process.pid,
        sessionId: 'ses_current',
      },
      hostBackgroundJobProbe,
    );

    const briefing = await computeBriefing(root);
    expect(briefing.diedJobs).toEqual([
      expect.objectContaining({
        id: rebooted.id,
        kind: 'watcher',
        target: '#42',
        sessionId: 'ses_crashed_lead',
        purpose: 'waiting on PR #42 merge checks',
        pid: 101,
        bootId: 'pre-reboot-boot-uuid-0001',
        heartbeatAt: '2020-01-01T00:12:00.000Z',
        state: 'died-with-host',
        goneReason: 'reboot',
        restartCommand: './scripts/watch-pr.sh 42 --resume',
      }),
      expect.objectContaining({
        id: stale.id,
        sessionId: 'ses_crashed_lead',
        purpose: 'deploy loop for staging',
        pid: null,
        state: 'died-with-host',
        goneReason: 'stale-heartbeat',
        restartCommand: 'nohup ./scripts/deploy-loop.sh &',
      }),
    ]);
    expect(JSON.stringify(briefing.diedJobs)).not.toContain('secret-hint');
    expect(briefing.warnings?.some((w) => w.startsWith('W_DIED_BACKGROUND_JOBS:'))).toBe(true);

    // Envelope byte capping keeps diedJobs visible.
    const capped = capEnvelopeData(
      { ...briefing, padding: 'x'.repeat(20_000) },
      { fullView: 'cleo briefing --full', capBytes: 4096 },
    );
    expect(capped.capped).toBe(true);
    expect((capped.data as { diedJobs?: unknown[] }).diedJobs).toHaveLength(2);

    // Human renderer prints the died jobs and their restart commands.
    const rendered = renderBriefing(briefing as unknown as Record<string, unknown>, false);
    expect(rendered).toContain('Died Background Jobs (2)');
    expect(rendered).toContain('waiting on PR #42 merge checks');
    expect(rendered).toContain('./scripts/watch-pr.sh 42 --resume');
    expect(rendered).toContain('nohup ./scripts/deploy-loop.sh &');
  });

  it('warns instead of hiding failure when background-jobs.json is corrupt', async () => {
    writeFileSync(join(root, BACKGROUND_JOBS_FILE), '{not-valid-json');
    const briefing = await computeBriefing(root);
    expect(briefing.diedJobs).toBeUndefined();
    expect(briefing.warnings?.some((w) => w.includes('Died background jobs unavailable'))).toBe(
      true,
    );
  });
});
