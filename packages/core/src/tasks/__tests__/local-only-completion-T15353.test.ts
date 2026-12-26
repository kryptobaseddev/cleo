/**
 * End-to-end verification of local-only (zero-remote) git repositories (T15353):
 *
 *  - AC1: `base-ref` resolves the local default branch (`init.defaultBranch`,
 *    else existing `main` or `master`) and reports it as `local` with the reason.
 *  - AC2: `done --plan` and `done --commit` prove ancestry on the local default
 *    branch and changed files from git, enforce scoped evidence, freshness and
 *    AC gates, and skip PR discovery only because no remote exists.
 *  - Ancharr T019 reproduction: `--no-ff` merge of `task/T019` into local `main`
 *    where `git diff main task/T019` is empty — a scoped `test-run:` recorded at
 *    or after the local merge commit on local `main` satisfies the post-merge
 *    gate without requiring a whole-suite run or CI.
 *  - AC3: a repository that HAS a remote keeps today's rules: a failed `gh` or
 *    network lookup is still a refusal, never a silent local fallback.
 *  - AC4: `cleo complete` accepts scoped evidence in a no-remote repo without a
 *    merge-status lookup, and the completion receipt (`tasks_audit_log`,
 *    `result.localAncestry`, and `testsPassed.standIn`) records `local-ancestry`
 *    mode.
 *
 * @task T15353
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLocalOnlyGitRepo, resolveDefaultBranchRef } from '../../git/base-ref.js';
import {
  bindTestSession,
  createTestDb,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb, resetDbState } from '../../store/sqlite.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { addTask } from '../add.js';
import {
  landedCarryTarget,
  scopedRunStandsAfterRedCi,
  taskChangeMergeState,
  testsPassedSupersededReason,
} from '../affected-scope.js';
import { deriveTaskChangeSet, isAncestorCommit, isLandedOnDefaultBranch } from '../change-set.js';
import { completeTask, completeTaskStrict } from '../complete.js';
import { satisfyGatesFromMergedCi } from '../complete-ci.js';
import { deriveTaskEvidence } from '../done-plan.js';
import {
  buildReviewPacket,
  LOCAL_REVIEW,
  localReviewBlocker,
  recordReviewVerdict,
} from '../review-verdict.js';
import { captureTreeHash } from '../tool-cache.js';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

/** Write a passing vitest JSON report covering `absTestFiles` with a fresh startTime. */
function writeVitestReport(
  dir: string,
  name: string,
  absTestFiles: readonly string[],
  startTime: number = Date.now() + 5_000,
): string {
  const reportPath = join(dir, name);
  const payload = {
    numTotalTestSuites: absTestFiles.length,
    numPassedTestSuites: absTestFiles.length,
    numFailedTestSuites: 0,
    numTotalTests: absTestFiles.length,
    numPassedTests: absTestFiles.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    startTime,
    success: true,
    testResults: absTestFiles.map((file) => ({
      name: file,
      status: 'passed',
      assertionResults: [
        {
          fullName: `passes ${file}`,
          status: 'passed',
          title: 'passes',
        },
      ],
    })),
  };
  writeFileSync(reportPath, JSON.stringify(payload));
  return reportPath;
}

