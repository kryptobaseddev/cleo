/**
 * Wiring assertions for the `Scripts Tests` CI job (gh#1403).
 *
 * Why a test about a workflow file
 * -------------------------------
 * `scripts/__tests__/*.test.mjs` is a real vitest project — name `scripts`,
 * listed in the root config's `projects:` array — but nothing ran it on a
 * scripts-only PR, because the `code` paths-filter that gates `unit-tests`
 * matches no path under `scripts/`. And the `ci` aggregate accepts `skipped`
 * as a pass, so such a PR rendered CLEAN with its tests never executed.
 *
 * Measured on #1401 — a PR whose entire content was 13 new tests — where
 * `Unit Tests`, `Type Check`, `Build & Verify` and `Install Test` all reported
 * `skipping` and `CI` reported `pass`.
 *
 * This is the third instance of that shape in this subsystem:
 *   - `packages/utils` was added in #842 and its vitest project was never
 *     attached, so its unit tests silently did not run.
 *   - `scripts/__tests__` detached when the root config moved to projects-mode
 *     and had to be re-attached (T10177).
 *   - gate 18 globbed root + `packages/*` only, so `scripts/vitest.config.ts`
 *     — in the SAME DIRECTORY as the tests it bounds — was the one file it
 *     could not see (gh#1354).
 *
 * Each time the tests existed, were correct, and something upstream of them
 * did not know. Each time the failure was silent and the PR was green. A
 * comment cannot catch the fourth instance; this file can.
 *
 * Self-proving: this file lives under `scripts/__tests__/`, so the job it
 * describes selects it. A PR that breaks the wiring while editing this file
 * fails on itself. That matters because a change to `ci.yml` alone cannot
 * prove anything — `ci.yml` is not under `scripts/**`, so the new job would
 * skip on the very PR that adds it, exactly as the tests did.
 *
 * @task gh#1403
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { gateParts } from '../lead-recovery-rehearsal.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CI_YML = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const ci = readFileSync(CI_YML, 'utf8');

/**
 * Extract one top-level job block from ci.yml by name.
 * Jobs are indented two spaces; the block runs to the next two-space key.
 * @param {string} source - Full ci.yml text.
 * @param {string} name - Job key, e.g. "scripts-tests".
 * @returns {string} The job's YAML block, or '' when absent.
 */
