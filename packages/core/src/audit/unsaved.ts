/**
 * Read-only sweep for work that exists only on this machine: unpushed branches,
 * dirty or untracked worktrees and stashes, detached-HEAD commits on no ref, and
 * remote branches with no PR (or only a closed-unmerged one).
 *
 * Every git call is a read (no fetch, no write, no gc). Patch-equivalent work
 * (already on the default branch under another sha) is skipped through `git cherry`.
 * A git call that fails throws {@link UnsavedScanError}: a sweep that could not look
 * never reports "nothing unsaved" (T14777 review).
 * Rows an operator has parked in `.cleo/unsaved-ignore` are hidden until they expire.
 *
 * @task T14777
 * @epic T14768
 * @packageDocumentation
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readWorktreePorcelain } from '@cleocode/worktree';
import { isLocalOnlyGitRepo } from '../git/base-ref.js';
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

/** A git call the sweep needed failed, so its result cannot be trusted (T14777). */
export class UnsavedScanError extends Error {
  readonly code = 'E_UNSAVED_SCAN_FAILED';
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'UnsavedScanError';
  }
}

interface GitRun {
  ok: boolean;
  status: number | null;
  out: string;
  err: string;
  missing: boolean;
}

function runGit(repo: string, args: readonly string[]): GitRun {
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], {
      encoding: 'utf-8',
      env: discoveryEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    }).trimEnd();
    return { ok: true, status: 0, out, err: '', missing: false };
  } catch (e) {
    const x = e as { status?: number | null; stdout?: string; stderr?: string; code?: string };
    return {
      ok: false,
      status: typeof x.status === 'number' ? x.status : null,
      out: String(x.stdout ?? '').trimEnd(),
      err: String(x.stderr ?? '').trim(),
      missing: x.code === 'ENOENT',
    };
  }
}

function scanFailure(repo: string, args: readonly string[], r: GitRun): UnsavedScanError {
  if (r.missing) {
    // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
    return new UnsavedScanError(
      'git is not on PATH, so nothing could be checked',
      'install git or fix PATH, then run cleo audit unsaved again',
    );
  }
  // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
  return new UnsavedScanError(
    'git ' + args.join(' ') + ' failed in ' + repo + (r.err ? ': ' + r.err.split('\n')[0] : ''),
    'fix the repository (or pass --repo-root inside a git repository), then run again',
  );
}

/**
 * The save command for an unpushed branch. `cleo worktree publish` takes a task id (never a
 * branch name), so it is offered only for a task branch checked out in a worktree; anything
 * else is a plain push (T14777, Axiom fixture cleo/T3892-pr).
 *
 * @param branch - The branch.
 * @param worktreePath - Where it is checked out, if anywhere.
 */
export function unpushedSaveCommand(branch: string, worktreePath: string | undefined): string {
  const task = /(?:^|[^A-Za-z0-9])(T\d{2,})(?![0-9])/.exec(branch)?.[1];
  if (worktreePath && branch !== 'main' && task)
    return 'cleo worktree publish ' + task + ' --path ' + worktreePath;
  return 'git push -u origin ' + branch;
}

/** A git read that must succeed; any failure throws {@link UnsavedScanError}. */
function git(repo: string, args: readonly string[]): string {
  const r = runGit(repo, args);
  // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
  if (!r.ok) throw scanFailure(repo, args, r);
  return r.out;
}

/**
 * A git probe whose exit 1 means "no" (a missing ref): returns null then. Any other
 * failure, including git missing, still throws.
 */
function gitProbe(repo: string, args: readonly string[]): string | null {
  const r = runGit(repo, args);
  if (r.ok) return r.out;
  if (!r.missing && r.status === 1) return null;
  // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
  throw scanFailure(repo, args, r);
}

function lines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/** The remote default branch ref (for example origin/main), or null with no remote. */
function remoteDefault(repo: string): string | null {
  const head = gitProbe(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head) {
    if (gitProbe(repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + head]) === null) {
      // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
      throw new UnsavedScanError(
        'refs/remotes/origin/HEAD points at ' + head + ', which does not exist',
        'run git remote set-head origin --auto (or git fetch --prune), then run again',
      );
    }
    return head;
  }
  for (const c of ['origin/main', 'origin/master', 'origin/development']) {
    if (gitProbe(repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + c])) return c;
  }
  return null;
}

/**
 * True when every commit of `tip` has a patch-equivalent on `upstream`. A cherry that
 * fails throws: only a successful empty answer means "nothing to save" (T14777).
 */
