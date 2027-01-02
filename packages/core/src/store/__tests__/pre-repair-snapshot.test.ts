/**
 * The global store is copied before it migrates (T15931), by the code that copies a project store
 * (T14268, `pre-migration-snapshot.test.ts`). Each test has a CLEO_HOME and a HOME of its own.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreBackupById } from '../../system/backup.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
  resolveDualScopeDbPath,
} from '../dual-scope-db.js';
import { planMigrationSnapshot, writeMigrationSnapshot } from '../pre-repair-snapshot.js';
import { runRacingChildren } from './race-store-children.js';

/** The newest global migration that adds a column: undone, it is pending again. */
const PENDING = '20261225130000_t15770-lesson-successor';
const COPY = /^cleo\.db\.migration-\d{8}-\d{6}(-\d+)?$/;
const DIST = fileURLToPath(new URL('../../../dist/store/dual-scope-db.js', import.meta.url));

let root: string;
let store: string;
let backups: string;

const copies = (): string[] =>
  existsSync(backups) ? readdirSync(backups).filter((name) => COPY.test(name)) : [];

/** Run a read or a write on a store file without the code under test. */
function raw<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const migrated = (path: string): boolean =>
  raw(path, (db) =>
    db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .all('brain_observations')
      .some((column) => column['name'] === 'superseded_by'),
  );

const titles = (path: string) =>
  raw(path, (db) => db.prepare('SELECT title FROM brain_observations ORDER BY id').all()).map(
    (row) => row['title'],
  );

/** Make the store one an older version left: a row of its own, and one migration not run yet. */
async function olderStore(): Promise<void> {
  await openDualScopeDb('global');
  _resetDualScopeDbCache();
  raw(store, (db) => {
    db.exec(
      `INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at)
       VALUES ('G-1', 'context', 'kept', 'global', 'h1', 'agent', 0.7, '2026-10-05 10:00:00')`,
    );
    db.exec('ALTER TABLE brain_observations DROP COLUMN superseded_by');
    db.prepare('DELETE FROM __drizzle_migrations WHERE name = ?').run(PENDING);
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cleo-global-premigrate-'));
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('CLEO_HOME', join(root, 'cleo-home'));
  _resetDualScopeDbCache();
  store = resolveDualScopeDbPath('global');
  expect(store.startsWith(join(root, 'cleo-home'))).toBe(true);
  backups = join(dirname(store), 'backups', 'sqlite');
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  if (existsSync(backups)) chmodSync(backups, 0o755);
  rmSync(root, { recursive: true, force: true });
});

describe('the global store before a migration (T15931)', () => {
  it('copies it once, before the first change, and not when nothing is pending', async () => {
    await olderStore();
    expect(copies()).toEqual([]);

    await openDualScopeDb('global');
    expect(migrated(store)).toBe(true);
    const [copy] = copies();
    expect(copies()).toHaveLength(1);
    expect(migrated(join(backups, copy ?? ''))).toBe(false);
    expect(titles(join(backups, copy ?? ''))).toEqual(['kept']);

    _resetDualScopeDbCache();
    await openDualScopeDb('global');
    expect(copies()).toEqual([copy]);
  });

  it('can be restored by its id', async () => {
    await olderStore();
    const db = getDualScopeNativeDb(await openDualScopeDb('global'));
    db.exec("UPDATE brain_observations SET title = 'changed after the update'");
    _resetDualScopeDbCache();
    const backupId = (copies()[0] ?? '').slice('cleo.db.'.length);
    const result = await restoreBackupById(root, { backupId, scope: 'global', cwd: root });
    expect(result.store).toMatchObject({ restored: true, scope: 'global', target: store });
    expect(titles(store)).toEqual(['kept']);
  });

  it('takes one copy for several opens at once', async () => {
    await olderStore();
    const handles = await Promise.all(
      [1, 2, 3].map(() => openDualScopeDb('global', undefined, { dedicated: true })),
    );
    for (const handle of handles) handle.close();
    expect(migrated(store)).toBe(true);
    expect(copies()).toHaveLength(1);
  });

  it.skipIf(!existsSync(DIST))('takes one copy for several processes at once', async () => {
    await olderStore();
    const script = `(async () => {
      const { openDualScopeDb } = await import(${JSON.stringify(pathToFileURL(DIST).href)});
      await waitForGo();
      await openDualScopeDb('global');
      process.exit(0);
    })().catch((error) => { console.error(error); process.exit(2); });`;
    const child = { script, env: { ...process.env } };
    await runRacingChildren([child, child, child], join(root, 'race'));
    expect(migrated(store)).toBe(true);
    expect(copies()).toHaveLength(1);
  });

  it('does not migrate without a copy, says what to do, and goes on once that is done', async () => {
    await olderStore();
    mkdirSync(dirname(backups), { recursive: true });
    writeFileSync(backups, 'in the way');
    // A migration that only adds a column: a project store would go on with a warning.
    await expect(openDualScopeDb('global')).rejects.toThrow(
      /without a pre-migration snapshot: .*backups.*The store was not changed.*make the backup folder writable, then run the same command again/,
    );
    _resetDualScopeDbCache();
    expect(migrated(store)).toBe(false);
    expect(titles(store)).toEqual(['kept']);

    rmSync(backups);
    await openDualScopeDb('global');
    expect(migrated(store)).toBe(true);
    expect(copies()).toHaveLength(1);
  });

  it('leaves no part of a copy behind when the disk is full, and keeps the good one', async () => {
    await openDualScopeDb('global');
    _resetDualScopeDbCache();
    raw(store, (db) => {
      const good = writeMigrationSnapshot(db, planMigrationSnapshot(db, store), 'good');
      const plan = planMigrationSnapshot(db, store);
      expect(plan.snapshotPath).not.toBe(good);
      const before = readdirSync(backups).sort();

      expect(() => writeMigrationSnapshot(db, { ...plan, availableBytes: 1 }, 'x')).toThrow(
        /not enough free space for the snapshot: \d+ bytes needed, 1 free under/,
      );
      // The space runs out during the copy.
      const full = {
        exec: (sql: string) => {
          writeFileSync(/VACUUM INTO '(.+)'/.exec(sql)?.[1] ?? '', 'half a copy');
          throw new Error('database or disk is full');
        },
      } as Pick<DatabaseSync, 'exec'> as DatabaseSync;
      expect(() => writeMigrationSnapshot(full, plan, 'x')).toThrow('disk is full');
      expect(readdirSync(backups).sort()).toEqual(before);
    });
  });

  it('keeps ten copies at most, the new one among them', async () => {
    await olderStore();
    mkdirSync(backups, { recursive: true });
    for (let day = 1; day <= 12; day++) {
      const id = `migration-202601${String(day).padStart(2, '0')}-100000`;
      writeFileSync(join(backups, `cleo.db.${id}`), readFileSync(store));
      const at = new Date(2026, 0, day, 10);
      utimesSync(join(backups, `cleo.db.${id}`), at, at);
      const sidecar = { backupId: id, type: 'migration', timestamp: at, files: ['cleo.db'] };
      writeFileSync(join(backups, `${id}.meta.json`), JSON.stringify(sidecar));
    }
    await openDualScopeDb('global');
    expect(copies().length).toBeLessThanOrEqual(10);
    expect(copies().filter((name) => !name.includes('migration-202601'))).toHaveLength(1);
  });
});
