/**
 * Two-device end to end (T13371): two real replicas, A (which cut the
 * stream's genesis) and B (which joined it), edit the same task while
 * neither has seen the other's change. Both push, both pull, and both must
 * end with the same row, the same conflict records and the same content
 * checksums. A row changed behind the journal's back must then show up in
 * the checksums and in the repair diff.
 *
 * Every step runs the real code: capture triggers, sealer, segment builder,
 * txn signatures, push, pull, inbox, merge engine and applier. Only the
 * server is a fake stream that orders segments as they arrive.
 *
 * Merge rules this exercises (journal spec §3.2, merge/rules.ts):
 * - per-field LWW by HLC for title, priority and acceptance_json;
 * - the status group {status, completed_at, cancelled_at, cancellation_reason}
 *   moves as one unit from the winning op;
 * - `task.status.absorbing` (T12937): done and cancelled are both terminal,
 *   so between them it is plain LWW, never a refusal;
 * - pipeline_stage is coupled to the terminal status (T13243);
 * - a concurrent divergent edit records a conflict whichever side wins.
 *
 * @task T13371
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { CloudWarning } from '@cleocode/contracts';
import type { LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveKey, generateEd25519, hmacSha256, randomKey } from '../../../cloud/crypto.js';
import { pullDocBytes, pushDocBytes } from '../../../cloud/doc-bytes.js';
import { Http } from '../../../cloud/http.js';
import { Journal } from '../../../cloud/journal.js';
import { nexusCloudConflicts } from '../../../cloud/nexus-cloud-conflicts.js';
import {
  readCloudSyncStatus,
  readStoreSyncStream,
  W_SYNC_OLD_REOPENS,
  withServerFacts,
} from '../../../cloud/nexus-cloud-status.js';
import {
  prepareSecretOpens,
  prepareSecretSeals,
  secretValuesKey,
} from '../../../cloud/secret-seal.js';
import { DocsReadModel } from '../../../docs/docs-read-model.js';
import { updateDocBySlug } from '../../../docs/docs-update.js';
import { mergeDivergedDocs } from '../../../docs/merge-diverged.js';
import { projectDocUpdateThroughSections } from '../../../docs/section-write-path.js';
import { supersedeDoc } from '../../../docs/supersede.js';
import { createMigratedStore } from '../../__tests__/migrated-store.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../dual-scope-db.js';
import { exportPortableBundle } from '../../portable-bundle.js';
import { importPortableBundle } from '../../portable-bundle-import.js';
import {
  prepareRowIdentity,
  ROW_IDENTITY_META_TABLE,
  ROW_IDENTITY_RECIPE,
  ROW_IDENTITY_RECIPE_KEY,
} from '../../row-identity.js';
import { resolveConflictKeeping } from '../apply/resolve-conflict.js';
import { restoreMissingRows } from '../apply/restore-missing.js';
import {
  captureTableDef,
  dropCaptureTriggers,
  finishCaptureFrame,
  installCaptureTriggers,
  openCaptureFrame,
  setCaptureEnabled,
} from '../capture.js';
import { listConflicts } from '../conflicts.js';
import { setSyncFlag, syncSetTables } from '../flags.js';
import { completeGenesis, cutGenesis, cutGenesisWithSnapshot, joinStream } from '../genesis.js';
import { encodeHlc, parseHlc } from '../hlc.js';
import { inboxCounts } from '../inbox.js';
import { W_SYNC_OLD_REOPENS_UNREADABLE, waitingOldReopens } from '../old-reopens.js';
import {
  type PulledStreamSegment,
  type PullStreamOptions,
  pullStream,
  readStreamCursor,
  type StreamCursor,
} from '../pull.js';
import { pushStream } from '../push.js';
import { reconcileCopy } from '../reconcile-copy.js';
import { missingRows, planRepair, repairSuspectTables } from '../repair.js';
import {
  activeReplica,
  ensureProjectReplica,
  RECONCILE_DUE_KEY,
  rebindReplica,
  reconcileDue,
} from '../replica.js';
import { ReplicaRegistry } from '../replica-registry.js';
import { readRowMetaFull, restoreRowMeta } from '../row-meta.js';
import { rowChash, type SecretSeals, sealPending } from '../sealer.js';
import { buildSegment } from '../segments.js';
import { markSuspect } from '../structural.js';
import { firstBadTxnSignature, signTxn } from '../txn-signing.js';
import { describeUndoBudget } from '../undo-waiting.js';
import { countDeletes, unrecordedDeletes } from '../unrecorded-deletes.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const STREAM = 'project:0192ffff-7f00-7000-8000-0000000013a1';
const KEYS = { 'dev-a': generateEd25519(), 'dev-b': generateEd25519() } as const;
type Device = keyof typeof KEYS;
let clockOffsetMs = 0;
let clock = Date.now();
let dir: string;

/**
 * Single monotonic fixture clock anchored to live wall time (`Date.now() + clockOffsetMs`).
 * Every `now` callback and every `_sync_capture.at_ms` row written via {@link write}
 * draws from this clock so long suite durations (> 300 s) can never drift past
 * `MAX_DRIFT_MS` against SQLite's capture timestamps (T15857).
 */
function nextClock(): number {
  clock = Math.max(clock + 1, Date.now() + clockOffsetMs);
  return clock;
}

beforeEach(() => {
  clockOffsetMs = 0;
  clock = Date.now();
  dir = mkdtempSync(join(tmpdir(), 'cleo-two-device-'));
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

/** A store with capture, seal, push and pull on, bound to its own replica. */
async function open(name: string, device: Device): Promise<Replica> {
  const path = join(dir, name, '.cleo', 'cleo.db');
  if (!existsSync(path)) await createMigratedStore(path);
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
  return { db, device };
}

const replicaOf = (r: Replica): string => activeReplica(r.db, 'project')?.replicaId ?? '';

const openOptions = (r: Replica, name: string) => ({
  dbPath: join(dir, name, '.cleo', 'cleo.db'),
  scope: 'project' as const,
  mode: 'test' as const,
  registry: new ReplicaRegistry(join(dir, `registry-${name}.json`), r.device),
});

/** A cuts the stream's genesis; B, an empty store, joins it at the start. */
async function twoDevices(): Promise<{ a: Replica; b: Replica }> {
  const a = await open('a', 'dev-a');
  expect(
    cutGenesis(a.db, {
      scope: 'project',
      stream: STREAM,
      now: nextClock,
      env: {},
      allowUnreleased: true,
    }).refused,
  ).toBeNull();
  completeGenesis(a.db, {
    stream: STREAM,
    replica: replicaOf(a),
    replicaSeqFloor: null,
    nowIso: new Date(nextClock()).toISOString(),
  });
  const b = await open('b', 'dev-b');
  expect(
    joinStream(b.db, {
      scope: 'project',
      stream: STREAM,
      cursor: START,
      now: nextClock,
      allowUnreleased: true,
    }).refused,
  ).toBeNull();
  return { a, b };
}

/** One local write, in its own capture frame, as a command would make it. */
function write(db: DatabaseSync, sql: string, actor: string | null = null): void {
  db.exec('BEGIN IMMEDIATE');
  const beforeSeq = (
    db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM _sync_capture').get() as { m: number }
  ).m;
  const frame = openCaptureFrame(db, 'write', actor);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.prepare('UPDATE _sync_capture SET at_ms = ? WHERE seq > ?').run(nextClock(), beforeSeq);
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

async function push(r: Replica, stream: Stream, secrets?: SecretSeals) {
  const replica = replicaOf(r);
  const out = await pushStream(r.db, {
    scope: 'project',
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
    now: nextClock,
    env: {},
    allowUnreleased: true,
    ...(secrets ? { secrets } : {}),
  });
  expect(out.refused).toBeNull();
  return out;
}

async function pull(
  r: Replica,
  stream: Stream,
  openSecrets?: PullStreamOptions['openSecrets'],
  apply?: PullStreamOptions['apply'],
  over?: Partial<Pick<PullStreamOptions, 'now' | 'seal'>>,
) {
  const replica = replicaOf(r);
  const opts: PullStreamOptions = {
    scope: 'project',
    stream: STREAM,
    replica,
    pull: stream.pull,
    verify: (deviceId: string, txns: readonly LedgerTxn[]) =>
      deviceId in KEYS ? firstBadTxnSignature(KEYS[deviceId as Device].publicKey, STREAM, txns) : 0,
    initialCursor: START,
    now: nextClock,
    env: {},
    seal: () => {
      sealPending(r.db, {
        scope: 'project',
        replica,
        now: nextClock,
        env: {},
        allowUnreleased: true,
      });
    },
    ...(openSecrets ? { openSecrets } : {}),
    ...(apply ? { apply } : {}),
    ...over,
  };
  const out = await pullStream(r.db, opts);
  expect(out.refused).toBeNull();
  return out;
}

const TASK_COLUMNS =
  'title, status, priority, acceptance_json, pipeline_stage, completed_at, cancelled_at, cancellation_reason';

function task(db: DatabaseSync, id: string): Record<string, unknown> | undefined {
  return db.prepare(`SELECT ${TASK_COLUMNS} FROM tasks_tasks WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
}

/**
 * Per-table content checksum over the sync set: sha256 of every live row's
 * uid and wire-image hash ({@link rowChash}, the hash every replica computes
 * over identical bytes), in uid order. Tables with no rows are left out.
 */
function contentChecksums(db: DatabaseSync): Record<string, string> {
  const out: Record<string, string> = {};
  for (const table of syncSetTables('project')) {
    const def = captureTableDef(db, 'project', table);
    if (!def) continue;
    const uids = (
      db.prepare(`SELECT uid FROM "${table}" WHERE uid IS NOT NULL ORDER BY uid`).all() as Array<{
        uid: string;
      }>
    ).map((r) => r.uid);
    if (uids.length === 0) continue;
    const h = createHash('sha256');
    for (const uid of uids) h.update(`${uid}\0${rowChash(db, 'project', def, uid) ?? ''}\n`);
    out[table] = h.digest('hex');
  }
  return out;
}

/** Seal whatever the apply left captured, so the repair diff can run. */
function settle(r: Replica): void {
  const out = sealPending(r.db, {
    scope: 'project',
    replica: replicaOf(r),
    now: nextClock,
    env: {},
    allowUnreleased: true,
  });
  expect(out.refused).toBeNull();
}

/** The conflicts a replica recorded, as (table, uid, columns) keys, sorted. */
function conflictKeys(db: DatabaseSync): string[] {
  return listConflicts(db, { stream: STREAM })
    .map((c) => `${c.table}|${c.uid}|${[...c.columns].sort().join(',')}`)
    .sort();
}

/**
 * A pushes T1, B pulls it; then both go offline and edit T1 concurrently.
 * A completes it and retitles it; B cancels it, retitles it, raises its
 * priority and rewrites its acceptance. B's edits are sealed later, so they
 * carry the later HLCs.
 */
async function concurrentEdits() {
  const { a, b } = await twoDevices();
  const stream = fakeStream();
  write(
    a.db,
    `INSERT INTO tasks_tasks (id, title, type, status, priority, acceptance_json, uid, birth_fp)
     VALUES ('T1', 'shared task', 'task', 'pending', 'medium', '["ship it"]', 'uid-T1', 'fp-T1')`,
  );
  await push(a, stream);
  await pull(b, stream);
  await pull(a, stream); // own echo
  expect(task(b.db, 'T1')).toEqual(task(a.db, 'T1'));
  const base = task(a.db, 'T1');

  // Offline, concurrently: neither replica has seen the other's edit.
  const doneAt = new Date(nextClock()).toISOString();
  write(
    a.db,
    `UPDATE tasks_tasks SET status = 'done', completed_at = '${doneAt}', pipeline_stage = 'contribution',
       title = 'title from A', acceptance_json = '["ship it","A: tests green"]' WHERE id = 'T1'`,
  );
  await push(a, stream);
  const cancelAt = new Date(nextClock()).toISOString();
  write(
    b.db,
    `UPDATE tasks_tasks SET status = 'cancelled', cancelled_at = '${cancelAt}',
       cancellation_reason = 'superseded on B', pipeline_stage = 'cancelled',
       title = 'title from B', priority = 'high', acceptance_json = '["B: rescoped"]' WHERE id = 'T1'`,
  );
  await push(b, stream); // B pushes without having pulled A's edit

  await pull(a, stream);
  await pull(b, stream);
  return { a, b, stream, base, cancelAt };
}

describe('two devices editing one task converge (T13371)', () => {
  it('both replicas end with the same row, chosen by the merge rules', async () => {
    const { a, b, cancelAt } = await concurrentEdits();
    const atA = task(a.db, 'T1');
    const atB = task(b.db, 'T1');
    expect(atA).toEqual(atB);
    // B's edits carry the later HLCs: LWW gives B every field both touched;
    // the status group moves whole from B's op, and the stage follows it.
    expect(atA).toMatchObject({
      title: 'title from B',
      status: 'cancelled',
      cancelled_at: cancelAt,
      cancellation_reason: 'superseded on B',
      completed_at: null,
      pipeline_stage: 'cancelled',
      priority: 'high',
      acceptance_json: '["B: rescoped"]',
    });
  });

  it('both replicas record the same conflicts for the divergent fields, and none for priority', async () => {
    const { a, b } = await concurrentEdits();
    const keysA = conflictKeys(a.db);
    const keysB = conflictKeys(b.db);
    expect(keysA.length).toBeGreaterThan(0);
    expect(keysA).toEqual(keysB);
    const columns = new Set(
      [...listConflicts(a.db, { stream: STREAM }), ...listConflicts(b.db, { stream: STREAM })]
        .filter((c) => c.uid === 'uid-T1')
        .flatMap((c) => c.columns),
    );
    expect(columns.has('title')).toBe(true);
    expect(columns.has('status')).toBe(true);
    expect(columns.has('acceptance_json')).toBe(true);
    // Only B changed priority: no divergence, no conflict.
    expect(columns.has('priority')).toBe(false);
  });

  it('a pull that stages its segments and then fails on the apply does not report zero lag (T16195)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1', 'never applied', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`,
    );
    await push(a, stream);
    const status = async () => {
      const st = await readStoreSyncStream(b.db, 'project', STREAM, 'cleo.db');
      const facts = { streamId: STREAM, headSeq: stream.segments.length };
      return withServerFacts({ streams: [st], partial: true }, facts).streams[0];
    };
    // Staging inserts; the apply is what moves a transaction to another status.
    b.db.exec(
      `CREATE TEMP TRIGGER break_apply BEFORE UPDATE OF status ON main._sync_inbox
       BEGIN SELECT RAISE(ABORT, 'the apply broke'); END`,
    );
    await expect(pull(b, stream)).rejects.toThrow('the apply broke');
    b.db.exec('DROP TRIGGER temp.break_apply');
    const failed = await status();
    // The cursor stands at the head and nothing is unsent, yet nothing was applied.
    expect(failed?.lastPulledSeq).toEqual(failed?.serverHeadSeq);
    expect(failed?.unsentOps).toEqual({ known: true, value: 0 });
    expect(task(b.db, 'T1')).toBeUndefined();
    expect(failed?.incoming).toMatchObject({ waiting: 1, staged: 1 });
    expect(failed?.applyError?.message).toContain('the apply broke');
    expect(failed?.lag).toMatchObject({
      known: false,
      reason: expect.stringContaining('the apply broke'),
    });
    // The next pull applies it and clears the failure.
    await pull(b, stream);
    // Whatever B still had to send moves the head past its pull: pull that too.
    await push(b, stream);
    await pull(b, stream);
    const healed = await status();
    expect(healed?.incoming?.waiting).toBe(0);
    expect(healed?.applyError).toBeNull();
    expect(healed?.lag).toEqual({ known: true, value: { ops: 0, ms: 0 } });
  });

  it("both replicas' per-table content checksums match after convergence", async () => {
    const { a, b, stream } = await concurrentEdits();
    // Converged replicas have nothing left to send: no echo ping-pong.
    const sent = stream.segments.length;
    await push(a, stream);
    await push(b, stream);
    expect(stream.segments.length).toBe(sent);
    const sumA = contentChecksums(a.db);
    expect(sumA.tasks_tasks).toBeDefined();
    expect(contentChecksums(b.db)).toEqual(sumA);
    // Each replica's row meta agrees with its own rows: nothing for repair.
    for (const r of [a, b]) {
      settle(r);
      const plan = planRepair(r.db, 'project', 'tasks_tasks');
      expect(plan.skipped).toBeNull();
      expect(plan.inserts.length + plan.updates.length + plan.missing.length).toBe(0);
    }
  });

  it('a row changed behind the journal is caught by the checksums and the repair diff', async () => {
    const { a, b } = await concurrentEdits();
    settle(a);
    settle(b);
    // Corrupt B's copy with capture off, as a raw edit outside the chokepoint would.
    dropCaptureTriggers(b.db);
    b.db.prepare("UPDATE tasks_tasks SET title = 'silently corrupted' WHERE id = 'T1'").run();
    installCaptureTriggers(b.db, 'project');
    const sumA = contentChecksums(a.db);
    const sumB = contentChecksums(b.db);
    expect(sumB.tasks_tasks).not.toBe(sumA.tasks_tasks);
    const plan = planRepair(b.db, 'project', 'tasks_tasks');
    expect(plan.skipped).toBeNull();
    expect(plan.updates.map((u) => u.uid)).toContain('uid-T1');
    // A is untouched.
    const atA = planRepair(a.db, 'project', 'tasks_tasks');
    expect(atA.updates.length).toBe(0);
  });
});

describe('evidence dropped with a refused reopen can be brought back (T16357)', () => {
  const row = (r: Replica): unknown =>
    r.db
      .prepare("SELECT status, verification_json AS evidence FROM tasks_tasks WHERE id = 'T1'")
      .get();
  const record = (r: Replica, v: string): void =>
    write(r.db, `UPDATE tasks_tasks SET verification_json = '{"v":"${v}"}' WHERE id = 'T1'`);
  const complete = (r: Replica): void =>
    write(
      r.db,
      `UPDATE tasks_tasks SET status = 'done', completed_at = '${new Date(nextClock()).toISOString()}',
         pipeline_stage = 'contribution' WHERE id = 'T1'`,
    );
  const reopen = (r: Replica, op: string): void =>
    write(
      r.db,
      "UPDATE tasks_tasks SET status = 'pending', completed_at = NULL WHERE id = 'T1'",
      JSON.stringify({ op }),
    );

  it.each([
    ['the value the conflict kept, the inbox row gone', 'DELETE FROM _sync_inbox'],
    [
      'the inbox row, for a conflict of an older release',
      'UPDATE _sync_conflict SET incoming_json = NULL',
    ],
  ])('restore, --keep theirs, complete: from %s', async (_from, lose) => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1', 'shared task', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`,
    );
    record(a, 'first');
    complete(a);
    // An older release names this reopen tasks.update, which every device refuses.
    reopen(a, 'tasks.update');
    record(a, 'second');
    record(a, 'third');
    complete(a);
    await push(a, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) expect(row(r)).toEqual({ status: 'done', evidence: '{"v":"first"}' });
    const dropped = listConflicts(a.db, { stream: STREAM }).filter(
      (c) => c.rule === 'task.verification.frozen-on-done',
    );
    expect(dropped.map((c) => c.incoming)).toEqual([
      { verification_json: '{"v":"second"}' },
      { verification_json: '{"v":"third"}' },
    ]);
    a.db.exec(lose);
    const keepLast = () =>
      resolveConflictKeeping(
        a.db,
        'project',
        dropped.at(-1)?.id ?? 0,
        'theirs',
        new Date(nextClock()).toISOString(),
      );
    expect(keepLast, 'a done task keeps its evidence').toThrow(/frozen-on-done/);

    reopen(a, 'tasks.reopen');
    expect(keepLast().written).toEqual(['verification_json']);
    complete(a);
    await push(a, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) expect(row(r)).toEqual({ status: 'done', evidence: '{"v":"third"}' });
  });
});

describe('old-style reopens are listed before a drain refuses them (T16487)', () => {
  const task = `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
    VALUES ('T1', 'shared task', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`;
  const evidence = (v: string): string =>
    `UPDATE tasks_tasks SET verification_json = '{"v":"${v}"}' WHERE id = 'T1'`;
  const done =
    "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE id = 'T1'";
  /** Completed, reopened under `op`, evidence twice, completed again. */
  const history = (db: DatabaseSync, op: string): void => {
    write(db, task);
    write(db, evidence('first'));
    write(db, done);
    write(db, "UPDATE tasks_tasks SET status = 'pending' WHERE id = 'T1'", JSON.stringify({ op }));
    write(db, evidence('second'));
    write(db, evidence('third'));
    write(db, done);
  };
  const found = (source: 'received' | 'unsent') => [
    { taskId: 'T1', uid: 'uid-T1', source, reopens: 1, evidence: 2 },
  ];
  const statusWarnings = async (name: string): Promise<CloudWarning[]> => {
    const warnings: CloudWarning[] = [];
    await readCloudSyncStatus(join(dir, name), STREAM, warnings, join(dir, 'cleo'));
    return warnings.filter((w) => w.code === W_SYNC_OLD_REOPENS);
  };

  it('captured, packed and received ones, as many as the drain then refuses', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    history(a.db, 'tasks.update');
    expect(waitingOldReopens(a.db)).toEqual(found('unsent'));
    sealPending(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      now: nextClock,
      env: {},
      allowUnreleased: true,
    });
    expect(a.db.prepare('SELECT count(*) AS n FROM _sync_capture').get()).toEqual({ n: 0 });
    expect(waitingOldReopens(a.db)).toEqual(found('unsent'));
    const [warning] = await statusWarnings('a');
    expect(warning?.message).toMatch(
      /2 later evidence change\(s\).*Nothing is lost.*conflict record/,
    );
    expect(warning?.message).toContain('cleo cloud conflicts');

    await push(a, stream);
    expect(waitingOldReopens(a.db)).toEqual([]);
    await pull(b, stream);
    expect(waitingOldReopens(b.db)).toEqual([]);
    const refused = listConflicts(b.db, { stream: STREAM }).map((c) => c.rule);
    expect(refused.filter((r) => r === 'task.status.absorbing')).toHaveLength(1);
    expect(refused.filter((r) => r === 'task.verification.frozen-on-done')).toHaveLength(2);

    // The same transactions as they stood before the apply took them.
    b.db.exec("UPDATE _sync_inbox SET status = 'staged'");
    const { oldReopens } = await nexusCloudConflicts({ cwd: join(dir, 'b'), offline: true });
    expect(oldReopens).toEqual(found('received'));
    expect(await statusWarnings('b')).toHaveLength(1);
  });

  it('an unreadable waiting change hides neither the stream nor the conflicts', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    history(a.db, 'tasks.update');
    await push(a, stream);
    await pull(b, stream);
    const statusOf = async (warnings: CloudWarning[]) =>
      (await readCloudSyncStatus(join(dir, 'b'), STREAM, warnings, join(dir, 'cleo')))?.streams.map(
        (s) => s.scope,
      );

    // One waiting row of a newer format, without ops; the others refused by an older schema.
    b.db.exec("UPDATE _sync_inbox SET status = 'refused-schema'");
    b.db.exec(`INSERT INTO _sync_inbox (stream, seq, txn_idx, replica_id, replica_seq, device_id,
        schema_version, txn_json, hlc, status, staged_at)
      SELECT stream, seq + 1000, txn_idx, replica_id, replica_seq, device_id, schema_version + 1,
             '{"v":99,"changes":{"tasks_tasks":{"status":"pending"}}}', hlc, 'staged', staged_at
        FROM _sync_inbox ORDER BY seq, txn_idx LIMIT 1`);
    const read = await nexusCloudConflicts({ cwd: join(dir, 'b'), offline: true });
    expect(read.oldReopens).toEqual(found('received'));
    expect(read.conflicts).toHaveLength(3);
    const warned: CloudWarning[] = [];
    expect(await statusOf(warned)).toContain('project');
    expect(warned.map((w) => w.code)).toContain(W_SYNC_OLD_REOPENS);

    // The check itself fails: a packed change of this store is damaged.
    write(b.db, "UPDATE tasks_tasks SET title = 'renamed' WHERE id = 'T1'");
    sealPending(b.db, {
      scope: 'project',
      replica: replicaOf(b),
      now: nextClock,
      env: {},
      allowUnreleased: true,
    });
    const damaged = b.db
      .prepare(
        `UPDATE _sync_op SET body = 'x' WHERE tbl = 'tasks_tasks' AND o = 'U'
           AND txn IN (SELECT txn FROM _sync_txn WHERE state = 'sealed')`,
      )
      .run();
    expect(damaged.changes).toBe(1);
    const failed = await nexusCloudConflicts({ cwd: join(dir, 'b'), offline: true });
    expect(failed.conflicts).toHaveLength(3);
    expect(failed.oldReopens).toEqual([]);
    expect(failed.warnings.map((w) => w.code)).toEqual([W_SYNC_OLD_REOPENS_UNREADABLE]);
    const alsoWarned: CloudWarning[] = [];
    expect(await statusOf(alsoWarned)).toContain('project');
    expect(alsoWarned.map((w) => w.code)).toContain(W_SYNC_OLD_REOPENS_UNREADABLE);
  });

  it('a store without the segment tables is checked too', async () => {
    const { a } = await twoDevices();
    history(a.db, 'tasks.update');
    sealPending(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      now: nextClock,
      env: {},
      allowUnreleased: true,
    });
    a.db.exec('DROP TABLE _sync_segment_txn; DROP TABLE _sync_segment');
    expect(waitingOldReopens(a.db)).toEqual(found('unsent'));
  });

  it('a reopen under its own name is none', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    history(a.db, 'tasks.reopen');
    expect(waitingOldReopens(a.db)).toEqual([]);
    expect(await statusWarnings('a')).toEqual([]);
    await push(a, stream);
    await pull(b, stream);
    expect(listConflicts(b.db, { stream: STREAM })).toEqual([]);
    b.db.exec("UPDATE _sync_inbox SET status = 'staged'");
    expect(waitingOldReopens(b.db)).toEqual([]);
  });

  it('after a replica change, until the store has compared itself with the stream', async () => {
    const { a } = await twoDevices();
    history(a.db, 'tasks.update');
    sealPending(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      now: nextClock,
      env: {},
      allowUnreleased: true,
    });
    rebindReplica(a.db, openOptions(a, 'a'), 'device-reenrolled');
    expect(waitingOldReopens(a.db)).toEqual(found('unsent'));
    expect(await statusWarnings('a')).toHaveLength(1);
    // Nothing owed: what an older id left behind is no waiting change.
    a.db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(RECONCILE_DUE_KEY);
    expect(waitingOldReopens(a.db)).toEqual([]);
  });

  it('after a replica change, what a pushed segment carries does not wait', async () => {
    const { a } = await twoDevices();
    history(a.db, 'tasks.update');
    await push(a, fakeStream());
    write(a.db, "UPDATE tasks_tasks SET title = 'unsent' WHERE id = 'T1'");
    rebindReplica(a.db, openOptions(a, 'a'), 'device-reenrolled');
    expect(waitingOldReopens(a.db)).toEqual([]);
  });
});

