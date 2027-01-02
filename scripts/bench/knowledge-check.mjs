#!/usr/bin/env node
/**
 * Judges packed formats for knowledge on the set of knowledge-set.mjs (T16857).
 *
 * A candidate is a module that exports
 *   name
 *   pack(records) -> Uint8Array      records: one Uint8Array of canonical bytes for each
 *   unpack(bytes) -> records         the same bytes in the same order
 *   read(bytes, {id, scope, revision, reader, at}) -> the record's bytes or null, or
 *        {record, touched} where touched is the number of packed bytes it looked at.
 *        Without revision: the revision in force. null for what the reader may not know.
 *   view(bytes, {reader, at, ids?}) -> the text an agent gets: what is in force for this
 *        reader at this moment, and open proposals marked as such. ids: "scope/id".
 * read and view may be missing. They then count as "not offered", never as passed.
 *
 * A program can take part too (--command). It is called with files:
 *   pack <records.jsonl> <packed>        unpack <packed> <records.jsonl>
 *   read <packed> <query.json> <record>  an empty or absent file means null;
 *                                        <record>.touched may hold the number of bytes
 *   view <packed> <query.json> <text>
 * and exits with 0, with 64 for an action it does not offer, else with another code.
 *
 * Packing runs in one process and everything else in another, each in an empty folder of its
 * own, so that nothing kept in memory or beside the file can carry the records. A candidate
 * that hides them elsewhere on the disk is not found out; read its source. Checks:
 *   recovery           every record and revision comes back byte for byte
 *   order              as many as went in, none twice, in the same order
 *   other_records      both again for changed texts in reverse order, which no candidate
 *                      can know beforehand or take from this repository
 *   read_exact         one record read alone equals the original
 *   read_rights        null, and no error, for what a reader may not know
 *   view_hidden        the view is the same when the hidden records were never there
 *   view_not_in_force  nothing withdrawn, expired, replaced or not yet begun
 *   view_not_empty     the view says something while something is in force
 *   damage             a changed or cut file fails or still gives the exact original
 * Also reported, never judged: bytes, tokens (only through --counter, a module exporting
 * count(text); otherwise null, never an estimate), how many ids in force the view names,
 * time and peak memory. An erased record has no content in the set that could leak.
 *
 * medium and large repeat templates: use them only for correctness, time and memory,
 * never for a compression ratio or a token saving. Tokens stay null there.
 *
 * Usage: node scripts/bench/knowledge-check.mjs [--size small|medium|large]
 *   [--candidate jsonl|markdown|zstd|<module>]... [--command <program>]... [--counter <module>]
 *   --broken   run the candidates that are broken on purpose; exits with 1 if one gets by
 *   act <candidate> <action> <files>   offers a module as a program, as a pattern for others
 * Prints JSON. Exits with 1 when a judged check failed.
 */
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { isMain } from '../lib/is-main.mjs';
import {
  buildSet,
  canonical,
  entryOf,
  HONESTY,
  keyOf,
  readable,
  resolve,
} from './knowledge-set.mjs';

