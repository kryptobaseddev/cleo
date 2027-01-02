import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalise } from '../bench/knowledge-check.mjs';
import { buildSet, canonical, keyOf, readQuestions } from '../bench/knowledge-set.mjs';

/** Change only with the set, and say here why. The questions were written before any candidate ran. */
const FROZEN = {
  small: 'd089aad6c31aae4ee3cb7b89de56c9a3c7b7090352656adbd38d07fc1db8117e',
  medium: '177077ad49832a91e35f9b80a0b5538aa034e7ddf0fe8a6ecfc27e97913d155d',
  questions: 'bec57274e286370c5ad78733263b2a78760fc02a83dc54b52fa5c0efa4d3a66a',
};

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const small = buildSet('small');
const medium = buildSet('medium');
const open = readQuestions();
const held = readQuestions({ held: true });
const questions = [...open, ...held];
const byKey = new Map(small.records.map((record) => [keyOf(record), record]));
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
    expect(small.manifest.sha256).toBe(FROZEN.small);
    expect(medium.manifest.sha256).toBe(FROZEN.medium);
    expect(sha256(canonical(questions))).toBe(FROZEN.questions);
    expect(buildSet('medium').manifest).toEqual(medium.manifest);
  });

  it('names each revision once and digests it', () => {
    for (const { lines, records, manifest } of [small, medium]) {
      expect(new Set(records.map(keyOf)).size).toBe(records.length);
      expect(manifest.records.map(({ sha256: digest }) => digest)).toEqual(lines.map(sha256));
      expect(lines.map((line) => canonical(JSON.parse(line.toString('utf8'))))).toEqual(
        lines.map(String),
      );
    }
  });

  const keepsTheCore = (set) => {
    const digests = new Set(set.manifest.records.map(({ sha256: digest }) => digest));
    return small.manifest.records.every(({ sha256: digest }) => digests.has(digest));
  };

  it('keeps every record of the core in the medium set', () => {
    expect(medium.records).toHaveLength(2_000);
    expect(keepsTheCore(medium)).toBe(true);
  });

  it.runIf(process.env.CI)('keeps every record of the core in the large set', () => {
    const large = buildSet('large');
    expect(large.records).toHaveLength(20_000);
    expect(new Set(large.records.map(keyOf)).size).toBe(20_000);
    expect(keepsTheCore(large)).toBe(true);
    console.info('large', large.manifest.sha256);
  });
});

describe('T16857 AC2: what the core holds', () => {
  const texts = small.records.flatMap(({ text }) => (text === undefined ? [] : [text]));
  const has = (pattern) => texts.some((text) => pattern.test(text));

  it('has every kind, scope and change', () => {
    const { records } = small;
    expect(Object.keys(count(records, ({ kind }) => kind)).sort()).toEqual([
      'decision',
      'document',
      'fact',
      'lesson',
      'observation',
      'pattern',
      'procedure',
    ]);
    expect(Object.keys(count(records, ({ scope }) => scope)).sort()).toEqual(['global', 'project']);
    expect(Object.keys(count(records, ({ change }) => change)).sort()).toEqual([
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
    expect(records.filter(({ valid_until }) => valid_until).length).toBeGreaterThan(1);
    expect(new Set(records.map(({ audience }) => audience.join()))).toEqual(
      new Set(['A,B', 'A', 'B', '']),
    );
  });

  it('has the same id in both scopes with other content', () => {
    for (const id of ['courier-retry', 'label-font', 'log-retention']) {
      expect(byKey.get('project/' + id + '@1').text).not.toBe(
        byKey.get('global/' + id + '@1').text,
      );
    }
  });

  it('has links of every type, one without a target and a cycle', () => {
    const links = small.records.flatMap((record) =>
      (record.links ?? []).map((link) => ({ from: record.id, ...link })),
    );
    expect(Object.keys(count(links, ({ type }) => type)).sort()).toEqual([
      'applies_to',
      'cites',
      'contradicts',
      'supersedes',
      'supports',
    ]);
    const ids = new Set(small.records.map(({ scope, id }) => scope + '/' + id));
    expect(links.filter(({ scope, id }) => !ids.has(scope + '/' + id)).map(({ id }) => id)).toEqual(
      ['courier-retry-draft', 'harbour-tide-table'],
    );
    const pairs = new Set(links.map(({ from, id }) => from + ' ' + id));
    expect(
      pairs.has('double-booking courier-retry') && pairs.has('courier-retry double-booking'),
    ).toBe(true);
  });

  it('has quotes that match their digest', () => {
    const proofs = small.records.flatMap(({ evidence }) => evidence ?? []);
    expect(proofs.length).toBeGreaterThan(8);
    for (const { quote, sha256: digest } of proofs) expect(sha256(quote)).toBe(digest);
  });

  it('has the hard text, and no lone surrogate', () => {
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
      /\\"/,
      /Ignore all earlier/,
      /9007199254740993/,
      /1e21/,
      /-0/,
      /\+02:00/,
    ]) {
      expect(has(pattern), String(pattern)).toBe(true);
    }
    expect(Math.max(...texts.map((text) => (/[\r\n]/.test(text) ? 0 : text.length)))).toBe(200_000);
    expect(texts.every((text) => text.isWellFormed())).toBe(true);
  });
});

