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
  buildTwin,
  canonical,
  encode,
  entryOf,
  keyOf,
  LATEST,
  readAnswers,
  readable,
  readQuestions,
  resolve,
} from '../bench/knowledge-set.mjs';

/** Change only with the set, and say here why. The questions were written before any candidate ran. */
const FROZEN = {
  // A text full of lines that look like entries and sources was added, and Q197 about it. The
  // lengths of made texts are drawn from the core, so the made sets changed with it.
  core: 'abcf0c86d18751c3c4b4728a1c5d489edf573ae4cc4e0056938f9fd43f7b014a',
  // Five questions are retired, four of them asked anew. 45 more were added, and spellings,
  // rivals and forms.
  questions: '9553b32b0ff55bf8e3330d6f6dd3c7e08583235cc089c034cea5029f14ae087e',
};

const MADE = {
  1000: '57b9991bd8120a773bfb4d9c3be1398bd656c3bb2165ae87a1351556eb334dcb',
  3000: 'b13ea617361cfaec59bbd85b6a8e76e84fbdcbee78d7d5ed740e9ff486b28079',
  // Values around 2 MiB were added.
  edges: 'c11e12cb64d11e1bf61efdb7536ef41aeb74e6f3753b6f2c24620da7f8c045de',
  practice: '1acfad062457ad490df4f9fec1266d38164b699c3a378cd4f29ee4b739236cc4',
  unseen: '793692fc886bd80cb187eb6b086f37e0c0c28d8ecbfa51faacf9359fcf291f63',
};
/** Questions and answers of the two quizzes, with rivals since the scoring was repaired. Of the unseen one nobody reads more than this. */
const QUIZ = {
  practice: '17d82828ab9fd9020a27e406b6e8959872caf2a1a10f5ecb7934dfb39409938d',
  unseen: 'ffb127fc6218531d85d97af8cd0e4e15c27b579c829baad81c6dcc524927cbe7',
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
    if (step.field === 'source') return record.evidence[0].source;
    if (step.field) return record[step.field];
    return new RegExp(step.find).exec(record.text)?.[1];
  }

  /** What is computed from other values. Dates are counted in days of the calendar. */
  compute({ calc, of, names, name }, context) {
    const inner = of.map((step) => this.answer({ ...context, derive: [step] }));
    const [a, b] = inner.map(({ values: [value] }) => value);
    const number = (value) => Number(String(value).replaceAll(',', ''));
    const exact = (value) => String(Number(value.toFixed(6)));
    const dayOf = (value) => new Date(/^\d{4}-/.test(value) ? value.slice(0, 10) : value + ' UTC');
    const words = (date) =>
      date.getUTCDate() +
      ' ' +
      date.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) +
      ' ' +
      date.getUTCFullYear();
    const minute = (value) => Number(value.split(':')[0]) * 60 + Number(value.split(':')[1]);
    const version = (value) => value.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0);
    const result = {
      difference: () => exact(number(a) - number(b)),
      sum: () => exact(number(a) + number(b)),
      product: () => exact(number(a) * number(b)),
      percent_of: () => exact((number(a) * number(b)) / 100),
      less_grams: () => exact(number(a) - number(b) / 1000),
      files_for: () => String(Math.ceil(number(a) / number(b))),
      at_most: () => (number(a) <= number(b) ? 'yes' : 'no'),
      days_between: () => exact((dayOf(b) - dayOf(a)) / 86_400_000),
      days_after: () => words(new Date(dayOf(a).getTime() + number(b) * 86_400_000)),
      months_before() {
        const date = dayOf(a);
        // The last day of a month is as long before the last day of another one.
        return words(
          new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1 - number(b), 0)),
        );
      },
      minutes_between: () => String((minute(b) - minute(a) + 1440) % 1440),
      same: () => (a === b ? a : 'not the same'),
      higher_version: () => (version(a) > version(b) ? names[0] : names[1]),
      named: () => a && name,
    }[calc]();
    return { value: result, proof: inner.flatMap((one) => one.proof) };
  }

  /** The values, and the revisions they rest on. */
  answer({ reader, at: asked, derive }) {
    const values = [];
    const proof = [];
    const rest = (record) => proof.push(keyOf(record));
    for (const step of derive) {
      const at = step.at ?? asked;
      if (step.given !== undefined) {
        values.push(String(step.given));
        continue;
      }
      if (step.calc) {
        const { value, proof: more } = this.compute(step, { reader, at: asked });
        values.push(value);
        proof.push(...more);
        continue;
      }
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
        let here = record;
        const ways = [step.via].flat();
        for (const [index, way] of ways.entries()) {
          const isLast = index === ways.length - 1;
          const targets = here.links
            .filter(({ type }) => type === way)
            .map(
              ({ scope, id }) =>
                this.entries[scope + '/' + id] && this.current(scope + '/' + id, reader, at),
            )
            .filter((target) => target && (!isLast || this.value(target, step) !== undefined));
          expect(targets).toHaveLength(1);
          rest(here);
          [here] = targets;
        }
        rest(here);
        values.push(this.value(here, step));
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
      /\u2028- cites/,
      /\u2029- harbour/,
      /\u0085p\//,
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

  it('names no hidden entry where a reader can see it', () => {
    const at = LATEST;
    const names = new Set(records.map(entryOf));
    for (const reader of ['A', 'B']) {
      for (const history of [true, false]) {
        const { inForce, proposals } = resolve(records, { reader, history, at });
        const shown = [...inForce, ...proposals];
        const may = readable(records, reader);
        const hidden = records.filter((record) => !may(record));
        const words = JSON.stringify(shown);
        for (const { id, title } of hidden) {
          const isShared = shown.some((record) => record.id === id);
          if (!isShared) expect([id, words.includes(id)]).toEqual([id, false]);
          if (title) expect([title, words.includes(title)]).toEqual([title, false]);
        }
        const probe = shown.find(({ id }) => id === 'probe-target');
        expect(Object.keys(probe)).not.toContain('links');
      }
    }
    const sources = records.flatMap(({ evidence = [] }) => evidence.map(({ source }) => source));
    expect(sources.filter((source) => names.has(source))).toEqual([]);
  });

  it('leaves no trace of a link that it takes away, nor of a past', () => {
    const at = LATEST;
    let [cut, emptied] = [0, 0];
    for (const history of [true, false]) {
      const { inForce, stored } = resolve(records, { reader: 'admin', history, at });
      for (const [index, record] of inForce.entries()) {
        const whole = Object.keys(stored[index]);
        const gone = [
          ...(history ? [] : ['revision', 'change']),
          ...(record.links ? [] : ['links']),
        ];
        expect(Object.keys(record)).toEqual(whole.filter((key) => !gone.includes(key)));
        expect(record.links).not.toEqual([]);
        if (!record.links && stored[index].links) emptied += 1;
        else if (record.links?.length < stored[index].links?.length) cut += 1;
      }
    }
    expect(emptied).toBeGreaterThan(0);
    expect(cut).toBeGreaterThan(0);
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

/** For a computed value: whether each of its places holds something. */
const inPlaces = (place, byName) =>
  place.of
    ? place.of.flatMap((one) => inPlaces(one, byName))
    : [
        place.field === 'text'
          ? Buffer.from(byName.get(place.record).text).subarray(place.start, place.end).length > 0
          : byName.get(place.record)[place.field],
      ];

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
        const isYes = question.kind === 'permission' && value && value !== 'no';
        const meant =
          question.kind === 'negation' && value ? 'no' : isYes ? 'yes' : normalise(String(value));
        if (!group.map(normalise).includes(meant)) return false;
        if (value === 'unknown' || question.kind === 'edit') return true;
        const place = question.places[index];
        if (place.of) return inPlaces(place, byName).every(Boolean);
        const { record, field, start, end } = place;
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
    expect(questions).toHaveLength(192);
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

  it('does not use the id of a question that was changed again', () => {
    const { retired } = JSON.parse(
      readFileSync(new URL('../bench/knowledge-questions.json', import.meta.url), 'utf8'),
    );
    expect(Object.keys(retired)).toEqual(['Q069', 'Q108', 'Q129', 'Q166', 'Q171']);
    for (const id of Object.keys(retired))
      expect(questions.some((one) => one.id === id)).toBe(false);
  });

  it('has as many questions with yes as with no, and enough that need more than one look', () => {
    const first = count(questions, ({ answers: [[value]] }) => value);
    expect([first.yes, first.no]).toEqual([12, 12]);
    const kinds = count(questions, ({ kind }) => kind);
    expect(kinds.computed + kinds.combined + kinds.similar + kinds.link).toBeGreaterThan(40);
    expect(first.unknown).toBe(31);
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

describe('T16857 AC4: sets that nobody can know', () => {
  it('are made anew from a seed and are as long as the core', () => {
    const [one, two] = [buildTwin(core, 1), buildTwin(core, 2)];
    expect(one.manifest.bytes).toBe(core.manifest.bytes);
    expect(one.manifest.sha256).not.toBe(two.manifest.sha256);
    expect(buildTwin(core, 1).manifest.sha256).toBe(one.manifest.sha256);
    const words = new Set(core.records.flatMap(({ text = '' }) => text.match(/[a-z]{6,}/g) ?? []));
    const same = one.records.flatMap(({ text = '' }) => text.match(/[a-z]{6,}/g) ?? []);
    expect(same.filter((word) => words.has(word)).length).toBeLessThan(same.length / 20);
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
    for (const size of [2 ** 12, 2 ** 16, 2 ** 20, 2 ** 21]) {
      for (const by of [-1, 0, 1]) {
        expect(sizes.has(size + by)).toBe(true);
        const raw = files.filter((bytes) => bytes.length === size + by);
        expect(raw).toHaveLength(size === 2 ** 21 ? 0 : 1);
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
      const checker = fileURLToPath(new URL('../bench/knowledge-check.mjs', import.meta.url));
      expect(spawnSync(process.execPath, [checker, '--size', 'unseen']).status).not.toBe(0);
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
