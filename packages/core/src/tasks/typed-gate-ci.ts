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
  matchingJobRuns,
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

/** One shard's results artifact: its name (`test-timings-<os>-<node>-<shard>`) and results. */
export interface CiTestResultsArtifact {
  /** The artifact name, which names the shard job that uploaded it. */
  name: string;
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
    const results = (JSON.parse(readFileSync(file, 'utf-8')) as { results?: unknown }).results;
    if (typeof results === 'object' && results !== null)
      artifacts.push({ name, results: results as CiTestResults });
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
 * Whether `job` is the unit shard that uploaded artifact `name`. ci.yml names
 * the job `Unit Tests (<os>, [node <node>, ]shard <n>)`, leaving out the default node.
 */
function uploadedBy(name: string, job: CommitCheck): boolean {
  const m = ARTIFACT_NAME.exec(name);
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

/** Collaborators for {@link proveTypedGatesByCi}; defaults read GitHub through `gh`. */
export interface TypedGateCiDeps {
  /** Checks on a commit. */
  fetchChecks?: typeof defaultFetchChecks;
  /** A run's per-shard results artifacts. */
  fetchTestResults?: typeof defaultFetchTestResults;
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
 * success on the merge commit. A failed shard's artifact proves nothing.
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
  const fetched = await (deps.fetchChecks ?? defaultFetchChecks)(mergeSha, repoRoot);
  if (!fetched.ok) {
    unproven(fetched.reason);
    return { proven, problems };
  }
  const green: CommitCheck[] = globs
    .flatMap((glob) => matchingJobRuns(glob, fetched.checks))
    .filter((c) => c.headSha === mergeSha && c.conclusion === 'success' && c.runId !== undefined);
  if (green.length === 0)
    unproven(`no green job matches ${globs.join(', ')} on ${mergeSha.slice(0, 12)}`);
  const results: { job: string; files: CiTestResults }[] = [];
  for (const runId of [...new Set(green.map((c) => c.runId!))]) {
    const got = await (deps.fetchTestResults ?? defaultFetchTestResults)(runId, repoRoot);
    if (!got.ok && !NO_ARTIFACT.test(got.reason)) {
      unproven(`downloading run ${runId}'s test results failed (${got.reason})`);
      continue;
    }
    const artifacts = got.ok ? got.artifacts : [];
    if (artifacts.length === 0)
      unproven(
        `run ${runId} has no per-file test results; add the CI step that uploads test-timings.json ` +
          `as artifact test-timings-<os>-<node>-<shard> (${CI_RESULTS_GUIDE})`,
      );
    else if (!artifacts.some((a) => green.some((c) => c.runId === runId && uploadedBy(a.name, c))))
      unproven(
        `no green test job of run ${runId} is named for artifact ${artifacts[0]!.name}; the job name ` +
          `must end in "(<os>, shard <n>)" (${CI_RESULTS_GUIDE})`,
      );
    for (const artifact of artifacts) {
      // Only the artifact of a shard whose own job succeeded counts.
      const job = green.find((c) => c.runId === runId && uploadedBy(artifact.name, c));
      if (job) results.push({ job: job.name, files: artifact.results });
    }
  }
  for (const { index, gate, files } of open) {
    const min = gate.kind === 'test' && gate.minCount ? gate.minCount : 1;
    const hits = files.map((file) => {
      const hit = results
        .map(({ job, files: map }) => ({ job, r: map[file] }))
        .find(({ r }) => r?.status === 'passed' && r.failed === 0 && r.passed >= min);
      return hit
        ? `${file}: ${hit.r!.passed} passing in "${hit.job}" on ${mergeSha.slice(0, 12)}`
        : null;
    });
    if (hits.every((h) => h !== null))
      proven.set(typedGateProofKey(task.id, gate, index), hits.join('; '));
    else if (results.length > 0)
      unproven(
        `no green test job recorded ${files.filter((_, i) => hits[i] === null).join(', ')} as passed ` +
          `with at least ${min} passing test${min === 1 ? '' : 's'}`,
      );
  }
  return { proven, problems };
}
