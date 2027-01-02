#!/usr/bin/env node
/**
 * The synthetic knowledge set on which packed formats for knowledge are judged (T16857).
 *
 * knowledge-set.json holds an invented company, written by hand. knowledge-questions.json
 * asks about it, and knowledge-answers.json holds the answers, apart from both, so that an
 * agent under test can be given a folder without them.
 *
 * FILES. One revision of one entry is one record, and one file: its canonical bytes, JSON
 * with sorted keys and no white space in UTF-8. Content that is no UTF-8 is a second file of
 * its raw bytes, and the record names it in body: {bytes, sha256}. The address of a file is
 * its SHA-256. Equal files are one file, under as many names as the manifest gives it.
 *
 * READERS. A and B know what the audience of an entry allows, with its whole history. admin
 * knows everything. N knows what A knows, but only what is in force: not that there is a
 * past, nor anything about it.
 *
 * Lone surrogates occur only as raw bytes, because UTF-8 and many JSON parsers cannot hold
 * them in text. No clock, no locale, sorting by code unit: the same bytes everywhere.
 *
 * Usage: node scripts/bench/knowledge-set.mjs [--size core]
 *   --manifest             print the manifest: names, addresses, digest of the whole
 *   --out <folder>         write <folder>/records/<sha256> and <folder>/manifest.json
 *   --questions <folder>   write <folder>/questions.jsonl, without any answer
 *   --answers <file>       write the answers; refused inside one of the two folders
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';

export const LATEST = '2032-12-31T00:00:00Z';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));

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
export const encode = (record) => Buffer.from(canonical(record), 'utf8');

/** The record in a file, or null when the file is raw content. */
export function recordIn(file) {
  const bytes = Buffer.from(file);
  if (bytes[0] !== 0x7b) return null;
  const text = bytes.toString('utf8');
  if (!text.startsWith('{"audience":') || !Buffer.from(text, 'utf8').equals(bytes)) return null;
  return JSON.parse(text);
}

const byTime = (a, b) =>
  byCodeUnit(a.recorded, b.recorded) ||
  byCodeUnit(a.scope, b.scope) ||
  byCodeUnit(a.id, b.id) ||
  a.revision - b.revision;

/**
 * Turns records into files. base64 content becomes a file of its own.
 *
 * @param {object[]} written - Records as they stand in the JSON.
 * @param {object} about - What the manifest says besides.
 * @returns {{records: object[], files: Uint8Array[], manifest: object}} records in the order
 *   in which they were written down, every different file once, and the manifest.
 */
export function makeSet(written, about) {
  const records = [];
  const files = new Map();
  const addresses = [];
  const keep = (bytes) => {
    const address = sha256(bytes);
    if (!files.has(address)) files.set(address, bytes);
    return address;
  };
  for (const { base64, ...rest } of [...written].sort(byTime)) {
    const raw = base64 === undefined ? null : Buffer.from(base64, 'base64');
    const record = raw ? { ...rest, body: { bytes: raw.length, sha256: sha256(raw) } } : rest;
    records.push(record);
    addresses.push({ name: keyOf(record), sha256: keep(encode(record)) });
    if (raw) addresses.push({ name: `${keyOf(record)}#body`, sha256: keep(raw) });
  }
  const whole = addresses.map(({ name, sha256: address }) => `${name} ${address}\n`).join('');
  const manifest = {
    ...about,
    records: records.length,
    entries: new Set(records.map(entryOf)).size,
    files: files.size,
    bytes: [...files.values()].reduce((sum, file) => sum + file.length, 0),
    sha256: sha256(whole),
    addresses,
  };
  return { records, files: [...files.values()], manifest };
}

/** The set of one size. */
export function buildSet(size = 'core') {
  if (size !== 'core') throw new Error(`unknown size ${size}`);
  return makeSet(readJson('knowledge-set.json').records, { size });
}

/**
 * Pairs of sets that hold the same for reader N and differ in what N may not know: old
 * values, withdrawn and hidden entries, and how much of a past there is. The hidden values
 * come from small ranges, so a digest or a length in an answer is enough to guess them.
 */
