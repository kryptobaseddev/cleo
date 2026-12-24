/**
 * Lead crash checkpoints (T15649, design slice 6).
 * Proves transactional intent, throttled refresh, durable recovery and age,
 * plus last-known-good external facts after a probe failure.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { closeAllDatabases, getNativeTasksDb } from '../../store/sqlite.js';
import { setClaimClock } from '../../store/task-claim.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { updateTask } from '../../tasks/update.js';
import { registerBackgroundJob } from '../background-jobs.js';
import {
  LEAD_CHECKPOINT_KEY,
  LEAD_CHECKPOINT_THROTTLE_MS,
  type LeadCrashCheckpoint,
  readLeadCrashCheckpoint,
  refreshLeadCrashCheckpoint,
} from '../lead-checkpoint.js';
import { computeResumeSummary, readResumeLead } from '../resume-board.js';

const HEAD = 'a'.repeat(40);
const LEAD = 'ses_20261224000000_lead00';

describe('lead crash checkpoint (T15649)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    await bindTestSession(env, LEAD);
    const { projectId } = JSON.parse(
      readFileSync(join(env.cleoDir, 'project-info.json'), 'utf8'),
    ) as { projectId: string };
    writeFileSync(
      join(env.cleoDir, 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Checkpoint fixture' }),
    );
    writeProjectResumeAnchors(env.tempDir, projectId, {
      schemaVersion: 1,
      projectId,
      rootTaskIds: ['T2'],
      source: { kind: 'task', id: 'T2' },
      continuation: { kind: 'task', id: 'T1' },
    });
    await seedTasks(env.accessor, [
      { id: 'T1', title: 'Continuation', status: 'pending' },
      { id: 'T2', title: 'PR root', status: 'pending' },
      { id: 'T3', title: 'Claimed worker task', status: 'pending', notes: ['worker progress'] },
    ]);
    const link = await linkTaskPr(
      env.tempDir,
      { taskId: 'T2', prNumber: 430 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    await updateTask(
      {
        taskId: 'T2',
        notes: JSON.stringify({
          openPRs: [{ number: 430, head: HEAD, receiptId: link.id }],
        }),
      },
      env.tempDir,
      env.accessor,
    );
    await env.accessor.updateTaskFields('T3', {
      claimedBySession: 'ses_worker',
      claimedByAgent: 'agent-worker',
      claimedAt: '2026-12-24T00:00:00.000Z',
      leaseExpiresAt: '2026-12-24T01:00:00.000Z',
    });
    await recordWorker(
      {
        taskId: 'T3',
        instanceId: 'worker-instance',
        agentId: 'agent-worker',
        provider: 'test-provider',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: 'fixture-lead',
        sessionId: 'ses_worker',
      },
      env.tempDir,
    );
    await registerBackgroundJob(env.tempDir, {
      command: 'run watcher --token secret',
      purpose: 'watch merges',
      restartHint: 'restart watcher --token secret',
      sessionId: LEAD,
    });
  });

  afterEach(async () => {
    setClaimClock(null);
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('commits intent atomically and a fresh reader recovers every seeded item with its age', async () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('fixture store is not open');
    db.exec(`CREATE TEMP TRIGGER reject_lead_checkpoint
      BEFORE INSERT ON tasks_schema_meta WHEN NEW.key = 'lead_checkpoint'
      BEGIN SELECT RAISE(ABORT, 'injected checkpoint failure'); END`);
    const before = await env.accessor.loadSingleTask('T1');
    await expect(
      updateTask(
        {
          taskId: 'T1',
          notes: 'Merge PR #430',
          checkpointPr: 430,
          checkpointBlockers: ['review pending'],
        },
        env.tempDir,
        env.accessor,
      ),
    ).rejects.toThrow('Failed query');
    expect((await env.accessor.loadSingleTask('T1'))?.notes).toEqual(before?.notes);
    expect(await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY)).toBeNull();
    db.exec('DROP TRIGGER reject_lead_checkpoint');

    await updateTask(
      {
        taskId: 'T1',
        notes: 'Merge PR #430',
        checkpointPr: 430,
        checkpointBlockers: ['review pending'],
      },
      env.tempDir,
      env.accessor,
    );
    const initial = await readLeadCrashCheckpoint(env.tempDir);
    if (!initial) throw new Error('initial checkpoint was not saved');
    const started = Date.parse(initial.at);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { nowMs: started + 1000 })).toBe(
      'throttled',
    );
    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        nowMs: started + LEAD_CHECKPOINT_THROTTLE_MS,
      }),
    ).toBe('refreshed');

    const externalAt = started + LEAD_CHECKPOINT_THROTTLE_MS + 1000;
    const mail = [{ id: '01MAIL', from: 'reviewer', subject: 'Review requested' }];
    const openPrHeads = [{ number: 430, headRefOid: HEAD }];
    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        external: true,
        force: true,
        nowMs: externalAt,
        reader: { readPrHeads: async () => openPrHeads, readMail: async () => mail },
      }),
    ).toBe('refreshed');

    await closeAllDatabases();
    vi.stubEnv('CLEO_SESSION_ID', 'ses_successor');
    const recoveredAt = externalAt + 7 * 60_000;
    setClaimClock(() => recoveredAt);
    const recovered = await readLeadCrashCheckpoint(env.tempDir, recoveredAt);
    expect(recovered).toMatchObject({
      sessionId: LEAD,
      taskId: 'T1',
      intent: { savedNextAction: 'Merge PR #430', blockers: ['review pending'] },
      tasks: [
        {
          id: 'T3',
          sessionId: 'ses_worker',
          agentId: 'agent-worker',
          latestNote: 'worker progress',
        },
      ],
      prs: [{ taskId: 'T2', number: 430, headSha: HEAD }],
      workers: [{ taskId: 'T3', agentId: 'agent-worker' }],
      jobs: [{ purpose: 'watch merges', state: 'unknown' }],
      mail,
      openPrHeads,
      ageMinutes: 7,
      ageText: 'the last checkpoint was 7 minutes old',
      externalAgeMinutes: 7,
    });
    expect(recovered?.jobs[0]?.command).not.toContain('secret');
    expect(recovered?.jobs[0]?.restartHint).not.toContain('secret');
    expect(Buffer.byteLength(JSON.stringify(recovered))).toBeLessThanOrEqual(8192);
    expect((await readResumeLead(env.tempDir, false)).checkpointAge).toMatchObject({
      minutes: 7,
      text: 'the last checkpoint was 7 minutes old',
      externalMinutes: 7,
    });
    expect((await computeResumeSummary(env.tempDir)).leadCheckpoint).toMatchObject({
      minutes: 7,
      text: 'the last checkpoint was 7 minutes old',
    });

    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        external: true,
        force: true,
        nowMs: started + 8 * 60_000,
        reader: { readPrHeads: async () => null, readMail: async () => null },
      }),
    ).toBe('refreshed');
    const fallback = await readLeadCrashCheckpoint(env.tempDir);
    expect(fallback).toMatchObject({
      mail,
      openPrHeads,
      externalAt: new Date(externalAt).toISOString(),
      warnings: expect.arrayContaining([
        expect.stringContaining('external PRs: probe failed'),
        expect.stringContaining('mail: probe failed'),
      ]),
    });
  });

  it('a delayed refresh cannot overwrite newer transactional intent', async () => {
    const save = (notes: string) =>
      updateTask(
        { taskId: 'T1', notes, checkpointPr: 430, checkpointBlockers: ['review pending'] },
        env.tempDir,
        env.accessor,
      );
    await save('Merge PR #430');
    let notifyStarted: () => void = () => undefined;
    const mailStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let finishMail: (mail: LeadCrashCheckpoint['mail']) => void = () => undefined;
    const pendingMail = new Promise<LeadCrashCheckpoint['mail']>((resolve) => {
      finishMail = resolve;
    });
    const refreshing = refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
      external: true,
      force: true,
      reader: {
        readPrHeads: async () => null,
        readMail: async () => {
          notifyStarted();
          return pendingMail;
        },
      },
    });
    await mailStarted;
    await save('Recheck PR #430');
    finishMail([]);
    expect(await refreshing).toBe('superseded');
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent.savedNextAction).toBe(
      'Recheck PR #430',
    );
  });
});
