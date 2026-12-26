/**
 * The single close gate (T14776 saved gate + T14875 pushed-and-PR gate) together:
 * real git (bare origin, clone, task worktree), a fake gh, no network.
 *
 * @task T14776
 * @task T14875
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PublishRun } from '../../worktree/publish.js';
import { defaultPublishDeps } from '../../worktree/publish.js';
import { requireTaskWorkSaved } from '../close-gate.js';

const TASK = 'T900';
const BRANCH = 'fix/T900-thing';
let dir: string;
let repo: string;
let wt: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), file + '\n');
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', 'change ' + file);
}
const gh = (rows: { number: number; state: string }[]) => ({
  deps: {
    git: defaultPublishDeps.git,
    ghPath: () => '/usr/bin/gh',
    gh: (): PublishRun => ({
      code: 0,
      stdout: JSON.stringify(rows.map((r) => ({ ...r, url: 'https://x/pull/' + r.number }))),
      stderr: '',
    }),
  },
});
const codeOf = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { codeName?: string }).codeName;
  }
  return undefined;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'close-gate-'));
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  repo = join(dir, 'repo');
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'remote', 'add', 'origin', origin);
  commit(repo, 'README.md');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  wt = join(dir, 'wt', TASK);
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('requireTaskWorkSaved: both gates, one call (T14776 + T14875)', () => {
  it('unpushed commits: the saved gate answers first with E_UNSAVED_WORK', () => {
    commit(wt, 'a.ts');
    expect(codeOf(() => requireTaskWorkSaved(repo, TASK, { pushedPr: gh([]) }))).toBe(
      'E_UNSAVED_WORK',
    );
  });

  it('pushed but a tracked file is dirty: E_UNSAVED_WORK (only the saved gate sees this)', () => {
    commit(wt, 'a.ts');
    git(wt, 'push', '-q', '-u', 'origin', BRANCH);
    writeFileSync(join(wt, 'a.ts'), 'edited\n');
    expect(
      codeOf(() =>
        requireTaskWorkSaved(repo, TASK, { pushedPr: gh([{ number: 1, state: 'OPEN' }]) }),
      ),
    ).toBe('E_UNSAVED_WORK');
  });

  it('pushed and clean but no PR: E_TASK_NO_PR (only the PR gate sees this)', () => {
    commit(wt, 'a.ts');
    git(wt, 'push', '-q', '-u', 'origin', BRANCH);
    expect(codeOf(() => requireTaskWorkSaved(repo, TASK, { pushedPr: gh([]) }))).toBe(
      'E_TASK_NO_PR',
    );
  });

  it('pushed, clean and held by an open PR: passes', () => {
    commit(wt, 'a.ts');
    git(wt, 'push', '-q', '-u', 'origin', BRANCH);
    expect(
      codeOf(() =>
        requireTaskWorkSaved(repo, TASK, { pushedPr: gh([{ number: 1, state: 'OPEN' }]) }),
      ),
    ).toBeUndefined();
  });

  it('--abandon-local with a reason waives the unpushed refusal of BOTH gates, and is audited', () => {
    commit(wt, 'a.ts');
    expect(
      codeOf(() =>
        requireTaskWorkSaved(repo, TASK, {
          abandonLocal: true,
          abandonReason: 'spike only, superseded by T901',
          pushedPr: gh([]),
        }),
      ),
    ).toBeUndefined();
    const audit = readFileSync(join(repo, '.cleo/audit/worktree-lifecycle.jsonl'), 'utf-8');
    expect(audit).toContain('abandon-local');
  });

  it('--abandon-local without a real reason still refuses', () => {
    commit(wt, 'a.ts');
    expect(() =>
      requireTaskWorkSaved(repo, TASK, {
        abandonLocal: true,
        abandonReason: 'no',
        pushedPr: gh([]),
      }),
    ).toThrow(/--abandon-local needs --reason/);
  });

  it('--abandon-local never waives the PR requirement of pushed work', () => {
    commit(wt, 'a.ts');
    git(wt, 'push', '-q', '-u', 'origin', BRANCH);
    expect(
      codeOf(() =>
        requireTaskWorkSaved(repo, TASK, {
          abandonLocal: true,
          abandonReason: 'spike only, superseded by T901',
          pushedPr: gh([]),
        }),
      ),
    ).toBe('E_TASK_NO_PR');
  });

  it('a task with no branch and no worktree passes both gates', () => {
    expect(codeOf(() => requireTaskWorkSaved(repo, 'T901', { pushedPr: gh([]) }))).toBeUndefined();
  });
});
