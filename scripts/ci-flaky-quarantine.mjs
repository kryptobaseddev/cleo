#!/usr/bin/env node
/**
 * Flaky-test quarantine for the CI unit-test shards (T13145).
 *
 * Three flakes in one day (T13130 tarball ESRCH, T13138 affected-packages
 * busy, T13119 exodus-reconcile on macOS) each cost a 20–50 min re-run of a
 * whole CI run. A test that fails and then passes on a re-run says nothing
 * about the change under review, so it no longer blocks CI. It is filed and
 * quarantined instead, and the quarantine is bounded both ways.
 *
 * Subcommands:
 *
 *   run  --log <file> --report <file> [--timings <file>] -- <vitest args...>
 *     Runs `pnpm exec vitest run <vitest args>` with a JSON report.
 *     - --timings: writes the first run's per-file durations there (T14369).
 *     - Exit 0 from vitest: pass.
 *     - A failing test listed in the quarantine: reported, not blocking.
 *     - Any other failing test: its FILES are re-run once (without --shard
 *       or the first run's file filters).
 *       If every one of those tests passes on the re-run it is a flake:
 *       reported, not blocking. A test that fails twice blocks.
 *     - vitest failed without a readable report, or with no failing test in
 *       it (a crash, a heap kill, an unhandled error): blocks, not retried.
 *     It reports test outcomes only: the quarantine's size never fails a
 *     shard (T14257, D11225); `budget` checks it in a job of its own.
 *     The first run's output is teed to --log, so a later step can scan it. The
 *     flakes and quarantined failures go to --report as JSON (no file when
 *     there are none).
 *
 *   budget
 *     More than {@link MAX_QUARANTINE} quarantined tests fails on main's own
 *     runs (push, nightly) and warns on any other, so the quarantine cannot
 *     grow without someone fixing tests. It runs as the `Flaky Quarantine
 *     Budget` job, which is not a required check: a breach is main health,
 *     never a pull request's failed tests (T14257, D11225).
 *
 *   file --reports <dir> --run-url <url> --sha <sha> [--expire]
 *     On main (push or nightly) only. Each reported test gets an open issue
 *     labelled {@link LABEL} (created, or updated with the new observation);
 *     the open issues ARE the quarantine. With --expire (the nightly run), an
 *     issue whose last observation is older than {@link EXPIRE_AFTER_DAYS}
 *     days is closed, so the test leaves quarantine. Never fails the job: a
 *     `gh` error is printed as a warning.
 *
 * The quarantine is read with `gh issue list` (GH_TOKEN). A failure to read it
 * means an empty quarantine, so failures block: the safe direction.
 *
 * @task T13145
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  mergeTimings,
  readModulesFile,
  resultsFromVitestReport,
  timingsFromVitestReport,
  timingsFromWorkerDurations,
} from './ci-duration-shards.mjs';
import {
  impactReport,
  MODULE_MAP_DIR_ENV,
  packModules,
  readModuleLists,
  readsHiddenFiles,
} from './ci-test-impact.mjs';

/** Label of the issues that make up the quarantine. */
export const LABEL = 'flaky-quarantine';

/** Most quarantined tests before CI fails. */
export const MAX_QUARANTINE = 10;

/** Days without a confirmed flake after which a quarantined test leaves quarantine. */
export const EXPIRE_AFTER_DAYS = 14;

/** More files with failing tests than this is a broad failure: it blocks without a re-run. */
export const MAX_RERUN_FILES = 10;

/** Events whose run enforces the quarantine budget (main's own runs). */
const BUDGET_EVENTS = new Set(['push', 'schedule']);

/** The test a whole-file failure (a collect or import error) is recorded as. */
export const WHOLE_FILE = '*';

/** Marker carrying an issue's machine-readable state. */
const MARKER = /<!-- flaky-quarantine (\{.*?\}) -->/s;

/** GitHub's title limit is 256; keep a margin. */
const MAX_TITLE = 240;

/**
 * @typedef {{ file: string, test: string }} TestRef
 * @typedef {{ file: string, test: string, firstSeenAt: string, lastSeenAt: string, observations: number }} QuarantineState
 * @typedef {{ number: number, title: string, body: string, state: QuarantineState | null }} QuarantineIssue
 * @typedef {{ kind: 'flaky' | 'quarantined', file: string, test: string, message: string }} Observation
 */

/** Stable key of a test. */
export const keyOf = (/** @type {TestRef} */ t) => `${t.file}\u0000${t.test}`;

/**
 * Read a vitest (jest-shaped) JSON report into its failing tests.
 *
 * @param {string} raw - The report file's contents.
 * @param {string} repoRoot - Absolute repository root; file paths become relative to it.
 * @returns {{ failures: TestRef[], passed: TestRef[], messages: Map<string, string> } | null}
 *   `null` when the report is not a vitest JSON report. `passed` holds the tests
 *   that ran and passed, plus a {@link WHOLE_FILE} entry for a file that ran at
 *   least one passing test and failed none (a file whose tests were all
 *   skipped did not pass).
 */
