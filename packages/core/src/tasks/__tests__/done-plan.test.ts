/**
 * `cleo done --plan` — the read-only evidence planner (T12623).
 *
 * The fixture is a real CLEO store inside a real git repository with a real
 * `origin`, so the plan is derived from the same git state `cleo verify`
 * validates. Pinned here:
 *
 *  1. conservative AC mapping — a criterion maps only when every path it
 *     names is in the diff; everything else is asked, never guessed;
 *  2. the planned atoms pass the EXISTING `validateAtom` and
 *     `checkTaskEvidenceContext`, so the plan is not a second validator;
 *  3. zero writes — task row, audit rows, `.cleo/audit` and the tool cache are
 *     byte-identical after planning;
 *  4. research and no-change-set tasks.
 *
 * @task T12623
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { EvidenceAtom, VerificationGate } from '@cleocode/contracts';
import { formatGateRequirementHint } from '@cleocode/contracts/evidence-atom-schema.js';
import type { ProjectContext } from '@cleocode/contracts/project-context.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T13964: scripted memory pressure must never run the host's real top/ps probe.
vi.mock('../../resources/top-memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../resources/top-memory.js')>()),
  topMemoryConsumers: () => [],
}));

import { engineSuccess } from '../../engine-result.js';
import { canonicalProjectId } from '../../nexus/identity.js';
import { getProjectRoot } from '../../paths.js';
import {
  captureProjectScope,
  readProjectInfoAtDirectorySync,
  worktreeScope,
} from '../../project-scope.js';
import { ResourceMonitor } from '../../resources/monitor.js';
import { _resetMemoryGateForTest } from '../../resources/pressure-gate.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { resetDbState } from '../../store/sqlite.js';
import { createSqliteDataAccessor } from '../../store/sqlite-data-accessor.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { acTextHash } from '../ac-identity.js';
import { acItemToText } from '../ac-table.js';
import { addTask } from '../add.js';
import { type ChangeSetDeps, deriveTaskChangeSet, dirtyTreeBlocker } from '../change-set.js';
import { createTaskCommandContext } from '../command-context.js';
import { satisfyGatesFromMergedCi } from '../complete-ci.js';
import {
  type DeriveTaskEvidenceOptions,
  deriveTaskEvidence,
  notReadyReason,
  planTaskDone,
  shellQuote,
} from '../done-plan.js';
import { recordTaskDone } from '../done-record.js';
import {
  checkGateEvidenceMinimum,
  checkTaskEvidenceContext,
  parseEvidence,
  validateAtom,
} from '../evidence.js';
import { previewTaskGates } from '../gate-preview.js';
import { executableInvocation } from '../gate-runner.js';
import { gateStaleness } from '../gate-staleness.js';
import { reqAdd } from '../req.js';
import { captureTreeHash, runToolCached } from '../tool-cache.js';
import { resolveToolCommand } from '../tool-resolver.js';
import { acquireGlobalSlot } from '../tool-semaphore.js';
import { useRealToolRunner } from './real-tool-runner.js';

// These tests spawn tiny real commands on purpose (T13203 guard opt-in).
useRealToolRunner();

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}

function plannedCleo(executionRoot: string, ...commands: string[]): string {
  return createTaskCommandContext(root, executionRoot).cleo(...commands);
}

const deps: ChangeSetDeps = {
  listMergedPrs: async () => ({ ok: true, prs: [] }),
  listPrsForCommit: async () => [],
  listTaskDocs: async () => [],
  listTaskDecisions: async () => [],
  env: {},
};

const retryFlagCases = [
  { runTyped: false, satisfies: undefined, flags: '' },
  { runTyped: true, satisfies: undefined, flags: ' --run-typed' },
  { runTyped: false, satisfies: 'all', flags: ' --satisfies all' },
  { runTyped: true, satisfies: 'all', flags: ' --run-typed --satisfies all' },
  { runTyped: false, satisfies: ['AC1'], flags: ' --satisfies AC1' },
  { runTyped: true, satisfies: ['AC1'], flags: ' --run-typed --satisfies AC1' },
] as const;

let env: TestDbEnv;
let root: string;

/** Turn the fixture store into a git repo with an origin whose HEAD is main. */
function initRepo(dir: string): void {
  rmSync(join(dir, '.git'), { recursive: true, force: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, '.gitignore'), '.cleo/\n.cleo-home/\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  const origin = `${dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(dir, ['remote', 'add', 'origin', origin]);
  git(dir, ['push', '-q', '-u', 'origin', 'main']);
  git(dir, ['remote', 'set-head', 'origin', 'main']);
  // Deterministic tools: every gate command resolves from project-context.
  writeFileSync(
    join(dir, '.cleo', 'project-context.json'),
    JSON.stringify({
      primaryType: 'node',
      testing: { command: 'node -e 0' },
      lint: { command: 'node -e 0' },
      typecheck: { command: 'node -e 0' },
    }),
  );
}

async function seedTask(acceptance: string[], kind: 'work' | 'research' | 'bug' = 'work') {
  const result = await addTask(
    {
      title: `plan fixture ${acceptance.length}`,
      description: `seeded fixture for the done planner (${kind})`,
      acceptance,
      kind,
      skipContainmentInvariant: true,
    },
    root,
    env.accessor,
  );
  return result.task.id;
}

/** Commit work on task/<id> touching src/a.ts. */
function commitOnTaskBranch(taskId: string): string {
  git(root, ['switch', '-q', '-c', `task/${taskId}`]);
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
  git(root, ['commit', '-q', '-am', `${taskId}: change a`]);
  return git(root, ['rev-parse', 'HEAD']);
}

/**
 * Cache a passing whole-suite tool:test for the current tree, as an explicit
 * prior run would. T13647 (owner decision 2026-10-12, "never run whole
 * suites"): cleo done never plans a whole suite it must execute, but a result
 * already cached for this tree runs nothing and still binds. Tests about other
 * behaviour use this so their tool:test is a cache hit, not a planned run.
 */
async function cacheTestPass(): Promise<void> {
  const test = resolveToolCommand('test', root);
  if (!test.ok) throw new Error(test.reason);
  await runToolCached(test.command, root, { executionRoot: root, skipGlobalSemaphore: true });
}

/**
 * T13647 (owner decision 2026-10-12, "never run whole suites"): a whole-suite
 * tool:test cleo done would have to run is refused with test-run-needed, never
 * planned.
 */
function expectWholeSuiteRefused(
  plan: Awaited<ReturnType<typeof deriveTaskEvidence>>,
  reason?: RegExp,
): void {
  expect(plan.toolRuns.find((r) => r.gate === 'testsPassed')).toBeUndefined();
  const refusal = plan.blockers.find((b) => b.code === 'test-run-needed');
  expect(refusal?.message).toMatch(/never runs a whole suite on its own/);
  if (reason) expect(refusal?.message).toMatch(reason);
  expect(refusal?.next?.why).toMatch(/testing\.affectedCommand/);
  expect(plan.ready).toBe(false);
}

/** Hash every file under a directory (missing directory → empty map). */
function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    try {
      out[name] = createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch {
      out[name] = 'dir';
    }
  }
  return out;
}

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  process.env['CLEO_DIR'] = env.cleoDir;
  initRepo(root);
});

afterEach(async () => {
  delete process.env['CLEO_DIR'];
  resetDbState();
  await env.cleanup();
  rmSync(`${root}-origin.git`, { recursive: true, force: true });
});

describe('AC mapping is conservative', () => {
  it('maps an AC whose every named file is in the diff, and asks for the rest', async () => {
    const id = await seedTask(['Change src/a.ts to return 2', 'Handles every edge case']);
    commitOnTaskBranch(id);
    await cacheTestPass();

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });

    expect(plan.changeSet.source).toBe('branch');
    const [ac1, ac2] = plan.acMapping;
    expect(ac1).toMatchObject({ alias: 'AC1', mapped: true, basis: 'files-in-diff' });
    expect(ac1?.gates).toEqual(['implemented']);
    // "test"-like wording is NOT a mapping signal.
    expect(ac2).toMatchObject({ alias: 'AC2', mapped: false, basis: 'none', gates: [] });
    expect(plan.needsSatisfies).toEqual(['AC2']);
    expect(plan.ready).toBe(false);
    expect(plan.blockers.map((b) => b.code)).toEqual(['ac-mapping-needed']);
    expect(plan.next?.command).toBe(plannedCleo(root, `cleo done ${id} --plan --satisfies AC2`));
  });

  it('an AC naming a file outside the diff stays unmapped', async () => {
    const id = await seedTask(['Change src/a.ts and src/b.ts together']);
    commitOnTaskBranch(id);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.acMapping[0]).toMatchObject({ mapped: false, basis: 'none' });
    expect(plan.acMapping[0]?.files).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('a path-suffix match is not a match: src/a.ts does not map when only pkg/x/src/a.ts changed', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    mkdirSync(join(root, 'pkg', 'x', 'src'), { recursive: true });
    writeFileSync(join(root, 'pkg', 'x', 'src', 'a.ts'), 'export const x = 1;\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', `${id}: nested a.ts only`]);

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet.files).toEqual(['pkg/x/src/a.ts']);
    expect(plan.acMapping[0]).toMatchObject({ mapped: false, basis: 'none' });
    expect(plan.needsSatisfies).toEqual(['AC1']);
  });

  it('--satisfies fans the answer out to every gate and yields runnable commands', async () => {
    const id = await seedTask(['Change src/a.ts to return 2', 'Handles every edge case']);
    const head = commitOnTaskBranch(id);
    await cacheTestPass();

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: ['ac2'],
    });

    expect(plan.acMapping[1]).toMatchObject({ basis: 'agent', mapped: true });
    expect(plan.acMapping[1]?.gates).toEqual(['implemented', 'testsPassed', 'qaPassed']);
    expect(plan.blockers).toEqual([]);
    expect(plan.ready).toBe(true);
    expect(plan.commands).toEqual([
      plannedCleo(
        root,
        `cleo verify ${id} --gate implemented --evidence 'commit:${head};files:src/a.ts;satisfies:${id}#AC1;satisfies:${id}#AC2'`,
      ),
      plannedCleo(
        root,
        `cleo verify ${id} --gate testsPassed --evidence 'tool:test;satisfies:${id}#AC2'`,
      ),
      plannedCleo(
        root,
        `cleo verify ${id} --gate qaPassed --evidence 'tool:lint;tool:typecheck;satisfies:${id}#AC2'`,
      ),
      plannedCleo(root, `cleo complete ${id}`),
    ]);
  });

  it('rejects a --satisfies alias the task does not have', async () => {
    const id = await seedTask(['Change src/a.ts']);
    await expect(
      deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps, satisfies: ['AC9'] }),
    ).rejects.toThrow(/AC9/);
  });
});

describe('planned atoms pass the existing validators (T12623 AC3)', () => {
  it('validateAtom + gate minimum + checkTaskEvidenceContext accept the implemented plan', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    const planned = plan.gates.find((g) => g.gate === 'implemented')?.evidence;
    expect(planned).toBeTruthy();

    const parsed = parseEvidence(planned ?? '');
    const context = {
      task: (await env.accessor.loadSingleTask(id))!,
      gates: ['implemented'] as VerificationGate[],
      criteria: await env.accessor.getAcRows(id),
    };
    const commitSha = parsed.atoms.find((a) => a.kind === 'commit');
    const atoms: EvidenceAtom[] = [];
    for (const atom of parsed.atoms) {
      const result = await validateAtom(
        atom,
        root,
        id,
        commitSha?.kind === 'commit' ? commitSha.sha : undefined,
        context,
      );
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      if (result.ok) atoms.push(result.atom);
    }
    expect(checkGateEvidenceMinimum('implemented', atoms)).toBeNull();
    expect(checkTaskEvidenceContext(context, 'implemented', atoms)).toBeNull();
  });
});

describe('a checkout detached at the change-set commit measures the cited tree (T14059)', () => {
  const codes = (plan: Awaited<ReturnType<typeof deriveTaskEvidence>>): string[] =>
    plan.blockers.map((b) => b.code);

  it('a clean checkout detached at the task branch tip passes the checkout check', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const sha = commitOnTaskBranch(id);
    git(root, ['switch', '-q', '--detach', `task/${id}`]);

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet).toMatchObject({
      source: 'branch',
      headRef: `task/${id}`,
      commitSha: sha,
    });
    expect(codes(plan)).not.toContain('checkout-required');
    expect(codes(plan)).not.toContain('dirty-tree');
  });

  it.each(retryFlagCases)('a branch checkout remedy preserves flags "$flags"', async ({
    runTyped,
    satisfies,
    flags,
  }) => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 3;\n');
    git(root, ['commit', '-q', '-am', `${id}: change a again`]);
    git(root, ['switch', '-q', '--detach', `task/${id}~1`]);

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      runTyped,
      satisfies,
    });
    expect(plan.changeSet.source).toBe('branch');
    const refusal = plan.blockers.find((b) => b.code === 'checkout-required');
    expect(refusal?.next?.command).toBe(
      `git -C ${root} switch task/${id} && ${plannedCleo(root, `cleo done ${id}${flags}`)}`,
    );
    expect(plan.ready).toBe(false);
  });

  it.each(retryFlagCases)('a commit checkout remedy preserves flags "$flags"', async ({
    runTyped,
    satisfies,
    flags,
  }) => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: land change`]);
    git(root, ['push', '-q', 'origin', 'main']);
    const sha = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', '--detach', 'HEAD~1']);

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      commit: sha,
      runTyped,
      satisfies,
    });
    expect(plan.changeSet.source).toBe('commit');
    const refusal = plan.blockers.find((b) => b.code === 'checkout-required');
    expect(refusal?.next?.command).toBe(
      `git -C ${root} switch --detach origin/main && ${plannedCleo(root, `cleo done ${id} --commit ${sha}${flags}`)}`,
    );
    expect(plan.ready).toBe(false);
  });

  it('a dirty checkout detached at the tip is refused', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    git(root, ['switch', '-q', '--detach', `task/${id}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 4;\n');

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(codes(plan)).toContain('dirty-tree');
    expect(plan.ready).toBe(false);
  });
});

describe('a plan that is not ready names why (T14095)', () => {
  /** The invariant: ready:false always carries a blocker or a readyReason. */
  function expectExplained(plan: Awaited<ReturnType<typeof deriveTaskEvidence>>): void {
    if (!plan.ready) expect(plan.blockers.length > 0 || plan.readyReason !== undefined).toBe(true);
  }

  it('a done task says it is already done, never ready:false with no reason', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    await env.accessor.updateTaskFields(id, { status: 'done', pipelineStage: 'contribution' });
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.ready).toBe(false);
    expect(plan.readyReason).toMatch(new RegExp(`${id} is already done`));
    expectExplained(plan);
  });

  it('holds for an open task with work, without work, and after --satisfies', async () => {
    const bare = await seedTask(['Handles every edge case']);
    expectExplained(await deriveTaskEvidence(bare, { projectRoot: root, cwd: root, deps }));
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    expectExplained(await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps }));
    expectExplained(
      await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps, satisfies: 'all' }),
    );
  });

  it('a plan with no blocker and no command says there is nothing to run', () => {
    expect(notReadyReason('T1', 'pending', false, [])).toMatch(/T1 has no command to run/);
    expect(notReadyReason('T1', 'pending', true, [])).toBeNull();
    const blocker = {
      code: 'manual-gate' as const,
      message: 'record it',
      next: { command: 'cleo verify T1', why: 'manual' },
    };
    expect(notReadyReason('T1', 'pending', false, [blocker])).toBeNull();
  });
});

describe('tool runs are planned, never executed', () => {
  it('reports a fresh cached pass for a tool already run on this tree, and a miss otherwise', async () => {
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    const test = resolveToolCommand('test', root);
    if (!test.ok) throw new Error(test.reason);
    await runToolCached(test.command, root, { executionRoot: root, skipGlobalSemaphore: true });

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    const byTool = Object.fromEntries(plan.toolRuns.map((r) => [r.tool, r.cache]));
    expect(byTool).toEqual({ test: 'fresh-pass', lint: 'miss', typecheck: 'miss' });
  });
});

