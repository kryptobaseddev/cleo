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
const startMergeSweep = vi.fn().mockResolvedValue({ started: true });

vi.mock('@cleocode/core/tasks/review-verdict.js', () => ({
  buildReviewPacket,
  checkPrReviews,
  recordReviewVerdict,
}));
vi.mock('../../../cli/merge-sweep-spawn.js', async (original) => ({
  ...(await original<typeof import('../../../cli/merge-sweep-spawn.js')>()),
  startMergeSweep,
}));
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
      record: false,
    });
    expect((res.data as { ready: boolean }).ready).toBe(false);
  });

  it('review.check without acs reads the PR Closes: line', async () => {
    checkPrReviews.mockResolvedValue([{ taskId: 'T1', gaps: [] }]);
    const res = await handler.query('review.check', { prNumber: 7, taskIds: 'T1' });
    expect(checkPrReviews).toHaveBeenCalledWith(expect.any(String), 7, ['T1'], {
      claimedFromBody: true,
      // T14908: the query carries verdicts forward without writing the audit row.
      record: false,
    });
    expect((res.data as { ready: boolean }).ready).toBe(true);
  });

  it('review.verdict records the verdict and refreshes the merge status', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v1' });
    const res = await handler.mutate('review.verdict', GOOD);
    expect(res.success).toBe(true);
    expect(res.data).toEqual({
      id: 'v1',
      mergeClose: { status: 'pending', fix: 'cleo merge-close --pr 7' },
    });
    expect(recordReviewVerdict).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining(GOOD),
      {},
    );
    expect(startMergeSweep).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ prNumber: 7 }),
    );
  });

  it('T15300: reports a skipped refresh with the retry command without losing the verdict', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v2' });
    startMergeSweep.mockResolvedValueOnce({ started: false, reason: 'could not start' });
    const res = await handler.mutate('review.verdict', GOOD);
    expect(res.success).toBe(true);
    expect(res.data).toEqual({
      id: 'v2',
      mergeClose: { status: 'skipped', reason: 'could not start', fix: 'cleo merge-close --pr 7' },
    });
  });

  it("the verdict is recorded as the caller: its agent reaches core as CLEO_AGENT_ID, never the host's (#3143 nit)", async () => {
    const saved = process.env['CLEO_AGENT_ID'];
    process.env['CLEO_AGENT_ID'] = 'host-daemon-agent';
    try {
      recordReviewVerdict.mockResolvedValue({ id: 'v3' });
      await handler.mutate('review.verdict', { ...GOOD, agent: 'remote-reviewer' });
      const opts = recordReviewVerdict.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv };
      expect(opts.env?.['CLEO_AGENT_ID']).toBe('remote-reviewer');
      // Without an agent (the local CLI-style call) the host's own environment applies as before.
      recordReviewVerdict.mockClear();
      await handler.mutate('review.verdict', GOOD);
      expect(recordReviewVerdict.mock.calls[0]?.[2]).toEqual({});
    } finally {
      if (saved === undefined) delete process.env['CLEO_AGENT_ID'];
      else process.env['CLEO_AGENT_ID'] = saved;
    }
  });

  it('the merge-status refresh a remote verdict starts is coalesced per PR (#3143 nit)', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v4' });
    await handler.mutate('review.verdict', GOOD);
    expect(startMergeSweep).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ throttled: false, prNumber: 7, minIntervalMs: 15_000 }),
    );
  });

  it('a shadow verdict never refreshes the merge status', async () => {
    recordReviewVerdict.mockResolvedValue({ id: 'v2' });
    await handler.mutate('review.verdict', { ...GOOD, shadow: true });
    expect(recordReviewVerdict).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ shadow: true }),
      {},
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