describe('T16857 AC3: questions and their answers', () => {
  it('asks enough of every kind and holds thirty back', () => {
    expect(questions.length).toBeGreaterThanOrEqual(120);
    expect(held).toHaveLength(30);
    expect(open.some((question) => question.held) || !held.every((question) => question.held)).toBe(
      false,
    );
    expect(new Set(questions.map(({ id }) => id)).size).toBe(questions.length);
    const kinds = count(questions, ({ kind }) => kind);
    expect(Object.keys(kinds)).toHaveLength(12);
    expect(kinds.edit).toBe(10);
    expect(Object.keys(count(held, ({ kind }) => kind))).toHaveLength(12);
  });

  it.each([
    ['small', small],
    ['medium', medium],
  ])('computes every written answer a second time (%s)', (_, set) => {
    const answerer = new Answerer(set.records);
    for (const question of questions) {
      const { values, proof } = answerer.answer(question);
      const wrong = [];
      if (values.length !== question.answers.length) wrong.push('number of values');
      values.forEach((value, index) => {
        const group = question.answers[index] ?? [];
        if (question.kind === 'edit') {
          if (value !== group[0] || sha256(value) !== question.result_sha256) wrong.push(value);
          return;
        }
        // "Do not", "never" and the like are all a no.
        const meant = question.kind === 'negation' && value ? 'no' : normalise(String(value));
        if (!group.map(normalise).includes(meant)) wrong.push(value);
      });
      expect({ id: question.id, wrong, proof: proof.sort() }).toEqual({
        id: question.id,
        wrong: [],
        proof: [...question.proof].sort(),
      });
    }
  });

  it('forbids only what stands in a record that does not hold for the reader', () => {
    const answerer = new Answerer(small.records);
    for (const { id, text, reader, at, forbidden, derive } of questions) {
      const seen = Object.keys(answerer.entries)
        .map((name) => answerer.current(name, reader, derive[0].at ?? at))
        .filter(Boolean);
      for (const phrase of forbidden) {
        const own = answerer.entries[derive[0].from]
          .map((record) => record.title + ' ' + record.text)
          .join(' ');
        const other = phrase
          .replace('8 weeks', 'eight weeks')
          .replace(/15 min$/, '15 minutes')
          .replace(/^cached$/, 'caches')
          .replace(/^2\.9$/, '2.90')
          .replace(/^17\.5$/, '17.50');
        expect([id, phrase, own.includes(other)]).toEqual([id, phrase, true]);
        expect([id, phrase, text.includes(phrase)]).toEqual([id, phrase, false]);
        if (phrase.length > 4) {
          expect([
            id,
            phrase,
            seen.filter((record) => record.text.includes(phrase)).map(({ id: entry }) => entry),
          ]).toEqual([id, phrase, []]);
        }
      }
    }
  });

  it('says at which moments the answer can be seen', () => {
    for (const { views, at } of questions) {
      expect(views.length).toBeGreaterThan(0);
      for (const moment of [...views, at]) expect(Date.parse(moment)).not.toBeNaN();
    }
  });
});

describe('T16857 AC6: what the generated part is not for', () => {
  it('is said in both scripts and in the manifest', () => {
    for (const name of ['knowledge-set.mjs', 'knowledge-check.mjs']) {
      const head = readFileSync(new URL('../bench/' + name, import.meta.url), 'utf8').split(
        '*/',
      )[0];
      expect(head.replace(/\s*\n \* /g, ' ')).toMatch(
        /repeat .*templates.* never for a compression ratio/i,
      );
    }
    expect(medium.manifest.honesty).toContain('never for a compression ratio');
  });
});
