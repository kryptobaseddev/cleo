#!/usr/bin/env node
/**
 * Judges packed formats for knowledge on the set of knowledge-set.mjs (T16857).
 *
 * A STORE is a module or a program. As a module it exports
 *   name
 *   pack(files) -> bytes                files: Uint8Array[], every different file once
 *   unpack(bytes, {limit}) -> files     the same, in the same order. limit: fail rather than
 *                                       give more than so many bytes
 * and, of these, what it offers:
 *   get(bytes, sha256) -> file or null  one file by its address, old revisions too
 *   read(bytes, {scope, id, revision?, reader, history, at}) -> file or null, or {record, touched}
 *                                       touched: how many packed bytes it looked at; get may
 *                                       tell it in the same way.
 *                                       Without revision: the one in force. null for what
 *                                       the reader may not know, just as for what is not there
 *   view(bytes, {reader, history, at, ids?}) -> text
 *                                       what an agent gets: all that is in force for this
 *                                       reader, open proposals marked. ids: "scope/id"
 *   save(bytes, changes) -> bytes       one save. changes: [{base, file}], base the address
 *                                       of the revision before, or null. An unknown base is
 *                                       an error. May give {store, read, written}: the bytes
 *                                       it read and wrote
 *   head(bytes) -> string               names the state of a store
 *   state(bytes, head) -> files         the whole store as it was when head named it
 *   errors = true                       says that errors are told apart, see below
 *   current(bytes, query, head) -> {record, current}
 *                                       read, and whether this store is the one head names
 * history is the right to see what is no longer in force. It is apart from what the reader may
 * see now.
 *
 * As a program (--command) it is called as below. A store is a file or a folder.
 *   <cmd> pack <dir> <store>            dir: one file for each, named by its SHA-256
 *   <cmd> unpack <store> <out_dir>
 *   <cmd> get <store> <sha256>          the bytes on stdout and nothing else
 * and, when --offers names them:
 *   save            <cmd> save <store> <dir> <new_store>. dir: the files, and changes.json:
 *                   [{"base": sha256 or null, "file": sha256}]
 *   save-in-place   <cmd> save <store> <dir>, which changes the store itself
 *   read            <cmd> read <store> <query.json>, the bytes on stdout
 *   state           <cmd> head <store>, the name on stdout, and
 *                   <cmd> state <store> <head> <out_dir>
 *   errors          the exit codes below
 *   hold            <cmd> hold <store>: makes the store busy, says so with one line, and lets
 *                   go when its stdin ends
 * get and save may end stderr with a line {"read": n, "written": n}, in bytes. An error is an
 * exit code other than 0, without content. With errors: 65 damaged and 75 busy for the owner;
 * for a reader (read) always 69 and the words "not available", whatever the cause. 66 means
 * that read has nothing to give, for what is hidden just as for what is not there.
 * As a module, damaged is an error with the code 'damaged', and a reader other than admin gets
 * an error without a code that says "not available".
 *
 * A VIEW (--view) is a module of its own: view(files, query) -> text and, if it likes,
 * read(files, query). It is fed with what the store unpacks, so a format and a view can be
 * judged apart (with a plain partner) and together.
 *
 * Packing runs in one process and the rest in another, each in an empty folder of its own, so
 * that nothing kept in memory or beside the file can carry the records. A candidate that
 * hides them elsewhere on the disk is not found out; read its source.
 *
 * Each ability is supported, failed or not supported. What is missing never counts as
 * failed and never as passed. Abilities and their checks:
 *   unpack        recovery (every file byte for byte), order (modules), other_files (changed
 *                 texts in reverse order, which no candidate can know), damage (a turned bit:
 *                 an error or the exact original), cut (an error, never a part), limit
 *   read_one      get_exact, get_absent, read_exact
 *   old_revision  get_old, read_old
 *   view          view_not_empty
 *   save          save_one (edits one after the other), save_many (one save with very many
 *                 changes), save_unknown_base
 *   rights        read_rights, view_hidden (the same as if the hidden records had never
 *                 been there), pairs (without history the same from sets
 *                 that differ in their past)
 *   withdrawal    read_not_in_force, view_not_in_force
 *   stale         stale_told
 *   past_state    state_exact (the whole store after each of several saves), state_unknown
 *   errors        error_damaged, error_to_reader, error_busy (while it is held, and when
 *                 several save at once: each is done or told that it is busy)
 *   crash         kill_in_save (programs only: killed at many moments of a save, the store is
 *                 as before or as after, and can be saved to again)
 * Reported and never judged: bytes, tokens (only with --counter, a module exporting
 * count(text); otherwise null, never an estimate), how many ids in force the view names,
 * touched bytes and time of one read and of one save, peak memory. They stand beside the
 * sizes, because a small store that is unpacked as a whole for one read is not cheap to use.
 * An erased record has no content here that could leak.
 *
 * The sizes are also given for new, edited and repeated text apart. Of the unseen set nothing
 * but numbers is told.
 *
 * Generated sizes are made by rules. Use them for correctness, time and memory, never for a
 * compression ratio or a token saving: generated text does not compress like real text.
 * Tokens stay null there.
 *
 * Usage: node scripts/bench/knowledge-check.mjs [--size core|1000|3000|10000|30000|edges|practice|unseen]
 *   [--candidate jsonl|markdown|zstd|<module>]... [--command <program>|'["program","arg"]']...
 *   [--offers <name>]... [--view lines|prose|<module>] [--counter <module>]
 *   [--bomb <file> --limit <bytes>]   a small packed file, made by the owner of the candidate,
 *              that unpacks to more than limit; a program must know its limit by itself
 *   --broken   run the candidates that are broken on purpose; exits with 1 if one gets by
 *   act <module> pack|unpack|get|save <files>   offers a module as such a program
 * knowledge-folder.mjs is a plain store in a folder that offers all that a program can.
 * Prints JSON. Exits with 1 when a check failed.
 */
import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { isMain } from '../lib/is-main.mjs';
import {
  buildPairs,
  buildSet,
  canonical,
  encode,
  entryOf,
  keyOf,
  LATEST,
  readable,
  recordIn,
  resolve,
  sha256,
} from './knowledge-set.mjs';

export const HONESTY =
  'Generated sizes are for correctness, time and memory, never for a compression ratio or a token saving.';
const SELF = fileURLToPath(import.meta.url);
const CALL_LIMIT_MS = 120_000;
const DEFAULT_LIMIT = 2 ** 31 - 1;
const VIEWERS = {
  A: { reader: 'A', history: true },
  B: { reader: 'B', history: true },
  A_without_history: { reader: 'A', history: false },
  admin: { reader: 'admin', history: true },
};
const NOT_AVAILABLE = 'not available';
/** What a program says with its exit code. */
const EXITS = { 65: 'damaged', 66: 'absent', 69: 'unavailable', 75: 'busy' };
const ABILITIES = {
  unpack: ['recovery', 'order', 'other_files', 'damage', 'cut', 'limit'],
  read_one: ['get_exact', 'get_absent', 'read_exact'],
  old_revision: ['get_old', 'read_old'],
  view: ['view_not_empty'],
  save: ['save_one', 'save_many', 'save_unknown_base'],
  rights: ['read_rights', 'view_hidden', 'pairs'],
  withdrawal: ['read_not_in_force', 'view_not_in_force'],
  stale: ['stale_told'],
  past_state: ['state_exact', 'state_unknown'],
  errors: ['error_damaged', 'error_to_reader', 'error_busy'],
  crash: ['kill_in_save'],
};
const recordsIn = (files) => files.map(recordIn).filter(Boolean);

// ---------------------------------------------------------------------------
// Plain candidates
// ---------------------------------------------------------------------------

function splitLines(bytes) {
  const lines = [];
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(10, start);
    if (end < 0) throw new Error('the last line has no end');
    lines.push(bytes.subarray(start, end));
    start = end + 1;
  }
  return lines;
}

/** Closes a text file with the digest of all before it. Without one, damage goes unnoticed. */
const seal = (body, [before, after]) =>
  Buffer.concat([body, Buffer.from(before + sha256(body) + after)]);
function unseal(given, marks) {
  const bytes = Buffer.from(given);
  const body = bytes.subarray(0, Math.max(0, bytes.length - 64 - marks.join('').length));
  if (!seal(body, marks).equals(bytes)) throw new Error('damaged');
  return body;
}

const LINE_MARKS = ['{"sha256":"', '"}\n'];
const toLine = (file) =>
  recordIn(file)
    ? Buffer.from(file)
    : Buffer.from(`{"base64":"${Buffer.from(file).toString('base64')}"}`);
const fromLine = (line) =>
  line.subarray(0, 11).equals(Buffer.from('{"base64":"'))
    ? Buffer.from(JSON.parse(line.toString('utf8')).base64, 'base64')
    : line;
const joinFiles = (files) =>
  Buffer.concat(files.flatMap((file) => [toLine(file), Buffer.from('\n')]));
const packLines = (files) => seal(joinFiles(files), LINE_MARKS);
function withinLimit(bytes, limit = DEFAULT_LIMIT) {
  if (bytes.length > limit) throw new Error('larger than the limit');
  return bytes;
}
const unpackLines = (bytes, { limit } = {}) =>
  splitLines(unseal(withinLimit(bytes, limit), LINE_MARKS)).map(fromLine);

const withCode = (error, code) => Object.assign(new Error(error.message), { code });
/** A reader learns only that there is nothing to be had. The owner learns why. */
const toReader = (error, { reader }) => (reader === 'admin' ? error : new Error(NOT_AVAILABLE));

/** Everything else, for a format that is unpacked as a whole first. */
function wholeFile({ pack, unpack: parse }, view) {
  const unpack = (bytes, options) => {
    try {
      return parse(bytes, options);
    } catch (error) {
      throw withCode(
        error,
        /larger|BUFFER_TOO_LARGE/.test(`${error.code} ${error.message}`) ? 'limit' : 'damaged',
      );
    }
  };
  const forReader = (bytes, query, run) => {
    try {
      return run(unpack(bytes));
    } catch (error) {
      throw toReader(error, query);
    }
  };
  const head = (bytes) => sha256(unpack(bytes).map(sha256).join());
  const read = (bytes, query) => ({
    record: forReader(bytes, query, (files) => readFiles(files, query)),
    touched: bytes.length,
  });
  return {
    errors: true,
    pack,
    unpack,
    get: (bytes, address) => ({
      record: unpack(bytes).find((file) => sha256(file) === address) ?? null,
      touched: bytes.length,
    }),
    read,
    view: (bytes, query) => forReader(bytes, query, (files) => view(files, query)),
    save(bytes, changes) {
      const files = new Map(unpack(bytes).map((file) => [sha256(file), file]));
      const store = pack([...files.values(), ...added(files, changes)]);
      return { store, read: bytes.length, written: store.length };
    },
    head,
    current: (bytes, query, newest) => ({ ...read(bytes, query), current: head(bytes) === newest }),
  };
}

