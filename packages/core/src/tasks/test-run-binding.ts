/**
 * Binding a targeted `test-run:` report to the change it claims to test
 * (T12965).
 *
 * What a bound atom guarantees, exactly:
 *  1. **Freshness.** The report's own run time (vitest `startTime`, Playwright
 *     `stats.startTime`, else the file's mtime) is not older than any of:
 *     - the committer time of HEAD and of every commit the branch adds over
 *       origin's default branch — unless the commits made after the run only
 *       recorded what was on disk when it ran: HEAD as of the run is in HEAD's
 *       reflog (that of the linked worktree holding the report, when it is
 *       not the bound checkout; T13579), and no path that differs between that commit and the working
 *       tree was modified, deleted or moved after the run (edit, run the
 *       tests, commit, then verify). Any other commit after the run is
 *       refused — a rebase onto a newer base included, since it rewrites the
 *       files it brings in — so bind the report before committing, or re-run.
 *       One exception (T13784, `test-run:` only): on the default branch, when
 *       HEAD is on origin's default branch and HEAD as of the run is its
 *       ancestor, the commits after the run are main moving on, not the
 *       change; the atom records HEAD as of the run (`runHeadSha`), and the
 *       post-merge stand-in refuses it when those commits touched the
 *       change's files or the test files it ran;
 *     - the newest working-tree modification of any path the branch changed
 *       against origin's default branch (committed, uncommitted or untracked;
 *       the report itself excluded) — or, with no origin to diff against, any
 *       uncommitted tracked edit — except a path that a checkout or merge
 *       after the run rewrote with identical bytes (HEAD moved and the file
 *       equals its blob at both HEADs; T13567, T13569). A bare touch still
 *       stales: without a run-time fingerprint it looks like a revert;
 *     - for each uncommitted deletion (a rename's old path included, since a
 *       move keeps the file's own mtime), the modification time of the
 *       nearest existing directory it was removed from.
 *     Commit times, reflog times and mtimes are recorded facts, not proof of
 *     content: this refuses stale reports, it does not attest that the report
 *     is honest.
 *  2. **Relevance.** When the change touches workspace packages only, the
 *     report covers a test file of every affected package that has one —
 *     each directly changed package and each package that depends on one,
 *     the set `tool:test-affected` runs. An affected package with no test
 *     file (tracked, or added by the change) cannot be covered and is
 *     recorded in `untestedPackages`, as `tool:test-affected` records a
 *     dependent with no test project; when no affected package has a test
 *     file, the report is refused. A test file covers its package when one
 *     of its tests passed (a file a `-t` filter skipped entirely covers
 *     nothing); one such file is enough: a targeted report speaks for the
 *     packages it ran, not for every file in them — merged CI does that. A
 *     workspace-wide change (a path outside every package, such as a root
 *     config or the lockfile) is refused outright: only a full-suite run
 *     speaks for it, and a report cannot show that it ran the whole suite
 *     (test configs exclude tracked test files, so per-package file counts
 *     prove nothing) — `tool:test` runs it. A path outside every package
 *     in a top-level directory with test files (a `tooling/` beside the
 *     workspace) is not workspace-wide: the report must pass every test file
 *     outside the packages under that top-level directory (T13754). A
 *     report with no passed test at all is refused before any of this.
 *     A standalone project (no workspace declared, T13403) is one package,
 *     its root: a change inside the root is that package's, never
 *     workspace-wide, and since that package is the whole project the report
 *     must also have passed every test file the change adds or edits.
 *     Docs-only changes, and checkouts with no origin to diff against, are
 *     not judged. The `test-run:` reports of one evidence write are judged
 *     together: a vitest report and a Playwright report (`playwrightTestRun` in test-report-counts.ts)
 *     cover a change's unit and e2e files between them (T14031). A migration
 *     dry-run receipt speaks only for a change to migration artifacts and must
 *     name every changed `.sql` migration with the sha256 of the bytes it ran
 *     ({@link migrationReceiptCoversChange}, T14927).
 *  3. **Identity.** HEAD and the tool cache's tree hash (T12958) at verify time are
 *     recorded, and `cleo complete` refuses the atom once that tree moved
 *     (unless merged CI or a full run carries the gate).
 *
 * It does NOT prove the report was produced by this tree's code: a report is
 * a file the caller supplies. Merged CI (`ci:<pr>`) or `tool:test` are the
 * evidence that does.
 *
 * @task T12965
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { EvidenceAtom } from '@cleocode/contracts';
import { boundedExecOptions, execQuerySync } from '@cleocode/paths';
import { discoveryEnv } from '../git/work-tree.js';
import { TARGETED_RUN_COVERAGE } from '../release/ci-evidence.js';
import {
  cleoConfigSchemaFor,
  defaultBranchMergeBase,
  dependentsClosure,
  deriveAffectedPackages,
  inPackageDir,
  listWorkspacePackages,
  originDefaultMergeBase,
  type ScopedChangedPaths,
  scopedChangedPaths,
  TEST_FILE,
  typecheckOnlyPackages,
  type WorkspacePackage,
} from './affected-packages.js';
import type { ManifestScoper } from './manifest-scope.js';
import { MIGRATION_DRY_RUN_KIND, readTestReport } from './test-report-counts.js';

/** The parts of a vitest (or jest) JSON report the binding reads. */
export interface TestRunReport {
  /** Epoch milliseconds the run started. */
  startTime?: number;
  /**
   * Per-file results: `name` is the test file path, `assertionResults` its
   * tests (`passed`, `failed`, `skipped`/`pending`, `todo`). A file's own
   * `status` says nothing about whether any test ran: vitest reports a file
   * whose every test a `-t` filter skipped as `passed`.
   */
  testResults?: Array<{
    status?: string;
    name?: string;
    assertionResults?: Array<{ status?: string }>;
  }>;
  /**
   * Set only on a migration dry-run receipt (T14927): the migrations it
   * applied, each with the sha256 of the bytes it ran. Such a report is judged
   * by {@link migrationReceiptCoversChange}, never by test-file coverage.
   */
  migrations?: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
  /**
   * `migration-dry-run` on a receipt `migrationDryRunTestRun` validated
   * (T14927); the only report that takes the migration route.
   */
  kind?: string;
}

