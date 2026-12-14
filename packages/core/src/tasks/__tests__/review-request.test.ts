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
/** Tasks the fixture store knows, by id: only an assignee matters here. */
let tasks = new Map<string, { id: string; assignee?: string; claim?: { agentId: string } }>();

vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: async () => ({
    appendLog: async (e: { action: string; taskId: string; details: unknown }) => {
      log.push({ action: e.action, taskId: e.taskId, detailsJson: JSON.stringify(e.details) });
    },
    loadSingleTask: async (id: string) => tasks.get(id) ?? null,
    queryAuditLog: async (q: { taskIds: string[]; actions: string[] }) =>
      log.filter((r) => q.taskIds.includes(r.taskId) && q.actions.includes(r.action)),
  }),
}));

const { namedReviewersFor, normalizeReviewerName, recordReviewRequest, reviewerKey } = await import(
  '../review-request.js'
);

describe('review requests (T14806)', () => {
  beforeEach(() => {
    log = [];
    tasks = new Map();
  });

  it('refuses a request that names an author of the task, and still lets a body line through to the gates', async () => {
    tasks.set('T1', { id: 'T1', assignee: 'Cleo Dev', claim: { agentId: 'worker-7' } });
    for (const who of ['cleo-dev', 'CleoDev', 'worker_7'])
      await expect(
        recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: who }, {}),
      ).rejects.toThrow(/is an author of T1/);
    expect(await namedReviewersFor('/p', ['T1'], 5)).toEqual([]);
    await recordReviewRequest('/p', { taskId: 'T1', prNumber: 5, reviewer: 'axiom-dev' }, {});
    // a body-named author is stored; the merge gates hold it
    await recordReviewRequest(
      '/p',
      { taskId: 'T1', prNumber: 5, reviewer: 'cleo-dev', source: 'pr-body' },
      {},
    );
    expect((await namedReviewersFor('/p', ['T1'], 5)).sort()).toEqual(['axiom-dev', 'cleo-dev']);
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

describe('reviewerKey (T14850 B5)', () => {
  it('drops a trailing @host and ignores case and separators, so one agent is one key', () => {
    expect(reviewerKey('cleo-dev@mac-mini')).toBe(reviewerKey('cleo-dev'));
    expect(reviewerKey('CleoDev')).toBe(reviewerKey('cleo-dev'));
    expect(reviewerKey('@cleo-dev')).toBe(reviewerKey('cleo-dev'));
    expect(reviewerKey('agentmbx-dev')).not.toBe(reviewerKey('cleo-dev'));
  });
});
