/**
 * check.review.packet | check | verdict: the dispatch handlers behind the MCP and
 * cleo-rpc review tools (T14879). They call the same core functions as
 * cleo review packet | check | verdict; these tests pin the input validation and
 * the calls that reach core, with core mocked.
 *
 * @task T14879
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const buildReviewPacket = vi.fn();
const checkPrReviews = vi.fn();
const recordReviewVerdict = vi.fn();
const startMergeSweep = vi.fn();

vi.mock('@cleocode/core/tasks/review-verdict.js', () => ({
  buildReviewPacket,
  checkPrReviews,
  recordReviewVerdict,
}));
vi.mock('../../../cli/merge-sweep-spawn.js', () => ({ startMergeSweep }));
vi.mock('../../../../../core/src/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/paths.js')>(
    '../../../../../core/src/paths.js',
  );
  return { ...actual, getProjectRoot: vi.fn(() => '/mock/project') };
});

import { CheckHandler } from '../check.js';

const GOOD = {
  prNumber: 7,
  taskId: 'T1',
  ac: 'AC1',
  verdict: 'met',
  reason: 'the diff implements it',
  packetSha256: 'a'.repeat(64),
};

describe('check.review.* handlers (T14879)', () => {
  let handler: CheckHandler;
  beforeEach(() => {
    vi.clearAllMocks();
    handler = new CheckHandler();
  });

  it('lists the three ops: two queries and one mutate', () => {
    const ops = handler.getSupportedOperations();
    expect(ops.query).toEqual(expect.arrayContaining(['review.packet', 'review.check']));
    expect(ops.mutate).toContain('review.verdict');
  });

  it('review.packet builds the packet for the PR and task', async () => {
    buildReviewPacket.mockResolvedValue({ packetSha256: 'p' });
    const res = await handler.query('review.packet', { prNumber: 7, taskId: 'T1' });
    expect(res.success).toBe(true);
    expect(buildReviewPacket).toHaveBeenCalledWith(expect.any(String), 7, 'T1');
  });

  it.each([
    ['review.packet', { prNumber: 0, taskId: 'T1' }],
    ['review.packet', { prNumber: 7 }],
    ['review.check', { prNumber: 7, taskIds: ' , ' }],
    ['review.check', { prNumber: -1, taskIds: 'T1' }],
  ])('%s rejects bad input %j without reading anything', async (op, params) => {
    const res = await handler.query(op, params as Record<string, unknown>);
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_INVALID_INPUT');
    expect(buildReviewPacket).not.toHaveBeenCalled();
    expect(checkPrReviews).not.toHaveBeenCalled();
  });

  it('review.check splits ids and reports ready only when no criterion has a gap', async () => {
    checkPrReviews.mockResolvedValue([
      { taskId: 'T1', gaps: [] },
      { taskId: 'T2', gaps: [{ ac: 'AC1', reason: 'missing' }] },
    ]);
    const res = await handler.query('review.check', { prNumber: 7, taskIds: 'T1, T2', acs: 'AC1' });
    expect(res.success).toBe(true);
    expect(checkPrReviews).toHaveBeenCalledWith(expect.any(String), 7, ['T1', 'T2'], {
      acs: ['AC1'],
    });
    expect((res.data as { ready: boolean }).ready).toBe(false);
  });

  it('review.check without acs reads the PR Closes: line', async () => {
    checkPrReviews.mockResolvedValue([{ taskId: 'T1', gaps: [] }]);
    const res = await handler.query('review.check', { prNumber: 7, taskIds: 'T1' });
    expect(checkPrReviews).toHaveBeenCalledWith(expect.any(String), 7, ['T1'], {
      claimedFromBody: true,
    });
    expect((res.data as { ready: boolean }).ready).toBe(true);
  });

  it('review.verdict records the verdict and refreshes the merge status', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v1' });
    const res = await handler.mutate('review.verdict', GOOD);
    expect(res.success).toBe(true);
    expect(recordReviewVerdict).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining(GOOD),
    );
    expect(startMergeSweep).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ prNumber: 7 }),
    );
  });

  it('a shadow verdict never refreshes the merge status', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v2' });
    await handler.mutate('review.verdict', { ...GOOD, shadow: true });
    expect(recordReviewVerdict).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ shadow: true }),
    );
    expect(startMergeSweep).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...GOOD, verdict: 'maybe' }],
    [{ ...GOOD, prNumber: 'x' }],
  ])('review.verdict rejects %j before recording anything', async (params) => {
    const res = await handler.mutate('review.verdict', params as Record<string, unknown>);
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_INVALID_INPUT');
    expect(recordReviewVerdict).not.toHaveBeenCalled();
  });
});