export function parseVitestReport(raw, repoRoot) {
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    return null;
  }
  if (report === null || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    return null;
  }
  /** @type {TestRef[]} */
  const failures = [];
  /** @type {TestRef[]} */
  const passed = [];
  const messages = new Map();
  for (const result of report.testResults) {
    if (result === null || typeof result !== 'object' || typeof result.name !== 'string') continue;
    const rel = path.isAbsolute(result.name) ? path.relative(repoRoot, result.name) : result.name;
    const file = rel.split(path.sep).join('/');
    const asserts = Array.isArray(result.assertionResults) ? result.assertionResults : [];
    const failed = asserts.filter((a) => a && a.status === 'failed');
    const ran = asserts.filter((x) => x && x.status === 'passed');
    for (const a of ran) passed.push({ file, test: testName(a) });
    // vitest reports an all-skipped file as 'passed': the whole file counts as
    // passing only when it executed a passing test and failed none (T14521).
    if (ran.length > 0 && failed.length === 0 && result.status === 'passed') {
      passed.push({ file, test: WHOLE_FILE });
    }
    for (const a of failed) {
      const ref = { file, test: testName(a) };
      failures.push(ref);
      const msg = Array.isArray(a.failureMessages) ? String(a.failureMessages[0] ?? '') : '';
      messages.set(keyOf(ref), msg.split('\n')[0].slice(0, 300));
    }
    if (failed.length === 0 && result.status === 'failed') {
      const ref = { file, test: WHOLE_FILE };
      failures.push(ref);
      messages.set(
        keyOf(ref),
        String(result.message ?? '')
          .split('\n')[0]
          .slice(0, 300),
      );
    }
  }
  return { failures, passed, messages };
}

/** A report assertion's test name: its full name, else its title. */
function testName(/** @type {{ fullName?: unknown, title?: unknown }} */ a) {
  return typeof a.fullName === 'string' && a.fullName !== '' ? a.fullName : String(a.title);
}

/**
 * Whether a failing test is quarantined.
 *
 * @param {TestRef} failure
 * @param {readonly TestRef[]} quarantine
 */
export function isQuarantined(failure, quarantine) {
  // Exact: a whole-file entry ('*') excuses only a whole-file failure, never a
  // test that a later change adds to that file (T13145 review).
  return quarantine.some((q) => q.file === failure.file && q.test === failure.test);
}

/**
 * Decide a shard's outcome from its first run and, when it happened, the
 * re-run of the failing files. Every failing test is re-run, quarantined or
 * not (T13145 review):
 *
 * - failed, then PASSED in the re-run's report → `flaky` (a confirmed flake:
 *   not blocking; it files or renews the test's quarantine). A test the re-run
 *   skipped, filtered out or never reported did not pass: it counts as failing
 *   twice, so a re-run that runs nothing can never turn a failure green (T14521);
 * - failed twice and quarantined → `quarantined` (not blocking, but it does
 *   NOT renew the quarantine, so a test that is broken rather than flaky
 *   leaves quarantine within {@link EXPIRE_AFTER_DAYS} days and then blocks);
 * - failed twice otherwise → `blocking`.
 *
 * @param {TestRef[]} first - Failing tests of the first run.
 * @param {readonly TestRef[]} quarantine - Quarantined tests.
 * @param {{ failures: TestRef[], passed: TestRef[] } | null} rerun - The re-run's failing
 *   and passing tests; `null` when there was none or its report was unreadable (then
 *   every failure counts as failing twice).
 * @returns {{ blocking: TestRef[], flaky: TestRef[], quarantined: TestRef[] }}
 */
export function classify(first, quarantine, rerun) {
  const failedAgain = new Set((rerun?.failures ?? []).map(keyOf));
  const passedAgain = new Set((rerun?.passed ?? []).map(keyOf));
  const isFlake = (/** @type {TestRef} */ f) =>
    passedAgain.has(keyOf(f)) && !failedAgain.has(keyOf(f));
  const flaky = first.filter(isFlake);
  const failing = first.filter((f) => !isFlake(f));
  // A test that failed only in the re-run was not in the first failure set;
  // it failed, so it counts as failing.
  for (const f of rerun?.failures ?? []) {
    if (!first.some((r) => keyOf(r) === keyOf(f))) failing.push(f);
  }
  return {
    blocking: failing.filter((f) => !isQuarantined(f, quarantine)),
    flaky,
    quarantined: failing.filter((f) => isQuarantined(f, quarantine)),
  };
}

/**
 * The vitest options a shard may pass, by shape: `value` options take a value
 * (`--opt value` or `--opt=value`), `flag` options take none. Each entry is
 * checked against vitest's own parser (`parseCLI`) in the tests. Anything else
 * is refused by {@link rerunArgs}: vitest's parser lets an unknown option
 * swallow the next word, so guessing could turn a file into an option value or
 * the reverse (T14521).
 */
export const VITEST_OPTIONS = /** @type {const} */ ({
  value: [
    '--bail',
    '--config',
    '-c',
    '--dir',
    '--environment',
    '--hookTimeout',
    '--maxWorkers',
    '--mode',
    '--pool',
    '--project',
    '--reporter',
    '--retry',
    '--root',
    '-r',
    '--shard',
    '--testNamePattern',
    '-t',
    '--testTimeout',
  ],
  flag: ['--allowOnly', '--globals', '--hideSkippedTests', '--passWithNoTests', '--run'],
});

const VALUE_OPTIONS = new Set(VITEST_OPTIONS.value);
const FLAG_OPTIONS = new Set(VITEST_OPTIONS.flag);

/**
 * The first run's vitest args for the re-run: every option with its value,
 * minus `--shard` (either form) and minus the positional file filters, since
 * the re-run names its own files. Keeping the first run's filters re-ran the
 * whole file-level affected set (T14366) on one runner, unsharded, for every
 * flake (T14521).
 *
 * @param {readonly string[]} args
 * @returns {string[]}
 * @throws {Error} on an option outside {@link VITEST_OPTIONS}, a value option
 *   without its value, or `--`: the args cannot be split safely.
 */
export function rerunArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) continue; // a positional file filter
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq === -1 ? a : a.slice(0, eq);
    if (VALUE_OPTIONS.has(name)) {
      const parts = eq === -1 ? [a, args[i + 1]] : [a];
      if (eq === -1) {
        if (i + 1 >= args.length || args[i + 1].startsWith('-'))
          throw new Error(`vitest option ${a} has no value`);
        i++;
      }
      if (name !== '--shard') out.push(...parts);
      continue;
    }
    if (FLAG_OPTIONS.has(name) && eq === -1) {
      out.push(a);
      continue;
    }
    throw new Error(
      `cannot split vitest argument ${a} for the re-run: not a known option shape (VITEST_OPTIONS)`,
    );
  }
  return out;
}

