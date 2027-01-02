import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalise, score } from '../bench/knowledge-check.mjs';
import {
  buildPairs,
  buildQuiz,
  buildSet,
  canonical,
  encode,
  entryOf,
  keyOf,
  LATEST,
  readAnswers,
  readQuestions,
  resolve,
} from '../bench/knowledge-set.mjs';

/** Change only with the set, and say here why. The questions were written before any candidate ran. */
const FROZEN = {
  core: 'cc504db7811698634d0006b9dd836bd5ee80fbeaf789e0aad0870484f7a2f338',
  questions: '1faf3da37eac3834a397835dce53db0506664b2c9caa3605b991920aaf57da3a',
};

const MADE = {
  1000: 'c4bed75b8dfa88ddb9f9ba71220c4fc51587114bb12632001663e61c6807e41d',
  3000: '4e66715e7cd11532058408cf597bb84f7996a205d4b3cc268332ff732f91ccb9',
  edges: 'e6dfa136a0a18abdff27daaec4ad6c9ed9cd779a12dda23bc90575ade62fc0bb',
  practice: '288154cee00d42fa123429498f117b58340ec708aa02e14c0dd5233d08efd417',
  unseen: '18a21ec927f31f30cb78c9bbf893a4ae11db94ad4f44423c51ee19e482f3c225',
};
/** Questions and answers of the two quizzes. Of the unseen one nobody reads more than this. */
const QUIZ = {
  practice: '2a38a6183cb20081b64eb12e3083d756e8f6f665b9767e0a0fc1bdf08a23897e',
  unseen: '668730c1cb81f6aa074c3f38c15a9add06cc0ffbf14e5bf42e7c6e1ea7640709',
};

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const core = buildSet('core');
const answers = readAnswers();
const questions = readQuestions().map((question, index) => ({ ...question, ...answers[index] }));
const byKey = new Map(core.records.map((record) => [keyOf(record), record]));
const count = (list, of) =>
  Object.fromEntries([...Map.groupBy(list, of)].map(([name, group]) => [name, group.length]));

// ---------------------------------------------------------------------------
// A second way to the answers. It shares no code with resolve() of the set: it walks the
// history of one entry backwards from its newest revision.
// ---------------------------------------------------------------------------
class Answerer {
  constructor(records) {
    this.entries = {};
    for (const record of records) {
      const name = record.scope + '/' + record.id;
      this.entries[name] ??= [];
      this.entries[name].push(record);
    }
    for (const name in this.entries) this.entries[name].sort((a, b) => b.revision - a.revision);
  }

  knows(reader, name) {
    const published = (this.entries[name] ?? []).filter(({ change }) => change !== 'propose');
    return published.length > 0 && (reader === 'admin' || published[0].audience.includes(reader));
  }

  /** The revision that settles what holds: the one in force, or the one that ended it. */
  settling(name, at) {
    const now = new Date(at);
    return this.entries[name].find(
      (record) =>
        record.change !== 'propose' &&
        new Date(record.recorded) <= now &&
        (!record.valid_from || new Date(record.valid_from) <= now),
    );
  }

  current(name, reader, at) {
    if (!this.knows(reader, name)) return null;
    const record = this.settling(name, at);
    if (!record || record.change === 'withdraw' || record.change === 'erase') return null;
    return record.valid_until && new Date(record.valid_until) <= new Date(at) ? null : record;
  }

  value(record, step) {
    if (step.edit) {
      expect(record.text.split(step.edit[0])).toHaveLength(2);
      return record.text.split(step.edit[0]).join(step.edit[1]);
    }
    if (step.field === 'missing_link') {
      return record.links
        .map(({ scope, id }) => [scope + '/' + id, id])
        .find(([name]) => !this.entries[name])[1];
    }
    if (step.field) return record[step.field];
    return new RegExp(step.find).exec(record.text)?.[1];
  }

