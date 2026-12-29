/**
 * `memory find` says how many of the question's words its best hit holds, and
 * marks a weak match when none holds enough (T16268).
 *
 * @task T16268
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { memoryFind, memoryObserve } from '../engine-compat.js';
import { countWordsHeld, questionWords } from '../recall-ranking.js';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  await mkdir(join(env.tempDir, 'home'), { recursive: true });
  process.env['CLEO_HOME'] = join(env.tempDir, 'home');
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(env.tempDir);
  await accessor.addObservation({
    id: 'O-ferry',
    type: 'discovery',
    title: 'Parcels leave with the evening ferry',
    narrative: 'The morning ferry carries passengers only.',
    sourceType: 'manual',
  });
  await accessor.addObservation({
    id: 'O-weigh',
    type: 'lesson',
    title: 'Weigh pallets before wrapping them',
    narrative: 'Customs opened wrapped pallets because the weight was missing.',
    sourceType: 'manual',
  });
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_HOME'];
  await env.cleanup();
});

/** Ask as `cleo memory find` does when no flag is given. */
async function find(
  query: string,
  options: Partial<Parameters<typeof memoryFind>[0]> = {},
): Promise<SearchBrainCompactResult> {
  const result = await memoryFind({ query, includePartial: true, ...options }, env.tempDir);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data as SearchBrainCompactResult;
}

/** Save a project observation. */
async function observe(id: string, title: string, type: 'discovery' | 'lesson' = 'discovery') {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(env.tempDir);
  await accessor.addObservation({ id, type, title, narrative: 'Noted.', sourceType: 'manual' });
}

/** Save a document. */
async function saveDoc(slug: string, body: string) {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const bytes = Buffer.from(body);
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
    'task',
    'T101',
    'test',
    env.tempDir,
    { slug, type: 'plan' },
  );
}