/**
 * Read an issue's quarantine state from its body marker.
 *
 * @param {{ number: number, title: string, body?: string | null }} issue
 * @returns {QuarantineIssue}
 */
export function parseIssue(issue) {
  const body = issue.body ?? '';
  const match = MARKER.exec(body);
  let state = null;
  if (match) {
    try {
      const parsed = JSON.parse(match[1]);
      if (typeof parsed.file === 'string' && typeof parsed.test === 'string') state = parsed;
    } catch {
      state = null;
    }
  }
  return { number: issue.number, title: issue.title, body, state };
}

/** The issue title for a test. */
export function titleOf(/** @type {TestRef} */ t) {
  const title = `flaky: ${t.file} > ${t.test}`;
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}

/**
 * The body of a quarantine issue.
 *
 * @param {QuarantineState} state
 * @param {string} note - The latest observation, one line.
 */
export function bodyOf(state, note) {
  return [
    `\`${state.test}\` in \`${state.file}\` failed in CI and then passed on a re-run: a flake.`,
    '',
    `While this issue is open the test is **quarantined**: a failure of it that also fails its re-run does not block CI (scripts/ci-flaky-quarantine.mjs, T13145). Only a confirmed flake (fail, then pass) renews the quarantine; ${EXPIRE_AFTER_DAYS} days without one close this issue automatically, and the test blocks again. Close it by hand once the flake is fixed. Main CI fails while more than ${MAX_QUARANTINE} tests are quarantined. Only issues github-actions files count, and only while their title names the test and no one else has edited the body: an edit by anyone else ends the quarantine.`,
    '',
    `Confirmed flakes: ${state.observations} (first ${state.firstSeenAt}, last ${state.lastSeenAt}).`,
    `Latest: ${note}`,
    '',
    // `>` is escaped so no test name can end the comment early.
    `<!-- flaky-quarantine ${JSON.stringify(state).replace(/>/g, '\\u003e')} -->`,
  ].join('\n');
}

/**
 * Plan the issue writes for a set of observations.
 *
 * @param {readonly Observation[]} observations
 * @param {readonly QuarantineIssue[]} open - Open quarantine issues.
 * @param {string} now - ISO timestamp.
 * @param {string} note - Run URL and SHA, for the observation line.
 * @returns {{ create: Array<{ title: string, body: string }>, update: Array<{ number: number, body: string }> }}
 */
export function planFiling(observations, open, now, note) {
  /** @type {Map<string, Observation>} */
  const byKey = new Map();
  // A confirmed flake in any shard outranks a quarantined test failing twice in another.
  for (const o of observations) {
    if (byKey.get(keyOf(o))?.kind !== 'flaky') byKey.set(keyOf(o), o);
  }
  const create = [];
  const update = [];
  for (const [key, o] of byKey) {
    const issue = open.find((i) => i.state !== null && keyOf(i.state) === key);
    const line = `${o.kind} on ${note}${o.message ? `: ${o.message}` : ''}`;
    if (o.kind === 'quarantined') {
      // Failing twice is not a flake: record it, never renew the quarantine.
      if (issue?.state) {
        update.push({
          number: issue.number,
          body: bodyOf(
            issue.state,
            `${line} (failed its re-run too; the quarantine is not renewed)`,
          ),
        });
      }
      continue;
    }
    if (issue?.state) {
      const state = {
        ...issue.state,
        lastSeenAt: now,
        observations: issue.state.observations + 1,
      };
      update.push({ number: issue.number, body: bodyOf(state, line) });
    } else {
      const state = {
        file: o.file,
        test: o.test,
        firstSeenAt: now,
        lastSeenAt: now,
        observations: 1,
      };
      create.push({ title: titleOf(o), body: bodyOf(state, line) });
    }
  }
  return { create, update };
}

/**
 * Open quarantine issues to close: no observation for {@link EXPIRE_AFTER_DAYS}
 * days, and none in this run.
 *
 * @param {readonly QuarantineIssue[]} open
 * @param {ReadonlySet<string>} observedNow - Keys observed in this run.
 * @param {Date} now
 * @param {number} [days]
 */
export function planExpiry(open, observedNow, now, days = EXPIRE_AFTER_DAYS) {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  return open.filter((i) => {
    if (i.state === null || observedNow.has(keyOf(i.state))) return false;
    const last = Date.parse(i.state.lastSeenAt);
    return Number.isFinite(last) && last < cutoff;
  });
}

// ── I/O ──────────────────────────────────────────────────────────────────────

/** Run `gh <args>` (FLAKY_QUARANTINE_GH names a stand-in, for tests); returns stdout, or `null` on any failure. */
function gh(/** @type {string[]} */ args) {
  const r = spawnSync(process.env.FLAKY_QUARANTINE_GH || 'gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  if (r.status !== 0) {
    console.warn(
      `::warning::gh ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.error?.message || '').trim()}`,
    );
    return null;
  }
  return r.stdout;
}

/** Whether an issue author is the GitHub Actions bot (as `gh` reports it). */
const isActionsBot = (/** @type {{ login?: string, is_bot?: boolean } | undefined} */ author) =>
  author?.is_bot === true && /^(app\/)?github-actions(\[bot\])?$/.test(author.login ?? '');

/**
 * @typedef {object} IssueRow
 * @property {number} number
 * @property {string} title
 * @property {string | null} [body]
 * @property {{ login?: string, is_bot?: boolean }} [author]
 * @property {{ login?: string, is_bot?: boolean } | null} [editor] - Who last edited
 *   the body; null when it was never edited.
 */