describe('zero writes (T12623 AC2)', () => {
  it('leaves the task row, audit rows, .cleo/audit and the tool cache unchanged', async () => {
    const id = await seedTask(['Change src/a.ts to return 2', 'Handles every edge case']);
    commitOnTaskBranch(id);

    const before = {
      task: JSON.stringify(await env.accessor.loadSingleTask(id)),
      auditRows: JSON.stringify(await env.accessor.queryAuditLog({ taskIds: [id] })),
      auditDir: snapshotDir(join(root, '.cleo', 'audit')),
      cache: snapshotDir(join(root, '.cleo', 'cache')),
    };

    await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps, satisfies: 'all' });

    const after = {
      task: JSON.stringify(await env.accessor.loadSingleTask(id)),
      auditRows: JSON.stringify(await env.accessor.queryAuditLog({ taskIds: [id] })),
      auditDir: snapshotDir(join(root, '.cleo', 'audit')),
      cache: snapshotDir(join(root, '.cleo', 'cache')),
    };
    expect(after).toEqual(before);
  });
});

describe('merged-PR CI replaces local tool runs when the project opts in (T12634)', () => {
  async function mergedPrPlan(optIn: boolean, prepare?: (id: string) => Promise<void>) {
    const { id, prDeps } = await mergedPrSetup(optIn, prepare);
    return deriveTaskEvidence(id, { projectRoot: root, cwd: root, satisfies: 'all', deps: prDeps });
  }

  async function mergedPrSetup(
    optIn: boolean,
    prepare?: (id: string) => Promise<void>,
    mergeMode: '--squash' | '--no-ff' = '--squash',
  ) {
    const id = await seedTask(['Change src/a.ts to return 2']);
    if (prepare) await prepare(id);
    commitOnTaskBranch(id);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', mergeMode, `task/${id}`, '-m', `${id}: merge (#42)`]);
    if (mergeMode === '--squash') git(root, ['commit', '-q', '-m', `${id}: squash (#42)`]);
    const merge = git(root, ['rev-parse', 'HEAD']);
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        evidence: {
          ciSatisfies: optIn,
          ciChecks: {
            tests: ['CI'],
            qa: ['CI'],
            jobs: { tests: ['Unit Tests*'], qa: ['Type Check'] },
          },
        },
      }),
    );
    const prDeps: ChangeSetDeps = {
      ...deps,
      listMergedPrs: async () => ({
        ok: true,
        prs: [{ number: 42, title: `${id}: work`, body: '', headRefName: `task/${id}` }],
      }),
      viewPr: async (n) => ({
        number: n,
        title: '',
        headRefName: `task/${id}`,
        baseRefName: 'main',
        state: 'MERGED',
        mergedAt: '2026-09-28T00:00:00Z',
        headRefOid: null,
        mergeCommitSha: merge,
      }),
      findPrByHead: async () => null,
      resolvePr: async (n) => ({
        ok: true,
        prNumber: n,
        mergeCommitSha: merge,
        mergedAt: '2026-09-28T00:00:00Z',
        successCount: 1,
        totalChecks: 1,
        cacheHit: false,
        title: '',
        body: '',
        headRefName: `task/${id}`,
        changedPaths: ['src/a.ts'],
        changedFileCount: 1,
      }),
    };
    return { id, prDeps };
  }

  it.each([
    'unstaged',
    'staged',
  ])('T14517: refuses a detached merge checkout with a %s tracked edit', async (edit) => {
    const { id, prDeps } = await mergedPrSetup(false);
    const merge = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', '--detach', merge]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 4;\n');
    if (edit === 'staged') git(root, ['add', 'src/a.ts']);

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: prDeps,
    });
    expect(plan.changeSet).toMatchObject({ source: 'pr', mergeCommitSha: merge });
    expect(plan.blockers.map((b) => b.code)).not.toContain('checkout-required');
    const dirty = plan.blockers.find((b) => b.code === 'dirty-tree');
    expect(dirty).toMatchObject({
      message: expect.stringContaining('uncommitted tracked changes'),
      // T14523: a local commit would still contain the merge, so the remedy
      // stashes the unreviewed edits rather than committing them.
      next: { command: expect.stringContaining('stash push') },
    });
    expect(dirty?.next?.command).not.toContain('commit');
    expect(plan.ready).toBe(false);
  });

  it('T14517: allows untracked worktree-include files in a detached merge checkout', async () => {
    const { id, prDeps } = await mergedPrSetup(false);
    git(root, ['switch', '-q', '--detach', 'HEAD']);
    writeFileSync(join(root, '.npmrc'), 'registry=https://registry.npmjs.org/\n');

    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: prDeps });
    expect(plan.changeSet.source).toBe('pr');
    expect(plan.blockers.map((b) => b.code)).not.toContain('checkout-required');
    expect(plan.blockers.map((b) => b.code)).not.toContain('dirty-tree');
  });

  describe('T13495: a tree-pinned scoped testsPassed after the merge', () => {
    async function record(id: string, treeHash: string | null): Promise<void> {
      // T14037: the plan re-validates recorded atoms as complete does, so the
      // report must exist with the recorded bytes (outside the checkout).
      const report = `${root}-${id}-r.json`;
      writeFileSync(report, '{}');
      const atom = {
        kind: 'test-run',
        path: report,
        resolvedPath: report,
        sha256: createHash('sha256').update('{}').digest('hex'),
        passCount: 1,
        failCount: 0,
        skipCount: 0,
        ...(treeHash ? { treeHash } : {}),
      };
      const verification = {
        passed: false,
        round: 1,
        gates: { testsPassed: true },
        failureLog: [],
        lastAgent: null,
        lastUpdated: null,
        evidence: {
          testsPassed: { atoms: [atom], capturedAt: '2026-10-01T00:00:00Z', capturedBy: 'test' },
        },
      };
      await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
    }

    it('stands at the recorded tree when the merge carries the change byte for byte', async () => {
      const { id, prDeps } = await mergedPrSetup(false);
      git(root, ['switch', '-q', `task/${id}`]);
      await record(id, await captureTreeHash(root));
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: prDeps });
      expect(plan.gates.find((g) => g.gate === 'testsPassed')?.passed).toBe(true);
      expect(plan.changeSet.warnings.join(' ')).not.toMatch(/scoped run/);
    });

    it('does not stand when the merge commit changed the file, and the plan says why', async () => {
      const { id, prDeps } = await mergedPrSetup(false, async () => {});
      // Re-point the merged PR at a merge that altered the change's file.
      git(root, ['switch', '-q', 'main']);
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 3;\n');
      git(root, ['commit', '-q', '--amend', '-am', `${id}: squash, edited (#42)`]);
      const edited = git(root, ['rev-parse', 'HEAD']);
      const deps2: ChangeSetDeps = {
        ...prDeps,
        viewPr: async (n) => ({
          number: n,
          title: '',
          headRefName: `task/${id}`,
          baseRefName: 'main',
          state: 'MERGED',
          mergedAt: '2026-09-28T00:00:00Z',
          headRefOid: null,
          mergeCommitSha: edited,
        }),
        resolvePr: async (n) => ({
          ok: true,
          prNumber: n,
          mergeCommitSha: edited,
          mergedAt: '2026-09-28T00:00:00Z',
          successCount: 1,
          totalChecks: 1,
          cacheHit: false,
          title: '',
          body: '',
          headRefName: `task/${id}`,
          changedPaths: ['src/a.ts'],
          changedFileCount: 1,
        }),
      };
      git(root, ['switch', '-q', `task/${id}`]);
      await record(id, await captureTreeHash(root));
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: deps2 });
      expect(plan.gates.find((g) => g.gate === 'testsPassed')?.passed).toBe(false);
      expect(plan.changeSet.warnings.join(' ')).toMatch(
        /does not carry across the merge because the change's files at merge commit .* differ/,
      );
      // T13641/T13642: no whole-suite fallback. The plan is not ready and
      // names the differing file, and cleo done runs no tool at all.
      expect(plan.toolRuns.map((r) => r.tool)).not.toContain('test');
      const refusal = plan.blockers.find((b) => b.code === 'test-run-needed');
      expect(refusal?.message).toMatch(/never runs a whole suite[\s\S]*src\/a\.ts/);
      const runTool = vi.fn();
      const done = await recordTaskDone(id, {
        projectRoot: root,
        cwd: root,
        deps: deps2,
        steps: { runTool },
      });
      expect(done.success).toBe(false);
      expect(runTool).not.toHaveBeenCalled();
    });
  });

  /** Component #42 (task/<id>) merged into integration/i, which #41 squash-landed on main. */
  async function integrationSetup() {
    const id = await seedTask(['Change src/a.ts to return 2']);
    git(root, ['switch', '-q', '-c', 'integration/i']);
    writeFileSync(join(root, 'src', 'i.ts'), 'export const i = 1;\n');
    git(root, ['add', 'src/i.ts']);
    git(root, ['commit', '-q', '-m', 'integration work']);
    commitOnTaskBranch(id);
    git(root, ['switch', '-q', 'integration/i']);
    git(root, ['merge', '-q', '--no-ff', '-m', `Merge #42 ${id}`, `task/${id}`]);
    const componentMerge = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--squash', 'integration/i']);
    git(root, ['commit', '-q', '-m', 'integration (#41)']);
    const integrationMerge = git(root, ['rev-parse', 'HEAD']);
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        evidence: {
          ciSatisfies: true,
          ciChecks: {
            tests: ['CI'],
            qa: ['CI'],
            jobs: { tests: ['Unit Tests*'], qa: ['Type Check'] },
          },
        },
      }),
    );
    const integration = {
      number: 41,
      title: 'integration',
      headRefName: 'integration/i',
      baseRefName: 'main',
      state: 'MERGED',
      mergedAt: '2026-09-28T00:00:00Z',
      headRefOid: componentMerge,
      mergeCommitSha: integrationMerge,
    };
    const prDeps: ChangeSetDeps = {
      ...deps,
      listMergedPrs: async () => ({
        ok: true,
        prs: [
          { number: 42, title: `${id}: work`, body: '', headRefName: `task/${id}` },
          { number: 41, title: 'integration', body: `lands ${id}`, headRefName: 'integration/i' },
        ],
      }),
      viewPr: async (n) =>
        n === 41
          ? integration
          : {
              ...integration,
              number: 42,
              title: `${id}: work`,
              headRefName: `task/${id}`,
              baseRefName: 'integration/i',
              headRefOid: null,
              mergeCommitSha: componentMerge,
            },
      findPrByHead: async () => integration,
      resolvePr: async (n) => ({
        ok: true,
        prNumber: n,
        mergeCommitSha: integrationMerge,
        mergedAt: '2026-09-28T00:00:00Z',
        successCount: 1,
        totalChecks: 1,
        cacheHit: false,
        title: 'integration',
        body: `lands ${id}`,
        headRefName: 'integration/i',
        headRefOid: componentMerge,
        changedPaths: ['src/a.ts', 'src/i.ts'],
        changedFileCount: 2,
      }),
    };
    return { id, prDeps };
  }

  it("a component landed by an integration PR uses the integration PR's CI: no tool run, not stacked (T12672)", async () => {
    const { id, prDeps } = await integrationSetup();
    for (const prNumber of [undefined, 41, 42]) {
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        deps: prDeps,
        previewEvidence: async () => ({ ok: true }),
        ...(prNumber !== undefined ? { prNumber } : {}),
      });
      const label = `--pr ${prNumber ?? '(discovered)'}`;
      expect(plan.changeSet.stackedOn, label).toBeUndefined();
      expect(plan.changeSet.prNumber, label).toBe(41);
      expect(plan.changeSet.componentPrNumber, label).toBe(42);
      expect(plan.toolRuns, label).toEqual([]);
      expect(plan.blockers, label).toEqual([]);
      const ev = Object.fromEntries(plan.gates.map((g) => [g.gate, g.evidence]));
      // Both PR numbers, and the component's file only (not src/i.ts).
      expect(ev['implemented'], label).toBe(`pr:42@41;files:src/a.ts;satisfies:${id}#AC1`);
      expect(ev['testsPassed'], label).toBe(`ci:42@41;satisfies:${id}#AC1`);
      expect(ev['qaPassed'], label).toBe(`ci:42@41;satisfies:${id}#AC1`);
    }
  });

  it("--pr <component> GitHub marked MERGED (or closed by hand) plans the integration PR's CI, never its own (T12710)", async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const componentHead = commitOnTaskBranch(id);
    git(root, ['switch', '-q', 'main']);
    git(root, ['switch', '-q', '-c', 'integration/i']);
    writeFileSync(join(root, 'src', 'i.ts'), 'export const i = 1;\n');
    git(root, ['add', 'src/i.ts']);
    git(root, ['commit', '-q', '-m', 'integration work']);
    git(root, ['merge', '-q', '--no-ff', '-m', `Merge task/${id}`, `task/${id}`]);
    const intoIntegration = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--no-ff', '-m', 'Merge pull request #41', 'integration/i']);
    const landing = git(root, ['rev-parse', 'HEAD']);
    git(root, ['push', '-q', 'origin', 'main']);
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        evidence: {
          ciSatisfies: true,
          ciChecks: {
            tests: ['CI'],
            qa: ['CI'],
            jobs: { tests: ['Unit Tests*'], qa: ['Type Check'] },
          },
        },
      }),
    );
    const component = {
      number: 42,
      title: `${id}: work`,
      headRefName: `task/${id}`,
      baseRefName: 'main',
      mergedAt: null,
      headRefOid: componentHead,
      commits: [componentHead],
    };
    for (const shape of [
      { state: 'MERGED', mergeCommitSha: intoIntegration },
      { state: 'CLOSED', mergeCommitSha: null },
    ]) {
      const resolved: number[] = [];
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        prNumber: 42,
        previewEvidence: async () => ({ ok: true }),
        deps: {
          ...deps,
          viewPr: async () => ({ ...component, ...shape }),
          findPrByHead: async () => null,
          resolvePr: async (n) => {
            resolved.push(n);
            return { ok: false, codeName: 'E_EVIDENCE_TESTS_FAILED', reason: 'own CI incomplete' };
          },
          landing: {
            prsByMergeCommit: async (sha) => ({
              ok: true,
              prs: [
                {
                  number: 41,
                  headRefName: 'integration/i',
                  baseRefName: 'main',
                  state: 'MERGED',
                  headRefOid: intoIntegration,
                  mergeCommitSha: sha,
                  body: `| #42 | ${id} |`,
                },
              ],
            }),
            prsListingComponent: async () => ({ ok: true, prs: [] }),
          },
        },
      });
      const label = shape.state;
      expect(resolved, label).toEqual([]);
      expect(plan.changeSet.prNumber, label).toBe(41);
      expect(plan.changeSet.componentPrNumber, label).toBe(42);
      expect(plan.changeSet.mergeCommitSha, label).toBe(landing);
      expect(plan.toolRuns, label).toEqual([]);
      expect(plan.blockers, label).toEqual([]);
      const ev = Object.fromEntries(plan.gates.map((g) => [g.gate, g.evidence]));
      expect(ev['implemented'], label).toBe(`pr:42@41;files:src/a.ts;satisfies:${id}#AC1`);
      expect(ev['testsPassed'], label).toBe(`ci:42@41;satisfies:${id}#AC1`);
      expect(ev['qaPassed'], label).toBe(`ci:42@41;satisfies:${id}#AC1`);
    }
  });

  it('T14484: an advisory typed gate never blocks the plan; it is reported', async () => {
    const { id, prDeps } = await mergedPrSetup(true);
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: 'node',
        args: ['-e', 'process.exit(1)'],
        expect: 'exit0',
        description: 'An advisory regression check',
        req: 'ADVISORY-1',
        advisory: true,
      },
      env.accessor,
    );
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      prNumber: 42,
      deps: prDeps,
      previewEvidence: async () => ({ ok: true as const }),
    });
    expect(plan.typedGates).toEqual([
      expect.objectContaining({ advisory: true, status: 'not-run' }),
    ]);
    expect(plan.blockers).toEqual([]);
    expect(plan.changeSet.warnings.join('\n')).toMatch(/ADVISORY-1\) is advisory/);
  });

  it('T14484: in the sweep, a typed test gate the merge commit CI ran passes with no local run', async () => {
    const { id, prDeps } = await mergedPrSetup(true);
    const merge = git(root, ['rev-parse', 'HEAD']);
    await reqAdd(
      root,
      id,
      {
        kind: 'test',
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'src/a.test.ts'],
        expect: 'pass',
        description: 'The change is tested',
        req: 'CI-RAN',
      },
      env.accessor,
    );
    const options = {
      projectRoot: root,
      cwd: root,
      satisfies: 'all' as const,
      prNumber: 42,
      deps: prDeps,
      previewEvidence: async () => ({ ok: true as const }),
    };
    const scope = (proven?: Map<number, string>) => ({
      ...captureProjectScope(root, undefined),
      typedGateCommit: merge,
      ...(proven ? { typedGateCiProven: proven } : {}),
    });
    const unproven = await worktreeScope.run(scope(), () => deriveTaskEvidence(id, options));
    expect(unproven.blockers.map((b) => b.code)).toEqual(['typed-gate-not-run']);
    const proven = await worktreeScope.run(
      scope(new Map([[`${id}#CI-RAN`, 'src/a.test.ts: 3 passing']])),
      () => deriveTaskEvidence(id, options),
    );
    expect(proven.typedGates).toEqual([
      expect.objectContaining({ status: 'pass', ci: 'src/a.test.ts: 3 passing' }),
    ]);
    expect(proven.blockers).toEqual([]);
    expect(proven.toolRuns).toEqual([]);
  });

  it('a ci:/pr:-only close needs no task worktree, even when one is registered (T12671)', async () => {
    const { id, prDeps } = await mergedPrSetup(true);
    // A stale worktree still holds task/<id> after the merge.
    const stale = `${root}-wt`;
    git(root, ['worktree', 'add', '-q', stale, `task/${id}`]);
    try {
      const writes: string[] = [];
      const r = await recordTaskDone(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        deps: prDeps,
        previewEvidence: async () => ({ ok: true }),
        steps: {
          write: async (_root, params) => {
            writes.push(JSON.stringify(params.gateEvidence));
            return engineSuccess({ passed: true });
          },
        },
      });
      expect(r.success, JSON.stringify(r)).toBe(true);
      // T15751: the clean worktree's change is already in HEAD, so the store root is measured.
      expect(r.success && r.data.plan.changeSet.rootSource).toBe('store');
      expect(r.success && r.data.plan.changeSet.executionRoot).toBe(root);
      expect(r.success && r.data.toolResults).toEqual([]);
      expect(writes[0]).toMatch(/ci:42/);
    } finally {
      git(root, ['worktree', 'remove', '--force', stale]);
    }
  });

  it.each([
    '--squash',
    '--no-ff',
  ] as const)('T14512: a stale %s task worktree has one accepted checkout remedy from either tree', async (mergeMode) => {
    const { id, prDeps } = await mergedPrSetup(true, undefined, mergeMode);
    const merge = git(root, ['rev-parse', 'HEAD']);
    const stale = `${root}-wt`;
    git(root, ['worktree', 'add', '-q', stale, `task/${id}`]);
    const before = process.cwd();
    try {
      await reqAdd(
        root,
        id,
        {
          kind: 'command',
          cmd: 'git',
          args: ['merge-base', '--is-ancestor', merge, 'HEAD'],
          exitCode: 0,
          description: 'The typed gate runs on the merged tree',
          req: 'MERGED-TREE',
        },
        env.accessor,
      );
      const options = {
        projectRoot: root,
        satisfies: 'all' as const,
        prNumber: 42,
        runTyped: true,
        deps: prDeps,
        previewEvidence: async () => ({ ok: true as const }),
      };
      // T15751: HEAD carries a squash-merged worktree's change, so from the main
      // checkout the typed gate runs there. An invocation inside the worktree still
      // measures it, and a --no-ff branch tip is still selected from either tree.
      const fromHead = mergeMode === '--squash';
      for (const cwd of [root, stale]) {
        const plan = await deriveTaskEvidence(id, { ...options, cwd });
        if (fromHead && cwd === root) {
          expect(plan.blockers).toEqual([]);
          expect(plan.changeSet).toMatchObject({ rootSource: 'store', executionRoot: root });
          // The plan executes nothing; recordTaskDone below runs the gate.
          expect(plan.typedGates).toEqual([
            expect.objectContaining({ req: 'MERGED-TREE', status: 'not-run' }),
          ]);
          continue;
        }
        expect(plan.blockers.map((b) => b.code)).toEqual(['checkout-required']);
        expect(plan.next?.command).toContain(`switch --detach ${merge}`);
        expect(plan.next?.command).toContain(
          plannedCleo(stale, `cleo done ${id} --pr 42 --run-typed --satisfies all`),
        );
        expect(plan.next?.command).toContain('--pr 42 --run-typed --satisfies all');
      }
      const discovered = await deriveTaskEvidence(id, {
        ...options,
        cwd: root,
        prNumber: undefined,
      });
      expect(discovered.blockers.map((b) => b.code)).toEqual(fromHead ? [] : ['checkout-required']);
      expect(discovered.next?.command).not.toContain('--pr');

      if (fromHead) {
        // The real typed runner: the gate passes only on a tree holding the merge.
        process.chdir(root);
        const fromRoot = await recordTaskDone(id, {
          ...options,
          cwd: root,
          steps: { write: async () => engineSuccess({ passed: true }) },
        });
        expect(fromRoot.success, JSON.stringify(fromRoot)).toBe(true);
        if (fromRoot.success) {
          expect(fromRoot.data.plan.changeSet.executionRoot).toBe(root);
          expect(fromRoot.data.typedGateCount).toBe(1);
          expect(fromRoot.data.toolResults).toEqual([]);
        }
      }

      git(stale, ['switch', '-q', '--detach', merge]);
      process.chdir(stale);
      const result = await recordTaskDone(id, {
        ...options,
        cwd: stale,
        steps: { write: async () => engineSuccess({ passed: true }) },
      });
      expect(result.success, JSON.stringify(result)).toBe(true);
      if (result.success) {
        expect(result.data.plan.changeSet.executionRoot).toBe(stale);
        expect(result.data.typedGateCount).toBe(1);
        expect(result.data.toolResults).toEqual([]);
      }
    } finally {
      process.chdir(before);
      git(root, ['worktree', 'remove', '--force', stale]);
    }
  });

  it('with evidence.ciSatisfies, testsPassed and qaPassed plan ci:<pr> and no tool runs', async () => {
    const plan = await mergedPrPlan(true);
    expect(plan.changeSet.source).toBe('pr');
    expect(plan.toolRuns).toEqual([]);
    const ev = Object.fromEntries(plan.gates.map((g) => [g.gate, g.evidence]));
    expect(ev['testsPassed']).toBe(`ci:42;satisfies:${plan.taskId}#AC1`);
    expect(ev['qaPassed']).toBe(`ci:42;satisfies:${plan.taskId}#AC1`);
  });

  it('per-event job lists plan ci:<pr> without falling back to local tool runs (T14577)', async () => {
    const { id, prDeps } = await mergedPrSetup(true);
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx: ProjectContext = JSON.parse(readFileSync(ctxPath, 'utf-8'));
    ctx.evidence = {
      ciSatisfies: true,
      ciChecks: {
        tests: ['CI'],
        qa: ['CI'],
        jobs: {
          tests: { pullRequest: ['PR affected tests*'], push: ['Full Suite*'] },
          qa: { pullRequest: ['PR lint'], push: ['Main lint'] },
        },
      },
    };
    writeFileSync(ctxPath, JSON.stringify(ctx));
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: prDeps,
    });
    expect(plan.toolRuns).toEqual([]);
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence).toBe(
      `ci:42;satisfies:${id}#AC1`,
    );
    expect(plan.gates.find((g) => g.gate === 'qaPassed')?.evidence).toBe(
      `ci:42;satisfies:${id}#AC1`,
    );
  });

  it.each([
    undefined,
    42,
  ])('a typed-gate fallback preserves caller --pr %s and multi-alias --satisfies', async (prNumber) => {
    const { id, prDeps } = await mergedPrSetup(true);
    await reqAdd(
      root,
      id,
      {
        kind: 'command',
        cmd: 'node',
        args: ['-e', '0'],
        exitCode: 0,
        description: 'The typed gate passes',
        req: 'RETRY-1',
      },
      env.accessor,
    );
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      prNumber,
      satisfies: ['AC1', 'AC2'],
      deps: prDeps,
    });
    expect(plan.changeSet.prNumber).toBe(42);
    const blocker = plan.blockers.find((b) => b.code === 'typed-gate-not-run');
    expect(blocker?.next.command).toBe(
      plannedCleo(
        root,
        `cleo verify ${id} --run`,
        `cleo done ${id}${prNumber === undefined ? '' : ' --pr 42'} --satisfies AC1,AC2`,
      ),
    );
  });

  it.each(retryFlagCases)('a PR checkout remedy preserves flags "$flags"', async ({
    runTyped,
    satisfies,
    flags,
  }) => {
    const { id, prDeps } = await mergedPrSetup(false);
    const merge = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', '--detach', `task/${id}`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      prNumber: 42,
      runTyped,
      satisfies,
      deps: prDeps,
    });
    expect(plan.changeSet.source).toBe('pr');
    const refusal = plan.blockers.find((b) => b.code === 'checkout-required');
    expect(refusal?.next?.command).toBe(
      `git -C ${root} switch --detach ${merge} && ${plannedCleo(root, `cleo done ${id} --pr 42${flags}`)}`,
    );
  });

  it.each(
    retryFlagCases.flatMap((options) => [
      { ...options, prNumber: undefined },
      { ...options, prNumber: 42 },
    ]),
  )('the worktree redirect preserves --pr $prNumber and flags "$flags"', async ({
    prNumber,
    runTyped,
    satisfies,
    flags,
  }) => {
    const { id, prDeps } = await mergedPrSetup(false);
    const merge = git(root, ['rev-parse', 'HEAD']);
    git(root, ['branch', '-f', `task/${id}`, merge]);
    const wt = `${root}-wt space`;
    git(root, ['worktree', 'add', '-q', wt, `task/${id}`]);
    try {
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies,
        prNumber,
        runTyped,
        deps: prDeps,
      });
      expect(plan.changeSet.rootSource).toBe('task-worktree');
      const refusal = plan.blockers.find((b) => b.code === 'run-from-worktree');
      expect(refusal?.next?.command).toBe(
        plannedCleo(wt, `cleo done ${id}${prNumber === undefined ? '' : ' --pr 42'}${flags}`),
      );
    } finally {
      git(root, ['worktree', 'remove', '--force', wt]);
    }
  });

  it('after merge, an affected-scope testsPassed is superseded: re-planned from merged CI (T12635)', async () => {
    const plan = await mergedPrPlan(true, async (id) => {
      const verification = {
        passed: false,
        round: 1,
        gates: { testsPassed: true },
        failureLog: [],
        lastAgent: null,
        lastUpdated: null,
        evidence: {
          testsPassed: {
            atoms: [
              {
                kind: 'tool',
                tool: 'test-affected',
                exitCode: 0,
                scope: 'affected',
                affectedPackages: ['@x/a'],
              },
            ],
            capturedAt: '2026-09-28T00:00:00Z',
            capturedBy: 'test',
          },
        },
      };
      await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
    });
    const tests = plan.gates.find((g) => g.gate === 'testsPassed');
    expect(tests?.passed).toBe(false);
    expect(tests?.evidence).toBe(`ci:42;satisfies:${plan.taskId}#AC1`);
    expect(plan.changeSet.warnings.join(' ')).toMatch(/scoped run/);
  });

  it('T13648: a plan judged through --pr finishes with cleo done --pr, never a carrier-less complete', async () => {
    const { id, prDeps } = await mergedPrSetup(true);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      prNumber: 42,
      deps: prDeps,
    });
    expect(plan.commands.at(-1)).toBe(plannedCleo(root, `cleo done ${id} --pr 42`));
    expect(plan.commands.some((c) => c.includes('cleo complete'))).toBe(false);
  });

  it('without the opt-in, the same PR still plans local tool runs', async () => {
    const { id, prDeps } = await mergedPrSetup(false);
    await cacheTestPass();
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: prDeps,
    });
    expect(plan.toolRuns.map((r) => r.tool)).toEqual(['test', 'lint', 'typecheck']);
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence).toMatch(/^tool:test;/);
  });
});

