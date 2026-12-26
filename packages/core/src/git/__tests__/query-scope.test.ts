/** Count actual git and gh children of a plan or resume, including async probes (T15078). */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execGitSync, prependPathEntry, withQueryCache } from '@cleocode/paths';
import { getGitRoot } from '@cleocode/worktree';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectCheckoutEvidence, projectPathFingerprint } from '../../nexus/identity.js';
import { isGhCliAvailable } from '../../release/github-pr.js';
import { computeFittedResumeBoard } from '../../sessions/resume-board.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { addTask } from '../../tasks/add.js';
import { defaultListMergedPrs } from '../../tasks/change-set.js';
import { planTaskDone } from '../../tasks/done-plan.js';
import { captureTreeHash } from '../../tasks/tool-cache.js';
import {
  resolveDefaultBranch,
  resolveDefaultBranchRef,
  resolveOriginDefault,
} from '../base-ref.js';
import { gitCommonDir, gitDefaultBranchRefs, gitToplevel, isGitWorkTree } from '../work-tree.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFileSync: vi.fn(actual.execFileSync),
    spawn: vi.fn(actual.spawn),
    execFile: Object.assign(vi.fn(actual.execFile), {
      [promisify.custom]: vi.fn(promisify(actual.execFile)),
    }),
  };
});

let env: TestDbEnv;
let root: string;

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], {
    cwd: root,
    stdio: 'pipe',
  });
}