/**
 * The quarantine from issue rows. Only issues the GitHub Actions bot filed
 * count (a collaborator's label is not a CI bypass, T13145 review). The body
 * carries the state that names the quarantined test, and anyone with triage
 * access can edit a body, so an issue counts only while no one but the bot
 * has edited it and its title still names the test its state names: a forged
 * state would otherwise quarantine any test. Each test counts once; the
 * oldest issue wins and later ones are `duplicates`.
 *
 * @param {IssueRow[]} rows
 * @returns {{ issues: QuarantineIssue[], duplicates: Array<{ number: number, of: number }> }}
 */
export function trustedIssues(rows) {
  const issues = [];
  const duplicates = [];
  /** @type {Map<string, number>} */
  const firstByKey = new Map();
  for (const row of [...rows].sort((a, b) => a.number - b.number)) {
    if (!isActionsBot(row.author)) continue;
    if (row.editor && !isActionsBot(row.editor)) continue;
    const issue = parseIssue(row);
    if (issue.state === null || row.title !== titleOf(issue.state)) continue;
    const first = firstByKey.get(keyOf(issue.state));
    if (first !== undefined) {
      duplicates.push({ number: issue.number, of: first });
      continue;
    }
    firstByKey.set(keyOf(issue.state), issue.number);
    issues.push(issue);
  }
  return { issues, duplicates };
}

/**
 * GraphQL for the open quarantine issues. `gh issue list --json` cannot report
 * who last edited a body; `editor` can (null when never edited).
 */
