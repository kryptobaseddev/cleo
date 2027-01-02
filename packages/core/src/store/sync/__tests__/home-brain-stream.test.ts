/**
 * The main brain stream end to end (T13370): two devices' GLOBAL stores on
 * the account's `home:<user>` stream. A cuts the stream's genesis, B joins
 * it; brain rows written on A reach B with the same uid and the same content
 * hash, and a concurrent edit to one observation resolves by the merge rules
 * to the same row on both.
 *
 * Every step runs the real code (capture triggers, sealer, segment builder,
 * txn signatures, push, pull, inbox, merge engine, applier) against global
 * stores; only the server is a fake stream that orders segments as they
 * arrive.
 *
 * @task T13370
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEd25519 } from '../../../cloud/crypto.js';
import { readStoreSyncStream } from '../../../cloud/nexus-cloud-status.js';
import { memoryEligibilityClause } from '../../../memory/eligibility.js';
import {
  memoryDecisionStore,
  memoryLessonReplace,
  memoryObserve,
} from '../../../memory/engine-compat.js';
import { fetchGlobalBrain, findGlobalBrain } from '../../../memory/global-brain.js';
import {
  repairObservationLinks,
  rollbackObservationSupersede,
} from '../../../memory/observation-supersede.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import {
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../capture.js';
import { listConflicts } from '../conflicts.js';
import { setSyncFlag, syncSetTables } from '../flags.js';
import { completeGenesis, cutGenesis, joinStream } from '../genesis.js';
import {
  type PulledStreamSegment,
  type PullStreamOptions,
  pullStream,
  type StreamCursor,
} from '../pull.js';
import { pushStream } from '../push.js';
import { activeReplica, ensureGlobalReplica } from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import { rowChash, sealPending } from '../sealer.js';
import { firstBadTxnSignature, signTxn } from '../txn-signing.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const STREAM = 'home:0192ffff-7f00-7000-8000-0000000013a2';
const KEYS = { 'dev-a': generateEd25519(), 'dev-b': generateEd25519() } as const;
type Device = keyof typeof KEYS;
let clock = Date.now();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-home-brain-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

interface Replica {
  readonly db: DatabaseSync;
  readonly device: Device;
}

const START: StreamCursor = { after: 0, knowsAllReplicas: true, replicas: {} };

/** A global store with capture, seal, push and pull on, bound to its own replica. */
async function open(name: string, device: Device): Promise<Replica> {
  mkdirSync(join(dir, name), { recursive: true });
  const path = join(dir, name, 'cleo.db');
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('global', path));
  setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_SCHEMA });
  for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const) {
    setSyncFlag(db, flag, true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  }
  const registry = new ReplicaRegistry(join(dir, `registry-${name}.json`), device);
  ensureGlobalReplica(db, { dbPath: path, mode: 'test', registry });
  return { db, device };
}

const replicaOf = (r: Replica): string => activeReplica(r.db, 'global')?.replicaId ?? '';

/** A cuts the home stream's genesis; B, an empty global store, joins it at the start. */
async function twoDevices(): Promise<{ a: Replica; b: Replica }> {
  const a = await open('a', 'dev-a');
  expect(
    cutGenesis(a.db, {
      scope: 'global',
      stream: STREAM,
      now: () => ++clock,
      env: {},
      allowUnreleased: true,
    }).refused,
  ).toBeNull();
  completeGenesis(a.db, {
    stream: STREAM,
    replica: replicaOf(a),
    replicaSeqFloor: null,
    nowIso: new Date(++clock).toISOString(),
  });
  const b = await open('b', 'dev-b');
  expect(
    joinStream(b.db, {
      scope: 'global',
      stream: STREAM,
      cursor: START,
      now: () => ++clock,
      allowUnreleased: true,
    }).refused,
  ).toBeNull();
  return { a, b };
}

