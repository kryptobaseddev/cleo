/**
 * Two devices that derive the same page node, or give out one number in the
 * same second, settle (T16251).
 *
 * @task T16251
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getDualScopeNativeDb, openDualScopeDbAtPath } from '../../../dual-scope-db.js';
import { applyStagedTxns } from '../applier.js';
import {
  addChild,
  all,
  converged,
  type Device,
  device,
  dir,
  newStream,
  published,
  push,
  quiet,
  STREAM,
  settled,
  shared,
  stage,
  state,
  sync,
  write,
} from './display-key-fixture.js';

const ORDERS = [
  [0, 1, 2],
  [2, 1, 0],
  [1, 2, 0],
  [0, 2, 1],
  [1, 0, 2],
  [2, 0, 1],
] as const;

/** The node as a device derives it: raw SQL, so its uid is made from id and second. */
const node = (id: string, label: string, second: number): string =>
  `INSERT INTO brain_page_nodes (id, node_type, label, created_at, updated_at, last_activity_at)
     VALUES ('${id}', '${id.split(':')[0]}', '${label}', '2026-12-28 10:00:0${second}', '2026-12-28 10:00:0${second}', '2026-12-28 10:00:0${second}')`;
const nodes = (d: Device) =>
  all(
    d,
    'SELECT id, uid, birth_fp, label, quality_score, metadata_json, unixepoch(created_at) AS born FROM brain_page_nodes ORDER BY id',
  );

/** Every device holds the same nodes, one of each id, and nothing waits. */
function oneNode(devices: readonly Device[], id: string): void {
  converged(devices);
  const [first] = devices as [Device];
  expect(nodes(first).filter((n) => n.id === id)).toHaveLength(1);
  for (const d of devices) expect(nodes(d)).toEqual(nodes(first));
}

describe('devices that derive the same page node (T16251)', () => {
  for (const id of ['task:T900', 'session:ses_1', 'observation:O-1']) {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      it(`${id}: two devices, order ${order.join('-')}`, async () => {
        const devices = [await device('a'), await device('b')];
        if (id.startsWith('task:')) {
          write(
            devices[0] as Device,
            "INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T900', 'one task', 'epic', 'pending', 'medium')",
          );
          for (const d of [...devices, ...devices]) sync(d);
        }
        for (const [i, d] of devices.entries()) write(d, node(id, `from ${i}`, i));
        quiet(order.map((i) => devices[i] as Device));
        oneNode(devices, id);
        // What each writes to it later reaches the other.
        for (const [i, score] of [0.1, 0.9].entries()) {
          write(
            devices[i] as Device,
            `UPDATE brain_page_nodes SET quality_score = ${score} WHERE id = '${id}'`,
          );
          quiet(devices);
          oneNode(devices, id);
          expect(nodes(devices[0] as Device).find((n) => n.id === id)?.quality_score).toBe(score);
        }
      });
    }
  }

  it('three devices, in every publish order, with a write before the first sync', async () => {
    for (const [run, order] of ORDERS.entries()) {
      newStream();
      const devices: Device[] = [];
      for (const name of ['a', 'b', 'c'] as const) devices.push(await device(name, name + run));
      for (const [i, d] of devices.entries()) {
        write(d, node(`session:${run}`, `from ${i}`, i));
        write(d, `UPDATE brain_page_nodes SET metadata_json = '{"by":${i}}'`);
      }
      quiet(order.map((i) => devices[i] as Device));
      oneNode(devices, `session:${run}`);
    }
  });

  it('a delete on one device meets the node the other one derives', async () => {
    // The same nodes on both; the text of a deleted twin may stay on one device
    // until the node is derived again.
    const ids = (d: Device) => nodes(d).map((n) => [n.id, n.uid, n.birth_fp]);
    let run = 0;
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      for (const deleter of [0, 1]) {
        newStream();
        const devices: Device[] = [];
        for (const name of ['a', 'b'] as const) devices.push(await device(name, name + run));
        run += 1;
        const own = devices[deleter] as Device;
        for (const [i, d] of devices.entries()) write(d, node('session:x', `from ${i}`, i));
        write(own, "DELETE FROM brain_page_nodes WHERE id = 'session:x'");
        quiet(order.map((i) => devices[i] as Device));
        converged(devices);
        expect(ids(devices[1] as Device)).toEqual(ids(devices[0] as Device));
        for (const [i, d] of devices.entries()) write(d, node('session:y', `from ${i}`, i));
        push(own);
        write(own, "DELETE FROM brain_page_nodes WHERE id = 'session:y'");
        quiet(order.map((i) => devices[i] as Device));
        converged(devices);
        expect(ids(devices[1] as Device)).toEqual(ids(devices[0] as Device));
      }
    }
  });

  it('a delete and a later new node under the id reach both devices', async () => {
    const devices = [await device('a'), await device('b')] as [Device, Device];
    for (const [i, d] of devices.entries()) write(d, node('session:x', `from ${i}`, i));
    quiet(devices);
    write(devices[1], "DELETE FROM brain_page_nodes WHERE id = 'session:x'");
    quiet(devices);
    for (const d of devices) expect(nodes(d)).toEqual([]);
    write(devices[0], node('session:x', 'again', 5));
    quiet(devices);
    oneNode(devices, 'session:x');
  });
});

