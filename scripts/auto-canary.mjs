#!/usr/bin/env node
/**
 * Tag the newest fully tested main commit as a canary and start release.yml
 * for it (T16071). Run by .github/workflows/auto-canary.yml.
 *
 * It decides only WHAT to release. release.yml checks the tag again
 * (`cleo release verify-tag`) and publishes.
 *
 * Usage: `node scripts/auto-canary.mjs [--dry-run]`
 */

import { execFileSync } from 'node:child_process';
import { isMain } from './lib/is-main.mjs';

const HOUR_MS = 60 * 60 * 1000;
/** Commits looked at per run, newest first. */
const MAX_CANDIDATES = 10;

/**
 * Why a commit's CI jobs do not prove it, or null when they do.
 *
 * The aggregate `CI` job accepts path-skipped jobs. That is right for one
 * push, but main cancels a queued run when a newer push arrives, so a green
 * docs or scripts commit can sit on code no run ever tested. A canary therefore
 * needs the recovery check and the unit tests to have run on this very commit.
 *
 * @param {Array<{ name: string, conclusion: string | null }>} jobs - Jobs of the push run.
 * @returns {string | null} The first missing proof.
 */
export function unproven(jobs) {
  for (const name of ['CI', 'Contracts Dep Lint', 'Continuity Gate']) {
    const conclusion = jobs.find((job) => job.name === name)?.conclusion ?? 'missing';
    if (conclusion !== 'success') return `${name}: ${conclusion}`;
  }
  const units = jobs.filter((job) => job.name.startsWith('Unit Tests ('));
  if (units.length === 0) return 'Unit Tests: missing';
  const bad = units.find((job) => job.conclusion !== 'success');
  return bad ? `${bad.name}: ${bad.conclusion}` : null;
}

/**
 * The next canary: the patch after the month's newest stable tag, numbered
 * after that patch's canaries.
 *
 * @param {string[]} tags - Release tags.
 * @param {Date} now - Current time; the CalVer month is UTC, as in release.yml.
 * @returns {string} Version without a leading `v`.
 */
export function nextCanaryVersion(tags, now) {
  const month = `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}`;
  let patch = 1;
  const canaries = [];
  for (const tag of tags) {
    const m = /^v(\d+\.\d+)\.(\d+)(?:-canary\.(\d+))?$/.exec(tag);
    if (!m || m[1] !== month) continue;
    if (m[3] === undefined) patch = Math.max(patch, Number(m[2]) + 1);
    else canaries.push([Number(m[2]), Number(m[3])]);
  }
  patch = Math.max(patch, ...canaries.map(([p]) => p));
  const last = Math.max(0, ...canaries.filter(([p]) => p === patch).map(([, n]) => n));
  return `${month}.${patch}-canary.${last + 1}`;
}

/**
 * @param {string} cmd - Executable.
 * @param {string[]} args - Arguments.
 * @returns {string} Trimmed stdout; a failure throws.
 */
function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

/**
 * @param {string} sha - Commit on main.
 * @returns {string | null} Why it is not proven, or null.
 */
function unprovenCommit(sha) {
  const { workflow_runs: runs } = JSON.parse(
    run('gh', [
      'api',
      `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=1`,
    ]),
  );
  if (runs.length === 0) return 'no CI push run';
  if (runs[0].status !== 'completed') return `CI ${runs[0].status}`;
  const pages = JSON.parse(
    run('gh', [
      'api',
      '--paginate',
      '--slurp',
      `repos/{owner}/{repo}/actions/runs/${runs[0].id}/jobs?per_page=100`,
    ]),
  );
  return unproven(pages.flatMap((page) => page.jobs));
}

/** @param {boolean} dryRun - Print the choice without tagging. */
function main(dryRun) {
  const active = JSON.parse(
    run('gh', [
      ...['run', 'list', '--workflow', 'release.yml', '--limit', '30'],
      ...['--json', 'databaseId,status,headBranch'],
    ]),
  ).find((r) => r.status !== 'completed');
  if (active) {
    const { databaseId, headBranch, status } = active;
    console.log(`No canary: release run ${databaseId} (${headBranch}) is ${status}`);
    return;
  }

  const lastCanary = Number(
    run('git', [
      ...['for-each-ref', '--sort=-creatordate', '--count=1'],
      ...['--format=%(creatordate:unix)', 'refs/tags/v*-canary.*'],
    ]),
  );
  if (Date.now() - lastCanary * 1000 < HOUR_MS) {
    console.log('No canary: the last one was tagged less than an hour ago');
    return;
  }

  const unreleased = run('git', [
    ...['rev-list', '--first-parent', `--max-count=${MAX_CANDIDATES}`],
    ...['origin/main', '--not', '--tags=v[0-9]*'],
  ])
    .split('\n')
    .filter(Boolean);
  const sha = unreleased.find((candidate) => {
    const reason = unprovenCommit(candidate);
    if (reason) console.log(`Skip ${candidate}: ${reason}`);
    return reason === null;
  });
  if (!sha) {
    console.log('No canary: no unreleased commit is fully tested');
    return;
  }

  const version = nextCanaryVersion(run('git', ['tag', '--list', 'v*']).split('\n'), new Date());
  console.log(`${dryRun ? 'Would release' : 'Releasing'} ${sha} as ${version}`);
  if (dryRun) return;

  const tag = `v${version}`;
  const object = JSON.parse(
    run('gh', [
      ...['api', '-X', 'POST', 'repos/{owner}/{repo}/git/tags'],
      ...['-f', `tag=${tag}`, '-f', `message=Automatic canary ${tag}`],
      ...['-f', `object=${sha}`, '-f', 'type=commit'],
    ]),
  );
  run('gh', [
    ...['api', '-X', 'POST', 'repos/{owner}/{repo}/git/refs'],
    ...['-f', `ref=refs/tags/${tag}`, '-f', `sha=${object.sha}`],
  ]);
  // A tag created with GITHUB_TOKEN starts no workflow; a dispatch does.
  const dispatch = ['workflow', 'run', 'release.yml', '--ref', tag, '-f', `version=${version}`];
  try {
    run('gh', dispatch);
  } catch (err) {
    console.error(`::error::${tag} has no release run. Start it: gh ${dispatch.join(' ')}`);
    throw err;
  }
}

if (isMain(import.meta.url)) main(process.argv.includes('--dry-run'));
