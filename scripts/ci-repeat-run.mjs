#!/usr/bin/env node
/**
 * Run one test file N times for `.github/workflows/repeat-run.yml` (T14149).
 *
 *   node scripts/ci-repeat-run.mjs validate   # check REPEAT_TEST / REPEAT_RUNS, run nothing
 *   node scripts/ci-repeat-run.mjs run        # validate, then run vitest N times
 *   node scripts/ci-repeat-run.mjs failures <report.json>   # name the failed tests of one report
 *
 * The inputs arrive through the environment, never through a shell: the test
 * path must be a tracked, repo-relative test file (no `..`), and the run count
 * an integer from 1 to 200. Each run is `vitest run <file>` with a JSON report,
 * spawned without a shell, and the first failing run stops the loop with a
 * non-zero exit. `$REPEAT_OUT/repeat-report.json` records the test, the count,
 * the commit and every run's counts; `cleo verify … ci-run:<runId>` reads it
 * to cross-check the run's title (T14149).
 * Branch runs may set REPEAT_TEST_NAME to repeat a particular test; main
 * always runs the whole file so its ci-run evidence keeps the same coverage.
 * A failed run names its failed tests in the log and the job summary (T16753).
 *
 * @task T14149
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { redactWrittenText } from '../packages/utils/src/redact.ts';

/** Most runs one dispatch may ask for. */
export const MAX_REPEAT_RUNS = 200;

/** A repo-relative test file path: no `..`, no leading `/`, a test suffix. */
const TEST_PATH =
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@/-]+\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

/**
 * Validate the dispatch inputs.
 *
 * @param {{ test?: string, runs?: string }} input - Raw inputs.
 * @param {(path: string) => boolean} isTracked - Whether git tracks the path.
 * @returns {{ ok: true, test: string, runs: number } | { ok: false, reason: string }}
 */
export function validateRepeatInputs(input, isTracked) {
  const test = (input.test ?? '').trim();
  if (!TEST_PATH.test(test))
    return {
      ok: false,
      reason: `test must be a repo-relative test file (*.test.ts, *.spec.ts, …) with no "..": got ${JSON.stringify(test)}`,
    };
  if (!isTracked(test)) return { ok: false, reason: `test ${test} is not a tracked file` };
  const raw = (input.runs ?? '').trim();
  if (!/^[0-9]+$/.test(raw))
    return { ok: false, reason: `runs must be an integer: got ${JSON.stringify(raw)}` };
  const runs = Number(raw);
  if (runs < 1 || runs > MAX_REPEAT_RUNS)
    return { ok: false, reason: `runs must be 1-${MAX_REPEAT_RUNS}: got ${runs}` };
  return { ok: true, test, runs };
}

/**
 * Counts of one vitest JSON report.
 *
 * @param {unknown} report - Parsed `--reporter=json` output.
 * @returns {{ numTotalTests: number, numPassedTests: number, numFailedTests: number, files: string[] }}
 */
export function runCounts(report) {
  const r = /** @type {Record<string, unknown>} */ (report ?? {});
  const num = (key) => (typeof r[key] === 'number' ? /** @type {number} */ (r[key]) : 0);
  const files = Array.isArray(r.testResults)
    ? r.testResults.flatMap((f) => (f && typeof f.name === 'string' ? [f.name] : []))
    : [];
  return {
    numTotalTests: num('numTotalTests'),
    numPassedTests: num('numPassedTests'),
    numFailedTests: num('numFailedTests'),
    files,
  };
}

/**
 * Text of a test as one Markdown code span on one line, without secret values.
 *
 * @param {string} text - A test name, a path or a first message line.
 * @param {number} max - Most characters kept.
 * @returns {string}
 */
function codeSpan(text, max) {
  const line = text
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
    .trim()
    .replaceAll('`', "'")
    // The runner reads `##[command]` anywhere in a line, `::command` only at its start.
    .replaceAll('##[', '## [');
  const chars = [...line];
  return `\`${chars.length > max ? `${chars.slice(0, max).join('')}…` : line || '(empty)'}\``;
}

/** Without colors and secret values. The limit bounds the work on a huge message. */
const clean = (/** @type {unknown} */ text) =>
  redactWrittenText(stripVTControlCharacters(String(text ?? '')).slice(0, 10_000)).trim();

/**
 * One Markdown list item for each failed test of a vitest JSON report, and for
 * each file that failed outside its tests, such as on an import error.
 *
 * @param {unknown} report - Parsed `--reporter=json` output.
 * @param {string} [root] - The directory that file paths are shown from.
 * @returns {string[]} Safe to print in a workflow log and in a job summary.
 */
