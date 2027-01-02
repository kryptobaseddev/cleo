/**
 * Merge closes tasks (T14101): a merged PR with green CI on its exact head
 * closes the tasks its body names; red CI, an unmapped criterion or no named
 * task closes nothing and says why; a rerun records nothing twice.
 *
 * The task store, its criteria and the audit rows are real; `gh` and the
 * record/complete path are injected, so no test reaches the network.
 *
 * @task T14101
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AcceptanceGate,
  AcceptanceGateResult,
  EvidenceAtom,
  GhPrViewPayload,
  LifecycleEnforcementMode,
  MergeSweepReclaimedLock,
  MergeSweepResult,
  ReviewVerdict,
  Session,
  TaskVerification,
  WorktreeDependentsScan,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { execQuerySync } from '@cleocode/paths';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProjectInfoAtDirectorySync, worktreeScope } from '../../project-scope.js';
import {
  CURRENT_HEAD_STAND_IN_OPEN,
  defaultFlakeFixProof,
  evaluateMergeCommitChecks,
} from '../../release/ci-evidence.js';
import { getActiveSessionInfo } from '../../sessions/session-enforcement.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { createOperationExecutionContext } from '../../store/background-ops.js';
import { withLockSync } from '../../store/lock.js';
import { resetDbState } from '../../store/sqlite.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { addTask } from '../add.js';
import { recordClosureWaiver } from '../closure-waiver.js';
import { createTaskCommandContext } from '../command-context.js';
import { completeTaskStrict } from '../complete.js';
import { deriveTaskEvidence } from '../done-plan.js';
import { composeGateEvidence } from '../evidence.js';
import { previewTaskGates } from '../gate-preview.js';
import { type GateCacheEntry, gateInputsHash } from '../gate-result-cache.js';
import {
  captureGateInputs,
  mergedGateVerifyCommand,
  revalidateTaskGateResults,
  runGates,
  runTaskGates,
} from '../gate-runner.js';
import {
  acquireHeartbeatLock,
  acquireMergeSweepLock,
  claimMergeRefresh,
  claimMergeSweep,
  defaultMergeCloseDeps,
  formatMergeReceipt,
  ghEnv,
  holdMergeRefresh,
  judgeMergedPr,
  lockHolds,
  looseMergeDirectives,
  MERGE_CLOSE_AUDIT_ACTION,
  MERGE_CLOSE_REFRESH_LOG,
  MERGE_LIFECYCLE_AUDIT_ACTION,
  MERGE_REFRESH_START_GRACE_MS,
  MERGE_SWEEP_INTERVAL_MS,
  MERGE_SWEEP_LOCK_STALE_MS,
  MERGE_SWEEP_MAX_PAGES,
  MERGE_SWEEP_MAX_RUN_MS,
  MERGE_SWEEP_PR_LIMIT,
  MERGE_WAITING_MAX_AGE_MS,
  type MergeCloseDeps,
  type MergedPrRecord,
  mergeSweepChildEnv,
  mergeSweepSpawnAllowed,
  parseMergeDirectives,
  refreshMergeCloseStatus,
  rewriteMergeDirectives,
  stealStaleLock,
  sweepMergedClosures,
  sweepRegisteredProjects,
} from '../merge-close.js';
import { reqAdd } from '../req.js';
import { localReviewBlocker, REVIEW_VERDICT_ACTION } from '../review-verdict.js';
import { proveTypedGatesByCi, readTestResultsArtifacts } from '../typed-gate-ci.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

let env: TestDbEnv;
const HOUR = 60 * 60_000;
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  process.env['CLEO_DIR'] = env.cleoDir;
});

afterEach(async () => {
  delete process.env['CLEO_DIR'];
  resetDbState();
  await env.cleanup();
});

const green: GhPrViewPayload['statusCheckRollup'] = [
  { name: 'CI', workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' },
];
const red: GhPrViewPayload['statusCheckRollup'] = [
  { name: 'CI', workflowName: 'CI', conclusion: 'FAILURE', status: 'COMPLETED' },
];

function pr(
  number: number,
  body: string,
  rollup = green,
  mergedAt = '2026-10-28T10:00:00Z',
): MergedPrRecord {
  return {
    number,
    body,
    mergedAt,
    headRefOid: `head${number}`.padEnd(40, '0'),
    mergeCommitSha: `merge${number}`.padEnd(40, '0'),
    statusCheckRollup: rollup,
  };
}

async function seedTask(acceptance: string[]): Promise<string> {
  const result = await addTask(
    {
      title: `merge-close fixture ${acceptance.length}`,
      description: 'seeded fixture for the merge sweep',
      // Fixtures are alike on purpose; BRAIN's near-duplicate refusal is not under test.
      forceDuplicate: true,
      acceptance,
      skipContainmentInvariant: true,
    },
    root,
    env.accessor,
  );
  return result.task.id;
}

describe('merge-tree typed-gate cache (T14596)', () => {
  it.each([
    'probe.test.ts',
    'app/[id]/page.test.tsx',
    'app/**/*.test.tsx',
  ])('captures a literal package-manager test argument %s and preserves glob filters', async (argument) => {
    const id = await seedTask(['targeted gate']);
    const gate: AcceptanceGate = {
      kind: 'test',
      command: 'pnpm',
      args: ['exec', 'vitest', 'run', argument],
      expect: 'exit0',
      description: 'targeted test',
    };
    if (!argument.includes('*')) {
      mkdirSync(dirname(join(root, argument)), { recursive: true });
      writeFileSync(join(root, argument), 'export {};\n');
    }
    const execution = createOperationExecutionContext(
      {
        projectId: readProjectInfoAtDirectorySync(root, join(root, '.cleo')).projectId,
        projectRoot: root,
        actor: 'test',
        operation: 'check.gate.verify',
        idempotencyKey: 'test-input',
      },
      { budgetMs: 30_000 },
    );
    try {
      const captured = await captureGateInputs(
        (await env.accessor.loadSingleTask(id))!,
        gate,
        execution,
      );
      expect(captured.inputs.artifacts.map((artifact) => artifact.path)).toEqual(
        argument.includes('*') ? [] : [join(root, argument)],
      );
    } finally {
      execution.close();
    }
  });

  it('explicitly migrates a stored package-manager pass with the older input inventory', async () => {
    const id = await seedTask(['targeted gate']);
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'app/[id]/page.test.tsx'],
        expect: 'exit0',
        req: 'MIGRATE-1',
        description: 'targeted route test',
      },
      env.accessor,
    );
    mkdirSync(join(root, 'app/[id]'), { recursive: true });
    writeFileSync(join(root, 'app/[id]/page.test.tsx'), 'export {};\n');
    const task = (await env.accessor.loadSingleTask(id))!;
    const rows = await env.accessor.getAcRows(id);
    const execution = createOperationExecutionContext(
      {
        projectId: readProjectInfoAtDirectorySync(root, join(root, '.cleo')).projectId,
        projectRoot: root,
        actor: 'test',
        operation: 'check.gate.verify',
        idempotencyKey: 'migration',
      },
      { budgetMs: 30_000 },
    );
    try {
      // Capture the canonical binding without launching pnpm; model a pre-inventory receipt.
      const [captured] = await runTaskGates(task, rows, { execution, cache: 'only' });
      expect(captured?.binding?.artifacts).toHaveLength(1);
      const [observation] = await runGates(
        [
          {
            kind: 'test',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            expect: 'exit0',
            description: 'receipt observation',
          },
        ],
        { execution },
      );
      const current: AcceptanceGateResult = {
        ...observation!,
        index: captured!.index,
        req: captured!.req,
        binding: captured!.binding,
      };
      await expect(
        revalidateTaskGateResults(task, rows, [current], { execution }),
      ).resolves.toBeUndefined();
      const older: AcceptanceGateResult = {
        ...current,
        binding: { ...current.binding!, artifacts: [] },
      };
      await expect(
        revalidateTaskGateResults(task, rows, [older], { execution }),
      ).rejects.toMatchObject({
        message:
          'Typed requirement MIGRATE-1 input inventory predates test-file capture; re-run verification to migrate the stored pass',
        fix: createTaskCommandContext(root, root).cleo(
          `cleo verify ${id} --gate testsPassed --evidence 'tool:test' --run-typed`,
        ),
      });
    } finally {
      execution.close();
    }
  });

  it.each([
    'plan-error',
    'record-error',
    'complete-error',
    'plan-blocker',
  ])('preserves the complete rerun command through the default %s adapter', async (path) => {
    const id = await seedTask(['merged code ships']);
    const command = `cleo_gate_checkout=$(mktemp -d) && git -C '${root}' worktree add --detach "$cleo_gate_checkout" '${'a'.repeat(40)}' && cd "$cleo_gate_checkout" && cleo verify ${id} --run`;
    const reason = `typed pass missing Run \`${command}\`.`;
    try {
      if (path === 'plan-error') {
        const module = await import('../done-plan.js');
        vi.spyOn(module, 'planTaskDone').mockResolvedValueOnce(
          engineError('E_EVIDENCE_STALE', 'typed pass missing', { fix: command }),
        );
      } else if (path === 'record-error') {
        const module = await import('../done-record.js');
        vi.spyOn(module, 'recordTaskDone').mockResolvedValueOnce(
          engineError('E_EVIDENCE_STALE', 'typed pass missing', { fix: command }),
        );
      } else if (path === 'complete-error') {
        const module = await import('../complete.js');
        vi.spyOn(module, 'taskComplete').mockResolvedValueOnce(
          engineError('E_EVIDENCE_STALE', 'typed pass missing', { fix: command }),
        );
      } else {
        const module = await import('../done-plan.js');
        const plan = await deriveTaskEvidence(id, { projectRoot: root });
        plan.blockers = [
          {
            code: 'typed-gate-not-run',
            message: 'typed pass missing',
            next: { command, why: 'cache a pass' },
          },
        ];
        vi.spyOn(module, 'planTaskDone').mockResolvedValueOnce(engineSuccess(plan));
      }
      expect(
        path === 'complete-error'
          ? await defaultMergeCloseDeps.complete(root, id, 96)
          : await defaultMergeCloseDeps.record(root, id, 96, ['AC1'], path !== 'record-error'),
      ).toEqual({ ok: false, reason });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    'merge',
    'bracket-merge',
    'pr-head',
    'equivalent-tip',
    'different-tree-tip',
    'older-head',
    'dirty',
    'writes-source',
    'stored-dirty',
    'stored-older-head',
    'stored-no-tree-hash',
    'legacy-schema',
    'tampered-task',
    'tampered-merge',
    'tampered-tree',
    'changed-input',
    'tampered',
    'no-input-merge',
    'no-input-changed',
    'stale-stored',
    'legacy-empty-input',
    'legacy-changed-input',
    'missing-input-merge',
    'missing-input-changed',
  ])('after main advances, judges the %s pass against the merge inputs', async (source) => {
    git(root, 'init', '-q', '-b', 'main');
    writeFileSync(join(root, '.gitignore'), '.cleo/\n.cleo-home/\ngate-checkout/\n');
    writeFileSync(join(root, 'check.mjs'), 'process.exit(0);\n');
    writeFileSync(join(root, 'source.txt'), 'base source\n');
    if (source === 'bracket-merge') {
      mkdirSync(join(root, 'app/[id]'), { recursive: true });
      writeFileSync(join(root, 'app/[id]/page.test.mjs'), 'process.exit(0);\n');
      git(root, 'add', 'app/[id]/page.test.mjs');
    }
    git(root, 'add', '.gitignore', 'check.mjs', 'source.txt');
    git(root, 'commit', '-qm', 'base');
    const id = await seedTask(['merged code ships']);
    const noInputs = source.startsWith('no-input-') || source.startsWith('missing-input-');
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: process.execPath,
        args: noInputs
          ? [
              '-e',
              'process.exit(0)',
              ...(source.startsWith('missing-input-') ? ['missing.test.mjs'] : []),
            ]
          : [source === 'bracket-merge' ? 'app/[id]/page.test.mjs' : 'check.mjs'],
        expect: 'exit0',
        req: 'MERGE-1',
        description: 'merged inputs pass',
      },
      env.accessor,
    );
    const checkout = join(root, 'gate-checkout');
    git(root, 'worktree', 'add', '-qb', `task/${id}`, checkout);
    writeFileSync(
      join(checkout, 'check.mjs'),
      source === 'writes-source'
        ? "import { writeFileSync } from 'node:fs'; writeFileSync('source.txt', 'dirty during gate');\n"
        : 'process.exitCode = 0;\n',
    );
    git(checkout, 'commit', '-qam', 'gate implementation');
    const head = git(checkout, 'rev-parse', 'HEAD');
    if (source.endsWith('older-head')) {
      writeFileSync(join(root, 'source.txt'), 'changed source, same gate file\n');
      git(root, 'commit', '-qam', 'change source before merge');
    }
    git(root, 'merge', '--no-ff', '-qm', 'merge gate', `task/${id}`);
    const merge = git(root, 'rev-parse', 'HEAD');
    writeFileSync(join(root, 'unrelated.txt'), 'later main commit\n');
    git(root, 'add', 'unrelated.txt');
    git(root, 'commit', '-qm', 'advance main');
    const tip = git(root, 'rev-parse', 'HEAD');
    git(
      checkout,
      'switch',
      '-q',
      '--detach',
      source === 'pr-head' || source.endsWith('older-head')
        ? head
        : source === 'different-tree-tip'
          ? tip
          : merge,
    );
    if (source === 'equivalent-tip') git(checkout, 'commit', '--allow-empty', '-qm', 'same tree');
    if (source.endsWith('dirty')) writeFileSync(join(checkout, 'source.txt'), 'dirty source\n');
    const verifiedHead = git(checkout, 'rev-parse', 'HEAD');
    const verifiedTree = git(checkout, 'rev-parse', 'HEAD^{tree}');
    if (
      source === 'changed-input' ||
      source === 'no-input-changed' ||
      source === 'legacy-changed-input' ||
      source === 'missing-input-changed'
    ) {
      writeFileSync(join(checkout, 'check.mjs'), 'process.exitCode = 0; // different input\n');
      git(checkout, 'commit', '-qam', 'different gate input');
    }
    const projectId = readProjectInfoAtDirectorySync(root, join(root, '.cleo')).projectId;
    const execute = () =>
      createOperationExecutionContext(
        {
          projectId,
          projectRoot: root,
          actor: 'test',
          operation: 'check.gate.verify',
          idempotencyKey: 'merge-gate',
        },
        { budgetMs: 30_000 },
      );
    let task = (await env.accessor.loadSingleTask(id))!;
    const rows = await env.accessor.getAcRows(id);
    vi.stubEnv('CLEO_EVIDENCE_GIT_ROOT', checkout);
    try {
      if (source === 'legacy-empty-input' || source === 'legacy-changed-input') {
        const gate = task.acceptance![1]!;
        if (typeof gate === 'string') throw new Error('expected the fixture gate');
        const execution = execute();
        try {
          const { inputs } = await captureGateInputs(task, gate, execution);
          const [legacy] = await runGates([gate], {
            execution,
            taskId: id,
            cache: 'refresh',
            cacheInputsHash: gateInputsHash(inputs.invocation, []),
            cacheInputs: { ...inputs, artifacts: [] },
          });
          expect(legacy?.result).toBe('pass');
        } finally {
          execution.close();
        }
      } else {
        expect((await previewTaskGates(root, { taskId: id })).passed).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    if (source.startsWith('tampered') || source === 'legacy-schema') {
      const dir = join(root, '.cleo', 'cache', 'evidence');
      const path = join(dir, readdirSync(dir).find((name) => name.startsWith('gate-'))!);
      const entry = JSON.parse(readFileSync(path, 'utf-8')) as GateCacheEntry;
      if (source === 'tampered-task') entry.taskId = `${id}-other`;
      else if (source === 'tampered-merge') entry.mergeSha = merge;
      else if (source === 'tampered-tree') entry.treeHash = '0'.repeat(40);
      else if (source === 'legacy-schema') Reflect.set(entry, 'schemaVersion', 2);
      else entry.result.durationMs += 1;
      writeFileSync(path, JSON.stringify(entry));
    }
    // Main's live bytes no longer match the merge: the merge tree remains the authority.
    writeFileSync(join(root, 'check.mjs'), 'process.exit(1);\n');
    if (source === 'bracket-merge') rmSync(join(root, 'app/[id]/page.test.mjs'));
    git(root, 'commit', '-qam', 'later input change');
    const merged = { ...pr(96, `Closes: ${id} AC1,AC2`), headRefOid: head, mergeCommitSha: merge };
    const { deps } = fakeDeps([merged]);
    let results: AcceptanceGateResult[] = [];
    let stored: AcceptanceGateResult[] | undefined;
    if (source === 'stale-stored' || source.startsWith('stored-')) {
      vi.stubEnv('CLEO_EVIDENCE_GIT_ROOT', checkout);
      const execution = execute();
      try {
        const old = await runTaskGates(task, rows, { execution, cache: 'only' });
        expect(old[0]?.result).toBe('pass');
        if (source === 'stale-stored') old[0]!.binding!.tree!.inputsHash = '0'.repeat(64);
        else {
          if (source === 'stored-no-tree-hash') {
            delete old[0]!.binding!.tree!.treeHash;
            rmSync(join(root, '.cleo/cache/evidence'), { recursive: true });
          }
          stored = old;
        }
        const verification: TaskVerification = {
          passed: false,
          round: 1,
          gates: {},
          lastAgent: null,
          lastUpdated: null,
          failureLog: [],
          gateResults: old,
        };
        await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
        task = (await env.accessor.loadSingleTask(id))!;
      } finally {
        execution.close();
        vi.unstubAllEnvs();
      }
    }
    // T14628: the checkout is gone before the sweep; a pass binds to the tree, not its path.
    git(root, 'worktree', 'remove', '--force', checkout);
    expect(existsSync(checkout)).toBe(false);
    const sweep = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        record: async () => {
          if (stored) {
            const execution = execute();
            try {
              await expect(
                revalidateTaskGateResults(task, rows, stored, { execution }),
              ).rejects.toThrow(
                source === 'stored-no-tree-hash'
                  ? 'no recorded tree hash'
                  : 'inputs do not match merge commit',
              );
              // A stored pass must not become portable just because its named test still matches.
              const retried = await runTaskGates(task, rows, {
                execution,
                cache: 'only',
                priorResults: stored,
              });
              expect(retried[0]?.result).toBe('error');
            } finally {
              execution.close();
            }
          }
          const plan = await deriveTaskEvidence(id, {
            projectRoot: root,
            cwd: root,
            deps: {
              listMergedPrs: async () => ({ ok: true, prs: [] }),
              listMergedPrHeads: async () => [],
              listTaskDocs: async () => [],
              listTaskDecisions: async () => [],
              listPrsForCommit: async () => [],
              findPrByHead: async () => null,
              defaultBranch: () => 'main',
            },
          });
          if (source === 'stale-stored') {
            expect(plan.typedGates[0]?.status).toBe('cached');
            expect(plan.typedGates[0]?.reason).toBeUndefined();
          }
          const missing = plan.blockers.find((blocker) => blocker.code === 'typed-gate-not-run');
          if (missing)
            return { ok: false, reason: `${missing.message} Run \`${missing.next.command}\`.` };
          const execution = execute();
          try {
            results = await runTaskGates(task, rows, { execution, cache: 'only' });
            expect(results[0]).toMatchObject({
              result: 'pass',
              source: 'cache',
              binding: {
                tree: {
                  headSha: verifiedHead,
                  treeHash: verifiedTree,
                  clean: true,
                  mergeSha: merge,
                },
              },
            });
            return { ok: true };
          } finally {
            execution.close();
          }
        },
        complete: async (...args) => {
          const execution = execute();
          try {
            await revalidateTaskGateResults(task, rows, results, { execution });
          } finally {
            execution.close();
          }
          return deps.complete(...args);
        },
      },
    );
    if (
      source === 'changed-input' ||
      source.startsWith('tampered') ||
      source === 'legacy-schema' ||
      source.endsWith('dirty') ||
      source === 'writes-source' ||
      source === 'stored-no-tree-hash' ||
      source.endsWith('older-head') ||
      source === 'different-tree-tip' ||
      source === 'no-input-changed' ||
      source === 'legacy-changed-input' ||
      source === 'missing-input-changed'
    ) {
      expect(sweep.closed).toEqual([]);
      // The command's shell behaviour is proven in merged-gate-checkout-deps.test.ts.
      const command = mergedGateVerifyCommand(id, root, root, merge, 'MERGE-1');
      expect(waitingOn(sweep).split(' Run `').at(-1)).toBe(`${command}\`.`);
      if (source === 'legacy-schema')
        expect(waitingOn(sweep)).toContain('re-run verification to migrate');
      expect((await env.accessor.loadSingleTask(id))?.status).toBe('pending');
    } else {
      expect(sweep.closed).toEqual([id]);
      const entries = readdirSync(join(root, '.cleo/cache/evidence'))
        .filter((name) => name.startsWith('gate-'))
        .map(
          (name) =>
            JSON.parse(
              readFileSync(join(root, '.cleo/cache/evidence', name), 'utf-8'),
            ) as GateCacheEntry,
        );
      expect(
        entries.some(
          (entry) =>
            entry.taskId === id &&
            entry.mergeSha === merge &&
            entry.treeHash === verifiedTree &&
            entry.clean,
        ),
      ).toBe(true);
      expect((await env.accessor.loadSingleTask(id))?.status).toBe('done');
    }
  }, 60_000);
});

/** Fake outside world: the PRs gh lists, and a record of every call. */
/** A `met` verdict for every criterion of every PR, on that PR's own head. */
function metOnHead(prs: readonly MergedPrRecord[]): NonNullable<MergeCloseDeps['reviewVerdicts']> {
  return async (_root, taskId, prNumber) => {
    const head = prs.find((p) => p.number === prNumber)?.headRefOid ?? '';
    return Array.from({ length: 9 }, (_, i) =>
      verdict(taskId, prNumber, `AC${i + 1}`, head, 'met'),
    );
  };
}

function verdict(
  taskId: string,
  prNumber: number,
  ac: string,
  headSha: string,
  outcome: 'met' | 'unmet',
  createdAt = '2026-10-28T08:00:00Z',
): ReviewVerdict {
  return {
    id: `${taskId}-${ac}-${headSha}-${createdAt}`,
    taskId,
    ac,
    acId: `${taskId}-${ac}`,
    prNumber,
    headSha,
    verdict: outcome,
    reason: outcome === 'met' ? 'the diff delivers it' : 'the diff does not touch it',
    reviewer: { sessionId: 'ses_reviewer', agentId: 'reviewer' },
    authors: { sessionIds: ['ses_author'], agentIds: ['author'] },
    packetSha256: 'x'.repeat(64),
    createdAt,
  };
}

function fakeDeps(
  prs: MergedPrRecord[],
  issues: Array<{ url: string; title: string }> = [],
  open: MergedPrRecord[] = [],
) {
  /** What the outside world says; tests change it between sweeps. */
  const world = {
    recordRefusal: null as string | null,
    mergeRun: { runId: 77, status: 'completed', conclusion: 'success' } as {
      runId: number;
      status: string;
      conclusion: string | null;
      url?: string;
    } | null,
    canRerun: true,
    /** What gh targets and the store's own remote (T14711). */
    repoTargets: { gh: 'owner/self', store: 'owner/self' } as {
      gh: string | null;
      store: string | null;
    },
    /** The sweep's clock; tests step it past a backoff. */
    now: Date.now(),
    /** What GitHub shows; undefined = the status this store last posted. */
    remoteStatus: undefined as { state: string; description: string } | null | undefined,
  };
  const calls = {
    reruns: [] as number[],
    statuses: [] as Array<{ sha: string; state: string; description: string }>,
    sessionsAtComplete: [] as Array<string | null>,
    closedIssues: [] as string[],
    record: [] as Array<{ taskId: string; prNumber: number; acs: string[]; dryRun: boolean }>,
    complete: [] as string[],
    comments: [] as Array<{ prNumber: number; body: string }>,
  };
  const deps: MergeCloseDeps = {
    listMergedPrs: async () => prs,
    viewPr: async (_root, n) => prs.find((p) => p.number === n) ?? null,
    comment: async (_root, prNumber, body) => {
      calls.comments.push({ prNumber, body });
      return true;
    },
    requiredChecks: async () => ['CI'],
    ghAvailable: async () => true,
    record: async (_root, taskId, prNumber, acs, dryRun) => {
      calls.record.push({ taskId, prNumber, acs, dryRun });
      return world.recordRefusal === null
        ? { ok: true }
        : { ok: false, reason: world.recordRefusal };
    },
    mergeCiRun: async () => world.mergeRun,
    rerunRun: async (_root, runId) => {
      calls.reruns.push(runId);
      return true;
    },
    canRerun: () => world.canRerun,
    now: () => world.now,
    listLabelledIssues: async () => issues,
    reviewVerdicts: metOnHead([...prs, ...open]),
    listOpenPrs: async () =>
      open.map((o) => {
        const last = calls.statuses.filter((c) => c.sha === o.headRefOid).at(-1);
        const posted = last ? { state: last.state, description: last.description } : null;
        const mergeCloseStatus = world.remoteStatus === undefined ? posted : world.remoteStatus;
        return { ...o, mergeCloseStatus };
      }),
    repoTargets: async () => world.repoTargets,
    setStatus: async (_root, sha, state, description) => {
      calls.statuses.push({ sha, state, description });
      return true;
    },
    closeIssue: async (_root, url) => {
      calls.closedIssues.push(url);
      return true;
    },
    complete: async (_root, taskId) => {
      calls.complete.push(taskId);
      calls.sessionsAtComplete.push((await getActiveSessionInfo(root))?.id ?? null);
      await env.accessor.updateTaskFields(taskId, {
        status: 'done',
        pipelineStage: 'contribution',
      });
      return { ok: true };
    },
  };
  return { deps, calls, world };
}

