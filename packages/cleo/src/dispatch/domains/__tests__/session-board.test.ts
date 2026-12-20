/**
 * Read-only project recovery over MCP. No process or lock probing in these
 * boundary tests. The real board and its cursors live in core's board suite.
 * @task T15277
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const read = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/project-scope', async (original) => ({
  ...(await original<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: () => '/local-project',
}));
vi.mock('@cleocode/core/sessions/resume-board.js', async (original) => ({
  ...(await original<typeof import('@cleocode/core/sessions/resume-board.js')>()),
  computeFittedResumeBoard: read,
}));

import { SessionHandler } from '../session.js';

describe('session.board is a read-only project query (T15277)', () => {
  const handler = new SessionHandler();
  const fixture = {
    board: { tasks: { coverage: { limit: 5, nextCursor: 'more' } }, warnings: ['offline'] },
    budget: 24000,
    estimatedTokens: 4100,
    withinBudget: true,
    truncated: true,
  };
  beforeEach(() => {
    read.mockReset().mockResolvedValue(fixture);
  });

  it('starts at the current project with no user selector and never reconciles', async () => {
    expect(handler.getSupportedOperations().query).toContain('board');
    const result = await handler.query('board');
    expect(result).toMatchObject({
      success: true,
      data: { ...fixture.board, _budgetEnforcement: { budget: 24000, truncated: true } },
    });
    expect(read).toHaveBeenCalledWith(
      '/local-project',
      expect.objectContaining({ reconcile: false }),
    );
    expect((await handler.mutate('board', {})).success).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('serves job details from the local store without a board read', async () => {
    const jobs = await import('@cleocode/core/sessions/resume-board.js');
    const page = {
      backgroundJobs: [],
      stale: 0,
      coverage: { total: 0, returned: 0, limit: 5, truncated: false, nextCursor: null },
    };
    const inspect = vi.spyOn(jobs, 'readResumeJobs').mockResolvedValueOnce(page);
    try {
      const result = await handler.query('board', { jobs: true, limit: 5 });
      expect(result).toMatchObject({ success: true, data: page });
      expect(inspect).toHaveBeenCalledWith('/local-project', expect.objectContaining({ limit: 5 }));
      expect(read).not.toHaveBeenCalled();
    } finally {
      inspect.mockRestore();
    }
  });

  it('keeps task and git pagination independent and forwards source controls', async () => {
    const params = {
      limit: 10,
      state: 'ready',
      cursor: 'tasks',
      gitCursor: 'git',
      prs: false,
      mbx: false,
    };
    expect((await handler.query('board', params)).success).toBe(true);
    expect(read).toHaveBeenCalledWith('/local-project', { ...params, reconcile: false });
  });

  it.each([
    [{ jobs: 'true' }, 'prs, mbx and jobs must be booleans'],
    [
      { jobs: true, state: 'ready' },
      'Job inspection accepts only limit, cursor and source opt-outs',
    ],
    [
      { jobs: true, gitCursor: 'git' },
      'Job inspection accepts only limit, cursor and source opt-outs',
    ],
    [{ jobs: true, prs: true }, 'Job inspection accepts only limit, cursor and source opt-outs'],
    [{ jobs: true, mbx: true }, 'Job inspection accepts only limit, cursor and source opt-outs'],
    [{ jobs: true, limit: 51 }, 'Job limit must be a whole number from 1 to 50'],
    ...[
      'invalid',
      Buffer.from('[0,1,2,"task","T17"]').toString('base64url'),
      Buffer.from('["jobs","x"]').toString('base64url') + '!!',
    ].map(
      (cursor) =>
        [{ jobs: true, cursor }, 'Pass coverage.nextCursor from a previous jobs page'] as const,
    ),
  ] as const)('reports the job-specific validation failure for %j', async (params, message) => {
    expect(await handler.query('board', params)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION', message },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'unknown' },
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { cursor: 3 },
    { gitCursor: '' },
    { mbx: 'true' },
    { prs: null },
    { reconcile: true },
    { readMergeQueue: 42 },
    { projectRoot: '/another' },
    { '': true },
  ])('rejects invalid board options before reading %j', async (params) => {
    expect(await handler.query('board', params)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('does not report an over-budget page as a complete board', async () => {
    read.mockResolvedValueOnce({ ...fixture, withinBudget: false });
    expect(await handler.query('board')).toMatchObject({
      success: false,
      error: { code: 'E_MVI_BUDGET_EXCEEDED' },
    });
  });
});
