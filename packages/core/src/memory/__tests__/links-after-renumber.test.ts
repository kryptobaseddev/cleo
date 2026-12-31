/**
 * Memory links after two devices gave one decision number to two decisions
 * (T16478). One decision gets a new number, and the links of it keep the old one.
 * Trace, related and context must not show such a link as one of the other decision.
 *
 * @task T16478
 */

import { describe, expect, it } from 'vitest';
import { drainWarnings } from '../../output.js';
import {
  all,
  type Device,
  device,
  push,
  quiet,
  sync,
  write,
} from '../../store/sync/apply/__tests__/display-key-fixture.js';
import { memoryGraphRelated, memoryGraphTrace } from '../engine-compat.js';
import { contextBrainNode, relatedBrainNodes, traceBrainGraph } from '../graph-queries.js';

/** Two of one number and one second have one uid too, which takes another way through the sync. */
const decision = (text: string, id = 'D001', second = 0): string =>
  `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
     VALUES ('${id}', 'technical', '${text}', 'why', 'high', '2026-09-01 09:00:0${second}')`;
const link = (id: string, taskId: string): string =>
  `INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
     VALUES ('decision', '${id}', '${taskId}', 'applies_to', '2026-09-01 09:00:05')`;

/** The decisions each reader shows at a task, by their text. */
async function shown(d: Device, taskId: string): Promise<string[]> {
  const at = `task:${taskId}`;
  const related = (await relatedBrainNodes(d.root, at)).map((r) => r.node.label).sort();
  const traced = (await traceBrainGraph(d.root, at, 1)).slice(1).map((n) => n.label);
  const context = (await contextBrainNode(d.root, at))?.neighbors.map((n) => n.node.label) ?? [];
  expect(traced.sort()).toEqual(related);
  expect(context.sort()).toEqual(related);
  return related;
}

/** Two devices share the tasks T1 to T4, and each makes its own decision D001. */
async function twoOfOneNumber(second = 0) {
  const [a, b] = [await device('a'), await device('b')];
  write(
    a,
    ['T1', 'T2', 'T3', 'T4']
      .map(
        (id) =>
          `INSERT INTO tasks_tasks (id, title, type, status, priority, created_at)
             VALUES ('${id}', '${id}', 'task', 'pending', 'medium', '2026-09-01T09:00:00.000Z');`,
      )
      .join(''),
  );
  for (const d of [a, b, a]) sync(d);
  write(a, decision('of a'));
  write(b, decision('of b', 'D001', second));
  const fp = (d: Device) => String(all(d, 'SELECT birth_fp AS fp FROM brain_decisions')[0]?.fp);
  const [keeps, moves] = fp(a) < fp(b) ? [a, b] : [b, a];
  const text = (d: Device) => String(all(d, 'SELECT decision AS v FROM brain_decisions')[0]?.v);
  return { keeps, moves, kept: text(keeps), moved: text(moves) };
}

