/** Shared set-up of the repair-store suites, split so that no file sets the length of a CI run (T16086). */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { writeSourceLoader } from '../../../__tests__/source-loader.js';
import { advanceStoreGeneration } from '../../recover-malformed-db.js';
import { repairFileHash } from '../../repair-store-files.js';
import { getNativeTasksDb, resetDbState } from '../../sqlite.js';
import { setWorktreeBuildGuardForTests } from '../../worktree-build-guard.js';
import { createTestDb, type TestDbEnv } from '../test-db-helper.js';

export let env: TestDbEnv;
export let live: string;
export let snapshot: string;
let loaderRoot: string;
export let loader: string;
beforeAll(() => {
  loaderRoot = mkdtempSync(join(tmpdir(), 'cleo-repair-child-'));
  loader = writeSourceLoader(loaderRoot);
});
afterAll(() => {
  rmSync(loaderRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  env = await createTestDb();
  live = join(env.cleoDir, 'cleo.db');
  const db = getNativeTasksDb(env.tempDir);
  if (!db) throw new Error('missing fixture handle');
  db.exec(`CREATE TABLE repair_records (id TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    INSERT INTO repair_records VALUES ('base', 'snapshot', '2026-10-01T00:00:00Z');
    CREATE INDEX repair_value ON repair_records(value);
    CREATE TABLE damage_marker (id INTEGER PRIMARY KEY, body TEXT);
    INSERT INTO damage_marker VALUES (1, 'restored from snapshot');`);
  const backups = join(env.cleoDir, 'backups', 'sqlite');
  mkdirSync(backups, { recursive: true });
  snapshot = join(backups, 'tasks-20261001-120000.db');
  advanceStoreGeneration(db, live);
  db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  copyFileSync(live, join(env.cleoDir, 'older-main.db'));
  db.exec(
    "INSERT INTO repair_records VALUES ('delta', 'readable after snapshot', '2026-11-12T00:00:00Z')",
  );
  resetDbState();
});
afterEach(async () => {
  vi.restoreAllMocks();
  setWorktreeBuildGuardForTests(null);
  resetDbState();
  await env.cleanup();
});

/** Zero the root page of one index or table of the live store. */
export function damageIndex(name = 'repair_value'): void {
  const db = new DatabaseSync(live);
  const page = Number(
    db.prepare('SELECT rootpage FROM sqlite_schema WHERE name=?').get(name)?.rootpage,
  );
  db.close();
  const bytes = readFileSync(live);
  bytes.fill(0, (page - 1) * 4096, page * 4096);
  writeFileSync(live, bytes);
}

/** The ids that a store file still holds. */
export function values(file = live): string[] {
  const db = new DatabaseSync(file);
  try {
    return db
      .prepare('SELECT id FROM repair_records ORDER BY id')
      .all()
      .map((r) => String(r.id));
  } finally {
    db.close();
  }
}

/** Leave a damaged main file beside a WAL with one committed row more. */
export function damagedWal(torn = false): void {
  const writer = join(env.cleoDir, 'wal-fixture.db');
  copyFileSync(live, writer);
  const db = new DatabaseSync(writer);
  const page = Number(
    db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='damage_marker'").get()?.rootpage,
  );
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO repair_records VALUES ('wal', 'committed WAL row', '2026-11-13T00:00:00Z')",
  );
  for (const s of ['', '-wal', '-shm']) copyFileSync(writer + s, live + s);
  db.close();
  const bytes = readFileSync(live);
  bytes.fill(0, (page - 1) * 4096, page * 4096);
  writeFileSync(live, bytes);
  if (torn) appendFileSync(`${live}-wal`, Buffer.alloc(19, 0xa5));
}

/** The hash of every file of the live store. */
export function hashes(): Record<string, string> {
  return Object.fromEntries(
    ['', '-wal', '-shm', '-journal']
      .filter((s) => existsSync(live + s))
      .map((s) => [s, repairFileHash(live + s)]),
  );
}
