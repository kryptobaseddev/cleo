/**
 * Two devices give one place of a task's criteria list to two criteria (T16060):
 * both stay, every device seats the same one, and the other moves to the end.
 *
 * @task T16060
 */

import { LedgerOp } from '@cleocode/contracts/ledger';
import { describe, expect, it } from 'vitest';
import { buildAcRowId } from '../../../../tasks/ac-identity.js';
import { finishCaptureFrame, openCaptureFrame } from '../../capture.js';
import { underLaterKeys } from '../../collision-settle.js';
import { listConflicts } from '../../conflicts.js';
import {
  all,
  converged,
  type Device,
  device,
  IDS,
  listOf,
  published,
  pull,
  push,
  quiet,
  shared,
  sync,
  write,
} from './display-key-fixture.js';

describe('devices that allocated the same T number offline (T16060)', () => {
  /** A task under T001 and its criterion there, with a chosen fingerprint. */
  const childAt = (id: string, title: string, place: number, fp: string): string =>
    `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id) VALUES ('${id}', '${title}', 'task', 'pending', 'medium', 'T001');
     INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
       VALUES ('ac-${title}', 'T001', ${place}, '${title}', 'child_task', 'child:${id}', 'uid-${title}', '${fp}')`;
  const textAt = (title: string, place: number, fp: string): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${title}', 'T001', ${place}, '${title}', 'text', 'uid-${title}', '${fp}')`;
  const moveTo = (title: string, place: number): string =>
    `UPDATE tasks_task_acceptance_criteria SET ordinal = ${place} WHERE uid = 'uid-${title}'`;
  const placesOf = (d: Device): Record<string, unknown> =>
    Object.fromEntries(
      all(
        d,
        "SELECT text, ordinal FROM tasks_task_acceptance_criteria WHERE task_id = 'T001' ORDER BY text",
      ).map((r) => [r.text, r.ordinal]),
    );

  it('three children under one number and place may leave a place empty: no other criterion is renumbered for it', async () => {
    const devices = await shared('a', 'b', 'c');
    for (const [i, title, taskFp, fp] of [
      [0, 'xray', 'fp-a', 'fp-a'],
      [1, 'yankee', 'fp-c', 'fp-b'],
      [2, 'zulu', 'fp-b', 'fp-c'],
    ] as const) {
      write(
        devices[i] as Device,
        `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id, uid, birth_fp)
           VALUES ('T002', '${title}', 'task', 'pending', 'medium', 'T001', 'task-${title}', '${taskFp}');
         INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
           VALUES ('ac-${title}', 'T001', 1, '${title}', 'child_task', 'child:T002', 'uid-${title}', '${fp}')`,
      );
    }
    quiet([...devices].reverse());
    converged(devices);
    for (const d of devices) expect(placesOf(d)).toEqual({ xray: 1, yankee: 3, zulu: 4 });
  });

  for (const moved of ['loses', 'wins'] as const) {
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
    ]) {
      it(`a child another device created and this one moved ${moved} its place, order ${order.join('-')}`, async () => {
        const devices = (await shared('a', 'b', 'c')) as [Device, Device, Device];
        const [a, b] = devices;
        write(b, childAt('T002', 'xray', 1, 'fp-m'));
        for (const d of [b, ...devices]) sync(d);
        write(a, moveTo('xray', 2));
        write(b, childAt('T003', 'yankee', 2, moved === 'loses' ? 'fp-a' : 'fp-z'));
        for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
        converged(devices);
        for (const d of devices) {
          expect(placesOf(d)).toEqual(
            moved === 'loses' ? { xray: 3, yankee: 2 } : { xray: 2, yankee: 3 },
          );
        }
      });
    }
  }

  for (const [name, then, places] of [
    ['a third device moved', moveTo('xray', 7), { xray: 7, yankee: 2 }],
    [
      'a third device deleted',
      "DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'uid-xray'",
      { yankee: 2 },
    ],
  ] as const) {
    it(`a waiting place that ${name} later settles`, async () => {
      const [a, b, c] = (await shared('a', 'b', 'c')) as [Device, Device, Device];
      write(b, childAt('T002', 'xray', 1, 'fp-m'));
      for (const d of [b, a, b, c]) sync(d);
      write(a, moveTo('xray', 2));
      write(c, childAt('T003', 'yankee', 2, 'fp-a'));
      // b sees only a's move and writes after it; c sees both behind its own child.
      sync(a);
      sync(b);
      write(b, then);
      push(b);
      for (let round = 0; round < 4; round++) for (const d of [c, a, b]) sync(d);
      converged([a, b, c]);
      for (const d of [a, b, c]) expect(placesOf(d)).toEqual(places);
    });
  }

  for (const [name, then] of [
    ['reordered', [moveTo('xray', -1), moveTo('zulu', 2), moveTo('xray', 1)]],
    [
      'shortened',
      ["DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'uid-zulu'", moveTo('xray', 1)],
    ],
  ] as const) {
    for (const kind of ['text', 'child'] as const) {
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        it(`a ${kind} list grown and then ${name} meets a child added meanwhile, order ${order.join('-')}`, async () => {
          const devices = (await shared('a', 'b')) as [Device, Device];
          const [a, b] = devices;
          const row = (id: string, title: string, place: number, fp: string): string =>
            kind === 'text' ? textAt(title, place, fp) : childAt(id, title, place, fp);
          write(a, row('T010', 'zulu', 1, 'fp-b'));
          for (const d of [a, b, a, b]) sync(d);
          write(a, row('T011', 'xray', 2, 'fp-a'));
          write(a, then.join('; '));
          write(b, childAt('T012', 'hotel', 2, 'fp-z'));
          for (let round = 0; round < 5; round++) for (const i of order) sync(devices[i] as Device);
          converged(devices);
          for (const d of devices) {
            const { hotel, ...rest } = placesOf(d);
            expect(rest).toEqual(name === 'reordered' ? { xray: 1, zulu: 2 } : { xray: 1 });
            expect(hotel).toBeGreaterThan(1);
            expect(
              listConflicts(d.db, { open: true }).filter((c) => c.resolution === 'op-voided'),
              'a criterion was refused',
            ).toEqual([]);
          }
        });
      }
    }
  }

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`a child makes room for a written criterion, order ${order.join('-')}`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      write(devices[0], textAt('written', 1, 'fp-z'));
      write(devices[1], childAt('T002', 'xray', 1, 'fp-a'));
      for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
      converged(devices);
      for (const d of devices) expect(placesOf(d)).toEqual({ written: 1, xray: 2 });
    });
  }
});

