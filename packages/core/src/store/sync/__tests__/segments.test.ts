/**
 * Persist before push: the segment outbox (T12343 O-1; journal spec §2.8).
 *
 * Real stores: local writes go through capture frames and the real sealer;
 * the segment sealer is a deterministic stand-in for the journal client's
 * `sealSegment` (the bytes persisted are whatever it returns).
 *
 * @task T12343
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import { AppendSegmentRequest } from '@cleocode/contracts/cloud';
import { LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEd25519 } from '../../../cloud/crypto.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import { ROW_IDENTITY_META_TABLE, ROW_IDENTITY_SYNCED_KEY } from '../../row-identity.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import { UNDO_ENABLED_KEY } from '../genesis.js';
import { storeHwm } from '../replica.js';
import { queueRetireTxn } from '../retire.js';
import { putSyncMeta } from '../schema.js';
import { LEGACY_GROUPS_KEY, sealPending } from '../sealer.js';
import {
  buildSegment,
  markSegmentPushed,
  type SegmentSealer,
  unpushedSegments,
} from '../segments.js';
import { unsequencedLocalTxns } from '../sequencing.js';
import { firstBadTxnSignature, signTxn, verifyTxnSignature } from '../txn-signing.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const REPLICA = '0192aaaa-7f00-7000-8000-00000000000a';
const STREAM = 'project:0192ffff-7f00-7000-8000-00000000000f';
const NOW = '2026-10-06T00:00:00.000Z';
const DEVICE = generateEd25519();
let clock = Date.now();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-segments-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  mkdirSync(join(dir, 'p', '.cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function store(): Promise<DatabaseSync> {
  const db = getDualScopeNativeDb(
    await openDualScopeDbAtPath('project', join(dir, 'p', '.cleo', 'cleo.db')),
  );
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  return db;
}

function write(db: DatabaseSync, sql: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', null);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
  const r = sealPending(db, {
    scope: 'project',
    replica: REPLICA,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
  expect(r.refused ?? null).toBeNull();
}

const addTask = (id: string, uid: string) =>
  `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', '${uid}', 'fp-${uid}')`;

/** A stand-in for the journal client's sealSegment: deterministic, and records what it saw. */
function recordingSealer(): { sealer: SegmentSealer; seen: Array<{ seq: number; plain: Buffer }> } {
  const seen: Array<{ seq: number; plain: Buffer }> = [];
  return {
    seen,
    sealer: (replicaSeq, plaintext) => {
      seen.push({ seq: replicaSeq, plain: Buffer.from(plaintext) });
      return Buffer.concat([Buffer.from(`sealed:${replicaSeq}:`), Buffer.from(plaintext)]);
    },
  };
}

const n = (db: DatabaseSync, sql: string, ...args: Array<string | number>): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

const build = (db: DatabaseSync, sealer: SegmentSealer, maxPlaintextBytes?: number) =>
  buildSegment(db, {
    stream: STREAM,
    replica: REPLICA,
    scope: 'project',
    project: '0192ffff-7f00-7000-8000-00000000000f',
    sealer,
    signTxn: (stream, txn) => signTxn(DEVICE, stream, txn),
    nowIso: NOW,
    ...(maxPlaintextBytes !== undefined ? { maxPlaintextBytes } : {}),
  });

