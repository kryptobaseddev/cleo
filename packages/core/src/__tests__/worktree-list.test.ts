/**
 * Integration test for the structured `worktree list` primitive (T9546 AC5).
 *
 * Unlike `packages/core/src/worktree/__tests__/list.test.ts` (which mocks
 * `execFileSync` to drive every classifier branch), this suite spins up a
 * real on-disk git repository plus real `git worktree add` calls so the
 * end-to-end envelope shape is validated against actual git output.
 *
 * Coverage matrix:
 *  - AC1: structured JSON returned for all CLEO-managed worktrees
 *  - AC2: worktrees rooted under the canonical `<cleoHome>/worktrees/...`
 *         path bubble up correctly (covered by the spawned-style worktree)
 *  - AC3: sentinel `.cleo/worktrees.json` entries are unioned into the listing
 *  - AC4: every entry exposes
 *         `{ taskId, path, branch, source, createdAt, lockState }`
 *
 * @task T9546
 * @epic T10192
 * @saga T10176
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listWorktrees } from '../worktree/list.js';
import { type SentinelWorktreeEntry, writeSentinelIndex } from '../worktree/sentinel-index.js';

interface Fixture {
  /** Absolute path to the project root inside a fresh tmp dir. */
  projectRoot: string;
  /** Absolute path to a sibling directory used as the "<cleoHome>/worktrees" parent. */
  worktreesRoot: string;
  /** Cleanup callback — removes tmp dirs. */
  cleanup: () => void;
}

/**
 * Build a fresh on-disk repo with one commit on `main`, plus a sibling
 * `worktrees/` directory that holds the linked worktrees this test creates.
 *
 * We do NOT depend on `spawnWorktree` here so the integration test exercises
 * `listWorktrees` directly without coupling to the broader worktree-napi
 * pipeline. Real `git worktree add` calls are issued from each test body.
 */