const OPEN_ISSUES_QUERY = `query($owner: String!, $repo: String!, $label: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(labels: [$label], states: OPEN, first: 100, after: $endCursor) {
      nodes { number title body author { __typename login } editor { __typename login } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/**
 * Turn `gh api graphql --jq '...nodes[]'` output (one issue per line) into
 * issue rows. A GraphQL actor is a bot when its type is `Bot`.
 *
 * @param {string} out
 * @returns {IssueRow[]}
 */
export function rowsFromGraphql(out) {
  /** @param {{ __typename?: string, login?: string } | null | undefined} actor */
  const actor = (actor) =>
    actor ? { login: actor.login, is_bot: actor.__typename === 'Bot' } : null;
  return out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const node = JSON.parse(line);
      return {
        number: node.number,
        title: node.title,
        body: node.body,
        author: actor(node.author) ?? undefined,
        editor: actor(node.editor),
      };
    });
}

/** The open quarantine issues, or `null` when they cannot be read. */
function readOpenIssues() {
  const out = gh([
    'api',
    'graphql',
    '--paginate',
    '-F',
    'owner={owner}',
    '-F',
    'repo={repo}',
    '-f',
    `label=${LABEL}`,
    '-f',
    `query=${OPEN_ISSUES_QUERY}`,
    '--jq',
    '.data.repository.issues.nodes[]',
  ]);
  if (out === null) return null;
  try {
    return trustedIssues(rowsFromGraphql(out));
  } catch {
    return null;
  }
}

function argValue(/** @type {string[]} */ argv, /** @type {string} */ name) {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

/**
 * A line of vitest's output that reports an error outside any test: the
 * `Unhandled Errors` section or the `Errors  N error(s)` summary line. The
 * JSON report does not carry these, so the output is the only evidence.
 */
export const UNHANDLED_LINE = /Unhandled (Errors?|Rejection)|^\s*Errors\s+\d+\s+errors?\b/;

/** Strip ANSI colour codes, so a coloured line matches too. */
const plain = (/** @type {string} */ line) => line.replace(/\x1b\[[0-9;]*m/g, '');

/**
 * Silence (ms) after which a vitest run is declared hung (T14902). Every test
 * file prints a line when it finishes, and one file is bounded by testTimeout
 * and hookTimeout (2 min each) per test, so ten quiet minutes is a hang. Before
 * this a hung shard sat until the 55-minute job timeout, which also discarded
 * the job log (T14776 shard 6, T14864 shard 2).
 */
export const HANG_SILENCE_MS = Number(process.env.FLAKY_HANG_SILENCE_MS) || 10 * 60_000;

/**
 * Whether the group led by pid may be signalled (T14915): an integer above 1 that is not this
 * process. The detached child leads its own group; anything else (an unset or stale pid) must not
 * turn into a SIGKILL to the runner's own group. Mirrors canSignalGroup in core's safe-signal.ts,
 * which a plain .mjs script cannot import.
 *
 * @param {number | undefined} pid - The group leader's pid.
 * @returns {boolean} Whether process.kill(-pid, sig) is safe to send.
 */
export function canSignalGroup(pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid;
}

/** How often (ms) the watchdog looks at the clock. */
const HANG_POLL_MS = Number(process.env.FLAKY_HANG_POLL_MS) || 15_000;

/** The reporter that names the test files in flight when vitest goes silent. */
const HANG_REPORTER = fileURLToPath(new URL('./vitest-hang-reporter.mjs', import.meta.url));

/** Where the hang reporter writes each file's worker time, beside the JSON report. */
const durationsFile = (/** @type {string} */ reportPath) => `${reportPath}.durations`;

/** Free-memory fraction below which the runner is starved (T14902: "lost communication" shards). */
export const MEMORY_FLOOR = Number(process.env.FLAKY_MEMORY_FLOOR) || 0.04;

/** Consecutive low-memory polls before the run is killed. */
const MEMORY_POLLS = Number(process.env.FLAKY_MEMORY_POLLS) || 3;

/**
 * MemAvailable / MemTotal from a /proc/meminfo-style file (Linux), or null
 * where there is none. FLAKY_MEMINFO_FILE names a stand-in, for tests.
 *
 * @param {string} [file]
 */
export function freeMemoryFraction(file = process.env.FLAKY_MEMINFO_FILE || '/proc/meminfo') {
  try {
    const text = readFileSync(file, 'utf8');
    const total = Number(/MemTotal:\s+(\d+)/.exec(text)?.[1]);
    const avail = Number(/MemAvailable:\s+(\d+)/.exec(text)?.[1]);
    return total > 0 && Number.isFinite(avail) ? avail / total : null;
  } catch {
    return null;
  }
}

/**
 * The free-memory fraction macOS reports as "System-wide memory free
 * percentage: N%" (memory_pressure), or null when it is not in the output.
 *
 * @param {string} text
 */
export function parseMemoryPressure(text) {
  const m = /System-wide memory free percentage:\s+(\d+(?:\.\d+)?)%/.exec(text);
  return m ? Number(m[1]) / 100 : null;
}

/**
 * The runner's free-memory fraction on Linux (/proc/meminfo) or macOS
 * (memory_pressure; the OOM check did nothing on macOS before, T14902 nit 4),
 * or null where neither is available. FLAKY_MEMORY_PRESSURE_COMMAND names a
 * stand-in command (JSON array), for tests.
 *
 * @param {NodeJS.Platform} [platform]
 */
export function runnerFreeMemoryFraction(platform = process.platform) {
  const linux = freeMemoryFraction();
  if (linux !== null || platform !== 'darwin') return linux;
  const override = process.env.FLAKY_MEMORY_PRESSURE_COMMAND;
  const cmd = override ? JSON.parse(override) : ['memory_pressure'];
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 && r.stdout ? parseMemoryPressure(r.stdout) : null;
}

/**
 * Every process descended from root (root included), from 'ps -eo pid=,ppid='.
 * A process that left its parent's process group (pnpm 12 runs vitest in a
 * group of its own) is still found this way (T14902 nit 2).
 *
 * @param {number} root
 * @param {string} [psOutput] stand-in 'ps' output, for tests
 */
export function processTree(root, psOutput) {
  const out = psOutput ?? spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '';
  /** @type {Map<number, number[]>} */
  const kids = new Map();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const seen = new Set([root]);
  const stack = [root];
  while (stack.length > 0) {
    const pid = /** @type {number} */ (stack.pop());
    for (const k of kids.get(pid) ?? [])
      if (!seen.has(k)) {
        seen.add(k);
        stack.push(k);
      }
  }
  return [...seen];
}

/**
 * Kill a hung vitest and everything it started: the process group, then every
 * descendant by pid, children before parents are gone... descendants first so a
 * parent cannot orphan them into a new group before they are listed.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function killHungTree(child) {
  const tree = child.pid ? processTree(child.pid) : [];
  for (const pid of tree.reverse()) {
    if (!canSignalGroup(pid)) continue; // never init or this runner
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  try {
    if (canSignalGroup(child.pid)) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * What to print when vitest hung: the test files still running (from the hang
 * reporter's state file) and the process table, so the log names the culprit.
 *
 * @param {string} stateFile
 * @param {number} silentMs
 */
export function describeHang(stateFile, silentMs, reason = '') {
  const lines = [
    reason
      ? '::error::vitest was killed as hung: ' + reason
      : '::error::vitest printed nothing for ' +
        Math.round(silentMs / 1000) +
        's and was killed as hung.',
  ];
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    const running = Array.isArray(state.running) ? state.running : [];
    if (running.length === 0)
      lines.push(
        'No test file was running (a hang outside any file: setup, teardown or the pool).',
      );
    for (const r of running)
      lines.push(
        'Still running after ' +
          Math.round((Date.now() - r.startedAt) / 1000) +
          's' +
          (r.phase === 'loading' ? ' (still loading)' : '') +
          ': ' +
          r.file,
      );
  } catch {
    lines.push('No hang state was recorded (the reporter never saw a file queued).');
  }
  const ps = spawnSync('ps', ['-eo', 'pid,ppid,etime,pcpu,rss,args', '--sort=-rss'], {
    encoding: 'utf8',
  });
  if (ps.status === 0)
    lines.push(
      'Process table (node/vitest/pnpm only):',
      ...ps.stdout
        .split('\n')
        .filter((l, i) => i === 0 || /node|vitest|pnpm|git/.test(l))
        .slice(0, 40)
        .map((l) => l.slice(0, 200)),
    );
  return lines.join('\n');
}

/**
 * Run vitest once; tee its output to 'log' when given. A run that prints
 * nothing for {@link HANG_SILENCE_MS} is killed and reported as hung (T14902).
 *
 * @param {readonly string[]} command - Executable and leading args ('pnpm exec vitest run').
 * @param {readonly string[]} args
 * @param {string} reportPath
 * @param {string | undefined} log
 * @returns {Promise<{ code: number, unhandled: boolean, hung: boolean, hangReport: string }>}
 *   exit code (signals map to 1), whether the output reported an error outside any
 *   test, and whether the watchdog killed a silent run
 */
function runVitest(command, args, reportPath, log) {
  const stateFile = reportPath + '.hang-state.json';
  const full = [
    ...command.slice(1),
    ...args,
    '--reporter=default',
    '--reporter=json',
    '--reporter=' + HANG_REPORTER,
    '--outputFile.json=' + reportPath,
  ];
  return new Promise((resolve) => {
    const child = spawn(command[0], full, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: {
        ...process.env,
        VITEST_HANG_STATE: stateFile,
        VITEST_FILE_DURATIONS: durationsFile(reportPath),
      },
    });
    const sink = log ? createWriteStream(log) : null;
    let unhandled = false;
    let hung = false;
    let hangReport = '';
    let lastOutput = Date.now();
    /** @type {Record<'out' | 'err', string>} */
    const partial = { out: '', err: '' };
    const scan = (/** @type {'out' | 'err'} */ which, /** @type {string} */ text) => {
      const lines = (partial[which] + text).split('\n');
      partial[which] = lines.pop() ?? '';
      if (!unhandled && lines.some((l) => UNHANDLED_LINE.test(plain(l)))) unhandled = true;
    };
    let lowMemory = 0;
    let lowestFree = 1;
    const watchdog = setInterval(() => {
      if (hung) return;
      const silent = Date.now() - lastOutput;
      const free = runnerFreeMemoryFraction();
      if (free !== null) lowestFree = Math.min(lowestFree, free);
      lowMemory = free !== null && free < MEMORY_FLOOR ? lowMemory + 1 : 0;
      const starved = lowMemory >= MEMORY_POLLS;
      if (silent < HANG_SILENCE_MS && !starved) return;
      hung = true;
      hangReport = describeHang(
        stateFile,
        silent,
        starved
          ? 'the runner is out of memory (' +
              Math.round((free ?? 0) * 1000) / 10 +
              '% available for ' +
              lowMemory +
              ' checks); a starved runner drops the job ("lost communication") and its log'
          : '',
      );
      console.log('\n' + hangReport + '\n');
      sink?.write('\n' + hangReport + '\n');
      // The whole tree, not only the process group: vitest's workers and a vitest
      // that pnpm put in its own group must not outlive it (T14902 nit 2).
      killHungTree(child);
    }, HANG_POLL_MS);
    child.stdout.on('data', (chunk) => {
      lastOutput = Date.now();
      process.stdout.write(chunk);
      sink?.write(chunk);
      scan('out', String(chunk));
    });
    child.stderr.on('data', (chunk) => {
      lastOutput = Date.now();
      process.stdout.write(chunk);
      sink?.write(chunk);
      scan('err', String(chunk));
    });
    child.on('close', (code) => {
      clearInterval(watchdog);
      if (lowestFree < 1)
        console.log(`Lowest available memory: ${Math.round(lowestFree * 100)}% of the runner.`);
      for (const rest of Object.values(partial)) {
        if (!unhandled && UNHANDLED_LINE.test(plain(rest))) unhandled = true;
      }
      const done = () => resolve({ code: hung ? 124 : (code ?? 1), unhandled, hung, hangReport });
      // Wait for the log to flush: the caller may exit right after.
      if (sink) sink.end(done);
      else done();
    });
    child.on('error', () => {
      clearInterval(watchdog);
      resolve({ code: 127, unhandled, hung, hangReport });
    });
  });
}

/** A hung run blocks: the files that were running are in the summary, and it is not retried. */
function reportHang(/** @type {string} */ hangReport) {
  summary(
    '### Unit tests hung\n\nvitest was killed as hung (T14902): silent for ' +
      Math.round(HANG_SILENCE_MS / 60_000) +
      ' minutes, or the runner ran out of memory. It is not retried: a hang is not a flake. The test files still running:\n\n' +
      '' +
      hangReport
        .split('\n')
        .filter((l) => l.startsWith('Still running') || l.startsWith('No '))
        .map((l) => '- ' + l)
        .join('\n'),
  );
  return 1;
}

/** `pnpm exec vitest run`, or the JSON array in FLAKY_VITEST_COMMAND (tests). */
function vitestCommand() {
  const override = process.env.FLAKY_VITEST_COMMAND;
  if (override) {
    const parsed = JSON.parse(override);
    if (Array.isArray(parsed) && parsed.every((p) => typeof p === 'string') && parsed.length > 0)
      return parsed;
  }
  return ['pnpm', 'exec', 'vitest', 'run'];
}

function summary(/** @type {string} */ text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: 'a' });
    } catch {
      // best effort
    }
  }
}

const list = (/** @type {TestRef[]} */ refs) =>
  refs.map((r) => `- \`${r.file}\` > ${r.test.replace(/[\r\n]+/g, ' ')}`).join('\n');

