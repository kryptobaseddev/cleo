/**
 * The scoped rebase frame (T13193; journal spec §3.5 Rules 2-6).
 *
 * Every replica is a real store: local writes go through capture frames and
 * are sealed by the real sealer, sealed transactions are published to one
 * shared stream, and each replica stages and applies that stream in order
 * (its own transactions arrive as echoes). Undo is switched on by a
 * test-only helper (S4 owns the real toggle).
 *
 * @task T13193
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { LedgerActor, LedgerOp, type LedgerTxn } from '@cleocode/contracts/ledger';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStoreSyncStream } from '../../../../cloud/nexus-cloud-status.js';
import { runSyncRepair } from '../../../../doctor/sync-repair.js';
import { acTextHash } from '../../../../tasks/ac-identity.js';
import { showTask } from '../../../../tasks/show.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../../dual-scope-db.js';
import { ROW_IDENTITY_SYNCED_KEY } from '../../../row-identity.js';
import {
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
  repairImageSql,
  setCaptureEnabled,
} from '../../capture.js';
import { listConflicts } from '../../conflicts.js';
import {
  FK_ORPHAN_SENTINEL_ID,
  FK_ORPHAN_SENTINEL_UID,
  repairFkOrphans,
} from '../../fk-orphans.js';
import { setSyncFlag } from '../../flags.js';
import { countStaleHolds, HELD_WARN_DAYS, listHeldOps, SyncHeldError } from '../../held.js';
import { stageTxns } from '../../inbox.js';
import { planRepair, repairSuspectTables } from '../../repair.js';
import { sealPending } from '../../sealer.js';
import { buildSegment } from '../../segments.js';
import {
  capturePosition,
  FK_ORPHANS_ACTOR,
  FOREIGN_TOUCH_COUNT_KEY,
  FOREIGN_TOUCH_INCOMPLETE_KEY,
  FOREIGN_TOUCH_MAX,
  recordForeignTouches,
  undoBudget,
  unsequencedLocalTxns,
} from '../../sequencing.js';
import { type ApplyReport, type ApplyStagedOptions, applyStagedTxns } from '../applier.js';
import { retryRefusedInserts } from '../retry-refused.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../../migrations/sync-journal');
const STREAM = 'project:t13193-rebase';
const RA = '0192aaaa-7f00-7000-8000-00000000000a';
const RB = '0192bbbb-7f00-7000-8000-00000000000b';
const RC = '0192cccc-7f00-7000-8000-00000000000c';
let clock = Date.now();
let dir: string;
/** The shared stream: every published segment, in stream order. */
let published: Array<{ replicaId: string; txns: LedgerTxn[] }>;

interface Replica {
  readonly db: DatabaseSync;
  readonly id: string;
  /** How many stream segments this replica has staged. */
  cursor: number;
}

beforeEach(() => {
  published = [];
  dir = mkdtempSync(join(tmpdir(), 'cleo-rebase-'));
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

/** Test-only: switch undo on, as S4's genesis cut will (never exported from core). */
function enableUndo(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', '2026-10-05T00:00:00.000Z') ON CONFLICT (key) DO NOTHING",
  ).run();
}

async function replica(id: string): Promise<Replica> {
  const name = id.slice(4, 8);
  mkdirSync(join(dir, name, '.cleo'), { recursive: true });
  const db = getDualScopeNativeDb(
    await openDualScopeDbAtPath('project', join(dir, name, '.cleo', 'cleo.db')),
  );
  db.exec('PRAGMA foreign_keys = ON');
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  enableUndo(db);
  return { db, id, cursor: 0 };
}

function seal(r: Replica): void {
  const out = sealPending(r.db, {
    scope: 'project',
    replica: r.id,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });
  expect(out.refused ?? null, 'sealing was refused').toBeNull();
}

/** One local write, through a capture frame, sealed; returns its txn id. */
function write(r: Replica, sql: string, actor: string | null = null): string {
  r.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(r.db, 'write', actor);
  r.db.exec(sql);
  finishCaptureFrame(r.db, frame);
  r.db.exec('COMMIT');
  seal(r);
  return (
    r.db.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq DESC LIMIT 1').get() as {
      txn: string;
    }
  ).txn;
}

/** Publish these sealed transactions of a replica as one stream segment. */
function publish(r: Replica, ...ids: string[]): void {
  const txns = ids.map((id): LedgerTxn => {
    const t = r.db
      .prepare('SELECT txn, hlc, via, kind, actor FROM _sync_txn WHERE txn = ?')
      .get(id) as {
      txn: string;
      hlc: string;
      via: LedgerTxn['via'];
      kind: LedgerTxn['kind'];
      actor: string | null;
    };
    return {
      v: 1,
      txn: t.txn,
      hlc: t.hlc,
      project: null,
      scope: 'project',
      via: t.via,
      kind: t.kind,
      actor: t.actor?.startsWith('{') ? LedgerActor.parse(JSON.parse(t.actor)) : null,
      ops: (
        r.db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx').all(t.txn) as Array<{
          body: string;
        }>
      ).map((o) => LedgerOp.parse(JSON.parse(o.body))),
      sig: '',
    };
  });
  published.push({ replicaId: r.id, txns });
}

/** Stage every segment this replica has not seen (up to `upTo`), then apply. */
function sync(
  r: Replica,
  upTo = published.length,
  extra: Partial<Pick<ApplyStagedOptions, 'pageOps' | 'pageMs' | 'now' | 'undoBudgetBytes'>> = {},
): ApplyReport {
  for (; r.cursor < upTo; r.cursor++) {
    const s = published[r.cursor] as { replicaId: string; txns: LedgerTxn[] };
    stageTxns(
      r.db,
      STREAM,
      {
        seq: r.cursor + 1,
        replicaId: s.replicaId,
        replicaSeq: r.cursor + 1,
        deviceId: `dev-${s.replicaId.slice(4, 8)}`,
        schemaVersion: SYNC_SCHEMA_VERSION,
        txns: s.txns,
      },
      new Date().toISOString(),
    );
  }
  const report = applyStagedTxns(r.db, {
    scope: 'project',
    stream: STREAM,
    replica: r.id,
    now: () => Date.now(),
    seal: () => seal(r),
    ...extra,
  });
  expect(n(r.db, 'SELECT count(*) AS n FROM cleo_trigger_suspend'), 'triggers left suspended').toBe(
    0,
  );
  return report;
}

const n = (db: DatabaseSync, sql: string, ...args: string[]): number =>
  (db.prepare(sql).get(...args) as { n: number }).n;

/** What every replica must agree on: task rows and their merge clocks. */
const snapshot = (r: Replica) => ({
  rows: r.db
    .prepare(
      'SELECT uid, title, priority, status, description, parent_id FROM tasks_tasks ORDER BY uid',
    )
    .all(),
  meta: r.db
    .prepare(
      "SELECT uid, hlc, fhlc, deleted FROM _sync_row_meta WHERE tbl = 'tasks_tasks' ORDER BY uid",
    )
    .all(),
});

const row = (r: Replica, uid: string) =>
  r.db
    .prepare('SELECT title, priority, status, description FROM tasks_tasks WHERE uid = ?')
    .get(uid);

const outcome = (r: Replica, txn: string): string | undefined =>
  (
    r.db.prepare('SELECT outcome FROM _sync_sequenced WHERE txn = ?').get(txn) as
      | { outcome: string }
      | undefined
  )?.outcome;

const undoOf = (r: Replica, txn: string): number =>
  n(
    r.db,
    'SELECT count(*) AS n FROM _sync_undo WHERE txn_local = (SELECT frame FROM _sync_txn WHERE txn = ?)',
    txn,
  );

const addTask = (id: string, uid: string, extra = '') =>
  `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp${extra ? ', parent_id' : ''}) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', '${uid}', 'fp-${uid}'${extra ? `, '${extra}'` : ''})`;

/** Three replicas sharing task X (and Y), every one in sync. */
async function threeReplicas(): Promise<[Replica, Replica, Replica]> {
  const a = await replica(RA);
  const b = await replica(RB);
  const c = await replica(RC);
  publish(a, write(a, `${addTask('X', 'x')}; ${addTask('Y', 'y')}`));
  for (const r of [a, b, c]) sync(r);
  return [a, b, c];
}

const converged = (rs: readonly Replica[]) => {
  const [first, ...rest] = rs as [Replica, ...Replica[]];
  for (const r of rest) {
    expect(snapshot(r), `replica ${r.id} diverged`).toEqual(snapshot(first));
  }
};

describe('scoped rebase (§3.5 Rules 2-4)', () => {
  it('a foreign edit meeting an unsequenced local edit of the same row converges', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    const fb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'");
    publish(b, fb);
    publish(a, la);
    const ra = sync(a);
    expect(ra, 'the foreign txn and the echo were both rebased').toMatchObject({ rebased: 2 });
    sync(b);
    sync(c);
    expect(row(a, 'x')).toMatchObject({ title: 'from B', priority: 'high' });
    converged([a, b, c]);
    expect(outcome(a, la)).toBe('applied');
    expect(undoOf(a, la)).toBe(0);
  });

  it('the replay respects LWW: a newer stream write of the same column wins (R6-7)', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET title = 'from A' WHERE uid = 'x'");
    const fb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'");
    publish(b, fb);
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(row(a, 'x')).toMatchObject({ title: 'from B' });
    converged([a, b, c]);
  });

  it('an older stream write of the same column loses to the replayed local one', async () => {
    const [a, b, c] = await threeReplicas();
    const fb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'");
    const la = write(a, "UPDATE tasks_tasks SET title = 'from A' WHERE uid = 'x'");
    publish(b, fb);
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(row(a, 'x'), 'the replay put the newer local title back').toMatchObject({
      title: 'from A',
    });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    converged([a, b, c]);
  });

  it('the rewind follows the footprint to a fixed point: a txn touching another row rides along', async () => {
    const [a, b, c] = await threeReplicas();
    // One local txn edits X and Y; the foreign txn touches Y only.
    const la = write(
      a,
      "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'; UPDATE tasks_tasks SET priority = 'low' WHERE uid = 'y'",
    );
    const lz = write(a, "UPDATE tasks_tasks SET description = 'later' WHERE uid = 'x'");
    const fb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'y'");
    publish(b, fb);
    publish(a, la, lz);
    for (const r of [a, b, c]) sync(r);
    expect(row(a, 'x')).toMatchObject({ priority: 'high', description: 'later' });
    expect(row(a, 'y')).toMatchObject({ priority: 'low', title: 'from B' });
    converged([a, b, c]);
  });

  it("a rewound insert keeps its row's local-only columns through the replay (R7-2)", async () => {
    const [a, b, c] = await threeReplicas();
    // A claim is local-only: capture never records it, so the stream cannot restore it.
    const col = 'claimed_by_agent';
    expect(captureTableDef(a.db, 'project', 'tasks_tasks')?.columns).not.toContain(col);
    const la = write(
      a,
      `${addTask('Z', 'z')}; UPDATE tasks_tasks SET ${col} = 'kept' WHERE uid = 'z'; UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'y'`,
    );
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'y'"));
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(
      a.db.prepare(`SELECT ${col} AS v FROM tasks_tasks WHERE uid = 'z'`).get(),
      'the rewind dropped a local-only column',
    ).toEqual({ v: 'kept' });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    converged([a, b, c]);
  });
});