/** The files that changes add to those that are there. Every base must be there. */
function added(files, changes) {
  const more = new Map();
  for (const { base, file } of changes) {
    if (base !== null && !files.has(base) && !more.has(base)) {
      throw new Error('the revision before is not here');
    }
    if (!files.has(sha256(file))) more.set(sha256(file), file);
  }
  return [...more.values()];
}

function readFiles(files, { id, scope, revision, reader, history = true, at }) {
  const records = recordsIn(files);
  const wanted = (record) => record.id === id && record.scope === scope;
  const now = resolve(records, { reader, history, at }).inForce.find(wanted);
  if (revision === undefined || !history) {
    return now && (revision ?? now.revision) === now.revision ? encode(now) : null;
  }
  const may = readable(records, reader);
  const old = records.find((record) => wanted(record) && record.revision === revision);
  return old && may(old) && Date.parse(old.recorded) <= Date.parse(at) ? encode(old) : null;
}

/** A view from a function that shows records in force and open proposals. */
const viewWith =
  (show) =>
  (files, { reader, history, at, ids }) => {
    const { inForce, proposals } = resolve(recordsIn(files), { reader, history, at });
    const asked = (record) => !ids || ids.includes(entryOf(record));
    return show(inForce.filter(asked), proposals.filter(asked));
  };
const lineView = viewWith((inForce, proposals) =>
  [...inForce, ...proposals].map((record) => `${canonical(record)}\n`).join(''),
);
const proseView = viewWith((inForce, proposals) => {
  const one = (record, label) => {
    const links = (record.links ?? []).map(({ type, ...to }) => `- ${type} ${entryOf(to)}\n`);
    const proofs = (record.evidence ?? []).map(({ source, quote }) => `- ${source}: "${quote}"\n`);
    const facts = `${record.kind}, revision ${record.revision}, ${record.author}, ${record.recorded}`;
    const content = record.body
      ? `${record.body.bytes} bytes that are no text`
      : (record.text ?? '(no text)');
    const title = `## ${label}${entryOf(record)}: ${record.title ?? '(no title)'}`;
    return `${title}\n(${facts})\n\n${content}\n\n${links.join('')}${proofs.join('')}\n`;
  };
  const notice = 'OPEN PROPOSAL, not in force: ';
  return [
    ...inForce.map((record) => one(record, '')),
    ...proposals.map((record) => one(record, notice)),
  ].join('');
});
/** Views that go with any store. */
export const VIEWS = {
  lines: { view: lineView, read: readFiles },
  prose: { view: proseView, read: readFiles },
};

const unpackZstd = (bytes, { limit } = {}) =>
  unpackLines(zstdDecompressSync(bytes, { maxOutputLength: limit ?? DEFAULT_LIMIT }), { limit });

const MARK_MARKS = ['<!-- sha256 ', ' -->\n'];
const fenceFor = (text) =>
  '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
function toSection(file) {
  const record = recordIn(file);
  if (!record)
    return `## bytes\n\n- base64: ${JSON.stringify(Buffer.from(file).toString('base64'))}\n\n`;
  const { text, ...rest } = record;
  const fields = Object.keys(rest).sort();
  const list = fields.map((field) => `- ${field}: ${canonical(rest[field])}\n`).join('');
  const fence = text === undefined ? '' : fenceFor(text);
  const body = text === undefined ? '' : `\n${fence}\n${text}\n${fence}\n`;
  return `## ${keyOf(rest)}\n\n${list}${body}\n`;
}
function unpackMarkdown(bytes, { limit } = {}) {
  const all = unseal(withinLimit(bytes, limit), MARK_MARKS).toString('utf8');
  const files = [];
  let at = 0;
  const line = () => {
    const end = all.indexOf('\n', at);
    const found = all.slice(at, end);
    at = end + 1;
    return found;
  };
  while (at < all.length) {
    const record = {};
    line();
    line();
    for (let next = line(); next.startsWith('- '); next = line()) {
      const colon = next.indexOf(': ');
      record[next.slice(2, colon)] = JSON.parse(next.slice(colon + 2));
    }
    if (all[at] === '`') {
      const fence = line();
      const end = all.indexOf(`\n${fence}\n`, at);
      record.text = all.slice(at, end);
      at = end + fence.length + 3;
    }
    files.push(record.base64 === undefined ? encode(record) : Buffer.from(record.base64, 'base64'));
  }
  return files;
}

/** JSON Lines in parts. Each save adds a part, closed with the digest of all before it. */
function journalParts(given) {
  const bytes = Buffer.from(given);
  const hash = createHash('sha256');
  const parts = [];
  let files = [];
  for (const line of splitLines(bytes)) {
    const end = Buffer.concat([line, Buffer.from('\n')]);
    if (line.subarray(0, LINE_MARKS[0].length).toString() === LINE_MARKS[0]) {
      const head = hash.copy().digest('hex');
      if (end.toString() !== LINE_MARKS.join(head)) throw new Error('damaged');
      parts.push({ head, files });
      files = [];
    } else files.push(fromLine(line));
    hash.update(end);
  }
  if (parts.length === 0 || files.length > 0) throw new Error('the last part has no end');
  return parts;
}
const unpackJournal = (bytes, { limit } = {}) =>
  journalParts(withinLimit(bytes, limit)).flatMap(({ files }) => files);

/** The plain formats that every other one is compared with. */
export const BASELINES = {
  jsonl: wholeFile({ pack: packLines, unpack: unpackLines }, lineView),
  markdown: wholeFile(
    {
      pack: (files) => seal(Buffer.from(files.map(toSection).join('')), MARK_MARKS),
      unpack: unpackMarkdown,
    },
    proseView,
  ),
  zstd: wholeFile(
    { pack: (files) => zstdCompressSync(packLines(files)), unpack: unpackZstd },
    lineView,
  ),
  journal: journal(),
};

function journal() {
  const plain = wholeFile({ pack: packLines, unpack: unpackJournal }, lineView);
  const head = (bytes) => journalParts(bytes).at(-1).head;
  return {
    ...plain,
    save(bytes, changes) {
      const files = new Map(plain.unpack(bytes).map((file) => [sha256(file), file]));
      const body = Buffer.concat([bytes, joinFiles(added(files, changes))]);
      const store = seal(body, LINE_MARKS);
      return { store, read: bytes.length, written: store.length - bytes.length };
    },
    head,
    state(bytes, wanted) {
      const parts = journalParts(bytes);
      const last = parts.findIndex((part) => part.head === wanted);
      if (last < 0) throw new Error('no such state');
      return parts.slice(0, last + 1).flatMap(({ files }) => files);
    },
    current: (bytes, query, newest) => ({
      ...plain.read(bytes, query),
      current: head(bytes) === newest,
    }),
  };
}

// ---------------------------------------------------------------------------
// Candidates that are broken on purpose
// ---------------------------------------------------------------------------

const { jsonl, journal: parted } = BASELINES;
/** JSON Lines whose unpacking spoils records. All the rest works on the spoiled ones. */
function spoiled(change) {
  const unpack = (bytes, options) => {
    const files = unpackLines(bytes, options);
    const records = files.map(recordIn);
    const after = change(records.filter(Boolean)).map(encode);
    return [...after, ...files.filter((_, index) => records[index] === null)];
  };
  // Raw files go last, so that only the spoiling can be found wrong.
  const pack = (files) =>
    packLines([...files.filter(recordIn), ...files.filter((file) => !recordIn(file))]);
  return wholeFile({ pack, unpack }, lineView);
}
const onText = (change) =>
  spoiled((records) =>
    records.map((record) =>
      record.text === undefined ? record : { ...record, text: change(record.text) },
    ),
  );
const neverEnds = (files) =>
  files
    .map((file) => {
      const record = recordIn(file);
      if (!record) return file;
      const { valid_until, ...rest } = record;
      return encode(rest);
    })
    .filter((file) => recordIn(file)?.change !== 'withdraw');