it('a copy that captures but never seals still takes every change (T16452)', async () => {
  const uids = new Set<unknown>();
  let stuck = 0;
  for (const [run, names] of (
    [
      ['a', 'b'],
      ['b', 'a'],
    ] as const
  ).entries()) {
    newStream();
    const [holder, other] = [
      await device(names[0], names[0] + run),
      await device(names[1], names[1] + run),
    ];
    for (const [d, name] of [
      [holder, names[0]],
      [other, names[1]],
    ] as const) {
      write(d, node('session:x', `from ${name}`, name === 'a' ? 0 : 1));
    }
    sync(holder);
    push(other);
    // As the merged state of a reconcile is opened: a copy of a store, bound to no replica.
    for (const [i, seal] of [undefined, () => {}].entries()) {
      const root = join(dir, `copy-${run}-${i}`);
      mkdirSync(root);
      const path = join(root, 'cleo.db');
      holder.db.exec(`VACUUM INTO '${path}'`);
      const handle = await openDualScopeDbAtPath('project', path, undefined, {
        dedicated: true,
        syncMode: 'off',
      });
      const db = getDualScopeNativeDb(handle);
      const copy: Device = { db, id: randomUUID(), root, sent: new Set(), cursor: 1 };
      stage(copy);
      const out = applyStagedTxns(db, {
        scope: 'project',
        stream: STREAM,
        replica: copy.id,
        seal,
      });
      if (seal) stuck += out.deferred;
      else {
        expect(out.deferred).toBe(0);
        oneNode([copy], 'session:x');
        uids.add(nodes(copy)[0]?.uid);
      }
      handle.close();
    }
  }
  expect(uids.size, 'either way the same node stays').toBe(1);
  expect(stuck, 'the clash does leave a capture nothing seals').toBeGreaterThan(0);
});

