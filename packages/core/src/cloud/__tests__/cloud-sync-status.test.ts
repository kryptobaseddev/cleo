/**
 * `cleo cloud status`'s per-store sync block (T12998, partial build): the
 * local journal facts, and every server-side field unknown with its reason.
 * Read-only: the store file is unchanged by a read.
 *
 * @task T12998
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CloudStatusSync,
  CloudStatusSyncStream,
  CloudSyncUnknown,
  CloudWarning,
} from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../../store/dual-scope-db.js';
import { INTENT_INSERT, recordApplyIntents } from '../../store/sync/apply-intent.js';
import {
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../../store/sync/capture.js';
import { markSyncDisabled } from '../../store/sync/disable.js';
import { setSyncFlag } from '../../store/sync/flags.js';
import { takeReadableStep } from '../../store/sync/readable-stream.js';
import { sealPending } from '../../store/sync/sealer.js';
import { readCloudSyncStatus, withServerFacts } from '../nexus-cloud-status.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');

/** A server fact this status did not get (T13717). */
const NO_SERVER: CloudSyncUnknown = { known: false, needs: 'server', reason: 'x' };

/**
 * A fully typed sync stream (T13717): nothing unsent, pulled to `pulled`, and
 * every server fact unknown, so `withServerFacts` is the only thing that fills them.
 */
function streamFixture(
  stream: string,
  scope: 'project' | 'global',
  pulled: number,
): CloudStatusSyncStream {
  return {
    scope,
    stream,
    dbPath: `/tmp/${scope}.db`,
    journalInstalled: true,
    flags: { capture: true, seal: true, push: true, pull: true, strict: false },
    unsealedOps: 0,
    oldestUnsealedAtMs: null,
    lastSealedSeq: pulled,
    genesisCut: 0,
    genesisPending: false,
    quarantined: {},
    suspectTables: [],
    held: { count: 0, oldestAt: null, long: [], warnDays: 7 },
    undo: { bytes: 0, budget: 268435456, state: 'ok', exceededAt: null },
    seenTxns: { rows: 0, bytes: 0, byStream: {} },
    unsentOps: { known: true, value: 0 },
    lastPushedSeq: { known: true, value: pulled },
    lastPulledSeq: { known: true, value: pulled },
    serverHeadSeq: NO_SERVER,
    devices: NO_SERVER,
    openConflicts: { known: true, value: 0 },
    lag: NO_SERVER,
  };
}
const REPLICA = '01929a3e-7f00-7000-8000-000000000001';

let dir: string;
let projectRoot: string;
let home: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-cloud-sync-'));
  projectRoot = join(dir, 'project');
  home = join(dir, 'cleo');
  mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
  mkdirSync(home, { recursive: true });
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  dbPath = join(projectRoot, '.cleo', 'cleo.db');
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** A project store; with `journal`, capture (and seal) on over the sync schema. */
async function store(journal: boolean): Promise<DatabaseSync> {
  const handle = await openDualScopeDbAtPath('project', dbPath);
  const db = handle.db.$client as DatabaseSync;
  if (journal) {
    setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
    setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  }
  return db;
}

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

let clock = 1_790_000_000_000;
const seal = (db: DatabaseSync) =>
  sealPending(db, {
    scope: 'project',
    replica: REPLICA,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });

async function projectBlock() {
  _resetDualScopeDbCache();
  const warnings: CloudWarning[] = [];
  const sync = await readCloudSyncStatus(projectRoot, 'project:p1', warnings, home);
  const project = sync?.streams.find((s) => s.scope === 'project');
  return { sync, project, warnings };
}

