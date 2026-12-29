/**
 * The cloud vault manifest over real temp SQLite files with real classified
 * table names: what is listed, how the keyed hash behaves, and how
 * `carryMachineState` carries machine-local rows into a staged snapshot.
 *
 * @task T12336
 * @epic T12322
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as _DatabaseSyncType, StatementSync } from 'node:sqlite';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts';
import { VAULT_REMOTE_PATH_PREFIX } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  highestDeletedNumber,
  pruneCutoffsOf,
  rememberDeletedNumbers,
  rememberPruneCutoff,
} from '../gone-rows.js';
import { relocateDatabase } from '../portable-bundle-relocate.js';
import { scrubAuditSecrets } from '../sync/audit-scrub.js';
import {
  BARE_ACCOUNTS_TABLE,
  bareTableDigest,
  legacyStrands,
  recordBareAccounts,
} from '../sync/flags.js';
import { encodeHlc } from '../sync/hlc.js';
import { AUDIT_SCRUB_MARKER } from '../sync/schema.js';
import { TRIGGER_SUSPEND_TABLE_DDL } from '../sync/trigger-classes.js';
import {
  classifyTable,
  FILE_STATE_KEYS,
  SCHEMA_STATE_TABLES,
  SNAPSHOT_STATE_TABLES,
} from '../table-classification.js';
import {
  DOCS_CHANGE_SEQ_KEY,
  DOCS_FROZEN_BY_KEY,
  docsFrozenMessage,
  frozenDocsTables,
  setFreezeBuildForTests,
} from '../twin-collapse.js';
import {
  buildVaultManifest,
  carryMachineState,
  compareVaultManifests,
  emptyVaultTableHash,
  isVaultForkManifest,
  isVaultManifestTable,
  sameVaultManifest,
  VAULT_FORK_KEY,
  VAULT_FORMAT_KEY,
  VAULT_MANIFEST_FORMAT_VERSION,
  vaultDatabaseKey,
  vaultFileDigest,
  vaultFilesEntry,
  vaultForkEntry,
  vaultFormatEntry,
  vaultLocalColumns,
  vaultManifestFormat,
  vaultStripColumns,
} from '../vault-manifest.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync, StatementSync: StatementSyncClass } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
  StatementSync: { prototype: StatementSync };
};

const KEY = crypto.randomBytes(32);

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-vault-manifest-'));
});

afterEach(() => {
  setFreezeBuildForTests(undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * A project-scope store: `tasks_tasks` (portable-project), `brain_observations`
 * (portable-personal), `tasks_sessions` (portable-personal, credential column),
 * `tasks_agent_credentials` (portable-secret), `_sync_replica` (local-only),
 * and an unclassified table.
 */
function projectDb(
  name: string,
  opts: {
    root?: string;
    narrativeRoot?: string;
    tasks?: Array<[string, string]>;
    token?: string | null;
  } = {},
): string {
  const file = path.join(tmp, `${name}.db`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT, file_path TEXT, files_json TEXT);
    CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT);
    CREATE TABLE tasks_sessions (id TEXT PRIMARY KEY, owner_auth_token TEXT);
    CREATE TABLE tasks_agent_credentials (id TEXT PRIMARY KEY, api_key_encrypted TEXT);
    CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT);
    CREATE TABLE zz_not_classified (id TEXT);
  `);
  const root = opts.root ?? '/a/root';
  const ins = db.prepare('INSERT INTO tasks_tasks VALUES (?, ?, ?, ?)');
  for (const [id, title] of opts.tasks ?? [
    ['T1', 'one'],
    ['T2', 'two'],
  ])
    ins.run(
      id,
      title,
      `${root}/src/${id}.ts`,
      JSON.stringify({ path: `${root}/docs/${id}.md`, note: 'n' }),
    );
  db.prepare('INSERT INTO brain_observations VALUES (?, ?)').run(
    'O1',
    `edited ${opts.narrativeRoot ?? root}/src/x.ts`,
  );
  db.prepare('INSERT INTO tasks_sessions VALUES (?, ?)').run('S1', opts.token ?? null);
  db.prepare('INSERT INTO tasks_agent_credentials VALUES (?, ?)').run('C1', 'secret');
  db.prepare('INSERT INTO _sync_replica VALUES (?, ?)').run(`r-${name}`, `d-${name}`);
  db.prepare('INSERT INTO zz_not_classified VALUES (?)').run('x');
  db.close();
  return file;
}

const build = (file: string, root: string | null = '/a/root', key: Uint8Array = KEY) =>
  buildVaultManifest(file, { scope: 'project', hashKey: key, root });

describe('isVaultManifestTable', () => {
  it('lists syncing non-secret tables only', () => {
    expect(isVaultManifestTable('project', 'tasks_tasks')).toBe(true);
    expect(isVaultManifestTable('project', 'brain_observations')).toBe(true);
    expect(isVaultManifestTable('project', 'tasks_agent_credentials')).toBe(false);
    expect(isVaultManifestTable('project', '_sync_replica')).toBe(false);
    expect(isVaultManifestTable('project', 'zz_not_classified')).toBe(false);
    expect(isVaultManifestTable('global', 'nexus_project_registry')).toBe(true);
    expect(isVaultManifestTable('global', 'accounts')).toBe(false);
    expect(isVaultManifestTable('global', '_sync_replica')).toBe(false);
  });
});

describe('buildVaultManifest', () => {
  it('lists only syncing non-secret tables, with row counts', () => {
    const { manifest, skipped } = build(projectDb('a'));
    // The wire schemaVersion is the shared sync schema, not the vault's computation format (T13034).
    expect(manifest.schemaVersion).toBe(SYNC_SCHEMA_VERSION);
    expect(Object.keys(manifest.tables).sort()).toEqual([
      'brain_observations',
      'tasks_sessions',
      'tasks_tasks',
      'zz_vault_authored',
    ]);
    expect(manifest.tables['tasks_tasks']?.rows).toBe(2);
    expect(manifest.tables['tasks_tasks']?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(skipped).toEqual([]);
  });

  it('leaves out rows local by row-identity spec, and counts them for format 2 (T13808)', () => {
    const file = path.join(tmp, 'local.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE tasks_session_handoff_entries (id INTEGER PRIMARY KEY, session_id TEXT, handoff_json TEXT, created_at TEXT, uid TEXT);
      INSERT INTO tasks_session_handoff_entries VALUES
        (1, 's1', '{}', '2026-10-16 09:00:01', 'u1'),
        (2, 's1', '{"later":1}', '2026-10-16 09:00:02', NULL),
        (3, 's2', '{}', '2026-10-16 09:00:03', NULL);
    `);
    db.close();
    // Row 2 is a later handoff of s1 (local); row 3 waits for its uid (synced, counted).
    const built = build(file);
    expect(built.manifest.tables['tasks_session_handoff_entries']?.rows).toBe(2);
    expect(built.localRows).toEqual({ tasks_session_handoff_entries: 1 });
    const v2 = buildVaultManifest(file, {
      scope: 'project',
      hashKey: KEY,
      root: '/a/root',
      countLocalRows: true,
    });
    expect(v2.manifest.tables['tasks_session_handoff_entries']?.rows).toBe(3);
    expect(v2.localRows).toEqual({});
  });

  it('is independent of row insertion order', () => {
    const a = build(
      projectDb('a', {
        tasks: [
          ['T1', 'one'],
          ['T2', 'two'],
          ['T3', 'three'],
        ],
      }),
    );
    const b = build(
      projectDb('b', {
        tasks: [
          ['T3', 'three'],
          ['T1', 'one'],
          ['T2', 'two'],
        ],
      }),
    );
    expect(a.manifest.tables['tasks_tasks']).toEqual(b.manifest.tables['tasks_tasks']);
    expect(sameVaultManifest(a.manifest, b.manifest)).toBe(true);
  });

  it('changes with the key and with the content', () => {
    const file = projectDb('a');
    const base = build(file).manifest;
    const otherKey = build(file, '/a/root', crypto.randomBytes(32)).manifest;
    expect(otherKey.tables['tasks_tasks']?.rows).toBe(2);
    expect(otherKey.tables['tasks_tasks']?.hash).not.toBe(base.tables['tasks_tasks']?.hash);

    const changed = build(
      projectDb('b', {
        tasks: [
          ['T1', 'one'],
          ['T2', 'TWO'],
        ],
      }),
    ).manifest;
    expect(changed.tables['tasks_tasks']?.rows).toBe(2);
    expect(changed.tables['tasks_tasks']?.hash).not.toBe(base.tables['tasks_tasks']?.hash);
    expect(changed.tables['brain_observations']).toEqual(base.tables['brain_observations']);
  });

  it('hashes relocatable cells as relocated, so a relocated store hashes as its source', () => {
    const a = build(projectDb('a', { root: '/a/root' }), '/a/root').manifest;
    // What a restore to /b/root leaves: locators rewritten, history (the narrative) as written.
    const b = build(
      projectDb('b', { root: '/b/root', narrativeRoot: '/a/root' }),
      '/b/root/',
    ).manifest;
    expect(sameVaultManifest(a, b)).toBe(true);
    // Without a root nothing is re-rooted, so the locators differ.
    const raw = build(projectDb('c', { root: '/b/root', narrativeRoot: '/a/root' }), null).manifest;
    expect(raw.tables['tasks_tasks']?.hash).not.toBe(a.tables['tasks_tasks']?.hash);
    // History is hashed as written: a narrative naming another root is different content.
    const rewritten = build(projectDb('d', { root: '/b/root' }), '/b/root').manifest;
    expect(rewritten.tables['tasks_tasks']).toEqual(a.tables['tasks_tasks']);
    expect(rewritten.tables['brain_observations']?.hash).not.toBe(
      a.tables['brain_observations']?.hash,
    );
  });

  it('reads integers past 2^53 without throwing, and hashes them exactly', () => {
    const big = (n: bigint) => {
      const file = projectDb(`big${n}`);
      const db = new DatabaseSync(file);
      db.exec('ALTER TABLE tasks_tasks ADD COLUMN born INTEGER');
      db.prepare("UPDATE tasks_tasks SET born = ? WHERE id = 'T1'").run(n);
      db.close();
      return build(file).manifest.tables['tasks_tasks']?.hash;
    };
    expect(big(1790866045380296367n)).not.toBe(big(1790866045380296368n));
  });

  it('hashes credential columns as cleared, so an unencrypted bundle matches its live store', () => {
    const live = build(projectDb('a', { token: 'OWNER-TOKEN' })).manifest;
    const redacted = build(projectDb('b', { token: null })).manifest;
    expect(redacted.tables['tasks_sessions']).toEqual(live.tables['tasks_sessions']);
  });
});

