/**
 * The one worktree disposal engine (T13924): removal only with proof that
 * nothing is lost, every failed probe counts as not safe, and `force`
 * archives (ref + patch + receipt) before it removes.
 *
 * Real git: a project repository with a bare `origin`, and linked worktrees
 * under a sandboxed CLEO_HOME.
 *
 * @task T13924
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKER_MCP_CLAUDE_IGNORE,
  WORKER_MCP_CODEX_IGNORE,
  WORKER_MCP_CODEX_MARKER,
  WORKTREE_AUTO_REMOVED_FILE,
  workerMcpClaudeSettings,
} from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeProjectHash, resolveWorktreeRootForHash } from '../paths.js';
import { destroyWorktree } from '../worktree-destroy.js';
import {
  declaredOutputPaths,
  disposeWorktree,
  readWorktreeProofReads,
  refuseOutputPath,
  unpreservedCommits,
} from '../worktree-dispose.js';
import {
  configureWorktreePnpmStore,
  pnpmProvisioningProbe,
  readPnpmStoreProvisioning,
} from '../worktree-pnpm.js';
import { pruneWorktrees } from '../worktree-prune.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

const prevCleoHome = process.env['CLEO_HOME'];
let base: string;
let repo: string;
let wtRoot: string;

/** A linked worktree for `taskId` on `task/<taskId>`, at main's commit. */
function worktree(taskId: string): string {
  const path = join(wtRoot, taskId);
  git(repo, 'worktree', 'add', '-q', '-b', `task/${taskId}`, path);
  return path;
}

/** Commit `file` on the worktree's own branch. */
function commitIn(path: string, file: string, body: string): void {
  writeFileSync(join(path, file), body);
  git(path, 'add', file);
  git(path, 'commit', '-q', '-m', `add ${file}`);
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dispose-engine-')));
  process.env['CLEO_HOME'] = base;
  const origin = join(base, 'origin.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'config', 'user.email', 't@e.x');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env\ndist\n');
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  wtRoot = resolveWorktreeRootForHash(computeProjectHash(repo));
  mkdirSync(wtRoot, { recursive: true });
});

