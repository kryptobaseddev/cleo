/** Native public-dispatch/domain explicit-use reporting and persisted receipts (T15117). */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryUsageReceipt } from '@cleocode/contracts';
import { describeOperation } from '@cleocode/core/dispatch/describe-operation';
import { captureProjectScope, worktreeScope } from '@cleocode/core/project-scope';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '@cleocode/core/store/dual-scope-db';
import { addGlobalObservation, getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { getBrainDb, getBrainNativeDb } from '@cleocode/core/store/memory-sqlite';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchRaw } from '../../adapters/cli.js';
import { MemoryHandler } from '../memory.js';

const PROJECT_ID = 'b4dc1054-2283-40e9-9adf-534bb17791be';
const FOREIGN_ID = '25e78576-d0d7-45d1-ab38-02fe2931781c';
let dir: string;
let project: string;
let db: DatabaseSync;

async function seedProject(root: string, identity: string, memoryId: string, taskId: string) {
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(join(root, '.cleo', 'project-id'), `${identity}\n`);
  return worktreeScope.run(captureProjectScope(root, undefined), async () => {
    await getBrainDb(root);
    const native = getBrainNativeDb(root);
    if (!native) throw new Error('Synthetic project store did not open');
    const now = new Date().toISOString();
    const insert = native.prepare(
      `INSERT INTO main.tasks_tasks (id, title, status, priority, type, parent_id, created_at, updated_at)
       VALUES (?, ?, 'pending', 'medium', ?, ?, ?, ?)`,
    );
    insert.run('T1', 'Usage fixture epic', 'epic', null, now, now);
    insert.run(taskId, 'Apply sourced memory', 'task', 'T1', now, now);
    await (await getBrainAccessor(root)).addObservation({
      id: memoryId,
      type: 'discovery',
      title: 'Source memory fixture',
      narrative: 'Retrieval and links alone do not establish memory application.',
      sourceType: 'agent',
      sourceConfidence: 'agent',
      verified: false,
    });
    return native;
  });
}

function usageCount(native = db): number {
  if (!native.prepare("SELECT 1 FROM sqlite_master WHERE name = 'brain_usage_log'").get()) return 0;
  return Number(native.prepare('SELECT COUNT(*) AS n FROM main.brain_usage_log').get()?.n);
}

function noWriteSnapshot(native = db) {
  const rows = (table: string) =>
    native.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)
      ? native.prepare(`SELECT * FROM main.${table}`).all()
      : null;
  return {
    usage: rows('brain_usage_log'),
    capture: rows('_sync_capture'),
    observations: rows('brain_observations'),
    tasks: rows('tasks_tasks'),
  };
}

