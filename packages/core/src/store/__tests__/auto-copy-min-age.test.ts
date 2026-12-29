/**
 * Automatic store copies are at least an hour apart; copies before a risky
 * step and by hand are always made (T16331).
 *
 * @task T16331
 */

import { readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotAfterSessionEnd } from '../../sessions/session-end-snapshot.js';
import { createBackup } from '../../system/backup.js';
import { checkStoreSize } from '../../system/store-size-check.js';
import { formatBackupTimestamp } from '../backup-sidecar.js';
import { forceSafetyCheckpoint } from '../data-safety-central.js';
import {
  planMigrationSnapshot,
  writeMigrationSnapshot,
  writePreRepairSnapshot,
} from '../pre-repair-snapshot.js';
import { getNativeDb, resetDbState } from '../sqlite.js';
import { vacuumIntoBackup } from '../sqlite-backup.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

const HOUR = 60 * 60_000;
let env: TestDbEnv;
let dir: string;

beforeEach(async () => {
  env = await createTestDb();
  dir = join(env.cleoDir, 'backups', 'sqlite');
});

afterEach(async () => {
  resetDbState();
  await env.cleanup();
});

const automatic = (): string[] => readdirSync(dir).filter((f) => /^tasks-\d{8}-\d{6}\.db$/.test(f));
const sessionEnd = () => snapshotAfterSessionEnd(env.tempDir, { alwaysSnapshot: true });
/** Rename the only automatic copy so that it is `ageMs` old. */
const age = (ageMs: number): string => {
  const [file = ''] = automatic();
  const name = `tasks-${formatBackupTimestamp(new Date(Date.now() - ageMs))}.db`;
  renameSync(join(dir, file), join(dir, name));
  return name;
};

describe('minimum age between automatic copies (T16331)', () => {
  it('ten session ends in an hour make one copy; the skipped ones name it and its age', async () => {
    const results = [];
    for (let i = 0; i < 10; i++) results.push(await sessionEnd());

    const [only = '', ...more] = automatic();
    expect(more).toEqual([]);
    expect(results[0]?.snapshotted).toContain('tasks');
    for (const r of results.slice(1)) {
      expect(r?.snapshotted).not.toContain('tasks');
      const tasks = r?.recent?.find((c) => c.prefix === 'tasks');
      expect(tasks?.file).toBe(only);
      expect(tasks?.ageMs).toBeGreaterThanOrEqual(0);
      expect(tasks?.ageMs).toBeLessThan(HOUR);
    }
  });

  it('the per-write copy after the debounce is skipped too, without a lock', async () => {
    await sessionEnd();
    const recent = age(20 * 60_000);
    getNativeDb(env.tempDir)?.exec(
      "DELETE FROM tasks_schema_meta WHERE key = 'sqlite_snapshot_gate'",
    );
    const r = await vacuumIntoBackup({ cwd: env.tempDir });
    expect(r).toMatchObject({
      skipped: 'recent-copy',
      recent: [{ prefix: 'tasks', file: recent }],
    });
    expect(automatic()).toEqual([recent]);
  });

  it('a copy is made again once the last one is an hour old, or does not open', async () => {
    await sessionEnd();
    const old = age(HOUR + 60_000);
    expect((await sessionEnd())?.snapshotted).toContain('tasks');
    const fresh = automatic().find((f) => f !== old) ?? '';
    writeFileSync(join(dir, fresh), 'torn');
    expect((await sessionEnd())?.snapshotted).toContain('tasks');
  });

  it('a copy before an upgrade, repair or migration, and by hand, is never skipped', async () => {
    await sessionEnd();
    const db = getNativeDb(env.tempDir);
    if (!db) throw new Error('store not open');

    // `cleo upgrade` and every other guarded step.
    expect((await forceSafetyCheckpoint('upgrade', env.tempDir))?.snapshotted).toEqual(['tasks']);
    // Store repairs.
    expect((await vacuumIntoBackup({ cwd: env.tempDir, mode: 'required' }))?.snapshotted).toEqual([
      'tasks',
    ]);
    const store = join(env.cleoDir, 'cleo.db');
    const repair = writePreRepairSnapshot(db, store, 'test');
    const migration = writeMigrationSnapshot(db, planMigrationSnapshot(db, store), 'test');
    const byHand = await createBackup(env.tempDir);

    expect(
      readdirSync(join(env.cleoDir, 'backups')).map((f) => join(env.cleoDir, 'backups', f)),
    ).toContain(repair);
    expect(readdirSync(dir).map((f) => join(dir, f))).toContain(migration);
    expect(byHand.files).toContain('cleo.db');
  });

  it('doctor names the number and size of the automatic copies, not the ones by hand', async () => {
    await sessionEnd();
    await createBackup(env.tempDir);
    const check = await checkStoreSize(env.tempDir);
    expect(check.message).toMatch(/automatic copies: 1 \(\d+ MB\)/);
    expect(check.details).toMatchObject({ automaticCopies: 1 });
    expect(Number(check.details?.['automaticCopyBytes'])).toBeGreaterThan(0);
  });
});
