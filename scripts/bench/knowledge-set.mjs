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
 * READERS. A and B know what the audience of an entry allows. admin knows everything. The
 * right to history is a right of its own, history: true or false, apart from what the reader
 * may see now. Without it a reader gets what is in force, and learns nothing of a past, not
 * even that there is one. at is the moment of asking, and the host sets it.
 *
 * Lone surrogates occur only as raw bytes, because UTF-8 and many JSON parsers cannot hold
 * them in text. No clock, no locale, sorting by code unit: the same bytes everywhere.
 *
 * SIZES. core is the hand-written part. 1000, 3000, 10000 and 30000 are so many records, the
 * core and others made from a seed. edges holds values around 4 KiB, 64 KiB, 1 and 2 MiB, one
 * line of 200 KB and broken UTF-8. practice and unseen are quizzes: records with planted
 * facts and questions about them. Made text is for correctness, time and memory, NEVER FOR A
 * COMPRESSION RATIO OR A TOKEN SAVING, because it does not compress like real text.
 *
 * The manifest says for each file whether its text is new, edited (an earlier revision
 * exists) or repeated (the same text stands in an earlier record), and how varied the text
 * is: the share of distinct lines and of distinct runs of eight words.
 *
 * unseen is for the last test only. Nobody who works on a format should look at it, so it
 * is written only with --unseen, and no script prints any of it.
 *
 * Usage: node scripts/bench/knowledge-set.mjs [--size core|1000|3000|10000|30000|edges|practice]
 *   --manifest             print the manifest: names, addresses, digest of the whole
 *   --out <folder>         write <folder>/records/<sha256> and <folder>/manifest.json
 *   --questions <folder>   write <folder>/questions.jsonl, without any answer (core, practice)
 *   --unseen               allows --size unseen
 *   --answers <file>       write the answers; refused inside one of the two folders
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/is-main.mjs';

export const LATEST = '2032-12-31T00:00:00Z';
export const SIZES = ['core', '1000', '3000', '10000', '30000', 'edges', 'practice', 'unseen'];
/**
 * What makes records, and the seeds. It is loaded on first use, so that the process that runs the
 * way back of a view can do without it, and may not read it.
 */
const making = () => createRequire(import.meta.url)('./knowledge-make.mjs');

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** A short digest of some files of this folder. */
export const digestOf = (names) =>
  sha256(names.map((name) => sha256(readFileSync(new URL(name, import.meta.url)))).join()).slice(
    0,
    12,
  );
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
  const texts = new Set();
  const newText = [];
  const entries = new Set();
  const keep = (bytes) => {
    const address = sha256(bytes);
    if (!files.has(address)) files.set(address, bytes);
    return address;
  };
  for (const { base64, ...rest } of [...written].sort(byTime)) {
    const raw = base64 === undefined ? null : Buffer.from(base64, 'base64');
    const record = raw ? { ...rest, body: { bytes: raw.length, sha256: sha256(raw) } } : rest;
    records.push(record);
    const content = raw ? record.body.sha256 : record.text;
    const part = texts.has(content) ? 'repeated' : entries.has(entryOf(record)) ? 'edited' : 'new';
    if (content !== undefined) texts.add(content);
    if (part === 'new' && record.text !== undefined) newText.push(record.text);
    entries.add(entryOf(record));
    addresses.push({ name: keyOf(record), part, sha256: keep(encode(record)) });
    if (raw) addresses.push({ name: `${keyOf(record)}#body`, part, sha256: keep(raw) });
  }
  const whole = addresses.map(({ name, sha256: address }) => `${name} ${address}\n`).join('');
  const manifest = {
    ...about,
    records: records.length,
    entries: entries.size,
    files: files.size,
    bytes: [...files.values()].reduce((sum, file) => sum + file.length, 0),
    sha256: sha256(whole),
    largest_save: largestSave(records),
    parts: partsOf(addresses, files),
    distinct: {
      all: variety(records.flatMap(({ text }) => text ?? [])),
      new: variety(newText),
    },
    addresses,
  };
  return { records, files: [...files.values()], manifest };
}

/** How many revisions were recorded at one moment, at most. */
function largestSave(records) {
  const saves = new Map();
  for (const { recorded } of records) saves.set(recorded, (saves.get(recorded) ?? 0) + 1);
  return [...saves.values()].reduce((a, b) => Math.max(a, b), 0);
}