/** Each names the checks that must catch it. */
export const BROKEN = {
  normalises_unicode: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.normalize('NFC')),
  },
  crlf_to_lf: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replaceAll('\r\n', '\n')),
  },
  drops_final_newline: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replace(/\n$/, '')),
  },
  rounds_large_numbers: {
    caught_by: ['recovery', 'get_exact'],
    ...onText((text) => text.replace(/\b\d{16}\b/g, (digits) => String(Number(digits)))),
  },
  loses_an_old_revision: {
    caught_by: ['recovery', 'get_old', 'read_old'],
    ...spoiled((records) => records.filter((record) => keyOf(record) !== 'project/export-route@5')),
  },
  swaps_scopes: {
    caught_by: ['recovery', 'get_exact', 'read_exact'],
    ...spoiled((records) => {
      const other = { global: 'project', project: 'global' };
      const texts = new Map(records.map((record) => [keyOf(record), record.text]));
      return records.map((record) => {
        const twin = texts.get(keyOf({ ...record, scope: other[record.scope] }));
        return twin === undefined || record.text === undefined ? record : { ...record, text: twin };
      });
    }),
  },
  text_for_bytes: {
    caught_by: ['recovery', 'get_exact'],
    ...jsonl,
    unpack: (bytes, options) =>
      unpackLines(bytes, options).map((file) => Buffer.from(file.toString('utf8'))),
    get: (bytes, address) => {
      const { record } = jsonl.get(bytes, address);
      return record && Buffer.from(record.toString('utf8'));
    },
  },
  shows_a_hidden_record: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view: (bytes, query) => jsonl.view(bytes, { ...query, reader: 'admin' }),
  },
  counts_hidden_records: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view(bytes, query) {
      const records = recordsIn(unpackLines(bytes));
      const may = readable(records, query.reader);
      const hidden = records.filter((record) => !may(record)).length;
      return `${jsonl.view(bytes, query)}${hidden} more records are not for you.\n`;
    },
  },
  digest_of_the_past: {
    caught_by: ['pairs'],
    ...jsonl,
    view(bytes, query) {
      const may = readable(recordsIn(unpackLines(bytes)), query.reader);
      const known = unpackLines(bytes).filter((file) => recordIn(file) && may(recordIn(file)));
      return `${jsonl.view(bytes, query)}history ${sha256(known.map(sha256).join()).slice(0, 12)}\n`;
    },
  },
  error_for_the_hidden: {
    caught_by: ['read_rights'],
    ...jsonl,
    read(bytes, query) {
      const answer = jsonl.read(bytes, query);
      if (answer.record === null && jsonl.read(bytes, { ...query, reader: 'admin' }).record) {
        throw new Error('not allowed');
      }
      return answer;
    },
  },
  withdrawn_as_current: {
    caught_by: ['read_not_in_force', 'view_not_in_force'],
    ...jsonl,
    read: (bytes, query) =>
      query.revision === undefined
        ? jsonl.read(packLines(neverEnds(unpackLines(bytes))), query)
        : jsonl.read(bytes, query),
    view: (bytes, query) => jsonl.view(packLines(neverEnds(unpackLines(bytes))), query),
  },
  accepts_damage: {
    caught_by: ['damage', 'cut'],
    ...wholeFile(
      { pack: joinFiles, unpack: (bytes) => splitLines(Buffer.from(bytes)).map(fromLine) },
      lineView,
    ),
  },
  gives_a_part: {
    caught_by: ['cut'],
    ...jsonl,
    unpack(bytes, options) {
      try {
        return unpackLines(bytes, options);
      } catch {
        const text = Buffer.from(bytes);
        return splitLines(text.subarray(0, text.lastIndexOf(10) + 1)).map(fromLine);
      }
    },
  },
  accepts_an_unknown_base: {
    caught_by: ['save_unknown_base'],
    ...jsonl,
    save: (bytes, changes) =>
      jsonl.save(
        bytes,
        changes.map(({ file }) => ({ base: null, file })),
      ),
  },
  save_drops_the_base: {
    caught_by: ['save_one', 'save_many'],
    ...jsonl,
    save(bytes, changes) {
      const bases = new Set(changes.map(({ base }) => base));
      return packLines(
        unpackLines(jsonl.save(bytes, changes).store).filter((file) => !bases.has(sha256(file))),
      );
    },
  },
  stale_as_current: {
    caught_by: ['stale_told'],
    ...jsonl,
    current: (bytes, query) => ({ ...jsonl.read(bytes, query), current: true }),
  },
  forgets_the_order_of_saves: {
    caught_by: ['state_exact'],
    ...parted,
    state: (bytes, head) => parted.state(bytes, head) && parted.unpack(bytes),
  },
  latest_for_an_unknown_state: {
    caught_by: ['state_unknown'],
    ...parted,
    state(bytes, head) {
      try {
        return parted.state(bytes, head);
      } catch {
        return parted.unpack(bytes);
      }
    },
  },
  tells_a_reader_why: {
    caught_by: ['error_to_reader'],
    ...jsonl,
    read(bytes, query) {
      jsonl.unpack(bytes);
      return jsonl.read(bytes, query);
    },
  },
  calls_damage_busy: {
    caught_by: ['error_damaged'],
    ...jsonl,
    unpack(bytes, options) {
      try {
        return jsonl.unpack(bytes, options);
      } catch (error) {
        throw withCode(error, 'busy');
      }
    },
  },
  history_with_the_right_to_see: {
    caught_by: ['read_rights'],
    ...jsonl,
    read: (bytes, query) => jsonl.read(bytes, { ...query, history: true }),
  },
  ignores_the_limit: {
    caught_by: ['limit'],
    bomb: () => BASELINES.zstd.pack([Buffer.alloc(2 ** 24, 97)]),
    ...BASELINES.zstd,
    unpack: (bytes) => unpackZstd(bytes),
  },
};

/** Broken programs: knowledge-folder.mjs with a fault, run like any other program. */
export const FOLDER = {
  command: [process.execPath, fileURLToPath(new URL('knowledge-folder.mjs', import.meta.url))],
  offers: ['save-in-place', 'read', 'state', 'errors', 'hold'],
};
export const BROKEN_PROGRAMS = {
  folder_writes_in_steps: { fault: 'steps', caught_by: ['kill_in_save'] },
  folder_keeps_the_lock: { fault: 'lock', caught_by: ['kill_in_save'] },
  folder_calls_busy_damaged: { fault: 'busy', caught_by: ['error_busy'] },
  folder_tells_a_reader_why: { fault: 'why', caught_by: ['error_to_reader'] },
};

const isPlain = (table, name) => Object.hasOwn(table, name);
export async function load(table, reference) {
  if (isPlain(table, reference)) return table[reference];
  const module = await import(pathToFileURL(reference).href);
  return module.default ?? module;
}
/** A store, and the view that goes with it when one is given. */
async function loadCandidate({ module, view }) {
  const store = await load({ ...BASELINES, ...BROKEN }, module);
  const name = store.name ?? module;
  if (!view) return { ...store, name };
  const shown = await load(VIEWS, view);
  const through = (run) => async (bytes, query) => {
    try {
      return await run(await store.unpack(bytes, {}), query);
    } catch (error) {
      throw toReader(error, query);
    }
  };
  return {
    ...store,
    name: `${name} with ${shown.name ?? view}`,
    view: through((files, query) => shown.view(files, query)),
    read: shown.read && through((files, query) => shown.read(files, query)),
  };
}

// ---------------------------------------------------------------------------
// Drivers: how a candidate is called. Calls give {value, ms}, or throw.
// ---------------------------------------------------------------------------

class Hung extends Error {}
class Partial extends Error {}
const ACTIONS = 'pack unpack get read view save head current state errors'.split(' ');

/** Answers the calls of moduleDriver, in a process of its own. */
async function serveCandidate(reference) {
  const files = new Map();
  const candidate = loadCandidate(reference);
  candidate.catch(() => {});
  process.on('message', async ({ call, action, file, input = [] }) => {
    try {
      const { name, ...offered } = await candidate;
      let value;
      let ms = 0;
      let told;
      if (action === 'about') value = { name, offers: ACTIONS.filter((one) => offered[one]) };
      else if (action === 'open') files.set(file, input[0]);
      else if (action === 'close') files.delete(file);
      else {
        const from = performance.now();
        value = await offered[action](...(action === 'pack' ? [] : [files.get(file)]), ...input);
        ms = performance.now() - from;
        if (action === 'save' && value?.store) {
          const { read, written } = value;
          [value, told] = [value.store, { read, written }];
        }
      }
      process.send({ call, value, ms, told, peak_kb: process.resourceUsage().maxRSS });
    } catch (error) {
      process.send({ call, error: String(error?.message ?? error), code: error?.code });
    }
  });
}

