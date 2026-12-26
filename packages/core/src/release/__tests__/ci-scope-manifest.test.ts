/**
 * Unit tests for the signed-by-run CI scope-gate manifest verifier, classifier,
 * config parser, and reusable workflow template (D11295, T15241).
 *
 * Covers:
 * - AC1: app/workflow-pinned always-running scope gate emits a manifest binding
 *   repository, PR, base/head/merge SHAs, workflow definition SHA, changed
 *   paths, selected jobs, gate verdicts, and reasons.
 * - AC3: code and mixed diffs still require declared jobs; missing, failed,
 *   cancelled, pending, unreadable, or classifier-error results never become
 *   `not-applicable`.
 * - AC4: code-root and workflow-edit rules are never weakened.
 * - Historical `workflow_dispatch` backfill verification on the default branch.
 *
 * @task T15241
 * @epic T15238
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CiScopeGateConfig } from '@cleocode/contracts/project-context.js';
import type { CiScopeManifest } from '@cleocode/contracts/release/ci-scope-manifest.js';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ciScopeGatePinKey,
  classifyScopePaths,
  computeScopeManifestSha256,
  defaultFetchBackfillRuns,
  GITHUB_ACTIONS_APP_ID,
  isScopeDocsPath,
  readCiScopeGateDetailed,
  resolveCiScopeManifest,
  type ScopeRunRecord,
  scopeManifestMatchesPin,
  verifyCiScopeManifest,
} from '../ci-scope-manifest.js';

const REPO = 'kryptobaseddev/ohio-extraction';
const WORKFLOW = '.github/workflows/ci-scope-gate.yml';
const BASE_SHA = '1'.repeat(40);
const HEAD_SHA = '2'.repeat(40);
const MERGE_SHA = '3'.repeat(40);
const WF_DEF_SHA = '4'.repeat(40);
const RUN_ID = 987654321;

const PINNED_CONFIG: CiScopeGateConfig = {
  name: 'CI Scope Gate',
  app: 'github-actions',
  workflow: WORKFLOW,
  artifact: 'ci-scope-manifest',
  allowBackfill: true,
};

function makeRun(overrides: Partial<ScopeRunRecord> = {}): ScopeRunRecord {
  return {
    runId: RUN_ID,
    checkName: PINNED_CONFIG.name,
    appSlug: 'github-actions',
    workflowPath: WORKFLOW,
    event: 'push',
    headBranch: 'main',
    defaultBranch: 'main',
    headSha: MERGE_SHA,
    status: 'completed',
    conclusion: 'success',
    attempt: 1,
    ...overrides,
  };
}

function makeManifest(overrides: Partial<CiScopeManifest> = {}): CiScopeManifest {
  return {
    schemaVersion: '1',
    repository: REPO,
    prNumber: 224,
    event: 'push',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    mergeSha: MERGE_SHA,
    workflowPath: WORKFLOW,
    workflowDefinitionSha: WF_DEF_SHA,
    changedPaths: ['docs/architecture/ohio-extraction.md'],
    classification: 'docs-only',
    selectedJobs: [],
    gateVerdicts: {
      implemented: 'required',
      testsPassed: 'not-applicable',
      qaPassed: 'not-applicable',
    },
    reasons: ['All 1 changed path(s) are documentation outside code and workflow roots.'],
    classifierError: null,
    ...overrides,
  };
}

function manifestBytes(manifest: CiScopeManifest): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}

describe('readCiScopeGateDetailed', () => {
  it('returns configured=false when absent', () => {
    expect(readCiScopeGateDetailed(null)).toEqual({ configured: false });
    expect(readCiScopeGateDetailed({ evidence: {} })).toEqual({ configured: false });
  });

  it('parses a fully pinned configuration', () => {
    const res = readCiScopeGateDetailed({
      evidence: {
        ciScopeGate: {
          name: 'CI Scope Gate',
          app: 'github-actions',
          workflow: '.github/workflows/ci-scope-gate.yml',
          codeRoots: ['src'],
        },
      },
    });
    expect(res).toEqual({
      configured: true,
      ok: true,
      config: {
        name: 'CI Scope Gate',
        app: 'github-actions',
        workflow: '.github/workflows/ci-scope-gate.yml',
        artifact: 'ci-scope-manifest',
        codeRoots: ['src/'],
        allowBackfill: true,
      },
    });
  });

  it('fails closed when app or workflow pin is missing or malformed', () => {
    const noApp = readCiScopeGateDetailed({
      evidence: { ciScopeGate: { name: 'CI Scope Gate', workflow: WORKFLOW } },
    });
    expect(noApp.configured && !noApp.ok && noApp.reason).toMatch(/app/);

    const badWf = readCiScopeGateDetailed({
      evidence: {
        ciScopeGate: { name: 'CI Scope Gate', app: 'github-actions', workflow: 'CI' },
      },
    });
    expect(badWf.configured && !badWf.ok && badWf.reason).toMatch(/workflow/);
  });
});

describe('isScopeDocsPath and classifyScopePaths', () => {
  it('treats docs outside code roots as docs-only', () => {
    expect(isScopeDocsPath('docs/design.md')).toBe(true);
    expect(isScopeDocsPath('README.md')).toBe(true);
    const classified = classifyScopePaths(['docs/a.md', 'README.md']);
    expect(classified.classification).toBe('docs-only');
    expect(classified.selectedJobs).toEqual([]);
    expect(classified.gateVerdicts).toEqual({
      implemented: 'required',
      testsPassed: 'not-applicable',
      qaPassed: 'not-applicable',
    });
  });

  it('treats Markdown under protected code/workflow roots and extra codeRoots as code', () => {
    expect(isScopeDocsPath('packages/core/templates/CLEO-INJECTION.md')).toBe(false);
    expect(isScopeDocsPath('crates/cant/README.md')).toBe(false);
    expect(isScopeDocsPath('scripts/README.md')).toBe(false);
    expect(isScopeDocsPath('.github/workflows/ci.yml')).toBe(false);
    expect(isScopeDocsPath('.github/README.md')).toBe(false);
    expect(isScopeDocsPath('src/server/README.md', ['src/'])).toBe(false);

    const mixed = classifyScopePaths(['docs/a.md', 'src/main.luau'], { defaultJobs: ['check'] });
    expect(mixed.classification).toBe('mixed');
    expect(mixed.selectedJobs).toEqual(['check']);
    expect(mixed.gateVerdicts.testsPassed).toBe('required');
    expect(mixed.gateVerdicts.qaPassed).toBe('required');

    const empty = classifyScopePaths([]);
    expect(empty.classification).toBe('unknown');
    expect(empty.gateVerdicts.testsPassed).toBe('unknown');
  });
});

describe('verifyCiScopeManifest', () => {
  it('verifies a pinned docs-only manifest and computes exact runId and manifestSha256 (AC1)', () => {
    const manifest = makeManifest();
    const bytes = manifestBytes(manifest);
    const res = verifyCiScopeManifest(PINNED_CONFIG, makeRun(), bytes, {
      repository: REPO,
      prNumber: 224,
      headSha: HEAD_SHA,
      mergeCommitSha: MERGE_SHA,
      baseSha: BASE_SHA,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
      workflowDefinitionSha: WF_DEF_SHA,
      mainOnly: false,
      isBackfill: false,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.notApplicable).toBe(true);
    expect(res.ref).toEqual({
      runId: RUN_ID,
      manifestSha256: computeScopeManifestSha256(bytes),
      name: PINNED_CONFIG.name,
      workflow: WORKFLOW,
      app: 'github-actions',
      event: 'push',
      classification: 'docs-only',
      gateVerdicts: {
        testsPassed: 'not-applicable',
        qaPassed: 'not-applicable',
      },
      workflowDefinitionSha: WF_DEF_SHA,
      pinKey: ciScopeGatePinKey(PINNED_CONFIG),
    });
    expect(scopeManifestMatchesPin(res.ref, PINNED_CONFIG)).toBe(true);
    expect(scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, name: 'Different Gate' })).toBe(
      false,
    );
    expect(scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, app: 'other-app' })).toBe(false);
    expect(scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, app: 15368 })).toBe(false);
    expect(
      scopeManifestMatchesPin(res.ref, {
        ...PINNED_CONFIG,
        workflow: '.github/workflows/other.yml',
      }),
    ).toBe(false);
    expect(scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, artifact: 'other-artifact' })).toBe(
      false,
    );
    expect(
      scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, codeRoots: ['src/', 'docs/spec/'] }),
    ).toBe(false);
    expect(scopeManifestMatchesPin(res.ref, { ...PINNED_CONFIG, allowBackfill: false })).toBe(
      false,
    );
  });

  it('refuses failed, cancelled, pending, unreadable, and classifier-error results (AC3)', () => {
    const baseExpected = {
      repository: REPO,
      prNumber: 224,
      headSha: HEAD_SHA,
      mergeCommitSha: MERGE_SHA,
      baseSha: BASE_SHA,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
      workflowDefinitionSha: WF_DEF_SHA,
      mainOnly: false,
      isBackfill: false,
    };
    const validBytes = manifestBytes(makeManifest());

    const failed = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ conclusion: 'failure' }),
      validBytes,
      baseExpected,
    );
    expect(failed.ok).toBe(false);
    expect(!failed.ok && failed.status).toBe('failed');

    const cancelled = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ conclusion: 'cancelled' }),
      validBytes,
      baseExpected,
    );
    expect(cancelled.ok).toBe(false);
    expect(!cancelled.ok && cancelled.status).toBe('cancelled');

    const pending = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ status: 'in_progress', conclusion: null }),
      validBytes,
      baseExpected,
    );
    expect(pending.ok).toBe(false);
    expect(!pending.ok && pending.status).toBe('pending');

    const unreadable = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      Buffer.from('{not-json', 'utf-8'),
      baseExpected,
    );
    expect(unreadable.ok).toBe(false);
    expect(!unreadable.ok && unreadable.status).toBe('unreadable');

    const classifierErr = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(
        makeManifest({
          classification: 'unknown',
          gateVerdicts: { implemented: 'unknown', testsPassed: 'unknown', qaPassed: 'unknown' },
          classifierError: 'git diff failed',
        }),
      ),
      baseExpected,
    );
    expect(classifierErr.ok).toBe(false);
    expect(!classifierErr.ok && classifierErr.status).toBe('classifier-error');
  });

  it('refuses untrusted app/workflow and mismatched bindings', () => {
    const baseExpected = {
      repository: REPO,
      prNumber: 224,
      headSha: HEAD_SHA,
      mergeCommitSha: MERGE_SHA,
      baseSha: BASE_SHA,
      changedPaths: ['docs/architecture/ohio-extraction.md'],
      workflowDefinitionSha: WF_DEF_SHA,
      mainOnly: false,
      isBackfill: false,
    };
    const validBytes = manifestBytes(makeManifest());

    const wrongApp = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ appSlug: 'impostor-bot' }),
      validBytes,
      baseExpected,
    );
    expect(!wrongApp.ok && wrongApp.status).toBe('untrusted');

    const wrongWf = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ workflowPath: '.github/workflows/other.yml' }),
      validBytes,
      baseExpected,
    );
    expect(!wrongWf.ok && wrongWf.status).toBe('untrusted');

    const wrongWfDefSha = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(makeManifest({ workflowDefinitionSha: '9'.repeat(40) })),
      baseExpected,
    );
    expect(!wrongWfDefSha.ok && wrongWfDefSha.status).toBe('mismatch');

    const wrongPr = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(makeManifest({ prNumber: 999 })),
      baseExpected,
    );
    expect(!wrongPr.ok && wrongPr.status).toBe('mismatch');

    const wrongPaths = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(makeManifest({ changedPaths: ['docs/other.md'] })),
      baseExpected,
    );
    expect(!wrongPaths.ok && wrongPaths.status).toBe('mismatch');
  });

  it('never weakens code-root or workflow-edit rules even if a manifest claims not-applicable (AC3/AC4)', () => {
    // Code-root Markdown (e.g. packages/core/templates/CLEO-INJECTION.md)
    const codeRootPaths = ['packages/core/templates/CLEO-INJECTION.md'];
    const forgedCodeRoot = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(makeManifest({ changedPaths: codeRootPaths })),
      {
        repository: REPO,
        prNumber: 224,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        baseSha: BASE_SHA,
        changedPaths: codeRootPaths,
        workflowDefinitionSha: WF_DEF_SHA,
        mainOnly: false,
        isBackfill: false,
      },
    );
    expect(!forgedCodeRoot.ok && forgedCodeRoot.status).toBe('policy-violation');

    // Mixed docs + code diff
    const mixedPaths = ['docs/guide.md', 'src/combat.luau'];
    const forgedMixed = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun(),
      manifestBytes(makeManifest({ changedPaths: mixedPaths })),
      {
        repository: REPO,
        prNumber: 224,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        baseSha: BASE_SHA,
        changedPaths: mixedPaths,
        workflowDefinitionSha: WF_DEF_SHA,
        mainOnly: false,
        isBackfill: false,
      },
    );
    expect(!forgedMixed.ok && forgedMixed.status).toBe('policy-violation');

    // Workflow edit rejects pull_request run (keeps push-only trust)
    const wfEditPrRun = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({ event: 'pull_request', headSha: HEAD_SHA }),
      manifestBytes(
        makeManifest({
          event: 'pull_request',
          mergeSha: null,
          changedPaths: ['.github/workflows/ci.yml'],
          classification: 'code',
          selectedJobs: ['check'],
          gateVerdicts: { implemented: 'required', testsPassed: 'required', qaPassed: 'required' },
        }),
      ),
      {
        repository: REPO,
        prNumber: 224,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        changedPaths: ['.github/workflows/ci.yml'],
        workflowDefinitionSha: WF_DEF_SHA,
        mainOnly: true,
        isBackfill: false,
      },
    );
    expect(!wfEditPrRun.ok && wfEditPrRun.status).toBe('untrusted');
  });

  it('accepts a valid default-branch workflow_dispatch backfill and refuses non-default branches', () => {
    const backfillManifest = makeManifest({
      prNumber: 226,
      event: 'workflow_dispatch',
      backfill: true,
    });
    const bytes = manifestBytes(backfillManifest);

    const valid = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({
        event: 'workflow_dispatch',
        headBranch: 'main',
        defaultBranch: 'main',
        headSha: '5'.repeat(40),
      }),
      bytes,
      {
        repository: REPO,
        prNumber: 226,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        baseSha: BASE_SHA,
        changedPaths: ['docs/architecture/ohio-extraction.md'],
        workflowDefinitionSha: WF_DEF_SHA,
        mainOnly: false,
        isBackfill: true,
      },
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.notApplicable).toBe(true);
      expect(valid.ref.backfill).toBe(true);
      expect(valid.ref.event).toBe('workflow_dispatch');
    }

    const fromFeatureBranch = verifyCiScopeManifest(
      PINNED_CONFIG,
      makeRun({
        event: 'workflow_dispatch',
        headBranch: 'feat/evil',
        defaultBranch: 'main',
        headSha: '5'.repeat(40),
      }),
      bytes,
      {
        repository: REPO,
        prNumber: 226,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        baseSha: BASE_SHA,
        changedPaths: ['docs/architecture/ohio-extraction.md'],
        workflowDefinitionSha: WF_DEF_SHA,
        mainOnly: false,
        isBackfill: true,
      },
    );
    expect(!fromFeatureBranch.ok && fromFeatureBranch.status).toBe('untrusted');
  });
});

describe('resolveCiScopeManifest', () => {
  it('fails closed with status=missing when no commit or backfill scope run exists', async () => {
    const res = await resolveCiScopeManifest(
      {
        config: PINNED_CONFIG,
        executionRoot: '/tmp/nonexistent',
        repository: REPO,
        prNumber: 224,
        headSha: HEAD_SHA,
        mergeCommitSha: MERGE_SHA,
        changedPaths: ['docs/a.md'],
        mainOnly: false,
      },
      {
        fetchCommitScopeRuns: async () => ({ ok: true, runs: [] }),
        fetchBackfillRuns: async () => ({ ok: true, runs: [] }),
        readWorkflowDefinitionSha: () => WF_DEF_SHA,
        readFirstParentSha: () => BASE_SHA,
      },
    );
    expect(res.ok).toBe(false);
    expect(!res.ok && res.status).toBe('missing');
  });

  it('carries appId through defaultFetchBackfillRuns so numeric app pins verify on backfill and wrong numeric pins refuse', async () => {
    const tmpRepo = mkdtempSync(join(tmpdir(), 'cleo-backfill-appid-repo-'));
    const binDir = mkdtempSync(join(tmpdir(), 'cleo-backfill-appid-bin-'));
    const origPath = process.env['PATH'];
    try {
      execFileSync('git', ['init', '-q', tmpRepo]);
      execFileSync('git', [
        '-C',
        tmpRepo,
        'remote',
        'add',
        'origin',
        `https://github.com/${REPO}.git`,
      ]);

      const backfillHeadSha = '5'.repeat(40);
      const backfillManifest = makeManifest({
        prNumber: 226,
        event: 'workflow_dispatch',
        backfill: true,
      });
      const bytes = manifestBytes(backfillManifest);

      const workflowRuns = [
        {
          id: 777001,
          name: 'CI Scope Gate',
          path: WORKFLOW,
          event: 'workflow_dispatch',
          head_branch: 'main',
          head_sha: backfillHeadSha,
          status: 'completed',
          conclusion: 'success',
          check_suite_id: 888001,
          run_attempt: 1,
          display_title: `CI Scope Backfill PR #226 (${MERGE_SHA})`,
          repository: { default_branch: 'main' },
        },
      ];

      const ghScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('gh version 2.60.0-test');
  process.exit(0);
}
if (args[0] === 'api') {
  const endpoint = args[1] || '';
  if (endpoint.includes('event=workflow_dispatch')) {
    console.log(JSON.stringify({ total_count: 1, workflow_runs: ${JSON.stringify(workflowRuns)} }));
    process.exit(0);
  }
  if (endpoint.includes('check-suites/888001')) {
    console.log(JSON.stringify({ id: 888001, app: { id: 4242, slug: 'github-actions' } }));
    process.exit(0);
  }
}
process.exit(1);
`;
      writeFileSync(join(binDir, 'gh'), ghScript, { mode: 0o755 });
      process.env['PATH'] = `${binDir}:${origPath ?? '/usr/bin:/bin'}`;

      // 1. Default github.com numeric pin (15368): carries appId=15368 and verifies!
      const numericActionsConfig: CiScopeGateConfig = {
        ...PINNED_CONFIG,
        app: GITHUB_ACTIONS_APP_ID,
      };
      const fetched = await defaultFetchBackfillRuns(numericActionsConfig, tmpRepo);
      expect(fetched.ok).toBe(true);
      if (fetched.ok) {
        expect(fetched.runs.length).toBe(1);
        expect(fetched.runs[0]?.appId).toBe(GITHUB_ACTIONS_APP_ID);
      }

      const resolvedNumeric = await resolveCiScopeManifest(
        {
          config: numericActionsConfig,
          executionRoot: tmpRepo,
          repository: REPO,
          prNumber: 226,
          headSha: HEAD_SHA,
          mergeCommitSha: MERGE_SHA,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          mainOnly: false,
        },
        {
          fetchCommitScopeRuns: async () => ({ ok: true, runs: [] }),
          fetchBackfillRuns: defaultFetchBackfillRuns,
          fetchManifestBytes: async () => ({ ok: true, rawBytes: bytes }),
          readWorkflowDefinitionSha: () => WF_DEF_SHA,
          readFirstParentSha: () => BASE_SHA,
        },
      );
      expect(resolvedNumeric.ok).toBe(true);
      if (resolvedNumeric.ok) {
        expect(resolvedNumeric.notApplicable).toBe(true);
        expect(resolvedNumeric.ref.backfill).toBe(true);
        expect(resolvedNumeric.ref.pinKey).toBe(ciScopeGatePinKey(numericActionsConfig));
      }

      // 2. Non-default (e.g. GHES) numeric app pin resolved from check-suite app.id (4242):
      const ghesConfig: CiScopeGateConfig = { ...PINNED_CONFIG, app: 4242 };
      const resolvedGhes = await resolveCiScopeManifest(
        {
          config: ghesConfig,
          executionRoot: tmpRepo,
          repository: REPO,
          prNumber: 226,
          headSha: HEAD_SHA,
          mergeCommitSha: MERGE_SHA,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          mainOnly: false,
        },
        {
          fetchCommitScopeRuns: async () => ({ ok: true, runs: [] }),
          fetchBackfillRuns: defaultFetchBackfillRuns,
          fetchManifestBytes: async () => ({ ok: true, rawBytes: bytes }),
          readWorkflowDefinitionSha: () => WF_DEF_SHA,
          readFirstParentSha: () => BASE_SHA,
        },
      );
      expect(resolvedGhes.ok).toBe(true);
      if (resolvedGhes.ok) {
        expect(resolvedGhes.notApplicable).toBe(true);
        expect(resolvedGhes.ref.runId).toBe(777001);
      }

      // 3. Unmatched numeric app pin (99999) MUST still refuse as untrusted!
      const wrongNumericConfig: CiScopeGateConfig = { ...PINNED_CONFIG, app: 99999 };
      const refusedNumeric = await resolveCiScopeManifest(
        {
          config: wrongNumericConfig,
          executionRoot: tmpRepo,
          repository: REPO,
          prNumber: 226,
          headSha: HEAD_SHA,
          mergeCommitSha: MERGE_SHA,
          changedPaths: ['docs/architecture/ohio-extraction.md'],
          mainOnly: false,
        },
        {
          fetchCommitScopeRuns: async () => ({ ok: true, runs: [] }),
          fetchBackfillRuns: defaultFetchBackfillRuns,
          fetchManifestBytes: async () => ({ ok: true, rawBytes: bytes }),
          readWorkflowDefinitionSha: () => WF_DEF_SHA,
          readFirstParentSha: () => BASE_SHA,
        },
      );
      expect(refusedNumeric.ok).toBe(false);
      expect(!refusedNumeric.ok && refusedNumeric.status).toBe('untrusted');
    } finally {
      if (origPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = origPath;
      rmSync(tmpRepo, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe('ci-scope-gate.yml.tmpl template contract', () => {
  it('parses as valid YAML, has no top-level paths-ignore, and supports PR, push, and workflow_dispatch backfill', () => {
    const templatePath = join(
      dirname(fileURLToPath(import.meta.url)),
      '../../../templates/github/workflows/ci-scope-gate.yml.tmpl',
    );
    const raw = readFileSync(templatePath, 'utf-8');
    const rendered = raw
      .replaceAll('{{HEAVY_CHECK_NAME}}', 'check')
      .replaceAll('{{TEST_CMD}}', 'scripts/check.sh');
    const doc = parseYaml(rendered) as Record<string, unknown>;
    const on = (doc.on ?? doc['true']) as Record<string, Record<string, unknown>>;
    expect(on).toBeDefined();
    expect(on.pull_request).toBeDefined();
    expect(on.push).toBeDefined();
    expect(on.workflow_dispatch).toBeDefined();
    // Never top-level paths-ignore — that is the root cause T15241 fixes.
    expect(on.pull_request?.['paths-ignore']).toBeUndefined();
    expect(on.push?.['paths-ignore']).toBeUndefined();
    const inputs = on.workflow_dispatch?.inputs as Record<string, unknown>;
    expect(Object.keys(inputs ?? {})).toEqual(
      expect.arrayContaining(['pr_number', 'merge_sha', 'head_sha']),
    );
    expect(rendered).toContain('ci-scope-manifest.json');
    expect(rendered).toContain('workflowDefinitionSha');
    expect(rendered).toContain('not-applicable');
  });
});