describe('own-echo fast path with later local txns (§3.5 Rule 3)', () => {
  it('an echo under a later local txn on its footprint is rebased, never applied over it', async () => {
    const a = await replica(RA);
    publish(a, write(a, addTask('X', 'x')));
    sync(a);
    const l1 = write(a, "UPDATE tasks_tasks SET status = 'active' WHERE uid = 'x'");
    const l2 = write(
      a,
      "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE uid = 'x'",
    );
    recordForeignTouches(a.db, [{ table: 'tasks_tasks', uid: 'x' }], capturePosition(a.db));
    publish(a, l1);
    // Applied in place, L1's 'active' would land on L2's 'done' and be refused.
    expect(sync(a)).toMatchObject({ rebased: 1, void: 0 });
    expect(outcome(a, l1)).toBe('applied');
    expect(row(a, 'x')).toMatchObject({ status: 'done' });
    publish(a, l2);
    expect(sync(a)).toMatchObject({ void: 0 });
    expect(outcome(a, l2)).toBe('applied');
  });
});

describe('rows outside the sync set survive a rewound insert (R7-2, T13267)', () => {
  it("a rewound task's and session's cascade children come back with the replay and the echo", async () => {
    const [a, b, c] = await threeReplicas();
    expect(captureTableDef(a.db, 'project', 'tasks_task_work_history')).toBeUndefined();
    // The handoff syncs since T13777: a stream child of the session now, replayed like any other.
    expect(captureTableDef(a.db, 'project', 'tasks_session_handoff_entries')).toBeDefined();
    // No sync-set table has a SET NULL child outside the sync set today: a
    // local table stands in for one (a column the delete would clear).
    a.db.exec(
      'CREATE TABLE local_pin (id INTEGER PRIMARY KEY, task_id TEXT REFERENCES tasks_tasks(id) ON DELETE SET NULL)',
    );
    const la = write(
      a,
      `INSERT INTO tasks_sessions (id, name, uid, birth_fp) VALUES ('S1', 'local session', 's1', 'fp-s1');
       ${addTask('Z', 'z')};
       INSERT INTO tasks_task_work_history (session_id, task_id) VALUES ('S1', 'Z');
       INSERT INTO tasks_session_handoff_entries (session_id, handoff_json) VALUES ('S1', '{}');
       INSERT INTO tasks_external_task_links (id, task_id, provider_id, external_id, link_type) VALUES ('L1', 'Z', 'gh', '42', 'manual');
       UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'y'`,
    );
    a.db.exec("INSERT INTO local_pin (id, task_id) VALUES (1, 'Z')");
    const children = () => ({
      pin: n(a.db, "SELECT count(*) AS n FROM local_pin WHERE task_id = 'Z'"),
      history: n(a.db, "SELECT count(*) AS n FROM tasks_task_work_history WHERE task_id = 'Z'"),
      handoff: n(
        a.db,
        "SELECT count(*) AS n FROM tasks_session_handoff_entries WHERE session_id = 'S1'",
      ),
      links: n(a.db, "SELECT count(*) AS n FROM tasks_external_task_links WHERE task_id = 'Z'"),
    });
    const all = { pin: 1, history: 1, handoff: 1, links: 1 };
    expect(children()).toEqual(all);
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'y'"));
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(children(), 'the replay lost cascade children').toEqual(all);
    publish(a, la);
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(children(), 'the echo lost cascade children').toEqual(all);
    sync(b);
    sync(c);
    converged([a, b, c]);
  });
});

describe('Gate C over the replay (T13268)', () => {
  it('a replayed type change that strands a stream child stays rewound, as receivers void it', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    const la = write(a, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'");
    publish(b, write(b, addTask('K', 'k', 'X')));
    sync(a);
    expect(
      a.db.prepare("SELECT type FROM tasks_tasks WHERE uid = 'x'").get(),
      'the replay made a task contain a task',
    ).toEqual({ type: 'epic' });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    expect(undoOf(a, la)).toBeGreaterThan(0);
    converged([a, b, c]);
  });
});

describe('Gate C over the replay: the rolled-back replay re-snapshots (T13268, D2)', () => {
  it('a later rewind restores what the stream wrote, not the sealed before-image', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    // B (older HLC) makes X a saga with an epic child; A (newer) makes X a task.
    const fb = write(
      b,
      `UPDATE tasks_tasks SET type = 'saga' WHERE uid = 'x'; ${addTask('K', 'k', 'X').replace("'task'", "'epic'")}`,
    );
    const la = write(a, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'");
    publish(b, fb);
    sync(a);
    expect(a.db.prepare("SELECT type FROM tasks_tasks WHERE uid = 'x'").get()).toEqual({
      type: 'saga',
    });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    expect(a.db.prepare("SELECT type FROM tasks_tasks WHERE uid = 'x'").get()).toEqual({
      type: 'saga',
    });
    converged([a, b, c]);
  });
});

describe('a voided local txn stays rewound (§3.5 Rule 6)', () => {
  it('a foreign completion before a local non-leave edit voids the echo, keeping its undo', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET status = 'active' WHERE uid = 'x'");
    const fb = write(
      b,
      "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE uid = 'x'",
    );
    publish(b, fb);
    expect(sync(a)).toMatchObject({ rebased: 1, conflicts: 0 });
    expect(
      n(a.db, 'SELECT count(*) AS n FROM _sync_conflict'),
      'the replay recorded a conflict its echo will record',
    ).toBe(0);
    expect(row(a, 'x'), 'the replay of the refused edit stays rewound').toMatchObject({
      status: 'done',
    });
    publish(a, la);
    expect(sync(a)).toMatchObject({ void: 1 });
    expect(outcome(a, la)).toBe('void');
    expect(undoOf(a, la)).toBeGreaterThan(0);
    sync(b);
    sync(c);
    converged([a, b, c]);
  });

  it('a later page restores what the voided replay sat on, never the sealed before-image (D2)', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET status = 'active' WHERE uid = 'x'");
    publish(
      b,
      write(
        b,
        "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE uid = 'x'",
      ),
    );
    sync(a);
    // A second foreign page touching X: its rewind must restore 'done', not
    // the op's before-image 'pending' (the replay would then apply 'active').
    publish(c, write(c, "UPDATE tasks_tasks SET title = 'from C' WHERE uid = 'x'"));
    sync(a);
    expect(row(a, 'x')).toMatchObject({ status: 'done', title: 'from C' });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    converged([a, b, c]);
  });

  it('a row a replay found already deleted is not re-inserted by the next rewind', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "DELETE FROM tasks_tasks WHERE uid = 'y'");
    publish(b, write(b, "DELETE FROM tasks_tasks WHERE uid = 'y'"));
    sync(a);
    publish(c, write(c, "UPDATE tasks_tasks SET title = 'late' WHERE uid = 'y'"));
    sync(a);
    expect(row(a, 'y'), 'a later rewind resurrected the row').toBeUndefined();
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(row(a, 'y')).toBeUndefined();
    converged([a, b, c]);
  });
});

describe('a parent delete racing a child insert, three replicas (R5-1)', () => {
  for (const order of ['delete first', 'insert first'] as const) {
    it(`converges with FK on (${order})`, async () => {
      const [a, b, c] = await threeReplicas();
      expect(n(a.db, 'SELECT foreign_keys AS n FROM pragma_foreign_keys')).toBe(1);
      publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
      for (const r of [a, b, c]) sync(r);
      const dp = write(a, "DELETE FROM tasks_tasks WHERE uid = 'x'");
      const ik = write(c, addTask('K', 'k', 'X'));
      if (order === 'delete first') {
        publish(a, dp);
        publish(c, ik);
      } else {
        publish(c, ik);
        publish(a, dp);
      }
      for (const r of [a, c, b]) sync(r);
      converged([a, b, c]);
      expect(row(b, 'x')).toBeUndefined();
      if (order === 'delete first') {
        expect(row(c, 'k'), 'the dangling child stays rewound on its origin').toBeUndefined();
        expect(outcome(c, ik)).toBe('void');
        expect(
          n(c.db, "SELECT count(*) AS n FROM _sync_conflict WHERE kind = 'dangling-ref'"),
          'the replay recorded the conflict its echo records',
        ).toBe(1);
      } else {
        expect(c.db.prepare("SELECT parent_id FROM tasks_tasks WHERE uid = 'k'").get()).toEqual({
          parent_id: null,
        });
      }
    });
  }
});

