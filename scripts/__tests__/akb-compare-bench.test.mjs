/**
 * What the AKB comparison report counts, scores and times by itself (T16322, T16466, T16469). It needs no build.
 *
 * @task T16322
 * @task T16466
 * @task T16469
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ASKED,
  beginsInVain,
  countersOf,
  FORMS,
  mayAsk,
  onceEach,
  QUESTIONS,
  relevantTo,
  scoreOf,
  summaryOf,
  timeIndexAlone,
  WORDS,
  withheldBy,
} from '../bench/akb-compare.mjs';

const all = QUESTIONS.length;
const good = { used: all, bypassed: 0, rejected: 0, missing: 0 };

describe('the questions', () => {
  it('are the fourteen open ones, as they were frozen', () => {
    expect(QUESTIONS).toHaveLength(14);
    const digest = createHash('sha256').update(JSON.stringify(QUESTIONS)).digest('hex');
    expect(digest).toBe('2664f187e75a77a4a5e67c192e86f53e3f0073b9b922047d17b28014e91a1e01');
  });

  it('mean what they meant when they were frozen', () => {
    // The questions with their subjects, the forms of a subject, and the words of the generator.
    const digest = createHash('sha256')
      .update(JSON.stringify([ASKED, FORMS, WORDS]))
      .digest('hex');
    expect(digest).toBe('63409b6676c4e5cdef67f987dec7d80619cb97a6724ad122f80c7f5d91c09736');
  });

  it('may not be asked word by word where a word is a used up one', () => {
    expect(QUESTIONS.every(mayAsk)).toBe(true);
    const words = new Set(QUESTIONS.flatMap((query) => query.split(' ')));
    // Counted and not named: they are never printed, not even by a test that fails.
    const barred = [...words].filter((word) => !mayAsk(word));
    expect(barred.length).toBe(2);
    expect(barred.every((word) => !mayAsk(` ${word.toUpperCase()}? `))).toBe(true);
  });

  it.each([
    [['--held-back']],
    [['400', '--held-back']],
    [['--held-back', '400']],
  ])('never include the used up ones: %j is refused before anything runs', (args) => {
    const script = fileURLToPath(new URL('../bench/akb-compare.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    expect([run.status, run.stdout]).toEqual([2, '']);
    expect(run.stderr.trim()).toBe(
      'Refused: the held-back questions were used up by T16469 and are never asked again.',
    );
  });
});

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

describe('timeIndexAlone', () => {
  /** Readers that report the index as used, but for one question of the last round. */
  const timeWith = async (last) => {
    const readers = [];
    const open = async () => {
      const reader = { asked: [], closed: false };
      reader.close = async () => {
        reader.closed = true;
      };
      readers.push(reader);
      return reader;
    };
    const times = await timeIndexAlone(open, async (reader, query, onIndex) => {
      reader.asked.push(query);
      if (readers.length < 5 || query !== 'seg') onIndex('used');
      else if (last) onIndex(last);
    });
    return { times, readers };
  };

  it('asks a new reader every question in each of five rounds', async () => {
    const { times, readers } = await timeWith('used');
    expect(readers.map(({ asked }) => asked)).toEqual(Array(5).fill(QUESTIONS));
    expect(readers.every(({ closed }) => closed)).toBe(true);
    expect([times.first.length, times.rest.length]).toEqual([5, 5]);
  });

  it.each([
    ['rejected', 'index rejected for "seg", so the view was loaded'],
    ['bypassed', 'index bypassed for "seg", so the view was loaded'],
    [undefined, 'index not reported for "seg", so the view may be loaded'],
  ])('gives the reason and no time when the index is %s', async (status, why) => {
    const { times, readers } = await timeWith(status);
    expect(times).toEqual({ why: `no time: ${why}` });
    expect(readers.every(({ closed }) => closed)).toBe(true);
  });
});

