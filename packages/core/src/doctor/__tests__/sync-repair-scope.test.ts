/**
 * `cleo doctor sync-journal --scope global` (T15146): the global store's
 * suspect tables can be repaired, and the genesis refusal names the command
 * that repairs the store it refused.
 *
 * @task T15146
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDeviceIdCacheForTests } from '../../llm/stable-device-id.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import {
  dropCaptureTriggers,
  installCaptureTriggers,
  setCaptureEnabled,
} from '../../store/sync/capture.js';
import { markSyncDisabled } from '../../store/sync/disable.js';
import { setSyncFlag } from '../../store/sync/flags.js';
import { genesisPreconditions } from '../../store/sync/genesis.js';
import { activeReplica, rebindReplica } from '../../store/sync/replica.js';
import { markSuspect } from '../../store/sync/structural.js';
import { runSyncRepair } from '../sync-repair.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
const SUSPECT = 'suspect:nexus_audit_log';

let dir: string;
let home: string;

/** The global store, bound to a replica by a live open with capture and seal on. */
async function globalStore(): Promise<DatabaseSync> {
  const path = join(home, 'cleo.db');
  const first = getDualScopeNativeDb(await openDualScopeDbAtPath('global', path));
  setCaptureEnabled(first, 'global', true, { schemaRoot: SYNC_SCHEMA });
  _resetDualScopeDbCache();
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('global', path));
  expect(activeReplica(db, 'global')?.replicaId).toBeDefined();
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  return db;
}

const suspectKeys = (db: DatabaseSync): string[] =>
  (
    db.prepare("SELECT key FROM _sync_meta WHERE key LIKE 'suspect:%'").all() as Array<{
      key: string;
    }>
  ).map((r) => r.key);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-sync-repair-scope-'));
  home = join(dir, 'cleo');
  mkdirSync(home, { recursive: true });
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('XDG_STATE_HOME', join(dir, 'state'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  _resetDeviceIdCacheForTests();
});

afterEach(() => {
  _resetDualScopeDbCache();
  _resetDeviceIdCacheForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('cleo doctor sync-journal --scope global (T15146)', () => {
  it('the genesis refusal of a suspect global table names --scope global', async () => {
    const db = await globalStore();
    db.prepare("INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, 'x', 'x')").run(SUSPECT);
    expect(genesisPreconditions(db, { scope: 'global', env: {}, allowUnreleased: true })).toMatch(
      /suspect tables \(nexus_audit_log\): run `cleo doctor sync-journal --repair --scope global` first/,
    );
  });

  it('plans and repairs the global store with no project, clearing its suspect mark', async () => {
    const db = await globalStore();
    db.prepare("INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, 'x', 'x')").run(SUSPECT);

    const plan = await runSyncRepair(undefined, { scope: 'global' });
    expect(plan.syncDisabled).toBeNull();
    markSyncDisabled(db, { by: 'agent-a', reason: 'large backlog' });
    const off = await runSyncRepair(undefined, { scope: 'global' });
    expect(off.syncDisabled).toMatchObject({ by: 'agent-a', reason: 'large backlog' });
    expect(plan.dbPath).toBe(join(home, 'cleo.db'));
    expect(plan.report.tables.map((t) => t.table)).toEqual(['nexus_audit_log']);
    expect(suspectKeys(db)).toEqual([SUSPECT]);

    const repaired = await runSyncRepair(undefined, { scope: 'global', repair: true });
    expect(repaired.report.refused).toBeNull();
    expect(repaired.suspect).toEqual([]);
    expect(suspectKeys(db)).toEqual([]);
    const refused = genesisPreconditions(db, { scope: 'global', env: {}, allowUnreleased: true });
    expect(refused ?? '').not.toMatch(/suspect/);
  });

  it('brings lost rows back, or sends exactly the deletions somebody confirmed (T16720)', async () => {
    const db = await globalStore();
    const ids = () =>
      db.prepare("SELECT id FROM nexus_audit_log WHERE id LIKE 'lost-%' ORDER BY id").all();
    db.exec(`INSERT INTO nexus_audit_log (id, timestamp, action) VALUES
      ('lost-1', '2026-12-01T00:00:00.000Z', 'proof'), ('lost-2', '2026-12-01T00:00:00.000Z', 'proof')`);
    const all = ids();
    const run = (o: { repair?: boolean; deleteMissing?: number } = {}) =>
      runSyncRepair(undefined, { scope: 'global', repair: true, ...o });
    markSuspect(db, 'global', ['nexus_audit_log']);
    expect((await run()).suspect).toEqual([]);
    const lose = (): void => {
      dropCaptureTriggers(db);
      db.exec("DELETE FROM nexus_audit_log WHERE id LIKE 'lost-%'");
      installCaptureTriggers(db, 'global');
      markSuspect(db, 'global', ['nexus_audit_log']);
    };
    const deletes = () => db.prepare("SELECT count(*) AS n FROM _sync_op WHERE o = 'D'").get()?.n;

    lose();
    expect((await run({ repair: false })).report.tables[0]?.counts.missing).toBe(2);
    const wrong = await run({ deleteMissing: 1 });
    expect(wrong.report.refused).toMatch(/^2 missing row\(s\) exist nowhere else, not 1/);
    expect([ids(), suspectKeys(db), deletes()]).toEqual([[], [SUSPECT], 0]);

    const back = await run();
    expect(back.restored.map((t) => [t.table, t.uids.length])).toEqual([['nexus_audit_log', 2]]);
    expect(back.report.tables[0]).toMatchObject({ counts: { missing: 0 }, cleared: true });
    expect([ids(), suspectKeys(db), deletes()]).toEqual([all, [], 0]);
    expect((await run({ deleteMissing: 2 })).report.refused).toMatch(/^0 missing row\(s\)/);

    lose();
    const gone = await run({ deleteMissing: 2 });
    expect(gone.restored).toEqual([]);
    expect(gone.report.tables[0]).toMatchObject({ counts: { deletes: 2, missing: 0 } });
    expect([ids(), suspectKeys(db), deletes()]).toEqual([[], [], 2]);
  });

  it('names the replicas an older CLEO replaced because the undo was full (T16418)', async () => {
    const db = await globalStore();
    const rebind = (reason: 'undo-budget' | 'device-reenrolled') =>
      rebindReplica(db, { dbPath: join(home, 'cleo.db'), scope: 'global', mode: 'live' }, reason);
    const old = rebind('undo-budget');
    rebind('device-reenrolled');
    const { undoBudgetRebinds } = await runSyncRepair(undefined, { scope: 'global' });
    expect(undoBudgetRebinds).toEqual([
      { from: old.previousReplicaId, to: old.replicaId, at: expect.any(String) },
    ]);
  });
});
