/**
 * The sealer, S3a (T12984; journal spec §2.5, §1.6, §2.6, §4.3).
 *
 * Coverage:
 *   - decodeEnc / canonicalJson
 *   - refused while sync.seal is off
 *   - a validated frame seals as one transaction; unframed captures as
 *     singletons flagged `unframed`, provenance foreign (ruling (c))
 *   - I / U / D / K ops: typed values, references as uids, bfp on minted rows
 *   - row meta: version, origin, per-field fhlc, tombstone, K move keeping
 *     version and chash; chash = canonical live image without secrets
 *   - chash deferred while a live capture of the row remains
 *   - ledger: count(*) on first sight, then +I −D
 *   - a minted row without a uid keeps its group pending
 *   - captures and empty frames consumed; budget ends on a group boundary
 *
 * @task T12984
 */

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncSealerDoctorCheck } from '../../../doctor/sync-sealer.js';
import { rekeyRowUid } from '../../display-id-alias.js';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../../dual-scope-db.js';
import { naturalRowUid } from '../../row-identity.js';
import { carryMachineState } from '../../vault-manifest.js';
import {
  captureRemints,
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../capture.js';
import { readSyncFlags, setSyncFlag } from '../flags.js';
import { parseHlc } from '../hlc.js';
import { ensureProjectReplica } from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import { appliedSyncSchemaHashes } from '../schema.js';
import {
  canonicalJson,
  decodeEnc,
  rowChash,
  type SealedOp,
  sealBacklog,
  sealPending,
} from '../sealer.js';
import { TIMESTAMP_CANON_MARKER } from '../timestamps.js';
import { asOlderBuild } from './older-build.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const REPLICA = '01929a3e-7f00-7000-8000-000000000001';
const T0 = 1_790_000_000_000;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-sealer-'));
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

async function store(opts: { seal?: boolean; path?: string } = {}): Promise<DatabaseSync> {
  const handle = await openDualScopeDbAtPath('project', opts.path ?? dbPath);
  const db = handle.db.$client as DatabaseSync;
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  if (opts.seal !== false) {
    setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  }
  return db;
}

let clock = T0;
const seal = (db: DatabaseSync, budget?: number) =>
  sealPending(db, {
    scope: 'project',
    replica: REPLICA,
    budget,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });

/** A framed write, the way accessor.transaction() labels it. */
function framed(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'test');
  fn();
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

/** A `null` uid inserts as an older build would: no per-connection fill (T13311). */
const addTask = (db: DatabaseSync, id: string, uid: string | null = `uid-${id}`) => {
  const insert = () =>
    db
      .prepare(
        `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
         VALUES (?, ?, 'task', 'pending', 'medium', ?, ?)`,
      )
      .run(id, `title ${id}`, uid, uid === null ? null : `fp-${id}`);
  return uid === null ? asOlderBuild(db, 'project', insert) : insert();
};

const txns = (db: DatabaseSync) =>
  db.prepare('SELECT * FROM _sync_txn ORDER BY local_seq').all() as Array<{
    txn: string;
    local_seq: number;
    hlc: string;
    via: string;
    kind: string;
    unframed: number;
    partial: number;
    op_count: number;
    frame: string | null;
  }>;

const ops = (db: DatabaseSync, txn?: string): SealedOp[] =>
  (
    (txn
      ? db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx').all(txn)
      : db.prepare('SELECT body FROM _sync_op ORDER BY txn, idx').all()) as Array<{ body: string }>
  ).map((r) => JSON.parse(r.body) as SealedOp);

const meta = (db: DatabaseSync, tbl: string, uid: string) =>
  db.prepare('SELECT * FROM _sync_row_meta WHERE tbl = ? AND uid = ?').get(tbl, uid) as
    | {
        hlc: string;
        fhlc: string | null;
        origin: string;
        version: number;
        deleted: number;
        chash: string | null;
        key_json: string | null;
      }
    | undefined;

const liveCaptures = (db: DatabaseSync) =>
  (
    db.prepare("SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'").get() as {
      n: number;
    }
  ).n;

describe('wire values', () => {
  it('decodes every enc() form', () => {
    expect(decodeEnc("'it''s'")).toBe("it's");
    expect(decodeEnc('NULL')).toBeNull();
    expect(decodeEnc('42')).toBe(42);
    expect(decodeEnc('-7')).toBe(-7);
    expect(decodeEnc('9007199254740993')).toEqual({ $i: '9007199254740993' });
    expect(decodeEnc('r0.10000000000000001')).toEqual({ $r: '0.10000000000000001' });
    expect(decodeEnc('r-Inf')).toEqual({ $r: '-Inf' });
    expect(decodeEnc("X'00FF'")).toEqual({ $b: 'AP8=' });
    expect(() => decodeEnc('garbage')).toThrow(/not an enc/);
  });

  it('canonical JSON sorts keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
  });
});

