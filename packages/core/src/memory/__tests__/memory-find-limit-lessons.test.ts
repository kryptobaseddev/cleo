/**
 * `memory find --limit 0` returns every match (T14320), and lessons are
 * findable through `memory find` (T14321).
 *
 * @task T14320
 * @task T14321
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainCompactHit } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryFind, rankAndCapFindHits } from '../engine-compat.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cleo-memory-find-'));
  await mkdir(join(root, '.cleo'), { recursive: true });
  await mkdir(join(root, 'home'), { recursive: true });
  process.env['CLEO_DIR'] = join(root, '.cleo');
  // An empty main brain of its own, so only the seeded rows can match.
  process.env['CLEO_HOME'] = join(root, 'home');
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
  await rm(root, { recursive: true, force: true });
});

async function seed(
  rows: Array<{ id: string; type: 'lesson' | 'discovery'; title: string; narrative: string }>,
): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(root);
  for (const row of rows) await accessor.addObservation({ ...row, sourceType: 'manual' });
}

async function find(params: Parameters<typeof memoryFind>[0]): Promise<BrainCompactHit[]> {
  const result = await memoryFind(params, root);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return (result.data as { results: BrainCompactHit[] }).results;
}

describe('memory find --limit 0 (T14320)', () => {
  it('returns every match of 4 seeded rows, and --limit 3 returns 3', async () => {
    await seed(
      [1, 2, 3, 4].map((n) => ({
        id: `O-wt${n}`,
        type: 'discovery' as const,
        title: `worktree note ${n}`,
        narrative: `the worktree index leaked in run ${n}`,
      })),
    );
    const all = await find({ query: 'worktree', limit: 0 });
    expect(all.map((h) => h.id).sort()).toEqual(['O-wt1', 'O-wt2', 'O-wt3', 'O-wt4']);
    expect(await find({ query: 'worktree', limit: 3 })).toHaveLength(3);
  });
});

it('shows the scoped retry when documents fill a question page and hide a lesson (T15579)', () => {
  const query = 'How can I verify lead recovery in a fresh session?';
  const docs: BrainCompactHit[] = ['one', 'two'].map((id) => ({
    id,
    title: 'Project notes',
    type: 'doc',
    date: '2026-12-20',
  }));
  const lesson: BrainCompactHit = {
    id: 'O-owner',
    type: 'observation',
    title: 'Verify lead recovery',
    scope: 'global',
    partial: true,
    date: '2026-12-23',
  };
  const support = new Map([[lesson, 3]]);
  // Strict mode has filtered the partial hit. Opt-in keeps it after both docs.
  for (const pool of [docs, [...docs, lesson]]) {
    const page = rankAndCapFindHits(pool, query, 1, support);
    expect(page.results).toEqual(docs.slice(0, 1));
    expect(page.truncated?.notice).toContain('--type lesson --include-partial');
    expect(page.truncated?.notice).toContain('lessons=true');
    expect(page.truncated?.notice).toContain('includePartial=true');
    expect(JSON.stringify(page)).not.toContain(lesson.id);
  }
  expect(rankAndCapFindHits(docs, query, 1).truncated?.notice).not.toContain('--type lesson');
  expect(rankAndCapFindHits([...docs, lesson], query, 3, support).truncated).toBeUndefined();
});

describe('lessons through memory find (T14321)', () => {
  beforeEach(async () => {
    await seed([
      {
        id: 'O-rule',
        type: 'lesson',
        title: 'Stage explicit paths before every commit',
        narrative: 'A hook staged stray files into the index after a commit.',
      },
      {
        id: 'O-note',
        type: 'discovery',
        title: 'Explicit paths keep the index clean',
        narrative: 'A discovery, not a lesson row.',
      },
    ]);
  });

  it('a query naming the lesson type returns the lesson rows', async () => {
    const hits = await find({ query: 'lesson' });
    expect(hits.map((h) => h.id)).toContain('O-rule');
  });

  it('keeps literal results first, discloses fallback counts and labels opt-in hits', async () => {
    await seed([
      {
        id: 'O-strong',
        type: 'lesson',
        title: 'Keep explicit commit boundaries',
        narrative: 'Check the boundary and each explicit commit before merging.',
      },
    ]);
    const params = { query: 'explicit commit boundaries', lessons: true, compact: true };
    expect(await memoryFind(params, root)).toMatchObject({
      success: true,
      data: {
        results: [{ id: 'O-strong' }],
        total: 1,
        tokensEstimated: 50,
        partialMatches: { included: false, atLeast: 1, flag: '--include-partial' },
      },
    });
    const expanded = { ...params, includePartial: true };
    const hits = await find(expanded);
    expect(hits).toMatchObject([{ id: 'O-strong' }, { id: 'O-rule', partial: true }]);
    expect(hits[0]).not.toHaveProperty('partial');
    expect(await find({ ...expanded, limit: 1 })).toEqual(hits.slice(0, 1));
    expect(await find({ ...expanded, limit: 0 })).toEqual(hits);
  });

  it.each([
    'global',
    'project',
  ])('fails closed for partial recall when the %s store cannot open, then recovers', async (scope) => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
    const file = join(root, 'unavailable');
    await writeFile(file, '');
    const key = scope === 'global' ? 'CLEO_HOME' : 'CLEO_DIR';
    const original = process.env[key];
    const query = 'How should I stage explicit paths?';
    closeBrainDb();
    _resetDualScopeDbCache();
    process.env[key] = file;
    try {
      for (const lessons of [true, false]) {
        const result = await memoryFind(
          { query, lessons, includePartial: true },
          scope === 'project' ? join(root, 'nowhere') : root,
        );
        expect(result).toMatchObject({
          success: false,
          error: { code: 'E_BRAIN_SEARCH', message: expect.stringMatching(new RegExp(scope, 'i')) },
        });
        expect(result).not.toHaveProperty('data');
        expect(JSON.stringify(result)).not.toContain(root);
      }
    } finally {
      process.env[key] = original;
      closeBrainDb();
      _resetDualScopeDbCache();
    }
    for (const lessons of [true, false]) {
      const hits = await find({ query, lessons, includePartial: true });
      expect(hits.map((h) => h.id)).toContain('O-rule');
    }
  });

  it('keeps the legacy OR retry for ordinary searchBrain callers', async () => {
    const { searchBrain } = await import('../brain-search.js');
    await seed([
      {
        id: 'O-legacy',
        type: 'discovery',
        title: 'How to scan a tag',
        narrative: 'Scan the sample tag.',
      },
    ]);
    const query = 'How can I grow peppercorns?';
    const results = await searchBrain(root, query, { tables: ['observations'] });
    expect(results.observations.map((hit) => hit.id)).toContain('O-legacy');
    expect(await find({ query, includePartial: true })).toEqual([]);
  });

  it('can recover a current owner rule from a question without widening filtered reads', async () => {
    const { observeGlobalBrain } = await import('../global-brain.js');
    const { id } = await observeGlobalBrain({
      type: 'lesson',
      title: 'Check the packaging manifest before publishing',
      text: 'An obsolete manifest caused an empty distribution.',
    });
    const query = 'How should I verify the manifest for a new distribution?';
    for (const lessons of [true, false]) {
      const base = { query, lessons, compact: true };
      const strict = await memoryFind(base, root);
      expect(strict).toMatchObject({
        success: true,
        data: { results: [], total: 0, partialMatches: { included: false } },
      });
      const hits = await find({ ...base, includePartial: true });
      expect(hits[0]).toMatchObject({
        id,
        scope: 'global',
        partial: true,
        _next: expect.anything(),
      });
      expect(hits.filter((hit) => hit.id === id)).toHaveLength(1);
    }
    for (const filter of [
      { tables: ['docs'] },
      { tables: ['decisions'] },
      { tables: ['patterns'] },
      { agent: 'foreign' },
      { dateEnd: '1990-01-01' },
    ]) {
      expect(
        (await find({ query, ...filter, includePartial: true })).map((h) => h.id),
      ).not.toContain(id);
    }
  });

  it('does not infer support from substrings, filler, or repeated question terms', async () => {
    for (const query of [
      'How should I do it?',
      'How do I age a cache?',
      'commit commit?',
      'How can I fix an unrelated catalog?',
    ]) {
      expect(await find({ query, lessons: true, includePartial: true })).toEqual([]);
    }
    const [exact] = await find({ query: 'paths paths', lessons: true, includePartial: true });
    expect(exact?.id).toBe('O-rule');
    expect(exact?.partial).toBeUndefined();
  });

  it('refuses unsupported filters rather than searching both stores without them', async () => {
    for (const filter of [
      { agent: 'other' },
      { dateStart: '2020-01-01' },
      { tables: ['patterns'] },
    ]) {
      expect(await memoryFind({ query: 'commit', lessons: true, ...filter }, root)).toMatchObject({
        success: false,
        error: { code: 'E_INVALID_INPUT' },
      });
    }
  });

  it('does not return project observations on question framing alone', async () => {
    await seed([
      {
        id: 'O-filler',
        type: 'lesson',
        title: 'Use a staging server',
        narrative: 'Use this for testing.',
      },
    ]);
    const query = 'Which nautical unicorns use starlight to levitate?';
    for (const lessons of [true, false]) {
      expect(await find({ query, lessons, includePartial: true })).toEqual([]);
    }
  });

  it('--type lesson filters to lessons, matched on the rule and the why', async () => {
    expect((await find({ query: 'explicit', lessons: true })).map((h) => h.id)).toEqual(['O-rule']);
    expect((await find({ query: 'stray index', lessons: true })).map((h) => h.id)).toEqual([
      'O-rule',
    ]);
    expect(await find({ query: 'unrelated', lessons: true })).toEqual([]);
    expect((await find({ query: 'lessons', lessons: true })).map((h) => h.id)).toEqual(['O-rule']);
  });
});
