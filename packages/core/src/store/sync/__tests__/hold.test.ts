/**
 * The remembered hold on a project and its one line (T16381).
 *
 * @task T16381
 */

import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SyncHold } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import { fileStateKeyRule, isFileStateKey } from '../../table-classification.js';
import { isSyncDisabledByOperator, markSyncDisabled } from '../disable.js';
import { clearSyncHold, readSyncHold, setSyncHold, syncHoldLine } from '../hold.js';

const SCHEMA_ROOT = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const AT = '2026-12-29T05:00:00.000Z';
const HELD: SyncHold = { source: 'server', reason: 'first-upload', since: AT, checkedAt: AT };

describe('sync hold (T16381)', () => {
  it('is kept beside the disable mark; neither sets nor clears the other', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(readSyncHold(db)).toBeNull();
      clearSyncHold(db);
      setSyncHold(db, HELD, { schemaRoot: SCHEMA_ROOT });
      expect(readSyncHold(db)).toEqual(HELD);
      expect(isSyncDisabledByOperator(db)).toBe(false);
      markSyncDisabled(db);
      clearSyncHold(db);
      expect(readSyncHold(db)).toBeNull();
      expect(isSyncDisabledByOperator(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  it.each([
    '{"source":',
    'null',
    '{}',
  ])('reads a damaged mark (%s) as an unconfirmed hold', (value) => {
    const db = new DatabaseSync(':memory:');
    try {
      setSyncHold(db, HELD, { schemaRoot: SCHEMA_ROOT });
      db.prepare("UPDATE _sync_meta SET value = ? WHERE key = 'sync.hold'").run(value);
      expect(readSyncHold(db)).toMatchObject({ source: 'unconfirmed', reason: null, since: null });
    } finally {
      db.close();
    }
  });

  it('never travels in a snapshot: it is not a file-state key', () => {
    const rule = fileStateKeyRule('project', '_sync_meta');
    expect(rule !== null && isFileStateKey(rule, 'sync.hold')).toBe(false);
  });

  it('has one line, leaving out what is not known', () => {
    expect(syncHoldLine(HELD, { unsent: 3, pulling: true })).toBe(
      'Sync of this project is on hold in Cleo Nexus since 2026-12-29: first upload review. 3 changes stay on this computer and are sent when the hold ends. Changes from other devices still arrive.',
    );
    expect(syncHoldLine({ ...HELD, reason: null, since: null }, { unsent: 0 })).toBe(
      'Sync of this project is on hold in Cleo Nexus.',
    );
    expect(syncHoldLine({ ...HELD, reason: 'new-code', since: null })).toBe(
      'Sync of this project is on hold in Cleo Nexus: new-code.',
    );
    expect(syncHoldLine({ ...HELD, source: 'unconfirmed' })).toBe(
      'Sync is off for this project: Cleo Nexus has not confirmed that it is released. Changes stay on this computer.',
    );
  });
});
