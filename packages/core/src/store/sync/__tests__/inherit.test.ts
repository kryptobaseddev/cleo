/**
 * What a rebind does with the old replica's outbox (journal spec §1.5 H3;
 * T12753, T16418).
 *
 * A store copied with unsealed captures and sealed-but-unsent transactions in
 * its outbox rebinds on open. The sealed transactions become `inherited`: no
 * segment carries them until the copy reconcile. The captures stay live and
 * seal under the new replica, one transaction per write, before what the copy
 * writes later.
 *
 * Every store is a temp project `cleo.db` opened through the chokepoint.
 *
 * @task T12753
 */

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../../dual-scope-db.js';
import { applyStagedTxns } from '../apply/applier.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import { inheritRetiredTxns, markInheritedRows } from '../inherit.js';
import { gatherInherited } from '../reconcile.js';
import { activeReplica, rebindReplica, type SyncOpenOptions, syncOpenPass } from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import { sealPending } from '../sealer.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const DEVICE = 'device-inherit-test';
const T0 = 1_790_000_000_000;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-inherit-'));
  mkdirSync(join(dir, 'project', '.cleo'), { recursive: true });
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  dbPath = join(dir, 'project', '.cleo', 'cleo.db');
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function store(path: string): Promise<DatabaseSync> {
  const handle = await openDualScopeDbAtPath('project', path);
  const db = handle.db.$client as DatabaseSync;
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  return db;
}

function openOpts(path: string): SyncOpenOptions {
  return {
    dbPath: path,
    scope: 'project',
    mode: 'test',
    deviceId: DEVICE,
    registry: new ReplicaRegistry(join(dir, 'replicas.json'), DEVICE),
    schemaRoot: SYNC_SCHEMA,
    now: () => new Date(T0),
  };
}

function bind(db: DatabaseSync, path: string): string {
  const out = syncOpenPass(db, openOpts(path));
  if (out.status !== 'bound' && out.status !== 'rebound') throw new Error(out.status);
  return out.replicaId;
}

let clock = T0;
const seal = (db: DatabaseSync) =>
  sealPending(db, {
    scope: 'project',
    replica: activeReplica(db, 'project')?.replicaId,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });

function addTask(db: DatabaseSync, id: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'test');
  db.prepare(
    `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
     VALUES (?, ?, 'task', 'pending', 'medium', ?, ?)`,
  ).run(id, `title ${id}`, `uid-${id}`, `fp-${id}`);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

const states = (db: DatabaseSync, table: '_sync_capture' | '_sync_txn') =>
  Object.fromEntries(
    (
      db
        .prepare(`SELECT state, count(*) AS n FROM ${table} GROUP BY state ORDER BY state`)
        .all() as Array<{ state: string; n: number }>
    ).map((r) => [r.state, r.n]),
  );

const txnIds = (db: DatabaseSync) =>
  (db.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq').all() as Array<{ txn: string }>).map(
    (r) => r.txn,
  );

const opUids = (db: DatabaseSync, txn: string) =>
  (
    db.prepare('SELECT uid FROM _sync_op WHERE txn = ? ORDER BY idx').all(txn) as Array<{
      uid: string;
    }>
  ).map((r) => r.uid);

