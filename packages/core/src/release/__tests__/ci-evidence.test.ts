/**
 * `ci:<pr>` — required CI on a merged PR satisfies testsPassed and qaPassed
 * (owner decision D11149, T12634).
 *
 * Pinned:
 *  1. every required check's latest run (per source and event) must be
 *     `completed`/`success` on the merge commit; pending, failed, cancelled,
 *     skipped and missing are each refused by name;
 *  2. a PR head's `pull_request` runs count only when its tree equals the
 *     merge tree AND the merge's first parent is an ancestor of the head;
 *  3. the atom is task-linked like `pr:` (title/body/branch or file scope);
 *  4. a pinned check only counts from its pinned app/workflow;
 *  5. each gate is attested by its declared `evidence.ciChecks` list, which
 *     must be configured and a subset of the required checks;
 *  6. opt-in only (`evidence.ciSatisfies`).
 *
 * @task T12634
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type EvidenceAtom,
  type EvidenceValidationContext,
  PR_REQUIRED_WORKFLOWS_ENV_VAR,
  validateEvidenceForGate,
} from '@cleocode/contracts';
import type { CiChecksConfig, ProjectReleaseContext } from '@cleocode/contracts/project-context.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { checkSchema } from '../../json-schema-validator.js';
import { checkTaskEvidenceContext, parseEvidence } from '../../tasks/evidence.js';
import {
  type CommitCheck,
  CURRENT_HEAD_STAND_IN_OPEN,
  ciSatisfiesRemedy,
  defaultFetchChecks,
  evaluateFilterSkippedJobs,
  evaluateJobs,
  evaluateMergeCommitChecks,
  failingTestsInLog,
  hasIncompleteIdentity,
  infraFailureCause,
  inheritedOnMerge,
  isQuarantineBudgetOnlyLog,
  isRunnerCancelOnlyLog,
  isSetupStepFailureLog,
  isWorkerCrashOnlyLog,
  jobNameMatches,
  type LaterMergedPr,
  listAllWorkflows,
  listMainDescendants,
  listPathTouchingMainCommits,
  missingPrHunk,
  PACKAGE_CODE_ROOTS,
  type ResolveCiEvidenceOptions,
  readCiChecks,
  readCiSatisfies,
  recheckCiDescendantAtom,
  resolveCiEvidenceAtom,
  resolveWorkflowNamePins,
} from '../ci-evidence.js';
import { type PrAtomResolution, readRequiredCheckPins } from '../pr-evidence.js';

const MERGE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const PARENT = 'e'.repeat(40);
const TREE = 'c'.repeat(40);
const REQUIRED = ['CI', 'Lockfile Check', 'Contracts Dep Lint'];
const AXIOM_MATRIX_TEMPLATE = `PR guards and affected tests (\${{ matrix.shard }}/\${{ needs.pr-inputs.outputs.shardCount }})`;

function check(name: string, extra: Partial<CommitCheck> = {}): CommitCheck {
  return {
    name,
    source: 'check-run',
    status: 'completed',
    conclusion: 'success',
    headSha: MERGE,
    id: 1,
    appSlug: 'github-actions',
    event: 'push',
    ...extra,
  };
}

const allGreen: CommitCheck[] = [
  check('CI', { source: 'workflow-run', workflowPath: '.github/workflows/ci.yml' }),
  check('CI', { id: 2, workflowPath: '.github/workflows/ci.yml' }),
  check('Lockfile Check', {
    source: 'workflow-run',
    workflowPath: '.github/workflows/lockfile-check.yml',
  }),
  check('Contracts Dep Lint', { workflowPath: '.github/workflows/ci.yml' }),
  check('Type Check', { workflowPath: '.github/workflows/ci.yml' }),
  check('Lint & Format', { workflowPath: '.github/workflows/ci.yml' }),
  check('Unit Tests (ubuntu-latest, shard 1)', { workflowPath: '.github/workflows/ci.yml' }),
  check('Unit Tests (ubuntu-latest, shard 2)', { workflowPath: '.github/workflows/ci.yml' }),
];

/** Every mapped check pinned to github-actions and its workflow file. */
const PINNED = {
  release: {
    prRequiredWorkflows: [
      { name: 'CI', app: 'github-actions', workflow: '.github/workflows/ci.yml' },
      {
        name: 'Lockfile Check',
        app: 'github-actions',
        workflow: '.github/workflows/lockfile-check.yml',
      },
      { name: 'Contracts Dep Lint', app: 'github-actions', workflow: '.github/workflows/ci.yml' },
    ],
  },
};
const onHead = allGreen.map((c) => ({ ...c, headSha: HEAD, event: 'pull_request' }));

function context(
  taskId = 'T1',
  gates: EvidenceValidationContext['gates'] = ['testsPassed'],
): EvidenceValidationContext {
  return {
    task: { id: taskId, kind: 'work', labels: [], files: [], acceptance: [] },
    gates,
    criteria: [],
  };
}

describe('evaluateMergeCommitChecks', () => {
  it('accepts when every required check succeeded on the merge commit', () => {
    const r = evaluateMergeCommitChecks(REQUIRED, allGreen, MERGE);
    expect(r.ok).toBe(true);
    expect(r.ok && r.checks.map((c) => c.name).sort()).toEqual(REQUIRED.toSorted());
  });

  it.each([
    ['pending', { status: 'in_progress', conclusion: null }, /Lockfile Check.*pending/],
    ['failed', { conclusion: 'failure' }, /Lockfile Check.*failure/],
    ['cancelled', { conclusion: 'cancelled' }, /Lockfile Check.*cancelled/],
    ['skipped', { conclusion: 'skipped' }, /Lockfile Check.*skipped/],
  ] as const)('refuses a %s required check, naming it', (_label, patch, reason) => {
    const checks = allGreen.map((c) => (c.name === 'Lockfile Check' ? { ...c, ...patch } : c));
    const r = evaluateMergeCommitChecks(REQUIRED, checks, MERGE);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reasons.join('\n')).toMatch(reason);
  });

  it('refuses a missing required check', () => {
    const r = evaluateMergeCommitChecks(
      REQUIRED,
      allGreen.filter((c) => c.name !== 'Contracts Dep Lint'),
      MERGE,
    );
    expect(!r.ok && r.reasons.join('\n')).toMatch(/Contracts Dep Lint.*not found on merge commit/);
  });

  it('never counts a check that ran on another SHA unless it is the tree-equivalent head', () => {
    const r = evaluateMergeCommitChecks(REQUIRED, onHead, MERGE);
    expect(!r.ok && r.reasons.join('\n')).toMatch(
      new RegExp(`CI.*ran on ${HEAD.slice(0, 12)}, not the merge commit ${MERGE.slice(0, 12)}`),
    );
    expect(evaluateMergeCommitChecks(REQUIRED, onHead, MERGE, { treeEquivalentSha: HEAD }).ok).toBe(
      true,
    );
  });

  it('judges the latest attempt of a re-run check', () => {
    const rerun = [
      ...allGreen.filter((c) => c.name !== 'Contracts Dep Lint'),
      check('Contracts Dep Lint', { id: 10, conclusion: 'failure' }),
      check('Contracts Dep Lint', { id: 11 }),
    ];
    expect(evaluateMergeCommitChecks(REQUIRED, rerun, MERGE).ok).toBe(true);
    const regressed = [
      ...allGreen.filter((c) => c.name !== 'Contracts Dep Lint'),
      check('Contracts Dep Lint', { id: 10 }),
      check('Contracts Dep Lint', { id: 11, conclusion: 'failure' }),
    ];
    expect(evaluateMergeCommitChecks(REQUIRED, regressed, MERGE).ok).toBe(false);
  });

  it('ranks per event: a later push run never hides a failed pull_request run on the head (fix 5)', () => {
    const head = [
      ...onHead.filter((c) => c.name !== 'CI'),
      check('CI', { headSha: HEAD, event: 'pull_request', id: 5, conclusion: 'failure' }),
      check('CI', { headSha: HEAD, event: 'push', id: 9 }),
    ];
    const r = evaluateMergeCommitChecks(REQUIRED, head, MERGE, { treeEquivalentSha: HEAD });
    expect(r.ok).toBe(false);
  });

  it('ranks per event on the merge commit: a later run of another event never hides a failure (fix 5)', () => {
    const merge = [
      ...allGreen.filter((c) => c.name !== 'Contracts Dep Lint'),
      check('Contracts Dep Lint', { event: 'push', id: 5, conclusion: 'failure' }),
      check('Contracts Dep Lint', { event: 'workflow_dispatch', id: 9 }),
    ];
    const r = evaluateMergeCommitChecks(REQUIRED, merge, MERGE);
    expect(!r.ok && r.reasons.join('\n')).toMatch(/Contracts Dep Lint: failure/);
  });

  it('the head substitution uses pull_request runs only, never push runs (fix 5)', () => {
    const pushOnly = onHead.map((c) => ({ ...c, event: 'push' }));
    expect(
      evaluateMergeCommitChecks(REQUIRED, pushOnly, MERGE, { treeEquivalentSha: HEAD }).ok,
    ).toBe(false);
  });

  it('a pinned check never counts from a different app (fix 3)', () => {
    const pins = { CI: { app: 'github-actions', workflow: '.github/workflows/ci.yml' } };
    const forged = [
      ...allGreen.filter((c) => c.name !== 'CI'),
      check('CI', { appSlug: 'evil-bot', workflowPath: undefined }),
    ];
    const r = evaluateMergeCommitChecks(REQUIRED, forged, MERGE, { pins });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reasons.join('\n')).toMatch(/CI: posted by evil-bot, not the pinned app/);
    // The genuine run alongside the impostor still counts.
    expect(evaluateMergeCommitChecks(REQUIRED, [...allGreen, ...forged], MERGE, { pins }).ok).toBe(
      true,
    );
    // A numeric app-id pin (branch protection) refuses a slug-only impostor too.
    expect(
      evaluateMergeCommitChecks(REQUIRED, forged, MERGE, { pins: { CI: { app: 12345 } } }).ok,
    ).toBe(false);
  });

  it('a workflow-name pin matches the workflow name, never the job name (T14535)', () => {
    const pins = { 'PR checks': { app: 'github-actions', workflow: 'CI / checks' } };
    const job = check('PR checks', {
      workflowPath: '.github/workflows/ci.yml',
      workflowName: 'CI / checks',
    });
    expect(evaluateMergeCommitChecks(['PR checks'], [job], MERGE, { pins }).ok).toBe(true);
    expect(
      evaluateMergeCommitChecks(['PR checks'], [{ ...job, workflowName: 'Other CI' }], MERGE, {
        pins,
      }).ok,
    ).toBe(false);
    expect(hasIncompleteIdentity([{ ...job, workflowName: undefined }], ['PR checks'], pins)).toBe(
      true,
    );
    expect(
      evaluateMergeCommitChecks(['CI / checks'], [check('CI / checks')], MERGE, {
        pins: { 'CI / checks': pins['PR checks'] },
      }).ok,
    ).toBe(false);
  });

  it('refuses an empty required set rather than accepting vacuously', () => {
    expect(evaluateMergeCommitChecks([], allGreen, MERGE).ok).toBe(false);
  });
});

