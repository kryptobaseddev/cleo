/**
 * T12660 — the briefing never presents a finished task as current, and it
 * annotates the last handoff's suggestions with their live status.
 *
 * @task T12660
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
  createDataAccessor: vi.fn(),
}));

vi.mock('../handoff.js', () => ({
  getLastHandoff: vi.fn().mockResolvedValue(null),
}));

import { getAccessor, getTaskAccessor } from '../../store/data-accessor.js';
import { computeBriefing } from '../briefing.js';
import { getLastHandoff } from '../handoff.js';

const TASKS = [
  { id: 'T458', title: 'Finished long ago', status: 'done', priority: 'medium' },
  { id: 'T324', title: 'Dropped', status: 'cancelled', priority: 'medium' },
  { id: 'T500', title: 'Ready', status: 'pending', priority: 'high' },
];

function setupAccessor(focusTask: string | null, endedSession = false) {
  const meta: Record<string, unknown> = {
    focus_state: { currentTask: focusTask, currentPhase: null },
    file_meta: { schemaVersion: '2.10.0' },
  };
  const sessions = endedSession
    ? [
        {
          id: 'ses_prev',
          status: 'ended',
          startedAt: '2026-09-18T00:00:00Z',
          endedAt: '2026-09-18T01:00:00Z',
        },
      ]
    : [];
  const accessor = {
    loadSessions: vi.fn().mockResolvedValue(sessions),
    saveSessions: vi.fn().mockResolvedValue(undefined),
    getActiveSession: vi.fn().mockResolvedValue(null),
    resolveCurrentSession: vi.fn().mockResolvedValue(null),
    upsertSingleSession: vi.fn().mockResolvedValue(undefined),
    removeSingleSession: vi.fn().mockResolvedValue(undefined),
    queryTasks: vi.fn().mockResolvedValue({ tasks: TASKS, total: TASKS.length }),
    loadSingleTask: vi.fn((id: string) => Promise.resolve(TASKS.find((t) => t.id === id) ?? null)),
    getMetaValue: vi.fn((key: string) => Promise.resolve(meta[key] ?? null)),
    setMetaValue: vi.fn((key: string, value: unknown) => {
      meta[key] = value;
      return Promise.resolve();
    }),
    loadArchive: vi.fn().mockResolvedValue(null),
    saveArchive: vi.fn().mockResolvedValue(undefined),
    appendLog: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    engine: 'sqlite' as const,
  };
  (getAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(accessor);
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(accessor);
  return accessor;
}

describe('T12660 — briefing stale focus and handoff suggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  });

  it('a legacy pointer at a done task is not currentTask; a stale warning names it and the next task', async () => {
    const accessor = setupAccessor('T458');
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    expect(briefing.currentTask).toBeNull();
    expect(briefing.warnings?.join('\n')).toContain(
      'Stale focus pointer: T458 is done, not current. Next ready task: T500',
    );
    // T12684: the warning carries its code, and the pointer is a field.
    expect(briefing.warnings?.join('\n')).toContain('W_STALE_FOCUS: Stale focus pointer: T458');
    expect(briefing.staleFocus).toEqual({ taskId: 'T458', status: 'done' });
    // T12698: the pointer is in the briefing's task map — no extra lookup.
    expect(accessor.loadSingleTask).not.toHaveBeenCalled();
  });

  it('a workable pointer is still currentTask, with no stale warning', async () => {
    setupAccessor('T500');
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    expect(briefing.currentTask?.id).toBe('T500');
    expect(briefing.warnings?.join('\n') ?? '').not.toContain('Stale focus pointer');
  });

  it('T15478 never promotes a saved claim that a PR is open into live briefing evidence', async () => {
    setupAccessor(null, true);
    (getLastHandoff as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sessionId: 'ses_prev',
      handoff: {
        nextSuggested: [],
        nextAction: 'Merge #3277',
        actionPrStatus: 'verified-open',
      },
    });
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    expect(briefing.lastSession?.handoff).toMatchObject({
      nextAction: 'Merge #3277',
      actionPrStatus: 'unknown',
    });
  });

  it('T15478 verifies a merged PR in computeBriefing without trusting a stored open claim', async () => {
    const train = await import('../../tasks/merge-train.js');
    const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValue(
      JSON.stringify({
        data: { repository: { id: 'repo', p3277: { number: 3277, state: 'MERGED' } } },
      }),
    );
    try {
      setupAccessor(null, true);
      const saved = {
        nextSuggested: [],
        nextAction: 'Merge #3277',
        actionPrStatus: 'verified-open',
      };
      vi.mocked(getLastHandoff).mockResolvedValueOnce({
        sessionId: 'ses_prev',
        handoff: saved,
      } as Awaited<ReturnType<typeof getLastHandoff>>);
      const briefing = await computeBriefing('/fake/project', { scope: 'global', prs: true });
      expect(briefing.lastSession).toMatchObject({
        authority: 'historical',
        handoff: {
          nextAction: 'Merge #3277',
          actionPrStatus: 'merged',
        },
      });
      expect(saved.actionPrStatus).toBe('verified-open');
      expect(gh).toHaveBeenCalledTimes(1);
      const query = gh.mock.calls[0]![0].join(' ');
      expect(query).toContain('p3277:pullRequest(number:3277)');
      expect(query).not.toMatch(/Merge #|pullRequests|body/);
    } finally {
      gh.mockRestore();
    }
  });

  it('T15478 isolates an issue number from verified PRs and rejects unrelated GraphQL errors', async () => {
    const { readLeadPrHeads } = await import('../resume-lead.js');
    const train = await import('../../tasks/merge-train.js');
    const gh = vi.spyOn(train, 'runMergeTrainGh');
    const miss = { type: 'NOT_FOUND', path: ['repository', 'p3431'] };
    const pr = { number: 3433, state: 'OPEN' };
    const nodes = [{ number: pr.number, headRefOid: 'a'.repeat(40) }];
    const repository = {
      id: 'repo',
      p3431: null,
      p3433: pr,
      pullRequests: {
        nodes,
        totalCount: 1,
        pageInfo: { hasNextPage: false },
      },
    };
    const reply = (...errors: unknown[]) => JSON.stringify({ data: { repository }, errors });
    const read = () => readLeadPrHeads('/fake/project', [3431, 3433]);
    try {
      gh.mockImplementationOnce(async (_args, _cwd, opts) => {
        const partial = reply(miss);
        expect(opts?.acceptPartialGraphql?.(partial)).toBe(true);
        expect(opts?.acceptPartialGraphql?.('not json')).toBe(false);
        return partial;
      });
      expect(await read()).toEqual({
        id: 'repo',
        nodes,
        states: { 3431: 'unknown', 3433: 'verified-open' },
      });
      for (const error of [
        { ...miss, type: 'FORBIDDEN' },
        { ...miss, path: ['repository', 'pullRequests'] },
        { ...miss, path: ['repository', 'p3433'] },
        { ...miss, path: ['repository', 'p77'] },
      ]) {
        gh.mockResolvedValueOnce(reply(miss, error));
        expect(await read()).toBeNull();
      }
    } finally {
      gh.mockRestore();
    }
  });

  it('T15478 batches distinct local targets and declines ambiguous or unverifiable actions', async () => {
    const { checkSavedActions } = await import('../resume-lead.js');
    const train = await import('../../tasks/merge-train.js');
    const gh = vi.spyOn(train, 'runMergeTrainGh').mockResolvedValueOnce(
      JSON.stringify({
        data: {
          repository: {
            id: 'repo',
            p1: { number: 1, state: 'CLOSED' },
            p2: { number: 2, state: 'OPEN' },
          },
        },
      }),
    );
    const first = { nextAction: 'Review PR #1', actionPrStatus: 'verified-open' as const };
    const more = { continuation: { nextActions: ['Review #2'] } };
    const ambiguous = { nextAction: 'Merge #3 and #4' };
    const foreign = { nextAction: 'Check other/project#5' };
    const preview = { text: 'Merge #1' };
    try {
      await checkSavedActions('/fake/project', preview, [first, more, ambiguous, foreign]);
      expect(gh).toHaveBeenCalledTimes(1);
      const query = gh.mock.calls[0]![0].join(' ');
      expect(query.match(/pullRequest\(number:/g)).toHaveLength(2);
      expect(query).not.toContain('other/project');
      expect(preview).toMatchObject({ actionPrStatus: 'closed' });
      expect(first).toMatchObject({ actionPrStatus: 'closed' });
      expect(more).toMatchObject({ actionPrStatus: 'verified-open' });
      expect(ambiguous).toMatchObject({ actionPrStatus: 'unknown' });
      expect(foreign).toMatchObject({ actionPrStatus: 'unknown' });
      gh.mockRejectedValueOnce(new Error('offline'));
      await checkSavedActions('/fake/project', preview, [more]);
      expect(preview).toMatchObject({ actionPrStatus: 'unknown' });
      expect(more).toMatchObject({ actionPrStatus: 'unknown' });
    } finally {
      gh.mockRestore();
    }
  });

  it('annotates handoff.nextSuggested with live status and marks done, cancelled and missing ids stale', async () => {
    setupAccessor(null, true);
    (getLastHandoff as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sessionId: 'ses_prev',
      handoff: {
        lastTask: 'T458',
        tasksCompleted: [],
        tasksCreated: [],
        decisionsRecorded: 0,
        nextSuggested: ['T458', 'T324', 'T500', 'T999'],
        openBlockers: [],
        openBugs: [],
        note: 'keep going',
        nextAction: 'T458',
      },
    });
    const briefing = await computeBriefing('/fake/project', { scope: 'global' });
    // The recorded handoff stays verbatim (historical); the live view sits beside it.
    expect(briefing.lastSession?.handoff.nextSuggested).toEqual(['T458', 'T324', 'T500', 'T999']);
    expect(briefing.lastSession?.nextSuggestedLive).toEqual([
      { id: 'T458', status: 'done', stale: true },
      { id: 'T324', status: 'cancelled', stale: true },
      { id: 'T500', status: 'pending', stale: false },
      { id: 'T999', status: 'missing', stale: true },
    ]);
    expect(briefing.warnings?.join('\n')).toContain(
      'Last handoff suggested work that is no longer current: T458 (done), T324 (cancelled), T999 (missing)',
    );
  });
});
