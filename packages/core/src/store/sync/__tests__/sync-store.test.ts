/**
 * The persisted clock, the store-level flags and replica binding (journal
 * spec §1.4, §1.5, §5.1; review findings N5 and N6).
 *
 * Every store here is a fresh file under a `mkdtemp` directory, and every
 * registry is a file in that directory: no user store, no device registry and
 * no `getStableDeviceId()` is touched.
 *
 * @task T12342
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  healClock,
  loadClock,
  receiveClock,
  tickClock,
  withImmediateTransaction,
} from '../clock-store.js';
import {
  isSyncFlagOn,
  killSwitchVar,
  readSyncFlags,
  setSyncFlag,
  UNRELEASED_FLAGS,
} from '../flags.js';
import { encodeHlc, type Hlc, MAX_COUNTER, MAX_DRIFT_MS, maxHlc, parseHlc } from '../hlc.js';
import {
  activeReplica,
  defaultStat,
  fileIdentity,
  listReplicas,
  persistStoreSeq,
  rebindAfterVaultRestore,
  rebindReplica,
  registerRebindHook,
  type StatFn,
  type SyncOpenOptions,
  syncOpenPass,
} from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import {
  appliedSyncSchema,
  appliedSyncSchemaHashes,
  ensureSyncSchema,
  SyncSchemaHashDriftError,
  syncSchemaFolders,
} from '../schema.js';

const SCHEMA_ROOT = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const DEVICE = 'device-aaaaaaaa';
const OTHER_DEVICE = 'device-bbbbbbbb';
const T0 = 1_790_545_492_500;

let dir: string;
const open: DatabaseSync[] = [];

function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  open.push(db);
  return db;
}

function close(db: DatabaseSync): void {
  db.close();
  open.splice(open.indexOf(db), 1);
}

/** A fresh store with one ordinary table and a row, like a real store. */
function freshStore(name = 'cleo.db'): { path: string; db: DatabaseSync } {
  const path = join(dir, name);
  const db = openDb(path);
  db.exec("CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1');");
  return { path, db };
}

function registry(deviceId = DEVICE, file = 'replicas.json'): ReplicaRegistry {
  return new ReplicaRegistry(join(dir, file), deviceId);
}

function opts(path: string, extra: Partial<SyncOpenOptions> = {}): SyncOpenOptions {
  return {
    dbPath: path,
    scope: 'project',
    mode: 'test',
    registry: registry(),
    schemaRoot: SCHEMA_ROOT,
    now: () => new Date(T0),
    ...extra,
  };
}

function enable(db: DatabaseSync): void {
  setSyncFlag(db, 'sync.capture', true, { schemaRoot: SCHEMA_ROOT, now: new Date(T0) });
}

function syncTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name LIKE '\\_sync%' ESCAPE '\\' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-sync-s1-'));
});