/**
 * A receipt's migrations when the report is a validated migration dry-run
 * receipt (T14927), a refusal when it carries migrations it may not or in a
 * shape it may not, and null for an ordinary test report. Never throws on
 * malformed input.
 */
function receiptMigrations(
  report: TestRunReport,
): ReadonlyArray<{ readonly path: string; readonly sha256: string }> | string | null {
  const { kind, migrations } = report as { kind?: unknown; migrations?: unknown };
  if (kind !== MIGRATION_DRY_RUN_KIND)
    return migrations === undefined
      ? null
      : `The test-run report carries "migrations" but is not a migration dry-run receipt (its "kind" is not "${MIGRATION_DRY_RUN_KIND}"), so it cannot speak for migrations.`;
  const valid =
    Array.isArray(migrations) &&
    migrations.length > 0 &&
    migrations.every(
      (m: unknown) =>
        typeof m === 'object' &&
        m !== null &&
        typeof (m as { path?: unknown }).path === 'string' &&
        (m as { path: string }).path.trim() !== '' &&
        typeof (m as { sha256?: unknown }).sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test((m as { sha256: string }).sha256),
    );
  return valid
    ? (migrations as ReadonlyArray<{ readonly path: string; readonly sha256: string }>)
    : 'The migration dry-run receipt\'s "migrations" must be a non-empty array of {"path":"<file>","sha256":"<hex sha256>"}.';
}

/**
 * Most test files a `test-run:` atom lists; `testFileCount` keeps the true
 * total when a full-suite report covers more.
 */
export const TEST_RUN_MAX_RECORDED_FILES = 200;

/** Mtime slack for filesystems with coarse timestamps (ms). */
const MTIME_SLACK_MS = 1000;

/** Most branch commits whose committer time is read. */
const MAX_CHANGE_COMMITS = 1000;

/** Most HEAD reflog entries read to find HEAD as of the run. */
const MAX_REFLOG_ENTRIES = 1000;

/**
 * The report's test files that ran at least one passing test, relative to
 * `root` where they lie inside it, slash-separated, sorted and unique. A file
 * whose every test was skipped, filtered out (`-t`) or todo covers nothing,
 * and neither does a file that lists no `assertionResults` (T12965 review).
 *
 * @param report - Parsed report.
 * @param root - Execution root.
 * @returns The covered test files.
 * @task T12965
 */
export function coveredTestFiles(report: TestRunReport, root: string): string[] {
  if (!Array.isArray(report.testResults)) return [];
  const inside = (rel: string): boolean => !rel.startsWith('..') && !isAbsolute(rel);
  const files = report.testResults.flatMap((tr) => {
    if (typeof tr.name !== 'string' || tr.name === '') return [];
    const ran = Array.isArray(tr.assertionResults)
      ? tr.assertionResults.some((a) => a?.status === 'passed')
      : false;
    if (!ran) return [];
    let rel = isAbsolute(tr.name) ? relative(root, tr.name) : tr.name;
    // A symlinked spelling of the same checkout (macOS /var → /private/var).
    if (!inside(rel)) rel = relative(realpathOr(root), realpathOr(tr.name));
    return [inside(rel) ? rel.split('\\').join('/') : tr.name];
  });
  return [...new Set(files)].sort();
}

/**
 * The test files a recorded `test-run:` passed (T16611). The atom lists at most
 * {@link TEST_RUN_MAX_RECORDED_FILES} of them; a longer list is read again from the report, whose
 * sha256 must be the recorded one and whose files must include the recorded ones.
 *
 * @param run - The recorded atom.
 * @param root - The checkout its paths are relative to, when the run's own is gone.
 * @returns The files, and `cut` when only the recorded short list is known.
 * @task T16611
 */
export function testFilesOfRun(
  run: Extract<EvidenceAtom, { kind: 'test-run' }>,
  root: string,
): { files: string[]; cut: boolean } {
  const known = run.testFiles ?? [];
  const count = run.testFileCount ?? known.length;
  if (count <= known.length) return { files: known, cut: false };
  for (const path of [run.resolvedPath ?? run.path, run.path]) {
    let content: Buffer;
    try {
      content = readFileSync(resolve(root, path));
    } catch {
      continue; // The report is not on this device: the next path, or a cut list.
    }
    if (createHash('sha256').update(content).digest('hex') !== run.sha256) continue;
    const text = content.toString('utf-8');
    const report = readTestReport(text, { cwd: root });
    if (!report?.ok) continue;
    // The report names files of the checkout it ran in, which may be a removed worktree.
    const first = `/${known[0]}`;
    const named = (report.report.testResults ?? []).flatMap((r) =>
      r.name?.endsWith(first) ? [r.name.slice(0, -first.length)] : [],
    );
    for (const ranIn of new Set([root, ...named])) {
      const files = coveredTestFiles(report.report, ranIn);
      if (files.length === count && known.every((f) => files.includes(f)))
        return { files, cut: false };
    }
  }
  return { files: known, cut: true };
}

/**
 * Why a run whose recorded list was cut cannot be judged here, and what to do (T16611).
 *
 * @param run - The recorded atom.
 * @returns The reason.
 * @task T16611
 */
export function cutTestListReason(run: Extract<EvidenceAtom, { kind: 'test-run' }>): string {
  return (
    `test-run:${run.path} passed ${run.testFileCount} test files, but its recorded list was cut to the first ` +
    `${run.testFiles?.length ?? 0} and the report is not on this device as it was recorded, so the other files are not known; ` +
    'complete where the report is, or record a fresh test-run of only the test files the change needs, or ci:<pr> once the PR merges'
  );
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null; // deleted by the change
  }
}

