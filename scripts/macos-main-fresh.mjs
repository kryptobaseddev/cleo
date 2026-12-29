#!/usr/bin/env node
/**
 * The full macOS suite a release rests on (T16445, T16450).
 *
 * Pull requests run only their Mac-specific tests on macOS; macos-main.yml runs
 * the full suite on main once a night. A release needs such a run that is green,
 * not older than 24 hours, and followed by no Mac-relevant change up to the
 * release commit. release.yml calls this script twice (release-prepare.yml makes
 * the first call too, so that the run starts early):
 *
 * - without an argument, first: it finds that run, or one that still waits or
 *   runs, on main or on the release tag, or starts one on that tag, and writes `run=<id>` for the caller to wait for
 *   (empty when the suite is already green).
 * - `--wait <id>`: names the run and its state every three minutes and exits 0
 *   when it ends green. Jobs that only a machine or the network failed run once
 *   more by themselves; any other red run fails the release.
 *
 * Usage: node scripts/macos-main-fresh.mjs [--wait <id>]   (`gh` with actions: write)
 *
 * @task T16445
 * @task T16450
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { darwinChange } from './ci-platform-matrix.mjs';
import { isMain } from './lib/is-main.mjs';

/** A finished run older than this no longer speaks for main. */
export const MAX_AGE_HOURS = 24;

/** Between two looks at a run: one API request each. */
const POLL_MS = 180_000;

/**
 * @typedef {{ databaseId: number, status: string, conclusion: string | null, startedAt: string, headSha: string }} MacRun
 */

/**
 * Which full macOS run speaks for the release commit.
 *
 * @param {readonly MacRun[]} runs - Runs on main, newest first.
 * @param {number} now - Epoch milliseconds.
 * @param {(sha: string) => boolean} covers - Whether no Mac-relevant change lies between that
 *   commit and the release commit.
 * @returns {{ state: 'green' | 'red' | 'wait' | 'start', run?: MacRun }}
 */
export function macosEvidence(runs, now, covers) {
  for (const run of runs) {
    // A cancelled run says nothing about main; look past it.
    if (run.conclusion === 'cancelled' || run.conclusion === 'skipped') continue;
    if (run.status === 'completed' && now - Date.parse(run.startedAt) > MAX_AGE_HOURS * 3_600_000)
      break;
    if (!covers(run.headSha)) continue;
    if (run.status !== 'completed') return { state: 'wait', run };
    return { state: run.conclusion === 'success' ? 'green' : 'red', run };
  }
  return { state: 'start' };
}

const gh = (/** @type {string[]} */ ...args) =>
  execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 }).trim();

/** Runs on main and on `ref`, newest first. @returns {MacRun[]} */
const macRuns = (/** @type {typeof gh} */ run, /** @type {string} */ ref) =>
  [...new Set(['main', ref])]
    .flatMap((branch) =>
      JSON.parse(
        run(
          ...['run', 'list', '--workflow', 'macos-main.yml', '--branch', branch, '--limit', '20'],
          ...['--json', 'databaseId,status,conclusion,startedAt,headSha'],
        ),
      ),
    )
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

/** Whether the checkout has no Mac-relevant change against `sha`; an unknown commit has one. */
function covers(/** @type {string} */ sha) {
  try {
    execFileSync('git', ['fetch', '--quiet', '--depth=1', 'origin', sha], { timeout: 120_000 });
  } catch {
    return false;
  }
  const { darwin, reason } = darwinChange(sha, 'HEAD');
  if (darwin) console.log(`The run on ${sha.slice(0, 12)} does not count: ${reason}`);
  return !darwin;
}

/**
 * Find or start the run; write its id when the release must wait for it.
 *
 * @param {string} ref - Where a run starts: the release tag, so that it tests the release commit
 *   and not what main gained since, or main.
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @param {(sha: string) => boolean} [speaksFor] - See {@link macosEvidence}.
 * @param {() => Promise<unknown>} [pause] - Between two looks for the new run.
 * @returns {Promise<number>} Exit code.
 */
export async function find(ref, run = gh, speaksFor = covers, pause = () => sleep(5_000)) {
  const runs = macRuns(run, ref);
  const evidence = macosEvidence(runs, Date.now(), speaksFor);
  const { state } = evidence;
  let found = evidence.run;
  if (state === 'start') {
    run('workflow', 'run', 'macos-main.yml', '--ref', ref);
    const known = new Set(runs.map((r) => r.databaseId));
    for (let i = 0; found === undefined && i < 12; i++) {
      await pause();
      found = macRuns(run, ref).find((r) => !known.has(r.databaseId));
    }
    if (found === undefined) {
      console.log('::error::Started the full macOS suite, but its run did not appear.');
      return 1;
    }
    if (!speaksFor(found.headSha)) {
      console.log(
        `::error::${runUrl(found.databaseId)} tests ${found.headSha}, and a Mac-relevant change lies between that commit and this one. Start the release from its tag: gh workflow run release.yml --ref v<version> -f version=<version>`,
      );
      return 1;
    }
  }
  console.log(`::notice::Full macOS suite: ${state}, ${runUrl(found?.databaseId)}`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `run=${state === 'green' ? '' : found?.databaseId}\n`,
    );
  return 0;
}