/** The reason of the first waiting outcome, or a marker when none waits. */
function waitingOn(result: MergeSweepResult): string {
  const waiting = result.prs.flatMap((p) => p.outcomes).find((o) => o.action === 'waiting');
  return waiting?.reason ?? '(nothing waiting)';
}

async function mergeRows(taskId: string) {
  return env.accessor.queryAuditLog({ taskIds: [taskId], actions: [MERGE_CLOSE_AUDIT_ACTION] });
}

describe('PR body lines (T14101)', () => {
  it('parses Closes: and Refs: lines and ignores GitHub issue syntax', () => {
    const body = 'Fixes things.\n\nCloses: T14101 AC1, AC2\nRefs: `T14102 AC3`\nCloses #123\n';
    expect(parseMergeDirectives(body)).toEqual({
      directives: [
        { kind: 'closes', taskId: 'T14101', acs: ['AC1', 'AC2'] },
        { kind: 'refs', taskId: 'T14102', acs: ['AC3'] },
      ],
      errors: [],
    });
  });

  it('refuses a line without criteria, a wildcard, and a task named twice', () => {
    const { errors } = parseMergeDirectives(
      'Closes: T1\nRefs: T2 all\nCloses: T3 AC1\nRefs: T3 AC2',
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/Closes: T#### AC1,AC2/);
    expect(errors[2]).toMatch(/T3 is named on more than one/);
  });
});

describe('malformed lines name the exact rewrite (T14774, Vida lessons 2026-12-10)', () => {
  it('keeps the strict grammar but says what to write for each Vida form', () => {
    const bare = parseMergeDirectives('Closes: T2660');
    expect(bare.directives).toEqual([]);
    expect(bare.errors[0]).toMatch(/rewrite as: Closes: T2660 AC…/);
    const multi = parseMergeDirectives('Closes: T2593, T2594');
    expect(multi.errors[0]).toMatch(/rewrite as: Closes: T2593 AC… \| Closes: T2594 AC…/);
    const prose = parseMergeDirectives('Refs: T2663, T2664 (supersedes #1165, #1166)');
    expect(prose.errors[0]).toMatch(/Refs: T2663 AC… \| Refs: T2664 AC…/);
    const twice = parseMergeDirectives('Closes: T2609 AC1,AC2,AC3,AC4\nRefs: T2609 AC5');
    expect(twice.directives).toHaveLength(1);
    expect(twice.errors[0]).toMatch(/rewrite as: Closes: T2609 AC1,AC2,AC3,AC4,AC5/);
  });

  it('reads every CLEO item loosely and folds a task named twice', () => {
    expect(
      looseMergeDirectives('Refs: T1 AC1\nCloses: T1 AC2\nCloses: T2, T3 AC1 (note)\nCloses #9'),
    ).toEqual([
      { kind: 'closes', taskId: 'T1', acs: ['AC1', 'AC2'] },
      { kind: 'closes', taskId: 'T2', acs: [] },
      { kind: 'closes', taskId: 'T3', acs: ['AC1'] },
    ]);
  });

  it('expands a bare id to the task criteria from the store', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    expect(await rewriteMergeDirectives(root, `Closes: ${id}, T999999 (supersedes #1)`)).toEqual([
      `Closes: ${id} AC1,AC2`,
      'Closes: T999999 AC…',
    ]);
  });

  it('the sweep reports the exact rewrite when a merged PR closes nothing', async () => {
    const id = await seedTask(['first criterion']);
    const { deps } = fakeDeps([pr(41, `Closes: ${id}`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.prs[0]?.closesNothing).toMatch(new RegExp(`Exact rewrite: Closes: ${id} AC1`));
  });
});

describe('receipt without a task store (T14101)', () => {
  it('a red head, no lines, or malformed lines close nothing and say why', async () => {
    expect((await judgeMergedPr(pr(1, 'Closes: T5 AC1', red), ['CI'])).closesNothing).toMatch(
      /not green on its head/,
    );
    expect((await judgeMergedPr(pr(2, 'no task here'), ['CI'])).closesNothing).toMatch(
      /names no task/,
    );
    expect((await judgeMergedPr(pr(3, 'Closes: T5'), ['CI'])).closesNothing).toMatch(/malformed/);
    const ok = await judgeMergedPr(pr(4, 'Closes: T5 AC1'), ['CI']);
    expect(ok.ciGreen).toBe(true);
    expect(ok.closesNothing).toBeUndefined();
    expect(formatMergeReceipt(ok)).toMatch(/close T5 \(AC1\)/);
  });
});

describe('sweep closes the tasks a merged PR names (T14101)', () => {
  async function verifiedDocsTask(mode: LifecycleEnforcementMode = 'strict', enabled = true) {
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        lifecycle: { mode },
        verification: { enabled, requiredGates: ['implemented'] },
      }),
    );
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'commit', '--allow-empty', '-qm', 'base');
    const id = await seedTask(['Document the change in README.md']);
    git(root, 'switch', '-qc', `task/${id}`);
    writeFileSync(join(root, 'README.md'), 'Documented change\n');
    git(root, 'add', 'README.md');
    git(root, 'commit', '-qm', `${id} document change`);
    const head = git(root, 'rev-parse', 'HEAD');
    const verified = await validateGateVerify(root, {
      taskId: id,
      gate: 'implemented',
      evidence: `commit:${head};files:README.md;satisfies:${id}#AC1`,
    });
    expect(verified.success, JSON.stringify(verified)).toBe(true);
    git(root, 'switch', '-q', 'main');
    git(root, 'merge', '--no-ff', '-qm', 'merge docs', `task/${id}`);
    const merge = git(root, 'rev-parse', 'HEAD');
    // Only the GitHub reads are stubbed. Exercise real --pr derivation, planning and completion.
    const changes = await import('../change-set.js');
    const derive = changes.deriveTaskChangeSet;
    const lookup = vi.spyOn(changes, 'deriveTaskChangeSet').mockImplementation((input) =>
      derive(input, {
        listMergedPrs: async () => ({ ok: true, prs: [] }),
        viewPr: async () => null,
        resolvePr: async (prNumber) =>
          prNumber === 998
            ? { ok: false, codeName: 'E_EVIDENCE_TESTS_FAILED', reason: 'Missing checks' }
            : {
                ok: true,
                prNumber,
                mergeCommitSha: merge,
                headRefOid: head,
                mergedAt: '2026-10-28T10:00:00Z',
                successCount: 1,
                totalChecks: 1,
                cacheHit: false,
                title: 'Docs',
                body: prNumber === 42 ? `Closes: ${id} AC1` : 'Closes: T99999 AC1',
                headRefName: 'docs',
                changedPaths: ['README.md'],
                changedFileCount: 1,
              },
      }),
    );
    return { id, head, merge, lookup };
  }

  it('T15832: a task citation on PR evidence proves no criterion was reviewed', async () => {
    const id = await seedTask(['first criterion', 'second criterion', 'third criterion']);
    const task = (await env.accessor.loadSingleTask(id))!;
    const atom: EvidenceAtom = {
      kind: 'pr',
      taskId: id,
      citesTask: true,
      prNumber: 42,
      headSha: 'a'.repeat(40),
      mergeCommitSha: 'b'.repeat(40),
      mergedAt: '2026-10-28T10:00:00Z',
      successCount: 1,
      totalChecks: 1,
    };
    task.verification = {
      passed: true,
      round: 1,
      gates: { implemented: true },
      lastAgent: null,
      lastUpdated: null,
      failureLog: [],
      evidence: { implemented: composeGateEvidence([atom], 'author') },
    };
    const rows = await env.accessor.getAcRows(id);
    const blocker = await localReviewBlocker(root, env.accessor, task, rows);
    expect(blocker?.code).toBe('review-required');
    for (const ac of ['AC1', 'AC2', 'AC3']) expect(blocker?.message).toContain(`${ac}: no verdict`);
  });

  it('T15832: advisory mode still accepts commit evidence with verification enabled', async () => {
    const { id, lookup } = await verifiedDocsTask('advisory');
    try {
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root });
      expect.soft(plan.blockers.map((b) => b.code)).not.toContain('review-required');
      expect(await completeTaskStrict(root, id)).toMatchObject({ success: true });
    } finally {
      lookup.mockRestore();
    }
  });

  it('T15832: strict mode requires review even with verification disabled', async () => {
    const { id, lookup } = await verifiedDocsTask('strict', false);
    try {
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root });
      expect.soft(plan.blockers.map((b) => b.code)).toContain('review-required');
      expect(await completeTaskStrict(root, id)).toMatchObject({
        success: false,
        error: { fix: expect.stringContaining('cleo review verdict local') },
      });
    } finally {
      lookup.mockRestore();
    }
  });

  it('T15832: --pr with an unrelated green merge cannot replace local review', async () => {
    const { id, merge, lookup } = await verifiedDocsTask();
    try {
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, prNumber: 999 });
      expect(plan.changeSet).toMatchObject({
        source: 'pr',
        prNumber: 999,
        mergeCommitSha: merge,
        candidates: [],
      });
      expect.soft(plan.blockers.map((b) => b.code)).toContain('review-required');
      expect(await completeTaskStrict(root, id, { prNumber: 999 })).toMatchObject({
        success: false,
        error: { fix: expect.stringContaining('cleo review verdict local') },
      });
      expect((await env.accessor.loadSingleTask(id))?.status).not.toBe('done');
    } finally {
      lookup.mockRestore();
    }
  });

  it('T15832: a pr-unverified waiver clears provenance only and still needs local review', async () => {
    const { id, lookup } = await verifiedDocsTask();
    try {
      await recordClosureWaiver(
        {
          taskId: id,
          gate: 'pr-unverified',
          approvedBy: 'another name',
          recordedBy: 'author',
          reason: 'No required checks were found for this PR.',
          prNumber: 998,
          blockerCodes: async () => ['pr-unverified'],
        },
        root,
        env.accessor,
      );
      expect(await completeTaskStrict(root, id)).toMatchObject({
        success: false,
        error: { fix: expect.stringContaining('cleo review verdict local') },
      });
    } finally {
      lookup.mockRestore();
    }
  });

  it('T15832: a reviewed PR closes with its pre-merge commit evidence intact', async () => {
    const { id, head, merge, lookup } = await verifiedDocsTask();
    const { deps } = fakeDeps([
      { ...pr(42, `Closes: ${id} AC1`), headRefOid: head, mergeCommitSha: merge },
    ]);
    try {
      await env.accessor.appendLog({
        action: REVIEW_VERDICT_ACTION,
        taskId: id,
        actor: 'reviewer',
        details: verdict(id, 42, 'AC1', head, 'met'),
      });
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, prNumber: 42 });
      expect(plan.ready, JSON.stringify(plan.blockers)).toBe(true);
      const swept = await sweepMergedClosures(
        root,
        { force: true, prNumbers: [42] },
        {
          ...deps,
          record: defaultMergeCloseDeps.record,
          complete: defaultMergeCloseDeps.complete,
        },
      );
      expect(swept.closed, JSON.stringify(swept.prs)).toEqual([id]);
      const closed = await env.accessor.loadSingleTask(id);
      expect(closed?.status).toBe('done');
      expect(closed?.verification?.evidence?.implemented?.atoms).toContainEqual(
        expect.objectContaining({ kind: 'commit', sha: head }),
      );
    } finally {
      lookup.mockRestore();
    }
  });

  it('green CI and every criterion mapped: records, completes and audits', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const { deps, calls } = fakeDeps([pr(10, `Closes: ${id} AC1,AC2`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.swept).toBe(true);
    expect(result.closed).toEqual([id]);
    expect(calls.record).toEqual([
      { taskId: id, prNumber: 10, acs: ['AC1', 'AC2'], dryRun: false },
    ]);
    expect(calls.complete).toEqual([id]);
    // The sweep binds a session for its writes (none was bound here).
    expect(calls.sessionsAtComplete[0]).not.toBeNull();
    const rows = await mergeRows(id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detailsJson ?? '{}')).toMatchObject({
      prNumber: 10,
      acs: ['AC1', 'AC2'],
    });
    expect(existsSync(join(root, '.cleo', 'merge-sweep.json'))).toBe(true);
  });

  it('T16711: the session of a sweep holds its process only, and blocks no other start', async () => {
    const { getSession, isSessionProvenGone, resolveBoundSession, resolveTerminalBinding } =
      await import('../../store/session-store.js');
    const { startSession } = await import('../../sessions/index.js');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'sweep-conversation');
    try {
      const id = await seedTask(['only criterion']);
      const { deps, calls } = fakeDeps([pr(10, `Closes: ${id} AC1`)]);
      const complete = deps.complete;
      const during: unknown[] = [];
      deps.complete = async (...args) => {
        const sweep = process.env['CLEO_SESSION_ID'] ?? '';
        // Its writes act as the sweep, also where the caller has an agent name.
        vi.stubEnv('CLEO_AGENT_ID', 'some-agent');
        const acting = await resolveBoundSession(root, undefined, { writeOperation: 'complete' });
        expect(acting?.session.id).toBe(sweep);
        vi.stubEnv('CLEO_AGENT_ID', undefined);
        // Held while this process runs, and provably gone once it is dead.
        expect(await isSessionProvenGone(sweep, root)).toBe(false);
        expect(await isSessionProvenGone(sweep, root, () => false)).toBe(true);
        const key = 'env:CLAUDE_CODE_SESSION_ID=sweep-conversation';
        during.push(
          await resolveTerminalBinding(root, [
            { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
          ]),
        );
        // Another agent starts a session beside it. After a kill the same row is left behind.
        delete process.env['CLEO_SESSION_ID'];
        try {
          expect((await startSession(root, { scope: 'global', name: 'plain' })).status).toBe(
            'active',
          );
        } finally {
          process.env['CLEO_SESSION_ID'] = sweep;
        }
        return complete(...args);
      };
      expect((await sweepMergedClosures(root, { force: true }, deps)).closed).toEqual([id]);
      expect(during).toEqual([null]);
      const sweep = calls.sessionsAtComplete[0] ?? '';
      expect(sweep).toMatch(/^ses_/);
      expect((await getSession(sweep, root))?.status).toBe('ended');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('T15876: closes beside another agent’s active session, and not as that session', async () => {
    const id = await seedTask(['only criterion']);
    const { createSession } = await import('../../store/session-store.js');
    await createSession(
      {
        id: 'ses_20260101000000_aaaaaa',
        name: 'lead',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        agentHandle: 'lead',
      },
      root,
    );
    const { deps, calls } = fakeDeps([pr(10, `Closes: ${id} AC1`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.closed).toEqual([id]);
    expect(calls.complete).toEqual([id]);
    const rows = await mergeRows(id);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('ses_20260101000000_aaaaaa');
  });

  it('T14696: a flake stand-in closes through applyDirective, and the closed reason names the proving PR', async () => {
    const id = await seedTask(['first criterion']);
    const merge = 'a'.repeat(40);
    const { deps } = fakeDeps([{ ...pr(15, `Closes: ${id} AC1`), mergeCommitSha: merge }]);
    const atom: EvidenceAtom = {
      kind: 'ci',
      prNumber: 15,
      mergeCommitSha: merge,
      checks: [{ name: 'CI', conclusion: 'success', sha: '5'.repeat(40) }],
      descendantSha: '5'.repeat(40),
      flakeFixedFailures: [
        {
          name: 'Packed CLI and Studio Artifact',
          mergeRunId: 101,
          project: 'scripts',
          file: '__tests__/assert-cleo-tarball.test.mjs',
          test: 'packed operational execution > observes exact owned descendant termination',
          proofPr: 3039,
          proofTask: 'T14695',
          proofMergeSha: '5'.repeat(40),
        },
      ],
    };
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        // The record step stores the ci: atom the real one resolved.
        record: async (_root, taskId) => {
          const verification = {
            passed: true,
            round: 1,
            gates: { testsPassed: true },
            lastAgent: null,
            lastUpdated: null,
            failureLog: [],
            evidence: {
              testsPassed: {
                atoms: [atom],
                capturedAt: '2026-11-29T00:00:00Z',
                capturedBy: 'merge-close',
              },
            },
          };
          await env.accessor.updateTaskFields(taskId, {
            verificationJson: JSON.stringify(verification),
          });
          return { ok: true };
        },
      },
    );
    expect(result.closed).toEqual([id]);
    const outcome = result.prs[0]?.outcomes[0];
    expect(outcome?.action).toBe('closed');
    expect(outcome?.reason).toMatch(
      /merge commit aaaaaaaaaaaa failed only on tests a later PR fixed: __tests__\/assert-cleo-tarball\.test\.mjs > .* \(proved flaky and fixed by PR #3039, T14695\); later green run 555555555555 passed them and stood in/,
    );
    // An ordinary close carries no reason.
    const plain = await seedTask(['only criterion']);
    const ordinary = await sweepMergedClosures(
      root,
      { force: true },
      fakeDeps([pr(16, `Closes: ${plain} AC1`)]).deps,
    );
    expect(ordinary.prs[0]?.outcomes[0]).toEqual({ taskId: plain, acs: ['AC1'], action: 'closed' });
  });

  it("T14696: defaultFlakeFixProof reads gh's real response shapes and the store's verdicts", async () => {
    const FIX = 'b243bfafc152b25206b8571e6039a30c298789d2';
    const FIX_HEAD = 'd8fdbce91b055d5ef537fcb6e373453ee2b607bf';
    const TEST =
      'scripts/__tests__/assert-cleo-tarball.test.mjs > packed operational execution > observes exact owned descendant termination within a bounded cleanup interval';
    const added = await addTask(
      {
        title: 'assert-cleo-tarball flake',
        description: `Main run 46234656607 failed: ${TEST}, expected true to be false at :358.`,
        forceDuplicate: true,
        acceptance: ['the cause is identified', 'a single green observation is final'],
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    const id = added.task.id;
    const asked: string[] = [];
    // Abridged real responses for #3039 (gh api commits/<sha>/pulls, pulls/<n>/files).
    const gh = (path: string): unknown => {
      asked.push(path);
      if (path === `repos/{owner}/{repo}/commits/${FIX}/pulls`)
        return [
          {
            number: 3039,
            state: 'closed',
            title: "fix(test): read a dying owned child's X state as terminated (T14695)",
            body: `## Summary\n\nRefs: ${id} AC1,AC2\n`,
            merged_at: '2026-11-29T07:17:54Z',
            merge_commit_sha: FIX,
            head: { ref: 'task/T14695', sha: FIX_HEAD },
          },
          // A PR that only contains the commit, not merged as it: never read as the proof.
          { number: 1, merged_at: null, merge_commit_sha: 'x', head: { sha: 'y' } },
        ];
      if (path === 'repos/{owner}/{repo}/pulls/3039/files?per_page=100&page=1')
        return [{ filename: 'scripts/__tests__/assert-cleo-tarball.test.mjs', status: 'modified' }];
      return null;
    };
    const proof = defaultFlakeFixProof(root, gh);
    const prs = await proof.listMergedPrsAt([FIX], root);
    expect(prs).toEqual([
      {
        number: 3039,
        mergeCommitSha: FIX,
        headSha: FIX_HEAD,
        title: "fix(test): read a dying owned child's X state as terminated (T14695)",
        body: `## Summary\n\nRefs: ${id} AC1,AC2\n`,
        files: ['scripts/__tests__/assert-cleo-tarball.test.mjs'],
      },
    ]);
    expect(asked).not.toContain('repos/{owner}/{repo}/pulls/1/files?per_page=100&page=1');
    // An unreadable listing is null, never an empty proof.
    expect(await proof.listMergedPrsAt(['0'.repeat(40)], root)).toBeNull();
    // T14966: an empty sha never reaches gh (`commits//pulls` is an HTTP 422).
    expect(await proof.listMergedPrsAt([''], root)).toEqual([]);
    expect(asked).not.toContain('repos/{owner}/{repo}/commits//pulls');
    const fix = prs?.[0];
    if (!fix) throw new Error('no PR');
    // No verdicts yet: not verdict-backed.
    expect(await proof.verdictBackedTask(id, fix, ['AC1', 'AC2'])).toBeNull();
    for (const ac of ['AC1', 'AC2'])
      await env.accessor.appendLog({
        id: `log-verdict-${ac}`,
        timestamp: '2026-11-29T07:10:00Z',
        action: REVIEW_VERDICT_ACTION,
        taskId: id,
        actor: 'reviewer',
        details: { ...verdict(id, 3039, ac, FIX_HEAD, 'met'), reason: `the diff fixes ${ac}` },
      });
    const text = await proof.verdictBackedTask(id, fix, ['AC1', 'AC2']);
    expect(text).toContain(TEST);
    expect(text).toContain('the diff fixes AC1');
    // Never the task title or the PR's own text.
    expect(text).not.toContain('assert-cleo-tarball flake');
    expect(text).not.toContain('## Summary');
    // A verdict on another head does not back the PR's final head.
    expect(
      await proof.verdictBackedTask(id, { ...fix, headSha: 'c'.repeat(40) }, ['AC1']),
    ).toBeNull();
  });

  it('SHADOW (T14252 AC1, AC4): every merged PR gets a receipt, task or not, and it changes nothing', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const { deps, calls } = fakeDeps([pr(13, `Closes: ${id} AC1,AC2`), pr(14, 'no task here')]);
    const asked: Array<{ pr: number; taskId: string | null }> = [];
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        // Even a pr-caused verdict closes nothing differently in shadow mode.
        attribute: async (_store, _root, merged, taskId) => {
          asked.push({ pr: merged.number, taskId });
          return {
            prNumber: merged.number,
            headSha: merged.headRefOid,
            mergeSha: merged.mergeCommitSha ?? '',
            resolvedFrom: 'merge-commit',
            parentSha: 'parent',
            mergeRuns: [],
            parentRuns: [],
            failures: [],
            verdict: 'pr-caused',
            claim: 'none',
            reason: 'Unit Tests: new at the merge',
            ruleVersion: 2,
          };
        },
      },
    );
    expect(result.closed).toEqual([id]);
    expect(calls.complete).toEqual([id]);
    expect(asked).toEqual([
      { pr: 13, taskId: id },
      { pr: 14, taskId: null },
    ]);
    for (const n of [13, 14])
      expect(result.prs.find((p) => p.prNumber === n)?.attribution).toEqual({
        verdict: 'pr-caused',
        claim: 'none',
        reason: 'Unit Tests: new at the merge',
      });
  });

  it('red CI closes nothing and comments why, once', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls } = fakeDeps([pr(11, `Closes: ${id} AC1`, red)]);
    const first = await sweepMergedClosures(root, { force: true }, deps);
    expect(first.closed).toEqual([]);
    expect(first.refused[0]).toMatchObject({ taskId: id, prNumber: 11 });
    expect(first.refused[0]?.reason).toMatch(/not green/);
    expect(calls.record).toHaveLength(0);
    expect(calls.comments).toHaveLength(1);
    await sweepMergedClosures(root, { force: true }, deps);
    expect(calls.comments).toHaveLength(1);
  });

  it('a criterion no merged PR binds closes nothing', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const { deps, calls } = fakeDeps([pr(12, `Closes: ${id} AC1`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(waitingOn(result)).toMatch(/no merged PR binds AC2/);
    expect(calls.record).toHaveLength(0);
    expect(calls.complete).toHaveLength(0);
  });

  it('a criterion the task does not have closes nothing', async () => {
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(13, `Closes: ${id} AC1,AC4`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.refused[0]?.reason).toMatch(/has no AC4/);
  });

  it('a PR that names no task closes nothing and is left to the CI comment', async () => {
    const { deps, calls } = fakeDeps([pr(14, 'just a refactor')]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.prs[0]?.closesNothing).toMatch(/names no task/);
    expect(calls.comments).toHaveLength(0);
  });

  it('Refs: binds part of a task; a later Closes: completes it with the union', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const { deps, calls } = fakeDeps([
      pr(15, `Refs: ${id} AC1`, green, '2026-10-28T09:00:00Z'),
      pr(16, `Closes: ${id} AC2`, green, '2026-10-28T10:00:00Z'),
    ]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.bound).toEqual([id]);
    expect(result.closed).toEqual([id]);
    expect(calls.record).toEqual([
      { taskId: id, prNumber: 16, acs: ['AC1', 'AC2'], dryRun: false },
    ]);
  });

  it('a rerun records nothing twice', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls } = fakeDeps([pr(17, `Closes: ${id} AC1`)]);
    await sweepMergedClosures(root, { force: true }, deps);
    const again = await sweepMergedClosures(root, { force: true }, deps);
    expect(again.prs[0]?.outcomes[0]?.action).toBe('already');
    expect(calls.record).toHaveLength(1);
    expect(calls.complete).toHaveLength(1);
    expect(await mergeRows(id)).toHaveLength(1);
  });

  it('a Refs: binding of a PR does not hide the Closes: line its body is edited to (T14820)', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const merged = pr(30, `Refs: ${id} AC1,AC2`);
    const { deps, calls } = fakeDeps([merged]);
    const first = await sweepMergedClosures(root, { force: true }, deps);
    expect(first.bound).toEqual([id]);
    expect(calls.complete).toHaveLength(0);
    merged.body = `Closes: ${id} AC1,AC2`;
    const second = await sweepMergedClosures(root, { force: true }, deps);
    expect(second.closed).toEqual([id]);
    expect(calls.complete).toEqual([id]);
  });

  it('a Refs:-only PR answers already with how to close, and a Refs: rerun binds nothing twice (T14820)', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls } = fakeDeps([pr(31, `Refs: ${id} AC1`)]);
    await sweepMergedClosures(root, { force: true }, deps);
    const again = await sweepMergedClosures(root, { force: true }, deps);
    const outcome = again.prs[0]?.outcomes[0];
    expect(outcome?.action).toBe('already');
    expect(outcome?.reason).toMatch(/Refs: lines bind and never close/);
    expect(outcome?.reason).toContain(`cleo done ${id} --satisfies AC1`);
    expect(calls.complete).toHaveLength(0);
    expect(await mergeRows(id)).toHaveLength(1);
  });

  it('a Closes: line that waits for verdicts is judged again and closes once they are recorded (T14820)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(32, `Closes: ${id} AC1`);
    const { deps, calls } = fakeDeps([merged]);
    let verdicts: ReviewVerdict[] = [];
    const sweep = { ...deps, reviewVerdicts: async () => verdicts };
    const first = await sweepMergedClosures(root, { force: true }, sweep);
    expect(first.prs[0]?.outcomes[0]?.action).toBe('waiting');
    expect(await mergeRows(id)).toHaveLength(0);
    verdicts = [verdict(id, 32, 'AC1', merged.headRefOid, 'met')];
    const second = await sweepMergedClosures(root, { force: true }, sweep);
    expect(second.closed).toEqual([id]);
    expect(calls.complete).toEqual([id]);
  });

  it('a dry run reports the closure and writes, completes and comments nothing', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls } = fakeDeps([pr(18, `Closes: ${id} AC1`)]);
    const result = await sweepMergedClosures(root, { force: true, dryRun: true }, deps);
    expect(result.dryRun).toBe(true);
    expect(result.closed).toEqual([id]);
    expect(calls.record[0]?.dryRun).toBe(true);
    expect(calls.complete).toHaveLength(0);
    expect(await mergeRows(id)).toHaveLength(0);
    expect(existsSync(join(root, '.cleo', 'merge-sweep.json'))).toBe(false);
  });

  it('a dry run of an open PR checks its lines before merge; a real run refuses it', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const open = { ...pr(19, `Closes: ${id} AC1,AC2`, []), mergedAt: '' };
    const { deps, calls } = fakeDeps([open]);
    const dry = await sweepMergedClosures(root, { prNumbers: [19], dryRun: true }, deps);
    expect(dry.prs[0]?.outcomes[0]).toMatchObject({ action: 'closed', reason: /once it merges/ });
    expect(calls.record).toHaveLength(0);
    const unmapped = fakeDeps([{ ...open, body: `Closes: ${id} AC1` }]);
    const bad = await sweepMergedClosures(root, { prNumbers: [19], dryRun: true }, unmapped.deps);
    expect(waitingOn(bad)).toMatch(/no merged PR binds AC2/);
    const real = await sweepMergedClosures(root, { prNumbers: [19] }, deps);
    expect(real.prs[0]?.closesNothing).toMatch(/has not merged/);
    expect(calls.complete).toHaveLength(0);
  });

  it('a lazy sweep within 5 minutes of the last is throttled; force is not', async () => {
    const { deps } = fakeDeps([]);
    expect((await sweepMergedClosures(root, {}, deps)).swept).toBe(true);
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(typeof state.lastSweptAt).toBe('string');
    expect((await sweepMergedClosures(root, {}, deps)).skippedReason).toMatch(/throttled/);
    expect((await sweepMergedClosures(root, { force: true }, deps)).swept).toBe(true);
  });

  it('without gh it reports swept:false instead of throwing', async () => {
    const { deps } = fakeDeps([]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, ghAvailable: async () => false },
    );
    expect(result).toMatchObject({ swept: false, closed: [] });
    expect(result.skippedReason).toMatch(/gh/);
  });
});

