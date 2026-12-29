/**
 * @task T14777
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatUnsavedHuman,
  parseGhPrTsv,
  parseUnsavedIgnore,
  scanUnsaved,
  sweepUnsavedProjects,
  UnsavedScanError,
  unpushedSaveCommand,
  writeUnsavedSnapshot,
} from '../unsaved.js';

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

describe('scanUnsaved never reports "nothing unsaved" when it could not look (T14777 review)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('blocker 1: git missing from PATH throws instead of exiting clean', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/unpushed');
    commit(repo, 'u.txt', 'u\n', 'unpushed work');
    const empty = join(base, 'no-git-bin');
    mkdirSync(empty);
    vi.stubEnv('PATH', empty);
    expect(() => scanUnsaved(repo, { prs: [] })).toThrow(UnsavedScanError);
    vi.unstubAllEnvs();
    expect(scanUnsaved(repo, { prs: [] }).rows.map((r) => r.ref)).toContain('feat/unpushed');
  });

  it('blocker 1: a --repo-root outside any git repository throws', () => {
    const plain = mkdtempSync(join(tmpdir(), 'unsaved-plain-'));
    try {
      vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpdir());
      expect(() => scanUnsaved(plain)).toThrow(/not inside a git repository/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('blocker 2: a prunable detached worktree whose folder is gone still reports its commits', () => {
    const det = join(base, 'wt-gone');
    git(repo, 'worktree', 'add', '-q', '--detach', det, 'main');
    commit(det, 'g.txt', 'g\n', 'work in a folder about to vanish');
    const sha = git(det, 'rev-parse', 'HEAD');
    rmSync(det, { recursive: true, force: true });
    const rows = scanUnsaved(repo, { prs: [] }).rows.filter((r) => r.kind === 'detached-commits');
    expect(rows.map((r) => r.ref)).toEqual([sha.slice(0, 12)]);
    expect(rows[0]?.detail).toContain('folder missing');
    expect(rows[0]?.save).toContain('git branch rescue/');
  });

  it('blocker 3: a cherry that fails (dangling origin/HEAD) throws instead of hiding the branch', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/hidden');
    commit(repo, 'h.txt', 'h\n', 'would be hidden');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
    let caught: unknown;
    try {
      scanUnsaved(repo, { prs: [] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnsavedScanError);
    expect((caught as UnsavedScanError).message).toContain('origin/gone');
    expect((caught as UnsavedScanError).fix).toContain('set-head origin');
  });
});

describe('scanUnsaved review follow-ups (T14777)', () => {
  it('a dirty detached worktree is saved on a new branch, never push -u origin HEAD', () => {
    const det = join(base, 'wt-det-dirty');
    git(repo, 'worktree', 'add', '-q', '--detach', det, 'main');
    writeFileSync(join(det, 'wip.txt'), 'wip\n');
    const row = scanUnsaved(repo).rows.find((r) => r.kind === 'dirty-worktree' && r.ref === det);
    expect(row?.save).toContain('switch -c rescue/wip-');
    expect(row?.save).not.toContain('push -u origin HEAD');
  });

  it('warns when remote refs were never fetched, and not after a fetch', () => {
    expect(scanUnsaved(repo).warnings.join(' ')).toContain('never fetched');
    git(repo, 'fetch', '-q', 'origin');
    expect(scanUnsaved(repo).warnings.join(' ')).not.toContain('fetched');
  });

  it('parses every gh api page line into PRs', () => {
    expect(parseGhPrTsv('a\tOPEN\nb\tMERGED\nc\tCLOSED\n')).toEqual([
      { headRefName: 'a', state: 'OPEN' },
      { headRefName: 'b', state: 'MERGED' },
      { headRefName: 'c', state: 'CLOSED' },
    ]);
  });

  it('human output prints every row, its save command and every warning', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/h');
    commit(repo, 'h2.txt', 'h\n', 'h');
    git(repo, 'checkout', '-q', 'main');
    const report = scanUnsaved(repo);
    const text = formatUnsavedHuman([report]).join('\n');
    expect(text).toContain('unpushed-branch feat/h');
    expect(text).toContain('save: git push -u origin feat/h');
    expect(text).toContain('warning (');
  });
});

/**
 * Axiom fixtures (Axiom Dev and Chief of Staff Dev, Dev Team room, 2026-12-13 6:03 PM):
 * the real stranded-work shapes found on the Mac mini, rebuilt in a temp repo.
 * See /workspace/cleo-dev/research/unsaved-work-fixtures-2026-12-13.md.
 */
