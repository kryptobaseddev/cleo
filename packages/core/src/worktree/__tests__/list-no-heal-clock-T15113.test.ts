/**
 * T15113 AC1: `cleo worktree list` reads owning task statuses without running
 * `openDualScopeDb` / `syncOpenPass` / `healClock`.
 *
 * @task T15113
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { openCleoDbSnapshot } from '../../store/open-cleo-db.js';
import { getDbPath, getNativeTasksDb, resetDbState } from '../../store/sqlite.js';
import { loadClock, storeClock, withImmediateTransaction } from '../../store/sync/clock-store.js';
import { encodeHlc } from '../../store/sync/hlc.js';
import { ensureSyncSchema } from '../../store/sync/schema.js';
import { loadOwningTaskStatuses } from '../list.js';

describe('loadOwningTaskStatuses avoids healClock on worktree list (T15113)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Done worktree task', status: 'done', priority: 'medium' },
      { id: 'T002', title: 'Open worktree task', status: 'pending', priority: 'medium' },
    ]);
  });

  afterEach(async () => {
    resetDbState();
    await env.cleanup();
  });

  it('reads task statuses through the read-only snapshot without opening getDb or healing _sync_clock', async () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('expected native tasks db in fixture');
    ensureSyncSchema(db);
    const replica = '0192f1c2-0000-7000-8000-00000000000a';
    const stalePhys = Date.UTC(2026, 0, 1, 0, 0, 0);
    const aheadHlc = encodeHlc({ phys: stalePhys + 60_000, ctr: 5, replica });
    withImmediateTransaction(db, () => {
      storeClock(db, { phys: stalePhys, ctr: 0, replica });
    });
    db.prepare(
      "INSERT INTO _sync_op (txn, idx, tbl, uid, o, hlc, body) VALUES ('t:stale', 0, 'tasks_tasks', 'u1', 'I', ?, '{}')",
    ).run(aheadHlc);

    // Close the in-process handle so loadOwningTaskStatuses runs cold as `cleo worktree list` does.
    resetDbState();
    expect(getNativeTasksDb(env.tempDir)).toBeNull();

    const result = await loadOwningTaskStatuses(['T001', 'T002'], env.tempDir);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error('expected success');
    expect(result.data.get('T001')).toBe('done');
    expect(result.data.get('T002')).toBe('pending');

    // Cold read-only snapshot never opened the full dual-scope handle and never healed _sync_clock.
    expect(getNativeTasksDb(env.tempDir)).toBeNull();
    const snap = openCleoDbSnapshot(getDbPath(env.tempDir), { readOnly: true });
    try {
      expect(loadClock(snap.db, replica)).toEqual({ phys: stalePhys, ctr: 0, replica });
    } finally {
      snap.close();
    }
  });
});
