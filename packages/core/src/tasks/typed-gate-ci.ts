/**
 * Merged CI as proof of a typed test gate (T14484).
 *
 * With `evidence.ciSatisfies` on, the merge sweep accepts a typed `test` gate
 * that is a plain vitest run of named test files when the merge commit's
 * required CI ran those files green. The proof is structured, never log text a
 * test could print: each unit shard of a main push run uploads a
 * `test-timings-*` artifact whose `results` map is read from vitest's own
 * JSON report (`scripts/ci-flaky-quarantine.mjs run --timings`). A file is
 * proven when a successful test job (`evidence.ciChecks.jobs.tests`) ran on the
 * merge commit and that shard's own artifact records the file as `passed` with no
 * failed test and at least the gate's `minCount` passing tests. No artifact,
 * no record of the file, or a command that is not a plain vitest run of its
 * files proves nothing, and the gate keeps needing a run on the merged tree;
 * the waiting reason then says what was missing (T16394).
 *
 * A merge commit whose run kept no per-file results is judged by the newest
 * later main commit that did (T16394): it contains the merge, and the proof
 * names it. A gate whose test file changed in between is not proven that way.
 * A later commit with a red test job, or whose results could not be read, ends
 * the search: an older green run never stands in for it.
 *
 * @task T14484
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import type { AcceptanceGate, Task } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';
import { isGitWorkTree } from '../git/work-tree.js';
import { allocateScratch, releaseScratch } from '../paths.js';
import {
  type CommitCheck,
  defaultFetchChecks,
  listPathTouchingMainCommits,
  matchingJobRuns,
  newestMainDescendants,
  readCiChecks,
} from '../release/ci-evidence.js';
import { ghQueryTimeoutMs, isGhCliAvailable } from '../release/github-pr.js';
import { typedGateProofKey } from './gate-runner.js';

/** A test file name vitest collects; a `file.test.ts:12` line filter does not match. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** The artifact name prefix the unit shards upload their per-file results under. */
export const TEST_RESULTS_ARTIFACT_PREFIX = 'test-timings-';

/**
 * vitest flags that change how a run reports, never which tests of a named file
 * run. A gate passing any other flag (`-t`, `--config`, `--project`, …) is not provable.
 */
const NEUTRAL_FLAG = /^--(?:run|silent|color|no-color|reporter=\S+|outputFile(?:\.\w+)?=\S+)$/;

/** The command form merged CI can prove. */
const PROVABLE_FORM = '"pnpm [--filter <package> | --dir <dir>] exec vitest run <test files>"';

/** Where a project's CI setup for typed gates is written down. */
const CI_RESULTS_GUIDE =
  'https://github.com/kryptobaseddev/cleo/blob/main/docs/guide/merge-runbook.md#let-ci-prove-typed-test-gates';

/** Newest later main commits looked at for a merge commit without results; each costs a few GitHub calls. */
const LATER_COMMIT_LIMIT = 3;

/** What `gh run download` prints when the run holds no artifact of that name (never uploaded, or expired). */
const NO_ARTIFACT = /no artifact matches|no valid artifacts found/i;

/** The repo-relative test files a typed test gate runs, and the pnpm filter it names. */
export interface TypedGateTestTarget {
  /** Test files, relative to the repository root (or the filtered package). */
  files: string[];
  /** The `--filter` / `-F` package the command runs in, when it names one. */
  filter?: string;
}

/**
 * The test files of a typed `test` gate that is a plain vitest run of them:
 * `[pnpm [--filter <pkg> | --dir <dir>] [exec] | npx] vitest [run] <files…> [reporting flags]`.
 *
 * @param gate - The typed gate.
 * @returns The files and filter, or null for any other command: not vitest, no
 *   file, a line filter (`a.test.ts:12`), or a flag that may narrow the run.
 * @example
 * ```ts
 * typedGateTestTarget({ kind: 'test', command: 'pnpm', args: ['exec', 'vitest', 'run', 'a.test.ts'], expect: 'pass', description: '' });
 * // { files: ['a.test.ts'] }
 * ```
 */
export function typedGateTestTarget(gate: AcceptanceGate): TypedGateTestTarget | null {
  const parsed = parseTestGate(gate);
  return typeof parsed === 'string' ? null : parsed;
}