describe('beginsInVain', () => {
  const ask = (found) => beginsInVain(['tok'], ['tokenizer', '7'], async () => found);

  it('is true while AKB lists nothing for a word that begins a longer one', async () => {
    expect(await ask([])).toBe(true);
    expect(await ask([['tok', 'token']])).toBe(true);
  });

  it('is false once AKB lists another memory by such a beginning', async () => {
    expect(await ask([['token', '3']])).toBe(false);
  });

  it('is false where no asked word begins one', async () => {
    expect(await beginsInVain(['tok'], ['ledger'], async () => [])).toBe(false);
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
  const none = new Map();

  it('goes by the words put in, in any form, and only by what is current', () => {
    expect([...both.full]).toEqual(['decision:D-1', 'observation:O-2']);
    expect([...both.part]).toEqual(['pattern:P-3']);
    expect([...relevantTo(memories, ['token']).full]).toEqual(['learning:L-6']);
    const either = relevantTo(memories, [['token', 'tokenizer']]);
    expect([...either.full]).toEqual(['learning:L-4', 'learning:L-6']);
  });

  it('scores the first ten answers alone', () => {
    const answers = ['learning:L-6', 'pattern:P-3', 'observation:O-2', 'decision:D-5'];
    const nothing = {
      relevant: 0,
      own: 0,
      first: null,
      part: 0,
      without: 0,
      lost: [],
      repeats: 0,
      other: 0,
    };
    expect(scoreOf(answers, both, none)).toEqual({
      ...nothing,
      relevant: 1,
      own: 1,
      first: 3,
      part: 1,
      without: 2,
    });
    const late = [...Array(10).fill('learning:L-6'), 'decision:D-1'];
    expect(scoreOf(late, both, none)).toEqual({ ...nothing, without: 10 });
    expect(scoreOf([], both, none)).toEqual(nothing);
    // What is no memory takes a place and counts for nothing else.
    const nodes = ['(memory_node)', 'decision:D-1', ...Array(9).fill('(memory_node)')];
    expect(scoreOf(nodes, both, none)).toEqual({
      ...nothing,
      relevant: 1,
      own: 1,
      first: 2,
      other: 9,
    });
  });

  it('counts a node and the memory it repeats once, at the place of the first', () => {
    // A node has the graph id of its memory. The first pair begins with the node, the second not.
    const hits = [
      'learning:L-6',
      'decision:D-1',
      'observation:O-2',
      'decision:D-1',
      'observation:O-2',
      '(memory_node)',
      '(memory_node)',
    ].map((name) => ({ name }));
    const names = onceEach(hits);
    expect(names).toHaveLength(hits.length);
    expect(scoreOf(names, both, none)).toEqual({
      relevant: 2,
      own: 2,
      first: 2,
      part: 0,
      without: 1,
      lost: [],
      repeats: 2,
      other: 2,
    });
  });

  it('counts a withheld one only as a lost place, relevant or not', () => {
    const withheld = new Map([
      ['decision:D-1', 'held back: synthetic'],
      ['pattern:P-3', 'closed: synthetic'],
    ]);
    const answers = ['decision:D-1', 'pattern:P-3', 'observation:O-2', 'learning:L-6'];
    expect(scoreOf(answers, both, withheld)).toEqual({
      relevant: 1,
      own: 2,
      first: 3,
      part: 0,
      without: 1,
      lost: ['decision:D-1', 'pattern:P-3'],
      repeats: 0,
      other: 0,
    });
    // Only the withheld one is missing on the other side, so nothing is worse there.
    const sides = [answers, ['observation:O-2']].map((names) => ({
      names,
      score: scoreOf(names, both, withheld),
    }));
    const { regressions, gains } = summaryOf([
      { query: 'same', sides, only: [[], []], withheld: [] },
    ]);
    expect([regressions, gains]).toEqual([[], []]);
  });

  it('names apart where a side has fewer only through withheld ones, in both directions', () => {
    const [one, two] = both.full;
    const withheld = new Map([[one, 'AKB lacks it: synthetic']]);
    const row = (query, cleo, akb) => ({
      query,
      sides: [cleo, akb].map((names) => ({ names, score: scoreOf(names, both, withheld) })),
      only: [[], []],
      withheld: [...withheld],
    });
    const { regressions, gains, onPurpose } = summaryOf([
      row('flush', [one, two], [two]),
      row('segment', [two], [two, one]),
      row('equal', [one], [one]),
      // A real regression stays in its own list alone.
      row('worse', [one, two], []),
    ]);
    expect(onPurpose).toEqual([
      [`"segment" CLEO 1, AKB 2 (${one}, AKB lacks it: synthetic)`],
      [`"flush" CLEO 2, AKB 1 (${one}, AKB lacks it: synthetic)`],
    ]);
    expect(regressions).toHaveLength(1);
    expect(regressions[0]).toContain('"worse" CLEO 1, AKB 0');
    expect(regressions[0]).not.toContain('never shows');
    expect(gains).toEqual([]);
  });

  it('says beside a regression how many places went to what CLEO never shows', () => {
    const side = (relevant, other) => ({
      names: [],
      score: { relevant, own: relevant, lost: [], other },
    });
    const { regressions } = summaryOf([
      { query: 'crowded', sides: [side(3, 0), side(1, 6)], only: [['a:1'], []], withheld: [] },
    ]);
    expect(regressions).toEqual([
      '"crowded" CLEO 3, AKB 1 (only CLEO: a:1; 6 of AKB\'s places hold what CLEO\'s search never shows)',
    ]);
  });

  it('withholds what either side leaves out for a known reason, and names every other gap', () => {
    const plain = { current: true, quality: null, extracted: false };
    const store = [
      { ...plain, name: 'pattern:P-1' },
      { ...plain, name: 'pattern:P-2', quality: 0.3 },
      { ...plain, name: 'pattern:P-3', quality: 0.1 },
      { ...plain, name: 'pattern:P-4' },
      { ...plain, name: 'pattern:P-5', quality: 0.1 },
      { ...plain, name: 'decision:D-6', extracted: true },
      { ...plain, name: 'decision:D-7' },
      { ...plain, name: 'decision:D-8' },
      { ...plain, name: 'decision:D-9', current: false },
    ];
    const held = new Map([
      ['pattern:P-4', 'names a peer'],
      ['pattern:P-5', 'names a peer'],
    ]);
    const audiences = new Map([
      ['pattern:P-1', 'internal'],
      ['pattern:P-2', 'internal'],
      ['pattern:P-3', 'internal'],
      ['decision:D-6', 'restricted'],
      ['decision:D-7', 'restricted'],
      // An ended one may be closed for its successor's sake, and no search shows it.
      ['decision:D-9', 'restricted'],
    ]);
    const low = 'CLEO drops it: its quality is under 0.3';
    const peer = 'AKB lacks it: names a peer';
    const closed = 'AKB closes it: a decision that reads as extracted';
    const faults = [
      'decision:D-7 is closed by the plan for no reason we know',
      'decision:D-8 is not in the plan, which gives no reason',
    ];
    const project = withheldBy(store, { floor: 0.3, held, audiences });
    expect([...project.withheld]).toEqual([
      ['pattern:P-3', low],
      ['pattern:P-4', peer],
      ['pattern:P-5', `${low}, and ${peer}`],
      ['decision:D-6', closed],
    ]);
    expect(project.faults).toEqual(faults);
    // CLEO's global search has no floor.
    const all = withheldBy(store, { floor: null, held, audiences });
    expect([...all.withheld.keys()]).toEqual(['pattern:P-4', 'pattern:P-5', 'decision:D-6']);
    expect(all.faults).toEqual(faults);
  });

  it('names a regression, the reverse and a side that finds nothing', () => {
    const row = (query, cleo, akb, withheld = none) => ({
      query,
      sides: [cleo, akb].map((names) => ({ names, score: scoreOf(names, both, withheld) })),
      only: [
        cleo.filter((name) => !akb.includes(name)),
        akb.filter((name) => !cleo.includes(name)),
      ],
      withheld: [...withheld].filter(([name]) => both.full.has(name)),
    });
    const [one, two] = both.full;
    expect(
      summaryOf([
        row('worse', [one, two], [two]),
        row('better', ['pattern:P-3'], [one], new Map([['pattern:P-3', 'closed: synthetic']])),
        row('silent', [], [one]),
        row('alike', [one], [two]),
        row('nothing', [one], []),
      ]),
    ).toEqual({
      regressions: [
        `"worse" CLEO 2, AKB 1 (only CLEO: ${one})`,
        `"nothing" CLEO 1, AKB 0 (only CLEO: ${one})`,
      ],
      gains: [
        `"better" CLEO 0, AKB 1 (only AKB: ${one}; places lost to withheld ones: CLEO 1, AKB 0, which can explain it)`,
        `"silent" CLEO 0, AKB 1 (only AKB: ${one})`,
      ],
      onPurpose: [[], []],
      silent: [['"silent"'], ['"nothing"']],
    });
  });
});
