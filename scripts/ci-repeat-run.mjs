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
 * A failed run names its failed tests in the log and the job summary, and prints
 * the end of vitest's output, which alone has the unhandled errors (T16753).
 *
 * @task T14149
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { redactWrittenText } from '../packages/utils/src/redact.ts';
import { canSignalGroup } from './ci-flaky-quarantine.mjs';

/** Most runs one dispatch may ask for. */
export const MAX_REPEAT_RUNS = 200;

/**
 * Longest time (ms) for all runs together. The job stops at 90 minutes, install and build
 * included, and would then discard the output that a hung run has kept. A test sets it shorter.
 */
const LIMIT_MS = Number(process.env.REPEAT_LIMIT_MS) || 75 * 60_000;

/** Most failed tests that one run names. */
const MAX_NAMED = 50;

/** Most lines of vitest's output that a failed run prints. */
const MAX_OUTPUT_LINES = 200;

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
    .replaceAll('`', "'");
  return `\`${shorten(line, max) || '(empty)'}\``;
}

/** At most `max` characters, and no `##[command]`, which the runner reads anywhere in a line. */
function shorten(/** @type {string} */ line, /** @type {number} */ max) {
  const chars = [...line.replaceAll('##[', '## [')];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/**
 * Without colors and secret values. The limit for each line bounds the work of the patterns;
 * the word at the cut goes too, as half a token matches no pattern.
 */
const clean = (/** @type {string} */ text) =>
  redactWrittenText(
    stripVTControlCharacters(text)
      .split(/\r\n|[\r\n]/)
      .map((l) =>
        l.length > 10_000
          ? l.slice(0, 10_000).replace(/\S+$/, '').trimEnd() || '(line too long)'
          : l,
      )
      .join('\n'),
  );

/** {@link clean} for a name or a message: blanks shrink first, so none moves a cut into view. */
const cleanText = (/** @type {unknown} */ text) =>
  clean(
    stripVTControlCharacters(String(text ?? '')).replace(/(?:(?![\r\n])[\s\p{Cc}\p{Cf}])+/gu, ' '),
  ).trim();

/**
 * The end of vitest's output, safe to print in a workflow log.
 *
 * @param {string} output - The output, or its last part.
 * @returns {string[]} Each line starts with `| `, so none is a `::command`.
 */
export function outputTail(output) {
  const lines = clean(output).trimEnd().split('\n').slice(-MAX_OUTPUT_LINES);
  return lines.map((l) => `| ${shorten(l, 500)}`);
}

/**
 * One Markdown list item for each failed test of a vitest JSON report, and for
 * each file that failed outside its tests, such as on an import error.
 *
 * @param {unknown} report - Parsed `--reporter=json` output.
 * @param {string} [root] - The directory that file paths are shown from.
 * @returns {string[]} Safe to print in a workflow log and in a job summary; at most
 *   {@link MAX_NAMED} of them and a line that counts the others.
 */
export function failureLines(report, root = process.cwd()) {
  const r = /** @type {Record<string, unknown>} */ (report ?? {});
  const all = (Array.isArray(r.testResults) ? r.testResults : []).flatMap((f) => {
    if (f?.status !== 'failed') return [];
    const file = codeSpan(relative(root, String(f.name ?? '')), 300);
    const item = (/** @type {string} */ what, /** @type {unknown} */ message) =>
      `- ${what}: ${codeSpan(cleanText(message).split('\n')[0] || 'no message in the report, see the log', 300)}`;
    const lines = (Array.isArray(f.assertionResults) ? f.assertionResults : [])
      .filter((t) => t?.status === 'failed')
      .map((t) =>
        item(`${codeSpan(cleanText(t.fullName), 200)} in ${file}`, t.failureMessages?.[0]),
      );
    if (f.message || lines.length === 0) lines.unshift(item(`${file} failed as a file`, f.message));
    return lines;
  });
  const more = all.length - MAX_NAMED;
  return more > 0 ? [...all.slice(0, MAX_NAMED), `- … and ${more} more`] : all;
}

/** Why a failed run names no failed test. */
function nothingNamed(
  /** @type {unknown} */ report,
  /** @type {string} */ ended = '',
  /** @type {string} */ testName = '',
) {
  const run = `The run failed${ended && ` (${ended})`}`;
  if (!report) return `${run} and left no readable test report: vitest did not finish.`;
  if (ended === 'exit 0')
    return `No test ran${testName && ` with the name pattern ${codeSpan(cleanText(testName), 200)}`}.`;
  return `${run} but its report names no failed test: look for an unhandled error in the log.`;
}

/**
 * Name the failed tests of a failed run in the log and the job summary, or say why none is named.
 *
 * @param {unknown} report - The parsed report, null when there is none.
 * @param {string} [ended] - How the run ended, when known: `exit 1`, `signal SIGKILL`, or that the time ran out.
 * @param {string} [testName] - The name pattern that selected the tests.
 */
function nameFailures(report, ended, testName) {
  const lines = failureLines(report);
  if (lines.length === 0) lines.push(nothingNamed(report, ended, testName));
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

/** The last megabyte of a file, from the start of a line. */
function readEnd(/** @type {string} */ file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - 1024 * 1024);
    const bytes = Buffer.alloc(size - start);
    const text = bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, start));
    return start > 0 ? text.split('\n').slice(1).join('\n') : text;
  } finally {
    closeSync(fd);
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

/**
 * Run pnpm in a process group of its own, and kill the whole group, vitest's workers
 * included, when the time is over.
 *
 * @param {string[]} args - Arguments of pnpm.
 * @param {number} fd - The open file that takes its output.
 * @param {number} ms - The time it has.
 * @returns {Promise<{ status: number | null, ended: string }>} The exit code, and how it ended.
 */
function runPnpm(args, fd, ms) {
  return new Promise((resolve) => {
    let timeUp = false;
    const child = spawn('pnpm', args, { stdio: ['ignore', fd, fd], detached: true });
    const timer = setTimeout(() => {
      timeUp = true;
      try {
        if (canSignalGroup(child.pid)) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // It ended just now; its exit resolves.
      }
    }, ms);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ status: null, ended: error.message });
    });
    child.on('exit', (status, signal) => {
      clearTimeout(timer);
      const how = signal ? `signal ${signal}` : `exit ${status}`;
      const late = `stopped: the time ran out, ${LIMIT_MS / 60_000} minutes for all runs`;
      resolve({ status, ended: timeUp && signal ? late : how });
    });
  });
}