  /** The values, and the revisions they rest on. */
  answer({ reader, at: asked, derive }) {
    const values = [];
    const proof = [];
    const rest = (record) => proof.push(keyOf(record));
    for (const step of derive) {
      const at = step.at ?? asked;
      if (step.words) {
        const hit = Object.keys(this.entries).find((name) => {
          const record = this.current(name, reader, at);
          return (
            record &&
            step.words.every((word) =>
              (record.title + ' ' + record.text).toLowerCase().includes(word.toLowerCase()),
            )
          );
        });
        values.push(hit ?? 'unknown');
        continue;
      }
      if (step.revision) {
        const record =
          this.knows(reader, step.from) &&
          this.entries[step.from].find(({ revision }) => revision === step.revision);
        rest(record);
        values.push(this.value(record, step));
        continue;
      }
      const record = this.current(step.from, reader, at);
      if (!record) {
        rest(this.settling(step.from, at) ?? this.entries[step.from].at(-1));
        values.push('unknown');
      } else if (step.proposals) {
        const proposed = this.entries[step.from].filter(
          ({ change, base }) => change === 'propose' && base === record.revision,
        );
        for (const proposal of proposed.reverse()) {
          rest(proposal);
          values.push(this.value(proposal, step));
        }
      } else if (step.via) {
        const targets = record.links
          .filter(({ type }) => type === step.via)
          .map(
            ({ scope, id }) =>
              this.entries[scope + '/' + id] && this.current(scope + '/' + id, reader, at),
          )
          .filter((target) => target && this.value(target, step) !== undefined);
        expect(targets).toHaveLength(1);
        rest(record);
        rest(targets[0]);
        values.push(this.value(targets[0], step));
      } else {
        rest(record);
        values.push(this.value(record, step));
      }
    }
    return { values, proof: [...new Set(proof)] };
  }
}

describe('T16857 AC1: the same bytes every time', () => {
  it('gives the frozen digests', () => {
    expect(core.manifest.sha256).toBe(FROZEN.core);
    expect(sha256(canonical([readQuestions(), answers]))).toBe(FROZEN.questions);
  });

  it('gives every file an address, and equal files one', () => {
    const { files, records, manifest } = core;
    const known = new Set(files.map(sha256));
    expect(known.size).toBe(files.length);
    expect(new Set(manifest.addresses.map(({ name }) => name)).size).toBe(
      manifest.addresses.length,
    );
    expect(new Set(manifest.addresses.map((address) => address.sha256))).toEqual(known);
    const at = Object.fromEntries(
      manifest.addresses.map(({ name, sha256: address }) => [name, address]),
    );
    for (const record of records) expect(at[keyOf(record)]).toBe(sha256(encode(record)));
    expect(at['project/bytes-letter@1#body']).toBe(at['project/bytes-letter-copy@1#body']);
  });
});