afterEach(() => {
  if (prevCleoHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = prevCleoHome;
  rmSync(base, { recursive: true, force: true });
});

describe('worktrees CLEO removes by itself (T16412)', () => {
  const rows = () => {
    const log = join(repo, WORKTREE_AUTO_REMOVED_FILE);
    return existsSync(log)
      ? readFileSync(log, 'utf-8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  };

  it('are recorded with task, path, branch, head and reason; a requested removal is not', async () => {
    mkdirSync(join(repo, '.cleo'));
    const asked = worktree('T80');
    expect((await destroyWorktree(repo, { taskId: 'T80' })).worktreeRemoved).toBe(true);
    expect(existsSync(asked)).toBe(false);
    expect(rows()).toEqual([]);

    const path = worktree('T81');
    const head = git(path, 'rev-parse', 'HEAD');
    disposeWorktree({ worktreePath: path, taskId: 'T81', reason: 'census', dryRun: true });
    expect(rows()).toEqual([]);
    expect(disposeWorktree({ worktreePath: path, taskId: 'T81', reason: 'census' }).removed).toBe(
      true,
    );
    expect(rows()).toEqual([
      { at: expect.any(String), taskId: 'T81', path, branch: 'task/T81', head, reason: 'census' },
    ]);
  });

  it('leave no file in a repository without a CLEO store', () => {
    const path = worktree('T82');
    expect(disposeWorktree({ worktreePath: path, taskId: null, reason: 'gc' }).removed).toBe(true);
    expect(existsSync(join(repo, '.cleo'))).toBe(false);
  });
});

describe('worktree.holdRemoval (T16296)', () => {
  const setConfig = (body: string): void => {
    mkdirSync(join(repo, '.cleo'), { recursive: true });
    writeFileSync(join(repo, '.cleo', 'config.json'), body);
  };
  const held = JSON.stringify({ worktree: { holdRemoval: true } });

  it('keeps a proven-safe worktree from every automatic removal, forced ones included', () => {
    const wt = worktree('T70');
    setConfig(held);
    for (const force of [false, true]) {
      const r = disposeWorktree({ worktreePath: wt, taskId: 'T70', reason: 'census', force });
      expect(r.removed).toBe(false);
      expect(r.keptReason).toContain('worktree.holdRemoval is on');
    }
    const pruned = pruneWorktrees({ projectRoot: repo, preserveTaskIds: new Set(['T1']) });
    expect(pruned.removed).toBe(0);
    expect(existsSync(wt)).toBe(true);
    // A preview still says what would go.
    const preview = disposeWorktree({ worktreePath: wt, taskId: 'T70', reason: 'x', dryRun: true });
    expect(preview.keptReason).toBeUndefined();
  });

  it('is read from the main checkout when the caller passes a linked worktree as project root', () => {
    const wt = worktree('T71');
    setConfig(held);
    const r = disposeWorktree({
      worktreePath: wt,
      projectRoot: worktree('T72'),
      taskId: 'T71',
      reason: 'done',
    });
    expect(r.keptReason).toContain('worktree.holdRemoval is on');
  });

  it('a config that cannot be read holds; false does not', () => {
    const wt = worktree('T73');
    setConfig('{');
    const dispose = () => disposeWorktree({ worktreePath: wt, taskId: 'T73', reason: 'census' });
    expect(dispose().keptReason).toContain('could not be read');
    setConfig(JSON.stringify({ worktree: { holdRemoval: false } }));
    expect(dispose().removed).toBe(true);
  });

  it('does not stop a requested destroy', async () => {
    const wt = worktree('T74');
    setConfig(held);
    expect((await destroyWorktree(repo, { taskId: 'T74' })).worktreeRemoved).toBe(true);
    expect(existsSync(wt)).toBe(false);
  });
});

describe('disposeWorktree proof (T13924)', () => {
  it('a report-only proof leaves the Git index unchanged when file metadata changes', () => {
    const wt = worktree('T20');
    const tracked = join(wt, 'a.ts');
    const stat = statSync(tracked);
    utimesSync(tracked, stat.atime, new Date(stat.mtimeMs - 60_000));
    const index = git(wt, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const before = readFileSync(index);
    const result = disposeWorktree({
      worktreePath: wt,
      taskId: 'T20',
      reason: 'test',
      dryRun: true,
    });
    expect(result).toEqual({ worktreePath: wt, removed: false });
    expect(readFileSync(index)).toEqual(before);
    expect(existsSync(wt)).toBe(true);
  });

  it('removes a clean worktree whose commits are on another branch, node_modules and all', () => {
    const wt = worktree('T1');
    mkdirSync(join(wt, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(wt, 'node_modules', 'dep', 'i.js'), 'x\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T1', reason: 'test' });
    expect(r).toMatchObject({ removed: true });
    expect(existsSync(wt)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(wt);
  });

  it('treats an Orca worker MCP profile as regenerable by its exact bytes, whatever the root holds (T15081)', () => {
    // The main checkout has its own settings (hooks); worktrees never get a copy.
    mkdirSync(join(repo, '.claude'));
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { Stop: [] } }),
    );
    const profile = (wt: string, settings: string): string => {
      mkdirSync(join(wt, '.codex'));
      writeFileSync(join(wt, '.codex', '.gitignore'), WORKER_MCP_CODEX_IGNORE);
      writeFileSync(join(wt, '.codex', 'config.toml'), `${WORKER_MCP_CODEX_MARKER}\n`);
      mkdirSync(join(wt, '.claude'));
      writeFileSync(join(wt, '.claude', '.gitignore'), WORKER_MCP_CLAUDE_IGNORE);
      const file = join(wt, '.claude', 'settings.local.json');
      writeFileSync(file, settings);
      return file;
    };
    const wt = worktree('T18');
    profile(wt, workerMcpClaudeSettings(['mbx', 'playwright']));
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(disposeWorktree({ worktreePath: wt, taskId: 'T18', reason: 'test' })).toMatchObject({
      removed: true,
    });
    const edited = worktree('T19');
    const file = profile(
      edited,
      JSON.stringify({ allowedMcpServers: [{ serverName: 'mbx' }], permissions: { allow: [] } }),
    );
    const kept = disposeWorktree({ worktreePath: edited, taskId: 'T19', reason: 'test' });
    expect(kept.removed).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it('treats an untracked node_modules symlink as redundant, and the archive skips it', () => {
    const wt = worktree('T15');
    // A `node_modules/` ignore pattern misses a symlink: it shows as untracked.
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.env\ndist\n');
    git(repo, 'commit', '-qam', 'dir-only ignore');
    git(repo, 'push', '-q', 'origin', 'main'); // T14776: a local main alone no longer preserves a commit
    git(wt, 'merge', '-q', 'main');
    mkdirSync(join(repo, 'node_modules'));
    symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'));
    writeFileSync(join(wt, 'wip.ts'), 'wip\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T15', reason: 'test', force: true });
    expect(r.removed).toBe(true);
    expect(git(repo, 'ls-tree', '-r', '--name-only', r.archive?.archiveSha ?? '')).not.toContain(
      'node_modules',
    );
    expect(existsSync(join(repo, 'node_modules'))).toBe(true);
    // Without wip.ts it needs no archive at all.
    const clean = worktree('T16');
    symlinkSync(join(repo, 'node_modules'), join(clean, 'node_modules'));
    expect(disposeWorktree({ worktreePath: clean, taskId: 'T16', reason: 'test' })).toMatchObject({
      removed: true,
    });
  });

  it('removes a git-locked clean worktree and drops its registration', () => {
    const wt = worktree('T2');
    git(repo, 'worktree', 'lock', wt);
    expect(disposeWorktree({ worktreePath: wt, taskId: 'T2', reason: 'test' }).removed).toBe(true);
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  it.each([
    [
      'a tracked change',
      (wt: string) => writeFileSync(join(wt, 'a.ts'), 'changed\n'),
      'uncommitted',
    ],
    ['an untracked file', (wt: string) => writeFileSync(join(wt, 'new.ts'), 'x\n'), 'uncommitted'],
    [
      'an ignored file not in the main checkout',
      (wt: string) => writeFileSync(join(wt, '.env'), 'S=1\n'),
      '.env',
    ],
    [
      'a commit held by no remote and no other branch',
      (wt: string) => commitIn(wt, 'w.ts', 'w\n'),
      'commit',
    ],
  ])('keeps a worktree holding %s, untouched', (_label, change, clause) => {
    const wt = worktree('T3');
    change(wt);
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T3', reason: 'test' });
    expect(r.removed).toBe(false);
    expect(r.unpreserved).toContain(clause);
    expect(r.keptReason).toContain('not proven preserved');
    expect(r.indeterminate).toBeUndefined();
    expect(existsSync(wt)).toBe(true);
  });

  it('a commit held only by a sibling task branch is kept; local main alone does not save it while origin exists (T14776)', () => {
    const wt = worktree('T17');
    commitIn(wt, 'w.ts', 'w\n');
    git(repo, 'branch', 'task/T18', 'task/T17'); // a sibling task branch holds it too
    expect(unpreservedCommits(wt)).toContain('not pushed to a remote');
    expect(disposeWorktree({ worktreePath: wt, taskId: 'T17', reason: 'test' }).removed).toBe(
      false,
    );
    git(repo, 'merge', '-q', '--no-ff', '-m', 'local integration', 'task/T17');
    // The project has an origin, so main (never pushed) is not a safe place for the commit.
    const unsaved = unpreservedCommits(wt);
    expect(unsaved).toContain('not pushed to a remote');
    expect(unsaved).toContain('cleo worktree publish');
    expect(disposeWorktree({ worktreePath: wt, taskId: 'T17', reason: 'test' }).removed).toBe(
      false,
    );
    // The old rule stays one option away: requirePushed: false.
    expect(unpreservedCommits(wt, undefined, { requirePushed: false })).toBeNull();
    expect(
      disposeWorktree({ worktreePath: wt, taskId: 'T17', reason: 'test', requirePushed: false })
        .removed,
    ).toBe(true);
  });

  it('a project with no remote still preserves a commit integrated into local main (T14776 AC4)', () => {
    const solo = join(base, 'solo');
    mkdirSync(solo);
    git(solo, 'init', '-q', '-b', 'main');
    git(solo, 'config', 'user.email', 't@t');
    git(solo, 'config', 'user.name', 't');
    writeFileSync(join(solo, 'a.ts'), 'a\n');
    git(solo, 'add', 'a.ts');
    git(solo, 'commit', '-q', '-m', 'init');
    const wt = join(wtRoot, 'solo-T1');
    git(solo, 'worktree', 'add', '-q', '-b', 'task/T1', wt);
    commitIn(wt, 'w.ts', 'w\n');
    expect(unpreservedCommits(wt)).toContain('not on the default branch');
    git(solo, 'merge', '-q', '--no-ff', '-m', 'local integration', 'task/T1');
    expect(unpreservedCommits(wt)).toBeNull();
  });

  it('a commit integrated into the named default branch (core getDefaultBranch) is preserved', () => {
    const wt = worktree('T19');
    commitIn(wt, 'w.ts', 'w\n');
    git(repo, 'branch', 'trunk', 'main');
    git(repo, 'checkout', '-q', 'trunk');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'integrate', 'task/T19');
    git(repo, 'checkout', '-q', 'main');
    // Without the name, main is the default branch, and main lacks the commit.
    expect(unpreservedCommits(wt, undefined, { requirePushed: false })).toContain(
      'not on the default branch',
    );
    expect(unpreservedCommits(wt, 'trunk', { requirePushed: false })).toBeNull();
    const r = disposeWorktree({
      worktreePath: wt,
      taskId: 'T19',
      reason: 'test',
      defaultBranch: 'trunk',
      requirePushed: false,
    });
    expect(r.removed).toBe(true);
  });

  it('a commit pushed to origin is preserved; the worktree goes', () => {
    const wt = worktree('T4');
    commitIn(wt, 'w.ts', 'w\n');
    expect(unpreservedCommits(wt)).not.toBeNull();
    git(wt, 'push', '-q', 'origin', 'task/T4');
    expect(unpreservedCommits(wt)).toBeNull();
    expect(disposeWorktree({ worktreePath: wt, taskId: 'T4', reason: 'test' }).removed).toBe(true);
  });

  it('a failed probe is not safe: a directory git cannot read is kept', () => {
    const dir = join(wtRoot, 'T5');
    mkdirSync(dir);
    writeFileSync(join(dir, 'notes.txt'), 'only copy\n');
    const r = disposeWorktree({ worktreePath: dir, taskId: 'T5', reason: 'test' });
    expect(r.removed).toBe(false);
    // T14274: a probe that could not answer is marked, so listing says `unknown`.
    expect(r.indeterminate).toBe(true);
    expect(readFileSync(join(dir, 'notes.txt'), 'utf-8')).toBe('only copy\n');
    // With force too: nothing can be archived, so nothing is removed.
    expect(
      disposeWorktree({ worktreePath: dir, taskId: 'T5', reason: 'test', force: true }).removed,
    ).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a worktree in use, and one whose in-use probe throws', () => {
    const wt = worktree('T6');
    expect(
      disposeWorktree({
        worktreePath: wt,
        taskId: 'T6',
        reason: 'test',
        inUse: () => 'task lock held',
      }),
    ).toMatchObject({ removed: false, keptReason: 'in use: task lock held' });
    const throwing = () => {
      throw new Error('store locked');
    };
    expect(
      disposeWorktree({ worktreePath: wt, taskId: 'T6', reason: 'test', inUse: throwing }).removed,
    ).toBe(false);
    expect(existsSync(wt)).toBe(true);
  });

  it('a dry run or a probe decides without removing or archiving', () => {
    const wt = worktree('T7');
    expect(
      disposeWorktree({ worktreePath: wt, taskId: 'T7', reason: 'test', dryRun: true }),
    ).toEqual({
      worktreePath: wt,
      removed: false,
    });
    writeFileSync(join(wt, 'new.ts'), 'x\n');
    const probe = disposeWorktree({
      worktreePath: wt,
      taskId: 'T7',
      reason: 'test',
      probe: true,
      force: true,
    });
    expect(probe).toMatchObject({
      removed: false,
      unpreserved: 'uncommitted or untracked changes',
    });
    expect(probe.archive).toBeUndefined();
    expect(existsSync(join(wt, 'new.ts'))).toBe(true);
  });
});

describe("CLEO's pnpm provisioning is regenerable (T14552)", () => {
  /** A finished worktree as spawn left it: store-dir `.npmrc` plus a store. */
  function provisioned(taskId: string): string {
    const wt = worktree(taskId);
    expect(configureWorktreePnpmStore(wt)).toBe(join(wt, '.pnpm-store'));
    const files = join(wt, '.pnpm-store', 'v10', 'files', '0a');
    const index = join(wt, '.pnpm-store', 'v10', 'index', '2c');
    mkdirSync(files, { recursive: true });
    mkdirSync(index, { recursive: true });
    // Real pnpm names: sha512 split 2/126 hex, index 2/62 hex + package.
    writeFileSync(join(files, 'a'.repeat(126)), 'cached\n');
    writeFileSync(join(files, `${'b'.repeat(126)}-exec`), 'cached\n');
    writeFileSync(join(index, `${'c'.repeat(62)}-parseurl@1.3.3.json`), '{}\n');
    mkdirSync(join(wt, '.pnpm-store', 'v10', 'projects'));
    symlinkSync(wt, join(wt, '.pnpm-store', 'v10', 'projects', 'deadbeef'));
    return wt;
  }

  it('provisioning leaves no untracked file: git status is clean', () => {
    const wt = provisioned('T30');
    expect(readFileSync(join(wt, '.npmrc'), 'utf-8')).toBe(
      `store-dir=${join(wt, '.pnpm-store')}\n`,
    );
    expect(git(wt, 'status', '--porcelain')).toBe('');
  });

  it('a worktree holding only the store-dir .npmrc and its store is proven redundant', () => {
    const wt = provisioned('T31');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T31', reason: 'test', dryRun: true });
    expect(r).toEqual({ worktreePath: wt, removed: false });
    expect(r.keptReason).toBeUndefined();
  });

  it('a pre-T14552 untracked .npmrc (not excluded) is proven redundant too', () => {
    const wt = worktree('T32');
    writeFileSync(join(wt, '.npmrc'), `store-dir=${join(wt, '.pnpm-store')}\n`);
    expect(git(wt, 'status', '--porcelain')).toContain('.npmrc');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T32', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeUndefined();
  });

  it('seeded lines match the recorded bytes, even after the main checkout config changes', () => {
    writeFileSync(join(repo, '.npmrc'), 'auto-install-peers=true\n');
    const wt = worktree('T33');
    writeFileSync(join(wt, '.npmrc'), 'auto-install-peers=true\n');
    configureWorktreePnpmStore(wt);
    writeFileSync(join(repo, '.npmrc'), 'strict-peer-dependencies=false\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T33', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeUndefined();
  });

  it('keeps an unrecorded (pre-record) .npmrc with seeded lines, even when main matches it', () => {
    writeFileSync(join(repo, '.npmrc'), 'auto-install-peers=true\n');
    const wt = worktree('T37');
    writeFileSync(
      join(wt, '.npmrc'),
      `auto-install-peers=true\nstore-dir=${join(wt, '.pnpm-store')}\n`,
    );
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T37', reason: 'test', dryRun: true });
    expect(r.keptReason).toContain('uncommitted or untracked changes');
  });

  it.each([
    ['a blank line added', (store: string) => `\nstore-dir=${store}\n`],
    ['a trailing blank line', (store: string) => `store-dir=${store}\n\n`],
    ['the newline dropped', (store: string) => `store-dir=${store}`],
    ['the store line duplicated', (store: string) => `store-dir=${store}\nstore-dir=${store}\n`],
  ])('keeps a worktree whose .npmrc differs by %s', (_label, body) => {
    const wt = provisioned('T38');
    writeFileSync(join(wt, '.npmrc'), body(join(wt, '.pnpm-store')));
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T38', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
  });

  it('keeps a worktree whose seeded .npmrc lines were reordered', () => {
    const wt = worktree('T39');
    writeFileSync(join(wt, '.npmrc'), 'a=1\nb=2\n');
    configureWorktreePnpmStore(wt);
    writeFileSync(join(wt, '.npmrc'), `b=2\na=1\nstore-dir=${join(wt, '.pnpm-store')}\n`);
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T39', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
  });

  it('keeps a regular FILE named .pnpm-store (the only copy of its content)', () => {
    const wt = worktree('T40');
    configureWorktreePnpmStore(wt);
    writeFileSync(join(wt, '.pnpm-store'), 'not a store: real notes\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T40', reason: 'test', dryRun: true });
    expect(r.keptReason).toContain('uncommitted or untracked changes');
  });

  it.each([
    [
      'a stray file at the store root',
      (store: string) => writeFileSync(join(store, 'notes.md'), 'x\n'),
    ],
    [
      'a stray file in a version dir',
      (store: string) => writeFileSync(join(store, 'v10', 'plan.txt'), 'x\n'),
    ],
    [
      'a foreign file under projects/',
      (store: string) => {
        mkdirSync(join(store, 'v10', 'projects', 'feedface'));
        writeFileSync(join(store, 'v10', 'projects', 'feedface', 'notes.md'), 'x\n');
      },
    ],
    [
      'a regular file in place of a projects/ symlink',
      (store: string) => writeFileSync(join(store, 'v10', 'projects', 'cafe'), 'x\n'),
    ],
    [
      'a file left in tmp/',
      (store: string) => {
        mkdirSync(join(store, 'v10', 'tmp'));
        writeFileSync(join(store, 'v10', 'tmp', 'partial'), 'x\n');
      },
    ],
    [
      'a directory where a content file belongs',
      (store: string) => mkdirSync(join(store, 'v10', 'files', '0a', 'd'.repeat(126))),
    ],
    [
      'a short hex name under files/',
      (store: string) => writeFileSync(join(store, 'v10', 'files', '0a', '57539c3ea497'), 'x\n'),
    ],
    ['an unknown section', (store: string) => mkdirSync(join(store, 'v10', 'metadata'))],
    [
      'a non-hash name under files/',
      (store: string) => writeFileSync(join(store, 'v10', 'files', '0a', 'draft.ts'), 'x\n'),
    ],
    [
      // T15016: entry types come from the directory read and never follow a link.
      'a symlink in place of a content file',
      (store: string) =>
        symlinkSync(join(repo, 'a.ts'), join(store, 'v10', 'files', '0a', 'e'.repeat(126))),
    ],
    [
      'a symlink in place of a shard directory',
      (store: string) =>
        symlinkSync(join(store, 'v10', 'files', '0a'), join(store, 'v10', 'files', '0b')),
    ],
    [
      'a directory in place of a projects/ symlink',
      (store: string) => mkdirSync(join(store, 'v10', 'projects', 'beef')),
    ],
    [
      'a symlink under tmp/',
      (store: string) => {
        mkdirSync(join(store, 'v10', 'tmp'));
        symlinkSync(join(repo, 'a.ts'), join(store, 'v10', 'tmp', 'link'));
      },
    ],
  ])('keeps a .pnpm-store holding %s', async (_label, plant) => {
    const wt = provisioned('T41');
    plant(join(wt, '.pnpm-store'));
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T41', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
    // T15084: the non-blocking walk a listing reads ahead refuses it too.
    expect(await readPnpmStoreProvisioning(wt)).toBe(false);
    expect(pnpmProvisioningProbe(wt)('.pnpm-store')).toBe(false);
  });

  it('the non-blocking store walk accepts what the blocking walk accepts (T15084)', async () => {
    const wt = provisioned('T42');
    expect(pnpmProvisioningProbe(wt)('.pnpm-store')).toBe(true);
    expect(await readPnpmStoreProvisioning(wt)).toBe(true);
  });

  it('the foreign file under projects/ survives a real (non-dry-run) disposal', () => {
    const wt = provisioned('T43');
    const notes = join(wt, '.pnpm-store', 'v10', 'projects', 'feedface', 'notes.md');
    mkdirSync(join(wt, '.pnpm-store', 'v10', 'projects', 'feedface'));
    writeFileSync(notes, 'unique notes\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T43', reason: 'test' });
    expect(r.removed).toBe(false);
    expect(readFileSync(notes, 'utf-8')).toBe('unique notes\n');
  });

  /** The record provisioning wrote in the worktree's git admin dir. */
  const recordOf = (wt: string) =>
    join(git(wt, 'rev-parse', '--path-format=absolute', '--git-dir'), 'cleo-provisioned-npmrc');

  it('keeps a .npmrc symlinked to the record, edited through the link', () => {
    const wt = provisioned('T44');
    const record = recordOf(wt);
    expect(readFileSync(record, 'utf-8')).toBe(`store-dir=${join(wt, '.pnpm-store')}\n`);
    unlinkSync(join(wt, '.npmrc'));
    symlinkSync(record, join(wt, '.npmrc'));
    const unique = `store-dir=${join(wt, '.pnpm-store')}\n//r.example/:_authToken=x\n`;
    writeFileSync(join(wt, '.npmrc'), unique);
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T44', reason: 'test' });
    expect(r.removed).toBe(false);
    expect(readFileSync(join(wt, '.npmrc'), 'utf-8')).toBe(unique);
  });

  it('keeps a .npmrc hardlinked to the record, edited through the link', () => {
    const wt = provisioned('T45');
    const record = recordOf(wt);
    unlinkSync(join(wt, '.npmrc'));
    linkSync(record, join(wt, '.npmrc'));
    writeFileSync(join(wt, '.npmrc'), 'registry=https://private.example/\n');
    expect(readFileSync(record, 'utf-8')).toBe('registry=https://private.example/\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T45', reason: 'test' });
    expect(r.removed).toBe(false);
    expect(readFileSync(join(wt, '.npmrc'), 'utf-8')).toBe('registry=https://private.example/\n');
  });

  it('keeps a worktree whose record was replaced by a symlink into the worktree', () => {
    const wt = provisioned('T46');
    const record = recordOf(wt);
    unlinkSync(record);
    symlinkSync(join(wt, '.npmrc'), record);
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T46', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
  });

  /**
   * Move the worktree's git admin dir to `<wt>/<rel>` (re-pointing `.git` and
   * `commondir`), so `git rev-parse --git-dir` names a record inside the tree.
   */
  function moveAdminInto(wt: string, rel: string): string {
    const admin = recordOf(wt).replace(/[\\/]cleo-provisioned-npmrc$/, '');
    const common = git(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const target = join(wt, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    renameSync(admin, target);
    writeFileSync(join(target, 'commondir'), `${common}\n`);
    writeFileSync(join(wt, '.git'), `gitdir: ${target}\n`);
    expect(recordOf(wt)).toBe(join(target, 'cleo-provisioned-npmrc'));
    return target;
  }

  it("a record under a '..cache' directory is inside the worktree: the .npmrc is not proven", () => {
    const wt = provisioned('T47');
    moveAdminInto(wt, join('..cache', 'node_modules', 'admin'));
    expect(pnpmProvisioningProbe(wt)('.npmrc')).toBe(false);
  });

  it('containment compares realpaths: an in-tree record reached through a symlinked parent', () => {
    const wt = provisioned('T48');
    moveAdminInto(wt, join('..cache', 'admin'));
    const alias = join(base, 'alias');
    symlinkSync(join(wt, '..'), alias);
    expect(pnpmProvisioningProbe(join(alias, 'T48'))('.npmrc')).toBe(false);
  });

  it('a record outside the worktree still proves the .npmrc, through a symlinked parent too', () => {
    const wt = provisioned('T49');
    expect(pnpmProvisioningProbe(wt)('.npmrc')).toBe(true);
    const alias = join(base, 'alias-out');
    symlinkSync(join(wt, '..'), alias);
    expect(pnpmProvisioningProbe(join(alias, 'T49'))('.npmrc')).toBe(true);
  });

  it('keeps a .pnpm-store that is a symlink to another directory', () => {
    const wt = worktree('T42');
    configureWorktreePnpmStore(wt);
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(join(elsewhere, 'v10', 'files'), { recursive: true });
    symlinkSync(elsewhere, join(wt, '.pnpm-store'));
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T42', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
  });

  it('keeps a worktree with a real untracked file beside the provisioning', () => {
    const wt = provisioned('T34');
    writeFileSync(join(wt, 'wip.ts'), 'unsaved work\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T34', reason: 'test', dryRun: true });
    expect(r.keptReason).toContain('uncommitted or untracked changes');
  });

  it('keeps a worktree whose .npmrc carries a line CLEO did not write', () => {
    const wt = provisioned('T35');
    writeFileSync(
      join(wt, '.npmrc'),
      `store-dir=${join(wt, '.pnpm-store')}\n//registry.example/:_authToken=secret\n`,
    );
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T35', reason: 'test', dryRun: true });
    expect(r.keptReason).toBeDefined();
    expect(existsSync(wt)).toBe(true);
  });

  it('a forced archive leaves out the store and the generated .npmrc, and keeps everything else (T14554)', () => {
    const wt = provisioned('T60');
    writeFileSync(join(wt, 'untracked.ts'), 'untracked\n');
    writeFileSync(join(wt, '.env'), 'SECRET=1\n');

    const r = disposeWorktree({ worktreePath: wt, taskId: 'T60', reason: 'manual', force: true });

    expect(r.removed).toBe(true);
    const a = r.archive;
    if (a === undefined) throw new Error('no archive');
    const names = git(repo, 'ls-tree', '-r', '--name-only', a.archiveSha).split('\n');
    expect(names).toContain('untracked.ts');
    expect(names).toContain('.env');
    expect(names.filter((n) => n === '.npmrc' || n.startsWith('.pnpm-store/'))).toEqual([]);
  });

  it('a forced archive leaves out an untracked (pre-T14552) generated .npmrc and store (T14554)', () => {
    const wt = worktree('T62');
    writeFileSync(join(wt, '.npmrc'), `store-dir=${join(wt, '.pnpm-store')}\n`);
    const files = join(wt, '.pnpm-store', 'v10', 'files', '0a');
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'a'.repeat(126)), 'cached\n');
    writeFileSync(join(wt, 'untracked.ts'), 'untracked\n');
    expect(git(wt, 'status', '--porcelain')).toContain('.npmrc');

    const r = disposeWorktree({ worktreePath: wt, taskId: 'T62', reason: 'manual', force: true });

    const a = r.archive;
    if (a === undefined) throw new Error('no archive');
    const names = git(repo, 'ls-tree', '-r', '--name-only', a.archiveSha).split('\n');
    expect(names).toContain('untracked.ts');
    expect(names.filter((n) => n === '.npmrc' || n.startsWith('.pnpm-store/'))).toEqual([]);
  });

  it('a forced archive keeps an edited TRACKED store file beside an untracked sibling (T14554)', () => {
    const wt = worktree('T63');
    const shard = join(wt, '.pnpm-store', 'v10', 'files', '0a');
    mkdirSync(shard, { recursive: true });
    const tracked = join(shard, 'a'.repeat(126));
    writeFileSync(tracked, 'original\n');
    git(wt, 'add', '-f', '.pnpm-store');
    git(wt, 'commit', '-q', '-m', 'track a store file');
    writeFileSync(tracked, 'edited\n');
    writeFileSync(join(shard, 'b'.repeat(126)), 'cache\n');
    const rel = `.pnpm-store/v10/files/0a/${'a'.repeat(126)}`;

    const r = disposeWorktree({ worktreePath: wt, taskId: 'T63', reason: 'manual', force: true });

    const a = r.archive;
    if (a === undefined) throw new Error('no archive');
    expect(git(repo, 'show', `${a.archiveSha}:${rel}`)).toBe('edited');
    expect(git(repo, 'ls-tree', '-r', '--name-only', a.archiveSha)).not.toContain('b'.repeat(126));
  });

  it('a forced archive keeps an untracked .npmrc CLEO did not write, and an unprovisioned store (T14554)', () => {
    const wt = worktree('T61');
    writeFileSync(join(wt, '.npmrc'), 'registry=https://example.invalid/\n');
    mkdirSync(join(wt, '.pnpm-store'));
    writeFileSync(join(wt, '.pnpm-store', 'notes.txt'), 'mine\n');

    const r = disposeWorktree({ worktreePath: wt, taskId: 'T61', reason: 'manual', force: true });

    const a = r.archive;
    if (a === undefined) throw new Error('no archive');
    expect(git(repo, 'show', `${a.archiveSha}:.npmrc`)).toBe('registry=https://example.invalid/');
    expect(git(repo, 'show', `${a.archiveSha}:.pnpm-store/notes.txt`)).toBe('mine');
  });

  it('keeps a worktree whose .npmrc names another store', () => {
    const wt = worktree('T36');
    writeFileSync(join(wt, '.npmrc'), 'store-dir=/shared/store\n');
    const r = disposeWorktree({ worktreePath: wt, taskId: 'T36', reason: 'test', dryRun: true });
    expect(r.keptReason).toContain('uncommitted or untracked changes');
  });
});

describe('force archives before it removes (T13924 AC3)', () => {
  it('writes a verified ref, patch and receipt holding every change and commit, then removes', () => {
    const wt = worktree('T8');
    commitIn(wt, 'committed.ts', 'committed\n');
    const head = git(wt, 'rev-parse', 'HEAD');
    writeFileSync(join(wt, 'a.ts'), 'edited\n');
    writeFileSync(join(wt, 'untracked.ts'), 'untracked\n');
    writeFileSync(join(wt, '.env'), 'SECRET=1\n');
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'big.js'), 'skip\n');

    const r = disposeWorktree({ worktreePath: wt, taskId: 'T8', reason: 'manual', force: true });

    expect(r.removed).toBe(true);
    expect(existsSync(wt)).toBe(false);
    const a = r.archive;
    if (a === undefined) throw new Error('no archive');
    expect(a.archiveRef).toMatch(/^refs\/cleo\/archive\/T8\//);
    expect(git(repo, 'rev-parse', a.archiveRef)).toBe(a.archiveSha);
    expect(git(repo, 'rev-parse', `${a.archiveSha}^`)).toBe(head);
    expect(a).toMatchObject({ taskId: 'T8', reason: 'manual', branch: 'task/T8', head });
    // The archive commit holds the edit, the untracked and the ignored file, not node_modules.
    expect(git(repo, 'show', `${a.archiveSha}:a.ts`)).toBe('edited');
    expect(git(repo, 'show', `${a.archiveSha}:untracked.ts`)).toBe('untracked');
    expect(git(repo, 'show', `${a.archiveSha}:.env`)).toBe('SECRET=1');
    expect(git(repo, 'ls-tree', '-r', '--name-only', a.archiveSha)).not.toContain('node_modules');
    // The commit stays reachable after the branch is gone.
    git(repo, 'branch', '-D', 'task/T8');
    expect(git(repo, 'show', `${a.archiveSha}:committed.ts`)).toBe('committed');
    // Patch and receipt live under the main checkout's .cleo/archive/worktrees/.
    expect(a.patchPath.startsWith(join(repo, '.cleo', 'archive', 'worktrees'))).toBe(true);
    expect(readFileSync(a.patchPath, 'utf-8')).toContain('+edited');
    expect(JSON.parse(readFileSync(a.receiptPath, 'utf-8'))).toEqual(a);
  });
});

