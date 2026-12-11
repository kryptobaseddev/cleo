/**
 * Read-only sweep for work that exists only on this machine: unpushed branches,
 * dirty or untracked worktrees and stashes, detached-HEAD commits on no ref, and
 * remote branches with no PR (or only a closed-unmerged one).
 *
 * Every git call is a read (no fetch, no write, no gc). Patch-equivalent work
 * (already on the default branch under another sha) is skipped through `git cherry`.
 * Rows an operator has parked in `.cleo/unsaved-ignore` are hidden until they expire.
 *
 * @task T14777
 * @epic T14768
 * @packageDocumentation
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { discoveryEnv } from '../git/work-tree.js';

/** The kinds of unsaved work this sweep reports. */
export type UnsavedKind =
  | 'unpushed-branch'
  | 'dirty-worktree'
  | 'stash'
  | 'detached-commits'
  | 'remote-no-pr';

/** One piece of unsaved work and the command that saves it. */
export interface UnsavedRow {
  kind: UnsavedKind;
  /** Branch, worktree path, stash ref or sha, whichever names the work. */
  ref: string;
  /** Human detail, such as a commit count or a PR state. */
  detail: string;
  /** The command that would save it. The sweep never runs it. */
  save: string;
  /** Repository the row belongs to. */
  repo: string;
}

/** A PR as the caller's lookup reports it. */
export interface UnsavedPr {
  headRefName: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
}

/** One `.cleo/unsaved-ignore` entry. */
export interface UnsavedIgnoreEntry {
  kind: string;
  ref: string;
  /** Last day (YYYY-MM-DD, inclusive) the entry hides its row. */
  expires: string;
  reason: string;
}

/** Result of a sweep over one repository. */
export interface UnsavedReport {
  repo: string;
  generatedAt: string;
  rows: UnsavedRow[];
  /** Rows hidden by a live ignore entry. */
  ignored: Array<UnsavedRow & { reason: string; expires: string }>;
  /** Ignore lines that were malformed or expired, so nothing is hidden silently. */
  warnings: string[];
  /** Whether the remote-branch kind ran (it needs a PR lookup). */
  remoteNoPr: 'checked' | 'skipped';
}

/** Options for {@link scanUnsaved}. */
export interface ScanUnsavedOptions {
  /** PRs of the repository, any state. Omit to skip the remote-no-pr kind. */
  prs?: readonly UnsavedPr[];
  /** Clock override for tests. */
  now?: Date;
}

function git(repo: string, args: readonly string[]): string {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], {
      encoding: 'utf-8',
      env: discoveryEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    }).trimEnd();
  } catch {
    return '';
  }
}

function lines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/** The remote default branch ref (for example origin/main), or null with no remote. */
function remoteDefault(repo: string): string | null {
  const head = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return head;
  for (const c of ['origin/main', 'origin/master', 'origin/development']) {
    if (git(repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + c])) return c;
  }
  return null;
}

/** True when every commit of `tip` has a patch-equivalent on `upstream`. */
function patchEquivalent(repo: string, upstream: string, tip: string): boolean {
  return !lines(git(repo, ['cherry', upstream, tip])).some((l) => l.startsWith('+'));
}

/**
 * Parse `.cleo/unsaved-ignore` text. One entry per line:
 * `<kind> <ref> <YYYY-MM-DD> <reason...>`. A line with no expiry date or no reason is
 * malformed and hides nothing.
 */
export function parseUnsavedIgnore(text: string): {
  entries: UnsavedIgnoreEntry[];
  warnings: string[];
} {
  const entries: UnsavedIgnoreEntry[] = [];
  const warnings: string[] = [];
  lines(text).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const m = /^(\S+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2})\s+(\S.*)$/.exec(line);
    if (!m) {
      warnings.push(
        'unsaved-ignore line ' + (i + 1) + ' needs: <kind> <ref> <YYYY-MM-DD> <reason>',
      );
      return;
    }
    entries.push({
      kind: m[1] as string,
      ref: m[2] as string,
      expires: m[3] as string,
      reason: m[4] as string,
    });
  });
  return { entries, warnings };
}

/**
 * Sweep one repository for unsaved work. Read-only: git status and refs are
 * identical before and after.
 *
 * @param repoRoot - Any path inside the repository.
 * @param options - PR lookup and clock.
 */