/** The files and bytes of each part. A file under two names counts once, for its first. */
function partsOf(addresses, files) {
  const parts = Object.fromEntries(
    ['new', 'edited', 'repeated'].map((part) => [part, { files: 0, bytes: 0 }]),
  );
  const seen = new Set();
  for (const { part, sha256: address } of addresses) {
    if (seen.has(address)) continue;
    seen.add(address);
    parts[part].files += 1;
    parts[part].bytes += files.get(address).length;
  }
  return parts;
}

/** The share of different lines, and of different runs of eight words, in texts. */
function variety(texts) {
  const lines = new Set();
  const numbers = new Map();
  const runs = new Set();
  let lineCount = 0;
  let runCount = 0;
  for (const text of texts) {
    for (const line of text.split(/\r\n|\n|\r/)) {
      if (line.trim() === '') continue;
      lineCount += 1;
      lines.add(line);
    }
    const ids = text
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => numbers.get(word) ?? numbers.set(word, numbers.size + 1).get(word));
    for (let start = 0; start + 8 <= ids.length; start += 1) {
      // Two hashes of 32 and 20 bits make a run one exact number.
      let [high, low] = [17, 29];
      for (let at = start; at < start + 8; at += 1) {
        high = (Math.imul(high, 0x01000193) ^ ids[at]) >>> 0;
        low = (Math.imul(low, 0x5bd1e995) + ids[at]) >>> 0;
      }
      runs.add(high * 2 ** 20 + (low >>> 12));
      runCount += 1;
    }
  }
  const share = (part, all) => (all === 0 ? null : Math.round((part / all) * 10_000) / 10_000);
  return {
    lines: share(lines.size, lineCount),
    runs_of_8_words: share(runs.size, runCount),
    words: numbers.size,
  };
}

const coreRecords = () => readJson('knowledge-set.json').records;
const coreLengths = () => coreRecords().flatMap(({ text }) => (text ? [text.length] : []));

/** A quiz: the practice one, or the unseen one. Returns records, questions and answers. */
export function buildQuiz(name) {
  const { makeQuiz, SEEDS } = making();
  return makeQuiz(SEEDS[name], name === 'unseen' ? 'U' : 'P', coreLengths());
}

/** The set of one size. */
export function buildSet(size = 'core') {
  if (!SIZES.includes(size)) throw new Error(`unknown size ${size}`);
  if (size === 'core') return makeSet(coreRecords(), { size });
  const { makeEdges, makeRecords, SEED, SEEDS } = making();
  const seed = SEEDS[size] ?? SEED;
  if (size === 'edges') return makeSet(makeEdges(seed), { size, seed });
  if (SEEDS[size]) return makeSet(buildQuiz(size).records, { size, seed });
  const core = coreRecords();
  const made = makeRecords(seed + Number(size), Number(size) - core.length, coreLengths());
  return makeSet([...core, ...made], { size, seed: seed + Number(size) });
}

/**
 * Pairs of sets that hold the same for a reader without history and differ in what that reader may not know: old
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

/**
 * The records of a set with other letters and figures, from a seed drawn at run time: no
 * candidate can know it. Raw content is changed in the same way.
 */
export function buildTwin({ records, files, manifest }, seed) {
  const raw = new Map(files.filter((one) => !recordIn(one)).map((one) => [sha256(one), one]));
  const written = records.map((record) =>
    record.body
      ? { ...record, base64: Buffer.from(raw.get(record.body.sha256)).toString('base64') }
      : record,
  );
  return makeSet(making().makeTwin(written, seed), { size: `twin of ${manifest.size}`, seed });
}

/** The questions about the core, as an agent may see them. */
export const readQuestions = () => readJson('knowledge-questions.json').questions;
/** Some of them in other words, each with the same answers and a letter after its id. */
export function readRewordings() {
  const { wordings } = readJson('knowledge-wordings.json');
  const byId = new Map(readQuestions().map((question) => [question.id, question]));
  return Object.entries(wordings).map(([id, text]) => ({ ...byId.get(firstId(id)), id, text }));
}
/** The id of the question that another wording, or an edit by parts, belongs to. */
export const firstId = (id) => id.replace(/[a-z]$/, '');
/** The answers to them, in the same order. */
export const readAnswers = () => readJson('knowledge-answers.json').answers;

