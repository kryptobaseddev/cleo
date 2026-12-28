/**
 * One migrated, empty project store per test file, copied for each test (T16250).
 *
 * The older task migrations rename about 30 tables. Each rename makes SQLite
 * check every trigger again, so on a store whose sync capture is on they take
 * about 10 s instead of 0.5 s. A store starts here with them applied, as a real
 * one does before its sync is switched on.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bindTasksDomain } from '../sqlite.js';

let migrated: Buffer | undefined;

/**
 * Create the project store `dbPath` with every migration applied and no rows of its own.
 *
 * @param dbPath - The store file to create.
 * @param scratch - The test's temporary folder; the first call builds the original there.
 */
export async function createMigratedStore(dbPath: string, scratch: string): Promise<void> {
  if (migrated === undefined) {
    const root = join(scratch, 'migrated-original');
    mkdirSync(join(root, '.cleo'), { recursive: true });
    const { native } = await bindTasksDomain(root);
    const copy = join(root, 'copy.db');
    native.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    migrated = readFileSync(copy);
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, migrated, { flag: 'wx' });
}
