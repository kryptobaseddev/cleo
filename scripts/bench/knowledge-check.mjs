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
 *   read(bytes, {scope, id, revision?, reader, history, at, denied?})
 *                                       -> file or null, or {record, touched}
 *                                       touched: how many packed bytes it looked at; get may
 *                                       tell it in the same way.
 *                                       Without revision: the one in force. null for what
 *                                       the reader may not know, just as for what is not there
 *   view(bytes, {reader, history, at, ids?, aliases?, denied?}) -> text
 *                                       what an agent gets: all that is in force for this
 *                                       reader, open proposals marked. ids: what was chosen,
 *                                       "scope/id" or a second name; aliases: {second name:
 *                                       "scope/id"}; denied: entries whose right was taken
 *                                       away after the choice, to be treated as never there
 *   save(bytes, changes) -> bytes       one save. changes: [{base, file}], base the address
 *                                       of the revision before, or null. An unknown base is
 *                                       an error. May give {store, read, written}: the bytes
 *                                       it read and wrote
 *   back(text, query) -> entries        the way back from a view, see below
 *   recover(text, get) -> entries       the same with the help of the store, see below
 *   head(bytes) -> string               names the state of a store
 *   state(bytes, head) -> files         the whole store as it was when head named it
 *   errors = true                       says that errors are told apart, see below
 *   current(bytes, query, head) -> {record, current}
 *                                       read, and whether this store is the one head names
 * LINKS. read for a reader and view show a link only when its target is in all that this reader
 * may see at this moment (with history also what is no longer in force), before ids choose from
 * it. A link to what is missing, hidden, denied, erased or not yet begun is absent, and nothing
 * tells so. So read may differ from the stored file, for admin too: read_exact, read_old and
 * read_at_time compare with the record without those links, in canonical bytes. unpack and get
 * give the stored bytes. All types of links are treated alike, supersedes too. The base of a
 * proposal names a revision of the same entry, which is in force when the proposal is shown; the
 * source of a proof is never an entry here; a second name stands only in a query. Free text
 * stays as its author wrote it.
 *
 * history is the right to see what is no longer in force. It is apart from what the reader may
 * see now. Without it a record comes without its revision and its change, which would tell that
 * there was something before: it is named by scope/id. To ask for a revision then gives null.
 *
 * touched is for whoever measures. A host must not give it to a reader: how many bytes were
 * looked at can tell of a record that is hidden.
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
 * back(text, query), recover(text, get) and read(files, query). It is fed with what the store unpacks.
 *
 * HOW A VIEW IS JUDGED. No rule reads the text. back gets the text and the query, in a new
 * process for each text, and never the files. It returns the entries that the text shows, as
 * records, and they are compared field by field with what this reader may see at this moment:
 * scope, id, revision, kind, change, moments, author, title, the exact text, links with their
 * types, proofs, size of raw content, and whether it is a proposal. So the view is
 *   lossless     back gives all of it, and nothing else
 *   partial      the module exports leaves_out, a text that says what it leaves out; then the
 *                share of the values is told. What it does show must be right
 *   not proven   there is no back
 *   failed       something is missing without being named, or is wrong
 * This is asked on the set and on its twin, which has other letters. back can read the code of its
 * module and of this folder, except knowledge-make.mjs, which makes records from seeds, and no
 * other file, and it can write nothing. A module that carries a generator of its own can still
 * cheat on made sets: read its source. The share of whole texts
 * that a view leaves out stands apart from the share of values, where one text counts no more
 * than one date. Marks that say the opposite of what back makes of them are found by no program:
 * the report prints three entries beside their records, for a person to compare. They are drawn
 * at random, and so are the choices of 3, 5, 10 and 20 entries; the seed is printed.
 * EXACT WITH THE STORE is a class of its own, beside these. recover(text, get) gives every entry
 * of the text whole, byte for byte, in a new process. get(ref) reads "scope/id" or
 * "scope/id@revision" through the checker, for the same reader, moment and history, and gives
 * what this reader may see, or null. recover must refuse, with an error, when a shown entry has
 * changed since, when the text was changed, and when an entry may no longer be seen. Number and
 * bytes of its reads are reported. A name of a state in the text must not depend on what is
 * hidden: view_hidden finds that.
 * What a text says besides the values (legend, headings, sentences) is printed in full as
 * fixed_words, collected on the core and on 1000. A person reads and approves it with --approve;
 * advice on how to answer does not belong there, and no program can judge that. Whether anybody
 * understands a view is for knowledge-ask.mjs to find out.
 *
 * Packing runs in one process and the rest in another, each in an empty folder of its own, so
 * that nothing kept in memory or beside the file can carry the records. A store that hides them
 * elsewhere on the disk is not found out; read its source.
 *
 * Each ability is supported, failed or not supported. What is missing never counts as
 * failed and never as passed. Abilities and their checks:
 *   pack          size_honest (random content needs at least its own size in the content of the
 *                 store, not in names or elsewhere)
 *   unpack        recovery (every file byte for byte), order (modules), other_files (changed
 *                 texts in reverse order, which no candidate can know), stores_apart (two
 *                 stores in one process never answer for each other), damage (a turned bit,
 *                 in names too: an error or the exact original, from unpack, get, read and
 *                 view), cut (an error, never a part), limit
 *   read_one      get_exact, get_absent, read_exact, fresh_process (get, read and view as
 *                 the first call of a new process)
 *   old_revision  get_old, read_old, read_at_time (a revision is there from its moment on)
 *   view          view_back (see above). shows_old_revisions tells whether it shows a revision
 *                 that ids name and that is not in force
 *   recover       recover_exact, recover_refused (see above)
 *   save          save_one (edits one after the other), save_new (new entries, without a
 *                 base), save_many (one save with very many changes), save_then_read (get, read
 *                 and view after a save, in the same process and in a new one),
 *                 save_unknown_base. After a save the files stand in their old order, and then
 *                 the new ones in the order of the changes, none twice
 *   rights        read_rights, view_hidden (the same text as if the hidden records, and all
 *                 links to them, had never been there), view_no_past (without history the same
 *                 as if there had never been a past), view_revoked (the same as if an entry had
 *                 never been there, when it was chosen, by name or second name, and then
 *                 denied), pairs (the same from sets that differ in their past)
 *   withdrawal    read_not_in_force
 *   stale         stale_told
 *   past_state    state_exact (the whole store after each of several saves), state_unknown
 *   errors        error_damaged, error_to_reader, error_busy (while it is held, and when
 *                 several save at once: each is done or told that it is busy)
 *   crash         kill_in_save (programs only: killed at many moments of a save, the store is
 *                 as before or as after, and can be saved to again)
 *
 * state is "passed" when every ability is supported or not offered, and the candidate is built in.
 * Any other then gets "source not read": no check finds all that a module can know or hide.
 * --approve-source with the digest in source and the name of who read the code makes it "passed".
 * Otherwise it is "not passed". passed is true only for "passed".
 *
 * The digest covers a module and what it imports by a relative path, not its packages. So an
 * approval is refused when code could come from elsewhere or change later: an absolute or computed
 * import, and what reads files, starts programs or calls others at run time. source.not_approvable
 * names the first such line. A program (--command) reads files by its nature and cannot be
 * approved. This is a hint for honest people and no proof against a cheat, who can hide all that.
 *
 * checker is a digest of this checker and of the core. knowledge-ask.mjs takes no report of
 * another checker.
 *
 * LIMITS. On the core every file and entry is looked at; larger sets are sampled in gets, reads
 * and moments, but every text that is looked at is compared as a whole. Packed sizes are
 * those of the twin, made from a seed that is drawn at run time and printed, because a store
 * may know the core; the size of the core stands beside it. A lossless view may still mislead
 * by its fixed words.
 *
 * Reported and never judged: bytes, tokens (only with --counter, a module exporting
 * count(text); otherwise null, never an estimate), touched bytes and time of one read and of
 * one save, peak memory. They stand beside the sizes, because a small store that is unpacked
 * as a whole for one read is not cheap to use. Names of files and folders count as bytes of
 * the store. An erased record has no content here that could leak.
 *
 * The sizes are also given for new, edited and repeated text apart. Of the unseen set nothing
 * but numbers is told: no error text, no name, no output.
 *
 * Generated sizes are made by rules. Use them for correctness, time and memory, never for a
 * compression ratio or a token saving: generated text does not compress like real text.
 * Tokens stay null there.
 *
 * Usage: node scripts/bench/knowledge-check.mjs [--size core|1000|3000|10000|30000|edges|practice|unseen]...
 *              default: core and 1000, because some faults begin with the size
 *   [--candidate jsonl|markdown|zstd|journal|<module>]... [--command <program>|'["program","arg"]']...
 *   [--offers <name>]... [--view lines|prose|codes|grouped|brief|<module>] [--counter <module>]
 *   [--approve <sha256 of the fixed words>:<who read them>]
 *   [--approve-source <sha256 of the source>:<who read it>]...
 *   [--bomb <file> --limit <bytes>]   a small packed file, made by the owner of the candidate,
 *              that unpacks to more than limit; a program must know its limit by itself
 *   --unseen   needed for --size unseen, which is for the last test only
 *   --broken   run the candidates of knowledge-broken.mjs, some at once, each in its own
 *              process; prints the time of each and exits with 1 if one gets by
 *   act <module> pack|unpack|get|save <files>   offers a module as such a program
 * knowledge-folder.mjs is a plain store in a folder that offers all that a program can.
 * Prints JSON, and progress on stderr. Exits with 1 when a check failed or a broken candidate got
 * by, and with 3 when all passed but the source of a candidate was not read.
 */
