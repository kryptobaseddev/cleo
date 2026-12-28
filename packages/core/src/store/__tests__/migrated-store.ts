/**
 * One migrated, empty project store per test file, copied for each test (T16250).
 *
 * A new store runs every migration, which is most of the time of a small test.
 * It is worse when a test switches sync capture on before the task store is
 * first opened: the older task migrations rename about 30 tables, and each
 * rename makes SQLite check every capture trigger again (10 s instead of 0.5 s).
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bindTasksDomain } from '../sqlite.js';

/** By `CLEO_ROW_UID_FILL`, the one switch that changes the schema of a new store. */
const migrated = new Map<string | undefined, Promise<Buffer>>();

async function buildMigratedStore(): Promise<Buffer> {
  const root = mkdtempSync(join(tmpdir(), 'cleo-migrated-store-'));
  const cleoDir = join(root, '.cleo');
  mkdirSync(cleoDir);
  mkdirSync(join(root, '.git'));
  const previous = process.env['CLEO_DIR'];
  process.env['CLEO_DIR'] = cleoDir;
  try {
    const { native, store } = await bindTasksDomain(root);
    // An ambient project must never be the one that is copied.
    if (realpathSync(store.dbPath) !== realpathSync(join(cleoDir, 'cleo.db'))) {
      throw new Error(`migrated test store opened ${store.dbPath}, not its own folder`);
    }
    const copy = join(root, 'copy.db');
    native.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    store.close();
    return readFileSync(copy);
  } finally {
    if (previous === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = previous;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
}

/**
 * Create the project store `dbPath` with every migration applied and no rows of its own.
 *
 * @param dbPath - The store file to create; it must not exist.
 */
export async function createMigratedStore(dbPath: string): Promise<void> {
  const fill = process.env['CLEO_ROW_UID_FILL'];
  const build = migrated.get(fill) ?? buildMigratedStore();
  migrated.set(fill, build);
  // A failed build is not kept, or every later test in the file would fail with it.
  const bytes = await build.catch((error: Error) => {
    migrated.delete(fill);
    throw error;
  });
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, bytes, { flag: 'wx' });
}