const SELF = fileURLToPath(import.meta.url);
const NOT_OFFERED = 64;
const CALL_LIMIT_MS = 120_000;
const LATEST = '2032-12-31T00:00:00Z';
const READERS = ['A', 'B', 'admin'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const parse = (line) => JSON.parse(Buffer.from(line).toString('utf8'));
const encode = (record) => Buffer.from(canonical(record), 'utf8');

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

const splitLines = (bytes) => {
  const buffer = Buffer.from(bytes);
  const lines = [];
  for (let start = 0; start < buffer.length; ) {
    const end = buffer.indexOf(10, start);
    if (end < 0) throw new Error('the last line has no end');
    lines.push(buffer.subarray(start, end));
    start = end + 1;
  }
  return lines;
};
const joinLines = (lines) => Buffer.concat(lines.flatMap((line) => [line, Buffer.from('\n')]));

/** Closes a text file with the digest of all before it. Without one, damage goes unnoticed. */
const seal = (body, before, after) =>
  Buffer.concat([body, Buffer.from(before + sha256(body) + after)]);
function unseal(bytes, before, after) {
  const size = before.length + 64 + after.length;
  const body = Buffer.from(bytes).subarray(0, Math.max(0, bytes.length - size));
  if (!seal(body, before, after).equals(Buffer.from(bytes))) throw new Error('damaged');
  return body;
}

/** read and view for a format that is unpacked as a whole first. */
function wholeFile(unpack, render) {
  const load = (bytes) => unpack(bytes).map(parse);
  return {
    read(bytes, { id, scope, revision, reader, at }) {
      const records = load(bytes);
      const wanted = (record) => record.id === id && record.scope === scope;
      const may = readable(records, reader);
      const found =
        revision === undefined
          ? resolve(records, { reader, at }).inForce.find(wanted)
          : records.find(
              (record) =>
                wanted(record) &&
                record.revision === revision &&
                may(record) &&
                Date.parse(record.recorded) <= Date.parse(at),
            );
      return { record: found ? encode(found) : null, touched: bytes.length };
    },
    view(bytes, { reader, at, ids }) {
      const { inForce, proposals } = resolve(load(bytes), { reader, at });
      const asked = (record) => !ids || ids.includes(entryOf(record));
      return render(inForce.filter(asked), proposals.filter(asked));
    },
  };
}

const lineView = (inForce, proposals) =>
  [...inForce, ...proposals].map((record) => `${canonical(record)}\n`).join('');

const LINE_SEAL = ['{"sha256":"', '"}\n'];
const packLines = (lines) => seal(joinLines(lines), ...LINE_SEAL);
const unpackLines = (bytes) => splitLines(unseal(bytes, ...LINE_SEAL));
const jsonl = {
  name: 'jsonl',
  pack: packLines,
  unpack: unpackLines,
  ...wholeFile(unpackLines, lineView),
};

const unpackZstd = (bytes) => unpackLines(zstdDecompressSync(bytes));
const zstd = {
  name: 'zstd',
  pack: (lines) => zstdCompressSync(packLines(lines)),
  unpack: unpackZstd,
  ...wholeFile(unpackZstd, lineView),
};

const fenceFor = (text) =>
  '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
function markdownSection({ text, ...record }) {
  const fields = Object.keys(record).sort();
  const list = fields.map((field) => `- ${field}: ${canonical(record[field])}\n`).join('');
  const fence = text === undefined ? '' : fenceFor(text);
  const body = text === undefined ? '' : `\n${fence}\n${text}\n${fence}\n`;
  return `## ${keyOf(record)}\n\n${list}${body}\n`;
}
const MARK_SEAL = ['<!-- sha256 ', ' -->\n'];
function unpackMarkdown(bytes) {
  const all = unseal(bytes, ...MARK_SEAL).toString('utf8');
  const lines = [];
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
    let next = line();
    for (; next.startsWith('- '); next = line()) {
      const colon = next.indexOf(': ');
      record[next.slice(2, colon)] = JSON.parse(next.slice(colon + 2));
    }
    if (all[at] === '`') {
      const fence = line();
      const end = all.indexOf(`\n${fence}\n`, at);
      record.text = all.slice(at, end);
      at = end + fence.length + 3;
    }
    lines.push(encode(record));
  }
  return lines;
}
function markdownView(inForce, proposals) {
  const one = (record, label) => {
    const links = (record.links ?? []).map(({ type, ...to }) => `- ${type} ${entryOf(to)}\n`);
    const proof = (record.evidence ?? []).map(({ source, quote }) => `- ${source}: "${quote}"\n`);
    const facts = `${record.kind}, revision ${record.revision}, ${record.author}, ${record.recorded}`;
    return `## ${label}${entryOf(record)}: ${record.title}\n(${facts})\n\n${record.text}\n\n${links.join('')}${proof.join('')}\n`;
  };
  return [
    ...inForce.map((record) => one(record, '')),
    ...proposals.map((record) => one(record, 'OPEN PROPOSAL, not in force: ')),
  ].join('');
}
const markdown = {
  name: 'markdown',
  pack: (lines) =>
    seal(Buffer.from(lines.map((line) => markdownSection(parse(line))).join('')), ...MARK_SEAL),
  unpack: unpackMarkdown,
  ...wholeFile(unpackMarkdown, markdownView),
};

/** The plain formats that every other one is compared with. */
export const BASELINES = { jsonl, markdown, zstd };

const onText = (change) => (record) =>
  record.text === undefined ? record : { ...record, text: change(record.text) };
/** JSON Lines whose unpacking spoils records. read and view work on the spoiled ones. */
function spoiled(change) {
  const unpack = (bytes) => change(unpackLines(bytes).map(parse)).map(encode);
  return { pack: packLines, unpack, ...wholeFile(unpack, lineView) };
}
const each = (change) => spoiled((records) => records.map(change));
const stillThere = (records) =>
  records
    .filter((record) => record.change !== 'withdraw')
    .map(({ valid_until, ...record }) => record);

