#!/usr/bin/env node
/**
 * The synthetic knowledge set on which packed formats for knowledge are judged (T16857).
 *
 * knowledge-set.json holds an invented company, written by hand: records, and questions
 * with known answers. knowledge-held.json holds the questions kept back. One record is one
 * revision of one entry; its canonical bytes are JSON with sorted keys and no white space,
 * in UTF-8. Records come in the order in which they were written down.
 *
 * Sizes: small is the hand-written core. medium (2,000 records) and large (20,000) add
 * generated records. THOSE REPEAT A FEW TEMPLATES, and repeated templates compress far
 * better than real text: use medium and large only for correctness, time and memory,
 * never for a compression ratio or a saving of tokens.
 *
 * Every run on every platform gives the same bytes: own generator with a fixed seed, no
 * clock, no locale, sorting by code unit. Lone surrogates are left out, because UTF-8 and
 * many JSON parsers cannot hold them.
 *
 * Usage: node scripts/bench/knowledge-set.mjs [--size small|medium|large]
 *   (nothing more)   the records as JSON Lines
 *   --manifest       the SHA-256 of every record and of the whole set
 *   --questions      the open questions, without their kind and answer
 *   --held           with --questions: the questions kept back instead
 *   --out <folder>   write records.jsonl and manifest.json there
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';

export const SIZES = { small: 0, medium: 2_000, large: 20_000 };
export const SEED = 16_857;
export const HONESTY =
  'medium and large repeat templates: use them only for correctness, time and memory, never for a compression ratio or a token saving.';
const START = Date.UTC(2031, 0, 1);
const MINUTE = 60_000;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const utcTime = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** The name of an entry, in both scopes. */
export const entryOf = ({ scope, id }) => `${scope}/${id}`;
/** The name of one revision of an entry. */
export const keyOf = (record) => `${entryOf(record)}@${record.revision}`;

/** The canonical text of a value: sorted keys, no white space. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const pairs = Object.keys(value).sort(byCodeUnit);
  return `{${pairs.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/** A small generator of 32 bits (mulberry32). Integer arithmetic only. */
function generator(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
  const below = (limit) => next() % limit;
  return { next, below, pick: (list) => list[below(list.length)] };
}

/** One line of so many bytes, all ASCII, without an end of line. */
function longLine({ bytes, head }) {
  const { next } = generator(SEED);
  let line = head;
  while (line.length < bytes) line += `${next().toString(16)};`;
  return line.slice(0, bytes);
}

function coreRecords() {
  return readJson('knowledge-set.json').records.map(({ fill, ...record }) =>
    fill ? { ...record, text: longLine(fill) } : record,
  );
}

const KINDS = ['decision', 'fact', 'lesson', 'procedure', 'observation', 'pattern', 'document'];
const PLACES = [
  'ramp',
  'yard',
  'weighing bay',
  'canteen',
  'paint shop',
  'boiler room',
  'mezzanine',
];
const THINGS = ['trolley', 'tarpaulin', 'strap', 'ladder', 'lamp', 'hoist', 'broom', 'crate'];
const AUTHORS = ['gen-author-1', 'gen-author-2', 'gen-author-3'];
const TAILS = [
  '',
  '\n',
  '\r\n',
  '  ',
  '\t\n',
  ' \u00e9',
  ' e\u0301',
  ' \u{1F469}\u200d\u{1F4BB}',
  ' \u8377\u7269',
];
const TEMPLATES = [
  (r) => `The ${r.pick(THINGS)} in the ${r.pick(PLACES)} is checked every ${r.below(90) + 2} days.`,
  (r) =>
    `Never leave a ${r.pick(THINGS)} in the ${r.pick(PLACES)} for more than ${r.below(50) + 2} hours.`,
  (r) =>
    `1. Close the ${r.pick(PLACES)}.\n2. Count each ${r.pick(THINGS)}: there are ${r.below(900) + 10}.`,
  (r) => `| Thing | Number |\r\n| --- | ---: |\r\n| ${r.pick(THINGS)} | ${r.next()} |`,
];