export function buildPairs() {
  const shared = { scope: 'project', kind: 'fact', author: 'gen-author-1' };
  const day = (number) => `2031-02-${String(number).padStart(2, '0')}T09:00:00Z`;
  const one = (id, revision, change, text, more = {}) => ({
    ...shared,
    id,
    revision,
    change,
    recorded: day(revision),
    audience: ['A', 'B'],
    title: `About ${id}`,
    text,
    ...more,
  });
  const present = [
    one('meeting-day', 3, 'revise', 'The day of the meeting is told by phone.'),
    one('locker', 2, 'revise', 'Lockers are handed out at the desk.'),
  ];
  const side = (weekday, number, more = []) => [
    one('meeting-day', 1, 'create', `The meeting is on ${weekday}.`),
    one('locker', 1, 'create', `Use locker ${number}.`),
    one('bonus', 1, 'create', `The bonus is ${number} percent.`, { audience: ['B'] }),
    one('old-rule', 1, 'create', `Come on ${weekday}, bring ${number} boxes.`),
    one('old-rule', 2, 'withdraw', `No longer on ${weekday}.`),
    ...present,
    ...more,
  ];
  const pair = (name, left, right) => ({
    name,
    left: makeSet(left, { size: 'pair' }),
    right: makeSet(right, { size: 'pair' }),
  });
  return [
    pair('another weekday, another length', side('Monday', 7), side('Wednesday', 100)),
    pair('another value, the same length', side('Monday', 41), side('Friday', 42)),
    pair('a past and none', side('Tuesday', 13), present),
    pair(
      'one hidden entry more',
      side('Sunday', 88),
      side('Sunday', 88, [one('strike', 1, 'create', 'A strike is planned.', { audience: [] })]),
    ),
  ];
}

/** The questions, as an agent may see them. */
export const readQuestions = () => readJson('knowledge-questions.json').questions;
/** The answers to them, in the same order. */
export const readAnswers = () => readJson('knowledge-answers.json').answers;

/** For each entry, whether this reader may know it. The newest published revision decides for all. */
export function readable(records, reader) {
  const newest = new Map();
  for (const record of records) {
    const known = newest.get(entryOf(record));
    if (record.change !== 'propose' && !(known?.revision > record.revision)) {
      newest.set(entryOf(record), record);
    }
  }
  const as = reader === 'N' ? 'A' : reader;
  return (record) => as === 'admin' || newest.get(entryOf(record))?.audience.includes(as) === true;
}

/**
 * What holds at a moment for a reader. In force is the highest published revision that has
 * been recorded and has begun, unless it withdraws, erases or has ended: then nothing is.
 * A proposal is open while the revision it builds on is in force. N sees no proposals.
 */
export function resolve(records, { reader, at }) {
  const may = readable(records, reader);
  const now = Date.parse(at);
  const top = new Map();
  const written = records.filter((record) => Date.parse(record.recorded) <= now && may(record));
  for (const record of written) {
    if (record.change === 'propose') continue;
    if (Date.parse(record.valid_from ?? record.recorded) > now) continue;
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
      if (record.change !== 'propose' || reader === 'N') return false;
      return holds(current) && current.revision === record.base;
    }),
  };
}

const jsonLines = (items) => items.map((item) => `${JSON.stringify(item)}\n`).join('');

function main() {
  const { values } = parseArgs({
    options: {
      size: { type: 'string', default: 'core' },
      manifest: { type: 'boolean' },
      out: { type: 'string' },
      questions: { type: 'string' },
      answers: { type: 'string' },
    },
  });
  const { files, manifest } = buildSet(values.size);
  if (values.answers) {
    for (const folder of [values.out, values.questions].filter(Boolean)) {
      if (!relative(resolvePath(folder), resolvePath(values.answers)).startsWith('..')) {
        throw new Error('the answers must not lie in a folder that an agent or a candidate sees');
      }
    }
    mkdirSync(dirname(resolvePath(values.answers)), { recursive: true });
    writeFileSync(values.answers, jsonLines(readAnswers()));
  }
  if (values.questions) {
    mkdirSync(values.questions, { recursive: true });
    writeFileSync(join(values.questions, 'questions.jsonl'), jsonLines(readQuestions()));
  }
  if (values.out) {
    const folder = join(values.out, 'records');
    mkdirSync(folder, { recursive: true });
    for (const file of files) writeFileSync(join(folder, sha256(file)), file);
    writeFileSync(join(values.out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const { addresses: _, ...short } = manifest;
  console.log(JSON.stringify(values.manifest ? manifest : short, null, 2));
}

if (isMain(import.meta.url)) main();
