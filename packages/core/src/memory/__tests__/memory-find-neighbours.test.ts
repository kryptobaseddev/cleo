/**
 * `cleo memory find` follows the links of its best hits by their weight, and a neighbour takes only
 * a place no match needs (T16896). Real project store in a temp dir, text search only.
 *
 * @task T16896
 */

import type { BrainCompactHit } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../brain-similarity.js', async (original) => ({
  ...(await original<typeof import('../brain-similarity.js')>()),
  searchesWithProvider: () => true,
  searchSimilarAfterWords: async () => ({ results: [] }),
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { memoryFind } from '../engine-compat.js';

let env: TestDbEnv;
beforeEach(async () => {
  env = await createTestDb();
});
afterEach(() => env.cleanup());

async function note(id: string, title: string): Promise<void> {
  const accessor = await getBrainAccessor(env.tempDir);
  await accessor.addObservation({
    id,
    type: 'discovery',
    title,
    narrative: title,
    sourceType: 'agent',
    qualityScore: 0.8,
    createdAt: '2026-12-01 00:00:00',
  });
  await accessor.addPageNode({ id: `observation:${id}`, nodeType: 'observation', label: title });
}

async function link(from: string, to: string, weight: number): Promise<void> {
  const accessor = await getBrainAccessor(env.tempDir);
  await accessor.addPageEdge({
    fromId: `observation:${from}`,
    toId: `observation:${to}`,
    edgeType: 'co_retrieved',
    weight,
  });
}

async function find(query: string): Promise<string[]> {
  const found = await memoryFind({ query, limit: 10 }, env.tempDir);
  if (!found.success) throw new Error(JSON.stringify(found.error));
  return (found.data as { results: BrainCompactHit[] }).results.map((hit) => hit.id);
}

describe('memory find follows links by their weight (T16896)', () => {
  it('lists the strongest neighbour first, and none over a link that was dropped', async () => {
    await note('O-hit', 'ledger rotation needs a lock');
    for (const [id, weight] of [
      ['O-weak', 0.1],
      ['O-dropped', 0],
      ['O-strong', 0.9],
      ['O-middle', 0.4],
    ] as const) {
      await note(id, `something else ${weight}`);
      await link('O-hit', id, weight);
    }
    expect(await find('ledger rotation')).toEqual(['O-hit', 'O-strong', 'O-middle', 'O-weak']);
  });

  it('puts every match before every neighbour, and takes five from one hit', async () => {
    const hits = ['O-hit1', 'O-hit2', 'O-hit3', 'O-hit4'];
    for (const id of hits) await note(id, 'ledger rotation needs a lock');
    for (let i = 1; i <= 8; i++) {
      await note(`O-near${i}`, `something else ${i}`);
      for (const hit of hits) await link(hit, `O-near${i}`, i / 10);
    }
    const found = await find('ledger rotation');
    expect(found.slice(0, 4).sort()).toEqual(hits);
    expect(found.slice(4, 9)).toEqual(['O-near8', 'O-near7', 'O-near6', 'O-near5', 'O-near4']);
  });

  it('a link to a match does not lift it above a better one', async () => {
    await note('O-best', 'ledger rotation');
    await note('O-long', `ledger ${'and many other words '.repeat(20)} rotation`);
    const before = await find('ledger rotation');
    await link(before[0]!, before[1]!, 1);
    expect(await find('ledger rotation')).toEqual(before);
  });
});
