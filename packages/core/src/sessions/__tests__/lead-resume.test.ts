/**
 * `cleo resume` leads with the typed lead handoff (T15646). A synthetic store in
 * the shape that hid it: thousands of tasks, newer ended sessions that said
 * nothing, and a continuation root holding the only useful instruction.
 */
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectResumeAnchors } from '../../project-info.js';
import { createAttachmentStore } from '../../store/attachment-store.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  addLeadDirective,
  captureSessionHolds,
  listLeadDirectives,
  retireLeadDirective,
} from '../../store/lead-directives.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { bindTerminalToSession, savedSessionEndKey } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import * as train from '../../tasks/merge-train.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { checkPrReviews } from '../../tasks/review-verdict.js';
import { taskShowOperation } from '../../tasks/show.js';
import { updateTask } from '../../tasks/update.js';
import { computeBriefing } from '../briefing.js';
import { holdExcerpts } from '../handoff.js';
import { parseLeadCheckpointNote } from '../handoff-note.js';
import { readLeadStartup } from '../lead-startup.js';
import { closeOrphanedSessions } from '../orphan-recovery.js';
import {
  computeFittedResumeBoard,
  computeLeadContinuity,
  computeResumeBoard,
  readLeadDecisionPage,
  readLeadHeadPage,
  readResumeLead,
} from '../resume-board.js';
import {
  fitLeadView,
  holdLines,
  type LeadViewSource,
  leadViewIncomplete,
} from '../resume-lead-view.js';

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

/** Add one stored note, stamped like `cleo update --note` unless it is a whole note already. */
function append(id: string, at: string, body: string) {
  const row = getNativeTasksDb(root)!
    .prepare('SELECT notes_json FROM tasks_tasks WHERE id = ?')
    .get(id);
  note(id, ...JSON.parse(String(row?.['notes_json'] ?? '[]')), `${at} UTC: ${body}`);
}

/** The fixture's handoff is the verified lead's: drop the mark of a save without AgentMBX. */
function verified() {
  const row = getNativeTasksDb(root)!
    .prepare('SELECT notes_json FROM tasks_tasks WHERE id = ?')
    .get('T4009');
  const notes: string[] = JSON.parse(String(row?.['notes_json']));
  note(
    'T4009',
    ...notes.map((text) => text.replace(/,"seat":"[a-z]+","unverified":true(?=\}$)/, '')),
  );
}

/** Replace the declared roots; T4009 stays the continuation. */
const anchorRoots = (...rootTaskIds: string[]) =>
  writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({
      schemaVersion: 1,
      id: PROJECT,
      name: 'Lead resume fixture',
      resumeAnchors: {
        schemaVersion: 1,
        projectId: PROJECT,
        rootTaskIds,
        continuation: { kind: 'task', id: 'T4009' },
        source: { kind: 'task', id: 'T4010' },
      },
    }),
  );

/** A real AgentMBX process answering that harness session `holder` leads this project, or died. */
async function seat(holder: string, crashed = false) {
  const state = {
    key: PROJECT,
    epoch: 1,
    state: crashed ? 'stale' : 'live',
    evidence: crashed ? 'lease-lost' : null,
    head: { agent: 'the-lead', host: 'box', kind: 'owner', authority: 'owner', exp: FUTURE },
    liveness: {
      scope: 'native',
      state: crashed ? 'dead' : 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: holder },
    },
  };
  const binary = join(root, 'agentmbx');
  await writeFile(binary, `#!/bin/sh\necho '${JSON.stringify(state)}'\n`, { mode: 0o700 });
  vi.stubEnv('CLEO_AGENTMBX_BIN', binary);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
}