function jobBlock(source, name) {
  const lines = source.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

describe('gh#1403 — the scripts test project is reachable from CI', () => {
  it('declares a `scripts` paths-filter matching scripts/**', () => {
    // Scoped to the filter definition block, not the whole file: the word
    // "scripts" appears all over ci.yml, so a bare substring search here would
    // pass on prose and prove nothing.
    const changes = jobBlock(ci, 'changes');
    expect(changes, 'the changes job must exist').not.toBe('');
    expect(changes).toMatch(/^\s+scripts:\s*$/m);
    expect(changes).toMatch(/^\s+- 'scripts\/\*\*'\s*$/m);
  });

  it('re-runs when the test runner’s own memory bounds change', () => {
    // scripts/vitest.config.ts spreads MEMORY_SAFE_TEST_DEFAULTS from this
    // file. A change to it changes how every scripts test is bounded, so it
    // belongs in the filter even though it is not under scripts/.
    // T12307: this asserted '.js' while the tracked file is '.ts'. The
    // assertion passed against a pattern that could never match a real path,
    // so it locked the typo in rather than catching it. The file must appear in
    // BOTH filters: `scripts` bounds the scripts project, `code` bounds the
    // unit suite — and without `code` a change to the budget skipped the very
    // tests it governs.
    expect(jobBlock(ci, 'changes')).toMatch(/^\s+- 'vitest\.memory-safe\.ts'\s*$/m);
    const changes = jobBlock(ci, 'changes');
    const occurrences = changes.match(/- 'vitest\.memory-safe\.ts'/g) ?? [];
    expect(occurrences.length).toBe(2);
  });

  it('exports the filter as a job output, or nothing can gate on it', () => {
    // Forced on for the nightly `schedule` run, which has no diff to filter.
    expect(jobBlock(ci, 'changes')).toMatch(
      /^\s+scripts: \$\{\{ github\.event_name == 'schedule' && 'true' \|\| steps\.filter\.outputs\.scripts \}\}\s*$/m,
    );
  });

  it('defines a scripts-tests job gated on that output', () => {
    const job = jobBlock(ci, 'scripts-tests');
    expect(job, 'the scripts-tests job must exist').not.toBe('');
    expect(job).toMatch(/if:\s*needs\.changes\.outputs\.scripts == 'true'/);
  });

  it('runs the scripts vitest project', () => {
    expect(jobBlock(ci, 'scripts-tests')).toMatch(/vitest run --project=scripts/);
  });

  it('runs SELECTED files, not the whole project', () => {
    // The project is red on main (16 failed / 472 passed, two of them
    // deliberately). Running it wholesale would block every scripts PR — the
    // exact mistake of wiring a gate without first running it.
    const job = jobBlock(ci, 'scripts-tests');
    expect(job).toMatch(/steps\.select\.outputs\.count/);
    expect(job, 'must not invoke the project with no file arguments').not.toMatch(
      /vitest run --project=scripts\s*$/m,
    );
  });

  it('picks up the sibling test of a changed script, not only changed tests', () => {
    // Without this the job only ever covers PRs that happen to edit a test,
    // and a change to scripts/lint-foo.mjs runs nothing.
    expect(jobBlock(ci, 'scripts-tests')).toMatch(/__tests__\/\$\(basename/);
  });

  it('selects benchmark tests when only their input scripts change', () => {
    const { steps } = parseYaml(ci).jobs['scripts-tests'];
    const { run } = steps.find((step) => step.id === 'select');
    const select = run.slice(run.indexOf('SELECTED=""'), run.indexOf('COUNT='));
    const changed = [
      'scripts/bench/brain-recall.mjs',
      'scripts/bench/agentmbx-transport.mjs',
      'scripts/bench/scorecard-fixture.mjs',
      'scripts/bench/scorecard.mjs',
    ];
    const result = spawnSync('bash', ['-eu', '-c', select + 'echo "$SELECTED"'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, CHANGED: changed.join('\n') },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'scripts/__tests__/agentmbx-transport-bench.test.mjs',
      'scripts/__tests__/brain-recall-bench.test.mjs',
      'scripts/__tests__/scorecard.test.mjs',
    ]);
  });

  it('builds before running, or a test that spawns a script cannot pass', () => {
    // The job installed but never built. Several scripts/ tests spawn a script
    // that imports `@cleocode/core`'s built output: lint-changesets.mjs exits 2
    // with "has not been built" before parsing anything, so all five of
    // lint-changesets.test.mjs's assertions (each expecting exit 0 or 1) fail.
    //
    // Nothing caught it because the sibling-test rule that selects that file is
    // itself new — the first PR to edit scripts/lint-changesets.mjs was the
    // first run that ever included it, and it failed on a missing prerequisite
    // rather than on its own change. Selecting a test the job cannot satisfy is
    // not coverage.
    //
    // T14368: the dist comes from the `build` job's shared output, restored
    // before install, instead of a second full `pnpm run build` here.
    const job = jobBlock(ci, 'scripts-tests');
    expect(job).toMatch(/needs: \[ biome, changes, build \]/);
    expect(job).toMatch(/name: build-output-ubuntu-latest/);
    const restore = job.indexOf('tar -xzf "$RUNNER_TEMP/build-output/build-output.tgz"');
    expect(restore).toBeGreaterThan(-1);
    expect(restore).toBeLessThan(job.indexOf('vitest run --project=scripts'));
    expect(job).not.toMatch(/run: pnpm run build/);
  });

  it('is in the ci aggregate’s needs, so its failure fails the merge bar', () => {
    // The aggregate accepts `skipped` as a pass — which is what let a
    // scripts-only PR go green. Being in `needs` is what makes a FAILURE here
    // red; without this line the job is decorative.
    const aggregate = jobBlock(ci, 'ci');
    expect(aggregate, 'the ci aggregate must exist').not.toBe('');
    expect(aggregate).toMatch(/^\s+- scripts-tests\s*$/m);
  });
});

describe('T14368 — the built-CLI gates restore the shared build, never rebuild', () => {
  const workflow = parseYaml(ci);
  const job = workflow.jobs['post-build-checks'];
  const runs = () => job.steps.map((step) => step.run ?? '').join('\n');

  it('replaces the four jobs that each ran their own full build', () => {
    for (const gone of ['manual-write-sweep', 'canon-drift', 'canon-check', 'docs-drift'])
      expect(workflow.jobs[gone], gone).toBeUndefined();
    expect(job.needs).toContain('build');
    expect(runs()).not.toMatch(/pnpm (run )?build|scripts\/build\.mjs|node build\.mjs/);
    const restore = job.steps.findIndex((step) => step.run?.includes('build-output.tgz'));
    const download = job.steps.findIndex((step) => step.uses === 'actions/download-artifact@v4');
    expect(download).toBeGreaterThan(-1);
    expect(job.steps[download].with.name).toBe('build-output-ubuntu-latest');
    expect(restore).toBeGreaterThan(download);
  });

  it('keeps each gate as its own step that runs after an earlier failure', () => {
    for (const command of [
      'index.js check canon\n',
      'check canon docs --base',
      'index.js docs status',
      'scripts/sweep-manual-doc-writes.mjs',
    ]) {
      const step = job.steps.find((s) => `${s.run ?? ''}\n`.includes(command));
      expect(step, command).toBeDefined();
      expect(step.if, command).toContain('!cancelled()');
    }
  });

  it('runs wherever `build` runs, except on a session draft, without requiring a code change', () => {
    // T14385 added the draft skip to both; neither is gated on `code`. T16428: a draft
    // that changes session reads needs the build for its scenarios, not these gates.
    expect(workflow.jobs.build.if).toBe(
      "needs.changes.outputs.version_only != 'true' && (needs.changes.outputs.draft != 'true' || needs.changes.outputs.session_draft == 'true')",
    );
    expect(job.if).toBe(
      "needs.changes.outputs.version_only != 'true' && needs.changes.outputs.draft != 'true'",
    );
    expect(workflow.jobs.ci.needs).toContain('post-build-checks');
  });

  it('runs release readiness on the restored Linux output without a standalone build (T15793)', () => {
    expect(existsSync(path.join(REPO_ROOT, '.github/workflows/release-readiness.yml'))).toBe(false);
    const restore = job.steps.findIndex((s) => s.run?.includes('build-output.tgz'));
    const install = job.steps.findIndex((s) => s.run === 'pnpm install --frozen-lockfile');
    const doctor = job.steps.findIndex(
      (s) => s.run === 'node packages/cleo/bin/cleo.js doctor release-readiness',
    );
    expect(install).toBeGreaterThan(restore);
    expect(doctor).toBeGreaterThan(install);
    expect(job.steps[doctor].if).toContain('!cancelled()');
    expect(job.steps[doctor].if).toContain("github.event_name == 'pull_request'");
    expect(job.steps[doctor].if).toContain("github.event_name == 'merge_group'");
  });

  it('leaves the macOS Build & Verify a cold build', () => {
    const verify = workflow.jobs['build-verify'];
    expect(verify.needs).not.toContain('build');
    expect(verify.steps.some((s) => s.uses === 'actions/download-artifact@v4')).toBe(false);
  });
});

describe('T15793 — verify the Linux build before sharing it', () => {
  const { jobs } = parseYaml(ci);

  it.each(['build', 'build-verify'])('%s verifies the output of one cold build', (id) => {
    const { steps } = jobs[id];
    const builds = steps.filter((s) => /^(pnpm (run )?build|node build\.mjs)$/.test(s.run));
    expect(builds).toHaveLength(1);
    const build = steps.indexOf(builds[0]);
    const cleanup = steps.findIndex((s) => s.run?.includes('rm -rf packages/*/dist'));
    expect(cleanup).toBeGreaterThanOrEqual(0);
    expect(cleanup).toBeLessThan(build);
    const end =
      id === 'build' ? steps.findIndex((s) => s.name === 'Pack build output') : steps.length;
    expect(end).toBeGreaterThan(build);
    const checks = steps.slice(build + 1, end);
    const linux = "runner.os == 'Linux' && needs.changes.outputs.code == 'true'";
    for (const command of [
      'packages/core/dist/index.js',
      'packages/lafs/dist/src/index.js',
      'packages/caamp/dist/index.js',
      'packages/cant/dist/index.js',
      'packages/runtime/dist/index.js',
      'packages/runtime/dist/gateway/mcp/index.js',
      'node packages/cleo/dist/cli/index.js version',
      './packages/cleo/bin/cleo.js --version',
    ]) {
      const step = checks.find((s) => s.run?.includes(command));
      expect(step, command).toBeDefined();
      expect(step.if).toBe(id === 'build' ? linux : undefined);
      expect(step['continue-on-error']).toBeUndefined();
    }
  });

  it('gate 39 fails its own required job, and no test waits for it (T16610)', () => {
    const gate = 'node scripts/check-cli-startup-graph.mjs';
    const users = Object.keys(jobs).filter((id) => jobs[id].steps?.some((s) => s.run === gate));
    expect(users).toEqual(['cli-budgets']);
    const { steps, needs } = jobs['cli-budgets'];
    expect(needs).toEqual(['changes', 'build']);
    expect(steps.at(-1)).toEqual({ name: expect.stringContaining('gate 39'), run: gate });
    // The gate refuses a build older than its sources, and the checkout is newer than the artifact.
    expect(steps.find((s) => s.name === 'Restore shared build output').run).toContain('tar -xzmf');
    const waiting = Object.keys(jobs).filter((id) => jobs[id].needs?.includes('cli-budgets'));
    expect(waiting.sort()).toEqual(['ci', 'stop-failed-main']);
  });

  it('keeps the required checks and evidence jobs in the CI aggregate', () => {
    expect(jobs.ci.name).toMatch(/\|\| 'CI' \}\}$/);
    expect(jobs['contracts-dep-lint'].name).toBe('Contracts Dep Lint');
    expect(jobs.biome.name).toBe('Lint & Format');
    expect(jobs.typecheck.name).toMatch(/^Type Check/);
    expect(jobs['unit-tests'].name).toMatch(/^Unit Tests/);
    for (const id of [
      'contracts-dep-lint',
      'biome',
      'typecheck',
      'unit-tests',
      'build',
      'cli-budgets',
      'build-verify',
      'post-build-checks',
    ]) {
      expect(jobs.ci.needs).toContain(id);
      expect(jobs[id]['continue-on-error']).toBeUndefined();
    }
  });
});

