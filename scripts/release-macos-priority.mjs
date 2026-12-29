#!/usr/bin/env node
/**
 * A release never waits behind the scheduled macOS run (T16152).
 *
 * The account runs five macOS jobs at once, and one scheduled `macOS (main)`
 * run fills them for most of an hour. Two callers:
 *
 * - `release` (release.yml, at its start): when a native bundle of this commit
 *   is not in main's cache, the release has to build it on macOS, so every
 *   unfinished scheduled `macOS (main)` run is cancelled. When all bundles are
 *   cached the release needs no macOS runner and nothing is cancelled.
 * - `scheduled` (macos-main.yml, at its start): writes `wait=true` when a
 *   release run has an unfinished macOS job, or the CI run of a joint or release
 *   branch is unfinished (T16425); the scheduled run then ends.
 * - `tip` (macos-main.yml, when the Mac build got its runner, hours later at
 *   times): cancels its own run when main has moved on (T16425).
 *
 * Never fails its job. If GitHub does not answer, the release cancels and the
 * scheduled run starts.
 *
 * Usage: `node scripts/release-macos-priority.mjs <release|scheduled|tip>`
 * Env: `GITHUB_REPOSITORY`, `GH_TOKEN`, `GITHUB_OUTPUT`, `GITHUB_SHA`, `GITHUB_RUN_ID`.
 *
 * @task T16152
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { isMain } from './lib/is-main.mjs';
import { computeNativeSourceHash } from './native-source-hash.mjs';

/** Native source set → cache key prefix of the bundle its workflow saves. */
export const BUNDLE_KEYS = {
  worktree: 'worktree-napi-bundle-v1-',
  cant: 'cant-napi-bundle-v1-',
  warm: 'cleo-warm-bundle-v1-',
  supervisor: 'cleo-supervisor-bundle-v1-',
};

/**
 * @param {string[]} args - `gh` arguments.
 * @returns {string} stdout; a failure throws.
 */
function runGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 });
}

/**
 * Unfinished runs of one workflow, newest 20 looked at.
 *
 * @param {(path: string) => any} api
 * @param {string} workflow - file name
 * @param {string} [filter] - more query parameters
 */
const unfinished = (api, workflow, filter = '') =>
  api(`actions/workflows/${workflow}/runs?per_page=20${filter}`).workflow_runs.filter(
    (run) => run.status !== 'completed',
  );

/**
 * Cancel the scheduled macOS run when this release needs macOS runners.
 *
 * @param {{ repo: string, gh?: (args: string[]) => string, hash?: (set: string) => string }} input
 * @returns {string[]} what was found and done, one line each
 */
export function makeRoom({ repo, gh = runGh, hash = computeNativeSourceHash }) {
  const api = (path) => JSON.parse(gh(['api', `repos/${repo}/${path}`]));
  const missing = Object.entries(BUNDLE_KEYS).filter(([set, prefix]) => {
    try {
      const key = `${prefix}${hash(set)}`;
      const found = api(`actions/caches?ref=refs/heads/main&key=${key}`).actions_caches;
      return !found.some((cache) => cache.key === key);
    } catch {
      return true;
    }
  });
  if (missing.length === 0) return ['All native bundles are cached: no macOS runner needed.'];
  const lines = [`Not in main's cache: ${missing.map(([set]) => set).join(', ')}.`];
  for (const run of unfinished(api, 'macos-main.yml', '&event=schedule')) {
    try {
      gh(['run', 'cancel', String(run.id), '--repo', repo]);
      lines.push(
        `Cancelled the scheduled macOS run ${run.id}; the next one starts within 6 hours.`,
      );
    } catch (err) {
      lines.push(`Could not cancel the scheduled macOS run ${run.id}: ${firstLine(err)}`);
    }
  }
  return lines;
}

/**
 * The release run that still has a macOS job to finish, if any.
 *
 * @param {{ repo: string, gh?: (args: string[]) => string }} input
 * @returns {number | null} run id
 */
export function releaseUsingMacos({ repo, gh = runGh }) {
  const api = (path) => JSON.parse(gh(['api', `repos/${repo}/${path}`]));
  const release = unfinished(api, 'release.yml').find((run) =>
    api(`actions/runs/${run.id}/jobs?per_page=100`).jobs.some(
      (job) => job.status !== 'completed' && job.labels.some((label) => label.startsWith('macos')),
    ),
  );
  return release?.id ?? null;
}

/**
 * The CI run of a joint or release branch that is not finished, if any. Its macOS jobs are
 * listed only once the run knows its shards, so the whole run counts.
 *
 * @param {{ repo: string, gh?: (args: string[]) => string }} input
 * @returns {number | null} run id
 */
export function trainRunning({ repo, gh = runGh }) {
  const api = (path) => JSON.parse(gh(['api', `repos/${repo}/${path}`]));
  for (const status of ['queued', 'in_progress']) {
    const run = unfinished(api, 'ci.yml', `&status=${status}`).find(({ head_branch: branch }) =>
      /^(train|release)\//.test(branch),
    );
    if (run) return run.id;
  }
  return null;
}

/**
 * Cancel this scheduled run when its commit is no longer the tip of main.
 *
 * @param {{ repo: string, sha: string, run: string, gh?: (args: string[]) => string }} input
 * @returns {string | null} the tip that replaced it
 */
export function endIfStale({ repo, sha, run, gh = runGh }) {
  const tip = JSON.parse(gh(['api', `repos/${repo}/commits/main`])).sha;
  if (tip === sha) return null;
  gh(['run', 'cancel', run, '--repo', repo]);
  return tip;
}

/** @param {unknown} err */
const firstLine = (err) => (err instanceof Error ? err.message : String(err)).split('\n')[0];

/** @param {string | undefined} caller */
function main(caller) {
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  try {
    if (caller === 'release') {
      console.log(makeRoom({ repo }).join('\n'));
      return;
    }
    if (caller === 'tip') {
      const { GITHUB_SHA: sha = '', GITHUB_RUN_ID: run = '' } = process.env;
      const tip = endIfStale({ repo, sha, run });
      if (tip) console.log(`::notice::main is at ${tip} now; this scheduled run of ${sha} ends.`);
      return;
    }
    const id = releaseUsingMacos({ repo }) ?? trainRunning({ repo });
    if (id === null) return;
    console.log(`::notice::Run ${id} needs the macOS runners; this scheduled run ends.`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'wait=true\n');
  } catch (err) {
    console.log(`::warning::macOS priority not checked: ${firstLine(err)}`);
  }
}

if (isMain(import.meta.url)) main(process.argv[2]);
