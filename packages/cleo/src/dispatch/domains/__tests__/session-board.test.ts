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