describe('the lazy sweep is safe to start from read commands (T14101)', () => {
  it('concurrent claims start one sweep; a stale claim is taken again', () => {
    const claims = [claimMergeSweep(root), claimMergeSweep(root), claimMergeSweep(root)];
    expect(claims).toEqual([true, false, false]);
    const claim = join(root, '.cleo', 'merge-sweep.claim');
    const old = (Date.now() - MERGE_SWEEP_INTERVAL_MS - 1000) / 1000;
    utimesSync(claim, old, old);
    expect([claimMergeSweep(root), claimMergeSweep(root)]).toEqual([true, false]);
  });

  it('never spawns in CI, under vitest, when off, or without gh credentials', () => {
    const home = mkdtempSync(join(tmpdir(), 'cleo-merge-sweep-home-'));
    expect(mergeSweepSpawnAllowed({ CI: 'true', GH_TOKEN: 'x' }, home)).toBe(false);
    expect(mergeSweepSpawnAllowed({ VITEST: 'true', GH_TOKEN: 'x' }, home)).toBe(false);
    expect(mergeSweepSpawnAllowed({ CLEO_MERGE_SWEEP: 'off', GH_TOKEN: 'x' }, home)).toBe(false);
    expect(mergeSweepSpawnAllowed({}, home)).toBe(false);
    expect(mergeSweepSpawnAllowed({ GH_TOKEN: 'x' }, home)).toBe(true);
    mkdirSync(join(home, '.config', 'gh'), { recursive: true });
    writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'github.com: {}\n');
    expect(mergeSweepSpawnAllowed({}, home)).toBe(true);
  });

  it('never spawns from inside a git hook, credentials or not (T14189)', () => {
    // What git exported to a hook in a linked worktree (pre-commit, commit-msg, post-commit).
    const hook = {
      GH_TOKEN: 'x',
      GIT_EXEC_PATH: '/usr/libexec/git-core',
      GIT_INDEX_FILE: '/repo/.git/worktrees/wt/index',
      GIT_DIR: '/repo/.git/worktrees/wt',
    };
    expect(mergeSweepSpawnAllowed(hook)).toBe(false);
    // Each signal alone is enough: commit hooks in the main checkout have no GIT_DIR.
    for (const only of ['GIT_EXEC_PATH', 'GIT_INDEX_FILE', 'GIT_DIR'] as const)
      expect(mergeSweepSpawnAllowed({ GH_TOKEN: 'x', [only]: hook[only] })).toBe(false);
    expect(mergeSweepSpawnAllowed({ GH_TOKEN: 'x' })).toBe(true);
  });

  it('the detached sweep never inherits a calling git hook’s repository (T14189)', () => {
    // What commit-msg exports to the `cleo show` that spawns the sweep.
    const hook = {
      PATH: '/usr/bin',
      GH_TOKEN: 'x',
      GIT_DIR: '/repo/.git/worktrees/wt',
      GIT_INDEX_FILE: '/repo/.git/worktrees/wt/index',
      GIT_WORK_TREE: '/repo/wt',
      GIT_PREFIX: 'sub/',
    };
    const child = mergeSweepChildEnv(hook);
    for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX'])
      expect(child).not.toHaveProperty(name);
    expect(child).toMatchObject({
      PATH: '/usr/bin',
      GH_TOKEN: 'x',
      CLEO_MERGE_SWEEP: 'off',
      CLEO_MERGE_SWEEP_CHILD: '1',
    });
    expect(hook.GIT_INDEX_FILE).toBe('/repo/.git/worktrees/wt/index');
  });

  it('its state and claim files are never committed', () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
    for (const file of ['.cleo/merge-sweep.json', '.cleo/merge-sweep.claim']) {
      // Exit 0 means ignored; a tracked or unignored path throws.
      expect(() => execFileSync('git', ['check-ignore', '-q', file], { cwd: repo })).not.toThrow();
    }
  });
});

describe('one sweep also runs the upkeep hooks (T14101)', () => {
  it('turns a macos-regression issue into one task under the configured parent, and closes it when done', async () => {
    const parent = (
      await addTask(
        {
          title: 'macOS regressions',
          description: 'epic for macOS regression tasks',
          type: 'epic',
          skipContainmentInvariant: true,
        },
        root,
        env.accessor,
      )
    ).task.id;
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ release: { macosRegressionParent: parent } }),
    );
    const issue = { url: 'https://github.com/o/r/issues/7', title: 'shard 3 fails on macOS' };
    const { deps, calls } = fakeDeps([], [issue]);
    const first = await sweepMergedClosures(root, { force: true }, deps);
    const created = first.hooks?.macosRegression?.created ?? [];
    expect(created).toHaveLength(1);
    const task = await env.accessor.loadSingleTask(created[0] ?? '');
    expect(task?.title).toBe('macOS regression: shard 3 fails on macOS');
    expect(task?.parentId).toBe(parent);
    const again = await sweepMergedClosures(root, { force: true }, deps);
    expect(again.hooks?.macosRegression?.created).toEqual([]);
    await env.accessor.updateTaskFields(created[0] ?? '', {
      status: 'done',
      pipelineStage: 'contribution',
    });
    const closing = await sweepMergedClosures(root, { force: true }, deps);
    expect(closing.hooks?.macosRegression?.closedIssues).toEqual([issue.url]);
    expect(calls.closedIssues).toEqual([issue.url]);
  });

  it('without a configured parent it reads no issues', async () => {
    const { deps } = fakeDeps([], [{ url: 'https://github.com/o/r/issues/9', title: 'x' }]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.hooks?.macosRegression).toMatchObject({ created: [] });
    expect(result.hooks?.macosRegression?.skippedReason).toMatch(/macosRegressionParent/);
  });

  it('a dry run creates no issue task and runs no reconcile', async () => {
    let reconciled = 0;
    const epic = await addTask(
      {
        title: 'macOS regressions',
        description: 'epic',
        type: 'epic',
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ release: { macosRegressionParent: epic.task.id } }),
    );
    const { deps } = fakeDeps([], [{ url: 'https://github.com/o/r/issues/8', title: 'x' }]);
    const result = await sweepMergedClosures(
      root,
      { force: true, dryRun: true },
      {
        ...deps,
        reconcile: async () => {
          reconciled++;
          return { version: 'v1', action: 'reconciled' };
        },
      },
    );
    expect(result.hooks?.macosRegression?.created).toEqual(['https://github.com/o/r/issues/8']);
    expect(result.hooks?.reconcile).toBeUndefined();
    expect(reconciled).toBe(0);
  });

  it('flags stale docs once, on the run that applied the PR, and reconciles the newest release', async () => {
    const id = await seedTask(['only criterion']);
    const flaggedFor: string[][] = [];
    const { deps } = fakeDeps([pr(20, `Closes: ${id} AC1`)]);
    const hooked: MergeCloseDeps = {
      ...deps,
      docsRot: async (_root, change) => {
        // flagDocsRotOnTasks writes through updateTask, which needs a bound session.
        expect(await getActiveSessionInfo(root)).not.toBeNull();
        flaggedFor.push(change.taskIds);
        return change.taskIds;
      },
      reconcile: async () => ({ version: 'v2026.10.27', action: 'already' }),
    };
    const first = await sweepMergedClosures(root, { force: true }, hooked);
    expect(first.hooks?.docsRot).toEqual([id]);
    expect(first.hooks?.reconcile).toEqual({ version: 'v2026.10.27', action: 'already' });
    await sweepMergedClosures(root, { force: true }, hooked);
    expect(flaggedFor).toEqual([[id]]);
  });

  it('cleans up after the applied tasks only when opted in (T14142)', async () => {
    const cleanedFor: string[][] = [];
    const sweep = async (prNumber: number, enabled: boolean) => {
      const id = await seedTask(['only criterion']);
      const { deps } = fakeDeps([pr(prNumber, `Closes: ${id} AC1`)]);
      const result = await sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          canCleanup: () => enabled,
          cleanupMerged: async (_root, taskIds) => {
            cleanedFor.push(taskIds);
            return {
              dryRun: false,
              base: 'origin/main',
              worktrees: [],
              localBranches: [],
              remoteBranches: [],
              nestedCopies: [],
              bytesReclaimed: 0,
            };
          },
        },
      );
      return { id, result };
    };
    const off = await sweep(21, false);
    expect(off.result.hooks?.cleanup).toBeUndefined();
    expect(cleanedFor).toEqual([]);
    const on = await sweep(22, true);
    expect(on.result.hooks?.cleanup).toHaveLength(1);
    expect(cleanedFor).toEqual([[on.id]]);
  });

  it("stops a closed task's worker through endTaskWorkers, never for a Refs: PR (T14805)", async () => {
    const endedFor: string[][] = [];
    const endTaskWorkers = async (_root: string, taskIds: string[]) => {
      endedFor.push(taskIds);
      return [4242];
    };
    const closedId = await seedTask(['only criterion']);
    const closedRun = fakeDeps([pr(24, `Closes: ${closedId} AC1`)]);
    const closed = await sweepMergedClosures(
      root,
      { force: true },
      { ...closedRun.deps, endTaskWorkers },
    );
    expect(endedFor).toEqual([[closedId]]);
    expect(closed.hooks?.workersEnded).toEqual([4242]);

    const boundId = await seedTask(['first', 'second']);
    const boundRun = fakeDeps([pr(25, `Refs: ${boundId} AC1`)]);
    const bound = await sweepMergedClosures(
      root,
      { force: true },
      { ...boundRun.deps, endTaskWorkers },
    );
    expect(bound.bound).toEqual([boundId]);
    expect(endedFor).toEqual([[closedId]]);
    expect(bound.hooks?.workersEnded).toBeUndefined();
  });

  it("stops the closed task's worker before it cleans up its worktree (T14805 follow-up)", async () => {
    const order: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(26, 'Closes: ' + id + ' AC1')]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        endTaskWorkers: async (_root, taskIds) => {
          order.push('stop:' + taskIds.join(','));
          return [4343];
        },
        canCleanup: () => true,
        cleanupMerged: async (_root, taskIds) => {
          order.push('cleanup:' + taskIds.join(','));
          return {
            dryRun: false,
            base: 'origin/main',
            worktrees: [],
            localBranches: [],
            remoteBranches: [],
            nestedCopies: [],
            bytesReclaimed: 0,
          };
        },
      },
    );
    expect(order).toEqual(['stop:' + id, 'cleanup:' + id]);
    expect(result.hooks?.workersEnded).toEqual([4343]);
    expect(result.hooks?.cleanup).toHaveLength(1);
  });

  it('never cleans up after a Refs: PR: its task is still in progress (T14142)', async () => {
    const id = await seedTask(['first', 'second']);
    let called = false;
    const { deps } = fakeDeps([pr(23, `Refs: ${id} AC1`)]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        canCleanup: () => true,
        cleanupMerged: async () => {
          called = true;
          throw new Error('must not run for a bound task');
        },
      },
    );
    expect(result.bound).toEqual([id]);
    expect(called).toBe(false);
    expect(result.hooks?.cleanup).toBeUndefined();
  });

  it('ends the worker session of each task a merged PR closed, never for a Refs: PR (T14803)', async () => {
    const endedFor: string[][] = [];
    const closedId = await seedTask(['only criterion']);
    const boundId = await seedTask(['first', 'second']);
    const { deps } = fakeDeps([
      pr(24, 'Closes: ' + closedId + ' AC1'),
      pr(25, 'Refs: ' + boundId + ' AC1'),
    ]);
    await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        endTaskSessions: async (_root, taskIds) => {
          endedFor.push(taskIds);
          return taskIds.map((t) => 'ses-' + t);
        },
      },
    );
    expect(endedFor).toEqual([[closedId]]);
  });

  /** Retirement deps that log each call with its dry-run flag (T15063). */
  function retiring(deps: MergeCloseDeps, calls: string[]): MergeCloseDeps {
    return {
      ...deps,
      endTaskWorkers: async (_root, taskIds, dryRun) => {
        calls.push('stop:' + taskIds.join(',') + ':' + String(dryRun === true));
        return [5151];
      },
      endTaskSessions: async (_root, taskIds, dryRun) => {
        calls.push('end:' + taskIds.join(',') + ':' + String(dryRun === true));
        return taskIds.map((t) => 'ses-' + t);
      },
      canCleanup: () => true,
      cleanupMerged: async (_root, taskIds, dryRun) => {
        calls.push('cleanup:' + taskIds.join(',') + ':' + String(dryRun === true));
        return {
          dryRun: dryRun === true,
          base: 'origin/main',
          worktrees: taskIds.map((t) => ({
            target: '/wt/' + t,
            taskId: t,
            removed: true,
            reason: 'clean and merged into origin/main',
            bytes: 1,
          })),
          localBranches: [],
          remoteBranches: [],
          nestedCopies: [],
          bytesReclaimed: taskIds.length,
        };
      },
    };
  }

  const lifecycleRows = (taskId: string) =>
    env.accessor.queryAuditLog({ taskIds: [taskId], actions: [MERGE_LIFECYCLE_AUDIT_ACTION] });

  it('plans under dry run, then retires a closed task once with a merge_lifecycle receipt (T15063)', async () => {
    const calls: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(27, 'Closes: ' + id + ' AC1')]);
    const sweepDeps = retiring(deps, calls);
    const receipt = (dryRun: boolean) => ({
      prNumber: 27,
      taskId: id,
      dryRun,
      workersSignalled: [5151],
      sessionsEnded: ['ses-' + id],
      worktree: { path: '/wt/' + id, removed: true, reason: 'clean and merged into origin/main' },
    });

    const dry = await sweepMergedClosures(root, { force: true, dryRun: true }, sweepDeps);
    expect(dry.closed).toEqual([id]);
    expect(dry.hooks?.lifecycle).toEqual([receipt(true)]);
    expect(dry.hooks?.workersEnded).toBeUndefined();
    expect(dry.hooks?.cleanup).toBeUndefined();
    expect(calls).toEqual([
      'stop:' + id + ':true',
      'end:' + id + ':true',
      'cleanup:' + id + ':true',
    ]);
    expect(await lifecycleRows(id)).toHaveLength(0);

    calls.length = 0;
    const applied = await sweepMergedClosures(root, { force: true }, sweepDeps);
    expect(applied.closed).toEqual([id]);
    expect(applied.hooks?.lifecycle).toEqual([receipt(false)]);
    expect(applied.hooks?.workersEnded).toEqual([5151]);
    expect(applied.hooks?.cleanup).toHaveLength(1);
    // The worker stops before its session ends, and both before its worktree goes.
    expect(calls).toEqual([
      'stop:' + id + ':false',
      'end:' + id + ':false',
      'cleanup:' + id + ':false',
    ]);
    const rows = await lifecycleRows(id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detailsJson ?? '{}')).toMatchObject({
      ...receipt(false),
      mergeSha: pr(27, '').mergeCommitSha,
    });

    calls.length = 0;
    const again = await sweepMergedClosures(root, { force: true }, sweepDeps);
    expect(again.prs[0]?.outcomes[0]?.action).toBe('already');
    expect(calls).toEqual([]);
    expect(again.hooks?.lifecycle).toBeUndefined();
  });

  it('retires a task finished by hand after its Refs: PR merged, once (T15063)', async () => {
    const calls: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(28, 'Refs: ' + id + ' AC1')]);
    const sweepDeps = retiring(deps, calls);
    const bound = await sweepMergedClosures(root, { force: true }, sweepDeps);
    expect(bound.bound).toEqual([id]);
    expect(calls).toEqual([]);

    await env.accessor.updateTaskFields(id, { status: 'done', pipelineStage: 'contribution' });
    const caught = await sweepMergedClosures(root, { force: true }, sweepDeps);
    expect(caught.hooks?.lifecycle?.map((r) => r.taskId)).toEqual([id]);
    expect(calls).toEqual([
      'stop:' + id + ':false',
      'end:' + id + ':false',
      'cleanup:' + id + ':false',
    ]);
    expect(await lifecycleRows(id)).toHaveLength(1);

    calls.length = 0;
    await sweepMergedClosures(root, { force: true }, sweepDeps);
    expect(calls).toEqual([]);
  });

  it('shares one link scan across a dry sweep and never across sweeps or writes (T15532)', async () => {
    const a = await seedTask(['first criterion']);
    const b = await seedTask(['second criterion']);
    const { deps } = fakeDeps([pr(27, 'Closes: ' + a + ' AC1'), pr(28, 'Closes: ' + b + ' AC1')]);
    const seen: Array<WorktreeDependentsScan | undefined> = [];
    const hooks = retiring(deps, []);
    const sweep: MergeCloseDeps = {
      ...hooks,
      cleanupMerged: async (store, ids, dryRun, scan) => {
        seen.push(scan);
        if (!hooks.cleanupMerged) throw new Error('missing cleanup hook');
        return hooks.cleanupMerged(store, ids, dryRun);
      },
    };
    for (const dryRun of [true, true, false]) {
      const result = await sweepMergedClosures(root, { force: true, dryRun }, sweep);
      expect(result.hooks?.lifecycle?.map((r) => r.taskId)).toEqual([a, b]);
    }
    expect(seen).toHaveLength(6);
    expect(seen[0]).toBeDefined();
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).toBeDefined();
    expect(seen[2]).toBe(seen[3]);
    expect(seen[2]).not.toBe(seen[0]);
    expect(seen.slice(4)).toEqual([undefined, undefined]);
  });

  it('stores no receipt while a step fails or the worktree is kept, and retries it (T15063 review)', async () => {
    const calls: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(30, 'Closes: ' + id + ' AC1')]);
    const base = retiring(deps, calls);
    let attempt = 0;
    const flaky: MergeCloseDeps = {
      ...base,
      endTaskSessions: async (root_, taskIds, dryRun) => {
        attempt++;
        if (attempt === 1) throw new Error('session store busy');
        return (base.endTaskSessions as NonNullable<MergeCloseDeps['endTaskSessions']>)(
          root_,
          taskIds,
          dryRun,
        );
      },
      cleanupMerged: async (root_, taskIds, dryRun) => {
        const result = await (base.cleanupMerged as NonNullable<MergeCloseDeps['cleanupMerged']>)(
          root_,
          taskIds,
          dryRun,
        );
        // The second attempt keeps the worktree; only the third removes it.
        return attempt === 2
          ? {
              ...result,
              worktrees: result.worktrees.map((w) => ({
                ...w,
                removed: false,
                reason: 'task lock held',
              })),
            }
          : result;
      },
    };
    const first = await sweepMergedClosures(root, { force: true }, flaky);
    expect(first.closed).toEqual([id]);
    expect(first.hooks?.lifecycle?.[0]?.pending).toEqual(['session end: session store busy']);
    expect(await lifecycleRows(id)).toHaveLength(0);

    const second = await sweepMergedClosures(root, { force: true }, flaky);
    expect(second.hooks?.lifecycle?.[0]?.pending).toEqual(['worktree kept: task lock held']);
    expect(await lifecycleRows(id)).toHaveLength(0);

    const third = await sweepMergedClosures(root, { force: true }, flaky);
    expect(third.hooks?.lifecycle?.[0]?.pending).toBeUndefined();
    expect(await lifecycleRows(id)).toHaveLength(1);

    calls.length = 0;
    await sweepMergedClosures(root, { force: true }, flaky);
    expect(calls).toEqual([]);
  });

  it('records a failed worker stop as pending and stores no receipt (T15063 review)', async () => {
    const calls: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(31, 'Closes: ' + id + ' AC1')]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...retiring(deps, calls),
        endTaskWorkers: async () => {
          throw new Error('ps failed');
        },
      },
    );
    expect(result.hooks?.lifecycle?.[0]).toMatchObject({
      workersSignalled: [],
      pending: ['worker stop: ps failed'],
    });
    // T16366: its session and worktree stay with a worker that may still run.
    expect(calls).toEqual([]);
    expect(await lifecycleRows(id)).toHaveLength(0);
  });

  it('records why worktree cleanup did not run, and still ends the worker and sessions (T15063)', async () => {
    const calls: string[] = [];
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(29, 'Closes: ' + id + ' AC1')]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...retiring(deps, calls), canCleanup: () => false },
    );
    expect(calls).toEqual(['stop:' + id + ':false', 'end:' + id + ':false']);
    expect(result.hooks?.lifecycle?.[0]).toMatchObject({
      taskId: id,
      sessionsEnded: ['ses-' + id],
      cleanupSkipped: expect.stringMatching(/cleanup is off .*merge sweep only.*holdRemoval/),
    });
    expect(result.hooks?.lifecycle?.[0]?.worktree).toBeUndefined();
  });
});

