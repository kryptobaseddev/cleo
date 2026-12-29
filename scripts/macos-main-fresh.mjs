#!/usr/bin/env node
/**
 * Start the full macOS suite on main before a release when the nightly one
 * cannot speak for it (T16445).
 *
 * Pull requests run only their Mac-specific tests on macOS; macos-main.yml runs
 * the full suite once a night. Release preparation calls this script. It starts
 * macos-main.yml when the last finished run was red or began more than 24 hours
 * ago, and does nothing while a run waits or runs. It never holds the release
 * and always exits 0: a red run opens the `macos-regression` issue.
 *
 * Usage: node scripts/macos-main-fresh.mjs   (needs `gh` with actions: write)
 *
 * @task T16445
 */

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** A finished run older than this no longer speaks for main. */
export const MAX_AGE_HOURS = 24;

/**
 * Whether the full macOS suite must run again.
 *
 * @param {readonly { status: string, conclusion: string | null, createdAt: string }[]} runs - Runs on main, newest first.
 * @param {number} now - Epoch milliseconds.
 * @returns {{ needed: boolean, reason: string }}
 */
export function macosRunNeeded(runs, now) {
  if (runs.some((r) => r.status !== 'completed'))
    return { needed: false, reason: 'a run is waiting or running' };
  // A cancelled run says nothing about main; look past it.
  const last = runs.find((r) => r.conclusion !== 'cancelled' && r.conclusion !== 'skipped');
  if (!last) return { needed: true, reason: 'no finished run found' };
  if (last.conclusion !== 'success')
    return { needed: true, reason: `the last finished run ended with ${last.conclusion}` };
  const hours = (now - Date.parse(last.createdAt)) / 3_600_000;
  return hours <= MAX_AGE_HOURS
    ? { needed: false, reason: `green ${Math.floor(hours)} h ago` }
    : { needed: true, reason: `the last green run began ${Math.floor(hours)} h ago` };
}

function main() {
  const gh = (/** @type {string[]} */ ...args) =>
    spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000 });
  const listed = gh(
    ...['run', 'list', '--workflow', 'macos-main.yml', '--branch', 'main', '--limit', '20'],
    ...['--json', 'status,conclusion,createdAt'],
  );
  if (listed.status !== 0) {
    console.log(
      '::warning::Could not read the macos-main.yml runs; the full macOS suite was not started.',
    );
    return 0;
  }
  const { needed, reason } = macosRunNeeded(JSON.parse(listed.stdout), Date.now());
  if (!needed) {
    console.log(`Full macOS suite on main: ${reason}.`);
    return 0;
  }
  const started = gh('workflow', 'run', 'macos-main.yml', '--ref', 'main').status === 0;
  console.log(
    started
      ? `::notice::Started the full macOS suite on main: ${reason}.`
      : `::warning::The full macOS suite on main is due (${reason}) but could not be started: gh workflow run macos-main.yml --ref main`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
