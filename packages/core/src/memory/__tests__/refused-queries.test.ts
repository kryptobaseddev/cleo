/**
 * SQLite refuses no query of a memory consolidation on a real store, apart from the named ones
 * (T16914), and pattern building knows what exists (T16913). Only the model is a stand-in.
 *
 * @task T16914
 * @task T16913
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What the model was asked, by the role its system prompt gives it, and what it answers. */
const model = vi.hoisted(() => ({
  asked: [] as Array<{ role: string; user: string }>,
  pattern: 'Run the gates before every commit',
}));
vi.mock('../../llm/role-executor.js', () => ({
  executeForRole: vi.fn(async (_role: string, system: string, user: string) => {
    const role = ['memory curator', 'knowledge synthesizer', 'insight extractor'].find((r) =>
      system.includes(r),
    );
    model.asked.push({ role: role ?? system.slice(0, 60), user });
    const answer = {
      'memory curator': { preserve: ['O-keep'] },
      'knowledge synthesizer': {
        patterns: [{ pattern: model.pattern, context: 'from the lessons', impact: 'high' }],
      },
      'insight extractor': {
        insights: [
          { cluster: 0, insight: 'Builds fail late because checks run late', confidence: 0.9 },
        ],
      },
    }[role ?? ''];
    return answer ? { content: JSON.stringify(answer) } : null;
  }),
}));

import { runConsolidation } from '../brain-lifecycle.js';
import { recordRefusedQueries } from './helpers/refused-queries.js';

/**
 * Queries that are known to be refused, each with the task that repairs it. Take a line out with
 * its repair; do not add one without a task.
 */
const KNOWN: ReadonlyArray<{ error: string; task: string }> = [
  { error: 'no such column: fulfilled_at', task: 'T16912' },
];

const OLD = '2026-01-01 00:00:00';
let tempDir: string;
let db: DatabaseSync;
const asked = (role: string) => model.asked.filter((question) => question.role === role);

/** Work for every step: stale, equal, cited, recent and retrieved memories. */
async function seed(): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(tempDir);
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const observe = (id: string, over = {}) =>
    accessor.addObservation({
      id,
      type: 'discovery',
      title: `title ${id}`,
      narrative: `text ${id}`,
      contentHash: `h-${id}`,
      sourceType: 'agent',
      createdAt: OLD,
      ...over,
    });
  for (const id of ['O-keep', 'O-drop'])
    await observe(id, { memoryTier: 'short', qualityScore: 0.2 });
  await observe('O-medium', { memoryTier: 'medium', qualityScore: 0.1 });
  for (const id of ['O-same1', 'O-same2'])
    await observe(id, {
      title: 'same',
      narrative: 'same',
      contentHash: 'h-same',
      qualityScore: 0.6,
    });
  for (let i = 0; i < 6; i++)
    await observe(`O-new${i}`, {
      title: 'Build failure after merge',
      narrative: `The release pipeline build failed after merging branch number ${i}`,
      qualityScore: 0.6,
      citationCount: i,
      createdAt: now,
    });
  for (let i = 0; i < 4; i++)
    await accessor.addLearning({
      id: `L-${i}`,
      insight: `lesson ${i}: always run the checks first`,
      source: 'test',
      confidence: 0.8,
      citationCount: 4,
      qualityScore: 0.7,
      createdAt: now,
    });
  await accessor.addPattern({
    id: 'P-known',
    type: 'workflow',
    pattern: 'Open a draft before the build is green',
    context: 'test',
    qualityScore: 0.7,
    extractedAt: now,
  });
  const log = db.prepare(
    `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, session_id)
     VALUES (?, ?, 3, 'find', 's1')`,
  );
  for (const query of ['q1', 'q2', 'q3', 'q4'])
    log.run(query, JSON.stringify(['O-new1', 'O-new2', 'L-1']));
}

describe('a consolidation on a real store', () => {
  beforeEach(async () => {
    model.asked.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-refused-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
    await seed();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('the recorder sees a query that is caught, and nothing else', async () => {
    const { result, refused } = await recordRefusedQueries(async () => {
      try {
        db.prepare('SELECT embedding FROM brain_observations').all();
      } catch {
        // as the dead steps did
      }
      db.prepare('SELECT id FROM brain_observations').all();
      return 'done';
    });
    expect(result).toBe('done');
    expect(refused).toEqual([
      { sql: 'SELECT embedding FROM brain_observations', error: 'no such column: embedding' },
    ]);
  });

  it('SQLite refuses only the known queries, and no step fails (T16914)', async () => {
    const { result, refused } = await recordRefusedQueries(() =>
      runConsolidation(tempDir, 's1', 'manual', { learnWeights: true }),
    );
    expect(refused.filter(({ error }) => !KNOWN.some((known) => known.error === error))).toEqual(
      [],
    );
    // A repaired query leaves the list.
    expect(KNOWN.filter((known) => !refused.some(({ error }) => error === known.error))).toEqual(
      [],
    );
    expect(result.failedSteps).toBeUndefined();
    // The steps that need a model had work, so their queries ran.
    for (const role of ['memory curator', 'knowledge synthesizer', 'insight extractor'])
      expect(asked(role), role).toHaveLength(1);
    expect(result.sleepConsolidation).toMatchObject({ patternsGenerated: 1, insightsStored: 1 });
  });

  it('a dream shows the model the patterns that exist, and the same lessons only once (T16913)', async () => {
    await runConsolidation(tempDir, null, 'manual');
    expect(asked('knowledge synthesizer')[0]?.user).toContain(
      'Open a draft before the build is green',
    );

    await runConsolidation(tempDir, null, 'manual');
    expect(asked('knowledge synthesizer')).toHaveLength(1);

    // A new lesson that is often cited: asked again, and told of the pattern of the first dream.
    db.prepare("UPDATE brain_learnings SET citation_count = 0 WHERE id = 'L-0'").run();
    await runConsolidation(tempDir, null, 'manual');
    expect(asked('knowledge synthesizer')).toHaveLength(1); // fewer lessons are nothing new
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    await (await getBrainAccessor(tempDir)).addLearning({
      id: 'L-new',
      insight: 'a lesson of its own about releases',
      source: 'test',
      confidence: 0.8,
      citationCount: 9,
      qualityScore: 0.7,
    });
    await runConsolidation(tempDir, null, 'manual');
    expect(asked('knowledge synthesizer')).toHaveLength(2);
    expect(asked('knowledge synthesizer')[1]?.user).toContain(model.pattern);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM brain_patterns WHERE pattern = ?').get(model.pattern)
        ?.n,
    ).toBe(1);
  });
});