function patchEquivalent(repo: string, upstream: string, tip: string): boolean {
  return !lines(git(repo, ['cherry', upstream, tip])).some((l) => l.startsWith('+'));
}

/** Hours since the last fetch (FETCH_HEAD mtime), or null when the repo was never fetched. */
function hoursSinceFetch(repo: string, now: Date): number | null {
  const gitDir = gitProbe(repo, ['rev-parse', '--git-common-dir']);
  if (!gitDir) return null;
  const fetchHead = join(resolve(repo, gitDir), 'FETCH_HEAD');
  if (!existsSync(fetchHead)) return null;
  return (now.getTime() - statSync(fetchHead).mtimeMs) / 3_600_000;
}

/** Remote refs older than this many hours draw a stale-refs warning. */
export const STALE_FETCH_HOURS = 24;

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
  if (!existsSync(repoRoot)) {
    // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
    throw new UnsavedScanError(
      repoRoot + ' does not exist',
      'pass --repo-root inside a git repository',
    );
  }
  const top = runGit(repoRoot, ['rev-parse', '--show-toplevel']);
  if (!top.ok || top.out === '') {
    // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
    if (top.missing) throw scanFailure(repoRoot, ['rev-parse'], top);
    // @sync-invariant none:local-only read-only git scan; reports a failure, writes nothing synced
    throw new UnsavedScanError(
      repoRoot +
        ' is not inside a git repository' +
        (top.err ? ' (' + top.err.split('\n')[0] + ')' : ''),
      'pass --repo-root inside a git repository',
    );
  }
  const repo = top.out;
  const upstream = remoteDefault(repo);
  // T15353 AC5: without a remote there is nowhere to push, so no save command names one.
  const localOnly = isLocalOnlyGitRepo(repo);
  const thenPush = (push: string): string => (localOnly ? '' : ' && ' + push);
  const all: UnsavedRow[] = [];

  // 1. Local branches with commits no remote ref holds.
  const checkedOut = new Map<string, string>();
  // readWorktreePorcelain throws when git fails; listRegisteredWorktrees would return [],
  // silently dropping every worktree from the sweep (T14777 review nit).
  let listed: ReturnType<typeof readWorktreePorcelain>;
  try {
    listed = readWorktreePorcelain(repo);
  } catch (err) {
    throw new UnsavedScanError(
      'git worktree list failed in ' +
        repo +
        ': ' +
        (err instanceof Error ? err.message : String(err)),
      'fix the repository (git worktree list --porcelain), then run cleo audit unsaved again',
    );
  }
  const worktrees = listed
    .filter((w) => !w.bare)
    .map((w) => ({
      path: w.path,
      head: w.head ?? '',
      branch: w.branch,
      detached: w.branch === null,
    }));
  for (const w of worktrees) if (w.branch) checkedOut.set(w.branch, w.path);

  for (const b of lines(git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))) {
    const ahead = Number(git(repo, ['rev-list', '--count', b, '--not', '--remotes']));
    if (ahead === 0) continue;
    if (upstream && patchEquivalent(repo, upstream, b)) continue;
    all.push({
      kind: 'unpushed-branch',
      ref: b,
      detail: ahead + ' commit(s) on no remote',
      save: localOnly
        ? 'git -C ' + repo + ' bundle create <file on another disk> ' + b
        : unpushedSaveCommand(b, checkedOut.get(b)),
      repo,
    });
  }

  // 2. Dirty or untracked files per worktree, and detached commits on no ref.
  for (const w of worktrees) {
    // A worktree whose folder is gone (prunable) can still hold commits on no ref: its
    // detached HEAD is checked below from the main repository (T14777).
    const present = existsSync(w.path);
    const status = present ? lines(git(w.path, ['status', '--porcelain'])) : [];
    if (status.length > 0) {
      const untracked = status.filter((s) => s.startsWith('??')).length;
      all.push({
        kind: 'dirty-worktree',
        ref: w.path,
        detail: status.length - untracked + ' modified, ' + untracked + ' untracked',
        // A detached worktree has no branch to push: create one first (T14777).
        save: w.detached
          ? 'git -C ' +
            w.path +
            ' switch -c rescue/wip-' +
            w.head.slice(0, 7) +
            ' && git -C ' +
            w.path +
            ' add -A && git -C ' +
            w.path +
            ' commit -m "wip"' +
            thenPush('git -C ' + w.path + ' push -u origin rescue/wip-' + w.head.slice(0, 7))
          : 'git -C ' +
            w.path +
            ' add -A && git -C ' +
            w.path +
            ' commit -m "wip"' +
            thenPush('git -C ' + w.path + ' push -u origin HEAD'),
        repo,
      });
    }
    if (w.detached && w.head) {
      const orphan = Number(
        git(repo, ['rev-list', '--count', w.head, '--not', '--branches', '--remotes', '--tags']),
      );
      if (orphan > 0 && !(upstream && patchEquivalent(repo, upstream, w.head))) {
        all.push({
          kind: 'detached-commits',
          ref: w.head.slice(0, 12),
          detail:
            orphan +
            ' commit(s) on no branch (' +
            w.path +
            (present ? ')' : ', worktree folder missing; git worktree prune would drop them)'),
          save:
            'git branch rescue/' +
            w.head.slice(0, 7) +
            ' ' +
            w.head +
            thenPush('git push -u origin rescue/' + w.head.slice(0, 7)),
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
        thenPush('git push -u origin HEAD'),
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
  const since = upstream ? hoursSinceFetch(repo, now) : null;
  if (upstream && (since === null || since > STALE_FETCH_HOURS)) {
    warnings.push(
      'remote refs ' +
        (since === null
          ? 'were never fetched'
          : 'were last fetched ' + Math.round(since) + 'h ago') +
        ': a branch deleted on origin still looks pushed. Run git fetch --prune (or --fetch) first.',
    );
  }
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

/**
 * Write a report (or several) as the snapshot file the Dev HQ snapshot reads.
 *
 * @param path - The snapshot file.
 * @param reports - The projects that were swept.
 * @param errors - The projects that could not be swept (an `--all-projects` run that
 *   partly failed). They are written under `errors` so a reader never takes the
 *   snapshot for a complete sweep; the key is absent when every project succeeded.
 */
export function writeUnsavedSnapshot(
  path: string,
  reports: readonly UnsavedReport[],
  errors: readonly UnsavedProjectError[] = [],
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      {
        schema: 'cleo.unsaved.v1',
        generatedAt: new Date().toISOString(),
        reports,
        ...(errors.length > 0 ? { errors } : {}),
      },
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
    // Every page, not the newest N: a repo with more PRs than one page reported false
    // remote-no-pr rows (T14777 review).
    const out = execFileSync(
      'gh',
      [
        'api',
        '--paginate',
        'repos/{owner}/{repo}/pulls?state=all&per_page=100',
        '--jq',
        '.[] | [.head.ref, (if .merged_at != null then "MERGED" elif .state == "open" then "OPEN" else "CLOSED" end)] | @tsv',
      ],
      {
        cwd: repo,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 60_000,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return parseGhPrTsv(out);
  } catch {
    return undefined;
  }
}

/**
 * Parse the tab-separated `head<TAB>STATE` lines {@link lookupPrsWithGh} reads.
 *
 * @param out - gh api output.
 * @returns One PR per line.
 */
export function parseGhPrTsv(out: string): UnsavedPr[] {
  return lines(out.trimEnd()).map((l) => {
    const [head, state] = l.split('\t');
    return {
      headRefName: head ?? '',
      state: state === 'MERGED' ? 'MERGED' : state === 'OPEN' ? 'OPEN' : 'CLOSED',
    };
  });
}

// Pure formatter lives in its own module so renderers stay off the git/fs graph (gate 39).
export { formatUnsavedHuman } from './unsaved-format.js';

/** One project whose sweep failed (T14777 review nit: --all-projects keeps the others). */
export interface UnsavedProjectError {
  repo: string;
  message: string;
  fix: string;
}

/**
 * Sweep several projects, keeping every report that succeeded and collecting the
 * failures, so one failing project does not abort an --all-projects sweep.
 *
 * @param roots - Project roots.
 * @param sweep - Sweeps one root; defaults to {@link scanUnsaved} with its PR lookup.
 */
export function sweepUnsavedProjects(
  roots: readonly string[],
  sweep: (root: string) => UnsavedReport,
): { reports: UnsavedReport[]; errors: UnsavedProjectError[] } {
  const reports: UnsavedReport[] = [];
  const errors: UnsavedProjectError[] = [];
  for (const root of roots) {
    try {
      reports.push(sweep(root));
    } catch (err) {
      if (!(err instanceof UnsavedScanError)) throw err;
      errors.push({ repo: root, message: err.message, fix: err.fix });
    }
  }
  return { reports, errors };
}