/** Read-only git in `root`; null on any failure. */
function git(root: string, args: readonly string[]): string | null {
  try {
    return execQuerySync(
      'git',
      args,
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return null;
  }
}

function lines(output: string | null): string[] {
  return (output ?? '').split('\n').filter(Boolean);
}

function dirtyTracked(root: string): string[] {
  return lines(git(root, ['diff', '--name-only', '--no-renames', 'HEAD']));
}

/** The newest committer time among HEAD and the branch's own commits. */
function newestChangeCommit(root: string): { sha: string; at: number } | null {
  const mergeBase = defaultBranchMergeBase(root);
  const rows = [
    ...lines(git(root, ['log', '-n', '1', '--format=%H %ct', 'HEAD'])),
    ...(mergeBase
      ? lines(
          git(root, [
            'log',
            '-n',
            String(MAX_CHANGE_COMMITS),
            '--format=%H %ct',
            `${mergeBase}..HEAD`,
          ]),
        )
      : []),
  ];
  let newest: { sha: string; at: number } | null = null;
  for (const row of rows) {
    const [sha, seconds] = row.split(' ');
    const at = Number(seconds) * 1000;
    if (sha && Number.isFinite(at) && (newest === null || at > newest.at)) newest = { sha, at };
  }
  return newest;
}

/**
 * What HEAD pointed at when the tests ran: the newest HEAD reflog entry that
 * is not after the run. Null when the reflog does not reach back that far.
 */
function headAtRun(root: string, after: (at: number) => boolean): string | null {
  const rows = lines(
    git(root, [
      'reflog',
      'show',
      '--date=unix',
      '--format=%H %gd',
      '-n',
      String(MAX_REFLOG_ENTRIES),
      'HEAD',
    ]),
  );
  for (const row of rows) {
    const match = /^([0-9a-f]{40,64}) HEAD@\{(\d+)\}$/.exec(row);
    if (match?.[1] && match[2] && !after(Number(match[2]) * 1000)) return match[1];
  }
  return null;
}

/**
 * The linked worktree of this repository that holds the report, when it is
 * not `root`'s own checkout; else null (T13579). A HEAD reflog is per
 * worktree, so a report produced in one worktree and verified from another
 * must be judged against the reflog of the worktree that ran it.
 */
function reportWorktree(root: string, reportPath: string): string | null {
  const dir = dirname(reportPath);
  const top = (cwd: string): string | null =>
    git(cwd, ['rev-parse', '--show-toplevel'])?.trim() || null;
  const common = (cwd: string): string | null =>
    git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])?.trim() || null;
  const reportTop = top(dir);
  const rootTop = top(root);
  if (reportTop === null || rootTop === null || realpathOr(reportTop) === realpathOr(rootTop))
    return null;
  const shared = common(dir);
  return shared !== null && shared === common(root) ? reportTop : null;
}

/** HEAD as of the run, from the reflog of the worktree that ran it ({@link reportWorktree}). */
function headAtRunFor(root: string, clock: RunClock): string | null {
  return headAtRun(reportWorktree(root, clock.reportPath) ?? root, clock.after);
}

/** The most recently modified of `paths` that still exists. */
function newestModified(
  root: string,
  paths: readonly string[],
): { path: string; at: number } | null {
  let newest: { path: string; at: number } | null = null;
  for (const path of paths) {
    const at = mtimeOf(resolve(root, path));
    if (at !== null && (newest === null || at > newest.at)) newest = { path, at };
  }
  return newest;
}

/**
 * The most recently modified of `paths` modified after the run, leaving out a
 * path that a checkout or merge after the run rewrote with the same bytes
 * (T13567, narrowed by T13569).
 *
 * A path is left out only when all hold: HEAD moved after the run (HEAD as of
 * the run, {@link headAtRun}, is not HEAD now), and the file's current blob
 * (`git hash-object`) equals its blob both at HEAD now and at HEAD as of the
 * run — the move rewrote it without changing it. Nothing else is exempt: a
 * bare `touch`, or a file that was dirty during the run and reverted to HEAD
 * afterwards, cannot be told apart without a run-time content fingerprint, and
 * a false pass is worse than a needless re-run, so its newer mtime still
 * stales the report. When the reflog does not reach the run, every mtime after
 * it counts.
 */
function modifiedAfterRun(
  root: string,
  paths: readonly string[],
  clock: RunClock,
): { path: string; at: number } | null {
  const after = paths
    .map((path) => ({ path, at: mtimeOf(resolve(root, path)) }))
    .filter((p): p is { path: string; at: number } => p.at !== null && clock.after(p.at))
    .sort((a, b) => b.at - a.at);
  if (after.length === 0) return null;
  const blob = (args: readonly string[]): string | null => git(root, args)?.trim() || null;
  const atRun = headAtRunFor(root, clock);
  const head = blob(['rev-parse', 'HEAD']);
  if (atRun === null || head === null || head === atRun) return after[0] ?? null;
  return (
    after.find((p) => {
      const now = blob(['hash-object', '--', p.path]);
      const at = (commit: string): string | null =>
        blob(['rev-parse', '--verify', '--quiet', `${commit}:./${p.path}`]);
      return now === null || now !== at(head) || now !== at(atRun);
    }) ?? null
  );
}

/**
 * When each deletion against `base` (HEAD: the uncommitted ones) happened, as
 * far as the filesystem says: the mtime of the nearest existing directory it
 * was removed from. A rename's old path is a deletion here (`--no-renames`),
 * and a move keeps the moved file's own mtime, so this is the only trace
 * either leaves.
 */
function deletionsSince(
  root: string,
  base: string,
): Array<{ path: string; dir: string; at: number }> | null {
  const out = git(root, ['diff', '--name-only', '--no-renames', '--diff-filter=D', base]);
  if (out === null) return null;
  return lines(out).flatMap((path) => {
    let dir = dirname(resolve(root, path));
    while (!existsSync(dir) && dir.length > root.length) dir = dirname(dir);
    const at = mtimeOf(dir);
    return at === null ? [] : [{ path, dir, at }];
  });
}

/** The run's own clock, and how a time compares with it. */
interface RunClock {
  /** When the run started (epoch ms). */
  ranAt: number;
  /** Whether a recorded time is after the run (beyond the mtime slack). */
  after: (at: number) => boolean;
  /** Absolute path of the report, symlinks resolved. */
  reportPath: string;
  /** The report's path relative to the root, symlinks resolved. */
  reportRel: string;
}

