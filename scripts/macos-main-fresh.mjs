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
 *   runs, or starts one, and writes `run=<id>` for the caller to wait for
 *   (empty when the suite is already green). It fails when the run that speaks
 *   for this commit is red.
 * - `--wait <id>`: exits 0 when that run ends green.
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

/** @returns {MacRun[]} */
const macRuns = () =>
  JSON.parse(
    gh(
      ...['run', 'list', '--workflow', 'macos-main.yml', '--branch', 'main', '--limit', '20'],
      ...['--json', 'databaseId,status,conclusion,startedAt,headSha'],
    ),
  );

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

/** Find or start the run; write its id when the release must wait for it. */
async function find() {
  const runs = macRuns();
  const { state, run } = macosEvidence(runs, Date.now(), covers);
  let id = run?.databaseId;
  if (state === 'red') {
    console.log(
      `::error::The full macOS suite is red for this commit (run ${id}). Fix it, or run its failed jobs again (gh run rerun ${id} --failed), then the failed jobs of this one.`,
    );
    return 1;
  }
  if (state === 'start') {
    gh('workflow', 'run', 'macos-main.yml', '--ref', 'main');
    const known = new Set(runs.map((r) => r.databaseId));
    for (let i = 0; id === undefined && i < 12; i++) {
      await sleep(5_000);
      id = macRuns().find((r) => !known.has(r.databaseId))?.databaseId;
    }
    if (id === undefined) {
      console.log('::error::Started the full macOS suite, but its run did not appear.');
      return 1;
    }
  }
  console.log(`::notice::Full macOS suite on main: ${state}, run ${id}`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${state === 'green' ? '' : id}\n`);
  return 0;
}

/** Wait until the run ends; the job's timeout is the limit. */
async function wait(/** @type {string} */ id) {
  for (;;) {
    const { status, conclusion } = JSON.parse(gh('run', 'view', id, '--json', 'status,conclusion'));
    if (status === 'completed') {
      console.log(`Full macOS suite, run ${id}: ${conclusion}`);
      return conclusion === 'success' ? 0 : 1;
    }
    await sleep(POLL_MS);
  }
}

if (isMain(import.meta.url)) {
  const [flag, id] = process.argv.slice(2);
  process.exitCode = flag === '--wait' ? await wait(id) : await find();
}