describe('unsent work survives a replica change as it was written (T16418)', () => {
  const newTask = (id: string, more = "'pending', NULL, NULL, NULL, NULL"): string =>
    `INSERT INTO tasks_tasks (id, title, type, priority, uid, birth_fp, status, completed_at,
       cancelled_at, pipeline_stage, verification_json)
     VALUES ('${id}', 'shared', 'task', 'medium', 'uid-${id}', 'fp-${id}', ${more});`;
  const by = (op: string): string => JSON.stringify({ op, session: 'S9', agent: 'agent-a' });
  const retitle = (r: Replica, id: string, title: string): void =>
    write(r.db, `UPDATE tasks_tasks SET title = '${title}' WHERE id = '${id}'`, by('tasks.update'));

  /** Both devices hold open tasks T1, T4 and T5, done T2, cancelled T3 and the ended session S1. */
  async function sharedRows() {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `${newTask('T1')} ${newTask('T4')} ${newTask('T5')}
       ${newTask('T2', `'done', '2026-12-25T00:00:00.000Z', NULL, 'contribution', '{"v":"first"}'`)}
       ${newTask('T3', "'cancelled', NULL, '2026-12-25T00:00:00.000Z', 'cancelled', NULL")}
       INSERT INTO tasks_sessions (id, name, status, ended_at, uid, birth_fp)
         VALUES ('S1', 'shared', 'ended', '2026-12-25T00:00:00.000Z', 'uid-S1', 'fp-S1');`,
    );
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    return { a, b, stream };
  }

  /** What A did offline: old titles for T1 and T5, then T2, T3 and S1 opened again. */
  function offlineWork(a: Replica): void {
    retitle(a, 'T1', 'older on A');
    retitle(a, 'T5', 'older on A');
    write(
      a.db,
      `UPDATE tasks_tasks SET status = 'pending', completed_at = NULL,
         verification_json = '{"v":"second"}' WHERE id = 'T2'`,
      by('tasks.reopen'),
    );
    write(
      a.db,
      "UPDATE tasks_tasks SET status = 'pending', cancelled_at = NULL WHERE id = 'T3'",
      by('tasks.restore'),
    );
    write(
      a.db,
      "UPDATE tasks_sessions SET status = 'active', ended_at = NULL WHERE id = 'S1'",
      by('session.resume'),
    );
  }

  /** The stream's merged state, as the vault builds it in a scratch store. */
  async function mergedState(
    stream: Stream,
    openSecrets?: (merged: DatabaseSync) => ReturnType<typeof prepareSecretOpens>,
  ): Promise<DatabaseSync> {
    const scratch = join(dir, `scratch-${randomUUID()}`);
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
      now: nextClock,
      env: {},
      seal: () => {},
      ...(openSecrets ? { openSecrets: () => openSecrets(merged) } : {}),
    });
    expect(pulled.refused).toBeNull();
    return merged;
  }

  const WAYS: ReadonlyArray<{
    readonly way: string;
    readonly change: (
      a: Replica,
      stream: Stream,
      env?: NodeJS.ProcessEnv,
      openSecrets?: (merged: DatabaseSync) => ReturnType<typeof prepareSecretOpens>,
    ) => Promise<ReturnType<typeof reconcileCopy>>;
  }> = [
    { way: 'the same replica', change: async () => null },
    {
      way: 'a copy that reconciles with the stream',
      change: async (a, stream, env, openSecrets) => {
        rebindReplica(a.db, openOptions(a, 'a'), 'device-reenrolled');
        const merged = await mergedState(stream, openSecrets);
        const report = reconcileCopy(a.db, merged, {
          scope: 'project',
          stream: STREAM,
          mergedCursor: readStreamCursor(merged, STREAM) ?? START,
          now: nextClock,
          ...(env ? { env } : {}),
        });
        expect(report).not.toBeNull();
        return report;
      },
    },
  ];

  const decode = (s: PulledStreamSegment): LedgerTxn[] =>
    JSON.parse(inflateRawSync(s.plaintext).toString('utf8')) as LedgerTxn[];
  /** What must stay as it was written; the id, the replica and its number may change. */
  const wrote = ({ hlc, kind, via, actor, ops }: LedgerTxn) => ({ hlc, kind, via, actor, ops });
  /** A replica's sealed and unsent transactions, oldest first, like {@link wrote}. */
  const unsentOf = (r: Replica): unknown[] =>
    (
      r.db
        .prepare(
          `SELECT txn, hlc, kind, via, actor FROM _sync_txn
            WHERE state = 'sealed' ORDER BY local_seq`,
        )
        .all() as Array<Record<'txn' | 'hlc' | 'kind' | 'via' | 'actor', string>>
    ).map(({ txn, actor, ...t }) => ({
      ...t,
      actor: JSON.parse(actor) as unknown,
      ops: (
        r.db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx').all(txn) as Array<{
          body: string;
        }>
      ).map((o) => JSON.parse(o.body) as unknown),
    }));
  const opened = (r: Replica): unknown => [
    ...r.db
      .prepare(
        "SELECT id, status, verification_json AS evidence FROM tasks_tasks WHERE id IN ('T2', 'T3') ORDER BY id",
      )
      .all(),
    ...r.db.prepare("SELECT id, status FROM tasks_sessions WHERE id = 'S1'").all(),
  ];
  const titleOf = (r: Replica, id: string): unknown =>
    r.db.prepare('SELECT title FROM tasks_tasks WHERE id = ?').get(id)?.title;
  const settleAll = async (a: Replica, b: Replica, stream: Stream): Promise<void> => {
    for (let round = 0; round < 3; round++) {
      for (const r of [a, b]) {
        await push(r, stream);
        await pull(r, stream);
      }
    }
  };

  describe.each(WAYS)('$way', ({ change }) => {
    it('a task or session opened again and not yet sent stays open on both devices', async () => {
      const { a, b, stream } = await sharedRows();
      offlineWork(a);
      const want = opened(a);
      expect(want).toEqual([
        { id: 'T2', status: 'pending', evidence: '{"v":"second"}' },
        { id: 'T3', status: 'pending', evidence: null },
        { id: 'S1', status: 'active' },
      ]);
      await change(a, stream);
      await settleAll(a, b, stream);
      expect(opened(a)).toEqual(want);
      expect(opened(b)).toEqual(want);
    });

    it('an older unsent edit neither beats a newer one nor hides the conflict', async () => {
      const { a, b, stream } = await sharedRows();
      offlineWork(a);
      retitle(b, 'T1', 'newer on B');
      await push(b, stream); // before A changes its replica
      retitle(b, 'T5', 'newer on B'); // still unsent then
      retitle(a, 'T4', 'latest on A'); // A's clock is past both of B's edits
      await change(a, stream);
      await settleAll(a, b, stream);
      for (const r of [a, b]) {
        expect([titleOf(r, 'T1'), titleOf(r, 'T5'), titleOf(r, 'T4')]).toEqual([
          'newer on B',
          'newer on B',
          'latest on A',
        ]);
        const divergent = listConflicts(r.db, { stream: STREAM })
          .filter((c) => c.columns.includes('title'))
          .map((c) => c.uid);
        expect([...new Set(divergent)].sort(), 'both edits are on record').toEqual([
          'uid-T1',
          'uid-T5',
        ]);
      }
    });

    it('each change is sent again alone, in order, with its kind, actor, old values and clocks', async () => {
      const { a, stream } = await sharedRows();
      offlineWork(a);
      settle(a);
      const sealed = unsentOf(a);
      expect(sealed).toHaveLength(5);
      const before = stream.segments.length;
      await change(a, stream);
      await push(a, stream);
      const sent = stream.segments.slice(before).flatMap(decode);
      expect(sent.every((t) => t.txn.startsWith(`${replicaOf(a)}:`))).toBe(true);
      expect(sent.map(wrote)).toEqual(sealed);
    });
  });

  /** A seal that cannot run, as for a change written just before the reconcile. */
  const NO_SEAL = { CLEO_SYNC_SEAL: '0' };
  const metaOf = (r: Replica, id: string) => {
    const { hlc, fhlc } = readRowMetaFull(r.db, 'tasks_tasks', `uid-${id}`) ?? {};
    return { hlc, fhlc };
  };

  describe.each(WAYS)('$way, with an edit not sealed yet', ({ change }) => {
    it('it stays over an older unsent edit, whose other fields lose to newer ones', async () => {
      const { a, b, stream } = await sharedRows();
      write(
        a.db,
        `UPDATE tasks_tasks SET title = 'first on A', priority = 'low' WHERE id = 'T1';
         UPDATE tasks_tasks SET title = 'first on A' WHERE id = 'T4'`,
        by('tasks.update'),
      );
      settle(a);
      write(b.db, "UPDATE tasks_tasks SET priority = 'high' WHERE id = 'T1'", by('tasks.update'));
      retitle(b, 'T4', 'newer on B');
      await push(b, stream);
      const wroteAt = nextClock();
      retitle(a, 'T1', 'then on A');
      const before = stream.segments.length;
      await change(a, stream, NO_SEAL);
      expect(titleOf(a, 'T1')).toBe('then on A');
      await settleAll(a, b, stream);
      // Both are sent with their own old value, and the waiting one is dated after it was written.
      const sent = stream.segments
        .slice(before)
        .flatMap(decode)
        .flatMap((t) => t.ops)
        .filter((o) => o.u === 'uid-T1');
      expect(sent.map((o) => [o.b?.title, o.a?.title])).toEqual([
        ['shared', 'first on A'],
        ['first on A', 'then on A'],
      ]);
      const [first = '', second = ''] = sent.map((o) => o.h);
      expect(second > first).toBe(true);
      expect(parseHlc(second).phys).toBeGreaterThanOrEqual(wroteAt);
      for (const r of [a, b]) {
        expect(
          r.db
            .prepare(
              "SELECT id, title, priority FROM tasks_tasks WHERE id IN ('T1', 'T4') ORDER BY id",
            )
            .all(),
        ).toEqual([
          { id: 'T1', title: 'then on A', priority: 'high' },
          { id: 'T4', title: 'newer on B', priority: 'medium' },
        ]);
        const shown = listConflicts(r.db, { stream: STREAM }).flatMap((c) =>
          c.columns.map((col) => `${c.uid} ${col}`),
        );
        expect(shown).toEqual(expect.arrayContaining(['uid-T1 priority', 'uid-T4 title']));
      }
      for (const id of ['T1', 'T4']) expect(metaOf(a, id)).toEqual(metaOf(b, id));
    });

    it('both devices end with the same value when the other one edited that field later', async () => {
      const { a, b, stream } = await sharedRows();
      retitle(a, 'T1', 'waiting on A');
      retitle(b, 'T1', 'from B');
      await push(b, stream);
      await change(a, stream, NO_SEAL);
      await settleAll(a, b, stream);
      expect(titleOf(a, 'T1')).toBe(titleOf(b, 'T1'));
      expect(metaOf(a, 'T1')).toEqual(metaOf(b, 'T1'));
    });
  });

  it.each([
    ...WAYS.flatMap((w) => [
      { ...w, env: {}, frames: true },
      { ...w, way: `${w.way} while no seal can run`, env: NO_SEAL, frames: true },
    ]),
    // Its rebind marked them, and its next seal forgot what the apply had written.
    {
      ...(WAYS[1] as (typeof WAYS)[number]),
      way: 'a copy an older CLEO made',
      env: {},
      frames: false,
    },
  ])('$way: received values not sealed yet are never sent as own changes', async (w) => {
    const { a, b, stream } = await sharedRows();
    retitle(b, 'T1', 'from B');
    write(b.db, `${newTask('T9')} DELETE FROM tasks_tasks WHERE id = 'T5'`);
    await push(b, stream);
    settle(a);
    await pull(a, stream, undefined, undefined, { seal: () => {} });
    const received = a.db
      .prepare("SELECT DISTINCT op FROM _sync_capture WHERE state = 'live' AND kind = 'apply'")
      .all();
    expect(received).toHaveLength(3);
    retitle(b, 'T1', 'later from B');
    await push(b, stream);
    if (!w.frames) {
      a.db.exec(`UPDATE _sync_capture SET state = 'inherited';
        DELETE FROM _sync_frame; DELETE FROM _sync_apply_intent;`);
    }
    const before = stream.segments.length;
    await w.change(a, stream, w.env);
    await settleAll(a, b, stream);
    expect(stream.segments.slice(before).flatMap(decode)).toEqual([]);
    for (const r of [a, b]) {
      expect(['T1', 'T5', 'T9'].map((id) => titleOf(r, id))).toEqual([
        'later from B',
        undefined,
        'shared',
      ]);
    }
    expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    expect(metaOf(a, 'T1')).toEqual(metaOf(b, 'T1'));
  });

  it('an own value among received ones an older CLEO left is kept as a conflict, never sent', async () => {
    const { a, b, stream } = await sharedRows();
    const { change } = WAYS[1] as (typeof WAYS)[number];
    retitle(b, 'T1', 'from B');
    await push(b, stream);
    settle(a);
    await pull(a, stream, undefined, undefined, { seal: () => {} });
    // As a trigger writes inside an apply frame: captured there, and no intent names it.
    a.db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(a.db, 'apply', null);
    a.db.exec(`UPDATE tasks_tasks SET priority = 'critical' WHERE id = 'T4';
      UPDATE tasks_tasks SET title = 'shared' WHERE id = 'T1';
      DELETE FROM tasks_tasks WHERE id = 'T5'`);
    finishCaptureFrame(a.db, frame);
    a.db.exec(`COMMIT; UPDATE _sync_capture SET state = 'inherited';
      DELETE FROM _sync_frame; DELETE FROM _sync_apply_intent;`);
    const before = stream.segments.length;
    await change(a, stream);
    const kept = listConflicts(a.db, { stream: STREAM, open: true });
    expect(kept.map((c) => [c.uid, c.kind, c.local]).sort()).toEqual([
      ['uid-T1', 'field', { title: 'shared' }],
      ['uid-T4', 'field', { priority: 'critical' }],
      ['uid-T5', 'edit-vs-delete', null],
    ]);
    await settleAll(a, b, stream);
    expect(stream.segments.slice(before).flatMap(decode)).toEqual([]);
    for (const r of [a, b]) {
      expect([titleOf(r, 'T1'), titleOf(r, 'T5')]).toEqual(['from B', 'shared']);
    }
    expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
  });

  it('a change of two rows, one of them deleted elsewhere since, loses its older half on both devices', async () => {
    const { a, b, stream } = await sharedRows();
    const { change } = WAYS[1] as (typeof WAYS)[number];
    write(b.db, "DELETE FROM tasks_tasks WHERE id = 'T5'");
    await push(b, stream);
    write(
      a.db,
      "UPDATE tasks_tasks SET title = 'both on A' WHERE id IN ('T1', 'T5')",
      by('tasks.update'),
    );
    settle(a);
    retitle(b, 'T1', 'newer on B');
    await push(b, stream);
    await change(a, stream);
    await settleAll(a, b, stream);
    for (const r of [a, b]) {
      expect([titleOf(r, 'T1'), titleOf(r, 'T5')]).toEqual(['newer on B', 'both on A']);
      expect(listConflicts(r.db, { stream: STREAM }).map((c) => c.uid)).toContain('uid-T1');
    }
    expect(metaOf(a, 'T1')).toEqual(metaOf(b, 'T1'));
    expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
  });

  it('a reopen sealed between the rebind of an older CLEO and its reconcile is sent as it was written', async () => {
    const { a, b, stream } = await sharedRows();
    offlineWork(a);
    settle(a);
    const want = opened(a);
    // That reconcile added its `rebind` transaction, and nothing was pushed since.
    a.db.exec(`INSERT INTO _sync_txn (txn, local_seq, replica, hlc, scope, via, kind, op_count, state, sealed_at_ms)
      SELECT replica || ':' || (local_seq + 1), local_seq + 1, replica, hlc, scope, 'rebind', 'repair', 0, 'sealed', sealed_at_ms
        FROM _sync_txn ORDER BY local_seq DESC LIMIT 1;
      UPDATE _sync_meta SET value = value + 1 WHERE key = 'sealer.local_seq'`);
    await (WAYS[1] as (typeof WAYS)[number]).change(a, stream);
    await settleAll(a, b, stream);
    for (const r of [a, b]) expect(opened(r)).toEqual(want);
  });

  it('a credential that cannot be sealed dates no later edit at the reconcile', async () => {
    const { a, b, stream } = await sharedRows();
    const { change } = WAYS[1] as (typeof WAYS)[number];
    write(
      a.db,
      `INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
         VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
       INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
         VALUES ('appr-1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
    );
    // More captures than one seal takes, so the edit after them waits for the next one.
    for (const part of [0, 1, 2]) {
      write(
        a.db,
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
         INSERT INTO tasks_task_labels (task_id, label) SELECT 'T4', 'l${part}-' || i FROM n`,
      );
    }
    retitle(a, 'T1', 'older on A');
    retitle(b, 'T1', 'newer on B');
    await push(b, stream);
    await change(a, stream);
    await settleAll(a, b, stream);
    for (const r of [a, b]) expect(titleOf(r, 'T1')).toBe('newer on B');
    expect(metaOf(a, 'T1')).toEqual(metaOf(b, 'T1'));
  });

  describe('rows of a table that no longer syncs, packed by an older CLEO (T16703)', () => {
    const TEXT = 'PRIVATE text';
    /** One packed and unsent transaction: T1's title beside a save, and one with a save alone. */
    async function packedSave(a: Replica): Promise<void> {
      write(
        a.db,
        `INSERT INTO tasks_saved_records (id, kind, agent, source, revision, digest, text, links_json,
           parts_json, origin_json, visibility, created_at)
         SELECT 's' || value, 'state', 'lead', 'save', 1, 'd', '${TEXT}', '{}', '[]', '{}', 'owner',
                '2026-12-29T00:00:00.000Z' FROM json_each('[1, 2]')`,
      );
      const metas = ['uid-T4', 'uid-T5'].map((uid) => readRowMetaFull(a.db, 'tasks_tasks', uid));
      write(
        a.db,
        "UPDATE tasks_tasks SET title = 'from A' WHERE id IN ('T1', 'T4')",
        by('tasks.update'),
      );
      retitle(a, 'T5', 'stands for the second save');
      const failed = pushStream(a.db, {
        scope: 'project',
        stream: STREAM,
        replica: replicaOf(a),
        project: null,
        sealer: (_seq, plaintext) => Buffer.from(plaintext),
        signTxn: (s, txn) => signTxn(KEYS[a.device], s, txn),
        upload: () => Promise.reject(new Error('down')),
        serverOffsetMs: 0,
        serverLastReplicaSeq: null,
        now: nextClock,
        env: {},
        allowUnreleased: true,
      });
      await expect(failed).rejects.toThrow('down');
      // As v2026.12.30 sealed it: the ops of T4 and T5 become saves, and their edits never were.
      dropCaptureTriggers(a.db);
      a.db.exec("UPDATE tasks_tasks SET title = 'shared' WHERE id IN ('T4', 'T5')");
      installCaptureTriggers(a.db, 'project');
      ['uid-T4', 'uid-T5'].forEach((uid, i) => {
        restoreRowMeta(a.db, 'tasks_tasks', uid, metas[i] ?? null);
      });
      for (const [uid, id] of [
        ['uid-T4', 's1'],
        ['uid-T5', 's2'],
      ] as const) {
        const own = `txn IN (SELECT txn FROM _sync_txn t WHERE t.state = 'segmented'
          AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = t.txn))`;
        a.db.exec(`UPDATE _sync_op SET tbl = 'tasks_saved_records', uid = '${id}',
            body = json_set(body, '$.t', 'tasks_saved_records', '$.u', '${id}', '$.o', 'I', '$.a.text', '${TEXT}')
          WHERE uid = '${uid}' AND ${own};
          UPDATE _sync_row_undo SET tbl = 'tasks_saved_records', uid = '${id}' WHERE uid = '${uid}' AND ${own}`);
      }
      expect(
        a.db.prepare("SELECT count(*) AS n FROM _sync_op WHERE tbl = 'tasks_saved_records'").get(),
      ).toEqual({ n: 2 });
    }
    const saves = (r: Replica) => r.db.prepare('SELECT text FROM tasks_saved_records').all();

    it('a pull replays the other change of its transaction', async () => {
      const { a, b, stream } = await sharedRows();
      await packedSave(a);
      write(b.db, "UPDATE tasks_tasks SET priority = 'high' WHERE id = 'T1'", by('tasks.update'));
      await push(b, stream);
      expect((await pull(a, stream)).apply?.applied).toBeGreaterThan(0);
      expect(a.db.prepare("SELECT title, priority FROM tasks_tasks WHERE id = 'T1'").get()).toEqual(
        {
          title: 'from A',
          priority: 'high',
        },
      );
      expect(saves(a)).toHaveLength(2);
    });

    it('a store put back at another place sends the rest, keeps and counts them, and syncs on', async () => {
      const { a, b, stream } = await sharedRows();
      await packedSave(a);
      const path = join(dir, 'moved', '.cleo', 'cleo.db');
      mkdirSync(join(dir, 'moved', '.cleo'), { recursive: true });
      a.db.exec(`VACUUM INTO '${path}'`);
      const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', path));
      const moved: Replica = { db, device: 'dev-a' };
      expect(replicaOf(moved), 'the open gives a moved store a new id').not.toBe(replicaOf(a));
      const { change } = WAYS[1] as (typeof WAYS)[number];
      const before = stream.segments.length;
      const report = await change(moved, stream);
      expect(report?.keptHere).toEqual([{ table: 'tasks_saved_records', rows: 2 }]);
      await settleAll(moved, b, stream);
      const sent = stream.segments.slice(before).flatMap(decode);
      expect(sent.flatMap((t) => t.ops.map((o) => [o.t, o.u, o.a?.title]))).toEqual([
        ['tasks_tasks', 'uid-T1', 'from A'],
      ]);
      expect(JSON.stringify(sent)).not.toContain(TEXT);
      expect(titleOf(b, 'T1')).toBe('from A');
      expect(saves(moved)).toEqual([{ text: TEXT }, { text: TEXT }]);
      retitle(b, 'T1', 'back from B');
      await settleAll(moved, b, stream);
      expect(titleOf(moved, 'T1')).toBe('back from B');
    });
  });

  describe('no row of the stream is left out by a reconcile (T16721)', () => {
    const change = (WAYS[1] as (typeof WAYS)[number]).change;

    it('a row whose number an unsent row holds here waits, is named, and comes once the number is free', async () => {
      const { a, b, stream } = await sharedRows();
      const hundred = (on: string): string =>
        newTask('T100').replace("'uid-T100', 'fp-T100'", `'uid-${on}100', 'fp-${on}100'`);
      write(a.db, hundred('A'));
      settle(a);
      write(b.db, hundred('B'));
      await push(b, stream);
      await change(a, stream);
      const { incoming } = await readStoreSyncStream(a.db, 'project', STREAM, 'cleo.db');
      expect(incoming).toMatchObject({ waiting: 1, pending: 1 });
      expect(incoming?.rows).toEqual([
        { table: 'tasks_tasks', uid: 'uid-B100', reason: expect.stringMatching(/\bid\b/) },
      ]);
      await settleAll(a, b, stream);
      const hundreds = (r: Replica) =>
        r.db
          .prepare(
            "SELECT uid, id FROM tasks_tasks WHERE uid IN ('uid-A100', 'uid-B100') ORDER BY uid",
          )
          .all();
      expect(hundreds(a)).toHaveLength(2);
      expect(hundreds(a)).toEqual(hundreds(b));
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
      const after = await readStoreSyncStream(a.db, 'project', STREAM, 'cleo.db');
      expect(after.incoming?.waiting).toBe(0);
      expect(after.incoming?.rows).toBeUndefined();
    });

    const waitingAt = async (r: Replica) =>
      (await readStoreSyncStream(r.db, 'project', STREAM, 'cleo.db')).incoming?.rows ?? [];
    const has = (r: Replica, uid: string): boolean =>
      r.db.prepare('SELECT 1 FROM tasks_tasks WHERE uid = ?').get(uid) !== undefined;
    /** A holds an unsent task under the number of B's, whose row therefore waits on A. */
    async function clash() {
      const s = await sharedRows();
      const numbered = (on: string): string =>
        newTask('T100').replace("'uid-T100', 'fp-T100'", `'uid-${on}100', 'fp-${on}100'`);
      write(s.a.db, numbered('A'));
      settle(s.a);
      write(s.b.db, numbered('B'));
      await push(s.b, s.stream);
      await change(s.a, s.stream);
      expect((await waitingAt(s.a)).map((r) => r.uid)).toEqual(['uid-B100']);
      return s;
    }

    it('a waiting row has a number no transaction has', async () => {
      const { a } = await clash();
      const [row] = a.db
        .prepare("SELECT seq, replica_seq FROM _sync_inbox WHERE status = 'pending'")
        .all() as Array<{ seq: number; replica_seq: number }>;
      expect(row?.seq).toBeLessThan(0);
      expect(row?.replica_seq).toBe(row?.seq);
    });

    it('a row a constraint refuses is tried again at every sync, and named until it is in', async () => {
      const { a, b, stream } = await sharedRows();
      write(a.db, "INSERT INTO tasks_task_labels (task_id, label) VALUES ('T1', 'one')");
      await push(a, stream);
      await pull(a, stream);
      retitle(a, 'T5', 'unsent on A');
      settle(a);
      a.db.exec('CREATE UNIQUE INDEX only_here ON tasks_task_labels (label)');
      write(b.db, "INSERT INTO tasks_task_labels (task_id, label) VALUES ('T4', 'one')");
      await push(b, stream);
      await change(a, stream);
      for (let sync = 0; sync < 3; sync++) {
        const rows = await waitingAt(a);
        expect(rows.map((r) => r.table)).toEqual(['tasks_task_labels']);
        expect(rows[0]?.reason).toMatch(/UNIQUE constraint failed/);
        await push(a, stream);
        await pull(a, stream);
      }
      expect(listConflicts(a.db, { stream: STREAM, open: true })).toEqual([]);
      a.db.exec('DROP INDEX only_here');
      await settleAll(a, b, stream);
      expect(await waitingAt(a)).toEqual([]);
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it('a row deleted on the stream while it waits never comes', async () => {
      const { a, b, stream } = await clash();
      write(b.db, "DELETE FROM tasks_tasks WHERE uid = 'uid-B100'");
      await push(b, stream);
      await pull(a, stream);
      expect(await waitingAt(a)).toEqual([]);
      write(a.db, "DELETE FROM tasks_tasks WHERE uid = 'uid-A100'");
      await settleAll(a, b, stream);
      for (const r of [a, b]) expect(has(r, 'uid-B100')).toBe(false);
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    /**
     * B's epic under the number of an unsent task of A, and a third device that
     * edits after B's delete, which B sends only once A took the stream over.
     */
    async function lateDelete(gone: string, edit: string) {
      const { a, b, stream } = await sharedRows();
      const c = await open('c', 'dev-b');
      const joined = joinStream(c.db, {
        scope: 'project',
        stream: STREAM,
        cursor: START,
        now: nextClock,
        allowUnreleased: true,
      });
      expect(joined.refused).toBeNull();
      const hundred = (on: string): string =>
        newTask('T100')
          .replace("'task'", "'epic'")
          .replace("'uid-T100', 'fp-T100'", `'uid-${on}100', 'fp-${on}100'`);
      write(a.db, hundred('A'));
      settle(a);
      write(b.db, hundred('B'));
      await push(b, stream);
      await pull(c, stream);
      write(b.db, `DELETE FROM tasks_tasks WHERE uid = '${gone}'`);
      settle(b);
      write(c.db, edit);
      await push(c, stream);
      await change(a, stream);
      const settled = async (): Promise<void> => {
        for (let round = 0; round < 3; round++) {
          for (const r of [b, a, c]) {
            await push(r, stream);
            await pull(r, stream);
          }
        }
      };
      return { a, b, c, stream, settled };
    }

    describe('a delete that is older than the last edit of the row', () => {
      it('ends a waiting row', async () => {
        const { a, b, c, settled } = await lateDelete(
          'uid-B100',
          "UPDATE tasks_tasks SET title = 'later on C' WHERE uid = 'uid-B100'",
        );
        expect((await waitingAt(a)).map((r) => r.uid)).toEqual(['uid-B100']);
        await settled();
        expect(await waitingAt(a)).toEqual([]);
        for (const r of [a, b, c]) expect(has(r, 'uid-B100')).toBe(false);
        expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
        expect(contentChecksums(a.db)).toEqual(contentChecksums(c.db));
      });

      it('ends a waiting field', async () => {
        const { a, b, c, stream, settled } = await lateDelete(
          'uid-T4',
          "UPDATE tasks_tasks SET parent_id = 'T100' WHERE id = 'T4'",
        );
        expect((await waitingAt(a)).map((r) => r.uid).sort()).toEqual(['uid-B100', 'uid-T4']);
        await push(b, stream);
        await pull(a, stream);
        expect((await waitingAt(a)).map((r) => r.uid)).toEqual(['uid-B100']);
        await settled();
        expect(await waitingAt(a)).toEqual([]);
        for (const r of [a, b, c]) expect(has(r, 'uid-T4')).toBe(false);
        expect(contentChecksums(a.db)).toEqual(contentChecksums(c.db));
      });
    });

    describe('the row a waiting one points to is deleted', () => {
      const parentOf = (r: Replica, id: string): unknown =>
        r.db.prepare('SELECT parent_id FROM tasks_tasks WHERE id = ?').get(id)?.parent_id;

      it('a waiting field ends empty, as on the other devices', async () => {
        const { a, b, c, settled } = await lateDelete(
          'uid-B100',
          "UPDATE tasks_tasks SET parent_id = 'T100' WHERE id = 'T4'",
        );
        expect((await waitingAt(a)).map((r) => r.uid).sort()).toEqual(['uid-B100', 'uid-T4']);
        await settled();
        expect(await waitingAt(a)).toEqual([]);
        for (const r of [a, b, c])
          expect([titleOf(r, 'T4'), parentOf(r, 'T4')]).toEqual(['shared', null]);
        expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
        expect(contentChecksums(a.db)).toEqual(contentChecksums(c.db));
      });

      it('a waiting child row comes without it', async () => {
        const { a, c, settled } = await lateDelete(
          'uid-B100',
          `${newTask('T101')} UPDATE tasks_tasks SET parent_id = 'T100' WHERE id = 'T101'`,
        );
        expect((await waitingAt(a)).map((r) => r.uid).sort()).toEqual(['uid-B100', 'uid-T101']);
        await settled();
        expect(await waitingAt(a)).toEqual([]);
        for (const r of [a, c])
          expect([titleOf(r, 'T101'), parentOf(r, 'T101')]).toEqual(['shared', null]);
        expect(contentChecksums(a.db)).toEqual(contentChecksums(c.db));
      });

      it('a waiting field ends once the stream has a newer value of this store for it', async () => {
        const { a, stream } = await lateDelete(
          'uid-T3',
          "UPDATE tasks_tasks SET parent_id = 'T100' WHERE id = 'T4'",
        );
        write(
          a.db,
          `${newTask('T90').replace("'task'", "'epic'")} UPDATE tasks_tasks SET parent_id = 'T90' WHERE id = 'T4'`,
        );
        // Unsent, the stream has not decided it yet, so the field still waits.
        await pull(a, stream);
        expect((await waitingAt(a)).map((r) => r.uid).sort()).toEqual(['uid-B100', 'uid-T4']);
        await push(a, stream);
        await pull(a, stream);
        expect((await waitingAt(a)).map((r) => r.uid)).toEqual(['uid-B100']);
        expect(parentOf(a, 'T4')).toBe('T90');
      });
    });

    it('a waiting field holds back no change of this store to its row, nor its delete', async () => {
      const { a, b, stream } = await sharedRows();
      const hundred = (on: string): string =>
        newTask('T100')
          .replace("'task'", "'epic'")
          .replace("'uid-T100', 'fp-T100'", `'uid-${on}100', 'fp-${on}100'`);
      write(a.db, hundred('A'));
      settle(a);
      write(
        b.db,
        `${hundred('B')} UPDATE tasks_tasks SET parent_id = 'T100' WHERE id IN ('T1', 'T4')`,
      );
      await push(b, stream);
      await change(a, stream);
      expect(await waitingAt(a)).toHaveLength(3);
      retitle(a, 'T1', 'edited while it waits');
      retitle(a, 'T4', 'edited, then deleted');
      settle(a);
      write(a.db, "DELETE FROM tasks_tasks WHERE id = 'T4'");
      await settleAll(a, b, stream);
      expect(await waitingAt(a)).toEqual([]);
      for (const r of [a, b]) {
        expect(titleOf(r, 'T1')).toBe('edited while it waits');
        expect(has(r, 'uid-T4')).toBe(false);
      }
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it('nor after a second replica change', async () => {
      const { a, b, stream } = await clash();
      write(b.db, "DELETE FROM tasks_tasks WHERE uid = 'uid-B100'");
      await push(b, stream);
      await change(a, stream);
      expect(await waitingAt(a)).toEqual([]);
      await settleAll(a, b, stream);
      for (const r of [a, b]) expect(has(r, 'uid-B100')).toBe(false);
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it('a row that still waits after a second replica change is named once, and comes', async () => {
      const { a, b, stream } = await clash();
      await change(a, stream);
      expect((await waitingAt(a)).map((r) => r.uid)).toEqual(['uid-B100']);
      expect(
        a.db.prepare("SELECT count(*) AS n FROM _sync_inbox WHERE status = 'pending'").get(),
      ).toEqual({ n: 1 });
      await settleAll(a, b, stream);
      expect(await waitingAt(a)).toEqual([]);
      for (const r of [a, b]) {
        for (const uid of ['uid-A100', 'uid-B100']) expect(has(r, uid)).toBe(true);
      }
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it('a newer change of the stream to a waiting row is there once the row comes', async () => {
      const { a, b, stream } = await clash();
      write(b.db, "UPDATE tasks_tasks SET title = 'newer on B' WHERE uid = 'uid-B100'");
      await push(b, stream);
      await settleAll(a, b, stream);
      expect(await waitingAt(a)).toEqual([]);
      for (const r of [a, b]) {
        expect(r.db.prepare("SELECT title FROM tasks_tasks WHERE uid = 'uid-B100'").get()).toEqual({
          title: 'newer on B',
        });
      }
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it('a waiting row whose table has a secret is not applied without it', async () => {
      const { a, b, stream } = await sharedRows();
      const secretKey = secretValuesKey(randomBytes(32));
      retitle(a, 'T5', 'unsent on A');
      write(
        b.db,
        `INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
           VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
         INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
           VALUES ('appr-1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
      );
      await push(b, stream, await prepareSecretSeals(b.db, 'project', secretKey));
      await change(a, stream, undefined, (db) =>
        prepareSecretOpens(db, 'project', STREAM, secretKey),
      );
      for (let sync = 0; sync < 2; sync++) {
        const rows = await waitingAt(a);
        expect(rows.map((r) => r.table)).toEqual(['tasks_playbook_approvals']);
        expect(rows[0]?.reason).toMatch(/secret/);
        await pull(a, stream);
      }
    });

    it('a received change the merged state itself could not apply waits here too', async () => {
      const { a, b, stream } = await sharedRows();
      retitle(a, 'T4', 'unsent on A');
      retitle(b, 'T1', 'from B');
      await push(b, stream);
      const last = stream.segments.at(-1) as PulledStreamSegment;
      const [txn] = decode(last);
      const later = {
        ...(txn as LedgerTxn),
        txn: `${last.replicaId}:999`,
        ops: [{ t: 'tasks_of_a_newer_cleo', u: 'uid-X', o: 'I', h: txn?.hlc, a: { x: 1 } }],
      };
      stream.segments.push({
        ...last,
        seq: last.seq + 1,
        replicaSeq: last.replicaSeq + 1,
        plaintext: deflateRawSync(Buffer.from(JSON.stringify([later]))),
      });
      await change(a, stream);
      const { incoming } = await readStoreSyncStream(a.db, 'project', STREAM, 'cleo.db');
      expect(incoming).toMatchObject({ waiting: 1, refusedSchema: 1 });
    });

    it('a row or a field whose reference comes later in the same pass is applied', async () => {
      const { a, b, stream } = await sharedRows();
      retitle(a, 'T5', 'unsent on A');
      const epic = newTask('T90').replace("'task'", "'epic'").replace("'uid-T90'", "'uid-z90'");
      write(
        b.db,
        `${epic} ${newTask('T91').replace("'uid-T91'", "'uid-a91'")}
         UPDATE tasks_tasks SET parent_id = 'T90' WHERE id IN ('T91', 'T4')`,
      );
      await push(b, stream);
      await change(a, stream);
      const parents = (r: Replica) =>
        r.db
          .prepare("SELECT id, parent_id FROM tasks_tasks WHERE parent_id = 'T90' ORDER BY id")
          .all();
      expect(parents(a).map((r) => r.id)).toContain('T91');
      await settleAll(a, b, stream);
      expect(parents(a)).toHaveLength(2);
      expect(parents(a)).toEqual(parents(b));
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });

    it.each([
      ['1', '2'],
      ['2', '1'],
    ])('a slug that moved to a new row on the stream moves here too (%s to %s)', async (was, now) => {
      const { a, b, stream } = await sharedRows();
      const doc = (n: string): string =>
        `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, slug, type)
           VALUES ('att-${n}', '${n.repeat(64)}', '{}', '2026-12-01T00:00:00.000Z', 1, 'gate', 'note')`;
      for (const r of [a, b]) {
        r.db.exec(
          'CREATE UNIQUE INDEX IF NOT EXISTS uniq_docs_attachments_slug ON docs_attachments (slug) WHERE slug IS NOT NULL',
        );
      }
      write(b.db, doc(was));
      await push(b, stream);
      await pull(a, stream);
      write(b.db, `UPDATE docs_attachments SET slug = NULL WHERE id = 'att-${was}'; ${doc(now)}`);
      await push(b, stream);
      await change(a, stream);
      await settleAll(a, b, stream);
      const slugs = (r: Replica) =>
        r.db.prepare('SELECT sha256, slug FROM docs_attachments ORDER BY sha256').all();
      expect(slugs(b)).toContainEqual({ sha256: now.repeat(64), slug: 'gate' });
      expect(slugs(a)).toEqual(slugs(b));
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });
  });

  it('a delete not sealed yet refuses the reconcile, and a later one finishes it', async () => {
    const { a, b, stream } = await sharedRows();
    const { change } = WAYS[1] as (typeof WAYS)[number];
    retitle(a, 'T1', 'first on A');
    settle(a);
    write(a.db, "DELETE FROM tasks_tasks WHERE id = 'T1'");
    await expect(change(a, stream, NO_SEAL)).rejects.toThrow('uid-T1 is not sealed yet');
    expect(titleOf(a, 'T1')).toBeUndefined();
    expect(reconcileDue(a.db)).not.toBeNull();
    await change(a, stream);
    await settleAll(a, b, stream);
    for (const r of [a, b]) expect(titleOf(r, 'T1')).toBeUndefined();
  });

  it('a full undo budget changes nothing but the warning while the push is held (D5)', async () => {
    const { a, b, stream } = await sharedRows();
    offlineWork(a);
    settle(a);
    const replica = replicaOf(a);
    const sealed = unsentOf(a);
    const want = opened(a);
    const undoRows = (): number =>
      Number(a.db.prepare('SELECT count(*) AS n FROM _sync_undo').get()?.n);
    let kept = undoRows();
    retitle(b, 'T1', 'newer on B');
    await push(b, stream);
    for (let i = 1; i <= 4; i++) {
      const out = await pull(a, stream, undefined, { undoBudgetBytes: 1 });
      expect(out.apply?.undoBudget).toMatchObject({ state: 'exceeded' });
      retitle(a, 'T4', `work ${i} at a full budget`); // never refused
      settle(a);
      retitle(b, 'T5', `newer on B ${i}`);
      await push(b, stream);
      expect(replicaOf(a)).toBe(replica);
      expect(undoRows(), 'undo of an unsent change was dropped').toBeGreaterThan(kept);
      kept = undoRows();
    }
    expect(unsentOf(a).slice(0, sealed.length), 'an unsent change was rewritten').toEqual(sealed);
    const { undo } = await readStoreSyncStream(a.db, 'project', STREAM, 'cleo.db');
    expect(undo.waiting).toMatchObject({ command: 'cleo cloud sync' });
    expect(undo.waiting?.changes).toBeGreaterThanOrEqual(sealed.length + 4);
    expect(describeUndoBudget(undo)).toContain('Nothing is dropped');

    // The push is released: everything goes out as it was written, and newer edits stay.
    const all = unsentOf(a);
    const before = stream.segments.length;
    await push(a, stream);
    const sent = stream.segments.slice(before).flatMap(decode);
    expect(sent.every((t) => t.txn.startsWith(`${replica}:`))).toBe(true);
    expect(sent.map(wrote)).toEqual(all);
    await settleAll(a, b, stream);
    for (const r of [a, b]) {
      expect(opened(r)).toEqual(want);
      expect([titleOf(r, 'T1'), titleOf(r, 'T4'), titleOf(r, 'T5')]).toEqual([
        'newer on B',
        'work 4 at a full budget',
        'newer on B 4',
      ]);
    }
    // Confirmed by the stream, the undo is released and the warning with it.
    const drained = await pull(a, stream, undefined, { undoBudgetBytes: 1 });
    expect(drained.apply?.undoBudget).toMatchObject({ state: 'ok', bytes: 0, exceededAt: null });
  });

  it('a lost row never removes a reopen made elsewhere, and a repaired insert loses to a newer row', async () => {
    const { a, b, stream } = await sharedRows();
    settle(a);
    const pipeline = (status: string, at: string): string =>
      `INSERT INTO tasks_lifecycle_pipelines (id, task_id, status, started_at, updated_at)
       VALUES ('pipeline-T1', 'T1', '${status}', '${at}', '${at}')`;
    dropCaptureTriggers(a.db);
    a.db.exec(
      `DELETE FROM tasks_tasks WHERE id IN ('T2', 'T5');
       ${pipeline('failed', '2026-01-02T00:00:00.000Z')};`,
    );
    installCaptureTriggers(a.db, 'project');
    write(
      b.db,
      "UPDATE tasks_tasks SET status = 'pending', completed_at = NULL WHERE id = 'T2'",
      by('tasks.reopen'),
    );
    write(b.db, pipeline('completed', '2026-12-26T00:00:00.000Z'));
    await push(b, stream);
    markSuspect(a.db, 'project', ['tasks_tasks', 'tasks_lifecycle_pipelines']);
    const report = repairSuspectTables(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      env: {},
      allowUnreleased: true,
      now: nextClock,
    });
    const counts = Object.fromEntries(report.tables.map((t) => [t.table, t.counts]));
    expect(counts['tasks_tasks']).toMatchObject({ missing: 2 });
    expect(counts['tasks_lifecycle_pipelines']?.inserts).toBe(1);
    await settleAll(a, b, stream);
    restoreMissingRows(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      nowIso: new Date(nextClock()).toISOString(),
      tables: ['tasks_tasks'],
      merged: { db: await mergedState(stream), secrets: false },
    });
    await settleAll(a, b, stream);
    for (const r of [a, b]) {
      expect(titleOf(r, 'T5')).toBe('shared');
      expect(
        r.db.prepare("SELECT status, completed_at FROM tasks_tasks WHERE id = 'T2'").get(),
      ).toEqual({ status: 'pending', completed_at: null });
      expect(r.db.prepare('SELECT id, status FROM tasks_lifecycle_pipelines').all()).toEqual([
        { id: 'pipeline-T1', status: 'completed' },
      ]);
    }
  });

  it('rows a store lost to damage are never deleted elsewhere, and come back from its journal (T16720)', async () => {
    const { a, b, stream } = await sharedRows();
    write(b.db, newTask('T6'));
    retitle(b, 'T5', 'newest, from B');
    await push(b, stream);
    await settleAll(a, b, stream);
    const label = "INSERT INTO tasks_task_labels (task_id, label) VALUES ('T4', 'kept')";
    write(a.db, label);
    await settleAll(a, b, stream);
    const all = (r: Replica) =>
      r.db.prepare('SELECT uid, id, title, status FROM tasks_tasks ORDER BY id').all();
    const want = all(b);
    // T4 and its label are A's own, T6 came from B, and T5 has a newer title from B.
    dropCaptureTriggers(a.db);
    a.db.exec(`DELETE FROM tasks_tasks WHERE id IN ('T4', 'T5', 'T6');
      DELETE FROM tasks_task_labels WHERE task_id = 'T4'`);
    installCaptureTriggers(a.db, 'project');
    const tables = ['tasks_tasks', 'tasks_task_labels'];
    markSuspect(a.db, 'project', tables);
    const run = () =>
      repairSuspectTables(a.db, {
        scope: 'project',
        replica: replicaOf(a),
        env: {},
        allowUnreleased: true,
        now: nextClock,
      });
    const lost = run();
    expect(lost.tables.map((t) => [t.table, t.counts.missing]).sort()).toEqual([
      ['tasks_task_labels', 1],
      ['tasks_tasks', 3],
    ]);
    await settleAll(a, b, stream);
    expect(all(b), 'B lost a row to the damage on A').toEqual(want);

    const metaBefore = readRowMetaFull(a.db, 'tasks_tasks', 'uid-T5');
    const back = restoreMissingRows(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      nowIso: new Date(nextClock()).toISOString(),
      tables,
    });
    expect(back.map((t) => [t.table, t.uids.length]).sort()).toEqual([
      ['tasks_task_labels', 1],
      ['tasks_tasks', 3],
    ]);
    expect(all(a)).toEqual(want);
    expect(readRowMetaFull(a.db, 'tasks_tasks', 'uid-T5')).toEqual(metaBefore);
    const sent = (a.db.prepare('SELECT count(*) AS n FROM _sync_txn').get() as { n: number }).n;
    const after = run();
    expect(
      after.tables.every((t) => t.cleared),
      JSON.stringify(after.tables),
    ).toBe(true);
    expect(
      after.tables.map((t) => t.ledger),
      'the row counter drifted',
    ).toEqual([null, null]);
    expect(
      (a.db.prepare('SELECT count(*) AS n FROM _sync_txn').get() as { n: number }).n,
      'a row brought back was sealed as a new change',
    ).toBe(sent);
    await settleAll(a, b, stream);
    for (const r of [a, b]) expect(all(r)).toEqual(want);
  });

  /** Rows gone from the table alone, as after damage. */
  function lose(r: Replica, table: string, where: string): void {
    dropCaptureTriggers(r.db);
    r.db.exec(`DELETE FROM ${table} WHERE ${where}`);
    installCaptureTriggers(r.db, 'project');
    markSuspect(r.db, 'project', [table]);
  }
  const repairOf = (r: Replica) =>
    repairSuspectTables(r.db, {
      scope: 'project',
      replica: replicaOf(r),
      env: {},
      allowUnreleased: true,
      now: nextClock,
    });
  const restoreOf = (r: Replica, table: string, merged?: DatabaseSync, secrets = false) =>
    restoreMissingRows(r.db, {
      scope: 'project',
      replica: replicaOf(r),
      nowIso: new Date(nextClock()).toISOString(),
      tables: [table],
      ...(merged ? { merged: { db: merged, secrets } } : {}),
    });

  it('lost rows known only from a snapshot are all named, never deleted, and come from the stream (T16720)', async () => {
    const { a, b, stream } = await sharedRows();
    write(b.db, Array.from({ length: 25 }, (_, i) => newTask(`T${50 + i}`)).join('\n'));
    await push(b, stream);
    await settleAll(a, b, stream);
    const want = contentChecksums(b.db);
    const meta = readRowMetaFull(a.db, 'tasks_tasks', 'uid-T50');
    // A computer restored from a snapshot has neither op of these rows.
    a.db.exec('DELETE FROM _sync_op; DELETE FROM _sync_inbox');
    lose(a, 'tasks_tasks', "id BETWEEN 'T50' AND 'T74'");
    const named = repairOf(a).tables[0];
    expect(named?.sample.missing).toHaveLength(25);
    expect(named?.reason).toContain('cleo cloud sync');
    expect(named?.reason).not.toMatch(/--delete/);
    expect(restoreOf(a, 'tasks_tasks')).toEqual([]);

    const before = stream.segments.length;
    const back = restoreOf(a, 'tasks_tasks', await mergedState(stream));
    expect(back[0]?.uids).toHaveLength(25);
    expect(repairOf(a).tables[0]).toMatchObject({ cleared: true, ledger: null });
    expect(readRowMetaFull(a.db, 'tasks_tasks', 'uid-T50')?.hlc).toBe(meta?.hlc);
    await settleAll(a, b, stream);
    expect(stream.segments.slice(before).flatMap(decode)).toEqual([]);
    for (const r of [a, b]) expect(contentChecksums(r.db)).toEqual(want);
  });

  describe('deletes an older CLEO recorded for rows that were only missing (T16784)', () => {
    const AC = 'tasks_task_acceptance_criteria';
    const CRITERIA = Array.from({ length: 19 }, (_, i) => `ac-${i + 1}`);

    /** Both devices hold 19 criteria of T1, and the stream has them. */
    async function withCriteria() {
      const s = await sharedRows();
      write(
        s.a.db,
        CRITERIA.map(
          (id, i) =>
            `INSERT INTO ${AC} (id, task_id, ordinal, text, uid, birth_fp)
             VALUES ('${id}', 'T1', ${i + 1}, 'criterion ${i + 1}', 'uid-${id}', 'fp-${id}');`,
        ).join('\n'),
      );
      await settleAll(s.a, s.b, s.stream);
      return s;
    }

    /** The deletes v2026.12.33 sealed for rows gone from a table: a repair's, or those of a new replica id. */
    function oldDeletes(r: Replica, table: string, uids: readonly string[], kind = 'repair'): void {
      dropCaptureTriggers(r.db);
      for (const uid of uids) r.db.prepare(`DELETE FROM ${table} WHERE uid = ?`).run(uid);
      installCaptureTriggers(r.db, 'project');
      const frame = randomUUID();
      const first = Number(
        r.db.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM _sync_capture').get()?.n,
      );
      r.db
        .prepare('INSERT INTO _sync_frame (frame, kind, actor, first_seq) VALUES (?, ?, NULL, ?)')
        .run(frame, kind, first);
      for (const uid of uids) {
        r.db
          .prepare(
            `INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms, frame, kind)
             VALUES (?, 'D', ?, ?, '{}', ?, ?, ?)`,
          )
          .run(table, JSON.stringify(['<orphan>', uid]), uid, nextClock(), frame, kind);
        r.db
          .prepare(
            `INSERT INTO _sync_undo (seq, txn_local, kind, tbl, rk, uid, op)
             SELECT seq, frame, 'repair', tbl, rk, uid, op FROM _sync_capture WHERE seq = last_insert_rowid()`,
          )
          .run();
      }
      settle(r);
    }

    const criteria = (r: Replica): number =>
      Number(r.db.prepare(`SELECT count(*) AS n FROM ${AC} WHERE task_id = 'T1'`).get()?.n);
    /** Not the task: the criteria are written without its acceptance text, which B rebuilds. */
    const criteriaSum = (r: Replica): string => contentChecksums(r.db)[AC] ?? '';
    const deletesIn = (stream: Stream, from: number): string[] =>
      stream.segments
        .slice(from)
        .flatMap(decode)
        .flatMap((t) => t.ops.filter((o) => o.o === 'D').map((o) => o.u))
        .sort();
    const packOld = (r: Replica) =>
      buildSegment(r.db, {
        stream: STREAM,
        replica: replicaOf(r),
        scope: 'project',
        project: null,
        sealer: (_seq, plaintext) => Buffer.from(plaintext),
        signTxn: (st, txn) => signTxn(KEYS[r.device], st, txn),
        nowIso: new Date(nextClock()).toISOString(),
      });

    it('they are named, taken out before the push, and the rows come back; real deletes go out', async () => {
      const { a, b, stream } = await withCriteria();
      write(a.db, "DELETE FROM tasks_tasks WHERE id = 'T5'"); // a person's
      oldDeletes(
        a,
        AC,
        CRITERIA.map((id) => `uid-${id}`),
      );
      retitle(a, 'T4', 'edited since');
      settle(a);

      // Shown without changing anything.
      const journal = () => a.db.prepare('SELECT txn, idx, body FROM _sync_op').all();
      const before = journal();
      const found = unrecordedDeletes(a.db);
      expect(countDeletes(found)).toEqual([{ table: AC, rows: 19, why: 'missing' }]);
      expect(journal()).toEqual(before);

      const from = stream.segments.length;
      const out = await push(a, stream);
      await pull(b, stream);
      expect(criteria(b), 'B lost rows that nobody deleted').toBe(19);
      expect(out.heldDeletes).toEqual([{ table: AC, rows: 19, why: 'missing' }]);
      expect(unrecordedDeletes(a.db)).toEqual([]);
      expect(missingRows(a.db, 'project')).toMatchObject([{ table: AC, fetchable: true }]);
      expect(restoreOf(a, AC)[0]?.uids).toHaveLength(19);
      expect(repairOf(a).tables[0]).toMatchObject({ cleared: true, ledger: null });
      await settleAll(a, b, stream);
      expect(deletesIn(stream, from)).toEqual(['uid-T5']);
      for (const r of [a, b]) {
        expect([criteria(r), titleOf(r, 'T4'), titleOf(r, 'T5')]).toEqual([
          19,
          'edited since',
          undefined,
        ]);
      }
      expect(criteriaSum(a)).toBe(criteriaSum(b));

      // One that was meant is deleted again, by a person.
      write(a.db, `DELETE FROM ${AC} WHERE id = 'ac-19'`);
      await settleAll(a, b, stream);
      for (const r of [a, b]) expect(criteria(r)).toBe(18);
    });

    it('without undo the row comes back from the stream, with its clocks', async () => {
      const { a, b, stream } = await withCriteria();
      oldDeletes(a, AC, ['uid-ac-1']);
      a.db.exec('DELETE FROM _sync_row_undo; DELETE FROM _sync_undo');
      expect((await push(a, stream)).heldDeletes).toMatchObject([{ rows: 1 }]);
      expect(restoreOf(a, AC, await mergedState(stream))[0]?.uids).toEqual(['uid-ac-1']);
      const meta = (r: Replica) => {
        const { hlc, fhlc } = readRowMetaFull(r.db, AC, 'uid-ac-1') ?? {};
        return { hlc, fhlc };
      };
      expect(meta(a)).toEqual(meta(b));
      await settleAll(a, b, stream);
      expect(criteriaSum(a)).toBe(criteriaSum(b));
    });

    it('after a new replica id, one with an earlier real delete is sent; one without a sign is held', async () => {
      const { a, b, stream } = await withCriteria();
      write(a.db, "DELETE FROM tasks_tasks WHERE id = 'T5'");
      settle(a);
      // The old reconcile sent the real one again beside the missing one.
      a.db.exec("UPDATE _sync_row_meta SET deleted = 0 WHERE uid = 'uid-T5'");
      oldDeletes(a, 'tasks_tasks', ['uid-T5'], 'rebind');
      oldDeletes(a, AC, ['uid-ac-1'], 'rebind');
      expect(countDeletes(unrecordedDeletes(a.db))).toEqual([
        { table: AC, rows: 1, why: 'unknown' },
      ]);
      const from = stream.segments.length;
      await push(a, stream);
      expect([...new Set(deletesIn(stream, from))]).toEqual(['uid-T5']);
      await pull(b, stream);
      expect([criteria(b), titleOf(b, 'T5')]).toEqual([19, undefined]);
    });

    it('a package that holds them stops the push before it; a new replica id sends the rest', async () => {
      const { a, b, stream } = await withCriteria();
      oldDeletes(
        a,
        AC,
        CRITERIA.map((id) => `uid-${id}`),
      );
      retitle(a, 'T4', 'waits in the package');
      settle(a);
      const seg = packOld(a);
      retitle(b, 'T1', 'from B');
      await push(b, stream);
      const from = stream.segments.length;
      const refused = await pushStream(a.db, {
        scope: 'project',
        stream: STREAM,
        replica: replicaOf(a),
        project: null,
        sealer: (_seq, plaintext) => Buffer.from(plaintext),
        signTxn: (st, txn) => signTxn(KEYS[a.device], st, txn),
        upload: () => Promise.reject(new Error('nothing may be sent')),
        serverOffsetMs: 0,
        serverLastReplicaSeq: null,
        now: nextClock,
        env: {},
        allowUnreleased: true,
      });
      expect(refused).toMatchObject({ refusedKind: 'unrecorded-deletes', pushed: 0 });
      expect(refused.refused).toContain(`change package ${seg?.replicaSeq} of`);
      expect(refused.refused).toContain(`${AC} 19`);
      expect(refused.refused).toContain('cleo project link --rebind');
      expect(unrecordedDeletes(a.db).every((d) => d.packedIn === seg?.replicaSeq)).toBe(true);
      // Receiving goes on.
      await pull(a, stream);
      expect(titleOf(a, 'T1')).toBe('from B');

      const report = await (WAYS[1] as (typeof WAYS)[number]).change(a, stream);
      expect(report?.heldDeletes).toEqual([{ table: AC, rows: 19, why: 'missing' }]);
      expect(criteria(a)).toBe(19);
      await settleAll(a, b, stream);
      expect(deletesIn(stream, from)).toEqual([]);
      for (const r of [a, b]) {
        expect([criteria(r), titleOf(r, 'T4')]).toEqual([19, 'waits in the package']);
      }
      expect(criteriaSum(a)).toBe(criteriaSum(b));
      expect(repairOf(a).tables.every((t) => t.cleared)).toBe(true);
    });
  });

  it('a lost row with a secret comes back only with its secret (T16720)', async () => {
    const { a, b, stream } = await sharedRows();
    const secretKey = secretValuesKey(randomBytes(32));
    write(
      a.db,
      `INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
         VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
       INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
         VALUES ('appr-1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
    );
    await push(a, stream, await prepareSecretSeals(a.db, 'project', secretKey));
    await pull(b, stream, () => prepareSecretOpens(b.db, 'project', STREAM, secretKey));
    await pull(a, stream);
    const table = 'tasks_playbook_approvals';
    lose(a, table, "approval_id = 'appr-1'");
    const lost = repairOf(a).tables[0];
    expect(lost?.counts).toMatchObject({ missing: 1 });
    expect(lost?.reason).toMatch(/hold a secret .* stay missing here for now/);
    expect(lost?.reason).not.toMatch(/cloud sync`|delete/i);
    expect(missingRows(a.db, 'project')).toMatchObject([{ table, fetchable: false }]);
    expect(restoreOf(a, table), 'its secret was not proven').toEqual([]);
    const merged = await mergedState(stream, (db) =>
      prepareSecretOpens(db, 'project', STREAM, secretKey),
    );
    expect(restoreOf(a, table, merged), 'a state without this machine secrets').toEqual([]);
    expect(restoreOf(a, table, merged, true)).toHaveLength(1);
    const token = (r: Replica) => r.db.prepare(`SELECT token FROM ${table}`).get();
    expect(token(a)).toEqual({ token: 'tok-1' });
    expect(token(a)).toEqual(token(b));
  });

  it('a repair of a write made behind the journal beats neither a newer edit nor a reopen, and shows both', async () => {
    const { a, b, stream } = await sharedRows();
    settle(a);
    dropCaptureTriggers(a.db);
    a.db.exec(
      `UPDATE tasks_tasks SET title = 'behind the journal' WHERE id IN ('T1', 'T4');
       UPDATE tasks_tasks SET completed_at = '2026-12-26T00:00:00.000Z' WHERE id = 'T2';`,
    );
    installCaptureTriggers(a.db, 'project');
    retitle(b, 'T1', 'newer on B');
    write(
      b.db,
      "UPDATE tasks_tasks SET status = 'pending', completed_at = NULL WHERE id = 'T2'",
      by('tasks.reopen'),
    );
    markSuspect(a.db, 'project', ['tasks_tasks']);
    const report = repairSuspectTables(a.db, {
      scope: 'project',
      replica: replicaOf(a),
      env: {},
      allowUnreleased: true,
      now: nextClock,
    });
    expect(report.tables[0]?.counts.updates).toBe(3);
    await settleAll(a, b, stream);
    for (const r of [a, b]) {
      expect(titleOf(r, 'T1')).toBe('newer on B');
      expect(titleOf(r, 'T4'), 'nobody else changed it').toBe('behind the journal');
      expect(opened(r)).toMatchObject([{ id: 'T2', status: 'pending' }, {}, {}]);
      const shown = listConflicts(r.db, { stream: STREAM }).map((c) => c.uid);
      expect(shown).toEqual(expect.arrayContaining(['uid-T1', 'uid-T2']));
    }
  });
});

describe('natural-key brain rows replay across devices (T12895)', () => {
  it('memory links, release links and page edges reach B by derived uid, with the same counts and hashes', async () => {
    const NATURAL = ['brain_page_edges', 'brain_memory_links', 'tasks_brain_release_links'];
    const count = (db: DatabaseSync, t: string) =>
      (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
    const pick = (sums: Record<string, string>) =>
      Object.fromEntries(NATURAL.map((t) => [t, sums[t] ?? null]));
    const expectReplayed = (want: number[]) => {
      expect(NATURAL.map((t) => count(a.db, t))).toEqual(want);
      expect(NATURAL.map((t) => count(b.db, t))).toEqual(want);
      expect(pick(contentChecksums(b.db))).toEqual(pick(contentChecksums(a.db)));
      expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
    };
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
         VALUES ('T1', 'linked task', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1');
       INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type, created_at) VALUES
         ('observation', 'O-0a1b2c3d', 'T1', 'produced_by', '2026-10-10 09:00:00'),
         ('decision', 'D0001', 'T1', 'produced_by', '2026-10-10 09:00:01');
       INSERT INTO tasks_brain_release_links (brain_entry_id, release_id, link_type, created_at) VALUES
         ('O-0a1b2c3d', 'v2026.10.5', 'observed-in', '2026-10-10 09:01:00');
       INSERT INTO brain_page_edges (from_id, to_id, edge_type, created_at) VALUES
         ('task:T1', 'observation:O-0a1b2c3d', 'derived_from', '2026-10-10 09:02:00'),
         ('task:T1', 'symbol:src/a.ts#f', 'code_reference', '2026-10-10 09:02:01');`,
    );
    await push(a, stream);
    await pull(b, stream);
    expectReplayed([2, 2, 1]);

    write(
      a.db,
      `UPDATE brain_page_edges SET weight = 0.25 WHERE to_id = 'observation:O-0a1b2c3d';
       DELETE FROM brain_page_edges WHERE to_id = 'symbol:src/a.ts#f';
       DELETE FROM brain_memory_links WHERE memory_id = 'D0001';
       INSERT INTO tasks_brain_release_links (brain_entry_id, release_id, link_type, created_at) VALUES
         ('D0001', 'v2026.10.6', 'observed-in', '2026-10-10 09:03:00');`,
    );
    await push(a, stream);
    await pull(b, stream);
    expectReplayed([1, 1, 2]);
    expect(
      b.db.prepare("SELECT weight FROM brain_page_edges WHERE from_id = 'task:T1'").get(),
    ).toEqual({ weight: 0.25 });
  });
});

describe('project stickies and playbook approvals reach a second device (T12535)', () => {
  it('a sticky with its tag and a playbook run with its approval travel, and so do their later edits', async () => {
    const TABLES = [
      'brain_sticky_notes',
      'brain_sticky_tags',
      'tasks_playbook_runs',
      'tasks_playbook_approvals',
    ];
    const pick = (sums: Record<string, string>) =>
      Object.fromEntries(TABLES.map((t) => [t, sums[t] ?? null]));
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO brain_sticky_notes (id, content, tags_json, created_at, updated_at)
         VALUES ('SN-001', 'gate sticky', '["typed-rule"]', '2026-10-14 17:41:24', '2026-10-14 17:41:24');
       INSERT INTO brain_sticky_tags (sticky_id, tag) VALUES ('SN-001', 'typed-rule');
       INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
         VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
       INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
         VALUES ('appr-1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
    );
    // The resume token travels sealed (phase A, as `cloud sync` runs it).
    const secretKey = secretValuesKey(randomBytes(32));
    await push(a, stream, await prepareSecretSeals(a.db, 'project', secretKey));
    await pull(b, stream, () => prepareSecretOpens(b.db, 'project', STREAM, secretKey));
    expect(
      b.db.prepare("SELECT token FROM tasks_playbook_approvals WHERE approval_id = 'appr-1'").get(),
    ).toEqual({ token: 'tok-1' });
    for (const t of TABLES)
      expect(b.db.prepare(`SELECT count(*) AS n FROM "${t}"`).get(), t).toEqual({ n: 1 });
    expect(pick(contentChecksums(b.db))).toEqual(pick(contentChecksums(a.db)));

    write(
      a.db,
      `UPDATE brain_sticky_notes SET status = 'archived' WHERE id = 'SN-001';
       UPDATE tasks_playbook_approvals SET status = 'approved', approver = 'alice',
         approved_at = '2026-10-14 17:43:00' WHERE approval_id = 'appr-1';`,
    );
    await push(a, stream);
    await pull(b, stream);
    expect(b.db.prepare("SELECT status FROM brain_sticky_notes WHERE id = 'SN-001'").get()).toEqual(
      { status: 'archived' },
    );
    expect(
      b.db
        .prepare(
          "SELECT status, approver FROM tasks_playbook_approvals WHERE approval_id = 'appr-1'",
        )
        .get(),
    ).toEqual({ status: 'approved', approver: 'alice' });
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
    expect(conflictKeys(b.db)).toEqual([]);
  });
});

describe('a rewound delete of a sealed NOT NULL secret restores it (T12535)', () => {
  it('a run deleted on A while B adds an approval under it rebases on A without losing the token', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const secretKey = secretValuesKey(randomBytes(32));
    const pushSealed = async (r: Replica) =>
      push(r, stream, await prepareSecretSeals(r.db, 'project', secretKey));
    const pullOpened = (r: Replica) =>
      pull(r, stream, () => prepareSecretOpens(r.db, 'project', STREAM, secretKey));
    write(
      a.db,
      `INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
         VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
       INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
         VALUES ('ap1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
    );
    await pushSealed(a);
    await pullOpened(b);
    // deletePlaybookRun on A; concurrently B adds a second approval to the run.
    write(
      a.db,
      `DELETE FROM tasks_playbook_approvals WHERE run_id = 'run-1';
       DELETE FROM tasks_playbook_runs WHERE run_id = 'run-1';`,
    );
    write(
      b.db,
      `INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
         VALUES ('ap2', 'run-1', 'gate-2', 'tok-2', '2026-10-14 17:43:00');`,
    );
    await pushSealed(a);
    await pushSealed(b);
    // The pull rebases A: its delete of ap1 is rewound (ap1 re-inserted with
    // its token) and replayed. It used to throw NOT NULL on the token.
    await pullOpened(a);
    await pullOpened(b);
    for (const r of [a, b])
      expect(
        r.db
          .prepare("SELECT count(*) AS n FROM tasks_playbook_approvals WHERE approval_id = 'ap1'")
          .get(),
      ).toEqual({ n: 0 });
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });
});

describe('a store moved through an unencrypted bundle keeps its unsent edits (T12535)', () => {
  for (const concurrent of [false, true])
    it(`A's offline edits reach B through C, and no redacted secret is overwritten${concurrent ? ' (B edits concurrently)' : ''}`, async () => {
      const { a, b } = await twoDevices();
      const stream = fakeStream();
      const secretKey = secretValuesKey(randomBytes(32));
      const pushSealed = async (r: Replica) =>
        push(r, stream, await prepareSecretSeals(r.db, 'project', secretKey));
      const pullOpened = (r: Replica) =>
        pull(r, stream, () => prepareSecretOpens(r.db, 'project', STREAM, secretKey));
      write(
        a.db,
        `INSERT INTO brain_sticky_notes (id, content, tags_json, created_at, updated_at) VALUES
           ('SN-100', 'v1', '[]', '2026-10-14 17:41:24', '2026-10-14 17:41:24'),
           ('SN-101', 'w1', '[]', '2026-10-14 17:41:25', '2026-10-14 17:41:25');
         INSERT INTO tasks_playbook_runs (run_id, playbook_name, playbook_hash, started_at)
           VALUES ('run-1', 'rcasd', 'hash-1', '2026-10-14 17:42:00');
         INSERT INTO tasks_playbook_approvals (approval_id, run_id, node_id, token, requested_at)
           VALUES ('ap1', 'run-1', 'gate', 'tok-1', '2026-10-14 17:42:01');`,
      );
      await pushSealed(a);
      await pullOpened(b);
      await pullOpened(a);
      // Offline on A, never sealed: an edit, an insert, and an approval decided
      // with a re-minted token (the secret column changed too).
      write(
        a.db,
        `UPDATE brain_sticky_notes SET content = 'A-offline-edit' WHERE id = 'SN-100';
         INSERT INTO brain_sticky_notes (id, content, tags_json, created_at, updated_at)
           VALUES ('SN-200', 'A-offline-new', '[]', '2026-10-14 18:00:00', '2026-10-14 18:00:00');
         UPDATE tasks_playbook_approvals SET status = 'approved', token = 'tok-1b' WHERE approval_id = 'ap1';`,
      );
      if (concurrent) {
        write(b.db, `UPDATE brain_sticky_notes SET content = 'B-edit-101' WHERE id = 'SN-101';`);
        await pushSealed(b);
      }
      const bundle = join(dir, 'move.cleobundle.tar.gz');
      await exportPortableBundle({
        scope: 'project',
        projectRoot: join(dir, 'a'),
        outputPath: bundle,
        label: 'move',
      });
      mkdirSync(join(dir, 'c'), { recursive: true });
      await importPortableBundle({
        bundlePath: bundle,
        target: join(dir, 'c'),
        cwd: join(dir, 'c'),
        force: true,
        cleoHome: join(dir, 'cleo'),
      });
      const c = await open('c', 'dev-a');
      // The copy reconcile (rule 1 seals the live captures one by one, T16418).
      mkdirSync(join(dir, 'scratch'), { recursive: true });
      const merged = getDualScopeNativeDb(
        await openDualScopeDbAtPath('project', join(dir, 'scratch', 'cleo.db'), undefined, {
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
        now: nextClock,
        env: {},
        seal: () => {},
        openSecrets: () => prepareSecretOpens(merged, 'project', STREAM, secretKey),
      });
      expect(pulled.refused).toBeNull();
      reconcileCopy(c.db, merged, {
        scope: 'project',
        stream: STREAM,
        mergedCursor: readStreamCursor(merged, STREAM) ?? START,
        now: nextClock,
      });
      await pushSealed(c);
      await pullOpened(b);
      const notes = 'SELECT id, content FROM brain_sticky_notes ORDER BY id';
      const want = [
        { id: 'SN-100', content: 'A-offline-edit' },
        { id: 'SN-101', content: concurrent ? 'B-edit-101' : 'w1' },
        { id: 'SN-200', content: 'A-offline-new' },
      ];
      expect(b.db.prepare(notes).all()).toEqual(want);
      expect(c.db.prepare(notes).all()).toEqual(want);
      // The decision travels; the token the bundle redacted is never sent as
      // a NULL or empty value over B's.
      expect(
        b.db
          .prepare("SELECT status, token FROM tasks_playbook_approvals WHERE approval_id = 'ap1'")
          .get(),
      ).toEqual({ status: 'approved', token: 'tok-1' });
    });
});

describe('docs reach a second device (T12919)', () => {
  const BODY = '# Gate doc\n\nline one\n';
  const sha = (body: string) => createHash('sha256').update(body).digest('hex');
  const SHA = sha(BODY);
  const NEXT_SHA = sha(`${BODY}v2\n`);
  const json = (s: string) =>
    JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: s, size: BODY.length });
  let clockMs = Date.parse('2026-10-14T18:00:00.000Z');

  /** The UNIQUE indexes real stores carry (twin collapse, twin-collapse.ts). */
  function uniqueDocIndexes(db: DatabaseSync): string[] {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_docs_attachments_slug ON docs_attachments (slug) WHERE slug IS NOT NULL;
             CREATE UNIQUE INDEX IF NOT EXISTS uniq_docs_attachments_sha256 ON docs_attachments (sha256);`);
    return (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'uniq_docs_attachments_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
  }

  /** Add a doc with one ref, as `docs add` writes them (a random local id). */
  function addDoc(db: DatabaseSync, id: string, s: string, slug: string | null, owner: string) {
    const at = new Date(++clockMs).toISOString();
    write(
      db,
      `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, slug, type)
         VALUES ('${id}', '${s}', '${json(s)}', '${at}', 1, ${slug === null ? 'NULL' : `'${slug}'`}, 'note');
       INSERT INTO docs_attachment_refs (attachment_id, owner_type, owner_id, attached_at)
         VALUES ('${id}', 'task', '${owner}', '${at}');`,
    );
  }

  /** Every doc row without its local id, by content address. */
  const docs = (db: DatabaseSync) =>
    db
      .prepare(
        'SELECT sha256, slug, lifecycle_status, uid, ' +
          '(SELECT s.sha256 FROM docs_attachments s WHERE s.id = d.superseded_by) AS superseded_by_sha ' +
          'FROM docs_attachments d ORDER BY sha256',
      )
      .all();
  /** Every ref, with its doc named by content address (the local id differs per device). */
  const refs = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT d.sha256, r.owner_type, r.owner_id, r.uid FROM docs_attachment_refs r
           LEFT JOIN docs_attachments d ON d.id = r.attachment_id ORDER BY r.uid`,
      )
      .all();
  const docConflicts = (db: DatabaseSync, kind: string) =>
    listConflicts(db, { stream: STREAM }).filter(
      (c) => c.table.startsWith('docs_') && c.kind === kind,
    );
  const pick = (s: Record<string, string>) => [s.docs_attachments, s.docs_attachment_refs];

  /** A adds a doc and its successor draft, B pulls them. */
  async function docOnBoth() {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) uniqueDocIndexes(r.db);
    addDoc(a.db, 'doc-1', SHA, 'gate-doc', 'T1');
    addDoc(a.db, 'doc-2', NEXT_SHA, null, 'T1');
    mkdirSync(join(dir, 'a', '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', SHA), BODY);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream); // own echo
    return { a, b, stream };
  }

  it('the doc row and its ref travel with their uids; docs list and fetch resolve it on B', async () => {
    const { a, b } = await docOnBoth();
    expect(docs(b.db)).toEqual(docs(a.db));
    expect(docs(b.db)).toHaveLength(2);
    expect(refs(b.db)).toEqual(refs(a.db));
    expect(pick(contentChecksums(b.db))).toEqual(pick(contentChecksums(a.db)));

    const model = new DocsReadModel({ projectRoot: join(dir, 'b') });
    const listed = await model.listProjectDocs();
    expect(listed.map((d) => d.slug)).toContain('gate-doc');
    // Segments carry no bytes (they travel as stream blobs, T13721): fetch
    // names the doc and says its content is missing, never a fabricated body.
    const missing = await model.fetchDecoded('gate-doc');
    expect(missing).toMatchObject({ ok: false, reason: 'no-content' });
    // Once the content-addressed bytes land (a vault restore carries them,
    // T13704), the synced row serves them.
    mkdirSync(join(dir, 'b', '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(dir, 'b', '.cleo', 'blobs', 'blobs', SHA), BODY);
    expect(await model.fetchDecoded('gate-doc')).toMatchObject({ ok: true, content: BODY });
  });

  it('a concurrent lifecycle transition converges: superseded absorbs a later accept (docs.lifecycle.transitions)', async () => {
    const { a, b, stream } = await docOnBoth();
    write(
      a.db,
      `UPDATE docs_attachments SET lifecycle_status = 'superseded',
         superseded_by = (SELECT id FROM docs_attachments WHERE sha256 = '${NEXT_SHA}')
       WHERE sha256 = '${SHA}'`,
    );
    await push(a, stream);
    // B has not seen A's supersession; its accept carries the later HLC.
    write(
      b.db,
      `UPDATE docs_attachments SET lifecycle_status = 'accepted' WHERE sha256 = '${SHA}'`,
    );
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    expect(docs(b.db)).toEqual(docs(a.db));
    expect(docs(a.db)[SHA < NEXT_SHA ? 0 : 1]).toMatchObject({
      sha256: SHA,
      lifecycle_status: 'superseded',
      superseded_by_sha: NEXT_SHA,
    });
  });

  it('the same bytes added on both devices become one doc; no row, ref or blob owner is lost', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) expect(uniqueDocIndexes(r.db)).toHaveLength(2);
    // The same repo ADR backfilled on each machine, each with its own random id.
    addDoc(a.db, 'id-a', SHA, 'adr-001', 'T1');
    addDoc(b.db, 'id-b', SHA, 'adr-001', 'T2');
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      expect(docs(r.db)).toHaveLength(1);
      // Both owners keep their ref, each pointing at the one doc.
      expect(
        (refs(r.db) as Array<{ sha256: string; owner_id: string }>)
          .map((x) => [x.sha256, x.owner_id])
          .sort(),
      ).toEqual([
        [SHA, 'T1'],
        [SHA, 'T2'],
      ]);
      expect(docConflicts(r.db, 'guard')).toEqual([]);
    }
    // Each device keeps its own local id for its own row.
    expect(a.db.prepare('SELECT id FROM docs_attachments').get()).toEqual({ id: 'id-a' });
    expect(b.db.prepare('SELECT id FROM docs_attachments').get()).toEqual({ id: 'id-b' });
    expect(docs(b.db)).toEqual(docs(a.db));
    expect(refs(b.db)).toEqual(refs(a.db));
  });

  it('two different docs under one slug both survive: the greater uid yields the slug on both devices', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) expect(uniqueDocIndexes(r.db)).toHaveLength(2);
    addDoc(a.db, 'id-a', SHA, 'adr-001', 'T1');
    addDoc(b.db, 'id-b', NEXT_SHA, 'adr-001', 'T2');
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const atA = docs(a.db) as Array<{ sha256: string; slug: string; uid: string }>;
    expect(atA).toHaveLength(2);
    expect(docs(b.db)).toEqual(atA);
    const [keeps, yields] = [...atA].sort((x, y) => x.uid.localeCompare(y.uid));
    expect(keeps?.slug).toBe('adr-001');
    expect(yields?.slug).toBe(`adr-001-${yields?.uid.replaceAll('-', '').slice(-8)}`);
    expect(refs(b.db)).toEqual(refs(a.db));
    expect(refs(a.db)).toHaveLength(2);
    for (const r of [a, b]) {
      expect(docConflicts(r.db, 'guard')).toEqual([]);
      expect(docConflicts(r.db, 'key-collision').map((c) => c.uid)).toEqual([yields?.uid]);
    }
  });

  it('a pre-collapse store holding duplicate sha256 rows still fills: the duplicate keeps a NULL uid', async () => {
    const a = await open('a', 'dev-a');
    // Before the twin collapse dedupes them, the twin may hold one sha256 twice.
    dropCaptureTriggers(a.db);
    a.db.exec(`DROP INDEX IF EXISTS uniq_docs_attachments_sha256;
      INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count)
        VALUES ('dup-1', '${SHA}', '${json(SHA)}', '2026-10-01T00:00:00.000Z', 1),
               ('dup-2', '${SHA}', '${json(SHA)}', '2026-10-02T00:00:00.000Z', 1);
      UPDATE docs_attachments SET uid = NULL;`);
    const report = prepareRowIdentity(a.db, 'project');
    expect(report?.filled.docs_attachments).toBe(1);
    expect(report?.unfilled.docs_attachments).toBe(1);
    expect(
      a.db.prepare('SELECT count(*) AS n FROM docs_attachments WHERE uid IS NOT NULL').get(),
    ).toEqual({ n: 1 });
  });

  it('a deref racing an attach never leaves a silent orphan ref', async () => {
    const { a, b, stream } = await docOnBoth();
    // A derefs the last owner: the ref, then the doc (ref_count 0).
    write(
      a.db,
      `DELETE FROM docs_attachment_refs WHERE attachment_id = 'doc-2';
       DELETE FROM docs_attachments WHERE id = 'doc-2';`,
    );
    await push(a, stream);
    // B, offline, attaches the same doc to another task.
    const local = (
      b.db.prepare(`SELECT id FROM docs_attachments WHERE sha256 = '${NEXT_SHA}'`).get() as {
        id: string;
      }
    ).id;
    write(
      b.db,
      `INSERT INTO docs_attachment_refs (attachment_id, owner_type, owner_id, attached_at)
         VALUES ('${local}', 'task', 'T9', '2026-10-14T19:00:00.000Z');
       UPDATE docs_attachments SET ref_count = 2 WHERE id = '${local}';`,
    );
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const orphans = (db: DatabaseSync) =>
      db
        .prepare(
          'SELECT count(*) AS n FROM docs_attachment_refs r WHERE NOT EXISTS (SELECT 1 FROM docs_attachments d WHERE d.id = r.attachment_id)',
        )
        .get();
    // A never writes the late ref onto the deleted doc: it records a dangling ref.
    expect(orphans(a.db)).toEqual({ n: 0 });
    expect(docConflicts(a.db, 'dangling-ref').length).toBeGreaterThan(0);
    expect(orphans(b.db)).toEqual({ n: 0 });
    expect(docs(b.db)).toEqual(docs(a.db));
    expect(refs(b.db)).toEqual(refs(a.db));
  });

  for (const firstPull of ['b', 'a'] as const) {
    it(`concurrent first docs updates on both devices converge with no FK failure, ${firstPull} pulling first (T13868)`, async () => {
      const storageKey = `${SHA.slice(0, 2)}/${SHA.slice(2)}.md`;
      const blobJson = JSON.stringify({
        kind: 'blob',
        sha256: SHA,
        storageKey,
        mime: 'text/markdown',
        size: BODY.length,
      });
      const { a, b } = await twoDevices();
      const stream = fakeStream();
      for (const r of [a, b]) uniqueDocIndexes(r.db);
      const at = new Date(++clockMs).toISOString();
      write(
        a.db,
        `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, slug, type)
           VALUES ('doc-1', '${SHA}', '${blobJson}', '${at}', 0, 'gate-crdt', 'note');`,
      );
      await push(a, stream);
      await pull(b, stream);
      await pull(a, stream);
      // `docs add` left the bytes on A; a vault restore or bytes pull puts them on B.
      for (const name of ['a', 'b']) {
        const p = join(dir, name, '.cleo', 'attachments', 'sha256', storageKey);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, BODY);
      }
      // Each device makes its FIRST text update of the doc before seeing the other's.
      for (const [r, name] of [
        [a, 'a'],
        [b, 'b'],
      ] as const) {
        vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo')); // the update's native handle is the ambient project
        const out = await updateDocBySlug(join(dir, name), {
          slug: 'gate-crdt',
          content: `${BODY}edit from ${name}\n`,
          attachedBy: `agent-${name}`,
        });
        expect(out.ok, `${name}: ${JSON.stringify(out)}`).toBe(true);
        await push(r, stream);
      }
      vi.stubEnv('CLEO_DIR', undefined);
      const order = firstPull === 'b' ? [b, a] : [a, b];
      for (const r of order) await pull(r, stream);
      for (const r of order) await pull(r, stream);
      for (const r of [a, b]) {
        expect(inboxCounts(r.db, STREAM), r.device).not.toHaveProperty('staged');
        expect(r.db.prepare('PRAGMA foreign_key_check').all(), r.device).toEqual([]);
      }
      const docState = (r: Replica) => ({
        doc: r.db.prepare('SELECT uid, slug FROM conduit_attachments ORDER BY uid').all(),
        versions: r.db
          .prepare('SELECT uid, attachment_uid FROM conduit_attachment_versions ORDER BY uid')
          .all(),
        head: r.db
          .prepare('SELECT attachment_uid, head_version_uid FROM conduit_doc_heads ORDER BY uid')
          .all(),
      });
      expect(docState(a).doc).toHaveLength(1);
      expect(docState(b)).toEqual(docState(a));
    }, 120_000);
  }

  it('concurrent successor updates keep lineage, graph and doctor on the doc identity (T14565, T14580 AC2)', async () => {
    const OLD_SHA = sha('# Old gate doc\n');
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) uniqueDocIndexes(r.db);
    // The predecessor has no identity (never updated or migrated).
    addDoc(a.db, 'doc-old', OLD_SHA, 'gate-old', 'T1');
    addDoc(a.db, 'doc-new', SHA, 'gate-new', 'T1');
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    for (const name of ['a', 'b']) {
      mkdirSync(join(dir, name, '.cleo', 'blobs', 'blobs'), { recursive: true });
      writeFileSync(join(dir, name, '.cleo', 'blobs', 'blobs', SHA), BODY);
    }
    vi.stubEnv('CLEO_DIR', join(dir, 'a', '.cleo'));
    await supersedeDoc(join(dir, 'a'), { oldSlug: 'gate-old', newSlug: 'gate-new' });
    vi.stubEnv('CLEO_DIR', undefined);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);

    // Each device writes a new version of the successor before seeing the other's.
    for (const [r, name] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo'));
      const out = await updateDocBySlug(join(dir, name), {
        slug: 'gate-new',
        content: `${BODY}edit from ${name}\n`,
        attachedBy: `agent-${name}`,
      });
      expect(out.ok, `${name}: ${JSON.stringify(out)}`).toBe(true);
      await push(r, stream);
    }
    vi.stubEnv('CLEO_DIR', undefined);
    for (const r of [b, a]) await pull(r, stream);
    for (const r of [b, a]) await pull(r, stream);

    // The registry converges, and one of the two version rows yielded the
    // slug: the old doc's pointer was merged by last write and can name it.
    expect(docs(b.db)).toEqual(docs(a.db));
    const { readDocLineage } = await import('../../../docs/lineage.js');
    const { rebuildDocsWikilinks, getDocsWikilinks } = await import('../../../docs/wikilinks.js');
    const { buildDocProvenanceGraph } = await import('../../../docs/build-provenance-graph.js');
    const { runDocsDoctor } = await import('../../../docs/doctor.js');
    for (const [r, name] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      expect(inboxCounts(r.db, STREAM), r.device).not.toHaveProperty('staged');
      expect(r.db.prepare('PRAGMA foreign_key_check').all(), r.device).toEqual([]);
      const root = join(dir, name);
      vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
      // The edge resolves to the doc on both devices, never to a version row
      // or to the `<slug>-<8 hex>` key the yielding row was renamed to.
      expect(await readDocLineage(root, 'gate-old'), r.device).toMatchObject({
        lifecycleStatus: 'superseded',
        supersededBy: 'gate-new',
        currentSlug: 'gate-new',
      });
      expect(await readDocLineage(root, 'gate-new'), r.device).toMatchObject({
        supersedes: 'gate-old',
        supersededBy: null,
        predecessors: ['gate-old'],
      });
      await rebuildDocsWikilinks({ projectRoot: root });
      const out = await getDocsWikilinks('gate-old', { direction: 'out', projectRoot: root });
      expect(
        out.filter((e) => e.relation === 'superseded-by').map((e) => e.toSlug),
        r.device,
      ).toEqual(['gate-new']);
      const graph = await buildDocProvenanceGraph({ root: 'gate-old', projectRoot: root });
      expect(
        graph.edges.filter((e) => e.relation === 'superseded-by'),
        r.device,
      ).toContainEqual(expect.objectContaining({ from: 'gate-old', to: 'gate-new' }));
      for (const graphRoot of ['gate-old', 'T1']) {
        const read = await buildDocProvenanceGraph({ root: graphRoot, projectRoot: root });
        expect(
          read.nodes
            .filter((n) => n.kind === 'doc')
            .map((n) => n.id)
            .sort(),
          r.device,
        ).toEqual(['gate-new', 'gate-old']);
      }
      const checked = await runDocsDoctor(root, {});
      expect(
        checked.report.diagnostics.find((d) => d.kind === 'wikilinks-drift'),
        r.device,
      ).toMatchObject({ count: 0 });
      vi.stubEnv('CLEO_DIR', undefined);
    }
  }, 120_000);

  it('updates of a successor keep the supersession on both devices (T14565)', async () => {
    const OLD_SHA = sha('# Old gate doc\n');
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) uniqueDocIndexes(r.db);
    addDoc(a.db, 'doc-old', OLD_SHA, 'gate-old', 'T1');
    addDoc(a.db, 'doc-new', SHA, 'gate-new', 'T1');
    mkdirSync(join(dir, 'a', '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', SHA), BODY);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);

    // A supersedes, then writes two new versions of the successor: each one
    // moves the slug to a new registry row.
    vi.stubEnv('CLEO_DIR', join(dir, 'a', '.cleo')); // the update's native handle is the ambient project
    await supersedeDoc(join(dir, 'a'), { oldSlug: 'gate-old', newSlug: 'gate-new' });
    for (const edit of ['v2', 'v3']) {
      const out = await updateDocBySlug(join(dir, 'a'), {
        slug: 'gate-new',
        content: `${BODY}${edit}\n`,
        attachedBy: 'agent-a',
      });
      expect(out.ok, JSON.stringify(out)).toBe(true);
    }
    vi.stubEnv('CLEO_DIR', undefined);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);

    /** Both ends of the edge, each pointer resolved to the slug of the row it names. */
    const edge = (db: DatabaseSync) =>
      db
        .prepare(
          `SELECT d.slug, d.lifecycle_status,
                  (SELECT s.slug FROM docs_attachments s WHERE s.id = d.supersedes) AS supersedes_slug,
                  (SELECT s.slug FROM docs_attachments s WHERE s.id = d.superseded_by) AS superseded_by_slug
             FROM docs_attachments d WHERE d.slug IS NOT NULL ORDER BY d.slug`,
        )
        .all();
    for (const r of [a, b]) {
      expect(edge(r.db), r.device).toEqual([
        {
          slug: 'gate-new',
          lifecycle_status: 'draft',
          supersedes_slug: 'gate-old',
          superseded_by_slug: null,
        },
        {
          slug: 'gate-old',
          lifecycle_status: 'superseded',
          supersedes_slug: null,
          superseded_by_slug: 'gate-new',
        },
      ]);
      expect(inboxCounts(r.db, STREAM), r.device).not.toHaveProperty('staged');
      expect(r.db.prepare('PRAGMA foreign_key_check').all(), r.device).toEqual([]);
    }
    expect(docs(b.db)).toEqual(docs(a.db));
  }, 120_000);

  describe('a section state of an older version never undoes a synced text (T16725)', () => {
    const doc = (alpha: string, beta: string) =>
      `# Gate doc\n\nintro\n\n## Alpha\n\n${alpha}\n\n## Beta\n\n${beta}\n`;

    /** One `docs update` of the doc on a device. */
    async function edit(name: string, content: string, baseVersionUid?: string) {
      vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo'));
      const out = await updateDocBySlug(join(dir, name), {
        slug: 'gate-sections',
        content,
        attachedBy: `agent-${name}`,
        ...(baseVersionUid !== undefined ? { baseVersionUid } : {}),
      });
      vi.stubEnv('CLEO_DIR', undefined);
      expect(out.ok, `${name}: ${JSON.stringify(out)}`).toBe(true);
    }

    /** The doc's current version on a device: its uid, its text and its conflicts. */
    function current(r: Replica, name: string) {
      const row = r.db
        .prepare(
          `SELECT h.head_version_uid AS uid, h.conflict_count AS conflicts, v.content_hash AS hash
             FROM conduit_doc_heads h
             JOIN conduit_attachment_versions v ON v.uid = h.head_version_uid`,
        )
        .get() as { uid: string; conflicts: number; hash: string };
      return {
        uid: row.uid,
        conflicts: row.conflicts,
        text: readFileSync(join(dir, name, '.cleo', 'blobs', 'blobs', row.hash), 'utf8'),
      };
    }

    /** The doc bytes of one device reach another, as the bytes pull brings them. */
    const copyBytes = (from: string, to: string) =>
      cpSync(join(dir, from, '.cleo', 'blobs'), join(dir, to, '.cleo', 'blobs'), {
        recursive: true,
      });

    /** B edited Alpha, A replaced that text, and B has pulled A's version. */
    async function syncedOverOlderState() {
      const { a, b } = await twoDevices();
      const stream = fakeStream();
      for (const r of [a, b]) uniqueDocIndexes(r.db);
      const v0 = doc('alpha 0', 'beta 0');
      addDoc(a.db, 'doc-1', sha(v0), 'gate-sections', 'T1');
      mkdirSync(join(dir, 'a', '.cleo', 'blobs', 'blobs'), { recursive: true });
      writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', sha(v0)), v0);
      await push(a, stream);
      await pull(b, stream);
      await pull(a, stream);
      copyBytes('a', 'b');

      await edit('b', doc('alpha from B', 'beta 0'));
      const older = current(b, 'b');
      await push(b, stream);
      await pull(a, stream);
      await pull(b, stream);
      copyBytes('b', 'a');
      expect(current(a, 'a')).toEqual(older);

      await edit('a', doc('alpha from A', 'beta 0'));
      await push(a, stream);
      await pull(a, stream);
      return { a, b, stream, older };
    }

    /** B's store after it pulled A's version. */
    async function pulledOnB() {
      const s = await syncedOverOlderState();
      await pull(s.b, s.stream);
      copyBytes('a', 'b');
      expect(current(s.b, 'b')).toEqual(current(s.a, 'a'));
      expect(current(s.b, 'b').text).toBe(doc('alpha from A', 'beta 0'));
      return s;
    }

    for (const declared of [false, true]) {
      const how = declared ? 'with a declared base' : 'without a base';
      it(`an edit of another section keeps the synced one, ${how}`, async () => {
        const { a, b, stream } = await pulledOnB();
        const base = declared ? current(b, 'b').uid : undefined;
        await edit('b', doc('alpha from A', 'beta from B'), base);
        expect(current(b, 'b')).toMatchObject({
          text: doc('alpha from A', 'beta from B'),
          conflicts: 0,
        });
        await push(b, stream);
        await pull(a, stream);
        copyBytes('b', 'a');
        expect(current(a, 'a')).toEqual(current(b, 'b'));
      }, 120_000);

      it(`an edit of the synced section lands without a conflict, ${how}`, async () => {
        const { b } = await pulledOnB();
        const base = declared ? current(b, 'b').uid : undefined;
        await edit('b', doc('alpha rewritten on B', 'beta 0'), base);
        expect(current(b, 'b')).toMatchObject({
          text: doc('alpha rewritten on B', 'beta 0'),
          conflicts: 0,
        });
      }, 120_000);
    }

    it('a section kept from the synced version does not make its older state current', async () => {
      const { b, older } = await pulledOnB();
      // Written against B's own older version: Alpha is deleted there, so A's text is kept.
      await edit('b', '# Gate doc\n\nintro\n\n## Beta\n\nbeta 0\n', older.uid);
      expect(current(b, 'b')).toMatchObject({
        text: doc('alpha from A', 'beta 0'),
        conflicts: 1,
      });
      await edit('b', doc('alpha from A', 'beta from B'));
      expect(current(b, 'b').text).toBe(doc('alpha from A', 'beta from B'));
    }, 120_000);

    it('an older state that an earlier release marked as current does not count', async () => {
      const { b } = await pulledOnB();
      b.db.prepare('UPDATE section_crdt_states SET base_version_uid = ?').run(current(b, 'b').uid);
      await edit('b', doc('alpha from A', 'beta from B'));
      expect(current(b, 'b')).toMatchObject({
        text: doc('alpha from A', 'beta from B'),
        conflicts: 0,
      });
    }, 120_000);

    it('a store restored from a backup keeps the newer version it caught up with', async () => {
      const { a, b, stream } = await syncedOverOlderState();
      // B's copy from before A's version, restored on a new disk.
      const bundle = join(dir, 'restore.cleobundle.tar.gz');
      await exportPortableBundle({
        scope: 'project',
        projectRoot: join(dir, 'b'),
        outputPath: bundle,
        label: 'restore',
      });
      mkdirSync(join(dir, 'c'), { recursive: true });
      await importPortableBundle({
        bundlePath: bundle,
        target: join(dir, 'c'),
        cwd: join(dir, 'c'),
        force: true,
        cleoHome: join(dir, 'cleo'),
      });
      const c = await open('c', 'dev-b');
      expect(
        c.db
          .prepare("SELECT count(*) AS n FROM section_crdt_states WHERE section_id = 'h-alpha'")
          .get(),
      ).toEqual({ n: 1 });
      mkdirSync(join(dir, 'scratch'), { recursive: true });
      const merged = getDualScopeNativeDb(
        await openDualScopeDbAtPath('project', join(dir, 'scratch', 'cleo.db'), undefined, {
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
        now: nextClock,
        env: {},
        seal: () => {},
      });
      expect(pulled.refused).toBeNull();
      reconcileCopy(c.db, merged, {
        scope: 'project',
        stream: STREAM,
        mergedCursor: readStreamCursor(merged, STREAM) ?? START,
        now: nextClock,
      });
      copyBytes('a', 'c');
      expect(current(c, 'c')).toEqual(current(a, 'a'));

      // Through the section write path itself: `docs update` does not find the slug here,
      // because the reconcile leaves out A's registry row while B's old one holds it (T16721).
      vi.stubEnv('CLEO_DIR', join(dir, 'c', '.cleo'));
      await projectDocUpdateThroughSections(join(dir, 'c'), {
        slug: 'gate-sections',
        authorAgentId: 'agent-c',
        content: doc('alpha from A', 'beta from C'),
      });
      vi.stubEnv('CLEO_DIR', undefined);
      expect(current(c, 'c')).toMatchObject({
        text: doc('alpha from A', 'beta from C'),
        conflicts: 0,
      });
    }, 120_000);
  });

  describe('a doc two devices changed before they synced keeps both changes (T16726)', () => {
    const SLUG = 'gate-both';
    const doc = (alpha: string, beta: string) =>
      `# Gate doc\n\nintro\n\n## Alpha\n\n${alpha}\n\n## Beta\n\n${beta}\n`;
    const since = () => new Date(0).toISOString();

    async function edit(name: string, content: string, baseVersionUid?: string) {
      vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo'));
      const out = await updateDocBySlug(join(dir, name), {
        slug: SLUG,
        content,
        attachedBy: `agent-${name}`,
        ...(baseVersionUid !== undefined ? { baseVersionUid } : {}),
      });
      vi.stubEnv('CLEO_DIR', undefined);
      expect(out.ok, `${name}: ${JSON.stringify(out)}`).toBe(true);
    }

    async function merge(r: Replica, name: string) {
      vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo'));
      const report = await mergeDivergedDocs(join(dir, name), r.db, STREAM, since());
      vi.stubEnv('CLEO_DIR', undefined);
      return report;
    }

    async function read(name: string) {
      vi.stubEnv('CLEO_DIR', join(dir, name, '.cleo'));
      const out = await new DocsReadModel({ projectRoot: join(dir, name) }).fetchDecoded(SLUG);
      vi.stubEnv('CLEO_DIR', undefined);
      return out.ok ? out.content : out;
    }

    const head = (r: Replica) =>
      r.db
        .prepare(
          'SELECT head_version_uid AS uid, head_hlc, conflict_count AS conflicts, last_conflict_json AS last, updated_at FROM conduit_doc_heads',
        )
        .get() as { uid: string; conflicts: number; last: string | null };
    const openOnHeads = (r: Replica) =>
      listConflicts(r.db, { open: true, stream: STREAM }).filter(
        (c) => c.table === 'conduit_doc_heads',
      ).length;
    const copyBytes = (from: string, to: string) =>
      cpSync(join(dir, from, '.cleo', 'blobs'), join(dir, to, '.cleo', 'blobs'), {
        recursive: true,
      });

    /** One doc on both devices, then an edit on each that the other has not seen. */
    async function diverged(onA: string, onB: string) {
      const { a, b } = await twoDevices();
      const stream = fakeStream();
      for (const r of [a, b]) uniqueDocIndexes(r.db);
      const v0 = doc('alpha 0', 'beta 0');
      addDoc(a.db, 'doc-1', sha(v0), SLUG, 'T1');
      mkdirSync(join(dir, 'a', '.cleo', 'blobs', 'blobs'), { recursive: true });
      writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', sha(v0)), v0);
      await edit('a', doc('alpha 1', 'beta 1'));
      await push(a, stream);
      await pull(b, stream);
      await pull(a, stream);
      copyBytes('a', 'b');
      await edit('a', onA);
      await edit('b', onB);
      await push(a, stream);
      await push(b, stream);
      return { a, b, stream };
    }

    for (const first of ['a', 'b'] as const) {
      it(`changes in different sections are both in the text on both devices, ${first} first`, async () => {
        const { a, b, stream } = await diverged(
          doc('alpha from A', 'beta 1'),
          doc('alpha 1', 'beta from B'),
        );
        const both = { a, b };
        const order = first === 'a' ? (['a', 'b'] as const) : (['b', 'a'] as const);
        // Each merges on its own, before it has seen the other's merge.
        for (const name of order) await pull(both[name], stream);
        expect(await merge(both[order[0]], order[0])).toMatchObject({ waiting: 1 });
        copyBytes('a', 'b');
        copyBytes('b', 'a');
        for (const name of order) {
          expect(await merge(both[name], name)).toEqual({
            merged: 1,
            conflicted: 0,
            waiting: 0,
            failed: [],
          });
        }
        const before = new Set(listConflicts(a.db).map((c) => c.id));
        for (const name of order) await push(both[name], stream);
        for (const name of order) await pull(both[name], stream);
        for (const name of order) await merge(both[name], name);
        for (const [name, r] of Object.entries(both)) {
          expect(await read(name), name).toBe(doc('alpha from A', 'beta from B'));
          expect(head(r).conflicts, name).toBe(0);
          expect(openOnHeads(r), name).toBe(0);
          expect(r.db.prepare('PRAGMA foreign_key_check').all(), name).toEqual([]);
          expect(
            r.db
              .prepare(
                'SELECT count(*) AS n FROM docs_attachment_refs r JOIN docs_attachments d ON d.id = r.attachment_id WHERE d.slug = ?',
              )
              .get(SLUG),
            name,
          ).toEqual({ n: 1 });
        }
        expect(head(b)).toEqual(head(a));
        // Two devices that made one merge each wrote one thing: nothing new to decide.
        expect(
          listConflicts(a.db)
            .filter((c) => !before.has(c.id))
            .map((c) => [c.kind, c.table, c.columns, c.local, c.incoming, c.resolution]),
        ).toEqual([]);
        expect(contentChecksums(b.db).conduit_attachment_versions).toBe(
          contentChecksums(a.db).conduit_attachment_versions,
        );
      }, 120_000);

      it(`a section both changed keeps one text and names the other version, ${first} first`, async () => {
        const { a, b, stream } = await diverged(
          doc('alpha from A', 'beta from A'),
          doc('alpha from B', 'beta 1'),
        );
        const both = { a, b };
        const order = first === 'a' ? (['a', 'b'] as const) : (['b', 'a'] as const);
        for (const name of order) await pull(both[name], stream);
        copyBytes('a', 'b');
        copyBytes('b', 'a');
        const lost = a.db
          .prepare(
            "SELECT uid FROM conduit_attachment_versions WHERE author_agent_id = 'agent-a' ORDER BY version_number DESC LIMIT 1",
          )
          .get() as { uid: string };
        for (let round = 0; round < 2; round++) {
          for (const name of order) await merge(both[name], name);
          for (const name of order) await push(both[name], stream);
          for (const name of order) await pull(both[name], stream);
        }
        for (const [name, r] of Object.entries(both)) {
          // B wrote later: its Alpha is shown, and A's change of Beta is in.
          expect(await read(name), name).toBe(doc('alpha from B', 'beta from A'));
          expect(head(r).conflicts, name).toBe(1);
          expect(JSON.parse(head(r).last ?? 'null'), name).toMatchObject({ versionUid: lost.uid });
          expect(openOnHeads(r), name).toBeGreaterThan(0);
        }
        expect(head(b)).toEqual(head(a));
      }, 120_000);
    }

    it('a settled conflict closes on both devices, and a third edit made meanwhile stays', async () => {
      const { a, b, stream } = await diverged(
        doc('alpha from A', 'beta 1'),
        doc('alpha from B', 'beta 1'),
      );
      const settleBoth = async () => {
        for (const r of [a, b]) await pull(r, stream);
        copyBytes('a', 'b');
        copyBytes('b', 'a');
        await merge(a, 'a');
        await merge(b, 'b');
        for (const r of [a, b]) await push(r, stream);
      };
      await settleBoth();
      await settleBoth();
      const shown = head(a).uid;
      expect(head(a)).toMatchObject({ conflicts: 1 });
      const other = listConflicts(a.db, { open: true }).find((c) =>
        c.columns.includes('head_version_uid'),
      );
      expect(() =>
        resolveConflictKeeping(a.db, 'project', other?.id ?? 0, 'theirs', new Date().toISOString()),
      ).toThrow(/would drop every change made since/);
      // A settles while B, who has not seen that, changes the other section.
      await edit('b', doc('alpha from B', 'beta, a third edit'));
      expect(head(b)).toMatchObject({ conflicts: 1 });
      await edit('a', doc('alpha settled', 'beta 1'), shown);
      expect(head(a)).toMatchObject({ conflicts: 0, last: null });
      for (const r of [a, b]) await push(r, stream);
      for (let round = 0; round < 3; round++) await settleBoth();
      for (const [name, r] of Object.entries({ a, b })) {
        expect(await read(name), name).toBe(doc('alpha settled', 'beta, a third edit'));
        expect(head(r).conflicts, name).toBe(0);
        expect(openOnHeads(r), name).toBe(0);
      }
      expect(head(b)).toEqual(head(a));
    }, 120_000);

    /** Both devices hold both versions and their bytes; nothing is merged yet. */
    async function pulledBoth(onA: string, onB: string) {
      const s = await diverged(onA, onB);
      for (const r of [s.a, s.b]) await pull(r, s.stream);
      copyBytes('a', 'b');
      copyBytes('b', 'a');
      return s;
    }

    it('a device that went back to an older text keeps that change', async () => {
      const onB = doc('alpha 1', 'beta 1').replace('intro', 'intro from B');
      const { a, b } = await pulledBoth(doc('alpha 0', 'beta 0'), onB);
      for (const [name, r] of Object.entries({ a, b })) {
        expect(await merge(r, name), name).toMatchObject({ merged: 1 });
        expect(await read(name), name).toBe(
          doc('alpha 0', 'beta 0').replace('intro', 'intro from B'),
        );
      }
      expect(head(b)).toEqual(head(a));
    }, 120_000);

    it('waits for the bytes of the common ancestor, so a deleted section stays deleted', async () => {
      const withoutBeta = '# Gate doc\n\nintro\n\n## Alpha\n\nalpha 1\n';
      const { a, b } = await pulledBoth(withoutBeta, doc('alpha from B', 'beta 1'));
      const ancestor = join(dir, 'b', '.cleo', 'blobs', 'blobs', sha(doc('alpha 1', 'beta 1')));
      rmSync(ancestor);
      expect(await merge(b, 'b')).toMatchObject({ waiting: 1, merged: 0, conflicted: 0 });
      expect(openOnHeads(b)).toBeGreaterThan(0);
      copyBytes('a', 'b');
      for (const [name, r] of Object.entries({ a, b })) {
        expect(await merge(r, name), name).toMatchObject({ merged: 1 });
        expect(await read(name), name).toContain('alpha from B');
        expect(await read(name), name).not.toContain('## Beta');
      }
      expect(head(b)).toEqual(head(a));
    }, 120_000);

    it('a conflict whose version is not here yet waits and stays open', async () => {
      const { a } = await pulledBoth(doc('alpha from A', 'beta 1'), doc('alpha 1', 'beta from B'));
      a.db.exec(
        `UPDATE _sync_conflict SET local_json = replace(local_json, json_extract(local_json, '$.head_version_uid'), 'not-here')
           WHERE json_extract(local_json, '$.head_version_uid') IS NOT NULL;
         UPDATE _sync_conflict SET incoming_json = replace(incoming_json, json_extract(incoming_json, '$.head_version_uid'), 'not-here')
           WHERE json_extract(incoming_json, '$.head_version_uid') IS NOT NULL;`,
      );
      const before = openOnHeads(a);
      expect(await merge(a, 'a')).toMatchObject({ waiting: 1, merged: 0 });
      expect(openOnHeads(a)).toBe(before);
    }, 120_000);

    for (const both of [false, true]) {
      it(`a head put back before a stored merge takes that merge again${both ? ', with its conflict' : ''}`, async () => {
        const { a } = await pulledBoth(
          doc('alpha from A', 'beta 1'),
          both ? doc('alpha from B', 'beta 1') : doc('alpha 1', 'beta from B'),
        );
        const before = head(a);
        await merge(a, 'a');
        const merged = head(a);
        const text = await read('a');
        a.db
          .prepare(
            'UPDATE conduit_doc_heads SET head_version_uid = ?, conflict_count = 0, last_conflict_json = NULL',
          )
          .run(before.uid);
        a.db.exec('UPDATE _sync_conflict SET resolved_at = NULL');
        expect(await merge(a, 'a')).toMatchObject(both ? { conflicted: 1 } : { merged: 1 });
        expect(head(a).uid).toBe(merged.uid);
        expect(head(a).conflicts).toBe(both ? 1 : 0);
        expect(await read('a')).toBe(text);
      }, 120_000);
    }

    it('a doc that cannot be merged does not stop the others, and is named', async () => {
      const { a } = await pulledBoth(doc('alpha from A', 'beta 1'), doc('alpha 1', 'beta from B'));
      const columns = (table: string) =>
        (
          a.db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as Array<{
            name: string;
          }>
        ).map((c) => c.name);
      /** Copy the rows of a table with some columns set to an expression. */
      const copy = (table: string, set: Record<string, string>) => {
        const all = columns(table);
        a.db.exec(
          `INSERT INTO ${table} (${all.join(', ')}) SELECT ${all.map((c) => set[c] ?? c).join(', ')} FROM ${table}`,
        );
      };
      // A second doc like the first, whose head has a clock nobody can read. Its conflicts come first.
      copy('conduit_attachments', { uid: "'bad-doc'", slug: "'bad-doc'", id: "'bad-doc'" });
      const other = { uid: "'bad-' || uid", attachment_uid: "'bad-doc'" };
      copy('conduit_attachment_versions', {
        ...other,
        id: "'bad-' || id",
        parent_version_uid: "'bad-' || parent_version_uid",
      });
      copy('conduit_doc_heads', {
        ...other,
        head_version_uid: "'bad-' || head_version_uid",
        head_hlc: "'no clock'",
      });
      const bad = (json: string) =>
        `CASE WHEN json_extract(${json}, '$.head_version_uid') IS NULL THEN ${json} ELSE json_set(${json}, '$.head_version_uid', 'bad-' || json_extract(${json}, '$.head_version_uid')) END`;
      copy('_sync_conflict', {
        id: '-id',
        uid: "'bad-' || uid",
        local_json: bad('local_json'),
        incoming_json: bad('incoming_json'),
      });
      const report = await merge(a, 'a');
      expect(report).toMatchObject({ merged: 1 });
      expect(report.failed).toEqual([{ doc: 'bad-doc', reason: expect.any(String) }]);
      expect(
        a.db
          .prepare(
            "SELECT count(*) AS n FROM conduit_attachment_versions WHERE change_summary LIKE 'merged with version%'",
          )
          .get(),
      ).toEqual({ n: 1 });
    }, 120_000);

    it('a second conflict does not hide the first', async () => {
      const { a, b, stream } = await pulledBoth(
        doc('alpha from A', 'beta 1'),
        doc('alpha from B', 'beta 1'),
      );
      const both = Object.entries({ a, b });
      for (const [name, r] of both) expect(await merge(r, name)).toMatchObject({ conflicted: 1 });
      const first = JSON.parse(head(a).last ?? '{}').versionUid;
      for (const r of [a, b]) await push(r, stream);
      for (const r of [a, b]) await pull(r, stream);
      await edit('a', doc('alpha from B', 'beta from A'));
      await edit('b', doc('alpha from B', 'beta from B'));
      for (const r of [a, b]) await push(r, stream);
      for (const r of [a, b]) await pull(r, stream);
      copyBytes('a', 'b');
      copyBytes('b', 'a');
      for (const [name, r] of both) {
        expect(await merge(r, name), name).toMatchObject({ conflicted: 1 });
        const last = JSON.parse(head(r).last ?? '{}');
        expect(last.earlierVersionUids, name).toEqual([first]);
        expect(last.versionUid, name).not.toBe(first);
        expect(head(r).conflicts, name).toBe(2);
      }
      expect(head(b)).toEqual(head(a));
    }, 120_000);

    it('a section moved on one device and edited on the other keeps both', async () => {
      const moved = '# Gate doc\n\nintro\n\n## Beta\n\nbeta 1\n\n## Alpha\n\nalpha 1\n';
      const { a, b, stream } = await diverged(moved, doc('alpha from B', 'beta 1'));
      for (const r of [a, b]) await pull(r, stream);
      copyBytes('a', 'b');
      copyBytes('b', 'a');
      for (const [name, r] of Object.entries({ a, b })) {
        await merge(r, name);
        expect(await read(name), name).toBe(moved.replace('alpha 1', 'alpha from B'));
        expect(head(r).conflicts, name).toBe(0);
      }
    }, 120_000);

    it('a device that only receives the merge, as an older CLEO does, shows the same text', async () => {
      const { a, b, stream } = await diverged(
        doc('alpha from A', 'beta 1'),
        doc('alpha 1', 'beta from B'),
      );
      await pull(a, stream);
      copyBytes('b', 'a');
      await merge(a, 'a');
      await push(a, stream);
      await pull(b, stream);
      copyBytes('a', 'b');
      expect(head(b)).toEqual(head(a));
      expect(await read('b')).toBe(doc('alpha from A', 'beta from B'));
    }, 120_000);

    it('an edit made on top of one merge is not undone by the same merge made later elsewhere', async () => {
      const { a, b, stream } = await diverged(
        doc('alpha from A', 'beta 1'),
        doc('alpha 1', 'beta from B'),
      );
      for (const r of [a, b]) await pull(r, stream);
      copyBytes('a', 'b');
      copyBytes('b', 'a');
      await merge(a, 'a');
      await edit('a', doc('alpha from A', 'beta after the merge'));
      await push(a, stream);
      await merge(b, 'b');
      await push(b, stream);
      for (let round = 0; round < 2; round++) {
        for (const r of [a, b]) await pull(r, stream);
        copyBytes('a', 'b');
        copyBytes('b', 'a');
        await merge(a, 'a');
        await merge(b, 'b');
        for (const r of [a, b]) await push(r, stream);
      }
      for (const name of ['a', 'b']) {
        expect(await read(name), name).toBe(doc('alpha from A', 'beta after the merge'));
      }
      expect(head(b)).toEqual(head(a));
    }, 120_000);
  });

  /**
   * A fake Nexus for doc bytes (T13721): presign/complete and the stream
   * attachment routes (E32/E33), blobs in memory. `routes: false` is a server
   * from before E32/E33: those paths answer 404 like any unknown route.
   */
  function attachmentServer(routes = true) {
    const blobs = new Map<string, Buffer>();
    const refs = new Map<string, { blobSha256: string; sizeBytes: number }>();
    const calls: string[] = [];
    /** E34 answers 403 while false (the caller is neither the recorder nor an owner). */
    const policy = { deleteAllowed: true, beforePut: (_ref: string) => {} };
    const reply = (data: unknown, status = 200) =>
      new Response(
        JSON.stringify(
          status === 200
            ? { success: true, data, meta: { requestId: 'r' } }
            : {
                success: false,
                error:
                  status === 403
                    ? { code: 'E_FORBIDDEN', message: 'not the recorder or an owner' }
                    : { code: 'E_NOT_FOUND', message: 'route not found' },
              },
        ),
        { status },
      );
    const http = new Http({
      baseUrl: 'https://nexus.test',
      token: 't',
      maxAttempts: 1,
      fetch: async (input, init) => {
        const path = input.replace('https://nexus.test', '');
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${path}`);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (method === 'POST' && path === '/v1/blobs/presign') {
          return reply({
            alreadyPresent: blobs.has(body.sha256),
            uploadUrl: `https://blob.test/${body.sha256}`,
            uploadHeaders: {},
            expiresAt: null,
          });
        }
        const done = /^\/v1\/blobs\/([0-9a-f]{64})\/complete$/.exec(path);
        if (method === 'POST' && done) return reply({ sha256: done[1], verified: true });
        const att = /\/attachments\/([0-9a-f]{64})$/.exec(path);
        if (!att || !routes) return reply(null, 404);
        const ref = att[1] ?? '';
        if (method === 'DELETE') {
          if (!policy.deleteAllowed) return reply(null, 403);
          return reply({ deleted: refs.delete(ref) });
        }
        if (method === 'PUT') {
          policy.beforePut(ref);
          const created = !refs.has(ref);
          if (created) refs.set(ref, body);
          return reply({ ...refs.get(ref), created });
        }
        const r = refs.get(ref);
        return reply({
          download: r
            ? {
                url: `https://blob.test/${r.blobSha256}`,
                sha256: r.blobSha256,
                sizeBytes: r.sizeBytes,
                expiresInSeconds: 300,
              }
            : null,
        });
      },
    });
    const key = randomKey();
    const journal = (r: Replica) =>
      new Journal({
        http,
        streamId: STREAM,
        replicaId: replicaOf(r),
        deviceId: r.device,
        signing: KEYS[r.device],
        key,
        uploader: async (url, _headers, bytes) => {
          blobs.set(url.slice(url.lastIndexOf('/') + 1), Buffer.from(bytes));
        },
        downloader: async (url) =>
          blobs.get(url.slice(url.lastIndexOf('/') + 1)) ?? Buffer.alloc(0),
      });
    /** Record `bytes` under the ref of `sha`, as a squatting writer (or a buggy client) would. */
    const squat = (sha: string, bytes: Buffer) => {
      const blobSha256 = createHash('sha256').update(bytes).digest('hex');
      blobs.set(blobSha256, bytes);
      const ref = hmacSha256(deriveKey(key, 'attachment-ref'), Buffer.from(sha)).toString('hex');
      refs.set(ref, { blobSha256, sizeBytes: bytes.length });
    };
    return { blobs, refs, calls, journal, policy, squat, key };
  }

  const docBytes = (r: Replica, name: string, warnings: CloudWarning[]) => ({
    stream: STREAM,
    cleoDir: join(dir, name, '.cleo'),
    warn: (w: CloudWarning) => {
      warnings.push(w);
    },
  });
  const blobFile = (name: string) => join(dir, name, '.cleo', 'blobs', 'blobs', SHA);

  it('a doc body added on A reaches B through the stream, encrypted, and fetch returns identical bytes (T13721)', async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    // A holds the body of one of its two docs: only that one goes up.
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(server.blobs.size).toBe(1);
    for (const stored of server.blobs.values()) {
      expect(stored.includes(Buffer.from('Gate doc'))).toBe(false); // never plaintext
    }

    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    const model = new DocsReadModel({ projectRoot: join(dir, 'b') });
    expect(await model.fetchDecoded('gate-doc')).toMatchObject({ ok: true, content: BODY });
    expect(readFileSync(blobFile('b'))).toEqual(readFileSync(blobFile('a')));

    // Dedup: neither device uploads the body again.
    const presigns = () => server.calls.filter((c) => c.endsWith('/v1/blobs/presign')).length;
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 0,
      refused: 0,
    });
    expect(await pushDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 0,
    });
    expect(presigns()).toBe(1);
    expect(warnings).toEqual([]);
  });

  it('a tampered or swapped doc blob is refused and nothing is written on B (T13721)', async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));
    const [[blobSha, ciphertext]] = [...server.blobs.entries()] as Array<[string, Buffer]>;
    // One flipped byte: the ciphertext no longer matches its announced sha256.
    const flipped = Buffer.from(ciphertext);
    flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 0xff;
    server.blobs.set(blobSha, flipped);
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 1,
    });
    expect(existsSync(blobFile('b'))).toBe(false);
    // A delivery fault proves nothing about the record: it is kept.
    expect(server.refs.size).toBe(1);

    // A consistent swap (sha and size re-announced) fails the AEAD under the stream key.
    const swapped = Buffer.from(ciphertext);
    swapped[40] = (swapped[40] ?? 0) ^ 0x01;
    const swappedSha = createHash('sha256').update(swapped).digest('hex');
    server.blobs.set(swappedSha, swapped);
    for (const [ref, r] of server.refs) server.refs.set(ref, { ...r, blobSha256: swappedSha });
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 1,
    });
    expect(existsSync(blobFile('b'))).toBe(false);
    // Content that matched its sha256 and still fails the AEAD is provably wrong: the record is cleared.
    expect(server.refs.size).toBe(0);
    expect(warnings.map((w) => w.code)).toEqual([
      'W_SYNC_DOC_BYTES_REFUSED',
      'W_SYNC_DOC_BYTES_REFUSED',
    ]);
    expect(warnings.map((w) => w.message).join('\n')).toMatch(/blob-hash[\s\S]*decrypt/);
    expect(
      await new DocsReadModel({ projectRoot: join(dir, 'b') }).fetchDecoded('gate-doc'),
    ).toMatchObject({ ok: false, reason: 'no-content' });
  });

  it('a squatted ref heals: B refuses the junk, A clears it and records the real bytes, B then fetches them (T13721)', async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    server.squat(SHA, Buffer.from('junk recorded first by a squatting writer'));

    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 1,
    });
    expect(existsSync(blobFile('b'))).toBe(false);

    // A holds the bytes: it checks the recorded blob, clears it (E34) and records its own.
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(server.calls.filter((c) => c.startsWith('DELETE '))).toHaveLength(1);
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(
      await new DocsReadModel({ projectRoot: join(dir, 'b') }).fetchDecoded('gate-doc'),
    ).toMatchObject({ ok: true, content: BODY });
    expect(warnings.map((w) => w.code)).toEqual(['W_SYNC_DOC_BYTES_REFUSED']);
  });

  it('a ref A may not clear, or a racer recorded first, stays contested and unmarked until it heals (T13721)', async () => {
    const { a } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    const run = () => pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));

    // Squatted by another user, and A is not an owner: E34 is 403.
    server.squat(SHA, Buffer.from('junk'));
    server.policy.deleteAllowed = false;
    expect(await run()).toEqual({ moved: 0, refused: 0 });

    // L1: cleared now, but a racer records first: created false names another blob.
    server.policy.deleteAllowed = true;
    server.policy.beforePut = (ref) => {
      server.policy.beforePut = () => {};
      server.refs.set(ref, { blobSha256: 'f'.repeat(64), sizeBytes: 99 });
    };
    expect(await run()).toEqual({ moved: 0, refused: 0 });
    expect(warnings.map((w) => w.code)).toEqual([
      'W_SYNC_DOC_BYTES_CONTESTED',
      'W_SYNC_DOC_BYTES_CONTESTED',
    ]);

    // Neither run marked the body sent, so the next one checks the racer's junk and heals.
    server.blobs.set('f'.repeat(64), Buffer.alloc(99));
    expect(await run()).toEqual({ moved: 1, refused: 0 });
    expect(await run()).toEqual({ moved: 0, refused: 0 });
  });

  it("a record cleared after A marked it sent is re-recorded by A's re-check (T13721)", async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));
    // An owner clears the good record, then a squatter records junk before A looks again.
    server.refs.clear();
    server.squat(SHA, Buffer.from('junk after the clear'));
    // B refuses it and clears the junk (it may); A's next push re-checks, finds no record, records again.
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 1,
    });
    expect(server.refs.size).toBe(0);
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(readFileSync(blobFile('b'), 'utf8')).toBe(BODY);
  });

  it('more than a run of byte-less rows ahead of a real doc never starve it: the cursor moves on (T13721)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const r of [a, b]) uniqueDocIndexes(r.db);
    // 120 docs no device holds bytes for, every sha sorting before the real one.
    const empty = Array.from({ length: 120 }, (_, i) => `00${i.toString(16).padStart(62, '0')}`);
    expect(empty.every((x) => x < SHA)).toBe(true);
    const at = new Date(++clockMs).toISOString();
    write(
      a.db,
      empty
        .map(
          (x, i) =>
            `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count) VALUES ('e-${i}', '${x}', '${json(x)}', '${at}', 0);`,
        )
        .join('\n'),
    );
    addDoc(a.db, 'doc-1', SHA, 'gate-doc', 'T1');
    mkdirSync(join(dir, 'a', '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', SHA), BODY);
    await push(a, stream);
    await pull(b, stream);
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    const gets = () => server.calls.filter((c) => c.startsWith('GET ')).length;
    const before = gets();
    // Run one spends its 100 attempts on byte-less rows; run two resumes after them.
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 0,
    });
    expect(gets() - before).toBe(100);
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 1,
      refused: 0,
    });
    expect(readFileSync(blobFile('b'), 'utf8')).toBe(BODY);
    // Each run stays inside its budget (run two wraps around once it passes the real doc).
    expect(gets() - before).toBe(200);
  });

  it('a body over the pull cap never loops: B refuses it without clearing, and a capped holder never sends it (T13721)', async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    const capped = (r: Replica, name: string) => ({ ...docBytes(r, name, warnings), maxBytes: 50 });
    // A holder without the cap uploaded it (BODY + overhead is over 50 bytes).
    await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(await pullDocBytes(b.db, server.journal(b), capped(b, 'b'))).toEqual({
        moved: 0,
        refused: 1,
      });
      await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));
    }
    expect(server.refs.size).toBe(1);
    expect(server.calls.filter((c) => c.startsWith('DELETE '))).toHaveLength(0);
    expect(server.calls.filter((c) => c.endsWith('/v1/blobs/presign'))).toHaveLength(1);
    expect(warnings.every((w) => w.message.includes('too-large'))).toBe(true);

    // A holder with the same cap never sends it, and says so once per run.
    const fresh = attachmentServer();
    const quiet: CloudWarning[] = [];
    expect(
      await pushDocBytes(a.db, fresh.journal(a), {
        ...docBytes(a, 'a', quiet),
        stream: `${STREAM}-capped`,
        maxBytes: 50,
      }),
    ).toEqual({ moved: 0, refused: 0 });
    expect(fresh.calls).toEqual([]);
    expect(quiet.map((w) => w.code)).toEqual(['W_SYNC_DOC_BYTES_TOO_LARGE']);
  });

  it('a recorded blob that cannot be checked holds up only itself: the push moves on to the next doc (T13721)', async () => {
    const { a } = await docOnBoth();
    const server = attachmentServer();
    const warnings: CloudWarning[] = [];
    const NEXT = `${BODY}v2\n`;
    writeFileSync(join(dir, 'a', '.cleo', 'blobs', 'blobs', NEXT_SHA), NEXT);
    // The doc that sorts first is recorded with a blob of the right size whose stored bytes are
    // damaged (a delivery fault: the download misses its announced sha256).
    const [first, firstLen] = SHA < NEXT_SHA ? [SHA, BODY.length] : [NEXT_SHA, NEXT.length];
    const [second] = SHA < NEXT_SHA ? [NEXT_SHA] : [SHA];
    server.squat(first, Buffer.alloc(firstLen + 61, 1));
    for (const r of server.refs.values()) {
      server.blobs.set(r.blobSha256, Buffer.alloc(firstLen + 61, 2));
    }
    const refOf = (x: string) =>
      hmacSha256(deriveKey(server.key, 'attachment-ref'), Buffer.from(x)).toString('hex');
    for (let run = 0; run < 3; run++) {
      await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings));
    }
    // The second doc was recorded on the first run; the first stays recorded, never cleared.
    expect(server.refs.has(refOf(second))).toBe(true);
    expect(server.refs.has(refOf(first))).toBe(true);
    expect(server.calls.filter((c) => c.startsWith('DELETE '))).toHaveLength(0);
    expect(server.calls.filter((c) => c.endsWith('/v1/blobs/presign'))).toHaveLength(1);
    expect(warnings.map((w) => w.code)).toEqual([
      'W_SYNC_DOC_BYTES_UNVERIFIED',
      'W_SYNC_DOC_BYTES_UNVERIFIED',
      'W_SYNC_DOC_BYTES_UNVERIFIED',
    ]);
  });

  it('a server without the attachment routes: rows still sync, fetch is no-content, one warning says why (T13721)', async () => {
    const { a, b } = await docOnBoth();
    const server = attachmentServer(false);
    const warnings: CloudWarning[] = [];
    expect(await pushDocBytes(a.db, server.journal(a), docBytes(a, 'a', warnings))).toEqual({
      moved: 0,
      refused: 0,
    });
    // It asked first, so nothing was uploaded for a route that is not there.
    expect(server.calls.some((c) => c.includes('/v1/blobs/'))).toBe(false);
    expect(await pullDocBytes(b.db, server.journal(b), docBytes(b, 'b', warnings))).toEqual({
      moved: 0,
      refused: 0,
    });
    expect(warnings.map((w) => w.code)).toEqual([
      'W_SYNC_DOC_BYTES_UNAVAILABLE',
      'W_SYNC_DOC_BYTES_UNAVAILABLE',
    ]);
    expect(warnings[0]?.message).toContain('does not carry doc bytes yet');
    const model = new DocsReadModel({ projectRoot: join(dir, 'b') });
    expect((await model.listProjectDocs()).map((d) => d.slug)).toContain('gate-doc');
    expect(await model.fetchDecoded('gate-doc')).toMatchObject({ ok: false, reason: 'no-content' });
  });
});