export function scanUnsaved(repoRoot: string, options: ScanUnsavedOptions = {}): UnsavedReport {
  const now = options.now ?? new Date();
  const repo = git(repoRoot, ['rev-parse', '--show-toplevel']) || resolve(repoRoot);
  const upstream = remoteDefault(repo);
  const all: UnsavedRow[] = [];

  // 1. Local branches with commits no remote ref holds.
  const checkedOut = new Map<string, string>();
  let wtPath = '';
  const worktrees: Array<{ path: string; head: string; branch: string | null; detached: boolean }> =
    [];
  for (const l of [...lines(git(repo, ['worktree', 'list', '--porcelain'])), '']) {
    if (l.startsWith('worktree ')) {
      wtPath = l.slice(9);
      worktrees.push({ path: wtPath, head: '', branch: null, detached: false });
    } else if (l.startsWith('HEAD ')) worktrees[worktrees.length - 1]!.head = l.slice(5);
    else if (l.startsWith('branch ')) {
      const b = l.slice(7).replace(/^refs\/heads\//, '');
      worktrees[worktrees.length - 1]!.branch = b;
      checkedOut.set(b, wtPath);
    } else if (l === 'detached') worktrees[worktrees.length - 1]!.detached = true;
  }
  for (const b of lines(git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))) {
    const ahead = Number(git(repo, ['rev-list', '--count', b, '--not', '--remotes']) || '0');
    if (ahead === 0) continue;
    if (upstream && patchEquivalent(repo, upstream, b)) continue;
    all.push({
      kind: 'unpushed-branch',
      ref: b,
      detail: ahead + ' commit(s) on no remote',
      save:
        checkedOut.has(b) && b !== 'main'
          ? 'cleo worktree publish ' + b
          : 'git push -u origin ' + b,
      repo,
    });
  }

  // 2. Dirty or untracked files per worktree, and detached commits on no ref.
  for (const w of worktrees) {
    if (!existsSync(w.path)) continue;
    const status = lines(git(w.path, ['status', '--porcelain']));
    if (status.length > 0) {
      const untracked = status.filter((s) => s.startsWith('??')).length;
      all.push({
        kind: 'dirty-worktree',
        ref: w.path,
        detail: status.length - untracked + ' modified, ' + untracked + ' untracked',
        save:
          'git -C ' +
          w.path +
          ' add -A && git -C ' +
          w.path +
          ' commit -m "wip" && git -C ' +
          w.path +
          ' push -u origin HEAD',
        repo,
      });
    }
    if (w.detached && w.head) {
      const orphan = Number(
        git(repo, ['rev-list', '--count', w.head, '--not', '--branches', '--remotes', '--tags']) ||
          '0',
      );
      if (orphan > 0 && !(upstream && patchEquivalent(repo, upstream, w.head))) {
        all.push({
          kind: 'detached-commits',
          ref: w.head.slice(0, 12),
          detail: orphan + ' commit(s) on no branch (' + w.path + ')',
          save:
            'git branch rescue/' +
            w.head.slice(0, 7) +
            ' ' +
            w.head +
            ' && git push -u origin rescue/' +
            w.head.slice(0, 7),
          repo,
        });
      }
    }
  }

  // 3. Stashes.
  for (const s of lines(git(repo, ['stash', 'list', '--format=%gd%x09%s']))) {
    const [ref, ...rest] = s.split('\t');
    all.push({
      kind: 'stash',
      ref: ref as string,
      detail: rest.join(' '),
      save:
        'git stash branch rescue/stash-' +
        (ref as string).replace(/\D/g, '') +
        ' ' +
        ref +
        ' && git push -u origin HEAD',
      repo,
    });
  }

  // 4. Remote branches with no PR, or only a closed-unmerged one.
  let remoteNoPr: UnsavedReport['remoteNoPr'] = 'skipped';
  if (options.prs && upstream) {
    remoteNoPr = 'checked';
    const byHead = new Map<string, UnsavedPr[]>();
    for (const p of options.prs)
      byHead.set(p.headRefName, [...(byHead.get(p.headRefName) ?? []), p]);
    for (const r of lines(
      git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']),
    )) {
      const name = r.replace(/^origin\//, '');
      if (name === 'origin' || name === 'HEAD' || r === upstream) continue;
      if (git(repo, ['rev-list', '--count', r, '--not', upstream]) === '0') continue;
      if (patchEquivalent(repo, upstream, r)) continue;
      const prs = byHead.get(name) ?? [];
      if (prs.some((p) => p.state === 'OPEN' || p.state === 'MERGED')) continue;
      all.push({
        kind: 'remote-no-pr',
        ref: r,
        detail: prs.length === 0 ? 'no PR' : 'only closed-unmerged PR(s)',
        save: 'gh pr create --draft --head ' + name,
        repo,
      });
    }
  }

  // Ignore entries: hide a row until its expiry day has passed.
  const ignorePath = join(repo, '.cleo', 'unsaved-ignore');
  const parsed = parseUnsavedIgnore(
    existsSync(ignorePath) ? readFileSync(ignorePath, 'utf-8') : '',
  );
  const today = now.toISOString().slice(0, 10);
  const warnings = [...parsed.warnings];
  const live = parsed.entries.filter((e) => {
    if (e.expires >= today) return true;
    warnings.push('unsaved-ignore entry for ' + e.kind + ' ' + e.ref + ' expired ' + e.expires);
    return false;
  });
  const rows: UnsavedRow[] = [];
  const ignored: UnsavedReport['ignored'] = [];
  for (const row of all) {
    const hit = live.find((e) => e.kind === row.kind && e.ref === row.ref);
    if (hit) ignored.push({ ...row, reason: hit.reason, expires: hit.expires });
    else rows.push(row);
  }
  return { repo, generatedAt: now.toISOString(), rows, ignored, warnings, remoteNoPr };
}

/** Write a report (or several) as the snapshot file the Dev HQ snapshot reads. */
export function writeUnsavedSnapshot(path: string, reports: readonly UnsavedReport[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      { schema: 'cleo.unsaved.v1', generatedAt: new Date().toISOString(), reports },
      null,
      2,
    ) + '\n',
  );
}

/**
 * Read every PR of a repository (any state) through `gh`. Returns `undefined` when gh is
 * missing or not signed in, so the sweep skips the remote-no-pr kind instead of guessing.
 */
export function lookupPrsWithGh(repo: string): UnsavedPr[] | undefined {
  try {
    const out = execFileSync(
      'gh',
      ['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'headRefName,state'],
      {
        cwd: repo,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const parsed = JSON.parse(out) as Array<{ headRefName: string; state: string }>;
    return parsed.map((p) => ({
      headRefName: p.headRefName,
      state: p.state === 'MERGED' ? 'MERGED' : p.state === 'OPEN' ? 'OPEN' : 'CLOSED',
    }));
  } catch {
    return undefined;
  }
}
