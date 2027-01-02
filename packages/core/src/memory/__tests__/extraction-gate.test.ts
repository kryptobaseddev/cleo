/** Admission trust is explicit; capture labels confer no authority (T15149). */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureProjectScope, worktreeScope } from '../../project-scope.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
} from '../../store/dual-scope-db.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import * as brain from '../../store/memory-sqlite.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import * as embedding from '../brain-embedding.js';
import * as similarity from '../brain-similarity.js';
import * as backfill from '../embedding-backfill.js';
import { type MemoryCandidate, verifyAndStore, verifyCandidate } from '../extraction-gate.js';
import * as graph from '../graph-auto-populate.js';

let directory: string;
let project: string;
const text = 'A learning candidate preserves source evidence independently of capture mode';
const candidate: MemoryCandidate = {
  text,
  source: 'manual',
  confidence: 0.8,
  memoryType: 'semantic',
  tier: 'short',
  sourceConfidence: 'agent',
};
const comparisons = [
  {
    label: 'potential duplicate',
    distance: 0.1,
    previous: 'Related claim',
    current: text,
    reason: 'potential-duplicate',
  },
  {
    label: 'potential contradiction',
    distance: 0.2,
    previous: 'Always require complete evidence before deployment',
    current: 'Never require complete evidence before deployment',
    reason: 'potential-contradiction',
  },
  {
    label: 'similar but distinct',
    distance: 0.2,
    previous: 'Always require complete evidence before deployment',
    current: 'Always require complete evidence before deployment with cursor coverage',
    reason: 'similar-but-distinct',
  },
] as const;

function scoped<T>(run: () => Promise<T>) {
  return worktreeScope.run(captureProjectScope(project, undefined), run);
}

