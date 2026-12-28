/**
 * Broad `memory find` terms are ranked and capped with a truncation notice,
 * and `memory decision-find --epic` scopes decisions to an epic (T14930).
 *
 * @task T14930
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrainCompactHit, SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  memoryDecisionFind,
  memoryDecisionStore,
  memoryFind,
  memoryObserve,
  rankAndCapFindHits,
} from '../engine-compat.js';

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  // An empty main brain of its own, so only the seeded rows can match.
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

describe('memory find caps a broad term (T14930)', () => {
  beforeEach(async () => {
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(env.tempDir);
    for (let n = 1; n <= 6; n++) {
      await accessor.addObservation({
        id: `O-rel${n}`,
        type: 'discovery',
        title: n === 6 ? 'release train notes' : `note ${n}`,
        narrative: `the release run ${n} went fine`,
        sourceType: 'manual',
      });
    }
  });

  it('ranks title matches first, cuts to the limit and says how many matched', async () => {
    const result = await memoryFind(
      { query: 'release', limit: 3, tables: ['observations'] },
      env.tempDir,
    );
    expect(result.success).toBe(true);
    const data = result.data as SearchBrainCompactResult;
    expect(data.results).toHaveLength(3);
    expect(data.results[0]?.id).toBe('O-rel6');
    expect(data.truncated).toMatchObject({ shown: 3 });
    expect(data.truncated?.matched).toBeGreaterThan(3);
    expect(data.truncated?.notice).toContain('--limit');
    expect(data.total).toBe(data.truncated?.matched);
  });

  it('returns every match with no notice when they fit the limit', async () => {
    const result = await memoryFind(
      { query: 'release', limit: 0, tables: ['observations'] },
      env.tempDir,
    );
    const data = result.data as SearchBrainCompactResult;
    expect(data.results.map((h: BrainCompactHit) => h.id).sort()).toEqual([
      'O-rel1',
      'O-rel2',
      'O-rel3',
      'O-rel4',
      'O-rel5',
      'O-rel6',
    ]);
    expect(data.truncated).toBeUndefined();
  });

  it('ranks and cuts hits when several sources overflow together', async () => {
    // The main brain overflows too: four global rows, one naming the query.
    for (const text of [
      'release gate held',
      'the release went out',
      'a release ran',
      'release ok',
    ]) {
      const saved = await memoryObserve(
        {
          text,
          title: text === 'release gate held' ? 'release gate held' : 'global note',
          scope: 'global',
        },
        env.tempDir,
      );
      expect(saved.success).toBe(true);
    }
    const result = await memoryFind(
      { query: 'release', limit: 3, tables: ['observations'] },
      env.tempDir,
    );
    const data = result.data as SearchBrainCompactResult;
    expect(data.results).toHaveLength(3);
    // The ranking window includes all six project and four global hits.
    expect(data.truncated?.matched).toBe(10);
    expect(data.total).toBe(10);
    // The two title matches outrank every body-only hit, whichever source.
    expect(
      data.results
        .slice(0, 2)
        .map((h) => h.title)
        .sort(),
    ).toEqual(['release gate held', 'release train notes']);
    expect(data.truncated?.notice).toContain('0 = up to 1000');
  });
});

it.each([
  25, 50, 300,
])('keeps the same recovery lesson and ranking prefix behind %i short hits (T15733 T15737)', async (count) => {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(env.tempDir);
  const query = 'Axiom lead recovery';
  // Short, repeated body matches outscore the longer lesson in full-text
  // search. Only the lesson has the exact phrase in its title.
  for (let i = 0; i < count; i++) {
    await accessor.addObservation({
      id: 'O-older' + i,
      type: 'discovery',
      title: 'Axiom recovery for lead ' + i,
      narrative: query,
      sourceType: 'manual',
    });
  }
  const lesson = await accessor.addObservation({
    id: 'O-current',
    type: 'lesson',
    title: query + ' after a restart',
    narrative: 'Inspect the current checkpoint. ' + 'Earlier context. '.repeat(100),
    sourceType: 'manual',
  });

  const pages: string[][] = [];
  for (const limit of [5, 10, 25, 5, 1, 25]) {
    const result = await memoryFind({ query, limit, compact: limit < 10 }, env.tempDir);
    expect(result.success).toBe(true);
    const data = result.data as SearchBrainCompactResult;
    expect(data.results).toHaveLength(limit);
    expect(data.tokensEstimated).toBe(limit * 50);
    pages.push(data.results.map((hit) => hit.id));
  }
  const wide = pages[2]!;
  expect(wide[0]).toBe(lesson.id);
  for (const page of pages) expect(page).toEqual(wide.slice(0, page.length));
  expect(await accessor.getObservation(lesson.id)).toEqual(lesson);
});

describe('partial project matches (T15269)', () => {
  beforeEach(async () => {
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(env.tempDir);
    for (const n of [1, 2, 3]) {
      await accessor.addObservation({
        id: 'O-probe' + n,
        type: 'discovery',
        title: 'Satellite ' + n,
        narrative: 'Docking procedures',
        sourceType: 'agent',
        agent: n === 1 ? 'east' : 'west',
      });
    }
  });

  it('applies the same partial opt-in before returning hits from the facade, SDK and compact reader', async () => {
    const { Cleo } = await import('../../cleo.js');
    const { searchBrain } = await import('../../brain-tools/brain-search.js');
    const { searchBrainCompact } = await import('../retrieval/search.js');
    const api = Cleo.forProject(env.tempDir).memory;
    for (const includePartial of [undefined, true]) {
      const params = {
        query: 'satellite nonexistentword',
        tables: ['observations' as const],
        ...(includePartial ? { includePartial } : {}),
      };
      const compact = await searchBrainCompact(env.tempDir, params);
      const sdk = await searchBrain.invoke({ projectRoot: env.tempDir, params });
      const facade = await api.find(params);
      const cli = await memoryFind(params, env.tempDir);
      expect(cli.success).toBe(true);
      expect(compact).toMatchObject({
        total: includePartial ? 3 : 0,
        tokensEstimated: includePartial ? 150 : 0,
        partialMatches: { atLeast: 3, included: !!includePartial, parameter: 'includePartial' },
      });
      expect(compact.results).toHaveLength(includePartial ? 3 : 0);
      for (const result of [sdk.result, facade, cli.data] as SearchBrainCompactResult[]) {
        expect(result.partialMatches).toEqual(compact.partialMatches);
        expect(result.results.map((r) => r.id)).toEqual(compact.results.map((r) => r.id));
      }
    }
  });

  it('keeps body and prefix matches, filters before disclosing partials and allows explicit history', async () => {
    const find = async (options: Partial<Parameters<typeof memoryFind>[0]>) => {
      const r = await memoryFind(
        { query: 'satellite nonexistentword', tables: ['observations'], ...options },
        env.tempDir,
      );
      expect(r.success).toBe(true);
      return r.data as SearchBrainCompactResult;
    };
    expect((await find({ query: 'dock proced' })).results).toHaveLength(3);
    expect((await find({ query: 'satellite' })).results).toHaveLength(3);
    expect(await find({ agent: 'nobody' })).not.toHaveProperty('partialMatches');
    expect(await find({ dateEnd: '1990-01-01' })).not.toHaveProperty('partialMatches');
    expect(await find({ agent: 'east' })).toMatchObject({
      results: [],
      total: 0,
      partialMatches: { atLeast: 1, included: false },
    });
    const history = await find({ includeHistory: true, includePartial: true, limit: 0 });
    expect(history.results).toHaveLength(3);
    expect(history.results.every((hit) => hit.partial)).toBe(true);
  });

  it.each([
    true,
    false,
  ])('ranks a full owner body before partial titles, compact=%s', async (compact) => {
    const query = 'satellite vestibule';
    const owner = await memoryObserve(
      { title: 'Operations', text: 'The satellite vestibule is sealed.', scope: 'global' },
      env.tempDir,
    );
    expect(owner.success).toBe(true);
    for (const includePartial of [false, true]) {
      const r = await memoryFind({ query, compact, includePartial, limit: 2 }, env.tempDir);
      expect(r.success).toBe(true);
      const data = r.data as SearchBrainCompactResult;
      expect(data.results[0]).toMatchObject({ scope: 'global', title: 'Operations' });
      expect(data.results).toHaveLength(includePartial ? 2 : 1);
      expect(data.partialMatches).toMatchObject({
        atLeast: 3,
        included: includePartial,
        flag: '--include-partial',
        parameter: 'includePartial',
      });
      if (includePartial)
        expect(data.results[1]).toMatchObject({ partial: true, type: 'observation' });
      else expect(data.truncated).toBeUndefined();
    }
  });

  it('recovers regular plural queries only with all terms and a complete singular token', async () => {
    const find = async (query: string) => {
      const r = await memoryFind({ query, tables: ['observations'] }, env.tempDir);
      expect(r.success).toBe(true);
      return (r.data as SearchBrainCompactResult).results;
    };
    const hits = await find('satellites docking');
    expect(hits).toHaveLength(3);
    expect(hits.every((r) => !r.partial)).toBe(true);
    expect(await find('satellites missingword')).toHaveLength(0);
    expect(await find('satellites')).toHaveLength(0);
    expect(await find('satellite docks')).toHaveLength(0);
    expect(await find('satellite1s docking')).toHaveLength(0);
  });

  it('discloses OR-only document matches alongside project fallback without burying a lesson', async () => {
    const { createAttachmentStore } = await import('../../store/attachment-store.js');
    const store = createAttachmentStore();
    for (const slug of ['one', 'two', 'three']) {
      const bytes = Buffer.from('Satellite procedures and status ' + slug);
      await store.put(
        bytes,
        { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
        'task',
        'T101',
        'test',
        env.tempDir,
        { slug, type: 'plan' },
      );
    }
    const find = async (query: string, includePartial = false, limit = 2) => {
      const r = await memoryFind(
        { query, includePartial, limit, tables: ['observations', 'docs'] },
        env.tempDir,
      );
      expect(r.success).toBe(true);
      return r.data as SearchBrainCompactResult;
    };
    const miss = 'satellite vestibule';
    expect(await find(miss)).toMatchObject({
      results: [],
      total: 0,
      tokensEstimated: 0,
      partialMatches: { atLeast: 6, included: false },
    });
    const all = await find(miss, true, 0);
    expect(all.results).toHaveLength(6);
    expect(all.results.every((r) => r.partial)).toBe(true);
    expect((await find(miss, true, 1)).results[0]).toMatchObject({
      type: 'observation',
      partial: true,
    });
    // Body matches and single words still work with the same docs index.
    for (const query of ['satellite status', 'status']) {
      const hits = await find(query);
      expect(hits.results).toHaveLength(2);
      expect(hits.results.every((r) => r.type === 'doc' && !r.partial)).toBe(true);
    }
  });

  it('records only emitted project ids after the final cap', async () => {
    const { settleBackgroundOps } = await import('../../store/background-ops.js');
    const { getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    const query = 'satellite missingword';
    const strict = await memoryFind({ query, limit: 1 }, env.tempDir);
    expect(strict.data).toMatchObject({ results: [], total: 0, tokensEstimated: 0 });
    const wide = await memoryFind(
      { query, includePartial: true, compact: true, limit: 1 },
      env.tempDir,
    );
    const emitted = (wide.data as SearchBrainCompactResult).results;
    expect(emitted).toHaveLength(1);
    expect(await settleBackgroundOps(5000)).toBe(0);
    const rows = getBrainNativeDb(env.tempDir)
      ?.prepare('SELECT entry_ids FROM main.brain_retrieval_log WHERE query = ?')
      .all(query);
    expect(rows).toEqual([{ entry_ids: JSON.stringify([emitted[0]?.id]) }]);
  });
});

it.each([
  false,
  true,
])('keeps a full owner body reachable among document ties, compact=%s (T15296)', async (compact) => {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const store = createAttachmentStore();
  const query = 'worker mailbox';
  for (let i = 0; i < 12; i++) {
    const bytes = Buffer.from(`The worker mailbox received message ${i}.`);
    await store.put(
      bytes,
      { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
      'task',
      'T101',
      'test',
      env.tempDir,
      { slug: `record-${i}`, type: 'plan' },
    );
  }
  const save = await memoryObserve(
    {
      title: 'Check the session',
      text: 'Check the worker mailbox lease at startup.',
      scope: 'global',
      type: 'lesson',
    },
    env.tempDir,
  );
  expect(save.success).toBe(true);
  const find = async (limit: number) => {
    const result = await memoryFind(
      { query, limit, compact, tables: ['observations', 'docs'] },
      env.tempDir,
    );
    expect(result.success).toBe(true);
    return result.data as SearchBrainCompactResult;
  };
  const page = await find(5);
  expect(page.results[0]?.type).toBe('doc');
  expect(page.results[1]).toMatchObject({
    scope: 'global',
    type: 'observation',
    title: 'Check the session',
  });
  expect(page.results.every((hit) => !hit.partial)).toBe(true);
  expect(page.tokensEstimated).toBe(250);
  expect(page.truncated?.shown).toBe(5);
  const all = await find(0);
  expect(all.results).toHaveLength(13);
  expect(page.results.map((h) => h.id)).toEqual(all.results.slice(0, 5).map((h) => h.id));
  expect((await find(1)).results[0]?.id).toBe(page.results[0]?.id);
  const docs = await memoryFind({ query, compact, tables: ['docs'], limit: 5 }, env.tempDir);
  expect((docs.data as SearchBrainCompactResult).results.every((h) => h.type === 'doc')).toBe(true);
});

it.each([
  ['HOLD the release plan', 'STOP the release plan'],
  ['HOLD the release until the plan is approved', 'STOP the release, the plan is wrong'],
  ['HOLD: do not act on the plan for this release', 'STOP the plan before release'],
  ['HOLD release-plan until review', 'STOP the release-plan'],
])('keeps "%s" and "%s" ahead of an inferred document name (T16075)', async (hold, stop) => {
  const { createAttachmentStore } = await import('../../store/attachment-store.js');
  const bytes = Buffer.from('Instructions for the next version.');
  await createAttachmentStore().put(
    bytes,
    { kind: 'blob', storageKey: '', mime: 'text/markdown', size: bytes.length },
    'task',
    'T101',
    'test',
    env.tempDir,
    { slug: 'release-plan', type: 'plan' },
  );
  const query = 'release plan';
  const decision = await memoryDecisionStore(
    { decision: hold, rationale: 'Await independent review' },
    env.tempDir,
  );
  expect(decision.success).toBe(true);
  const observation = await memoryObserve(
    { title: stop, text: 'The release plan is on hold.', scope: 'project' },
    env.tempDir,
  );
  expect(observation.success).toBe(true);
  const find = async (tables: string[], limit = 1) => {
    const result = await memoryFind({ query, tables, limit, compact: true }, env.tempDir);
    expect(result.success).toBe(true);
    return (result.data as SearchBrainCompactResult).results.map((hit) => hit.type);
  };
  expect(await find(['docs'])).toEqual(['doc']);
  expect(await find(['decisions', 'docs'])).toEqual(['decision']);
  expect(await find(['observations', 'docs'])).toEqual(['observation']);
  const all = ['decisions', 'observations', 'docs'];
  expect(await find(all)).toEqual(['decision']);
  expect(await find(all, 3)).toEqual(['decision', 'observation', 'doc']);
});

it('keeps project evidence, direct titles and the best document ahead of an owner body tie (T15296)', () => {
  const doc = (id: string): BrainCompactHit => ({
    id,
    type: 'doc',
    title: 'Record',
    date: '2026-01-01',
  });
  const owner: BrainCompactHit = { ...doc('owner'), scope: 'global', type: 'observation' };
  const entries: BrainCompactHit[] = [
    doc('a'),
    doc('b'),
    { ...doc('local'), type: 'decision' },
    doc('c'),
    doc('d'),
    owner,
    { ...doc('exact'), title: 'worker mailbox' },
    { ...doc('partial'), title: 'worker mailbox', partial: true },
  ];
  const ids = (items: BrainCompactHit[], query = 'worker mailbox') =>
    rankAndCapFindHits(items, query, 10).results.map((h) => h.id);
  const mention = { ...doc('mention'), title: 'worker mailbox' };
  const current = { ...doc('current'), replaces: 'worker-mailbox' };
  const stop = { ...owner, title: 'STOP the worker mailbox' };
  expect(ids([current, stop])).toEqual(['owner', 'current']);
  const split = { ...stop, title: 'STOP the worker before using its mailbox' };
  const hold = { ...doc('hold'), type: 'decision' as const, title: 'HOLD the worker-mailbox' };
  expect(ids([split, current, hold])).toEqual(['hold', 'owner', 'current']);
  expect(ids([{ ...stop, title: 'STOP the worker' }, current])).toEqual(['current', 'owner']);
  expect(ids([owner, doc('a-b')], 'a b')).toEqual(['a-b', 'owner']);
  expect(ids([stop, current], 'worker-mailbox')).toEqual(['current', 'owner']);
  expect(ids([mention, current])).toEqual(['current', 'mention']);
  expect(ids([mention, current], 'worker mailbox?')).toEqual(['mention', 'current']);
  expect(ids(entries)).toEqual(['exact', 'a', 'b', 'local', 'c', 'owner', 'd', 'partial']);
  expect(ids(entries, 'worker')).toEqual([
    'exact',
    'a',
    'b',
    'local',
    'c',
    'd',
    'owner',
    'partial',
  ]);
  expect(ids([doc('x'), doc('y'), { ...owner, partial: true }])).toEqual(['x', 'y', 'owner']);
});

describe('memory decision-find --epic (T14930)', () => {
  beforeEach(async () => {
    const createdAt = new Date().toISOString();
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Epic one', type: 'epic', status: 'pending', createdAt },
      { id: 'T101', title: 'Child', parentId: 'T100', status: 'pending', createdAt },
      { id: 'T200', title: 'Other epic', type: 'epic', status: 'pending', createdAt },
    ]);
    for (const [taskId, text] of [
      ['T101', 'Use WAL for the queue store'],
      ['T200', 'Use WAL for the cache store'],
    ] as const) {
      const stored = await memoryDecisionStore(
        { decision: text, rationale: 'fewer lock waits', taskId },
        env.tempDir,
      );
      expect(stored.success).toBe(true);
    }
  });

  const decisionsOf = (data: unknown): string[] =>
    (data as { decisions: Array<{ decision: string }> }).decisions.map((d) => d.decision);

  it('keeps only decisions linked to the epic subtree, with and without a query', async () => {
    const withQuery = await memoryDecisionFind({ query: 'WAL', epicId: 'T100' }, env.tempDir);
    expect(decisionsOf(withQuery.data)).toEqual(['Use WAL for the queue store']);
    const noQuery = await memoryDecisionFind({ epicId: 'T100' }, env.tempDir);
    expect(decisionsOf(noQuery.data)).toEqual(['Use WAL for the queue store']);
    const unscoped = await memoryDecisionFind({ query: 'WAL' }, env.tempDir);
    expect(decisionsOf(unscoped.data)).toHaveLength(2);
  });

  it('refuses an epic that does not exist', async () => {
    const result = await memoryDecisionFind({ query: 'WAL', epicId: 'T999' }, env.tempDir);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_NOT_FOUND');
  });

  it('refuses an empty epic id instead of searching unscoped', async () => {
    const result = await memoryDecisionFind({ query: 'WAL', epicId: ' ' }, env.tempDir);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_INVALID_INPUT');
  });

  it('refuses a task that is not an epic, with a fix', async () => {
    const result = await memoryDecisionFind({ query: 'WAL', epicId: 'T101' }, env.tempDir);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_INVALID_INPUT');
    expect(result.error?.fix).toContain('T101');
  });
});
