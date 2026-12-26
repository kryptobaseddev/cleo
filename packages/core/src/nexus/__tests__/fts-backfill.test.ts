/** Opening the graph skips the search backfill only when nothing is missing. T15476. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getNexusDb, getNexusNativeDb, resetNexusDbState } from '../../store/nexus-sqlite.js';
import { closeAllDatabases } from '../../store/sqlite.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-fts-backfill-'));
  mkdirSync(join(root, '.cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetNexusDbState();
  await closeAllDatabases().catch(() => undefined);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

async function open() {
  await getNexusDb(root);
  const native = getNexusNativeDb(root);
  if (!native) throw new Error('no graph database');
  return native;
}
async function reopen() {
  resetNexusDbState();
  await closeAllDatabases();
  return open();
}
type Native = Awaited<ReturnType<typeof open>>;
const add = (native: Native, name: string) =>
  native
    .prepare("INSERT INTO nexus_nodes (id, kind, name, label) VALUES (?, 'function', ?, ?)")
    .run(name, name, name);
const found = (native: Native, name: string) =>
  native.prepare('SELECT node_id FROM nexus_symbols_fts WHERE nexus_symbols_fts MATCH ?').all(name)
    .length;

/** Reopen the store and count the backfill statements it ran. */
async function reopenCountingBackfills() {
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  const native = await reopen();
  const backfills = exec.mock.calls.filter(([sql]) =>
    /INSERT INTO nexus_symbols_fts[\s\S]*NOT IN/.test(sql),
  ).length;
  exec.mockRestore();
  return { native, backfills };
}

it('indexes a node written while the triggers were gone, even when the counts agree', async () => {
  const native = await open();
  add(native, 'alpha');
  for (const op of ['ai', 'ad', 'au']) native.exec('DROP TRIGGER nexus_nodes_fts_' + op);
  native.exec("DELETE FROM nexus_nodes WHERE id = 'alpha'");
  native.exec(
    "INSERT INTO nexus_nodes (rowid, id, kind, name, label) VALUES (900, 'beta', 'function', 'beta', 'beta')",
  );
  expect(found(native, 'beta')).toBe(0);
  const { native: reopened, backfills } = await reopenCountingBackfills();
  expect(backfills).toBe(1);
  expect(found(reopened, 'beta')).toBe(1);
});

it('skips the backfill on an in-sync reopen and keeps one entry per node', async () => {
  add(await open(), 'gamma');
  const { native, backfills } = await reopenCountingBackfills();
  expect(backfills).toBe(0);
  expect(found(native, 'gamma')).toBe(1);
});