/**
 * The first deletion against `base` that happened after the run. Writing the
 * report itself touches its own directory: there, only a change after the
 * report was written counts.
 */
function deletedAfterRun(
  root: string,
  base: string,
  clock: RunClock,
): { path: string; at: number } | undefined {
  const reportDir = dirname(clock.reportPath);
  const reportWritten = mtimeOf(clock.reportPath) ?? clock.ranAt;
  return (deletionsSince(root, base) ?? []).find((d) =>
    realpathOr(d.dir) === reportDir
      ? d.at > Math.max(clock.ranAt, reportWritten) + MTIME_SLACK_MS
      : clock.after(d.at),
  );
}

/**
 * Why the commits made after the run may hold content the run did not see,
 * or null when they only recorded what was on disk when it ran (T12965
 * review): every path that differs between HEAD as of the run and the
 * working tree now is unmodified, and undeleted, since the run.
 */
function committedAfterRunUnseen(root: string, clock: RunClock): string | null {
  const atRun = headAtRunFor(root, clock);
  if (atRun === null) {
    // T13702: name the reflog read. It is the one of the worktree holding the
    // report, so a receipt copied into another worktree is judged there.
    const tree = reportWorktree(root, clock.reportPath) ?? root;
    const log =
      git(tree, ['rev-parse', '--path-format=absolute', '--git-path', 'logs/HEAD'])?.trim() ||
      'its HEAD reflog';
    return (
      `HEAD as of the run is not in the reflog of ${tree} (${log}), so what the run saw is unknown. ` +
      'The reflog read is that of the worktree holding the report: keep a receipt in the worktree it ran in'
    );
  }
  const differing = git(root, ['diff', '--name-only', '--no-renames', atRun]);
  if (differing === null)
    return `git could not diff ${atRun.slice(0, 12)} against the working tree`;
  const touched = newestModified(
    root,
    lines(differing).filter((p) => p !== clock.reportRel),
  );
  if (touched !== null && clock.after(touched.at)) {
    return `${touched.path} was modified at ${new Date(touched.at).toISOString()}, after the run`;
  }
  const removed = deletedAfterRun(root, atRun, clock);
  if (removed) {
    return `${removed.path} was deleted or moved at ${new Date(removed.at).toISOString()}, after the run`;
  }
  return null;
}

/**
 * HEAD as of the run, when every commit made after it is one that landed on
 * origin's default branch (T13784): HEAD is contained in origin's default
 * branch and HEAD as of the run is an ancestor of it — a pull of main, not a
 * commit of the change. Null otherwise.
 */
function landedSinceRun(root: string, clock: RunClock): string | null {
  const head = git(root, ['rev-parse', 'HEAD'])?.trim();
  if (!head || originDefaultMergeBase(root)?.trim() !== head) return null;
  const atRun = headAtRunFor(root, clock);
  if (atRun === null || atRun === head) return null;
  return git(root, ['merge-base', '--is-ancestor', atRun, head]) === null ? null : atRun;
}

/** The first package (of `packages`, longest directory first) whose directory holds `path`. */
function ownerOf(
  path: string,
  packages: readonly WorkspacePackage[],
): WorkspacePackage | undefined {
  return packages.find((p) => inPackageDir(path, p.dir));
}

/**
 * The changed paths that are test files still on disk (vitest and jest
 * naming), sorted: the tests a change adds or edits (T13403).
 *
 * @param root - Execution root.
 * @param changed - Root-relative changed paths.
 * @returns The changed test files that exist.
 * @task T13403
 */
export function changedTestFiles(root: string, changed: readonly string[]): string[] {
  return changed
    .filter((f) => TEST_FILE.test(f) && mtimeOf(resolve(root, f)) !== null)
    .map((f) => f.split('\\').join('/'))
    .sort();
}

/**
 * Names of the workspace packages that hold a test file: a tracked one, or
 * one the change adds (an untracked or changed test file on disk).
 */
function packagesWithTestFiles(
  root: string,
  packages: readonly WorkspacePackage[],
  changed: readonly string[],
): Set<string> {
  const tracked = lines(git(root, ['ls-files', '--', '*.test.*', '*.spec.*']));
  const added = changed.filter((f) => mtimeOf(resolve(root, f)) !== null);
  const owners = new Set<string>();
  for (const file of [...tracked, ...added]) {
    if (!TEST_FILE.test(file)) continue;
    const owner = ownerOf(file, packages);
    if (owner) owners.add(owner.name);
  }
  return owners;
}

function staleRefusal(ranAt: number, what: string, at: number, remedy: string): string {
  return (
    `test-run report is stale: it ran at ${new Date(ranAt).toISOString()}, but ${what} at ` +
    `${new Date(at).toISOString()}, after the run. ${remedy}`
  );
}

/** The remedy for a report older than the change. */
const RERUN =
  'Re-run the tests and record the fresh report (write reports to a gitignored path or outside the checkout).';

/** Up to five names, then a count. */
function someNames(names: readonly string[]): string {
  return `${names.slice(0, 5).join(', ')}${names.length > 5 ? `, … (${names.length} packages)` : ''}`;
}

/** What binding a report decided. */
export type TestRunBinding =
  | {
      /** The report is refused. */
      ok: false;
      /** Older than the change (stale), or not covering it (insufficient). */
      codeName: 'E_EVIDENCE_STALE' | 'E_EVIDENCE_INSUFFICIENT';
      /** Why, and what to do instead. */
      reason: string;
    }
  | {
      /** The report may be bound. */
      ok: true;
      /** Affected packages with no test file, which no report could cover (sorted). */
      untestedPackages: string[];
      /** HEAD as of the run, when main moved on after it ({@link ReportFreshness}, T13784). */
      runHeadSha?: string;
      /** Changed CLEO config left to `tool:config-schema` (T13778). */
      configPaths?: string[];
      /** Dependents of a declared generated package left to a typecheck (T13783). */
      typecheckDirs?: string[];
      /** Untracked files outside the change, set aside at bind time (T14000). */
      untrackedSetAside?: string[];
      /**
       * Lockfile importers a manifest-only workspace change was scoped to
       * after its merge (T14163); `.` is the root, every package.
       */
      manifestScoped?: string[];
    };