/**
 * Why merged CI can never prove a hard typed `test` gate, whatever CI ran:
 * the argument that prevents it and the form that works.
 *
 * @param gate - The typed gate.
 * @returns The reason, or null when CI can prove the gate or never judges it
 *   (another kind, an advisory gate, or one of another repository).
 * @task T16394
 */
export function typedGateCiObstacle(gate: AcceptanceGate): string | null {
  if (gate.kind !== 'test' || gate.advisory || gate.repo !== undefined) return null;
  const parsed = gate.env === undefined ? parseTestGate(gate) : 'it sets "env"';
  return typeof parsed === 'string' ? `${parsed}; CI can prove ${PROVABLE_FORM}` : null;
}

/** The files a typed test gate runs, or what in its command keeps CI from proving it. */
function parseTestGate(gate: AcceptanceGate): TypedGateTestTarget | string {
  if (gate.kind !== 'test') return 'it is not a test gate';
  const argv = [...gate.command.split(/\s+/), ...(gate.args ?? [])].filter(Boolean);
  let i = 0;
  let filter: string | undefined;
  let dir: string | undefined;
  if (argv[i] === 'pnpm') {
    i++;
    for (;;) {
      if ((argv[i] === '--filter' || argv[i] === '-F') && argv[i + 1]) {
        filter = argv[i + 1];
        i += 2;
      } else if (argv[i]?.startsWith('--filter=')) {
        filter = argv[i]!.slice('--filter='.length);
        i++;
      } else if ((argv[i] === '--dir' || argv[i] === '-C') && argv[i + 1]) {
        dir = argv[i + 1];
        i += 2;
      } else if (argv[i]?.startsWith('--dir=')) {
        dir = argv[i]!.slice('--dir='.length);
        i++;
      } else break;
    }
    if (argv[i] === 'exec') i++;
  } else if (argv[i] === 'npx') i++;
  if (argv[i] !== 'vitest') return 'its command is not a vitest run of named test files';
  if (dir !== undefined && (filter !== undefined || isAbsolute(dir)))
    return filter === undefined ? 'its --dir is absolute' : 'it uses --dir with --filter';
  i++;
  if (argv[i] === 'run') i++;
  const rest = argv.slice(i);
  const narrowing = rest.find((a) =>
    a.startsWith('-') ? !NEUTRAL_FLAG.test(a) : !TEST_FILE.test(a),
  );
  if (narrowing !== undefined) return `its argument "${narrowing}" may narrow or change the run`;
  const cwd = join(gate.cwd ?? '.', dir ?? '.');
  const files = rest
    .filter((a) => !a.startsWith('-'))
    .map((a) => normalize(join(cwd, a)).replace(/^\.\//, ''));
  if (files.length === 0) return 'it names no test file';
  return { files, ...(filter ? { filter } : {}) };
}

/** One file's outcome in a shard's results artifact. */
export interface CiTestFileResult {
  /** vitest's file status (`passed`, `failed`, `skipped`, …). */
  status: string;
  /** Tests that passed. */
  passed: number;
  /** Tests that failed. */
  failed: number;
}

/** Per-file results by repo-relative path. */
export type CiTestResults = Record<string, CiTestFileResult>;

/** One test job's results artifact. */
export interface CiTestResultsArtifact {
  /** The artifact name; `test-timings-<os>-<node>-<shard>` names the shard job that uploaded it. */
  name: string;
  /** The check name of the job that ran the tests, when the file says so (T16394). */
  job?: string;
  /** Per-file results read from that shard's vitest JSON report. */
  results: CiTestResults;
}

/**
 * Read the results artifacts `gh run download` wrote under `dir` (one
 * sub-directory per artifact, each holding `test-timings.json`).
 *
 * @param dir - The download directory.
 * @returns The artifacts that carry a `results` map; an artifact without one is skipped.
 */
export function readTestResultsArtifacts(dir: string): CiTestResultsArtifact[] {
  const artifacts: CiTestResultsArtifact[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, 'test-timings.json');
    if (!existsSync(file)) continue;
    const { job, results } = JSON.parse(readFileSync(file, 'utf-8')) as {
      job?: unknown;
      results?: unknown;
    };
    if (typeof results === 'object' && results !== null)
      artifacts.push({
        name,
        ...(typeof job === 'string' ? { job } : {}),
        results: results as CiTestResults,
      });
  }
  return artifacts;
}

/**
 * Download a run's `test-timings-*` artifacts and read their results.
 *
 * @param runId - The workflow run.
 * @param cwd - Repository work tree for `gh`.
 * @returns The artifacts, or the reason they could not be downloaded or read.
 */
export async function defaultFetchTestResults(
  runId: number,
  cwd: string,
): Promise<{ ok: true; artifacts: CiTestResultsArtifact[] } | { ok: false; reason: string }> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable())
    return {
      ok: false,
      reason: `gh cannot download artifacts from ${cwd} (no work tree or gh CLI)`,
    };
  const dir = allocateScratch({ owner: 'tasks/typed-gate-ci', purpose: 'test-results' });
  try {
    execFileSync(
      'gh',
      ['run', 'download', String(runId), '-p', `${TEST_RESULTS_ARTIFACT_PREFIX}*`, '-D', dir],
      boundedExecOptions({ cwd, stdio: ['ignore', 'ignore', 'pipe'], timeout: ghQueryTimeoutMs() }),
    );
    return { ok: true, artifacts: readTestResultsArtifacts(dir) };
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr?.toString().trim();
    const message = stderr || (err instanceof Error ? err.message : String(err));
    return { ok: false, reason: message.slice(0, 240) };
  } finally {
    releaseScratch(dir);
  }
}