describe('segment outbox: persist before push (§2.8)', () => {
  it('packs sealed transactions in order and persists the exact sealed bytes in one transaction', async () => {
    const db = await store();
    write(db, `${addTask('A', 'a')}; ${addTask('B', 'b')}`);
    write(db, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'a'");
    write(db, "DELETE FROM tasks_tasks WHERE uid = 'b'");
    const txns = (
      db.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq').all() as Array<{ txn: string }>
    ).map((t) => t.txn);
    const { sealer, seen } = recordingSealer();
    const seg = build(db, sealer);
    expect(seg).not.toBeNull();
    if (!seg) return;
    expect(seg.replicaSeq).toBe(0);
    expect(seg.txns).toEqual(txns);
    // The persisted bytes are exactly what the sealer returned, hashed.
    const row = db
      .prepare('SELECT sealed, segment_hash, state FROM _sync_segment WHERE replica_seq = 0')
      .get() as { sealed: Uint8Array; segment_hash: string; state: string };
    expect(Buffer.from(row.sealed)).toEqual(sealer(0, seen[0]?.plain ?? Buffer.alloc(0), seg.meta));
    expect(row.segment_hash).toBe(createHash('sha256').update(row.sealed).digest('hex'));
    expect(row.state).toBe('sealed');
    // The plaintext is deflate-raw canonical JSON of the wire transactions.
    const wire = JSON.parse(inflateRawSync(seen[0]?.plain ?? Buffer.alloc(0)).toString('utf8'));
    const parsed = wire.map((t: unknown) => LedgerTxn.parse(t));
    expect(parsed.map((t: LedgerTxn) => t.txn)).toEqual(txns);
    // Every packed transaction is signed by the device for this stream (§2.8).
    expect(firstBadTxnSignature(DEVICE.publicKey, STREAM, parsed)).toBeNull();
    // Every packed txn is segmented, mapped in order, and its rows are marked sent.
    expect(n(db, "SELECT count(*) AS n FROM _sync_txn WHERE state = 'segmented'")).toBe(3);
    expect(
      (
        db.prepare('SELECT txn FROM _sync_segment_txn ORDER BY idx').all() as Array<{ txn: string }>
      ).map((t) => t.txn),
    ).toEqual(txns);
    expect(
      n(db, "SELECT count(*) AS n FROM _sync_row_meta WHERE sent = 1 AND uid IN ('a', 'b')"),
    ).toBe(2);
    // uids are about to leave the device: the marker is written, once (§3.4).
    const marker = db
      .prepare(`SELECT value FROM ${ROW_IDENTITY_META_TABLE} WHERE key = ?`)
      .get(ROW_IDENTITY_SYNCED_KEY) as { value: string };
    expect(JSON.parse(marker.value)).toMatchObject({
      replicaId: REPLICA,
      stream: STREAM,
      reason: 'send',
    });
    // Nothing left to pack.
    expect(build(db, sealer)).toBeNull();
  });

  it('declares segment/v3 metadata the server accepts: counts, HLC range, deltas summing per txn', async () => {
    const db = await store();
    write(db, `${addTask('A', 'a')}; ${addTask('B', 'b')}`);
    write(db, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'a'");
    write(db, "DELETE FROM tasks_tasks WHERE uid = 'b'");
    const seg = build(db, recordingSealer().sealer);
    if (!seg) throw new Error('no segment');
    expect(seg.meta).toMatchObject({
      schemaVersion: SYNC_SCHEMA_VERSION,
      opCount: 4,
      deltas: { tasks_tasks: { created: 2, deleted: 1 } },
      txnDeltas: [
        { txn: 0, deltas: { tasks_tasks: { created: 2, deleted: 0 } } },
        { txn: 1, deltas: {} },
        { txn: 2, deltas: { tasks_tasks: { created: 0, deleted: 1 } } },
      ],
    });
    expect(seg.meta.hlcMin <= seg.meta.hlcMax).toBe(true);
    // The server's own schema (txnDeltas index and sum, opCount) accepts it.
    expect(
      AppendSegmentRequest.safeParse({
        replicaId: REPLICA,
        deviceId: '0192dddd-7f00-4000-8000-00000000000d',
        segmentHash: seg.segmentHash,
        replicaSeq: seg.replicaSeq,
        signature: Buffer.from('sig').toString('base64'),
        ciphertext: seg.sealed.toString('base64'),
        ...seg.meta,
        txnDeltas: [...(seg.meta.txnDeltas ?? [])],
      }).success,
    ).toBe(true);
  });

  it('respects the plaintext budget, keeps a larger transaction whole, and counts replicaSeq gap-free', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    write(db, addTask('B', 'b'));
    write(db, `${addTask('C', 'c')}; ${addTask('D', 'd')}; ${addTask('E', 'e')}`);
    const { sealer } = recordingSealer();
    const sizes: number[] = [];
    for (let seg = build(db, sealer, 1); seg !== null; seg = build(db, sealer, 1)) {
      expect(seg.replicaSeq).toBe(sizes.length);
      sizes.push(seg.txns.length);
    }
    expect(sizes, 'one transaction per segment under a 1-byte budget').toEqual([1, 1, 1]);
    expect(n(db, 'SELECT count(*) AS n FROM _sync_segment_txn')).toBe(3);
  });

  it('a sealer that fails leaves nothing behind: no segment, txns still sealed, nothing sent', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    expect(() =>
      build(db, () => {
        throw new Error('no stream key');
      }),
    ).toThrow('no stream key');
    expect(db.isTransaction).toBe(false);
    expect(n(db, 'SELECT count(*) AS n FROM _sync_segment')).toBe(0);
    expect(n(db, "SELECT count(*) AS n FROM _sync_txn WHERE state = 'sealed'")).toBe(1);
    expect(n(db, 'SELECT count(*) AS n FROM _sync_row_meta WHERE sent = 1')).toBe(0);
    expect(
      n(
        db,
        `SELECT count(*) AS n FROM ${ROW_IDENTITY_META_TABLE} WHERE key = ?`,
        ROW_IDENTITY_SYNCED_KEY,
      ),
    ).toBe(0);
  });

  it('a resend reads back the same bytes; a stored segment leaves the unpushed list', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    write(db, addTask('B', 'b'));
    const { sealer } = recordingSealer();
    const first = build(db, sealer, 1);
    const second = build(db, sealer, 1);
    if (!first || !second) throw new Error('no segments');
    // A crash before the push: the outbox still holds the exact bytes, lowest first.
    const waiting = unpushedSegments(db, STREAM, REPLICA);
    expect(waiting.map((s) => s.replicaSeq)).toEqual([0, 1]);
    expect(waiting[0]?.sealed).toEqual(first.sealed);
    expect(waiting[0]?.segmentHash).toBe(first.segmentHash);
    expect(waiting[0]?.meta).toEqual(first.meta);
    markSegmentPushed(db, {
      stream: STREAM,
      replica: REPLICA,
      replicaSeq: 0,
      serverSeq: 41,
      nowIso: NOW,
    });
    expect(unpushedSegments(db, STREAM, REPLICA).map((s) => s.replicaSeq)).toEqual([1]);
    expect(
      db.prepare('SELECT state, server_seq FROM _sync_segment WHERE replica_seq = 0').get(),
    ).toEqual({ state: 'pushed', server_seq: 41 });
  });

  it('a segmented transaction stays unsequenced until its echo (§3.5)', async () => {
    const db = await store();
    db.prepare(
      "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', ?) ON CONFLICT (key) DO NOTHING",
    ).run(NOW);
    write(db, addTask('A', 'a'));
    build(db, recordingSealer().sealer);
    expect(unsequencedLocalTxns(db).map((t) => t.txn)).toEqual([
      (db.prepare('SELECT txn FROM _sync_txn').get() as { txn: string }).txn,
    ]);
  });
});

