/**
 * The global store is copied before it migrates (T15931), by the code that copies a project store
 * (T14268, `pre-migration-snapshot.test.ts`). Each test has a CLEO_HOME and a HOME of its own.
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
import { fingerprintTable } from '../migration-safety.js';
import {
  nameCopy,
  OPEN_TABLES,
  planMigrationSnapshot,
  syncCopy,
  writeMigrationSnapshot,
} from '../pre-repair-snapshot.js';
import { repairStore } from '../repair-store.js';
import { WRITER_LEASES_TABLE } from '../writer-lease-schema.js';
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
      /without a pre-migration snapshot: .*backups.*No migration ran.*make the backup folder writable, then run the same command again/,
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

  it('says that the backup folder is a link whose target is gone', async () => {
    await olderStore();
    symlinkSync(join(root, 'unplugged'), dirname(backups));
    await expect(openDualScopeDb('global')).rejects.toThrow(
      `${dirname(backups)} is a link to ${join(root, 'unplugged')}, which does not exist`,
    );
  });

  it('removes half a copy of a dead process before it measures the space, not one being made', async () => {
    await olderStore();
    mkdirSync(backups, { recursive: true });
    const dead = `cleo.db.tmp-${spawnSync(process.execPath, ['-e', '']).pid}`;
    const living = `cleo.db.tmp-${process.ppid}`;
    for (const name of [dead, living]) writeFileSync(join(backups, name), 'half a copy');
    await openDualScopeDb('global');
    expect(readdirSync(backups)).not.toContain(dead);
    expect(readdirSync(backups)).toContain(living);
  });

  it('accepts a folder that cannot sync, and one short refusal of the name on Windows', () => {
    const file = join(root, 'copy');
    writeFileSync(file, 'copy');
    const refuse = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    expect(() => syncCopy(file, refuse('ENOTSUP'))).not.toThrow();
    expect(() => syncCopy(file, refuse('EIO'))).toThrow('EIO');

    const rename = vi.fn().mockImplementationOnce(refuse('EPERM'));
    nameCopy('a', 'b', rename, 'win32');
    expect(rename).toHaveBeenCalledTimes(2);
    expect(() => nameCopy('a', 'b', vi.fn(refuse('EPERM')), 'win32')).toThrow('EPERM');
    const once = vi.fn(refuse('EPERM'));
    expect(() => nameCopy('a', 'b', once, 'linux')).toThrow('EPERM');
    expect(once).toHaveBeenCalledTimes(1);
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

describe.each([
  'global',
  'project',
] as const)('a migration of the %s store that keeps failing (T15931, T16837)', (scope) => {
  // A table of another shape in the way of a migration, whose index fails on it until it is gone.
  const [migration, table] =
    scope === 'global'
      ? ['20261219170000_t15167-office', 'office']
      : ['20261226070000_t15869-goal-wait-store', 'tasks_goal_wait'];
  let project: string;
  let file: string;
  let dir: string;

  const open = async () => {
    try {
      await (scope === 'global' ? openDualScopeDb('global') : openDualScopeDb('project', project));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      _resetDualScopeDbCache();
    }
  };
  const made = () => readdirSync(dir).filter((name) => COPY.test(name) && !name.includes('-2020'));

  beforeEach(async () => {
    project = join(root, 'project');
    mkdirSync(join(project, '.cleo'), { recursive: true });
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    file = scope === 'global' ? store : resolveDualScopeDbPath('project', project);
    expect(file.startsWith(root)).toBe(true);
    dir = join(dirname(file), 'backups', 'sqlite');
    expect(await open()).toBeNull();
    raw(file, (db) => {
      db.exec(`DROP TABLE ${table}; CREATE TABLE ${table} (in_the_way TEXT)`);
      db.prepare('DELETE FROM __drizzle_migrations WHERE name = ?').run(migration);
    });
    // Eleven older copies, one more than the rotation keeps, and one made by hand.
    mkdirSync(dir, { recursive: true });
    for (let day = 10; day <= 20; day++) plant(`migration-202001${day}-100000`, 'migration');
    plant('snapshot-20200101-100000', 'snapshot');
  });

  function plant(id: string, type: string): void {
    const at = new Date('2020-01-01T10:00:00Z');
    writeFileSync(join(dir, `cleo.db.${id}`), 'older');
    utimesSync(join(dir, `cleo.db.${id}`), at, at);
    const sidecar = { backupId: id, type, timestamp: at, files: ['cleo.db'] };
    writeFileSync(join(dir, `${id}.meta.json`), JSON.stringify(sidecar));
  }

  it('makes one copy for five failing commands, rotates nothing away and names the copy', async () => {
    const before = readdirSync(dir);
    const messages: (string | null)[] = [];
    for (let run = 0; run < 5; run++) messages.push(await open());
    expect(made()).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(before));
    const id = (made()[0] ?? '').slice('cleo.db.'.length);
    for (const message of messages) {
      expect(message).toContain(`kept as backup ${id}`);
      expect(message).toContain(
        `cleo restore backup${scope === 'global' ? ' --scope global' : ''} --id ${id}`,
      );
    }

    // The store is usable without the copy too: nothing of the failed migration stayed.
    expect(raw(file, (db) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual([]);
    raw(file, (db) => db.exec(`INSERT INTO ${table} VALUES ('after the failure')`));
    const restored = await restoreBackupById(project, { backupId: id, scope, cwd: project });
    expect(restored.store).toMatchObject({ restored: true, scope });
    // This process still runs, and the copy was made under its lock: nothing waits for that.
    expect(raw(file, (db) => db.prepare(`SELECT * FROM ${WRITER_LEASES_TABLE}`).all())).toEqual([]);
    expect(raw(file, (db) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual([]);

    // Once it works, the rotation runs.
    raw(file, (db) => db.exec(`DROP TABLE ${table}`));
    expect(await open()).toBeNull();
    expect(readdirSync(dir).filter((name) => COPY.test(name)).length).toBeLessThanOrEqual(10);
  });

  it('keeps the last backup with content through a store that turned empty and five failures (T16817)', async () => {
    const [rows, insert] =
      scope === 'global'
        ? [
            'brain_observations',
            `INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at)
             VALUES ('G-1', 'context', 'kept', 'global', 'h1', 'agent', 0.7, '2026-10-05 10:00:00')`,
          ]
        : [
            'tasks_tasks',
            `INSERT INTO tasks_tasks (id, title, description, status, priority, created_at)
             VALUES ('T1', 'kept', 'work', 'pending', 'medium', '2026-10-05T10:00:00.000Z')`,
          ];
    // The oldest backup of all holds the content; every later one was made of the empty store.
    const later = readdirSync(dir).filter((name) => name.startsWith('cleo.db.migration-'));
    for (const name of later) writeFileSync(join(dir, name), readFileSync(file));
    raw(file, (db) => db.exec(insert));
    plant('migration-20190101-100000', 'migration');
    const good = join(dir, 'cleo.db.migration-20190101-100000');
    writeFileSync(good, readFileSync(file));
    raw(file, (db) => db.exec(`DELETE FROM ${rows}`));

    for (let run = 0; run < 5; run++) expect(await open()).toContain('kept as backup');
    expect(existsSync(good)).toBe(true);
    raw(file, (db) => db.exec(`DROP TABLE ${table}`));
    expect(await open()).toBeNull();

    // The rotation has run now: older empty ones are gone, this one is not.
    expect(later.filter((name) => existsSync(join(dir, name))).length).toBeLessThan(later.length);
    expect(raw(good, (db) => db.prepare(`SELECT count(*) AS n FROM ${rows}`).get())).toEqual({
      n: 1,
    });
  });

  it('makes a new copy when the store has changed since', async () => {
    await open();
    expect(made()).toHaveLength(1);
    raw(file, (db) => db.exec(`CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, t TEXT)`));
    await open();
    expect(made()).toHaveLength(2);
    raw(file, (db) => db.exec(`INSERT INTO note (t) VALUES ('${table}')`));
    await open();
    expect(made()).toHaveLength(3);
    // The same number of rows, one of them different.
    raw(file, (db) => db.exec("UPDATE note SET t = 'changed'"));
    await open();
    await open();
    expect(made()).toHaveLength(4);
  });
});

describe.each([
  'global',
  'project',
] as const)('a %s store put back from its migration copy, which has no lock records', (scope) => {
  const business = ['note', 'brain_observations', scope === 'global' ? 'office' : 'tasks_tasks'];
  let project: string;
  let file: string;
  let copy: string;
  let before: Record<string, unknown>;

  /** Count and digest of every ordinary table but those of the locks. */
  const contents = () =>
    raw(file, (db) =>
      Object.fromEntries(
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'",
          )
          .all()
          .map((row) => String(row['name']))
          .filter((name) => !OPEN_TABLES.has(name))
          .map((name) => {
            const { count, hash } = fingerprintTable(db, name, Number.MAX_SAFE_INTEGER);
            return [name, { count, hash }];
          }),
      ),
    );
  const businessRows = () =>
    raw(file, (db) => business.map((name) => db.prepare(`SELECT * FROM ${name}`).all()));
  const locks = (path: string) =>
    raw(path, (db) => fingerprintTable(db, WRITER_LEASES_TABLE).count);

  beforeEach(async () => {
    project = join(root, 'project');
    for (const dir of ['.cleo', '.git']) mkdirSync(join(project, dir), { recursive: true });
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    file = scope === 'global' ? store : resolveDualScopeDbPath('project', project);
    expect(file.startsWith(root)).toBe(true);
    const open = async () => {
      await (scope === 'global' ? openDualScopeDb('global') : openDualScopeDb('project', project));
      _resetDualScopeDbCache();
    };
    await open();
    raw(file, (db) => {
      db.exec(
        `CREATE TABLE note (id INTEGER PRIMARY KEY, t TEXT);
         CREATE INDEX note_t ON note (t);
         INSERT INTO note (t) VALUES ('one'), ('two');
         INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at)
         VALUES ('G-1', 'context', 'kept', 'text', 'h1', 'agent', 0.7, '2026-10-05 10:00:00');
         INSERT INTO ${WRITER_LEASES_TABLE}
           (scope, lane, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms, active)
         VALUES ('${scope}', 'bulk', 'pid-1:bulk', 1, 1, 1, 1, 1, 0)`,
      );
      if (scope === 'project')
        db.exec(
          `INSERT INTO tasks_tasks (id, title, description, status, priority, created_at)
           VALUES ('T1', 'kept', 'work', 'pending', 'medium', '2026-10-05T10:00:00.000Z')`,
        );
    });
    await open(); // gives the rows above their identity, as a repair would
    raw(file, (db) => {
      copy = writeMigrationSnapshot(db, planMigrationSnapshot(db, file), 'before an update');
    });
    before = contents();
    expect(Object.keys(before)).toEqual(expect.arrayContaining(business));
    expect(locks(file)).toBeGreaterThan(0);
    expect(locks(copy)).toBe(0);
  });

  it('comes back whole by the restore of a backup id', async () => {
    raw(file, (db) => {
      db.exec("DROP TABLE note; UPDATE brain_observations SET title = 'changed'");
      if (scope === 'project') db.exec('DELETE FROM tasks_tasks');
    });
    expect(contents()).not.toEqual(before);
    const backupId = basename(copy).slice('cleo.db.'.length);
    const result = await restoreBackupById(project, { backupId, scope, cwd: project });
    expect(result.store).toMatchObject({ restored: true, scope });
    expect(contents()).toEqual(before);
  });

  it('comes back whole by the repair that an open of a damaged store starts', async () => {
    const rows = businessRows();
    const page = raw(file, (db) =>
      Number(
        db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'note_t'").get()?.['rootpage'],
      ),
    );
    writeFileSync(file, readFileSync(file).fill(0, (page - 1) * 4096, page * 4096));
    const receipt = await repairStore({
      scope,
      projectRoot: project,
      cwd: project,
      openTime: true,
    });
    expect(receipt).toMatchObject({ status: 'repaired', snapshot: copy, possibleLoss: false });
    expect(businessRows()).toEqual(rows);
    expect(raw(file, (db) => db.prepare('PRAGMA integrity_check').get())).toEqual({
      integrity_check: 'ok',
    });
  });
});