describe('an external task worktree keeps its store and execution roots (T15244)', () => {
  it('changes an external raw worktree from exit 4 E_CLEO_NOT_FOUND to a ready plan and runs every printed command from all three roots', async () => {
    const base = join(dirname(root), `t15244-${randomUUID()}`);
    mkdirSync(base, { recursive: true });
    const realBase = realpathSync(base);
    const hub = join(realBase, "hub store 'quoted'");
    const managedWorktree = join(realBase, "managed worktree 'quoted'");
    const externalCode = join(realBase, "external code'");
    const externalOrigin = join(realBase, 'external-origin.git');
    const externalWorktree = join(realBase, "external code' worktree'");
    const binDir = join(realBase, 'bin');
    const recordFile = join(realBase, 'cleo-calls.jsonl');

    interface CapturedCall {
      cwd: string;
      args: string[];
      projectRoot: string | null;
      evidenceRoot: string | null;
    }

    const noNetDeps: ChangeSetDeps = {
      listMergedPrs: async () => ({ ok: true, prs: [] }),
      listPrsForCommit: async () => [],
      listTaskDocs: async () => [],
      listTaskDecisions: async () => [],
    };

    const execPrinted = (command: string, startCwd: string): CapturedCall[] => {
      rmSync(recordFile, { force: true });
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv['CLEO_ROOT'];
      delete childEnv['CLEO_DIR'];
      delete childEnv['CLEO_PROJECT_ROOT'];
      delete childEnv['CLEO_EVIDENCE_GIT_ROOT'];
      childEnv['PATH'] = `${binDir}:${process.env['PATH'] ?? ''}`;
      childEnv['CLEO_CALL_RECORD'] = recordFile;

      const result = spawnSync('/bin/sh', ['-c', command], {
        cwd: startCwd,
        env: childEnv,
        encoding: 'utf-8',
      });
      expect(result.status, `command failed from ${startCwd}: ${command}\n${result.stderr}`).toBe(
        0,
      );
      expect(result.stderr).toBe('');
      return readFileSync(recordFile, 'utf-8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CapturedCall);
    };

    const withResolvedScope = async <T>(
      cwd: string,
      projectRootEnv: string | null,
      evidenceRootEnv: string | null,
      fn: () => Promise<T> | T,
    ): Promise<T> => {
      const prevCwd = process.cwd();
      const prevEnv = {
        CLEO_ROOT: process.env['CLEO_ROOT'],
        CLEO_DIR: process.env['CLEO_DIR'],
        CLEO_PROJECT_ROOT: process.env['CLEO_PROJECT_ROOT'],
        CLEO_EVIDENCE_GIT_ROOT: process.env['CLEO_EVIDENCE_GIT_ROOT'],
      };
      try {
        process.chdir(cwd);
        delete process.env['CLEO_ROOT'];
        delete process.env['CLEO_DIR'];
        if (projectRootEnv === null) delete process.env['CLEO_PROJECT_ROOT'];
        else process.env['CLEO_PROJECT_ROOT'] = projectRootEnv;
        if (evidenceRootEnv === null) delete process.env['CLEO_EVIDENCE_GIT_ROOT'];
        else process.env['CLEO_EVIDENCE_GIT_ROOT'] = evidenceRootEnv;
        return await fn();
      } finally {
        process.chdir(prevCwd);
        for (const [key, value] of Object.entries(prevEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };

    try {
      // 1. Real external repository with an external raw worker worktree (no .cleo/).
      mkdirSync(join(externalCode, 'src'), { recursive: true });
      git(externalCode, ['init', '-q', '-b', 'main']);
      git(externalCode, ['config', 'user.name', 'Test']);
      git(externalCode, ['config', 'user.email', 'test@example.com']);
      writeFileSync(join(externalCode, 'src', 'a.ts'), 'export const a = 1;\n');
      git(externalCode, ['add', '.']);
      git(externalCode, ['commit', '-q', '-m', 'init external']);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', externalOrigin]);
      git(externalCode, ['remote', 'add', 'origin', externalOrigin]);
      git(externalCode, ['push', '-q', '-u', 'origin', 'main']);
      git(externalCode, ['remote', 'set-head', 'origin', 'main']);

      // 2. Real CLEO hub store (path with space & quote) + real managed worktree of the hub.
      mkdirSync(join(hub, '.cleo'), { recursive: true });
      git(hub, ['init', '-q', '-b', 'main']);
      git(hub, ['config', 'user.name', 'Test']);
      git(hub, ['config', 'user.email', 'test@example.com']);
      writeFileSync(join(hub, '.gitignore'), '.cleo/\n');
      writeFileSync(join(hub, 'README.md'), 'hub\n');
      git(hub, ['add', '.']);
      git(hub, ['commit', '-q', '-m', 'init hub']);
      git(hub, ['worktree', 'add', '-q', '-b', 'wt/managed', managedWorktree]);

      writeFileSync(
        join(hub, '.cleo', 'config.json'),
        JSON.stringify({
          enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
          lifecycle: { mode: 'off' },
          verification: { enabled: false },
        }),
      );
      const { id: hubProjectId } = await canonicalProjectId(hub);
      writeFileSync(
        join(hub, '.cleo', 'project-info.json'),
        JSON.stringify({
          schemaVersion: '1.0.0',
          projectId: hubProjectId,
          projectHash: hubProjectId,
          cleoVersion: 'test',
          lastUpdated: new Date().toISOString(),
        }),
      );
      writeFileSync(
        join(hub, '.cleo', 'project-context.json'),
        JSON.stringify({
          primaryType: 'node',
          evidence: { gitRoot: externalCode },
          testing: { command: 'node -e 0' },
          lint: { command: 'node -e 0' },
          typecheck: { command: 'node -e 0' },
        }),
      );

      const hubAccessor = await createSqliteDataAccessor(hub);
      const { task } = await addTask(
        {
          title: 'T215 external worktree repro',
          description: 'Change src/a.ts in the external worker worktree',
          acceptance: ['Change src/a.ts to return 2'],
          kind: 'work',
          skipContainmentInvariant: true,
        },
        hub,
        hubAccessor,
      );
      const id = task.id;

      // 3. Create the raw external worker worktree for task/<id> and cache tool passes.
      git(externalCode, ['worktree', 'add', '-q', '-b', `task/${id}`, externalWorktree]);
      writeFileSync(join(externalWorktree, 'src', 'a.ts'), 'export const a = 2;\n');
      git(externalWorktree, ['commit', '-q', '-am', `${id}: change a`]);
      for (const tool of ['test', 'lint', 'typecheck']) {
        const resolved = resolveToolCommand(tool, hub);
        if (!resolved.ok) throw new Error(resolved.reason);
        await runToolCached(resolved.command, hub, {
          executionRoot: externalWorktree,
          skipGlobalSemaphore: true,
        });
      }

      // 4. Executable `cleo` shim capturing exact shell-resolved cwd, env, and argv.
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'cleo'),
        [
          '#!/bin/sh',
          `exec ${shellQuote(process.execPath)} -e 'const fs=require("fs");fs.appendFileSync(process.env.CLEO_CALL_RECORD,JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1),projectRoot:process.env.CLEO_PROJECT_ROOT??null,evidenceRoot:process.env.CLEO_EVIDENCE_GIT_ROOT??null})+"\\n")' "$@"`,
        ].join('\n'),
      );
      chmodSync(join(binDir, 'cleo'), 0o755);

      // 5. AC4 BEFORE: old unbound `cd <worktree> && cleo done <id> --plan` resolves the
      //    external repo via project-scope.ts and fails with exit 4 E_CLEO_NOT_FOUND.
      const [unboundCall] = execPrinted(
        `cd ${shellQuote(externalWorktree)} && cleo done ${id} --plan --satisfies all`,
        hub,
      );
      expect(unboundCall).toMatchObject({
        cwd: externalWorktree,
        projectRoot: null,
        evidenceRoot: null,
      });
      await withResolvedScope(
        unboundCall!.cwd,
        unboundCall!.projectRoot,
        unboundCall!.evidenceRoot,
        async () => {
          expect(() => getProjectRoot()).toThrow(/Not inside a CLEO project/);
          const failed = await planTaskDone(id, { satisfies: 'all', deps: noNetDeps });
          expect(failed.success).toBe(false);
          if (!failed.success) {
            expect(failed.error.code).toBe('E_CLEO_NOT_FOUND');
            expect(failed.error.exitCode).toBe(4);
          }
        },
      );

      // 6. AC4 AFTER: hub `done --plan` (using real getProjectRoot) emits a bound remedy
      //    that succeeds from hub, raw worktree, and managed worktree while keeping executionRoot.
      const fromHub = await withResolvedScope(hub, null, null, async () => {
        expect(getProjectRoot()).toBe(hub);
        return planTaskDone(id, { satisfies: 'all', deps: noNetDeps });
      });
      expect(fromHub.success).toBe(true);
      if (!fromHub.success) throw new Error(fromHub.error.message);
      expect(fromHub.data.changeSet).toMatchObject({
        executionRoot: externalWorktree,
        rootSource: 'task-worktree',
      });
      expect(fromHub.data.blockers[0]?.code).toBe('run-from-worktree');
      const hubRemedy = fromHub.data.next?.command;
      expect(hubRemedy).toBe(
        createTaskCommandContext(hub, externalWorktree).cleo(`cleo done ${id} --satisfies all`),
      );

      let worktreeCommands: string[] = [];
      for (const startCwd of [hub, externalWorktree, managedWorktree]) {
        const [remedyCall] = execPrinted(hubRemedy!, startCwd);
        expect(remedyCall).toMatchObject({
          cwd: externalWorktree,
          projectRoot: hub,
          evidenceRoot: externalWorktree,
          args: ['done', id, '--satisfies', 'all'],
        });
        const replanned = await withResolvedScope(
          remedyCall!.cwd,
          remedyCall!.projectRoot,
          remedyCall!.evidenceRoot,
          async () => {
            expect(getProjectRoot()).toBe(hub);
            return planTaskDone(id, { satisfies: 'all', deps: noNetDeps });
          },
        );
        expect(replanned.success).toBe(true);
        if (!replanned.success) throw new Error(replanned.error.message);
        expect(replanned.data.ready, JSON.stringify(replanned.data.blockers)).toBe(true);
        expect(replanned.data.changeSet.executionRoot).toBe(externalWorktree);
        expect(replanned.data.commands.length).toBeGreaterThan(0);
        worktreeCommands = replanned.data.commands;
      }

      // 7. AC2: every command `done --plan` emits runs verbatim via /bin/sh from all 3 roots,
      //    resolves getProjectRoot() to the hub store, and verifies every planned gate.
      const capturedFromWorktree: CapturedCall[] = [];
      for (const startCwd of [hub, externalWorktree, managedWorktree]) {
        for (const printed of worktreeCommands) {
          const [call] = execPrinted(printed, startCwd);
          expect(call).toMatchObject({
            cwd: externalWorktree,
            projectRoot: hub,
            evidenceRoot: externalWorktree,
          });
          await withResolvedScope(call!.cwd, call!.projectRoot, call!.evidenceRoot, () => {
            expect(getProjectRoot()).toBe(hub);
          });
          if (startCwd === externalWorktree) capturedFromWorktree.push(call!);
        }
      }

      const verifyCalls = capturedFromWorktree.filter((c) => c.args[0] === 'verify');
      expect(verifyCalls.length).toBeGreaterThan(0);
      for (const call of verifyCalls) {
        const gateIdx = call.args.indexOf('--gate');
        const evidenceIdx = call.args.indexOf('--evidence');
        expect(gateIdx).toBeGreaterThan(0);
        expect(evidenceIdx).toBeGreaterThan(0);
        const gate = call.args[gateIdx + 1] as VerificationGate;
        const evidence = call.args[evidenceIdx + 1]!;
        const verified = await withResolvedScope(
          call.cwd,
          call.projectRoot,
          call.evidenceRoot,
          async () =>
            validateGateVerify(getProjectRoot(), {
              taskId: call.args[1]!,
              gate,
              evidence,
            }),
        );
        expect(verified.success, JSON.stringify(verified)).toBe(true);
      }
      expect(capturedFromWorktree.at(-1)?.args).toEqual(['complete', id]);
    } finally {
      resetDbState();
      if (existsSync(externalCode) && existsSync(externalWorktree)) {
        git(externalCode, ['worktree', 'remove', '--force', externalWorktree]);
      }
      if (existsSync(hub) && existsSync(managedWorktree)) {
        git(hub, ['worktree', 'remove', '--force', managedWorktree]);
      }
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('prints multi-line validator prose verbatim instead of wrapping it as a shell command (T15244)', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    await cacheTestPass();

    const proseHint = formatGateRequirementHint('implemented');
    const prosePlan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps,
      previewEvidence: async () => ({
        ok: false,
        code: 'E_EVIDENCE_INSUFFICIENT',
        message: 'missing hard atom',
        fix: proseHint,
      }),
    });
    expect(prosePlan.blockers[0]).toMatchObject({
      code: 'evidence-refused',
      next: { command: proseHint },
    });
    expect(prosePlan.blockers[0]?.next.command).not.toContain('CLEO_PROJECT_ROOT=');

    const commandPlan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps,
      previewEvidence: async () => ({
        ok: false,
        code: 'E_EVIDENCE_STALE',
        message: 're-run verify',
        fix: `cleo verify ${id} --run`,
      }),
    });
    expect(commandPlan.blockers[0]).toMatchObject({
      code: 'evidence-refused',
      next: { command: plannedCleo(root, `cleo verify ${id} --run`) },
    });
  });

  it('shell-quotes change-set git -C paths with single quotes and builds git-root remedies via the renderer (T15244)', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const quotedBase = join(dirname(root), `t15244-quoted-${randomUUID()}`);
    const quotedRepo = join(quotedBase, "repo 'quoted'");
    const quotedOrigin = join(quotedBase, 'origin.git');
    try {
      mkdirSync(join(quotedRepo, 'src'), { recursive: true });
      git(quotedRepo, ['init', '-q', '-b', 'main']);
      git(quotedRepo, ['config', 'user.name', 'Test']);
      git(quotedRepo, ['config', 'user.email', 'test@example.com']);
      writeFileSync(join(quotedRepo, 'src', 'a.ts'), 'export const a = 1;\n');
      git(quotedRepo, ['add', '.']);
      git(quotedRepo, ['commit', '-q', '-m', 'init']);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', quotedOrigin]);
      git(quotedRepo, ['remote', 'add', 'origin', quotedOrigin]);
      git(quotedRepo, ['push', '-q', '-u', 'origin', 'main']);
      git(quotedRepo, ['remote', 'set-head', 'origin', 'main']);

      // Dirty-tree blockers on a path containing a space and single quote run cleanly in /bin/sh.
      writeFileSync(join(quotedRepo, 'src', 'a.ts'), 'export const a = 2;\n');
      const unlanded = dirtyTreeBlocker(quotedRepo, false);
      expect(unlanded?.next.command).toBe(
        `git -C ${shellQuote(quotedRepo)} commit -am "<message>"`,
      );
      const unlandedSyntax = spawnSync('/bin/sh', ['-n', '-c', unlanded!.next.command], {
        encoding: 'utf-8',
      });
      expect(unlandedSyntax.status, unlandedSyntax.stderr).toBe(0);

      const landed = dirtyTreeBlocker(quotedRepo, true);
      expect(landed?.next.command).toBe(
        `git -C ${shellQuote(quotedRepo)} stash push -m "unreviewed edits"`,
      );
      const stashRun = spawnSync('/bin/sh', ['-c', landed!.next.command], { encoding: 'utf-8' });
      expect(stashRun.status, stashRun.stderr).toBe(0);
      expect(git(quotedRepo, ['status', '--porcelain', '--untracked-files=no'])).toBe('');

      // Missing merge commit emits a shell-quoted `git -C ... fetch origin` that runs cleanly.
      const task = (await env.accessor.loadSingleTask(id))!;
      const missingMerge = await deriveTaskChangeSet(
        { task, storeRoot: root, cwd: quotedRepo, prNumber: 77 },
        {
          listMergedPrs: async () => ({ ok: true, prs: [] }),
          listTaskDocs: async () => [],
          listTaskDecisions: async () => [],
          viewPr: async () => ({
            number: 77,
            title: `${id}: work`,
            state: 'MERGED',
            baseRefName: 'main',
            headRefName: `task/${id}`,
            commits: [],
          }),
          resolvePr: async () => ({
            ok: true,
            prNumber: 77,
            mergeCommitSha: '0123456789abcdef0123456789abcdef01234567',
            changedPaths: ['src/a.ts'],
          }),
          fetchOrigin: () => false,
          env: { CLEO_EVIDENCE_GIT_ROOT: quotedRepo },
        },
      );
      expect(missingMerge.blockers[0]?.code).toBe('merge-commit-missing');
      expect(missingMerge.blockers[0]?.next.command).toBe(
        `git -C ${shellQuote(quotedRepo)} fetch origin`,
      );
      const fetchRun = spawnSync('/bin/sh', ['-c', missingMerge.blockers[0]!.next.command], {
        encoding: 'utf-8',
      });
      expect(fetchRun.status, fetchRun.stderr).toBe(0);

      // E_EVIDENCE_GIT_ROOT builds its command via the shared renderer with CLEO_PROJECT_ROOT pinned.
      const gitRootPlan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        prNumber: 77,
        deps: {
          ...deps,
          viewPr: async () => ({
            number: 77,
            title: `${id}: work`,
            state: 'MERGED',
            baseRefName: 'main',
            headRefName: `task/${id}`,
            commits: [],
          }),
          resolvePr: async () => ({
            ok: false,
            codeName: 'E_EVIDENCE_GIT_ROOT',
            reason: 'not a git repository',
          }),
        },
      });
      const gitRootBlocker = gitRootPlan.blockers.find((b) => b.code === 'git-root');
      expect(gitRootBlocker?.next.command).toBe(
        createTaskCommandContext(root, '<path to the repository>').cleoHere(
          `cleo done ${id} --plan`,
        ),
      );
    } finally {
      rmSync(quotedBase, { recursive: true, force: true });
    }
  });
});