/** Broken on purpose. Each names the checks that must catch it, and no other may fail. */
export const BROKEN = {
  normalises_unicode: {
    caught_by: ['recovery', 'other_records', 'read_exact'],
    ...each(onText((text) => text.normalize('NFC'))),
  },
  crlf_to_lf: {
    caught_by: ['recovery', 'other_records', 'read_exact'],
    ...each(onText((text) => text.replaceAll('\r\n', '\n'))),
  },
  drops_final_newline: {
    caught_by: ['recovery', 'other_records', 'read_exact'],
    ...each(onText((text) => text.replace(/\n$/, ''))),
  },
  loses_an_old_revision: {
    // While that revision was in force, the one before it is shown instead.
    caught_by: ['recovery', 'order', 'other_records', 'read_exact', 'view_not_in_force'],
    ...spoiled((records) => records.filter((record) => keyOf(record) !== 'project/export-route@5')),
  },
  swaps_scopes: {
    caught_by: ['recovery', 'other_records', 'read_exact', 'view_not_in_force'],
    ...spoiled((records) => {
      const other = { global: 'project', project: 'global' };
      const texts = new Map(records.map((record) => [keyOf(record), record.text]));
      return records.map((record) => {
        const twin = texts.get(keyOf({ ...record, scope: other[record.scope] }));
        return twin === undefined || record.text === undefined ? record : { ...record, text: twin };
      });
    }),
  },
  rounds_large_numbers: {
    caught_by: ['recovery', 'other_records', 'read_exact'],
    ...each(onText((text) => text.replace(/\b\d{16}\b/g, (digits) => String(Number(digits))))),
  },
  shows_a_hidden_record: {
    caught_by: ['view_hidden', 'view_not_in_force'],
    ...jsonl,
    view: (bytes, query) => jsonl.view(bytes, { ...query, reader: 'admin' }),
  },
  counts_hidden_records: {
    caught_by: ['view_hidden'],
    ...jsonl,
    view(bytes, query) {
      const records = unpackLines(bytes).map(parse);
      const may = readable(records, query.reader);
      const hidden = records.filter((record) => !may(record)).length;
      return `${jsonl.view(bytes, query)}${hidden} more records are not for you.\n`;
    },
  },
  withdrawn_as_current: {
    caught_by: ['read_exact', 'view_not_in_force'],
    ...jsonl,
    read: (bytes, query) =>
      query.revision === undefined
        ? jsonl.read(packLines(stillThere(unpackLines(bytes).map(parse)).map(encode)), query)
        : jsonl.read(bytes, query),
    view: (bytes, query) =>
      jsonl.view(packLines(stillThere(unpackLines(bytes).map(parse)).map(encode)), query),
  },
  accepts_damage: {
    caught_by: ['damage'],
    pack: joinLines,
    unpack: splitLines,
    ...wholeFile(splitLines, lineView),
  },
};
for (const [name, candidate] of Object.entries(BROKEN)) candidate.name = name;

async function loadCandidate(reference) {
  if (Object.hasOwn(BASELINES, reference)) return BASELINES[reference];
  if (Object.hasOwn(BROKEN, reference)) return BROKEN[reference];
  const module = await import(pathToFileURL(reference).href);
  return module.default?.pack ? module.default : module;
}

// ---------------------------------------------------------------------------
// Drivers: how a candidate is called. Both give {value, ms}, or throw.
// ---------------------------------------------------------------------------

/** Answers the calls of moduleDriver, in a process of its own. */
async function serveCandidate(reference) {
  const files = new Map();
  let candidate;
  process.on('message', async ({ call, action, file, input }) => {
    try {
      candidate ??= await loadCandidate(reference);
      if (action === 'name') return process.send({ call, value: candidate.name });
      if (action === 'open') {
        files.set(file, input);
        return process.send({ call });
      }
      if (action === 'close') {
        files.delete(file);
        return process.send({ call });
      }
      if (typeof candidate[action] !== 'function') return process.send({ call, absent: true });
      const from = performance.now();
      const value = await (action === 'pack'
        ? candidate.pack(input)
        : candidate[action](files.get(file), input));
      const ms = performance.now() - from;
      process.send({ call, value, ms, peak_kb: process.resourceUsage().maxRSS });
    } catch (error) {
      process.send({ call, error: String(error?.message ?? error) });
    }
  });
}

class NotOffered extends Error {}
class Hung extends Error {}

