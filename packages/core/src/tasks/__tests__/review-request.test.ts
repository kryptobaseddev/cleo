/**
 * Named reviewer, stored durably (T14806).
 *
 * @task T14806
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Row {
  action: string;
  taskId: string;
  detailsJson: string;
}
let log: Row[] = [];

vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: async () => ({
    appendLog: async (e: { action: string; taskId: string; details: unknown }) => {
      log.push({ action: e.action, taskId: e.taskId, detailsJson: JSON.stringify(e.details) });
    },
    queryAuditLog: async (q: { taskIds: string[]; actions: string[] }) =>
      log.filter((r) => q.taskIds.includes(r.taskId) && q.actions.includes(r.action)),
  }),
}));

const { namedReviewersFor, normalizeReviewerName, recordReviewRequest } = await import(
  '../review-request.js'
);

describe('review requests (T14806)', () => {
  beforeEach(() => {
    log = [];
  });

  it('normalises names: case, @, no-break space, punctuation', () => {
    expect(normalizeReviewerName(' @Axiom\u00a0Dev ')).toBe('axiom-dev');
    expect(normalizeReviewerName('axiom_dev')).toBe('axiom-dev');
  });

  it('a request names the reviewer for the PR and task only', async () => {
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'Axiom Dev' }, {});
    expect(await namedReviewersFor('/p', ['T1'], 5)).toEqual(['axiom-dev']);
    expect(await namedReviewersFor('/p', ['T1'], 6)).toEqual([]);
    expect(await namedReviewersFor('/p', ['T2'], 5)).toEqual([]);
  });

  it('requests are idempotent and union across tasks', async () => {
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'a-dev' }, {});
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'a-dev' }, {});
    await recordReviewRequest('/p', { taskId: 'T2', prNumber: 5, reviewer: 'b-dev' }, {});
    expect((await namedReviewersFor('/p', ['T1', 'T2'], 5)).sort()).toEqual(['a-dev', 'b-dev']);
  });

  it('a withdrawal needs a reason, is audited, and removes only that reviewer', async () => {
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'a-dev' }, {});
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'b-dev' }, {});
    await expect(
      recordReviewRequest(
        '/p',
        { taskId: 'T1', prNumber: 5, reviewer: 'a-dev', withdraw: true },
        {},
      ),
    ).rejects.toThrow(/needs --reason/);
    await recordReviewRequest(
      '/p',
      { taskId: 'T1', prNumber: 5, reviewer: 'a-dev', withdraw: true, reason: 'on leave' },
      { CLEO_AGENT_ID: 'chief' },
    );
    expect(await namedReviewersFor('/p', ['T1'], 5)).toEqual(['b-dev']);
    const w = JSON.parse(log.at(-1)?.detailsJson ?? '{}');
    expect(w).toMatchObject({ kind: 'withdraw', reason: 'on leave', by: 'chief' });
  });

  it('refuses an empty reviewer name', async () => {
    await expect(
      recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: '  ' }, {}),
    ).rejects.toThrow(/empty/);
  });
});
