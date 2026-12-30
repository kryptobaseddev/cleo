/**
 * Integration tests for pinned CI scope-gate manifests across `pr:` evidence,
 * `ci:` evidence, and the real `merge-close` sweep (D11295, T15241).
 *
 * Covers:
 * - AC2: a docs-only PR whose heavy jobs are not applicable closes its task
 *   through the real sweep (`defaultMergeCloseDeps.record` + `complete`) using
 *   the verified scope manifest.
 * - AC3: code and mixed diffs still require their declared jobs; missing,
 *   failed, cancelled, pending, unreadable, or classifier-error results — and
 *   every combination of failed/cancelled/pending with missing required checks
 *   — never become not-applicable.
 * - AC4: pr and ci evidence consume the same scope result, key cache entries
 *   on every pin field (`name`, `app`, `workflow`, `artifact`, `codeRoots`,
 *   `allowBackfill`), re-verify when any pin changes, and persist identical
 *   run id and manifest SHA without weakening code-root or workflow-edit rules.
 * - AC5: faithful end-to-end reproduction of hub T129 (PR #224) and T179
 *   (PR #226, historical `workflow_dispatch` backfill) closing through the
 *   real merge sweep with no heavy docs CI and no owner override.
 *
 * @task T15241
 * @epic T15238
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceValidationContext, ReviewVerdict, Task } from '@cleocode/contracts';
import type { CiScopeGateConfig } from '@cleocode/contracts/project-context.js';
import type { CiScopeManifest } from '@cleocode/contracts/release/ci-scope-manifest.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../../tasks/add.js';
import {
  defaultMergeCloseDeps,
  type MergedPrRecord,
  sweepMergedClosures,
} from '../../tasks/merge-close.js';
import { acTextSha256, REVIEW_VERDICT_ACTION } from '../../tasks/review-verdict.js';
import { type CommitCheck, resolveCiEvidenceAtom } from '../ci-evidence.js';
import {
  ciScopeGatePinKey,
  computeScopeManifestSha256,
  type ResolveCiScopeManifestDeps,
} from '../ci-scope-manifest.js';
import {
  defaultFetchGhCommitCheckRuns,
  evaluateRollup,
  resolvePrEvidenceAtom,
} from '../pr-evidence.js';

const SCOPE_WORKFLOW = '.github/workflows/ci-scope-gate.yml';
const HEAVY_WORKFLOW = '.github/workflows/ci.yml';
const BASE_SHA = 'a'.repeat(40);
const HEAD_224 = 'b'.repeat(40);
const MERGE_224 = 'c'.repeat(40);
const HEAD_226 = 'd'.repeat(40);
const MERGE_226 = 'e'.repeat(40);
const WF_DEF_SHA = 'f'.repeat(40);

const BASE_SCOPE_GATE: CiScopeGateConfig = {
  name: 'CI Scope Gate',
  app: 'github-actions',
  workflow: SCOPE_WORKFLOW,
  artifact: 'ci-scope-manifest',
  codeRoots: ['src/'],
  allowBackfill: true,
};

/** Matches `/Users/keatonhoskins/projects/roblox-studio-games/.cleo/project-context.json` + pinned scope gate. */
function makeRobloxContext(
  scopeGate: Record<string, unknown> | null = { ...BASE_SCOPE_GATE },
  requiredWorkflows: Array<Record<string, unknown>> = [
    {
      name: 'check',
      app: 'github-actions',
      workflow: HEAVY_WORKFLOW,
    },
  ],
): Record<string, unknown> {
  const requiredNames = requiredWorkflows.map((w) => String(w.name));
  return {
    schemaVersion: '1.0.0',
    detectedAt: '2026-12-20T00:00:00Z',
    projectTypes: ['unknown'],
    monorepo: false,
    evidence: {
      ciSatisfies: true,
      ciChecks: {
        tests: requiredNames,
        qa: requiredNames,
        jobs: {
          tests: requiredNames,
          qa: requiredNames,
        },
      },
      ...(scopeGate !== null ? { ciScopeGate: scopeGate } : {}),
    },
    release: {
      prRequiredWorkflows: requiredWorkflows,
    },
  };
}

const ROBLOX_CONTEXT = makeRobloxContext();

function makeTask(id: string, files: string[], labels: string[] = ['docs']): Task {
  return {
    id,
    title: `Docs update (${id})`,
    description: 'Documentation deliverable',
    status: 'active',
    priority: 'medium',
    type: 'task',
    createdAt: '2026-12-19T00:00:00Z',
    files,
    labels,
    acceptance: ['Documentation is published accurately'],
  };
}

function makeContext(
  task: Task,
  gates: Array<'implemented' | 'testsPassed' | 'qaPassed'>,
): EvidenceValidationContext {
  return { task, gates };
}

function makePrPayload(opts: {
  prNumber: number;
  headSha: string;
  mergeSha: string;
  title: string;
  body: string;
  changedPaths: string[];
  mergedAt?: string;
  rollup?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    number: opts.prNumber,
    state: 'MERGED',
    mergedAt: opts.mergedAt ?? '2030-01-01T12:00:00Z',
    headRefOid: opts.headSha,
    mergeCommit: { oid: opts.mergeSha },
    title: opts.title,
    body: opts.body,
    headRefName: `docs/pr-${opts.prNumber}`,
    files: opts.changedPaths.map((path) => ({ path })),
    changedFiles: opts.changedPaths.length,
    statusCheckRollup: opts.rollup ?? [],
  };
}

function makeManifest(overrides: Partial<CiScopeManifest> = {}): CiScopeManifest {
  return {
    schemaVersion: '1',
    repository: 'kryptobaseddev/ohio-extraction',
    prNumber: 224,
    event: 'push',
    baseSha: BASE_SHA,
    headSha: HEAD_224,
    mergeSha: MERGE_224,
    workflowPath: SCOPE_WORKFLOW,
    workflowDefinitionSha: WF_DEF_SHA,
    changedPaths: ['docs/architecture/ohio-extraction.md'],
    classification: 'docs-only',
    selectedJobs: [],
    gateVerdicts: {
      implemented: 'required',
      testsPassed: 'not-applicable',
      qaPassed: 'not-applicable',
    },
    reasons: ['All 1 changed path(s) are documentation outside protected roots.'],
    classifierError: null,
    ...overrides,
  };
}

function toBytes(manifest: CiScopeManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}

