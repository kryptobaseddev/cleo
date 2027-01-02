/**
 * `memory find` with further wordings of one question (T16940): one list, the question's best hits
 * in front, and every filter as for the question. Real project store in a temp dir.
 *
 * @task T16940
 */

import type { BrainCompactHit, SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../brain-similarity.js', async (original) => ({
  ...(await original<typeof import('../brain-similarity.js')>()),
  searchesWithProvider: () => true,
  searchSimilarAfterWords: async () => ({ results: [] }),
  searchSimilarOnDemand: async () => ({ status: 'no-vectors', results: [] }),
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { getBrainNativeDb } from '../../store/memory-sqlite.js';
import { memoryFind } from '../engine-compat.js';
import { joinWordings, otherWordings } from '../find-wordings.js';

let env: TestDbEnv;
beforeEach(async () => {
  env = await createTestDb();
});
afterEach(() => env.cleanup());

async function note(id: string, title: string, over = {}): Promise<void> {
  await (await getBrainAccessor(env.tempDir)).addObservation({
    id,
    type: 'discovery',
    title,
    narrative: title,
    sourceType: 'agent',
    qualityScore: 0.8,
    createdAt: '2026-12-01 00:00:00',
    ...over,
  });
}
type Params = Partial<Parameters<typeof memoryFind>[0]>;
async function find(query: string, params: Params = {}): Promise<SearchBrainCompactResult> {
  const found = await memoryFind({ query, includePartial: true, ...params }, env.tempDir);
  if (!found.success) throw new Error(JSON.stringify(found.error));
  return found.data as SearchBrainCompactResult;
}
const ids = (found: SearchBrainCompactResult): string[] => found.results.map((hit) => hit.id);

const QUESTION = 'parcels per border paper';
const WORDING = 'customs manifest limit';

describe('memory find with further wordings (T16940)', () => {
  it('gives one list without doubles and names the wording of a hit the question missed', async () => {
    await note('O-asked', 'parcels per border paper are counted nightly');
    await note('O-other', 'customs manifest limit is 350');
    await note('O-both', 'parcels per border paper: see the customs manifest limit');
    expect(ids(await find(QUESTION))).not.toContain('O-other');

    const found = await find(QUESTION, { also: [WORDING, 'manifest limit'] });
    expect(ids(found).sort()).toEqual(['O-asked', 'O-both', 'O-other']);
    const by = Object.fromEntries(found.results.map((hit) => [hit.id, hit.foundBy]));
    expect(by).toEqual({ 'O-asked': undefined, 'O-both': undefined, 'O-other': WORDING });
    const compact = await find(QUESTION, { also: [WORDING], compact: true });
    expect(compact.results.find((hit) => hit.id === 'O-other')?.foundBy).toBe(WORDING);
  });

  it('keeps the first three hits of the question whatever the other wordings are', async () => {
    for (let i = 0; i < 6; i++) await note(`O-asked${i}`, `parcels per border paper ${i}`);
    for (let i = 0; i < 30; i++) await note(`O-noise${i}`, `weather lunch holiday ${i}`);
    const before = ids(await find(QUESTION));
    const after = ids(
      await find(QUESTION, {
        also: ['weather', 'lunch', 'holiday', 'weather lunch', 'lunch holiday'],
      }),
    );
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(after).toHaveLength(10);
  });

  it('applies type, history and limit to every wording', async () => {
    await note('O-other', 'customs manifest limit is 350');
    await note('O-old', 'customs manifest limit was 200', { invalidAt: '2026-12-02 00:00:00' });
    await (await getBrainAccessor(env.tempDir)).addDecision({
      id: 'D-other',
      type: 'technical',
      decision: 'customs manifest limit',
      rationale: 'agreed',
      confidence: 'high',
    });
    const also = [WORDING];
    expect(ids(await find(QUESTION, { also })).sort()).toEqual(['D-other', 'O-other']);
    expect(ids(await find(QUESTION, { also, tables: ['patterns'] }))).toEqual([]);
    expect(ids(await find(QUESTION, { also, includeHistory: true }))).toContain('O-old');
    const one = await find(QUESTION, { also, limit: 1 });
    expect([one.results.length, one.truncated?.shown, one.truncated?.matched]).toEqual([1, 1, 2]);
  });

  it('counts the words of the wording that fits best, names it, and is weak only if all are', async () => {
    await note('O-other', 'customs manifest limit is 350');
    const found = await find(QUESTION, { also: ['weather lunch holiday', WORDING] });
    expect(found.wordsCovered).toEqual({ best: 3, of: 3, wording: WORDING });
    expect(found.weakMatch).toBeUndefined();
    const weak = await find('border paper colour manifest rules', {
      also: ['weather lunch holiday manifest forms'],
    });
    expect(ids(weak)).toEqual(['O-other']);
    expect(weak.weakMatch).toBe(true);
  });

  it('logs one search with the question and what was shown', async () => {
    await note('O-other', 'customs manifest limit is 350');
    await find(QUESTION, { also: [WORDING, 'manifest'] });
    const logged = () =>
      getBrainNativeDb(env.tempDir)
        ?.prepare('SELECT query, entry_ids FROM brain_retrieval_log')
        .all()
        .map((row) => [row.query, row.entry_ids]);
    await vi.waitFor(() => expect(logged()).toEqual([[QUESTION, '["O-other"]']]));
  });

  it('asks each wording once, never the question again, and refuses more than eight', async () => {
    expect(otherWordings('Tag rules', [' release tag ', 'tag RULES', 'Release Tag', ' '])).toEqual([
      'release tag',
    ]);
    const nine = Array.from({ length: 9 }, (_, i) => `wording ${i}`);
    const refused = await memoryFind({ query: QUESTION, also: nine }, env.tempDir);
    expect(refused).toMatchObject({ success: false, error: { code: 'E_INVALID_INPUT' } });
    await note('O-other', 'customs manifest limit is 350');
    const same = await find(WORDING, { also: [WORDING] });
    expect(same).toEqual(await find(WORDING));
  });
});

describe('joinWordings (T16940)', () => {
  const hit = (id: string, over: Partial<BrainCompactHit> = {}): BrainCompactHit => ({
    id,
    type: 'observation',
    title: id,
    date: '',
    ...over,
  });
  it('puts what several wordings agree on before the later hits of the question', () => {
    const asked = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => hit(id));
    const others = ['w1', 'w2', 'w3'].map((wording) => ({ wording, hits: [hit('x'), hit('c')] }));
    expect(
      joinWordings(asked, others)
        .map(({ id }) => id)
        .slice(0, 4),
    ).toEqual(['a', 'b', 'c', 'x']);
  });
  it('tells the brains apart, and a whole match of one wording is not partial', () => {
    const joined = joinWordings(
      [hit('a', { partial: true })],
      [{ wording: 'w', hits: [hit('a'), hit('a', { scope: 'global' })] }],
    );
    expect(joined).toEqual([hit('a'), hit('a', { scope: 'global', foundBy: 'w' })]);
  });
});
