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
 * merge commit and its run's artifacts record the file as `passed` with no
 * failed test and at least the gate's `minCount` passing tests. No artifact,
 * no record of the file, or a command that is not a plain vitest run of its
 * files proves nothing, and the gate keeps needing a run on the merged tree.
 *
 * @task T14484
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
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

/** The repo-relative test files a typed test gate runs, and the pnpm filter it names. */
export interface TypedGateTestTarget {
  /** Test files, relative to the repository root (or the filtered package). */
  files: string[];
  /** The `--filter` / `-F` package the command runs in, when it names one. */
  filter?: string;
}

/**
 * The test files of a typed `test` gate that is a plain vitest run of them:
 * `[pnpm [--filter <pkg>] [exec] | npx] vitest [run] <files…> [reporting flags]`.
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
  if (gate.kind !== 'test') return null;
  const argv = [...gate.command.split(/\s+/), ...(gate.args ?? [])].filter(Boolean);
  let i = 0;
  let filter: string | undefined;
  if (argv[i] === 'pnpm') {
    i++;
    for (;;) {
      if ((argv[i] === '--filter' || argv[i] === '-F') && argv[i + 1]) {
        filter = argv[i + 1];
        i += 2;
      } else if (argv[i]?.startsWith('--filter=')) {
        filter = argv[i]!.slice('--filter='.length);
        i++;
      } else break;
    }
    if (argv[i] === 'exec') i++;
  } else if (argv[i] === 'npx') i++;
  if (argv[i] !== 'vitest') return null;
  i++;
  if (argv[i] === 'run') i++;
  const rest = argv.slice(i);
  if (rest.some((a) => (a.startsWith('-') ? !NEUTRAL_FLAG.test(a) : !TEST_FILE.test(a))))
    return null;
  const cwd = gate.cwd ?? '.';
  const files = rest
    .filter((a) => !a.startsWith('-'))
    .map((a) => normalize(join(cwd, a)).replace(/^\.\//, ''));
  if (files.length === 0) return null;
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

/** Per-file results by repo-relative path, one map per shard artifact. */
export type CiTestResults = Record<string, CiTestFileResult>;

/**
 * Download a run's `test-timings-*` artifacts and read their `results` maps.
 *
 * @param runId - The workflow run.
 * @param cwd - Repository work tree for `gh`.
 * @returns One results map per artifact that has one, or null when none can be read.
 */
export async function defaultFetchTestResults(
  runId: number,
  cwd: string,
): Promise<CiTestResults[] | null> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) return null;
  const dir = allocateScratch({ owner: 'tasks/typed-gate-ci', purpose: 'test-results' });
  try {
    execFileSync(
      'gh',
      ['run', 'download', String(runId), '-p', `${TEST_RESULTS_ARTIFACT_PREFIX}*`, '-D', dir],
      boundedExecOptions({ cwd, stdio: 'ignore', timeout: ghQueryTimeoutMs() }),
    );
    const maps: CiTestResults[] = [];
    for (const name of readdirSync(dir)) {
      const file = join(dir, name, 'test-timings.json');
      if (!existsSync(file)) continue;
      const results = (JSON.parse(readFileSync(file, 'utf-8')) as { results?: unknown }).results;
      if (typeof results === 'object' && results !== null) maps.push(results as CiTestResults);
    }
    return maps.length > 0 ? maps : null;
  } catch {
    return null;
  } finally {
    releaseScratch(dir);
  }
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
  /** A run's per-file results artifacts. */
  fetchTestResults?: typeof defaultFetchTestResults;
}

/**
 * Which of a task's typed test gates the merge commit's green test jobs ran.
 *
 * Only hard (non-advisory) gates that are plain vitest runs are judged. A gate is
 * proven only when every file it names is recorded `passed`, with no failed test
 * and at least `minCount` (default 1) passing, in the results artifacts of a run
 * whose test job (`evidence.ciChecks.jobs.tests`, the push list) succeeded on
 * the merge commit.
 *
 * @param task - The task as stored.
 * @param storeRoot - CLEO store root (reads `.cleo/project-context.json`).
 * @param repoRoot - Repository work tree for `gh` and package names.
 * @param mergeSha - The merge commit the sweep judges.
 * @param deps - Injected GitHub readers.
 * @returns Proof text by {@link typedGateProofKey} (task and requirement); empty when nothing is proven.
 * @example
 * ```ts
 * const proven = await proveTypedGatesByCi(task, storeRoot, root, pr.mergeCommitSha);
 * ```
 */
export async function proveTypedGatesByCi(
  task: Pick<Task, 'id' | 'acceptance'>,
  storeRoot: string,
  repoRoot: string,
  mergeSha: string,
  deps: TypedGateCiDeps = {},
): Promise<Map<string, string>> {
  const proven = new Map<string, string>();
  const open = (task.acceptance ?? []).flatMap((item, index) => {
    if (typeof item === 'string' || item.advisory) return [];
    const target = typedGateTestTarget(item);
    if (!target) return [];
    const base = target.filter ? packageDir(repoRoot, target.filter) : '';
    if (base === null) return [];
    const files = target.files.map((f) => (base ? `${base}/${f}` : f));
    return [{ index, gate: item, files }];
  });
  if (open.length === 0) return proven;
  const jobs = readCiChecks(storeRoot).jobs?.tests;
  const globs = jobs === undefined ? [] : Array.isArray(jobs) ? jobs : jobs.push;
  if (globs.length === 0) return proven;
  const fetched = await (deps.fetchChecks ?? defaultFetchChecks)(mergeSha, repoRoot);
  if (!fetched.ok) return proven;
  const green: CommitCheck[] = globs
    .flatMap((glob) => matchingJobRuns(glob, fetched.checks))
    .filter((c) => c.headSha === mergeSha && c.conclusion === 'success' && c.runId !== undefined);
  const runIds = [...new Set(green.map((c) => c.runId!))];
  const results: { runId: number; files: CiTestResults }[] = [];
  for (const runId of runIds) {
    const maps = await (deps.fetchTestResults ?? defaultFetchTestResults)(runId, repoRoot);
    for (const files of maps ?? []) results.push({ runId, files });
  }
  if (results.length === 0) return proven;
  for (const { index, gate, files } of open) {
    const min = gate.kind === 'test' && gate.minCount ? gate.minCount : 1;
    const hits = files.map((file) => {
      const hit = results
        .map(({ runId, files: map }) => ({ runId, r: map[file] }))
        .find(({ r }) => r?.status === 'passed' && r.failed === 0 && r.passed >= min);
      return hit
        ? `${file}: ${hit.r!.passed} passing in run ${hit.runId} on ${mergeSha.slice(0, 12)}`
        : null;
    });
    if (hits.every((h) => h !== null))
      proven.set(typedGateProofKey(task.id, gate, index), hits.join('; '));
  }
  return proven;
}
