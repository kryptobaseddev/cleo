/**
 * @task T14777
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUnsavedIgnore, scanUnsaved, writeUnsavedSnapshot } from '../unsaved.js';

let base: string;
let repo: string;
function git(cwd: string, ...a: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
    encoding: 'utf-8',
  }).trimEnd();
}
function commit(cwd: string, file: string, body: string, msg: string): void {
  writeFileSync(join(cwd, file), body);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}
function state(): string {
  return [
    git(repo, 'for-each-ref'),
    git(repo, 'status', '--porcelain'),
    git(repo, 'stash', 'list'),
    git(repo, 'worktree', 'list', '--porcelain'),
  ].join('\n--\n');
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'unsaved-'));
  const origin = join(base, 'origin.git');
  repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', origin);
  commit(repo, 'a.txt', 'a\n', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('scanUnsaved (T14777)', () => {
  it('reports unpushed, dirty, stash, detached and PR-less work, and changes nothing', () => {
    // unpushed branch
    git(repo, 'checkout', '-q', '-b', 'feat/unpushed');
    commit(repo, 'u.txt', 'u\n', 'unpushed work');
    git(repo, 'checkout', '-q', 'main');
    // dirty worktree
    const wt = join(base, 'wt-dirty');
    git(repo, 'worktree', 'add', '-q', '-b', 'task/dirty', wt, 'main');
    writeFileSync(join(wt, 'wip.txt'), 'wip\n');
    // stash
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    git(repo, 'stash', 'push', '-q', '-m', 'parked');
    // detached commit on no branch
    const det = join(base, 'wt-det');
    git(repo, 'worktree', 'add', '-q', '--detach', det, 'main');
    commit(det, 'd.txt', 'd\n', 'detached work');
    // remote branch with no PR
    git(repo, 'checkout', '-q', '-b', 'feat/remote-only');
    commit(repo, 'r.txt', 'r\n', 'remote only');
    git(repo, 'push', '-q', 'origin', 'feat/remote-only');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', '-q', '-D', 'feat/remote-only');

    const before = state();
    const report = scanUnsaved(repo, { prs: [] });
    expect(state()).toBe(before);

    const kinds = new Set(report.rows.map((r) => r.kind));
    expect(kinds).toEqual(
      new Set(['unpushed-branch', 'dirty-worktree', 'stash', 'detached-commits', 'remote-no-pr']),
    );
    for (const row of report.rows) expect(row.save).not.toBe('');
    expect(report.remoteNoPr).toBe('checked');
  });

  it('skips a remote branch whose PR is open or merged, reports a closed-unmerged one', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/x');
    commit(repo, 'x.txt', 'x\n', 'x');
    git(repo, 'push', '-q', 'origin', 'feat/x');
    git(repo, 'checkout', '-q', 'main');
    const rows = (st: 'OPEN' | 'MERGED' | 'CLOSED') =>
      scanUnsaved(repo, { prs: [{ headRefName: 'feat/x', state: st }] }).rows.filter(
        (r) => r.kind === 'remote-no-pr',
      );
    expect(rows('OPEN')).toHaveLength(0);
    expect(rows('MERGED')).toHaveLength(0);
    expect(rows('CLOSED')).toHaveLength(1);
  });

  it('skips patch-equivalent work already on the default branch', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/dup');
    commit(repo, 'p.txt', 'p\n', 'dup');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'cherry-pick', 'feat/dup');
    git(repo, 'push', '-q', 'origin', 'main');
    expect(scanUnsaved(repo, { prs: [] }).rows.filter((r) => r.ref === 'feat/dup')).toHaveLength(0);
  });

  it('skips the remote kind with no PR lookup, and a clean repo reports nothing', () => {
    const report = scanUnsaved(repo);
    expect(report.remoteNoPr).toBe('skipped');
    expect(report.rows).toEqual([]);
  });

  it('an unsaved-ignore entry hides a row until it expires', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/parked');
    commit(repo, 'k.txt', 'k\n', 'parked');
    git(repo, 'checkout', '-q', 'main');
    mkdirSync(join(repo, '.cleo'));
    writeFileSync(
      join(repo, '.cleo', 'unsaved-ignore'),
      '# parked\nunpushed-branch feat/parked 2026-12-20 waiting on T1\nbroken line\n',
    );
    const early = scanUnsaved(repo, { now: new Date('2026-12-15T00:00:00Z') });
    expect(early.rows.filter((r) => r.ref === 'feat/parked')).toHaveLength(0);
    expect(early.ignored.map((r) => r.reason)).toEqual(['waiting on T1']);
    expect(early.warnings.join(' ')).toContain('line 3');
    const late = scanUnsaved(repo, { now: new Date('2026-12-21T00:00:00Z') });
    expect(late.rows.filter((r) => r.ref === 'feat/parked')).toHaveLength(1);
    expect(late.warnings.join(' ')).toContain('expired 2026-12-20');
  });

  it('parseUnsavedIgnore needs an expiry and a reason', () => {
    const { entries, warnings } = parseUnsavedIgnore(
      'stash stash@{0} 2026-12-31\nstash stash@{1} 2026-12-31 ok',
    );
    expect(entries).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  it('writes a snapshot file the Dev HQ snapshot can read', () => {
    const out = join(base, 'snap', 'unsaved.json');
    writeUnsavedSnapshot(out, [scanUnsaved(repo)]);
    const doc = JSON.parse(readFileSync(out, 'utf-8'));
    expect(doc.schema).toBe('cleo.unsaved.v1');
    expect(doc.reports).toHaveLength(1);
  });
});
