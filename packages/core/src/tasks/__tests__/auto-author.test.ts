/**
 * T14814 AC5: a task that reaches review with no author gets one recorded
 * automatically, never from the reviewer's own session.
 *
 * @task T14814
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { type EnsureTaskAuthorDeps, ensureTaskAuthor } from '../auto-author.js';
import { CLAIM_AUTHOR_ACTIONS, reviewAuthors } from '../review-verdict.js';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  await seedTasks(env.accessor, [
    {
      id: 'T001',
      title: 'delivered without a claim',
      type: 'task',
      status: 'pending',
      priority: 'medium',
      createdAt: new Date().toISOString(),
    },
  ]);
});
afterEach(async () => {
  await env.cleanup();
});

function deps(over: Partial<EnsureTaskAuthorDeps> = {}): EnsureTaskAuthorDeps {
  return {
    prCommitMessages: async () => [],
    branchOwner: () => null,
    caller: async () => ({ sessionId: 'ses_caller', agentId: 'cleo-dev' }),
    ...over,
  };
}

async function authors() {
  const task = await env.accessor.loadSingleTask('T001');
  const rows = await env.accessor.queryAuditLog({
    taskIds: ['T001'],
    actions: CLAIM_AUTHOR_ACTIONS,
  });
  return reviewAuthors(task!, rows, []);
}

describe('ensureTaskAuthor (T14814 AC5)', () => {
  it('records the PR commit trailer agent as the author', async () => {
    expect((await authors()).agentIds).toEqual([]);
    const r = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-packet' },
      deps({
        prCommitMessages: async () => ['feat: x\n\nCleo-Agent: vida-dev\nCleo-Session: ses_v'],
      }),
    );
    expect(r, JSON.stringify(r)).toMatchObject({
      recorded: true,
      source: 'trailer',
      agentId: 'vida-dev',
    });
    expect((await authors()).agentIds).toEqual(['vida-dev']);
  });

  it('records the branch owner (worktree lock holder) when there is no trailer', async () => {
    const r = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-packet' },
      deps({ branchOwner: () => ({ sessionId: 'ses_owner', agentId: 'axiom-dev' }) }),
    );
    expect(r).toMatchObject({ recorded: true, source: 'branch-owner' });
    const a = await authors();
    expect(a.agentIds).toEqual(['axiom-dev']);
    expect(a.sessionIds).toContain('ses_owner');
  });

  it('review request falls back to the calling session when it is not the named reviewer', async () => {
    const r = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-request', namedReviewer: 'EscapePlan Dev' },
      deps(),
    );
    expect(r).toMatchObject({ recorded: true, source: 'caller', agentId: 'cleo-dev' });
  });

  it('never records the named reviewer, nor a caller with no agent id, from review request', async () => {
    const same = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-request', namedReviewer: 'Cleo Dev' },
      deps(),
    );
    expect(same).toMatchObject({ recorded: false, reason: 'no-source' });
    const anon = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-request', namedReviewer: 'axiom-dev' },
      deps({ caller: async () => ({ sessionId: 'ses_anon', agentId: null }) }),
    );
    expect(anon.recorded).toBe(false);
    expect((await authors()).sessionIds).toEqual([]);
  });

  it('review packet never uses its caller, who is usually the reviewer', async () => {
    const r = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-packet' },
      deps(),
    );
    expect(r).toMatchObject({ recorded: false, reason: 'no-source' });
  });

  it('leaves a task that already has an author alone', async () => {
    await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', trigger: 'review-request' },
      deps({ caller: async () => ({ sessionId: 'ses_first', agentId: 'vida-dev' }) }),
    );
    const again = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', trigger: 'review-request' },
      deps({ caller: async () => ({ sessionId: 'ses_other', agentId: 'axiom-dev' }) }),
    );
    expect(again).toMatchObject({ recorded: false, reason: 'has-author' });
    expect((await authors()).agentIds).toEqual(['vida-dev']);
  });

  it('records a proven author for a task that only has an assignee, so its verdicts are not refused as presumed (T14887)', async () => {
    await env.accessor.updateTaskFields('T001', { assignee: 'axiom-dev' });
    const before = await env.accessor.loadSingleTask('T001');
    expect(reviewAuthors(before!, [], [], {}).fallback).toBe('assignee');
    const r = await ensureTaskAuthor(
      env.tempDir,
      { taskId: 'T001', prNumber: 7, trigger: 'review-packet' },
      deps({
        prCommitMessages: async () => ['fix: x\n\nCleo-Agent: vida-dev\nCleo-Session: ses_w'],
      }),
    );
    expect(r).toMatchObject({ recorded: true, source: 'trailer', agentId: 'vida-dev' });
    const task = await env.accessor.loadSingleTask('T001');
    const rows = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: CLAIM_AUTHOR_ACTIONS,
    });
    const proven = reviewAuthors(task!, rows, [], {});
    expect(proven.fallback).toBeUndefined();
    expect(proven.agentIds).toEqual(['vida-dev']);
    expect(proven.sessionIds).toEqual(['ses_w']);
  });
});