/** What the freshness check of a report or receipt decided. */
export type ReportFreshness =
  | {
      /** Older than the change. */
      ok: false;
      codeName: 'E_EVIDENCE_STALE';
      reason: string;
    }
  | {
      ok: true;
      /** False when the report has no run time at all, so nothing is judged. */
      judged: boolean;
      /** The change's scoped paths, or null outside git / with no origin. */
      changes: ScopedChangedPaths | null;
      /**
       * HEAD as of the run, when the only commits after it landed on origin's
       * default branch (T13784, `test-run` only): the run did not see them, so
       * the atom records it and the post-merge stand-in refuses the report when
       * they touched the change's files or the tests it ran.
       */
      runHeadSha?: string;
    };

/**
 * Whether a report (or receipt) ran after every part of the change it claims
 * to speak for — point 1 of the module doc, shared by `test-run:` and
 * `qa-run:` (T13427).
 *
 * @param startTime - The run's own start time (epoch ms), if it states one;
 *   else the file's mtime is the run time.
 * @param reportPath - Absolute path of the report file.
 * @param root - The task's checkout.
 * @param atom - The atom kind, named in the remedy.
 * @returns The stale refusal, or the change's scoped paths for the relevance check.
 * @task T12965
 * @task T13427
 */
export function reportFreshness(
  startTime: unknown,
  reportPath: string,
  root: string,
  atom: 'test-run' | 'qa-run',
): ReportFreshness {
  const ranAt =
    typeof startTime === 'number' && Number.isFinite(startTime) ? startTime : mtimeOf(reportPath);
  if (ranAt === null) return { ok: true, judged: false, changes: null };
  const clock: RunClock = {
    ranAt,
    after: (at) => at > ranAt + MTIME_SLACK_MS,
    reportPath: realpathOr(reportPath),
    reportRel: relative(realpathOr(root), realpathOr(reportPath)).split('\\').join('/'),
  };
  const stale = (reason: string): ReportFreshness => ({
    ok: false,
    codeName: 'E_EVIDENCE_STALE',
    reason,
  });
  const rerun =
    atom === 'test-run'
      ? RERUN
      : 'Re-run the check and record the fresh receipt (write receipts to a gitignored path or outside the checkout).';

  const commit = newestChangeCommit(root);
  let runHeadSha: string | undefined;
  if (commit !== null && clock.after(commit.at)) {
    // T13784: on the default branch, main moving on after the run is not the
    // change. Record HEAD as of the run; what those commits touched is judged
    // against the change's own files when the report stands in after merge.
    runHeadSha = (atom === 'test-run' ? landedSinceRun(root, clock) : null) ?? undefined;
    const unseen = runHeadSha ? null : committedAfterRunUnseen(root, clock);
    if (unseen !== null) {
      return stale(
        staleRefusal(
          ranAt,
          `commit ${commit.sha.slice(0, 12)} of the change was made`,
          commit.at,
          `It may hold content the run did not see: ${unseen}. Bind ${atom} before committing ` +
            `(cleo verify right after the run), or ${atom === 'test-run' ? 're-run the tests and record the fresh report' : 're-run the check and record the fresh receipt'}.`,
        ),
      );
    }
  }
  // T14000, T14125: untracked files are set aside (and recorded by the
  // binding), never judged as this change.
  const changes = scopedChangedPaths(root);
  const newest = modifiedAfterRun(
    root,
    (changes?.paths ?? dirtyTracked(root)).filter((p) => p !== clock.reportRel),
    clock,
  );
  if (newest !== null && clock.after(newest.at)) {
    return stale(staleRefusal(ranAt, `${newest.path} was modified`, newest.at, rerun));
  }
  const removed = deletedAfterRun(root, 'HEAD', clock);
  if (removed) {
    return stale(
      staleRefusal(
        ranAt,
        `${removed.path} was deleted or moved (its directory changed)`,
        removed.at,
        rerun,
      ),
    );
  }
  return { ok: true, judged: true, changes, ...(runHeadSha ? { runHeadSha } : {}) };
}

/**
 * Bind a report to the change it claims to test, or refuse it when it is
 * older than the change or does not cover it (see the module doc for exactly
 * what this guarantees).
 *
 * @param report - Parsed report.
 * @param reportPath - Absolute path of the report file.
 * @param root - The task's checkout (a git checkout, or not).
 * @param testFiles - {@link coveredTestFiles} of the report.
 * @returns The refusal, or the binding with the affected packages left untested.
 * @task T12965
 */
export function bindTestRunReport(
  report: TestRunReport,
  reportPath: string,
  root: string,
  testFiles: readonly string[],
): TestRunBinding {
  // T14927: decided before anything else, so a report that may not speak for
  // migrations is refused even when no change is judged.
  const migrations = receiptMigrations(report);
  if (typeof migrations === 'string')
    return { ok: false, codeName: 'E_EVIDENCE_INSUFFICIENT', reason: migrations };
  const fresh = reportFreshness(report.startTime, reportPath, root, 'test-run');
  if (!fresh.ok) return fresh;
  if (!fresh.judged) return { ok: true, untestedPackages: [] };
  const run = fresh.runHeadSha ? { runHeadSha: fresh.runHeadSha } : {};
  const changes = fresh.changes;
  const changed = changes?.paths ?? null;
  const refuse = (reason: string): TestRunBinding => ({
    ok: false,
    codeName: 'E_EVIDENCE_INSUFFICIENT',
    reason,
  });

  // T13135: a change whose every path was set aside as out of scope has
  // nothing a targeted report can speak for; it must not pass vacuously.
  if (changes !== null && changes.paths.length === 0 && changes.excluded.length > 0) {
    return refuse(
      `Every path this change touches is excluded from evidence scope (${changes.excluded.slice(0, 5).join(', ')}${changes.excluded.length > 5 ? ', …' : ''}), ` +
        'so a test-run report cannot speak for it. Record tool:test, or ci:<pr> once the PR merges.',
    );
  }
  const setAside =
    changes !== null && changes.untrackedSetAside.length > 0
      ? { untrackedSetAside: changes.untrackedSetAside }
      : {};
  if (changed === null || changed.length === 0)
    return { ok: true, untestedPackages: [], ...run, ...setAside };
  const covered =
    migrations !== null
      ? migrationReceiptCoversChange(root, changed, migrations)
      : testRunCoversChange(root, changed, testFiles);
  return covered.ok ? { ...covered, ...run, ...setAside } : covered;
}

