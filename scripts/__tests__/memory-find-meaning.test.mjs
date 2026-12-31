/**
 * What the benchmarks of the search by meaning check and judge by themselves (T16150).
 * It needs no build and no model.
 *
 * @task T16150
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { judge, PASS } from '../bench/memory-evidence.mjs';
import { ARMS, inTurn, spread } from '../bench/memory-find-meaning.mjs';
import { checkModel, MODEL, makeModelCache } from '../lib/embedding-model.mjs';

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
  const fill = () => {
    mkdirSync(join(root, 'onnx'));
    for (const { name } of files) writeFileSync(join(root, name), name);
  };

  it('is taken with the listed bytes, and refused with a missing, longer or changed file', async () => {
    await expect(checkModel(root, files)).rejects.toThrow('has no file config.json');
    fill();
    await expect(checkModel(root, files)).resolves.toBeTruthy();
    const model = join(root, 'onnx/model.onnx');
    writeFileSync(model, 'onnx/model.onnx+');
    await expect(checkModel(root, files)).rejects.toThrow('another size');
    writeFileSync(model, 'onnx/model.0nnx');
    await expect(checkModel(root, files)).rejects.toThrow('is not the file of');
  });

  it('stands in a cache where the library looks for it, or not at all', () => {
    fill();
    const full = makeModelCache(join(root, 'full'), root);
    expect(existsSync(join(full, MODEL.name, 'onnx/model.onnx'))).toBe(true);
    const empty = makeModelCache(join(root, 'empty'));
    expect(existsSync(empty)).toBe(true);
    expect(existsSync(join(empty, MODEL.name))).toBe(false);
  });
});

describe('the arms', () => {
  it('each start a round once before any starts a second one', () => {
    const firsts = ARMS.map((_, round) => inTurn(ARMS, round)[0].name);
    expect(new Set(firsts).size).toBe(ARMS.length);
    expect(inTurn(ARMS, 7)).toHaveLength(ARMS.length);
    expect(new Set(inTurn(ARMS, 7))).toEqual(new Set(ARMS));
  });

  it('are given with the median, the least and the most', () => {
    expect(spread([30, 10, 20])).toBe('20 (10 to 30)');
  });
});

describe('the pass line', () => {
  const questions = [
    ...[1, 2, 3, 4].map((n) => ({ id: `other-${n}`, kind: 'related_other_words', right: ['A'] })),
    { id: 'plain', kind: 'related_same_words', right: ['A'] },
    ...[1, 2, 3].map((n) => ({ id: `empty-${n}`, kind: 'missing_field', right: [] })),
  ];
  const answers = (some) => new Map(questions.map(({ id }) => [id, some[id] ?? []]));
  const off = answers({ plain: ['A'], 'empty-1': ['T'] });

  it('was fixed before any run with vectors', () => {
    expect(PASS).toEqual({ recall: 0.1, mrr: 0.05, shown: 1 / 3 });
  });

  it('is met by one more answer in other words, nothing lost and a third that shows more', () => {
    const on = answers({
      'other-1': ['B', 'A'],
      plain: ['A', 'B'],
      'empty-1': ['T'],
      'empty-2': ['B'],
    });
    expect(judge(questions, off, on)).toEqual({
      other_words: { questions: 4, recall_off: 0, recall_on: 0.25, mrr_off: 0, mrr_on: 0.125 },
      plain: { questions: 1, recall_off: 1, recall_on: 1, mrr_off: 1, mrr_on: 1, lost: [] },
      without_answer: { questions: 3, shows_new: ['empty-2'] },
      passes: { other_words: true, plain: true, without_answer: true },
      passed: true,
    });
  });

  it.each([
    ['nothing is gained', { plain: ['A'], 'empty-1': ['T'] }, 'other_words'],
    [
      'the answer stands on the second page',
      { 'other-1': [...Array(10).fill('B'), 'A'], plain: ['A'] },
      'other_words',
    ],
    ['a plain answer moves down', { 'other-1': ['A'], plain: ['B', 'A'] }, 'plain'],
    [
      'two of three empty questions show more',
      { 'other-1': ['A'], plain: ['A'], 'empty-1': ['T', 'B'], 'empty-2': ['B'] },
      'without_answer',
    ],
  ])('is missed when %s', (_what, some, part) => {
    const { passes, passed } = judge(questions, off, answers(some));
    expect(passed).toBe(false);
    expect(passes[part]).toBe(false);
  });
});
