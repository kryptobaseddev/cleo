/**
 * `cleo resume` leads with the typed lead handoff (T15646). A synthetic store in
 * the shape that hid it: thousands of tasks, newer ended sessions that said
 * nothing, and a continuation root holding the only useful instruction.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import * as train from '../../tasks/merge-train.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { updateTask } from '../../tasks/update.js';
import { readLeadStartup } from '../lead-startup.js';
import { computeFittedResumeBoard, computeLeadContinuity } from '../resume-board.js';
import { fitLeadView, type LeadViewSource } from '../resume-lead-view.js';

const PROJECT = 'lead-resume-project';
const HEAD = '12ab'.repeat(10);
const AT = '2026-12-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const ACTION = 'Merge PR #334 once T5001 reports, then dispatch T5002.';
const BLOCKERS = ['Keep the release on hold until T5003 is reviewed', 'Lab sign-off is pending Δ'];
const DIRECTIVE = 'Standing rule: never merge without a second reviewer. T5004 stays paused.';
const TASKS = 3477;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

let root: string;

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Work ${id}`,
    description: 'Fixture',
    status: 'pending',
    priority: 'high',
    type: 'task',
    parentId: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

const note = (id: string, ...notes: string[]) =>
  getNativeTasksDb(root)!
    .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
    .run(JSON.stringify(notes), id);

/** One answer from GitHub: the checkpoint PR's state and the open heads. */
function github(state: 'OPEN' | 'MERGED' = 'OPEN') {
  const nodes = state === 'OPEN' ? [{ number: 334, headRefOid: HEAD }] : [];
  return vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
    JSON.stringify({
      data: {
        repository: {
          id: 'repo',
          p334: { number: 334, state },
          pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
        },
      },
    }),
  );
}

