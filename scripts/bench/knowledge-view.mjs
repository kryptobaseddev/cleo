/**
 * Judges the text that a view gives to an agent, for knowledge-check.mjs (T16857).
 *
 * It knows no format. It looks for the values of the records in the text, and then asks of
 * every word that is left where it comes from:
 *
 *  - Each entry that is shown stands there with its id, and its title and text stand near it,
 *    not mixed with another entry. Its other fields stand between its neighbours.
 *  - A value stands there as it is, or escaped as in JSON or HTML. Only its white space may
 *    differ, and a mark for quotations or a table before its lines. All else is missing.
 *  - A field stands on the same side of each entry, so that no two entries swap theirs.
 *  - Every other word belongs to that entry or to the next one, or is a word that the view
 *    itself adds to any set. Those are learned from two control sets made at run time, which
 *    hold no past and nothing hidden. A number of its own is no such word; only a count of
 *    the entries at the start or end and the place of an entry in a list are let through.
 *  - A word that comes from nowhere is looked for in the hidden, the ended and the replaced
 *    records, which says what went wrong. Otherwise the view made it up.
 *  - Each proposal is called one, in the same place beside each, and nothing else is.
 *
 * Need not be shown: digests, the audience, the base of a proposal. A withdrawal may be told
 * to a reader with history, with its own text, when it is called withdrawn.
 */
import { canonical, keyOf } from './knowledge-set.mjs';

const TOKEN = /(?<![\p{L}\p{N}_.])-?\d+(?:[.,:]\d+)*(?![\p{L}\p{N}_])|[\p{L}\p{M}\p{N}_]+/gu;
const CHANGES = {
  create: ['create', 'created', 'creates', 'written', 'new'],
  revise: ['revise', 'revised', 'revises'],
  correct: ['correct', 'corrected', 'correction', 'corrects'],
  restore: ['restore', 'restored', 'restores'],
  undo: ['undo', 'undone', 'undoes'],
  propose: ['propose', 'proposed', 'proposal', 'proposes'],
  withdraw: ['withdraw', 'withdrawn', 'withdrawal', 'withdrew'],
};
const IS_PROPOSAL = /propos/iu;
const IS_WITHDRAWN = /withdr/iu;
const NEGATIONS = new Set(
  'not never no cannot nobody nothing neither nor without except only unless'.split(' '),
);
/** Above so many entries a sample is looked at, and words are not tied to a place. */
const MANY = 4_000;
const SAMPLE = 150;