describe('GitHub matrix job names (T14579)', () => {
  const name = 'PR guards and affected tests';
  const globs = [name];
  const scope = { app: 'github-actions', workflows: ['.github/workflows/ci.yml'] };
  const legs = [1, 2, 3].map((leg) =>
    check(`${name} (${leg}/3)`, { workflowPath: scope.workflows[0] }),
  );
  const requiredLegs = legs.map((c) => c.name);

  it('an exact job name matches GitHub matrix suffixes without matching another base name', () => {
    const matches = (label: string, glob = name) =>
      evaluateJobs([glob], [check(label, { workflowPath: scope.workflows[0] })], MERGE, scope).ok;
    for (const suffix of ['1/1', '1/3', 'ubuntu-latest, 24.16.0', 'Ubuntu (x64), 1/3'])
      expect(matches(`${name} (${suffix})`)).toBe(true);
    expect(matches(`${name} extra (1/3)`)).toBe(false);
    expect(matches(`${name} (1/3) extra`)).toBe(false);
    expect(matches('Checks (Linux) (1/3)', 'Checks (Linux)')).toBe(true);
  });

  it('accepts when every reported matrix leg succeeded', () => {
    expect(evaluateJobs(globs, legs, MERGE, scope)).toEqual({
      ok: true,
      jobs: legs.map((c) => c.name),
    });
    expect(
      evaluateJobs(
        globs,
        [check(`${name} (1/1)`, { workflowPath: scope.workflows[0] })],
        MERGE,
        scope,
      ).ok,
    ).toBe(true);
  });

  it.each([
    'failure',
    'skipped',
  ] as const)('an exact base job wins over a %s non-gating variant', (conclusion) => {
    const base = check('Type Check', { workflowPath: scope.workflows[0] });
    const optional = check('Type Check (Node 26)', {
      workflowPath: scope.workflows[0],
      conclusion,
    });
    expect(evaluateJobs(['Type Check'], [base, optional], MERGE, scope)).toEqual({
      ok: true,
      jobs: ['Type Check'],
    });
    expect(
      evaluateJobs(
        ['Type Check'],
        [
          { ...base, conclusion: 'failure' },
          { ...optional, conclusion: 'success' },
        ],
        MERGE,
        scope,
      ).ok,
    ).toBe(false);
    expect(
      evaluateFilterSkippedJobs(
        ['Type Check'],
        ['scripts/a.mjs'],
        [{ ...base, conclusion: 'skipped' }, optional],
        MERGE,
        scope,
      ).ok,
    ).toBe(true);
  });

  it('retains an explicitly configured leg instead of expanding its literal suffix', () => {
    expect(evaluateJobs([legs[0]!.name], [legs[0]!], MERGE, scope).ok).toBe(true);
  });

  it.each([
    'failure',
    'skipped',
    'cancelled',
    'pending',
  ] as const)('refuses a %s matrix leg', (state) => {
    const checks = legs.map((c) =>
      c === legs[1]
        ? {
            ...c,
            status: state === 'pending' ? 'in_progress' : 'completed',
            conclusion: state === 'pending' ? null : state,
          }
        : c,
    );
    const r = evaluateJobs(globs, checks, MERGE, scope);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reasons.join(' ')).toContain(state);
  });

  it('requires each explicitly configured matrix leg to be present', () => {
    expect(evaluateJobs(requiredLegs, legs, MERGE, scope).ok).toBe(true);
    const r = evaluateJobs(
      requiredLegs,
      legs.filter((c) => c !== legs[1]),
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain(`job ${legs[1]!.name}: not found`);
  });

  it('keeps the verdict of each event and enforces explicit leg requirements per event', () => {
    const splitEvents = legs.map((c, i) => (i === 1 ? { ...c, event: 'pull_request' } : c));
    expect(evaluateJobs(requiredLegs, splitEvents, MERGE, scope, 'push').ok).toBe(false);
    expect(
      evaluateJobs(
        globs,
        [
          ...legs,
          { ...legs[0]!, id: 99, event: 'pull_request', conclusion: 'failure' },
          { ...legs[0]!, id: 100 },
        ],
        MERGE,
        scope,
      ).ok,
    ).toBe(false);
  });

  it.each([
    'workflow',
    'app',
  ] as const)('keeps same-named matrix jobs from each %s separate', (source) => {
    const alternate = legs.map((c) => ({
      ...c,
      id: c.id + 100,
      ...(source === 'workflow'
        ? { workflowPath: '.github/workflows/other.yml' }
        : { appSlug: 'other-app' }),
    }));
    const both = { workflows: [...scope.workflows, '.github/workflows/other.yml'] };
    expect(evaluateJobs(globs, [...legs, ...alternate], MERGE, both).ok).toBe(true);
    expect(
      evaluateJobs(
        globs,
        [{ ...legs[0]!, id: 10, conclusion: 'failure' }, ...legs.slice(1), ...alternate],
        MERGE,
        both,
      ).ok,
    ).toBe(false);
  });

  it('treats slash-containing values as labels and never expands wildcard globs by suffix', () => {
    const label = check('Build (node 20/22)', { workflowPath: scope.workflows[0] });
    expect(evaluateJobs(['Build'], [label], MERGE, scope).ok).toBe(true);
    expect(evaluateJobs(['Build*'], [label], MERGE, scope).ok).toBe(true);
    expect(
      evaluateJobs(
        ['Build*20/22'],
        [check('Build node 20/22 (linux)', { workflowPath: scope.workflows[0] })],
        MERGE,
        scope,
      ).ok,
    ).toBe(false);
    expect(evaluateJobs(globs, legs.slice(0, 2), MERGE, scope).ok).toBe(true);
  });

  it('a missing matrix leg cannot be excused as a CI filter skip', () => {
    const skipped = legs.slice(0, 2).map((c) => ({ ...c, conclusion: 'skipped' }));
    expect(
      evaluateFilterSkippedJobs(requiredLegs, ['scripts/a.mjs'], skipped, MERGE, scope),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('is missing, not skipped') });
  });

  it('a latest failed leg is not hidden by an earlier pass', () => {
    const r = evaluateJobs(
      globs,
      [...legs, { ...legs[1]!, id: 99, conclusion: 'failure' }],
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain(`${name} (2/3): failure`);
  });

  const oldRun = 43671121362;
  const newRun = 43671128931;
  const placeholder = check(AXIOM_MATRIX_TEMPLATE, {
    workflowPath: scope.workflows[0],
    runId: oldRun,
    conclusion: 'skipped',
  });
  const currentLegs = legs.map((c) => ({ ...c, runId: newRun }));

  it('ignores axiom #2496’s superseded template skip when the newer run expanded its legs', () => {
    for (const glob of [name, `${name}*`]) {
      expect(evaluateJobs([glob], [placeholder, ...currentLegs], MERGE, scope)).toEqual({
        ok: true,
        jobs: currentLegs.map((c) => c.name),
      });
    }
  });

  it('a newer placeholder-only run cannot reuse older green legs', () => {
    const r = evaluateJobs(
      globs,
      [...legs.map((c) => ({ ...c, runId: oldRun })), { ...placeholder, runId: newRun }],
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain('skipped');
  });

  it('an older exact name cannot hide a newer failed matrix leg', () => {
    const r = evaluateJobs(
      globs,
      [
        check(name, { workflowPath: scope.workflows[0], runId: oldRun }),
        ...currentLegs.map((c, i) => (i === 1 ? { ...c, conclusion: 'failure' } : c)),
      ],
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain(`${name} (2/3): failure`);
  });

  it('never fills a required missing leg from a superseded workflow run', () => {
    const r = evaluateJobs(
      requiredLegs,
      [
        ...legs.map((c) => ({ ...c, runId: oldRun })),
        ...currentLegs.filter((c) => c.name !== requiredLegs[1]),
      ],
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain(`job ${name} (2/3): not found`);
  });

  it('a newer workflow without any jobs cannot borrow the older run’s jobs', () => {
    const r = evaluateJobs(
      globs,
      [
        ...currentLegs,
        check('CI', { source: 'workflow-run', workflowPath: scope.workflows[0], id: newRun + 1 }),
      ],
      MERGE,
      scope,
    );
    expect(!r.ok && r.reasons.join(' ')).toContain('not found');
  });

  it('the filter-skip path also judges only the newest workflow run', () => {
    expect(
      evaluateFilterSkippedJobs(
        globs,
        ['scripts/a.mjs'],
        [
          ...legs.map((c) => ({ ...c, runId: oldRun, conclusion: 'failure' })),
          { ...placeholder, runId: newRun },
        ],
        MERGE,
        scope,
      ),
    ).toMatchObject({ ok: true, skipped: [placeholder.name] });
  });

  it('a glob matching nothing names the closest observed check runs on that commit and in scope', () => {
    const r = evaluateJobs(
      ['PR guards and affected test'],
      [
        ...legs,
        check('Lint', { workflowPath: scope.workflows[0] }),
        check('PR guards and affected test', { workflowPath: scope.workflows[0], headSha: HEAD }),
        check('PR guards and affected test other workflow', {
          workflowPath: '.github/workflows/other.yml',
        }),
      ],
      MERGE,
      scope,
    );
    expect(r.ok).toBe(false);
    const reason = !r.ok && r.reasons.join(' ');
    expect(reason).toContain('closest check-run names:');
    for (const leg of legs) expect(reason).toContain(JSON.stringify(leg.name));
    expect(reason).not.toContain('other workflow');
    expect(reason).not.toContain('"PR guards and affected test"');
    expect(reason).not.toContain('"Lint"');
  });
});

describe('resolveCiEvidenceAtom', () => {
  let root: string;
  const merged: PrAtomResolution = {
    ok: true,
    prNumber: 42,
    mergeCommitSha: MERGE,
    mergedAt: '2026-09-28T00:00:00Z',
    successCount: 3,
    totalChecks: 3,
    cacheHit: false,
    title: 'fix(T1): the change',
    body: '',
    headRefName: 'task/T1',
    headRefOid: HEAD,
    changedPaths: ['a.ts'],
    changedFileCount: 1,
  };

  function writeContext(evidence: Record<string, unknown>): void {
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'project-context.json'), JSON.stringify({ evidence }));
  }
  const optedIn = {
    ciSatisfies: true,
    ciChecks: {
      tests: ['CI'],
      qa: ['CI', 'Lockfile Check', 'Contracts Dep Lint'],
      jobs: { tests: ['Unit Tests*'], qa: ['Type Check', 'Lint & Format'] },
    },
  };

  function resolve(extra: Partial<ResolveCiEvidenceOptions> = {}) {
    return resolveCiEvidenceAtom(
      42,
      { storeRoot: root, executionRoot: root },
      {
        context: context(),
        projectContext: PINNED,
        resolvePr: async () => merged,
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? allGreen : sha === HEAD ? onHead : [],
        }),
        treeOf: () => null,
        firstParentOf: () => PARENT,
        isAncestor: () => false,
        onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
        ...extra,
      },
    );
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ci-atom-'));
    process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR] = REQUIRED.join(',');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
  });

  it('is disabled by default and names the opt-in', async () => {
    expect(readCiSatisfies(root)).toBe(false);
    const r = await resolve();
    expect(!r.ok && r.reason).toMatch(/evidence\.ciSatisfies/);
  });

  it('only `true` enables it', () => {
    writeContext({ ciSatisfies: 'yes' });
    expect(readCiSatisfies(root)).toBe(false);
    writeContext({ ciSatisfies: true });
    expect(readCiSatisfies(root)).toBe(true);
  });

  it('accepts green merge-commit CI, recording task, gate checks, checks and merge commit', async () => {
    writeContext(optedIn);
    let queried = '';
    const r = await resolve({
      context: context('T1', ['testsPassed', 'qaPassed']),
      fetchChecks: async (sha) => {
        queried = sha;
        return { ok: true, checks: allGreen };
      },
    });
    expect(queried).toBe(MERGE);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const atom = r.ok ? r.atom : null;
    expect(atom).toMatchObject({
      kind: 'ci',
      prNumber: 42,
      mergeCommitSha: MERGE,
      taskId: 'T1',
      gateChecks: {
        testsPassed: [
          'CI',
          'Unit Tests (ubuntu-latest, shard 1)',
          'Unit Tests (ubuntu-latest, shard 2)',
        ],
        qaPassed: ['CI', 'Lockfile Check', 'Contracts Dep Lint', 'Type Check', 'Lint & Format'],
      },
    });
    expect(atom?.kind === 'ci' && atom.checks.find((c) => c.name === 'CI')).toMatchObject({
      sha: MERGE,
      app: 'github-actions',
      workflow: '.github/workflows/ci.yml',
    });
  });

  it.each([
    ['ci.yml', 'CI'],
    ['CI', 'CI'],
    ['CI / checks', 'CI / checks'],
  ])('accepts green checks and jobs pinned to workflow %s (T14535)', async (workflow, workflowName) => {
    writeContext(optedIn);
    const r = await resolve({
      context: context('T1', ['testsPassed', 'qaPassed']),
      projectContext: {
        release: {
          prRequiredWorkflows: PINNED.release.prRequiredWorkflows.map((entry) =>
            entry.workflow === '.github/workflows/ci.yml' ? { ...entry, workflow } : entry,
          ),
        },
      },
      resolvePr: async () => ({
        ...merged,
        changedPaths: ['packages/core/src/a.ts', '.github/workflows/ci.yml'],
        changedFileCount: 2,
      }),
      treeOf: () => TREE,
      isAncestor: () => true,
      listWorkflows: async () => ({
        ok: true,
        workflows: [
          { name: workflowName, path: '.github/workflows/ci.yml' },
          { name: 'Lockfile Check', path: '.github/workflows/lockfile-check.yml' },
        ],
      }),
      fetchChecks: async () => ({
        ok: true,
        checks: allGreen.map((c) =>
          c.workflowPath === '.github/workflows/ci.yml' ? { ...c, workflowName } : c,
        ),
      }),
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.ok && r.atom.kind === 'ci' && r.atom.mainOnly).toBe(true);
  });

  it.each([
    [
      'two workflows carry the name',
      [
        { name: 'CI', path: '.github/workflows/ci.yml' },
        { name: 'CI', path: '.github/workflows/impostor.yml' },
      ],
      /which 2 workflows carry \(\.github\/workflows\/ci\.yml, \.github\/workflows\/impostor\.yml\), so it is ambiguous/,
    ],
    [
      'no workflow carries the name',
      [{ name: 'Other', path: '.github/workflows/ci.yml' }],
      /which no workflow of the repository carries/,
    ],
  ])('refuses a workflow-name pin when %s, with a fix to pin the file (T14540)', async (_why, workflows, why) => {
    writeContext(optedIn);
    // The impostor's runs are green and named like the pin: they must not count.
    const impostor = allGreen.map((c) => ({
      ...c,
      id: c.id + 1000,
      workflowPath: '.github/workflows/impostor.yml',
      workflowName: 'CI',
    }));
    const r = await resolve({
      context: context('T1', ['testsPassed', 'qaPassed']),
      projectContext: {
        release: {
          prRequiredWorkflows: PINNED.release.prRequiredWorkflows.map((entry) =>
            entry.workflow === '.github/workflows/ci.yml' ? { ...entry, workflow: 'CI' } : entry,
          ),
        },
      },
      listWorkflows: async () => ({ ok: true, workflows }),
      fetchChecks: async () => ({ ok: true, checks: impostor }),
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_INSUFFICIENT');
    expect(!r.ok && r.reason).toMatch(why);
    expect(!r.ok && r.reason).toContain('"workflow": ".github/workflows/<file>.yml"');
  });

  it('the workflow listing reads every page and fails closed when incomplete (T14540)', async () => {
    const page = (n: number, count: number, total: number) => ({
      total_count: total,
      workflows: Array.from({ length: count }, (_, i) => ({
        name: `W${n}-${i}`,
        path: `.github/workflows/w${n}-${i}.yml`,
      })),
    });
    // Three pages, the duplicate on the last: all read, so the name is ambiguous.
    const full = await listAllWorkflows(async (n) =>
      n < 3
        ? page(n, 100, 201)
        : { total_count: 201, workflows: [{ name: 'CI', path: '.github/workflows/late.yml' }] },
    );
    expect(full.ok && full.workflows.length).toBe(201);
    const withCi = full.ok
      ? [{ name: 'CI', path: '.github/workflows/ci.yml' }, ...full.workflows]
      : [];
    expect(
      resolveWorkflowNamePins({ CI: { app: 'github-actions', workflow: 'CI' } }, ['CI'], withCi).ok,
    ).toBe(false);
    // A short page before total_count, an unreadable page, and an endless listing all fail.
    expect((await listAllWorkflows(async () => page(1, 40, 120))).ok).toBe(false);
    expect((await listAllWorkflows(async (n) => (n === 1 ? page(1, 100, 150) : null))).ok).toBe(
      false,
    );
    const endless = await listAllWorkflows(async (n) => page(n, 100, 1_000_000));
    expect(!endless.ok && endless.reason).toMatch(/incomplete/);
  });

  it('a truncated workflow listing refuses a workflow-name pin (T14540)', async () => {
    writeContext(optedIn);
    const r = await resolve({
      context: context('T1', ['testsPassed', 'qaPassed']),
      projectContext: {
        release: {
          prRequiredWorkflows: PINNED.release.prRequiredWorkflows.map((entry) =>
            entry.workflow === '.github/workflows/ci.yml' ? { ...entry, workflow: 'CI' } : entry,
          ),
        },
      },
      listWorkflows: async () => ({
        ok: false,
        reason: 'gh api actions/workflows listed 100 of 150 workflows',
      }),
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/listed 100 of 150/);
  });

  it('a unique workflow-name pin is judged as a pin to its one file (T14540)', () => {
    const pins = { CI: { app: 'github-actions', workflow: 'CI' } };
    const workflows = [
      { name: 'CI', path: '.github/workflows/ci.yml' },
      { name: 'Release', path: '.github/workflows/release.yml' },
    ];
    const r = resolveWorkflowNamePins(pins, ['CI'], workflows);
    expect(r).toEqual({
      ok: true,
      pins: { CI: { app: 'github-actions', workflow: '.github/workflows/ci.yml' } },
    });
    const filePin = { CI: { app: 'github-actions', workflow: '.github/workflows/ci.yml' } };
    expect(resolveWorkflowNamePins(filePin, ['CI'], [])).toEqual({ ok: true, pins: filePin });
  });

  it('a scheduled run on the merge commit never decides its verdict (T13623)', async () => {
    writeContext(optedIn);
    const nightly = [
      check('CI', {
        source: 'workflow-run',
        workflowPath: '.github/workflows/ci.yml',
        event: 'schedule',
        id: 50,
        conclusion: 'failure',
      }),
      check('Unit Tests (ubuntu-latest, shard 1)', {
        workflowPath: '.github/workflows/ci.yml',
        event: 'schedule',
        id: 51,
        conclusion: 'failure',
      }),
    ];
    const r = await resolve({
      context: context('T1', ['testsPassed', 'qaPassed']),
      fetchChecks: async () => ({ ok: true, checks: [...allGreen, ...nightly] }),
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('refuses an unmerged PR through the pr: provenance result', async () => {
    writeContext(optedIn);
    const r = await resolve({
      resolvePr: async () => ({
        ok: false,
        reason: 'PR #42 is in state OPEN',
        codeName: 'E_EVIDENCE_INSUFFICIENT',
      }),
    });
    expect(!r.ok && r.reason).toMatch(/OPEN/);
  });

  it('refuses a PR that neither cites nor touches an unrelated task (fix 1)', async () => {
    writeContext(optedIn);
    const r = await resolve({ context: context('T999') });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_CONTENT_MISMATCH');
    expect(!r.ok && r.reason).toMatch(/PR #42 does not cite task T999 and T999 declares no files/);
  });

  it('T16532: reads the PR again when only its cached text does not name the task', async () => {
    writeContext(optedIn);
    const reads: boolean[] = [];
    const run = (body: string) =>
      resolve({
        context: context('T999'),
        resolvePr: async (_n, _roots, reread) => {
          reads.push(reread);
          return { ...merged, cacheHit: !reread, body: reread ? body : '' };
        },
      });
    const linked = await run('Closes: T999 AC1');
    expect(linked.ok, JSON.stringify(linked)).toBe(true);
    expect((await run('')).ok).toBe(false);
    expect(reads).toEqual([false, true, false, true]);

    // A failed second reading leaves the cached copy's refusal standing.
    const offline = await resolve({
      context: context('T999'),
      resolvePr: async (_n, _roots, reread) =>
        reread
          ? { ok: false, codeName: 'E_EVIDENCE_TOOL_FAILED', reason: 'gh is offline' }
          : { ...merged, cacheHit: true, body: '' },
    });
    expect(offline).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/does not cite task T999[\s\S]*gh is offline/),
    });
    expect(!offline.ok && offline.codeName).not.toBe('E_EVIDENCE_TOOL_FAILED');
  });

  it('ci:<component>@<integration> links the task through the component PR (T12671)', async () => {
    writeContext(optedIn);
    const viewed: number[] = [];
    const r = await resolve({
      componentPrNumber: 40,
      viewComponentPr: async (n) => {
        viewed.push(n);
        return {
          number: n,
          title: 'T1: work',
          body: '',
          headRefName: 'task/T1',
          baseRefName: 'some/other-branch',
          state: 'MERGED',
          mergeCommitSha: HEAD,
        };
      },
    });
    expect(viewed).toEqual([40]);
    expect(!r.ok && r.reason).toMatch(/Component PR #40 merged into some\/other-branch/);
  });

  it('a PR merged into an integration branch that later landed on the default branch: accepted', async () => {
    writeContext(optedIn);
    let asked = '';
    const r = await resolve({
      onDefaultBranch: (sha) => {
        asked = sha;
        return { ref: 'origin/main', landed: true };
      },
    });
    expect(asked).toBe(MERGE);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('a PR whose merge never reached the default branch: refused "not on origin/main"', async () => {
    writeContext(optedIn);
    const r = await resolve({ onDefaultBranch: () => ({ ref: 'origin/main', landed: false }) });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/not on origin\/main/);
  });

  it('refuses when the default branch cannot be determined', async () => {
    writeContext(optedIn);
    const r = await resolve({ onDefaultBranch: () => ({ ref: null, landed: false }) });
    expect(!r.ok && r.reason).toMatch(/Cannot determine origin's default branch/);
  });

  it('refuses without task context', async () => {
    writeContext(optedIn);
    const r = await resolve({ context: undefined });
    expect(!r.ok && r.reason).toMatch(/requires current task/);
  });

  it('refuses a gate whose ciChecks list is not configured (fix 4)', async () => {
    writeContext({ ciSatisfies: true, ciChecks: { tests: ['CI'] } });
    const r = await resolve({ context: context('T1', ['qaPassed']) });
    expect(!r.ok && r.reason).toMatch(/evidence\.ciChecks\.qa/);
    writeContext({ ciSatisfies: true });
    expect(!(await resolve()).ok).toBe(true);
  });

  it('refuses a ciChecks list that names a check outside the required set (fix 4)', async () => {
    writeContext({ ciSatisfies: true, ciChecks: { tests: ['Unit Tests'] } });
    const r = await resolve();
    expect(!r.ok && r.reason).toMatch(/not required \(tests:Unit Tests\)/);
  });

  it('refuses vacuous CI: an empty required-workflow set, from config or env, whatever ciSatisfies says (T13757)', async () => {
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    writeContext(optedIn);
    const fromConfig = await resolve({ projectContext: { release: { prRequiredWorkflows: [] } } });
    expect(!fromConfig.ok && fromConfig.codeName, JSON.stringify(fromConfig)).toBe(
      'E_EVIDENCE_CI_VACUOUS',
    );
    expect(!fromConfig.ok && fromConfig.reason).toMatch(
      /zero checks.*test-run:<report>.*qa-run:<receipt>.*tool:config-schema.*release\.prRequiredWorkflows/,
    );
    process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR] = '[]';
    const fromEnv = await resolve();
    expect(!fromEnv.ok && fromEnv.codeName).toBe('E_EVIDENCE_CI_VACUOUS');
  });

  it('refuses when the only CI run was posted by an app other than the pinned one (fix 3)', async () => {
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
    writeContext(optedIn);
    const forged = [
      ...allGreen.filter((c) => c.name !== 'CI'),
      check('CI', { appSlug: 'evil-bot', workflowPath: undefined }),
    ];
    const r = await resolve({ fetchChecks: async () => ({ ok: true, checks: forged }) });
    expect(!r.ok && r.reason).toMatch(/CI: posted by evil-bot/);
  });

  it('refuses when a check that attests a gate is unpinned, naming the fix (round 2 #3)', async () => {
    writeContext(optedIn);
    const r = await resolve({
      projectContext: {
        release: {
          prRequiredWorkflows: [
            { name: 'CI', app: 'github-actions', workflow: '.github/workflows/ci.yml' },
            'Lockfile Check',
            'Contracts Dep Lint',
          ],
        },
      },
      context: context('T1', ['qaPassed']),
    });
    expect(!r.ok && r.reason).toMatch(
      /unpinned check\(s\) Lockfile Check, Contracts Dep Lint: declare each in release\.prRequiredWorkflows/,
    );
  });

  describe('a PR that edits a pinned workflow: main push CI only (T13174)', () => {
    beforeEach(() => writeContext(optedIn));
    const editing: PrAtomResolution = {
      ...merged,
      changedPaths: ['packages/core/src/a.ts', '.github/workflows/ci.yml'],
      changedFileCount: 2,
    };
    const DESC = '1'.repeat(40);
    const onDesc = allGreen.map((c) => ({ ...c, headSha: DESC, event: 'push' }));
    const cancelledMerge = allGreen.map((c) =>
      c.workflowPath === '.github/workflows/ci.yml' ? { ...c, conclusion: 'cancelled' } : c,
    );
    const redHead = onHead.map((c) => ({ ...c, conclusion: 'failure' }));

    it("is attested by the merge commit's push CI, never consulting the PR's own runs", async () => {
      const fetched: string[] = [];
      const r = await resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => editing,
        // A tree-equal head would normally be consulted; for an edited workflow it is not.
        treeOf: () => TREE,
        isAncestor: () => true,
        fetchChecks: async (sha) => {
          fetched.push(sha);
          return { ok: true, checks: sha === MERGE ? allGreen : redHead };
        },
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.mainOnly).toBe(true);
      expect(fetched).toEqual([MERGE]);
    });

    it('a merge-commit push run whose jobs were skipped never counts', async () => {
      const unitSkipped = allGreen.map((c) =>
        c.name.startsWith('Unit Tests') ? { ...c, conclusion: 'skipped' } : c,
      );
      const r = await resolve({
        resolvePr: async () => editing,
        fetchChecks: async (sha) => ({ ok: true, checks: sha === MERGE ? unitSkipped : onHead }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/job Unit Tests \(ubuntu-latest, shard 1\): skipped/);
    });

    it('no main push run yet: refused with a wait-for-main-CI message, no local run', async () => {
      const r = await resolve({
        resolvePr: async () => editing,
        fetchChecks: async () => ({ ok: true, checks: [] }),
        listDescendants: () => [],
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /only main's push CI attests it \(T13174\): wait for the push run on aaaaaaaaaaaa/,
      );
      expect(!r.ok && r.reason).not.toMatch(/tool:test/);
    });

    it('a cancelled merge-commit run stands in for by a later green main run, even with a red PR head', async () => {
      const r = await resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => editing,
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelledMerge : sha === DESC ? onDesc : redHead,
        }),
        listDescendants: () => [DESC],
        isAncestor: (a, d) => a === MERGE && d === DESC,
        touchingCommits: () => [],
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(DESC);
      expect(atom?.descendantPrHeadSha).toBeUndefined();
      expect(atom?.mainOnly).toBe(true);
    });
  });

  describe("CI's own change-filter skip outside the package code roots (T14260)", () => {
    /** A GitHub Actions expression, as an unexpanded matrix job name carries it. */
    const gha = (expression: string): string => `\${{ ${expression} }}`;
    beforeEach(() => writeContext(optedIn));
    // Detect Changes skipped the package jobs; Scripts Tests ran; CI is green.
    const scriptsRun = [
      ...allGreen.map((c) =>
        c.name.startsWith('Unit Tests') || c.name === 'Type Check'
          ? { ...c, conclusion: 'skipped' }
          : c,
      ),
      check('Scripts Tests', { id: 9, workflowPath: '.github/workflows/ci.yml' }),
    ];
    const pr = (paths: string[]) => async () => ({
      ...merged,
      changedPaths: paths,
      changedFileCount: paths.length,
    });

    it('a scripts-only PR with the unit shards filter-skipped and CI green: accepted for both gates, the skip recorded', async () => {
      const r = await resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: pr(['scripts/__tests__/x.test.mjs']),
        fetchChecks: async () => ({ ok: true, checks: scriptsRun }),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.filterSkippedJobs?.testsPassed).toContain('Unit Tests (ubuntu-latest, shard 1)');
      expect(atom?.filterSkippedJobs?.qaPassed).toEqual(['Type Check']);
      expect(atom?.gateChecks?.qaPassed).toContain('Lint & Format');
    });

    it('the #1568 shape (.cleo/project-id only) and the #1772 shape (workflow, AGENTS.md, scripts): accepted with no covering config', async () => {
      for (const paths of [
        ['.cleo/project-id'],
        [
          '.github/workflows/arch-boundary-check.yml',
          'AGENTS.md',
          'scripts/__tests__/lint-sync-write-invariants.test.mjs',
          'scripts/lint-sync-write-invariants.mjs',
        ],
      ]) {
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          resolvePr: pr(paths),
          fetchChecks: async () => ({ ok: true, checks: scriptsRun }),
        });
        expect(r.ok, `${paths.join(', ')}: ${JSON.stringify(r)}`).toBe(true);
      }
    });

    it('a matrix Type Check skipped under its templated name counts as skipped (T14148)', async () => {
      // A matrix job skipped before expansion reports its raw `name:` template.
      const template = `Type Check${gha("matrix.node != '24.16.0' && format(' (Node {0})', matrix.node) || ''")}`;
      const templated = scriptsRun.map((c) =>
        c.name === 'Type Check' ? { ...c, name: template } : c,
      );
      const r = await resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: pr(['scripts/a.mjs']),
        fetchChecks: async () => ({ ok: true, checks: templated }),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    });

    it('a templated job name matches its glob by the static prefix only (T14148)', () => {
      const re = /^Type Check$/;
      expect(
        jobNameMatches(re, `Type Check${gha("matrix.node != '24.16.0' && ' (Node 26)' || ''")}`),
      ).toBe(true);
      expect(jobNameMatches(re, 'Type Check')).toBe(true);
      expect(jobNameMatches(re, `Type Checker${gha('x')}`)).toBe(false);
      expect(jobNameMatches(re, gha('matrix.name'))).toBe(false);
    });

    it('a package PR, a crate PR or a template .md whose shards were skipped: refused, never a filter skip', async () => {
      for (const path of [
        'packages/core/src/a.ts',
        'crates/cant-core/src/lib.rs',
        'packages/core/templates/CLEO-INJECTION.md',
      ]) {
        const r = await resolve({
          resolvePr: pr(['scripts/a.mjs', path]),
          fetchChecks: async () => ({ ok: true, checks: scriptsRun }),
        });
        expect(r.ok, path).toBe(false);
        expect(!r.ok && r.reason).toContain(`${path} is package code`);
      }
    });

    it('a CANCELLED unit shard is not a filter skip: refused even for a scripts-only PR', async () => {
      const cancelled = scriptsRun.map((c) =>
        c.name === 'Unit Tests (ubuntu-latest, shard 1)' ? { ...c, conclusion: 'cancelled' } : c,
      );
      const r = await resolve({
        resolvePr: pr(['scripts/a.mjs']),
        fetchChecks: async () => ({ ok: true, checks: cancelled }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/cancelled, not skipped by its filter/);
    });

    it('a gate job that ran and FAILED is not accepted by this rule', async () => {
      const failed = scriptsRun.map((c) =>
        c.name === 'Unit Tests (ubuntu-latest, shard 1)' ? { ...c, conclusion: 'failure' } : c,
      );
      const r = await resolve({
        resolvePr: pr(['scripts/a.mjs']),
        fetchChecks: async () => ({ ok: true, checks: failed }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/failure, not skipped by its filter/);
    });

    it('a required job missing entirely is not a filter skip: refused', async () => {
      const r = await resolve({
        resolvePr: pr(['scripts/a.mjs']),
        fetchChecks: async () => ({
          ok: true,
          checks: scriptsRun.filter((c) => !c.name.startsWith('Unit Tests')),
        }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/missing, not skipped/);
    });

    it("ci.yml's code filter runs the unit shards for every file under each package code root", () => {
      const ci = parseYaml(
        readFileSync(
          fileURLToPath(new URL('../../../../../.github/workflows/ci.yml', import.meta.url)),
          'utf-8',
        ),
      ) as {
        jobs: Record<string, { steps?: Array<{ id?: string; with?: { filters?: string } }> }>;
      };
      const filters = Object.values(ci.jobs)
        .flatMap((j) => j.steps ?? [])
        .find((s) => s.id === 'filter')?.with?.filters;
      const code = (parseYaml(filters ?? '') as { code?: string[] }).code ?? [];
      for (const root of PACKAGE_CODE_ROOTS) expect(code).toContain(`${root}**`);
      // No exclusion inside the code roots (a template .md is code).
      expect(code.filter((p) => p.startsWith('!'))).toEqual([]);
    });
  });

  describe('skipped jobs on a code task (round 2 #1)', () => {
    beforeEach(() => writeContext(optedIn));
    const unitSkipped = allGreen.map((c) =>
      c.name.startsWith('Unit Tests') ? { ...c, conclusion: 'skipped' } : c,
    );

    /** Package code: a filter skip never stands in for its tests (T14260). */
    const packageCode = async () => ({
      ...merged,
      changedPaths: ['packages/core/src/a.ts'],
      changedFileCount: 1,
    });

    it('code task with Unit Tests skipped: refused, naming the job', async () => {
      const r = await resolve({
        resolvePr: packageCode,
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/job Unit Tests \(ubuntu-latest, shard 1\): skipped/);
    });

    it('code task with a job missing entirely: refused', async () => {
      const r = await resolve({
        context: context('T1', ['qaPassed']),
        fetchChecks: async () => ({
          ok: true,
          checks: allGreen.filter((c) => c.name !== 'Type Check'),
        }),
      });
      expect(!r.ok && r.reason).toMatch(/job Type Check: not found/);
    });

    it('a docs LABEL does not excuse skipped jobs on a code diff (round 3 #1)', async () => {
      const labelled: EvidenceValidationContext = {
        ...context(),
        task: { ...context().task, labels: ['docs'] },
      };
      const r = await resolve({
        context: labelled,
        resolvePr: packageCode,
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/job Unit Tests \(ubuntu-latest, shard 1\): skipped/);
    });

    it('a docs-labelled task whose diff IS documentation only: accepted', async () => {
      const labelled: EvidenceValidationContext = {
        ...context(),
        task: { ...context().task, labels: ['docs'] },
      };
      const r = await resolve({
        context: labelled,
        resolvePr: async () => ({
          ...merged,
          changedPaths: ['docs/guide.md'],
          changedFileCount: 1,
        }),
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    });

    it('a .md under packages/** is code: a runtime template change with Unit Tests skipped is refused (round 3 #2)', async () => {
      const r = await resolve({
        resolvePr: async () => ({
          ...merged,
          changedPaths: ['packages/core/templates/CLEO-INJECTION.md'],
          changedFileCount: 1,
        }),
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/job Unit Tests.*skipped/);
    });

    it('a mixed diff (docs plus code) with Unit Tests skipped is refused (round 3 #3)', async () => {
      const r = await resolve({
        resolvePr: async () => ({
          ...merged,
          changedPaths: ['README.md', 'packages/core/src/a.ts'],
          changedFileCount: 2,
        }),
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok).toBe(false);
    });

    it('code task whose PR diff is documentation only: the skip is honest, accepted', async () => {
      const r = await resolve({
        resolvePr: async () => ({
          ...merged,
          changedPaths: ['AGENTS.md', 'docs/x.md'],
          changedFileCount: 2,
        }),
        fetchChecks: async () => ({ ok: true, checks: unitSkipped }),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    });

    it('code task with Unit Tests success: accepted, the jobs recorded', async () => {
      const r = await resolve();
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.gateChecks?.testsPassed).toEqual([
        'CI',
        'Unit Tests (ubuntu-latest, shard 1)',
        'Unit Tests (ubuntu-latest, shard 2)',
      ]);
    });

    it('code task without job globs configured: refused, naming the key', async () => {
      writeContext({ ciSatisfies: true, ciChecks: { tests: ['CI'], qa: ['CI'] } });
      const r = await resolve();
      expect(!r.ok && r.reason).toMatch(/evidence\.ciChecks\.jobs\.tests/);
    });

    it('a job posted by a workflow outside the pinned ones never counts', async () => {
      const elsewhere = allGreen.map((c) =>
        c.name.startsWith('Unit Tests') ? { ...c, workflowPath: '.github/workflows/other.yml' } : c,
      );
      const r = await resolve({ fetchChecks: async () => ({ ok: true, checks: elsewhere }) });
      expect(!r.ok && r.reason).toMatch(/job Unit Tests\*: not found/);
    });
  });

  describe('PR-head substitution', () => {
    beforeEach(() => writeContext(optedIn));
    const cancelledOnMerge = allGreen.map((c) =>
      c.name === 'CI' ? { ...c, conclusion: 'cancelled' } : c,
    );
    const trees =
      (map: Record<string, string>) =>
      (sha: string): string | null =>
        map[sha] ?? null;

    it('tree-equal head with the merge parent as its ancestor: accepted, head sha recorded', async () => {
      const r = await resolve({
        fetchChecks: async (sha) => ({ ok: true, checks: sha === HEAD ? onHead : [] }),
        treeOf: trees({ [MERGE]: TREE, [HEAD]: TREE }),
        isAncestor: (a, d) => a === PARENT && d === HEAD,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.testedTree).toBe(TREE);
      expect(r.ok && r.atom.checks.every((c) => c.sha === HEAD && c.event === 'pull_request')).toBe(
        true,
      );
    });

    it('cancelled main push run + tree-equal PR run: accepted', async () => {
      const r = await resolve({
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelledOnMerge : sha === HEAD ? onHead : [],
        }),
        treeOf: trees({ [MERGE]: TREE, [HEAD]: TREE }),
        isAncestor: () => true,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const bySha = Object.fromEntries((r.ok ? r.atom.checks : []).map((c) => [c.name, c.sha]));
      expect(bySha).toEqual({ CI: HEAD, 'Lockfile Check': MERGE, 'Contracts Dep Lint': MERGE });
    });

    it('tree-different head: refused, falling back to merge-commit checks', async () => {
      const r = await resolve({
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelledOnMerge : sha === HEAD ? onHead : [],
        }),
        treeOf: trees({ [MERGE]: TREE, [HEAD]: 'd'.repeat(40) }),
        isAncestor: () => true,
      });
      expect(!r.ok && r.reason).toMatch(/CI: cancelled on merge commit/);
    });

    it('COUNTEREXAMPLE: equal trees but the merge parent is not an ancestor of the head: refused (fix 2)', async () => {
      // Base gained X, CI tested head+X, base reverted X: the merge tree equals
      // the head tree, yet the head WITHOUT X was never tested.
      const r = await resolve({
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelledOnMerge : sha === HEAD ? onHead : [],
        }),
        treeOf: trees({ [MERGE]: TREE, [HEAD]: TREE }),
        isAncestor: () => false,
      });
      expect(!r.ok && r.reason).toMatch(/CI: cancelled on merge commit/);
    });

    it('unknown trees never count as equal', async () => {
      const r = await resolve({
        fetchChecks: async (sha) => ({ ok: true, checks: sha === HEAD ? onHead : [] }),
        treeOf: () => null,
        isAncestor: () => true,
      });
      expect(r.ok).toBe(false);
    });
  });

  describe('different PR and main jobs (T14577)', () => {
    const jobs: NonNullable<CiChecksConfig['jobs']> = {
      tests: { pullRequest: ['PR guards and affected tests*'], push: ['Full Suite*'] },
      qa: { pullRequest: ['PR Type Check', 'PR Lint'], push: ['Main Type Check', 'Main Lint'] },
    };
    const mainJobs = allGreen.map((c) => ({
      ...c,
      name: c.name
        .replace('Unit Tests', 'Full Suite')
        .replace('Type Check', 'Main Type Check')
        .replace('Lint & Format', 'Main Lint'),
    }));
    const prJobs = onHead.map((c) => ({
      ...c,
      name: c.name
        .replace('Unit Tests', 'PR guards and affected tests')
        .replace('Type Check', 'PR Type Check')
        .replace('Lint & Format', 'PR Lint'),
    }));
    const DESC = '1'.repeat(40);
    const laterJobs = mainJobs.map((c) => ({ ...c, headSha: DESC }));

    function perEvent(
      mergeChecks = mainJobs,
      headChecks = prJobs,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      return resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => ({ ...merged, changedPaths: ['packages/core/src/a.ts'] }),
        treeOf: (sha) => (sha === MERGE ? TREE : 'd'.repeat(40)),
        fetchChecks: async (sha) => ({
          ok: true,
          checks:
            sha === MERGE ? mergeChecks : sha === HEAD ? headChecks : sha === DESC ? laterJobs : [],
        }),
        ...extra,
      });
    }

    beforeEach(() => writeContext({ ...optedIn, ciChecks: { ...optedIn.ciChecks, jobs } }));

    it('reads the per-event lists and accepts them in the shipped schema', () => {
      expect(readCiChecks(root).jobs).toEqual(jobs);
      const schema: Parameters<typeof checkSchema>[1] = JSON.parse(
        readFileSync(
          fileURLToPath(new URL('../../../schemas/project-context.schema.json', import.meta.url)),
          'utf-8',
        ),
      );
      expect(
        checkSchema(
          {
            schemaVersion: '1.0.0',
            detectedAt: '2026-11-14T00:00:00Z',
            projectTypes: ['node'],
            evidence: { ciChecks: { jobs } },
          },
          schema,
        ),
      ).toEqual([]);
    });

    it('accepts green PR and main jobs when main advanced, recording both job lists', async () => {
      const r = await perEvent();
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.gateChecks).toMatchObject({
        testsPassed: [
          'CI',
          ...prJobs.filter((c) => c.name.startsWith('PR guards')).map((c) => c.name),
          ...mainJobs.filter((c) => c.name.startsWith('Full Suite')).map((c) => c.name),
        ],
        qaPassed: expect.arrayContaining([
          'PR Type Check',
          'PR Lint',
          'Main Type Check',
          'Main Lint',
        ]),
      });
    });

    it.each([
      true,
      false,
    ])('pending push jobs keep wait guidance with required checks pending=%s', async (requiredPending) => {
      const pending = mainJobs
        .filter(
          (c) =>
            !requiredPending || (!c.name.startsWith('Full Suite') && !c.name.startsWith('Main ')),
        )
        .map((c) =>
          (
            requiredPending
              ? c.workflowPath === '.github/workflows/ci.yml'
              : c.name.startsWith('Full Suite')
          )
            ? { ...c, status: 'in_progress', conclusion: null }
            : c,
        );
      const r = await perEvent(pending, prJobs, {
        treeOf: () => TREE,
        isAncestor: (a, d) => a === PARENT && d === HEAD,
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain('pending');
      expect(!r.ok && r.reason).toMatch(/wait.*finish/i);
      expect(!r.ok && r.reason).toContain('evidence.ciChecks.jobs.tests.push');
    });

    describe.each(['tests', 'qa'] as const)('%s requirements', (key) => {
      describe.each(['pull_request', 'push'] as const)('%s runs', (event) => {
        it.each([
          'failure',
          'cancelled',
          'skipped',
          'missing',
          'pending',
        ] as const)('refuses a %s job even when the other side is green, naming its config key', async (state) => {
          const prefix =
            key === 'tests'
              ? event === 'push'
                ? 'Full Suite'
                : 'PR guards'
              : event === 'push'
                ? 'Main Type Check'
                : 'PR Type Check';
          const bad = (checks: CommitCheck[]) =>
            state === 'missing'
              ? checks.filter((c) => !c.name.startsWith(prefix))
              : checks.map((c) =>
                  c.name.startsWith(prefix)
                    ? {
                        ...c,
                        status: state === 'pending' ? 'in_progress' : 'completed',
                        conclusion: state === 'pending' ? null : state,
                      }
                    : c,
                );
          const r = await perEvent(
            event === 'push' ? bad(mainJobs) : mainJobs,
            event === 'pull_request' ? bad(prJobs) : prJobs,
          );
          expect(r.ok).toBe(false);
          expect(!r.ok && r.reason).toContain(
            `evidence.ciChecks.jobs.${key}.${event === 'push' ? 'push' : 'pullRequest'}`,
          );
        });
      });
    });

    it.each([
      'pullRequest',
      'push',
    ] as const)('refuses a missing or empty %s config list', async (key) => {
      for (const value of [undefined, [], [' '], [1]]) {
        writeContext({
          ...optedIn,
          ciChecks: {
            ...optedIn.ciChecks,
            jobs: {
              ...jobs,
              tests: { pullRequest: ['PR guards*'], push: ['Full Suite*'], [key]: value },
            },
          },
        });
        const r = await perEvent();
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toContain(`evidence.ciChecks.jobs.tests.${key}`);
      }
    });

    it('a push run on the PR head or a non-push run on main cannot satisfy the event lists', async () => {
      expect(
        (
          await perEvent(
            mainJobs,
            prJobs.map((c) => ({ ...c, event: 'push' })),
          )
        ).ok,
      ).toBe(false);
      expect(
        (
          await perEvent(
            mainJobs.map((c) => ({ ...c, event: 'workflow_dispatch' })),
            prJobs,
          )
        ).ok,
      ).toBe(false);
    });

    it('a later green rerun of another event cannot hide a red PR job', async () => {
      const red = prJobs.find((c) => c.name.startsWith('PR guards'))!;
      const r = await perEvent(mainJobs, [
        ...prJobs,
        { ...red, id: 20, conclusion: 'failure' },
        { ...red, id: 30, event: 'push' },
      ]);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain('evidence.ciChecks.jobs.tests.pullRequest');
    });

    it('a workflow edit remains main-only, without consulting the PR head', async () => {
      const asked: string[] = [];
      const r = await perEvent(mainJobs, [], {
        resolvePr: async () => ({ ...merged, changedPaths: ['.github/workflows/ci.yml'] }),
        fetchChecks: async (sha) => {
          asked.push(sha);
          return { ok: true, checks: sha === MERGE ? mainJobs : [] };
        },
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.mainOnly).toBe(true);
      expect(asked).not.toContain(HEAD);
    });

    it('keeps the T14260 main filter skip, while requiring the PR jobs to pass', async () => {
      const skipped = mainJobs.map((c) =>
        c.name.startsWith('Full Suite') ? { ...c, conclusion: 'skipped' } : c,
      );
      const scriptsOnly: Partial<ResolveCiEvidenceOptions> = {
        resolvePr: async () => ({ ...merged, changedPaths: ['scripts/a.mjs'] }),
      };
      const green = await perEvent(skipped, prJobs, scriptsOnly);
      expect(green.ok, JSON.stringify(green)).toBe(true);
      expect(green.ok && green.atom.filterSkippedJobs?.testsPassed).toEqual(
        mainJobs.filter((c) => c.name.startsWith('Full Suite')).map((c) => c.name),
      );
      const red = await perEvent(
        skipped,
        prJobs.map((c) => (c.name.startsWith('PR guards') ? { ...c, conclusion: 'skipped' } : c)),
        scriptsOnly,
      );
      expect(red.ok).toBe(false);
      expect(!red.ok && red.reason).toContain('evidence.ciChecks.jobs.tests.pullRequest');
    });

    it.each([
      false,
      true,
    ])('keeps the T13809 quarantine-budget exception with a tree-equal head=%s', async (equalTree) => {
      const budget = mainJobs.map((c) =>
        c.name === 'Full Suite (ubuntu-latest, shard 1)'
          ? { ...c, id: 77, conclusion: 'failure' }
          : equalTree && c.name === 'CI'
            ? { ...c, conclusion: 'failure' }
            : c,
      );
      const r = await perEvent(budget, prJobs, {
        ...(equalTree
          ? { treeOf: () => TREE, isAncestor: (a: string, d: string) => a === PARENT && d === HEAD }
          : {}),
        fetchJobLog: async (id) =>
          id === 77
            ? [
                'Test Files  1 passed (1)',
                '     Tests  1 passed (1)',
                '  Start at  07:45:10',
                '  Duration  1s',
                '### Flaky quarantine over budget',
                '11 tests are quarantined (most 10).',
              ].join('\n')
            : null,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    });

    it('a legacy array still accepts green merge jobs without requiring the PR head', async () => {
      writeContext(optedIn);
      expect(
        (
          await resolve({
            fetchChecks: async (sha) => ({ ok: true, checks: sha === MERGE ? allGreen : [] }),
          })
        ).ok,
      ).toBe(true);
    });

    it('a legacy list naming PR-only jobs refuses with the per-event keys that fix it', async () => {
      writeContext({
        ...optedIn,
        ciChecks: { ...optedIn.ciChecks, jobs: { tests: ['PR guards*'] } },
      });
      const r = await perEvent();
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain('evidence.ciChecks.jobs.tests.pullRequest');
      expect(!r.ok && r.reason).toContain('evidence.ciChecks.jobs.tests.push');
    });

    describe('T12742 descendant push jobs', () => {
      const cancelled = mainJobs.map((c) =>
        c.workflowPath === '.github/workflows/ci.yml' ? { ...c, conclusion: 'cancelled' } : c,
      );
      const descendantOptions: Partial<ResolveCiEvidenceOptions> = {
        listDescendants: () => [DESC],
        isAncestor: (a, d) => a === MERGE && d === DESC,
        touchingCommits: () => [],
      };

      it('accepts separate green PR and descendant job lists, recording the stand-in', async () => {
        const r = await perEvent(cancelled, prJobs, descendantOptions);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.descendantSha).toBe(DESC);
        expect(r.ok && r.atom.descendantPrHeadSha).toBe(HEAD);
      });

      it('a tree-equal head still searches for an unmet push side, while arrays retain head substitution', async () => {
        const equalTree: Partial<ResolveCiEvidenceOptions> = {
          ...descendantOptions,
          treeOf: () => TREE,
          isAncestor: (a, d) => (a === PARENT && d === HEAD) || (a === MERGE && d === DESC),
        };
        const r = await perEvent(cancelled, prJobs, equalTree);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.descendantSha).toBe(DESC);
        expect(r.ok && r.atom.checks.some((c) => c.sha === DESC && c.event === 'push')).toBe(true);
        writeContext({
          ...optedIn,
          ciChecks: {
            ...optedIn.ciChecks,
            jobs: { tests: ['PR guards and affected tests*'], qa: ['PR Type Check', 'PR Lint'] },
          },
        });
        const legacy = await perEvent(cancelled, prJobs, equalTree);
        expect(legacy.ok, JSON.stringify(legacy)).toBe(true);
        expect(legacy.ok && legacy.atom.descendantSha).toBeUndefined();
      });

      it.each([
        'pull_request',
        'push',
      ] as const)('refuses a red or missing %s job even when the other side is green', async (event) => {
        for (const state of ['failure', 'missing']) {
          const bad = (checks: CommitCheck[]) =>
            state === 'missing'
              ? checks.filter(
                  (c) => !c.name.startsWith(event === 'push' ? 'Full Suite' : 'PR guards'),
                )
              : checks.map((c) =>
                  c.name.startsWith(event === 'push' ? 'Full Suite' : 'PR guards')
                    ? { ...c, conclusion: state }
                    : c,
                );
          const r = await perEvent(cancelled, prJobs, {
            ...descendantOptions,
            fetchChecks: async (sha) => ({
              ok: true,
              checks:
                sha === MERGE
                  ? cancelled
                  : sha === HEAD
                    ? event === 'pull_request'
                      ? bad(prJobs)
                      : prJobs
                    : sha === DESC
                      ? event === 'push'
                        ? bad(laterJobs)
                        : laterJobs
                      : [],
            }),
          });
          expect(r.ok).toBe(false);
          expect(!r.ok && r.reason).toContain(
            `evidence.ciChecks.jobs.tests.${event === 'push' ? 'push' : 'pullRequest'}`,
          );
        }
      });
    });
  });

  describe('PR-only aggregate and main-only required checks (T14602)', () => {
    const workflow = '.github/workflows/ci.yml';
    const mainNames = ['Main build', 'Main types', 'Main lint', 'Main tests', 'Main security'];
    const release: ProjectReleaseContext = {
      prRequiredWorkflows: [
        { name: 'PR checks', app: 'github-actions', workflow, event: 'pull_request' },
        ...mainNames.map((name) => ({
          name,
          app: 'github-actions',
          workflow,
          event: 'push' as const,
        })),
      ],
    };
    const prChecks = [
      check('PR checks', { headSha: HEAD, event: 'pull_request', workflowPath: workflow }),
      ...mainNames.map((name) =>
        check(name, {
          headSha: HEAD,
          event: 'pull_request',
          workflowPath: workflow,
          conclusion: 'skipped',
        }),
      ),
    ];
    const mergeChecks = [
      check('PR checks', { workflowPath: workflow, conclusion: 'skipped' }),
      ...mainNames.map((name) => check(name, { workflowPath: workflow })),
    ];
    const DESC = '1'.repeat(40);
    const later = mergeChecks.map((c) => ({ ...c, headSha: DESC }));

    function axiom(
      main = mergeChecks,
      pr = prChecks,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      return resolve({
        projectContext: { release },
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => ({ ...merged, changedPaths: ['packages/core/src/a.ts'] }),
        treeOf: (sha) => (sha === MERGE ? TREE : 'd'.repeat(40)),
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? main : sha === HEAD ? pr : sha === DESC ? later : [],
        }),
        workspaceWideReason: async () => null,
        listDescendants: () => [],
        ...extra,
      });
    }

    beforeEach(() => {
      delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
      writeContext({
        ciSatisfies: true,
        ciChecks: {
          tests: ['PR checks', 'Main tests'],
          qa: ['PR checks', 'Main build', 'Main types', 'Main lint', 'Main security'],
          jobs: {
            tests: { pullRequest: ['PR checks'], push: ['Main tests'] },
            qa: {
              pullRequest: ['PR checks'],
              push: ['Main build', 'Main types', 'Main lint', 'Main security'],
            },
          },
        },
      });
    });

    it('accepts both green sides after main advanced, ignoring opposite-event skips', async () => {
      const r = await axiom();
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'PR checks', sha: HEAD, event: 'pull_request' }),
          ...mainNames.map((name) => expect.objectContaining({ name, sha: MERGE, event: 'push' })),
        ]),
      );
    });

    // Reduced from the read-only board-repair/event-map captures and their GitHub check suites.
    const axiomPrs = [
      {
        number: 2536,
        head: '5210e10279108aa6f9dc57c0809f24ae686a91f5',
        merge: 'a97457cc6a76ed8dea03094bbca26ce74bfaaebf',
        prRun: 43689966012,
        suite: 118288880719,
        mergeConclusion: 'success',
      },
      {
        number: 2532,
        head: '26593567c8ea1d0cebed455786972e348c767d6f',
        merge: 'a996a72742dac1864381dd01be1e495acd574f2e',
        prRun: 43728679722,
        suite: 118389831327,
        mergeConclusion: 'success',
      },
      {
        number: 2496,
        head: '152452df293d0278e22ac17cf2df7b2e192f7693',
        merge: 'd865c0e0b721e8145761dce1fd3922cd51b17989',
        prRun: 43671128931,
        suite: 118239386859,
        mergeConclusion: 'failure',
      },
      {
        number: 2514,
        head: '7854f031fac3756c64846ce1b66822f2c07f99e4',
        merge: '1aca47e58f15f16afa029e075d3704ac117af189',
        prRun: 43661659134,
        suite: 118214879567,
        mergeConclusion: 'cancelled',
      },
    ];

    it.each(
      axiomPrs,
    )('axiom #$number: judges its captured PR matrix and merge verdict separately', async (fixture) => {
      const checks = [
        ...prChecks.map((c) => ({ ...c, headSha: fixture.head, runId: fixture.prRun })),
        ...[1, 2, 3].map((leg) =>
          check(`PR guards and affected tests (${leg}/3)`, {
            headSha: fixture.head,
            event: 'pull_request',
            workflowPath: workflow,
            runId: fixture.prRun,
          }),
        ),
      ];
      if (fixture.number === 2496) {
        checks.push(
          check(AXIOM_MATRIX_TEMPLATE, {
            headSha: fixture.head,
            event: 'pull_request',
            workflowPath: workflow,
            runId: 43671121362,
            conclusion: 'skipped',
          }),
        );
      }
      expect(
        evaluateJobs(
          ['PR guards and affected tests'],
          checks,
          fixture.head,
          { app: 'github-actions', workflows: [workflow] },
          'pull_request',
        ).ok,
      ).toBe(true);
      const main = mergeChecks.map((c) => ({
        ...c,
        headSha: fixture.merge,
        conclusion: c.name === 'PR checks' ? 'skipped' : fixture.mergeConclusion,
      }));
      const r = evaluateMergeCommitChecks(
        ['PR checks', ...mainNames],
        [...checks, ...main],
        fixture.merge,
        {
          prHeadSha: fixture.head,
          pins: readRequiredCheckPins({ release }),
        },
      );
      expect(r.ok).toBe(fixture.mergeConclusion === 'success');
      if (!r.ok) expect(r.reasons.join(' ')).toContain(fixture.mergeConclusion);
    });

    it('carries check-suite workflow identities through the default fetch for axiom #2496', async () => {
      const fixture = axiomPrs.find((p) => p.number === 2496)!;
      execFileSync('git', ['init', root], { stdio: 'ignore' });
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const runs = [
        { id: 43671121362, check_suite_id: 118239368095, conclusion: 'skipped' },
        { id: fixture.prRun, check_suite_id: fixture.suite, conclusion: 'success' },
      ];
      const jobs = [
        {
          name: AXIOM_MATRIX_TEMPLATE,
          conclusion: 'skipped',
          check_suite: { id: 118239368095 },
        },
        ...[1, 2, 3].map((leg) => ({
          name: `PR guards and affected tests (${leg}/3)`,
          conclusion: 'success',
          check_suite: { id: fixture.suite },
        })),
      ];
      writeFileSync(
        join(bin, 'gh'),
        [
          '#!/bin/sh',
          'case "$*" in',
          '  --version) exit 0 ;;',
          `  *actions/runs*) printf '%s' '${JSON.stringify({ workflow_runs: runs.map((r) => ({ ...r, name: 'CI', head_sha: fixture.head, event: 'pull_request', path: workflow, status: 'completed' })) })}' ;;`,
          `  *check-runs*) printf '%s' '${JSON.stringify({ check_runs: jobs.map((j, i) => ({ ...j, id: i + 1, head_sha: fixture.head, status: 'completed', app: { slug: 'github-actions' } })) })}' ;;`,
          '  *) exit 1 ;;',
          'esac',
        ].join('\n'),
        { mode: 0o755 },
      );
      const priorPath = process.env['PATH'];
      process.env['PATH'] = `${bin}:${priorPath}`;
      try {
        const fetched = await defaultFetchChecks(fixture.head, root);
        expect(fetched.ok).toBe(true);
        if (!fetched.ok) return;
        expect(fetched.checks.filter((c) => c.source === 'check-run').map((c) => c.runId)).toEqual([
          43671121362,
          fixture.prRun,
          fixture.prRun,
          fixture.prRun,
        ]);
        expect(
          evaluateJobs(
            ['PR guards and affected tests'],
            fetched.checks,
            fixture.head,
            { app: 'github-actions', workflows: [workflow] },
            'pull_request',
          ).ok,
        ).toBe(true);
      } finally {
        if (priorPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = priorPath;
      }
    });

    it.each([
      'pull_request',
      'push',
    ] as const)('names the missing %s config side and gives a concrete entry', async (event) => {
      const names = event === 'push' ? ['PR checks'] : mainNames;
      writeContext({ ciSatisfies: true, ciChecks: { tests: names, qa: names } });
      const r = await axiom(mergeChecks, prChecks, {
        projectContext: {
          release: {
            prRequiredWorkflows: release.prRequiredWorkflows?.filter(
              (pin) => typeof pin === 'string' || pin.event !== event,
            ),
          },
        },
      });
      expect(!r.ok && r.reason).toContain(`missing a "${event}" required check`);
      expect(!r.ok && r.reason).toContain(`"event": "${event}"`);
      expect(!r.ok && r.reason).toContain('keep the other event entry');
    });

    it.each([
      'pull_request',
      'push',
    ] as const)('refuses a status-only %s pin with its event limitation', async (event) => {
      const r = await axiom(
        event === 'push' ? mergeChecks.filter((c) => c.name !== 'Main tests') : mergeChecks,
        event === 'pull_request' ? [] : prChecks,
      );
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain('commit statuses carry no triggering event');
      expect(!r.ok && r.reason).toContain('status-only event pin is refused');
    });

    it.each([
      'pull_request',
      'push',
    ] as const)('refuses red, missing, skipped, cancelled or pending %s checks', async (event) => {
      const name = event === 'pull_request' ? 'PR checks' : 'Main tests';
      for (const state of ['failure', 'missing', 'skipped', 'cancelled', 'pending']) {
        const bad = (checks: CommitCheck[]) =>
          state === 'missing'
            ? checks.filter((c) => c.name !== name)
            : checks.map((c) =>
                c.name === name
                  ? {
                      ...c,
                      conclusion: state === 'pending' ? null : state,
                      status: state === 'pending' ? 'in_progress' : 'completed',
                    }
                  : c,
              );
        const r = await axiom(
          event === 'push' ? bad(mergeChecks) : mergeChecks,
          event === 'pull_request' ? bad(prChecks) : prChecks,
        );
        expect(r.ok, `${event}: ${state}`).toBe(false);
        expect(!r.ok && r.reason).toContain(name);
        expect(!r.ok && r.reason).toContain('release.prRequiredWorkflows[].event');
      }
    });

    it('never substitutes a tree-equal PR head for an explicitly required push check', async () => {
      const r = await axiom(
        mergeChecks.filter((c) => c.name !== 'Main tests'),
        [
          ...prChecks.filter((c) => c.name !== 'Main tests'),
          check('Main tests', { headSha: HEAD, event: 'pull_request', workflowPath: workflow }),
        ],
        { treeOf: () => TREE, isAncestor: (a, d) => a === PARENT && d === HEAD },
      );
      expect(r.ok).toBe(false);
    });

    it('accepts a qualifying T12742 descendant with different PR and push checks, and rechecks each side', async () => {
      const cancelled = mergeChecks.map((c) => ({ ...c, conclusion: 'cancelled' }));
      const r = await axiom(cancelled, prChecks, {
        listDescendants: () => [DESC],
        isAncestor: (a, d) => a === MERGE && d === DESC,
        touchingCommits: () => [],
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(r.atom.descendantSha).toBe(DESC);
      expect(r.atom.descendantPrHeadSha).toBe(HEAD);
      const fetch: NonNullable<ResolveCiEvidenceOptions['fetchChecks']> = async (sha) => ({
        ok: true,
        checks: sha === HEAD ? prChecks : later,
      });
      expect(await recheckCiDescendantAtom(r.atom, root, fetch)).toEqual({ ok: true });
      for (const sha of [HEAD, DESC]) {
        const red = await recheckCiDescendantAtom(r.atom, root, async (at) => {
          const fetched = await fetch(at, root);
          return fetched.ok && at === sha
            ? { ok: true, checks: fetched.checks.map((c) => ({ ...c, conclusion: 'failure' })) }
            : fetched;
        });
        expect(red.ok).toBe(false);
      }
    });

    it('refuses cancelled merge CI without a qualifying descendant and names the rule', async () => {
      const r = await axiom(mergeChecks.map((c) => ({ ...c, conclusion: 'cancelled' })));
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain(
        'cancelled merge run is refused unless a qualifying descendant exists under the T12742 descendant rule',
      );
    });

    it('preserves evolved hunks while rejecting missing hunks or changed CI definitions', async () => {
      const cancelled = mergeChecks.map((c) => ({ ...c, conclusion: 'cancelled' }));
      const descendants: Partial<ResolveCiEvidenceOptions> = {
        listDescendants: () => [DESC],
        isAncestor: (a, d) => a === MERGE && d === DESC,
        touchingCommits: (_merge, _desc, paths) =>
          paths.includes('packages/core/src/a.ts') ? [{ sha: DESC, parents: 1 }] : [],
        missingPrHunk: () => null,
        defaultBranchHead: () => null,
      };
      expect((await axiom(cancelled, prChecks, descendants)).ok).toBe(true);
      const rewritten = await axiom(cancelled, prChecks, {
        ...descendants,
        missingPrHunk: () => 'a.ts: added hunk was removed',
      });
      expect(rewritten.ok).toBe(false);
      expect(!rewritten.ok && rewritten.reason).toContain('no longer intact');
      const changedCi = await axiom(cancelled, prChecks, {
        ...descendants,
        touchingCommits: () => [{ sha: DESC, parents: 1 }],
      });
      expect(changedCi.ok).toBe(false);
      expect(!changedCi.ok && changedCi.reason).toContain('CI definition');
    });

    it('preserves the nonTest quarantine rule before accepting a green descendant', async () => {
      const budget = [
        ...mergeChecks.map((c) => (c.name === 'Main tests' ? { ...c, conclusion: 'failure' } : c)),
        check('Test shard', { id: 77, workflowPath: workflow, conclusion: 'failure' }),
      ];
      const r = await axiom(budget, prChecks, {
        listDescendants: () => [DESC],
        isAncestor: (a, d) => a === MERGE && d === DESC,
        touchingCommits: () => [],
        fetchJobLog: async (id) =>
          id === 77
            ? 'Test Files  1 passed (1)\n     Tests  1 passed (1)\n  Start at  07:45:10\n  Duration  1s\n### Flaky quarantine over budget\n11 tests are quarantined (most 10).'
            : null,
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.nonTestFailures).toEqual([{ name: 'Test shard', mergeRunId: 77 }]);
    });

    it('retains both event sides when a workspace-wide change uses the current main head', async () => {
      const r = await axiom(
        mergeChecks.map((c) => ({ ...c, conclusion: 'cancelled' })),
        prChecks,
        {
          workspaceWideReason: async () => 'pnpm-lock.yaml',
          defaultBranchHead: () => DESC,
          isAncestor: (a, d) => a === MERGE && d === DESC,
        },
      );
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(r.atom.descendantPrHeadSha).toBe(HEAD);
      expect(r.atom.pullRequestChecks).toEqual(['PR checks']);
      const rechecked = await recheckCiDescendantAtom(r.atom, root, async (sha) => ({
        ok: true,
        checks: sha === HEAD ? [] : later,
      }));
      expect(rechecked.ok).toBe(false);
      expect(!rechecked.ok && rechecked.reason).toContain('PR checks');
    });

    it('keeps unscoped workspace-wide checks push-only when mixed with event-scoped entries', async () => {
      const cancelled = [
        ...mergeChecks.map((c) => ({ ...c, conclusion: 'cancelled' })),
        check('Shared check', { workflowPath: workflow, conclusion: 'cancelled' }),
      ];
      const current = [...later, check('Shared check', { workflowPath: workflow, headSha: DESC })];
      const r = await axiom(cancelled, prChecks, {
        projectContext: {
          release: {
            prRequiredWorkflows: [
              ...(release.prRequiredWorkflows ?? []),
              { name: 'Shared check', app: 'github-actions', workflow },
            ],
          },
        },
        workspaceWideReason: async () => 'pnpm-lock.yaml',
        defaultBranchHead: () => DESC,
        isAncestor: (a, d) => a === MERGE && d === DESC,
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelled : sha === HEAD ? prChecks : sha === DESC ? current : [],
        }),
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      if (!r.ok) return;
      expect(r.atom.pullRequestChecks).toEqual(['PR checks']);
      expect(
        await recheckCiDescendantAtom(r.atom, root, async (sha) => ({
          ok: true,
          checks: sha === HEAD ? prChecks : current,
        })),
      ).toEqual({ ok: true });
    });

    it('keeps workflow edits main-only and never fetches the PR head', async () => {
      const asked: string[] = [];
      const r = await axiom(mergeChecks, [], {
        resolvePr: async () => ({ ...merged, changedPaths: [workflow] }),
        fetchChecks: async (sha) => {
          asked.push(sha);
          return { ok: true, checks: sha === MERGE ? mergeChecks : [] };
        },
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.mainOnly).toBe(true);
      expect(asked).not.toContain(HEAD);
      expect(r.ok && r.atom.gateChecks.testsPassed).not.toContain('PR checks');
    });

    it('validates event pins in the shipped schema and rejects malformed or duplicate events', async () => {
      const schema: Parameters<typeof checkSchema>[1] = JSON.parse(
        readFileSync(
          fileURLToPath(new URL('../../../schemas/project-context.schema.json', import.meta.url)),
          'utf-8',
        ),
      );
      expect(
        checkSchema(
          {
            schemaVersion: '1.0.0',
            detectedAt: '2026-11-15T00:00:00Z',
            projectTypes: ['node'],
            release,
          },
          schema,
        ),
      ).toEqual([]);
      for (const event of ['schedule', 'pull_request']) {
        const bad = await axiom(mergeChecks, prChecks, {
          projectContext: {
            release: {
              prRequiredWorkflows: [
                ...(release.prRequiredWorkflows ?? []),
                { name: 'PR checks', app: 'github-actions', workflow, event },
              ],
            },
          },
        });
        expect(bad.ok).toBe(false);
        expect(!bad.ok && bad.reason).toContain('release.prRequiredWorkflows');
      }
    });
  });

  describe('green main CI on a descendant commit (T12742)', () => {
    beforeEach(() => writeContext(optedIn));
    const CI_WORKFLOW = '.github/workflows/ci.yml';
    /** The whole ci.yml run was cancelled by the concurrency group; Lockfile Check is green. */
    const cancelledMerge = allGreen.map((c) =>
      c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
    );
    const onSha = (sha: string, patch: Partial<CommitCheck> = {}) =>
      allGreen.map((c) => ({ ...c, headSha: sha, event: 'push', ...patch }));
    const DESC1 = '1'.repeat(40);
    const DESC2 = '2'.repeat(40);
    const OTHER_MERGE = '4'.repeat(40);
    const DIRECT = '3'.repeat(40);

    function descend(
      byDescendant: Record<string, CommitCheck[]>,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      const fetched: string[] = [];
      const run = resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        fetchChecks: async (sha) => {
          fetched.push(sha);
          return {
            ok: true,
            checks:
              sha === MERGE ? cancelledMerge : sha === HEAD ? onHead : (byDescendant[sha] ?? []),
          };
        },
        listDescendants: () => Object.keys(byDescendant),
        isAncestor: (a, d) => a === MERGE && d in byDescendant,
        touchingCommits: () => [],
        ...extra,
      });
      return { run, fetched };
    }

    it('cancelled merge-commit run + green PR head + green push run on an untouched descendant: accepted, provenance recorded', async () => {
      const seen: string[][] = [];
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          touchingCommits: (_from, _to, paths) => {
            seen.push([...paths]);
            return [];
          },
        },
      );
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok ? r.atom : null;
      expect(atom?.kind === 'ci' && atom.descendantSha).toBe(DESC1);
      expect(atom?.kind === 'ci' && atom.descendantRange).toBe(`${MERGE}..${DESC1}`);
      expect(atom?.kind === 'ci' && atom.descendantPrHeadSha).toBe(HEAD);
      // The PR's files AND the pinned CI definitions were both checked.
      expect(seen).toContainEqual(['a.ts']);
      expect(seen.flat()).toEqual(
        expect.arrayContaining([
          '.github/workflows/ci.yml',
          '.github/workflows/lockfile-check.yml',
          '.github/actions',
        ]),
      );
      const bySha = Object.fromEntries(
        (atom?.kind === 'ci' ? atom.checks : []).map((c) => [c.name, c.sha]),
      );
      expect(bySha).toEqual({ CI: DESC1, 'Lockfile Check': MERGE, 'Contracts Dep Lint': DESC1 });
      expect(atom?.kind === 'ci' && atom.gateChecks?.testsPassed).toContain(
        'Unit Tests (ubuntu-latest, shard 1)',
      );
    });

    it('skips a descendant whose own run was also cancelled, accepting the next green one', async () => {
      const { run } = descend({
        [DESC1]: onSha(DESC1).map((c) =>
          c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
        ),
        [DESC2]: onSha(DESC2),
      });
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC2);
    });

    it('T14103: a merge whose main run was cancelled while still QUEUED (no jobs ever ran) resolves through the newest green main run', async () => {
      // ci.yml keeps one main group with `cancel-in-progress: false`: a newer
      // push cancels the run still waiting for an older merge before any job
      // starts. GitHub then records only the cancelled workflow run on the
      // merge commit and no check run for any of its jobs.
      const queuedCancelled = (sha: string) =>
        allGreen
          .filter((c) => c.workflowPath !== CI_WORKFLOW || c.source === 'workflow-run')
          .map((c) =>
            c.workflowPath === CI_WORKFLOW
              ? { ...c, headSha: sha, status: 'completed', conclusion: 'cancelled' }
              : { ...c, headSha: sha },
          );
      const { run } = descend(
        { [DESC1]: queuedCancelled(DESC1), [DESC2]: onSha(DESC2) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks:
              sha === MERGE
                ? queuedCancelled(MERGE)
                : sha === HEAD
                  ? onHead
                  : sha === DESC1
                    ? queuedCancelled(DESC1)
                    : sha === DESC2
                      ? onSha(DESC2)
                      : [],
          }),
        },
      );
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(DESC2);
      const bySha = Object.fromEntries((atom?.checks ?? []).map((c) => [c.name, c.sha]));
      expect(bySha).toEqual({ CI: DESC2, 'Lockfile Check': MERGE, 'Contracts Dep Lint': DESC2 });
    });

    /**
     * T14144: the CI run on the merge commit started (Type Check ran) and was
     * cancelled before Contracts Dep Lint started, so that required check has
     * no run there. Refused on 10.27 as "Contracts Dep Lint: not found on
     * merge commit c8b7d271993a — only a cancelled or skipped run is stood in
     * for by a later run; not inherited from main: no job failed on the merge
     * commit" (T14103's own closure).
     */
    const cancelledPartway = cancelledMerge.filter((c) => c.name !== 'Contracts Dep Lint');
    const partway = (extra: Partial<ResolveCiEvidenceOptions> = {}) =>
      descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? cancelledPartway : sha === HEAD ? onHead : onSha(DESC1),
          }),
          ...extra,
        },
      ).run;

    it('T14144: a required check that never ran in a cancelled merge run is stood in for by the later green run', async () => {
      const r = await partway();
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(DESC1);
      const bySha = Object.fromEntries((atom?.checks ?? []).map((c) => [c.name, c.sha]));
      expect(bySha['Contracts Dep Lint']).toBe(DESC1);
    });

    it('T14144: the same, with a CI-definition change in range: refused', async () => {
      const r = await partway({
        touchingCommits: (_from, _to, paths) =>
          paths.includes(CI_WORKFLOW) ? [{ sha: OTHER_MERGE, parents: 2 }] : [],
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/a CI definition .*changed on origin\/main by merge 4444/);
    });

    it('T14144: a required check that FAILED on the merge commit is still refused', async () => {
      const failed = cancelledMerge.map((c) =>
        c.name === 'Contracts Dep Lint' ? { ...c, conclusion: 'failure' } : c,
      );
      const r = await descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? failed : sha === HEAD ? onHead : onSha(DESC1),
          }),
        },
      ).run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/Contracts Dep Lint: failure on merge commit/);
    });

    it('T14144: a check missing from a merge run that finished any other way stays refused', async () => {
      const finished = allGreen.filter((c) => c.name !== 'Contracts Dep Lint');
      const r = await descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? finished : sha === HEAD ? onHead : onSha(DESC1),
          }),
        },
      ).run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/Contracts Dep Lint: not found on merge commit/);
    });

    it('T13846: a descendant whose push run skipped the test jobs is passed over for the next one where they ran', async () => {
      // #2330's shape: the first main commit after the merge was scripts-only,
      // so ci.yml's aggregate went green while its Unit Tests jobs never ran.
      const noUnitTests = onSha(DESC1).filter((c) => !c.name.startsWith('Unit Tests'));
      const { run } = descend({ [DESC1]: noUnitTests, [DESC2]: onSha(DESC2) });
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC2);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.gateChecks?.testsPassed).toContain(
        'Unit Tests (ubuntu-latest, shard 1)',
      );
    });

    it('T13846: skipped or cancelled test jobs on a descendant also move on', async () => {
      const skipped = onSha(DESC1).map((c) =>
        c.name.startsWith('Unit Tests') ? { ...c, conclusion: 'skipped' } : c,
      );
      const { run } = descend({ [DESC1]: skipped, [DESC2]: onSha(DESC2) });
      const r = await run;
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha, JSON.stringify(r)).toBe(DESC2);
    });

    it('T13846: a test job that FAILED on the descendant refuses; no later run is shopped for', async () => {
      const failedJob = onSha(DESC1).map((c) =>
        c.name === 'Unit Tests (ubuntu-latest, shard 1)' ? { ...c, conclusion: 'failure' } : c,
      );
      const { run, fetched } = descend({ [DESC1]: failedJob, [DESC2]: onSha(DESC2) });
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/Unit Tests \(ubuntu-latest, shard 1\): failure/);
      expect(fetched).not.toContain(DESC2);
    });

    it('T13846: with no descendant where the test jobs ran, it still refuses, naming why', async () => {
      const noUnitTests = (sha: string) =>
        onSha(sha).filter((c) => !c.name.startsWith('Unit Tests'));
      const { run } = descend({ [DESC1]: noUnitTests(DESC1), [DESC2]: noUnitTests(DESC2) });
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /No later main run stands in: no later origin\/main commit/,
      );
    });

    it('a FAILED merge-commit run is never stood in for, even with a green descendant', async () => {
      const failedMerge = allGreen.map((c) =>
        c.name === 'CI' ? { ...c, conclusion: 'failure' } : c,
      );
      const { run, fetched } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? failedMerge : onSha(DESC1),
          }),
        },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
      expect(!r.ok && r.reason).toMatch(/CI: failure on merge commit.*real failure/s);
      expect(fetched).not.toContain(DESC1);
    });

    describe('a merge into a red main: inherited failures (T13453)', () => {
      const BASE = '5'.repeat(40);
      const RED = new Set(['CI', 'Unit Tests (ubuntu-latest, shard 1)']);
      const red = (sha: string, ids: number) =>
        allGreen.map((c) =>
          RED.has(c.name)
            ? { ...c, headSha: sha, conclusion: 'failure', id: c.id + ids }
            : { ...c, headSha: sha },
        );
      const parents = (sha: string) => (sha === MERGE ? BASE : null);

      it('every merge-commit failure also failed on its base: the green descendant stands in, recorded with both run ids', async () => {
        const { run } = descend(
          { [DESC1]: onSha(DESC1) },
          {
            firstParentOf: parents,
            fetchChecks: async (sha) => ({
              ok: true,
              checks:
                sha === MERGE
                  ? red(MERGE, 100)
                  : sha === BASE
                    ? red(BASE, 200)
                    : sha === HEAD
                      ? onHead
                      : onSha(DESC1),
            }),
          },
        );
        const r = await run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC1);
        expect(atom?.inheritedFailures).toEqual(
          expect.arrayContaining([
            { name: 'CI', mergeRunId: 101, baseSha: BASE, baseRunId: 201 },
            {
              name: 'Unit Tests (ubuntu-latest, shard 1)',
              mergeRunId: 101,
              baseSha: BASE,
              baseRunId: 201,
            },
          ]),
        );
        expect(atom?.checks.find((c) => c.name === 'CI')?.sha).toBe(DESC1);
      });

      it('a failure the base did NOT have was introduced by the PR: refused, the descendant never consulted', async () => {
        const baseOnlyCiRed = allGreen.map((c) =>
          c.name === 'CI'
            ? { ...c, headSha: BASE, conclusion: 'failure' }
            : { ...c, headSha: BASE },
        );
        const { run, fetched } = descend(
          { [DESC1]: onSha(DESC1) },
          {
            firstParentOf: parents,
            fetchChecks: async (sha) => {
              fetched.push(sha);
              return {
                ok: true,
                checks:
                  sha === MERGE ? red(MERGE, 100) : sha === BASE ? baseOnlyCiRed : onSha(DESC1),
              };
            },
          },
        );
        const r = await run;
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toMatch(
          /Unit Tests \(ubuntu-latest, shard 1\): failure on merge commit .* but success on its base 555555555555 — the PR introduced this failure/,
        );
        expect(fetched).not.toContain(DESC1);
      });

      it('looks past a cancelled base run to the nearest decided ancestor', async () => {
        const OLDER = '6'.repeat(40);
        const cancelledBase = allGreen.map((c) => ({
          ...c,
          headSha: BASE,
          conclusion: 'cancelled',
        }));
        const { run } = descend(
          { [DESC1]: onSha(DESC1) },
          {
            firstParentOf: (sha) => (sha === MERGE ? BASE : sha === BASE ? OLDER : null),
            fetchChecks: async (sha) => ({
              ok: true,
              checks:
                sha === MERGE
                  ? red(MERGE, 100)
                  : sha === BASE
                    ? cancelledBase
                    : sha === OLDER
                      ? red(OLDER, 300)
                      : sha === HEAD
                        ? onHead
                        : onSha(DESC1),
            }),
          },
        );
        const r = await run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.inheritedFailures?.[0]?.baseSha).toBe(OLDER);
      });
    });

    it('a job that failed before the run was cancelled is a real failure: refused', async () => {
      const partlyFailed = cancelledMerge.map((c) =>
        c.name === 'Unit Tests (ubuntu-latest, shard 2)' ? { ...c, conclusion: 'failure' } : c,
      );
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? partlyFailed : onSha(DESC1),
          }),
        },
      );
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/Unit Tests \(ubuntu-latest, shard 2\): failure on merge/);
    });

    it('a timed-out merge-commit run is a failure, not a cancellation: refused', async () => {
      const timedOut = allGreen.map((c) =>
        c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'timed_out' } : c,
      );
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? timedOut : onSha(DESC1),
          }),
        },
      );
      expect((await run).ok).toBe(false);
    });

    it('no later commit on main: refused, cancelled-only is not green', async () => {
      const { run } = descend({});
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/CI: cancelled on merge commit/);
      expect(!r.ok && r.reason).toMatch(
        /No later main run stands in: no later origin\/main commit/,
      );
    });

    it('only cancelled runs on every descendant: refused', async () => {
      const cancelled = (sha: string) =>
        onSha(sha).map((c) =>
          c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
        );
      const { run } = descend({ [DESC1]: cancelled(DESC1), [DESC2]: cancelled(DESC2) });
      expect((await run).ok).toBe(false);
    });

    it('the first decisive descendant FAILED: refused, never shopping past it to a later green run', async () => {
      const { run } = descend({
        [DESC1]: onSha(DESC1).map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c)),
        [DESC2]: onSha(DESC2),
      });
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/CI: failure on later origin\/main commit 111111111111/);
    });

    it('a commit that is not a descendant of the merge never counts', async () => {
      const { run } = descend({ [DESC1]: onSha(DESC1) }, { isAncestor: () => false });
      expect((await run).ok).toBe(false);
    });

    const REWRITTEN = 'hunk a.ts @@ -1,0 +2,1 @@ ("export const a = 1;") was rewritten or removed';

    it('T14119: a NON-merge commit that rewrote a PR hunk before the descendant: refused, naming the hunk and the route', async () => {
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        { touchingCommits: () => [{ sha: DIRECT, parents: 1 }], missingPrHunk: () => REWRITTEN },
      );
      const r = await run;
      expect(!r.ok && r.reason).toContain(
        `the PR's change is no longer intact at 111111111111: ${REWRITTEN}`,
      );
      expect(!r.ok && r.reason).toMatch(/from commit 333333333333 in/);
      expect(!r.ok && r.reason).toContain('tool:test-affected');
    });

    it('T14119: a later MERGE that edited the PR files but left every PR hunk in place: the descendant stands in', async () => {
      const asked: Array<[string, string]> = [];
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          touchingCommits: (_from, _to, paths) =>
            paths.includes('a.ts') ? [{ sha: OTHER_MERGE, parents: 2 }] : [],
          missingPrHunk: (merge, at) => {
            asked.push([merge, at]);
            return null;
          },
        },
      );
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC1);
      expect(asked).toEqual([[MERGE, DESC1]]);
    });

    it('T14119: a later MERGE that rewrote a PR hunk is refused, naming the hunk', async () => {
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          touchingCommits: (_from, _to, paths) =>
            paths.includes('a.ts') ? [{ sha: OTHER_MERGE, parents: 2 }] : [],
          missingPrHunk: () => REWRITTEN,
        },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toContain(REWRITTEN);
      expect(!r.ok && r.reason).toMatch(/from merge 444444444444/);
    });

    it('a range commit that edited a pinned workflow file is refused (CI may have been weakened)', async () => {
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          touchingCommits: (_from, _to, paths) =>
            paths.includes('.github/workflows/ci.yml') ? [{ sha: OTHER_MERGE, parents: 2 }] : [],
        },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/a CI definition .*changed on origin\/main by merge 4444/);
    });

    it("the PR head's own pull_request run was RED: a green descendant never rescues it", async () => {
      const redHead = onHead.map((c) =>
        c.workflowPath === CI_WORKFLOW && (c.name === 'CI' || c.source === 'workflow-run')
          ? { ...c, conclusion: 'failure' }
          : c,
      );
      const { run, fetched } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? cancelledMerge : sha === HEAD ? redHead : onSha(DESC1),
          }),
        },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/CI: failure on PR head bbbbbbbbbbbb/);
      expect(fetched).not.toContain(DESC1);
    });

    it('a PR head with no pull_request run at all is refused', async () => {
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? cancelledMerge : sha === HEAD ? [] : onSha(DESC1),
          }),
        },
      );
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/no pull_request run on PR head/);
    });

    it('a PENDING run on the first candidate refuses with "wait", never moving on to a later green one', async () => {
      const { run, fetched } = descend({
        [DESC1]: onSha(DESC1).map((c) =>
          c.name === 'CI' ? { ...c, status: 'in_progress', conclusion: null } : c,
        ),
        [DESC2]: onSha(DESC2),
      });
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/pending \(in_progress\).*wait for 111111111111/);
      expect(fetched).not.toContain(DESC2);
    });

    it('unreadable history between merge and descendant: refused', async () => {
      const { run } = descend({ [DESC1]: onSha(DESC1) }, { touchingCommits: () => null });
      expect((await run).ok).toBe(false);
    });

    it('a pull_request run on the descendant never stands in; only push runs on main do', async () => {
      const { run } = descend({ [DESC1]: onSha(DESC1, { event: 'pull_request' }) });
      expect((await run).ok).toBe(false);
    });

    it('a missing merge-commit run is not a cancellation: refused', async () => {
      const { run } = descend(
        { [DESC1]: onSha(DESC1) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? allGreen.filter((c) => c.name !== 'CI') : onSha(DESC1),
          }),
        },
      );
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/only a cancelled or skipped run is stood in for/);
    });

    describe('red only on the flaky-quarantine budget, every test passing (T13809)', () => {
      const SHARD = 'Unit Tests (ubuntu-latest, shard 1)';
      /** A real over-budget shard log: timestamps, ANSI colour, all tests passed. */
      const BUDGET_LOG = [
        '2026-10-10T07:49:11.0000000Z \u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m260 passed\u001b[39m\u001b[22m\u001b[90m (260)\u001b[39m',
        '2026-10-10T07:49:11.0000000Z \u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m3335 passed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[33m3 skipped\u001b[39m (3339)',
        '2026-10-10T07:49:11.0000000Z \u001b[2m   Start at \u001b[22m 07:45:10',
        '2026-10-10T07:49:11.0000000Z \u001b[2m   Duration \u001b[22m 243.13s (transform 24.92s)',
        '2026-10-10T07:49:12.0000000Z ### Flaky quarantine over budget',
        '2026-10-10T07:49:12.0000000Z 11 tests are quarantined (most 10).',
        '2026-10-10T07:49:14.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n');
      const FAILED_LOG = BUDGET_LOG.replace('3335 passed', '1 failed | 3334 passed');
      /** One failing test that the over-budget quarantine lists: it would never have blocked. */
      const quarantinedFailure = (listed: boolean) =>
        [
          '2026-10-10T07:34:03.9Z  ❯  @cleocode/core  src/store/__tests__/agent-resolver.test.ts (22 tests | 1 failed) 4165ms',
          '2026-10-10T07:39:45.1Z \u001b[31m FAIL \u001b[39m  @cleocode/core  src/store/__tests__/agent-resolver.test.ts > W2-4 resolveAgent > T9037 — resolves via require',
          '2026-10-10T07:39:45.2Z  Test Files  1 failed | 258 passed | 1 skipped (260)',
          '2026-10-10T07:39:45.3Z       Tests  1 failed | 4091 passed | 13 todo (4106)',
          '2026-10-10T07:39:45.3Z    Start at  07:31:23',
          '2026-10-10T07:39:45.3Z    Duration  501.17s (transform 43.95s)',
          '2026-10-10T07:39:45.8Z ### Flaky quarantine over budget',
          '2026-10-10T07:39:45.8Z ',
          '2026-10-10T07:39:45.8Z 11 tests are quarantined (most 10). Fix flaky tests.',
          '2026-10-10T07:39:45.8Z ',
          `2026-10-10T07:39:45.9Z - \`packages/core/src/store/__tests__/${listed ? 'agent-resolver' : 'project-info'}.test.ts\` > W2-4 resolveAgent T9037 — resolves via require`,
        ].join('\n');
      /** CI (job + workflow run) and shard 1 failed on `sha`, everything else green. */
      const budgetRed = (sha: string, event = 'push') =>
        allGreen.map((c) =>
          c.name === 'CI' || c.name === SHARD
            ? { ...c, headSha: sha, event, conclusion: 'failure', id: c.id + 100 }
            : { ...c, headSha: sha, event },
        );
      const logs =
        (log: string) =>
        async (jobId: number): Promise<string | null> =>
          jobId === 101 ? log : null;
      const checksFor =
        (bySha: Record<string, CommitCheck[]>) =>
        async (sha: string): Promise<{ ok: true; checks: CommitCheck[] }> => ({
          ok: true,
          checks: bySha[sha] ?? (sha === HEAD ? onHead : []),
        });

      it('isQuarantineBudgetOnlyLog: the budget heading with every test passed, nothing else', () => {
        expect(isQuarantineBudgetOnlyLog(BUDGET_LOG)).toBe(true);
        expect(isQuarantineBudgetOnlyLog(FAILED_LOG)).toBe(false);
        expect(
          isQuarantineBudgetOnlyLog(BUDGET_LOG.replace('### Flaky quarantine over budget', '')),
        ).toBe(false);
        // vitest's own error section comes before the script's heading.
        expect(
          isQuarantineBudgetOnlyLog(
            BUDGET_LOG.replace('### Flaky', ' Unhandled Errors \n### Flaky'),
          ),
        ).toBe(false);
        expect(isQuarantineBudgetOnlyLog('### Flaky quarantine over budget')).toBe(false);
        // A failing test the quarantine lists never blocks; one it does not list does.
        expect(isQuarantineBudgetOnlyLog(quarantinedFailure(true))).toBe(true);
        expect(isQuarantineBudgetOnlyLog(quarantinedFailure(false))).toBe(false);
        // A file that failed to load (no test named) is never the budget alone.
        expect(
          isQuarantineBudgetOnlyLog(
            quarantinedFailure(true).replace('1 failed | 258 passed', '2 failed | 257 passed'),
          ),
        ).toBe(false);
        // A summary a test echoed never stands in for the run's own (review probe, T13814):
        // the per-file line shows 4 failures and the shard was killed before its summary.
        const echoed = [
          ' ✓ packages/x/a.test.ts (3 tests) 20ms',
          'stdout | packages/y/parse.test.ts > parses a vitest summary',
          ' Test Files  1 passed (1)',
          '      Tests  2 passed (2)',
          ' ❯ packages/z/big.test.ts (12 tests | 4 failed)',
          'Killed',
          '### Flaky quarantine over budget',
          '',
          '31 tests are quarantined (most 30)',
        ].join('\n');
        expect(isQuarantineBudgetOnlyLog(echoed)).toBe(false);
        // Each guard alone refuses it: no timing lines, a per-file failure, a worker crash.
        expect(isQuarantineBudgetOnlyLog(echoed.replace('\nKilled', ''))).toBe(false);
        expect(
          isQuarantineBudgetOnlyLog(
            BUDGET_LOG.replace(
              '### Flaky',
              ' ❯ packages/z/big.test.ts (12 tests | 4 failed)\n### Flaky',
            ),
          ),
        ).toBe(false);
        expect(
          isQuarantineBudgetOnlyLog(
            BUDGET_LOG.replace(
              '### Flaky',
              'Error: [vitest-pool]: Worker exited unexpectedly\n### Flaky',
            ),
          ),
        ).toBe(false);
        // A test's child process printing `Killed` is ordinary output, not a crash.
        expect(
          isQuarantineBudgetOnlyLog(BUDGET_LOG.replace('### Flaky', 'Killed\n### Flaky')),
        ).toBe(true);
        // A FULL block a child vitest echoed, followed by more results and a kill
        // (review, T13814): the run's own summary is its last vitest output.
        const echoedFull = [
          ' ✓ packages/x/a.test.ts (3 tests) 20ms',
          'stdout | packages/y/child.test.ts > runs a child vitest',
          ' Test Files  1 passed (1)',
          '      Tests  2 passed (2)',
          '   Start at  10:00:00',
          '   Duration  1.2s',
          ' ✓ packages/x/b.test.ts (5 tests) 30ms',
          'Killed',
          '### Flaky quarantine over budget',
          '',
          '31 tests are quarantined (most 30)',
        ].join('\n');
        expect(isQuarantineBudgetOnlyLog(echoedFull)).toBe(false);
        // A full block a child vitest echoed through inherited stdio (no `stdout |`
        // prefix), then only unprefixed child output and a kill mid-test (T13809 residual).
        const echoedUnprefixed = [
          ' ✓ packages/x/a.test.ts (3 tests) 20ms',
          'child: running 1 file',
          ' Test Files  1 passed (1)',
          '      Tests  2 passed (2)',
          '   Start at  10:00:00',
          '   Duration  1.2s',
          'child: exited 0',
          'Killed',
          '### Flaky quarantine over budget',
          '',
          '31 tests are quarantined (most 30)',
        ].join('\n');
        expect(isQuarantineBudgetOnlyLog(echoedUnprefixed)).toBe(false);
        // The preceding line alone refuses it: after a blank line the block reads as the run's own.
        expect(
          isQuarantineBudgetOnlyLog(echoedUnprefixed.replace('child: running 1 file', '')),
        ).toBe(true);
        // Real logs print the script's report line between the summary and the heading.
        expect(
          isQuarantineBudgetOnlyLog(
            BUDGET_LOG.replace(
              '### Flaky',
              'JSON report written to /tmp/flaky-quarantine-x/first.json\n### Flaky',
            ),
          ),
        ).toBe(true);
        // The heading must be the script's own verdict, with its count line.
        expect(
          isQuarantineBudgetOnlyLog(BUDGET_LOG.replace('11 tests are quarantined (most 10).', '')),
        ).toBe(false);
      });

      it('the merge commit failed only on the budget: the green descendant stands in, the jobs recorded', async () => {
        const { run } = descend(
          { [DESC1]: onSha(DESC1) },
          {
            fetchChecks: checksFor({ [MERGE]: budgetRed(MERGE), [DESC1]: onSha(DESC1) }),
            fetchJobLog: logs(BUDGET_LOG),
          },
        );
        const r = await run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC1);
        expect(atom?.nonTestFailures).toEqual([{ name: SHARD, mergeRunId: 101 }]);
        expect(atom?.inheritedFailures).toBeUndefined();
        expect(atom?.checks.find((c) => c.name === 'CI')?.sha).toBe(DESC1);
      });

      it('a shard with a failing test is a real failure: refused, the descendant never consulted', async () => {
        const fetched: string[] = [];
        const fetchChecks = checksFor({ [MERGE]: budgetRed(MERGE), [DESC1]: onSha(DESC1) });
        const refused = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: async (sha) => {
            fetched.push(sha);
            return fetchChecks(sha);
          },
          listDescendants: () => [DESC1],
          isAncestor: (a, d) => a === MERGE && d === DESC1,
          touchingCommits: () => [],
          fetchJobLog: logs(FAILED_LOG),
        });
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.reason).toMatch(/real failure/);
        expect(fetched).not.toContain(DESC1);
      });

      it('looks past a later run red only on the budget to the next green one', async () => {
        const fetchChecks = checksFor({
          [MERGE]: budgetRed(MERGE),
          [DESC1]: budgetRed(DESC1).map((c) => (c.id > 100 ? { ...c, id: c.id + 1000 } : c)),
          [DESC2]: onSha(DESC2),
        });
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks,
          listDescendants: () => [DESC1, DESC2],
          isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
          touchingCommits: () => [],
          fetchJobLog: async (jobId) => (jobId === 101 || jobId === 1101 ? BUDGET_LOG : null),
        });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC2);
      });

      /** A budget-cut run whose one failing test (not quarantined) failed with `error` (T14086). */
      const unretriedFailure = (error: string) =>
        quarantinedFailure(false).replace(
          '\n2026-10-10T07:39:45.2Z  Test Files',
          `\n2026-10-10T07:39:45.1Z ${error}\n2026-10-10T07:39:45.1Z \n2026-10-10T07:39:45.2Z  Test Files`,
        );
      const TIMEOUT_LOG = unretriedFailure('Error: Test timed out in 5000ms.');
      const ASSERTION_LOG = unretriedFailure('AssertionError: expected 1 to be 0');

      it('T14086: in a budget-cut run, an unretried timeout is accepted only for later runs', () => {
        expect(isQuarantineBudgetOnlyLog(TIMEOUT_LOG)).toBe(false);
        expect(isQuarantineBudgetOnlyLog(TIMEOUT_LOG, { unretriedTimeouts: true })).toBe(true);
        expect(isQuarantineBudgetOnlyLog(ASSERTION_LOG, { unretriedTimeouts: true })).toBe(false);
        // The quarantine-budget case itself is unchanged.
        expect(isQuarantineBudgetOnlyLog(BUDGET_LOG, { unretriedTimeouts: true })).toBe(true);
      });

      it('T14086: looks past a later budget-cut run whose only failure timed out, and records it', async () => {
        const run = (descLog: string) =>
          resolve({
            context: context('T1', ['testsPassed', 'qaPassed']),
            fetchChecks: checksFor({
              [MERGE]: budgetRed(MERGE),
              [DESC1]: budgetRed(DESC1).map((c) => (c.id > 100 ? { ...c, id: c.id + 1000 } : c)),
              [DESC2]: onSha(DESC2),
            }),
            listDescendants: () => [DESC1, DESC2],
            isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
            touchingCommits: () => [],
            fetchJobLog: async (jobId) =>
              jobId === 101 ? BUDGET_LOG : jobId === 1101 ? descLog : null,
          });
        const r = await run(TIMEOUT_LOG);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC2);
        expect(atom?.passedOverRuns).toEqual([
          {
            sha: DESC1,
            jobs: [SHARD],
            reason: 'the flaky-quarantine budget stopped the run before its flake rerun',
          },
        ]);
        // A failed assertion in that run still refuses.
        const refused = await run(ASSERTION_LOG);
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.reason).toMatch(
          /failure on later origin\/main commit 111111111111/,
        );
      });

      it('T14086: the merge commit itself never gets the timeout allowance', async () => {
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: checksFor({ [MERGE]: budgetRed(MERGE), [DESC1]: onSha(DESC1) }),
          listDescendants: () => [DESC1],
          isAncestor: (a, d) => a === MERGE && d === DESC1,
          touchingCommits: () => [],
          fetchJobLog: logs(TIMEOUT_LOG),
        });
        expect(r.ok).toBe(false);
      });

      it('looks past a later run a concurrency group cancelled, its interrupted jobs failing with no test failed', async () => {
        const cancelledRed = budgetRed(DESC1).map((c) => {
          const bumped = c.id > 100 ? { ...c, id: c.id + 1000 } : c;
          return c.source === 'workflow-run' && c.name === 'CI'
            ? { ...bumped, conclusion: 'cancelled' }
            : bumped;
        });
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: checksFor({
            [MERGE]: budgetRed(MERGE),
            [DESC1]: cancelledRed,
            [DESC2]: onSha(DESC2),
          }),
          listDescendants: () => [DESC1, DESC2],
          isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
          touchingCommits: () => [],
          fetchJobLog: async (jobId) => (jobId === 101 ? BUDGET_LOG : jobId === 1101 ? '' : null),
        });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC2);
      });

      /** A real shard log (4aa2c96a5422): the build artifact was missing, no test ran. */
      const SETUP_FAILED_LOG = [
        '2026-10-12T13:04:44.7729273Z ##[group]Run actions/cache@v4',
        '2026-10-12T13:04:55.5346561Z ##[group]Run actions/download-artifact@v4',
        '2026-10-12T13:04:55.5346999Z with:',
        '2026-10-12T13:04:55.7985540Z ##[error]Unable to download artifact(s): Artifact not found for name: build-output-ubuntu-latest',
        '2026-10-12T13:04:55.8241304Z ##[group]Run actions/upload-artifact@v4',
      ].join('\n');

      it('isSetupStepFailureLog: an action step failing before any test ran, nothing else', () => {
        expect(isSetupStepFailureLog(SETUP_FAILED_LOG)).toBe(true);
        // A `run:` step failing (a gate script, a test command) is a real failure.
        expect(
          isSetupStepFailureLog(
            SETUP_FAILED_LOG.replace(
              'Run actions/download-artifact@v4',
              'Run node scripts/lint-paths-ssot.mjs',
            ),
          ),
        ).toBe(false);
        // Any vitest output means tests ran.
        expect(isSetupStepFailureLog(`${SETUP_FAILED_LOG}\n RUN  v4.1.4 /w`)).toBe(false);
        expect(isSetupStepFailureLog(BUDGET_LOG)).toBe(false);
        expect(isSetupStepFailureLog(SETUP_FAILED_LOG.replace('##[error]', ''))).toBe(false);
      });

      it('looks past a later run whose shards failed before any test ran (T12730, 4aa2c96a)', async () => {
        const run = (descLog: string) =>
          resolve({
            context: context('T1', ['testsPassed', 'qaPassed']),
            fetchChecks: checksFor({
              [MERGE]: budgetRed(MERGE),
              [DESC1]: budgetRed(DESC1).map((c) => (c.id > 100 ? { ...c, id: c.id + 1000 } : c)),
              [DESC2]: onSha(DESC2),
            }),
            listDescendants: () => [DESC1, DESC2],
            isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
            touchingCommits: () => [],
            fetchJobLog: async (jobId) =>
              jobId === 101 ? BUDGET_LOG : jobId === 1101 ? descLog : null,
          });
        const r = await run(SETUP_FAILED_LOG);
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(DESC2);
        // The same failure in a `run:` step still refuses.
        const refused = await run(
          SETUP_FAILED_LOG.replace('Run actions/download-artifact@v4', 'Run pnpm run test'),
        );
        expect(refused.ok).toBe(false);
        expect(!refused.ok && refused.reason).toMatch(/failure on later origin\/main commit/);
      });

      it('a code task: a merge-commit job red only on the budget ran its tests, so the job gate holds', async () => {
        // CI is attested by the tree-equal PR head; the PR's affected-only run skipped shard 1.
        const headSkipped = onHead.map((c) =>
          c.name === SHARD ? { ...c, conclusion: 'skipped' } : c,
        );
        const run = (fetchJobLog: ResolveCiEvidenceOptions['fetchJobLog']) =>
          resolve({
            fetchChecks: checksFor({ [MERGE]: budgetRed(MERGE), [HEAD]: headSkipped }),
            treeOf: (sha) => (sha === MERGE || sha === HEAD ? TREE : null),
            isAncestor: (a, d) => a === PARENT && d === HEAD,
            ...(fetchJobLog ? { fetchJobLog } : {}),
          });
        const held = await run(logs(BUDGET_LOG));
        expect(held.ok, JSON.stringify(held)).toBe(true);
        const refused = await run(logs(FAILED_LOG));
        expect(refused.ok, JSON.stringify(refused)).toBe(false);
        expect(!refused.ok && refused.reason).toMatch(
          /Unit Tests \(ubuntu-latest, shard 1\): failure/,
        );
      });

      it('a later run with a real failure still refuses: no green run is shopped for past it', async () => {
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: checksFor({
            [MERGE]: budgetRed(MERGE),
            [DESC1]: budgetRed(DESC1).map((c) => (c.id > 100 ? { ...c, id: c.id + 1000 } : c)),
            [DESC2]: onSha(DESC2),
          }),
          listDescendants: () => [DESC1, DESC2],
          isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
          touchingCommits: () => [],
          fetchJobLog: async (jobId) =>
            jobId === 101 ? BUDGET_LOG : jobId === 1101 ? FAILED_LOG : null,
        });
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toMatch(/failure on later origin\/main commit 111111111111/);
      });
    });
  });

  describe('a flaky test a later merged PR proved and fixed (T14696)', () => {
    beforeEach(() => writeContext(optedIn));
    const CI_YML = '.github/workflows/ci.yml';
    const PACKED = 'Packed CLI and Studio Artifact';
    const FILE = '__tests__/assert-cleo-tarball.test.mjs';
    const TEST =
      'packed operational execution > observes exact owned descendant termination within a bounded cleanup interval';
    /** #3036's merge: green, but before the fix landed. */
    const BEFORE_FIX = '1'.repeat(40);
    /** #3039's merge: the fix, and the run that stands in. */
    const FIX = '5'.repeat(40);
    const FIX_HEAD = 'f'.repeat(40);
    /** A later green main commit after the fix. */
    const LATER = '6'.repeat(40);
    /** The merge commit's real 'Packed CLI and Studio Artifact' log, abridged (run 46234656607). */
    const FLAKE_LOG = [
      '2026-11-29T06:46:42.9713149Z  ✓  scripts  __tests__/ci-scripts-tests-wiring.test.mjs (54 tests) 304ms',
      `2026-11-29T06:46:53.2269377Z  ❯  scripts  ${FILE} (99 tests | 1 failed) 11812ms`,
      '2026-11-29T06:46:53.2376884Z ',
      '2026-11-29T06:46:53.2377499Z ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
      '2026-11-29T06:46:53.2377975Z ',
      `2026-11-29T06:46:53.2379966Z  FAIL   scripts  ${FILE} > ${TEST}`,
      '2026-11-29T06:46:53.2382374Z AssertionError: expected true to be false // Object.is equality',
      `2026-11-29T06:46:53.2384895Z  ❯ ${FILE}:358:30`,
      '2026-11-29T06:46:53.2515780Z ',
      '2026-11-29T06:46:53.2519761Z  Test Files  1 failed | 2 passed (3)',
      '2026-11-29T06:46:53.2521612Z       Tests  1 failed | 236 passed (237)',
      '2026-11-29T06:46:53.2522663Z    Start at  06:46:40',
      '2026-11-29T06:46:53.2523946Z    Duration  12.50s (transform 415ms, setup 157ms)',
      '2026-11-29T06:46:53.2525566Z ',
      '2026-11-29T06:46:53.2576471Z ##[error]AssertionError: expected true to be false // Object.is equality',
      '',
      ` ❯ ${FILE}:358:30`,
      '',
      '2026-11-29T06:46:53.2963392Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    /** The stand-in's log of the same job (run 46237346453): the file passed. */
    const PASS_LOG = [
      `2026-11-29T07:31:42.6386658Z  ✓  scripts  ${FILE} (99 tests) 11261ms`,
      '2026-11-29T07:31:42.6416414Z  Test Files  3 passed (3)',
      '2026-11-29T07:31:42.6417787Z       Tests  237 passed (237)',
    ].join('\n');
    const onSha = (sha: string, conclusion = 'success', id = 250): CommitCheck[] => [
      ...allGreen.map((c) => ({ ...c, headSha: sha, event: 'push' })),
      check(PACKED, { headSha: sha, workflowPath: CI_YML, id, conclusion }),
    ];
    /** CI (job and workflow run) and the packed job failed on the merge commit. */
    const redMerge = onSha(MERGE, 'failure', 101).map((c) =>
      c.name === 'CI' ? { ...c, conclusion: 'failure' } : c,
    );
    const fixPr: LaterMergedPr = {
      number: 3039,
      mergeCommitSha: FIX,
      headSha: FIX_HEAD,
      title: "fix(test): read a dying owned child's X state as terminated (T14695)",
      body: '`observes exact owned descendant termination` failed on main.\n\nRefs: T14695 AC1,AC2',
      files: [`scripts/${FILE}`],
    };
    const otherPr: LaterMergedPr = {
      number: 3036,
      mergeCommitSha: BEFORE_FIX,
      headSha: 'd'.repeat(40),
      title: 'fix: something else (T14693)',
      body: 'Closes: T14693 AC1',
      files: ['packages/core/src/release/ci-evidence.ts'],
    };
    /** T14695's own description (its real text): it names the file and the full describe chain. */
    const FIX_TASK_TEXT = `Main run 46234656607 failed in 'Packed CLI and Studio Artifact': scripts/${FILE} > ${TEST}, expected true to be false at :358`;
    function run(
      opts: {
        prs?: LaterMergedPr[];
        verified?: boolean;
        taskText?: string;
        standInLog?: string;
        mergeLog?: string;
        merge?: CommitCheck[];
        /** Checks per later commit, replacing the default green ones. */
        later?: Record<string, CommitCheck[]>;
        descendants?: string[];
        /** Task ids whose verdicts are met (default T14695 only). */
        verifiedTasks?: string[];
        /** More job logs by check-run id. */
        logs?: Record<number, string>;
      } = {},
    ) {
      const descendants = opts.descendants ?? [BEFORE_FIX, FIX];
      const order = [BEFORE_FIX, FIX, LATER];
      const seen: Array<{ taskId: string; pr: number; acs: readonly string[] }> = [];
      const result = resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        fetchChecks: async (sha) => ({
          ok: true,
          checks:
            sha === MERGE
              ? (opts.merge ?? redMerge)
              : sha === HEAD
                ? onHead
                : (opts.later?.[sha] ?? (order.includes(sha) ? onSha(sha) : [])),
        }),
        listDescendants: () => descendants,
        isAncestor: (a, d) =>
          (a === MERGE && descendants.includes(d)) ||
          (order.includes(a) && order.includes(d) && order.indexOf(a) < order.indexOf(d)),
        touchingCommits: () => [],
        fetchJobAnnotations: async () => [],
        fetchJobLog: async (id) =>
          id === 101
            ? (opts.mergeLog ?? FLAKE_LOG)
            : id === 250
              ? (opts.standInLog ?? PASS_LOG)
              : (opts.logs?.[id] ?? null),
        flakeFixProof: {
          listMergedPrsAt: async () => opts.prs ?? [otherPr, fixPr],
          verdictBackedTask: async (taskId, pr, acs) => {
            seen.push({ taskId, pr: pr.number, acs });
            const verified = opts.verifiedTasks ?? (opts.verified === false ? [] : ['T14695']);
            if (!verified.includes(taskId)) return null;
            return taskId === 'T14695' ? (opts.taskText ?? FIX_TASK_TEXT) : (opts.taskText ?? '');
          },
        },
      });
      return { result, seen };
    }

    it("failingTestsInLog reads the real log, past GitHub's annotation echo", () => {
      expect(failingTestsInLog(FLAKE_LOG)).toEqual([
        { project: 'scripts', file: FILE, title: TEST },
      ]);
      // The same relative path in two projects is two files.
      const twoProjects = FLAKE_LOG.replace(
        `2026-11-29T06:46:53.2382374Z AssertionError`,
        `2026-11-29T06:46:53.2380000Z  FAIL   @cleocode/core  ${FILE} > ${TEST}\n2026-11-29T06:46:53.2382374Z AssertionError`,
      )
        .replace('1 failed | 2 passed (3)', '2 failed | 1 passed (3)')
        .replace('1 failed | 236 passed', '2 failed | 235 passed');
      expect(failingTestsInLog(twoProjects)?.map((t) => t.project)).toEqual([
        'scripts',
        '@cleocode/core',
      ]);
      // Counts that do not add up, a crash, or no failed test: not a clean test failure.
      expect(failingTestsInLog(FLAKE_LOG.replace('1 failed | 236', '2 failed | 235'))).toBeNull();
      expect(
        failingTestsInLog(
          FLAKE_LOG.replace('AssertionError:', 'Error: Worker exited unexpectedly'),
        ),
      ).toBeNull();
      expect(failingTestsInLog(PASS_LOG)).toBeNull();
    });

    it('the T14690 shape: a later green run that includes the fixing PR and passed the file stands in', async () => {
      const { result, seen } = run();
      const r = await result;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      // The green run BEFORE the fix merged never stands in for it.
      expect(atom?.descendantSha).toBe(FIX);
      expect(atom?.flakeFixedFailures).toEqual([
        {
          name: PACKED,
          mergeRunId: 101,
          project: 'scripts',
          file: FILE,
          test: TEST,
          proofPr: 3039,
          proofTask: 'T14695',
          proofMergeSha: FIX,
        },
      ]);
      expect(seen).toContainEqual({ taskId: 'T14695', pr: 3039, acs: ['AC1', 'AC2'] });
      expect(atom?.checks.find((c) => c.name === 'CI')?.sha).toBe(FIX);
    });

    it('refuses when the fixing task has no met reviewer verdicts', async () => {
      const r = await run({ verified: false }).result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake: no later merged PR/);
    });

    it('refuses while the proving PR has not merged', async () => {
      const r = await run({ prs: [otherPr] }).result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake/);
      expect(!r.ok && r.reason).toContain(`${FILE} > ${TEST}`);
    });

    it('refuses an unrelated verified PR whose body names the flake but which never changed the test file', async () => {
      const unrelated: LaterMergedPr = {
        ...otherPr,
        body: `flake in scripts/${FILE} > ${TEST} failed, reran\n\nCloses: T14693 AC1`,
      };
      const r = await run({
        prs: [unrelated],
        verifiedTasks: ['T14693'],
        taskText: `the flake scripts/${FILE} > ${TEST}`,
      }).result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake: no later merged PR changed/);
    });

    it("never takes the test's name from the PR's title or body, only the task's own text", async () => {
      const r = await run({
        prs: [{ ...fixPr, body: `${fixPr.body}\nfixes scripts/${FILE} > ${TEST}` }],
        taskText: 'read a dying child as terminated',
      }).result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake/);
    });

    it('matches the full describe chain, never the leaf name alone', async () => {
      const leaf = TEST.split(' > ').at(-1) ?? '';
      const r = await run({ taskText: `scripts/${FILE}: ${leaf}` }).result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake/);
    });

    it('refuses when the PR and its task do not name the failing test', async () => {
      const r = await run({ taskText: 'a different flake in scripts/__tests__/other.test.mjs' })
        .result;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/not a proven flake/);
    });

    it('refuses when the stand-in did not run the test file, or ran it in another project', async () => {
      for (const standInLog of [
        '2026-11-29T07:31:42Z  ✓  scripts  __tests__/other.test.mjs (3 tests) 5ms',
        `2026-11-29T07:31:42Z  ✓  @cleocode/core  ${FILE} (3 tests) 5ms`,
      ]) {
        const r = await run({ standInLog }).result;
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toMatch(
          /scripts __tests__\/assert-cleo-tarball\.test\.mjs did not pass in Packed CLI/,
        );
      }
    });

    it('passes over a later run that skipped the job and takes the next one that passed the file', async () => {
      const skipped = onSha(FIX).map((c) =>
        c.name === PACKED ? { ...c, conclusion: 'skipped' } : c,
      );
      const r = await run({
        descendants: [BEFORE_FIX, FIX, LATER],
        later: { [FIX]: skipped },
      }).result;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(LATER);
    });

    it('refuses when another failing job is not a clean test failure, and never consults a PR', async () => {
      // The same merge commit, proven otherwise: the packed job alone stands in.
      expect((await run().result).ok).toBe(true);
      // A second job failed on a worker crash: no test named it, so nothing is proved.
      const crashed = FLAKE_LOG.replace('AssertionError:', 'Error: Worker exited unexpectedly');
      const { result, seen } = run({
        merge: [
          ...redMerge,
          check('Unit Tests (ubuntu-latest, shard 1)', {
            headSha: MERGE,
            workflowPath: CI_YML,
            id: 102,
            conclusion: 'failure',
          }),
        ],
        logs: { 102: crashed },
      });
      const r = await result;
      expect(r.ok).toBe(false);
      expect(seen).toEqual([]);
    });
  });

  describe("a runner-cancelled job is a cancelled verdict, not the PR's failure (T14049)", () => {
    beforeEach(() => writeContext(optedIn));
    const CI_WORKFLOW = '.github/workflows/ci.yml';
    const BUILD = 'Build (ubuntu-latest)';
    const BASE = '5'.repeat(40);
    const DESC1 = '1'.repeat(40);
    const BUILD_RUN = 121239058058;
    /** The tail of job 121239058058 (run 40216344634, attempt 1). */
    const CANCELLED_LOG = [
      '2026-10-25T17:31:16.9522922Z ##[group]Run pnpm run build',
      '2026-10-25T17:31:34.8024053Z [build] Wave 5: core (esbuild + tsc declarations)',
      '2026-10-25T17:32:58.2678389Z   -> packages/core/dist/index.js',
      '2026-10-25T17:32:58.2723377Z   Generating type declarations...',
      '2026-10-25T17:33:29.9244353Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.',
      '2026-10-25T17:33:30.1291390Z  ELIFECYCLE  Command failed.',
      '2026-10-25T17:33:30.3115532Z ##[error]The operation was canceled.',
      '2026-10-25T17:33:30.3916926Z Cleaning up orphan processes',
    ].join('\n');
    /** Merge commit 40e763c4ae03: Build cancelled by the runner, its dependants skipped, CI red. */
    const cancelledBuild = (sha: string): CommitCheck[] => [
      ...allGreen.map((c) =>
        c.name === 'CI'
          ? { ...c, headSha: sha, conclusion: 'failure', id: c.id + 100 }
          : c.workflowPath === CI_WORKFLOW && c.name !== 'Contracts Dep Lint'
            ? { ...c, headSha: sha, conclusion: 'skipped' }
            : { ...c, headSha: sha },
      ),
      check(BUILD, {
        headSha: sha,
        id: BUILD_RUN,
        conclusion: 'failure',
        workflowPath: CI_WORKFLOW,
      }),
    ];
    const onSha = (sha: string) => allGreen.map((c) => ({ ...c, headSha: sha, event: 'push' }));
    /** The descendant's own Build job (T14693), when it ran: `null` leaves it out. */
    const descBuild = (sha: string, conclusion: string | null): CommitCheck[] =>
      conclusion === null
        ? []
        : [
            check(BUILD, {
              headSha: sha,
              id: BUILD_RUN + 50,
              conclusion,
              workflowPath: CI_WORKFLOW,
              event: 'push',
            }),
          ];
    const run = (
      log: string | null,
      descendants: string[] = [DESC1],
      annotations: string[] | null = null,
      descBuildConclusion: string | null = null,
    ) =>
      resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        fetchChecks: async (sha) => ({
          ok: true,
          checks:
            sha === MERGE
              ? cancelledBuild(MERGE)
              : sha === HEAD
                ? onHead
                : sha === BASE
                  ? onSha(sha)
                  : sha === DESC1
                    ? [...onSha(sha), ...descBuild(sha, descBuildConclusion)]
                    : [],
        }),
        firstParentOf: (sha) => (sha === MERGE ? BASE : null),
        listDescendants: () => descendants,
        isAncestor: (a, d) => a === MERGE && descendants.includes(d),
        touchingCommits: () => [],
        fetchJobLog: async (jobId) => (jobId === BUILD_RUN ? log : null),
        fetchJobAnnotations: async (jobId) => (jobId === BUILD_RUN ? annotations : null),
      });

    it('isRunnerCancelOnlyLog: only GitHub cancellation errors and no failed test', () => {
      expect(isRunnerCancelOnlyLog(CANCELLED_LOG)).toBe(true);
      expect(isRunnerCancelOnlyLog(CANCELLED_LOG.replace(/.*shutdown signal.*\n/, ''))).toBe(true);
      // A real error before the cancellation, or a failed test, is a real failure.
      expect(
        isRunnerCancelOnlyLog(`##[error]Process completed with exit code 1.\n${CANCELLED_LOG}`),
      ).toBe(false);
      expect(isRunnerCancelOnlyLog(`${CANCELLED_LOG}\n Tests  1 failed | 9 passed (10)`)).toBe(
        false,
      );
      // A shutdown notice without the cancellation is not one.
      expect(isRunnerCancelOnlyLog(CANCELLED_LOG.replace(/.*operation was canceled.*/, ''))).toBe(
        false,
      );
    });

    it('run 40216344634: base green, the green descendant stands in, nothing blamed on the PR', async () => {
      const r = await run(CANCELLED_LOG);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(DESC1);
      expect(atom?.checks.find((c) => c.name === 'CI')?.sha).toBe(DESC1);
      expect(atom?.inheritedFailures).toBeUndefined();
      expect(atom?.untestedFailures).toEqual([
        { name: BUILD, mergeRunId: BUILD_RUN, cause: 'runner-cancel' },
      ]);
    });

    /** The tail of job 122254128778 (main f89392f76, rerun attempt 2): a fork aborted, no test failed. */
    const CRASHED_LOG = [
      "2026-10-27T14:48:35.1480399Z terminate called after throwing an instance of 'Napi::Error'",
      '2026-10-27T14:48:51.4747847Z [vitest-pool]: Timeout terminating forks worker for test files /home/runner/work/cleo/cleo/packages/core/src/memory/__tests__/brain-writer-thread.test.ts.',
      '2026-10-27T14:51:26.3819329Z      ✓ resolves global domain paths to the canonical global store  2412ms',
      '2026-10-27T14:51:26.3929394Z ⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
      '2026-10-27T14:51:26.3931471Z Vitest caught 1 unhandled error during the test run.',
      '2026-10-27T14:51:26.3962900Z ⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
      '2026-10-27T14:51:26.3964304Z Error: [vitest-pool]: Worker forks emitted error.',
      '2026-10-27T14:51:26.3976700Z Caused by: Error: Worker exited unexpectedly',
      '2026-10-27T14:51:26.4001389Z  Test Files  280 passed (281)',
      '2026-10-27T14:51:26.4034756Z       Tests  4071 passed | 2 skipped (4075)',
      '2026-10-27T14:51:26.4036050Z      Errors  1 error',
      '2026-10-27T14:51:27.7295644Z ##[error]Process completed with exit code 1.',
    ].join('\n');

    it('isWorkerCrashOnlyLog (T14074): a pool worker crash with no failed test, nothing else', () => {
      expect(isWorkerCrashOnlyLog(CRASHED_LOG)).toBe(true);
      // Any failed test or file is a real failure.
      expect(
        isWorkerCrashOnlyLog(
          CRASHED_LOG.replace('Tests  4071 passed', 'Tests  1 failed | 4070 passed'),
        ),
      ).toBe(false);
      expect(isWorkerCrashOnlyLog(`${CRASHED_LOG}\n FAIL   src/x.test.ts > breaks`)).toBe(false);
      // An unhandled error a test raised is not the pool's own crash.
      expect(
        isWorkerCrashOnlyLog(
          CRASHED_LOG.replace(
            '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
            '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯\nTypeError: boom\n⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
          ),
        ),
      ).toBe(false);
      // Another step's error is not the crash alone.
      expect(isWorkerCrashOnlyLog(`##[error]TS2322\n${CRASHED_LOG}`)).toBe(false);
    });

    it('T14074: a worker-crash-only merge commit is stood in for by the green descendant, the cause recorded', async () => {
      const r = await run(CRASHED_LOG);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(DESC1);
      expect(atom?.untestedFailures).toEqual([
        { name: BUILD, mergeRunId: BUILD_RUN, cause: 'worker-crash' },
      ]);
    });

    it('T14074: a crash beside a failed test is never stood in for', async () => {
      const r = await run(`${CRASHED_LOG}\n FAIL   src/x.test.ts > breaks`);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/the PR introduced this failure/);
    });

    describe('T14693: a job the CI infrastructure ended is not attributed to the PR', () => {
      /** Job 141163180581 (main run 46203971812, #3026's merge c6f4fb2): no log was uploaded. */
      const RUNNER_LOST =
        'The hosted runner lost communication with the server. Anything in your workflow that terminates the runner process, starves it for CPU/Memory, or blocks its network access can cause this error.';
      const TIMED_OUT =
        'The job running on runner GitHub Actions 7 has exceeded the maximum execution time of 90 minutes.';
      const CANCELED = 'The operation was canceled.';
      /** A shard log cut off by the job timeout: tests were passing, none had failed. */
      const TIMEOUT_LOG = [
        '2026-11-28T10:00:00.0000000Z ##[group]Run pnpm exec vitest run --shard 7/8',
        '2026-11-28T10:00:05.0000000Z  RUN  v4.0.0 /home/runner/work/cleo/cleo',
        '2026-11-28T10:20:00.0000000Z  ✓ core src/tasks/__tests__/complete.test.ts (40 tests) 812ms',
        `2026-11-28T11:30:00.0000000Z ##[error]${TIMED_OUT}`,
        `2026-11-28T11:30:00.1000000Z ##[error]${CANCELED}`,
      ].join('\n');
      /** A real assertion failure, as vitest's annotation and its log report it. */
      const FAILED_TEST_LOG = [
        '2026-11-28T10:00:05.0000000Z  RUN  v4.0.0 /home/runner/work/cleo/cleo',
        ' FAIL   core src/tasks/__tests__/complete.test.ts > closes the task',
        '      Tests  1 failed | 39 passed (40)',
        '2026-11-28T10:20:01.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n');

      it('infraFailureCause: only GitHub infrastructure annotations, no failed test', () => {
        const lost = { conclusion: 'failure', annotations: [RUNNER_LOST], log: null };
        expect(infraFailureCause(lost)).toBe('runner-lost');
        expect(
          infraFailureCause({
            ...lost,
            annotations: ['The self-hosted runner: ci-01 lost communication with the server.'],
          }),
        ).toBe('runner-lost');
        expect(
          infraFailureCause({
            conclusion: 'failure',
            annotations: [
              'The runner has received a shutdown signal. This can happen when the runner service is stopped.',
              CANCELED,
            ],
            log: null,
          }),
        ).toBe('runner-shutdown');
        // A timeout needs a readable log that names no failed test.
        const timeout = {
          conclusion: 'failure',
          annotations: [TIMED_OUT, CANCELED],
          log: TIMEOUT_LOG,
        };
        expect(infraFailureCause(timeout)).toBe('job-timeout');
        expect(infraFailureCause({ ...timeout, log: null })).toBeNull();
        expect(
          infraFailureCause({ ...timeout, log: `${TIMEOUT_LOG}\n Tests  1 failed` }),
        ).toBeNull();
        expect(
          infraFailureCause({ conclusion: 'timed_out', annotations: [], log: TIMEOUT_LOG }),
        ).toBe('job-timeout');
        // Any other failure annotation, a failed test in the log, or nothing at all is the job's own.
        expect(
          infraFailureCause({
            ...lost,
            annotations: [RUNNER_LOST, 'Process completed with exit code 1.'],
          }),
        ).toBeNull();
        expect(infraFailureCause({ ...lost, log: FAILED_TEST_LOG })).toBeNull();
        expect(
          infraFailureCause({ conclusion: 'failure', annotations: [CANCELED], log: null }),
        ).toBeNull();
        expect(infraFailureCause({ conclusion: 'failure', annotations: [], log: null })).toBeNull();
      });

      it('run 46203971812: a lost runner with no log is stood in for by the green descendant', async () => {
        const r = await run(null, [DESC1], [RUNNER_LOST], 'success');
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC1);
        expect(atom?.untestedFailures).toEqual([
          { name: BUILD, mergeRunId: BUILD_RUN, cause: 'runner-lost' },
        ]);
      });

      it('a job timeout with no failing test is stood in for by the green descendant', async () => {
        const r = await run(TIMEOUT_LOG, [DESC1], [TIMED_OUT, CANCELED], 'success');
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC1);
        expect(atom?.untestedFailures).toEqual([
          { name: BUILD, mergeRunId: BUILD_RUN, cause: 'job-timeout' },
        ]);
      });

      it('the stand-in must run the cleared job to success itself: skipped or absent there refuses', async () => {
        for (const [log, notes] of [
          [TIMEOUT_LOG, [TIMED_OUT, CANCELED]],
          [null, [RUNNER_LOST]],
        ] as const) {
          for (const onDescendant of ['skipped', null]) {
            const r = await run(log, [DESC1], [...notes], onDescendant);
            expect(r.ok, JSON.stringify(r)).toBe(false);
            expect(!r.ok && r.reason).toContain(
              `${BUILD}, which the infrastructure ended on the merge commit, did not run to success`,
            );
          }
        }
      });

      it('a real failing test is never stood in for, even beside a lost runner', async () => {
        const failed = await run(
          FAILED_TEST_LOG,
          [DESC1],
          ['AssertionError: expected false to be true', 'Process completed with exit code 1.'],
        );
        expect(failed.ok).toBe(false);
        expect(!failed.ok && failed.reason).toMatch(/the PR introduced this failure/);
        const lostAfterFail = await run(FAILED_TEST_LOG, [DESC1], [RUNNER_LOST]);
        expect(lostAfterFail.ok).toBe(false);
        expect(!lostAfterFail.ok && lostAfterFail.reason).toMatch(/the PR introduced this failure/);
      });

      it('unreadable annotations and no log prove nothing', async () => {
        const r = await run(null, [DESC1], null);
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toMatch(/the PR introduced this failure/);
      });
    });

    it('with no later green run the refusal waits on a stand-in and never says the PR introduced it', async () => {
      const r = await run(CANCELLED_LOG, []);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /No later main run stands in: no later origin\/main commit/,
      );
      expect(!r.ok && r.reason).not.toMatch(/introduced/);
    });

    it('a Build log with a real error is still a failure the base did not have', async () => {
      const r = await run(
        CANCELLED_LOG.replace('Generating type declarations...', '##[error]TS2322'),
      );
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(/the PR introduced this failure/);
    });

    describe('T14176: a later run red only on a runner cancel or worker crash is passed over (T14157)', () => {
      const DESC2 = '2'.repeat(40);
      const DESC1_BUILD = BUILD_RUN + 1;
      /** Merge c159f3658: its CI run was cancelled. */
      const cancelledMerge = allGreen.map((c) =>
        c.workflowPath === CI_WORKFLOW
          ? { ...c, headSha: MERGE, conclusion: 'cancelled' }
          : { ...c, headSha: MERGE },
      );
      /** Main 6450effe7 (#2610): a job killed by a runner shutdown, CI red. */
      const redCandidate = cancelledBuild(DESC1).map((c) => ({
        ...c,
        event: 'push',
        ...(c.id === BUILD_RUN ? { id: DESC1_BUILD } : {}),
      }));
      const walk = (candidateLog: string) => {
        const fetched: string[] = [];
        const result = resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: async (sha) => {
            fetched.push(sha);
            return {
              ok: true,
              checks:
                sha === MERGE
                  ? cancelledMerge
                  : sha === HEAD
                    ? onHead
                    : sha === DESC1
                      ? redCandidate
                      : sha === DESC2
                        ? onSha(DESC2)
                        : [],
            };
          },
          listDescendants: () => [DESC1, DESC2],
          isAncestor: (a, d) => a === MERGE && (d === DESC1 || d === DESC2),
          touchingCommits: () => [],
          fetchJobLog: async (jobId) => (jobId === DESC1_BUILD ? candidateLog : null),
        });
        return { result, fetched };
      };

      it('a cancelled merge run is attested by the next green main run past the runner-cancelled one', async () => {
        const r = await walk(CANCELLED_LOG).result;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
        expect(atom?.descendantSha).toBe(DESC2);
        expect(atom?.checks.find((c) => c.name === 'CI')?.sha).toBe(DESC2);
        expect(atom?.passedOverRuns).toEqual([
          {
            sha: DESC1,
            jobs: [BUILD],
            reason: 'its failing jobs ran no test to completion (the runner was cancelled)',
          },
        ]);
      });

      it('a worker-crash-only later run is passed over the same way', async () => {
        const r = await walk(CRASHED_LOG).result;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.passedOverRuns?.[0]?.reason).toBe(
          'its failing jobs ran no test to completion (a test worker crashed)',
        );
      });

      it("a later run whose failure could be the PR's still refuses, and no later green run is consulted", async () => {
        for (const log of [
          CANCELLED_LOG.replace('Generating type declarations...', '##[error]TS2322'),
          `${CRASHED_LOG}\n FAIL   src/x.test.ts > breaks`,
        ]) {
          const { result, fetched } = walk(log);
          const r = await result;
          expect(r.ok).toBe(false);
          expect(!r.ok && r.reason).toMatch(/: failure on later origin\/main commit 111111111111/);
          expect(fetched).not.toContain(DESC2);
        }
      });
    });
  });

  describe('a check run with incomplete identity is pending, never a foreign app (T13017)', () => {
    beforeEach(() => writeContext(optedIn));
    /** The T12959 response: CI's check run came back without its workflow file. */
    const partial = allGreen.map((c) => (c.name === 'CI' ? { ...c, workflowPath: undefined } : c));

    it('judges the partial run pending, naming no app mismatch', () => {
      const pins = { CI: { app: 'github-actions', workflow: '.github/workflows/ci.yml' } };
      const r = evaluateMergeCommitChecks(REQUIRED, partial, MERGE, { pins });
      expect(r.ok).toBe(false);
      const reasons = !r.ok ? r.reasons.join('\n') : '';
      expect(reasons).toMatch(
        /CI: pending \(GitHub has not reported its run's app or workflow yet\)/,
      );
      expect(reasons).not.toMatch(/posted by/);
      expect(hasIncompleteIdentity(partial, REQUIRED, pins)).toBe(true);
      expect(hasIncompleteIdentity(allGreen, REQUIRED, pins)).toBe(false);
    });

    it('a genuine mismatch still refuses, showing both values', () => {
      const pins = { CI: { app: 'github-actions', workflow: '.github/workflows/ci.yml' } };
      const other = allGreen.map((c) =>
        c.name === 'CI' ? { ...c, workflowPath: '.github/workflows/other.yml' } : c,
      );
      const r = evaluateMergeCommitChecks(REQUIRED, other, MERGE, { pins });
      expect(!r.ok && r.reasons.join('\n')).toMatch(
        /CI: posted by github-actions \(\.github\/workflows\/other\.yml\), not the pinned app github-actions \/ workflow \.github\/workflows\/ci\.yml/,
      );
    });

    it('re-fetches a partial response and judges the complete one', async () => {
      const fetched: string[] = [];
      const r = await resolve({
        fetchChecks: async (sha) => {
          fetched.push(sha);
          const first = fetched.filter((s) => s === MERGE).length === 1;
          return {
            ok: true,
            checks: sha === MERGE ? (first ? partial : allGreen) : sha === HEAD ? onHead : [],
          };
        },
      });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(fetched.filter((s) => s === MERGE)).toHaveLength(2);
    });

    it('a response still partial after the retry is refused as pending', async () => {
      const r = await resolve({
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? partial : sha === HEAD ? onHead : [],
        }),
        listDescendants: () => [],
      });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /^Required CI on PR #42's merge commit aaaaaaaaaaaa is not green: CI: pending/,
      );
      expect(!r.ok && r.reason).not.toMatch(/posted by/);
    });
  });

  describe('the decisive reason leads the CI refusal (T14042)', () => {
    beforeEach(() => writeContext(optedIn));

    it('a red merge commit: the failing check and the next step are in the first 200 characters', async () => {
      const red = allGreen.map((c) =>
        c.name === 'Lockfile Check' ? { ...c, conclusion: 'failure' } : c,
      );
      const r = await resolve({
        fetchChecks: async (sha) => ({ ok: true, checks: sha === MERGE ? red : [] }),
        listDescendants: () => [],
      });
      const head200 = !r.ok ? r.reason.slice(0, 200) : '';
      expect(head200).toMatch(/is not green: Lockfile Check: failure on merge commit aaaaaaaaaaaa/);
    });

    it('a PR editing a pinned workflow: the wait instruction is in the first 200 characters', async () => {
      const r = await resolve({
        resolvePr: async () => ({
          ...merged,
          changedPaths: ['a.ts', '.github/workflows/ci.yml'],
          changedFileCount: 2,
        }),
        fetchChecks: async () => ({ ok: true, checks: [] }),
        listDescendants: () => [],
      });
      const head200 = !r.ok ? r.reason.slice(0, 200) : '';
      expect(head200).toMatch(/edits the pinned workflow \.github\/workflows\/ci\.yml/);
      expect(head200).toMatch(/wait for the push run on aaaaaaaaaaaa/);
    });
  });

  describe('a workspace-wide change: green CI on the current main HEAD stands in (T14032)', () => {
    // EscapePlan's shape: a lockfile change, merge CI red from a re-run of a
    // secrets job, later commits editing the lockfile again, and a green full
    // CI on today's main HEAD.
    const LATER = '7'.repeat(40);
    const PREV = '8'.repeat(40);
    const CUR = '9'.repeat(40);
    const lockfilePr: PrAtomResolution = { ...merged, changedPaths: ['pnpm-lock.yaml'] };
    const redMerge = allGreen.map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c));
    const onSha = (sha: string, patch: Partial<CommitCheck> = {}) =>
      allGreen.map((c) => ({ ...c, headSha: sha, event: 'push', ...patch }));
    const onMain = [LATER, PREV, CUR];

    beforeEach(() => {
      writeContext(optedIn);
      writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      mkdirSync(join(root, 'packages', 'a'), { recursive: true });
      writeFileSync(join(root, 'packages', 'a', 'package.json'), '{"name":"@x/a"}');
    });

    function onCurrentHead(
      byCommit: Record<string, CommitCheck[]>,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      const fetched: string[] = [];
      const run = resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => lockfilePr,
        fetchChecks: async (sha) => {
          fetched.push(sha);
          return {
            ok: true,
            checks: sha === MERGE ? redMerge : sha === HEAD ? onHead : (byCommit[sha] ?? []),
          };
        },
        // The T12742 walk sees the later lockfile edit and refuses.
        listDescendants: () => onMain,
        touchingCommits: (_from, _to, paths) =>
          paths.includes('pnpm-lock.yaml') ? [{ sha: LATER, parents: 2 }] : [],
        isAncestor: (a, d) => a === MERGE && onMain.includes(d),
        firstParentOf: (sha) => (sha === CUR ? PREV : sha === PREV ? LATER : PARENT),
        defaultBranchHead: () => CUR,
        changedBetween: () => [],
        ...extra,
      });
      return { run, fetched };
    }

    it('red merge CI + later lockfile edits + green push CI on HEAD: accepted', async () => {
      const r = await onCurrentHead({ [CUR]: onSha(CUR) }).run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(CUR);
      expect(atom?.descendantRange).toBe(`${MERGE}..${CUR}`);
      expect(atom?.descendantPrHeadSha).toBeUndefined();
      expect(atom?.workspaceWide).toMatch(/pnpm-lock\.yaml/);
      expect(Object.fromEntries((atom?.checks ?? []).map((c) => [c.name, c.sha]))).toEqual({
        CI: CUR,
        'Lockfile Check': MERGE,
        'Contracts Dep Lint': MERGE,
      });
      expect(atom?.gateChecks?.testsPassed).toContain('Unit Tests (ubuntu-latest, shard 1)');
    });

    it('HEAD has no run yet, and the green parent differs from it only in docs: accepted', async () => {
      const r = await onCurrentHead(
        { [PREV]: onSha(PREV) },
        { changedBetween: (from, to) => (from === PREV && to === CUR ? ['README.md'] : null) },
      ).run;
      expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha, JSON.stringify(r)).toBe(PREV);
    });

    it('the green run is not on HEAD and a test input moved since: refused, naming the route', async () => {
      const r = await onCurrentHead(
        { [PREV]: onSha(PREV) },
        { changedBetween: () => ['packages/a/src/x.ts'] },
      ).run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
      expect(!r.ok && r.reason).toMatch(
        /No current-HEAD run stands in: the change is workspace-wide .*pnpm-lock\.yaml.*current origin\/main HEAD would stand in \(T14032\).*changes packages\/a\/src\/x\.ts.*wait for HEAD/,
      );
    });

    describe('T14177: HEAD green but its gate jobs skipped by the change filter', () => {
      const GATE_JOB = /^(Unit Tests|Type Check|Lint & Format)/;
      /** Main 6baeab9bf (#2621): release.yml only, so the filter skipped every gate job. */
      const filterSkipped = (sha: string, conclusion = 'skipped') =>
        onSha(sha).map((c) => (GATE_JOB.test(c.name) ? { ...c, conclusion } : c));
      const releaseOnly = () => ['.github/workflows/release.yml', '.changeset/x.md'];

      it('the nearest parent that ran the gate jobs stands in past a non-doc change the filter skipped', async () => {
        const { run, fetched } = onCurrentHead(
          { [CUR]: filterSkipped(CUR), [PREV]: onSha(PREV) },
          { changedBetween: releaseOnly },
        );
        const r = await run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(PREV);
        expect(fetched).toEqual(expect.arrayContaining([CUR, PREV]));
      });

      it('a commit stepped past that was cancelled, not filter-skipped, lets the earlier green descendant stand in (T14893)', async () => {
        // Before T14893 this refused. A cancelled run decided nothing and
        // cannot go red, so the green run on LATER, which contains the merge
        // commit, stands in even though release.yml changed after it.
        const r = await onCurrentHead(
          {
            [CUR]: filterSkipped(CUR),
            [PREV]: onSha(PREV, { conclusion: 'cancelled' }),
            [LATER]: onSha(LATER),
          },
          { changedBetween: releaseOnly },
        ).run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(LATER);
      });

      it('gate jobs cancelled on HEAD: the green parent stands in (T14893)', async () => {
        const r = await onCurrentHead(
          { [CUR]: filterSkipped(CUR, 'cancelled'), [PREV]: onSha(PREV) },
          { changedBetween: releaseOnly },
        ).run;
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.ok && r.atom.kind === 'ci' && r.atom.descendantSha).toBe(PREV);
      });

      it('a later run with its gate jobs skipped is named when the descendant walk finds no stand-in', async () => {
        const r = await resolve({
          context: context('T1', ['testsPassed', 'qaPassed']),
          fetchChecks: async (sha) => ({
            ok: true,
            checks:
              sha === MERGE
                ? allGreen.map((c) =>
                    c.workflowPath === '.github/workflows/ci.yml'
                      ? { ...c, conclusion: 'cancelled' }
                      : c,
                  )
                : sha === HEAD
                  ? onHead
                  : sha === LATER
                    ? filterSkipped(LATER)
                    : [],
          }),
          listDescendants: () => [LATER],
          isAncestor: (a, d) => a === MERGE && d === LATER,
          touchingCommits: () => [],
        });
        expect(r.ok).toBe(false);
        expect(!r.ok && r.reason).toMatch(
          /that ran the gates' jobs \(first one passed over: 777777777777: its required checks are green but the gates' jobs did not run \(job Unit Tests \(ubuntu-latest, shard 1\): skipped on 777777777777/,
        );
      });
    });

    it('HEAD does not descend from the merge commit: refused', async () => {
      const r = await onCurrentHead(
        { [CUR]: onSha(CUR) },
        { isAncestor: (a, d) => a === MERGE && d !== CUR && onMain.includes(d) },
      ).run;
      expect(!r.ok && r.reason).toMatch(/HEAD 999999999999 does not descend from merge commit/);
    });

    it('a required check red on HEAD: refused, no earlier green run shopped for', async () => {
      const { run, fetched } = onCurrentHead({
        [CUR]: onSha(CUR).map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c)),
        [PREV]: onSha(PREV),
      });
      const r = await run;
      expect(!r.ok && r.reason).toMatch(/CI: failure on later origin\/main commit 999999999999/);
      expect(fetched).not.toContain(PREV);
    });

    it('a pending run on HEAD: refused with wait', async () => {
      const r = await onCurrentHead({
        [CUR]: onSha(CUR).map((c) =>
          c.name === 'CI' ? { ...c, status: 'in_progress', conclusion: null } : c,
        ),
      }).run;
      expect(!r.ok && r.reason).toMatch(/pending.*wait for 999999999999/);
    });

    it("a scoped change whose merge-commit failure may be the PR's never takes the route", async () => {
      let asked = false;
      const r = await onCurrentHead(
        { [CUR]: onSha(CUR) },
        {
          resolvePr: async () => ({ ...lockfilePr, changedPaths: ['packages/a/src/x.ts'] }),
          touchingCommits: () => [{ sha: LATER, parents: 2 }],
          defaultBranchHead: () => {
            asked = true;
            return CUR;
          },
        },
      ).run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).not.toMatch(/current-HEAD/);
      expect(asked).toBe(false);
    });

    it('complete-time re-check: a workspace-wide atom re-checks the HEAD push run alone', async () => {
      const r = await onCurrentHead({ [CUR]: onSha(CUR) }).run;
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom).not.toBeNull();
      const asked: string[] = [];
      const green = await recheckCiDescendantAtom(atom!, root, async (sha) => {
        asked.push(sha);
        return { ok: true as const, checks: onSha(CUR) };
      });
      expect(green).toEqual({ ok: true });
      expect(asked).toEqual([CUR]);
      const rerun = [...onSha(CUR), { ...onSha(CUR)[0]!, id: 99, conclusion: 'failure' }];
      const red = await recheckCiDescendantAtom(atom!, root, async () => ({
        ok: true as const,
        checks: rerun,
      }));
      expect(!red.ok && red.reason).toMatch(/CI: now failure \(push\)/);
    });
  });

  describe('a scoped change: green CI on the current main HEAD stands in (T14434, D11241)', () => {
    // #2738's shape: the merge commit's run failed when a runner shut down
    // mid-build, a later merge changed ci.yml, and main's tip is green.
    const CI_WORKFLOW = '.github/workflows/ci.yml';
    const BASE = '5'.repeat(40);
    const LATER = '7'.repeat(40);
    const CUR = '9'.repeat(40);
    const BUILD_RUN = 900;
    const TEST_RUN = 901;
    const RUNNER_SHUTDOWN = [
      '2026-11-07T18:29:01.0000000Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.',
      '2026-11-07T18:29:02.0000000Z ##[error]The operation was canceled.',
    ].join('\n');
    const FAILED_TEST = [
      '2026-11-07T18:29:01.0000000Z  FAIL  packages/a/src/x.test.ts > adds',
      '2026-11-07T18:29:02.0000000Z  Tests  1 failed | 9 passed (10)',
      '2026-11-07T18:29:03.0000000Z ##[error]Process completed with exit code 1.',
    ].join('\n');
    const scopedPr: PrAtomResolution = { ...merged, changedPaths: ['packages/a/src/x.ts'] };
    const onSha = (sha: string, patch: Partial<CommitCheck> = {}) =>
      allGreen.map((c) => ({ ...c, headSha: sha, event: 'push', ...patch }));
    /** CI red on the merge commit because one job failed; the jobs behind it never ran. */
    const failedMerge = (job: string, id: number): CommitCheck[] => [
      ...allGreen
        .filter((c) => c.name !== 'Contracts Dep Lint')
        .map((c) =>
          c.name === 'CI'
            ? { ...c, conclusion: 'failure', id: c.id + 100 }
            : c.workflowPath === CI_WORKFLOW
              ? { ...c, conclusion: 'skipped' }
              : c,
        ),
      check(job, { id, conclusion: 'failure', workflowPath: CI_WORKFLOW }),
    ];
    const cancelledMerge = allGreen.map((c) =>
      c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
    );

    beforeEach(() => writeContext(optedIn));

    function onTip(
      mergeChecks: CommitCheck[],
      byCommit: Record<string, CommitCheck[]>,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      let askedHead = false;
      const run = resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => scopedPr,
        workspaceWideReason: async () => null,
        fetchChecks: async (sha) => ({
          ok: true,
          checks:
            sha === MERGE
              ? mergeChecks
              : sha === HEAD
                ? onHead
                : sha === BASE
                  ? onSha(BASE)
                  : (byCommit[sha] ?? []),
        }),
        fetchJobLog: async (jobId) =>
          jobId === BUILD_RUN ? RUNNER_SHUTDOWN : jobId === TEST_RUN ? FAILED_TEST : null,
        firstParentOf: (sha) => (sha === CUR ? LATER : sha === MERGE ? BASE : null),
        listDescendants: () => [LATER, CUR],
        isAncestor: (a, d) => a === MERGE && (d === LATER || d === CUR),
        // The T12742 walk is refused: a later merge changed ci.yml.
        touchingCommits: (_from, _to, paths) =>
          paths.includes(CI_WORKFLOW) ? [{ sha: LATER, parents: 2 }] : [],
        missingPrHunk: () => null,
        defaultBranchHead: () => {
          askedHead = true;
          return CUR;
        },
        changedBetween: () => [],
        ...extra,
      });
      return { run, askedHead: () => askedHead };
    }

    it('merge run failed with no test run + ci.yml changed later + green tip: accepted', async () => {
      const r = await onTip(failedMerge('Build (ubuntu-latest)', BUILD_RUN), {
        [CUR]: onSha(CUR),
      }).run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(CUR);
      expect(atom?.descendantRange).toBe(`${MERGE}..${CUR}`);
      expect(atom?.descendantPrHeadSha).toBe(HEAD);
      expect(atom?.currentHead).toBe(true);
      expect(atom?.workspaceWide).toBeUndefined();
      expect(atom?.untestedFailures?.map((j) => j.name)).toContain('Build (ubuntu-latest)');
      expect(Object.fromEntries((atom?.checks ?? []).map((c) => [c.name, c.sha]))).toEqual({
        CI: CUR,
        'Lockfile Check': MERGE,
        'Contracts Dep Lint': CUR,
      });
      expect(atom?.gateChecks?.testsPassed).toContain('Unit Tests (ubuntu-latest, shard 1)');
    });

    it('cancelled merge run + a later red commit + green tip: accepted (T14433)', async () => {
      const r = await onTip(
        cancelledMerge,
        {
          [LATER]: onSha(LATER).map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c)),
          [CUR]: onSha(CUR),
        },
        { touchingCommits: () => [] },
      ).run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(CUR);
      expect(atom?.currentHead).toBe(true);
    });

    it('cancelled merge run and the tip not green yet: refused, saying a green head run will stand in', async () => {
      const r = await onTip(cancelledMerge, {
        [CUR]: onSha(CUR).map((c) =>
          c.name === 'CI' ? { ...c, status: 'in_progress', conclusion: null } : c,
        ),
      }).run;
      expect(r.ok).toBe(false);
      const reason = !r.ok ? r.reason : '';
      expect(reason.slice(0, 320)).toContain(`Next: ${CURRENT_HEAD_STAND_IN_OPEN}`);
      expect(reason).toMatch(
        /No current-HEAD run stands in: the merge commit's run is not the PR's failure, .*\(D11241\), but CI: pending.*wait for 999999999999/,
      );
      expect(reason).not.toMatch(/wait for it to finish/);
    });

    it("the tip is the merge commit itself: refused as open, never 'git fetch'", async () => {
      const r = await onTip(cancelledMerge, {}, { defaultBranchHead: () => MERGE }).run;
      const reason = !r.ok ? r.reason : '';
      expect(reason).toContain(CURRENT_HEAD_STAND_IN_OPEN);
      expect(reason).toMatch(/HEAD aaaaaaaaaaaa is the merge commit itself/);
    });

    it('a failed test on the merge commit is the PR’s: refused, the tip never consulted', async () => {
      const { run, askedHead } = onTip(
        failedMerge('Unit Tests (ubuntu-latest, shard 3)', TEST_RUN),
        { [CUR]: onSha(CUR) },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      const reason = !r.ok ? r.reason : '';
      expect(reason).toMatch(/success on its base 555555555555 — the PR introduced this failure/);
      expect(askedHead()).toBe(false);
      expect(reason).not.toContain(CURRENT_HEAD_STAND_IN_OPEN);
      expect(reason).not.toMatch(/current-HEAD/);
      // A finished failure is not a wait, though Contracts Dep Lint never ran.
      expect(reason).toMatch(/Contracts Dep Lint: not found on merge commit/);
      expect(reason).not.toMatch(/wait for it to finish/);
      // It names what still closes the task, never the refused ci:<pr>.
      expect(reason.slice(0, 200)).toContain('Next: no later run stands in for it');
      expect(reason).toMatch(
        /on origin\/main after the merge, record a test-run covering .*tool:test-affected runs, for testsPassed and a qa-run .*tool:lint;tool:typecheck\) for qaPassed\./,
      );
      expect(reason).not.toMatch(/Next:.*ci:42/);
    });

    it('the PR head’s own CI was not green: refused, the tip never consulted', async () => {
      const redHead = onHead.map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c));
      const { run, askedHead } = onTip(
        cancelledMerge,
        { [CUR]: onSha(CUR) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? cancelledMerge : sha === HEAD ? redHead : onSha(sha),
          }),
        },
      );
      const r = await run;
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /CI: failure on PR head bbbbbbbbbbbb — a later main run never stands in for a PR whose own CI was not green/,
      );
      expect(askedHead()).toBe(false);
      expect(!r.ok && r.reason).not.toContain(CURRENT_HEAD_STAND_IN_OPEN);
    });

    it('a hunk the PR added is gone at the tip: refused', async () => {
      const asked: string[][] = [];
      const r = await onTip(
        failedMerge('Build (ubuntu-latest)', BUILD_RUN),
        { [CUR]: onSha(CUR) },
        {
          missingPrHunk: (merge, at, paths) => {
            asked.push([merge, at, ...paths]);
            return 'hunk packages/a/src/x.ts @@ -1,0 +2,3 @@ ("export const x = 1") was rewritten or removed';
          },
        },
      ).run;
      expect(r.ok).toBe(false);
      expect(asked).toEqual([[MERGE, CUR, 'packages/a/src/x.ts']]);
      const reason = !r.ok ? r.reason : '';
      expect(reason).toMatch(
        /No current-HEAD run stands in: .*but the PR's change is no longer intact at 999999999999: hunk packages\/a\/src\/x\.ts/,
      );
      // Waiting for another green head cannot bring the hunk back.
      expect(reason).not.toContain(CURRENT_HEAD_STAND_IN_OPEN);
      expect(reason).toMatch(/Next: no later run stands in for it/);
    });

    it('the green run is on a parent of the tip and the tip dropped a hunk: refused (#2792 review)', async () => {
      // The tip's own run was cancelled and it differs from its parent only in
      // documentation, so the parent's green run is the one accepted; the PR's
      // hunks must still be intact at the tip the decision names.
      const asked: string[] = [];
      const r = await onTip(
        cancelledMerge,
        {
          [LATER]: onSha(LATER),
          [CUR]: onSha(CUR).map((c) =>
            c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
          ),
        },
        {
          changedBetween: () => ['README.md'],
          missingPrHunk: (_merge, at) => {
            asked.push(at);
            return at === CUR
              ? 'hunk packages/a/src/x.ts @@ -1,0 +2,3 @@ was rewritten or removed'
              : null;
          },
        },
      ).run;
      expect(asked).toEqual([LATER, CUR]);
      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(!r.ok && r.reason).toMatch(/the PR's change is no longer intact at 999999999999/);
    });

    it('a required check the merge commit passed is red on the PR head: refused (#2792 review)', async () => {
      // Lockfile Check is green on the merge commit, so the walk never looks at
      // it on the PR head; the owner's condition is every required check there.
      const partlyRed = onHead.map((c) =>
        c.name === 'Lockfile Check' ? { ...c, conclusion: 'failure' } : c,
      );
      const { run, askedHead } = onTip(
        cancelledMerge,
        { [CUR]: onSha(CUR) },
        {
          fetchChecks: async (sha) => ({
            ok: true,
            checks: sha === MERGE ? cancelledMerge : sha === HEAD ? partlyRed : onSha(sha),
          }),
        },
      );
      const r = await run;
      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(!r.ok && r.reason).toMatch(
        /No current-HEAD run stands in: .*but Lockfile Check: failure on PR head bbbbbbbbbbbb: the PR head's own required CI was not green/,
      );
      expect(askedHead()).toBe(false);
      expect(!r.ok && r.reason).not.toContain(CURRENT_HEAD_STAND_IN_OPEN);
    });

    it('a green descendant that cannot cover a check that never ran still leaves the tip route open (#2792 review)', async () => {
      // Build died with its runner, so Contracts Dep Lint never ran on the
      // merge commit. The walk finds a green descendant, re-judging with it
      // fails on the absent check, and the green tip must still stand in.
      const r = await onTip(
        failedMerge('Build (ubuntu-latest)', BUILD_RUN),
        { [LATER]: onSha(LATER), [CUR]: onSha(CUR) },
        { touchingCommits: () => [] },
      ).run;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(CUR);
      expect(atom?.currentHead).toBe(true);
    });

    it('complete-time re-check: a required check that goes red on the PR head breaks the atom, stood in or not', async () => {
      const r = await onTip(failedMerge('Build (ubuntu-latest)', BUILD_RUN), {
        [CUR]: onSha(CUR),
      }).run;
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom).not.toBeNull();
      // Lockfile Check was judged on the merge commit, never on the tip.
      expect(atom?.checks.find((c) => c.name === 'Lockfile Check')?.sha).toBe(MERGE);
      const redLater = [
        ...onHead,
        { ...onHead.find((c) => c.name === 'Lockfile Check')!, id: 99, conclusion: 'failure' },
      ];
      const red = await recheckCiDescendantAtom(atom!, root, async (sha) => ({
        ok: true as const,
        checks: sha === HEAD ? redLater : onSha(CUR),
      }));
      expect(!red.ok && red.reason).toMatch(
        /Lockfile Check: now failure \(pull_request\) on bbbbbbbbbbbb/,
      );
    });

    it('complete-time re-check: the tip push run and the PR head run are both re-read', async () => {
      const r = await onTip(failedMerge('Build (ubuntu-latest)', BUILD_RUN), {
        [CUR]: onSha(CUR),
      }).run;
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom).not.toBeNull();
      const asked: string[] = [];
      const green = await recheckCiDescendantAtom(atom!, root, async (sha) => {
        asked.push(sha);
        return { ok: true as const, checks: sha === HEAD ? onHead : onSha(CUR) };
      });
      expect(green).toEqual({ ok: true });
      expect(asked).toEqual([CUR, HEAD]);
    });
  });

  describe('a later green main run that is not the tip stands in when the tip was cancelled (T14893)', () => {
    const CI_WORKFLOW = '.github/workflows/ci.yml';
    const LATER = '7'.repeat(40);
    const CUR = '9'.repeat(40);
    const scopedPr: PrAtomResolution = { ...merged, changedPaths: ['packages/a/src/x.ts'] };
    const onSha = (sha: string, patch: Partial<CommitCheck> = {}) =>
      allGreen.map((c) => ({ ...c, headSha: sha, event: 'push', ...patch }));
    const cancelled = (sha: string) =>
      onSha(sha).map((c) =>
        c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
      );
    const cancelledMerge = allGreen.map((c) =>
      c.workflowPath === CI_WORKFLOW ? { ...c, conclusion: 'cancelled' } : c,
    );
    beforeEach(() => writeContext(optedIn));

    function shape(
      byCommit: Record<string, CommitCheck[]>,
      descends: (sha: string) => boolean = (sha) => sha === LATER || sha === CUR,
      extra: Partial<ResolveCiEvidenceOptions> = {},
    ) {
      return resolve({
        context: context('T1', ['testsPassed', 'qaPassed']),
        resolvePr: async () => scopedPr,
        workspaceWideReason: async () => null,
        fetchChecks: async (sha) => ({
          ok: true,
          checks: sha === MERGE ? cancelledMerge : sha === HEAD ? onHead : (byCommit[sha] ?? []),
        }),
        firstParentOf: (sha) => (sha === CUR ? LATER : sha === LATER ? MERGE : null),
        listDescendants: () => [LATER, CUR],
        isAncestor: (a, d) => a === MERGE && descends(d),
        touchingCommits: () => [{ sha: CUR, parents: 2 }],
        missingPrHunk: () => null,
        defaultBranchHead: () => CUR,
        // Later merges changed code, so the earlier run does not test the tip.
        changedBetween: () => ['packages/b/src/y.ts'],
        ...extra,
      });
    }

    it('tip cancelled by a later merge, earlier descendant green, code changed since: accepted', async () => {
      const r = await shape({ [CUR]: cancelled(CUR), [LATER]: onSha(LATER) });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const atom = r.ok && r.atom.kind === 'ci' ? r.atom : null;
      expect(atom?.descendantSha).toBe(LATER);
    });

    it('every later run cancelled and none green: refused (fail closed)', async () => {
      const r = await shape({ [CUR]: cancelled(CUR), [LATER]: cancelled(LATER) });
      expect(r.ok).toBe(false);
    });

    it('a green later commit that does not contain the merge commit: refused', async () => {
      const r = await shape({ [CUR]: cancelled(CUR), [LATER]: onSha(LATER) }, () => false);
      expect(r.ok).toBe(false);
    });

    // Review of #3149 (AC2): failed and not-started runs must still block.
    const MID = '6'.repeat(40);
    function chain(byCommit: Record<string, CommitCheck[]>) {
      return shape(byCommit, (sha) => sha === LATER || sha === MID || sha === CUR, {
        firstParentOf: (sha) =>
          sha === CUR ? MID : sha === MID ? LATER : sha === LATER ? MERGE : null,
        listDescendants: () => [LATER, MID, CUR],
      });
    }

    it('(B) tip cancelled, a middle commit with no push run, earlier descendant green: refused', async () => {
      const r = await chain({ [CUR]: cancelled(CUR), [MID]: [], [LATER]: onSha(LATER) });
      expect(r.ok, JSON.stringify(r)).toBe(false);
    });

    it('(A) tip CI cancelled but Lockfile Check failed, earlier descendant green: refused', async () => {
      const tip = cancelled(CUR).map((c) =>
        c.name === 'Lockfile Check' ? { ...c, conclusion: 'failure' } : c,
      );
      const r = await shape({ [CUR]: tip, [LATER]: onSha(LATER) });
      expect(r.ok, JSON.stringify(r)).toBe(false);
    });

    it('(J) tip with one gate job cancelled and another gate job not found, earlier descendant green: refused', async () => {
      const tip = onSha(CUR)
        .filter((c) => c.name !== 'Type Check')
        .map((c) => (/^Unit Tests/.test(c.name) ? { ...c, conclusion: 'cancelled' } : c));
      const r = await shape({ [CUR]: tip, [LATER]: onSha(LATER) });
      expect(r.ok, JSON.stringify(r)).toBe(false);
    });
  });

  describe('recheckCiDescendantAtom — an inherited failure must still be red on its base (T13453)', () => {
    const DESC = '1'.repeat(40);
    const BASE = '5'.repeat(40);
    const atom: Extract<EvidenceAtom, { kind: 'ci' }> = {
      kind: 'ci',
      prNumber: 42,
      mergeCommitSha: MERGE,
      checks: [],
      descendantSha: DESC,
      descendantRange: `${MERGE}..${DESC}`,
      descendantPrHeadSha: HEAD,
      inheritedFailures: [{ name: 'CI', mergeRunId: 101, baseSha: BASE, baseRunId: 201 }],
      requiredSource: 'project-context',
    };
    const base = (conclusion: string) =>
      allGreen.map((c) =>
        c.name === 'CI' ? { ...c, headSha: BASE, id: 205, conclusion } : { ...c, headSha: BASE },
      );
    it('holds while the base run is still red', async () => {
      const r = await recheckCiDescendantAtom(atom, root, async (sha) => ({
        ok: true,
        checks: sha === BASE ? base('failure') : [],
      }));
      expect(r.ok).toBe(true);
    });
    it('a base re-run that went green breaks the claim', async () => {
      const r = await recheckCiDescendantAtom(atom, root, async (sha) => ({
        ok: true,
        checks: sha === BASE ? base('success') : [],
      }));
      expect(!r.ok && r.reason).toMatch(/now success on base 555555555555/);
    });
  });

  describe('recheckCiDescendantAtom — complete-time re-check of a descendant stand-in (T12742)', () => {
    const DESC = '1'.repeat(40);
    const atom: Extract<EvidenceAtom, { kind: 'ci' }> = {
      kind: 'ci',
      prNumber: 42,
      mergeCommitSha: MERGE,
      checks: [
        {
          name: 'CI',
          conclusion: 'success',
          sha: DESC,
          app: 'github-actions',
          workflow: '.github/workflows/ci.yml',
          event: 'push',
        },
        { name: 'Lockfile Check', conclusion: 'success', sha: MERGE },
      ],
      descendantSha: DESC,
      descendantRange: `${MERGE}..${DESC}`,
      descendantPrHeadSha: HEAD,
      requiredSource: 'project-context',
    };
    const onDesc = allGreen.map((c) => ({ ...c, headSha: DESC, event: 'push' }));
    const fetchFrom =
      (desc: CommitCheck[], head: CommitCheck[] = onHead) =>
      async (sha: string) => ({ ok: true as const, checks: sha === DESC ? desc : head });

    it('still green: ok', async () => {
      expect(await recheckCiDescendantAtom(atom, '/nowhere', fetchFrom(onDesc))).toEqual({
        ok: true,
      });
    });

    it('a re-run attempt on the descendant went red: fails', async () => {
      const rerun = [...onDesc, { ...onDesc[0]!, id: 99, conclusion: 'failure' }];
      const r = await recheckCiDescendantAtom(atom, '/nowhere', fetchFrom(rerun));
      expect(!r.ok && r.reason).toMatch(/CI: now failure \(push\)/);
    });

    it('a re-run attempt on the PR head went red: fails', async () => {
      const rerun = [...onHead, { ...onHead[0]!, id: 99, conclusion: 'failure' }];
      const r = await recheckCiDescendantAtom(atom, '/nowhere', fetchFrom(onDesc, rerun));
      expect(!r.ok && r.reason).toMatch(/CI: now failure \(pull_request\)/);
    });

    it('checks cannot be fetched: fails closed', async () => {
      const r = await recheckCiDescendantAtom(atom, '/nowhere', async () => ({
        ok: false,
        reason: 'offline',
      }));
      expect(!r.ok && r.reason).toMatch(/cannot re-check ci:42.*offline/);
    });

    it('a main-only atom re-checks the descendant push run alone (T13174)', async () => {
      const mainOnlyAtom = { ...atom, descendantPrHeadSha: undefined, mainOnly: true };
      const asked: string[] = [];
      const r = await recheckCiDescendantAtom(mainOnlyAtom, '/nowhere', async (sha) => {
        asked.push(sha);
        return { ok: true as const, checks: onDesc };
      });
      expect(r).toEqual({ ok: true });
      expect(asked).toEqual([DESC]);
      const noHead = { ...atom, descendantPrHeadSha: undefined };
      expect((await recheckCiDescendantAtom(noHead, '/nowhere', fetchFrom(onDesc))).ok).toBe(false);
    });

    it('an atom without a descendant is untouched', async () => {
      const plain = { ...atom, descendantSha: undefined };
      expect(
        await recheckCiDescendantAtom(plain, '/nowhere', async () => {
          throw new Error('must not fetch');
        }),
      ).toEqual({ ok: true });
    });
  });

  it('refuses failing merge-commit CI with E_EVIDENCE_TESTS_FAILED', async () => {
    writeContext(optedIn);
    const r = await resolve({
      fetchChecks: async () => ({
        ok: true,
        checks: allGreen.map((c) => (c.name === 'CI' ? { ...c, conclusion: 'failure' } : c)),
      }),
    });
    expect(!r.ok && r.codeName).toBe('E_EVIDENCE_TESTS_FAILED');
  });
});

