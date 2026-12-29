#!/usr/bin/env node
/**
 * Merge members into a joint branch, only when each one's own tests passed (T16451).
 *
 *   node scripts/train-join.mjs <pull request number | branch>... [--except <member>=<reason>]...
 *
 * Run in the worktree of a `train/` branch. Every member's current head on
 * GitHub needs the commit status "Member tests" with `success`. The `commit`
 * mode of `.github/workflows/repeat-run.yml` writes it. When one is missing or
 * red, or the change was measured from a commit that is neither in main nor in
 * this group, nothing is merged and each such member is named. A conflict stops at
 * that member and is left in the worktree to resolve.
 *
 * `--except` takes a member whose status is missing or red, on the lead's word. The
 * reason goes into the merge commit.
 *
 * Afterwards the joined commit goes to a `check/` branch, which starts no CI, and
 * its own check starts there: build, module budgets, docs rot and types. It runs no
 * tests, because the tests of all members do not fit on one machine; the group's CI
 * runs them. Push the `train/` branch only when that check is green.
 *
 * @task T16451
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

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
 * @param {ReadonlyMap<string, string>} [except] - Members the lead takes without it, with the reason.
 * @returns {string[]} One line per refused member; empty when all may join.
 */
export function refusals(members, trunks, contains, except = new Map()) {
  /** @type {Map<string, string>} */
  const why = new Map();
  /** @type {Map<string, { sha: string, base: string }>} */
  const waiting = new Map();
  const accepted = [...trunks];
  for (const { name, sha, statuses } of members) {
    if (except.has(name)) {
      accepted.push(sha);
      continue;
    }
    const own = statuses.find((s) => s.context === MEMBER_TESTS);
    const base = own?.description?.match(/ base ([0-9a-f]{40})$/)?.[1];
    if (!own) why.set(name, 'its own tests did not run');
    else if (own.state !== 'success') why.set(name, `its own tests are red (${own.target_url})`);
    else if (!base) why.set(name, 'its own tests do not say from which commit they measured');
    else waiting.set(name, { sha, base });
  }
  // Outwards from main and the joint branch, so that two members built on the same
  // unknown commit do not vouch for each other. Nor does a member stacked on this one.
  for (let before = -1; before !== waiting.size; ) {
    before = waiting.size;
    for (const [name, { sha, base }] of waiting) {
      if (!accepted.some((commit) => contains(base, commit) && !contains(sha, commit))) continue;
      accepted.push(sha);
      waiting.delete(name);
    }
  }
  for (const [name, { base }] of waiting)
    why.set(
      name,
      `its own tests measured only the change since ${base}, which is not in main or this group`,
    );
  return members.flatMap(({ name, sha }) =>
    why.has(name)
      ? [
          `${name}: ${why.get(name)} at ${sha}. Run: gh workflow run repeat-run.yml -f commit=${sha} -f base=main`,
        ]
      : [],
  );
}

function main() {
  const run = (/** @type {string} */ cmd, /** @type {string[]} */ ...args) =>
    execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const { values, positionals: names } = parseArgs({
    allowPositionals: true,
    options: { except: { type: 'string', multiple: true, default: [] } },
  });
  const label = (/** @type {string} */ name) => (/^\d+$/.test(name) ? `#${name}` : name);
  const except = new Map(
    values.except.map((entry) => {
      const [name, ...reason] = entry.split('=');
      return [label(name.replace(/^#/, '')), reason.join('=').trim()];
    }),
  );
  const branch = run('git', 'branch', '--show-current');
  const usable = [...except].every(([name, reason]) => reason && names.map(label).includes(name));
  if (names.length === 0 || !usable || !branch.startsWith('train/')) {
    console.error(
      'usage, on a train/ branch: train-join.mjs <pull request number | branch>... [--except <member>=<reason>]...',
    );
    return 2;
  }
  const members = names.map((name) => {
    const ref = /^\d+$/.test(name) ? `pull/${name}/head` : `heads/${name}`;
    const { sha } = JSON.parse(run('gh', 'api', `repos/{owner}/{repo}/git/ref/${ref}`)).object;
    const { statuses } = JSON.parse(run('gh', 'api', `repos/{owner}/{repo}/commits/${sha}/status`));
    return { name: label(name), sha, statuses };
  });
  run('git', 'fetch', '--quiet', 'origin', 'main', ...members.map((m) => m.sha));
  const contains = (/** @type {string} */ ancestor, /** @type {string} */ commit) =>
    spawnSync('git', ['merge-base', '--is-ancestor', ancestor, commit]).status === 0;
  const refused = refusals(members, ['origin/main', 'HEAD'], contains, except);
  if (refused.length > 0) {
    console.error(`Nothing was merged:\n${refused.join('\n')}`);
    return 1;
  }
  for (const { name, sha, statuses } of members) {
    const proof = except.has(name)
      ? `taken without a green check of its own: ${except.get(name)}`
      : statuses.find((s) => s.context === MEMBER_TESTS)?.description;
    run(
      'git',
      'merge',
      '--no-ff',
      '-m',
      `Merge ${name} into ${branch} (T16058)`,
      '-m',
      `${proof}`,
      sha,
    );
    console.log(`merged ${name} at ${sha}: ${proof}`);
  }
  const joined = run('git', 'rev-parse', 'HEAD');
  const check = branch.replace(/^train\//, 'check/');
  run('git', 'push', '--quiet', 'origin', `HEAD:refs/heads/${check}`);
  run('gh', 'workflow', 'run', 'repeat-run.yml', '-f', `commit=${joined}`, '-f', 'joined=true');
  console.log(`Checking ${joined} on ${check}. Push ${branch} only when that is green.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(main());