describe('sealPending', () => {
  it('refuses while sync.seal is off, touching nothing', async () => {
    const db = await store({ seal: false });
    framed(db, () => addTask(db, 'T1'));
    expect(seal(db).refused).toBe('sync.seal is off');
    expect(liveCaptures(db)).toBeGreaterThan(0);
  });

  it('a validated frame seals as one transaction with typed ops, meta, chash and ledger', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      addTask(db, 'T2');
    });
    const r = seal(db);
    expect(r).toMatchObject({ txns: 1, unframed: 0, refused: null, pending: [] });
    const [t] = txns(db);
    expect(t).toMatchObject({
      local_seq: 1,
      txn: `${REPLICA}:1`,
      via: 'accessor',
      kind: 'write',
      unframed: 0,
      op_count: 2,
    });
    const [i1] = ops(db);
    expect(i1).toMatchObject({ t: 'tasks_tasks', u: 'uid-T1', o: 'I', bfp: 'fp-T1' });
    expect(i1?.a).toMatchObject({ id: 'T1', title: 'title T1', status: 'pending' });
    expect(i1?.a).not.toHaveProperty('uid');
    expect(t?.hlc).toBe(
      ops(db)
        .map((o) => o.h)
        .sort()
        .at(-1),
    );
    const m = meta(db, 'tasks_tasks', 'uid-T1');
    expect(m).toMatchObject({ origin: REPLICA, version: 1, deleted: 0, fhlc: null });
    const def = captureTableDef(db, 'project', 'tasks_tasks');
    expect(m?.chash).toBe(def ? rowChash(db, 'project', def, 'uid-T1') : 'missing-def');
    expect(m?.chash).toMatch(/^[0-9a-f]{64}$/);
    expect(db.prepare("SELECT live FROM _sync_ledger WHERE tbl = 'tasks_tasks'").get()).toEqual({
      live: (db.prepare('SELECT count(*) AS n FROM tasks_tasks').get() as { n: number }).n,
    });
    expect(liveCaptures(db)).toBe(0);
    expect(db.prepare('SELECT count(*) AS n FROM _sync_frame').get()).toEqual({ n: 0 });
  });

  it('unframed captures seal as singleton transactions, provenance foreign', async () => {
    const db = await store();
    addTask(db, 'T1');
    addTask(db, 'T2');
    const r = seal(db);
    expect(r).toMatchObject({ txns: 2, unframed: 2 });
    expect(txns(db).map((t) => [t.via, t.unframed, t.op_count])).toEqual([
      ['foreign', 1, 1],
      ['foreign', 1, 1],
    ]);
  });

  it('U carries changed columns before/after and bfp; fhlc keeps older columns; D tombstones', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    const iHlc = meta(db, 'tasks_tasks', 'uid-T1')?.hlc;
    framed(db, () => db.exec("UPDATE tasks_tasks SET title = 'renamed' WHERE id = 'T1'"));
    seal(db);
    const u = ops(db).find((o) => o.o === 'U');
    expect(u).toMatchObject({
      u: 'uid-T1',
      bfp: 'fp-T1',
      a: { title: 'renamed' },
      b: { title: 'title T1' },
    });
    const m = meta(db, 'tasks_tasks', 'uid-T1');
    expect(m?.version).toBe(2);
    const fhlc = JSON.parse(m?.fhlc ?? '{}') as Record<string, string>;
    expect(fhlc.status).toBe(iHlc);
    expect(fhlc).not.toHaveProperty('title');

    const before = (
      db.prepare("SELECT live FROM _sync_ledger WHERE tbl = 'tasks_tasks'").get() as {
        live: number;
      }
    ).live;
    framed(db, () => db.exec("DELETE FROM tasks_tasks WHERE id = 'T1'"));
    seal(db);
    const d = ops(db).find((o) => o.o === 'D');
    expect(d).toMatchObject({ u: 'uid-T1', bfp: 'fp-T1' });
    expect(d?.b).toMatchObject({ title: 'renamed' });
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toMatchObject({ deleted: 1, version: 3 });
    expect(db.prepare("SELECT live FROM _sync_ledger WHERE tbl = 'tasks_tasks'").get()).toEqual({
      live: before - 1,
    });
  });

  it("a K in the same transaction as the row's insert is dropped: the I takes the final uid", async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      rekeyRowUid(db, 'tasks_tasks', 'uid-T1', { loserBirthFp: 'fp-T1', winnerBirthFp: 'fp-T0' });
    });
    const r = seal(db);
    expect(r.pending).toEqual([]);
    const now = (db.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T1'").get() as { uid: string })
      .uid;
    expect(now).not.toBe('uid-T1');
    const taskOps = ops(db).filter((o) => o.t === 'tasks_tasks');
    expect(taskOps.map((o) => [o.o, o.u])).toEqual([['I', now]]);
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toBeUndefined();
    expect(meta(db, 'tasks_tasks', now)).toMatchObject({ version: 1, deleted: 0 });
    expect(liveCaptures(db)).toBe(0);
  });

  it('a K on an unsent uid that an earlier transaction sealed is kept, linking its ops (T13035, P1)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    const was = meta(db, 'tasks_tasks', 'uid-T1');
    db.exec('BEGIN IMMEDIATE');
    rekeyRowUid(db, 'tasks_tasks', 'uid-T1', { loserBirthFp: 'fp-T1', winnerBirthFp: 'fp-T0' });
    db.exec('COMMIT');
    seal(db);
    framed(db, () => db.prepare("UPDATE tasks_tasks SET title = 'after' WHERE id = 'T1'").run());
    seal(db);
    const now = (db.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T1'").get() as { uid: string })
      .uid;
    const taskOps = ops(db).filter((o) => o.t === 'tasks_tasks');
    expect(taskOps.map((o) => [o.o, o.u, o.o === 'K' ? o.nu : undefined])).toEqual([
      ['I', 'uid-T1', undefined],
      ['K', 'uid-T1', now],
      ['U', now, undefined],
    ]);
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toBeUndefined();
    expect(meta(db, 'tasks_tasks', now)).toMatchObject({ hlc: expect.any(String) });
    expect(meta(db, 'tasks_tasks', now)?.version).toBeGreaterThan(was?.version ?? 0);
  });

  it('a K on a sent uid is kept and moves row meta to the new uid, keeping hlc, version and chash (§2.5, T13031)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    db.exec("UPDATE _sync_row_meta SET sent = 1 WHERE uid = 'uid-T1'");
    const was = meta(db, 'tasks_tasks', 'uid-T1');
    db.exec('BEGIN IMMEDIATE');
    rekeyRowUid(db, 'tasks_tasks', 'uid-T1', { loserBirthFp: 'fp-T1', winnerBirthFp: 'fp-T0' });
    db.exec('COMMIT');
    seal(db);
    const k = ops(db).find((o) => o.o === 'K');
    expect(k).toMatchObject({ t: 'tasks_tasks', u: 'uid-T1' });
    const newUid = k?.nu as string;
    expect(newUid).toBeTruthy();
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toBeUndefined();
    const moved = meta(db, 'tasks_tasks', newUid);
    expect(moved?.version).toBe(was?.version);
    expect(moved?.hlc).toBe(was?.hlc);
    expect(moved?.chash).toBe(was?.chash);
  });

  it('a K keeps a non-null fhlc when it moves row meta (probe E, T13031)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    // A later U gives the row a per-field fhlc, so a move that cleared it would show.
    framed(db, () => db.exec("UPDATE tasks_tasks SET title = 'renamed' WHERE id = 'T1'"));
    seal(db);
    db.exec("UPDATE _sync_row_meta SET sent = 1 WHERE uid = 'uid-T1'");
    const was = meta(db, 'tasks_tasks', 'uid-T1');
    expect(was?.fhlc).toBeTruthy();
    db.exec('BEGIN IMMEDIATE');
    rekeyRowUid(db, 'tasks_tasks', 'uid-T1', { loserBirthFp: 'fp-T1', winnerBirthFp: 'fp-T0' });
    db.exec('COMMIT');
    seal(db);
    const newUid = ops(db).find((o) => o.o === 'K')?.nu as string;
    expect(newUid).toBeTruthy();
    const moved = meta(db, 'tasks_tasks', newUid);
    expect(moved).toMatchObject({
      hlc: was?.hlc,
      fhlc: was?.fhlc,
      version: was?.version,
      chash: was?.chash,
    });
  });

  it('netting in a frame: I then U seals one I; an insert then delete seals nothing', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      db.exec("UPDATE tasks_tasks SET title = 'final' WHERE id = 'T1'");
      addTask(db, 'T2');
      db.exec("DELETE FROM tasks_tasks WHERE id = 'T2'");
    });
    const r = seal(db);
    expect(r).toMatchObject({ txns: 1, ops: 1, pending: [] });
    const [only] = ops(db);
    expect(only).toMatchObject({ o: 'I', u: 'uid-T1', a: { title: 'final' } });
    expect(meta(db, 'tasks_tasks', 'uid-T2')).toBeUndefined();
    expect(db.prepare("SELECT live FROM _sync_ledger WHERE tbl = 'tasks_tasks'").get()).toEqual({
      live: (db.prepare('SELECT count(*) AS n FROM tasks_tasks').get() as { n: number }).n,
    });
  });

  it('a frame whose writes cancel out consumes its captures and writes no transaction', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T9');
      db.exec("DELETE FROM tasks_tasks WHERE id = 'T9'");
    });
    expect(seal(db)).toMatchObject({ txns: 0, ops: 0, captures: 2 });
    expect(txns(db)).toEqual([]);
    expect(liveCaptures(db)).toBe(0);
  });

  it('natural rows carry their key with references as uids', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      db.exec("INSERT INTO tasks_task_labels (task_id, label) VALUES ('T1', 'bug')");
    });
    expect(seal(db).pending).toEqual([]);
    const label = ops(db).find((o) => o.t === 'tasks_task_labels');
    expect(label?.o).toBe('I');
    expect(label?.k).toEqual({ task_id: 'uid-T1', label: 'bug' });
    // The uid the T12341 fill would give the row: a function of the key.
    expect(label?.u).toBe(naturalRowUid('project', 'tasks_task_labels', ['uid-T1', 'bug']));
    expect(label?.a).toMatchObject({ task_id: 'uid-T1' });
  });

  it('a minted row with no uid keeps its whole group pending', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      addTask(db, 'T2', null);
    });
    const r = seal(db);
    expect(r.txns).toBe(0);
    expect(r.pending).toHaveLength(1);
    expect(r.pending[0]?.reason).toMatch(/no uid/);
    expect(liveCaptures(db)).toBe(2);
  });

  it('chash waits while a live capture of the row remains; the budget ends on a group boundary', async () => {
    const db = await store();
    addTask(db, 'T1'); // unframed: seq 1
    db.exec("UPDATE tasks_tasks SET title = 'x' WHERE id = 'T1'"); // unframed: seq 2
    expect(seal(db, 1)).toMatchObject({ txns: 1, captures: 1 });
    expect(meta(db, 'tasks_tasks', 'uid-T1')?.chash).toBeNull();
    seal(db);
    expect(meta(db, 'tasks_tasks', 'uid-T1')?.chash).toMatch(/^[0-9a-f]{64}$/);

    framed(db, () => {
      addTask(db, 'T2');
      addTask(db, 'T3');
      addTask(db, 'T4');
    });
    const r = seal(db, 1);
    expect(r).toMatchObject({ txns: 1, captures: 3 }); // the whole frame, not 1 capture
  });

  it('a batch of large images stops at the image bound, on a group boundary (T15548)', async () => {
    const db = await store();
    const big = 'x'.repeat(3 * 1024 * 1024);
    const setBig = (id: string) =>
      db.prepare('UPDATE tasks_tasks SET description = ? WHERE id = ?').run(big, id);
    framed(db, () => {
      for (const id of ['T1', 'T2', 'T3', 'T4']) addTask(db, id);
    });
    seal(db);
    // The first frame alone passes the bound: it still seals whole.
    framed(db, () => {
      for (const id of ['T1', 'T2', 'T3', 'T4']) setBig(id);
    });
    framed(db, () => addTask(db, 'T5'));
    expect(seal(db)).toMatchObject({ txns: 1, captures: 4 });
    expect(seal(db)).toMatchObject({ txns: 1, captures: 1 });
    expect(liveCaptures(db)).toBe(0);
  });

  it('parsing the batch does not use up the sealing time, so a backlog drains in few passes (T15548)', async () => {
    const db = await store();
    for (let i = 1; i <= 60; i++) framed(db, () => addTask(db, `T${i}`));
    // A clock that moves only when JSON is parsed: 10 ms each, so parsing the
    // 60-capture batch alone takes longer than the 200 ms sealing time.
    let ms = 0;
    const parse = JSON.parse;
    vi.spyOn(performance, 'now').mockImplementation(() => ms);
    vi.spyOn(JSON, 'parse').mockImplementation((...args) => {
      ms += 10;
      return parse(...args);
    });
    let passes = 0;
    try {
      while (seal(db).captures > 0) passes += 1;
    } finally {
      vi.restoreAllMocks();
    }
    expect(liveCaptures(db)).toBe(0);
    expect(txns(db)).toHaveLength(60);
    expect(passes).toBeLessThan(15); // one group per pass before the fix
  });
});