/** `test-timings-<os>-<node>-<shard>`, as ci.yml names each unit shard's artifact. */
const ARTIFACT_NAME = /^test-timings-(.+)-(\d+(?:\.\d+)*)-(\d+)$/;

/**
 * Whether `job` ran the tests an artifact records: the job its file names, else
 * the shard its name says. ci.yml names that job `Unit Tests (<os>, [node <node>,
 * ]shard <n>)`, leaving out the default node.
 */
function uploadedBy(artifact: CiTestResultsArtifact, job: CommitCheck): boolean {
  if (artifact.job !== undefined) return job.name === artifact.job;
  const m = ARTIFACT_NAME.exec(artifact.name);
  if (!m) return false;
  const [, os, node, shard] = m;
  return (
    job.name.endsWith(`(${os}, shard ${shard})`) ||
    job.name.endsWith(`(${os}, node ${node}, shard ${shard})`)
  );
}

/** The repo-relative directory of the workspace package named `name`, or null. */
function packageDir(repoRoot: string, name: string): string | null {
  for (const parent of ['packages', 'crates', 'apps']) {
    let entries: string[];
    try {
      entries = readdirSync(join(repoRoot, parent));
    } catch {
      continue;
    }
    for (const entry of entries) {
      try {
        const pkg = JSON.parse(
          readFileSync(join(repoRoot, parent, entry, 'package.json'), 'utf-8'),
        );
        if ((pkg as { name?: unknown }).name === name) return `${parent}/${entry}`;
      } catch {}
    }
  }
  return null;
}

/** Conclusions that do not say a test job failed. */
const NOT_RED: ReadonlySet<string> = new Set(['success', 'skipped', 'cancelled', 'neutral']);