describe('a rebind marks the old replica outbox inherited (T12753)', () => {
  it('a copy keeps what the original sealed inherited, and seals its captures one by one (T16418)', async () => {
    const db = await store(dbPath);
    const original = bind(db, dbPath);
    addTask(db, 'T1');
    expect(seal(db).txns).toBe(1); // sealed, not yet carried by a segment
    addTask(db, 'T2'); // captured, not yet sealed
    db.close();
    _resetDualScopeDbCache();

    const copyPath = join(dir, 'project', '.cleo', 'copy.db');
    copyFileSync(dbPath, copyPath);
    const copy = await store(copyPath);
    const successor = bind(copy, copyPath);
    expect(successor).not.toBe(original);

    expect(states(copy, '_sync_capture')).toEqual({ live: 1 });
    expect(states(copy, '_sync_txn')).toEqual({ inherited: 1 });
    const inheritedTxn = txnIds(copy)[0] ?? '';
    expect(inheritedTxn.startsWith(`${original}:`)).toBe(true);

    // The capture and what the copy writes after the rebind seal apart, in order, under the new replica.
    addTask(copy, 'T3');
    expect(seal(copy).txns).toBe(2);
    const ids = txnIds(copy);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(inheritedTxn);
    const own = ids.slice(1);
    expect(own.every((t) => t.startsWith(`${successor}:`))).toBe(true);
    expect(own.map((t) => opUids(copy, t))).toEqual([['uid-T2'], ['uid-T3']]);

    const last = copy.prepare("SELECT value FROM _sync_meta WHERE key = 'rebind:last'").get() as {
      value: string;
    };
    expect(JSON.parse(last.value)).toMatchObject({
      from: original,
      to: successor,
      inherited: { captures: 1, txns: 1 },
    });
  });

  it('a rollback rebind of the same file keeps its captures for the new replica too', async () => {
    const db = await store(dbPath);
    const original = bind(db, dbPath);
    addTask(db, 'T1');
    const out = rebindReplica(db, openOpts(dbPath));
    expect(out.previousReplicaId).toBe(original);
    expect(states(db, '_sync_capture')).toEqual({ live: 1 });
    expect(seal(db).txns).toBe(1);
    expect(txnIds(db)[0]?.startsWith(`${out.replicaId}:`)).toBe(true);
  });

  it('the outbox schemas accept the inherited and folded states and nothing else (T13033 AC1)', async () => {
    const db = await store(dbPath);
    const insTxn = db.prepare(
      `INSERT INTO _sync_txn (txn, local_seq, replica, hlc, scope, via, kind, op_count, state, sealed_at_ms)
       VALUES (?, ?, 'r', 'h', 'project', 'local', 'write', 0, ?, 0)`,
    );
    ['sealed', 'segmented', 'inherited', 'folded'].forEach((state, i) => {
      expect(() => insTxn.run(`r:${i + 1}`, i + 1, state)).not.toThrow();
    });
    expect(() => insTxn.run('r:9', 9, 'bogus')).toThrow(/CHECK constraint/);
    const insCapture = db.prepare(
      `INSERT INTO _sync_capture (tbl, op, rk, img, at_ms, state) VALUES ('t', 'I', 'k', '{}', 0, ?)`,
    );
    for (const state of ['live', 'inherited', 'folded']) {
      expect(() => insCapture.run(state)).not.toThrow();
    }
    expect(() => insCapture.run('sealed')).toThrow(/CHECK constraint/);
  });

  it('marks nothing on a store without the outbox tables; a segmented transaction is inherited only with its unpushed segment (T13278)', async () => {
    const db = await store(dbPath);
    const replica = bind(db, dbPath);
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    seal(db);
    const [t1, t2] = txnIds(db);
    db.exec("UPDATE _sync_txn SET state = 'segmented'");
    const segment = db.prepare(
      `INSERT INTO _sync_segment (stream, replica_id, replica_seq, meta_json, sealed, segment_hash, state, created_at)
       VALUES ('s', ?, ?, '{}', x'00', 'h', ?, 'now')`,
    );
    const carries = db.prepare(
      "INSERT INTO _sync_segment_txn (stream, replica_id, replica_seq, idx, txn) VALUES ('s', ?, ?, 0, ?)",
    );
    segment.run(replica, 0, 'pushed');
    carries.run(replica, 0, t1 ?? '');
    segment.run(replica, 1, 'sealed');
    carries.run(replica, 1, t2 ?? '');
    expect(markInheritedRows(db)).toEqual({ captures: 0, txns: 1, segments: 1 });
    expect(states(db, '_sync_txn')).toEqual({ inherited: 1, segmented: 1 });
    expect(db.prepare('SELECT state FROM _sync_txn WHERE txn = ?').get(t1 ?? '')).toEqual({
      state: 'segmented',
    });
    db.exec('DROP TABLE _sync_txn');
    db.exec('DROP TABLE _sync_capture');
    expect(markInheritedRows(db)).toEqual({ captures: 0, txns: 0, segments: 0 });
  });

  it('the next apply inherits what a retired replica pushed and never sequenced, and no reconcile re-emits it (T15148)', async () => {
    const db = await store(dbPath);
    const original = bind(db, dbPath);
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    seal(db);
    const [pushed, unsent] = txnIds(db);
    db.exec("UPDATE _sync_txn SET state = 'segmented'");
    // T1 rode a segment the server holds; T2 a segment never pushed.
    const segment = db.prepare(
      `INSERT INTO _sync_segment (stream, replica_id, replica_seq, meta_json, sealed, segment_hash, state, created_at)
       VALUES ('s', ?, ?, '{}', x'00', 'h', ?, 'now')`,
    );
    const carries = db.prepare(
      "INSERT INTO _sync_segment_txn (stream, replica_id, replica_seq, idx, txn) VALUES ('s', ?, ?, 0, ?)",
    );
    segment.run(original, 0, 'pushed');
    carries.run(original, 0, pushed ?? '');
    segment.run(original, 1, 'sealed');
    carries.run(original, 1, unsent ?? '');
    const successor = rebindReplica(db, openOpts(dbPath)).replicaId;
    expect(successor).not.toBe(original);
    // The rebind inherits the unsent one only: the pushed one's echo arrives under the old replica.
    expect(db.prepare('SELECT state FROM _sync_txn WHERE txn = ?').get(pushed ?? '')).toEqual({
      state: 'segmented',
    });
    addTask(db, 'T3');
    seal(db);
    const apply = () =>
      applyStagedTxns(db, { scope: 'project', stream: 's', replica: successor, now: () => T0 });
    apply();
    expect(db.prepare('SELECT state FROM _sync_txn WHERE txn = ?').get(pushed ?? '')).toEqual({
      state: 'inherited',
    });
    // This replica's own transaction stays; a second apply changes nothing.
    expect(states(db, '_sync_txn')).toEqual({ inherited: 2, sealed: 1 });
    apply();
    expect(inheritRetiredTxns(db, 'project', successor)).toBe(0);
    // A reconcile re-emits what the stream never saw: the unsent T2, never the pushed T1.
    const gathered = gatherInherited(db, 'project', null);
    expect(gathered.txns).toBe(1);
    expect([...gathered.rows.values()].map((r) => r.uid)).toEqual(['uid-T2']);
  });
});