describe('#1779 review fixes (T13029–T13033)', () => {
  const opsOf = (db: DatabaseSync, t: string) => ops(db).filter((o) => o.t === t);
  const capture = (db: DatabaseSync) =>
    db.exec(
      "DELETE FROM cleo_trigger_suspend; INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')",
    );
  const uncapture = (db: DatabaseSync) => db.exec('DELETE FROM cleo_trigger_suspend');

  it('an I whose uid comes from the live row takes birth_fp from there too, and seals before a later U (T13029)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1', null)); // captured before the identity fill
    db.exec('BEGIN IMMEDIATE');
    capture(db);
    db.exec("UPDATE tasks_tasks SET uid = 'uid-T1', birth_fp = 'fp-T1' WHERE id = 'T1'");
    uncapture(db);
    db.exec('COMMIT');
    framed(db, () => db.prepare("UPDATE tasks_tasks SET title = 'second' WHERE id = 'T1'").run());
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(txns(db).map((t) => t.local_seq)).toEqual([1, 2]);
    const [i, u] = opsOf(db, 'tasks_tasks');
    expect(i).toMatchObject({ o: 'I', u: 'uid-T1', bfp: 'fp-T1' });
    expect(u).toMatchObject({ o: 'U', u: 'uid-T1', bfp: 'fp-T1' });
  });

  it('a group that cannot seal stops the batch: nothing after it gets an HLC first (§2.9)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1', null)); // no uid anywhere yet
    framed(db, () => addTask(db, 'T2'));
    const r = seal(db);
    expect(r.txns).toBe(0);
    expect(r.pending).toHaveLength(1);
    expect(r.pending[0]?.reason).toMatch(/no uid/);
    expect(liveCaptures(db)).toBe(2);
  });

  it('an unreadable capture is quarantined, never stalls the outbox (T13029, T13036)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    db.prepare(
      "INSERT INTO _sync_capture (seq, tbl, op, rk, uid, img, at_ms, state) VALUES ((SELECT max(seq) + 1 FROM _sync_capture), 'not_a_sync_table', 'I', '[\"\\u0027x\\u0027\"]', 'u-x', '{}', 1, 'live')",
    ).run();
    framed(db, () => addTask(db, 'T2'));
    let r: ReturnType<typeof seal> | undefined;
    expect(() => {
      r = seal(db);
    }).not.toThrow();
    expect(r?.txns).toBe(2); // T1 and T2 both seal; the poison capture is set aside
    expect(r?.pending).toEqual([]);
    expect(r?.quarantined).toEqual([
      {
        seq: expect.any(Number),
        tbl: 'not_a_sync_table',
        reason: expect.stringMatching(/not in the sync set/),
      },
    ]);
    expect(liveCaptures(db)).toBe(0);
    expect(db.prepare('SELECT tbl, op, uid FROM _sync_quarantine').all()).toEqual([
      { tbl: 'not_a_sync_table', op: 'I', uid: 'u-x' },
    ]);
  });

  it('stored ref uids stay in the image; only uid and birth_fp move to u/bfp (T13030)', async () => {
    const db = await store();
    const hist = 'tasks_task_acceptance_criteria_history';
    framed(db, () =>
      db
        .prepare(
          `INSERT INTO ${hist} (ac_id, previous_text, reason, uid, birth_fp, ac_uid) VALUES ('AC1', 'old', 'edit', 'uid-H1', 'fp-H1', 'uid-AC1')`,
        )
        .run(),
    );
    seal(db);
    const [i] = opsOf(db, hist);
    expect(i?.a).toMatchObject({ ac_uid: 'uid-AC1' });
    expect(i?.a).not.toHaveProperty('uid');
    expect(i?.a).not.toHaveProperty('birth_fp');
  });

  it('a U sealed after its row was deleted still carries bfp (T13030)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.prepare("UPDATE tasks_tasks SET title = 'x' WHERE id = 'T1'").run());
    framed(db, () => db.prepare("DELETE FROM tasks_tasks WHERE id = 'T1'").run());
    seal(db);
    const u = opsOf(db, 'tasks_tasks').find((o) => o.o === 'U');
    expect(u).toMatchObject({ u: 'uid-T1', bfp: 'fp-T1' });
  });

  it('a U sealed alone after its row was deleted takes bfp from row meta (T13030)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.prepare("UPDATE tasks_tasks SET title = 'x' WHERE id = 'T1'").run());
    framed(db, () => db.prepare("DELETE FROM tasks_tasks WHERE id = 'T1'").run());
    // The batch holds only the U: the row is gone and the D is not read yet.
    expect(seal(db, 1)).toMatchObject({ txns: 1, captures: 1 });
    const u = opsOf(db, 'tasks_tasks').find((o) => o.o === 'U');
    expect(u).toMatchObject({ u: 'uid-T1', bfp: 'fp-T1' });
  });

  it.each([
    ['in the same batch as the K', undefined],
    ['alone, before the K is read', 1],
  ] as const)('a U whose row was re-keyed before sealing still carries its bfp, sealed %s (probe G, T13030)', async (_case, budget) => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.prepare("UPDATE tasks_tasks SET title = 'x' WHERE id = 'T1'").run());
    // The re-key moves the row to a new uid and birth_fp before the U is sealed.
    db.exec('BEGIN IMMEDIATE');
    rekeyRowUid(db, 'tasks_tasks', 'uid-T1', { loserBirthFp: 'fp-T1', winnerBirthFp: 'fp-T0' });
    db.exec('COMMIT');
    expect(db.prepare("SELECT uid FROM tasks_tasks WHERE uid = 'uid-T1'").get()).toBeUndefined();
    seal(db, budget);
    const u = opsOf(db, 'tasks_tasks').find((o) => o.o === 'U');
    // The U belongs to the row as it was when written: its old uid and birth_fp.
    expect(u).toMatchObject({ u: 'uid-T1', bfp: 'fp-T1', a: { title: 'x' } });
  });

  it('where a batch is cut never changes a sealed op: same stream, same bytes, every minted op with bfp (T15548)', async () => {
    const db = await store();
    const set = (sql: string) => framed(db, () => db.exec(sql));
    // S rows are sealed first, so row meta knows them; P rows predate the
    // journal, so no meta and no I capture records their birth_fp.
    framed(db, () => {
      for (const id of ['S1', 'S2', 'S3']) addTask(db, id);
    });
    seal(db);
    db.exec('BEGIN IMMEDIATE');
    capture(db);
    for (const id of ['P1', 'P2', 'P3', 'BIG']) addTask(db, id);
    uncapture(db);
    db.exec('COMMIT');

    for (const id of ['S1', 'S2', 'S3', 'P1', 'P2', 'P3']) {
      set(`UPDATE tasks_tasks SET title = 'x' WHERE id = '${id}'`);
    }
    // More than 8 MB of images, then more than 5,000 captures.
    for (const c of ['a', 'b', 'c']) {
      const big = c.repeat(3 * 1024 * 1024);
      framed(db, () =>
        db.prepare("UPDATE tasks_tasks SET description = ? WHERE id = 'BIG'").run(big),
      );
    }
    db.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5100)
       INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       SELECT 'F' || i, 'filler', 'task', 'pending', 'medium', 'uid-F' || i, 'fp-F' || i FROM n`,
    );
    // Past both cuts: a delete, a re-key and a new birth_fp on the same uid.
    for (const p of ['S', 'P']) {
      set(`DELETE FROM tasks_tasks WHERE id = '${p}1'`);
      db.exec('BEGIN IMMEDIATE');
      rekeyRowUid(db, 'tasks_tasks', `uid-${p}2`, {
        loserBirthFp: `fp-${p}2`,
        winnerBirthFp: `fp-${p}0`,
      });
      db.exec('COMMIT');
      set(`UPDATE tasks_tasks SET title = 'y' WHERE id = '${p}2'`);
      set(`UPDATE tasks_tasks SET birth_fp = 'fp-${p}3-new' WHERE id = '${p}3'`);
    }

    /** Seal a copy of the stream to the end; the whole journal it leaves. */
    const sealCopy = (name: string, opts: Partial<Parameters<typeof sealPending>[1]>) => {
      const path = join(dir, `${name}.db`);
      db.exec(`VACUUM INTO '${path}'`);
      const copy = new DatabaseSync(path);
      try {
        let passes = 0;
        for (;;) {
          const r = sealPending(copy, {
            scope: 'project',
            replica: REPLICA,
            now: () => T0,
            env: {},
            allowUnreleased: true,
            maxMs: Number.POSITIVE_INFINITY,
            ...opts,
          });
          expect(r.pending).toEqual([]);
          if (r.captures === 0) break;
          passes += 1;
        }
        expect(liveCaptures(copy)).toBe(0);
        const rows = (sql: string) => copy.prepare(sql).all();
        return {
          passes,
          ops: rows('SELECT * FROM _sync_op ORDER BY txn, idx'),
          rest: [
            rows('SELECT * FROM _sync_txn ORDER BY local_seq'),
            rows('SELECT * FROM _sync_row_meta ORDER BY tbl, uid'),
            rows('SELECT * FROM _sync_ledger ORDER BY tbl'),
          ],
        };
      } finally {
        copy.close();
      }
    };
    const whole = { budget: 1_000_000, imageChars: Number.POSITIVE_INFINITY };
    const uncut = sealCopy('uncut', whole);
    expect(uncut.passes).toBe(1);
    const sealedOps = uncut.ops.map((r) => JSON.parse(String(r['body'])) as SealedOp);
    const cuts = {
      images: { ...whole, imageChars: undefined },
      count: { ...whole, budget: undefined },
      both: {},
    };
    for (const [name, opts] of Object.entries(cuts)) {
      const r = sealCopy(name, opts);
      expect(r.passes, name).toBeGreaterThan(1);
      const without = r.ops
        .map((o) => JSON.parse(String(o['body'])) as SealedOp)
        .filter((o) => o.t === 'tasks_tasks' && o.o !== 'K' && !o.bfp);
      expect(without, `${name}: minted ops without bfp`).toEqual([]);
      // Not toEqual on the rows: a mismatch would print megabytes.
      const differs = r.ops.flatMap((o, i) =>
        JSON.stringify(o) === JSON.stringify(uncut.ops[i])
          ? []
          : [{ got: { ...JSON.parse(String(o['body'])), a: 0, b: 0 }, want: sealedOps[i]?.bfp }],
      );
      expect(differs, name).toEqual([]);
      expect(r.ops.length, name).toBe(uncut.ops.length);
      expect(JSON.stringify(r.rest) === JSON.stringify(uncut.rest), `${name}: journal`).toBe(true);
    }
  });

  it('chash hashes the wire image: the same row under another display id hashes alike (T13031)', async () => {
    const db = await store();
    addTask(db, 'T1');
    const def = captureTableDef(db, 'project', 'tasks_tasks');
    if (!def) throw new Error('no def');
    const before = rowChash(db, 'project', def, 'uid-T1');
    db.prepare("UPDATE tasks_tasks SET id = 'T777' WHERE id = 'T1'").run();
    expect(rowChash(db, 'project', def, 'uid-T1')).toBe(before);
  });

  it('two replicas holding the same logical row under different local keys compute the same chash (T13031)', async () => {
    const a = await store();
    const pathB = join(dir, 'replica-b', '.cleo', 'cleo.db');
    mkdirSync(join(dir, 'replica-b', '.cleo'), { recursive: true });
    const b = await store({ path: pathB });
    /** The same logical rows: parent uid-P and child uid-C, under replica-local display ids. */
    const seed = (db: DatabaseSync, parentId: string, childId: string) => {
      const ins = db.prepare(
        `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id, uid, birth_fp, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 'medium', ?, ?, ?, '2026-10-12T00:00:00.000Z', '2026-10-12T00:00:00.000Z')`,
      );
      ins.run(parentId, 'parent', 'epic', null, 'uid-P', 'fp-P');
      ins.run(childId, 'child', 'task', parentId, 'uid-C', 'fp-C');
    };
    seed(a, 'T1', 'T2');
    seed(b, 'T901', 'T902');
    const defA = captureTableDef(a, 'project', 'tasks_tasks');
    const defB = captureTableDef(b, 'project', 'tasks_tasks');
    if (!defA || !defB) throw new Error('no def');
    // The child's reference hashes as the parent's uid, not its local id.
    expect(rowChash(a, 'project', defA, 'uid-C')).toMatch(/^[0-9a-f]{64}$/);
    expect(rowChash(a, 'project', defA, 'uid-C')).toBe(rowChash(b, 'project', defB, 'uid-C'));
    expect(rowChash(a, 'project', defA, 'uid-P')).toBe(rowChash(b, 'project', defB, 'uid-P'));
    // A real content difference still differs.
    b.prepare("UPDATE tasks_tasks SET title = 'other' WHERE uid = 'uid-C'").run();
    expect(rowChash(a, 'project', defA, 'uid-C')).not.toBe(rowChash(b, 'project', defB, 'uid-C'));
  });

  it('the transaction counter only rises: no txn id is reused after old rows are collected (T13033)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    db.exec('DELETE FROM _sync_op; DELETE FROM _sync_txn');
    framed(db, () => addTask(db, 'T2'));
    seal(db);
    expect(txns(db).map((t) => t.local_seq)).toEqual([2]);
  });

  it('the replica defaults to the bound one, and nothing seals without one', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    expect(sealPending(db, { scope: 'project', env: {}, allowUnreleased: true }).refused).toBe(
      'no bound replica',
    );
    expect(liveCaptures(db)).toBeGreaterThan(0);
    const { replicaId } = ensureProjectReplica(db, {
      dbPath,
      mode: 'test',
      registry: new ReplicaRegistry(join(dir, 'registry.json'), 'host-1'),
    });
    const r = sealPending(db, { scope: 'project', env: {}, allowUnreleased: true });
    expect(r.refused).toBeNull();
    expect(txns(db)[0]?.txn).toBe(`${replicaId}:1`);
  });

  it('sealBacklog reports the live head for the doctor', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1', null));
    const b = sealBacklog(db);
    expect(b.live).toBeGreaterThan(0);
    expect(b.oldestSeq).toBeTypeOf('number');
  });
});

describe('#1779 round 2 (T13035–T13037)', () => {
  const A = 'tasks_task_acceptance_criteria';
  const addAc = (db: DatabaseSync, id: string, text: string, uid = 'uid-X') =>
    db
      .prepare(
        `INSERT INTO ${A} (id, task_id, ordinal, text, created_at, uid, birth_fp)
         VALUES (?, 'T1', 1, ?, '2026-09-01 00:00:00', ?, 'fp-X')`,
      )
      .run(id, text, uid);

  it('an AC relinked in one frame (delete A1 uid X, insert A2 uid X) seals one U of the text (T13035, P3)', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      addAc(db, 'A1', 'old');
    });
    seal(db);
    framed(db, () => {
      db.prepare(`DELETE FROM ${A} WHERE id = 'A1'`).run();
      addAc(db, 'A2', 'new');
    });
    expect(seal(db).pending).toEqual([]);
    const last = txns(db).at(-1)?.txn;
    const acOps = ops(db, last).filter((o) => o.t === A);
    expect(acOps.map((o) => [o.o, o.u, o.a])).toEqual([['U', 'uid-X', { text: 'new' }]]);
    expect(meta(db, A, 'uid-X')).toMatchObject({ deleted: 0, version: 2 });
  });

  it('a dead incarnation (a no-uid insert and its delete, unframed) never stalls the outbox (T13036, P2)', async () => {
    const db = await store();
    addTask(db, 'T1', null); // a pre-S2 binary: unframed, no uid
    db.exec("DELETE FROM tasks_tasks WHERE id = 'T1'");
    framed(db, () => addTask(db, 'T2'));
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(r.dropped).toBe(2);
    expect(liveCaptures(db)).toBe(0);
    expect(ops(db).map((o) => [o.o, o.u])).toEqual([['I', 'uid-T2']]);
  });

  it('a no-uid row that is still live keeps waiting for the fill', async () => {
    const db = await store();
    addTask(db, 'T1', null);
    const r = seal(db);
    expect(r.dropped).toBe(0);
    expect(r.pending[0]?.reason).toMatch(/no uid/);
  });

  it('an op takes its HLC time from its last capture (T13037, P4)', async () => {
    const db = await store();
    framed(db, () => {
      addTask(db, 'T1');
      db.exec("UPDATE tasks_tasks SET title = 'b' WHERE id = 'T1'");
    });
    const seqs = (
      db
        .prepare("SELECT seq FROM _sync_capture WHERE tbl = 'tasks_tasks' ORDER BY seq")
        .all() as Array<{
        seq: number;
      }>
    ).map((r) => r.seq);
    const late = Date.now() + 10 * 86_400_000;
    db.prepare('UPDATE _sync_capture SET at_ms = ? WHERE seq = ?').run(late, seqs[0] ?? 0);
    db.prepare('UPDATE _sync_capture SET at_ms = ? WHERE seq = ?').run(late + 5000, seqs[1] ?? 0);
    seal(db);
    const [i] = ops(db).filter((o) => o.t === 'tasks_tasks');
    expect(i?.o).toBe('I');
    expect(parseHlc(i?.h ?? '').phys).toBe(late + 5000);
  });

  it("the ledger's first sight counts a waiting foreign REPLACE as no new row (T13037)", async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    // A foreign connection without recursive triggers: REPLACE captures an I only.
    db.exec('PRAGMA recursive_triggers = OFF');
    db.prepare(
      `INSERT OR REPLACE INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1', 'replaced', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`,
    ).run();
    db.exec('PRAGMA recursive_triggers = ON');
    seal(db, 1); // the frame seals; the REPLACE waits; the ledger sees tasks_tasks first
    seal(db);
    const live = (
      db.prepare("SELECT live FROM _sync_ledger WHERE tbl = 'tasks_tasks'").get() as {
        live: number;
      }
    ).live;
    const count = (db.prepare('SELECT count(*) AS n FROM tasks_tasks').get() as { n: number }).n;
    expect(live).toBe(count);
  });

  it('a K that changes only birth_fp keeps the row meta and carries the new bfp (T13037)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.exec("UPDATE tasks_tasks SET birth_fp = 'fp-T9' WHERE id = 'T1'"));
    seal(db);
    expect(ops(db).find((o) => o.o === 'K')).toMatchObject({
      u: 'uid-T1',
      nu: 'uid-T1',
      bfp: 'fp-T9',
    });
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toMatchObject({ deleted: 0 });
    framed(db, () => db.exec("UPDATE tasks_tasks SET title = 'later' WHERE id = 'T1'"));
    seal(db);
    expect(
      ops(db)
        .filter((o) => o.o === 'U')
        .at(-1),
    ).toMatchObject({ bfp: 'fp-T9' });
  });

  it('a rebase frame waits for the S5 scoped rebase; apply frames seal their residual (T13037, T12757)', async () => {
    const db = await store();
    db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(db, 'rebase', 'test');
    addTask(db, 'T1');
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    const r = seal(db);
    expect(r.txns).toBe(0);
    expect(r.pending[0]?.reason).toMatch(/rebase frames wait/);
  });

  it('a persisted sync.seal seals without the opt-in once released (T13549)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    const r = sealPending(db, { scope: 'project', replica: REPLICA, env: {} });
    expect(r.refused).toBeNull();
    expect(r.txns).toBeGreaterThan(0);
  });

  it('the local column a stored ref uid comes from (ac_id) neither travels nor hashes (T13037)', async () => {
    const db = await store();
    const hist = 'tasks_task_acceptance_criteria_history';
    framed(db, () =>
      db
        .prepare(
          `INSERT INTO ${hist} (ac_id, previous_text, reason, uid, birth_fp, ac_uid) VALUES ('AC1', 'old', 'edit', 'uid-H1', 'fp-H1', 'uid-AC1')`,
        )
        .run(),
    );
    seal(db);
    const [i] = ops(db).filter((o) => o.t === hist);
    expect(i?.a).not.toHaveProperty('ac_id');
    expect(i?.a).toMatchObject({ ac_uid: 'uid-AC1' });
    const def = captureTableDef(db, 'project', hist);
    if (!def) throw new Error('no def');
    const before = rowChash(db, 'project', def, 'uid-H1');
    db.prepare(`UPDATE ${hist} SET ac_id = 'AC9' WHERE uid = 'uid-H1'`).run();
    expect(rowChash(db, 'project', def, 'uid-H1')).toBe(before);
  });

  it('doctor reports the backlog head and quarantined tables (T13036)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1', null)); // waits for the fill
    db.prepare(
      "INSERT INTO _sync_capture (seq, tbl, op, rk, uid, img, at_ms, state) VALUES ((SELECT max(seq) + 1 FROM _sync_capture), 'not_a_sync_table', 'I', '[\"\\u0027x\\u0027\"]', 'u-x', '{}', 1, 'live')",
    ).run();
    // The no-uid head stops the batch before the poison capture: quarantine
    // it through a second store state instead.
    db.prepare(
      "INSERT INTO _sync_quarantine (seq, tbl, op, rk, uid, img, at_ms, reason, quarantined_at_ms) VALUES (999, 'not_a_sync_table', 'I', 'x', NULL, '{}', 1, 'test', 1)",
    ).run();
    const row = syncSealerDoctorCheck(join(dir, 'project'));
    expect(row.status).toBe('warning');
    expect(row.message).toMatch(/not_a_sync_table \(1\)/);
    expect(row.message).not.toMatch(/unreleased/);
    expect(row.message).toMatch(/2 capture\(s\) waiting, head seq/);
  });
});