function makeFixture(): Fixture {
  // macOS resolves `/var/folders/...` (the OS tmpdir) through a symlink to
  // `/private/var/folders/...`. Git porcelain emits the realpath, so we
  // canonicalise the tmp root here to keep path comparisons portable across
  // macOS + Linux runners.
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-worktree-list-it-')));
  const projectRoot = join(tmp, 'project');
  const worktreesRoot = join(tmp, 'worktrees');
  mkdirSync(worktreesRoot, { recursive: true });

  execFileSync('git', ['init', '-b', 'main', projectRoot], { stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: projectRoot,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.name', 'Test'], {
    cwd: projectRoot,
    stdio: 'pipe',
  });
  writeFileSync(join(projectRoot, 'README.md'), '# fixture\n');
  execFileSync('git', ['add', 'README.md'], { cwd: projectRoot, stdio: 'pipe' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], {
    cwd: projectRoot,
    stdio: 'pipe',
  });

  return {
    projectRoot,
    worktreesRoot,
    cleanup() {
      try {
        // `git worktree remove` would be cleaner but tests may legitimately
        // leave administrative state behind; rm -rf is safe inside tmpdir.
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}

/**
 * Create a linked git worktree on a fresh branch and return its absolute path.
 *
 * Mirrors `git worktree add -b task/<taskId> <root>/<taskId> main` — the same
 * shape `cleo orchestrate spawn` produces, minus the XDG location override.
 */
function addLinkedWorktree(fixture: Fixture, taskId: string): string {
  const path = join(fixture.worktreesRoot, taskId);
  execFileSync('git', ['worktree', 'add', '-b', `task/${taskId}`, path, 'main'], {
    cwd: fixture.projectRoot,
    stdio: 'pipe',
  });
  return path;
}

describe('listWorktrees — integration (T9546 AC1-AC5)', () => {
  let fixture: Fixture | undefined;

  beforeEach(() => {
    fixture = makeFixture();
  });

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  });

  it('returns a structured envelope with one entry per worktree (AC1)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    addLinkedWorktree(fixture, 'T9546-it-a');
    addLinkedWorktree(fixture, 'T9546-it-b');

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    // Primary + 2 linked = 3 total.
    expect(result.data.worktrees).toHaveLength(3);

    const paths = result.data.worktrees.map((w) => w.path).sort();
    expect(paths).toContain(join(fixture.worktreesRoot, 'T9546-it-a'));
    expect(paths).toContain(join(fixture.worktreesRoot, 'T9546-it-b'));
    expect(paths).toContain(fixture.projectRoot);
  });

  it('every entry exposes taskId, path, branch, source, createdAt, lockState (AC4)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    addLinkedWorktree(fixture, 'T9546-shape');

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    // Inspect the linked worktree specifically — it has a deterministic
    // taskId derived from the branch name.
    const linked = result.data.worktrees.find((w) => w.path.endsWith('T9546-shape'));
    expect(linked).toBeDefined();
    if (!linked) throw new Error('expected linked worktree in listing');

    expect(typeof linked.path).toBe('string');
    expect(typeof linked.branch).toBe('string');
    expect(linked.branch).toBe('task/T9546-shape');
    // T14165: list and adopt share one branch rule, which accepts the
    // `task/T####-<slug>` convention, so the slug no longer hides the task.
    expect(linked.taskId).toBe('T9546');
    expect(linked.source).toBe('manual');
    expect(typeof linked.createdAt).toBe('string');
    expect(() => new Date(linked.createdAt).toISOString()).not.toThrow();
    expect(linked.lockState).toBe('unlocked');
    expect(linked.isLocked).toBe(false);
  });

  it('extracts taskId from the canonical `task/T####` branch convention (AC4)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    // Numeric-only taskId so the `^task\/(T\d+)$` regex matches.
    addLinkedWorktree(fixture, 'T1234');

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    const linked = result.data.worktrees.find((w) => w.path.endsWith('T1234'));
    expect(linked).toBeDefined();
    expect(linked?.taskId).toBe('T1234');
    expect(linked?.branch).toBe('task/T1234');
    expect(linked?.source).toBe('manual');
  });

  it('unions sentinel-index entries with claude-agent source (AC3)', async () => {
    if (!fixture) throw new Error('fixture not initialised');

    // Write a sentinel index entry whose path is NOT a real worktree — the
    // integration test covers the "registered externally" code path where
    // the sentinel index is the only place CLEO knows about the worktree.
    const sentinelPath = join(fixture.worktreesRoot, 'claude-session-abc');
    mkdirSync(sentinelPath, { recursive: true });
    const sentinel: SentinelWorktreeEntry = {
      path: sentinelPath,
      branch: 'feat/T9546-claude-agent',
      taskId: 'T9546',
      source: 'claude-agent',
      adoptedAt: '2026-05-22T12:34:56.000Z',
      adoptedBy: 'claude-agent-test',
    };
    writeSentinelIndex(fixture.projectRoot, [sentinel]);

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    const adopted = result.data.worktrees.find((w) => w.path === sentinelPath);
    expect(adopted).toBeDefined();
    if (!adopted) throw new Error('expected sentinel-only entry in listing');
    expect(adopted.source).toBe('claude-agent');
    expect(adopted.branch).toBe('feat/T9546-claude-agent');
    expect(adopted.taskId).toBe('T9546');
    // createdAt MUST fall back to the sentinel's adoptedAt timestamp for
    // sentinel-only entries (AC4 — createdAt derivation).
    expect(adopted.createdAt).toBe('2026-05-22T12:34:56.000Z');
    expect(adopted.lockState).toBe('unlocked');
  });

  it('labels a worktree CLEO has no create record for as source=manual (AC4, T16296)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    addLinkedWorktree(fixture, 'T5555');

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    const linked = result.data.worktrees.find((w) => w.path.endsWith('T5555'));
    expect(linked?.source).toBe('manual');
  });

  it('createdAt is derived from .git/worktrees/<name>/HEAD mtime for linked worktrees (AC4)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    addLinkedWorktree(fixture, 'T9999');

    // Touch the admin HEAD file backwards in time so we can assert the
    // listing reads from THAT file (not from the worktree dir mtime).
    const adminHead = join(fixture.projectRoot, '.git', 'worktrees', 'T9999', 'HEAD');
    const targetMs = Date.UTC(2024, 0, 15, 10, 30, 0); // 2024-01-15T10:30:00Z
    utimesSync(adminHead, targetMs / 1000, targetMs / 1000);

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    const linked = result.data.worktrees.find((w) => w.path.endsWith('T9999'));
    expect(linked).toBeDefined();
    expect(linked?.createdAt).toBe(new Date(targetMs).toISOString());
  });

  it('reports locked worktrees with lockState=locked (AC4)', async () => {
    if (!fixture) throw new Error('fixture not initialised');
    const lockedPath = addLinkedWorktree(fixture, 'T9546-locked');
    execFileSync('git', ['worktree', 'lock', lockedPath], {
      cwd: fixture.projectRoot,
      stdio: 'pipe',
    });

    const result = await listWorktrees({ projectRoot: fixture.projectRoot });
    if (!result.success) throw new Error('expected success');

    const locked = result.data.worktrees.find((w) => w.path === lockedPath);
    expect(locked).toBeDefined();
    expect(locked?.lockState).toBe('locked');
    expect(locked?.isLocked).toBe(true);
    // T14274: a git lock is an annotation; with no stored task and fresh, it is active.
    expect(locked?.statusCategory).toBe('active');
  });

  describe('who made each worktree (T16296)', () => {
    const logPath = (root: string): string =>
      join(root, '.cleo', 'audit', 'worktree-lifecycle.jsonl');
    const rows = (root: string): Array<Record<string, unknown>> =>
      readFileSync(logPath(root), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const append = (root: string, row: Record<string, unknown>): void => {
      mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
      appendFileSync(logPath(root), `${JSON.stringify(row)}\n`);
    };
    const listed = async (root: string, path: string) => {
      const result = await listWorktrees({ projectRoot: root, recordUnseen: true });
      if (!result.success) throw new Error('expected success');
      return result.data.worktrees.find((w) => w.path === path);
    };

    it('flags a hand-made worktree nothing recorded, and records it once', async () => {
      if (!fixture) throw new Error('fixture not initialised');
      const root = fixture.projectRoot;
      mkdirSync(join(root, '.cleo'));
      const path = addLinkedWorktree(fixture, 'T7001');
      await listWorktrees({ projectRoot: root }); // a preview, prune or census read
      expect(existsSync(logPath(root))).toBe(false);

      const first = await listed(root, path);
      expect(first?.unexplained).toEqual(['maker-unknown']);
      expect(first?.record).toMatchObject({ via: 'discover', actor: null });
      expect((await listed(root, root))?.unexplained).toBeUndefined(); // the primary checkout

      await listed(root, path);
      expect(rows(root)).toEqual([
        expect.objectContaining({
          action: 'discover',
          actor: 'unknown',
          target: path,
          branch: 'task/T7001',
          taskId: 'T7001',
          reason: 'first-seen',
        }),
      ]);
      // Being seen is not being provisioned: completion must not merge it (T14053).
      const { isCleoProvisionedWorktree } = await import('@cleocode/worktree');
      expect(isCleoProvisionedWorktree(root, 'T7001', path)).toBe(false);
    });

    it('explains a worktree from its row, but not from one about an earlier checkout there', async () => {
      if (!fixture) throw new Error('fixture not initialised');
      const root = fixture.projectRoot;
      const made = addLinkedWorktree(fixture, 'T7002');
      const reused = addLinkedWorktree(fixture, 'T7003');
      const row = { action: 'create', actor: 'ann', success: true };
      append(root, { ...row, timestamp: new Date().toISOString(), target: made });
      append(root, { ...row, timestamp: '2020-01-01T00:00:00.000Z', target: reused });

      const explained = await listed(root, made);
      expect(explained?.source).toBe('cleo-spawn');
      expect(explained?.record).toMatchObject({ via: 'create', actor: 'ann' });
      expect(explained?.unexplained).toBeUndefined();
      const stale = await listed(root, reused);
      expect(stale?.source).toBe('manual');
      expect(stale?.unexplained).toEqual(['maker-unknown']);
    });

    it('names the maker of the branch apart: a later worktree on it has an unknown maker', async () => {
      if (!fixture) throw new Error('fixture not initialised');
      const root = fixture.projectRoot;
      const path = addLinkedWorktree(fixture, 'T7008');
      for (const [key, value] of [
        ['cleoAgent', 'ann'],
        ['cleoSession', 'ses_a'],
      ])
        execFileSync('git', ['config', `branch.task/T7008.${key}`, value as string], { cwd: root });

      const { listUnexplainedWorktrees } = await import('../worktree/unexplained.js');
      const [row] = (await listUnexplainedWorktrees(root)).worktrees;
      expect(row).toMatchObject({
        path,
        record: { via: 'discover', actor: null },
        unexplained: ['maker-unknown'],
        branchMaker: { agent: 'ann', sessionId: 'ses_a' },
      });
      expect(row?.record?.sessionId).toBeUndefined();
      expect(rows(root)[0]).not.toHaveProperty('sessionId');
    });

    it('--unexplained lists only worktrees and branches with no known maker or task', async () => {
      if (!fixture) throw new Error('fixture not initialised');
      const root = fixture.projectRoot;
      const git = (...args: string[]): void => {
        execFileSync('git', args, { cwd: root, stdio: 'pipe' });
      };
      const unknown = addLinkedWorktree(fixture, 'T7004');
      const known = addLinkedWorktree(fixture, 'T7005');
      append(root, {
        action: 'discover',
        actor: 'unknown',
        conversation: 'codex:abc',
        timestamp: new Date().toISOString(),
        target: known,
        success: true,
      });
      git('branch', 'task/T7006');
      git('branch', 'scratch');
      git('branch', 'task/T7007');
      git('config', 'branch.task/T7007.cleoAgent', 'ann');
      git('branch', 'release/v1');

      const { listUnexplainedWorktrees } = await import('../worktree/unexplained.js');
      const result = await listUnexplainedWorktrees(root);
      expect(result.worktrees.map((w) => [w.path, w.unexplained])).toEqual([
        [unknown, ['maker-unknown']],
      ]);
      expect(result.branches.map((b) => [b.branch, b.unexplained])).toEqual([
        ['scratch', ['maker-unknown', 'no-task']],
        ['task/T7006', ['maker-unknown']],
      ]);
      expect(result.checked).toEqual({ worktrees: 2, branches: 3 });
    });
  });
});
