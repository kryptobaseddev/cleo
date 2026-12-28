/**
 * T15847: a long-lived process asks whether a new one would open a store cleanly, because its
 * own open handle never notices damage or a report another process left.
 */
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  _resetDualScopeDbCache,
  openDualScopeDb,
  resolveDualScopeDbPath,
  storeOpensClean,
} from '../dual-scope-db.js';
import { writeStoreDamageNotice } from '../restore-marker.js';

let home: string;
let path: string;
let held: DatabaseSync;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'cleo-opens-clean-'));
  vi.stubEnv('CLEO_HOME', home);
  path = resolveDualScopeDbPath('global');
  (await openDualScopeDb('global')).close();
  _resetDualScopeDbCache('global');
  // The handle a daemon would still answer from.
  held = new DatabaseSync(path);
  held.prepare('SELECT count(*) AS n FROM nexus_project_registry').get();
});

afterEach(() => {
  held.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('finds damage under an open handle, also right after a clean answer', async () => {
  expect(await storeOpensClean('global', path)).toBe(true);
  expect(await storeOpensClean('global', path)).toBe(true);
  writeFileSync(path, Buffer.alloc(statSync(path).size, 0xa5));
  utimesSync(path, new Date(), new Date(Date.now() + 1000));
  expect(await storeOpensClean('global', path)).toBe(false);
});

it('leaves a store with a damage notice to a new process', async () => {
  expect(await storeOpensClean('global', path)).toBe(true);
  writeStoreDamageNotice({
    target: path,
    state: 'possible-loss',
    message: 'Fixture',
    quarantineDir: home,
  });
  expect(await storeOpensClean('global', path)).toBe(false);
});

it('leaves a store that does not exist yet to a new process', async () => {
  expect(await storeOpensClean('global', join(home, 'none.db'))).toBe(false);
});