describe('#1779 round 3 (T13041)', () => {
  const taskOps = (db: DatabaseSync) => ops(db).filter((o) => o.t === 'tasks_tasks');

  it('a sealed row cleared and deleted in one frame seals D of its uid (MED-A, probe a)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => {
      db.exec("UPDATE tasks_tasks SET uid = NULL WHERE id = 'T1'");
      db.exec("DELETE FROM tasks_tasks WHERE id = 'T1'");
    });
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(r.dropped).toBe(0);
    expect(taskOps(db).map((o) => [o.o, o.u])).toEqual([
      ['I', 'uid-T1'],
      ['D', 'uid-T1'],
    ]);
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toMatchObject({ deleted: 1 });
    expect(liveCaptures(db)).toBe(0);
  });

  it('a clear and a delete in separate frames seal D of the uid and never stall (MED-A, probe a2)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.exec("UPDATE tasks_tasks SET uid = NULL WHERE id = 'T1'"));
    framed(db, () => db.exec("DELETE FROM tasks_tasks WHERE id = 'T1'"));
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(taskOps(db).map((o) => [o.o, o.u])).toEqual([
      ['I', 'uid-T1'],
      ['D', 'uid-T1'],
    ]);
    expect(liveCaptures(db)).toBe(0);
  });

  it('a clear waits for its refill, then seals as one K across transactions (N8)', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.exec("UPDATE tasks_tasks SET uid = NULL WHERE id = 'T1'"));
    expect(seal(db).pending[0]?.reason).toMatch(/NULL uid/);
    // The open-time fill re-mints the uid outside capture, then journals the
    // new identity as K(NULL → y) (captureRemints, T12806 × S2).
    db.exec('BEGIN IMMEDIATE');
    db.exec(
      "DELETE FROM cleo_trigger_suspend; INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')",
    );
    db.exec("UPDATE tasks_tasks SET uid = 'uid-T9' WHERE id = 'T1'");
    db.exec('DELETE FROM cleo_trigger_suspend');
    captureRemints(db, 'project');
    db.exec('COMMIT');
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(taskOps(db).map((o) => [o.o, o.u, o.o === 'K' ? o.nu : undefined])).toEqual([
      ['I', 'uid-T1', undefined],
      ['K', 'uid-T1', 'uid-T9'],
    ]);
    expect(meta(db, 'tasks_tasks', 'uid-T9')).toMatchObject({ deleted: 0 });
  });

  it('a dead row never takes the identity of a later row under the same key (MED-B, probe c)', async () => {
    const db = await store();
    addTask(db, 'R1', null); // no uid, unframed
    db.exec("DELETE FROM tasks_tasks WHERE id = 'R1'");
    framed(db, () => addTask(db, 'R1')); // a new row, uid-R1
    db.exec("UPDATE tasks_tasks SET title = 'new image' WHERE id = 'R1'");
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(r.dropped).toBe(2);
    expect(taskOps(db).map((o) => [o.o, o.u])).toEqual([
      ['I', 'uid-R1'],
      ['U', 'uid-R1'],
    ]);
  });

  it('a reference follows its key: a surviving row points at the row the key names now', async () => {
    // FK semantics: the label still references T1 by key, so on this store it
    // belongs to the new T1. Resolving the live row keeps receivers converged.
    const db = await store();
    addTask(db, 'T1', null);
    framed(db, () =>
      db.exec("INSERT INTO tasks_task_labels (task_id, label) VALUES ('T1', 'bug')"),
    );
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec("DELETE FROM tasks_tasks WHERE id = 'T1'");
    db.exec('PRAGMA foreign_keys = ON');
    framed(db, () => addTask(db, 'T1'));
    const r = seal(db);
    expect(r.pending).toEqual([]);
    expect(ops(db).find((o) => o.t === 'tasks_task_labels')?.k).toEqual({
      task_id: 'uid-T1',
      label: 'bug',
    });
  });

  it('FK actions of a parent delete name the parent by uid (T13226)', async () => {
    // P is a child of epic E; E's criterion targets P (ON DELETE SET NULL) and
    // X depends on P (ON DELETE CASCADE). The actions fire with P already
    // gone, so only P's own D capture still knows uid-P.
    const db = await store();
    framed(db, () => {
      addTask(db, 'E');
      addTask(db, 'P');
      addTask(db, 'X');
      db.exec("UPDATE tasks_tasks SET type = 'epic' WHERE id = 'E'");
      db.exec("UPDATE tasks_tasks SET parent_id = 'E' WHERE id = 'P'");
      db.exec(
        `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, kind, target_task_id, text, uid, birth_fp)
         VALUES ('ac-e', 'E', 1, 'child_task', 'P', 'targets P', 'uid-ac-e', 'fp-ac-e')`,
      );
      db.exec("INSERT INTO tasks_task_dependencies (task_id, depends_on) VALUES ('X', 'P')");
    });
    seal(db);
    const before = ops(db).length;
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(
      1,
    );
    framed(db, () => db.exec("DELETE FROM tasks_tasks WHERE id = 'P'"));
    const r = seal(db);
    expect(r.pending).toEqual([]);
    const after = ops(db).slice(before);
    // The SET NULL is journaled: before names uid-P, after is null.
    const setNull = after.find((o) => o.t === 'tasks_task_acceptance_criteria');
    expect(setNull).toEqual(
      expect.objectContaining({
        o: 'U',
        u: 'uid-ac-e',
        a: { target_task_id: null },
        b: { target_task_id: 'uid-P' },
      }),
    );
    // The cascaded dependency D carries the parent's uid in its key.
    const dep = after.find((o) => o.t === 'tasks_task_dependencies');
    expect(dep).toEqual(
      expect.objectContaining({ o: 'D', k: { task_id: 'uid-X', depends_on: 'uid-P' } }),
    );
  });

  it('a quarantined capture marks its table suspect and flags the partial transaction (LOW)', async () => {
    const db = await store();
    db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(db, 'write', 'test');
    addTask(db, 'T1');
    db.prepare(
      "INSERT INTO _sync_capture (seq, tbl, op, rk, uid, img, at_ms, state, frame) VALUES ((SELECT max(seq) + 1 FROM _sync_capture), 'tasks_tasks', 'U', '[\"\\u0027T1\\u0027\"]', 'uid-T1', '{\"title\":[\"not enc\",\"also not\"]}', 1, 'live', ?)",
    ).run(frame);
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    const r = seal(db);
    expect(r.quarantined).toHaveLength(1);
    expect(txns(db).at(-1)).toMatchObject({ partial: 1 });
    expect(
      db.prepare("SELECT 1 AS ok FROM _sync_meta WHERE key = 'suspect:tasks_tasks'").get(),
    ).toEqual({ ok: 1 });
  });
});

