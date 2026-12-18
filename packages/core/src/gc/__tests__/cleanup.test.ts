/**
 * Tests for orphan cleanup utilities (T9043).
 *
 * Covers:
 * - CLEO_TEMP_PREFIXES is non-empty and includes core production prefixes
 * - pruneOrphanTempDirs: removes dirs matching a CLEO prefix older than maxAgeMs
 * - pruneOrphanTempDirs: skips dirs younger than maxAgeMs
 * - pruneOrphanTempDirs: dry-run returns paths without deleting
 * - pruneOrphanTempDirs: skips non-CLEO dirs
 * - listOrphanTempDirs: returns sorted oldest-first
 * - pruneOrphanWorktrees: removes task dirs not in activeTaskIds
 * - pruneOrphanWorktrees: preserves task dirs in activeTaskIds
 * - pruneOrphanWorktrees: dry-run returns paths without deleting
 * - pruneOrphanWorktrees: scoped to projectHash
 * - listOrphanWorktrees: returns orphan entries
 *
 * Uses real temp directories (mkdtemp). No mocked filesystem.
 *
 * @task T9043
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditOrphanWorktrees } from '../../validation/doctor/checks.js';
import {
  CLEO_TEMP_PREFIXES,
  DEFAULT_TEMP_MAX_AGE_MS,
  listOrphanTempDirs,
  listOrphanWorktrees,
  pruneOrphanTempDirs,
  pruneOrphanWorktrees,
  reclaimScratch,
  VITEST_FORK_SANDBOX_PREFIX,
  validateGcTempOptions,
} from '../cleanup.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Backdate a path's mtime by the given number of milliseconds. */
function backdateMtime(path: string, ageMs: number): void {
  const ts = new Date(Date.now() - ageMs);
  utimesSync(path, ts, ts);
}

// ---------------------------------------------------------------------------
// CLEO_TEMP_PREFIXES contract
// ---------------------------------------------------------------------------