describe('the command logs reach a second device (T13777)', () => {
  it('token usage and a session handoff travel by uid; the handoff stays write-once', async () => {
    const LOGS = ['tasks_token_usage', 'tasks_session_handoff_entries'];
    const count = (db: DatabaseSync, t: string) =>
      (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
    const pick = (sums: Record<string, string>) =>
      Object.fromEntries(LOGS.map((t) => [t, sums[t] ?? null]));
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    // The handoff insert fires the uid trigger's UPDATE: the write-once guard
    // must let it through (it covers the content columns only).
    write(
      a.db,
      `INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_t13777_a', 'measure', '2026-10-16 09:00:00');
       INSERT INTO tasks_token_usage (id, created_at, provider, session_id, task_id, total_tokens) VALUES
         ('0198f000-0000-4000-8000-000000000001', '2026-10-16 09:00:01', 'cli', 'ses_t13777_a', NULL, 12),
         ('0198f000-0000-4000-8000-000000000002', '2026-10-16T09:00:02.000Z', 'cli', 'ses_t13777_a', 'T404', 7);
       INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
         ('ses_t13777_a', '{"note":"done"}', '2026-10-16 09:00:03');`,
    );
    expect(
      a.db.prepare('SELECT uid IS NOT NULL AS has FROM tasks_session_handoff_entries').get(),
    ).toEqual({ has: 1 });
    await push(a, stream);
    await pull(b, stream);
    expect(LOGS.map((t) => count(b.db, t))).toEqual([2, 1]);
    expect(pick(contentChecksums(b.db))).toEqual(pick(contentChecksums(a.db)));
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
    expect(
      b.db.prepare('SELECT session_id, handoff_json FROM tasks_session_handoff_entries').get(),
    ).toEqual({ session_id: 'ses_t13777_a', handoff_json: '{"note":"done"}' });
    // Still write-once: its content cannot change.
    expect(() => b.db.exec("UPDATE tasks_session_handoff_entries SET handoff_json = '{}'")).toThrow(
      /T1609_HANDOFF_IMMUTABLE/,
    );
  });

  it('a device that applies a handoff sends no session change of its own (T16138)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const handoffOf = (r: Replica) =>
      r.db.prepare("SELECT handoff_json AS h FROM tasks_sessions WHERE id = 'ses_t16138'").get();
    const ownTxns = (r: Replica) => r.db.prepare('SELECT count(*) AS n FROM _sync_txn').get();
    write(
      a.db,
      `INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_t16138', 'mirror', '2026-12-28 09:00:00')`,
    );
    await push(a, stream);
    await pull(b, stream);
    await push(b, stream);
    const before = ownTxns(b);
    // Written outside a capture frame, the entry and a's mirrored session change
    // ship as two transactions. A page of one: b applies the entry alone first, and its
    // mirror trigger fills the session.
    a.db.exec(
      `INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
         ('ses_t16138', '{"note":"done"}', '2026-12-28 09:00:01')`,
    );
    // a empties the column before b syncs: b's own copy would carry a newer clock and
    // put the text back on a.
    write(a.db, "UPDATE tasks_sessions SET handoff_json = NULL WHERE id = 'ses_t16138'");
    await push(a, stream);
    await pull(b, stream, undefined, { pageMs: -1 });
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    expect([handoffOf(a), handoffOf(b)]).toEqual([{ h: null }, { h: null }]);
    expect(ownTxns(b)).toEqual(before);
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('a later handoff row for the same session has no uid, is never captured and stays on its device', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_t13777_dup', 'dup', '2026-10-16 09:00:00');
       INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
         ('ses_t13777_dup', '{"n":"first"}', '2026-10-16 09:00:01');
       INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
         ('ses_t13777_dup', '{"n":"second"}', '2026-10-16 09:00:02');`,
    );
    expect(
      a.db
        .prepare('SELECT uid IS NOT NULL AS has FROM tasks_session_handoff_entries ORDER BY id')
        .all(),
    ).toEqual([{ has: 1 }, { has: 0 }]);
    await push(a, stream);
    await pull(b, stream);
    expect(b.db.prepare('SELECT handoff_json FROM tasks_session_handoff_entries').all()).toEqual([
      { handoff_json: '{"n":"first"}' },
    ]);
  });
});

describe('standing lead directives reach a second device (T15642)', () => {
  it('merges directives written on both devices as a union, also when both replaced the same one', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const add = (r: Replica, id: string, text: string, supersedes: string | null = null) =>
      write(
        r.db,
        `INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at) VALUES
           ('${id}', 'directive', '${JSON.stringify({ text })}', ${supersedes ? `'${supersedes}'` : 'NULL'}, '2026-12-24T00:00:00.000Z')`,
      );
    add(a, 'd1', 'base');
    await push(a, stream);
    await pull(b, stream);
    add(a, 'd2', 'from a', 'd1');
    add(b, 'd3', 'from b', 'd1');
    await push(a, stream);
    await pull(b, stream);
    await push(b, stream);
    await pull(a, stream);
    for (const r of [a, b]) {
      expect(
        r.db.prepare('SELECT id, supersedes FROM tasks_lead_records ORDER BY id').all(),
      ).toEqual([
        { id: 'd1', supersedes: null },
        { id: 'd2', supersedes: 'd1' },
        { id: 'd3', supersedes: 'd1' },
      ]);
      expect(listConflicts(r.db)).toEqual([]);
    }
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('T15857: d3 still supersedes d1 on both devices when real/injected time passes 300 s', async () => {
    // Reproduce the slow-runner skew bomb: module clock > 300 s behind live wall time
    // before the test runs, plus a > 300 s jump mid-test before d2/d3 are written.
    clock = Date.now() - 350_000;
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const add = (r: Replica, id: string, text: string, supersedes: string | null = null) =>
      write(
        r.db,
        `INSERT INTO tasks_lead_records (id, kind, body_json, supersedes, created_at) VALUES
           ('${id}', 'directive', '${JSON.stringify({ text })}', ${supersedes ? `'${supersedes}'` : 'NULL'}, '${new Date(nextClock()).toISOString()}')`,
      );
    add(a, 'd1', 'base');
    await push(a, stream);
    await pull(b, stream);

    // Advance injected time past MAX_DRIFT_MS (300_000 ms) mid-test.
    clockOffsetMs += 350_000;
    add(a, 'd2', 'from a', 'd1');
    add(b, 'd3', 'from b', 'd1');
    await push(a, stream);
    await pull(b, stream);
    await push(b, stream);
    await pull(a, stream);

    for (const r of [a, b]) {
      expect(inboxCounts(r.db, STREAM)).not.toHaveProperty('held-skew');
      expect(
        r.db.prepare('SELECT id, supersedes FROM tasks_lead_records ORDER BY id').all(),
      ).toEqual([
        { id: 'd1', supersedes: null },
        { id: 'd2', supersedes: 'd1' },
        { id: 'd3', supersedes: 'd1' },
      ]);
      expect(listConflicts(r.db)).toEqual([]);
    }
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });
});

describe('what agents save stays on its device (T16694)', () => {
  const save = (id: string, text: string): string =>
    `INSERT INTO tasks_saved_records (id, kind, agent, source, revision, digest, text, links_json,
       parts_json, origin_json, visibility, created_at) VALUES
       ('${id}', 'state', 'lead', 'save', 1, 'd', '${text}', '{}', '[]', '{}', 'owner',
        '2026-12-29T00:00:00.000Z')`;
  const savedIn = (r: Replica): unknown =>
    r.db.prepare('SELECT id, text FROM tasks_saved_records ORDER BY id').all();
  const task = `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
    VALUES ('T1', 'shared', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`;

  it('a save is not captured, not sent, and each device keeps its own', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(a.db, `${save('s1', 'private of a')}; ${task}`);
    write(b.db, save('s2', 'private of b'));
    for (const r of [a, b]) {
      expect(
        r.db
          .prepare("SELECT count(*) AS n FROM _sync_capture WHERE tbl = 'tasks_saved_records'")
          .get(),
      ).toEqual({ n: 0 });
    }
    for (const r of [a, b, a]) {
      await push(r, stream);
      await pull(r, stream);
    }
    const sent = stream.segments.map((x) => inflateRawSync(x.plaintext).toString('utf8')).join();
    expect(sent).toContain('uid-T1');
    expect(sent).not.toMatch(/private of|tasks_saved_records/);
    expect(savedIn(a)).toEqual([{ id: 's1', text: 'private of a' }]);
    expect(savedIn(b)).toEqual([{ id: 's2', text: 'private of b' }]);
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('what an older release sends of it is left out and stops nothing', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(a.db, task);
    await push(a, stream);
    await pull(b, stream);
    const last = stream.segments.at(-1);
    if (!last) throw new Error('nothing was sent');
    const [txn] = (
      JSON.parse(inflateRawSync(last.plaintext).toString('utf8')) as LedgerTxn[]
    ).slice(-1);
    if (!txn) throw new Error('no transaction was sent');
    /** As v2026.12.30 sent it: the save alone, or beside another change. */
    const old = (n: number, ops: (hlc: string) => LedgerTxn['ops']): LedgerTxn => {
      const hlc = encodeHlc({ phys: nextClock(), ctr: 0, replica: replicaOf(a) });
      const number = Number(txn.txn.split(':').at(-1)) + n;
      return signTxn(KEYS['dev-a'], STREAM, {
        ...txn,
        txn: `${replicaOf(a)}:${number}`,
        hlc,
        ops: ops(hlc),
      });
    };
    const saved = (h: string): LedgerTxn['ops'][number] => ({
      t: 'tasks_saved_records',
      u: 'uid-s9',
      o: 'I',
      h,
      k: { id: 's9' },
      a: { id: 's9', kind: 'state', text: 'private of an older release' },
    });
    const txns = [
      old(1, (h) => [saved(h)]),
      old(2, (h) => [
        saved(h),
        {
          t: 'tasks_tasks',
          u: 'uid-T1',
          o: 'U',
          h,
          a: { title: 'renamed' },
          b: { title: 'shared' },
        },
      ]),
    ];
    stream.append(
      deflateRawSync(Buffer.from(JSON.stringify(txns))),
      last.replicaSeq + 1,
      replicaOf(a),
      'dev-a',
    );
    const out = await pull(b, stream);
    expect(out.apply).toMatchObject({ refusedSchema: 0 });
    expect(savedIn(b)).toEqual([]);
    expect(b.db.prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get()).toEqual({
      title: 'renamed',
    });
    const inbox = () => JSON.stringify(b.db.prepare('SELECT txn_json FROM _sync_inbox').all());
    expect(inbox()).not.toContain('private of');

    // As v2026.12.30 staged it, before the upgrade.
    const staged = b.db
      .prepare(
        `UPDATE _sync_inbox SET status = 'staged', txn_json = json_insert(txn_json, '$.ops[#]', json(?))
          WHERE json_extract(txn_json, '$.txn') = ?`,
      )
      .run(JSON.stringify(saved(txns[0]?.hlc ?? '')), txns[0]?.txn ?? '');
    expect(staged.changes).toBe(1);
    expect(inbox()).toContain('private of');
    await pull(b, stream);
    expect(savedIn(b)).toEqual([]);
    expect(Object.keys(inboxCounts(b.db, STREAM))).toEqual(['applied']);
    expect(listConflicts(b.db)).toEqual([]);
  });
});

describe('legacy-format timestamps echo without conflicts (T13714)', () => {
  it("A's own echo of brain rows with 'YYYY-MM-DD HH:MM:SS' text records no conflict, and both devices list the same set", async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, created_at, updated_at) VALUES
         ('O-t13714', 'discovery', 'legacy stamps', '2026-10-14 17:30:00', '2026-10-14 17:30:00');
       INSERT INTO brain_page_nodes (id, node_type, label, created_at, updated_at, last_activity_at)
         VALUES ('task:T13714', 'task', 'T13714', '2026-10-14 17:30:00', '2026-10-14 17:30:00', '2026-10-14 17:30:00');`,
    );
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream); // own echo of the inserts
    // A command stamps the rows with SQLite's datetime('now') text.
    write(
      a.db,
      `UPDATE brain_observations SET title = 'stamped', updated_at = '2026-10-14 17:32:57' WHERE id = 'O-t13714';
       UPDATE brain_page_nodes SET updated_at = '2026-10-14 17:39:30', last_activity_at = '2026-10-14 17:39:30'
         WHERE id = 'task:T13714';`,
    );
    await push(a, stream);
    await pull(a, stream); // own echo of the updates
    await pull(b, stream);

    expect(conflictKeys(a.db)).toEqual([]);
    expect(conflictKeys(b.db)).toEqual(conflictKeys(a.db));
    // A keeps its local text; B holds the canonical wire form of the same instant.
    expect(
      a.db.prepare("SELECT updated_at FROM brain_observations WHERE id = 'O-t13714'").get(),
    ).toEqual({ updated_at: '2026-10-14 17:32:57' });
    expect(
      b.db.prepare("SELECT updated_at FROM brain_observations WHERE id = 'O-t13714'").get(),
    ).toEqual({ updated_at: '2026-10-14T17:32:57.000Z' });
  });
});

