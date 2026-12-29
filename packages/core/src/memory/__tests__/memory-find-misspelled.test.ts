/**
 * `memory find` finds a memory when a word is misspelled (T16467).
 *
 * @task T16467
 */

import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { respellQuery } from '../brain-search.js';
import { memoryFind } from '../engine-compat.js';

vi.mock('../brain-search.js', async (original) => {
  const actual = await original<typeof import('../brain-search.js')>();
  return { ...actual, respellQuery: vi.fn(actual.respellQuery) };
});

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  await mkdir(join(env.tempDir, 'home'), { recursive: true });
  process.env['CLEO_HOME'] = join(env.tempDir, 'home');
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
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

async function brain() {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  return getBrainAccessor(env.tempDir);
}

/** Save a project observation; `hidden` holds what keeps it out of recall. */
async function observe(
  id: string,
  title: string,
  hidden: { invalidAt?: string; qualityScore?: number } = {},
) {
  await (await brain()).addObservation({
    id,
    type: 'discovery',
    title,
    narrative: 'Noted.',
    sourceType: 'manual',
    ...hidden,
  });
}

/** Ask as `cleo memory find` does when no flag is given. */
async function find(
  query: string,
  options: Partial<Parameters<typeof memoryFind>[0]> = {},
): Promise<SearchBrainCompactResult> {
  const result = await memoryFind({ query, includePartial: true, ...options }, env.tempDir);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data as SearchBrainCompactResult;
}

describe('memory find with a misspelled word (T16467)', () => {
  it('finds the entries of the nearest stored word and names it', async () => {
    await observe('O-books', 'The ledger closes at noon');
    await observe('O-disk', 'A checkpoint waits for the flush');
    const cases = [
      ['ledgr', 'O-books', [{ word: 'ledgr', used: 'ledger' }]],
      ['Legder', 'O-books', [{ word: 'legder', used: 'ledger' }]],
      ['checkpont flush', 'O-disk', [{ word: 'checkpont', used: 'checkpoint' }]],
    ] as const;
    for (const [query, id, searchedInstead] of cases) {
      const data = await find(query);
      expect(data.results, query).toMatchObject([{ id }]);
      expect(data.searchedInstead, query).toEqual(searchedInstead);
    }
  });

  it('replaces nothing when only exact words are asked for', async () => {
    await observe('O-books', 'The ledger closes at noon');
    const data = await find('ledgr', { includePartial: false });
    expect(data.results).toEqual([]);
    expect(data).not.toHaveProperty('searchedInstead');
  });

  it('neither uses nor names a word that only hidden entries hold', async () => {
    await observe('O-retired', 'The ledger closes at noon', { invalidAt: '2026-01-02 00:00:00' });
    await observe('O-poor', 'The ledger is lost', { qualityScore: 0.01 });
    const none = await find('ledgr');
    expect(none.results).toEqual([]);
    expect(JSON.stringify(none)).not.toContain('ledger');

    await observe('O-rock', 'Nests on the ledge');
    const other = await find('ledgr');
    expect(other.results).toMatchObject([{ id: 'O-rock' }]);
    expect(other.searchedInstead).toEqual([{ word: 'ledgr', used: 'ledge' }]);

    const past = await find('ledgr', { includeHistory: true });
    expect(past.results).toMatchObject([{ id: 'O-retired' }]);
    expect(past.searchedInstead).toEqual([{ word: 'ledgr', used: 'ledger' }]);
  });

  it('leaves short words and task ids as they are', async () => {
    await observe('O-ids', 'Tasks T1234 and TABCD keep the cat door open');
    for (const query of ['cta', 'T1235', 'T1235-tabce']) {
      const data = await find(query);
      expect(data.results, query).toEqual([]);
      expect(data, query).not.toHaveProperty('searchedInstead');
    }
  });

  it('leaves the frozen questions that find something as they were', async () => {
    const set = new URL('../../../../../scripts/bench/memory-evidence.json', import.meta.url);
    const {
      entries,
      questions,
    }: {
      entries: { id: string; type: string; title: string; text: string }[];
      questions: { query: string }[];
    } = JSON.parse(readFileSync(set, 'utf8'));
    const accessor = await brain();
    for (const { id, type, title, text } of entries) {
      if (type === 'decision')
        await accessor.addDecision({
          id,
          type: 'technical',
          confidence: 'high',
          confirmationState: 'accepted',
          decision: title,
          rationale: text,
        });
      else if (type === 'pattern')
        await accessor.addPattern({ id, type: 'workflow', pattern: title, context: text });
      else if (type === 'learning')
        await accessor.addLearning({ id, insight: title, source: text, confidence: 0.8 });
      else
        await accessor.addObservation({
          id,
          type: 'discovery',
          title,
          narrative: text,
          sourceType: 'manual',
        });
    }
    let found = 0;
    for (const { query } of questions) {
      vi.mocked(respellQuery).mockClear();
      const data = await find(query);
      if (data.searchedInstead || !data.results.length) continue;
      found++;
      // Its hits are those of the one search it had before: no second try is prepared.
      expect(respellQuery, query).not.toHaveBeenCalled();
    }
    expect(found).toBeGreaterThan(30);
  });
});
