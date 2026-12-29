/** Typed lead evidence shared by the resume-lead suites (T16376). */
import { expect, vi } from 'vitest';
import { getNativeTasksDb } from '../../../store/sqlite.js';
import { linkTaskPr } from '../../../tasks/pr-link.js';
import { computeResumeBoard, readResumeLead } from '../../resume-board.js';
import { ANCHOR_PROJECT, FUTURE, root } from './resume-board.js';

export const head = '12ab'.repeat(10);
export const saved = {
  sourceTaskIds: ['T9001', 'T9002'],
  prNumber: 430,
  receiptId: 'Ref-0001',
  revisionSha: head,
  blockers: ['Review pending', 'Keep release on hold'],
  savedNextAction: 'Check receipt  A.\nPreserve Δ.',
};
export const pr = { number: 430, head, receiptId: saved.receiptId };
export const stamp = '2026-12-22 04:32:01 UTC: ';
export const note = (id: string, ...entries: string[]) =>
  getNativeTasksDb(root)!
    .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
    .run(JSON.stringify(entries), id);
export const continuation = (value: Partial<typeof saved> = {}) =>
  note('T9001', stamp + JSON.stringify({ leadHandoff: { ...saved, ...value } }));
export const queue = (...entries: object[]) =>
  note('T9002', stamp + JSON.stringify({ openPRs: entries }));
export const read = () => readResumeLead(root, false);
export const ambiguousTargets = [
  'PRs 430 and 431 checks',
  'Merge PRs #430, 431 reviews',
  'Review 430 and 431 comments',
  'Merge PR (431 checks)',
  'PRs 430, 430 and 431',
  'PRs 430 and 1234567 checks',
  'Land 431',
  'Ship 431',
  'Review 431 when green',
  'Merge #430 then rebase 431',
  'Merge PR "431"',
  'Merge PR **431**',
  'Merge PR number 431',
  'Merge GH-431',
  'Merge pull-request-431',
  'Merge pull_request_431',
  'Merge PR-no-431',
  'Merge PR-number-431',
  'Merge pr--431',
  'Merge pullRequest431',
  'Merge GH_PR_431',
  'Merge pr-number-1234567',
  'Merge the 431',
  'Merge: 431',
  'Merge both 430 and 431',
  'Merge PRs 430 as well as 431',
  'PRs #430 through 431',
  'gh pr merge feature-431',
  'gh pr merge -t "if ready" 431',
  'Merge "431"',
  'Merge #430. Wait for 28 checks on host1 first.',
  'Wait for 28 checks on host1 first. Merge #430.',
];
export const taskDirections = [
  'Close T9005 after review',
  'Recheck AC2 and AC3',
  'Merge fe3ed439 into main',
  'Wait for job-4 on host1',
  'Wait for gh-runner-4 on prod1',
];
export const prDirections = [
  'Merge #430, then close T4333',
  'Review pull_request_430 before merging PR-no-430',
  'gh pr merge 430, then record AC1 and AC2',
  'Close host1 tunnel, then review #430',
  'Merge #430. Wait for twenty-eight checks on host1 first.',
  'Wait for job-4 on host1 first. Merge #430.',
];
export const refused = async () => {
  const board = await read();
  expect(board.handoff).toMatchObject({ success: false, error: { fix: expect.any(String) } });
  expect(board.handoff).not.toHaveProperty('data');
  expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  return board;
};
/** A verified handoff whose notes are partly withheld: shown, partial, never reusable (T15916). */
export const shortened = async () => {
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

export const liveMailbox = (age: number, authoritative = true, holder?: string) => ({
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

export const previews = async (prs = false) => {
  const { computeBriefing } = await import('../../briefing.js');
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

// Changed evidence labels the saved action. It never hides it (T15639).
export const expectDrifted = async () => {
  for (const latest of await previews()) {
    expect(latest?.handoffState).toBe('drifted');
    expect(latest?.text).toMatch(/^Drifted, verify before acting: (?:PR #430|task T9005)/);
    expect(latest?.reportedBlockers).toEqual(saved.blockers);
    expect(latest?.lead?.params).toEqual({ lead: true });
    expect(latest?.fetch.cli).toContain('show T9001 --recent-notes 1');
  }
};
export const link = (
  taskId = 'T9002',
  headSha: string | null = head,
  ciState: 'success' | 'failure' | 'pending' = 'success',
) =>
  linkTaskPr(
    root,
    { taskId, prNumber: 430 },
    { readPr: async () => ({ headSha, state: 'OPEN', ciState }) },
  );
export const save = async (checkpointPr = 430, notes = saved.savedNextAction) => {
  const { updateTask } = await import('../../../tasks/update.js');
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
export const openHead = async (number: number) => {
  const train = await import('../../../tasks/merge-train.js');
  const nodes = [{ number, headRefOid: head }];
  const pullRequests = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes };
  vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
    JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } }),
  );
};
