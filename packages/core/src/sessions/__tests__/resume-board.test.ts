/**
 * `cleo resume` cold start (T14919): a fresh session that knows only the
 * project path, on a store holding more open tasks than the briefing cap,
 * after unrelated sessions ended, finds every workstream.
 *
 * @task T14919
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResumeMergeQueue } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordRelease } from '../../release/release-record.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import {
  computeFittedResumeBoard,
  computeResumeBoard,
  computeResumeSummary,
  fitResumeBoard,
  RESUME_SECTION_LIMIT,
  readResumeJobs,
  readResumeLead,
} from '../resume-board.js';
import { resolveTerminalKeys } from '../terminal-identity.js';
import {
  ANCHOR_PROJECT,
  AT,
  FILLER,
  FUTURE,
  PAST,
  root,
  session,
  task,
  useResumeProject,
} from './helpers/resume-board.js';
import { reads } from './helpers/resume-reads.js';

vi.mock('../../store/data-accessor.js', async (importOriginal) => {
  const { watchReads } = await import('./helpers/resume-reads.js');
  return watchReads(await importOriginal<typeof import('../../store/data-accessor.js')>());
});

useResumeProject();

describe('T15342: verify ownership before offering a restart', () => {
  const options = { prs: false, mbx: false, gitPage: false };
  it('T15419 reads live and expired claims without writing to an initialized store', async () => {
    // A new fixture lazily installs BRAIN schema metadata on first access.
    await getBrainAccessor(root);
    const db = getNativeTasksDb(root)!;
    const writes = () => db.prepare('SELECT total_changes() AS count').get();
    const version = () => db.prepare('PRAGMA data_version').get();
    const before = [writes(), version()];
    const { board } = await computeFittedResumeBoard(root, {
      ...options,
      limit: 10,
      reconcile: false,
    });
    expect(board.tasks?.items.map((item) => item.id)).toEqual(
      expect.arrayContaining(['T9001', 'T9002']),
    );
    const active = board.tasks?.items.find((item) => item.id === 'T9001');
    expect(active).toMatchObject({ stateClass: 'active', status: 'active', spawn: null });
    expect(active).not.toHaveProperty('pauseReason');
    expect(board.tasks?.items.find((item) => item.id === 'T9002')).toMatchObject({
      stateClass: 'paused',
      status: 'pending',
      pauseReason: 'lease-expired',
      spawn: 'cleo orchestrate spawn T9002',
    });
    expect(board.recovery).toBeUndefined();
    expect([writes(), version()]).toEqual(before);
  });
  it('keeps paused work visible and returns read-only checks across all projections on a deadline', async () => {
    const board = await computeResumeBoard(root, {
      ...options,
      reconcile: true,
      reconcileOptions: { deadline: Date.now() - 1 },
    });
    expect(board.warnings).toContain('session recovery: deadline exceeded');
    expect((await fitResumeBoard(board)).board.summary?.claimChecks).toEqual(
      board.summary.claimChecks,
    );
    expect(board.summary.open.paused).toBe(1);
    expect(board.summary.claimChecks).toEqual({
      reason: 'deadline',
      commands: ['cleo claim show T9002'],
    });
    expect(board.summary.respawn).toEqual([]);
    expect(board.respawn[0]).toMatchObject({
      taskId: 'T9002',
      reason: 'holder-unverified',
      spawn: null,
      checkClaim: 'cleo claim show T9002',
    });
    expect(board.tasks?.items.find((t) => t.id === 'T9002')).toMatchObject({
      stateClass: 'paused',
      pauseReason: 'holder-unverified',
      spawn: null,
      checkClaim: 'cleo claim show T9002',
    });
    expect(board.spawnCommands).toContain('cleo orchestrate spawn T9005');
    expect(board.spawnCommands).not.toContain('cleo orchestrate spawn T9002');
    expect(board.unowned?.reassign).toContain('--dry-run');
    expect(board.unowned?.items.find((t) => t.taskId === 'T9002')?.spawn).toBeNull();
    expect((await (await getTaskAccessor(root)).loadSingleTask('T9002'))?.claim?.sessionId).toBe(
      'ses_gone',
    );
  });
  it('reports a lapsed lease and exact renewal on read-only and reconciling reads while the session is active', async () => {
    const db = getNativeTasksDb(root)!;
    db.prepare("UPDATE tasks_tasks SET claimed_by_session='ses_live' WHERE id='T9002'").run();
    const headSha = 'c'.repeat(40);
    await linkTaskPr(
      root,
      { taskId: 'T9002', prNumber: 902 },
      { readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }) },
      { CLEO_AGENT_ID: 'fixture' },
    );
    const accessor = await getTaskAccessor(root);
    await accessor.appendLog({
      action: 'review.verdict',
      taskId: 'T9002',
      actor: 'fixture-reviewer',
      timestamp: AT,
      details: {
        id: 'fixture-lapsed-claim-verdict',
        taskId: 'T9002',
        ac: 'AC1',
        prNumber: 902,
        headSha,
        verdict: 'met',
        reason: 'Fixture approval',
        reviewer: { sessionId: 'ses_fixture_review', agentId: 'fixture-reviewer' },
        createdAt: AT,
      },
    });
    for (const reconcile of [false, true]) {
      const board = await computeResumeBoard(root, {
        ...options,
        reconcile,
        reconcileOptions: { callerSessionId: 'ses_live', keys: [] },
      });
      expect(board.summary.claimChecks?.commands).toContain('cleo claim show T9002');
      expect(board.tasks.items.find((t) => t.id === 'T9002')).toMatchObject({
        stateClass: 'paused',
        pauseReason: 'lease-expired',
        spawn: null,
        checkClaim: 'cleo claim show T9002',
        renewClaim: 'cleo claim T9002 --renew',
        linkedPrs: [{ prNumber: 902, state: 'OPEN', verdicts: [{ verdict: 'met', stale: false }] }],
      });
      expect(board.spawnCommands).not.toContain('cleo orchestrate spawn T9002');
      expect(board.respawn[0]).toMatchObject({
        reason: 'lease-expired',
        checkClaim: 'cleo claim show T9002',
        renewClaim: 'cleo claim T9002 --renew',
        spawn: null,
      });
    }
    expect((await computeResumeSummary(root)).respawn).toEqual([]);
    const { computeBriefing } = await import('../briefing.js');
    const briefing = await computeBriefing(root, {});
    expect(briefing.unownedClaims?.reassign).toContain('--dry-run');
    expect(briefing.unownedClaims?.items.find((item) => item.taskId === 'T9002')?.spawn).toBeNull();

    const before = await accessor.loadSingleTask('T9002');
    const renewed = await accessor.claimTask('T9002', {
      sessionId: 'ses_live',
      agentId: 'agent-gone',
      mode: 'renew',
    });
    expect(renewed).toMatchObject({
      sessionId: 'ses_live',
      agentId: 'agent-gone',
      claimedAt: before?.claim?.claimedAt,
    });
    expect(Date.parse(renewed?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
    const resumed = await computeResumeBoard(root, options);
    expect(resumed.tasks.items.find((t) => t.id === 'T9002')).toMatchObject({
      stateClass: 'active',
      claim: { sessionId: 'ses_live', agentId: 'agent-gone', live: true },
      spawn: null,
    });
    expect(resumed.tasks.items.find((t) => t.id === 'T9002')).not.toHaveProperty('renewClaim');
  });
  it.each([
    PAST,
    FUTURE,
  ])('pauses a missing holder regardless of lease expiry %s', async (lease) => {
    const db = getNativeTasksDb(root)!;
    db.prepare(
      "UPDATE tasks_tasks SET claimed_by_session='ses_missing', lease_expires_at=? WHERE id='T9002'",
    ).run(lease);
    const board = await computeResumeBoard(root, options);
    expect(board.summary.open).toMatchObject({ active: 1, paused: 1 });
    expect(board.summary.totals).toMatchObject(
      lease === FUTURE ? { active: 2, pending: FILLER + 2 } : { active: 1, pending: FILLER + 3 },
    );
    expect(board.tasks.items.find((t) => t.id === 'T9002')).toMatchObject({
      stateClass: 'paused',
      pauseReason: 'holder-unverified',
      spawn: null,
    });
    expect(board.respawn[0]).toMatchObject({
      taskId: 'T9002',
      reason: 'holder-unverified',
      checkClaim: 'cleo claim show T9002',
      spawn: null,
    });
    expect(board.summary.respawn).toEqual([]);
  });
  it('refuses ambiguous expiry and a still-live lease even when the holder row says ended', async () => {
    const db = getNativeTasksDb(root)!;
    // The store accepts a date without a time, which cannot prove the expiry instant.
    for (const lease of [null, '2026-01-02', FUTURE]) {
      db.prepare("UPDATE tasks_tasks SET lease_expires_at=? WHERE id='T9002'").run(lease);
      const board = await computeResumeBoard(root, { ...options, state: 'paused', limit: 1 });
      expect(board.summary.open).toMatchObject({ active: 1, paused: 1 });
      expect(board.tasks.items[0]).toMatchObject({
        id: 'T9002',
        stateClass: 'paused',
        pauseReason: 'session-ended',
        ...(lease === FUTURE && { status: 'active', claim: { live: false } }),
        spawn: null,
        checkClaim: 'cleo claim show T9002',
      });
      expect(board.summary.respawn).toEqual([]);
    }
  });
  it('refreshes the snapshot when a holder renews 24 claims during an incomplete pass', async () => {
    const db = getNativeTasksDb(root)!;
    const ids = Array.from({ length: 24 }, (_, i) => 'T' + (20000 + i));
    const update = db.prepare(
      "UPDATE tasks_tasks SET claimed_by_session='ses_live', claimed_at=?,lease_expires_at=? WHERE id=?",
    );
    for (const id of ids) update.run(AT, PAST, id);
    const recovery = await import('../orphan-recovery.js');
    vi.spyOn(recovery, 'reconcileOnResume').mockImplementationOnce(async (_root, opts) => {
      for (const id of ids) update.run(AT, FUTURE, id);
      opts?.onDeadlineExceeded?.();
      return { closed: [], kept: [], failed: [], continued: null, released: [] };
    });
    const board = await computeResumeBoard(root, { ...options, reconcile: true });
    expect(board.summary.open).toMatchObject({ active: 25, paused: 1 });
    expect(board.tasks.items.filter((t) => ids.includes(t.id) && t.claim?.live)).toHaveLength(24);
    expect(board.summary.claimChecks?.commands).toEqual(['cleo claim show T9002']);
  });
});

describe('T15395 historical PR revisions', () => {
  const offline = {
    mbx: false,
    readMergeQueue: async (): Promise<ResumeMergeQueue> => {
      throw new Error('offline');
    },
  };
  const first = {
    number: 41,
    headSha: 'a'.repeat(40),
    tasks: ['T9005'],
    review: 'ready',
    action: 'merge',
    reason: 'private review details',
  };
  const second = {
    number: 42,
    headSha: 'b'.repeat(40),
    tasks: ['T9004'],
    review: null,
    action: 'skip',
    reason: 'Merge-After: #41 has not merged',
  };
  const live: ResumeMergeQueue = { listing: 'live', available: true, prs: [first, second] };
  const observe = (queue: ResumeMergeQueue, reconcile = true) =>
    computeResumeBoard(root, { mbx: false, reconcile, readMergeQueue: async () => queue });
  beforeEach(() => {
    vi.stubEnv('GH_REPO', undefined);
  });

  it('recovers full heads and waits after a project-only restore without live decisions', async () => {
    const { exportPortableBundle } = await import('../../store/portable-bundle.js');
    const { importPortableBundle } = await import('../../store/portable-bundle-import.js');
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    const original = await observe(live);
    const source = {
      ...session('ses_restore_hold', 'ended'),
      handoffJson: JSON.stringify({ note: 'STOP: before restore' }),
    };
    await (await getTaskAccessor(root)).upsertSingleSession(source);
    expect(original.mergeQueue.order?.others).toEqual([
      { pr: 41, after: [] },
      { pr: 42, after: [41] },
    ]);
    expect(original.mergeQueue.lastSeen).toBeUndefined();
    await closeAllDatabases();
    const temp = await mkdtemp(join(tmpdir(), 'cleo-pr-history-'));
    try {
      const bundlePath = join(temp, 'project.cleobundle.tar.gz');
      const target = join(temp, 'restored');
      await exportPortableBundle({
        scope: 'project',
        projectRoot: root,
        outputPath: bundlePath,
        label: 'history',
        cleoHome: join(temp, 'home'),
        configHome: join(temp, 'config'),
      });
      const imported = await importPortableBundle({
        bundlePath,
        target,
        cwd: temp,
        cleoHome: join(temp, 'clean'),
        configHome: join(temp, 'clean-config'),
      });
      expect(imported.lossless).toBe(true);
      await closeAllDatabases();
      const restored = await readResumeLead(target, false);
      expect(restored).toMatchObject({
        recentSessionHolds: [{ sessionId: source.id, endedAt: PAST, note: 'STOP: before restore' }],
        leadTransfer: { authorized: false },
      });
      expect(restored).not.toHaveProperty('sessionHoldsIncomplete');
      const fit = await computeFittedResumeBoard(target, offline);
      expect(fit.withinBudget).toBe(true);
      expect(fit.board.mergeQueue).toMatchObject({
        available: false,
        listing: 'unavailable',
        prs: [],
      });
      expect(fit.board.mergeQueue?.lastSeen).toEqual({
        historical: true,
        source: 'github',
        observedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        prs: [
          { number: 41, headSha: first.headSha, waitsOn: [] },
          { number: 42, headSha: second.headSha, waitsOn: [41], held: true },
        ],
        order: { migrations: [], others: [41, 42] },
      });
      expect(fit.board.mergeQueue?.order).toBeUndefined();
      expect(fit.board.warnings?.join(' ')).toContain('Verify live heads');
      expect(fit.board.spawnCommands).toEqual(
        (await computeResumeBoard(target, { mbx: false, prs: false })).spawnCommands,
      );
    } finally {
      await closeAllDatabases();
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('never refreshes history from disabled, failed, read-only, cached, malformed or incomplete reads', async () => {
    await observe(live, false);
    const previous = async () => (await computeResumeBoard(root, offline)).mergeQueue.lastSeen;
    expect(await previous()).toBeUndefined();
    await observe({ ...live, available: false, prs: [first] });
    const snapshot = await previous();
    expect(snapshot).toMatchObject({
      order: null,
      prs: [{ headSha: first.headSha, waitsOn: null }],
    });
    expect(
      (await computeResumeBoard(root, { prs: false, mbx: false })).mergeQueue.lastSeen,
    ).toBeUndefined();
    await observe({ ...live, prs: [] }, false);
    await observe({ ...live, listing: 'cached', prs: [] });
    await observe({ ...live, possiblyTruncated: true, prs: [second] });
    await observe({ ...live, prs: [{ ...second, headSha: 'short' }] });
    vi.stubEnv('GH_REPO', 'other/repository');
    await observe({ ...live, prs: [] });
    expect(await previous()).toBeUndefined();
    vi.stubEnv('GH_REPO', undefined);
    await computeResumeBoard(root, { ...offline, reconcile: true });
    expect(await previous()).toEqual(snapshot);
    await observe({ ...live, prs: [] });
    expect(await previous()).toMatchObject({
      historical: true,
      prs: [],
      order: { migrations: [], others: [] },
    });
  });

  it('withholds expired and future heads and lets a fresh empty listing clear both', async () => {
    const accessor = await getTaskAccessor(root);
    await observe(live);
    const saved = (await computeResumeBoard(root, offline)).mergeQueue.lastSeen;
    expect(saved?.prs).toHaveLength(2);
    for (const days of [-8, 1]) {
      const observedAt = new Date(Date.now() + days * 86400000).toISOString();
      await accessor.setMetaValue('resume.github.last-listing.v1', { ...saved, observedAt });
      const unavailable = await computeResumeBoard(root, offline);
      expect(unavailable.mergeQueue.lastSeen).toBeUndefined();
      expect(unavailable.warnings.join(' ')).toContain('too old or dated in the future');
      await observe({ ...live, prs: [] });
      expect((await computeResumeBoard(root, offline)).mergeQueue.lastSeen?.prs).toEqual([]);
    }
  });

  it('keeps heads across many migration folders and never infers complete waits from one directive', async () => {
    const { resumeQueueHistory } = await import('../resume-merge-order.js');
    const accessor = await getTaskAccessor(root);
    const order = {
      migrations: Array.from({ length: 105 }, (_, i) => ({
        pr: first.number,
        directory: 'folder' + i,
        tags: [],
        when: new Date().toISOString(),
        prevId: null,
        waitsOn: null,
        rechain: false,
        reason: 'first',
      })),
      others: [{ pr: second.number, after: [first.number] }],
      missing: [],
      cycle: [],
    };
    const store = async (queue: ResumeMergeQueue) => {
      await resumeQueueHistory(accessor, queue, new Date().toISOString());
      return resumeQueueHistory(accessor, { listing: 'unavailable', available: false, prs: [] });
    };
    expect((await store({ ...live, order }))?.order).toEqual({ migrations: [41], others: [42] });
    const gap = { pr: second.number, taskId: null, dependsOn: null, reason: 'unknown' };
    for (const queue of [
      { ...live, order, migrationsUnread: 'offline' },
      { ...live, order: { ...order, cycle: [42] } },
      { ...live, order: { ...order, missing: [gap] } },
    ]) {
      const saved = await store(queue);
      expect(saved?.prs[1]).toMatchObject({ number: 42, waitsOn: null, held: true });
      expect(saved?.order).toBeNull();
    }
  });

  it('bounds a dense board and rejects corrupt or out-of-order updates', async () => {
    const { resumeQueueHistory } = await import('../resume-merge-order.js');
    const accessor = await getTaskAccessor(root);
    const prs = Array.from({ length: 99 }, (_, i) => ({
      ...first,
      number: i + 1,
      headSha: (i + 1).toString(16).padStart(40, '0'),
    }));
    const others = prs.map((p) => ({
      pr: p.number,
      after: prs.filter((q) => q.number < p.number).map((q) => q.number),
    }));
    const observedAt = new Date(Date.now() - 1000).toISOString();
    await resumeQueueHistory(
      accessor,
      { ...live, prs, order: { migrations: [], others, missing: [], cycle: [] } },
      observedAt,
    );
    await resumeQueueHistory(
      accessor,
      { ...live, prs: [] },
      new Date(Date.now() - 2000).toISOString(),
    );
    const fit = await computeFittedResumeBoard(root, offline);
    const snapshot = fit.board.mergeQueue?.lastSeen;
    expect(fit.withinBudget).toBe(true);
    expect(snapshot?.observedAt).toBe(observedAt);
    expect(snapshot?.prs.map((p) => p.headSha)).toEqual(prs.map((p) => p.headSha));
    expect(snapshot?.prs.at(-1)?.waitsOn).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(16000);
    await accessor.setMetaValue('resume.github.last-listing.v1', { ...snapshot, action: 'merge' });
    const invalid = await computeResumeBoard(root, offline);
    expect(invalid.mergeQueue.lastSeen).toBeUndefined();
    expect(invalid.warnings.join(' ')).toContain('Invalid historical PR listing');
  });
});

it('T15643: resume reports each tracked job and never executes a re-arm command', async () => {
  const { registerBackgroundJob, holdBackgroundJob } = await import('../background-jobs.js');
  const marker = join(root, 'unexpected-restart');
  const job = {
    owner: 'lead',
    sessionId: 'previous',
    target: 'T42',
    purpose: 'watch CI',
    command: 'private-argv',
    restartHint: `touch "${marker}"`,
  };
  const watch = await registerBackgroundJob(root, {
    ...job,
    kind: 'watcher',
    target: '#42',
    pid: process.pid,
  });
  await registerBackgroundJob(root, { ...job, kind: 'worker', remoteId: 'orca-12' });
  await registerBackgroundJob(root, { ...job, kind: 'remote', host: 'lab', remoteId: 'run-7' });
  const stopped = await registerBackgroundJob(root, job, {
    bootAtMs: () => 0,
    isAlive: () => false,
  });
  const options = { prs: false, mbx: false };
  const fit = await computeFittedResumeBoard(root, options);
  expect(fit.withinBudget).toBe(true);
  expect(fit.board.harnessJobs).toMatchObject({
    available: true,
    omitted: 0,
    items: [
      { id: stopped.id, kind: 'background', status: 'gone', needsRearm: true },
      { kind: 'remote', status: 'unknown', needsRearm: false, remoteId: 'run-7', host: 'lab' },
      { kind: 'worker', status: 'unknown', needsRearm: false, remoteId: 'orca-12' },
      { id: watch.id, kind: 'watcher', status: 'live', needsRearm: false, target: '#42' },
    ],
  });
  for (const item of fit.board.harnessJobs?.items ?? [])
    expect(item).toMatchObject({ owner: 'lead', rearmCommand: job.restartHint });
  expect(JSON.stringify(fit.board.summary?.registeredJobs)).not.toMatch(
    /private-argv|unexpected-restart/,
  );
  await holdBackgroundJob(root, stopped.id, 'wait for release');
  const lead = await readResumeLead(root, false);
  expect(lead.harnessJobs?.items[0]).toMatchObject({
    id: stopped.id,
    needsRearm: false,
    holdReason: 'wait for release',
  });
  expect(lead.harnessJobs?.items[0]).not.toHaveProperty('rearmCommand');
  expect(Buffer.byteLength(JSON.stringify(lead.harnessJobs))).toBeLessThanOrEqual(900);
  expect((lead.harnessJobs?.items.length ?? 0) + (lead.harnessJobs?.omitted ?? 0)).toBe(4);
  expect(existsSync(marker)).toBe(false);
});

it('T15643: oversized commands are omitted whole with a lookup for every hidden job', async () => {
  const { registerBackgroundJob } = await import('../background-jobs.js');
  await registerBackgroundJob(root, {
    sessionId: 's',
    target: 'T123',
    command: 'watch',
    purpose: 'merge',
    restartHint: '🧪'.repeat(250),
  });
  expect((await readResumeLead(root, false)).harnessJobs).toMatchObject({
    items: [],
    omitted: 1,
    cli: 'cleo session job list',
  });
});

it('T15643: an oversized job and six live jobs cannot hide an older gone job', async () => {
  const { registerBackgroundJob } = await import('../background-jobs.js');
  const job = {
    sessionId: 'lead',
    target: 'T123',
    command: 'watch',
    purpose: 'CI',
    restartHint: 'watch',
  };
  const gone = await registerBackgroundJob(root, job, { bootAtMs: () => 0, isAlive: () => false });
  for (let i = 0; i < 6; i++) await registerBackgroundJob(root, { ...job, pid: process.pid });
  const large = await registerBackgroundJob(root, { ...job, restartHint: 'x'.repeat(700) });
  const { harnessJobs } = await readResumeLead(root, false);
  expect(harnessJobs?.items[0]).toMatchObject({ id: gone.id, status: 'gone', needsRearm: true });
  expect(harnessJobs?.items[1]?.status).toBe('live');
  expect(harnessJobs?.items.map((job) => job.id)).not.toContain(large.id);
  expect(harnessJobs?.cli).toBe('cleo session job list');
  expect((harnessJobs?.items.length ?? 0) + (harnessJobs?.omitted ?? 0)).toBe(8);
  expect(Buffer.byteLength(JSON.stringify(harnessJobs))).toBeLessThanOrEqual(900);
});

it('T15362: shows the held watcher first, even with a live deploy loop and older jobs', async () => {
  const { registerBackgroundJob, holdBackgroundJob } = await import('../background-jobs.js');
  const options = { prs: false, mbx: false, limit: 1 };
  const job = {
    sessionId: 'previous',
    command: 'private-command',
    purpose: 'x'.repeat(1024),
    restartHint: 'private-hint',
  };
  for (let i = 0; i < 6; i++) await registerBackgroundJob(root, job);
  await registerBackgroundJob(root, { ...job, purpose: 'deploy', pid: process.pid });
  const beforeBoot = { isAlive: () => false, bootAtMs: () => 1 };
  const watch = await registerBackgroundJob(root, { ...job, purpose: 'merge' }, beforeBoot);
  await holdBackgroundJob(root, watch.id, 'Wait for release');
  const summary = await computeResumeSummary(root);
  const board = await computeResumeBoard(root, options);
  expect(board.summary.registeredJobs).toEqual(summary.registeredJobs);
  expect(summary.registeredJobs).toMatchObject({
    available: true,
    truncated: true,
    counts: { held: 1, running: 1, unknown: 6, gone: 0 },
    cli: 'cleo session job list',
    mcp: 'cleo_session_job_list {}',
  });
  expect(summary.registeredJobs?.preview).toHaveLength(4);
  expect(summary.registeredJobs?.preview.slice(0, 2)).toMatchObject([
    { id: watch.id, state: 'gone', holdReason: 'Wait for release' },
    { purpose: 'deploy', state: 'running' },
  ]);
  expect(board.stoppedJobs).toEqual([]);
  expect(JSON.stringify(summary.registeredJobs)).not.toMatch(/private-|x{100}/);
  const stopped = await registerBackgroundJob(root, { ...job, purpose: 'restartable' }, beforeBoot);
  expect((await computeResumeBoard(root, options)).stoppedJobs.map((j) => j.id)).toEqual([
    stopped.id,
  ]);
});

it('T15362: an unreadable registry does not imply that the project has no holds', async () => {
  const { BACKGROUND_JOBS_FILE } = await import('../background-jobs.js');
  await writeFile(join(root, BACKGROUND_JOBS_FILE), '{');
  expect((await computeResumeSummary(root)).registeredJobs?.available).toBe(false);
  const board = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(board.summary.registeredJobs?.available).toBe(false);
  expect(board.warnings.some((w) => w.startsWith('registered jobs:'))).toBe(true);
  expect(board.stoppedJobs).toEqual([]);
});

it('counts stale jobs separately and pages every problem without taking ownership (T15279)', async () => {
  const db = getNativeTasksDb(root);
  if (!db) throw new Error('no store');
  const insert = db.prepare(`INSERT INTO background_jobs
    (id, operation, status, started_at, heartbeat_at, owner_id, lease_expires_at, claimed_by,
      project_id, proposal_json, proposal_hash, idempotency_key)
    VALUES (?, 'docs.projection', ?, 1000, 1000, ?, ?, 'writer', ?, ?, ?, ?)`);
  const proposal = JSON.stringify({ taskId: 'T9001', secret: 'not for resume' });
  const hash = createHash('sha256').update(proposal).digest('hex');
  function add(id: string, status: string, owner: string | null, lease: number | null) {
    insert.run(id, status, owner, lease, ANCHOR_PROJECT, proposal, hash, id);
  }
  for (let i = 0; i < 58; i++) add('expired-' + i, 'running', 'gone', 2000);
  add('live', 'running', 'live', Date.now() + 600000);
  add('pending', 'pending', null, null);
  add('legacy', 'running', null, 2000);
  add('incomplete', 'running', 'gone', null);
  add('orphaned', 'orphaned', 'gone', 2000);
  for (const status of ['complete', 'failed', 'cancelled']) add(status, status, 'gone', 2000);
  const rows = () => db.prepare('SELECT * FROM background_jobs ORDER BY id').all();
  const before = rows();
  const board = await computeResumeBoard(root, { prs: false, mbx: false, limit: 1 });
  expect(board.sections.backgroundJobs).toMatchObject({
    total: 62,
    stale: 58,
    staleOperation: 'docs.projection',
    returned: 4,
    truncated: true,
    full: 'cleo resume --jobs',
    mcp: 'cleo_session_board {"jobs":true}',
  });
  expect(board.backgroundJobs.map((j) => j.id)).toEqual([
    'incomplete',
    'legacy',
    'orphaned',
    'pending',
  ]);
  expect(board.backgroundJobs.map((j) => j.ownership)).toEqual([
    'legacy-unknown',
    'legacy-unknown',
    'terminal',
    'unclaimed',
  ]);
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await readResumeJobs(root, { limit: 11, cursor });
    if ('error' in result) throw new Error(result.error);
    const { backgroundJobs, coverage, stale } = result;
    expect(stale).toBe(58);
    expect(coverage).toMatchObject({
      total: 62,
      limit: 11,
      returned: backgroundJobs.length,
      truncated: !!coverage.nextCursor,
    });
    expect(backgroundJobs.length).toBeLessThanOrEqual(11);
    expect(JSON.stringify(result)).not.toContain('not for resume');
    for (const job of backgroundJobs) {
      found.push(job.id);
      expect(job).toMatchObject({
        taskId: 'T9001',
        operation: 'docs.projection',
        claimedBy: 'writer',
        startedAt: new Date(1000).toISOString(),
      });
      if (job.id.startsWith('expired-'))
        expect(job).toMatchObject({
          status: 'stale',
          storedStatus: 'running',
          ownership: 'expired',
        });
    }
    cursor = coverage.nextCursor ?? undefined;
    expect(found.length).toBeLessThanOrEqual(62);
  } while (cursor);
  expect(found).toEqual(
    [
      ...Array.from({ length: 58 }, (_, i) => 'expired-' + i),
      'legacy',
      'pending',
      'incomplete',
      'orphaned',
    ].sort(),
  );
  expect(rows()).toEqual(before);
  for (let i = 0; i < 12; i++) add('queued-' + i, 'pending', null, null);
  const capped = await computeResumeBoard(root, { prs: false, mbx: false, limit: 1 });
  expect(capped.backgroundJobs).toHaveLength(RESUME_SECTION_LIMIT);
  expect(capped.sections.backgroundJobs).toMatchObject({
    returned: RESUME_SECTION_LIMIT,
    total: 74,
    stale: 58,
  });
});

it('recovers useful continuity beyond blank sessions from the same bounded handoff page (T15302)', async () => {
  const accessor = await getTaskAccessor(root);
  const endedAt = '2026-02-01T00:00:00.000Z';
  for (let i = 0; i < 52; i++) {
    const id = `ses_window_${String(i).padStart(2, '0')}`;
    await accessor.upsertSingleSession({
      ...session(id, 'ended'),
      endedAt,
      handoffJson:
        i === 44
          ? '{'
          : JSON.stringify(
              i === 43
                ? { continuation: { prHeads: ['#29@abc1234'] } }
                : i < 43
                  ? { note: `work ${i}` }
                  : { note: '  ', continuation: { refs: [' '] } },
            ),
      ...(i === 44 || i === 45
        ? {
            debriefJson: JSON.stringify({
              handoff: { note: `fallback ${i}`, continuation: { nextActions: [`resume ${i}`] } },
            }),
          }
        : {}),
    });
  }
  reads.length = 0;
  const board = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(board.continuity.map((c) => [c.id, c.note])).toEqual([
    ['ses_window_45', 'fallback 45'],
    ['ses_window_44', 'fallback 44'],
    ['ses_window_43', null],
    ['ses_window_42', 'work 42'],
    ['ses_window_41', 'work 41'],
  ]);
  expect(board.continuity[0]?.continuation?.nextActions).toEqual(['resume 45']);
  expect(board.continuity[2]?.continuation?.prHeads).toEqual(['#29@abc1234']);
  expect(board.projectHandoff).toMatchObject({ sessionsRead: 50, truncated: true });
  expect(board.projectHandoff.workstreams.some((w) => w.note === 'work 42')).toBe(true);
  expect(
    reads
      .filter(
        (r) =>
          r.method === 'loadSessions' &&
          r.arg &&
          typeof r.arg === 'object' &&
          'newestEnded' in r.arg,
      )
      .map((r) => r.rows),
  ).toEqual([50, 1]);

  const { getProjectHandoff } = await import('../handoff.js');
  const briefing = await getProjectHandoff(root);
  const head = expect.objectContaining({
    sessionId: 'ses_window_43',
    continuation: expect.objectContaining({ prHeads: ['#29@abc1234'] }),
  });
  expect(briefing.workstreams).toHaveLength(20);
  expect(briefing.workstreams).toContainEqual(head);
  expect(board.projectHandoff.workstreams).toHaveLength(10);
  expect(board.projectHandoff.workstreams).toContainEqual(head);

  // The same reference on an automatic closure cannot displace written work.
  await accessor.upsertSingleSession({
    ...session('ses_window_43', 'ended'),
    endedAt,
    handoffJson: JSON.stringify({
      orphan: { reason: 'harness-gone', closedAt: endedAt, claims: [] },
      continuation: { prHeads: ['#29@abc1234'] },
    }),
  });
  const automatic = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(automatic.continuity.map((row) => row.id)).not.toContain('ses_window_43');
  expect(automatic.projectHandoff.workstreams).not.toContainEqual(head);
  expect((await getProjectHandoff(root)).workstreams).not.toContainEqual(head);
});

it('keeps just the most recent end marker if no session left a note or continuation (T15302)', async () => {
  const accessor = await getTaskAccessor(root);
  for (const id of ['ses_gone', 'ses_other']) {
    await accessor.upsertSingleSession({
      ...session(id, 'ended'),
      handoffJson: JSON.stringify({ note: '  ' }),
    });
  }
  const board = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(board.continuity).toMatchObject([{ id: 'ses_other', note: null, continuation: null }]);
});

it('T15304 shows an SDK end without a stored handoff and preserves real history', async () => {
  const { endSession } = await import('../index.js');
  const accessor = await getTaskAccessor(root);
  // This fixture has a live session and two ended sessions with handoffs.
  for (const id of ['ses_gone', 'ses_other']) {
    await accessor.upsertSingleSession({ ...session(id, 'ended'), handoffJson: undefined });
  }
  const ended = await endSession(root, { sessionId: 'ses_live' });
  expect(ended.status).toBe('ended');
  expect(ended.handoffJson ?? null).toBeNull();
  expect(ended.debriefJson ?? null).toBeNull();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases();
  const options = { prs: false, mbx: false };
  const recent = () =>
    reads.filter(
      (r) =>
        r.method === 'loadSessions' && r.arg && typeof r.arg === 'object' && 'newestEnded' in r.arg,
    );
  reads.length = 0;
  const board = await computeResumeBoard(root, options);
  expect(board.projectHandoff).toMatchObject({
    sessionsRead: 0,
    workstreams: [],
    truncated: false,
  });
  expect(board.continuity).toEqual([
    {
      id: ended.id,
      name: ended.name,
      agent: null,
      endedAt: ended.endedAt,
      note: null,
      continuation: null,
    },
  ]);
  expect(recent().map((r) => r.rows)).toEqual([0, 1]);
  expect(recent()[1]?.arg).toEqual({ status: 'ended', newestEnded: { limit: 1 } });

  const reopened = await getTaskAccessor(root);
  await reopened.upsertSingleSession({
    ...session('ses_other', 'ended'),
    handoffJson: '{"note":" "}',
  });
  const blank = await computeResumeBoard(root, options);
  expect(blank.continuity).toEqual(board.continuity);

  await reopened.upsertSingleSession(session('ses_other', 'ended'));
  reads.length = 0;
  const mixed = await computeResumeBoard(root, options);
  expect(mixed.projectHandoff.sessionsRead).toBe(1);
  expect(mixed.continuity).toMatchObject([{ id: 'ses_other', note: 'handoff of ses_other' }]);
  expect(recent().map((r) => r.rows)).toEqual([1]);
});

it('T16551: many long follow-ups of the live release push no task or owner question off the board', async () => {
  const options = { prs: false, mbx: false, gitPage: false, limit: 5 };
  const { board: before } = await computeFittedResumeBoard(root, options);
  expect(before.ownerInput?.length).toBeGreaterThan(0);
  expect(before).not.toHaveProperty('liveRelease');
  await recordRelease(
    root,
    '1.4.0',
    {
      rollback: { command: 'publish 1.3', target: '1.3.0' },
      followUps: Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(300)}`),
    },
    true,
  );
  const { board } = await computeFittedResumeBoard(root, options);
  expect(board.liveRelease).toMatchObject({
    version: 'v1.4.0',
    openFollowUps: { count: 40 },
    read: 'cleo release show v1.4.0',
  });
  expect(board.liveRelease?.openFollowUps.items).toHaveLength(3);
  expect(Buffer.byteLength(JSON.stringify(board.liveRelease))).toBeLessThan(1200);
  expect(board.tasks?.items.map(({ id }) => id)).toEqual(before.tasks?.items.map(({ id }) => id));
  expect(board.ownerInput).toEqual(before.ownerInput);
});

describe('T15551 project lesson on cold resume', () => {
  const options = { prs: false, mbx: false, gitPage: false, limit: 1 };
  async function add(id: string, title: string, type: 'lesson' | 'discovery' = 'lesson') {
    await (await getBrainAccessor(root)).addObservation({
      id,
      type,
      title,
      narrative: 'Incident details stay in BRAIN',
      sourceType: 'manual',
      createdAt: AT,
    });
  }

  it('offers one current project rule and an exact fetch only on the initial page', async () => {
    await add('O-1', 'Older lesson');
    await add('O-2', 'Check the hold before release');
    await add('O-3', 'Superseded rule');
    await add('O-4', 'Stray observation', 'discovery');
    getNativeTasksDb(root)!
      .prepare("UPDATE brain_observations SET invalid_at = ? WHERE id = 'O-3'")
      .run(AT);
    const { board } = await computeFittedResumeBoard(root, options);
    expect(board.projectLesson).toEqual({
      id: 'O-2',
      rule: 'Check the hold before release',
      _next: { fetch: 'cleo memory fetch O-2' },
    });
    expect(JSON.stringify(board)).not.toContain('Incident details stay in BRAIN');
    const cursor = board.tasks?.coverage.nextCursor;
    expect(cursor).toBeTruthy();
    expect((await computeResumeBoard(root, { ...options, cursor })).projectLesson).toBeUndefined();
  });

  it('reads pane focus without changing session bindings or sessions for a Claude caller', async () => {
    // This fixture is a top-level Claude tab. A real outer Codex process
    // would correctly treat its simulated provider key as inherited.
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    const pane = { TMUX: '/tmp/tmux-501/default,99,0', TMUX_PANE: '%7' };
    await bindTerminalToSession(
      'ses_live',
      root,
      resolveTerminalKeys({ env: pane, cwd: null, ppid: 0 }),
    );
    const tasks = await getTaskAccessor(root);
    await tasks.setMetaValue('focus_state:ses_live', { currentTask: 'T9005' });
    await add('O-1', 'Check T9005 before deployment');
    // The test runner may itself be inside a different harness. In that case
    // a Claude id in its environment is correctly treated as inherited.
    // Give the caller the same isolated process table as the pane above.
    const caller = resolveTerminalKeys({
      env: { ...pane, CLAUDE_CODE_SESSION_ID: 'claude-board' },
      cwd: null,
      ppid: 0,
    });
    expect(caller.map((key) => key.kind)).toEqual(['provider', 'multiplexer']);
    vi.spyOn(await import('../terminal-identity.js'), 'resolveTerminalKeys').mockReturnValue(
      caller,
    );

    const db = getNativeTasksDb(root)!;
    const snapshot = () => ({
      bindings: db.prepare('SELECT * FROM session_terminal_bindings ORDER BY binding_key').all(),
      sessions: db.prepare('SELECT * FROM tasks_sessions ORDER BY id').all(),
    });
    const before = snapshot();
    const { board } = await computeFittedResumeBoard(root, { ...options, reconcile: false });
    expect(board.taskMemory?.taskId).toBe('T9005');
    expect(snapshot()).toEqual(before);
  });

  it('budgets decisions and lessons for a live focus outside the page and flags their status', async () => {
    vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
    const tasks = await getTaskAccessor(root);
    await tasks.setMetaValue('focus_state:ses_live', { currentTask: 'T9005' });
    const brain = await getBrainAccessor(root);
    for (const id of ['D1', 'D2', 'D3']) {
      await brain.addDecision({
        id,
        type: 'process',
        decision: id === 'D3' ? 'x'.repeat(300) : 'Check the rollback plan',
        rationale: 'Details stay in BRAIN',
        confidence: 'high',
        contextTaskId: 'T9005',
        confirmationState: id === 'D3' ? 'proposed' : 'accepted',
        createdAt: AT,
      });
    }
    await brain.updateDecision('D1', { supersededBy: 'D2', confirmationState: 'superseded' });
    await add('O-1', 'First task lesson');
    await brain.addLink({
      memoryType: 'observation',
      memoryId: 'O-1',
      taskId: 'T9005',
      linkType: 'applies_to',
    });
    await add('O-2', 'Check T9005 before deployment');
    await add('O-3', 'T9000 epic guidance');
    await add('O-4', 'Unrelated T90050');
    const { board } = await computeFittedResumeBoard(root, options);
    expect(board.taskMemory?.taskId).toBe('T9005');
    expect(board.taskMemory?.matches).toMatchObject([
      { id: 'D2', type: 'decision', proposed: false, superseded: false },
      { id: 'D3', type: 'decision', title: null, proposed: true, superseded: false },
      { id: 'O-2', type: 'lesson', proposed: false, superseded: false },
      {
        id: 'O-1',
        type: 'lesson',
        proposed: false,
        superseded: false,
        _next: { fetch: 'cleo memory fetch O-1' },
      },
    ]);
    expect(JSON.stringify(board.taskMemory)).not.toContain('stay in BRAIN');
    const cursor = board.tasks?.coverage.nextCursor;
    expect(cursor).toBeTruthy();
    expect((await computeResumeBoard(root, { ...options, cursor })).taskMemory).toBeUndefined();

    getNativeTasksDb(root)!
      .prepare("UPDATE brain_observations SET invalid_at = ? WHERE id = 'O-2'")
      .run(AT);
    // Storing a replacement also closes the old decision; it stays listed as superseded.
    await brain.updateDecision('D3', {
      confirmationState: 'superseded',
      supersededBy: 'D2',
      invalidAt: AT,
    });
    const refreshed = await computeResumeBoard(root, options);
    expect(refreshed.taskMemory?.matches).toMatchObject([
      { id: 'D2' },
      { id: 'D3', superseded: true },
      { id: 'O-1' },
      { id: 'O-3' },
    ]);
  });

  it('omits absent lessons and never clips legacy rules into misleading directives', async () => {
    expect((await computeResumeBoard(root, options)).projectLesson).toBeUndefined();
    await add('O-legacy', 'Release ' + 'x'.repeat(200) + ' only when approved');
    expect((await computeResumeBoard(root, options)).projectLesson).toEqual({
      id: 'O-legacy',
      rule: null,
      _next: { fetch: 'cleo memory fetch O-legacy' },
    });
  });

  it('warns without constructing a command from an untrusted imported identifier', async () => {
    await add('O-3 && false', 'Never run this');
    const board = await computeResumeBoard(root, options);
    expect(board.projectLesson).toBeUndefined();
    expect(board.warnings).toContain('Project lesson unavailable');
    expect(JSON.stringify(board)).not.toContain('&& false');
  });
});

describe('T15336 task cursor consistency', () => {
  const options = { state: 'proposed' as const, limit: 12, prs: false, mbx: false, gitPage: false };
  const stale = { code: 'E_CURSOR_STALE', fix: expect.stringMatching(/restart.*without.*cursor/i) };

  it('rejects a cross-page priority swap and returns each task exactly once on restart', async () => {
    const accessor = await getTaskAccessor(root);
    // T9007 is the one proposed row already in the fixture.
    const ids = [...Array.from({ length: 23 }, (_, i) => `T${8000 + i}`), 'T9007'];
    const put = (id: string, position: number) =>
      accessor.upsertSingleTask(
        task(id, {
          status: 'proposed',
          position,
          priority: position < 12 ? 'high' : 'medium',
        }),
      );
    for (const [i, id] of ids.entries()) await put(id, i);
    async function page(cursor?: string) {
      const { board } = await computeFittedResumeBoard(root, { ...options, cursor });
      if (!board.tasks) throw new Error('missing page');
      return {
        ids: board.tasks.items.map((item) => item.id),
        next: board.tasks.coverage.nextCursor,
      };
    }
    async function walk(expected: string[]) {
      const first = await page();
      expect(first.ids).toEqual(expected.slice(0, 12));
      if (!first.next) throw new Error('missing continuation');
      const last = await page(first.next);
      expect(last.next).toBeNull();
      expect([...first.ids, ...last.ids]).toEqual(expected);
      return first.next;
    }
    const cursor = await walk(ids);
    // Same membership, counts, timestamps and set of positions. Continuing would
    // repeat T8000 on page two and skip T9007, which moved to page one.
    await put('T8000', 23);
    await put('T9007', 0);
    await expect(page(cursor)).rejects.toMatchObject({
      code: 'E_CURSOR_STALE',
      fix: 'Restart without the cursor. Run `cleo resume --state proposed --limit 12 --no-git-page --no-prs --no-mbx` or call `cleo_session_board {"state":"proposed","limit":12,"gitPage":false,"prs":false,"mbx":false}`.',
    });
    await walk(['T9007', ...ids.slice(1, -1), 'T8000']);
  });

  it('binds the project and filter, allows a changed page size, and refuses legacy keys', async () => {
    const query = { ...options, state: 'ready' as const };
    const { tasks } = await computeResumeBoard(root, query);
    const cursor = tasks.coverage.nextCursor;
    if (!cursor) throw new Error('missing cursor');
    // A change outside the selected state only invalidates the unfiltered walk.
    const unfiltered = { limit: 12, prs: false, mbx: false, gitPage: false };
    const all = await computeResumeBoard(root, unfiltered);
    const allCursor = all.tasks.coverage.nextCursor;
    if (!allCursor) throw new Error('missing unfiltered cursor');
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleTask(task('T8000', { status: 'proposed' }));
    await expect(
      computeResumeBoard(root, { ...unfiltered, cursor: allCursor }),
    ).rejects.toMatchObject(stale);
    const next = await computeResumeBoard(root, { ...query, cursor, limit: 1 });
    expect(next.tasks.items).toHaveLength(1);
    await expect(computeResumeBoard(root, { ...options, cursor })).rejects.toMatchObject(stale);
    const legacy = Buffer.from(JSON.stringify([4, 2, 12, AT, 'T20011'])).toString('base64url');
    await expect(computeResumeBoard(root, { ...query, cursor: legacy })).rejects.toMatchObject(
      stale,
    );
    await writeFile(
      join(root, '.cleo', 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: 'resume-anchor-project-b', name: 'Other' }),
    );
    await expect(computeResumeBoard(root, { ...query, cursor })).rejects.toMatchObject(stale);
  });
});
