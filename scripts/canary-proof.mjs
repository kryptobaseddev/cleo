#!/usr/bin/env node
/**
 * Find a canary of exactly this commit that installed from npm and passed the
 * sandbox soak, so a stable release need not publish and soak a candidate of
 * the same code again, nor build it again (T16253). A candidate tagged beside
 * main's CI (`-rc.candidate.<n>`) counts the same: it says nothing about CI,
 * which the stable run checks for itself. Run by release.yml's Build & Verify job.
 *
 * Prints `version=` and `run_id=` lines (step outputs) when a canary is proven,
 * nothing otherwise. It never fails: whatever cannot be read is no proof, and
 * the release builds and runs the full candidate round.
 *
 * Usage: `node scripts/canary-proof.mjs <commit sha>` (needs `gh` and `actions: read`)
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMain } from './lib/is-main.mjs';

/** The file release-canary-soak.mjs writes in a canary's Publish job. */
const RECEIPT = 'canary-soak.json';

/** Tags whose run leaves that file; the group is the version. */
const PROOF_TAG = /^v(\d+\.\d+\.\d+-(?:canary|rc\.candidate)\.\d+)$/;

/**
 * Why a soak report does not prove a version, or null when it does.
 *
 * @param {{ version?: string, ok?: boolean, checks?: Array<{ name: string, ok: boolean, skipped?: boolean }> }} report
 * @param {string} version - The canary the report must be about.
 * @returns {string | null}
 */
export function unproven(report, version) {
  if (report?.version !== version) return `its soak report is for ${report?.version}`;
  if (report.ok !== true) return 'its soak failed';
  if (!Array.isArray(report.checks) || report.checks.length === 0) return 'its soak ran no check';
  const bad = report.checks.find((c) => c.ok !== true || c.skipped);
  return bad ? `its soak check ${bad.name} did not pass` : null;
}

/**
 * @param {string[]} args - Arguments of `gh`.
 * @returns {string} Stdout; a failure throws.
 */
function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 });
}

/**
 * The newest proven canary of a commit.
 *
 * @param {string} sha - The commit being released.
 * @param {(args: string[]) => string} [run] - Runs `gh`; tests replace it.
 * @param {(line: string) => void} [log] - Receives why a canary was not taken.
 * @returns {{ version: string, runId: number } | null} Its version without a
 *   leading `v`, and the run that built and published it.
 */
export function provenCanary(sha, run = gh, log = console.error) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a commit sha: ${sha}`);
  const runsWhere = (query) =>
    JSON.parse(
      run(['api', `repos/{owner}/{repo}/actions/workflows/release.yml/runs?${query}&per_page=100`]),
    ).workflow_runs;
  for (const r of runsWhere(`head_sha=${sha}`)) {
    // Such a run is started from its tag, so the branch field names the version.
    const version = PROOF_TAG.exec(r.head_branch ?? '')?.[1];
    if (!version || r.head_sha !== sha) continue;
    if (r.conclusion !== 'success') {
      log(`${version}: run ${r.id} is ${r.conclusion ?? r.status}`);
      continue;
    }
    // Publishing skips a version npm already has, so after a moved tag the soak tested the other commit.
    if (runsWhere(`branch=v${version}`).some((other) => other.head_sha !== sha)) {
      log(`${version}: its tag was moved from another commit`);
      continue;
    }
    const dir = mkdtempSync(join(tmpdir(), 'canary-proof-'));
    try {
      run(['run', 'download', String(r.id), '--name', `canary-soak-${version}`, '--dir', dir]);
      const reason = unproven(JSON.parse(readFileSync(join(dir, RECEIPT), 'utf8')), version);
      if (reason === null) return { version, runId: r.id };
      log(`${version}: ${reason}`);
    } catch (error) {
      log(`${version}: no readable soak report (${error.message.split('\n')[0]})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return null;
}

if (isMain(import.meta.url)) {
  try {
    const proof = provenCanary(process.argv[2] ?? '');
    if (proof) console.log(`version=${proof.version}\nrun_id=${proof.runId}`);
  } catch (error) {
    console.error(`no canary proof: ${error.message}`);
  }
}