describe('scanUnsaved on the Axiom fixtures (T14777)', () => {
  it('axiom-instrument-studio: local main 13 ahead of origin/main, task commits stranded, 3 stashes', () => {
    for (let i = 0; i < 13; i++)
      commit(repo, 's' + i + '.txt', i + '\n', i === 4 ? 'T3907' : 'T209 ' + i);
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(repo, 'a.txt'), 'stash ' + i + '\n');
      git(repo, 'stash', 'push', '-q', '-m', 'park ' + i);
    }
    writeFileSync(join(repo, 'untracked-only.log'), 'x\n');
    const rows = scanUnsaved(repo, { prs: [] }).rows;
    const main = rows.find((r) => r.kind === 'unpushed-branch' && r.ref === 'main');
    expect(main?.detail).toContain('13');
    expect(rows.filter((r) => r.kind === 'stash')).toHaveLength(3);
  });

  it('axiom-app #3002: a branch with an OPEN PR but 2 unpushed commits is still unsaved', () => {
    git(repo, 'checkout', '-q', '-b', 'feat/coa-publish-unpublish');
    commit(repo, 'c1.txt', '1\n', 'pushed');
    git(repo, 'push', '-q', '-u', 'origin', 'feat/coa-publish-unpublish');
    commit(repo, 'c2.txt', '2\n', '417a6b6954');
    commit(repo, 'c3.txt', '3\n', '826b646a9a');
    git(repo, 'checkout', '-q', 'main');
    const rows = scanUnsaved(repo, {
      prs: [{ headRefName: 'feat/coa-publish-unpublish', state: 'OPEN' }],
    }).rows.filter((r) => r.ref === 'feat/coa-publish-unpublish');
    expect(rows.map((r) => r.kind)).toEqual(['unpushed-branch']);
    expect(rows[0]?.detail).toContain('2');
  });

  it('axiom-app #3091: a CLEO worker branch in its worktree with unpushed commits', () => {
    const wt = join(base, 'T3892');
    git(repo, 'worktree', 'add', '-q', '-b', 'cleo/T3892-pr', wt, 'main');
    commit(wt, 'w1.txt', '1\n', '349c17adaa');
    commit(wt, 'w2.txt', '2\n', 'ca855964e2');
    const rows = scanUnsaved(repo, { prs: [] }).rows.filter((r) => r.ref === 'cleo/T3892-pr');
    expect(rows.map((r) => r.kind)).toEqual(['unpushed-branch']);
    // publish takes a task id, never a branch name (it used to print "publish cleo/T3892-pr").
    expect(rows[0]?.save).toBe('cleo worktree publish T3892 --path ' + wt);
  });

  it('T15353 AC5: without a remote every row stays, and no save command pushes', () => {
    const local = join(base, 'local');
    mkdirSync(local);
    git(local, 'init', '-q', '-b', 'main');
    commit(local, 'a.txt', 'a\n', 'init');
    git(local, 'worktree', 'add', '-q', '-b', 'task/T15353', join(base, 'T15353'), 'main');
    writeFileSync(join(base, 'T15353', 'wip.txt'), 'wip\n');
    const detached = join(base, 'local-detached');
    git(local, 'worktree', 'add', '-q', '--detach', detached, 'main');
    commit(detached, 'd.txt', 'd\n', 'detached work');
    writeFileSync(join(detached, 'wip.txt'), 'wip\n');
    writeFileSync(join(local, 'a.txt'), 'changed\n');
    git(local, 'stash', 'push', '-q', '-m', 'parked');

    const { rows } = scanUnsaved(local);
    expect(new Set(rows.map((r) => r.kind))).toEqual(
      new Set(['unpushed-branch', 'dirty-worktree', 'stash', 'detached-commits']),
    );
    for (const row of rows) expect(row.save).not.toMatch(/push|publish/);
    expect(rows.find((r) => r.ref === 'task/T15353')?.save).toContain('bundle create');
  });

  it('a non-task branch, or one not checked out, is saved with a plain push', () => {
    expect(unpushedSaveCommand('feat/coa-publish-unpublish', '/wt/x')).toBe(
      'git push -u origin feat/coa-publish-unpublish',
    );
    expect(unpushedSaveCommand('task/T14777-audit', undefined)).toBe(
      'git push -u origin task/T14777-audit',
    );
    expect(unpushedSaveCommand('task/T14777-audit', '/wt/T14777')).toBe(
      'cleo worktree publish T14777 --path /wt/T14777',
    );
  });

  it('pushed branches with no PR: fix/lab-save-source-vial-refusal, opt/e2-typecheck-oom', () => {
    for (const b of ['fix/lab-save-source-vial-refusal', 'opt/e2-typecheck-oom']) {
      git(repo, 'checkout', '-q', '-b', b);
      commit(repo, b.replace('/', '-') + '.txt', b + '\n', b);
      git(repo, 'push', '-q', 'origin', b);
      git(repo, 'checkout', '-q', 'main');
      git(repo, 'branch', '-q', '-D', b);
    }
    const refs = scanUnsaved(repo, { prs: [] })
      .rows.filter((r) => r.kind === 'remote-no-pr')
      .map((r) => r.ref)
      .sort();
    expect(refs).toEqual(
      expect.arrayContaining([
        expect.stringContaining('fix/lab-save-source-vial-refusal'),
        expect.stringContaining('opt/e2-typecheck-oom'),
      ]),
    );
    expect(refs).toHaveLength(2);
  });
});