/** Initialize a fresh no-remote git repository inside `dir` with an initial commit. */
function initLocalOnlyRepo(dir: string, defaultBranch = 'main', setConfig = false): void {
  rmSync(join(dir, '.git'), { recursive: true, force: true });
  git(dir, ['init', '-q', '-b', defaultBranch]);
  if (setConfig) {
    git(dir, ['config', 'init.defaultBranch', defaultBranch]);
  }
  writeFileSync(join(dir, '.gitignore'), '.cleo/\n.cleo-home/\nreports/\n');
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'local-fixture', type: 'module' }, null, 2),
  );
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src', 'a.test.ts'), "import './a.js';\n");
  writeFileSync(join(dir, 'src', 'other.ts'), 'export const other = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

describe('T15353: local-only git repositories (zero remotes)', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;
  let root: string;
  let reportDir: string;
  let savedCleoDir: string | undefined;

  async function review(taskId: string) {
    await accessor.claimTask(taskId, {
      sessionId: 'ses_author',
      agentId: 'author',
      mode: 'acquire',
    });
    await accessor.unclaimTask(taskId, { sessionId: 'ses_author' });
    const sessionId = await bindTestSession(env, 'ses_reviewer');
    const packet = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
    return recordReviewVerdict(
      root,
      {
        taskId,
        prNumber: LOCAL_REVIEW,
        ac: 'AC1',
        verdict: 'met',
        reason: 'The implementation and scoped test cover the requested change.',
        packetSha256: packet.packetSha256,
      },
      { env: { CLEO_SESSION_ID: sessionId, CLEO_AGENT_ID: 'reviewer' } },
    );
  }

  async function createTask(
    title: string,
    acceptance: string[],
    files?: string[],
  ): Promise<string> {
    const res = await addTask(
      {
        title,
        description: `${title} description`,
        acceptance,
        ...(files ? { files } : {}),
        skipContainmentInvariant: true,
      },
      root,
      accessor,
    );
    return res.task.id;
  }

  function readCompletionAuditDetails(taskId: string): Record<string, unknown> {
    const db = getNativeTasksDb(root);
    const row = db
      ?.prepare(
        "SELECT details_json FROM tasks_audit_log WHERE action = 'task_completed' AND task_id = ? ORDER BY timestamp DESC LIMIT 1",
      )
      .get(taskId) as { details_json?: string } | undefined;
    expect(row?.details_json).toBeDefined();
    return JSON.parse(row!.details_json!) as Record<string, unknown>;
  }

  beforeEach(async () => {
    env = await createTestDb();
    accessor = env.accessor;
    root = realpathSync(env.tempDir);
    reportDir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t15353-reports-')));
    savedCleoDir = process.env['CLEO_DIR'];
    process.env['CLEO_DIR'] = env.cleoDir;
    writeFileSync(
      join(env.cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
        lifecycle: { mode: 'strict' },
        verification: { enabled: true, requiredGates: ['implemented', 'testsPassed'] },
      }),
    );
  });

  afterEach(async () => {
    if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = savedCleoDir;
    resetDbState();
    rmSync(reportDir, { recursive: true, force: true });
    await env.cleanup();
  });

  it('AC2 + AC4: unmerged task branch in a fresh no-remote repo skips PR discovery, enforces scoped gates, and completes with local-ancestry receipt', async () => {
    initLocalOnlyRepo(root);
    expect(isLocalOnlyGitRepo(root)).toBe(true);
    expect(resolveDefaultBranchRef(root)).toMatchObject({ ref: 'main', mode: 'local' });

    const taskId = await createTask('Local-only task branch work', [
      'src/a.ts updated and verified by src/a.test.ts',
    ]);

    git(root, ['switch', '-q', '-c', `task/${taskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 2;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), `import './a.js'; // ${taskId}\n`);
    git(root, ['add', 'src/a.ts', 'src/a.test.ts']);
    git(root, ['commit', '-q', '-m', `feat(${taskId}): update a\n\nCleo-Session: ses_committer`]);
    const tipSha = git(root, ['rev-parse', 'HEAD']);

    const listMergedPrs = vi.fn(async () => ({ ok: false as const, reason: 'must not be called' }));
    const planDeps = {
      listMergedPrs,
      listTaskDocs: async () => [],
      listTaskDecisions: async () => [],
      env: {},
    };

    // 1. done --plan derives branch change set without calling PR discovery.
    const plan = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      deps: planDeps,
    });
    expect(listMergedPrs).not.toHaveBeenCalled();
    expect(plan.changeSet.source).toBe('branch');
    expect(plan.changeSet.baseRef).toBe('main');
    expect(plan.changeSet.baseRefMode).toBe('local');
    expect(plan.changeSet.baseRefReason).toMatch(/no git remotes/i);
    expect(plan.changeSet.mergeState).toBe('unmerged');
    expect(plan.changeSet.prDiscoveryFailed).toBeUndefined();
    expect(plan.changeSet.files.sort()).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(plan.blockers.map((b) => b.code)).not.toContain('no-change-set');
    expect(plan.blockers).toContainEqual(
      expect.objectContaining({
        code: 'review-required',
        message: expect.stringContaining('cleo review verdict local'),
      }),
    );

    // 2. Dirty-tree freshness guard still fires in a no-remote repo.
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 999;\n');
    const dirtyPlan = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      deps: planDeps,
    });
    expect(dirtyPlan.blockers.map((b) => b.code)).toContain('dirty-tree');
    git(root, ['checkout', '--', 'src/a.ts']);

    // 3. Record implemented + scoped test-run with AC linkage.
    const implRes = await validateGateVerify(root, {
      taskId,
      gate: 'implemented',
      evidence: `commit:${tipSha};files:src/a.ts,src/a.test.ts;satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(implRes.success, implRes.success ? undefined : implRes.error.message).toBe(true);

    const reportPath = writeVitestReport(reportDir, 't005-pass.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const testRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${reportPath};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(testRes.success, testRes.success ? undefined : testRes.error.message).toBe(true);

    // T15832: an independent verdict follows the recorded evidence, even on the same checkout.
    expect(await completeTaskStrict(root, taskId)).toMatchObject({
      success: false,
      error: { fix: expect.stringContaining('cleo review verdict local') },
    });
    // Naming a PR in a checkout without a remote cannot exempt a local completion.
    expect(await completeTaskStrict(root, taskId, { prNumber: 42 })).toMatchObject({
      success: false,
      error: { fix: expect.stringContaining('cleo review verdict local') },
    });
    const verdict = await review(taskId);
    expect(verdict.authors.sessionIds).toContain('ses_committer');
    const newerReport = writeVitestReport(reportDir, 'another-pass.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const refreshed = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${newerReport};satisfies:${taskId}#AC1`,
      sessionId: 'ses_author',
      agent: 'worker',
    });
    expect(refreshed.success).toBe(true);
    expect(await completeTaskStrict(root, taskId)).toMatchObject({
      success: false,
      error: { message: expect.stringMatching(/stale/i) },
    });
    expect((await review(taskId)).headSha).not.toBe(verdict.headSha);

    // 4. cleo complete succeeds without any remote merge-status lookup and records local-ancestry mode.
    const completed = await completeTaskStrict(root, taskId);
    expect(completed.success, completed.success ? undefined : completed.error.message).toBe(true);
    if (!completed.success) throw new Error(completed.error.message);
    expect(completed.data.task.status).toBe('done');
    expect(completed.data.localAncestry).toEqual({
      mode: 'local-ancestry',
      defaultBranch: 'main',
      reason: expect.stringMatching(/no git remotes/i),
    });

    const stored = await accessor.loadSingleTask(taskId);
    expect(stored?.verification?.evidence?.testsPassed?.standIn).toMatchObject({
      kind: 'local-ancestry',
      defaultBranch: 'main',
    });

    expect(readCompletionAuditDetails(taskId)).toMatchObject({
      ancestryMode: 'local-ancestry',
      defaultBranch: 'main',
    });
  });

  it('AC2 (ancharr T019 reproduction): no-ff merge of task branch into local main with empty diff satisfies post-merge test-run gate without whole-suite run', async () => {
    initLocalOnlyRepo(root);
    const taskId = await createTask('Local no-ff merge reproduction', [
      'src/a.ts changes merged to local main and covered by src/a.test.ts',
    ]);

    // Work on task/<id>.
    git(root, ['switch', '-q', '-c', `task/${taskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 19;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), `import './a.js'; // ${taskId}\n`);
    git(root, ['add', 'src/a.ts', 'src/a.test.ts']);
    git(root, ['commit', '-q', '-m', `feat(${taskId}): implement local feature`]);
    const implSha = git(root, ['rev-parse', 'HEAD']);

    // Record a pre-merge test-run while still on task/<id> (before the merge into local main).
    const preMergeReport = writeVitestReport(reportDir, 't019-pre-merge.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const preMergeRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${preMergeReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(preMergeRes.success, preMergeRes.success ? undefined : preMergeRes.error.message).toBe(
      true,
    );

    // Switch back to main and perform a --no-ff merge (exact ancharr T019 shape: git diff main task/<id> is empty).
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--no-ff', `task/${taskId}`, '-m', `Merge branch 'task/${taskId}'`]);
    const mergeSha = git(root, ['rev-parse', 'HEAD']);

    // Verify exact reproduction invariants: diff is empty and merge-base equals task branch tip.
    expect(git(root, ['diff', 'main', `task/${taskId}`])).toBe('');
    expect(git(root, ['merge-base', 'main', `task/${taskId}`])).toBe(implSha);

    const listMergedPrs = vi.fn(async () => ({ ok: false as const, reason: 'must not run gh' }));
    const planDeps = {
      listMergedPrs,
      listTaskDocs: async () => [],
      listTaskDecisions: async () => [],
      env: {},
    };

    // 1. done --plan derives the merged change set from local main ancestry (NOT source:none / no-change-set / mergeState:unknown).
    const plan = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      deps: planDeps,
    });
    expect(listMergedPrs).not.toHaveBeenCalled();
    expect(plan.changeSet.source).toBe('commit');
    expect(plan.changeSet.mergeCommitSha).toBe(mergeSha);
    expect(plan.changeSet.baseRef).toBe('main');
    expect(plan.changeSet.baseRefMode).toBe('local');
    expect(plan.changeSet.mergeState).toBe('merged');
    expect(plan.changeSet.files.sort()).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(plan.changeSet.implementedEvidence).toBe(
      `commit:${mergeSha};files:src/a.test.ts,src/a.ts`,
    );
    expect(plan.blockers.map((b) => b.code)).not.toContain('no-change-set');

    // 2. done --plan --commit also accepts the landed implementation commit on local main.
    const commitPlan = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      commit: implSha,
      deps: planDeps,
    });
    expect(commitPlan.changeSet.source).toBe('commit');
    expect(commitPlan.changeSet.commitSha).toBe(implSha);
    expect(commitPlan.changeSet.mergeCommitSha).toBe(mergeSha);
    expect(commitPlan.changeSet.baseRef).toBe('main');
    expect(commitPlan.changeSet.baseRefMode).toBe('local');
    expect(commitPlan.changeSet.mergeState).toBe('merged');

    // 3. Record implemented using the EXACT planned commit:<mergeSha> (as ancharr records it).
    const implRes = await validateGateVerify(root, {
      taskId,
      gate: 'implemented',
      evidence: `${plan.changeSet.implementedEvidence};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(implRes.success, implRes.success ? undefined : implRes.error.message).toBe(true);

    // P0 regression check: merge carry target & landedCarryTarget both report the merge's real files (never []).
    const mergeTask = (await accessor.loadSingleTask(taskId))!;
    const mergeVerdict = await taskChangeMergeState(mergeTask, root, { executionRoot: root });
    expect(mergeVerdict.state).toBe('merged');
    expect(mergeVerdict.landing?.mergeCommitSha).toBe(mergeSha);
    expect(mergeVerdict.landing?.files.slice().sort()).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(landedCarryTarget(root, [mergeSha], isAncestorCommit)?.files.slice().sort()).toEqual([
      'src/a.test.ts',
      'src/a.ts',
    ]);

    // 4a. Pre-merge test-run (recorded at implSha before mergeSha) does NOT stand as a post-merge run.
    const preMergeStandIn = scopedRunStandsAfterRedCi(
      mergeTask.verification?.evidence?.testsPassed?.atoms ?? [],
      mergeVerdict.landing ?? null,
      await captureTreeHash(root),
      isLandedOnDefaultBranch,
    );
    expect(preMergeStandIn.ok).toBe(false);
    if (!preMergeStandIn.ok) {
      expect(preMergeStandIn.why).toMatch(/does not descend from merge commit/i);
    }

    // 4b. A test-run recorded on a commit OFF the local default branch does NOT stand in.
    git(root, ['switch', '-q', '-c', 'side-off-main']);
    writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 99;\n');
    git(root, ['commit', '-q', '-am', 'chore: off-default-branch commit']);
    const offBranchReport = writeVitestReport(reportDir, 't019-off-branch.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const offBranchRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${offBranchReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(
      offBranchRes.success,
      offBranchRes.success ? undefined : offBranchRes.error.message,
    ).toBe(true);
    const afterOffBranch = (await accessor.loadSingleTask(taskId))!;
    const offBranchStandIn = scopedRunStandsAfterRedCi(
      afterOffBranch.verification?.evidence?.testsPassed?.atoms ?? [],
      mergeVerdict.landing ?? null,
      await captureTreeHash(root),
      isLandedOnDefaultBranch,
    );
    expect(offBranchStandIn.ok).toBe(false);
    if (!offBranchStandIn.ok) {
      expect(offBranchStandIn.why).toMatch(/is not on the local default branch/i);
    }

    // Return to local main at mergeSha.
    git(root, ['switch', '-q', 'main']);

    // 4c. Advance main with a test-input edit (package.json) so pre-merge carry cannot hold,
    //     then confirm a post-merge test-run omitting src/a.test.ts is refused.
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'local-fixture', type: 'module', version: '1.0.1' }, null, 2),
    );
    git(root, ['commit', '-q', '-am', 'chore: bump version on main after merge']);
    const badReport = writeVitestReport(reportDir, 't019-uncovered.json', [
      join(root, 'src', 'other.test.ts'),
    ]);
    const badTestRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${badReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(badTestRes.success, badTestRes.success ? undefined : badTestRes.error.message).toBe(
      true,
    );
    const afterBad = await accessor.loadSingleTask(taskId);
    const badSuperseded = await testsPassedSupersededReason(
      afterBad?.verification?.evidence?.testsPassed?.atoms ?? [],
      {
        mergeState: () => taskChangeMergeState(afterBad!, root, { executionRoot: root }),
        currentTree: () => captureTreeHash(root),
        root: () => root,
      },
    );
    expect(badSuperseded).toMatch(/did not run the change's test file|src\/a\.test\.ts/);

    // 5. A scoped test-run recorded AT OR AFTER commit:<mergeSha> on local main covering src/a.test.ts
    //    satisfies testsPassed without requiring a whole-suite tool:test run!
    const postMergeReport = writeVitestReport(reportDir, 't019-post-merge.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const goodTestRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${postMergeReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(goodTestRes.success, goodTestRes.success ? undefined : goodTestRes.error.message).toBe(
      true,
    );

    await review(taskId);
    const readyPlan = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      deps: planDeps,
    });
    expect(readyPlan.ready, JSON.stringify(readyPlan.blockers)).toBe(true);
    expect(readyPlan.blockers).toEqual([]);

    // 6. cleo complete succeeds without whole-suite tool:test or gh, recording local-ancestry + mergeCommitSha.
    const completed = await completeTask({ taskId }, root, accessor);
    expect(completed.task.status).toBe('done');
    expect(completed.localAncestry).toEqual({
      mode: 'local-ancestry',
      defaultBranch: 'main',
      reason: expect.stringMatching(/no git remotes/i),
      mergeCommitSha: mergeSha,
    });
    if (completed.receipt) {
      expect(completed.receipt).toMatchObject({
        ancestryMode: 'local-ancestry',
        defaultBranch: 'main',
        mergeCommitSha: mergeSha,
      });
    }

    const stored = await accessor.loadSingleTask(taskId);
    expect(stored?.verification?.evidence?.testsPassed?.standIn).toMatchObject({
      kind: 'local-ancestry',
      defaultBranch: 'main',
      mergeCommit: mergeSha,
    });

    expect(readCompletionAuditDetails(taskId)).toMatchObject({
      ancestryMode: 'local-ancestry',
      defaultBranch: 'main',
      mergeCommitSha: mergeSha,
    });
  });

  it('AC2 + AC4: refuses pre-merge and off-default-branch test-runs and accepts a test-run recorded at commit:<mergeSha>', async () => {
    initLocalOnlyRepo(root);
    const taskId = await createTask('Local merge ancestry gate enforcement', [
      'src/a.ts verified at merge commit on local main',
    ]);

    // 1. Implement on task/<id> and record a pre-merge test-run while on task/<id>.
    git(root, ['switch', '-q', '-c', `task/${taskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 21;\n');
    writeFileSync(join(root, 'src', 'a.test.ts'), `import './a.js'; // ${taskId}\n`);
    git(root, ['commit', '-q', '-am', `feat(${taskId}): implement change`]);

    const preMergeReport = writeVitestReport(reportDir, 'pre-merge-refused.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const preRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${preMergeReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(preRes.success, preRes.success ? undefined : preRes.error.message).toBe(true);

    // 2. Advance local main on a test input (package.json) before merging so pre-merge tree differs from mergeSha.
    git(root, ['switch', '-q', 'main']);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'local-fixture', type: 'module', version: '2.0.0' }, null, 2),
    );
    git(root, ['commit', '-q', '-am', 'chore: update package.json on main before merge']);
    git(root, ['merge', '-q', '--no-ff', `task/${taskId}`, '-m', `Merge branch 'task/${taskId}'`]);
    const mergeSha = git(root, ['rev-parse', 'HEAD']);

    // Record implemented with commit:<mergeSha> (the exact planned evidence).
    const implRes = await validateGateVerify(root, {
      taskId,
      gate: 'implemented',
      evidence: `commit:${mergeSha};files:src/a.ts,src/a.test.ts;satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(implRes.success, implRes.success ? undefined : implRes.error.message).toBe(true);

    // 3. Pre-merge test-run MUST be refused by testsPassedSupersededReason AND completeTaskStrict.
    const afterMerge = (await accessor.loadSingleTask(taskId))!;
    const preSuperseded = await testsPassedSupersededReason(
      afterMerge.verification?.evidence?.testsPassed?.atoms ?? [],
      {
        mergeState: () => taskChangeMergeState(afterMerge, root, { executionRoot: root }),
        currentTree: () => captureTreeHash(root),
        root: () => root,
      },
    );
    expect(preSuperseded).toMatch(
      /differ between the tree it was recorded on.*package\.json|does not descend from merge commit/i,
    );
    const preComplete = await completeTaskStrict(root, taskId);
    expect(preComplete.success).toBe(false);

    // 4. A test-run recorded on a commit OFF the local default branch MUST be refused.
    git(root, ['switch', '-q', '-c', 'side-unmerged']);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'local-fixture', type: 'module', version: '2.0.1-side' }, null, 2),
    );
    git(root, ['commit', '-q', '-am', 'chore: side branch commit off local main']);
    const offBranchReport = writeVitestReport(reportDir, 'off-branch-refused.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const offRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${offBranchReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(offRes.success, offRes.success ? undefined : offRes.error.message).toBe(true);
    const afterOff = (await accessor.loadSingleTask(taskId))!;
    const offSuperseded = await testsPassedSupersededReason(
      afterOff.verification?.evidence?.testsPassed?.atoms ?? [],
      {
        mergeState: () => taskChangeMergeState(afterOff, root, { executionRoot: root }),
        currentTree: () => captureTreeHash(root),
        root: () => root,
      },
    );
    expect(offSuperseded).toMatch(/is not on the local default branch/i);
    const offComplete = await completeTaskStrict(root, taskId);
    expect(offComplete.success).toBe(false);

    // 5. Switch back to local main AT commit:<mergeSha> and record a covering test-run: ACCEPTED!
    git(root, ['switch', '-q', 'main']);
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(mergeSha);
    const atMergeReport = writeVitestReport(reportDir, 'at-merge-accepted.json', [
      join(root, 'src', 'a.test.ts'),
    ]);
    const atMergeRes = await validateGateVerify(root, {
      taskId,
      gate: 'testsPassed',
      evidence: `test-run:${atMergeReport};satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(atMergeRes.success, atMergeRes.success ? undefined : atMergeRes.error.message).toBe(
      true,
    );

    const afterAtMerge = (await accessor.loadSingleTask(taskId))!;
    const atMergeSuperseded = await testsPassedSupersededReason(
      afterAtMerge.verification?.evidence?.testsPassed?.atoms ?? [],
      {
        mergeState: () => taskChangeMergeState(afterAtMerge, root, { executionRoot: root }),
        currentTree: () => captureTreeHash(root),
        root: () => root,
      },
    );
    expect(atMergeSuperseded).toBeNull();

    await review(taskId);
    const okComplete = await completeTaskStrict(root, taskId);
    expect(okComplete.success, okComplete.success ? undefined : okComplete.error.message).toBe(
      true,
    );
    if (!okComplete.success) throw new Error(okComplete.error.message);
    expect(okComplete.data.task.status).toBe('done');
    expect(okComplete.data.localAncestry?.mergeCommitSha).toBe(mergeSha);
  });

  it('AC2: refuses unrelated merges (even with overlapping task.files), untouched branches at main, octopus merges, and reverted merges on local default branch', async () => {
    initLocalOnlyRepo(root);
    const planDeps = {
      listMergedPrs: vi.fn(async () => ({ ok: false as const, reason: 'must not run gh' })),
      listTaskDocs: async () => [],
      listTaskDecisions: async () => [],
      env: {},
    };

    // --- (a) Unrelated --no-ff merge touching task.files when task/<id> sits at its tip ---
    git(root, ['switch', '-q', '-c', 'feat/unrelated']);
    writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 42;\n');
    git(root, ['commit', '-q', '-am', 'feat: unrelated work']);
    const unrelatedTip = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--no-ff', 'feat/unrelated', '-m', "Merge branch 'feat/unrelated'"]);

    // Non-empty task.files overlapping src/other.ts must NOT let Step 1 claim the unrelated merge.
    const unrelatedTaskId = await createTask(
      'Unrelated merge guard',
      ['src/other.ts changed'],
      ['src/other.ts'],
    );
    git(root, ['branch', `task/${unrelatedTaskId}`, unrelatedTip]);

    const unrelatedTask = (await accessor.loadSingleTask(unrelatedTaskId))!;
    expect(unrelatedTask.files).toEqual(['src/other.ts']);
    const unrelatedCs = await deriveTaskChangeSet(
      { task: unrelatedTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(unrelatedCs.source).toBe('none');
    expect(unrelatedCs.mergeCommitSha).toBeUndefined();
    expect(unrelatedCs.implementedEvidence).toBeNull();
    expect(unrelatedCs.blockers.map((b) => b.code)).toContain('no-change-set');

    // --- (b) Untouched fresh branch task/<id> at main when main HEAD touched task.files ---
    writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 43;\n');
    git(root, ['commit', '-q', '-am', 'chore: unrelated direct commit on main']);
    const freshBranchTaskId = await createTask(
      'Fresh branch at main guard',
      ['src/other.ts updated'],
      ['src/other.ts'],
    );
    git(root, ['branch', `task/${freshBranchTaskId}`, 'main']);

    const freshBranchTask = (await accessor.loadSingleTask(freshBranchTaskId))!;
    expect(freshBranchTask.files).toEqual(['src/other.ts']);
    const freshBranchCs = await deriveTaskChangeSet(
      { task: freshBranchTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(freshBranchCs.source).toBe('none');
    expect(freshBranchCs.mergeCommitSha).toBeUndefined();
    expect(freshBranchCs.implementedEvidence).toBeNull();
    expect(freshBranchCs.blockers.map((b) => b.code)).toContain('no-change-set');

    // --- (c) Octopus merge (^3 parent) bundling task/<id> as ^2 with an unrelated branch as ^3 ---
    const octoTaskId = await createTask('Octopus merge guard', ['src/a.ts updated'], ['src/a.ts']);
    git(root, ['switch', '-q', '-c', `task/${octoTaskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 88;\n');
    git(root, ['commit', '-q', '-am', `feat(${octoTaskId}): task work`]);
    git(root, ['switch', '-q', 'main']);
    git(root, ['switch', '-q', '-c', 'feat/octopus-extra']);
    writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 88;\n');
    git(root, ['commit', '-q', '-am', 'feat: unrelated octopus branch']);
    git(root, ['switch', '-q', 'main']);
    git(root, ['merge', '-q', '--no-ff', '--no-edit', `task/${octoTaskId}`, 'feat/octopus-extra']);
    const octoMergeSha = git(root, ['rev-parse', 'HEAD']);
    expect(git(root, ['rev-parse', '--verify', `${octoMergeSha}^3`])).toBeTruthy();

    const octoTask = (await accessor.loadSingleTask(octoTaskId))!;
    const octoCs = await deriveTaskChangeSet(
      { task: octoTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(octoCs.source).toBe('none');
    expect(octoCs.mergeCommitSha).toBeUndefined();
    expect(octoCs.implementedEvidence).toBeNull();
    expect(octoCs.blockers.map((b) => b.code)).toContain('no-change-set');

    // --- (d) Reverted merge ---
    const revertedTaskId = await createTask('Reverted merge guard', ['src/a.ts updated']);
    git(root, ['switch', '-q', '-c', `task/${revertedTaskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 77;\n');
    git(root, ['commit', '-q', '-am', `feat(${revertedTaskId}): implement feature`]);
    const revertedImplSha = git(root, ['rev-parse', 'HEAD']);
    git(root, ['switch', '-q', 'main']);
    git(root, [
      'merge',
      '-q',
      '--no-ff',
      `task/${revertedTaskId}`,
      '-m',
      `Merge branch 'task/${revertedTaskId}'`,
    ]);
    const revertedMergeSha = git(root, ['rev-parse', 'HEAD']);

    // Sanity: before revert, local merge derivation recognizes the landing.
    const revertedTask = (await accessor.loadSingleTask(revertedTaskId))!;
    const beforeRevert = await deriveTaskChangeSet(
      { task: revertedTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(beforeRevert.source).toBe('commit');
    expect(beforeRevert.mergeCommitSha).toBe(revertedMergeSha);

    // Revert the merge commit on local main.
    git(root, ['revert', '--no-edit', '-m', '1', revertedMergeSha]);

    // Step 1 (task branch still exists) MUST refuse the reverted merge.
    const afterRevertStep1 = await deriveTaskChangeSet(
      { task: revertedTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(afterRevertStep1.source).toBe('none');
    expect(afterRevertStep1.implementedEvidence).toBeNull();
    expect(afterRevertStep1.blockers[0]?.message).toMatch(/reverted/i);

    // Explicit --commit MUST also refuse the reverted merge.
    const afterRevertCommit = await deriveTaskChangeSet(
      { task: revertedTask, storeRoot: root, cwd: root, commit: revertedImplSha },
      planDeps,
    );
    expect(afterRevertCommit.source).toBe('none');
    expect(afterRevertCommit.implementedEvidence).toBeNull();
    expect(afterRevertCommit.blockers[0]?.message).toMatch(/reverted/i);

    // Step 3 (task branch deleted) MUST also refuse the reverted merge.
    git(root, ['branch', '-D', `task/${revertedTaskId}`]);
    const afterRevertStep3 = await deriveTaskChangeSet(
      { task: revertedTask, storeRoot: root, cwd: root },
      planDeps,
    );
    expect(afterRevertStep3.source).toBe('none');
    expect(afterRevertStep3.implementedEvidence).toBeNull();
    expect(afterRevertStep3.blockers.map((b) => b.code)).toContain('no-change-set');
  });

  it('AC2: done --plan --commit honors init.defaultBranch and rejects commits not landed on it', async () => {
    initLocalOnlyRepo(root, 'trunk', true);
    expect(resolveDefaultBranchRef(root)).toMatchObject({ ref: 'trunk', mode: 'local' });

    const taskId = await createTask('Custom init.defaultBranch task', ['src/a.ts landed on trunk']);

    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 10;\n');
    git(root, ['commit', '-q', '-am', `feat(${taskId}): landed on trunk`]);
    const landedSha = git(root, ['rev-parse', 'HEAD']);

    git(root, ['switch', '-q', '-c', `side/${taskId}`]);
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 11;\n');
    git(root, ['commit', '-q', '-am', `feat(${taskId}): unmerged side commit`]);
    const unmergedSha = git(root, ['rev-parse', 'HEAD']);

    const landed = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      commit: landedSha,
      deps: { listTaskDocs: async () => [], listTaskDecisions: async () => [], env: {} },
    });
    expect(landed.changeSet.source).toBe('commit');
    expect(landed.changeSet.baseRef).toBe('trunk');
    expect(landed.changeSet.baseRefMode).toBe('local');
    expect(landed.changeSet.files).toEqual(['src/a.ts']);

    const unmerged = await deriveTaskEvidence(taskId, {
      projectRoot: root,
      cwd: root,
      commit: unmergedSha,
      deps: { listTaskDocs: async () => [], listTaskDecisions: async () => [], env: {} },
    });
    expect(unmerged.changeSet.source).toBe('none');
    expect(unmerged.changeSet.blockers[0]?.message).toMatch(/has not landed on trunk/);
  });

  it('AC3: a repo WITH a remote keeps refusal rules when gh or network lookup fails (never falls back to local)', async () => {
    initLocalOnlyRepo(root);
    const bare = `${root}-origin.git`;
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    try {
      git(root, ['remote', 'add', 'origin', bare]);
      git(root, ['push', '-q', '-u', 'origin', 'main']);
      git(root, ['remote', 'set-head', 'origin', 'main']);
      expect(isLocalOnlyGitRepo(root)).toBe(false);

      const taskId = await createTask('Remote repo refusal control', ['src/a.ts verified']);

      git(root, ['switch', '-q', '-c', `task/${taskId}`]);
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 50;\n');
      writeFileSync(join(root, 'src', 'a.test.ts'), `import './a.js'; // ${taskId}\n`);
      git(root, ['commit', '-q', '-am', `feat(${taskId}): remote repo work`]);
      const tipSha = git(root, ['rev-parse', 'HEAD']);

      const implRes = await validateGateVerify(root, {
        taskId,
        gate: 'implemented',
        evidence: `commit:${tipSha};files:src/a.ts,src/a.test.ts;satisfies:${taskId}#AC1`,
        agent: 'worker',
      });
      expect(implRes.success, implRes.success ? undefined : implRes.error.message).toBe(true);

      const reportPath = writeVitestReport(reportDir, 't050.json', [
        join(root, 'src', 'a.test.ts'),
      ]);
      const testRes = await validateGateVerify(root, {
        taskId,
        gate: 'testsPassed',
        evidence: `test-run:${reportPath};satisfies:${taskId}#AC1`,
        agent: 'worker',
      });
      expect(testRes.success, testRes.success ? undefined : testRes.error.message).toBe(true);

      const task = (await accessor.loadSingleTask(taskId))!;
      const failingGh = {
        listMergedPrs: async () => ({ ok: false as const, reason: 'gh network unreachable' }),
        listPrsForCommit: async () => null,
        listTaskDocs: async () => [],
        listTaskDecisions: async () => [],
        env: {},
      };

      const cs = await deriveTaskChangeSet({ task, storeRoot: root, cwd: root }, failingGh);
      expect(cs.baseRef).toBe('origin/main');
      expect(cs.baseRefMode).toBe('origin');
      expect(cs.prDiscoveryFailed).toBe(true);
      expect(cs.mergeState).toBe('unknown');

      const merge = await taskChangeMergeState(task, root, {
        executionRoot: root,
        changeSet: failingGh,
      });
      expect(merge.state).toBe('unknown');
      expect(merge.lookupFailed).toBeDefined();
      expect(merge.localAncestry).toBeUndefined();

      const ciOutcome = await satisfyGatesFromMergedCi(task, root, ['implemented', 'testsPassed'], {
        merge: { executionRoot: root, changeSet: failingGh },
        ciSatisfies: () => false,
      });
      expect(ciOutcome.kind).toBe('skipped');
      if (ciOutcome.kind === 'skipped') {
        expect(ciOutcome.testsPassedReason).toMatch(/cannot be determined/);
        expect(ciOutcome.localAncestry).toBeUndefined();
      }
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  describe('T15867: local review packet when verification is disabled', () => {
    function disableVerification(): void {
      writeFileSync(
        join(env.cleoDir, 'config.json'),
        JSON.stringify({
          enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
          lifecycle: { mode: 'strict' },
          verification: { enabled: false },
        }),
      );
    }

    it('AC1: carries worktree commits, changed files and diff without commit prose or changesets, enforces author independence, and invalidates on new commits', async () => {
      disableVerification();
      initLocalOnlyRepo(root);
      const taskId = await createTask('Verification-disabled local review from worktree', [
        'src/a.ts exports 42',
      ]);

      const authorSession = await bindTestSession(env, 'ses_author_t15867');
      const committerSession = await bindTestSession(env, 'ses_committer_t15867');
      const reviewerSession = await bindTestSession(env, 'ses_reviewer_t15867');
      await accessor.claimTask(taskId, {
        sessionId: authorSession,
        agentId: 'author-a',
        mode: 'acquire',
      });

      const worktreeDir = join(reportDir, `wt-${taskId}`);
      git(root, ['worktree', 'add', '-q', '-b', `task/${taskId}`, worktreeDir]);
      try {
        writeFileSync(join(worktreeDir, 'src', 'a.ts'), 'export const a = 42;\n');
        mkdirSync(join(worktreeDir, '.changeset'), { recursive: true });
        writeFileSync(join(worktreeDir, '.changeset', 'note.md'), 'author prose summary\n');
        git(worktreeDir, ['add', 'src/a.ts', '.changeset/note.md']);
        git(worktreeDir, [
          'commit',
          '-q',
          '-m',
          `feat(${taskId}): secret commit prose\n\nCleo-Session: ${committerSession}`,
        ]);
        const commitSha = git(worktreeDir, ['rev-parse', 'HEAD']);

        // No cleo verify recorded — packet still carries real work from the task worktree.
        const packet = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
        expect(packet.withheldPaths).toEqual(['.changeset/note.md']);
        const parsed = JSON.parse(packet.diff) as {
          commits?: string[];
          files?: string[];
          diff?: string;
        };
        expect(parsed.commits).toEqual([commitSha]);
        expect(parsed.files).toEqual(['src/a.ts']);
        expect(parsed.diff).toContain('diff --git a/src/a.ts b/src/a.ts');
        expect(parsed.diff).toContain('+export const a = 42;');
        expect(parsed.diff).not.toContain('secret commit prose');
        expect(parsed.diff).not.toContain('author prose summary');

        // Both the claimant and the commit-trailer author are refused as reviewers.
        await expect(
          recordReviewVerdict(
            root,
            {
              taskId,
              prNumber: LOCAL_REVIEW,
              ac: 'AC1',
              verdict: 'met',
              reason: 'Self review attempt by claimant.',
              packetSha256: packet.packetSha256,
            },
            { env: { CLEO_SESSION_ID: authorSession, CLEO_AGENT_ID: 'author-a' } },
          ),
        ).rejects.toThrow(/author/i);
        await expect(
          recordReviewVerdict(
            root,
            {
              taskId,
              prNumber: LOCAL_REVIEW,
              ac: 'AC1',
              verdict: 'met',
              reason: 'Self review attempt by committer.',
              packetSha256: packet.packetSha256,
            },
            { env: { CLEO_SESSION_ID: committerSession, CLEO_AGENT_ID: 'committer-c' } },
          ),
        ).rejects.toThrow(/author/i);

        // An independent reviewer approves the packet.
        const firstVerdict = await recordReviewVerdict(
          root,
          {
            taskId,
            prNumber: LOCAL_REVIEW,
            ac: 'AC1',
            verdict: 'met',
            reason: 'Verified src/a.ts exports 42 in the worktree diff.',
            packetSha256: packet.packetSha256,
          },
          { env: { CLEO_SESSION_ID: reviewerSession, CLEO_AGENT_ID: 'reviewer-r' } },
        );
        expect(firstVerdict.verdict).toBe('met');

        // A follow-up commit changes the packet digest and makes the prior verdict stale.
        writeFileSync(join(worktreeDir, 'src', 'a.ts'), 'export const a = 43;\n');
        git(worktreeDir, ['commit', '-q', '-am', `fix(${taskId}): adjust value`]);
        const secondCommitSha = git(worktreeDir, ['rev-parse', 'HEAD']);
        const storedTask = await accessor.loadSingleTask(taskId);
        expect(storedTask).not.toBeNull();
        const acRows = await accessor.getAcRows(taskId);
        if (storedTask === null) throw new Error('expected stored task');
        const staleBlocker = await localReviewBlocker(root, accessor, storedTask, acRows);
        expect(staleBlocker?.code).toBe('review-required');
        expect(staleBlocker?.message).toMatch(/stale/i);

        const refreshed = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
        expect(refreshed.headSha).not.toBe(packet.headSha);
        const refreshedParsed = JSON.parse(refreshed.diff) as {
          commits?: string[];
          files?: string[];
          diff?: string;
        };
        expect(refreshedParsed.commits).toEqual([commitSha, secondCommitSha]);
        expect(refreshedParsed.diff).toContain('+export const a = 43;');

        await recordReviewVerdict(
          root,
          {
            taskId,
            prNumber: LOCAL_REVIEW,
            ac: 'AC1',
            verdict: 'met',
            reason: 'Verified updated diff.',
            packetSha256: refreshed.packetSha256,
          },
          { env: { CLEO_SESSION_ID: reviewerSession, CLEO_AGENT_ID: 'reviewer-r' } },
        );
        expect(await localReviewBlocker(root, accessor, storedTask, acRows)).toBeUndefined();
      } finally {
        git(root, ['worktree', 'remove', '--force', worktreeDir]);
      }
    });

    it('AC1: discovers commits from claim history trailers on the default branch without pulling other tasks', async () => {
      disableVerification();
      initLocalOnlyRepo(root);
      const taskId = await createTask('Claim-history local commit without task branch', [
        'src/a.ts updated via claimed session commit',
      ]);

      const authorSession = await bindTestSession(env, 'ses_claim_author');
      const reviewerSession = await bindTestSession(env, 'ses_claim_reviewer');
      await accessor.claimTask(taskId, {
        sessionId: authorSession,
        agentId: 'claim-author',
        mode: 'acquire',
      });

      // Commit belonging to a different task by the same session must be excluded.
      writeFileSync(join(root, 'src', 'other.ts'), 'export const other = 999;\n');
      git(root, ['add', 'src/other.ts']);
      git(root, [
        'commit',
        '-q',
        '-m',
        `chore(T99999): unrelated task\n\nCleo-Session: ${authorSession}`,
      ]);

      // Commit with no task ID in message, linked only via the claimant's Cleo-Session trailer.
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 77;\n');
      git(root, ['add', 'src/a.ts']);
      git(root, ['commit', '-q', '-m', `update module value\n\nCleo-Session: ${authorSession}`]);
      const claimedSha = git(root, ['rev-parse', 'HEAD']);

      const packet = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
      const parsed = JSON.parse(packet.diff) as {
        commits?: string[];
        files?: string[];
        diff?: string;
      };
      expect(parsed.commits).toEqual([claimedSha]);
      expect(parsed.files).toEqual(['src/a.ts']);
      expect(parsed.diff).toContain('+export const a = 77;');
      expect(parsed.diff).not.toContain('src/other.ts');

      const verdict = await recordReviewVerdict(
        root,
        {
          taskId,
          prNumber: LOCAL_REVIEW,
          ac: 'AC1',
          verdict: 'met',
          reason: 'Verified claimed-session commit diff on src/a.ts.',
          packetSha256: packet.packetSha256,
        },
        { env: { CLEO_SESSION_ID: reviewerSession, CLEO_AGENT_ID: 'claim-reviewer' } },
      );
      expect(verdict.verdict).toBe('met');

      const storedTask = await accessor.loadSingleTask(taskId);
      expect(storedTask).not.toBeNull();
      const acRows = await accessor.getAcRows(taskId);
      if (storedTask === null) throw new Error('expected stored task');
      expect(await localReviewBlocker(root, accessor, storedTask, acRows)).toBeUndefined();
    });

    it('AC2: refuses a local review verdict when verification is disabled and the packet has no work to review', async () => {
      disableVerification();
      initLocalOnlyRepo(root);
      const taskId = await createTask('Empty task with no work to review', [
        'Must not accept review verdicts on an empty packet',
      ]);

      const authorSession = await bindTestSession(env, 'ses_empty_author');
      const reviewerSession = await bindTestSession(env, 'ses_empty_reviewer');
      await accessor.claimTask(taskId, {
        sessionId: authorSession,
        agentId: 'empty-author',
        mode: 'acquire',
      });

      const emptyPacket = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
      expect(JSON.parse(emptyPacket.diff)).toEqual({
        bindings: [],
        evidence: {},
        gateResults: [],
      });

      await expect(
        recordReviewVerdict(
          root,
          {
            taskId,
            prNumber: LOCAL_REVIEW,
            ac: 'AC1',
            verdict: 'met',
            reason: 'Rubber-stamp attempt on empty packet.',
            packetSha256: emptyPacket.packetSha256,
          },
          { env: { CLEO_SESSION_ID: reviewerSession, CLEO_AGENT_ID: 'empty-reviewer' } },
        ),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/no recorded evidence or local git work to review/i),
      });

      // An empty commit on the task branch still produces no diff and is also refused.
      git(root, ['switch', '-q', '-c', `task/${taskId}`]);
      git(root, ['commit', '--allow-empty', '-q', '-m', `chore(${taskId}): empty commit`]);
      const emptyCommitPacket = await buildReviewPacket(root, LOCAL_REVIEW, taskId);
      await expect(
        recordReviewVerdict(
          root,
          {
            taskId,
            prNumber: LOCAL_REVIEW,
            ac: 'AC1',
            verdict: 'met',
            reason: 'Rubber-stamp attempt on empty commit.',
            packetSha256: emptyCommitPacket.packetSha256,
          },
          { env: { CLEO_SESSION_ID: reviewerSession, CLEO_AGENT_ID: 'empty-reviewer' } },
        ),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/no recorded evidence or local git work to review/i),
      });

      const storedTask = await accessor.loadSingleTask(taskId);
      expect(storedTask).not.toBeNull();
      const acRows = await accessor.getAcRows(taskId);
      if (storedTask === null) throw new Error('expected stored task');
      const blocker = await localReviewBlocker(root, accessor, storedTask, acRows);
      expect(blocker?.code).toBe('review-required');
      expect(blocker?.message).toMatch(/no recorded evidence or local git work to review/i);
    });
  });
});
