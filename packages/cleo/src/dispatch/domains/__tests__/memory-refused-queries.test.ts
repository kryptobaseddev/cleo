/**
 * SQLite refuses no query of any memory operation on a real store (T16914). Every operation of the
 * registry has a call here, so a new one cannot be left out, and no model is asked.
 *
 * @task T16914
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATIONS } from '@cleocode/contracts/dispatch/operations-registry.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const projectRootRef = { current: '/unset' };
vi.mock('../../../../../core/src/project-scope.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../../core/src/project-scope.js')>(
    '../../../../../core/src/project-scope.js',
  );
  return { ...actual, getProjectRoot: vi.fn(() => projectRootRef.current) };
});
vi.mock('../../../../../core/src/llm/role-executor.js', () => ({
  executeForRole: vi.fn(async () => null),
}));

import { recordRefusedQueries } from '../../../../../core/src/memory/__tests__/helpers/refused-queries.js';
import { computeBrainHealthDashboard } from '../../../../../core/src/memory/brain-health-dashboard.js';
import { getPlasticityStats } from '../../../../../core/src/memory/brain-stdp.js';
import { getDreamStatus } from '../../../../../core/src/memory/dream-cycle.js';
import {
  getPendingVerify,
  getTierStats,
  scanDuplicateEntries,
  setEntryTier,
} from '../../../../../core/src/memory/public-api.js';
import { getMemoryQualityReport } from '../../../../../core/src/memory/quality-feedback.js';
import { fetchSessionState } from '../../../../../core/src/memory/retrieval/build-retrieval-bundle.js';
import { getSessionMemoryContext } from '../../../../../core/src/memory/session-memory.js';
import { detectSupersession } from '../../../../../core/src/memory/temporal-supersession.js';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { getBrainAccessor } from '../../../../../core/src/store/memory-accessor.js';
import { closeBrainDb, getBrainDb } from '../../../../../core/src/store/memory-sqlite.js';
import { getNexusDb } from '../../../../../core/src/store/nexus-sqlite.js';
import { MemoryHandler } from '../memory.js';

/** Queries that are known to be refused, each with the task that repairs it. */
const KNOWN: ReadonlyArray<{ error: string; task: string }> = [];

type Call = [gateway: 'query' | 'mutate', operation: string, params?: Record<string, unknown>];

/** Stands for the run that the last `backfill.run` staged. */
const LAST_RUN = 'the last run';

/** One call or more for every operation, in an order in which each finds something. */
const CALLS: readonly Call[] = [
  [
    'mutate',
    'observe',
    { text: 'The build needs the lock', title: 'Build lock', type: 'discovery' },
  ],
  ['mutate', 'decision.store', { decision: 'Tag after CI', rationale: 'Safer', taskId: 'T001' }],
  ['mutate', 'pattern.store', { pattern: 'Draft first', context: 'Releases', type: 'workflow' }],
  [
    'mutate',
    'learning.store',
    { insight: 'CI is slow on Monday', source: 'test', confidence: 0.8 },
  ],
  ['mutate', 'link', { taskId: 'T001', entryId: 'O-one' }],
  ['mutate', 'usage.report', { memoryId: 'O-one', taskId: 'T001', used: true }],
  ['mutate', 'diary.write', { text: 'A quiet day', title: 'Diary' }],
  ['mutate', 'graph.add', { nodeId: 'concept:lock', nodeType: 'concept', label: 'lock' }],
  [
    'mutate',
    'graph.add',
    { fromId: 'observation:O-one', toId: 'concept:lock', edgeType: 'applies_to' },
  ],
  ['mutate', 'code.link', { memoryId: 'observation:O-one', codeSymbol: 'lockStore' }],
  ['mutate', 'code.auto-link'],
  [
    'mutate',
    'lesson.replace',
    { id: 'O-rule', text: 'Because it broke', title: 'Lock before copy' },
  ],
  ['mutate', 'lesson.retire', { id: 'O-old-rule', reason: 'No longer true' }],
  ['mutate', 'precompact-flush'],
  ['query', 'find', { query: 'build lock', includePartial: true }],
  ['query', 'find', { query: 'lock', lessons: true }],
  ['query', 'timeline', { anchor: 'O-one' }],
  ['query', 'fetch', { ids: ['O-one', 'D-one', 'L-one', 'P-one'] }],
  ['query', 'decision.find', { query: 'tag' }],
  ['query', 'decision.find', { taskId: 'T001' }],
  ['query', 'decision.get', { id: 'D-one' }],
  ['query', 'pattern.find', { query: 'draft' }],
  ['query', 'learning.find', { query: 'slow', minConfidence: 0.1, actionableOnly: false }],
  ['query', 'graph.show', { nodeId: 'observation:O-one' }],
  ['query', 'graph.neighbors', { nodeId: 'observation:O-one' }],
  ['query', 'graph.trace', { nodeId: 'observation:O-one' }],
  ['query', 'graph.related', { nodeId: 'observation:O-one' }],
  ['query', 'graph.context', { nodeId: 'observation:O-one' }],
  ['query', 'graph.stats'],
  ['query', 'reason.why', { taskId: 'T001' }],
  ['query', 'reason.similar', { entryId: 'O-one' }],
  ['query', 'search.hybrid', { query: 'build lock' }],
  ['query', 'quality'],
  ['query', 'code.links'],
  ['query', 'code.memories-for-code', { symbol: 'lockStore' }],
  ['query', 'code.for-memory', { memoryId: 'observation:O-one' }],
  ['query', 'doctor'],
  ['query', 'llm-status'],
  ['query', 'pending-verify', { minCitations: 0 }],
  ['query', 'bridge'],
  ...['O-one', 'D-one', 'P-one', 'L-one'].flatMap((id): Call[] => [
    ['query', 'promote-explain', { id }],
    ['mutate', 'verify', { id }],
  ]),
  ['query', 'digest'],
  ['query', 'recent'],
  ['query', 'recent', { type: 'discovery', tier: 'short', since: '30d' }],
  ['query', 'diary'],
  ['query', 'lessons'],
  ['query', 'watch', { limit: 5 }],
  ['query', 'sweep', { dryRun: true }],
  ['query', 'sweep', { status: true }],
  ['mutate', 'sweep', { dryRun: true }],
  ['mutate', 'backfill.run'],
  ['query', 'backfill.list'],
  ['mutate', 'backfill.approve', { runId: LAST_RUN }],
  ['mutate', 'backfill.rollback', { runId: LAST_RUN }],
  ['mutate', 'graph.remove', { nodeId: 'concept:lock' }],
];