describe('destroyWorktree goes through the engine (T13924 AC4)', () => {
  it('keeps a dirty worktree without --force, archives and removes it with --force', async () => {
    const wt = worktree('T9');
    writeFileSync(join(wt, 'wip.ts'), 'wip\n');

    const kept = await destroyWorktree(repo, { taskId: 'T9', deleteBranch: false });
    expect(kept.worktreeRemoved).toBe(false);
    expect(kept.dirty).toBe(true);
    expect(kept.error).toContain('not proven preserved');
    expect(kept.error).toContain('Commit and push it');
    expect(existsSync(join(wt, 'wip.ts'))).toBe(true);

    // T15353 AC5: without a remote the text names the local merge, not a push.
    git(repo, 'remote', 'remove', 'origin');
    const local = await destroyWorktree(repo, { taskId: 'T9', deleteBranch: false });
    expect(local.worktreeRemoved).toBe(false);
    expect(local.error).toContain('merge it into the local default branch');
    expect(local.error).not.toContain('push');

    const forced = await destroyWorktree(repo, { taskId: 'T9', deleteBranch: false, force: true });
    expect(forced.worktreeRemoved).toBe(true);
    expect(forced.archive?.archiveSha).toBeTruthy();
    expect(git(repo, 'show', `${forced.archive?.archiveSha}:wip.ts`)).toBe('wip');
  });

  it('keeps a worktree with an unpushed commit; removes a clean merged one', async () => {
    const unpushed = worktree('T10');
    commitIn(unpushed, 'w.ts', 'w\n');
    const merged = worktree('T11');
    commitIn(merged, 'm.ts', 'm\n');
    git(repo, 'merge', '-q', 'task/T11');
    git(repo, 'push', '-q', 'origin', 'main');

    expect((await destroyWorktree(repo, { taskId: 'T10' })).worktreeRemoved).toBe(false);
    expect(existsSync(join(unpushed, 'w.ts'))).toBe(true);
    const r = await destroyWorktree(repo, { taskId: 'T11' });
    expect(r.worktreeRemoved).toBe(true);
    expect(r.branchDeleted).toBe(true);
  });
});

