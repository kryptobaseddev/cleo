/**
 * What an earlier release left stuck or held after a number clash comes back on
 * the next syncs (T16060).
 *
 * @task T16060
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LedgerOp } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { drainWarnings } from '../../../../output.js';
import { computeBriefing } from '../../../../sessions/briefing.js';
import { showTask } from '../../../../tasks/show.js';
import { accountRebaseRows, holdOp } from '../../held.js';
import { readRowMetaFull } from '../../row-meta.js';
import { withTriggersSuspended } from '../../trigger-classes.js';
import {
  addChild,
  all,
  converged,
  type Device,
  device,
  pull,
  push,
  quiet,
  seal,
  setClock,
  settled,
  shared,
  stage,
  state,
  sync,
  write,
} from './display-key-fixture.js';

/**
 * Leave the device as a release before T16060 left it: its own unsequenced
 * row of `table` taken out by the rewind and held, since another has its number.
 */
function strand(d: Device, table = 'tasks_tasks'): void {
  d.db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON');
  withTriggersSuspended(d.db, ['capture', 'guard', 'side-effect'], 'rewind', () => {
    const ops = all(
      d,
      `SELECT o.txn, o.idx, o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE t.replica = '${d.id}' AND o.o = 'I'
          AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = o.txn)
        ORDER BY t.local_seq DESC, o.idx DESC`,
    ) as Array<{ txn: string; idx: number; body: string }>;
    expect(ops.some((o) => LedgerOp.parse(JSON.parse(o.body)).t === table)).toBe(true);
    for (const o of ops) {
      const op = LedgerOp.parse(JSON.parse(o.body));
      const afterMeta = readRowMetaFull(d.db, op.t, op.u) ?? null;
      const { changes } = d.db.prepare(`DELETE FROM "${op.t}" WHERE uid = ?`).run(op.u);
      accountRebaseRows(d.db, op.t, -Number(changes));
      holdOp(d.db, {
        txn: o.txn,
        idx: o.idx,
        op,
        exists: false,
        reason: `UNIQUE constraint failed: ${table}.id`,
        afterMeta,
        kept: null,
        nowIso: new Date().toISOString(),
      });
    }
  });
  d.db.exec('COMMIT');
}