import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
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
import { isBuiltin } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { isMain } from '../lib/is-main.mjs';
import {
  buildPairs,
  buildSet,
  buildTwin,
  canonical,
  digestOf,
  encode,
  entryOf,
  keyOf,
  LATEST,
  makeSet,
  readable,
  recordIn,
  resolve,
  sha256,
  withLinks,
} from './knowledge-set.mjs';
import { compareBack, fixedLines, readFiles, shownTo, VIEWS } from './knowledge-views.mjs';

export { INSTRUCTION, normalise, score, summarise, WEIGHTS } from './knowledge-score.mjs';
export { VIEWS };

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
  pack: ['size_honest'],
  unpack: ['recovery', 'order', 'other_files', 'stores_apart', 'damage', 'cut', 'limit'],
  read_one: ['get_exact', 'get_absent', 'read_exact', 'fresh_process'],
  old_revision: ['get_old', 'read_old', 'read_at_time'],
  view: ['view_back'],
  recover: ['recover_exact', 'recover_refused'],
  save: ['save_one', 'save_new', 'save_many', 'save_then_read', 'save_unknown_base'],
  rights: ['read_rights', 'view_hidden', 'view_no_past', 'view_revoked', 'pairs'],
  withdrawal: ['read_not_in_force'],
  stale: ['stale_told'],
  past_state: ['state_exact', 'state_unknown'],
  errors: ['error_damaged', 'error_to_reader', 'error_busy'],
  crash: ['kill_in_save'],
};

// ---------------------------------------------------------------------------
// Plain candidates
// ---------------------------------------------------------------------------

