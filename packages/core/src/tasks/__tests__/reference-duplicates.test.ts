/**
 * Reference duplicates (T14920): `cleo add` warns when a new task names the
 * same PR number, branch or ticket id as an open task, and the PR lister
 * finds every task naming a PR.
 *
 * @task T14920
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../add.js';
import {
  capReferences,
  extractTaskReferences,
  findTasksNamingReferences,
} from '../reference-duplicates.js';

describe('extractTaskReferences', () => {
  it('reads PR numbers in their usual spellings', () => {
    const refs = extractTaskReferences(
      'PR #3171 and PR 12, pull request #40, https://github.com/o/r/pull/77 and #2726',
    );
    expect(refs.prs).toEqual([3171, 12, 40, 77, 2726]);
  });

  it('reads branch names with a conventional prefix, not file paths', () => {
    const refs = extractTaskReferences(
      'on task/T14920 and feat/T1-slug, see release/v2026.11.8. not docs/spec/x.md or src/fix/y.ts',
    );
    expect(refs.branches).toEqual(['task/T14920', 'feat/T1-slug', 'release/v2026.11.8']);
  });

  it('reads ticket ids but not ADR, UTF or task ids', () => {
    const refs = extractTaskReferences('SUP-2026-00042 and JIRA-12 per ADR-065, UTF-8, T14920');
    expect(refs.tickets).toEqual(['SUP-2026-00042', 'JIRA-12']);
  });

  it('never matches a longer number: #12 is not #123', () => {
    expect(extractTaskReferences('see #123').prs).toEqual([123]);
  });
});

describe('reference duplicates on add and in the PR lister', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    process.env['CLEO_DIR'] = env.cleoDir;
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  async function add(title: string, description: string, status?: 'done') {
    const result = await addTask(
      { title, description, skipContainmentInvariant: true },
      env.tempDir,
      env.accessor,
    );
    if (status === 'done') {
      await env.accessor.updateTaskFields(result.task.id, {
        status: 'done',
        pipelineStage: 'contribution',
        completedAt: new Date().toISOString(),
      });
    }
    return result;
  }

  it.each([
    ['PR number', 'Review the merge of PR #3171', 'Fix flaky shard seen on #3171', 'PR #3171'],
    [
      'branch',
      'Rebase work on feat/T77-widget',
      'Widget lint red on feat/T77-widget',
      'branch feat/T77-widget',
    ],
    [
      'ticket',
      'Customer refund for SUP-2026-00042',
      'Billing reply owed on SUP-2026-00042',
      'ticket SUP-2026-00042',
    ],
  ])('warns naming the open task that shares the %s', async (_kind, first, second, shared) => {
    const existing = await add(first, 'Original task holding the reference');
    const result = await add(second, 'A second agent filed this for the same work');
    const warning = result.warnings?.find((w) => w.startsWith('Possible duplicate'));
    expect(warning).toContain(existing.task.id);
    expect(warning).toContain(shared);
  });

  it('does not warn when the only task naming the PR is done', async () => {
    await add('Landed PR #999 change', 'Already shipped', 'done');
    const result = await add('Follow-up audit of PR #999', 'New work after the merge');
    expect(result.warnings?.some((w) => w.startsWith('Possible duplicate')) ?? false).toBe(false);
  });

  it('lists every task naming the PR, closed ones too', async () => {
    const a = await add('Landed PR #555 change', 'Already shipped', 'done');
    const b = await add('Docs for pull request #555', 'Writing the guide');
    await add('Unrelated PR #5550 work', 'Different PR entirely');
    const found = await findTasksNamingReferences(
      { prs: [555], branches: [], tickets: [] },
      { accessor: env.accessor },
    );
    expect(found.matches.map((m) => m.taskId)).toEqual([a.task.id, b.task.id]);
    expect(found.unscanned).toBe(0);
  });

  it('never matches a task id: PR 1 does not read T001 or T010', async () => {
    for (let i = 0; i < 10; i++) await add(`Plain task number ${i}`, `Nothing to see ${i}`);
    const found = await findTasksNamingReferences(
      { prs: [1], branches: [], tickets: [] },
      { accessor: env.accessor, limit: 1 },
    );
    expect(found).toEqual({ matches: [], unscanned: 0 });
  });

  it('bounds the read and reports the candidates it left unread', async () => {
    for (let i = 0; i < 5; i++) await add(`Shard ${i} red on PR #4242`, `Flake report ${i}`);
    const found = await findTasksNamingReferences(
      { prs: [4242], branches: [], tickets: [] },
      { accessor: env.accessor, limit: 2 },
    );
    expect(found.matches).toHaveLength(2);
    expect(found.unscanned).toBe(3);
  });
});

describe('capReferences', () => {
  it('keeps the first max references, PRs first', () => {
    const refs = { prs: [1, 2, 3], branches: ['task/T1', 'task/T2'], tickets: ['AB-1'] };
    expect(capReferences(refs, 4)).toEqual({ prs: [1, 2, 3], branches: ['task/T1'], tickets: [] });
    expect(capReferences(refs, 10)).toEqual(refs);
  });
});
