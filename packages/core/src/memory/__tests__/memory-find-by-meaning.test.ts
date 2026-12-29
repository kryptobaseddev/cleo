/**
 * `memory find` in a one-shot process searches the stored vectors when the words
 * find too little, and says what became of it (T16150).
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
import { memoryFind } from '../engine-compat.js';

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
  row: { createdAt?: string; invalidAt?: string } = {},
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

  it('leaves a long-running host as it was', async () => {
    await observe('O-sweep', 'The janitor removes stale worktrees', 0);
    process.env['CLEO_BRAIN_WRITER_THREAD'] = '1';
    expect(await find('stale worktrees')).not.toHaveProperty('meaningSearch');
  });
});
