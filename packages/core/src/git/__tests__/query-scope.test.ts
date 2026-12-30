/** Count actual git and gh children of a plan or resume, including async probes (T15078). */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  execGitSync,
  execQuerySync,
  forgetGhAnswers,
  prependPathEntry,
  withQueryCache,
} from '@cleocode/paths';
import { getGitRoot } from '@cleocode/worktree';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectCheckoutEvidence, projectPathFingerprint } from '../../nexus/identity.js';
import { isGhCliAvailable } from '../../release/github-pr.js';
import { resolvePrEvidenceAtom } from '../../release/pr-evidence.js';
import { computeFittedResumeBoard } from '../../sessions/resume-board.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { addTask } from '../../tasks/add.js';
import { defaultListMergedPrs } from '../../tasks/change-set.js';
import { planTaskDone } from '../../tasks/done-plan.js';
import { captureTreeHash } from '../../tasks/tool-cache.js';
import { resolveOriginDefault } from '../base-ref.js';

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

it.skipIf(process.platform === 'win32')(
  'only: gh shares GitHub answers, reads git afresh and asks a failed question again (T16533)',
  async () => {
    const head = () => execGitSync(['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf-8' });
    const ask = () => execQuerySync('gh', ['repo', 'view'], { cwd: root, encoding: 'utf-8' });
    vi.stubEnv('PATH', prependPathEntry(root, process.env['PATH']));
    writeFileSync(join(root, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await withQueryCache(
      async () => {
        expect(ask).toThrow();
        writeFileSync(join(root, 'gh'), '#!/bin/sh\necho ok\n');
        const before = head();
        vi.clearAllMocks();
        expect(ask()).toBe('ok\n');
        git('commit', '--allow-empty', '-qm', 'next');
        execGitSync(['update-ref', 'refs/heads/other', 'HEAD'], { cwd: root });
        expect(head()).not.toBe(before);
        expect(await withQueryCache(async () => ask())).toBe('ok\n');
        expect(queries().filter((q) => q === 'gh repo view')).toHaveLength(1);
      },
      { only: 'gh' },
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'only: gh shares an answer for two minutes, asks once more on request, and keeps nothing after (T16533)',
  async () => {
    const ask = () => execQuerySync('gh', ['api', 'runs/abc'], { cwd: root, encoding: 'utf-8' });
    const answer = (status: string) =>
      writeFileSync(join(root, 'gh'), `#!/bin/sh\necho '{"status":"${status}"}'\n`, {
        mode: 0o755,
      });
    const count = () => queries().filter((q) => q === 'gh api runs/abc').length;
    vi.stubEnv('PATH', prependPathEntry(root, process.env['PATH']));
    await withQueryCache(
      async () => {
        vi.clearAllMocks();
        answer('in_progress');
        ask();
        answer('completed');
        expect(ask()).toContain('in_progress');
        expect(count()).toBe(1);
        forgetGhAnswers('abc');
        expect(ask()).toContain('completed');
        forgetGhAnswers('abc');
        ask();
        expect(count()).toBe(2);
        // Two minutes on, the answer may have changed.
        const now = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 119_000);
        ask();
        expect(count()).toBe(2);
        clock.mockReturnValue(now + 121_000);
        ask();
        ask();
        expect(count()).toBe(3);
        clock.mockRestore();
      },
      { only: 'gh' },
    );
    await withQueryCache(async () => ask(), { only: 'gh' });
    expect(count()).toBe(4);
  },
);

it.skipIf(process.platform === 'win32')(
  'a PR read that asks for a fresh answer gets one within a sweep, once (T16533)',
  async () => {
    const answer = (state: string) =>
      writeFileSync(
        join(root, 'gh'),
        `#!/bin/sh\necho '${JSON.stringify({
          state,
          mergedAt: null,
          mergeable: 'UNKNOWN',
          headRefOid: 'a'.repeat(40),
          mergeCommit: null,
          title: 'PR',
          body: '',
          headRefName: 'task/T1',
          files: [],
          changedFiles: 0,
          statusCheckRollup: [],
        })}'\n`,
        { mode: 0o755 },
      );
    const count = () => queries().filter((q) => q.startsWith('gh pr view 7 ')).length;
    vi.stubEnv('PATH', prependPathEntry(root, process.env['PATH']));
    await withQueryCache(
      async () => {
        const read = (bypassCache: boolean) =>
          resolvePrEvidenceAtom(7, { storeRoot: root, executionRoot: root }, { bypassCache });
        vi.clearAllMocks();
        answer('OPEN');
        expect(await read(false)).toMatchObject({ reason: expect.stringContaining("'OPEN'") });
        answer('CLOSED');
        expect(await read(false)).toMatchObject({ reason: expect.stringContaining("'OPEN'") });
        expect(count()).toBe(1);
        for (let i = 0; i < 2; i++)
          expect(await read(true)).toMatchObject({ reason: expect.stringContaining("'CLOSED'") });
        expect(count()).toBe(2);
      },
      { only: 'gh' },
    );
  },
);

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