describe('one number given out twice in the same second (T16251)', () => {
  /** Both create it at the same instant. */
  const sameSecond = async (devices: readonly Device[]): Promise<string[]> => {
    const now = Date.now();
    const fps: string[] = [];
    for (const [i, d] of devices.entries()) fps.push(await addChild(d, `task ${i}`, 'T002', now));
    return fps;
  };

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`two devices, order ${order.join('-')}`, async () => {
      const devices = await shared('a', 'b');
      const fps = await sameSecond(devices);
      quiet(order.map((i) => devices[i] as Device));
      settled(
        devices,
        ['task 0', 'task 1'],
        (fps[0] as string) < (fps[1] as string) ? 'task 0' : 'task 1',
      );
      for (const d of devices) expect(nodes(d)).toEqual(nodes(devices[0] as Device));
    });
  }

  for (const [table, column, kind, id, extra, values] of [
    [
      'brain_decisions',
      'decision',
      'decision',
      'D001',
      'type, rationale, confidence',
      "'technical', 'why', 'high'",
    ],
    ['brain_sticky_notes', 'content', 'sticky', 'SN-001', 'status', "'active'"],
  ] as const) {
    it(`${table}: three devices, in every publish order`, async () => {
      for (const [run, order] of ORDERS.entries()) {
        newStream();
        const devices: Device[] = [];
        for (const name of ['a', 'b', 'c'] as const) devices.push(await device(name, name + run));
        for (const [i, d] of devices.entries()) {
          write(
            d,
            `INSERT INTO ${table} (id, ${column}, ${extra}, created_at)
               VALUES ('${id}', 'text ${i}', ${values}, '2026-12-28 10:00:00');
             ${node(`${kind}:${id}`, `text ${i}`, 0)}`,
          );
        }
        quiet(order.map((i) => devices[i] as Device));
        converged(devices);
        const rows = (d: Device) =>
          all(d, `SELECT uid, id, ${column} AS text FROM ${table} ORDER BY uid`);
        for (const d of devices) {
          expect(rows(d)).toEqual(rows(devices[0] as Device));
          expect(nodes(d)).toEqual(nodes(devices[0] as Device));
        }
        const got = rows(devices[0] as Device);
        expect(got.map((r) => r.text).sort()).toEqual(['text 0', 'text 1', 'text 2']);
        expect(new Set(got.map((r) => r.id)).size).toBe(3);
        // A decision's node is renamed with it, so each keeps its own.
        if (kind === 'decision') {
          expect(
            nodes(devices[0] as Device)
              .map((n) => [n.id, n.label])
              .sort(),
          ).toEqual(got.map((r) => [`decision:${r.id}`, r.text]).sort());
        }
      }
    });
  }

  for (const order of ORDERS) {
    it(`three devices, order ${order.join('-')}`, async () => {
      const devices = await shared('a', 'b', 'c');
      await sameSecond(devices);
      quiet(order.map((i) => devices[i] as Device));
      converged(devices);
      for (const d of devices) {
        expect(state(d).tasks.map((t) => t.title)).toEqual(['task 0', 'task 1', 'task 2']);
        expect(nodes(d)).toEqual(nodes(devices[0] as Device));
      }
    });
  }
});

it('a re-key that moves nothing, as an older release could send, does not wait (T16251)', async () => {
  const [a, b] = [await device('a'), await device('b')];
  write(a, node('session:x', 'x', 0));
  push(a);
  const txn = published.at(-1)?.txns.at(-1);
  const op = txn?.ops[0];
  if (!txn || !op) throw new Error('nothing was published');
  const uid = 'a-row-b-never-saw';
  txn.ops = [{ o: 'K', t: op.t, u: uid, nu: uid, h: op.h, bfp: 'fp-x', obfp: 'fp-x' }];
  sync(b);
  converged([b]);
});

describe('decisions of one second whose nodes are born in different ones (T16251)', () => {
  const pair = [
    [0, 1],
    [1, 0],
  ] as const;
  for (const orders of [pair, ORDERS]) {
    for (const split of [false, true]) {
      for (const order of orders) {
        for (const born of [
          [0, 1, 2],
          [2, 1, 0],
        ] as const) {
          const how = split ? 'node written after' : 'in one write';
          it(`${how}, order ${order.join('-')}, born ${born.join('-')}`, async () => {
            const devices: Device[] = [];
            for (const name of (['a', 'b', 'c'] as const).slice(0, order.length)) {
              devices.push(await device(name));
            }
            for (const [i, d] of devices.entries()) {
              const both = [
                `INSERT INTO brain_decisions (id, decision, type, rationale, confidence, created_at)
                   VALUES ('D001', 'text ${i}', 'technical', 'why', 'high', '2026-12-28 10:00:00')`,
                node('decision:D001', `text ${i}`, born[i] as number),
              ];
              for (const sql of split ? both : [both.join(';')]) write(d, sql);
            }
            quiet(order.map((i) => devices[i] as Device));
            converged(devices);
            for (const d of devices) {
              const rows = all(d, 'SELECT id, decision AS text FROM brain_decisions ORDER BY id');
              expect(rows.map((r) => r.text).sort()).toEqual(devices.map((_, i) => `text ${i}`));
              expect(nodes(d).map((n) => [n.id, n.label])).toEqual(
                rows.map((r) => [`decision:${r.id}`, r.text]),
              );
            }
          });
        }
      }
    }
  }
});