beforeEach(async () => {
  env = await createTestDb();
  root = realpathSync(env.tempDir);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), '.cleo/\n.cleo-home/\ngh\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'init');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

function queries(): string[] {
  const calls = [
    ...vi.mocked(execFileSync).mock.calls,
    ...vi.mocked(execFile).mock.calls,
    ...vi.mocked(promisify(execFile)).mock.calls,
    ...vi.mocked(spawn).mock.calls,
  ];
  return calls.flatMap(([file, args]) =>
    (file === 'git' || file === 'gh') && Array.isArray(args) ? [[file, ...args].join(' ')] : [],
  );
}

function expectOnce(): void {
  const commands = queries();
  expect(commands).toContain('git worktree list --porcelain');
  expect([...new Set(commands.filter((cmd, i) => commands.indexOf(cmd) !== i))]).toEqual([]);
}

it.each(
  process.platform === 'win32' ? ['local'] : ['local', 'origin'],
)('asks each %s plan question once and refreshes on the next plan', async (mode) => {
  const { task } = await addTask(
    {
      title: 'Test query scope',
      acceptance: ['Update a.ts'],
      skipContainmentInvariant: true,
    },
    root,
    env.accessor,
  );
  if (mode === 'origin') {
    git('remote', 'add', 'origin', root);
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    writeFileSync(join(root, 'gh'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
    vi.stubEnv('PATH', prependPathEntry(root, process.env['PATH']));
  }
  writeFileSync(
    join(root, '.cleo', 'project-context.json'),
    JSON.stringify({
      primaryType: 'node',
      testing: { command: 'node -e 0' },
      lint: { command: 'node -e 0' },
    }),
  );
  git('switch', '-qc', 'task/' + task.id);
  for (const value of [1, 2]) {
    writeFileSync(join(root, 'a.ts'), 'export const a = ' + value + ';\n');
    git('add', 'a.ts');
    git('commit', '-qm', task.id + ' change ' + value);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    vi.clearAllMocks();
    const readPlan = () => planTaskDone(task.id, { projectRoot: root, cwd: root });
    // The CLI starts checkout registration in the background before dispatching the plan.
    const plan =
      mode === 'origin'
        ? await withQueryCache(async () => {
            const [, result] = await Promise.all([projectPathFingerprint(root), readPlan()]);
            return result;
          })
        : await readPlan();
    expect(plan).toMatchObject({
      success: true,
      data: { changeSet: { source: 'branch', commitSha: head } },
    });
    expect(queries().filter((q) => q.startsWith('gh pr list '))).toHaveLength(
      mode === 'origin' ? 2 : 0,
    );
    expectOnce();
  }
});

it('shares the worktree list across resume inventory and recovery', async () => {
  vi.clearAllMocks();
  const { board } = await computeFittedResumeBoard(root, {
    mbx: false,
    prs: false,
    reconcile: true,
  });
  expect(board.git.branches.some((row) => row.worktreePath === root)).toBe(true);
  expectOnce();
});

it('reuses checkout discovery across startup, planning and resume without leaking to another command', async () => {
  git('remote', 'add', 'origin', 'https://example.org/repo.git');
  vi.clearAllMocks();
  await withQueryCache(async () => {
    const fingerprint = await projectPathFingerprint(root);
    const evidence = await collectCheckoutEvidence(root);
    expect(evidence.gitRemote).toContain('example.org');
    expect(getGitRoot(root)).toBe(fingerprint.components.gitRoot);
    await computeFittedResumeBoard(root, { mbx: false, prs: false });
  });
  expectOnce();
  getGitRoot(root);
  expect(queries().filter((q) => q === 'git rev-parse --show-toplevel')).toHaveLength(2);
});

it.skipIf(process.platform === 'win32')(
  'shares repeated GitHub queries but keeps task and PATH changes distinct',
  async () => {
    writeFileSync(join(root, 'gh'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
    vi.stubEnv('PATH', root);
    vi.clearAllMocks();
    await withQueryCache(async () => {
      for (const taskId of ['T1', 'T1', 'T2']) {
        expect(await defaultListMergedPrs(taskId, root)).toEqual({ ok: true, prs: [] });
      }
      const gh = queries().filter((q) => q.startsWith('gh '));
      expect(gh.filter((q) => q === 'gh --version')).toHaveLength(1);
      expect(new Set(gh).size).toBe(5);
      expect(gh).toHaveLength(5);
      vi.stubEnv('PATH', join(root, 'missing'));
      expect(isGhCliAvailable()).toBe(false);
      expect(isGhCliAvailable()).toBe(false);
      expect(queries().filter((q) => q === 'gh --version')).toHaveLength(2);
    });
  },
);

it('invalidates negative answers on a git write, and retries failed spawns', async () => {
  await withQueryCache(async () => {
    expect(resolveOriginDefault(root)).toBeNull();
    execGitSync(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root });
    expect(resolveOriginDefault(root)).toBe('origin/main');
    vi.clearAllMocks();
    for (let i = 0; i < 2; ++i) {
      expect(() => getGitRoot(join(root, 'missing'))).toThrow();
    }
    expect(queries()).toHaveLength(2);
  });
});

it('shares in-flight tree fingerprints across nested plans', async () => {
  vi.clearAllMocks();
  await withQueryCache(async () => {
    const trees = await Promise.all([
      captureTreeHash(root),
      withQueryCache(() => captureTreeHash(root)),
    ]);
    expect(trees[0]).toBeTruthy();
    expect(trees[1]).toBe(trees[0]);
    expect(queries().filter((q) => q === 'git rev-parse --absolute-git-dir')).toHaveLength(1);
  });
});

it('keeps an inherited repository pointer separate from checkout discovery', async () => {
  await withQueryCache(async () => {
    expect(getGitRoot(root)).toBe(root);
    vi.stubEnv('GIT_DIR', join(root, 'missing'));
    expect(() => getGitRoot(root)).toThrow();
  });
});

it('T15802: batches work-tree layout and default-branch ref probes and refreshes after ref changes', async () => {
  git('remote', 'add', 'origin', root);
  git('update-ref', 'refs/remotes/origin/main', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  vi.clearAllMocks();

  await withQueryCache(async () => {
    expect(isGitWorkTree(root)).toBe(true);
    expect(gitToplevel(root)).toBe(root);
    expect(gitCommonDir(root)).toBe(join(root, '.git'));
    expect(gitDefaultBranchRefs(root)).toEqual(['origin/main', 'main']);
    expect(resolveDefaultBranch(root)).toMatchObject({ kind: 'origin', ref: 'origin/main' });
    expect(resolveDefaultBranchRef(root)).toMatchObject({ mode: 'origin', ref: 'origin/main' });

    const cmds = queries();
    expect(cmds.length).toBeLessThanOrEqual(3);
    expect(
      cmds.some((c) => c.includes('--is-inside-work-tree --show-toplevel --git-common-dir')),
    ).toBe(true);
    expect(cmds.some((c) => c.endsWith('rev-parse --show-toplevel'))).toBe(false);
    expect(cmds.some((c) => c.includes('symbolic-ref --quiet refs/remotes/origin/HEAD'))).toBe(
      false,
    );

    // Linked worktree resolves its own toplevel and the shared common dir in one batched probe.
    const wt = join(root, '..', `wt-${Date.now()}`);
    execGitSync(['worktree', 'add', '-q', '-b', 'feat-t15802', wt], { cwd: root });
    try {
      const realWt = realpathSync(wt);
      vi.clearAllMocks();
      expect(isGitWorkTree(realWt)).toBe(true);
      expect(gitToplevel(realWt)).toBe(realWt);
      expect(gitCommonDir(realWt)).toBe(join(root, '.git'));
      expect(queries()).toHaveLength(1);
    } finally {
      execGitSync(['worktree', 'remove', '--force', wt], { cwd: root });
    }

    // Ref mutation invalidates cached default-branch discovery immediately.
    execGitSync(['update-ref', 'refs/remotes/origin/develop', 'HEAD'], { cwd: root });
    execGitSync(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], {
      cwd: root,
    });
    expect(resolveDefaultBranchRef(root)).toMatchObject({ mode: 'origin', ref: 'origin/develop' });
    expect(gitDefaultBranchRefs(root)).toEqual(['origin/develop']);
  });
});