it('a parked place is sent as the place it stands for (T16060)', async () => {
  const a = await device('a');
  write(
    a,
    `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
     INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-one', 'T1000', -1000005, 'one', 'text', 'one', 'fp-one');`,
  );
  push(a);
  const sent = published.flatMap((s) => s.txns.flatMap((t) => t.ops)).find((o) => o.u === 'one');
  expect(sent?.a?.ordinal).toBe(5);
});

it('an own move keeps its turn behind an own write that still waits (T16060)', async () => {
  const [a, b] = [await device('a'), await device('b')];
  const add = (uid: string, ordinal: number): string =>
    `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, uid, birth_fp)
       VALUES ('ac-${uid}', 'T1000', ${ordinal}, '${uid}', 'text', '${uid}', 'fp-${uid}');`;
  const set = (uid: string, what: string): string =>
    `UPDATE tasks_task_acceptance_criteria SET ${what} WHERE uid = '${uid}';`;
  write(
    a,
    `INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T1000', 'list', 'epic', 'pending', 'medium');
     ${add('one', 1)} ${add('two', 2)}`,
  );
  for (const d of [a, b, a]) sync(d);
  // The insert of 'three' reaches b after the write that needs it, so that write waits.
  write(a, add('three', 3));
  push(a);
  const late = published.pop() as (typeof published)[number];
  write(a, set('three', "text = 'a'") + set('one', "text = 'a'"));
  push(a);
  // b's first write waits behind it on 'one'; the move of 'two' after it does not touch 'one'.
  write(b, set('one', "text = 'b'") + set('two', 'ordinal = 5'));
  b.db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(b.db, 'remint', null);
  b.db.exec(set('two', 'ordinal = 6'));
  finishCaptureFrame(b.db, frame);
  b.db.exec('COMMIT');
  const places = (d: Device) => listOf(d, 'T1000').map((r) => `${r.uid} ${r.ordinal}`);
  for (let round = 0; round < 3; round++) {
    push(b);
    pull(b, undefined, -1); // the move's echo comes in a later page than the waiting write
    expect(places(b), `sync ${round + 1}`).toEqual(['one 1', 'two 6']);
  }
  published.push(late);
  quiet([a, b]);
  for (const d of [a, b]) expect(places(d)).toEqual(['one 1', 'three 3', 'two 6']);
});