describe('cleo done and cleo complete judge the merge alike (T12656 AC2, T12959 review)', () => {
  it('a fix commit made after the task PR merged: neither plans nor records ci:<that PR>', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const first = commitOnTaskBranch(id);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--squash', `task/${id}`]);
    git(root, ['commit', '-q', '-m', `${id}: squash (#42)`]);
    const merge = git(root, ['rev-parse', 'HEAD']);
    git(root, ['push', '-q', 'origin', 'main']);
    // New work on top of #42's merge, not merged anywhere.
    git(root, ['switch', '-q', '-c', `task/${id}-fix`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 3;\n');
    git(root, ['commit', '-q', '-am', `${id}: fix`]);
    const fix = git(root, ['rev-parse', 'HEAD']);
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        evidence: {
          ciSatisfies: true,
          ciChecks: {
            tests: ['CI'],
            qa: ['CI'],
            jobs: { tests: ['Unit Tests*'], qa: ['Type Check'] },
          },
        },
      }),
    );
    await env.accessor.updateTaskFields(id, {
      verificationJson: JSON.stringify({
        passed: false,
        round: 1,
        gates: { implemented: true },
        failureLog: [],
        lastAgent: null,
        lastUpdated: null,
        evidence: {
          implemented: {
            atoms: [{ kind: 'commit', sha: fix, shortSha: fix.slice(0, 7) }],
            capturedAt: '2026-09-28T00:00:00Z',
            capturedBy: 'test',
          },
        },
      }),
    });
    const prDeps: ChangeSetDeps = {
      ...deps,
      listMergedPrs: async () => ({
        ok: true,
        prs: [{ number: 42, title: `${id}: work`, body: '', headRefName: `task/${id}` }],
      }),
      viewPr: async (n) => ({
        number: n,
        title: '',
        headRefName: `task/${id}`,
        baseRefName: 'main',
        state: 'MERGED',
        mergedAt: '2026-09-28T00:00:00Z',
        headRefOid: first,
        mergeCommitSha: merge,
        commits: [first],
      }),
      findPrByHead: async () => null,
      resolvePr: async (n) => ({
        ok: true,
        prNumber: n,
        mergeCommitSha: merge,
        mergedAt: '2026-09-28T00:00:00Z',
        successCount: 1,
        totalChecks: 1,
        cacheHit: false,
        title: '',
        body: '',
        headRefName: `task/${id}`,
        changedPaths: ['src/a.ts'],
        changedFileCount: 1,
      }),
    };

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: prDeps,
    });
    expect(plan.changeSet.prNumber).toBe(42);
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence ?? '').not.toMatch(/^ci:/);
    // T13647: the local run is the whole suite, which cleo done refuses.
    expectWholeSuiteRefused(plan);

    const task = await env.accessor.loadSingleTask(id);
    if (!task) throw new Error('fixture task vanished');
    const ci = await satisfyGatesFromMergedCi(task, root, ['implemented', 'testsPassed'], {
      ciSatisfies: () => true,
      merge: { changeSet: prDeps },
      recordGates: async () => {
        throw new Error('must not record ci:42 for a fix #42 never ran');
      },
    });
    expect(ci).toEqual({ kind: 'skipped', testsPassedReason: null, qaPassedReason: null });
  });
});

