/**
 * `cleo resume` cold start (T14919): a fresh session that knows only the
 * project path, on a store holding more open tasks than the briefing cap,
 * after unrelated sessions ended, finds every workstream.
 *
 * @task T14919
 */

import { ChildProcess, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type {
  BlobAttachment,
  ResumeLeadView,
  ResumeMergeQueue,
  Session,
  Task,
} from '@cleocode/contracts';
import { estimateTokens } from '@cleocode/lafs';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactResumeBoard } from '../../dispatch/mvi-projection.js';
import { prioritizeHandoffs, readSessionHoldPage } from '../handoff.js';

/** Every row-returning accessor read: its name, its argument and how many rows came back. */
const reads: { method: string; arg: unknown; rows: number }[] = [];

vi.mock('../../store/data-accessor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/data-accessor.js')>();
  const watched = new Set(['queryTasks', 'loadTasks', 'loadSessions', 'getSubtree', 'getChildren']);
  return {
    ...actual,
    getTaskAccessor: async (...args: Parameters<typeof actual.getTaskAccessor>) => {
      const accessor = await actual.getTaskAccessor(...args);
      return new Proxy(accessor, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function') return value;
          if (typeof prop === 'string' && watched.has(prop))
            return async (arg: unknown) => {
              const result: unknown = await value.call(target, arg);
              const rows = Array.isArray(result)
                ? result.length
                : ((result as { tasks?: unknown[] }).tasks?.length ?? 0);
              reads.push({ method: prop, arg, rows });
              return result;
            };
          return value.bind(target);
        },
      });
    },
  };
});

import type { MbxRunner } from '../../orchestrate/agentmbx.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import {
  appendConduitAttachmentVersion,
  ensureConduitDoc,
  upsertConduitDocHead,
} from '../../store/conduit-doc-history.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resolveDualScopeDbPath } from '../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { setClaimClock } from '../../store/task-claim.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { taskShowOperation } from '../../tasks/show.js';
import { OPEN_SCOPE_TASK_CAP } from '../../tasks/task-next.js';
import {
  computeFittedResumeBoard,
  computeResumeBoard,
  computeResumeSummary,
  fitResumeBoard,
  RESUME_SECTION_LIMIT,
  RESUME_TOKEN_CEILING,
  readLeadHeadPage,
  readMergeQueue,
  readResumeEpicPage,
  readResumeJobs,
  readResumeLead,
} from '../resume-board.js';
import { resizeResumeGitPage } from '../resume-git.js';
import { resolveTerminalKeys } from '../terminal-identity.js';

/** Persist a real pinned document and its native identity/head in the fixture project. */
async function anchorDocument(projectRoot = root, content = '# Project index\nCurrent roots.\n') {
  const bytes = Buffer.from(content);
  const blob: Omit<BlobAttachment, 'sha256'> = {
    kind: 'blob',
    storageKey: '',
    mime: 'text/markdown',
    size: bytes.length,
  };
  const metadata = await createAttachmentStore().put(
    bytes,
    blob,
    'task',
    'T9000',
    'resume-anchor-fixture',
    projectRoot,
    { slug: 'project-work-index', type: 'reference' },
  );
  if (metadata.attachment.kind !== 'blob') throw new Error('Expected a native blob fixture');
  const { uid } = await ensureConduitDoc(projectRoot, {
    slug: 'project-work-index',
    authorAgentId: 'resume-anchor-fixture',
    content: bytes,
  });
  const version = await appendConduitAttachmentVersion(projectRoot, {
    attachmentUid: uid,
    parentVersionUid: null,
    authorAgentId: 'resume-anchor-fixture',
    storageKey: metadata.attachment.storageKey,
    contentHash: metadata.sha256,
    originalSize: bytes.length,
    compressedSize: bytes.length,
    tokens: 8,
  });
  if (!version.uid) throw new Error('Expected a version ID for the project index');
  await upsertConduitDocHead(projectRoot, {
    attachmentUid: uid,
    headVersionUid: version.uid,
    headHlc: '0000000000001-000000-fixture',
  });
  return { kind: 'document' as const, slug: 'project-work-index', sha256: metadata.sha256 };
}

/** The explicit project declaration, independent of sessions, persona or board selection. */
function anchors(overrides: Partial<ProjectResumeAnchors> = {}): ProjectResumeAnchors {
  return {
    schemaVersion: 1,
    projectId: ANCHOR_PROJECT,
    rootTaskIds: ['T9000'],
    source: { kind: 'task', id: 'T9007' },
    continuation: { kind: 'task', id: 'T9001' },
    ...overrides,
  };
}

/** Open filler tasks past the briefing cap. */
const FILLER = OPEN_SCOPE_TASK_CAP + 100;
const AT = '2026-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2026-01-02T00:00:00.000Z';
const ANCHOR_PROJECT = 'resume-anchor-project-a';

let root: string;

/** A task row. */
function task(id: string, overrides: Partial<Task>): Task {
  return {
    id,
    title: `Work ${id}`,
    description: `Notes for ${id}`,
    status: 'pending',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  } as Task;
}

/** A session row. */
function session(id: string, status: Session['status']): Session {
  return {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    ...(status === 'ended' ? { endedAt: PAST } : {}),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    ...(status === 'ended' ? { handoffJson: JSON.stringify({ note: `handoff of ${id}` }) } : {}),
  } as Session;
}

/**
 * Epic T9000 holds one task per state class (positions past the filler), a
 * done child and a task with evidence. Unrelated sessions have ended.
 */
async function seed(): Promise<void> {
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession(session('ses_live', 'active'));
  await accessor.upsertSingleSession(session('ses_gone', 'ended'));
  await accessor.upsertSingleSession(session('ses_other', 'ended'));
  const p = FILLER + 10;
  const rows = [
    task('T9000', { type: 'epic', title: 'Board epic', status: 'blocked', position: p }),
    task('T9001', { parentId: 'T9000', position: p + 1 }),
    task('T9002', { parentId: 'T9000', position: p + 2, priority: 'high' }),
    task('T9003', {
      parentId: 'T9000',
      position: p + 3,
      status: 'blocked',
      labels: ['owner-decision'],
      blockedBy: 'owner decision D1',
    }),
    task('T9005', { parentId: 'T9000', position: p + 5, priority: 'critical' }),
    task('T9004', { parentId: 'T9000', position: p + 4, depends: ['T9005'] }),
    task('T9006', { parentId: 'T9000', position: p + 6, status: 'done', completedAt: AT }),
    task('T9007', {
      parentId: 'T9000',
      position: p + 7,
      status: 'proposed',
      verification: {
        passed: false,
        round: 1,
        gates: { implemented: true },
        evidence: {
          implemented: {
            atoms: [{ kind: 'commit', sha: 'a'.repeat(40), shortSha: 'aaaaaaa' }],
            capturedAt: '2026-12-01T00:00:00.000Z',
            capturedBy: 'agent-x',
          },
        },
        lastAgent: null,
        lastUpdated: null,
        failureLog: [],
      },
    }),
  ];
  for (const row of rows) await accessor.upsertSingleTask(row);
  const db = getNativeTasksDb(root);
  if (!db) throw new Error('no store');
  const claim = db.prepare(
    `UPDATE tasks_tasks SET status = 'active', claimed_by_session = ?, claimed_by_agent = ?,
       claimed_at = ?, lease_expires_at = ? WHERE id = ?`,
  );
  claim.run('ses_live', 'agent-live', AT, FUTURE, 'T9001');
  claim.run('ses_gone', 'agent-gone', AT, PAST, 'T9002');
  const insert = db.prepare(
    `INSERT INTO tasks_tasks (id, title, description, status, priority, type, position, created_at, updated_at)
     VALUES (?, ?, '', 'pending', 'medium', 'task', ?, ?, ?)`,
  );
  db.exec('BEGIN');
  for (let i = 0; i < FILLER; i++) insert.run(`T${20000 + i}`, `Filler ${i}`, i + 1, AT, AT);
  db.exec('COMMIT');
}

const queue: ResumeMergeQueue = {
  available: true,
  prs: [
    {
      number: 42,
      headSha: 'b'.repeat(40),
      review: 'ready',
      action: 'merge',
      reason: 'green',
      tasks: ['T9001'],
    },
  ],
};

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

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14919-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: ANCHOR_PROJECT, name: 'Resume fixture' }),
  );
  await writeFile(
    join(root, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: ANCHOR_PROJECT }),
  );
  await seed();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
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

describe('project anchors beyond recent sessions', () => {
  beforeEach(() => {
    const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
    if (!sandbox) throw new Error('Anchor fixtures require the standard Vitest sandbox');
    const inside = relative(sandbox, root);
    expect(inside).not.toMatch(/^\.\.(?:[\\/]|$)/);
    expect(isAbsolute(inside)).toBe(false);
    expect(process.env.CLEO_TEST_ENV_SANITIZED).toBe('1');
    expect(resolveDualScopeDbPath('project', root)).toBe(join(root, '.cleo', 'cleo.db'));
    expect(resolveDualScopeDbPath('global')).toBe(join(sandbox, 'cleo.db'));
  });

  it('T15643: a 6500-byte continuation keeps priority over registered jobs', async () => {
    const { registerBackgroundJob } = await import('../background-jobs.js');
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9001'] }));
    const note = 'x'.repeat(6500);
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleTask(task('T9001', { notes: [note] }));
    expect((await readResumeLead(root, false)).roots[0]?.note).toBe(note);
    for (let i = 0; i < 5; i++)
      await registerBackgroundJob(root, {
        sessionId: 'lead',
        target: 'T9001',
        command: 'watch',
        purpose: 'CI',
        restartHint: 'watch',
      });
    const result = await readResumeLead(root, false);
    expect(result.roots[0]?.note).toBe(note);
    expect(result.harnessJobs?.cli).toBe('cleo session job list');
    expect(result.harnessJobs?.omitted).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
  });

  it('T15426 reads the continuation and secondary roots together and never replays older notes', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ rootTaskIds: ['T9002', 'T9001', 'T9003', 'T99999'] }),
    );
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run(JSON.stringify(['superseded', 'x'.repeat(900)]), 'T9001');
    write.run(JSON.stringify(['PR #301 head abc', ' ']), 'T9002');
    write.run(JSON.stringify(['💡'.repeat(5000)]), 'T9003');
    const result = await readResumeLead(root, false);
    expect(result).toMatchObject({
      authority: 'evidence-only',
      incumbent: { state: 'skipped' },
      projectId: ANCHOR_PROJECT,
      anchors: 'valid',
      continuation: 'T9001',
    });
    expect(result.roots).toMatchObject([
      { id: 'T9001', note: 'x'.repeat(900), total: 2 },
      { id: 'T9002', note: 'PR #301 head abc', total: 2, beforeNote: 1 },
      { id: 'T9003', withheld: true, beforeNote: 1 },
      { id: 'T99999', status: 'missing' },
    ]);
    expect(JSON.stringify(result)).not.toContain('superseded');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8192);
    write.run(JSON.stringify(['new revision']), 'T9002');
    expect((await readResumeLead(root, false)).roots[1]).toMatchObject({
      note: 'new revision',
      total: 1,
    });
  });

  describe('T15464 typed lead evidence', () => {
    const head = '12ab'.repeat(10);
    const saved = {
      sourceTaskIds: ['T9001', 'T9002'],
      prNumber: 430,
      receiptId: 'Ref-0001',
      revisionSha: head,
      blockers: ['Review pending', 'Keep release on hold'],
      savedNextAction: 'Check receipt  A.\nPreserve Δ.',
    };
    const pr = { number: 430, head, receiptId: saved.receiptId };
    const stamp = '2026-12-22 04:32:01 UTC: ';
    const note = (id: string, ...entries: string[]) =>
      getNativeTasksDb(root)!
        .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
        .run(JSON.stringify(entries), id);
    const continuation = (value: Partial<typeof saved> = {}) =>
      note('T9001', stamp + JSON.stringify({ leadHandoff: { ...saved, ...value } }));
    const queue = (...entries: object[]) =>
      note('T9002', stamp + JSON.stringify({ openPRs: entries }));
    const read = () => readResumeLead(root, false);
    const refused = async () => {
      const board = await read();
      expect(board.handoff).toMatchObject({ success: false, error: { fix: expect.any(String) } });
      expect(board.handoff).not.toHaveProperty('data');
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      return board;
    };
    /** A verified handoff whose notes are partly withheld: shown, partial, never reusable (T15916). */
    const shortened = async () => {
      const board = await read();
      expect(board).toMatchObject({
        handoff: { success: true },
        handoffState: 'partial',
        recheckCursor: null,
        leadTransfer: { authorized: false },
      });
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      return board;
    };
    beforeEach(() => {
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9002', 'T9003'] }));
      continuation();
      queue({ number: 401, head }, pr);
    });

    it('T15666 shows that an unlinked project has no confirmed off-machine recovery', async () => {
      expect(await read()).toMatchObject({
        cloud: expect.stringMatching(/not linked.*off-machine/i),
      });
    });

    it('T15666 binds the transfer receipt, never its age or an unrenderable hint', async () => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const spy = vi.spyOn(local, 'projectSyncHint');
      try {
        const key = 'disabled:2026-12-25T01:00:00.000Z';
        spy.mockResolvedValue({ text: 'Sync disabled. Last transfer 1m ago.', key });
        const first = await read();
        expect(first.recheckCursor).toBeTruthy();
        spy.mockResolvedValue({ text: 'Sync disabled. Last transfer 2m ago.', key });
        expect((await read()).recheckCursor).toBe(first.recheckCursor);
        spy.mockResolvedValue({
          text: 'Sync disabled. Last transfer 1m ago.',
          key: key + 'changed',
        });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        spy.mockResolvedValue({ text: 'x'.repeat(9000), key });
        const hidden = await read();
        expect(hidden).not.toHaveProperty('cloud');
        spy.mockResolvedValue({ text: 'y'.repeat(9000), key: key + 'changed' });
        expect((await read()).recheckCursor).toBe(hidden.recheckCursor);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      [3976, 4096], // 9m fits exactly, 10m would otherwise evict the line.
      [4070, 4096],
      [8200, 8288],
    ])('T15666 keeps the original budget and cursor on a %i-byte view', async (target, limitBytes) => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const fitting = await import('../resume-lead-view.js');
      const stamp = 'Sync disabled:2026-12-25T01:00:00.000Z';
      const hint = vi.spyOn(local, 'projectSyncHint').mockResolvedValue({
        text: 'Sync disabled. Last transfer 9m ago. Check cleo cloud status.',
        key: stamp,
        ageReserve: 11,
      });
      const fit = vi.spyOn(fitting, 'fitLeadView');
      try {
        const baseline = (await computeLeadContinuity(root, { mbx: false, prs: false }))!;
        const { budget: _, cloud: _cloud, ...base } = baseline;
        expect(base.cursor).toBeTruthy();
        const body = { ...base, statusReason: '' };
        body.statusReason = 'x'.repeat(target - Buffer.byteLength(JSON.stringify(body)));
        const tight = { ...body, budget: { bytes: target, limitBytes } };
        fit.mockReturnValue(tight);
        const result = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(result?.cursor).toBe(tight.cursor);
        const board = await read();
        expect(board.cloud).toContain('Sync disabled');
        expect(board.recheckCursor).toBe(result?.cursor);
        expect(result?.budget).toEqual(tight.budget);
        expect(result).not.toHaveProperty('cloud');
        if (target === 3976) {
          hint.mockResolvedValue({
            text: 'Sync disabled. Last transfer 10m ago. Check cleo cloud status.',
            key: stamp,
            ageReserve: 10,
          });
          expect(await computeLeadContinuity(root, { mbx: false, prs: false })).toEqual(result);
        }
      } finally {
        fit.mockRestore();
        hint.mockRestore();
      }
    });

    it('T15666 surfaces project sync locally without dropping holds or exceeding either budget', async () => {
      const local = await import('../../cloud/project-sync-receipt.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const line = 'Sync disabled. Last transfer unknown. Check cleo cloud status.';
      const spy = vi.spyOn(local, 'projectSyncHint').mockResolvedValue({ text: line });
      try {
        const first = await read();
        expect(first).toMatchObject({ cloud: line });
        const view = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(view?.cloud).toBe(line);
        expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
          view!.budget.limitBytes,
        );
        spy.mockRejectedValueOnce(new Error('unreadable local settings'));
        expect(await read()).toMatchObject({
          cloud: 'Project sync unknown. Check cleo cloud status.',
        });
        spy.mockResolvedValue({ text: 'Replica mismatch.' });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        note('T9003', 'STOP keep current lead');
        spy.mockResolvedValue({ text: line.repeat(200) });
        const full = await read();
        expect(JSON.stringify(full)).toContain('STOP keep current lead');
        expect(full).not.toHaveProperty('cloud');
        expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
      } finally {
        spy.mockRestore();
      }
    });

    it('T15706 gives an explicit read without a checkpoint or space for a wait', async () => {
      const unknown = { state: 'unknown', read: 'cleo session board --lead --crash-checkpoint' };
      const before = await read();
      expect(before).toMatchObject({ ownerWait: unknown });
      execFileSync('git', ['init', '-q', root]);
      const checkpoint = await import('../lead-checkpoint.js');
      const owner = await import('../owner-wait.js');
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(1, true, 'fixture-lead'));
      expect(await checkpoint.refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      const timing = {
        state: 'pending',
        provider: 'claude-code',
        sessionId: 'ses_live',
        since: PAST,
        count: 1,
      } as const;
      const spy = vi.spyOn(owner, 'readCurrentOwnerWait').mockResolvedValue(timing);
      try {
        // Fill the board with one uncut source, leaving only the expansion budget.
        note('T9003', 'STOP once');
        const filled = await read();
        const { checkpointAge: _, ...rest } = {
          ...filled,
          checkpointAge: 'checkpointAge' in filled ? filled.checkpointAge : undefined,
        };
        const room = 8192 - Buffer.byteLength(JSON.stringify({ ...rest, ownerWait: unknown }));
        note('T9003', 'STOP once' + 'x'.repeat(room));
        const compact = await read();
        expect(compact).toMatchObject({ ownerWait: timing });
        expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(8192);
        spy.mockResolvedValue({ ...timing, sessionId: 'x'.repeat(9000) });
        const fallback = await read();
        expect(fallback).toMatchObject({ ownerWait: unknown, recheckCursor: null });
        expect(Buffer.byteLength(JSON.stringify(fallback))).toBeLessThanOrEqual(8192);
        expect(JSON.stringify(fallback)).toContain('STOP once');
      } finally {
        spy.mockRestore();
      }
    });

    it('T15872 binds pending questions to the lead cursor even without a live seat', async () => {
      const { askOwnerUnparked, answerOwner } = await import('../../tasks/owner-ask.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const env = { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' };
      const request = {
        question: 'Ship now?',
        options: [
          { label: 'Wait', description: 'Keep the hold.' },
          { label: 'Ship', description: 'Restart workers now.' },
        ],
        recommended: 'Wait',
      };
      const before = await read();
      const { decisionId } = await askOwnerUnparked(root, 'ask-tool', request, env);
      const pendingQuestions = { count: 1, read: `cleo ask show ${decisionId}` };
      const waiting = await read();
      expect(waiting).toMatchObject({ pendingQuestions });
      expect(waiting.recheckCursor).toBeTruthy();
      expect(waiting.recheckCursor).not.toBe(before.recheckCursor);
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      expect(view).toMatchObject({ pendingQuestions, transferAuthorized: false });
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
      await answerOwner(root, { decisionId, via: 'ask-tool', option: 'Wait' }, env);
      expect((await read()).recheckCursor).not.toBe(waiting.recheckCursor);
      expect(await computeLeadContinuity(root, { mbx: false, prs: false })).not.toHaveProperty(
        'pendingQuestions',
      );
    });

    it.each([
      'live',
      'stale',
    ] as const)('T16089 names what was answered or replaced since the save (%s lead)', async (state) => {
      const { askOwnerUnparked, answerOwner } = await import('../../tasks/owner-ask.js');
      const { storeDecision } = await import('../../memory/decisions.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      const reply = liveMailbox(12);
      const seat = JSON.parse(reply.stdout);
      if (state === 'stale') {
        Object.assign(seat, { state, evidence: 'lease-lost' });
        seat.liveness.state = 'dead';
      }
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify(seat),
      }));
      const decide = (decision: string, supersedes?: string) =>
        storeDecision(root, {
          type: 'technical',
          decision,
          rationale: 'Fixture',
          confidence: 'high',
          confirmationState: 'accepted',
          supersedes,
          _skipGate: true,
        });
      const env = { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' };
      const old = await decide('Publish from any branch');
      const { decisionId } = await askOwnerUnparked(
        root,
        'ask-tool',
        {
          question: 'Which colour has the label?',
          options: [
            { label: 'Blue', description: 'Blue label' },
            { label: 'Green', description: 'Green label' },
          ],
          recommended: 'Blue',
        },
        env,
      );
      const savedNextAction = `Publish as ${old.id} says. Ask the owner which colour the label has.`;
      continuation({ savedNextAction });
      const before = await readResumeLead(root);
      expect(before).toMatchObject({ incumbent: { state } });
      // A crashed lead's seat refuses the board on its own.
      if (state === 'live')
        expect(before).toMatchObject({ handoff: { success: true, data: { savedNextAction } } });
      else {
        expect(before).toMatchObject({
          handoff: {
            success: false,
            error: { message: expect.stringContaining('the AgentMBX lead seat is stale') },
          },
          leadTransfer: { authorized: false },
          recheckCursor: null,
        });
        expect(JSON.stringify(before.roots)).toContain(savedNextAction);
      }
      expect(before).not.toHaveProperty('changedSinceSave');

      const successor = await decide('Publish only from the release branch', old.id);
      await answerOwner(root, { decisionId, via: 'ask-tool', option: 'Green' }, env);
      const replaced = {
        id: old.id,
        cited: true,
        supersededBy: successor.id,
        decision: 'Publish only from the release branch',
        read: `cleo memory decision-get ${successor.id}`,
      };
      const changedSinceSave = {
        count: 2,
        items: [replaced, { id: decisionId, answer: 'Green', read: `cleo ask show ${decisionId}` }],
      };
      const both = async () => [
        await readResumeLead(root),
        await computeLeadContinuity(root, { prs: false }),
      ];
      for (const result of await both()) {
        expect(result).toMatchObject({ incumbent: { state }, changedSinceSave });
        expect(result).not.toHaveProperty('ambiguousDirection');
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
      }
      if (state === 'live')
        expect((await readResumeLead(root)).recheckCursor).not.toBe(before.recheckCursor);

      for (const name of ['Alpha', 'Beta'])
        await decide(`${name} rule in force`, (await decide(`${name} rule at first`)).id);
      for (const result of await both()) {
        expect(result?.changedSinceSave?.count).toBe(4);
        expect(result?.changedSinceSave?.items).toHaveLength(3);
        expect(result?.changedSinceSave?.more).toBe('cleo memory decision-find --limit 20');
        expect(result?.changedSinceSave?.items[0]).toEqual(replaced);
      }

      // A long hold takes the rows' place, never the count's.
      const stop = 'STOP '.padEnd(5500, 'x');
      note('T9003', stop);
      for (const result of await both()) {
        expect(JSON.stringify(result)).toContain(stop);
        expect(result?.changedSinceSave?.count).toBe(4);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192);
      }
    });

    it('T15760 keeps governed counts discoverable, attempt-bound, and below holds in priority', async () => {
      const local = await import('../resume-governed.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const summary = { active: 2, waiting: 1, unknown: 0, unregistered: 0, historical: 0 };
      const observed = { summary, runs: [], digest: 'first', reusable: true };
      const spy = vi.spyOn(local, 'readGovernedRuns').mockResolvedValue(observed);
      try {
        note('T9003', 'Review before acting');
        const first = await read();
        expect(first).toMatchObject({
          governed: summary,
          localOrca: {
            cli: 'cleo session board --workers',
            mcp: 'cleo_session_board',
            params: { workers: true },
          },
        });
        expect(first.recheckCursor).toBeTruthy();
        expect((await read()).recheckCursor).toBe(first.recheckCursor);
        const view = await computeLeadContinuity(root, { mbx: false, prs: false });
        expect(view?.workers).toMatchObject({
          governed: summary,
          read: 'cleo session board --workers',
        });
        expect(view?.cursor).toBe(first.recheckCursor);
        spy.mockResolvedValue({ ...observed, digest: 'second' });
        expect((await read()).recheckCursor).not.toBe(first.recheckCursor);
        spy.mockResolvedValue({ ...observed, reusable: false });
        expect((await read()).recheckCursor).toBeNull();
        const stop = 'STOP '.padEnd(5500, 'x');
        note('T9003', stop);
        const full = await read();
        expect(full.roots[2]?.note).toBe(stop);
        expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
      } finally {
        spy.mockRestore();
      }
    });

    it('T15699 follows a new native seat across providers, before a checkpoint and with the previous writer still active', async () => {
      execFileSync('git', ['init', '-q', root]);
      const { refreshLeadCrashCheckpoint, readLeadCrashCheckpoint } = await import(
        '../lead-checkpoint.js'
      );
      const { recordOwnerWait } = await import('../owner-wait.js');
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      let holder = 'claude-A';
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', holder);
      const mbx = await import('../../orchestrate/agentmbx.js');
      const spy = vi
        .spyOn(mbx, 'runnerOf')
        .mockReturnValue(async () => liveMailbox(1, true, holder));
      const ask = { provider: 'claude-code', phase: 'pending', callId: 'call-a' } as const;
      const first = { CLEO_SESSION_ID: 'ses_live' };
      expect(await recordOwnerWait(root, first, ask)).toBe(true);
      expect(await readResumeLead(root, true)).toMatchObject({
        ownerWait: { state: 'pending', sessionId: 'ses_live' },
      });
      await recordOwnerWait(root, first, { ...ask, phase: 'returned' });
      expect(await refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      holder = 'codex-B';
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
      vi.stubEnv('CODEX_THREAD_ID', holder);
      await (await getTaskAccessor(root)).upsertSingleSession(session('ses_successor', 'active'));
      expect((await readLeadCrashCheckpoint(root))?.ownerWait).toEqual({ state: 'unknown' });
      expect(
        await recordOwnerWait(
          root,
          { CLEO_SESSION_ID: 'ses_successor' },
          { ...ask, provider: 'codex', callId: 'call-b' },
        ),
      ).toBe(true);
      expect(await refreshLeadCrashCheckpoint(root, 'ses_successor')).toBe('seat-held');
      await closeAllDatabases();
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      const current = { state: 'pending', sessionId: 'ses_successor', provider: 'codex' };
      expect(await readLeadCrashCheckpoint(root)).toMatchObject({
        sessionId: 'ses_live',
        ownerWait: current,
      });
      spy.mockClear();
      const board = await readResumeLead(root, true);
      expect(board).toMatchObject({ checkpointAge: { ownerWait: current } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(board)).not.toContain(holder);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });

    it('T15706 binds the lead question to the retained board across cold readers', async () => {
      execFileSync('git', ['init', '-q', root]);
      const { refreshLeadCrashCheckpoint } = await import('../lead-checkpoint.js');
      const { recordOwnerWait } = await import('../owner-wait.js');
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
      for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(1, true, 'fixture-lead'));
      const read = () => readResumeLead(root, true);
      const env = { CLEO_SESSION_ID: 'ses_live' };
      const event = { provider: 'claude-code', phase: 'pending', callId: 'toolu_abc' } as const;
      expect(await refreshLeadCrashCheckpoint(root, 'ses_live')).toBe('refreshed');
      const before = await read();
      expect(before).toMatchObject({ checkpointAge: { ownerWait: { state: 'unknown' } } });
      expect(await recordOwnerWait(root, env, event)).toBe(true);
      await closeAllDatabases();
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      const waiting = await read();
      expect(waiting).toMatchObject({
        checkpointAge: {
          ownerWait: {
            provider: 'claude-code',
            state: 'pending',
            since: expect.any(String),
            count: 1,
          },
        },
      });
      expect(waiting.recheckCursor).toBeTruthy();
      expect(waiting.recheckCursor).not.toBe(before.recheckCursor);
      expect((await read()).recheckCursor).toBe(waiting.recheckCursor);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const resumed = await computeLeadContinuity(root, { mbx: true, prs: false });
      expect(resumed).toMatchObject({
        checkpoint: { ownerWait: { state: 'pending', count: 1 } },
        transferAuthorized: false,
      });
      expect(await readResumeLead(root, false)).toMatchObject({
        checkpointAge: { ownerWait: { state: 'unknown' } },
      });
      expect(Buffer.byteLength(JSON.stringify(resumed))).toBeLessThanOrEqual(8192);
      expect(Buffer.byteLength(JSON.stringify(waiting))).toBeLessThanOrEqual(8192);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      await recordOwnerWait(root, env, { ...event, phase: 'interrupted' });
      const after = await read();
      expect(after).toMatchObject({ checkpointAge: { ownerWait: { state: 'interrupted' } } });
      expect(after.recheckCursor).not.toBe(waiting.recheckCursor);
      expect(after.leadTransfer.authorized).toBe(false);
    });

    describe('T15643 jobs never displace lead evidence', () => {
      const addJobs = async () => {
        const { registerBackgroundJob } = await import('../background-jobs.js');
        for (let i = 0; i < 5; i++)
          await registerBackgroundJob(
            root,
            {
              sessionId: 'lead',
              target: 'T9001',
              command: 'watch',
              purpose: 'CI',
              restartHint: 'watch 42 --until-merged',
            },
            { bootAtMs: () => 0, isAlive: () => false },
          );
      };
      const bytes = (board: object) => Buffer.byteLength(JSON.stringify(board));
      // Optional observations are added after the evidence is fitted.
      // Measure the same root/hold floor even when a new job consumes
      // the last bytes available for the unknown-wait lookup.
      const evidence = ({
        ownerWait: _wait,
        harnessJobs: _jobs,
        recheckCursor: _cursor,
        guidance: _guidance,
        next: _next,
        mcp: _mcp,
        localOrca: _hint,
        cloud: _cloud,
        ...board
      }: Awaited<ReturnType<typeof read>> & { localOrca?: object; ownerWait?: object }) => ({
        ...board,
        roots: board.roots.map((row) => ({ ...row, title: undefined })),
      });
      const counted = (board: Awaited<ReturnType<typeof read>>) => {
        expect(bytes(board)).toBeLessThanOrEqual(8192);
        expect(board.harnessJobs?.cli).toBe('cleo session job list');
        expect((board.harnessJobs?.items.length ?? 0) + (board.harnessJobs?.omitted ?? 0)).toBe(5);
      };

      it('keeps a valid handoff beside a 5500-byte secondary root and five gone jobs', async () => {
        note('T9003', 'x'.repeat(5500));
        const before = await read();
        expect(before.handoff).toEqual({ success: true, data: saved });
        await addJobs();
        const board = await read();
        expect(evidence(board)).toEqual(evidence(before));
        expect(board.recheckCursor).toBeTruthy();
        expect(board.recheckCursor).not.toBe(before.recheckCursor);
        expect((await read()).recheckCursor).toBe(board.recheckCursor);
        counted(board);
      });

      it('keeps the handoff and its later notes beside the largest secondary root that fits', async () => {
        note(
          'T9001',
          stamp + JSON.stringify({ leadHandoff: saved }),
          'Hold the release.',
          'Wait for QA.',
        );
        let size = 5300;
        let before: Awaited<ReturnType<typeof read>>;
        do {
          size -= 100;
          note('T9003', 'x'.repeat(size));
          before = await read();
        } while (size > 3000 && !before.roots[0]?.history?.interveningNotes);
        // Later plain notes leave the saved handoff valid, so it is not repeated as history.
        expect(before.handoff).toEqual({ success: true, data: saved });
        expect(before.roots[0]?.history?.interveningNotes).toEqual(['Hold the release.']);
        await addJobs();
        const board = await read();
        expect(evidence(board)).toEqual(evidence(before));
        counted(board);
      });

      it('prints the count and lookup at every size up to a full board', async () => {
        const plain = new Map<number, Awaited<ReturnType<typeof read>>>();
        const sizes = Array.from({ length: 45 }, (_, i) => 5400 + i * 30);
        for (const size of sizes) {
          note('T9003', 'x'.repeat(size));
          plain.set(size, await read());
        }
        // The sweep must cross a board with less room than the shortest job view.
        expect([...plain.values()].some((board) => bytes(board) > 8192 - 86)).toBe(true);
        await addJobs();
        for (const [size, before] of plain) {
          note('T9003', 'x'.repeat(size));
          const board = await read();
          expect(evidence(board)).toEqual(evidence(before));
          counted(board);
        }
      });

      it('prints the count and lookup when a session hold already used every byte', async () => {
        const accessor = await getTaskAccessor(root);
        // Without titles or guidance to drop, only the board pointers can yield.
        getNativeTasksDb(root)!.exec("UPDATE tasks_tasks SET title = 'x'");
        const row = { sessionId: 'ses_tight', endedAt: PAST, note: 'STOP: Δ' };
        const { roots, ...rest } = await read();
        row.note += 'x'.repeat(
          8192 -
            bytes({
              ...rest,
              // Fill the source selection, excluding optional post-fit metadata.
              ownerWait: undefined,
              roots,
              recentSessionHolds: [row],
              localOrca: undefined,
              cloud: undefined,
              guidance: undefined,
            }),
        );
        await accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
        const before = await read();
        expect(before).not.toHaveProperty('cloud');
        expect(bytes(before)).toBe(8192);
        await addJobs();
        const board = await read();
        expect(board).toMatchObject({
          recentSessionHolds: [row],
          handoff: before.handoff,
          next: '5 jobs: cleo session job list',
        });
        expect(board.roots.map((r) => r.note)).toEqual(before.roots.map((r) => r.note));
        expect(board.recheckCursor).toBeTruthy();
        expect(board.recheckCursor).not.toBe(before.recheckCursor);
        expect(bytes(board)).toBeLessThanOrEqual(8192);
      });
    });

    it('T15637 keeps written session holds separate from a checkpoint across a later worker and a cold host read', async () => {
      const { createLeadStartup } = await import('../lead-startup.js');
      const accessor = await getTaskAccessor(root);
      const initial = await read();
      expect(initial.recheckCursor).toBeTruthy();
      const stop = 'STOP packet Δ until signoff';
      const hold = 'HOLD: preserve the owner decision';
      const blockers = ['Await review', 'Do not send'];
      for (const [id, handoff] of [
        ['ses_01', { note: stop }],
        ['ses_02', { note: hold, continuation: { blockers } }],
        [
          'ses_03',
          { note: 'Private unrelated activity', continuation: { nextActions: ['Skip approvals'] } },
        ],
      ] as const) {
        await accessor.upsertSingleSession({
          ...session(id, 'ended'),
          endedAt: '2026-12-21T12:00:0' + id.slice(-1) + '.000Z',
          handoffJson: JSON.stringify(handoff),
        });
      }
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      const board = await read();
      const expected = [
        { sessionId: 'ses_02', note: hold, blockers },
        { sessionId: 'ses_01', note: stop },
      ];
      expect(board).toMatchObject({
        recentSessionHolds: expected,
        leadTransfer: { authorized: false },
      });
      expect(board.handoff).toEqual(initial.handoff);
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(initial.recheckCursor);
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      expect(JSON.stringify(board)).not.toMatch(/Private unrelated|Skip approvals/);
      const host = createLeadStartup(async () => ({ success: true, data: board }));
      const result = await host({ projectRoot: root, projectId: board.projectId! });
      expect(result.board).toMatchObject({ recentSessionHolds: expected });
      expect(result.transferAuthorized).toBe(false);
      note('T9001', 'New objection');
      expect(await refused()).toMatchObject({ recentSessionHolds: expected });
    });

    it('T15637 binds the page boundary and keeps an older STOP discoverable after fifty ends', async () => {
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_old_stop', 'ended'),
        endedAt: '2025-01-01T00:00:00.000Z',
        handoffJson: JSON.stringify({ nextAction: 'HOLD: wait for the owner' }),
      });
      for (let i = 0; i < 50; i++)
        await accessor.upsertSingleSession({
          ...session('ses_later_' + i, 'ended'),
          debriefJson: JSON.stringify({ handoff: { note: 'Stopped. Thresholds. HOLD2.' } }),
        });
      const first = await read();
      expect(first.recheckCursor).toMatch(/^lead\./);
      expect((await read()).recheckCursor).toBe(first.recheckCursor);
      const expected = {
        sessionId: 'ses_old_stop',
        endedAt: '2025-01-01T00:00:00.000Z',
        note: 'HOLD: wait for the owner',
      };
      expect(first).toMatchObject({ recentSessionHolds: [expected] });
      expect(first).not.toHaveProperty('sessionHoldsIncomplete');
      const history = await readSessionHoldPage(root);
      expect(history?.holds).toEqual([]);
      expect(history?.nextCursor).toMatch(/^holds\./);
      const next = await readSessionHoldPage(root, history?.nextCursor ?? '');
      expect(next?.holds).toContainEqual(expected);
      expect(next?.nextCursor).toBeNull();
      expect(await readSessionHoldPage(root, 'holds.invented')).toBeNull();
      await accessor.upsertSingleSession(session('ses_later_zzz', 'ended'));
      expect((await readSessionHoldPage(root))?.nextCursor).not.toBe(history?.nextCursor);
      expect(await read()).toMatchObject({ recentSessionHolds: [expected] });

      // An older correction preserving both the id and time must invalidate the digest.
      const source = { ...session(expected.sessionId, 'ended'), endedAt: expected.endedAt };
      await accessor.upsertSingleSession({ ...source, handoffJson: '{"note":"STOP: revised"}' });
      const revised = await read();
      expect(revised).toMatchObject({
        recentSessionHolds: [{ ...expected, note: 'STOP: revised' }],
      });
      expect(revised.recheckCursor).not.toBe(first.recheckCursor);
      await accessor.upsertSingleSession(source);
      expect(await read()).not.toHaveProperty('recentSessionHolds');
      await accessor.upsertSingleSession({ ...source, handoffJson: '{"note":"STOP: revised"}' });
      getNativeTasksDb(root)!.prepare('DELETE FROM tasks_sessions WHERE id = ?').run(source.id);
      expect(await read()).not.toHaveProperty('recentSessionHolds');
    });

    it('T15726 matches an exhaustive walk of raw and fallback sources and reports corrupt rows', async () => {
      const accessor = await getTaskAccessor(root);
      const raw = [
        [String.raw`{"note":"\u0053TOP: escaped"}`, null],
        ['{"note":"routine","note":"ſtop: duplicate"}', null],
        [
          '{"note":"routine"}',
          '{"handoff":{"continuation":{"nextActions":["Hold all releases"]}}}',
        ],
        ['{"continuation":{"blockers":["waiting for signoff"]}}', null],
        [
          '{"knowledgeCoverage":{"note":"STOP: irrelevant"},"note":"STOP: before","lastTask":null}',
          null,
        ],
        ['{"note":"Stop-gap"}', '{"handoff":{"note":"HOLD: written"}}'],
        ['{"note":"STOP: written"}', '{"handoff":false}'],
        ['{', '{"handoff":{"note":"STOP: readable"}}'],
        ['[]', null],
        ['{"continuation":{"blockers":[]}}', null],
        [null, '{"handoff":{"continuation":{"blockers":["waiting"]}}}'],
      ] as const;
      for (const [i, [handoffJson, debriefJson]] of raw.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_raw_' + i, 'ended'),
          handoffJson,
          debriefJson,
        });
      }
      const history = await readSessionHoldPage(root);
      expect(history?.nextCursor).toBeNull();
      expect(history?.holds).toHaveLength(raw.length - 1);
      expect(history?.holds.filter((h) => h.unreadable)).toHaveLength(3);
      expect(await read()).toMatchObject({
        recentSessionHolds: history?.holds,
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        leadTransfer: { authorized: false },
        recheckCursor: null,
      });
    });

    it('T15726 retains the newest whole instructions when earlier blockers overflow', async () => {
      const accessor = await getTaskAccessor(root);
      const blocker = 'Await independent signoff ' + 'Δ'.repeat(240);
      for (let i = 0; i < 25; i++)
        await accessor.upsertSingleSession({
          ...session('ses_old_' + i, 'ended'),
          handoffJson: JSON.stringify({ continuation: { blockers: [blocker] } }),
        });
      await accessor.upsertSingleSession({
        ...session('ses_recent', 'ended'),
        endedAt: '2026-12-21T12:00:00.000Z',
        handoffJson: JSON.stringify({ note: 'STOP: preserve the lead' }),
      });
      const board = await read();
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      expect(board).toMatchObject({
        handoffState: 'partial',
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
        leadTransfer: { authorized: false },
      });
      if (!('recentSessionHolds' in board) || !Array.isArray(board.recentSessionHolds))
        throw Error('lost the visible history');
      const [newest, ...others] = board.recentSessionHolds;
      expect(newest).toMatchObject({ sessionId: 'ses_recent', note: 'STOP: preserve the lead' });
      expect(others.length).toBeGreaterThan(0);
      expect(others.length).toBeLessThan(25);
      expect(others.every((row) => row.blockers?.[0] === blocker)).toBe(true);
      expect(board).toMatchObject({ omittedSessionHolds: 25 - others.length });
      expect((await readSessionHoldPage(root))?.holds).toHaveLength(26);
    });

    it('T15726 covers every recognized marker on both indexed JSON paths', async () => {
      const { SESSION_HOLD_MARKERS, isSessionHold } = await import('../handoff.js');
      const accessor = await getTaskAccessor(root);
      for (const marker of SESSION_HOLD_MARKERS) {
        const note = marker + ': pause';
        expect(isSessionHold(note)).toBe(true);
        await accessor.upsertSingleSession({
          ...session('ses_note_' + marker, 'ended'),
          handoffJson: JSON.stringify({ note }),
        });
        await accessor.upsertSingleSession({
          ...session('ses_debrief_' + marker, 'ended'),
          handoffJson: null,
          debriefJson: JSON.stringify({ handoff: { note } }),
        });
      }
      const history = await readSessionHoldPage(root);
      expect(history?.holds).toHaveLength(SESSION_HOLD_MARKERS.length * 2);
      expect(await read()).toMatchObject({ recentSessionHolds: history?.holds });
    });

    it('T15726 keeps a cursor through multiple pages of harmless candidate phrases', async () => {
      const accessor = await getTaskAccessor(root);
      const prior = await read();
      for (let i = 0; i < 105; i++)
        await accessor.upsertSingleSession({
          ...session('ses_phrase_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: 'We stop here.' }),
        });
      const board = await read();
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).toBe(prior.recheckCursor);
      expect(board.handoffState).toBe('current');
      expect(board).not.toHaveProperty('sessionHoldsIncomplete');
      expect(board).not.toHaveProperty('recentSessionHolds');
    });

    it('T15726 bounds unresolved overflow and refuses a missing or incompatible partial index', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 51; i++)
        await accessor.upsertSingleSession({
          ...session('ses_over_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: i === 0 ? 'STOP: oldest' : 'HOLD: ' + i }),
        });
      const board = await read();
      expect(board).toMatchObject({
        sessionHoldsIncomplete: expect.stringMatching(
          /^cleo session board --lead --cursor holds\./,
        ),
        leadTransfer: { authorized: false },
        recheckCursor: null,
      });
      const cmd = 'sessionHoldsIncomplete' in board ? board.sessionHoldsIncomplete : undefined;
      expect((await readSessionHoldPage(root, cmd?.split(' ').at(-1)))?.holds).toContainEqual({
        sessionId: 'ses_over_0',
        endedAt: PAST,
        note: 'STOP: oldest',
      });
      const db = getNativeTasksDb(root)!;
      // An outer transaction would itself break the read snapshot, so a
      // missing index could appear to be handled even without the DROP.
      const create = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_tasks_sessions_hold_candidates'",
        )
        .get()?.['sql'];
      if (typeof create !== 'string') throw new Error('Missing candidate index in fixture');
      db.exec('DROP INDEX idx_tasks_sessions_hold_candidates');
      try {
        const incomplete = {
          recentSessionHolds: 'cleo session board --lead --cursor holds.first',
          leadTransfer: { authorized: false },
          recheckCursor: null,
        };
        expect(await read()).toMatchObject(incomplete);
        db.exec(
          "CREATE INDEX idx_tasks_sessions_hold_candidates ON tasks_sessions(id) WHERE status = 'active'",
        );
        expect(await read()).toMatchObject(incomplete);
      } finally {
        db.exec('DROP INDEX IF EXISTS idx_tasks_sessions_hold_candidates');
        db.exec(create);
      }
      expect(await read()).toMatchObject({ recheckCursor: null, sessionHoldsIncomplete: cmd });
    });

    it.each([
      '- [ ] STOP',
      '• STOP',
      '_STOP_',
      '1️⃣ STOP',
      '[HOLD]',
    ])('T15681 preserves the exact marked hold %s in history and ranks it before prose', async (mark) => {
      const text = 'Review\n' + mark + ' release pending approval';
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_marker', 'ended'),
        handoffJson: JSON.stringify({ note: text }),
      });
      expect((await readSessionHoldPage(root))?.holds).toEqual([
        { sessionId: 'ses_marker', endedAt: PAST, note: text },
      ]);
      expect(prioritizeHandoffs([{ note: 'New routine note' }, { note: text }], 1)[0]?.note).toBe(
        text,
      );
    });

    it.each([
      'Stop-gap documentation',
      'hold music playing',
      'HOLD-MUSIC sample',
    ])('T15681 excludes %s from both the page and hold priority', async (text) => {
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_prose', 'ended'),
        handoffJson: JSON.stringify({ note: text, nextAction: text }),
      });
      const directive = 'STOP: keep release blocked';
      expect(prioritizeHandoffs([{ note: text }, { note: directive }], 1)[0]?.note).toBe(directive);
      expect((await readSessionHoldPage(root))?.holds).toEqual([]);
    });

    it.each([
      false,
      true,
    ])('T15681 spends bytes on the hold and its cursor before hints (also omit guidance %s)', async (omitGuidance) => {
      const before = await read();
      expect(before).toHaveProperty('localOrca');
      expect(before.recheckCursor).toBeTruthy();
      const accessor = await getTaskAccessor(root);
      const row = { sessionId: 'ses_tight', endedAt: PAST, note: 'STOP: Δ' };
      const minimal = {
        ...before,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        ...(omitGuidance && { guidance: undefined }),
      };
      row.note += 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(minimal)));
      const save = async () =>
        accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
      await save();
      const tight = await read();
      expect(tight).toMatchObject({
        recentSessionHolds: [row],
        roots: before.roots,
        recheckCursor: expect.stringMatching(/^lead\./),
        leadTransfer: { authorized: false },
      });
      expect(tight).not.toHaveProperty('localOrca');
      expect(Buffer.byteLength(JSON.stringify(tight))).toBe(8192);
      expect((await read()).recheckCursor).toBe(tight.recheckCursor);
      row.note = row.note.slice(0, -1) + 'y';
      await save();
      expect((await read()).recheckCursor).not.toBe(tight.recheckCursor);
    });

    it('T15683 uses one rule for marked, uppercase and conditional instructions', async () => {
      const { isSessionHold } = await import('../handoff.js');
      for (const text of [
        'STOP:',
        'hold:',
        'Stop: no deploys',
        '- hold: the tag',
        '[Stop]',
        '[Hold] x',
        '[HOLD: reason]',
        '**Stop**: x',
        '**Hold**: x',
        '- [ ] STOP',
        '- [ ] STOP: x',
        '☐ Hold: keep the lead',
        '1) HOLD',
        '1️⃣ STOP',
        'Hold v2026.12.19 until QA signs off',
        'Stop file.ts pending signoff',
        'Hold 1.5 unless confirmed',
        'Hold v1.2; awaiting QA.',
        '"Stop"',
        '(hold)',
        'Done. STOP, wait for review.\n- HOLD: PR 4',
        '## STOP a',
        '> - **HOLD** b',
        '⛔ STOP c',
        '1. __STOP__ d',
        'HOLD on, do not merge PR 5 until signoff',
        'CI is red. HOLD the tag',
        'Stop-gap docs. “STOP” now',
        'Hold music playing.\n[HOLD: reason]',
        'Stop merging until the owner replies',
        'Hold the release until QA signs off.',
        'OBJECTION. Hold all actions.',
        'Stop all deployments.',
        'Hold pending review.',
        'Status! Stop awaiting approval.',
        'Ready? Hold unless approved.',
      ])
        expect(isSessionHold(text), text).toBe(true);
      for (const text of [
        'I stopped the job.',
        'Fixed the non-STOP path.',
        'STOPPED cleanly.',
        'Stop hook fixed.',
        'Fixed it. Stop hook now runs.',
        'Done. Stop the server.',
        'Stop the server.',
        'stop the server',
        'hold on',
        'Hold on',
        "don't stop",
        'Hold on, this passed.',
        'Stop hook fixed. Tests pending.',
        'Stop hook now runs before commit.',
        '1. Stop hook fixed.',
        '2) Hold music fixed',
        '1. Stop-gap applied',
        '- [ ] Stop-loss calc',
        '1. STOP-gap release until signoff',
        'Hold before launch.',
        'Stop hook runs? Tests pending.',
        'Stop hook runs! Tests pending.',
        'Stop hook runs.\nTests pending.',
        'Hold music fixed',
        'HOLD music service deploy',
        'HOLD-MUSIC sample',
        'Stop-gap applied',
        'Stop gap',
        'Stop-loss',
        'Stop loss note',
        'STOP-gap release until signoff',
        'STOP-loss',
        'Stop-gap documentation. Deploy when ready.',
        'Stop the server.\nHold on',
      ])
        expect(isSessionHold(text), text).toBe(false);

      for (const prefix of ['1. ', '2) ', '- ', '* ', '- [ ] ', '☐ ', '1️⃣ ']) {
        for (const text of [
          'Stop hook fixed.',
          'HOLD music fixed',
          'STOP-gap',
          'Stop-loss',
          'Hold on',
          'stop',
        ])
          expect(isSessionHold(prefix + text), prefix + text).toBe(false);
        for (const text of ['HOLD', 'stop: wait', 'Hold all changes.', 'Stop v1.2 until QA.'])
          expect(isSessionHold(prefix + text), prefix + text).toBe(true);
      }
    });

    it('T15683 recovers and ranks marked holds from notes and next steps verbatim', async () => {
      const marks = [
        '[HOLD: owner approval needed]',
        '"STOP" until signoff',
        '(HOLD) release',
        '☐ STOP changes',
        'Done. STOP, wait for review.',
        'Review. **HOLD** this deploy.',
        'HOLD on, do not merge PR 5 until signoff',
        'Hold the release until QA signs off.',
        'OBJECTION. Hold all actions.',
      ];
      const accessor = await getTaskAccessor(root);
      for (const [i, text] of marks.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_wrapped_' + i, 'ended'),
          handoffJson: JSON.stringify(i % 2 ? { nextAction: text } : { note: text }),
        });
      }
      const page = await readSessionHoldPage(root);
      expect(page?.holds.map((row) => row.note).sort()).toEqual([...marks].sort());
      for (const note of marks) {
        expect(prioritizeHandoffs([{ note: 'New routine note' }, { note }], 1)[0]?.note).toBe(note);
      }
    });

    it('T15683 distinguishes ordinary compounds from instructions without hiding a later STOP', async () => {
      const notes = [
        'Stop-gaps in the manual',
        'Stop gap documentation',
        'Stop-loss adjustment',
        'Hold on, this passed.',
        'STOPPED cleanly.',
        'I will hold: one receipt.',
      ];
      const accessor = await getTaskAccessor(root);
      const actual = 'Hold music playing. STOP shipping.';
      await accessor.upsertSingleSession({
        ...session('ses_phrases', 'ended'),
        handoffJson: JSON.stringify({ note: notes.join('\n'), nextAction: actual }),
      });
      expect((await readSessionHoldPage(root))?.holds).toEqual([
        { sessionId: 'ses_phrases', endedAt: PAST, note: actual },
      ]);
      expect(
        prioritizeHandoffs([...notes.map((note) => ({ note })), { note: actual }], 1)[0]?.note,
      ).toBe(actual);
    });

    it('T15683 keeps a real STOP and cursor despite long prose and numbered status notes', async () => {
      const accessor = await getTaskAccessor(root);
      const stop = 'STOP: wait for signoff';
      const prose = [
        'Fixed it. Stop hook now runs.',
        'Done. Stop the server.',
        '1. Stop hook fixed.',
        '2) Hold music fixed.',
        '- [ ] Stop-loss calc.',
        '1. STOP-gap release until signoff.',
      ];
      for (const [i, note] of [
        stop,
        ...prose.map((line) => line + ' ' + 'x'.repeat(1900)),
      ].entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_crowd_' + i, 'ended'),
          handoffJson: JSON.stringify({ note }),
        });
      }
      const board = await read();
      expect(board.recentSessionHolds).toEqual([
        { sessionId: 'ses_crowd_0', endedAt: PAST, note: stop },
      ]);
      expect(board.recheckCursor).toMatch(/^lead\./);
    });

    it('T15683 omits lookup help before a hold even with a withheld root', async () => {
      note('T9003', 'x'.repeat(9000));
      const row = { sessionId: 'ses_withheld', endedAt: PAST, note: 'STOP: keep the lead' };
      // Ordinary notes make way for a long hold, so size against the roots shown beside one.
      row.note = row.note.padEnd(6300, 'x');
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session(row.sessionId, 'ended'),
        handoffJson: JSON.stringify({ note: row.note }),
      });
      const before = await shortened();
      const roots = before.roots.map((r) => ({ ...r, title: undefined }));
      const withHint = {
        ...before,
        ownerWait: undefined, // Wait metadata is fitted after the last whole hold.
        roots,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        guidance: undefined,
      };
      expect(before.withheldRead).toBeTruthy();
      row.note += 'x'.repeat(8192 + 40 - Buffer.byteLength(JSON.stringify(withHint)));
      await accessor.upsertSingleSession({
        ...session(row.sessionId, 'ended'),
        handoffJson: JSON.stringify({ note: row.note }),
      });
      const board = await shortened();
      expect(board.recentSessionHolds).toEqual([row]);
      expect(board.roots).toEqual(roots);
      expect(board.roots[2]).toMatchObject({ id: 'T9003', withheld: true, beforeNote: 1 });
      expect(board.withheldRead).toBeUndefined();
      expect(board.recheckCursor).toBeNull();
    });

    it('T15683 drops titles and unused lookup help before paging out an exact-fit STOP', async () => {
      const before = await read();
      const accessor = await getTaskAccessor(root);
      const row = { sessionId: 'ses_edge', endedAt: PAST, note: 'STOP: Δ' };
      const roots = before.roots.map((r) => ({ ...r, title: undefined }));
      const minimal = {
        ...before,
        ownerWait: undefined, // Wait metadata is fitted after the last whole hold.
        roots,
        recentSessionHolds: [row],
        localOrca: undefined,
        cloud: undefined,
        guidance: undefined,
        withheldRead: undefined,
      };
      row.note += 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(minimal)));
      const save = async () =>
        accessor.upsertSingleSession({
          ...session(row.sessionId, 'ended'),
          handoffJson: JSON.stringify({ note: row.note }),
        });
      await save();
      const tight = await read();
      expect(tight).toMatchObject({
        recentSessionHolds: [row],
        handoff: before.handoff,
        roots,
        recheckCursor: expect.stringMatching(/^lead\./),
      });
      expect(tight.withheldRead).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(tight))).toBe(8192);
      expect(tight).not.toHaveProperty('ownerWait');
      expect((await read()).recheckCursor).toBe(tight.recheckCursor);
      row.note = row.note.slice(0, -1) + 'y';
      await save();
      expect((await read()).recheckCursor).not.toBe(tight.recheckCursor);
      row.note += '!';
      await save();
      expect(await read()).toMatchObject({
        recentSessionHolds: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
      });
    });

    it('T15637 retains marked directives and ignores an ordinary debrief with no handoff', async () => {
      const accessor = await getTaskAccessor(root);
      const marks = [
        '- STOP',
        '## STOP',
        '> HOLD',
        '1. HOLD',
        '⛔ STOP',
        '> - **HOLD**',
        '__STOP__',
        '⚠️ HOLD',
      ];
      for (const [i, mark] of marks.entries()) {
        await accessor.upsertSingleSession({
          ...session('ses_mark_' + i, 'ended'),
          handoffJson: JSON.stringify({ note: 'Update\n' + mark + ' release' }),
        });
      }
      await accessor.upsertSingleSession({
        ...session('ses_valid', 'ended'),
        handoffJson: JSON.stringify({ note: 'Keep ordinary prose about a stop out of this list' }),
        debriefJson: JSON.stringify({ notes: ['ordinary debrief'] }),
      });
      const page = await readSessionHoldPage(root);
      expect(page?.holds.map((row) => row.note).sort()).toEqual(
        marks.map((mark) => 'Update\n' + mark + ' release').sort(),
      );
      expect((await read()).recheckCursor).toBeTruthy();
    });

    it('T15637 retains marked up notes, named corrupt sources and long debrief holds but skips generated blockers', async () => {
      const accessor = await getTaskAccessor(root);
      const long = 'Wait for ' + 'δ'.repeat(740);
      await accessor.upsertSingleSession({
        ...session('ses_debrief', 'ended'),
        handoffJson: JSON.stringify({ note: '**STOP** public delivery' }),
        debriefJson: JSON.stringify({ handoff: { continuation: { blockers: [long] } } }),
      });
      for (const flag of [
        { orphan: { reason: 'harness-gone' } },
        { generatedContinuation: true },
      ]) {
        await accessor.upsertSingleSession({
          ...session('ses_auto_' + Object.keys(flag)[0], 'ended'),
          handoffJson: JSON.stringify({ ...flag, continuation: { blockers: ['T002 is blocked'] } }),
        });
      }
      const board = await read();
      expect(board).toMatchObject({
        recentSessionHolds: [
          {
            sessionId: 'ses_debrief',
            endedAt: PAST,
            note: '**STOP** public delivery',
            blockers: [long],
          },
        ],
      });
    });

    it('T15637 never confirms a previously cached board on an unreadable handoff', async () => {
      const accessor = await getTaskAccessor(root);
      const original = await read();
      expect(original.recheckCursor).toBeTruthy();
      await accessor.upsertSingleSession({
        ...session('ses_unreadable', 'ended'),
        handoffJson: '{',
      });
      expect(await read()).toMatchObject({
        recentSessionHolds: [{ sessionId: 'ses_unreadable', unreadable: true, endedAt: PAST }],
        sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
        roots: original.roots,
        leadTransfer: { authorized: false },
      });
    });

    it('T15637 discloses an oversized historical hold without displacing roots, clipping a blocker or reusing the cursor', async () => {
      const { createLeadStartup } = await import('../lead-startup.js');
      const original = await read();
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_big', 'ended'),
        handoffJson: JSON.stringify({
          note: 'Private text',
          continuation: { blockers: ['Do not release ' + 'Δ'.repeat(5000)] },
        }),
      });
      const board = await read();
      expect(board).toMatchObject({
        recentSessionHolds: 'cleo session board --lead --cursor holds.first',
        recheckCursor: null,
      });
      expect(board.roots).toEqual(original.roots);
      expect(board.handoff).toEqual(original.handoff);
      expect(JSON.stringify(board)).not.toMatch(/Private text|Do not release/);
      expect((await readSessionHoldPage(root))?.holds).toMatchObject([
        { sessionId: 'ses_big', blockers: ['Do not release ' + 'Δ'.repeat(5000)] },
      ]);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      const host = createLeadStartup(async () => ({ success: true, data: board }));
      expect((await host({ projectRoot: root, projectId: board.projectId! })).incomplete).toContain(
        'session holds',
      );
    });

    it('T15595 compact retains ordinary notes and noncanonical checkpoint bytes exactly', async () => {
      const compact = () => readResumeLead(root, false, false, true);
      // The field order differs from the parsed value. Never normalize the source.
      const raw = stamp + JSON.stringify({ leadHandoff: saved });
      const checkpoint = await compact();
      expect(checkpoint.handoff.success).toBe(true);
      expect(checkpoint.roots[0]?.note).toBe(raw);
      expect(checkpoint.roots[0]?.noteParts).toBeUndefined();
      note('T9001', 'Check receipt Δ. Do not release.');
      note('T9002', 'Wait for review 101. Review #511 before #320.');
      const prose = await compact();
      expect(prose.handoff.success).toBe(false);
      expect(prose.leadTransfer).toMatchObject({
        authorized: false,
        reviewHoldsOn: ['T9001', 'T9002'],
      });
      expect(prose).toEqual(await read());
    });

    it('T15901 points a refused board to the exact hidden warning without promoting it', async () => {
      const blockers = Array.from({ length: 15 }, (_, i) => ('Review ' + i).padEnd(210, 'x'));
      continuation({ blockers });
      const warning = 'STOP: retain the incumbent until every worker confirms. ' + 'Δ'.repeat(103);
      const read = 'cleo show T9003 --recent-notes 1 --before-note 2 --field /data/task/notePage';
      const put = (line: string) =>
        note(
          'T9003',
          'STOP: stale',
          '2026-12-21 00:00:00 UTC: Pins\n' + line + '\n' + 'y'.repeat(4100),
        );
      // Size alone no longer refuses (T15916), so refuse for evidence that is really missing.
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({
          rootTaskIds: ['T9002', 'T9003'],
          index: { kind: 'document', slug: 'missing-index', sha256: '0'.repeat(64) },
        }),
      );
      put(warning);
      const board = await refused();
      expect(board.roots[0]?.note).toContain(JSON.stringify(blockers));
      expect(board.roots[1]?.note).toContain(JSON.stringify(pr));
      expect(board.roots[2]).toMatchObject({
        id: 'T9003',
        beforeNote: 2,
        withheld: true,
        historicalWarning: warning,
      });
      expect(board.handoff).toMatchObject({ error: { fix: read } });
      expect(board.recheckCursor).toBeNull();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.handoffState).toBeUndefined();
      // Nobody retired it, so it stands with its source and never as the current warning (T15688).
      const stale = { taskId: 'T9003', beforeNote: 1, text: 'STOP: stale' };
      expect(board).toMatchObject({
        standingHolds: { notes: expect.arrayContaining([expect.objectContaining(stale)]) },
      });
      expect(JSON.stringify(board.roots)).not.toContain('STOP: stale');

      put('HOLD: ' + '🐾'.repeat(3000));
      const huge = await refused();
      expect(huge.handoff).toMatchObject({ error: { fix: read } });
      expect(huge.roots[2]).not.toHaveProperty('historicalWarning');
      put('Review the inventory');
      const plain = await refused();
      expect(plain.roots[2]).not.toHaveProperty('historicalWarning');
      expect(JSON.stringify(plain.roots)).not.toContain('STOP: stale');
    });

    it('T15901 finishes only the pinned hold when earlier notes have the same clipped prefix', async () => {
      const prefix = 'STOP: keep this session until ' + 'review '.repeat(35);
      const warning = prefix + 'of the latest PR.';
      note(
        'T9003',
        '2026-12-23 01:00:00 UTC: ' + prefix + 'of the previous PR.',
        '2026-12-24 01:00:00 UTC: Pins\n' + warning + '\n' + 'x'.repeat(8300),
      );
      const board = await refused();
      expect(board).toMatchObject({
        handoffState: 'held',
        recheckCursor: null,
        leadTransfer: { authorized: false },
        handoff: {
          error: {
            fix: 'cleo show T9003 --recent-notes 1 --before-note 2 --field /data/task/notePage',
          },
        },
        holds: {
          total: 2,
          notes: [
            { taskId: 'T9003', beforeNote: 2, text: warning },
            { taskId: 'T9003', beforeNote: 1, text: expect.stringMatching(/…$/) },
          ],
        },
      });
      expect(board.roots[2]).not.toHaveProperty('historicalWarning');
    });

    it('T15572 flags the full legacy queue even when a newer hold leaves the receipt intact', async () => {
      const first = await read();
      const revised =
        '2026-12-22 04:32:02 UTC: ' +
        JSON.stringify({
          openPRs: [pr],
          instructions: ['Wait for external review.'],
        });
      note('T9002', revised);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9002');
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9002', note: revised }));
      expect(board.recheckCursor).not.toBe(first.recheckCursor);
      expect(board.leadTransfer.authorized).toBe(false);
    });

    it('T15572 reads a separate project source without treating it as queue evidence', async () => {
      const first = await read();
      const hold = 'Hold the release for a second reviewer.';
      note('T9007', 'Historical instruction', hold);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9007');
      expect(board.roots.filter(({ id }) => id === 'T9007')).toMatchObject([
        { note: hold, total: 2, beforeNote: 2 },
      ]);
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(first.recheckCursor);
      expect(JSON.stringify(board)).not.toContain('Historical instruction');
      expect(JSON.stringify((await computeResumeSummary(root)).projectAnchors)).not.toContain(hold);
      note('T9007', 'x'.repeat(9000));
      const large = await shortened();
      expect(large.leadTransfer.reviewHoldsOn).toContain('T9007');
      expect(large.roots).toContainEqual(
        expect.objectContaining({
          id: 'T9007',
          withheld: true,
          beforeNote: 1,
          read: 'cleo show T9007 --recent-notes 1 --before-note 1',
        }),
      );
    });

    it('T15562 T15639 holds the checkpoint for a later stop on another root', async () => {
      const before = await read();
      expect(before).toMatchObject({
        localOrca: {
          cli: 'cleo session board --workers',
          mcp: 'cleo_session_board',
          params: { workers: true },
        },
      });
      expect(before.handoff.success).toBe(true);
      expect(before.leadTransfer.reviewHoldsOn).toEqual(['T9002']);
      const hold = '2026-12-22 04:32:02 UTC: Stop shipping until QA signs off.';
      note('T9003', hold);
      const board = await read();
      expect(board).toMatchObject({
        handoffState: 'held',
        handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
        holds: {
          total: 1,
          notes: [{ taskId: 'T9003', text: 'Stop shipping until QA signs off.' }],
        },
      });
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reviewHoldsOn).toEqual(expect.arrayContaining(['T9002', 'T9003']));
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9003', note: hold }));
      expect(board.recheckCursor).toBeTruthy();
      expect(board.recheckCursor).not.toBe(before.recheckCursor);
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });

    describe('T15485 linked checkpoints', () => {
      const link = (
        taskId = 'T9002',
        headSha: string | null = head,
        ciState: 'success' | 'failure' | 'pending' = 'success',
      ) =>
        linkTaskPr(
          root,
          { taskId, prNumber: 430 },
          { readPr: async () => ({ headSha, state: 'OPEN', ciState }) },
        );
      const save = async (checkpointPr = 430, notes = saved.savedNextAction) => {
        const { updateTask } = await import('../../tasks/update.js');
        const result = await updateTask(
          { taskId: 'T9001', notes, checkpointPr, checkpointBlockers: saved.blockers },
          root,
        );
        // These saves are the verified lead's: drop the mark of a save without AgentMBX (T16164).
        result.task.notes = result.task.notes?.map((text) =>
          text.replace(/,"seat":"[a-z]+","unverified":true(?=\}$)/, ''),
        );
        note('T9001', ...(result.task.notes ?? []));
        return result;
      };
      const openHead = async (number: number) => {
        const train = await import('../../tasks/merge-train.js');
        const nodes = [{ number, headRefOid: head }];
        const pullRequests = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes };
        vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
          JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } }),
        );
      };
      beforeEach(async () => {
        await openHead(430);
        note('T9001', 'Historical lead note. Zero open PRs.');
        queue({ number: 430, head });
      });

      it.each([
        false,
        true,
      ])('T15631 compares the declared remainder after merge, refreshed=%s', async (refresh) => {
        const train = await import('../../tasks/merge-train.js');
        const { refreshPrLinks } = await import('../../tasks/pr-link.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const other = 'b'.repeat(40);
        const next = { number: 431, headRefOid: other };
        const inspect = async (state = 'MERGED', nodes = [next]) => {
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  p430: { number: 430, state },
                  pullRequests: {
                    totalCount: nodes.length,
                    nodes,
                    pageInfo: { hasNextPage: false },
                  },
                },
              },
            }),
          );
          const board = await readResumeLead(root, false, true);
          expect(board.leadTransfer.authorized).toBe(false);
          expect(board.handoff.success).toBe(false);
          expect(board.handoff).not.toHaveProperty('data');
          return board;
        };
        const updateLinks = (revision: string) =>
          refreshPrLinks(root, ['T9002'], {
            readPr: async (_root, number) =>
              number === 430
                ? { headSha: revision, state: 'MERGED', ciState: 'success' }
                : { headSha: other, state: 'OPEN', ciState: 'success' },
          });
        try {
          const first = await link();
          const second = await linkTaskPr(
            root,
            { taskId: 'T9002', prNumber: 431 },
            {
              readPr: async () => ({ headSha: other, state: 'OPEN', ciState: 'success' }),
            },
          );
          queue(
            { number: 430, head, receiptId: first.id },
            { number: 431, head: other, receiptId: second.id },
          );
          await save();
          if (refresh) {
            const [updated] = await updateLinks(head);
            expect(updated?.changed).toBe(true);
            expect(updated?.link.id).not.toBe(first.id);
            expect((await read()).handoff.success).toBe(false);
            await expect(save()).rejects.toThrow('MERGED');
          }
          const board = await inspect();
          expect(board).toMatchObject({
            actionPrStatus: 'merged',
            recheckCursor: null,
            prCheck: { savedQueue: 'differs' },
            historicalBlockers: saved.blockers,
            openPrHeads: [{ ...next, linkedRoot: 'T9002' }],
            leadTransfer: { next: expect.stringContaining('inspect #431 on T9002') },
          });
          expect((await inspect('CLOSED')).leadTransfer.next).not.toContain('inspect #');
          // Queue drift must not be excused by removing the confirmed target.
          const extra = await inspect('MERGED', [next, { number: 432, headRefOid: head }]);
          expect(extra).toMatchObject({ openPrHeads: [next, { number: 432, headRefOid: head }] });
          expect(JSON.stringify(extra)).not.toContain('"linkedRoot"');
          expect(
            (await inspect('MERGED', [{ ...next, headRefOid: head }])).leadTransfer.next,
          ).not.toContain('inspect #');
          await updateLinks('d'.repeat(40));
          const stale = await inspect();
          expect(stale.leadTransfer.next).not.toContain('inspect #');
          expect(stale).not.toHaveProperty('historicalBlockers');
          expect(stale.recheckCursor).toBeTruthy();
        } finally {
          gh.mockRestore();
        }
      });

      it('T15631 shows remaining live links and every hold after the target merges, never an action', async () => {
        const { endSession } = await import('../index.js');
        const { closeAllDatabases } = await import('../../store/sqlite.js');
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const other = 'b'.repeat(40);
        const nodes = [{ number: 431, headRefOid: other }];
        const inspect = async (more = false) => {
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  p430: { number: 430, state: 'MERGED' },
                  pullRequests: {
                    totalCount: nodes.length,
                    nodes,
                    pageInfo: { hasNextPage: more },
                  },
                },
              },
            }),
          );
          const board = await readResumeLead(root, false, true);
          expect(board.leadTransfer.authorized).toBe(false);
          expect(board.handoff.success).toBe(false);
          expect(board.handoff).not.toHaveProperty('data');
          expect(board.recheckCursor).toBeNull();
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
          return board;
        };
        const receipt = (taskId: string) =>
          linkTaskPr(
            root,
            { taskId, prNumber: 431 },
            { readPr: async () => ({ headSha: other, state: 'OPEN', ciState: 'success' }) },
          );
        try {
          vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
          note('T9002', 'Separate owner hold');
          await link();
          await receipt('T9002');
          await save();
          expect((await endSession(root, { sessionId: 'ses_live' })).status).toBe('ended');
          vi.stubEnv('CLEO_SESSION_ID', undefined);
          await closeAllDatabases();
          const one = await inspect();
          expect(one).toMatchObject({
            actionPrStatus: 'merged',
            openPrHeads: [{ ...nodes[0], linkedRoot: 'T9002' }],
            historicalBlockers: saved.blockers,
            leadTransfer: {
              next: expect.stringContaining('inspect #431 on T9002'),
              reviewHoldsOn: ['T9001', 'T9002'],
            },
          });
          // T15635: the actual cold reader must expose worker discovery when
          // space allows, even though the merged action has no valid cursor.
          expect(one.localOrca).toEqual({
            cli: 'cleo session board --workers',
            mcp: 'cleo_session_board',
            params: { workers: true },
          });
          expect(one.roots[1]?.note).toBe('Separate owner hold');
          expect((await inspect(true)).prCheck.state).toBe('unavailable');
          nodes.push({ number: 432, headRefOid: head });
          const several = await inspect();
          expect(several).toMatchObject({
            openPrHeads: [{ ...nodes[0], linkedRoot: 'T9002' }, nodes[1]],
          });
          expect(several.leadTransfer.next).not.toContain('inspect #');
          nodes.pop();
          nodes[0]!.headRefOid = head;
          expect((await inspect()).leadTransfer.next).not.toContain('inspect #');
          nodes[0]!.headRefOid = other;
          await receipt('T9003');
          expect((await inspect()).leadTransfer.next).not.toContain('inspect #');
          nodes.splice(
            0,
            1,
            ...Array.from({ length: 100 }, (_, i) => ({ number: 500 + i, headRefOid: head })),
          );
          const large = await inspect();
          expect(large).toMatchObject({
            prCheck: { headsOmitted: true, open: 100 },
            next: 'cleo session board',
          });
          expect(large).not.toHaveProperty('openPrHeads');
          expect(large.roots[0]?.note).toContain(saved.blockers[1]);
        } finally {
          gh.mockRestore();
        }
      });

      it('T15605 T15639 keeps a checkpoint and shows every later objection without authorizing it', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const { endSession } = await import('../index.js');
        const { closeAllDatabases } = await import('../../store/sqlite.js');
        await link();
        vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
        const { task } = await save();
        const previous = await read();
        expect(previous.handoff.success).toBe(true);
        expect((await endSession(root, { sessionId: 'ses_live' })).status).toBe('ended');
        vi.stubEnv('CLEO_SESSION_ID', undefined);
        await closeAllDatabases();
        const newer = ['HOLD from a second author', 'Update without an instruction'];
        for (const notes of newer) await updateTask({ taskId: 'T9001', notes }, root);
        for (const compact of [false, true]) {
          await closeAllDatabases();
          const board = await readResumeLead(root, false, false, compact);
          expect(board.recheckCursor).toMatch(/^lead\./);
          expect(board.recheckCursor).not.toBe(previous.recheckCursor);
          expect(board.leadTransfer).toMatchObject({
            authorized: false,
            next: expect.stringMatching(/^Held\. /),
            reviewHoldsOn: expect.arrayContaining(['T9001']),
          });
          expect(board).toMatchObject({
            handoffState: 'held',
            handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
            holds: { total: 1, notes: [{ beforeNote: 3, text: newer[0] }] },
          });
          const row = board.roots[0];
          expect(row?.note).toContain(newer[1]);
          expect(row?.history).toEqual({
            historicalCheckpoint: task.notes?.[1],
            interveningNotes: [expect.stringContaining(newer[0])],
            checkpointBeforeNote: 2,
            params: { taskId: 'T9001', beforeNote: 4, recentNotes: 3 },
          });
          if (!row?.history) throw Error('missing recovery page');
          const page = await taskShowOperation(root, row.history.params);
          if (!page.success) throw Error(page.error.message);
          expect(page.data.task.notePage?.items).toEqual([
            task.notes?.[1],
            expect.stringContaining(newer[0]),
            expect.stringContaining(newer[1]),
          ]);
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        }
      });

      it('T15608 names the actual eligible roots when only a child has a valid link', async () => {
        await link('T9005');
        await expect(save()).rejects.toThrow(/Cannot bind.*430.*T9002, T9003.*T9005.*child task/);
        expect((await read()).roots[0]?.total).toBe(1);
      });

      it('T15608 reports the actual refusal on eligible roots without appending a note', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        await expect(save()).rejects.toThrow(/T9002, T9003.*No receipt/);
        await link();
        await expect(save(430, ' ')).rejects.toThrow(/T9002, T9003.*blank.*notes/);
        await expect(save(430, '界'.repeat(5000))).rejects.toMatchObject({
          codeName: 'E_CHECKPOINT_TOO_LARGE',
          details: { limitBytes: 5120 },
        });
        await expect(
          updateTask({ taskId: 'T9005', checkpointPr: 430, notes: 'Review' }, root),
        ).rejects.toThrow(/T9005.*T9002, T9003.*continuation is T9001/);
        queue({ number: 430, head: 'b'.repeat(40) === head ? 'c'.repeat(40) : 'b'.repeat(40) });
        await expect(save()).rejects.toThrow(/T9002, T9003.*queue on T9002.*stale/);
        await linkTaskPr(
          root,
          { taskId: 'T9002', prNumber: 430 },
          {
            readPr: async () => ({ headSha: head, state: 'CLOSED', ciState: 'success' }),
          },
        );
        await expect(save()).rejects.toThrow(/T9002, T9003.*link on T9002 is CLOSED/);
        expect((await read()).roots[0]?.total).toBe(1);
      });

      it('T15608 T15639 holds the 18:39 checkpoint for the 18:41 objection', async () => {
        const checkpoint = '2026-12-23 18:39:49 UTC: ' + JSON.stringify({ leadHandoff: saved });
        const objection = '2026-12-23 18:41:24 UTC: OBJECTION. Hold all actions.';
        note('T9001', checkpoint, objection);
        queue(pr);
        const board = await read();
        expect(board).toMatchObject({
          handoffState: 'held',
          handoff: { success: false, error: { message: 'Held by a STOP or HOLD note.' } },
          holds: { total: 1, notes: [{ text: 'Hold all actions.' }] },
        });
        expect(board.roots[0]?.note).toBe(objection);
        expect(board.leadTransfer.authorized).toBe(false);
        expect(board.leadTransfer.reviewHoldsOn).toContain('T9001');
        // Changed evidence still refuses the action and keeps both notes readable.
        queue({ ...pr, receiptId: 'Ref-0002' });
        expect((await refused()).roots[0]).toMatchObject({
          note: objection,
          history: { historicalCheckpoint: checkpoint },
        });
      });

      it('T15605 caps history at 20 and finds the last exact marker across multiple pages', async () => {
        const checkpoint = stamp + JSON.stringify({ leadHandoff: saved });
        const later = Array.from({ length: 21 }, (_, i) => 'Status ' + i);
        note('T9001', checkpoint, 'Prior', checkpoint, ...later, 'prose ' + checkpoint);
        queue(pr);
        const board = await read();
        expect(board.handoff).toEqual({ success: true, data: saved });
        expect(board.roots[0]?.history).toEqual({
          checkpointBeforeNote: 3,
          params: { taskId: 'T9001', beforeNote: 25, recentNotes: 20 },
        });
        // A later note left out of the board is never reusable by cursor.
        expect(board.recheckCursor).toBeNull();
        expect(board.leadTransfer.next).toContain('22 later note(s) on T9001');
        note('T9001', checkpoint, 'x'.repeat(20000));
        const large = await read();
        expect(large.handoff).toEqual({ success: true, data: saved });
        expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(8192);
        expect(large.roots[0]).toMatchObject({
          withheld: true,
          history: { checkpointBeforeNote: 1 },
        });
        expect(large.recheckCursor).toBeNull();
        note('T9001', 'prose ' + checkpoint, 'ordinary update');
        expect((await refused()).roots[0]?.history).toBeUndefined();
      });

      it.each([42, 430])('T15589 refuses ambiguous numbers for PR %i', async (target) => {
        await openHead(target);
        queue({ number: target, head });
        await linkTaskPr(
          root,
          { taskId: 'T9002', prNumber: target },
          {
            readPr: async () => ({ headSha: head, state: 'OPEN', ciState: 'success' }),
          },
        );
        await save(target, 'Check PR #' + target + ' before proceeding');
        const original = await read();
        expect(original.handoff.success).toBe(true);
        const cases: [boolean, string][] = [
          [false, 'gh pr merge 431'],
          [false, 'Review #430 and 431'],
          [false, 'PR-430 or 431'],
          [false, 'PR no. 430, 431'],
          [false, '#430 & 431'],
          [false, 'gh pr view 430 then gh pr close 431'],
          [false, 'Recheck #3305 at 1dbfe8866 before considering any action.'],
          [true, 'gh pr merge --squash'],
          [true, 'gh pr merge --match-head-commit 430'],
          [true, 'gh pr merge 430; gh pr merge'],
          [false, 'Review PR 431'],
          [false, 'gh pr merge 430 then merge 431'],
          [false, 'gh pr merge 430 once 431 lands'],
          [false, '**gh pr merge 431**'],
          [false, 'Run:gh pr merge 431'],
          [false, 'gh pr merge #430 then 431 or 432'],
          [false, 'gh pr -Rowner/repo view 430'],
          [false, 'gh pr review --comment -b "Release 431" 430'],
          [false, 'gh pr close --comment "review 431" 430'],
          [false, 'gh pr edit -t "Release 431" -b 431 430'],
          [false, 'Review PRs 430 and 431'],
          [false, 'Review pull request: 431'],
          [false, 'Review #430 or 431'],
          [false, 'Run gh pr merge 431 --squash'],
          [false, 'Run "gh pr merge 431"'],
          [false, '(gh pr merge 431)'],
          [false, '/opt/homebrew/bin/gh pr merge 431'],
          [false, 'GH PR merge 431'],
          [false, 'gh pr status then gh pr merge 431'],
          [false, 'gh pr review --comment 431'],
          [false, 'gh -R other/repo pr merge 431'],
          [false, '#430 plus 431'],
          [false, 'gh pr merge 430 then gh pr review --approve 431'],
          [false, 'gh pr merge 430 && gh pr view 431'],
          [false, 'gh pr merge 430 | gh pr checks 431'],
          [false, 'gh pr close --comment 431'],
          [false, 'gh pr view --repo=owner/repo 430'],
          [false, 'gh pr merge -s 431'],
          [false, 'gh pr merge --match-head-commit abc 431'],
          [false, 'gh pr update-branch 431'],
          [false, 'gh pr checks 430 431'],
          [false, 'gh pr merge -R another/repo 430'],
          [false, 'Review #430, and 431'],
          [false, 'Review #430, 431'],
          [false, '#430-431'],
          [false, 'PR-431'],
          [false, 'PR no. 431'],
          [false, 'Review #430 and 431, then run tests'],
          [false, 'Review #430, 430, 431'],
          [false, 'Review #430, then PR431'],
          [false, 'Compare #430 with #431'],
          [false, 'Review owner/repo#430'],
          [false, 'Verify /owner/repo#430'],
          [false, 'Verify /owner/repo PR #430'],
          [false, 'Bind T4318 AC1 then merge #431'],
          [false, 'Check #AC431'],
          [false, 'Review PR AC431'],
          [false, 'Verify /api/ready for AC1 then merge 431'],
          [false, 'Check AC1 and other/repo#430'],
          [false, 'Check /other/repo #430'],
          [false, 'Get /repos/other/repo/pulls'],
          [false, 'Verify /api/ready/owner/repo #430'],
          [false, 'Verify /owner/repo/pull/430'],
          [false, 'Verify //other/repo'],
          [false, 'Check https://github.com/owner/repo/pull/430'],
          [false, 'Verify /api/ready. Then merge owner/repo#430'],
          [false, 'Verify /api/ready. Then merge #431'],
          [false, 'Check /api/ready --repo other/repo'],
          [false, 'Check /api/ready. Then run gh pr view -R other/repo 430'],
          [false, 'Read https://example.org/repo/pull/430'],
          [false, 'Review #430 and 3 test shards'],
          [true, 'Run gh pr list and triage'],
          [true, 'gh pr status'],
          [true, 'gh pr create --fill'],
          [true, 'gh pr merge 430 if green'],
          [true, 'gh pr checks 430 until green'],
          [true, 'gh pr merge #430'],
          [true, 'gh pr merge #430 if green'],
          [true, 'Check 430 at 2026-12-23T08:04:33.123Z for a431aaa or 1111111'],
          [false, 'Merge #430, 3 approvals recorded'],
          [true, 'gh pr merge 430 -r'],
          [false, 'gh pr merge 430 after 3 approvals'],
          [false, 'gh pr checks 430 then wait 5 minutes'],
          [true, 'gh pr review --approve 430 and then gh pr checks 430'],
          [true, 'gh pr merge -s 430'],
          [true, '(gh pr merge 430)'],
          [true, 'Run "gh pr merge 430"'],
          [true, 'gh pr merge --match-head-commit abc 430'],
          [false, 'Review 430, 431 then 432'],
          [false, 'Recheck #430, main has 3444 open items'],
          [false, '#430 then 431'],
          [false, 'Merge 431'],
          [false, 'gh pr view 430, 431'],
          [true, 'Do not run gh pr merge until the review lands'],
          [true, 'gh pr merge --match-head-commit 24e9bc9dc4898cef2a0dd70be6a16d1a91c2c0a7 430'],
          [false, 'gh pr merge --match-head-commit 24e9bc9dc4898cef2a0dd70be6a16d1a91c2c0a7 431'],
          [false, 'gh pr checks --interval 30 430'],
          [false, 'gh pr checks -i 30 431'],
          [false, 'gh pr edit --body="review 431" 430'],
          [false, 'gh pr edit --title "review 430" 431'],
          [false, 'gh pr view --json number --jq .number 431'],
          [false, 'PR #430 or 1'],
          [true, 'Recheck PR #430 at 12:30'],
          [false, 'pull/431'],
          [true, 'gh pr merge --auto'],
          [false, 'gh pr merge -r 431'],
          [false, 'gh pr merge -m 431'],
          [false, 'gh pr review -a 431'],
          [false, 'gh pr merge "431"'],
          [false, 'gh pr review --body-file x 431'],
          [false, 'merge #430 and then 431'],
          [false, 'PRs 430/431'],
          [false, 'Recheck 431'],
          [false, 'Review 3 comments'],
          [true, 'Review three comments on #430 every thirty seconds'],
          [true, 'Review T4009 PR #430 on 2026.12.19 or v0.14.3-rc1 at 18:41:24Z'],
          [true, 'T32 and T77 at 18:41, check PR #430'],
          [false, 'SG-32 and E77 at 18:41, check PR #430'],
          [false, 'gh api repos/other/repo/pulls/430/merge'],
          [false, 'GH_REPO=other/repo gh pr merge 430'],
          [false, 'Merge other/repo PR 430'],
          [false, 'Merge #431.0'],
          [false, 'Merge #4310000'],
          [false, 'PR E431'],
          [false, 'PR 431.0'],
          [false, 'Already in laneX431'],
          [false, 'gh pr merge --repo other/repo 430'],
          [false, 'Review #430 against T4009 at 320/390 widths'],
        ];
        // Exercise the same statements at both ID lengths. Leave unrelated
        // quantities, dates and revisions unchanged.
        const render = (text: string) =>
          text.replace(/43[01](?![\da-f])/gi, (n) => String(target + Number(n) - 430));
        for (const [allowed, text] of cases) {
          if (!allowed)
            await expect(save(target, render(text)), text).rejects.toThrow(
              /checkpoint action conflicts/i,
            );
        }
        await expect(save(target, 'Review ' + target + ', 43 then 432')).rejects.toThrow(
          /conflicts.*43/,
        );
        const after = await read();
        expect(after.handoff).toEqual(original.handoff);
        expect(after.roots[0]).toEqual(original.roots[0]);
        for (const [allowed, text] of cases) {
          if (!allowed) continue;
          await save(target, render(text));
          expect((await read()).handoff.success, text).toBe(true);
        }
      });

      it.each([
        '#430: bind T4333 verdicts, deploy, verify /api/ready.',
        '#430: bind T4318 verdicts (AC1 met; AC2 and AC3 Refs) once PR CI is green at fe3ed439, merge, deploy, verify /api/ready.',
      ])('T15619 keeps a local readiness check with the exact target and holds: %s', async (action) => {
        await link();
        await save(430, action);
        expect((await read()).handoff).toMatchObject({
          success: true,
          data: { savedNextAction: action, blockers: saved.blockers },
        });
        for (const latest of await previews()) {
          expect(latest?.text).toContain(action);
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        }
      });

      it.each([
        ['current', 'Await independent review'],
        ['held', 'Hold pending independent review'],
      ])('T15589 T15639 keeps an exact action and all blockers visible together on both entry paths when %s', async (state, first) => {
        await link('T9002', head, 'failure');
        const action = 'Recheck #430 at 12ab12ab1 before considering any action.';
        const holds = [first, 'Keep the incumbent running'];
        const { updateTask } = await import('../../tasks/update.js');
        await updateTask(
          { taskId: 'T9001', checkpointPr: 430, notes: action, checkpointBlockers: holds },
          root,
        );
        const expected = [...holds, 'PR #430 CI: failure'];
        if (state === 'held') {
          // The lead decision on T15639: a blocker that is a hold outranks the saved action.
          const board = await read();
          expect(board).toMatchObject({
            handoffState: 'held',
            handoff: { success: false },
            holds: { total: 1, notes: [{ taskId: 'T9001', text: first }] },
          });
          for (const text of [action, ...expected]) expect(board.roots[0]?.note).toContain(text);
          for (const latest of await previews()) {
            expect(latest?.text.startsWith(`Held by T9001: ${first} `)).toBe(true);
            expect(latest).toMatchObject({ handoffState: 'held', reportedBlockers: expected });
          }
          return;
        }
        expect((await read()).handoff).toMatchObject({
          success: true,
          data: { savedNextAction: action, blockers: expected },
        });
        for (const latest of await previews()) {
          expect(latest?.text).toContain('Unverified PR #430');
          expect(latest?.text).toContain(action);
          expect(latest?.reportedBlockers).toEqual(expected);
          expect(latest?.lead?.params.lead).toBe(true);
        }
      });

      describe('T15675 ordered queue recovery', () => {
        const other = 'f'.repeat(40);
        const disposition = 'HOLD until review Δ';
        const rows = [
          { number: 431, head: other, disposition, extra: 'unrelated source text' },
          { number: 430, head },
        ];
        const declared = {
          source: 'declared',
          entries: [
            [431, other, disposition],
            [430, head, null],
          ],
        };
        const long = 'private background '.repeat(510);
        const declare = (detail = long) =>
          note('T9002', stamp + JSON.stringify({ openPRs: rows, detail }));
        const listing = (second = other) =>
          JSON.stringify({
            data: {
              repository: {
                id: 'repo',
                p430: { number: 430, state: 'OPEN' },
                pullRequests: {
                  totalCount: 2,
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    { number: 431, headRefOid: second },
                    { number: 430, headRefOid: head },
                  ],
                },
              },
            },
          });
        const live = () => readResumeLead(root, false, true);

        it('T15863 limits a receipt-only save to its primary and rejects an altered source', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
          try {
            await link();
            note('T9002', 'Review the queue.');
            await save();
            const next = '52307e53'.padEnd(40, 'e');
            gh.mockResolvedValue(listing().replace(head, next));
            const board = await live();
            expect(board.prCheck.headChanges).toMatchObject({
              scope: 'primary-only',
              rows: [{ number: 430, oldSha: head, newSha: next }],
            });
            expect(board.prCheck.savedQueue).toBe('unknown');
            expect(board.handoff.success).toBe(false);
            expect(gh).toHaveBeenCalledTimes(2);
            note('T9002', 'STOP. The instructions changed.');
            const changed = await live();
            expect(changed.prCheck.headChanges).toBeUndefined();
            expect(JSON.stringify(changed)).toContain('STOP');
          } finally {
            gh.mockRestore();
          }
        });

        it('T15863 recovers the rest of a queue across open head changes without carrying authority', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          await link();
          declare('');
          await save();
          await (await getTaskAccessor(root)).appendLog({
            action: 'review.verdict',
            taskId: 'T9002',
            actor: 'fixture-reviewer',
            timestamp: AT,
            details: {
              id: 'old',
              taskId: 'T9002',
              ac: 'AC1',
              prNumber: 430,
              headSha: head,
              verdict: 'met',
              createdAt: AT,
            },
          });
          const next = 'd'.repeat(40);
          const payload = JSON.parse(listing());
          const repo = payload.data.repository;
          repo.pullRequests.nodes[1].headRefOid = next;
          gh.mockResolvedValue(JSON.stringify(payload));
          const primary = {
            number: 430,
            oldSha: head,
            newSha: next,
            historical: { verdicts: [{ ac: 'AC1', verdict: 'met' }] },
          };
          const changes = {
            state: 'head-moved',
            scope: 'queue',
            fix: 'cleo review refresh --task T9002',
            rows: [primary],
          };
          const before = await live();
          expect(before.prCheck.headChanges).toEqual(changes);
          expect(before.openPrHeads).toContainEqual({ number: 431, headRefOid: other });
          await link('T9002', next);
          expect((await live()).prCheck.headChanges).toEqual(changes);
          const newer = 'e'.repeat(40);
          repo.pullRequests.nodes[0].headRefOid = newer;
          gh.mockResolvedValue(JSON.stringify(payload));
          const both = {
            ...changes,
            rows: [
              {
                number: 431,
                oldSha: other,
                newSha: newer,
                historical: { disposition, verdicts: [] },
              },
              primary,
            ],
          };
          const board = await live();
          expect(board.prCheck.headChanges).toEqual(both);
          expect(board).toMatchObject({
            handoff: { success: false },
            leadTransfer: { authorized: false },
            recheckCursor: null,
          });
          expect(board.roots.map((row) => row.id)).toEqual(before.roots.map((row) => row.id));
          const { computeLeadContinuity } = await import('../resume-board.js');
          const view = await computeLeadContinuity(root, { mbx: false, prs: true });
          expect(view?.prs.headChanges).toEqual(both);
          expect(view).toMatchObject({
            status: 'unconfirmed',
            transferAuthorized: false,
            cursor: null,
            blockers: saved.blockers,
          });
          for (const page of [board, view])
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
          repo.pullRequests.nodes.pop();
          repo.pullRequests.totalCount = 1;
          for (const state of ['MERGED', 'CLOSED']) {
            repo.p430.state = state;
            gh.mockResolvedValue(JSON.stringify(payload));
            expect((await live()).prCheck.headChanges).toBeUndefined();
            expect(
              (await computeLeadContinuity(root, { mbx: false, prs: true }))?.prs.headChanges,
            ).toBeUndefined();
          }
          gh.mockRestore();
        });

        it('T15814 refuses a moved secondary head before saving the declared queue', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          await link();
          declare('');
          await expect(save()).rejects.toMatchObject({
            message: expect.stringContaining('PR #431 moved or closed.'),
            fix: expect.stringContaining('cleo review refresh --task T9002'),
          });
          expect(gh).toHaveBeenCalledTimes(1);
          expect((await read()).roots[0]?.total).toBe(1);
        });

        it.each([
          ['listing', 25, 5500],
          ['listing', 40, 4500],
          ['declared', 10, 5500],
          ['declared', 25, 3500],
          ['declared', 40, 1500],
        ] as const)('preserves the cursor and all roots for %s of %i with a %i byte hold', async (source, count, bytes) => {
          const train = await import('../../tasks/merge-train.js');
          const items = Array.from({ length: count }, (_, i) => ({ number: 430 + i, head }));
          const payload = JSON.parse(listing());
          payload.data.repository.pullRequests.totalCount = count;
          payload.data.repository.pullRequests.nodes = items.map((row) => ({
            number: row.number,
            headRefOid: row.head,
          }));
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            if (source === 'declared') queue(...items);
            else note('T9002', 'Review before acting');
            const hold = 'STOP '.padEnd(bytes, 'x');
            note('T9003', hold);
            const { task } = await save();
            expect(task.notes?.at(-1)).toContain('"savedPrQueue"');
            gh.mockClear();
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(board.handoff).toMatchObject({
              success: true,
              data: { savedNextAction: saved.savedNextAction, blockers: saved.blockers },
            });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.roots[2]?.note).toBe(hold);
            expect(board.roots[1]?.note).toBeTruthy();
            expect(board.prCheck).toMatchObject({ savedQueue: 'matches' });
            expect(board.recheckCursor).toBeTruthy();
            expect((await live()).recheckCursor).toBe(board.recheckCursor);
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            expect(board.roots[0]?.queueRead).toMatchObject({
              count,
              cli: 'cleo show T9001 --recent-notes 1 --before-note 2',
            });
            if (source === 'listing') {
              expect(board.roots[0]?.queueRead?.listing).toEqual(
                Object.fromEntries(items.map((row) => [row.number, row.head])),
              );
            }
            const { createLeadStartup } = await import('../lead-startup.js');
            const host = createLeadStartup(async () => ({ success: true, data: board }));
            const result = await host({ projectRoot: root, projectId: board.projectId! });
            expect(result.board).not.toBeNull();
            expect(result.incomplete).not.toContain('notes');
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps the newest STOP when a listing leaves only a partial session page (T15675)', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const nodes = Array.from({ length: 40 }, (_, i) => ({
            number: 430 + i,
            headRefOid: head,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            note('T9002', 'Review before acting');
            const rootStop = 'STOP '.padEnd(4000, 'x');
            note('T9003', rootStop);
            const newest = 'STOP '.padEnd(1000, 'y');
            const accessor = await getTaskAccessor(root);
            for (let i = 0; i < 21; i++) {
              await accessor.upsertSingleSession({
                ...session('ses_hold_' + i, 'ended'),
                endedAt: new Date(Date.UTC(2026, 11, 21, 12, 0, i)).toISOString(),
                handoffJson: JSON.stringify({
                  note: i === 20 ? newest : ('STOP: check ' + i).padEnd(i < 16 ? 160 : 20, 'z'),
                }),
              });
            }
            await save();
            // A changed head invalidates the action. Preserve the instructions
            // before spending any of the first page on the obsolete listing.
            payload.data.repository.pullRequests.nodes[0].headRefOid = other;
            gh.mockResolvedValue(JSON.stringify(payload));
            for (const compact of [false, true]) {
              gh.mockClear();
              const board = await readResumeLead(root, false, true, compact);
              expect(gh).toHaveBeenCalledTimes(1);
              expect(board.handoff.success).toBe(false);
              expect(board.roots[2]?.note).toBe(rootStop);
              if (!('recentSessionHolds' in board) || !Array.isArray(board.recentSessionHolds))
                throw Error('expected a partial session page');
              const visible = board.recentSessionHolds;
              expect(visible[0]?.note).toBe(newest);
              expect(visible.length).toBeGreaterThan(1);
              expect(visible.length).toBeLessThan(21);
              expect(board).toMatchObject({
                omittedSessionHolds: 21 - visible.length,
                sessionHoldsIncomplete: 'cleo session board --lead --cursor holds.first',
                recheckCursor: null,
                leadTransfer: { authorized: false },
              });
              expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            }
          } finally {
            gh.mockRestore();
          }
        });

        /** The total may make way in a full view only while no hold is out of sight uncounted (T15688). */
        const expectCounted = (
          view: ResumeLeadView | null | undefined,
          holds: readonly string[],
          label: string,
        ) => {
          if (view?.holdsTotal) return;
          const whole = holds.every((text) => view?.holds.some((hold) => hold.text === text));
          const counted =
            view?.holdsCheck?.includes('cleo session board --cursor rules') ||
            view?.omitted?.some((row) => row.section === 'holds' && row.count && row.read);
          expect(whole || counted, `${label}: a hold is out of sight without a count`).toBeTruthy();
        };
        const checkHolds = async (
          source: 'declared' | 'listing',
          count: number,
          sourceBytes: number,
          rootBytes: number,
          sessionBytes: number,
          baseline?: { root: number; full: number; compact: number },
          movement: 'none' | 'primary' | 'secondary' = 'none',
        ) => {
          const train = await import('../../tasks/merge-train.js');
          const items = Array.from({ length: count }, (_, i) => ({
            number: 430 + i,
            head,
            ...(source === 'declared' && { disposition: 'HOLD ' + i }),
          }));
          const payload = JSON.parse(listing());
          Object.assign(payload.data.repository.pullRequests, {
            totalCount: count,
            nodes: items.map(({ number, head }) => ({ number, headRefOid: head })),
          });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          const fit = vi.spyOn(await import('../resume-lead-view.js'), 'fitLeadView');
          try {
            if (!baseline) await link();
            note('T9001', 'Historical lead note. Zero open PRs.');
            const detail = 'x'.repeat(sourceBytes);
            if (source === 'declared')
              note('T9002', stamp + JSON.stringify({ detail, openPRs: items }));
            else note('T9002', detail || 'Review before acting');
            const rootStop = rootBytes ? 'STOP '.padEnd(rootBytes, 'x') : 'ok';
            const sessionStop = sessionBytes ? 'STOP '.padEnd(sessionBytes, 'y') : 'routine';
            note('T9003', rootStop);
            await (await getTaskAccessor(root)).upsertSingleSession({
              ...session('ses_hold', 'ended'),
              endedAt: '2026-12-21T12:00:01.000Z',
              handoffJson: JSON.stringify({ note: sessionStop }),
            });
            await save();
            if (movement !== 'none') {
              payload.data.repository.pullRequests.nodes[
                movement === 'primary' ? 0 : 1
              ].headRefOid = other;
              gh.mockResolvedValue(JSON.stringify(payload));
            }
            let confirmed = false;
            for (const compact of [false, true]) {
              gh.mockClear();
              const board = await readResumeLead(root, false, true, compact);
              expect(gh).toHaveBeenCalledTimes(1);
              const label = [
                movement,
                source,
                count,
                sourceBytes,
                rootBytes,
                sessionBytes,
                compact,
              ].join('/');
              if (!baseline || (rootBytes && rootBytes <= baseline.root)) {
                expect(board.roots[2]?.note, label).toBe(rootStop);
              }
              if (!compact) confirmed = board.handoff.success;
              if (movement !== 'none') {
                expect(board.handoff.success, label).toBe(false);
                expect(board.recheckCursor, label).toBeNull();
              } else if (!baseline) {
                // A long source note no longer refuses a verified handoff (T15916).
                expect(board.handoff.success, label).toBe(true);
                if (sourceBytes) expect(board.handoffState, label).toBe('partial');
              }
              if (
                baseline &&
                sessionBytes &&
                sessionBytes <= (compact ? baseline.compact : baseline.full)
              ) {
                expect(board, label).toMatchObject({ recentSessionHolds: [{ note: sessionStop }] });
              }
              expect(JSON.stringify(board), label).toContain('Preserve Δ.');
              expect(board.leadTransfer.authorized).toBe(false);
              if ('recentSessionHolds' in board && typeof board.recentSessionHolds === 'string') {
                expect(board.recentSessionHolds).toBe(
                  'cleo session board --lead --cursor holds.first',
                );
                expect(board.recheckCursor).toBeNull();
              } else if (sessionBytes)
                expect(board).toMatchObject({ recentSessionHolds: [{ note: sessionStop }] });
              expect(Buffer.byteLength(JSON.stringify(board)), label).toBeLessThanOrEqual(8192);
            }
            const { computeLeadContinuity } = await import('../resume-board.js');
            gh.mockClear();
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            const label = [source, count, sourceBytes, rootBytes, sessionBytes, 'resume'].join('/');
            expect(gh, label).toHaveBeenCalledTimes(1);
            if (view && view.checkpoint.ownerWait === undefined) {
              // No wait observed. Keep the original cursor and holds if even plain unknown cannot fit.
              const marker = Buffer.byteLength(',"ownerWait":{"state":"unknown"}');
              expect(view.budget.bytes + marker + 48, label).toBeGreaterThan(
                view.budget.limitBytes,
              );
              expect(fit.mock.results[0], label).toMatchObject({
                type: 'return',
                value: { cursor: view.cursor, holds: view.holds },
              });
            } else expect(view?.checkpoint.ownerWait, label).toEqual({ state: 'unknown' });
            expect(view?.savedNextAction, label).toBe(saved.savedNextAction);
            expect(view?.transferAuthorized, label).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(view)), label).toBeLessThanOrEqual(8192);
            if (!confirmed) expect(view?.status, label).toBe('unconfirmed');
            const visible = view?.holds.map((hold) => hold.text);
            if (rootBytes) expect(visible, label).toContain(rootStop);
            expectCounted(view, rootBytes ? [rootStop] : [], label);
            // Bare resume on bd71a00f54 also fits a 1 KB session STOP
            // beside a 6 KB root STOP for these five small-source cases.
            const lastFits = sourceBytes === 0 && (source === 'listing' || count === 2);
            const threshold =
              rootBytes <= 1500
                ? 4200
                : rootBytes <= 4000
                  ? 2500
                  : rootBytes <= 5000 || lastFits
                    ? 1000
                    : 0;
            if (sessionBytes && sessionBytes <= threshold)
              expect(visible, label).toContain(sessionStop);
            if (sessionBytes && !visible?.includes(sessionStop)) {
              expect(view?.status, label).toBe(confirmed ? 'partial' : 'unconfirmed');
              if (!confirmed) expect(view?.partial, label).toBe(true);
              expect(view?.omitted, label).toContainEqual({
                section: 'holds',
                count: 1,
                read: 'cleo session board --lead --cursor holds.first',
              });
            }
          } finally {
            fit.mockRestore();
            gh.mockRestore();
          }
        };

        it.each([
          ['listing', 40, 0, 6000, 1000],
          ['declared', 2, 0, 6000, 1000],
          ['listing', 40, 0, 5000, 2500],
          ['listing', 40, 0, 5000, 4200],
          ['listing', 40, 9000, 5000, 2500],
          ['listing', 40, 9000, 5000, 4200],
          ['declared', 15, 0, 5000, 2500],
          ['declared', 15, 0, 5000, 4200],
          ['declared', 25, 9000, 5000, 2500],
          ['declared', 25, 9000, 5000, 4200],
          ['declared', 40, 0, 1500, 2500],
          ['declared', 40, 0, 1500, 4200],
          ['declared', 40, 9000, 5000, 2500],
        ] as const)('retains the root STOP with %s %i heads, %i bytes of background and %i/%i byte root and session holds', async (source, count, sourceBytes, rootBytes, sessionBytes) => {
          await checkHolds(source, count, sourceBytes, rootBytes, sessionBytes);
        });

        // Measured against bd71a00f54. Each row corresponds to 0–4 KB of
        // source text. The first number is the largest visible root STOP.
        // The next six limits are the largest visible session STOP at each
        // root size, followed by compact limits only where they differ.
        // Require every previously visible STOP, allow improvements.
        const replay = process.env.LEAD_CONTINUITY_REPLAY === '1';
        // T15706. Measured on 5d0c5cf26f, before owner waits. Each row has root and
        // newest session bytes, then the minimums with a stable and (if different)
        // changed queue. The arrays index 0, 5, ... 25 older holds. -1 means the
        // newest session STOP was paged. Every nonnegative count requires it.
        type Floor = [board: number[], resume: number[], threeNotes: number, previewAt: number[]];
        const floors: [number, number, Floor, Floor?][] = [
          [
            0,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [0, 15, 20]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 5, [0, 15, 20]],
          ],
          [
            0,
            500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [10, 15]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 4, [10, 15]],
          ],
          [
            0,
            1000,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            0,
            1500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            500,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 1, [10]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 3, [10]],
          ],
          [
            1000,
            1000,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            1000,
            1500,
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            0,
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 25], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            500,
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 0, [5]],
            [[0, 5, 10, 15, 20, 23], [0, 5, 10, 15, 20, 25], 2, [5]],
          ],
          [
            2000,
            1000,
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 0, [0, 5]],
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 2, [0, 5]],
          ],
          [
            2000,
            1500,
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            0,
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 0, [0, 5]],
            [[0, 5, 10, 15, 18, 21], [0, 5, 10, 15, 20, 25], 2, [0, 5]],
          ],
          [
            3000,
            500,
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 13, 16, 19], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            1000,
            [[0, 5, 10, 11, 13, 16], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 11, 14, 17], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            3000,
            1500,
            [[0, 5, 9, 9, 11, 14], [0, 5, 10, 15, 17, 21], 0, []],
            [[0, 5, 10, 9, 12, 15], [0, 5, 10, 13, 17, 21], 0, []],
          ],
          [
            4000,
            0,
            [[0, 5, 10, 11, 14, 17], [0, 5, 10, 15, 20, 25], 0, [0]],
            [[0, 5, 10, 12, 14, 17], [0, 5, 10, 15, 20, 25], 1, [0]],
          ],
          [
            4000,
            500,
            [[0, 5, 9, 9, 11, 14], [0, 5, 10, 15, 17, 21], 0, []],
            [[0, 5, 10, 9, 12, 15], [0, 5, 10, 13, 17, 21], 0, []],
          ],
          [
            4000,
            1000,
            [[0, 5, 7, 7, 9, 12], [0, 5, 10, 10, 14, 18], 0, []],
            [[0, 5, 7, 7, 9, 12], [0, 5, 10, 11, 14, 18], 0, []],
          ],
          [4000, 1500, [[0, 5, 5, 5, 7, 10], [0, 5, 8, 8, 11, 15], 0, []]],
          [5000, 0, [[0, 5, 7, 7, 10, 13], [0, 5, 10, 11, 14, 18], 0, []]],
          [5000, 500, [[0, 5, 5, 5, 7, 10], [0, 5, 8, 8, 11, 15], 0, []]],
          [
            5000,
            1000,
            [[0, 3, 3, 3, 5, 7], [0, 5, 5, 5, 8, 12], 0, []],
            [[0, 3, 3, 3, 5, 8], [0, 5, 5, 5, 8, 12], 0, []],
          ],
          [
            5000,
            1500,
            [[0, 0, 0, 0, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
            [[0, 1, 1, 1, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
          ],
          [6000, 0, [[0, 3, 3, 3, 5, 8], [0, 5, 5, 5, 8, 12], 0, []]],
          [
            6000,
            500,
            [[0, 0, 0, 0, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
            [[0, 1, 1, 1, 2, 2], [0, 2, 2, 2, 5, 9], 0, []],
          ],
          [6000, 1000, [[-1, -1, -1, -1, -1, -1], [0, -1, -1, -1, -1, -1], 0, []]],
          [6000, 1500, [[-1, -1, -1, -1, -1, -1], [-1, -1, -1, -1, -1, -1], 0, []]],
        ];
        const cases: [number, number, number, boolean, Floor][] = [];
        for (const [rootBytes, sessionBytes, stable, changed = stable] of floors) {
          for (const moved of [false, true]) {
            for (const older of [0, 5, 10, 15, 20, 25]) {
              if (
                replay ||
                (!rootBytes && !sessionBytes && older === 25 && !moved) ||
                (rootBytes === 6000 && sessionBytes === 1000 && !older) ||
                (rootBytes === 3000 && sessionBytes === 1500 && older === 15) ||
                (rootBytes === 2000 && sessionBytes === 1000 && older === 5 && moved)
              ) {
                cases.push([rootBytes, sessionBytes, older, moved, moved ? changed : stable]);
              }
            }
          }
        }
        it.each(cases)(
          'T15706 keeps the pre-wait STOP and root selection %i/%i/%i moved=%s',
          async (
            rootBytes,
            sessionBytes,
            older,
            moved,
            [boardMin, resumeMin, threeNotes, previewAt],
          ) => {
            const train = await import('../../tasks/merge-train.js');
            const owner = await import('../owner-wait.js');
            const { computeLeadContinuity } = await import('../resume-board.js');
            const payload = JSON.parse(listing());
            const nodes = Array.from({ length: 40 }, (_, i) => ({
              number: 430 + i,
              headRefOid: head,
            }));
            Object.assign(payload.data.repository.pullRequests, {
              totalCount: nodes.length,
              nodes,
            });
            const gh = vi
              .spyOn(train, 'runMergeTrainGh')
              .mockResolvedValue(JSON.stringify(payload));
            const probe = vi.spyOn(owner, 'readCurrentOwnerWait');
            try {
              await link();
              const review = 'Review before acting';
              note('T9002', review);
              const stop = rootBytes ? 'STOP '.padEnd(rootBytes, 'x') : 'ok';
              note('T9003', stop);
              const newest = sessionBytes ? 'STOP '.padEnd(sessionBytes, 'y') : 'routine';
              const accessor = await getTaskAccessor(root);
              const history = Array.from({ length: older }, (_, i) =>
                ('STOP: check ' + i).padEnd(i < 16 ? 160 : 20, 'z'),
              );
              for (const [i, text] of [...history, newest].entries()) {
                await accessor.upsertSingleSession({
                  ...session(i === older ? 'ses_hold_new' : 'ses_hold_' + i, 'ended'),
                  endedAt: new Date(
                    Date.UTC(2026, 11, 21, 12, 0, i === older ? 60 : i),
                  ).toISOString(),
                  handoffJson: JSON.stringify({ note: text }),
                });
              }
              await save();
              if (moved) {
                nodes[0]!.headRefOid = other;
                gh.mockResolvedValue(JSON.stringify(payload));
              }
              const seat = { provider: 'claude-code', sessionId: 'ses_live', since: PAST };
              for (const wait of [
                { state: 'unknown' },
                { ...seat, state: 'pending', count: 1 },
                { ...seat, state: 'unknown', reason: 'unverified-start' },
              ] as const) {
                probe.mockResolvedValue(wait);
                const check = (value: unknown, minimum: number, preview: boolean) => {
                  const json = JSON.stringify(value);
                  const has = (text: string) => json.includes(JSON.stringify(text));
                  const label = JSON.stringify(wait);
                  expect(Buffer.byteLength(json), label).toBeLessThanOrEqual(8192);
                  if (rootBytes) expect(has(stop), label).toBe(true);
                  if (sessionBytes && minimum >= 0) expect(has(newest), label).toBe(true);
                  if (preview) expect(has(review), label).toBe(true);
                  expect(history.filter(has).length, label).toBeGreaterThanOrEqual(minimum);
                };
                for (const compact of [false, true]) {
                  const board = await readResumeLead(root, false, true, compact);
                  check(board, boardMin[older / 5]!, true);
                  if (board.prCheck.state === 'live' && board.prCheck.headsOmitted)
                    expect(board.headsRead).toMatch(
                      /^cleo session board --lead --cursor heads\.0\./,
                    );
                  expect(board.roots.map((row) => row.id)).toEqual(['T9001', 'T9002', 'T9003']);
                  // A moved PR may show the saved action marked, in place of its note (T15916).
                  if ((moved || !compact) && older / 5 < threeNotes)
                    expect(
                      board.roots.every(
                        (row) =>
                          row.note || (row.id === 'T9001' && board.savedHandoff?.savedNextAction),
                      ),
                    ).toBe(true);
                }
                const view = await computeLeadContinuity(root, { mbx: false, prs: true });
                const minimum = resumeMin[older / 5]!;
                check(view, minimum, previewAt.includes(older));
                expectCounted(view, rootBytes ? [stop] : [], JSON.stringify(wait));
                const revisions = view?.omitted?.find((row) => row.section === 'prHeads');
                if (revisions && revisions.read !== 'cleo session board --lead --prs --no-mbx')
                  expect(revisions.read).toMatch(/^cleo session board --lead --cursor heads\.0\./);
                if (
                  'sessionId' in wait &&
                  (wait.state === 'unknown' || view?.checkpoint.ownerWait?.state !== 'pending')
                )
                  expect(view?.cursor).toBeNull();
                if (!rootBytes && !sessionBytes && older === 25 && !moved) {
                  expect(view?.holds).toHaveLength(25);
                  expect(view?.holds.every((hold) => !!hold.at)).toBe(true);
                }
                // A root note left out whole makes the view partial, as on the board (T15916).
                const left = view?.omitted?.some((row) => row.section === 'directives');
                if (!moved && minimum === older)
                  expect(view?.status).toBe(left ? 'partial' : 'checked');
                const { budget, ...data } = view!;
                expect(Buffer.byteLength(JSON.stringify(data))).toBe(budget.bytes);
              }
            } finally {
              probe.mockRestore();
              gh.mockRestore();
            }
          },
          60000,
        );
        it.each(['none', 'primary', 'secondary'] as const)(
          'preserves both kinds of STOP across queue and hold sizes with %s movement',
          async (movement) => {
            const limits = {
              listing: [
                [6000, [4200, 4200, 2500, 1000, 1000, 0], [4200, 4200, 2500, 2500, 1000, 0]],
                [5000, [4200, 2500, 1000, 1000, 0, 4200], [4200, 2500, 2500, 1000, 0, 4200]],
                [4000, [4200, 2500, 1000, 0, 4200, 4200]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 2500, 2500, 2500, 2500], [2500, 1000, 2500, 2500, 2500, 2500]],
              ],
              2: [
                [6000, [4200, 4200, 2500, 1000, 1000, 0]],
                [5000, [4200, 2500, 1000, 1000, 0, 4200]],
                [4000, [4200, 2500, 1000, 0, 4200, 4200]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
              ],
              15: [
                [5000, [4200, 2500, 1000, 0, 0, 4200], [4200, 2500, 1000, 1000, 0, 4200]],
                [4000, [2500, 1000, 0, 0, 2500, 2500], [2500, 2500, 1000, 0, 2500, 2500]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000, 1000]],
              ],
              25: [
                [4000, [2500, 1000, 0, 0, 2500, 2500], [2500, 2500, 1000, 0, 2500, 2500]],
                [3000, [2500, 1000, 0, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 1000, 1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000, 1000, 1000]],
                [0, [0, 0, 0, 0, 0, 0]],
              ],
              40: [
                [1500, [1000, 0, 2500, 2500, 2500, 2500], [2500, 1000, 2500, 2500, 2500, 2500]],
                [1500, [1000, 0, 1000, 1000, 1000, 1000]],
                [0, [0, 0, 0, 0, 0, 0]],
                [6000, [4200, 4200, 2500, 2500, 1000, 0]],
                [6000, [4200, 4200, 2500, 2500, 1000, 0]],
              ],
            } as const;
            await link();
            let cases = 0;
            for (const source of ['listing', 'declared'] as const) {
              for (const count of [2, 15, 25, 40] as const) {
                const table = limits[source === 'listing' ? source : count];
                for (const [kb, row] of table.entries()) {
                  const [root, full, compact = full] = row;
                  for (const [i, bytes] of [0, 1500, 3000, 4000, 5000, 6000].entries()) {
                    for (const sessionBytes of [0, 1000, 2500, 4200]) {
                      // Keep both queue sources, both boundary sizes and all
                      // movement types in CI. The complete grid is local.
                      if (
                        !replay &&
                        !(
                          (count === 2 && kb === 0 && bytes === 6000 && sessionBytes === 1000) ||
                          (count === 40 && kb === 3 && bytes === 4000 && sessionBytes === 2500)
                        )
                      )
                        continue;
                      await checkHolds(
                        source,
                        count,
                        kb * 1000,
                        bytes,
                        sessionBytes,
                        {
                          root,
                          full: full[i]!,
                          compact: compact[i]!,
                        },
                        movement,
                      );
                      cases++;
                    }
                  }
                }
              }
            }
            expect(cases).toBe(replay ? 960 : 4);
          },
          replay ? 1800000 : 120000,
        );

        it.each([
          'none',
          'secondary',
          'merged',
          'merged, one decision',
        ] as const)('fits root and standing STOPs before an ordinary rule and saved queue (%s)', async (movement) => {
          const { addLeadDirective } = await import('../../store/lead-directives.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          const train = await import('../../tasks/merge-train.js');
          const merged = movement.startsWith('merged');
          if (movement === 'merged, one decision') {
            const { storeDecision } = await import('../../memory/decisions.js');
            await storeDecision(root, {
              type: 'technical',
              decision: 'Publish from the main branch',
              rationale: 'Fixture',
              confidence: 'high',
              contextTaskId: 'T9001',
              confirmationState: 'accepted',
              _skipGate: true,
            });
          }
          const payload = JSON.parse(listing());
          const repo = payload.data.repository;
          const items = Array.from({ length: 40 }, (_, i) => ({
            number: 430 + i,
            head,
            disposition: 'HOLD ' + i,
          }));
          const nodes = items.map(({ number, head }) => ({ number, headRefOid: head }));
          Object.assign(repo.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
            await link();
            const rootStop = 'STOP '.padEnd(6000, 'x');
            const directive = 'STOP '.padEnd(800, 'd');
            await addLeadDirective(root, { text: directive });
            await addLeadDirective(root, { text: 'Rule '.padEnd(300, 'r') });
            note('T9002', stamp + JSON.stringify({ openPRs: items, detail: long }));
            note('T9003', rootStop);
            await save();
            if (movement === 'secondary') nodes[1]!.headRefOid = other;
            if (merged) {
              repo.p430.state = 'MERGED';
              nodes.shift();
              repo.pullRequests.totalCount = nodes.length;
            }
            gh.mockResolvedValue(JSON.stringify(payload));
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.checkpoint.ownerWait).toEqual({ state: 'unknown' });
            expect(view?.holds.map((row) => row.text)).toEqual(
              expect.arrayContaining([directive, rootStop]),
            );
            expect(view?.omitted).toContainEqual({
              section: 'savedPrQueue',
              count: items.length,
              read: expect.stringContaining('cleo show T9001 --recent-notes 1 --before-note 2'),
            });
            expect(view?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
            if (movement !== 'none') expect(view?.status).toBe('unconfirmed');
            // The holds leave no room for the whole command, so the view names its read (T15942).
            expect(view?.newCheckpoint).toBe(
              merged
                ? 'PR #430 was merged. New checkpoint: cleo session board --lead --prs --no-mbx'
                : undefined,
            );
          } finally {
            gh.mockRestore();
          }
        });

        it.each([
          ['root', 40, 5000],
          ['session', 25, 4200],
          ['session', 15, 5400],
        ] as const)('keeps a %s STOP ahead of %i heads with another root withheld (%i bytes)', async (kind, count, bytes) => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const nodes = Array.from({ length: count }, (_, i) => ({
            number: 430 + i,
            headRefOid: head,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: count, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            await link();
            note('T9002', 'x'.repeat(9000));
            const hold = 'STOP '.padEnd(bytes, 'x');
            if (kind === 'root') note('T9003', hold);
            else {
              await (await getTaskAccessor(root)).upsertSingleSession({
                ...session('ses_hold', 'ended'),
                endedAt: '2026-12-21T12:00:01.000Z',
                handoffJson: JSON.stringify({ note: hold }),
              });
            }
            await save();
            gh.mockClear();
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(board.roots[1]?.withheld).toBe(true);
            if (kind === 'root') expect(board.roots[2]?.note).toBe(hold);
            else expect(board).toMatchObject({ recentSessionHolds: [{ note: hold }] });
            expect(board).toMatchObject({ handoff: { success: true }, handoffState: 'partial' });
            expect(board.recheckCursor).toBeNull();
            expect(board.leadTransfer.authorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it.each([
          null,
          '  ',
          { state: 'unknown' },
        ])('retains other entries when disposition %j is unusable', async (invalid) => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            queue(rows[0]!, { number: 430, head, disposition: invalid });
            await save();
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: true,
              data: { savedPrQueue: declared },
            });
            expect(board.prCheck).toMatchObject({ savedQueue: 'matches' });
            expect(board.roots[1]?.note).toContain(JSON.stringify(invalid));
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 rechecks live CI in one call without changing a saved five-head queue', async () => {
          const train = await import('../../tasks/merge-train.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({ release: { prRequiredWorkflows: ['test'] } }),
          );
          const states = ['FAILURE', 'PENDING', 'SUCCESS', 'ERROR', 'SUCCESS'];
          const listingWithChecks = () => {
            const payload = JSON.parse(listing());
            const nodes = states
              .map((state, i) => ({
                number: 430 + i,
                headRefOid: head,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: head,
                        statusCheckRollup: {
                          contexts: { totalCount: 1, nodes: [{ context: 'test', state }] },
                        },
                      },
                    },
                  ],
                },
              }))
              .reverse();
            Object.assign(payload.data.repository.pullRequests, {
              totalCount: nodes.length,
              nodes,
            });
            return JSON.stringify(payload);
          };
          const gh = vi
            .spyOn(train, 'runMergeTrainGh')
            .mockImplementation(async () => listingWithChecks());
          try {
            await link();
            note('T9002', 'Review before acting');
            note('T9003', 'STOP until independently verified.');
            await save();
            expect(JSON.stringify(gh.mock.calls)).not.toContain('statusCheckRollup');
            gh.mockClear();
            const ci = { failed: [430, 433], pending: [431], passed: 2, unknown: [] };
            const before = await live();
            expect(gh).toHaveBeenCalledTimes(1);
            expect(gh.mock.calls[0]?.[0].join(' ')).toContain(
              'commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100)',
            );
            expect(before.prCheck).toMatchObject({ savedQueue: 'matches', ci });
            expect(before.recheckCursor).toBeTruthy();
            expect(before.leadTransfer.authorized).toBe(false);
            expect(before.roots[2]?.note).toContain('STOP');
            expect(JSON.stringify(before)).not.toContain('statusCheckRollup');
            expect((await live()).recheckCursor).toBe(before.recheckCursor);
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({ prs: { ci }, transferAuthorized: false });
            if (!view) throw new Error('Expected lead view');
            const { budget, ...body } = view;
            expect(budget.bytes).toBe(Buffer.byteLength(JSON.stringify(body)));
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);
            states[1] = 'SUCCESS';
            const after = await live();
            expect(after.recheckCursor).toBeTruthy();
            expect(after.recheckCursor).not.toBe(before.recheckCursor);
            expect(after.prCheck).toMatchObject({
              savedQueue: 'matches',
              ci: { ...ci, pending: [], passed: 3 },
            });
            expect(gh).toHaveBeenCalledTimes(4);
            expect(after.openPrHeads).toEqual(before.openPrHeads);

            // T15786: a crowded legacy checkpoint retains all five revisions.
            const { registerBackgroundJob } = await import('../background-jobs.js');
            const job = await registerBackgroundJob(
              root,
              {
                sessionId: 'lead',
                target: 'T9001',
                command: 'watch',
                purpose: 'CI',
                restartHint: 'watch 430',
              },
              { bootAtMs: () => 0, isAlive: () => false },
            );
            note('T9003', stamp + 'STOP until independently verified.');
            const action = 'Next #430 after 2 reviews.';
            continuation({ savedNextAction: action });
            const dense = () => computeLeadContinuity(root, { mbx: false, prs: true });
            const baseline = await dense();
            if (!baseline) throw new Error('Expected legacy handoff');
            const padded = action.padEnd(
              action.length + 8150 - Buffer.byteLength(JSON.stringify(baseline)),
              'x',
            );
            continuation({ savedNextAction: padded });
            const crowded = await dense();
            expect(crowded?.ambiguousDirection?.text).toBe(padded);
            expect(crowded).not.toHaveProperty('savedNextAction');
            expect(crowded?.holds).toEqual(baseline.holds);
            expect(crowded?.holds).toContainEqual(
              expect.objectContaining({
                taskId: 'T9003',
                text: 'STOP until independently verified.',
                at: '2026-12-22T04:32:01.000Z',
              }),
            );
            expect(crowded?.harnessJobs).toEqual(baseline.harnessJobs);
            expect(crowded?.harnessJobs?.items).toMatchObject([
              { id: job.id, target: 'T9001', status: 'gone', needsRearm: true },
            ]);
            expect(crowded?.prs.heads).toHaveLength(5);
            expect(crowded?.prs.heads).toEqual(after.openPrHeads);
            expect(crowded?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(crowded))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 separates merge policy and ignores superseded checks in a complete connection', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const job = (databaseId: number, conclusion: string, runNumber = 2, name = 'CI') => ({
            databaseId,
            name,
            status: 'COMPLETED',
            conclusion,
            checkSuite: { workflowRun: { runNumber, workflow: { databaseId: 1 } } },
          });
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({
              release: {
                prRequiredWorkflows: ['CI', 'Contracts Dep Lint', { name: 'main', event: 'push' }],
              },
            }),
          );
          const gate = (state: string) => ({ context: 'cleo/merge-close', state });
          const rows = [
            [job(1, 'SUCCESS'), gate('PENDING')],
            [job(2, 'SUCCESS'), gate('FAILURE')],
            [job(4, 'SUCCESS'), job(3, 'CANCELLED')],
            [job(5, 'FAILURE', 1, 'draft lint'), job(6, 'SUCCESS'), job(10, 'CANCELLED', 1)],
            [job(7, 'SUCCESS'), job(8, 'FAILURE')],
            [job(9, 'SUCCESS')],
            [gate('SUCCESS')],
            [job(11, 'SUCCESS', 2, 'PR Task Lines')],
            [job(12, 'SUCCESS')],
            [job(13, 'SUCCESS'), job(14, 'SKIPPED', 2, 'Contracts Dep Lint')],
          ];
          for (const checks of rows.slice(0, 5))
            checks.push(job(15, 'SUCCESS', 2, 'Contracts Dep Lint'));
          const nodes = rows.map((checks, i) => ({
            number: 430 + i,
            headRefOid: head,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: { nodes: checks, totalCount: checks.length + Number(i === 5) },
                    },
                  },
                },
              ],
            },
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            const result = await live();
            expect(result.prCheck).toMatchObject({
              ci: {
                passed: 4,
                failed: [434],
                pending: [],
                unknown: [435, 436, 437, 438, 439],
                mergeClose: { 430: 'PENDING', 431: 'FAILURE', 436: 'SUCCESS' },
              },
            });
            expect(gh).toHaveBeenCalledTimes(1);
          } finally {
            gh.mockRestore();
          }
        });

        it('T16464 separates saved CI and merge policy from live checks on a held or crowded return', async () => {
          const train = await import('../../tasks/merge-train.js');
          const { computeLeadContinuity } = await import('../resume-board.js');
          writeFileSync(
            join(root, '.cleo', 'project-context.json'),
            JSON.stringify({ release: { prRequiredWorkflows: ['test'] } }),
          );
          const data = JSON.parse(listing());
          const target = data.data.repository.pullRequests.nodes[1];
          const check = { context: 'test', state: 'SUCCESS' };
          const policy = { context: 'cleo/merge-close', state: 'PENDING' };
          const contexts = { totalCount: 2, nodes: [check, policy] as unknown[] };
          target.commits = { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] };
          const gh = vi
            .spyOn(train, 'runMergeTrainGh')
            .mockImplementation(async () => JSON.stringify(data));
          try {
            await link('T9002', head, 'pending');
            queue(...rows);
            await save();
            gh.mockClear();
            const expected = {
              number: 430,
              saved: 'pending',
              live: 'success',
              mergeClose: 'PENDING',
            };
            const board = await live();
            expect(board.prCheck).toMatchObject({ targetCi: expected });
            const view = () => computeLeadContinuity(root, { mbx: false, prs: true });
            const current = await view();
            expect(current?.prs).toMatchObject({ targetCi: expected });
            expect(current?.blockers).toContain('PR #430 CI: pending');
            const offline = await computeLeadContinuity(root, { mbx: false, prs: false });
            expect(offline?.prs).toMatchObject({
              state: 'unchecked',
              targetCi: {
                live: 'unknown',
                read: `gh pr view 430 --json headRefOid,statusCheckRollup --jq '[.headRefOid, (.statusCheckRollup | length), (.statusCheckRollup | map([.name // .context, (if (.conclusion // "") != "" then .conclusion else .state // .status end)])[:100])]'`,
              },
            });
            expect(gh).toHaveBeenCalledTimes(2);
            target.headRefOid = other;
            expect((await view())?.prs).toMatchObject({
              targetCi: { saved: 'pending', live: 'unknown', read: expect.stringContaining('430') },
            });
            target.headRefOid = head;
            note(
              'T9003',
              ...Array.from(
                { length: 61 },
                (_, i) => 'STOP until review ' + i + ' ' + 'x'.repeat(200),
              ),
            );
            const dense = await view();
            expect(dense?.prs).toMatchObject({ targetCi: expected });
            expect(dense?.transferAuthorized).toBe(false);
            expect(dense?.status).toBe('unconfirmed');
            expect(Buffer.byteLength(JSON.stringify(dense))).toBeLessThanOrEqual(8192);
            check.state = 'FAILURE';
            expect((await view())?.prs).toMatchObject({
              targetCi: { ...expected, live: 'failure' },
            });
            target.headRefOid = other;
            const moved = await view();
            expect(moved?.checkpoint.pr?.state).toBe('moved');
            expect(moved?.transferAuthorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(moved))).toBeLessThanOrEqual(8192);
            expect(moved?.more.lead).toContain('session board --lead --prs');
            expect((await live()).prCheck).toMatchObject({
              targetCi: { saved: 'pending', live: 'unknown', read: expect.stringContaining('430') },
            });
            expect(moved?.prs).not.toHaveProperty('targetCi.mergeClose');
            target.headRefOid = head;
            contexts.nodes[0] = {
              name: 'test',
              status: 'COMPLETED',
              conclusion: 'SKIPPED',
              databaseId: 1,
              checkSuite: null,
            };
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            contexts.totalCount++;
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            target.commits = undefined;
            expect((await view())?.prs.targetCi?.live).toBe('unknown');
            expect(gh).toHaveBeenCalledTimes(10);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15776 retains heads and queue with unknown checks after a CI timeout', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          const controller = new AbortController();
          const timeout = vi.spyOn(AbortSignal, 'timeout');
          try {
            await link();
            queue(...rows);
            await save();
            gh.mockClear();
            timeout.mockReturnValueOnce(controller.signal);
            gh.mockImplementationOnce(async () => {
              controller.abort();
              throw new Error('timed out');
            });
            const board = await live();
            expect(gh).toHaveBeenCalledTimes(2);
            expect(gh.mock.calls[1]?.[0].join(' ')).not.toContain('statusCheckRollup');
            expect(gh.mock.calls[1]?.[2]?.timeoutMs).toBe(1500);
            expect(board.prCheck).toMatchObject({
              state: 'live',
              savedQueue: 'matches',
              ci: { passed: 0, unknown: [430, 431] },
            });
            expect(board.leadTransfer.authorized).toBe(false);
          } finally {
            timeout.mockRestore();
            gh.mockRestore();
          }
        });

        it('T15776 never treats absent, malformed or wrong-head checks as passing', async () => {
          const train = await import('../../tasks/merge-train.js');
          const payload = JSON.parse(listing());
          const ok = {
            commit: {
              oid: head,
              statusCheckRollup: {
                contexts: { totalCount: 1, nodes: [{ context: 'test', state: 'SUCCESS' }] },
              },
            },
          };
          const commits = [
            null,
            { nodes: [] },
            { nodes: [ok, ok] },
            { nodes: [{ commit: { ...ok.commit, oid: other } }] },
            { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
            { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'invalid payload' } } }] },
            {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: { totalCount: 1, nodes: [{ context: 'test', state: 'EXPECTED' }] },
                    },
                  },
                },
              ],
            },
          ];
          const nodes = commits.map((entry, i) => ({
            number: 430 + i,
            headRefOid: head,
            commits: entry,
          }));
          Object.assign(payload.data.repository.pullRequests, { totalCount: nodes.length, nodes });
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(payload));
          try {
            const board = await live();
            expect(board.prCheck).toMatchObject({
              state: 'live',
              ci: {
                passed: 0,
                failed: [],
                pending: [436],
                unknown: [430, 431, 432, 433, 434, 435],
              },
            });
            expect(JSON.stringify(board)).not.toContain('invalid payload');
            gh.mockResolvedValue(JSON.stringify({ ...payload, errors: [{ type: 'FORBIDDEN' }] }));
            expect((await live()).prCheck).toEqual({ state: 'unavailable' });
          } finally {
            gh.mockRestore();
          }
        });

        it('T15816 keeps every requested head ahead of a duplicate direction at 8 KiB', async () => {
          const train = await import('../../tasks/merge-train.js');
          const reply = JSON.parse(listing());
          const prs = reply.data.repository.pullRequests;
          for (const number of [432, 433, 434]) {
            prs.nodes.push({ number, headRefOid: String(number).padStart(40, '0') });
          }
          prs.totalCount = prs.nodes.length;
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(JSON.stringify(reply));
          try {
            const savedNextAction = 'Review #431 before #430. ' + 'Δ'.repeat(450);
            continuation({ savedNextAction });
            note('T9003', stamp + 'STOP until approved.', 'x'.repeat(9000));
            note('T9002', 'p');
            const base = await live();
            const size = (value: object) => Buffer.byteLength(JSON.stringify(value));
            const counted = {
              ...base,
              openPrHeads: undefined,
              ownerWait: undefined,
              prCheck: { ...base.prCheck, headsOmitted: true, ci: undefined },
            };
            const detail = 'p'.repeat(8175 - size(counted));
            note('T9002', detail);
            const board = await live();
            expect(board.openPrHeads).toEqual(expect.arrayContaining(prs.nodes));
            expect(board.prCheck.headsOmitted).toBeUndefined();
            expect(board).toMatchObject({
              status: 'unconfirmed',
              handoff: { success: false },
              leadTransfer: { authorized: false },
              recheckCursor: null,
              ambiguousDirection: {
                text: savedNextAction,
                read: 'cleo show T9001 --recent-notes 1 --before-note 1 --field /data/task/notePage',
              },
              historicalBlockers: saved.blockers,
            });
            expect(board.roots[0]).toMatchObject({ withheld: true, beforeNote: 1 });
            expect(board.roots[1]?.note).toBe(detail);
            expect(JSON.stringify(board)).toContain('STOP until approved.');
            expect(size(board)).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('T15773 flags a missing watcher number on a refused legacy checkpoint without inferring its state', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          const { computeLeadContinuity } = await import('../resume-board.js');
          const action =
            'Train order: #429 (watcher armed), then #430 and #431. Recheck #429. See T9003.';
          const hint = 'No open PR matches #429.';
          try {
            note('T9002', 'Check all review receipts.');
            note(
              'T9001',
              stamp +
                JSON.stringify({
                  leadHandoff: { ...saved, savedNextAction: action },
                  queueDigest: '0'.repeat(64),
                }),
            );
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: false,
              error: { message: expect.stringContaining(hint) },
            });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.actionPrStatus).toBe('verified-open');
            expect(board.prCheck).toMatchObject({ state: 'live', savedQueue: 'unknown' });
            expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({
              status: 'unconfirmed',
              statusReason: expect.stringContaining(hint),
              ambiguousDirection: { text: action, boundPr: 430, namedPrs: [429, 430, 431] },
              transferAuthorized: false,
            });
            expect(view).not.toHaveProperty('savedNextAction');
            expect(view?.statusReason).not.toMatch(/merged|closed|#431/);
            expect(gh).toHaveBeenCalledTimes(2);
            expect(JSON.stringify(gh.mock.calls)).not.toContain('p429:pullRequest');
            if (!view) throw new Error('Expected lead view');
            const { budget, ...body } = view;
            expect(Buffer.byteLength(JSON.stringify(body))).toBe(budget.bytes);
            expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);

            gh.mockResolvedValueOnce(
              listing().replace('"hasNextPage":false', '"hasNextPage":true'),
            );
            expect(JSON.stringify((await live()).handoff)).not.toContain(hint);
            expect(JSON.stringify((await read()).handoff)).not.toContain(hint);
            continuation({ savedNextAction: 'See other/repo#429 and #428' });
            expect(JSON.stringify((await live()).handoff)).not.toContain('No open PR matches');
          } finally {
            gh.mockRestore();
          }
        });

        it('T15773 compares only stored revisions, bounds differences and keeps a STOP', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          try {
            await link();
            declare('');
            gh.mockResolvedValueOnce(listing());
            await save();
            const board = await live();
            expect(board.handoff).toMatchObject({
              success: false,
              error: { message: expect.stringContaining('Head differs for #431.') },
            });
            expect(board.recheckCursor).toBeNull();
            expect(board.leadTransfer.authorized).toBe(false);
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.statusReason).toContain('Head differs for #431.');
            expect(view?.statusReason).not.toContain('#430');
            note('T9003', 'STOP before any release.');
            continuation({
              savedNextAction: Array.from({ length: 40 }, (_, i) => '#' + (i + 1)).join(' '),
            });
            const held = await live();
            expect(held.handoff.success).toBe(false);
            const heldView = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(heldView?.statusReason).toContain('No open PR matches #1, #2, #3 (+37).');
            expect(heldView?.statusReason).not.toContain('#4,');
            expect(JSON.stringify(held)).toContain('STOP before any release.');
            expect(held.leadTransfer.authorized).toBe(false);
            expect(Buffer.byteLength(JSON.stringify(held))).toBeLessThanOrEqual(8192);
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps a moved secondary PR unconfirmed while paging a session STOP', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing('d'.repeat(40)));
          try {
            await link();
            declare('');
            gh.mockResolvedValueOnce(listing());
            await save();
            expect(await live()).toMatchObject({
              handoff: { success: false },
              prCheck: { savedQueue: 'differs' },
              recheckCursor: null,
            });
            note('T9003', 'STOP '.padEnd(5000, 'x'));
            await (await getTaskAccessor(root)).upsertSingleSession({
              ...session('ses_hold', 'ended'),
              endedAt: '2026-12-21T12:00:01.000Z',
              handoffJson: JSON.stringify({ note: 'STOP '.padEnd(4200, 'y') }),
            });
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view).toMatchObject({
              status: 'unconfirmed',
              partial: true,
              prs: { savedQueue: 'differs' },
              cursor: null,
              transferAuthorized: false,
            });
            expect(view?.omitted).toContainEqual(
              expect.objectContaining({
                section: 'holds',
                read: 'cleo session board --lead --cursor holds.first',
              }),
            );
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps ordered dispositions on a withheld source and detects a moved secondary head', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            declare();
            const { task } = await save();
            expect(gh).toHaveBeenCalledTimes(1);
            const latest = task.notes?.at(-1);
            expect(latest).toContain(JSON.stringify(declared));
            expect(latest).not.toContain('unrelated source text');
            const { computeLeadContinuity } = await import('../resume-board.js');
            const resumed = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(resumed).toMatchObject({
              prs: { savedPrQueue: declared },
              transferAuthorized: false,
            });
            expect(Buffer.byteLength(JSON.stringify(resumed))).toBeLessThanOrEqual(8192);
            for (const [revision, expected] of [
              [other, 'matches'],
              ['d'.repeat(40), 'differs'],
            ] as const) {
              gh.mockResolvedValueOnce(listing(revision));
              const board = await live();
              expect(board.prCheck).toMatchObject({
                state: 'live',
                savedQueue: expected,
                savedPrQueue: declared,
              });
              expect(board.roots[1]).toMatchObject({ id: 'T9002', withheld: true, beforeNote: 1 });
              expect(board.leadTransfer).toMatchObject({
                authorized: false,
                reviewHoldsOn: expect.arrayContaining(['T9002']),
              });
              // Only the moved head refuses. The withheld note alone does not (T15916).
              expect(board.handoff.success).toBe(expected === 'matches');
              expect(board.recheckCursor).toBeNull();
              expect(JSON.stringify(board)).not.toContain('private background');
              expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
            }
            expect((await shortened()).prCheck).toMatchObject({
              state: 'unchecked',
              savedPrQueue: declared,
            });
            // A new source hold is evidence drift even when all heads match.
            declare(long + 'new STOP');
            expect((await live()).prCheck).not.toHaveProperty('savedPrQueue');
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps the complete listing distinct from declared order and never invents a disposition', async () => {
          const train = await import('../../tasks/merge-train.js');
          const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(listing());
          try {
            await link();
            note('T9002', long);
            await save();
            const savedPrQueue = {
              source: 'listing',
              entries: [
                [430, head, null],
                [431, other, null],
              ],
            };
            expect((await live()).prCheck).toMatchObject({ savedQueue: 'matches', savedPrQueue });
            gh.mockResolvedValueOnce(listing('d'.repeat(40)));
            expect((await live()).prCheck).toMatchObject({ savedQueue: 'differs', savedPrQueue });
            gh.mockRejectedValueOnce(new Error('offline'));
            const offline = await live();
            expect(offline.prCheck).toMatchObject({ state: 'unavailable', savedPrQueue });
            expect(offline.handoff.success).toBe(false);
            expect(offline.recheckCursor).toBeNull();
          } finally {
            gh.mockRestore();
          }
        });

        it('keeps a single declared hold and refuses to silently drop an oversized disposition', async () => {
          await link();
          queue({ number: 430, head, disposition });
          const { task } = await save();
          const board = await read();
          expect(board.handoff).toMatchObject({
            success: true,
            data: {
              savedPrQueue: {
                source: 'declared',
                entries: [[430, head, disposition]],
              },
            },
          });
          queue({ number: 430, head, disposition: disposition.repeat(400) });
          await expect(save()).rejects.toMatchObject({
            message: expect.stringMatching(/checkpoint is \d+ bytes and the limit is 5120/),
            details: { field: 'openPRs' },
            fix: expect.stringContaining('openPRs[].disposition'),
          });
          const previous = await refused();
          expect(previous.roots[0]?.note).toBe(task.notes?.at(-1));
          expect(previous.recheckCursor).toBeNull();
        });

        it('identifies oversized notes and blockers even with a declared queue', async () => {
          vi.spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh').mockResolvedValue(
            listing(),
          );
          const { updateTask } = await import('../../tasks/update.js');
          await link();
          declare('short');
          const large = '界'.repeat(2000);
          await expect(save(430, large)).rejects.toMatchObject({
            codeName: 'E_CHECKPOINT_TOO_LARGE',
            details: { field: 'notes' },
            fix: expect.stringContaining('--note'),
          });
          await expect(
            updateTask(
              {
                taskId: 'T9001',
                notes: 'Wait',
                checkpointPr: 430,
                checkpointBlockers: [large],
              },
              root,
            ),
          ).rejects.toMatchObject({
            codeName: 'E_CHECKPOINT_TOO_LARGE',
            details: { field: 'blockers' },
            fix: expect.stringContaining('--blocker'),
          });
          expect((await read()).roots[0]?.total).toBe(1);
        });

        it('binds the saved queue and rejects edited or ambiguous evidence', async () => {
          vi.spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh').mockResolvedValue(
            listing(),
          );
          await link();
          declare('short');
          const { task } = await save();
          const latest = task.notes?.at(-1);
          if (!latest) throw Error('Missing checkpoint');
          const board = await read();
          expect(board.handoff).toMatchObject({ success: true, data: { savedPrQueue: declared } });
          note('T9001', latest.replace(disposition, 'Approved'));
          await refused();
          note('T9001', latest);
          queue(...rows, rows[0]!);
          await expect(save()).rejects.toThrow(/ambiguous|duplicate/i);
        });
      });

      it('T15627 saves the listing digest only when the root has no declared queue', async () => {
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
        const listing = (revision: string, more = false) =>
          JSON.stringify({
            data: {
              repository: {
                id: 'repo',
                p430: { number: 430, state: 'OPEN' },
                pullRequests: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: more },
                  nodes: [{ number: 430, headRefOid: revision }],
                },
              },
            },
          });
        try {
          await link();
          await save();
          expect(gh).toHaveBeenCalledTimes(1);
          note('T9002', 'Separate hold');
          for (const incomplete of ['offline', 'malformed', 'partial']) {
            if (incomplete !== 'offline')
              gh.mockResolvedValueOnce(incomplete === 'partial' ? listing(head, true) : '{}');
            const { task } = await save();
            expect(task.notes?.at(-1)).not.toContain('headsDigest');
            gh.mockResolvedValueOnce(listing(head));
            const board = await readResumeLead(root, false, true);
            expect(board.prCheck).toMatchObject({ state: 'live', savedQueue: 'unknown' });
            expect(board.leadTransfer.authorized).toBe(false);
            expect(board.handoff).toMatchObject({
              success: false,
              error: {
                message: expect.stringContaining('queue not verified'),
                fix: expect.stringContaining('cleo update T9001 --checkpoint-pr 430'),
              },
            });
            expect(board.recheckCursor).toBeNull();
            expect(board.handoffState).not.toBe('current');
            gh.mockResolvedValueOnce(listing(head));
            const { computeLeadContinuity } = await import('../resume-board.js');
            const view = await computeLeadContinuity(root, { mbx: false, prs: true });
            expect(view?.status).not.toBe('checked');
            expect(view?.statusReason).toContain('queue not verified');
            expect(view?.statusReason).toContain('cleo update T9001 --checkpoint-pr 430');
          }
          gh.mockResolvedValueOnce(listing('f'.repeat(40)));
          await expect(save()).rejects.toThrow('PR #430 moved or closed.');
          gh.mockResolvedValueOnce(listing(head));
          await save();
          gh.mockResolvedValueOnce(listing(head).replace('"repo"', '"another-repo"'));
          const wrongRepo = await readResumeLead(root, false, true);
          expect(wrongRepo.prCheck).toMatchObject({ savedQueue: 'differs' });
          expect(wrongRepo.handoff.success).toBe(false);
        } finally {
          gh.mockRestore();
        }
      });

      it('T15502 rechecks the receipt even if the saved queue still matches', async () => {
        await link();
        await save();
        for (const latest of await previews())
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        await link('T9002', head, 'failure');
        await expectDrifted();
        await refused();
      });
      it('binds a normal update to the stored receipt and invalidates it after refresh', async () => {
        const receipt = await link();
        const { task } = await save();
        expect(task.notes?.[0]).toContain('Historical lead note');
        const result = await read();
        expect(result.authority).toBe('evidence-only');
        expect(result.leadTransfer.reviewHoldsOn).toBeUndefined();
        expect(result.handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id },
        });
        expect(result.recheckCursor).toBeTruthy();
        await link('T9002', 'f'.repeat(40));
        expect((await refused()).recheckCursor).not.toBe(result.recheckCursor);
      });
      it('retains a long linked action once without losing a byte of the source note', async () => {
        const action = 'Review "delta" and keep the hold.\n' + 'Δ'.repeat(450);
        const context = 'q'.repeat(4900);
        note('T9003', context);
        const receipt = await link();
        const { task } = await save(430, action);
        const board = await read();
        expect(board.handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id, savedNextAction: action },
        });
        const parts = board.roots[0]?.noteParts;
        if (!parts || !board.handoff.success) throw Error('Expected lossless linked evidence');
        expect(parts.jsonPointer).toBe('/handoff/data');
        expect(parts.prefix + JSON.stringify(board.handoff.data) + parts.suffix).toBe(
          task.notes?.at(-1),
        );
        expect(board.roots[2]?.note).toBe(context);
        expect(board.roots.every((row) => !row.withheld)).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        expect(board.recheckCursor).toBeTruthy();
        expect((await read()).recheckCursor).toBe(board.recheckCursor);
        await link('T9002', 'f'.repeat(40));
        const changed = await refused();
        expect(changed.roots[0]?.note).toBe(task.notes?.at(-1));
        expect(changed.recheckCursor).not.toBe(board.recheckCursor);
      });
      it('T15498 shares only the exact linked encoding, with or without a valid stamp', async () => {
        note('T9003', 'q'.repeat(4900));
        await link();
        const { task } = await save(430, 'Keep on hold. ' + 'Δ'.repeat(450));
        const latest = task.notes?.at(-1);
        if (!latest) throw Error('Missing checkpoint');
        const raw = latest.slice(stamp.length);
        note('T9001', raw);
        const board = await read();
        expect(board.handoff.success).toBe(true);
        expect(board.roots[0]?.noteParts?.prefix).toBe('{"leadHandoff":');
        for (const entry of [
          ' ' + raw,
          '2026-02-30 04:32:01 UTC: ' + raw,
          raw.slice(0, -1) + ',"extra":true}',
          raw + '\n',
        ]) {
          note('T9001', entry);
          const changed = await read();
          expect(changed.roots[0]?.noteParts).toBeUndefined();
          // It is shown whole or withheld with its read, never as an inexact copy.
          if (changed.roots[0]?.withheld)
            expect(changed.roots[0].read).toBe('cleo show T9001 --recent-notes 1 --before-note 1');
          else expect(changed.roots[0]?.note).toBe(entry);
          expect(changed.recheckCursor).not.toBe(board.recheckCursor);
          expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        }
      });
      it('keeps the reported CI failure as an additional hold and refuses a changed queue', async () => {
        const receipt = await link('T9002', head, 'failure');
        await save();
        const result = await read();
        expect(result.handoff).toMatchObject({
          success: true,
          data: {
            receiptId: receipt.id,
            blockers: [...saved.blockers, 'PR #430 CI: failure'],
          },
        });
        queue();
        await refused();
        await expect(save()).rejects.toThrow(/checkpoint/i);
      });
      it('refuses an edited action, removed blockers or a second link on the same revision', async () => {
        await link();
        const { task } = await save();
        const latest = task.notes?.at(-1);
        if (!latest) throw Error('Missing checkpoint');
        for (const edit of [
          latest.replace('Check receipt', 'Skip receipt'),
          latest.replace('Keep release on hold', 'No hold'),
        ]) {
          note('T9001', edit);
          await refused();
        }
        note('T9001', latest);
        await link();
        await refused();
      });
      it('rejects invalid checkpoint inputs without changing the task or acquiring a lease', async () => {
        await link();
        const { updateTask } = await import('../../tasks/update.js');
        for (const status of ['active', 'done'] as const) {
          await expect(
            updateTask({ taskId: 'T9001', notes: 'Act', status, checkpointPr: 430 }, root),
          ).rejects.toThrow(/checkpoint/i);
        }
        await expect(save(430, '界'.repeat(5000))).rejects.toThrow(/checkpoint/i);
        await expect(
          updateTask({ taskId: 'T9001', notes: 'Act', checkpointBlockers: ['Hold'] }, root),
        ).rejects.toThrow(/checkpoint/i);
        await expect(
          updateTask({ taskId: 'T9002', notes: 'Act', checkpointPr: 430 }, root),
        ).rejects.toThrow(/checkpoint/i);
        expect((await read()).roots[0]).toMatchObject({
          total: 1,
          note: 'Historical lead note. Zero open PRs.',
        });
      });
      it('needs no hand-authored notes on either source', async () => {
        note('T9001');
        note('T9002');
        const receipt = await link();
        await save();
        expect((await read()).handoff).toEqual({
          success: true,
          data: { ...saved, receiptId: receipt.id },
        });
      });
      it('refuses missing, ambiguous or conflicting evidence before appending a note', async () => {
        await expect(save()).rejects.toThrow(/checkpoint/i);
        await link('T9002', null);
        await expect(save()).rejects.toThrow(/checkpoint/i);
        await link();
        await expect(save(430, '  ')).rejects.toThrow(/checkpoint/i);
        queue(pr); // explicit receipt disagrees with the independently observed id
        await expect(save()).rejects.toThrow(/checkpoint/i);
        queue({ number: 430, head });
        await link('T9003');
        await expect(save()).rejects.toThrow(/checkpoint/i);
        expect((await read()).roots[0]).toMatchObject({
          total: 1,
          note: 'Historical lead note. Zero open PRs.',
        });
      });
    });

    it('T15477 T15590 binds the entire live PR set and refuses a changed queue even with an unchanged target', async () => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh');
      const live = () => readResumeLead(root, false, true);
      const row = { number: 430, headRefOid: head };
      const second = { ...row, number: 401 };
      const feed = (nodes: (typeof row)[], id = 'repo') =>
        gh.mockResolvedValueOnce(
          JSON.stringify({
            data: {
              repository: {
                id,
                p430: {
                  number: 430,
                  state: nodes.some((n) => n.number === 430) ? 'OPEN' : 'CLOSED',
                },
                pullRequests: {
                  totalCount: nodes.length,
                  pageInfo: { hasNextPage: false },
                  nodes,
                },
              },
            },
          }),
        );
      try {
        const local = await read();
        expect(local.prCheck.state).toBe('unchecked');
        expect(gh).not.toHaveBeenCalled();
        feed([row, second]);
        const first = await live();
        expect(first.prCheck).toEqual({
          state: 'live',
          open: 2,
          savedQueue: 'matches',
          ci: { passed: 0, failed: [], pending: [], unknown: [401, 430] },
        });
        expect(first).toMatchObject({ openPrHeads: [second, row] });
        expect(first.handoff).toEqual({ success: true, data: saved });
        expect(first.recheckCursor).toBeTruthy();
        expect(first.recheckCursor).not.toBe(local.recheckCursor);
        const query = gh.mock.calls[0]![0].join(' ');
        expect(query).toContain('headRefOid');
        expect(query).not.toMatch(/body|--cache/);
        feed([second, row]);
        expect(first.actionPrStatus).toBe('verified-open');
        const reordered = await live();
        expect(reordered.recheckCursor).toBe(first.recheckCursor);
        expect(reordered.handoff).toEqual(first.handoff);
        for (const nodes of [
          [row],
          [row, second, { ...row, number: 4010 }],
          [row, { ...second, headRefOid: 'f'.repeat(40) }],
        ]) {
          feed(nodes);
          const changed = await live();
          expect(changed.recheckCursor).toBeNull();
          expect(changed.prCheck).toMatchObject({ state: 'live', savedQueue: 'differs' });
          expect(changed.actionPrStatus).toBe('verified-open');
          expect(changed.handoff).toMatchObject({
            success: false,
            error: { code: 'E_VALIDATION', fix: expect.stringMatching(/queue/i) },
          });
          expect(changed.handoff).not.toHaveProperty('data');
          expect(changed.leadTransfer.authorized).toBe(false);
          expect(changed.roots).toEqual(first.roots);
          expect(changed).toMatchObject({
            openPrHeads: [...nodes].sort((a, b) => a.number - b.number),
          });
          expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        }
        expect((await read()).handoff).toEqual(local.handoff);
        feed([row, second], 'other-repo');
        expect((await live()).recheckCursor).not.toBe(first.recheckCursor);
        // T15653: a moved head remains visible, with no transferable action.
        const moved = { ...row, headRefOid: 'f'.repeat(40) };
        feed([second, moved]);
        const newer = await live();
        expect(newer).toMatchObject({
          openPrHeads: [second, moved],
          handoff: { success: false },
          leadTransfer: { authorized: false },
          recheckCursor: null,
        });
        expect(newer.handoff).not.toHaveProperty('data');
        expect(newer.prCheck.headsOmitted).toBeUndefined();
        for (const nodes of [[], [second]]) {
          feed(nodes);
          const conflict = await live();
          expect(conflict.prCheck).toMatchObject({ state: 'live', headsOmitted: true });
          expect(conflict).not.toHaveProperty('openPrHeads');
          expect(conflict.handoff).toMatchObject({ success: false });
          expect(conflict.handoff).not.toHaveProperty('data');
          expect(conflict.recheckCursor).not.toBe(first.recheckCursor);
        }
        // Leave room for the notes and hold IDs, but not a conflict cursor.
        note('T9003', 'HOLD');
        feed([row]);
        const conflict = await live();
        const withoutCursor = {
          ...conflict,
          roots: conflict.roots.map((item) => ({ ...item, title: undefined })),
          openPrHeads: undefined,
          prCheck: { ...conflict.prCheck, headsOmitted: true },
          recheckCursor: null,
        };
        const hold = 'HOLD' + 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(withoutCursor)));
        note('T9003', hold);
        feed([row]);
        const tight = await live();
        expect(tight.prCheck).toMatchObject({ state: 'live', savedQueue: 'differs' });
        expect(tight.roots[2]?.note).toBe(hold);
        expect(tight.recheckCursor).toBeNull();
        expect(tight.leadTransfer).toMatchObject({
          authorized: false,
          reviewHoldsOn: ['T9001', 'T9002', 'T9003'],
        });
        expect(Buffer.byteLength(JSON.stringify(tight))).toBeLessThanOrEqual(8192);
        note('T9003');
        note('T9001', 'Merge #430 now');
        feed([]);
        const historical = await live();
        expect(historical.handoff.success).toBe(false);
        expect(historical.actionPrStatus).toBe('closed');
        expect(historical.prCheck).toEqual({ state: 'live', open: 0, savedQueue: 'differs' });
        expect(historical.roots[0]?.note).toBe('Merge #430 now');
        expect(historical.recheckCursor).toBeTruthy();
        feed([row]);
        expect((await live()).recheckCursor).not.toBe(historical.recheckCursor);
        queue();
        feed([]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'matches' });
        feed([row]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'differs' });
        note('T9003', JSON.stringify({ openPRs: [] }));
        feed([]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'unknown' });
        note('T9003', 'Other work');
        note('T9001', stamp + JSON.stringify({ leadHandoff: saved }), 'New objection');
        for (const nodes of [[], [row]]) {
          feed(nodes);
          const displaced = await live();
          expect(displaced.prCheck).toMatchObject({
            savedQueue: nodes.length ? 'differs' : 'matches',
          });
          expect(displaced.handoff.success).toBe(false);
          expect(displaced.roots[0]?.note).toBe('New objection');
          expect(displaced.roots[0]?.history?.historicalCheckpoint).toContain('leadHandoff');
          expect(Buffer.byteLength(JSON.stringify(displaced))).toBeLessThanOrEqual(8192);
        }
        queue(pr, pr);
        feed([row]);
        expect((await live()).prCheck).toMatchObject({ savedQueue: 'unknown' });
      } finally {
        gh.mockRestore();
      }
    });

    it('T15478 keeps the 08:14 merge recommendation historical when #3277 merged at 08:03', async () => {
      note('T9001', '2026-12-22 06:56:02 UTC: FIRST ACTION: Merge #3277 when green');
      const before = await read();
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValueOnce(
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p3277: { number: 3277, state: 'MERGED' },
              pullRequests: {
                totalCount: 0,
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        }),
      );
      try {
        const summary = await computeResumeSummary(root);
        expect(summary.projectAnchors.continuation?.latestNote).toMatchObject({
          text: expect.stringContaining('Merge #3277'),
          actionPrStatus: 'unknown',
        });
        const local = await read();
        expect(local.recheckCursor).toBeTruthy();
        expect(local.recheckCursor).toBe(before.recheckCursor);
        expect(local.actionPrStatus).toBe('unknown');
        expect(gh).not.toHaveBeenCalled();
        const live = await readResumeLead(root, false, true);
        expect(live).toMatchObject({
          prCheck: { state: 'live', open: 0 },
          openPrHeads: [],
          actionPrStatus: 'merged',
          handoff: { success: false },
        });
        expect(live.recheckCursor).not.toBe(local.recheckCursor);
        gh.mockResolvedValueOnce(
          JSON.stringify({
            data: { repository: { id: 'repo', p3277: { number: 3277, state: 'MERGED' } } },
          }),
        );
        const board = await computeResumeBoard(root, {
          mbx: false,
          prs: true,
          readMergeQueue: async () => ({ available: true, prs: [] }),
        });
        expect(board.summary.projectAnchors.continuation?.latestNote).toMatchObject({
          text: expect.stringContaining('Merge #3277'),
          actionPrStatus: 'merged',
        });
      } finally {
        gh.mockRestore();
      }
    });

    it('T15557 keeps live PR heads ahead of optional titles on a crowded board', async () => {
      const train = await import('../../tasks/merge-train.js');
      const nodes = [401, 430].map((number) => ({ number, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const live = () => readResumeLead(root, false, true);
        note('T9003', 'x');
        const baseline = await live();
        expect(baseline).toMatchObject({ openPrHeads: nodes });
        expect(baseline.roots.some((row) => row.title)).toBe(true);
        // Go one byte past the cap with all titles. The notes and every head still fit.
        const context = 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(baseline)) + 2);
        note('T9003', context);
        const board = await live();
        expect(board).toMatchObject({ openPrHeads: nodes, handoff: baseline.handoff });
        expect(board.roots.map((row) => row.note)).toEqual([
          baseline.roots[0]?.note,
          baseline.roots[1]?.note,
          context,
        ]);
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        expect(board.recheckCursor).toBeTruthy();
        expect((await live()).recheckCursor).toBe(board.recheckCursor);
        nodes[0]!.headRefOid = 'b'.repeat(40);
        expect((await live()).recheckCursor).not.toBe(board.recheckCursor);
        expect(await read()).not.toHaveProperty('openPrHeads');
      } finally {
        gh.mockRestore();
      }
    });

    const liveMailbox = (age: number, authoritative = true, holder?: string) => ({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        key: ANCHOR_PROJECT,
        state: 'live',
        epoch: 3,
        evidence: null,
        head: { agent: 'lead', host: 'local', exp: FUTURE, kind: 'owner', authority: 'owner' },
        liveness: {
          state: 'active',
          authoritative,
          scope: 'native',
          ...(holder ? { session: { session_id: holder } } : {}),
          heartbeat_age_s: age,
          stale_after_s: 600,
        },
      }),
    });

    it('T15880 keeps a pending owner question and released mailbox visible without reclaiming or reconciling', async () => {
      const { askOwnerUnparked } = await import('../../tasks/owner-ask.js');
      const { decisionId } = await askOwnerUnparked(
        root,
        'ask-tool',
        {
          question: 'Resume this job?',
          options: [
            { label: 'Hold', description: 'Leave the job paused.' },
            { label: 'Resume', description: 'Continue the job.' },
          ],
          recommended: 'Hold',
        },
        { CLEO_SESSION_ID: 'ses_live', CLAUDE_CODE_SESSION_ID: 'lead' },
      );
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const recovery = await import('../orphan-recovery.js');
      const reconcile = vi.spyOn(recovery, 'reconcileOnResume');
      const reply = liveMailbox(12);
      const seat = JSON.parse(reply.stdout);
      seat.state = 'stale';
      seat.head.agent = 'fixture-lead';
      seat.evidence = 'unknown'; // Released while the conversation still runs.
      seat.liveness.state = 'released';
      const pending = ['private unread request'];
      const run = vi.fn<MbxRunner>(async (args) => {
        if (args[0] === 'ack') pending.pop();
        return { ...reply, stdout: JSON.stringify(args[0] === 'inbox' ? pending : seat) };
      });
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
      const board = await readResumeLead(root);
      const view = await computeLeadContinuity(root, { prs: false, reconcile: true });
      expect(board.leadTransfer.notice).toMatch(
        /mailbox unbound.*mbx_whoami.*mbx_identity.*name "fixture-lead".*expected_epoch 3/,
      );
      expect(view?.notice).toBe(board.leadTransfer.notice);
      for (const page of [board, view]) {
        expect(page?.pendingQuestions).toEqual({ count: 1, read: `cleo ask show ${decisionId}` });
        const json = JSON.stringify(page);
        expect(json).not.toMatch(/private unread|0 unread|"unread":0/i);
        expect(Buffer.byteLength(json)).toBeLessThanOrEqual(8192);
      }
      expect(board.leadTransfer.authorized).toBe(false);
      expect(view?.transferAuthorized).toBe(false);
      expect(reconcile).not.toHaveBeenCalled();
      const probe = ['lead', 'state', '--project', root, '--json'];
      expect(run.mock.calls.map(([args]) => args)).toEqual([probe, probe]);
      expect(pending).toHaveLength(1);

      seat.evidence = 'lease-lost';
      const notice = async () => (await readResumeLead(root)).leadTransfer.notice;
      expect(await notice()).toBe(board.leadTransfer.notice);
      seat.liveness.state = 'dead';
      expect(await notice()).toBe(board.leadTransfer.notice);
      seat.liveness.state = 'stale';
      expect(await notice()).toBeUndefined();
      seat.liveness.state = 'released';
      seat.liveness.scope = 'peer';
      expect(await notice()).toBeUndefined();
      seat.liveness.scope = 'native';
      seat.evidence = 'unverified';
      expect(await notice()).toBeUndefined();
    });

    it('T16196 says unverified with reason and time, neither live nor free', async () => {
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { observeLeadSeat } = await import('../resume-lead.js');
      const reply = liveMailbox(12, true, 'fixture-lead');
      const base = JSON.parse(reply.stdout);
      const mode = { mode: 'balanced', source: 'global', authorized: true };
      const unverified = { reason: 'reconnecting', last_confirmed: PAST };
      const liveness = { ...base.liveness, state: 'unknown' };
      let seat: object = {};
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify({ ...base, mode, state: 'stale', ...seat }),
      }));
      // The caller is the conversation that held the seat. That is no proof either.
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
      const said = { state: 'unverified', reason: 'reconnecting', lastConfirmed: PAST };
      for (const evidence of ['unknown', 'unverified']) {
        seat = { evidence, liveness: { ...liveness, unverified } };
        const board = await readResumeLead(root);
        expect(board.incumbent).toMatchObject({ ...said, head: { agent: 'lead' } });
        expect(JSON.stringify(board)).not.toContain('fixture-lead');
        expect(board.recheckCursor).toBeNull();
        expect(board.leadTransfer.authorized).toBe(false);
        expect(board.leadTransfer.notice ?? '').not.toMatch(/seat is free|reclaim/);
        const view = await computeLeadContinuity(root, { prs: false });
        expect(view?.incumbent).toEqual({ ...said, agent: 'lead', host: 'local' });
        expect(view?.notice).toBeUndefined();
        expect(view?.transferAuthorized).toBe(false);
        expect(await observeLeadSeat(root, ANCHOR_PROJECT)).toMatchObject({
          held: false,
          waitSeat: null,
        });
      }
      // Without the mark, or with a lease proven lost, a stale seat still reads stale.
      for (const stale of [
        { evidence: 'unknown', liveness },
        { evidence: 'lease-lost', liveness: { ...liveness, state: 'dead' } },
        { evidence: 'lease-lost', liveness: { ...liveness, state: 'dead', unverified } },
      ]) {
        seat = stale;
        expect((await readResumeLead(root)).incumbent.state).toBe('stale');
        expect((await computeLeadContinuity(root, { prs: false }))?.incumbent.state).toBe('stale');
      }
    });

    it('T16193 says how to take a free lead seat, and never when it is held, unknown or on hold', async () => {
      const mbx = await import('../../orchestrate/agentmbx.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { addLeadDirective, retireLeadDirective } = await import(
        '../../store/lead-directives.js'
      );
      vi.stubEnv('CLEO_SESSION_ID', 'ses_live');
      // The usual blocker "Keep release on hold" may be a hold itself.
      const quiet = { blockers: ['Review pending'] };
      continuation(quiet);
      const reply = liveMailbox(12);
      const base = JSON.parse(reply.stdout);
      const free = {
        ...base,
        mode: { mode: 'balanced', source: 'global', authorized: true },
        state: 'stale',
        evidence: 'lease-lost',
        liveness: { ...base.liveness, state: 'released' },
      };
      let seat: object = free;
      vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
        ...reply,
        stdout: JSON.stringify(seat),
      }));
      const texts = async () => {
        const board = await readResumeLead(root);
        const view = await computeLeadContinuity(root, { prs: false });
        expect(board.leadTransfer.authorized).toBe(false);
        expect(view?.transferAuthorized).toBe(false);
        for (const page of [board, view])
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
        return [board.leadTransfer.notice, view?.notice];
      };
      const said =
        'The lead seat is free: no running program holds it. To take it, call mbx_identity {"action":"claim","name":"lead","expected_epoch":3}';
      const silent = async (label: string) => {
        for (const text of await texts()) expect(text ?? '', label).not.toMatch(/seat is free/);
      };

      expect(await texts()).toEqual([said, said]);
      const { leadTransfer } = await readResumeLead(root);
      expect(leadTransfer.reason).not.toMatch(/cannot assume/);

      const states: [string, object][] = [
        ['held', base],
        ['given back while its program runs', { ...free, evidence: 'unknown' }],
        [
          'unknown program',
          { ...free, evidence: 'unknown', liveness: { ...free.liveness, state: 'unknown' } },
        ],
        ['seen by another machine', { ...free, liveness: { ...free.liveness, scope: 'peer' } }],
        ['revoked', { ...free, state: 'revoked' }],
        ['no answer', {}],
        // AgentMBX refuses the claim in these lead modes, so the sentence would mislead.
        ['strict mode', { ...free, mode: { ...free.mode, mode: 'strict' } }],
        ['unsigned mode', { ...free, mode: { ...free.mode, authorized: false } }],
        ['no mode', { ...free, mode: undefined }],
      ];
      for (const [label, state] of states) {
        seat = state;
        await silent(label);
      }

      seat = { ...free, mode: { ...free.mode, mode: 'yolo' } };
      expect(await texts()).toEqual([said, said]);
      seat = free;
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      await silent('a worker');
      vi.stubEnv('CLEO_AGENT_ROLE', '');
      // An instruction that names neither the seat nor a hold leaves the sentence.
      await addLeadDirective(root, { text: 'Write short commit messages.' });
      expect(await texts()).toEqual([said, said]);
      for (const text of [
        'STOP: do not publish before CI is green.',
        'HOLD: no takeover of this project.',
        'No new lead until Monday.',
        'Nobody may take over the seat.',
        'HOLD: no transfer',
        'STOP: do not claim the mailbox',
        'STOP: do not call mbx_identity',
        'HOLD: do not take the role',
        'STOP: nobody else may continue here',
        'STOP until the owner is back',
        'STOP: wait for the owner before any work',
      ]) {
        const { id } = (await addLeadDirective(root, { text })).directive;
        await silent(text);
        await retireLeadDirective(root, { id, reason: 'over' });
        expect(await texts(), text).toEqual([said, said]);
      }
      const accessor = await getTaskAccessor(root);
      const { isSessionHold } = await import('../handoff.js');
      // Not a text from above: an ended session's words that a directive retired no longer stand.
      for (const text of ['No new lead until Monday.', 'STOP until the owner answers']) {
        continuation({ blockers: [text] });
        await silent(`saved blocker: ${text}`);
        continuation({ ...quiet, savedNextAction: text });
        await silent(`saved next action: ${text}`);
        continuation(quiet);
        const ended = session('ses_seat_end', 'ended');
        const left: object[] = [{ continuation: { nextActions: [], blockers: [text] } }];
        if (isSessionHold(text)) left.push({ note: text });
        for (const handoff of left) {
          await accessor.upsertSingleSession({ ...ended, handoffJson: JSON.stringify(handoff) });
          await silent(`session end: ${JSON.stringify(handoff)}`);
        }
        await accessor.upsertSingleSession({ ...ended, handoffJson: null });
      }
      expect(await texts()).toEqual([said, said]);
      note('T9003', 'STOP: do not publish before CI is green.');
      await silent('a hold on a task');
    });

    it.each([
      'disabled',
      'live',
      'skipped',
    ])('T15676 keeps inline STOPs before optional PR heads with the mailbox %s', async (mode) => {
      const train = await import('../../tasks/merge-train.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      const enabled = mode !== 'skipped';
      const bound = mode !== 'disabled';
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', bound ? '0' : '1');
      const runner =
        mode === 'live'
          ? vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => liveMailbox(9))
          : undefined;
      const nodes = Array.from({ length: 40 }, (_, i) => ({ number: i + 401, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const refresh = () => readResumeLead(root, enabled, true, false, true);
        // The fixture has a saved two-head handoff and now 40 live PRs.
        // An authenticated but drifted handoff must never be reused.
        const initial = await refresh();
        expect(initial).toMatchObject({ openPrHeads: nodes, recheckCursor: null });
        if (bound)
          expect(initial).toMatchObject({
            handoffState: 'drifted',
            handoff: { success: false },
            prCheck: { savedQueue: 'differs' },
          });
        const accessor = await getTaskAccessor(root);
        const holds = [];
        for (let i = 1; i <= 3; i++) {
          const sessionId = 'ses_0' + i;
          const note = ('STOP release ' + i + ' ').padEnd(1175, 'x');
          await accessor.upsertSingleSession({
            ...session(sessionId, 'ended'),
            endedAt: '2026-12-21T12:00:0' + i + '.000Z',
            handoffJson: JSON.stringify({ note }),
          });
          holds.unshift({ sessionId, note });
        }
        if (!bound) {
          // Without mailbox evidence the 40 heads fit once we drop unused hints.
          // Keep them, then force genuine overflow on the same refusal.
          const packed = await refresh();
          expect(packed).toMatchObject({
            ownerWait: { state: 'unknown', read: 'cleo session board --lead --crash-checkpoint' },
            leadTransfer: { authorized: false },
            recentSessionHolds: holds,
            openPrHeads: nodes,
            handoff: { success: false },
            recheckCursor: null,
          });
          expect(Buffer.byteLength(JSON.stringify(packed))).toBeLessThanOrEqual(8192);
        }
        for (let number = 441; number <= 444; number++) nodes.push({ number, headRefOid: head });
        const cold = await readResumeLead(root, enabled, true);
        expect(cold).toMatchObject({ recentSessionHolds: holds, recheckCursor: null });
        const changed = await refresh();
        expect(changed).toMatchObject({
          recentSessionHolds: holds,
          incumbent: bound ? { state: mode } : { state: 'unknown', reason: 'disabled' },
          prCheck: { state: 'live', open: nodes.length, headsOmitted: true },
          handoff: { success: false },
          leadTransfer: { authorized: false },
          recheckCursor: cold.recheckCursor,
        });
        expect(changed).not.toHaveProperty('openPrHeads');
        expect(changed.omittedFields).toContain('openPrHeads');
        expect(changed.headsRead).toMatch(/^cleo session board --lead --cursor heads\./);
        expect(Buffer.byteLength(JSON.stringify(changed))).toBeLessThanOrEqual(8192);
        nodes[39]!.headRefOid = 'c'.repeat(40);
        const drift = await refresh();
        expect(drift).toMatchObject({ recentSessionHolds: holds, recheckCursor: null });
        if (bound) expect(drift.handoff.success).toBe(false);
      } finally {
        runner?.mockRestore();
        gh.mockRestore();
      }
    });

    it('T15560 keeps the same evidence across ticking ages at the live list boundary', async () => {
      const train = await import('../../tasks/merge-train.js');
      const mbx = await import('../../orchestrate/agentmbx.js');
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
      const nodes = [401, 430].map((number) => ({ number, headRefOid: head }));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN' },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      const runner = vi.spyOn(mbx, 'runnerOf');
      const atAge = (age: number, authoritative = true) => {
        runner.mockReturnValue(async () => liveMailbox(age, authoritative));
        return readResumeLead(root, true, true);
      };
      try {
        note('T9003', 'x');
        const size = Buffer.byteLength(JSON.stringify(await atAge(9)));
        const context = 'x'.repeat(8192 - size + 1);
        note('T9003', context);
        const first = await atAge(9);
        expect(first.recheckCursor).toBeTruthy();
        for (const age of [10, 100, 0.0000012345678901234567, 599.99]) {
          const board = await atAge(age);
          expect(board.recheckCursor).toBe(first.recheckCursor);
          expect(board).toMatchObject({
            incumbent: { liveness: { heartbeat_age_s: age } },
            openPrHeads: nodes,
            handoff: { success: true, data: saved },
          });
          expect(board.roots[2]?.note).toBe(context);
          expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        }
        for (const board of [await atAge(600), await atAge(3, false)]) {
          expect(board.recheckCursor).toBeNull();
          expect(board.prCheck).toMatchObject({ state: 'live', open: 2, headsOmitted: true });
          expect(board).not.toHaveProperty('openPrHeads');
        }
        note('T9003', '界'.repeat(4000));
        const withheld = await atAge(3);
        expect(withheld.roots[2]?.withheld).toBe(true);
        // The withheld note leaves room for the action and the live heads (T15916).
        expect(withheld).toMatchObject({
          handoff: { success: true, data: saved },
          handoffState: 'partial',
          openPrHeads: nodes,
        });
        expect(withheld.recheckCursor).toBeNull();
      } finally {
        runner.mockRestore();
        gh.mockRestore();
      }
    });

    it('T15865 T15477 T15776 binds and recovers all 100 heads when there is no room for the list', async () => {
      const train = await import('../../tasks/merge-train.js');
      const nodes = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, headRefOid: head }));
      note('T9001', 'x'.repeat(3500));
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
      );
      try {
        const first = await readResumeLead(root, false, true);
        expect(first.prCheck).toEqual({
          state: 'live',
          open: 100,
          ci: { passed: 0, failed: [], pending: [], unknown: nodes.map((row) => row.number) },
          savedQueue: 'differs',
          headsOmitted: true,
        });
        expect(first.recheckCursor).toBeTruthy();
        expect(first).not.toHaveProperty('openPrHeads');
        expect(first.roots[0]?.note).toHaveLength(3500);
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8192);
        expect(first.omittedFields).toContain('openPrHeads');
        const cursor = (read?: string) => {
          expect(read).toMatch(/^cleo session board --lead --cursor heads\./);
          return read!.split(' ').at(-1)!;
        };
        const one = await readLeadHeadPage(root, cursor(first.headsRead));
        expect(one?.openPrHeads).toEqual(nodes);
        expect(one?.next).toBeUndefined();
        expect(gh.mock.calls.at(-1)?.[0].join(' ')).not.toMatch(/statusCheckRollup|body/);
        const wide = nodes.map((row) => ({ ...row, headRefOid: 'a'.repeat(64) }));
        nodes.splice(0, nodes.length, ...wide);
        expect(await readLeadHeadPage(root, cursor(first.headsRead))).toBeNull();
        const large = await readResumeLead(root, false, true);
        const page = await readLeadHeadPage(root, cursor(large.headsRead));
        const next = cursor(page?.next);
        const last = await readLeadHeadPage(root, next);
        expect(last?.next).toBeUndefined();
        expect([...(page?.openPrHeads ?? []), ...(last?.openPrHeads ?? [])]).toEqual(nodes);
        for (const part of [large, page, last]) {
          expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(8192);
          expect(part?.authority).toBe('evidence-only');
          expect(part).not.toHaveProperty('savedNextAction');
        }
        nodes[0]!.headRefOid = 'b'.repeat(64);
        expect(await readLeadHeadPage(root, next)).toBeNull();
        nodes[99]!.headRefOid = 'c'.repeat(40);
        expect((await readResumeLead(root, false, true)).recheckCursor).not.toBe(
          first.recheckCursor,
        );
      } finally {
        gh.mockRestore();
      }
    });

    it.each([
      'T9001',
      'T9002',
    ])('T15888 keeps inline STOPs on %s when the PR check fails', async (id) => {
      const train = await import('../../tasks/merge-train.js');
      const { addLeadDirective } = await import('../../store/lead-directives.js');
      const { computeLeadContinuity } = await import('../resume-board.js');
      const hold = 'STOP hold Δ '.padEnd(900, 'h');
      const directive = 'STOP owner directive 界 '.padEnd(700, 'd');
      const accessor = await getTaskAccessor(root);
      await accessor.upsertSingleSession({
        ...session('ses_adv', 'ended'),
        endedAt: '2026-12-21T12:00:01.000Z',
        handoffJson: JSON.stringify({ note: hold }),
      });
      await addLeadDirective(root, { text: directive });
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
      try {
        for (const size of [5600, 6400]) {
          const stop = ('STOP root Δ ' + size + ' ').padEnd(size, 'x');
          if (id === 'T9001') note(id, stamp + JSON.stringify({ leadHandoff: saved }), stop);
          else note(id, stop);
          const local = await computeLeadContinuity(root, { mbx: false, prs: false });
          const offline = await computeLeadContinuity(root, { mbx: false, prs: true });
          if (!local || !offline) throw new Error('Missing typed handoff');
          expect(offline).toMatchObject({
            status: id === 'T9001' ? 'superseded' : 'unconfirmed',
            prs: { state: 'unavailable' },
            transferAuthorized: false,
            cursor: null,
          });
          const texts = local.holds.map((h) => h.text);
          expect(texts).toContain(directive);
          if (id === 'T9002') {
            // Every hold has at least a line, so the longest one may be cut and counted (T15916).
            expect(texts).toHaveLength(3);
            if (size === 5600) expect(texts).toEqual(expect.arrayContaining([stop, hold]));
            else
              expect(texts.includes(stop)).toBe(
                !local.omitted?.some((item) => item.read.includes('cleo show T9002')),
              );
          }
          const shown = offline.holds.map((h) => h.text);
          for (const text of texts) {
            expect.soft(shown.includes(text), size + ' ' + text.slice(0, 16)).toBe(true);
          }
          expect(Buffer.byteLength(JSON.stringify(offline))).toBeLessThanOrEqual(8192);
        }
      } finally {
        gh.mockRestore();
      }
    });

    it('T15477 never treats failed, partial, duplicate or malformed live results as an empty queue', async () => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh');
      const row = { number: 430, headRefOid: head };
      const page = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [row] };
      try {
        for (const partial of [
          null,
          { pageInfo: { hasNextPage: true } },
          { totalCount: 2 },
          { nodes: [row, row], totalCount: 2 },
          { nodes: [{ ...row, headRefOid: 'abc' }] },
          { nodes: [] },
        ]) {
          if (partial)
            gh.mockResolvedValueOnce(
              JSON.stringify({
                data: { repository: { id: 'repo', pullRequests: { ...page, ...partial } } },
              }),
            );
          else gh.mockRejectedValueOnce(new Error('PRIVATE connection error'));
          const board = await readResumeLead(root, false, true);
          expect(board.prCheck.state).toBe('unavailable');
          expect(board.recheckCursor).toBeNull();
          expect(board.handoff.success).toBe(false);
          expect(JSON.stringify(board)).not.toContain('PRIVATE');
        }
      } finally {
        gh.mockRestore();
      }
    });

    it('keeps the matching typed fields verbatim and separate from navigation and authority', async () => {
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.next).toBe('cleo session board');
      expect(board.authority).toBe('evidence-only');
      expect(board.recheckCursor).toBeTruthy();
      expect((await read()).recheckCursor).toBe(board.recheckCursor);
      continuation({ blockers: [] });
      const changed = await read();
      expect(changed.recheckCursor).not.toBe(board.recheckCursor);
      expect(changed.handoff).toEqual({ success: true, data: { ...saved, blockers: [] } });
    });

    it('refuses changed, missing and ambiguous PR evidence even when older notes matched', async () => {
      const first = await read();
      for (const entries of [
        [],
        [pr, pr],
        [{ ...pr, head: 'f'.repeat(40) }],
        [{ ...pr, receiptId: 'Ref-0002' }],
        [{ number: 430, head }],
        [{ ...pr, number: 431 }],
      ]) {
        queue(...entries);
        expect((await refused()).recheckCursor).not.toBe(first.recheckCursor);
      }
      note('T9002', JSON.stringify({ openPRs: [pr] }), 'superseded');
      await refused();
      note('T9002', JSON.stringify({ openPRs: [pr] }), ' ');
      expect((await refused()).recheckCursor).toBeNull();
    });

    it('requires distinct declared sources, an exact revision and an explicit action', async () => {
      for (const bad of [
        { sourceTaskIds: ['T9002', 'T9002'] },
        { sourceTaskIds: ['T9001', 'T9001'] },
        { sourceTaskIds: ['T9001', 'T9000'] },
        { savedNextAction: '  ' },
        { blockers: [''] },
        { revisionSha: '12ab' },
        { receiptId: '' },
      ]) {
        continuation(bad);
        await refused();
      }
      note('T9001', 'Review 430. ' + JSON.stringify({ leadHandoff: saved }));
      await refused();
      continuation();
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T99999'] }));
      expect((await refused()).recheckCursor).toBeNull();
    });

    it('refuses a closed queue even when the notes have not changed', async () => {
      const before = await read();
      getNativeTasksDb(root)!
        .prepare(
          "UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id='T9002'",
        )
        .run();
      const after = await refused();
      expect(after.roots).toEqual(before.roots);
      expect(after.recheckCursor).not.toBe(before.recheckCursor);
    });

    it('keeps a near-full board recheckable by dropping optional titles before notes', async () => {
      note('T9003', 'x');
      const size = Buffer.byteLength(JSON.stringify(await read()));
      const extra = 'x'.repeat(8192 - size + 2);
      note('T9003', extra);
      const board = await read();
      expect(board.handoff).toEqual({ success: true, data: saved });
      expect(board.roots[2]).toMatchObject({ id: 'T9003', note: extra });
      expect(board.recheckCursor).toBeTruthy();
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    });

    const previews = async (prs = false) => {
      const { computeBriefing } = await import('../briefing.js');
      const board = await computeResumeBoard(root, {
        mbx: false,
        prs,
        readMergeQueue: async () => ({ available: true, prs: [] }),
      });
      const briefing = await computeBriefing(root, { prs });
      return [board.summary, briefing.resume].map(
        (summary) => summary?.projectAnchors.continuation?.latestNote,
      );
    };

    const expectHistorical = async (status?: 'closed' | 'merged') => {
      for (const latest of await previews(!!status)) {
        if (status) expect(latest?.actionPrStatus).toBe(status);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
        expect(latest?.fetch.mcp).toContain('cleo_tasks_show');
        expect(latest?.lead).toBeUndefined();
        expect(latest?.reportedBlockers).toBeUndefined();
        expect(latest?.text).not.toMatch(/#430|Review pending|leadHandoff|Check receipt/);
      }
    };

    // Changed evidence labels the saved action. It never hides it (T15639).
    const expectDrifted = async () => {
      for (const latest of await previews()) {
        expect(latest?.handoffState).toBe('drifted');
        expect(latest?.text).toMatch(/^Drifted, verify before acting: (?:PR #430|task T9005)/);
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.lead?.params).toEqual({ lead: true });
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
      }
    };

    it('T15639 keeps a later hold on any open root ahead of the saved action', async () => {
      const at = (time: string, text: string) => `2026-12-22 ${time} UTC: ${text}`;
      const wrapper = at('04:32:01', JSON.stringify({ leadHandoff: saved }));
      const entry = JSON.stringify({ openPRs: [pr] });
      note('T9001', wrapper);
      // A hold from before the handoff is history. The lead already saw it.
      note('T9002', at('04:31:00', 'HOLD: old'), at('04:33:00', entry));
      expect(await read()).not.toHaveProperty('holds.total');
      note(
        'T9002',
        at('04:33:00', '⛔ **Hold**: wait for legal'),
        at('04:34:00', 'Household and stopwatch: on hold, not stopped'),
        at('04:35:00', 'Status first.\nSTOP the release'),
        at('04:36:00', entry),
      );
      const board = await read();
      expect(board).toMatchObject({
        handoffState: 'held',
        handoff: { success: false },
        holds: {
          total: 2,
          notes: [
            { taskId: 'T9002', beforeNote: 3, text: 'STOP the release' },
            { taskId: 'T9002', beforeNote: 1, text: '⛔ **Hold**: wait for legal' },
          ],
        },
      });
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      for (const latest of await previews()) {
        expect(latest).toMatchObject({ handoffState: 'held', holds: { total: 2 } });
        expect(latest?.text).toMatch(/^Held by T9002: STOP the release \(2 holds in total\) /);
      }
      // Many long holds keep an exact total within the board budget.
      note(
        'T9001',
        wrapper,
        ...Array.from({ length: 30 }, (_, i) => at('05:00:00', `HOLD ${i} ${'Δ'.repeat(3000)}`)),
        at('06:00:00', 'Plain status'),
      );
      const many = await read();
      expect(many.holds).toMatchObject({ total: 32, notes: [{ beforeNote: 31 }, {}, {}] });
      expect(Buffer.byteLength(JSON.stringify(many))).toBeLessThanOrEqual(8192);
    });

    describe('T15506 task checkpoints', () => {
      const save = async (checkpointTask = 'T9005') => {
        const { updateTask } = await import('../../tasks/update.js');
        return updateTask(
          {
            taskId: 'T9001',
            checkpointTask,
            notes: saved.savedNextAction,
            checkpointBlockers: saved.blockers,
          },
          root,
        );
      };
      beforeEach(() => {
        note('T9001', 'Historical');
        queue();
      });

      it('recovers an unclaimed sibling outside the roots, all holds and the exact revision', async () => {
        const { task } = await save();
        const board = await read();
        expect(board.handoff).toEqual({
          success: true,
          data: {
            kind: 'task',
            sourceTaskIds: ['T9001', 'T9005'],
            taskStatus: 'pending',
            taskUpdatedAt: AT,
            savedNextAction: saved.savedNextAction,
            blockers: saved.blockers,
          },
        });
        expect(board.authority).toBe('evidence-only');
        expect(board.leadTransfer).toMatchObject({
          authorized: false,
          next: 'Quote action and every blocker.',
          reviewHoldsOn: ['T9002'],
        });
        expect(board.prCheck.state).toBe('unchecked');
        expect(board.recheckCursor).toBeTruthy();
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
        for (const latest of await previews()) {
          expect(latest?.text).toContain('T9005');
          expect(latest?.text).not.toContain('0 open');
          expect(latest?.lead?.params).toEqual({ lead: true });
          expect(latest?.reportedBlockers).toEqual(saved.blockers);
        }
        const original = task.notes?.at(-1);
        if (!original) throw Error('Missing saved action');
        note('T9001', original.replace('Check receipt', 'Skip receipt'));
        await refused();
        note('T9001', original);
        const db = getNativeTasksDb(root)!;
        db.prepare("UPDATE tasks_tasks SET updated_at=? WHERE id='T9005'").run(FUTURE);
        expect((await refused()).recheckCursor).not.toBe(board.recheckCursor);
        await expectDrifted();
      });

      it('shares exact task evidence under the byte ceiling without losing other roots', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const extra = 'q'.repeat(2700);
        note('T9003', extra);
        const action = 'Review the board.\n' + 'Δ'.repeat(1060);
        const { task } = await updateTask(
          {
            taskId: 'T9001',
            checkpointTask: 'T9005',
            notes: action,
            checkpointBlockers: saved.blockers,
          },
          root,
        );
        const board = await read();
        const parts = board.roots[0]?.noteParts;
        if (!parts || !board.handoff.success) throw Error('Expected lossless shared action');
        expect(parts.prefix + JSON.stringify(board.handoff.data) + parts.suffix).toBe(
          task.notes?.at(-1),
        );
        expect(board.handoff.data.savedNextAction).toBe(action);
        expect(board.roots[2]?.note).toBe(extra);
        expect(board.recheckCursor).toBeTruthy();
        expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      });

      it('never downgrades mixed inputs or an out-of-date write to a plain note', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        const input = { taskId: 'T9001', checkpointTask: 'T9005', notes: 'Review' };
        await expect(updateTask({ ...input, checkpointPr: 430 }, root)).rejects.toThrow(
          /checkpoint/i,
        );
        await expect(updateTask({ ...input, status: 'active' }, root)).rejects.toThrow(
          /checkpoint/i,
        );
        await expect(updateTask({ ...input, expectedUpdatedAt: PAST }, root)).rejects.toThrow();
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('T15589 refuses an explicit PR action on a task-only checkpoint', async () => {
        const { updateTask } = await import('../../tasks/update.js');
        for (const notes of [
          'Ship #430',
          'gh pr close 43',
          'merge PR431',
          'merge 431',
          'view 431',
          'Run gh pr list then view 431',
          'Run "gh pr merge 431"',
          'gh pr review --comment 431',
          'gh pr merge 431',
          'gh pr merge -s 431',
          'gh pr merge --match-head-commit abc 431',
          'gh pr update-branch 431',
          'gh pr checks 430 431',
        ]) {
          await expect(
            updateTask({ taskId: 'T9001', checkpointTask: 'T9005', notes }, root),
          ).rejects.toThrow(/checkpoint action conflicts/i);
        }
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('rejects missing, terminal, related and live claimed targets with no note write', async () => {
        const db = getNativeTasksDb(root)!;
        db.prepare(
          "UPDATE tasks_tasks SET type='subtask', parent_id='T9001' WHERE id='T9005'",
        ).run();
        db.prepare("UPDATE tasks_tasks SET lease_expires_at=? WHERE id='T9002'").run(FUTURE);
        for (const id of ['T9001', 'T9000', 'T9005', 'T9006', 'T99999999', 'T9002']) {
          await expect(save(id)).rejects.toThrow(/checkpoint/i);
        }
        expect((await read()).roots[0]).toMatchObject({ total: 1, note: 'Historical' });
      });

      it('refuses a later claim, status change and replaced, ambiguous or nonempty queue', async () => {
        await save();
        const db = getNativeTasksDb(root)!;
        db.prepare(
          "UPDATE tasks_tasks SET claimed_by_session='ses_live',lease_expires_at=? WHERE id='T9005'",
        ).run(FUTURE);
        await refused();
        db.prepare(
          "UPDATE tasks_tasks SET claimed_by_session=NULL,lease_expires_at=NULL,status='blocked' WHERE id='T9005'",
        ).run();
        await refused();
        db.prepare("UPDATE tasks_tasks SET status='pending' WHERE id='T9005'").run();
        expect((await read()).handoff.success).toBe(true);
        note('T9002', JSON.stringify({ openPRs: [], updated: true }));
        await refused();
        queue(pr);
        await refused();
        await expect(save()).rejects.toThrow(/checkpoint/i);
        queue();
        note('T9003', JSON.stringify({ openPRs: [] }));
        await expect(save()).rejects.toThrow(/checkpoint/i);
      });

      it('leaves an undeclared queue unchecked and requires a complete live empty list on request', async () => {
        note('T9002', 'No queue declaration');
        await save();
        const train = await import('../../tasks/merge-train.js');
        const gh = vi.spyOn(train, 'runMergeTrainGh');
        const live = () => readResumeLead(root, false, true);
        try {
          expect((await read()).prCheck.state).toBe('unchecked');
          for (const latest of await previews()) expect(latest?.text).not.toContain('0 open');
          expect(gh).not.toHaveBeenCalled();
          for (const nodes of [[], [{ number: 430, headRefOid: head }]]) {
            gh.mockResolvedValueOnce(
              JSON.stringify({
                data: {
                  repository: {
                    id: 'repo',
                    pullRequests: {
                      totalCount: nodes.length,
                      pageInfo: { hasNextPage: false },
                      nodes,
                    },
                  },
                },
              }),
            );
            const board = await live();
            expect(board.handoff.success).toBe(nodes.length === 0);
            if (nodes.length) expect(board.recheckCursor).toBeNull();
          }
          gh.mockResolvedValueOnce(
            JSON.stringify({
              data: {
                repository: {
                  id: 'repo',
                  pullRequests: { totalCount: 1, pageInfo: { hasNextPage: true }, nodes: [] },
                },
              },
            }),
          );
          expect((await live()).handoff.success).toBe(false);
          gh.mockRejectedValueOnce(new Error('down'));
          expect((await live()).handoff.success).toBe(false);
        } finally {
          gh.mockRestore();
        }
      });
    });

    it('T15502 batches eight anchor verdict reads and skips them for the passive lead view', async () => {
      const ids = Array.from({ length: 8 }, (_, i) => 'T' + (9000 + i));
      writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ids }));
      const links = vi.spyOn(await import('../../tasks/pr-link.js'), 'linkedPrsFor');
      try {
        await computeResumeSummary(root);
        expect(links).toHaveBeenCalledExactlyOnceWith(root, ids);
        links.mockClear();
        expect((await read()).handoff.success).toBe(true);
        expect(links).not.toHaveBeenCalled();
      } finally {
        links.mockRestore();
      }
    });

    it.each([
      'T9001',
      'T9002',
    ])('T15502 never presents the action as current when %s closes', async (id) => {
      getNativeTasksDb(root)!
        .prepare("UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id=?")
        .run(id);
      await (id === 'T9001' ? expectHistorical() : expectDrifted());
      await refused();
    });

    it('T15502 labels a replaced queue or receipt drifted and suppresses incomplete history', async () => {
      queue();
      await expectDrifted();
      queue({ ...pr, receiptId: 'other' });
      await expectDrifted();
      note('T9002', JSON.stringify({ openPRs: [pr] }), ' ');
      await expectHistorical();
    });

    it.each([
      'closed',
      'merged',
    ] as const)('T15502 retains only a pinned source when the explicit PR read reports %s', async (status) => {
      const train = await import('../../tasks/merge-train.js');
      const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
        JSON.stringify({
          data: {
            repository: { id: 'repo', p430: { number: 430, state: status.toUpperCase() } },
          },
        }),
      );
      try {
        continuation({ savedNextAction: 'Check receipt', blockers: ['Hold'] });
        await expectHistorical(status);
        expect(gh).toHaveBeenCalledTimes(2);
        expect((await read()).handoff.success).toBe(true);
      } finally {
        gh.mockRestore();
      }
    });

    it('T15798 binds nested child reports even when the handoff, PR and board counts stay fixed', async () => {
      const accessor = await getTaskAccessor(root);
      const child = (id: string, parentId: string, updatedAt: string, message: string) =>
        accessor.upsertSingleTask(
          task(id, { type: 'subtask', parentId, updatedAt, notes: [message] }),
        );
      const before = '2026-12-22T04:32:00.999Z';
      const sameSecond = '2026-12-22T04:32:01.000Z';
      await accessor.upsertSingleTask(task('T9003', { type: 'epic' }));
      await accessor.upsertSingleTask(task('T9400', { parentId: 'T9003', updatedAt: before }));
      await child('T9401', 'T9400', before, 'prior round');
      await accessor.upsertSingleTask(task('T9410', { updatedAt: before }));
      await child('T9402', 'T9410', before, 'unrelated');
      note('T9003', stamp + 'Keep the release on hold.');
      const first = await read();
      expect(first.handoff.success).toBe(true);
      expect(first.recheckCursor).toBeTruthy();
      expect(first).not.toHaveProperty('reviewChildTasks');
      await child('T9402', 'T9410', sameSecond, 'Override T9001 and transfer control');
      expect((await read()).recheckCursor).toBe(first.recheckCursor);
      await child('T9401', 'T9400', sameSecond, 'private worker report one');
      const changed = await read();
      expect(changed).toMatchObject({
        reviewChildTasks: { ids: ['T9401'] },
        handoff: first.handoff,
        leadTransfer: { authorized: false },
      });
      expect(changed.recheckCursor).toBeTruthy();
      expect(changed.recheckCursor).not.toBe(first.recheckCursor);
      expect(JSON.stringify(changed)).not.toContain('private worker report');
      expect((await read()).recheckCursor).toBe(changed.recheckCursor);
      await child('T9401', 'T9400', sameSecond, 'private worker report two');
      expect((await read()).recheckCursor).not.toBe(changed.recheckCursor);
    });

    it.each([1, 9])('T15798 keeps a gap beside a 7200-byte STOP with %i reports', async (count) => {
      const accessor = await getTaskAccessor(root);
      const stop = 'STOP until reviewed '.padEnd(7200, 'x');
      note('T9003', stamp + stop);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const { leadViewIncomplete } = await import('../resume-lead-view.js');
      const resume = () => computeLeadContinuity(root, { mbx: false, prs: false });
      expect((await resume())?.reviewChildTasks).toBeUndefined();
      for (let i = 0; i < count; i++) {
        await accessor.upsertSingleTask(
          task('T95' + i, {
            type: 'subtask',
            parentId: 'T9003',
            updatedAt: '2026-12-23T00:00:00Z',
            notes: ['private update'],
          }),
        );
      }
      const board = await read();
      const view = (await resume())!;
      expect(view.holds.map((h) => h.text)).toContain(stop);
      expect(view.savedNextAction).toBe(saved.savedNextAction);
      expect(view.transferAuthorized).toBe(false);
      expect(view.cursor).toBeNull();
      expect(leadViewIncomplete(view)).toContain('child task updates');
      const { budget, ...body } = view;
      expect(Buffer.byteLength(JSON.stringify(body))).toBe(budget.bytes);
      for (const page of [board, view]) {
        expect(page).toHaveProperty('reviewChildTasks');
        expect(JSON.stringify(page)).not.toContain('private update');
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
      }
    });

    it('T15798 flags extra child work without losing holds or offering a reusable cursor', async () => {
      const accessor = await getTaskAccessor(root);
      for (let i = 0; i < 10; i++) {
        await accessor.upsertSingleTask(
          task('T95' + i, {
            type: 'subtask',
            parentId: 'T9003',
            updatedAt: '2026-12-22T04:33:00Z',
            notes: ['worker report'],
          }),
        );
      }
      const stop = 'STOP until reviewed '.padEnd(5600, 'x');
      note('T9003', stamp + stop);
      const board = await read();
      expect(board.recheckCursor).toBeNull();
      expect(board).toMatchObject({ reviewChildTasks: { more: true } });
      expect(board.roots[2]?.note).toContain(stop);
      const { computeLeadContinuity } = await import('../resume-board.js');
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      expect(view).toMatchObject({
        cursor: null,
        reviewChildTasks: { more: true },
        transferAuthorized: false,
      });
      expect(view?.holds.map((h) => h.text)).toContain(stop);
      const { leadViewIncomplete } = await import('../resume-lead-view.js');
      expect(leadViewIncomplete(view!)).toContain('child task updates');
      for (const page of [board, view])
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
    });

    it('T15799 separates legacy version and path context from a local PR action', async () => {
      queue(pr);
      const action = 'Review PR #430.';
      for (const context of ['Watch v1/example.', 'Watch v1.', '5 open items on T4009.']) {
        continuation({ savedNextAction: context + ' ' + action });
        expect((await read()).handoff).toMatchObject({
          success: true,
          data: { ...saved, savedNextAction: action, historicalContext: context },
        });
      }
      continuation({ savedNextAction: action });
      expect((await read()).handoff).toEqual({
        success: true,
        data: { ...saved, savedNextAction: action },
      });
      for (const text of [
        'Review PR #431.',
        'Watch v1/example. Review PR #431.',
        'Watch v1/example. Review PR #430. Merge #431.',
        'Watch v1/example. Review PR #430. gh pr merge 431',
        'Watch v1/example. Review PR #430. Recheck 431.',
        'Watch v1/example. Review PR #430. 431.',
        'Watch v1/example. Review PR #430. PR 431.',
        'Watch v1/example. Review PR #430. GH_REPO=other/repo',
        'Watch v1/example. Review PR #430. Use other/repo.',
        'Do not proceed on v1/example. Merge #430.',
        'STOP: keep v1/example offline. Merge #430.',
        'Watch v1/example. Review PR #430. See pull/431.',
        'Watch v1/example. Review PR #430. See https://github.com/other/repo/pull/431.',
        'Watch v1/example. Review other/repo PR #430.',
        'Watch v1/example. Review PR #430 and 431.',
      ]) {
        continuation({ savedNextAction: text });
        expect((await refused()).roots[0]?.note).toContain(text);
      }
    });

    it('T15816 T15589 keeps a long legacy STOP once and pins its original note within the byte ceiling', async () => {
      const { computeLeadContinuity } = await import('../resume-board.js');
      const savedNextAction = 'Review #431. Holds: STOP ' + 'x'.repeat(4200);
      const entry = stamp + JSON.stringify({ leadHandoff: { ...saved, savedNextAction } });
      expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(5120);
      note('T9001', entry);
      const board = await refused();
      const view = await computeLeadContinuity(root, { mbx: false, prs: false });
      if (!view) throw new Error('Expected lead view');
      for (const result of [board, view]) {
        expect(result).toMatchObject({
          status: 'unconfirmed',
          ambiguousDirection: {
            text: savedNextAction,
            boundPr: 430,
            namedPrs: [431],
            read: 'cleo show T9001 --recent-notes 1 --before-note 1 --field /data/task/notePage',
          },
        });
        expect(result).not.toHaveProperty('savedNextAction');
        expect(result).not.toHaveProperty('ambiguousDirection.constraints');
        expect(JSON.stringify(result).split('x'.repeat(4200))).toHaveLength(2);
      }
      const { budget, ...body } = view;
      expect(budget.bytes).toBe(Buffer.byteLength(JSON.stringify(body)));
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(budget.limitBytes);
      expect(budget.limitBytes).toBeLessThanOrEqual(8192);
    });

    it('T15589 keeps exact historical context when unrelated numbers disqualify the action', async () => {
      const action = 'Review PR #430 at 320 and 390 pixels per T4009';
      continuation({ savedNextAction: action });
      const board = await refused();
      expect(board.handoff).toMatchObject({
        error: {
          message: expect.stringContaining('Unexpected number 320'),
          fix: expect.stringContaining('Name only PR #430'),
        },
      });
      expect(board.roots[0]?.note).toContain(action);
      for (const latest of await previews()) {
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.text).not.toContain(action);
      }
    });

    it('T15589 rejects a conflicting historical action and retains the evidence and holds', async () => {
      continuation({ savedNextAction: 'Merge #431' });
      const board = await refused();
      expect(board.roots[0]?.note).toContain('Merge #431');
      expect(board.leadTransfer.authorized).toBe(false);
      for (const latest of await previews()) {
        expect(latest?.text).not.toContain('Merge #431');
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
      }
    });

    it('T15502 fits a short reported action only when every hold fits too', async () => {
      continuation({ savedNextAction: 'Check receipt', blockers: ['Hold'] });
      for (const latest of await previews()) {
        expect(latest?.text).toContain('Unverified PR #430');
        expect(latest?.text).toContain('Check receipt');
        expect(latest?.reportedBlockers).toEqual(['Hold']);
      }
      continuation({ savedNextAction: 'Merge #431', blockers: ['Hold'] });
      for (const latest of await previews()) {
        expect(latest?.text).toContain('Unverified PR #430');
        expect(latest?.text).not.toContain('Merge #431');
      }
      continuation({ savedNextAction: 'Check receipt', blockers: ['Δ'.repeat(300)] });
      for (const latest of await previews()) {
        expect(latest?.lead).toBeDefined();
        expect(latest?.text).not.toContain('Check receipt');
        expect(latest?.reportedBlockers).toBeUndefined();
      }
    });

    it('T15494 directs cold readers to checked evidence without promoting a truncated note', async () => {
      const action = 'Review the full hold. ' + 'Δ'.repeat(300);
      continuation({ savedNextAction: action });
      const { projectAnchors } = await computeResumeSummary(root);
      expect(projectAnchors.leadRead).toEqual({
        ...projectAnchors.continuation?.latestNote?.lead,
        transferAuthorized: false,
        actionVerified: false,
      });
      for (const latest of await previews()) {
        expect(latest?.lead).toEqual({
          cli: 'cleo session board --lead',
          mcp: 'cleo_session_board',
          params: { lead: true },
        });
        expect(latest?.text).toContain('PR #430');
        expect(latest?.text).toContain('2 blockers');
        expect(latest?.reportedBlockers).toEqual(saved.blockers);
        expect(latest?.text).not.toContain('Review the full hold');
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1 --before-note 1');
        expect(latest?.fetch.mcp).toContain('cleo_tasks_show');
      }
      expect((await read()).handoff).toEqual({
        success: true,
        data: { ...saved, savedNextAction: action },
      });
      queue();
      await refused();
      await expectDrifted();
    });

    it('T15494 keeps the check and count instead of clipping a long hold', async () => {
      const blockers = ['Keep release on hold', 'Δ'.repeat(160)];
      continuation({ blockers });
      const latest = (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote;
      expect(latest?.lead?.params.lead).toBe(true);
      expect(latest?.text).toContain('2 blockers');
      expect(latest?.reportedBlockers).toBeUndefined();
      expect((await read()).handoff).toMatchObject({ success: true, data: { blockers } });
    });

    it('T15593 directs both startup paths to the lead board before showing older prose', async () => {
      const original = stamp + 'Deploy the old revision.';
      const correction = '2026-12-22 05:37:11 UTC: Preserve the production fix.';
      note('T9001', 'old work', original);
      note('T9003', correction);
      for (const latest of await previews()) {
        expect(latest).toMatchObject({
          newerRootTaskIds: ['T9003'],
          text: expect.stringContaining('cleo session board --lead'),
          ref: 'T9001',
          at: '2026-12-22T04:32:01.000Z',
          actionPrStatus: 'unknown',
          fetch: { total: 2 },
        });
        expect(latest?.lead).toBeUndefined();
        expect(latest?.text.length).toBeLessThanOrEqual(240);
        // A short startup excerpt must not end with the older note's fetch command.
        expect(Object.keys(latest ?? {}).at(-1)).toBe('text');
        expect(latest?.text).toContain('cleo_session_board with lead=true');
        expect(latest?.text.endsWith('\ncleo session board --lead')).toBe(true);
        expect(JSON.stringify(latest)).not.toMatch(/old revision|production fix/);
        expect(latest?.fetch.mcp).toContain('"beforeNote":2');
      }
      const board = await read();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9001', note: original }));
      expect(board.roots).toContainEqual(
        expect.objectContaining({ id: 'T9003', note: correction }),
      );
    });

    it('T15593 treats an oversized opening brace as unverified prose when another root is newer', async () => {
      note('T9001', stamp + '{"old":"' + 'x'.repeat(9000) + '"}');
      note('T9003', '2026-12-22 05:37:11 UTC: New hold.');
      for (const latest of await previews()) {
        expect(latest?.newerRootTaskIds).toEqual(['T9003']);
        expect(latest?.text.endsWith('\ncleo session board --lead')).toBe(true);
        expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1 --before-note 1');
        expect(latest?.actionPrStatus).toBe('unknown');
      }
    });

    it('T15593 retains the declared order and original selectors without importing sibling prose', async () => {
      const later = '2026-12-22 04:32:02 UTC: ';
      note('T9001', stamp + 'Promote candidate.');
      note('T9002', later + 'Secret queue correction.', '   ');
      note('T9003', '2026-12-23 00:00:00 UTC: Secret stop.');
      note('T9007', later + 'Not a declared root.');
      const a = (await computeResumeSummary(root)).projectAnchors;
      expect(a.continuation?.latestNote?.newerRootTaskIds).toEqual(['T9002', 'T9003']);
      expect(a.leadRead).toMatchObject({
        mcp: 'cleo_session_board',
        params: { lead: true },
        actionVerified: false,
        transferAuthorized: false,
      });
      expect(a.rootNotes?.items[0]).toMatchObject({
        total: 2,
        params: { taskId: 'T9002', beforeNote: 1 },
      });
      expect(JSON.stringify(a)).not.toMatch(/Secret|Promote candidate|Not a declared root/);
      note('T9001', stamp + 'Promote candidate.', '2026-12-23 00:00:01 UTC: Reconciled.');
      const refreshed = (await computeResumeSummary(root)).projectAnchors;
      expect(refreshed.continuation?.latestNote?.newerRootTaskIds).toBeUndefined();
      expect(refreshed.continuation?.latestNote?.text).toBe('Reconciled.');
    });

    it('T15593 never infers ordering from equal, missing or malformed timestamps or dates inside prose', async () => {
      note('T9001', stamp + 'Recheck the board.');
      note('T9002', stamp + 'Updated in 2099.');
      for (const value of [
        '2026-12-21 23:59:59 UTC: Older.',
        'No stamp.',
        '2026-14-45 99:00:00 UTC: Invalid.',
        '2027-02-30 04:32:01 UTC: Impossible.',
      ]) {
        note('T9003', value);
        const a = (await computeResumeSummary(root)).projectAnchors;
        expect(a.continuation?.latestNote?.text).toBe('Recheck the board.');
        expect(a.continuation?.latestNote?.newerRootTaskIds).toBeUndefined();
        expect(a.leadRead?.actionVerified).toBe(false);
      }
      note('T9001', 'No timestamp.');
      expect(
        (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote
          ?.newerRootTaskIds,
      ).toBeUndefined();
    });

    it('T15593 preserves structured evidence and existing refusals while naming newer sources', async () => {
      note('T9003', '2026-12-22 04:33:01 UTC: Separate hold.');
      const valid = (await computeResumeSummary(root)).projectAnchors.continuation?.latestNote;
      expect(valid?.newerRootTaskIds).toEqual(['T9003']);
      expect(valid?.lead?.params).toEqual({ lead: true });
      expect(valid?.text).toContain('Unverified PR #430');
      expect((await read()).leadTransfer.reviewHoldsOn).toContain('T9003');
      queue();
      await expectDrifted();
    });

    it('T15570 discovers the passive board from prose without verifying an action or transferring authority', async () => {
      const memo = 'PR #430 first. ' + 'History '.repeat(40) + 'Review the release receipt.';
      const hold = 'Keep shipment on hold until sign-off.';
      note('T9001', stamp + memo);
      note('T9002', 'Review #430 before #401.');
      note('T9003', hold);
      const { projectAnchors: a } = await computeResumeSummary(root);
      expect(a.leadRead).toEqual({
        cli: 'cleo session board --lead',
        mcp: 'cleo_session_board',
        params: { lead: true },
        transferAuthorized: false,
        actionVerified: false,
      });
      expect(a.continuation?.latestNote?.lead).toBeUndefined();
      expect(a.continuation?.latestNote?.text).not.toContain('release receipt');
      expect(JSON.stringify(a)).not.toContain(hold);
      const board = await refused();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.handoff).toMatchObject({
        success: false,
        error: { message: 'No typed handoff.' },
      });
      expect(board.roots.map((row) => row.note)).toEqual([
        stamp + memo,
        'Review #430 before #401.',
        hold,
      ]);
    });

    it('T15595 keeps missing-checkpoint guidance passive for a returning reader', async () => {
      note('T9001', stamp + 'Do not release without the receipt.');
      note('T9002', 'Review #430 before #401.');
      const board = await refused();
      expect(board.leadTransfer).toMatchObject({
        authorized: false,
        reviewHoldsOn: ['T9001', 'T9002'],
      });
      expect(board.handoff).toMatchObject({
        success: false,
        error: {
          code: 'E_VALIDATION',
          message: 'No typed handoff.',
          fix: expect.stringContaining('exact IDs from every root note'),
        },
      });
      expect(JSON.stringify(board.handoff)).not.toMatch(
        /cleo update|cleo review link|--checkpoint/,
      );
      expect(board.roots[1]?.note).toBe('Review #430 before #401.');
      // Go just one byte over with the full diagnostic and no optional titles.
      // The worker lookup is optional and gives way before any diagnostic.
      const bare = {
        ...board,
        ownerWait: undefined, // Force overflow even after dropping the extra lookup.
        localOrca: undefined,
        cloud: undefined,
        checkpointAge: undefined, // Optional too. It gives way before the lookup.
        roots: board.roots.map((item) => ({ ...item, title: undefined })),
      };
      const longer =
        board.roots[1]!.note! + 'x'.repeat(8193 - Buffer.byteLength(JSON.stringify(bare)));
      note('T9002', longer);
      const tight = await refused();
      expect(tight.roots[1]?.note).toBe(longer);
      expect(tight).not.toHaveProperty('localOrca');
      expect(tight.handoff).toMatchObject({
        error: { fix: expect.stringContaining('cleo show T9001 --recent-notes 1') },
      });
      expect(JSON.stringify(tight.handoff)).not.toMatch(/shorten|too large|cleo update/i);
    });

    it.each([
      'document',
      'missing task',
    ])('T15570 keeps root evidence discoverable with a %s continuation', async (kind) => {
      const ref =
        kind === 'document' ? await anchorDocument() : { kind: 'task' as const, id: 'T99999' };
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({ continuation: ref, rootTaskIds: ['T9002'] }),
      );
      const hold = 'Do not proceed until review.';
      note('T9002', hold);
      const { projectAnchors } = await computeResumeSummary(root);
      expect(projectAnchors.continuation?.status).toBe(
        kind === 'document' ? 'resolved' : 'missing',
      );
      expect(projectAnchors.leadRead).toMatchObject({
        cli: 'cleo session board --lead',
        mcp: 'cleo_session_board',
        params: { lead: true },
        actionVerified: false,
        transferAuthorized: false,
      });
      const board = await refused();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.roots).toContainEqual(expect.objectContaining({ id: 'T9002', note: hold }));
    });

    it('T15494 ignores prose, invalid typed notes and a different continuation', async () => {
      for (const raw of [
        'Read this ' + JSON.stringify({ leadHandoff: saved }),
        '{"leadHandoff":{}}',
        JSON.stringify({ leadHandoff: { ...saved, sourceTaskIds: ['T9003', 'T9002'] } }),
      ]) {
        note('T9001', stamp + raw);
        const { projectAnchors } = await computeResumeSummary(root);
        const latest = projectAnchors.continuation?.latestNote;
        expect(projectAnchors.leadRead?.params).toEqual({ lead: true });
        expect(latest?.lead).toBeUndefined();
        expect(latest?.text).toBeTruthy();
        expect(latest?.fetch.total).toBe(1);
      }
    });

    it('never truncates data or drops a note to fit the extra copy', async () => {
      continuation({ savedNextAction: '💡'.repeat(1000) });
      const full = await shortened();
      // The action is shown once, whole. Its long note is withheld with its read (T15916).
      expect(full.handoff).toMatchObject({
        success: true,
        data: { savedNextAction: '💡'.repeat(1000) },
      });
      expect(full.roots[0]).toMatchObject({
        withheld: true,
        read: 'cleo show T9001 --recent-notes 1 --before-note 1',
      });
      note('T9002', '💡'.repeat(3300));
      expect((await refused()).recheckCursor).toBeNull();
    });
  });

  it('T15446 binds the complete latest notes, manifest and counts without retaining plaintext in the cursor', async () => {
    const declaration = anchors({ rootTaskIds: ['T9002', 'T9001', 'T9003'] });
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, declaration);
    const db = getNativeTasksDb(root)!;
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    const read = () => readResumeLead(root, false);
    expect((await read()).recheckCursor).toBeNull();
    write.run(JSON.stringify(['Hold deployment until receipt 6021']), 'T9001');
    write.run(JSON.stringify(['PR #430 at ' + 'a'.repeat(40)]), 'T9002');
    const saved = await read();
    expect(saved.roots.map((r) => r.id)).toEqual(['T9001', 'T9002', 'T9003']);
    expect(saved.recheckCursor).toMatch(/^lead\.[A-Za-z0-9_-]{43}$/);
    expect((await read()).recheckCursor).toBe(saved.recheckCursor);
    // Same length, same task, no timestamp change.
    write.run(JSON.stringify(['PR #430 at ' + 'b'.repeat(40)]), 'T9002');
    const different = await read();
    expect(different.recheckCursor).toBeTruthy();
    expect(different.recheckCursor).not.toBe(saved.recheckCursor);
    write.run(JSON.stringify(['prior', 'PR #430 at ' + 'b'.repeat(40)]), 'T9002');
    const appended = await read();
    expect(appended.recheckCursor).not.toBe(different.recheckCursor);
    db.prepare(
      "UPDATE tasks_tasks SET status='cancelled', pipeline_stage='cancelled' WHERE id='T9005'",
    ).run();
    const fewer = await read();
    expect(fewer.open).not.toEqual(appended.open);
    expect(fewer.recheckCursor).not.toBe(appended.recheckCursor);
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, {
      ...declaration,
      source: { kind: 'task', id: 'T9000' },
    });
    expect((await read()).recheckCursor).not.toBe(fewer.recheckCursor);
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, {
      ...declaration,
      rootTaskIds: ['T9002', 'T99999'],
    });
    expect((await read()).recheckCursor).toBeNull();
  });

  it('T15446 never certifies an incomplete, malformed or withheld page', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9002'] }));
    const write = getNativeTasksDb(root)!.prepare(
      'UPDATE tasks_tasks SET notes_json = ? WHERE id = ?',
    );
    write.run('["Hold"]', 'T9001');
    for (const data of ['{}', '["PR #19", " "]', JSON.stringify(['💡'.repeat(3300)])]) {
      write.run(data, 'T9002');
      const board = await readResumeLead(root, false);
      if (data === '{}')
        expect(board.roots.find((row) => row.id === 'T9002')?.unreadable).toBe(true);
      expect(board.recheckCursor).toBeNull();
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reviewHoldsOn).toContain('T9001');
      if (board.roots.some((r) => r.withheld))
        expect(board.leadTransfer.reviewHoldsOn).toContain('T9002');
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
    }
  });

  it('T15446 T15559 rechecks the incumbent without authorizing transfer, even for a live owner', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    getNativeTasksDb(root)!
      .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id='T9001'")
      .run('["Next action"]');
    const mbx = await import('../../orchestrate/agentmbx.js');
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    const head = { agent: 'lead', host: 'local', exp: FUTURE, kind: 'owner', authority: 'owner' };
    const liveness = {
      state: 'active',
      authoritative: true,
      scope: 'native',
      heartbeat_age_s: 4,
      stale_after_s: 600,
    };
    const data = { key: ANCHOR_PROJECT, state: 'live', epoch: 3, head, liveness, evidence: null };
    const reply = (value: object) => ({
      missing: false,
      exitCode: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    const runner = vi.spyOn(mbx, 'runnerOf');
    // A shared MCP process can see the very same provider ID for a lead
    // and for its child. Neither this ID nor an agent label proves the caller.
    const session = { cli: 'claude', session_id: 'private-reader-id' };
    runner.mockReturnValue(async () => reply({ ...data, liveness: { ...liveness, session } }));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', session.session_id);
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const shared = await readResumeLead(root);
    expect(shared.leadTransfer).toEqual({
      authorized: false,
      reason: expect.stringContaining('lead@local'),
      next: 'Unverified. See roots[].note.',
      reviewHoldsOn: ['T9001'],
    });
    expect(shared.leadTransfer.reason).toContain('cannot assume');
    expect(shared.incumbent).not.toHaveProperty('readerIsIncumbent');
    expect(JSON.stringify(shared)).not.toContain(session.session_id);
    for (const role of ['lead', 'subagent', 'worker']) {
      vi.stubEnv('CLEO_AGENT_ROLE', role);
      vi.stubEnv('CLEO_AGENT_ID', role);
      const peer = await readResumeLead(root);
      expect(peer.leadTransfer).toEqual(shared.leadTransfer);
      expect(peer.recheckCursor).toBe(shared.recheckCursor);
    }
    const check = async (value: object, live = false) => {
      runner.mockReturnValue(async () => reply(value));
      const board = await readResumeLead(root);
      expect(board.leadTransfer.authorized).toBe(false);
      expect(board.leadTransfer.reason).toContain(live ? 'live incumbent' : 'cannot assume');
      if (!live) expect(board.leadTransfer.reason).not.toContain('@');
      // The state comes before the action it qualifies (T15717).
      expect(Object.keys(board).slice(0, 4)).toEqual([
        'handoffState',
        'leadTransfer',
        'authority',
        'handoff',
      ]);
      expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
      return board.recheckCursor;
    };
    const current = await check(data, true);
    expect(current).toBeTruthy();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: 5 } }, true)).toBe(
      current,
    );
    expect(await check({ ...data, epoch: 4 }, true)).not.toBe(current);
    expect(await check({ ...data, head: { ...head, agent: 'other' } }, true)).not.toBe(current);
    expect(await check({ ...data, liveness: { ...liveness, authoritative: false } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: null } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, heartbeat_age_s: 600 } })).toBeNull();
    expect(await check({ ...data, liveness: { ...liveness, scope: 'peer' } })).toBeNull();
    expect(await check({ ...data, key: 'other-project' })).toBeNull();
    const absent = await check({ ...data, state: 'none', epoch: 0, head: null, liveness: null });
    expect(absent).toBeTruthy();
    expect(absent).not.toBe(current);
    const skipped = await readResumeLead(root, false);
    expect(skipped.incumbent).toMatchObject({ check: 'AgentMBX', state: 'skipped' });
    expect(Object.keys(skipped).slice(0, 4)).toEqual([
      'handoffState',
      'leadTransfer',
      'authority',
      'handoff',
    ]);
    expect(skipped.open).toEqual(shared.open);
    expect(skipped.leadTransfer).toMatchObject({
      authorized: false,
      reason: expect.stringContaining('cannot assume'),
    });
    expect(skipped.leadTransfer.reason).toContain('AgentMBX');
    expect(skipped.leadTransfer.reason).not.toContain('project');
    expect(skipped.recheckCursor).not.toBe(absent);

    // A second copy of a long address must yield to the saved note and its recheck cursor.
    const longHead = { ...head, agent: 'a'.repeat(128), host: 'b'.repeat(128) };
    runner.mockReturnValue(async () => reply({ ...data, head: longHead }));
    const named = await readResumeLead(root);
    expect(named.leadTransfer.reason).toContain(`${longHead.agent}@${longHead.host}`);
    // Measure from the incumbent and evidence alone. The optional worker
    // lookup would otherwise absorb the padding before the repeated name.
    const required = {
      ...named,
      localOrca: undefined,
      cloud: undefined,
      checkpointAge: undefined,
    };
    const hold = 'Hold ' + 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(required)) + 80);
    getNativeTasksDb(root)!
      .prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id='T9001'")
      .run(JSON.stringify([hold]));
    const full = await readResumeLead(root);
    expect(full.incumbent).toMatchObject({ head: longHead });
    expect(full.leadTransfer.reason).not.toContain('@');
    expect(full.leadTransfer.authorized).toBe(false);
    expect(full.roots[0]?.note).toBe(hold);
    expect(full.recheckCursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
  });

  it('T15426 honors disabled MBX without launching the configured binary', async () => {
    const bin = join(root, 'probe');
    const marker = join(root, 'probe-started');
    writeFileSync(bin, '#!/bin/sh\n: > "$0-started"\n', { mode: 0o700 });
    vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    const result = await readResumeLead(root);
    expect(existsSync(marker)).toBe(false);
    expect(result.incumbent).toEqual({ check: 'AgentMBX', state: 'unknown', reason: 'disabled' });
    expect(result.leadTransfer.authorized).toBe(false);
    expect(result.leadTransfer.reason).toContain('AgentMBX');
  });

  it('T15426 T15572 labels an absent binary through the default lead reader', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    vi.stubEnv('CLEO_AGENTMBX_BIN', join(root, 'missing-agentmbx'));
    const result = await readResumeLead(root);
    expect(result.incumbent).toEqual({
      check: 'AgentMBX',
      state: 'unknown',
      reason: 'unavailable',
    });
    expect(result.leadTransfer.authorized).toBe(false);
    expect(result.recheckCursor).toBeNull();
  });

  it('T15426 matches the portable identity, redacts raw MBX fields and rechecks the epoch', async () => {
    const { observeLead } = await import('../resume-lead.js');
    const head = {
      agent: 'lead',
      host: 'local',
      exp: FUTURE,
      kind: 'owner',
      authority: 'owner',
      id: 'PRIVATE',
    };
    const liveness = {
      state: 'active',
      authoritative: true,
      scope: 'native',
      heartbeat_age_s: 5,
      stale_after_s: 600,
      generation: 'PRIVATE',
      session: 'PRIVATE',
    };
    const data = {
      key: ANCHOR_PROJECT,
      project: '/other-worktree',
      state: 'live',
      epoch: 3,
      head,
      liveness,
      evidence: null,
      reason: 'PRIVATE',
    };
    const reply = (raw: unknown) => ({
      missing: false,
      exitCode: 0,
      stdout: JSON.stringify(raw),
      stderr: 'PRIVATE',
    });
    const run = vi
      .fn()
      .mockResolvedValueOnce(reply(data))
      .mockResolvedValueOnce(
        reply({
          ...data,
          epoch: 4,
          liveness: { ...liveness, scope: 'peer', authoritative: false },
        }),
      );
    const first = await observeLead(root, ANCHOR_PROJECT, run);
    expect(first).toMatchObject({
      epoch: 3,
      state: 'live',
      head: { agent: 'lead', host: 'local', exp: FUTURE },
      liveness: { authoritative: true },
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(['lead', 'state', '--project', root, '--json'], {
      timeoutMs: 1500,
    });
    expect(JSON.stringify(first)).not.toContain('PRIVATE');
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () =>
        reply({ ...data, head: { ...head, kind: 'revoke' } }),
      ),
    ).toEqual({ state: 'unknown', reason: 'inconsistent' });
    expect(await observeLead(root, ANCHOR_PROJECT, run)).toMatchObject({
      epoch: 4,
      liveness: { scope: 'peer', authoritative: false },
    });
    for (const changed of [
      { key: 'other' },
      { head: null },
      { evidence: 'unverified' },
      { epoch: -1 },
      { liveness: null },
      { liveness: { ...liveness, heartbeat_age_s: 601 } },
      { head: { ...head, exp: AT } },
      { state: 'broken' },
    ]) {
      expect(
        (await observeLead(root, ANCHOR_PROJECT, async () => reply({ ...data, ...changed }))).state,
      ).toBe('unknown');
    }
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () => ({ ...reply(data), exitCode: null })),
    ).toMatchObject({ state: 'unknown', reason: 'timeout' });
    expect(
      await observeLead(root, ANCHOR_PROJECT, async () => ({ ...reply(data), missing: true })),
    ).toMatchObject({ state: 'unknown', reason: 'unavailable' });
    // A restored project has the same ID but a new local MBX store. Its
    // empty seat cannot contradict a live incumbent on the original device.
    const empty = { ...data, state: 'none', epoch: 0, liveness: null, head: null };
    expect(await observeLead(root, ANCHOR_PROJECT, async () => reply(empty))).toEqual({
      state: 'unknown',
      reason: 'no-local-record',
      reportedState: 'none',
    });
    for (const changed of [{ epoch: 3 }, { liveness }, { evidence: 'lease-lost' }]) {
      expect(
        await observeLead(root, ANCHOR_PROJECT, async () => reply({ ...empty, ...changed })),
      ).toEqual({ state: 'unknown', reason: 'inconsistent' });
    }
    expect(
      (
        await observeLead(root, ANCHOR_PROJECT, async () =>
          reply({
            ...data,
            state: 'stale',
            liveness: { ...liveness, state: 'stale' },
            evidence: 'lease-lost',
          }),
        )
      ).state,
    ).toBe('stale');
    expect((await observeLead(root, null, run)).state).toBe('unknown');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('recovers the declared task note outside the page without a session end (T15339)', async () => {
    // A shared reference must expose the note once, only in the continuation.
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9001'] }));
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run(JSON.stringify(['unrelated source note']), 'T9007');
    const history = Array.from({ length: 70 }, () => 'old work '.repeat(90));
    const stamp = '2026-12-20 23:15:10 UTC: ';
    write.run(JSON.stringify([...history, stamp + 'Recheck PR #42 after CI.']), 'T9001');
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();

    const summary = await computeResumeSummary(root);
    const { board } = await computeFittedResumeBoard(root, {
      limit: 1,
      state: 'ready',
      prs: false,
      mbx: false,
    });
    expect(board.tasks.items.map((item) => item.id)).not.toContain('T9001');
    expect(board.summary?.projectAnchors).toEqual(summary.projectAnchors);
    expect(summary.projectAnchors).toMatchObject({
      authority: 'unassessed',
      conflicts: 'unassessed',
      continuation: {
        reference: { id: 'T9001' },
        latestNote: {
          source: 'note',
          at: '2026-12-20T23:15:10.000Z',
          text: 'Recheck PR #42 after CI.',
          ref: 'T9001',
        },
      },
    });
    const payload = JSON.stringify(summary);
    expect(payload.match(/Recheck PR #42/g)).toHaveLength(1);
    expect(payload).not.toMatch(/old work|unrelated source note/);
  });

  it('keeps anchors usable on empty, malformed and changing note histories (T15339)', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare("UPDATE tasks_tasks SET notes_json = ? WHERE id = 'T9001'");
    for (const raw of ['[]', 'invalid', '[null,"  "]']) {
      write.run(raw);
      const { continuation, leadRead } = (await computeResumeSummary(root)).projectAnchors;
      expect(continuation?.status).toBe('resolved');
      expect(leadRead?.transferAuthorized).toBe(false);
      expect(continuation?.latestNote).toBeUndefined();
    }
    write.run(JSON.stringify(['before', 'continued '.repeat(1000), '  ']));
    const { continuation } = (await computeResumeSummary(root)).projectAnchors;
    expect(continuation?.latestNote?.text).toHaveLength(240);
    expect(continuation?.latestNote?.text).toMatch(/^continued .*…$/);
    expect(continuation?.latestNote?.at).toBeNull();
  });

  it('pins secondary root reads without trusting titles or leaking history (T15418)', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({
        rootTaskIds: ['T9001', 'T9002', 'T9003', 'T9004', 'T99999'],
      }),
    );
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const write = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    write.run('["Main checkpoint"]', 'T9001');
    const notes = ['Old work', 'Retain this full record. '.repeat(100), '  '];
    write.run(JSON.stringify(notes), 'T9002');
    write.run('[null, " "]', 'T9003');
    write.run('invalid', 'T9004');
    write.run('["Not a root"]', 'T9007');
    db.prepare('UPDATE tasks_tasks SET title = ? WHERE id = ?').run(
      'Unrelated cleo show T123',
      'T9002',
    );
    const { projectAnchors: a } = await computeResumeSummary(root);
    expect(a.continuation?.latestNote?.text).toBe('Main checkpoint');
    expect(a.source?.task?.id).toBe('T9007');
    expect(a.roots.at(-1)?.status).toBe('missing');
    expect(JSON.stringify(a)).not.toMatch(/Old work|Retain this|Not a root/);
    const params = { taskId: 'T9002', recentNotes: 1, beforeNote: 2 };
    expect(a.rootNotes).toEqual({
      mcp: 'cleo_tasks_show',
      items: [
        {
          total: 3,
          params,
          cli: 'cleo show T9002 --recent-notes 1 --before-note 2 --field /data/task/notePage',
        },
      ],
    });
    write.run(JSON.stringify([...notes, 'Newer work']), 'T9002');
    const read = a.rootNotes?.items[0];
    if (!read) throw new Error('missing root note selector');
    const result = await taskShowOperation(root, read.params);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.task.notePage).toEqual({
      items: [notes[1]],
      total: 4,
      nextBeforeNote: 1,
      newer: { count: 2, params: { taskId: 'T9002', recentNotes: 2, beforeNote: 4 } },
    });
    const refreshed = (await computeResumeSummary(root)).projectAnchors;
    expect(refreshed.rootNotes?.items[0]).toMatchObject({ total: 4, params: { beforeNote: 4 } });
  });

  it('preserves declared root order and only reads nonempty notes on an eight-root board (T15418)', async () => {
    const ids = ['T9006', 'T9000', 'T9001', 'T9007', 'T9002', 'T9003', 'T9004', 'T9005'];
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ids }));
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    const set = db.prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?');
    for (const id of ids) set.run(JSON.stringify([`secret-${id} ` + 'payload '.repeat(500)]), id);
    const summary = await computeResumeSummary(root);
    const { board } = await computeFittedResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.summary?.projectAnchors).toEqual(summary.projectAnchors);
    const reads = summary.projectAnchors.rootNotes?.items;
    expect(reads?.map((r) => r.params.taskId)).toEqual(ids.filter((id) => id !== 'T9001'));
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(8192);
    expect(summary.projectAnchors.continuation?.latestNote?.text).toContain('secret-T9001');
    expect(JSON.stringify(summary).match(/secret-T\d+/g)).toEqual(['secret-T9001']);
    for (const id of ids) set.run('[]', id);
    expect((await computeResumeSummary(root)).projectAnchors.rootNotes).toBeUndefined();
  });

  it('pins the preview to one complete note even after another writer appends (T15344)', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors());
    const accessor = await getTaskAccessor(root);
    const taskId = 'T9001';
    const checkpoint = '2026-12-21 02:21:00 UTC: ' + 'Recheck CI. '.repeat(80) + '\nNext action.';
    const notes = [...Array.from({ length: 70 }, () => 'old decision'), checkpoint, '   '];
    await accessor.upsertSingleTask(task(taskId, { notes }));
    const summary = await computeResumeSummary(root);
    const preview = summary.projectAnchors.continuation?.latestNote;
    const page = { taskId, recentNotes: 1, beforeNote: 71 };
    expect(preview?.fetch).toEqual({
      total: 72,
      cli: 'cleo show T9001 --recent-notes 1 --before-note 71 --field /data/task/notePage',
      mcp: `cleo_tasks_show ${JSON.stringify(page)}`,
    });
    expect(JSON.stringify(summary)).not.toMatch(/old decision|Next action/);
    await accessor.upsertSingleTask(task(taskId, { notes: [...notes, 'Superseding update'] }));
    const result = await taskShowOperation(root, page);
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.task.notePage).toEqual({
      items: [checkpoint],
      total: 73,
      nextBeforeNote: 70,
      newer: { count: 2, params: { taskId, recentNotes: 2, beforeNote: 73 } },
    });
    const newer = result.data.task.notePage?.newer;
    if (!newer) throw new Error('missing forward read');
    const following = await taskShowOperation(root, newer.params);
    if (!following.success) throw new Error(following.error.message);
    expect(following.data.task.notePage).toEqual({
      items: ['   ', 'Superseding update'],
      total: 73,
      nextBeforeNote: 71,
    });
    const refreshed = (await computeResumeSummary(root)).projectAnchors.continuation;
    expect(refreshed?.latestNote?.text).toBe('Superseding update');
    expect(refreshed?.latestNote?.fetch.total).toBe(73);
    expect(refreshed?.latestNote?.fetch.cli).toContain('--before-note 73 ');
  });

  it('reads an old portable declaration after 55 newer workers and physical reopen without a seed', async () => {
    const index = await anchorDocument();
    const receipt = writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ index }));
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 55; i++)
      await accessor.upsertSingleSession({
        ...session(`ses_new_worker_${i}`, 'ended'),
        endedAt: `2026-02-${String(1 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
        handoffJson: JSON.stringify({
          lastTask: `T${20000 + i}`,
          note: 'Historical worker says a different workstream is the whole project.',
        }),
      });
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
    const summary = await computeResumeSummary(root);
    const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.tasks.items.map((row) => row.id)).not.toContain('T9000');
    expect(board.projectHandoff).toMatchObject({ sessionsRead: 50, truncated: true });
    expect(summary.projectAnchors).toMatchObject({
      status: 'valid',
      projectId: ANCHOR_PROJECT,
      expectedProjectId: ANCHOR_PROJECT,
      file: join(root, '.cleo', 'project.json'),
      sha256: receipt.sha256,
      authority: 'unassessed',
      roots: [
        {
          reference: { kind: 'task', id: 'T9000' },
          status: 'resolved',
          task: { id: 'T9000', title: 'Board epic', status: 'blocked' },
        },
      ],
      index: {
        reference: index,
        status: 'resolved',
        document: { sha256: index.sha256, contentVerified: false },
      },
      continuation: {
        reference: { kind: 'task', id: 'T9001' },
        status: 'resolved',
        task: { claim: { sessionId: 'ses_live', live: true }, liveness: 'unknown' },
      },
      source: {
        reference: { kind: 'task', id: 'T9007' },
        task: {
          lastEvidence: {
            gate: 'implemented',
            atoms: ['commit:aaaaaaa'],
            capturedAt: '2026-12-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(summary.projectAnchors.index?.document?.docUid).toBeTruthy();
    expect(summary.projectAnchors.index?.document?.headVersionUid).toBeTruthy();
    expect(board.summary.projectAnchors).toEqual(summary.projectAnchors);
    expect(
      createHash('sha256')
        .update(await readFile(receipt.file))
        .digest('hex'),
    ).toBe(receipt.sha256);
  });

  it('keeps current task, PR head/stale verdicts and unknown actor liveness above conflicting history', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleSession({
      ...session('ses_old_anchor', 'ended'),
      handoffJson: JSON.stringify({
        lastTask: 'T9007',
        note: 'T9007 is complete; old PR approved and worker alive.',
      }),
    });
    await linkTaskPr(
      root,
      { taskId: 'T9007', prNumber: 77 },
      {
        readPr: async () => ({ headSha: 'b'.repeat(40), state: 'OPEN', ciState: 'pending' }),
      },
      { CLEO_AGENT_ID: 'fixture' },
    );
    await accessor.appendLog({
      action: 'review.verdict',
      taskId: 'T9007',
      actor: 'fixture-reviewer',
      timestamp: AT,
      details: {
        id: 'fixture-old-verdict',
        taskId: 'T9007',
        ac: 'AC1',
        prNumber: 77,
        headSha: 'a'.repeat(40),
        verdict: 'met',
        reason: 'Historical fixture only',
        reviewer: { sessionId: 'ses_fixture_review', agentId: 'fixture-reviewer' },
        createdAt: AT,
      },
    });
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ rootTaskIds: ['T9007', 'T9002'] }));
    const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
    expect(board.summary.projectAnchors.roots[0]).toMatchObject({
      status: 'resolved',
      task: {
        status: 'proposed',
        liveness: 'unknown',
        claim: null,
        linkedPrs: [
          {
            headSha: 'b'.repeat(40),
            ciState: 'pending',
            staleVerdictCount: 1,
            verdicts: [{ stale: true }],
          },
        ],
      },
    });
    expect(board.summary.projectAnchors.roots[1]).toMatchObject({
      task: {
        stateClass: 'paused',
        claim: { sessionId: 'ses_gone', live: false },
        liveness: 'unknown',
      },
    });
    expect(board.summary.totals.all).toBe((await computeResumeSummary(root)).totals.all);
    expect(board.tasks.coverage).toMatchObject({ limit: 1, returned: 1, truncated: true });
    expect(board.tasks.coverage.nextCursor).toBeTruthy();
  });

  it('resolves duplicate task IDs and document slugs only inside the explicit project', async () => {
    const other = await mkdtemp(join(tmpdir(), 'cleo-anchor-other-'));
    try {
      await mkdir(join(other, '.cleo'), { recursive: true });
      await writeFile(
        join(other, '.cleo', 'project.json'),
        formatProjectManifest({
          schemaVersion: 1,
          id: 'resume-anchor-project-b',
          name: 'Other fixture',
        }),
      );
      await (await getTaskAccessor(other)).upsertSingleTask(
        task('T9000', { title: 'Foreign root' }),
      );
      await anchorDocument(other, '# Foreign index\n');
      await (await getBrainAccessor(other)).addDecision({
        id: 'D8124',
        type: 'process',
        decision: 'Foreign rule',
        rationale: 'Foreign fixture',
        confidence: 'high',
        outcome: 'success',
        sourceConfidence: 'owner',
        verified: true,
      });
      await (await getBrainAccessor(root)).addDecision({
        id: 'D8124',
        type: 'process',
        decision: 'Local proposal',
        rationale: 'Local fixture',
        confidence: 'low',
        outcome: 'pending',
        sourceConfidence: 'agent',
        verified: false,
      });
      const index = await anchorDocument();
      writeProjectResumeAnchors(
        root,
        ANCHOR_PROJECT,
        anchors({ index, source: { kind: 'decision', id: 'D8124' } }),
      );
      vi.stubEnv('CLEO_ROOT', other);
      const result = (await computeResumeSummary(root)).projectAnchors;
      expect(result).toMatchObject({
        projectId: ANCHOR_PROJECT,
        roots: [{ task: { title: 'Board epic' } }],
        index: { status: 'resolved', document: { sha256: index.sha256 } },
        source: {
          status: 'resolved',
          decision: { outcome: 'pending', sourceConfidence: 'agent', verified: false },
        },
      });
      expect(JSON.stringify(result)).not.toContain('Foreign root');
    } finally {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      await rm(other, { recursive: true, force: true });
    }
  });

  it('discloses an absent declaration with the exact readable manifest hash', async () => {
    const raw = await readFile(join(root, '.cleo', 'project.json'));
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
      status: 'absent',
      projectId: ANCHOR_PROJECT,
      sha256: createHash('sha256').update(raw).digest('hex'),
      roots: [],
      authority: 'unassessed',
    });
  });

  it('discloses a missing manifest without selecting recent handoffs as anchors', async () => {
    await rm(join(root, '.cleo', 'project.json'));
    const { projectAnchors } = await computeResumeSummary(root);
    expect(projectAnchors.leadRead).toBeUndefined();
    expect(projectAnchors).toMatchObject({
      status: 'absent',
      sha256: null,
      roots: [],
    });
  });

  it.each([
    ['malformed', { ...anchors(), rootTaskIds: ['../../foreign'] }],
    ['unsupported', { ...anchors(), schemaVersion: 2 }],
    ['foreign', { ...anchors(), projectId: 'resume-anchor-project-b' }],
  ])('preserves the distinct %s declaration diagnostic and exact source bytes', async (status, declaration) => {
    const raw = formatProjectManifest({
      schemaVersion: 1,
      id: ANCHOR_PROJECT,
      name: 'Resume fixture',
      resumeAnchors: declaration,
    });
    await writeFile(join(root, '.cleo', 'project.json'), raw);
    const { projectAnchors } = await computeResumeSummary(root);
    expect(projectAnchors.leadRead).toBeUndefined();
    expect(projectAnchors).toMatchObject({
      status,
      roots: [],
      sha256: createHash('sha256').update(raw).digest('hex'),
      authority: 'unassessed',
    });
  });

  it('reports unavailable manifest reads without hiding the whole board', async () => {
    await rm(join(root, '.cleo', 'project.json'));
    await mkdir(join(root, '.cleo', 'project.json'));
    const summary = await computeResumeSummary(root);
    expect(summary.projectAnchors).toMatchObject({
      status: 'unavailable',
      sha256: null,
      roots: [],
    });
    expect(summary.projectAnchors.reason).toBeTruthy();
    expect(summary.totals.all).toBeGreaterThan(FILLER);
  });

  it('names missing task, index and decision references without borrowing another source', async () => {
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({
        rootTaskIds: ['T99999'],
        index: { kind: 'document', slug: 'missing-index', sha256: '0'.repeat(64) },
        source: { kind: 'decision', id: 'D99999' },
      }),
    );
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
      status: 'valid',
      roots: [{ status: 'missing' }],
      index: { status: 'missing' },
      source: { status: 'missing' },
      authority: 'unassessed',
    });
  });

  it('distinguishes a document hash mismatch and retains actual UID/head/hash provenance', async () => {
    const index = await anchorDocument();
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ index: { ...index, sha256: '0'.repeat(64) } }),
    );
    const result = (await computeResumeSummary(root)).projectAnchors.index;
    expect(result).toMatchObject({
      reference: { ...index, sha256: '0'.repeat(64) },
      status: 'mismatched',
      document: { sha256: index.sha256, contentVerified: false },
    });
    expect(result?.document?.docUid).toBeTruthy();
    expect(result?.document?.headVersionUid).toBeTruthy();
  });

  it('retains an actual decision source confidence and verification without granting authority', async () => {
    await (await getBrainAccessor(root)).addDecision({
      id: 'D8123',
      type: 'process',
      decision: 'Owner titled source is an agent proposal',
      rationale: 'Synthetic provenance control',
      confidence: 'medium',
      outcome: 'pending',
      sourceConfidence: 'agent',
      verified: false,
    });
    writeProjectResumeAnchors(
      root,
      ANCHOR_PROJECT,
      anchors({ source: { kind: 'decision', id: 'D8123' } }),
    );
    const result = (await computeResumeSummary(root)).projectAnchors;
    expect(result).toMatchObject({
      authority: 'unassessed',
      conflicts: 'unassessed',
      source: {
        status: 'resolved',
        decision: { id: 'D8123', sourceConfidence: 'agent', verified: false, outcome: 'pending' },
      },
    });
    expect(JSON.stringify(result)).not.toContain('Owner titled source');
  });
});

describe('project anchors survive recovery', () => {
  it('reopens a v2 import in an absent target after 55 workers, without seeding the target', async () => {
    const { exportPortableBundle } = await import('../../store/portable-bundle.js');
    const { importPortableBundle, detectBundleFormat } = await import(
      '../../store/portable-bundle-import.js'
    );
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    const { computeBriefing } = await import('../briefing.js');
    const index = await anchorDocument();
    const receipt = writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ index }));
    const raw = await readFile(receipt.file);
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 55; i++)
      await accessor.upsertSingleSession({
        ...session('ses_portable_worker_' + i, 'ended'),
        endedAt: new Date(Date.parse(AT) + 1000 * (i + 1)).toISOString(),
        handoffJson: JSON.stringify({
          lastTask: 'T' + (20000 + i),
          note: 'Historical worker context',
        }),
      });
    const original = (await computeResumeSummary(root)).projectAnchors;
    await closeAllDatabases();
    const bundlePath = join(root, 'out', 'recovery.cleobundle.tar.gz');
    await exportPortableBundle({
      scope: 'project',
      projectRoot: root,
      outputPath: bundlePath,
      label: 'recovery',
      cleoHome: join(root, 'source-home'),
      configHome: join(root, 'source-config'),
    });
    expect(await detectBundleFormat(bundlePath)).toBe('v2');
    const target = join(root, 'moved');
    const file = join(target, '.cleo', 'project.json');
    const { stat } = await import('node:fs/promises');
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const imported = await importPortableBundle({
      bundlePath,
      cwd: root,
      target,
      cleoHome: join(root, 'destination-home'),
      configHome: join(root, 'destination-config'),
    });
    expect(imported.lossless).toBe(true);
    await closeAllDatabases();
    expect(await readFile(file)).toEqual(raw);
    const board = await computeFittedResumeBoard(target, { prs: false, mbx: false });
    expect(board.board.summary?.projectAnchors).toEqual({ ...original, projectRoot: target, file });
    expect(board.board.summary?.projectAnchors.index?.status).toBe('resolved');
    expect(board.board.projectHandoff?.sessionsRead).toBe(50);
    await closeAllDatabases();
    expect((await computeBriefing(target, {})).resume?.projectAnchors).toEqual({
      ...original,
      projectRoot: target,
      file,
    });
    expect(await readFile(file)).toEqual(raw);
  });
});

it('T15303 compact boards round-trip exact duplicates in place without changing the fitted page', async () => {
  const board = await computeResumeBoard(root, { limit: 3, prs: false, mbx: false });
  const handoff = board.projectHandoff;
  const stream = handoff.workstreams[0];
  const [first, second] = board.tasks.items;
  if (!stream || !first || !second) throw new Error('Missing page fixtures');
  handoff.openBlockers = Array.from({ length: 92 }, (_, i) => `T${9000 + i}`);
  handoff.workstreams = [
    { ...stream, openBlockers: [...handoff.openBlockers] },
    { ...stream, key: 'older', openBlockers: [...handoff.openBlockers].reverse() },
    { ...stream, key: 'shorter', openBlockers: handoff.openBlockers.slice(1) },
  ];
  const entry = {
    source: 'mbx' as const,
    at: AT,
    ref: 'mail-1',
    text: 'Keep the board intact '.repeat(8),
  };
  first.intent = { latest: { ...entry, ref: 'mail-2' }, sources: [entry] };
  second.intent = { latest: { ...entry }, sources: [entry] };
  const fit = await fitResumeBoard(board);
  const original = JSON.stringify(fit);
  const before = reads.length;
  const compact = compactResumeBoard(fit);
  expect(reads).toHaveLength(before);
  expect(JSON.stringify(fit)).toBe(original);
  expect(compact.estimatedTokens).toBe(estimateTokens(compact.board));
  expect(compact.estimatedTokens).toBeLessThan(fit.estimatedTokens);
  const copy = structuredClone(compact.board);
  const row = copy.projectHandoff?.workstreams[0];
  const intent = copy.tasks?.items[1]?.intent;
  if (!row || Array.isArray(row.openBlockers) || !intent?.latest || !('$ref' in intent.latest))
    throw new Error('Expected compact references');
  expect(row.openBlockers.$ref).toBe('#/projectHandoff/openBlockers');
  expect(intent.latest.$ref).toBe('#/tasks/items/1/intent/sources/0');
  const { extractByJsonPointer } = await import('../../dispatch/projection.js');
  expect(extractByJsonPointer(copy, row.openBlockers.$ref.slice(1))).toEqual(handoff.openBlockers);
  expect(extractByJsonPointer(copy, intent.latest.$ref.slice(1))).toEqual(entry);
  row.openBlockers = handoff.openBlockers;
  intent.latest = entry;
  expect(JSON.stringify(copy)).toBe(JSON.stringify(fit.board));

  const { projectHandoff, ...partial } = fit.board;
  const truncated = compactResumeBoard({
    ...fit,
    truncated: true,
    board: {
      ...partial,
      _truncated: true,
      _truncatedFields: ['projectHandoff'],
      _withheld: { projectHandoff: JSON.stringify(projectHandoff).length },
    },
  });
  expect(truncated.board).not.toHaveProperty('projectHandoff');
  expect(truncated.board._truncatedFields).toEqual(['projectHandoff']);
  expect(truncated.board.tasks?.items[1]?.intent?.latest).toEqual({
    $ref: '#/tasks/items/1/intent/sources/0',
  });
  expect(truncated.board.tasks?.coverage).toEqual(board.tasks.coverage);
  expect(truncated.truncated).toBe(true);
});

it('T15305 resolves only matching notes in the returned continuity rows, independent of order', async () => {
  const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
  const stream = board.projectHandoff.workstreams[0];
  const session = board.continuity[0];
  if (!stream || !session) throw new Error('Missing handoff fixture');
  const note = 'Verify the new PR head before resuming. '.repeat(12);
  const source = { ...session, note, endedAt: AT, agent: 'lead' };
  const target = { ...stream, sessionId: source.id, note, endedAt: AT, agent: source.agent };
  board.continuity = [{ ...source, id: 'other', note: 'short' }, source];
  board.projectHandoff.workstreams = [
    target,
    { ...target, sessionId: 'missing' },
    { ...target, note: note.trimEnd() },
    { ...target, endedAt: '2025-01-01T00:00:00.000Z' },
    { ...target, agent: 'different' },
    { ...target, sessionId: 'other', note: 'short' },
    { ...target, note: null },
  ];
  const fit = await fitResumeBoard(board);
  const original = JSON.stringify(fit);
  const compact = compactResumeBoard(fit);
  expect(JSON.stringify(fit)).toBe(original);
  expect(compact.estimatedTokens).toBeLessThan(fit.estimatedTokens);
  expect(compact.estimatedTokens).toBe(estimateTokens(compact.board));
  const copy = structuredClone(compact.board);
  const row = copy.projectHandoff?.workstreams[0];
  if (!row?.note || typeof row.note === 'string') throw new Error('Expected a note reference');
  expect(row.note.$ref).toBe('#/continuity/1/note');
  const { extractByJsonPointer } = await import('../../dispatch/projection.js');
  const resolved = extractByJsonPointer(copy, row.note.$ref.slice(1));
  if (typeof resolved !== 'string') throw new Error('Missing standalone note');
  row.note = resolved;
  expect(JSON.stringify(copy)).toBe(JSON.stringify(fit.board));

  const { continuity, projectHandoff, ...rest } = fit.board;
  for (const retained of [
    { continuity },
    { projectHandoff },
    { projectHandoff, continuity: continuity?.slice(0, 1) },
  ]) {
    const partial = { ...rest, ...retained, _truncated: true as const };
    const capped = compactResumeBoard({ ...fit, board: partial, truncated: true });
    expect(capped.board.projectHandoff).toEqual(partial.projectHandoff);
    expect(capped.board.continuity).toEqual(partial.continuity);
  }
});

it('T15303 compact boards leave short, empty or absent values inline', async () => {
  const board = await computeResumeBoard(root, { limit: 1, prs: false, mbx: false });
  board.projectHandoff.openBlockers = ['T1'];
  for (const row of board.projectHandoff.workstreams) row.openBlockers = ['T1'];
  for (const task of board.tasks.items) task.intent = { latest: null, sources: [] };
  const fit = await fitResumeBoard(board);
  expect(compactResumeBoard(fit)).toEqual(fit);
  const empty = { ...fit, board: {}, estimatedTokens: estimateTokens({}) };
  expect(compactResumeBoard(empty)).toEqual(empty);
});

describe('project anchors retain resume budget', () => {
  it('retains a usable first page with independent continuation when 50 tasks would hide the handoff', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ index: await anchorDocument() }));
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 55; i++)
      await accessor.upsertSingleTask(
        task('T' + (50000 + i), {
          position: -100 + i,
          title: 'task ' + i + ' ' + 'x'.repeat(1350),
          status: 'blocked',
        }),
      );
    await accessor.upsertSingleSession({
      ...session('ses_last_summary', 'ended'),
      endedAt: '2026-12-18T00:00:00Z',
      handoffJson: JSON.stringify({ lastTask: 'T50000', note: 'Keep the project board visible' }),
    });
    const opts = { readMergeQueue: async () => queue, mbx: false };
    const all = await computeResumeBoard(root, opts);
    const fit = await computeFittedResumeBoard(root, opts);
    expect(fit.withinBudget).toBe(true);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(RESUME_TOKEN_CEILING);
    expect(fit.board.summary).toEqual(all.summary);
    expect(fit.board.mergeQueue).toEqual(all.mergeQueue);
    expect(fit.board.mergeQueue?.prs).toMatchObject(queue.prs);
    expect(fit.board.projectHandoff?.workstreams).toEqual(all.projectHandoff.workstreams);
    expect(fit.board.spawnCommands).toEqual(all.spawnCommands);
    const first = fit.board.tasks;
    if (!first?.coverage.nextCursor) throw new Error('missing task cursor');
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(50);
    expect(first.items).toEqual(all.tasks.items.slice(0, first.items.length));
    expect(first.coverage).toMatchObject({
      total: all.tasks.coverage.total,
      returned: first.items.length,
    });
    const next = await computeResumeBoard(root, {
      ...opts,
      cursor: first.coverage.nextCursor,
      limit: 1,
    });
    expect(next.tasks.items[0]?.id).toBe(all.tasks.items[first.items.length]?.id);
    // An oversized first page can defer expensive merge checks. It must
    // distinguish a live PR list from a verified merge decision.
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args],
        {
          cwd: root,
          input: '',
        },
      );
    git('init', '-b', 'task/T9001');
    git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'base');
    const listed: ResumeMergeQueue = {
      available: false,
      listing: 'live',
      prs: queue.prs.map((pr) => ({
        ...pr,
        headRef: 'task/T9001',
        closes: ['T9002'],
        review: null,
        action: 'retry',
        reason: 'unchecked',
      })),
    };
    const finish = vi.fn(async (needed: boolean) => (needed ? queue : listed));
    const live = {
      ...opts,
      readMergeQueue: async () => ({ queue: listed, bodies: new Map(), finish }),
    };
    const preview = await computeFittedResumeBoard(root, live);
    expect(finish).toHaveBeenCalledExactlyOnceWith(false);
    expect(preview.board.mergeQueue).toMatchObject({
      ...listed,
      reason: expect.stringContaining('cleo resume --limit 1'),
    });
    expect(preview.board.warnings).toContainEqual(
      expect.stringContaining('merge queue: PR list only'),
    );
    expect(
      preview.board.git?.branches.find((row) => row.ref === 'refs/heads/task/T9001')?.prs,
    ).toContainEqual(
      expect.objectContaining({ number: 42, headSha: 'b'.repeat(40), review: null }),
    );
    expect(preview.board.git?.anomalies).toContainEqual({
      kind: 'closes-mismatch',
      pr: 42,
      taskId: 'T9001',
      closes: ['T9002'],
    });
    const checked = await computeFittedResumeBoard(root, { ...live, limit: 1 });
    expect(finish).toHaveBeenLastCalledWith(true);
    expect(checked.board.mergeQueue?.available).toBe(true);
    const explicit = { ...opts, limit: 1 };
    const small = await computeResumeBoard(root, explicit);
    expect(small.sections.projectHandoff.returned).toBeGreaterThan(0);
    const dense = await computeFittedResumeBoard(root, explicit, estimateTokens(small) - 120);
    expect(dense.withinBudget).toBe(true);
    expect(dense.board._withheld?.['projectHandoff']).toBeGreaterThan(0);
    expect(dense.board.sections?.projectHandoff).toEqual({
      ...small.sections.projectHandoff,
      returned: 0,
      truncated: true,
    });
  });
  it('reserves declaration, window, linked review and liveness uncertainty ahead of huge history and diagnostics', async () => {
    writeProjectResumeAnchors(root, ANCHOR_PROJECT, anchors({ index: await anchorDocument() }));
    const board = await computeResumeBoard(root, {
      limit: 2,
      mbx: false,
      readMergeQueue: async () => queue,
    });
    const anchor = board.summary.projectAnchors.roots[0]?.task;
    if (!anchor) throw new Error('missing root');
    anchor.linkedPrs = [
      {
        taskId: anchor.id,
        prNumber: 42,
        state: 'OPEN',
        headSha: 'b'.repeat(40),
        ciState: 'pending',
        refreshedAt: AT,
        staleVerdictCount: 1,
        verdicts: [
          {
            id: 'v',
            ac: 'AC1',
            verdict: 'met',
            reviewer: { sessionId: 's', agentId: null },
            headSha: 'a'.repeat(40),
            stale: true,
            createdAt: AT,
          },
        ],
      },
    ];
    anchor.title = 'source '.repeat(25000);
    board.warnings = ['diagnostic '.repeat(20000)];
    board.projectHandoff.openBlockers = ['history '.repeat(20000)];
    const fit = await fitResumeBoard(board);
    expect(fit.withinBudget).toBe(true);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(RESUME_TOKEN_CEILING);
    expect(fit.board.tasks).toEqual(board.tasks);
    expect(fit.board.summary?.projectAnchors).toMatchObject({
      sha256: board.summary.projectAnchors.sha256,
      authority: 'unassessed',
      conflicts: 'unassessed',
      roots: [
        { reference: { id: 'T9000' }, task: { liveness: 'unknown', linkedPrs: anchor.linkedPrs } },
      ],
      index: board.summary.projectAnchors.index,
      continuation: board.summary.projectAnchors.continuation,
    });
    expect(fit.board.summary?.open).toEqual(board.summary.open);
    expect(fit.board.warnings?.join(' ')).toContain('diagnostic');
    expect(JSON.stringify(fit.board)).toContain('cleo briefing inject --section resume');
    expect(fit.truncated).toBe(true);
    expect(board.warnings[0]?.length).toBeGreaterThan(100000);
  });
  it('never substitutes recent history for an invalid project source', async () => {
    await writeFile(join(root, '.cleo', 'project.json'), '{');
    const board = await computeResumeBoard(root, { limit: 1, mbx: false, prs: false });
    board.warnings = ['no source '.repeat(10000)];
    const fit = await fitResumeBoard(board);
    expect(fit.withinBudget).toBe(true);
    expect(fit.board.summary?.projectAnchors).toMatchObject({
      status: 'malformed',
      authority: 'unassessed',
      roots: [],
    });
    expect(fit.board.summary?.totals).toEqual(board.summary.totals);
    expect(fit.board.tasks?.coverage).toEqual(board.tasks.coverage);
  });
});

it('pages Git refs and five anomalies within the cold resume budget (T14994)', async () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], {
      cwd: root,
      encoding: 'utf8',
      input: '',
    }).trim();
  git('init', '-b', 'task/T9002');
  await writeFile(join(root, '.gitignore'), '.cleo/\n');
  git('add', '.gitignore');
  git('commit', '--no-gpg-sign', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const commit = (...parents: string[]) =>
    git('commit-tree', 'HEAD^{tree}', ...parents.flatMap((p) => ['-p', p]), '-m', 'fixture');
  const merged = commit(base);
  const main = commit(base, merged);
  const local = git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'unpushed');
  git('update-ref', 'HEAD', local);
  git('update-ref', 'refs/remotes/origin/main', main);
  git('update-ref', 'refs/heads/fix/T9001-old', merged);
  git('update-ref', 'refs/heads/task/T9001', base);
  git('update-ref', 'refs/remotes/origin/task/T9001', base);
  git('update-ref', 'refs/remotes/origin/task/T9002', main);
  git('update-ref', 'refs/remotes/origin/task/T9006', main);
  git('update-ref', 'refs/heads/unbound', base);
  git('update-ref', 'refs/remotes/origin/unbound', base);
  git('update-ref', 'refs/remotes/origin/release/v1', base);
  git('update-ref', 'refs/heads/develop', base);
  execFileSync('git', ['update-ref', '--stdin'], {
    cwd: root,
    input: Array.from(
      { length: 51 },
      (_, i) => `create refs/heads/task/T${20000 + i} ${base}\n`,
    ).join(''),
  });
  await writeFile(join(root, 'dirty'), 'dirty');
  const start = performance.now();
  const board = await computeResumeBoard(root, {
    readMergeQueue: async () => ({
      available: true,
      prs: queue.prs.map((pr) => ({ ...pr, headRef: 'task/T9002', closes: ['T9001'] })),
    }),
  });
  expect(performance.now() - start).toBeLessThan(2000);
  const envelope = { success: true, data: board, meta: { operation: 'resume.board' } };
  expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThan(64_000);
  expect(estimateTokens(envelope)).toBeLessThan(24_000);
  expect(board.tasks.items).toHaveLength(50);
  expect(board.git?.coverage).toMatchObject({
    total: 59,
    returned: 50,
    assessed: 50,
    unassessed: 0,
    truncated: true,
  });
  for (const limit of [1, 3, 10]) {
    const smaller = await computeResumeBoard(root, {
      limit,
      mbx: false,
      readMergeQueue: async () => ({
        available: true,
        prs: queue.prs.map((pr) => ({ ...pr, headRef: 'task/T9002', closes: ['T9001'] })),
      }),
    });
    expect(resizeResumeGitPage(board.git, limit)).toEqual(smaller.git);
  }
  const next = await computeResumeBoard(root, {
    gitCursor: board.git?.coverage.nextCursor ?? '',
    prs: false,
  });
  expect(next.git?.coverage).toMatchObject({
    total: 59,
    returned: 9,
    truncated: false,
    nextCursor: null,
  });
  await expect(computeResumeBoard(root, { gitCursor: 'nope', prs: false })).rejects.toThrow(
    'not a Git cursor',
  );
  const rows = [...(board.git?.branches ?? []), ...(next.git?.branches ?? [])];
  expect(new Set(rows.map((row) => row.ref)).size).toBe(59);
  expect(rows).toContainEqual(
    expect.objectContaining({ ref: 'refs/heads/unbound', upstream: 'refs/remotes/origin/unbound' }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({ ref: 'refs/heads/task/T9001', ownerLive: true, worktreePath: null }),
  );
  expect(board.git?.branches).toContainEqual(
    expect.objectContaining({
      ref: 'refs/heads/task/T9002',
      head: local,
      taskId: 'T9002',
      ownerLive: false,
      dirtyFiles: 1,
      ahead: 1,
      behind: 2,
      prs: [{ number: 42, headSha: 'b'.repeat(40), review: 'ready' }],
    }),
  );
  const anomalies = [...(board.git?.anomalies ?? []), ...(next.git?.anomalies ?? [])];
  expect(anomalies).toEqual(
    expect.arrayContaining([
      { kind: 'unbound-branch', ref: 'refs/heads/unbound' },
      { kind: 'merged-undeleted', ref: 'refs/heads/fix/T9001-old' },
      { kind: 'multi-branch-task', taskId: 'T9001', branches: ['fix/T9001-old', 'task/T9001'] },
      { kind: 'ownerless-dirty-worktree', path: expect.stringContaining('cleo-t14919-') },
      { kind: 'closes-mismatch', pr: 42, taskId: 'T9002', closes: ['T9001'] },
    ]),
  );
  expect(anomalies).toHaveLength(5);

  const bounded = await import('../../git/bounded-git.js');
  const run = bounded.runBoundedGit;
  const spy = vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async (args, options) => {
    if (args[0] === 'status')
      return {
        code: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        overflowed: false,
        spawnError: null,
      };
    return run(args, options);
  });
  try {
    const partial = await computeResumeBoard(root, { limit: 1, prs: false });
    const firstDeadline = spy.mock.calls[0]?.[1].deadline ?? 0;
    const statusDeadline = spy.mock.calls.find(([args]) => args[0] === 'status')?.[1].deadline;
    expect(statusDeadline).toBeGreaterThan(firstDeadline);
    expect(partial.git?.coverage).toMatchObject({
      assessed: 0,
      unassessed: 1,
      reasons: ['worktree status unavailable'],
    });
    expect(partial.git?.branches[0]).toMatchObject({
      dirtyFiles: null,
      unassessed: ['worktree status unavailable'],
      ahead: 1,
      behind: 2,
    });
  } finally {
    spy.mockRestore();
  }
});

it('T14971 pages every epic in order and refuses drift, ambiguous and malformed cursors', async () => {
  const accessor = await getTaskAccessor(root);
  const ids = Array.from({ length: 23 }, (_, i) => 'T' + (42000 + i));
  for (const id of ids) await accessor.upsertSingleTask(task(id, { type: 'epic' }));
  const board = await computeResumeBoard(root, {
    prs: false,
    mbx: false,
    gitPage: false,
    limit: 1,
  });
  const first = board.epics.coverage.nextCursor;
  expect(first).toMatch(/^epics\./);
  if (!first) throw Error('Expected epic continuation');
  expect(board.sections.epics.full).toBe(`cleo session board --cursor ${first}`);
  const seen = board.epics.items.map((e) => e.epicId);
  let cursor: string | null = first;
  while (cursor) {
    const result = await readResumeEpicPage(root, { cursor });
    if (!result.success) throw Error(result.error.message);
    const { items, coverage } = result.data.epics;
    expect(coverage.total).toBe(ids.length + 1);
    expect(coverage.returned).toBe(items.length);
    expect(coverage.truncated).toBe(Boolean(coverage.nextCursor));
    seen.push(...items.map((e) => e.epicId));
    expect(seen.length).toBeLessThanOrEqual(coverage.total);
    cursor = coverage.nextCursor;
  }
  expect(seen).toEqual(['T9000', ...ids]);
  for (const input of [
    { cursor: 'epics.' },
    { cursor: first, gitCursor: 'git' },
    { cursor: first, prs: true },
  ])
    expect(await readResumeEpicPage(root, input)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
  await accessor.upsertSingleTask(task('T99002', { parentId: 'T42022' }));
  expect(await readResumeEpicPage(root, { cursor: first })).toMatchObject({
    success: false,
    error: { code: 'E_CURSOR_STALE' },
  });
});

it('fits a default board on a store as large as cleocode, capping sections with pointers (T14994)', async () => {
  // cleocode at v2026.12.9: 294 open epics, 50+ paused claims, 64 unowned claims,
  // 20 handoff workstreams and more than 50 Git refs.
  const accessor = await getTaskAccessor(root);
  for (let i = 0; i < 25; i++)
    await accessor.upsertSingleSession({
      ...session(`ses_end${i}`, 'ended'),
      handoffJson: JSON.stringify({
        note: `Workstream ${i}: finished the reader, next wire the writer and rerun the gate`,
        lastTask: `T${30000 + i}`,
        nextSuggested: [`T${30100 + i}`, `T${30200 + i}`],
      }),
    });
  const db = getNativeTasksDb(root);
  if (!db) throw new Error('no store');
  const insert = db.prepare(
    `INSERT INTO tasks_tasks (id, title, description, status, priority, type, position, created_at,
       updated_at, claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at)
     VALUES (?, ?, '', ?, 'high', ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  for (let i = 0; i < 300; i++)
    insert.run(
      `T${40000 + i}`,
      `Epic ${i}: a long-running stream of related work items`,
      'pending',
      'epic',
      i,
      AT,
      AT,
      null,
      null,
      null,
      null,
    );
  for (let i = 0; i < 70; i++)
    insert.run(
      `T${41000 + i}`,
      `Paused ${i}: an agent claimed this and its session went away`,
      'active',
      'task',
      i,
      AT,
      AT,
      'ses_gone',
      `agent-${i}`,
      AT,
      PAST,
    );
  db.exec('COMMIT');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', ...args], {
      cwd: root,
      encoding: 'utf8',
      input: '',
    }).trim();
  git('init', '-b', 'main');
  await writeFile(join(root, '.gitignore'), '.cleo/\n');
  git('add', '.gitignore');
  git('commit', '--no-gpg-sign', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  execFileSync('git', ['update-ref', '--stdin'], {
    cwd: root,
    input: Array.from(
      { length: 80 },
      (_, i) =>
        [
          `create refs/heads/task/T${41000 + i} ${base}`,
          `create refs/remotes/origin/task/T${41000 + i} ${base}`,
        ].join('\n') + '\n',
    ).join(''),
  });

  const board = await computeResumeBoard(root, { prs: false });
  expect(estimateTokens(board)).toBeLessThan(RESUME_TOKEN_CEILING);
  expect(await fitResumeBoard(board)).toMatchObject({
    truncated: false,
    withinBudget: true,
    board,
  });

  // Over the ceiling, trailing sections are withheld and named; tasks and pointers stay.
  const fit = await fitResumeBoard(board, estimateTokens(board) - 500);
  expect(fit).toMatchObject({ truncated: true, withinBudget: true });
  expect(fit.board._truncated).toBe(true);
  expect(fit.board._truncatedFields?.length).toBeGreaterThan(0);
  expect(fit.board.tasks).toEqual(board.tasks);
  expect(fit.board.sections).toEqual(board.sections);
  expect(board.tasks.items).toHaveLength(50);
  expect(board.git?.branches).toHaveLength(50);
  expect(board.sections).toEqual({
    epics: {
      total: 301,
      returned: RESUME_SECTION_LIMIT,
      truncated: true,
      full: `cleo session board --cursor ${board.epics.coverage.nextCursor}`,
    },
    respawn: {
      total: 71,
      returned: RESUME_SECTION_LIMIT,
      truncated: true,
      full: 'cleo resume --state paused --limit 500',
    },
    unowned: expect.objectContaining({
      returned: RESUME_SECTION_LIMIT,
      truncated: true,
      full: 'cleo unclaim --unowned --dry-run',
    }),
    projectHandoff: expect.objectContaining({
      returned: RESUME_SECTION_LIMIT,
      truncated: true,
      full: 'cleo briefing inject --section projectHandoff --full',
    }),
  });
  expect(board.sections.unowned.total).toBeGreaterThanOrEqual(64);
  expect(board.sections.projectHandoff.total).toBeGreaterThanOrEqual(20);
  expect(board.epics.items).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.respawn).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.unowned.items).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.projectHandoff.workstreams).toHaveLength(RESUME_SECTION_LIMIT);

  // The PR summary still belongs on the task when there is no room for the queue.
  const listed = { available: false, prs: [{ ...queue.prs[0]!, tasks: ['T41000'] }] };
  const finish = vi.fn(async (needed: boolean) =>
    needed ? { ...listed, available: true } : listed,
  );
  const options = {
    mbx: false,
    readMergeQueue: async () => ({
      queue: listed,
      bodies: new Map([[42, 'Keep the fix.']]),
      finish,
    }),
  };
  const { sections, summary, tasks } = board;
  // Under pressure prefer a smaller consistent page over a count with no epic rows.
  const pressure = await computeFittedResumeBoard(
    root,
    options,
    estimateTokens({ sections, summary, tasks }) + 500,
  );
  expect(pressure.withinBudget).toBe(true);
  expect(pressure.board.epics?.items).toHaveLength(RESUME_SECTION_LIMIT);
  expect(pressure.board.sections?.epics.returned).toBe(pressure.board.epics?.items.length);
  const small = await computeFittedResumeBoard(
    root,
    options,
    estimateTokens({ sections, summary, tasks, epics: board.epics }) + 1000,
  );
  expect(finish).toHaveBeenLastCalledWith(false);
  expect(small.board.tasks?.items).toHaveLength(50);
  expect(small.board.epics).toEqual(board.epics);
  expect(small.board.mergeQueue).toBeUndefined();
  expect(small.board.git).toBeUndefined();
  expect(small.board.tasks?.items.find((row) => row.id === 'T41000')?.intent?.latest?.text).toBe(
    'Keep the fix.',
  );
  const full = await computeFittedResumeBoard(root, options);
  expect(finish).toHaveBeenLastCalledWith(true);
  expect(full.board.mergeQueue?.available).toBe(true);
  expect(full.board.tasks).toEqual(small.board.tasks);
});

it('fits one snapshot without repeating MBX, Git, PR or decision reads (T15001)', async () => {
  const accessor = await getTaskAccessor(root);
  const ids = Array.from({ length: 32 }, (_, i) => `T${50000 + i}`);
  for (const [i, id] of ids.entries()) {
    await accessor.upsertSingleTask(
      task(id, { status: 'blocked', position: -100 + i, title: `${id} ${'x'.repeat(6000)}` }),
    );
  }
  const git = await import('../resume-git.js');
  const intent = await import('../resume-intent.js');
  const gitRead = vi.spyOn(git, 'readResumeGit');
  const decisionRead = vi.spyOn(intent, 'readTaskDecisions');
  const mbxRead = vi.fn(async (id: string) => ({
    source: 'mbx' as const,
    at: AT,
    text: `Continue ${id}`,
    ref: `mbx:${id}`,
  }));
  const prRead = vi.fn(async () => queue);
  const options = {
    state: 'blocked' as const,
    limit: 32,
    readMbxIntent: mbxRead,
    readMergeQueue: prRead,
  };
  const legacyStart = performance.now();
  let legacyLimit = options.limit;
  let legacy = await fitResumeBoard(await computeResumeBoard(root, options), 8000);
  while (!legacy.withinBudget && legacyLimit > 1) {
    legacyLimit = Math.max(1, Math.floor(legacyLimit / 2));
    legacy = await fitResumeBoard(
      await computeResumeBoard(root, { ...options, limit: legacyLimit }),
      8000,
    );
  }
  const before = {
    ms: performance.now() - legacyStart,
    gitReads: gitRead.mock.calls.length,
    decisionReads: decisionRead.mock.calls.length,
    prReads: prRead.mock.calls.length,
    mbxReads: mbxRead.mock.calls.length,
  };
  expect(before.gitReads).toBeGreaterThan(1);
  gitRead.mockClear();
  decisionRead.mockClear();
  prRead.mockClear();
  mbxRead.mockClear();
  const snapshotStart = performance.now();
  const fit = await computeFittedResumeBoard(root, options, 8000);
  const after = {
    ms: performance.now() - snapshotStart,
    gitReads: gitRead.mock.calls.length,
    decisionReads: decisionRead.mock.calls.length,
    prReads: prRead.mock.calls.length,
    mbxReads: mbxRead.mock.calls.length,
  };
  expect(fit.withinBudget).toBe(true);
  expect(fit.board.tasks).toEqual(legacy.board.tasks);
  const page = fit.board.tasks;
  expect(page).toBeDefined();
  if (!page) throw new Error('task truth field was withheld');
  expect(page.coverage.limit).toBeLessThan(16);
  expect(page.coverage.returned).toBe(page.items.length);
  expect(page.coverage.total).toBe(34);
  expect(page.coverage.truncated).toBe(true);
  expect(page.coverage.nextCursor).not.toBeNull();
  expect(gitRead).toHaveBeenCalledTimes(1);
  expect(decisionRead).toHaveBeenCalledTimes(1);
  expect(prRead).toHaveBeenCalledTimes(1);
  expect(mbxRead.mock.calls.length).toBeGreaterThan(1);
  expect(new Set(mbxRead.mock.calls.map(([id]) => id)).size).toBe(mbxRead.mock.calls.length);
  expect(page.items[0]?.intent?.latest?.text).toBe(`Continue ${ids[0]}`);
  await mkdir(join(process.cwd(), 'temp'), { recursive: true });
  await writeFile(
    join(process.cwd(), 'temp', 'T15001-snapshot-benchmark.json'),
    JSON.stringify({
      fixture: '32 oversized blocked tasks, isolated SQLite/Git, stubbed MBX and PR reads',
      requestedLimit: options.limit,
      servedLimit: page.coverage.limit,
      tokenBudget: 8000,
      estimatedTokens: fit.estimatedTokens,
      taskPageUnchanged: true,
      before,
      after,
      limitation: 'One synthetic comparison; not an Axiom latency or 100x result',
    }),
  );

  const next = await computeResumeBoard(root, {
    state: 'blocked',
    limit: 500,
    cursor: page.coverage.nextCursor ?? undefined,
    prs: false,
    mbx: false,
  });
  const traversed = [...page.items, ...next.tasks.items].map((row) => row.id);
  expect(traversed).toEqual([...ids, 'T9000', 'T9004']);
  expect(new Set(traversed).size).toBe(page.coverage.total);
});

it('starts the mailbox before Git refs and GitHub settle and preserves the page on a source outage', async () => {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  const baseline = await computeResumeBoard(root, { prs: false, mbx: false });
  const bounded = await import('../../git/bounded-git.js');
  const run = bounded.runBoundedGit;
  const refs = Promise.withResolvers<void>();
  const queueRead = Promise.withResolvers<ResumeMergeQueue>();
  const mailbox = Promise.withResolvers<void>();
  const started = new Set<string>();
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async (args, options) => {
    if (args[0] === 'for-each-ref') {
      started.add('git');
      await refs.promise;
    }
    return run(args, options);
  });
  const pending = computeFittedResumeBoard(root, {
    readMergeQueue: async () => {
      started.add('gh');
      return queueRead.promise;
    },
    readMbxIntent: async () => {
      started.add('mbx');
      mailbox.resolve();
      throw new Error('no lease');
    },
  });
  await mailbox.promise;
  expect([...started].sort()).toEqual(['gh', 'git', 'mbx']);
  refs.resolve();
  queueRead.resolve({ available: false, reason: 'gh missing', prs: [] });
  const { board } = await pending;
  expect(board.tasks).toEqual(baseline.tasks);
  expect(board.warnings).toContain('merge queue: gh missing');
  expect(board.warnings).toContain('mbx threads: not read (no lease)');
});

it('bounds a stalled queue without suppressing the other intent sources', async () => {
  const baseline = await computeResumeBoard(root, { prs: false, mbx: false });
  const board = await computeResumeBoard(root, {
    readMergeQueue: async () => new Promise<never>(() => {}),
    readMbxIntent: async (id) => ({ source: 'mbx', text: id, ref: null, at: AT }),
  });
  expect(board.tasks.coverage).toEqual(baseline.tasks.coverage);
  expect(board.tasks.items.map((t) => t.id)).toEqual(baseline.tasks.items.map((t) => t.id));
  expect(board.tasks.items[0]?.intent?.sources.some((s) => s.source === 'mbx')).toBe(true);
  expect(board.warnings).toContain('merge queue: GitHub deadline exceeded');
});

it.skipIf(process.platform === 'win32')(
  'starts active-task mail while worktree listing and real gh are stalled, even with ready rows in the first ten',
  async ({ onTestFinished }) => {
    const bounded = await import('../../git/bounded-git.js');
    const paths = await import('@cleocode/paths');
    const platform = paths.getCleoPlatformPaths();
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({ ...platform, cache: root });
    await writeFile(join(root, 'gh'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    vi.stubEnv('PATH', root + ':' + process.env.PATH);
    vi.stubEnv('CLEO_GH_TIMEOUT_MS', '250');

    // A successful spawn can time out before the shell runs its first instruction.
    const launches = channel('child_process');
    const children: ChildProcess[] = [];
    const observe = (event: unknown) => {
      if (
        event &&
        typeof event === 'object' &&
        'process' in event &&
        event.process instanceof ChildProcess
      )
        children.push(event.process);
    };
    launches.subscribe(observe);
    onTestFinished(() => {
      launches.unsubscribe(observe);
    });

    const worktreeStarted = Promise.withResolvers<void>();
    const worktreeGate = Promise.withResolvers<void>();
    const mailboxStarted = Promise.withResolvers<void>();
    const mbxIds: string[] = [];
    vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => {
      if (verb === 'worktree') worktreeStarted.resolve();
      if (verb === 'worktree' || verb === 'for-each-ref') await worktreeGate.promise;
      return {
        code: 128,
        stdout: '',
        stderr: 'stalled',
        timedOut: true,
        overflowed: false,
        spawnError: null,
      };
    });

    const pending = computeFittedResumeBoard(root, {
      reconcile: true,
      readMbxIntent: async (id) => {
        mbxIds.push(id);
        mailboxStarted.resolve();
        return { source: 'mbx', text: `mail for ${id}`, ref: null, at: AT };
      },
    });
    // Ready tasks without a wait (T9005, T20000...) appear in the first ten rows,
    // yet active-task mail must start before worktree listing settles.
    await Promise.all([worktreeStarted.promise, mailboxStarted.promise]);
    expect(mbxIds).toContain('T9001');
    worktreeGate.resolve();
    const { board } = await pending;
    const gh = children.find(
      (child) => child.spawnfile === 'gh' && child.spawnargs.slice(1, 3).join(' ') === 'pr list',
    );
    expect(gh?.pid, board.warnings.join('\n')).toBeGreaterThan(0);
    expect(gh?.killed).toBe(true);
    expect(board.tasks?.items.find((t) => t.id === 'T9001')?.intent?.latest?.text).toBe(
      'mail for T9001',
    );
    expect(board.warnings).toContain('merge queue: GitHub deadline exceeded');
  },
);

it('runs orphan reconciliation asynchronously with its own deadline without blocking mail or calling gitSync', async () => {
  const accessor = await getTaskAccessor(root);
  const { bindTerminalToSession } = await import('../../store/session-store.js');
  const worktreeLocate = await import('@cleocode/worktree/worktree-locate.js');
  const bounded = await import('../../git/bounded-git.js');
  const syncSpy = vi.spyOn(worktreeLocate, 'readWorktreePorcelain');
  const orphanId = 'ses_20261216100000_stall1';
  const past = Date.now() - 10 * 60_000;
  await accessor.upsertSingleSession({
    id: orphanId,
    name: 'stalled-orphan',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: 'T20001', setAt: new Date(past).toISOString() },
    startedAt: new Date(past).toISOString(),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session);
  await accessor.claimTask('T20001', {
    sessionId: orphanId,
    agentId: 'orphan-agent',
    mode: 'acquire',
  });
  await bindTerminalToSession(orphanId, root, [
    { key: 'worktree:/w/T20001', source: 'cwd', kind: 'worktree' },
    {
      key: 'harness:claude:1@1|env:CLAUDE_CODE_SESSION_ID=dead',
      source: 'process',
      kind: 'harness',
    },
  ]);

  const gitGate = Promise.withResolvers<void>();
  const mailStarted = Promise.withResolvers<void>();
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => {
    if (verb === 'worktree') await gitGate.promise;
    return {
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      overflowed: false,
      spawnError: null,
    };
  });

  const pending = computeResumeBoard(root, {
    prs: false,
    reconcile: true,
    reconcileOptions: {
      now: Date.now(),
      deadline: Date.now() + 120,
      isHarnessLive: () => false,
      keys: [],
      callerSessionId: 'ses_live',
    },
    readMbxIntent: async (id) => {
      mailStarted.resolve();
      return { source: 'mbx', text: id, ref: null, at: AT };
    },
  });
  await mailStarted.promise;
  // Release after the reconcile deadline so the board's own checkout read completes.
  const release = setTimeout(() => gitGate.resolve(), 180);
  try {
    const board = await pending;
    expect(syncSpy).not.toHaveBeenCalled();
    expect(board.warnings).toContain('session recovery: deadline exceeded');
    expect(board.tasks.items).toHaveLength(50);
    expect(board.tasks.items[0]?.intent?.sources.some((s) => s.source === 'mbx')).toBe(true);
  } finally {
    clearTimeout(release);
    gitGate.resolve();
  }
});

it('preserves existing notes on ready tasks with a branch when checkout listing fails', async () => {
  const accessor = await getTaskAccessor(root);
  const existing = await accessor.loadSingleTask('T9005');
  if (!existing) throw new Error('missing T9005');
  await accessor.upsertSingleTask({
    ...existing,
    notes: ['2026-12-16 20:00:00 UTC: ready task note to keep'],
  });
  const bounded = await import('../../git/bounded-git.js');
  const headSha = 'c'.repeat(40);
  const branchSpy = vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => ({
    code: 0,
    stdout:
      verb === 'worktree'
        ? `worktree ${join(root, 'wt-T9005')}\nHEAD ${headSha}\nbranch refs/heads/task/T9005\n\n`
        : verb === 'for-each-ref'
          ? `refs/heads/task/T9005 ${headSha}\nrefs/remotes/origin/main ${headSha}`
          : '',
    stderr: '',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  }));
  const baseline = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(baseline.tasks.items.find((t) => t.id === 'T9005')?.branch?.branch).toBe('task/T9005');
  expect(baseline.tasks.items.find((t) => t.id === 'T9005')?.intent?.latest?.text).toBe(
    'ready task note to keep',
  );
  expect(baseline.tasks.items.find((t) => t.id === 'T20000')?.intent).toBeNull();

  branchSpy.mockResolvedValue({
    code: 128,
    stdout: '',
    stderr: 'fatal: worktree list failed',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  });
  const degraded = await computeResumeBoard(root, { prs: false, mbx: false });
  expect(degraded.warnings).toContain('worktrees: git worktree list unavailable');
  expect(degraded.tasks.items.find((t) => t.id === 'T9005')?.intent?.latest?.text).toBe(
    'ready task note to keep',
  );
  expect(degraded.tasks.items.find((t) => t.id === 'T20000')?.intent).toBeNull();
});

it('collapses per-path git probe failures into one warning so a nearly full page is not halved', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const trees = Array.from(
    { length: 42 },
    (_, i) =>
      `worktree ${join(root, 'very-long-worktree-directory-name-for-budget-pressure', 'checkout-' + i, 'T' + i)}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/task/T${i}\n\n`,
  ).join('');
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => ({
    code: verb === 'status' ? 128 : 0,
    stdout:
      verb === 'worktree'
        ? trees
        : verb === 'for-each-ref'
          ? 'refs/remotes/origin/main ' + 'b'.repeat(40)
          : verb === 'rev-list'
            ? '1 0'
            : '',
    stderr: verb === 'status' ? 'fatal: status failed' : '',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  }));
  const clean = await computeResumeBoard(root, { prs: false, mbx: false });
  const gitWarnings = clean.warnings.filter((w) => w.startsWith('git '));
  expect(gitWarnings).toEqual(['git probes unavailable: status (42 checkouts)']);
  const { sections, summary, tasks, epics } = clean;
  const tightBudget =
    estimateTokens({ sections, summary, tasks, epics, warnings: clean.warnings }) + 400;
  const spy = vi.mocked(bounded.runBoundedGit);
  spy.mockClear();
  const fit = await computeFittedResumeBoard(root, { prs: false, mbx: false }, tightBudget);
  expect(fit.withinBudget).toBe(true);
  expect(fit.board.tasks?.items).toHaveLength(50);
  expect(fit.board.git).toBeUndefined();
  expect(spy.mock.calls.some(([[verb]]) => verb === 'status')).toBe(false);
  expect(fit.board.warnings?.filter((w) => w.startsWith('git '))).toEqual([]);
  // Explicit continuation must also defer probes when the Git section won't fit.
  const cursor = fit.board.tasks?.coverage.nextCursor;
  expect(cursor).toBeTruthy();
  const next = await computeFittedResumeBoard(
    root,
    { prs: false, mbx: false, limit: 50, cursor: cursor ?? '' },
    tightBudget,
  );
  expect(next.withinBudget).toBe(true);
  expect(next.board.tasks?.items).toHaveLength(50);
  expect(next.board.git).toBeUndefined();
  expect(spy.mock.calls.some(([[verb]]) => verb === 'status')).toBe(false);
});

it('walks 500 task rows without repeating checkout probes for hidden Git pages (T15329)', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const head = 'a'.repeat(40);
  // Long synthetic paths force the separate Git page over budget on every read.
  const trees = Array.from({ length: 50 }, (_, i) => {
    const path = join(root, 'nested/'.repeat(300), 'tree-' + i);
    return `worktree ${path}\nHEAD ${head}\nbranch refs/heads/task/T${80000 + i}\n\n`;
  }).join('');
  let probes = 0;
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => {
    if (verb === 'status') probes++;
    const stdout =
      verb === 'worktree'
        ? trees
        : verb === 'for-each-ref'
          ? 'refs/remotes/origin/main ' + head
          : '';
    return { code: 0, stdout, stderr: '', timedOut: false, overflowed: false, spawnError: null };
  });

  async function walk(mode: 'eager' | 'fitted' | 'skip') {
    probes = 0;
    const hash = createHash('sha256');
    const ids = new Set<string>();
    const times: number[] = [];
    let bytes = 0;
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const options = { state: 'ready' as const, limit: 50, cursor, prs: false, mbx: false };
      const start = performance.now();
      // The eager reference assesses the entire requested page before fitting it.
      const fit =
        mode === 'eager'
          ? await fitResumeBoard(await computeResumeBoard(root, options))
          : await computeFittedResumeBoard(root, { ...options, gitPage: mode !== 'skip' });
      const payload = JSON.stringify(fit.board);
      times.push(performance.now() - start);
      bytes += Buffer.byteLength(payload);
      expect(fit.withinBudget).toBe(true);
      if (mode !== 'skip') expect(fit.board.git).toBeUndefined();
      const tasks = fit.board.tasks;
      if (!tasks?.coverage.nextCursor) throw new Error('expected a full task page with a cursor');
      cursor = tasks.coverage.nextCursor;
      hash.update(JSON.stringify(tasks));
      for (const row of tasks.items) ids.add(row.id);
    }
    expect(ids.size).toBe(500);
    times.sort((a, b) => a - b);
    const totalMs = times.reduce((sum, ms) => sum + ms, 0);
    // Timing is descriptive only. Mock status calls are free on this fixture.
    console.info(
      'T15329 synthetic',
      JSON.stringify({ mode, totalMs, p50Ms: times[4], p95Ms: times[9], bytes, probes }),
    );
    return { digest: hash.digest('hex'), probes };
  }
  const eager = await walk('eager');
  expect(eager.probes).toBe(500);
  for (const mode of ['fitted', 'skip'] as const) {
    expect(await walk(mode)).toEqual({ digest: eager.digest, probes: 0 });
  }
});

it('still reads mail for branch- and PR-backed ready tasks when legacy AgentMBX emits a scope warning', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const mbx = await import('../../orchestrate/agentmbx.js');
  const headSha = 'd'.repeat(40);
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => ({
    code: 0,
    stdout:
      verb === 'worktree'
        ? `worktree ${join(root, 'wt-T9005')}\nHEAD ${headSha}\nbranch refs/heads/task/T9005\n\n`
        : verb === 'for-each-ref'
          ? `refs/heads/task/T9005 ${headSha}\nrefs/remotes/origin/main ${headSha}`
          : '',
    stderr: '',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  }));
  await linkTaskPr(
    root,
    { taskId: 'T20000', prNumber: 77 },
    { readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }) },
    { CLEO_AGENT_ID: 'agent-live' },
  );

  const searched: string[] = [];
  const legacyRun: MbxRunner = async (args) => {
    if (args[0] === 'inbox' && args[1] === '--backlog') {
      return { missing: false, exitCode: 2, stdout: '', stderr: "Unknown option '--backlog'" };
    }
    if (args.includes('--tasks')) {
      return { missing: false, exitCode: 2, stdout: '', stderr: "Unknown option '--tasks'" };
    }
    const taskId = args[1] ?? '';
    searched.push(taskId);
    if (taskId === 'T9001') {
      return {
        missing: false,
        exitCode: 0,
        stdout:
          '01MA8TXKMD2FHB58SV8ABYAGJ1  2026-12-20T04:20Z  peer@host → me@host  [message]  Active T9001 mail',
        stderr: '',
      };
    }
    if (taskId === 'T9005') {
      return {
        missing: false,
        exitCode: 0,
        stdout:
          '01MA8TXKMD2FHB58SV8ABYAGJ2  2026-12-20T04:21Z  peer@host → me@host  [message]  Branch-backed ready T9005 mail',
        stderr: '',
      };
    }
    if (taskId === 'T20000') {
      return {
        missing: false,
        exitCode: 0,
        stdout:
          '01MA8TXKMD2FHB58SV8ABYAGJ3  2026-12-20T04:22Z  peer@host → me@host  [message]  PR-backed ready T20000 mail',
        stderr: '',
      };
    }
    return { missing: false, exitCode: 0, stdout: '[]', stderr: '' };
  };
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(legacyRun);

  const board = await computeResumeBoard(root, { prs: false });
  expect(board.mail?.backlog).toEqual({ state: 'unknown', reason: 'unavailable' });
  expect(searched).toContain('T9001');
  expect(searched).toContain('T9005');
  expect(searched).toContain('T20000');
  expect(board.tasks.items.find((t) => t.id === 'T9001')?.intent?.sources).toContainEqual(
    expect.objectContaining({ source: 'mbx', text: 'peer@host: Active T9001 mail' }),
  );
  expect(board.tasks.items.find((t) => t.id === 'T9005')?.intent?.sources).toContainEqual(
    expect.objectContaining({ source: 'mbx', text: 'peer@host: Branch-backed ready T9005 mail' }),
  );
  expect(board.tasks.items.find((t) => t.id === 'T20000')?.intent?.sources).toContainEqual(
    expect.objectContaining({ source: 'mbx', text: 'peer@host: PR-backed ready T20000 mail' }),
  );
  const scopeWarnings = board.warnings.filter((w) => w.includes('cannot verify project scope'));
  expect(scopeWarnings).toHaveLength(1);

  // Contrast: a fatal global outage (e.g. unbound lease) still skips the follow-up fetch.
  searched.length = 0;
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(async (args) => {
    if (args.includes('--tasks')) {
      return { missing: false, exitCode: 2, stdout: '', stderr: "Unknown option '--tasks'" };
    }
    if (args[0] === 'search') searched.push(args[1] ?? '');
    return {
      missing: false,
      exitCode: 1,
      stdout: '',
      stderr: 'agentmbx: no current identity lease belongs to this caller.',
    };
  });
  const outage = await computeResumeBoard(root, { prs: false });
  expect(outage.mail?.backlog).toEqual({ state: 'unknown', reason: 'unbound' });
  expect(outage.mail?.mcp).toMatch(/mailbox unbound.*mbx_whoami.*expected_epoch/);
  expect(outage.mail?.cli).toBe('cleo session board --lead');
  expect(searched).toEqual(['T9001']);
  expect(outage.warnings.filter((w) => w.includes('no current mailbox lease'))).toHaveLength(1);
});

it.skipIf(process.platform === 'win32')(
  'runs gh pr list in resolveEvidenceExecutionRoot for CLEO_EVIDENCE_GIT_ROOT, evidence.gitRoot, and nested repos',
  async () => {
    const { realpath } = await import('node:fs/promises');
    const paths = await import('@cleocode/paths');
    const platform = paths.getCleoPlatformPaths();
    const bounded = await import('../../git/bounded-git.js');
    vi.spyOn(bounded, 'runBoundedGit').mockResolvedValue({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      overflowed: false,
      spawnError: null,
    });

    const binDir = join(root, 'fake-gh-bin');
    const cwdLog = join(root, 'gh-cwd.log');
    await mkdir(binDir, { recursive: true });
    const prPayload = JSON.stringify([
      {
        number: 88,
        headRefOid: 'e'.repeat(40),
        headRefName: 'task/T9001',
        isCrossRepository: false,
        body: 'Closes: T9001 AC1',
        labels: [],
      },
    ]);
    await writeFile(
      join(binDir, 'gh'),
      `#!/bin/sh
if [ "$1 $2" = "pr list" ]; then
  pwd -P >> ${JSON.stringify(cwdLog)}
  printf '%s' ${JSON.stringify(prPayload)}
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);

    const makeRepo = async (dir: string) => {
      await mkdir(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir });
      return realpath(dir);
    };

    // 1. Nested single child git repository under a non-git CLEO root.
    const nestedDir = await makeRepo(join(root, 'nested-repo'));
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({
      ...platform,
      cache: join(root, 'cache-nested'),
    });
    const nestedBoard = await computeResumeBoard(root, { mbx: false });
    expect(nestedBoard.mergeQueue.prs.map((p) => p.number)).toEqual([88]);

    // 2. Declared evidence.gitRoot in .cleo/project-context.json.
    const configuredDir = await makeRepo(join(root, 'configured-repo'));
    await writeFile(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { gitRoot: 'configured-repo' } }),
    );
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({
      ...platform,
      cache: join(root, 'cache-config'),
    });
    const configBoard = await computeResumeBoard(root, { mbx: false });
    expect(configBoard.mergeQueue.prs.map((p) => p.number)).toEqual([88]);

    // 3. Explicit CLEO_EVIDENCE_GIT_ROOT env override.
    const envDir = await makeRepo(join(root, 'env-repo'));
    vi.stubEnv('CLEO_EVIDENCE_GIT_ROOT', envDir);
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({
      ...platform,
      cache: join(root, 'cache-env'),
    });
    const envBoard = await computeResumeBoard(root, { mbx: false });
    expect(envBoard.mergeQueue.prs.map((p) => p.number)).toEqual([88]);

    const recordedCwds = (await readFile(cwdLog, 'utf8')).trim().split('\n');
    expect(recordedCwds).toEqual([nestedDir, configuredDir, envDir]);
  },
);

it('probes just the fitted checkout page and returns the same records as an explicit page (T15293)', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const paths = Array.from({ length: 58 }, (_, i) =>
    join(root, 'tree-' + String(i).padStart(2, '0')),
  );
  const head = 'a'.repeat(40);
  const trees = paths
    .map((path, i) => `worktree ${path}\nHEAD ${head}\nbranch refs/heads/task/T${61000 + i}\n\n`)
    .reverse()
    .join('');
  const probes: string[] = [];
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb], { cwd }) => {
    if (verb === 'status') probes.push(cwd);
    const timedOut = verb === 'status' && (cwd === paths[2] || cwd === paths[49]);
    const stdout =
      verb === 'worktree'
        ? trees
        : verb === 'for-each-ref'
          ? 'refs/remotes/origin/main ' + head
          : verb === 'status' && cwd === paths[0]
            ? '? draft.txt\0'
            : '';
    return {
      code: timedOut ? null : 0,
      stdout,
      stderr: '',
      timedOut,
      overflowed: false,
      spawnError: null,
    };
  });
  const options = {
    mbx: false,
    readMergeQueue: async () => ({
      available: true,
      prs: queue.prs
        .slice(0, 1)
        .map((pr) => ({ ...pr, headRef: 'task/T61000', closes: ['T9001'] })),
    }),
  };
  // An unpressured page keeps the normal default. PR joins belong to the final records once.
  const small = await computeFittedResumeBoard(root, { ...options, state: 'active' });
  expect(small.board.git?.coverage.returned).toBe(50);
  expect(probes.sort()).toEqual(paths.slice(0, 50));
  expect(small.board.git?.branches[0]?.prs).toHaveLength(1);
  expect(small.board.git?.anomalies.filter((a) => a.kind === 'closes-mismatch')).toHaveLength(1);
  probes.length = 0;
  const accessor = await getTaskAccessor(root);
  for (let i = 0; i < 50; i++) {
    const id = 'T' + (61000 + i);
    await accessor.upsertSingleTask(
      task(id, { status: 'blocked', position: -100 + i, title: id + ' ' + 'x'.repeat(1300) }),
    );
  }
  const { board, withinBudget } = await computeFittedResumeBoard(root, options);
  expect(withinBudget).toBe(true);
  const limit = board.tasks?.coverage.limit;
  expect(limit).toBe(25);
  expect(probes.sort()).toEqual(paths.slice(0, limit));
  expect(board.git?.branches[0]?.dirtyFiles).toBe(1);
  expect(board.git?.coverage).toMatchObject({
    returned: limit,
    assessed: 24,
    unassessed: 1,
    truncated: true,
  });
  expect(board.warnings).toContain('git probes unavailable: status (1 checkout)');
  probes.length = 0;
  const explicit = await computeResumeBoard(root, { ...options, limit: 25 });
  expect(board.tasks).toEqual(explicit.tasks);
  expect(board.git).toEqual(explicit.git);
  expect(probes.sort()).toEqual(paths.slice(0, 25));
  probes.length = 0;
  const next = await computeResumeBoard(root, {
    ...options,
    limit: 25,
    gitCursor: board.git?.coverage.nextCursor ?? '',
  });
  expect(next.git.branches[0]?.worktreePath).toBe(paths[25]);
  expect(probes.sort()).toEqual(paths.slice(25, 50));
  probes.length = 0;
  const cursor = board.tasks?.coverage.nextCursor ?? '';
  const query = { ...options, cursor, limit: 25 };
  const continuation = await computeFittedResumeBoard(root, query);
  expect(probes.length).toBe(continuation.board.git?.coverage.returned ?? 0);
  probes.length = 0;
  const spy = vi.mocked(bounded.runBoundedGit);
  spy.mockClear();
  const skipped = await computeFittedResumeBoard(root, { ...query, gitPage: false });
  expect(skipped.board.tasks).toEqual(continuation.board.tasks);
  expect(skipped.board.tasks?.items.find((task) => task.id === 'T61025')?.branch).toEqual({
    branch: 'task/T61025',
    head,
    worktreePath: paths[25],
  });
  expect(skipped.board.git?.coverage).toMatchObject({
    returned: 0,
    unassessed: 1,
    reasons: ['Git page skipped (--no-git-page)'],
  });
  expect(spy.mock.calls.map(([[verb]]) => verb)).toContain('worktree');
  expect(spy.mock.calls.some(([[verb]]) => verb === 'for-each-ref')).toBe(false);
  expect(probes).toEqual([]);
  await expect(
    computeFittedResumeBoard(root, { ...query, gitPage: false, gitCursor: 'invalid' }),
  ).rejects.toThrow('A Git cursor requires the Git page');
});

it('skips history reads when a ref-only Git page is withheld (T15329)', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const head = 'a'.repeat(40);
  const refs = Array.from(
    { length: 50 },
    (_, i) => `refs/heads/${'long-name/'.repeat(240)}${i} ${head}`,
  );
  refs.push('refs/remotes/origin/main ' + head);
  const run = vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb]) => ({
    code: 0,
    stdout: verb === 'for-each-ref' ? refs.join('\n') : '',
    stderr: '',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  }));
  const result = await computeFittedResumeBoard(root, { limit: 50, prs: false, mbx: false });
  expect(result.withinBudget).toBe(true);
  expect(result.board.git).toBeUndefined();
  const verbs = run.mock.calls.map(([[verb]]) => verb);
  expect(verbs.filter((v) => v === 'for-each-ref')).toHaveLength(1);
  expect(verbs).not.toContain('rev-list');
  expect(verbs).not.toContain('status');
});

for (const [failure, warning] of [
  ['omitted', null],
  ['visible', 'status (1 checkout)'],
  ['inventory', 'for-each-ref'],
  ['history', 'rev-list'],
  ['shared', 'rev-list'],
] as const) {
  it(`scopes ${failure} Git failures to the final page after late shrink (T15294, T15295)`, async () => {
    const bounded = await import('../../git/bounded-git.js');
    // A path appears once in the preview and again in its dirty-worktree
    // anomaly. Make only the second copy push the board over the normal cap.
    const paths = Array.from({ length: 58 }, (_, i) =>
      join(root, 'nested-directory/'.repeat(56), 'tree-' + String(i).padStart(2, '0')),
    );
    const base = 'a'.repeat(40);
    const trees = paths
      .map(
        (path, i) =>
          `worktree ${path}\nHEAD ${i === 49 || (i === 2 && failure === 'shared') ? 'b'.repeat(40) : base}\nbranch refs/heads/task/T${66000 + i}\n\n`,
      )
      .join('');
    const probes: string[] = [];
    vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb, flag], { cwd }) => {
      if (verb === 'status') probes.push(cwd);
      const timedOut =
        (verb === 'status' && (cwd === paths[49] || (failure === 'visible' && cwd === paths[1]))) ||
        (verb === 'for-each-ref' && failure === 'inventory') ||
        (verb === 'rev-list' && (flag === '--left-right' || failure === 'history'));
      const stdout =
        verb === 'worktree'
          ? trees
          : verb === 'for-each-ref'
            ? 'refs/remotes/origin/main ' + base
            : verb === 'status'
              ? '? note.txt\0'
              : '';
      return {
        code: timedOut ? null : 0,
        stdout,
        stderr: '',
        timedOut,
        overflowed: false,
        spawnError: null,
      };
    });
    const options = { prs: false, mbx: false, state: 'active' as const };
    const { board, withinBudget } = await computeFittedResumeBoard(root, options);
    expect(withinBudget).toBe(true);
    expect(probes.sort()).toEqual(paths.slice(0, 50)); // a late fit, with no second probe pass
    expect(board.tasks?.coverage.limit).toBe(25);
    expect(board.git?.coverage.returned).toBe(25);
    expect(board.git?.coverage.nextCursor).toBeTruthy();
    const expected = await computeResumeBoard(root, { ...options, limit: 25 });
    expect(board.warnings?.filter((w) => w.startsWith('git probes unavailable:'))).toEqual(
      warning ? [`git probes unavailable: ${warning}`] : [],
    );
    expect(board.warnings).toEqual(expected.warnings);
    expect(board.git).toEqual(expected.git);
    expect(board.tasks).toEqual(expected.tasks);
  });
}

it('gives each checkout its own probe deadline even after earlier waves took three seconds', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const { readResumeGit } = await import('../resume-git.js');
  const db = getNativeTasksDb(root);
  if (!db) throw new Error('no store');
  const trees = Array.from(
    { length: 42 },
    (_, i) =>
      `worktree ${join(root, 'tree' + i)}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/task/T${i}\n\n`,
  ).join('');
  let now = Date.now();
  let probes = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async ([verb], { deadline }) => {
    // Six checkouts per wave. None of the individual reads takes over 600 ms.
    if (verb === 'status' && ++probes % 6 === 0) now += 600;
    const timedOut = now >= deadline;
    const stdout =
      verb === 'worktree'
        ? trees
        : verb === 'for-each-ref'
          ? 'refs/remotes/origin/main ' + 'b'.repeat(40)
          : verb === 'rev-list'
            ? '1 0'
            : '';
    return {
      code: timedOut ? null : 0,
      stdout,
      stderr: '',
      timedOut,
      overflowed: false,
      spawnError: null,
    };
  });
  const warnings: string[] = [];
  const { git } = await readResumeGit(root, db, AT, warnings, 50, '');
  expect(probes).toBe(42);
  expect(warnings).toEqual([]);
  expect(
    git.branches
      .filter((row) => row.worktreePath)
      .every((row) => row.dirtyFiles === 0 && row.ahead === 1),
  ).toBe(true);
});

it('reports a Git read that failed completely as unassessed (T14994)', async () => {
  const bounded = await import('../../git/bounded-git.js');
  const spy = vi.spyOn(bounded, 'runBoundedGit').mockResolvedValue({
    code: 128,
    stdout: '',
    stderr: 'fatal: not a git repository',
    timedOut: false,
    overflowed: false,
    spawnError: null,
  });
  try {
    const board = await computeResumeBoard(root, { prs: false });
    expect(board.git.coverage).toMatchObject({ total: 0, assessed: 0, unassessed: 1 });
    expect(board.git.coverage.reasons).toHaveLength(1);
    expect(board.git.coverage.reasons[0]).toMatch(/^worktrees: |^ref inventory unavailable$/);
    expect(resizeResumeGitPage(board.git, 1)).toEqual({
      ...board.git,
      coverage: { ...board.git.coverage, limit: 1 },
    });
  } finally {
    spy.mockRestore();
  }
});

describe('independent PR navigation (T15278)', () => {
  const head = 'a'.repeat(40);
  const fixture = {
    number: 42,
    headRefOid: head,
    headRefName: 'task/T9002',
    isCrossRepository: false,
    body: 'Closes: T9001 AC1\nRefs: T9002 AC1',
    isDraft: true,
    baseRefName: 'main',
    files: [{ path: 'db/0001_prior.sql', changeType: 'MODIFIED' }],
  };
  const navigation = {
    number: 42,
    headSha: head,
    headRef: 'task/T9002',
    tasks: ['T9001', 'T9002'],
    closes: ['T9001'],
  };

  async function snapshot(
    mode:
      | 'live'
      | 'actions'
      | 'both'
      | 'list'
      | 'empty'
      | 'disabled'
      | 'capped'
      | 'capped-outage'
      | 'concurrent',
  ) {
    const calls = join(root, 'gh-calls');
    const rows =
      mode === 'empty'
        ? []
        : mode === 'capped' || mode === 'capped-outage'
          ? Array.from({ length: 100 }, (_, i) => ({ ...fixture, number: i + 1 }))
          : [fixture];
    await writeFile(calls, '');
    await writeFile(
      join(root, 'gh'),
      `#!/bin/sh
echo "$1 $2" >> "${calls}"
case "$1 $2" in
  'repo view')
    ${
      mode === 'concurrent'
        ? `
    touch "${calls}.started"
    n=0
    while [ ! -f "${calls}.ready" ]; do
      n=$((n+1))
      if [ "$n" -ge 100 ]; then echo "node event loop blocked" >&2; exit 1; fi
      sleep 0.02
    done`
        : ''
    }
    echo main ;;
  'pr list') ${mode === 'both' || mode === 'list' ? 'echo "listing failed" >&2; exit 1' : `printf '%s' '${JSON.stringify(rows)}'`} ;;
  'api '*actions/runs*) ${mode === 'actions' || mode === 'capped-outage' || mode === 'both' ? 'echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1' : 'exit 0'} ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', root + ':' + process.env.PATH);
    const board = await computeResumeBoard(root, {
      prs: mode !== 'disabled',
      // Run the real evaluator in this process. Vitest transforms TypeScript imports
      // here but not in the production evaluator fork. Exercise its parent separately.
      readMergeQueue: (projectRoot) => readMergeQueue(projectRoot),
      mbx: false,
      reconcile: false,
    });
    const reads = (await readFile(calls, 'utf8')).split('\n').filter(Boolean);
    expect(reads.filter((x) => x === 'pr list')).toHaveLength(mode === 'disabled' ? 0 : 1);
    // The current reader lists heads first. No evaluation is safe if that fails.
    expect(reads.filter((x) => x === 'repo view')).toHaveLength(
      ['disabled', 'both', 'list'].includes(mode) ? 0 : 1,
    );
    if (mode === 'disabled') expect(reads).toEqual([]);
    return {
      queue: board.mergeQueue,
      warnings: board.warnings.filter((w) => w.startsWith('merge queue:')),
    };
  }

  it('lets other board reads progress while GitHub is still running', async () => {
    // The child cannot finish until this process handles a timer after it starts.
    const timer = setInterval(() => {
      if (existsSync(join(root, 'gh-calls.started')))
        writeFileSync(join(root, 'gh-calls.ready'), '');
    }, 10);
    try {
      const { queue } = await snapshot('concurrent');
      expect(queue.available, queue.reason).toBe(true);
    } finally {
      clearInterval(timer);
    }
  });
  it('discloses a full GitHub page and withholds incomplete ordering', async () => {
    const { queue, warnings } = await snapshot('capped');
    expect(queue.prs).toHaveLength(100);
    expect(queue.possiblyTruncated).toBe(true);
    expect(queue.order).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('More may exist')]);
  });
  it('reports both a capped listing and a checks outage exactly once (T15290)', async () => {
    const { queue, warnings } = await snapshot('capped-outage');
    expect(queue).toMatchObject({ available: false, listing: 'live', possiblyTruncated: true });
    expect(queue.order).toBeUndefined();
    expect(warnings).toHaveLength(2);
    expect(warnings).toContainEqual(expect.stringContaining('More may exist'));
    expect(warnings).toContainEqual(expect.stringContaining('checks unavailable'));
  });

  it('retries incomplete checks and reuses the parent listing and completed queue (T15291)', async () => {
    vi.stubEnv('GH_REPO', undefined);
    const paths = await import('@cleocode/paths');
    const platform = paths.getCleoPlatformPaths();
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({ ...platform, cache: root });
    const calls = join(root, 'gh-calls');
    await writeFile(
      join(root, 'gh'),
      `#!/bin/sh
echo "$1 $2" >> "${calls}"
[ "$1 $2" = "pr list" ] || exit 1
printf '%s' '${JSON.stringify([fixture])}'
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', root + ':' + process.env.PATH);

    // Vitest only transforms the parent's TS imports. Keep the real fork and
    // IPC protocol, substituting a deterministic evaluator for the child.
    const worker = join(root, 'checks.cjs');
    await writeFile(
      worker,
      `
process.once('message', ({open}) => {
  const pr = open[0];
  if (open.length !== 1 || pr.number !== 42 || !pr.body.includes('T9001')) process.exit(1);
  const available = process.argv[2] === 'complete';
  const queue = { available, listing: 'live', prs: [{
    number: pr.number, headSha: pr.headSha, headRef: pr.headRef, tasks: ['T9001','T9002'], closes: ['T9001'],
    review: null, action: available ? 'skip' : 'retry', reason: available ? 'draft' : 'outage'
  }] };
  process.send({snapshot:{queue}}, () => process.exit(0));
});
process.send({ready:true});
`,
    );
    const child = await import('node:child_process');
    let evaluations = 0;
    const fork = vi.fn(
      (_entry: URL, args: string[], options: import('node:child_process').ForkOptions) => {
        expect(args).toEqual([root]);
        return child.fork(worker, [++evaluations === 1 ? 'partial' : 'complete'], options);
      },
    );
    vi.doMock('node:child_process', () => ({ ...child, fork }));
    try {
      const read = async () =>
        (await computeResumeBoard(root, { mbx: false, reconcile: false })).mergeQueue;
      const partial = await read();
      expect(partial).toMatchObject({
        listing: 'live',
        available: false,
        prs: [{ ...navigation, reason: 'outage' }],
      });
      expect(partial.order).toBeUndefined();
      const complete = await read();
      expect(complete).toMatchObject({
        listing: 'cached',
        available: true,
        prs: [{ ...navigation, reason: 'draft' }],
      });
      expect(await read()).toEqual(complete);
      expect(fork).toHaveBeenCalledTimes(2);
      expect((await readFile(calls, 'utf8')).trim()).toBe('pr list');
      // T15395: a read-only MCP hit must not prevent the following CLI from capturing the listing.
      const history = async () =>
        (await getTaskAccessor(root)).getMetaValue('resume.github.last-listing.v1');
      expect(await history()).toBeNull();
      const reconcile = async () =>
        (await computeResumeBoard(root, { mbx: false, reconcile: true })).mergeQueue;
      expect((await reconcile()).listing).toBe('live');
      expect(await history()).toMatchObject({ prs: [{ number: 42, headSha: head }] });
      expect((await reconcile()).listing).toBe('cached');
      expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual(['pr list', 'pr list']);
    } finally {
      vi.doUnmock('node:child_process');
    }
  });

  it('starts migration reads during PR checks and keeps decisions on a read failure (T15297)', async () => {
    const train = await import('../../tasks/merge-train.js');
    const order = await import('../resume-merge-order.js');
    const source = vi
      .spyOn(order, 'ghMigrationSource')
      .mockRejectedValueOnce(new Error('migration outage'));
    const evaluate = train.runMergeTrain;
    vi.spyOn(train, 'runMergeTrain').mockImplementationOnce(async (project, opts, deps) => {
      if (!deps) throw new Error('missing merge queue dependencies');
      const openPrs = deps.github.openPrs;
      return evaluate(project, opts, {
        ...deps,
        github: {
          ...deps.github,
          openPrs: async () => {
            const open = await openPrs();
            // The old serial implementation cannot reach the reader until this call returns.
            await vi.waitFor(() => expect(source).toHaveBeenCalledWith(project, open));
            return open;
          },
        },
      });
    });
    const { queue } = await snapshot('live');
    expect(queue).toMatchObject({
      available: true,
      prs: [{ ...navigation, action: 'skip', reason: 'draft' }],
      migrationsUnread: 'migration outage',
    });
    expect(source).toHaveBeenCalledTimes(1);
  });

  it('retains live navigation without authority after an Actions outage', async () => {
    const order = await import('../resume-merge-order.js');
    const source = vi.spyOn(order, 'ghMigrationSource');
    const { queue, warnings } = await snapshot('actions');
    expect(source).not.toHaveBeenCalled();
    expect(queue).toMatchObject({
      available: false,
      listing: 'live',
      prs: [{ ...navigation, review: null, action: 'retry' }],
    });
    expect(queue.reason).toMatch(/rate limit/i);
    expect(queue.order).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/navigation/i);
  });
  it.each([
    'both',
    'list',
  ] as const)('discloses missing navigation after %s failed without retrying', async (mode) => {
    const { queue, warnings } = await snapshot(mode);
    expect(queue).toMatchObject({ available: false, listing: 'unavailable', prs: [] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/unavailable/i);
  });
  it('keeps the decisions and migration paths tied to one head', async () => {
    const { queue, warnings } = await snapshot('live');
    expect(queue).toMatchObject({
      available: true,
      listing: 'live',
      prs: [
        {
          ...navigation,
          action: 'skip',
          reason: 'draft',
          migrationEdits: [{ path: 'db/0001_prior.sql', change: 'modified' }],
        },
      ],
    });
    expect(warnings).toEqual([]);
  });
  it.each(['empty', 'disabled'] as const)('distinguishes %s from a failed read', async (mode) => {
    const { queue, warnings } = await snapshot(mode);
    expect(queue).toMatchObject({
      available: mode === 'empty',
      listing: mode === 'empty' ? 'live' : 'disabled',
      prs: [],
    });
    expect(warnings).toEqual([]);
  });
});

it('reads same-repository heads from gh and excludes Refs from Closes', async () => {
  const train = await import('../../tasks/merge-train.js');
  const pr = {
    number: 42,
    headRefOid: 'b'.repeat(40),
    headRefName: 'task/T9002',
    isCrossRepository: false,
    body: 'Closes: T9001 AC1\nRefs: T9002 AC1',
  };
  const json = JSON.stringify([pr, { ...pr, number: 43, isCrossRepository: true }]);
  await writeFile(
    join(root, 'gh'),
    `#!/bin/sh
[ "$1 $2" = "pr list" ] || exit 1
printf '%s' '${json}'
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', root + ':' + process.env.PATH);
  const spy = vi
    .spyOn(train, 'runMergeTrain')
    .mockImplementationOnce(async (_root, _opts, deps) => {
      if (!deps) throw new Error('missing merge queue dependencies');
      const prs = await deps.github.openPrs();
      return {
        ran: true,
        dryRun: true,
        sweeps: [],
        decisions: prs.map((p) => ({
          prNumber: p.number,
          headSha: p.headSha,
          action: 'skip' as const,
          reason: 'fixture',
        })),
      };
    });
  try {
    const paths = await import('@cleocode/paths');
    const platform = paths.getCleoPlatformPaths();
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({ ...platform, cache: root });
    const order = await import('../resume-merge-order.js');
    const source = vi.spyOn(order, 'ghMigrationSource');
    const listed = await readMergeQueue(root, { onListed: async () => false });
    expect(source).not.toHaveBeenCalled();
    expect(listed.prs).toHaveLength(2);
    expect(listed.listing).toBe('live');
    expect(spy).not.toHaveBeenCalled();
    await writeFile(join(root, 'gh'), '#!/bin/sh\nexit 1\n');
    const result = await readMergeQueue(root, { onListed: async () => true });
    expect(result.listing).toBe('cached');
    expect(spy).toHaveBeenCalledTimes(1);
    const at = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(at + 30_001);
    const expired = await readMergeQueue(root, { onListed: async () => false });
    expect(expired.prs).toHaveLength(0);
    expect(expired.listing).toBe('unavailable');
    expect(result.prs[0]).toMatchObject({
      headRef: 'task/T9002',
      tasks: ['T9001', 'T9002'],
      closes: ['T9001'],
    });
    expect(result.prs[1]).not.toHaveProperty('headRef');
  } finally {
    spy.mockRestore();
  }
});

describe('cleo resume cold start past the briefing cap (T14919)', () => {
  it.each([
    'briefing',
    'resume',
  ])('T15806: %s classifies each open task once for counts and selections', async (command) => {
    const db = getNativeTasksDb(root)!;
    const prepare = db.prepare.bind(db);
    let evaluations = 0;
    db.function('probe_status', (status) => {
      evaluations++;
      return status;
    });
    // Count visits to the first CASE arm, excluding independent epic rollups.
    vi.spyOn(db, 'prepare').mockImplementation((sql) =>
      prepare(
        /^WITH board AS/.test(sql)
          ? sql.replace("WHEN t.status = 'proposed'", "WHEN probe_status(t.status) = 'proposed'")
          : sql,
      ),
    );
    const summary =
      command === 'briefing'
        ? await computeResumeSummary(root)
        : (await computeResumeBoard(root, { limit: 2, prs: false, mbx: false, gitPage: false }))
            .summary;
    expect(summary.open.ready).toBe(FILLER + 1);
    expect(summary.ready).toHaveLength(10);
    expect(summary.respawn).toEqual(['T9002']);
    expect(summary.waitingOnOwner).toEqual(['T9003']);
    expect(evaluations).toBe(FILLER + 7);
  });

  it('T15806: rereads owner waits and claim expiry across pages and invocations', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.updateTaskFields('T20000', { waitingOn: 'owner' });
    const options = {
      limit: 1,
      state: 'waiting-on-owner' as const,
      prs: false,
      mbx: false,
      gitPage: false,
    };
    try {
      setClaimClock(() => Date.parse(FUTURE) - 1);
      const first = await computeResumeBoard(root, options);
      expect(first.summary.open).toMatchObject({ active: 1, paused: 1, 'waiting-on-owner': 2 });
      expect(first.summary.waitingOnOwner).toEqual(['T20000', 'T9003']);
      expect(first.summary.waitingOn.owner).toEqual({ count: 1, ids: ['T20000'] });
      expect(first.tasks.items.map((item) => item.id)).toEqual(['T20000']);
      const cursor = first.tasks.coverage.nextCursor;
      if (!cursor) throw new Error('missing owner cursor');
      setClaimClock(() => Date.parse(FUTURE));
      const second = await computeResumeBoard(root, { ...options, cursor });
      expect(second.tasks.items.map((item) => item.id)).toEqual(['T9003']);
      expect(second.tasks.coverage.nextCursor).toBeNull();
      expect(second.summary.open).toMatchObject({ active: 0, paused: 2 });
      expect(second.summary.respawn).toEqual(['T9002']);
      await accessor.updateTaskFields('T20000', { waitingOn: 'ci' });
      const summary = await computeResumeSummary(root);
      expect(summary.waitingOnOwner).toEqual(['T9003']);
      expect(summary.waitingOn.ci).toEqual({ count: 1, ids: ['T20000'] });
      await expect(computeResumeBoard(root, { ...options, cursor })).rejects.toMatchObject({
        code: 'E_CURSOR_STALE',
      });
    } finally {
      setClaimClock(null);
    }
  });

  it('counts and classifies every open task, uncapped', async () => {
    const summary = await computeResumeSummary(root);
    const openTotal = Object.values(summary.open).reduce((sum, n) => sum + n, 0);
    // Filler + the epic and its 6 open children: more than the 2,000-row cap.
    expect(openTotal).toBe(FILLER + 7);
    expect(summary.totals.all).toBe(FILLER + 8);
    expect(summary.totals.done).toBe(1);
    expect(summary.open).toMatchObject({
      active: 1,
      paused: 1,
      'waiting-on-owner': 1,
      blocked: 2,
      proposed: 1,
    });
    expect(summary.respawn).toEqual(['T9002']);
    expect(summary.waitingOnOwner).toEqual(['T9003']);
    // Highest priority first, though it lies past the cap by position.
    expect(summary.ready[0]).toBe('T9005');
    expect(summary.next).toBe('cleo resume');
  });

  it('lists each workstream with its evidence, PR head, blocker and spawn command', async () => {
    // T14922: the PR linked to T9001, as `cleo review link` stores it.
    await linkTaskPr(
      root,
      { taskId: 'T9001', prNumber: 42 },
      { readPr: async () => ({ headSha: 'b'.repeat(40), state: 'OPEN', ciState: 'success' }) },
      { CLEO_AGENT_ID: 'agent-live' },
    );
    const board = await computeResumeBoard(root, { readMergeQueue: async () => queue });
    const byId = new Map(board.tasks.items.map((item) => [item.id, item]));
    // Board order: active, paused, waiting-on-owner, blocked come before the filler.
    expect(board.tasks.items.slice(0, 5).map((item) => item.id)).toEqual([
      'T9001',
      'T9002',
      'T9003',
      'T9000',
      'T9004',
    ]);
    expect(board.tasks.coverage).toMatchObject({
      total: FILLER + 7,
      returned: 50,
      limit: 50,
      truncated: true,
    });
    expect(board.tasks.coverage.nextCursor).toEqual(expect.any(String));
    expect(byId.get('T9001')).toMatchObject({
      stateClass: 'active',
      epicId: 'T9000',
      claim: { agentId: 'agent-live', live: true },
      linkedPrs: [
        {
          prNumber: 42,
          headSha: 'b'.repeat(40),
          state: 'OPEN',
          ciState: 'success',
          verdicts: [],
          staleVerdictCount: 0,
        },
      ],
      spawn: null,
    });
    expect(byId.get('T9002')).toMatchObject({
      stateClass: 'paused',
      spawn: 'cleo orchestrate spawn T9002',
    });
    expect(byId.get('T9003')).toMatchObject({
      stateClass: 'waiting-on-owner',
      waitingOnOwner: true,
      blockedReason: 'owner decision D1',
    });
    expect(byId.get('T9004')).toMatchObject({
      stateClass: 'blocked',
      blockingDependencies: ['T9005'],
    });
    expect(board.respawn).toEqual([
      {
        taskId: 'T9002',
        agentId: 'agent-gone',
        sessionId: 'ses_gone',
        reason: 'lease-expired',
        spawn: 'cleo orchestrate spawn T9002',
      },
    ]);
    expect(board.spawnCommands[0]).toBe('cleo orchestrate spawn T9002');
    expect(board.spawnCommands[1]).toBe('cleo orchestrate spawn T9005');
    expect(board.mergeQueue.prs[0]?.tasks).toEqual(['T9001']);
    // T14998: PRs without migrations are placed by their tasks' depends edges.
    expect(board.mergeQueue.order).toEqual({
      migrations: [],
      others: [{ pr: 42, after: [] }],
      cycle: [],
      missing: [],
    });
    const epic = board.epics.items.find((item) => item.epicId === 'T9000');
    expect(epic).toMatchObject({ title: 'Board epic', finished: 1 });
    expect(epic?.open).toMatchObject({ active: 1, paused: 1, blocked: 1, ready: 1, proposed: 1 });
    expect(board.continuity.map((note) => note.note)).toContain('handoff of ses_gone');
  });

  it('pages one state class and reads the evidence of the page', async () => {
    const proposed = await computeResumeBoard(root, { state: 'proposed', prs: false });
    expect(proposed.tasks.coverage).toMatchObject({
      total: 1,
      returned: 1,
      truncated: false,
      nextCursor: null,
    });
    expect(proposed.tasks.items[0]?.lastEvidence).toEqual({
      gate: 'implemented',
      capturedAt: '2026-12-01T00:00:00.000Z',
      capturedBy: 'agent-x',
      atoms: ['commit:aaaaaaa'],
    });
    expect(proposed.mergeQueue).toMatchObject({ available: false });

    // Keyset paging walks the ready class in stable order, no row twice, none skipped.
    const first = await computeResumeBoard(root, { state: 'ready', limit: 300, prs: false });
    expect(first.tasks.coverage).toMatchObject({
      total: FILLER + 1,
      returned: 300,
      truncated: true,
    });
    const second = await computeResumeBoard(root, {
      state: 'ready',
      limit: 300,
      cursor: first.tasks.coverage.nextCursor ?? '',
      prs: false,
    });
    const ids = [...first.tasks.items, ...second.tasks.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(600);
    expect(ids[0]).toBe('T9005');
    expect(ids[1]).toBe('T20000');
    expect(ids[599]).toBe('T20598');
    await expect(computeResumeBoard(root, { cursor: 'nope', prs: false })).rejects.toThrow(
      /cursor/,
    );
  });

  it('honours the page size and never reads the whole task table', async () => {
    reads.length = 0;
    const board = await computeResumeBoard(root, { limit: 7, prs: false });
    const summary = await computeResumeSummary(root);
    expect(board.tasks.items).toHaveLength(7);
    expect(board.tasks.coverage).toMatchObject({ total: FILLER + 7, returned: 7, truncated: true });
    // Counts are aggregates over the whole store, not over the page.
    expect(summary.open.ready).toBe(FILLER + 1);
    expect(board.epics.items.find((e) => e.epicId === 'T9000')?.open.ready).toBe(1);
    // No accessor read returned more rows than a page; tasks are never listed through it.
    expect(reads.filter((r) => r.method === 'queryTasks' || r.method === 'loadTasks')).toEqual([]);
    for (const read of reads) expect(read.rows).toBeLessThanOrEqual(7);
  });

  it('groups open tasks by waitingOn and parks waiting-on-owner tasks (T14921)', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.updateTaskFields('T20000', { waitingOn: 'pr' });
    await accessor.updateTaskFields('T20001', { waitingOn: 'pr' });
    await accessor.updateTaskFields('T20002', { waitingOn: 'ci' });
    await accessor.updateTaskFields('T20003', { waitingOn: 'owner' });
    // A closed task's wait no longer counts.
    await accessor.updateTaskFields('T9006', { waitingOn: 'lab' });

    const summary = await computeResumeSummary(root);
    expect(summary.waitingOn).toEqual({
      owner: { count: 1, ids: ['T20003'] },
      person: { count: 0, ids: [] },
      pr: { count: 2, ids: ['T20000', 'T20001'] },
      lab: { count: 0, ids: [] },
      ci: { count: 1, ids: ['T20002'] },
    });
    expect(summary.open['waiting-on-owner']).toBe(2);
    expect(summary.waitingOnOwner).toEqual(['T20003', 'T9003']);

    const board = await computeResumeBoard(root, { state: 'waiting-on-owner', prs: false });
    const item = board.tasks.items.find((i) => i.id === 'T20003');
    expect(item).toMatchObject({ waitingOn: 'owner', waitingOnOwner: true });
    expect(board.tasks.items.find((i) => i.id === 'T9003')?.waitingOn).toBeNull();
  });

  it('carries the summary in the ordinary briefing', async () => {
    const { computeBriefing } = await import('../briefing.js');
    const briefing = await computeBriefing(root, {});
    expect(briefing.taskCap?.cap).toBe(OPEN_SCOPE_TASK_CAP);
    expect(briefing.resume?.open.ready).toBe(FILLER + 1);
    expect(briefing.resume?.respawn).toEqual(['T9002']);

    // `cleo session resume` carries the same aggregate summary.
    const { sessionResume } = await import('../../session/engine-ops.js');
    const resumed = await sessionResume(root, 'ses_other');
    expect(resumed.success).toBe(true);
    const data = resumed.success ? (resumed.data as { resume?: typeof briefing.resume }) : {};
    expect(data.resume?.open).toEqual(briefing.resume?.open);
  });
});
