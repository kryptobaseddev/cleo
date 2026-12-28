/**
 * T16074: main takes over a pull request's CI result only when that run
 * tested the same tree in full. Every refusal means a full run on main.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { platformMatrix, unitTestJobName } from '../ci-platform-matrix.mjs';
import { FILTER_JOBS, findPrRun } from '../ci-reuse-pr-run.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ci = parseYaml(readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));

const REPO = 'o/r';
const BASE = 'b'.repeat(40);
const HEAD = 'd'.repeat(40);
const TESTED = 'e'.repeat(40);
const TREE = 'f'.repeat(40);
const NOW = Date.parse('2026-12-27T12:00:00Z');
const MATRIX = platformMatrix('push', false).testMatrix;
const SHARDS = MATRIX.map(unitTestJobName);

/** A green, full PR run of the tree main now has. */
function facts() {
  const job = (name, steps = []) => ({
    name,
    conclusion: 'success',
    completed_at: '2026-12-27T11:00:00Z',
    steps,
  });
  return {
    outputs: { code: 'true', version_only: 'false', test_matrix: JSON.stringify(MATRIX) },
    parents: `merge ${BASE} ${HEAD}`,
    changed: 'packages/core/src/a.ts',
    run: {
      id: 7,
      path: '.github/workflows/ci.yml',
      event: 'pull_request',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
      repository: { full_name: REPO },
      head_repository: { full_name: REPO },
    },
    jobs: [
      ...[
        'CI',
        'Build (ubuntu-latest)',
        'Post-build Checks',
        'Continuity Gate',
        'Packed CLI and Studio Artifact',
        'Core Bundle Budget (T14257)',
        'Changeset Lint (T13281)',
        'Documentation Coverage (forge-ts)',
      ].map((name) => job(name)),
      ...SHARDS.map((name) =>
        job(name, [{ name: `Full suite on ${TESTED}`, conclusion: 'success' }]),
      ),
    ],
    commit: {
      sha: TESTED,
      tree: { sha: TREE },
      parents: [{ sha: BASE }, { sha: HEAD }],
      verification: { verified: true },
    },
  };
}

/** The decision for {@link facts} after `change`. */
function decide(change = () => {}) {
  const f = facts();
  change(f);
  const run = (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.startsWith('git rev-list')) return f.parents;
    if (line.startsWith('git rev-parse')) return TREE;
    if (line.startsWith('git diff')) return f.changed;
    if (f.apiError) throw new Error('gh: HTTP 502');
    if (line.includes('/runs?head_sha=')) return JSON.stringify({ workflow_runs: [f.run] });
    if (line.includes('/jobs?'))
      return JSON.stringify({ total_count: f.jobs.length, jobs: f.jobs });
    if (line.endsWith(`git/commits/${TESTED}`)) return JSON.stringify(f.commit);
    throw new Error(`unexpected: ${line}`);
  };
  return findPrRun({ repo: REPO, outputs: f.outputs, now: NOW, run });
}