describe('every memory operation on a real store (T16914)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    env = await createTestDb();
    projectRootRef.current = env.tempDir;
    closeBrainDb();
    await writeFile(
      join(env.tempDir, '.cleo', 'project-id'),
      'f3f0c0de-0000-4000-8000-000000000001\n',
    );
    await seedTasks(env.accessor, [{ id: 'T001', title: 'Work', type: 'task' }]);
    await getBrainDb(env.tempDir);
    await getNexusDb(env.tempDir);
    const brain = await getBrainAccessor(env.tempDir);
    const c = { qualityScore: 0.7, citationCount: 6 };
    const note = {
      type: 'discovery',
      narrative: 'the build takes the lock',
      sourceType: 'agent',
    } as const;
    await brain.addObservation({ id: 'O-one', title: 'Build lock one', ...note, ...c });
    for (const id of ['O-rule', 'O-old-rule'])
      await brain.addObservation({
        id,
        title: `Rule ${id}`,
        ...note,
        ...c,
        type: 'lesson',
      } as never);
    await brain.addDecision({
      id: 'D-one',
      type: 'technical',
      decision: 'Tag late',
      rationale: 'Safe',
      confidence: 'high',
      ...c,
    });
    await brain.addLearning({
      id: 'L-one',
      insight: 'CI is slow',
      source: 'test',
      confidence: 0.8,
      ...c,
    });
    await brain.addPattern({
      id: 'P-one',
      type: 'workflow',
      pattern: 'Draft',
      context: 'Releases',
      qualityScore: 0.7,
    });
    await brain.addPageNode({
      id: 'observation:O-one',
      nodeType: 'observation',
      label: 'Build lock one',
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeBrainDb();
    await env.cleanup();
  });

  it('has a call for every operation of the registry', () => {
    const called = new Set(CALLS.map(([gateway, operation]) => `${gateway} ${operation}`));
    const all = OPERATIONS.filter(({ domain }) => domain === 'memory');
    expect(all.length).toBeGreaterThan(40);
    expect(all.map((o) => `${o.gateway} ${o.operation}`).filter((o) => !called.has(o))).toEqual([]);
  });

  it('SQLite refuses only the known queries', async () => {
    const handler = new MemoryHandler();
    const refused: string[] = [];
    const failed: string[] = [];
    let lastRun: unknown;
    for (const [gateway, operation, given] of CALLS) {
      const params = given?.runId === LAST_RUN ? { ...given, runId: lastRun } : given;
      const call = await recordRefusedQueries(() => handler[gateway](operation, params));
      if (operation === 'backfill.run') lastRun = (call.result.data as { runId: string }).runId;
      for (const { error, sql } of call.refused)
        if (!KNOWN.some((known) => known.error === error))
          refused.push(`${operation}: ${error} in ${sql}`);
      if (!call.result.success)
        failed.push(`${operation}: ${call.result.error?.code} ${call.result.error?.message}`);
    }
    expect(refused).toEqual([]);
    expect(failed).toEqual([]);
  }, 120_000);

  it('nor of the commands that call the core themselves', async () => {
    const root = env.tempDir;
    const { refused } = await recordRefusedQueries(async () => {
      await computeBrainHealthDashboard(root); // cleo doctor --brain
      await getDreamStatus(root);
      await getPlasticityStats(root);
      await getMemoryQualityReport(root);
      await getTierStats(root);
      await setEntryTier('O-one', 'medium', 'promote');
      await scanDuplicateEntries();
      await getPendingVerify(root, { minCitations: 0 });
      await getSessionMemoryContext(root);
      await fetchSessionState('ses_test', root);
      await detectSupersession(root, { id: 'O-one', text: 'the build takes the lock' } as never);
    });
    expect(refused).toEqual([]);
  });

  it('pending-verify shows patterns too', async () => {
    const result = await new MemoryHandler().query('pending-verify', { minCitations: 0 });
    const { items } = result.data as { items: Array<{ id: string; created_at: string }> };
    expect(items.map((item) => item.id).sort()).toEqual(
      expect.arrayContaining(['D-one', 'L-one', 'O-one', 'P-one']),
    );
    expect(items.find((item) => item.id === 'P-one')?.created_at).toMatch(/^20/);
  });
});