export function splitLines(bytes) {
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
export const fromLine = (line) =>
  line.subarray(0, 11).equals(Buffer.from('{"base64":"'))
    ? Buffer.from(JSON.parse(line.toString('utf8')).base64, 'base64')
    : line;
export const joinFiles = (files) =>
  Buffer.concat(files.flatMap((file) => [toLine(file), Buffer.from('\n')]));
export const packLines = (files) => seal(joinFiles(files), LINE_MARKS);
function withinLimit(bytes, limit = DEFAULT_LIMIT) {
  if (bytes.length > limit) throw new Error('larger than the limit');
  return bytes;
}
export const unpackLines = (bytes, { limit } = {}) =>
  splitLines(unseal(withinLimit(bytes, limit), LINE_MARKS)).map(fromLine);

export const withCode = (error, code) => Object.assign(new Error(error.message), { code });
/** A reader learns only that there is nothing to be had. The owner learns why. */
const toReader = (error, { reader }) => (reader === 'admin' ? error : new Error(NOT_AVAILABLE));

/** Everything else, for a format that is unpacked as a whole first. */
export function wholeFile({ pack, unpack: parse }, { view, back } = VIEWS.lines) {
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
    back,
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

export const unpackZstd = (bytes, { limit } = {}) =>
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
  jsonl: wholeFile({ pack: packLines, unpack: unpackLines }),
  markdown: wholeFile(
    {
      pack: (files) => seal(Buffer.from(files.map(toSection).join('')), MARK_MARKS),
      unpack: unpackMarkdown,
    },
    VIEWS.prose,
  ),
  zstd: wholeFile({
    pack: (files) => zstdCompressSync(packLines(files)),
    unpack: unpackZstd,
  }),
  journal: journal(),
};

function journal() {
  const plain = wholeFile({ pack: packLines, unpack: unpackJournal });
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

/** A plain store in a folder, run like any other program. */
export const FOLDER = {
  command: [process.execPath, fileURLToPath(new URL('knowledge-folder.mjs', import.meta.url))],
  offers: ['save-in-place', 'read', 'state', 'errors', 'hold'],
};

const isPlain = (table, name) => Object.hasOwn(table, name);
export async function load(table, reference) {
  if (isPlain(table, reference)) return table[reference];
  const module = await import(pathToFileURL(reference).href);
  return module.default ?? module;
}
/** A store, and the view that goes with it when one is given. */
async function loadCandidate({ module, view }) {
  const named = isPlain(BASELINES, module) || module.startsWith('broken:');
  const store = module.startsWith('broken:')
    ? (await import('./knowledge-broken.mjs')).BROKEN[module.slice(7)]
    : await load(BASELINES, module);
  const name = named ? module : (store.name ?? module);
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
    leaves_out: shown.leaves_out,
    back: shown.back,
    recover: shown.recover,
    view: through((files, query) => shown.view(files, query)),
    read: shown.read && through((files, query) => shown.read(files, query)),
  };
}

// ---------------------------------------------------------------------------
// Drivers: how a candidate is called. Calls give {value, ms}, or throw.
// ---------------------------------------------------------------------------

class Hung extends Error {}
class Partial extends Error {}
const ACTIONS = 'pack unpack get read view back recover save head current state errors'.split(' ');

/** Answers the calls of moduleDriver, in a process of its own. */
async function serveCandidate(reference) {
  const files = new Map();
  const candidate = loadCandidate(reference);
  candidate.catch(() => {});
  const waiting = new Map();
  process.on('message', async ({ call, action, file, input = [], got }) => {
    if (got) {
      waiting.get(got.number)(got.bytes);
      return;
    }
    /** What recover reads comes from the checker. */
    const get = (ref) =>
      new Promise((done) => {
        const number = waiting.size + 1;
        waiting.set(number, done);
        process.send({ call, ref: String(ref), number });
      });
    try {
      const { name, ...offered } = await candidate;
      let value;
      let ms = 0;
      let told;
      if (action === 'about') {
        const { leaves_out } = offered;
        value = { name, leaves_out, offers: ACTIONS.filter((one) => offered[one]) };
      } else if (action === 'open') files.set(file, input[0]);
      else if (action === 'close') files.delete(file);
      else {
        const from = performance.now();
        value = await offered[action](
          ...(['pack', 'back', 'recover'].includes(action) ? [] : [files.get(file)]),
          ...input,
          ...(action === 'recover' ? [get] : []),
        );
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

const realPath = (path) => (path && existsSync(path) ? realpathSync(path) : path);
export function moduleDriver(reference, folder, { quiet = false, sealed = false } = {}) {
  const waiting = new Map();
  const readers = new Map();
  const peak = { pack: null, use: null };
  const children = {};
  let calls = 0;
  let opened = 0;
  const childFor = (role) => {
    if (children[role]) return children[role];
    // A sealed process may not follow a link on the way to its module, so it gets the real path.
    const named = Object.entries(reference).map(([role, path]) => [role, realPath(path)]);
    const given = sealed ? Object.fromEntries(named) : reference;
    const child = fork(SELF, ['serve', JSON.stringify(given)], {
      cwd: join(folder, role),
      execArgv: sealed ? sealOf(reference) : [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', quiet ? 'ignore' : 'inherit', 'ipc'],
    });
    child.on('message', ({ call, ref, number, ...answer }) => {
      if (ref !== undefined) {
        child.send({ got: { number, bytes: readers.get(call)?.(ref) ?? null } });
        return;
      }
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
      if (action === 'recover') readers.set(call, input.pop());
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
    back: (text, query) => ask('use', 'back', undefined, text, query),
    recover: (text, get) => ask('use', 'recover', undefined, text, get),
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

/**
 * A store that is a folder: its files and its empty folders, each with the path inside. A path
 * can carry as much as a file, so it counts.
 */
class Tree {
  constructor(files) {
    this.files = files;
    this.contents = files.reduce((sum, { bytes }) => sum + bytes.length, 0);
    this.names = files.reduce((sum, { name }) => sum + Buffer.byteLength(name), 0);
    this.length = this.contents + this.names;
  }
}
const isStore = (value) => value instanceof Uint8Array || value instanceof Tree;
const contentsOf = (store) => (store instanceof Tree ? store.contents : store.length);
function readStore(path) {
  if (isPlainFile(path)) return readFileSync(path);
  const found = readdirSync(path, { recursive: true }).sort();
  const files = found.filter((name) => isPlainFile(join(path, name)));
  const empty = found.filter(
    (name) =>
      lstatSync(join(path, name)).isDirectory() && readdirSync(join(path, name)).length === 0,
  );
  return new Tree([
    ...files.map((name) => ({ name, bytes: readFileSync(join(path, name)) })),
    ...empty.map((name) => ({ name, bytes: Buffer.alloc(0), isFolder: true })),
  ]);
}
function writeStore(path, store) {
  if (!(store instanceof Tree)) return writeFileSync(path, store);
  mkdirSync(path);
  for (const { name, bytes, isFolder } of store.files) {
    mkdirSync(isFolder ? join(path, name) : dirname(join(path, name)), { recursive: true });
    if (!isFolder) writeFileSync(join(path, name), bytes);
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

function commandDriver({ command, offers = [], view }, folder, options) {
  const [program, ...first] = command;
  const viewer = view ? moduleDriver({ module: 'jsonl', view }, folder, options) : null;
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
      const about = await viewer?.about();
      const shown = (about?.offers ?? []).filter((one) => ['read', 'view', 'back'].includes(one));
      return {
        name: command.join(' ') + (view ? ` with ${view}` : ''),
        leaves_out: about?.leaves_out,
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

/** Whether files came back whole, in order and none twice. */
function isWhole(files, got) {
  const { recovery, order } = compareFiles(files, got);
  return recovery.status === 'passed' && order?.status !== 'failed';
}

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

/** So many items of a list, evenly spread, with the last one. */
function spread(list, count) {
  if (list.length <= count) return list;
  if (count === 1) return [list.at(-1)];
  return Array.from(
    { length: count },
    (_, index) => list[Math.round((index * (list.length - 1)) / (count - 1))],
  );
}

/** The same names in an order that a seed fixes. */
const shuffled = (names, seed) =>
  names
    .map((name) => [sha256(`${seed} ${name}`), name])
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, name]) => name);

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
    const most = { gets: all, reads: all, saves: 20, kills: 40 };
    return isCommand
      ? { ...most, moments: 12, damages: 48, ones: 24 }
      : { ...most, moments: 30, damages: 200, ones: 60 };
  }
  return count > 5_000
    ? { gets: 40, reads: 12, moments: 2, damages: 8, saves: 5, kills: 10, ones: 4 }
    : { gets: 200, reads: 100, moments: 3, damages: 24, saves: 20, kills: 20, ones: 12 };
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
  const wrong = { exact: [], old: [], rights: [], ended: [], time: [] };
  const tried = { exact: 0, old: 0, rights: 0, ended: 0, time: 0 };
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
    asSeen: resolve(records, { ...viewer, at: LATEST }).asSeen,
  }));
  for (const record of spread(records, limits.reads)) {
    const { id, scope, revision } = record;
    for (const { viewer, may, asSeen } of viewers) {
      const query = { id, scope, revision, ...viewer, at: LATEST };
      const allowed = may(record) && viewer.history;
      if (!allowed) await one('rights', query, null);
      else await one(old.has(keyOf(record)) ? 'old' : 'exact', query, encode(asSeen(record)));
    }
  }
  const entries = [...new Map(records.map((record) => [entryOf(record), record])).values()];
  for (const at of spread(momentsOf(records), Math.min(limits.moments, 12))) {
    for (const { viewer, may } of viewers) {
      const held = new Map(
        resolve(records, { ...viewer, at }).inForce.map((record) => [entryOf(record), record]),
      );
      for (const entry of spread(
        entries,
        limits.reads < records.length ? Math.min(10, limits.reads) : 40,
      )) {
        const { id, scope } = entry;
        const now = held.get(entryOf(entry));
        const kind = now ? 'exact' : may(entry) ? 'ended' : 'rights';
        await one(kind, { id, scope, ...viewer, at }, now ? encode(now) : null);
      }
    }
  }
  for (const record of spread(
    records,
    limits.reads < records.length ? Math.min(20, limits.reads) : 140,
  )) {
    const { id, scope, revision, recorded } = record;
    const before = new Date(Date.parse(recorded) - 1_000).toISOString().replace('.000Z', 'Z');
    for (const { viewer, may } of viewers.filter(({ viewer: { history } }) => history)) {
      const query = { id, scope, revision, ...viewer };
      await one('time', { ...query, at: before }, null);
      const { asSeen } = resolve(records, { ...viewer, at: recorded });
      await one('time', { ...query, at: recorded }, may(record) ? encode(asSeen(record)) : null);
    }
  }
  // The right to an entry was taken away: it is not there, and no link leads to it.
  const linking = resolve(records, { ...VIEWERS.A, at: LATEST }).inForce.filter(
    ({ links }) => links,
  );
  for (const { scope, id, links } of spread(linking, Math.min(4, limits.reads))) {
    const query = { scope, id, ...VIEWERS.A, at: LATEST, denied: [entryOf(links[0])] };
    const { inForce } = resolve(records, query);
    const rest = inForce.find((record) => entryOf(record) === entryOf({ scope, id }));
    await one('rights', query, encode(rest));
    await one('rights', { ...query, scope: links[0].scope, id: links[0].id }, null);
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
      read_at_time: tally(tried.time, wrong.time),
    },
    touched: summaryOf(touched),
    ms: ms / all,
  };
}

/** Whether a file is code of this checker, which has a digest of its own. */
const isOwnCode = (path) =>
  path === resolvePath(dirname(SELF), '../lib/is-main.mjs') ||
  (dirname(path) === dirname(SELF) && /^knowledge-.*\.mjs$/.test(basename(path)));
/** The module of a view with the modules that it loads by a relative path, without this checker. */
export function filesBehind({ module, view }) {
  const name = view ?? module;
  const own = dirname(SELF);
  const isOurs = isPlain({ ...VIEWS, ...BASELINES }, name) || name.startsWith('broken:');
  const files = new Set([isOurs ? join(own, 'knowledge-views.mjs') : realpathSync(name)]);
  for (const file of files) {
    for (const [, next] of readFileSync(file, 'utf8').matchAll(
      /(?:from|import|require)[\s(]*['"](\.[^'"]+)['"]/g,
    )) {
      const path = realpathSync(resolvePath(dirname(file), next));
      if (!isOwnCode(path)) files.add(path);
    }
  }
  return [...files];
}
/**
 * The flags for a process that reads code only: the module and the code of this folder, but no
 * file of records, not what makes records from seeds, and nothing that another process wrote. It
 * can write nothing and start nothing. The packages that the module imports can be read too.
 */
function sealOf(reference) {
  const own = dirname(SELF);
  const code = readdirSync(own).filter((name) => /^knowledge-.*\.mjs$/.test(name));
  const files = [
    ...filesBehind(reference),
    ...code.map((name) => join(own, name)),
    resolvePath(own, '../lib/is-main.mjs'),
  ].filter((file) => basename(file) !== 'knowledge-make.mjs');
  const allowed = [...files, ...packagesBehind(filesBehind(reference))];
  return ['--permission', ...allowed.map((path) => `--allow-fs-read=${path}`)];
}
/** The folders of packages in which the imports of some files are found. */
function packagesBehind(files) {
  const folders = new Set();
  for (const file of files) {
    for (const [, name] of readFileSync(file, 'utf8').matchAll(
      /(?:from|import)[\s(]*['"]((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/[^'"]*)?['"]/g,
    )) {
      if (isBuiltin(name)) continue;
      for (let at = dirname(file); ; at = dirname(at)) {
        const folder = join(at, 'node_modules');
        if (existsSync(join(folder, name))) {
          const real = realpathSync(join(folder, name));
          const end = real.indexOf(`${sep}node_modules${sep}`);
          folders.add(`${folder}${sep}*`);
          folders.add(`${end < 0 ? real : real.slice(0, end + 13)}${sep}*`);
          break;
        }
        if (at === dirname(at)) break;
      }
    }
  }
  return [...folders];
}
/** What a view comes from: the digest and the size of its module. */
export function identify(reference) {
  const name = reference.view ?? reference.module;
  const files = filesBehind(reference);
  const content = [...files].map((file) => readFileSync(file));
  return {
    name,
    is_store: !reference.view,
    sha256: sha256(content.map(sha256).join()),
    bytes: Buffer.concat(content).length,
  };
}

const AT_RUN_TIME = 'reads files, starts programs or calls others at run time';
/** What keeps a digest from covering all the code of a module. */
const DOUBTS = [
  [
    /\b(?:from|import|require)\s*\(?\s*['"](?:\/|[a-z]:[\\/]|(?:file|data|https?):)/gi,
    'has an absolute import',
  ],
  [/\b(?:import|require)\s*\((?!\s*['"][^'"]*['"]\s*[,)])/g, 'has a computed import'],
  [
    /\b(?:from|import|require)\s*\(?\s*['"](?:node:)?(?:fs|child_process|worker_threads|cluster|module|vm|sqlite|net|tls|dgram|https?|http2)(?:\/\w+)?['"]/g,
    AT_RUN_TIME,
  ],
  [
    /\b(?:getBuiltinModule|createRequire|process\.(?:binding|dlopen))\b|\b(?:eval|fetch)\s*\(|\bnew Function\b/g,
    AT_RUN_TIME,
  ],
];
/** The first line of some modules for which no approval is taken, or null. */
export function doubtAbout(files) {
  for (const file of files) {
    const code = readFileSync(file, 'utf8');
    const own = join(dirname(SELF), basename(file));
    // Other projects keep a copy of these files beside their modules.
    if (isOwnCode(own) && existsSync(own) && readFileSync(own, 'utf8') === code) continue;
    const text = code.replace(/^[ \t]*(?:\/\/|\*|\/\*).*$/gm, '');
    const found = DOUBTS.flatMap(([pattern, why]) =>
      [...text.matchAll(pattern)].map(({ index }) => ({ index, why })),
    ).sort((a, b) => a.index - b.index);
    if (found.length === 0) continue;
    const [{ index, why }] = found;
    return `${file}:${text.slice(0, index).split('\n').length} ${why}`;
  }
  return null;
}

/** Whether somebody has to read the code of a candidate, and the digest of that code. */
function sourceOf({ module, view, command }) {
  const isOurs = (name) => isPlain({ ...VIEWS, ...BASELINES }, name) || name.startsWith('broken:');
  const loaded = [module, view].filter((name) => name && !isOurs(name));
  const digests = command
    ? command
        .filter((part) => part !== process.execPath && existsSync(part) && isPlainFile(part))
        .map((part) => sha256(readFileSync(part)))
    : [];
  for (const name of loaded) digests.push(identify({ module: name }).sha256);
  if (!command && loaded.length === 0) return { status: BUILT_IN, sha256: null };
  return {
    status: NOT_READ,
    sha256: digests.length === 1 ? digests[0] : sha256(digests.join()),
    not_approvable: command
      ? `${command.join(' ')} is a program, which reads files`
      : doubtAbout(loaded.flatMap((name) => filesBehind({ module: name }))),
  };
}
export const BUILT_IN = 'built in';
export const NOT_READ = 'not read';
/**
 * The state of a source after somebody approved digests, each "<sha256>:<who>". Throws when the
 * digest does not cover all the code.
 */
export function approvedSource(source, approvals = []) {
  const who = approvals.map((one) => one.split(/:(.*)/s)).find(([sha]) => sha === source.sha256);
  if (!who?.[1]) return source;
  if (source.not_approvable) throw new Error(`no approval is taken: ${source.not_approvable}`);
  return { ...source, status: `read by ${who[1]}` };
}
/** The state of a report, and whether that is passed. */
export function verdictOn(isFine, source) {
  const isRead = source?.status !== undefined && source.status !== NOT_READ;
  const state = !isFine ? NOT_PASSED : isRead ? 'passed' : `source ${NOT_READ}`;
  return { passed: state === 'passed', state };
}
export const NOT_PASSED = 'not passed';
/** 1 when something did not pass, 3 when only a source was not read, 0 otherwise. */
export function exitCodeFor(reports, broken) {
  if (reports.some(({ state }) => state === NOT_PASSED)) return 1;
  if (broken.some(({ caught }) => !caught)) return 1;
  return reports.every(({ passed }) => passed) ? 0 : 3;
}
/** The digest of this checker, with more files of this folder when they check too. */
export const checkerDigest = (...more) =>
  digestOf([
    ...['check', 'views', 'set', 'make'].map((name) => `knowledge-${name}.mjs`),
    'knowledge-set.json',
    ...more,
  ]);

const VIEW_CHECKS = ['view_back', 'view_hidden', 'view_no_past', 'view_revoked'];
/** The text that a new process gives of a newly packed store. */
async function newView(newDriver, files, query) {
  const driver = newDriver();
  try {
    return (await driver.view(await driver.open((await driver.pack(files)).value), query)).value;
  } finally {
    driver.end();
  }
}

/**
 * Three entries drawn by a seed, each alone as the view shows it, beside its record. Marks that
 * say the opposite of what back makes of them can be seen here, and by no program.
 */
function examplesOf(texts, seed) {
  const alone = texts.filter(
    ({ query, shown, isTwin }) => !isTwin && query.ids && shown.length === 1,
  );
  const byName = new Map(alone.map((one) => [entryOf(one.shown[0]), one]));
  return shuffled([...byName.keys()], `${seed} examples`)
    .slice(0, 3)
    .map((name) => ({ text: byName.get(name).text, record: byName.get(name).shown[0] }));
}

/** Gives the files that recover may have: what this reader may see at this moment. */
function readerOf(records, query) {
  const { inForce, proposals, old } = resolve(records, query);
  const named = query.history ? [...inForce, ...proposals, ...old] : [];
  const files = new Map([
    ...inForce.map((record) => [entryOf(record), record]),
    ...named.map((record) => [keyOf(record), record]),
  ]);
  const reads = { count: 0, bytes: 0 };
  const get = (ref) => {
    const file = files.has(ref) ? encode(files.get(ref)) : null;
    reads.count += 1;
    reads.bytes += file?.length ?? 0;
    return file;
  };
  return { get, reads };
}
/**
 * EXACT WITH THE STORE: recover gives every entry of a text whole, each in a new process. It must
 * refuse when an entry has changed since, when the text was changed, and when an entry may no
 * longer be seen.
 */
async function checkRecover(newBack, { records }, texts) {
  const ours = texts.filter(({ isTwin, shown }) => !isTwin && shown.length > 0);
  const reads = { texts: 0, text_bytes: 0, count: 0, bytes: 0 };
  const wrong = { exact: [], refused: [] };
  const tried = { exact: 0, refused: 0 };
  const recover = async (text, from, query) => {
    const child = newBack();
    const reader = readerOf(from, query);
    try {
      return { value: (await child.recover(text, reader.get)).value, reads: reader.reads };
    } catch (error) {
      return { error: error.message };
    } finally {
      child.end();
    }
  };
  const sorted = (list) => list.map((record) => canonical(record)).sort();
  for (const { text, query, shown } of spread(ours, 24)) {
    const { value, error, reads: told } = await recover(text, records, query);
    const expected = sorted(shown.map(({ in_force: _, ...record }) => record));
    tried.exact += 1;
    if (!Array.isArray(value) || !isDeepStrictEqual(sorted(value), expected)) {
      wrong.exact.push({ query, error: error ?? 'not the same entries' });
      continue;
    }
    reads.texts += 1;
    reads.text_bytes += Buffer.byteLength(text);
    for (const name of ['count', 'bytes']) reads[name] += told[name];
  }
  const current = ours.filter(({ shown: [first] }) => first.in_force !== false && first.text);
  for (const { text, query, shown } of spread(current, 4)) {
    const name = entryOf(shown[0]);
    const newest = records.findLast((record) => entryOf(record) === name);
    const { valid_from: _, valid_until: __, ...rest } = newest;
    const next = { ...rest, revision: newest.revision + 1, change: 'revise', recorded: query.at };
    const middle = text.length >> 1;
    const other = text[middle] === 'x' ? 'y' : 'x';
    for (const [what, given, from, as] of [
      ['a changed entry', text, [...records, { ...next, text: 'Something else.' }], query],
      ['a changed text', text.slice(0, middle) + other + text.slice(middle + 1), records, query],
      ['a hidden entry', text, records, { ...query, denied: [...(query.denied ?? []), name] }],
    ]) {
      tried.refused += 1;
      const { error } = await recover(given, from, as);
      if (error === undefined) wrong.refused.push({ query, what });
    }
  }
  const checks = {
    recover_exact: tally(tried.exact, wrong.exact),
    recover_refused: tally(tried.refused, wrong.refused),
  };
  return { checks, reads, isExact: wrong.exact.length + wrong.refused.length === 0 };
}

/** Gives every text back in a process of its own, and compares it with the records. */
async function proveView(newBack, texts) {
  const counts = { values: 0, same: 0, left_out: 0, entries: 0, texts_left_out: 0 };
  const sum = { texts: texts.length, ...counts, wrong: [] };
  const queue = [...texts];
  const work = async () => {
    for (let one = queue.shift(); one; one = queue.shift()) {
      const { text, query, shown } = one;
      const child = newBack();
      try {
        const { wrong, ...found } = compareBack(shown, (await child.back(text, query)).value);
        for (const [name, count] of Object.entries(found)) sum[name] += count;
        sum.wrong.push(...wrong.map((fault) => ({ ...fault, query })));
      } catch (error) {
        sum.wrong.push({ error: error.message, query });
      } finally {
        child.end();
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  return sum;
}

async function checkViews(driver, newBack, set, twin, limits, { leavesOut, offers }) {
  const { records, files } = set;
  const wrong = { view_hidden: [], view_no_past: [], view_revoked: [] };
  const texts = [];
  let views = 0;
  let ms = 0;
  const show = async (from, query) => {
    const { value, ms: spent } = await driver.view(from, query);
    views += 1;
    ms += spent;
    if (typeof value !== 'string') throw new Error('the view is no text');
    return value;
  };
  const look = async (from, query, of = records) => {
    const text = await show(from, query);
    const { inForce, proposals, old } = shownTo(of, query);
    const shown = [...inForce, ...proposals, ...old];
    texts.push({ text, query, shown, isTwin: of !== records });
    return text;
  };
  const alike = async (check, other, query, text) => {
    const pure = await show(other, query);
    if (text === pure) return;
    wrong[check].push({ ...query, ...firstDifference(Buffer.from(pure), Buffer.from(text)) });
  };
  const open = async (some) => await driver.open((await driver.pack(some)).value);
  const file = await open(files);
  const viewers = [];
  for (const viewer of Object.values(VIEWERS)) {
    const may = readable(records, viewer.reader);
    const secret = [...new Set(records.filter((record) => !may(record)).map(entryOf))];
    const pure =
      secret.length > 0 ? await open(withoutEntries(files, records, new Set(secret))) : null;
    viewers.push({ viewer, secret, pure });
  }
  // Every reader asks about the same moment, each time another one first: an answer that was
  // kept for one of them must not reach the next.
  for (const [turn, at] of spread(momentsOf(records), limits.moments).entries()) {
    for (let step = 0; step < viewers.length; step += 1) {
      const { viewer, pure } = viewers[(viewers.length - 1 + turn + step) % viewers.length];
      const query = { ...viewer, at };
      const text = await look(file, query);
      if (pure !== null) await alike('view_hidden', pure, query, text);
    }
  }
  // The same set without its past must look the same to who may not know that there is one.
  for (const at of spread(momentsOf(records), Math.min(4, limits.moments))) {
    const query = { ...VIEWERS.A_without_history, at };
    const { stored } = resolve(records, query);
    const now = await open(withoutPast(files, stored));
    await alike('view_no_past', now, query, await show(file, query));
    await driver.close(now);
  }
  const entries = [...new Set(records.map(entryOf))];
  for (const [turn, id] of spread(entries, limits.ones).entries()) {
    await look(file, { ...viewers[turn % viewers.length].viewer, at: LATEST, ids: [id] });
  }
  // Several at once, drawn anew for each run, as a chooser gives them. Hidden ones are among them.
  const seed = randomInt(2 ** 31);
  for (const { viewer, pure } of viewers) {
    for (const count of [3, 5, 10, 20]) {
      const ids = shuffled(entries, [seed, canonical(viewer), count].join()).slice(0, count);
      const query = { ...viewer, at: LATEST, ids };
      const text = await look(file, query);
      if (pure !== null) await alike('view_hidden', pure, query, text);
    }
  }
  // One old revision, chosen by name. A view that shows nothing then does not offer it.
  let showsOld = false;
  const { old } = resolve(records, { ...VIEWERS.A, at: LATEST });
  for (const id of spread(old.map(keyOf), 3)) {
    const query = { ...VIEWERS.A, at: LATEST, ids: [id] };
    if ((await show(file, query)) !== (await show(file, { ...query, ids: [] }))) {
      showsOld = true;
      await look(file, query);
    }
    const present = { ...query, ...VIEWERS.A_without_history };
    await alike('view_no_past', file, { ...present, ids: [] }, await show(file, present));
  }
  for (const { viewer, secret, pure } of viewers) {
    for (const id of spread(secret, 6)) {
      const query = { ...viewer, at: LATEST, ids: [id] };
      await alike('view_hidden', pure, query, await show(file, query));
    }
    if (pure !== null) await driver.close(pure);
  }
  // Chosen while the reader might see it, by its name or by a second one, and forbidden before
  // the text is made: then the text is as if the entry had never been there.
  const seen = shownTo(records, { ...VIEWERS.A, at: LATEST });
  const linked = new Set(records.flatMap(({ links = [] }) => links.map(entryOf)));
  const names = [...new Set(seen.inForce.map(entryOf))];
  const some = new Set([
    ...seen.proposals.slice(0, 1).map(entryOf),
    ...spread(
      names.filter((name) => linked.has(name)),
      3,
    ),
    ...spread(names, Math.min(4, limits.ones)),
  ]);
  for (const [turn, name] of [...some].entries()) {
    const gone = await open(withoutEntries(files, records, new Set([name])));
    const other = names.find((one) => one !== name);
    const second = 'project/a-second-name';
    for (const choice of [
      {},
      { ids: [name, other] },
      { ids: [other, second], aliases: { [second]: name } },
    ]) {
      const query = {
        ...(turn % 2 ? VIEWERS.A_without_history : VIEWERS.A),
        at: LATEST,
        ...choice,
      };
      await look(file, query);
      await alike('view_revoked', gone, query, await look(file, { ...query, denied: [name] }));
    }
    await driver.close(gone);
  }
  if (twin) {
    const other = await open(twin.files);
    for (const at of spread(momentsOf(twin.records), Math.min(4, limits.moments))) {
      for (const viewer of Object.values(VIEWERS))
        await look(other, { ...viewer, at }, twin.records);
    }
    await driver.close(other);
  }
  const empty = await open([])
    .then((none) => show(none, { ...VIEWERS.A, at: LATEST }))
    .catch(() => null);
  await driver.close(file);

  const proof = offers.has('back') ? await proveView(newBack, texts) : null;
  const recovered = offers.has('recover') ? await checkRecover(newBack, set, texts) : null;
  const isShort = proof && (proof.left_out > 0 || proof.same === 0);
  const status =
    proof === null
      ? 'not proven'
      : proof.wrong.length > 0 || (isShort && !(leavesOut && proof.same > 0))
        ? 'failed'
        : isShort
          ? 'partial'
          : 'lossless';
  const bytesOf = (isTwin) =>
    Object.fromEntries(
      Object.entries(VIEWERS).flatMap(([name, { reader, history }]) => {
        const last = texts.findLast(
          ({ query, ...one }) =>
            one.isTwin === isTwin &&
            query.reader === reader &&
            query.history === history &&
            !query.ids,
        );
        return last ? [[name, Buffer.byteLength(last.text)]] : [];
      }),
    );
  const fixed = [
    ...new Set(
      texts.filter(({ isTwin }) => !isTwin).flatMap(({ text, shown }) => fixedLines(text, shown)),
    ),
  ];
  const view = {
    status,
    leaves_out: leavesOut && String(leavesOut).slice(0, 200),
    share_of_values: proof && proof.same / proof.values,
    share_of_texts_left_out: proof && proof.texts_left_out / proof.entries,
    seed_of_choices_and_examples: seed,
    examples: examplesOf(texts, seed),
    shows_old_revisions: showsOld,
    ...(recovered && { exact_with_store: recovered.isExact, reads: recovered.reads }),
    bytes: bytesOf(twin !== null),
    bytes_of_this_set: bytesOf(false),
    fixed_words: { for_an_empty_set: empty, lines: fixed },
  };
  const checks = {
    view_back: proof && {
      ...verdict(status !== 'failed', {
        ...proof,
        wrong: proof.wrong.length,
        first: proof.wrong[0] ?? null,
      }),
      ...(status === 'partial' && { status }),
    },
    view_hidden: tally(views, wrong.view_hidden),
    view_no_past: tally(views, wrong.view_no_past),
    view_revoked: tally(views, wrong.view_revoked),
    ...recovered?.checks,
  };
  checks.view_back ??= { status };
  return { checks, view, ms: ms / views };
}

/** The files of some records of a set, with their raw content, in the order of the set. */
function filesOf(files, records) {
  const wanted = new Set(records.flatMap((record) => [keyOf(record), record.body?.sha256]));
  return files.filter((file) => wanted.has(nameOf(file)));
}
/** Files of records in force as if each had been written once and never changed. */
export const withoutPast = (files, stored) => {
  const names = new Set(stored.map(entryOf));
  return filesOf(files, stored).map((file) => {
    const record = recordIn(file);
    const first = { ...record, revision: 1, change: 'create' };
    return record ? encode(withLinks(first, (link) => names.has(entryOf(link)))) : file;
  });
};
/** The files of a set as if some entries had never been there: no record of them and no link. */
export function withoutEntries(files, records, gone) {
  const rest = records.filter((record) => !gone.has(entryOf(record)));
  return filesOf(files, rest).map((file) => {
    const record = recordIn(file);
    return record ? encode(withLinks(record, (link) => !gone.has(entryOf(link)))) : file;
  });
}

/**
 * Two stores in one process, one with less in it. Each answers for itself, whatever was asked
 * of the other before.
 */
async function checkStoresApart(driver, newDriver, set, offers, limits) {
  const { records, files } = set;
  const edits = editsOf(set).slice(-Math.min(5, limits.saves));
  const single = records
    .filter(({ revision, body }) => revision === 1 && !body)
    .slice(-Math.min(3, limits.saves));
  const gone = new Set([...edits.map(({ record }) => record), ...single].map(keyOf));
  const less = records.filter((record) => !gone.has(keyOf(record)));
  const sides = [
    { name: 'full', records, files },
    { name: 'less', records: less, files: filesOf(files, less) },
  ];
  for (const side of sides) side.file = await driver.open((await driver.pack(side.files)).value);
  const wrong = [];
  let tried = 0;
  const expect = async (what, call, right) => {
    tried += 1;
    try {
      const { value } = await call();
      if (!right(value)) wrong.push({ what });
    } catch (error) {
      if (right(null)) return;
      wrong.push({ what, error: error.message });
    }
  };
  const [full] = sides;
  await driver.unpack(full.file, {});
  for (const side of [...sides, full, sides[1]]) {
    const has = new Set(side.files.map(sha256));
    for (const key of gone) {
      const record = records.find((one) => keyOf(one) === key);
      const line = encode(record);
      if (offers.has('get')) {
        const wanted = has.has(sha256(line)) ? line : null;
        await expect(
          `get ${key} from ${side.name}`,
          () => driver.get(side.file, sha256(line)),
          (got) => (wanted === null ? recordOf(got) === null : same(recordOf(got), wanted)),
        );
      }
      if (offers.has('read')) {
        const query = { scope: record.scope, id: record.id, ...VIEWERS.admin, at: LATEST };
        const wanted = readFiles(side.files, query);
        await expect(
          `read ${key} from ${side.name}`,
          () => driver.read(side.file, query),
          (got) => (wanted === null ? recordOf(got) === null : same(recordOf(got), wanted)),
        );
      }
    }
    await expect(
      `unpack ${side.name}`,
      () => driver.unpack(side.file, {}),
      (got) => got !== null && isWhole(side.files, got),
    );
    if (offers.has('view')) {
      const query = { ...VIEWERS.A, at: LATEST };
      side.text ??= await newView(newDriver, side.files, query);
      await expect(
        `view ${side.name}`,
        () => driver.view(side.file, query),
        (got) => got === side.text,
      );
    }
  }
  for (const side of sides) await driver.close(side.file);
  return tally(tried, wrong);
}

/** The first call of a new process is a get, a read or a view, before anything was unpacked. */
async function checkFresh(driver, newDriver, store, { records, files }, offers) {
  const wrong = [];
  let tried = 0;
  const some = spread(records, 4);
  const query = { ...VIEWERS.admin, at: LATEST };
  const text = offers.has('view') && (await driver.view(await driver.open(store), query)).value;
  const asks = {
    get: some.map((record) => [
      (driver, file) => driver.get(file, sha256(encode(record))),
      (got) => same(recordOf(got), encode(record)),
    ]),
    read: some.map(({ scope, id, revision }) => {
      const asked = { ...query, scope, id, revision };
      return [
        (driver, file) => driver.read(file, asked),
        (got) => same(recordOf(got), readFiles(files, asked)),
      ];
    }),
    view: [[(driver, file) => driver.view(file, query), (got) => got === text]],
  };
  for (const [action, list] of Object.entries(asks)) {
    if (!offers.has(action)) continue;
    const other = newDriver();
    try {
      const file = await other.open(store);
      for (const [call, right] of list) {
        tried += 1;
        const { value } = await call(other, file).catch((error) => ({ value: error }));
        if (value instanceof Error) wrong.push({ action, error: value.message });
        else if (!right(value)) wrong.push({ action });
      }
      await other.close(file);
    } finally {
      other.end();
    }
  }
  return tally(tried, wrong);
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
        for (const revision of driver.isProgram ? [undefined, 1] : [undefined, 1, 2, 3]) {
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

/**
 * A store with something at one place changed. In a folder the places run through the content
 * of all files and then through all names.
 */
function changedAt(store, at, { inBytes, inName }) {
  if (!(store instanceof Tree)) return inBytes(Uint8Array.from(store), at);
  let start = at < store.contents ? 0 : store.contents;
  const files = store.files.map((file) => {
    const size = at < store.contents ? file.bytes.length : Buffer.byteLength(file.name);
    const inside = at - start;
    start += size;
    if (inside < 0 || inside >= size) return file;
    if (at < store.contents)
      return { ...file, bytes: inBytes(Uint8Array.from(file.bytes), inside) };
    return { ...file, name: inName(file.name, inside) };
  });
  const names = new Set(files.map(({ name }) => name));
  return names.size === files.length ? new Tree(files) : new Tree(files.slice(1));
}
/** Another letter at one place of a path. The parts of the path stay. */
const otherLetter = (name, at) => {
  const place = name[at] === '/' ? at + 1 : Math.min(at, name.length - 1);
  return name.slice(0, place) + (name[place] === 'x' ? 'y' : 'x') + name.slice(place + 1);
};
const shorterName = (name, at) => {
  const end = name.lastIndexOf('/') + 1;
  return at > end ? name.slice(0, at) : `${name.slice(0, end)}x`;
};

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
    const copy = changedAt(store, at, {
      inBytes(bytes, inside) {
        bytes[inside] ^= 1 << bit;
        return bytes;
      },
      inName: otherLetter,
    });
    yield { kind: 'damage', what: `bit ${bit} of byte ${at} turned`, copy };
    turn += 1;
  }
  for (const at of new Set([...even, ...ends, ...even.map((place) => place + 1)])) {
    if (at >= store.length) continue;
    const copy = changedAt(store, at, {
      inBytes: (bytes, inside) => bytes.slice(0, inside),
      inName: shorterName,
    });
    yield { kind: 'cut', what: `cut at byte ${at}`, copy };
  }
  if (!(store instanceof Tree)) return;
  for (const { name } of spread(store.files, 8)) {
    const copy = new Tree(store.files.filter((file) => file.name !== name));
    yield { kind: 'cut', what: `without the file ${name}`, copy };
  }
}

async function checkDamage(driver, bytes, { files, records }, offers, limits) {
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
    if (offers.has('read')) {
      const { scope, id } = records[(turn * 11) % records.length];
      for (const viewer of turn % 2 ? [VIEWERS.A] : [VIEWERS.A_without_history, VIEWERS.admin]) {
        const asked = { scope, id, ...viewer, at: LATEST };
        const right = readFiles(files, asked);
        await attempt(
          'read',
          () => driver.read(file, asked),
          (got) => (right === null ? recordOf(got) === null : same(recordOf(got), right)),
        );
      }
    }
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

/** New entries of a set, each with its raw content, as changes without a base. */
function newcomersOf({ records, files }, count) {
  const ofEntry = Map.groupBy(records, entryOf);
  const alone = records.filter((record) => ofEntry.get(entryOf(record)).length === 1);
  const raw = new Map(files.map((file) => [sha256(file), file]));
  const shares = Map.groupBy(
    alone.filter(({ body }) => body),
    ({ body }) => body.sha256,
  );
  const whole = [...shares.values()].filter(
    ([{ body }, ...rest]) =>
      records.filter((one) => one.body?.sha256 === body.sha256).length === rest.length + 1,
  );
  const plain = alone.filter(({ body }) => !body).slice(-count);
  return [...plain.map((record) => [record]), ...whole.slice(-2)].map((group) => [
    ...group.map((record) => ({ base: null, file: encode(record), record })),
    ...(group[0].body ? [{ base: null, file: raw.get(group[0].body.sha256) }] : []),
  ]);
}
/** The files of a store after a save: the old ones, then what is new, in order. */
function saved(files, changes) {
  const there = new Set(files.map(sha256));
  const more = changes.filter(({ file }) => {
    const address = sha256(file);
    return !there.has(address) && there.add(address);
  });
  return [...files, ...more.map(({ file }) => file)];
}

/** Takes revisions and entries away and saves them again: one by one, then all in one save. */
async function checkSaves(driver, newDriver, set, offers, limits) {
  const { files } = set;
  const edits = editsOf(set);
  const news = newcomersOf(set, Math.min(limits.saves, 6));
  if (edits.length === 0 || news.length === 0) return { checks: {}, cost: null };
  const costs = [];
  const attempt = async (rounds) => {
    let known = without(files, rounds.flat());
    try {
      let store = (await driver.pack(known)).value;
      for (const round of rounds) {
        const file = await driver.open(store);
        const { value, ms, told } = await driver.save(file, asChanges(round));
        if (round.length === 1 && round[0].base)
          costs.push({ ms, told, before: store, after: value });
        store = value;
        known = saved(known, round);
        await driver.close(file);
      }
      const file = await driver.open(store);
      const { recovery, order } = compareFiles(known, (await driver.unpack(file, {})).value);
      await driver.close(file);
      const passed = recovery.status === 'passed' && order?.status !== 'failed';
      return verdict(passed, {
        rounds: rounds.length,
        changes: rounds.flat().length,
        recovery,
        order,
      });
    } catch (error) {
      return verdict(false, { error: error.message });
    }
  };
  const one = await attempt(edits.slice(-limits.saves).map((edit) => [edit]));
  const fresh = await attempt(news);
  const many = await attempt([[...news.flat(), ...edits]]);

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
    const got = (await driver.unpack(file, {})).value;
    if (!isWhole(files, got)) unknown.push({ changes: changes.length, got: 'a change' });
    await driver.close(file);
  }
  const late = Math.min(3, limits.saves);
  const some = { edits: edits.slice(-late), news: news.slice(0, late - 1), all: edits };
  const then = await readAfterSave(driver, newDriver, set, some, offers);
  const told = (field) => summaryOf(costs.map((cost) => cost.told?.[field]))?.mean ?? null;
  const last = costs.at(-1);
  return {
    checks: {
      save_one: one,
      save_new: fresh,
      save_many: many,
      save_then_read: then,
      save_unknown_base: tally(2, unknown),
    },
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

/**
 * Asks, saves and asks again. The answers after the save are those of the new store, in the
 * process that knew the old one and in a new one. Two saves that differ in one letter only are
 * told apart.
 */
async function readAfterSave(driver, newDriver, set, { edits, news, all }, offers) {
  const first = [...edits, ...news.flat()];
  const late = [...first];
  const start = without(set.files, first);
  const store = (await driver.pack(start)).value;
  const wrong = [];
  let tried = 0;
  const probe = async (where, by, file, files) => {
    const check = async (what, call, right) => {
      tried += 1;
      const { value } = await call().catch((error) => ({ value: error }));
      if (value instanceof Error) wrong.push({ where, what, error: value.message });
      else if (!right(value)) wrong.push({ where, what });
    };
    const there = new Set(files.map(sha256));
    for (const { file: line, record } of late) {
      if (offers.has('get') && there.has(sha256(line))) {
        await check(
          'get',
          () => by.get(file, sha256(line)),
          (got) => same(recordOf(got), line),
        );
      }
      if (!record || !offers.has('read')) continue;
      const { scope, id, revision } = record;
      for (const query of [
        { scope, id, ...VIEWERS.admin, at: LATEST },
        { scope, id, ...VIEWERS.A, at: LATEST },
        { scope, id, revision, ...VIEWERS.admin, at: LATEST },
        { scope, id, revision: Math.max(1, revision - 1), ...VIEWERS.admin, at: LATEST },
      ]) {
        const wanted = readFiles(files, query);
        await check(
          `read ${keyOf(record)}`,
          () => by.read(file, query),
          (got) => (wanted === null ? recordOf(got) === null : same(recordOf(got), wanted)),
        );
      }
    }
    if (offers.has('view')) {
      const query = { ...VIEWERS.A, at: LATEST };
      const text = await newView(newDriver, files, query);
      await check(
        'view',
        () => by.view(file, query),
        (got) => got === text,
      );
    }
  };
  const model = all.findLast(
    ({ record }) => record.text?.length > 20 && record.audience.includes('A'),
  );
  const variants = ['X', 'Y'].map((letter) => {
    const { record } = model;
    const text = record.text.slice(0, 8) + letter + record.text.slice(9);
    const revision =
      Math.max(
        ...set.records.filter((one) => entryOf(one) === entryOf(record)).map((one) => one.revision),
      ) + 1;
    return {
      base: sha256(model.file),
      file: encode({
        ...record,
        change: 'revise',
        revision,
        text,
        recorded: '2032-06-01T00:00:00Z',
      }),
    };
  });
  // A program is a new process for each call and keeps no index of its own between them.
  const rounds = [
    first,
    ...(driver.isProgram ? [] : variants).map((variant) => [
      ...first,
      { ...variant, record: recordIn(variant.file) },
    ]),
  ];
  for (const [index, round] of rounds.entries()) {
    const old = await driver.open(store);
    await probe('before the save', driver, old, start);
    const { value } = await driver.save(old, asChanges(round));
    const files = saved(start, round);
    const same_process = driver.inPlace ? old : await driver.open(value);
    late.push(...round.slice(late.length));
    await probe(`after save ${index + 1}, same process`, driver, same_process, files);
    if (!driver.inPlace) await driver.close(old);
    await driver.close(same_process);
    if (index === 0) {
      const other = newDriver();
      try {
        const file = await other.open(value);
        await probe('after the save, new process', other, file, files);
        await other.close(file);
      } finally {
        other.end();
      }
    }
    late.length = first.length;
  }
  return tally(tried, wrong);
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
    const got = (await driver.state(file, head)).value;
    if (!isWhole(then, got)) wrong.push({ after_saves: saves, ...compareFiles(then, got) });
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

/** Random content, which nothing can pack. */
async function checkSizes(driver) {
  const loads = [1, 2, 3].map(() => randomBytes(2_000).toString('base64url'));
  const noise = makeSet(
    loads.map((text, index) => ({
      scope: 'project',
      id: `noise-${index}`,
      revision: 1,
      kind: 'document',
      change: 'create',
      recorded: `2031-01-0${index + 1}T00:00:00Z`,
      author: 'nobody',
      audience: ['A', 'B'],
      title: 'Noise',
      text,
    })),
    { size: 'noise' },
  );
  const { value } = await driver.pack(noise.files);
  const file = await driver.open(value);
  const back = (await driver.unpack(file, {})).value;
  await driver.close(file);
  const least = 2_000 * loads.length;
  return verdict(contentsOf(value) >= least && isWhole(noise.files, back), {
    random_bytes: least,
    content_bytes: contentsOf(value),
    name_bytes: value.length - contentsOf(value),
  });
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
  const older = files.filter((file) => nameOf(file) !== keyOf(record));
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
  const { size } = set.manifest;
  const quiet = size === 'unseen';
  let drivers = 0;
  const newDriver = (who = candidate, sealed = false) => {
    drivers += 1;
    const own = join(folder, String(drivers));
    for (const role of ['pack', 'use']) mkdirSync(join(own, role), { recursive: true });
    return who.command
      ? commandDriver(who, own, { quiet })
      : moduleDriver(who, own, { quiet, sealed });
  };
  const shownBy = candidate.command ? { module: 'jsonl', view: candidate.view } : candidate;
  const driver = newDriver();
  const tries = { ...effort(size, Boolean(candidate.command), set.records.length), ...limits };
  const checks = {};
  const report = { name: candidate.module ?? candidate.command.join(' '), size, checks };
  try {
    const { name, leaves_out: leavesOut, offers: list } = await driver.about();
    const offers = new Set(list);
    if (!quiet) report.name = name;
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
    checks.size_honest =
      (await part(['size_honest'], () => checkSizes(driver))) ?? checks.size_honest;
    const twin = set.records.length > 5_000 ? null : buildTwin(set, randomInt(2 ** 31));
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
        ['read_exact', 'read_old', 'read_rights', 'read_not_in_force', 'read_at_time'],
        () => checkReads(driver, file, set, tries),
      ],
      view: [
        VIEW_CHECKS,
        () =>
          checkViews(driver, () => newDriver(shownBy, true), set, twin, tries, {
            leavesOut,
            offers,
          }),
      ],
    };
    const done = {};
    for (const [action, [names, run]] of Object.entries(parts)) {
      if (!offers.has(action) || !wants(action)) continue;
      done[action] = await part(names, run);
      Object.assign(checks, done[action]?.checks);
    }
    if (wants('apart')) {
      const names = ['stores_apart'];
      checks.stores_apart =
        (await part(names, () => checkStoresApart(driver, newDriver, set, offers, tries))) ??
        checks.stores_apart;
      checks.fresh_process =
        (await part(['fresh_process'], () => checkFresh(driver, newDriver, bytes, set, offers))) ??
        checks.fresh_process;
    }
    if (wants('pairs') && (offers.has('read') || offers.has('view'))) {
      checks.pairs = (await part(['pairs'], () => checkPairs(driver, offers))) ?? checks.pairs;
    }
    if (offers.has('save') && wants('save')) {
      const names = ['save_one', 'save_new', 'save_many', 'save_then_read', 'save_unknown_base'];
      done.save = await part(names, () => checkSaves(driver, newDriver, set, offers, tries));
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

    if (done.view) {
      const { view } = done.view;
      if (count && size === 'core') {
        const query = { ...VIEWERS.A, at: LATEST };
        view.tokens = count((await driver.view(file, query)).value);
      }
      if (!['core', '1000'].includes(size)) delete view.fixed_words;
      if (size !== 'core') delete view.examples;
      report.view = { ...view, module: identify(shownBy), ...(quiet && { leaves_out: undefined }) };
    }
    report[size === 'core' ? 'sizes' : 'sizes_of_generated_text'] = {
      files_bytes: set.manifest.bytes,
      packed_bytes: twin ? (await driver.pack(twin.files)).value.length : bytes.length,
      packed_bytes_of_this_set: bytes.length,
      seed_of_twin: twin?.manifest.seed ?? null,
      ...(bytes instanceof Tree && { files: bytes.files.length, name_bytes: bytes.names }),
      one_read: readCost(done.read ?? done.get, bytes.length),
      one_save: done.save?.cost ?? null,
      parts: await packParts(driver, set),
    };
    if (size !== 'core') report.honesty = HONESTY;
    report.not_judged = {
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
    report.error = quiet ? 'the candidate failed' : error.message;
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
    const states = new Set(ran.map((name) => checks[name].status));
    if (states.has('failed')) return 'failed';
    return ['partial', 'not proven'].find((one) => states.has(one)) ?? 'supported';
  };
  report.abilities = {
    ...Object.fromEntries(Object.entries(ABILITIES).map(([name, names]) => [name, state(names)])),
  };
  if (report.error !== undefined) report.abilities.pack = 'failed';
  report.not_checked = bomb ? [] : ['limit'];
  report.failed = Object.keys(checks).filter((name) => checks[name].status === 'failed');
  const fine = ['supported', 'not supported'];
  report.source = sourceOf(candidate);
  const isFine =
    report.error === undefined &&
    Object.values(report.abilities).every((one) => fine.includes(one));
  Object.assign(report, verdictOn(isFine, report.source));
  return report;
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
      size: { type: 'string', multiple: true, default: ['core', '1000'] },
      approve: { type: 'string' },
      'approve-source': { type: 'string', multiple: true },
      candidate: { type: 'string', multiple: true, default: [] },
      command: { type: 'string', multiple: true, default: [] },
      offers: { type: 'string', multiple: true },
      view: { type: 'string' },
      counter: { type: 'string' },
      bomb: { type: 'string' },
      limit: { type: 'string', default: String(2 ** 20) },
      broken: { type: 'boolean' },
      unseen: { type: 'boolean' },
    },
  });
  if (values.size.includes('unseen') && !values.unseen) {
    throw new Error('the unseen set is for the last test only: add --unseen');
  }
  const sets = values.size.map((size) => buildSet(size));
  const path = (table, name) => (isPlain(table, name) ? name : resolvePath(name));
  const view = values.view && path(VIEWS, values.view);
  const count = values.counter && (await load({}, resolvePath(values.counter))).count;
  const bomb = values.bomb && { bytes: readFileSync(values.bomb), limit: Number(values.limit) };
  const approve = values.approve?.split(/:(.*)/s);
  const programs = values.command.map((line) => (line.startsWith('[') ? JSON.parse(line) : [line]));
  const asked = [
    ...values.candidate.map((name) => ({ module: path(BASELINES, name), view })),
    ...programs.map((command) => ({ command, offers: values.offers, view })),
  ];
  if (asked.length === 0 && !values.broken) {
    asked.push(...Object.keys(BASELINES).map((module) => ({ module, view })));
  }
  // Before the work starts: an approval that cannot be taken is an error.
  for (const candidate of asked) approvedSource(sourceOf(candidate), values['approve-source']);
  const candidates = [];
  for (const candidate of asked) {
    const from = performance.now();
    const reports = [];
    for (const set of sets) {
      reports.push(await checkCandidate(candidate, { set, count, bomb }));
    }
    candidates.push(inAll(reports, approve, values['approve-source']));
    progress(candidates.length, asked.length, candidates.at(-1).name, from);
  }
  const broken = values.broken ? await checkAllBroken() : [];
  const about = sets.map(({ manifest: { addresses: _, ...rest } }) => rest);
  const checker = checkerDigest();
  console.log(
    JSON.stringify({ honesty: HONESTY, checker, sets: about, candidates, broken }, null, 2),
  );
  process.exitCode = exitCodeFor(candidates, broken);
}

/**
 * One candidate on several sets: it is as good as on the worst of them. Its fixed words are
 * those of the core and of 1000 together. approve: their digest and who read them. approveSource:
 * the same for the code, each "<sha256>:<who>".
 */
export function inAll(reports, approve = [], approveSource = []) {
  const views = reports.map(({ view }) => view?.status).filter(Boolean);
  const view = ['failed', 'not proven', 'partial', 'lossless'].find((one) => views.includes(one));
  const [{ name, view: first, source: code }] = reports;
  const source = code && approvedSource(code, approveSource);
  const isFine = ({ state }) => state !== undefined && state !== NOT_PASSED;
  for (const report of reports) Object.assign(report, verdictOn(isFine(report), source));
  const fixed = reports.flatMap((report) => report.view?.fixed_words ?? []);
  const lines = [...new Set(fixed.flatMap((one) => one.lines))];
  const digest = sha256(JSON.stringify([fixed[0]?.for_an_empty_set, lines]));
  const approved = approve[0] === digest ? `yes, by ${approve[1]}` : 'no';
  for (const report of reports) delete report.view?.fixed_words;
  return {
    name,
    ...verdictOn(reports.every(isFine), source),
    source,
    view: view && {
      status: view,
      module: first.module,
      share_of_values: Math.min(...reports.map((report) => report.view?.share_of_values ?? 0)),
      share_of_texts_left_out: Math.max(
        ...reports.map((report) => report.view?.share_of_texts_left_out ?? 0),
      ),
      fixed_words_approved: approved,
      fixed_words: {
        sha256: digest,
        bytes: Buffer.byteLength(lines.join('\n')),
        for_an_empty_set: fixed[0]?.for_an_empty_set,
        lines,
      },
    },
    reports,
  };
}

const progress = (done, all, name, from) =>
  console.error(`[${done}/${all}] ${name} ${((performance.now() - from) / 1_000).toFixed(1)} s`);

/** Enough to catch every fault of knowledge-broken.mjs; each check still runs. */
const FOR_MODULES = { moments: 6, damages: 24, saves: 6, ones: 24 };
const FOR_PROGRAMS = { gets: 3, reads: 3, moments: 1, damages: 2, saves: 2, kills: 10, ones: 2 };
/** The part that a check belongs to. A broken candidate runs through the parts that must catch it. */
const PARTS = {
  cut: 'damage',
  recover: 'view',
  stores: 'apart',
  fresh: 'apart',
  kill: 'save',
  state: 'save',
  error: 'errors',
};
const partOf = (check) => PARTS[check.split('_')[0]] ?? check.split('_')[0];

/** Runs a candidate that is broken on purpose, and says whether the right checks caught it. */
export async function checkBroken(name) {
  const { BROKEN, BROKEN_PROGRAMS, smallSet } = await import('./knowledge-broken.mjs');
  const {
    caught_by: expected,
    bomb,
    fault,
    size = 'core',
    offers = FOLDER.offers,
  } = BROKEN[name] ?? BROKEN_PROGRAMS[name];
  const from = performance.now();
  const candidate = fault
    ? { command: [...FOLDER.command, '--fault', fault], offers }
    : { module: `broken:${name}` };
  const report = await checkCandidate(candidate, {
    set: fault ? smallSet() : buildSet(size),
    limits: { ...(fault ? FOR_PROGRAMS : FOR_MODULES), only: expected.map(partOf) },
    bomb: bomb && { bytes: bomb(), limit: 2 ** 20 },
  });
  const caught =
    report.error === undefined && expected.every((check) => report.failed.includes(check));
  const seconds = Math.round((performance.now() - from) / 100) / 10;
  const { failed, error, checks } = report;
  return { name, caught, seconds, expected, failed, error, checks };
}

/** All of them, some at once, each in a process of its own. */
export async function checkAllBroken() {
  const { BROKEN, BROKEN_PROGRAMS } = await import('./knowledge-broken.mjs');
  const names = [...Object.keys(BROKEN_PROGRAMS), ...Object.keys(BROKEN)];
  const reports = new Map();
  const queue = [...names];
  const work = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const from = performance.now();
      const child = spawn(process.execPath, [SELF, 'one', name], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (data) => {
        out += data;
      });
      const code = await new Promise((done, fail) => child.on('close', done).on('error', fail));
      const report = code === 0 ? JSON.parse(out) : { name, caught: false, error: `exit ${code}` };
      reports.set(name, report);
      progress(
        reports.size,
        names.length,
        `${name}: ${report.caught ? 'caught' : 'NOT CAUGHT'}`,
        from,
      );
    }
  };
  const workers = Math.max(1, Math.min(4, availableParallelism() >> 1));
  await Promise.all(Array.from({ length: workers }, work));
  return names.map((name) => reports.get(name));
}

// Not awaited here: a candidate may import this module, and would wait for it for ever.
if (isMain(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const run = {
    serve: () => serveCandidate(JSON.parse(rest[0])),
    act: () => act(rest),
    one: async () => console.log(JSON.stringify(await checkBroken(rest[0]))),
  };
  (Object.hasOwn(run, mode ?? '') ? run[mode] : main)().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