const read = (prs = true) => computeLeadContinuity(root, { prs, mbx: false });

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
  root = await mkdtemp(join(tmpdir(), 'cleo-t15646-'));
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
    formatProjectManifest({
      schemaVersion: 1,
      id: PROJECT,
      name: 'Lead resume fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId: PROJECT,
        rootTaskIds: ['T4009', 'T4010'],
        continuation: { kind: 'task', id: 'T4009' },
        source: { kind: 'task', id: 'T4010' },
      },
    }),
  );
  await writeFile(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession({
    id: 'ses_worker',
    name: 'worker',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
  } as Session);
  for (const id of ['T4009', 'T4010']) await accessor.upsertSingleTask(task(id, { type: 'epic' }));
  for (const id of ['T5001', 'T5002', 'T5003', 'T5004'])
    await accessor.upsertSingleTask(task(id, id === 'T5003' ? { status: 'blocked' } : {}));
  await accessor.upsertSingleTask(task('T5005', { status: 'done', completedAt: AT }));
  const db = getNativeTasksDb(root)!;
  db.prepare(
    `UPDATE tasks_tasks SET status = 'active', claimed_by_session = 'ses_worker',
       claimed_by_agent = 'agent-one', claimed_at = ?, lease_expires_at = ? WHERE id = 'T5001'`,
  ).run(AT, FUTURE);
  note('T5001', 'Older progress', `2026-12-23 10:00:00 UTC: Tests pass. ${'Detail. '.repeat(100)}`);
  note('T5002', 'Waiting for the merge');
  note('T4010', `2026-12-23 09:00:00 UTC: ${DIRECTIVE} T5005 is finished.`);
  const insert = db.prepare(
    `INSERT INTO tasks_tasks (id, title, description, status, priority, type, position, notes_json, created_at, updated_at)
       VALUES (?, ?, '', ?, 'critical', 'task', ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  for (let i = 0; i < TASKS - 7; i++)
    insert.run(
      `T${20000 + i}`,
      `Synthetic workstream ${i} with an ordinary descriptive title`,
      i % 3 ? 'pending' : 'blocked',
      i + 1,
      JSON.stringify([`Progress on item ${i}. ${'More context. '.repeat(20)}`]),
      AT,
      AT,
    );
  db.exec('COMMIT');
  await linkTaskPr(
    root,
    { taskId: 'T4010', prNumber: 334 },
    { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
  );
  github();
  await updateTask(
    { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: BLOCKERS },
    root,
  );
  // Implicit sessions that ended after the handoff and said nothing.
  for (let i = 0; i < 40; i++)
    await accessor.upsertSingleSession({
      id: `ses_implicit_${i}`,
      name: 'implicit',
      status: 'ended',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: AT,
      endedAt: `2027-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      handoffJson: JSON.stringify({
        continuation: {
          changedWork: ['No recorded work'],
          nextActions: [],
          blockers: [],
          branches: [],
          worktrees: [],
          prHeads: [],
          refs: [],
        },
      }),
    } as Session);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('cleo resume leads with the typed handoff (T15646)', () => {
  it('prints action, blockers, PR, directives and named tasks under 4 KB on a 3477-task store', async () => {
    const view = await read();
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      status: 'checked',
      blockers: BLOCKERS,
      checkpoint: { taskId: 'T4009', pr: { number: 334, head: HEAD, state: 'verified-open' } },
      directives: [
        {
          taskId: 'T4010',
          at: '2026-12-23T09:00:00.000Z',
          text: `${DIRECTIVE} T5005 is finished.`,
        },
      ],
      prs: { state: 'live', open: 1, savedQueue: 'matches', heads: [{ number: 334 }] },
      transferAuthorized: false,
      budget: { limitBytes: 4096 },
    });
    // In the order named, open tasks only, each with its latest note bounded.
    expect(view?.inFlight.map(({ id, state }) => [id, state])).toEqual([
      ['T5001', 'active'],
      ['T5002', 'ready'],
      ['T5003', 'blocked'],
      ['T5004', 'ready'],
    ]);
    expect(view?.inFlight[0]).toMatchObject({
      agent: 'agent-one',
      note: {
        at: '2026-12-23T10:00:00.000Z',
        text: expect.stringMatching(/^Tests pass\./),
        read: 'cleo show T5001 --recent-notes 1',
      },
    });
    expect(Object.keys(view ?? {}).slice(0, 6)).toEqual([
      'savedNextAction',
      'status',
      'blockers',
      'checkpoint',
      'directives',
      'inFlight',
    ]);
    expect(view?.board).toContain('cleo resume --board');
    expect(bytes(view)).toBeLessThanOrEqual(4096);

    const { board } = await computeFittedResumeBoard(root, { prs: false, mbx: false });
    expect(board.summary?.totals.all).toBe(TASKS);
    expect(bytes(board)).toBeGreaterThan(40_000);
    expect(bytes(view) * 10).toBeLessThan(bytes(board));
  });

  it('is unchanged by any number of ended sessions', async () => {
    const before = await read();
    getNativeTasksDb(root)!.exec("DELETE FROM tasks_sessions WHERE id LIKE 'ses_implicit_%'");
    expect(await read()).toEqual(before);
    expect(JSON.stringify(before)).not.toContain('ses_implicit');
  });

  it('keeps the action visible but marks it when newer notes, a merge or an outage intervene', async () => {
    github('MERGED');
    expect(await read()).toMatchObject({
      savedNextAction: ACTION,
      status: 'unconfirmed',
      checkpoint: { pr: { state: 'merged' } },
    });
    vi.spyOn(train, 'runMergeTrainGh').mockRejectedValue(new Error('offline'));
    expect(await read()).toMatchObject({
      savedNextAction: ACTION,
      status: 'unconfirmed',
      statusReason: expect.stringContaining('GitHub could not be read'),
      prs: { state: 'unavailable' },
    });
    expect(await read(false)).toMatchObject({ status: 'checked', prs: { state: 'unchecked' } });
    await updateTask({ taskId: 'T4009', notes: 'STOP. Do not merge.' }, root);
    const stopped = await read(false);
    expect(stopped).toMatchObject({
      savedNextAction: ACTION,
      status: 'superseded',
      statusReason: expect.stringContaining('Invalidated by newer notes'),
      blockers: BLOCKERS,
    });
    expect(stopped?.directives[0]).toMatchObject({ taskId: 'T4009', text: 'STOP. Do not merge.' });
  });

  it('gives the lead hook the same view as the CLI and falls back without a typed handoff', async () => {
    const hook = await readLeadStartup(root);
    const cli = await computeLeadContinuity(root);
    // An unreachable mailbox leaves the holder unknown and the matching action checked.
    expect(cli).toMatchObject({ status: 'checked', incumbent: { state: 'unknown' } });
    expect(JSON.stringify(hook?.resume)).toBe(JSON.stringify(cli));
    expect(hook?.board).not.toBeNull();
    note('T4009', 'Plain prose only');
    expect(await read()).toBeNull();
    expect((await readLeadStartup(root))?.resume).toBeNull();
  });

  it('recovers sessions only when asked and never lets recovery hide the handoff', async () => {
    const orphans = await import('../orphan-recovery.js');
    const reconcile = vi.spyOn(orphans, 'reconcileOnResume');
    await read();
    expect(reconcile).not.toHaveBeenCalled();
    reconcile.mockResolvedValueOnce({
      closed: [],
      kept: [],
      failed: [],
      continued: { sessionId: 'ses_old', adopted: ['T5001'] },
      released: [],
    });
    const options = { prs: false, mbx: false, reconcile: true };
    expect((await computeLeadContinuity(root, options))?.recovery).toEqual({
      continued: 'ses_old',
      adopted: ['T5001'],
      closed: 0,
      released: [],
      failed: 0,
    });
    reconcile.mockRejectedValueOnce(new Error('locked'));
    expect(await computeLeadContinuity(root, options)).toMatchObject({ savedNextAction: ACTION });
  });
});

