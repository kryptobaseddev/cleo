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
import { setCaptureEnabled } from '../../store/sync/capture.js';
import { markSyncDisabled } from '../../store/sync/disable.js';
import { setSyncFlag } from '../../store/sync/flags.js';
import { genesisPreconditions } from '../../store/sync/genesis.js';
import { activeReplica, rebindReplica } from '../../store/sync/replica.js';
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
