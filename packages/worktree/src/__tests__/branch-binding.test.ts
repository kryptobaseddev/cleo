/**
 * Branch task bindings in git config (T14995): recorded once, kept across a
 * rename, never overwritten, and reversible.
 *
 * @task T14995
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Lets a test act around one git call (here: hold config.lock while it runs). */
const gitHook = vi.hoisted(() => ({
  around: null as null | ((args: string[]) => (() => void) | undefined),
}));
vi.mock('../git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../git.js')>();
  return {
    ...real,
    gitSilent: (args: string[], cwd: string, timeoutMs?: number): boolean => {
      const after = gitHook.around?.(args);
      try {
        return real.gitSilent(args, cwd, timeoutMs);
      } finally {
        after?.();
      }
    },
  };
});

import {
  compareAndSetBranchTask,
  readBranchBinding,
  readBranchBindings,
  recordBranchBinding,
  setBranchTask,
} from '../branch-binding.js';

let repo: string;
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'cleo-branch-binding-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@cleo.dev');
  git('config', 'user.name', 'cleo-test');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'T1: root');
  git('branch', 'task/T1-x');
});

afterEach(() => {
  gitHook.around = null;
  rmSync(repo, { recursive: true, force: true });
});

/** Every value of the task key (a duplicate shows twice). */
const values = (branch = 'task/T1-x'): string[] => {
  try {
    return git('config', '--get-all', `branch.${branch}.cleoTask`).split('\n');
  } catch {
    return [];
  }
};

describe('branch bindings (T14995)', () => {
  it('records a binding with its session and reads it back', () => {
    expect(recordBranchBinding(repo, 'task/T1-x', 'T1', 'ses_abc')).toEqual({
      recorded: true,
      previous: null,
    });
    expect(readBranchBinding(repo, 'task/T1-x')).toEqual({ task: 'T1', session: 'ses_abc' });
  });

  it('follows the branch through a rename, so the renamed name and binding disagree', () => {
    recordBranchBinding(repo, 'task/T1-x', 'T1');
    git('branch', '-m', 'task/T1-x', 'task/T2-y');
    const bindings = readBranchBindings(repo);
    expect(bindings.get('task/T2-y')?.task).toBe('T1');
    expect(bindings.has('task/T1-x')).toBe(false);
  });

  it('never overwrites an existing binding, and setBranchTask applies and undoes a repair', () => {
    recordBranchBinding(repo, 'task/T1-x', 'T1');
    expect(recordBranchBinding(repo, 'task/T1-x', 'T2')).toEqual({
      recorded: false,
      previous: 'T1',
    });
    expect(setBranchTask(repo, 'task/T1-x', 'T2')).toBe(true);
    expect(readBranchBinding(repo, 'task/T1-x').task).toBe('T2');
    expect(setBranchTask(repo, 'task/T1-x', null)).toBe(true);
    expect(readBranchBinding(repo, 'task/T1-x').task).toBeNull();
  });

  it('refuses a value that is not a task id', () => {
    expect(recordBranchBinding(repo, 'task/T1-x', 'not-a-task').recorded).toBe(false);
    expect(setBranchTask(repo, 'task/T1-x', 'x; rm -rf /')).toBe(false);
    expect(readBranchBindings(repo).size).toBe(0);
  });

  it('compare-and-set writes only over the expected value and leaves no stray line (review AC3)', () => {
    const k = 'branch.task/T1-x.cleoTask';
    const values = (): string[] => {
      try {
        return git('config', '--get-all', k).split('\n');
      } catch {
        return [];
      }
    };
    // expected none, but another writer bound it: refused, the other value alone remains
    git('config', k, 'T3');
    expect(compareAndSetBranchTask(repo, 'task/T1-x', null, 'T2')).toBe(false);
    expect(values()).toEqual(['T3']);
    // expected T1, current T3: refused, untouched
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T1', 'T2')).toBe(false);
    expect(values()).toEqual(['T3']);
    // expected T3: replaced
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T3', 'T2')).toBe(true);
    expect(values()).toEqual(['T2']);
    // expected T2 -> unset
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T2', null)).toBe(true);
    expect(values()).toEqual([]);
    // expected T9 but nothing recorded: refused, nothing added
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T9', 'T2')).toBe(false);
    expect(values()).toEqual([]);
    // expected none: added
    expect(compareAndSetBranchTask(repo, 'task/T1-x', null, 'T4')).toBe(true);
    expect(values()).toEqual(['T4']);
  });

  it('a compare-and-set to the value already bound succeeds without a duplicate line (round 3)', () => {
    git('config', 'branch.task/T1-x.cleoTask', 'T1'); // what post-checkout recorded
    expect(compareAndSetBranchTask(repo, 'task/T1-x', null, 'T1')).toBe(true);
    expect(values()).toEqual(['T1']);
    expect(recordBranchBinding(repo, 'task/T1-x', 'T1').previous).not.toBe('T2');
    expect(values()).toEqual(['T1']);
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T1', 'T2')).toBe(true);
    expect(values()).toEqual(['T2']);
  });

  it('repairs a pre-existing duplicate binding', () => {
    git('config', '--add', 'branch.task/T1-x.cleoTask', 'T1');
    git('config', '--add', 'branch.task/T1-x.cleoTask', 'T1');
    expect(compareAndSetBranchTask(repo, 'task/T1-x', null, 'T1')).toBe(true);
    expect(values()).toEqual(['T1']);
    git('config', '--add', 'branch.task/T1-x.cleoTask', 'T1');
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T1', 'T2')).toBe(true);
    expect(values()).toEqual(['T2']);
  });

  it('withdraws only its own line when another writer bound the same branch', () => {
    git('config', '--add', 'branch.task/T1-x.cleoTask', 'T3');
    git('config', '--add', 'branch.task/T1-x.cleoTask', 'T2');
    expect(compareAndSetBranchTask(repo, 'task/T1-x', null, 'T2')).toBe(false);
    expect(values()).toEqual(['T3', 'T2']);
  });

  it('restores the expected value when the write after its removal hits a held config.lock', () => {
    git('config', 'branch.task/T1-x.cleoTask', 'T1');
    const lock = join(repo, '.git', 'config.lock');
    let held = false;
    gitHook.around = (args) => {
      if (held || !args.includes('--add') || args.at(-1) !== 'T2') return undefined;
      held = true;
      writeFileSync(lock, ''); // another git config holds the lock for this one call
      return () => rmSync(lock, { force: true });
    };
    expect(compareAndSetBranchTask(repo, 'task/T1-x', 'T1', 'T2')).toBe(false);
    expect(held).toBe(true);
    expect(values()).toEqual(['T1']);
  });
});
