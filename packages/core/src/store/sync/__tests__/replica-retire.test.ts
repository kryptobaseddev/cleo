/**
 * A store that takes a new replica id and retires the old one (journal spec
 * §1.5 "Retirement" and N7; T13278, T13337, T16418).
 *
 * Real replicas: A authors through the real capture triggers, sealer,
 * segment builder, signatures and push; it goes offline, its store moves, and
 * its successor sends what the old id never did, as it was written, and
 * retires the old id. B, another replica, pulls the same fake stream. A late
 * segment of the retired replica lands after the retire and applies as history.
 *
 * @task T13278
 * @task T12763
 * @task T16418
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import { LedgerOp, type LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateEd25519 } from '../../../cloud/crypto.js';
import { serverRetirementsFor } from '../../../cloud/nexus-vault.js';
import { remintAuthority } from '../../display-id-alias.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import {
  ROW_IDENTITY_META_TABLE,
  ROW_IDENTITY_RECIPE,
  ROW_IDENTITY_RECIPE_KEY,
} from '../../row-identity.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import { completeGenesis, cutGenesis } from '../genesis.js';
import { accountRebaseRows, holdOp, listHeldOps } from '../held.js';
import { encodeHlc } from '../hlc.js';
import {
  type PulledStreamSegment,
  type PullStreamOptions,
  pullStream,
  readStreamCursor,
  type StreamCursor,
} from '../pull.js';
import { pushStream } from '../push.js';
import { settleRetireDue } from '../rebind.js';
import { decideReconcileField } from '../reconcile.js';
import { reconcileCopy } from '../reconcile-copy.js';
import {
  activeReplica,
  ensureProjectReplica,
  listReplicas,
  RETIRE_DUE_KEY,
  rebindReplica,
  storeHwm,
} from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import {
  confirmRetirements,
  liveReplicaHorizon,
  retiredReplicas,
  withRetirements,
} from '../retire.js';
import { readRowMetaFull } from '../row-meta.js';
import { putSyncMeta } from '../schema.js';
import { sealPending } from '../sealer.js';
import { withTriggersSuspended } from '../trigger-classes.js';
import { firstBadTxnSignature, signTxn } from '../txn-signing.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const PROJECT_ID = '0192ffff-7f00-7000-8000-00000000000f';
const STREAM = `project:${PROJECT_ID}`;
const DEV_A = 'dev-a';
const DEV_B = 'dev-b';
const RETIRED_AT = '2026-10-09T12:00:00.000Z';
const KEY_A = generateEd25519();
let clock = Date.now();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-replica-retire-'));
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
  readonly path: string;
  readonly device: string;
  readonly registry: ReplicaRegistry;
}

async function open(name: string, device: string): Promise<Replica> {
  mkdirSync(join(dir, name, '.cleo'), { recursive: true });
  const path = join(dir, name, '.cleo', 'cleo.db');
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', path));
  db.prepare(
    `INSERT INTO ${ROW_IDENTITY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(ROW_IDENTITY_RECIPE_KEY, ROW_IDENTITY_RECIPE);
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const) {
    setSyncFlag(db, flag, true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  }
  const registry = new ReplicaRegistry(join(dir, `registry-${name}.json`), device);
  ensureProjectReplica(db, { dbPath: path, mode: 'test', registry });
  return { db, path, device, registry };
}

/** A, past its genesis on the stream: it pushes, and keeps undo. */
async function author(name = 'a'): Promise<Replica> {
  const a = await open(name, DEV_A);
  expect(
    cutGenesis(a.db, {
      scope: 'project',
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
  return a;
}

const replicaOf = (r: Replica): string => activeReplica(r.db, 'project')?.replicaId ?? '';

function write(db: DatabaseSync, sql: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', null);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

const addTask = (id: string) =>
  `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`;

const n = (db: DatabaseSync, sql: string, ...args: string[]): number =>
  Number((db.prepare(sql).get(...args) as { n: number }).n);

/** The fake stream: segments in seq order; uploads append, pulls page after the cursor. */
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

const START: StreamCursor = { after: 0, knowsAllReplicas: true, replicas: {} };

async function push(a: Replica, stream: Stream, fail = false) {
  const replica = replicaOf(a);
  return pushStream(a.db, {
    scope: 'project',
    stream: STREAM,
    replica,
    project: null,
    sealer: (_seq, plaintext) => Buffer.from(plaintext),
    signTxn: (s, txn) => signTxn(KEY_A, s, txn),
    upload: async (seg) => {
      if (fail) throw new Error('offline');
      return {
        seq: stream.append(seg.sealed, seg.replicaSeq, replica, a.device),
        duplicate: false,
      };
    },
    serverOffsetMs: 0,
    serverLastReplicaSeq: null,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
}

function pullOpts(r: Replica, stream: Stream, extra: Partial<PullStreamOptions> = {}) {
  const replica = replicaOf(r);
  return {
    scope: 'project' as const,
    stream: STREAM,
    replica,
    pull: stream.pull,
    verify: (deviceId: string, txns: readonly LedgerTxn[]) =>
      deviceId === DEV_A ? firstBadTxnSignature(KEY_A.publicKey, STREAM, txns) : 0,
    initialCursor: START,
    now: () => ++clock,
    env: {},
    seal: () => {
      sealPending(r.db, {
        scope: 'project',
        replica,
        now: () => ++clock,
        env: {},
        allowUnreleased: true,
      });
    },
    ...extra,
  };
}

const decode = (plaintext: Uint8Array): LedgerTxn[] =>
  JSON.parse(inflateRawSync(plaintext).toString('utf8')) as LedgerTxn[];

const title = (db: DatabaseSync, id: string) =>
  (
    db.prepare('SELECT title FROM tasks_tasks WHERE id = ?').get(id) as
      | { title: string }
      | undefined
  )?.title;

/**
 * A's store moves: it takes a new replica id, queues the retire of the old one
 * as the open pass does, and compares itself with the stream before it pushes.
 */
async function moveStore(a: Replica, stream: Stream) {
  const hwm = storeHwm(a.db, replicaOf(a));
  const { previousReplicaId: from, replicaId: to } = rebindReplica(
    a.db,
    { dbPath: a.path, scope: 'project', mode: 'test', registry: a.registry },
    'device-reenrolled',
  );
  const at = new Date(++clock).toISOString();
  const due = { from, to, scope: 'project', reasons: ['file-identity'], hwm, at };
  putSyncMeta(a.db, RETIRE_DUE_KEY, JSON.stringify(due), at);
  const pending = settleRetireDue(a.db, { now: () => new Date(++clock) });
  expect(pending).toMatchObject({ stream: STREAM, from, to });
  const scratch = join(dir, `scratch-${to}`);
  mkdirSync(scratch, { recursive: true });
  const merged = getDualScopeNativeDb(
    await openDualScopeDbAtPath('project', join(scratch, 'cleo.db'), undefined, {
      dedicated: true,
      syncMode: 'off',
    }),
  );
  setSyncFlag(merged, 'sync.pull', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  const pulled = await pullStream(merged, {
    scope: 'project',
    stream: STREAM,
    replica: randomUUID(),
    pull: stream.pull,
    verify: () => null,
    initialCursor: START,
    now: () => ++clock,
    env: {},
    seal: () => {},
  });
  expect(pulled.refused).toBeNull();
  const report = reconcileCopy(a.db, merged, {
    scope: 'project',
    stream: STREAM,
    mergedCursor: readStreamCursor(merged, STREAM) ?? START,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
  expect(report).not.toBeNull();
  return { from, to, pending, report };
}

/**
 * A replica that pushed T1, went offline, wrote more and failed to push twice
 * (two unsent segments). B has T1.
 */
async function offlineWork() {
  const a = await author();
  const b = await open('b', DEV_B);
  const stream = fakeStream();
  write(a.db, addTask('T1'));
  expect((await push(a, stream)).pushed).toBe(1);
  await pullStream(b.db, pullOpts(b, stream));
  await pullStream(a.db, pullOpts(a, stream)); // own echo: sequenced
  const old = replicaOf(a);
  // Offline: two segments built, neither reaches the server.
  write(a.db, "UPDATE tasks_tasks SET title = 'offline title', priority = 'high' WHERE id = 'T1'");
  write(a.db, addTask('T2'));
  await expect(push(a, stream, true)).rejects.toThrow('offline');
  write(a.db, "UPDATE tasks_tasks SET title = 'late title' WHERE id = 'T1'");
  await expect(push(a, stream, true)).rejects.toThrow('offline');
  // The first unsent segment lands on the stream late, after the retire: its
  // title is older than the one the successor sends.
  const late = a.db
    .prepare(
      "SELECT sealed, replica_seq AS rs FROM _sync_segment WHERE replica_id = ? AND state = 'sealed' ORDER BY replica_seq LIMIT 1",
    )
    .get(old) as { sealed: Uint8Array; rs: number };
  // A capture never sealed, too.
  a.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(a.db, 'write', null);
  a.db.exec("UPDATE tasks_tasks SET status = 'active' WHERE id = 'T2'");
  finishCaptureFrame(a.db, frame);
  a.db.exec('COMMIT');
  return { a, b, stream, old, late };
}

/** As a rebase leaves T2's insert when it cannot replay it: rewound and held, with the link it kept. */
function holdT2(a: Replica): void {
  const { txn, idx, body } = a.db
    .prepare(
      "SELECT txn, idx, body FROM _sync_op WHERE json_extract(body, '$.u') = 'uid-T2' AND json_extract(body, '$.o') = 'I'",
    )
    .get() as { txn: string; idx: number; body: string };
  a.db.exec('BEGIN IMMEDIATE');
  withTriggersSuspended(a.db, ['capture', 'guard', 'side-effect'], 'rewind', () => {
    const afterMeta = readRowMetaFull(a.db, 'tasks_tasks', 'uid-T2') ?? null;
    a.db.exec("DELETE FROM tasks_tasks WHERE id = 'T2'");
    accountRebaseRows(a.db, 'tasks_tasks', -1);
    holdOp(a.db, {
      txn,
      idx,
      op: LedgerOp.parse(JSON.parse(body)),
      exists: false,
      reason: 'refused',
      afterMeta,
      kept: {
        local: null,
        descendants: {
          rows: [
            {
              table: 'tasks_external_task_links',
              values: {
                id: 'L1',
                task_id: 'T2',
                provider_id: 'gh',
                external_id: '42',
                link_type: 'manual',
              },
            },
          ],
          cleared: [],
        },
      },
      nowIso: new Date(++clock).toISOString(),
    });
  });
  a.db.exec('COMMIT');
}

describe('a store that moved sends its work under the new id and retires the old one (T13278, T16418)', () => {
  it('B applies what the successor sends, and a late segment of the old id as history', async () => {
    const { a, b, stream, old, late } = await offlineWork();

    const undo = () => n(a.db, 'SELECT count(*) AS n FROM _sync_undo');
    const undoBefore = undo();
    expect(undoBefore).toBeGreaterThan(0);
    const { to: successor, pending, report } = await moveStore(a, stream);
    expect(successor).not.toBe(old);
    // The old replica is retired, its successor named.
    expect(listReplicas(a.db).find((x) => x.replicaId === old)).toMatchObject({
      successor,
    });
    const lastReplicaSeq = pending?.lastReplicaSeq as number;
    expect(lastReplicaSeq).toBeGreaterThanOrEqual(late.rs);
    // The old segments never go out; what they carried does, with its undo.
    expect(
      n(
        a.db,
        "SELECT count(*) AS n FROM _sync_segment WHERE replica_id = ? AND state = 'inherited'",
        old,
      ),
    ).toBe(2);
    expect(n(a.db, "SELECT count(*) AS n FROM _sync_capture WHERE state = 'inherited'")).toBe(0);
    expect(undo()).toBe(undoBefore);
    // The capture was never sealed: the next seal dates and sends it under the new id.
    expect(report).toMatchObject({ resent: 3, pinned: 0, frame: { frame: null } });

    // Push under the successor: the old changes as they were written, and the retire.
    const before = stream.segments.length;
    const pushed = await push(a, stream);
    expect(pushed.refused).toBeNull();
    const sent = stream.segments.slice(before);
    expect(sent.every((s) => s.replicaId === successor)).toBe(true);
    const txns = sent.flatMap((s) => decode(s.plaintext));
    expect(txns.every((t) => t.txn.startsWith(`${successor}:`))).toBe(true);
    expect(txns.find((t) => t.kind === 'retire')).toMatchObject({
      via: 'rebind',
      ops: [],
      retire: { replica: old, successor, lastReplicaSeq },
    });
    const work = txns.filter((t) => t.kind !== 'retire');
    expect(
      work.map((t) => [t.kind, ...t.ops.map((o) => [o.o, o.u, Object.keys(o.a ?? {}).sort()])]),
    ).toEqual([
      ['write', ['U', 'uid-T1', ['priority', 'title']]],
      ['write', ['I', 'uid-T2', expect.arrayContaining(['title', 'status'])]],
      ['write', ['U', 'uid-T1', ['title']]],
      // The status group travels whole.
      ['write', ['U', 'uid-T2', ['cancellation_reason', 'cancelled_at', 'completed_at', 'status']]],
    ]);
    // A late segment of the retired replica lands after the retire.
    stream.append(late.sealed, late.rs, old, DEV_A);

    // The server confirmed the retirement (T13366): on a project stream B reads
    // it from E15's listing, every page (T13391).
    const e15 = `/v1/projects/${PROJECT_ID}/replicas`;
    const row = (replicaId: string, retiredAt: string | null, succ: string | null) => ({
      projectId: PROJECT_ID,
      replicaId,
      deviceId: DEV_A,
      deviceName: 'A',
      lastSyncAt: null,
      presence: null,
      presenceAt: null,
      retiredAt,
      successor: succ,
    });
    const pages: Record<string, unknown> = {
      first: { replicas: [row(successor, null, null)], nextCursor: 'p2' },
      p2: { replicas: [row(old, RETIRED_AT, successor)], nextCursor: null },
    };
    const listing = {
      find: async <T>(
        path: string,
        schema: { safeParse(v: unknown): { success: boolean; data?: T } },
      ): Promise<T | null> => {
        expect(path.startsWith(`${e15}?`)).toBe(true);
        const cursor = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('cursor');
        const parsed = schema.safeParse(pages[cursor ?? 'first']);
        if (!parsed.success || parsed.data === undefined)
          throw new Error('E15 page does not parse');
        return parsed.data;
      },
    };
    const serverRetirements = await serverRetirementsFor(listing, 'project', PROJECT_ID);
    expect(serverRetirements).toEqual([{ replicaId: old, successor, retiredAt: RETIRED_AT }]);
    const atB = await pullStream(b.db, pullOpts(b, stream, { serverRetirements }));
    expect(atB.refused).toBeNull();
    expect(retiredReplicas(b.db, STREAM).get(old)).toMatchObject({
      successor,
      lastReplicaSeq,
      seq: before + 1,
      confirmedAt: RETIRED_AT,
    });
    expect(title(b.db, 'T1')).toBe('late title');
    expect(title(b.db, 'T2')).toBe('title T2');
    // The late segment applied as history: no conflict against the same changes.
    expect(n(b.db, 'SELECT count(*) AS n FROM _sync_conflict')).toBe(0);

    // A's own retire is confirmed by the E31 answer (completeServerRebind, T13366).
    expect(
      confirmRetirements(a.db, STREAM, [{ replicaId: old, successor, retiredAt: RETIRED_AT }]),
    ).toBe(1);
    // A pulls its echo: the retire's seq is filled, its work is sequenced, its undo drained.
    await pullStream(a.db, pullOpts(a, stream));
    expect(retiredReplicas(a.db, STREAM).get(old)?.seq).toBe(before + 1);
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_undo')).toBe(0);
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_conflict')).toBe(0);
    expect(title(a.db, 'T1')).toBe('late title');
    // The ledger counts each live row once (T2's insert is counted by its seal),
    // once the apply frame's captures are sealed.
    sealPending(a.db, {
      scope: 'project',
      replica: successor,
      now: () => ++clock,
      env: {},
      allowUnreleased: true,
    });
    expect(n(a.db, "SELECT live AS n FROM _sync_ledger WHERE tbl = 'tasks_tasks'")).toBe(
      n(a.db, 'SELECT count(*) AS n FROM tasks_tasks'),
    );

    // The fold horizon and the remint authority leave the old id out.
    const retired = retiredReplicas(b.db, STREAM);
    const hOld = '0000000000001-0000-a';
    expect(liveReplicaHorizon({ [old]: hOld, [successor]: 'z', x: 'y' }, retired)).toBe('y');
    const retireHlc = retired.get(old)?.hlc ?? '';
    const members = withRetirements(
      [
        { id: old, joinedHlc: encodeHlc({ phys: 0, ctr: 0, replica: old }) },
        { id: successor, joinedHlc: encodeHlc({ phys: 0, ctr: 0, replica: successor }) },
      ],
      retired,
    );
    expect(members[0]?.retiredHlc).toBe(retireHlc);
    expect(
      remintAuthority({
        cloudSynced: false,
        origin: old,
        replicas: members,
        collisionHlc: retireHlc,
        atHlc: retireHlc,
      }).authority,
    ).toBe(successor);
  });

  it('a held insert is not sent as deleted when the store moves, so it still lands (T15709)', async () => {
    const a = await author();
    const b = await open('b', DEV_B);
    const stream = fakeStream();
    write(a.db, addTask('T1'));
    await push(a, stream);
    await pullStream(a.db, pullOpts(a, stream)); // own echo: sequenced
    const old = replicaOf(a);
    write(a.db, addTask('T2'));
    await expect(push(a, stream, true)).rejects.toThrow('offline');
    const late = a.db
      .prepare("SELECT sealed, replica_seq AS rs FROM _sync_segment WHERE state = 'sealed'")
      .get() as { sealed: Uint8Array; rs: number };
    holdT2(a);
    const { report } = await moveStore(a, stream);
    expect(report).toMatchObject({ resent: 1, frame: { deletes: 0 } });
    await push(a, stream);
    stream.append(late.sealed, late.rs, old, DEV_A);
    await pullStream(a.db, pullOpts(a, stream));
    await pullStream(b.db, pullOpts(b, stream));
    expect(title(b.db, 'T2')).toBe('title T2');
    expect(title(a.db, 'T2')).toBe('title T2');
  });

  it('a held insert it had sent is settled by the comparison: here when the stream has it, else still held (T16338)', async () => {
    const heldNow = (a: Replica) => ({
      meta: n(a.db, 'SELECT count(*) AS n FROM _sync_row_meta WHERE held = 1'),
      ledger: n(a.db, "SELECT held AS n FROM _sync_ledger WHERE tbl = 'tasks_tasks'"),
      holds: listHeldOps(a.db).map((x) => [x.uid, x.reason]),
      links: n(a.db, "SELECT count(*) AS n FROM tasks_external_task_links WHERE task_id = 'T2'"),
    });
    for (const onStream of [true, false]) {
      const a = await author(onStream ? 'a' : 'a-refused');
      const stream = fakeStream();
      write(a.db, addTask('T1'));
      await push(a, stream);
      await pullStream(a.db, pullOpts(a, stream));
      write(a.db, addTask('T2'));
      expect((await push(a, stream)).pushed).toBe(1);
      // The merged state then does not know the row, as when the stream refused it.
      if (!onStream) stream.segments.pop();
      holdT2(a);
      await moveStore(a, stream);
      expect(title(a.db, 'T2')).toBe(onStream ? 'title T2' : undefined);
      expect(heldNow(a)).toEqual(
        onStream
          ? { meta: 0, ledger: 0, holds: [], links: 1 }
          : { meta: 1, ledger: 1, holds: [['uid-T2', 'refused']], links: 0 },
      );
    }
  });

  it('a row whose unsent insert was sealed, removed before the store moved, is gone everywhere, also when that insert lands late (T15709)', async () => {
    const { a, b, stream, old, late } = await offlineWork();
    write(a.db, "DELETE FROM tasks_tasks WHERE id = 'T2'");
    await moveStore(a, stream);
    await push(a, stream);
    stream.append(late.sealed, late.rs, old, DEV_A); // carries T2's insert
    await pullStream(a.db, pullOpts(a, stream));
    await pullStream(b.db, pullOpts(b, stream));
    sealPending(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      now: () => ++clock,
      env: {},
      allowUnreleased: true,
    });
    for (const d of [a, b]) {
      expect(title(d.db, 'T1')).toBe('late title');
      expect(title(d.db, 'T2')).toBeUndefined();
    }
    const live =
      "SELECT count(*) AS n FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND deleted = 0";
    expect(n(a.db, live), 'a removed row keeps live bookkeeping').toBe(1);
    expect(n(a.db, "SELECT live AS n FROM _sync_ledger WHERE tbl = 'tasks_tasks'")).toBe(1);
  });

  it('an unconfirmed retire changes nothing: the late segment records its conflicts and the old id still counts (T13366)', async () => {
    const { a, b, stream, old, late } = await offlineWork();
    const { to: successor } = await moveStore(a, stream);
    await push(a, stream);
    stream.append(late.sealed, late.rs, old, DEV_A);

    // A signed retire, but no server record of it.
    const atB = await pullStream(b.db, pullOpts(b, stream));
    expect(atB.refused).toBeNull();
    expect(retiredReplicas(b.db, STREAM).has(old)).toBe(false);
    expect(retiredReplicas(b.db, STREAM, { includeUnconfirmed: true }).get(old)).toMatchObject({
      successor,
      confirmedAt: null,
    });
    // The values are the same either way; only the conflict records differ.
    expect(title(b.db, 'T1')).toBe('late title');
    expect(n(b.db, 'SELECT count(*) AS n FROM _sync_conflict')).toBeGreaterThan(0);
    // The fold horizon still waits for the old replica.
    const hOld = '0000000000001-0000-a';
    expect(
      liveReplicaHorizon({ [old]: hOld, [successor]: 'z' }, retiredReplicas(b.db, STREAM)),
    ).toBe(hOld);

    // A server record naming another successor confirms nothing; the right one does.
    expect(
      confirmRetirements(b.db, STREAM, [
        {
          replicaId: old,
          successor: '0192ffff-0000-7000-8000-0000000000ee',
          retiredAt: RETIRED_AT,
        },
        { replicaId: old, successor: null, retiredAt: RETIRED_AT },
      ]),
    ).toBe(0);
    expect(retiredReplicas(b.db, STREAM).has(old)).toBe(false);
    expect(
      confirmRetirements(b.db, STREAM, [{ replicaId: old, successor, retiredAt: RETIRED_AT }]),
    ).toBe(1);
    expect(retiredReplicas(b.db, STREAM).get(old)?.confirmedAt).toBe(RETIRED_AT);
    expect(
      liveReplicaHorizon({ [old]: hOld, [successor]: 'z' }, retiredReplicas(b.db, STREAM)),
    ).toBe('z');
  });
});

describe('seen-txn pruning never wedges a replica change (T13520)', () => {
  it("a lost-response retry, a move after an upload the server stored but the client never recorded, and a retired replica's late segment re-deliver no txn id", async () => {
    const a = await author();
    const b = await open('b', DEV_B);
    const stream = fakeStream();
    // The server's append is idempotent on (replica, replicaSeq): an identical
    // retry returns the original seq as a duplicate (cleo-nexus streams.ts).
    const send = (mode: 'ok' | 'lost' | 'offline') => {
      const replica = replicaOf(a);
      return pushStream(a.db, {
        scope: 'project',
        stream: STREAM,
        replica,
        project: null,
        sealer: (_seq, plaintext) => Buffer.from(plaintext),
        signTxn: (st, txn) => signTxn(KEY_A, st, txn),
        upload: async (seg) => {
          if (mode === 'offline') throw new Error('offline');
          const dup = stream.segments.find(
            (s) => s.replicaId === replica && s.replicaSeq === seg.replicaSeq,
          );
          if (dup) return { seq: dup.seq, duplicate: true };
          const seq = stream.append(seg.sealed, seg.replicaSeq, replica, a.device);
          if (mode === 'lost') throw new Error('response lost');
          return { seq, duplicate: false };
        },
        serverOffsetMs: 0,
        serverLastReplicaSeq: null,
        now: () => ++clock,
        env: {},
        allowUnreleased: true,
      });
    };
    const pullB = async () => {
      const r = await pullStream(b.db, pullOpts(b, stream, { pruneSeen: true }));
      expect(r.refused).toBeNull();
      return r;
    };
    const old = replicaOf(a);

    // Three txns of the old replica land; B prunes their seen rows below its floor.
    for (const id of ['T1', 'T2', 'T3']) {
      write(a.db, addTask(id));
      expect((await send('ok')).pushed).toBe(1);
    }
    await pullB();
    await pullStream(a.db, pullOpts(a, stream));
    const floor = () =>
      b.db
        .prepare('SELECT pruned_upto AS p FROM _sync_seen_floor WHERE stream = ? AND origin = ?')
        .get(STREAM, old) as { p: number };
    expect(floor().p).toBeGreaterThan(0);

    // (c) The server stores T4 but the answer is lost; the retry is a duplicate, stored once.
    write(a.db, addTask('T4'));
    await expect(send('lost')).rejects.toThrow('response lost');
    const stored = stream.segments.length;
    const retry = await send('ok');
    expect(retry.duplicates).toBe(1);
    expect(stream.segments.length).toBe(stored);
    await pullB();

    // (b) T5 lands on the server unrecorded; T6 never leaves (offline).
    write(a.db, addTask('T5'));
    await expect(send('lost')).rejects.toThrow('response lost');
    write(a.db, addTask('T6'));
    await expect(send('offline')).rejects.toThrow('offline');
    const late = a.db
      .prepare(
        "SELECT sealed, replica_seq AS rs FROM _sync_segment WHERE replica_id = ? AND state = 'sealed' ORDER BY replica_seq DESC LIMIT 1",
      )
      .get(old) as { sealed: Uint8Array; rs: number };
    const { from, report } = await moveStore(a, stream);
    expect(from).toBe(old);
    // The transaction the server holds is not sent again, only the one it never got.
    expect(report?.resent).toBe(1);
    const before = stream.segments.length;
    expect((await send('ok')).refused).toBeNull();
    expect(stream.segments.slice(before).every((s) => s.replicaId === replicaOf(a))).toBe(true);
    await pullB();

    // (a) The retired replica's unsent segment lands late, after the retire.
    stream.append(late.sealed, late.rs, old, DEV_A);
    await pullB();

    // No txn id was ever stored twice, so none could be re-delivered after pruning.
    const ids = stream.segments.flatMap((s) => decode(s.plaintext).map((t) => t.txn));
    expect(new Set(ids).size).toBe(ids.length);
    expect(n(b.db, 'SELECT count(*) AS n FROM _sync_inbox')).toBe(ids.length);
    for (const id of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) {
      expect(n(b.db, 'SELECT count(*) AS n FROM tasks_tasks WHERE id = ?', id)).toBe(1);
    }
  });
});

describe('the three-way reconcile rule (T12763, §1.5 N7)', () => {
  it('rule 1: a field an inherited change touched is emitted at tick(at_ms), whatever the HLCs', () => {
    expect(decideReconcileField({ touchedByInherited: true, localHlc: 'b', mergedHlc: 'a' })).toBe(
      'emit-tick',
    );
    expect(decideReconcileField({ touchedByInherited: true, localHlc: 'a', mergedHlc: 'b' })).toBe(
      'emit-tick',
    );
  });

  it('rule 2: an untouched field with a local HLC below the merged one (or none) adopts the merged value', () => {
    expect(decideReconcileField({ touchedByInherited: false, localHlc: 'a', mergedHlc: 'b' })).toBe(
      'adopt-merged',
    );
    expect(
      decideReconcileField({ touchedByInherited: false, localHlc: null, mergedHlc: 'b' }),
    ).toBe('adopt-merged');
  });

  it('rule 3: otherwise the local value is emitted with its HLC unchanged', () => {
    expect(decideReconcileField({ touchedByInherited: false, localHlc: 'b', mergedHlc: 'b' })).toBe(
      'emit-pinned',
    );
    expect(decideReconcileField({ touchedByInherited: false, localHlc: 'c', mergedHlc: 'b' })).toBe(
      'emit-pinned',
    );
  });
});