describe('transaction signatures (§2.8)', () => {
  it('a signature binds the transaction, its stream and the author device', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    const { sealer, seen } = recordingSealer();
    build(db, sealer);
    const [txn] = JSON.parse(
      inflateRawSync(seen[0]?.plain ?? Buffer.alloc(0)).toString('utf8'),
    ).map((t: unknown) => LedgerTxn.parse(t)) as LedgerTxn[];
    if (!txn) throw new Error('no txn');
    expect(verifyTxnSignature(DEVICE.publicKey, STREAM, txn)).toBe(true);
    // Another stream, another device, a changed op or an unsigned txn: refused.
    expect(verifyTxnSignature(DEVICE.publicKey, 'home:someone', txn)).toBe(false);
    expect(verifyTxnSignature(generateEd25519().publicKey, STREAM, txn)).toBe(false);
    const tampered = { ...txn, ops: txn.ops.map((o) => ({ ...o, h: o.h.replace(/^\d/, '9') })) };
    expect(verifyTxnSignature(DEVICE.publicKey, STREAM, tampered)).toBe(false);
    expect(verifyTxnSignature(DEVICE.publicKey, STREAM, { ...txn, sig: '' })).toBe(false);
    // A segment with one bad transaction is refused at its index.
    expect(firstBadTxnSignature(DEVICE.publicKey, STREAM, [txn, tampered])).toBe(1);
  });
});