describe('a sweep never skips merged PRs past one page (T14101, council review)', () => {
  /** `count` merged PRs, a minute apart, newest last; PR 1000+i names task `taskOf(i)` when given. */
  function many(count: number, body: (i: number) => string = () => 'no task'): MergedPrRecord[] {
    return Array.from({ length: count }, (_, i) =>
      pr(1000 + i, body(i), green, new Date(Date.UTC(2026, 9, 28, 0, i)).toISOString()),
    );
  }

  /** gh's behaviour: the window's newest page first, at most one page per call. */
  function windowed(all: MergedPrRecord[]): MergeCloseDeps['listMergedPrs'] {
    return async (_root, since, until) =>
      all
        .filter((p) => p.mergedAt >= since && (until === undefined || p.mergedAt <= until))
        .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
        // gh's page: a fixed 50 rows, whatever the sweep's own constant says.
        .slice(0, 50);
  }

  it('council red test (T14121): a 50-row page over 60 merged PRs never drops the PR carrying Closes:', async () => {
    const id = await seedTask(['only criterion']);
    // gh returns the newest 50; PR #1003 is older than every returned PR.
    const all = many(60, (i) => (i === 3 ? `Closes: ${id} AC1` : 'no task'));
    const { deps } = fakeDeps(all);
    const sweep = { ...deps, listMergedPrs: windowed(all) };
    const since = '2026-10-27T00:00:00.000Z';
    const first = await sweepMergedClosures(root, { force: true, since }, sweep);
    const second = await sweepMergedClosures(root, { force: true }, sweep);
    expect([...first.closed, ...second.closed]).toEqual([id]);
  });

  it('pages through more than 50 PRs merged between sweeps and closes every task', async () => {
    const ids = [await seedTask(['a']), await seedTask(['b', 'c'])];
    // The two task PRs are the OLDEST of 120, below the first page.
    const lines = [`Closes: ${ids[0]} AC1`, `Closes: ${ids[1]} AC1,AC2`];
    const all = many(120, (i) => lines[i] ?? 'no task');
    const { deps } = fakeDeps(all);
    const result = await sweepMergedClosures(
      root,
      { force: true, since: '2026-10-27T00:00:00.000Z' },
      { ...deps, listMergedPrs: windowed(all) },
    );
    expect(result.prs).toHaveLength(120);
    expect(result.closed.sort()).toEqual([...ids].sort());
    expect(result.truncated).toBeUndefined();
  });

  it('past the page budget it reports truncated and reads the rest first next time', async () => {
    const total = MERGE_SWEEP_PR_LIMIT * MERGE_SWEEP_MAX_PAGES + 20;
    const id = await seedTask(['only criterion']);
    const all = many(total, (i) => (i === 0 ? `Closes: ${id} AC1` : 'no task'));
    const { deps } = fakeDeps(all);
    // T14214: neither sweep passes --since, so the first reads back
    // MERGE_SWEEP_LOOKBACK_MS from the sweep's clock. The clock is anchored to
    // the fixture's merge dates (2026-10-28), never the wall clock: from
    // 2026-11-04 a wall-clock lookback starts after PR #1000 and drops it.
    const sweep = {
      ...deps,
      listMergedPrs: windowed(all),
      now: () => Date.UTC(2026, 9, 29),
    };
    const first = await sweepMergedClosures(root, { force: true }, sweep);
    // Each page after the first repeats its boundary PR (the window is inclusive).
    expect(first.truncated?.read).toBeGreaterThan(
      MERGE_SWEEP_PR_LIMIT * (MERGE_SWEEP_MAX_PAGES - 1),
    );
    expect(first.truncated?.read).toBeLessThan(total);
    expect(first.closed).toEqual([]);
    const second = await sweepMergedClosures(root, { force: true }, sweep);
    expect(second.closed).toEqual([id]);
    expect(second.truncated).toBeUndefined();
  });
});

describe('satisfies comes only from an independent verdict on the merged head (T14122, D11211)', () => {
  it('a missing, unmet or stale verdict closes nothing and says which criterion', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const merged = pr(30, `Closes: ${id} AC1,AC2`);
    const head = merged.headRefOid ?? '';
    const cases: Array<[ReviewVerdict[], RegExp]> = [
      [[], /AC1: no verdict on head \w+; AC2: no verdict on head \w+/],
      [
        [verdict(id, 30, 'AC1', head, 'met'), verdict(id, 30, 'AC2', head, 'unmet')],
        /AC2: reviewed unmet on head/,
      ],
      [
        [verdict(id, 30, 'AC1', head, 'met'), verdict(id, 30, 'AC2', 'f'.repeat(40), 'met')],
        /AC2: no verdict on head \w+ \(latest is for fffffff\)/,
      ],
    ];
    for (const [verdicts, reason] of cases) {
      const { deps, calls } = fakeDeps([merged]);
      const result = await sweepMergedClosures(
        root,
        { force: true },
        { ...deps, reviewVerdicts: async () => verdicts },
      );
      expect(result.closed).toEqual([]);
      expect(waitingOn(result)).toMatch(reason);
      expect(calls.record).toHaveLength(0);
    }
  });

  it('a verdict carried from an older head shows in the sweep outcome with both heads and the patch-id (T14908)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(36, `Closes: ${id} AC1`);
    const head = merged.headRefOid ?? '';
    const old = 'e'.repeat(40);
    const carried = {
      ...verdict(id, 36, 'AC1', head, 'met'),
      carriedFrom: { headSha: old, patchId: 'p'.repeat(40), contentSha256: 'c'.repeat(64) },
    };
    const { deps } = fakeDeps([merged]);
    const asked: Array<{ record?: boolean } | undefined> = [];
    const result = await sweepMergedClosures(
      root,
      { force: true, dryRun: true },
      {
        ...deps,
        reviewVerdicts: async (_s, _t, _p, _h, opts) => {
          asked.push(opts);
          return [carried];
        },
      },
    );
    // A dry run reads carries without writing their audit rows.
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((o) => o?.record === false)).toBe(true);
    const outcome = result.prs.flatMap((p) => p.outcomes).find((o) => o.taskId === id);
    expect(outcome?.carried).toEqual([
      {
        ac: 'AC1',
        verdictId: carried.id,
        fromHeadSha: old,
        toHeadSha: head,
        patchId: 'p'.repeat(40),
      },
    ]);
  });

  it("a verdict by the task's own author does not count", async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(34, `Closes: ${id} AC1`);
    const own = {
      ...verdict(id, 34, 'AC1', merged.headRefOid ?? '', 'met'),
      reviewer: { sessionId: 'ses_author', agentId: null },
    };
    const { deps } = fakeDeps([merged]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, reviewVerdicts: async () => [own] },
    );
    expect(result.closed).toEqual([]);
    expect(waitingOn(result)).toMatch(/AC1: reviewed by the task's own author/);
  });

  it('a later met verdict that answers the earlier unmet one closes (T14128)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(31, `Closes: ${id} AC1`);
    const head = merged.headRefOid ?? '';
    const unmet = verdict(id, 31, 'AC1', head, 'unmet', '2026-10-28T08:00:00Z');
    const answering = {
      ...verdict(id, 31, 'AC1', head, 'met', '2026-10-28T09:00:00Z'),
      answers: unmet.id,
    };
    const { deps } = fakeDeps([merged]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, reviewVerdicts: async () => [unmet, answering] },
    );
    expect(result.closed).toEqual([id]);
  });

  it('a later met that does not answer the unmet one closes nothing (review shopping, T14128)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(35, `Closes: ${id} AC1`);
    const head = merged.headRefOid ?? '';
    // T14825: a later met from the SAME reviewer now supersedes their own unmet, so review
    // shopping is the case where the later met comes from a different reviewer.
    const verdicts = [
      verdict(id, 35, 'AC1', head, 'unmet', '2026-10-28T08:00:00Z'),
      {
        ...verdict(id, 35, 'AC1', head, 'met', '2026-10-28T09:00:00Z'),
        reviewer: { sessionId: 'ses_other_reviewer', agentId: 'other-reviewer' },
      },
    ];
    const { deps, calls } = fakeDeps([merged]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, reviewVerdicts: async () => verdicts },
    );
    expect(result.closed).toEqual([]);
    expect(waitingOn(result)).toMatch(/does not answer unmet verdict/);
    expect(calls.record).toHaveLength(0);
  });

  it("the same reviewer's later met supersedes their own unmet and closes (T14825)", async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(36, `Closes: ${id} AC1`);
    const head = merged.headRefOid ?? '';
    const verdicts = [
      verdict(id, 36, 'AC1', head, 'unmet', '2026-10-28T08:00:00Z'),
      verdict(id, 36, 'AC1', head, 'met', '2026-10-28T09:00:00Z'),
    ];
    const { deps } = fakeDeps([merged]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, reviewVerdicts: async () => verdicts },
    );
    expect(result.closed).toEqual([id]);
  });

  it('without the review module nothing closes', async () => {
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(32, `Closes: ${id} AC1`)]);
    const { reviewVerdicts: _unset, ...withoutReview } = deps;
    const result = await sweepMergedClosures(root, { force: true }, withoutReview);
    expect(result.closed).toEqual([]);
    expect(waitingOn(result)).toMatch(/AC1: no verdict on head/);
  });

  it('a one-PR refresh posts the status of that open PR only and binds nothing (T14817)', async () => {
    const id = await seedTask(['only criterion']);
    const other = await seedTask(['only criterion']);
    const mine = { ...pr(34, `Closes: ${id} AC1`, []), mergedAt: '' };
    const theirs = { ...pr(35, `Closes: ${other} AC1`, []), mergedAt: '' };
    const { deps, calls } = fakeDeps([], [], [mine, theirs]);
    const sweep = {
      ...deps,
      viewPr: async (_root: string, n: number) =>
        [mine, theirs].find((p) => p.number === n) ?? null,
      reviewVerdicts: async () => [],
    };
    const result = await sweepMergedClosures(root, { prNumbers: [34] }, sweep);
    expect(result.openChecks?.map((c) => c.prNumber)).toEqual([34]);
    expect(calls.statuses.map((c) => c.sha)).toEqual([mine.headRefOid]);
    expect(calls.statuses[0]?.state).toBe('pending');
    expect(await mergeRows(id)).toHaveLength(0);
    expect(calls.complete).toHaveLength(0);
  });

  it('a refresh that finds the sweep lock held waits for it instead of being dropped (T14817)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(36, `Closes: ${id} AC1`, []), mergedAt: '' };
    const { deps, calls } = fakeDeps([], [], [open]);
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    const base = { ...deps, viewPr: async () => open, reviewVerdicts: async () => [] };
    const dropped = await sweepMergedClosures(root, { prNumbers: [36] }, base);
    expect(dropped.skippedReason).toMatch(/another merge sweep is running/);
    expect(calls.statuses).toHaveLength(0);
    let slept = 0;
    const waiting = {
      ...base,
      sleep: async () => {
        slept++;
        if (slept === 2) release?.();
      },
    };
    const refreshed = await sweepMergedClosures(
      root,
      { prNumbers: [36], waitForLockMs: 60_000 },
      waiting,
    );
    expect(slept).toBe(2);
    expect(refreshed.swept).toBe(true);
    expect(calls.statuses).toHaveLength(1);
  });

  it('a refresh gives up after its wait when the lock never frees (T14817)', async () => {
    const release = acquireMergeSweepLock(root);
    const { deps } = fakeDeps([], [], []);
    let slept = 0;
    const result = await sweepMergedClosures(
      root,
      { prNumbers: [37], waitForLockMs: 6_000 },
      { ...deps, sleep: async () => void slept++ },
    );
    expect(slept).toBe(3);
    expect(result.skippedReason).toMatch(/another merge sweep is running/);
    release?.();
  });

  it('the status says when it was judged; a stale-head verdict leaves it pending; a re-judge posts nothing new (T14817)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(38, `Closes: ${id} AC1`, []), mergedAt: '' };
    const { deps, calls, world } = fakeDeps([], [], [open]);
    world.now = Date.parse('2026-12-10T16:45:30Z');
    const stale = [verdict(id, 38, 'AC1', 'f'.repeat(40), 'met')];
    const sweep = { ...deps, reviewVerdicts: async () => stale };
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(1);
    expect(calls.statuses[0]?.state).toBe('pending');
    expect(calls.statuses[0]?.description).toMatch(/ \(judged 2026-12-10 16:45Z\)$/);
    expect(calls.statuses[0]?.description.length).toBeLessThanOrEqual(140);
    world.now += 60 * 60_000;
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(1);
  });

  it('checks open PRs before merge: a pending status names the gap, green once verified, posted once each', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const open = { ...pr(33, `Closes: ${id} AC1,AC2`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    let verdicts: ReviewVerdict[] = [verdict(id, 33, 'AC1', head, 'met')];
    const { deps, calls } = fakeDeps([], [], [open]);
    const sweep = { ...deps, reviewVerdicts: async () => verdicts };
    const first = await sweepMergedClosures(root, { force: true }, sweep);
    expect(first.openChecks?.[0]).toMatchObject({ prNumber: 33, state: 'pending' });
    expect(calls.statuses[0]?.description).toMatch(/AC2: no verdict on head/);
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(1);
    verdicts = [...verdicts, verdict(id, 33, 'AC2', head, 'met')];
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.map((c) => c.state)).toEqual(['pending', 'success']);
  });

  it('posts pending while no verdict exists and failure only once a criterion is reviewed unmet (T15041)', async () => {
    const id = await seedTask(['first criterion', 'second criterion']);
    const open = { ...pr(41, `Closes: ${id} AC1,AC2`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    let verdicts: ReviewVerdict[] = [];
    const { deps, calls } = fakeDeps([], [], [open]);
    const sweep = { ...deps, reviewVerdicts: async () => verdicts };
    const none = await sweepMergedClosures(root, { force: true }, sweep);
    expect(none.openChecks?.[0]).toMatchObject({ prNumber: 41, state: 'pending' });
    expect(calls.statuses.at(-1)?.state).toBe('pending');
    expect(calls.statuses.at(-1)?.description).toMatch(/AC1: no verdict on head.*AC2: no verdict/);
    // one criterion unmet, the other still unreviewed: a real red, and the unmet reason comes first
    verdicts = [verdict(id, 41, 'AC1', head, 'unmet')];
    const unmet = await sweepMergedClosures(root, { force: true }, sweep);
    expect(unmet.openChecks?.[0]).toMatchObject({ state: 'failure' });
    expect(calls.statuses.at(-1)?.description).toMatch(/^\S+ AC1: reviewed unmet on head/);
    expect(calls.statuses.map((c) => c.state)).toEqual(['pending', 'failure']);
  });

  it('refuses a Closes: line naming an epic or an already-closed task before merge (T14995 AC6)', async () => {
    const closed = await seedTask(['only criterion']);
    await env.accessor.updateTaskFields(closed, { status: 'done', pipelineStage: 'contribution' });
    const epic = await seedTask(['only criterion']);
    await env.accessor.updateTaskFields(epic, { type: 'epic' });
    const onClosed = { ...pr(39, `Closes: ${closed} AC1`, []), mergedAt: '' };
    const onEpic = { ...pr(40, `Closes: ${epic} AC1`, []), mergedAt: '' };
    const verdicts = [
      verdict(closed, 39, 'AC1', onClosed.headRefOid ?? '', 'met'),
      verdict(epic, 40, 'AC1', onEpic.headRefOid ?? '', 'met'),
    ];
    const { deps, calls } = fakeDeps([], [], [onClosed, onEpic]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        reviewVerdicts: async (_r, taskId) => verdicts.filter((v) => v.taskId === taskId),
      },
    );
    expect(result.openChecks?.map((c) => [c.prNumber, c.state])).toEqual([
      [39, 'failure'],
      [40, 'failure'],
    ]);
    const said = calls.statuses.map((s) => s.description).join(' | ');
    expect(said).toMatch(new RegExp(`${closed} is already done`));
    expect(said).toMatch(new RegExp(`${epic} is an epic`));
  });

  it('the pre-merge status waits for a reviewer the PR names; a withdrawal releases it (T14806 AC2)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(35, `Closes: ${id} AC1\nReviewer: AxiomDev`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    let verdicts: ReviewVerdict[] = [verdict(id, 35, 'AC1', head, 'met')];
    const { deps, calls } = fakeDeps([], [], [open]);
    const sweep = { ...deps, reviewVerdicts: async () => verdicts };
    const first = await sweepMergedClosures(root, { force: true }, sweep);
    expect(first.openChecks?.[0]).toMatchObject({ prNumber: 35, state: 'pending' });
    expect(calls.statuses.at(-1)?.description).toMatch(/waiting for named reviewer axiomdev/);
    // the named agent's own met verdict on the head releases it ("AxiomDev" matches axiom-dev)
    verdicts = [
      ...verdicts,
      {
        ...verdict(id, 35, 'AC1', head, 'met'),
        id: 'v2',
        reviewer: { sessionId: 's2', agentId: 'axiom-dev' },
      },
    ];
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.at(-1)?.state).toBe('success');
    // a withdrawal wins over the body line
    verdicts = [verdict(id, 35, 'AC1', head, 'met')];
    const { recordReviewRequest } = await import('../review-request.js');
    await recordReviewRequest(root, {
      taskId: id,
      prNumber: 35,
      reviewer: 'axiom-dev',
      withdraw: true,
      reason: 'reassigned',
    });
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.at(-1)?.state).toBe('success');
  });

  it('never goes green when stored reviewers cannot be read, or the line cannot be parsed, or the reviewer is the author (T14806 review)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(36, `Closes: ${id} AC1\nReviewer: axiom-dev`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    const met = [
      verdict(id, 36, 'AC1', head, 'met'),
      {
        ...verdict(id, 36, 'AC1', head, 'met'),
        id: 'v-axiom',
        reviewer: { sessionId: 's2', agentId: 'axiom-dev' },
      },
    ];
    const { deps, calls } = fakeDeps([], [], [open]);
    const base = { ...deps, reviewVerdicts: async () => met };
    // a failing read of the stored reviewers holds the PR even though the body names a met reviewer
    await sweepMergedClosures(
      root,
      { force: true },
      {
        ...base,
        reviewerState: async () => {
          throw new Error('audit log locked');
        },
      },
    );
    expect(calls.statuses.at(-1)?.state).toBe('failure');
    expect(calls.statuses.at(-1)?.description).toMatch(/could not be read.*audit log locked/);
    // readable again: the named reviewer's met verdict releases it
    await sweepMergedClosures(root, { force: true }, base);
    expect(calls.statuses.at(-1)?.state).toBe('success');
    // the named reviewer is an author: held even with their met verdict
    await sweepMergedClosures(
      root,
      { force: true },
      { ...base, authorAgents: async () => ['axiomdev'] },
    );
    expect(calls.statuses.at(-1)?.state).toBe('failure');
    expect(calls.statuses.at(-1)?.description).toMatch(/is an author of this change/);
    // an unparseable Reviewer line holds
    const odd = { ...open, body: `Closes: ${id} AC1\nReviewer = axiom-dev` };
    const oddDeps = fakeDeps([], [], [odd]);
    await sweepMergedClosures(
      root,
      { force: true },
      { ...oddDeps.deps, reviewVerdicts: async () => met },
    );
    expect(oddDeps.calls.statuses.at(-1)?.description).toMatch(/unparseable reviewer line/);
  });

  it('re-posts a cached status that another store overwrote on GitHub (T14722)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(34, `Closes: ${id} AC1`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    const { deps, calls, world } = fakeDeps([], [], [open]);
    const sweep = { ...deps, reviewVerdicts: async () => [verdict(id, 34, 'AC1', head, 'met')] };
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.map((c) => c.state)).toEqual(['success']);
    // Another store's sweep posted a FAIL over it: the cache key still matches.
    world.remoteStatus = { state: 'failure', description: `${id} AC1: no verdict on head` };
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.map((c) => c.state)).toEqual(['success', 'success']);
    // GitHub shows ours again: nothing to post.
    world.remoteStatus = undefined;
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(2);
  });
});