describe('fitLeadView', () => {
  const source = (over: Partial<LeadViewSource> = {}): LeadViewSource => ({
    savedNextAction: ACTION,
    status: 'checked',
    blockers: BLOCKERS,
    handoffRead: 'cleo show T4009',
    checkpoint: { taskId: 'T4009', savedAt: AT, pr: { number: 334, head: HEAD, state: 'unknown' } },
    directives: Array.from({ length: 8 }, (_, i) => ({
      taskId: `T${i + 1}`,
      at: AT,
      text: 'Δ'.repeat(5000),
      read: `cleo show T${i + 1} --recent-notes 1`,
    })),
    inFlight: Array.from({ length: 60 }, (_, i) => ({
      id: `T${6000 + i}`,
      title: 'A long title '.repeat(20),
      state: 'active' as const,
      note: { at: AT, text: 'x'.repeat(240), read: 'cleo show' },
    })),
    prs: {
      state: 'live',
      heads: Array.from({ length: 100 }, (_, number) => ({ number, headRefOid: HEAD })),
    },
    incumbent: { state: 'live' },
    transferAuthorized: false,
    board: 'cleo resume --board',
    ...over,
  });

  it('cuts directives, tasks and heads before the action or a blocker, and says what it cut', () => {
    const view = fitLeadView(source());
    expect(bytes(view)).toBeLessThanOrEqual(4096);
    expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
    expect(view.directives).toHaveLength(8);
    for (const { text, read: full } of view.directives) {
      expect(text).toMatch(/^Δ*…$/);
      expect(full).toContain('cleo show');
    }
    expect(view.inFlight.length + (view.inFlightOmitted ?? 0)).toBe(60);
    expect(view.prs.heads).toBeUndefined();
  });

  it('keeps a long action and its blockers whole, and flags the one case that cannot fit', () => {
    const long = 'Do this. '.repeat(400);
    const whole = fitLeadView(source({ savedNextAction: long }));
    expect(whole).toMatchObject({ savedNextAction: long, blockers: BLOCKERS });
    expect(whole.clipped).toBeUndefined();
    expect(bytes(whole)).toBeLessThanOrEqual(8192);
    const huge = fitLeadView(
      source({ blockers: Array.from({ length: 90 }, () => '\n'.repeat(900)) }),
    );
    expect(huge.clipped).toBe('cleo show T4009');
    expect(bytes(huge)).toBeLessThanOrEqual(8192);
  });
});
