/**
 * Unit tests for the BRAIN recall benchmark's scoring (T15103).
 * The benchmark itself drives real agents and is run by hand.
 */
import { describe, expect, it } from 'vitest';
import {
  buildPrompt,
  parseAnswers,
  questionsFor,
  scoreAnswers,
  summarizeRuns,
} from '../bench/brain-recall.mjs';

const QS = [
  { id: 'a', q: 'port now?', expect: '7419', wrong: ['6131'] },
  { id: 'b', q: 'weekday?', expect: 'thursday' },
  { id: 'n', q: 'never stored?', expect: null },
];

describe('scoreAnswers', () => {
  it('counts true positives and correct UNKNOWNs', () => {
    const s = scoreAnswers(QS, { a: '7419', b: 'Thursday', n: 'UNKNOWN' });
    expect(s).toMatchObject({ tp: 2, fp: 0, miss: 0, tn: 1, recall: 1, precision: 1 });
  });

  it('scores a superseded value and a hallucinated negative as false positives', () => {
    const s = scoreAnswers(QS, { a: '6131', b: 'unknown', n: '8080' });
    expect(s).toMatchObject({ tp: 0, fp: 2, miss: 1, tn: 0, recall: 0, precision: 0 });
  });

  it('treats an answer naming both the old and new value as wrong', () => {
    expect(scoreAnswers(QS, { a: '7419 (was 6131)' }).perQuestion[0].verdict).toBe('fp');
  });

  it('treats missing answers as misses, with precision undefined', () => {
    const s = scoreAnswers(QS, {});
    expect(s).toMatchObject({ tp: 0, fp: 0, miss: 2, tn: 1, recall: 0, precision: null });
  });
});

describe('parseAnswers', () => {
  it('reads the answers object out of surrounding text', () => {
    expect(parseAnswers('Here:\n{"answers": {"a": "1"}}\n')).toEqual({ a: '1' });
  });

  it('returns {} for text without JSON', () => {
    expect(parseAnswers('no idea')).toEqual({});
  });
});

describe('questionsFor', () => {
  it('asks the crash-only question only in the crash variant', () => {
    expect(questionsFor('base').some((q) => q.id === 'q7')).toBe(false);
    expect(questionsFor('crash').some((q) => q.id === 'q7')).toBe(true);
    expect(buildPrompt(questionsFor('crash'))).toContain('q7: ');
  });
});

describe('summarizeRuns', () => {
  it('averages repeats per variant and provider and keeps the worst recall', () => {
    const run = (recall, latencyMs) => ({
      variant: 'base',
      provider: 'claude',
      recall,
      precision: 1,
      latencyMs,
      totalTokens: 100,
      costUsd: 0.1,
    });
    const [s] = summarizeRuns([run(1, 10), run(0, 30), run(0.5, 20)]);
    expect(s).toMatchObject({
      runs: 3,
      recall: 0.5,
      minRecall: 0,
      precision: 1,
      latencyP50Ms: 20,
      tokens: 100,
      costUsd: 0.1,
    });
  });
});