describe('entries of missing worktree folders (T16400)', () => {
  /** A worktree whose folder is gone for now, as on a disconnected drive. */
  const away = (taskId: string): string => {
    const path = worktree(taskId);
    renameSync(path, join(base, `away-${taskId}`));
    return path;
  };
  const entries = (): string => git(repo, 'worktree', 'list', '--porcelain');

  it('removing one worktree keeps the entry of another whose folder is missing', async () => {
    const other = away('T80');
    const removed = disposeWorktree({
      worktreePath: worktree('T81'),
      taskId: 'T81',
      reason: 'census',
    });
    expect(removed.removed).toBe(true);
    const missing = away('T82');
    expect((await destroyWorktree(repo, { taskId: 'T82' })).worktreeRemoved).toBe(true);
    expect(entries()).not.toContain(missing);
    expect(entries()).toContain(other);
  });

  it('a held project keeps every entry; without the hold git prunes them', () => {
    const missing = away('T83');
    const config = join(repo, '.cleo', 'config.json');
    mkdirSync(join(repo, '.cleo'), { recursive: true });
    writeFileSync(config, JSON.stringify({ worktree: { holdRemoval: true } }));
    expect(pruneWorktrees({ projectRoot: repo }).gitPruneRan).toBe(false);
    // A linked worktree without its own config is held by the main checkout's.
    expect(pruneWorktrees({ projectRoot: worktree('T84') }).gitPruneRan).toBe(false);
    expect(entries()).toContain(missing);
    rmSync(config);
    expect(pruneWorktrees({ projectRoot: repo }).gitPruneRan).toBe(true);
    expect(entries()).not.toContain(missing);
  });
});

