import { describe, expect, it } from 'vitest';
import {
  BROKEN_CHOOSERS,
  CHOOSERS,
  checkBrokenChooser,
  judgeChooser,
} from '../bench/knowledge-choose.mjs';
import {
  buildSet,
  keyOf,
  readAnswers,
  readQuestions,
  readRewordings,
} from '../bench/knowledge-set.mjs';

const answers = new Map(readAnswers().map((answer) => [answer.id, answer]));
const byName = new Map(buildSet('core').records.map((record) => [keyOf(record), record]));

describe('T16857: the second wording', () => {
  const reworded = readRewordings();
  const proofOf = ({ id }) => answers.get(id.slice(0, -1));

  it('asks at least sixty questions again, of every kind but edits', () => {
    expect(reworded.length).toBeGreaterThan(59);
    const kinds = new Set([...answers.values()].map(({ kind }) => kind));
    kinds.delete('edit'); // An edit names the text to change, so other words change the task.
    expect(new Set(reworded.map((one) => proofOf(one).kind))).toEqual(kinds);
    const first = new Map(readQuestions().map((question) => [question.id, question]));
    for (const { id, text, ...rest } of reworded) {
      const { id: _, text: before, ...same } = first.get(id.slice(0, -1));
      expect(rest).toEqual(same);
      expect(text).not.toBe(before);
    }
  });

  it('shares no longer word with the title or the text of the proof', () => {
    // Words that carry no content, and names: of projects, companies and months.
    const free = new Set(
      'about above after before there these those under until where which while would'.split(' '),
    );
    const names = new Set(['larkpost', 'larkport', 'hollin', 'august', 'december', 'september']);
    const wordsOf = (text) => text.toLowerCase().match(/\p{L}+/gu) ?? [];
    const stem = (word) => word.replace(/(?:ing|ed|es|s|e)$/, '');
    const shared = reworded.flatMap((question) => {
      const records = proofOf(question).proof.map((name) => byName.get(name));
      const there = new Set(
        records.flatMap(({ title = '', text = '' }) => wordsOf(`${title} ${text}`).map(stem)),
      );
      return wordsOf(question.text)
        .filter((word) => word.length > 4 && !free.has(word) && !names.has(word))
        .filter((word) => there.has(stem(word)))
        .map((word) => `${question.id} ${word}`);
    });
    expect(shared).toEqual([]);
  });
});

describe('T16857: choosers', () => {
  it('passes the plain one, and finds most proofs by their words but few by their meaning', async () => {
    const judged = await judgeChooser(CHOOSERS.bm25, { limits: [5] });
    expect(judged.failed).toEqual([]);
    const [first, second] = judged.coverage.map(({ rows: [all] }) => all.entry / all.questions);
    expect(first).toBeGreaterThan(0.9);
    expect(second).toBeLessThan(first);
    const [all] = judged.on_twin.rows;
    expect(all.entry / all.questions).toBeGreaterThan(0.9);
  });

  it.each(Object.keys(BROKEN_CHOOSERS))('catches %s', async (name) => {
    expect(await checkBrokenChooser(name)).toMatchObject({ caught: true });
  }, 60_000);
});
