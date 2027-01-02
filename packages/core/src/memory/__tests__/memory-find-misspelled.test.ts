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
import { memoryFind, memoryObserve } from '../engine-compat.js';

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

/** Save a project observation; `hidden` holds what can keep it out of a search. */
async function observe(
  id: string,
  title: string,
  hidden: {
    invalidAt?: string;
    qualityScore?: number;
    agent?: string;
    createdAt?: string;
    peerId?: string;
  } = {},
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
      [
        'checkpont flsh',
        'O-disk',
        [
          { word: 'checkpont', used: 'checkpoint' },
          { word: 'flsh', used: 'flush' },
        ],
      ],
    ] as const;
    for (const [query, id, searchedInstead] of cases) {
      const data = await find(query);
      expect(data.results, query).toMatchObject([{ id }]);
      expect(data.searchedInstead, query).toEqual(searchedInstead);
      // The entry holds none of the words that were asked for.
      expect(data.wordsCovered, query).toEqual({ best: 0, of: searchedInstead.length });
    }
  });

  it('takes words from the main brain, but not from its retired entries', async () => {
    await observe('O-books', 'The ledger closes at noon');
    const saved = await memoryObserve(
      { title: 'Operations', text: 'The vestibule is sealed.', scope: 'global' },
      env.tempDir,
    );
    expect(saved.success).toBe(true);
    const data = await find('vestibuel');
    expect(data.results).toMatchObject([{ title: 'Operations', scope: 'global' }]);
    expect(data.searchedInstead).toEqual([{ word: 'vestibuel', used: 'vestibule' }]);

    const { globalNativeDb } = await import('../global-brain.js');
    (await globalNativeDb()).exec(
      "UPDATE main.brain_observations SET invalid_at = '2026-01-02 00:00:00'",
    );
    expect(await respellQuery(env.tempDir, 'vestibuel', {})).toBeNull();
    expect((await find('vestibuel')).results).toEqual([]);
  });

  it('uses no word that stands only outside the filters of the search', async () => {
    await observe('O-books', 'The ledger closes at noon', {
      agent: 'alpha',
      createdAt: '2026-03-05 10:00:00',
      peerId: 'north',
    });
    const inside = [
      {},
      { agent: 'alpha' },
      { dateStart: '2026-03-05', dateEnd: '2026-03-06' },
      { tables: ['observations'] },
    ];
    for (const filter of inside)
      expect((await find('ledgr', filter)).searchedInstead, JSON.stringify(filter)).toEqual([
        { word: 'ledgr', used: 'ledger' },
      ]);
    const outside = [
      { agent: 'beta' },
      { dateStart: '2026-03-06' },
      { dateEnd: '2026-03-05 09:00:00' },
      { tables: ['decisions'] },
      { tables: ['docs'] },
      { lessons: true },
    ];
    for (const filter of outside) {
      expect(await respellQuery(env.tempDir, 'ledgr', filter), JSON.stringify(filter)).toBeNull();
      expect(JSON.stringify(await find('ledgr', filter))).not.toContain('ledger');
    }
    expect(await respellQuery(env.tempDir, 'ledgr', { peerId: 'north' })).not.toBeNull();
    expect(await respellQuery(env.tempDir, 'ledgr', { peerId: 'south' })).toBeNull();
  });

  it('leaves long questions and long words alone', async () => {
    const long = 'abcdefghijklmnopqrstuvwxyzabcdefg';
    await observe('O-books', `The ledger ${long}`);
    const others = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii';
    await find('ledger');
    expect(await respellQuery(env.tempDir, `ledgr ${others}`, {})).not.toBeNull();
    expect(await respellQuery(env.tempDir, `ledgr ${others} jjjj`, {})).toBeNull();
    expect(await respellQuery(env.tempDir, `${long.slice(0, -1)}x`, {})).toBeNull();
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

  it('gives the frozen questions the hits they had before, in the same order', async () => {
    const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
    const {
      entries,
      questions,
    }: {
      entries: {
        id: string;
        type: string;
        title: string;
        text: string;
        days_old: number;
        peer?: string;
      }[];
      questions: { id: string; query: string }[];
    } = read('../../../../../scripts/bench/memory-evidence.json');
    // Recorded with this store and these options, last with the ranking of T16941: the second try
    // must not change what a question finds by itself.
    const before: Record<string, string[]> = read('./fixtures/memory-find-frozen-hits.json');
    const accessor = await brain();
    const now = Date.now();
    for (const { id, type, title, text, days_old, peer = 'global' } of entries) {
      const at = new Date(now - days_old * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
      const row = { id, peerId: peer, qualityScore: 0.7 };
      if (type === 'decision')
        await accessor.addDecision({
          ...row,
          type: 'technical',
          confidence: 'high',
          confirmationState: 'accepted',
          decision: title,
          rationale: text,
          createdAt: at,
        });
      else if (type === 'pattern')
        await accessor.addPattern({
          ...row,
          type: 'workflow',
          pattern: title,
          context: text,
          extractedAt: at,
        });
      else if (type === 'learning')
        await accessor.addLearning({
          ...row,
          insight: title,
          source: text,
          confidence: 0.8,
          createdAt: at,
        });
      else
        await accessor.addObservation({
          ...row,
          type: type === 'lesson' || type === 'bugfix' ? type : 'discovery',
          title,
          narrative: text,
          sourceType: 'manual',
          createdAt: at,
        });
    }
    for (const { id, query } of questions) {
      vi.mocked(respellQuery).mockClear();
      const data = await find(query, {
        allowIncomplete: true,
        tables: ['decisions', 'patterns', 'learnings', 'observations', 'docs'],
      });
      expect(
        data.results.map((hit) => hit.id),
        query,
      ).toEqual(before[id]);
      // A question that finds something pays nothing for the second try.
      if (data.results.length) expect(respellQuery, query).not.toHaveBeenCalled();
    }
  });
});
