/**
 * T15078: inside a read-only command's query scope (`withQueryCache`, used by
 * `cleo done --plan` and `cleo resume`) each distinct git or gh query runs
 * once, proven by a spy on every `execFileSync` child process. Outside a scope
 * nothing is cached.
 *
 * @task T15078
 */

import { execFileSync as realExecFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearQueryCache, withQueryCache } from '@cleocode/paths';
import { listRegisteredWorktrees } from '@cleocode/worktree/worktree-locate.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isGhCliAvailable } from '../../release/github-pr.js';
import { enumerateWorktrees } from '../../worktree/list.js';
import { resolveBaseRef, resolveOriginDefault } from '../base-ref.js';
import { gitToplevel } from '../work-tree.js';

const spawned = vi.hoisted(() => [] as string[]);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFileSync = ((file: string, args?: readonly string[], options?: { cwd?: string }) => {
    spawned.push(`${file} ${(args ?? []).join(' ')} @ ${options?.cwd ?? ''}`);
    return actual.execFileSync(file, args, options);
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync };
});

let dir: string;
let clone: string;

const git = (cwd: string, args: string[]): string =>
  realExecFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-query-scope-'));
  const upstream = join(dir, 'upstream');
  git(dir, ['init', '-q', '-b', 'main', upstream]);
  git(upstream, ['config', 'user.name', 't']);
  git(upstream, ['config', 'user.email', 't@example.com']);
  git(upstream, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(upstream, 'f.txt'), 'x\n');
  git(upstream, ['add', 'f.txt']);
  git(upstream, ['commit', '-q', '-m', 'c0']);
  clone = join(dir, 'clone');
  git(dir, ['clone', '-q', upstream, clone]);
  clone = git(clone, ['rev-parse', '--show-toplevel']);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  spawned.length = 0;
});

/** Every query the done-plan and resume paths repeat, asked twice. */
function askEverythingTwice(): void {
  for (let i = 0; i < 2; i++) {
    expect(resolveOriginDefault(clone)).toBe('origin/main');
    expect(resolveBaseRef(clone)).toBe('origin/main');
    expect(gitToplevel(clone)).not.toBeNull();
    expect(enumerateWorktrees(clone)).toHaveLength(1);
    expect(listRegisteredWorktrees(clone)).toHaveLength(1);
    isGhCliAvailable();
  }
}

/** Spawned commands that ran more than once. */
function repeated(): string[] {
  return [...new Set(spawned.filter((c, i) => spawned.indexOf(c) !== i))];
}

describe('withQueryCache (T15078)', () => {
  it('runs each distinct git or gh query at most once per scope', async () => {
    await withQueryCache(async () => {
      askEverythingTwice();
      await new Promise((r) => setTimeout(r, 1)); // the scope survives an await
      askEverythingTwice();
    });
    expect(spawned.some((c) => c.startsWith('git worktree list --porcelain'))).toBe(true);
    expect(spawned.some((c) => c.startsWith('gh --version'))).toBe(true);
    expect(repeated()).toEqual([]);
  });

  it('caches nothing outside a scope', () => {
    askEverythingTwice();
    expect(repeated()).toContain(`git worktree list --porcelain @ ${clone}`);
  });

  it('asks again after clearQueryCache (a fetch moved the refs)', () => {
    withQueryCache(() => {
      resolveOriginDefault(clone);
      clearQueryCache();
      resolveOriginDefault(clone);
    });
    expect(repeated()).not.toEqual([]);
  });
});