// Both numbers given out in different seconds, and in the same one (T16251).
describe.each([
  ['different seconds', false],
  ['the same second', true],
] as const)('a store an earlier release left stuck recovers, %s (T16060)', (_name, same) => {
  const at = same ? Date.now() : undefined;

  it('a pull that failed on a taken place applies everything on the next sync', async () => {
    const [a, b] = [await device('a'), await device('b')];
    const add = (uid: string, ordinal: number): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
         VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', 'fp-${uid}');`;
    write(
      a,
      `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
       ${add('one', 1)} ${add('two', 2)}`,
    );
    for (const d of [a, b, a]) sync(d);
    // b puts a new criterion in place 1 and moves the old one to 3.
    write(
      b,
      `${add('mine', -999)}
       UPDATE tasks_task_acceptance_criteria SET ordinal = 3 WHERE uid = 'one';
       UPDATE tasks_task_acceptance_criteria SET ordinal = 1 WHERE uid = 'mine';`,
    );
    // a writes 'one' too and takes place 3, so b takes its change back first. 2026.12.19 put 'one' back
    // while 'mine' still had the place and threw "UNIQUE constraint failed: ... task_id,
    // ... ordinal" on every pull: the rows stayed staged and nothing was applied.
    write(
      a,
      `UPDATE tasks_task_acceptance_criteria SET text = 'from a' WHERE uid = 'one'; ${add('theirs', 3)}`,
    );
    push(a);
    push(b);
    stage(b);
    const waiting = "SELECT status FROM _sync_inbox WHERE status NOT IN ('applied', 'conflict')";
    expect(all(b, waiting).length).toBeGreaterThan(0);
    sync(b);
    expect(all(b, waiting)).toEqual([]);
    quiet([a, b]);
    for (const d of [a, b]) {
      expect(
        all(d, 'SELECT ordinal, uid, text FROM tasks_task_acceptance_criteria ORDER BY ordinal'),
      ).toEqual([
        { ordinal: 1, uid: 'mine', text: 'mine' },
        { ordinal: 2, uid: 'two', text: 'two' },
        { ordinal: 3, uid: 'one', text: 'from a' },
        { ordinal: 4, uid: 'theirs', text: 'theirs' },
      ]);
    }
  });

  it('own tasks held on both devices come back, one under a new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha', 'T002', at);
    const fb = await addChild(b, 'beta', 'T002', at);
    for (const d of [a, b]) push(d);
    for (const d of [a, b]) strand(d);
    for (const d of [a, b]) expect(state(d).tasks).toEqual([]);
    quiet([a, b]);
    settled([a, b], ['alpha', 'beta'], fa < fb ? 'alpha' : 'beta');
  });

  for (const [table, text, insert] of [
    [
      'brain_decisions',
      'decision',
      (name: string, i: number) =>
        `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
           VALUES ('D001', 'technical', '${name}', 'why', 'high', '2026-09-01 09:00:0${same ? 0 : i}')`,
    ],
    [
      'brain_sticky_notes',
      'content',
      (name: string, i: number) =>
        `INSERT INTO brain_sticky_notes (id, content, created_at)
           VALUES ('SN-001', '${name}', '2026-09-01 09:00:0${same ? 0 : i}')`,
    ],
  ] as const) {
    it(`${table}: own rows held on both devices come back, one under a new number`, async () => {
      const devices = [await device('a'), await device('b')];
      for (const [i, d] of devices.entries()) write(d, insert(`row ${i}`, i));
      for (const d of devices) push(d);
      for (const d of devices) strand(d, table);
      const rows = (d: Device) =>
        all(d, `SELECT uid, id, ${text} AS text FROM ${table} ORDER BY 3`);
      for (const d of devices) expect(rows(d)).toEqual([]);
      quiet(devices);
      converged(devices);
      for (const d of devices) {
        expect(rows(d)).toEqual(rows(devices[0] as Device));
        expect(rows(d).map((r) => r.text)).toEqual(['row 0', 'row 1']);
        expect(new Set(rows(d).map((r) => r.id)).size).toBe(2);
      }
    });
  }

  it('briefing and show name the held task, then its new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha', 'T002', at);
    const fb = await addChild(b, 'beta', 'T002', at);
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    writeFileSync(join(lose.root, '.cleo', 'nexus-link.json'), '{"version":1,"links":{}}');
    const briefed = async (): Promise<string[]> =>
      ((await computeBriefing(lose.root)).warnings ?? []).filter((line) =>
        line.startsWith('W_SYNC_NUMBERS'),
      );
    push(win);
    push(lose);
    strand(lose);
    expect(await briefed()).toEqual([
      `W_SYNC_NUMBERS: T002 "${title}" from this device is held by sync (UNIQUE constraint failed: tasks_tasks.id); nothing is lost. Run cleo cloud sync, then cleo cloud conflicts if it stays.`,
    ]);
    await expect(showTask('T002', lose.root)).rejects.toMatchObject({
      codeName: 'E_SYNC_HELD',
      held: { values: { title } },
    });

    quiet([win, lose]);
    const moved = all(lose, `SELECT id FROM tasks_tasks WHERE title = '${title}'`)[0]?.id as string;
    expect(moved).not.toBe('T002');
    expect(await briefed()).toEqual([
      `W_SYNC_NUMBERS: T002 "${title}" is now ${moved}: two devices had both used T002.`,
    ]);
    const warned = async (id: string): Promise<string[]> => {
      drainWarnings();
      await showTask(id, lose.root);
      return (drainWarnings() ?? [])
        .filter((warning) => warning.code === 'W_TASK_RENUMBERED')
        .map((warning) => warning.message);
    };
    expect(await warned('T002')).toEqual([
      `Two devices had both used T002: the other task is now ${moved}.`,
    ]);
    expect(await warned(moved)).toEqual([]);
  });

  it('briefing and show name the own task while the other one has its number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha', 'T002', at);
    const fb = await addChild(b, 'beta', 'T002', at);
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    writeFileSync(join(lose.root, '.cleo', 'nexus-link.json'), '{"version":1,"links":{}}');
    const cite = (doc: string): void =>
      write(
        lose,
        `INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('doc:${doc}', 'task:T002', 'cites')`,
      );
    cite('before');
    push(win);
    seal(lose);
    const stop = (when: string): void => {
      lose.db.exec('DROP TRIGGER IF EXISTS test_stop');
      if (when) {
        lose.db.exec(
          `CREATE TRIGGER test_stop BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'cut off'); END`,
        );
      }
    };
    // Held: an earlier release left it out while the other task arrived.
    strand(lose);
    stop("INSERT ON tasks_tasks WHEN NEW.id LIKE '%~held'");
    pull(lose);
    // In the same second the two settle in another order, and this state never shows.
    if (!same) {
      drainWarnings();
      expect((await showTask('T002', lose.root)).title).not.toBe(title);
      expect(
        (drainWarnings() ?? []).filter((w) => w.code === 'W_TASK_HELD').map((w) => w.message),
      ).toEqual([
        `This device also made a task T002, "${title}". Sync holds it until it gets a new number; nothing is lost. Run cleo cloud sync.`,
      ]);
      // Written while the other task is T002 here: it means that one.
      setClock(Date.now() + 1);
      cite('after');
      // Placed, but the sync was cut off before the new number.
      stop("UPDATE OF id ON tasks_tasks WHEN OLD.id LIKE '%~held'");
      push(lose);
      expect(() => pull(lose)).toThrow('cut off');
      expect(
        ((await computeBriefing(lose.root)).warnings ?? []).filter((l) =>
          l.startsWith('W_SYNC_NUMBERS'),
        ),
      ).toEqual([
        `W_SYNC_NUMBERS: T002 "${title}" from this device is held by sync (another device has its number, it gets a new one); nothing is lost. Run cleo cloud sync, then cleo cloud conflicts if it stays.`,
      ]);
    }
    stop('');
    quiet([win, lose]);
    settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
    for (const d of [a, b]) {
      expect(
        all(
          d,
          `SELECT e.from_id AS doc, t.title = '${title}' AS own FROM brain_page_edges e
             JOIN tasks_tasks t ON e.to_id = 'task:' || t.id
            WHERE e.edge_type = 'cites' ORDER BY e.from_id`,
        ),
        'an edge names the other task',
      ).toEqual([...(same ? [] : [{ doc: 'doc:after', own: 0 }]), { doc: 'doc:before', own: 1 }]);
    }
  });

  it('a re-mint sealed with a criterion moving from no task never empties it', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha', 'T002', at);
    const fb = await addChild(b, 'beta', 'T002', at);
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    push(win);
    push(lose);
    // Cut the sync off right after the re-mint is sealed, as it was sealed then.
    expect(() =>
      pull(lose, (d) => {
        const remint = all(
          d,
          `SELECT o.txn, o.idx, o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
            WHERE t.kind = 'remint' AND o.tbl = 'tasks_task_acceptance_criteria' AND o.o = 'U'`,
        ) as Array<{ txn: string; idx: number; body: string }>;
        if (remint.length === 0) return;
        for (const r of remint) {
          const op = JSON.parse(r.body);
          const row = d.db
            .prepare(
              `SELECT t.uid FROM tasks_task_acceptance_criteria c JOIN tasks_tasks t ON t.id = c.task_id
                WHERE c.uid = ?`,
            )
            .get(op.u) as { uid: string };
          op.a.task_id = row.uid;
          op.b = { ...op.b, task_id: null };
          d.db
            .prepare('UPDATE _sync_op SET body = ? WHERE txn = ? AND idx = ?')
            .run(JSON.stringify(op), r.txn, r.idx);
        }
        throw new Error('cut off');
      }),
    ).toThrow('cut off');
    quiet([lose, win]);
    settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
  });
});
