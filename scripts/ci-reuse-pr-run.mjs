#!/usr/bin/env node
/**
 * Decide whether a main push may take over the CI result of the pull request
 * it merged (T16074): only when that run tested exactly this tree, in full.
 *
 * Every fact is read from git or the GitHub API, never from something a run
 * wrote. What a unit shard tested comes from the step name
 * `Full suite on <commit>`, which the shard only reaches with the full suite
 * selected. A pull request that changes CI itself is never taken over, so it
 * cannot write its own proof. Any refusal or error runs everything.
 *
 * Usage (the `changes` job, push to main): `node scripts/ci-reuse-pr-run.mjs`
 * Env: `REUSE` (`on` takes over; anything else only compares), `OUTPUTS` (the
 * path filters and `test_matrix` as JSON), `GITHUB_REPOSITORY`,
 * `GITHUB_RUN_ATTEMPT`. Always exits 0.
 *
 * @task T16074
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { unitTestJobName } from './ci-platform-matrix.mjs';
import { isMain } from './lib/is-main.mjs';

/** Oldest PR run that still counts. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Paths that decide what CI runs. A change to one is always tested on main. */
const CI_PATHS =
  /^(\.github\/|scripts\/ci-|scripts\/lib\/|(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|build\.mjs)$|(.*\/)?vitest[^/]*$)/;

/** Jobs a code change always runs, by check name. */
const CODE_JOBS = [
  'CI',
  'Build (ubuntu-latest)',
  'Post-build Checks',
  'Continuity Gate',
  'Packed CLI and Studio Artifact',
  'Core Bundle Budget (T14257)',
  'Changeset Lint (T13281)',
  'Documentation Coverage (forge-ts)',
];

/** Path filters of the native builds. Only a run outside a PR saves their bundle, and releases use it. */
const NATIVE_FILTERS = ['worktree_napi', 'cant_napi', 'warm_client'];

/** Path filter → the job it starts. A trailing ` /` is a called workflow: all of its jobs. */
export const FILTER_JOBS = {
  scripts: 'Scripts Tests',
  install_deps: 'Packed CLI Install (linux/arm64)',
  supervisor_smoke: 'cleo-supervisor smoke /',
  skills_depth: 'Skills Depth Check /',
  release_matrix: 'Release Pipeline Matrix /',
};

/**
 * @param {string} cmd - Executable.
 * @param {string[]} args - Arguments.
 * @returns {string} Trimmed stdout; a failure throws.
 */