describe('pruneWorktrees goes through the engine (T13924)', () => {
  it('removes only the clean merged worktree of a dirty, an unpushed and a clean one', () => {
    const dirty = worktree('T12');
    writeFileSync(join(dirty, 'wip.ts'), 'wip\n');
    const unpushed = worktree('T13');
    commitIn(unpushed, 'w.ts', 'w\n');
    const clean = worktree('T14');

    const r = pruneWorktrees({
      projectRoot: repo,
      preserveTaskIds: new Set(['T0']),
      gitPrune: false,
    });

    expect(r.removedPaths).toEqual([clean]);
    expect(r.quarantinedPaths.sort()).toEqual([dirty, unpushed].sort());
    expect(existsSync(join(dirty, 'wip.ts'))).toBe(true);
    expect(existsSync(join(unpushed, 'w.ts'))).toBe(true);
  });
});

describe('detached worktrees and declared build output (T14627)', () => {
  /** A process-use probe that finds nothing (core supplies the real lsof probe). */
  const idle = (): null => null;
  /** Commit and push an ignore file, then add a detached worktree at main's pushed commit. */
  function detached(name: string): string {
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env\ndist\nnapi/\nsecret/\ntemp/\n');
    git(repo, 'commit', '-qam', 'ignore build output');
    git(repo, 'push', '-q', 'origin', 'main');
    const path = join(wtRoot, name);
    git(repo, 'worktree', 'add', '-q', '--detach', path, 'main');
    mkdirSync(join(path, 'dist'));
    writeFileSync(join(path, 'dist', 'a.js'), 'built\n');
    mkdirSync(join(path, 'napi'));
    writeFileSync(join(path, 'napi', 'cant.node'), 'binary\n');
    return path;
  }

  /** Declare build output in the main checkout's project context. */
  function declare(outputPaths: string[]): void {
    mkdirSync(join(repo, '.cleo'), { recursive: true });
    writeFileSync(
      join(repo, '.cleo', 'project-context.json'),
      JSON.stringify({ build: { outputPaths } }),
    );
  }

  it('declared build output does not block disposal; undeclared ignored content does', () => {
    const wt = detached('release-23');
    const opts = { worktreePath: wt, taskId: null, reason: 'test', exemptRegenerable: true };
    expect(disposeWorktree({ ...opts, dryRun: true }).keptReason).toBe(
      'not proven preserved: ignored content not in the main checkout: napi',
    );
    declare(['napi']);
    mkdirSync(join(wt, 'secret'));
    writeFileSync(join(wt, 'secret', 'key.pem'), 'only here\n');
    expect(disposeWorktree({ ...opts, dryRun: true }).keptReason).toBe(
      'not proven preserved: ignored content not in the main checkout: secret',
    );
    // Without the exemption a declaration counts for nothing.
    expect(
      disposeWorktree({ ...opts, exemptRegenerable: false, dryRun: true }).keptReason,
    ).toContain('ignored content not in the main checkout');
    rmSync(join(wt, 'secret'), { recursive: true });
    expect(disposeWorktree(opts)).toMatchObject({ removed: true });
    expect(existsSync(wt)).toBe(false);
  });

  it('an ingested worker report alone in temp/ does not block disposal (T14688)', () => {
    declare(['napi']);
    const wt = detached('release-30');
    const report = 'Implementation complete.\n';
    const digest = createHash('sha256').update(report).digest('hex');
    mkdirSync(join(wt, 'temp'));
    writeFileSync(join(wt, 'temp', 'cleo-worker-report.txt'), report);
    const opts = {
      worktreePath: wt,
      taskId: null,
      reason: 'test',
      exemptRegenerable: true,
      ingestedReportDigests: [digest],
    };
    // Without exemptRegenerable the report keeps it, ingested or not.
    expect(
      disposeWorktree({ ...opts, exemptRegenerable: false, dryRun: true }).keptReason,
    ).toContain('ignored content not in the main checkout');
    // Anything else in temp/ keeps the whole directory strict.
    writeFileSync(join(wt, 'temp', 'notes.md'), 'only here\n');
    expect(disposeWorktree({ ...opts, dryRun: true }).keptReason).toBe(
      'not proven preserved: ignored content not in the main checkout: temp',
    );
    rmSync(join(wt, 'temp', 'notes.md'));
    // The report beside another ignored non-build file (.env) still keeps it.
    writeFileSync(join(wt, '.env'), 'SECRET=only-here\n');
    expect(disposeWorktree({ ...opts, dryRun: true }).keptReason).toBe(
      'not proven preserved: ignored content not in the main checkout: .env',
    );
    rmSync(join(wt, '.env'));
    expect(disposeWorktree(opts)).toMatchObject({ removed: true });
    expect(existsSync(wt)).toBe(false);
  });

  it.each([
    ['un-ingested (CLEO holds no report)', [] as string[]],
    ['rejected or partial (CLEO holds another report)', ['0'.repeat(64)]],
  ])('a %s worker report keeps the worktree (T14688)', (_case, ingested) => {
    declare(['napi']);
    const wt = detached('release-31');
    mkdirSync(join(wt, 'temp'));
    writeFileSync(join(wt, 'temp', 'cleo-worker-report.txt'), 'Implementation blocked.\n');
    const r = disposeWorktree({
      worktreePath: wt,
      taskId: null,
      reason: 'test',
      exemptRegenerable: true,
      ingestedReportDigests: ingested,
    });
    expect(r.removed).toBe(false);
    expect(r.keptReason).toBe('not proven preserved: worker report not ingested by CLEO: temp');
    expect(existsSync(join(wt, 'temp', 'cleo-worker-report.txt'))).toBe(true);
  });

  it('destroy --path disposes a detached worktree by its exact path', async () => {
    declare(['napi']);
    const wt = detached('review-hotfix-2');
    const r = await destroyWorktree(repo, { worktreePath: wt, reason: 'test', inUse: idle });
    expect(r).toMatchObject({ taskId: null, worktreeRemoved: true, branchDeleted: false });
    expect(r.error).toBeUndefined();
    expect(existsSync(wt)).toBe(false);
  });

  it('destroy --path keeps a detached worktree with unpushed commits', async () => {
    declare(['napi']);
    const wt = detached('p0caps-main');
    commitIn(wt, 'b.ts', 'export const b = 2;\n');
    const r = await destroyWorktree(repo, { worktreePath: wt, reason: 'test', inUse: idle });
    expect(r.worktreeRemoved).toBe(false);
    expect(r.error).toContain('commit(s) not pushed to a remote');
    expect(existsSync(wt)).toBe(true);
  });

  it('destroy --path refuses the main checkout and an unregistered directory', async () => {
    const main = await destroyWorktree(repo, { worktreePath: repo, reason: 'test', inUse: idle });
    expect(main).toMatchObject({ worktreeRemoved: false });
    expect(main.error).toContain('is the main checkout');
    expect(existsSync(join(repo, 'a.ts'))).toBe(true);
    const stray = join(wtRoot, 'stray');
    mkdirSync(stray);
    const r = await destroyWorktree(repo, {
      worktreePath: stray,
      reason: 'test',
      inUse: idle,
    });
    expect(r.error).toContain('is not a worktree registered with this repository');
    expect(existsSync(stray)).toBe(true);
  });

  it('destroy --path keeps a worktree without a process probe, or one the probe finds in use', async () => {
    declare(['napi']);
    const wt = detached('release-24');
    const none = await destroyWorktree(repo, { worktreePath: wt, reason: 'test' });
    expect(none.worktreeRemoved).toBe(false);
    expect(none.error).toContain('in use: no process-use probe was supplied');
    const probed: string[] = [];
    const busy = await destroyWorktree(repo, {
      worktreePath: wt,
      reason: 'test',
      inUse: (p) => {
        probed.push(p);
        return 'a process has its cwd or an open file in the worktree';
      },
    });
    expect(busy.worktreeRemoved).toBe(false);
    expect(busy.error).toContain('in use: a process has its cwd');
    expect(probed).toContain(wt);
    expect(existsSync(wt)).toBe(true);
  });

  it('destroy --path refuses a registered worktree outside the canonical root', async () => {
    const sibling = join(base, 'sibling');
    git(repo, 'worktree', 'add', '-q', '--detach', sibling, 'main');
    const r = await destroyWorktree(repo, { worktreePath: sibling, reason: 'test', inUse: idle });
    expect(r.worktreeRemoved).toBe(false);
    expect(r.error).toContain("is not under this project's worktree root");
    expect(existsSync(sibling)).toBe(true);
  });

  it('destroy --path refuses a task worktree and names the task-id command', async () => {
    const byDir = worktree('T40');
    const r = await destroyWorktree(repo, { worktreePath: byDir, reason: 'test', inUse: idle });
    expect(r.error).toContain('cleo worktree destroy T40');
    const byBranch = join(wtRoot, 'scratch');
    git(repo, 'worktree', 'add', '-q', '-b', 'fix/T41-x', byBranch);
    const b = await destroyWorktree(repo, { worktreePath: byBranch, reason: 'test', inUse: idle });
    expect(b.error).toContain('cleo worktree destroy T41');
    for (const p of [byDir, byBranch]) expect(existsSync(p)).toBe(true);
  });

  it('refuses build-output globs that can reach a dotfile, with a clear reason', () => {
    for (const glob of [
      '.*',
      '**/.env',
      '.env',
      'packages/.cache',
      '{.env,x}',
      'a/[.]env',
      '!(x)',
      '@(x)',
      '/abs/dist',
      '../up',
      'a//b',
      '',
    ]) {
      expect(refuseOutputPath(glob), glob).not.toBeNull();
    }
    expect(refuseOutputPath('{.env,x}')).toContain('no braces, brackets or extglobs');
    expect(refuseOutputPath('packages/.env')).toContain("a segment starting with '.' refused");
    // A wildcard first segment reaches ignored content anywhere (local/key.pem).
    for (const glob of ['**', '*', '*/dist', '**/__pycache__', 'out?']) {
      expect(refuseOutputPath(glob), glob).toContain('the first segment must be a literal path');
    }
    for (const glob of [
      'packages/cant/napi',
      'packages/*/extensions/**/*.js',
      'packages/**/__pycache__',
      'packages/*/dist',
      'dist',
    ]) {
      expect(refuseOutputPath(glob), glob).toBeNull();
    }
  });

  it('a refused declaration exempts nothing and is named in the keep reason', () => {
    declare(['napi', '.*', '{.env,x}']);
    expect(declaredOutputPaths(repo)).toMatchObject({
      globs: ['napi'],
      refused: [{ glob: '.*' }, { glob: '{.env,x}' }],
    });
    const wt = detached('release-25');
    writeFileSync(join(wt, '.env'), 'SECRET=only-here\n');
    const r = disposeWorktree({
      worktreePath: wt,
      taskId: null,
      reason: 'test',
      exemptRegenerable: true,
      dryRun: true,
    });
    expect(r.keptReason).toContain('ignored content not in the main checkout: .env');
    expect(r.keptReason).toContain('refused build.outputPaths: .* (');
    expect(existsSync(wt)).toBe(true);
  });

  it('a wildcard first-segment declaration never exempts an ignored local key', () => {
    declare(['**', '*', '*/dist']);
    expect(declaredOutputPaths(repo).globs).toEqual([]);
    const wt = detached('release-27');
    mkdirSync(join(wt, 'secret'));
    writeFileSync(join(wt, 'secret', 'key.pem'), 'only here\n');
    const r = disposeWorktree({
      worktreePath: wt,
      taskId: null,
      reason: 'test',
      exemptRegenerable: true,
    });
    expect(r.removed).toBe(false);
    expect(r.keptReason).toContain('ignored content not in the main checkout');
    expect(r.keptReason).toContain('the first segment must be a literal path');
    expect(existsSync(join(wt, 'secret', 'key.pem'))).toBe(true);
  });
});