describe('cloud status sync block (T12998)', () => {
  it('flags off and no journal: every flag off, zero counts, no failure', async () => {
    await store(false);
    const { sync, project, warnings } = await projectBlock();
    expect(sync?.partial).toBe(true);
    expect(warnings).toEqual([]);
    expect(project).toMatchObject({
      stream: 'project:p1',
      journalInstalled: false,
      flags: { capture: false, seal: false, push: false, pull: false, strict: false },
      unsealedOps: 0,
      lastSealedSeq: null,
      quarantined: {},
      seenTxns: { rows: 0, bytes: 0, byStream: {} },
    });
  });

  it('behind: captured changes not yet sealed are counted with the oldest capture time', async () => {
    const db = await store(true);
    addTask(db, 'T1');
    addTask(db, 'T2');
    const { project } = await projectBlock();
    expect(project?.journalInstalled).toBe(true);
    expect(project?.flags.capture).toBe(true);
    expect(project?.unsealedOps).toBeGreaterThan(0);
    // They are part of what is not sent (T16195).
    expect(project?.unsentOps).toEqual({ known: true, value: project?.unsealedOps });
    expect(project?.oldestUnsealedAtMs).not.toBeNull();
    expect(project?.lastSealedSeq).toBeNull();
  });

  it('readable sync: state, marks and last comparison of a stream that has one; absent otherwise (T15185)', async () => {
    await store(true);
    expect((await projectBlock()).project).not.toHaveProperty('readable');
    takeReadableStep(await store(true), ['project:p1'], {
      kind: 'trial',
      epoch: 'e1',
      replicaId: REPLICA,
      handshakeId: 'h1',
    });
    expect((await projectBlock()).project?.readable).toEqual([
      { stream: 'project:p1', state: 'trial', stop: null, blocked: null, comparison: null },
    ]);
  });

  it('ahead: sealed ops report the last sealed seq and count as unsent; nothing pushed or pulled yet (T13370)', async () => {
    const db = await store(true);
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    seal(db);
    const { project } = await projectBlock();
    expect(project?.unsealedOps).toBe(0);
    expect(project?.lastSealedSeq).toBeGreaterThanOrEqual(1);
    // The outbox (T12343) exists: both sealed inserts wait to be sent.
    expect(project?.unsentOps).toEqual({ known: true, value: 2 });
    expect(project?.genesisCut).toBeNull();
    for (const field of [
      'lastPushedSeq',
      'lastPulledSeq',
      'serverHeadSeq',
      'devices',
      'lag',
    ] as const) {
      // T13717: S4 has shipped, so no reason may name it (or the outbox, T12343).
      const fact = project?.[field];
      expect(fact?.known).toBe(false);
      if (fact && !fact.known) {
        expect(['sync', 'server']).toContain(fact.needs);
        expect(fact.reason).not.toMatch(/S4|T12343|lands|not built yet/);
      }
    }
    // The apply's conflict log is local (T12997): known, and empty here.
    expect(project?.openConflicts).toEqual({ known: true, value: 0 });
  });

  it('folded txns (own history below a genesis cut) count toward lastSealedSeq; inherited ones do not', async () => {
    const db = await store(true);
    addTask(db, 'T1');
    seal(db);
    addTask(db, 'T2');
    seal(db);
    const own = (db.prepare('SELECT max(local_seq) AS seq FROM _sync_txn').get() as { seq: number })
      .seq;
    db.prepare("UPDATE _sync_txn SET state = 'folded'").run();
    db.prepare(
      `INSERT INTO _sync_txn (txn, local_seq, replica, hlc, scope, via, kind, op_count, state, sealed_at_ms)
       VALUES ('other:999', 999, 'other', 'h', 'project', 'test', 'write', 0, 'inherited', 1)`,
    ).run();
    const { project } = await projectBlock();
    expect(project?.lastSealedSeq).toBe(own);
  });

  it('conflicted: captures the sealer holds aside are reported per table', async () => {
    const db = await store(true);
    db.prepare(
      `INSERT INTO _sync_quarantine (seq, tbl, op, rk, uid, img, at_ms, frame, reason, quarantined_at_ms)
       VALUES (1, 'tasks_tasks', 'u', 'rk1', 'uid-1', '{}', 1, NULL, 'unreadable', 2)`,
    ).run();
    const { project } = await projectBlock();
    expect(project?.quarantined).toEqual({ tasks_tasks: 1 });
  });

  it('reports the seen-txn ledger per stream from the per-origin counts the pull keeps (T13317, T13318)', async () => {
    const db = await store(true);
    // stream + txn text + an 8-byte seq per row, as the pull counts them.
    const row = (stream: string, txn: string) => stream.length + txn.length + 8;
    const floor = db.prepare(
      'INSERT INTO _sync_seen_floor (stream, origin, staged_upto, seen_rows, seen_bytes) VALUES (?, ?, ?, ?, ?)',
    );
    floor.run('project:p1', 'r1', 2, 2, row('project:p1', 'r1:1') + row('project:p1', 'r1:2'));
    floor.run('project:p1', 'r3', 7, 0, 0); // fully pruned: no rows, no stream entry of its own
    floor.run('home:u1', 'r2', 1, 1, row('home:u1', 'r2:1'));
    // The ledger itself is never walked: a stray row with no count is not reported.
    db.prepare('INSERT INTO _sync_seen_txn (stream, txn, seq) VALUES (?, ?, ?)').run(
      'project:p9',
      'r9:1',
      1,
    );
    const { project } = await projectBlock();
    expect(project?.seenTxns).toEqual({
      rows: 3,
      bytes: 2 * row('project:p1', 'r1:1') + row('home:u1', 'r2:1'),
      byStream: { 'home:u1': 1, 'project:p1': 2 },
    });
    // A read never prunes: the next read sees the same rows.
    expect((await projectBlock()).project?.seenTxns.rows).toBe(3);
  });

  it('is read-only: the store file is unchanged by a read', async () => {
    const db = await store(true);
    addTask(db, 'T1');
    _resetDualScopeDbCache();
    const before = { bytes: readFileSync(dbPath), mtime: statSync(dbPath).mtimeMs };
    await projectBlock();
    expect(readFileSync(dbPath).equals(before.bytes)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(before.mtime);
  });

  it('names who turned sync off on purpose, when and why (T16333)', async () => {
    markSyncDisabled(await store(true), { by: 'agent-a', reason: 'large backlog' });
    const { project } = await projectBlock();
    expect(project?.disabled).toMatchObject({
      by: 'agent-a',
      sessionId: null,
      reason: 'large backlog',
    });
  });

  it('no store anywhere: no block', async () => {
    const warnings: CloudWarning[] = [];
    expect(await readCloudSyncStatus(null, null, warnings, home)).toBeUndefined();
  });

  it('changes a pull applied are not unsent; a local one after them is (T16346)', async () => {
    const db = await store(true);
    db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(db, 'apply', 'test') as string;
    db.exec(
      "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T1', 'one', 'task', 'pending', 'medium', 'uid-T1', 'fp-T1')",
    );
    const image = JSON.parse(
      (db.prepare('SELECT img FROM _sync_capture').get() as { img: string }).img,
    ) as Record<string, string>;
    recordApplyIntents(db, frame, [
      { tbl: 'tasks_tasks', uid: 'uid-T1', col: INTENT_INSERT, enc: '' },
      ...Object.entries(image).map(([col, enc]) => ({
        tbl: 'tasks_tasks',
        uid: 'uid-T1',
        col,
        enc,
      })),
    ]);
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    expect((await projectBlock()).project).toMatchObject({
      unsealedOps: 0,
      oldestUnsealedAtMs: null,
    });
    addTask(await store(true), 'T2');
    expect((await projectBlock()).project?.unsealedOps).toBe(1);
  });
});

describe('cloud status sync block: live facts, no stale slice text (T13717)', () => {
  it('a store with no journal names its real state, never a shipped slice (S4/T12343)', async () => {
    await store(false);
    const { project } = await projectBlock();
    for (const field of [
      'unsentOps',
      'lastPushedSeq',
      'lastPulledSeq',
      'serverHeadSeq',
      'devices',
      'openConflicts',
      'lag',
    ] as const) {
      const fact = project?.[field];
      expect(fact?.known).toBe(false);
      if (fact && !fact.known) {
        expect(fact.needs === 'S4' || fact.needs === 'T12343').toBe(false);
        expect(fact.reason).not.toMatch(/S4|T12343|lands|not built yet/);
      }
    }
  });

  it('withServerFacts fills the head for the matching stream, and a zero lag once at head', async () => {
    const db = await store(true);
    addTask(db, 'T1');
    seal(db);
    const { sync } = await projectBlock();
    expect(sync).toBeDefined();
    if (!sync) return;
    const filled = withServerFacts(sync, { streamId: 'project:p1', headSeq: 7 });
    const project = filled.streams.find((s) => s.scope === 'project');
    expect(project?.serverHeadSeq).toEqual({ known: true, value: 7 });
    // One sealed op is still unsent, so lag is not zero and keeps its reason.
    expect(project?.lag.known).toBe(false);
    // Another stream is left alone.
    const other = withServerFacts(sync, { streamId: 'project:other', headSeq: 7 });
    expect(other.streams.find((s) => s.scope === 'project')?.serverHeadSeq.known).toBe(false);
    expect(withServerFacts(sync, null)).toBe(sync);
  });

  it('withServerFacts reports a zero lag when nothing is unsent and the head is pulled', () => {
    const sync: CloudStatusSync = {
      streams: [streamFixture('project:p1', 'project', 5)],
      partial: true,
    };
    const out = withServerFacts(sync, { streamId: 'project:p1', headSeq: 5 }).streams[0];
    expect(out?.lag).toEqual({ known: true, value: { ops: 0, ms: 0 } });
    const behind = withServerFacts(sync, { streamId: 'project:p1', headSeq: 9 }).streams[0];
    expect(behind?.lag.known).toBe(false);
  });
});

describe('withServerFacts: at the head is not exchanged while something waits (T16195)', () => {
  const incoming = { waiting: 0, staged: 0, pending: 0, heldSkew: 0, refusedSchema: 0 };
  const applyError = { at: '2026-12-28T00:00:00.000Z', message: 'boom' };
  it.each<[string, Partial<CloudStatusSyncStream>, string]>([
    ['staged', { incoming: { ...incoming, waiting: 2, staged: 2 } }, '2 received transaction(s)'],
    ['a failed apply', { applyError }, 'the last apply failed: boom'],
    ['unsent changes', { unsentOps: { known: true, value: 3 } }, '3 local change(s) not sent'],
    ['held writes', { held: { count: 1, oldestAt: null, long: [], warnDays: 7 } }, '1 local write'],
    ['quarantined captures', { quarantined: { tasks_tasks: 1 } }, '1 capture(s) quarantined'],
  ])('%s', (_name, over, reason) => {
    const s = { ...streamFixture('project:p1', 'project', 5), incoming, applyError: null };
    const lag = (x: CloudStatusSyncStream) =>
      withServerFacts({ streams: [x], partial: true }, { streamId: 'project:p1', headSeq: 5 })
        .streams[0]?.lag;
    expect(lag(s)).toEqual({ known: true, value: { ops: 0, ms: 0 } });
    expect(lag({ ...s, ...over })).toMatchObject({
      known: false,
      needs: 'sync',
      reason: expect.stringContaining(reason),
    });
  });
});

describe('withServerFacts: several streams, devices and the home head (T13717)', () => {
  const mk = (stream: string, scope: 'project' | 'global'): CloudStatusSyncStream =>
    streamFixture(stream, scope, 4);

  it("fills the global store head and each stream's devices from its own facts", () => {
    const sync: CloudStatusSync = {
      streams: [mk('project:p1', 'project'), mk('home:u1', 'global')],
      partial: true,
    };
    const out = withServerFacts(sync, [
      { streamId: 'project:p1', headSeq: 6, devices: [{ deviceId: 'd1', lastSyncAt: 't1' }] },
      { streamId: 'home:u1', headSeq: 4, devices: [{ deviceId: 'd1', lastSyncAt: null }] },
    ]);
    const [project, global] = out.streams;
    expect(project?.serverHeadSeq).toEqual({ known: true, value: 6 });
    expect(project?.lag.known).toBe(false);
    expect(project?.devices).toEqual({
      known: true,
      value: [{ deviceId: 'd1', lastSyncAt: 't1' }],
    });
    expect(global?.serverHeadSeq).toEqual({ known: true, value: 4 });
    expect(global?.lag).toEqual({ known: true, value: { ops: 0, ms: 0 } });
    expect(global?.devices.known).toBe(true);
  });

  it('a stream with no server facts keeps its reasons', () => {
    const sync: CloudStatusSync = { streams: [mk('home:u1', 'global')], partial: true };
    const out = withServerFacts(sync, [{ streamId: 'project:p1', headSeq: 6 }]);
    expect(out.streams[0]?.serverHeadSeq.known).toBe(false);
    expect(out.streams[0]?.devices.known).toBe(false);
  });
});
