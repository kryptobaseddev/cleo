/**
 * The cloud vault's global snapshot (the sync genesis bundle) must never carry
 * a legacy store backup such as `cleo-pre-cleo.db.bak` (T15088). Its old
 * schema has an `accounts` table without the `provider` column the
 * credential scrubber reads, so staging it refused the whole bundle, and its
 * better-auth secrets are columns the redaction list does not name. A local
 * export (no vault exclusions) still lists it, so nothing local is lost.
 *
 * @task T15088
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VAULT_GLOBAL_EXCLUSIONS } from '../../cloud/nexus-vault.js';
import { globalHomeRules } from '../portable-bundle.js';
import { GLOBAL_HOME_RULES, scanSection } from '../portable-bundle-scan.js';

/** Write a SQLite file with the pre-consolidation `accounts` schema (no `provider`). */
function seedLegacyBackup(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE accounts (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, access_token TEXT, password TEXT)',
  );
  db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?)').run('a1', 'github', 'tok', 'pw');
  db.close();
}

describe('global home scan: legacy store backups (T15088)', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'bundle-scan-legacy-bak-'));
    seedLegacyBackup(join(home, 'cleo-pre-cleo.db.bak'));
    const live = new DatabaseSync(join(home, 'cleo.db'));
    live.exec('CREATE TABLE t (x)');
    live.close();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('leaves an old-schema *.db.bak out of the vault snapshot and keeps the live store', () => {
    const scan = scanSection(home, globalHomeRules(VAULT_GLOBAL_EXCLUSIONS));

    expect(scan.sqlite).toEqual(['cleo.db']);
    expect(scan.files).not.toContain('cleo-pre-cleo.db.bak');
    const bak = scan.excluded.find((e) => e.relPath === 'cleo-pre-cleo.db.bak');
    expect(bak?.reason).toMatch(/never in a vault snapshot/);
  });

  it('still lists the backup in a local export, which has no vault exclusions', () => {
    const scan = scanSection(home, GLOBAL_HOME_RULES);

    expect(scan.sqlite).toContain('cleo-pre-cleo.db.bak');
  });
});