describe('gate rules accept a validated ci: atom for testsPassed and qaPassed only', () => {
  const ci = (taskId: string): EvidenceAtom => ({
    kind: 'ci',
    prNumber: 42,
    mergeCommitSha: MERGE,
    checks: [{ name: 'CI', conclusion: 'success', sha: MERGE }],
    requiredSource: 'env',
    taskId,
  });

  it('parses ci:<pr>', () => {
    expect(parseEvidence('ci:42').atoms).toEqual([{ kind: 'ci', prNumber: 42 }]);
    expect(() => parseEvidence('ci:abc')).toThrow();
  });

  it('satisfies the testsPassed and qaPassed minimums, not implemented', () => {
    expect(validateEvidenceForGate('testsPassed', [{ kind: 'ci' }]).ok).toBe(true);
    expect(validateEvidenceForGate('qaPassed', [{ kind: 'ci' }]).ok).toBe(true);
    expect(validateEvidenceForGate('implemented', [{ kind: 'ci' }]).ok).toBe(false);
  });

  it('counts as a verification result for its own task only (fix 1)', () => {
    expect(checkTaskEvidenceContext(context('T1'), 'testsPassed', [ci('T1')])).toBeNull();
    expect(checkTaskEvidenceContext(context('T1'), 'qaPassed', [ci('T1')])).toBeNull();
    expect(checkTaskEvidenceContext(context('T2'), 'testsPassed', [ci('T1')])).toMatch(
      /lacks verified task linkage/,
    );
    expect(checkTaskEvidenceContext(context('T1'), 'testsPassed', [])).not.toBeNull();
  });
});

