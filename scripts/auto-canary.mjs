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
/** Joint pull requests hold a canary back until the last one is this old (T16450). */
const MAX_HOLD_MS = 6 * HOUR_MS;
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
function exec(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

/**
 * One tick: finish a tagged canary that has no release run, else tag and start the next one.
 *
 * @param {boolean} dryRun - Print the choice without tagging or dispatching.
 * @param {(cmd: string, args: string[]) => string} [run] - Runs a command; tests replace it.
 */
export function main(dryRun, run = exec) {
  const runs = (workflow, query, jq) =>
    run('gh', [
      'api',
      `repos/{owner}/{repo}/actions/workflows/${workflow}/runs?${query}`,
      ...['--jq', jq],
    ]);
  // A tag created with GITHUB_TOKEN starts no workflow; a dispatch does.
  const dispatch = (version) => {
    const tag = `v${version}`;
    run('gh', ['workflow', 'run', 'release.yml', '--ref', tag, '-f', `version=${version}`]);
  };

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
  // T16450: a canary takes the machines, all Macs included, that a joint pull request waits for.
  const joint = JSON.parse(
    run('gh', [
      ...['run', 'list', '--workflow', 'ci.yml', '--event', 'pull_request', '--limit', '100'],
      ...['--json', 'databaseId,status,headBranch'],
    ]),
  ).find((r) => r.status !== 'completed' && r.headBranch.startsWith('train/'));
  const lastCanary = Number(
    run('git', [
      ...['for-each-ref', '--sort=-creatordate', '--count=1'],
      ...['--format=%(creatordate:unix)', 'refs/tags/v*-canary.*'],
    ]),
  );
  if (joint && Date.now() - lastCanary * 1000 < MAX_HOLD_MS) {
    console.log(
      `No canary: joint pull request run ${joint.databaseId} (${joint.headBranch}) goes first`,
    );
    return;
  }

  const version = nextCanaryVersion(run('git', ['tag', '--list', 'v*']).split('\n'), new Date());
  // A dispatch that failed leaves a tag that hides its commit from the search below.
  const last = version.replace(/\d+$/, (n) => String(Number(n) - 1));
  if (
    !last.endsWith('.0') &&
    runs('release.yml', `branch=v${last}&per_page=1`, '.total_count') === '0'
  ) {
    console.log(
      `${dryRun ? 'Would start' : 'Starting'} v${last}: tagged, but it has no release run`,
    );
    if (!dryRun) dispatch(last);
    return;
  }

  if (Date.now() - lastCanary * 1000 < HOUR_MS) {
    console.log('No canary: the last one was tagged less than an hour ago');
    return;
  }

  const unreleased = run('git', [
    ...['rev-list', '--first-parent', `--max-count=${MAX_CANDIDATES}`],
    // A candidate (T16253) is no release: its commit still gets a canary.
    ...['origin/main', '--not', '--exclude=v*-rc.candidate.*', '--tags=v[0-9]*'],
  ])
    .split('\n')
    .filter(Boolean);
  if (unreleased.length === 0) {
    console.log('No canary: every commit is released');
    return;
  }
  // One list for all candidates, newest run first; jobs are read only for a run that can pass.
  const pushes = JSON.parse(
    runs(
      'ci.yml',
      'event=push&branch=main&per_page=50',
      '[.workflow_runs[] | {id, head_sha, status, conclusion}]',
    ),
  );
  const sha = unreleased.find((candidate) => {
    const push = pushes.find((r) => r.head_sha === candidate);
    let reason;
    if (!push) reason = 'no CI push run';
    else if (push.status !== 'completed') reason = `CI ${push.status}`;
    else if (push.conclusion === 'cancelled') reason = 'CI cancelled';
    // T16450: the version pull request of the release before brings nothing to try.
    else if (
      run('node', ['scripts/ci-detect-version-only.mjs', `${candidate}^1`, candidate]).startsWith(
        'version_only=true',
      )
    )
      reason = 'only version and release files';
    else {
      const jobs = run('gh', [
        ...['api', '--paginate', `repos/{owner}/{repo}/actions/runs/${push.id}/jobs?per_page=100`],
        ...['--jq', '.jobs[] | {name, conclusion}'],
      ]);
      reason = unproven(
        jobs
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      );
    }
    if (reason) console.log(`Skip ${candidate}: ${reason}`);
    return reason === null;
  });
  if (!sha) {
    console.log('No canary: no unreleased commit is fully tested');
    return;
  }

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
  // When this fails the job fails; the next tick starts the tag again.
  dispatch(version);
}

if (isMain(import.meta.url)) main(process.argv.includes('--dry-run'));