afterEach(() => {
  for (const db of open.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('flags', () => {
  it('are all off on a store that never enabled one, and reading them writes nothing', () => {
    const { path, db } = freshStore();
    close(db);
    const before = sha(path);
    const again = openDb(path);
    expect(Object.values(readSyncFlags(again)).every((v) => v === false)).toBe(true);
    expect(syncTables(again)).toEqual([]);
    close(again);
    expect(sha(path)).toBe(before);
  });

  it('turning one on applies the sync schema once and persists the flag', () => {
    const { db } = freshStore();
    enable(db);
    expect(syncTables(db)).toEqual(
      expect.arrayContaining([
        '_sync_clock',
        '_sync_meta',
        '_sync_replica',
        '_sync_replica_active',
      ]),
    );
    expect(appliedSyncSchema(db)).toEqual(syncSchemaFolders(SCHEMA_ROOT).map((f) => f.name));
    expect(appliedSyncSchema(db)[0]).toBe('20260929140000_t12342-sync-clock');
    expect(ensureSyncSchema(db, { root: SCHEMA_ROOT })).toEqual([]);
    expect(readSyncFlags(db)['sync.capture']).toBe(true);
    expect(readSyncFlags(db)['sync.push']).toBe(false);
  });

  it('turning one off on a store without the schema writes nothing', () => {
    const { db } = freshStore();
    expect(setSyncFlag(db, 'sync.push', false, { schemaRoot: SCHEMA_ROOT })).toBe(false);
    expect(syncTables(db)).toEqual([]);
  });

  it('the kill switch stops a flag in-process but never turns one on', () => {
    const { db } = freshStore();
    enable(db);
    expect(killSwitchVar('sync.capture')).toBe('CLEO_SYNC_CAPTURE');
    expect(isSyncFlagOn(db, 'sync.capture', {})).toBe(true);
    expect(isSyncFlagOn(db, 'sync.capture', { CLEO_SYNC_CAPTURE: '0' })).toBe(false);
    expect(isSyncFlagOn(db, 'sync.seal', { CLEO_SYNC_SEAL: '1' })).toBe(false);
    expect(readSyncFlags(db)['sync.capture']).toBe(true);
  });
});

describe('sync schema journal', () => {
  const FOLDER = '20260929140000_t12342-sync-clock';

  /** A private copy of the schema folders, safe to edit. */
  function schemaCopy(): string {
    const root = join(dir, 'schema');
    cpSync(SCHEMA_ROOT, root, { recursive: true });
    return root;
  }

  it('records the sha256 of each applied folder', () => {
    const { db } = freshStore();
    const root = schemaCopy();
    expect(ensureSyncSchema(db, { root })).toEqual(syncSchemaFolders(root).map((f) => f.name));
    const sql = readFileSync(join(root, FOLDER, 'migration.sql'), 'utf8');
    expect(appliedSyncSchemaHashes(db).get(FOLDER)).toBe(
      createHash('sha256').update(sql).digest('hex'),
    );
    expect(syncSchemaFolders(root)[0]?.hash).toBe(appliedSyncSchemaHashes(db).get(FOLDER));
  });

  it('refuses an applied folder whose SQL was edited, instead of skipping it', () => {
    const { db } = freshStore();
    const root = schemaCopy();
    ensureSyncSchema(db, { root });
    const file = join(root, FOLDER, 'migration.sql');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n-- edited after apply\n`);
    let err: unknown;
    try {
      ensureSyncSchema(db, { root });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SyncSchemaHashDriftError);
    expect(err).toMatchObject({ code: 'E_SYNC_SCHEMA_HASH_DRIFT', folder: FOLDER });
    // Enabling a flag hits the same check.
    expect(() =>
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: root, allowUnreleased: true }),
    ).toThrow(SyncSchemaHashDriftError);
  });

  it('every sync flag is released (T13549): each turns on without the opt-in', () => {
    const { db } = freshStore();
    expect(UNRELEASED_FLAGS.size).toBe(0);
    for (const flag of [
      'sync.capture',
      'sync.seal',
      'sync.push',
      'sync.pull',
      'sync.strict',
    ] as const) {
      expect(setSyncFlag(db, flag, true, { schemaRoot: SCHEMA_ROOT })).toBe(true);
    }
    // Still a store-level opt-out: a flag turns off again.
    setSyncFlag(db, 'sync.seal', false, { schemaRoot: SCHEMA_ROOT });
    expect(isSyncFlagOn(db, 'sync.seal', {})).toBe(false);
  });

  it('two connections enabling at once apply each folder once (re-read under the lock)', () => {
    const { path, db } = freshStore();
    const other = openDb(path);
    let raced: string[] = [];
    // B passes its unlocked pre-check (nothing applied), then A applies and
    // commits before B takes the write lock.
    const applied = ensureSyncSchema(db, {
      root: SCHEMA_ROOT,
      now: new Date(T0 + 1),
      beforeLock: () => {
        raced = ensureSyncSchema(other, { root: SCHEMA_ROOT, now: new Date(T0) });
      },
    });
    expect(raced).toEqual(syncSchemaFolders(SCHEMA_ROOT).map((f) => f.name));
    expect(applied).toEqual([]);
    const row = db
      .prepare('SELECT updated_at FROM _sync_meta WHERE key = ?')
      .get(`schema:${FOLDER}`) as { updated_at: string };
    expect(row.updated_at).toBe(new Date(T0).toISOString());
  });
});

describe('flag off: the open pass writes nothing', () => {
  it('mode live with every flag off leaves the file, the schema and the registry untouched', () => {
    const { path, db } = freshStore();
    const reg = registry();
    const out = syncOpenPass(db, opts(path, { mode: 'live', registry: reg, deviceId: DEVICE }));
    expect(out).toEqual({ status: 'disabled' });
    expect(syncTables(db)).toEqual([]);
    expect(existsSync(reg.path)).toBe(false);
    close(db);
    const before = sha(path);
    const again = openDb(path);
    syncOpenPass(again, opts(path, { mode: 'live', registry: reg, deviceId: DEVICE }));
    close(again);
    expect(sha(path)).toBe(before);
  });

  it("mode 'off' writes nothing even with a flag on", () => {
    const { path, db } = freshStore();
    enable(db);
    const reg = registry();
    expect(syncOpenPass(db, opts(path, { mode: 'off', registry: reg }))).toEqual({
      status: 'off',
    });
    expect(listReplicas(db)).toEqual([]);
    expect(existsSync(reg.path)).toBe(false);
  });

  it("mode 'test' refuses to fall back to the device registry", () => {
    const { path, db } = freshStore();
    enable(db);
    expect(() => syncOpenPass(db, { ...opts(path), registry: undefined })).toThrow(
      /needs an explicit registry/,
    );
  });
});

describe('persisted clock', () => {
  it('survives a reopen and keeps increasing', () => {
    const { path, db } = freshStore();
    enable(db);
    const bound = syncOpenPass(db, opts(path));
    if (bound.status !== 'bound') throw new Error('not bound');
    const r = bound.replicaId;
    const first = withImmediateTransaction(db, () => tickClock(db, r, T0));
    const second = withImmediateTransaction(db, () => tickClock(db, r, T0));
    expect(second > first).toBe(true);
    close(db);

    const again = openDb(path);
    expect(syncOpenPass(again, opts(path))).toMatchObject({ status: 'bound', replicaId: r });
    // The wall clock went backwards across the restart; the clock did not.
    const third = withImmediateTransaction(again, () => tickClock(again, r, T0 - 10_000));
    expect(third > second).toBe(true);
    expect(parseHlc(third)).toEqual({ phys: T0, ctr: 2, replica: r });
  });

  it('refuses to tick outside a transaction', () => {
    const { path, db } = freshStore();
    enable(db);
    const bound = syncOpenPass(db, opts(path));
    if (bound.status !== 'bound') throw new Error('not bound');
    expect(() => tickClock(db, bound.replicaId, T0)).toThrow(/BEGIN IMMEDIATE/);
  });

  it('two connections serialize on the write lock and never issue the same HLC', () => {
    const { path, db } = freshStore();
    enable(db);
    const bound = syncOpenPass(db, opts(path));
    if (bound.status !== 'bound') throw new Error('not bound');
    const r = bound.replicaId;
    const other = openDb(path);
    other.exec('PRAGMA busy_timeout = 0');

    db.exec('BEGIN IMMEDIATE');
    const a = tickClock(db, r, T0);
    expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
    db.exec('COMMIT');

    const b = withImmediateTransaction(other, () => tickClock(other, r, T0));
    expect(b > a).toBe(true);
  });

  it('a received HLC beyond the skew bound is held and writes nothing', () => {
    const { path, db } = freshStore();
    enable(db);
    const bound = syncOpenPass(db, opts(path));
    if (bound.status !== 'bound') throw new Error('not bound');
    const r = bound.replicaId;
    const remote = encodeHlc({
      phys: T0 + MAX_DRIFT_MS + 1,
      ctr: 4,
      replica: '0192f1c2-0000-7000-8000-00000000000b',
    });
    const before = withImmediateTransaction(db, () => loadClock(db, r));
    expect(withImmediateTransaction(db, () => receiveClock(db, r, remote, T0))).toEqual({
      held: true,
    });
    expect(loadClock(db, r)).toEqual(before);
    const inBound = encodeHlc({
      phys: T0 + 1_000,
      ctr: 4,
      replica: '0192f1c2-0000-7000-8000-00000000000b',
    });
    const merged = withImmediateTransaction(db, () => receiveClock(db, r, inBound, T0));
    expect(merged).toEqual({
      held: false,
      clock: encodeHlc({ phys: T0 + 1_000, ctr: 5, replica: r }),
    });
  });

  it('heals to the largest HLC this replica left in the journal tables', () => {
    const { path, db } = freshStore();
    enable(db);
    const bound = syncOpenPass(db, opts(path));
    if (bound.status !== 'bound') throw new Error('not bound');
    const r = bound.replicaId;
    // _sync_op arrives with the sealer's schema (S3a, T12984).
    const mine = encodeHlc({ phys: T0 + 50, ctr: 7, replica: r });
    const foreign = encodeHlc({
      phys: T0 + 99,
      ctr: 0,
      replica: '0192f1c2-0000-7000-8000-00000000000b',
    });
    db.prepare(
      "INSERT INTO _sync_op (txn, idx, tbl, uid, o, hlc, body) VALUES ('t:1', 0, 'x', 'u1', 'I', ?, '{}'), ('t:2', 0, 'x', 'u2', 'I', ?, '{}')",
    ).run(mine, foreign);
    const healed = withImmediateTransaction(db, () => healClock(db, r));
    expect(encodeHlc(healed)).toBe(mine);
    expect(withImmediateTransaction(db, () => tickClock(db, r, T0))).toBe(
      encodeHlc({ phys: T0 + 50, ctr: 8, replica: r }),
    );
  });

  describe('heal through the hlc index (T15613)', () => {
    const LOW = '00000000-0000-7000-8000-000000000001';
    const ME = '0192f1c2-0000-7000-8000-00000000000a';
    const HIGH = 'ffffffff-ffff-7fff-bfff-ffffffffffff';
    const at = (phys: number, ctr: number, replica = ME) => encodeHlc({ phys, ctr, replica });

    /** A journal store holding `clock` for ME and the given row HLCs. */
    function journal(clock: [number, number] | null, ops: string[], metas: string[]): DatabaseSync {
      const { db } = freshStore();
      ensureSyncSchema(db, { root: SCHEMA_ROOT });
      if (clock) {
        db.prepare('INSERT INTO _sync_clock (replica_id, phys, ctr) VALUES (?, ?, ?)').run(
          ME,
          ...clock,
        );
      }
      const op = db.prepare(
        "INSERT INTO _sync_op (txn, idx, tbl, uid, o, hlc, body) VALUES ('t:1', ?, 'x', 'u', 'I', ?, '{}')",
      );
      ops.forEach((h, i) => {
        op.run(i, h);
      });
      const meta = db.prepare(
        "INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version) VALUES ('x', ?, ?, 'o', 1)",
      );
      metas.forEach((h, i) => {
        meta.run(`u${i}`, h);
      });
      return db;
    }

    /** The heal as it was before T15613: a full scan of both tables. */
    function fullScanHeal(db: DatabaseSync): Hlc {
      let best = loadClock(db, ME);
      for (const table of ['_sync_op', '_sync_row_meta']) {
        const row = db
          .prepare(`SELECT MAX(hlc) AS h FROM ${table} WHERE substr(hlc, 22) = ?`)
          .get(ME) as { h: string | null };
        if (row.h) best = maxHlc(best, parseHlc(row.h));
      }
      return best;
    }

    const clock: [number, number] = [T0, 5];
    const cases: Array<[string, [number, number] | null, string[], string[], [number, number]]> = [
      ['empty tables', clock, [], [], clock],
      ['empty tables and no stored clock', null, [], [], [0, 0]],
      ['no stored clock', null, [at(T0, 1)], [at(3, 2)], [T0, 1]],
      ['clock behind by phys, op newest', clock, [at(T0 + 9, 0)], [at(T0 + 1, 7)], [T0 + 9, 0]],
      ['clock behind by phys, meta newest', clock, [at(T0 + 1, 7)], [at(T0 + 9, 0)], [T0 + 9, 0]],
      ['clock behind by the counter only', clock, [at(T0, 6)], [at(T0, 10)], [T0, 10]],
      ['clock behind by one counter tick', clock, [at(T0, 6)], [], [T0, 6]],
      ['the largest counter', clock, [at(T0, MAX_COUNTER)], [], [T0, MAX_COUNTER]],
      ['a phys with fewer digits', [999, 0], [at(1_000, 0)], [at(998, 9)], [1_000, 0]],
      ['clock equal', clock, [at(T0, 5)], [at(T0, 5)], clock],
      ['clock ahead', clock, [at(T0, 4)], [at(T0 - 1, 900)], clock],
      ['only other replicas above', clock, [at(T0 + 9, 0, HIGH)], [at(T0 + 9, 0, LOW)], clock],
      ['others at the same tick', clock, [at(T0, 5, HIGH)], [at(T0, 5, LOW)], clock],
      [
        'own row below larger foreign ones',
        clock,
        [at(T0 + 9, 0, HIGH), at(T0 + 2, 1), at(T0 + 8, 0, LOW)],
        [at(T0 + 7, 0, HIGH), at(T0 + 2, 0)],
        [T0 + 2, 1],
      ],
    ];

    it.each(cases)('equals the full scan: %s', (_name, stored, ops, metas, [phys, ctr]) => {
      const db = journal(stored, ops, metas);
      const expected = fullScanHeal(db);
      expect(expected).toEqual({ phys, ctr, replica: ME });
      expect(withImmediateTransaction(db, () => healClock(db, ME))).toEqual(expected);
      expect(loadClock(db, ME)).toEqual(expected);
    });

    it('searches an index in both tables, never scans', () => {
      const db = journal(clock, [at(T0 + 1, 0)], [at(T0 + 2, 0)]);
      const ran: string[] = [];
      const prepare = db.prepare.bind(db);
      db.prepare = (sql: string) => {
        ran.push(sql);
        return prepare(sql);
      };
      withImmediateTransaction(db, () => healClock(db, ME));
      const plans = ran
        .filter((sql) => sql.includes('MAX('))
        .map((sql) => {
          const params = Array.from(sql.matchAll(/\?/g), () => '');
          const rows = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
          return rows.map((r) => String(r.detail)).join('; ');
        });
      expect(plans).toEqual([
        'SEARCH _sync_op USING COVERING INDEX _sync_op_hlc (hlc>?)',
        'SEARCH _sync_row_meta USING COVERING INDEX _sync_row_meta_hlc (hlc>?)',
      ]);
    });
  });
});

describe('replica binding', () => {
  function bind(path: string, db: DatabaseSync, extra: Partial<SyncOpenOptions> = {}) {
    const out = syncOpenPass(db, opts(path, extra));
    if (out.status !== 'bound' && out.status !== 'rebound') throw new Error(out.status);
    return out;
  }

  it('binds a new store once, registers it, and a reopen keeps the replica', () => {
    const { path, db } = freshStore();
    enable(db);
    const first = bind(path, db);
    expect(first).toMatchObject({ status: 'bound', reasons: [], registryWritten: true });
    const row = activeReplica(db, 'project');
    expect(row?.deviceId).toBe(DEVICE);
    expect(registry().get(first.replicaId)).toMatchObject({ nonce: row?.nonce, scope: 'project' });
    close(db);
    const again = openDb(path);
    expect(bind(path, again)).toMatchObject({
      status: 'bound',
      replicaId: first.replicaId,
      registryWritten: false,
    });
  });

  it('a file copy rebinds (file-identity) and never touches the original', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db).replicaId;
    close(db);
    const copyPath = join(dir, 'copy.db');
    copyFileSync(path, copyPath);
    const copy = openDb(copyPath);
    const out = bind(copyPath, copy);
    expect(out).toMatchObject({
      status: 'rebound',
      previousReplicaId: original,
      reasons: ['file-identity'],
    });
    expect(out.replicaId).not.toBe(original);
    const rows = listReplicas(copy);
    expect(rows.find((r) => r.replicaId === original)).toMatchObject({ successor: out.replicaId });
    // The original's registration still points at the original and is not retired.
    expect(registry().get(original)).toMatchObject({
      dbRealpath: expect.stringContaining('cleo.db'),
    });
    expect(registry().get(original)?.retiredAt).toBeUndefined();
    // A copy retires nothing, so it leaves no retire candidate (§1.5, T13109).
    expect(registry().retireCandidates()).toEqual([]);
    const back = openDb(path);
    expect(bind(path, back)).toMatchObject({ status: 'bound', replicaId: original });
  });

  it('VACUUM INTO output rebinds', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db).replicaId;
    const snap = join(dir, 'snap.db');
    db.exec(`VACUUM INTO '${snap}'`);
    const s = openDb(snap);
    expect(bind(snap, s)).toMatchObject({ status: 'rebound', previousReplicaId: original });
  });

  it('a restore to a new file at the same path rebinds', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db).replicaId;
    close(db);
    const backup = join(dir, 'backup.db');
    copyFileSync(path, backup);
    rmSync(path);
    copyFileSync(backup, path); // a new inode at the old path
    const restored = openDb(path);
    const out = bind(path, restored);
    expect(out).toMatchObject({
      status: 'rebound',
      previousReplicaId: original,
      reasons: ['file-identity'],
    });
    // The old file is gone from this path: its replica is a retire candidate (T13109).
    expect(registry().retireCandidates()).toEqual([
      expect.objectContaining({
        replicaId: original,
        successor: out.replicaId,
        reason: 'file-identity',
      }),
    ]);
  });

  it('a rename within one filesystem keeps the replica and updates the registry', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db).replicaId;
    close(db);
    const moved = join(dir, 'moved.db');
    renameSync(path, moved);
    const m = openDb(moved);
    expect(bind(moved, m)).toMatchObject({
      status: 'bound',
      replicaId: original,
      registryWritten: true,
    });
    expect(registry().get(original)?.dbRealpath).toMatch(/moved\.db$/);
  });

  it('a store bound on another device rebinds (foreign-device)', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db, { registry: registry(OTHER_DEVICE, 'other.json') }).replicaId;
    expect(bind(path, db)).toMatchObject({
      status: 'rebound',
      previousReplicaId: original,
      reasons: ['foreign-device'],
    });
  });

  it('a lost registry only re-registers the store; no rebind (N6)', () => {
    const { path, db } = freshStore();
    enable(db);
    const original = bind(path, db).replicaId;
    rmSync(registry().path);
    expect(bind(path, db)).toMatchObject({
      status: 'bound',
      replicaId: original,
      registryWritten: true,
    });
    writeFileSync(registry().path, '{ not json');
    expect(bind(path, db)).toMatchObject({ status: 'bound', replicaId: original });
  });

  it('a restore into the same inode (rollback below the hwm) rebinds', () => {
    const { path, db } = freshStore();
    enable(db);
    const r = bind(path, db).replicaId;
    const reg = registry();
    const persist = (seq: number) => {
      withImmediateTransaction(db, () => persistStoreSeq(db, r, 'project:0123456789ab', seq));
      reg.advanceHwm(r, 'project:0123456789ab', seq);
    };
    persist(3);
    close(db);
    const snapshot = readFileSync(path);
    const inode = defaultStat(path).ino;
    const live = openDb(path);
    withImmediateTransaction(live, () => persistStoreSeq(live, r, 'project:0123456789ab', 5));
    reg.advanceHwm(r, 'project:0123456789ab', 5);
    close(live);
    writeFileSync(path, snapshot); // rewrite in place, like .backup() into the same file
    expect(defaultStat(path).ino).toBe(inode);
    const restored = openDb(path);
    expect(bind(path, restored)).toMatchObject({
      status: 'rebound',
      previousReplicaId: r,
      reasons: ['rollback'],
    });
  });

  it('a store ahead of a restored (older) registry does not rebind', () => {
    const { path, db } = freshStore();
    enable(db);
    const r = bind(path, db).replicaId;
    const reg = registry();
    const old = readFileSync(reg.path);
    withImmediateTransaction(db, () => persistStoreSeq(db, r, 'home:user_0001', 9));
    reg.advanceHwm(r, 'home:user_0001', 9);
    writeFileSync(reg.path, old);
    expect(bind(path, db)).toMatchObject({ status: 'bound', replicaId: r, registryWritten: true });
    expect(reg.get(r)?.hwm).toEqual({ 'home:user_0001': 9 });
  });

  it('the new replica continues the clock, and rebind hooks run in the rebind transaction', () => {
    const { path, db } = freshStore();
    enable(db);
    const r = bind(path, db).replicaId;
    const last = withImmediateTransaction(db, () => tickClock(db, r, T0 + 5));
    const seen: string[] = [];
    const off = registerRebindHook((hookDb, ctx) => {
      expect(hookDb.isTransaction).toBe(true);
      seen.push(`${ctx.previous.replicaId}->${ctx.current.replicaId}:${ctx.reasons.join(',')}`);
    });
    try {
      const out = rebindReplica(db, opts(path));
      expect(seen).toEqual([`${r}->${out.replicaId}:server-seq-conflict`]);
      const next = withImmediateTransaction(db, () => tickClock(db, out.replicaId, T0));
      expect(parseHlc(next)).toMatchObject({ phys: T0 + 5, ctr: parseHlc(last).ctr + 1 });
      expect(registry().get(r)).toMatchObject({ successor: out.replicaId });
    } finally {
      off();
    }
  });

  it('a throwing rebind hook rolls the whole rebind back', () => {
    const { path, db } = freshStore();
    enable(db);
    const r = bind(path, db).replicaId;
    const off = registerRebindHook(() => {
      throw new Error('hook failed');
    });
    try {
      expect(() => rebindReplica(db, opts(path))).toThrow('hook failed');
    } finally {
      off();
    }
    expect(activeReplica(db, 'project')?.replicaId).toBe(r);
    expect(listReplicas(db)).toHaveLength(1);
  });
});

describe('birthtime (N5)', () => {
  const statWith =
    (birth: (real: { ctimeNs: bigint }) => bigint, ino?: bigint): StatFn =>
    (p) => {
      const s = defaultStat(p);
      return { ino: ino ?? s.ino, birthtimeNs: birth(s), ctimeNs: s.ctimeNs };
    };

  it('a birthtime of 0 is stored as NULL', () => {
    const { path, db } = freshStore();
    enable(db);
    syncOpenPass(db, opts(path, { stat: statWith(() => 0n) }));
    expect(activeReplica(db, 'project')?.fileBirth).toBeNull();
  });

  it('a birthtime equal to the ctime at bind is stored as NULL', () => {
    const { path, db } = freshStore();
    enable(db);
    syncOpenPass(db, opts(path, { stat: statWith((s) => s.ctimeNs) }));
    expect(activeReplica(db, 'project')?.fileBirth).toBeNull();
    expect(
      fileIdentity(
        path,
        statWith((s) => s.ctimeNs),
      ).birth,
    ).toBeNull();
  });

  it('the libuv ctime fallback never rebinds across writes and reopens', () => {
    const { path, db } = freshStore();
    enable(db);
    const libuv = statWith((s) => s.ctimeNs); // birthtime always reported as the ctime
    const first = syncOpenPass(db, opts(path, { stat: libuv }));
    if (first.status !== 'bound') throw new Error(first.status);
    let cur = db;
    for (let i = 0; i < 3; i++) {
      cur.prepare('INSERT INTO tasks_tasks VALUES (?)').run(`T${i + 2}`);
      close(cur);
      cur = openDb(path);
      expect(syncOpenPass(cur, opts(path, { stat: libuv }))).toMatchObject({
        status: 'bound',
        replicaId: first.replicaId,
        reasons: [],
      });
    }
  });

  it('a real birthtime is compared only when both sides are known', () => {
    const { path, db } = freshStore();
    enable(db);
    const r = syncOpenPass(db, opts(path, { stat: statWith(() => 111n) }));
    if (r.status !== 'bound') throw new Error(r.status);
    // Unknown now (the filesystem stopped reporting it): no rebind.
    expect(syncOpenPass(db, opts(path, { stat: statWith(() => 0n) }))).toMatchObject({
      status: 'bound',
      replicaId: r.replicaId,
    });
    // Known and different, same inode: a different file.
    expect(syncOpenPass(db, opts(path, { stat: statWith(() => 222n) }))).toMatchObject({
      status: 'rebound',
      reasons: ['file-identity'],
    });
  });

  it('a device-number change (external volume remount) is not a rebind', () => {
    const { path, db } = freshStore();
    enable(db);
    let dev = 1n;
    const remounting: StatFn = (p) => {
      dev += 1n; // st_dev differs on every call; the binding never reads it
      return { ...defaultStat(p), dev } as ReturnType<StatFn>;
    };
    const r = syncOpenPass(db, opts(path, { stat: remounting }));
    if (r.status !== 'bound') throw new Error(r.status);
    expect(syncOpenPass(db, opts(path, { stat: remounting }))).toMatchObject({
      status: 'bound',
      replicaId: r.replicaId,
    });
  });
});

describe('vault restore rebind (T13109)', () => {
  const STREAM = 'project:0123456789ab';
  function bound() {
    const { path, db } = freshStore();
    enable(db);
    const out = syncOpenPass(db, opts(path));
    if (out.status !== 'bound') throw new Error(out.status);
    return { path, db, replicaId: out.replicaId };
  }
  /**
   * What a vault placement does: a new file at the same path, carrying the
   * replica rows of the file it replaces. Returns that file's identity.
   */
  function placeNewFile(path: string) {
    const before = fileIdentity(path);
    const staged = join(dir, 'staged.db');
    copyFileSync(path, staged);
    rmSync(path);
    copyFileSync(staged, path);
    return before;
  }
  const vaultOpts = () => ({ registry: registry(), deviceId: DEVICE, now: () => new Date(T0 + 1) });

  it('rebinds a placed snapshot as vault-restore and records the old replica as a retire candidate', async () => {
    const { path, db, replicaId: original } = bound();
    withImmediateTransaction(db, () => persistStoreSeq(db, original, STREAM, 4));
    registry().advanceHwm(original, STREAM, 4);
    close(db);
    const before = placeNewFile(path);

    const out = await rebindAfterVaultRestore(path, 'project', before, vaultOpts());
    expect(out).toEqual({
      replicaId: expect.any(String),
      previousReplicaId: original,
      reason: 'vault-restore',
    });
    const after = openDb(path);
    const rows = listReplicas(after);
    expect(rows.find((r) => r.replicaId === original)).toMatchObject({ successor: out?.replicaId });
    expect(activeReplica(after, 'project')).toMatchObject({
      replicaId: out?.replicaId,
      boundWhy: 'rebind:vault-restore',
    });
    expect(registry().retireCandidates()).toEqual([
      {
        replicaId: original,
        scope: 'project',
        dbRealpath: expect.stringContaining('cleo.db'),
        successor: out?.replicaId,
        retiredAt: new Date(T0 + 1).toISOString(),
        reason: 'vault-restore',
        lastReplicaSeq: { [STREAM]: 4 },
        announcedAt: null,
      },
    ]);
    // The next open finds the new inode already bound: no second rebind.
    expect(syncOpenPass(after, opts(path))).toMatchObject({
      status: 'bound',
      replicaId: out?.replicaId,
    });
  });

  it('leaves a store with no replica alone (a first restore onto this machine)', async () => {
    const { path, db } = freshStore();
    close(db);
    expect(
      await rebindAfterVaultRestore(path, 'project', fileIdentity(path), vaultOpts()),
    ).toBeNull();
    const after = openDb(path);
    expect(syncTables(after)).toEqual([]);
    expect(registry().read().replicas).toEqual({});
  });

  it('records the retired replica even when the registry had lost it', async () => {
    const { path, db, replicaId: original } = bound();
    close(db);
    rmSync(registry().path);
    const before = placeNewFile(path);
    const out = await rebindAfterVaultRestore(path, 'project', before, vaultOpts());
    const nonce = listReplicas(openDb(path)).find((r) => r.replicaId === original)?.nonce;
    expect(registry().get(original)).toMatchObject({
      nonce,
      retiredAt: new Date(T0 + 1).toISOString(),
      successor: out?.replicaId,
      retireReason: 'vault-restore',
    });
  });

  it('an announced retirement is no longer a candidate, and retired() filters by store', async () => {
    const { path, db, replicaId: original } = bound();
    close(db);
    await rebindAfterVaultRestore(path, 'project', placeNewFile(path), vaultOpts());
    const reg = registry();
    const entry = reg.get(original);
    if (!entry) throw new Error('fixture');
    reg.upsert(original, { ...entry, retireAnnouncedAt: new Date(T0 + 2).toISOString() });
    expect(reg.retireCandidates()).toEqual([]);
    expect(reg.retired({ dbRealpath: entry.dbRealpath }).map((r) => r.replicaId)).toEqual([
      original,
    ]);
    expect(reg.retired({ dbRealpath: '/elsewhere/cleo.db' })).toEqual([]);
  });

  it('review P1: a copy at another path, then a placement there, retires nothing of the original', async () => {
    const { path, db, replicaId: original } = bound();
    close(db);
    // A duplicated project directory (cp -R, Finder): never opened live, so it
    // still carries the original's replica rows.
    const copyDir = join(dir, 'copy');
    mkdirSync(copyDir);
    const copyPath = join(copyDir, 'cleo.db');
    copyFileSync(path, copyPath);
    const before = placeNewFile(copyPath);

    const out = await rebindAfterVaultRestore(copyPath, 'project', before, vaultOpts());
    expect(out).toMatchObject({ previousReplicaId: original, reason: 'file-identity' });
    // The original's registration is untouched: still live, never a candidate.
    expect(registry().get(original)?.retiredAt).toBeUndefined();
    expect(registry().retireCandidates()).toEqual([]);
    expect(syncOpenPass(openDb(path), opts(path))).toMatchObject({
      status: 'bound',
      replicaId: original,
    });
  });

  it("review P2: a store bound on another device, then a placement, never enters this device's candidates", async () => {
    const { path, db } = freshStore();
    enable(db);
    const theirs = syncOpenPass(
      db,
      opts(path, { registry: registry(OTHER_DEVICE, 'theirs.json') }),
    );
    if (theirs.status !== 'bound') throw new Error(theirs.status);
    close(db);
    const before = placeNewFile(path);

    const out = await rebindAfterVaultRestore(path, 'project', before, vaultOpts());
    expect(out).toMatchObject({ previousReplicaId: theirs.replicaId, reason: 'foreign-device' });
    expect(registry().get(theirs.replicaId)).toBeUndefined();
    expect(registry().retireCandidates()).toEqual([]);
  });

  it('review LOW-A: a renamed project directory pulled in place still records its candidate', async () => {
    const projDir = join(dir, 'proj-a');
    mkdirSync(projDir);
    const oldPath = join(projDir, 'cleo.db');
    const db = openDb(oldPath);
    db.exec(
      "CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1');",
    );
    enable(db);
    const bound = syncOpenPass(db, opts(oldPath));
    if (bound.status !== 'bound') throw new Error(bound.status);
    close(db);
    const renamedDir = join(dir, 'proj-a2');
    renameSync(projDir, renamedDir); // same inode, no link since
    const newPath = join(renamedDir, 'cleo.db');
    const before = placeNewFile(newPath);

    const out = await rebindAfterVaultRestore(newPath, 'project', before, vaultOpts());
    expect(out).toMatchObject({ previousReplicaId: bound.replicaId, reason: 'vault-restore' });
    expect(registry().retireCandidates()).toEqual([
      expect.objectContaining({
        replicaId: bound.replicaId,
        dbRealpath: expect.stringContaining('proj-a2'),
        reason: 'vault-restore',
      }),
    ]);
  });

  it('a placement over no prior file (before = null) retires nothing', async () => {
    const { path, db, replicaId: original } = bound();
    close(db);
    placeNewFile(path);
    const out = await rebindAfterVaultRestore(path, 'project', null, vaultOpts());
    expect(out).toMatchObject({ previousReplicaId: original, reason: 'file-identity' });
    expect(registry().retireCandidates()).toEqual([]);
  });

  it('rebindReplica never records a copy at another path or a foreign replica as a candidate', () => {
    const { path, db, replicaId: original } = bound();
    close(db);
    const copyPath = join(dir, 'elsewhere.db');
    copyFileSync(path, copyPath);
    const copy = openDb(copyPath);
    rebindReplica(copy, opts(copyPath, { mode: 'live', deviceId: DEVICE }), 'server-seq-conflict');
    expect(registry().get(original)?.retiredAt).toBeUndefined();
    expect(registry().retireCandidates()).toEqual([]);
  });
});
