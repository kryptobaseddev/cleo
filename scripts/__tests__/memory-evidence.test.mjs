import { describe, expect, it } from 'vitest';
import { countWordsHeld, questionWords } from '../../packages/core/src/memory/recall-ranking.ts';
import { lineOf, readSet, summarize } from '../bench/memory-evidence.mjs';

const coverage = (query, text) => {
  const words = questionWords(query);
  return { found: countWordsHeld(words, text), of: words.length };
};

/** Changes only with the set. Say here why it changed, and never after a look at held-out scores. */
const FROZEN = '5fb7ddf78084f93990eccf2aaf148cddeb737197fa3cefc1ee71fdb04624bbe2';

const { digest, entries, links, questions, kinds } = readSet();
const byId = new Map(entries.map((entry) => [entry.id, entry]));
const textOf = (id) => `${byId.get(id).title} ${byId.get(id).text}`;
const of = (kind) => questions.filter((question) => question.kind === kind);
const everything = entries.map(({ id }) => textOf(id)).join(' ');

describe('T16268 AC1: the frozen set', () => {
  it('is the one that was written before any score', () => {
    expect(digest).toBe(FROZEN);
  });

  it('has sixty questions, and each kind in both parts', () => {
    expect(questions).toHaveLength(60);
    expect(new Set(questions.map(({ id }) => id)).size).toBe(60);
    expect(byId.size).toBe(entries.length);
    for (const kind of Object.keys(kinds)) {
      const parts = of(kind).map(({ part }) => part);
      expect(parts.filter((part) => part === 'tuning').length).toBe(parts.length / 2);
      expect(parts.filter((part) => part === 'held_out').length).toBe(parts.length / 2);
    }
  });

  it('keeps the entries of the two parts apart', () => {
    for (const { part, epic, right, trap } of questions) {
      if (epic) expect(['T901', 'T903'].includes(epic)).toBe(part === 'tuning');
      for (const id of [...right, ...trap]) expect(byId.get(id)?.epic).toBe(epic);
    }
  });

  it('asks what each kind says', () => {
    for (const { query, right } of of('related_same_words')) {
      const { found, of: asked } = coverage(query, textOf(right[0]));
      expect(found / asked).toBeGreaterThanOrEqual(0.8);
    }
    for (const { query, right } of of('related_other_words')) {
      expect(coverage(query, textOf(right[0])).found).toBe(0);
    }
    for (const { query, right } of of('unrelated_same_vocabulary')) {
      expect(right).toEqual([]);
      expect(coverage(query, everything).found).toBeGreaterThanOrEqual(2);
    }
    for (const { query, right } of of('unrelated_other_field')) {
      expect(right).toEqual([]);
      expect(coverage(query, everything).found).toBe(0);
    }
    for (const { right, trap } of [...of('missing_field'), ...of('no_source')]) {
      expect(right).toEqual([]);
      expect(trap).toHaveLength(1);
    }
    for (const { trap } of of('no_source')) expect(textOf(trap[0])).toContain('No source.');
    for (const { right, trap } of of('citations')) expect(right.length + trap.length).toBe(2);
    for (const { trap } of of('denied_link')) {
      expect(byId.get(trap[0]).peer).toBeDefined();
      expect(links.some(({ to }) => to === trap[0])).toBe(true);
    }
  });
});

describe('T16268 AC2: what a run reports', () => {
  const text = (id) => ({ a: 'The gate is high', b: 'Gates and sensors' })[id];
  const question = { part: 'tuning', kind: 'citations', query: 'How high is the gate?' };
  const ask = (right, trap, hits) =>
    lineOf('find', { ...question, right, trap }, hits, (query, id) => coverage(query, text(id)));

  it('gives the place of the right entry, and the scores and coverage of the first hit', () => {
    const hits = [{ id: 'b', rrfScore: 0.02, bm25Score: 1, relevance: 1 }, { id: 'a' }];
    expect(ask(['a'], ['b'], hits)).toMatchObject({
      hits: 2,
      place: 2,
      trap_place: 1,
      first: { id: 'b', partial: false, rrf: 0.02, bm25: 1, coverage: { found: 1, of: 2 } },
    });
    expect(ask(['a'], [], [])).toMatchObject({ hits: 0, place: null, first: null });
  });

  it('counts lost answers and hits without an answer apart', () => {
    const lines = [
      { ...ask(['a'], [], [{ id: 'a' }]), weak_match: true },
      { ...ask(['a'], [], [{ id: 'b' }]), weak_match: true },
      { ...ask([], ['b'], [{ id: 'b' }]), weak_match: true },
      ask([], [], []),
    ];
    expect(summarize(lines)).toEqual([
      {
        surface: 'find',
        part: 'tuning',
        kind: 'citations',
        with_answer: 2,
        with_answer_weak_match: 2,
        found: 1,
        found_but_weak_match: 1,
        found_first: 1,
        places: [1, null],
        without_answer: 2,
        without_answer_but_hits: 1,
        without_answer_weak_match: 1,
        with_trap: 1,
        trap_shown: 1,
        first_rrf: [null, null, null, null],
        first_coverage: ['2/2', '1/2', '1/2', null],
      },
    ]);
  });
});