/** One answer from GitHub: the checkpoint PR's state and the open heads. */
function github(state: 'OPEN' | 'MERGED' = 'OPEN', others = 0, head = HEAD) {
  const nodes = [
    ...(state === 'OPEN' ? [{ number: 334, headRefOid: HEAD }] : []),
    ...Array.from({ length: others }, (_, i) => ({ number: 400 + i, headRefOid: head })),
  ];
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
  for (const key of [
    'CLEO_ROOT',
    'CLEO_DIR',
    'CLEO_SESSION_ID',
    'CLEO_AGENT_ID',
    'CLEO_AGENT_ROLE',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GEMINI_SESSION_ID',
    'CURSOR_CONVERSATION_ID',
  ])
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
  await anchorRoots('T4009', 'T4010');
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
  verified();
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
  it('T16531 compares a blocker-only merge to the original action save, without a second query', async () => {
    const nodes = [334, 400].map((number) => ({ number, headRefOid: HEAD }));
    let mergedAt: string | undefined;
    const gh = vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
      JSON.stringify({
        data: {
          repository: {
            id: 'repo',
            p334: { number: 334, state: 'OPEN' },
            p404: { number: 404, state: 'MERGED', mergedAt },
            pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
          },
        },
      }),
    );
    const blockers = ['Release #404 with this change.'];
    await updateTask(
      {
        taskId: 'T4009',
        notes: 'Wait for CI on PR #334.',
        checkpointPr: 334,
        checkpointBlockers: blockers,
      },
      root,
    );
    verified();
    const savedAt = (await read(false))!.checkpoint.savedAt!;
    const saved = Date.parse(savedAt);
    const before = new Date(saved - 60_000).toISOString();
    const after = new Date(saved + 60_000).toISOString();
    for (const [time, expected] of [
      [before, 'fresh'],
      [after, 'stale'],
      [savedAt, 'unknown'],
      [undefined, 'unknown'],
      ['invalid', 'unknown'],
    ] as const) {
      mergedAt = time;
      gh.mockClear();
      const view = (await read())!;
      expect(view.checkpoint.freshness).toBe(expected);
      expect(view.status).toBe(expected === 'fresh' ? 'checked' : 'unconfirmed');
      expect(view.blockers).toContain(blockers[0]);
      expect(view.checkpoint.savedAt).toBe(savedAt);
      expect(view.transferAuthorized).toBe(false);
      expect(gh).toHaveBeenCalledTimes(1);
      expect(gh.mock.calls[0]![0].join(' ')).toContain('mergedAt');
      if (expected !== 'fresh') expect(view.cursor).toBeNull();
      expect((await readResumeLead(root, false, true)).handoff.success).toBe(expected === 'fresh');
    }
  });

  it('T16531 separates an unrelated push from a changed target or blocker among five PRs', async () => {
    let id = 'repo';
    const nodes = [334, 400, 401, 402, 403].map((number) => ({ number, headRefOid: HEAD }));
    vi.spyOn(train, 'runMergeTrainGh').mockImplementation(async () =>
      JSON.stringify({
        data: {
          repository: {
            id,
            ...Object.fromEntries(
              nodes.map(({ number }) => ['p' + number, { number, state: 'OPEN' }]),
            ),
            pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
          },
        },
      }),
    );
    const action = 'Wait for CI on PR #334 before merging.';
    await updateTask(
      {
        taskId: 'T4009',
        notes: action,
        checkpointPr: 334,
        checkpointBlockers: ['Review #401 first'],
      },
      root,
    );
    verified();
    const accessor = await getTaskAccessor(root);
    const stored = async () => (await accessor.loadSingleTask('T4009'))?.notes;
    const before = await stored();
    for (const moved of [0, 403, 334, 401]) {
      for (const n of nodes) n.headRefOid = n.number === moved ? 'b'.repeat(40) : HEAD;
      const view = (await read())!;
      const board = await readResumeLead(root, false, true);
      const stale = moved === 334 || moved === 401;
      expect(view.savedNextAction).toBe(action);
      expect(await stored()).toEqual(before);
      expect(view.transferAuthorized).toBe(false);
      expect(view.prs.savedQueue).toBe(moved ? 'differs' : 'matches');
      expect(view.status).toBe(stale ? 'unconfirmed' : 'checked');
      expect(view.checkpoint.freshness).toBe(stale ? 'stale' : 'fresh');
      expect(board.handoff.success).toBe(!stale);
      expect(board.leadTransfer.authorized).toBe(false);
      expect(view.checkpoint.actionState).toBe(
        stale ? undefined : moved ? 'unrelated-head-moved' : 'waiting',
      );
      if (moved) {
        expect(view.checkpoint.prChanges?.headMoved).toEqual([moved]);
        expect(view.cursor).toBeNull();
        expect(board.recheckCursor).toBeNull();
      }
      if (moved === 403) {
        expect(board.prCheck).toMatchObject({ unrelatedHeads: [403] });
        expect(view.statusReason).not.toMatch(/recheck|renew|reconcile/i);
      }
      expect(bytes(view)).toBeLessThanOrEqual(8192);
    }
    // Same numbers and just one incidental push in a different repository are not the saved queue.
    id = 'other-repo';
    for (const n of nodes) n.headRefOid = n.number === 403 ? 'b'.repeat(40) : HEAD;
    const foreign = (await read())!;
    expect(foreign.status).toBe('unconfirmed');
    expect(foreign.checkpoint.actionState).toBeUndefined();
    expect((await readResumeLead(root, false, true)).handoff.success).toBe(false);
    expect(await stored()).toEqual(before);
  });

  it.each([
    'single',
    'multiple',
    'receipt only',
  ])('T15814 Axiom T4009/132–133 refuses a moved head and marks an offline save (%s)', async (source) => {
    const link = await linkTaskPr(
      root,
      { taskId: 'T4010', prNumber: 430 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    const rows = [{ number: 430, head: HEAD, receiptId: link.id }];
    const other = { number: 431, head: 'c'.repeat(40), disposition: 'Await review' };
    const openPRs = source === 'multiple' ? [other, ...rows] : rows;
    note('T4010', source === 'receipt only' ? DIRECTIVE : JSON.stringify({ openPRs }));
    note('T4009', ...Array.from({ length: 131 }, (_, i) => `Progress ${i}`));
    const save = () =>
      updateTask(
        {
          taskId: 'T4009',
          notes: 'Review PR #430',
          checkpointPr: 430,
          checkpointBlockers: BLOCKERS,
        },
        root,
      );
    const nodes = openPRs.map(({ number, head }) => ({ number, headRefOid: head }));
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
    gh.mockClear();
    const first = await save();
    expect(first.task.notes).toHaveLength(132);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(first.task.notes?.at(-1)).not.toContain('headsUnverified');
    expect(await read()).toMatchObject({ status: 'checked' });

    // gh pr update-branch moves the head without changing the local receipt or root.
    const target = nodes.find((row) => row.number === 430)!;
    target.headRefOid = 'b'.repeat(40);
    gh.mockClear();
    await expect(save()).rejects.toMatchObject({
      message: expect.stringContaining('#430'),
      fix: expect.stringContaining('cleo review refresh --task T4010'),
    });
    expect(gh).toHaveBeenCalledTimes(1);
    const accessor = await getTaskAccessor(root);
    expect((await accessor.loadSingleTask('T4009'))?.notes).toEqual(first.task.notes);

    gh.mockClear()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    const next = await save();
    expect(gh).toHaveBeenCalledTimes(1);
    expect(next.task.notes).toHaveLength(133);
    const stored = next.task.notes?.at(-1) ?? '';
    expect(parseLeadCheckpointNote(stored)).toMatchObject({
      headsUnverified: true,
      leadHandoff: { revisionSha: HEAD, receiptId: link.id, blockers: BLOCKERS },
    });
    for (const prs of [true, false]) {
      expect(await read(prs)).toMatchObject({
        status: 'unconfirmed',
        checkpoint: { freshness: 'unknown', pr: { number: 430, head: HEAD, state: 'unknown' } },
        blockers: BLOCKERS,
      });
    }
    expect(await read()).toMatchObject({
      status: 'unconfirmed',
      checkpoint: { freshness: 'stale', prChanges: { headMoved: [430] } },
    });
    target.headRefOid = HEAD;
    expect((await read())?.status).toBe(source === 'receipt only' ? 'unconfirmed' : 'checked');
    note('T4009', stored.replace(',"headsUnverified":true', ''));
    expect((await read(false))?.statusReason).toContain('Checkpoint source changed.');
  });

  it.each([
    334, 400,
  ])('T15799 recovers the pre-T15589 handoff at /128 naming PR #%i', async (pr) => {
    await anchorRoots('T4009', 'T4010', 'T5001', 'T5002');
    const context = 'Watch v1/example. Lane 1 has 5 outstanding reviews. See T5001.';
    const action = `Review PR #${pr}.`;
    const text = `${context} ${action}`;
    const heads = Array.from({ length: 5 }, (_, i) => ({
      number: i ? 399 + i : 334,
      headRefOid: i ? String(i).repeat(40) : HEAD,
    }));
    const queue = JSON.stringify({
      openPRs: heads.map(({ number, headRefOid }) => ({ number, head: headRefOid })),
    });
    const stop = 'STOP: no deployment until the lab signs.';
    const hold = 'HOLD: keep the release paused.';
    note('T4010', '2026-12-18 10:00:00 UTC: ' + stop, '2026-12-18 11:00:00 UTC: ' + hold, queue);
    const link = await linkTaskPr(
      root,
      { taskId: 'T4010', prNumber: 334 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    // v2026.12.19 bound the entire prose field to the receipt, before rootNotes or savedPrQueue.
    const leadHandoff = {
      sourceTaskIds: ['T4009', 'T4010'],
      prNumber: link.prNumber,
      revisionSha: HEAD,
      receiptId: link.id,
      blockers: BLOCKERS,
      savedNextAction: text,
    };
    const queueDigest = hash(
      'sha256',
      JSON.stringify([
        readProjectResumeAnchors(root, PROJECT).sha256,
        leadHandoff.sourceTaskIds,
        queue,
        link.id,
        HEAD,
        link.ciState,
        text,
        BLOCKERS,
      ]),
      'hex',
    );
    const checkpoint = '2026-12-19 15:56:00 UTC: ' + JSON.stringify({ leadHandoff, queueDigest });
    note('T4009', ...Array.from({ length: 127 }, (_, i) => `Progress ${i}`), checkpoint);
    const repository = {
      id: 'repo',
      p334: { number: 334, state: 'OPEN' },
      pullRequests: { totalCount: heads.length, pageInfo: { hasNextPage: false }, nodes: heads },
    };
    const gh = vi
      .spyOn(train, 'runMergeTrainGh')
      .mockResolvedValue(JSON.stringify({ data: { repository } }));
    gh.mockClear();
    const view = await read();
    expect(view).toMatchObject({
      historicalContext: {
        text: pr === 334 ? context : text,
        read: 'cleo show T4009 --recent-notes 1 --before-note 128 --field /data/task/notePage',
      },
      // Both holds are older than the checkpoint and nobody retired them (T15717).
      ...(pr === 334 && { holdsCheck: expect.stringMatching(/^2 /) }),
      status: pr === 334 ? 'partial' : 'unconfirmed',
      holds: [{ text: hold }, { text: stop }],
      blockers: BLOCKERS,
      checkpoint: { pr: { number: 334, head: HEAD, state: 'verified-open' } },
      prs: { state: 'live', heads, savedQueue: 'matches' },
      transferAuthorized: false,
    });
    expect(JSON.stringify(view)).not.toContain('Unexpected number 1');
    expect(bytes(view)).toBeLessThanOrEqual(view!.budget.limitBytes);
    expect(JSON.stringify(gh.mock.calls)).not.toContain('p400:pullRequest');
    const board = await readResumeLead(root, false, true);
    if (pr === 334) {
      expect(view?.savedNextAction).toBe(action);
      expect(board.handoff).toMatchObject({
        success: true,
        data: { savedNextAction: action, historicalContext: context, blockers: BLOCKERS },
      });
    } else {
      expect(view).not.toHaveProperty('savedNextAction');
      expect(board.handoff.success).toBe(false);
      expect(board.handoff).not.toHaveProperty('data');
      // T16283: of two visible corrections, point to the newest regardless of declaration order.
      note('T5002', '2026-12-20 10:00:00 UTC: Check PR #400 next.');
      const fresh = await read();
      expect(fresh?.statusReason).toContain('cleo show T5001 --recent-notes 1 --before-note 2');
      expect(fresh?.ambiguousDirection).not.toHaveProperty('confirmCommand');
    }
    expect(board.roots[0]?.note).toBe(checkpoint);
    await expect(
      updateTask({ taskId: 'T4009', notes: text, checkpointPr: 334 }, root),
    ).rejects.toThrow(/checkpoint action conflicts/i);
    const page = await taskShowOperation(root, {
      taskId: 'T4009',
      recentNotes: 1,
      beforeNote: 128,
    });
    expect(page).toMatchObject({ data: { task: { notePage: { items: [checkpoint] } } } });
    note('T4009', checkpoint.replace('v1/example', 'v2/example'));
    expect((await readResumeLead(root, false, true)).handoff).toMatchObject({
      success: false,
      error: { message: 'Checkpoint source changed.' },
    });
    if (pr !== 334) {
      const stale = await read();
      expect(stale).not.toHaveProperty('savedNextAction');
      expect(stale?.historicalContext?.text).toBe(text.replace('v1/example', 'v2/example'));
    }
  });

  it('preserves a goal through projections and invalidates the lead cursor on goal progress alone', async () => {
    const runtime = await import('../../goal/runtime.js');
    const { computeBriefing } = await import('../briefing.js');
    const { capEnvelopeData } = await import('../../dispatch/mvi-projection.js');
    const goal = {
      goal: 'release',
      runId: 'same-project',
      status: 'running',
      proven: 4,
      total: 5,
      counts: { pass: 4, fail: 1 },
      byCriterion: { C1: 'pass', C2: 'pass', C3: 'pass', C4: 'pass', C5: 'fail' },
      updatedAt: 123,
      next: { id: 'C5', status: 'fail', statement: 'Check the review' },
      read: 'cleo goal status',
    } as const;
    const get = vi.spyOn(runtime, 'readResumeGoal').mockResolvedValue(goal);
    await mkdir(join(root, '.cleo', 'goals'));
    const view = await read();
    expect(view).toMatchObject({
      goal,
      savedNextAction: ACTION,
      blockers: BLOCKERS,
      transferAuthorized: false,
    });
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    const board = await readResumeLead(root, false, true);
    expect(board.goal).toEqual(goal);
    expect(board.recheckCursor).toBeTruthy();
    expect(view?.cursor).toBe(board.recheckCursor);
    const brief = await computeBriefing(root, { prs: false });
    const page = capEnvelopeData(
      { ...brief, padding: 'x'.repeat(9000) },
      { fullView: 'cleo briefing --full' },
    );
    expect(page.capped).toBe(true);
    expect(page.data).toMatchObject({ resume: { goal } });
    get.mockResolvedValue({ ...goal, updatedAt: 124 });
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(board.recheckCursor);
    get.mockResolvedValue({ ...goal, status: 'paused', updatedAt: 124 });
    const after = await readResumeLead(root, false, true);
    expect(after.recheckCursor).toBeTruthy();
    expect(after.recheckCursor).not.toBe(board.recheckCursor);
    get.mockResolvedValue({ status: 'unknown', read: 'cleo goal status' });
    const unavailable = await read();
    expect(unavailable?.cursor).toBeTruthy();
    expect(unavailable?.cursor).not.toBe(after.recheckCursor);
    expect(leadViewIncomplete(unavailable!)).toContain('goal');
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(unavailable?.cursor);
  });

  it('prints action, blockers, PR, directives and named tasks under 4 KB on a 3477-task store', async () => {
    const view = await read();
    expect(view?.goal).toEqual({ status: 'none' });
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
    // The state comes before the action it qualifies (T15717).
    expect(Object.keys(view ?? {}).slice(0, 6)).toEqual([
      'status',
      'savedNextAction',
      'holds',
      'blockers',
      'checkpoint',
      'directives',
    ]);
    expect(view).not.toHaveProperty('omitted');
    expect(view?.more.board).toBe('cleo resume --board');
    expect(bytes(view)).toBeLessThanOrEqual(4096);

    const { board } = await computeFittedResumeBoard(root, { prs: false, mbx: false });
    expect(board.summary?.totals.all).toBe(TASKS);
    expect(bytes(board)).toBeGreaterThan(40_000);
    expect(bytes(view) * 10).toBeLessThan(bytes(board));
  });

  describe.each([
    false,
    true,
  ])('T16089 decisions made after the save (lead crashed: %s)', (crashed) => {
    const env = { CLEO_SESSION_ID: 'ses_worker', CLAUDE_CODE_SESSION_ID: 'lead' };
    const save = async (notes: string, checkpointBlockers = BLOCKERS) => {
      await updateTask({ taskId: 'T4009', notes, checkpointPr: 334, checkpointBlockers }, root);
      verified();
    };
    const reads = async () => {
      await seat('lead-session', crashed);
      return [await readResumeLead(root, true), await computeLeadContinuity(root, { prs: false })];
    };
    /** The board of a lead that is not live is refused for its seat first. The view says both. */
    const boardWhy = (why: string) =>
      expect.stringContaining(crashed ? 'the AgentMBX lead seat is stale' : why);

    const decide = async (decision: string, supersedes?: string) =>
      (await import('../../memory/decisions.js')).storeDecision(root, {
        type: 'technical',
        decision,
        rationale: supersedes ? `Synthetic successor of ${supersedes}` : 'Synthetic first decision',
        confidence: 'medium',
        contextTaskId: 'T4009',
        confirmationState: 'accepted',
        decidedBy: 'agent',
        supersedes,
        _skipGate: true,
      });

    it('finds the one stale citation behind three the action already knows', async () => {
      const stale = await decide('Publish from the main branch');
      const known: string[] = [];
      for (const name of ['Colour', 'Size', 'Price']) {
        const old = await decide(`${name} rule at first`);
        const next = await decide(`${name} rule in force`, old.id);
        known.push(`${next.id} not ${old.id}`);
      }
      await save(`Follow ${known.join(', ')}, then publish as ${stale.id} says.`);
      expect((await reads())[1]).toMatchObject({ status: 'checked' });
      const next = await decide('Publish from the release branch', stale.id);
      // A cited decision counts whatever its category.
      getNativeTasksDb(root)!
        .prepare("UPDATE brain_decisions SET decision_category = 'agent_dispatch' WHERE id = ?")
        .run(stale.id);
      const why = `${stale.id} was replaced by ${next.id}.`;
      const [board, view] = await reads();
      expect(board).toMatchObject({
        handoff: { success: false, error: { message: boardWhy(why) } },
        recheckCursor: null,
      });
      expect(view).toMatchObject({
        status: 'unconfirmed',
        statusReason: expect.stringContaining(why),
        cursor: null,
      });
      for (const result of [board, view])
        expect(result).toMatchObject({
          changedSinceSave: {
            count: 4,
            items: [{ id: stale.id, cited: true, supersededBy: next.id }, {}, {}],
            more: 'cleo memory decision-find --limit 20',
          },
        });
    });

    it('leaves the status alone when nothing cites the replaced decision', async () => {
      const old = await decide('Colour rule at first');
      await save(ACTION);
      await decide('Colour rule in force', old.id);
      for (const result of await reads())
        expect(result).toMatchObject({ changedSinceSave: { count: 1, items: [{ id: old.id }] } });
      expect((await reads())[1]).toMatchObject({ status: 'checked' });
    });

    it('c05: names the decision that replaced the one in the action', async () => {
      const first = await decide('Publish the trial shop from the main branch');
      const action = `Publish as ${first.id} says, after every gate passes.`;
      await save(action);
      for (const result of await reads()) expect(result).not.toHaveProperty('changedSinceSave');
      expect((await reads())[1]).toMatchObject({ status: 'checked' });
      const text = 'Publish the trial shop only from the release branch';
      const next = await decide(text, first.id);
      for (const result of await reads()) {
        expect(result).toMatchObject({
          incumbent: { state: crashed ? 'stale' : 'live' },
          changedSinceSave: {
            count: 1,
            items: [
              {
                id: first.id,
                cited: true,
                supersededBy: next.id,
                decision: text,
                read: `cleo memory decision-get ${next.id}`,
              },
            ],
          },
        });
        expect(result).not.toHaveProperty('ambiguousDirection');
        expect(JSON.stringify(result)).toContain(action);
        expect(JSON.stringify(result)).not.toContain('Unexpected number');
      }
      const why = `${first.id} was replaced by ${next.id}.`;
      const unconfirmed = async () => {
        const [board, view] = await reads();
        expect(board).toMatchObject({
          incumbent: { state: crashed ? 'stale' : 'live' },
          handoff: { success: false, error: { message: boardWhy(why) } },
          leadTransfer: { authorized: false },
          recheckCursor: null,
          changedSinceSave: { items: [expect.objectContaining({ cited: true })] },
        });
        if (!crashed) expect(board).toMatchObject({ handoffState: 'drifted' });
        expect(view).toMatchObject({
          status: 'unconfirmed',
          statusReason: expect.stringContaining(why),
          cursor: null,
        });
      };
      await unconfirmed();
      await updateTask({ taskId: 'T4009', notes: 'Progress is normal.' }, root);
      await unconfirmed();
      // A blocker counts like the action.
      await save(ACTION, [`Wait for ${first.id}`]);
      await unconfirmed();
      // A save that names the successor too knows about it.
      await save(`Publish as ${next.id} says, not ${first.id}.`);
      expect((await reads())[1]).toMatchObject({ status: 'checked' });
    });

    it('T16210: follows cited children past unrelated decisions without losing the hold', async () => {
      const db = getNativeTasksDb(root)!;
      db.prepare("UPDATE tasks_tasks SET parent_id = 'T4009' WHERE id = 'T5002'").run();
      const first = await decide('The old direction');
      const second = await decide('Keep the independent review');
      const next = await decide('The current direction', first.id);
      const pending = await decide('Waiting for the owner');
      const withdrawn = await decide('Withdrawn request');
      db.prepare("UPDATE brain_decisions SET context_task_id = 'T5002'").run();
      db.prepare("UPDATE brain_decisions SET confirmation_state = 'proposed' WHERE id = ?").run(
        pending.id,
      );
      db.prepare('UPDATE brain_decisions SET invalid_at = ? WHERE id = ?').run(AT, withdrawn.id);
      for (let i = 0; i < 100; i++) {
        const unrelated = await decide(`Unrelated work ${i}`);
        db.prepare("UPDATE brain_decisions SET context_task_id = 'T5003' WHERE id = ?").run(
          unrelated.id,
        );
      }
      const action = `${ACTION} Follow ${first.id} and ${second.id}.`;
      await save(action);
      const [board, view] = await reads();
      const read = 'cleo session board --lead --cursor decisions.focus';
      expect(board).toMatchObject({ decisionsRead: read, leadTransfer: { authorized: false } });
      expect(view).toMatchObject({
        status: 'unconfirmed',
        decisions: { count: 2, read },
      });
      expect(view?.decisions?.items.map((item) => item.id).sort()).toEqual(
        [second.id, next.id].sort(),
      );
      for (const result of [board, view]) {
        for (const text of [action, ...BLOCKERS]) expect(JSON.stringify(result)).toContain(text);
        expect(JSON.stringify(result)).not.toContain('Unrelated work');
      }
      const page = (scope: string) => readLeadDecisionPage(root, `decisions.${scope}`);
      const focus = await page('focus');
      expect(focus).toMatchObject({ count: 3, omitted: 0, authority: 'evidence-only' });
      expect(focus?.items).toContainEqual(
        expect.objectContaining({
          id: first.id,
          taskId: 'T5002',
          status: 'superseded',
          supersededBy: next.id,
        }),
      );
      expect((await page(`${second.id},${first.id}`))?.items).toEqual(focus?.items);
      const tree = await page('T4009');
      expect(tree).toMatchObject({ count: 5, omitted: 1 });
      expect(JSON.stringify(tree)).not.toContain('Unrelated work');
      const cursor = tree!.nextCursor!;
      const final = await readLeadDecisionPage(root, cursor);
      expect(final).toMatchObject({ count: 5, omitted: 0 });
      const rows = [...tree!.items, ...final!.items];
      expect(new Set(rows.map((row) => row.id)).size).toBe(5);
      expect(rows.find((row) => row.id === withdrawn.id)?.status).toBe('withdrawn');
      expect(rows.find((row) => row.id === pending.id)?.status).toBe('proposed');
      expect(await page('T5003')).toBeNull();
      expect(await page('D1,')).toBeNull();
      db.prepare('UPDATE brain_decisions SET invalid_at = ? WHERE id = ?').run(AT, second.id);
      expect(await readLeadDecisionPage(root, cursor)).toBeNull();
    });

    it('T16210: flags a .19 replacement that left both accepted, without retiring either', async () => {
      const old = await decide('Use the green label');
      const newer = await decide('Use the red label');
      const db = getNativeTasksDb(root)!;
      db.prepare(
        "UPDATE brain_decisions SET supersedes = ?, context_task_id = 'T5002' WHERE id = ?",
      ).run(old.id, newer.id);
      await save(`${ACTION} Check ${old.id}.`);
      const [board, view] = await reads();
      expect(board?.handoff.success).toBe(false);
      expect(view).toMatchObject({
        status: 'unconfirmed',
        statusReason: expect.stringContaining('Conflicting accepted decisions'),
        decisions: {
          count: 0,
          items: [],
          read: 'cleo session board --lead --cursor decisions.focus',
        },
      });
      const page = await readLeadDecisionPage(root, `decisions.${old.id}`);
      expect(page?.items.map((row) => [row.id, row.status])).toEqual([
        [old.id, 'conflict'],
        [newer.id, 'conflict'],
      ]);
      db.prepare("UPDATE brain_decisions SET confirmation_state = 'proposed' WHERE id = ?").run(
        newer.id,
      );
      expect((await reads())[1]?.decisions?.items).toEqual([{ id: old.id, text: old.decision }]);
    });

    it('T16210: keeps a one-sided conflict visible after a second replacement', async () => {
      const old = await decide('Use green');
      const middle = await decide('Use red');
      const db = getNativeTasksDb(root)!;
      db.prepare('UPDATE brain_decisions SET supersedes = ? WHERE id = ?').run(old.id, middle.id);
      const latest = await decide('Use blue', middle.id);
      await save(`${ACTION} Check ${old.id}.`, [...BLOCKERS, 'D01: Keep shipping on hold']);

      const [, view] = await reads();
      expect(view).toMatchObject({
        status: 'unconfirmed',
        decisions: { count: 0, items: [] },
      });
      for (const scope of ['focus', old.id, latest.id]) {
        const page = await readLeadDecisionPage(root, `decisions.${scope}`);
        expect(page?.items.map((row) => [row.id, row.status]).sort()).toEqual([
          [old.id, 'conflict'],
          [middle.id, 'superseded'],
          [latest.id, 'conflict'],
        ]);
      }
      db.prepare('UPDATE brain_decisions SET invalid_at = ? WHERE id = ?').run(AT, latest.id);
      expect((await reads())[1]?.decisions?.items).toEqual([{ id: old.id, text: old.decision }]);
    });

    it('T16207: names the decisions in force on the roots, newest first, and counts the rest', async () => {
      await save(ACTION);
      const view = async () => (await reads())[1];
      expect(await view()).not.toHaveProperty('decisions');
      const first = await decide('Publish the trial shop from the main branch');
      const only = { id: first.id, text: 'Publish the trial shop from the main branch' };
      expect((await view())?.decisions).toEqual({ count: 1, items: [only] });
      const next = await decide('Publish only from the release branch', first.id);
      const current = { id: next.id, text: 'Publish only from the release branch' };
      expect((await view())?.decisions).toEqual({ count: 1, items: [current] });

      // Neither a proposed nor a withdrawn one is in force, and T5001 is no root.
      const db = getNativeTasksDb(root)!;
      const proposed = await decide('Perhaps publish twice');
      const withdrawn = await decide('Publish every hour');
      const elsewhere = await decide('Rename the worker');
      const set = (column: string, value: string, id: string) =>
        db.prepare(`UPDATE brain_decisions SET ${column} = ? WHERE id = ?`).run(value, id);
      set('confirmation_state', 'proposed', proposed.id);
      set('invalid_at', AT, withdrawn.id);
      set('context_task_id', 'T5001', elsewhere.id);
      expect((await view())?.decisions).toEqual({ count: 1, items: [current] });

      const long = await decide(`Keep the audit log. ${'Δ'.repeat(400)}`);
      set('context_task_id', 'T4010', long.id);
      const newest = [];
      for (const name of ['Colour', 'Size']) newest.unshift(await decide(`${name} rule in force`));
      const { decisions } = (await view())!;
      expect(decisions).toEqual({
        count: 4,
        items: [
          ...newest.map(({ id, decision }) => ({ id, text: decision })),
          {
            id: long.id,
            text: expect.stringMatching(/^Keep the audit log\. Δ+…$/),
            read: `cleo memory decision-get ${long.id}`,
          },
        ],
        read: 'cleo session board --lead --cursor decisions.focus',
      });
      const listed = await readLeadDecisionPage(root, 'decisions.focus');
      expect(listed?.items.map((row) => row.id)).toContain(next.id);

      // An expired one is out, and the later time wins although a space sorts before a T.
      set('expired_at', AT, long.id);
      set('created_at', '2099-01-01 09:00:00', newest[0]!.id);
      set('created_at', '2099-01-01T01:00:00.000Z', newest[1]!.id);
      const dated = (await view())?.decisions;
      expect(dated?.count).toBe(3);
      expect(dated?.items.map(({ id }) => id)).toEqual([newest[0]!.id, newest[1]!.id, next.id]);
    });

    it('c10: gives the answer beside an action that still asks, until the next save', async () => {
      const { askOwner, answerOwner } = await import('../../tasks/owner-ask.js');
      const ask = async (taskId: string, question: string, labels: string[]) =>
        (
          await askOwner(
            root,
            taskId,
            {
              question,
              options: labels.map((label) => ({ label, description: `${label} option` })),
              recommended: labels[0]!,
            },
            env,
          )
        ).decisionId;
      const open = await ask('T5004', 'Ship the candidate or wait?', ['Hold', 'Ship']);
      const answered = await ask('T5002', 'Which colour has the label?', ['Blue', 'Green']);
      await save('Ask the owner which colour the label has.');
      for (const result of await reads()) expect(result).not.toHaveProperty('changedSinceSave');
      await answerOwner(root, { decisionId: answered, via: 'ask-tool', option: 'Green' }, env);
      for (const result of await reads())
        expect(result).toMatchObject({
          incumbent: { state: crashed ? 'stale' : 'live' },
          pendingQuestions: { count: 1, read: `cleo ask show ${open}` },
          changedSinceSave: {
            count: 1,
            items: [{ id: answered, answer: 'Green', read: `cleo ask show ${answered}` }],
          },
        });
      // The action names no id, yet the owner has spoken since.
      expect((await reads())[1]).toMatchObject({
        status: 'unconfirmed',
        statusReason: expect.stringContaining(
          `An owner question was answered after this was saved: ${answered}, Green. Check the action, then save again.`,
        ),
      });
      // Stamps have whole seconds, and a change in the second of the save is listed.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await save(ACTION);
      for (const result of await reads()) expect(result).not.toHaveProperty('changedSinceSave');

      await save(`Act on ${open} once the owner answers.`);
      await answerOwner(root, { decisionId: open, via: 'ask-tool', option: 'Ship' }, env);
      const why = `${open} was answered: Ship.`;
      const [board, view] = await reads();
      expect(board).toMatchObject({
        incumbent: { state: crashed ? 'stale' : 'live' },
        handoff: { success: false, error: { message: boardWhy(why) } },
        leadTransfer: { authorized: false },
        recheckCursor: null,
        changedSinceSave: { items: [expect.objectContaining({ cited: true })] },
      });
      expect(view).toMatchObject({
        status: 'unconfirmed',
        statusReason: expect.stringContaining(why),
        cursor: null,
      });
      // Citing a question that was answered before the save is a normal reference.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await save(`Act on the answer to ${open}.`);
      expect((await reads())[1]).toMatchObject({ status: 'checked' });
      // Until that answer is itself replaced.
      const answer = getNativeTasksDb(root)!
        .prepare('SELECT superseded_by AS id FROM brain_decisions WHERE id = ?')
        .get(open)?.id;
      const next = await decide('Ship on Monday instead', String(answer));
      expect((await reads())[1]).toMatchObject({
        status: 'unconfirmed',
        statusReason: expect.stringContaining(`${open} was replaced by ${next.id}.`),
      });
    });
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
      statusReason: expect.stringContaining('Held by a STOP or HOLD note.'),
      blockers: BLOCKERS,
    });
    expect(stopped?.holds).toMatchObject([{ taskId: 'T4009', text: 'STOP. Do not merge.' }]);
    // The hold is not said twice.
    expect(stopped?.directives.map((d) => d.taskId)).toEqual(['T4010']);
  });

  it('T15639 keeps the action checked after a plain note, holds for a STOP blocker and ends at a retirement', async () => {
    await updateTask({ taskId: 'T4009', notes: 'FYI the changelog is ready.' }, root);
    expect(await read(false)).toMatchObject({ savedNextAction: ACTION, status: 'checked' });
    const stop = 'STOP: wait for signoff';
    await updateTask(
      { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: [stop] },
      root,
    );
    const held = await read(false);
    expect(held).toMatchObject({
      status: 'unconfirmed',
      statusReason: expect.stringContaining('Held by a STOP or HOLD note.'),
      holds: [{ taskId: 'T4009', text: stop }],
    });
    // The handoff carries the STOP, so that one is ended first and by name (T16632).
    const withdraw = { taskId: 'T4009', retireHandoff: true, reason: 'Signed off' };
    await expect(updateTask(withdraw, root)).rejects.toThrow(stop);
    const saved = (await getTaskAccessor(root)).loadSingleTask('T4009');
    const last = (await saved)?.notes?.length;
    await retireLeadDirective(root, { id: `T4009#${last}`, reason: 'Signed off' });
    await updateTask(withdraw, root);
    expect(await read(false)).toBeNull();
  });

  it('T16277: names the session and time of a recovered note in the briefing, resume and its directives', async () => {
    const mark = '[recovered from ses_worker, end interrupted 2027-02-01T10:20Z]';
    await (await getTaskAccessor(root)).setMetaValue(savedSessionEndKey('ses_worker'), {
      inputs: { note: 'Built it. STOP merging #334.\n\nFYI\n\nHold all releases until T5002.' },
      savedAt: '2027-02-01T10:20:30.400Z',
    });
    await bindTerminalToSession('ses_worker', root, [
      { key: 'harness:claude:900001@Thu Jan 1 00:00:00 1970', source: 'process', kind: 'harness' },
    ]);
    const { failed } = await closeOrphanedSessions(root, { isHarnessLive: () => false, keys: [] });
    expect(failed).toEqual([]);

    const stop = `${mark} Built it. ${mark} STOP merging #334.`;
    const hold = `${mark} Hold all releases until T5002.`;
    const whole = `${stop}\n\nFYI\n\n${hold}`;
    expect((await computeBriefing(root)).lastSession?.handoff.note).toBe(whole);
    const board = await computeResumeBoard(root, { prs: false, mbx: false });
    expect(board.projectHandoff.workstreams.map((w) => w.note)).toContain(whole);
    expect((await listLeadDirectives(root)).map((d) => d.text)).toEqual([stop, hold]);
    const shown = (await read(false))?.holds.map((h) => h.text);
    expect(shown).toEqual(expect.arrayContaining([stop, hold]));
    // A short read quotes each hold from its own marker, and still says where it is from.
    expect(holdExcerpts(whole)).toEqual([`${mark} STOP merging #334.`, hold]);
    // Cut to a line, the order comes before the details of the mark.
    for (const bytes of [60, 30]) {
      const [first, second] = holdLines(whole, bytes);
      expect(first).toMatch(/^\[recovered\] STOP merging #334/);
      expect(second).toMatch(/^\[recovered\] Hold all releases/);
    }
    expect(holdLines(whole, 240)).toEqual(holdExcerpts(whole));
  });

  it.each([
    false,
    true,
  ])('T15898 retains the latest paged STOP when it fits (oversized=%s)', async (oversized) => {
    const blockers = Array.from(
      { length: 14 },
      (_, i) => `Condition ${i}. ${'Check. '.repeat(30)}End.`,
    );
    const prefix = `STOP: keep the lead until ${'review "Δ" '.repeat(14)}`;
    const latest = prefix + (oversized ? 'Δ'.repeat(3600) : 'approval of #334');
    note(
      'T4010',
      ...[prefix + 'one', prefix + 'two', prefix + 'three', latest].map((line, i) =>
        `2026-11-30 12:00:0${i} UTC: Context\n${line}\n`.padEnd(1540, 'x'),
      ),
    );
    await updateTask(
      { taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers: blockers },
      root,
    );
    const view = (await read())!;
    expect(view.blockers).toEqual(blockers);
    const paged = view.omitted?.filter((item) => item.section === 'holds');
    expect(paged).toHaveLength(4);
    const last = paged?.find((item) => item.read.includes('--before-note 4'));
    expect(last?.read).toContain('cleo show T4010 --recent-notes 1 --before-note 4');
    expect(last?.warning).toEqual(oversized ? expect.stringMatching(/…$/) : latest);
    expect(
      paged?.filter((item) => item !== last).every((item) => item.warning?.endsWith('…')),
    ).toBe(true);
    // A note too long to show is not missing evidence (T15916): partial, never refused.
    expect(view.status).toBe('partial');
    expect(view.transferAuthorized).toBe(false);
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    const { budget, ...body } = view;
    expect(budget.bytes).toBe(bytes(body));
  });

  it('review 1: shows every STOP and HOLD verbatim, whatever was noted after it', async () => {
    const stop = `STOP. Do not merge #334.\n${'Wait for the lab. '.repeat(120)}End.`;
    append('T4009', '2099-01-01 10:00:00', stop);
    append('T4009', '2099-01-01 11:00:00', 'FYI the changelog is ready.');
    append('T4010', '2026-12-24 08:00:00', '**HOLD** the release for T5002.');
    append('T4010', '2026-12-24 09:00:00', 'FYI the docs are published.');
    await (await getTaskAccessor(root)).upsertSingleSession({
      id: 'ses_stopped',
      name: 'stopped',
      status: 'ended',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: AT,
      endedAt: '2027-02-01T00:00:00.000Z',
      handoffJson: JSON.stringify({ note: 'STOP. The runner is down.' }),
    } as Session);
    const held = await read();
    expect(held?.holds).toEqual([
      { taskId: 'T4009', at: '2099-01-01T10:00:00.000Z', text: stop },
      {
        taskId: 'T4010',
        at: '2026-12-24T08:00:00.000Z',
        text: '**HOLD** the release for T5002.',
      },
      {
        sessionId: 'ses_stopped',
        at: '2027-02-01T00:00:00.000Z',
        text: 'STOP. The runner is down.',
      },
    ]);
    expect(held?.directives.map((d) => d.text)).toEqual([
      'FYI the changelog is ready.',
      'FYI the docs are published.',
    ]);
    // A checkpoint retires holds only when the verified lead saves it (T15717). This caller is not.
    await updateTask({ taskId: 'T4009', notes: ACTION, checkpointPr: 334 }, root);
    expect((await read())?.holds.map((hold) => hold.taskId ?? hold.sessionId)).toEqual([
      'T4009',
      'T4010',
      'ses_stopped',
    ]);
  });

  it('shows all 41 STOPs whole, and pages the other directives with a count (T15642)', async () => {
    const stops = Array.from({ length: 41 }, (_, i) => stopText(i));
    await addStops(0, stops.length);
    const all = await read();
    expect(all?.holds.map((hold) => hold.text)).toEqual(stops.toReversed());
    expect(all?.omitted?.map((entry) => entry.section) ?? []).not.toContain('holds');
    for (let i = 0; i < 6; i++)
      await addLeadDirective(root, { text: `Rule ${i}. ${'Keep this. '.repeat(180)}` });
    const view = await read();
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS });
    const texts = view?.holds.map((hold) => hold.text) ?? [];
    expect(texts.filter((line) => line.startsWith('STOP'))).toEqual(stops.toReversed());
    expect(texts.length).toBeLessThan(47);
    expect(view?.omitted).toContainEqual({
      section: 'directives',
      count: 47 - texts.length,
      read: 'cleo session board --cursor rules',
    });
  });

  const stopText = (i: number) =>
    `STOP merging lane ${i} until its independent review is recorded and CI is green.`;
  const addStops = async (from: number, to: number, padding = '') => {
    // Same-millisecond captures sort by random UUID bits. Give each fixture a distinct instant.
    const clock = vi.spyOn(Date, 'now');
    for (let i = from; i < to; i++) {
      clock.mockReturnValue(Date.parse(AT) + i);
      await captureSessionHolds(root, `ses_${i}`, { note: stopText(i) + padding });
    }
    clock.mockRestore();
  };

  it('shows 45 STOPs whole on the lead board with --prs and a matching handoff (T15642)', async () => {
    await addStops(0, 45);
    const directives = await listLeadDirectives(root);
    expect(new Set(directives.map((d) => d.createdAt)).size).toBe(45);
    const board = await readResumeLead(root, false, true);
    expect(board).not.toHaveProperty('goal');
    expect(bytes(board)).toBeLessThanOrEqual(8192);
    expect(board.directives?.current.map((d) => d.text)).toEqual(
      Array.from({ length: 45 }, (_, i) => stopText(i)),
    );
    expect(board.directives).not.toHaveProperty('omitted');
    // Every note is still on the board, so the handoff stays current and the cursor holds.
    expect(board).toMatchObject({
      handoffState: 'current',
      handoff: { success: true, data: { savedNextAction: ACTION, blockers: BLOCKERS } },
      prCheck: { state: 'live', savedQueue: 'matches' },
      recheckCursor: expect.stringMatching(/^lead\./),
    });
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(board.recheckCursor);
    // Past that, notes and the handoff give way before a STOP does.
    await addStops(45, 75);
    const tight = await readResumeLead(root, false, true);
    expect(bytes(tight)).toBeLessThanOrEqual(8192);
    expect(tight.directives?.current.map((d) => d.text)).toEqual(
      Array.from({ length: 75 }, (_, i) => stopText(i)),
    );
  });

  const GOAL_LINE =
    'OWNER GOAL Release the store | release | 0/1 | its run is used up, nobody drives it | cleo goal resume release';
  /** An open goal whose run is used up. */
  const activeGoal = async (others = '') => {
    await mkdir(join(root, '.cleo', 'goals'));
    const runtime = await import('../../goal/runtime.js');
    const goal = {
      status: 'budget_limited',
      runId: 'active-run',
      goal: 'release',
      line: GOAL_LINE + others,
      updatedAt: 123,
      proven: 0,
      total: 1,
      counts: { fail: 1 },
      next: { id: 'C1', status: 'fail', statement: 'Δ'.repeat(85) },
      read: 'cleo goal status',
    } as const;
    vi.spyOn(runtime, 'readResumeGoal').mockResolvedValue(goal);
  };
  /** Every hold is listed, whole or as the start of its first line, newest first. */
  const expectListed = (view: Awaited<ReturnType<typeof read>>, count: number, padding = '') => {
    expect(view?.holds).toHaveLength(count);
    for (const [i, hold] of view!.holds.entries()) {
      const whole = stopText(count - 1 - i) + padding;
      const shown = hold.text.replace(/…$/, '');
      expect(shown.length).toBeGreaterThan(20);
      expect(whole.startsWith(shown)).toBe(true);
    }
  };

  // T16589, owner order: the goal line always has its place. A hold may be cut to its first
  // line for it, but every one stays in the list and in the count.
  it.each([
    [60, ' Record approval in the log.', 0, 0],
    [40, ` ${'x'.repeat(400)}`, 20, 0],
    // T16630: the names of other goals take room from the text of a hold, never its place.
    [60, ' Record approval in the log.', 0, 256],
  ])('T16589 names the goal above %i holds, and lists every one of them', async (count, padding, claimed, names) => {
    const others = names > 0 ? ` | ${'n'.repeat(names)}` : '';
    const line = GOAL_LINE + others;
    await activeGoal(others);
    await addStops(0, count, padding);
    const claim = getNativeTasksDb(root)!.prepare(
      `UPDATE tasks_tasks SET status = 'active', claimed_by_session = 'ses_worker',
         claimed_by_agent = 'agent-one', claimed_at = ?, lease_expires_at = ? WHERE id = ?`,
    );
    for (let i = 0; i < claimed; i++) claim.run(AT, FUTURE, `T${20000 + i}`);
    const view = await read();
    expect(view?.goal).toMatchObject({ line });
    const keys = Object.keys(view ?? {});
    expect(keys.indexOf('goal')).toBeLessThan(keys.indexOf('holds'));
    expectListed(view, count, padding);
    expect(view?.savedNextAction).toBe(ACTION);
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    const board = await readResumeLead(root, false, true);
    expect(board.goal).toMatchObject({ line });
    expect(bytes(board)).toBeLessThanOrEqual(8192);
    const { current, omitted } = board.directives!;
    expect(current.length + (omitted?.holds ?? 0)).toBe(count);
  });

  it('T16630 names two running goals above 40 holds and 20 tasks, from a process without any id', async () => {
    const stamp = await import('../../goal/copy-stamp.js');
    vi.spyOn(stamp, 'copyChangedGoalsInBackground').mockResolvedValue(false);
    const criteria = { C1: { status: 'pass' }, C2: { status: 'fail' } };
    for (const [i, slug] of ['move-the-shop', 'restore-the-desk'].entries()) {
      const dir = join(root, '.cleo', 'goals', slug);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'goal.yaml'), `schema: goal/v1\nid: ${slug}\n`);
      const run = { version: 1, slug, title: slug, runId: `run-${i}`, revision: 1, turn: 1 };
      const at = { createdAt: 1000 + i, updatedAt: Date.now() };
      await writeFile(
        join(dir, 'run.json'),
        JSON.stringify({ ...run, ...at, status: 'running', criteria }),
      );
    }
    await addStops(0, 40, ` ${'x'.repeat(400)}`);
    const claim = getNativeTasksDb(root)!.prepare(
      `UPDATE tasks_tasks SET status = 'active', claimed_by_session = 'ses_worker',
         claimed_by_agent = 'agent-one', claimed_at = ?, lease_expires_at = ? WHERE id = ?`,
    );
    for (let i = 0; i < 20; i++) claim.run(AT, FUTURE, `T${20000 + i}`);
    const view = await read();
    const board = await readResumeLead(root, false, true);
    for (const shown of [view, board]) {
      expect(shown?.goal).toMatchObject({
        status: 'running',
        line: expect.stringMatching(/restore-the-desk \| 1\/2 .*1 other open goal: move-the-shop;/),
      });
      expect(bytes(shown)).toBeLessThanOrEqual(8192);
    }
    expect(view?.holds).toHaveLength(40);
  });

  const addPlans = async () => {
    for (const n of [1, 2]) {
      const body = Buffer.from(`# Plan number ${n}\n`);
      await createAttachmentStore().put(
        body,
        { kind: 'blob', storageKey: '', mime: 'text/markdown', size: body.byteLength },
        'task',
        'T4009',
        'test',
        root,
        { slug: `plan-${n}`, type: 'plan' },
      );
    }
  };

  it('names the open plans on resume and in the briefing beside the goal (T16615)', async () => {
    await activeGoal();
    await addPlans();
    const lines = [1, 2].map((n) => `Plan number ${n} (T4009, draft): cleo docs fetch plan-${n}`);
    const view = await read();
    expect(view?.goal).toMatchObject({ runId: 'active-run' });
    expect(view?.plans).toMatchObject({ count: 2, waitingOnOwner: 0 });
    expect([...(view?.plans?.lines ?? [])].sort()).toEqual(lines);
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    const brief = await computeBriefing(root, { prs: false });
    expect(brief.resume?.goal).toMatchObject({ runId: 'active-run' });
    expect([...(brief.resume?.plans?.lines ?? [])].sort()).toEqual(lines);
  });

  it.each([
    0, 20, 40, 60,
  ])('plans take no goal, hold, action or decision from resume with %i STOPs (T16615)', async (stops) => {
    await activeGoal();
    const { storeDecision } = await import('../../memory/decisions.js');
    for (const n of [1, 2, 3])
      await storeDecision(root, {
        type: 'technical',
        decision: `Rule number ${n} ${'in force '.repeat(20)}`,
        rationale: 'Synthetic decision',
        confidence: 'medium',
        contextTaskId: 'T4009',
        confirmationState: 'accepted',
        decidedBy: 'agent',
        _skipGate: true,
      });
    await addStops(0, stops, ' Record approval in the log.');
    const before = await read();
    await addPlans();
    const after = await read();
    for (const key of [
      'goal',
      'holds',
      'savedNextAction',
      'blockers',
      'status',
      'prs',
      'decisions',
    ] as const)
      expect(after?.[key], key).toEqual(before?.[key]);
    if (stops === 0) expect(before?.decisions?.items).toHaveLength(3);
    expect(bytes(after)).toBeLessThanOrEqual(8192);
  });

  it('T16589 names the goal on a full board, and counts every STOP', async () => {
    await activeGoal();
    await addStops(0, 75);
    const full = await readResumeLead(root, false, true);
    expect(bytes(full)).toBeLessThanOrEqual(8192);
    expect(full.goal).toMatchObject({ line: GOAL_LINE });
    const { current, omitted } = full.directives!;
    expect([current.length, omitted]).toEqual([75, undefined]);
    expectListed(await read(), 75);
  });

  it('calls the board and resume partial, with no cursor, when a STOP does not fit (T15642)', async () => {
    await addStops(0, 45);
    for (let i = 45; i < 70; i++)
      await captureSessionHolds(root, `ses_${i}`, { note: `${stopText(i)} ${'x'.repeat(200)}` });
    const board = await readResumeLead(root, false, true);
    expect(bytes(board)).toBeLessThanOrEqual(8192);
    const shown = board.directives?.current.length ?? 0;
    expect(shown).toBeGreaterThan(15);
    expect(board).toMatchObject({
      handoffState: 'partial',
      handoff: { success: false, error: { fix: 'cleo session board --cursor rules' } },
      leadTransfer: {
        next: expect.stringContaining('directives.omitted.read and obey every STOP or HOLD first'),
      },
      directives: { omitted: { holds: 70 - shown, read: 'cleo session board --cursor rules' } },
      recheckCursor: null,
    });
    const view = await read();
    // Each hold keeps at least a line. A cut one is counted as not shown (T15916).
    expect(view?.holds).toHaveLength(70);
    const left = view!.holds.filter((hold) => hold.text.endsWith('…')).length;
    expect(left).toBeGreaterThan(0);
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      status: 'partial',
      statusReason: expect.stringContaining(`${left} STOP or HOLD did not fit`),
      cursor: null,
    });
    expect(view?.omitted).toContainEqual({
      section: 'holds',
      count: left,
      read: 'cleo session board --cursor rules',
    });
    expect(leadViewIncomplete(view!)).toEqual(expect.arrayContaining(['handoff', 'holds']));
  });

  it('T16129 keeps the STOP and the rule of the lead whole behind fifteen long holds of other sessions', async () => {
    const long = (start: string) =>
      `${start} ${'ask the reviewer about the finding '.repeat(20)}`.slice(0, 480);
    const lead = long('STOP: do not merge PR #9101 before the owner says so,');
    const rule = long('Never merge with --admin,');
    await addLeadDirective(root, { text: lead });
    await addLeadDirective(root, { text: rule });
    for (let i = 1; i <= 15; i++)
      await captureSessionHolds(root, `ses_${i}`, {
        note: long(`STOP: worker hold ${i}, leave the labels alone,`),
      });
    const view = (await read())!;
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    expect(view.holds.slice(0, 2).map((hold) => hold.text)).toEqual([lead, rule]);
    // Every other hold keeps at least a line (T15916), and the count says whose the cut ones are.
    expect(view.holds).toHaveLength(17);
    const left = view.holds.filter((hold) => hold.text.endsWith('…')).length;
    expect(left).toBeGreaterThan(0);
    expect(view.statusReason).toContain(
      `${left} STOP or HOLD did not fit (${left} from other sessions). Run omitted[].read before acting.`,
    );
    expect(view).toMatchObject({ savedNextAction: ACTION, blockers: BLOCKERS, status: 'partial' });
  });

  it('never passes 8192 bytes with the count of unknown holders, whatever is cut (T16165)', async () => {
    const long = (start: string) =>
      `${start} ${'ask the reviewer about the finding '.repeat(20)}`.slice(0, 480);
    await addLeadDirective(root, {
      text: long('STOP: do not merge PR #9101 before the owner says so,'),
    });
    await addLeadDirective(root, { text: long('Never merge with --admin,') });
    for (let i = 1; i <= 15; i++)
      await captureSessionHolds(root, `ses_${i}`, {
        note: long(`STOP: worker hold ${i}, leave the labels alone,`),
      });
    const row = getNativeTasksDb(root)!
      .prepare('SELECT notes_json FROM tasks_tasks WHERE id = ?')
      .get('T4009');
    const [saved = ''] = JSON.parse(String(row?.['notes_json'])) as string[];
    // One byte more each time, so that an answer ends on every byte beside the ceiling.
    for (let i = 0; i < 70; i++) {
      const action = `${ACTION} ${'ü'.repeat(i >> 1)}${'x'.repeat(i % 2)}`;
      note('T4009', saved.replace(ACTION, action));
      const { budget, ...view } = (await read())!;
      expect(bytes({ ...view, budget }), `action ${i}`).toBeLessThanOrEqual(8192);
      expect(budget.bytes).toBe(bytes(view));
      expect(budget.limitBytes).toBeLessThanOrEqual(8192);
      expect(view).toMatchObject({
        savedNextAction: action,
        blockers: BLOCKERS,
        unknownHolders: { count: 1, read: expect.stringMatching(/^cleo briefing/) },
      });
      expect(view.holds).toHaveLength(17);
    }
  }, 120_000);

  it('shows every standing directive whole until it is retired (T15642)', async () => {
    const rule = 'Ship stable releases, not only canaries.';
    const { directive } = await addLeadDirective(root, { text: rule });
    // A hold written at session end is a directive too, so the session scan leaves it out.
    const stop = 'STOP the T5002 rollout until review.';
    await captureSessionHolds(root, 'ses_worker', { note: stop });
    append('T4010', '2026-12-24 08:00:00', 'HOLD the release.');
    const held = await read();
    expect(held?.holds.map((hold) => hold.text)).toEqual(['HOLD the release.', rule, stop]);
    expect(held?.holds[1]).toMatchObject({ directiveId: directive.id, taskId: 'T4009' });
    expect(held?.inFlight.map((row) => row.id)).toContain('T5002');
    expect((await readLeadStartup(root))?.resume?.holds).toEqual(held?.holds);
    await retireLeadDirective(root, { id: directive.id, reason: 'Done' });
    expect((await read())?.holds.map((hold) => hold.text)).toEqual(['HOLD the release.', stop]);
  });

  it('review 7: counts every root note it does not show and names the read that lists them', async () => {
    const stored = (id: string): string[] =>
      JSON.parse(
        String(
          getNativeTasksDb(root)!
            .prepare('SELECT notes_json FROM tasks_tasks WHERE id = ?')
            .get(id)?.['notes_json'],
        ),
      );
    const rule = '2026-12-20 09:00:00 UTC: Standing rule: deploy only from CI.';
    // One rule sits before the current handoff, one before the latest note on another root.
    note('T4009', rule, ' ', ...stored('T4009'));
    note('T4010', rule, ...stored('T4010'));
    const warning = 'May hold standing rules.';
    const view = await read();
    expect(view).toMatchObject({ savedNextAction: ACTION, status: 'checked' });
    expect(view?.directives.map((d) => d.text)).toEqual([`${DIRECTIVE} T5005 is finished.`]);
    expect(view?.omitted).toEqual([
      {
        section: 'earlierNotes',
        count: 1,
        read: 'cleo show T4009 --recent-notes 1 --before-note 1 --field /data/task/notePage',
        warning,
      },
      {
        section: 'earlierNotes',
        count: 1,
        read: 'cleo show T4010 --recent-notes 1 --before-note 1 --field /data/task/notePage',
        warning,
      },
    ]);
    expect(leadViewIncomplete(view!)).toContain('earlierNotes');
    // The named read returns the rule itself.
    const page = await taskShowOperation(root, { taskId: 'T4009', recentNotes: 1, beforeNote: 1 });
    expect(page).toMatchObject({ data: { task: { notePage: { items: [rule] } } } });
    // Long histories must remain reachable without fetching every note at once.
    const rules = Array.from({ length: 30 }, (_, i) => `Rule ${i}`);
    note('T4010', ...rules);
    expect((await read())?.omitted).toContainEqual({
      section: 'earlierNotes',
      count: 29,
      read: 'cleo show T4010 --recent-notes 20 --before-note 29 --field /data/task/notePage',
      warning: `${warning} Follow nextBeforeNote through note 1.`,
    });
    const first = await taskShowOperation(root, {
      taskId: 'T4010',
      recentNotes: 20,
      beforeNote: 29,
    });
    if (!first.success) throw new Error(first.error.message);
    expect(first.data.task.notePage).toMatchObject({
      items: rules.slice(9, 29),
      nextBeforeNote: 9,
    });
    const older = await taskShowOperation(root, {
      taskId: 'T4010',
      recentNotes: 20,
      beforeNote: 9,
    });
    expect(older).toMatchObject({ data: { task: { notePage: { items: rules.slice(0, 9) } } } });
  });

  it('review 8: no checkpoint of an unverified caller retires a hold, and a retirement is counted', async () => {
    const malformed = JSON.stringify({ leadHandoff: { savedNextAction: 'Ship it.' } });
    const misplaced = JSON.stringify({
      leadHandoff: {
        sourceTaskIds: ['T4009', 'T4010'],
        prNumber: 334,
        revisionSha: HEAD,
        receiptId: 'receipt',
        blockers: [],
        savedNextAction: ACTION,
      },
    });
    append('T4010', '2026-12-24 08:00:00', 'STOP. No release.');
    append('T4010', '2026-12-24 09:00:00', malformed);
    append('T4010', '2026-12-24 10:00:00', misplaced);
    append('T4009', '2099-01-01 10:00:00', 'STOP. Do not merge #334.');
    append('T4009', '2099-01-01 11:00:00', malformed);
    const held = await read();
    expect(held).toMatchObject({
      savedNextAction: ACTION,
      status: 'superseded',
      statusReason: expect.stringContaining('Held by a STOP or HOLD note.'),
      holds: [
        { taskId: 'T4009', text: 'STOP. Do not merge #334.' },
        { taskId: 'T4010', text: 'STOP. No release.' },
      ],
    });
    expect(held?.omitted?.map((entry) => entry.section)).not.toContain('retiredHolds');
    // Valid, but not saved by the verified lead: both stand (T15717).
    await updateTask({ taskId: 'T4009', notes: ACTION, checkpointPr: 334 }, root);
    const kept = await read();
    expect(kept?.holds.map((hold) => hold.taskId)).toEqual(['T4009', 'T4010']);
    expect(kept?.omitted?.map((entry) => entry.section)).not.toContain('retiredHolds');
    // The command retires one note, and the view counts it.
    await retireLeadDirective(root, { id: 'T4009#2', reason: 'Merged by the owner.' });
    const retired = await read();
    expect(retired?.holds.map((hold) => hold.taskId)).toEqual(['T4010']);
    expect(retired?.omitted).toContainEqual({
      section: 'retiredHolds',
      count: 1,
      read: 'cleo show T4009 --recent-notes 1 --before-note 2 --field /data/task/notePage',
    });
  });

  it('T15726 recovers an old STOP behind more than a page of harmless candidates', async () => {
    const accessor = await getTaskAccessor(root);
    for (let i = 0; i < 60; i++)
      await accessor.upsertSingleSession({
        id: `ses_old_${i}`,
        name: 'old',
        status: 'ended',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: AT,
        endedAt: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        handoffJson: JSON.stringify({
          note: i === 0 ? 'STOP: never silently skip this' : 'Stop the server.',
        }),
      } as Session);
    const view = await read();
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      status: 'checked',
      holds: [{ sessionId: 'ses_old_0', text: 'STOP: never silently skip this' }],
    });
    expect(view?.cursor).toBeTruthy();
    expect(view?.omitted?.some((item) => item.section === 'sessions')).not.toBe(true);
  });

  it('T15726 surfaces a hold in an older blocker and routes the remaining evidence to one board read', async () => {
    const accessor = await getTaskAccessor(root);
    const stop = 'STOP: keep the current lead';
    await accessor.upsertSingleSession({
      id: 'ses_legacy',
      name: 'old',
      status: 'ended',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: AT,
      endedAt: AT,
      debriefJson: JSON.stringify({
        handoff: { continuation: { blockers: [stop, 'Awaiting CI'] } },
      }),
    } as Session);
    expect(await read()).toMatchObject({
      holds: [{ sessionId: 'ses_legacy', text: stop, at: AT }],
      omitted: [{ section: 'sessionBlockers', count: 1, read: 'cleo session board --lead' }],
    });
  });

  it('T15865 counts missing heads and opens the same listing through Cleo', async () => {
    github('OPEN', 99);
    const view = await read();
    const shown = view?.prs.heads?.length ?? 0;
    expect(view?.prs.open).toBe(100);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(100);
    expect(view?.omitted).toContainEqual({
      section: 'prHeads',
      count: 100 - shown,
      read: expect.stringMatching(/^cleo session board --lead --cursor heads\.0\./),
    });
    const command = view?.omitted?.find((row) => row.section === 'prHeads')?.read;
    const cursor = command!.split(' ').at(-1)!;
    const page = await readLeadHeadPage(root, cursor);
    expect(page?.openPrHeads).toHaveLength(100);
    expect(page?.openPrHeads.slice(0, shown)).toEqual(view?.prs.heads);
    // Heads outrank the notes and task rows, which stay reachable.
    expect(shown).toBeGreaterThan(20);
    expect(view?.directives.every((note) => note.read)).toBe(true);
    expect(bytes(view)).toBeLessThanOrEqual(4096);
    // The hook reports the gaps of the view it sends, not those of the board behind it.
    await seat('lead-session');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'lead-session');
    const hook = await readLeadStartup(root);
    expect(hook?.board).toBeNull();
    expect(hook?.incomplete).toEqual(leadViewIncomplete(hook!.resume!));
    expect(hook?.incomplete).toContain('PR heads');
    expect(hook?.resume?.omitted?.find((row) => row.section === 'prHeads')?.read).toBe(command);
    github('OPEN', 45);
    expect(await readLeadHeadPage(root, cursor)).toBeNull();
  });

  it('the seat selects the view, never whether there is one', async () => {
    const orphans = await import('../orphan-recovery.js');
    const reconcile = vi.spyOn(orphans, 'reconcileOnResume');
    const bare = (mbx = true) => computeLeadContinuity(root, { prs: false, mbx, reconcile: true });
    const notice = 'incumbent live: the-lead@box, read-only, do not take over';
    await seat('lead-session');
    // The last four inherit the lead's session id without being the lead.
    for (const env of [
      {},
      { CLAUDE_CODE_SESSION_ID: 'other-session' },
      { CLAUDE_CODE_SESSION_ID: 'lead-session', CLEO_AGENT_ROLE: 'worker' },
      { CLAUDE_CODE_SESSION_ID: 'lead-session', CLEO_AGENT_ROLE: 'subagent' },
      { CLAUDE_CODE_SESSION_ID: 'lead-session', CLEO_AGENT_ID: 'helper' },
      { CLAUDE_CODE_SESSION_ID: 'lead-session', CODEX_THREAD_ID: 'nested-codex' },
    ]) {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const view = await bare();
      expect(view, JSON.stringify(env)).toMatchObject({ notice, savedNextAction: ACTION });
      expect(view?.more.board).toBe('cleo session board');
      for (const key of Object.keys(env)) vi.stubEnv(key, undefined);
    }
    // A read-only view never recovers sessions or releases claims.
    expect(reconcile).not.toHaveBeenCalled();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'lead-session');
    const mine = await bare();
    expect(mine).toMatchObject({ incumbent: { state: 'live', agent: 'the-lead' } });
    expect(mine).not.toHaveProperty('notice');
    // The holder's id is never printed: it would resume the lead's own session.
    expect(JSON.stringify(mine)).not.toContain('lead-session');
    expect(await bare(false)).toMatchObject({
      savedNextAction: ACTION,
      incumbent: { state: 'skipped' },
    });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it('review 4: names every root that supplied no note, and why', async () => {
    const accessor = await getTaskAccessor(root);
    for (const id of ['T4011', 'T4012']) await accessor.upsertSingleTask(task(id));
    getNativeTasksDb(root)!
      .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
      .run('{broken', 'T4012');
    await anchorRoots('T4009', 'T4010', 'T4011', 'T4012', 'T4999');
    const view = await read();
    expect(view?.rootsWithoutNote).toEqual([
      { taskId: 'T4011', reason: 'no-notes' },
      { taskId: 'T4012', reason: 'unreadable' },
      { taskId: 'T4999', reason: 'missing' },
    ]);
    expect(leadViewIncomplete(view!)).toContain('notes');
  });

  it('review 5: carries a cursor, a worker count and the longer reads', async () => {
    const records = await import('../../orchestrate/worker-records.js');
    vi.spyOn(records, 'isCurrentOrcaWorker').mockReturnValue(true);
    const list = vi.spyOn(records, 'listWorkerRecords');
    expect((await read())?.workers).toEqual({
      recorded: 0,
      read: 'cleo session board --workers',
    });
    list.mockRejectedValueOnce(new Error('unreadable'));
    expect((await read())?.workers.recorded).toBeNull();
    const view = await read();
    expect(view?.more).toEqual({
      lead: 'cleo session board --lead --prs --no-mbx',
      board: 'cleo resume --board',
    });
    // The cursor rechecks exactly the read it is printed beside.
    expect(view?.cursor).toMatch(/^lead\.[\w-]{43}$/);
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(view?.cursor);
    expect((await readResumeLead(root, false, false)).recheckCursor).not.toBe(view?.cursor);
    expect((await read(false))?.more.lead).toBe('cleo session board --lead --no-mbx');
  });

  it('gives the lead hook the same view as the CLI and falls back without a typed handoff', async () => {
    // An unreachable mailbox leaves the holder unknown and the matching action checked.
    expect(await computeLeadContinuity(root)).toMatchObject({
      status: 'checked',
      incumbent: { state: 'unknown' },
    });
    await seat('lead-session');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'lead-session');
    const hook = await readLeadStartup(root);
    const cli = await computeLeadContinuity(root);
    expect(cli).toMatchObject({ status: 'checked', incumbent: { state: 'live' } });
    expect(JSON.stringify(hook?.resume)).toBe(JSON.stringify(cli));
    expect(hook?.incomplete).toEqual([]);
    note('T4009', 'Plain prose only');
    expect(await read()).toBeNull();
    expect((await readLeadStartup(root))?.resume).toBeNull();
  });

  it('T16323: rechecks the current project lesson without exposing its incident', async () => {
    const brain = await getBrainAccessor(root);
    const before = (await read())!;
    expect(before).not.toHaveProperty('projectLesson');
    const lesson = {
      id: 'O-check',
      type: 'lesson',
      title: 'Check the saved head before merging',
      narrative: 'Private incident detail',
      sourceType: 'manual',
      createdAt: AT,
    } as const;
    await brain.addObservation(lesson);
    const view = (await read())!;
    expect(view.projectLesson).toEqual({
      id: lesson.id,
      rule: lesson.title,
      _next: { fetch: 'cleo memory fetch O-check' },
    });
    expect(JSON.stringify(view)).not.toContain(lesson.narrative);
    expect(view.cursor).toMatch(/^lead\./);
    expect(view.cursor).not.toBe(before.cursor);
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(view.cursor);

    const replacement = { ...lesson, id: 'O-new', title: 'Verify both heads before merging' };
    await brain.addObservation(replacement);
    await brain.updateObservation(lesson.id, { invalidAt: AT, supersededBy: replacement.id });
    const changed = (await read())!;
    expect(changed.projectLesson?.rule).toBe(replacement.title);
    expect(changed.cursor).not.toBe(view.cursor);
    await brain.updateObservation(replacement.id, { invalidAt: AT });
    const retired = (await read())!;
    expect(retired).not.toHaveProperty('projectLesson');
    expect(retired.cursor).not.toBe(changed.cursor);
    await brain.addObservation({ ...lesson, id: 'O-unsafe && false' });
    const unavailable = (await read())!;
    expect(unavailable.projectLesson).toBeNull();
    expect(unavailable.savedNextAction).toBe(ACTION);
    expect(JSON.stringify(unavailable)).not.toContain('O-unsafe');
  });

  it('T16207: names a moved head with both revisions and an unanswered unmet verdict', async () => {
    const OLD = 'cd34'.repeat(10);
    const link = (prNumber: number, headSha: string) =>
      linkTaskPr(
        root,
        { taskId: 'T5002', prNumber },
        { readPr: async () => ({ headSha, state: 'OPEN', ciState: 'success' }) },
      );
    const blocked = (checkpointBlockers: string[]) =>
      updateTask({ taskId: 'T4009', notes: ACTION, checkpointPr: 334, checkpointBlockers }, root);
    const judge = (id: string, prNumber: number, ac: string, verdict: string, more: object = {}) =>
      getNativeTasksDb(root)!
        .prepare(
          "INSERT INTO tasks_audit_log (id, timestamp, action, task_id, actor, details_json) VALUES (?, ?, 'review.verdict', 'T5002', 'reviewer', ?)",
        )
        .run(
          id,
          AT,
          JSON.stringify({
            ...{ id, taskId: 'T5002', prNumber, ac, verdict, headSha: HEAD, reason: 'Fixture' },
            reviewer: { sessionId: `ses_${id}`, agentId: id },
            authors: { sessionIds: ['ses_worker'], agentIds: ['agent-one'] },
            createdAt: AT,
            ...more,
          }),
        );
    await updateTask({ taskId: 'T5002', acceptance: ['One', 'Two', 'Three'] }, root);
    await link(400, OLD);
    await link(401, HEAD);
    const named = ['Review of #400 is missing', 'CI of #401 is red'];
    // The recorded head comes from the listing at the save, else from the last receipt before it.
    for (const listed of [1, 0]) {
      github('OPEN', listed, OLD);
      await blocked(named);
      github('OPEN', 3);
      const view = await read();
      expect(view?.checkpoint.prChanges).toEqual({ headMoved: [400] });
      expect(view?.movedHeads).toEqual({
        count: 1,
        items: [{ number: 400, recorded: OLD, live: HEAD }],
      });
    }
    // A receipt taken after the save cannot hide the move.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await link(400, HEAD);
    expect((await read())?.movedHeads?.count).toBe(1);

    await blocked(named);
    const before = await read();
    expect(before).not.toHaveProperty('movedHeads');
    expect(before).not.toHaveProperty('unmetVerdicts');
    expect(before?.cursor).toMatch(/^lead\./);
    judge('met', 401, 'AC1', 'met');
    judge('unmet', 401, 'AC3', 'unmet');
    judge('older', 401, 'AC2', 'unmet', { headSha: OLD });
    judge('closed', 999, 'AC2', 'unmet');
    judge('own', 402, 'AC1', 'unmet', { reviewer: { sessionId: 'ses_worker', agentId: null } });
    const unmet = await read();
    expect(unmet?.unmetVerdicts).toEqual({
      count: 1,
      items: [
        {
          pr: 401,
          task: 'T5002',
          acs: ['AC3'],
          read: 'cleo review check 401 --task T5002 --ac AC3',
        },
      ],
    });
    expect(unmet?.cursor).not.toBe(before?.cursor);
    judge('answer', 401, 'AC3', 'met', { answers: 'unmet', createdAt: FUTURE });
    expect(await read()).not.toHaveProperty('unmetVerdicts');

    // Many of both: the counts are exact and no blocker pays for a row.
    github('OPEN', 0);
    const many = Array.from({ length: 60 }, (_, i) => 400 + i);
    for (const pr of many) {
      await link(pr, OLD);
      judge(`many${pr}`, pr, 'AC2', 'unmet');
    }
    const blockers = many.map((pr) => `CI of #${pr} is red`);
    await blocked(blockers);
    github('OPEN', 60);
    const beforeLesson = (await read())!;
    const lessonId = 'O-6cab47f2-d5c9-4fed-ae96-1433c7037332';
    await (await getBrainAccessor(root)).addObservation({
      id: lessonId,
      type: 'lesson',
      title: 'Δ'.repeat(200),
      sourceType: 'manual',
      createdAt: AT,
    });
    const full = (await read())!;
    expect(full.projectLesson?._next.fetch).toBe(`cleo memory fetch ${lessonId}`);
    expect(full.projectLesson?.rule).toBeNull();
    expect(full.holds).toEqual(beforeLesson.holds);
    expect(full.incumbent).toEqual(beforeLesson.incumbent);
    expect(full.transferAuthorized).toBe(beforeLesson.transferAuthorized);
    expect(bytes(full)).toBeLessThanOrEqual(8192);
    expect(full).toMatchObject({ savedNextAction: ACTION, blockers });
    // What has no row is still named, and the named read shows it as it is on GitHub now.
    const { unmetVerdicts, movedHeads, checkpoint } = full;
    expect(unmetVerdicts).toMatchObject({
      count: 60,
      read: 'cleo review check <pr> --task <task> --ac <ac>',
    });
    expect([
      ...unmetVerdicts!.items.map(({ pr }) => pr),
      ...(unmetVerdicts?.rest?.['T5002 AC2'] ?? []),
    ]).toEqual(many);
    const deps = {
      prHead: async () => HEAD,
      prDiff: async () => null,
      prCommitMessages: async () => null,
      prBody: async () => 'Closes: T5002 AC1',
    };
    // As the command calls it: without --ac it hides a criterion that the PR does not claim.
    const left = unmetVerdicts?.rest?.['T5002 AC2']?.at(-1);
    expect(left).toBe(459);
    const unmetGap = expect.objectContaining({ ac: 'AC2', kind: 'unmet' });
    const [claimed] = await checkPrReviews(root, 459, ['T5002'], { deps, claimedFromBody: true });
    expect(claimed?.gaps).not.toContainEqual(unmetGap);
    const [check] = await checkPrReviews(root, 459, ['T5002'], { deps, acs: ['AC2'] });
    expect(check?.gaps).toEqual([unmetGap]);
    // The visible and the named ones are all 60, each with the head recorded at the save.
    expect(movedHeads).toMatchObject({ count: 60, shows: 'live heads; saved ones are in rest' });
    expect(movedHeads?.items.length).toBeLessThan(60);
    const saved = {
      ...Object.fromEntries(movedHeads!.items.map((row) => [row.number, row.recorded.slice(0, 7)])),
      ...movedHeads?.rest,
    };
    expect(saved).toEqual(Object.fromEntries(many.map((pr) => [pr, OLD.slice(0, 7)])));
    expect(checkpoint.prChanges?.headMoved).toEqual(many);
    const page = await readLeadHeadPage(root, movedHeads!.read!.split(' ').at(-1)!);
    const live = new Map(page?.openPrHeads.map((pr) => [pr.number, pr.headRefOid]));
    expect(many.filter((pr) => live.get(pr) !== HEAD)).toEqual([]);
  }, 60_000);

  it('T16207: counts the jobs that no row names', async () => {
    const { registerBackgroundJob } = await import('../background-jobs.js');
    const job = { sessionId: 'previous', purpose: 'Check the store', command: './check' };
    const gone = { bootAtMs: () => 0, isAlive: () => false };
    const targeted = { ...job, kind: 'watcher', target: '#334', restartHint: './watch' };
    await registerBackgroundJob(root, targeted, gone);
    const listed = await read(false);
    expect(listed?.harnessJobs?.items).toHaveLength(1);
    expect(listed).not.toHaveProperty('registeredJobs');
    for (let i = 0; i < 3; i++)
      await registerBackgroundJob(root, { ...job, restartHint: './check' }, gone);
    expect((await read(false))?.registeredJobs).toEqual({
      counts: { held: 0, running: 0, gone: 4, unknown: 0 },
      cli: 'cleo session job list',
    });
  });

  it('T15643: plain resume lists a gone job with its re-arm command, then unknown and live ones', async () => {
    const { registerBackgroundJob } = await import('../background-jobs.js');
    const job = { sessionId: 'previous', owner: 'lead', purpose: 'watch CI', command: './watch' };
    const live = {
      ...job,
      kind: 'watcher',
      target: '#42',
      restartHint: './live',
      pid: process.pid,
    };
    await registerBackgroundJob(root, live);
    const lost = { ...job, kind: 'worker', remoteId: 'orca-12', target: 'T5002' };
    await registerBackgroundJob(root, { ...lost, restartHint: 'check orca-12' });
    const restartHint = 'DB_PASS=hunter2 ./watch 334 --token $TOKEN';
    await registerBackgroundJob(
      root,
      { ...job, kind: 'watcher', target: '#334', restartHint },
      { bootAtMs: () => 0, isAlive: () => false },
    );
    const resume = (mbx: boolean) =>
      computeLeadContinuity(root, { prs: false, mbx, reconcile: true });
    const view = await resume(false);
    expect(view).toMatchObject({ savedNextAction: ACTION, status: 'checked' });
    expect(view?.harnessJobs).toMatchObject({
      items: [
        {
          kind: 'watcher',
          owner: 'lead',
          target: '#334',
          status: 'gone',
          needsRearm: true,
          rearmCommand: 'DB_PASS=[REDACTED] ./watch 334 --token $TOKEN',
        },
        { kind: 'worker', owner: 'lead', target: 'T5002', status: 'unknown', needsRearm: false },
        {},
      ],
      cli: 'cleo session job list',
    });
    expect(view?.harnessJobs?.items.slice(2)).toEqual([
      { kind: 'watcher', owner: 'lead', target: '#42', status: 'live' },
    ]);
    expect(view?.harnessJobs?.items[1]?.rearmCommand).toBe('check orca-12');
    // Another live lead: the job stays visible, the command that writes does not.
    await seat('lead-session');
    const watching = await resume(true);
    expect(watching).toMatchObject({
      notice: expect.stringContaining('read-only'),
      harnessJobs: {
        items: [{ status: 'gone', needsRearm: true }, { status: 'unknown' }, { status: 'live' }],
      },
    });
    expect(JSON.stringify(watching)).not.toContain('rearmCommand');
    // An unreadable registry is a gap, never an empty list.
    await writeFile(join(root, '.cleo', 'background-jobs.json'), '{broken');
    const unreadable = await resume(false);
    expect(unreadable).not.toHaveProperty('harnessJobs');
    expect(leadViewIncomplete(unreadable!)).toContain('jobs');
  });

  it('T15643: the resume cursor is the one session board --lead checks, jobs included', async () => {
    const { registerBackgroundJob, holdBackgroundJob } = await import('../background-jobs.js');
    const before = (await read())?.cursor;
    const job = { sessionId: 's', target: '#334', purpose: 'CI', command: './watch' };
    const jobs = [];
    // More than the lead board's job budget shows, so its cursor must cover hidden rows too.
    for (let i = 0; i < 8; i++)
      jobs.push(
        await registerBackgroundJob(
          root,
          { ...job, restartHint: `./watch ${i} ${'x'.repeat(150)}` },
          { bootAtMs: () => 0, isAlive: () => false },
        ),
      );
    const view = await read();
    const board = await readResumeLead(root, false, true);
    expect(view?.more.lead).toBe('cleo session board --lead --prs --no-mbx');
    expect(view?.cursor).toMatch(/^lead\.[\w-]{43}$/);
    expect(view?.cursor).not.toBe(before);
    expect(board.recheckCursor).toBe(view?.cursor);
    expect(view?.harnessJobs?.items).toHaveLength(8);
    expect(board.harnessJobs?.omitted).toBeGreaterThan(0);
    // The oldest row is hidden on the board. A change to it still moves both cursors.
    expect(board.harnessJobs?.items.map(({ id }) => id)).not.toContain(jobs[0]?.id);
    await holdBackgroundJob(root, jobs[0]!.id, 'wait');
    const held = await read();
    expect(held?.cursor).not.toBe(view?.cursor);
    expect((await readResumeLead(root, false, true)).recheckCursor).toBe(held?.cursor);
  });

  it('T15643: jobs leave every STOP, the partial state and the cursors as they are without jobs', async () => {
    const { registerBackgroundJob, BACKGROUND_JOBS_FILE } = await import('../background-jobs.js');
    const registry = join(root, BACKGROUND_JOBS_FILE);
    const evidence = async () => {
      const view = await read();
      const board = await readResumeLead(root, false, true);
      expect(bytes(board)).toBeLessThanOrEqual(8192);
      if (board.prCheck.state === 'live' && board.prCheck.headsOmitted)
        expect(board.headsRead).toMatch(/^cleo session board --lead --cursor heads\.0\./);
      expect(view?.cursor).toBe(board.recheckCursor);
      return {
        jobs: Boolean(board.harnessJobs) || board.next === '3 jobs: cleo session job list',
        view: [view?.savedNextAction, view?.status, view?.holds, view?.blockers, view?.directives],
        board: [board.directives, board.handoffState, board.handoff, board.recheckCursor === null],
      } as const;
    };
    for (const [from, to, padding, partial] of [
      [0, 45, '', false],
      [45, 70, ' ' + 'x'.repeat(200), true],
    ] as const) {
      await rm(registry, { force: true });
      await addStops(from, to, padding);
      const without = await evidence();
      // Matching two smaller pages would still lose STOPs.
      expect(without.board[0]?.current.length).toBeGreaterThanOrEqual(partial ? 25 : 45);
      expect(without.jobs).toBe(false);
      expect(without.board[3]).toBe(partial);
      // The holds leave no room for the root notes, and a cut note is never `checked` (T15916).
      expect(without.view[1]).toBe('partial');
      for (let i = 0; i < 3; i++)
        await registerBackgroundJob(root, {
          sessionId: 's',
          target: '#334',
          kind: 'worker',
          command: './watch',
          purpose: 'CI',
          restartHint: './watch 334',
        });
      expect(await evidence()).toEqual({ ...without, jobs: true });
    }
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
      kept: 0,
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
    holds: [],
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
    workers: { recorded: 0, read: 'cleo session board --workers' },
    omitted: [],
    cursor: null,
    more: { lead: 'cleo session board --lead', board: 'cleo resume --board' },
    ...over,
  });

  it('T16464 fits live CI on a crowded unheld page and never spends a hold on the lookup', () => {
    const dense = source();
    const targetCi = {
      number: 334,
      saved: 'pending' as const,
      live: 'unknown' as const,
      read: 'gh pr view 334 '.repeat(16),
    };
    const view = fitLeadView({ ...dense, prs: { ...dense.prs, targetCi } });
    expect(view.prs.targetCi).toEqual(targetCi);
    expect(view.holds).toEqual([]);
    expect(view.transferAuthorized).toBe(false);
    expect(view.omitted?.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);

    const base = source({
      blockers: [],
      directives: [],
      inFlight: [],
      prs: { state: 'live', heads: [] },
    });
    const held = (size: number) => ({
      ...base,
      holds: [{ taskId: 'T4010', noteNumber: 3, at: AT, text: 'STOP. ' + 'x'.repeat(size) }],
    });
    const room = 8192 - 48 - fitLeadView(held(0)).budget.bytes;
    for (const spare of [0, 120]) {
      const full = held(room - spare);
      const withCi = fitLeadView({ ...full, prs: { ...full.prs, targetCi } });
      expect(withCi.holds).toEqual(fitLeadView(full).holds);
      expect(withCi.prs.targetCi?.read).toBeUndefined();
      if (spare) expect(withCi.prs.targetCi?.live).toBe('unknown');
      expect(Buffer.byteLength(JSON.stringify(withCi))).toBeLessThanOrEqual(8192);
    }
  });

  it('T15878 previews the actual stop instruction and keeps a short standing rule', () => {
    const stop = 'STOP: do not merge #900 until the owner answers.';
    const rule = { directiveId: 'D1', text: 'Review each change with its owner.' };
    const blockers = Array.from(
      { length: 14 },
      (_, i) => `Condition ${i}. ${'Check. '.repeat(30)}`,
    );
    const view = fitLeadView(
      source({
        blockers,
        holds: [
          { ...rule, rule: true },
          ...Array.from({ length: 4 }, (_, i) => ({
            taskId: 'T4010',
            noteNumber: i + 1,
            at: '2026-11-30T00:00:00.000Z',
            text: `Workers must not stop at the first red.\n${stop}\n`.padEnd(1540, 'x'),
          })),
        ],
      }),
    );
    expect(view.blockers).toEqual(blockers);
    expect(view.holds).toEqual([{ text: rule.text }]);
    expect(
      view.omitted?.filter((row) => row.section === 'holds').map((row) => row.warning),
    ).toEqual(Array(4).fill(stop));
    expect(view.status).toBe('partial');
    expect(bytes(view)).toBeLessThanOrEqual(8192);
  });

  it('T16129 cuts holds of other sessions to a line before it leaves out a rule or a blocker', () => {
    const rule = { directiveId: 'D1', rule: true as const, text: `Rule. ${'r'.repeat(470)}` };
    const foreign = Array.from({ length: 12 }, (_, i) => ({
      directiveId: `S${i}`,
      foreign: true as const,
      text: `STOP lane ${i}. ${'x'.repeat(470)}`,
    }));
    for (const count of [10, 11, 12]) {
      const view = fitLeadView(source({ holds: [...foreign.slice(0, count), rule] }));
      expect(bytes(view)).toBeLessThanOrEqual(8192);
      expect(view.holds[0]?.text).toBe(rule.text);
      expect(view.holds).toHaveLength(count + 1);
      expect(view.blockers).toEqual(BLOCKERS);
    }
  });

  it.each([
    [10, 4096],
    [26, 8192],
  ])('T16096 prints the text of every root note beside %i blockers', (count, limitBytes) => {
    const text = 'The queue holds PR #9101, then #9102. '.repeat(5);
    const view = fitLeadView(
      source({
        blockers: Array.from(
          { length: count },
          (_, i) => `Condition ${i}. ${'Check. '.repeat(10)}`,
        ),
        directives: source().directives.map((note) => ({ ...note, text })),
        inFlight: [],
        prs: { state: 'live', heads: [{ number: 9101, headRefOid: HEAD }] },
      }),
    );
    for (const note of view.directives) expect(text).toContain(note.text.slice(0, 80));
    expect(view.directives.map((note) => note.text)).not.toContain('…');
    expect(view.blockers).toHaveLength(count);
    expect(view).not.toHaveProperty('omitted');
    expect(view.budget.limitBytes).toBe(limitBytes);
    // Room stays for the lines added after the fit.
    expect(bytes(view)).toBeLessThanOrEqual(limitBytes === 4096 ? 4096 : 8192 - 1024);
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
    const left = new Map(view.omitted?.map((entry) => [entry.section, entry]));
    expect(view.inFlight.length + (left.get('tasks')?.count ?? 0)).toBe(60);
    expect((view.prs.heads?.length ?? 0) + (left.get('prHeads')?.count ?? 0)).toBe(100);
    for (const { read: command } of left.values()) expect(command).toMatch(/^(cleo|gh) /);
  });

  const jobs = (count: number, over: object = {}): LeadViewSource['harnessJobs'] => ({
    available: true,
    omitted: 0,
    cli: 'cleo session job list',
    items: Array.from({ length: count }, (_, i) => ({
      id: `job_${i}`,
      kind: 'worker' as const,
      owner: 'lead',
      target: 'T5001',
      status: 'unknown' as const,
      needsRearm: false,
      rearmCommand: './start',
      ...over,
    })),
  });

  it('T15643: jobs never cut a directive or hide a task, and what is left out is counted', () => {
    let counted = 0;
    // Every size of standing directive, across both ceilings.
    for (let length = 100; length <= 6000; length += 100) {
      const over = {
        directives: [{ taskId: 'T1', at: AT, text: 'd'.repeat(length), read: 'cleo show T1' }],
        inFlight: source().inFlight.slice(0, 6),
        prs: { state: 'live' as const, heads: [{ number: 1, headRefOid: HEAD }] },
        blockers: ['b'.repeat(length)],
      };
      const without = fitLeadView(source(over));
      for (const harnessJobs of [
        jobs(10),
        jobs(60, { status: 'gone', rearmCommand: `./start ${'x'.repeat(400)}` }),
        jobs(1, { rearmCommand: 'x'.repeat(9000) }),
        { ...jobs(0)!, available: false },
      ]) {
        const view = fitLeadView(source({ ...over, harnessJobs }));
        expect(view.directives, String(length)).toEqual(without.directives);
        expect(view.inFlight.map(({ id }) => id)).toEqual(without.inFlight.map(({ id }) => id));
        expect(view.blockers).toEqual(without.blockers);
        const shown = view.harnessJobs?.items.length ?? 0;
        // Only the job count has room past the ceiling. A job row never does.
        expect(bytes(view)).toBeLessThanOrEqual(shown ? 8192 : 8192 + 96);
        const left = view.omitted?.find((entry) => entry.section === 'jobs');
        if (!harnessJobs.available) expect(left?.count).toBeNull();
        else expect(shown + (left?.count ?? 0)).toBe(harnessJobs.items.length);
        if (left) {
          counted++;
          expect(left.read).toBe('cleo session job list');
          expect(leadViewIncomplete(view)).toContain('jobs');
        }
      }
    }
    expect(counted).toBeGreaterThan(0);
  });

  it('T15643: with no jobs, a 7.5 KB STOP fills the whole ceiling and prints verbatim', () => {
    const over = {
      blockers: [],
      directives: [],
      inFlight: [],
      prs: { state: 'live' as const, heads: [] },
    };
    const stop = (length: number) => [
      { taskId: 'T4010', noteNumber: 3, at: AT, text: `STOP. ${'x'.repeat(length)}` },
    ];
    // The fitter keeps 48 bytes for `budget`, so this is the largest hold it ever printed.
    const room = 8192 - 48 - fitLeadView(source({ ...over, holds: stop(0) })).budget.bytes;
    expect(room).toBeGreaterThan(7000);
    for (const harnessJobs of [undefined, jobs(0)]) {
      const view = fitLeadView(source({ ...over, holds: stop(room), harnessJobs }));
      expect(view.budget).toEqual({ bytes: 8144, limitBytes: 8192 });
      expect(view.holds).toEqual([{ taskId: 'T4010', at: AT, text: `STOP. ${'x'.repeat(room)}` }]);
      expect(view).not.toHaveProperty('omitted');
      const past = fitLeadView(source({ ...over, holds: stop(room + 1), harnessJobs }));
      // One byte past it, the hold keeps its first line and is counted with its read (T15916).
      expect(past.holds).toEqual([
        { taskId: 'T4010', at: AT, text: expect.stringMatching(/^STOP\. x+…$/) },
      ]);
      expect(past.omitted).toMatchObject([{ section: 'holds', count: 1 }]);
    }
  });

  it.each([
    ['one job', jobs(1), 1],
    ['an unreadable registry', { ...jobs(0)!, available: false }, null],
  ])('T15643: with %s, a STOP and a directive that need the last 96 bytes stay whole', (_, harnessJobs, count) => {
    const over = {
      blockers: [],
      directives: [],
      inFlight: [],
      prs: { state: 'live' as const, heads: [] },
    };
    const stop = (length: number) => ({
      holds: [{ taskId: 'T4010', noteNumber: 3, at: AT, text: `STOP. ${'x'.repeat(length)}` }],
    });
    // One directive at its 1600-byte maximum, beside a STOP that takes the rest.
    const directed = (length: number) => ({
      ...stop(length),
      directives: [{ taskId: 'T1', at: AT, text: 'd'.repeat(1600), read: 'cleo show T1' }],
    });
    for (const fill of [stop, directed]) {
      const room = 8192 - 48 - fitLeadView(source({ ...over, ...fill(0) })).budget.bytes;
      for (const spare of [0, 1, 40, 95, 96]) {
        const evidence = { ...over, ...fill(room - spare) };
        const plain = fitLeadView(source(evidence));
        const view = fitLeadView(source({ ...evidence, harnessJobs }));
        expect(plain.budget.bytes).toBe(8192 - 48 - spare);
        expect(view.holds).toEqual([
          { taskId: 'T4010', at: AT, text: `STOP. ${'x'.repeat(room - spare)}` },
        ]);
        expect(view.directives).toEqual(plain.directives);
        if (fill === directed) expect(view.directives[0]?.text).toBe('d'.repeat(1600));
        expect(view.omitted).toEqual([{ section: 'jobs', count, read: 'cleo session job list' }]);
        expect(leadViewIncomplete(view)).toContain('jobs');
        expect(bytes(view)).toBeLessThanOrEqual(view.budget.limitBytes);
        expect(view.budget.limitBytes).toBeLessThanOrEqual(8192 + 96);
      }
    }
  });

  it('T15643 T15675: a tight saved queue still shows or counts every registered job', () => {
    const reason = 'The saved queue differs from the live heads. '.repeat(6);
    const compactReasons = new Set<string | undefined>();
    for (let length = 5000; length <= 7400; length += 100) {
      const text = 'STOP. ' + 'x'.repeat(length);
      const view = fitLeadView(
        source({
          status: 'unconfirmed',
          statusReason: reason,
          holds: [{ taskId: 'T4010', noteNumber: 3, at: AT, text }],
          harnessJobs: jobs(12),
          prs: {
            state: 'live',
            heads: [{ number: 334, headRefOid: 'b'.repeat(40) }],
            savedQueue: 'differs',
            savedPrQueue: { source: 'declared', entries: [[334, HEAD, 'HOLD']] },
          },
        }),
      );
      expect(view.status).toBe('unconfirmed');
      const left = view.omitted?.find((entry) => entry.section === 'jobs');
      expect((view.harnessJobs?.items.length ?? 0) + (left?.count ?? 0)).toBe(12);
      if (left) expect(left.read).toBe('cleo session job list');
      expect(bytes(view)).toBeLessThanOrEqual(view.budget.limitBytes);
      if (!view.directives.length && view.holds[0]?.text === text) {
        compactReasons.add(view.statusReason);
      }
    }
    // Both compact paths kept the whole STOP, one with the shorter refusal.
    expect(compactReasons).toContain(reason);
    expect(compactReasons).toContain('PR queue changed.');
  });

  it('T15643: PR heads never use the room kept for the job count', () => {
    const over = {
      blockers: [],
      directives: [],
      inFlight: [],
      prs: {
        state: 'live' as const,
        heads: [1, 2].map((number) => ({ number, headRefOid: HEAD })),
      },
    };
    const stop = (length: number) => [
      { taskId: 'T4010', noteNumber: 3, at: AT, text: `STOP. ${'x'.repeat(length)}` },
    ];
    let counted = 0;
    for (let length = 7000; length <= 7600; length += 10) {
      const evidence = { ...over, holds: stop(length) };
      const plain = fitLeadView(source(evidence));
      for (const harnessJobs of [jobs(1), { ...jobs(0)!, available: false }]) {
        const { omitted, budget, ...view } = fitLeadView(source({ ...evidence, harnessJobs }));
        if (budget.limitBytes <= 8192) continue;
        counted++;
        const { omitted: gaps = [], budget: _, ...same } = plain;
        expect(view, String(length)).toEqual(same);
        const line = { section: 'jobs', count: harnessJobs.available ? 1 : null };
        expect(omitted).toHaveLength(gaps.length + 1);
        expect(omitted).toEqual(expect.arrayContaining([...gaps, expect.objectContaining(line)]));
      }
    }
    expect(counted).toBeGreaterThan(0);
  });

  it('T15643: ten unknown workers use the second ceiling instead of cutting a 900 byte directive', () => {
    const over = {
      directives: [{ taskId: 'T1', at: AT, text: 'd'.repeat(900), read: 'cleo show T1' }],
      inFlight: source().inFlight.slice(0, 6),
      prs: { state: 'live' as const, heads: [] },
    };
    const view = fitLeadView(source({ ...over, harnessJobs: jobs(10) }));
    expect(view.directives).toEqual([{ taskId: 'T1', at: AT, text: 'd'.repeat(900) }]);
    expect(view.inFlight).toHaveLength(6);
    expect(view.harnessJobs?.items).toHaveLength(10);
  });

  it('T15643: shows a long command by its first line and size, and a live job in one short row', () => {
    const over = { directives: [], inFlight: [], prs: { state: 'live' as const, heads: [] } };
    const command = `./watch\n${'x'.repeat(9000)}`;
    const row = (fields: object, notice?: string) =>
      fitLeadView(source({ ...over, notice, harnessJobs: jobs(1, fields) })).harnessJobs?.items[0];
    expect(row({ rearmCommand: command })).toMatchObject({
      rearmCommand: './watch…',
      rearmBytes: 9008,
    });
    expect(row({ rearmCommand: './start' })).not.toHaveProperty('rearmBytes');
    expect(row({ rearmCommand: 'Δ'.repeat(4500) })).toMatchObject({
      rearmCommand: `${'Δ'.repeat(120)}…`,
      rearmBytes: 9000,
    });
    expect(row({ rearmCommand: command }, 'read-only')).not.toHaveProperty('rearmCommand');
    expect(row({ rearmCommand: undefined, holdReason: 'wait\nfor it' })).toMatchObject({
      holdReason: 'wait…',
    });
    expect(row({ status: 'live', rearmCommand: command })).toEqual({
      kind: 'worker',
      owner: 'lead',
      target: 'T5001',
      status: 'live',
    });
  });

  it('review 6: never gives up the action or a hold for 900 released claims', () => {
    const holds = [{ taskId: 'T4010', noteNumber: 3, at: AT, text: 'STOP. No merges.' }];
    const released = Array.from({ length: 900 }, (_, i) => `T${7000 + i}`);
    const recovery = { adopted: [], closed: 2, kept: 1, released, failed: 0 };
    const view = fitLeadView(source({ holds, recovery }));
    expect(bytes(view)).toBeLessThanOrEqual(4096);
    expect(view).toMatchObject({
      savedNextAction: ACTION,
      holds: [{ taskId: 'T4010', at: AT, text: 'STOP. No merges.' }],
      blockers: BLOCKERS,
    });
    expect(view.clipped).toBeUndefined();
    const left = view.omitted?.find((entry) => entry.section === 'releasedClaims');
    expect((view.recovery?.released.length ?? 0) + (left?.count ?? 0)).toBe(900);
    expect(left?.read).toBe('cleo log --operation task_claim_force_release --limit 900');
  });

  it.each([
    'unconfirmed',
    'superseded',
  ] as const)('keeps %s when a hold must be paged', (status) => {
    const statusReason = 'Saved PR queue changed.';
    const view = fitLeadView(
      source({
        status,
        statusReason,
        holds: [{ taskId: 'T4010', noteNumber: 3, at: AT, text: 'STOP ' + 'x'.repeat(9000) }],
      }),
    );
    expect(view).toMatchObject({ status, partial: true, transferAuthorized: false });
    // The reason stays, after the warning that now stands beside every action (T15916).
    expect(view.statusReason).toBe(
      `1 STOP or HOLD did not fit. Run omitted[].read before acting. ${statusReason}`,
    );
    expect(view.omitted).toContainEqual(expect.objectContaining({ section: 'holds', count: 1 }));
    expect(bytes(view)).toBeLessThanOrEqual(8192);
  });

  it.each([
    [false, 1610],
    [true, 1610],
    [false, 1695],
  ] as const)('T15817 keeps all nine blockers ahead of root previews (queue %s, hold bytes %i)', (declared, holdBytes) => {
    const heads = Array.from({ length: 4 }, (_, i) => ({
      number: 334 + i,
      headRefOid: String(i + 1).repeat(40),
    }));
    const blockers = [
      'T4015 STOP. Keep the incumbent.',
      'Wait for green main before deploying.',
      'T4279 HOLD until cleared by name.',
      'Keep all pending reports held.',
      'Owner decisions D962, D963, D964 are parked.',
      'Do not send announcements.',
      'T4061 has the active workers. Do not redispatch.',
      'Keep the open PR cap.',
      'CI pending.',
    ].map((text) => text.padEnd(80, ' '));
    const holds = [1, 2, 3, 4].map((i) => ({
      taskId: 'T4010',
      at: AT,
      noteNumber: 5 - i,
      text: `STOP ${i}. `.padEnd(i === 4 ? 9000 : holdBytes, 'x'),
    }));
    const input = source({
      status: 'unconfirmed',
      statusReason: 'PR queue not verified.',
      holds,
      blockers,
      prs: {
        state: 'live',
        heads,
        savedQueue: 'unknown',
        ...(declared && { savedPrQueue: { source: 'declared', entries: [[334, HEAD, 'HOLD']] } }),
      },
      omitted: Array.from({ length: 6 }, (_, i) => ({
        section: 'earlierNotes',
        count: 12,
        read: `cleo show T${i + 1} --recent-notes 12 --before-note 12 --field /data/task/notePage`,
        warning: 'May hold standing rules.',
      })),
    });
    const view = fitLeadView(input);
    expect(view).toMatchObject({
      status: 'unconfirmed',
      partial: true,
      transferAuthorized: false,
      savedNextAction: ACTION,
      blockers,
      prs: { heads },
    });
    // Three whole holds as before, then the fourth as a line, never out of sight (T15916).
    expect(view.holds).toHaveLength(holds.length);
    expect(view.holds.slice(0, 3).map((h) => h.text)).toEqual(holds.slice(0, 3).map((h) => h.text));
    expect(view.holds[3]?.text).toMatch(/^STOP 4\. x+…$/);
    if (!declared) {
      for (const hold of view.holds) expect(hold).toMatchObject({ taskId: 'T4010', at: AT });
    }
    expect(view.omitted).toContainEqual({
      section: 'directives',
      count: input.directives.length,
      read: input.more.lead,
    });
    expect(view.omitted?.find((row) => row.section === 'holds')?.read).toContain(
      'cleo show T4010 --recent-notes 1 --before-note 1',
    );
    expect(view.omitted?.some((row) => row.section === 'blockers')).toBe(false);
    expect(bytes(view)).toBeLessThanOrEqual(8192);

    // An oversized last entry must not bring the previews back at the expense of the others.
    const partial = fitLeadView({ ...input, blockers: [...blockers, 'x'.repeat(9000)] });
    expect(partial.blockers).toEqual(blockers);
    expect(partial.omitted).toContainEqual({
      section: 'blockers',
      count: 1,
      read: input.handoffRead,
    });
    expect(partial.holds.slice(0, 3)).toEqual(view.holds.slice(0, 3));
    expect(partial.holds[3]?.text).toMatch(/^STOP 4\. x+…$/);
    expect(bytes(partial)).toBeLessThanOrEqual(8192);
  });

  it('review 6: keeps whole holds ahead of blockers and counts the holds that cannot fit', () => {
    const holds = Array.from({ length: 30 }, (_, i) => ({
      taskId: 'T4010',
      noteNumber: 30 - i,
      at: AT,
      text: `STOP ${i}. ${'x'.repeat(600)}`,
    }));
    const view = fitLeadView(source({ holds }));
    expect(bytes(view)).toBeLessThanOrEqual(8192);
    expect(view.savedNextAction).toBe(ACTION);
    // Every hold has a line. Whole texts come first, in order (T15916).
    expect(view.holds).toHaveLength(30);
    const whole = view.holds.findIndex((hold) => hold.text.endsWith('…'));
    expect(whole).toBeGreaterThan(0);
    for (const [i, hold] of view.holds.entries())
      if (i < whole) expect(hold.text).toBe(holds[i]!.text);
      else expect(hold.text).toMatch(new RegExp(`^STOP ${i}\\. x+…$`));
    const last = 30 - whole;
    expect(view.omitted).toContainEqual({
      section: 'holds',
      count: last,
      read: `cleo show T4010 --recent-notes ${Math.min(last, 20)} --before-note ${last}`,
      ...(last > 20 && { warning: 'Follow nextBeforeNote through note 1.' }),
    });
  });

  it('keeps a long action and its blockers whole, and flags the one case that cannot fit', () => {
    const long = 'Do this. '.repeat(400);
    const whole = fitLeadView(source({ savedNextAction: long }));
    expect(whole).toMatchObject({ savedNextAction: long, blockers: BLOCKERS });
    expect(whole.clipped).toBeUndefined();
    expect(bytes(whole)).toBeLessThanOrEqual(8192);
    const many = fitLeadView(
      source({ blockers: Array.from({ length: 90 }, () => '\n'.repeat(900)) }),
    );
    expect(many).toMatchObject({ savedNextAction: ACTION });
    expect(many.clipped).toBeUndefined();
    expect(many.omitted).toContainEqual({
      section: 'blockers',
      count: 90 - many.blockers.length,
      read: 'cleo show T4009',
    });
    expect(bytes(many)).toBeLessThanOrEqual(8192);
    const huge = fitLeadView(source({ savedNextAction: '\n'.repeat(9000) }));
    expect(huge.clipped).toBe('cleo show T4009');
    expect(huge.savedNextAction?.length).toBeGreaterThan(500);
    expect(bytes(huge)).toBeLessThanOrEqual(8192);
  });
});
