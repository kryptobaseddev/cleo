/**
 * `memory find` in a one-shot process searches the stored vectors when the words
 * find too little, and says what became of it. So do the other searches, and a
 * long-running host; a write only says why it did not compare by meaning (T16150).
 *
 * transformers.js is a stub, so no model is needed; the vectors, the KNN query and
 * the check of the cached files are real.
 *
 * @task T16150
 */

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { memoryFind, memoryReasonSimilar, memorySearchHybrid } from '../engine-compat.js';

const state = vi.hoisted(() => ({
  imported: false,
  loads: [] as Array<{ local_files_only?: boolean }>,
  loadError: '',
  cacheDir: '',
  embedding: {} as { enabled?: boolean; allowModelDownload?: boolean },
  plainSqlite: false,
}));

vi.mock('@huggingface/transformers', () => {
  state.imported = true;
  return {
    env: {
      allowRemoteModels: true,
      get cacheDir() {
        return state.cacheDir;
      },
    },
    pipeline: async (_task: string, _model: string, options: { local_files_only?: boolean }) => {
      state.loads.push(options);
      if (state.loadError) throw new Error(state.loadError);
      // Every question gets the same vector.
      return async () => ({ data: vectorAt(0) });
    },
  };
});

vi.mock('../../config.js', async (original) => {
  const actual = await original<typeof import('../../config.js')>();
  return {
    ...actual,
    loadConfig: async (cwd?: string) => {
      const config = await actual.loadConfig(cwd);
      return {
        ...config,
        brain: { ...config.brain, embedding: { ...config.brain?.embedding, ...state.embedding } },
      };
    },
  };
});

vi.mock('../../store/dual-scope-db.js', async (original) => {
  const actual = await original<typeof import('../../store/dual-scope-db.js')>();
  return {
    ...actual,
    sqliteExtensionLoadingUnsupported: () =>
      state.plainSqlite || actual.sqliteExtensionLoadingUnsupported(),
  };
});

/** A vector of length one at this distance from every question. */
function vectorAt(distance: number): Float32Array {
  const along = 1 - distance ** 2 / 2;
  const vector = new Float32Array(384);
  vector.set([along, Math.sqrt(1 - along ** 2)]);
  return vector;
}

let env: TestDbEnv;

beforeEach(async () => {
  Object.assign(state, { loads: [], loadError: '', embedding: {}, plainSqlite: false });
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  await mkdir(join(env.tempDir, 'home'), { recursive: true });
  process.env['CLEO_HOME'] = join(env.tempDir, 'home');
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  state.cacheDir = join(env.tempDir, 'models');
  const folder = join(state.cacheDir, 'Xenova', 'all-MiniLM-L6-v2');
  mkdirSync(join(folder, 'onnx'), { recursive: true });
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'])
    writeFileSync(join(folder, name), 'stub');
  const { __resetLocalEmbeddingStateForTests, __setExpectedModelSha256ForTests } = await import(
    '../embedding-local.js'
  );
  __resetLocalEmbeddingStateForTests();
  __setExpectedModelSha256ForTests(createHash('sha256').update('stub').digest('hex'));
  const { drainWarnings } = await import('../../output.js');
  drainWarnings();
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  const { clearEmbeddingProvider } = await import('../brain-embedding.js');
  clearEmbeddingProvider();
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_HOME'];
  delete process.env['CLEO_BRAIN_WRITER_THREAD'];
  await env.cleanup();
});

/** Save an observation, with a vector at `distance` when one is given. */
async function observe(
  id: string,
  title: string,
  distance?: number,
  row: {
    createdAt?: string;
    invalidAt?: string;
    narrative?: string;
    memoryType?: 'episodic' | 'semantic';
    memoryTier?: 'short' | 'long';
  } = {},
  model?: string,
) {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  await (await getBrainAccessor(env.tempDir)).addObservation({
    id,
    type: 'discovery',
    title,
    narrative: 'Noted.',
    sourceType: 'manual',
    ...row,
  });
  if (distance === undefined) return;
  const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  const { LocalEmbeddingProvider } = await import('../embedding-local.js');
  getBrainNativeDb(env.tempDir)!
    .prepare('INSERT INTO brain_embeddings (id, embedding, model) VALUES (?, ?, ?)')
    .run(id, vectorAt(distance), model ?? new LocalEmbeddingProvider().model);
}

