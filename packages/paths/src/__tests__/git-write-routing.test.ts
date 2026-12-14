/**
 * T14676 AC1 — every git WRITE gets SIGTERM before SIGKILL on timeout.
 *
 * `execGitSync` / `boundedGitExec` (and the worktree package's `gitSync` /
 * `gitSilent` and core's `runGitWithLockRetry`, which call them) pick the
 * graceful supervisor by `isGitWriteInvocation`. This file pins that
 * classification, and scans the tracked source for a raw
 * `execFileSync`/`spawnSync('git', [...])` whose literal arguments classify as
 * a write: such a call is SIGKILLed by `boundedExecOptions` and can leave a
 * stale lock. Calls that spread `...args` into a helper are classified where
 * the helper runs them, so they cannot be read here.
 *
 * @task T14676
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { boundedGitExec, isGitWriteInvocation } from '../exec-path.js';

describe('isGitWriteInvocation (T14676)', () => {
  it.each([
    [['branch', '-D', 'x']],
    [['branch', '-m', 'a', 'b']],
    [['branch', 'new-branch']],
    [['worktree', 'add', '-b', 'b', '/p', 'main']],
    [['worktree', 'remove', '--force', '/p']],
    [['worktree', 'prune']],
    [['worktree', 'lock', '--reason', 'r', '/p']],
    [['worktree', 'unlock', '/p']],
    [['-C', '/repo', 'worktree', 'prune']],
    [['tag', '-d', 'v1']],
    [['tag', '-a', 'v1', '-m', 'release']],
    [['revert', '--no-edit', 'abc']],
    [['add', '-f', 'CHANGELOG.md']],
    [['commit', '-m', 'x']],
    [['update-index', '--add', '--stdin']],
    [['config', 'key', 'value']],
    [['config', '--unset', 'key']],
    [['symbolic-ref', 'HEAD', 'refs/heads/main']],
    [['sparse-checkout', 'set', 'packages']],
    [['stash']],
    [['fetch', '--quiet', 'origin', 'main']],
    [['push', 'origin', '--delete', 'v1']],
    [['-c', 'core.quotePath=false', 'rm', '--cached', 'x']],
    [['some-future-verb']],
    // A delete or rename flag beats a list flag (review of #3022 at 32dd585).
    [['branch', '-d', '-r', 'origin/x']],
    [['branch', '-D', '-a', 'x']],
    [['branch', '-v', '-D', 'x']],
    [['branch', '--list', '-m', 'a', 'b']],
    [['branch', '--delete', '--remotes', 'origin/x']],
    [['tag', '-d', 'v1', '-n']],
    [['tag', '--list', '--delete', 'v1']],
  ])('%j is a write', (args) => {
    expect(isGitWriteInvocation(args)).toBe(true);
  });

  it.each([
    [['--version']],
    [['rev-parse', 'HEAD']],
    [['status', '--porcelain']],
    [['branch']],
    [['branch', '--list', 'x']],
    [['branch', '--show-current']],
    [['branch', '--format=%(refname)', '--merged', 'main']],
    [['worktree', 'list', '--porcelain']],
    [['-C', '/repo', 'worktree', 'list', '--porcelain']],
    [['tag', '--list', '--sort=creatordate']],
    [['tag', '-l', 'v1']],
    [['config', '--get', 'core.worktree']],
    [['config', '--file', '/cfg', '--get', 'core.worktree']],
    [['config', 'user.name']],
    [['config', 'get', 'user.name']],
    [['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']],
    [['remote', 'get-url', 'origin']],
    [['stash', 'list']],
    [['push', '--dry-run', 'origin', 'HEAD:main']],
    [['-c', 'core.quotePath=false', 'ls-files', '-z']],
  ])('%j is a read', (args) => {
    expect(isGitWriteInvocation(args)).toBe(false);
  });

  it('boundedGitExec runs a read as git with optional locks off, a write under the supervisor', () => {
    const [readFile, readArgs, readOpts] = boundedGitExec(['status', '--porcelain'], {
      timeout: 1_000,
    });
    expect([readFile, readArgs]).toEqual(['git', ['status', '--porcelain']]);
    expect(readOpts.env?.['GIT_OPTIONAL_LOCKS']).toBe('0');
    const [writeFile, writeArgs] = boundedGitExec(['branch', '-D', 'x'], { timeout: 1_000 });
    expect(writeFile).toBe(process.execPath);
    expect(writeArgs.slice(2)).toEqual(['git', 'branch', '-D', 'x']);
  });
});

/** Raw git writes that may keep the SIGKILL-only path, with the reason. */
const ALLOWED_RAW_WRITES: ReadonlyMap<string, string> = new Map([
  [
    'packages/core/src/tasks/tool-cache.ts update-index',
    'writes a temp GIT_INDEX_FILE inside its own mkdtemp dir; `finally` removes the dir and any lock',
  ],
]);

/** Repository root (this file is packages/paths/src/__tests__/). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * The elements of an array literal's source: string and plain template
 * literals as their text, anything else (a variable, a call) as `<expr>`, a
 * spread as `...`.
 */
function literalArgs(source: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of source) {
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim() !== '') out.push(current.trim());
  return out.map((el) => {
    if (el.startsWith('...')) return '...';
    const quoted = /^(['"`])([^'"`$]*)\1$/.exec(el);
    return quoted ? (quoted[2] ?? '') : '<expr>';
  });
}

/** The verb of a git argument list: the first element after the global options. */
function verbOf(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-'))
    i += ['-C', '-c'].includes(args[i] ?? '') ? 2 : 1;
  return args[i];
}

describe('no git write runs on a SIGKILL-only path (T14676)', () => {
  it('every raw execFileSync/spawnSync("git", [...]) with literal arguments is a read', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'packages/*/src/*.ts'], {
      cwd: repoRoot,
      encoding: 'utf-8',
    })
      .split('\0')
      .filter((f) => f !== '' && !f.includes('/__tests__/') && !/\.(test|spec)\.ts$/.test(f));
    expect(files.length).toBeGreaterThan(100);

    const call = /\b(?:execFileSync|spawnSync)\(\s*'git',\s*\[([^\]]*)\]/g;
    const violations: string[] = [];
    const allowedSeen = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(repoRoot, file), 'utf-8');
      for (const match of source.matchAll(call)) {
        const args = literalArgs(match[1] ?? '');
        const verb = verbOf(args);
        // A spread or computed verb (a helper running its caller's args) is
        // classified where the helper runs, not here.
        if (verb === undefined || verb === '...' || verb === '<expr>') continue;
        if (!isGitWriteInvocation(args)) continue;
        const key = `${file} ${verb}`;
        if (ALLOWED_RAW_WRITES.has(key)) allowedSeen.add(key);
        else violations.push(`${key}: [${args.join(', ')}]`);
      }
    }
    expect(
      violations,
      'route these through execGitSync / boundedGitExec from @cleocode/paths',
    ).toEqual([]);
    expect([...allowedSeen].sort(), 'stale ALLOWED_RAW_WRITES entry').toEqual(
      [...ALLOWED_RAW_WRITES.keys()].sort(),
    );
  });
});
