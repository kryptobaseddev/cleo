/**
 * Memory links after two devices gave one decision number to two decisions
 * (T16478). One decision gets a new number, and the links of it keep the old one.
 * Trace, related and context must not show such a link as one of the other decision.
 *
 * @task T16478
 */

import { describe, expect, it } from 'vitest';
import {
  all,
  type Device,
  device,
  push,
  quiet,
  sync,
  write,
} from '../../store/sync/apply/__tests__/display-key-fixture.js';
import { contextBrainNode, relatedBrainNodes, traceBrainGraph } from '../graph-queries.js';

const decision = (text: string): string =>
  `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
     VALUES ('D001', 'technical', '${text}', 'why', 'high', '2026-09-01 09:00:00')`;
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
async function twoOfOneNumber() {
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
  write(b, decision('of b'));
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
});