describe('S3c: canonical wire timestamps and append-only tombstones (T12986)', () => {
  it('timestamps are canonical on the wire; the sealer never rewrites the local row', async () => {
    const db = await store();
    framed(db, () =>
      db
        .prepare(
          `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp, created_at, updated_at)
           VALUES ('T1', 't', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1', '2026-09-14 19:56:01', '2026-09-14 21:56:01')`,
        )
        .run(),
    );
    seal(db);
    const [op] = ops(db);
    expect(op?.a).toMatchObject({
      created_at: '2026-09-14T19:56:01.000Z',
      updated_at: '2026-09-14T21:56:01.000Z',
    });
    expect(
      db.prepare("SELECT created_at, updated_at FROM tasks_tasks WHERE id = 'T1'").get(),
    ).toEqual({ created_at: '2026-09-14 19:56:01', updated_at: '2026-09-14 21:56:01' });
  });

  it('a format-only rewrite of the same instant seals nothing', async () => {
    const db = await store();
    framed(db, () =>
      db
        .prepare(
          `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp, created_at)
           VALUES ('T1', 't', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1', '2026-09-14 19:56:01')`,
        )
        .run(),
    );
    seal(db);
    const before = txns(db).length;
    framed(db, () =>
      db
        .prepare("UPDATE tasks_tasks SET created_at = '2026-09-14T19:56:01.000Z' WHERE id = 'T1'")
        .run(),
    );
    const r = seal(db);
    expect(r.captures).toBe(1);
    expect(txns(db)).toHaveLength(before);
  });

  it('chash hashes the canonical form: legacy and canonical text hash alike', async () => {
    const db = await store();
    addTask(db, 'T1');
    const def = captureTableDef(db, 'project', 'tasks_tasks');
    if (!def) throw new Error('no def');
    db.prepare("UPDATE tasks_tasks SET created_at = '2026-09-14 19:56:01' WHERE id = 'T1'").run();
    const legacy = rowChash(db, 'project', def, 'uid-T1');
    db.prepare(
      "UPDATE tasks_tasks SET created_at = '2026-09-14T19:56:01.000Z' WHERE id = 'T1'",
    ).run();
    expect(rowChash(db, 'project', def, 'uid-T1')).toBe(legacy);
    // Another instant still hashes differently.
    db.prepare(
      "UPDATE tasks_tasks SET created_at = '2026-09-14T19:56:02.000Z' WHERE id = 'T1'",
    ).run();
    expect(rowChash(db, 'project', def, 'uid-T1')).not.toBe(legacy);
  });

  it('a delete in an append-only table leaves no per-row tombstone; the D op still travels', async () => {
    const db = await store();
    const hist = 'tasks_task_acceptance_criteria_history';
    expect(captureTableDef(db, 'project', hist)?.appendOnly).toBe(true);
    framed(db, () =>
      db
        .prepare(
          `INSERT INTO ${hist} (ac_id, previous_text, reason, uid, birth_fp) VALUES ('AC1', 'old', 'edit', 'uid-H1', 'fp-H1')`,
        )
        .run(),
    );
    seal(db);
    expect(meta(db, hist, 'uid-H1')).toMatchObject({ deleted: 0 });
    framed(db, () => db.prepare(`DELETE FROM ${hist} WHERE uid = 'uid-H1'`).run());
    seal(db);
    expect(meta(db, hist, 'uid-H1')).toBeUndefined();
    expect(
      ops(db)
        .filter((o) => o.t === hist)
        .map((o) => o.o),
    ).toEqual(['I', 'D']);
    const ledger = db.prepare('SELECT live FROM _sync_ledger WHERE tbl = ?').get(hist) as {
      live: number;
    };
    expect(ledger.live).toBe(0);
  });

  it('a delete in an ordinary table keeps its full tombstone', async () => {
    const db = await store();
    framed(db, () => addTask(db, 'T1'));
    seal(db);
    framed(db, () => db.prepare("DELETE FROM tasks_tasks WHERE id = 'T1'").run());
    seal(db);
    expect(meta(db, 'tasks_tasks', 'uid-T1')).toMatchObject({ deleted: 1 });
  });
});

