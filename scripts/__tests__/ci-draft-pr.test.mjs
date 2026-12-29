/**
 * T14385: a draft pull request runs only the cheap lint and admission jobs,
 * `ready_for_review` starts the full pipeline, and the required `CI` context
 * is never reported for a draft (so it stays pending and cannot pass).
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ci = parseYaml(readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
const DRAFT_GATE = "needs.changes.outputs.draft != 'true'";

/** A job that runs the build, the test suites or a native/smoke gate. */
const HEAVY = [
  'build',
  'build-macos',
  'typecheck',
  'build-verify',
  'packed-artifact',
  'forge-ts-check',
  'scripts-tests',
  // T14368: one job replaced Manual Write Sweep, both Canon Drift Checks and
  // the Docs SSoT Drift Gate.
  'post-build-checks',
  'continuity-parts',
  'continuity-gate',
  // T16244: without the shared build it builds the repository itself.
  'changeset-lint',
  'worktree-napi-gate',
  'cant-napi-gate',
  'cleo-supervisor-smoke-gate',
  'release-pipeline-matrix-gate',
  // T16428: `build` runs on a session draft, so its other users skip by themselves.
  'unit-tests',
  'core-bundle-budget',
];

/**
 * T14367: heavy gates folded into Repo Lints as steps. Each keeps its former
 * job's draft skip on the step. (The node-only Arch Gates steps run on a draft:
 * Repo Lints already paid the install their old job was skipped for.)
 */
const HEAVY_REPO_LINT_STEPS = [
  'Exodus Real-Data Parity Gate (T11551)',
  'Row Identity Gate B (T12802)',
  'Worktrunk Core Tests (T14130)',
];

describe('draft pull requests (T14385)', () => {
  it('triggers on the default pull_request types plus ready_for_review', () => {
    expect(ci.on.pull_request.types).toEqual(
      expect.arrayContaining(['opened', 'synchronize', 'reopened', 'ready_for_review']),
    );
  });

  it('a draft that changes a session read runs the build, the read scenarios and its tests (T16428)', () => {
    const { changes } = ci.jobs;
    expect(changes.outputs.session_draft).toContain("steps.filter.outputs.session == 'true'");
    expect(changes.outputs.session_draft).toContain('github.event.pull_request.draft');
    const { session } = parseYaml(changes.steps.find((step) => step.id === 'filter').with.filters);
    expect(session).toContain('packages/core/src/sessions/**');
    for (const path of session.filter((entry) => !entry.endsWith('/**')))
      expect(existsSync(`${REPO_ROOT}/${path}`), path).toBe(true);
    const runs = Object.entries(ci.jobs).filter(([, job]) => job.if?.includes('session_draft'));
    expect(runs.map(([id]) => id).sort()).toEqual(['build', 'continuity-gate', 'continuity-parts']);
    for (const [id, job] of runs)
      expect(job.if, id).toContain(
        `(${DRAFT_GATE} || needs.changes.outputs.session_draft == 'true')`,
      );
    const tests = ci.jobs['continuity-parts'].steps.at(-1);
    expect(tests.if).toBe("${{ !cancelled() && needs.changes.outputs.draft == 'true' }}");
    expect(tests.run).toContain('sessions/__tests__/session-safety.test.ts');
    expect(tests.run).toContain('sessions/__tests__/resume-');
  });

  it('a red Type Check ends the run of a pull request, but not a rerun (T16428)', () => {
    const job = ci.jobs['stop-red-types'];
    expect(job.needs).toEqual(['typecheck']);
    // Not failure(): that is also true when a job before the type check failed.
    expect(job.if).toBe(
      "always() && needs.typecheck.result == 'failure' && github.event_name == 'pull_request' && github.run_attempt == '1'",
    );
    expect(job.permissions).toEqual({ actions: 'write' });
    expect(job.steps[0].run).toContain('actions/runs/${GITHUB_RUN_ID}/force-cancel');
  });

  it('exposes the draft flag from the changes job', () => {
    expect(ci.jobs.changes.outputs.draft).toContain('github.event.pull_request.draft');
  });

  it.each(HEAVY)('%s skips on a draft', (job) => {
    expect(ci.jobs[job].if).toContain(DRAFT_GATE);
  });

  it.each(HEAVY_REPO_LINT_STEPS)('the folded %s steps skip on a draft', (prefix) => {
    const steps = ci.jobs['repo-lints'].steps.filter((step) => step.name?.startsWith(prefix));
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.if).toContain(DRAFT_GATE);
  });

  it('jobs needing build skip with it, never running under always()', () => {
    // T14367: Install Test is now steps of Post-build Checks (HEAVY above).
    for (const job of ['unit-tests', 'core-bundle-budget']) {
      expect(ci.jobs[job].needs).toContain('build');
      expect(ci.jobs[job].if ?? '').not.toContain('always()');
    }
  });

  it('the aggregate reports `CI` only for a non-draft run', () => {
    const name = ci.jobs.ci.name;
    expect(name).toContain('github.event.pull_request.draft');
    expect(name).toMatch(/\|\| 'CI' \}\}$/);
    expect(ci.jobs.ci.if).toBe('always()');
  });

  it('keeps the cheap lint and admission jobs ungated', () => {
    for (const job of ['biome', 'repo-lints', 'contracts-dep-lint', 'changes']) {
      expect(ci.jobs[job].if ?? '').not.toContain(DRAFT_GATE);
    }
  });
});