describe('held rows (§3.5 Rule 5)', () => {
  const ledgerBalanced = (r: Replica) => {
    // The sealer accounts an apply's own writes when it next seals.
    seal(r);
    const l = r.db
      .prepare("SELECT live, held FROM _sync_ledger WHERE tbl = 'tasks_tasks'")
      .get() as { live: number; held: number };
    expect({ live: Number(l.live) }, 'ledger live differs from count(*) + held').toEqual({
      live: n(r.db, 'SELECT count(*) AS n FROM tasks_tasks') + Number(l.held),
    });
    return Number(l.held);
  };
  const heldMeta = (r: Replica, uid: string) =>
    (
      r.db
        .prepare("SELECT held FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = ?")
        .get(uid) as { held: number } | undefined
    )?.held;

  it('an insert under a parent the stream deleted is held: visible, accounted, never repaired', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    const lk = write(a, addTask('T900', 'k', 'X'));
    publish(b, write(b, "DELETE FROM tasks_tasks WHERE uid = 'x'"));
    expect(sync(a), 'the pull lists the transaction it held').toMatchObject({
      rebased: 1,
      held: [lk],
    });
    expect(row(a, 'k'), 'the held insert stays rewound').toBeUndefined();
    expect(heldMeta(a, 'k')).toBe(1);
    expect(ledgerBalanced(a)).toBe(1);
    const plan = planRepair(a.db, 'project', 'tasks_tasks');
    expect(plan.deletes, 'a repair D for the held insert').toEqual([]);
    expect(plan.held).toBe(1);
    expect(listHeldOps(a.db)).toEqual([
      expect.objectContaining({ txn: lk, tbl: 'tasks_tasks', uid: 'k', effect: 1 }),
    ]);
    const err = await showTask('T900', join(dir, 'aaaa')).catch((e: Error) => e);
    expect(err).toBeInstanceOf(SyncHeldError);
    expect((err as SyncHeldError).toLAFSError().code).toBe('E_SYNC_HELD');
    expect((err as SyncHeldError).held).toMatchObject({
      uid: 'k',
      values: expect.objectContaining({ id: 'T900', parent_id: 'x' }),
    });
    expect((err as SyncHeldError).held.reason).toMatch(
      /dangling-ref on tasks_tasks\/k \[parent_id\]/,
    );
    // cloud status counts it; the doctor lists it once it is older than the warn age.
    const status = await readStoreSyncStream(a.db, 'project', null, 'cleo.db');
    expect(status.held).toMatchObject({ count: 1, long: [], warnDays: HELD_WARN_DAYS });
    const fresh = await runSyncRepair(join(dir, 'aaaa'));
    expect(fresh.holds).toMatchObject({ total: 1, long: [] });
    const later = await runSyncRepair(join(dir, 'aaaa'), {
      nowMs: Date.now() + (HELD_WARN_DAYS + 1) * 86_400_000,
    });
    expect(later.holds.long).toEqual([
      expect.objectContaining({ txn: lk, table: 'tasks_tasks', uid: 'k' }),
    ]);
    expect(later.holds.long[0]?.reason).toMatch(/dangling-ref/);
    publish(a, lk);
    expect(sync(a), 'a decided echo is no longer held').toMatchObject({ held: [] });
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, lk)).toBe('void');
    expect(heldMeta(a, 'k'), 'the hold outlived its decided echo').toBeUndefined();
    expect((await readStoreSyncStream(a.db, 'project', null, 'cleo.db')).held.count).toBe(0);
    expect(ledgerBalanced(a)).toBe(0);
    expect(listHeldOps(a.db)).toEqual([]);
    await expect(showTask('T900', join(dir, 'aaaa'))).rejects.not.toBeInstanceOf(SyncHeldError);
    converged([a, b, c]);
  });

  it('a held insert applied later gets back what its rewind kept, across frames (T13269)', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    const lk = write(
      a,
      `${addTask('T901', 'k', 'X')}; INSERT INTO tasks_external_task_links (id, task_id, provider_id, external_id, link_type) VALUES ('L1', 'T901', 'gh', '42', 'manual')`,
    );
    const links = () =>
      n(a.db, "SELECT count(*) AS n FROM tasks_external_task_links WHERE task_id = 'T901'");
    expect(links()).toBe(1);
    // B makes X a task (K cannot sit under it); C, later, makes it an epic again.
    publish(b, write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'"));
    sync(c);
    publish(c, write(c, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    sync(a, published.length - 1);
    expect(row(a, 'k'), 'the refused insert stays rewound').toBeUndefined();
    expect(listHeldOps(a.db)).toEqual([expect.objectContaining({ uid: 'k', effect: 1 })]);
    expect(links(), 'the rewind removed the link with its task').toBe(0);
    // A later frame: the in-memory snapshot is gone; the held row's own comes back.
    sync(a);
    expect(row(a, 'k')).toBeDefined();
    expect(listHeldOps(a.db)).toEqual([]);
    expect(links(), 'the applied insert lost what its rewind kept').toBe(1);
    expect(ledgerBalanced(a)).toBe(0);
    publish(a, lk);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, lk)).toBe('applied');
    expect(links()).toBe(1);
    converged([a, b, c]);
  });

  it('what a held insert kept round-trips exactly: ±Infinity and 64-bit integers (T13272)', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    // A local table outside the sync set, cascading from tasks.
    a.db.exec(
      'CREATE TABLE local_measure (id INTEGER PRIMARY KEY, task_id TEXT REFERENCES tasks_tasks(id) ON DELETE CASCADE, r REAL, big INTEGER)',
    );
    write(a, addTask('T903', 'k', 'X'));
    a.db.exec(
      "INSERT INTO local_measure (id, task_id, r, big) VALUES (1, 'T903', 9e999, 9007199254740993), (2, 'T903', -9e999, -1)",
    );
    const measures = () => {
      const st = a.db.prepare('SELECT id, r, big FROM local_measure ORDER BY id');
      st.setReadBigInts(true);
      return (st.all() as Array<{ id: bigint; r: number; big: bigint }>).map((m) => ({
        id: Number(m.id),
        r: String(m.r),
        big: String(m.big),
      }));
    };
    const all = [
      { id: 1, r: 'Infinity', big: '9007199254740993' },
      { id: 2, r: '-Infinity', big: '-1' },
    ];
    expect(measures()).toEqual(all);
    publish(b, write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'"));
    sync(c);
    publish(c, write(c, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    sync(a, published.length - 1);
    expect(measures(), 'held: its children went with the rewind').toEqual([]);
    sync(a);
    expect(measures(), 'the kept snapshot lost precision').toEqual(all);
  });

  it('one pull that holds a txn on one page and applies it on a later page does not report it held', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    write(a, addTask('T904', 'k', 'X'));
    publish(b, write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'"));
    sync(c);
    publish(c, write(c, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    // One transaction per page: B's page holds the insert, C's page applies it.
    expect(sync(a, published.length, { pageOps: 1 })).toMatchObject({ held: [] });
    expect(row(a, 'k')).toBeDefined();
  });

  it("a held txn's echo is decided in a rebase even when the touch index lost its foreign touch", async () => {
    const [a, b] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    sync(a);
    sync(b);
    const lk = write(a, addTask('T902', 'k', 'X'));
    publish(b, write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'"));
    sync(a);
    expect(listHeldOps(a.db)).toEqual([expect.objectContaining({ uid: 'k' })]);
    a.db.exec('DELETE FROM _sync_foreign_touch');
    publish(a, lk);
    expect(sync(a)).toMatchObject({ rebased: 1, void: 1 });
    expect(outcome(a, lk)).toBe('void');
    expect(listHeldOps(a.db)).toEqual([]);
    expect(ledgerBalanced(a)).toBe(0);
  });

  /** A holds the insert of K under X; A then takes a new replica id, so K's transaction is not its own any more. */
  async function heldThenRebound() {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    const lk = write(
      a,
      `${addTask('T905', 'k', 'X')}; INSERT INTO tasks_external_task_links (id, task_id, provider_id, external_id, link_type) VALUES ('L1', 'T905', 'gh', '42', 'manual')`,
    );
    publish(b, write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'"));
    sync(a);
    expect(listHeldOps(a.db)).toEqual([expect.objectContaining({ txn: lk, uid: 'k' })]);
    const a2: Replica = { ...a, id: '0192dddd-7f00-7000-8000-00000000000d' };
    return { a, a2, b, c, lk };
  }
  const links = (r: Replica) =>
    n(r.db, "SELECT count(*) AS n FROM tasks_external_task_links WHERE task_id = 'T905'");
  const repairNow = (r: Replica, dryRun = false) =>
    repairSuspectTables(r.db, {
      scope: 'project',
      replica: r.id,
      env: {},
      allowUnreleased: true,
      dryRun,
      now: () => ++clock,
    });
  /** What an older CLEO's replica change at a full undo budget did to the undo log. */
  const dropUndoAsOlder = (r: Replica) => {
    r.db.exec("UPDATE _sync_txn SET state = 'inherited' WHERE state IN ('sealed', 'segmented')");
    r.db.exec('DELETE FROM _sync_undo; DELETE FROM _sync_row_undo');
  };

  it('a held insert sent under an earlier replica id stays held until it lands, then nothing holds it (T16338)', async () => {
    const { a, a2, c, lk } = await heldThenRebound();
    sync(c);
    publish(c, write(c, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    sync(a2);
    expect(listHeldOps(a2.db)).toEqual([
      expect.objectContaining({ txn: lk, uid: 'k', reason: expect.stringMatching(/\S/) }),
    ]);
    const err = await showTask('T905', join(dir, 'aaaa')).catch((e: Error) => e);
    expect((err as SyncHeldError).held).toMatchObject({ uid: 'k', retired: true });

    publish(a, lk);
    sync(a2);
    expect(row(a2, 'k')).toBeDefined();
    expect(links(a2), 'what only this device had is lost').toBe(1);
    expect(listHeldOps(a2.db)).toEqual([]);
    expect(heldMeta(a2, 'k')).toBe(0);
    expect(ledgerBalanced(a2)).toBe(0);
    expect(planRepair(a2.db, 'project', 'tasks_tasks')).toMatchObject({ held: 0, updates: [] });
    sync(c);
    converged([a2, c]);
  });

  it('a held insert of an earlier replica id the stream refuses is a conflict, no longer a hold (T16338)', async () => {
    const { a, a2, lk } = await heldThenRebound();
    publish(a, lk);
    sync(a2);
    expect(row(a2, 'k')).toBeUndefined();
    expect(listHeldOps(a2.db)).toEqual([]);
    expect(heldMeta(a2, 'k')).toBeUndefined();
    expect(ledgerBalanced(a2)).toBe(0);
    expect(n(a2.db, "SELECT count(*) AS n FROM _sync_conflict WHERE uid = 'k'")).toBe(1);
  });

  it('an insert whose hold an older CLEO deleted is found, held again and still lands (T16338)', async () => {
    const { a, a2, c, lk } = await heldThenRebound();
    dropUndoAsOlder(a2);
    expect(listHeldOps(a2.db)).toEqual([]);
    expect(repairNow(a2, true)).toMatchObject({ staleHolds: 1, tables: [] });
    expect(countStaleHolds(a2.db), 'a dry run wrote').toBe(1);

    expect(repairNow(a2)).toMatchObject({
      staleHolds: 1,
      tables: [{ table: 'tasks_tasks', cleared: true, counts: { deletes: 0, held: 1 } }],
    });
    expect(listHeldOps(a2.db)).toEqual([
      expect.objectContaining({
        txn: lk,
        uid: 'k',
        effect: 1,
        reason: expect.stringMatching(/older CLEO/),
      }),
    ]);
    const err = await showTask('T905', join(dir, 'aaaa')).catch((e: Error) => e);
    expect((err as SyncHeldError).held.values).toMatchObject({ id: 'T905' });
    expect(ledgerBalanced(a2)).toBe(1);
    expect(repairNow(a2)).toMatchObject({ staleHolds: 0 });

    sync(c);
    publish(c, write(c, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    publish(a, lk);
    sync(a2);
    expect(row(a2, 'k')).toBeDefined();
    expect(heldMeta(a2, 'k')).toBe(0);
    expect(ledgerBalanced(a2)).toBe(0);
  });

  it('a missing row marked held with no insert on record keeps the mark, and no delete is sent (T16338)', async () => {
    const { a2, lk } = await heldThenRebound();
    dropUndoAsOlder(a2);
    a2.db.prepare('DELETE FROM _sync_op WHERE txn = ?').run(lk);
    const left = { staleHolds: 1, unexplainedHolds: [{ table: 'tasks_tasks', uid: 'k' }] };
    expect(repairNow(a2, true)).toMatchObject(left);
    for (let i = 0; i < 2; i++) {
      expect(repairNow(a2)).toMatchObject({ ...left, tables: [], sealed: { ops: 0 } });
      expect(heldMeta(a2, 'k')).toBe(1);
    }
    expect(planRepair(a2.db, 'project', 'tasks_tasks')).toMatchObject({ held: 1, deletes: [] });
  });

  it('a refused insert whose seen record was pruned is not held again (T16338)', async () => {
    const { a2, lk } = await heldThenRebound();
    dropUndoAsOlder(a2);
    const at = lk.lastIndexOf(':');
    const seq = Number(lk.slice(at + 1));
    a2.db
      .prepare(
        `INSERT INTO _sync_seen_floor (stream, origin, staged_upto, pruned_upto) VALUES ('s', ?, ?, ?)
         ON CONFLICT (stream, origin) DO UPDATE SET pruned_upto = excluded.pruned_upto`,
      )
      .run(lk.slice(0, at), seq + 1, seq);
    expect(repairNow(a2)).toMatchObject({ staleHolds: 1, unexplainedHolds: [] });
    expect(listHeldOps(a2.db)).toEqual([]);
    expect(heldMeta(a2, 'k')).toBeUndefined();
    expect(ledgerBalanced(a2)).toBe(0);
    expect(countStaleHolds(a2.db)).toBe(0);
  });

  it('a row an older CLEO left marked held after its insert landed is compared by the repair again (T16338)', async () => {
    const [a] = await threeReplicas();
    // The mark and both counters as that CLEO left them, and a write no trigger saw.
    a.db.exec(`UPDATE _sync_row_meta SET held = 1 WHERE uid = 'x';
      UPDATE _sync_ledger SET live = live + 1, held = held + 1 WHERE tbl = 'tasks_tasks';
      INSERT INTO cleo_trigger_suspend VALUES ('capture');
      UPDATE tasks_tasks SET title = 'unseen' WHERE uid = 'x';
      DELETE FROM cleo_trigger_suspend;`);
    expect(planRepair(a.db, 'project', 'tasks_tasks')).toMatchObject({ held: 1, updates: [] });
    expect(repairNow(a)).toMatchObject({
      staleHolds: 1,
      tables: [{ table: 'tasks_tasks', cleared: true, counts: { updates: 1, held: 0 } }],
    });
    expect(heldMeta(a, 'x')).toBe(0);
    expect(ledgerBalanced(a)).toBe(0);
  });

  it('a rebased own insert leaves the ledger balanced (the rewind and the echo net to one row)', async () => {
    const [a, b] = await threeReplicas();
    const la = write(
      a,
      `${addTask('Z', 'z')}; UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'y'`,
    );
    expect(ledgerBalanced(a), 'before any sync').toBe(0);
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'y'"));
    sync(a);
    expect(ledgerBalanced(a)).toBe(0);
    publish(a, la);
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(ledgerBalanced(a)).toBe(0);
  });
});

describe('footprints widened by what guards read (R7-6)', () => {
  const untyped = (id: string, uid: string) =>
    `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', NULL, 'pending', 'medium', '${uid}', 'fp-${uid}')`;

  it('a parent cycle closed through rows neither txn names converges (parent chain)', async () => {
    const [a, b, c] = await threeReplicas();
    publish(
      a,
      write(
        a,
        `${untyped('TA', 'ta')}; ${untyped('TB', 'tb')}; ${untyped('TC', 'tc')}; ${untyped('TD', 'td')};
         UPDATE tasks_tasks SET parent_id = 'TC' WHERE id = 'TB';
         UPDATE tasks_tasks SET parent_id = 'TA' WHERE id = 'TD'`,
      ),
    );
    for (const r of [a, b, c]) sync(r);
    // A: TA under TB. B: TC under TD. Together: TA > TB > TC > TD > TA.
    const la = write(a, "UPDATE tasks_tasks SET parent_id = 'TB' WHERE id = 'TA'");
    publish(b, write(b, "UPDATE tasks_tasks SET parent_id = 'TD' WHERE id = 'TC'"));
    expect(sync(a), 'the foreign edge met the local one only through the chain').toMatchObject({
      rebased: 1,
    });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    converged([a, b, c]);
  });

  it('two inserts colliding on a UNIQUE key (idempotency_key) converge', async () => {
    const [a, b, c] = await threeReplicas();
    const keyed = (id: string, uid: string) =>
      `${addTask(id, uid)}; UPDATE tasks_tasks SET idempotency_key = 'same-request' WHERE id = '${id}'`;
    const la = write(a, keyed('TZ', 'tz'));
    publish(b, write(b, keyed('TW', 'tw')));
    expect(sync(a)).toMatchObject({ rebased: 1 });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    expect(row(a, 'tz')).toBeUndefined();
    converged([a, b, c]);
  });

  it('an append-only row in a rewound txn is never rewound or replayed', async () => {
    const [a, b, c] = await threeReplicas();
    publish(
      a,
      write(
        a,
        "INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, uid, birth_fp) VALUES ('AC1', 'X', 1, 'criterion', 'ac1', 'fp-ac1')",
      ),
    );
    for (const r of [a, b, c]) sync(r);
    const la = write(
      a,
      `INSERT INTO tasks_task_acceptance_criteria_history (ac_id, previous_text, reason, uid, birth_fp, ac_uid) VALUES ('AC1', 'old', 'edit', 'h1', 'fp-h1', 'ac1');
       UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'y'`,
    );
    const rowid = () =>
      a.db
        .prepare("SELECT rowid AS r FROM tasks_task_acceptance_criteria_history WHERE uid = 'h1'")
        .get();
    const before = rowid();
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'y'"));
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(rowid(), 'the append-only row was deleted and re-inserted').toEqual(before);
    const replayed = a.db
      .prepare(
        'SELECT tbl, values_json IS NOT NULL AS replayed FROM _sync_row_undo WHERE txn = ? ORDER BY idx',
      )
      .all(la) as Array<{ tbl: string; replayed: number }>;
    expect(replayed).toEqual([
      { tbl: 'tasks_task_acceptance_criteria_history', replayed: 0 },
      { tbl: 'tasks_tasks', replayed: 1 },
    ]);
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    converged([a, b, c]);
  });
});

describe('natural-key rows (T13273)', () => {
  it("a dependency insert's own echo applies on its origin and is sequenced", async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, `${addTask('TA', 'ta')}; ${addTask('TB', 'tb')}`));
    for (const r of [a, b, c]) sync(r);
    const la = write(
      a,
      "INSERT INTO tasks_task_dependencies (task_id, depends_on) VALUES ('TA', 'TB')",
    );
    publish(a, la);
    expect(sync(a), 'the echo of an unfilled natural row voided on its origin').toMatchObject({
      applied: 1,
      void: 0,
      conflicts: 0,
    });
    expect(outcome(a, la)).toBe('applied');
    const sealed = n(a.db, 'SELECT count(*) AS n FROM _sync_txn');
    seal(a);
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_txn'), 'filling the uid was journaled').toBe(
      sealed,
    );
    sync(b);
    sync(c);
    const deps = (r: Replica) =>
      r.db
        .prepare('SELECT task_id, depends_on, uid FROM tasks_task_dependencies ORDER BY 1, 2')
        .all();
    expect(deps(b)).toEqual(deps(a));
    expect(deps(c)).toEqual(deps(a));
  });

  it('a dependency cycle closed through edges neither txn names converges (closure)', async () => {
    const [a, b, c] = await threeReplicas();
    publish(
      a,
      write(
        a,
        `${addTask('TA', 'ta')}; ${addTask('TB', 'tb')}; ${addTask('TC', 'tc')}; ${addTask('TD', 'td')};
         INSERT INTO tasks_task_dependencies (task_id, depends_on) VALUES ('TB', 'TC'), ('TD', 'TA')`,
      ),
    );
    for (const r of [a, b, c]) sync(r);
    const la = write(
      a,
      "INSERT INTO tasks_task_dependencies (task_id, depends_on) VALUES ('TA', 'TB')",
    );
    publish(
      b,
      write(b, "INSERT INTO tasks_task_dependencies (task_id, depends_on) VALUES ('TC', 'TD')"),
    );
    expect(sync(a), 'the foreign edge met the local one only through the closure').toMatchObject({
      rebased: 1,
    });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('void');
    const deps = (r: Replica) =>
      r.db.prepare('SELECT task_id, depends_on FROM tasks_task_dependencies ORDER BY 1, 2').all();
    expect(deps(b)).toEqual(deps(a));
    expect(deps(c)).toEqual(deps(a));
    converged([a, b, c]);
  });
});

describe('natural twins (D2)', () => {
  it('a local insert the stream also made is rewound to the stream row, not deleted', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, `${addTask('TA', 'ta')}; ${addTask('TB', 'tb')}`));
    for (const r of [a, b, c]) sync(r);
    const rel = (reason: string) =>
      `INSERT INTO tasks_task_relations (task_id, related_to, relation_type, reason, uid) VALUES ('TA', 'TB', 'blocks', '${reason}', 'rel-ab')`;
    // Relations journal under a stored uid; both replicas give the twin the same one.
    const la = write(a, rel('from A'));
    publish(b, write(b, rel('from B')));
    sync(a);
    publish(b, write(b, "UPDATE tasks_task_relations SET reason = 'B later' WHERE task_id = 'TA'"));
    expect(sync(a), 'the update of the twin row waits forever').toMatchObject({
      applied: 1,
      pending: 0,
    });
    const reason = (r: Replica) =>
      r.db.prepare("SELECT reason FROM tasks_task_relations WHERE task_id = 'TA'").get();
    expect(reason(a)).toEqual({ reason: 'B later' });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(reason(b)).toEqual(reason(a));
    expect(reason(c)).toEqual(reason(a));
  });
});

describe('pages (§3.5 Rule 3)', () => {
  const frames = (r: Replica) =>
    (
      r.db
        .prepare('SELECT seq, status, applied_frame AS f FROM _sync_inbox ORDER BY seq, txn_idx')
        .all() as Array<{
        seq: number;
        status: string;
        f: string | null;
      }>
    ).map((x) => ({ seq: Number(x.seq), status: x.status, f: x.f }));

  it('a replica applying one transaction per page converges with one applying a page', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    const lb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'");
    const lc = write(c, "UPDATE tasks_tasks SET title = 'from C' WHERE uid = 'y'");
    publish(b, lb);
    publish(c, lc);
    publish(a, la);
    expect(sync(a, published.length, { pageOps: 1 })).toMatchObject({ applied: 3, void: 0 });
    sync(b);
    sync(c, published.length, { pageOps: 1 });
    converged([a, b, c]);
    const fa = frames(a).slice(-3);
    expect(new Set(fa.map((x) => x.f)).size, 'one transaction per page').toBe(3);
    // B's own echo comes first and is skipped on proof (T15958); the rest is one page.
    const fb = frames(b).slice(-2);
    expect(new Set(fb.map((x) => x.f)).size, 'one page').toBe(1);
  });

  it('a post-apply void inside a page rolls back that transaction only', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, "UPDATE tasks_tasks SET type = 'epic' WHERE uid = 'x'"));
    for (const r of [a, b, c]) sync(r);
    // C puts a task under X; B, not yet seeing it, retypes X; B edits Y.
    publish(c, write(c, addTask('TK', 'k', 'X')));
    const retype = write(b, "UPDATE tasks_tasks SET type = 'task' WHERE uid = 'x'");
    const title = write(b, "UPDATE tasks_tasks SET title = 'after' WHERE uid = 'y'");
    publish(b, retype, title);
    expect(sync(a)).toMatchObject({ applied: 2, void: 1 });
    const page = frames(a).slice(-2);
    expect(page.map((x) => x.status)).toEqual(['void', 'applied']);
    expect(page[0]?.f, 'one page, one frame').toBe(page[1]?.f);
    expect(row(a, 'y')).toMatchObject({ title: 'after' });
    expect(a.db.prepare("SELECT type FROM tasks_tasks WHERE uid = 'x'").get()).toEqual({
      type: 'epic',
    });
    for (const r of [a, b, c]) sync(r);
    converged([a, b, c]);
  });

  it('the time bound ends a page between transactions', async () => {
    const [a, b] = await threeReplicas();
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't1' WHERE uid = 'x'"));
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't2' WHERE uid = 'y'"));
    let t = Date.now();
    expect(sync(a, published.length, { pageMs: 0, now: () => (t += 5) })).toMatchObject({
      applied: 2,
    });
    const last2 = frames(a).slice(-2);
    expect(last2[0]?.f).not.toBe(last2[1]?.f);
  });

  it("the time bound counts applying, not the page's rewind (T13275)", async () => {
    const [a, b] = await threeReplicas();
    write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    for (const t of ['t1', 't2', 't3']) {
      publish(b, write(b, `UPDATE tasks_tasks SET title = '${t}' WHERE uid = 'x'`));
    }
    // Opening the page (its rewind) takes 100 ms; applying takes no time.
    const base = Date.now();
    const clock = () => (a.db.isTransaction ? base + 100 : base);
    expect(sync(a, published.length, { pageMs: 50, now: clock })).toMatchObject({
      applied: 3,
      rebased: 3,
    });
    const last3 = frames(a).slice(-3);
    expect(new Set(last3.map((x) => x.f)).size, 'the rewind used up the page budget').toBe(1);
  });

  it('without a set bound, a page applies for as long as its rewind took (T15193)', async () => {
    const [a, b] = await threeReplicas();
    write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    for (const t of ['t1', 't2', 't3', 't4']) {
      publish(b, write(b, `UPDATE tasks_tasks SET title = '${t}' WHERE uid = 'x'`));
    }
    // Every look at the clock inside a page costs 40 ms: past 50 ms after two transactions.
    let t = Date.now();
    const clock = () => {
      if (a.db.isTransaction) t += 40;
      return t;
    };
    expect(sync(a, published.length, { now: clock })).toMatchObject({ applied: 4, rebased: 4 });
    const page = () =>
      new Set(
        frames(a)
          .slice(-4)
          .map((x) => x.f),
      ).size;
    const shared = page();
    write(a, "UPDATE tasks_tasks SET priority = 'low' WHERE uid = 'x'");
    for (const u of ['u1', 'u2', 'u3', 'u4']) {
      publish(b, write(b, `UPDATE tasks_tasks SET title = '${u}' WHERE uid = 'x'`));
    }
    expect(sync(a, published.length, { now: clock, pageMs: 50 })).toMatchObject({ applied: 4 });
    expect(page(), 'the rewind bought the page no more time').toBeGreaterThan(shared);
  });

  it('a page of own echoes drops the undo of each, once the page is done (T15193)', async () => {
    const [a] = await threeReplicas();
    const own = ['one', 'two', 'three'].map((title) =>
      write(a, `UPDATE tasks_tasks SET title = '${title}' WHERE uid = 'x'`),
    );
    const left = write(a, "UPDATE tasks_tasks SET title = 'mine' WHERE uid = 'y'");
    // Without a foreign touch they would be skipped on proof (T15958).
    recordForeignTouches(a.db, [{ table: 'tasks_tasks', uid: 'x' }], capturePosition(a.db));
    publish(a, ...own);
    expect(sync(a, published.length, { pageMs: Infinity })).toMatchObject({ applied: 3 });
    const undo = a.db.prepare('SELECT count(DISTINCT txn_local) AS n FROM _sync_undo').get();
    expect(undo, 'only the transaction still waiting keeps its undo').toEqual({ n: 1 });
    publish(a, left);
    sync(a);
    expect(a.db.prepare('SELECT count(*) AS n FROM _sync_undo').get()).toEqual({ n: 0 });
    expect(a.db.prepare('SELECT count(*) AS n FROM _sync_foreign_touch').get()).toEqual({ n: 0 });
    expect(row(a, 'x')).toMatchObject({ title: 'three' });
  });

  it('shares an own-echo rewind across actors and keeps distinct capture frames', async () => {
    const [a, b, c] = await threeReplicas();
    const first = write(
      a,
      "UPDATE tasks_tasks SET title = 'one' WHERE uid = 'x'",
      JSON.stringify({ op: 'tasks.update' }),
    );
    const second = write(a, "UPDATE tasks_tasks SET title = 'two' WHERE uid = 'x'");
    // Without a foreign touch both would be skipped on proof (T15958).
    recordForeignTouches(a.db, [{ table: 'tasks_tasks', uid: 'x' }], capturePosition(a.db));
    publish(a, first, second);
    expect(sync(a, published.length, { pageMs: Infinity })).toMatchObject({
      applied: 2,
      rebased: 2,
    });
    const last = frames(a).slice(-2);
    expect(last[0]?.f).not.toBe(last[1]?.f);
    sync(b);
    sync(c);
    converged([a, b, c]);
  });

  it('a page breaks on an actor change and keeps a larger transaction whole', async () => {
    const [a, b] = await threeReplicas();
    publish(
      b,
      write(
        b,
        "UPDATE tasks_tasks SET title = 'one' WHERE uid = 'x'",
        JSON.stringify({ op: 'tasks.update' }),
      ),
    );
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'two' WHERE uid = 'y'"));
    expect(sync(a)).toMatchObject({ applied: 2 });
    const last2 = frames(a).slice(-2);
    expect(last2[0]?.f, 'two actors shared one frame').not.toBe(last2[1]?.f);
    // A two-op transaction under a one-op page is a page alone, never split.
    publish(b, write(b, "UPDATE tasks_tasks SET priority = 'low' WHERE uid IN ('x', 'y')"));
    expect(sync(a, published.length, { pageOps: 1 })).toMatchObject({ applied: 1 });
    expect(row(a, 'x')).toMatchObject({ priority: 'low' });
    expect(row(a, 'y')).toMatchObject({ priority: 'low' });
  });
});

