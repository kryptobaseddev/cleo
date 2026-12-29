/**
 * Two or three devices each create a task before they sync, and the counter
 * gives every one the same T number (T16060). All of them must end with the
 * same tasks under different numbers, nothing held, whichever birth
 * fingerprint is greater and whoever publishes first.
 *
 * @task T16060
 */

import { describe, expect, it } from 'vitest';
import { allocateNextTaskId } from '../../../../sequence/index.js';
import { addTask } from '../../../../tasks/add.js';
import { reqAdd } from '../../../../tasks/req.js';
import { listConflicts } from '../../conflicts.js';
import { listHeldOps, renumberedTask } from '../../held.js';
import { numberReport, numberReportLines } from '../../number-collisions.js';
import {
  addChild,
  all,
  converged,
  type Device,
  device,
  IDS,
  newStream,
  published,
  push,
  quiet,
  STREAM,
  settled,
  shared,
  state,
  sync,
  write,
} from './display-key-fixture.js';

describe('devices that allocated the same T number offline (T16060)', () => {
  for (const first of ['winner', 'loser'] as const) {
    it(`two devices, the ${first} publishes first: both keep both tasks`, async () => {
      const [a, b] = (await shared('a', 'b')) as [Device, Device];
      const fa = await addChild(a, 'alpha');
      const fb = await addChild(b, 'beta');
      const [win, lose] = fa < fb ? [a, b] : [b, a];
      const order = first === 'winner' ? [win, lose] : [lose, win];
      for (let round = 0; round < 4; round++) for (const d of order) sync(d);
      settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
      // A repeated sync changes nothing and publishes nothing.
      const before = state(a);
      const segments = published.length;
      for (const d of order) sync(d);
      expect(published.length).toBe(segments);
      expect(state(a)).toEqual(before);
      settled([a, b], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
    });
  }

  for (const order of [
    [0, 1, 2],
    [2, 1, 0],
    [1, 2, 0],
  ]) {
    it(`three devices, syncing in order ${order.join('-')}: all keep all three tasks`, async () => {
      const devices = await shared('a', 'b', 'c');
      const titles = ['alpha', 'beta', 'gamma'];
      const fps: string[] = [];
      for (const [i, d] of devices.entries()) fps.push(await addChild(d, titles[i] as string));
      const winner = titles[fps.indexOf([...fps].sort()[0] as string)] as string;
      quiet(order.map((i) => devices[i] as Device));
      settled(devices, titles, winner);
      const segments = published.length;
      for (const d of devices) sync(d);
      expect(published.length).toBe(segments);
      settled(devices, titles, winner);
    });
  }

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`children with different numbers take the same place, order ${order.join('-')}: both stay`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      await addChild(devices[0], 'alpha');
      expect(await allocateNextTaskId(devices[1].root)).toBe('T002');
      await addChild(devices[1], 'beta', 'T003');
      for (let round = 0; round < 4; round++) for (const i of order) sync(devices[i] as Device);
      settled(devices, ['alpha', 'beta'], 'alpha');
      const segments = published.length;
      for (const d of devices) sync(d);
      expect(published.length).toBe(segments);
    });

    it(`a lost number and a lost place together, order ${order.join('-')}: all tasks stay`, async () => {
      const devices = (await shared('a', 'b')) as [Device, Device];
      const [a, b] = devices;
      const top = await addTask(
        {
          title: 'top',
          description: 'A task of its own under no parent',
          type: 'epic',
          skipContainmentInvariant: true,
        },
        a.root,
      );
      expect(top.task.id).toBe('T002');
      await addChild(a, 'gamma', 'T003');
      await addChild(b, 'beta');
      for (let round = 0; round < 6; round++) for (const i of order) sync(devices[i] as Device);
      converged(devices);
      for (const d of devices) {
        const got = state(d);
        expect(got.tasks.map((t) => [t.title, t.parent_id])).toEqual([
          ['beta', 'T001'],
          ['gamma', 'T001'],
          ['top', null],
        ]);
        expect(new Set(got.tasks.map((t) => t.id)).size).toBe(3);
        expect(got.places.map((p) => p.title)).toEqual(['beta', 'gamma']);
        expect(got.places.map((p) => p.ordinal).sort()).toEqual([1, 2]);
      }
    });
  }

  it('a store that got a new replica id still renumbers the task it published before', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    push(lose);
    push(win);
    const heir: Device = { ...lose, id: IDS.c };
    for (const d of [win, lose]) {
      d.db
        .prepare(
          `INSERT INTO _sync_retired (stream, replica_id, successor, last_replica_seq, txn, hlc, confirmed_at)
             VALUES (?, ?, ?, 1, ?, ?, '2026-12-28T00:00:00.000Z')`,
        )
        .run(STREAM, lose.id, heir.id, `${heir.id}:retire`, `0000000000001-000000-${heir.id}`);
    }
    for (let round = 0; round < 4; round++) for (const d of [win, heir]) sync(d);
    settled([win, heir], ['alpha', 'beta'], win === a ? 'alpha' : 'beta');
  });

  it('a later write to a shared row wins although an earlier one of that device waited', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose] = fa < fb ? [a, b] : [b, a];
    // The first write waits with an insert whose number is taken; the second does not.
    write(
      lose,
      `INSERT INTO tasks_tasks (id, title, type, status, priority, parent_id) VALUES ('T003', 'delta', 'task', 'pending', 'medium', 'T001');
       UPDATE tasks_tasks SET status = 'active', priority = 'high' WHERE id = 'T001'`,
    );
    write(lose, "UPDATE tasks_tasks SET status = 'blocked', priority = 'low' WHERE id = 'T001'");
    await addChild(win, 'gamma', 'T003');
    // Two renumbered tasks can take the same new number once more: a fifth round settles it.
    for (let round = 0; round < 6; round++) for (const d of [lose, win]) sync(d);
    for (const d of [a, b]) {
      expect(all(d, "SELECT status, priority FROM tasks_tasks WHERE id = 'T001'")).toEqual([
        { status: 'blocked', priority: 'low' },
      ]);
      expect(state(d).tasks.map((t) => t.title)).toEqual(['alpha', 'beta', 'delta', 'gamma']);
    }
    converged([a, b]);
  });

  it('what is written to the task before the first sync follows it to its new number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    await addChild(lose, 'gamma', 'T003');
    write(
      lose,
      `INSERT INTO tasks_task_relations (task_id, related_to, relation_type) VALUES ('T003', 'T002', 'related');
       INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('task:T003', 'task:T002', 'relates');
       UPDATE tasks_tasks SET notes_json = '["a note"]' WHERE id = 'T002'`,
    );
    for (let round = 0; round < 4; round++) for (const d of [win, lose]) sync(d);
    settled([a, b], ['alpha', 'beta', 'gamma'], title === 'beta' ? 'alpha' : 'beta');
    for (const d of [a, b]) {
      expect(
        all(
          d,
          `SELECT t.title, t.notes_json AS notes FROM tasks_task_relations r
             JOIN tasks_tasks t ON t.id = r.related_to WHERE r.task_id = 'T003'`,
        ),
      ).toEqual([{ title, notes: '["a note"]' }]);
      expect(
        all(
          d,
          `SELECT t.title FROM brain_page_edges e JOIN tasks_tasks t ON e.to_id = 'task:' || t.id
            WHERE e.from_id = 'task:T003' AND e.edge_type = 'relates'`,
        ),
      ).toEqual([{ title }]);
    }
  });

  it('names the new number: in the sync report on both devices, and for the old number', async () => {
    const [a, b] = (await shared('a', 'b')) as [Device, Device];
    const fa = await addChild(a, 'alpha');
    const fb = await addChild(b, 'beta');
    const [win, lose, title] = fa < fb ? [a, b, 'beta'] : [b, a, 'alpha'];
    push(lose);
    // A third device that has the losing task first names the same device.
    const third = await device('c');
    sync(third);
    push(win);
    expect(sync(third).numbers?.waiting).toEqual([
      expect.objectContaining({ id: 'T002', own: false, device: `dev-${lose.id.slice(4, 8)}` }),
    ]);
    // The winner's device has the other task waiting, and says which.
    expect(sync(win).numbers?.waiting).toEqual([
      expect.objectContaining({
        id: 'T002',
        title,
        own: false,
        device: `dev-${lose.id.slice(4, 8)}`,
      }),
    ]);
    const waits = numberReportLines(numberReport(win.db, '1970-01-01')).join();
    expect(waits).toContain(
      `Device dev-${lose.id.slice(4, 8)} must give its T002 a new number: update CLEO`,
    );
    const given = sync(lose).numbers;
    const moved = all(lose, `SELECT id FROM tasks_tasks WHERE title = '${title}'`)[0]?.id as string;
    expect(given).toEqual({ renumbered: [{ from: 'T002', to: moved, title }], waiting: [] });
    expect(numberReportLines(given as NonNullable<typeof given>)).toEqual([
      `T002 "${title}" is now ${moved}: two devices had both used T002.`,
    ]);
    push(lose);
    expect(sync(win).numbers).toEqual(given);
    expect(sync(win).numbers, 'a later sync repeats it').toBeUndefined();
    for (const d of [win, lose]) expect(await renumberedTask('T002', d.root)).toBe(moved);
  });

  for (const [table, column, insert] of [
    [
      'brain_decisions',
      'decision',
      (text: string, i: number) =>
        `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
           VALUES ('D001', 'technical', '${text}', 'why', 'high', '2026-09-01 09:00:0${i}');
         INSERT INTO brain_page_edges (from_id, to_id, edge_type) VALUES ('decision:D001', 'doc:${text}', 'cites')`,
    ],
    [
      'brain_sticky_notes',
      'content',
      (text: string, i: number) =>
        `INSERT INTO brain_sticky_notes (id, content, created_at)
           VALUES ('SN-001', '${text}', '2026-09-01 09:00:0${i}')`,
    ],
  ] as const) {
    it(`${table}: three devices keep all three rows, in every publish order`, async () => {
      for (const order of [
        [0, 1, 2],
        [2, 1, 0],
      ]) {
        newStream();
        const devices: Device[] = [];
        for (const name of ['a', 'b', 'c'] as const) {
          devices.push(await device(name, `${name}${order[0]}`));
        }
        for (const [i, d] of devices.entries()) write(d, insert(`row ${i}`, i));
        for (let round = 0; round < 5; round++) for (const i of order) sync(devices[i] as Device);
        const rowsOf = (d: Device) =>
          all(d, `SELECT uid, id, ${column} AS text FROM ${table} ORDER BY ${column}`);
        for (const d of devices) {
          expect(rowsOf(d)).toEqual(rowsOf(devices[0] as Device));
          expect(rowsOf(d).map((r) => r.text)).toEqual(['row 0', 'row 1', 'row 2']);
          expect(new Set(rowsOf(d).map((r) => r.id)).size).toBe(3);
          if (table === 'brain_decisions') {
            expect(
              all(
                d,
                `SELECT r.decision AS text, e.to_id AS cites FROM brain_page_edges e
                   JOIN brain_decisions r ON e.from_id = 'decision:' || r.id ORDER BY r.decision`,
              ),
              'an edge names another decision',
            ).toEqual([0, 1, 2].map((i) => ({ text: `row ${i}`, cites: `doc:row ${i}` })));
          }
          expect(listHeldOps(d.db)).toEqual([]);
          expect(listConflicts(d.db, { open: true })).toEqual([]);
        }
      }
    });
  }
});

