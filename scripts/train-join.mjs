#!/usr/bin/env node
/**
 * Merge members into a joint branch, only when each one's own tests passed (T16451).
 *
 *   node scripts/train-join.mjs <pull request number | branch>...
 *
 * Run in the worktree of a `train/` branch. Every member's current head on
 * GitHub needs the commit status "Member tests" with `success`. The `commit`
 * mode of `.github/workflows/repeat-run.yml` writes it. When one is missing or
 * red, or the change was measured from a commit that is neither in main nor in
 * this group, nothing is merged and each such member is named. A conflict stops at
 * that member and is left in the worktree to resolve.
 *
 * Afterwards the joined commit goes to a `check/` branch, which starts no CI, and
 * its own check starts there, module budgets included. Push the `train/` branch
 * only when that is green.
 *
 * @task T16451
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** The commit status that repeat-run.yml writes. */
export const MEMBER_TESTS = 'Member tests';

/**
 * Why members may not join.
 *
 * A status counts only for the change it was measured from. Its base must be in
 * main, in the joint branch or in another member; a commit of the member itself
 * would leave out the member's older changes.
 *
 * @param {ReadonlyArray<{ name: string, sha: string, statuses: ReadonlyArray<{ context: string, state: string, description?: string | null, target_url?: string | null }> }>} members -
 *   Each with the newest status per context of its head.
 * @param {readonly string[]} trunks - The commits of main and of the joint branch.
 * @param {(ancestor: string, commit: string) => boolean} contains - Whether `commit` contains `ancestor`.
 * @returns {string[]} One line per refused member; empty when all may join.
 */
export function refusals(members, trunks, contains) {
  return members.flatMap(({ name, sha, statuses }) => {
    const own = statuses.find((s) => s.context === MEMBER_TESTS);
    const base = own?.description?.match(/ base ([0-9a-f]{40})$/)?.[1];
    // A member stacked on this one contains its commits too, so it proves nothing.
    const others = members.map((m) => m.sha).filter((other) => !contains(sha, other));
    let why = 'its own tests did not run';
    if (own && own.state !== 'success') why = `its own tests are red (${own.target_url})`;
    else if (own && !base) why = 'its own tests do not say from which commit they measured';
    else if (own && base) {
      if ([...trunks, ...others].some((commit) => contains(base, commit))) return [];
      why = `its own tests measured only the change since ${base}, which is not in main or this group`;
    }
    return [
      `${name}: ${why} at ${sha}. Run: gh workflow run repeat-run.yml -f commit=${sha} -f base=main`,
    ];
  });
}

function main() {
  const run = (/** @type {string} */ cmd, /** @type {string[]} */ ...args) =>
    execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const names = process.argv.slice(2);
  const branch = run('git', 'branch', '--show-current');
  if (names.length === 0 || !branch.startsWith('train/')) {
    console.error('usage, on a train/ branch: train-join.mjs <pull request number | branch>...');
    return 2;
  }
  const members = names.map((name) => {
    const ref = /^\d+$/.test(name) ? `pull/${name}/head` : `heads/${name}`;
    const { sha } = JSON.parse(run('gh', 'api', `repos/{owner}/{repo}/git/ref/${ref}`)).object;
    const { statuses } = JSON.parse(run('gh', 'api', `repos/{owner}/{repo}/commits/${sha}/status`));
    return { name: /^\d+$/.test(name) ? `#${name}` : name, sha, statuses };
  });
  run('git', 'fetch', '--quiet', 'origin', 'main', ...members.map((m) => m.sha));
  const contains = (/** @type {string} */ ancestor, /** @type {string} */ commit) =>
    spawnSync('git', ['merge-base', '--is-ancestor', ancestor, commit]).status === 0;
  const refused = refusals(members, ['origin/main', 'HEAD'], contains);
  if (refused.length > 0) {
    console.error(`Nothing was merged:\n${refused.join('\n')}`);
    return 1;
  }
  for (const { name, sha, statuses } of members) {
    run('git', 'merge', '--no-ff', '-m', `Merge ${name} into ${branch} (T16058)`, sha);
    const { description } = statuses.find((s) => s.context === MEMBER_TESTS);
    console.log(`merged ${name} at ${sha}: ${description}`);
  }
  const joined = run('git', 'rev-parse', 'HEAD');
  const check = branch.replace(/^train\//, 'check/');
  run('git', 'push', '--quiet', 'origin', `HEAD:refs/heads/${check}`);
  run('gh', 'workflow', 'run', 'repeat-run.yml', '-f', `commit=${joined}`, '-f', 'base=main');
  console.log(`Checking ${joined} on ${check}. Push ${branch} only when that is green.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
