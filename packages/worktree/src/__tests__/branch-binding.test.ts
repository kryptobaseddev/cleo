/**
 * Branch task bindings in git config (T14995): recorded once, kept across a
 * rename, never overwritten, and reversible.
 *
 * @task T14995
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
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

afterEach(() => rmSync(repo, { recursive: true, force: true }));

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
});