describe('findPrRun (T16074)', () => {
  it('takes over a green, full pull request run of the same tree', () => {
    expect(decide()).toEqual({
      ok: true,
      id: 7,
      url: 'https://github.com/o/r/actions/runs/7',
      tree: TREE,
      finished: '2026-12-27T11:00:00.000Z',
    });
  });

  const shard = (f, i = 0) => f.jobs.find((job) => job.name === SHARDS[i]);
  const refusals = {
    'a fork': [(f) => (f.run.head_repository.full_name = 'x/r'), 'another repository'],
    'a deleted fork': [(f) => (f.run.head_repository = null), 'another repository'],
    'a changed workflow': [(f) => (f.changed = '.github/workflows/ci.yml'), 'touches CI itself'],
    'a changed CI script': [(f) => (f.changed = 'a.ts\nscripts/ci-x.mjs'), 'touches CI itself'],
    'a changed vitest config': [
      (f) => (f.changed = 'packages/core/vitest.config.ts'),
      'touches CI itself',
    ],
    'a changed lockfile': [(f) => (f.changed = 'pnpm-lock.yaml'), 'touches CI itself'],
    'a run of another workflow': [(f) => (f.run.path = '.github/workflows/x.yml'), 'not this'],
    'a run of another event': [(f) => (f.run.event = 'workflow_dispatch'), 'not this'],
    'a red run': [(f) => (f.run.conclusion = 'failure'), 'is failure'],
    'a missing job': [(f) => f.jobs.splice(3, 1), 'Continuity Gate: missing'],
    'a missing shard': [(f) => f.jobs.pop(), 'missing in run 7'],
    'a skipped job': [(f) => (f.jobs[2].conclusion = 'skipped'), 'Post-build Checks: skipped'],
    'a job only main would run': [(f) => (f.outputs.scripts = 'true'), 'Scripts Tests: missing'],
    'an affected-only shard': [
      (f) => (shard(f).steps[0].conclusion = 'skipped'),
      'did not run the full suite',
    ],
    'shards of two commits': [
      (f) => (shard(f).steps[0].name = `Full suite on ${'a'.repeat(40)}`),
      'did not run the full suite',
    ],
    'another tree': [(f) => (f.commit.tree.sha = 'a'.repeat(40)), 'tested another tree'],
    'another base': [(f) => (f.commit.parents[0].sha = 'a'.repeat(40)), 'tested another tree'],
    'an unsigned commit': [(f) => (f.commit.verification.verified = false), 'tested another tree'],
    'an old run': [
      (f) => (shard(f, 3).completed_at = '2026-12-26T11:59:59Z'),
      'older than 24 hours',
    ],
    'a run without a finish time': [
      (f) => (shard(f, 3).completed_at = null),
      'older than 24 hours',
    ],
    'a commit that is no merge': [(f) => (f.parents = `merge ${BASE}`), 'not a merge'],
    'a cant change': [(f) => (f.outputs.cant_napi = 'true'), 'native bundle (cant_napi)'],
    'a worktree crate change': [(f) => (f.outputs.worktree_napi = 'true'), 'native bundle'],
    'a warm client change': [(f) => (f.outputs.warm_client = 'true'), 'native bundle'],
    'a version bump': [(f) => (f.outputs.version_only = 'true'), 'runs no unit tests'],
  };
  for (const [name, [change, reason]] of Object.entries(refusals)) {
    it(`refuses ${name}`, () => {
      const found = decide(change);
      expect(found.ok).toBe(false);
      expect(found.reason).toContain(reason);
    });
  }

  it('needs every job of a called workflow that ran, and at least one', () => {
    const called = (...conclusions) =>
      decide((f) => {
        f.outputs.supervisor_smoke = 'true';
        for (const [i, conclusion] of conclusions.entries())
          f.jobs.push({ name: `cleo-supervisor smoke / ${i}`, conclusion, completed_at: null });
      });
    expect(called('success', 'skipped').ok).toBe(true);
    expect(called('success', 'failure').ok).toBe(false);
    expect(called('skipped').ok).toBe(false);
  });

  it('an API error is no answer: the script exits 0 and sets no output', () => {
    expect(() => decide((f) => (f.apiError = true))).toThrow('HTTP 502');
    const dir = mkdtempSync(path.join(tmpdir(), 'ci-reuse-'));
    try {
      const output = path.join(dir, 'output');
      writeFileSync(output, '');
      const text = execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts/ci-reuse-pr-run.mjs')],
        {
          encoding: 'utf8',
          cwd: dir,
          env: {
            PATH: dir,
            REUSE: 'on',
            GITHUB_RUN_ATTEMPT: '1',
            OUTPUTS: JSON.stringify(facts().outputs),
            GITHUB_OUTPUT: output,
          },
        },
      );
      expect(text).toContain('Full run: ');
      expect(readFileSync(output, 'utf8')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ci.yml wiring (T16074)', () => {
  const REUSED = "needs.changes.outputs.reuse_run != ''";
  const FRESH = "needs.changes.outputs.reuse_run == ''";

  it('names jobs as ci.yml does', () => {
    const names = Object.values(ci.jobs).map((job) => String(job.name));
    const ids = Object.keys(ci.jobs);
    for (const name of Object.values(FILTER_JOBS))
      expect(names.includes(name.replace(/ \/$/, '')) || ids.includes(name)).toBe(true);
    for (const { name } of facts().jobs.slice(1, 8))
      expect(names.includes(name) || name === 'Build (ubuntu-latest)').toBe(true);
    expect(ci.jobs['unit-tests'].name).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression
      "Unit Tests (${{ matrix.os }}, ${{ matrix.node != '24.16.0' && format('node {0}, ', matrix.node) || '' }}shard ${{ matrix.shard }})",
    );
    expect(SHARDS[0]).toBe('Unit Tests (ubuntu-latest, shard 1)');
  });

  it('a taken-over job says so first, and runs nothing that tests', () => {
    for (const id of ['unit-tests', 'continuity-gate']) {
      const [first, ...rest] = ci.jobs[id].steps;
      expect(first.if).toBe(REUSED);
      expect(first.env.TEXT).toContain('no tests run here; taken over from PR run ');
      expect(first.run).toContain('GITHUB_STEP_SUMMARY');
      for (const step of rest) {
        if (!step.run) continue;
        expect(step.if.includes(FRESH) || step.id === 'affected').toBe(true);
      }
    }
  });

  it('the heavy jobs skip, and lint and type checks never do', () => {
    for (const id of ['build', 'packed-artifact', 'packed-install-arm64', 'changeset-lint'])
      expect(ci.jobs[id].if).toContain(FRESH);
    for (const id of ['biome', 'repo-lints', 'contracts-dep-lint', 'typecheck'])
      expect(ci.jobs[id].if ?? '').not.toContain('reuse_run');
  });

  it('only a full shard names the commit it tested', () => {
    const step = ci.jobs['unit-tests'].steps.find((s) => s.name?.startsWith('Full suite on '));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression
    expect(step.name).toBe('Full suite on ${{ github.sha }}');
    expect(step.if).toBe(`${FRESH} && steps.affected.outputs.mode != 'affected'`);
  });
});