describe('compareVaultManifests / sameVaultManifest', () => {
  it('compares table by table over the union of both sides', () => {
    const a = build(projectDb('a')).manifest;
    const b = build(
      projectDb('b', {
        tasks: [
          ['T1', 'one'],
          ['T2', 'two'],
          ['T9', 'nine'],
        ],
      }),
    ).manifest;
    const extra = {
      tables: { ...b.tables, tasks_extra: { rows: 1, hash: 'f'.repeat(64) } },
    };
    const diff = compareVaultManifests(a, extra);
    expect(diff.map((d) => d.table)).toEqual([
      'brain_observations',
      'tasks_extra',
      'tasks_sessions',
      'tasks_tasks',
    ]);
    expect(diff.find((d) => d.table === 'tasks_tasks')).toEqual({
      table: 'tasks_tasks',
      localRows: 2,
      cloudRows: 3,
      match: false,
    });
    expect(diff.find((d) => d.table === 'tasks_extra')).toEqual({
      table: 'tasks_extra',
      localRows: null,
      cloudRows: 1,
      match: false,
    });
    expect(diff.find((d) => d.table === 'brain_observations')?.match).toBe(true);
    expect(sameVaultManifest(a, a)).toBe(true);
    expect(sameVaultManifest(a, b)).toBe(false);
    expect(sameVaultManifest(a, { tables: {} })).toBe(false);
  });
});

describe('the format record (T13034)', () => {
  const tables = { tasks_tasks: { rows: 1, hash: 'a'.repeat(64) } };
  it('names the format its hashes use, keyed, and is never compared', () => {
    const recorded = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      tables: { ...tables, [VAULT_FORMAT_KEY]: vaultFormatEntry(KEY) },
    };
    expect(recorded.tables[VAULT_FORMAT_KEY]?.rows).toBe(0);
    expect(vaultManifestFormat(recorded, KEY)).toBe(VAULT_MANIFEST_FORMAT_VERSION);
    // Another key cannot read it: the version is not guessable from the plaintext manifest.
    expect(vaultManifestFormat(recorded, crypto.randomBytes(32))).toBe('unknown');
    expect(sameVaultManifest(recorded, { schemaVersion: SYNC_SCHEMA_VERSION, tables })).toBe(true);
  });
  it('reads a later format as unknown, and a snapshot without a record by its old wire schemaVersion', () => {
    const later = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      tables: {
        ...tables,
        [VAULT_FORMAT_KEY]: vaultFormatEntry(KEY, VAULT_MANIFEST_FORMAT_VERSION + 1),
      },
    };
    expect(vaultManifestFormat(later, KEY)).toBe('unknown');
    expect(vaultManifestFormat({ schemaVersion: 1, tables }, KEY)).toBe(1);
    expect(vaultManifestFormat({ schemaVersion: 2, tables }, KEY)).toBe(2);
  });
  it('reads a record a pre-record build carried forward as an emptied table as format 2 (#1785 LOW-3)', () => {
    const carried = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      tables: {
        ...tables,
        [VAULT_FORMAT_KEY]: { rows: 0, hash: emptyVaultTableHash(KEY, VAULT_FORMAT_KEY) },
      },
    };
    expect(vaultManifestFormat(carried, KEY)).toBe(2);
  });
});

describe('emptyVaultTableHash', () => {
  it('equals the hash of a listed table with no rows', () => {
    const file = projectDb('a', { tasks: [] });
    const { manifest } = build(file);
    expect(manifest.tables['tasks_tasks']).toEqual({
      rows: 0,
      hash: emptyVaultTableHash(KEY, 'tasks_tasks'),
    });
    expect(emptyVaultTableHash(crypto.randomBytes(32), 'tasks_tasks')).not.toBe(
      manifest.tables['tasks_tasks']?.hash,
    );
  });
});

