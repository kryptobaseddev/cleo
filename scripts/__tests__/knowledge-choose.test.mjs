import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { withoutEntries, withoutPast } from '../bench/knowledge-check.mjs';
import {
  BROKEN_CHOOSERS,
  CHOOSERS,
  checkBrokenChooser,
  joined,
  judgeChooser,
  phrasingsNow,
  sharedWith,
  wordsShown,
} from '../bench/knowledge-choose.mjs';
import {
  buildSet,
  entryOf,
  keyOf,
  LATEST,
  readAnswers,
  readable,
  readQuestions,
  readRewordings,
  resolve,
} from '../bench/knowledge-set.mjs';
import { recordsIn } from '../bench/knowledge-views.mjs';

const MODULE = new URL('../bench/knowledge-choose.mjs', import.meta.url);
const answers = new Map(readAnswers().map((answer) => [answer.id, answer]));
const byName = new Map(buildSet('core').records.map((record) => [keyOf(record), record]));

describe('T16857: the second wording', () => {
  it('does not use the id of a wording that was changed again', () => {
    const path = new URL('../bench/knowledge-wordings.json', import.meta.url);
    const { retired, wordings } = JSON.parse(readFileSync(path, 'utf8'));
    expect(Object.keys(retired).filter((id) => wordings[id])).toEqual([]);
    const ids = Object.keys(wordings).map((id) => id.slice(0, -1));
    expect(new Set(ids).size).toBe(ids.length);
  });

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
    const { core_and_twin, not_checked } = judged.summary;
    expect(core_and_twin.map(({ wording, core }) => [wording, core])).toEqual(
      judged.coverage.map(({ wording, rows: [row] }) => [wording, row.entry]),
    );
    expect(core_and_twin[0].twin).toBe(all.entry);
    expect(not_checked).toBe('larger sizes were not checked: 1000, 3000, 10000, 30000');
  });

  it('lists the words of titles as if hidden and denied entries had never been', () => {
    const { records, files } = buildSet('core');
    const all = wordsShown(records, { reader: 'admin', history: true, at: LATEST });
    expect(all).toEqual([...new Set(all)].sort());
    expect(all.every((word) => /^\p{L}{4,}$/u.test(word))).toBe(true);
    for (const reader of ['A', 'B']) {
      for (const at of ['2031-03-01T00:00:00Z', LATEST]) {
        const query = { reader, history: true, at };
        const denied = ['project/export-route'];
        const may = readable(records, reader, denied);
        const gone = new Set(records.filter((record) => !may(record)).map(entryOf));
        const pure = recordsIn(withoutEntries(files, records, gone));
        const shown = wordsShown(records, { ...query, denied });
        expect(shown).toEqual(wordsShown(pure, query));
        expect(shown.length).toBeLessThan(wordsShown(records, query).length);
      }
    }
  });

  it('takes the phrasings of the revision in force, with and without a past', () => {
    const { records, files } = buildSet('core');
    const query = { reader: 'A', history: false, at: LATEST };
    const { stored } = resolve(records, query);
    const phrasings = {
      'project/courier-retry@1': ['zebra umbrella'],
      'project/courier-retry@2': ['violin lantern'],
    };
    const { prepare, choose } = CHOOSERS.bm25;
    const past = prepare(files, { ...query, phrasings });
    const now = phrasingsNow(stored, phrasings);
    const none = prepare(withoutPast(files, stored), { ...query, phrasings: now });
    for (const handle of [past, none]) {
      const ask = (question) => choose(handle, { ...query, question, limit: 3 });
      expect(ask('violin lantern')).toEqual(['project/courier-retry']);
      expect(ask('zebra umbrella')).toEqual([]);
    }
  });

  it('joins lists by reciprocal rank, and leaves one list as it is', () => {
    expect(joined([['a', 'b', 'c']], 2)).toEqual(['a', 'b']);
    expect(joined([['a', 'b'], ['c', 'b'], []], 3)).toEqual(['b', 'a', 'c']);
  });

  it('finds more when searches or phrasings say it in the words of the other side', async () => {
    const second = readRewordings();
    const first = new Map(readQuestions().map(({ id, text }) => [id, text]));
    const before = (id) => first.get(id.slice(0, -1));
    const searches = new Map(second.map(({ id }) => [id, [before(id)]]));
    const phrasings = {};
    for (const { id, text } of second) {
      for (const name of answers.get(id.slice(0, -1)).proof) {
        phrasings[name] = [...(phrasings[name] ?? []), text];
      }
    }
    const found = async (more) => {
      const { failed, coverage } = await judgeChooser(CHOOSERS.bm25, { limits: [5], ...more });
      expect(failed).toEqual([]);
      return coverage[1].rows[0].entry;
    };
    const plain = await found({});
    expect(await found({ searches })).toBeGreaterThan(plain);
    expect(await found({ phrasings })).toBeGreaterThan(plain);
  });

  it('can itself be used by a module, and says when the source reads the questions', () => {
    const folder = mkdtempSync(join(tmpdir(), 'knowledge-choose-test-'));
    try {
      const path = join(folder, 'mine.mjs');
      const code = [
        `import { CHOOSERS } from ${JSON.stringify(MODULE.href)};`,
        'export const { prepare, choose } = CHOOSERS.bm25; // not by readAnswers()',
      ];
      writeFileSync(path, code.join('\n'));
      const args = ['--choose', path, '--size', 'core', '--limit', '5'];
      const run = spawnSync(process.execPath, [fileURLToPath(MODULE), ...args], {
        encoding: 'utf8',
        maxBuffer: 2 ** 26,
      });
      expect(run.status).toBe(3);
      const [{ source, on_twin }] = JSON.parse(run.stdout).choosers;
      expect([source.reads_questions, on_twin.looks_known]).toEqual([true, false]);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it('tells how much of the questions stands in the texts that belong to them', () => {
    const all = new Map(
      [...readQuestions(), ...readRewordings()].map(({ id, text }) => [id, text]),
    );
    const same = sharedWith(({ id }) => [`So: ${all.get(id)}`]);
    expect(same.first_wording.whole).toBe(readQuestions().length);
    expect(same.second_wording.whole).toBe(readRewordings().length);
    const none = sharedWith(() => ['zebra umbrella']).first_wording;
    expect([none.whole, none.shared]).toEqual([0, 0]);
    expect(none.words).toBeGreaterThan(0);
  });

  // This one prepares nothing: it reads the questions and the whole store again at each of its
  // 16,000 calls. That is ten times the work of the others, and a busy machine needs over a minute.
  const SLOW = 'knows_the_questions';
  const isCaught = async (name) =>
    expect(await checkBrokenChooser(name)).toMatchObject({ caught: true });
  it.each(Object.keys(BROKEN_CHOOSERS).filter((name) => name !== SLOW))(
    'catches %s',
    isCaught,
    60_000,
  );
  it(`catches ${SLOW}`, () => isCaught(SLOW), 180_000);
});