describe('a merge whose own CI run was cancelled waits, and is rerun once (T14101)', () => {
  const ciRefusal = "Required CI on PR #40's merge commit is not green: CI: cancelled";

  it('waits, reruns the cancelled run once, and closes once a run is green', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(40, `Closes: ${id} AC1`)]);
    world.recordRefusal = ciRefusal;
    world.mergeRun = { runId: 77, status: 'completed', conclusion: 'cancelled' };
    const first = await sweepMergedClosures(root, { force: true }, deps);
    expect(first.prs[0]?.outcomes[0]).toMatchObject({ action: 'waiting', reason: /reran run 77/ });
    expect([first.waiting, first.reran]).toEqual([1, 1]);
    expect(calls.comments).toHaveLength(0);
    // The PR is past the cursor, but the waiting list brings it back.
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(Object.keys(state.waiting)).toEqual(['40']);
    // gh lists nothing new: only the waiting list can bring PR #40 back.
    const laterSweeps = { ...deps, listMergedPrs: async () => [] };
    world.mergeRun = { runId: 78, status: 'in_progress', conclusion: null };
    world.now += HOUR * 7; // past any backoff
    const second = await sweepMergedClosures(root, { force: true }, laterSweeps);
    expect(second.prs[0]?.outcomes[0]?.action).toBe('waiting');
    // A wait on the merge's own CI resolves itself: never commented.
    expect(calls.comments).toHaveLength(0);
    world.recordRefusal = null;
    world.now += HOUR * 7;
    const third = await sweepMergedClosures(root, { force: true }, laterSweeps);
    expect(third.closed).toEqual([id]);
    expect(calls.reruns).toEqual([77]);
    const after = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(after.waiting).toEqual({});
  });

  it('a run for one PR brings its waiting entry up to date, then drops it (T16543)', async () => {
    const id = await seedTask(['only criterion']);
    const other = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(48, `Closes: ${id} AC1`), pr(49, `Closes: ${other} AC1`)]);
    world.recordRefusal = ciRefusal;
    world.mergeRun = { runId: 81, status: 'in_progress', conclusion: null };
    await sweepMergedClosures(root, { force: true }, deps);
    const file = join(root, '.cleo', 'merge-sweep.json');
    const waiting = () => JSON.parse(readFileSync(file, 'utf-8')).waiting;
    expect(Object.keys(waiting())).toEqual(['48', '49']);
    // As a sweep leaves a PR it had no time for.
    const state = JSON.parse(readFileSync(file, 'utf-8'));
    state.waiting['48'].lines = [];
    writeFileSync(file, JSON.stringify(state));
    await sweepMergedClosures(root, { prNumbers: [48] }, deps);
    expect(waiting()['48'].lines).toEqual([{ taskId: id, acs: ['AC1'] }]);
    world.recordRefusal = null;
    await sweepMergedClosures(root, { prNumbers: [48], dryRun: true }, deps);
    expect(Object.keys(waiting())).toEqual(['48', '49']);
    const closed = await sweepMergedClosures(root, { prNumbers: [48] }, deps);
    expect(closed.closed).toEqual([id]);
    expect(Object.keys(waiting())).toEqual(['49']);
  });

  it('reruns a merge commit at most once, ever', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(41, `Closes: ${id} AC1`)]);
    world.recordRefusal = ciRefusal;
    world.mergeRun = { runId: 80, status: 'completed', conclusion: 'cancelled' };
    await sweepMergedClosures(root, { force: true }, deps);
    world.mergeRun = { runId: 81, status: 'completed', conclusion: 'cancelled' };
    const again = await sweepMergedClosures(root, { force: true }, deps);
    expect(again.prs[0]?.outcomes[0]?.reason).toMatch(/one rerun is done/);
    expect(again.reran).toBe(0);
    expect(calls.reruns).toEqual([80]);
  });

  it('a failed merge run is never rerun: the refusal is real and is commented', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(42, `Closes: ${id} AC1`)]);
    world.recordRefusal = "Required CI on PR #42's merge commit is not green: CI: failure";
    world.mergeRun = { runId: 90, status: 'completed', conclusion: 'failure' };
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.refused[0]?.reason).toMatch(/CI: failure/);
    // T14434: it names the commands that close the task, never `done --plan`
    // (which offers the refused ci:<pr> again).
    expect(result.refused[0]?.reason).toContain(
      `cleo verify ${id} --gate testsPassed --evidence tool:test-affected`,
    );
    expect(result.refused[0]?.reason).toContain(`cleo complete ${id}`);
    expect(result.refused[0]?.reason).toContain(
      `cd ${root} && CLEO_PROJECT_ROOT=${root} CLEO_EVIDENCE_GIT_ROOT=${root}`,
    );
    expect(result.refused[0]?.reason).not.toMatch(/--plan/);
    expect([result.waiting, result.reran]).toEqual([0, 0]);
    expect(calls.reruns).toEqual([]);
    expect(calls.comments).toHaveLength(1);
  });

  it('T14434: a failed merge run waits while a green head run will stand in, and is not rerun', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(44, `Closes: ${id} AC1`)]);
    world.recordRefusal = `Required CI on PR #44's merge commit is not green: CI: failure. Next: ${CURRENT_HEAD_STAND_IN_OPEN}; verify again once origin/main HEAD's CI is green.`;
    world.mergeRun = { runId: 91, status: 'completed', conclusion: 'failure' };
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.prs[0]?.outcomes[0]).toMatchObject({
      action: 'waiting',
      reason: /waiting for a green CI run on the default branch's head.*cleo done --from-merge 44/,
    });
    expect([result.refused.length, result.waiting, result.reran]).toEqual([0, 1, 0]);
    expect(calls.reruns).toEqual([]);
  });

  it('reruns are opt-in: CLEO_MERGE_SWEEP_RERUN=1, and never inside a CI job', () => {
    const prior = { flag: process.env['CLEO_MERGE_SWEEP_RERUN'], ci: process.env['CI'] };
    delete process.env['CLEO_MERGE_SWEEP_RERUN'];
    delete process.env['CI'];
    try {
      expect(defaultMergeCloseDeps.canRerun()).toBe(false);
      process.env['CLEO_MERGE_SWEEP_RERUN'] = '1';
      expect(defaultMergeCloseDeps.canRerun()).toBe(true);
      process.env['CI'] = 'true';
      expect(defaultMergeCloseDeps.canRerun()).toBe(false);
    } finally {
      if (prior.flag === undefined) delete process.env['CLEO_MERGE_SWEEP_RERUN'];
      else process.env['CLEO_MERGE_SWEEP_RERUN'] = prior.flag;
      if (prior.ci === undefined) delete process.env['CI'];
      else process.env['CI'] = prior.ci;
    }
  });

  it('where it may not rerun, the PR waits and is reported', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(43, `Closes: ${id} AC1`)]);
    world.recordRefusal = ciRefusal;
    world.mergeRun = { runId: 95, status: 'completed', conclusion: 'skipped' };
    world.canRerun = false;
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.prs[0]?.outcomes[0]).toMatchObject({
      action: 'waiting',
      reason: /gh run rerun 95.*CLEO_MERGE_SWEEP_RERUN=1/,
    });
    expect([result.waiting, result.reran]).toEqual([1, 0]);
    expect(calls.reruns).toEqual([]);
  });
});

describe("a task closes only after the merge commit's own main CI finished green (T14874)", () => {
  const RUN = 'https://github.com/owner/self/actions/runs/';

  it.each([
    ['queued', null],
    ['in_progress', null],
  ])('a %s merge-commit run waits, names the run url and closes nothing', async (status) => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(60, `Closes: ${id} AC1`)]);
    world.recordRefusal = "Required CI on PR #60's merge commit is not green: CI: pending";
    world.mergeRun = { runId: 600, status, conclusion: null, url: `${RUN}600` };
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.prs[0]?.outcomes[0]).toMatchObject({ action: 'waiting' });
    expect(waitingOn(result)).toContain(`${RUN}600`);
    expect([result.closed, result.refused, calls.complete]).toEqual([[], [], []]);
  });

  it('a cancelled merge-commit run waits with its run url, unrerun where reruns are off', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(61, `Closes: ${id} AC1`)]);
    world.recordRefusal = "Required CI on PR #61's merge commit is not green: CI: cancelled";
    world.mergeRun = { runId: 610, status: 'completed', conclusion: 'cancelled', url: `${RUN}610` };
    world.canRerun = false;
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(waitingOn(result)).toContain(`${RUN}610`);
    expect([result.closed, calls.complete, calls.reruns]).toEqual([[], [], []]);
  });

  it('a missing merge-commit run waits and closes nothing', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(62, `Closes: ${id} AC1`)]);
    world.recordRefusal = "Required CI on PR #62's merge commit is not green: CI: not found";
    world.mergeRun = null;
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(waitingOn(result)).toMatch(/no CI run on merge commit .* yet/);
    expect([result.closed, calls.complete]).toEqual([[], []]);
  });

  it('a failed merge-commit run refuses with its run url and the fix', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(63, `Closes: ${id} AC1`)]);
    world.recordRefusal = "Required CI on PR #63's merge commit is not green: CI: failure";
    world.mergeRun = { runId: 630, status: 'completed', conclusion: 'failure', url: `${RUN}630` };
    const result = await sweepMergedClosures(root, { force: true }, deps);
    const reason = result.refused[0]?.reason ?? '';
    expect(reason).toContain(`${RUN}630`);
    expect(reason).toContain(`cleo complete ${id}`);
    expect([result.closed, calls.complete]).toEqual([[], []]);
    expect(calls.comments[0]?.body).toContain(`${RUN}630`);
  });

  it('the default reader asks gh for the run url', async () => {
    vi.mocked(execFileSync).mockImplementationOnce(() =>
      JSON.stringify([
        { databaseId: 640, status: 'in_progress', conclusion: null, url: `${RUN}640` },
      ]),
    );
    expect(await defaultMergeCloseDeps.mergeCiRun(root, 'a'.repeat(40), 'ci.yml')).toEqual({
      runId: 640,
      status: 'in_progress',
      conclusion: null,
      url: `${RUN}640`,
    });
    const args = vi.mocked(execFileSync).mock.calls.at(-1)?.[1] ?? [];
    expect(args).toContain('databaseId,status,conclusion,url');
  });
});

describe("the merge run is found by the required check's workflow, not its name (T14535)", () => {
  it('uses only PR-side required checks for the merge sweep and train precheck (T14602)', async () => {
    const prior = process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    try {
      writeFileSync(
        join(root, '.cleo', 'project-context.json'),
        JSON.stringify({
          release: {
            prRequiredWorkflows: [
              { name: 'PR checks', app: 'github-actions', event: 'pull_request' },
              { name: 'Main gate', app: 'github-actions', event: 'push' },
              'Shared check',
            ],
          },
        }),
      );
      expect(await defaultMergeCloseDeps.requiredChecks(root)).toEqual([
        'PR checks',
        'Shared check',
      ]);
      expect(await defaultMergeCloseDeps.requiredChecks(root, 'push')).toEqual([
        'Main gate',
        'Shared check',
      ]);
    } finally {
      if (prior === undefined) delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
      else process.env['CLEO_PR_REQUIRED_WORKFLOWS'] = prior;
    }
  });

  const ciRefusal = "Required CI on PR #45's merge commit is not green: PR checks: pending";
  /** A green head whose required check "PR checks" is a job of workflow "CI". */
  const prChecks: GhPrViewPayload['statusCheckRollup'] = [
    { name: 'PR checks', workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' },
  ];

  it.each([
    'cancelled',
    'pending',
    'failure',
  ] as const)('a %s merge waits on the push workflow when its PR check is in a separate workflow (T14611)', async (state) => {
    const id = await seedTask(['only criterion']);
    const { deps, calls, world } = fakeDeps([pr(45, `Closes: ${id} AC1`, prChecks)]);
    const prior = process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({
        release: {
          prRequiredWorkflows: [
            {
              name: 'PR checks',
              app: 'github-actions',
              workflow: '.github/workflows/pr-only.yml',
              event: 'pull_request',
            },
            {
              name: 'Main gate',
              app: 'github-actions',
              workflow: '.github/workflows/main-only.yml',
              event: 'push',
            },
          ],
        },
      }),
    );
    const asked: string[] = [];
    world.recordRefusal = ciRefusal;
    world.mergeRun = {
      runId: 99,
      status: state === 'pending' ? 'in_progress' : 'completed',
      conclusion: state === 'pending' ? null : state,
    };
    try {
      const result = await sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          requiredChecks: defaultMergeCloseDeps.requiredChecks,
          requiredCheckWorkflow: defaultMergeCloseDeps.requiredCheckWorkflow,
          mergeCiRun: async (_root, _sha, workflow) => {
            asked.push(workflow);
            return workflow === 'main-only.yml' ? world.mergeRun : null;
          },
        },
      );
      // A failure refuses for good, so it is asked anew first (T16533).
      expect(asked).toEqual(Array(state === 'failure' ? 2 : 1).fill('main-only.yml'));
      expect(result.prs[0]?.outcomes[0]).toMatchObject({
        action: state === 'failure' ? 'refused' : 'waiting',
        reason: expect.stringContaining('main-only.yml'),
      });
      expect(calls.reruns).toEqual(state === 'cancelled' ? [99] : []);
    } finally {
      if (prior === undefined) delete process.env['CLEO_PR_REQUIRED_WORKFLOWS'];
      else process.env['CLEO_PR_REQUIRED_WORKFLOWS'] = prior;
    }
  });

  it.each([
    ['.github/workflows/ci.yml', 'ci.yml'],
    ['ci.yaml', 'ci.yaml'],
    ['CI / checks', 'CI / checks'],
  ])('the default resolves workflow %s as %s, with a check-name fallback', async (workflow, expected) => {
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({
        release: {
          prRequiredWorkflows: [{ name: 'PR checks', app: 'github-actions', workflow }],
        },
      }),
    );
    const workflowOf = defaultMergeCloseDeps.requiredCheckWorkflow;
    expect(await workflowOf?.(root, 'PR checks')).toBe(expected);
    expect(await workflowOf?.(root, 'CI')).toBe('CI');
  });

  it('a check "PR checks" inside workflow "CI" waits on, then closes after, the CI run', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(45, `Closes: ${id} AC1`, prChecks)]);
    const asked: string[] = [];
    const byWorkflow: MergeCloseDeps = {
      ...deps,
      requiredChecks: async () => ['PR checks'],
      requiredCheckWorkflow: async (_root, check) => (check === 'PR checks' ? 'ci.yml' : check),
      mergeCiRun: async (_root, _sha, workflow) => {
        asked.push(workflow);
        return workflow === 'ci.yml'
          ? world.mergeRun
          : { error: `could not find any workflows named ${workflow}` };
      },
    };
    world.recordRefusal = ciRefusal;
    world.mergeRun = { runId: 99, status: 'in_progress', conclusion: null };
    const first = await sweepMergedClosures(root, { force: true }, byWorkflow);
    expect(asked).toEqual(['ci.yml']);
    expect(first.prs[0]?.outcomes[0]).toMatchObject({
      action: 'waiting',
      reason: /ci\.yml on merge commit .* is in_progress/,
    });
    world.mergeRun = { runId: 99, status: 'completed', conclusion: 'success' };
    world.recordRefusal = null;
    world.now += HOUR * 7;
    const second = await sweepMergedClosures(root, { force: true }, byWorkflow);
    expect(second.closed).toEqual([id]);
  });

  it.each([
    ['PR checks', 'could not find any workflows named PR checks'],
    ['missing.yml', 'HTTP 404: workflow missing.yml not found on the default branch'],
    [
      'missing.yml',
      'HTTP 404: Not Found (https://api.github.com/repos/o/r/actions/workflows/missing.yml)',
    ],
  ])('gh failing to find workflow %s refuses with a config fix: %s', async (workflow, error) => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(46, `Closes: ${id} AC1`, prChecks)]);
    world.recordRefusal = ciRefusal;
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        requiredChecks: async () => ['PR checks'],
        requiredCheckWorkflow: async () => workflow,
        mergeCiRun: async () => ({ error }),
        listWorkflows: async () => ({
          ok: true,
          workflows: [{ name: 'CI', path: '.github/workflows/ci.yml' }],
        }),
      },
    );
    expect(result.waiting).toBe(0);
    expect(result.refused[0]?.reason).toMatch(/found no such workflow/);
    expect(result.refused[0]?.reason).toContain('"workflow":".github/workflows/ci.yml"');
    expect(result.refused[0]?.reason).toContain('release.prRequiredWorkflows[].workflow');
    expect(result.refused[0]?.reason).not.toMatch(/run on merge commit .* yet/);
  });

  it.each([
    'HTTP 404: workflow missing.yml not found on the default branch',
    Buffer.from('HTTP 404: workflow missing.yml not found on the default branch'),
  ])('the default preserves gh stderr for a missing workflow file: %s', async (stderr) => {
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('gh run list failed'), { stderr });
    });
    expect(await defaultMergeCloseDeps.mergeCiRun(root, 'a'.repeat(40), 'missing.yml')).toEqual({
      error: stderr.toString(),
    });
  });

  /**
   * The production repository probes of {@link defaultMergeCloseDeps}, picked
   * by name so the test runs whichever probe this revision ships
   * (`listWorkflows`; before T14540's review fix, `repoResolves`) and stays
   * clear of the other defaults' real side effects.
   */
  function defaultRepoProbes(): Partial<MergeCloseDeps> {
    const probes: Partial<MergeCloseDeps> = {};
    for (const [key, value] of Object.entries(defaultMergeCloseDeps))
      if (key === 'listWorkflows' || key === 'repoResolves')
        Object.assign(probes, { [key]: value });
    return probes;
  }

  it.each([
    [
      'a restricted token reads the repository but not its Actions workflows',
      () => {
        throw Object.assign(new Error('gh api failed'), {
          stderr: 'gh: Not Found (HTTP 404)',
        });
      },
    ],
    [
      'the readable workflow list carries the workflow',
      () =>
        JSON.stringify({
          total_count: 1,
          workflows: [{ name: 'CI', path: '.github/workflows/ci.yml' }],
        }),
    ],
  ])('an HTTP 404 waits when %s, never a missing file (T14540)', async (_why, workflowsApi) => {
    // The default probes run real gh calls: the repository resolves, and the
    // Actions workflow listing answers as the case says.
    execFileSync('git', ['init', '-q'], { cwd: root });
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: readonly string[], opts) => {
      if (cmd !== 'gh') return actual.execFileSync(cmd, args, opts);
      if (args[0] === '--version') return 'gh version 2.0.0\n';
      const path = args[0] === 'api' ? args.find((a) => a.startsWith('repos/')) : undefined;
      if (path === 'repos/{owner}/{repo}') return 'o/r\n';
      if (path?.startsWith('repos/{owner}/{repo}/actions/workflows')) return workflowsApi();
      throw new Error(`unexpected gh ${args.join(' ')}`);
    }) as typeof execFileSync);
    try {
      const id = await seedTask(['only criterion']);
      const { deps, world } = fakeDeps([pr(48, `Closes: ${id} AC1`, prChecks)]);
      world.recordRefusal = ciRefusal;
      const error = 'HTTP 404: Not Found (https://api.github.com/repos/o/r/actions/runs)';
      const result = await sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          ...defaultRepoProbes(),
          requiredChecks: async () => ['PR checks'],
          requiredCheckWorkflow: async () => 'ci.yml',
          mergeCiRun: async () => ({ error }),
        },
      );
      expect(result.refused).toEqual([]);
      expect(result.prs[0]?.outcomes[0]).toMatchObject({
        action: 'waiting',
        reason: /looking up the ci\.yml run on merge commit .* failed \(HTTP 404/,
      });
    } finally {
      vi.mocked(execFileSync).mockImplementation(actual.execFileSync);
    }
  });

  it('an HTTP 404 waits when no workflow listing is wired (T14540)', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(49, `Closes: ${id} AC1`, prChecks)]);
    world.recordRefusal = ciRefusal;
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        requiredChecks: async () => ['PR checks'],
        requiredCheckWorkflow: async () => 'ci.yml',
        mergeCiRun: async () => ({ error: 'HTTP 404: Not Found' }),
      },
    );
    expect(result.refused).toEqual([]);
    expect(result.prs[0]?.outcomes[0]).toMatchObject({ action: 'waiting' });
  });

  it('any other gh failure waits and says the lookup failed', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(47, `Closes: ${id} AC1`)]);
    world.recordRefusal = ciRefusal;
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        mergeCiRun: async () => ({ error: 'HTTP 502: Bad Gateway' }),
      },
    );
    expect(result.prs[0]?.outcomes[0]).toMatchObject({
      action: 'waiting',
      reason: /looking up the CI run on merge commit .* failed \(HTTP 502: Bad Gateway\)/,
    });
  });
});

