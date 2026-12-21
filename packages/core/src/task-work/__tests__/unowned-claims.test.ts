/**
 * Unowned-lane signal (T14926): tasks claimed by an agent offline past the
 * threshold are listed (briefing, `cleo resume`) and released in one call.
 *
 * @task T14926
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeResumeBoard } from '../../sessions/resume-board.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { listUnownedClaims, releaseUnownedClaims } from '../unowned-claims.js';

const NOW = '2026-06-01T12:00:00.000Z';
/** ISO instant `minutes` before {@link NOW}. */
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

let root: string;

/** A task row. */
function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Work ${id}`,
    description: `Notes for ${id}`,
    status: 'active',
    priority: 'medium',
    type: 'task',
    parentId: null,
    position: 1,
    positionVersion: 0,
    size: 'medium',
    createdAt: ago(600),
    updatedAt: ago(600),
    ...overrides,
  } as Task;
}

/** A session row. */
function session(id: string, status: Session['status'], extra: Partial<Session>): Session {
  return {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: ago(600),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    ...extra,
  } as Session;
}

/**
 * T1: live agent (active 5 min ago). T2: session active but silent 3 h.
 * T3: session ended 2 h ago. T4: session row gone, lease lapsed 2 h ago.
 * T5: done, claimed by the ended session (finished work is never unowned).
 */
async function seed(): Promise<void> {
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession(session('ses_live', 'active', { lastActivity: ago(5) }));
  await accessor.upsertSingleSession(session('ses_idle', 'active', { lastActivity: ago(180) }));
  await accessor.upsertSingleSession(
    session('ses_gone', 'ended', { lastActivity: ago(130), endedAt: ago(120) }),
  );
  await accessor.upsertSingleSession(session('ses_lead', 'active', { lastActivity: ago(1) }));
  for (const id of ['T1', 'T2', 'T3', 'T4']) await accessor.upsertSingleTask(task(id));
  await accessor.upsertSingleTask(task('T5', { status: 'done', completedAt: ago(100) }));
  const db = getNativeTasksDb(root);
  if (!db) throw new Error('no store');
  const claim = db.prepare(
    `UPDATE tasks_tasks SET claimed_by_session = ?, claimed_by_agent = ?, claimed_at = ?,
       lease_expires_at = ? WHERE id = ?`,
  );
  claim.run('ses_live', 'agent-live', ago(300), ago(-25), 'T1');
  claim.run('ses_idle', 'agent-idle', ago(300), ago(150), 'T2');
  claim.run('ses_gone', 'agent-gone', ago(300), ago(100), 'T3');
  claim.run('ses_missing', null, ago(300), ago(120), 'T4');
  claim.run('ses_gone', 'agent-gone', ago(300), ago(100), 'T5');
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_UNOWNED_AFTER_MINUTES', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14926-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  await seed();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('unowned claims (T14926)', () => {
  it('lists open tasks whose holder is offline past the threshold, longest first', async () => {
    const report = await listUnownedClaims(root, { now: NOW });
    expect(report.thresholdMinutes).toBe(60);
    expect(report.reassign).toBe('cleo unclaim --unowned');
    expect(report.items.map((item) => item.taskId)).toEqual(['T2', 'T4', 'T3']);
    const byId = new Map(report.items.map((item) => [item.taskId, item]));
    expect(byId.get('T2')).toMatchObject({
      agentId: 'agent-idle',
      sessionStatus: 'active',
      offlineMinutes: 180,
      spawn: 'cleo orchestrate spawn T2',
    });
    expect(byId.get('T3')).toMatchObject({ sessionStatus: 'ended', offlineMinutes: 120 });
    // No session row: the lease's last renewal (expiry minus one lease) is the last sign of life.
    expect(byId.get('T4')).toMatchObject({ sessionStatus: 'missing', offlineMinutes: 150 });
  });

  it('honours the threshold option and the environment override', async () => {
    const wide = await listUnownedClaims(root, { now: NOW, offlineMinutes: 150 });
    expect(wide.items.map((item) => item.taskId)).toEqual(['T2', 'T4']);
    expect(wide.reassign).toBe('cleo unclaim --unowned --offline-minutes 150');
    vi.stubEnv('CLEO_UNOWNED_AFTER_MINUTES', '1');
    const narrow = await listUnownedClaims(root, { now: NOW });
    expect(narrow.items.map((item) => item.taskId)).toEqual(['T2', 'T4', 'T3', 'T1']);
  });

  it('releases every unowned claim in one call and leaves live claims alone', async () => {
    vi.stubEnv('CLEO_SESSION_ID', 'ses_lead');
    const result = await releaseUnownedClaims(root, { now: NOW });
    expect(result.released.map((item) => item.taskId).sort()).toEqual(['T2', 'T3', 'T4']);
    expect(result.spawnCommands).toContain('cleo orchestrate spawn T3');
    const accessor = await getTaskAccessor(root);
    const rows = new Map(
      (await accessor.loadTasks(['T1', 'T2', 'T3', 'T4'])).map((t) => [t.id, t]),
    );
    expect(rows.get('T1')?.claim?.sessionId).toBe('ses_live');
    for (const id of ['T2', 'T3', 'T4']) expect(rows.get(id)?.claim).toBeUndefined();
    expect((await listUnownedClaims(root, { now: NOW })).items).toEqual([]);
  });

  it('releases only the named task and says why it skips one that is still owned', async () => {
    vi.stubEnv('CLEO_SESSION_ID', 'ses_lead');
    const result = await releaseUnownedClaims(root, { now: NOW, taskIds: ['T3', 'T1', 'T99'] });
    expect(result.released.map((item) => item.taskId)).toEqual(['T3']);
    expect(result.skipped).toEqual([
      { taskId: 'T1', reason: 'claim holder is still online, or the task is finished' },
      { taskId: 'T99', reason: 'task not found' },
    ]);
    const [t2] = await (await getTaskAccessor(root)).loadTasks(['T2']);
    expect(t2?.claim?.sessionId).toBe('ses_idle');
  });

  it('T15342 preserves replaced leases and refuses releases after the recovery deadline', async () => {
    const options = { now: NOW, taskIds: ['T3'] };
    const confirmed = new Map(
      (await listUnownedClaims(root, options)).items.map((item) => [item.taskId, item] as const),
    );
    const accessor = await getTaskAccessor(root);
    const check = async (deadline?: number) => {
      const result = await releaseUnownedClaims(root, { ...options, confirmed, deadline });
      expect(result.released).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect((await accessor.loadSingleTask('T3'))?.claim).toBeDefined();
    };
    await check(Date.now() - 1);
    const db = getNativeTasksDb(root)!;
    db.prepare("UPDATE tasks_tasks SET lease_expires_at=? WHERE id='T3'").run(ago(90));
    await check();
    db.prepare(
      "UPDATE tasks_tasks SET lease_expires_at=?,claimed_by_session='ses_idle' WHERE id='T3'",
    ).run(ago(100));
    await check();
  });
  it('T15342 reads holder status and activity in the native claim query', async () => {
    const accessor = await getTaskAccessor(root);
    const reads = vi.spyOn(accessor, 'loadSessions');
    try {
      const report = await listUnownedClaims(root, { now: NOW });
      expect(reads).not.toHaveBeenCalled();
      expect(report.items.map((c) => c.sessionStatus).sort()).toEqual([
        'active',
        'ended',
        'missing',
      ]);
    } finally {
      reads.mockRestore();
    }
  });

  it('T15342 previews release when some offline claims have unresolved holders', async () => {
    const board = await computeResumeBoard(root, { prs: false });
    expect(board.unowned.reassign).toBe('cleo unclaim --unowned --dry-run');
    expect(board.unowned.items.every((item) => item.spawn === null)).toBe(true);
    expect(board.unowned.items.map((item) => item.taskId)).toEqual(
      expect.arrayContaining(['T2', 'T3', 'T4']),
    );
    expect(board.unowned.items.map((item) => item.taskId)).not.toContain('T5');
  });
});