/** One local write, in its own capture frame, as a command would make it. */
function write(db: DatabaseSync, sql: string, op?: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', op ? JSON.stringify({ op }) : null);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

/** The fake server: segments in arrival order; pulls page after the cursor. */
function fakeStream() {
  const segments: PulledStreamSegment[] = [];
  return {
    segments,
    append(plaintext: Uint8Array, replicaSeq: number, replicaId: string, deviceId: string): number {
      segments.push({
        seq: segments.length + 1,
        replicaId,
        replicaSeq,
        deviceId,
        plaintext,
        schemaVersion: SYNC_SCHEMA_VERSION,
      });
      return segments.length;
    },
    pull: async (cursor: StreamCursor) => {
      const page = segments.filter((s) => s.seq > cursor.after).slice(0, 2);
      const replicas = { ...cursor.replicas };
      for (const s of page) {
        replicas[s.replicaId] = { deviceId: s.deviceId, replicaSeq: s.replicaSeq };
      }
      return {
        segments: page,
        cursor: { after: page.at(-1)?.seq ?? cursor.after, knowsAllReplicas: true, replicas },
        head: segments.length,
      };
    },
  };
}
type Stream = ReturnType<typeof fakeStream>;

async function push(r: Replica, stream: Stream) {
  const replica = replicaOf(r);
  const out = await pushStream(r.db, {
    scope: 'global',
    stream: STREAM,
    replica,
    project: null,
    sealer: (_seq, plaintext) => Buffer.from(plaintext),
    signTxn: (s, txn) => signTxn(KEYS[r.device], s, txn),
    upload: async (seg) => ({
      seq: stream.append(seg.sealed, seg.replicaSeq, replica, r.device),
      duplicate: false,
    }),
    serverOffsetMs: 0,
    serverLastReplicaSeq: null,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
  expect(out.refused).toBeNull();
  return out;
}

async function pull(r: Replica, stream: Stream) {
  const replica = replicaOf(r);
  const opts: PullStreamOptions = {
    scope: 'global',
    stream: STREAM,
    replica,
    pull: stream.pull,
    verify: (deviceId: string, txns: readonly LedgerTxn[]) =>
      deviceId in KEYS ? firstBadTxnSignature(KEYS[deviceId as Device].publicKey, STREAM, txns) : 0,
    initialCursor: START,
    now: () => ++clock,
    env: {},
    seal: () => {
      sealPending(r.db, {
        scope: 'global',
        replica,
        now: () => ++clock,
        env: {},
        allowUnreleased: true,
      });
    },
  };
  const out = await pullStream(r.db, opts);
  expect(out.refused).toBeNull();
  return out;
}

/** The brain tables the main brain stream must carry (T13370 AC1). */
const BRAIN_TABLES = [
  'brain_observations',
  'brain_decisions',
  'brain_patterns',
  'brain_learnings',
  'brain_page_nodes',
  'brain_page_edges',
  'brain_sticky_notes',
] as const;

/** `uid -> wire-image hash` for every live row of a table, in uid order. */
function rowHashes(db: DatabaseSync, table: string): Array<[string, string | null]> {
  const def = captureTableDef(db, 'global', table);
  if (!def) throw new Error(`${table} is not captured in the global sync set`);
  return (
    db.prepare(`SELECT uid FROM "${table}" WHERE uid IS NOT NULL ORDER BY uid`).all() as Array<{
      uid: string;
    }>
  ).map((r) => [r.uid, rowChash(db, 'global', def, r.uid) ?? null]);
}

/** Per-table content checksum over the global sync set (tables with rows only). */
function contentChecksums(db: DatabaseSync): Record<string, string> {
  const out: Record<string, string> = {};
  for (const table of syncSetTables('global')) {
    if (!captureTableDef(db, 'global', table)) continue;
    const rows = rowHashes(db, table);
    if (rows.length === 0) continue;
    const h = createHash('sha256');
    for (const [uid, chash] of rows) h.update(`${uid}\0${chash ?? ''}\n`);
    out[table] = h.digest('hex');
  }
  return out;
}

/** One row in each main brain table, written on a device as a memory command would. */
function writeBrain(db: DatabaseSync): void {
  write(
    db,
    `INSERT INTO brain_observations (id, type, title, narrative, created_at, valid_at) VALUES
       ('O-home0001', 'discovery', 'home stream works', 'first', '2026-10-10T09:00:00.000Z', '2026-10-10 09:00:00');
     INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at, valid_at) VALUES
       ('D9001', 'architecture', 'Sync the main brain', 'two devices', 'high', '2026-10-10 09:01:00', '2026-10-10 09:01:00');
     INSERT INTO brain_patterns (id, type, pattern, context, extracted_at, valid_at) VALUES
       ('P-home0001', 'workflow', 'pull then push', 'sync', '2026-10-10 09:02:00', '2026-10-10 09:02:00');
     INSERT INTO brain_learnings (id, insight, source, confidence, created_at, valid_at) VALUES
       ('L-home0001', 'home streams carry the brain', 'session', 0.8, '2026-10-10 09:03:00', '2026-10-10 09:03:00');
     INSERT INTO brain_page_nodes (id, node_type, label, created_at, last_activity_at) VALUES
       ('observation:O-home0001', 'observation', 'home stream works', '2026-10-10 09:04:00', '2026-10-10 09:04:00');
     INSERT INTO brain_page_edges (from_id, to_id, edge_type, created_at) VALUES
       ('observation:O-home0001', 'decision:D9001', 'co_retrieved', '2026-10-10 09:05:00');
     INSERT INTO brain_sticky_notes (id, content, created_at) VALUES
       ('SN-901', 'carry this across', '2026-10-10 09:06:00');`,
  );
}

const observation = (db: DatabaseSync): Record<string, unknown> | undefined =>
  db
    .prepare('SELECT uid, title, narrative, type FROM brain_observations WHERE id = ?')
    .get('O-home0001') as Record<string, unknown> | undefined;

describe('the main brain stream (home:<user>) end to end (T13370)', () => {
  it('brain rows written on A reach B with the same uid and the same content hash', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    const pushed = await push(a, stream);
    expect(stream.segments.length).toBeGreaterThan(0);
    expect(pushed.refused).toBeNull();
    await pull(b, stream);
    for (const table of BRAIN_TABLES) {
      const atA = rowHashes(a.db, table);
      expect(atA.length, table).toBe(1);
      expect(atA[0]?.[1], `${table} content hash`).not.toBeNull();
      expect(rowHashes(b.db, table), table).toEqual(atA);
    }
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('an account task made on A reaches B, and a close there keeps an edit made on A (T16053)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const id = '0192ffff-7f00-7000-8000-000000016053';
    const task = (db: DatabaseSync) =>
      db
        .prepare('SELECT title, status, outcome, closed_at FROM account_tasks WHERE id = ?')
        .get(id);
    write(
      a.db,
      `INSERT INTO account_tasks (id, title, created_at, updated_at) VALUES
         ('${id}', 'Renew the domain', '2026-12-28T06:00:00.000Z', '2026-12-28T06:00:00.000Z')`,
    );
    await push(a, stream);
    await pull(b, stream);
    expect(rowHashes(b.db, 'account_tasks')).toEqual(rowHashes(a.db, 'account_tasks'));
    expect(task(b.db)).toMatchObject({ title: 'Renew the domain', status: 'pending' });

    write(
      a.db,
      `UPDATE account_tasks SET title = 'Renew both domains', updated_at = '2026-12-28T07:00:00.000Z'`,
    );
    write(
      b.db,
      `UPDATE account_tasks SET status = 'done', outcome = 'receipt', closed_at = '2026-12-28T07:01:00.000Z',
         updated_at = '2026-12-28T07:01:00.000Z'`,
    );
    await push(a, stream);
    await pull(b, stream);
    await push(b, stream);
    await pull(a, stream);
    const merged = {
      title: 'Renew both domains',
      status: 'done',
      outcome: 'receipt',
      closed_at: '2026-12-28T07:01:00.000Z',
    };
    expect(task(a.db)).toEqual(merged);
    expect(task(b.db)).toEqual(merged);
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('a closed account task stays closed until a reopen, and a close and a cancel agree (T16053)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const sync = async () => {
      await push(a, stream);
      await pull(b, stream);
      await push(b, stream);
      await pull(a, stream);
    };
    const both = (id: string) =>
      [a, b].map((r) => ({
        ...r.db
          .prepare('SELECT status, outcome, closed_at FROM account_tasks WHERE id = ?')
          .get(id),
      }));
    const set = (r: Replica, id: string, sql: string, op?: string) =>
      write(r.db, `UPDATE account_tasks SET ${sql} WHERE id = '${id}'`, op);
    const closed = (status: string, at: string) =>
      `status = '${status}', outcome = '${status}', closed_at = '${at}'`;
    const at = '2026-12-28T07:00:00.000Z';
    write(
      a.db,
      `INSERT INTO account_tasks (id, title, created_at, updated_at) VALUES
         ('t1', 'one', '${at}', '${at}'), ('t2', 'two', '${at}', '${at}')`,
    );
    await sync();

    // B finishes; A, which has not seen it, starts the same task later.
    set(b, 't1', closed('done', at));
    set(a, 't1', "status = 'active'");
    // Both close the other task, each its own way.
    set(b, 't2', closed('done', at));
    set(a, 't2', closed('cancelled', at));
    await sync();
    const done = { status: 'done', outcome: 'done', closed_at: at };
    expect(both('t1')).toEqual([done, done]);
    const [onA, onB] = both('t2');
    expect(onA).toEqual(onB);
    expect(onA.outcome).toBe(onA.status);

    set(a, 't1', "status = 'pending', outcome = NULL, closed_at = NULL", 'account-task.reopen');
    await sync();
    const open = { status: 'pending', outcome: null, closed_at: null };
    expect(both('t1')).toEqual([open, open]);
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('account tasks are in the home stream only: no project store has the table (T16053)', () => {
    expect(syncSetTables('global')).toContain('account_tasks');
    expect(syncSetTables('project')).not.toContain('account_tasks');
  });

  it('natural-key rows replay on B by derived uid: same counts and hashes through insert, update and delete (T12895)', async () => {
    const NATURAL = ['brain_page_edges', 'brain_memory_links', 'brain_sticky_tags'] as const;
    const counts = (db: DatabaseSync) => NATURAL.map((t) => rowHashes(db, t).length);
    const expectReplayed = () => {
      for (const t of NATURAL) expect(rowHashes(b.db, t), t).toEqual(rowHashes(a.db, t));
      expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
    };
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    write(
      a.db,
      `INSERT INTO brain_page_edges (from_id, to_id, edge_type, created_at) VALUES
         ('decision:D9001', 'observation:O-home0001', 'co_retrieved', '2026-10-10 09:07:00'),
         ('decision:D9001', 'symbol:src/a.ts#f', 'code_reference', '2026-10-10 09:07:01');
       INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type, created_at) VALUES
         ('observation', 'O-home0001', 'T1', 'produced_by', '2026-10-10 09:08:00'),
         ('decision', 'D9001', 'T2', 'produced_by', '2026-10-10 09:08:01');
       INSERT INTO brain_sticky_tags (sticky_id, tag) VALUES ('SN-901', 'sync');`,
    );
    await push(a, stream);
    await pull(b, stream);
    expect(counts(a.db)).toEqual([3, 2, 1]);
    expectReplayed();

    write(
      a.db,
      `UPDATE brain_page_edges SET weight = 0.4, reinforcement_count = 2,
         last_reinforced_at = '2026-10-10 10:00:00'
         WHERE from_id = 'observation:O-home0001' AND edge_type = 'co_retrieved';
       DELETE FROM brain_page_edges WHERE to_id = 'symbol:src/a.ts#f';
       DELETE FROM brain_memory_links WHERE memory_id = 'D9001';
       INSERT INTO brain_sticky_tags (sticky_id, tag) VALUES ('SN-901', 'brain');`,
    );
    await push(a, stream);
    await pull(b, stream);
    expect(counts(a.db)).toEqual([2, 1, 2]);
    expectReplayed();
    expect(
      b.db
        .prepare(
          "SELECT weight, reinforcement_count FROM brain_page_edges WHERE from_id = 'observation:O-home0001'",
        )
        .get(),
    ).toEqual({ weight: 0.4, reinforcement_count: 2 });
  });

  it("cloud status names the home stream from the store's own journal: cut, unsent ops, pushed and pulled positions", async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const status = (r: Replica, name: string) =>
      readStoreSyncStream(r.db, 'global', null, join(dir, name, 'cleo.db'));
    writeBrain(a.db);
    sealPending(a.db, {
      scope: 'global',
      replica: replicaOf(a),
      now: () => ++clock,
      env: {},
      allowUnreleased: true,
    });
    const before = await status(a, 'a');
    expect(before.stream).toBe(STREAM);
    expect(before.genesisCut).not.toBeNull();
    expect(before.genesisPending).toBe(false);
    // Seven inserts sealed, none sent yet.
    expect(before.unsentOps).toEqual({ known: true, value: BRAIN_TABLES.length });
    expect(before.lastPushedSeq.known).toBe(false);

    // A packed segment the server never stored is still unsent.
    await expect(
      pushStream(a.db, {
        scope: 'global',
        stream: STREAM,
        replica: replicaOf(a),
        project: null,
        sealer: (_seq, plaintext) => Buffer.from(plaintext),
        signTxn: (s, txn) => signTxn(KEYS[a.device], s, txn),
        upload: async () => {
          throw new Error('offline');
        },
        serverOffsetMs: 0,
        serverLastReplicaSeq: null,
        now: () => ++clock,
        env: {},
        allowUnreleased: true,
      }),
    ).rejects.toThrow('offline');
    expect((await status(a, 'a')).unsentOps).toEqual({ known: true, value: BRAIN_TABLES.length });

    await push(a, stream);
    const after = await status(a, 'a');
    expect(after.unsentOps).toEqual({ known: true, value: 0 });
    expect(after.lastPushedSeq).toEqual({ known: true, value: stream.segments.length });

    const joined = await status(b, 'b');
    expect(joined.stream).toBe(STREAM);
    expect(joined.genesisCut).not.toBeNull();
    expect(joined.lastPulledSeq).toEqual({ known: true, value: 0 });
    await pull(b, stream);
    expect((await status(b, 'b')).lastPulledSeq).toEqual({
      known: true,
      value: stream.segments.length,
    });
  });

  it('a global observation and decision written through memory observe / decision-store --scope global on A appear on B (T13720)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    // The CLI's global store is CLEO_HOME/cleo.db: point it at device A's store.
    vi.stubEnv('CLEO_HOME', join(dir, 'a'));
    const observed = await memoryObserve({
      text: 'the main brain carries this across devices',
      title: 'main brain observation',
      scope: 'global',
    });
    expect(observed.success).toBe(true);
    const decided = await memoryDecisionStore({
      decision: 'Keep user-wide knowledge in the main brain',
      rationale: 'it follows the user to every device',
      confirmationState: 'accepted',
      scope: 'global',
    });
    expect(decided.success).toBe(true);
    const obsId = (observed.data as { id: string }).id;
    const decId = (decided.data as { id: string }).id;

    await push(a, stream);
    await pull(b, stream);
    const row = (db: DatabaseSync, table: string, id: string) =>
      db.prepare(`SELECT uid, * FROM ${table} WHERE id = ?`).get(id) as
        | Record<string, unknown>
        | undefined;
    expect(row(b.db, 'brain_observations', obsId)).toMatchObject({
      title: 'main brain observation',
      narrative: 'the main brain carries this across devices',
    });
    expect(row(b.db, 'brain_observations', obsId)?.uid).toBe(
      row(a.db, 'brain_observations', obsId)?.uid,
    );
    expect(row(b.db, 'brain_decisions', decId)).toMatchObject({
      decision: 'Keep user-wide knowledge in the main brain',
      confirmation_state: 'accepted',
    });
    // One framed transaction per command, never an unframed (foreign) singleton.
    expect(a.db.prepare('SELECT count(*) AS n FROM _sync_txn WHERE unframed = 1').get()).toEqual({
      n: 0,
    });
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('a cited owner lesson on B points to the replacement published by A', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    vi.stubEnv('CLEO_HOME', join(dir, 'a'));
    const original = await memoryObserve(
      {
        title: 'Start workers immediately',
        type: 'lesson',
        scope: 'global',
        text: 'Use the default queue',
      },
      dir,
    );
    const id = (original.data as { id: string }).id;
    await push(a, stream);
    await pull(b, stream);
    const next = await memoryLessonReplace(
      {
        id,
        title: 'Check worker capacity first',
        text: 'Respect the shared resource budget',
        scope: 'global',
      },
      dir,
    );
    if (!next.data?.id) throw new Error('Expected an owner lesson replacement');
    await push(a, stream);
    await pull(b, stream);

    vi.stubEnv('CLEO_HOME', join(dir, 'b'));
    expect(await fetchGlobalBrain([id, next.data.id])).toMatchObject([
      {
        id,
        data: {
          title: 'Start workers immediately',
          invalidAt: expect.any(String),
          supersededBy: next.data.id,
        },
      },
      {
        id: next.data.id,
        data: { title: 'Check worker capacity first', invalidAt: null, supersededBy: null },
      },
    ]);
    expect(rowHashes(b.db, 'brain_observations')).toEqual(rowHashes(a.db, 'brain_observations'));
  });

  it('a supersede on A merged with a later restore on B leaves the pointer alone, and the row stays replaced on both (T14732)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, narrative, created_at, valid_at) VALUES
         ('O-home0002', 'discovery', 'home stream verified', 'second', '2026-10-10T10:00:00.000Z', '2026-10-10 10:00:00');
       UPDATE brain_observations SET invalid_at = '2026-10-11T09:00:00.000Z' WHERE id = 'O-home0001';`,
    );
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream); // own echo

    // Offline, concurrently: A replaces the quarantined row, B lifts the quarantine later.
    write(
      a.db,
      `UPDATE brain_observations SET superseded_by = 'O-home0002', invalid_at = '2026-10-12T09:00:00.000Z'
         WHERE id = 'O-home0001'`,
    );
    await push(a, stream);
    write(b.db, "UPDATE brain_observations SET invalid_at = NULL WHERE id = 'O-home0001'");
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);

    for (const [name, { db }] of Object.entries({ a, b })) {
      expect(
        db
          .prepare('SELECT superseded_by, invalid_at FROM brain_observations WHERE id = ?')
          .get('O-home0001'),
        name,
      ).toEqual({ superseded_by: 'O-home0002', invalid_at: null });
      vi.stubEnv('CLEO_HOME', join(dir, name));
      const find = async (includeHistory: boolean) => {
        const hits = await findGlobalBrain('stream', { tables: ['observations'], includeHistory });
        return hits.map((hit) => hit.id).sort();
      };
      expect(await find(false), name).toEqual(['O-home0002']);
      expect(await find(true), name).toEqual(['O-home0001', 'O-home0002']);
    }
  });

  it('a link to a missing row reaches B as null; a repair and its undo travel (T16390)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, created_at) VALUES
         ('O-home0002', 'discovery', 'home stream verified', '2026-10-10T10:00:00.000Z');
       UPDATE brain_observations SET superseded_by = 'O-gone' WHERE id = 'O-home0001';`,
    );
    const sync = async () => {
      await push(a, stream);
      await pull(b, stream);
      await pull(a, stream); // own echo
      expect(rowHashes(b.db, 'brain_observations')).toEqual(rowHashes(a.db, 'brain_observations'));
    };
    const links = (db: DatabaseSync) =>
      db
        .prepare("SELECT superseded_by, invalid_at FROM brain_observations WHERE id = 'O-home0001'")
        .get();
    /** Whether the eligibility rule shows the row, on A and on B. */
    const shown = () =>
      [a.db, b.db].map(
        (db) =>
          db
            .prepare(
              `SELECT 1 FROM brain_observations WHERE id = 'O-home0001'${memoryEligibilityClause('brain_observations')}`,
            )
            .get() !== undefined,
      );
    const asReceived = { superseded_by: null, invalid_at: null };
    await sync();
    // Known gap: a uid is all that travels, and the missing row has none.
    expect(links(b.db)).toEqual(asReceived);
    expect(shown()).toEqual([false, true]);

    vi.stubEnv('CLEO_HOME', join(dir, 'a'));
    for (const [choice, after] of [
      [{ id: 'O-home0001', choice: 'end' }, [false, false]],
      [{ id: 'O-home0001', choice: 'replace', successorId: 'O-home0002' }, [false, false]],
      [{ id: 'O-home0001', choice: 'restore' }, [true, true]],
    ] as const) {
      const { receipt } = await repairObservationLinks(dir, {
        store: 'global',
        choices: [choice],
        actor: 'tester',
      });
      await sync();
      expect(shown(), choice.choice).toEqual(after);
      const ended = choice.choice === 'restore' ? null : expect.any(String);
      expect(links(b.db), choice.choice).toMatchObject({ invalid_at: ended });

      await rollbackObservationSupersede(dir, receipt!);
      await sync();
      expect(links(a.db), choice.choice).toEqual({ superseded_by: 'O-gone', invalid_at: null });
      expect(links(b.db), choice.choice).toEqual(asReceived);
    }
  });

  it('a replaced row dated on both devices at once stays hidden on both, also when one deletes the successor (T16458)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, created_at, valid_at) VALUES
         ('O-home0002', 'discovery', 'home stream verified', '2026-10-10 10:00:00', '2026-10-10 10:00:00');
       UPDATE brain_observations SET superseded_by = 'O-home0002' WHERE id = 'O-home0001';`,
    );
    const sync = async () => {
      await push(a, stream);
      await push(b, stream);
      await pull(a, stream);
      await pull(b, stream);
    };
    /** The end date on A and B, and whether the eligibility rule shows the row there. */
    const states = () =>
      [a.db, b.db].map((db) => [
        db.prepare("SELECT invalid_at FROM brain_observations WHERE id = 'O-home0001'").get()
          ?.invalid_at,
        db
          .prepare(
            `SELECT 1 FROM brain_observations WHERE id = 'O-home0001'${memoryEligibilityClause('brain_observations')}`,
          )
          .get() !== undefined,
      ]);
    await sync();
    expect(states()).toEqual([
      [null, false],
      [null, false],
    ]);

    for (const name of ['a', 'b']) {
      vi.stubEnv('CLEO_HOME', join(dir, name));
      await repairObservationLinks(dir, { store: 'global', choices: 'end-date', actor: name });
    }
    await sync();
    const hidden = ['2026-10-10T10:00:00.000Z', false];
    expect(states()).toEqual([hidden, hidden]);
    for (const { db } of [a, b]) expect(listConflicts(db, { stream: STREAM })).toEqual([]);
    expect(rowHashes(b.db, 'brain_observations')).toEqual(rowHashes(a.db, 'brain_observations'));

    write(b.db, "DELETE FROM brain_observations WHERE id = 'O-home0002'");
    await sync();
    expect(
      a.db.prepare("SELECT 1 FROM brain_observations WHERE id = 'O-home0002'").get(),
    ).toBeUndefined();
    expect(states()).toEqual([hidden, hidden]);
  });

  it('brings no row back while received changes wait, unless confirmed (T16390)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    await push(a, stream);
    await pull(b, stream);
    // Set on B itself: a link to a missing row does not travel.
    write(b.db, "UPDATE brain_observations SET superseded_by = 'O-late' WHERE id = 'O-home0001'");
    const waiting = b.db
      .prepare(
        `UPDATE _sync_inbox SET status = 'pending'
          WHERE (stream, seq, txn_idx) = (SELECT stream, seq, txn_idx FROM _sync_inbox LIMIT 1)`,
      )
      .run().changes;
    expect(waiting).toBe(1);

    vi.stubEnv('CLEO_HOME', join(dir, 'b'));
    const restore = (confirmMissing: boolean) =>
      repairObservationLinks(dir, {
        store: 'global',
        choices: [{ id: 'O-home0001', choice: 'restore' }],
        actor: 'tester',
        confirmMissing,
      });
    await expect(restore(false)).rejects.toThrow(`${waiting} received sync change(s)`);
    const successor = () =>
      b.db.prepare("SELECT superseded_by FROM brain_observations WHERE id = 'O-home0001'").get()
        ?.superseded_by;
    expect(successor()).toBe('O-late');
    await restore(true);
    expect(successor()).toBeNull();
  });

  it('a concurrent edit to one observation resolves to the same row on both, with the same conflicts', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    writeBrain(a.db);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream); // own echo
    expect(observation(b.db)).toEqual(observation(a.db));

    // Offline, concurrently: A retitles it; B retitles it and rewrites the
    // narrative later (B's edit carries the later HLC).
    write(a.db, "UPDATE brain_observations SET title = 'title from A' WHERE id = 'O-home0001'");
    await push(a, stream);
    write(
      b.db,
      "UPDATE brain_observations SET title = 'title from B', narrative = 'from B' WHERE id = 'O-home0001'",
    );
    await push(b, stream); // B pushes without having pulled A's edit

    await pull(a, stream);
    await pull(b, stream);
    const atA = observation(a.db);
    expect(atA).toEqual(observation(b.db));
    // Per-field LWW by HLC: B wins both fields it touched.
    expect(atA).toMatchObject({ title: 'title from B', narrative: 'from B' });
    const keys = (db: DatabaseSync) =>
      listConflicts(db, { stream: STREAM })
        .map((c) => `${c.table}|${c.uid}|${[...c.columns].sort().join(',')}`)
        .sort();
    expect(keys(a.db).length).toBeGreaterThan(0);
    expect(keys(a.db)).toEqual(keys(b.db));
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });
});
