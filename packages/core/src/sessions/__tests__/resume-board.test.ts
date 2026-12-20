/**
 * `cleo resume` cold start (T14919): a fresh session that knows only the
 * project path, on a store holding more open tasks than the briefing cap,
 * after unrelated sessions ended, finds every workstream.
 *
 * @task T14919
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { ResumeMergeQueue, Session, Task } from '@cleocode/contracts';
import { estimateTokens } from '@cleocode/lafs';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { getNativeTasksDb } from '../../store/sqlite.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { OPEN_SCOPE_TASK_CAP } from '../../tasks/task-next.js';
import {
  computeFittedResumeBoard,
  computeResumeBoard,
  computeResumeSummary,
  fitResumeBoard,
  RESUME_SECTION_LIMIT,
  RESUME_TOKEN_CEILING,
  readMergeQueue,
} from '../resume-board.js';
import { resizeResumeGitPage } from '../resume-git.js';

/** Persist a real pinned document and its native identity/head in the fixture project. */
async function anchorDocument(projectRoot = root, content = '# Project index\nCurrent roots.\n') {
  const bytes = Buffer.from(content);
  const metadata = await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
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
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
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
    expect((await computeResumeSummary(root)).projectAnchors).toMatchObject({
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
      full: 'cleo list --type epic --limit 0',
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
      full: 'cleo briefing',
    }),
  });
  expect(board.sections.unowned.total).toBeGreaterThanOrEqual(64);
  expect(board.sections.projectHandoff.total).toBeGreaterThanOrEqual(20);
  expect(board.epics.items).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.respawn).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.unowned.items).toHaveLength(RESUME_SECTION_LIMIT);
  expect(board.projectHandoff.workstreams).toHaveLength(RESUME_SECTION_LIMIT);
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
    const result = await readMergeQueue(root);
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
