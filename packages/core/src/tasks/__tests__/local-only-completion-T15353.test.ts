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
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb, resetDbState } from '../../store/sqlite.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { addTask } from '../add.js';
import { taskChangeMergeState, testsPassedSupersededReason } from '../affected-scope.js';
import { deriveTaskChangeSet } from '../change-set.js';
import { completeTask, completeTaskStrict } from '../complete.js';
import { satisfyGatesFromMergedCi } from '../complete-ci.js';
import { deriveTaskEvidence } from '../done-plan.js';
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

  async function createTask(title: string, acceptance: string[]): Promise<string> {
    const res = await addTask(
      {
        title,
        description: `${title} description`,
        acceptance,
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
    git(root, ['commit', '-q', '-m', `feat(${taskId}): update a`]);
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

    // 3. Record implemented citing implSha (the commit on task/<id> reachable from local main).
    const implRes = await validateGateVerify(root, {
      taskId,
      gate: 'implemented',
      evidence: `commit:${implSha};files:src/a.ts,src/a.test.ts;satisfies:${taskId}#AC1`,
      agent: 'worker',
    });
    expect(implRes.success, implRes.success ? undefined : implRes.error.message).toBe(true);

    // 4. Advance local main with a later commit touching a test input (package.json) so byte-identity
    //    carry from pre-merge cannot hold; a post-merge test-run that omits src/a.test.ts MUST be refused.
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

    // 5. A scoped test-run recorded AT OR AFTER the local merge commit on local main covering src/a.test.ts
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
});