/** The per-file results the green test jobs of one commit uploaded, and why there are none. */
async function readCommitResults(
  sha: string,
  globs: readonly string[],
  repoRoot: string,
  deps: TypedGateCiDeps,
  event?: string,
): Promise<{
  results: { job: string; files: CiTestResults }[];
  /** A green test job ran, and no run kept per-file results. */
  noResults: boolean;
  /** Why no older commit may stand in for this one: a red test job, or results that could not be read. */
  stop?: string;
  problems: string[];
}> {
  const results: { job: string; files: CiTestResults }[] = [];
  const problems: string[] = [];
  const fetched = await (deps.fetchChecks ?? defaultFetchChecks)(sha, repoRoot);
  if (!fetched.ok)
    return { results, noResults: false, stop: fetched.reason, problems: [fetched.reason] };
  const jobs = globs
    .flatMap((glob) => matchingJobRuns(glob, fetched.checks))
    .filter((c) => c.headSha === sha && (event === undefined || c.event === event));
  const green = jobs.filter((c) => c.conclusion === 'success' && c.runId !== undefined);
  const red = jobs.find((c) => c.conclusion !== null && !NOT_RED.has(c.conclusion));
  let stop = red && `job ${red.name}: ${red.conclusion}`;
  if (green.length === 0)
    problems.push(`no green job matches ${globs.join(', ')} on ${sha.slice(0, 12)}`);
  let noResults = green.length > 0;
  for (const runId of [...new Set(green.map((c) => c.runId!))]) {
    const got = await (deps.fetchTestResults ?? defaultFetchTestResults)(runId, repoRoot);
    if (!got.ok && !NO_ARTIFACT.test(got.reason)) {
      noResults = false;
      const why = `downloading run ${runId}'s test results failed (${got.reason})`;
      problems.push(why);
      stop ??= why;
      continue;
    }
    const artifacts = got.ok ? got.artifacts : [];
    if (artifacts.length === 0) {
      problems.push(
        `run ${runId} has no per-file test results; add the CI step that uploads them to the ` +
          `test job (${CI_RESULTS_GUIDE})`,
      );
      continue;
    }
    noResults = false;
    let owned = false;
    for (const artifact of artifacts) {
      // Only the artifact of a job that itself succeeded counts.
      const job = green.find((c) => c.runId === runId && uploadedBy(artifact, c));
      if (!job) continue;
      owned = true;
      results.push({ job: job.name, files: artifact.results });
    }
    if (!owned) {
      const why =
        `artifact ${artifacts[0]!.name} of run ${runId} belongs to no green test job; set "job" in ` +
        `its test-timings.json to the exact name of the job that ran the tests (${CI_RESULTS_GUIDE})`;
      problems.push(why);
      stop ??= why;
    }
  }
  return { results, noResults, ...(stop ? { stop } : {}), problems };
}

/** Collaborators for {@link proveTypedGatesByCi}; defaults read GitHub through `gh`. */
export interface TypedGateCiDeps {
  /** Checks on a commit. */
  fetchChecks?: typeof defaultFetchChecks;
  /** A run's per-shard results artifacts. */
  fetchTestResults?: typeof defaultFetchTestResults;
  /** The newest main commits that contain the merge commit, newest first. */
  laterCommits?: typeof newestMainDescendants;
  /** Main commits in a range that touched some paths. */
  touchingCommits?: typeof listPathTouchingMainCommits;
}

/** What {@link proveTypedGatesByCi} proved, and why it could not look. */
export interface TypedGateCiResult {
  /** Proof text by {@link typedGateProofKey} (task and requirement). */
  proven: Map<string, string>;
  /** Why a hard typed gate was not proven: its command, the CI setup, or a failed read. */
  problems: string[];
}

/**
 * Which of a task's typed test gates the merge commit's green test jobs ran.
 *
 * Only hard (non-advisory) gates that are plain vitest runs in this repository,
 * with no `repo` and no `env` override, are judged. A gate is proven only when
 * every file it names is recorded `passed`, with no failed test and at least
 * `minCount` (default 1) passing, in the results artifact of a unit shard whose
 * own job (`evidence.ciChecks.jobs.tests`, the push list) completed with
 * success on the merge commit. A failed shard's artifact proves nothing. When the
 * merge commit's run kept no results at all, the newest of the last few main
 * commits that kept some decides instead, for test files unchanged since the merge;
 * one with a red test job or unreadable results on the way there proves nothing.
 *
 * @param task - The task as stored.
 * @param storeRoot - CLEO store root (reads `.cleo/project-context.json`).
 * @param repoRoot - Repository work tree for `gh` and package names.
 * @param mergeSha - The merge commit the sweep judges.
 * @param deps - Injected GitHub readers.
 * @returns The proofs, empty when nothing is proven, and why each other gate was not.
 * @example
 * ```ts
 * const { proven } = await proveTypedGatesByCi(task, storeRoot, root, pr.mergeCommitSha);
 * ```
 */