/** A migrations directory (`migrations/`, `migration/`, Rails' `migrate/`) at any depth. */
const MIGRATIONS_DIR = /(?:^|\/)(?:migrations?|migrate)\//;

/**
 * The file shapes a migration folder holds: SQL, drizzle's journal
 * (`meta/_journal.json`) and numbered snapshots (`meta/0001_snapshot.json`),
 * or a per-migration `snapshot.json`. Any other JSON (`meta/flags.json`) is
 * not migration bookkeeping.
 */
const MIGRATION_FILE =
  /(?:\.sql|(?:^|\/)meta\/(?:_journal|\d{4,}_snapshot)\.json|(?:^|\/)snapshot\.json)$/;

/**
 * Whether `path` is a migration artifact (T14927): what a migration dry-run
 * receipt can speak for. It has a migration file's shape ({@link
 * MIGRATION_FILE}) and lies either under a migrations directory
 * ({@link MIGRATIONS_DIR}) or under a drizzle migration folder: a directory
 * whose `meta/_journal.json` already exists at `base`, the change's merge base
 * (drizzle-kit's default `drizzle/` output). A journal the change itself adds
 * is no witness, a directory merely named `drizzle-…` is not a migration
 * folder, and source code in a migration directory (a TypeScript file under
 * `src/migration/`, a `migrate/+server.ts` route) is never an artifact.
 *
 * @param root - The checkout `path` is relative to.
 * @param path - A root-relative, slash-separated path.
 * @param base - The change's merge base; defaults to origin's default branch merge base.
 *   Without one, only a migrations directory counts.
 * @returns True when the path is a migration artifact.
 * @task T14927
 */
export function isMigrationArtifact(
  root: string,
  path: string,
  base: string | null = defaultBranchMergeBase(root),
): boolean {
  if (!MIGRATION_FILE.test(path)) return false;
  if (MIGRATIONS_DIR.test(path)) return true;
  if (base === null) return false;
  const dirs = path.split('/').slice(0, -1);
  for (let i = dirs.length; i > 0; i--)
    if (
      git(root, [
        'cat-file',
        '-e',
        `${base}:${[...dirs.slice(0, i), 'meta', '_journal.json'].join('/')}`,
      ]) !== null
    )
      return true;
  return false;
}

/** A migration SQL file: what a receipt must cover at least one of. */
const MIGRATION_SQL = /\.sql$/;

/**
 * Whether a migration dry-run receipt speaks for a change (T14927). It does
 * only for a migration-only change: every changed path, CLEO config aside
 * (left to `tool:config-schema`, T13778), is a migration artifact
 * ({@link isMigrationArtifact}); the receipt names every changed artifact that
 * still exists, and at least one of them, so it speaks for the change and
 * not for migrations the change left alone; and every file it names exists
 * with the sha256 the receipt recorded, so it speaks for these bytes only. A
 * change that also touches anything else is covered by a test-run report or
 * `tool:test-affected` over the whole change, not by the receipt.
 *
 * @param root - The checkout the change is relative to.
 * @param changed - The change's paths, relative to `root`.
 * @param migrations - The migration files the receipt covers, with their content hashes.
 * @returns The refusal, or the binding.
 * @task T14927
 */
export function migrationReceiptCoversChange(
  root: string,
  changed: readonly string[],
  migrations: ReadonlyArray<{ readonly path: string; readonly sha256: string }>,
): TestRunBinding {
  const refuse = (reason: string): TestRunBinding => ({
    ok: false,
    codeName: 'E_EVIDENCE_INSUFFICIENT',
    reason,
  });
  const configPaths = changed.filter((p) => cleoConfigSchemaFor(p) !== null);
  const code = changed.filter((p) => cleoConfigSchemaFor(p) === null);
  const base = defaultBranchMergeBase(root);
  const other = code.filter((p) => !isMigrationArtifact(root, p, base));
  if (other.length > 0)
    return refuse(
      'A migration dry-run receipt speaks only for a change to migration artifacts (.sql ' +
        'migrations, drizzle meta/_journal.json and snapshots, under a migrations directory or a ' +
        `drizzle folder whose journal predates the change), and this change also touches ${someNames(other)}. ` +
        'Record a test-run: report or tool:test-affected that covers the whole change instead.',
    );
  const rel = (p: string): string =>
    (isAbsolute(p) ? relative(root, p) : p).split('\\').join('/').replace(/^\.\//, '');
  for (const m of migrations) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(resolve(root, rel(m.path)));
    } catch {
      return refuse(`The migration dry-run receipt names ${rel(m.path)}, which does not exist.`);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== m.sha256)
      return refuse(
        `The migration dry-run receipt recorded sha256 ${m.sha256.slice(0, 12)} for ${rel(m.path)}, ` +
          'but the file now has other content: the dry-run did not apply these bytes. Dry-run it ' +
          'again and record the fresh receipt.',
      );
  }
  const named = new Set(migrations.map((m) => rel(m.path)));
  const present = code.filter((p) => mtimeOf(resolve(root, p)) !== null);
  const unnamed = present.filter((p) => !named.has(p));
  if (unnamed.length > 0)
    return refuse(
      `The migration dry-run receipt does not name the changed migration artifact(s) ${someNames(unnamed)}. ` +
        'Dry-run them and record a receipt whose "migrations" lists each one with its sha256.',
    );
  if (!present.some((p) => MIGRATION_SQL.test(p)))
    return refuse(
      'The change adds or edits no .sql migration, so a migration dry-run receipt has nothing of ' +
        'this change to speak for (it can only name migrations the change left alone). Record a ' +
        'test-run: report or tool:test-affected instead.',
    );
  return { ok: true, untestedPackages: [], ...(configPaths.length > 0 ? { configPaths } : {}) };
}