describe('undo budget (§3.5 Rule 2, D5)', () => {
  it('warns from 80%, then persists the exceeded warning and keeps writing undo', async () => {
    const [a] = await threeReplicas();
    write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    const held = undoBudget(a.db).bytes;
    const imagesOnly = n(
      a.db,
      'SELECT sum(octet_length(tbl) + octet_length(rk) + coalesce(octet_length(uid), 0) + coalesce(octet_length(before_full), 0) + coalesce(octet_length(after_full), 0)) AS n FROM _sync_undo',
    );
    expect(held, 'the row undo snapshots count too').toBeGreaterThan(imagesOnly);
    // Under the budget, past 80%: a warning, nothing persisted.
    expect(
      sync(a, published.length, { undoBudgetBytes: Math.ceil(held / 0.85) }).undoBudget,
    ).toMatchObject({ state: 'warn', exceededAt: null });
    // Past the budget: the persistent warning every later pull carries.
    const over = sync(a, published.length, { undoBudgetBytes: held });
    expect(over.undoBudget).toMatchObject({ state: 'exceeded' });
    expect(over.undoBudget?.exceededAt).not.toBeNull();
    expect(
      sync(a, published.length, { undoBudgetBytes: held }).undoBudget,
      'the warning is persistent until the undo drains',
    ).toMatchObject({
      state: 'exceeded',
      exceededAt: over.undoBudget?.exceededAt,
    });
    // Undo is never stopped, and it is counted in UTF-8 bytes, not characters.
    write(a, "UPDATE tasks_tasks SET title = 'ééééé' WHERE uid = 'y'");
    const utf8 = (v: unknown) => (typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : 0);
    let expected = 0;
    for (const r of a.db
      .prepare('SELECT tbl, rk, uid, before_full, after_full FROM _sync_undo')
      .all() as Array<Record<string, unknown>>) {
      for (const v of Object.values(r)) expected += utf8(v);
    }
    for (const r of a.db
      .prepare('SELECT tbl, uid, meta_json, leave_json, values_json, kept_json FROM _sync_row_undo')
      .all() as Array<Record<string, unknown>>) {
      for (const v of Object.values(r)) expected += utf8(v);
    }
    expect(undoBudget(a.db).bytes).toBe(expected);
    expect(expected).toBeGreaterThan(held);
    // Status and the doctor report the same.
    expect((await readStoreSyncStream(a.db, 'project', null, 'cleo.db')).undo.state).toBe(
      'exceeded',
    );
    const plan = await runSyncRepair(join(dir, 'aaaa'));
    expect(plan.undo.state).toBe('exceeded');
    expect(plan.undoWarning).toContain('Nothing is dropped');
    expect((await runSyncRepair(join(dir, 'aaaa'), { repair: true })).undo.state).toBe('exceeded');
  });
});

