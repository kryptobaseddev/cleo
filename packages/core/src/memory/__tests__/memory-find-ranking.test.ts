/**
 * `memory find` ranks all tables on one scale (T16941): held on the core of the synthetic knowledge
 * set of T16857, where it found the needed entry less often than plain BM25 on the same text.
 *
 * @task T16941
 */

import { readFileSync } from 'node:fs';
import type { BrainCompactHit } from '@cleocode/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../brain-similarity.js', async (original) => ({
  ...(await original<typeof import('../brain-similarity.js')>()),
  searchesWithProvider: () => true,
  searchSimilarAfterWords: async () => ({ results: [] }),
  searchSimilarOnDemand: async () => ({ status: 'no-vectors', results: [] }),
}));

import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getBrainAccessor } from '../../store/memory-accessor.js';
import { memoryFind, rankAndCapFindHits } from '../engine-compat.js';
import { rankFtsAcrossTables, scoreTexts, titleHolds } from '../recall-ranking.js';

type Record = [key: string, kind: string, title: string, text: string, at: string];
type Question = [text: string, wanted: string[]];
/** What two readers may see in the core at one moment, and questions whose entries are among it. */
const CORE: { [reader: string]: { recs: Record[]; same: Question[]; other: Question[] } } =
  JSON.parse(readFileSync(new URL('./fixtures/knowledge-core.json', import.meta.url), 'utf8'));

let env: TestDbEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

/** One memory for each record, by its kind; returns the key of each memory id. */
async function load(recs: readonly Record[]): Promise<Map<string, string>> {
  const brain = await getBrainAccessor(env!.tempDir);
  const keys = new Map<string, string>();
  for (const [i, [key, kind, title, text, at]] of recs.entries()) {
    const common = { qualityScore: 0.8, createdAt: at.replace('T', ' ').replace('Z', '') };
    const id = `${{ decision: 'D', pattern: 'P', lesson: 'L' }[kind] ?? 'O'}-k${i}`;
    keys.set(id, key);
    if (kind === 'decision')
      await brain.addDecision({
        id,
        type: 'technical',
        decision: title,
        rationale: text,
        confidence: 'high',
        ...common,
      });
    else if (kind === 'pattern')
      await brain.addPattern({
        id,
        type: 'workflow',
        pattern: title,
        context: text,
        qualityScore: 0.8,
        extractedAt: common.createdAt,
      });
    else if (kind === 'lesson')
      await brain.addLearning({
        id,
        insight: `${title}: ${text}`,
        source: 'set',
        confidence: 0.8,
        ...common,
      });
    else
      await brain.addObservation({
        id,
        type: 'discovery',
        title,
        narrative: text,
        sourceType: 'agent',
        ...common,
      });
  }
  return keys;
}

describe('memory find on the knowledge set (T16941)', () => {
  it('finds the needed entries about as often as plain BM25 on the same text', async () => {
    const found = { same5: 0, same10: 0, other5: 0, other10: 0 };
    let same = 0;
    let other = 0;
    for (const { recs, ...questions } of Object.values(CORE)) {
      env = await createTestDb();
      const keys = await load(recs);
      for (const kind of ['same', 'other'] as const)
        for (const [query, wanted] of questions[kind]) {
          const result = await memoryFind({ query, limit: 10, includePartial: true }, env.tempDir);
          if (!result.success) throw new Error(JSON.stringify(result.error));
          const hits = (result.data as { results: BrainCompactHit[] }).results.map((h) =>
            keys.get(h.id),
          );
          found[`${kind}5`] += Number(wanted.every((key) => hits.slice(0, 5).includes(key)));
          found[`${kind}10`] += Number(wanted.every((key) => hits.includes(key)));
        }
      same += questions.same.length;
      other += questions.other.length;
      await env.cleanup();
      env = undefined;
    }
    expect([same, other]).toEqual([155, 65]);
    // Measured: 149, 152, 20, 28. Before T16941: 123, 140, 20, 24. Plain BM25: 146, 151, 20, 32.
    expect(found.same5).toBeGreaterThanOrEqual(147);
    expect(found.same10).toBeGreaterThanOrEqual(150);
    expect(found.other5).toBeGreaterThanOrEqual(19);
    expect(found.other10).toBeGreaterThanOrEqual(26);
  }, 180_000);

  it('takes no framing and no part of a word in a title for a match between sources', () => {
    const hit = (id: string, type: BrainCompactHit['type'], title: string): BrainCompactHit => ({
      id,
      type,
      title,
      date: '',
    });
    const hits = [
      // "in", "is", "it" and "for" stand here, as words or inside of them; none is the subject.
      hit('framing', 'doc', 'In this winter it is for the best'),
      hit('subject', 'observation', 'Manifest size'),
    ];
    const { results } = rankAndCapFindHits(hits, 'how is it in the manifest for parcels', 10);
    expect(results.map(({ id }) => id)).toEqual(['subject', 'framing']);
  });
});

describe('the parts of the ranking (T16941)', () => {
  it('scores texts of different tables on one scale: rare words and short texts count more', () => {
    const holders = new Map([
      ['manifest', 2],
      ['parcels', 90],
    ]);
    const [rare, often, both, long] = scoreTexts(
      'manifest parcels',
      ['manifest one', 'parcels one', 'manifest parcels', `manifest ${'word '.repeat(60)}`],
      holders,
      100,
    ) as [number, number, number, number];
    expect(both).toBeGreaterThan(rare);
    expect(rare).toBeGreaterThan(often);
    expect(rare).toBeGreaterThan(long);
    expect(scoreTexts('manifests', ['manifest'], new Map(), 10)[0]).toBeGreaterThan(0);
  });

  it('knows how much of a question a title holds', () => {
    expect(titleHolds('tag rules', 'Our tag rules')).toBe(2);
    expect(titleHolds('tag rules', 'Rules for a tag')).toBe(1);
    expect(titleHolds('how is it', 'History')).toBe(0);
    expect(titleHolds('tag', 'Tags')).toBe(1);
  });

  it('keeps the order by place for rows without a common score', () => {
    const row = (id: string) => ({ id, title: id, narrative: '' });
    const ranked = rankFtsAcrossTables({
      decisions: [],
      patterns: [],
      learnings: [],
      observations: [row('first'), row('second')],
    } as never);
    expect(ranked.map((hit) => hit.id)).toEqual(['first', 'second']);
  });
});