/** Ask as `cleo memory find` does when no flag is given. */
async function find(
  query: string,
  options: Partial<Parameters<typeof memoryFind>[0]> = {},
): Promise<SearchBrainCompactResult & { reason?: unknown }> {
  const result = await memoryFind({ query, includePartial: true, ...options }, env.tempDir);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  const { drainWarnings } = await import('../../output.js');
  const warning = drainWarnings()?.find((w) => w.code === 'W_MEMORY_VECTOR_UNAVAILABLE');
  const data = result.data as SearchBrainCompactResult;
  return warning ? { ...data, reason: warning.context?.['reason'] } : data;
}

/** Shares no word with the entry it is about. */
const OTHER_WORDS = 'forsaken scratch folders';

/** The answer of a search, the reasons its warnings give for a lack of vectors, and its notes. */
async function heard<T>(
  search: () => Promise<T>,
): Promise<{ answer: T; reasons: unknown[]; notes: string[] }> {
  const { WarningCollector, withWarningCollector } = await import('@cleocode/lafs');
  const collector = new WarningCollector();
  const answer = await withWarningCollector(collector, search);
  const warnings = collector.drain() ?? [];
  return {
    answer,
    reasons: warnings
      .filter((w) => w.code === 'W_MEMORY_VECTOR_UNAVAILABLE')
      .map((w) => w.context?.['reason']),
    notes: warnings.filter((w) => w.severity === 'info').map((w) => w.code),
  };
}