describe('segment outbox: T13287 review fixes', () => {
  it('a pre-T13222 partial-group op is completed before packing, never segmented partial', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    write(db, "UPDATE tasks_tasks SET status = 'blocked' WHERE uid = 'a'");
    // Sealed by a pre-fix build: status only, and the T13233 pass not yet run.
    const row = db.prepare("SELECT txn, idx, body FROM _sync_op WHERE o = 'U'").get() as {
      txn: string;
      idx: number;
      body: string;
    };
    const op = JSON.parse(row.body) as { a: Record<string, unknown>; b: Record<string, unknown> };
    db.prepare('UPDATE _sync_op SET body = ? WHERE txn = ? AND idx = ?').run(
      JSON.stringify({ ...op, a: { status: op.a.status }, b: { status: op.b.status } }),
      row.txn,
      row.idx,
    );
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(LEGACY_GROUPS_KEY);
    // No seal runs in between: the segment build itself must complete it.
    const { sealer, seen } = recordingSealer();
    const seg = build(db, sealer);
    expect(seg?.txns).toContain(row.txn);
    const wire = (
      JSON.parse(inflateRawSync(seen[0]?.plain ?? Buffer.alloc(0)).toString('utf8')) as unknown[]
    ).map((t) => LedgerTxn.parse(t));
    const packed = wire.flatMap((t) => t.ops).find((o) => o.o === 'U');
    expect(Object.keys(packed?.o === 'U' ? (packed.a ?? {}) : {}).sort()).toEqual([
      'cancellation_reason',
      'cancelled_at',
      'completed_at',
      'status',
    ]);
    expect(db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(LEGACY_GROUPS_KEY)).toEqual(
      { value: '1' },
    );
  });

  it('replicaSeq continues past a persisted high-water mark once outbox rows are gone', async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    const { sealer } = recordingSealer();
    expect(build(db, sealer)?.replicaSeq).toBe(0);
    expect(storeHwm(db, REPLICA)).toEqual({ [STREAM]: 0 });
    // The outbox row is pruned (pushed and acknowledged): max(rows) alone would reuse 0.
    db.exec('DELETE FROM _sync_segment_txn');
    db.exec('DELETE FROM _sync_segment');
    write(db, addTask('B', 'b'));
    expect(build(db, sealer)?.replicaSeq).toBe(1);
    expect(storeHwm(db, REPLICA)).toEqual({ [STREAM]: 1 });
  });

  it.each([
    0, 1,
  ])('a retirement is sent in a form the server takes, with %i other transaction(s) (T16699)', async (others) => {
    const db = await store();
    const retire = { replica: 'old', successor: REPLICA, lastReplicaSeq: 3 };
    db.exec('BEGIN IMMEDIATE');
    queueRetireTxn(db, { scope: 'project', stream: STREAM, retire, nowMs: Date.now() });
    db.exec('COMMIT');
    if (others > 0) write(db, addTask('A', 'a'));
    const { sealer } = recordingSealer();
    const seg = build(db, sealer);
    if (!seg) throw new Error('nothing was packed');
    const taken = AppendSegmentRequest.safeParse({
      replicaId: REPLICA,
      deviceId: '0192dddd-7f00-4000-8000-00000000000d',
      segmentHash: seg.segmentHash,
      replicaSeq: seg.replicaSeq,
      signature: Buffer.from('sig').toString('base64'),
      ciphertext: seg.sealed.toString('base64'),
      ...seg.meta,
      txnDeltas: [...(seg.meta.txnDeltas ?? [])],
    });
    expect(taken.error?.issues ?? []).toEqual([]);
    expect(seg.txns).toHaveLength(1 + others);
  });

  describe('what an older release recorded of a table that stays here (T16694)', () => {
    /** Turn one sealed op into a save, as v2026.12.30 sealed it. */
    const asSave = (db: DatabaseSync, uid: string): void => {
      for (const table of ['_sync_op', '_sync_row_undo']) {
        db.prepare(`UPDATE ${table} SET tbl = 'tasks_saved_records' WHERE uid = ?`).run(uid);
      }
      db.prepare(
        "UPDATE _sync_op SET body = json_set(body, '$.t', 'tasks_saved_records', '$.a.title', 'PRIVATE') WHERE uid = ?",
      ).run(uid);
    };
    const captured = (db: DatabaseSync, rk: string): void => {
      db.prepare(
        "INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms) VALUES ('tasks_saved_records', 'I', ?, ?, ?, 0)",
      ).run(rk, `uid-${rk}`, JSON.stringify({ text: 'PRIVATE' }));
    };
    const left = (db: DatabaseSync): number =>
      ['_sync_capture', '_sync_op', '_sync_row_undo', '_sync_quarantine'].reduce(
        (sum, t) => sum + n(db, `SELECT count(*) AS n FROM ${t} WHERE tbl = 'tasks_saved_records'`),
        0,
      );
    /** The packed transactions' op uids; the server's own schema must take the segment. */
    const pack = (db: DatabaseSync): string[][] | null => {
      const { sealer, seen } = recordingSealer();
      const seg = build(db, sealer);
      if (!seg) return null;
      const taken = AppendSegmentRequest.safeParse({
        replicaId: REPLICA,
        deviceId: '0192dddd-7f00-4000-8000-00000000000d',
        segmentHash: seg.segmentHash,
        replicaSeq: seg.replicaSeq,
        signature: Buffer.from('sig').toString('base64'),
        ciphertext: seg.sealed.toString('base64'),
        ...seg.meta,
        txnDeltas: [...(seg.meta.txnDeltas ?? [])],
      });
      expect(taken.success).toBe(true);
      const wire = seen.flatMap(
        (x) => JSON.parse(inflateRawSync(x.plain).toString('utf8')) as unknown[],
      );
      expect(JSON.stringify(wire)).not.toContain('PRIVATE');
      return wire.map((t) => LedgerTxn.parse(t).ops.map((op) => op.u));
    };

    it('a save alone is not sent, and what follows it is', async () => {
      const db = await store();
      write(db, addTask('A', 'a'));
      asSave(db, 'a');
      expect(pack(db)).toBeNull();
      expect(left(db)).toBe(0);
      write(db, addTask('B', 'b'));
      asSave(db, 'b');
      write(db, addTask('C', 'c'));
      expect(pack(db)).toEqual([['c']]);
    });

    it('a transaction already packed is left as it is', async () => {
      const db = await store();
      write(db, addTask('A', 'a'));
      expect(pack(db)).toEqual([['a']]);
      asSave(db, 'a');
      write(db, addTask('B', 'b'));
      expect(pack(db)).toEqual([['b']]);
      expect(
        db.prepare("SELECT uid FROM _sync_op WHERE tbl = 'tasks_saved_records'").all(),
      ).toEqual([{ uid: 'a' }]);
      expect(
        db.prepare('SELECT state, op_count AS n FROM _sync_txn ORDER BY local_seq').all(),
      ).toEqual([
        { state: 'segmented', n: 1 },
        { state: 'segmented', n: 1 },
      ]);
    });

    it('a captured one is neither sealed nor set aside', async () => {
      const db = await store();
      captured(db, 's1');
      write(db, addTask('B', 'b'));
      expect(left(db)).toBe(0);
      expect(pack(db)).toEqual([['b']]);
    });

    it('the other ops of its transaction go out, each with its own row undo', async () => {
      const db = await store();
      // As on a store whose push is on.
      putSyncMeta(db, UNDO_ENABLED_KEY, '1', NOW);
      write(db, ['a', 'b', 'c', 'd', 'e'].map((u) => addTask(u.toUpperCase(), u)).join('; '));
      const undo = () => db.prepare('SELECT idx, uid FROM _sync_row_undo ORDER BY idx').all();
      expect(undo()).toHaveLength(5);
      for (const uid of ['a', 'c']) asSave(db, uid);
      expect(pack(db)).toEqual([['b', 'd', 'e']]);
      const want = ['b', 'd', 'e'].map((uid, idx) => ({ idx, uid }));
      expect(db.prepare('SELECT idx, uid FROM _sync_op ORDER BY idx').all()).toEqual(want);
      expect(undo()).toEqual(want);
      expect(db.prepare('SELECT op_count AS n FROM _sync_txn').all()).toEqual([{ n: 3 }]);
      expect(left(db)).toBe(0);
    });
  });

  it("packs only this replica's own sealed transactions", async () => {
    const db = await store();
    write(db, addTask('A', 'a'));
    write(db, addTask('B', 'b'));
    const [first, second] = (
      db.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq').all() as Array<{ txn: string }>
    ).map((t) => t.txn);
    db.prepare('UPDATE _sync_txn SET replica = ? WHERE txn = ?').run(
      '0192bbbb-7f00-7000-8000-00000000000b',
      first ?? '',
    );
    const seg = build(db, recordingSealer().sealer);
    expect(seg?.txns).toEqual([second]);
    expect(
      db.prepare('SELECT state FROM _sync_txn WHERE txn = ?').get(first ?? ''),
      "another replica's txn was segmented under this replica",
    ).toEqual({ state: 'sealed' });
  });
});