/**
 * Whether the test files a report ran cover a change — point 2 of the module
 * doc, applied to an explicit list of changed paths. {@link bindTestRunReport}
 * passes the branch's diff; `cleo complete` passes a merged change's own files
 * when it judges a run recorded after the merge (T13623).
 *
 * CLEO-owned config files are left to `tool:config-schema` (T13778): the
 * report is judged over the rest, and a binding names them as `configPaths`,
 * which the gate then requires a config-schema result for.
 *
 * After the merge (`opts.mergeCommit`, with `opts.scopeManifest` loaded by the
 * caller from `./manifest-scope.js`), a change whose only workspace-wide paths
 * are the root `package.json` and the pnpm lockfile is scoped by the lockfile
 * importers it touched instead (T14163); the binding names them as
 * `manifestScoped`.
 *
 * @param root - The checkout the test files are relative to.
 * @param changed - The change's paths, relative to `root` (non-empty).
 * @param testFiles - Test files the report ran with a passing test.
 * @param opts - `mergeCommit`: the merged change's merge commit, and
 *   `scopeManifest`: the scoping a post-merge run may use. Both are needed.
 * @returns The refusal, or the binding with the affected packages left untested.
 * @task T12965
 * @task T13623
 * @task T13778
 * @task T14163
 */
export function testRunCoversChange(
  root: string,
  changed: readonly string[],
  testFiles: readonly string[],
  opts: { mergeCommit?: string; scopeManifest?: ManifestScoper } = {},
): TestRunBinding {
  let need = testRunRequirement(root, changed);
  let manifestScoped: string[] | undefined;
  if (need.kind === 'full' && opts.mergeCommit !== undefined && opts.scopeManifest) {
    const scope = opts.scopeManifest(root, `${opts.mergeCommit}^1`, opts.mergeCommit, changed);
    const scopedNeed = scope === null ? null : testRunRequirement(root, scope.paths);
    if (scope !== null && scopedNeed?.kind === 'targeted') {
      need = scopedNeed;
      manifestScoped = scope.importers;
    }
  }
  const covered = testRunMeetsRequirement(root, need, testFiles);
  if (!covered.ok) return covered;
  return {
    ...covered,
    ...(need.configPaths.length > 0 ? { configPaths: need.configPaths } : {}),
    ...(manifestScoped !== undefined ? { manifestScoped } : {}),
  };
}

/**
 * What a targeted test-run report must run to speak for a change — point 2 of
 * the module doc as data. {@link testRunCoversChange} judges a report against
 * it, and `cleo tasks changeset --test-plan` reports it, so the two cannot
 * drift (T13795).
 *
 * - `configPaths`: CLEO config files, left to `tool:config-schema` (T13778).
 * - `full`: the rest is workspace-wide; no test-run report speaks for it.
 * - `targeted`: the report must pass every file of `outsideTests` and of
 *   `everyChangedTest`, and at least one test file of every package in
 *   `required`. `direct` lists the changed packages; `untestedPackages` the
 *   affected ones with no test; `typecheckDirs` the typecheck-only dependents
 *   left to a typecheck (T13783). `standalone` marks a single-package project.
 */
export type TestRunRequirement =
  | { kind: 'full'; reason: string; configPaths: string[] }
  | {
      kind: 'targeted';
      configPaths: string[];
      direct: string[];
      required: string[];
      untestedPackages: string[];
      typecheckDirs: string[];
      outsideTests: string[];
      everyChangedTest: string[];
      standalone: boolean;
    };

/**
 * The {@link TestRunRequirement} of a change.
 *
 * @param root - The checkout the change is relative to.
 * @param changed - The change's paths, relative to `root`.
 * @returns What a covering report must run.
 * @task T13795
 */
export function testRunRequirement(root: string, changed: readonly string[]): TestRunRequirement {
  const configPaths = changed.filter((p) => cleoConfigSchemaFor(p) !== null);
  const code = changed.filter((p) => cleoConfigSchemaFor(p) === null);
  const none = {
    kind: 'targeted' as const,
    configPaths,
    direct: [],
    required: [],
    untestedPackages: [],
    typecheckDirs: [],
    outsideTests: [],
    everyChangedTest: [],
    standalone: false,
  };
  if (code.length === 0) return none;
  const scope = deriveAffectedPackages(root, code, { outsideTests: true });
  if (scope.scope === 'full') return { kind: 'full', reason: scope.reason, configPaths };
  const outsideTests = scope.outsideTests ?? [];
  if (scope.direct.length === 0) return { ...none, outsideTests };
  // Longest directory first, so a file belongs to its innermost package.
  const workspace = listWorkspacePackages(root).sort((a, b) => b.dir.length - a.dir.length);
  const withTests = packagesWithTestFiles(root, workspace, code);
  // T13783 (owner decision): a dependent reached only through changed
  // packages whose every changed path the default branch declares
  // typecheck-only (evidence.typecheckOnlyDependents: a generated client,
  // seed data) owes a typecheck naming it, not a test file. Its own changed
  // source, or a path through any other changed package, keeps it owing tests.
  const generated = typecheckOnlyPackages(root, code, workspace);
  const viaCode =
    generated.size > 0
      ? dependentsClosure(
          workspace,
          scope.direct.filter((name) => !generated.has(name)),
        )
      : null;
  const typecheckOnly = viaCode
    ? scope.packages.filter(
        (name) => !scope.direct.includes(name) && !viaCode.has(name) && withTests.has(name),
      )
    : [];
  // T13403: in a standalone project the one package is the whole project, so
  // one test file of it says nothing about the change; T13783: a run that
  // leaves dependents to a typecheck runs every edited test file too.
  const standalone = workspace.length === 1 && workspace[0]?.dir === '';
  return {
    ...none,
    direct: scope.direct,
    required: scope.packages.filter((name) => withTests.has(name) && !typecheckOnly.includes(name)),
    untestedPackages: scope.packages.filter((name) => !withTests.has(name)),
    typecheckDirs: typecheckOnly
      .map((name) => workspace.find((p) => p.name === name)?.dir ?? name)
      .sort(),
    outsideTests,
    everyChangedTest: standalone || typecheckOnly.length > 0 ? changedTestFiles(root, code) : [],
    standalone,
  };
}

