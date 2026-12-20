/**
 * Integration tests for pinned CI scope-gate manifests across `pr:` evidence,
 * `ci:` evidence, and the `merge-close` sweep (D11295, T15241).
 *
 * Covers:
 * - AC2: a docs-only PR whose heavy jobs are not applicable closes its task
 *   through the sweep using the verified scope manifest.
 * - AC3: code and mixed diffs still require their declared jobs; missing,
 *   failed, cancelled, pending, unreadable, or classifier-error results never
 *   become not-applicable.
 * - AC4: pr and ci evidence consume the same scope result and persist its run
 *   id and manifest SHA without weakening existing code-root and workflow-edit
 *   rules.
 * - AC5: faithful reproduction of hub T129 (PR #224) and T179 (PR #226)
 *   closing through the normal sweep without running heavy docs CI and without
 *   an owner override (including historical `workflow_dispatch` backfill).
 *
 * @task T15241
 * @epic T15238
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceValidationContext, ReviewVerdict, Task } from '@cleocode/contracts';
import type { CiScopeManifest } from '@cleocode/contracts/release/ci-scope-manifest.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../../tasks/add.js';
import {
  type MergeCloseDeps,
  type MergedPrRecord,
  sweepMergedClosures,
} from '../../tasks/merge-close.js';
import { type CommitCheck, resolveCiEvidenceAtom } from '../ci-evidence.js';
import {
  computeScopeManifestSha256,
  type ResolveCiScopeManifestDeps,
  type ScopeRunRecord,
} from '../ci-scope-manifest.js';
import { resolvePrEvidenceAtom } from '../pr-evidence.js';

const SCOPE_WORKFLOW = '.github/workflows/ci-scope-gate.yml';
const HEAVY_WORKFLOW = '.github/workflows/ci.yml';
const BASE_SHA = 'a'.repeat(40);
const HEAD_224 = 'b'.repeat(40);
const MERGE_224 = 'c'.repeat(40);
const HEAD_226 = 'd'.repeat(40);
const MERGE_226 = 'e'.repeat(40);
const WF_DEF_SHA = 'f'.repeat(40);

/** Matches `/Users/keatonhoskins/projects/roblox-studio-games/.cleo/project-context.json` + pinned scope gate. */
const ROBLOX_CONTEXT: Record<string, unknown> = {
  schemaVersion: '1.0.0',
  detectedAt: '2026-12-20T00:00:00Z',
  projectTypes: ['unknown'],
  monorepo: false,
  evidence: {
    ciSatisfies: true,
    ciChecks: {
      tests: ['check'],
      qa: ['check'],
      jobs: {
        tests: ['check'],
        qa: ['check'],
      },
    },
    ciScopeGate: {
      name: 'CI Scope Gate',
      app: 'github-actions',
      workflow: SCOPE_WORKFLOW,
      artifact: 'ci-scope-manifest',
      codeRoots: ['src/'],
      allowBackfill: true,
    },
  },
  release: {
    prRequiredWorkflows: [
      {
        name: 'check',
        app: 'github-actions',
        workflow: HEAVY_WORKFLOW,
      },
    ],
  },
};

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
      workflow: SCOPE_WORKFLOW,
      app: 'github-actions',
      event: 'push',
      classification: 'docs-only',
      gateVerdicts: {
        testsPassed: 'not-applicable',
        qaPassed: 'not-applicable',
      },
      workflowDefinitionSha: WF_DEF_SHA,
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

  it('refuses a docs-only PR when a required heavy check actually ran and FAILED (AC3)', async () => {
    const manifest = makeManifest();
    const rawBytes = toBytes(manifest);
    const scopeDeps: ResolveCiScopeManifestDeps = {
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
    const res = await resolvePrEvidenceAtom(
      224,
      { storeRoot: root, executionRoot: root },
      {
        bypassCache: true,
        projectContext: ROBLOX_CONTEXT,
        fetchGhPrPayload: async () => ({
          ok: true,
          payload: makePrPayload({
            prNumber: 224,
            headSha: HEAD_224,
            mergeSha: MERGE_224,
            title: 'docs(T129): docs',
            body: 'Closes: T129 AC1',
            changedPaths: ['docs/architecture/ohio-extraction.md'],
            rollup: [
              { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
            ],
          }),
        }),
        fetchGhCommitCheckRuns: async () => ({
          ok: true,
          checks: [
            { name: 'check', workflowName: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' },
          ],
        }),
        scopeManifestDeps: scopeDeps,
      },
    );
    expect(res.ok).toBe(false);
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

describe('faithful hub T129/PR#224 and T179/PR#226 merge-close sweep reproduction (AC2, AC5)', () => {
  let env: TestDbEnv;
  let root: string;

  beforeEach(async () => {
    env = await createTestDb();
    root = env.tempDir;
    process.env['CLEO_DIR'] = env.cleoDir;
    writeFileSync(join(env.cleoDir, 'project-context.json'), JSON.stringify(ROBLOX_CONTEXT));
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  async function seedDocsTask(title: string, docPath: string): Promise<string> {
    const added = await addTask(
      {
        title,
        description: `Docs deliverable at ${docPath}`,
        labels: ['docs'],
        files: [docPath],
        acceptance: [`Publish ${docPath}`],
        forceDuplicate: true,
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    return added.task.id;
  }

  function metVerdict(taskId: string, prNumber: number, headSha: string): ReviewVerdict {
    return {
      id: `verdict-${taskId}-${prNumber}`,
      taskId,
      ac: 'AC1',
      acId: `ac-${taskId}-1`,
      prNumber,
      headSha,
      verdict: 'met',
      reason: 'Reviewed docs accuracy',
      reviewer: { sessionId: 'ses-reviewer', agentId: 'independent-reviewer' },
      authors: { sessionIds: ['ses-author'], agentIds: ['author-agent'] },
      packetSha256: '1'.repeat(64),
      createdAt: '2026-12-19T11:30:00Z',
    };
  }

  it('closes T129 (new docs-only PR #224) and T179 (historical workflow_dispatch backfill PR #226) through normal sweep without heavy docs CI or owner override, while keeping missing-scope PR #227 refused', async () => {
    const t129 = await seedDocsTask(
      'Document ohio-extraction architecture (T129 repro)',
      'docs/architecture/ohio-extraction.md',
    );
    const t179 = await seedDocsTask(
      'Document economy progression (T179 repro)',
      'docs/design/economy.md',
    );
    const tControl = await seedDocsTask(
      'Unverified docs PR without scope gate',
      'docs/unverified.md',
    );

    const head227 = '7'.repeat(40);
    const merge227 = '8'.repeat(40);

    const manifest224 = makeManifest({
      prNumber: 224,
      event: 'push',
      headSha: HEAD_224,
      mergeSha: MERGE_224,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
    });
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

    const scopeDeps: ResolveCiScopeManifestDeps = {
      fetchCommitScopeRuns: async (sha) => ({
        ok: true,
        runs:
          sha === MERGE_224
            ? [
                {
                  runId: 224001,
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
      fetchBackfillRuns: async () => ({
        ok: true,
        runs: [
          {
            runId: 226001,
            checkName: 'CI Scope Gate',
            appSlug: 'github-actions',
            workflowPath: SCOPE_WORKFLOW,
            event: 'workflow_dispatch',
            headBranch: 'main',
            defaultBranch: 'main',
            headSha: '9'.repeat(40),
            status: 'completed',
            conclusion: 'success',
            displayTitle: `CI Scope Backfill PR #226 (${MERGE_226})`,
          } satisfies ScopeRunRecord,
        ],
      }),
      fetchManifestBytes: async (runId) => {
        if (runId === 224001) return { ok: true, rawBytes: bytes224 };
        if (runId === 226001) return { ok: true, rawBytes: bytes226 };
        return { ok: false, reason: `no manifest for run ${runId}` };
      },
      readWorkflowDefinitionSha: () => WF_DEF_SHA,
      readFirstParentSha: () => BASE_SHA,
    };

    const payloads = new Map<number, Record<string, unknown>>([
      [
        224,
        makePrPayload({
          prNumber: 224,
          headSha: HEAD_224,
          mergeSha: MERGE_224,
          title: `docs(${t129}): architecture`,
          body: `Closes: ${t129} AC1`,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          rollup: [], // Heavy `check` never ran!
        }),
      ],
      [
        226,
        makePrPayload({
          prNumber: 226,
          headSha: HEAD_226,
          mergeSha: MERGE_226,
          title: `docs(${t179}): economy`,
          body: `Closes: ${t179} AC1`,
          changedPaths: ['docs/design/economy.md'],
          rollup: [], // Merged pre-scope-gate — zero checks on PR head or merge commit!
        }),
      ],
      [
        227,
        makePrPayload({
          prNumber: 227,
          headSha: head227,
          mergeSha: merge227,
          title: `docs(${tControl}): unverified`,
          body: `Closes: ${tControl} AC1`,
          changedPaths: ['docs/unverified.md'],
          rollup: [],
        }),
      ],
    ]);

    const mergedPrs: MergedPrRecord[] = [
      {
        number: 224,
        body: `Closes: ${t129} AC1`,
        mergedAt: '2030-01-01T12:00:00Z',
        headRefOid: HEAD_224,
        mergeCommitSha: MERGE_224,
        statusCheckRollup: [],
      },
      {
        number: 226,
        body: `Closes: ${t179} AC1`,
        mergedAt: '2030-01-01T12:05:00Z',
        headRefOid: HEAD_226,
        mergeCommitSha: MERGE_226,
        statusCheckRollup: [],
      },
      {
        number: 227,
        body: `Closes: ${tControl} AC1`,
        mergedAt: '2030-01-01T12:10:00Z',
        headRefOid: head227,
        mergeCommitSha: merge227,
        statusCheckRollup: [],
      },
    ];

    // Track recorded evidence per task to prove both pr: and ci: persist identical scopeManifest!
    const recordedEvidence = new Map<
      string,
      { prRunId?: number; prSha?: string; ciRunId?: number; ciSha?: string; backfill?: boolean }
    >();

    const deps: MergeCloseDeps = {
      ghAvailable: async () => true,
      requiredChecks: async () => ['check'],
      listMergedPrs: async () => mergedPrs,
      viewPr: async (_r, num) => mergedPrs.find((p) => p.number === num) ?? null,
      listOpenPrs: async () => [],
      listLabelledIssues: async () => [],
      closeIssue: async () => true,
      comment: async () => true,
      getStatus: async () => null,
      setStatus: async () => true,
      repoTargets: async () => ({
        gh: 'kryptobaseddev/ohio-extraction',
        store: 'kryptobaseddev/ohio-extraction',
      }),
      mergeCiRun: async () => null,
      canRerun: () => false,
      rerunRun: async () => false,
      reviewVerdicts: async (_storeRoot, taskId, prNumber, headSha) => [
        metVerdict(taskId, prNumber, headSha ?? ''),
      ],
      verifyScopeNotApplicable: async (storeRoot, execRoot, pr, dryRun) => {
        const res = await resolvePrEvidenceAtom(
          pr.number,
          { storeRoot, executionRoot: execRoot },
          {
            projectContext: ROBLOX_CONTEXT,
            readOnly: dryRun,
            fetchGhPrPayload: async (n) => {
              const payload = payloads.get(n);
              return payload ? { ok: true, payload } : { ok: false, reason: 'not found' };
            },
            fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
            scopeManifestDeps: scopeDeps,
          },
        );
        if (!res.ok || !res.scopeManifest) return null;
        return res.scopeManifest;
      },
      record: async (storeRoot, taskId, prNumber) => {
        const task = await env.accessor.loadSingleTask(taskId);
        if (!task) return { ok: false, reason: 'task missing' };
        const prRes = await resolvePrEvidenceAtom(
          prNumber,
          { storeRoot, executionRoot: root },
          {
            projectContext: ROBLOX_CONTEXT,
            fetchGhPrPayload: async (n) => {
              const payload = payloads.get(n);
              return payload ? { ok: true, payload } : { ok: false, reason: 'not found' };
            },
            fetchGhCommitCheckRuns: async () => ({ ok: true, checks: [] }),
            scopeManifestDeps: scopeDeps,
          },
        );
        if (!prRes.ok) return { ok: false, reason: prRes.reason };
        const ciRes = await resolveCiEvidenceAtom(
          prNumber,
          { storeRoot, executionRoot: root },
          {
            context: makeContext(task, ['testsPassed', 'qaPassed']),
            projectContext: ROBLOX_CONTEXT,
            resolvePr: async () => prRes,
            fetchChecks: async () => ({ ok: true, checks: [] }),
            treeOf: () => null,
            firstParentOf: () => BASE_SHA,
            isAncestor: () => false,
            onDefaultBranch: () => ({ ref: 'origin/main', landed: true }),
            scopeManifestDeps: scopeDeps,
          },
        );
        if (!ciRes.ok) return { ok: false, reason: ciRes.reason };
        recordedEvidence.set(taskId, {
          prRunId: prRes.scopeManifest?.runId,
          prSha: prRes.scopeManifest?.manifestSha256,
          ciRunId: ciRes.atom.scopeManifest?.runId,
          ciSha: ciRes.atom.scopeManifest?.manifestSha256,
          backfill: ciRes.atom.scopeManifest?.backfill,
        });
        return { ok: true };
      },
      complete: async (_storeRoot, taskId) => {
        const task = await env.accessor.loadSingleTask(taskId);
        if (!task) return { ok: false, reason: 'task missing' };
        await env.accessor.upsertSingleTask({
          ...task,
          status: 'done',
          pipelineStage: 'contribution',
        });
        return { ok: true };
      },
    };

    const result = await sweepMergedClosures(root, { force: true }, deps);

    expect(result.skippedReason).toBeUndefined();
    // T129 (PR #224) and T179 (PR #226) both closed through normal sweep with zero heavy CI & zero overrides!
    expect(result.closed, JSON.stringify(result.prs, null, 2)).toEqual(
      expect.arrayContaining([t129, t179]),
    );
    expect(result.closed).not.toContain(tControl);

    // Control PR #227 (missing scope gate & missing heavy checks) stays refused fail-closed!
    expect(result.refused).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: tControl, prNumber: 227 })]),
    );

    // Verify task store state and persisted shared runId + manifestSha256 on both pr: and ci:
    expect((await env.accessor.loadSingleTask(t129))?.status).toBe('done');
    expect((await env.accessor.loadSingleTask(t179))?.status).toBe('done');
    expect((await env.accessor.loadSingleTask(tControl))?.status).not.toBe('done');

    const ev129 = recordedEvidence.get(t129);
    expect(ev129).toEqual({
      prRunId: 224001,
      prSha: computeScopeManifestSha256(bytes224),
      ciRunId: 224001,
      ciSha: computeScopeManifestSha256(bytes224),
      backfill: undefined,
    });

    const ev179 = recordedEvidence.get(t179);
    expect(ev179).toEqual({
      prRunId: 226001,
      prSha: computeScopeManifestSha256(bytes226),
      ciRunId: 226001,
      ciSha: computeScopeManifestSha256(bytes226),
      backfill: true,
    });
  });
});