describe('a link to a decision number that two devices gave out (T16478)', () => {
  it.each([
    'keeps',
    'moves',
  ])('is shown for the right decision or not at all, %s syncs first', async (first) => {
    const { keeps, moves, kept, moved } = await twoOfOneNumber();
    write(keeps, link('D001', 'T1'));
    write(moves, link('D001', 'T2'));
    expect(await shown(moves, 'T2')).toEqual([moved]);
    // The other link can arrive while its decision still waits for a number.
    push(moves);
    sync(keeps);
    expect(await shown(keeps, 'T1')).toEqual([kept]);
    expect(await shown(keeps, 'T2')).toEqual([]);

    const order = first === 'keeps' ? [keeps, moves] : [moves, keeps];
    quiet(order);
    for (const d of order) {
      expect(all(d, 'SELECT id, decision AS v FROM brain_decisions ORDER BY id')).toEqual([
        { id: 'D001', v: kept },
        { id: 'D002', v: moved },
      ]);
      expect(await shown(d, 'T1')).toEqual([kept]);
      expect(await shown(d, 'T2')).toEqual([]);
    }

    // What either device links from now on is shown on both, under either number.
    write(moves, link('D001', 'T3'));
    write(keeps, link('D002', 'T4'));
    quiet(order);
    for (const d of order) {
      expect(await shown(d, 'T3')).toEqual([kept]);
      expect(await shown(d, 'T4')).toEqual([moved]);
    }
  });

  it('is not shown when a third device wrote it, which may have meant either', async () => {
    const { keeps, moves, moved } = await twoOfOneNumber();
    const third = await device('c');
    push(moves);
    sync(third);
    // The other two meet. The third is offline, and its D001 is still the other decision.
    quiet([keeps, moves]);
    write(third, link('D001', 'T3'));
    expect(await shown(third, 'T3')).toEqual([moved]);
    quiet([keeps, moves, third]);
    for (const d of [keeps, moves, third]) expect(await shown(d, 'T3')).toEqual([]);
  });

  it('is not shown while the new number waits, because a decision here has it too', async () => {
    const { keeps, moves, kept, moved } = await twoOfOneNumber(1);
    // The other decision arrives and waits, since its number D001 is taken here.
    push(moves);
    sync(keeps);
    sync(moves);
    // One device gave its decision the number D002 and links that. The other one made
    // a D002 of its own meanwhile, so the new number has to wait there. The link does not.
    write(moves, link('D002', 'T2'));
    expect(await shown(moves, 'T2')).toEqual([moved]);
    write(keeps, decision('own 0', 'D002'));
    // That one keeps the number: its fingerprint is the smaller one.
    const fpAt = (d: Device) =>
      String(all(d, "SELECT birth_fp AS fp FROM brain_decisions WHERE id = 'D002'")[0]?.fp);
    expect(fpAt(keeps) < fpAt(moves)).toBe(true);
    write(keeps, link('D002', 'T3'));
    push(moves);
    sync(keeps);
    expect(all(keeps, 'SELECT memory_id FROM brain_memory_links ORDER BY task_id')).toEqual([
      { memory_id: 'D002' },
      { memory_id: 'D002' },
    ]);
    expect(await shown(keeps, 'T2')).toEqual([]);
    expect(await shown(keeps, 'T3')).toEqual(['own 0']);

    // The answer says that a link is left out.
    drainWarnings();
    for (const ask of [memoryGraphRelated, memoryGraphTrace]) {
      await ask({ nodeId: 'task:T2' }, keeps.root);
      expect(drainWarnings()).toMatchObject([
        { code: 'W_MEMORY_LINKS_UNCLEAR', context: { nodeId: 'task:T2', count: 1 } },
      ]);
      await ask({ nodeId: 'task:T3' }, keeps.root);
      expect(drainWarnings()).toBeUndefined();
    }
    // A stored edge of the same type shows the pair, so nothing is left out then.
    keeps.db.exec(`SAVEPOINT edge;
      INSERT INTO brain_page_nodes (id, node_type, label) VALUES ('task:T2', 'task', 'T2');
      INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight, provenance)
        VALUES ('decision:D002', 'task:T2', 'applies_to', 1, 'manual')`);
    expect(await shown(keeps, 'T2')).toEqual(['own 0']);
    await memoryGraphRelated({ nodeId: 'task:T2' }, keeps.root);
    expect(drainWarnings()).toBeUndefined();
    keeps.db.exec('ROLLBACK TO edge; RELEASE edge');

    quiet([keeps, moves]);
    for (const d of [keeps, moves]) {
      expect([[], [moved]]).toContainEqual(await shown(d, 'T2'));
      expect([[], ['own 0']]).toContainEqual(await shown(d, 'T3'));
      expect(await shown(d, 'T1')).toEqual([]);
    }
    expect(kept).not.toBe(moved);
  });

  it('is not shown while the decision here waits to give the number up', async () => {
    const { keeps, moves, moved } = await twoOfOneNumber(1);
    const third = await device('c');
    push(moves);
    sync(third);
    // Its device meets the other decision, gives its own the number D002, and then links
    // D001, which is the other one now. The third device has a D002, so all that waits there.
    push(keeps);
    sync(moves);
    write(moves, link('D001', 'T3'));
    write(third, decision('own 0', 'D002'));
    push(moves);
    sync(third);
    expect(all(third, "SELECT decision AS v FROM brain_decisions WHERE id = 'D001'")).toEqual([
      { v: moved },
    ]);
    expect(await shown(third, 'T3')).toEqual([]);
  });
});