/**
 * For each entry, whether this reader may know it. The newest published revision decides for all
 * of it. denied names entries whose right was taken away since, whatever the records say.
 */
export function readable(records, reader, denied = []) {
  const newest = new Map();
  for (const record of records) {
    const known = newest.get(entryOf(record));
    if (record.change !== 'propose' && !(known?.revision > record.revision)) {
      newest.set(entryOf(record), record);
    }
  }
  return (record) =>
    !denied.includes(entryOf(record)) &&
    (reader === 'admin' || newest.get(entryOf(record))?.audience.includes(reader) === true);
}

/**
 * A record with only the links that keep() allows, and with every key in its old place. Without
 * any left there is no such key, as in a record that never had a link.
 */
export const withLinks = (record, keep) =>
  Object.fromEntries(
    Object.entries(record).flatMap(([key, value]) => {
      const kept = key === 'links' ? value.filter(keep) : value;
      return key === 'links' && kept.length === 0 ? [] : [[key, kept]];
    }),
  );

/**
 * What holds at a moment for a reader. In force is the highest published revision that has
 * been recorded and has begun, unless it withdraws, erases or has ended: then nothing is.
 * A proposal is open while the revision it builds on is in force. Without history
 * there are no proposals either.
 *
 * LINKS. A record comes without the links that this reader may not follow: those to an entry
 * that is missing, hidden, denied, erased or not yet begun and, without history, to one that is
 * no longer in force. Nothing tells that a link was left out. The same holds for every reader,
 * admin too: a link to nowhere stands in the stored file only.
 *
 * PAST. Without history a record comes without its revision and its change, which would tell
 * that there was something before. It is named by scope and id.
 *
 * asSeen does both to any record. stored has the records in force as they are in the files. old
 * has the revisions that a reader with history may see although they are not in force: they
 * ended, were replaced or have not begun.
 */
export function resolve(records, { reader, at, history = true, denied }) {
  const may = readable(records, reader, denied);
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
  const asSeen = (record) => {
    const { revision: _, change: __, ...present } = record;
    return withLinks(history ? record : present, (link) => {
      const target = top.get(entryOf(link));
      return history ? target !== undefined && target.change !== 'erase' : holds(target);
    });
  };
  const inForce = written.filter((record) => top.get(entryOf(record)) === record && holds(record));
  const proposals = written.filter((record) => {
    const current = top.get(entryOf(record));
    if (record.change !== 'propose' || !history) return false;
    return holds(current) && current.revision === record.base;
  });
  const shown = new Set([...inForce, ...proposals]);
  const isOld = (record) =>
    !shown.has(record) && !['propose', 'withdraw', 'erase'].includes(record.change);
  return {
    inForce: inForce.map(asSeen),
    proposals: proposals.map(asSeen),
    asSeen,
    stored: inForce,
    old: history ? written.filter(isOld).map(asSeen) : [],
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
      unseen: { type: 'boolean' },
    },
  });
  if (values.size === 'unseen' && !values.unseen) {
    throw new Error('the unseen quiz is for the last test only: add --unseen to write it');
  }
  const { files, manifest } = buildSet(values.size);
  const quiz = ['practice', 'unseen'].includes(values.size)
    ? buildQuiz(values.size)
    : { questions: readQuestions(), answers: readAnswers() };
  if (values.answers) {
    for (const folder of [values.out, values.questions].filter(Boolean)) {
      if (!relative(resolvePath(folder), resolvePath(values.answers)).startsWith('..')) {
        throw new Error('the answers must not lie in a folder that an agent or a candidate sees');
      }
    }
    mkdirSync(dirname(resolvePath(values.answers)), { recursive: true });
    writeFileSync(values.answers, jsonLines(quiz.answers));
  }
  if (values.questions) {
    mkdirSync(values.questions, { recursive: true });
    writeFileSync(join(values.questions, 'questions.jsonl'), jsonLines(quiz.questions));
  }
  if (values.out) {
    const folder = join(values.out, 'records');
    mkdirSync(folder, { recursive: true });
    for (const file of files) writeFileSync(join(folder, sha256(file)), file);
    writeFileSync(join(values.out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const { addresses: _, ...short } = manifest; // Names would say what is in an unseen set.
  console.log(
    JSON.stringify(values.manifest && values.size !== 'unseen' ? manifest : short, null, 2),
  );
}

if (isMain(import.meta.url)) main();
