#!/usr/bin/env node
/**
 * The full macOS suite a release rests on (T16445, T16450).
 *
 * Pull requests run only their Mac-specific tests on macOS; macos-main.yml runs
 * the full suite on main once a night. A release needs such a run that is green,
 * not older than 24 hours, on the release commit or an older one, and followed by
 * no Mac-relevant change to the product ({@link PRODUCT}) up to the
 * release commit. It may be the run of a joint branch that is merged by now:
 * ci.yml starts one there once its Linux tests are green (`--ref`, T16537).
 * release.yml calls this script twice (release-prepare.yml makes the first call
 * too, so that the run starts early):
 *
 * - without an argument, first: it finds that run, or one that still waits or
 *   runs, on main or on the release tag, or starts one on that tag, and writes `run=<id>` for the caller to wait for
 *   (empty when the suite is already green).
 * - `--wait <id>`: names the run and its state every three minutes and exits 0
 *   when it ends green. Jobs that only a machine or the network failed run once
 *   more by themselves; any other red run fails the release.
 *
 * A release comes before the full suite, by three more calls:
 *
 * - `--give-way` (release.yml): while the release still builds, cancels a full run when a Mac
 *   job of the release waits for a machine. `--wait` then runs its cancelled jobs again.
 * - `--resume` (release.yml): the same for a release that waits for no full run.
 * - `--after-release` (macos-main.yml, first job): a new run waits for those builds.
 *
 * `--machines` (macos-main.yml, end of the build) writes `machines=5` for the shards, or 3 while
 * another job waits for a Mac.
 *
 * Usage: node scripts/macos-main-fresh.mjs [--ref <branch> | --wait <id> | --give-way | --resume | --after-release | --machines]
 * (`gh` with actions: write; --after-release and --machines only read)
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

/**
 * Where a Mac-relevant change voids an older green run: the code users get, and its tests.
 * Repository tooling, this check included, does not (T16537).
 */
const PRODUCT = ['packages', 'crates'];

/** Between two looks at a run: one API request each. */
const POLL_MS = 180_000;

/**
 * @typedef {{ databaseId: number, status: string, conclusion: string | null, startedAt: string, updatedAt?: string, headBranch?: string, headSha: string }} MacRun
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
 * @param {number} [since] - Start of this release. A run cancelled after it gave way to the
 *   release and goes on when nothing else speaks for the commit.
 * @returns {{ state: 'green' | 'red' | 'wait' | 'start', run?: MacRun }}
 */
export function macosEvidence(runs, now, head, covers, since = Number.POSITIVE_INFINITY) {
  const counting = runs.filter(
    (run) =>
      // A cancelled run says nothing.
      run.conclusion !== 'cancelled' &&
      run.conclusion !== 'skipped' &&
      (run.status !== 'completed' || now - Date.parse(run.startedAt) <= MAX_AGE_HOURS * 3_600_000),
  );
  const run = counting.find((r) => r.headSha === head) ?? counting.find((r) => covers(r.headSha));
  if (run && run.status !== 'completed') return { state: 'wait', run };
  if (run?.conclusion === 'success') return { state: 'green', run };
  if (run?.headSha === head) return { state: 'red', run };
  const stopped = gaveWay(runs, since).find((r) => covers(r.headSha));
  return stopped ? { state: 'wait', run: stopped } : { state: 'start' };
}

/**
 * The runs cancelled at or after that time to give way to a release. One whose branch has a newer
 * run was replaced by it; running it again would cancel the newer one (T16537).
 */
const gaveWay = (/** @type {readonly MacRun[]} */ runs, /** @type {number} */ since) =>
  runs.filter(
    (run) =>
      run.conclusion === 'cancelled' &&
      Date.parse(run.updatedAt ?? '') >= since &&
      !runs.some((r) => r.headBranch === run.headBranch && r.databaseId > run.databaseId),
  );

const gh = (/** @type {string[]} */ ...args) =>
  execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 }).trim();