beforeEach(async () => {
  const sandbox = process.env.CLEO_TEST_ALLOWED_DB_ROOTS;
  if (!sandbox) throw new Error('Admission fixtures require the standard Vitest sandbox');
  expect(basename(sandbox)).toMatch(/^cleo-vitest-fork-/);
  expect(existsSync(join(sandbox, '.cleo-test-sandbox'))).toBe(true);
  expect(process.env.CLEO_TEST_ALLOW_PROJECT_DB).toBeUndefined();
  expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  directory = mkdtempSync(join(tmpdir(), 'cleo-admission-labels-'));
  const nested = relative(sandbox, directory);
  expect(isAbsolute(nested)).toBe(false);
  expect(nested).not.toMatch(/^\.\.(?:[/\\]|$)/);
  project = join(directory, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  mkdirSync(join(directory, 'home'));
  vi.stubEnv('CLEO_HOME', join(directory, 'home'));
  vi.stubEnv('CLEO_ROOT', project);
  vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
  // Deterministic comparison boundary: the gate, hash lookup and writes remain native.
  vi.spyOn(embedding, 'isEmbeddingAvailable').mockReturnValue(true);
  vi.spyOn(similarity, 'searchSimilarWithStatus').mockResolvedValue({
    results: [
      { id: 'L-related', distance: 0.1, type: 'learning', title: 'Related', text: 'Related claim' },
    ],
  });
  vi.spyOn(backfill, 'scheduleEmbedding').mockImplementation(() => {});
  vi.spyOn(graph, 'upsertGraphNode').mockResolvedValue();
  await brain.getBrainDb(project);
  const native = brain.getBrainNativeDb(project);
  if (!native) throw new Error('Synthetic admission store did not open');
  const global = getDualScopeNativeDb(await openDualScopeDb('global'));
  for (const [db, path] of [
    [native, join(project, '.cleo', 'cleo.db')],
    [global, join(directory, 'home', 'cleo.db')],
  ] as const) {
    expect(db.prepare('PRAGMA database_list').all()).toContainEqual(
      expect.objectContaining({ name: 'main', file: path }),
    );
  }
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  _resetDualScopeDbCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe('memory admission labels', () => {
  it.each(comparisons)('keeps manual confidence 0.2 pending despite $label', async (comparison) => {
    vi.mocked(similarity.searchSimilarWithStatus).mockResolvedValue({
      results: [
        {
          id: 'L-related',
          distance: comparison.distance,
          type: 'learning',
          title: 'Related',
          text: comparison.previous,
        },
      ],
    });
    const result = await scoped(() =>
      verifyCandidate(project, {
        ...candidate,
        text: comparison.current,
        confidence: 0.2,
      }),
    );
    expect(result, `${comparison.label}: ${result.reason}`).toMatchObject({
      action: 'pending',
      id: null,
      reason: expect.stringContaining('below minimum'),
    });
    expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
  });

  it.each([
    'owner',
    'task-outcome',
  ] as const)('keeps low confidence pending with trusted:false and %s comparison context', async (sourceConfidence) => {
    const result = await scoped(() =>
      verifyCandidate(project, {
        ...candidate,
        confidence: 0.2,
        trusted: false,
        sourceConfidence,
      }),
    );
    expect(result).toMatchObject({ action: 'pending', id: null });
    expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
  });

  it.each(comparisons)('keeps confidence 0.4 eligible for $label review', async (comparison) => {
    vi.mocked(similarity.searchSimilarWithStatus).mockResolvedValue({
      results: [
        {
          id: 'L-related',
          distance: comparison.distance,
          type: 'learning',
          title: 'Related',
          text: comparison.previous,
        },
      ],
    });
    const result = await scoped(() =>
      verifyCandidate(project, {
        ...candidate,
        text: comparison.current,
        confidence: 0.4,
      }),
    );
    expect(result).toMatchObject({
      action: 'stored',
      id: null,
      reason: expect.stringContaining(comparison.reason),
    });
    expect(similarity.searchSimilarWithStatus).toHaveBeenCalledWith(comparison.current, project, 5);
  });

  it('keeps noise and exact-hash citation ordering ahead of low confidence', async () => {
    await scoped(async () => {
      expect(
        await verifyCandidate(project, {
          ...candidate,
          title: 'Task start: low-confidence noise',
          confidence: 0.2,
        }),
      ).toEqual({ action: 'rejected', id: null, reason: 'noise-prefix' });
      const accessor = await getBrainAccessor(project);
      await accessor.addLearning({
        id: 'L-confidence-order',
        insight: text,
        source: 'historical',
        confidence: 0.8,
        citationCount: 5,
        contentHash: createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 16),
      });
      expect(await verifyCandidate(project, { ...candidate, confidence: 0.2 })).toMatchObject({
        action: 'merged',
        id: 'L-confidence-order',
        reason: expect.stringContaining('hash match, so not compared by meaning'),
      });
      expect(await accessor.getLearning('L-confidence-order')).toMatchObject({
        confidence: 0.8,
        citationCount: 6,
      });
      expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
    });
  });

  it('says why it could not compare by meaning (T16150)', async () => {
    expect(
      await scoped(() => verifyCandidate(project, { ...candidate, confidence: 0.2 })),
    ).toMatchObject({
      action: 'pending',
      reason: expect.stringContaining('compared by content hash only, not by meaning'),
    });
    vi.mocked(similarity.searchSimilarWithStatus).mockResolvedValue({
      results: [],
      unavailable: 'sqlite-vec extension not loaded',
    });
    expect(await scoped(() => verifyCandidate(project, candidate))).toEqual({
      action: 'stored',
      id: null,
      reason: 'verified-new',
      vectorUnavailable: 'sqlite-vec extension not loaded',
    });
  });

  it('does not skip comparison for the manual capture label', async () => {
    const result = await scoped(() => verifyCandidate(project, candidate));
    expect(result).toMatchObject({ action: 'stored', candidateIds: ['L-related'] });
    expect(similarity.searchSimilarWithStatus).toHaveBeenCalledWith(text, project, 5);
  });

  it.each([
    'owner',
    'task-outcome',
  ] as const)('explicit trusted:false wins over manual and %s confidence', async (sourceConfidence) => {
    const result = await scoped(() =>
      verifyCandidate(project, {
        ...candidate,
        sourceConfidence,
        trusted: false,
      }),
    );
    expect(result).toMatchObject({ action: 'stored', candidateIds: ['L-related'] });
    expect(similarity.searchSimilarWithStatus).toHaveBeenCalledOnce();
  });

  it('retains explicit trusted:true comparison bypass while enforcing noise and confidence', async () => {
    await scoped(async () => {
      expect(
        await verifyCandidate(project, { ...candidate, source: 'diff', trusted: true }),
      ).toEqual({ action: 'stored', id: null, reason: 'verified-new' });
      expect(
        await verifyCandidate(project, { ...candidate, trusted: true, confidence: 0.2 }),
      ).toMatchObject({ action: 'pending', id: null });
      expect(
        await verifyCandidate(project, { ...candidate, trusted: true, title: 'Task start: noise' }),
      ).toEqual({ action: 'rejected', id: null, reason: 'noise-prefix' });
      expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
    });
  });

  it.each([
    'owner',
    'task-outcome',
  ] as const)('retains the supported %s comparison bypass when trust is unspecified', async (sourceConfidence) => {
    const result = await scoped(() =>
      verifyCandidate(project, {
        ...candidate,
        source: 'task-completion',
        sourceConfidence,
      }),
    );
    expect(result).toEqual({ action: 'stored', id: null, reason: 'verified-new' });
    expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
  });

  it('keeps exact-hash citations and refuses unavailable required storage even for explicit trust', async () => {
    await scoped(async () => {
      const accessor = await getBrainAccessor(project);
      await accessor.addLearning({
        id: 'L-prior',
        insight: text,
        source: 'historic',
        confidence: 0.8,
        contentHash: createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 16),
        citationCount: 3,
      });
      expect(await verifyCandidate(project, { ...candidate, trusted: true })).toMatchObject({
        action: 'merged',
        id: 'L-prior',
      });
      expect(await accessor.getLearning('L-prior')).toMatchObject({ citationCount: 4 });
      vi.spyOn(brain, 'getBrainNativeDb').mockReturnValueOnce(null);
      expect(
        await verifyCandidate(project, {
          ...candidate,
          text: 'Different candidate',
          trusted: true,
        }),
      ).toMatchObject({
        action: 'rejected',
        id: null,
        reason: expect.stringContaining('E_DEDUP_STORAGE_UNAVAILABLE'),
      });
      expect(await accessor.findLearnings()).toHaveLength(1);
      expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
    });
  });

  it('admitting explicit comparison trust does not verify learning, observation or pattern captures', async () => {
    await scoped(async () => {
      const accessor = await getBrainAccessor(project);
      for (const memoryType of ['semantic', 'episodic', 'procedural'] as const) {
        const result = await verifyAndStore(project, {
          ...candidate,
          text: `${text}: ${memoryType}`,
          memoryType,
          trusted: true,
        });
        expect(result.action).toBe('stored');
        if (!result.id) throw new Error('Admitted fixture did not persist');
        const row =
          memoryType === 'semantic'
            ? await accessor.getLearning(result.id)
            : memoryType === 'procedural'
              ? await accessor.getPattern(result.id)
              : await accessor.getObservation(result.id);
        expect(row).toMatchObject({ sourceConfidence: 'agent', verified: false });
      }
      expect(similarity.searchSimilarWithStatus).not.toHaveBeenCalled();
      const global = getDualScopeNativeDb(await openDualScopeDb('global'));
      for (const table of ['brain_learnings', 'brain_patterns', 'brain_observations']) {
        expect(global.prepare(`SELECT id FROM main.${table}`).all()).toEqual([]);
      }
    });
  });
});
