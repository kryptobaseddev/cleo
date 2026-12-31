/**
 * Git tracking of `.cleo/` runtime files (T14549 · ADR-013 §9 · T5158).
 *
 * A project whose git repository tracks `.cleo/cleo.db` (or any other runtime
 * file) corrupts its store on `git checkout` / `git pull`: git replaces the
 * main database file while its `-wal` sidecar stays behind, and SQLite then
 * replays a WAL that belongs to a different database. This module detects
 * such tracking, untracks it losslessly, and finds the commits that added it.
 *
 * The set of runtime files is NOT a second list: it is the EXPLICIT DENY
 * block of the shipped `.cleo/.gitignore` template ({@link getGitignoreContent}),
 * the same rules that keep the files out of git in the first place. The
 * tracked identity files (`project.json`, `project-id`, ADR-094/096) are never
 * runtime files.
 *
 * @task T14549
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult } from '@cleocode/contracts/scaffold-diagnostics';
import { execGitSync, PORTABLE_PROJECT_ID_FILE, PROJECT_MANIFEST_FILE } from '@cleocode/paths';
import { discoveryEnv } from '../git/work-tree.js';
import { ensureGitignore, getGitignoreContent } from '../scaffold/ensure-config.js';

/** Identity files inside `.cleo/` that stay tracked (ADR-094, ADR-096). */
const TRACKED_IDENTITY_FILES: ReadonlySet<string> = new Set([
  PROJECT_MANIFEST_FILE,
  PORTABLE_PROJECT_ID_FILE,
]);

/** The command `cleo doctor --fix` prints after untracking runtime files. */
export const UNTRACK_RUNTIME_COMMIT_COMMAND =
  'git commit -m "chore: stop tracking .cleo runtime files (ADR-013 §9)"';

/**
 * The runtime-file patterns: every rule of the EXPLICIT DENY block of a
 * `.cleo/.gitignore` (gitignore syntax, relative to `.cleo/`).
 *
 * @param gitignoreContent - The `.cleo/.gitignore` text. @defaultValue the shipped template
 * @returns The deny patterns in file order; empty when the block is absent.
 * @task T14549
 */
export function runtimeDenyPatterns(gitignoreContent: string = getGitignoreContent()): string[] {
  const patterns: string[] = [];
  let inDeny = false;
  for (const raw of gitignoreContent.split('\n')) {
    const line = raw.trim();
    if (/explicit deny/i.test(line)) {
      inDeny = true;
      continue;
    }
    if (!inDeny || line === '' || line.startsWith('#') || line.startsWith('!')) continue;
    patterns.push(line);
  }
  return patterns;
}

