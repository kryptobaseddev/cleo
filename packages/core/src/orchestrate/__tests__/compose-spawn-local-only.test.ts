/**
 * composeSpawnForTask carries the approved --local-only opt-out into the worker prompt
 * (T14775 AC3, review of #3097): the prompt must stop telling the worker to publish.
 *
 * @task T14775
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeSpawnForTask, createTask, getDb } from '@cleocode/core/internal';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cleo-local-only-'));
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(join(root, '.cleo'), { recursive: true });
  await getDb(root);
  const seed = (task: Record<string, unknown>) =>
    createTask(task as unknown as Parameters<typeof createTask>[0], root);
  await seed({
    id: 'T9320',
    title: 'local-only epic',
    status: 'active',
    priority: 'high',
    createdAt: '2026-04-17T00:00:00Z',
    updatedAt: null,
  });
  await seed({
    id: 'T9321',
    title: 'local-only worker with explicit files',
    status: 'pending',
    priority: 'medium',
    parentId: 'T9320',
    files: ['packages/cleo/src/sample.ts'],
    createdAt: '2026-04-17T00:00:00Z',
    updatedAt: null,
  });
});

afterEach(async () => {
  try {
    const { closeAllDatabases } = await import('@cleocode/core/internal');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

const opts = (extra: Record<string, unknown> = {}) => ({
  worktreePath: join(root, 'wt', 'T9321'),
  worktreeBranch: 'task/T9321',
  ...extra,
});

describe('composeSpawnForTask and --local-only (T14775 AC3)', () => {
  it('tells the worker to publish when no opt-out is given', async () => {
    const payload = await composeSpawnForTask('T9321', root, opts());
    expect(payload.prompt).toContain('PUBLISH YOUR WORK');
    expect(payload.prompt).not.toContain('LOCAL-ONLY SPAWN');
  });

  it('an approved local-only opt-out replaces the publish instruction with its reason', async () => {
    const payload = await composeSpawnForTask(
      'T9321',
      root,
      opts({ localOnly: { reason: 'offline demo laptop, nothing to push' } }),
    );
    expect(payload.prompt).toContain(
      'LOCAL-ONLY SPAWN (reason: offline demo laptop, nothing to push)',
    );
    expect(payload.prompt).not.toContain('PUBLISH YOUR WORK');
  });

  it('T15353 AC5: a worker without a worktree gets the local text only when there is no remote', async () => {
    execFileSync('git', ['init', '-q', root]);
    const local = (await composeSpawnForTask('T9321', root)).prompt;
    expect(local).toContain('Local-only work (no push, no PR)');
    expect(local).not.toContain('push it, and open a PR whose body');

    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://example.invalid/r.git']);
    expect((await composeSpawnForTask('T9321', root)).prompt).toContain(
      'push it, and open a PR whose body',
    );
  });
});