describe('evaluateRollup precedence — failure and pending always beat missing (AC3)', () => {
  const required = ['check', 'lint'];

  it.each([
    {
      label: 'failed + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
      expected: 'failed',
    },
    {
      label: 'cancelled + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' }],
      expected: 'failed',
    },
    {
      label: 'timed_out + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'TIMED_OUT' }],
      expected: 'failed',
    },
    {
      label: 'action_required + missing',
      rollup: [
        { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' },
      ],
      expected: 'failed',
    },
    {
      label: 'pending (in_progress) + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: null }],
      expected: 'pending',
    },
    {
      label: 'pending (queued) + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'QUEUED', conclusion: null }],
      expected: 'pending',
    },
    {
      label: 'failed + pending',
      rollup: [
        { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'lint', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: null },
      ],
      expected: 'failed',
    },
    {
      label: 'cancelled + pending',
      rollup: [
        { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' },
        { name: 'lint', workflowName: 'ci', status: 'QUEUED', conclusion: null },
      ],
      expected: 'failed',
    },
    {
      label: 'failed + pending + missing (3 required)',
      rollup: [
        { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        { name: 'lint', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: null },
      ],
      requiredOverride: ['check', 'lint', 'typecheck'],
      expected: 'failed',
    },
    {
      label: 'cancelled + pending + missing (3 required)',
      rollup: [
        { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' },
        { name: 'lint', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: null },
      ],
      requiredOverride: ['check', 'lint', 'typecheck'],
      expected: 'failed',
    },
    {
      label: 'completed with null conclusion (unreadable) + missing',
      rollup: [{ name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: null }],
      expected: 'failed',
    },
    {
      label: 'only missing (no failures, no pending)',
      rollup: [],
      expected: 'missing',
    },
    {
      label: 'required workflow name "CI" with failed job "Unit Tests" (not missing)',
      rollup: [
        { name: 'Unit Tests', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
      requiredOverride: ['CI'],
      expected: 'failed',
    },
    {
      label: 'required workflow name "CI" with pending job "Unit Tests" (not missing)',
      rollup: [{ name: 'Unit Tests', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: null }],
      requiredOverride: ['CI'],
      expected: 'pending',
    },
    {
      label: 'workflow-qualified "CI / Unit Tests" failed alongside green sibling job in CI',
      rollup: [
        { name: 'Lint', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'Unit Tests', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
      requiredOverride: ['CI / Unit Tests'],
      expected: 'failed',
    },
    {
      label: 'workflow-qualified "CI / Unit Tests" pending alongside green sibling job in CI',
      rollup: [
        { name: 'Lint', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'Unit Tests', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: null },
      ],
      requiredOverride: ['CI / Unit Tests'],
      expected: 'pending',
    },
    {
      label: 'workflow-qualified "CI / Unit Tests" failed + missing sibling required check',
      rollup: [
        { name: 'Unit Tests', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
      requiredOverride: ['CI / Unit Tests', 'Lockfile Check'],
      expected: 'failed',
    },
  ])('$label => checksStatus=$expected', ({ rollup, requiredOverride, expected }) => {
    const res = evaluateRollup(rollup, requiredOverride ?? required, { prNumber: 224 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.checksStatus).toBe(expected);
  });

  it('accepts a green workflow-qualified job name "CI / Unit Tests"', () => {
    const res = evaluateRollup(
      [{ name: 'Unit Tests', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      ['CI / Unit Tests'],
      { prNumber: 224 },
    );
    expect(res.ok).toBe(true);
  });
});

describe('pr: and ci: evidence with pinned CI scope gate (AC2, AC3, AC4)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-scope-gate-'));
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'project-context.json'), JSON.stringify(ROBLOX_CONTEXT));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('consumes one shared scope manifest across pr: and ci: and persists identical runId and manifestSha256 (AC2, AC4)', async () => {
    const manifest = makeManifest();
    const rawBytes = toBytes(manifest);
    const expectedSha256 = computeScopeManifestSha256(rawBytes);
    const runId = 444555666;
    let manifestDownloads = 0;

    const scopeDeps: ResolveCiScopeManifestDeps = {
      fetchCommitScopeRuns: async (sha) => ({
        ok: true,
        runs:
          sha === MERGE_224
            ? [
                {
                  runId,
                  checkName: 'CI Scope Gate',
                  appSlug: 'github-actions',
                  workflowPath: SCOPE_WORKFLOW,
                  event: 'push',
                  headBranch: 'main',
                  defaultBranch: 'main',
                  headSha: MERGE_224,
                  status: 'completed',
                  conclusion: 'success',
                  attempt: 1,
                },
              ]
            : [],
      }),
      fetchManifestBytes: async () => {
        manifestDownloads++;
        return { ok: true, rawBytes };
      },
      readWorkflowDefinitionSha: () => WF_DEF_SHA,
      readFirstParentSha: () => BASE_SHA,
    };

    const roots = { storeRoot: root, executionRoot: root };
    const prRes = await resolvePrEvidenceAtom(224, roots, {
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({
        ok: true,
        payload: makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: 'docs(T129): document ohio-extraction architecture',
          body: 'Closes: T129 AC1',
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          rollup: [],
        }),
      }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: scopeDeps,
    });

    expect(prRes.ok).toBe(true);
    if (!prRes.ok) return;
    expect(prRes.scopeManifest).toEqual({
      runId,
      manifestSha256: expectedSha256,
      name: BASE_SCOPE_GATE.name,
      workflow: SCOPE_WORKFLOW,
      app: 'github-actions',
      event: 'push',
      classification: 'docs-only',
      gateVerdicts: {
        testsPassed: 'not-applicable',
        qaPassed: 'not-applicable',
      },
      workflowDefinitionSha: WF_DEF_SHA,
      pinKey: ciScopeGatePinKey(BASE_SCOPE_GATE),
    });

    // Now resolve ci:224 — hits PR cache, reuses the exact same scopeManifest with ZERO extra downloads!
    const task = makeTask('T129', ['docs/architecture/ohio-extraction.md']);
    const ciRes = await resolveCiEvidenceAtom(224, roots, {
      context: makeContext(task, ['testsPassed', 'qaPassed']),
      projectContext: ROBLOX_CONTEXT,
      fetchChecks: async () => ({ ok: true, checks: [] }),
      treeOf: () => null,
      firstParentOf: () => BASE_SHA,
      isAncestor: () => false,
      onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
      scopeManifestDeps: scopeDeps,
    });

    expect(ciRes.ok).toBe(true);
    if (!ciRes.ok) return;
    expect(manifestDownloads).toBe(1);
    expect(ciRes.atom.scopeManifest).toEqual(prRes.scopeManifest);
    expect(ciRes.atom.scopeManifest?.runId).toBe(runId);
    expect(ciRes.atom.scopeManifest?.manifestSha256).toBe(expectedSha256);
    expect(ciRes.atom.checks).toEqual([
      expect.objectContaining({
        name: 'CI Scope Gate',
        conclusion: 'not-applicable',
        sha: MERGE_224,
      }),
    ]);
  });

  it('still requires declared jobs for code and mixed diffs and persists scopeManifest when green (AC3, AC4)', async () => {
    const mixedPaths = ['docs/guide.md', 'src/combat.luau'];
    const manifest = makeManifest({
      changedPaths: mixedPaths,
      classification: 'mixed',
      selectedJobs: ['check'],
      gateVerdicts: {
        implemented: 'required',
        testsPassed: 'required',
        qaPassed: 'required',
      },
      reasons: ['Mixed diff (1 code path, 1 doc path); check job is required.'],
    });
    const rawBytes = toBytes(manifest);
    const runId = 777888999;

    const scopeDeps: ResolveCiScopeManifestDeps = {
      fetchCommitScopeRuns: async (sha) => ({
        ok: true,
        runs:
          sha === MERGE_224
            ? [
                {
                  runId,
                  checkName: 'CI Scope Gate',
                  appSlug: 'github-actions',
                  workflowPath: SCOPE_WORKFLOW,
                  event: 'push',
                  headBranch: 'main',
                  defaultBranch: 'main',
                  headSha: MERGE_224,
                  status: 'completed',
                  conclusion: 'success',
                },
              ]
            : [],
      }),
      fetchManifestBytes: async () => ({ ok: true, rawBytes }),
      readWorkflowDefinitionSha: () => WF_DEF_SHA,
      readFirstParentSha: () => BASE_SHA,
    };

    const roots = { storeRoot: root, executionRoot: root };

    // 1. Mixed diff WITHOUT required `check` job MUST fail closed on pr:.
    const refusedPr = await resolvePrEvidenceAtom(224, roots, {
      bypassCache: true,
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({
        ok: true,
        payload: makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: 'feat(T130): mixed update',
          body: 'Closes: T130 AC1',
          changedPaths: mixedPaths,
          rollup: [],
        }),
      }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: scopeDeps,
    });
    expect(refusedPr.ok).toBe(false);
    expect(!refusedPr.ok && refusedPr.reason).toContain('classified PR #224 as mixed');

    // 2. Mixed diff WITH green required `check` job passes both pr: and ci: and persists scopeManifest on both.
    const passedPr = await resolvePrEvidenceAtom(224, roots, {
      bypassCache: true,
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({
        ok: true,
        payload: makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: 'feat(T130): mixed update',
          body: 'Closes: T130 AC1',
          changedPaths: mixedPaths,
          rollup: [
            { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        }),
      }),
      scopeManifestDeps: scopeDeps,
    });
    expect(passedPr.ok).toBe(true);
    if (!passedPr.ok) return;
    expect(passedPr.scopeManifest?.runId).toBe(runId);
    expect(passedPr.scopeManifest?.classification).toBe('mixed');

    const greenCheck: CommitCheck[] = [
      {
        name: 'check',
        source: 'check-run',
        status: 'completed',
        conclusion: 'success',
        headSha: MERGE_224,
        id: 101,
        appSlug: 'github-actions',
        workflowPath: HEAVY_WORKFLOW,
        event: 'push',
      },
    ];
    const codeTask = makeTask('T130', mixedPaths, []);
    const passedCi = await resolveCiEvidenceAtom(224, roots, {
      context: makeContext(codeTask, ['testsPassed', 'qaPassed']),
      projectContext: ROBLOX_CONTEXT,
      fetchChecks: async (sha) => ({ ok: true, checks: sha === MERGE_224 ? greenCheck : [] }),
      treeOf: () => null,
      firstParentOf: () => BASE_SHA,
      isAncestor: () => false,
      onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
      scopeManifestDeps: scopeDeps,
    });
    expect(passedCi.ok).toBe(true);
    if (!passedCi.ok) return;
    expect(passedCi.atom.scopeManifest).toEqual(passedPr.scopeManifest);
  });

  it('never turns missing, failed, cancelled, pending, unreadable, or classifier-error scope gates into not-applicable (AC3)', async () => {
    const roots = { storeRoot: root, executionRoot: root };
    const docsPayload = makePrPayload({
      prNumber: 224,
      headSha: HEAD_224,
      mergeSha: MERGE_224,
      title: 'docs(T129): docs only',
      body: 'Closes: T129 AC1',
      changedPaths: ['docs/guide.md'],
      rollup: [],
    });

    const cases: Array<{
      label: string;
      deps: ResolveCiScopeManifestDeps;
      expectedPattern: RegExp;
    }> = [
      {
        label: 'missing',
        deps: {
          fetchCommitScopeRuns: async () => ({ ok: true, runs: [] }),
          fetchBackfillRuns: async () => ({ ok: true, runs: [] }),
        },
        expectedPattern: /did not run|missing/i,
      },
      {
        label: 'failed',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 11,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        },
        expectedPattern: /concluded "failure"/i,
      },
      {
        label: 'cancelled',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 12,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'completed',
                conclusion: 'cancelled',
              },
            ],
          }),
        },
        expectedPattern: /cancelled/i,
      },
      {
        label: 'pending',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 13,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'in_progress',
                conclusion: null,
              },
            ],
          }),
        },
        expectedPattern: /still in_progress/i,
      },
      {
        label: 'unreadable artifact',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 14,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
          fetchManifestBytes: async () => ({ ok: false, reason: 'artifact expired (410)' }),
        },
        expectedPattern: /artifact expired/i,
      },
      {
        label: 'unreadable corrupt JSON',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 16,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
          fetchManifestBytes: async () => ({ ok: true, rawBytes: Buffer.from('{bad-json') }),
        },
        expectedPattern: /not valid JSON/i,
      },
      {
        label: 'classifier error',
        deps: {
          fetchCommitScopeRuns: async () => ({
            ok: true,
            runs: [
              {
                runId: 15,
                checkName: 'CI Scope Gate',
                appSlug: 'github-actions',
                workflowPath: SCOPE_WORKFLOW,
                event: 'push',
                headSha: MERGE_224,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          }),
          fetchManifestBytes: async () => ({
            ok: true,
            rawBytes: toBytes(
              makeManifest({
                changedPaths: ['docs/guide.md'],
                classification: 'unknown',
                gateVerdicts: {
                  implemented: 'unknown',
                  testsPassed: 'unknown',
                  qaPassed: 'unknown',
                },
                classifierError: 'git diff exited 128',
              }),
            ),
          }),
          readWorkflowDefinitionSha: () => WF_DEF_SHA,
          readFirstParentSha: () => BASE_SHA,
        },
        expectedPattern: /git diff exited 128|classifier/i,
      },
    ];

    for (const c of cases) {
      const res = await resolvePrEvidenceAtom(224, roots, {
        bypassCache: true,
        projectContext: ROBLOX_CONTEXT,
        fetchGhPrPayload: async () => ({ ok: true, payload: docsPayload }),
        fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
        scopeManifestDeps: c.deps,
      });
      expect(res.ok, `case "${c.label}" must fail closed`).toBe(false);
      if (!res.ok) expect(res.reason).toMatch(c.expectedPattern);
    }
  });

  it('refuses failed, cancelled, pending, or unreadable required checks paired with absent sibling checks — failure always wins (AC3)', async () => {
    const twoRequiredContext = makeRobloxContext({ ...BASE_SCOPE_GATE }, [
      { name: 'check', app: 'github-actions', workflow: HEAVY_WORKFLOW },
      { name: 'lint', app: 'github-actions', workflow: HEAVY_WORKFLOW },
    ]);
    const manifest = makeManifest();
    const rawBytes = toBytes(manifest);
    const validScopeDeps: ResolveCiScopeManifestDeps = {
      fetchCommitScopeRuns: async () => ({
        ok: true,
        runs: [
          {
            runId: 21,
            checkName: 'CI Scope Gate',
            appSlug: 'github-actions',
            workflowPath: SCOPE_WORKFLOW,
            event: 'push',
            headSha: MERGE_224,
            status: 'completed',
            conclusion: 'success',
          },
        ],
      }),
      fetchManifestBytes: async () => ({ ok: true, rawBytes }),
      readWorkflowDefinitionSha: () => WF_DEF_SHA,
      readFirstParentSha: () => BASE_SHA,
    };
    const roots = { storeRoot: root, executionRoot: root };

    const badCombinations: Array<{
      label: string;
      headRollup: Array<Record<string, unknown>>;
      mergeChecks:
        | { ok: true; checks: Array<Record<string, unknown>> }
        | { ok: false; reason: string };
      expectedStatus: 'failed' | 'pending';
    }> = [
      {
        label: 'head: 1 failed + 1 missing; merge: all missing',
        headRollup: [
          { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        ],
        mergeChecks: { ok: true, checks: [] },
        expectedStatus: 'failed',
      },
      {
        label: 'head: 1 cancelled + 1 missing; merge: all missing',
        headRollup: [
          { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' },
        ],
        mergeChecks: { ok: true, checks: [] },
        expectedStatus: 'failed',
      },
      {
        label: 'head: 1 timed_out + 1 missing; merge: all missing',
        headRollup: [
          { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
        ],
        mergeChecks: { ok: true, checks: [] },
        expectedStatus: 'failed',
      },
      {
        label: 'head: 1 pending + 1 missing; merge: all missing',
        headRollup: [
          { name: 'check', workflowName: 'ci', status: 'IN_PROGRESS', conclusion: null },
        ],
        mergeChecks: { ok: true, checks: [] },
        expectedStatus: 'pending',
      },
      {
        label: 'head: all missing; merge: 1 failed + 1 missing',
        headRollup: [],
        mergeChecks: {
          ok: true,
          checks: [
            { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        },
        expectedStatus: 'failed',
      },
      {
        label: 'head: all missing; merge: 1 cancelled + 1 missing',
        headRollup: [],
        mergeChecks: {
          ok: true,
          checks: [
            { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' },
          ],
        },
        expectedStatus: 'failed',
      },
      {
        label: 'head: all missing; merge: 1 pending + 1 missing',
        headRollup: [],
        mergeChecks: {
          ok: true,
          checks: [{ name: 'check', workflowName: 'ci', status: 'QUEUED', conclusion: null }],
        },
        expectedStatus: 'pending',
      },
      {
        label: 'head: all missing; merge: unreadable API error',
        headRollup: [],
        mergeChecks: { ok: false, reason: 'gh api check-runs returned HTTP 502' },
        expectedStatus: 'failed',
      },
    ];

    for (const combo of badCombinations) {
      const prRes = await resolvePrEvidenceAtom(224, roots, {
        bypassCache: true,
        projectContext: twoRequiredContext,
        fetchGhPrPayload: async () => ({
          ok: true,
          payload: makePrPayload({
            prNumber: 224,
            headSha: HEAD_224,
            mergeSha: MERGE_224,
            title: 'docs(T129): docs',
            body: 'Closes: T129 AC1',
            changedPaths: ['docs/architecture/ohio-extraction.md'],
            rollup: combo.headRollup,
          }),
        }),
        fetchGhCommitCheckRuns: async () => combo.mergeChecks,
        scopeManifestDeps: validScopeDeps,
      });
      expect(prRes.ok, `pr: combo "${combo.label}" must NEVER become N/A`).toBe(false);
      if (!prRes.ok) {
        expect(prRes.checksStatus).toContain(combo.expectedStatus);
      }
    }

    // Also prove ci-evidence refuses failed / cancelled / pending (even with unknown app/workflow) + missing sibling, AND unreadable head checks!
    const task = makeTask('T129', ['docs/architecture/ohio-extraction.md']);
    const validPr: Awaited<ReturnType<typeof resolvePrEvidenceAtom>> = {
      ok: true,
      prNumber: 224,
      mergeCommitSha: MERGE_224,
      mergedAt: '2030-01-01T12:00:00Z',
      successCount: 1,
      totalChecks: 1,
      cacheHit: false,
      title: 'docs(T129): docs',
      body: 'Closes: T129 AC1',
      headRefName: 'docs/pr-224',
      headRefOid: HEAD_224,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
      changedFileCount: 1,
      scopeManifest: {
        runId: 21,
        manifestSha256: computeScopeManifestSha256(rawBytes),
        name: BASE_SCOPE_GATE.name,
        workflow: SCOPE_WORKFLOW,
        app: 'github-actions',
        event: 'push',
        classification: 'docs-only',
        gateVerdicts: { testsPassed: 'not-applicable', qaPassed: 'not-applicable' },
        workflowDefinitionSha: WF_DEF_SHA,
        pinKey: ciScopeGatePinKey(BASE_SCOPE_GATE),
      },
    };

    const ciBadChecks: Array<{ label: string; merge: CommitCheck[]; headFail?: boolean }> = [
      {
        label: 'ci: 1 failed + 1 missing',
        merge: [
          {
            name: 'check',
            source: 'check-run',
            status: 'completed',
            conclusion: 'failure',
            headSha: MERGE_224,
            id: 1,
            appSlug: 'github-actions',
            workflowPath: HEAVY_WORKFLOW,
            event: 'push',
          },
        ],
      },
      {
        label: 'ci: 1 cancelled + 1 missing',
        merge: [
          {
            name: 'check',
            source: 'check-run',
            status: 'completed',
            conclusion: 'cancelled',
            headSha: MERGE_224,
            id: 2,
            appSlug: 'github-actions',
            workflowPath: HEAVY_WORKFLOW,
            event: 'push',
          },
        ],
      },
      {
        label: 'ci: 1 pending (unknown app/workflow) + 1 missing',
        merge: [
          {
            name: 'check',
            source: 'check-run',
            status: 'in_progress',
            conclusion: null,
            headSha: MERGE_224,
            id: 3,
          },
        ],
      },
      {
        label: 'ci: unreadable PR head checks',
        merge: [],
        headFail: true,
      },
    ];

    for (const c of ciBadChecks) {
      const ciRes = await resolveCiEvidenceAtom(224, roots, {
        context: makeContext(task, ['testsPassed', 'qaPassed']),
        projectContext: twoRequiredContext,
        resolvePr: async () => validPr,
        fetchChecks: async (sha) => {
          if (sha === HEAD_224 && c.headFail) {
            return { ok: false, reason: 'gh api head checks failed' };
          }
          return { ok: true, checks: sha === MERGE_224 ? c.merge : [] };
        },
        treeOf: (sha) => (sha === MERGE_224 || sha === HEAD_224 ? '1'.repeat(40) : null),
        firstParentOf: () => BASE_SHA,
        isAncestor: () => true,
        onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
        scopeManifestDeps: validScopeDeps,
      });
      expect(ciRes.ok, `ci: case "${c.label}" must NEVER become N/A`).toBe(false);
    }
  });

  it('keys PR cache on every evidence.ciScopeGate pin field and re-verifies in both pr: and ci: when any pin changes (AC4)', async () => {
    const roots = { storeRoot: root, executionRoot: root };
    const manifest224 = makeManifest();
    const bytes224 = toBytes(manifest224);
    const manifest226 = makeManifest({
      prNumber: 226,
      event: 'workflow_dispatch',
      headSha: HEAD_226,
      mergeSha: MERGE_226,
      changedPaths: ['docs/design/economy.md'],
      backfill: true,
    });
    const bytes226 = toBytes(manifest226);

    let downloads224 = 0;
    const scopeDeps: ResolveCiScopeManifestDeps = {
      fetchCommitScopeRuns: async (sha) => ({
        ok: true,
        runs:
          sha === MERGE_224
            ? [
                {
                  runId: 224100,
                  checkName: 'CI Scope Gate',
                  appSlug: 'github-actions',
                  appId: 15368,
                  workflowPath: SCOPE_WORKFLOW,
                  event: 'push',
                  headBranch: 'main',
                  defaultBranch: 'main',
                  headSha: MERGE_224,
                  status: 'completed',
                  conclusion: 'success',
                },
              ]
            : [],
      }),
      fetchBackfillRuns: async () => ({
        ok: true,
        runs: [
          {
            runId: 226100,
            checkName: 'CI Scope Gate',
            appSlug: 'github-actions',
            appId: 15368,
            workflowPath: SCOPE_WORKFLOW,
            event: 'workflow_dispatch',
            headBranch: 'main',
            defaultBranch: 'main',
            headSha: '9'.repeat(40),
            status: 'completed',
            conclusion: 'success',
            displayTitle: `CI Scope Backfill PR #226 (${MERGE_226})`,
          },
        ],
      }),
      fetchManifestBytes: async (runId, artifactName) => {
        if (artifactName !== 'ci-scope-manifest') {
          return { ok: false, reason: `artifact "${artifactName}" not found on run ${runId}` };
        }
        if (runId === 224100) {
          downloads224++;
          return { ok: true, rawBytes: bytes224 };
        }
        if (runId === 226100) return { ok: true, rawBytes: bytes226 };
        return { ok: false, reason: `no manifest for run ${runId}` };
      },
      readWorkflowDefinitionSha: () => WF_DEF_SHA,
      readFirstParentSha: () => BASE_SHA,
    };

    const payload224 = makePrPayload({
      prNumber: 224,
      headSha: HEAD_224,
      mergeSha: MERGE_224,
      title: 'docs(T129): architecture',
      body: 'Closes: T129 AC1',
      changedPaths: ['docs/architecture/ohio-extraction.md'],
      rollup: [],
    });
    const payload226 = makePrPayload({
      prNumber: 226,
      headSha: HEAD_226,
      mergeSha: MERGE_226,
      title: 'docs(T179): economy',
      body: 'Closes: T179 AC1',
      changedPaths: ['docs/design/economy.md'],
      rollup: [],
    });

    // Warm caches for both PR #224 (push) and PR #226 (workflow_dispatch backfill).
    const warm224 = await resolvePrEvidenceAtom(224, roots, {
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({ ok: true, payload: payload224 }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: scopeDeps,
    });
    expect(warm224.ok).toBe(true);
    if (!warm224.ok) return;
    expect(downloads224).toBe(1);

    // Same pins => cache hit with zero extra downloads.
    const hit224 = await resolvePrEvidenceAtom(224, roots, {
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => {
        throw new Error('should hit cache when pins are unchanged');
      },
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: scopeDeps,
    });
    expect(hit224.ok && hit224.cacheHit).toBe(true);
    expect(downloads224).toBe(1);

    const warm226 = await resolvePrEvidenceAtom(226, roots, {
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({ ok: true, payload: payload226 }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: scopeDeps,
    });
    expect(warm226.ok).toBe(true);
    if (!warm226.ok) return;

    const task224 = makeTask('T129', ['docs/architecture/ohio-extraction.md']);
    const task226 = makeTask('T179', ['docs/design/economy.md']);

    // Mutate EVERY SINGLE pin field and verify NEITHER pr: NOR ci: reuses the cached N/A!
    const tightenedCases: Array<{
      label: string;
      prNumber: number;
      payload: Record<string, unknown>;
      task: Task;
      stalePr: typeof warm224;
      nextContext: Record<string, unknown>;
    }> = [
      {
        label: 'changed name',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({ ...BASE_SCOPE_GATE, name: 'Strict Scope Gate' }),
      },
      {
        label: 'changed app slug',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({ ...BASE_SCOPE_GATE, app: 'strict-trusted-app' }),
      },
      {
        label: 'changed app numeric id (mismatch)',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({ ...BASE_SCOPE_GATE, app: 999999 }),
      },
      {
        label: 'changed workflow',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({
          ...BASE_SCOPE_GATE,
          workflow: '.github/workflows/strict-scope.yml',
        }),
      },
      {
        label: 'changed artifact',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({ ...BASE_SCOPE_GATE, artifact: 'strict-scope-manifest' }),
      },
      {
        label: 'tightened codeRoots covering docs/architecture/',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({
          ...BASE_SCOPE_GATE,
          codeRoots: ['src/', 'docs/architecture/'],
        }),
      },
      {
        label: 'tightened allowBackfill=false on cached backfill PR #226',
        prNumber: 226,
        payload: payload226,
        task: task226,
        stalePr: warm226,
        nextContext: makeRobloxContext({ ...BASE_SCOPE_GATE, allowBackfill: false }),
      },
      {
        label: 'removed ciScopeGate completely',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext(null),
      },
      {
        label: 'malformed ciScopeGate (missing app)',
        prNumber: 224,
        payload: payload224,
        task: task224,
        stalePr: warm224,
        nextContext: makeRobloxContext({ name: 'CI Scope Gate', workflow: SCOPE_WORKFLOW }),
      },
    ];

    for (const tc of tightenedCases) {
      // 1. pr: MUST miss cache, re-verify under tightened pins, and refuse!
      let prFetched = false;
      const prRes = await resolvePrEvidenceAtom(tc.prNumber, roots, {
        projectContext: tc.nextContext,
        fetchGhPrPayload: async () => {
          prFetched = true;
          return { ok: true, payload: tc.payload };
        },
        fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
        scopeManifestDeps: scopeDeps,
      });
      expect(prRes.ok, `pr: "${tc.label}" must refuse stale cached N/A`).toBe(false);
      if (tc.label !== 'malformed ciScopeGate (missing app)') {
        expect(prFetched, `pr: "${tc.label}" must miss cache and re-fetch`).toBe(true);
      }

      // 2. ci: MUST NOT reuse stale N/A even when an injected resolvePr returns the old pre-change scopeManifest!
      const ciRes = await resolveCiEvidenceAtom(tc.prNumber, roots, {
        context: makeContext(tc.task, ['testsPassed', 'qaPassed']),
        projectContext: tc.nextContext,
        resolvePr: async () => tc.stalePr,
        fetchChecks: async () => ({ ok: true, checks: [] }),
        treeOf: () => null,
        firstParentOf: () => BASE_SHA,
        isAncestor: () => false,
        onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
        scopeManifestDeps: scopeDeps,
      });
      expect(ciRes.ok, `ci: "${tc.label}" must refuse stale N/A`).toBe(false);
    }
  });

  it('preserves code-root Markdown and workflow-edit rules even with a forged not-applicable manifest (AC4)', async () => {
    const roots = { storeRoot: root, executionRoot: root };

    // Code-root Markdown under packages/
    const pkgMd = ['packages/core/templates/CLEO-INJECTION.md'];
    const pkgRes = await resolvePrEvidenceAtom(224, roots, {
      bypassCache: true,
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({
        ok: true,
        payload: makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: 'docs(T131): edit runtime template',
          body: 'Closes: T131 AC1',
          changedPaths: pkgMd,
          rollup: [],
        }),
      }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: {
        fetchCommitScopeRuns: async () => ({
          ok: true,
          runs: [
            {
              runId: 31,
              checkName: 'CI Scope Gate',
              appSlug: 'github-actions',
              workflowPath: SCOPE_WORKFLOW,
              event: 'push',
              headSha: MERGE_224,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
        fetchManifestBytes: async () => ({
          ok: true,
          rawBytes: toBytes(makeManifest({ changedPaths: pkgMd })),
        }),
        readWorkflowDefinitionSha: () => WF_DEF_SHA,
        readFirstParentSha: () => BASE_SHA,
      },
    });
    expect(pkgRes.ok).toBe(false);
    expect(!pkgRes.ok && pkgRes.reason).toMatch(/protected code\/workflow root/i);

    // Workflow edit with only a pull_request scope run is refused (push-only preserved).
    const wfPaths = ['.github/workflows/ci.yml'];
    const wfRes = await resolvePrEvidenceAtom(224, roots, {
      bypassCache: true,
      projectContext: ROBLOX_CONTEXT,
      fetchGhPrPayload: async () => ({
        ok: true,
        payload: makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: 'ci(T132): edit workflow',
          body: 'Closes: T132 AC1',
          changedPaths: wfPaths,
          rollup: [],
        }),
      }),
      fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
      scopeManifestDeps: {
        fetchCommitScopeRuns: async (sha) => ({
          ok: true,
          runs:
            sha === HEAD_224
              ? [
                  {
                    runId: 32,
                    checkName: 'CI Scope Gate',
                    appSlug: 'github-actions',
                    workflowPath: SCOPE_WORKFLOW,
                    event: 'pull_request',
                    headSha: HEAD_224,
                    status: 'completed',
                    conclusion: 'success',
                  },
                ]
              : [],
        }),
        fetchBackfillRuns: async () => ({ ok: true, runs: [] }),
        fetchManifestBytes: async () => ({
          ok: true,
          rawBytes: toBytes(
            makeManifest({ event: 'pull_request', mergeSha: null, changedPaths: wfPaths }),
          ),
        }),
        readWorkflowDefinitionSha: () => WF_DEF_SHA,
        readFirstParentSha: () => BASE_SHA,
      },
    });
    expect(wfRes.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Real end-to-end merge-close sweep (defaultMergeCloseDeps — zero faked
// record/complete/verifyScopeNotApplicable/reviewVerdicts)
// ---------------------------------------------------------------------------

interface FakeGhFixture {
  readonly repo: string;
  readonly mergedPrs: readonly MergedPrRecord[];
  readonly prPayloads: Record<string, Record<string, unknown>>;
  readonly checkRunsBySha: Record<string, Array<Record<string, unknown>>>;
  readonly workflowRunsBySha: Record<string, Array<Record<string, unknown>>>;
  readonly backfillRuns: Array<Record<string, unknown>>;
  readonly artifactsByRunId: Record<string, { artifact: string; content: string }>;
  /** What `gh run list --commit` answers. */
  readonly ciRunsBySha?: Record<string, Array<Record<string, unknown>>>;
  readonly checkSuitesById?: Record<string, Record<string, unknown>>;
}

/**
 * Install a minimal `gh` executable shim in a throwaway directory so the REAL
 * `defaultMergeCloseDeps` (recordTaskDone, taskComplete, verifyScopeNotApplicable,
 * reviewVerdicts, pr-evidence, ci-evidence, ci-scope-manifest) execute end-to-end
 * against deterministic GitHub API responses without touching the network.
 */
function installGhShim(fixture: FakeGhFixture): { binDir: string; fixturePath: string } {
  const binDir = mkdtempSync(join(tmpdir(), 'cleo-gh-shim-'));
  const fixturePath = join(binDir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf-8');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf-8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, 'calls.log'), JSON.stringify(args) + '\\n');

if (args[0] === '--version') {
  console.log('gh version 2.60.0-test');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log('Logged in to github.com');
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'view') {
  console.log(JSON.stringify({ nameWithOwner: fixture.repo, defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'list') {
  console.log('[]');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'comment') {
  console.log('https://github.com/' + fixture.repo + '/pull/' + args[2] + '#issuecomment-1');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  const stateIdx = args.indexOf('--state');
  const state = stateIdx >= 0 ? args[stateIdx + 1] : '';
  if (state === 'open') {
    console.log('[]');
    process.exit(0);
  }
  const searchIdx = args.indexOf('--search');
  const search = searchIdx >= 0 ? args[searchIdx + 1] : '';
  const headIdx = args.indexOf('--head');
  const head = headIdx >= 0 ? args[headIdx + 1] : '';
  const rows = fixture.mergedPrs
    .map((p) => {
      const full = fixture.prPayloads[String(p.number)] ?? {};
      return {
        number: p.number,
        title: full.title ?? '',
        body: p.body,
        headRefName: full.headRefName ?? '',
        mergedAt: p.mergedAt,
        headRefOid: p.headRefOid,
        mergeCommit: p.mergeCommitSha ? { oid: p.mergeCommitSha } : null,
        statusCheckRollup: p.statusCheckRollup ?? [],
      };
    })
    .filter((row) => {
      if (head && row.headRefName !== head) return false;
      if (search && !search.startsWith('merged:')) {
        return row.title.includes(search) || row.body.includes(search);
      }
      return true;
    });
  console.log(JSON.stringify(rows));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const num = String(args[2]);
  const payload = fixture.prPayloads[num];
  if (!payload) {
    console.error('Could not resolve to a PullRequest with the number of ' + num);
    process.exit(1);
  }
  console.log(JSON.stringify(payload));
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'list') {
  console.log(JSON.stringify((fixture.ciRunsBySha ?? {})[args[args.indexOf('--commit') + 1]] ?? []));
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'download') {
  const runId = String(args[2]);
  const nIdx = args.indexOf('-n');
  const dIdx = args.indexOf('-D');
  const name = nIdx >= 0 ? args[nIdx + 1] : '';
  const dir = dIdx >= 0 ? args[dIdx + 1] : '.';
  const art = fixture.artifactsByRunId[runId];
  if (!art || art.artifact !== name) {
    console.error('no artifact ' + name + ' for run ' + runId);
    process.exit(1);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ci-scope-manifest.json'), art.content, 'utf-8');
  process.exit(0);
}
if (args[0] === 'api') {
  const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
  const jqIdx = args.indexOf('--jq');
  const jq = jqIdx >= 0 ? args[jqIdx + 1] : '';
  const checkRunsMatch = /commits\\/([0-9a-f]{40})\\/check-runs/i.exec(endpoint);
  if (checkRunsMatch) {
    const sha = checkRunsMatch[1];
    const runs = fixture.checkRunsBySha[sha] ?? [];
    if (jq.includes('.check_runs[]')) {
      for (const r of runs) {
        console.log(JSON.stringify({
          name: r.name,
          status: r.status,
          conclusion: r.conclusion,
          started_at: r.started_at ?? null,
          completed_at: r.completed_at ?? null,
          details_url: r.details_url ?? null,
          check_suite_id: r.check_suite && typeof r.check_suite.id === 'number' ? r.check_suite.id : null,
          workflow_name: r.workflow_name ?? null,
        }));
      }
      process.exit(0);
    }
    console.log(JSON.stringify({ total_count: runs.length, check_runs: runs }));
    process.exit(0);
  }
  const actionsRunsMatch = /actions\\/runs\\?head_sha=([0-9a-f]{40})/i.exec(endpoint);
  if (actionsRunsMatch) {
    const sha = actionsRunsMatch[1];
    const runs = fixture.workflowRunsBySha[sha] ?? [];
    if (jq.includes('.workflow_runs[]')) {
      for (const w of runs) {
        console.log(JSON.stringify({
          id: w.id,
          name: w.name,
          check_suite_id: w.check_suite_id ?? null,
          status: w.status ?? null,
          conclusion: w.conclusion ?? null,
          run_started_at: w.run_started_at ?? null,
          updated_at: w.updated_at ?? null,
        }));
      }
      process.exit(0);
    }
    console.log(JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
    process.exit(0);
  }
  const checkSuiteMatch = /check-suites\\/(\\d+)/i.exec(endpoint);
  if (checkSuiteMatch) {
    const suite = (fixture.checkSuitesById ?? {})[checkSuiteMatch[1]] ?? {};
    console.log(JSON.stringify(suite));
    process.exit(0);
  }
  if (endpoint.includes('event=workflow_dispatch')) {
    console.log(JSON.stringify({ total_count: fixture.backfillRuns.length, workflow_runs: fixture.backfillRuns }));
    process.exit(0);
  }
  console.log('{}');
  process.exit(0);
}
console.error('Unhandled gh args: ' + JSON.stringify(args));
process.exit(1);
`;
  writeFileSync(join(binDir, 'gh'), script, { mode: 0o755 });
  return { binDir, fixturePath };
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: process.env['HOME'] ?? tmpdir(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com',
    },
  }).trim();
}

describe('real end-to-end merge-close sweep on faithful hub T129/PR#224 and T179/PR#226 reproduction (AC2, AC3, AC4, AC5)', () => {
  let env: TestDbEnv;
  let root: string;
  let origPath: string | undefined;
  let origSessionId: string | undefined;
  let origOwnerOverride: string | undefined;
  let origSweepCleanup: string | undefined;
  let origPrRequired: string | undefined;
  let origCleoDir: string | undefined;
  let shimBins: string[] = [];

  beforeEach(async () => {
    origPath = process.env['PATH'];
    origSessionId = process.env['CLEO_SESSION_ID'];
    origOwnerOverride = process.env['CLEO_OWNER_OVERRIDE'];
    origSweepCleanup = process.env['CLEO_MERGE_SWEEP_CLEANUP'];
    origPrRequired = process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    origCleoDir = process.env['CLEO_DIR'];
    delete process.env['CLEO_SESSION_ID'];
    delete process.env['CLEO_OWNER_OVERRIDE'];
    delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    process.env['CLEO_MERGE_SWEEP_CLEANUP'] = '0';
    shimBins = [];

    env = await createTestDb();
    root = env.tempDir;
    process.env['CLEO_DIR'] = env.cleoDir;
  });

  afterEach(async () => {
    for (const bin of shimBins) rmSync(bin, { recursive: true, force: true });
    if (origPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = origPath;
    if (origSessionId === undefined) delete process.env['CLEO_SESSION_ID'];
    else process.env['CLEO_SESSION_ID'] = origSessionId;
    if (origOwnerOverride === undefined) delete process.env['CLEO_OWNER_OVERRIDE'];
    else process.env['CLEO_OWNER_OVERRIDE'] = origOwnerOverride;
    if (origSweepCleanup === undefined) delete process.env['CLEO_MERGE_SWEEP_CLEANUP'];
    else process.env['CLEO_MERGE_SWEEP_CLEANUP'] = origSweepCleanup;
    if (origPrRequired === undefined) delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    else process.env['CLEO_PR_REQUIRED_WORKFLOWS'] = origPrRequired;
    if (origCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = origCleoDir;
    resetDbState();
    await env.cleanup();
  });

  function initHubGitRepo(): {
    wfDefSha: string;
    pr224: { base: string; head: string; merge: string };
    pr226: { base: string; head: string; merge: string };
    pr227: { base: string; head: string; merge: string };
    pr228: { base: string; head: string; merge: string };
    mainHead: string;
  } {
    git(root, ['init', '-b', 'main']);
    git(root, ['remote', 'add', 'origin', 'https://github.com/kryptobaseddev/ohio-extraction.git']);
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '.cleo/\n');
    writeFileSync(join(root, 'README.md'), '# ohio-extraction\n');
    writeFileSync(
      join(root, SCOPE_WORKFLOW),
      'name: CI Scope Gate\non:\n  pull_request:\n  push:\n  workflow_dispatch:\n',
    );
    git(root, ['add', '.gitignore', 'README.md', SCOPE_WORKFLOW]);
    git(root, ['commit', '-m', 'chore: initial scope gate workflow']);
    const wfDefSha = git(root, ['rev-parse', `HEAD:${SCOPE_WORKFLOW}`]);

    const landDocsPr = (branch: string, filePath: string, prNum: number) => {
      const base = git(root, ['rev-parse', 'HEAD']);
      git(root, ['checkout', '-b', branch]);
      mkdirSync(join(root, filePath, '..'), { recursive: true });
      writeFileSync(join(root, filePath), `# Doc for PR #${prNum}\n`);
      git(root, ['add', filePath]);
      git(root, ['commit', '-m', `docs: add ${filePath}`]);
      const head = git(root, ['rev-parse', 'HEAD']);
      git(root, ['checkout', 'main']);
      git(root, ['merge', '--no-ff', branch, '-m', `Merge pull request #${prNum} from ${branch}`]);
      const merge = git(root, ['rev-parse', 'HEAD']);
      return { base, head, merge };
    };

    const pr224 = landDocsPr('docs/pr-224', 'docs/architecture/ohio-extraction.md', 224);
    const pr226 = landDocsPr('docs/pr-226', 'docs/design/economy.md', 226);
    const pr227 = landDocsPr('docs/pr-227', 'docs/unverified.md', 227);
    const pr228 = landDocsPr('docs/pr-228', 'docs/failed-check.md', 228);
    const mainHead = git(root, ['rev-parse', 'HEAD']);
    git(root, ['update-ref', 'refs/remotes/origin/main', mainHead]);
    git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    return { wfDefSha, pr224, pr226, pr227, pr228, mainHead };
  }

  async function seedDocsTaskAndVerdict(opts: {
    title: string;
    docPath: string;
    prNumber: number;
    headSha: string;
  }): Promise<string> {
    const acText = `Publish ${opts.docPath}`;
    const added = await addTask(
      {
        title: opts.title,
        description: `Docs deliverable at ${opts.docPath}`,
        labels: ['docs'],
        files: [opts.docPath],
        acceptance: [acText],
        forceDuplicate: true,
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    const taskId = added.task.id;
    const acRows = await env.accessor.getAcRows(taskId);
    const acRow = acRows[0];
    const verdict: ReviewVerdict = {
      id: `verdict-${taskId}-${opts.prNumber}`,
      taskId,
      ac: 'AC1',
      acId: acRow?.id ?? `ac-${taskId}-1`,
      acTextSha256: acTextSha256(acRow?.text ?? acText),
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      verdict: 'met',
      reason: 'Independent non-author review verified documentation accuracy.',
      reviewer: { sessionId: 'ses-independent-reviewer', agentId: 'independent-reviewer' },
      authors: { sessionIds: ['ses-author'], agentIds: ['author-agent'] },
      packetSha256: '1'.repeat(64),
      createdAt: '2026-12-19T11:30:00Z',
    };
    await env.accessor.appendLog({
      action: REVIEW_VERDICT_ACTION,
      taskId,
      actor: 'independent-reviewer',
      sessionId: 'ses-independent-reviewer',
      timestamp: verdict.createdAt,
      details: verdict,
    });
    return taskId;
  }

  it('closes T129 (PR #224) and T179 (PR #226 backfill) through the REAL sweep (defaultMergeCloseDeps record + complete) persisting identical scopeManifest on pr: and ci:, while refusing missing-scope #227 and failed+missing #228', async () => {
    const repo = initHubGitRepo();

    // Configure real project-context.json (2 required checks so #228 exercises 1 failed + 1 missing!)
    // and real config.json requiring all 3 gates (implemented, testsPassed, qaPassed) so BOTH
    // pr: AND ci: are derived, validated, persisted to SQLite, and revalidated on completion!
    const projectContext = makeRobloxContext({ ...BASE_SCOPE_GATE }, [
      { name: 'check', app: 'github-actions', workflow: HEAVY_WORKFLOW },
      { name: 'lint', app: 'github-actions', workflow: HEAVY_WORKFLOW },
    ]);
    writeFileSync(join(env.cleoDir, 'project-context.json'), JSON.stringify(projectContext));
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.11.0',
        verification: {
          enabled: true,
          requiredGates: ['implemented', 'testsPassed', 'qaPassed'],
          requiredGatesByKind: {
            code: ['implemented', 'testsPassed', 'qaPassed'],
            documentation: ['implemented', 'testsPassed', 'qaPassed'],
            research: ['implemented'],
          },
        },
        lifecycle: { mode: 'advisory' },
        enforcement: { acceptance: { mode: 'warn' } },
        session: { autoStart: false, multiSession: false },
      }),
    );

    const t129 = await seedDocsTaskAndVerdict({
      title: 'Document ohio-extraction architecture (T129 repro)',
      docPath: 'docs/architecture/ohio-extraction.md',
      prNumber: 224,
      headSha: repo.pr224.head,
    });
    const t179 = await seedDocsTaskAndVerdict({
      title: 'Document economy progression (T179 repro)',
      docPath: 'docs/design/economy.md',
      prNumber: 226,
      headSha: repo.pr226.head,
    });
    const tControl = await seedDocsTaskAndVerdict({
      title: 'Unverified docs PR without scope gate',
      docPath: 'docs/unverified.md',
      prNumber: 227,
      headSha: repo.pr227.head,
    });
    const tFailedPlusMissing = await seedDocsTaskAndVerdict({
      title: 'Docs PR with one failed and one missing required check',
      docPath: 'docs/failed-check.md',
      prNumber: 228,
      headSha: repo.pr228.head,
    });

    const manifest224 = makeManifest({
      prNumber: 224,
      event: 'push',
      baseSha: repo.pr224.base,
      headSha: repo.pr224.head,
      mergeSha: repo.pr224.merge,
      workflowDefinitionSha: repo.wfDefSha,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
    });
    const bytes224 = toBytes(manifest224);
    const sha224 = computeScopeManifestSha256(bytes224);

    const manifest226 = makeManifest({
      prNumber: 226,
      event: 'workflow_dispatch',
      baseSha: repo.pr226.base,
      headSha: repo.pr226.head,
      mergeSha: repo.pr226.merge,
      workflowDefinitionSha: repo.wfDefSha,
      changedPaths: ['docs/design/economy.md'],
      backfill: true,
    });
    const bytes226 = toBytes(manifest226);
    const sha226 = computeScopeManifestSha256(bytes226);

    const manifest228 = makeManifest({
      prNumber: 228,
      event: 'push',
      baseSha: repo.pr228.base,
      headSha: repo.pr228.head,
      mergeSha: repo.pr228.merge,
      workflowDefinitionSha: repo.wfDefSha,
      changedPaths: ['docs/failed-check.md'],
    });
    const bytes228 = toBytes(manifest228);

    const mergedPrs: MergedPrRecord[] = [
      {
        number: 224,
        body: `Closes: ${t129} AC1`,
        mergedAt: '2030-01-01T12:00:00Z',
        headRefOid: repo.pr224.head,
        mergeCommitSha: repo.pr224.merge,
        statusCheckRollup: [], // Zero heavy CI runs!
      },
      {
        number: 226,
        body: `Closes: ${t179} AC1`,
        mergedAt: '2030-01-01T12:05:00Z',
        headRefOid: repo.pr226.head,
        mergeCommitSha: repo.pr226.merge,
        statusCheckRollup: [], // Pre-scope-gate merged PR — zero check runs!
      },
      {
        number: 227,
        body: `Closes: ${tControl} AC1`,
        mergedAt: '2030-01-01T12:10:00Z',
        headRefOid: repo.pr227.head,
        mergeCommitSha: repo.pr227.merge,
        statusCheckRollup: [],
      },
      {
        number: 228,
        body: `Closes: ${tFailedPlusMissing} AC1`,
        mergedAt: '2030-01-01T12:15:00Z',
        headRefOid: repo.pr228.head,
        mergeCommitSha: repo.pr228.merge,
        // 1 FAILED required check (`check`) + 1 MISSING required check (`lint`):
        // MUST stay refused even though PR #228 also has a valid docs-only scope manifest!
        statusCheckRollup: [
          { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
        ],
      },
    ];

    const { binDir } = installGhShim({
      repo: 'kryptobaseddev/ohio-extraction',
      mergedPrs,
      prPayloads: {
        '224': makePrPayload({
          prNumber: 224,
          headSha: repo.pr224.head,
          mergeSha: repo.pr224.merge,
          title: `docs(${t129}): architecture`,
          body: `Closes: ${t129} AC1`,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          rollup: [],
        }),
        '226': makePrPayload({
          prNumber: 226,
          headSha: repo.pr226.head,
          mergeSha: repo.pr226.merge,
          title: `docs(${t179}): economy`,
          body: `Closes: ${t179} AC1`,
          changedPaths: ['docs/design/economy.md'],
          rollup: [],
        }),
        '227': makePrPayload({
          prNumber: 227,
          headSha: repo.pr227.head,
          mergeSha: repo.pr227.merge,
          title: `docs(${tControl}): unverified`,
          body: `Closes: ${tControl} AC1`,
          changedPaths: ['docs/unverified.md'],
          rollup: [],
        }),
        '228': makePrPayload({
          prNumber: 228,
          headSha: repo.pr228.head,
          mergeSha: repo.pr228.merge,
          title: `docs(${tFailedPlusMissing}): failed check`,
          body: `Closes: ${tFailedPlusMissing} AC1`,
          changedPaths: ['docs/failed-check.md'],
          rollup: [
            { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        }),
      },
      checkRunsBySha: {
        [repo.pr224.merge]: [
          {
            id: 9001,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr224.merge,
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 50224 },
          },
        ],
        [repo.pr226.merge]: [],
        [repo.pr227.merge]: [],
        [repo.pr228.merge]: [
          {
            id: 9002,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr228.merge,
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 50228 },
          },
          {
            id: 9003,
            name: 'check',
            status: 'completed',
            conclusion: 'failure',
            head_sha: repo.pr228.merge,
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 50229 },
          },
        ],
      },
      workflowRunsBySha: {
        [repo.pr224.merge]: [
          {
            id: 224001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr224.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 50224,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
        [repo.pr226.merge]: [],
        [repo.pr227.merge]: [],
        [repo.pr228.merge]: [
          {
            id: 228001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr228.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 50228,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
      },
      backfillRuns: [
        {
          id: 226001,
          name: 'CI Scope Gate',
          path: SCOPE_WORKFLOW,
          event: 'workflow_dispatch',
          head_branch: 'main',
          head_sha: repo.mainHead,
          status: 'completed',
          conclusion: 'success',
          run_attempt: 1,
          display_title: `CI Scope Backfill PR #226 (${repo.pr226.merge})`,
          repository: { default_branch: 'main' },
        },
      ],
      artifactsByRunId: {
        '224001': { artifact: 'ci-scope-manifest', content: bytes224.toString('utf-8') },
        '226001': { artifact: 'ci-scope-manifest', content: bytes226.toString('utf-8') },
        '228001': { artifact: 'ci-scope-manifest', content: bytes228.toString('utf-8') },
      },
    });
    shimBins.push(binDir);
    process.env['PATH'] = `${binDir}:${origPath ?? '/usr/bin:/bin'}`;

    // Drive the REAL sweep end-to-end with defaultMergeCloseDeps — NO faked record or complete!
    const result = await sweepMergedClosures(root, { force: true }, defaultMergeCloseDeps);

    expect(result.skippedReason).toBeUndefined();
    expect(result.closed, JSON.stringify(result.prs, null, 2)).toEqual(
      expect.arrayContaining([t129, t179]),
    );
    expect(result.closed).not.toContain(tControl);
    expect(result.closed).not.toContain(tFailedPlusMissing);

    expect(result.refused).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: tControl, prNumber: 227 }),
        expect.objectContaining({ taskId: tFailedPlusMissing, prNumber: 228 }),
      ]),
    );

    // Inspect REAL persisted SQLite task records and evidence atoms!
    const saved129 = await env.accessor.loadSingleTask(t129);
    const saved179 = await env.accessor.loadSingleTask(t179);
    const savedControl = await env.accessor.loadSingleTask(tControl);
    const savedFailed = await env.accessor.loadSingleTask(tFailedPlusMissing);

    expect(saved129?.status).toBe('done');
    expect(saved179?.status).toBe('done');
    expect(savedControl?.status).not.toBe('done');
    expect(savedFailed?.status).not.toBe('done');

    // Verify all 3 gates passed and BOTH pr: and ci: persisted the exact same scopeManifest!
    expect(saved129?.verification?.gates).toMatchObject({
      implemented: true,
      testsPassed: true,
      qaPassed: true,
    });
    const impl129Pr = saved129?.verification?.evidence?.implemented?.atoms.find(
      (a) => a.kind === 'pr',
    );
    const test129Ci = saved129?.verification?.evidence?.testsPassed?.atoms.find(
      (a) => a.kind === 'ci',
    );
    const qa129Ci = saved129?.verification?.evidence?.qaPassed?.atoms.find((a) => a.kind === 'ci');
    expect(impl129Pr?.kind === 'pr' && impl129Pr.scopeManifest).toMatchObject({
      runId: 224001,
      manifestSha256: sha224,
      classification: 'docs-only',
      event: 'push',
    });
    expect(test129Ci?.kind === 'ci' && test129Ci.scopeManifest).toEqual(
      impl129Pr?.kind === 'pr' ? impl129Pr.scopeManifest : null,
    );
    expect(qa129Ci?.kind === 'ci' && qa129Ci.scopeManifest).toEqual(
      impl129Pr?.kind === 'pr' ? impl129Pr.scopeManifest : null,
    );

    expect(saved179?.verification?.gates).toMatchObject({
      implemented: true,
      testsPassed: true,
      qaPassed: true,
    });
    const impl179Pr = saved179?.verification?.evidence?.implemented?.atoms.find(
      (a) => a.kind === 'pr',
    );
    const test179Ci = saved179?.verification?.evidence?.testsPassed?.atoms.find(
      (a) => a.kind === 'ci',
    );
    const qa179Ci = saved179?.verification?.evidence?.qaPassed?.atoms.find((a) => a.kind === 'ci');
    expect(impl179Pr?.kind === 'pr' && impl179Pr.scopeManifest).toMatchObject({
      runId: 226001,
      manifestSha256: sha226,
      classification: 'docs-only',
      event: 'workflow_dispatch',
      backfill: true,
    });
    expect(test179Ci?.kind === 'ci' && test179Ci.scopeManifest).toEqual(
      impl179Pr?.kind === 'pr' ? impl179Pr.scopeManifest : null,
    );
    expect(qa179Ci?.kind === 'ci' && qa179Ci.scopeManifest).toEqual(
      impl179Pr?.kind === 'pr' ? impl179Pr.scopeManifest : null,
    );
  }, 60_000);

  /**
   * Land one docs PR per entry of `counts` (#224, then #226), each naming that many tasks.
   * `behind`: main moved on before #224 merged, so its head is not the tree that landed.
   */
  async function landPrsNaming(counts: readonly number[], behind = false) {
    const repo = initHubGitRepo();
    if (behind) {
      const commit = (name: string) => {
        writeFileSync(join(root, name), `# ${name}\n`);
        git(root, ['add', name]);
        git(root, ['commit', '-m', `docs: add ${name}`]);
        return git(root, ['rev-parse', 'HEAD']);
      };
      git(root, ['checkout', '-b', 'docs/late']);
      const head = commit('docs/late.md');
      git(root, ['checkout', 'main']);
      const base = commit('docs/meanwhile.md');
      git(root, ['merge', '--no-ff', 'docs/late', '-m', 'Merge pull request #224']);
      const merge = git(root, ['rev-parse', 'HEAD']);
      git(root, ['update-ref', 'refs/remotes/origin/main', merge]);
      repo.pr224 = { base, head, merge };
    }
    writeFileSync(join(env.cleoDir, 'project-context.json'), JSON.stringify(ROBLOX_CONTEXT));
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        verification: {
          enabled: true,
          requiredGates: ['implemented', 'testsPassed', 'qaPassed'],
          requiredGatesByKind: { documentation: ['implemented', 'testsPassed', 'qaPassed'] },
        },
        lifecycle: { mode: 'advisory' },
        enforcement: { acceptance: { mode: 'warn' } },
        session: { autoStart: false, multiSession: false },
      }),
    );
    const cases = [
      {
        number: 224,
        ...repo.pr224,
        path: behind ? 'docs/late.md' : 'docs/architecture/ohio-extraction.md',
      },
      { number: 226, ...repo.pr226, path: 'docs/design/economy.md' },
    ].flatMap((c, i) => {
      const tasks = counts[i];
      return tasks === undefined ? [] : [{ ...c, tasks }];
    });
    const fixture = {
      repo: 'kryptobaseddev/ohio-extraction',
      mergedPrs: [] as MergedPrRecord[],
      prPayloads: {} as FakeGhFixture['prPayloads'],
      checkRunsBySha: {} as FakeGhFixture['checkRunsBySha'],
      workflowRunsBySha: {} as FakeGhFixture['workflowRunsBySha'],
      backfillRuns: [],
      ciRunsBySha: {} as NonNullable<FakeGhFixture['ciRunsBySha']>,
      artifactsByRunId: {} as FakeGhFixture['artifactsByRunId'],
    };
    const named: string[][] = [];
    for (const { number, base, head, merge, path, tasks } of cases) {
      const ids: string[] = [];
      for (let i = 0; i < tasks; i++)
        ids.push(
          await seedDocsTaskAndVerdict({
            title: `Document part ${i} of #${number}`,
            docPath: path,
            prNumber: number,
            headSha: head,
          }),
        );
      named.push(ids);
      const body = ids.map((id) => `Closes: ${id} AC1`).join('\n');
      const suite = { id: 50000 + number };
      const run = { status: 'completed', conclusion: 'success', head_sha: merge };
      fixture.mergedPrs.push({
        number,
        body,
        mergedAt: '2030-01-01T12:00:00Z',
        headRefOid: head,
        mergeCommitSha: merge,
        statusCheckRollup: [],
      });
      fixture.prPayloads[number] = makePrPayload({
        prNumber: number,
        headSha: head,
        mergeSha: merge,
        title: 'docs: many parts',
        body,
        changedPaths: [path],
      });
      fixture.checkRunsBySha[merge] = [
        {
          ...run,
          id: 9000 + number,
          name: 'CI Scope Gate',
          app: { slug: 'github-actions', id: 15368 },
          check_suite: suite,
        },
      ];
      fixture.workflowRunsBySha[merge] = [
        {
          ...run,
          id: 1000 * number,
          name: 'CI Scope Gate',
          path: SCOPE_WORKFLOW,
          event: 'push',
          head_branch: 'main',
          check_suite_id: suite.id,
          run_attempt: 1,
          repository: { default_branch: 'main' },
        },
      ];
      const manifest = makeManifest({
        prNumber: number,
        baseSha: base,
        headSha: head,
        mergeSha: merge,
        workflowDefinitionSha: repo.wfDefSha,
        changedPaths: [path],
      });
      fixture.artifactsByRunId[1000 * number] = {
        artifact: 'ci-scope-manifest',
        content: toBytes(manifest).toString('utf-8'),
      };
    }
    const { binDir, fixturePath } = installGhShim(fixture);
    shimBins.push(binDir);
    process.env['PATH'] = `${binDir}:${origPath ?? '/usr/bin:/bin'}`;
    const log = join(binDir, 'calls.log');
    /** Sweep one PR; the result and every `gh` call it made. */
    const sweep = async (prNumber: number, deps = defaultMergeCloseDeps) => {
      writeFileSync(fixturePath, JSON.stringify(fixture));
      writeFileSync(log, '');
      const result = await sweepMergedClosures(root, { force: true, prNumbers: [prNumber] }, deps);
      // A sweep that never read the PR closes nothing either: it must not pass for a judged one.
      expect(result.prs.map((pr) => pr.prNumber)).toEqual([prNumber]);
      const calls = readFileSync(log, 'utf-8').trim().split('\n');
      // Each download has a folder of its own, which makes it no new question.
      const questions = calls.map((call) => call.replace(/"-D","[^"]*"/, '"-D"'));
      const repeated = questions.filter((q, i) => questions.indexOf(q) !== i);
      // Which merged PRs name a task is asked for each task; everything else is about the PR.
      const perTask = questions.filter((q) => /"(?:task\/)?T\d+"/.test(q)).length;
      return { result, calls, repeated, perTask, shared: calls.length - perTask };
    };
    /** #224's head is green; the run on its merge commit is still going. */
    const mergeRunGoing = () => {
      const { head, merge } = repo.pr224;
      const listed: Record<string, unknown> = {
        databaseId: 77,
        status: 'in_progress',
        conclusion: null,
      };
      const going: Array<Record<string, unknown>> = [listed];
      const check = (sha: string, id: number, state: Record<string, unknown>) => {
        const run = {
          id,
          name: 'check',
          head_sha: sha,
          app: { slug: 'github-actions', id: 15368 },
          check_suite: { id: id + 1 },
          ...state,
        };
        const workflowRun = {
          id: id + 2,
          name: 'ci',
          path: HEAVY_WORKFLOW,
          event: sha === head ? 'pull_request' : 'push',
          head_branch: sha === head ? 'docs/pr-224' : 'main',
          head_sha: sha,
          check_suite_id: id + 1,
          run_attempt: 1,
          repository: { default_branch: 'main' },
          ...state,
        };
        fixture.checkRunsBySha[sha] = [...(fixture.checkRunsBySha[sha] ?? []), run];
        fixture.workflowRunsBySha[sha] = [...(fixture.workflowRunsBySha[sha] ?? []), workflowRun];
        return [run, workflowRun] as const;
      };
      check(head, 71000, { status: 'completed', conclusion: 'success' });
      const [job, workflowRun] = check(merge, 72000, { status: 'in_progress', conclusion: null });
      going.push(job, workflowRun);
      fixture.ciRunsBySha[merge] = [listed];
      Object.assign(fixture.prPayloads[224] ?? {}, {
        statusCheckRollup: [
          { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      });
      return {
        /** The required check is green; the run it belongs to goes on. */
        finishCheck: () => Object.assign(job, { status: 'completed', conclusion: 'success' }),
        finish: () => {
          for (const run of going)
            Object.assign(run, { status: 'completed', conclusion: 'success' });
        },
      };
    };
    return { repo, named, fixture, fixturePath, sweep, mergeRunGoing };
  }

  it('asks GitHub nothing twice for a PR with 30 tasks, and closes them all (T16533)', async () => {
    const { named, sweep } = await landPrsNaming([1, 30]);
    const one = await sweep(224);
    expect(one.result.closed, JSON.stringify(one.result.prs, null, 2)).toEqual(named[0]);
    const thirty = await sweep(226);
    // The same tasks close with and without the shared answers; only the calls differ.
    expect(thirty.result.closed, JSON.stringify(thirty.result.prs, null, 2)).toEqual(named[1]);
    expect(thirty.repeated).toEqual([]);
    expect(thirty.perTask).toBe(30 * one.perTask);
    // The two PRs themselves differ by one question; the 29 tasks more add none.
    expect(thirty.shared, thirty.calls.join('\n')).toBeLessThanOrEqual(one.shared + 1);
  }, 180_000);

  it('29 tasks that wait for the run of the merge commit share every question about the PR (T16533)', async () => {
    const { named, sweep, mergeRunGoing, fixture } = await landPrsNaming([29], true);
    const run = mergeRunGoing();
    const body = fixture.mergedPrs[0]?.body ?? '';
    const name = (text: string) => {
      Object.assign(fixture.mergedPrs[0] ?? {}, { body: text });
      Object.assign(fixture.prPayloads[224] ?? {}, { body: text });
    };
    name(body.split('\n')[0] ?? '');
    const one = await sweep(224);
    expect(one.result.waiting).toBe(1);
    name(body);
    const going = await sweep(224);
    expect(going.result.closed).toEqual([]);
    expect(going.result.waiting).toBe(29);
    expect(going.result.prs[0]?.outcomes[0]?.reason).toContain('nothing closes until it finishes');
    expect(going.repeated).toEqual([]);
    expect(going.perTask).toBe(29 * one.perTask);
    expect(going.shared, going.calls.join('\n')).toBeLessThanOrEqual(one.shared);
    run.finish();
    const finished = await sweep(224);
    expect(finished.result.closed, JSON.stringify(finished.result.prs, null, 2)).toEqual(named[0]);
  }, 180_000);

  it('a green required check closes the task while another job of its run is still going (T16533)', async () => {
    const { named, sweep, mergeRunGoing } = await landPrsNaming([2], true);
    mergeRunGoing().finishCheck();
    const { result } = await sweep(224);
    expect(result.closed, JSON.stringify(result.prs, null, 2)).toEqual(named[0]);
  }, 60_000);

  it('a head that was tested green on the very tree that landed closes while that run is going (T16533)', async () => {
    const { named, sweep, mergeRunGoing } = await landPrsNaming([2]);
    mergeRunGoing();
    const { result, calls } = await sweep(224);
    expect(result.closed, JSON.stringify(result.prs, null, 2)).toEqual(named[0]);
    expect(calls.filter((c) => c.startsWith('["run","list"'))).toEqual([]);
  }, 60_000);

  it('a required check that turned red two minutes after it was read keeps the next task open (T16533)', async () => {
    const { repo, named, fixture, fixturePath, sweep, mergeRunGoing } = await landPrsNaming(
      [2],
      true,
    );
    // The required check, not the scope gate: that verdict is kept with the merged PR (T15241).
    mergeRunGoing().finish();
    const [first = '', second = ''] = named[0] ?? [];
    const now = Date.now;
    let later = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
    try {
      const { result } = await sweep(224, {
        ...defaultMergeCloseDeps,
        record: async (...args) => {
          const recorded = await defaultMergeCloseDeps.record(...args);
          if (args[1] !== first) return recorded;
          expect(recorded).toEqual({ ok: true });
          const runs = [
            ...(fixture.checkRunsBySha[repo.pr224.merge] ?? []),
            ...(fixture.workflowRunsBySha[repo.pr224.merge] ?? []),
            ...(fixture.ciRunsBySha[repo.pr224.merge] ?? []),
          ];
          for (const run of runs) run['conclusion'] = 'failure';
          writeFileSync(fixturePath, JSON.stringify(fixture));
          later = 121_000;
          return recorded;
        },
      });
      expect(later, 'the evidence was recorded before the check turned red').toBe(121_000);
      // Evidence on the merge commit stands as recorded (T12634); the second task reads it anew.
      expect(result.closed, JSON.stringify(result.prs, null, 2)).toEqual([first]);
      expect((await env.accessor.loadSingleTask(second))?.status).not.toBe('done');
    } finally {
      clock.mockRestore();
    }
  }, 60_000);

  it('preserves merge job workflowName so failed or pending jobs under required "CI" or "CI / Unit Tests" never turn into N/A under default implemented-only docs policy (AC3)', async () => {
    const repo = initHubGitRepo();

    // Configure required workflow "CI" (NOT the job name "Unit Tests") and use
    // the DEFAULT docs verification policy (no requiredGatesByKind override =>
    // documentation tasks default to implemented-only per verification-policy.ts:160).
    const projectContext = makeRobloxContext({ ...BASE_SCOPE_GATE }, [
      { name: 'CI', app: 'github-actions', workflow: HEAVY_WORKFLOW },
    ]);
    writeFileSync(join(env.cleoDir, 'project-context.json'), JSON.stringify(projectContext));
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        version: '2.11.0',
        verification: {
          enabled: true,
          requiredGates: ['implemented', 'testsPassed', 'qaPassed'],
        },
        lifecycle: { mode: 'advisory' },
        enforcement: { acceptance: { mode: 'warn' } },
        session: { autoStart: false, multiSession: false },
      }),
    );

    const tFailedJob = await seedDocsTaskAndVerdict({
      title: 'Docs PR whose merge commit has failed Unit Tests under required CI',
      docPath: 'docs/architecture/ohio-extraction.md',
      prNumber: 224,
      headSha: repo.pr224.head,
    });
    const tPendingJob = await seedDocsTaskAndVerdict({
      title: 'Docs PR whose merge commit has pending Unit Tests under required CI',
      docPath: 'docs/design/economy.md',
      prNumber: 226,
      headSha: repo.pr226.head,
    });
    const tCleanDocs = await seedDocsTaskAndVerdict({
      title: 'Docs PR with no CI run and verified scope gate',
      docPath: 'docs/unverified.md',
      prNumber: 227,
      headSha: repo.pr227.head,
    });
    const tQueuedWorkflow = await seedDocsTaskAndVerdict({
      title: 'Docs PR whose merge commit has queued CI workflow with 0 jobs',
      docPath: 'docs/failed-check.md',
      prNumber: 228,
      headSha: repo.pr228.head,
    });

    const bytes224 = toBytes(
      makeManifest({
        prNumber: 224,
        event: 'push',
        baseSha: repo.pr224.base,
        headSha: repo.pr224.head,
        mergeSha: repo.pr224.merge,
        workflowDefinitionSha: repo.wfDefSha,
        changedPaths: ['docs/architecture/ohio-extraction.md'],
      }),
    );
    const bytes226 = toBytes(
      makeManifest({
        prNumber: 226,
        event: 'push',
        baseSha: repo.pr226.base,
        headSha: repo.pr226.head,
        mergeSha: repo.pr226.merge,
        workflowDefinitionSha: repo.wfDefSha,
        changedPaths: ['docs/design/economy.md'],
      }),
    );
    const bytes227 = toBytes(
      makeManifest({
        prNumber: 227,
        event: 'push',
        baseSha: repo.pr227.base,
        headSha: repo.pr227.head,
        mergeSha: repo.pr227.merge,
        workflowDefinitionSha: repo.wfDefSha,
        changedPaths: ['docs/unverified.md'],
      }),
    );
    const bytes228 = toBytes(
      makeManifest({
        prNumber: 228,
        event: 'push',
        baseSha: repo.pr228.base,
        headSha: repo.pr228.head,
        mergeSha: repo.pr228.merge,
        workflowDefinitionSha: repo.wfDefSha,
        changedPaths: ['docs/failed-check.md'],
      }),
    );

    const mergedPrs: MergedPrRecord[] = [
      {
        number: 224,
        body: `Closes: ${tFailedJob} AC1`,
        mergedAt: '2030-01-01T12:00:00Z',
        headRefOid: repo.pr224.head,
        mergeCommitSha: repo.pr224.merge,
        statusCheckRollup: [],
      },
      {
        number: 226,
        body: `Closes: ${tPendingJob} AC1`,
        mergedAt: '2030-01-01T12:05:00Z',
        headRefOid: repo.pr226.head,
        mergeCommitSha: repo.pr226.merge,
        statusCheckRollup: [],
      },
      {
        number: 227,
        body: `Closes: ${tCleanDocs} AC1`,
        mergedAt: '2030-01-01T12:10:00Z',
        headRefOid: repo.pr227.head,
        mergeCommitSha: repo.pr227.merge,
        statusCheckRollup: [],
      },
      {
        number: 228,
        body: `Closes: ${tQueuedWorkflow} AC1`,
        mergedAt: '2030-01-01T12:15:00Z',
        headRefOid: repo.pr228.head,
        mergeCommitSha: repo.pr228.merge,
        statusCheckRollup: [],
      },
    ];

    const { binDir } = installGhShim({
      repo: 'kryptobaseddev/ohio-extraction',
      mergedPrs,
      prPayloads: {
        '224': makePrPayload({
          prNumber: 224,
          headSha: repo.pr224.head,
          mergeSha: repo.pr224.merge,
          title: `docs(${tFailedJob}): architecture`,
          body: `Closes: ${tFailedJob} AC1`,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          rollup: [],
        }),
        '226': makePrPayload({
          prNumber: 226,
          headSha: repo.pr226.head,
          mergeSha: repo.pr226.merge,
          title: `docs(${tPendingJob}): economy`,
          body: `Closes: ${tPendingJob} AC1`,
          changedPaths: ['docs/design/economy.md'],
          rollup: [],
        }),
        '227': makePrPayload({
          prNumber: 227,
          headSha: repo.pr227.head,
          mergeSha: repo.pr227.merge,
          title: `docs(${tCleanDocs}): clean`,
          body: `Closes: ${tCleanDocs} AC1`,
          changedPaths: ['docs/unverified.md'],
          rollup: [],
        }),
        '228': makePrPayload({
          prNumber: 228,
          headSha: repo.pr228.head,
          mergeSha: repo.pr228.merge,
          title: `docs(${tQueuedWorkflow}): queued`,
          body: `Closes: ${tQueuedWorkflow} AC1`,
          changedPaths: ['docs/failed-check.md'],
          rollup: [],
        }),
      },
      checkRunsBySha: {
        [repo.pr224.merge]: [
          {
            id: 9101,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr224.merge,
            details_url:
              'https://github.com/kryptobaseddev/ohio-extraction/actions/runs/324001/job/9101',
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60224 },
          },
          {
            id: 9102,
            name: 'Unit Tests',
            status: 'completed',
            conclusion: 'failure',
            head_sha: repo.pr224.merge,
            details_url:
              'https://github.com/kryptobaseddev/ohio-extraction/actions/runs/324002/job/9102',
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60224 }, // Same check_suite_id as Scope Gate — details_url disambiguates!
          },
        ],
        [repo.pr226.merge]: [
          {
            id: 9201,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr226.merge,
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60226 },
          },
          {
            id: 9202,
            name: 'Unit Tests',
            status: 'in_progress',
            conclusion: null,
            head_sha: repo.pr226.merge,
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60227 }, // Matched via check_suite_id fallback
          },
        ],
        [repo.pr227.merge]: [
          {
            id: 9301,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr227.merge,
            details_url:
              'https://github.com/kryptobaseddev/ohio-extraction/actions/runs/327001/job/9301',
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60228 },
          },
        ],
        [repo.pr228.merge]: [
          {
            id: 9401,
            name: 'CI Scope Gate',
            status: 'completed',
            conclusion: 'success',
            head_sha: repo.pr228.merge,
            details_url:
              'https://github.com/kryptobaseddev/ohio-extraction/actions/runs/328001/job/9401',
            app: { slug: 'github-actions', id: 15368 },
            check_suite: { id: 60229 },
          },
        ],
      },
      workflowRunsBySha: {
        [repo.pr224.merge]: [
          {
            id: 324001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr224.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 60224,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
          {
            id: 324002,
            name: 'CI',
            path: HEAVY_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr224.merge,
            status: 'completed',
            conclusion: 'failure',
            check_suite_id: 60224,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
        [repo.pr226.merge]: [
          {
            id: 326001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr226.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 60226,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
          {
            id: 326002,
            name: 'CI',
            path: HEAVY_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr226.merge,
            status: 'in_progress',
            conclusion: null,
            check_suite_id: 60227,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
        [repo.pr227.merge]: [
          {
            id: 327001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr227.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 60228,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
        [repo.pr228.merge]: [
          {
            id: 328001,
            name: 'CI Scope Gate',
            path: SCOPE_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr228.merge,
            status: 'completed',
            conclusion: 'success',
            check_suite_id: 60229,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
          {
            id: 328002,
            name: 'CI',
            path: HEAVY_WORKFLOW,
            event: 'push',
            head_branch: 'main',
            head_sha: repo.pr228.merge,
            status: 'queued',
            conclusion: null,
            check_suite_id: 60230,
            run_attempt: 1,
            repository: { default_branch: 'main' },
          },
        ],
      },
      backfillRuns: [],
      artifactsByRunId: {
        '324001': { artifact: 'ci-scope-manifest', content: bytes224.toString('utf-8') },
        '326001': { artifact: 'ci-scope-manifest', content: bytes226.toString('utf-8') },
        '327001': { artifact: 'ci-scope-manifest', content: bytes227.toString('utf-8') },
        '328001': { artifact: 'ci-scope-manifest', content: bytes228.toString('utf-8') },
      },
    });
    shimBins.push(binDir);
    process.env['PATH'] = `${binDir}:${origPath ?? '/usr/bin:/bin'}`;

    // Verify defaultFetchGhCommitCheckRuns directly preserves workflowName on all three shapes.
    const merge224Checks = await defaultFetchGhCommitCheckRuns(repo.pr224.merge, root);
    expect(merge224Checks.ok).toBe(true);
    if (merge224Checks.ok) {
      expect(merge224Checks.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Unit Tests',
            workflowName: 'CI',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
          }),
        ]),
      );
    }
    const merge226Checks = await defaultFetchGhCommitCheckRuns(repo.pr226.merge, root);
    expect(merge226Checks.ok).toBe(true);
    if (merge226Checks.ok) {
      expect(merge226Checks.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Unit Tests',
            workflowName: 'CI',
            status: 'IN_PROGRESS',
            conclusion: null,
          }),
        ]),
      );
    }
    const merge228Checks = await defaultFetchGhCommitCheckRuns(repo.pr228.merge, root);
    expect(merge228Checks.ok).toBe(true);
    if (merge228Checks.ok) {
      expect(merge228Checks.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'CI',
            workflowName: 'CI',
            status: 'QUEUED',
            conclusion: null,
          }),
        ]),
      );
    }

    // Also verify workflow-qualified required name "CI / Unit Tests" refuses both failed and pending!
    const qualifiedContext = makeRobloxContext({ ...BASE_SCOPE_GATE }, [
      { name: 'CI / Unit Tests', app: 'github-actions', workflow: HEAVY_WORKFLOW },
    ]);
    const qualifiedFailed = await resolvePrEvidenceAtom(
      224,
      { storeRoot: root, executionRoot: root },
      { bypassCache: true, projectContext: qualifiedContext },
    );
    expect(qualifiedFailed.ok).toBe(false);
    if (!qualifiedFailed.ok) {
      expect(qualifiedFailed.checksStatus).toContain('failed');
    }
    const qualifiedPending = await resolvePrEvidenceAtom(
      226,
      { storeRoot: root, executionRoot: root },
      { bypassCache: true, projectContext: qualifiedContext },
    );
    expect(qualifiedPending.ok).toBe(false);
    if (!qualifiedPending.ok) {
      expect(qualifiedPending.checksStatus).toContain('pending');
    }

    // Drive the REAL merge-close sweep under the default implemented-only docs policy:
    // ONLY clean docs PR #227 may close; #224 (failed Unit Tests under CI), #226
    // (pending Unit Tests under CI), and #228 (queued 0-job CI workflow) MUST be refused!
    const result = await sweepMergedClosures(root, { force: true }, defaultMergeCloseDeps);

    expect(result.skippedReason).toBeUndefined();
    expect(result.closed).toEqual([tCleanDocs]);
    expect(result.closed).not.toContain(tFailedJob);
    expect(result.closed).not.toContain(tPendingJob);
    expect(result.closed).not.toContain(tQueuedWorkflow);

    expect(result.refused).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: tFailedJob, prNumber: 224 }),
        expect.objectContaining({ taskId: tPendingJob, prNumber: 226 }),
        expect.objectContaining({ taskId: tQueuedWorkflow, prNumber: 228 }),
      ]),
    );

    expect((await env.accessor.loadSingleTask(tCleanDocs))?.status).toBe('done');
    expect((await env.accessor.loadSingleTask(tFailedJob))?.status).not.toBe('done');
    expect((await env.accessor.loadSingleTask(tPendingJob))?.status).not.toBe('done');
    expect((await env.accessor.loadSingleTask(tQueuedWorkflow))?.status).not.toBe('done');
  }, 60_000);
});