describe('scanUnsaved review nits (#3092 follow-up, T14777)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('nit 1: a failure of only git worktree list throws instead of dropping every worktree', () => {
    const wt = join(base, 'wt-dirty-nit');
    git(repo, 'worktree', 'add', '-q', '-b', 'task/dirty-nit', wt, 'main');
    writeFileSync(join(wt, 'wip.txt'), 'wip\n');
    expect(scanUnsaved(repo, { prs: [] }).rows.some((r) => r.kind === 'dirty-worktree')).toBe(true);
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = join(base, 'shim-bin');
    mkdirSync(bin);
    const shim = join(bin, 'git');
    writeFileSync(
      shim,
      '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = worktree ]; then echo "shim: worktree list refused" >&2; exit 128; fi\ndone\nexec ' +
        realGit +
        ' "$@"\n',
    );
    chmodSync(shim, 0o755);
    vi.stubEnv('PATH', bin + ':' + process.env['PATH']);
    expect(() => scanUnsaved(repo, { prs: [] })).toThrow(/git worktree list failed/);
  });
});

describe('sweepUnsavedProjects (--all-projects keeps the rest, T14777 review nit)', () => {
  it('nit 2: one failing project is collected and the others are still reported', () => {
    const good = scanUnsaved(repo, { prs: [] });
    const plain = mkdtempSync(join(tmpdir(), 'unsaved-plain-nit-'));
    try {
      const out = sweepUnsavedProjects([repo, plain, repo], (root) => {
        if (root === plain) {
          throw new UnsavedScanError('not a git repository: ' + root, 'pass a git repository');
        }
        return scanUnsaved(root, { prs: [] });
      });
      expect(out.reports).toHaveLength(2);
      expect(out.reports[0]?.repo).toBe(good.repo);
      expect(out.errors).toEqual([
        { repo: plain, message: 'not a git repository: ' + plain, fix: 'pass a git repository' },
      ]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('nit 2: a partial failure leaves an error entry in the --json snapshot, and a clean sweep leaves none (#3148 nit)', () => {
    const out = join(tmpdir(), 'unsaved-snap-' + String(process.pid) + '.json');
    try {
      const partial = sweepUnsavedProjects(['/nope', repo], (root) => {
        if (root === '/nope')
          throw new UnsavedScanError('not a git repository: /nope', 'pass a repo');
        return scanUnsaved(root, { prs: [] });
      });
      writeUnsavedSnapshot(out, partial.reports, partial.errors);
      const snap = JSON.parse(readFileSync(out, 'utf-8')) as {
        reports: unknown[];
        errors?: Array<{ repo: string; message: string; fix: string }>;
      };
      expect(snap.reports).toHaveLength(1);
      expect(snap.errors).toEqual([
        { repo: '/nope', message: 'not a git repository: /nope', fix: 'pass a repo' },
      ]);
      // Every project swept: no errors key, so the v1 shape is unchanged for a complete sweep.
      writeUnsavedSnapshot(out, partial.reports);
      expect('errors' in (JSON.parse(readFileSync(out, 'utf-8')) as object)).toBe(false);
    } finally {
      rmSync(out, { force: true });
    }
  });

  it('nit 2: an unexpected error still propagates', () => {
    expect(() =>
      sweepUnsavedProjects([repo], () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
  });
});