/** Translate one gitignore glob segment (`*`, `?`) into an anchored regex source. */
function globSource(glob: string): string {
  return glob
    .split('')
    .map((ch) =>
      ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
}

/** Compile gitignore deny patterns into a predicate over `.cleo/`-relative paths. */
function compileDenyPatterns(patterns: readonly string[]): (rel: string) => boolean {
  const regexes = patterns.map((pattern) => {
    const dirOnly = pattern.endsWith('/');
    const body = dirOnly ? pattern.slice(0, -1) : pattern;
    // A pattern with an inner slash is anchored to `.cleo/`; one without
    // matches a path segment at any depth (gitignore semantics).
    const anchored = body.includes('/');
    const core = globSource(body.replace(/^\//, ''));
    const prefix = anchored ? '^' : '(^|/)';
    // A directory pattern matches only paths beneath it; a plain pattern
    // matches the entry itself or anything beneath a directory of that name.
    const suffix = dirOnly ? '/' : '(/|$)';
    return new RegExp(`${prefix}${core}${suffix}`);
  });
  return (rel) => regexes.some((re) => re.test(rel));
}

/**
 * Whether `path` (relative to the project root, e.g. `.cleo/cleo.db`) is a
 * `.cleo/` runtime file: under `.cleo/`, matched by a deny pattern, and not a
 * tracked identity file.
 *
 * @param path - Project-relative path with forward slashes.
 * @param patterns - Deny patterns. @defaultValue {@link runtimeDenyPatterns}()
 * @returns `true` for a runtime file git must never track.
 * @task T14549
 */
export function isCleoRuntimePath(
  path: string,
  patterns: readonly string[] = runtimeDenyPatterns(),
): boolean {
  if (!path.startsWith('.cleo/')) return false;
  const rel = path.slice('.cleo/'.length);
  if (TRACKED_IDENTITY_FILES.has(rel)) return false;
  return compileDenyPatterns(patterns)(rel);
}

/**
 * Whether a project-relative path is a SQLite store file or sidecar
 * (`*.db`, `*.db-wal`, `*.db-shm`, `*.db-journal`), the files whose tracking
 * corrupts the store on checkout.
 *
 * @param path - Project-relative path.
 * @returns `true` for a SQLite database file or sidecar.
 * @task T14549
 */
export function isSqliteStorePath(path: string): boolean {
  return /\.db(-wal|-shm|-journal)?$/.test(path);
}

/** Outcome of one git call. */
type GitRun = { ok: true; out: string } | { ok: false; error: string };

/** Run git in `cwd` with no ambient repo variables. Never throws. */
function runGit(cwd: string, args: readonly string[]): GitRun {
  try {
    // execGitSync: the `rm --cached` write gets SIGTERM before SIGKILL on timeout (T14676).
    const out = execGitSync(['-c', 'core.quotePath=false', ...args], {
      cwd,
      encoding: 'utf-8',
      env: discoveryEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, out };
  } catch (err) {
    const stderr =
      err instanceof Error && 'stderr' in err && typeof err.stderr === 'string' ? err.stderr : '';
    const first = (stderr.trim() || (err instanceof Error ? err.message : String(err))).split(
      '\n',
    )[0];
    return { ok: false, error: first ?? 'git failed' };
  }
}

/**
 * Outcome of reading git for the runtime checks: no repository, a read that
 * failed inside a real repository (coverage missing, never a clean result),
 * or the value read.
 *
 * @typeParam T - The value read on success.
 * @task T14549
 */
export type RuntimeGitScan<T> =
  | { state: 'not-git' }
  | { state: 'incomplete'; error: string }
  | { state: 'ok'; value: T };

/**
 * Classify a failed git read. Only git's own verdict counts as "no
 * repository": `rev-parse` failing with `not a git repository`, or reporting
 * that `cwd` is not inside a work tree. Any other failure (an invalid config,
 * a corrupt index, a missing git binary) is `incomplete`: coverage is
 * missing, never a clean result.
 */
function failedScan<T>(cwd: string, error: string): RuntimeGitScan<T> {
  const probe = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (probe.ok) {
    return probe.out.trim() === 'true' ? { state: 'incomplete', error } : { state: 'not-git' };
  }
  return /not a git repository/i.test(probe.error)
    ? { state: 'not-git' }
    : { state: 'incomplete', error: probe.error || error };
}

/**
 * The `.cleo/` runtime files the project's git index tracks. One
 * `git ls-files` call, cheap enough for init, upgrade and session start.
 *
 * @param projectRoot - Project root (the directory holding `.cleo/`).
 * @returns The tracked runtime paths relative to `projectRoot`, `not-git`
 *   outside a work tree, or `incomplete` when git failed inside one.
 * @task T14549
 */
export function scanTrackedCleoRuntimeFiles(projectRoot: string): RuntimeGitScan<string[]> {
  const r = runGit(projectRoot, ['ls-files', '-z', '--', '.cleo']);
  if (!r.ok) return failedScan(projectRoot, r.error);
  const patterns = runtimeDenyPatterns();
  return {
    state: 'ok',
    value: r.out.split('\0').filter((path) => path !== '' && isCleoRuntimePath(path, patterns)),
  };
}

/**
 * The `.cleo/` runtime files the project's git index tracks, for the cheap
 * advisory callers (init, upgrade, session start).
 *
 * @param projectRoot - Project root (the directory holding `.cleo/`).
 * @returns Tracked runtime paths relative to `projectRoot`, or `null` when
 *   git could not be read (no repository, or a failed read; `cleo doctor`
 *   reports the difference).
 * @task T14549
 */
export function listTrackedCleoRuntimeFiles(projectRoot: string): string[] | null {
  const scan = scanTrackedCleoRuntimeFiles(projectRoot);
  return scan.state === 'ok' ? scan.value : null;
}

/** `info` result for a check whose git read failed inside a real repository. */
function incompleteResult(id: string, what: string, error: string): CheckResult {
  return {
    id,
    category: 'configuration',
    status: 'info',
    message:
      `Check incomplete: git could not read ${what} (${error}); this is not proof that no ` +
      '.cleo runtime file is tracked',
    details: { incomplete: true, error },
    fix: null,
  };
}

/**
 * One-line warning for init, upgrade and session start when git tracks
 * `.cleo/` runtime files, or `null` when it does not (or git is absent).
 *
 * @param projectRoot - Project root.
 * @returns The warning text, naming the files and the fix.
 * @task T14549
 */
export function trackedCleoRuntimeWarning(projectRoot: string): string | null {
  const tracked = listTrackedCleoRuntimeFiles(projectRoot);
  if (!tracked || tracked.length === 0) return null;
  return (
    `git tracks ${tracked.length} .cleo runtime file(s) (${tracked.join(', ')}); a checkout or ` +
    'pull overwrites them, and for the SQLite store that replaces the live database while ' +
    'its WAL stays behind (ADR-013 §9). Fix: cleo doctor --fix (untracks them with git rm ' +
    '--cached; files stay on disk)'
  );
}

/** A line that keeps all of `.cleo/` out of git: `.cleo`, `.cleo/`, `/.cleo/*` and the like. */
const CLEO_DIR_RULE = /^\/?\.cleo\/?\*{0,2}$/;

/**
 * Whether a `.gitignore` line keeps all of `.cleo/` out of git (T16780).
 *
 * @param line - One line of an ignore file.
 */
export function isCleoDirRule(line: string): boolean {
  return CLEO_DIR_RULE.test(line.trim());
}

/** What must never be one `git add` away from a commit: the store, its backups and blobs. */
const STORE_PROBES = ['.cleo/cleo.db', '.cleo/backups/any', '.cleo/blobs/any'] as const;

/**
 * Ask git which of {@link STORE_PROBES} no ignore rule covers (T16780).
 *
 * @returns The uncovered paths and the ignore file that covers the store, or `null` outside git.
 */
function probeStore(projectRoot: string): { uncovered: string[]; rule: string | null } | null {
  const uncovered: string[] = [];
  let rule: string | null = null;
  for (const path of STORE_PROBES) {
    const run = runGit(projectRoot, ['check-ignore', '--no-index', '-v', path]);
    const answer = run.ok ? (run.out.split('\t')[0]?.trim() ?? '') : '';
    if (answer === '' || answer.split(':')[2]?.startsWith('!')) uncovered.push(path);
    else rule ??= answer;
  }
  if (
    uncovered.length === STORE_PROBES.length &&
    !runGit(projectRoot, ['rev-parse', '--is-inside-work-tree']).ok
  )
    return null;
  return { uncovered, rule };
}

/**
 * The project's own rule that keeps `.cleo/` out of git, or `null` (T16780). That rule is the
 * setting: CLEO leaves it alone and writes no allow rules beside it. It counts only when git
 * confirms that the store, its backups and blobs are ignored. A rule in `.cleo/.gitignore`, which
 * CLEO manages, is not one.
 *
 * @param projectRoot - Project root.
 * @returns Where the rule stands, such as `.gitignore:3:.cleo/`.
 * @task T16780
 */
export function ownCleoIgnoreRule(projectRoot: string): string | null {
  const probe = probeStore(projectRoot);
  if (probe && probe.uncovered.length > 0) return null;
  const file = join(projectRoot, '.gitignore');
  if (existsSync(file)) {
    // Under `/.cleo/*` git names the rule of `.cleo/.gitignore`, which lies deeper, so look for
    // the line itself. The last one decides, as in git.
    const lines = readFileSync(file, 'utf-8').split('\n');
    const at = lines.findLastIndex((line) => isCleoDirRule(line.trim().replace(/^!/, '')));
    if (at >= 0 && !lines[at]?.trim().startsWith('!'))
      return `.gitignore:${at + 1}:${lines[at]?.trim()}`;
  }
  const rule = probe?.rule ?? null;
  return rule?.split(':')[0]?.endsWith('.cleo/.gitignore') ? null : rule;
}

/**
 * What a project with {@link ownCleoIgnoreRule} is told, once per command (T16780).
 *
 * @param projectRoot - Project root.
 * @param rule - Where the rule stands.
 * @returns The text, and whether git shows files of `.cleo/` in spite of the rule.
 */
export function ownCleoIgnoreNotice(
  projectRoot: string,
  rule: string,
): { text: string; shown: boolean } {
  const others = runGit(projectRoot, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '--',
    '.cleo/',
  ]);
  const files = others.ok ? others.out.split('\n').filter((line) => line !== '') : [];
  if (files.length > 0) {
    const named = files.slice(0, 3).join(', ');
    const more = files.length > 3 ? ` and ${files.length - 3} more` : '';
    return {
      shown: true,
      text:
        `The project has its own rule for .cleo/ (${rule}), but one git add would still take ` +
        `${named}${more}: the allow lines in .cleo/.gitignore win over a rule like \`/.cleo/*\`. ` +
        'To hide all of them, write `/.cleo/` in its place. CLEO leaves both files as they are.',
    };
  }
  return {
    shown: false,
    text:
      `The project keeps .cleo/ out of git (${rule}), and CLEO leaves that rule as it is. A ` +
      'tracked .cleo/project-id would give every clone the same project identity. To track the ' +
      'CLEO files, run: cleo upgrade --track-cleo-files',
  };
}

/**
 * A warning when git would take the store, its backups or blobs, or `null` (T16780).
 *
 * @param projectRoot - Project root.
 * @task T16780
 */
export function uncoveredStoreWarning(projectRoot: string): string | null {
  const uncovered = probeStore(projectRoot)?.uncovered ?? [];
  if (uncovered.length === 0) return null;
  const paths = uncovered.map((path) => path.replace(/\/any$/, '/')).join(', ');
  return (
    `No ignore rule covers ${paths}, so one git add would publish the CLEO store. Look for a line ` +
    'that starts with "!" in .cleo/.gitignore and .gitignore, remove it, then run: cleo doctor --fix'
  );
}

/**
 * Write `.cleo/.gitignore` when the store lies in a git checkout and no rule covers it (T16780):
 * one `git add` would stage the database, its backups and blobs.
 *
 * @param projectRoot - Project root.
 * @returns What was done or is still open; `null` when the store was covered or this is no checkout.
 * @task T16780
 */
export async function coverUnprotectedStore(projectRoot: string): Promise<string | null> {
  if (uncoveredStoreWarning(projectRoot) === null) return null;
  await ensureGitignore(projectRoot, { checkoutOnly: true });
  return (
    uncoveredStoreWarning(projectRoot) ??
    'No rule kept the CLEO store out of git, so CLEO wrote .cleo/.gitignore. It keeps databases, backups and logs out.'
  );
}

/**
 * Doctor check: git must track no `.cleo/` runtime file (T14549 AC1).
 *
 * @param projectRoot - Project root.
 * @returns `failed` for a tracked SQLite store file, `warning` for other runtime
 *   files, `info` outside git or when git could not be read, else `passed`.
 * @task T14549
 */
export function checkTrackedCleoRuntime(projectRoot: string): CheckResult {
  const scan = scanTrackedCleoRuntimeFiles(projectRoot);
  if (scan.state === 'incomplete') {
    return incompleteResult('tracked_cleo_runtime', 'the index', scan.error);
  }
  if (scan.state === 'not-git') {
    return {
      id: 'tracked_cleo_runtime',
      category: 'configuration',
      status: 'info',
      message: 'Not a git repository (skipping tracked .cleo runtime file check)',
      details: {},
      fix: null,
    };
  }
  const tracked = scan.value;
  if (tracked.length > 0) {
    const sqlite = tracked.filter(isSqliteStorePath);
    const other = tracked.filter((path) => !isSqliteStorePath(path));
    // SQLite store files and sidecars corrupt the store on checkout; other
    // runtime files (config, logs, metrics) lose local state but cannot
    // desynchronize a WAL, so they warn.
    const parts: string[] = [];
    if (sqlite.length > 0) {
      parts.push(
        `git tracks ${sqlite.length} .cleo SQLite store file(s): ${sqlite.join(', ')}. A ` +
          'checkout or pull can replace the live database while its WAL stays behind and ' +
          'corrupt the store (ADR-013 §9, T5158)',
      );
    }
    if (other.length > 0) {
      parts.push(
        `git tracks ${other.length} other .cleo runtime file(s): ${other.join(', ')}. A ` +
          'checkout or pull overwrites this local runtime state',
      );
    }
    return {
      id: 'tracked_cleo_runtime',
      category: 'configuration',
      status: sqlite.length > 0 ? 'failed' : 'warning',
      message: parts.join('. '),
      details: { tracked, sqlite, other },
      fix: 'cleo doctor --fix',
    };
  }
  return {
    id: 'tracked_cleo_runtime',
    category: 'configuration',
    status: 'passed',
    message: 'git tracks no .cleo runtime file',
    details: {},
    fix: null,
  };
}

/** Outcome of {@link untrackCleoRuntimeFiles}. */
export interface UntrackCleoRuntimeResult {
  /** `fixed` when paths were untracked, `skipped` when none were tracked, `failed` on a git error. */
  action: 'fixed' | 'skipped' | 'failed';
  /** Paths removed from the index (working files untouched). */
  untracked: string[];
  /** The commit the owner makes to record the untracking, or `null` when nothing changed. */
  commitCommand: string | null;
  /** Human-readable summary. */
  message: string;
}

/**
 * Untrack every `.cleo/` runtime file with `git rm --cached` only (T14549
 * AC2): working files stay byte-identical, `.cleo/.gitignore` is refreshed
 * from the template, and nothing is committed. Idempotent: a second run
 * finds nothing tracked and skips.
 *
 * @param projectRoot - Project root.
 * @returns What was untracked and the commit to make.
 * @task T14549
 */
export async function untrackCleoRuntimeFiles(
  projectRoot: string,
): Promise<UntrackCleoRuntimeResult> {
  const scan = scanTrackedCleoRuntimeFiles(projectRoot);
  if (scan.state === 'incomplete') {
    return {
      action: 'failed',
      untracked: [],
      commitCommand: null,
      message: `git could not read the index (${scan.error}); nothing was untracked`,
    };
  }
  const tracked = scan.state === 'ok' ? scan.value : [];
  if (tracked.length === 0) {
    return {
      action: 'skipped',
      untracked: [],
      commitCommand: null,
      message: 'git tracks no .cleo runtime file',
    };
  }
  // The deny rules must be in place before untracking, or the next
  // `git add -A` stages the files again.
  await ensureGitignore(projectRoot, { checkoutOnly: true });
  // Batched to stay under the argument-length limit on large backup trees.
  for (let i = 0; i < tracked.length; i += 500) {
    const batch = tracked.slice(i, i + 500);
    const removed = runGit(projectRoot, [
      'rm',
      '--cached',
      '-q',
      '--ignore-unmatch',
      '--',
      ...batch,
    ]);
    if (!removed.ok) {
      return {
        action: 'failed',
        untracked: tracked.slice(0, i),
        commitCommand: i > 0 ? UNTRACK_RUNTIME_COMMIT_COMMAND : null,
        message: `git rm --cached failed (${removed.error}) for: ${batch.join(', ')}`,
      };
    }
  }
  return {
    action: 'fixed',
    untracked: tracked,
    commitCommand: UNTRACK_RUNTIME_COMMIT_COMMAND,
    message:
      `untracked ${tracked.length} .cleo runtime file(s) with git rm --cached (files kept on ` +
      `disk): ${tracked.join(', ')}. Commit it: ${UNTRACK_RUNTIME_COMMIT_COMMAND}. Each ` +
      'other clone runs cleo backup add before pulling that commit: a pull deletes a removed ' +
      'file whose local copy still matches the old commit',
  };
}

/** One commit that added a `.cleo/` runtime file. */
export interface RuntimeFileAddition {
  /** Full commit sha. */
  sha: string;
  /** Committer date (YYYY-MM-DD). */
  date: string;
  /** Commit subject. */
  subject: string;
  /** Runtime paths that commit added, relative to the project root. */
  paths: string[];
}

/**
 * Git pathspecs that match exactly the `.cleo/` runtime paths: for each deny
 * pattern, the entry itself and anything beneath a directory of that name
 * (gitignore semantics), never the tracked identity files. The managed
 * pre-commit hook embeds this list (a test keeps the two equal), so git, not
 * the shell, matches staged names: no quoting, space or newline in a name can
 * slip past it.
 *
 * @param patterns - Deny patterns. @defaultValue {@link runtimeDenyPatterns}()
 * @returns Pathspecs relative to the project root.
 * @task T14549
 */
export function runtimePathspecs(patterns: readonly string[] = runtimeDenyPatterns()): string[] {
  const specs = patterns.flatMap((pattern) => {
    const dirOnly = pattern.endsWith('/');
    const body = (dirOnly ? pattern.slice(0, -1) : pattern).replace(/^\//, '');
    const base = body.includes('/') ? `.cleo/${body}` : `.cleo/**/${body}`;
    return dirOnly ? [`:(glob)${base}/**`] : [`:(glob)${base}`, `:(glob)${base}/**`];
  });
  const identity = [...TRACKED_IDENTITY_FILES].map((name) => `:(exclude,literal).cleo/${name}`);
  return [...specs, ...identity];
}

/**
 * Commits on ANY ref (branches, tags, remotes, stash) that added a `.cleo/`
 * runtime file (T14549 AC6). One `git log --all --diff-filter=A` restricted to
 * the runtime pathspecs. History is reported, never rewritten.
 *
 * @param projectRoot - Project root.
 * @returns The additions, newest first; `not-git` outside a work tree, or
 *   `incomplete` when git failed inside one.
 * @task T14549
 */
export function findRuntimeFileAdditions(
  projectRoot: string,
): RuntimeGitScan<RuntimeFileAddition[]> {
  const patterns = runtimeDenyPatterns();
  const r = runGit(projectRoot, [
    'log',
    '--all',
    '--diff-filter=A',
    '--relative',
    '--name-only',
    '-z',
    '--format=%x01%H%x09%cs%x09%s',
    '--',
    ...runtimePathspecs(patterns),
  ]);
  if (!r.ok) return failedScan(projectRoot, r.error);
  const additions: RuntimeFileAddition[] = [];
  for (const record of r.out.split('\x01')) {
    if (record.trim() === '') continue;
    const [header = '', ...rest] = record.split('\n');
    const [sha = '', date = '', subject = ''] = header.split('\t');
    const paths = rest
      .join('\n')
      .split('\0')
      .map((p) => p.trim())
      .filter((p) => p !== '' && isCleoRuntimePath(p, patterns));
    if (sha && paths.length > 0) additions.push({ sha, date, subject, paths });
  }
  return { state: 'ok', value: additions };
}

/**
 * Doctor check: git history holds no commit that added a `.cleo/` runtime
 * file. Such a commit is a likely cause of store corruption: checking it out
 * (or any later commit still tracking the file) swaps the live database.
 *
 * @param projectRoot - Project root.
 * @returns `warning` naming the commits, `info` outside git or when git could
 *   not be read, else `passed`.
 * @task T14549
 */
export function checkRuntimeFileHistory(projectRoot: string): CheckResult {
  const scan = findRuntimeFileAdditions(projectRoot);
  if (scan.state === 'incomplete') {
    return incompleteResult('cleo_runtime_history', 'the history', scan.error);
  }
  if (scan.state === 'not-git') {
    return {
      id: 'cleo_runtime_history',
      category: 'configuration',
      status: 'info',
      message: 'Not a git repository (skipping .cleo runtime history check)',
      details: {},
      fix: null,
    };
  }
  const additions = scan.value;
  if (additions.length > 0) {
    const shown = additions
      .slice(0, 5)
      .map((a) => `${a.sha.slice(0, 12)} ${a.date} (${a.paths.join(', ')})`)
      .join('; ');
    return {
      id: 'cleo_runtime_history',
      category: 'configuration',
      status: 'warning',
      message:
        `git history (all refs) has ${additions.length} commit(s) that added .cleo runtime files: ${shown}` +
        `${additions.length > 5 ? '; …' : ''}. A likely cause of store corruption: checking out ` +
        'such a commit replaces the live database while its WAL stays behind. History is ' +
        'reported, not rewritten',
      details: { additions },
      fix: null,
    };
  }
  return {
    id: 'cleo_runtime_history',
    category: 'configuration',
    status: 'passed',
    message: 'No commit on any ref added a .cleo runtime file',
    details: {},
    fix: null,
  };
}