/** The page of a run. */
const runUrl = (/** @type {string | number | undefined} */ id) =>
  `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}`;

/** Steps that only fetch something: when one fails, the network or GitHub did. */
const FETCH_STEP =
  /^(Set up job|Run actions\/|Run pnpm\/action-setup|Run Swatinem\/rust-cache|Run pnpm install|Install ripgrep)/;

/** GitHub's own words for a machine that went away. */
const MACHINE_GONE =
  /^The (self-)?hosted runner\b.*\blost communication with the server|^The runner has received a shutdown signal/;

/**
 * Whether a job failed because a machine or the network did, not on the code.
 *
 * @param {{ steps: readonly { name: string, conclusion: string | null }[] }} job - A failed job.
 * @param {readonly string[]} annotations - Its failure messages.
 * @returns {boolean}
 */
export function machineFailure(job, annotations) {
  if (annotations.some((message) => MACHINE_GONE.test(message))) return true;
  // The first one: a later step that always runs fails after it, for want of its files.
  const failed = job.steps.find((step) => step.conclusion === 'failure');
  return failed !== undefined && FETCH_STEP.test(failed.name);
}

/**
 * Wait until the run ends, naming it and its state at every look. When only
 * machines or the network failed, its failed jobs run once more. The job's
 * timeout is the limit.
 *
 * @param {string} id - The run.
 * @param {(...args: string[]) => string} [run] - Calls gh; tests replace it.
 * @param {() => Promise<unknown>} [pause] - Between two looks.
 * @returns {Promise<number>} Exit code.
 */
export async function wait(id, run = gh, pause = () => sleep(POLL_MS)) {
  let again = false;
  const look = () => {
    try {
      return JSON.parse(run('run', 'view', id, '--json', 'status,conclusion,attempt,jobs'));
    } catch (err) {
      console.log(`Could not read ${runUrl(id)}, looking again: ${String(err).slice(0, 200)}`);
      return null;
    }
  };
  for (;;) {
    const seen = look();
    if (seen === null) {
      await pause();
      continue;
    }
    const { status, conclusion, attempt, jobs } = seen;
    const failed = jobs.filter((/** @type {any} */ j) =>
      ['failure', 'cancelled', 'timed_out'].includes(j.conclusion),
    );
    const names = failed.map((/** @type {any} */ j) => j.name).join(', ');
    const ended = jobs.filter((/** @type {any} */ j) => j.status === 'completed').length;
    console.log(
      `${new Date().toISOString()} Full macOS suite ${runUrl(id)}: ${conclusion || status}, attempt ${attempt}, ${ended} of ${jobs.length} jobs ended${names && `, failed: ${names}`}`,
    );
    // Right after the rerun is asked for, GitHub may still show the first attempt.
    if (status === 'completed' && !(again && attempt === 1)) {
      if (conclusion === 'success') return 0;
      const machines =
        attempt === 1 &&
        failed.length > 0 &&
        failed.every((/** @type {any} */ job) =>
          machineFailure(
            job,
            JSON.parse(run('api', `repos/{owner}/{repo}/check-runs/${job.databaseId}/annotations`))
              .filter((/** @type {any} */ a) => a.annotation_level === 'failure')
              .map((/** @type {any} */ a) => a.message),
          ),
        );
      if (!machines) {
        console.log(
          `::error::The full macOS suite ended with ${conclusion} (${runUrl(id)}): ${names}. If the tests are at fault, fix them on main. If a new commit already fixed it, this run is too old: gh workflow run macos-main.yml --ref main. If it was chance: gh run rerun ${id} --failed. When the suite is green, run the failed jobs of this run again.`,
        );
        return 1;
      }
      console.log(
        `::warning::Only a machine or the network failed (${names}); running those jobs once more.`,
      );
      run('run', 'rerun', id, '--failed');
      again = true;
    }
    await pause();
  }
}

if (isMain(import.meta.url)) {
  const [flag, id] = process.argv.slice(2);
  const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined;
  process.exitCode = flag === '--wait' ? await wait(id) : await find(tag ?? 'main');
}