describe('segmented transactions (T12343 O-1)', () => {
  it('a local txn already packed into a segment is still rewound and replayed by a rebase', async () => {
    const [a, b, c] = await threeReplicas();
    const la = write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    const seg = buildSegment(a.db, {
      stream: STREAM,
      replica: a.id,
      scope: 'project',
      project: null,
      sealer: (_seq, plaintext) => Buffer.from(plaintext),
      signTxn: (_stream, txn) => txn,
      nowIso: new Date().toISOString(),
    });
    // The test stream bypassed segments for the base txn, so it is packed too.
    expect(seg?.txns).toContain(la);
    publish(b, write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'"));
    expect(sync(a), 'the segmented txn fell out of the rebase').toMatchObject({ rebased: 1 });
    expect(
      n(a.db, "SELECT count(*) AS n FROM _sync_foreign_touch WHERE uid = 'x'"),
      'a segmented txn no longer counts as unsequenced for the touch index',
    ).toBe(1);
    expect(row(a, 'x')).toMatchObject({ title: 'from B', priority: 'high' });
    publish(a, la);
    for (const r of [a, b, c]) sync(r);
    expect(outcome(a, la)).toBe('applied');
    converged([a, b, c]);
  });
});

describe('foreign-touch index bounds (#1912 follow-ups)', () => {
  it('a restarted capture counter marks the index incomplete, so the fast path declines', async () => {
    const a = await replica(RA);
    const b = await replica(RB);
    const la = write(a, addTask('X', 'x'));
    // Re-creating the capture table restarts its AUTOINCREMENT counter.
    a.db.prepare("DELETE FROM sqlite_sequence WHERE name = '_sync_capture'").run();
    publish(b, write(b, addTask('Q', 'q')));
    publish(a, la);
    // One page: B's insert and A's echo, rebased together.
    expect(sync(a), 'the fast path trusted a restarted counter').toMatchObject({ rebased: 2 });
    expect(
      n(a.db, 'SELECT count(*) AS n FROM _sync_meta WHERE key = ?', FOREIGN_TOUCH_INCOMPLETE_KEY),
    ).toBe(0);
  });

  it('keeps a running touch count instead of counting the index', async () => {
    const a = await replica(RA);
    const b = await replica(RB);
    publish(b, write(b, `${addTask('X', 'x')}; ${addTask('Y', 'y')}`));
    sync(a);
    const count = () =>
      Number(
        (
          a.db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(FOREIGN_TOUCH_COUNT_KEY) as
            | { value: string }
            | undefined
        )?.value ?? 0,
      );
    const la = write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't' WHERE uid = 'x'"));
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't' WHERE uid = 'y'"));
    sync(a);
    expect(count()).toBe(n(a.db, 'SELECT count(*) AS n FROM _sync_foreign_touch'));
    expect(count()).toBe(2);
    publish(a, la);
    sync(a);
    expect(count(), 'pruning the index did not adjust the count').toBe(0);
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_foreign_touch')).toBe(0);
  });

  it('pruning past the new oldest unsequenced txn lowers the running count', async () => {
    const a = await replica(RA);
    const b = await replica(RB);
    publish(b, write(b, `${addTask('X', 'x')}; ${addTask('Y', 'y')}; ${addTask('Z', 'z')}`));
    sync(a);
    const count = () =>
      Number(
        (
          a.db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(FOREIGN_TOUCH_COUNT_KEY) as
            | { value: string }
            | undefined
        )?.value ?? 0,
      );
    const l1 = write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't' WHERE uid = 'y'"));
    sync(a);
    write(a, "UPDATE tasks_tasks SET description = 'd' WHERE uid = 'x'");
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't' WHERE uid = 'z'"));
    sync(a);
    expect(count()).toBe(2);
    publish(a, l1);
    sync(a);
    // Y's touch sat before the next unsequenced txn and was pruned; Z's stays.
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_foreign_touch')).toBe(1);
    expect(count(), 'pruning did not lower the count').toBe(1);
  });

  it('marks the index incomplete once the running count passes the bound', async () => {
    const a = await replica(RA);
    const b = await replica(RB);
    publish(b, write(b, addTask('X', 'x')));
    sync(a);
    write(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    a.db
      .prepare(
        "INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, '2026-10-05T00:00:00.000Z') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(FOREIGN_TOUCH_COUNT_KEY, String(FOREIGN_TOUCH_MAX));
    publish(b, write(b, "UPDATE tasks_tasks SET title = 't' WHERE uid = 'x'"));
    sync(a);
    expect(
      n(a.db, 'SELECT count(*) AS n FROM _sync_meta WHERE key = ?', FOREIGN_TOUCH_INCOMPLETE_KEY),
    ).toBe(1);
  });
});

describe('repair under undo (T13212; §3.5 Rule 2, D1)', () => {
  /** A write the capture triggers never saw, and the suspect mark that sends the repair diff to it. */
  function uncaptured(r: Replica, sql: string): void {
    r.db.exec('BEGIN IMMEDIATE');
    r.db.exec("INSERT INTO cleo_trigger_suspend VALUES ('capture')");
    r.db.exec(sql);
    r.db.exec('DELETE FROM cleo_trigger_suspend');
    r.db.exec(
      "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('suspect:tasks_tasks', 'm', 'm') ON CONFLICT (key) DO NOTHING",
    );
    r.db.exec('COMMIT');
  }

  const repair = (r: Replica) =>
    repairSuspectTables(r.db, {
      scope: 'project',
      replica: r.id,
      env: {},
      allowUnreleased: true,
      now: () => ++clock,
    });

  it('a repair runs while undo is on, keeps undo for its transaction, and is rewound and replayed by a rebase', async () => {
    const [a, b, c] = await threeReplicas();
    uncaptured(a, "UPDATE tasks_tasks SET priority = 'high' WHERE uid = 'x'");
    const report = repair(a);
    expect(report.refused, 'the repair was refused under undo').toBeNull();
    expect(report.tables).toMatchObject([{ table: 'tasks_tasks', cleared: true }]);
    const rtx = (
      a.db
        .prepare("SELECT txn FROM _sync_txn WHERE kind = 'repair' ORDER BY local_seq DESC")
        .get() as { txn: string }
    ).txn;
    // Its undo: one U, flagged by a NULL before-image (the value before the uncaptured write is lost).
    expect(undoOf(a, rtx)).toBe(1);
    expect(
      a.db
        .prepare(
          'SELECT op, kind, before_full IS NULL AS lost, after_full IS NOT NULL AS now FROM _sync_undo WHERE txn_local = (SELECT frame FROM _sync_txn WHERE txn = ?)',
        )
        .get(rtx),
    ).toEqual({ op: 'U', kind: 'repair', lost: 1, now: 1 });

    // A foreign edit of the same row is sequenced first: the repair is rewound and replayed.
    const fb = write(b, "UPDATE tasks_tasks SET title = 'from B' WHERE uid = 'x'");
    publish(b, fb);
    publish(a, rtx);
    expect(sync(a), 'the repair transaction fell out of the rebase').toMatchObject({ rebased: 2 });
    expect(outcome(a, rtx)).toBe('applied');
    expect(undoOf(a, rtx), 'the echo drops the repair undo').toBe(0);
    sync(b);
    sync(c);
    converged([a, b, c]);
    expect(row(c, 'x')).toMatchObject({ title: 'from B', priority: 'high' });
  });

  it('an orphan delete records what row meta knows', async () => {
    const [a] = await threeReplicas();
    uncaptured(a, "DELETE FROM tasks_tasks WHERE uid = 'y'");
    expect(repair(a).refused).toBeNull();
    expect(
      a.db
        .prepare(
          "SELECT op, before_full, after_full FROM _sync_undo WHERE kind = 'repair' AND uid = 'y'",
        )
        .get(),
    ).toEqual({
      op: 'D',
      before_full: (
        a.db
          .prepare("SELECT key_json FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = 'y'")
          .get() as {
          key_json: string | null;
        }
      ).key_json,
      after_full: null,
    });
  });

  /** Mark `table` suspect, so the repair diff re-checks it. */
  const suspect = (r: Replica, table: string): void => {
    r.db
      .prepare(
        "INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, 'm', 'm') ON CONFLICT (key) DO NOTHING",
      )
      .run(`suspect:${table}`);
  };

  /** The newest sealed repair transaction. */
  const repairTxn = (r: Replica): string =>
    (
      r.db
        .prepare("SELECT txn FROM _sync_txn WHERE kind = 'repair' ORDER BY local_seq DESC")
        .get() as { txn: string }
    ).txn;

  it('a rewound repair restores no row and deletes none: its orphan D and its I journal rows as they stood (T15089)', async () => {
    const [a] = await threeReplicas();
    // An uncaptured delete (the orphan D, empty before-image) and insert (an I).
    uncaptured(a, `DELETE FROM tasks_tasks WHERE uid = 'y'; ${addTask('Z', 'z')}`);
    expect(repair(a).refused).toBeNull();
    const rtx = repairTxn(a);
    // A later local write on the repair's footprint forces a rebase of its echo.
    write(a, "UPDATE tasks_tasks SET title = 'later' WHERE uid = 'z'");
    publish(a, rtx);
    // Before T15089 the rewind re-inserted 'y' from the empty image: NOT NULL failed.
    expect(sync(a)).toMatchObject({ void: 0, conflict: 0, refusedSchema: 0 });
    expect(outcome(a, rtx)).toBe('applied');
    expect(row(a, 'y')).toBeUndefined();
    expect(row(a, 'z')).toMatchObject({ title: 'later' });
    // The orphan D travels with the image the journal last held of Y, never {}.
    const d = (published.at(-1) as { txns: LedgerTxn[] }).txns[0]?.ops.find(
      (o) => o.o === 'D' && o.u === 'y',
    );
    expect(d?.b).toMatchObject({ title: 'title Y', status: 'pending' });
  });

  it('an orphan this replica never journaled is forgotten, never sent as a D with an empty image (T15089)', async () => {
    const [a, b] = await threeReplicas();
    // B holds Y only from the stream: its own journal has no image of it.
    uncaptured(b, "DELETE FROM tasks_tasks WHERE uid = 'y'");
    const r = repair(b);
    expect(r.tables.find((t) => t.table === 'tasks_tasks')?.cleared).toBe(true);
    expect(n(b.db, "SELECT count(*) AS n FROM _sync_txn WHERE kind = 'repair'")).toBe(0);
    expect(
      n(b.db, "SELECT deleted AS n FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = 'y'"),
    ).toBe(1);
    // Nothing was sent: every other replica keeps Y.
    expect(row(a, 'y')).toMatchObject({ title: 'title Y' });
  });

  it("a rewound repair's echo of a write-once row writes nothing the row already holds (T15089)", async () => {
    const [a] = await threeReplicas();
    a.db.exec('BEGIN IMMEDIATE');
    a.db.exec("INSERT INTO cleo_trigger_suspend VALUES ('capture')");
    a.db.exec(
      "INSERT INTO tasks_sessions (id, name, uid, birth_fp) VALUES ('ses-1', 's1', 's1', 'fp-s1')",
    );
    a.db.exec(
      "INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, uid) VALUES ('ses-1', '{}', 'h1')",
    );
    a.db.exec('DELETE FROM cleo_trigger_suspend');
    a.db.exec('COMMIT');
    suspect(a, 'tasks_sessions');
    suspect(a, 'tasks_session_handoff_entries');
    expect(repair(a).refused).toBeNull();
    const rtx = repairTxn(a);
    write(a, "UPDATE tasks_sessions SET name = 'renamed' WHERE uid = 's1'");
    publish(a, rtx);
    // An UPDATE of the handoff row, even to its own values, trips its write-once guard.
    expect(sync(a)).toMatchObject({ void: 0, conflict: 0, refusedSchema: 0 });
    expect(outcome(a, rtx)).toBe('applied');
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_conflict')).toBe(0);
    expect(a.db.prepare("SELECT name FROM tasks_sessions WHERE uid = 's1'").get()).toEqual({
      name: 'renamed',
    });
  });
});

describe('merge groups travel whole (T15089)', () => {
  const COMPLETED = '2026-12-18T00:00:00.000Z';

  /**
   * X done everywhere, then a rename of X published as a U carrying the
   * status group's `status` alone and no before-image, under `via`.
   */
  async function partialGroupU(via: LedgerTxn['via']) {
    const [a, b] = await threeReplicas();
    publish(
      a,
      write(
        a,
        `UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution', completed_at = '${COMPLETED}' WHERE uid = 'x'`,
      ),
    );
    for (const r of [a, b]) sync(r);
    const sent = write(a, "UPDATE tasks_tasks SET title = 'renamed' WHERE uid = 'x'");
    publish(a, sent);
    const seg = published.at(-1) as { txns: LedgerTxn[] };
    const txn = seg.txns[0] as LedgerTxn;
    seg.txns[0] = {
      ...txn,
      via,
      kind: via === 'rebind' ? 'repair' : txn.kind,
      // As a rebind reconcile sealed a row it re-inserted over live meta before
      // T15089: an insert image (NULL columns omitted) sent as a U, no before.
      ops: txn.ops.map(({ b: _b, ...op }) => ({ ...op, a: { title: 'renamed', status: 'done' } })),
    };
    return { a, b, sent };
  }

  const xRow = (r: Replica) =>
    r.db.prepare("SELECT title, status, completed_at FROM tasks_tasks WHERE uid = 'x'").get();

  it('a journal-only U carrying part of a merge group applies on its echo and on every peer, the missing members as each row holds them', async () => {
    const { a, b, sent } = await partialGroupU('rebind');
    expect(sync(b)).toMatchObject({ refusedSchema: 0, void: 0, conflict: 0 });
    expect(xRow(b)).toEqual({ title: 'renamed', status: 'done', completed_at: COMPLETED });
    expect(sync(a)).toMatchObject({ refusedSchema: 0, void: 0, conflict: 0 });
    expect(outcome(a, sent)).toBe('applied');
    expect(xRow(a)).toEqual({ title: 'renamed', status: 'done', completed_at: COMPLETED });
  });

  it('a write carrying part of a merge group is still refused as malformed, its own echo included', async () => {
    const { a, b, sent } = await partialGroupU('accessor');
    expect(sync(b)).toMatchObject({ refusedSchema: 1 });
    expect(xRow(b)).toEqual({ title: 'title X', status: 'done', completed_at: COMPLETED });
    expect(sync(a)).toMatchObject({ refusedSchema: 1 });
    expect(outcome(a, sent)).not.toBe('applied');
  });

  it('a repair image of touched columns carries every member of the groups they touch', async () => {
    const a = await replica(RA);
    const def = captureTableDef(a.db, 'project', 'tasks_sessions');
    expect(def).toBeDefined();
    const sql = repairImageSql(def as NonNullable<typeof def>, 'x', new Set(['status'])).update;
    expect(sql).toContain("'ended_at'");
    expect(sql).not.toContain("'name'");
  });
});

describe('an fk_orphans repair rewinds as the write it is (T15089)', () => {
  /** Mark the store synced and point its task `uid` at a parent no replica has. */
  function orphanParent(r: Replica, uid: string): void {
    r.db
      .prepare(
        'INSERT INTO tasks_row_identity_meta (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING',
      )
      .run(ROW_IDENTITY_SYNCED_KEY, '1');
    r.db.exec('PRAGMA foreign_keys = OFF');
    r.db.exec("INSERT INTO cleo_trigger_suspend VALUES ('capture')");
    r.db.prepare("UPDATE tasks_tasks SET parent_id = 'T999' WHERE uid = ?").run(uid);
    r.db.exec('DELETE FROM cleo_trigger_suspend');
    r.db.exec('PRAGMA foreign_keys = ON');
  }

  /** Re-parent the orphan to the sentinel (parent unknown everywhere); its sealed txn. */
  function fkRepair(r: Replica): string {
    const out = repairFkOrphans(r.db, 'project', {
      parentState: () => ({ state: 'unknown' }),
      restoreParent: () => {},
      recordConflict: () => {},
    });
    expect(out.orphans.map((o) => o.outcome)).toEqual(['sentinel']);
    seal(r);
    return (
      r.db.prepare('SELECT txn FROM _sync_txn ORDER BY local_seq DESC LIMIT 1').get() as {
        txn: string;
      }
    ).txn;
  }

  const parent = (r: Replica, uid: string) =>
    (
      r.db.prepare('SELECT parent_id FROM tasks_tasks WHERE uid = ?').get(uid) as {
        parent_id: string | null;
      }
    ).parent_id;

  it('two replicas creating the sentinel converge on one row when one rewinds its repair under the other', async () => {
    const [a, b] = await threeReplicas();
    orphanParent(a, 'x');
    orphanParent(b, 'y');
    const fa = fkRepair(a);
    const fb = fkRepair(b);
    expect(unsequencedLocalTxns(a.db).find((t) => t.txn === fa)?.journalOnly).toBe(false);
    publish(b, fb);
    publish(a, fa);
    // A rewinds its repair (the sentinel insert and the re-parent undone as
    // writes), applies B's twin sentinel and re-parent, then replays its own.
    expect(sync(a)).toMatchObject({ void: 0, conflict: 0, refusedSchema: 0 });
    expect(outcome(a, fa)).toBe('applied');
    expect(sync(b)).toMatchObject({ void: 0, conflict: 0, refusedSchema: 0 });
    for (const r of [a, b]) {
      expect(
        n(r.db, 'SELECT count(*) AS n FROM tasks_tasks WHERE uid = ?', FK_ORPHAN_SENTINEL_UID),
      ).toBe(1);
      expect(parent(r, 'x')).toBe(FK_ORPHAN_SENTINEL_ID);
      expect(parent(r, 'y')).toBe(FK_ORPHAN_SENTINEL_ID);
    }
    converged([a, b]);
  });

  it('only the repair diff and the rebind reconcile rewind journal-only; a legacy fk_orphans repair frame does not', async () => {
    const a = await replica(RA);
    publish(a, write(a, addTask('X', 'x')));
    sync(a);
    a.db.exec('BEGIN IMMEDIATE');
    // How an fk_orphans repair was framed before T15089: kind 'repair'.
    const frame = openCaptureFrame(a.db, 'repair', FK_ORPHANS_ACTOR);
    a.db.exec("UPDATE tasks_tasks SET title = 'fixed' WHERE uid = 'x'");
    finishCaptureFrame(a.db, frame);
    a.db.exec('COMMIT');
    seal(a);
    a.db.exec("INSERT INTO cleo_trigger_suspend VALUES ('capture')");
    a.db.exec("UPDATE tasks_tasks SET title = 'uncaptured' WHERE uid = 'x'");
    a.db.exec('DELETE FROM cleo_trigger_suspend');
    a.db
      .prepare(
        "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('suspect:tasks_tasks', 'm', 'm') ON CONFLICT (key) DO NOTHING",
      )
      .run();
    expect(
      repairSuspectTables(a.db, {
        scope: 'project',
        replica: a.id,
        env: {},
        allowUnreleased: true,
        now: () => ++clock,
      }).refused,
    ).toBeNull();
    const flags = Object.fromEntries(
      (
        a.db.prepare('SELECT txn, via, actor FROM _sync_txn').all() as Array<{
          txn: string;
          via: string;
          actor: string | null;
        }>
      ).map((t) => [
        `${t.via}:${t.actor ?? ''}`,
        unsequencedLocalTxns(a.db).find((u) => u.txn === t.txn)?.journalOnly,
      ]),
    );
    expect(flags).toMatchObject({ [`repair:${FK_ORPHANS_ACTOR}`]: false, 'repair:': true });
  });
});

describe('a rewind claims back the UNIQUE key it freed (T15148)', () => {
  const sha = (c: string) => c.repeat(64);
  const addDoc = (id: string, s: string, slug: string) =>
    `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, slug, type)
       VALUES ('${id}', '${s}', '${JSON.stringify({ kind: 'blob', mime: 'text/markdown', sha256: s, size: 1 })}',
               '2026-12-18T00:00:00.000Z', 0, '${slug}', 'note')`;
  const slugs = (r: Replica) =>
    r.db.prepare('SELECT sha256, slug FROM docs_attachments ORDER BY sha256').all();

  it('a foreign write to the row that freed a slug rewinds the later insert that took it', async () => {
    const a = await replica(RA);
    const b = await replica(RB);
    for (const r of [a, b]) {
      r.db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS uniq_docs_attachments_slug ON docs_attachments (slug) WHERE slug IS NOT NULL',
      );
    }
    publish(a, write(a, addDoc('d1', sha('a'), 'warm')));
    for (const r of [a, b]) sync(r);
    // A new version takes the slug, as docs update writes it: the old row frees it first.
    const free = write(a, `UPDATE docs_attachments SET slug = NULL WHERE sha256 = '${sha('a')}'`);
    const take = write(a, addDoc('d2', sha('b'), 'warm'));
    // The foreign write meets the old row only, so only the footprint of the
    // slug it freed pulls the insert into the rewind.
    publish(
      b,
      write(
        b,
        `UPDATE docs_attachments SET lifecycle_status = 'superseded' WHERE sha256 = '${sha('a')}'`,
      ),
    );
    expect(sync(a)).toMatchObject({ rebased: 1 });
    expect(slugs(a)).toEqual([
      { sha256: sha('a'), slug: null },
      { sha256: sha('b'), slug: 'warm' },
    ]);
    publish(a, free, take);
    for (const r of [a, b]) sync(r);
    expect(slugs(b)).toEqual(slugs(a));
    expect(outcome(a, take)).toBe('applied');
  });
});

describe('own echoes skipped on proof (T15958)', () => {
  const title = (r: Replica, t: string, uid = 'x') =>
    write(r, `UPDATE tasks_tasks SET title = '${t}' WHERE uid = '${uid}'`);

  it('a backlog on one row is sequenced without a rewind, and receivers agree', async () => {
    const [a, b, c] = await threeReplicas();
    const ids = [title(a, 'one'), title(a, 'two'), title(a, 'three')];
    publish(a, ...ids);
    expect(sync(a)).toMatchObject({ applied: 3, proven: 3, rebased: 0, conflicts: 0 });
    for (const id of ids) expect(outcome(a, id)).toBe('applied');
    expect(row(a, 'x')).toMatchObject({ title: 'three' });
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_undo'), 'their undo is gone').toBe(0);
    expect(n(a.db, 'SELECT count(*) AS n FROM _sync_row_undo')).toBe(0);
    sync(b);
    sync(c);
    converged([a, b, c]);
  });

  it('rule-bound writes the merge takes whole are skipped too', async () => {
    const [a, b, c] = await threeReplicas();
    publish(
      a,
      write(a, "UPDATE tasks_tasks SET status = 'active' WHERE uid = 'x'"),
      write(
        a,
        "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE uid = 'x'",
      ),
      write(a, "UPDATE tasks_tasks SET title = 'after' WHERE uid = 'x'"),
      write(a, "DELETE FROM tasks_tasks WHERE uid = 'y'"),
    );
    expect(sync(a)).toMatchObject({ applied: 4, proven: 4, rebased: 0, conflicts: 0 });
    sync(b);
    sync(c);
    expect(row(b, 'x')).toMatchObject({ status: 'done', title: 'after' });
    converged([a, b, c]);
  });

  it('an echo with one op that differs takes the normal path', async () => {
    const [a] = await threeReplicas();
    publish(a, title(a, 'one'));
    const last = published.pop() as (typeof published)[number];
    published.push({
      ...last,
      txns: last.txns.map((t) => ({
        ...t,
        ops: t.ops.map((o) => ({ ...o, a: { ...o.a, title: 'changed on the way' } })),
      })),
    });
    expect(sync(a)).toMatchObject({ applied: 0, conflict: 1, proven: 0 });
  });

  it('a foreign write since the commit sends it through the normal path', async () => {
    const [a, b, c] = await threeReplicas();
    const la = title(a, 'one');
    publish(b, title(b, 'from B', 'y'));
    sync(a);
    publish(a, la);
    expect(sync(a)).toMatchObject({ applied: 1, proven: 0 });
    sync(b);
    sync(c);
    converged([a, b, c]);
  });

  it('a foreign write earlier in the same pull stops the proof', async () => {
    const [a, b, c] = await threeReplicas();
    const la = title(a, 'one');
    publish(b, title(b, 'from B'));
    publish(a, la);
    expect(sync(a)).toMatchObject({ applied: 1, conflict: 1, proven: 0 });
    sync(b);
    sync(c);
    converged([a, b, c]);
  });

  it('an echo that is not the next own transaction takes the normal path', async () => {
    const [a] = await threeReplicas();
    title(a, 'one');
    publish(a, title(a, 'two'));
    expect(sync(a)).toMatchObject({ proven: 0 });
  });

  it('a write a merge rule drops on receivers is dropped on its origin too', async () => {
    const [a, b, c] = await threeReplicas();
    const done = write(
      a,
      "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE uid = 'x'",
    );
    // No op names a reopen, so every receiver refuses to leave the terminal status.
    const reopened = write(a, "UPDATE tasks_tasks SET status = 'active' WHERE uid = 'x'");
    publish(a, done, reopened);
    expect(sync(a), 'only the completion is proven').toMatchObject({ proven: 1 });
    sync(b);
    sync(c);
    expect(row(b, 'x')).toMatchObject({ status: 'done' });
    converged([a, b, c]);
  });
});

describe('rows of one transaction trading a UNIQUE key (T15958)', () => {
  const crit = (i: number) =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, uid) VALUES ('c${i}', 'X', ${i}, 'criterion ${i}', 'c${i}')`;
  /** Renumber as the criteria writer does: every row parked, then placed. */
  const renumber = (to: Readonly<Record<string, number>>) =>
    Object.entries(to)
      .flatMap(([id, o], k) => [
        [k, `UPDATE tasks_task_acceptance_criteria SET ordinal = ${-1 - k} WHERE id = '${id}'`],
        [1000 + k, `UPDATE tasks_task_acceptance_criteria SET ordinal = ${o} WHERE id = '${id}'`],
      ])
      .sort((p, q) => Number(p[0]) - Number(q[0]))
      .map((p) => p[1])
      .join('; ');
  const ordinals = (r: Replica) =>
    Object.fromEntries(
      (
        r.db.prepare('SELECT uid, ordinal FROM tasks_task_acceptance_criteria').all() as Array<{
          uid: string;
          ordinal: number;
        }>
      ).map((x) => [x.uid, x.ordinal]),
    );
  const conflicts = (r: Replica) => n(r.db, 'SELECT count(*) AS n FROM _sync_conflict');

  async function withCriteria(): Promise<[Replica, Replica, Replica]> {
    const rs = await threeReplicas();
    publish(rs[0], write(rs[0], [1, 2, 3].map(crit).join('; ')));
    for (const r of rs) sync(r);
    expect(ordinals(rs[1])).toEqual({ c1: 1, c2: 2, c3: 3 });
    return rs;
  }

  for (const [name, to] of [
    ['a shift up', { c1: 2, c2: 3, c3: 4 }],
    ['a shift down', { c1: 0, c2: 1, c3: 2 }],
    ['a cycle', { c1: 2, c2: 3, c3: 1 }],
    ['a swap of two', { c1: 2, c2: 1, c3: 3 }],
  ] as const) {
    it(`${name} applies on a peer, and rewinds and replays on its origin`, async () => {
      const [a, b, c] = await withCriteria();
      const move = write(a, renumber(to));
      publish(
        b,
        write(b, "UPDATE tasks_task_acceptance_criteria SET text = 'from B' WHERE uid = 'c2'"),
      );
      expect(sync(a), 'the renumbering was rewound and replayed').toMatchObject({ rebased: 1 });
      expect(ordinals(a)).toEqual(to);
      publish(a, move);
      for (const r of [a, b, c]) sync(r);
      for (const r of [a, b, c]) {
        expect(ordinals(r), r.id).toEqual(to);
        expect(conflicts(r), r.id).toBe(0);
      }
      expect(outcome(a, move)).toBe('applied');
    });
  }

  it('interleaved swaps never park two rows on one spare value', async () => {
    const [a, b, c] = await withCriteria();
    publish(a, write(a, [4, 5, 6].map(crit).join('; ')));
    for (const r of [a, b, c]) sync(r);
    // c2 leaves its spare while c4 still holds one, then c6 needs a third.
    const to = { c1: 2, c3: 4, c2: 1, c5: 6, c4: 3, c6: 5 };
    const move = write(a, renumber(to));
    publish(
      b,
      write(b, "UPDATE tasks_task_acceptance_criteria SET text = 'from B' WHERE uid = 'c2'"),
    );
    expect(sync(a)).toMatchObject({ rebased: 1 });
    publish(a, move);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) {
      expect(ordinals(r), r.id).toEqual(to);
      expect(conflicts(r), r.id).toBe(0);
    }
  });

  it('a delete that frees the ordinal its sibling takes applies and rewinds', async () => {
    const [a, b, c] = await withCriteria();
    const move = write(
      a,
      "DELETE FROM tasks_task_acceptance_criteria WHERE id = 'c1'; UPDATE tasks_task_acceptance_criteria SET ordinal = 1 WHERE id = 'c2'",
    );
    publish(
      b,
      write(b, "UPDATE tasks_task_acceptance_criteria SET text = 'from B' WHERE uid = 'c2'"),
    );
    expect(sync(a)).toMatchObject({ rebased: 1 });
    publish(a, move);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) expect(ordinals(r), r.id).toEqual({ c2: 1, c3: 3 });
  });

  it('a delete in the middle with the rest renumbered applies and rewinds', async () => {
    const [a, b, c] = await withCriteria();
    const move = write(
      a,
      "DELETE FROM tasks_task_acceptance_criteria WHERE id = 'c1'; UPDATE tasks_task_acceptance_criteria SET ordinal = 1 WHERE id = 'c2'; UPDATE tasks_task_acceptance_criteria SET ordinal = 2 WHERE id = 'c3'",
    );
    publish(
      b,
      write(b, "UPDATE tasks_task_acceptance_criteria SET text = 'from B' WHERE uid = 'c3'"),
    );
    expect(sync(a)).toMatchObject({ rebased: 1 });
    publish(a, move);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) {
      expect(ordinals(r), r.id).toEqual({ c2: 1, c3: 2 });
      expect(conflicts(r), r.id).toBe(0);
    }
  });

  it('two devices renumbering the same list at once end with the same order', async () => {
    const [a, b, c] = await withCriteria();
    const ours = write(a, renumber({ c1: 2, c2: 3, c3: 4 }));
    const theirs = write(b, renumber({ c1: 3, c2: 1, c3: 2 }));
    publish(a, ours);
    publish(b, theirs);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) {
      expect(ordinals(r), r.id).toEqual(ordinals(c));
      expect(Object.keys(ordinals(r)).sort(), 'no row is lost').toEqual(['c1', 'c2', 'c3']);
      expect(
        Object.values(ordinals(r)).every((o) => o > 0),
        r.id,
      ).toBe(true);
    }
  });

  const sha = (ch: string) => ch.repeat(64);
  const doc = (id: string, s: string, slug: string) =>
    `INSERT INTO docs_attachments (id, sha256, attachment_json, created_at, ref_count, slug, type, uid)
       VALUES ('${id}', '${s}', '{}', '2026-12-18T00:00:00.000Z', 0, '${slug}', 'note', '${id}')`;
  it.each([
    {
      table: 'tasks_tasks',
      key: 'idempotency_key',
      make: `${addTask('K1', 'k1')}; ${addTask('K2', 'k2')}; UPDATE tasks_tasks SET idempotency_key = 'one' WHERE id = 'K1'; UPDATE tasks_tasks SET idempotency_key = 'two' WHERE id = 'K2'`,
    },
    {
      table: 'docs_attachments',
      key: 'slug',
      make: `${doc('k1', sha('a'), 'one')}; ${doc('k2', sha('b'), 'two')}`,
    },
  ])('$table: two rows trading their $key applies on a peer and rewinds', async ({
    table,
    key,
    make,
  }) => {
    const rs = await threeReplicas();
    const [a, b, c] = rs;
    if (table === 'docs_attachments') {
      for (const r of rs) {
        r.db.exec(
          'CREATE UNIQUE INDEX IF NOT EXISTS uniq_docs_attachments_slug ON docs_attachments (slug) WHERE slug IS NOT NULL',
        );
      }
    }
    publish(a, write(a, make));
    for (const r of rs) sync(r);
    const keys = (r: Replica) =>
      (
        r.db
          .prepare(`SELECT uid, ${key} AS k FROM ${table} WHERE ${key} IS NOT NULL`)
          .all() as Array<{
          uid: string;
          k: string;
        }>
      )
        .map((x) => [x.k, x.uid])
        .sort();
    const [[, one], [, two]] = keys(b) as [[string, string], [string, string]];
    const move = write(
      a,
      `UPDATE ${table} SET ${key} = 'spare' WHERE uid = '${one}'; UPDATE ${table} SET ${key} = 'one' WHERE uid = '${two}'; UPDATE ${table} SET ${key} = 'two' WHERE uid = '${one}'`,
    );
    publish(a, move);
    for (const r of rs) sync(r);
    for (const r of rs) {
      expect(keys(r), r.id).toEqual([
        ['one', two],
        ['two', one],
      ]);
      expect(conflicts(r), r.id).toBe(0);
    }
    // A foreign touch of the row sends the echo of `first` through a rebase, with the later trade.
    const first = write(a, `UPDATE ${table} SET ${key} = 'three' WHERE uid = '${one}'`);
    const back = write(
      a,
      `UPDATE ${table} SET ${key} = 'spare' WHERE uid = '${one}'; UPDATE ${table} SET ${key} = 'three' WHERE uid = '${two}'; UPDATE ${table} SET ${key} = 'one' WHERE uid = '${one}'`,
    );
    recordForeignTouches(a.db, [{ table, uid: one }], capturePosition(a.db));
    publish(a, first);
    expect(sync(a)).toMatchObject({ rebased: 1, proven: 0 });
    publish(a, back);
    for (const r of [a, b, c]) sync(r);
    for (const r of rs) {
      expect(keys(r), r.id).toEqual([
        ['one', one],
        ['three', two],
      ]);
    }
  });

  it('a row that keeps its ordinal after all leaves no spare value, and every replica agrees', async () => {
    const [a, b, c] = await withCriteria();
    const swap = write(a, renumber({ c1: 2, c2: 1 }));
    // Newer, so c2's move in the swap loses to it.
    const newer = write(b, "UPDATE tasks_task_acceptance_criteria SET ordinal = 9 WHERE id = 'c2'");
    publish(b, newer);
    publish(a, swap);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) {
      expect(
        Object.values(ordinals(r)).every((o) => o >= 0),
        r.id,
      ).toBe(true);
      expect(ordinals(r), r.id).toEqual(ordinals(c));
    }
  });
});

describe('an evidence binding names its criterion by uid (T15944)', () => {
  const bindings = (r: Replica) =>
    r.db
      .prepare(
        'SELECT uid, ac_id, ac_uid, binding_type FROM tasks_evidence_ac_bindings ORDER BY uid',
      )
      .all();
  const bind = (uid: string, acId: string, acUid: string) =>
    `INSERT INTO tasks_evidence_ac_bindings (id, evidence_atom_id, ac_id, binding_type, uid, ac_uid, ac_text_hash) VALUES ('${uid}', 'atom-${uid}', '${acId}', 'satisfies', '${uid}', '${acUid}', '${acTextHash('criterion')}')`;
  const criterion = (id: string) =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, uid) VALUES ('${id}', 'X', 1, 'criterion', 'crit')`;

  it('lands on a peer under the local id of the criterion, and survives its own rewind', async () => {
    const [a, b, c] = await threeReplicas();
    publish(a, write(a, criterion('ac-local')));
    for (const r of [a, b, c]) sync(r);
    const made = write(a, bind('bind', 'ac-local', 'crit'));
    const sealed = a.db.prepare('SELECT body FROM _sync_op WHERE txn = ?').get(made) as {
      body: string;
    };
    expect(JSON.parse(sealed.body).a, 'the local id never travels').not.toHaveProperty('ac_id');
    // The foreign write meets a row of the binding's transaction footprint.
    const again = write(
      a,
      "UPDATE tasks_task_acceptance_criteria SET text = 'mine' WHERE uid = 'crit'; UPDATE tasks_evidence_ac_bindings SET binding_type = 'direct' WHERE uid = 'bind'",
    );
    publish(
      b,
      write(b, "UPDATE tasks_task_acceptance_criteria SET ordinal = 5 WHERE uid = 'crit'"),
    );
    expect(sync(a)).toMatchObject({ rebased: 1 });
    publish(a, made, again);
    for (const r of [a, b, c]) sync(r);
    for (const r of [a, b, c]) {
      expect(bindings(r), r.id).toEqual([
        { uid: 'bind', ac_id: 'ac-local', ac_uid: 'crit', binding_type: 'direct' },
      ]);
      expect(n(r.db, 'SELECT count(*) AS n FROM _sync_conflict'), r.id).toBe(0);
    }
  });

  it('a binding recorded for an older text arrives and keeps the hash that shows it is stale', async () => {
    const [a, b] = await threeReplicas();
    publish(a, write(a, criterion('ac-local')));
    for (const r of [a, b]) sync(r);
    const old = acTextHash('criterion');
    const made = write(
      a,
      `${bind('bind', 'ac-local', 'crit')}; UPDATE tasks_evidence_ac_bindings SET ac_text_hash = '${old}' WHERE uid = 'bind'`,
    );
    publish(
      b,
      write(b, "UPDATE tasks_task_acceptance_criteria SET text = 'new text' WHERE uid = 'crit'"),
    );
    publish(a, made);
    for (const r of [a, b]) sync(r);
    for (const r of [a, b]) {
      const got = r.db
        .prepare(
          'SELECT b.ac_text_hash AS hash, c.text FROM tasks_evidence_ac_bindings b JOIN tasks_task_acceptance_criteria c ON c.id = b.ac_id',
        )
        .get() as { hash: string; text: string };
      expect(got, r.id).toEqual({ hash: old, text: 'new text' });
      expect(acTextHash(got.text), 'readers mark it stale by this difference').not.toBe(got.hash);
    }
  });

  it('a binding whose criterion is not here stays an open conflict', async () => {
    const [a, b] = await threeReplicas();
    publish(a, write(a, bind('lost', 'gone-local', 'gone')));
    for (const r of [a, b]) sync(r);
    expect(bindings(b)).toEqual([]);
    expect(
      n(b.db, "SELECT count(*) AS n FROM _sync_conflict WHERE tbl = 'tasks_evidence_ac_bindings'"),
    ).toBe(1);
  });

  it('a refused binding is restored by a retry once its criterion is here, and only then', async () => {
    const [a, b] = await threeReplicas();
    publish(a, write(a, bind('lost', 'late-local', 'crit')));
    for (const r of [a, b]) sync(r);
    const retry = (dryRun: boolean) =>
      retryRefusedInserts(b.db, {
        scope: 'project',
        replica: b.id,
        nowIso: new Date().toISOString(),
        dryRun,
      });
    const openCount = () => listConflicts(b.db, { open: true }).length;
    expect(retry(false).items, 'the criterion is not here yet').toMatchObject([
      { uid: 'lost', outcome: 'refused' },
    ]);
    expect(openCount(), 'still one open conflict, none added').toBe(1);

    publish(a, write(a, criterion('late-local')));
    for (const r of [a, b]) sync(r);
    const table = 'tasks_evidence_ac_bindings';
    const planned = retry(true);
    expect(planned.items).toMatchObject([{ uid: 'lost', outcome: 'restored' }]);
    expect(planned.rows).toEqual({ [table]: { before: 0, after: 1 } });
    expect(bindings(b), 'a dry run changes nothing').toEqual([]);
    expect(openCount()).toBe(1);

    expect(retry(false)).toEqual(planned);
    expect(bindings(b)).toEqual(bindings(a));
    expect(openCount()).toBe(0);
    expect(retry(false).items, 'a second run finds nothing').toEqual([]);
    sync(b); // seals: the restored row is not a new local write
    expect(n(b.db, `SELECT count(*) AS n FROM _sync_op WHERE tbl = '${table}'`)).toBe(0);
    converged([a, b]);
  });
});