for (const [kind, source] of [
  ['text', null],
  ['evidence_bound', 'gate:tests'],
] as const) {
  it(`a deleted ${kind} criterion leaves the lost number while its delete waits (T16060)`, async () => {
    const [a, b, c] = [await device('a'), await device('b'), await device('c')];
    const task = (uid: string, id: string): string =>
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
       VALUES ('${id}', '${uid}', 'task', 'pending', 'medium', '${uid}', 'fp-${uid}');`;
    const criterion = (uid: string, owner: string, ordinal: number, id = `ac-${uid}`): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp)
       VALUES ('${id}', '${owner}', ${ordinal}, 'tests pass', '${kind}', ${source ? `'${source}-${owner === 'T1001' ? '' : uid}'` : 'NULL'}, '${uid}', 'fp-${uid}');`;
    const derived = buildAcRowId('T1001', source ? `${source}-` : 'tests pass');
    write(a, task('list', 'T1000'));
    for (const d of [a, b, c]) sync(d);
    write(b, task('later', 'T1001') + criterion('gone', 'T1001', 1, derived));
    push(b);
    pull(a);
    // The insert of 'late' reaches a last, so b's delete of 'gone' waits there.
    write(b, criterion('late', 'T1000', 1));
    push(b);
    const late = published.pop() as (typeof published)[number];
    write(
      b,
      `UPDATE tasks_task_acceptance_criteria SET text = 'x' WHERE uid = 'late';
     DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'gone';`,
    );
    push(b);
    // c gave the same number, with the same criterion, and keeps it.
    write(c, task('first', 'T1001') + criterion('kept', 'T1001', 1, derived));
    push(c);
    sync(b);
    push(b);
    pull(a);
    const kept = "SELECT id FROM tasks_task_acceptance_criteria WHERE uid = 'kept'";
    expect(all(a, kept)).toEqual([{ id: derived }]);
    published.push(late);
    quiet([a, b, c]);
    const rows = 'SELECT uid, id, task_id FROM tasks_task_acceptance_criteria ORDER BY uid';
    for (const d of [a, b, c]) {
      expect(all(d, rows)).toEqual([
        { uid: 'kept', id: derived, task_id: 'T1001' },
        { uid: 'late', id: 'ac-late', task_id: 'T1000' },
      ]);
    }
  });
}

it('a criterion renumbered twice and deleted in between leaves the middle number (T16060)', () => {
  const update = (t: string, u: string, was: string, id: string): LedgerOp =>
    LedgerOp.parse({ o: 'U', t, u, a: { id }, b: { id: was }, h: `0000000000001-000000-${IDS.a}` });
  const middle = buildAcRowId('T1002', 'tests pass');
  const first = [
    update('tasks_tasks', 'task', 'T1001', 'T1002'),
    update('tasks_task_acceptance_criteria', 'gone', buildAcRowId('T1001', 'tests pass'), middle),
  ];
  const second = [update('tasks_tasks', 'task', 'T1002', 'T1003')];
  expect(underLaterKeys(first, [first]).map((o) => o.a?.id)).toEqual(['T1002', middle]);
  expect(underLaterKeys(first, [first, second]).map((o) => o.a?.id)).toEqual(['T1003', 'gone']);
});