describe('carryMachineState', () => {
  function frozenDocsDb(name: string, version: string | null = null): string {
    const file = projectDb(name);
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE tasks_schema_meta (key TEXT PRIMARY KEY, value TEXT)');
      if (version !== null)
        db.prepare('INSERT INTO tasks_schema_meta VALUES (?, ?)').run(DOCS_FROZEN_BY_KEY, version);
      for (const table of ['attachments', 'attachment_refs']) {
        db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
        db.prepare(`INSERT INTO ${table} VALUES (?)`).run(name);
        for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
          db.exec(
            `CREATE TRIGGER t12535_freeze_${table}_${op.toLowerCase()} BEFORE ${op} ON ${table} ` +
              `BEGIN SELECT RAISE(ABORT, '${docsFrozenMessage(version).replace(/'/g, "''")}'); END`,
          );
          db.exec(
            `CREATE TRIGGER t12535_track_${table}_${op.toLowerCase()} AFTER ${op} ON ${table} BEGIN ` +
              `INSERT OR IGNORE INTO tasks_schema_meta (key, value) VALUES ('${DOCS_CHANGE_SEQ_KEY}', '0'); ` +
              `UPDATE tasks_schema_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = '${DOCS_CHANGE_SEQ_KEY}'; END`,
          );
        }
      }
    } finally {
      db.close();
    }
    return file;
  }

  it.each([
    null,
    '2026.12.10',
  ])('recognizes snapshot version %s on a published receiver and keeps divergent frozen history (T15115)', (version) => {
    const staged = frozenDocsDb('staged', version);
    const live = frozenDocsDb('live', '2026.12.11');
    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex');
    setFreezeBuildForTests({ published: true, version: '2026.12.11' });
    expect(carryMachineState(staged, live, 'project').preserved).toContain('_sync_replica');
    expect(rows(staged, 'SELECT * FROM _sync_replica')).toEqual([
      { replica_id: 'r-live', device_id: 'd-live' },
    ]);
    for (const [file, id] of [
      [staged, 'staged'],
      [live, 'live'],
    ] as const) {
      const db = new DatabaseSync(file);
      try {
        // The restore checks again before relocating, so the recorded release stays (T16056).
        expect(frozenDocsTables(db)).toEqual(['attachments', 'attachment_refs']);
        for (const table of ['attachments', 'attachment_refs']) {
          expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([{ id }]);
          expect(() => db.exec(`DELETE FROM ${table}`)).toThrow('docs moved to docs_attachments');
        }
      } finally {
        db.close();
      }
    }
    expect(crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex')).toBe(
      sourceHash,
    );
  });

  it.each([
    'tracking-body',
    'tracking-table',
    'tracking-event',
    'freeze-body',
    'freeze-table',
    'freeze-event',
    'conditional-freeze',
    'missing-freeze',
  ])('refuses an ambiguous %s guard before any cleanup (T15115)', (kind) => {
    const staged = frozenDocsDb('staged');
    const live = projectDb('live');
    const db = new DatabaseSync(staged);
    const name = kind.startsWith('tracking')
      ? 't12535_track_attachments_update'
      : 't12535_freeze_attachments_delete';
    const original = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name)?.sql;
    if (typeof original !== 'string') throw new Error('fixture guard is missing');
    let altered = original;
    if (kind === 'tracking-body')
      altered = original.replace(/BEGIN .* END$/, 'BEGIN SELECT 1; END');
    else if (kind.endsWith('-table'))
      altered = original.replace(' ON attachments ', ' ON attachment_refs ');
    else if (kind === 'tracking-event')
      altered = original.replace(' AFTER UPDATE ', ' AFTER INSERT ');
    else if (kind === 'freeze-event')
      altered = original.replace(' BEFORE DELETE ', ' BEFORE UPDATE ');
    else if (kind === 'freeze-body') altered = original.replace(' BEGIN ', ' BEGIN SELECT 1; ');
    else if (kind === 'conditional-freeze') altered = original.replace(' BEGIN ', ' WHEN 0 BEGIN ');
    db.exec(`DROP TRIGGER ${name}`);
    if (kind !== 'missing-freeze') db.exec(altered);
    db.close();
    const stagedHash = crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex');
    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex');
    expect(() => carryMachineState(staged, live, 'project')).toThrow(
      'ambiguous frozen docs guards',
    );
    expect(crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex')).toBe(
      stagedHash,
    );
    expect(crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex')).toBe(
      sourceHash,
    );
  });

  it('refuses an owned docs guard attached to an unrelated table (T15115)', () => {
    const staged = projectDb('staged');
    const live = projectDb('live');
    const db = new DatabaseSync(staged);
    db.exec(
      'CREATE TRIGGER t12535_track_attachments_update AFTER UPDATE ON _sync_replica BEGIN SELECT 1; END',
    );
    db.close();
    const before = crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex');
    expect(() => carryMachineState(staged, live, 'project')).toThrow(
      'ambiguous frozen docs guards',
    );
    expect(crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex')).toBe(before);
  });

  it('still carries unfrozen legacy docs as local state (T15115)', () => {
    const staged = projectDb('staged');
    const live = projectDb('live');
    for (const [file, id] of [
      [staged, 'snapshot'],
      [live, 'local'],
    ] as const) {
      const db = new DatabaseSync(file);
      try {
        db.exec('CREATE TABLE attachments (id TEXT PRIMARY KEY)');
        db.prepare('INSERT INTO attachments VALUES (?)').run(id);
      } finally {
        db.close();
      }
    }
    expect(carryMachineState(staged, live, 'project').preserved).toContain('attachments');
    const db = new DatabaseSync(staged, { readOnly: true });
    try {
      expect(db.prepare('SELECT id FROM attachments').all()).toEqual([{ id: 'local' }]);
    } finally {
      db.close();
    }
  });

  it('rolls back machine-state carry when an unrelated guard refuses a write (T15115)', () => {
    const staged = projectDb('staged');
    const live = projectDb('live');
    const db = new DatabaseSync(staged);
    db.exec(`CREATE TABLE _sync_clock (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO _sync_clock VALUES ('snapshot', 'keep');
      CREATE TABLE _writer_queue (id TEXT PRIMARY KEY);
      INSERT INTO _writer_queue VALUES ('snapshot');
      CREATE TRIGGER keep_queue BEFORE DELETE ON _writer_queue
        BEGIN SELECT RAISE(ABORT, 'fixture guard refused'); END;`);
    const before = db.prepare('SELECT * FROM _sync_replica').all();
    const guard = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'keep_queue'").get();
    db.close();
    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex');

    expect(() => carryMachineState(staged, live, 'project')).toThrow('fixture guard refused');
    const after = new DatabaseSync(staged);
    try {
      expect(after.prepare('SELECT * FROM _sync_clock').all()).toEqual([
        { key: 'snapshot', value: 'keep' },
      ]);
      expect(after.prepare('SELECT * FROM _sync_replica').all()).toEqual(before);
      expect(
        after.prepare("SELECT sql FROM sqlite_master WHERE name = 'keep_queue'").get(),
      ).toEqual(guard);
      expect(() => after.exec('DELETE FROM _writer_queue')).toThrow('fixture guard refused');
    } finally {
      after.close();
    }
    expect(crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex')).toBe(
      sourceHash,
    );
  });

  const rows = (file: string, sql: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };

  it('rolls back prior carry when local cleanup reaches the real frozen-doc DELETE guard (T15115)', () => {
    const staged = frozenDocsDb('staged');
    const live = projectDb('live');
    const db = new DatabaseSync(staged);
    db.exec(`CREATE TABLE _writer_queue (id TEXT PRIMARY KEY);
      INSERT INTO _writer_queue VALUES ('snapshot');
      CREATE TRIGGER fixture_docs_cleanup BEFORE DELETE ON _writer_queue
      WHEN EXISTS (SELECT 1 FROM _sync_replica WHERE replica_id = 'r-live')
      BEGIN DELETE FROM attachments WHERE id = 'staged'; END;`);
    const replica = db.prepare('SELECT * FROM _sync_replica').all();
    const guards = db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all();
    db.close();
    const stagedHash = crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex');
    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex');

    expect(() => carryMachineState(staged, live, 'project')).toThrow(
      'docs moved to docs_attachments',
    );
    const restored = new DatabaseSync(staged);
    try {
      expect(restored.prepare('SELECT * FROM _sync_replica').all()).toEqual(replica);
      expect(restored.prepare('SELECT * FROM _writer_queue').all()).toEqual([{ id: 'snapshot' }]);
      expect(restored.prepare('SELECT * FROM attachments').all()).toEqual([{ id: 'staged' }]);
      expect(
        restored
          .prepare(
            "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
          )
          .all(),
      ).toEqual(guards);
      expect(() => restored.exec('DELETE FROM attachments')).toThrow(
        'docs moved to docs_attachments',
      );
    } finally {
      restored.close();
    }
    expect(crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex')).toBe(
      stagedHash,
    );
    expect(crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex')).toBe(
      sourceHash,
    );
  });

  it('carries local-only rows into the staged copy and leaves syncing rows alone', () => {
    const staged = projectDb('staged', {
      tasks: [
        ['T1', 'snapshot'],
        ['T5', 'snapshot five'],
      ],
    });
    const live = projectDb('live', { tasks: [['T1', 'live']] });
    const out = carryMachineState(staged, live, 'project');
    expect(out.preserved).toEqual(['_sync_replica']);
    expect(out.skipped).toEqual([]);
    expect(rows(staged, 'SELECT * FROM _sync_replica')).toEqual([
      { replica_id: 'r-live', device_id: 'd-live' },
    ]);
    expect(rows(staged, 'SELECT id, title FROM tasks_tasks ORDER BY id')).toEqual([
      { id: 'T1', title: 'snapshot' },
      { id: 'T5', title: 'snapshot five' },
    ]);
    // The live store is read only.
    expect(rows(live, 'SELECT * FROM _sync_replica')).toEqual([
      { replica_id: 'r-live', device_id: 'd-live' },
    ]);
  });

  it('carries rows holding integers past 2^53', () => {
    const staged = projectDb('staged');
    const live = projectDb('live');
    const ldb = new DatabaseSync(live);
    ldb.exec('DROP TABLE _sync_replica');
    ldb.exec('CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id INTEGER)');
    ldb.prepare('INSERT INTO _sync_replica VALUES (?, ?)').run('r', 1790866045380296367n);
    ldb.close();
    const sdb = new DatabaseSync(staged);
    sdb.exec('DROP TABLE _sync_replica');
    sdb.exec('CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id INTEGER)');
    sdb.close();
    expect(carryMachineState(staged, live, 'project').preserved).toEqual(['_sync_replica']);
    const db = new DatabaseSync(staged, { readOnly: true });
    const select = db.prepare('SELECT device_id FROM _sync_replica');
    select.setReadBigInts(true);
    expect(select.all()).toEqual([{ device_id: 1790866045380296367n }]);
    db.close();
  });

  it('empties a local-only table absent here, and skips one shaped differently', () => {
    const staged = projectDb('staged');
    const sdb = new DatabaseSync(staged);
    sdb.exec(`CREATE TABLE _sync_clock (k TEXT PRIMARY KEY, v INTEGER);
      INSERT INTO _sync_clock VALUES ('snap', 1);`);
    sdb.close();
    const live = projectDb('live');
    const ldb = new DatabaseSync(live);
    ldb.exec('DROP TABLE _sync_replica');
    ldb.exec(`CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT, extra TEXT);
      INSERT INTO _sync_replica VALUES ('r-live', 'd-live', 'x');`);
    ldb.close();
    const out = carryMachineState(staged, live, 'project');
    // Machine state never comes from another machine: absent here means empty here.
    expect(out.preserved).toEqual(['_sync_clock']);
    expect(rows(staged, 'SELECT * FROM _sync_clock')).toEqual([]);
    expect(out.skipped).toEqual(['_sync_replica']);
    expect(rows(staged, 'SELECT * FROM _sync_replica')).toEqual([
      { replica_id: 'r-staged', device_id: 'd-staged' },
    ]);
  });

  it('empties a local-only table the live store holds no rows in', () => {
    const staged = projectDb('staged');
    const live = projectDb('live');
    const ldb = new DatabaseSync(live);
    ldb.exec('DELETE FROM _sync_replica');
    ldb.close();
    const out = carryMachineState(staged, live, 'project');
    expect(out.preserved).toEqual(['_sync_replica']);
    expect(rows(staged, 'SELECT * FROM _sync_replica')).toEqual([]);
  });

  it('carries credential cells and portable-secret rows from live rows by primary key (T12966)', () => {
    // The snapshot: credentials cleared, as an unencrypted bundle carries them.
    const staged = projectDb('staged', { token: null });
    const sdb = new DatabaseSync(staged);
    sdb.exec(`UPDATE tasks_agent_credentials SET api_key_encrypted = NULL;
      INSERT INTO tasks_sessions VALUES ('S2', NULL);
      INSERT INTO tasks_agent_credentials VALUES ('C2', NULL);`);
    sdb.close();
    const live = projectDb('live', { token: 'LIVE-TOKEN' });
    const ldb = new DatabaseSync(live);
    ldb.exec(`UPDATE tasks_agent_credentials SET api_key_encrypted = 'K1';
      INSERT INTO tasks_sessions VALUES ('S3', 'GONE-TOKEN');
      INSERT INTO tasks_agent_credentials VALUES ('C3', 'K3');`);
    ldb.close();
    const out = carryMachineState(staged, live, 'project');
    expect(rows(staged, 'SELECT id, owner_auth_token FROM tasks_sessions ORDER BY id')).toEqual([
      { id: 'S1', owner_auth_token: 'LIVE-TOKEN' },
      { id: 'S2', owner_auth_token: null },
    ]);
    // A secret row this machine holds and the snapshot lacks is kept.
    expect(
      rows(staged, 'SELECT id, api_key_encrypted FROM tasks_agent_credentials ORDER BY id'),
    ).toEqual([
      { id: 'C1', api_key_encrypted: 'K1' },
      { id: 'C2', api_key_encrypted: null },
      { id: 'C3', api_key_encrypted: 'K3' },
    ]);
    expect(out.carried).toEqual(
      expect.arrayContaining([
        { table: 'tasks_sessions', columns: ['owner_auth_token'], rows: 1 },
        { table: 'tasks_agent_credentials', columns: ['api_key_encrypted'], rows: 2 },
      ]),
    );
    // S3's token has no row to go to in the snapshot: reported with its remedy.
    expect(out.lost).toEqual([
      {
        table: 'tasks_sessions',
        rows: 1,
        remedy: expect.stringContaining('cleo session start'),
      },
    ]);
  });

  it('reports credentials of a table it cannot match by key', () => {
    const staged = projectDb('staged', { token: null });
    const live = projectDb('live', { token: 'LIVE-TOKEN' });
    for (const f of [staged, live]) {
      const db = new DatabaseSync(f);
      db.exec(
        `DROP TABLE tasks_sessions; CREATE TABLE tasks_sessions (id TEXT, owner_auth_token TEXT);`,
      );
      db.prepare('INSERT INTO tasks_sessions VALUES (?, ?)').run(
        'S1',
        f === live ? 'LIVE-TOKEN' : null,
      );
      db.close();
    }
    const out = carryMachineState(staged, live, 'project');
    expect(out.skipped).toContain('tasks_sessions');
    expect(out.lost.map((l) => l.table)).toEqual(['tasks_sessions']);
  });
});

