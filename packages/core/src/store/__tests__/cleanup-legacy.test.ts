/** Read-only inventory and compatibility entry points (T16898). */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  detectAndRemoveLegacyGlobalFiles,
  detectAndRemoveStrayProjectNexus,
  scanLegacyGlobalFiles,
  scanStrayProjectNexus,
} from '../cleanup-legacy.js';

const LEGACY_NAMES = [
  'workspace.db',
  'workspace.db.bak-pre-rename',
  'workspace.db-shm',
  'workspace.db-shm-wal',
  'nexus-pre-cleo.db.bak',
] as const;

const LIVE_NAMES = ['nexus.db', 'signaldock.db', 'machine-key', 'config.json'] as const;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-inventory-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  0,
  2,
  LEGACY_NAMES.length,
])('reports only the %i present global names without changing files', (count) => {
  const files = LEGACY_NAMES.slice(0, count);
  for (const name of [...files, ...LIVE_NAMES]) writeFileSync(join(root, name), name);
  const before = readdirSync(root);
  for (const scan of [scanLegacyGlobalFiles, detectAndRemoveLegacyGlobalFiles]) {
    expect(scan(root)).toEqual({ files, removed: [], errors: [] });
    expect(readdirSync(root)).toEqual(before);
    for (const name of before) expect(readFileSync(join(root, name), 'utf8')).toBe(name);
  }
});

it('distinguishes an absent project database from one with contents and preserves its neighbours', () => {
  const dir = join(root, '.cleo');
  const path = join(dir, 'nexus.db');
  expect(scanStrayProjectNexus(root)).toEqual({ path, found: false, removed: false });
  expect(readdirSync(root)).toEqual([]);
  mkdirSync(dir);
  for (const name of ['nexus.db', 'cleo.db']) writeFileSync(join(dir, name), name);
  for (const scan of [scanStrayProjectNexus, detectAndRemoveStrayProjectNexus]) {
    expect(scan(root)).toEqual({ path, found: true, removed: false });
    for (const name of ['nexus.db', 'cleo.db'])
      expect(readFileSync(join(dir, name), 'utf8')).toBe(name);
  }
});

it('leaves directories at legacy names intact and continues the inventory', () => {
  mkdirSync(join(root, 'workspace.db'));
  mkdirSync(join(root, '.cleo', 'nexus.db'), { recursive: true });
  writeFileSync(join(root, 'nexus-pre-cleo.db.bak'), 'backup');
  expect(scanLegacyGlobalFiles(root).files).toEqual(['workspace.db', 'nexus-pre-cleo.db.bak']);
  expect(scanStrayProjectNexus(root).removed).toBe(false);
  expect(readdirSync(join(root, 'workspace.db'))).toEqual([]);
  expect(readdirSync(join(root, '.cleo', 'nexus.db'))).toEqual([]);
});