/** GitHub keeps at most this many error annotations per step. */
const MAX_ANNOTATIONS = 10;

/**
 * Name the blocking failures in error annotations, which `gh api` reads
 * without the log (T15983): one per file, the last naming the files left over.
 */
function annotate(/** @type {TestRef[]} */ refs, /** @type {Map<string, string>} */ messages) {
  const escapeData = (/** @type {string} */ s) =>
    plain(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const property = (/** @type {string} */ s) =>
    escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
  const files = [...new Set(refs.map((r) => r.file))];
  const extra = files.slice(MAX_ANNOTATIONS);
  files.slice(0, MAX_ANNOTATIONS).forEach((file, i) => {
    const lines = refs
      .filter((r) => r.file === file)
      .map((r) => `${r.test}: ${messages.get(keyOf(r)) ?? ''}`);
    if (i === MAX_ANNOTATIONS - 1 && extra.length > 0)
      lines.unshift(`Also failing: ${extra.join(', ')}`);
    console.log(
      `::error file=${property(file)},title=${property(`Failing tests in ${file}`)}::${escapeData(lines.join('\n'))}`,
    );
  });
}

/**
 * Print what the test impact map would have run in this shard. Report only: a
 * problem here is a warning and never changes the result.
 */
function reportImpact(
  /** @type {string} */ raw,
  /** @type {Record<string, number>} */ ran,
  /** @type {string} */ repoRoot,
) {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return;
  try {
    const modules = readModulesFile(process.env.VITEST_SHARD_TIMINGS);
    if (Object.keys(modules).length === 0) {
      console.log('Test impact map: main has no module lists yet.');
      return;
    }
    // A pull_request checks out its merge commit: its first parent is the base.
    const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
    const { text, missed } = impactReport({
      changed: diff.stdout.split('\n').filter(Boolean),
      ran,
      failed: [...new Set((parseVitestReport(raw, repoRoot)?.failures ?? []).map((f) => f.file))],
      modules,
      hidden: (t) => readsHiddenFiles(readFileSync(path.join(repoRoot, t), 'utf8')),
    });
    summary(text);
    if (missed.length > 0)
      console.warn(`::warning::The test impact map would have skipped: ${missed.join(', ')}`);
  } catch (err) {
    console.warn(
      `::warning::No test impact report: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** The `run` subcommand. */
async function runCommand(/** @type {string[]} */ argv) {
  const sep = argv.indexOf('--');
  const own = sep === -1 ? argv : argv.slice(0, sep);
  const vitestArgs = sep === -1 ? [] : argv.slice(sep + 1);
  const log = argValue(own, '--log');
  const reportOut = argValue(own, '--report');
  const timingsOut = argValue(own, '--timings');
  const repoRoot = process.cwd();
  const work = mkdtempSync(path.join(tmpdir(), 'flaky-quarantine-'));
  const command = vitestCommand();

  const firstReport = path.join(work, 'first.json');
  const moduleDir = path.join(work, 'modules');
  if (timingsOut) {
    mkdirSync(moduleDir);
    process.env[MODULE_MAP_DIR_ENV] = moduleDir;
  }
  const firstRun = await runVitest(command, vitestArgs, firstReport, log);
  delete process.env[MODULE_MAP_DIR_ENV];
  // T14369: per-file durations for the duration-balanced shards (ci-duration-shards.mjs).
  // T14484: beside them, each file's outcome from the same report, which the
  // merge sweep reads to prove a typed test gate's file ran green.
  if (timingsOut && existsSync(firstReport)) {
    const raw = readFileSync(firstReport, 'utf8');
    const durations = durationsFile(firstReport);
    const files = mergeTimings([
      timingsFromVitestReport(raw, repoRoot),
      existsSync(durations)
        ? timingsFromWorkerDurations(readFileSync(durations, 'utf8'), repoRoot)
        : {},
    ]);
    const results = resultsFromVitestReport(raw, repoRoot);
    const modules = packModules(readModuleLists(moduleDir, repoRoot));
    writeFileSync(timingsOut, `${JSON.stringify({ files, results, modules })}\n`);
    reportImpact(raw, files, repoRoot);
    const slowest = Object.entries(files)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([file, ms]) => `    ${(ms / 1000).toFixed(1)}s  ${file.replace(/[\r\n]/g, ' ')}`);
    if (slowest.length) summary(`### Slowest test files in this shard\n\n${slowest.join('\n')}\n`);
  }

  if (firstRun.hung) return reportHang(firstRun.hangReport);

  const open = readOpenIssues();
  const quarantine = (open?.issues ?? []).flatMap((i) => (i.state ? [i.state] : []));
  if (open === null)
    console.warn(
      '::warning::The flaky quarantine could not be read; no failure is quarantined in this run.',
    );
  const first = existsSync(firstReport)
    ? parseVitestReport(readFileSync(firstReport, 'utf8'), repoRoot)
    : null;
  if (firstRun.unhandled) {
    // An error outside any test is unattributable even when some failures are
    // attributable: a re-run of the failing files would hide it.
    summary(
      "### Unit tests reported an error outside any test\n\nvitest's output has an `Unhandled Errors` section or an `Errors` summary line. It cannot be attributed to a test, so it is not retried.",
    );
    if (first) annotate(first.failures, first.messages);
    return firstRun.code === 0 ? 1 : firstRun.code;
  }
  if (firstRun.code === 0) return 0;

  if (first === null || first.failures.length === 0) {
    summary(
      `### Unit tests failed without an attributable test\n\nvitest exited ${firstRun.code} ${first === null ? 'without a readable JSON report' : 'with no failing test in its report'} (a crash, a heap or signal kill, or an unhandled error). Not retried.`,
    );
    return firstRun.code;
  }

  const files = [...new Set(first.failures.map((f) => f.file))];
  if (files.length > MAX_RERUN_FILES) {
    summary(
      `### ${files.length} files have failing tests\n\nMore than ${MAX_RERUN_FILES}: a broad failure, not a flake. Not retried.\n\n${list(first.failures)}`,
    );
    annotate(first.failures, first.messages);
    return 1;
  }
  console.log(
    `\nRe-running ${files.length} file(s) with failing tests once (T13145):\n${files.join('\n')}\n`,
  );
  /** @type {string[]} */
  let kept;
  try {
    kept = rerunArgs(vitestArgs);
  } catch (err) {
    summary(
      `### The failing files could not be re-run\n\n${err instanceof Error ? err.message : String(err)}. Not retried, so the failures block.\n\n${list(first.failures)}`,
    );
    annotate(first.failures, first.messages);
    return firstRun.code === 0 ? 1 : firstRun.code;
  }
  const rerunReport = path.join(work, 'rerun.json');
  const rerunRun = await runVitest(command, [...kept, ...files], rerunReport, undefined);
  if (rerunRun.hung) return reportHang(rerunRun.hangReport);
  if (rerunRun.unhandled) {
    summary(
      '### The re-run reported an error outside any test\n\nNot attributable to a test, so it blocks.',
    );
    annotate(first.failures, first.messages);
    return 1;
  }
  const rerun = existsSync(rerunReport)
    ? parseVitestReport(readFileSync(rerunReport, 'utf8'), repoRoot)
    : null;
  const outcome = classify(first.failures, quarantine, rerun);
  const messages = new Map([...first.messages, ...(rerun?.messages ?? [])]);

  /** @type {Observation[]} */
  const observations = [
    ...outcome.flaky.map((f) => ({
      kind: /** @type {const} */ ('flaky'),
      ...f,
      message: messages.get(keyOf(f)) ?? '',
    })),
    ...outcome.quarantined.map((f) => ({
      kind: /** @type {const} */ ('quarantined'),
      ...f,
      message: messages.get(keyOf(f)) ?? '',
    })),
  ];
  if (reportOut && observations.length > 0)
    writeFileSync(reportOut, `${JSON.stringify({ observations }, null, 2)}\n`);
  if (outcome.flaky.length > 0)
    summary(
      `### Flaky tests (failed, then passed on a re-run; not blocking)\n\n${list(outcome.flaky)}`,
    );
  if (outcome.quarantined.length > 0)
    summary(
      `### Quarantined tests that failed their re-run too (not blocking; the quarantine is not renewed)\n\n${list(outcome.quarantined)}`,
    );
  if (outcome.blocking.length > 0) {
    summary(`### Failing tests (failed on the re-run too)\n\n${list(outcome.blocking)}`);
    annotate(outcome.blocking, messages);
    return 1;
  }
  return 0;
}

/** The `budget` subcommand: the quarantine's size, apart from any test outcome (T14257). */
function budgetCommand() {
  const open = readOpenIssues();
  if (open === null) {
    console.warn('::warning::The flaky quarantine could not be read; its budget is unchecked.');
    return 0;
  }
  const quarantine = open.issues.flatMap((i) => (i.state ? [i.state] : []));
  if (quarantine.length <= MAX_QUARANTINE) {
    console.log(`Flaky quarantine: ${quarantine.length} of at most ${MAX_QUARANTINE}.`);
    return 0;
  }
  const text = `### Flaky quarantine over budget\n\n${quarantine.length} tests are quarantined (most ${MAX_QUARANTINE}). Fix flaky tests and close their \`${LABEL}\` issues.\n\n${list(quarantine)}`;
  // Fails on main (push, nightly), where the quarantine grows; any other run
  // only warns, so one bad day on main never reads as a pull request's fault.
  if (BUDGET_EVENTS.has(process.env.GITHUB_EVENT_NAME ?? '')) {
    summary(text);
    return 1;
  }
  summary(`${text}\n\n(Warning only on a ${process.env.GITHUB_EVENT_NAME || 'local'} run.)`);
  return 0;
}

/** The `file` subcommand: never fails the job. */
function fileCommand(/** @type {string[]} */ argv) {
  const dir = argValue(argv, '--reports');
  const runUrl = argValue(argv, '--run-url') ?? 'unknown run';
  const sha = (argValue(argv, '--sha') ?? '').slice(0, 12);
  const expire = argv.includes('--expire');
  /** @type {Observation[]} */
  const observations = [];
  if (dir && existsSync(dir)) {
    const walk = (/** @type {string} */ d) => {
      for (const name of readdirSync(d)) {
        const p = path.join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith('.json')) {
          try {
            const parsed = JSON.parse(readFileSync(p, 'utf8'));
            if (Array.isArray(parsed.observations)) observations.push(...parsed.observations);
          } catch {
            console.warn(`::warning::Unreadable flaky report ${p}`);
          }
        }
      }
    };
    walk(dir);
  }
  const open = readOpenIssues();
  if (open === null) {
    console.warn('::warning::The flaky quarantine could not be read; nothing filed.');
    return 0;
  }
  const now = new Date();
  const plan = planFiling(observations, open.issues, now.toISOString(), `${sha} (${runUrl})`);
  if (plan.create.length > 0) {
    gh([
      'label',
      'create',
      LABEL,
      '--color',
      'FBCA04',
      '--description',
      'Quarantined flaky test (T13145)',
      '--force',
    ]);
  }
  for (const c of plan.create)
    gh(['issue', 'create', '--title', c.title, '--body', c.body, '--label', LABEL]);
  for (const u of plan.update) gh(['issue', 'edit', String(u.number), '--body', u.body]);
  // Two main runs that saw the same new flake each filed it: keep the oldest.
  for (const d of open.duplicates) {
    gh(['issue', 'close', String(d.number), '--comment', `Duplicate of #${d.of} (T13145).`]);
  }
  let closed = 0;
  if (expire) {
    // Only a confirmed flake keeps a test in quarantine; failing twice does not.
    const observed = new Set(observations.filter((o) => o.kind === 'flaky').map(keyOf));
    for (const issue of planExpiry(open.issues, observed, now)) {
      if (
        gh([
          'issue',
          'close',
          String(issue.number),
          '--comment',
          `No confirmed flake in ${EXPIRE_AFTER_DAYS} days: this test leaves quarantine and blocks again when it fails (T13145).`,
        ]) !== null
      )
        closed++;
    }
  }
  console.log(
    `Flaky quarantine: ${plan.create.length} filed, ${plan.update.length} updated, ${closed} expired.`,
  );
  return 0;
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === 'run') return runCommand(rest);
  if (sub === 'budget') return budgetCommand();
  if (sub === 'file') return fileCommand(rest);
  console.error(
    'usage: ci-flaky-quarantine.mjs run --log <f> --report <f> [--timings <f>] -- <vitest args> | budget | file --reports <dir> --run-url <u> --sha <s> [--expire]',
  );
  return 2;
}

/** Longest wait (ms) for the reader to take the queued output. */
const DRAIN_LIMIT_MS = Number(process.env.FLAKY_DRAIN_LIMIT_MS) || 30_000;

/**
 * Exit once the reader took all queued output. A pipe is written
 * asynchronously and process.exit drops what is still queued, which cut the
 * failure details out of the CI step log (T15983). A reader that stays open but
 * never reads gets {@link DRAIN_LIMIT_MS}, then the same exit code.
 */
function exitAfterOutput(/** @type {number} */ code) {
  setTimeout(() => process.exit(code), DRAIN_LIMIT_MS);
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(exitAfterOutput, (err) => {
    console.error(err);
    exitAfterOutput(1);
  });
}
