/**
 * The binding-only worktree read (T15084) reports the same path, branch and
 * task as the full listing, for git's worktrees and sentinel-only entries, in
 * the same order, without the task store or any disposal proof. Real git.
 *
 * @task T15084
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listWorktreeBindings } from '../bindings.js';
import { listWorktrees } from '../list.js';
import { writeSentinelIndex } from '../sentinel-index.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

let base: string;
let repo: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'wt-bindings-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'user.email', 't@e.x');
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('listWorktreeBindings (T15084)', () => {
  it('matches the full listing: branch task, directory task, adopted task, sentinel-only entry', async () => {
    git(repo, 'worktree', 'add', '-q', '-b', 'task/T1-x', join(base, 'one'));
    git(repo, 'worktree', 'add', '-q', '--detach', join(base, 'T2'));
    git(repo, 'worktree', 'add', '-q', '-b', 'scratch', join(base, 'adopted'));
    const adoptedAt = '2026-12-18T00:00:00.000Z';
    writeSentinelIndex(repo, [
      {
        path: join(base, 'adopted'),
        branch: 'scratch',
        taskId: 'T3',
        source: 'manual',
        adoptedAt,
        adoptedBy: 'test',
      },
      {
        path: join(base, 'gone'),
        branch: 'task/T4',
        taskId: null,
        source: 'claude-agent',
        adoptedAt,
        adoptedBy: 'test',
      },
    ]);

    const bindings = listWorktreeBindings(repo);
    // Git's own order for registered worktrees; sentinel-only entries follow.
    expect(bindings.at(-1)).toEqual({ path: join(base, 'gone'), branch: 'task/T4', taskId: 'T4' });
    expect(bindings).toHaveLength(5);
    expect(bindings).toEqual(
      expect.arrayContaining([
        { path: repo, branch: 'main', taskId: null },
        { path: join(base, 'one'), branch: 'task/T1-x', taskId: 'T1' },
        { path: join(base, 'T2'), branch: 'HEAD', taskId: 'T2' },
        { path: join(base, 'adopted'), branch: 'scratch', taskId: 'T3' },
        { path: join(base, 'gone'), branch: 'task/T4', taskId: 'T4' },
      ]),
    );

    const full = await listWorktrees({ projectRoot: repo }, false);
    if (!full.success) throw new Error(full.error.message);
    expect(bindings).toEqual(
      full.data.worktrees.map(({ path, branch, taskId }) => ({ path, branch, taskId })),
    );
  });

  it('throws when git cannot list the worktrees', () => {
    expect(() => listWorktreeBindings(join(base, 'not-a-repo'))).toThrow();
  });
});