describe('a restored store rewrites and seals (T13107, T13108)', () => {
  const SEALER_FOLDER = '20261001170000_t12984-sealer';
  const SEALER_TABLES = [
    '_sync_txn',
    '_sync_op',
    '_sync_row_meta',
    '_sync_ledger',
    '_sync_quarantine',
  ];
  const createdAt = (db: DatabaseSync, id: string) =>
    (
      db.prepare('SELECT created_at FROM tasks_tasks WHERE id = ?').get(id) as {
        created_at: string;
      }
    ).created_at;
  const meta = (db: DatabaseSync, key: string) =>
    (
      db.prepare('SELECT value FROM tasks_row_identity_meta WHERE key = ?').get(key) as
        | { value: string }
        | undefined
    )?.value;
  const hasTable = (db: DatabaseSync, t: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !==
    undefined;

  /**
   * What an older CLI leaves: capture on before the sealer folder and before
   * S3c, so the sealer tables and their ledger key are absent, and a task's
   * timestamp is still in the legacy form with no canonical marker.
   */
  async function olderStore(path: string): Promise<void> {
    mkdirSync(join(path, '..'), { recursive: true });
    const db = (await openDualScopeDbAtPath('project', path)).db.$client as DatabaseSync;
    setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
    for (const t of SEALER_TABLES) db.exec(`DROP TABLE ${t}`);
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(`schema:${SEALER_FOLDER}`);
    db.prepare('DELETE FROM tasks_row_identity_meta WHERE key = ?').run(TIMESTAMP_CANON_MARKER);
    db.prepare(
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp, created_at)
       VALUES ('T1', 'old', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1', '2026-09-14 19:56:01')`,
    ).run();
    db.exec('DELETE FROM _sync_capture');
    _resetDualScopeDbCache();
  }

  it('a snapshot from before the rewrite and the sealer folder, pulled onto a store with both', async () => {
    // The snapshot: an older device's store, as the vault exports it (VACUUM INTO).
    const pusherPath = join(dir, 'pusher', '.cleo', 'cleo.db');
    await olderStore(pusherPath);
    const staged = join(dir, 'staged.db');
    const pusher = new DatabaseSync(pusherPath);
    pusher.exec(`VACUUM INTO '${staged}'`);
    pusher.close();

    // This device: capture and seal on, rewrite done, a local rename record, a bound replica.
    const live = await store();
    expect(meta(live, TIMESTAMP_CANON_MARKER)).toBeDefined();
    live
      .prepare('INSERT INTO tasks_row_identity_meta (key, value) VALUES (?, ?)')
      .run('renamed_from:tasks_tasks:T9', '{"uid":"u9"}');
    ensureProjectReplica(live, {
      dbPath,
      mode: 'test',
      registry: new ReplicaRegistry(join(dir, 'replicas.json'), 'device-test'),
      schemaRoot: SYNC_SCHEMA,
    });
    _resetDualScopeDbCache();

    // The restore: carry this machine's state into the snapshot, then place it.
    carryMachineState(staged, dbPath, 'project', { snapshotRoot: null });
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
    copyFileSync(staged, dbPath);

    // The next open: the snapshot's ledger lacks the sealer folder, so it is
    // applied; the snapshot has no canonical marker, so the rewrite runs.
    const db = (await openDualScopeDbAtPath('project', dbPath)).db.$client as DatabaseSync;
    expect(readSyncFlags(db)).toMatchObject({ 'sync.capture': true, 'sync.seal': true });
    expect(meta(db, 'renamed_from:tasks_tasks:T9')).toBe('{"uid":"u9"}');
    expect(createdAt(db, 'T1')).toBe('2026-09-14T19:56:01.000Z');
    expect(meta(db, TIMESTAMP_CANON_MARKER)).toBeDefined();
    expect([...appliedSyncSchemaHashes(db).keys()]).toContain(SEALER_FOLDER);
    for (const t of SEALER_TABLES)
      expect({ t, present: hasTable(db, t) }).toEqual({ t, present: true });

    // And the sealer seals the next write.
    framed(db, () => addTask(db, 'T2'));
    expect(seal(db)).toMatchObject({ txns: 1, refused: null, pending: [] });
  });

  it('a snapshot without any sync schema keeps this machine’s flags; the schema applies on open', async () => {
    const pusherPath = join(dir, 'plain', '.cleo', 'cleo.db');
    mkdirSync(join(pusherPath, '..'), { recursive: true });
    const plain = (await openDualScopeDbAtPath('project', pusherPath)).db.$client as DatabaseSync;
    expect(hasTable(plain, '_sync_meta')).toBe(false);
    _resetDualScopeDbCache();
    const staged = join(dir, 'staged.db');
    const p = new DatabaseSync(pusherPath);
    p.exec(`VACUUM INTO '${staged}'`);
    p.close();

    await store();
    _resetDualScopeDbCache();
    carryMachineState(staged, dbPath, 'project', { snapshotRoot: null });
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
    copyFileSync(staged, dbPath);

    const db = (await openDualScopeDbAtPath('project', dbPath)).db.$client as DatabaseSync;
    expect(readSyncFlags(db)).toMatchObject({ 'sync.capture': true, 'sync.seal': true });
    for (const t of SEALER_TABLES)
      expect({ t, present: hasTable(db, t) }).toEqual({ t, present: true });
    framed(db, () => addTask(db, 'T3'));
    expect(seal(db)).toMatchObject({ txns: 1, refused: null, pending: [] });
  });
});
