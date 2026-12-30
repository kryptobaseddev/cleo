#!/usr/bin/env node
/**
 * Pick the tests nearest to a change, for the `commit` mode of
 * `.github/workflows/repeat-run.yml` (T16448).
 *
 * A draft pull request runs lint only, so a branch could join a group of
 * branches with red tests. This picks the few that say most about it, to run on
 * one machine: the changed test files, and the test files that import a changed
 * module directly or name a changed file by its path. The full import graph
 * (ci-affected-test-projects.mjs) reaches hundreds of files and needs a build.
 *
 *   node scripts/ci-changed-tests.mjs <base-ref> <head-ref> [main-ref]
 *
 * With `main-ref` a file counts only when the head differs from both: a base older
 * than the main that the head took in would add everything main changed (T16451).
 *
 * Runs in a checkout of the head. Writes `args=<test files>` (empty when no
 * test is near the change), their `count`, the `near` ones that could run and `not_run` (never run in CI) to
 * `$GITHUB_OUTPUT`, and fails when git cannot read the change. Not seen: a change
 * that a test reaches only through a barrel or a second module. The pull request's own CI covers those.
 *
 * @task T16448
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { testFileArgs } from './ci-affected-test-projects.mjs';
import { BASELINE, quarantinedFiles } from './lint-test-files-run.mjs';

/** A test file the root vitest config runs. */
const TEST_FILE = /(?<!\.integration)\.(test|spec)\.(ts|tsx|mjs)$/;

const MODULE = /\.(ts|tsx|mts|js|mjs|cjs)$/;

/** A package's barrel: nearly every test imports one, so a changed one says nothing. */
const BARREL = /^packages\/[^/]+\/src\/(index|internal|contracts)$/;

const stem = (/** @type {string} */ file) => file.replace(MODULE, '').replace(/\/index$/, '');

/**
 * The module a quoted string in a test file names, without extension.
 *
 * @param {string} test - The test file.
 * @param {string} name - The string: `../lock.js` or `@cleocode/core/sessions/lock`.
 * @returns {string | null} Null when it names no module of this repository.
 */
function moduleOf(test, name) {
  if (name.startsWith('.')) return stem(path.posix.join(path.posix.dirname(test), name));
  const own = name.match(/^@cleocode\/([\w-]+)\/(.+)$/);
  return own ? stem(`packages/${own[1]}/src/${own[2]}`) : null;
}

/**
 * The test files nearest to a change.
 *
 * @param {readonly string[]} tracked - Every tracked repo-relative path.
 * @param {readonly string[]} changed - The changed paths, deleted ones included.
 * @param {(file: string) => string} read - A tracked file's text.
 * @returns {string[]} Sorted.
 */
export function changedTests(tracked, changed, read) {
  const isChanged = new Set(changed);
  const modules = new Set(
    changed.filter((f) => MODULE.test(f) && !BARREL.test(f.replace(MODULE, ''))).map(stem),
  );
  const near = (/** @type {string} */ test) => {
    const names = [...read(test).matchAll(/['"`]([^'"`\s]+)['"`]/g)].map((m) => m[1]);
    return names.some((n) => isChanged.has(n) || modules.has(moduleOf(test, n) ?? ''));
  };
  return tracked.filter((f) => TEST_FILE.test(f) && (isChanged.has(f) || near(f))).sort();
}

/** A margin, not the measured capacity: one machine ran 797 of 835 files of #3860 in 60 minutes. */
export const MOST = 300;

/**
 * What one machine runs of the near files: all, or above {@link MOST} only the
 * changed test files. The CI of the group runs the others.
 *
 * @param {readonly string[]} near - From {@link changedTests}.
 * @param {readonly string[]} changed - The changed paths.
 * @returns {string[]} In the order of `near`.
 */
export function withinOneMachine(near, changed) {
  return near.length > MOST ? near.filter((f) => changed.includes(f)) : [...near];
}

function main() {
  const [base, head, mainRef = base] = process.argv.slice(2);
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n')
      .filter(Boolean);
  const since = (/** @type {string} */ ref) =>
    git('diff', '--name-only', '--no-renames', `${ref}...${head}`);
  const notMain = new Set(since(mainRef));
  const changed = since(base).filter((f) => notMain.has(f));
  const near = changedTests(git('ls-files'), changed, (f) => readFileSync(f, 'utf8'));
  const never = new Set([
    ...quarantinedFiles(readFileSync('packages/cleo/vitest.quarantine.ts', 'utf8')),
    ...Object.keys(BASELINE),
  ]);
  const runnable = near.filter((f) => !never.has(f));
  const files = withinOneMachine(runnable, changed);
  const notRun = near.filter((f) => never.has(f));
  console.log(`Own change: ${changed.length} files, tests: ${files.length}`);
  console.log(
    files.length === 0
      ? '::notice::No test file that runs is near this change.'
      : `${files.length} test files near the change:\n${files.join('\n')}`,
  );
  if (files.length < runnable.length)
    console.log(
      `::warning::${runnable.length} test files are near this change, more than ${MOST}: only its own changed ones run here, the CI of the group runs the others.`,
    );
  if (notRun.length > 0)
    console.log(
      `::warning::Not run: CI never runs these (vitest.quarantine.ts, lint-test-files-run.mjs): ${notRun.join(', ')}`,
    );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `args=${testFileArgs(files)}\ncount=${files.length}\nnear=${runnable.length}\nnot_run=${notRun.length}\n`,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
