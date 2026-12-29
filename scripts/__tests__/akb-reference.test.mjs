import { describe, expect, it, vi } from 'vitest';
import { scoreDiscovery, scoreExact } from '../bench/akb-reference.mjs';

const alpha = {
  id: 'alpha',
  text: '🧭a',
  source: 'sha',
  citation: 'alpha@ff646f31f9568d4133e28172ee36803f288eef10fac0e7609cdf545356772141',
};
const beta = {
  id: 'beta',
  text: 'b',
  source: 'sha',
  citation: 'beta@4319799df303812a4d695890563c7be206c80ce01eabb3606c423df1f9e2c2e2',
};
const sections = new Map([alpha, beta].map((hit) => [hit.id, hit.text]));
const expected = { section: alpha.id, source: 'public', content: alpha.text };
const reference = { via: 'akb', citation: alpha.citation, source: alpha.source };

describe('T15831 public reference scoring', () => {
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
    expect(score).toEqual({ rank: 2, characters: 3 });
    expect(scoreDiscovery({ search }, sections, 'sha', 'Absent?', 'other').rank).toBeNull();
  });

  it('rejects duplicate, stale and unverifiable results without leaking error text', () => {
    for (const hits of [[alpha, alpha], [{ ...alpha, source: 'old' }], [{ ...alpha, text: 'x' }]]) {
      const reader = { search: () => hits };
      expect(scoreDiscovery(reader, sections, 'sha', 'query', alpha.id)).toMatchObject({
        rank: null,
        error: true,
      });
    }
    const search = vi.fn(() => {
      throw new Error('private diagnostic');
    });
    expect(scoreDiscovery({ search }, sections, 'sha', 'query', alpha.id)).toEqual({
      rank: null,
      characters: 0,
      error: true,
    });
  });
});