/** The runs of macos-main.yml, newest first, on any branch or on one. @returns {MacRun[]} */
const macRuns = (/** @type {typeof gh} */ run, /** @type {string[]} */ ...branch) =>
  JSON.parse(
    run(
      ...['run', 'list', '--workflow', 'macos-main.yml', '--limit', '40'],
      ...branch.flatMap((name) => ['--branch', name]),
      ...['--json', 'databaseId,status,conclusion,startedAt,updatedAt,headBranch,headSha'],
    ),
  ).sort(
    (/** @type {MacRun} */ a, /** @type {MacRun} */ b) =>
      Date.parse(b.startedAt) - Date.parse(a.startedAt),
  );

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
  const { darwin, reason } = darwinChange(sha, head, PRODUCT);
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
 * @param {number} [since] - See {@link macosEvidence}.
 * @returns {Promise<number>} Exit code.
 */
export async function find(
  ref,
  head,
  run = gh,
  speaksFor = covers(head),
  pause = () => sleep(5_000),
  since = undefined,
) {
  const runs = macRuns(run);
  const evidence = macosEvidence(runs, Date.now(), head, speaksFor, since);
  const { state } = evidence;
  let found = evidence.run;
  if (state === 'start') {
    // The same question as after the start: `runs` may lack older runs of this branch.
    const known = new Set(macRuns(run, ref).map((r) => r.databaseId));
    run('workflow', 'run', 'macos-main.yml', '--ref', ref);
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
  // After a green one release.yml waits for nothing and continues it (--resume).
  if (since !== undefined && state !== 'green')
    for (const r of gaveWay(runs, since))
      if (r.databaseId !== found?.databaseId)
        console.log(
          `::warning::${runUrl(r.databaseId)} was stopped for this release and stays stopped, because it does not count for it. To continue it: gh run rerun ${r.databaseId} --failed`,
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
 * Wait until the run ends, naming it and its state at every look. A run that
 * gave way to the release goes on, once. When only machines or the network
 * failed, its failed jobs run once more. The job's timeout is the limit.
 *
 * @param {string} id - The run.
 * @param {(...args: string[]) => string} [run] - Calls gh; tests replace it.
 * @param {() => Promise<unknown>} [pause] - Between two looks.
 * @returns {Promise<number>} Exit code.
 */
export async function wait(id, run = gh, pause = () => sleep(POLL_MS)) {
  let resumed = false;
  let repaired = false;
  // The attempt a rerun was asked for: GitHub may go on showing it for a while.
  let left = 0;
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
    if (status === 'completed' && attempt > left) {
      if (conclusion === 'success') return 0;
      if (conclusion === 'cancelled' && !resumed) {
        const red = failed.filter((/** @type {any} */ j) => j.conclusion !== 'cancelled');
        console.log(
          `::notice::It gave way to the builds of a release; continuing it.${red.length > 0 ? ` Already red before that: ${red.map((/** @type {any} */ j) => j.name).join(', ')}` : ''}`,
        );
        run('run', 'rerun', id, '--failed');
        resumed = true;
        left = attempt;
        await pause();
        continue;
      }
      const machines =
        !repaired &&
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
      repaired = true;
      left = attempt;
    }
    await pause();
  }
}

/** The release.yml job that needs every Mac build of a release: once GitHub lists it, they are over. */
export const SUITE_JOB = 'Full macOS suite on main';

/** The jobs of a run that exist so far. @returns {{ name: string, status: string, labels: string[] }[]} */
const jobsOf = (/** @type {typeof gh} */ run, /** @type {string | number} */ id) =>
  JSON.parse(run('api', `repos/{owner}/{repo}/actions/runs/${id}/jobs?per_page=100`)).jobs;

/** Whether a release run still builds. One that waits for another release has no job yet. */
const builds = (/** @type {readonly { name: string }[]} */ jobs) =>
  jobs.length > 0 && !jobs.some((job) => job.name === SUITE_JOB);

const onMac = (/** @type {{ labels: string[] }} */ job) =>
  job.labels.some((label) => label.startsWith('macos'));

/**
 * How many shards of the full suite may run at once: every macOS runner of the account, or three
 * while a job of this repository waits for one, or when GitHub cannot say.
 *
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @returns {3 | 5}
 */
export function machines(run = gh) {
  try {
    const waiting = JSON.parse(run('run', 'list', '--limit', '50', '--json', 'databaseId,status'))
      .filter((/** @type {MacRun} */ r) => r.status !== 'completed')
      .flatMap((/** @type {MacRun} */ r) => jobsOf(run, r.databaseId))
      .filter((/** @type {{ status: string, labels: string[] }} */ j) => j.status === 'queued')
      .some(onMac);
    return waiting ? 3 : 5;
  } catch (err) {
    console.log(`Could not look for waiting Mac jobs: ${String(err).slice(0, 200)}`);
    return 3;
  }
}

/**
 * While this release builds, cancel the full run that holds Mac machines once a Mac job of the
 * release waits for one. Every job waits for a moment, so only the second look in a row counts.
 *
 * @param {string} release - The id of this release run.
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @param {() => Promise<unknown>} [pause] - Between two looks.
 * @returns {Promise<number>} Exit code; always 0, the job's timeout is the limit.
 */
export async function giveWay(release, run = gh, pause = () => sleep(60_000)) {
  let before = new Set();
  const stopped = new Set();
  for (;;) {
    try {
      const jobs = jobsOf(run, release);
      if (jobs.length > 0 && !builds(jobs)) return 0;
      const waiting = jobs.filter((job) => job.status === 'queued' && onMac(job));
      const blocked = waiting.filter((job) => before.has(job.name)).map((job) => job.name);
      before = new Set(waiting.map((job) => job.name));
      if (blocked.length > 0)
        for (const { databaseId, status } of macRuns(run)) {
          if (status === 'completed' || stopped.has(databaseId)) continue;
          if (!jobsOf(run, databaseId).some((j) => j.status === 'in_progress' && onMac(j)))
            continue;
          console.log(
            `::notice::${blocked.join(', ')} waits for a Mac; stopping ${runUrl(databaseId)}`,
          );
          run('run', 'cancel', String(databaseId));
          stopped.add(databaseId);
        }
    } catch (err) {
      console.log(`Looking again: ${String(err).slice(0, 200)}`);
    }
    await pause();
  }
}

/**
 * Continue every full run that gave way, for a release that does not wait for one. Does not wait
 * for their results either.
 *
 * @param {number} since - Start of this release.
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @returns {number} Exit code.
 */
export function resume(since, run = gh) {
  for (const { databaseId } of gaveWay(macRuns(run), since)) {
    run('run', 'rerun', String(databaseId), '--failed');
    console.log(`::notice::Continuing ${runUrl(databaseId)}`);
  }
  return 0;
}

/**
 * Hold a new full run back while a release still builds. A release that waits for this very run
 * is past its builds, so the two never wait for each other.
 *
 * @param {typeof gh} [run] - Calls gh; tests replace it.
 * @param {() => Promise<unknown>} [pause] - Between two looks.
 * @returns {Promise<number>} Exit code; always 0, after 30 looks the run starts anyway.
 */
export async function afterRelease(run = gh, pause = () => sleep(POLL_MS)) {
  for (let i = 0; i < 30; i++) {
    try {
      const releases = JSON.parse(
        run(
          ...['run', 'list', '--workflow', 'release.yml', '--limit', '10'],
          ...['--json', 'databaseId,status'],
        ),
      );
      const building = releases.find(
        (/** @type {MacRun} */ r) => r.status !== 'completed' && builds(jobsOf(run, r.databaseId)),
      );
      if (!building) return 0;
      console.log(`Waiting for the builds of ${runUrl(building.databaseId)}`);
    } catch (err) {
      console.log(`Looking again: ${String(err).slice(0, 200)}`);
    }
    await pause();
  }
  return 0;
}

if (isMain(import.meta.url)) {
  const [flag, id] = process.argv.slice(2);
  const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const release = process.env.GITHUB_RUN_ID;
  const started = () => {
    if (!release) return undefined;
    try {
      return Date.parse(gh('run', 'view', release, '--json', 'startedAt', '--jq', '.startedAt'));
    } catch (err) {
      // Without it a stopped run is not continued; that must not fail a release.
      console.log(`Could not read the start of this run: ${String(err).slice(0, 200)}`);
      return undefined;
    }
  };
  if (flag === '--wait') process.exitCode = await wait(id);
  else if (flag === '--give-way') process.exitCode = await giveWay(release ?? id);
  else if (flag === '--after-release') process.exitCode = await afterRelease();
  else if (flag === '--resume') process.exitCode = resume(started() ?? Number.POSITIVE_INFINITY);
  else if (flag === '--machines') {
    const line = `machines=${machines()}\n`;
    console.log(line);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line);
  }
  // The CI run of a joint branch: no release, so nothing gave way to it.
  else if (flag === '--ref') process.exitCode = await find(id, head);
  else
    process.exitCode = await find(
      tag ?? 'main',
      head,
      gh,
      covers(head),
      () => sleep(5_000),
      started(),
    );
}