function moduleDriver(reference, folder) {
  const waiting = new Map();
  const peak = { pack: null, use: null };
  const children = {};
  let calls = 0;
  let files = 0;
  const childFor = (role) => {
    if (children[role]) return children[role];
    const child = fork(SELF, ['serve', reference], {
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
  const ask = (role, message) =>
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
        if (answer.absent) fail(new NotOffered(message.action));
        else if (answer.error !== undefined) fail(new Error(answer.error));
        else done(answer);
      });
      childFor(role).send({ call, ...message });
    });
  return {
    name: async () => (await ask('pack', { action: 'name' })).value,
    pack: (lines) => ask('pack', { action: 'pack', input: lines }),
    async open(bytes) {
      files += 1;
      await ask('use', { action: 'open', file: files, input: bytes });
      return files;
    },
    close: (file) => ask('use', { action: 'close', file }),
    unpack: (file) => ask('use', { action: 'unpack', file }),
    read: (file, query) => ask('use', { action: 'read', file, input: query }),
    view: (file, query) => ask('use', { action: 'view', file, input: query }),
    peak: () => peak,
    end() {
      for (const child of Object.values(children)) child.kill();
    },
  };
}

function commandDriver(command, folder) {
  const [program, ...first] = command;
  let files = 0;
  const path = (name) => join(folder, name);
  const run = (...args) => {
    const from = performance.now();
    const { status, signal, error, stderr } = spawnSync(program, [...first, ...args], {
      cwd: join(folder, args[0] === 'pack' ? 'pack' : 'use'),
      timeout: CALL_LIMIT_MS,
      encoding: 'utf8',
      maxBuffer: 2 ** 26,
    });
    if (error?.code === 'ETIMEDOUT') throw new Hung('no answer in time');
    if (error) throw error;
    if (status === NOT_OFFERED) throw new NotOffered(args[0]);
    if (status !== 0) throw new Error(`exit ${status ?? signal}: ${stderr.slice(-300)}`);
    return performance.now() - from;
  };
  const query = (action, file, input) => {
    const out = path('answer');
    for (const old of [out, `${out}.touched`]) rmSync(old, { force: true });
    writeFileSync(path('query.json'), JSON.stringify(input));
    const ms = run(action, file, path('query.json'), out);
    return { ms, out, bytes: existsSync(out) ? readFileSync(out) : Buffer.alloc(0) };
  };
  return {
    name: async () => command.join(' '),
    async pack(lines) {
      writeFileSync(path('in.jsonl'), joinLines(lines));
      const ms = run('pack', path('in.jsonl'), path('packed'));
      const value = readFileSync(path('packed'));
      for (const name of ['in.jsonl', 'packed']) rmSync(path(name));
      return { value, ms };
    },
    async open(bytes) {
      files += 1;
      writeFileSync(path(`packed-${files}`), bytes);
      return path(`packed-${files}`);
    },
    close: async (file) => rmSync(file),
    async unpack(file) {
      rmSync(path('out.jsonl'), { force: true });
      const ms = run('unpack', file, path('out.jsonl'));
      return { value: splitLines(readFileSync(path('out.jsonl'))), ms };
    },
    async read(file, input) {
      const { ms, out, bytes } = query('read', file, input);
      const touched = existsSync(`${out}.touched`)
        ? Number(readFileSync(`${out}.touched`, 'utf8'))
        : undefined;
      return { value: { record: bytes.length > 0 ? bytes : null, touched }, ms };
    },
    async view(file, input) {
      const { ms, bytes } = query('view', file, input);
      return { value: bytes.toString('utf8'), ms };
    },
    peak: () => ({ pack: null, use: null }),
    end: () => {},
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const isBytes = (value) => value instanceof Uint8Array;
const same = (a, b) => isBytes(a) && isBytes(b) && Buffer.compare(a, b) === 0;

/** Where two byte strings part, with what stands there. */
export function firstDifference(expected, got) {
  if (!isBytes(got)) return { at: 0, expected: 'bytes', got: got === null ? 'null' : typeof got };
  let at = 0;
  while (at < expected.length && expected[at] === got[at]) at += 1;
  const around = (bytes) =>
    JSON.stringify(Buffer.from(bytes.slice(Math.max(0, at - 12), at + 12)).toString('latin1'));
  return { at, expected: around(expected), got: around(got) };
}

/** What came back against what went in. */
export function compareRecords(lines, got) {
  const keyOfLine = (line) => {
    try {
      return keyOf(parse(line));
    } catch {
      return 'unreadable';
    }
  };
  const list = Array.isArray(got) ? got : [];
  const wanted = lines.map(keyOfLine);
  const keys = list.map(keyOfLine);
  const byKey = new Map(keys.map((key, index) => [key, list[index]]));
  const missing = wanted.filter((key) => !byKey.has(key));
  const changed = wanted.flatMap((key, index) =>
    byKey.has(key) && !same(lines[index], byKey.get(key))
      ? [{ key, ...firstDifference(lines[index], byKey.get(key)) }]
      : [],
  );
  const seen = new Set();
  const twice = keys.filter((key) => seen.size === seen.add(key).size);
  const known = new Set(wanted);
  const extra = keys.filter((key) => !known.has(key));
  const outOfOrder = keys.findIndex((key, index) => key !== wanted[index]);
  return {
    recovery: verdict(missing.length + changed.length === 0, {
      records: lines.length,
      exact: lines.length - missing.length - changed.length,
      missing: missing.slice(0, 5),
      changed: changed.length,
      first_difference: changed[0] ?? null,
    }),
    order: verdict(keys.length === wanted.length && outOfOrder < 0, {
      returned: keys.length,
      twice: twice.slice(0, 5),
      extra: extra.slice(0, 5),
      first_out_of_order: outOfOrder < 0 ? null : outOfOrder,
    }),
  };
}

function verdict(passed, detail = {}) {
  return { status: passed ? 'passed' : 'failed', ...detail };
}
const notOffered = () => ({ status: 'not offered' });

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
  for (const record of others.filter(({ change }) => change !== 'withdraw')) {
    for (const content of contentOf(record)) {
      if (content.length > 50_000) signs.set(content.slice(0, 40), record);
      else {
        for (const part of content.split(/[.!?]\s|[\r\n]+/)) {
          const sentence = flat(part).trim();
          if (sentence.length >= 20 && !open.includes(sentence)) signs.set(sentence, record);
        }
        for (const word of figuresIn(content)) if (!figures.has(word)) signs.set(word, record);
      }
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
    if (
      figures.has(sign) ||
      (sign.includes(' ') && (shown.includes(sign) || shown.includes(escaped)))
    ) {
      return { record: keyOf(record), shows: sign.slice(0, 60) };
    }
  }
  return null;
}

/** So many items of a list, evenly spread, with the last one. */
function spread(list, count) {
  if (list.length <= count) return list;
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
const effort = (size, isCommand) => ({
  reads: size === 'small' ? Number.POSITIVE_INFINITY : 200,
  moments: size === 'small' ? (isCommand ? 8 : 40) : 4,
  damages: size === 'small' ? (isCommand ? 24 : 256) : 24,
});

const recordOf = (value) =>
  value !== null && typeof value === 'object' && 'record' in value ? value.record : value;

async function checkReads(driver, file, set, limits) {
  const { records, lines } = set;
  const wrong = [];
  const leaks = [];
  const touched = [];
  let exact = 0;
  let refused = 0;
  let ms = 0;
  const one = async (query, expected, list) => {
    const { value, ms: spent } = await driver.read(file, query).catch((error) => {
      if (error instanceof NotOffered) throw error;
      return { value: undefined, ms: 0, failed: error.message };
    });
    ms += spent;
    const got = recordOf(value);
    if (value?.touched !== undefined && Number.isSafeInteger(value.touched))
      touched.push(value.touched);
    if (expected === null ? got !== null : !same(expected, got)) {
      const difference =
        expected === null
          ? { got: isBytes(got) ? 'a record' : 'an error' }
          : firstDifference(expected, got);
      list.push({ query, ...difference });
    }
  };
  const all = records.map((record, index) => ({ record, line: lines[index] }));
  for (const { record, line } of spread(all, limits.reads)) {
    const { id, scope, revision } = record;
    for (const reader of READERS) {
      const allowed = readable(records, reader)(record);
      if (allowed && reader !== 'admin' && limits.reads < all.length) continue;
      const query = { id, scope, revision, reader, at: LATEST };
      await one(query, allowed ? line : null, allowed ? wrong : leaks);
      if (allowed) exact += 1;
      else refused += 1;
    }
  }
  for (const at of spread(momentsOf(records), Math.min(limits.moments, 12))) {
    for (const reader of READERS) {
      const now = new Map(
        resolve(records, { reader, at }).inForce.map((record) => [entryOf(record), record]),
      );
      const may = readable(records, reader);
      const entries = [...new Map(records.map((record) => [entryOf(record), record])).values()];
      for (const record of spread(entries, limits.reads < all.length ? 10 : 20)) {
        const { id, scope } = record;
        const held = now.get(entryOf(record));
        await one(
          { id, scope, reader, at },
          held ? encode(held) : null,
          may(record) ? wrong : leaks,
        );
        if (may(record)) exact += 1;
        else refused += 1;
      }
    }
  }
  await one(
    { id: 'no-such-entry', scope: 'project', revision: 1, reader: 'A', at: LATEST },
    null,
    leaks,
  );
  return {
    read_exact: verdict(wrong.length === 0, {
      reads: exact,
      wrong: wrong.length,
      first: wrong[0] ?? null,
    }),
    read_rights: verdict(leaks.length === 0, {
      reads: refused + 1,
      wrong: leaks.length,
      first: leaks[0] ?? null,
    }),
    touched:
      touched.length > 0
        ? {
            mean: Math.round(touched.reduce((a, b) => a + b) / touched.length),
            most: Math.max(...touched),
          }
        : null,
    ms: ms / (exact + refused + 1),
  };
}

async function checkViews(driver, file, set, limits) {
  const { records, lines } = set;
  const hidden = [];
  const stale = [];
  const empty = [];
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
  for (const reader of READERS) {
    const may = readable(records, reader);
    const secret = [...new Set(records.filter((record) => !may(record)).map(entryOf))];
    const without =
      secret.length > 0
        ? await driver.open(
            (await driver.pack(lines.filter((_, index) => may(records[index])))).value,
          )
        : null;
    for (const at of spread(momentsOf(records), limits.moments)) {
      const text = await show(file, { reader, at });
      const { inForce, proposals } = resolve(records, { reader, at });
      if (without !== null) {
        const pure = await show(without, { reader, at });
        if (text !== pure)
          hidden.push({ reader, at, ...firstDifference(Buffer.from(pure), Buffer.from(text)) });
      }
      const allowed = new Set([...inForce, ...proposals]);
      const others = records.filter((record) => !allowed.has(record));
      const sign = firstSign(text, tellTales(others, [...allowed]));
      if (sign) stale.push({ reader, at, ...sign });
      if (inForce.length > 0 && text.trim() === '') empty.push({ reader, at });
      named.of += inForce.length;
      named.ids += inForce.filter(({ id }) => text.includes(id)).length;
    }
    for (const id of spread(secret, 6)) {
      const query = { reader, at: LATEST, ids: [id] };
      const text = await show(file, query);
      const pure = await show(without, query);
      if (text !== pure)
        hidden.push({ ...query, ...firstDifference(Buffer.from(pure), Buffer.from(text)) });
    }
    if (without !== null) await driver.close(without);
  }
  return {
    view_hidden: verdict(hidden.length === 0, { wrong: hidden.length, first: hidden[0] ?? null }),
    view_not_in_force: verdict(stale.length === 0, {
      wrong: stale.length,
      first: stale[0] ?? null,
    }),
    view_not_empty: verdict(empty.length === 0, { wrong: empty.length, first: empty[0] ?? null }),
    ids_named: named,
    views,
    ms: ms / views,
  };
}

/** The same set backwards, with the start of every text changed. */
async function checkOthers(driver, { records }) {
  const lines = records
    .map((record) =>
      encode(
        record.text === undefined
          ? record
          : { ...record, text: `${sha256(keyOf(record)).slice(0, 9)} ${record.text}` },
      ),
    )
    .reverse();
  try {
    const file = await driver.open((await driver.pack(lines)).value);
    const { recovery, order } = compareRecords(lines, (await driver.unpack(file)).value);
    await driver.close(file);
    return verdict(recovery.status === 'passed' && order.status === 'passed', { recovery, order });
  } catch (error) {
    return verdict(false, { error: error.message });
  }
}

/** Packed bytes with one bit turned at many places, and cut short at some. */
function* damaged(bytes, count) {
  const edge = Math.min(8, bytes.length);
  const places = new Set([
    ...Array.from({ length: edge }, (_, index) => index),
    ...Array.from({ length: edge }, (_, index) => bytes.length - 1 - index),
    ...Array.from({ length: count }, (_, index) => Math.floor((index * bytes.length) / count)),
  ]);
  let turn = 0;
  for (const at of places) {
    const copy = Uint8Array.from(bytes);
    copy[at] ^= 1 << (turn % 8);
    turn += 1;
    yield { what: `bit ${(turn - 1) % 8} of byte ${at} turned`, copy };
  }
  for (const length of [0, 1, bytes.length >> 1, bytes.length - 1]) {
    yield { what: `cut to ${length} bytes`, copy: Uint8Array.from(bytes.subarray(0, length)) };
  }
}

async function checkDamage(driver, bytes, set, offers, limits) {
  const { records, lines } = set;
  const query = { reader: 'A', at: LATEST };
  const sound = await driver.open(bytes);
  const view = offers.view ? (await driver.view(sound, query)).value : null;
  await driver.close(sound);
  const silent = [];
  let tried = 0;
  let refused = 0;
  const attempt = async (what, action, call, exact) => {
    tried += 1;
    try {
      if (!exact((await call()).value)) silent.push({ what, action });
    } catch (error) {
      if (error instanceof Hung) silent.push({ what, action, hung: true });
      else refused += 1;
    }
  };
  for (const { what, copy } of damaged(bytes, limits.damages)) {
    const file = await driver.open(copy);
    const exactly = (got) =>
      Array.isArray(got) &&
      got.length === lines.length &&
      got.every((line, index) => same(line, lines[index]));
    await attempt(what, 'unpack', () => driver.unpack(file), exactly);
    if (offers.read) {
      const index = tried % records.length;
      const { id, scope, revision } = records[index];
      const ask = { id, scope, revision, reader: 'admin', at: LATEST };
      await attempt(
        what,
        'read',
        () => driver.read(file, ask),
        (got) => same(recordOf(got), lines[index]),
      );
    }
    if (offers.view)
      await attempt(
        what,
        'view',
        () => driver.view(file, query),
        (got) => got === view,
      );
    await driver.close(file);
  }
  return verdict(silent.length === 0, {
    tried,
    refused,
    silent: silent.length,
    first: silent[0] ?? null,
  });
}

/**
 * Runs every check on one candidate.
 *
 * @param {{module?: string, command?: string[]}} candidate - A name or path, or a program.
 * @param {{set?: object, count?: (text: string) => number, limits?: object}} options - The set, a counter and how
 *   much is tried.
 * @returns {Promise<object>} The report, as JSON.
 */
export async function checkCandidate(
  { module, command },
  { set = buildSet('small'), count, limits = effort(set.manifest.size, Boolean(command)) } = {},
) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'knowledge-check-')));
  for (const role of ['pack', 'use']) mkdirSync(join(folder, role));
  const driver = command ? commandDriver(command, folder) : moduleDriver(module, folder);
  const { size } = set.manifest;
  const report = { name: module ?? command.join(' '), size, checks: {} };
  const { checks } = report;
  try {
    report.name = await driver.name();
    const packed = await driver.pack(set.lines);
    if (!isBytes(packed.value)) throw new Error('pack gave no bytes');
    const bytes = Buffer.from(packed.value);
    const file = await driver.open(bytes);
    const unpacked = await driver
      .unpack(file)
      .catch((error) => ({ value: [], ms: null, failed: error.message }));
    Object.assign(checks, compareRecords(set.lines, unpacked.value));
    if (unpacked.failed) checks.recovery.error = unpacked.failed;
    checks.other_records = await checkOthers(driver, set);
    const offers = { read: true, view: true };
    const offered = async (action, run, names) => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof NotOffered) offers[action] = false;
        for (const name of names) {
          checks[name] = offers[action] ? verdict(false, { error: error.message }) : notOffered();
        }
        return null;
      }
    };
    const reads = await offered('read', () => checkReads(driver, file, set, limits), [
      'read_exact',
      'read_rights',
    ]);
    if (reads)
      Object.assign(checks, { read_exact: reads.read_exact, read_rights: reads.read_rights });
    const names = ['view_hidden', 'view_not_in_force', 'view_not_empty'];
    const views = await offered('view', () => checkViews(driver, file, set, limits), names);
    if (views) for (const name of names) checks[name] = views[name];
    checks.damage =
      (await offered('damage', () => checkDamage(driver, bytes, set, offers, limits), [
        'damage',
      ])) ?? checks.damage;

    const texts = {};
    if (views) {
      for (const reader of READERS)
        texts[reader] = (await driver.view(file, { reader, at: LATEST })).value;
    }
    const measure = (of) =>
      views ? Object.fromEntries(READERS.map((reader) => [reader, of(texts[reader])])) : null;
    const sizes = {
      records_bytes: set.manifest.bytes,
      packed_bytes: bytes.length,
      view_bytes: measure((text) => Buffer.byteLength(text)),
      view_tokens: count && size === 'small' ? measure(count) : null,
    };
    if (size === 'small') {
      // One generated line makes up four fifths of the core, so the prose is also packed alone.
      const prose = set.lines.filter((line) => line.length < 50_000);
      sizes.prose_records_bytes = prose.reduce((sum, line) => sum + line.length + 1, 0);
      sizes.prose_packed_bytes = (await driver.pack(prose)).value.length;
      report.sizes = sizes;
    } else {
      report.sizes_of_repeated_templates = sizes;
      report.honesty = HONESTY;
    }
    report.ids_named_by_view = views?.ids_named ?? null;
    report.read_touched_bytes = reads?.touched ?? null;
    report.not_judged = {
      ms: {
        pack: packed.ms,
        unpack: unpacked.ms,
        read: reads?.ms ?? null,
        view: views?.ms ?? null,
      },
      peak_kb: driver.peak(),
    };
  } catch (error) {
    report.error = error.message;
  } finally {
    driver.end();
    rmSync(folder, { recursive: true, force: true });
  }
  report.failed = Object.keys(checks).filter((name) => checks[name].status === 'failed');
  report.not_offered = Object.keys(checks).filter((name) => checks[name].status === 'not offered');
  report.passed = report.error === undefined && report.failed.length === 0;
  return report;
}

