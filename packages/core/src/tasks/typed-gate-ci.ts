/**
 * Merged CI as proof of a typed test gate (T14484).
 *
 * With `evidence.ciSatisfies` on, the merge sweep accepts a typed `test` gate
 * whose test file the merge commit's required CI provably ran green: a
 * successful test job (`evidence.ciChecks.jobs.tests`) on the merge commit
 * whose log shows vitest's passing line for that file, with at least the
 * gate's `minCount` passing tests. A file the logs do not show (a skipped
 * shard, a filtered project, a gate that runs no named file) proves nothing,
 * and the gate keeps needing a run on the merged tree.
 *
 * @task T14484
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { AcceptanceGate, Task } from '@cleocode/contracts';
import {
  type CommitCheck,
  defaultFetchChecks,
  defaultFetchJobLog,
  matchingJobRuns,
  readCiChecks,
} from '../release/ci-evidence.js';
import { typedGateProofKey } from './gate-runner.js';

/** A test file name vitest collects. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** ANSI colour sequences in a GitHub job log. */
const ANSI = /\u001b\[[0-9;]*m/g;

/** The timestamp GitHub prefixes to every job-log line. */
const LOG_TIMESTAMP = /^\d{4}-\d\d-\d\dT\S+Z ?/;

/**
 * vitest's own passing per-file line, exactly as its default reporter prints
 * it (after the log timestamp): `✓  @scope/pkg  path/to/x.test.ts (6 tests | 1 skipped) 18ms`.
 * The two-space separators and the trailing duration are part of the anchor.
 */
const PASS_LINE =
  /^ {0,2}✓ {2}(?:(\S+) {2})?(\S+) \((\d+) tests?((?: \| \d+ (?:skipped|todo))*)\) \d+(?:\.\d+)?m?s$/;

/** vitest's run summary line; per-file lines count only before the last one. */
const SUMMARY_LINE = /^\s*Test Files {2}\d/;

/** The header vitest prints before a test's captured console output. */
const CAPTURED_HEADER = /^\s*(?:stdout|stderr) \|/;

/**
 * Command-line flags that change WHAT a vitest run reports without narrowing
 * which tests of a named file run. Any other flag (`-t`, `--testNamePattern`,
 * `--config`, `--project`, `--shard`, `--exclude`, …) may narrow or redirect the
 * run, so a CI pass of the whole file does not prove the gate.
 */
const NEUTRAL_FLAGS = new Set([
  '--reporter',
  '--outputFile',
  '--run',
  '--silent',
  '--color',
  '--no-color',
  '--filter',
  '-F',
]);

/** The repo-relative test files a typed test gate runs, and the pnpm filter it names. */
export interface TypedGateTestTarget {
  /** Test files, relative to the repository root (or the filtered package). */
  files: string[];
  /** The `--filter` / `-F` package the command runs in, when it names one. */
  filter?: string;
}

/**
 * The test files a typed `test` gate names on its command line.
 *
 * @param gate - The typed gate.
 * @returns The files and filter, or null when the gate is not a test gate, names no
 *   test file, or passes a flag that may narrow the run (`-t`, `--config`, …).
 * @example
 * ```ts
 * typedGateTestTarget({ kind: 'test', command: 'pnpm', args: ['exec', 'vitest', 'run', 'a.test.ts'], expect: 'pass', description: '' });
 * // { files: ['a.test.ts'] }
 * ```
 */
export function typedGateTestTarget(gate: AcceptanceGate): TypedGateTestTarget | null {
  if (gate.kind !== 'test') return null;
  const argv = [...gate.command.split(/\s+/), ...(gate.args ?? [])].filter(Boolean);
  const cwd = gate.cwd ?? '.';
  // A flag that may narrow the run (a name filter, another config) proves nothing here.
  if (argv.some((a) => a.startsWith('-') && !NEUTRAL_FLAGS.has(a.split('=')[0]!))) return null;
  const files = argv
    .filter((a) => !a.startsWith('-') && TEST_FILE.test(a))
    .map((a) => normalize(join(cwd, a)).replace(/^\.\//, ''));
  if (files.length === 0) return null;
  const at = argv.findIndex((a) => a === '--filter' || a === '-F');
  const inline = argv.find((a) => a.startsWith('--filter='));
  const filter = at >= 0 ? argv[at + 1] : inline?.slice('--filter='.length);
  return { files, ...(filter ? { filter } : {}) };
}

/** The npm name of the package at `dir` under `repoRoot`, or null. */
function packageName(repoRoot: string, dir: string): string | null {
  const path = join(repoRoot, dir, 'package.json');
  if (!existsSync(path)) return null;
  try {
    const name = (JSON.parse(readFileSync(path, 'utf-8')) as { name?: unknown }).name;
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

/**
 * The passing-test count vitest's log shows for `file`, or null when no passing
 * line names it. A line names the file when its path equals it, or is its tail
 * under a package directory whose `package.json` name is the line's project label.
 *
 * @param log - A job log (ANSI colour allowed).
 * @param target - The gate's files and filter.
 * @param file - One of `target.files`.
 * @param repoRoot - Repository root, to read package names.
 * @returns The highest passing count on a matching line, or null.
 */
export function passingCountInLog(
  log: string,
  target: TypedGateTestTarget,
  file: string,
  repoRoot: string,
): number | null {
  // Only the run's own per-file lines count: outside a test's captured output,
  // before the last summary line. A test that prints a pass line inside its
  // captured output, or after the summary, cannot forge one.
  const lines = log
    .split('\n')
    .map((raw) => raw.replace(ANSI, '').replace(LOG_TIMESTAMP, '').trimEnd());
  const candidates: number[] = [];
  let lastSummary = -1;
  let captured = false;
  for (const [i, text] of lines.entries()) {
    if (CAPTURED_HEADER.test(text)) captured = true;
    else if (text.trim() === '') captured = false;
    if (captured) continue;
    if (SUMMARY_LINE.test(text)) lastSummary = i;
    else if (PASS_LINE.test(text)) candidates.push(i);
  }
  let best: number | null = null;
  for (const i of candidates) {
    if (i > lastSummary) continue;
    const m = PASS_LINE.exec(lines[i]!);
    if (!m) continue;
    const [, label, path, total, extras] = m;
    if (!path || !TEST_FILE.test(path)) continue;
    let matches: boolean;
    if (target.filter) {
      // A filtered command's file is relative to the package the label names.
      matches = path === file && (label === undefined || label === target.filter);
    } else if (path === file) {
      matches = true;
    } else if (file.endsWith(`/${path}`) && label !== undefined) {
      matches = packageName(repoRoot, file.slice(0, -path.length - 1)) === label;
    } else matches = false;
    if (!matches) continue;
    const notRun = [...(extras ?? '').matchAll(/(\d+) (?:skipped|todo)/g)].reduce(
      (n, x) => n + Number(x[1]),
      0,
    );
    const passed = Number(total) - notRun;
    best = best === null ? passed : Math.max(best, passed);
  }
  return best;
}

/** Collaborators for {@link proveTypedGatesByCi}; defaults read GitHub through `gh`. */
export interface TypedGateCiDeps {
  /** Checks on a commit. */
  fetchChecks?: typeof defaultFetchChecks;
  /** A job's plain-text log. */
  fetchJobLog?: typeof defaultFetchJobLog;
}

/**
 * Which of a task's typed test gates the merge commit's green test jobs ran.
 *
 * Only hard (non-advisory) `test` gates are judged. Each
 * proof names the job and the passing count. A gate is proven only when every
 * file it names has a passing line, in a successful job matching
 * `evidence.ciChecks.jobs.tests` (the push list), with at least `minCount`
 * (default 1) passing tests.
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
    return target ? [{ index, gate: item, target }] : [];
  });
  if (open.length === 0) return proven;
  const jobs = readCiChecks(storeRoot).jobs?.tests;
  const globs = jobs === undefined ? [] : Array.isArray(jobs) ? jobs : jobs.push;
  if (globs.length === 0) return proven;
  const fetched = await (deps.fetchChecks ?? defaultFetchChecks)(mergeSha, repoRoot);
  if (!fetched.ok) return proven;
  const seen = new Set<number>();
  const testJobs: CommitCheck[] = globs
    .flatMap((glob) => matchingJobRuns(glob, fetched.checks))
    .filter(
      (c) =>
        c.headSha === mergeSha && c.conclusion === 'success' && !seen.has(c.id) && seen.add(c.id),
    );
  const counts = new Map<string, { job: string; passed: number }>();
  const key = (index: number, file: string): string => `${index}\u0000${file}`;
  for (const job of testJobs) {
    if (open.every(({ index, target }) => target.files.every((f) => counts.has(key(index, f)))))
      break;
    const log = await (deps.fetchJobLog ?? defaultFetchJobLog)(job.id, repoRoot);
    if (log === null) continue;
    for (const { index, target } of open) {
      for (const file of target.files) {
        const passed = passingCountInLog(log, target, file, repoRoot);
        const prior = counts.get(key(index, file));
        if (passed !== null && (prior === undefined || passed > prior.passed))
          counts.set(key(index, file), { job: job.name, passed });
      }
    }
  }
  for (const { index, gate, target } of open) {
    const min = gate.kind === 'test' && gate.minCount ? gate.minCount : 1;
    const hits = target.files.map((f) => ({ file: f, hit: counts.get(key(index, f)) }));
    if (hits.every(({ hit }) => hit !== undefined && hit.passed >= min))
      proven.set(
        typedGateProofKey(task.id, gate, index),
        hits
          .map(
            ({ file, hit }) =>
              `${file}: ${hit!.passed} passing in "${hit!.job}" on ${mergeSha.slice(0, 12)}`,
          )
          .join('; '),
      );
  }
  return proven;
}