/** Entries from templates, until there are so many revisions. Each state of the core occurs. */
function generatedRecords(wanted) {
  const random = generator(SEED);
  const records = [];
  for (let number = 0; records.length < wanted; number += 1) {
    const left = wanted - records.length;
    const length = Math.min(
      left,
      random.below(4) === 0 ? random.below(12) + 1 : random.below(3) + 1,
    );
    const ending = random.below(12);
    const entry = {
      scope: random.below(4) === 0 ? 'global' : 'project',
      id: `gen-${String(number).padStart(5, '0')}`,
      kind: random.pick(KINDS),
      audience: random.pick([['A', 'B'], ['A', 'B'], ['A', 'B'], ['A'], ['B'], []]),
    };
    let minute = random.below(300_000);
    const own = [];
    for (let revision = 1; revision <= length; revision += 1) {
      minute += random.below(7_000) + 1;
      const text = `${random.pick(TEMPLATES)(random)} ${random.pick(TEMPLATES)(random)}${random.pick(TAILS)}`;
      const record = {
        ...entry,
        revision,
        change: revision === 1 ? 'create' : 'revise',
        recorded: utcTime(START + minute * MINUTE),
        author: random.pick(AUTHORS),
        title: `Note ${number} on the ${random.pick(PLACES)}`,
        text,
      };
      if (random.below(3) === 0) {
        const target = `gen-${String(random.below(number + 5)).padStart(5, '0')}`;
        record.links = [{ type: 'cites', scope: 'project', id: target }];
      }
      if (random.below(4) === 0) {
        const quote = `seen ${random.below(500)} times`;
        record.evidence = [{ source: `sheet ${random.below(99)}`, quote, sha256: sha256(quote) }];
      }
      own.push(record);
    }
    const last = own.at(-1);
    if (ending === 0 && length > 2) {
      Object.assign(own.at(-2), { change: 'withdraw', text: 'Withdrawn without a successor.' });
      Object.assign(last, { change: 'restore', text: own.at(-3).text });
    } else if (ending === 1 && length > 1) {
      Object.assign(last, { change: 'withdraw', text: 'Withdrawn without a successor.' });
    } else if (ending === 2 && length > 1) {
      for (const field of ['title', 'text', 'links', 'evidence']) delete last[field];
      own.splice(0, length, { ...last, change: 'erase' });
    } else if (ending === 3 && length > 2) {
      Object.assign(own.at(-2), { change: 'propose', base: length - 2 });
      Object.assign(last, { change: 'propose', base: length - 2 });
    } else if (ending === 4) {
      last.valid_until = utcTime(START + (minute + 9_000) * MINUTE);
    } else if (ending === 5) {
      last.valid_from = utcTime(START + (minute + 90_000) * MINUTE);
    } else if (ending === 6 && length > 2) {
      Object.assign(last, { change: 'undo', text: own.at(-3).text });
    }
    records.push(...own);
  }
  return records;
}

const byTime = (a, b) =>
  byCodeUnit(a.recorded, b.recorded) ||
  byCodeUnit(a.scope, b.scope) ||
  byCodeUnit(a.id, b.id) ||
  a.revision - b.revision;

/** The records of one size, their canonical bytes in the same order, and the manifest. */
export function buildSet(size = 'small') {
  if (!Object.hasOwn(SIZES, size)) throw new Error(`unknown size ${size}`);
  const core = coreRecords();
  const records = [...core, ...generatedRecords(Math.max(0, SIZES[size] - core.length))].sort(
    byTime,
  );
  const lines = records.map((record) => Buffer.from(canonical(record), 'utf8'));
  const whole = createHash('sha256');
  for (const line of lines) whole.update(line).update('\n');
  const manifest = {
    size,
    seed: SEED,
    generated: records.length - core.length,
    honesty: HONESTY,
    entries: new Set(records.map(entryOf)).size,
    bytes: lines.reduce((sum, line) => sum + line.length + 1, 0),
    sha256: whole.digest('hex'),
    records: records.map((record, index) => ({
      key: keyOf(record),
      bytes: lines[index].length,
      sha256: sha256(lines[index]),
    })),
  };
  return { records, lines, manifest };
}

/** The open questions, or those kept back, with their answers. */
export function readQuestions({ held = false } = {}) {
  return readJson(held ? 'knowledge-held.json' : 'knowledge-set.json').questions;
}

/** For each entry, whether this reader may know it. The newest published revision decides for all. */
export function readable(records, reader) {
  const newest = new Map();
  for (const record of records) {
    const known = newest.get(entryOf(record));
    if (record.change !== 'propose' && !(known?.revision > record.revision)) {
      newest.set(entryOf(record), record);
    }
  }
  return (record) =>
    reader === 'admin' || newest.get(entryOf(record))?.audience.includes(reader) === true;
}

/**
 * What holds at a moment for a reader. In force is the highest published revision that has
 * been recorded and has begun, unless it withdraws, erases or has ended: then nothing is.
 * A proposal is open while the revision it builds on is in force.
 */
export function resolve(records, { reader, at }) {
  const may = readable(records, reader);
  const now = Date.parse(at);
  const top = new Map();
  const written = records.filter((record) => Date.parse(record.recorded) <= now && may(record));
  for (const record of written) {
    if (record.change === 'propose' || Date.parse(record.valid_from ?? record.recorded) > now)
      continue;
    if (!(top.get(entryOf(record))?.revision > record.revision)) top.set(entryOf(record), record);
  }
  const holds = (record) =>
    record !== undefined &&
    !['withdraw', 'erase'].includes(record.change) &&
    !(record.valid_until && Date.parse(record.valid_until) <= now);
  return {
    inForce: written.filter((record) => top.get(entryOf(record)) === record && holds(record)),
    proposals: written.filter((record) => {
      const current = top.get(entryOf(record));
      return record.change === 'propose' && holds(current) && current.revision === record.base;
    }),
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      size: { type: 'string', default: 'small' },
      manifest: { type: 'boolean' },
      questions: { type: 'boolean' },
      held: { type: 'boolean' },
      out: { type: 'string' },
    },
  });
  console.error(HONESTY);
  if (values.questions) {
    for (const { id, reader, at, views, text } of readQuestions({ held: values.held })) {
      console.log(JSON.stringify({ id, reader, at, views, text }));
    }
    return;
  }
  const { lines, manifest } = buildSet(values.size);
  const jsonLines = Buffer.concat(lines.flatMap((line) => [line, Buffer.from('\n')]));
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, 'records.jsonl'), jsonLines);
    writeFileSync(join(values.out, 'manifest.json'), manifestText);
  } else {
    writeFileSync(1, values.manifest ? manifestText : jsonLines);
  }
}

if (isMain(import.meta.url)) main();
