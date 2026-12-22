/**
 * A merge sweep started from a CLEO worktree never writes under that worktree
 * (T15505). Worker shells export `CLEO_WORKTREE_ROOT`, so `getProjectRoot()`
 * named the worktree and the sweep took it as its store root. When the worktree
 * was disposed while the detached sweep ran, the sweep's next store open
 * created `<worktree>/.cleo/cleo.db` and its state write added
 * `merge-sweep.json`: an unregistered folder that blocked reprovisioning.
 *
 * Real git repository and linked worktree; `gh` is injected.
 *
 * @task T15505
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MergedPrRecord } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { addTask } from '../add.js';
import {
  type MergeCloseDeps,
  mergeSweepChildEnv,
  mergeSweepStoreRoot,
  sweepMergedClosures,
} from '../merge-close.js';

let env: TestDbEnv;
let main: string;
let worktree: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_DIR: undefined } });

beforeEach(async () => {
  env = await createTestDb();
  main = env.tempDir;
  // A real repository in place of the helper's empty `.git/` marker.
  rmSync(join(main, '.git'), { recursive: true, force: true });
  git(main, 'init', '-q');
  git(
    main,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
  worktree = join(main, '..', `${main.split('/').pop()}-wt`);
  git(main, 'worktree', 'add', '-q', '-b', 'task/T1', worktree);
  // The worktree's tracked `.cleo/` files.
  mkdirSync(join(worktree, '.cleo'), { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetDbState();
  rmSync(worktree, { recursive: true, force: true });
  await env.cleanup();
});

let merged: MergedPrRecord;

/** A store task the merged PR closes, so the sweep reads and writes the store after disposal. */
async function seedMerged(): Promise<string> {
  const { task } = await addTask(
    {
      title: 'retired worktree fixture',
      description: 'seeded fixture for the merge sweep',
      forceDuplicate: true,
      acceptance: ['only criterion'],
      skipContainmentInvariant: true,
    },
    main,
    env.accessor,
  );
  merged = { ...template, body: `Closes: ${task.id} AC1` };
  return task.id;
}

const template: MergedPrRecord = {
  number: 7,
  body: '',
  mergedAt: '2026-12-22T17:30:00Z',
  headRefOid: 'a'.repeat(40),
  mergeCommitSha: 'b'.repeat(40),
  statusCheckRollup: [
    { name: 'CI', workflowName: 'CI', conclusion: 'SUCCESS', status: 'COMPLETED' },
  ],
};

/** `gh` stand-ins; `onList` runs while the sweep is between its start and its writes. */
function deps(onList: () => void = () => undefined): MergeCloseDeps {
  return {
    listMergedPrs: async () => {
      onList();
      return [merged];
    },
    viewPr: async () => merged,
    comment: async () => true,
    requiredChecks: async () => ['CI'],
    ghAvailable: async () => true,
    record: async () => ({ ok: true }),
    complete: async () => ({ ok: true }),
    listLabelledIssues: async () => [],
    closeIssue: async () => true,
    mergeCiRun: async () => ({ runId: 1, status: 'completed', conclusion: 'success' }),
    rerunRun: async () => true,
    canRerun: () => false,
    listOpenPrs: async () => [],
    getStatus: async () => null,
    setStatus: async () => true,
    repoTargets: async () => ({ gh: 'o/r', store: 'o/r' }),
  };
}

/** Dispose the worktree the way a merged task's cleanup does: directory gone, git entry pruned. */
function dispose(): void {
  rmSync(worktree, { recursive: true, force: true });
  git(main, 'worktree', 'prune');
}

describe('merge sweep and a retired worktree (T15505)', () => {
  it('a sweep given a worktree path keeps every write in the main checkout', async () => {
    await seedMerged();
    expect(mergeSweepStoreRoot(worktree)).toBe(main);
    const result = await sweepMergedClosures(worktree, { force: true }, deps());
    expect(result.swept).toBe(true);
    expect(existsSync(join(main, '.cleo', 'merge-sweep.json'))).toBe(true);
    expect(readdirSync(join(worktree, '.cleo'))).toEqual([]);
  });

  it('a worktree disposed mid-sweep is not recreated, and the refusal audit lands in the main store', async () => {
    const id = await seedMerged();
    const result = await sweepMergedClosures(worktree, { force: true }, deps(dispose));
    expect(result.swept).toBe(true);
    expect(existsSync(worktree)).toBe(false);
    // What the sweep recorded about the task is in the project store.
    const rows = await env.accessor.queryAuditLog({ taskIds: [id] });
    expect(rows.length).toBeGreaterThan(0);
    // The path is free: provisioning the same task path again succeeds at once.
    git(main, 'worktree', 'add', '-q', '-b', 'task/T1-again', worktree);
    expect(existsSync(join(worktree, '.git'))).toBe(true);
  });

  it('a sweep started on an already-removed path writes nothing anywhere', async () => {
    await seedMerged();
    dispose();
    expect(mergeSweepStoreRoot(worktree)).toBeNull();
    const result = await sweepMergedClosures(worktree, { force: true, prNumbers: [7] }, deps());
    expect(result.swept).toBe(false);
    expect(result.skippedReason).toMatch(/no CLEO project/);
    expect(existsSync(worktree)).toBe(false);
  });

  it('the residue of a removed worktree attracts no sweep write', async () => {
    await seedMerged();
    // The worker shell's scope is what names this path a worktree once its gitlink is gone.
    vi.stubEnv('CLEO_WORKTREE_ROOT', worktree);
    dispose();
    mkdirSync(join(worktree, '.cleo', 'logs'), { recursive: true });
    writeFileSync(join(worktree, '.cleo', 'project-info.json'), '{"projectId":"p"}');
    writeFileSync(join(worktree, '.cleo', 'logs', 'session-end-snapshot.log'), '{}\n');
    expect(mergeSweepStoreRoot(worktree)).toBeNull();
    const result = await sweepMergedClosures(worktree, { force: true, prNumbers: [7] }, deps());
    expect(result.swept).toBe(false);
    expect(readdirSync(join(worktree, '.cleo')).sort()).toEqual(['logs', 'project-info.json']);
    expect(readdirSync(join(worktree, '.cleo', 'logs'))).toEqual(['session-end-snapshot.log']);
  });

  it('the detached child does not inherit the worker shell worktree scope', () => {
    const child = mergeSweepChildEnv({
      PATH: '/usr/bin',
      CLEO_WORKTREE_ROOT: worktree,
      CLEO_PROJECT_HASH: 'h',
      CLEO_WORKTREE_BRANCH: 'task/T1',
    });
    expect(child).not.toHaveProperty('CLEO_WORKTREE_ROOT');
    expect(child).not.toHaveProperty('CLEO_PROJECT_HASH');
    expect(child).not.toHaveProperty('CLEO_WORKTREE_BRANCH');
    expect(child['PATH']).toBe('/usr/bin');
  });
});
