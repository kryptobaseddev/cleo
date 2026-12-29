/**
 * `memory find` says how many of the question's words its best hit holds, and
 * that it likely has no answer when none holds enough (T16268).
 *
 * @task T16268
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { memoryFind, memoryObserve } from '../engine-compat.js';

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

describe('the words of the question in the reply of memory find (T16268)', () => {
  it('counts them for a whole match, compact or not', async () => {
    for (const compact of [true, false]) {
      const data = await find('evening ferry parcels', { compact });
      expect(data.results).toMatchObject([{ id: 'O-ferry' }]);
      expect(data.wordsCovered).toEqual({ best: 3, of: 3 });
      expect(data).not.toHaveProperty('likelyNoAnswer');
    }
  });

  it('keeps every partial hit and says when none holds enough', async () => {
    const enough = await find('Which evening ferry do island parcels leave with?');
    expect(enough.results).toMatchObject([{ id: 'O-ferry', partial: true }]);
    expect(enough.wordsCovered).toEqual({ best: 4, of: 5 });
    expect(enough).not.toHaveProperty('likelyNoAnswer');

    const weak = await find('Who repairs the ferry engine in winter?');
    expect(weak.results).toMatchObject([{ id: 'O-ferry', partial: true }]);
    expect(weak).toMatchObject({ wordsCovered: { best: 1, of: 4 }, likelyNoAnswer: true });
  });

  it('does not mark a missing detail, which words cannot tell', async () => {
    const data = await find('What does the evening ferry charge?');
    expect(data.wordsCovered).toEqual({ best: 2, of: 3 });
    expect(data).not.toHaveProperty('likelyNoAnswer');
  });

  it('gives a single word no verdict, and an empty reply no count', async () => {
    const one = await find('ferry');
    expect(one.wordsCovered).toEqual({ best: 1, of: 1 });
    expect(one).not.toHaveProperty('likelyNoAnswer');
    const none = await find('zeppelin hangar');
    expect(none.results).toEqual([]);
    expect(none).not.toHaveProperty('wordsCovered');
    expect(none).not.toHaveProperty('likelyNoAnswer');
  });

  it('counts for a lesson search too', async () => {
    const whole = await find('weigh pallets', { lessons: true });
    expect(whole.results).toMatchObject([{ id: 'O-weigh' }]);
    expect(whole.wordsCovered).toEqual({ best: 2, of: 2 });
    const query = 'How should I weigh pallets for the northern zeppelin route?';
    const weak = await find(query, { lessons: true });
    expect(weak.results).toMatchObject([{ id: 'O-weigh', partial: true }]);
    expect(weak).toMatchObject({ wordsCovered: { best: 2, of: 5 }, likelyNoAnswer: true });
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
    expect(data).not.toHaveProperty('likelyNoAnswer');
  });

  it('reads the body of a document', async () => {
    const { createAttachmentStore } = await import('../../store/attachment-store.js');
    const bytes = Buffer.from('Harbour crane permits expire in June.');
    await createAttachmentStore().put(
      bytes,
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
      'task',
      'T101',
      'test',
      env.tempDir,
      { slug: 'lifting', type: 'plan' },
    );
    const right = await find('When do harbour crane permits expire?', { tables: ['docs'] });
    expect(right.results).toMatchObject([{ id: 'lifting', type: 'doc', partial: true }]);
    expect(right.wordsCovered).toEqual({ best: 4, of: 4 });
    expect(right).not.toHaveProperty('likelyNoAnswer');
    const weak = await find('harbour swimming lanes', { tables: ['docs'] });
    expect(weak.results).toHaveLength(1);
    expect(weak).toMatchObject({ wordsCovered: { best: 1, of: 3 }, likelyNoAnswer: true });
  });

  it('adds 33 bytes to a reply, and 55 when it likely has no answer', async () => {
    const added = async (query: string) => {
      const data = await find(query);
      const { wordsCovered: _, likelyNoAnswer: __, ...before } = data;
      return JSON.stringify(data).length - JSON.stringify(before).length;
    };
    expect(await added('evening ferry parcels')).toBe(33);
    expect(await added('Who repairs the ferry engine in winter?')).toBe(55);
  });
});