beforeEach(async () => {
  const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
  if (!sandbox) throw new Error('Usage fixtures require the standard Vitest sandbox');
  expect(basename(sandbox)).toMatch(/^cleo-vitest-fork-/);
  expect(existsSync(join(sandbox, '.cleo-test-sandbox'))).toBe(true);
  expect(process.env.CLEO_TEST_ALLOW_PROJECT_DB).toBeUndefined();
  expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  dir = mkdtempSync(join(tmpdir(), 'cleo-memory-usage-'));
  project = join(dir, 'project');
  mkdirSync(join(dir, 'home'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  vi.stubEnv('CLEO_ROOT', project);
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  db = await seedProject(project, PROJECT_ID, 'O-local', 'T100');
  const global = getDualScopeNativeDb(await openDualScopeDb('global'));
  for (const [native, path] of [
    [db, join(project, '.cleo', 'cleo.db')],
    [global, join(dir, 'home', 'cleo.db')],
  ] as const) {
    expect(native.prepare('PRAGMA database_list').all()).toContainEqual(
      expect.objectContaining({ name: 'main', file: path }),
    );
  }
  expect(usageCount()).toBe(0);
});

afterEach(async () => {
  await closeAllDatabases();
  _resetDualScopeDbCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('explicit memory-use backend (T15117)', () => {
  it.each([
    true,
    false,
  ])('Public dispatch first used=%s report commits a source-bound receipt across reopen', async (used) => {
    const original = db
      .prepare('SELECT * FROM main.brain_observations WHERE id = ?')
      .get('O-local');
    const response = await dispatchRaw('mutate', 'memory', 'usage.report', {
      memoryId: 'O-local',
      taskId: 'T100',
      used,
    });
    expect(response.success).toBe(true);
    if (!response.success) throw new Error(response.error?.message ?? 'Usage report failed');
    const receipt = response.data as MemoryUsageReceipt;
    expect(receipt).toEqual({
      usageId: expect.any(Number),
      projectId: PROJECT_ID,
      projectRoot: project,
      memoryId: 'O-local',
      taskId: 'T100',
      used,
      outcome: 'unknown',
      createdAt: expect.any(String),
    });
    expect(usageCount()).toBe(1);
    expect(db.isTransaction).toBe(false);
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(db.isOpen).toBe(false);
    await getBrainDb(project);
    const reopened = getBrainNativeDb(project);
    if (!reopened) throw new Error('Synthetic project store did not reopen');
    expect(reopened === db).toBe(false);
    expect(
      reopened
        .prepare(
          'SELECT id, entry_id, task_id, used, outcome, created_at FROM main.brain_usage_log',
        )
        .all(),
    ).toEqual([
      {
        id: receipt.usageId,
        entry_id: 'O-local',
        task_id: 'T100',
        used: used ? 1 : 0,
        outcome: 'unknown',
        created_at: receipt.createdAt,
      },
    ]);
    expect(
      reopened.prepare('SELECT * FROM main.brain_observations WHERE id = ?').get('O-local'),
    ).toEqual(original);
    expect(
      reopened.prepare('SELECT status FROM main.tasks_tasks WHERE id = ?').get('T100'),
    ).toEqual({ status: 'pending' });
    const persisted = reopened
      .prepare('SELECT * FROM main.brain_usage_log WHERE id = ?')
      .get(receipt.usageId);
    expect(persisted).toMatchObject({ uid: expect.any(String), birth_fp: expect.any(String) });
    await closeAllDatabases();
    _resetDualScopeDbCache();
    expect(reopened.isOpen).toBe(false);
    await getBrainDb(project);
    expect(
      getBrainNativeDb(project)
        ?.prepare('SELECT * FROM main.brain_usage_log WHERE id = ?')
        .get(receipt.usageId),
    ).toEqual(persisted);
  });

  it('describes explicit true/false, unreported absence and unknown outcome', () => {
    const descriptor = describeOperation('memory.usage.report');
    expect(descriptor).toMatchObject({ gateway: 'mutate', sessionRequired: false });
    expect(descriptor?.description).toMatch(/unknown/i);
    expect(descriptor?.inputContract?.schema).toMatchObject({
      required: ['memoryId', 'taskId', 'used'],
      additionalProperties: false,
    });
    expect(descriptor?.outputContract?.fieldPointers).toContain('/data/used');
    expect(usageCount()).toBe(0);
  });

  it('omitted public-dispatch state refuses rather than recording unused', async () => {
    const before = noWriteSnapshot();
    const response = await dispatchRaw('mutate', 'memory', 'usage.report', {
      memoryId: 'O-local',
      taskId: 'T100',
    });
    expect(response.success).toBe(false);
    expect(noWriteSnapshot()).toEqual(before);
  });

  it('the direct domain path makes a first provider-agnostic unused report', async () => {
    const result = await new MemoryHandler().mutate('usage.report', {
      memoryId: 'O-local',
      taskId: 'T100',
      used: false,
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        projectId: PROJECT_ID,
        projectRoot: project,
        memoryId: 'O-local',
        taskId: 'T100',
        used: false,
        outcome: 'unknown',
      },
    });
    expect(usageCount()).toBe(1);
  });

  it.each([
    { name: 'missing state', params: { memoryId: 'O-local', taskId: 'T100' } },
    { name: 'string state', params: { memoryId: 'O-local', taskId: 'T100', used: 'false' } },
    { name: 'numeric state', params: { memoryId: 'O-local', taskId: 'T100', used: 0 } },
    { name: 'null state', params: { memoryId: 'O-local', taskId: 'T100', used: null } },
    { name: 'task-shaped memory', params: { memoryId: 'T100', taskId: 'T100', used: true } },
    {
      name: 'criterion-shaped memory',
      params: { memoryId: 'T100.AC1', taskId: 'T100', used: true },
    },
    { name: 'unknown memory', params: { memoryId: 'O-missing', taskId: 'T100', used: true } },
    { name: 'missing task', params: { memoryId: 'O-local', used: true } },
    { name: 'malformed task', params: { memoryId: 'O-local', taskId: 'not-a-task', used: true } },
    { name: 'unknown task', params: { memoryId: 'O-local', taskId: 'T999', used: true } },
    {
      name: 'claimed outcome',
      params: { memoryId: 'O-local', taskId: 'T100', used: true, outcome: 'success' },
    },
    {
      name: 'foreign scope override',
      params: { memoryId: 'O-local', taskId: 'T100', used: true, scope: 'global' },
    },
  ])('refuses $name before any usage write', async ({ params }) => {
    const before = noWriteSnapshot();
    const result = await new MemoryHandler().mutate('usage.report', params);
    expect(result.success).toBe(false);
    expect(noWriteSnapshot()).toEqual(before);
  });

  it.each([
    'task',
    'project memory',
    'global memory',
  ])('refuses a foreign %s before any usage write', async (kind) => {
    const foreign = await seedProject(join(dir, 'foreign'), FOREIGN_ID, 'O-foreign', 'T200');
    await addGlobalObservation({
      id: 'O-global-only',
      type: 'discovery',
      title: 'Global fixture',
      narrative: 'Only global source memory',
      contentHash: 'global-fixture',
      sourceType: 'agent',
      agent: null,
      sourceConfidence: 'agent',
      verified: false,
      qualityScore: 0.5,
      createdAt: '2026-01-01 00:00:00',
    });
    const memoryId =
      kind === 'task' ? 'O-local' : kind === 'project memory' ? 'O-foreign' : 'O-global-only';
    const before = noWriteSnapshot();
    const foreignBefore = noWriteSnapshot(foreign);
    const result = await new MemoryHandler().mutate('usage.report', {
      memoryId,
      taskId: kind === 'task' ? 'T200' : 'T100',
      used: true,
    });
    expect(result.success).toBe(false);
    expect(noWriteSnapshot()).toEqual(before);
    expect(noWriteSnapshot(foreign)).toEqual(foreignBefore);
  });

  it('retrieval and linking alone leave utility unreported', async () => {
    const handler = new MemoryHandler();
    expect((await handler.query('fetch', { ids: ['O-local'] })).success).toBe(true);
    expect((await handler.mutate('link', { entryId: 'O-local', taskId: 'T100' })).success).toBe(
      true,
    );
    expect(usageCount()).toBe(0);
  });
});