describe('brain ops reach a joiner that never opened brain (T13719)', () => {
  const hasColumn = (db: DatabaseSync, table: string, column: string): boolean =>
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).some(
      (c) => c.name === column,
    );
  const LAZY = ['network', 'prune_candidate'] as const;
  const OBS = 'id, title, narrative, network';

  it('the genesis cut and the pull bring the brain schema current; both converge with nothing pending', async () => {
    // A cuts genesis without ever binding the brain domain.
    const a = await open('a', 'dev-a');
    for (const c of LAZY) expect(hasColumn(a.db, 'brain_observations', c), c).toBe(false);
    const cut = await cutGenesisWithSnapshot(
      a.db,
      {
        scope: 'project',
        stream: STREAM,
        dbPath: join(dir, 'a', '.cleo', 'cleo.db'),
        now: nextClock,
        env: {},
        allowUnreleased: true,
      },
      async () => {},
    );
    expect(cut.refused).toBeNull();
    for (const c of LAZY) expect(hasColumn(a.db, 'brain_observations', c), c).toBe(true);
    completeGenesis(a.db, {
      stream: STREAM,
      replica: replicaOf(a),
      replicaSeqFloor: null,
      nowIso: new Date(nextClock()).toISOString(),
    });

    // B joins; it never binds brain either.
    const b = await open('b', 'dev-b');
    expect(
      joinStream(b.db, {
        scope: 'project',
        stream: STREAM,
        cursor: START,
        now: nextClock,
        allowUnreleased: true,
      }).refused,
    ).toBeNull();
    for (const c of LAZY) expect(hasColumn(b.db, 'brain_observations', c), c).toBe(false);

    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, narrative, created_at, valid_at, network, prune_candidate)
       VALUES ('O-t13719', 'discovery', 'joiner sees it', 'first', '2026-10-14T09:00:00.000Z',
               '2026-10-14 09:00:00', 'world', 1)`,
    );
    write(a.db, "UPDATE brain_observations SET title = 'retitled on A' WHERE id = 'O-t13719'");
    await push(a, stream);
    const pulled = await pull(b, stream);
    expect(pulled.apply).toMatchObject({ refusedSchema: 0, pending: 0 });
    expect(inboxCounts(b.db, STREAM)).not.toHaveProperty('refused-schema');
    expect(inboxCounts(b.db, STREAM)).not.toHaveProperty('pending');
    const row = (db: DatabaseSync) =>
      db.prepare(`SELECT ${OBS} FROM brain_observations WHERE id = 'O-t13719'`).get();
    expect(row(b.db)).toEqual({
      id: 'O-t13719',
      title: 'retitled on A',
      narrative: 'first',
      network: 'world',
    });
    expect(row(b.db)).toEqual(row(a.db));
    // prune_candidate is local-only: B has the column, A's flag never travels.
    expect(
      b.db.prepare("SELECT prune_candidate FROM brain_observations WHERE id = 'O-t13719'").get(),
    ).toEqual({ prune_candidate: 0 });
    await pull(a, stream); // own echo
    expect(contentChecksums(b.db).brain_observations).toBe(
      contentChecksums(a.db).brain_observations,
    );
  });
});

describe('lifecycle, release, PR and commit rows reach a second device (T12914)', () => {
  const TABLES = [
    'tasks_lifecycle_pipelines',
    'tasks_lifecycle_stages',
    'tasks_lifecycle_gate_results',
    'tasks_lifecycle_evidence',
    'tasks_lifecycle_transitions',
    'tasks_releases',
    'tasks_release_commits',
    'tasks_release_changes',
    'tasks_release_changesets',
    'tasks_release_artifacts',
    'tasks_pull_requests',
    'tasks_pr_commits',
    'tasks_pr_tasks',
    'tasks_commits',
    'tasks_commit_files',
    'tasks_task_commits',
  ];
  const AT = '2026-10-15T10:00:00.000Z';
  const SHA = 'a'.repeat(40);
  const count = (db: DatabaseSync, t: string) =>
    (db.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
  const pick = (s: Record<string, string>) => TABLES.map((t) => [t, s[t] ?? null]);
  const conflictsOf = (db: DatabaseSync, kind: string) =>
    listConflicts(db, { stream: STREAM }).filter(
      (c) => TABLES.includes(c.table) && c.kind === kind,
    );
  /** A release row as plan writes it: the id embeds this device's project hash. */
  const releaseSql = (hash: string, version: string) =>
    `INSERT INTO tasks_releases (id, version, status, planned_at, created_at)
       VALUES ('${hash}:${version}', '${version}', 'planned', '${AT}', '${AT}');`;
  const releaseOf = (db: DatabaseSync, version: string) =>
    db
      .prepare('SELECT id, uid, status, pushed_at FROM tasks_releases WHERE version = ?')
      .get(version) as { id: string; uid: string; status: string; pushed_at: string | null };
  /** Every release child, with its release named by version (ids differ per device). */
  const releaseChildren = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT 'commit' AS k, r.version, c.commit_sha AS v, c.uid FROM tasks_release_commits c
           LEFT JOIN tasks_releases r ON r.id = c.release_id
         UNION ALL
         SELECT 'changeset', r.version, s.changeset_id, s.uid FROM tasks_release_changesets s
           LEFT JOIN tasks_releases r ON r.id = s.release_id
         ORDER BY 1, 3`,
      )
      .all();

  /** One of every row of the 16 tables, written on A as the CLI writes them. */
  function seedAll(db: DatabaseSync) {
    write(
      db,
      `INSERT INTO tasks_lifecycle_pipelines (id, task_id, status, started_at, updated_at)
         VALUES ('pipeline-T1', 'T1', 'active', '${AT}', '${AT}');
       INSERT INTO tasks_lifecycle_stages (id, pipeline_id, stage_name, status, sequence, started_at)
         VALUES ('stage-T1-research', 'pipeline-T1', 'research', 'completed', 1, '${AT}'),
                ('stage-T1-consensus', 'pipeline-T1', 'consensus', 'in_progress', 2, '${AT}');
       INSERT INTO tasks_lifecycle_gate_results (id, stage_id, gate_name, result, checked_at, checked_by)
         VALUES ('gate-T1-research-research-done', 'stage-T1-research', 'research-done', 'pass', '${AT}', 'agent');
       INSERT INTO tasks_lifecycle_evidence (id, stage_id, uri, type, recorded_at)
         VALUES ('evidence-T1-research-1', 'stage-T1-research', 'docs/r.md', 'file', '${AT}');
       INSERT INTO tasks_lifecycle_transitions (id, pipeline_id, from_stage_id, to_stage_id, transition_type, created_at)
         VALUES ('transition-1', 'pipeline-T1', 'stage-T1-research', 'stage-T1-consensus', 'manual', '${AT}');
       INSERT INTO tasks_commits (sha, short_sha, authored_at, committed_at, message, subject, created_at)
         VALUES ('${SHA}', 'aaaaaaa', '${AT}', '${AT}', 'feat: x', 'feat: x', '${AT}');
       INSERT INTO tasks_commit_files (commit_sha, path, change_type) VALUES ('${SHA}', 'src/x.ts', 'M');
       INSERT INTO tasks_task_commits (task_id, commit_sha, link_kind, link_source, created_at)
         VALUES ('T1', '${SHA}', 'implements', 'commit-subject', '${AT}');
       INSERT INTO tasks_pull_requests (id, pr_number, repo_url, title, state, base_ref, head_ref, opened_at, created_at, updated_at)
         VALUES ('hashA:7', 7, 'https://github.com/o/r', 'feat', 'merged', 'main', 'feat/T1', '${AT}', '${AT}', '${AT}');
       INSERT INTO tasks_pr_commits (pr_id, commit_sha, position) VALUES ('hashA:7', '${SHA}', 0);
       INSERT INTO tasks_pr_tasks (pr_id, task_id, link_source, link_kind, created_at)
         VALUES ('hashA:7', 'T1', 'pr-title', 'implements', '${AT}');
       ${releaseSql('hashA', 'v2026.10.1')}
       INSERT INTO tasks_release_commits (release_id, commit_sha, position) VALUES ('hashA:v2026.10.1', '${SHA}', 0);
       INSERT INTO tasks_release_changes (id, release_id, task_id, change_type, summary, classified_at)
         VALUES ('chg-1', 'hashA:v2026.10.1', 'T1', 'feature', 'x', '${AT}');
       INSERT INTO tasks_release_changesets (id, release_id, changeset_id, task_ids, kind, summary, created_at)
         VALUES ('cs-a', 'hashA:v2026.10.1', 't1-x', '["T1"]', 'feat', 'x', '${AT}');
       INSERT INTO tasks_release_artifacts (release_id, artifact_type, identifier, version)
         VALUES ('hashA:v2026.10.1', 'npm', '@o/x', 'v2026.10.1');`,
    );
  }

  it('every table travels with its uid; B holds the same rows, and a release takes its uid as its local id', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    seedAll(a.db);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream); // own echo
    const ones = TABLES.map((t) => (t === 'tasks_lifecycle_stages' ? 2 : 1));
    expect(TABLES.map((t) => count(a.db, t))).toEqual(ones);
    expect(TABLES.map((t) => count(b.db, t))).toEqual(ones);
    expect(pick(contentChecksums(b.db))).toEqual(pick(contentChecksums(a.db)));
    const atB = releaseOf(b.db, 'v2026.10.1');
    expect(atB.id).toBe(atB.uid);
    expect(atB.uid).toBe(releaseOf(a.db, 'v2026.10.1').uid);
    expect(releaseChildren(b.db)).toEqual(releaseChildren(a.db));
    expect(conflictKeys(a.db)).toEqual([]);
    expect(conflictKeys(b.db)).toEqual([]);
  });

  it('the same release planned on both devices under different ids is one row; both changesets survive the UNIQUE version index', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const uniqueVersion = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_tasks_releases_version'",
        )
        .get();
    for (const r of [a, b])
      expect(uniqueVersion(r.db)).toEqual({ name: 'uq_tasks_releases_version' });
    write(
      a.db,
      `${releaseSql('hashA', 'v2026.10.2')}
       INSERT INTO tasks_release_changesets (id, release_id, changeset_id, task_ids, kind, summary, created_at)
         VALUES ('cs-a', 'hashA:v2026.10.2', 't1-a', '["T1"]', 'feat', 'from A', '${AT}');`,
    );
    write(
      b.db,
      `${releaseSql('hashB', 'v2026.10.2')}
       INSERT INTO tasks_release_changesets (id, release_id, changeset_id, task_ids, kind, summary, created_at)
         VALUES ('cs-b', 'hashB:v2026.10.2', 't2-b', '["T2"]', 'fix', 'from B', '${AT}');`,
    );
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      expect(count(r.db, 'tasks_releases')).toBe(1);
      expect(conflictsOf(r.db, 'guard')).toEqual([]);
      expect(conflictsOf(r.db, 'dangling-ref')).toEqual([]);
    }
    // Each device keeps its own local id for its own row.
    expect(releaseOf(a.db, 'v2026.10.2').id).toBe('hashA:v2026.10.2');
    expect(releaseOf(b.db, 'v2026.10.2').id).toBe('hashB:v2026.10.2');
    expect(releaseOf(b.db, 'v2026.10.2').uid).toBe(releaseOf(a.db, 'v2026.10.2').uid);
    const children = releaseChildren(a.db) as Array<{ version: string; v: string }>;
    expect(children.map((c) => [c.version, c.v])).toEqual([
      ['v2026.10.2', 't1-a'],
      ['v2026.10.2', 't2-b'],
    ]);
    expect(releaseChildren(b.db)).toEqual(children);
  });

  it('the same PR reconciled on both devices under different ids is one PR and one task link (#2282 review)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const prSql = (hash: string) =>
      `INSERT INTO tasks_pull_requests (id, pr_number, repo_url, title, state, base_ref, head_ref, opened_at, created_at, updated_at)
         VALUES ('${hash}:7', 7, 'https://github.com/o/r', 'feat', 'merged', 'main', 'feat/T1', '${AT}', '${AT}', '${AT}');
       INSERT INTO tasks_pr_tasks (pr_id, task_id, link_source, link_kind, created_at)
         VALUES ('${hash}:7', 'T1', 'pr-title', 'implements', '${AT}');`;
    write(a.db, prSql('hashA'));
    write(b.db, prSql('hashB'));
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const links = (db: DatabaseSync) =>
      db
        .prepare(
          `SELECT p.pr_number, p.uid, t.task_id, t.uid AS link FROM tasks_pr_tasks t
             JOIN tasks_pull_requests p ON p.id = t.pr_id`,
        )
        .all();
    for (const r of [a, b]) {
      expect([count(r.db, 'tasks_pull_requests'), count(r.db, 'tasks_pr_tasks')]).toEqual([1, 1]);
      expect(conflictsOf(r.db, 'guard')).toEqual([]);
    }
    expect(links(b.db)).toEqual(links(a.db));
    // Each device keeps its own local id for its own PR.
    expect(a.db.prepare('SELECT id FROM tasks_pull_requests').get()).toEqual({ id: 'hashA:7' });
    expect(b.db.prepare('SELECT id FROM tasks_pull_requests').get()).toEqual({ id: 'hashB:7' });
  });

  it('the same release change reconciled on both devices under different ids is one row (#2282 review)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const changeSql = (hash: string, id: string) =>
      `${releaseSql(hash, 'v2026.10.4')}
       INSERT INTO tasks_release_changes (id, release_id, task_id, change_type, summary, classified_at)
         VALUES ('${id}', '${hash}:v2026.10.4', 'T1', 'feature', 'x', '${AT}');`;
    // reconcile's id is a hash over the device-local release id.
    write(a.db, changeSql('hashA', 'chg-hash-a'));
    write(b.db, changeSql('hashB', 'chg-hash-b'));
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const changes = (db: DatabaseSync) =>
      db
        .prepare(
          `SELECT r.version, c.task_id, c.change_type, c.uid FROM tasks_release_changes c
             JOIN tasks_releases r ON r.id = c.release_id`,
        )
        .all();
    for (const r of [a, b]) {
      expect(count(r.db, 'tasks_release_changes')).toBe(1);
      expect(conflictsOf(r.db, 'guard')).toEqual([]);
    }
    expect(changes(b.db)).toEqual(changes(a.db));
  });

  it('a NULL task id keeps a change or PR link local: two of them never fold into one uid (#2282 review)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    const sqlFor = (hash: string, gone: string) =>
      `${releaseSql(hash, 'v2026.10.5')}
       INSERT INTO tasks_release_changes (id, release_id, task_id, change_type, summary, classified_at) VALUES
         ('chg-null-${hash}', '${hash}:v2026.10.5', NULL, 'feature', '${gone}: gone', '${AT}'),
         ('chg-t1-${hash}', '${hash}:v2026.10.5', 'T1', 'feature', 'T1: kept', '${AT}');
       INSERT INTO tasks_pull_requests (id, pr_number, repo_url, title, state, base_ref, head_ref, opened_at, created_at, updated_at)
         VALUES ('${hash}:8', 8, 'https://github.com/o/r', 'feat', 'merged', 'main', 'feat/x', '${AT}', '${AT}', '${AT}');
       INSERT INTO tasks_pr_tasks (pr_id, task_id, link_source, link_kind, created_at)
         VALUES ('${hash}:8', NULL, 'pr-body', 'implements', '${AT}');`;
    write(a.db, sqlFor('hashA', 'T5'));
    write(b.db, sqlFor('hashB', 'T6'));
    await push(a, stream);
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const nullRows = (db: DatabaseSync) => [
      db.prepare('SELECT summary, uid FROM tasks_release_changes WHERE task_id IS NULL').all(),
      db.prepare('SELECT uid FROM tasks_pr_tasks WHERE task_id IS NULL').all(),
    ];
    // Each device keeps its own local row, without a uid; nothing overwrote it.
    expect(nullRows(a.db)).toEqual([[{ summary: 'T5: gone', uid: null }], [{ uid: null }]]);
    expect(nullRows(b.db)).toEqual([[{ summary: 'T6: gone', uid: null }], [{ uid: null }]]);
    for (const r of [a, b]) {
      // The rows with a task id still sync as one row, and nothing is pending.
      expect(
        r.db.prepare("SELECT count(*) AS n FROM tasks_release_changes WHERE task_id = 'T1'").get(),
      ).toEqual({ n: 1 });
      expect(count(r.db, 'tasks_pull_requests')).toBe(1);
      expect(inboxCounts(r.db, STREAM)).not.toHaveProperty('pending');
      expect(conflictsOf(r.db, 'guard')).toEqual([]);
      // The local rows were never captured, so nothing waits on a missing uid.
      expect(
        r.db.prepare('SELECT count(*) AS n FROM _sync_capture WHERE uid IS NULL').get(),
      ).toEqual({ n: 0 });
    }
  });

  it('a concurrent status change converges on the shipped status (release.status.absorbing)', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(a.db, releaseSql('hashA', 'v2026.10.3'));
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    const pushedAt = new Date(nextClock()).toISOString();
    write(
      a.db,
      `UPDATE tasks_releases SET status = 'pushed', pushed_at = '${pushedAt}' WHERE version = 'v2026.10.3'`,
    );
    await push(a, stream);
    // B, offline, cancels the release; its op carries the later HLC.
    const cancelledAt = new Date(nextClock()).toISOString();
    write(
      b.db,
      `UPDATE tasks_releases SET status = 'cancelled', cancelled_at = '${cancelledAt}' WHERE version = 'v2026.10.3'`,
    );
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      expect(releaseOf(r.db, 'v2026.10.3')).toMatchObject({
        status: 'pushed',
        pushed_at: pushedAt,
      });
    }
    const rules = [a, b].flatMap((r) => conflictsOf(r.db, 'typed-rule').map((c) => c.rule));
    expect(rules).toContain('release.status.absorbing');
  });

  it('a child added on B while A deletes its parent is never lost silently: both record a revivable dangling ref, no orphan', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    seedAll(a.db);
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    // A cancels the release as cancelRelease does (children first, while the
    // release exists) and deletes the pipeline (its rows cascade, with ops).
    const atA = releaseOf(a.db, 'v2026.10.1').id;
    write(
      a.db,
      `DELETE FROM tasks_release_commits WHERE release_id = '${atA}';
       DELETE FROM tasks_release_changes WHERE release_id = '${atA}';
       DELETE FROM tasks_release_changesets WHERE release_id = '${atA}';
       DELETE FROM tasks_release_artifacts WHERE release_id = '${atA}';
       DELETE FROM tasks_releases WHERE id = '${atA}';
       DELETE FROM tasks_lifecycle_pipelines WHERE id = 'pipeline-T1';`,
    );
    await push(a, stream);
    // B, offline, adds a commit to the release and a gate result to a stage.
    const local = releaseOf(b.db, 'v2026.10.1').id;
    write(
      b.db,
      `INSERT INTO tasks_release_commits (release_id, commit_sha, position) VALUES ('${local}', '${'b'.repeat(40)}', 1);
       INSERT INTO tasks_lifecycle_gate_results (id, stage_id, gate_name, result, checked_at, checked_by)
         VALUES ('gate-T1-research-late', 'stage-T1-research', 'late', 'pass', '${AT}', 'agent');`,
    );
    await push(b, stream);
    await pull(a, stream);
    await pull(b, stream);
    const orphans = (db: DatabaseSync) =>
      db
        .prepare(
          `SELECT
             (SELECT count(*) FROM tasks_release_commits c WHERE NOT EXISTS (SELECT 1 FROM tasks_releases r WHERE r.id = c.release_id))
           + (SELECT count(*) FROM tasks_lifecycle_gate_results g WHERE NOT EXISTS (SELECT 1 FROM tasks_lifecycle_stages s WHERE s.id = g.stage_id)) AS n`,
        )
        .get();
    for (const r of [a, b]) expect(orphans(r.db)).toEqual({ n: 0 });
    // Both converge on the deletes, and on both the late children are voided
    // with a recorded, revivable dangling-ref conflict: never dropped silently.
    expect(TABLES.map((t) => count(b.db, t))).toEqual(TABLES.map((t) => count(a.db, t)));
    expect(count(b.db, 'tasks_releases')).toBe(0);
    for (const r of [a, b]) {
      expect(
        conflictsOf(r.db, 'dangling-ref')
          .map((c) => [c.table, c.resolution])
          .sort(),
      ).toEqual([
        ['tasks_lifecycle_gate_results', 'op-voided'],
        ['tasks_release_commits', 'op-voided'],
      ]);
      expect(conflictsOf(r.db, 'guard')).toEqual([]);
    }
  });
});