it('the acceptance text names every criterion after a sync, and req add keeps them (T16188)', async () => {
  const [a, b] = (await shared('a', 'b')) as [Device, Device];
  await addChild(a, 'alpha');
  await addChild(b, 'beta');
  quiet([a, b]);
  const text = (d: Device): unknown[] =>
    JSON.parse(
      String(all(d, "SELECT acceptance_json AS t FROM tasks_tasks WHERE id = 'T001'")[0]?.t),
    );
  const rows = (d: Device): unknown[] =>
    all(
      d,
      "SELECT text FROM tasks_task_acceptance_criteria WHERE task_id = 'T001' ORDER BY ordinal",
    ).map((r) => r.text);
  for (const d of [a, b]) {
    expect(rows(d)).toHaveLength(2);
    expect(text(d)).toEqual(rows(d));
  }
  const gate = {
    kind: 'manual',
    prompt: 'Look at it',
    description: 'looked at',
    req: 'LOOK-1',
  } as const;
  await reqAdd(a.root, 'T001', gate);
  quiet([a, b]);
  for (const d of [a, b]) {
    expect(rows(d)).toHaveLength(3);
    expect(text(d)).toEqual([...rows(d).slice(0, 2), gate]);
  }
  expect(state(a).places).toHaveLength(2);
});
