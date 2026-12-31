/**
 * What the benchmarks of the search by meaning check and count by themselves (T16150).
 * It needs no build and no model.
 *
 * @task T16150
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tally } from '../bench/memory-evidence.mjs';
import { ARMS, inTurn, spread } from '../bench/memory-find-meaning.mjs';
import { copyModel, MODEL, onlyCacheEnv } from '../lib/embedding-model.mjs';

describe('the model folder', () => {
  let root;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cleo-bench-model-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const digest = (text) => createHash('sha256').update(text).digest('hex');
  const files = ['config.json', 'onnx/model.onnx'].map((name) => ({
    name,
    size: name.length,
    sha256: digest(name),
  }));

  it('is copied and checked, and refused with a missing, added, longer or changed file', async () => {
    const model = join(root, 'model');
    const cache = join(root, 'cache');
    const copy = () => copyModel(model, cache, files);
    await expect(copy()).rejects.toThrow('there is no model folder');
    mkdirSync(join(model, 'onnx'), { recursive: true });
    writeFileSync(join(model, 'config.json'), 'config.json');
    await expect(copy()).rejects.toThrow('the listed files and no other');
    const weights = join(model, 'onnx/model.onnx');
    writeFileSync(weights, 'onnx/model.onnx');
    expect(await copy()).toBe(cache);
    // What happens to the folder afterwards does not reach the copy.
    writeFileSync(weights, 'onnx/model.onnx+');
    const copied = join(cache, MODEL.name, 'onnx/model.onnx');
    expect(readFileSync(copied, 'utf8')).toBe('onnx/model.onnx');
    await expect(copy()).rejects.toThrow('another size');
    writeFileSync(weights, 'onnx/model.0nnx');
    await expect(copy()).rejects.toThrow('is not the file of');
    writeFileSync(weights, 'onnx/model.onnx');
    writeFileSync(join(model, 'onnx/other.onnx'), '');
    await expect(copy()).rejects.toThrow('the listed files and no other');
  });

  it('is all a process may load, and it and its children may open no connection', () => {
    const tries = `
      const said = [];
      const { connect } = require('node:net');
      for (const go of [
        () => fetch('http://127.0.0.1:9'),
        () => connect(9, '127.0.0.1'),
        () => connect({ port: 9, host: '127.0.0.1' }),
        () => require('node:http').get('http://127.0.0.1:9/some/path'),
      ]) {
        try {
          const left = await go();
          await new Promise((_, reject) => left.once('error', reject));
        } catch (error) {
          said.push(error.message);
        }
      }
      return said.join();`;
    const child = `(async () => {${tries}})().then((said) => process.stdout.write(said))`;
    const parent = `const { spawnSync } = require('node:child_process');
      process.stdout.write(spawnSync(process.execPath, ['-e', process.argv[1]], { encoding: 'utf8' }).stdout);`;
    const env = onlyCacheEnv({ PATH: process.env.PATH }, root);
    const all = Array(4).fill('this benchmark uses no network').join();
    for (const args of [
      ['-e', child],
      ['-e', parent, child],
    ]) {
      expect(spawnSync(process.execPath, args, { env, encoding: 'utf8' }).stdout).toBe(all);
    }
  });
});

describe('the arms', () => {
  it('run at each place in both directions, so that their neighbours change', () => {
    const rounds = Array.from({ length: 2 * ARMS.length }, (_, round) => inTurn(ARMS, round));
    for (const order of rounds) expect(new Set(order)).toEqual(new Set(ARMS));
    for (const place of ARMS.keys()) {
      const there = rounds.map((order) => order[place]);
      for (const arm of ARMS) expect(there.filter((one) => one === arm)).toHaveLength(2);
    }
    const [model, others] = ['model', 'no model'].map((name) => ARMS.find((a) => a.name === name));
    const before = rounds.filter((order) => order.indexOf(others) < order.indexOf(model)).length;
    expect(before).toBe(ARMS.length);
  });

  it('are given with the median, the least and the most', () => {
    expect(spread([30, 10, 20])).toBe('20 (10 to 30)');
  });
});

describe('the count by question', () => {
  const questions = [
    { id: 't1', part: 'tuning', kind: 'related_other_words', right: ['A'] },
    { id: 't2', part: 'tuning', kind: 'related_other_words', right: ['A'] },
    { id: 't3', part: 'tuning', kind: 'citations', right: ['A', 'B'] },
    { id: 't4', part: 'tuning', kind: 'missing_field', right: [] },
    { id: 'h1', part: 'held_out', kind: 'related_other_words', right: ['A'] },
  ];
  const way = (some) => new Map(questions.map(({ id }) => [id, some[id] ?? []]));
  const lines = tally(
    questions,
    {
      off: way({ t3: ['A', 'B'], t4: ['X'] }),
      rule: way({ t1: ['X', 'A'], t2: [...Array(10).fill('X'), 'A'], t3: ['A', 'B'], t4: ['X'] }),
      always: way({ t1: ['A'], t3: ['X', 'A'], t4: ['X', 'Y'], h1: ['A'] }),
    },
    new Set(['t1', 't2']),
  );
  const none = { more_than_off: [], fewer_than_off: [], later_than_off: [] };

  it('keeps the halves and the groups apart, and names the questions that reached the vectors', () => {
    expect(
      lines.map(({ part, group, questions: count, rule_searched_vectors: reached }) => [
        part,
        group,
        count,
        reached,
      ]),
    ).toEqual([
      ['tuning', 'in other words', 2, ['t1', 't2']],
      ['tuning', 'other questions with an answer', 1, []],
      ['tuning', 'without an answer', 1, []],
      ['held_out', 'in other words', 1, []],
    ]);
  });

  it('counts answers on the first page, gained, lost and moved down', () => {
    const [words, others] = lines;
    expect(words.off).toEqual({ found: 0, places: [null, null], ...none });
    expect(words.rule).toEqual({ found: 1, places: [2, null], ...none, more_than_off: ['t1'] });
    expect(others.always).toEqual({
      found: 1,
      places: [2],
      ...none,
      fewer_than_off: ['t3'],
      later_than_off: ['t3'],
    });
  });

  it('counts what a question without an answer shows, and what it did not show before', () => {
    const { off, rule, always } = lines[2];
    expect(off).toEqual({ shows_something: 1, shows_what_off_does_not: [] });
    expect(rule).toEqual(off);
    expect(always).toEqual({ shows_something: 1, shows_what_off_does_not: ['t4'] });
  });
});