describe('git defaults for the descendant rule, on a real repository (T12742)', () => {
  let repo: string;
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
  const write = (file: string, body: string): void => writeFileSync(join(repo, file), body);

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'ci-descendant-git-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    git('config', 'commit.gpgsign', 'false');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  /** init → M1 (merges pr1: a.ts) → direct b.ts → M2 (merges pr2: a.ts) → direct b.ts. */
  function history(): { m1: string; m2: string; directB: string; tip: string } {
    write('a.ts', '1\n');
    write('b.ts', '1\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    git('checkout', '-qb', 'pr1');
    write('a.ts', '2\n');
    git('commit', '-qam', 'pr1');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', 'pr1', '-m', 'M1');
    const m1 = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'pr2');
    write('a.ts', '3\n');
    git('commit', '-qam', 'pr2');
    git('checkout', '-q', 'main');
    write('b.ts', 'x\n');
    git('commit', '-qam', 'direct-b');
    const directB = git('rev-parse', 'HEAD');
    git('merge', '-q', '--no-ff', 'pr2', '-m', 'M2');
    const m2 = git('rev-parse', 'HEAD');
    write('b.ts', 'y\n');
    git('commit', '-qam', 'direct-b2');
    return { m1, m2, directB, tip: git('rev-parse', 'HEAD') };
  }

  it('lists the first-parent descendants of the merge commit, oldest first', () => {
    const { m1, m2, directB, tip } = history();
    expect(listMainDescendants(m1, 'main', repo)).toEqual([directB, m2, tip]);
  });

  it('a later merge that brought another PR edit of the file is listed as a merge', () => {
    const { m1, m2, tip } = history();
    expect(listPathTouchingMainCommits(m1, tip, ['a.ts'], repo)).toEqual([{ sha: m2, parents: 2 }]);
  });

  it('a direct commit on main that edited the file is listed as a non-merge', () => {
    const { m1, directB, tip } = history();
    const touching = listPathTouchingMainCommits(m1, tip, ['b.ts'], repo) ?? [];
    expect(touching.map((c) => c.parents)).toEqual([1, 1]);
    expect(touching.map((c) => c.sha)).toContain(directB);
  });

  /** init → M (merges pr: adds two lines to a.ts) → returns M. */
  function prMerge(): string {
    write('a.ts', 'one\ntwo\nthree\nfour\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    git('checkout', '-qb', 'pr');
    write('a.ts', 'one\nadded A\ntwo\nthree\nfour\nadded B\n');
    git('commit', '-qam', 'pr');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', 'pr', '-m', 'M');
    return git('rev-parse', 'HEAD');
  }

  it('T14119: a later edit elsewhere in the PR file leaves every PR hunk present', () => {
    const merge = prMerge();
    write('a.ts', 'zero\none\nadded A\ntwo\nTHREE\nfour\nadded B\nfive\n');
    git('commit', '-qam', 'later edit elsewhere');
    expect(missingPrHunk(merge, git('rev-parse', 'HEAD'), ['a.ts'], repo)).toBeNull();
  });

  it('T14119: a later commit that rewrote a PR line names that hunk', () => {
    const merge = prMerge();
    write('a.ts', 'one\nadded A\ntwo\nthree\nfour\nrewritten B\n');
    git('commit', '-qam', 'rewrite B');
    expect(missingPrHunk(merge, git('rev-parse', 'HEAD'), ['a.ts'], repo)).toBe(
      'hunk a.ts @@ -4,0 +6 @@ ("added B") was rewritten or removed',
    );
  });

  it('T14119: a deleted PR file, or an unreadable merge, is reported missing, never present', () => {
    const merge = prMerge();
    git('rm', '-q', 'a.ts');
    git('commit', '-qm', 'drop a.ts');
    expect(missingPrHunk(merge, git('rev-parse', 'HEAD'), ['a.ts'], repo)).toMatch(
      /^hunk a\.ts @@ .* is gone with its file$/,
    );
    expect(missingPrHunk('f'.repeat(40), merge, ['a.ts'], repo)).toMatch(/cannot be read/);
  });

  it('an unknown commit yields null, never an empty (vacuous) answer', () => {
    history();
    expect(listPathTouchingMainCommits('f'.repeat(40), 'main', ['a.ts'], repo)).toBeNull();
    expect(listMainDescendants('f'.repeat(40), 'main', repo)).toBeNull();
  });
});

describe('inheritedOnMerge: a late failing run is not blamed on the PR (T14026)', () => {
  const MERGE = '7'.repeat(40);
  const BASE = '1'.repeat(40);
  const job = (sha: string, conclusion: string, over: Partial<CommitCheck> = {}): CommitCheck => ({
    name: 'Doppler secrets (dev)',
    source: 'check-run',
    status: 'completed',
    conclusion,
    headSha: sha,
    id: sha === MERGE ? 20 : 10,
    event: 'push',
    ...over,
  });
  const judge = (merge: CommitCheck, nextMainCommitAt: string | null = null) =>
    inheritedOnMerge(
      ['Doppler secrets (dev)'],
      [merge],
      MERGE,
      [{ sha: BASE, checks: [job(BASE, 'success')] }],
      {},
      nextMainCommitAt,
    );

  it('a first-attempt run on time: the PR introduced the failure', () => {
    expect(judge(job(MERGE, 'failure', { runAttempt: 1 }))).toEqual({
      ok: false,
      reason: expect.stringMatching(
        /success on its base 111111111111 — the PR introduced this failure$/,
      ),
    });
  });

  it("a re-run refuses, but says the failure may not be the PR's", () => {
    const r = judge(job(MERGE, 'failure', { runAttempt: 2 }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(
      /the failing run is re-run attempt 2, so it may have failed on something that changed after the merge/,
    );
    expect(!r.ok && r.reason).not.toMatch(/the PR introduced/);
  });

  it('a run started after a later default-branch commit landed refuses without blaming the PR', () => {
    const r = judge(
      job(MERGE, 'failure', { startedAt: '2026-10-20T00:00:00Z' }),
      '2026-08-01T00:00:00Z',
    );
    expect(!r.ok && r.reason).toMatch(
      /started at 2026-10-20T00:00:00Z, after a later default-branch commit landed \(2026-08-01T00:00:00Z\)/,
    );
    expect(!r.ok && r.reason).not.toMatch(/the PR introduced/);
  });
});

/**
 * Projects with GitHub workflows but no evidence.ciSatisfies were told only to
 * run a full suite after a merge (T13096). The remedy names the block to add,
 * with the default branch's required checks.
 */
describe('ciSatisfiesRemedy (T13096)', () => {
  let dir: string;
  const write = (rel: string, body: string) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ci-remedy-'));
    delete process.env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is null without workflows, or when ciSatisfies is already set', async () => {
    write('.cleo/project-context.json', '{}');
    expect(await ciSatisfiesRemedy(dir)).toBeNull();
    write('.github/workflows/ci.yml', 'on: push\n');
    write('.cleo/project-context.json', JSON.stringify({ evidence: { ciSatisfies: true } }));
    expect(await ciSatisfiesRemedy(dir)).toBeNull();
  });

  it('names a ready-to-paste block from branch protection when the setting is off', async () => {
    write('.github/workflows/ci.yml', 'on: push\n');
    write('.cleo/project-context.json', '{}');
    const remedy = await ciSatisfiesRemedy(dir, {
      fetchGhBranchProtection: async () => ({
        ok: true,
        contexts: ['CI', 'Lint'],
        repo: 'acme/app',
        branch: 'main',
      }),
    });
    expect(remedy).toContain(
      '"evidence": {"ciSatisfies":true,"ciChecks":{"tests":["CI","Lint"],"qa":["CI","Lint"]}}',
    );
    expect(remedy).toContain('branch protection for acme/app@main');
  });

  it('falls back to a placeholder when no required checks can be found', async () => {
    write('.github/workflows/ci.yml', 'on: push\n');
    write('.cleo/project-context.json', '{}');
    const remedy = await ciSatisfiesRemedy(dir, {
      fetchGhBranchProtection: async () => ({ ok: false, reason: 'no branch protection' }),
    });
    expect(remedy).toContain('"tests":["<required check>"]');
    expect(remedy).toContain('no branch protection');
  });
});
