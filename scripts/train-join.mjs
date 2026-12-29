#!/usr/bin/env node
/**
 * Merge members into a joint branch, only when each one's own tests passed (T16451).
 *
 *   node scripts/train-join.mjs <pull request number | branch>...
 *
 * Run in the worktree of a `train/` branch. Every member's current head on
 * GitHub needs the commit status "Member tests" with `success`. The `commit`
 * mode of `.github/workflows/repeat-run.yml` writes it. When one is missing or
 * red, nothing is merged and each such member is named. A conflict stops at that
 * member and is left in the worktree to resolve. Pushes nothing.
 *
 * @task T16451
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** The commit status that repeat-run.yml writes. */
export const MEMBER_TESTS = 'Member tests';

/**
 * Why members may not join.
 *
 * @param {ReadonlyArray<{ name: string, sha: string, statuses: ReadonlyArray<{ context: string, state: string, target_url?: string | null }> }>} members -
 *   Each with the newest status per context of its head.
 * @returns {string[]} One line per refused member; empty when all may join.
 */
export function refusals(members) {
  return members.flatMap(({ name, sha, statuses }) => {
    const own = statuses.find((s) => s.context === MEMBER_TESTS);
    if (own?.state === 'success') return [];
    const why = own ? `its own tests are red (${own.target_url})` : 'its own tests did not run';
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
  const refused = refusals(members);
  if (refused.length > 0) {
    console.error(`Nothing was merged:\n${refused.join('\n')}`);
    return 1;
  }
  for (const { name, sha } of members) {
    run('git', 'fetch', '--quiet', 'origin', sha);
    run('git', 'merge', '--no-ff', '-m', `Merge ${name} into ${branch} (T16058)`, sha);
    console.log(`merged ${name} at ${sha}`);
  }
  console.log('Now test the joined tree: gh workflow run repeat-run.yml -f commit=<pushed branch>');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
