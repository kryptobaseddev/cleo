/** Shared set-up of the resume-board suites, split so that no file sets the length of a CI run (T16376). */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlobAttachment, ResumeMergeQueue, Session, Task } from '@cleocode/contracts';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { afterEach, beforeEach, vi } from 'vitest';
import { createAttachmentStore } from '../../../store/attachment-store.js';
import {
  appendConduitAttachmentVersion,
  ensureConduitDoc,
  upsertConduitDocHead,
} from '../../../store/conduit-doc-history.js';
import { getTaskAccessor } from '../../../store/data-accessor.js';
import { getNativeTasksDb } from '../../../store/sqlite.js';
import { OPEN_SCOPE_TASK_CAP } from '../../../tasks/task-next.js';

/** Persist a real pinned document and its native identity/head in the fixture project. */
export async function anchorDocument(
  projectRoot = root,
  content = '# Project index\nCurrent roots.\n',
) {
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
export function anchors(overrides: Partial<ProjectResumeAnchors> = {}): ProjectResumeAnchors {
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
export const FILLER = OPEN_SCOPE_TASK_CAP + 100;
export const AT = '2026-01-01T00:00:00.000Z';
export const FUTURE = '2099-01-01T00:00:00.000Z';
export const PAST = '2026-01-02T00:00:00.000Z';
export const ANCHOR_PROJECT = 'resume-anchor-project-a';

export let root: string;

/** A task row. */
export function task(id: string, overrides: Partial<Task>): Task {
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
export function session(id: string, status: Session['status']): Session {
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
export async function seed(): Promise<void> {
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

export const queue: ResumeMergeQueue = {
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

/** Fresh project, store and environment for every test of the calling file. */
export function useResumeProject(): void {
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
    const { closeAllDatabases } = await import('../../../store/sqlite.js');
    await closeAllDatabases().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  });
}
