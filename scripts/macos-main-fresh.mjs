#!/usr/bin/env node
/**
 * The full macOS suite a release rests on (T16445, T16450).
 *
 * Pull requests run only their Mac-specific tests on macOS; macos-main.yml runs
 * the full suite on main once a night. A release needs such a run that is green,
 * not older than 24 hours, on the release commit or an older one, and followed by
 * no Mac-relevant change up to the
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
 * Which full macOS run speaks for the release commit. A run on that very commit
 * comes before any other, so that a red one is not hidden. A red run on an
 * older commit says nothing about what came after it: the suite starts anew.
 *
 * @param {readonly MacRun[]} runs - Newest first.
 * @param {number} now - Epoch milliseconds.
 * @param {string} head - The release commit.
 * @param {(sha: string) => boolean} covers - Whether that commit is the release commit or an
 *   older one, with no Mac-relevant change between the two.
 * @returns {{ state: 'green' | 'red' | 'wait' | 'start', run?: MacRun }}
 */
export function macosEvidence(runs, now, head, covers) {
  const counting = runs.filter(
    (run) =>
      // A cancelled run says nothing.
      run.conclusion !== 'cancelled' &&
      run.conclusion !== 'skipped' &&
      (run.status !== 'completed' || now - Date.parse(run.startedAt) <= MAX_AGE_HOURS * 3_600_000),
  );
  const run = counting.find((r) => r.headSha === head) ?? counting.find((r) => covers(r.headSha));
  if (!run) return { state: 'start' };
  if (run.status !== 'completed') return { state: 'wait', run };
  if (run.conclusion === 'success') return { state: 'green', run };
  return run.headSha === head ? { state: 'red', run } : { state: 'start' };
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

/**
 * Whether a commit is the release commit or an ancestor of it. A run on a newer
 * commit proves nothing: the fix that made it green is not in this release.
 *
 * @param {string} sha - The commit of a run.
 * @param {string} head - The release commit.
 * @param {typeof gh} [run] - Calls gh; tests replace it. The checkout has no history to ask.
 * @returns {boolean} False when GitHub's answer cannot be read.
 */
export function sameOrOlder(sha, head, run = gh) {
  if (sha === head) return true;
  try {
    const path = `repos/{owner}/{repo}/compare/${sha}...${head}?per_page=1`;
    return ['ahead', 'identical'].includes(run('api', path, '--jq', '.status'));
  } catch {
    return false;
  }
}

/** See {@link macosEvidence}. */
const covers = (/** @type {string} */ head) => (/** @type {string} */ sha) => {
  if (!sameOrOlder(sha, head)) {
    console.log(
      `The run on ${sha.slice(0, 12)} does not count: that commit is not in this release`,
    );
    return false;
  }
  try {
    execFileSync('git', ['fetch', '--quiet', '--depth=1', 'origin', sha], { timeout: 120_000 });
  } catch {
    return false;
  }
  const { darwin, reason } = darwinChange(sha, head);
  if (darwin) console.log(`The run on ${sha.slice(0, 12)} does not count: ${reason}`);
  return !darwin;
};

/**
 * Find or start the run; write its id when the release must wait for it.
 *
 * @param {string} ref - Where a run starts: the release tag, so that it tests the release commit
 *   and not what main gained since, or main.
 * @param {string} head - The release commit.
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @param {(sha: string) => boolean} [speaksFor] - See {@link macosEvidence}.
 * @param {() => Promise<unknown>} [pause] - Between two looks for the new run.
 * @returns {Promise<number>} Exit code.
 */
export async function find(
  ref,
  head,
  run = gh,
  speaksFor = covers(head),
  pause = () => sleep(5_000),
) {
  const runs = macRuns(run, ref);
  const evidence = macosEvidence(runs, Date.now(), head, speaksFor);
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
        `::error::${runUrl(found.databaseId)} tests ${found.headSha}, which does not speak for this commit. Start the release from its tag: gh workflow run release.yml --ref v<version> -f version=<version>`,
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
          `::error::The full macOS suite ended with ${conclusion} (${runUrl(id)}): ${names}. This version is not published. If it was chance, run the failed jobs of that run again (gh run rerun ${id} --failed) and, when they are green, those of this run. If it needs a fix, this version cannot be released: merge the fix, start the suite with gh workflow run macos-main.yml --ref main, and cut the next version.`,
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
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  process.exitCode = flag === '--wait' ? await wait(id) : await find(tag ?? 'main', head);
}