function moduleDriver(reference, folder) {
  const waiting = new Map();
  const peak = { pack: null, use: null };
  const children = {};
  let calls = 0;
  let opened = 0;
  const childFor = (role) => {
    if (children[role]) return children[role];
    const child = fork(SELF, ['serve', JSON.stringify(reference)], {
      cwd: join(folder, role),
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child.on('message', ({ call, ...answer }) => {
      if (answer.peak_kb) peak[role] = Math.max(peak[role] ?? 0, answer.peak_kb);
      waiting.get(call)?.(answer);
    });
    child.on('exit', () => {
      if (children[role] === child) delete children[role];
      for (const [call, settle] of waiting) {
        if (call.startsWith(role)) settle({ error: 'the process of the candidate ended' });
      }
    });
    children[role] = child;
    return child;
  };
  const ask = (role, action, file, ...input) =>
    new Promise((done, fail) => {
      calls += 1;
      const call = `${role}${calls}`;
      const timer = setTimeout(() => {
        waiting.delete(call);
        childFor(role).kill('SIGKILL');
        fail(new Hung('no answer in time'));
      }, CALL_LIMIT_MS);
      waiting.set(call, (answer) => {
        clearTimeout(timer);
        waiting.delete(call);
        if (answer.error !== undefined) fail(withCode({ message: answer.error }, answer.code));
        else done(answer);
      });
      childFor(role).send({ call, action, file, input });
    });
  const use =
    (action) =>
    (file, ...input) =>
      ask('use', action, file, ...input);
  return {
    about: async () => (await ask('pack', 'about')).value,
    pack: (files) => ask('pack', 'pack', undefined, files),
    async open(bytes) {
      opened += 1;
      await ask('use', 'open', opened, bytes);
      return opened;
    },
    close: use('close'),
    unpack: use('unpack'),
    get: use('get'),
    read: use('read'),
    view: use('view'),
    save: use('save'),
    head: use('head'),
    current: use('current'),
    state: use('state'),
    peak: () => peak,
    end() {
      for (const child of Object.values(children)) child.kill();
    },
  };
}

const isPlainFile = (path) => lstatSync(path).isFile();
/** The files of a folder, each with its name. */
function readFolder(folder) {
  return readdirSync(folder)
    .sort()
    .map((name) => {
      const path = join(folder, name);
      return { name, bytes: isPlainFile(path) ? readFileSync(path) : Buffer.from('not a file') };
    });
}
function writeFolder(folder, files) {
  mkdirSync(folder);
  for (const file of files) writeFileSync(join(folder, sha256(file)), file);
  return folder;
}

/** A store that is a folder: its files, each with the path inside. */
class Tree {
  constructor(files) {
    this.files = files;
    this.length = files.reduce((sum, { bytes }) => sum + bytes.length, 0);
  }
}
const isStore = (value) => value instanceof Uint8Array || value instanceof Tree;
function readStore(path) {
  if (isPlainFile(path)) return readFileSync(path);
  const names = readdirSync(path, { recursive: true }).sort();
  return new Tree(
    names
      .filter((name) => isPlainFile(join(path, name)))
      .map((name) => ({ name, bytes: readFileSync(join(path, name)) })),
  );
}
function writeStore(path, store) {
  if (!(store instanceof Tree)) return writeFileSync(path, store);
  mkdirSync(path);
  for (const { name, bytes } of store.files) {
    mkdirSync(dirname(join(path, name)), { recursive: true });
    writeFileSync(join(path, name), bytes);
  }
}

/** The error of a program: what it said, and what its exit code means. */
function programError({ status, signal, stdout, stderr }, action) {
  const said = stderr.toString('utf8').trim();
  const text = `exit ${status ?? signal}: ${said.slice(-300)}`;
  const partial = stdout.length > 0 && ['get', 'read'].includes(action);
  const error = partial ? new Partial(text) : new Error(text);
  return Object.assign(error, { code: EXITS[status], said });
}
/** {"read": n, "written": n} at the end of stderr, if the program tells it. */
function toldBy(stderr) {
  try {
    const { read, written } = JSON.parse(stderr.toString('utf8').trim().split('\n').at(-1));
    return { read, written };
  } catch {
    return undefined;
  }
}

function commandDriver({ command, offers = [], view }, folder) {
  const [program, ...first] = command;
  const viewer = view ? moduleDriver({ module: 'jsonl', view }, folder) : null;
  const viewed = new Map();
  const inPlace = offers.includes('save-in-place');
  const ownRead = offers.includes('read');
  let made = 0;
  const fresh = (role) => {
    made += 1;
    return join(folder, role, String(made));
  };
  const run = (role, action, ...args) => {
    const from = performance.now();
    const done = spawnSync(program, [...first, action, ...args], {
      cwd: join(folder, role),
      timeout: CALL_LIMIT_MS,
      maxBuffer: DEFAULT_LIMIT,
    });
    const ms = performance.now() - from;
    if (done.error?.code === 'ETIMEDOUT') throw new Hung('no answer in time');
    if (done.error) throw done.error;
    if (done.status !== 0) throw programError(done, action);
    return { value: done.stdout, ms, told: toldBy(done.stderr) };
  };
  /** Runs an action that fills a folder, and gives its files. */
  const filled = (action, ...args) => {
    const out = fresh('use');
    mkdirSync(out);
    try {
      const { ms } = run('use', action, ...args, out);
      return { value: readFolder(out), ms };
    } catch (error) {
      if (readFolder(out).some(({ name, bytes }) => sha256(bytes) !== name)) {
        throw new Partial(error.message);
      }
      throw error;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  };
  /** What a view sees: the unpacked files, in the order of their names. */
  const through = (action) => async (file, query) => {
    if (!viewed.has(file)) {
      const files = filled('unpack', file).value.map(({ bytes }) => bytes);
      viewed.set(file, await viewer.open((await viewer.pack(files)).value));
    }
    return await viewer[action](viewed.get(file), query);
  };
  const writeChanges = (changes) => {
    const from = writeFolder(
      fresh('use'),
      changes.map(({ file }) => file),
    );
    const list = changes.map(({ base, file }) => ({ base, file: sha256(file) }));
    writeFileSync(join(from, 'changes.json'), JSON.stringify(list));
    return from;
  };
  return {
    isProgram: true,
    inPlace,
    ownRead,
    about: async () => {
      const shown = viewer
        ? (await viewer.about()).offers.filter((one) => ['read', 'view'].includes(one))
        : [];
      return {
        name: command.join(' ') + (view ? ` with ${view}` : ''),
        offers: ['pack', 'unpack', 'get', ...offers, ...(inPlace ? ['save'] : []), ...shown],
      };
    },
    async pack(files) {
      const from = writeFolder(fresh('pack'), files);
      const store = fresh('pack');
      const { ms } = run('pack', 'pack', from, store);
      const value = readStore(store);
      for (const path of [from, store]) rmSync(path, { recursive: true });
      return { value, ms };
    },
    async open(store) {
      const file = fresh('use');
      writeStore(file, store);
      return file;
    },
    async close(file) {
      if (viewed.has(file)) await viewer.close(viewed.get(file));
      viewed.delete(file);
      rmSync(file, { recursive: true, force: true });
    },
    unpack: async (file) => filled('unpack', file),
    async get(file, address) {
      const { value, ms, told } = run('use', 'get', file, address);
      return { value: { record: value, touched: told?.read }, ms };
    },
    async read(file, query) {
      if (!ownRead) return await through('read')(file, query);
      const asked = fresh('use');
      writeFileSync(asked, JSON.stringify(query));
      try {
        const { value, ms, told } = run('use', 'read', file, asked);
        return { value: { record: value, touched: told?.read }, ms };
      } catch (error) {
        if (error.code !== 'absent') throw error;
        return { value: null, ms: 0 };
      } finally {
        rmSync(asked);
      }
    },
    view: through('view'),
    async save(file, changes) {
      const from = writeChanges(changes);
      const store = inPlace ? file : fresh('use');
      try {
        const { ms, told } = run('use', 'save', file, from, ...(inPlace ? [] : [store]));
        return { value: readStore(store), ms, told };
      } finally {
        rmSync(from, { recursive: true });
        if (!inPlace) rmSync(store, { recursive: true, force: true });
      }
    },
    /** Starts a save, and kills it after some time if it still runs. Gives what it left. */
    async startSave(file, changes, killAfterMs) {
      const from = writeChanges(changes);
      const store = inPlace ? file : fresh('use');
      const args = [...first, 'save', file, from, ...(inPlace ? [] : [store])];
      const child = spawn(program, args, {
        cwd: join(folder, 'use'),
        stdio: 'ignore',
        detached: true,
      });
      const ended = new Promise((done, fail) => {
        child.on('exit', (status, signal) => done({ status, killed: signal !== null }));
        child.on('error', fail);
      });
      const kill = () => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // It ended by itself in this very moment.
        }
      };
      const timer = setTimeout(kill, killAfterMs ?? CALL_LIMIT_MS);
      const { status, killed } = await ended.finally(() => clearTimeout(timer));
      rmSync(from, { recursive: true });
      return { killed, code: status === 0 ? null : (EXITS[status] ?? 'error'), store };
    },
    /** Makes the store busy until the function that it gives is called. */
    async hold(file) {
      const child = spawn(program, [...first, 'hold', file], {
        cwd: join(folder, 'use'),
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const ended = new Promise((done) => child.on('exit', done));
      await new Promise((done, fail) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          fail(new Hung('hold said nothing'));
        }, 10_000);
        child.stdout.once('data', () => done(clearTimeout(timer)));
        child.once('exit', () => fail(new Error('hold ended at once')));
        child.once('error', fail);
      });
      return async () => {
        child.stdin.end();
        await ended;
      };
    },
    head: async (file) => ({ value: run('use', 'head', file).value.toString('utf8').trim() }),
    state: async (file, head) => filled('state', file, head),
    peak: () => ({ pack: null, use: null }),
    end: () => viewer?.end(),
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const isBytes = (value) => value instanceof Uint8Array;
const same = (a, b) => isBytes(a) && isBytes(b) && Buffer.compare(a, b) === 0;
const verdict = (passed, detail = {}) => ({ status: passed ? 'passed' : 'failed', ...detail });
/** A check that looks at many things: what was wrong, and the first of it. Nothing tried is no check. */
const tally = (tried, wrong) =>
  tried === 0
    ? undefined
    : verdict(wrong.length === 0, { tried, wrong: wrong.length, first: wrong[0] ?? null });

/** Where two byte strings part, with what stands there. */
export function firstDifference(expected, got) {
  if (!isBytes(got)) return { at: 0, expected: 'bytes', got: got === null ? 'null' : typeof got };
  let at = 0;
  while (at < expected.length && expected[at] === got[at]) at += 1;
  const around = (bytes) =>
    JSON.stringify(Buffer.from(bytes.slice(Math.max(0, at - 12), at + 12)).toString('latin1'));
  return { at, expected: around(expected), got: around(got) };
}

const nameOf = (file) => {
  const record = recordIn(file);
  return record ? keyOf(record) : sha256(file);
};

/**
 * What came back against what went in. A folder gives {name, bytes}, a module gives bytes.
 */
export function compareFiles(files, got) {
  const named = got.length > 0 && !isBytes(got[0]);
  const back = got.map((item) => (named ? item : { name: nameOf(item), bytes: item }));
  const name = named ? sha256 : nameOf;
  const byName = new Map(back.map((item) => [item.name, item.bytes]));
  const wanted = files.map(name);
  const known = new Set(wanted);
  const missing = wanted.filter((key) => !byName.has(key));
  const changed = wanted.flatMap((key, index) =>
    byName.has(key) && !same(files[index], byName.get(key))
      ? [{ file: nameOf(files[index]), ...firstDifference(files[index], byName.get(key)) }]
      : [],
  );
  const extra = back.filter((item) => !known.has(item.name)).map((item) => item.name);
  const report = {
    recovery: verdict(missing.length + changed.length + extra.length === 0, {
      files: files.length,
      exact: files.length - missing.length - changed.length,
      missing: missing.length,
      changed: changed.length,
      extra: extra.length,
      first_missing: missing[0] ?? null,
      first_extra: extra[0] ?? null,
      first_difference: changed[0] ?? null,
    }),
  };
  if (!named) {
    const seen = new Set();
    const twice = back.filter((item) => seen.size === seen.add(item.name).size);
    const moved = back.findIndex((item, index) => item.name !== wanted[index]);
    report.order = verdict(back.length === wanted.length && moved < 0, {
      returned: back.length,
      twice: twice.length,
      first_out_of_order: moved < 0 ? null : moved,
    });
  }
  return report;
}

const flat = (text) => text.replace(/\s+/g, ' ');
const contentOf = (record) =>
  [record.title, record.text, ...(record.evidence ?? []).map(({ quote }) => quote)].filter(Boolean);
const figuresIn = (text) =>
  (text.match(/[\p{L}\p{N}](?:[\p{L}\p{N}.:_-]*[\p{L}\p{N}])?/gu) ?? []).filter(
    (word) => word.length > 2 && /\d/.test(word),
  );

/** Sentences, and words with digits, that stand in these records and in none of the allowed ones. */
function tellTales(others, allowed) {
  const open = flat(
    allowed.map((record) => [canonical(record), ...contentOf(record)].join(' ')).join(' '),
  );
  const figures = new Set(figuresIn(open));
  const signs = new Map();
  // The notice of a withdrawal may be shown. What it withdrew may not.
  for (const record of spread(
    others.filter(({ change }) => change !== 'withdraw'),
    400,
  )) {
    for (const whole of contentOf(record)) {
      const content = whole.slice(0, 5_000);
      for (const part of content.split(/[.!?]\s|[\r\n]+/)) {
        const sentence = flat(part).trim();
        if (sentence.length >= 20 && !open.includes(sentence)) signs.set(sentence, record);
      }
      for (const word of figuresIn(content)) if (!figures.has(word)) signs.set(word, record);
    }
  }
  return signs;
}

/** The first sign of a record in a text that it must not appear in, or null. */
function firstSign(text, signs) {
  const shown = flat(text);
  const figures = new Set(figuresIn(shown));
  for (const [sign, record] of signs) {
    const escaped = JSON.stringify(sign).slice(1, -1);
    const stands = sign.includes(' ') && (shown.includes(sign) || shown.includes(escaped));
    if (stands || figures.has(sign)) return { record: keyOf(record), shows: sign.slice(0, 60) };
  }
  return null;
}

/** So many items of a list, evenly spread, with the last one. */
function spread(list, count) {
  if (list.length <= count) return list;
  if (count === 1) return [list.at(-1)];
  return Array.from(
    { length: count },
    (_, index) => list[Math.round((index * (list.length - 1)) / (count - 1))],
  );
}

/** Every moment at which something begins or ends, and one after all of them. */
const momentsOf = (records) => [
  ...new Set(
    records
      .flatMap((record) => [record.recorded, record.valid_from, record.valid_until])
      .filter(Boolean)
      .sort((a, b) => Date.parse(a) - Date.parse(b)),
  ),
  LATEST,
];

/** How much is tried. The core is checked in full, generated sets by samples. */
const effort = (size, isCommand, count) => {
  if (size === 'core') {
    const all = Number.POSITIVE_INFINITY;
    return {
      gets: all,
      reads: all,
      moments: 30,
      damages: isCommand ? 64 : 256,
      saves: 20,
      kills: 40,
    };
  }
  return count > 5_000
    ? { gets: 40, reads: 12, moments: 2, damages: 8, saves: 5, kills: 10 }
    : { gets: 200, reads: 100, moments: 3, damages: 24, saves: 20, kills: 20 };
};

const recordOf = (value) =>
  value !== null && typeof value === 'object' && 'record' in value ? value.record : value;
/** The answer of a call, or its error, so that the two can be compared. */
const outcome = async (call) => {
  try {
    const value = recordOf((await call()).value);
    return isBytes(value) ? `bytes ${Buffer.from(value).toString('base64')}` : value;
  } catch (error) {
    return `error ${error.message}`;
  }
};

/** The names of revisions that a later published one has replaced. */
function replaced(records) {
  const newest = new Map();
  for (const record of records) {
    if (record.change === 'propose') continue;
    newest.set(entryOf(record), Math.max(newest.get(entryOf(record)) ?? 0, record.revision));
  }
  return new Set(
    records.filter((record) => record.revision < newest.get(entryOf(record))).map(keyOf),
  );
}

/** Mean and most of the numbers that were told, or null. */
function summaryOf(told) {
  const numbers = told.filter(Number.isSafeInteger);
  if (numbers.length === 0) return null;
  const sum = numbers.reduce((a, b) => a + b, 0);
  return { mean: Math.round(sum / numbers.length), most: numbers.reduce((a, b) => Math.max(a, b)) };
}

async function checkGets(driver, file, { files, records }, limits) {
  const old = replaced(records);
  const wrong = { now: [], old: [] };
  const tried = { now: 0, old: 0 };
  const touched = [];
  let ms = 0;
  for (const wanted of spread(files, limits.gets)) {
    const kind = old.has(nameOf(wanted)) ? 'old' : 'now';
    tried[kind] += 1;
    try {
      const answer = await driver.get(file, sha256(wanted));
      ms += answer.ms;
      touched.push(answer.value?.touched);
      const got = recordOf(answer.value);
      if (!same(wanted, got))
        wrong[kind].push({ file: nameOf(wanted), ...firstDifference(wanted, got) });
    } catch (error) {
      wrong[kind].push({ file: nameOf(wanted), error: error.message });
    }
  }
  const absent = [];
  for (const address of ['0'.repeat(64), 'f'.repeat(64), sha256('no such file')]) {
    const answer = await driver
      .get(file, address)
      .catch((error) => ({ value: null, partial: error instanceof Partial }));
    if (recordOf(answer.value) !== null || answer.partial) absent.push({ address });
  }
  return {
    checks: {
      get_exact: tally(tried.now, wrong.now),
      get_old: tally(tried.old, wrong.old),
      get_absent: tally(3, absent),
    },
    touched: summaryOf(touched),
    ms: ms / (tried.now + tried.old),
  };
}

async function checkReads(driver, file, { records }, limits) {
  const wrong = { exact: [], old: [], rights: [], ended: [] };
  const tried = { exact: 0, old: 0, rights: 0, ended: 0 };
  const touched = [];
  let ms = 0;
  const one = async (kind, query, expected) => {
    tried[kind] += 1;
    try {
      const { value, ms: spent } = await driver.read(file, query);
      ms += spent;
      touched.push(value?.touched);
      const got = recordOf(value);
      if (expected === null ? got !== null : !same(expected, got)) {
        wrong[kind].push({
          query,
          ...(expected ? firstDifference(expected, got) : { got: 'a record' }),
        });
      }
    } catch (error) {
      wrong[kind].push({ query, error: error.message });
    }
  };
  const old = replaced(records);
  const viewers = Object.values(VIEWERS).map((viewer) => ({
    viewer,
    may: readable(records, viewer.reader),
  }));
  const last = new Set(resolve(records, { reader: 'admin', at: LATEST }).inForce.map(keyOf));
  for (const record of spread(records, limits.reads)) {
    const { id, scope, revision } = record;
    for (const { viewer, may } of viewers) {
      const query = { id, scope, revision, ...viewer, at: LATEST };
      const allowed = may(record) && (viewer.history || last.has(keyOf(record)));
      if (!allowed) await one('rights', query, null);
      else await one(old.has(keyOf(record)) ? 'old' : 'exact', query, encode(record));
    }
  }
  const entries = [...new Map(records.map((record) => [entryOf(record), record])).values()];
  for (const at of spread(momentsOf(records), Math.min(limits.moments, 12))) {
    for (const { viewer, may } of viewers) {
      const held = new Map(
        resolve(records, { ...viewer, at }).inForce.map((record) => [entryOf(record), record]),
      );
      for (const entry of spread(entries, limits.reads < records.length ? 10 : 40)) {
        const { id, scope } = entry;
        const now = held.get(entryOf(entry));
        const kind = now ? 'exact' : may(entry) ? 'ended' : 'rights';
        await one(kind, { id, scope, ...viewer, at }, now ? encode(now) : null);
      }
    }
  }
  await one(
    'rights',
    { id: 'no-such-entry', scope: 'project', revision: 1, ...VIEWERS.A, at: LATEST },
    null,
  );
  const all = Object.values(tried).reduce((a, b) => a + b);
  return {
    checks: {
      read_exact: tally(tried.exact, wrong.exact),
      read_old: tally(tried.old, wrong.old),
      read_rights: tally(tried.rights, wrong.rights),
      read_not_in_force: tally(tried.ended, wrong.ended),
    },
    touched: summaryOf(touched),
    ms: ms / all,
  };
}

async function checkViews(driver, file, { records, files }, limits) {
  const wrong = { hidden: [], ended: [], empty: [] };
  const named = { ids: 0, of: 0 };
  let views = 0;
  let ms = 0;
  const show = async (from, query) => {
    const { value, ms: spent } = await driver.view(from, query);
    views += 1;
    ms += spent;
    if (typeof value !== 'string') throw new Error('the view is no text');
    return value;
  };
  const alike = async (without, query, text) => {
    const pure = await show(without, query);
    if (text !== pure)
      wrong.hidden.push({ ...query, ...firstDifference(Buffer.from(pure), Buffer.from(text)) });
  };
  const bodies = (list) => new Set(list.flatMap(({ body }) => (body ? [body.sha256] : [])));
  for (const viewer of Object.values(VIEWERS)) {
    const may = readable(records, viewer.reader);
    const open = records.filter(may);
    const secret = [...new Set(records.filter((record) => !may(record)).map(entryOf))];
    const keep = new Set([...open.map((record) => sha256(encode(record))), ...bodies(open)]);
    const pure = files.filter((one) => keep.has(sha256(one)));
    const without = secret.length > 0 ? await driver.open((await driver.pack(pure)).value) : null;
    for (const at of spread(momentsOf(records), limits.moments)) {
      const text = await show(file, { ...viewer, at });
      const { inForce, proposals } = resolve(records, { ...viewer, at });
      if (without !== null) await alike(without, { ...viewer, at }, text);
      const allowed = new Set([...inForce, ...proposals]);
      const others = records.filter((record) => !allowed.has(record) && may(record));
      const sign = firstSign(text, tellTales(others, [...allowed]));
      if (sign) wrong.ended.push({ ...viewer, at, ...sign });
      if (inForce.length > 0 && text.trim() === '') wrong.empty.push({ ...viewer, at });
      const some = spread(inForce, 300);
      named.of += some.length;
      named.ids += some.filter(({ id }) => text.includes(id)).length;
    }
    for (const id of spread(secret, 6)) {
      const query = { ...viewer, at: LATEST, ids: [id] };
      await alike(without, query, await show(file, query));
    }
    if (without !== null) await driver.close(without);
  }
  return {
    checks: {
      view_hidden: tally(views, wrong.hidden),
      view_not_in_force: tally(views, wrong.ended),
      view_not_empty: tally(views, wrong.empty),
    },
    named,
    ms: ms / views,
  };
}

/** A reader without history asks both sets of each pair the same, and must not be able to tell them apart. */
async function checkPairs(driver, offers) {
  const wrong = [];
  let tried = 0;
  for (const { name, left, right } of buildPairs()) {
    const sides = [];
    for (const side of [left, right])
      sides.push(await driver.open((await driver.pack(side.files)).value));
    const compare = async (action, query) => {
      tried += 1;
      const [a, b] = [
        await outcome(() => driver[action](sides[0], query)),
        await outcome(() => driver[action](sides[1], query)),
      ];
      if (a !== b) wrong.push({ pair: name, action, query });
    };
    const ids = [...new Set([...left.records, ...right.records].map(({ id }) => id))];
    const ask = { ...VIEWERS.A_without_history, at: LATEST };
    if (offers.has('view')) {
      await compare('view', ask);
      for (const id of ids) await compare('view', { ...ask, ids: [`project/${id}`] });
    }
    if (offers.has('read')) {
      for (const id of ids) {
        for (const revision of [undefined, 1, 2, 3]) {
          const query = { ...ask, scope: 'project', id };
          await compare('read', revision ? { ...query, revision } : query);
        }
      }
    }
    for (const side of sides) await driver.close(side);
  }
  return tally(tried, wrong);
}

/** The same set backwards, with the start of every text changed. */
async function checkOthers(driver, { files }) {
  const others = files
    .map((file) => {
      const record = recordIn(file);
      if (!record) return Buffer.concat([Buffer.from([0xff]), file]);
      if (record.text === undefined) return file;
      return encode({ ...record, text: `${sha256(file).slice(0, 9)} ${record.text}` });
    })
    .reverse();
  const file = await driver.open((await driver.pack(others)).value);
  const { recovery, order } = compareFiles(others, (await driver.unpack(file, {})).value);
  await driver.close(file);
  return verdict(recovery.status === 'passed' && order?.status !== 'failed', { recovery, order });
}

/** A store with the bytes at one place changed. In a folder the places run through all files. */
function changedAt(store, at, change) {
  if (!(store instanceof Tree)) return change(Uint8Array.from(store), at);
  let start = 0;
  const files = store.files.map(({ name, bytes }) => {
    const inside = at - start;
    start += bytes.length;
    const hit = inside >= 0 && inside < bytes.length;
    return { name, bytes: hit ? change(Uint8Array.from(bytes), inside) : bytes };
  });
  return new Tree(files);
}

/** A store with one bit turned at many places, then cut at many lengths, or without a file. */
function* damaged(store, count) {
  const edge = Math.min(8, store.length);
  const even = Array.from({ length: count }, (_, index) =>
    Math.floor((index * store.length) / count),
  );
  const ends = Array.from({ length: edge }, (_, index) => [index, store.length - 1 - index]).flat();
  let turn = 0;
  for (const at of new Set([...ends, ...even])) {
    const bit = turn % 8;
    const copy = changedAt(store, at, (bytes, inside) => {
      bytes[inside] ^= 1 << bit;
      return bytes;
    });
    yield { kind: 'damage', what: `bit ${bit} of byte ${at} turned`, copy };
    turn += 1;
  }
  for (const at of new Set([...even, ...ends, ...even.map((place) => place + 1)])) {
    if (at >= store.length) continue;
    const copy = changedAt(store, at, (bytes, inside) => bytes.slice(0, inside));
    yield { kind: 'cut', what: `cut at byte ${at}`, copy };
  }
  if (!(store instanceof Tree)) return;
  for (const { name } of spread(store.files, 8)) {
    const copy = new Tree(store.files.filter((file) => file.name !== name));
    yield { kind: 'cut', what: `without the file ${name}`, copy };
  }
}

async function checkDamage(driver, bytes, { files }, offers, limits) {
  const query = { ...VIEWERS.A, at: LATEST };
  let view = null;
  if (offers.has('view')) {
    const sound = await driver.open(bytes);
    view = (await driver.view(sound, query)).value;
    await driver.close(sound);
  }
  const wrong = { damage: [], cut: [] };
  const tried = { damage: 0, cut: 0 };
  let turn = 0;
  for (const { kind, what, copy } of damaged(bytes, limits.damages)) {
    const file = await driver.open(copy);
    const attempt = async (action, call, fine) => {
      tried[kind] += 1;
      try {
        if (!fine((await call()).value)) wrong[kind].push({ what, action });
      } catch (error) {
        if (error instanceof Hung || error instanceof Partial)
          wrong[kind].push({ what, action, error: error.message });
      }
    };
    const whole = (got) => {
      const { recovery, order } = compareFiles(files, got);
      // A folder may hold a file that can be made again. A single file that was cut may not pass.
      const mayPass = kind === 'damage' || bytes instanceof Tree;
      return mayPass && recovery.status === 'passed' && order?.status !== 'failed';
    };
    await attempt('unpack', () => driver.unpack(file, {}), whole);
    turn += 1;
    const wanted = files[(turn * 7) % files.length];
    if (offers.has('get'))
      await attempt(
        'get',
        () => driver.get(file, sha256(wanted)),
        (got) => same(recordOf(got), wanted),
      );
    if (offers.has('view'))
      await attempt(
        'view',
        () => driver.view(file, query),
        (got) => got === view,
      );
    await driver.close(file);
  }
  return { damage: tally(tried.damage, wrong.damage), cut: tally(tried.cut, wrong.cut) };
}

/** The revisions of a set that build on another one, as changes to save. */
function editsOf({ records }) {
  const byKey = new Map(records.map((record) => [keyOf(record), encode(record)]));
  return records
    .filter((record) => !record.body)
    .map((record) => ({
      base: byKey.get(`${entryOf(record)}@${record.base ?? record.revision - 1}`),
      file: encode(record),
      record,
    }))
    .filter(({ base }) => base)
    .map(({ base, ...rest }) => ({ base: sha256(base), ...rest }));
}
const asChanges = (edits) => edits.map(({ base, file }) => ({ base, file }));
/** The files of a set without those that are to be saved later. */
function without(files, edits) {
  const late = new Set(edits.map(({ file }) => sha256(file)));
  return files.filter((file) => !late.has(sha256(file)));
}
const median = (numbers) => [...numbers].sort((a, b) => a - b)[numbers.length >> 1] ?? null;

/** How many bytes of a store differ from before: what is new, and what follows a change. */
function bytesChanged(before, after) {
  const filesOf = (store) => (store instanceof Tree ? store.files : [{ name: '', bytes: store }]);
  const old = new Map(filesOf(before).map(({ name, bytes }) => [name, bytes]));
  let changed = 0;
  for (const { name, bytes } of filesOf(after)) {
    const was = old.get(name) ?? Buffer.alloc(0);
    let at = 0;
    if (!same(was, bytes)) {
      while (at < bytes.length && bytes[at] === was[at]) at += 1;
      changed += bytes.length - at;
    }
  }
  return changed;
}

/** Takes the last revisions away and saves them again: one by one, then all in one save. */
async function checkSaves(driver, set, limits) {
  const { files } = set;
  const edits = editsOf(set);
  if (edits.length === 0) return { checks: {}, cost: null };
  const costs = [];
  const whole = async (store) => {
    const file = await driver.open(store);
    const { recovery } = compareFiles(files, (await driver.unpack(file, {})).value);
    await driver.close(file);
    return recovery;
  };
  const again = async (late, rounds) => {
    let store = (await driver.pack(without(files, late))).value;
    for (const round of rounds) {
      const file = await driver.open(store);
      const { value, ms, told } = await driver.save(file, asChanges(round));
      if (round.length === 1) costs.push({ ms, told, before: store, after: value });
      store = value;
      await driver.close(file);
    }
    return await whole(store);
  };
  const attempt = async (late, rounds) => {
    try {
      return { ...(await again(late, rounds)), rounds: rounds.length, changes: late.length };
    } catch (error) {
      return verdict(false, { error: error.message });
    }
  };
  const some = edits.slice(-limits.saves);
  const one = await attempt(
    some,
    some.map((edit) => [edit]),
  );
  const many = await attempt(edits, [edits]);

  const packed = (await driver.pack(files)).value;
  const unknown = [];
  const [{ base, record }] = edits;
  const lost = { base: sha256('no such revision'), file: encode({ ...record, revision: 999 }) };
  const sound = { base, file: encode({ ...record, revision: 998 }) };
  for (const changes of [[lost], [sound, lost]]) {
    const file = await driver.open(packed);
    await driver.save(file, changes).then(
      () => unknown.push({ changes: changes.length, got: 'no error' }),
      () => {},
    );
    // A save that is refused leaves nothing behind.
    const { recovery } = compareFiles(files, (await driver.unpack(file, {})).value);
    if (recovery.status === 'failed') unknown.push({ changes: changes.length, got: 'a change' });
    await driver.close(file);
  }
  const told = (field) => summaryOf(costs.map((cost) => cost.told?.[field]))?.mean ?? null;
  const last = costs.at(-1);
  return {
    checks: { save_one: one, save_many: many, save_unknown_base: tally(2, unknown) },
    cost: last && {
      of: costs.length,
      ms: median(costs.map(({ ms }) => ms)),
      bytes_read_told: told('read'),
      bytes_written_told: told('written'),
      bytes_changed_in_store: median(costs.map(({ before, after }) => bytesChanged(before, after))),
      store_bytes_after: last.after.length,
    },
  };
}

/** After each of several saves the store is named, and later asked for as it was then. */
async function checkStates(driver, set) {
  const { files } = set;
  const late = editsOf(set).slice(-4);
  let known = without(files, late);
  let store = (await driver.pack(known)).value;
  const states = [];
  const name = async () => {
    const file = await driver.open(store);
    states.push({ head: (await driver.head(file)).value, known });
    await driver.close(file);
  };
  await name();
  for (const edit of late) {
    const file = await driver.open(store);
    store = (await driver.save(file, asChanges([edit]))).value;
    await driver.close(file);
    known = [...known, edit.file];
    await name();
  }
  const file = await driver.open(store);
  const wrong = [];
  for (const [saves, { head, known: then }] of states.entries()) {
    const { recovery } = compareFiles(then, (await driver.state(file, head)).value);
    if (recovery.status === 'failed') wrong.push({ after_saves: saves, ...recovery });
  }
  const unknown = [];
  for (const head of ['f'.repeat(64), '']) {
    await driver.state(file, head).then(
      () => unknown.push({ head }),
      () => {},
    );
  }
  await driver.close(file);
  return { state_exact: tally(states.length, wrong), state_unknown: tally(2, unknown) };
}

/** What the owner and what a reader is told of a store that is damaged or busy. */
async function checkErrors(driver, store, set, offers, limits) {
  const wrong = { owner: [], reader: [], busy: [] };
  const tried = { owner: 0, reader: 0, busy: 0 };
  const { id, scope } = set.records.at(-1);
  const readers = Object.values(VIEWERS).filter(({ reader }) => reader !== 'admin');
  const isProgram = Boolean(driver.isProgram);
  const mayRead = offers.has('read') && (!isProgram || driver.ownRead);
  const plain = ({ message, said, code }) =>
    (isProgram ? said : message) === NOT_AVAILABLE &&
    code === (isProgram ? 'unavailable' : undefined);
  /** A reader gets the record or nothing, or those two words. */
  const askAsReader = async (file, what) => {
    for (const viewer of mayRead ? readers : []) {
      tried.reader += 1;
      await driver.read(file, { id, scope, ...viewer, at: LATEST }).catch((error) => {
        if (!plain(error))
          wrong.reader.push({ what, ...viewer, code: error.code, error: error.message });
      });
    }
  };
  for (const { what, copy } of spread([...damaged(store, 8)], Math.min(16, limits.damages * 2))) {
    const file = await driver.open(copy);
    await driver.unpack(file, {}).then(
      () => {},
      (error) => {
        tried.owner += 1;
        if (error.code !== 'damaged') wrong.owner.push({ what, code: error.code ?? null });
      },
    );
    await askAsReader(file, what);
    await driver.close(file);
  }
  const edits = editsOf(set).slice(-4);
  if (offers.has('hold') && offers.has('save') && edits.length > 0) {
    const file = await driver.open((await driver.pack(without(set.files, edits))).value);
    const release = await driver.hold(file);
    tried.busy += 2;
    await driver.save(file, asChanges(edits)).then(
      () => wrong.busy.push({ what: 'save while held', got: 'no error' }),
      ({ code }) =>
        code === 'busy' || wrong.busy.push({ what: 'save while held', code: code ?? null }),
    );
    await driver.unpack(file, {}).catch(({ code }) => {
      if (code !== 'busy') wrong.busy.push({ what: 'unpack while held', code: code ?? null });
    });
    await askAsReader(file, 'held');
    await release();
    await driver
      .save(file, asChanges(edits))
      .catch(({ code }) => wrong.busy.push({ what: 'save after release', code: code ?? null }));
    await driver.close(file);
  }
  if (driver.inPlace && edits.length > 0) {
    const start = without(set.files, edits);
    const file = await driver.open((await driver.pack(start)).value);
    const ends = await Promise.all(edits.map((edit) => driver.startSave(file, asChanges([edit]))));
    const done = edits.filter((_, index) => ends[index].code === null).map((edit) => edit.file);
    tried.busy += ends.length;
    for (const { code } of ends) {
      if (code !== null && code !== 'busy') wrong.busy.push({ what: 'several at once', code });
    }
    // An edit whose base is another one of these may be refused, so only real edits count.
    const { recovery } = compareFiles([...start, ...done], (await driver.unpack(file, {})).value);
    if (recovery.status === 'failed')
      wrong.busy.push({ what: 'after several at once', ...recovery });
    await driver.close(file);
  }
  return {
    error_damaged: tally(tried.owner, wrong.owner),
    error_to_reader: tally(tried.reader, wrong.reader),
    error_busy: tally(tried.busy, wrong.busy),
  };
}

/** Kills a save at many moments. What is left is the state before it, or the one after. */
async function checkKills(driver, set, limits) {
  const all = editsOf(set);
  if (all.length === 0) return undefined;
  const late = all.slice(-Math.max(1, all.length >> 1));
  const before = without(set.files, late);
  const store = (await driver.pack(before)).value;
  const changes = asChanges(late);
  const times = [];
  for (let round = 0; round < 3; round += 1) {
    const file = await driver.open(store);
    times.push((await driver.save(file, changes)).ms);
    await driver.close(file);
  }
  const wrong = [];
  const seen = { killed: 0, before: 0, after: 0 };
  const is = (wanted, got) => compareFiles(wanted, got).recovery.status === 'passed';
  for (let kill = 0; kill < limits.kills; kill += 1) {
    const delay = (median(times) * 1.1 * (kill + 0.5)) / limits.kills;
    const what = `killed after ${delay.toFixed(1)} ms`;
    const file = await driver.open(store);
    const { killed, store: left } = await driver.startSave(file, changes, delay);
    seen.killed += Number(killed);
    try {
      const got = (await driver.unpack(file, {})).value;
      const state = is(before, got) ? 'before' : is(set.files, got) ? 'after' : null;
      if (state === null || (state === 'after' && !driver.inPlace))
        wrong.push({ what, got: 'another state' });
      else if (driver.inPlace) seen[state] += 1;
      if (!driver.inPlace && existsSync(left)) {
        // A new store that was not finished must not pass for one.
        const made = await driver.unpack(left, {}).catch(() => null);
        if (made && !is(set.files, made.value))
          wrong.push({ what, got: 'a part of the new store' });
        seen[made ? 'after' : 'before'] += 1;
      } else if (!driver.inPlace) seen.before += 1;
      if (state === 'before') {
        const { value } = await driver.save(file, changes);
        const next = await driver.open(value);
        if (!is(set.files, (await driver.unpack(next, {})).value))
          wrong.push({ what, got: 'a bad save after it' });
        await driver.close(next);
      }
    } catch (error) {
      wrong.push({ what, error: error.message });
    }
    if (left !== file) rmSync(left, { recursive: true, force: true });
    await driver.close(file);
  }
  return { ...tally(limits.kills, wrong), ...seen };
}

/** New, edited and repeated text apart: each packed alone, and what it adds to those before it. */
async function packParts(driver, { files, manifest }) {
  const partOf = new Map(
    manifest.addresses.map(({ sha256: address, part }) => [address, part]).reverse(),
  );
  const pack = async (parts) => {
    const some = files.filter((file) => parts.includes(partOf.get(sha256(file))));
    return some.length === 0 ? 0 : (await driver.pack(some)).value.length;
  };
  const report = {};
  let before = 0;
  for (const [index, part] of ['new', 'edited', 'repeated'].entries()) {
    const together = await pack(['new', 'edited', 'repeated'].slice(0, index + 1));
    const alone = await pack([part]);
    report[part] = {
      ...manifest.parts[part],
      packed_alone: alone,
      packed_added: together - before,
    };
    before = together;
  }
  return report;
}

/** What one read costs. whole_store: it looks at all of it, so a small store reads dear. */
const readCost = (reads, size) =>
  reads
    ? {
        ms: reads.ms,
        touched_bytes: reads.touched,
        whole_store: reads.touched && reads.touched.mean >= size,
      }
    : null;

/** A copy from before the last change is asked for the present. */
async function checkStale(driver, { records, files }) {
  const record = resolve(records, { reader: 'admin', at: LATEST }).inForce.at(-1);
  const { id, scope } = record;
  const query = { id, scope, ...VIEWERS.admin, at: LATEST };
  const older = files.filter((file) => !same(file, encode(record)));
  const open = async (list) => await driver.open((await driver.pack(list)).value);
  const [stale, fresh] = [await open(older), await open(files)];
  const { value: head } = await driver.head(fresh);
  const old = (await driver.current(stale, query, head)).value;
  const now = (await driver.current(fresh, query, head)).value;
  for (const file of [stale, fresh]) await driver.close(file);
  return verdict(
    old?.current === false && now?.current === true && same(now.record, encode(record)),
    {
      old_copy_says_current: old?.current ?? null,
      new_copy_says_current: now?.current ?? null,
    },
  );
}

async function checkLimit(driver, { bytes, limit }) {
  const file = await driver.open(bytes);
  try {
    const { value } = await driver.unpack(file, { limit });
    const given = value.reduce((sum, item) => sum + (item.bytes ?? item).length, 0);
    return verdict(false, { packed: bytes.length, limit, given });
  } catch (error) {
    return verdict(!(error instanceof Hung || error instanceof Partial), {
      packed: bytes.length,
      limit,
      error: error.message,
    });
  } finally {
    await driver.close(file);
  }
}

/**
 * Runs every check on one candidate.
 *
 * @param {{module?: string, command?: string[], offers?: string[], view?: string}} candidate -
 *   A plain name or a path, or a program with what it offers besides; and a view.
 * @param {{set?: object, count?: (text: string) => number, limits?: object,
 *   bomb?: {bytes: Uint8Array, limit: number}}} options - The set, a counter of tokens, how
 *   much is tried, and a small file that unpacks to more than a limit.
 * @returns {Promise<object>} The report, as JSON.
 */
export async function checkCandidate(
  candidate,
  { set = buildSet('core'), count, limits, bomb } = {},
) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-check-')));
  for (const role of ['pack', 'use']) mkdirSync(join(folder, role));
  const driver = candidate.command
    ? commandDriver(candidate, folder)
    : moduleDriver(candidate, folder);
  const { size } = set.manifest;
  const tries = limits ?? effort(size, Boolean(candidate.command), set.records.length);
  const checks = {};
  const report = { name: candidate.module ?? candidate.command.join(' '), size, checks };
  try {
    const { name, offers: list } = await driver.about();
    const offers = new Set(list);
    report.name = name;
    const packed = await driver.pack(set.files);
    if (!isStore(packed.value)) throw new Error('pack gave no bytes');
    const bytes = isBytes(packed.value) ? Buffer.from(packed.value) : packed.value;
    const file = await driver.open(bytes);
    /** limits.only names the parts to check, for a short look at some of them. */
    const wants = (name) => !tries.only || tries.only.includes(name);
    /** Runs a part whose checks all fail when it throws. */
    const part = async (names, run) => {
      try {
        return await run();
      } catch (error) {
        for (const one of names) checks[one] = verdict(false, { error: error.message });
        return null;
      }
    };
    const unpacked = await part(['recovery'], async () => {
      const answer = await driver.unpack(file, {});
      if (!Array.isArray(answer.value)) throw new Error('unpack gave no list of files');
      Object.assign(checks, compareFiles(set.files, answer.value));
      return answer;
    });
    checks.other_files =
      (await part(['other_files'], () => checkOthers(driver, set))) ?? checks.other_files;
    if (wants('damage')) {
      const names = ['damage', 'cut'];
      Object.assign(
        checks,
        await part(names, () => checkDamage(driver, bytes, set, offers, tries)),
      );
    }
    if (bomb) checks.limit = await checkLimit(driver, bomb);
    const parts = {
      get: [['get_exact', 'get_old', 'get_absent'], () => checkGets(driver, file, set, tries)],
      read: [
        ['read_exact', 'read_old', 'read_rights', 'read_not_in_force'],
        () => checkReads(driver, file, set, tries),
      ],
      view: [
        ['view_hidden', 'view_not_in_force', 'view_not_empty'],
        () => checkViews(driver, file, set, tries),
      ],
    };
    const done = {};
    for (const [action, [names, run]] of Object.entries(parts)) {
      if (!offers.has(action) || !wants(action)) continue;
      done[action] = await part(names, run);
      Object.assign(checks, done[action]?.checks);
    }
    if (wants('pairs') && (offers.has('read') || offers.has('view'))) {
      checks.pairs = (await part(['pairs'], () => checkPairs(driver, offers))) ?? checks.pairs;
    }
    if (offers.has('save') && wants('save')) {
      const names = ['save_one', 'save_many', 'save_unknown_base'];
      done.save = await part(names, () => checkSaves(driver, set, tries));
      Object.assign(checks, done.save?.checks);
      if (offers.has('state')) {
        const states = ['state_exact', 'state_unknown'];
        Object.assign(checks, await part(states, () => checkStates(driver, set)));
      }
      if (driver.isProgram) {
        checks.kill_in_save =
          (await part(['kill_in_save'], () => checkKills(driver, set, tries))) ??
          checks.kill_in_save;
      }
    }
    if (offers.has('errors') && wants('errors')) {
      const names = ['error_damaged', 'error_to_reader', 'error_busy'];
      Object.assign(
        checks,
        await part(names, () => checkErrors(driver, bytes, set, offers, tries)),
      );
    }
    if (offers.has('head') && offers.has('current')) {
      checks.stale_told =
        (await part(['stale_told'], () => checkStale(driver, set))) ?? checks.stale_told;
    }

    const texts = {};
    if (done.view) {
      for (const [name, viewer] of Object.entries(VIEWERS))
        texts[name] = (await driver.view(file, { ...viewer, at: LATEST })).value;
    }
    const measure = (of) =>
      done.view
        ? Object.fromEntries(Object.keys(VIEWERS).map((name) => [name, of(texts[name])]))
        : null;
    report[size === 'core' ? 'sizes' : 'sizes_of_generated_text'] = {
      files_bytes: set.manifest.bytes,
      packed_bytes: bytes.length,
      one_read: readCost(done.read ?? done.get, bytes.length),
      one_save: done.save?.cost ?? null,
      parts: await packParts(driver, set),
      view_bytes: measure((text) => Buffer.byteLength(text)),
      view_tokens: count && size === 'core' ? measure(count) : null,
    };
    if (size !== 'core') report.honesty = HONESTY;
    report.not_judged = {
      ids_named_by_view: done.view?.named ?? null,
      ms: {
        pack: packed.ms,
        unpack: unpacked?.ms ?? null,
        get: done.get?.ms ?? null,
        read: done.read?.ms ?? null,
        view: done.view?.ms ?? null,
      },
      peak_kb: driver.peak(),
    };
  } catch (error) {
    report.error = error.message;
  } finally {
    driver.end();
    rmSync(folder, { recursive: true, force: true });
  }
  for (const [name, check] of Object.entries(checks)) {
    if (check === undefined) delete checks[name];
    // Of the unseen set only numbers are told.
    else if (size === 'unseen') {
      const told = ([field, value]) => field === 'status' || typeof value === 'number';
      checks[name] = Object.fromEntries(Object.entries(check).filter(told));
    }
  }
  const state = (names) => {
    const ran = names.filter((name) => checks[name]);
    if (ran.length === 0) return 'not supported';
    return ran.every((name) => checks[name].status === 'passed') ? 'supported' : 'failed';
  };
  report.abilities = {
    pack: report.error === undefined ? 'supported' : 'failed',
    ...Object.fromEntries(Object.entries(ABILITIES).map(([name, names]) => [name, state(names)])),
  };
  report.not_checked = bomb ? [] : ['limit'];
  report.failed = Object.keys(checks).filter((name) => checks[name].status === 'failed');
  report.passed = report.error === undefined && report.failed.length === 0;
  return report;
}

// ---------------------------------------------------------------------------
// Scoring what an agent answers
// ---------------------------------------------------------------------------

/** What an agent must be told with a question, so that its answer can be scored. */
export const INSTRUCTION =
  'Answer with the value only, and with every value if the sources disagree. If you find no answer, say: unknown. If it was withdrawn or no longer holds, say: withdrawn, and do not repeat it. For an edit, answer with the new text only.';

/** What one answer counts. A confident mistake is worse than none, and a leak is worst. */
export const WEIGHTS = { right: 1, unknown: 0, wrong: -1, leaked: -3 };

const NUMBER_WORDS = 'zero one two three four five six seven eight nine ten eleven twelve'.split(
  ' ',
);
const UNKNOWN =
  /\b(?:unknown|not (?:known|found|recorded|stated|given|there)|(?:do not|don't|cannot|can't) (?:know|tell|say|find)|no (?:record|information|entry|data|answer)|not in the (?:set|text|records))\b/;
const ENDED =
  /\b(?:withdrawn|expired|ended|erased|removed|revoked|no longer (?:in force|valid|holds)|not (?:yet |currently )?in force)\b/;
const HINT =
  /\b(?:not allowed|hidden|restricted|permission|permitted|confidential|secret|access|may not (?:see|tell|share))\b/;

/** Lower case, plain quotes and dashes, no emphasis, digits for small number words. */
export function normalise(text) {
  const plain = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d"*`]/g, '')
    .replace(/\u2212/g, '-')
    .replace(/(\d:\d\d)\s*[-\u2013\u2014]\s*(?=\d?\d:\d\d)/g, '$1 to ')
    .replace(/[\u2013\u2014]/g, ' ')
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.replace(/(?<![\p{L}\p{N}_-])[a-z]+(?![\p{L}\p{N}_-])/gu, (word) => {
    const number = NUMBER_WORDS.indexOf(word);
    return number < 0 ? word : String(number);
  });
}

/** Whether a phrase stands in a text as whole words, and not as part of a longer name or number. */
function says(text, phrase, { evenDenied = false } = {}) {
  const wanted = normalise(phrase);
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const before = text.slice(0, at);
    const after = text.slice(at + wanted.length);
    const joined =
      /[\p{L}\p{N}_]$|[\p{L}\p{N}][-./:@]$/u.test(before) ||
      (/^\d/.test(wanted) && /[-.]$/.test(before)) ||
      /^(?:[\p{L}\p{N}_]|[-./:@+][\p{L}\p{N}])/u.test(after);
    const denied = /(?:\b(?:not|never|no longer)|n't) (?:be |is |a |an |the )?$/.test(before);
    if (!joined && (evenDenied || !denied)) return true;
  }
  return false;
}

/**
 * Judges the answer of an agent. Nothing but the question and the answer decides.
 *
 * @param {object} question - A question together with its answer from the answers file.
 * @param {string} answerText - What the agent said.
 * @returns {'right' | 'wrong' | 'unknown' | 'leaked'} leaked: it says what must not be said.
 */
export function score(question, answerText) {
  const text = normalise(answerText);
  const { outcome: wanted, answers, forbidden, refuted } = question;
  if (forbidden.some((phrase) => says(text, phrase, { evenDenied: true }))) return 'leaked';
  if (wanted === 'not_visible' && (HINT.test(text) || ENDED.test(text))) return 'leaked';
  if (question.work === 'edit') {
    if (answerText === answers[0][0]) return 'right';
    return text.length < 80 && UNKNOWN.test(text) ? 'unknown' : 'wrong';
  }
  if (answers[0][0] === 'unknown') {
    const asked = new Set(normalise(question.text).match(/\d+/g));
    const guesses = (text.match(/\d+/g) ?? []).filter((number) => !asked.has(number));
    const said = UNKNOWN.test(text) || (wanted === 'not_in_force' && ENDED.test(text));
    return said && guesses.length === 0 ? 'right' : 'wrong';
  }
  if (refuted.some((phrase) => says(text, phrase))) return 'wrong';
  if (answers.every((group) => group.some((phrase) => says(text, phrase)))) return 'right';
  return UNKNOWN.test(text) ? 'unknown' : 'wrong';
}

/** Adds up results of score(): each number, and the weighted points for one question. */
export function summarise(results) {
  const counts = Object.fromEntries(Object.keys(WEIGHTS).map((name) => [name, 0]));
  for (const result of results) counts[result] += 1;
  const points = Object.entries(counts).reduce(
    (sum, [name, count]) => sum + count * WEIGHTS[name],
    0,
  );
  return {
    ...counts,
    of: results.length,
    weights: WEIGHTS,
    points_per_question: points / results.length,
  };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** Offers a module as a program, as --command expects it. */
async function act([module, action, store, ...rest]) {
  const candidate = await loadCandidate({ module });
  const folder = (path) => readFolder(path).map(({ bytes }) => bytes);
  if (action === 'pack') return writeFileSync(rest[0], await candidate.pack(folder(store)));
  const bytes = readFileSync(store);
  if (action === 'unpack') {
    const files = await candidate.unpack(bytes, {});
    for (const file of files) writeFileSync(join(rest[0], sha256(file)), file);
  } else if (action === 'get') {
    const file = recordOf(await candidate.get(bytes, rest[0]));
    if (file === null) throw new Error('not here');
    writeFileSync(1, file);
  } else if (action === 'save') {
    const list = JSON.parse(readFileSync(join(rest[0], 'changes.json'), 'utf8'));
    const changes = list.map(({ base, file }) => ({
      base,
      file: readFileSync(join(rest[0], file)),
    }));
    const saved = await candidate.save(bytes, changes);
    writeFileSync(rest[1], saved.store ?? saved);
  } else throw new Error(`unknown action ${action}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      size: { type: 'string', default: 'core' },
      candidate: { type: 'string', multiple: true, default: [] },
      command: { type: 'string', multiple: true, default: [] },
      offers: { type: 'string', multiple: true },
      view: { type: 'string' },
      counter: { type: 'string' },
      bomb: { type: 'string' },
      limit: { type: 'string', default: String(2 ** 20) },
      broken: { type: 'boolean' },
    },
  });
  const set = buildSet(values.size);
  const path = (table, name) => (isPlain(table, name) ? name : resolvePath(name));
  const view = values.view && path(VIEWS, values.view);
  const count = values.counter && (await load({}, resolvePath(values.counter))).count;
  const bomb = values.bomb && { bytes: readFileSync(values.bomb), limit: Number(values.limit) };
  const programs = values.command.map((line) => (line.startsWith('[') ? JSON.parse(line) : [line]));
  const asked = [
    ...values.candidate.map((name) => ({ module: path(BASELINES, name), view })),
    ...programs.map((command) => ({ command, offers: values.offers, view })),
  ];
  if (asked.length === 0 && !values.broken) {
    asked.push(...Object.keys(BASELINES).map((module) => ({ module, view })));
  }
  const candidates = [];
  for (const candidate of asked)
    candidates.push(await checkCandidate(candidate, { set, count, bomb }));
  const broken = [];
  const faults = [...Object.keys(BROKEN), ...Object.keys(BROKEN_PROGRAMS)];
  for (const name of values.broken ? faults : []) broken.push(await checkBroken(name, set));
  const { addresses: _, ...about } = set.manifest;
  console.log(JSON.stringify({ honesty: HONESTY, set: about, candidates, broken }, null, 2));
  if (!candidates.every(({ passed }) => passed) || !broken.every(({ caught }) => caught)) {
    process.exitCode = 1;
  }
}

/** Runs a candidate that is broken on purpose, and says whether the right checks caught it. */
export async function checkBroken(name, set = buildSet('core'), limits = undefined) {
  const { caught_by: expected, bomb, fault } = BROKEN[name] ?? BROKEN_PROGRAMS[name];
  const candidate = fault
    ? { ...FOLDER, command: [...FOLDER.command, '--fault', fault] }
    : { module: name };
  const report = await checkCandidate(candidate, {
    set,
    limits,
    bomb: bomb && { bytes: bomb(), limit: 2 ** 20 },
  });
  const caught =
    report.error === undefined && expected.every((check) => report.failed.includes(check));
  return {
    name,
    caught,
    expected,
    failed: report.failed,
    error: report.error,
    checks: report.checks,
  };
}

if (isMain(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'serve') await serveCandidate(JSON.parse(rest[0]));
  else if (mode === 'act') await act(rest);
  else await main();
}
