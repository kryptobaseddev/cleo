/**
 * A device that folded the stream with the old frozen-evidence rule ends, after
 * its update, exactly where a device ends that folds it with today's (T16357).
 *
 * @task T16357
 */

import { describe, expect, it } from 'vitest';
import { finishCaptureFrame, openCaptureFrame } from '../../capture.js';
import { listConflicts } from '../../conflicts.js';
import { evidenceReport, evidenceReportLines } from '../../number-collisions.js';
import {
  all,
  type Device,
  device,
  published,
  pull,
  push,
  quiet,
  stage,
  sync,
  write,
} from './display-key-fixture.js';

const EPOCH = '1970-01-01T00:00:00.000Z';
const evidence = (d: Device): unknown =>
  all(d, "SELECT verification_json AS v FROM tasks_tasks WHERE uid = 'u1'")[0]?.v;
const record = (d: Device, v: string): void =>
  write(d, `UPDATE tasks_tasks SET verification_json = '${v}' WHERE uid = 'u1'`);

/**
 * Pull as a release before T16357 did: its rule refused every change of a done
 * task's evidence whatever the writer had seen, so the before-images are hidden
 * from the merge, and it kept no dropped value in the conflict.
 */
function oldPull(d: Device): void {
  stage(d);
  const staged = all(
    d,
    "SELECT seq, txn_idx AS i, txn_json AS t FROM _sync_inbox WHERE status = 'staged'",
  );
  const put = d.db.prepare('UPDATE _sync_inbox SET txn_json = ? WHERE seq = ? AND txn_idx = ?');
  for (const r of staged) {
    const txn = JSON.parse(String(r.t)) as { ops: Array<{ b?: Record<string, unknown> }> };
    for (const op of txn.ops) delete op.b?.verification_json;
    put.run(JSON.stringify(txn), Number(r.seq), Number(r.i));
  }
  // Records of an earlier old pull are not this one's to redo.
  d.db.exec("UPDATE _sync_conflict SET incoming_json = '{}'");
  pull(d);
  d.db.exec('UPDATE _sync_conflict SET incoming_json = NULL');
  for (const r of staged) put.run(String(r.t), Number(r.seq), Number(r.i));
}

/** What a device holds on the task: value, merge state and every conflict record. */
const outcome = (d: Device) => ({
  evidence: evidence(d),
  meta: all(d, "SELECT hlc, fhlc FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = 'u1'"),
  conflicts: listConflicts(d.db).map(({ id: _id, createdAt: _at, ...c }) => c),
});

/** T1000 is done with evidence 1 on both devices. */
async function doneTask(): Promise<[Device, Device]> {
  const [a, b] = [await device('a'), await device('b')];
  write(
    a,
    `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('T1000', 'done task', 'task', 'pending', 'medium', 'u1', 'fp-1')`,
  );
  write(
    a,
    `UPDATE tasks_tasks SET status = 'done', completed_at = '2026-12-25T00:00:00.000Z',
       pipeline_stage = 'contribution', verification_json = '1' WHERE uid = 'u1'`,
  );
  for (const d of [a, b]) sync(d);
  return [a, b];
}

describe('evidence an earlier release dropped comes back after the update (T16357)', () => {
  it('old fold, then the update, equals the new fold, conflict records included; a second run changes nothing', async () => {
    const [a, b] = await doneTask();
    for (const v of ['2', '3']) record(a, v);
    record(b, 'x');
    push(a);
    push(b);
    oldPull(a);
    expect(evidence(a), 'the old rule takes the evidence back').toBe('1');
    expect(listConflicts(a.db)).toHaveLength(3);
    pull(b);
    expect(evidence(b)).toBe('3');

    pull(a);
    expect(outcome(a)).toEqual(outcome(b));
    expect(outcome(a).conflicts).toMatchObject([
      { local: { verification_json: '3' }, incoming: { verification_json: 'x' } },
    ]);
    expect(evidenceReport(a.db, EPOCH)).toEqual({ restored: ['T1000'], lost: [] });

    const before = outcome(a);
    pull(a);
    expect(outcome(a)).toEqual(before);
    expect(push(a), 'the redo is no change of its own').toBe(0);
  });

  it('a peer that dropped it ends the same', async () => {
    const [a, b] = await doneTask();
    for (const v of ['2', '3']) record(a, v);
    push(a);
    oldPull(b);
    expect(evidence(b)).toBe('1');
    pull(a);
    pull(b);
    expect(evidence(b)).toBe('3');
    expect(outcome(b)).toEqual(outcome(a));
  });

  it('an own change still waiting is decided against the evidence that is back', async () => {
    const [a, b] = await doneTask();
    record(a, '2');
    push(a);
    oldPull(a);
    record(a, 'late'); // written on 1, before the update
    pull(b);
    pull(a);
    quiet([a, b]);
    expect(evidence(b)).toBe('2');
    expect(outcome(a)).toEqual(outcome(b));
  });

  it('evidence the stream has changed since is left alone', async () => {
    const [a, b] = await doneTask();
    record(a, '2');
    push(a);
    oldPull(a);
    a.db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(a.db, 'write', JSON.stringify({ op: 'tasks.restore' }));
    a.db.exec(
      `UPDATE tasks_tasks SET status = 'pending', completed_at = NULL, verification_json = 'again'
        WHERE uid = 'u1'`,
    );
    finishCaptureFrame(a.db, frame);
    a.db.exec('COMMIT');
    push(a);
    oldPull(a);
    pull(a);
    pull(b);
    expect(evidence(a)).toBe('again');
    expect(evidence(b)).toBe('again');
    expect(evidenceReport(a.db, EPOCH)).toBeNull();
  });

  it('names the task when the dropped change is no longer in the inbox', async () => {
    const [a] = await doneTask();
    record(a, '2');
    push(a);
    oldPull(a);
    a.db.exec(`DELETE FROM _sync_inbox WHERE seq = ${published.length}`);
    pull(a);
    expect(evidence(a)).toBe('1');
    const report = evidenceReport(a.db, EPOCH);
    expect(report).toEqual({ restored: [], lost: ['T1000'] });
    expect(evidenceReportLines(report)[0]).toMatch(/^T1000: .*no longer has it/);
  });
});