/** Resolve once the wall clock (and SQLite's capture time) has moved past the current millisecond. */
async function nextMillisecond(): Promise<void> {
  const start = Date.now();
  while (Date.now() <= start + 1) await new Promise((r) => setTimeout(r, 1));
}

describe('both devices list the same conflicts after a rebase under an unframed writer (T13866)', () => {
  /**
   * Two brain rows both replicas hold, then concurrent unframed edits (a
   * foreign connection, as the memory read side effects write): B edits each
   * row once and syncs first; A edits each row once and row 1 again. With
   * `pullFirst`, A pulls B's edits before pushing, so its edits are rewound
   * and replayed under them, and its echo comes back in a later page.
   */
  async function unframedRace(
    set: (n: 1 | 2, who: 'a' | 'b', k: number) => string,
    pullFirst: boolean,
    aAfterB = true,
  ) {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO brain_observations (id, type, title, created_at, citation_count) VALUES
         ('O-1', 'discovery', 'one', '2026-10-17T15:00:00.000Z', 0),
         ('O-2', 'discovery', 'two', '2026-10-17T15:00:00.000Z', 0);`,
    );
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    for (const n of [1, 2] as const)
      b.db.exec(`UPDATE brain_observations SET ${set(n, 'b', 1)} WHERE id = 'O-${n}'`);
    // gh#2366, gh#2405: A's edits must be LATER than B's. In the same
    // millisecond the HLCs can tie on (phys, ctr) and fall to the random
    // replica ids: when B won the tie, A's second edit of row 1 beat B again
    // and recorded a second conflict for that row (3 listed, not 2).
    if (aAfterB) await nextMillisecond();
    for (const n of [1, 2] as const)
      a.db.exec(`UPDATE brain_observations SET ${set(n, 'a', 1)} WHERE id = 'O-${n}'`);
    a.db.exec(`UPDATE brain_observations SET ${set(1, 'a', 2)} WHERE id = 'O-1'`);
    await push(b, stream);
    await pull(b, stream);
    if (pullFirst) await pull(a, stream);
    await push(a, stream);
    await pull(a, stream);
    await pull(b, stream);
    return { a, b };
  }

  for (const pullFirst of [true, false]) {
    it(`a divergent edit is listed on both devices, the origin included (${pullFirst ? 'A pulls before pushing' : 'A pushes first'})`, async () => {
      const { a, b } = await unframedRace(
        (n, who, k) => `title = '${who}${k} edit of ${n}'`,
        pullFirst,
      );
      const keys = conflictKeys(b.db);
      expect(keys.filter((k) => k.endsWith('|title'))).toHaveLength(2);
      expect(conflictKeys(a.db)).toEqual(keys);
      expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    });
  }

  it('in the same millisecond the devices still agree: one conflict per concurrent overwrite', async () => {
    // A true HLC tie falls to the (random) replica ids. Either way both devices
    // converge and list the same conflicts: row 2 once, row 1 once when A's
    // first edit won the tie, twice when B's did and A's second edit beat it.
    const { a, b } = await unframedRace(
      (n, who, k) => `title = '${who}${k} edit of ${n}'`,
      true,
      false,
    );
    const keys = conflictKeys(b.db).filter((k) => k.endsWith('|title'));
    expect(conflictKeys(a.db)).toEqual(conflictKeys(b.db));
    expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
    const perRow = new Map<string, number>();
    for (const k of keys) perRow.set(k, (perRow.get(k) ?? 0) + 1);
    expect([...perRow.values()].sort()).toEqual(keys.length === 2 ? [1, 1] : [1, 2]);
    expect([2, 3]).toContain(keys.length);
  });

  it('memory-read bumps of citation_count and updated_at on both devices are no conflict anywhere', async () => {
    const { a, b } = await unframedRace(
      (_n, who, k) =>
        `citation_count = citation_count + 1, updated_at = '2026-10-17 15:33:${who === 'a' ? 57 + k : 13}'`,
      true,
    );
    expect(conflictKeys(a.db)).toEqual([]);
    expect(conflictKeys(b.db)).toEqual([]);
    expect(contentChecksums(a.db)).toEqual(contentChecksums(b.db));
  });
});

describe('a local write made while an apply runs keeps its value (T16452)', () => {
  const newTask = (id: string): string =>
    `INSERT INTO tasks_tasks (id, title, type, priority, uid, birth_fp, status)
     VALUES ('${id}', 'shared', 'task', 'medium', 'uid-${id}', 'fp-${id}', 'pending');`;
  const retitle = (r: Replica, id: string, title: string): void =>
    write(r.db, `UPDATE tasks_tasks SET title = '${title}' WHERE id = '${id}'`);
  const titleOf = (r: Replica, id: string): unknown => task(r.db, id)?.title;
  /** Every read of the clock takes 60 ms, so other writers get a turn after each page. */
  const slowNow = (): number => {
    clockOffsetMs += 60;
    return nextClock();
  };

  /** A holds an unsent title of T1; the stream brings B's edits of T2, T1 and T3, one page each. */
  async function beforePull() {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(a.db, ['T1', 'T2', 'T3', 'T4'].map(newTask).join(' '));
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    retitle(a, 'T1', 'before the pull');
    for (const id of ['T2', 'T1', 'T3']) retitle(b, id, 'from B');
    await push(b, stream);
    return { a, b, stream };
  }

  it('the page that rebases the same column does not write an older value over it', async () => {
    const { a, b, stream } = await beforePull();
    let turns = 0;
    let wroteAt = 0;
    const out = await pull(
      a,
      stream,
      undefined,
      {
        pageOps: 1,
        writerTurn: () => {
          turns += 1;
          if (turns === 1) {
            wroteAt = nextClock();
            retitle(a, 'T1', 'during the pull');
          } else retitle(a, 'T4', `turn ${turns}`); // a writer that never rests
        },
      },
      { now: slowNow },
    );
    expect(turns, 'a writer had its turn between the pages').toBeGreaterThanOrEqual(2);
    expect(out.apply).toMatchObject({ deferred: 0 });
    expect(['T1', 'T2', 'T3'].map((id) => titleOf(a, id))).toEqual([
      'during the pull',
      'from B',
      'from B',
    ]);

    const before = stream.segments.length;
    await push(a, stream);
    const sent = stream.segments
      .slice(before)
      .flatMap((s) => JSON.parse(inflateRawSync(s.plaintext).toString('utf8')) as LedgerTxn[])
      .flatMap((t) => t.ops)
      .filter((o) => o.u === 'uid-T1');
    expect(sent.map((o) => [o.b?.title, o.a?.title])).toEqual([
      ['shared', 'before the pull'],
      ['before the pull', 'during the pull'],
    ]);
    const [first = '', second = ''] = sent.map((o) => o.h);
    expect(second > first, 'the later write has the later clock').toBe(true);
    expect(parseHlc(second).phys).toBeGreaterThanOrEqual(wroteAt);
    for (const r of [a, b, a]) await pull(r, stream);
    for (const r of [a, b]) expect(titleOf(r, 'T1')).toBe('during the pull');
    expect(contentChecksums(b.db)).toEqual(contentChecksums(a.db));
  });

  it('a write that cannot be sealed in time leaves the rest for the next apply', async () => {
    const { a, b, stream } = await beforePull();
    let held = false;
    const out = await pull(
      a,
      stream,
      undefined,
      {
        pageOps: 1,
        writerTurn: () => {
          held = true;
          retitle(a, 'T1', 'during the pull');
        },
      },
      { now: slowNow, seal: () => (held ? undefined : settle(a)) },
    );
    expect(titleOf(a, 'T1')).toBe('during the pull');
    expect(out.apply).toMatchObject({ applied: 1, deferred: 2 });

    expect((await pull(a, stream)).apply).toMatchObject({ deferred: 0 });
    expect(['T1', 'T2', 'T3'].map((id) => titleOf(a, id))).toEqual([
      'during the pull',
      'from B',
      'from B',
    ]);
    await push(a, stream);
    await pull(b, stream);
    expect(titleOf(b, 'T1')).toBe('during the pull');
  });
});

describe('no value is lost without a conflict (T16716, T16717)', () => {
  /** What the conflicts of a device say was lost of one column. */
  const lost = (db: DatabaseSync, column: string) =>
    listConflicts(db, { stream: STREAM })
      .filter((c) => c.columns.includes(column))
      .map((c) => (c.incoming ?? c.local)?.[column]);

  it.each([
    ['delete', true],
    ['edit', false],
  ])('an edit older than the delete is recorded on both devices, the %s synced first', async (_, deleteFirst) => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1', 'shared', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`,
    );
    await push(a, stream);
    await pull(b, stream);
    await pull(a, stream);
    write(a.db, "UPDATE tasks_tasks SET title = 'words of A' WHERE id = 'T1'");
    write(b.db, "DELETE FROM tasks_tasks WHERE id = 'T1'");
    for (const r of deleteFirst ? [b, a] : [a, b]) await push(r, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      expect(task(r.db, 'T1')).toBeUndefined();
      expect(lost(r.db, 'title')).toEqual(['words of A']);
    }
  });

  it.each([
    ['its clock, after a delete', false, 'delete'],
    ['its clock, after a delete', true, 'delete'],
    ['a pinned clock, against a newer edit', false, 'edit'],
    ['a pinned clock, against a newer edit', true, 'edit'],
  ])('an edit that a new replica id sends with %s is recorded once (the original sent: %s)', async (_, sent, against) => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(
      a.db,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1', 'shared', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')`,
    );
    await push(a, stream);
    await pull(b, stream);
    const sentTxns = () =>
      JSON.parse(
        inflateRawSync(stream.segments.at(-1)?.plaintext ?? '').toString('utf8'),
      ) as LedgerTxn[];
    const [base] = sentTxns();
    if (!base) throw new Error('nothing was sent');
    // The edit of A under its old id: on the stream, or never sent.
    let clock = encodeHlc({ phys: nextClock(), ctr: 0, replica: replicaOf(a) });
    if (sent) {
      write(a.db, "UPDATE tasks_tasks SET title = 'words of A' WHERE id = 'T1'");
      await push(a, stream);
      clock = sentTxns().at(-1)?.ops[0]?.h ?? '';
    }
    write(
      b.db,
      against === 'delete'
        ? "DELETE FROM tasks_tasks WHERE id = 'T1'"
        : "UPDATE tasks_tasks SET title = 'words of B' WHERE id = 'T1'",
    );
    await push(b, stream);
    const successor = randomUUID();
    const hlc = encodeHlc({ phys: nextClock(), ctr: 0, replica: successor });
    const again = { t: 'tasks_tasks', u: 'uid-T1', o: 'U' as const, a: { title: 'words of A' } };
    const txn = signTxn(KEYS['dev-a'], STREAM, {
      ...base,
      txn: `${successor}:1`,
      hlc,
      ops: [
        against === 'delete'
          ? { ...again, h: clock, b: { title: 'shared' } }
          : { ...again, h: hlc, fh: { title: clock } },
      ],
    });
    stream.append(deflateRawSync(Buffer.from(JSON.stringify([txn]))), 0, successor, 'dev-a');
    await pull(b, stream);
    expect(task(b.db, 'T1')?.title).toBe(against === 'delete' ? undefined : 'words of B');
    expect(lost(b.db, 'title')).toEqual(['words of A']);
  });

  const SHA = 'c'.repeat(64);

  /** Two devices with `ids`, and a way for A to send ops under a new replica id. */
  async function withSuccessor(ids: readonly string[]) {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (const id of ids) {
      write(
        a.db,
        `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
         VALUES ('${id}', 'shared', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`,
      );
    }
    await push(a, stream);
    await pull(b, stream);
    const sent = () =>
      stream.segments.flatMap(
        (x) => JSON.parse(inflateRawSync(x.plaintext).toString('utf8')) as LedgerTxn[],
      );
    const [base] = sent();
    if (!base) throw new Error('nothing was sent');
    const successor = randomUUID();
    let n = 0;
    return {
      a,
      b,
      stream,
      now: (replica = successor) => encodeHlc({ phys: nextClock(), ctr: 0, replica }),
      /** The clock of the newest op sent for a row. */
      clockOf: (id: string) =>
        sent()
          .flatMap((t) => t.ops)
          .findLast((op) => op.u === `uid-${id}`)?.h ?? '',
      send: (ops: LedgerTxn['ops']) => {
        n += 1;
        const hlc = encodeHlc({ phys: nextClock(), ctr: 0, replica: successor });
        const txn = signTxn(KEYS['dev-a'], STREAM, { ...base, txn: `${successor}:${n}`, hlc, ops });
        const body = deflateRawSync(Buffer.from(JSON.stringify([txn])));
        stream.append(body, n - 1, successor, 'dev-a');
      },
    };
  }
  const retitle = (id: string, title: string) =>
    `UPDATE tasks_tasks SET title = '${title}' WHERE id = '${id}'`;

  it('the clock of another row proves nothing about this one', async () => {
    const { a, b, stream, now, clockOf, send } = await withSuccessor(['T1', 'T2']);
    write(a.db, retitle('T2', 'sent'));
    await push(a, stream);
    await pull(b, stream);
    write(b.db, retitle('T1', 'words of B'));
    await push(b, stream);
    send([
      {
        t: 'tasks_tasks',
        u: 'uid-T1',
        o: 'U',
        h: now(),
        fh: { title: clockOf('T2') },
        a: { title: 'words of A' },
      },
    ]);
    await pull(b, stream);
    expect(lost(b.db, 'title')).toEqual(['words of A']);
  });

  it.each([
    'void',
    'refused-schema',
  ])('an original that was %s here proves nothing', async (status) => {
    const { a, b, stream, now, clockOf, send } = await withSuccessor(['T1']);
    write(a.db, retitle('T1', 'words of A'));
    await push(a, stream);
    await pull(b, stream);
    write(b.db, retitle('T1', 'words of B'));
    await push(b, stream);
    await pull(b, stream);
    const at = clockOf('T1') && stream.segments.findLast((x) => x.replicaId === replicaOf(a))?.seq;
    b.db.prepare('UPDATE _sync_inbox SET status = ? WHERE seq = ?').run('void', at ?? -1);
    if (status === 'refused-schema') {
      // Refused for a newer format: it stays so, whatever the pull tries again.
      b.db
        .prepare('UPDATE _sync_inbox SET status = ?, schema_version = 9999 WHERE seq = ?')
        .run(status, at ?? -1);
    }
    const words = stream.segments
      .filter((x) => x.replicaId === replicaOf(a))
      .flatMap((x) => JSON.parse(inflateRawSync(x.plaintext).toString('utf8')) as LedgerTxn[])
      .flatMap((t) => t.ops)
      .find((op) => op.a?.title === 'words of A');
    send([
      {
        t: 'tasks_tasks',
        u: 'uid-T1',
        o: 'U',
        h: now(),
        fh: { title: words?.h ?? '' },
        a: { title: 'words of A' },
      },
    ]);
    await pull(b, stream);
    expect(lost(b.db, 'title')).toEqual(['words of A']);
  });

  it('a delete from a file that was put back records the edit it does not know', async () => {
    const { a, b, stream, now, send } = await withSuccessor(['T1']);
    write(a.db, retitle('T1', 'words of A'));
    await push(a, stream);
    send([
      {
        t: 'tasks_tasks',
        u: 'uid-T1',
        o: 'D',
        h: now(),
        b: { title: 'shared', type: 'task', status: 'pending', priority: 'medium' },
      },
    ]);
    await pull(b, stream);
    expect(task(b.db, 'T1')).toBeUndefined();
    expect(lost(b.db, 'title')).toEqual(['words of A']);
  });

  it('a normal pull opens no conflict; after an id change only what never left opens one', async () => {
    const ids = Array.from({ length: 55 }, (_, i) => `T${i + 1}`);
    const { a, b, stream, now, clockOf, send } = await withSuccessor(ids);
    const sentIds = ids.slice(0, 50);
    for (const id of sentIds) write(a.db, retitle(id, `A ${id}`));
    await push(a, stream);
    await pull(b, stream);
    const clocks = new Map(sentIds.map((id) => [id, clockOf(id)]));
    const unsent = now(replicaOf(a));
    for (const id of ids) write(b.db, retitle(id, `B ${id}`));
    await push(b, stream);
    await pull(b, stream);
    expect(conflictKeys(b.db)).toEqual([]);

    // The new id sends all 55 again: 50 are on the stream, 5 never left.
    send(
      ids.map((id) => ({
        t: 'tasks_tasks',
        u: `uid-${id}`,
        o: 'U' as const,
        h: now(),
        fh: { title: clocks.get(id) ?? unsent },
        a: { title: `A ${id}` },
      })),
    );
    await pull(b, stream);
    expect(lost(b.db, 'title').sort()).toEqual(
      ids
        .slice(50)
        .map((id) => `A ${id}`)
        .sort(),
    );
  }, 120_000);

  it('deletes of rows another computer made open no conflict in a normal pull', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (let i = 0; i < 20; i++) {
      write(
        a.db,
        `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
           VALUES ('T${i}', 'task ${i}', 'task', 'pending', 'medium', 'uid-T${i}', 'fp-T${i}');
         INSERT INTO docs_publications (owner_id, blob_name, published_path, last_blob_sha, published_at)
           VALUES ('T1', 'doc-${i}', 'docs/${i}.md', '${SHA}', '2026-12-01T10:00:00.000Z')`,
      );
    }
    await push(a, stream);
    await pull(b, stream);
    write(b.db, "UPDATE tasks_tasks SET title = title || ' edited' WHERE id < 'T15'");
    write(b.db, 'DELETE FROM tasks_tasks');
    write(b.db, 'DELETE FROM docs_publications');
    await push(b, stream);
    await pull(b, stream);
    await pull(a, stream);
    for (const r of [a, b]) {
      expect(conflictKeys(r.db)).toEqual([]);
      expect(r.db.prepare('SELECT count(*) AS n FROM tasks_tasks').get()).toEqual({ n: 0 });
      expect(r.db.prepare('SELECT count(*) AS n FROM docs_publications').get()).toEqual({ n: 0 });
    }
  });

  it('a device that takes back 1,000 changes of its own opens no conflict', async () => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    for (let i = 0; i < 200; i++) {
      const at = new Date(nextClock()).toISOString();
      const add = (sha: string) =>
        `INSERT INTO docs_publications (owner_id, blob_name, published_path, last_blob_sha, published_at)
         VALUES ('T1', 'doc-${i}', 'docs/${i}.md', '${sha}', '${at}')`;
      write(a.db, add('first'));
      write(
        a.db,
        `UPDATE docs_publications SET last_blob_sha = 'second' WHERE blob_name = 'doc-${i}'`,
      );
      write(a.db, `DELETE FROM docs_publications WHERE blob_name = 'doc-${i}'`);
      write(a.db, add('third'));
      write(
        a.db,
        i % 2 === 0
          ? `DELETE FROM docs_publications WHERE blob_name = 'doc-${i}'`
          : `UPDATE docs_publications SET last_blob_sha = 'last' WHERE blob_name = 'doc-${i}'`,
      );
    }
    await push(a, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      expect(conflictKeys(r.db)).toEqual([]);
      expect(
        r.db
          .prepare('SELECT DISTINCT last_blob_sha AS v, count(*) AS n FROM docs_publications')
          .all(),
      ).toEqual([{ v: 'last', n: 100 }]);
    }
  }, 120_000);

  const row = {
    docs_attachments: {
      column: 'type',
      values: ['note', 'spec'],
      sql: (id: string, type: string, at: string) =>
        `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, type)
         VALUES ('${id}', '${SHA}', '{"kind":"blob"}', '${at}', 1, '${type}')`,
    },
    tasks_releases: {
      column: 'notes',
      values: ['notes of A', 'notes of B'],
      sql: (id: string, notes: string, at: string) =>
        `INSERT INTO tasks_releases (id, version, status, planned_at, created_at, notes)
         VALUES ('${id}', 'v1.0.0', 'planned', '${at}', '${at}', '${notes}')`,
    },
    docs_publications: {
      column: 'last_blob_sha',
      values: ['a'.repeat(64), 'b'.repeat(64)],
      sql: (_id: string, sha: string, at: string) =>
        `INSERT INTO docs_publications (owner_id, blob_name, published_path, last_blob_sha, published_at)
         VALUES ('T1', 'plan', 'docs/plan/plan.md', '${sha}', '${at}')`,
    },
  };

  it.each(
    Object.entries(row).flatMap(([table, x]) => [
      { table, first: 'A', ...x },
      { table, first: 'B', ...x },
    ]),
  )('two devices create one $table row, $first synced first: the lost value is in a conflict', async ({
    table,
    first,
    column,
    values: [ofA = '', ofB = ''],
    sql,
  }) => {
    const { a, b } = await twoDevices();
    const stream = fakeStream();
    write(a.db, sql('id-a', ofA, '2026-12-01T10:00:00.000Z'));
    write(b.db, sql('id-b', ofB, '2026-12-02T10:00:00.000Z'));
    for (const r of first === 'A' ? [a, b] : [b, a]) await push(r, stream);
    await pull(a, stream);
    await pull(b, stream);
    for (const r of [a, b]) {
      // B wrote later, so its value stands everywhere; the two times are no conflict.
      expect(r.db.prepare(`SELECT ${column} AS v FROM ${table}`).all()).toEqual([{ v: ofB }]);
      expect(lost(r.db, column)).toEqual([ofA]);
      expect(listConflicts(r.db, { stream: STREAM }).map((c) => c.columns)).toEqual([[column]]);
    }
  });
});