describe('memory find by meaning (T16150)', () => {
  // First in the file: a module that is loaded stays loaded.
  it('does not even import the model library when the words find enough', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    for (const query of ['stale worktrees', 'janitor']) {
      const data = await find(query);
      expect(data.results).toMatchObject([{ id: 'O-sweep' }]);
      expect(data.results[0]).not.toHaveProperty('byMeaning');
      expect(data.meaningSearch).toBe('not-needed');
      expect(data).not.toHaveProperty('reason');
    }
    expect((await find(OTHER_WORDS, { includePartial: false })).meaningSearch).toBe('exact-only');
    expect(state.imported).toBe(false);
  });

  it('finds an entry that shares no word with the question', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    for (const compact of [true, false]) {
      const data = await find(OTHER_WORDS, { compact });
      expect(data.results).toMatchObject([{ id: 'O-sweep', type: 'observation', byMeaning: true }]);
      expect(data).toMatchObject({ meaningSearch: 'used', total: 1 });
      expect(data).not.toHaveProperty('reason');
      expect(data).toMatchObject({ weakMatch: true, wordsCovered: { best: 0, of: 3 } });
    }
    // Loaded once for both, and only from the cache.
    expect(state.loads).toEqual([expect.objectContaining({ local_files_only: true })]);
  });

  it('calls hits by meaning alone a weak match for one word too', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    expect(await find('detritus')).toMatchObject({
      results: [{ id: 'O-sweep', byMeaning: true }],
      weakMatch: true,
      wordsCovered: { best: 0, of: 1 },
    });
  });

  it('leaves out what is too far from the question', async () => {
    await observe('O-far', 'Tulips are planted in autumn', 1.2);
    const none = await find(OTHER_WORDS);
    expect(none).toMatchObject({ results: [], total: 0, meaningSearch: 'used' });
    expect(none).not.toHaveProperty('weakMatch');
    await observe('O-near', 'The janitor removes stale worktrees', 1.18);
    expect((await find(OTHER_WORDS)).results.map((hit) => hit.id)).toEqual(['O-near']);
  });

  it('puts them after the hits of a weak match and keeps room on a full page', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    for (const n of [1, 2, 3, 4])
      await observe(`O-folder-${n}`, `Folder ${n} is painted`, 1 + n / 100);
    const query = 'forsaken scratch folder cleanup';
    const all = await find(query);
    expect(all).toMatchObject({ weakMatch: true, meaningSearch: 'used', total: 5 });
    expect(all.results.map((hit) => hit.id).at(-1)).toBe('O-sweep');
    expect(all).not.toHaveProperty('truncated');
    // A hit that the words found too is marked, not repeated.
    expect(all.results.every((hit) => hit.byMeaning)).toBe(true);

    const page = await find(query, { limit: 2 });
    expect(page.results).toMatchObject([{ partial: true }, { id: 'O-sweep', byMeaning: true }]);
    expect(page.truncated).toMatchObject({ shown: 2, matched: page.total });
  });

  it('returns at most five, and none that the filters or its state hide', async () => {
    await observe('O-gone', 'Retired rule', 0, { invalidAt: '2026-01-02 00:00:00' });
    for (const n of [1, 2, 3, 4, 5, 6, 7])
      await observe(`O-${n}`, `Rule ${n}`, 1 + n / 100, { createdAt: `2026-03-0${n} 10:00:00` });
    const all = await find(OTHER_WORDS);
    expect(all.results).toHaveLength(5);
    expect(JSON.stringify(all)).not.toContain('O-gone');
    const dated = await find(OTHER_WORDS, { dateStart: '2026-03-03', dateEnd: '2026-03-05' });
    expect(dated.results.map((hit) => hit.id).sort()).toEqual(['O-3', 'O-4']);
    expect((await find(OTHER_WORDS, { tables: ['decisions'] })).results).toEqual([]);
  });

  it('says that lessons, docs, history and one agent are searched by words only', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    for (const only of [
      { lessons: true },
      { tables: ['docs'] },
      { includeHistory: true },
      { agent: 'alpha' },
    ])
      expect(await find(OTHER_WORDS, only), JSON.stringify(only)).toMatchObject({
        results: [],
        meaningSearch: 'unsupported',
      });
    expect(state.loads).toEqual([]);
  });

  it('says when no vector is stored, or only those of another model', async () => {
    await observe('O-plain', 'The janitor removes stale worktrees');
    expect(await find(OTHER_WORDS)).toMatchObject({
      results: [],
      meaningSearch: 'no-vectors',
      reason: 'no embeddings stored',
    });
    await observe('O-other', 'The keeper removes old worktrees', 0, {}, 'other-model');
    const other = await find(OTHER_WORDS);
    expect(other).toMatchObject({ results: [], meaningSearch: 'no-vectors' });
    expect(other.reason).toMatch(/^no embeddings stored for model /);
    expect(state.loads).toEqual([]);
  });

  it('never downloads a model that is not whole in the cache', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    state.embedding = { allowModelDownload: true };
    rmSync(join(state.cacheDir, 'Xenova', 'all-MiniLM-L6-v2', 'tokenizer.json'));
    const data = await find(OTHER_WORDS);
    expect(data).toMatchObject({ results: [], meaningSearch: 'model-not-cached' });
    expect(data.reason).toMatch(/not on this machine/);
    expect(state.loads).toEqual([]);
  });

  it('refuses downloads for its load even where they are allowed', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    state.embedding = { allowModelDownload: true };
    expect((await find(OTHER_WORDS)).meaningSearch).toBe('used');
    expect(state.loads).toEqual([expect.objectContaining({ local_files_only: true })]);
  });

  it('stays off when embeddings are turned off', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    state.embedding = { enabled: false };
    expect(await find(OTHER_WORDS)).toMatchObject({
      results: [],
      meaningSearch: 'disabled',
      reason: 'brain.embedding.enabled is false',
    });
    expect(state.loads).toEqual([]);
  });

  it('says when SQLite cannot load the extension', async () => {
    await observe('O-folder', 'A folder is painted', 0);
    state.plainSqlite = true;
    const data = await find('forsaken scratch folder cleanup');
    expect(data).toMatchObject({
      results: [{ id: 'O-folder' }],
      weakMatch: true,
      meaningSearch: 'no-extensions',
      reason: 'SQLite built without extension loading',
    });
    expect(state.loads).toEqual([]);
  });

  it('keeps the word hits when the model fails', async () => {
    await observe('O-folder', 'A folder is painted', 0);
    state.loadError = 'broken model file';
    const data = await find('forsaken scratch folder cleanup');
    expect(data).toMatchObject({
      results: [{ id: 'O-folder', partial: true }],
      meaningSearch: 'failed',
      reason: 'broken model file',
    });
    expect(data.results[0]).not.toHaveProperty('byMeaning');
  });

  it('hybrid search loads the model only when the words found too little', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    await observe('O-far', 'Tulips are planted in autumn', 1.2);
    const hybrid = (query: string) => heard(() => memorySearchHybrid({ query }, env.tempDir));
    expect(await hybrid('stale worktrees')).toMatchObject({
      answer: { data: { results: [{ id: 'O-sweep' }], total: 1, meaningSearch: 'not-needed' } },
      reasons: [],
    });
    expect(state.loads).toEqual([]);
    expect(await hybrid(OTHER_WORDS)).toMatchObject({
      answer: {
        data: { results: [{ id: 'O-sweep', sources: ['vec'] }], total: 1, meaningSearch: 'used' },
      },
      reasons: [],
    });
    expect(state.loads).toEqual([expect.objectContaining({ local_files_only: true })]);
  });

  it('hybrid search as a plain list gives the true reason as a warning', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { hybridSearch } = await import('../brain-search.js');
    const list = (query: string) => heard(() => hybridSearch(query, env.tempDir));
    expect(await list('stale worktrees')).toMatchObject({
      reasons: [],
      notes: ['W_MEMORY_VECTOR_NOT_NEEDED'],
    });
    state.embedding = { enabled: false };
    expect(await list(OTHER_WORDS)).toEqual({
      answer: [],
      reasons: ['brain.embedding.enabled is false'],
      notes: [],
    });
    expect(state.loads).toEqual([]);
  });

  it('compact search marks what came by meaning, and leaves it out of exact answers', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { searchBrainCompact } = await import('../retrieval/search.js');
    expect(await searchBrainCompact(env.tempDir, { query: OTHER_WORDS })).toMatchObject({
      results: [],
      meaningSearch: 'exact-only',
    });
    expect(state.loads).toEqual([]);
    expect(
      await searchBrainCompact(env.tempDir, { query: OTHER_WORDS, includePartial: true }),
    ).toMatchObject({ results: [{ id: 'O-sweep', byMeaning: true }], meaningSearch: 'used' });
  });

  it('budgeted retrieval uses the vectors or says why not', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { retrieveWithBudget } = await import('../retrieval/search.js');
    const retrieve = (query: string) => heard(() => retrieveWithBudget(env.tempDir, query));
    expect(await retrieve('stale worktrees')).toMatchObject({
      answer: { entries: [{ id: 'O-sweep' }], meaningSearch: 'not-needed' },
      reasons: [],
    });
    expect(state.loads).toEqual([]);
    expect(await retrieve(OTHER_WORDS)).toMatchObject({
      answer: { entries: [{ id: 'O-sweep' }], meaningSearch: 'used' },
      reasons: [],
    });
    state.embedding = { enabled: false };
    expect(await retrieve(OTHER_WORDS)).toMatchObject({
      answer: { entries: [], meaningSearch: 'disabled' },
      reasons: ['brain.embedding.enabled is false'],
    });
  });

  it('budgeted retrieval judges a weak match as memory find does, and shares the places', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 1.1);
    for (const n of [1, 2, 3, 4, 5, 6]) await observe(`O-folder-${n}`, `Folder ${n} is painted`);
    const { retrieveWithBudget } = await import('../retrieval/search.js');
    // Two of three words are enough there, so they are here.
    const enough = 'folder painted tonight';
    expect((await find(enough)).meaningSearch).toBe('not-needed');
    const count = vi.spyOn(await import('../recall-ranking.js'), 'countWordsHeld');
    expect((await retrieveWithBudget(env.tempDir, enough)).meaningSearch).toBe('not-needed');
    // The first hit that holds enough ends the count, and a whole match needs none.
    expect(count).toHaveBeenCalledTimes(1);
    expect((await retrieveWithBudget(env.tempDir, 'folder painted')).meaningSearch).toBe(
      'not-needed',
    );
    expect(count).toHaveBeenCalledTimes(1);
    count.mockRestore();
    expect(state.loads).toEqual([]);

    // `context pull` shows the first five; the entry by meaning alone scores nothing.
    const weak = await retrieveWithBudget(env.tempDir, 'forsaken scratch folder cleanup');
    expect(weak.meaningSearch).toBe('used');
    expect(weak.entries).toHaveLength(7);
    expect(weak.entries[1]).toMatchObject({ id: 'O-sweep' });
    // Every text here is "Noted.", two tokens: half of a tight budget stays for it.
    const tight = await retrieveWithBudget(env.tempDir, 'forsaken scratch folder cleanup', 4);
    expect(tight.entries).toMatchObject([{}, { id: 'O-sweep' }]);
    expect(tight.tokensUsed).toBe(4);
  });

  it('budgeted retrieval counts the entries by meaning that it leaves out', async () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7]) await observe(`O-${n}`, `Rule ${n}`, n / 100);
    const { retrieveWithBudget } = await import('../retrieval/search.js');
    const found = await retrieveWithBudget(env.tempDir, OTHER_WORDS);
    expect(found.entries.map((entry) => entry.id)).toEqual(['O-1', 'O-2', 'O-3', 'O-4', 'O-5']);
    expect(found).toMatchObject({ meaningSearch: 'used', excluded: 2 });
  });

  it('is a weak match when only the framing of the question was found', async () => {
    await observe('O-user', 'The user page is blue');
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { retrieveWithBudget } = await import('../retrieval/search.js');
    const found = await retrieveWithBudget(env.tempDir, 'use of caching');
    expect(found.meaningSearch).toBe('used');
    expect(found.entries.map((entry) => entry.id)).toEqual(['O-user', 'O-sweep']);
  });

  it('words that a filter drops are not enough', async () => {
    await observe('O-old', 'Remove stale worktrees', undefined, {
      createdAt: '2026-03-01 10:00:00',
      memoryType: 'episodic',
      memoryTier: 'short',
    });
    await observe('O-near', 'The janitor clears abandoned checkouts', 0, {
      createdAt: '2026-05-01 10:00:00',
      memoryType: 'semantic',
      memoryTier: 'long',
    });
    // Nearest of all, but of another type and tier, and too old.
    await observe('O-other', 'The keeper empties unused folders', 0, {
      createdAt: '2026-03-01 10:00:00',
      memoryType: 'episodic',
      memoryTier: 'short',
    });
    const { retrieveWithBudget, searchBrainCompact } = await import('../retrieval/search.js');
    const query = 'stale worktrees';
    const compact = { query, includePartial: true };
    expect(await searchBrainCompact(env.tempDir, compact)).toMatchObject({
      results: [{ id: 'O-old' }],
      meaningSearch: 'not-needed',
    });
    expect(
      await searchBrainCompact(env.tempDir, { ...compact, dateStart: '2026-04-01' }),
    ).toMatchObject({ results: [{ id: 'O-near' }], meaningSearch: 'used' });
    for (const only of [{ types: ['semantic' as const] }, { tiers: ['long' as const] }])
      expect(await retrieveWithBudget(env.tempDir, query, 500, only)).toMatchObject({
        entries: [{ id: 'O-near' }],
        meaningSearch: 'used',
      });
  });

  it('session context says that it holds whole matches only', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { getSessionMemoryContext } = await import('../session-memory.js');
    for (const scope of [undefined, { type: 'epic', rootTaskId: 'T5149' }])
      expect(await getSessionMemoryContext(env.tempDir, scope)).toMatchObject({
        recentObservations: [{ id: 'O-sweep' }],
        meaningSearch: 'exact-only',
      });
    expect(state.loads).toEqual([]);
  });

  it('similar entries come from the vectors, whatever the words find', async () => {
    await observe('O-lock', 'First', undefined, { narrative: 'Ledger rotation lock' });
    await observe('O-lock-too', 'Second', undefined, { narrative: 'Ledger rotation lock again' });
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const similar = (entryId: string) => heard(() => memoryReasonSimilar({ entryId }, env.tempDir));
    expect(await similar('O-lock')).toMatchObject({
      answer: { data: { results: [{ id: 'O-sweep' }], total: 1, meaningSearch: 'used' } },
      reasons: [],
    });
    state.embedding = { enabled: false };
    expect(await similar('O-lock')).toMatchObject({
      answer: { data: { results: [{ id: 'O-lock-too' }], total: 1, meaningSearch: 'disabled' } },
      reasons: ['brain.embedding.enabled is false'],
    });
    const { reasonSimilar } = await import('../brain-reasoning.js');
    expect(await reasonSimilar('O-lock', env.tempDir)).toMatchObject([
      { id: 'O-lock-too', byWords: true },
    ]);
  });

  it('marks a similar entry that only the words found, though the vectors were used', async () => {
    await observe('O-lock', 'First', 0, { narrative: 'Ledger rotation lock' });
    await observe('O-lock-too', 'Second', undefined, { narrative: 'Ledger rotation lock again' });
    const similar = () => memoryReasonSimilar({ entryId: 'O-lock' }, env.tempDir);
    expect(await similar()).toMatchObject({
      data: { results: [{ id: 'O-lock-too', byWords: true }], total: 1, meaningSearch: 'used' },
    });
    await observe('O-near', 'Third', 0.1);
    const byMeaning = await similar();
    expect(byMeaning).toMatchObject({ data: { results: [{ id: 'O-near' }], total: 1 } });
    expect(JSON.stringify(byMeaning)).not.toContain('byWords');
  });

  it('a write never loads the model, and says that it compared without it', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    // Opening the store used to register a provider about now, so a later write loaded it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { checkDuplicates } = await import('../../tasks/duplicate-detector.js');
    const { verifyCandidate } = await import('../extraction-gate.js');
    const task = { id: 'T1', title: 'Paint the folder', description: '', status: 'pending' };
    const accessor = { queryTasks: async () => ({ tasks: [task], total: 1 }) };
    const add = () =>
      checkDuplicates(
        'Remove old worktrees',
        '',
        accessor as Parameters<typeof checkDuplicates>[2],
        [],
        env.tempDir,
      );
    const store = () =>
      verifyCandidate(env.tempDir, {
        text: 'Stale worktrees are removed by the janitor every night',
        memoryType: 'semantic',
        tier: 'short',
        confidence: 0.9,
        source: 'transcript',
        sourceConfidence: 'agent',
      });
    const notLoaded = { vectorUnavailable: 'no embedding model is loaded in this process' };
    expect(await add()).toMatchObject({ shouldReject: false, ...notLoaded });
    expect(await store()).toMatchObject({ action: 'stored', ...notLoaded });
    state.embedding = { enabled: false };
    const disabled = { vectorUnavailable: 'brain.embedding.enabled is false' };
    expect(await add()).toMatchObject(disabled);
    expect(await store()).toMatchObject(disabled);
    expect(state.loads).toEqual([]);
  });

  it('a long-running host registers a provider, uses the vectors and says so', async () => {
    process.env['CLEO_BRAIN_WRITER_THREAD'] = '1';
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { isEmbeddingAvailable } = await import('../brain-embedding.js');
    await vi.waitFor(() => expect(isEmbeddingAvailable()).toBe(true), { timeout: 5000 });
    for (const query of ['stale worktrees', OTHER_WORDS]) {
      const data = await find(query);
      expect(data).toMatchObject({ results: [{ id: 'O-sweep' }], meaningSearch: 'used' });
      // Ranked with the others, as before.
      expect(data.results[0]).not.toHaveProperty('byMeaning');
    }
    expect((await find(OTHER_WORDS, { includeHistory: true })).meaningSearch).toBe('unsupported');
    expect(await memorySearchHybrid({ query: 'stale worktrees' }, env.tempDir)).toMatchObject({
      data: { results: [{ id: 'O-sweep', sources: ['fts', 'vec'] }], meaningSearch: 'used' },
    });
    // Nobody asks there whether the words were enough, so nothing is counted.
    const { searchSimilarAfterWords } = await import('../brain-similarity.js');
    const enough = vi.fn(() => true);
    expect(await searchSimilarAfterWords('janitor', env.tempDir, 5, enough)).toMatchObject({
      status: 'used',
      results: [{ id: 'O-sweep' }],
    });
    expect(enough).not.toHaveBeenCalled();
  });

  it('a long-running host names the true reason when it answers from words', async () => {
    process.env['CLEO_BRAIN_WRITER_THREAD'] = '1';
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    const { isEmbeddingAvailable } = await import('../brain-embedding.js');
    await vi.waitFor(() => expect(isEmbeddingAvailable()).toBe(true), { timeout: 5000 });
    const hybrid = () => heard(() => memorySearchHybrid({ query: 'janitor' }, env.tempDir));
    state.loadError = 'broken model file';
    expect(await hybrid()).toMatchObject({
      answer: { data: { results: [{ id: 'O-sweep' }], meaningSearch: 'failed' } },
      reasons: ['the embedding provider returned no vector'],
    });
    rmSync(join(state.cacheDir, 'Xenova', 'all-MiniLM-L6-v2', 'tokenizer.json'));
    expect(await hybrid()).toMatchObject({
      answer: { data: { results: [{ id: 'O-sweep' }], meaningSearch: 'model-not-cached' } },
      reasons: ['the embedding model is not on this machine'],
    });
    state.embedding = { enabled: false };
    expect(await hybrid()).toMatchObject({
      answer: { data: { meaningSearch: 'disabled' } },
      reasons: ['brain.embedding.enabled is false'],
    });
  });
});