export async function proveTypedGatesByCi(
  task: Pick<Task, 'id' | 'acceptance'>,
  storeRoot: string,
  repoRoot: string,
  mergeSha: string,
  deps: TypedGateCiDeps = {},
): Promise<TypedGateCiResult> {
  const proven = new Map<string, string>();
  const problems: string[] = [];
  const unproven = (why: string): number => problems.push(`typed gates not proven by CI: ${why}`);
  const open = (task.acceptance ?? []).flatMap((item, index) => {
    if (typeof item === 'string' || item.advisory) return [];
    const obstacle = typedGateCiObstacle(item);
    if (obstacle) unproven(`"${item.req ?? item.description}": ${obstacle}`);
    // Another evidence repository's checkout, or other env, is not what this repo's CI ran.
    if (item.repo !== undefined || (item.kind === 'test' && item.env !== undefined)) return [];
    const target = typedGateTestTarget(item);
    if (!target) return [];
    const base = target.filter ? packageDir(repoRoot, target.filter) : '';
    if (base === null) {
      unproven(`no package "${target.filter}" under packages/, crates/ or apps/`);
      return [];
    }
    const files = target.files.map((f) => (base ? `${base}/${f}` : f));
    return [{ index, gate: item, files }];
  });
  if (open.length === 0) return { proven, problems };
  const jobs = readCiChecks(storeRoot).jobs?.tests;
  const globs = jobs === undefined ? [] : Array.isArray(jobs) ? jobs : jobs.push;
  if (globs.length === 0) {
    unproven(
      `evidence.ciChecks.jobs.tests in .cleo/project-context.json names no test job (${CI_RESULTS_GUIDE})`,
    );
    return { proven, problems };
  }
  const own = await readCommitResults(mergeSha, globs, repoRoot, deps);
  let judged = { sha: mergeSha, results: own.results };
  // Only a run that kept no results is looked past: what it did record decides.
  if (own.noResults)
    for (const sha of (deps.laterCommits ?? newestMainDescendants)(
      mergeSha,
      LATER_COMMIT_LIMIT,
      repoRoot,
    )) {
      const { results, stop } = await readCommitResults(sha, globs, repoRoot, deps, 'push');
      if (stop !== undefined) {
        unproven(
          `merge ${mergeSha.slice(0, 12)} has no per-file test results, and the later main commit ` +
            `${sha.slice(0, 12)} does not prove them: ${stop}`,
        );
        return { proven, problems };
      }
      if (results.length === 0) continue;
      judged = { sha, results };
      break;
    }
  const later = judged.sha !== mergeSha;
  if (!later) for (const why of own.problems) unproven(why);
  const at = later
    ? `${judged.sha.slice(0, 12)}, a later main commit that contains merge ${mergeSha.slice(0, 12)}`
    : mergeSha.slice(0, 12);
  for (const { index, gate, files } of open) {
    if (later) {
      // The later run speaks for the gate only while it ran the same test.
      const touched = (deps.touchingCommits ?? listPathTouchingMainCommits)(
        mergeSha,
        judged.sha,
        files,
        repoRoot,
      );
      if (touched === null || touched.length > 0) {
        unproven(
          `merge ${mergeSha.slice(0, 12)} has no per-file test results, and ${files.join(', ')} ` +
            `${touched === null ? 'could not be compared with' : 'changed before'} the later run on ${judged.sha.slice(0, 12)}`,
        );
        continue;
      }
    }
    const min = gate.kind === 'test' && gate.minCount ? gate.minCount : 1;
    const hits = files.map((file) => {
      const hit = judged.results
        .map(({ job, files: map }) => ({ job, r: map[file] }))
        .find(({ r }) => r?.status === 'passed' && r.failed === 0 && r.passed >= min);
      return hit ? `${file}: ${hit.r!.passed} passing in "${hit.job}" on ${at}` : null;
    });
    if (hits.every((h) => h !== null))
      proven.set(typedGateProofKey(task.id, gate, index), hits.join('; '));
    else if (judged.results.length > 0)
      unproven(
        `no green test job recorded ${files.filter((_, i) => hits[i] === null).join(', ')} as passed ` +
          `with at least ${min} passing test${min === 1 ? '' : 's'}${later ? ` on ${at}` : ''}`,
      );
  }
  return { proven, problems };
}
