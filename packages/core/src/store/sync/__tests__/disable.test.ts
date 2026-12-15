/**
 * The persistent off switch for the change journal (T14905): disable flips the saved
 * flags, leaves capture on, is idempotent, and a re-enable turns seal, push and pull back on.
 *
 * @task T14905
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDisableFlags } from '../../../cloud/nexus-sync-switch.js';
import {
  clearSyncDisabled,
  disableSyncFlags,
  isSyncDisabledByOperator,
  markSyncDisabled,
  reenableSyncFlags,
  SYNC_DISABLE_FLAGS,
} from '../disable.js';
import { isSyncFlagOn, readSyncFlags, setSyncFlag } from '../flags.js';

const SCHEMA_ROOT = resolve(import.meta.dirname, '../../../../migrations/sync-journal');

let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-sync-disable-'));
  mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(join(dir, 'store.db'));
  for (const flag of [
    'sync.capture',
    'sync.seal',
    'sync.push',
    'sync.pull',
    'sync.strict',
  ] as const) {
    setSyncFlag(db, flag, true, { schemaRoot: SCHEMA_ROOT });
  }
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('disableSyncFlags (T14905)', () => {
  it('turns push, pull, seal and strict off and leaves capture on', () => {
    const r = disableSyncFlags(db);
    expect(new Set(r.changed)).toEqual(new Set(SYNC_DISABLE_FLAGS));
    expect(readSyncFlags(db)).toEqual({
      'sync.capture': true,
      'sync.seal': false,
      'sync.push': false,
      'sync.pull': false,
      'sync.strict': false,
    });
  });

  it('the saved flags stay off for a later process: a fresh handle reads them off', () => {
    disableSyncFlags(db);
    const again = new DatabaseSync(join(dir, 'store.db'));
    try {
      expect(isSyncFlagOn(again, 'sync.push', {})).toBe(false);
      expect(isSyncFlagOn(again, 'sync.pull', {})).toBe(false);
      expect(isSyncFlagOn(again, 'sync.capture', {})).toBe(true);
    } finally {
      again.close();
    }
  });

  it('is idempotent: a second disable changes nothing', () => {
    disableSyncFlags(db);
    expect(disableSyncFlags(db).changed).toEqual([]);
  });

  it('turns off one named flag only', () => {
    const r = disableSyncFlags(db, parseDisableFlags('push'));
    expect(r.changed).toEqual(['sync.push']);
    expect(readSyncFlags(db)['sync.pull']).toBe(true);
  });

  it('a store that never had sync is left untouched', () => {
    const bare = new DatabaseSync(':memory:');
    try {
      expect(disableSyncFlags(bare).changed).toEqual([]);
      expect(
        bare.prepare("SELECT 1 FROM sqlite_master WHERE name = '_sync_meta'").get(),
      ).toBeUndefined();
    } finally {
      bare.close();
    }
  });

  it('re-enable turns seal, push and pull back on and leaves strict as the owner set it', () => {
    disableSyncFlags(db);
    const r = reenableSyncFlags(db);
    expect(new Set(r.changed)).toEqual(new Set(['sync.seal', 'sync.push', 'sync.pull']));
    expect(readSyncFlags(db)['sync.capture']).toBe(true);
    expect(readSyncFlags(db)['sync.strict']).toBe(false);
    expect(reenableSyncFlags(db).changed).toEqual([]);
  });
});

describe('parseDisableFlags (T14905)', () => {
  it('defaults to all four and accepts short and full names', () => {
    expect(parseDisableFlags(undefined)).toEqual(SYNC_DISABLE_FLAGS);
    expect(parseDisableFlags('all')).toEqual(SYNC_DISABLE_FLAGS);
    expect(parseDisableFlags('pull')).toEqual(['sync.pull']);
    expect(parseDisableFlags('sync.seal')).toEqual(['sync.seal']);
  });

  it('refuses capture and unknown names with E_VALIDATION', () => {
    for (const bad of ['capture', 'sync.capture', 'bogus']) {
      expect(() => parseDisableFlags(bad)).toThrow(
        expect.objectContaining({ code: 'E_VALIDATION' }),
      );
    }
  });
});

describe('the operator-disable marker (T14905 follow-up)', () => {
  it('is absent until marked, set by markSyncDisabled, and removed by clearSyncDisabled', () => {
    disableSyncFlags(db);
    expect(isSyncDisabledByOperator(db)).toBe(false);
    markSyncDisabled(db);
    expect(isSyncDisabledByOperator(db)).toBe(true);
    markSyncDisabled(db);
    expect(isSyncDisabledByOperator(db)).toBe(true);
    clearSyncDisabled(db);
    expect(isSyncDisabledByOperator(db)).toBe(false);
  });

  it('a store that never had sync still records the disable, with no flag turned on (T14911)', () => {
    const bare = new DatabaseSync(':memory:');
    try {
      expect(isSyncDisabledByOperator(bare)).toBe(false);
      markSyncDisabled(bare, { schemaRoot: SCHEMA_ROOT });
      expect(isSyncDisabledByOperator(bare)).toBe(true);
      expect(Object.values(readSyncFlags(bare)).some(Boolean)).toBe(false);
    } finally {
      bare.close();
    }
  });
});
