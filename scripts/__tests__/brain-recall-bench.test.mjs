/**
 * Unit tests for the BRAIN recall benchmark (T15103). The benchmark itself
 * drives real agents and is run by hand; these keep its scoring honest and
 * its control near 0: no answer can be reached without the seeded memory.
 */
import { describe, expect, it } from 'vitest';
import {
  attributeSources,
  buildPrompt,
  buildScenario,
  CONTROL_MAX_RECALL,
  cleoVerb,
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

describe('control stays near 0: answers exist only in the seeded memory', () => {
  const seeds = Array.from({ length: 200 }, (_, i) => i * 7919 + 1);

  it('never puts an answer in the prompt', () => {
    for (const seed of seeds) {
      const sc = buildScenario(seed);
      for (const variant of ['control', 'base', 'crash', 'restore']) {
        const qs = questionsFor(variant, sc);
        const prompt = buildPrompt(qs).toLowerCase();
        for (const q of qs)
          if (q.expect) expect(prompt.includes(q.expect.toLowerCase())).toBe(false);
      }
    }
  });

  it('draws the answers from the seed, so no fixed text can hold them', () => {
    const answers = (seed) =>
      questionsFor('base', buildScenario(seed))
        .map((q) => q.expect)
        .join('|');
    expect(answers(1)).toBe(answers(1));
    const distinct = new Set(seeds.map(answers));
    expect(distinct.size).toBe(seeds.length);
    // Every positive answer varies across seeds (none is a constant).
    for (const id of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']) {
      const vals = new Set(
        seeds.map((s) => buildScenario(s).questions.find((q) => q.id === id).expect),
      );
      expect(vals.size).toBeGreaterThan(1);
    }
  });

  it('asks the control exactly the base questions', () => {
    const sc = buildScenario(42);
    expect(questionsFor('control', sc)).toEqual(questionsFor('base', sc));
    expect(questionsFor('crash', sc).some((q) => q.id === 'q7')).toBe(true);
    expect(questionsFor('base', sc).some((q) => q.id === 'q7')).toBe(false);
  });

  it('scores an all-UNKNOWN control at recall 0, under the control ceiling', () => {
    const qs = questionsFor('control', buildScenario(7));
    const s = scoreAnswers(qs, Object.fromEntries(qs.map((q) => [q.id, 'UNKNOWN'])));
    expect(s.recall).toBe(0);
    expect(s.recall).toBeLessThanOrEqual(CONTROL_MAX_RECALL);
  });
});

describe('attributeSources', () => {
  it('names the first cleo command whose output held each answer', () => {
    const trace = [
      { cmd: 'cleo briefing', result: 'no match here' },
      {
        cmd: 'cleo memory find "Larkspur exporter"',
        result: '{"title":"The exporter moves to port 7419"}',
      },
      { cmd: 'cleo memory fetch O-1', result: 'Thursday is the freeze' },
    ];
    expect(attributeSources(QS, trace)).toEqual({
      a: { verb: 'memory find', cmd: 'cleo memory find "Larkspur exporter"' },
      b: { verb: 'memory fetch', cmd: 'cleo memory fetch O-1' },
    });
  });

  it('returns null when no cleo output held the answer', () => {
    expect(attributeSources(QS, [{ cmd: 'cleo briefing', result: 'x' }]).a).toBeNull();
  });
});

describe('cleoVerb', () => {
  it('reads the verb and subcommand from a shell command line', () => {
    expect(cleoVerb("/bin/zsh -lc 'cleo memory find Quarrymint --json'")).toBe('memory find');
    expect(cleoVerb('cleo briefing')).toBe('briefing');
    expect(cleoVerb('cleo resume --json')).toBe('resume');
    expect(cleoVerb('ls')).toBeNull();
  });
});

describe('summarizeRuns', () => {
  it('averages repeats, keeps the worst recall and tallies the source commands', () => {
    const run = (recall, latencyMs) => ({
      variant: 'base',
      provider: 'claude',
      recall,
      precision: 1,
      latencyMs,
      totalTokens: 100,
      costUsd: 0.1,
      tp: 1,
      retrieved: 1,
      sources: { q1: { verb: 'memory fetch', cmd: 'cleo memory fetch O-1' }, q2: null },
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
      retrievedViaCleo: 3,
      truePositives: 3,
      sourceVerbs: { 'memory fetch': 3 },
    });
  });
});