/**
 * Why the CLEO config and the rest of a change are not covered together in
 * one gate write (T13778), or null. A test, QA or affected run that left CLEO
 * config to `tool:config-schema` (`configPaths`) needs a config-schema result
 * that validated those files; a config-schema result on a change with other
 * paths (`otherPaths`) needs another verification result for them, so a
 * config edit never stands in for an untested source change. Merged CI
 * (`ci:`) covers the whole change on its own.
 *
 * @param atoms - The validated atoms of one gate write.
 * @returns The refusal naming the composed route, or null.
 * @task T13778
 */
export function configSchemaCompositionGap(atoms: readonly EvidenceAtom[]): string | null {
  if (atoms.some((a) => a.kind === 'ci')) return null;
  const validated = new Set(
    atoms.flatMap((a) => (a.kind === 'tool' && a.configSchema ? a.configSchema : [])),
  );
  const left = new Set(
    atoms.flatMap((a) =>
      a.kind === 'test-run' || a.kind === 'qa-run' || (a.kind === 'tool' && !a.configSchema)
        ? (a.configPaths ?? [])
        : [],
    ),
  );
  const unvalidated = [...left].filter((p) => !validated.has(p));
  if (unvalidated.length > 0)
    return (
      `This change also edits CLEO config (${unvalidated.join(', ')}), which no test or QA run ` +
      'checks. Add tool:config-schema to the same write, e.g. --evidence ' +
      '"test-run:<report>;tool:config-schema".'
    );
  const rest = atoms.flatMap((a) =>
    a.kind === 'tool' && a.configSchema ? (a.otherPaths ?? []) : [],
  );
  const otherResult = atoms.some(
    (a) =>
      a.kind === 'test-run' ||
      a.kind === 'qa-run' ||
      (a.kind === 'tool' && !a.configSchema && a.notApplicable !== true),
  );
  if (rest.length > 0 && !otherResult)
    return (
      `tool:config-schema checks only the CLEO config of this change; the rest ` +
      `(${[...new Set(rest)].slice(0, 5).join(', ')}${rest.length > 5 ? ', …' : ''}) needs its own ` +
      'result in the same write: a test-run: of the changed test files for testsPassed, or ' +
      'qa-run: receipts for qaPassed, e.g. --evidence "test-run:<report>;tool:config-schema".'
    );
  return null;
}

/** Judge a report's test files against a {@link TestRunRequirement}. */
function testRunMeetsRequirement(
  root: string,
  need: TestRunRequirement,
  testFiles: readonly string[],
): TestRunBinding {
  const refuse = (reason: string): TestRunBinding => ({
    ok: false,
    codeName: 'E_EVIDENCE_INSUFFICIENT',
    reason,
  });
  if (need.kind === 'full') {
    // A workspace-wide change can break any package: only a full-suite run
    // speaks for it, and no report shows it ran the whole suite.
    return refuse(
      `The change is workspace-wide (${need.reason}), so only a full-suite run speaks for it, ` +
        'and a test-run report cannot show that it ran the whole suite (test configs exclude ' +
        'tracked test files, so file counts prove nothing). Record tool:test, which runs the ' +
        'full suite for a workspace-wide change, or ci:<pr> once the PR merges (when the merge ' +
        "commit's CI is not green, a green push run of the required CI on the default branch's " +
        'current HEAD, descending from the merge, stands in: T14032).',
    );
  }
  // T13754: a non-workspace path is spoken for only by passing every test file
  // outside the packages under its top-level directory (edited ones included).
  const ran = new Set(testFiles);
  const outsideUnrun = need.outsideTests.filter((f) => !ran.has(f));
  if (outsideUnrun.length > 0) {
    return refuse(
      `test-run report does not run ${outsideUnrun.slice(0, 5).join(', ')}` +
        `${outsideUnrun.length > 5 ? `, … (${outsideUnrun.length} files)` : ''}. The change ` +
        'touches paths outside every workspace package, so a targeted report must pass every ' +
        'test file outside the packages under their top-level directories. Run them and record the report, or record ' +
        'tool:test-affected.',
    );
  }
  if (need.direct.length === 0) return { ok: true, untestedPackages: [] };
  const { required, untestedPackages } = need;
  const typecheck = need.typecheckDirs.length > 0 ? { typecheckDirs: need.typecheckDirs } : {};
  if (required.length === 0) {
    return refuse(
      `No test file exists in the changed package(s) ${someNames(need.direct)} or in any package ` +
        'that depends on them, so a targeted test-run cannot cover the change. Record tool:test.',
    );
  }
  const workspace = listWorkspacePackages(root).sort((a, b) => b.dir.length - a.dir.length);
  const covered = new Set(testFiles.flatMap((f) => ownerOf(f, workspace)?.name ?? []));
  const missing = required.filter((name) => !covered.has(name));
  if (missing.length === 0) {
    const unrun = need.everyChangedTest.filter((f) => !ran.has(f));
    if (unrun.length === 0) return { ok: true, untestedPackages, ...typecheck };
    return refuse(
      `test-run report does not run the changed test file(s) ${unrun.slice(0, 5).join(', ')}` +
        `${unrun.length > 5 ? `, … (${unrun.length} files)` : ''}. ${
          need.standalone
            ? 'In a single-package project the package is the whole project'
            : 'Dependents of a generated package are left to a typecheck'
        }, so a targeted report must run every test file the ` +
        'change adds or edits (passing). Run them and record the report, or record tool:test.',
    );
  }
  const labelled = missing.map((name) =>
    need.direct.includes(name) ? `${name} (changed)` : `${name} (depends on a changed package)`,
  );
  return refuse(
    `${
      testFiles.length === 0
        ? 'test-run report lists no test files (node:test TAP names none: record its ' +
          '--test-reporter=junit output instead), so it covers no test file of'
        : 'test-run report covers no test file of'
    } ${someNames(labelled)}. A targeted report must cover ${TARGETED_RUN_COVERAGE}. ` +
      'Run those tests and record the report, or record tool:test-affected (or tool:test).',
  );
}
