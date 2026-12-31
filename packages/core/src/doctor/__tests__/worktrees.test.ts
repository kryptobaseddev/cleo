/** Crash recovery inventory against real, disposable Git checkouts (T15781). */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capEnvelopeData } from '../../dispatch/mvi-projection.js';
import { discoveryEnv } from '../../git/work-tree.js';
import { renderDoctor } from '../../render/session/doctor.js';
import { computeBriefing } from '../../sessions/briefing.js';
import { createTestDb } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { auditWorktrees } from '../worktrees.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=' + devNull, ...args],
    boundedExecOptions({
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...discoveryEnv(),
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }),
  ).trim();
}

function init(root: string) {
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, '.gitignore'), '*.ignored\n.cleo*/\n');
  writeFileSync(join(root, 'tracked'), 'base\n');
  git(root, 'add', '.gitignore', 'tracked');
  git(root, 'commit', '-qm', 'base');
  git(root, 'remote', 'add', 'origin', 'https://example.invalid/no-network');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(root, 'branch', '--set-upstream-to=origin/main');
}

describe('cleo doctor worktrees', () => {
  let dir: string;
  let root: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'worktrees-')));
    root = join(dir, 'main');
    mkdirSync(root);
    init(root);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('includes the initial Git inventory in the caller’s deadline', async () => {
    await expect(auditWorktrees(root, { waitMs: 0 })).rejects.toThrow(
      'git worktree list unavailable',
    );
  });

  it('lists paths and only commits absent from every remote, without refreshing the index', async () => {
    const path = join(dir, 'linked checkout');
    git(root, 'worktree', 'add', '-qb', 'task/T123-fix', path);
    git(path, 'commit', '--allow-empty', '-qm', 'saved elsewhere');
    git(root, 'update-ref', 'refs/remotes/backup/saved', git(path, 'rev-parse', 'HEAD'));
    git(path, 'commit', '--allow-empty', '-qm', 'local');
    const head = git(path, 'rev-parse', 'HEAD');
    git(path, 'branch', '--set-upstream-to=origin/main');
    writeFileSync(join(path, 'tracked'), 'unsaved');
    writeFileSync(join(path, 'staged'), 'staged');
    git(path, 'add', 'staged');
    mkdirSync(join(path, 'new'));
    writeFileSync(join(path, 'new', 'a file'), 'new');
    writeFileSync(join(path, 'new', 'b.ignored'), 'ignored');
    const index = join(git(path, 'rev-parse', '--absolute-git-dir'), 'index');
    const before = readFileSync(index);
    const report = await auditWorktrees(root);
    expect(report.worktrees).toContainEqual(
      expect.objectContaining({
        path,
        taskId: 'T123',
        dirtyTracked: ['staged', 'tracked'],
        untracked: ['new/a file'],
        localOnlyCommits: [head],
        missingUpstream: false,
        mergeInProgress: false,
        rebaseInProgress: false,
      }),
    );
    expect(report.summary).toMatchObject({
      total: 2,
      dirty: 1,
      untracked: 1,
      unpushed: 1,
      missingUpstream: 0,
      incomplete: 0,
    });
    const human = renderDoctor(report, false);
    for (const value of ['T123', 'staged', 'new/a file', head]) expect(human).toContain(value);
    expect(readFileSync(index)).toEqual(before);
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect((await auditWorktrees(root)).summary.missingUpstream).toBe(2);
  });

  it.each([
    'merge',
    'rebase',
  ])('finds a conflicted %s in a linked checkout and keeps its task', async (operation) => {
    const path = join(dir, 'T234');
    git(root, 'worktree', 'add', '-qb', 'topic', path);
    for (const cwd of [root, path]) {
      writeFileSync(join(cwd, 'tracked'), cwd);
      git(cwd, 'commit', '-qam', 'diverge');
    }
    const original = git(path, 'rev-parse', 'HEAD');
    expect(() => git(path, operation, 'main')).toThrow();
    const report = await auditWorktrees(root);
    expect(report.worktrees.find((tree) => tree.path === path)).toMatchObject({
      taskId: 'T234',
      branch: 'topic',
      localOnlyCommits: expect.arrayContaining([original]),
      dirtyTracked: ['tracked'],
      mergeInProgress: operation === 'merge',
      rebaseInProgress: operation === 'rebase',
      missingUpstream: true,
    });
    expect(report.summary[operation === 'merge' ? 'merging' : 'rebasing']).toBe(1);
  });

  it('reads an explicit task binding and never invokes a configured clean filter', async () => {
    git(root, 'config', 'branch.main.cleoTask', 'T456');
    git(root, 'config', 'filter.trap.clean', 'touch touched');
    writeFileSync(join(root, '.gitattributes'), 'tracked filter=trap\n');
    writeFileSync(join(root, 'tracked'), 'replacement');
    const { worktrees } = await auditWorktrees(root);
    expect(worktrees[0]).toMatchObject({
      taskId: 'T456',
      dirtyTracked: ['tracked'],
      untracked: ['.gitattributes'],
    });
    expect(existsSync(join(root, 'touched'))).toBe(false);
  });

  it('reports inaccessible checkouts as incomplete, never clean', async () => {
    const path = join(dir, 'T345');
    git(root, 'worktree', 'add', '--detach', path);
    rmSync(path, { recursive: true, force: true });
    const report = await auditWorktrees(root);
    expect(report.summary.incomplete).toBe(1);
    expect(report.worktrees.find((tree) => tree.taskId === 'T345')?.dirtyTracked).toBeNull();
  });

  it('completes all 300 registered checkouts within 30 seconds', async () => {
    for (let i = 1; i < 300; i++)
      git(root, 'worktree', 'add', '-qb', 'task/T' + i, join(dir, 'T' + i));
    const start = performance.now();
    const report = await auditWorktrees(root);
    const elapsed = performance.now() - start;
    process.stderr.write(`300 checkouts scanned in ${Math.round(elapsed)} ms\n`);
    expect(report.worktrees).toHaveLength(300);
    expect(report.summary).toMatchObject({ total: 300, missingUpstream: 299, incomplete: 0 });
    expect(elapsed).toBeLessThan(30_000);
  }, 120_000);
});