describe("a listing's concurrent proof reads (T15084)", () => {
  /** One worktree per proof outcome: redundant, dirty, unpushed, pushed, store, broken store. */
  function fixtures(): string[] {
    const clean = worktree('T60');
    const dirty = worktree('T61');
    writeFileSync(join(dirty, 'draft.ts'), 'only here\n');
    const unpushed = worktree('T62');
    commitIn(unpushed, 'b.ts', 'export const b = 2;\n');
    const pushed = worktree('T63');
    commitIn(pushed, 'c.ts', 'export const c = 3;\n');
    git(pushed, 'push', '-q', 'origin', 'task/T63');
    const store = worktree('T64');
    configureWorktreePnpmStore(store);
    mkdirSync(join(store, '.pnpm-store', 'v10', 'files', '0a'), { recursive: true });
    writeFileSync(join(store, '.pnpm-store', 'v10', 'files', '0a', 'a'.repeat(126)), 'cached\n');
    const broken = worktree('T65');
    configureWorktreePnpmStore(broken);
    mkdirSync(join(broken, '.pnpm-store', 'v10'), { recursive: true });
    writeFileSync(join(broken, '.pnpm-store', 'v10', 'notes.md'), 'mine\n');
    return [clean, dirty, unpushed, pushed, store, broken];
  }

  it('gives every dry-run proof the same accept and refuse result as its own reads', async () => {
    const paths = fixtures();
    const prove = (path: string, proofReads?: Awaited<ReturnType<typeof readWorktreeProofReads>>) =>
      disposeWorktree({
        worktreePath: path,
        taskId: null,
        reason: 'test',
        exemptRegenerable: true,
        dryRun: true,
        ...(proofReads ? { proofReads: proofReads.get(path) } : {}),
      });
    const own = paths.map((path) => prove(path));
    expect(own.map((r) => r.keptReason === undefined)).toEqual([
      true,
      false,
      false,
      true,
      true,
      false,
    ]);
    for (const concurrency of [1, 2, 8]) {
      const reads = await readWorktreeProofReads(paths, { concurrency });
      expect([...reads.keys()].sort()).toEqual([...paths].sort());
      expect(paths.map((path) => prove(path, reads))).toEqual(own);
    }
  });

  it('a real disposal ignores reads made ahead and reads git itself', async () => {
    const [, dirty] = fixtures();
    const stale = { status: '', pnpmStore: true, unpreservedCommits: null, commitProof: {} };
    const r = disposeWorktree({
      worktreePath: dirty as string,
      taskId: null,
      reason: 'test',
      proofReads: stale,
    });
    expect(r.removed).toBe(false);
    expect(r.keptReason).toContain('uncommitted or untracked changes');
    expect(existsSync(dirty as string)).toBe(true);
  });

  it("a proof whose commit options differ from the reads' reads the commits itself", async () => {
    const [, , unpushed] = fixtures();
    const path = unpushed as string;
    const read = (await readWorktreeProofReads([path])).get(path);
    if (read === undefined) throw new Error('no read');
    expect(read.unpreservedCommits).not.toBeNull();
    expect(read.commitProof).toEqual({});
    // Reads that wrongly say the commits are preserved: used only when the options match.
    const forged = { ...read, unpreservedCommits: null };
    const prove = (opts: { defaultBranch?: string; requirePushed?: boolean }) =>
      disposeWorktree({
        worktreePath: path,
        taskId: null,
        reason: 'test',
        exemptRegenerable: true,
        dryRun: true,
        proofReads: forged,
        ...opts,
      });
    expect(prove({}).keptReason).toBeUndefined();
    expect(prove({ requirePushed: true }).keptReason).toContain('not proven preserved');
    expect(prove({ defaultBranch: 'main' }).keptReason).toContain('not proven preserved');
    const withOpts = (await readWorktreeProofReads([path], { requirePushed: true })).get(path);
    expect(withOpts?.commitProof).toEqual({ requirePushed: true });
  });
});