describe('column-level local-only cells (T12967)', () => {
  function registryDb(name: string, rowsIn: Array<[string, string, string]>): string {
    const file = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE nexus_project_registry (project_id TEXT PRIMARY KEY, project_hash TEXT NOT NULL,
      project_path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, brain_db_path TEXT)`);
    const ins = db.prepare('INSERT INTO nexus_project_registry VALUES (?, ?, ?, ?, ?)');
    for (const [id, p, n] of rowsIn) ins.run(id, `hash:${p}`, p, n, `${p}/.cleo/brain.db`);
    db.close();
    return file;
  }
  const hashOf = (file: string) =>
    buildVaultManifest(file, { scope: 'global', hashKey: KEY, root: null }).manifest.tables[
      'nexus_project_registry'
    ];

  it('lists the registry columns that never sync', () => {
    expect(vaultLocalColumns('global', 'nexus_project_registry')).toEqual(
      expect.arrayContaining(['project_path', 'project_hash', 'brain_db_path', 'tasks_db_path']),
    );
    expect(vaultLocalColumns('global', 'nexus_project_registry')).not.toContain('name');
    expect(vaultLocalColumns('project', 'tasks_sessions')).toEqual(['owner_auth_token']);
  });

  it('hashes them as NULL: machines that differ only in paths match', () => {
    const a = hashOf(registryDb('a', [['p1', '/a/p1', 'one']]));
    const b = hashOf(registryDb('b', [['p1', '/b/p1', 'one']]));
    const renamed = hashOf(registryDb('c', [['p1', '/a/p1', 'ONE']]));
    expect(b).toEqual(a);
    expect(renamed?.hash).not.toBe(a?.hash);
  });

  it("restore keeps this machine's values for them, by primary key", () => {
    const staged = registryDb('staged', [
      ['p1', '/a/p1', 'one'],
      ['p2', '/a/p2', 'two'],
    ]);
    const live = registryDb('live', [['p1', '/b/p1', 'one (old name)']]);
    const out = carryMachineState(staged, live, 'global');
    const db = new DatabaseSync(staged, { readOnly: true });
    const got = db
      .prepare(
        'SELECT project_id, project_path, project_hash, brain_db_path, name FROM nexus_project_registry ORDER BY 1',
      )
      .all();
    db.close();
    expect(got).toEqual([
      {
        project_id: 'p1',
        project_path: '/b/p1',
        project_hash: 'hash:/b/p1',
        brain_db_path: '/b/p1/.cleo/brain.db',
        name: 'one',
      },
      // p2 is on the other machine only: its paths are not brought here (#1773 H2).
      {
        project_id: 'p2',
        project_path: `${VAULT_REMOTE_PATH_PREFIX}nexus_project_registry:["p2"]:project_path`,
        project_hash: 'hash:/a/p2',
        brain_db_path: null,
        name: 'two',
      },
    ]);
    expect(out.carried.map((c) => c.table)).toEqual(['nexus_project_registry']);
    expect(out.lost).toEqual([]);
  });
});

describe('pseudo-table entries (T12969)', () => {
  it('keys other databases with names the wire contract accepts', () => {
    expect(vaultDatabaseKey('blobs/manifest.db')).toBe('zz_vault_db_blobs_manifest_db');
    expect(vaultDatabaseKey('attachments/index.db')).toBe('zz_vault_db_attachments_index_db');
    const long = vaultDatabaseKey(`${'deep/'.repeat(20)}x.db`);
    expect(long).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
  });

  it('hashes the file inventory by path and content, independent of order', () => {
    const a = vaultFilesEntry(
      [
        { relPath: 'adrs/1.md', sha256: 'a'.repeat(64) },
        { relPath: 'notes/x.md', sha256: 'b'.repeat(64) },
      ],
      KEY,
    );
    const b = vaultFilesEntry(
      [
        { relPath: 'notes/x.md', sha256: 'b'.repeat(64) },
        { relPath: 'adrs/1.md', sha256: 'a'.repeat(64) },
      ],
      KEY,
    );
    const edited = vaultFilesEntry(
      [
        { relPath: 'adrs/1.md', sha256: 'c'.repeat(64) },
        { relPath: 'notes/x.md', sha256: 'b'.repeat(64) },
      ],
      KEY,
    );
    expect(a).toEqual(b);
    expect(a.rows).toBe(2);
    expect(edited.rows).toBe(2);
    expect(edited.hash).not.toBe(a.hash);
  });
});

describe('carryMachineState keys rows by a stable key, never a machine-minted id (#1773 H1)', () => {
  function globalDb(name: string, seed: string): string {
    const file = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE skills_skills (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
        install_path TEXT NOT NULL, canonical_path TEXT, version TEXT);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY NOT NULL, provider TEXT NOT NULL, label TEXT NOT NULL,
        auth_type TEXT NOT NULL, secret_enc TEXT);
      CREATE UNIQUE INDEX ux_accounts_provider_label ON accounts (provider, label);
      CREATE TABLE agent_service_grants (agent_id TEXT NOT NULL, service_connection_id INTEGER NOT NULL,
        scope TEXT, PRIMARY KEY (agent_id, service_connection_id));
      ${seed}
      -- T13467: row uids, still unfilled on a live store (filled at open).
      ALTER TABLE accounts ADD COLUMN uid TEXT;
      CREATE UNIQUE INDEX uq_accounts_uid ON accounts (uid);
      ALTER TABLE agent_service_grants ADD COLUMN uid TEXT;
      CREATE UNIQUE INDEX uq_agent_service_grants_uid ON agent_service_grants (uid);
    `);
    db.close();
    return file;
  }
  const read = (file: string, sql: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };

  it('matches on the natural key when ids diverge, and inserts live-only secrets with a new id', () => {
    // The snapshot (machine A) and this machine (B) minted different ids for the same names.
    const staged = globalDb(
      'staged',
      `INSERT INTO skills_skills VALUES (1, 'alpha', '/A/skills/alpha', '/A/c/alpha', '1'),
                                        (2, 'beta', '/A/skills/beta', NULL, '2');
       INSERT INTO accounts VALUES (1, 'openai', 'work', 'key', NULL), (2, 'anthropic', 'home', 'key', NULL);
       INSERT INTO agent_service_grants VALUES ('ag', 1, 'snapshot');`,
    );
    const live = globalDb(
      'live',
      `INSERT INTO skills_skills VALUES (7, 'beta', '/B/skills/beta', '/B/c/beta', 'old'),
                                        (1, 'gamma', '/B/skills/gamma', NULL, '1');
       INSERT INTO accounts VALUES (5, 'anthropic', 'home', 'key', 'SECRET-HOME'),
                                   (2, 'google', 'x', 'key', 'SECRET-X');
       INSERT INTO agent_service_grants VALUES ('ag', 5, 'live');`,
    );
    const out = carryMachineState(staged, live, 'global');
    // beta matched by name, not by id 7 or id 2; alpha (id 1) is NOT gamma's id 1.
    expect(
      read(
        staged,
        'SELECT id, name, install_path, canonical_path, version FROM skills_skills ORDER BY id',
      ),
    ).toEqual([
      {
        id: 1,
        name: 'alpha',
        install_path: `${VAULT_REMOTE_PATH_PREFIX}skills_skills:["alpha"]:install_path`,
        canonical_path: null,
        version: '1',
      },
      {
        id: 2,
        name: 'beta',
        install_path: '/B/skills/beta',
        canonical_path: '/B/c/beta',
        version: '2',
      },
    ]);
    // accounts matched by (provider, label): anthropic/home gets B's secret on A's id 2;
    // google/x (B only) is inserted under a fresh id, not B's id 2.
    expect(
      read(staged, 'SELECT provider, label, secret_enc FROM accounts ORDER BY provider'),
    ).toEqual([
      { provider: 'anthropic', label: 'home', secret_enc: 'SECRET-HOME' },
      { provider: 'google', label: 'x', secret_enc: 'SECRET-X' },
      { provider: 'openai', label: 'work', secret_enc: null },
    ]);
    expect(read(staged, "SELECT id FROM accounts WHERE provider = 'anthropic'")).toEqual([
      { id: 2 },
    ]);
    // agent_service_grants has no stable key (its key holds a machine-minted id, and its
    // uid index is unfilled on a live store, T13467): kept whole from live.
    expect(out.preserved).toContain('agent_service_grants');
    expect(read(staged, 'SELECT * FROM agent_service_grants')).toEqual([
      { agent_id: 'ag', service_connection_id: 5, scope: 'live', uid: null },
    ]);
    expect(out.scrubbed).toEqual([{ table: 'skills_skills', rows: 1 }]);
    expect(out.lost).toEqual([]);
  });

  it('skips and reports a table with local columns and no stable key', () => {
    const mk = (name: string, p: string, secret: string | null) => {
      const file = path.join(tmp, `${name}.db`);
      const db = new DatabaseSync(file);
      // A credential-bearing table keyed only by a machine-minted integer id.
      db.exec(
        'CREATE TABLE agent_registry_agents (id INTEGER PRIMARY KEY, name TEXT, cant_path TEXT, api_key_encrypted TEXT)',
      );
      db.prepare('INSERT INTO agent_registry_agents VALUES (1, ?, ?, ?)').run('agent', p, secret);
      db.close();
      return file;
    };
    const staged = mk('staged', '/A/cant', null);
    const live = mk('live', '/B/cant', 'KEY');
    const out = carryMachineState(staged, live, 'global');
    expect(out.skipped).toContain('agent_registry_agents');
    expect(out.lost.map((l) => l.table)).toEqual(['agent_registry_agents']);
    // Never merged by id 1: the live key is not copied onto the snapshot's row.
    expect(read(staged, 'SELECT api_key_encrypted FROM agent_registry_agents')).toEqual([
      { api_key_encrypted: null },
    ]);
  });

  it('keeps a relocatable path under the snapshot root; clears any other foreign path', () => {
    const file = (name: string, rows: Array<[string, string]>) => {
      const f = path.join(tmp, `${name}.db`);
      const db = new DatabaseSync(f);
      // tasks_tasks: claimed_by_session is non-syncing; tasks_commits: project_hash is.
      db.exec(
        'CREATE TABLE docs_manifest_entries (id TEXT PRIMARY KEY, title TEXT, output_file TEXT)',
      );
      for (const [id, out] of rows) {
        db.prepare('INSERT INTO docs_manifest_entries VALUES (?, ?, ?)').run(id, id, out);
      }
      db.close();
      return f;
    };
    const staged = file('staged', [
      ['d1', '/A/root/.cleo/docs/d1.md'],
      ['d2', '/elsewhere/d2.md'],
    ]);
    const live = file('live', []);
    const out = carryMachineState(staged, live, 'project', { snapshotRoot: '/A/root' });
    // output_file is not a column the relocation rewrites, so even a path under the
    // snapshot root would stay the other machine's: both are cleared (nullable).
    expect(read(staged, 'SELECT id, output_file FROM docs_manifest_entries ORDER BY id')).toEqual([
      { id: 'd1', output_file: null },
      { id: 'd2', output_file: null },
    ]);
    expect(out.scrubbed).toEqual([{ table: 'docs_manifest_entries', rows: 2 }]);
  });
});