function exec(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

/**
 * The PR run whose result covers HEAD, or why there is none. Throws when git
 * or GitHub cannot answer; the caller treats that as a refusal.
 *
 * @param {{ repo: string, outputs: Record<string, string>, now: number, run?: (cmd: string, args: string[]) => string }} input
 * @returns {{ ok: true, id: number, url: string, tree: string, finished: string } | { ok: false, reason: string }}
 */
export function findPrRun({ repo, outputs, now, run = exec }) {
  const no = (reason) => ({ ok: false, reason });
  const git = (...args) => run('git', args);
  const api = (path) => JSON.parse(run('gh', ['api', `repos/${repo}/${path}`]));

  if (outputs.code !== 'true' || outputs.version_only === 'true')
    return no('main runs no unit tests for this change');
  const native = NATIVE_FILTERS.find((key) => outputs[key] === 'true');
  if (native) return no(`main must build and save the native bundle (${native})`);
  const [, base, head, extra] = git('rev-list', '--parents', '-1', 'HEAD').split(' ');
  if (!base || !head || extra) return no('HEAD is not a merge of one pull request');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const ciPath = git('diff', '--name-only', '--no-renames', base, 'HEAD')
    .split('\n')
    .find((path) => CI_PATHS.test(path));
  if (ciPath) return no(`the change touches CI itself: ${ciPath}`);

  const pr = api(
    `actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=20`,
  ).workflow_runs.sort((a, b) => b.id - a.id)[0];
  if (!pr) return no(`no pull request run for ${head}`);
  if (pr.repository?.full_name !== repo || pr.head_repository?.full_name !== repo)
    return no(`run ${pr.id} is from another repository`);
  if (pr.path !== '.github/workflows/ci.yml' || pr.event !== 'pull_request' || pr.head_sha !== head)
    return no(`run ${pr.id} is not this pull request's ci.yml run`);
  if (pr.status !== 'completed' || pr.conclusion !== 'success')
    return no(`run ${pr.id} is ${pr.conclusion ?? pr.status}`);

  const jobs = [];
  for (let page = 1; ; page++) {
    const body = api(`actions/runs/${pr.id}/jobs?per_page=100&page=${page}`);
    jobs.push(...body.jobs);
    if (body.jobs.length === 0 || jobs.length >= body.total_count) break;
  }
  const shards = JSON.parse(outputs.test_matrix).map(unitTestJobName);
  if (shards.length === 0) return no('main names no unit test shard');
  const needed = [
    ...CODE_JOBS,
    ...shards,
    ...Object.entries(FILTER_JOBS).flatMap(([key, name]) =>
      outputs[key] === 'true' ? [name] : [],
    ),
  ];
  for (const name of needed) {
    const called = name.endsWith(' /');
    // A called workflow may skip a job it does not need, never all of them.
    const found = jobs.filter((job) =>
      called ? job.name.startsWith(name) && job.conclusion !== 'skipped' : job.name === name,
    );
    const bad = found.find((job) => job.conclusion !== 'success');
    if (found.length === 0 || bad)
      return no(`${bad?.name ?? name}: ${bad?.conclusion ?? 'missing'} in run ${pr.id}`);
  }
  const oldest = Math.min(
    ...jobs.filter((job) => shards.includes(job.name)).map((job) => Date.parse(job.completed_at)),
  );
  if (!(now - oldest <= MAX_AGE_MS)) return no(`run ${pr.id} is older than 24 hours`);

  const tested = new Set(
    shards.map((name) => {
      const steps = jobs.find((job) => job.name === name).steps ?? [];
      const step = steps.find((s) => s.conclusion === 'success' && FULL_SUITE.test(s.name));
      return step ? FULL_SUITE.exec(step.name)[1] : null;
    }),
  );
  const [commit] = tested;
  if (tested.size !== 1 || commit === null)
    return no(`run ${pr.id} did not run the full suite on one commit in every shard`);
  const merge = api(`git/commits/${commit}`);
  if (
    merge.sha !== commit ||
    merge.verification?.verified !== true ||
    merge.parents.map((p) => p.sha).join(' ') !== `${base} ${head}` ||
    merge.tree.sha !== tree
  )
    return no(`run ${pr.id} tested another tree (${merge.tree.sha})`);
  return {
    ok: true,
    id: pr.id,
    url: `https://github.com/${repo}/actions/runs/${pr.id}`,
    tree,
    finished: new Date(oldest).toISOString(),
  };
}

/** The step a unit shard reaches only when it runs every test. */
const FULL_SUITE = /^Full suite on ([0-9a-f]{40})$/;

/** Decide, explain in the job summary, and write the job outputs. */
function main() {
  const on = process.env.REUSE === 'on';
  let found;
  try {
    found =
      process.env.GITHUB_RUN_ATTEMPT === '1'
        ? findPrRun({
            repo: process.env.GITHUB_REPOSITORY ?? '',
            outputs: JSON.parse(process.env.OUTPUTS ?? '{}'),
            now: Date.now(),
          })
        : { ok: false, reason: 'a re-run always tests' };
  } catch (err) {
    found = { ok: false, reason: err instanceof Error ? err.message.split('\n')[0] : String(err) };
  }
  let text;
  if (!found.ok) text = `Full run: ${found.reason}.`;
  else if (on) text = `Taken over from PR run ${found.url}, tree ${found.tree}.`;
  else text = `Full run, to compare with PR run ${found.url} of the same tree ${found.tree}.`;
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### PR run reuse (T16074)\n\n${text}\n`);
  if (found.ok && process.env.GITHUB_OUTPUT) {
    const { id, url, tree, finished } = found;
    const lines = [`same_tree_url=${url}`, `tree=${tree}`, `finished=${finished}`];
    if (on) lines.push(`run=${id}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }
}

if (isMain(import.meta.url)) main();