describe('T14367 — folded sub-minute gates still fail the required CI aggregate', () => {
  const workflow = parseYaml(ci);
  const FOLDED = ['repo-lints', 'post-build-checks'];
  /** Gate steps: every named step that runs a command, except setup. */
  const gateSteps = (job) =>
    workflow.jobs[job].steps.filter((s) => s.name && s.run && !/pnpm store path/.test(s.run));

  it('removes the jobs it folded, and the reusable arch workflow', () => {
    for (const gone of [
      'repo-lints-installed',
      'invariants-docs-render-drift',
      'deployed-template-parity',
      'exodus-parity-gate',
      'row-identity-gate-b',
      'validate-json',
      'install-test',
      'arch-gates',
      'worktrunk-core-tests',
    ])
      expect(workflow.jobs[gone], gone).toBeUndefined();
    expect(Object.values(workflow.jobs).some((j) => j.uses?.includes('arch-boundary-check'))).toBe(
      false,
    );
  });

  it('runs each folded gate as its own step that still runs after an earlier failure', () => {
    for (const job of FOLDED) {
      expect(workflow.jobs[job].steps.length, job).toBeGreaterThan(5);
      expect(workflow.jobs[job]['continue-on-error'], job).toBeUndefined();
      for (const step of gateSteps(job).slice(1)) {
        // The first setup run steps (fetch, ajv install) precede every gate.
        if (/^(Fetch base branch|Install validator|Resolve PR base ref)/.test(step.name)) continue;
        expect(step.if ?? '', `${job}: ${step.name}`).toMatch(/!cancelled\(\)|always\(\)/);
      }
      // Only the informational Manual Write Sweep may swallow its own failure.
      const swallowing = gateSteps(job).filter((s) => s['continue-on-error']);
      expect(swallowing.map((s) => s.name)).toEqual(
        job === 'post-build-checks' ? ['Manual Write Sweep (T10372): Run manual-write sweep'] : [],
      );
    }
  });

  it('keeps the moved gates, each named after the job it replaced', () => {
    const names = (job) => workflow.jobs[job].steps.map((s) => s.name ?? '').join('\n');
    for (const prefix of [
      'Arch Gates (node): ',
      'Arch Gates (installed): ',
      'Verify docs/reference/invariants.md',
      'Deployed Template Parity (T9860): ',
      'Exodus Real-Data Parity Gate (T11551): ',
      'Row Identity Gate B (T12802): ',
      'Validate JSON Schemas: ',
      'Worktrunk Core Tests (T14130): ',
    ])
      expect(names('repo-lints'), prefix).toContain(prefix);
    expect(names('post-build-checks')).toContain('Install Test: ');
  });

  it.each(
    FOLDED.flatMap((job) => [
      [job, 'failure', 1],
      [job, 'cancelled', 1],
      [job, 'success', 0],
    ]),
  )('executes the real required aggregate with %s concluding %s', (job, result, expected) => {
    // A failing gate step fails its job (no job-level continue-on-error, see
    // above); this runs the aggregate's own script against that job result.
    const root = mkdtempSync(path.join(tmpdir(), 'folded-aggregate-'));
    try {
      expect(workflow.jobs.ci.needs).toContain(job);
      const aggregate = workflow.jobs.ci.steps.find((step) => step.env?.NEEDS_JSON);
      const needs = Object.fromEntries(
        workflow.jobs.ci.needs.map((name) => [name, { result: name === job ? result : 'success' }]),
      );
      const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', aggregate.run], {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          RESULTS: Object.values(needs)
            .map((entry) => entry.result)
            .join(','),
          NEEDS_JSON: JSON.stringify(needs),
          ADVISORY_RESULT: 'success',
          GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.status, run.stdout + run.stderr).toBe(expected);
      if (expected !== 0) expect(run.stdout).toContain(job);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('T15656 — a red, skipped or missing Continuity Gate blocks the required CI aggregate', () => {
  const { jobs } = parseYaml(ci);
  const gate = jobs['continuity-parts'];
  const verdict = jobs['continuity-gate'];
  const command = 'node scripts/lead-recovery-rehearsal.mjs --synthetic';

  it('is a job of its own on the shared build', () => {
    expect(gate.if).toContain("needs.changes.outputs.code == 'true'");
    expect(gate.needs).toEqual(['changes', 'build']);
    expect(gate['timeout-minutes']).toBe(30);
    expect(gate['continue-on-error']).toBeUndefined();
    const at = (text) => gate.steps.findIndex((step) => step.run?.includes(text));
    expect(at('build-output.tgz')).toBeGreaterThan(-1);
    expect(at('pnpm install --frozen-lockfile')).toBeGreaterThan(at('build-output.tgz'));
    const run = gate.steps.find((step) => step.run?.startsWith(command));
    expect(run.run).toBe(command + ' --part ${{ matrix.part }}');
    expect(run.if).toBeUndefined();
    expect(run['continue-on-error']).toBeUndefined();
    expect(ci.split(command)).toHaveLength(2);
  });

  it('runs every part, and is green only when all of them are (T16424)', () => {
    const parts = JSON.stringify(gateParts.map((_, index) => index + 1)).replaceAll(',', ', ');
    expect(gate.strategy).toEqual({
      'fail-fast': false,
      matrix: {
        part: `\${{ fromJson(needs.changes.outputs.draft == 'true' && '[2]' || '${parts}') }}`,
      },
    });
    // What a draft that changes a read has to show (T16428).
    for (const name of ['buried', 'dense', 'quoted']) expect(gateParts[1]).toContain(name);
    expect(verdict.name).toBe('Continuity Gate');
    expect(verdict.needs).toEqual(['changes', 'continuity-parts']);
    // The same reasons to skip as the parts, and no others: a part that never ran turns it red.
    expect(verdict.if).toBe('always() && ' + gate.if);
    const [step, ...others] = verdict.steps;
    expect(others).toEqual([]);
    for (const [result, status] of [
      ['success', 0],
      ['failure', 1],
      ['cancelled', 1],
      ['skipped', 1],
      ['', 1],
    ]) {
      const script = step.run.replace('${{ needs.continuity-parts.result }}', result);
      expect(spawnSync('bash', ['-e', '-c', script]).status, result).toBe(status);
    }
  });

  const code = { code: 'true', scripts: 'false', version_only: 'false', draft: 'false' };
  const docs = { ...code, code: 'false' };
  it.each([
    ['success on code', 'success', code, 0],
    ['failure', 'failure', code, 1],
    ['cancelled', 'cancelled', code, 1],
    ['skipped on code', 'skipped', code, 1],
    ['skipped on scripts', 'skipped', { ...docs, scripts: 'true' }, 1],
    ['skipped without a reason', 'skipped', {}, 1],
    ['missing', undefined, code, 1],
    ['skipped on docs only', 'skipped', docs, 0],
    ['skipped on a version bump', 'skipped', { ...code, version_only: 'true' }, 0],
    ['skipped on a draft', 'skipped', { ...code, draft: 'true', session_draft: 'false' }, 0],
    ['skipped on a session draft', 'skipped', { ...code, draft: 'true', session_draft: 'true' }, 1],
    ['failure on a session draft', 'failure', { ...code, draft: 'true', session_draft: 'true' }, 1],
  ])('aggregate: %s', (_what, result, outputs, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), 'continuity-aggregate-'));
    try {
      const needs = Object.fromEntries(jobs.ci.needs.map((name) => [name, { result: 'success' }]));
      expect(needs).toHaveProperty('continuity-gate');
      needs.changes.outputs = outputs;
      if (result) needs['continuity-gate'].result = result;
      else delete needs['continuity-gate'];
      const aggregate = jobs.ci.steps.find((step) => step.env?.NEEDS_JSON);
      const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', aggregate.run], {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          RESULTS: Object.values(needs)
            .map((entry) => entry.result)
            .join(','),
          NEEDS_JSON: JSON.stringify(needs),
          ADVISORY_RESULT: 'success',
          GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
        },
      });
      expect(run.status, run.stdout + run.stderr).toBe(expected);
      if (expected !== 0) expect(run.stdout).toContain('continuity-gate');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gh#1403 — the helper reads blocks, not the whole file', () => {
  it('returns empty for a job that does not exist', () => {
    // A block reader that silently returns the whole file would make every
    // assertion above pass on any ci.yml mentioning the right words anywhere.
    expect(jobBlock(ci, 'no-such-job-exists')).toBe('');
  });

  it('does not bleed one job into the next', () => {
    const changes = jobBlock(ci, 'changes');
    expect(changes).not.toMatch(/vitest run --project=scripts/);
  });
});

describe('T12273 package artifact checks reach the required PR and merge-group gate', () => {
  const workflow = parseYaml(ci);
  const job = workflow.jobs['packed-artifact'];
  it('runs on both PR and merge-group events with relevant source/script/workflow inputs', () => {
    expect(workflow.on).toHaveProperty('pull_request');
    expect(workflow.on).toHaveProperty('merge_group');
    expect(workflow.jobs.ci.needs).toContain('packed-artifact');
    expect(job['continue-on-error']).toBeUndefined();
  });
  const changes = workflow.jobs.changes;
  const filters = parseYaml(changes.steps.find((step) => step.id === 'filter').with.filters);
  // Representative real build inputs are independent of filter names/patterns.
  it.each(
    [
      'crates/worktree-napi/src/lib.rs',
      'crates/worktrunk-core/Cargo.toml',
      'Cargo.toml',
      'Cargo.lock',
      '.cargo/config.toml',
      'rust-toolchain.toml',
      '.npmrc',
      '.pnpmfile.cjs',
      '.npmignore',
      '.gitignore',
      'pnpm-workspace.yaml',
      'pnpm-lock.yaml',
      'package.json',
      'build.mjs',
      'tsconfig.base.json',
      'packages/studio/svelte.config.js',
      'packages/cleo/package.json',
      'packages/core/src/store/sqlite.ts',
      'scripts/packed-install-smoke.mjs',
      '.github/workflows/ci.yml',
      '.github/actions/install-ripgrep/action.yml',
    ]
      .map((changedPath) => [changedPath, true])
      .concat([['docs/usage.md', false]]),
  )('evaluates packed verification for the independent input %s as %s', (changedPath, expected) => {
    // The path terms are wrapped in `( ... ) && version_only != 'true'`: the
    // release bump-PR shape skips packed verification (ci-detect-version-only),
    // and so does a draft pull request (T14385).
    const wrapped =
      /^\((.*)\) && needs\.changes\.outputs\.version_only != 'true' && needs\.changes\.outputs\.draft != 'true'$/.exec(
        job.if,
      );
    expect(wrapped, `unsupported gate expression: ${job.if}`).not.toBeNull();
    const enabled = wrapped[1]
      .split(' || ')
      .map((term) => {
        const parsed = /^needs\.changes\.outputs\.([a-z_]+) == 'true'$/.exec(term);
        expect(parsed, `unsupported gate expression: ${term}`).not.toBeNull();
        const name = parsed[1];
        // Outside the nightly schedule run (where every path gate is forced
        // on), each output is exactly the paths-filter result.
        expect(changes.outputs[name]).toBe(
          `\${{ github.event_name == 'schedule' && 'true' || steps.filter.outputs.${name} }}`,
        );
        expect(filters[name]).toBeInstanceOf(Array);
        return filters[name].some((pattern) => path.posix.matchesGlob(changedPath, pattern));
      })
      .some(Boolean);
    expect(enabled).toBe(expected);
  });
  it.each([
    ['failure', 1],
    ['cancelled', 1],
    ['success', 0],
    ['skipped', 0],
  ])('executes the real required aggregate with a packed result of %s', (result, expected) => {
    const root = mkdtempSync(path.join(tmpdir(), 'packed-aggregate-'));
    try {
      const aggregate = workflow.jobs.ci.steps.find((step) => step.env?.NEEDS_JSON);
      const needs = Object.fromEntries(
        workflow.jobs.ci.needs.map((name) => [
          name,
          { result: name === 'packed-artifact' ? result : 'success' },
        ]),
      );
      const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', aggregate.run], {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          RESULTS: Object.values(needs)
            .map((entry) => entry.result)
            .join(','),
          NEEDS_JSON: JSON.stringify(needs),
          ADVISORY_RESULT: 'success',
          GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.status, run.stdout + run.stderr).toBe(expected);
      if (expected !== 0) expect(run.stdout).toContain('packed-artifact');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('executes classifier, npm fixtures and wiring tests without changed-sibling selection', () => {
    const run = job.steps.find(
      (step) => step.name === 'Run package classifier and actual npm fixture regressions',
    ).run;
    for (const path of [
      'packages/caamp/tests/unit/package-artifact.test.ts',
      'scripts/__tests__/assert-cleo-tarball.test.mjs',
      'scripts/__tests__/ci-scripts-tests-wiring.test.mjs',
    ])
      expect(run).toContain(path);
    expect(run).toContain('--maxWorkers=2');
    expect(run).not.toContain('SELECTED');
  });
  it('stages actual Studio output before invoking both gates and packed installation', () => {
    const runs = job.steps.map((step) => step.run ?? '').join('\n');
    for (const command of [
      'pnpm run build',
      'pnpm --filter @cleocode/studio run build',
      'node packages/cleo/scripts/copy-studio-dist.mjs',
      'node scripts/assert-cleo-tarball.mjs',
      'node packages/cleo/scripts/check-cleo-tarball-size.mjs',
      'node scripts/packed-install-smoke.mjs',
    ])
      expect(runs).toContain(command);
    expect(runs.indexOf('copy-studio-dist.mjs')).toBeLessThan(
      runs.indexOf('node scripts/assert-cleo-tarball.mjs'),
    );
    expect(runs.indexOf('node scripts/assert-cleo-tarball.mjs')).toBeLessThan(
      runs.indexOf('node scripts/packed-install-smoke.mjs'),
    );
    expect(job.env.CARGO_BUILD_JOBS).toBe('2');
  });
  it('retains diagnostic evidence when a packed check fails, and on main and tags (D11216)', () => {
    const upload = job.steps.find((step) => step.uses === 'actions/upload-artifact@v4');
    // A failed check keeps its evidence; a passing PR run uploads nothing.
    expect(upload.if).toContain('failure()');
    expect(upload.if).toContain("github.ref == 'refs/heads/main'");
    expect(upload.if).toContain("startsWith(github.ref, 'refs/tags/')");
    expect(upload.if).not.toContain('always()');
    expect(upload.with['retention-days']).toBe(1);
    for (const part of [
      'tarballs/*.tgz',
      'manifest.json',
      '**/*.log',
      'command-receipts/*.json',
      'runtime-*.json',
    ])
      expect(upload.with.path).toContain(part);
    expect(upload.with['retention-days']).toBeGreaterThan(0);
  });
});