describe('round 3 (#1773)', () => {
  it('compares an absent table as equal to an emptied one, and ignores the fork label', () => {
    const a = build(projectDb('a')).manifest;
    const emptied = {
      tables: {
        ...a.tables,
        zz_vault_db_blobs_manifest_db: { rows: 0, hash: emptyVaultTableHash(KEY, 'x') },
        [VAULT_FORK_KEY]: vaultForkEntry(KEY, 'cp-1'),
      },
    };
    expect(sameVaultManifest(a, emptied)).toBe(true);
    expect(compareVaultManifests(a, emptied).map((d) => d.table)).not.toContain(VAULT_FORK_KEY);
    expect(isVaultForkManifest(emptied)).toBe(true);
    expect(isVaultForkManifest(a)).toBe(false);
    expect(vaultForkEntry(KEY, 'cp-1')).toEqual({
      rows: 0,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const nonEmpty = { tables: { ...a.tables, zz_vault_db_x: { rows: 1, hash: 'f'.repeat(64) } } };
    expect(sameVaultManifest(a, nonEmpty)).toBe(false);
  });

  it('hashes config.json relocation-aware: a relocated copy matches, an edit does not', async () => {
    const write = (name: string, body: object) => {
      const f = path.join(tmp, name);
      fs.writeFileSync(f, JSON.stringify(body, null, 2));
      return f;
    };
    const at = (root: string) => ({ scope: 'project' as const, root });
    const atA = write('a.json', { root: '/A/proj/data', note: 'x' });
    const source = await vaultFileDigest(atA, 'config.json', at('/A/proj'));
    // The relocated copy (other root, other formatting) hashes like its source.
    const atB = path.join(tmp, 'b.json');
    fs.writeFileSync(atB, JSON.stringify({ root: '/B/proj/data', note: 'x' }));
    expect(await vaultFileDigest(atB, 'config.json', at('/B/proj'))).toBe(source);
    // Key order is not content (T13022).
    const reordered = write('r.json', { note: 'x', root: '/B/proj/data' });
    expect(await vaultFileDigest(reordered, 'config.json', at('/B/proj'))).toBe(source);
    const edited = write('c.json', { root: '/B/proj/data', note: 'y' });
    expect(await vaultFileDigest(edited, 'config.json', at('/B/proj'))).not.toBe(source);
    // Any other file is its plain SHA-256.
    const plain = crypto.createHash('sha256').update(fs.readFileSync(atA)).digest('hex');
    expect(await vaultFileDigest(atA, 'notes.json', at('/A/proj'))).toBe(plain);
  });

  it('hashes the global config.json by content, without its install id (T13022)', async () => {
    const write = (name: string, body: object) => {
      const f = path.join(tmp, name);
      fs.writeFileSync(f, JSON.stringify(body, null, 2));
      return f;
    };
    const global = { scope: 'global' as const, root: null };
    const a = write('ga.json', { llm: { m: 1 }, telemetry: { enabled: false, installId: 'id-a' } });
    const b = write('gb.json', { telemetry: { installId: 'id-b', enabled: false }, llm: { m: 1 } });
    const none = write('gc.json', { llm: { m: 1 }, telemetry: { enabled: false } });
    const changed = write('gd.json', {
      llm: { m: 2 },
      telemetry: { enabled: false, installId: 'id-a' },
    });
    const digest = (f: string) => vaultFileDigest(f, 'config.json', global);
    expect(await digest(b)).toBe(await digest(a));
    expect(await digest(none)).toBe(await digest(a));
    expect(await digest(changed)).not.toBe(await digest(a));
    // Another global file is its plain SHA-256.
    const plain = crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex');
    expect(await vaultFileDigest(a, 'other.json', global)).toBe(plain);
  });

  it('lists the registry strip columns a snapshot never carries', () => {
    expect(vaultStripColumns('global')['nexus_project_git_state']).toEqual(['remote_url']);
    expect(Object.values(vaultStripColumns('project')).flat()).not.toContain('verification_json');
  });

  it('carries against no store: local-only tables emptied, non-syncing cells cleared', () => {
    const file = path.join(tmp, 'staged.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT, claimed_by_session TEXT, lease_expires_at INTEGER);
      CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT);
      INSERT INTO tasks_tasks VALUES ('T1', 'one', 'sess-a', 99);
      INSERT INTO _sync_replica VALUES ('r-a', 'd-a');
    `);
    db.close();
    const out = carryMachineState(file, null, 'project', { snapshotRoot: '/A/root' });
    const read = (q: string) => {
      const r = new DatabaseSync(file, { readOnly: true });
      try {
        return r.prepare(q).all();
      } finally {
        r.close();
      }
    };
    expect(read('SELECT * FROM _sync_replica')).toEqual([]);
    expect(read('SELECT id, title, claimed_by_session, lease_expires_at FROM tasks_tasks')).toEqual(
      [{ id: 'T1', title: 'one', claimed_by_session: null, lease_expires_at: null }],
    );
    expect(out.lost).toEqual([]);

    // Global: a NOT NULL path becomes a placeholder; a NOT NULL counter its default.
    const g = path.join(tmp, 'global.db');
    const gdb = new DatabaseSync(g);
    gdb.exec(`CREATE TABLE nexus_project_registry (project_id TEXT PRIMARY KEY, project_hash TEXT NOT NULL,
        project_path TEXT NOT NULL UNIQUE, name TEXT NOT NULL, task_count INTEGER NOT NULL DEFAULT 0);
      INSERT INTO nexus_project_registry VALUES ('p1', 'h1', '/A/p1', 'one', 12);`);
    gdb.close();
    carryMachineState(g, null, 'global');
    const r = new DatabaseSync(g, { readOnly: true });
    expect(
      r.prepare('SELECT project_hash, project_path, task_count FROM nexus_project_registry').all(),
    ).toEqual([
      {
        project_hash: 'h1',
        project_path: `${VAULT_REMOTE_PATH_PREFIX}nexus_project_registry:["p1"]:project_path`,
        task_count: 0,
      },
    ]);
    r.close();
  });
});

describe('round 4 (#1773)', () => {
  it('NULLs strip columns on every row instead of carrying this machine values (T13022)', () => {
    const mk = (name: string, rows: Array<[string, number | null]>) => {
      const f = path.join(tmp, `${name}.db`);
      const db = new DatabaseSync(f);
      db.exec(
        'CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT, tree_id INTEGER)',
      );
      const ins = db.prepare('INSERT INTO brain_observations VALUES (?, ?, ?)');
      for (const [id, tree] of rows) ins.run(id, `n-${id}`, tree);
      db.close();
      return f;
    };
    // The snapshot's trees came from the pusher; this machine's tree ids point at its own.
    const staged = mk('staged', [
      ['O1', 7],
      ['O2', 8],
    ]);
    const live = mk('live', [['O1', 42]]);
    carryMachineState(staged, live, 'project', { snapshotRoot: '/A/root' });
    const db = new DatabaseSync(staged, { readOnly: true });
    expect(db.prepare('SELECT id, tree_id FROM brain_observations ORDER BY id').all()).toEqual([
      { id: 'O1', tree_id: null },
      { id: 'O2', tree_id: null },
    ]);
    db.close();
  });
});

describe('carry and the journal triggers (#1778)', () => {
  it('suspends capture and side-effect triggers while carrying, and leaves the flag table empty', () => {
    const f = path.join(tmp, 'staged.db');
    const db = new DatabaseSync(f);
    db.exec(`
      CREATE TABLE cleo_trigger_suspend (scope TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT, tree_id INTEGER);
      CREATE TABLE zz_captured (id TEXT);
      CREATE TRIGGER _sync_cap_brain_observations_u AFTER UPDATE ON brain_observations
        WHEN NOT EXISTS (SELECT 1 FROM cleo_trigger_suspend WHERE scope IN ('capture', 'all'))
        BEGIN INSERT INTO zz_captured VALUES (NEW.id); END;
      INSERT INTO brain_observations VALUES ('O1', 'n', 7);
    `);
    db.close();
    carryMachineState(f, null, 'project', { snapshotRoot: '/A/root' });
    const read = new DatabaseSync(f, { readOnly: true });
    expect(read.prepare('SELECT tree_id FROM brain_observations').all()).toEqual([
      { tree_id: null },
    ]);
    expect(read.prepare('SELECT * FROM zz_captured').all()).toEqual([]);
    expect(read.prepare('SELECT * FROM cleo_trigger_suspend').all()).toEqual([]);
    read.close();
  });
});

describe('carry keeps its own trigger suspension (#1773 R6-1)', () => {
  it('R6PROBE-1: a table sorting after cleo_trigger_suspend is still carried with capture suspended', () => {
    const mk = (name: string, token: string | null) => {
      const f = path.join(tmp, `${name}.db`);
      const db = new DatabaseSync(f);
      db.exec(TRIGGER_SUSPEND_TABLE_DDL);
      db.exec(`
        CREATE TABLE tasks_sessions (id TEXT PRIMARY KEY, owner_auth_token TEXT);
        CREATE TABLE zz_captured (id TEXT);
        CREATE TRIGGER _sync_cap_tasks_sessions_u AFTER UPDATE ON tasks_sessions
          WHEN NOT EXISTS (SELECT 1 FROM cleo_trigger_suspend WHERE scope IN ('capture', 'all'))
          BEGIN INSERT INTO zz_captured VALUES (NEW.id); END;
      `);
      db.prepare('INSERT INTO tasks_sessions VALUES (?, ?)').run('S1', token);
      db.close();
      return f;
    };
    const staged = mk('staged', null);
    const live = mk('live', 'OWNER-TOKEN');
    carryMachineState(staged, live, 'project', { snapshotRoot: '/A/root' });
    const db = new DatabaseSync(staged, { readOnly: true });
    // The credential was carried (an UPDATE on a table sorting after the flag table)...
    expect(db.prepare('SELECT owner_auth_token FROM tasks_sessions').all()).toEqual([
      { owner_auth_token: 'OWNER-TOKEN' },
    ]);
    // ...without a capture, and the suspension left nothing behind.
    expect(db.prepare('SELECT * FROM zz_captured').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM cleo_trigger_suspend').all()).toEqual([]);
    db.close();
  });
});

describe('carry keeps the staged file schema state (T13104)', () => {
  const JOURNAL_DDL =
    'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC, name TEXT, applied_at TEXT)';
  /** A store with a migration journal, a conduit ledger and sentinel, and machine state. */
  const store = (name: string, journal: Array<[string, string | null]>, replica: string | null) => {
    const f = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(f);
    db.exec(`${JOURNAL_DDL};
      CREATE TABLE _conduit_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE _conduit_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT);`);
    const ins = db.prepare(
      'INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES (?, ?, ?, ?)',
    );
    for (const [i, [n, at]] of journal.entries()) ins.run(`hash-${n}`, i + 1, n, at);
    db.prepare('INSERT INTO _conduit_migrations VALUES (?, ?)').run(`conduit-${name}`, 1);
    db.prepare('INSERT INTO _conduit_meta VALUES (?, ?, ?)').run('schema_version', name, 1);
    if (replica) db.prepare('INSERT INTO _sync_replica VALUES (?, ?)').run(replica, 'd');
    db.close();
    return f;
  };
  const read = (f: string, q: string) => {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      return db.prepare(q).all();
    } finally {
      db.close();
    }
  };
  const SNAPSHOT_JOURNAL: Array<[string, string | null]> = [
    ['0001_baseline', '2026-10-02T22:07:13.779Z'],
    ['0002_stamped_upstream', null],
    ['0003_newer', '2026-10-02T22:07:14.000Z'],
  ];
  const stateOf = (f: string) => ({
    journal: read(f, 'SELECT id, hash, created_at, name, applied_at FROM __drizzle_migrations'),
    conduit: read(f, 'SELECT * FROM _conduit_migrations'),
    meta: read(f, 'SELECT * FROM _conduit_meta'),
  });

  it('a new machine (no live store) keeps the snapshot journal; other machine state is still emptied', () => {
    const staged = store('staged', SNAPSHOT_JOURNAL, 'r-pusher');
    const before = stateOf(staged);
    const out = carryMachineState(staged, null, 'project', { snapshotRoot: '/A/root' });
    expect(stateOf(staged)).toEqual(before);
    expect(read(staged, 'SELECT * FROM _sync_replica')).toEqual([]);
    expect(out.preserved).toEqual(['_sync_replica']);
    expect(out.skipped).toEqual([]);
  });

  it("a pull keeps the snapshot journal over this machine's own, and still carries machine state", () => {
    const staged = store('staged', SNAPSHOT_JOURNAL, 'r-pusher');
    const live = store('live', [['0001_baseline', '2026-01-01T00:00:00.000Z']], 'r-mine');
    const before = stateOf(staged);
    const out = carryMachineState(staged, live, 'project', { snapshotRoot: '/A/root' });
    expect(stateOf(staged)).toEqual(before);
    expect(read(staged, 'SELECT replica_id FROM _sync_replica')).toEqual([
      { replica_id: 'r-mine' },
    ]);
    expect(out.preserved).toEqual(['_sync_replica']);
    // A journal shaped differently here is not "skipped": it is the snapshot's either way.
    const odd = store('odd', [], null);
    const db = new DatabaseSync(odd);
    db.exec(
      'DROP TABLE __drizzle_migrations; CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC)',
    );
    db.close();
    const staged2 = store('staged2', SNAPSHOT_JOURNAL, null);
    expect(carryMachineState(staged2, odd, 'project').skipped).toEqual([]);
    expect(stateOf(staged2).journal).toEqual(before.journal);
  });

  it('the global store keeps its journal, agent-registry ledger and sentinel', () => {
    const f = path.join(tmp, 'global.db');
    const db = new DatabaseSync(f);
    db.exec(`${JOURNAL_DDL};
      CREATE TABLE _agent_registry_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE _agent_registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES ('h', 1, 'g1', 'at');
      INSERT INTO _agent_registry_migrations VALUES ('init', 1);
      INSERT INTO _agent_registry_meta VALUES ('schema_version', '7', 1);`);
    db.close();
    carryMachineState(f, null, 'global');
    expect(read(f, 'SELECT name FROM __drizzle_migrations')).toEqual([{ name: 'g1' }]);
    expect(read(f, 'SELECT name FROM _agent_registry_migrations')).toEqual([{ name: 'init' }]);
    expect(read(f, 'SELECT value FROM _agent_registry_meta')).toEqual([{ value: '7' }]);
  });

  it('every schema-state table is local-only in its scope (never synced, never in the manifest)', () => {
    for (const scope of ['project', 'global'] as const) {
      for (const t of SCHEMA_STATE_TABLES[scope]) {
        const c = classifyTable(scope, t);
        expect({ scope, t, class: c.kind === 'entry' ? c.class : c.kind }).toEqual({
          scope,
          t,
          class: 'local-only',
        });
        expect(isVaultManifestTable(scope, t)).toBe(false);
      }
    }
  });
});

describe('carry settles the reconcile record against the bare tables as restored (T13324)', () => {
  /**
   * A store whose twin holds T1 and whose bare `tasks` (local-only) holds
   * `bare`; with `record`, the store recorded a reconcile carrying that bare
   * table (T13320). A recorded T2 the twin lacks was carried and deleted since.
   */
  const store = (name: string, bare: readonly string[], record: boolean) => {
    const f = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(f);
    db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO tasks_tasks VALUES ('T1', 'legacy');`);
    const ins = db.prepare("INSERT INTO tasks VALUES (?, 'legacy')");
    for (const id of bare) ins.run(id);
    if (record) recordBareAccounts(db, [bareTableDigest(db, 'main', 'tasks')], `run-${name}`);
    db.close();
    return f;
  };
  const records = (f: string) => {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      const has = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(BARE_ACCOUNTS_TABLE);
      return has === undefined
        ? []
        : db.prepare(`SELECT bare_table, run FROM "${BARE_ACCOUNTS_TABLE}"`).all();
    } finally {
      db.close();
    }
  };
  const strands = (f: string) => {
    const db = new DatabaseSync(f);
    try {
      return legacyStrands(db);
    } finally {
      db.close();
    }
  };

  it("a pull keeps the snapshot's record when this machine's bare table matches it", () => {
    const staged = store('staged', ['T1', 'T2'], true);
    const live = store('live', ['T1', 'T2'], false);
    // Carrying this machine's record (none) would refuse the restored store.
    expect(strands(live)).toEqual([
      { bareTable: 'tasks', table: 'tasks_tasks', missing: 1, shadowed: 0 },
    ]);
    const out = carryMachineState(staged, live, 'project');
    expect(records(staged)).toEqual([{ bare_table: 'tasks', run: 'run-staged' }]);
    expect(out.preserved).not.toContain(BARE_ACCOUNTS_TABLE);
    expect(out.skipped).not.toContain(BARE_ACCOUNTS_TABLE);
    expect(strands(staged)).toEqual([]);
  });

  it("a pull keeps this machine's record when the snapshot has none that matches", () => {
    const staged = store('staged', ['T1', 'T2'], false);
    const live = store('live', ['T1', 'T2'], true);
    carryMachineState(staged, live, 'project');
    expect(records(staged)).toEqual([{ bare_table: 'tasks', run: 'run-live' }]);
    expect(strands(staged)).toEqual([]);
  });

  it('a record whose key digest does not match the bare table as restored is dropped', () => {
    const staged = store('staged', ['T1', 'T2'], true);
    const live = store('live', ['T1', 'T2', 'T3'], false);
    carryMachineState(staged, live, 'project');
    expect(records(staged)).toEqual([]);
    expect(strands(staged)).toEqual([
      { bareTable: 'tasks', table: 'tasks_tasks', missing: 2, shadowed: 0 },
    ]);
  });

  it('a new machine has no bare rows, so the record goes and nothing is stranded', () => {
    const staged = store('staged', ['T1', 'T2'], true);
    carryMachineState(staged, null, 'project', { snapshotRoot: '/A/root' });
    expect(records(staged)).toEqual([]);
    expect(strands(staged)).toEqual([]);
  });

  it('every snapshot-state table is local-only in its scope (never synced, never in the manifest)', () => {
    expect(SNAPSHOT_STATE_TABLES.project).toContain(BARE_ACCOUNTS_TABLE);
    for (const scope of ['project', 'global'] as const) {
      for (const t of SNAPSHOT_STATE_TABLES[scope]) {
        const c = classifyTable(scope, t);
        expect({ scope, t, class: 'class' in c ? c.class : c.kind }).toEqual({
          scope,
          t,
          class: 'local-only',
        });
        expect(isVaultManifestTable(scope, t)).toBe(false);
      }
    }
  });
});