describe('a worktree-bound test-run is judged in one root (T12965 review M2)', () => {
  it('bound in the task worktree; done --plan and complete, run from the main checkout, agree it stands', async () => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "pkgs/*"\n');
    mkdirSync(join(root, 'pkgs', 'a'), { recursive: true });
    writeFileSync(join(root, 'pkgs', 'a', 'package.json'), JSON.stringify({ name: '@w/a' }));
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'pkgs', 'a', 'a.test.ts'), 'export {};\n');
    writeFileSync(join(root, '.gitignore'), '.cleo/\n.cleo-home/\nreports/\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'workspace']);
    git(root, ['push', '-q', 'origin', 'main']);
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['branch', `task/${id}`]);
    const wt = `${root}-wt`;
    git(root, ['worktree', 'add', '-q', wt, `task/${id}`]);
    try {
      writeFileSync(join(wt, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
      git(wt, ['commit', '-q', '-am', `${id}: a`]);
      mkdirSync(join(wt, 'reports'), { recursive: true });
      const reportPath = join(wt, 'reports', 'vitest.json');
      writeFileSync(
        reportPath,
        JSON.stringify({
          startTime: Date.now() + 5_000,
          numTotalTests: 1,
          numPassedTests: 1,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
          testResults: [
            {
              name: join(wt, 'pkgs', 'a', 'a.test.ts'),
              status: 'passed',
              assertionResults: [{ fullName: 'x', status: 'passed' }],
            },
          ],
        }),
      );
      const wtTree = await captureTreeHash(wt);
      expect(wtTree).not.toBe(await captureTreeHash(root));

      // Bound from the main checkout: the task's worktree is the tree bound.
      const bound = await validateAtom({ kind: 'test-run', path: reportPath }, root, id);
      expect(bound.ok, JSON.stringify(bound)).toBe(true);
      if (!bound.ok) return;
      expect(bound.atom).toMatchObject({ treeHash: wtTree });
      const verification = {
        passed: false,
        round: 1,
        gates: { testsPassed: true },
        failureLog: [],
        lastAgent: null,
        lastUpdated: null,
        evidence: {
          testsPassed: {
            atoms: [bound.atom],
            capturedAt: '2026-10-01T00:00:00Z',
            capturedBy: 'test',
          },
        },
      };
      await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });

      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
      expect(plan.changeSet.rootSource).toBe('task-worktree');
      expect(plan.gates.find((g) => g.gate === 'testsPassed')?.passed).toBe(true);
      expect(plan.changeSet.warnings.join(' ')).not.toMatch(/no longer describes/);

      const task = await env.accessor.loadSingleTask(id);
      if (!task) throw new Error('fixture task vanished');
      const ci = await satisfyGatesFromMergedCi(task, root, ['testsPassed'], {
        ciSatisfies: () => false,
        merge: { changeSet: deps },
      });
      expect(ci).toEqual({ kind: 'skipped', testsPassedReason: null, qaPassedReason: null });
    } finally {
      git(root, ['worktree', 'remove', '--force', wt]);
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

describe('a standalone single-package project plans a targeted test-run (T13403)', () => {
  /** Make the fixture one package: a root package.json, no workspace declared. */
  function standalone(): void {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'solo', scripts: { test: 'vitest run' } }),
    );
    writeFileSync(join(root, 'src', 'a.test.ts'), 'export {};\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'solo']);
    git(root, ['push', '-q', 'origin', 'main']);
  }

  it('with a changed test file, plans test-run for testsPassed, never a whole-suite tool:test', async () => {
    standalone();
    const id = await seedTask(['Change src/a.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), 'export const t = 1;\n');
    git(root, ['commit', '-q', '-am', `${id}: a and its test`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expect(plan.toolRuns.filter((r) => r.gate === 'testsPassed')).toEqual([]);
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence).toBeNull();
    const blocker = plan.blockers.find((b) => b.code === 'test-run-needed');
    expect(blocker?.message).toMatch(/src\/a\.test\.ts.*test-run:/);
    expect(blocker?.next.command).toBe(
      plannedCleo(
        root,
        `cleo verify ${id} --gate testsPassed --evidence 'test-run:<vitest-json-report>'`,
      ),
    );
    // T13427: qaPassed is separate. With no recorded lint/typecheck result for
    // this tree, a single-package project gets a qa-run-needed blocker naming
    // the changed roots, never a fresh whole-project run.
    expect(plan.toolRuns.filter((r) => r.gate === 'qaPassed')).toEqual([]);
    expect(plan.gates.find((g) => g.gate === 'qaPassed')?.evidence).toBeNull();
    const qa = plan.blockers.find((b) => b.code === 'qa-run-needed');
    expect(qa?.message).toMatch(/lint or typecheck.*changed roots \(src\)/);
    expect(qa?.next.command).toBe(
      plannedCleo(
        root,
        `cleo verify ${id} --gate qaPassed --evidence 'qa-run:<lint-receipt.json>;qa-run:<typecheck-receipt.json>'`,
      ),
    );
  });

  it('T13758: a CLEO-config-only change plans tool:config-schema for testsPassed and qaPassed, nothing else', async () => {
    standalone();
    const id = await seedTask(['Change .cleo/project-context.json']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      `${JSON.stringify({ schemaVersion: '1.0.0', detectedAt: '2026-10-15T00:00:00Z', projectTypes: ['node'] })}\n`,
    );
    // The fixture's .cleo/ is gitignored (the store); the tracked config is forced in.
    git(root, ['add', '-f', '.cleo/project-context.json']);
    git(root, ['commit', '-q', '-m', `${id}: config only`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expect(plan.toolRuns).toEqual([]);
    for (const gate of ['testsPassed', 'qaPassed'])
      expect(plan.gates.find((g) => g.gate === gate)?.evidence, gate).toMatch(
        /^tool:config-schema/,
      );
    expect(
      plan.blockers.filter((b) => b.code === 'test-run-needed' || b.code === 'qa-run-needed'),
    ).toEqual([]);
  });

  it('T13778: a config edit plus a test file plans the targeted run composed with tool:config-schema', async () => {
    standalone();
    const id = await seedTask(['Change .cleo/project-context.json and src/parity.test.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      `${JSON.stringify({ schemaVersion: '1.0.0', detectedAt: '2026-10-15T00:00:00Z', projectTypes: ['node'] })}\n`,
    );
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'parity.test.ts'), 'export {};\n');
    git(root, ['add', '-f', '.cleo/project-context.json', 'src/parity.test.ts']);
    git(root, ['commit', '-q', '-m', `${id}: config plus its test`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    const testRun = plan.blockers.find((b) => b.code === 'test-run-needed');
    expect(testRun?.next.command).toContain(
      "--evidence 'test-run:<vitest-json-report>;tool:config-schema'",
    );
  });

  it('T13745: a root-config-only change plans tool:test (not applicable) and a lint qa-run, no suite, no typecheck', async () => {
    standalone();
    // The fixture's .cleo/ is the gitignored store, so a root config stands in.
    const id = await seedTask(['Change renovate.json']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'renovate.json'), '{"extends":[]}\n');
    git(root, ['add', 'renovate.json']);
    git(root, ['commit', '-q', '-m', `${id}: config only`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expect(plan.toolRuns).toEqual([]);
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence).toMatch(/^tool:test/);
    expect(plan.blockers.find((b) => b.code === 'test-run-needed')).toBeUndefined();
    expect(plan.blockers.find((b) => b.code === 'qa-run-needed')?.next.command).toBe(
      plannedCleo(
        root,
        `cleo verify ${id} --gate qaPassed --evidence 'qa-run:<lint-receipt.json>'`,
      ),
    );
  });

  it('T13427: a cached lint result still binds as tool:lint; only typecheck needs a qa-run', async () => {
    standalone();
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    const lint = resolveToolCommand('lint', root);
    if (!lint.ok) throw new Error(lint.reason);
    await runToolCached(lint.command, root, { executionRoot: root, skipGlobalSemaphore: true });
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expect(plan.toolRuns.filter((r) => r.gate === 'qaPassed')).toMatchObject([
      { tool: 'lint', cache: 'fresh-pass' },
    ]);
    expect(plan.blockers.find((b) => b.code === 'qa-run-needed')?.next.command).toBe(
      plannedCleo(
        root,
        `cleo verify ${id} --gate qaPassed --evidence 'qa-run:<typecheck-receipt.json>'`,
      ),
    );
  });

  it('qaPassed binds tool receipts only; a test-run report never satisfies it', () => {
    const run: EvidenceAtom = {
      kind: 'test-run',
      path: 'reports/vitest.json',
      sha256: 'c'.repeat(64),
    };
    expect(checkGateEvidenceMinimum('qaPassed', [run])).not.toBeNull();
    expect(checkGateEvidenceMinimum('testsPassed', [run])).toBeNull();
  });

  it('a research task in a standalone project plans no test run of any kind', async () => {
    standalone();
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    // Even with a test file changed on the checkout.
    writeFileSync(join(root, 'src', 'a.test.ts'), 'export const t = 2;\n');
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: {
        ...deps,
        listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
        listTaskDecisions: async () => ['D900'],
      },
    });
    expect(plan.changeSet.source).toBe('docs');
    expect(plan.toolRuns).toEqual([]);
    expect(plan.blockers.map((b) => b.code)).not.toContain('test-run-needed');
    // T14001: a research task's gate is its document or decision alone.
    expect(plan.gates.map((g) => g.gate)).toEqual(['implemented']);
  });

  it('T13647: with no changed test file, a whole-suite tool:test is refused and cleo done spawns nothing', async () => {
    standalone();
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan);
    const runTool = vi.fn();
    const done = await recordTaskDone(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
      steps: { runTool },
    });
    expect(done.success).toBe(false);
    expect(runTool).not.toHaveBeenCalled();
  });

  it('T13647: a workspace with a changed test file and no affected scope refuses the whole suite', async () => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "pkgs/*"\n');
    mkdirSync(join(root, 'pkgs', 'a'), { recursive: true });
    writeFileSync(join(root, 'pkgs', 'a', 'package.json'), JSON.stringify({ name: '@w/a' }));
    writeFileSync(join(root, 'pkgs', 'a', 'a.test.ts'), 'export {};\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'workspace']);
    git(root, ['push', '-q', 'origin', 'main']);
    const id = await seedTask(['Change pkgs/a/a.test.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'a.test.ts'), 'export const t = 1;\n');
    git(root, ['commit', '-q', '-am', `${id}: a test`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan);
    // T13427: a workspace keeps planning its lint/typecheck tool runs.
    expect(plan.blockers.map((b) => b.code)).not.toContain('qa-run-needed');
    expect(
      plan.toolRuns
        .filter((r) => r.gate === 'qaPassed')
        .map((r) => r.tool)
        .sort(),
    ).toEqual(['lint', 'typecheck']);
  });
});

describe('affected-scope test runs (T12635, D11150)', () => {
  function workspaceWithPackages(withVitest = true): void {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "pkgs/*"\n');
    if (withVitest) {
      // The workspace's own vitest names the projects (a directory glob here).
      const vitestDir = dirname(createRequire(import.meta.url).resolve('vitest/package.json'));
      mkdirSync(join(root, 'node_modules'), { recursive: true });
      symlinkSync(vitestDir, join(root, 'node_modules', 'vitest'), 'dir');
      writeFileSync(join(root, '.gitignore'), '.cleo/\n.cleo-home/\nnode_modules/\n');
      writeFileSync(
        join(root, 'vitest.config.mjs'),
        "export default { test: { projects: ['pkgs/*'] } };\n",
      );
    }
    for (const [dir, name, deps] of [
      ['pkgs/a', '@w/a', {}],
      ['pkgs/b', '@w/b', { '@w/a': 'workspace:*' }],
      ['pkgs/c', '@w/c', {}],
    ] as const) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name, dependencies: deps }));
      writeFileSync(join(root, dir, 'i.ts'), 'export const x = 1;\n');
    }
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as { testing: Record<string, unknown> };
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        testing: { ...ctx.testing, affectedCommand: 'pnpm exec vitest run {projects}' },
      }),
    );
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'workspace']);
    git(root, ['push', '-q', 'origin', 'main']);
  }

  it('before merge, testsPassed plans tool:test-affected over the changed package and its dependents', async () => {
    workspaceWithPackages();
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    const run = plan.toolRuns.find((r) => r.gate === 'testsPassed');
    expect(run).toMatchObject({
      tool: 'test-affected',
      command: 'pnpm exec vitest run --project @w/a --project @w/b',
    });
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.evidence).toBe(
      `tool:test-affected;satisfies:${id}#AC1`,
    );
  });

  it('T14125: untracked .worktrees/*/.npmrc stubs in a tracked-clean checkout plan only the task package, and are named', async () => {
    workspaceWithPackages();
    const id = await seedTask(['Change pkgs/c/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'c', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: c`]);
    // Pre-existing stubs the task never created, in folders with no .git.
    const stubs = ['one', 'two'].map((name) => {
      mkdirSync(join(root, '.worktrees', name), { recursive: true });
      writeFileSync(join(root, '.worktrees', name, '.npmrc'), 'registry=https://x.invalid/\n');
      return `.worktrees/${name}/.npmrc`;
    });
    expect(git(root, ['status', '--porcelain', '--untracked-files=no'])).toBe('');
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expect(plan.toolRuns.find((r) => r.gate === 'testsPassed')).toMatchObject({
      tool: 'test-affected',
      command: 'pnpm exec vitest run --project @w/c',
    });
    expect(plan.blockers.find((b) => b.code === 'test-run-needed')).toBeUndefined();
    // AC4: the plan names every untracked file it left out, and how to count one.
    expect(plan.untrackedSetAside).toEqual(stubs);
    expect(plan.changeSet.warnings.join('\n')).toMatch(
      /2 untracked file\(s\) are not part of this change.*\.worktrees\/one\/\.npmrc.*git add -N/s,
    );
  });

  it('T13647: testing.preferAffected false would mean the full tool:test, so the plan refuses it', async () => {
    workspaceWithPackages();
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as { testing: Record<string, unknown> };
    writeFileSync(
      ctxPath,
      JSON.stringify({ ...ctx, testing: { ...ctx.testing, preferAffected: false } }),
    );
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan, /testing\.preferAffected is false/);
  });

  it('T13125/T13647: with evidence.ciSatisfies, the whole-suite refusal names ci:<pr>', async () => {
    workspaceWithPackages();
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as { testing: Record<string, unknown> };
    writeFileSync(
      ctxPath,
      JSON.stringify({
        ...ctx,
        testing: { ...ctx.testing, preferAffected: false },
        evidence: {
          ciSatisfies: true,
          ciChecks: { tests: ['CI'], qa: ['CI'], jobs: { tests: ['Unit*'], qa: ['Lint*'] } },
        },
      }),
    );
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan, /testing\.preferAffected is false/);
    expect(plan.blockers.find((b) => b.code === 'test-run-needed')?.next?.why).toMatch(
      /ci:<pr> once the merged PR's CI is green/,
    );
  });

  it('T13647: when vitest cannot name the projects, the full tool:test is refused', async () => {
    workspaceWithPackages(false);
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan);
  });

  it('T12656/T13647: when gh is unreachable the merge state is unknown, so the full tool:test is refused', async () => {
    workspaceWithPackages();
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 2;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: { ...deps, listMergedPrs: async () => ({ ok: false, reason: 'gh timed out' }) },
    });
    expect(plan.changeSet.mergeState).toBe('unknown');
    expectWholeSuiteRefused(plan);
  });

  it('T12656: --plan never waits for a busy machine budget; it reports the scope as pending', async () => {
    workspaceWithPackages();
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 3;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    // T13133: one run that fills the whole machine budget leaves no room for the probe.
    const release = await acquireGlobalSlot('test', { footprintBytes: Number.MAX_SAFE_INTEGER });
    try {
      const started = Date.now();
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        deps,
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(plan.toolRuns.find((r) => r.gate === 'testsPassed')).toMatchObject({
        tool: 'test-affected',
        command: null,
        reason: 'scope pending: the machine budget is in use',
      });
    } finally {
      await release();
    }
  }, 30_000);

  /** The testsPassed run --plan derives while the host sample reads `some`/`full` avg10. */
  async function planUnderPressure(some: number, full: number) {
    workspaceWithPackages();
    const id = await seedTask(['Change pkgs/a/i.ts']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pkgs', 'a', 'i.ts'), 'export const x = 4;\n');
    git(root, ['commit', '-q', '-am', `${id}: a`]);
    const line = (avg10: number) => ({ avg10, avg60: avg10, avg300: avg10, totalUs: 0 });
    const spy = vi.spyOn(ResourceMonitor.prototype, 'sample').mockResolvedValue({
      sampledAtMs: 1,
      pressureAvailable: true,
      memAvailableBytes: 1024 ** 3,
      globalPressure: { some: line(some), full: line(full) },
      slicePressure: null,
      walObservations: [],
    });
    try {
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        deps,
      });
      return plan.toolRuns.find((r) => r.gate === 'testsPassed');
    } finally {
      spy.mockRestore();
      _resetMemoryGateForTest();
    }
  }

  it('T13133: under critical memory pressure --plan reports pressure, not a busy budget', async () => {
    // Full stall above 10 is critical (T14206): nothing passes the memory latch.
    expect(await planUnderPressure(40, 20)).toMatchObject({
      tool: 'test-affected',
      command: null,
      reason: 'scope pending: memory pressure',
    });
  }, 30_000);

  it('T14206: under non-critical memory pressure the light scope probe passes the latch, so --plan names the command', async () => {
    // Above the refuse line but no full stall: the one-process vitest config
    // load is a light run, which the latch admits (T14206 AC3).
    const run = await planUnderPressure(40, 0);
    expect(run).toMatchObject({ tool: 'test-affected' });
    expect(run?.command).toContain('--project @w/a');
  }, 30_000);

  it('T13647: a workspace-wide change would mean the full tool:test, so the plan refuses it', async () => {
    workspaceWithPackages();
    const id = await seedTask(['Change the lockfile']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    git(root, ['add', 'pnpm-lock.yaml']);
    git(root, ['commit', '-q', '-m', `${id}: lock`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
    });
    expectWholeSuiteRefused(plan);
  });
});

