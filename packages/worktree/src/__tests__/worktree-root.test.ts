/** ~/Worktrees.noindex/<project>/ root (T14803, supersedes the D009 root). */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeProjectHash,
  findNoindexWorktreeRootForHash,
  resolveTaskWorktreePath,
  resolveWorktreeRootForHash,
  resolveWorktreeRootsForHash,
} from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureProjectWorktreeRoot,
  excludeFromIndexing,
  isMacosTempFolder,
} from '../worktree-root.js';

describe('ensureProjectWorktreeRoot (T14803)', () => {
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cleo-noindex-'));
    saved = process.env['CLEO_HOME'];
    process.env['CLEO_HOME'] = home;
    delete process.env['CLEO_WORKTREE_BASE'];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['CLEO_HOME'];
    else process.env['CLEO_HOME'] = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it('creates Worktrees.noindex/<project>/ with its marker, Spotlight markers and a Time Machine exclusion on macOS', () => {
    const calls: string[][] = [];
    const project = join(home, 'repos', 'my-app');
    mkdirSync(project, { recursive: true });
    const out = ensureProjectWorktreeRoot(project, {
      platform: 'darwin',
      tmutil: (a) => (calls.push(a), 0),
    });
    expect(out.root).toBe(join(home, 'Worktrees.noindex', 'my-app'));
    expect(out.created).toBe(true);
    expect(
      JSON.parse(readFileSync(join(out.root, '.cleo-project.json'), 'utf-8')).projectHash,
    ).toBe(computeProjectHash(project));
    expect(existsSync(join(out.root, '.metadata_never_index'))).toBe(true);
    expect(existsSync(join(home, 'Worktrees.noindex', '.metadata_never_index'))).toBe(true);
    expect(calls).toEqual([
      ['addexclusion', join(home, 'Worktrees.noindex')],
      ['addexclusion', out.root],
    ]);
    // Idempotent.
    expect(
      ensureProjectWorktreeRoot(project, { platform: 'darwin', tmutil: () => 0 }).created,
    ).toBe(false);
  });

  it('fails open when tmutil fails or is missing, and skips it off macOS', () => {
    expect(
      excludeFromIndexing(home, { platform: 'darwin', tmutil: () => null }).timeMachine,
    ).toMatch(/failed/);
    expect(
      excludeFromIndexing(home, {
        platform: 'darwin',
        tmutil: () => {
          throw new Error('boom');
        },
      }).timeMachine,
    ).toMatch(/boom/);
    expect(excludeFromIndexing(home, { platform: 'linux', tmutil: () => 0 }).timeMachine).toBe(
      'skipped',
    );
  });

  it('runs no tmutil for a folder in a macOS temp folder (T16445)', () => {
    for (const path of [
      '/private/var/folders/a/T/x',
      '/var/folders/a/T/x',
      '/tmp/x',
      '/private/tmp/x',
    ])
      expect(isMacosTempFolder(path), path).toBe(true);
    for (const path of ['/Users/me/Worktrees.noindex', '/Users/me/tmp/x', '/Volumes/a/tmp/x'])
      expect(isMacosTempFolder(path), path).toBe(false);
    const calls: string[][] = [];
    const out = excludeFromIndexing(home, {
      platform: 'darwin',
      tmutil: (a) => (calls.push(a), 0),
      throwaway: () => true,
    });
    expect(calls).toEqual([]);
    expect(out).toEqual({ path: home, spotlightMarker: true, timeMachine: 'skipped' });
  });

  it('a second project with the same folder name gets <name>-<hash8>', () => {
    const a = join(home, 'a', 'app');
    const b = join(home, 'b', 'app');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const deps = { platform: 'linux' as const, tmutil: () => 0 };
    const ra = ensureProjectWorktreeRoot(a, deps).root;
    const rb = ensureProjectWorktreeRoot(b, deps).root;
    expect(ra).toBe(join(home, 'Worktrees.noindex', 'app'));
    expect(rb).toBe(join(home, 'Worktrees.noindex', 'app-' + computeProjectHash(b).slice(0, 8)));
    expect(findNoindexWorktreeRootForHash(computeProjectHash(b))).toBe(rb);
  });

  it('roots resolve to the new root once created; legacy worktrees stay readable and nothing moves', () => {
    const project = join(home, 'repos', 'svc');
    mkdirSync(project, { recursive: true });
    const hash = computeProjectHash(project);
    const legacy = join(home, 'worktrees', hash);
    // Before: the legacy root.
    expect(resolveWorktreeRootForHash(hash)).toBe(legacy);
    mkdirSync(join(legacy, 'T1'), { recursive: true });
    const root = ensureProjectWorktreeRoot(project, { platform: 'linux', tmutil: () => 0 }).root;
    expect(resolveWorktreeRootForHash(hash)).toBe(root);
    expect(resolveWorktreeRootsForHash(hash)).toEqual([root, legacy]);
    // An existing legacy worktree keeps resolving where it is; a new task goes to the new root.
    expect(resolveTaskWorktreePath(hash, 'T1')).toBe(join(legacy, 'T1'));
    expect(resolveTaskWorktreePath(hash, 'T2')).toBe(join(root, 'T2'));
    expect(existsSync(join(legacy, 'T1'))).toBe(true);
  });
});