describe('carry takes file-state keys from the snapshot, machine keys from the live store (T13107, T13108)', () => {
  const META =
    'CREATE TABLE tasks_row_identity_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)';
  const SYNC_META =
    'CREATE TABLE _sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)';
  const make = (
    name: string,
    meta: Record<string, string> | null,
    syncMeta: Record<string, string> | null,
  ) => {
    const f = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(f);
    db.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT)');
    if (meta) {
      db.exec(META);
      const ins = db.prepare('INSERT INTO tasks_row_identity_meta VALUES (?, ?)');
      for (const [k, v] of Object.entries(meta)) ins.run(k, v);
    }
    if (syncMeta) {
      db.exec(SYNC_META);
      const ins = db.prepare('INSERT INTO _sync_meta VALUES (?, ?, ?)');
      for (const [k, v] of Object.entries(syncMeta)) ins.run(k, v, 't');
    }
    db.close();
    return f;
  };
  const kv = (f: string, table: string) => {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      return Object.fromEntries(
        (
          db.prepare(`SELECT key, value FROM ${table} ORDER BY key`).all() as Array<{
            key: string;
            value: string;
          }>
        ).map((r) => [r.key, r.value]),
      );
    } finally {
      db.close();
    }
  };
  const LIVE_SYNC = {
    'schema:20260929140000_t12342-sync-clock': 'h1',
    'schema:20261001170000_t12984-sealer': 'h3',
    'sync.capture': '1',
    'sync.seal': '1',
    min_writer_version: '2026.10.2',
    'seq:r-live:project:p': '7',
  };

  it('row-identity markers come from the snapshot; local rename records stay this store’s', () => {
    const staged = make(
      'staged',
      { row_identity_recipe: 'snap-recipe', 'renamed_from:tasks_tasks:T1': 'snap-rename' },
      null,
    );
    const live = make(
      'live',
      {
        row_identity_recipe: 'live-recipe',
        row_identity_synced: 'live-synced',
        timestamp_canon_v1: 'done',
        'renamed_from:tasks_tasks:T9': 'live-rename',
      },
      null,
    );
    const out = carryMachineState(staged, live, 'project');
    expect(kv(staged, 'tasks_row_identity_meta')).toEqual({
      row_identity_recipe: 'snap-recipe',
      'renamed_from:tasks_tasks:T9': 'live-rename',
    });
    expect(out.preserved).toContain('tasks_row_identity_meta');
  });

  it('the sync-schema ledger comes from the snapshot; flags, writer floor and seqs stay this machine’s', () => {
    const staged = make('staged', null, {
      'schema:20260929140000_t12342-sync-clock': 'h1',
      'sync.capture': '0',
      'seq:r-pusher:project:p': '3',
    });
    const live = make('live', null, LIVE_SYNC);
    carryMachineState(staged, live, 'project');
    expect(kv(staged, '_sync_meta')).toEqual({
      'schema:20260929140000_t12342-sync-clock': 'h1',
      'sync.capture': '1',
      'sync.seal': '1',
      min_writer_version: '2026.10.2',
      'seq:r-live:project:p': '7',
    });
  });

  it('suspect marks come from the snapshot: its uncaptured writes keep their repair signal (T13677)', () => {
    const staged = make('staged', null, {
      'schema:20260929140000_t12342-sync-clock': 'h1',
      'suspect:tasks_tasks': '2026-10-13T00:00:00.000Z',
    });
    const live = make('live', null, { ...LIVE_SYNC, 'suspect:brain_observations': 'x' });
    carryMachineState(staged, live, 'project');
    const meta = kv(staged, '_sync_meta');
    expect(meta['suspect:tasks_tasks']).toBe('2026-10-13T00:00:00.000Z');
    expect(meta['suspect:brain_observations']).toBeUndefined();
    expect(meta['sync.capture']).toBe('1');
  });

  it.each([
    'project',
    'global',
  ] as const)('what a %s file remembers of rows that are gone comes from the snapshot (T16505)', (scope) => {
    const tbl = 'brain_weight_history';
    const clock = (phys: number, n: number) =>
      encodeHlc({ phys, ctr: 0, replica: `0192ffff-7f00-7000-8000-00000000000${n}` });
    const ofTheFile = [clock(1, 1), clock(2, 2)];
    const remember = (name: string, id: string, clocks: string[]) => {
      const f = make(name, null, { 'schema:x': 'h', 'sync.capture': name });
      const db = new DatabaseSync(f);
      db.exec('CREATE TABLE brain_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      rememberDeletedNumbers(db, 'brain_decisions', [id]);
      for (const cutoffHlc of clocks) rememberPruneCutoff(db, { tbl, cutoffHlc });
      db.close();
      return f;
    };
    const staged = remember('staged', 'D041', ofTheFile);
    const live = remember('live', 'D007', [clock(3, 2), clock(4, 3)]);
    for (const from of [live, null]) {
      carryMachineState(staged, from, scope);
      const db = new DatabaseSync(staged, { readOnly: true });
      try {
        expect(highestDeletedNumber(db, 'brain_decisions')).toBe(41);
        expect(pruneCutoffsOf(db, tbl).map((c) => c.cutoffHlc)).toEqual(ofTheFile);
      } finally {
        db.close();
      }
    }
  });

  it("a shape mismatch still replaces the pusher's machine keys, over the shared columns (T13677)", () => {
    const staged = make('staged', null, {
      'schema:20260929140000_t12342-sync-clock': 'h1',
      'sync.capture': '0',
      'seq:r-pusher:project:p': '3',
    });
    // The snapshot's _sync_meta has a column this machine's table lacks.
    const db = new DatabaseSync(staged);
    db.exec('ALTER TABLE _sync_meta ADD COLUMN note TEXT');
    db.close();
    const live = make('live', null, LIVE_SYNC);
    const out = carryMachineState(staged, live, 'project');
    expect(kv(staged, '_sync_meta')).toEqual({
      'schema:20260929140000_t12342-sync-clock': 'h1',
      'sync.capture': '1',
      'sync.seal': '1',
      min_writer_version: '2026.10.2',
      'seq:r-live:project:p': '7',
    });
    expect(out.preserved).toContain('_sync_meta');
    expect(out.skipped).not.toContain('_sync_meta');
  });

  it('a snapshot without _sync_meta keeps this machine’s flags, with no ledger (the schema re-applies)', () => {
    const staged = make('staged', null, null);
    const live = make('live', null, LIVE_SYNC);
    carryMachineState(staged, live, 'global');
    const meta = kv(staged, '_sync_meta');
    expect(meta['sync.capture']).toBe('1');
    expect(Object.keys(meta).filter((k) => k.startsWith('schema:'))).toEqual([]);
  });

  it('a new machine (no live store) keeps the file keys and drops the pusher’s machine keys', () => {
    const staged = make(
      'staged',
      { timestamp_canon_v1: 'done', 'renamed_from:tasks_tasks:T1': 'snap' },
      { 'schema:x': 'h', 'sync.capture': '1' },
    );
    carryMachineState(staged, null, 'project');
    expect(kv(staged, 'tasks_row_identity_meta')).toEqual({ timestamp_canon_v1: 'done' });
    expect(kv(staged, '_sync_meta')).toEqual({ 'schema:x': 'h' });
  });

  it('the audit-scrub marker comes from the file, so a pre-scrub snapshot is scrubbed again (T13864)', () => {
    const token = `gho_${'a'.repeat(36)}`;
    const staged = make('staged', { row_identity_recipe: 'snap-recipe' }, null);
    const db = new DatabaseSync(staged);
    db.exec(TRIGGER_SUSPEND_TABLE_DDL);
    db.exec('CREATE TABLE tasks_audit_log (id TEXT PRIMARY KEY, details_json TEXT)');
    db.prepare('INSERT INTO tasks_audit_log VALUES (?, ?)').run('a1', JSON.stringify({ token }));
    db.close();
    const live = make(
      'live',
      { [AUDIT_SCRUB_MARKER]: 'live-done' },
      { [AUDIT_SCRUB_MARKER]: 'live-done' },
    );
    carryMachineState(staged, live, 'project');
    expect(kv(staged, 'tasks_row_identity_meta')[AUDIT_SCRUB_MARKER]).toBeUndefined();

    const opened = new DatabaseSync(staged);
    try {
      expect(scrubAuditSecrets(opened).status).toBe('done');
      const row = opened.prepare('SELECT details_json FROM tasks_audit_log').get() as {
        details_json: string;
      };
      expect(row.details_json).not.toContain(token);
    } finally {
      opened.close();
    }
    expect(kv(staged, 'tasks_row_identity_meta')[AUDIT_SCRUB_MARKER]).toBe('done');

    const global = make('global-staged', null, { 'schema:x': 'h' });
    carryMachineState(global, live, 'global');
    expect(kv(global, '_sync_meta')[AUDIT_SCRUB_MARKER]).toBeUndefined();
  });

  it('every file-state key table is local-only in its scope', () => {
    for (const scope of ['project', 'global'] as const) {
      for (const t of Object.keys(FILE_STATE_KEYS[scope])) {
        const c = classifyTable(scope, t);
        expect({ scope, t, class: 'class' in c ? c.class : c.kind }).toEqual({
          scope,
          t,
          class: 'local-only',
        });
      }
    }
  });
});

