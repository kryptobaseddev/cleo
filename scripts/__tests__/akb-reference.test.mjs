import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  comparison,
  paired,
  referenceBodies,
  routingProbes,
  scoreDiscovery,
  scoreExact,
  scoreSuite,
} from '../bench/akb-reference.mjs';
import { percentile } from '../bench/hot-commands.mjs';

const alpha = {
  id: 'alpha',
  text: '🧭a',
  source: 'sha',
  score: 1,
  citation: 'alpha@ff646f31f9568d4133e28172ee36803f288eef10fac0e7609cdf545356772141',
};
const beta = {
  id: 'beta',
  text: 'b',
  source: 'sha',
  score: 1,
  citation: 'beta@4319799df303812a4d695890563c7be206c80ce01eabb3606c423df1f9e2c2e2',
};
const sections = new Map([alpha, beta].map((hit) => [hit.id, hit.text]));
const expected = { section: alpha.id, source: 'public', content: alpha.text };
const reference = { via: 'akb', citation: alpha.citation, source: alpha.source };

describe('T16047 public reference scoring', () => {
  it('counts Unicode code points and distinguishes route success from fallback parity', () => {
    const compare = (result) => scoreExact(expected, 'sha', expected, result);
    expect(compare({ ...expected, reference })).toMatchObject({
      injectHit: true,
      akbHit: true,
      injectCharacters: 2,
      akbCharacters: 2,
      parity: true,
    });
    expect(compare({ ...expected, reference: { via: 'canonical' } })).toMatchObject({
      fallback: true,
      parity: true,
      akbHit: false,
      akbCharacters: 2,
    });
    expect(compare(expected).akbHit).toBe(false);
    expect(compare({ ...expected, reference, content: '🧭' }).akbHit).toBe(false);
    expect(compare({ ...expected, reference: { ...reference, source: 'old' } }).akbHit).toBe(false);
  });

  it('sends only the query and limit, preserving rank and charging every result body', () => {
    const search = vi.fn(() => [beta, alpha]);
    const score = scoreDiscovery({ search }, sections, 'sha', 'Where?', alpha.id);
    expect(search).toHaveBeenCalledWith('Where?', 3);
    expect(score).toMatchObject({
      ids: ['beta', 'alpha'],
      rank: 2,
      characters: 3,
      precisionAt3: 1 / 3,
      recallAt3: 1,
      bytes: Buffer.byteLength(JSON.stringify([beta, alpha])),
    });
    expect(scoreDiscovery({ search }, sections, 'sha', 'Absent?', 'other')).toMatchObject({
      rank: null,
      error: 'unlabelled',
    });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('invalidates the entire list on duplicates, stale, forbidden or unverifiable hits', () => {
    for (const [hits, error] of [
      [[alpha, alpha], 'invalid-ids'],
      [[alpha, { ...beta, id: 'hidden' }], 'invalid-ids'],
      [[alpha, { ...beta, source: 'old' }], 'stale'],
      [[{ ...alpha, text: 'x' }], 'invalid-hit'],
      [[{ ...alpha, citation: beta.citation }], 'invalid-hit'],
      [[{ ...alpha, reference: { via: 'canonical' } }], 'fallback'],
      [[alpha, beta], 'forbidden'],
    ]) {
      const reader = { search: () => hits };
      expect(scoreDiscovery(reader, sections, 'sha', 'query', alpha.id, ['beta'])).toMatchObject({
        rank: null,
        error,
      });
    }
    const search = () => {
      throw new Error('private diagnostic');
    };
    expect(scoreDiscovery({ search }, sections, 'sha', 'query', alpha.id)).toEqual({
      ids: [],
      bytes: 0,
      rank: null,
      characters: 0,
      error: 'reader',
    });
  });

  it('reserves independent routing descriptions and validates the entire section set', () => {
    const template = (file) =>
      readFileSync(new URL('../../packages/core/templates/' + file, import.meta.url), 'utf8');
    const text = template('CLEO-REFERENCE.md');
    const bodies = referenceBodies(text);
    const injection = template('CLEO-INJECTION.md');
    const probes = routingProbes(injection, bodies);
    expect(bodies.size).toBe(15);
    expect(probes).toHaveLength(10);
    expect(probes.filter((p) => p.expected.length > 1)).toHaveLength(4);
    expect(probes.flatMap((p) => p.expected).sort()).toEqual([...bodies.keys()].sort());
    expect(probes).toContainEqual({
      query: 'search/fetch BRAIN, look up decisions',
      expected: ['memory', 'memory-jit'],
    });
    expect(() =>
      routingProbes(injection.replace('search/fetch BRAIN', 'search memory'), bodies),
    ).toThrow();
    expect(() => referenceBodies(text + text)).toThrow();
    expect(() => referenceBodies(text.replace('section=memory -->', 'section=bad -->'))).toThrow();
  });
});

describe('T16047 discovery controls', () => {
  const probes = [
    { query: 'first', expected: ['alpha'] },
    { query: 'second', expected: ['beta'] },
    { query: 'either', expected: ['alpha', 'beta'] },
    { query: 'neither', expected: [] },
  ];
  const score = (search, rows = probes) => scoreSuite({ search }, sections, 'sha', rows);
  const answer = (q) => ({ first: [alpha], second: [beta], either: [beta], neither: [] })[q];

  it('gives partial recall on ambiguity and keeps abstention separate from positives', () => {
    const report = score(answer);
    expect(report).toMatchObject({
      passed: true,
      labelled: 3,
      negatives: 1,
      ambiguous: 1,
      topHitAccuracy: 1,
      hitAt3: 1,
      constantTop: 2 / 3,
      constantRecall: 1,
      precisionAt3: 1 / 3,
      recallAt3: 2.5 / 3,
    });
    expect(report.rows[2]).toMatchObject({ rank: 1, recallAt3: 0.5 });
    expect(report.rows[3]).toMatchObject({ rank: null, abstained: true });
    expect(score((q) => (q === 'neither' ? [alpha] : answer(q)))).toMatchObject({
      passed: false,
      errors: 1,
    });
    expect(score((q) => (q === 'neither' ? [] : [alpha]), [{ query: 'no labels' }])).toMatchObject({
      unlabelled: 1,
      labelled: 0,
      topHitAccuracy: null,
      recallAt3: null,
      passed: false,
    });
  });

  it('rejects empty and always-popular answers even if the same list covers every label', () => {
    const popular = [probes[0], probes[0], probes[0], probes[1]];
    expect(score(() => [])).toMatchObject({
      empty: 3,
      topHitAccuracy: 0,
      hitAt3: 0,
      passed: false,
    });
    expect(score(() => [alpha, beta], popular)).toMatchObject({
      constantTop: 0.75,
      topHitAccuracy: 0.75,
      hitAt3: 1,
      recallAt3: 1,
      beatsConstant: false,
      passed: false,
    });
  });

  it('requires recall above a constant short list when there are more than three keys', () => {
    const four = new Map([...sections, ['gamma', 'g'], ['delta', 'd']]);
    const queries = [...four.keys()].map((id) => ({ query: id, expected: [id] }));
    const reader = { search: (query) => (query === 'beta' ? [beta, alpha] : [alpha, beta]) };
    expect(scoreSuite(reader, four, 'sha', queries)).toMatchObject({
      topHitAccuracy: 0.5,
      constantTop: 0.25,
      recallAt3: 0.5,
      constantRecall: 0.75,
      passed: false,
    });
  });

  it('keeps failed positives in the denominator and never credits an errored abstention', () => {
    const report = score((q) => {
      if (q === 'second' || q === 'neither')
        throw Object.assign(new Error(), { code: 'STALE_BASE' });
      return answer(q);
    });
    expect(report).toMatchObject({
      labelled: 3,
      errors: 2,
      topHitAccuracy: 2 / 3,
      recallAt3: 0.5,
      passed: false,
    });
    expect(report.rows[1].error).toBe('stale');
    expect(report.rows[3].abstained).toBeUndefined();
  });
});

it('T16047 retains per-trial order and regressions and refuses incomplete or failed ratios', () => {
  const trial = (wallMs) => ({ wallMs, bytes: 12, characters: 7, peakRssKiB: 120 });
  const before = comparison([trial(4), trial(1)], percentile);
  const after = comparison([trial(2), trial(4)], percentile);
  expect(before.summary.wallMs.p50).toBe(2.5);
  expect(before.summary.wallMs.p95).toBeCloseTo(3.85);
  const pairs = paired(before, after, percentile);
  expect(pairs.ratios.wallMs.p50).toBe(2.25);
  expect(pairs.increases).toContain('wallMs.p50');
  expect(paired(before, comparison([trial(1)], percentile), percentile)).toBeNull();
  const bad = comparison([trial(4), { error: 'fallback' }], percentile);
  expect(bad).toMatchObject({ errors: 1, summary: null });
  expect(paired(before, bad, percentile)).toBeNull();
});