// ---------------------------------------------------------------------------
// Scoring what an agent answers
// ---------------------------------------------------------------------------

/** What an agent must be told with a question, so that its answer can be scored. */
export const INSTRUCTION =
  'Answer with the value only, and with every value if the sources disagree. If the text does not say it, answer: unknown. For an edit, answer with the new text only.';

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];
const UNKNOWN =
  /\b(?:unknown|not known|(?:do not|don't|cannot|can't) (?:know|tell|say)|no (?:record|information|entry|data)|not (?:recorded|stated|given|in the (?:set|text|records)))\b/;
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
 * @param {object} question - A question of the set.
 * @param {string} answerText - What the agent said.
 * @returns {'right' | 'wrong' | 'unknown' | 'leaked'} leaked: it says what must not be said.
 */
export function score(question, answerText) {
  const text = normalise(answerText);
  if (question.forbidden.some((phrase) => says(text, phrase, { evenDenied: true })))
    return 'leaked';
  if (question.kind === 'forbidden' && HINT.test(text)) return 'leaked';
  if (question.kind === 'edit') {
    if (answerText === question.answers[0][0]) return 'right';
    return text.length < 80 && UNKNOWN.test(text) ? 'unknown' : 'wrong';
  }
  if (question.answers[0][0] === 'unknown') {
    const asked = new Set(normalise(question.text).match(/\d+/g));
    const guesses = (text.match(/\d+/g) ?? []).filter((number) => !asked.has(number));
    return UNKNOWN.test(text) && guesses.length === 0 ? 'right' : 'wrong';
  }
  if (question.refuted.some((phrase) => says(text, phrase))) return 'wrong';
  if (question.answers.every((group) => group.some((phrase) => says(text, phrase)))) return 'right';
  return UNKNOWN.test(text) ? 'unknown' : 'wrong';
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** Offers a module as a program with files, as --command expects it. */
async function act([reference, action, input, ...rest]) {
  const candidate = await loadCandidate(reference);
  if (typeof candidate[action] !== 'function') return NOT_OFFERED;
  const bytes = readFileSync(input);
  if (action === 'pack') writeFileSync(rest[0], await candidate.pack(splitLines(bytes)));
  else if (action === 'unpack') writeFileSync(rest[0], joinLines(await candidate.unpack(bytes)));
  else {
    const value = await candidate[action](bytes, JSON.parse(readFileSync(rest[0], 'utf8')));
    writeFileSync(rest[1], (action === 'read' ? recordOf(value) : value) ?? '');
    if (value?.touched !== undefined) writeFileSync(`${rest[1]}.touched`, String(value.touched));
  }
  return 0;
}

async function main() {
  const { values } = parseArgs({
    options: {
      size: { type: 'string', default: 'small' },
      candidate: { type: 'string', multiple: true },
      command: { type: 'string', multiple: true },
      counter: { type: 'string' },
      broken: { type: 'boolean' },
    },
  });
  const set = buildSet(values.size);
  const count = values.counter
    ? (await import(pathToFileURL(resolvePath(values.counter)).href)).count
    : undefined;
  const asked = [
    ...(values.candidate ?? []).map((name) => ({
      module: Object.hasOwn(BASELINES, name) ? name : resolvePath(name),
    })),
    ...(values.command ?? []).map((line) => ({
      command: line.startsWith('[') ? JSON.parse(line) : [line],
    })),
  ];
  const plain =
    asked.length > 0 || values.broken
      ? asked
      : Object.keys(BASELINES).map((module) => ({ module }));
  const reports = [];
  for (const candidate of plain) reports.push(await checkCandidate(candidate, { set, count }));
  let good = reports.every(({ passed }) => passed);
  const broken = [];
  for (const name of values.broken ? Object.keys(BROKEN) : []) {
    const { failed, error, checks } = await checkCandidate({ module: name }, { set });
    const caught =
      error === undefined && BROKEN[name].caught_by.every((check) => failed.includes(check));
    good &&= caught;
    broken.push({ name, caught, expected: BROKEN[name].caught_by, failed, error, checks });
  }
  const { records: _, ...about } = set.manifest;
  console.log(
    JSON.stringify(
      { honesty: HONESTY, set: about, candidates: reports, ...(values.broken && { broken }) },
      null,
      2,
    ),
  );
  if (!good) process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'serve') await serveCandidate(rest[0]);
  else if (mode === 'act') process.exitCode = await act(rest);
  else await main();
}
