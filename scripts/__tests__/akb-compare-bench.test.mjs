/**
 * What the AKB comparison report counts and scores by itself (T16322, T16466). It needs no build.
 *
 * @task T16322
 * @task T16466
 */
import { describe, expect, it } from 'vitest';
import { countersOf, QUESTIONS, relevantTo, scoreOf, summaryOf } from '../bench/akb-compare.mjs';

const all = QUESTIONS.length;
const good = { used: all, bypassed: 0, rejected: 0, missing: 0 };

describe('countersOf', () => {
  it('prints all four counters, zero included, and ignores other fields', () => {
    const printed = `used ${all}, bypassed 0, rejected 0, missing 0`;
    expect(countersOf(good, all)).toBe(printed);
    expect(countersOf({ ...good, other: 5, differing: [], rescored: [] }, all)).toBe(printed);
  });

  it.each([
    ['no counter for a missing index', { used: all, bypassed: 0, rejected: 0 }, 'missing'],
    ['the names of AKB 0.14', { hits: all, refusals: 0, bypassed: 0 }, 'used'],
    ['a negative counter', { ...good, used: all + 1, rejected: -1 }, 'rejected'],
    ['fractions', { ...good, used: all - 0.5, bypassed: 0.5 }, 'used'],
    ['a sum that only another field fills up', { ...good, used: all - 1, other: 1 }, 'add up'],
  ])('refuses %s', (_what, index, why) => {
    expect(() => countersOf(index, all)).toThrow(why);
  });

  it('refuses a report that lacks a search', () => {
    expect(() => countersOf({ ...good, used: all - 1 }, all - 1)).toThrow('not every question');
  });
});

describe('relevance', () => {
  const memory = (name, words, current = true) => ({ name, words: words.split(' '), current });
  const memories = [
    memory('decision:D-1', 'queue cache flush'),
    memory('observation:O-2', 'queues caching'),
    memory('pattern:P-3', 'queue flush'),
    memory('learning:L-4', 'tokenizer parser'),
    memory('decision:D-5', 'queue cache', false),
    memory('learning:L-6', 'token'),
  ];
  const both = relevantTo(memories, ['queue', 'cache']);

  it('goes by the words put in, in any form, and only by what is current', () => {
    expect([...both.full]).toEqual(['decision:D-1', 'observation:O-2']);
    expect([...both.part]).toEqual(['pattern:P-3']);
    expect([...relevantTo(memories, ['token']).full]).toEqual(['learning:L-6']);
    const either = relevantTo(memories, [['token', 'tokenizer']]);
    expect([...either.full]).toEqual(['learning:L-4', 'learning:L-6']);
  });

  it('scores the first ten answers alone', () => {
    const answers = ['learning:L-6', 'pattern:P-3', 'observation:O-2', 'decision:D-5'];
    expect(scoreOf(answers, both)).toEqual({ relevant: 1, first: 3, part: 1, without: 2 });
    const late = [...Array(10).fill('learning:L-6'), 'decision:D-1'];
    expect(scoreOf(late, both)).toEqual({ relevant: 0, first: null, part: 0, without: 10 });
    expect(scoreOf([], both)).toEqual({ relevant: 0, first: null, part: 0, without: 0 });
  });

  it('names a regression, the reverse and a side that finds nothing', () => {
    const row = (query, cleo, akb, withheld = []) => ({
      query,
      sides: [cleo, akb].map((names) => ({ names, score: scoreOf(names, both) })),
      only: [
        cleo.filter((name) => !akb.includes(name)),
        akb.filter((name) => !cleo.includes(name)),
      ],
      withheld,
    });
    const [one, two] = both.full;
    expect(
      summaryOf([
        row('worse', [one, two], [two], [one]),
        row('better', [], [one]),
        row('alike', [one], [two]),
        row('nothing', [one], []),
      ]),
    ).toEqual({
      regressions: [
        `"worse" CLEO 2, AKB 1 (only CLEO: ${one}; AKB holds back on purpose: ${one})`,
        `"nothing" CLEO 1, AKB 0 (only CLEO: ${one})`,
      ],
      gains: [`"better" CLEO 0, AKB 1 (only AKB: ${one})`],
      silent: [['"better"'], ['"nothing"']],
    });
  });
});