describe('review fixes (#2555 review at a36298391)', () => {
  it('the daemon sweeps registered main checkouts only: never $HOME, a moved path or a worktree', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cleo-merge-home-'));
    mkdirSync(join(home, '.cleo'), { recursive: true });
    const project = mkdtempSync(join(tmpdir(), 'cleo-merge-project-'));
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.cleo'), { recursive: true });
    writeFileSync(
      join(project, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: true } }),
    );
    // A linked worktree registered as a project: `.git` is a gitlink file.
    const worktree = mkdtempSync(join(tmpdir(), 'cleo-merge-worktree-'));
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'x')}\n`);
    mkdirSync(join(worktree, '.cleo'), { recursive: true });
    writeFileSync(
      join(worktree, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: true } }),
    );
    const moved = join(tmpdir(), `cleo-merge-moved-${process.pid}-gone`);
    const swept: string[] = [];
    const run = (env: NodeJS.ProcessEnv) =>
      sweepRegisteredProjects({
        env,
        listRoots: async () => [home, moved, worktree, project],
        sweep: async (r) => {
          swept.push(r);
        },
      });
    expect(await run({ GH_TOKEN: 'x' })).toEqual([project]);
    expect(swept).toEqual([project]);
    expect(await run({ GH_TOKEN: 'x', CI: 'true' })).toEqual([]);
    expect(await run({})).toEqual([]);
  });

  it('a waiting PR gh cannot view stays on the waiting list', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(50, `Closes: ${id} AC1`);
    const { deps, world } = fakeDeps([merged]);
    await sweepMergedClosures(root, { force: true }, { ...deps, reviewVerdicts: async () => [] });
    const before = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(Object.keys(before.waiting)).toEqual(['50']);
    world.now += HOUR * 7;
    await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, listMergedPrs: async () => [], viewPr: async () => null },
    );
    const after = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(Object.keys(after.waiting)).toEqual(['50']);
  });

  it('transient failures wait and are re-judged; a later verdict closes the task', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(51, `Closes: ${id} AC1`);
    const { deps, calls, world } = fakeDeps([merged]);
    const throwing = {
      ...deps,
      reviewVerdicts: async (): Promise<ReviewVerdict[]> => {
        throw new Error('gh: API rate limit exceeded');
      },
    };
    const first = await sweepMergedClosures(root, { force: true }, throwing);
    expect(first.refused).toEqual([]);
    expect(waitingOn(first)).toMatch(/rate limit/);
    world.now += HOUR * 7;
    const noVerdict = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, reviewVerdicts: async () => [] },
    );
    expect(waitingOn(noVerdict)).toMatch(/no verdict on head/);
    // A gap wait is commented once per (PR, merge, task, kind), whatever the reason.
    expect(calls.comments).toHaveLength(1);
    expect(calls.comments[0]?.body).toMatch(/is waiting to close from this PR/);
    world.now += HOUR * 7;
    const later = await sweepMergedClosures(root, { force: true }, deps);
    expect(later.closed).toEqual([id]);
  });

  it('one sweep at a time: a held lock skips the second; a failed complete on a done task is already', async () => {
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    expect(acquireMergeSweepLock(root)).toBeNull();
    const { deps } = fakeDeps([]);
    const blocked = await sweepMergedClosures(root, { force: true }, deps);
    expect(blocked.skippedReason).toMatch(/another merge sweep is running/);
    release?.();
    const again = acquireMergeSweepLock(root);
    expect(again).not.toBeNull();
    again?.();

    const id = await seedTask(['only criterion']);
    const raced = fakeDeps([pr(52, `Closes: ${id} AC1`)]);
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...raced.deps,
        complete: async (_root, taskId) => {
          // Another sweep completed it between our record and our complete.
          await env.accessor.updateTaskFields(taskId, {
            status: 'done',
            pipelineStage: 'contribution',
          });
          return { ok: false, reason: 'task is already done' };
        },
      },
    );
    expect(result.prs[0]?.outcomes[0]?.action).toBe('already');
    expect(raced.calls.comments).toHaveLength(0);
  });

  it('a PR search indexes late (merged before the cursor) is still read, inside the overlap', async () => {
    const id = await seedTask(['only criterion']);
    const early = { ...pr(53, 'no task'), mergedAt: '2026-10-28T10:00:00.000Z' };
    const late = { ...pr(54, `Closes: ${id} AC1`), mergedAt: '2026-10-28T09:55:00.000Z' };
    const visible: MergedPrRecord[] = [early];
    const { deps } = fakeDeps([early, late]);
    const listing: MergeCloseDeps['listMergedPrs'] = async (_root, since, until) =>
      visible.filter((p) => p.mergedAt >= since && (until === undefined || p.mergedAt <= until));
    await sweepMergedClosures(
      root,
      { force: true, since: '2026-10-28T00:00:00.000Z' },
      { ...deps, listMergedPrs: listing },
    );
    visible.push(late);
    const second = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, listMergedPrs: listing },
    );
    expect(second.closed).toEqual([id]);
  });

  it('a backlog of more than two budgets drains, oldest window first', async () => {
    const total = MERGE_SWEEP_PR_LIMIT * MERGE_SWEEP_MAX_PAGES * 2 + 30;
    const id = await seedTask(['only criterion']);
    const all = Array.from({ length: total }, (_, i) =>
      pr(
        5000 + i,
        i === 0 ? `Closes: ${id} AC1` : 'no task',
        green,
        new Date(Date.UTC(2026, 9, 27, 0, i)).toISOString(),
      ),
    );
    const listing: MergeCloseDeps['listMergedPrs'] = async (_root, since, until) =>
      all
        .filter((p) => p.mergedAt >= since && (until === undefined || p.mergedAt <= until))
        .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
        .slice(0, 50);
    const { deps } = fakeDeps(all);
    const sweep = { ...deps, listMergedPrs: listing };
    let closed: string[] = [];
    let sweeps = 0;
    let truncated = true;
    while (truncated && sweeps < 8) {
      const r = await sweepMergedClosures(
        root,
        sweeps === 0 ? { force: true, since: '2026-10-26T00:00:00.000Z' } : { force: true },
        sweep,
      );
      closed = [...closed, ...r.closed];
      truncated = r.truncated !== undefined;
      sweeps++;
    }
    expect(truncated).toBe(false);
    expect(closed).toEqual([id]);
  });
});

describe('re-review fixes (#2555 at d95a2597c)', () => {
  const lockPath = (): string => join(root, '.cleo', 'merge-sweep.lock');

  const scopedIt = it.runIf(process.platform === 'linux' || process.platform === 'darwin');

  function sweepToken(pid: number): string {
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    try {
      return readFileSync(lockPath(), 'utf8').replace(/^\d+:/, pid + ':');
    } finally {
      release?.();
    }
  }

  it('T15300: legacy tokens have no host or PID namespace and retain heartbeat grace', () => {
    const legacy = '912348:1234:0.123';
    writeFileSync(lockPath(), legacy);
    const probe = vi.fn(() => 'gone' as const);
    expect(acquireHeartbeatLock(lockPath(), MERGE_SWEEP_LOCK_STALE_MS, Date.now, probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(readFileSync(lockPath(), 'utf8')).toBe(legacy);
  });

  it.runIf(process.platform === 'darwin')(
    'T15300: Macs with the same hostname but different boots cannot reclaim each other’s lock',
    () => {
      const token = sweepToken(912348);
      const boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 2000,
        maxBuffer: 1024,
      }).trim();
      const scope = (uuid: string) =>
        createHash('sha256')
          .update(JSON.stringify(['darwin', hostname(), uuid]))
          .digest('hex');
      expect(token.endsWith(':v1:' + scope(boot))).toBe(true);
      const otherBoot = '00000000-0000-4000-8000-000000000000';
      const foreign = token.replace(scope(boot), scope(otherBoot));
      writeFileSync(lockPath(), foreign);
      const probe = vi.fn(() => 'gone' as const);
      expect(
        acquireHeartbeatLock(lockPath(), MERGE_SWEEP_LOCK_STALE_MS, Date.now, probe),
      ).toBeNull();
      expect(probe).not.toHaveBeenCalled();
      expect(readFileSync(lockPath(), 'utf8')).toBe(foreign);
    },
  );

  scopedIt('T15300: a different host or PID namespace cannot be probed locally', () => {
    const local = sweepToken(912348);
    expect(local).toMatch(/:v1:[a-f0-9]{64}$/);
    const foreign = local.slice(0, -1) + (local.endsWith('a') ? 'b' : 'a');
    writeFileSync(lockPath(), foreign);
    const probe = vi.fn(() => 'gone' as const);
    expect(acquireHeartbeatLock(lockPath(), MERGE_SWEEP_LOCK_STALE_MS, Date.now, probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(readFileSync(lockPath(), 'utf8')).toBe(foreign);
  });

  it('T15300: a second stealer cannot move the lock during another takeover', () => {
    const held = sweepToken(912348);
    writeFileSync(lockPath(), held);
    withLockSync(lockPath() + '.takeover', () => {
      expect(stealStaleLock(lockPath(), held)).toBe(false);
      expect(readFileSync(lockPath(), 'utf8')).toBe(held);
    });
    expect(stealStaleLock(lockPath(), held)).toBe(true);
  });

  scopedIt(
    'T15300: recovers a fresh lock held by an exited process before the next refresh',
    () => {
      const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(child.status).toBe(0);
      writeFileSync(lockPath(), sweepToken(child.pid));
      const release = acquireMergeSweepLock(root);
      try {
        expect(release).not.toBeNull();
        expect(acquireMergeSweepLock(root)).toBeNull();
      } finally {
        release?.();
      }
    },
  );

  scopedIt('T15300: protects a live sweep even when its heartbeat is late', () => {
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    try {
      const held = readFileSync(lockPath(), 'utf8');
      const contender = acquireMergeSweepLock(
        root,
        () => Date.now() + 2 * MERGE_SWEEP_LOCK_STALE_MS,
      );
      try {
        expect(contender).toBeNull();
        expect(readFileSync(lockPath(), 'utf8')).toBe(held);
      } finally {
        contender?.();
      }
    } finally {
      release?.();
    }
  });

  it('T15300: a partially written fresh token cannot establish an exited holder', () => {
    writeFileSync(lockPath(), '1234567:');
    expect(acquireMergeSweepLock(root)).toBeNull();
  });

  scopedIt('T15300: an out-of-range PID cannot be treated as an exited process', () => {
    const held = sweepToken(0x80000000);
    writeFileSync(lockPath(), held);
    const probe = vi.fn(() => 'gone' as const);
    expect(acquireHeartbeatLock(lockPath(), MERGE_SWEEP_LOCK_STALE_MS, Date.now, probe)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(readFileSync(lockPath(), 'utf8')).toBe(held);
  });

  it('T15300: a heartbeat renewed before takeover preserves the lock', () => {
    const held = 'legacy';
    writeFileSync(lockPath(), held);
    const old = (Date.now() - MERGE_SWEEP_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lockPath(), old, old);
    const now = vi
      .fn(() => {
        const renewed = new Date();
        utimesSync(lockPath(), renewed, renewed);
        return renewed.getTime();
      })
      .mockImplementationOnce(Date.now);
    expect(acquireMergeSweepLock(root, now)).toBeNull();
    expect(now).toHaveBeenCalledTimes(2);
    expect(readFileSync(lockPath(), 'utf8')).toBe(held);
  });

  scopedIt.each(['EPERM', 'EIO'])(
    'T15300: a system probe reporting %s does not release a sweep',
    (code) => {
      const held = sweepToken(912348);
      writeFileSync(lockPath(), held);
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      try {
        expect(
          acquireMergeSweepLock(root, () => Date.now() + 2 * MERGE_SWEEP_LOCK_STALE_MS),
        ).toBeNull();
        expect(kill).toHaveBeenCalledWith(912348, 0);
        expect(readFileSync(lockPath(), 'utf8')).toBe(held);
      } finally {
        kill.mockRestore();
      }
    },
  );

  scopedIt('T15300: an inconclusive liveness check cannot displace the current sweep', () => {
    const held = sweepToken(process.pid);
    writeFileSync(lockPath(), held);
    const probe = vi.fn(() => 'unknown' as const);
    expect(acquireHeartbeatLock(lockPath(), 0, Date.now, probe)).toBeNull();
    expect(probe).toHaveBeenCalledWith(process.pid);
    expect(readFileSync(lockPath(), 'utf8')).toBe(held);
  });

  it('a stale lock is stolen; a fresh one is not', () => {
    writeFileSync(lockPath(), 'old-token');
    const old = (Date.now() - MERGE_SWEEP_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lockPath(), old, old);
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    expect(readFileSync(lockPath(), 'utf-8')).not.toBe('old-token');
    expect(acquireMergeSweepLock(root)).toBeNull();
    release?.();
  });

  it('of two stealers that judged the same stale lock, only one wins', () => {
    writeFileSync(lockPath(), 'old-token');
    const old = (Date.now() - MERGE_SWEEP_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lockPath(), old, old);
    // B steals first and holds a fresh lock.
    const b = acquireMergeSweepLock(root);
    expect(b).not.toBeNull();
    const fresh = readFileSync(lockPath(), 'utf-8');
    // A judged the same stale token earlier; its steal must not take B's lock.
    expect(stealStaleLock(lockPath(), 'old-token')).toBe(false);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(fresh);
    b?.();
  });

  it('T15425: a late release and an exclusive creator cannot give a reclaimer a second win', () => {
    const lock = lockPath();
    writeFileSync(lock, 'slow');
    const replace = vi.fn(() => {
      // A client from before the guard releases while the last heartbeat check is in flight.
      rmSync(lock);
      writeFileSync(lock, 'successor', { flag: 'wx' });
      return true;
    });
    const start = vi.fn(() => true);
    expect(stealStaleLock(lock, 'slow', replace, start)).toBe(false);
    expect(replace).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(readFileSync(lock, 'utf8')).toBe('successor');
  });

  it('T15425: a free-path creator cannot enter a takeover between rename and create', () => {
    const lock = lockPath();
    writeFileSync(lock, 'slow');
    let contender: ReturnType<typeof acquireHeartbeatLock> = null;
    const won = stealStaleLock(lock, 'slow', undefined, () => {
      contender = acquireHeartbeatLock(lock, MERGE_SWEEP_LOCK_STALE_MS);
      writeFileSync(lock, 'reclaimer', { flag: 'wx' });
      return true;
    });
    expect(won).toBe(true);
    expect(contender).toBeNull();
    expect(readFileSync(lock, 'utf8')).toBe('reclaimer');
  });

  scopedIt('T15425: reads the new owner start time before moving the stale lock', () => {
    const lock = lockPath();
    const old = sweepToken(912349);
    writeFileSync(lock, old);
    const readStartTime = vi.fn(() => readFileSync(lock, 'utf8'));
    const release = acquireHeartbeatLock(lock, MERGE_SWEEP_LOCK_STALE_MS, Date.now, () => 'gone', {
      readStartTime,
    });
    try {
      expect(release).not.toBeNull();
      expect(readStartTime).toHaveReturnedWith(old);
    } finally {
      release?.();
    }
  });

  it('a PR waiting on verdicts backs off without gh calls, and is re-judged at once when a verdict lands', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(60, `Closes: ${id} AC1`);
    const { deps, world } = fakeDeps([merged]);
    let verdicts: ReviewVerdict[] = [];
    let views = 0;
    const sweep: MergeCloseDeps = {
      ...deps,
      reviewVerdicts: async () => verdicts,
      viewPr: async (r, n) => {
        views++;
        return deps.viewPr(r, n);
      },
    };
    await sweepMergedClosures(root, { force: true }, sweep);
    const later = { ...sweep, listMergedPrs: async () => [] };
    // Not due: nothing re-judged.
    await sweepMergedClosures(root, { force: true }, later);
    // Due, but waiting only on unchanged verdicts: judged locally, no gh view.
    world.now += HOUR * 7;
    await sweepMergedClosures(root, { force: true }, later);
    expect(views).toBe(0);
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(state.waiting['60'].intervalMs).toBeGreaterThan(5 * 60_000);
    // A verdict lands: re-judged at once, before the backoff runs out.
    verdicts = [verdict(id, 60, 'AC1', merged.headRefOid ?? '', 'met')];
    const closing = await sweepMergedClosures(root, { force: true }, later);
    expect(views).toBe(1);
    expect(closing.closed).toEqual([id]);
  });

  it('a PR still waiting after 14 days is refused once, with a final comment', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(61, `Closes: ${id} AC1`);
    const { deps, world, calls } = fakeDeps([merged]);
    const sweep = { ...deps, reviewVerdicts: async () => [] };
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.comments).toHaveLength(1);
    world.now += MERGE_WAITING_MAX_AGE_MS + HOUR;
    const aged = await sweepMergedClosures(
      root,
      { force: true },
      { ...sweep, listMergedPrs: async () => [] },
    );
    expect(aged.refused).toEqual([
      { taskId: id, prNumber: 61, reason: 'waited 14 days without a reviewer verdict' },
    ]);
    expect(calls.comments).toHaveLength(2);
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(state.waiting).toEqual({});
    // T14139: a third sweep posts nothing more.
    world.now += HOUR * 7;
    await sweepMergedClosures(root, { force: true }, { ...sweep, listMergedPrs: async () => [] });
    expect(calls.comments).toHaveLength(2);
  });

  it('age-out skips a task already done by another route: no refusal, no comment (T14139)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(65, `Closes: ${id} AC1`);
    const { deps, world, calls } = fakeDeps([merged]);
    const sweep = { ...deps, reviewVerdicts: async () => [] };
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.comments).toHaveLength(1);
    await env.accessor.updateTaskFields(id, { status: 'done', pipelineStage: 'contribution' });
    world.now += MERGE_WAITING_MAX_AGE_MS + HOUR;
    const aged = await sweepMergedClosures(
      root,
      { force: true },
      { ...sweep, listMergedPrs: async () => [] },
    );
    expect(aged.refused).toEqual([]);
    expect(aged.prs[0]?.outcomes[0]?.action).toBe('already');
    expect(calls.comments).toHaveLength(1);
  });

  it('the lock is taken only while the path holds our own token (T14139)', () => {
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    const token = readFileSync(lockPath(), 'utf-8');
    expect(lockHolds(lockPath(), token)).toBe(true);
    // A third party swaps the lock: our token no longer holds, and release leaves theirs.
    writeFileSync(lockPath(), 'someone-else');
    expect(lockHolds(lockPath(), token)).toBe(false);
    release?.();
    expect(readFileSync(lockPath(), 'utf-8')).toBe('someone-else');
  });

  it('T15915: slow retries leave time to judge PRs and drain the backlog across sweeps', async () => {
    const id = await seedTask(['only criterion']);
    const ready = pr(2, `Closes: ${id} AC1`);
    const { deps, world } = fakeDeps([ready]);
    const path = join(root, '.cleo', 'merge-sweep.json');
    const waiting = Array.from({ length: 316 }, (_, i) => i + 1);
    writeFileSync(path, JSON.stringify({ waiting }));
    const viewed: number[] = [];
    const slow: MergeCloseDeps = {
      ...deps,
      listMergedPrs: async () => [],
      viewPr: async (_, n) => {
        viewed.push(n);
        world.now += 1000;
        if (n === 1) return null;
        return n === 2 ? ready : pr(n, 'no task');
      },
    };
    const start = world.now;
    const first = await sweepMergedClosures(root, { force: true }, slow);
    expect(first.closed, `${viewed.length} reads before judging`).toEqual([id]);
    expect(world.now - start).toBeLessThan(MERGE_SWEEP_MAX_RUN_MS);
    const pending = JSON.parse(readFileSync(path, 'utf-8')).waiting;
    expect(Object.keys(pending)).toHaveLength(waiting.length - viewed.length + 1);
    expect(Date.parse(pending[1].nextAt)).toBeGreaterThan(Date.parse(pending[316].nextAt));
    expect(pending[316].firstAt).toBe(new Date(start).toISOString());

    // Even when #1 is due again, untouched entries get the next turn.
    const count = viewed.length;
    world.now += HOUR;
    await sweepMergedClosures(root, { force: true }, slow);
    expect(viewed[count]).toBe(count + 1);
    const rest = JSON.parse(readFileSync(path, 'utf-8')).waiting;
    expect(rest[316]).toEqual(pending[316]);
    expect(Object.keys(rest).length).toBeLessThan(Object.keys(pending).length);
  });

  it('reads only the waiting PRs it judges, and each of 300 gets its turn (T16533)', async () => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([]);
    const waiting = Array.from({ length: 300 }, (_, i) => i + 1);
    writeFileSync(join(root, '.cleo', 'merge-sweep.json'), JSON.stringify({ waiting }));
    const viewed: number[] = [];
    const sweep: MergeCloseDeps = {
      ...deps,
      viewPr: async (_, n) => {
        viewed.push(n);
        return pr(n, `Refs: ${id} AC1`);
      },
      reviewVerdicts: async () => {
        world.now += 2000; // judging takes longer than reading
        return [];
      },
    };
    for (let sweeps = 0; viewed.length < 300 && sweeps < 60; sweeps++) {
      const before = viewed.length;
      const result = await sweepMergedClosures(root, { force: true }, sweep);
      expect(result.prs.map((p) => p.prNumber)).toEqual(viewed.slice(before));
      world.now += MERGE_SWEEP_INTERVAL_MS;
    }
    expect(viewed).toEqual(waiting);
  }, 120_000);

  it('a limit reached while the evidence is read never refuses a task for good (T16533)', async () => {
    const id = await seedTask(['only criterion']);
    const { deps } = fakeDeps([pr(84, `Closes: ${id} AC1`)]);
    let limited = false;
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], options: object) => {
      if (file !== 'gh') return actual.execFileSync(file, args, options);
      if (limited)
        throw Object.assign(new Error('gh failed'), { stderr: 'gh: API rate limit exceeded' });
      return JSON.stringify([{ databaseId: 79, status: 'completed', conclusion: 'failure' }]);
    }) as typeof execFileSync);
    try {
      const result = await sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          mergeCiRun: defaultMergeCloseDeps.mergeCiRun,
          record: async () => {
            limited = true;
            return { ok: false, reason: 'later runs could not be read' };
          },
        },
      );
      expect(limited).toBe(true);
      expect(result.refused).toEqual([]);
      expect(result.skippedReason).toContain('GitHub refuses requests');
    } finally {
      vi.mocked(execFileSync).mockImplementation(actual.execFileSync);
    }
  });

  it('a run that fails just after its check was read as pending refuses no task for good (T16533)', async () => {
    const ids = [await seedTask(['one']), await seedTask(['one'])];
    const merged = pr(85, ids.map((id) => `Closes: ${id} AC1`).join('\n'));
    const { deps, world } = fakeDeps([merged]);
    const sha = merged.mergeCommitSha ?? '';
    const read = (status: string, conclusion: string | null) => {
      const judged = evaluateMergeCommitChecks(
        ['CI'],
        [{ id: 1, name: 'CI', source: 'check-run', headSha: sha, status, conclusion }],
        sha,
      );
      return judged.ok ? null : judged.reasons.join('; ');
    };
    world.recordRefusal = read('in_progress', null);
    world.mergeRun = { runId: 79, status: 'completed', conclusion: 'failure' };
    const first = await sweepMergedClosures(root, { force: true }, deps);
    expect([first.waiting, first.refused]).toEqual([2, []]);
    const later = { ...deps, listMergedPrs: async () => [] };
    world.recordRefusal = read('completed', 'failure');
    world.now += HOUR * 7;
    const second = await sweepMergedClosures(root, { force: true }, later);
    expect(second.refused.map((r) => r.taskId)).toEqual(ids);
  });

  it('a PR with many tasks goes on where the time ran out, before older waiting PRs (T16543)', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await seedTask(['only criterion']));
    const big = pr(80, ids.map((id) => `Closes: ${id} AC1`).join('\n'));
    const { deps, calls, world } = fakeDeps([big]);
    const unverified = ids[0] ?? '';
    const sweep: MergeCloseDeps = {
      ...deps,
      reviewVerdicts: async (r, taskId, n) =>
        taskId === unverified ? [] : metOnHead([big])(r, taskId, n),
      complete: async (r, taskId, n) => {
        const done = await deps.complete(r, taskId, n);
        world.now += 60_000;
        return done;
      },
    };
    const first = await sweepMergedClosures(root, { force: true }, sweep);
    expect(first.closed).toEqual(ids.slice(1, 3));
    const path = join(root, '.cleo', 'merge-sweep.json');
    const state = JSON.parse(readFileSync(path, 'utf-8'));
    expect(state.waiting[80].judged).toEqual(ids.slice(0, 3).map((id) => `closes ${id} AC1`));
    // A line added to the body before the next sweep is judged with the rest (T16533).
    const added = await seedTask(['only criterion']);
    const edited = { ...big, body: `${big.body}\nCloses: ${added} AC1` };
    // A judged PR that has been due for longer does not come first.
    const old = { ...state.waiting[80], judged: undefined, nextAt: '2026-10-28T10:00:00Z' };
    writeFileSync(path, JSON.stringify({ ...state, waiting: { ...state.waiting, 7: old } }));
    const viewed: number[] = [];
    const rest = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...sweep,
        complete: deps.complete,
        listMergedPrs: async () => [],
        viewPr: async (_, n) => {
          viewed.push(n);
          return n === 80 ? edited : null;
        },
      },
    );
    expect(viewed[0]).toBe(80);
    expect(rest.closed).toEqual([...ids.slice(3), added]);
    expect(calls.complete).toEqual([...ids.slice(1), added]);
    // The task that waits for a verdict is still known.
    const after = JSON.parse(readFileSync(path, 'utf-8')).waiting[80];
    expect(after.judged).toBeUndefined();
    expect(after.lines).toEqual([{ taskId: unverified, acs: ['AC1'] }]);
  });

  it('a request GitHub refuses in the middle is asked again by a later sweep (T16543)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(82, `Closes: ${id} AC1`);
    const { deps, world } = fakeDeps([merged]);
    const refused: MergeCloseDeps = {
      ...deps,
      record: async () => {
        throw new Error('gh: API rate limit exceeded (HTTP 403)');
      },
    };
    const first = await sweepMergedClosures(root, { force: true }, refused);
    expect(first.closed).toEqual([]);
    expect(waitingOn(first)).toContain('rate limit');
    world.now += HOUR;
    const later = { ...deps, listMergedPrs: async () => [], viewPr: async () => merged };
    expect((await sweepMergedClosures(root, { force: true }, later)).closed).toEqual([id]);
  });

  it('a sweep that dies while it applies leaves its PRs due for the next one (T16543)', async () => {
    const id = await seedTask(['only criterion']);
    const merged = pr(81, `Closes: ${id} AC1`);
    const { deps } = fakeDeps([merged]);
    const dying: MergeCloseDeps = {
      ...deps,
      requiredChecks: async () => {
        throw new Error('killed');
      },
    };
    await expect(sweepMergedClosures(root, { force: true }, dying)).rejects.toThrow('killed');
    const next = await sweepMergedClosures(
      root,
      { force: true },
      { ...deps, listMergedPrs: async () => [], viewPr: async () => merged },
    );
    expect(next.closed).toEqual([id]);
  });

  it('a sweep past its run cap carries the rest on the waiting list', async () => {
    const ids = [await seedTask(['a']), await seedTask(['b', 'c'])];
    const prs = [
      { ...pr(62, `Closes: ${ids[0]} AC1`), mergedAt: '2026-10-28T09:00:00Z' },
      { ...pr(63, `Closes: ${ids[1]} AC1,AC2`), mergedAt: '2026-10-28T10:00:00Z' },
    ];
    const { deps, world } = fakeDeps(prs);
    const slow: MergeCloseDeps = {
      ...deps,
      complete: async (r, taskId, n) => {
        const done = await deps.complete(r, taskId, n);
        world.now += 100_000; // the first PR used up the 90 s cap
        return done;
      },
    };
    const result = await sweepMergedClosures(root, { force: true }, slow);
    expect(result.closed).toEqual([ids[0]]);
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(Object.keys(state.waiting)).toEqual(['63']);
    const next = await sweepMergedClosures(
      root,
      { force: true },
      { ...slow, listMergedPrs: async () => [] },
    );
    expect(next.closed).toEqual([ids[1]]);
  });

  it('an empty read keeps the high-water mark (never the local clock)', async () => {
    const { deps } = fakeDeps([{ ...pr(64, 'no task'), mergedAt: '2026-10-28T10:00:00.000Z' }]);
    await sweepMergedClosures(root, { force: true, since: '2026-10-28T00:00:00.000Z' }, deps);
    await sweepMergedClosures(root, { force: true }, { ...deps, listMergedPrs: async () => [] });
    const state = JSON.parse(readFileSync(join(root, '.cleo', 'merge-sweep.json'), 'utf-8'));
    expect(state.highWater).toBe('2026-10-28T10:00:00.000Z');
  });
});

describe('a sweep from the wrong CLEO root posts nothing (T14711)', () => {
  /** A tracked project identity, as `.cleo/project.json` holds it. */
  function writeIdentity(dir: string, id: string, name: string): void {
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(
      join(dir, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id, name }),
    );
  }

  /** A git checkout outside the store, removed after the test. */
  const scratch: string[] = [];
  function gitDir(prefix: string, parent = tmpdir()): string {
    const dir = mkdtempSync(join(parent, prefix));
    if (parent === tmpdir()) scratch.push(dir);
    execFileSync('git', ['init', '-q', dir]);
    return dir;
  }

  const savedEnv = { ...process.env };
  afterEach(() => {
    for (const key of ['CLEO_EVIDENCE_GIT_ROOT', 'GH_REPO', 'GH_HOST', 'PATH'])
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A sweep that must refuse: nothing read, posted, commented or recorded. */
  async function expectRefused(deps: MergeCloseDeps, reason: RegExp): Promise<void> {
    const calls = { statuses: 0, comments: 0, record: 0 };
    const spied: MergeCloseDeps = {
      ...deps,
      setStatus: async () => ++calls.statuses > 0,
      comment: async () => ++calls.comments > 0,
      record: async () => {
        calls.record++;
        return { ok: true };
      },
    };
    const result = await sweepMergedClosures(root, { force: true }, spied);
    expect(result.swept).toBe(false);
    expect(result.skippedReason).toMatch(reason);
    expect(calls).toEqual({ statuses: 0, comments: 0, record: 0 });
  }

  it("refuses when gh's checkout is another CLEO project: no status, no comment, no record", async () => {
    const id = await seedTask(['only criterion']);
    writeIdentity(root, 'aaaaaaaaaaaa', 'this-store');
    const other = gitDir('t14711-other-');
    writeIdentity(other, 'bbbbbbbbbbbb', 'other-project');
    process.env['CLEO_EVIDENCE_GIT_ROOT'] = other;
    const open = { ...pr(50, 'Closes: T3684 AC1', []), mergedAt: '' };
    const { deps } = fakeDeps([pr(51, `Closes: ${id} AC1`)], [], [open]);
    await expectRefused(deps, /is CLEO project bbbbbbbbbbbb, not this store's/);
  });

  it('refuses a nested child checkout that is its own CLEO project', async () => {
    const id = await seedTask(['only criterion']);
    writeIdentity(root, 'aaaaaaaaaaaa', 'this-store');
    // The store root is no checkout; its one child is, and gh would run there.
    const child = gitDir('child-', root);
    writeIdentity(child, 'cccccccccccc', 'child-project');
    const { deps } = fakeDeps([pr(54, `Closes: ${id} AC1`)]);
    await expectRefused(deps, /is CLEO project cccccccccccc/);
  });

  it('sweeps a declared gitRoot checkout that carries no tracked id of its own', async () => {
    const id = await seedTask(['only criterion']);
    writeIdentity(root, 'aaaaaaaaaaaa', 'this-store');
    process.env['CLEO_EVIDENCE_GIT_ROOT'] = gitDir('t14711-bare-');
    const { deps, calls } = fakeDeps([pr(55, `Closes: ${id} AC1`)]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.swept).toBe(true);
    expect(result.skippedReason).toBeUndefined();
    expect(calls.record.map((r) => r.taskId)).toEqual([id]);
  });

  it("refuses when gh targets another repository than the store's remote, or either is unknown", async () => {
    const id = await seedTask(['only criterion']);
    const { deps, world } = fakeDeps([pr(56, `Closes: ${id} AC1`)]);
    world.repoTargets = { gh: 'axiom/lab', store: 'owner/self' };
    await expectRefused(deps, /gh targets axiom\/lab, not this store's repository owner\/self/);
    world.repoTargets = { gh: null, store: 'owner/self' };
    await expectRefused(deps, /could not resolve the repository gh targets/);
    world.repoTargets = { gh: 'owner/self', store: null };
    await expectRefused(deps, /could not resolve the store's own git remote/);
  });

  it('gh never sees GH_REPO or GH_HOST: an ambient GH_REPO cannot point the sweep at another repo', async () => {
    expect(ghEnv({ GH_REPO: 'axiom/lab', GH_HOST: 'ghe.example', PATH: '/bin' })).toEqual({
      PATH: '/bin',
    });
    // A stub gh that targets GH_REPO when it sees one, as the real gh does.
    const bin = mkdtempSync(join(tmpdir(), 't14711-bin-'));
    scratch.push(bin);
    writeFileSync(
      join(bin, 'gh'),
      // A shell expansion: the escaped \${ keeps it out of the template.
      `#!/bin/sh\necho "{\\"nameWithOwner\\":\\"$\{GH_REPO:-Owner/Self}\\"}"\n`,
      { mode: 0o755 },
    );
    const repo = gitDir('t14711-repo-');
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:owner/self.git']);
    process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
    process.env['GH_REPO'] = 'axiom/lab';
    // The stub does honour GH_REPO: without the strip, gh would target axiom/lab.
    expect(execFileSync('gh', [], { encoding: 'utf-8' })).toMatch(/axiom\/lab/);
    expect(await defaultMergeCloseDeps.repoTargets(repo, repo)).toEqual({
      gh: 'owner/self',
      store: 'owner/self',
    });
  });

  it('a task unknown to this store is a mapping error: no failing status, no refusal comment', async () => {
    const open = { ...pr(52, 'Closes: T3684 AC1', []), mergedAt: '' };
    const { deps, calls } = fakeDeps([pr(53, 'Closes: T3684 AC1')], [], [open]);
    const result = await sweepMergedClosures(root, { force: true }, deps);
    expect(result.openChecks?.[0]).toMatchObject({
      prNumber: 52,
      state: 'unmapped',
      unmapped: ['T3684'],
      description: /mapping error: T3684 is not a task in this store/,
    });
    expect(calls.statuses).toHaveLength(0);
    expect(result.prs[0]?.outcomes[0]).toMatchObject({ taskId: 'T3684', action: 'unmapped' });
    expect(result.refused).toHaveLength(0);
    expect(calls.comments).toHaveLength(0);
  });

  it("one held and one unknown task: the held task's status posts with a mapping note; no stale green", async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(57, `Closes: ${id} AC1\nRefs: T3684 AC1`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    const { deps, calls } = fakeDeps([], [], [open]);
    let verdicts: ReviewVerdict[] = [];
    const sweep = { ...deps, reviewVerdicts: async () => verdicts };
    const failing = await sweepMergedClosures(root, { force: true }, sweep);
    expect(failing.openChecks?.[0]).toMatchObject({ state: 'pending', unmapped: ['T3684'] });
    expect(calls.statuses.at(-1)?.description).toMatch(/AC1: no verdict on head.*mapping error/);
    verdicts = [verdict(id, 57, 'AC1', head, 'met')];
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses.at(-1)).toMatchObject({
      state: 'success',
      description: /1 task\(s\): every criterion independently verified; mapping error: T3684/,
    });
    // The body drops the held task: the green this store posted is superseded.
    open.body = 'Closes: T3684 AC1';
    const unmapped = await sweepMergedClosures(root, { force: true }, sweep);
    expect(unmapped.openChecks?.[0]?.state).toBe('unmapped');
    expect(calls.statuses.at(-1)).toMatchObject({ state: 'pending', description: /mapping error/ });
    const posted = calls.statuses.length;
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(posted);
  });

  it('a missing status is posted again; an unreadable list posts nothing (T16533)', async () => {
    const id = await seedTask(['only criterion']);
    const open = { ...pr(58, `Closes: ${id} AC1`, []), mergedAt: '' };
    const head = open.headRefOid ?? '';
    const { deps, calls, world } = fakeDeps([], [], [open]);
    const sweep = { ...deps, reviewVerdicts: async () => [verdict(id, 58, 'AC1', head, 'met')] };
    await sweepMergedClosures(root, { force: true }, sweep);
    world.remoteStatus = null;
    await sweepMergedClosures(root, { force: true }, sweep);
    expect(calls.statuses).toHaveLength(2);
    const unread = { ...sweep, listOpenPrs: async () => null };
    await sweepMergedClosures(root, { force: true }, unread);
    expect(calls.statuses).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')(
    'reads every open PR with its status in one gh call (T16533)',
    async () => {
      const bin = mkdtempSync(join(tmpdir(), 't16533-bin-'));
      const node = (number: number, context: object | null) => ({
        number,
        body: 'b',
        headRefOid: `h${number}`,
        commits: { nodes: [{ commit: { status: context === null ? null : { context } } }] },
      });
      const nodes = [
        node(1, { state: 'FAILURE', description: 'why' }),
        node(2, { state: 'SUCCESS', description: null }),
        node(3, null),
      ];
      const answer = { data: { repository: { pullRequests: { nodes } } } };
      writeFileSync(join(bin, 'answer.json'), JSON.stringify(answer));
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncat "${bin}/answer.json"\n`, { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
      try {
        vi.mocked(execFileSync).mockClear();
        const open = await defaultMergeCloseDeps.listOpenPrs(root);
        expect(open?.map((o) => [o.number, o.headRefOid, o.mergeCloseStatus])).toEqual([
          [1, 'h1', { state: 'failure', description: 'why' }],
          [2, 'h2', { state: 'success', description: '' }],
          [3, 'h3', null],
        ]);
        expect(vi.mocked(execFileSync).mock.calls.filter(([f]) => f === 'gh')).toHaveLength(1);
        writeFileSync(join(bin, 'answer.json'), '{"data":{"repository":null}}');
        expect(await defaultMergeCloseDeps.listOpenPrs(root)).toBeNull();
      } finally {
        vi.unstubAllEnvs();
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'asks GitHub each question once per sweep, and again in the next one (T16533)',
    async () => {
      const ids = [await seedTask(['a']), await seedTask(['b', 'c'])];
      const { deps } = fakeDeps([
        pr(71, `Closes: ${ids[0]} AC1`),
        pr(72, `Closes: ${ids[1]} AC1,AC2`),
      ]);
      const bin = mkdtempSync(join(tmpdir(), 't16533-bin-'));
      writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho x >> "$0.log"\n', { mode: 0o755 });
      vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
      const asked = () => readFileSync(join(bin, 'gh.log'), 'utf-8').trim().split('\n').length;
      const judged: string[] = [];
      const sweep: MergeCloseDeps = {
        ...deps,
        record: async (_root, taskId) => {
          judged.push(taskId);
          execQuerySync('gh', ['repo', 'view'], { cwd: root, encoding: 'utf-8' });
          return { ok: false, reason: 'not yet' };
        },
      };
      try {
        await sweepMergedClosures(root, { force: true }, sweep);
        expect(new Set(judged)).toEqual(new Set(ids));
        expect(asked()).toBe(1);
        await sweepMergedClosures(root, { force: true }, sweep);
        expect(asked()).toBe(2);
      } finally {
        vi.unstubAllEnvs();
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );
});

describe('a cleo/merge-close refresh never skips silently (T14878)', () => {
  /** The refresh log's lines. */
  const refreshLog = (): Array<{ at: string; pr: number; command: string; reason: string }> => {
    const path = join(root, '.cleo', 'logs', MERGE_CLOSE_REFRESH_LOG);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { at: string; pr: number; command: string; reason: string });
  };
  const openPr = (n: number, body: string): MergedPrRecord => ({
    ...pr(n, body, []),
    mergedAt: '',
  });

  it('a forced refresh posts even when the posted-status cache matches', async () => {
    const id = await seedTask(['only criterion']);
    const open = openPr(40, `Closes: ${id} AC1`);
    const { deps, calls } = fakeDeps([], [], [open]);
    const sweep = { ...deps, viewPr: async () => open, reviewVerdicts: async () => [] };
    await sweepMergedClosures(root, { prNumbers: [40] }, sweep);
    await sweepMergedClosures(root, { prNumbers: [40] }, sweep);
    expect(calls.statuses).toHaveLength(1);
    const forced = await refreshMergeCloseStatus(root, 40, {}, sweep);
    expect(calls.statuses).toHaveLength(2);
    expect(calls.statuses[1]).toMatchObject({ sha: open.headRefOid, state: 'pending' });
    expect(forced).toMatchObject({
      refreshed: true,
      openCheck: { prNumber: 40, state: 'pending', headSha: open.headRefOid },
    });
    // --dry-run judges and posts nothing.
    const dry = await refreshMergeCloseStatus(root, 40, { dryRun: true }, sweep);
    expect(dry).toMatchObject({ refreshed: true, dryRun: true, openCheck: { prNumber: 40 } });
    expect(calls.statuses).toHaveLength(2);
    expect(refreshLog()).toEqual([]);
  });

  it('each skipped refresh writes a log line with its reason and is returned with a fix', async () => {
    const id = await seedTask(['only criterion']);
    const cases: Array<{
      n: number;
      tweak: (d: MergeCloseDeps) => MergeCloseDeps;
      reason: RegExp;
    }> = [
      {
        n: 41,
        tweak: (d) => ({ ...d, ghAvailable: async () => false }),
        reason: /gh is not available/,
      },
      {
        n: 42,
        tweak: (d) => ({ ...d, viewPr: async () => null }),
        reason: /gh could not read the PR/,
      },
      {
        n: 43,
        tweak: (d) => ({
          ...d,
          viewPr: async () => openPr(43, 'no lines'),
          listOpenPrs: async () => [openPr(43, 'no lines')],
        }),
        reason: /no Closes:\/Refs: lines/,
      },
      {
        n: 44,
        tweak: (d) => {
          const headless = { ...openPr(44, `Closes: ${id} AC1`), headRefOid: null };
          return { ...d, viewPr: async () => headless, listOpenPrs: async () => [headless] };
        },
        reason: /no head sha/,
      },
      {
        n: 45,
        tweak: (d) => ({
          ...d,
          viewPr: async () => openPr(45, `Closes: ${id} AC1`),
          listOpenPrs: async () => null,
        }),
        reason: /could not list open PRs/,
      },
      {
        n: 46,
        tweak: (d) => {
          const open = openPr(46, `Closes: ${id} AC1`);
          return {
            ...d,
            viewPr: async () => open,
            listOpenPrs: async () => [open],
            setStatus: async () => false,
          };
        },
        reason: /could not post the cleo\/merge-close status/,
      },
    ];
    for (const c of cases) {
      const { deps } = fakeDeps([], [], []);
      const result = await refreshMergeCloseStatus(
        root,
        c.n,
        {},
        c.tweak({ ...deps, reviewVerdicts: async () => [] }),
      );
      expect(result.refreshed, `PR ${c.n}`).toBe(false);
      if (!result.refreshed) {
        expect(result.reason).toMatch(c.reason);
        expect(result.fix).toMatch(new RegExp(`cleo merge-close --pr ${c.n}$`));
      }
      const line = refreshLog().at(-1);
      expect(line, `PR ${c.n}`).toMatchObject({ pr: c.n, command: 'cleo merge-close' });
      expect(line?.reason).toMatch(c.reason);
      expect(Number.isNaN(Date.parse(line?.at ?? ''))).toBe(false);
    }
    expect(refreshLog()).toHaveLength(cases.length);
  });

  it("a verdict's refresh child (done --from-merge N) logs its skip too", async () => {
    const { deps } = fakeDeps([], [], []);
    await sweepMergedClosures(
      root,
      { force: true, prNumbers: [47] },
      { ...deps, viewPr: async () => null },
    );
    expect(refreshLog()).toEqual([
      expect.objectContaining({
        pr: 47,
        command: 'cleo done --from-merge',
        reason: 'gh could not read the PR',
      }),
    ]);
  });
});

describe('default retirement deps (T15063 review)', () => {
  /** An active session row focused on `taskId`. */
  function focused(id: string, taskId: string, spawnedBy?: string): Session {
    const at = new Date().toISOString();
    return {
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId, setAt: at },
      startedAt: at,
      lastActivity: at,
      ...(spawnedBy
        ? { spawnedBySessionId: spawnedBy, agentHandle: 'agent-' + taskId.toLowerCase() }
        : {}),
    };
  }

  it('ends only proven spawned worker sessions: never a lead, a human or the caller', async () => {
    const id = await seedTask(['only criterion']);
    const { setSessionSpawnedBy } = await import('../../store/session-store.js');
    await env.accessor.upsertSingleSession(focused('ses_owner', id));
    // Only the spawn writes the spawned-by edge; the row upsert does not.
    for (const [sid, by] of [
      ['ses_lead', 'ses_root'],
      ['ses_worker', 'ses_lead'],
      ['ses_caller', 'ses_root'],
    ] as const) {
      await env.accessor.upsertSingleSession(focused(sid, id, by));
      expect(await setSessionSpawnedBy(sid, by, root)).toBe(true);
    }
    const prior = process.env['CLEO_SESSION_ID'];
    process.env['CLEO_SESSION_ID'] = 'ses_caller';
    try {
      const endTaskSessions = defaultMergeCloseDeps.endTaskSessions as NonNullable<
        MergeCloseDeps['endTaskSessions']
      >;
      expect(await endTaskSessions(root, [id], true)).toEqual(['ses_worker']);
      const status = async (sid: string) =>
        (await env.accessor.loadSessions({ id: sid }))[0]?.status;
      expect(await status('ses_worker')).toBe('active');

      expect(await endTaskSessions(root, [id], false)).toEqual(['ses_worker']);
      expect(await status('ses_worker')).toBe('ended');
      for (const kept of ['ses_owner', 'ses_lead', 'ses_caller'])
        expect(await status(kept)).toBe('active');
    } finally {
      if (prior === undefined) delete process.env['CLEO_SESSION_ID'];
      else process.env['CLEO_SESSION_ID'] = prior;
    }
  });

  it('passes dryRun through to the worker stop and the worktree cleanup', async () => {
    const finish = await import('../../orchestrate/worker-finish.js');
    const stop = vi.spyOn(finish, 'endTaskWorker').mockResolvedValue({
      leasesReleased: 0,
      dequeued: false,
      workersEnded: [],
      signalled: [77],
      leftRunning: [],
      putOff: [],
    });
    const cleanupModule = await import('../../worktree/merged-cleanup.js');
    const cleanup = vi.spyOn(cleanupModule, 'cleanupMergedWork').mockResolvedValue({
      dryRun: true,
      base: 'origin/main',
      worktrees: [],
      localBranches: [],
      remoteBranches: [],
      nestedCopies: [],
      bytesReclaimed: 0,
    });
    try {
      const endTaskWorkers = defaultMergeCloseDeps.endTaskWorkers as NonNullable<
        MergeCloseDeps['endTaskWorkers']
      >;
      const cleanupMerged = defaultMergeCloseDeps.cleanupMerged as NonNullable<
        MergeCloseDeps['cleanupMerged']
      >;
      expect(await endTaskWorkers(root, ['T1'], true)).toEqual([77]);
      expect(stop).toHaveBeenCalledWith('T1', root, {}, { dryRun: true });
      await cleanupMerged(root, ['T1'], true);
      expect(cleanup).toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: root, taskIds: ['T1'], dryRun: true, rescue: true }),
      );
      await cleanupMerged(root, ['T1'], false);
      expect(cleanup).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectRoot: root,
          taskIds: ['T1'],
          dryRun: false,
          rescue: true,
        }),
        { mergeApply: true },
      );
      stop.mockResolvedValueOnce({
        leasesReleased: 0,
        dequeued: false,
        workersEnded: [],
        signalled: [],
        leftRunning: [],
        putOff: [{ target: 77, reason: 'report' }],
        serversStopped: [],
      });
      await expect(endTaskWorkers(root, ['T1'], false)).rejects.toThrow('put off');
      stop.mockRejectedValueOnce(new Error('ps failed'));
      await expect(endTaskWorkers(root, ['T1'], false)).rejects.toThrow('ps failed');
    } finally {
      stop.mockRestore();
      cleanup.mockRestore();
    }
  });
});

describe('merge sweep lock recovery, PID-reuse guard, exit cleanup and reporting (T14616, T14840)', () => {
  const lockPath = (): string => join(root, '.cleo', 'merge-sweep.lock');
  const scopedIt = it.runIf(process.platform === 'linux' || process.platform === 'darwin');
  let childBundleDir: string | null = null;
  let childBundlePath: string | null = null;

  /**
   * Build a standalone child ESM script that imports `acquireMergeSweepLock`
   * from `merge-close.ts` (same `esbuild` pattern as `logger.test.ts`). Cached
   * once for this describe block so child-process tests stay fast.
   */
  async function getLockChildBundle(): Promise<string> {
    if (childBundlePath && existsSync(childBundlePath)) return childBundlePath;
    childBundleDir = mkdtempSync(join(tmpdir(), 'cleo-lock-child-'));
    const here = dirname(fileURLToPath(import.meta.url));
    const outfile = join(childBundleDir, 'lock-child.mjs');
    const { build } = await import('esbuild');
    await build({
      stdin: {
        contents: [
          `import { acquireMergeSweepLock, claimMergeRefresh } from ${JSON.stringify(resolve(here, '../merge-close.ts'))};`,
          'import { writeFileSync } from "node:fs";',
          'const mode = process.argv[2];',
          'const storeRoot = process.argv[3];',
          'const extra = process.argv[4];',
          'if (mode === "race") {',
          '  const startAt = Number(extra);',
          '  while (Date.now() < startAt) { /* align concurrent racers */ }',
          '  let reclaimed = null;',
          '  const release = acquireMergeSweepLock(storeRoot, Date.now, (info) => { reclaimed = info; });',
          '  if (release) {',
          '    process.stdout.write(JSON.stringify({ won: true, pid: process.pid, reclaimed }) + "\\n");',
          '    setTimeout(() => { release(); process.exit(0); }, 250);',
          '  } else {',
          '    process.stdout.write(JSON.stringify({ won: false, pid: process.pid }) + "\\n");',
          '    process.exit(0);',
          '  }',
          '} else if (mode === "verdict") {',
          '  writeFileSync(storeRoot + "/.cleo/verdict-" + extra, "");',
          '  process.stdout.write(claimMergeRefresh(storeRoot, 7) ?? "");',
          '} else if (mode === "exit-124") {',
          '  const release = acquireMergeSweepLock(storeRoot);',
          '  if (!release) process.exit(2);',
          '  process.exit(124);',
          '} else if (mode === "uncaught") {',
          '  const release = acquireMergeSweepLock(storeRoot);',
          '  if (!release) process.exit(2);',
          '  setTimeout(() => { throw new Error("t14616-uncaught-boom"); }, 10);',
          '} else if (mode === "signal") {',
          '  const release = acquireMergeSweepLock(storeRoot);',
          '  if (!release) process.exit(2);',
          '  process.stdout.write("LOCKED\\n");',
          '  setTimeout(() => { release(); process.exit(3); }, 10_000);',
          '}',
        ].join('\n'),
        resolveDir: here,
        loader: 'ts',
      },
      alias: {
        '@cleocode/paths': resolve(here, '../../../../paths/src/index.ts'),
        '@cleocode/contracts/exit-codes.js': resolve(
          here,
          '../../../../contracts/src/exit-codes.ts',
        ),
      },
      plugins: [
        {
          name: 'unused-merge-close-deps',
          setup(pluginBuild) {
            // Only the lock helpers run in the child; stub every dynamic import
            // and the unused static sweep imports so the bundle stays tiny.
            pluginBuild.onResolve({ filter: /.*/ }, (args) => {
              if (
                args.kind === 'dynamic-import' ||
                /^\.\/command-context\.js$|^\.\.\/(git\/work-tree|project-scope)\.js$/.test(
                  args.path,
                )
              ) {
                return { path: args.path, namespace: 'stub' };
              }
              return undefined;
            });
            pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents:
                'export const createTaskCommandContext = () => { throw new Error("unused"); };' +
                'export const discoveryEnv = () => ({});' +
                'export const captureProjectScope = () => ({});' +
                'export const worktreeScope = () => ({});' +
                'export const _resolveMainRepoFromGitlink = () => null;' +
                'export const isGitLinkedCheckout = () => false;' +
                'export const retiredWorktreeRoot = () => null;' +
                'export const withoutWorktreeScope = (env) => env;',
              loader: 'js',
            }));
          },
        },
      ],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile,
      banner: {
        js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      },
      logLevel: 'silent',
    });
    childBundlePath = outfile;
    return outfile;
  }

  afterAll(() => {
    if (childBundleDir) {
      rmSync(childBundleDir, { recursive: true, force: true });
      childBundleDir = null;
      childBundlePath = null;
    }
  });

  function captureLiveToken(): string {
    const release = acquireMergeSweepLock(root);
    expect(release).not.toBeNull();
    try {
      return readFileSync(lockPath(), 'utf-8');
    } finally {
      release?.();
    }
  }

  scopedIt(
    'records owner pid, host and process start time, reclaims a dead holder immediately and reports reclaimedLock in the sweep result',
    async () => {
      const ownToken = captureLiveToken();
      expect(ownToken).toContain(`${process.pid}:`);
      expect(ownToken).toContain(`:host=${encodeURIComponent(hostname())}`);
      expect(ownToken).toMatch(/:start=[^:\s]+:v1:[a-f0-9]{64}$/);

      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(dead.status).toBe(0);
      const deadToken = ownToken.replace(/^\d+:/, `${dead.pid}:`);
      writeFileSync(lockPath(), deadToken);

      const { deps } = fakeDeps([]);
      const result = await sweepMergedClosures(root, { force: true }, deps);
      expect(result.swept).toBe(true);
      expect(result.reclaimedLock).toEqual({
        pid: dead.pid,
        host: hostname(),
        reason: 'pid-dead',
        ageMs: expect.any(Number),
      });
      expect(existsSync(lockPath())).toBe(false);
    },
  );

  scopedIt(
    'reclaims a lock whose PID was reused with a mismatched process start time and reports pid-reused',
    async () => {
      const ownToken = captureLiveToken();
      const mismatchedStart = encodeURIComponent('Thu Jan 01 00:00:00 1970');
      const reusedToken = ownToken.replace(/:start=[^:\s]+:/, `:start=${mismatchedStart}:`);
      expect(reusedToken).not.toBe(ownToken);
      writeFileSync(lockPath(), reusedToken);

      const { deps } = fakeDeps([]);
      const result = await sweepMergedClosures(root, { force: true }, deps);
      expect(result.swept).toBe(true);
      expect(result.reclaimedLock).toEqual({
        pid: process.pid,
        host: hostname(),
        reason: 'pid-reused',
        ageMs: expect.any(Number),
      });
    },
  );

  scopedIt(
    'respects a live holder with matching start time and reports holder pid and lock age in skippedReason (T14840)',
    async () => {
      const t0 = Date.now() - 42_000;
      const release = acquireMergeSweepLock(root, () => t0);
      expect(release).not.toBeNull();
      try {
        const { deps } = fakeDeps([]);
        const blocked = await sweepMergedClosures(
          root,
          { force: true },
          { ...deps, now: () => t0 + 42_000 },
        );
        expect(blocked.swept).toBe(false);
        expect(blocked.reclaimedLock).toBeUndefined();
        expect(blocked.skippedReason).toMatch(/another merge sweep is running/);
        expect(blocked.skippedReason).toContain(`pid ${process.pid}`);
        expect(blocked.skippedReason).toContain(`lock age 42s`);

        // Still protected even when the start-time probe cannot answer (inconclusive).
        expect(
          acquireMergeSweepLock(root, () => t0 + 2 * MERGE_SWEEP_LOCK_STALE_MS, undefined, {
            readStartTime: () => null,
          }),
        ).toBeNull();
      } finally {
        release?.();
      }
    },
  );

  scopedIt(
    'keeps the heartbeat backstop for foreign-host locks and reports stale-heartbeat once expired',
    async () => {
      const ownToken = captureLiveToken();
      const foreignScope = ownToken.slice(-64);
      const flippedScope = foreignScope.slice(0, -1) + (foreignScope.endsWith('a') ? 'b' : 'a');
      const t0 = Date.now() - MERGE_SWEEP_LOCK_STALE_MS - 10_000;
      const foreignToken = `424242:${t0}:0.5:host=remote-box.local:v1:${flippedScope}`;
      writeFileSync(lockPath(), foreignToken);

      // Fresh mtime: foreign host lock is NOT reclaimed even if pid is dead locally.
      const { deps } = fakeDeps([]);
      const blocked = await sweepMergedClosures(root, { force: true }, deps);
      expect(blocked.swept).toBe(false);
      expect(blocked.skippedReason).toContain('pid 424242 on remote-box.local');
      expect(blocked.skippedReason).toMatch(/lock age \d+s/);

      // Expired mtime: reclaimed via heartbeat backstop and reported.
      const oldSec = t0 / 1000;
      utimesSync(lockPath(), oldSec, oldSec);
      const reclaimed = await sweepMergedClosures(root, { force: true }, deps);
      expect(reclaimed.swept).toBe(true);
      expect(reclaimed.reclaimedLock).toEqual({
        pid: 424242,
        host: 'remote-box.local',
        reason: 'stale-heartbeat',
        ageMs: expect.any(Number),
      });
    },
  );

  scopedIt(
    'two concurrent racing reclaimers on a dead lock produce exactly one winner',
    async () => {
      const bundle = await getLockChildBundle();
      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
      expect(dead.status).toBe(0);
      const deadToken = captureLiveToken().replace(/^\d+:/, `${dead.pid}:`);
      writeFileSync(lockPath(), deadToken);

      const startAt = String(Date.now() + 250);
      const runRacer = () =>
        new Promise<{
          code: number | null;
          stdout: string;
          stderr: string;
        }>((resolveRun) => {
          const child = spawn(process.execPath, [bundle, 'race', root, startAt], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c: Buffer) => {
            stdout += c.toString();
          });
          child.stderr.on('data', (c: Buffer) => {
            stderr += c.toString();
          });
          child.on('exit', (code) => resolveRun({ code, stdout, stderr }));
        });

      const results = await Promise.all([runRacer(), runRacer()]);
      for (const r of results) {
        expect(r.code, r.stderr).toBe(0);
      }
      const parsed = results.map(
        (r) =>
          JSON.parse(r.stdout.trim()) as {
            won: boolean;
            pid: number;
            reclaimed?: MergeSweepReclaimedLock | null;
          },
      );
      const winners = parsed.filter((p) => p.won);
      const losers = parsed.filter((p) => !p.won);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(winners[0]?.reclaimed).toMatchObject({ reason: 'pid-dead', pid: dead.pid });
      expect(losers[0]?.reclaimed).toBeFalsy();
      expect(existsSync(lockPath())).toBe(false);
    },
    30_000,
  );

  scopedIt(
    '40 verdicts from 40 processes start one waiting refresh, which reflects the last one (T16493)',
    async () => {
      const id = await seedTask(['only criterion']);
      const open = { ...pr(7, `Closes: ${id} AC1`, []), mergedAt: '' };
      const { deps, calls } = fakeDeps([], [], [open]);
      const bundle = await getLockChildBundle();
      const running = acquireMergeSweepLock(root); // the one refresh that runs
      const tokens = await Promise.all(
        Array.from(
          { length: 40 },
          (_, n) =>
            new Promise<string>((done, fail) => {
              const child = spawn(process.execPath, [bundle, 'verdict', root, String(n)], {
                stdio: ['ignore', 'pipe', 'inherit'],
              });
              let out = '';
              child.stdout.on('data', (c: Buffer) => {
                out += c.toString();
              });
              child.on('error', fail);
              child.on('close', (code) => (code === 0 ? done(out) : fail(new Error(`${code}`))));
            }),
        ),
      );
      const started = tokens.filter((token) => token !== '');
      expect(started).toHaveLength(1);

      const read: number[] = [];
      let slept = 0;
      const asked: number[] = [];
      const result = await sweepMergedClosures(
        root,
        { prNumbers: [7], waitForLockMs: 60_000, refreshToken: started[0] },
        {
          ...deps,
          sleep: async () => {
            expect(claimMergeRefresh(root, 7)).toBeNull();
            if (++slept === 2) running?.();
          },
          viewPr: async () => {
            asked.push(slept);
            return open;
          },
          reviewVerdicts: async () => {
            // The place is free again before a verdict is read: a later one starts its own refresh.
            if (read.length === 0) {
              const next = claimMergeRefresh(root, 7);
              expect(next).not.toBeNull();
              holdMergeRefresh(root, 7, next ?? '')();
            }
            read.push(readdirSync(join(root, '.cleo')).filter((f) => /^verdict-/.test(f)).length);
            return [];
          },
        },
      );
      expect(result.swept).toBe(true);
      expect(asked).toEqual([2]);
      expect(read[0]).toBe(40);
      expect(calls.statuses).toHaveLength(1);
    },
    60_000,
  );

  it('a waiting refresh that died or never started leaves its place to the next (T16493)', () => {
    const slot = join(root, '.cleo', 'merge-refresh-7.wait');
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    writeFileSync(slot, `gone ${dead.pid}`);
    const token = claimMergeRefresh(root, 7);
    expect(token).not.toBeNull();
    expect(claimMergeRefresh(root, 7)).toBeNull();
    const old = (Date.now() - MERGE_REFRESH_START_GRACE_MS - 1_000) / 1000;
    utimesSync(slot, old, old);
    const next = claimMergeRefresh(root, 7);
    expect(next).not.toBeNull();
    // The late first one leaves the place of the next alone.
    holdMergeRefresh(root, 7, token ?? '')();
    expect(readFileSync(slot, 'utf-8')).toBe(next);
  });

  it.each([
    'gh: API rate limit already exceeded for user ID 1.',
    'gh: RATE_LIMITED',
  ])('a used-up GraphQL limit on the open PR list ends the sweep: %s (T16533)', async (stderr) => {
    const { deps, calls } = fakeDeps([]);
    const asked: string[][] = [];
    const listLabelledIssues = vi.fn(async () => []);
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], options: object) => {
      if (file !== 'gh') return actual.execFileSync(file, args, options);
      asked.push(args);
      if (args[1] === 'rate_limit') return '1798560000\n';
      throw Object.assign(new Error('gh failed'), { stderr });
    }) as typeof execFileSync);
    try {
      const result = await sweepMergedClosures(
        root,
        { force: true },
        { ...deps, listLabelledIssues, listOpenPrs: defaultMergeCloseDeps.listOpenPrs },
      );
      expect(result.swept).toBe(false);
      expect(result.skippedReason).toContain(new Date(1798560000_000).toISOString());
      expect(asked.map((args) => args[1])).toEqual(['graphql', 'rate_limit']);
      expect(calls.statuses).toHaveLength(0);
      expect(listLabelledIssues).not.toHaveBeenCalled();
    } finally {
      vi.mocked(execFileSync).mockImplementation(actual.execFileSync);
    }
  });

  it('a used-up GitHub limit ends the refresh at once and says until when (T16493)', async () => {
    const { deps, calls } = fakeDeps([], [], []);
    const asked: string[][] = [];
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], options: object) => {
      if (file !== 'gh') return actual.execFileSync(file, args, options);
      asked.push(args);
      if (args[1] === 'rate_limit') return '1798560000\n';
      throw Object.assign(new Error('gh failed'), {
        stderr: 'GraphQL: API rate limit already exceeded for user ID 1.',
      });
    }) as typeof execFileSync);
    try {
      const result = await sweepMergedClosures(
        root,
        { prNumbers: [7] },
        { ...deps, repoTargets: defaultMergeCloseDeps.repoTargets },
      );
      expect(result.swept).toBe(false);
      expect(result.refreshSkips?.[0]?.reason).toContain(new Date(1798560000_000).toISOString());
      expect(asked.map((args) => args.slice(0, 2))).toEqual([
        ['repo', 'view'],
        ['api', 'rate_limit'],
      ]);
      expect(calls.statuses).toHaveLength(0);
      expect(existsSync(lockPath())).toBe(false);
    } finally {
      vi.mocked(execFileSync).mockImplementation(actual.execFileSync);
    }
  });

  it('releases the lock when sweepMergedClosures throws and leaves no leftover process listeners', async () => {
    const before = {
      exit: process.listenerCount('exit'),
      uncaught: process.listenerCount('uncaughtExceptionMonitor'),
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
      sighup: process.listenerCount('SIGHUP'),
    };
    const { deps } = fakeDeps([]);
    await expect(
      sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          listMergedPrs: async () => {
            expect(existsSync(lockPath())).toBe(true);
            throw new Error('sweep exploded');
          },
        },
      ),
    ).rejects.toThrow('sweep exploded');
    expect(existsSync(lockPath())).toBe(false);
    expect(process.listenerCount('exit')).toBe(before.exit);
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before.uncaught);
    expect(process.listenerCount('SIGINT')).toBe(before.sigint);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
    expect(process.listenerCount('SIGHUP')).toBe(before.sighup);
  });

  it('releases the lock on direct process.exit (e.g. sweep child timeout 124) and on uncaught exception', async () => {
    const bundle = await getLockChildBundle();
    const exitRes = spawnSync(process.execPath, [bundle, 'exit-124', root], { encoding: 'utf-8' });
    expect(exitRes.status, exitRes.stderr).toBe(124);
    expect(existsSync(lockPath())).toBe(false);

    const uncaughtRes = spawnSync(process.execPath, [bundle, 'uncaught', root], {
      encoding: 'utf-8',
    });
    expect(uncaughtRes.status).not.toBe(0);
    expect(uncaughtRes.stderr).toContain('t14616-uncaught-boom');
    expect(existsSync(lockPath())).toBe(false);
  }, 30_000);

  it.each([
    'SIGINT',
    'SIGTERM',
    'SIGHUP',
  ] as const)('releases the lock before terminating on %s (T14840)', async (signal) => {
    const bundle = await getLockChildBundle();
    const child = spawn(process.execPath, [bundle, 'signal', root], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString();
    });
    const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((res) => {
      child.on('exit', (code, sig) => res({ code, sig }));
    });
    await new Promise<void>((res, rej) => {
      child.stdout.on('data', (c: Buffer) => {
        if (c.toString().includes('LOCKED')) res();
      });
      child.on('error', rej);
    });
    expect(existsSync(lockPath())).toBe(true);
    child.kill(signal);
    const outcome = await exited;
    expect(outcome.sig, stderr).toBe(signal);
    expect(existsSync(lockPath())).toBe(false);
  }, 30_000);
});

describe('the sweep proves a typed test gate from a merged CI results artifact (T14484)', () => {
  async function fixture(download: 'ok' | 'fails') {
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({
        evidence: { ciSatisfies: true, ciChecks: { jobs: { tests: ['Unit Tests*'] } } },
      }),
    );
    const id = await seedTask(['merged code ships']);
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'packages/x/src/a.test.ts'],
        expect: 'exit0',
        req: 'CI-1',
        description: 'the merged test file',
      },
      env.accessor,
    );
    const merged = pr(60, `Closes: ${id} AC1,AC2`);
    const sha = merged.mergeCommitSha!;
    // The artifact exactly as a unit shard uploads it: `gh run download` puts each in its own directory.
    const artifacts = join(root, 'artifacts');
    const shard = join(artifacts, 'test-timings-ubuntu-latest-24.16.0-1');
    mkdirSync(shard, { recursive: true });
    writeFileSync(
      join(shard, 'test-timings.json'),
      JSON.stringify({
        files: { 'packages/x/src/a.test.ts': 120 },
        results: { 'packages/x/src/a.test.ts': { status: 'passed', passed: 3, failed: 0 } },
      }),
    );
    const { deps, calls } = fakeDeps([merged]);
    const seen: Array<ReadonlyMap<string, string> | undefined> = [];
    const swept = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        typedGateCiProof: (storeRoot, repoRoot, task, mergeSha) =>
          proveTypedGatesByCi(task, storeRoot, repoRoot, mergeSha, {
            fetchChecks: async () => ({
              ok: true,
              checks: [
                {
                  id: 1,
                  name: 'Unit Tests (ubuntu-latest, shard 1)',
                  source: 'check-run',
                  status: 'completed',
                  conclusion: 'success',
                  headSha: sha,
                  runId: 9,
                },
              ],
            }),
            fetchTestResults: async () =>
              download === 'ok'
                ? { ok: true, artifacts: readTestResultsArtifacts(artifacts) }
                : { ok: false, reason: 'HTTP 410: artifact expired' },
          }),
        record: async (...args) => {
          const proven = worktreeScope.getStore()?.typedGateCiProven;
          seen.push(proven);
          return proven?.size
            ? deps.record(...args)
            : { ok: false, reason: 'typed gate CI-1 not run' };
        },
      },
    );
    return { id, swept, calls, seen };
  }

  it('closes the task with the proof from the artifact in the sweep scope', async () => {
    const { id, swept, calls, seen } = await fixture('ok');
    expect(seen.map((p) => (p ? [...p] : null))).toEqual([
      [
        [
          `${id}#CI-1`,
          'packages/x/src/a.test.ts: 3 passing in "Unit Tests (ubuntu-latest, shard 1)" on merge6000000',
        ],
      ],
    ]);
    expect(calls.complete).toEqual([id]);
    expect(swept.prs[0]?.outcomes[0]?.action).toBe('closed');
  });

  it('takes a test changed after the merge once a non-author accepted it, and asks for that (T15622)', async () => {
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({
        evidence: { ciSatisfies: true, ciChecks: { jobs: { tests: ['Unit Tests'] } } },
      }),
    );
    const id = await seedTask(['merged code ships']);
    const file = 'packages/x/src/a.test.ts';
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', file],
        expect: 'exit0',
        req: 'CI-2',
        description: 'the merged test file',
      },
      env.accessor,
    );
    const merged = pr(61, `Closes: ${id} AC1,AC2`);
    const head = merged.headRefOid ?? '';
    const newer = 'c'.repeat(40);
    const met = [verdict(id, 61, 'AC1', head, 'met'), verdict(id, 61, 'AC2', head, 'met')];
    const accepts = (v: ReviewVerdict): ReviewVerdict => ({
      ...v,
      id: `later-${v.id}`,
      createdAt: '2026-10-28T09:00:00Z',
      laterTest: { commit: newer, files: [file] },
    });
    const { deps, calls } = fakeDeps([merged]);
    let asked: string | undefined;
    const sweep = (verdicts: ReviewVerdict[]) =>
      sweepMergedClosures(
        root,
        { force: true },
        {
          ...deps,
          reviewVerdicts: async () => verdicts,
          typedGateCiProof: (storeRoot, repoRoot, task, mergeSha, reviewed) =>
            proveTypedGatesByCi(
              task,
              storeRoot,
              repoRoot,
              mergeSha,
              {
                fetchChecks: async (sha) => ({
                  ok: true,
                  checks: [
                    {
                      id: 1,
                      name: 'Unit Tests',
                      source: 'check-run',
                      status: 'completed',
                      conclusion: 'success',
                      headSha: sha,
                      event: 'push',
                      runId: sha === newer ? 2 : 1,
                    },
                  ],
                }),
                fetchTestResults: async (runId) => ({
                  ok: true,
                  artifacts:
                    runId === 2
                      ? [
                          {
                            name: 'test-timings-unit',
                            job: 'Unit Tests',
                            results: { [file]: { status: 'passed', passed: 3, failed: 0 } },
                          },
                        ]
                      : [],
                }),
                laterCommits: () => [newer],
                touchingCommits: () => [{ sha: newer, parents: 2 }],
              },
              reviewed,
            ),
          record: async (...args) => {
            const scope = worktreeScope.getStore();
            asked = scope?.typedGateReview?.get(`${id}#CI-2`);
            return scope?.typedGateCiProven?.size
              ? deps.record(...args)
              : { ok: false, reason: 'typed gate not run' };
          },
        },
      );

    const author = { sessionId: 'ses_author', agentId: 'author' };
    for (const [what, verdicts] of Object.entries({
      'no verdict on the changed test': met,
      'the verdict of an author': [
        { ...accepts(met[1]!), reviewer: author, createdAt: '2026-10-28T07:00:00Z' },
        ...met,
      ],
      'a verdict on another criterion': [...met, accepts(met[0]!)],
    })) {
      expect(waitingOn(await sweep(verdicts)), what).toMatch(
        /typed gate not run.*a\.test\.ts changed before the later run on cccccccccccc/,
      );
    }
    expect(calls.complete).toEqual([]);
    expect(asked).toContain(
      `cleo review verdict 61 --task ${id} --ac AC2 --met --commit ${newer} --files `,
    );
    expect(asked).toContain(file);

    expect((await sweep([...met, accepts(met[1]!)])).closed).toEqual([id]);
    expect(asked).toBeUndefined();
  });

  it('waits, naming the failed download, when the artifact cannot be read', async () => {
    const { swept, calls } = await fixture('fails');
    expect(calls.complete).toEqual([]);
    expect(waitingOn(swept)).toBe(
      "typed gate CI-1 not run (typed gates not proven by CI: downloading run 9's test results failed (HTTP 410: artifact expired))",
    );
  });
});