describe('restore reads are bounded (T15132)', () => {
  /** Bytes of one payload cell: far more than a page of key and local columns. */
  const PAYLOAD = 64 * 1024;
  /** A read returning more than this materialized payload, not a bounded page. */
  const READ_CAP = 4 * PAYLOAD;
  /** Rowids across two keyset pages, plus a negative and a 64-bit one. */
  const ROWIDS = [-5n, ...Array.from({ length: 160 }, (_, i) => BigInt(i + 1)), 2n ** 62n];
  /** The payload row `rid` carries, built in SQL so the fixture never holds it in JS. */
  const payloadSql = (rid: string) =>
    `'row ' || ${rid} || ' /A/root ' || hex(zeroblob(${PAYLOAD / 2}))`;

  /** The largest result (string and blob bytes) any `StatementSync#all` call returned during `fn`. */
  function largestRead(fn: () => void): number {
    const spy = vi.spyOn(StatementSyncClass.prototype, 'all');
    try {
      fn();
      let max = 0;
      for (const r of spy.mock.results) {
        if (r.type !== 'return') continue;
        let bytes = 0;
        for (const row of r.value) {
          for (const v of Object.values(row)) {
            if (typeof v === 'string') bytes += v.length;
            else if (v instanceof Uint8Array) bytes += v.byteLength;
          }
        }
        max = Math.max(max, bytes);
      }
      return max;
    } finally {
      spy.mockRestore();
    }
  }

  /** `brain_observations` with a large narrative on every row, `prune_candidate` and `tree_id` set. */
  function observations(name: string, prune: number, rowids: readonly bigint[]): string {
    const f = path.join(tmp, `${name}.db`);
    const db = new DatabaseSync(f);
    db.exec(
      'CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT NOT NULL, prune_candidate INTEGER, tree_id INTEGER)',
    );
    const ins = db.prepare(
      `INSERT INTO brain_observations (rowid, id, narrative, prune_candidate, tree_id) VALUES (?1, 'O' || ?1, ${payloadSql('?1')}, ?2, 7)`,
    );
    ins.setReadBigInts(true); // the 64-bit rowid comes back as lastInsertRowid
    for (const rid of rowids) ins.run(rid, prune);
    db.close();
    return f;
  }

  /** Every row of `f` still holds its exact narrative (checked in SQL), and its local state. */
  function state(f: string) {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      const intact = db
        .prepare(
          `SELECT count(*) AS n FROM brain_observations WHERE id = 'O' || rowid AND narrative = ${payloadSql('rowid')}`,
        )
        .get();
      const select = db.prepare(
        'SELECT rowid AS rid, prune_candidate, tree_id FROM brain_observations ORDER BY rowid',
      );
      select.setReadBigInts(true);
      const local = select.all();
      return { intact: Number(intact?.['n']), local };
    } finally {
      db.close();
    }
  }

  it('the fixture exercises a scrubbed local column and a stripped column', () => {
    expect(vaultLocalColumns('project', 'brain_observations')).toContain('prune_candidate');
    expect(vaultStripColumns('project')['brain_observations']).toContain('tree_id');
  });

  it('a restore with no live store scrubs every row without reading its payload', () => {
    const staged = observations('staged', 1, ROWIDS);
    let out: ReturnType<typeof carryMachineState> | undefined;
    const largest = largestRead(() => {
      out = carryMachineState(staged, null, 'project', { snapshotRoot: '/A/root' });
    });
    expect(largest).toBeLessThan(READ_CAP);
    const s = state(staged);
    expect(s.intact).toBe(ROWIDS.length);
    expect(s.local).toEqual(ROWIDS.map((rid) => ({ rid, prune_candidate: null, tree_id: null })));
    expect(out?.scrubbed).toEqual([{ table: 'brain_observations', rows: ROWIDS.length }]);
  });

  it("a restore over a live store carries this machine's values by key and scrubs the rest", () => {
    const staged = observations('staged', 1, ROWIDS);
    const mine = ROWIDS.filter((rid) => rid % 2n === 0n);
    const live = observations('live', 2, mine);
    let out: ReturnType<typeof carryMachineState> | undefined;
    const largest = largestRead(() => {
      out = carryMachineState(staged, live, 'project', { snapshotRoot: '/A/root' });
    });
    expect(largest).toBeLessThan(READ_CAP);
    const s = state(staged);
    expect(s.intact).toBe(ROWIDS.length);
    expect(s.local).toEqual(
      ROWIDS.map((rid) => ({
        rid,
        prune_candidate: mine.includes(rid) ? 2n : null,
        tree_id: null,
      })),
    );
    expect(out?.carried).toEqual([
      { table: 'brain_observations', columns: ['prune_candidate'], rows: mine.length },
    ]);
    expect(out?.scrubbed).toEqual([
      { table: 'brain_observations', rows: ROWIDS.length - mine.length },
    ]);
  });

  it('relocation pages the rows that mention the old root and rewrites every path', () => {
    const f = path.join(tmp, 'relocate.db');
    const db = new DatabaseSync(f);
    db.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, notes TEXT, file_path TEXT)');
    const ins = db.prepare(
      `INSERT INTO tasks_tasks (rowid, id, notes, file_path) VALUES (?1, 'T' || ?1, ${payloadSql('?1')}, '/A/root/src/' || ?1 || '.ts')`,
    );
    ins.setReadBigInts(true);
    for (const rid of ROWIDS) ins.run(rid);
    db.close();
    const report = {
      fromRoot: '/A/root',
      toRoot: '/B/here',
      rewritten: [],
      leftUnderOldRoot: [],
      leftOutsideRoot: [],
      rewrittenTargetMissing: [],
    };
    const largest = largestRead(() => {
      relocateDatabase(f, 'cleo.db', '/A/root', '/B/here', report);
    });
    expect(largest).toBeLessThan(READ_CAP);
    const read = new DatabaseSync(f, { readOnly: true });
    try {
      expect(
        read
          .prepare(
            `SELECT count(*) AS n FROM tasks_tasks WHERE notes = ${payloadSql('rowid')} AND file_path = '/B/here/src/' || rowid || '.ts'`,
          )
          .get()?.['n'],
      ).toBe(ROWIDS.length);
    } finally {
      read.close();
    }
    expect(report.rewritten).toMatchObject([
      { location: 'cleo.db:tasks_tasks.file_path', count: ROWIDS.length },
    ]);
    expect(report.leftUnderOldRoot).toMatchObject([
      { location: 'cleo.db:tasks_tasks.notes', count: ROWIDS.length },
    ]);
  });
});