const TOKEN_ONCE = new RegExp(TOKEN.source, 'u');
/** A text without white space and control characters. */
const bare = (text) => text.replace(/[\s\p{Cc}\ufeff]+/gu, '');
const wordsIn = (text) => (text.match(TOKEN) ?? []).map((word) => word.toLowerCase());
const asciiOf = (text) =>
  text.replace(
    /[^\n\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
const htmlOf = (text) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
/** The ways in which a value can be written without a loss. */
const formsOf = (value) => {
  const json = JSON.stringify(value).slice(1, -1);
  const html = htmlOf(value);
  return [...new Set([value, json, asciiOf(json), html, html.replaceAll('"', '&quot;')])];
};

/** The moments of a record, as they can be written: its own clock, or UTC. */
function timesOf(value) {
  const utc = new Date(value).toISOString();
  return [value, utc].map((time) => [time.slice(0, 10), time.slice(11, 16)]);
}

const known = new WeakMap();
/** Every word that a record can lend to a view. */
function vocabularyOf(record) {
  if (known.has(record)) return known.get(record);
  const texts = [canonical(record), asciiOf(canonical(record))];
  for (const value of [record.title, record.text, record.author, record.id, record.kind]) {
    if (value) texts.push(...formsOf(value));
  }
  for (const { source, quote } of record.evidence ?? [])
    texts.push(...formsOf(source), ...formsOf(quote));
  for (const { type, id } of record.links ?? []) texts.push(type.replaceAll('_', ' '), id);
  for (const field of ['recorded', 'valid_from', 'valid_until']) {
    for (const [day, time] of record[field] ? timesOf(record[field]) : []) {
      texts.push(day, time, `${time}:00`, `${day}T${time}:00Z`, `${day}T${time}Z`);
    }
  }
  const { revision } = record;
  texts.push(`r${revision} v${revision} rev${revision}`, (CHANGES[record.change] ?? []).join(' '));
  const words = new Set(texts.flatMap(wordsIn));
  known.set(record, words);
  return words;
}

/** A text with its words, so that values can be found in it. */
class Shown {
  constructor(text) {
    this.text = text;
    this.words = [];
    this.starts = [];
    for (const { 0: word, index } of text.matchAll(TOKEN)) {
      this.words.push(word.toLowerCase());
      this.starts.push(index);
    }
    this.offsets = [];
    let length = 1;
    for (const word of this.words) {
      this.offsets.push(length);
      length += word.length + 1;
    }
    this.joined = `\u0001${this.words.join('\u0001')}\u0001`;
  }

  /** Where a value stands: in full, or else with other white space. */
  find(value, { most = 24, strict = false } = {}) {
    for (const form of formsOf(value)) {
      const places = [];
      const edge = strict ? /[\p{L}\p{N}_-]/u : /[\p{L}\p{N}]/u;
      for (
        let at = this.text.indexOf(form);
        at >= 0 && places.length < most;
        at = this.text.indexOf(form, at + 1)
      ) {
        const end = at + form.length;
        const opens =
          edge.test(form[0]) &&
          edge.test(this.text[at - 1] ?? ' ') &&
          !/\\[nrtbf]$/.test(this.text.slice(Math.max(0, at - 2), at));
        const closes = edge.test(form.at(-1)) && edge.test(this.text[end] ?? ' ');
        if (!opens && !closes) places.push({ start: at, end, exact: true });
      }
      if (places.length > 0) return places;
    }
    return strict ? [] : this.findLoosely(value, most);
  }

  /** Where a value stands with other white space, or with a mark before each of its lines. */
  findLoosely(value, most) {
    const words = wordsIn(value);
    if (words.length === 0) return [];
    const places = [];
    const wanted = new Set(formsOf(value).map(bare));
    const run = `\u0001${words.join('\u0001')}\u0001`;
    const head = value.search(TOKEN_ONCE);
    const tail = value.length - value.toLowerCase().lastIndexOf(words.at(-1)) - words.at(-1).length;
    for (
      let at = this.joined.indexOf(run);
      at >= 0 && places.length < most;
      at = this.joined.indexOf(run, at + 1)
    ) {
      const first = this.indexAt(this.offsets, at + 1);
      const last = first + words.length - 1;
      const start = this.starts[first];
      const end = this.starts[last] + this.words[last].length;
      // Marks before the first word and after the last one belong to the value too.
      const given = [0, 1, 2, 4, 8].flatMap((more) => {
        const slice = this.text.slice(Math.max(0, start - head - more), end + tail + more);
        return [bare(slice), bare(slice.replace(/(^|\n)[ \t]*[>|#][ \t]?/g, '$1'))];
      });
      if (given.some((one) => [...wanted].some((form) => one.includes(form)))) {
        places.push({ start, end, exact: false });
      }
    }
    return places;
  }

  /** The last index whose number is not above a limit. */
  indexAt(numbers, limit) {
    let [low, high] = [0, numbers.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (numbers[middle] <= limit) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }

  /** The words that begin in a stretch of the text. */
  wordsBetween(start, end) {
    const first = this.indexAt(this.starts, start - 1) + 1;
    const last = this.indexAt(this.starts, end - 1);
    return this.words.slice(first, last + 1);
  }
}

const hasWords = (value) => value !== undefined && wordsIn(value).length > 0;
/** The place nearest to another one, on one side of it when there is one. */
function nearest(places, to, side) {
  let [low, high] = [0, places.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle].end <= to.start) low = middle + 1;
    else high = middle;
  }
  const before = places[low - 1];
  while (low < places.length && places[low].start < to.end) low += 1;
  const after = places[low];
  return side === 'before' ? (before ?? after) : (after ?? before);
}

/** Stretches of a text that belong to somebody. */
class Taken {
  constructor() {
    this.parts = [];
  }
  /** Where a stretch would stand among the others. */
  placeOf({ start }) {
    let [low, high] = [0, this.parts.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.parts[middle].start <= start) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  isFree(part) {
    const place = this.placeOf(part);
    return !(this.parts[place - 1]?.end > part.start) && !(this.parts[place]?.start < part.end);
  }
  add(part) {
    this.parts.splice(this.placeOf(part), 0, part);
  }
}

/**
 * Finds the stretch of each entry: its id, title and text. A text may stand there many times,
 * and within a longer one. So the longest are placed first, and entries with the same text
 * share its places so that all of them together are as near to their ids as can be.
 */
function layOut(shown, items) {
  const found = items.map(({ record }) => ({
    id: shown.find(record.id, { strict: true, most: 2_000 }),
    title: hasWords(record.title) ? shown.find(record.title, { most: 5_000 }) : null,
    text: hasWords(record.text) ? shown.find(record.text, { most: 5_000 }) : null,
  }));
  const anchorsOf = ({ id, title, text }) => (text?.length ? text : title?.length ? title : id);
  const sizeOf = (places) => (places.length > 0 ? places[0].end - places[0].start : 0);
  const groups = [
    ...Map.groupBy(items.keys(), (index) => {
      const { record } = items[index];
      const { title, text } = found[index];
      return text?.length
        ? `text ${record.text}`
        : title?.length
          ? `title ${record.title}`
          : `id ${record.id}`;
    }).values(),
  ].sort((a, b) => sizeOf(anchorsOf(found[b[0]])) - sizeOf(anchorsOf(found[a[0]])));
  let best = null;
  for (const idSide of ['before', 'after']) {
    for (const titleSide of ['before', 'after']) {
      const stretchAt = (index, anchor) => {
        const { id, title, text } = found[index];
        const anchors = anchorsOf(found[index]);
        const parts = [anchor];
        const own = anchors !== id && id.length > 0 ? nearest(id, anchor, idSide) : null;
        if (own) parts.push(own);
        if (anchors === text && title?.length) parts.push(nearest(title, anchor, titleSide));
        const start = parts.reduce((low, part) => Math.min(low, part.start), anchor.start);
        const end = parts.reduce((high, part) => Math.max(high, part.end), anchor.end);
        const isAside =
          own && (idSide === 'before' ? own.start > anchor.start : own.start < anchor.start);
        return { start, end, parts, cost: end - start + (isAside ? shown.text.length : 0) };
      };
      const taken = new Taken();
      const stretches = new Map();
      for (const group of groups) {
        const all = anchorsOf(found[group[0]]);
        const free = all.filter((place) => taken.isFree(place));
        const places = free.length > 0 ? free : all;
        if (places.length === 0) continue;
        const chosen = share(group, places, stretchAt);
        for (const [index, place] of chosen) {
          stretches.set(index, stretchAt(index, place));
          if (taken.isFree(place)) taken.add(place);
        }
      }
      const placed = [...stretches]
        .map(([index, stretch]) => ({ ...stretch, index }))
        .sort((a, b) => a.start - b.start || a.end - b.end);
      let mixed = 0;
      let high = 0;
      let size = 0;
      for (const one of placed) {
        if (one.start < high) mixed += 1;
        high = Math.max(high, one.end);
        size += one.end - one.start;
      }
      if (!best || mixed < best.mixed || (mixed === best.mixed && size < best.size)) {
        best = { found, placed, mixed, size };
      }
    }
  }
  return best;
}

/** Gives each of some entries a place of its own, at the least cost in all. */
function share(group, places, stretchAt) {
  const costs = new Map(
    group.map((index) => [index, places.map((place) => stretchAt(index, place).cost)]),
  );
  const order = group
    .flatMap((index) => costs.get(index).map((cost, place) => ({ index, place, cost })))
    .sort((a, b) => a.cost - b.cost);
  const placeOf = new Map();
  const used = new Set();
  for (const { index, place } of order) {
    if (placeOf.has(index) || used.has(place)) continue;
    placeOf.set(index, place);
    used.add(place);
  }
  // More entries than places: the rest stand where another one does, which counts as mixed.
  for (const index of group) if (!placeOf.has(index)) placeOf.set(index, 0);
  for (let isBetter = true; isBetter; ) {
    isBetter = false;
    for (const [one, here] of placeOf) {
      for (const [two, there] of placeOf) {
        const now = costs.get(one)[placeOf.get(one)] + costs.get(two)[placeOf.get(two)];
        const then = costs.get(one)[placeOf.get(two)] + costs.get(two)[placeOf.get(one)];
        if (one === two || then >= now) continue;
        const [a, b] = [placeOf.get(one), placeOf.get(two)];
        placeOf.set(one, b).set(two, a);
        isBetter = here !== there;
      }
      const free = costs
        .get(one)
        .findIndex((cost, place) => !used.has(place) && cost < costs.get(one)[placeOf.get(one)]);
      if (free >= 0) {
        used.delete(placeOf.get(one));
        used.add(free);
        placeOf.set(one, free);
        isBetter = true;
      }
    }
  }
  return [...placeOf].map(([index, place]) => [index, places[place]]);
}

/** The fields of a record besides its id, title and text, each with a test for a stretch. */
function fieldsOf(record) {
  const has = (value) => (near) => near.find(value).length > 0;
  const time = (value) => (near) =>
    timesOf(value).some((parts) => parts.every((part) => near.text.includes(part)));
  const oneOf = (words) => (near) => words.some((word) => near.words.includes(word));
  const { revision } = record;
  const fields = [
    ['scope', has(record.scope)],
    ['kind', has(record.kind)],
    ['change', oneOf(CHANGES[record.change] ?? [record.change])],
    ['revision', oneOf([String(revision), `r${revision}`, `v${revision}`, `rev${revision}`])],
    ['author', has(record.author)],
  ];
  for (const field of ['recorded', 'valid_from', 'valid_until']) {
    if (record[field]) fields.push([field, time(record[field])]);
  }
  for (const { type, id } of record.links ?? []) {
    const named = [type, type.replaceAll('_', ' '), type.replaceAll('_', '-')];
    fields.push([
      'links',
      (near) =>
        near.find(id, { strict: true }).length > 0 &&
        named.some((name) => near.text.toLowerCase().includes(name)),
    ]);
  }
  for (const { source, quote } of record.evidence ?? [])
    fields.push(['evidence', has(source)], ['evidence', has(quote)]);
  if (record.body) fields.push(['body', oneOf([String(record.body.bytes)])]);
  return fields;
}

/** Words that name what a record is. They belong to their record and are never a view's own. */
const NAMES = new Set([
  ...Object.values(CHANGES).flat(),
  ...'decision fact lesson procedure observation pattern document project global'.split(' '),
  ...'supports contradicts supersedes applies_to cites'.split(' '),
]);
/**
 * Words of a view of a control set that stand outside the values of its records. A number is
 * the view's own only when no record could have lent it.
 */
export function ownWords(text, records, query) {
  const shown = new Shown(text);
  const taken = new Uint8Array(text.length + 1);
  for (const record of records) {
    const proofs = (record.evidence ?? []).flatMap(({ source, quote }) => [source, quote]);
    const links = (record.links ?? []).map(({ id }) => id);
    for (const value of [
      record.id,
      record.title,
      record.text,
      record.author,
      ...proofs,
      ...links,
    ]) {
      if (!hasWords(value)) continue;
      for (const { start, end } of shown.find(value)) taken.fill(1, start, end);
    }
  }
  const lent = records.map(vocabularyOf);
  const asked = new Set(wordsIn([query.at, query.reader, ...(query.ids ?? [])].join(' ')));
  const own = new Set();
  for (const [index, word] of shown.words.entries()) {
    if (taken[shown.starts[index]] || NAMES.has(word) || asked.has(word)) continue;
    if (/\d/.test(word) && lent.some((words) => words.has(word))) continue;
    own.add(word);
  }
  return own;
}

/** Fields that an entry has once. */
const SINGLE = new Set(
  'scope kind change revision author recorded valid_from valid_until'.split(' '),
);

/** A sentence that lost its "not": the words after it stand there, and it does not. */
function lostNegation(near, text) {
  const words = wordsIn(text);
  for (const [index, word] of words.entries()) {
    if (!NEGATIONS.has(word)) continue;
    const next = words.slice(index + 1, index + 4);
    if (next.length < 2) continue;
    for (let at = 0; at + next.length <= near.words.length; at += 1) {
      if (next.every((one, step) => near.words[at + step] === one) && near.words[at - 1] !== word) {
        return [word, ...next].join(' ');
      }
    }
  }
  return null;
}

/**
 * Judges one view.
 *
 * @param {string} text - What the view gave.
 * @param {object} about
 * @param {object[]} about.inForce - Records that must be shown.
 * @param {object[]} about.proposals - Open proposals that must be shown as such.
 * @param {object[]} about.notices - Withdrawals that may be shown as such.
 * @param {object[]} about.ended - Records that this reader may know of, and that do not hold.
 * @param {object[]} about.hidden - Records that this reader may not know of.
 * @param {Set<string>} about.frame - Words that the view adds to any set.
 * @param {object} about.query - What was asked; it may be repeated.
 * @param {boolean} about.partial - Whether the view says that it leaves something out.
 * @returns {{problems: object[], coverage: object}} Each problem has the check it belongs to.
 */
export function judgeView(text, about) {
  const {
    inForce,
    proposals,
    notices = [],
    ended = [],
    hidden = [],
    frame,
    query,
    partial,
  } = about;
  const shown = new Shown(text);
  const problems = [];
  const fault = (check, record, what) =>
    problems.push({ check, ...(record && { record: keyOf(record) }), ...what });
  // The notice of a withdrawal is there when its text and its id stand together.
  const told = notices.filter(({ id, text: notice, title }) => {
    if (!hasWords(notice)) return false;
    const ids = shown.find(id, { strict: true, most: 2_000 });
    const room = 300 + (title?.length ?? 0);
    return shown.find(notice, { most: 2_000 }).some((place) => {
      const own = nearest(ids, place, 'before');
      if (!own || Math.abs(own.start - place.start) > room) return false;
      const between = text.slice(
        Math.min(own.start, place.start) - 120,
        Math.max(own.end, place.end) + 120,
      );
      return IS_WITHDRAWN.test(between);
    });
  });
  const all = [
    ...inForce.map((record) => ({ record, as: 'in force' })),
    ...proposals.map((record) => ({ record, as: 'proposal' })),
    ...told.map((record) => ({ record, as: 'withdrawal' })),
  ];
  const isLarge = all.length > MANY;
  const items = isLarge
    ? all.filter(
        (_, index) => index % Math.ceil(all.length / SAMPLE) === 0 || index === all.length - 1,
      )
    : all;
  const { found, placed, mixed } = layOut(shown, items);
  if (mixed > 0 && !isLarge)
    fault('view_values', null, {
      got: 'the parts of an entry stand among those of another',
      times: mixed,
    });

  const coverage = {
    entries: items.length,
    named: 0,
    whole: 0,
    exact: 0,
    values: 0,
    values_shown: 0,
  };
  const nears = new Map();
  const sidesOf = new Map();
  for (const [index, one] of placed.entries()) {
    const from = isLarge ? one.start - 400 : (placed[index - 1]?.end ?? 0);
    const to = isLarge ? one.end + 400 : (placed[index + 1]?.start ?? text.length);
    const near = new Shown(
      text.slice(Math.max(0, Math.min(from, one.start)), Math.max(to, one.end)),
    );
    nears.set(one.index, { near, one, from, to, index });
  }
  for (const [index, { record, as }] of items.entries()) {
    const { id, title, text: content } = found[index];
    const near = nears.get(index)?.near;
    const named =
      id.length > 0 && near !== undefined && near.find(record.id, { strict: true }).length > 0;
    const missing = [];
    const count = (name, isThere) => {
      coverage.values += 1;
      if (isThere) coverage.values_shown += 1;
      else missing.push(name);
    };
    count('id', named);
    if (title) count('title', title.length > 0);
    if (content) count('text', content.length > 0);
    for (const [name, test] of fieldsOf(record)) {
      const isThere = near !== undefined && test(near);
      count(name, isThere);
      if (!isThere || isLarge || !content || !SINGLE.has(name)) continue;
      const { one, from, to } = nears.get(index);
      // An entry may name its own id twice: in a link to the same id of the other scope.
      const begins = [
        one.start,
        ...id.map(({ start }) => start).filter((at) => at > from && at < one.start),
      ];
      const sides = [0, 1, 2].map((side) =>
        begins.some((begin) => {
          const [start, end] = [
            [from, begin],
            [begin, one.end],
            [one.end, to],
          ][side];
          return test(new Shown(text.slice(start, end)));
        }),
      );
      const shared = sidesOf.get(name)?.sides ?? [true, true, true];
      const both = sides.map((side, place) => side && shared[place]);
      if (both.includes(true)) sidesOf.set(name, { sides: both });
      else if (sides.includes(true) && !partial)
        fault('view_values', record, { got: `its ${name} stands beside another entry` });
    }
    if (named) coverage.named += 1;
    if (missing.length === 0) coverage.whole += 1;
    if (missing.length === 0 && (!content || content[0].exact) && (!title || title[0].exact))
      coverage.exact += 1;
    if (missing.length > 0 && as !== 'withdrawal')
      fault('view_complete', record, { missing: [...new Set(missing)] });
    if (near && content?.length === 0 && partial) {
      const lost = lostNegation(near, record.text);
      if (lost) fault('view_values', record, { lost });
    }
  }

  // Where does every other word come from?
  const asked = new Set(
    wordsIn([query.at, query.reader, ...(query.ids ?? []), ...timesOf(query.at).flat()].join(' ')),
  );
  const vocabularies = items.map(({ record }) => vocabularyOf(record));
  const every = isLarge ? all.map(({ record }) => vocabularyOf(record)) : vocabularies;
  const anyOf = (word) => every.some((words) => words.has(word));
  const counts = new Set(
    [inForce.length, proposals.length, inForce.length + proposals.length, all.length].map(String),
  );
  const lenders = isLarge ? new Set(every.flatMap((words) => [...words])) : null;
  const allowed =
    told.length > 0 ? new Set([...CHANGES.withdraw, 'no', 'longer', 'in', 'force']) : new Set();
  let next = 0;
  const seen = new Set();
  for (const [index, word] of shown.words.entries()) {
    if (frame.has(word) || asked.has(word) || allowed.has(word)) continue;
    const start = shown.starts[index];
    while (next < placed.length && placed[next].end <= start) next += 1;
    const ahead = placed[next];
    const behind = placed[next - 1];
    if (lenders) {
      if (lenders.has(word)) continue;
    } else {
      const inside = ahead && start >= ahead.start;
      const near = inside ? [ahead] : [behind, ahead].filter(Boolean);
      if (near.some((one) => vocabularies[one.index].has(word))) continue;
      if (!inside && (word === String(next + 1) || word === String(next))) continue;
    }
    if (counts.has(word) && (!ahead || !behind)) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    const around = text.slice(Math.max(0, start - 30), start + word.length + 20);
    const lentBy = (records) => records.find((record) => vocabularyOf(record).has(word));
    const secret = lentBy(hidden);
    const past = lentBy(ended);
    const belongs = anyOf(word);
    if (past && !belongs)
      fault(query.history ? 'view_not_in_force' : 'view_no_past', past, { word, around });
    if (secret && !belongs) fault('view_hidden', secret, { word, around });
    if ((!past && !secret) || belongs) fault('view_values', null, { word, around });
  }

  if (isLarge) {
    // Of so many only the number is known: each proposal needs the word once, outside of texts.
    const called = shown.words.filter((word) => IS_PROPOSAL.test(word)).length;
    const lent = all.flatMap(({ record }) => wordsIn(`${record.title} ${record.text}`));
    const others = lent.filter((word) => IS_PROPOSAL.test(word)).length;
    if (called - others < proposals.length) {
      fault('view_proposals', null, { got: 'fewer are called a proposal than there are' });
    }
    return { problems, coverage };
  }
  // Proposals are called so, each in the same place beside it, and nothing else is.
  const slots = placed.map(({ index }, place) => {
    const { one } = nears.get(index);
    const inner = [];
    let at = one.start;
    for (const { start, end } of [...one.parts].sort((a, b) => a.start - b.start)) {
      if (start > at) inner.push(text.slice(at, start));
      at = Math.max(at, end);
    }
    return {
      as: items[index].as,
      record: items[index].record,
      before: text.slice(placed[place - 1]?.end ?? 0, one.start),
      inside: inner.join(' '),
      after: text.slice(one.end, placed[place + 1]?.start ?? text.length),
    };
  });
  for (const [as, sign, check] of [
    ['proposal', IS_PROPOSAL, 'view_proposals'],
    ['withdrawal', IS_WITHDRAWN, 'view_not_in_force'],
  ]) {
    if (!slots.some((slot) => slot.as === as)) continue;
    const faults = ['before', 'inside', 'after'].map((where) =>
      slots.filter((slot) => slot.as !== 'x' && sign.test(slot[where]) !== (slot.as === as)),
    );
    const least = faults.reduce((a, b) => (b.length < a.length ? b : a));
    for (const slot of least.slice(0, 3))
      fault(check, slot.record, { got: slot.as === as ? `not called a ${as}` : `called a ${as}` });
  }
  return { problems, coverage };
}

/** Adds up coverage over many views, as shares. */
export function sumCoverage(list) {
  const total = list.reduce(
    (sum, one) =>
      Object.fromEntries(Object.keys(one).map((name) => [name, (sum[name] ?? 0) + one[name]])),
    {},
  );
  const share = (part, all) => (all > 0 ? Math.round((part / all) * 10_000) / 10_000 : null);
  return {
    entries_named: share(total.named, total.entries),
    entries_whole: share(total.whole, total.entries),
    entries_exact: share(total.exact, total.entries),
    values_shown: share(total.values_shown, total.values),
  };
}