export function failureLines(report, root = process.cwd()) {
  const r = /** @type {Record<string, unknown>} */ (report ?? {});
  return (Array.isArray(r.testResults) ? r.testResults : []).flatMap((f) => {
    if (f?.status !== 'failed') return [];
    const file = codeSpan(relative(root, String(f.name ?? '')), 300);
    const item = (/** @type {string} */ what, /** @type {unknown} */ message) =>
      `- ${what}: ${codeSpan(clean(message).split(/[\r\n]/)[0] || 'no message in the report', 300)}`;
    const lines = (Array.isArray(f.assertionResults) ? f.assertionResults : [])
      .filter((t) => t?.status === 'failed')
      .map((t) => item(`${codeSpan(clean(t.fullName), 200)} in ${file}`, t.failureMessages?.[0]));
    if (f.message || lines.length === 0) lines.unshift(item(`${file} failed as a file`, f.message));
    return lines;
  });
}

/**
 * Name the failed tests of a failed run in the log and the job summary, or say that none is named.
 * Vitest's JSON report holds no unhandled errors; vitest prints them to the log.
 *
 * @param {unknown} report - The parsed report, null when there is none.
 * @param {string} [ended] - How the run ended, when known: `exit 1`, `signal SIGKILL`.
 */
function nameFailures(report, ended) {
  const lines = failureLines(report);
  if (lines.length === 0)
    lines.push(
      `The run failed${ended ? ` (${ended})` : ''} ${
        report
          ? 'but its report names no failed test: look for an unhandled error in the log.'
          : 'and left no readable test report: vitest did not finish.'
      }`,
    );
  const text = `### Failed tests\n\n${lines.join('\n')}\n`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

/** The parsed report, or null when the run did not finish and wrote none. */
function readReport(/** @type {string} */ file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isTrackedInRepo(path) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', path], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function fail(message) {
  console.error(`repeat-run: ${message}`);
  process.exit(1);
}

function main() {
  const mode = process.argv[2];
  if (mode === 'failures') return nameFailures(readReport(process.argv[3] ?? ''));
  const input = validateRepeatInputs(
    { test: process.env.REPEAT_TEST, runs: process.env.REPEAT_RUNS },
    isTrackedInRepo,
  );
  if (!input.ok) fail(input.reason);
  if (process.env.GITHUB_REF && !process.env.GITHUB_REF.startsWith('refs/heads/'))
    fail(`runs only on branch refs, not ${process.env.GITHUB_REF}`);
  const testName = process.env.REPEAT_TEST_NAME?.trim();
  if (testName && process.env.GITHUB_REF === 'refs/heads/main')
    fail('main repeats the full file for ci-run evidence; select a test name on a PR branch');
  if (mode === 'validate') return;
  if (mode !== 'run') fail('usage: ci-repeat-run.mjs validate|run|failures');
  const out = process.env.REPEAT_OUT ?? join(process.cwd(), '.repeat-run');
  mkdirSync(out, { recursive: true });
  const report = {
    test: input.test,
    testName: testName || null,
    runs: input.runs,
    sha: process.env.GITHUB_SHA ?? null,
    runId: process.env.GITHUB_RUN_ID ? Number(process.env.GITHUB_RUN_ID) : null,
    iterations: [],
  };
  const save = () =>
    writeFileSync(join(out, 'repeat-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  for (let i = 1; i <= input.runs; i++) {
    const file = join(out, `run-${i}.json`);
    const args = ['exec', 'vitest', 'run', input.test, '--reporter=json', `--outputFile=${file}`];
    if (testName) args.push('--testNamePattern', testName);
    const child = spawnSync('pnpm', args, { stdio: ['ignore', 'ignore', 'inherit'] });
    // No report counts as zero tests.
    const json = readReport(file);
    const counts = runCounts(json);
    report.iterations.push({ run: i, exitCode: child.status, ...counts });
    save();
    if (child.status !== 0 || counts.numFailedTests > 0 || counts.numPassedTests === 0) {
      nameFailures(json, child.signal ? `signal ${child.signal}` : `exit ${child.status}`);
      fail(
        `run ${i} of ${input.runs} failed (exit ${child.status}, ${counts.numFailedTests} failed, ${counts.numPassedTests} passed)`,
      );
    }
    console.log(`repeat-run: run ${i}/${input.runs} passed (${counts.numPassedTests} tests)`);
  }
  console.log(`repeat-run: all ${input.runs} runs of ${input.test} passed`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