describe('CLEO_TEMP_PREFIXES', () => {
  it('is non-empty', () => {
    expect(CLEO_TEMP_PREFIXES.length).toBeGreaterThan(0);
  });

  it('includes the canonical injection-chain prefix', () => {
    expect(CLEO_TEMP_PREFIXES).toContain('cleo-injection-chain-');
  });

  it('includes cleo-init-e2e- prefix', () => {
    expect(CLEO_TEMP_PREFIXES).toContain('cleo-init-e2e-');
  });

  it('includes cleo-test- prefix', () => {
    expect(CLEO_TEMP_PREFIXES).toContain('cleo-test-');
  });

  it('includes backup pack/unpack prefixes', () => {
    expect(CLEO_TEMP_PREFIXES).toContain('cleo-unpack-');
    expect(CLEO_TEMP_PREFIXES).toContain('cleo-pack-');
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_TEMP_MAX_AGE_MS
// ---------------------------------------------------------------------------

describe('DEFAULT_TEMP_MAX_AGE_MS', () => {
  it('is 2 hours in milliseconds', () => {
    expect(DEFAULT_TEMP_MAX_AGE_MS).toBe(2 * 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// pruneOrphanTempDirs
// ---------------------------------------------------------------------------

describe('pruneOrphanTempDirs', () => {
  let tempBase: string;
  const MAX_AGE_MS = 1000; // 1 second for tests

  beforeEach(() => {
    tempBase = mkdtempSync(join(tmpdir(), 'cleo-cleanup-test-'));
  });

  afterEach(() => {
    try {
      rmSync(tempBase, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it('removes CLEO-prefix dirs older than maxAgeMs', () => {
    const old = mkdtempSync(join(tempBase, 'cleo-injection-chain-'));
    backdateMtime(old, MAX_AGE_MS + 5000);

    const result = pruneOrphanTempDirs({ maxAgeMs: MAX_AGE_MS, tempDir: tempBase });

    expect(result.removed).toBe(1);
    expect(result.removedPaths).toContain(old);
    expect(existsSync(old)).toBe(false);
    expect(result.dryRun).toBe(false);
  });

  it('skips dirs younger than maxAgeMs', () => {
    // Create a fresh dir — mtime is now, so it's younger than maxAgeMs.
    mkdtempSync(join(tempBase, 'cleo-injection-chain-'));

    const result = pruneOrphanTempDirs({ maxAgeMs: MAX_AGE_MS, tempDir: tempBase });

    expect(result.removed).toBe(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
  });

  it('dry-run returns paths without deleting', () => {
    const old = mkdtempSync(join(tempBase, 'cleo-injection-chain-'));
    backdateMtime(old, MAX_AGE_MS + 5000);

    const result = pruneOrphanTempDirs({ maxAgeMs: MAX_AGE_MS, tempDir: tempBase, dryRun: true });

    expect(result.removed).toBe(1);
    expect(result.removedPaths).toContain(old);
    expect(result.dryRun).toBe(true);
    // Must NOT have actually deleted it.
    expect(existsSync(old)).toBe(true);
  });

  it('prunes vitest fork sandboxes older than 2 days by age, dry run first (T15062)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const stale = mkdtempSync(join(tempBase, VITEST_FORK_SANDBOX_PREFIX));
    const recent = mkdtempSync(join(tempBase, VITEST_FORK_SANDBOX_PREFIX));
    backdateMtime(stale, 3 * DAY_MS);
    backdateMtime(recent, DAY_MS);

    const dry = pruneOrphanTempDirs({ maxAgeMs: 2 * DAY_MS, tempDir: tempBase, dryRun: true });
    expect(dry.removedPaths).toEqual([stale]);
    expect(existsSync(stale)).toBe(true);

    const real = pruneOrphanTempDirs({ maxAgeMs: 2 * DAY_MS, tempDir: tempBase });
    expect(real.removedPaths).toEqual([stale]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    // The age-blind global sweeper must never see a live fork sandbox.
    expect(CLEO_TEMP_PREFIXES).not.toContain(VITEST_FORK_SANDBOX_PREFIX);
  });

  it('refuses a NaN, zero, negative or infinite --max-age-hours (T15062)', () => {
    for (const bad of ['abc', 'NaN', '', '0', '-1', 'Infinity']) {
      const result = validateGcTempOptions({ maxAgeHours: bad, tempDir: tempBase }, [tempBase]);
      expect(result, bad).toMatchObject({ ok: false });
    }
    expect(validateGcTempOptions({ maxAgeHours: '48', tempDir: tempBase }, [tempBase])).toEqual({
      ok: true,
      maxAgeMs: 48 * 60 * 60 * 1000,
      tempDir: realpathSync(tempBase),
    });
    expect(validateGcTempOptions({ tempDir: tempBase }, [tempBase])).toMatchObject({
      ok: true,
      maxAgeMs: DEFAULT_TEMP_MAX_AGE_MS,
    });
  });

  it('refuses a --temp-dir outside the allowed roots, including through a symlink (T15062)', () => {
    const allowed = mkdtempSync(join(tempBase, 'allowed-'));
    const inside = mkdtempSync(join(allowed, 'sub-'));
    const outside = mkdtempSync(join(tempBase, 'outside-'));
    const link = join(allowed, 'escape');
    symlinkSync(outside, link, 'dir');

    expect(validateGcTempOptions({ tempDir: allowed }, [allowed])).toMatchObject({ ok: true });
    expect(validateGcTempOptions({ tempDir: inside }, [allowed])).toMatchObject({ ok: true });
    for (const bad of [outside, link, `${allowed}-sibling`, '/']) {
      expect(validateGcTempOptions({ tempDir: bad }, [allowed]), bad).toMatchObject({ ok: false });
    }
  });

  it('skips non-CLEO dirs', () => {
    const nonCleo = join(tempBase, 'some-other-tool-dir');
    mkdirSync(nonCleo, { recursive: true });
    backdateMtime(nonCleo, MAX_AGE_MS + 5000);

    const result = pruneOrphanTempDirs({ maxAgeMs: MAX_AGE_MS, tempDir: tempBase });

    expect(result.removed).toBe(0);
    expect(existsSync(nonCleo)).toBe(true);
  });

  it('handles non-existent tempDir gracefully', () => {
    const result = pruneOrphanTempDirs({
      maxAgeMs: MAX_AGE_MS,
      tempDir: join(tempBase, 'does-not-exist'),
    });

    expect(result.removed).toBe(0);
    expect(result.errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// listOrphanTempDirs
// ---------------------------------------------------------------------------

describe('listOrphanTempDirs', () => {
  let tempBase: string;
  const MAX_AGE_MS = 1000;

  beforeEach(() => {
    tempBase = mkdtempSync(join(tmpdir(), 'cleo-cleanup-list-'));
  });

  afterEach(() => {
    try {
      rmSync(tempBase, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it('returns old CLEO dirs sorted oldest-first', () => {
    const older = mkdtempSync(join(tempBase, 'cleo-test-'));
    const newer = mkdtempSync(join(tempBase, 'cleo-init-e2e-'));
    backdateMtime(older, MAX_AGE_MS + 10000);
    backdateMtime(newer, MAX_AGE_MS + 2000);

    const result = listOrphanTempDirs(MAX_AGE_MS, tempBase);

    expect(result.length).toBe(2);
    // Oldest-first: older should come before newer.
    expect(result[0]!.path).toBe(older);
    expect(result[1]!.path).toBe(newer);
    expect(result[0]!.ageMs).toBeGreaterThan(result[1]!.ageMs);
  });

  it('excludes dirs younger than maxAgeMs', () => {
    mkdtempSync(join(tempBase, 'cleo-test-'));
    const result = listOrphanTempDirs(MAX_AGE_MS, tempBase);
    expect(result.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// pruneOrphanWorktrees
// ---------------------------------------------------------------------------

describe('pruneOrphanWorktrees', () => {
  let worktreesRoot: string;
  let projectDir: string;
  let repo: string;
  const PROJECT_HASH = 'aabbccdd11223344';
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

  // T13924: real linked worktrees whose commits are all on `main` — the
  // disposal engine never removes a directory git cannot read.
  beforeEach(() => {
    worktreesRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-test-')));
    projectDir = join(worktreesRoot, PROJECT_HASH);
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-wt-repo-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(
      repo,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e.x',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    );
    for (const id of ['T1001', 'T1002', 'T1003']) {
      git(repo, 'worktree', 'add', '-q', '-b', `task/${id}`, join(projectDir, id));
    }
  });

  afterEach(() => {
    try {
      rmSync(worktreesRoot, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it('keeps a dirty worktree and a directory git cannot read (T13924)', async () => {
    writeFileSync(join(projectDir, 'T1002', 'wip.ts'), 'wip\n');
    mkdirSync(join(projectDir, 'T1004'));
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set(['T1001']),
    });

    expect(result.removedPaths).toEqual([join(projectDir, 'T1003')]);
    // Kept and reported as not proven preserved: git cannot read T1004.
    expect([...result.quarantinedPaths].sort()).toEqual([
      join(projectDir, 'T1002'),
      join(projectDir, 'T1004'),
    ]);
    expect(result.errors).toEqual([]);
    expect(existsSync(join(projectDir, 'T1002', 'wip.ts'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1004'))).toBe(true);
  });

  it('removes task dirs not in activeTaskIds', async () => {
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set(['T1001']),
    });

    expect(result.removed).toBe(2);
    expect(existsSync(join(projectDir, 'T1001'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1002'))).toBe(false);
    expect(existsSync(join(projectDir, 'T1003'))).toBe(false);
  });

  it('preserves all dirs when all IDs are in activeTaskIds', async () => {
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set(['T1001', 'T1002', 'T1003']),
    });

    expect(result.removed).toBe(0);
    expect(existsSync(join(projectDir, 'T1001'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1002'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1003'))).toBe(true);
  });

  it('removes orphan dirs when activeTaskIds is non-empty but unmatched', async () => {
    // T11996: the fail-closed guard blocks removal when activeTaskIds is empty
    // (prevents mass-deletion when the task store is unreadable). Tests that
    // represent the "remove all orphans" case must use a non-empty set containing
    // a task ID that doesn't match any worktree dir — T1001/T1002/T1003 are all
    // absent from the set so they are treated as orphans and removed.
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set(['T-ANCHOR']),
    });

    expect(result.removed).toBe(3);
    expect(existsSync(join(projectDir, 'T1001'))).toBe(false);
    expect(existsSync(join(projectDir, 'T1002'))).toBe(false);
    expect(existsSync(join(projectDir, 'T1003'))).toBe(false);
  });

  it('fail-closed: skips removal when activeTaskIds is empty and worktrees exist (T11996)', async () => {
    // Regression: empty activeTaskIds + existing worktrees → guard fires.
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set<string>(),
    });

    expect(result.skippedFailClosed).toBe(true);
    expect(result.removed).toBe(0);
    // All dirs must still exist.
    expect(existsSync(join(projectDir, 'T1001'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1002'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1003'))).toBe(true);
  });

  it('dry-run returns paths without deleting', async () => {
    // T11996: non-empty preserve set so fail-closed guard does not fire.
    // T1001/T1002/T1003 are not in the set → all reported as would-be-removed.
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set(['T-ANCHOR']),
      dryRun: true,
    });

    expect(result.removed).toBe(3);
    expect(result.dryRun).toBe(true);
    // Dirs must still exist (dry-run must not delete).
    expect(existsSync(join(projectDir, 'T1001'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1002'))).toBe(true);
    expect(existsSync(join(projectDir, 'T1003'))).toBe(true);
  });

  it('scopes to projectHash when provided', async () => {
    // Create a second project hash directory.
    const other = join(worktreesRoot, 'other-hash');
    mkdirSync(join(other, 'T9999'), { recursive: true });

    // T11996: non-empty preserve set so fail-closed guard does not fire.
    const result = await pruneOrphanWorktrees({
      worktreesRoot,
      projectHash: PROJECT_HASH,
      activeTaskIds: new Set(['T-ANCHOR']),
    });

    // Only T1001-T1003 under PROJECT_HASH should be removed;
    // T9999 in 'other-hash' is untouched (scoped scan).
    expect(result.removed).toBe(3);
    expect(existsSync(join(other, 'T9999'))).toBe(true);
  });

  it('a dry run writes nothing, the fail-closed audit line included (T15067)', async () => {
    const audit = join(worktreesRoot, '..', 'quarantine', 'audit.jsonl');
    rmSync(join(worktreesRoot, '..', 'quarantine'), { recursive: true, force: true });

    const dry = await pruneOrphanWorktrees({
      worktreesRoot,
      activeTaskIds: new Set<string>(),
      dryRun: true,
    });
    expect(dry.skippedFailClosed).toBe(true);
    expect(existsSync(audit)).toBe(false);

    // Control: the real run still records why it skipped.
    await pruneOrphanWorktrees({ worktreesRoot, activeTaskIds: new Set<string>() });
    expect(existsSync(audit)).toBe(true);
    rmSync(join(worktreesRoot, '..', 'quarantine'), { recursive: true, force: true });
  });

  it("the doctor's fix previews exactly the set the doctor found (T15067)", async () => {
    mkdirSync(join(worktreesRoot, 'other-hash', 'T9999'), { recursive: true });
    const check = auditOrphanWorktrees(worktreesRoot, new Set(['T1001']), PROJECT_HASH);
    const found = (check.details?.['orphans'] as Array<{ path: string }>).map((o) => o.path);
    expect(found.sort()).toEqual([join(projectDir, 'T1002'), join(projectDir, 'T1003')]);

    const fix = String(check.fix);
    expect(fix).toMatch(/^cleo gc worktrees --dry-run /);
    const flag = (name: string) => fix.split(` --${name} `)[1]?.split(' ')[0];
    const preview = await pruneOrphanWorktrees({
      worktreesRoot,
      projectHash: flag('project-hash'),
      activeTaskIds: new Set(flag('preserve-tasks')?.split(',')),
      dryRun: true,
    });
    expect(preview.skippedFailClosed).toBeUndefined();
    expect([...preview.removedPaths, ...preview.quarantinedPaths].sort()).toEqual(found);
  });

  it('handles non-existent worktreesRoot gracefully', async () => {
    const result = await pruneOrphanWorktrees({
      worktreesRoot: join(worktreesRoot, 'does-not-exist'),
      activeTaskIds: new Set<string>(),
    });

    expect(result.removed).toBe(0);
    expect(result.errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// listOrphanWorktrees
// ---------------------------------------------------------------------------

describe('listOrphanWorktrees', () => {
  let worktreesRoot: string;
  let projectDir: string;
  const PROJECT_HASH = 'aabbccdd11223344';

  beforeEach(() => {
    worktreesRoot = mkdtempSync(join(tmpdir(), 'cleo-wt-list-'));
    projectDir = join(worktreesRoot, PROJECT_HASH);
    mkdirSync(join(projectDir, 'T1001'), { recursive: true });
    mkdirSync(join(projectDir, 'T1002'), { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(worktreesRoot, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it('returns orphan entries for task IDs not in activeTaskIds', () => {
    const result = listOrphanWorktrees(worktreesRoot, new Set(['T1001']));

    expect(result.length).toBe(1);
    expect(result[0]!.path).toBe(join(projectDir, 'T1002'));
  });

  it('returns empty array when all task IDs are active', () => {
    const result = listOrphanWorktrees(worktreesRoot, new Set(['T1001', 'T1002']));
    expect(result).toHaveLength(0);
  });

  it('returns empty array for non-existent worktreesRoot', () => {
    const result = listOrphanWorktrees(join(worktreesRoot, 'nope'), new Set<string>());
    expect(result).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// reclaimScratch (T15068)
// ---------------------------------------------------------------------------

describe('reclaimScratch', () => {
  let base: string;
  let repo: string;
  let root: string;
  const START = 'Thu Dec 18 08:00:00 2026';

  const git = (cwd: string, args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();

  /** A gate checkout in the scratch root, recorded as owned by `pid` started at {@link START}. */
  function gateCheckout(name: string, pid: number): string {
    const dir = join(root, name);
    git(repo, ['worktree', 'add', '-q', '--detach', dir, 'HEAD']);
    const now = Date.now();
    writeFileSync(
      `${dir}.json`,
      JSON.stringify({
        schemaVersion: 1,
        owner: 'tasks/gate-runner',
        purpose: 'gate-checkout',
        pid,
        host: hostname(),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 60_000).toISOString(),
        pidStart: START,
      }),
    );
    return dir;
  }

  const worktreeCount = (): number =>
    git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((l) => l.startsWith('worktree ')).length;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-reclaim-test-')));
    repo = join(base, 'repo');
    root = join(base, 'scratch');
    mkdirSync(repo);
    mkdirSync(root);
    git(repo, ['init', '-q', '-b', 'main']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('disposes of a checkout whose owner is dead, and its record', async () => {
    const dir = gateCheckout('tasks-gate-runner-gate-checkout-dead', 4_000_001);
    const result = await reclaimScratch({
      root,
      probe: () => ({ alive: false, startedAt: null }),
    });
    expect(result.disposedWorktrees).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.json`)).toBe(false);
    expect(worktreeCount()).toBe(1);
  });

  it('disposes of a checkout whose pid was reused by a process with another start time', async () => {
    const dir = gateCheckout('tasks-gate-runner-gate-checkout-reused', 4_000_002);
    const result = await reclaimScratch({
      root,
      probe: () => ({ alive: true, startedAt: 'Fri Dec 18 09:00:00 2026' }),
    });
    expect(result.disposedWorktrees).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps a checkout whose owner is alive with the recorded start time', async () => {
    const dir = gateCheckout('tasks-gate-runner-gate-checkout-live', 4_000_003);
    const result = await reclaimScratch({
      root,
      probe: () => ({ alive: true, startedAt: START }),
    });
    expect(result.disposedWorktrees).toEqual([]);
    expect(result.keptWorktrees).toEqual([{ path: dir, reason: 'owner pid 4000003 alive' }]);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(`${dir}.json`)).toBe(true);
  });

  it('keeps a checkout with no owner record', async () => {
    const dir = gateCheckout('tasks-gate-runner-gate-checkout-unrecorded', 4_000_004);
    rmSync(`${dir}.json`);
    backdateMtime(dir, 2 * 60 * 60 * 1000); // past the unrecorded grace, so the sweep holds it
    const result = await reclaimScratch({
      root,
      probe: () => ({ alive: false, startedAt: null }),
    });
    expect(result.keptWorktrees).toEqual([{ path: dir, reason: 'no owner record' }]);
    expect(existsSync(dir)).toBe(true);
  });

  it('reports without removing in a dry run', async () => {
    const dir = gateCheckout('tasks-gate-runner-gate-checkout-dry', 4_000_005);
    const result = await reclaimScratch({
      root,
      dryRun: true,
      probe: () => ({ alive: false, startedAt: null }),
    });
    expect(result.disposedWorktrees).toEqual([dir]);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(`${dir}.json`)).toBe(true);
    expect(worktreeCount()).toBe(2);
  });

  it('also removes expired plain scratch dirs (the sweep)', async () => {
    const plain = join(root, 'release-cut-changesets-x');
    mkdirSync(plain);
    writeFileSync(
      `${plain}.json`,
      JSON.stringify({
        schemaVersion: 1,
        owner: 'release/cut',
        purpose: 'changesets',
        pid: process.pid,
        host: hostname(),
        createdAt: new Date(0).toISOString(),
        expiresAt: new Date(1).toISOString(),
      }),
    );
    const result = await reclaimScratch({ root });
    expect(result.removed.map((r) => [r.path, r.reason])).toEqual([[plain, 'expired']]);
    expect(existsSync(plain)).toBe(false);
  });
});