async function main() {
  const deadline = Date.now() + LIMIT_MS;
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
    const args = ['exec', 'vitest', 'run', input.test, '--reporter=default', '--reporter=json'];
    args.push(`--outputFile=${file}`);
    if (testName) args.push('--testNamePattern', testName);
    // Kept in a file, each run over the last: only a failed run prints it, redacted.
    const output = join(out, 'output.log');
    const fd = openSync(output, 'w');
    const { status, ended } = await runPnpm(args, fd, Math.max(1, deadline - Date.now()));
    closeSync(fd);
    // No report counts as zero tests.
    const json = readReport(file);
    const counts = runCounts(json);
    report.iterations.push({ run: i, exitCode: status, ...counts });
    save();
    if (status !== 0 || counts.numFailedTests > 0 || counts.numPassedTests === 0) {
      console.log(`The end of vitest's output:\n${outputTail(readEnd(output)).join('\n')}\n`);
      nameFailures(json, ended, testName);
      fail(
        `run ${i} of ${input.runs} failed (${ended}, ${counts.numFailedTests} failed, ${counts.numPassedTests} passed)`,
      );
    }
    console.log(`repeat-run: run ${i}/${input.runs} passed (${counts.numPassedTests} tests)`);
  }
  console.log(`repeat-run: all ${input.runs} runs of ${input.test} passed`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