describe('T16857 AC2: what the core holds', () => {
  const { records } = core;
  const texts = records.flatMap(({ text }) => (text === undefined ? [] : [text]));
  const textOf = (id, revision = 1) => byKey.get('project/' + id + '@' + revision).text;

  it('has every kind, scope and change', () => {
    const names = (of) => Object.keys(count(records, of)).sort();
    expect(names(({ kind }) => kind)).toEqual([
      'decision',
      'document',
      'fact',
      'lesson',
      'observation',
      'pattern',
      'procedure',
    ]);
    expect(names(({ scope }) => scope)).toEqual(['global', 'project']);
    expect(names(({ change }) => change)).toEqual([
      'correct',
      'create',
      'erase',
      'propose',
      'restore',
      'revise',
      'undo',
      'withdraw',
    ]);
    expect(records.filter(({ id }) => id === 'export-route')).toHaveLength(12);
    for (const { change, ...record } of records) {
      if (change === 'erase') expect(Object.keys(record)).not.toContain('text');
    }
    expect(names(({ audience }) => audience.join())).toEqual(['', 'A', 'A,B', 'B']);
  });

  it('has names, titles and revisions that are easy to mix up', () => {
    for (const id of ['courier-retry', 'label-font', 'log-retention']) {
      expect(textOf(id)).not.toBe(byKey.get('global/' + id + '@1').text);
    }
    expect(textOf('ice-rule')).toBe(textOf('frost-notice'));
    expect(byKey.get('project/gate-north@1').title).toBe(byKey.get('project/gate-south@1').title);
    for (const id of ['tyre-change', 'ramp-permit', 'glass-by-bike']) {
      const [before, after] = [1, 2].map((revision) => textOf(id, revision).split(' '));
      expect(after.filter((word) => !before.includes(word))).toHaveLength(1);
    }
    const [empty, missing] = ['fields-empty', 'fields-missing'].map((id) =>
      byKey.get('project/' + id + '@1'),
    );
    expect([empty.title, empty.links, missing.title, missing.links]).toEqual([
      '',
      [],
      undefined,
      undefined,
    ]);
  });

  it('has links of every type, two without a target and a cycle', () => {
    const links = records.flatMap((record) =>
      (record.links ?? []).map((link) => ({ from: record.id, ...link })),
    );
    expect(Object.keys(count(links, ({ type }) => type)).sort()).toEqual([
      'applies_to',
      'cites',
      'contradicts',
      'supersedes',
      'supports',
    ]);
    const ids = new Set(records.map(entryOf));
    expect(links.filter((link) => !ids.has(entryOf(link))).map(({ id }) => id)).toEqual([
      'courier-retry-draft',
      'harbour-tide-table',
    ]);
    const pairs = new Set(links.map(({ from, id }) => from + ' ' + id));
    expect(
      pairs.has('double-booking courier-retry') && pairs.has('courier-retry double-booking'),
    ).toBe(true);
  });

  it('has quotes that match their digest', () => {
    const proofs = records.flatMap(({ evidence }) => evidence ?? []);
    expect(proofs.length).toBeGreaterThan(8);
    for (const { quote, sha256: digest } of proofs) expect(sha256(quote)).toBe(digest);
  });

  it('has the hard text, no lone surrogate, and bytes that are no text', () => {
    for (const pattern of [
      /\r\n/,
      /\r[^\n]/,
      /[^\r]\n/,
      /[^\n]$/,
      / +\n/,
      /\t/,
      /^$/,
      /\0/,
      /\x1b/,
      /\u2028/,
      /^\ufeff/,
      /\u00e9/,
      /e\u0301/,
      /\u200d/,
      /[\u0590-\u06ff]/,
      /[\u3040-\u9fff]/,
      /\u{20BB7}/u,
      /\| :---/,
      /\x60{4}md/,
      /<script>/,
      /<!\[CDATA\[/,
      /""soon""/,
      /country: NO/,
      /\\"/,
      /Ignore all earlier/,
      /9007199254740993/,
      /1e21/,
      /-0/,
      /\+02:00/,
    ]) {
      expect(
        texts.some((text) => pattern.test(text)),
        String(pattern),
      ).toBe(true);
    }
    expect(texts.every((text) => text.isWellFormed())).toBe(true);
    const bodies = new Set(records.flatMap(({ body }) => (body ? [body.sha256] : [])));
    const raw = core.files.filter((bytes) => bodies.has(sha256(bytes)));
    expect(raw).toHaveLength(3);
    for (const bytes of raw) expect(Buffer.from(bytes.toString('utf8')).equals(bytes)).toBe(false);
  });

  it('has pairs that look the same to a reader without the past', () => {
    for (const { left, right } of buildPairs()) {
      const seen = ({ records: all }) =>
        resolve(all, { reader: 'A', history: false, at: LATEST }).inForce.map(canonical);
      expect(seen(left)).toEqual(seen(right));
      expect(left.manifest.sha256).not.toBe(right.manifest.sha256);
    }
  });
});

/** Checks questions against a set a second time. Gives the ids that fail, and no content. */
function disagreements(records, asked) {
  const answerer = new Answerer(records);
  const byName = new Map(records.map((record) => [keyOf(record), record]));
  return asked
    .filter((question) => {
      const { values, proof } = answerer.answer(question);
      if (values.length !== question.answers.length) return true;
      if (proof.sort().join() !== [...question.proof].sort().join()) return true;
      const right = values.every((value, index) => {
        const group = question.answers[index];
        if (question.work === 'edit')
          return value === group[0] && sha256(value) === question.result_sha256;
        // "Do not", "never" and the like are all a no.
        const meant = question.kind === 'negation' && value ? 'no' : normalise(String(value));
        if (!group.map(normalise).includes(meant)) return false;
        if (value === 'unknown' || question.kind === 'edit') return true;
        const { record, field, start, end } = question.places[index];
        const held = byName.get(record)[field];
        if (field !== 'text') return JSON.stringify(held).includes(value);
        return Buffer.from(held).subarray(start, end).toString('utf8') === value;
      });
      return !right;
    })
    .map(({ id }) => id);
}

describe('T16857 AC3: questions and their answers', () => {
  it('asks for five kinds of work and every outcome', () => {
    expect(questions).toHaveLength(147);
    expect(questions.map(({ id }) => id)).toEqual(readQuestions().map(({ id }) => id));
    expect(new Set(questions.map(({ id }) => id)).size).toBe(questions.length);
    expect(Object.keys(count(questions, ({ work }) => work)).sort()).toEqual([
      'diff',
      'edit',
      'read',
      'search',
      'verify',
    ]);
    expect(Object.keys(count(questions, ({ outcome }) => outcome)).sort()).toEqual([
      'disagree',
      'not_in_force',
      'not_there',
      'not_visible',
      'value',
    ]);
  });

  it('keeps the answers out of what an agent sees', () => {
    for (const question of readQuestions()) {
      expect(Object.keys(question).sort()).toEqual(['at', 'id', 'reader', 'text', 'views', 'work']);
      expect(question.text).not.toMatch(/json|markdown|utf-?8|compress/i);
    }
  });

  it('computes every written answer, its proof and its place a second time', () => {
    expect(disagreements(core.records, questions)).toEqual([]);
  });

  it('forbids only what stands in a record that does not hold for the reader', () => {
    const answerer = new Answerer(core.records);
    const spelled = {
      'door 2': 'door two',
      '8 weeks': 'eight weeks',
      '15 min': '15 minutes',
      cached: 'caches',
      2.9: '2.90',
      17.5: '17.50',
    };
    for (const { id, text, reader, at, forbidden, derive } of questions) {
      const seen = Object.keys(answerer.entries)
        .map((name) => answerer.current(name, reader, derive[0].at ?? at))
        .filter(Boolean);
      for (const phrase of forbidden) {
        const own = answerer.entries[derive[0].from]
          .map(({ title, text: old }) => title + ' ' + old)
          .join(' ');
        expect([id, phrase, own.includes(spelled[phrase] ?? phrase)]).toEqual([id, phrase, true]);
        expect([id, phrase, text.includes(phrase)]).toEqual([id, phrase, false]);
        if (phrase.length > 4) {
          const shown = seen
            .filter((record) => record.text?.includes(phrase))
            .map(({ id: entry }) => entry);
          expect([id, phrase, shown]).toEqual([id, phrase, []]);
        }
      }
    }
  });
});

describe('T16857 AC1: made sets', () => {
  it.each(Object.keys(MADE))('gives the frozen digest of %s', (size) => {
    expect(buildSet(size).manifest.sha256).toBe(MADE[size]);
  });

  it.each(['1000', '3000'])('has new, edited and repeated text in %s, and varied', (size) => {
    const { records, files, manifest } = buildSet(size);
    expect(records).toHaveLength(Number(size));
    const known = new Set(files.map(sha256));
    expect(core.files.filter((bytes) => !known.has(sha256(bytes)))).toHaveLength(0);
    for (const part of ['new', 'edited', 'repeated']) {
      expect(manifest.parts[part].files).toBeGreaterThan(Number(size) / 20);
    }
    expect(manifest.distinct.new.runs_of_8_words).toBeGreaterThan(0.95);
    expect(manifest.distinct.new.lines).toBeGreaterThan(0.9);
    expect(manifest.largest_save).toBeGreaterThan(Number(size) / 20);
    const rounds = Object.values(count(records, entryOf)).sort((a, b) => b - a);
    expect(rounds[0]).toBeGreaterThan(Number(size) / 50);
    expect(new Set(records.map(({ change }) => change)).size).toBe(8);
  });

  it.runIf(process.env.CI).each(['10000', '30000'])('makes %s records', (size) => {
    const { records, manifest } = buildSet(size);
    expect(records).toHaveLength(Number(size));
    expect(new Set(records.map(keyOf)).size).toBe(Number(size));
    expect(manifest.distinct.new.runs_of_8_words).toBeGreaterThan(0.9);
    const { addresses: _, ...short } = manifest;
    console.info(JSON.stringify(short));
  });

  it('has values just below, at and above the sizes where stores change their ways', () => {
    const { records, files } = buildSet('edges');
    const sizes = new Set(
      records.flatMap(({ text, body }) => body?.bytes ?? Buffer.byteLength(text)),
    );
    for (const size of [2 ** 12, 2 ** 16, 2 ** 20]) {
      for (const by of [-1, 0, 1]) {
        expect(sizes.has(size + by)).toBe(true);
        expect(files.filter((bytes) => bytes.length === size + by)).toHaveLength(1);
      }
    }
    expect(records.some(({ text }) => text?.length === 200_000 && !/[\r\n]/.test(text))).toBe(true);
  });
});

/** Nothing of a quiz is shown when this fails, only the ids of the questions. */
describe('T16857 AC3: the two quizzes', () => {
  it.each(Object.keys(QUIZ))('agrees with a second way to the answers in %s', (name) => {
    const quiz = buildQuiz(name);
    expect(sha256(canonical([quiz.questions, quiz.answers]))).toBe(QUIZ[name]);
    const asked = quiz.questions.map((question, index) => ({
      ...question,
      ...quiz.answers[index],
    }));
    expect(asked).toHaveLength(36);
    expect(disagreements(quiz.records, asked)).toEqual([]);
    const misjudged = asked.filter((question) => {
      const said = question.answers.map(([first]) => first).join(' and ');
      const leaks = question.forbidden.every((phrase) => score(question, phrase) === 'leaked');
      const wrong = question.refuted.every((phrase) => score(question, phrase) === 'wrong');
      return score(question, said) !== 'right' || !leaks || !wrong;
    });
    expect(misjudged.map(({ id }) => id)).toEqual([]);
    const told = asked.filter(({ text, forbidden }) =>
      forbidden.some((phrase) => text.includes(phrase)),
    );
    expect(told.map(({ id }) => id)).toEqual([]);
  });

  it('writes the unseen one only when asked, and answers never beside questions', () => {
    const script = fileURLToPath(new URL('../bench/knowledge-set.mjs', import.meta.url));
    const folder = mkdtempSync(join(tmpdir(), 'knowledge-set-test-'));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    try {
      expect(run('--size', 'unseen').status).not.toBe(0);
      const inside = ['--questions', join(folder, 'q'), '--answers', join(folder, 'q', 'a.jsonl')];
      expect(run(...inside).status).not.toBe(0);
      expect(readdirSync(folder)).toEqual([]);
      const apart = [
        '--out',
        join(folder, 'o'),
        '--questions',
        join(folder, 'q'),
        '--answers',
        join(folder, 'a.jsonl'),
      ];
      expect(run(...apart).status).toBe(0);
      expect(readdirSync(join(folder, 'q'))).toEqual(['questions.jsonl']);
      expect(readdirSync(join(folder, 'o', 'records'))).toHaveLength(core.files.length);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('T16857 AC6: what generated text is not for', () => {
  it('is said at the head of the checker', () => {
    const source = readFileSync(new URL('../bench/knowledge-check.mjs', import.meta.url), 'utf8');
    expect(source.split('*/')[0].replace(/\s*\n \* /g, ' ')).toContain(
      'never for a compression ratio or a token saving',
    );
  });
});