describe('the words of the question in the reply of memory find (T16268)', () => {
  it('counts them for a whole match, compact or not', async () => {
    for (const compact of [true, false]) {
      const data = await find('evening ferry parcels', { compact });
      expect(data.results).toMatchObject([{ id: 'O-ferry' }]);
      expect(data.wordsCovered).toEqual({ best: 3, of: 3 });
      expect(data).not.toHaveProperty('weakMatch');
    }
  });

  it('keeps every partial hit and says when none holds enough', async () => {
    const enough = await find('Which evening ferry do island parcels leave with?');
    expect(enough.results).toMatchObject([{ id: 'O-ferry', partial: true }]);
    expect(enough.wordsCovered).toEqual({ best: 4, of: 5 });
    expect(enough).not.toHaveProperty('weakMatch');

    const weak = await find('Who repairs the ferry engine in winter?');
    expect(weak.results).toMatchObject([{ id: 'O-ferry', partial: true }]);
    expect(weak).toMatchObject({ wordsCovered: { best: 1, of: 4 }, weakMatch: true });
  });

  it('does not mark a missing detail, which words cannot tell', async () => {
    const data = await find('What does the evening ferry charge?');
    expect(data.wordsCovered).toEqual({ best: 2, of: 3 });
    expect(data).not.toHaveProperty('weakMatch');
  });

  it('gives a single word no mark, and an empty reply no count', async () => {
    const one = await find('ferry');
    expect(one.wordsCovered).toEqual({ best: 1, of: 1 });
    expect(one).not.toHaveProperty('weakMatch');
    const none = await find('zeppelin hangar');
    expect(none.results).toEqual([]);
    expect(none).not.toHaveProperty('wordsCovered');
    expect(none).not.toHaveProperty('weakMatch');
  });

  it('counts for a lesson search too', async () => {
    const whole = await find('weigh pallets', { lessons: true });
    expect(whole.results).toMatchObject([{ id: 'O-weigh' }]);
    expect(whole.wordsCovered).toEqual({ best: 2, of: 2 });
    const query = 'How should I weigh pallets for the northern zeppelin route?';
    const weak = await find(query, { lessons: true });
    expect(weak.results).toMatchObject([{ id: 'O-weigh', partial: true }]);
    expect(weak).toMatchObject({ wordsCovered: { best: 2, of: 5 }, weakMatch: true });
  });

  it('reads the body of a main-brain hit, not its title only', async () => {
    const saved = await memoryObserve(
      { title: 'Operations', text: 'The satellite vestibule is sealed.', scope: 'global' },
      env.tempDir,
    );
    expect(saved.success).toBe(true);
    const data = await find('satellite vestibule');
    expect(data.results).toMatchObject([{ title: 'Operations', scope: 'global' }]);
    expect(data.wordsCovered).toEqual({ best: 2, of: 2 });
    expect(data).not.toHaveProperty('weakMatch');
  });

  it('reads the body of a document', async () => {
    await saveDoc('lifting', 'Harbour crane permits expire in June.');
    const right = await find('When do harbour crane permits expire?', { tables: ['docs'] });
    expect(right.results).toMatchObject([{ id: 'lifting', type: 'doc', partial: true }]);
    expect(right.wordsCovered).toEqual({ best: 4, of: 4 });
    expect(right).not.toHaveProperty('weakMatch');
    const weak = await find('harbour swimming lanes', { tables: ['docs'] });
    expect(weak.results).toHaveLength(1);
    expect(weak).toMatchObject({ wordsCovered: { best: 1, of: 3 }, weakMatch: true });
  });

  it('does not mark a main-brain hit that matched parts of words, even beside a partial one', async () => {
    const saved = await memoryObserve(
      { title: 'Transport gate', text: 'It closes at dusk.', scope: 'global' },
      env.tempDir,
    );
    expect(saved.success).toBe(true);
    const alone = await find('port gate');
    expect(alone.results).toMatchObject([{ title: 'Transport gate', scope: 'global' }]);
    expect(alone.wordsCovered).toEqual({ best: 1, of: 2 });
    expect(alone).not.toHaveProperty('weakMatch');

    await observe('O-gate', 'Gate keys hang in the office');
    const both = await find('port gate');
    expect(both.results).toHaveLength(2);
    expect(both.results.find(({ id }) => id === 'O-gate')).toMatchObject({ partial: true });
    expect(both).not.toHaveProperty('weakMatch');
  });

  it('does not mark a lesson that matched parts of words', async () => {
    await observe('O-transport', 'Lock the transport gate', 'lesson');
    const data = await find('port gate', { lessons: true });
    expect(data.results).toMatchObject([{ id: 'O-transport' }]);
    expect(data.results[0]).not.toHaveProperty('partial');
    expect(data.wordsCovered).toEqual({ best: 1, of: 2 });
    expect(data).not.toHaveProperty('weakMatch');
  });

  it('folds accents as the search does', async () => {
    await observe('O-cafe', 'Café menu for Mondays');
    for (const query of ['cafe menu', 'café menu', 'cafe\u0301 menu']) {
      const data = await find(query);
      expect(data.results).toMatchObject([{ id: 'O-cafe' }]);
      expect(data.wordsCovered).toEqual({ best: 2, of: 2 });
      expect(data).not.toHaveProperty('weakMatch');
    }
    const some = await find('Who prints the cafe menu?');
    expect(some.results).toMatchObject([{ id: 'O-cafe', partial: true }]);
    expect(some.wordsCovered).toEqual({ best: 2, of: 3 });
    expect(some).not.toHaveProperty('weakMatch');
    expect(countWordsHeld(questionWords('café menu'), 'The cafe menu')).toBe(2);
  });

  it('counts й, ё and Greek accents in a document as its index does', async () => {
    const body = 'Йога, ёлка, λόγος, café.';
    await saveDoc('words', body);
    const data = await find('йога ёлка λόγος café parking', { tables: ['docs'] });
    expect(data.results).toMatchObject([{ id: 'words', partial: true }]);
    expect(data.wordsCovered).toEqual({ best: 4, of: 5 });
    expect(data).not.toHaveProperty('weakMatch');

    const { bestDocWordCount } = await import('../../docs/docs-fts.js');
    const held = { йога: 1, ёлка: 1, λόγος: 1, café: 1, cafe: 1, иога: 0, елка: 0, λογος: 0 };
    for (const [word, count] of Object.entries(held)) {
      expect(await bestDocWordCount(env.tempDir, ['words'], [word]), word).toBe(count);
      expect(countWordsHeld([word], body), word).toBe(count);
    }
  });

  it('does not mark the decision that replaced the one found', async () => {
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(env.tempDir);
    const state = { type: 'technical', confidence: 'high' } as const;
    await accessor.addDecision({
      ...state,
      id: 'D902',
      decision: 'Use the southern basin',
      rationale: 'Dredging has finished.',
      confirmationState: 'accepted',
    });
    await accessor.addDecision({
      ...state,
      id: 'D901',
      decision: 'Berth barges at the north quay',
      rationale: 'It is sheltered.',
      confirmationState: 'superseded',
      supersededBy: 'D902',
    });
    const whole = await find('berth barges north quay');
    const some = await find('Which barges berth beside warehouses?');
    for (const { results } of [whole, some])
      expect(results).toMatchObject([{ id: 'D902', matchedHistoricalIds: ['D901'] }]);
    expect(whole.wordsCovered).toEqual({ best: 0, of: 4 });
    expect(whole).not.toHaveProperty('weakMatch');
    expect(some.results[0]).toHaveProperty('partial', true);
    expect(some).not.toHaveProperty('weakMatch');
  });

  it('does not mark the document that replaced the one found', async () => {
    await saveDoc('lifting', 'Harbour crane permits expire in June.');
    await saveDoc('hoisting', 'Read the yearly notice.');
    const { supersedeDoc } = await import('../../docs/supersede.js');
    await supersedeDoc(env.tempDir, { oldSlug: 'lifting', newSlug: 'hoisting' });
    const whole = await find('harbour crane permits', { tables: ['docs'] });
    const some = await find('harbour swimming lanes', { tables: ['docs'] });
    for (const { results } of [whole, some])
      expect(results).toMatchObject([{ id: 'hoisting', replaces: 'lifting' }]);
    expect(whole.wordsCovered).toEqual({ best: 0, of: 3 });
    expect(whole).not.toHaveProperty('weakMatch');
    expect(some.results[0]).toHaveProperty('partial', true);
    expect(some).not.toHaveProperty('weakMatch');
  });

  it('adds 33 bytes to a reply, and 50 with the mark', async () => {
    const added = async (query: string) => {
      const data = await find(query);
      const { wordsCovered: _, weakMatch: __, ...before } = data;
      return JSON.stringify(data).length - JSON.stringify(before).length;
    };
    expect(await added('evening ferry parcels')).toBe(33);
    expect(await added('Who repairs the ferry engine in winter?')).toBe(50);
  });
});
