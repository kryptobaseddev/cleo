/**
 * The warm daemon's task-row cache (T15095): a write by another connection
 * between two warm reads is seen by the second read, a lapsed lease is seen
 * without any write, and a caller that mutates a result never changes what
 * the next read returns.
 *
 * @task T15095
 */

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDbPath } from '../sqlite.js';
import { setClaimClock } from '../task-claim.js';
import {
  disableTaskRowCache,
  enableTaskRowCache,
  taskRowCacheEnabled,
  taskRowCacheStats,
} from '../task-row-cache.js';
import { createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

describe('task-row cache (warm daemon)', () => {
  let env: TestDbEnv;
  /** A second connection to the same store: another process's writer. */
  let other: DatabaseSync;

  beforeEach(async () => {
    enableTaskRowCache();
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'first title', status: 'pending', priority: 'high' },
      { id: 'T002', title: 'second', status: 'pending', priority: 'medium' },
    ]);
    other = new DatabaseSync(getDbPath(env.tempDir));
    other.exec('PRAGMA busy_timeout = 5000');
  });

  afterEach(async () => {
    other.close();
    setClaimClock(null);
    disableTaskRowCache();
    await env.cleanup();
  });

  /** Title of T001 as `queryTasks` returns it. */
  async function titleOfT001(): Promise<string | undefined> {
    const { tasks } = await env.accessor.queryTasks({ summary: true });
    return tasks.find((t) => t.id === 'T001')?.title;
  }

  it('answers a repeated read from the cache', async () => {
    expect(taskRowCacheEnabled()).toBe(true);
    await titleOfT001();
    const before = taskRowCacheStats();
    expect(await titleOfT001()).toBe('first title');
    expect(taskRowCacheStats()?.hits).toBe((before?.hits ?? 0) + 1);
  });

  it('a write from another connection between two warm reads is seen by the second', async () => {
    expect(await titleOfT001()).toBe('first title');
    other.prepare('UPDATE tasks_tasks SET title = ? WHERE id = ?').run('written elsewhere', 'T001');
    expect(await titleOfT001()).toBe('written elsewhere');
    // And the fresh result is cached again under the new version.
    const before = taskRowCacheStats();
    expect(await titleOfT001()).toBe('written elsewhere');
    expect(taskRowCacheStats()?.hits).toBe((before?.hits ?? 0) + 1);
  });

  it('a lapsed lease reads as pending with no write in between', async () => {
    const start = Date.parse('2030-01-01T00:00:00.000Z');
    setClaimClock(() => start);
    other
      .prepare(
        'UPDATE tasks_tasks SET claimed_by_session = ?, claimed_by_agent = ?, claimed_at = ?, lease_expires_at = ? WHERE id = ?',
      )
      .run('ses_x', 'agent-x', '2030-01-01T00:00:00.000Z', '2030-01-01T00:10:00.000Z', 'T002');
    const status = async () =>
      (await env.accessor.queryTasks({ summary: true })).tasks.find((t) => t.id === 'T002')?.status;
    expect(await status()).toBe('active');
    expect(await status()).toBe('active');
    setClaimClock(() => start + 11 * 60_000);
    expect(await status()).toBe('pending');
  });

  it('a caller mutating a result does not change the next read', async () => {
    await env.accessor.queryTasks({ summary: true }); // miss: fills the cache
    const first = await env.accessor.queryTasks({ summary: true }); // hit
    const t1 = first.tasks.find((t) => t.id === 'T001');
    if (!t1) throw new Error('T001 missing');
    t1.title = 'mutated by caller';
    t1.labels?.push('leak');
    first.tasks.reverse();
    const second = await env.accessor.queryTasks({ summary: true });
    const again = second.tasks.find((t) => t.id === 'T001');
    expect(again?.title).toBe('first title');
    expect(again?.labels ?? []).not.toContain('leak');
    expect(second.tasks.map((t) => t.id)).toEqual(['T001', 'T002']);
  });
});