describe('T14198: a criterion added to --satisfies after every gate is recorded', () => {
  it('the plan blocks with the re-verify that binds it, and is ready once it runs (the T14173 shape)', async () => {
    const id = await seedTask(['Change src/a.ts to return 2', 'Keep the export name']);
    const sha = commitOnTaskBranch(id);
    // Every gate recorded, linked to AC1 only.
    const recorded = await validateGateVerify(root, {
      taskId: id,
      gateEvidence: {
        implemented: `commit:${sha};files:src/a.ts;satisfies:${id}#AC1`,
        testsPassed: `tool:test;satisfies:${id}#AC1`,
        qaPassed: `tool:lint;tool:typecheck;satisfies:${id}#AC1`,
      },
    });
    expect(recorded.success, JSON.stringify(recorded)).toBe(true);
    const { computeAcCoverage } = await import('../ac-coverage-gate.js');
    expect(await computeAcCoverage(id, env.accessor)).toMatchObject({
      ok: false,
      unsatisfied: [{ alias: 'AC2' }],
    });

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: ['AC1', 'AC2'],
    });
    expect(plan.ready).toBe(false);
    const blocker = plan.blockers.find((b) => b.code === 'ac-mapping-needed');
    expect(blocker?.message).toContain('AC2 has no evidence binding');
    expect(blocker?.message).toContain('E_INTERNAL_AC_COVERAGE_INCOMPLETE');
    expect(blocker?.next.command).toContain(`cleo verify ${id} --gate implemented --evidence`);
    expect(blocker?.next.command).toContain(`satisfies:${id}#AC2`);
    // The plan's next step is the binding write; complete stays listed after it.
    expect(plan.next?.command).toBe(blocker?.next.command);

    // Run the write the plan names; then the plan is ready and coverage holds.
    const evidence = /--evidence '([^']+)'/.exec(blocker?.next.command ?? '')?.[1] ?? '';
    const bound = await validateGateVerify(root, {
      taskId: id,
      gateEvidence: { implemented: evidence },
    });
    expect(bound.success, JSON.stringify(bound)).toBe(true);
    expect(await computeAcCoverage(id, env.accessor)).toEqual({ ok: true });
    const after = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: ['AC1', 'AC2'],
    });
    expect(after.blockers.map((b) => b.code)).not.toContain('ac-mapping-needed');
    expect(after.ready).toBe(true);
  });
});

describe('T14209: a criterion a live binding covers needs no --satisfies', () => {
  const criteria = [
    'Change src/a.ts to return 2',
    'The owner chose the rollout order',
    'Handles every edge case',
  ];

  async function receiptOnAc2(): Promise<string> {
    const id = await seedTask(criteria);
    commitOnTaskBranch(id);
    await cacheTestPass();
    const { storeDecision } = await import('../../memory/decisions.js');
    const decision = await storeDecision(root, {
      type: 'technical',
      decision: 'Roll out to staging before production',
      rationale: 'Staging catches store migrations first.',
      confidence: 'high',
      confirmationState: 'accepted',
    });
    const { recordCriterionReceipt } = await import('../criterion-receipt.js');
    const receipt = await recordCriterionReceipt(root, {
      taskId: id,
      evidence: `decision:${decision.id};satisfies:${id}#AC2`,
    });
    expect(receipt.success, JSON.stringify(receipt)).toBe(true);
    return id;
  }

  it('AC2 bound by a decision receipt: --satisfies AC1,AC3 gives a ready plan', async () => {
    const id = await receiptOnAc2();
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: ['AC1', 'AC3'],
    });
    expect(plan.acMapping[1]).toMatchObject({ alias: 'AC2', mapped: true, basis: 'recorded' });
    expect(plan.blockers.map((b) => b.code)).not.toContain('ac-mapping-needed');
    expect(plan.ready, JSON.stringify(plan.blockers)).toBe(true);
    // AC2 is not bound to the change's code: no gate write names it.
    expect(plan.commands.some((c) => c.includes(`satisfies:${id}#AC2`))).toBe(false);
  });

  it('a stale receipt (AC2 edited after it) still blocks with ac-mapping-needed', async () => {
    const id = await receiptOnAc2();
    const edited = [criteria[0], 'The owner chose the rollout order and the date', criteria[2]];
    await env.accessor.transaction(async (tx) => {
      const existing = await tx.getAcRows(id);
      const { applyAcPlan, planAcUpdate } = await import('../ac-table.js');
      await applyAcPlan(tx, id, planAcUpdate(id, existing, edited));
      await tx.updateTaskFields(id, { acceptanceJson: JSON.stringify(edited) });
    });
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: ['AC1', 'AC3'],
    });
    expect(plan.acMapping[1]).toMatchObject({ alias: 'AC2', mapped: false });
    expect(plan.blockers.map((b) => b.code)).toContain('ac-mapping-needed');
    expect(plan.ready).toBe(false);
  });
});

describe('the plan and done share one readiness check (T12672)', () => {
  async function researchWithUnknownDecision(): Promise<{
    id: string;
    opts: DeriveTaskEvidenceOptions;
  }> {
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    return {
      id,
      opts: {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        deps: {
          ...deps,
          listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
          listTaskDecisions: async () => ['D900'],
        },
      },
    };
  }

  it('evidence the validators refuse is a plan blocker, not a surprise at done', async () => {
    const { id, opts } = await researchWithUnknownDecision();
    const plan = await deriveTaskEvidence(id, opts);
    expect(plan.ready).toBe(false);
    expect(plan.blockers[0]).toMatchObject({
      code: 'evidence-refused',
      cause: 'E_EVIDENCE_INVALID_DECISION',
    });
    // done refuses for the SAME plan-visible reason, before any write.
    let wrote = false;
    const r = await recordTaskDone(id, {
      ...opts,
      steps: {
        write: async () => {
          wrote = true;
          return engineSuccess({ passed: true });
        },
      },
    });
    expect(!r.success && r.error.details).toMatchObject({
      blocker: 'evidence-refused',
      cause: 'E_EVIDENCE_INVALID_DECISION',
    });
    expect(wrote).toBe(false);
  });

  it('validateGateVerify preview validates without running a tool or writing (T12672)', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const sha = commitOnTaskBranch(id);
    // A test command that would leave a marker (and fail) if it ever ran.
    writeFileSync(
      join(root, 'mark.cjs'),
      "require('fs').writeFileSync('ran', '1'); process.exit(1);\n",
    );
    const ctxPath = join(root, '.cleo', 'project-context.json');
    const ctx = JSON.parse(readFileSync(ctxPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(ctxPath, JSON.stringify({ ...ctx, testing: { command: 'node mark.cjs' } }));
    const before = JSON.stringify((await env.accessor.loadSingleTask(id))?.verification ?? null);
    const r = await validateGateVerify(root, {
      taskId: id,
      preview: true,
      gateEvidence: {
        implemented: `commit:${sha};files:src/a.ts;satisfies:${id}#AC1`,
        testsPassed: `tool:test;satisfies:${id}#AC1`,
      },
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(r.success && r.data.action).toBe('preview');
    expect(existsSync(join(root, 'ran'))).toBe(false);
    resetDbState();
    const after = JSON.stringify(
      (await (await getTaskAccessor(root)).loadSingleTask(id))?.verification ?? null,
    );
    expect(after).toBe(before);
  });

  it('the preview never runs a tool', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    commitOnTaskBranch(id);
    await cacheTestPass();
    const seen: string[] = [];
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      satisfies: 'all',
      previewEvidence: async (_root, _id, gateEvidence) => {
        seen.push(...Object.keys(gateEvidence));
        return { ok: true };
      },
    });
    expect(plan.ready).toBe(true);
    expect(seen).toEqual(['implemented', 'testsPassed', 'qaPassed']);
    expect(plan.toolRuns.every((r) => r.cache !== 'hit')).toBe(true);
  });
});

describe('research and no-change-set tasks', () => {
  it('T13496: a doc in both stores is planned at the attachment path docs fetch resolves', async () => {
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    const attDir = join(root, '.cleo', 'attachments', 'sha256', sha.slice(0, 2));
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, `${sha.slice(2)}.md`), content);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: {
        ...deps,
        listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
        listTaskDecisions: async () => ['D900'],
      },
    });
    const path = join('.cleo', 'attachments', 'sha256', sha.slice(0, 2), `${sha.slice(2)}.md`);
    expect(plan.changeSet.files).toEqual([path]);
    expect(plan.gates.find((g) => g.gate === 'implemented')?.evidence).toContain(`files:${path}`);
  });

  it('a research task with a doc and a decision plans decision-only gates with no tool runs', async () => {
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);

    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      // The planned gates are under test here; D900 is not a stored decision.
      previewEvidence: async () => ({ ok: true }),
      deps: {
        ...deps,
        listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
        listTaskDecisions: async () => ['D900'],
      },
    });
    expect(plan.changeSet.source).toBe('docs');
    expect(plan.toolRuns).toEqual([]);
    const evidence = Object.fromEntries(plan.gates.map((g) => [g.gate, g.evidence]));
    expect(evidence['implemented']).toBe(
      `decision:D900;files:.cleo/blobs/blobs/${sha};note:Deliverable: findings;satisfies:${id}#AC1`,
    );
    // T14001: implemented is the only gate a research task needs by default.
    expect(Object.keys(evidence)).toEqual(['implemented']);
    expect(plan.blockers).toEqual([]);
    expect(plan.ready).toBe(true);
  });

  it('T14001: a project that requires tests of research tasks still gets the decision-only gates', async () => {
    const configPath = join(env.cleoDir, 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.verification = {
      ...config.verification,
      requiredGatesByKind: { research: ['implemented', 'testsPassed', 'qaPassed'] },
    };
    writeFileSync(configPath, JSON.stringify(config));
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: {
        ...deps,
        listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
        listTaskDecisions: async () => ['D900'],
      },
    });
    const evidence = Object.fromEntries(plan.gates.map((g) => [g.gate, g.evidence]));
    expect(Object.keys(evidence)).toEqual(['implemented', 'testsPassed', 'qaPassed']);
    expect(evidence['testsPassed']).toBe(
      `note:decision-only implementation, no code changed;satisfies:${id}#AC1`,
    );
  });

  describe('T13428: a research task is judged on its review artifact, never a citing PR', () => {
    async function researchDoc(): Promise<{ id: string; sha: string }> {
      const id = await seedTask(['Report the findings'], 'research');
      const content = '# review\n';
      const sha = createHash('sha256').update(content).digest('hex');
      mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
      writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
      return { id, sha };
    }
    /** An author code PR that cites the task: it must not be consulted. */
    const citingPr = (id: string): Partial<ChangeSetDeps> => ({
      listMergedPrs: async () => ({
        ok: true,
        prs: [{ number: 1756, title: `${id}: author code`, body: '', headRefName: 'feat/x' }],
      }),
      resolvePr: async () => {
        throw new Error('a citing PR must not be resolved for a research task with a review doc');
      },
    });

    it('with a doc and a decision: docs change set, decision-only gates, no tool runs', async () => {
      const { id, sha } = await researchDoc();
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        previewEvidence: async () => ({ ok: true }),
        deps: {
          ...deps,
          ...citingPr(id),
          listTaskDocs: async () => [{ id: 'att', slug: 'review', sha256: sha }],
          listTaskDecisions: async () => ['D900'],
        },
      });
      expect(plan.changeSet.source).toBe('docs');
      expect(plan.changeSet.prNumber).toBeUndefined();
      expect(plan.toolRuns).toEqual([]);
      expect(plan.gates.find((g) => g.gate === 'implemented')?.evidence).toMatch(
        /^decision:D900;files:/,
      );
    });

    it("T13463: a PR merged from the task's OWN branch still implements it, doc or not", async () => {
      const { id, sha } = await researchDoc();
      commitOnTaskBranch(id);
      git(root, ['switch', '-q', 'main']);
      git(root, ['merge', '-q', '--squash', `task/${id}`]);
      git(root, ['commit', '-q', '-m', `${id}: squash (#43)`]);
      const merge = git(root, ['rev-parse', 'HEAD']);
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        previewEvidence: async () => ({ ok: true }),
        deps: {
          ...deps,
          listMergedPrs: async () => ({
            ok: true,
            prs: [{ number: 43, title: `${id}: spike code`, body: '', headRefName: `task/${id}` }],
          }),
          viewPr: async (n) => ({
            number: n,
            title: '',
            headRefName: `task/${id}`,
            baseRefName: 'main',
            state: 'MERGED',
            mergedAt: '2026-09-28T00:00:00Z',
            headRefOid: null,
            mergeCommitSha: merge,
          }),
          findPrByHead: async () => null,
          resolvePr: async (n) => ({
            ok: true,
            prNumber: n,
            mergeCommitSha: merge,
            mergedAt: '2026-09-28T00:00:00Z',
            successCount: 1,
            totalChecks: 1,
            cacheHit: false,
            title: '',
            body: '',
            headRefName: `task/${id}`,
            changedPaths: ['src/a.ts'],
            changedFileCount: 1,
          }),
          listTaskDocs: async () => [{ id: 'att', slug: 'review', sha256: sha }],
          listTaskDecisions: async () => ['D900'],
        },
      });
      expect(plan.changeSet.source).toBe('pr');
      expect(plan.changeSet.prNumber).toBe(43);
    });

    it('with a doc but no decision yet: still no suite or typecheck, only the decision blocker', async () => {
      const { id, sha } = await researchDoc();
      const plan = await deriveTaskEvidence(id, {
        projectRoot: root,
        cwd: root,
        satisfies: 'all',
        previewEvidence: async () => ({ ok: true }),
        deps: {
          ...deps,
          ...citingPr(id),
          listTaskDocs: async () => [{ id: 'att', slug: 'review', sha256: sha }],
          listTaskDecisions: async () => [],
        },
      });
      expect(plan.changeSet.source).toBe('docs');
      expect(plan.toolRuns).toEqual([]);
      expect(plan.blockers.map((b) => b.code)).toContain('decision-missing');
      expect(plan.blockers.map((b) => b.code)).not.toContain('tool-unresolved');
    });
  });

  it('a task with no change set is blocked on it, with no complete command', async () => {
    const id = await seedTask(['Change src/a.ts']);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet.source).toBe('none');
    expect(plan.blockers[0]?.code).toBe('no-change-set');
    expect(plan.next?.command).toBe(
      createTaskCommandContext(root, root).tool(`git switch -c task/${id}`),
    );
    expect(plan.commands.some((c) => c.includes('cleo complete'))).toBe(false);
    expect(plan.ready).toBe(false);
  });

  it('T16529: with nothing attached, a task that names no code is offered every way to declare it', async () => {
    const id = await seedTask(['The restore drill was run']);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.blockers[0]?.code).toBe('no-change-set');
    // T14065: the documentation route names declaring its documents.
    expect(plan.blockers[0]?.next.why).toContain(`cleo update ${id} --files <doc paths>`);
    expect(plan.blockers[0]?.next.why).toContain(`cleo update ${id} --kind research`);
    expect(plan.blockers[0]?.next.why).toContain('profile:ops');
  });

  it('T16529: a bug or a code-path task with nothing attached is only told to commit', async () => {
    for (const id of [
      await seedTask(['The restore drill was run'], 'bug'),
      await seedTask(['Change src/a.ts']),
    ]) {
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
      const none = plan.blockers.find((b) => b.code === 'no-change-set');
      expect(none?.message).toContain('it is a code task by its own record');
      expect(none?.next.command).toContain(`git switch -c task/${id}`);
      const why = none?.next.why ?? '';
      expect(why).not.toMatch(/--kind research|profile:|--files|cleo docs add/);
    }
  });

  it('T14065: a task whose criteria name only documents is planned as documentation', async () => {
    const id = await seedTask(['Update docs/guide.md and CLEO-REFERENCE.md']);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toMatch(/is a documentation task with no attached document/);
    expect(plan.next?.command).not.toMatch(/git switch/);
  });
});

