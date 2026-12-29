/**
 * The counters of the saved index in the AKB comparison report (T16322). It needs no build.
 *
 * @task T16322
 */
import { describe, expect, it } from 'vitest';
import { countersOf, QUESTIONS } from '../bench/akb-compare.mjs';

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