it('reports the first briefing after a reboot with an unfinished session, then a new crash', async () => {
  const env = await createTestDb();
  try {
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('XDG_STATE_HOME', join(env.tempDir, '.cleo-state'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    init(env.tempDir);
    writeFileSync(join(env.tempDir, 'tracked'), 'recover me');
    const brief = () => computeBriefing(env.tempDir, { scope: 'global' });
    expect((await brief()).worktreeRecovery).toBeUndefined();
    const startedAt = '2001-01-01T00:00:00.000Z';
    await env.accessor.upsertSingleSession({
      id: 'ses_crash',
      status: 'active',
      name: 'lost',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt,
      lastActivity: startedAt,
    });
    const first = await brief();
    expect(first.worktreeRecovery).toMatchObject({
      total: 1,
      dirty: 1,
      command: 'cleo doctor worktrees',
    });
    expect(first.warnings?.join(' ')).toContain('cleo doctor worktrees');
    const capped = capEnvelopeData(
      { ...first, large: 'x'.repeat(20_000) },
      { fullView: 'cleo briefing --full' },
    );
    expect(capped.data).toMatchObject({ worktreeRecovery: first.worktreeRecovery });
    expect((await brief()).worktreeRecovery).toBeUndefined();
    await env.accessor.appendLog({
      action: 'session_crash_resumed',
      taskId: 'system',
      actor: 'ses_crash',
      sessionId: 'ses_crash',
      timestamp: new Date().toISOString(),
    });
    expect((await brief()).worktreeRecovery?.dirty).toBe(1);
    const now = new Date().toISOString();
    await env.accessor.upsertSingleSession({
      id: 'ses_gone',
      status: 'active',
      name: 'disconnected',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: now,
      lastActivity: now,
    });
    expect((await brief()).worktreeRecovery).toBeUndefined();
    await bindTerminalToSession('ses_gone', env.tempDir, [
      { key: 'harness:codex:90000001@Thu Jan 1 00:00:00 1970', source: 'process', kind: 'harness' },
    ]);
    expect((await brief()).worktreeRecovery?.dirty).toBe(1);
    expect((await brief()).worktreeRecovery).toBeUndefined();
    // T16277: closed just now, but ended when its killed end was given the note.
    const orphan = {
      reason: 'harness-gone',
      closedAt: new Date(Date.now() + 1000).toISOString(),
      claims: [],
      signature: {},
    };
    await env.accessor.upsertSingleSession({
      id: 'ses_noted',
      status: 'ended',
      name: 'noted',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt,
      endedAt: startedAt,
      handoffJson: JSON.stringify({ note: 'kept', orphan }),
    });
    expect((await brief()).worktreeRecovery?.dirty).toBe(1);
  } finally {
    await env.cleanup();
    vi.unstubAllEnvs();
  }
});