describe('T14180: a no-code task with attached records and linked decisions', () => {
  /** A work task (the T14175 shape: a live-data repair) with a note and a decision. */
  async function recordOnlyTask(labels: string[] = []) {
    const result = await addTask(
      {
        title: 'live-data repair fixture',
        description: 'a repair with no code change, recorded by a note and a decision',
        acceptance: ['Backfill the missing rows'],
        kind: 'work',
        labels,
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    const content = '# repair record\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    const recordDeps: ChangeSetDeps = {
      ...deps,
      listTaskDocs: async () => [{ id: 'att', slug: 'legacy-blob-coverage-rows', sha256: sha }],
      listTaskDecisions: async () => ['D900'],
    };
    return { id: result.task.id, recordDeps };
  }

  it('finds the note and the decision and names the gate profile, not "attach a record"', async () => {
    const { id, recordDeps } = await recordOnlyTask();
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      deps: recordDeps,
    });
    expect(plan.changeSet.source).toBe('none');
    expect(plan.changeSet.docs.map((d) => d.slug)).toEqual(['legacy-blob-coverage-rows']);
    expect(plan.changeSet.decisions).toEqual(['D900']);
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toContain(
      'It has attached document legacy-blob-coverage-rows and linked decision D900',
    );
    expect(none?.message).toContain('is classed as code');
    expect(none?.message).not.toContain('attach its record');
    expect(none?.next.command).toBe(
      plannedCleo(root, `cleo update ${id} --add-labels profile:ops`),
    );
    expect(plan.commands.some((c) => c.includes('cleo complete'))).toBe(false);
  });

  it('T16549: a QA task with two documents names what they can prove, and never says there is none', async () => {
    const { id, recordDeps } = await recordOnlyTask();
    const [doc] = (await recordDeps.listTaskDocs?.(root, id)) ?? [];
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps: {
        ...recordDeps,
        listTaskDocs: async () => (doc ? [doc] : []),
        listTaskDecisions: async () => [],
      },
    });
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toContain(`Missing: the declaration that ${id} changed no code.`);
    expect(none?.message).toContain('they can prove AC1');
    expect(none?.next.why).toContain(`cleo done ${id} --satisfies AC1`);
    // T16529: both declarations, each with what proves the task then.
    expect(none?.next.why).toContain(`cleo update ${id} --kind research`);
    expect(none?.next.why).toContain('a linked decision proves it');
    const said = [...plan.blockers, ...plan.changeSet.blockers].map((b) => b.message).join(' ');
    expect(said).not.toContain('attached document references');
    expect(plan.changeSet.blockers[0]?.message).toContain('legacy-blob-coverage-rows');
  });

  it('T16549: documents of a task that names code do not offer a profile that would not apply', async () => {
    const { recordDeps } = await recordOnlyTask();
    const id = await seedTask(['Change src/a.ts']);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: recordDeps });
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toContain('AC1 names the code path src/a.ts');
    expect(none?.next.command).toContain(`git switch -c task/${id}`);
    expect(none?.next.why).not.toContain('profile:ops');
  });

  it('T16549: a document beside a merged or branch change never replaces the code evidence', async () => {
    const { id, recordDeps } = await recordOnlyTask();
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 4;\n');
    git(root, ['add', 'src/a.ts']);
    git(root, ['commit', '-q', '-m', `${id}: code`]);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: recordDeps });
    expect(plan.changeSet.source).toBe('branch');
    expect(plan.changeSet.files).toEqual(['src/a.ts']);
    expect(plan.gates.map((g) => g.gate)).toContain('testsPassed');
  });

  it('with profile:ops the same records plan implemented, and no no-change-set blocker', async () => {
    const { id, recordDeps } = await recordOnlyTask(['profile:ops']);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: recordDeps,
    });
    expect(plan.changeSet.source).toBe('docs');
    expect(plan.blockers.map((b) => b.code)).not.toContain('no-change-set');
    expect(plan.gates.find((g) => g.gate === 'implemented')?.evidence).toMatch(/^decision:D900/);
    expect(plan.toolRuns).toEqual([]);
  });
});

describe('T14187: a profiled task proven by its stored document', () => {
  async function profiledTask(profile: string) {
    const result = await addTask(
      {
        title: `${profile} fixture`,
        description: 'a measurement with no code change, recorded by a stored document',
        acceptance: ['Measure the store timing'],
        kind: 'work',
        labels: [`profile:${profile}`],
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    const content = '# timing\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    const plan = await deriveTaskEvidence(result.task.id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: {
        ...deps,
        listTaskDocs: async () => [{ id: 'att', slug: 'store-timing', sha256: sha }],
        listTaskDecisions: async () => [],
      },
    });
    return plan;
  }

  it('an audit task with a document and no decision plans files+note, with no decision blocker', async () => {
    const plan = await profiledTask('audit');
    expect(plan.changeSet.source).toBe('docs');
    expect(plan.gates.find((g) => g.gate === 'implemented')?.evidence).toMatch(
      /^files:[^;]+;note:Deliverable: store-timing/,
    );
    expect(plan.blockers.map((b) => b.code)).not.toContain('decision-missing');
    expect(plan.toolRuns).toEqual([]);
  });

  it('a decision-profiled task still needs its decision', async () => {
    const plan = await profiledTask('decision');
    expect(plan.blockers.map((b) => b.code)).toContain('decision-missing');
  });
});

describe('a task with no change set gets no targets from the working tree (T13917)', () => {
  /** The axiom T2504 shape: one package, and a shared checkout dirty with others' work. */
  function dirtySharedCheckout(): void {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'solo', scripts: { test: 'vitest run' } }),
    );
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'solo']);
    git(root, ['push', '-q', 'origin', 'main']);
    // Someone else's uncommitted edits, tests among them.
    for (const n of [1, 2, 3]) {
      mkdirSync(join(root, `pkg${n}`), { recursive: true });
      writeFileSync(join(root, `pkg${n}`, `x${n}.test.ts`), 'export {};\n');
      writeFileSync(join(root, `pkg${n}`, `x${n}.ts`), 'export const x = 1;\n');
    }
  }

  it('a record-only work task: no test-run, qa-run or tool run, and the decision route is named', async () => {
    dirtySharedCheckout();
    const id = await seedTask(['Record the billing correction']);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet.source).toBe('none');
    expect(plan.toolRuns).toEqual([]);
    const codes = plan.blockers.map((b) => b.code);
    expect(codes).not.toContain('test-run-needed');
    expect(codes).not.toContain('qa-run-needed');
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toContain('if it changed none, attach its record or link a decision');
    expect(none?.next.why).toContain(`--linked-task ${id}`);
    // Nothing of the dirty tree is offered as this task's tests or roots.
    const named = [...plan.blockers.map((b) => `${b.message} ${b.next.command}`), ...plan.commands];
    expect(named.join('\n')).not.toMatch(/x[123]\.test\.ts|pkg[123]/);
  });

  it('a research task with no document: its route is the document or decision, never a branch', async () => {
    dirtySharedCheckout();
    const id = await seedTask(['Report the findings'], 'research');
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet.source).toBe('none');
    expect(plan.toolRuns).toEqual([]);
    const none = plan.blockers.find((b) => b.code === 'no-change-set');
    expect(none?.message).toMatch(
      /is a research task with no attached document or linked decision/,
    );
    expect(none?.next.command).toContain(`cleo docs add ${id} <file> --type research`);
    expect(plan.next?.command).not.toMatch(/git switch/);
  });

  it('T14002: a code task with a change set keeps its committed targets, never the dirty files', async () => {
    dirtySharedCheckout();
    const id = await seedTask(['Change src/a.ts and its test']);
    git(root, ['switch', '-q', '-c', `task/${id}`]);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 3;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), 'export const t = 3;\n');
    git(root, ['add', 'src/a.ts', 'src/a.test.ts']);
    git(root, ['commit', '-q', '-m', `${id}: a and its test`]);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.changeSet.files).toEqual(['src/a.test.ts', 'src/a.ts']);
    const testRun = plan.blockers.find((b) => b.code === 'test-run-needed');
    expect(testRun?.message).toContain('src/a.test.ts');
    const named = [...plan.blockers.map((b) => `${b.message} ${b.next.command}`), ...plan.commands];
    expect(named.join('\n')).not.toMatch(/x[123]\.test\.ts|pkg[123]/);
  });

  it('T14001: a research task whose work touches code owes the code gates (plan and verify)', async () => {
    const id = await seedTask(['Report the findings'], 'research');
    const sha = commitOnTaskBranch(id);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.gates.map((g) => g.gate)).toEqual(['implemented', 'testsPassed', 'qaPassed']);
    const r = await validateGateVerify(root, {
      taskId: id,
      gate: 'implemented',
      evidence: `commit:${sha};files:src/a.ts;satisfies:${id}#AC1`,
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    resetDbState();
    const after = await (await getTaskAccessor(root)).loadSingleTask(id);
    expect(after?.verification?.gates?.implemented).toBe(true);
    // A code change never passes on implemented alone, whatever the kind.
    expect(after?.verification?.passed).toBe(false);
  });

  it('T14002: a research task with an attached doc completes on the doc alone', async () => {
    dirtySharedCheckout();
    const id = await seedTask(['Report the findings'], 'research');
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: { ...deps, listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }] },
    });
    expect(plan.changeSet.source).toBe('docs');
    expect(plan.gates.map((g) => g.gate)).toEqual(['implemented']);
    expect(plan.gates[0]?.evidence).toContain(`files:.cleo/blobs/blobs/${sha}`);
    expect(plan.commands.at(-1)).toBe(plannedCleo(root, `cleo complete ${id}`));
  });
});