describe('a PR that landed inside a joint branch closes on the joint PR (T16335)', () => {
  const draftOnly: GhPrViewPayload['statusCheckRollup'] = [
    {
      name: 'CI (draft, lint only)',
      workflowName: 'CI',
      conclusion: 'SUCCESS',
      status: 'COMPLETED',
    },
  ];

  /** Member #50 with its `own` checks (default: only a draft run), landed by joint PR #60 with `rollup`. */
  async function sweepMember(
    rollup: GhPrViewPayload['statusCheckRollup'],
    change: Partial<MergeCloseDeps> = {},
    own: GhPrViewPayload['statusCheckRollup'] = draftOnly,
  ) {
    const id = await seedTask(['only criterion']);
    const member = pr(50, `Closes: ${id} AC1`, own);
    const joint = pr(60, 'train of #50', rollup);
    const { deps, calls } = fakeDeps([member]);
    const proofShas: string[] = [];
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: true } }),
    );
    const result = await sweepMergedClosures(
      root,
      { force: true },
      {
        ...deps,
        viewPr: async (_root, n) => (n === 60 ? joint : n === 50 ? member : null),
        typedGateCiProof: async (_store, _root, _task, sha) => {
          proofShas.push(sha);
          return { proven: new Map<string, string>(), problems: [] };
        },
        jointLanding: async () => ({
          ok: true,
          landing: {
            number: 60,
            headRefName: 'train/x',
            baseRefName: 'main',
            state: 'MERGED',
            headRefOid: joint.headRefOid,
            mergeCommitSha: joint.mergeCommitSha ?? '',
            body: '',
          },
          files: ['a.ts'],
          deleted: [],
        }),
        ...change,
      },
    );
    return { id, member, joint, result, calls, proofShas };
  }

  it.each([
    ['only a draft run', draftOnly],
    ['its own green run', green],
  ])('a member with %s closes on its verdicts and the green joint run, and the record names both PRs', async (_what, own) => {
    const { id, joint, result, calls, proofShas } = await sweepMember(green, {}, own);
    expect(result.closed).toEqual([id]);
    expect(result.prs[0]?.outcomes[0]?.reason).toMatch(/CI from joint PR #60/);
    expect(calls.record).toEqual([{ taskId: id, prNumber: 50, acs: ['AC1'], dryRun: false }]);
    expect(proofShas).toEqual([joint.mergeCommitSha]);
    const [row] = await mergeRows(id);
    expect(JSON.parse(row?.detailsJson ?? '{}')).toMatchObject({
      prNumber: 50,
      jointPr: 60,
      jointMergeSha: joint.mergeCommitSha,
    });
  });

  it.each([
    ['red', red],
    ['a green draft run only', draftOnly],
  ])('refuses when the joint PR is %s', async (_what, rollup) => {
    const { result, calls } = await sweepMember(rollup);
    expect(result.closed).toEqual([]);
    expect(result.refused[0]?.reason).toMatch(/joint PR #60's required checks were not green/);
    expect(calls.record).toHaveLength(0);
  });

  it('refuses a member with its own green run when the joint branch undid part of its change', async () => {
    const { result, calls } = await sweepMember(
      green,
      {
        jointLanding: async () => ({
          ok: false,
          codeName: 'E_EVIDENCE_CONTENT_MISMATCH',
          reason: 'the merge undid a.ts',
        }),
      },
      green,
    );
    expect(result.closed).toEqual([]);
    expect(result.refused[0]?.reason).toBe('the merge undid a.ts');
    expect(calls.record).toHaveLength(0);
  });

  it('a verdict on an older head of the member still closes nothing', async () => {
    const { result, calls } = await sweepMember(green, {
      reviewVerdicts: async (_store, taskId) => [verdict(taskId, 50, 'AC1', 'f'.repeat(40), 'met')],
    });
    expect(result.closed).toEqual([]);
    expect(waitingOn(result)).toMatch(/AC1: no verdict on head/);
    expect(calls.record).toHaveLength(0);
  });

  it('refuses on a failed git proof, and waits when the proof could not be read', async () => {
    const mismatch = await sweepMember(green, {
      jointLanding: async () => ({
        ok: false,
        codeName: 'E_EVIDENCE_CONTENT_MISMATCH',
        reason: 'not a merged parent',
      }),
    });
    expect(mismatch.result.refused[0]?.reason).toMatch(/not a merged parent/);
    const unread = await sweepMember(green, {
      jointLanding: async () => ({
        ok: false,
        codeName: 'E_EVIDENCE_TOOL_FAILED',
        reason: 'gh timed out',
      }),
    });
    expect(waitingOn(unread.result)).toMatch(/gh timed out/);
  });

  it('a PR that landed directly on a green draft run alone is refused', async () => {
    const { result } = await sweepMember(green, { jointLanding: async () => null });
    expect(result.closed).toEqual([]);
    expect(result.refused[0]?.reason).toMatch(/not green/);
  });
});
