/**
 * `cleo worktree create <task>` (T16743): one worktree per task, at the place
 * of worktree-paths.ts, recorded with task, maker and purpose.
 *
 * @task T16743
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveNoindexWorktreeRoot } from '@cleocode/paths';
import { listRegisteredWorktrees } from '@cleocode/worktree';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTaskWorktree } from '../create.js';

vi.mock('../../tasks/show.js', () => ({
  taskExists: async (_root: string, taskId: string) => ({
    success: true,
    data: { exists: taskId !== 'T999', taskId },
  }),
}));

let root: string;
let home: string;
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: 'pipe' }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-create-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-home-')));
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_WORKTREE_BASE', join(home, 'Worktrees.noindex'));
  vi.stubEnv('CLEO_AGENT_ID', 'maker-a');
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('commit', '--allow-empty', '-m', 'init');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

it('makes the worktree at the known place and records task, maker, purpose and state', async () => {
  const made = await createTaskWorktree({ projectRoot: root, taskId: 'T42', purpose: 'a review' });

  const path = join(resolveNoindexWorktreeRoot(root), 'T42');
  expect(made).toMatchObject({
    success: true,
    data: { taskId: 'T42', path, branch: 'task/T42', created: true, purpose: 'a review' },
  });
  const rows = readFileSync(join(root, '.cleo/audit/worktree-lifecycle.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((line): Record<string, unknown> => JSON.parse(line));
  expect(rows).toContainEqual(
    expect.objectContaining({
      action: 'create',
      taskId: 'T42',
      target: path,
      actor: 'maker-a',
      purpose: 'a review',
      success: true,
    }),
  );
  expect(listRegisteredWorktrees(root).at(-1)).toMatchObject({ path, locked: false });
});

it('names the worktree a task has already, also one with a slug, and makes none', async () => {
  const first = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  const again = await createTaskWorktree({ projectRoot: root, taskId: 'T42' });
  expect(again).toMatchObject({
    success: true,
    data: { path: first.success ? first.data.path : '', branch: 'task/T42', created: false },
  });

  const loose = join(home, 'loose');
  git('worktree', 'add', '-b', 'fix/T43-by-hand', loose);
  expect(await createTaskWorktree({ projectRoot: root, taskId: 'T43' })).toMatchObject({
    success: true,
    data: { path: loose, branch: 'fix/T43-by-hand', created: false },
  });
  expect(listRegisteredWorktrees(root)).toHaveLength(3);
});

it('makes nothing for an unknown task', async () => {
  const result = await createTaskWorktree({ projectRoot: root, taskId: 'T999' });
  expect(result).toMatchObject({ success: false, error: { code: 'E_NOT_FOUND' } });
  expect(listRegisteredWorktrees(root)).toHaveLength(1);
});