describe('a stored typed pass bound to an older definition is not a pass (T13463 review LOW)', () => {
  const gate = {
    kind: 'command' as const,
    cmd: 'node',
    args: ['-e', '0'],
    exitCode: 0,
    description: 'Harness passes',
    req: 'H-1',
  };

  async function withStoredPass(
    bind: (text: string) => { criterionHash: string; gateHash: string },
    over: (binding: Record<string, unknown>) => Record<string, unknown> = (b) => b,
    stored: Record<string, unknown> = { result: 'pass' },
  ) {
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    await reqAdd(root, id, gate, env.accessor);
    const rows = await env.accessor.getAcRows(id);
    const row = [...rows].sort((a, b) => a.ordinal - b.ordinal)[1];
    if (!row) throw new Error('typed gate row missing');
    const verification = {
      passed: false,
      round: 1,
      gates: {},
      failureLog: [],
      lastAgent: null,
      lastUpdated: null,
      gateResults: [
        {
          index: 1,
          req: 'H-1',
          kind: 'command',
          // T14063: a verdict carries its process observation, as a real run records it.
          execution: {
            started: true,
            targetPid: 1,
            exitCode: 0,
            signal: null,
            error: null,
            stopped: null,
            stdout: '',
            stderr: '',
            outputTruncated: false,
            durationMs: 1,
            mode: 'pgid',
            nativeMemory: 'unverified',
            cleanupScope: 'process-group',
            transportClosed: true,
            targetCloseObserved: true,
            cleanupObservation: 'process-group-absent',
            cleanupErrors: [],
          },
          ...stored,
          checkedAt: '2026-10-01T00:00:00Z',
          checkedBy: 'test',
          durationMs: 1,
          // T13502: the full binding cleo complete's revalidation compares.
          // T14063: the plan revalidates its inputs too, so they are this
          // tree's and this environment's, as a real verify records them.
          binding: over({
            version: 1,
            verificationId: randomUUID(),
            ...bind(row.text),
            taskId: id,
            criterionId: row.id,
            identity: {
              projectId:
                readProjectInfoAtDirectorySync(root, join(root, '.cleo')).projectId ?? 'none',
              projectRoot: root,
              actor: 'test',
              operation: 'check.gate.verify',
              idempotencyKey: `${id}:fixture`,
            },
            capturedAt: '2026-10-01T00:00:00.000Z',
            deadlineAt: Date.now() + 60_000,
            invocation: executableInvocation(gate, root, process.env),
            artifacts: [],
          }),
        },
      ],
    };
    await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
    return deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
  }

  it('a binding to the current criterion and gate reads pass', async () => {
    const plan = await withStoredPass((text) => ({
      criterionHash: acTextHash(text),
      gateHash: createHash('sha256').update(acItemToText(gate)).digest('hex'),
    }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['pass']);
  });

  const current = (text: string) => ({
    criterionHash: acTextHash(text),
    gateHash: createHash('sha256').update(acItemToText(gate)).digest('hex'),
  });

  it('T13752: a stored error (a cache-only write found no cached pass) is not "last failed"', async () => {
    const plan = await withStoredPass(current, (b) => b, {
      result: 'error',
      errorMessage: 'typed gate not cached: gate "H-1" has no cached pass for this tree.',
    });
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
    expect(plan.blockers.map((b) => b.code)).not.toContain('typed-gate-failed');
    expect(plan.blockers.map((b) => b.code)).toContain('typed-gate-not-run');
  });

  it('T13752: a stored fail still reads as last failed', async () => {
    const plan = await withStoredPass(current, (b) => b, { result: 'fail' });
    expect(plan.typedGates.map((g) => g.status)).toEqual(['fail']);
    expect(plan.blockers.map((b) => b.code)).toContain('typed-gate-failed');
  });

  it('T13502: a binding for another task reads not-run', async () => {
    const plan = await withStoredPass(current, (b) => ({ ...b, taskId: 'T999999' }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
  });

  it('T13655: a not-run typed gate blocks the plan, as completion refuses it', async () => {
    const stale = await withStoredPass(current, (b) => ({ ...b, taskId: 'T999999' }));
    expect(stale.ready).toBe(false);
    const blocker = stale.blockers.find((b) => b.code === 'typed-gate-not-run');
    expect(blocker?.next.command).toMatch(
      /cleo verify T\d+ --run && CLEO_PROJECT_ROOT=.* CLEO_EVIDENCE_GIT_ROOT=.* cleo done T\d+/,
    );
  });

  it('T13655: with --run-typed the not-run typed gate runs in cleo done, so it does not block', async () => {
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    await reqAdd(root, id, gate, env.accessor);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps,
      runTyped: true,
    });
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
    expect(plan.blockers.map((b) => b.code)).not.toContain('typed-gate-not-run');
  });

  it('T13655: a current typed pass raises no typed-gate-not-run blocker', async () => {
    const fresh = await withStoredPass(current);
    expect(fresh.blockers.map((b) => b.code)).not.toContain('typed-gate-not-run');
  });

  it('T13502: a binding to another criterion id reads not-run', async () => {
    const plan = await withStoredPass(current, (b) => ({ ...b, criterionId: 'not-this-row' }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
  });

  it('T13502: a binding from another project root reads not-run', async () => {
    const plan = await withStoredPass(current, (b) => ({
      ...b,
      identity: { ...(b.identity as object), projectRoot: '/elsewhere' },
    }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
  });

  it('a binding to an older gate definition reads not-run, as complete refuses it', async () => {
    const plan = await withStoredPass((text) => ({
      criterionHash: acTextHash(text),
      gateHash: createHash('sha256').update('{"old":"definition"}').digest('hex'),
    }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
  });

  it('a binding to an older criterion text reads not-run', async () => {
    const plan = await withStoredPass(() => ({
      criterionHash: acTextHash('an older criterion'),
      gateHash: createHash('sha256').update(acItemToText(gate)).digest('hex'),
    }));
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
  });
});

/**
 * T14138: `cleo verify --run` caches a typed pass without recording it, and
 * the next evidence write binds it. The plan used to read only stored results,
 * so it reported such a gate as not-run (VidaPeps T2294). It now probes the
 * cache, read-only: a hit is `cached`, a miss names the key part that moved.
 */
describe('done --plan reports a cached typed pass (T14138)', () => {
  const gate = {
    kind: 'command' as const,
    // A command gate's cmd is one executable; its arguments go in args.
    cmd: 'node',
    args: ['-e', '0'],
    exitCode: 0,
    description: 'Harness passes',
    req: 'H-2',
  };
  const cacheEntries = () => {
    try {
      return readdirSync(join(root, '.cleo', 'cache', 'evidence')).filter((n) =>
        n.startsWith('gate-'),
      );
    } catch {
      return [];
    }
  };

  async function typedTask(): Promise<string> {
    const id = await seedTask(['Change src/a.ts']);
    commitOnTaskBranch(id);
    await reqAdd(root, id, gate, env.accessor);
    return id;
  }

  /** `cleo verify --run`, asserting it ran the gate green AND cached the pass (names why not). */
  async function cachedRun(id: string): Promise<void> {
    const preview = await previewTaskGates(root, { taskId: id });
    const why = JSON.stringify({ results: preview.results, cache: preview.cache });
    expect(
      preview.results.map((r) => r.result),
      why,
    ).toEqual(['pass']);
    expect(
      preview.cache?.entries.map((e) => e.cached),
      why,
    ).toEqual([true]);
  }

  it('a pass cached by cleo verify --run reads cached, with no not-run blocker; the plan writes nothing', async () => {
    const id = await typedTask();
    await cachedRun(id);
    const before = cacheEntries();
    expect(before.length).toBeGreaterThan(0);
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.typedGates.map((g) => g.status)).toEqual(['cached']);
    expect(plan.typedGates[0]?.cachedAt).toEqual(expect.any(String));
    expect(plan.blockers.map((b) => b.code)).not.toContain('typed-gate-not-run');
    expect(cacheEntries()).toEqual(before);
  });

  it('an environment change misses the cache and names what moved', async () => {
    const id = await typedTask();
    await cachedRun(id);
    const saved = process.env.LANG;
    process.env.LANG = 'xx_T14138.UTF-8';
    try {
      const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
      expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
      expect(plan.typedGates[0]?.cacheMiss).toMatch(/environment/i);
      const blocker = plan.blockers.find((b) => b.code === 'typed-gate-not-run');
      expect(blocker?.message).toContain('Its cached pass does not match');
    } finally {
      if (saved === undefined) delete process.env.LANG;
      else process.env.LANG = saved;
    }
  });

  it('with nothing cached it stays not-run with no miss reason', async () => {
    const id = await typedTask();
    const plan = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(plan.typedGates.map((g) => g.status)).toEqual(['not-run']);
    expect(plan.typedGates[0]?.cacheMiss).toBeUndefined();
    expect(plan.blockers.map((b) => b.code)).toContain('typed-gate-not-run');
  });
});

/**
 * `cleo done --plan` said ready while a required gate was false (EscapePlan
 * T584/T586), and not ready while every gate already stood (T616, Kodo T301);
 * `cleo complete` decided the other way each time (T14036). Recorded gates are
 * judged by complete's own rules (T14037).
 */
describe('done --plan readiness matches cleo complete (T14036, T14037)', () => {
  const docDeps = (sha: string, decisions: string[]): ChangeSetDeps => ({
    ...deps,
    listTaskDocs: async () => [{ id: 'att', slug: 'findings', sha256: sha }],
    listTaskDecisions: async () => decisions,
  });
  function writeDoc(): string {
    const content = '# findings\n';
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(root, '.cleo', 'blobs', 'blobs', sha), content);
    return sha;
  }
  function requireTestsOfResearch(): void {
    const configPath = join(env.cleoDir, 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.verification = {
      ...config.verification,
      requiredGatesByKind: { research: ['implemented', 'testsPassed'] },
    };
    writeFileSync(configPath, JSON.stringify(config));
  }

  it('AC1/AC2: a required gate with no derivable evidence blocks, naming the gate and its fix', async () => {
    requireTestsOfResearch();
    const id = await seedTask(['Report the findings'], 'research');
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: docDeps(writeDoc(), []),
    });
    const gate = plan.gates.find((g) => g.gate === 'testsPassed');
    expect(gate?.passed).toBe(false);
    expect(gate?.evidence).toBeNull();
    const blocker = plan.blockers.find((b) => b.code === 'gate-not-derivable');
    expect(blocker?.gate, JSON.stringify(plan.blockers)).toBe('testsPassed');
    expect(blocker?.next?.command).toBe(
      plannedCleo(root, `cleo verify ${id} --gate testsPassed --evidence '<atoms>'`),
    );
    expect(plan.ready).toBe(false);
  });

  it('AC1/AC2: an unmet dependency blocks, with complete-the-dependency as the fix', async () => {
    const dep = await seedTask(['Prerequisite']);
    const id = (
      await addTask(
        {
          title: 'depends on the prerequisite',
          description: 'seeded fixture with a depends edge (research)',
          acceptance: ['Report the findings'],
          kind: 'research',
          depends: [dep],
          skipContainmentInvariant: true,
        },
        root,
        env.accessor,
      )
    ).task.id;
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps: docDeps(writeDoc(), ['D900']),
    });
    const blocker = plan.blockers.find((b) => b.code === 'dependency-unresolved');
    expect(blocker?.message).toContain(`depends on ${dep} (pending)`);
    expect(blocker?.next?.command).toBe(plannedCleo(root, `cleo complete ${dep}`));
    expect(plan.ready).toBe(false);
  });

  it('every required gate already standing: change-set blockers drop and the plan is ready (T616, T301)', async () => {
    const id = await seedTask(['Report the findings'], 'research');
    const fix = commitOnTaskBranch(id);
    const verification = {
      passed: false,
      round: 1,
      gates: { implemented: true, testsPassed: true, qaPassed: true },
      failureLog: [],
      lastAgent: null,
      lastUpdated: null,
      // The commit touches code, so the code gates are owed too (T14001).
      evidence: {
        implemented: {
          atoms: [{ kind: 'commit', sha: fix }],
          capturedAt: '2026-10-27T00:00:00Z',
          capturedBy: 'test',
        },
        testsPassed: {
          atoms: [{ kind: 'tool', tool: 'test', exitCode: 0 }],
          capturedAt: '2026-10-27T00:00:00Z',
          capturedBy: 'test',
        },
        qaPassed: {
          atoms: [
            { kind: 'tool', tool: 'lint', exitCode: 0 },
            { kind: 'tool', tool: 'typecheck', exitCode: 0 },
          ],
          capturedAt: '2026-10-27T00:00:00Z',
          capturedBy: 'test',
        },
      },
    };
    await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
    // The recorded implemented write bound AC1, as a real gate write does (T14198):
    // without a binding cleo complete refuses on coverage, and so does the plan.
    const [ac1] = await env.accessor.getAcRows(id);
    await env.accessor.transaction(async (tx) => {
      await tx.insertAcBindings([
        {
          id: randomUUID(),
          evidenceAtomId: `satisfies:${id}->${id}#AC1`,
          acId: ac1?.id ?? '',
          bindingType: 'satisfies',
        },
      ]);
    });
    // The work landed on main directly and its branch is gone: no PR, no branch,
    // no docs, so no change set derives, yet every recorded gate stands.
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--ff-only', `task/${id}`]);
    git(root, ['branch', '-q', '-D', `task/${id}`]);
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      satisfies: 'all',
      previewEvidence: async () => ({ ok: true }),
      deps,
    });
    expect(
      plan.gates.every((g) => g.passed),
      JSON.stringify({ gates: plan.gates, warnings: plan.changeSet.warnings }),
    ).toBe(true);
    expect(plan.blockers.filter((b) => b.code === 'no-change-set')).toEqual([]);
    expect(plan.ready, JSON.stringify({ blockers: plan.blockers, commands: plan.commands })).toBe(
      true,
    );
  });

  it('T14037 AC3: a recorded pass whose report moved is stale in the plan and in show', async () => {
    const id = await seedTask(['Report the findings'], 'research');
    const report = `${root}-${id}-stale.json`;
    writeFileSync(report, '{"total":1,"passed":1,"failed":0,"skipped":0}');
    const sha256 = createHash('sha256').update(readFileSync(report)).digest('hex');
    const verification = {
      passed: false,
      round: 1,
      gates: { testsPassed: true },
      failureLog: [],
      lastAgent: null,
      lastUpdated: null,
      evidence: {
        testsPassed: {
          atoms: [
            {
              kind: 'test-run',
              path: report,
              resolvedPath: report,
              sha256,
              passCount: 1,
              failCount: 0,
              skipCount: 0,
            },
          ],
          capturedAt: '2026-10-27T00:00:00Z',
          capturedBy: 'test',
        },
      },
    };
    await env.accessor.updateTaskFields(id, { verificationJson: JSON.stringify(verification) });
    const task = await env.accessor.loadSingleTask(id);
    if (!task) throw new Error('fixture task missing');
    const probe = {
      mergeState: () => 'unmerged' as const,
      currentTree: () => captureTreeHash(root),
      root: () => root,
    };
    expect(await gateStaleness(task, root, probe)).toEqual([]);
    // The report is rewritten after verify: the recorded hash no longer matches.
    writeFileSync(report, '{"total":2,"passed":2,"failed":0,"skipped":0}');
    const stale = await gateStaleness(task, root, probe);
    expect(stale).toEqual([expect.objectContaining({ gate: 'testsPassed', source: 'revalidate' })]);
    expect(stale[0]?.reason).toContain(`test-run output modified since verify: ${report}`);
    // T14037 AC1: cleo show flags it before complete refuses.
    const { drainWarnings } = await import('../../output.js');
    drainWarnings();
    const { taskShowOperation } = await import('../show.js');
    expect((await taskShowOperation(root, { taskId: id })).success).toBe(true);
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        code: 'W_GATE_STALE',
        message: expect.stringContaining('testsPassed is recorded as passed but its evidence'),
      }),
    );
    requireTestsOfResearch();
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      previewEvidence: async () => ({ ok: true }),
      deps: docDeps(writeDoc(), []),
    });
    expect(plan.gates.find((g) => g.gate === 'testsPassed')?.passed).toBe(false);
    expect(plan.changeSet.warnings.join(' ')).toContain('testsPassed no longer stands');
    const blocker = plan.blockers.find((b) => b.code === 'gate-not-derivable');
    expect(blocker?.message).toContain('its recorded evidence no longer stands');
  });
});

describe('closure waivers clear exactly their own blocker (T14812)', () => {
  const REASON = 'merged before CI existed; the owner confirmed the change shipped';
  /** The pre-Actions shape: a merged PR cites the task, and the pr: check refuses it. */
  const preActions = (id: string): ChangeSetDeps => ({
    ...deps,
    listMergedPrs: async () => ({
      ok: true,
      prs: [{ number: 41, title: `${id}: old change`, body: '', headRefName: 'feat/old' }],
    }),
    resolvePr: async () => ({
      ok: false,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
      reason: 'Cannot accept pr atom for PR #41 — required gates were not found on this PR.',
    }),
  });

  it('pr-unverified: the blocker and its derived gate blockers go, the waiver is listed, complete is next', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const before = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps: preActions(id),
    });
    expect(before.blockers.map((b) => b.code)).toContain('pr-unverified');
    expect(before.ready).toBe(false);

    const { recordClosureWaiver } = await import('../closure-waiver.js');
    const { waiver } = await recordClosureWaiver(
      {
        blockerCodes: async () =>
          (
            await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps: preActions(id) })
          ).blockers.map((b) => b.code),
        taskId: id,
        gate: 'pr-unverified',
        approvedBy: 'Keaton',
        reason: REASON,
      },
      root,
      env.accessor,
    );
    const after = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps: preActions(id),
    });
    expect(after.blockers.map((b) => b.code)).not.toContain('pr-unverified');
    expect(after.waivers).toEqual([waiver]);
    expect(after.commands.at(-1)).toBe(plannedCleo(root, `cleo complete ${id}`));
  });

  it('a waiver on one gate leaves the other blockers standing', async () => {
    const id = await seedTask(['Change src/a.ts to return 2']);
    const { recordClosureWaiver } = await import('../closure-waiver.js');
    await recordClosureWaiver(
      {
        blockerCodes: async () =>
          (await deriveTaskEvidence(id, { projectRoot: root, cwd: root })).blockers.map(
            (b) => b.code,
          ),
        taskId: id,
        gate: 'ac-mapping-needed',
        approvedBy: 'Keaton',
        reason: REASON,
      },
      root,
      env.accessor,
    );
    const plan = await deriveTaskEvidence(id, {
      projectRoot: root,
      cwd: root,
      deps: preActions(id),
    });
    expect(plan.blockers.map((b) => b.code)).toContain('pr-unverified');
  });

  it('ac-mapping-needed on a cancelled task: the waiver settles it and the plan says closed by waiver', async () => {
    const id = await seedTask(['Change src/a.ts to return 2', 'Handles every edge case']);
    commitOnTaskBranch(id);
    await cacheTestPass();
    await env.accessor.updateTaskFields(id, {
      status: 'cancelled',
      cancellationKind: 'abandoned',
      cancellationReason: 'dropped',
      pipelineStage: 'cancelled',
    });
    const before = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(before.blockers.map((b) => b.code)).toEqual(['ac-mapping-needed']);

    const { recordClosureWaiver } = await import('../closure-waiver.js');
    const { waiver } = await recordClosureWaiver(
      {
        blockerCodes: async () =>
          (await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps })).blockers.map(
            (b) => b.code,
          ),
        taskId: id,
        gate: 'ac-mapping-needed',
        approvedBy: 'Keaton',
        reason: REASON,
      },
      root,
      env.accessor,
    );
    const after = await deriveTaskEvidence(id, { projectRoot: root, cwd: root, deps });
    expect(after.blockers).toEqual([]);
    expect(after.waivers).toEqual([waiver]);
    expect(after.readyReason).toContain(`cancelled and closed by waiver ${waiver.id}`);
  });
});
