#!/usr/bin/env node
/**
 * store-compare — READ-ONLY comparator for two copies of a CLEO project store.
 *
 * Purpose
 * -------
 * Given store A and store B (each a SQLite file, plus optional blob and
 * attachment directories), report what differs: identity, schema, every
 * ordinary table (only-in-A keys, only-in-B keys, same-key-different-content
 * keys, and same-key-different-uid keys: two different entries) and every file
 * under the given directories. It is a measuring
 * instrument only: it never re-keys, merges, resolves, checkpoints or writes
 * to either input.
 *
 * Read-only guarantees
 * --------------------
 *   - Each database path is canonicalised (realpath) first; the canonical file
 *     is the one hashed, opened and checked for sidecars. When the supplied
 *     path was an alias (a symlink to the file), sidecars beside the alias are
 *     checked as well.
 *   - Each database is opened through a `file:` URI with `mode=ro&immutable=1`
 *     AND `{ readOnly: true }`, then `PRAGMA query_only = 1`. An immutable
 *     open takes no locks and creates no `-wal`/`-shm`/`-journal` sidecar.
 *   - Before opening and after closing, each input file is hashed (sha256) and
 *     its `-wal`/`-shm`/`-journal` sidecars are recorded (existence, size,
 *     mtime, sha256). Any change, or a sidecar that appeared, exits 3. The
 *     closing snapshot is taken after the detail artifact has been written.
 *   - The only file this tool ever creates is the `--detail` artifact, with
 *     mode 0600 and an exclusive create (it refuses to overwrite).
 *
 * Privacy
 * -------
 * The summary (stdout) carries counts, table names, column names, hashes and
 * identity only. Key values appear ONLY in the `--detail` artifact, and so do
 * the two `uid` values of a "two different entries" key. No value of any other
 * column is ever printed or written; content is represented by sha256 row
 * hashes and by the NAMES of the columns that differ. Two deliberate identity
 * exceptions, both in the summary: the `_sync_replica.replica_id` values (JSON
 * summary only) and the name of the last `__drizzle_migrations` row.
 * The detail artifact is PRIVATE: in some tables the keys are paths or names.
 * It is created owner-only (mode 0600). Progress lines (stderr) carry phase
 * names, table names and counts only.
 *
 * Reading the row classes
 * -----------------------
 *   - only-A / only-B: the row exists on one side. It was either ADDED there
 *     or DELETED on the other side; this tool cannot tell which.
 *   - two different entries: a table keyed on its PRIMARY KEY that also has a
 *     `uid` column, where one key carries a different non-NULL uid on each
 *     side. Both sides created their own entry under the same key/number. It
 *     is counted apart from "changed" and never in it. A NULL uid on either
 *     side proves nothing and stays "changed". Tables without a `uid` column
 *     (or keyed on it) cannot make the distinction.
 *   - changed: same key, same entry as far as can be told, different content.
 *
 * Limits (read these before trusting a result)
 * --------------------------------------------
 *   - An immutable open ignores the write-ahead log. A non-empty `-wal` next to
 *     an input means uncheckpointed rows are NOT compared; the run then fails
 *     closed (exit 4) and nothing is checkpointed. Compare quiescent copies.
 *   - Virtual tables, their index shadow tables, views and `sqlite_stat*` are
 *     excluded from row comparison and listed with a class and a reason (see
 *     Coverage). Their definitions still count in the schema SQL hash.
 *   - Rows are compared over the columns BOTH sides have. Columns present on
 *     one side only are reported by name and do not make a row "changed".
 *   - A table with no usable key (no shared PRIMARY KEY and no `uid`) is
 *     compared by whole-row hash: only-A / only-B, never "changed".
 *   - `uid` and NULL-containing keys need not be unique. Rows sharing a key are
 *     compared as a multiset of row hashes; the differing column names are
 *     then not attributable and are reported as undetermined.
 *   - Project identity is read from `--project-json-*` (`{schemaVersion,id,
 *     name}`). The database itself is only asked for its `_sync_replica` ids,
 *     which identify replicas, not the project: two healthy copies of one
 *     project on two devices legitimately have different replica ids.
 *   - Input directories and project.json files are fully re-hashed (sha256)
 *     after the run and after the detail file is written; any created, deleted
 *     or changed entry exits 3. With `--detail` that is three hashing passes.
 *   - A hard-linked database cannot be detected by path: a WAL beside another
 *     link name is invisible here. A link count above 1 is reported as a
 *     coverage gap (blocking under --require-complete).
 *   - The detail artifact records the input check made BEFORE it was written.
 *     The final verdict is the stdout summary and the exit code.
 *   - FTS options are read from the CREATE VIRTUAL TABLE text by a quote-aware
 *     top-level tokenizer, not SQLite's own parser; text it cannot read safely
 *     makes the table `fts-unproven`.
 *   - `--detail` must resolve (symlinked ancestors followed) outside both
 *     store copies: not an input file or sidecar path, not inside the directory
 *     holding either database, not inside an input directory. It is refused
 *     otherwise, before anything is opened.
 *   - TEXT is hashed as the UTF-8 of the decoded string, so two TEXT values
 *     that differ only in invalid UTF-8 byte sequences may hash equal.
 *
 * Coverage
 * --------
 * "No differences found" is always a statement about the compared SCOPE, which
 * the `coverage` block spells out: tables compared, tables excluded (with a
 * class, a reason and a `rebuildable` flag), which directory inventories were
 * supplied and whether project identity came from project.json.
 *
 * Nothing excluded is rebuildable unless that is proven here:
 *   - view: no stored rows. A differing definition is a schema difference
 *     (schema SQL hash), so nothing is lost by not reading it.
 *   - `sqlite_stat*`: planner statistics, rebuilt by ANALYZE.
 *   - FTS3/4/5 with no `content=` option (content-bearing): its text lives in
 *     `<name>_content`, which IS compared as an ordinary keyed table. The FTS
 *     table and its index shadow tables are then derived from compared rows
 *     (class `fts-content-compared`).
 *   - FTS with `content=<table>` (external content): rebuildable only when
 *     that table is an ordinary table compared on both sides
 *     (class `fts-external-content`).
 *   - Everything else — contentless FTS (`content=''`), an FTS whose content
 *     table is not compared on both sides, rtree and any other virtual table,
 *     and their shadow tables — is `fts-unproven` / `virtual-unproven`,
 *     `rebuildable: false`, and a coverage gap.
 * `sqlite_sequence` is compared as an ordinary table.
 *
 * A non-empty `-wal` or any `-journal` beside an input makes the comparison
 * INCOMPLETE (exit 4) whatever else was found. `--require-complete` also makes
 * every other coverage gap exit 4.
 *
 * Exit codes: 0 no differences found in the compared scope · 1 differences
 *             found · 2 usage/IO error · 3 an input changed during the run ·
 *             4 incomplete comparison (WAL/journal present, or a coverage gap
 *             under --require-complete). Precedence: 2, then 3, then 4.
 *             Exit 0 is only ever reached after the `final verdict:` line was
 *             written to stderr; `--help` compares nothing and so exits 2.
 *
 * Usage:
 *   node scripts/store-compare.mjs --a <a.db> --b <b.db>
 *     [--blobs-a <dir> --blobs-b <dir>]
 *     [--attachments-a <dir> --attachments-b <dir>]
 *     [--project-json-a <file> --project-json-b <file>] [--require-same-project]
 *     [--require-complete] [--json] [--detail <new-file>] [--max-keys <n>]
 *     [--no-run-metadata] [--progress-seconds <n>] [--help]
 *
 * @task T16824
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Report format version; bump on any change to the emitted shape. */
export const FORMAT_VERSION = 4;

/** Default cap on keys listed per class, per table, in the detail artifact. */
export const DEFAULT_MAX_KEYS = 5000;

const EXIT_IDENTICAL = 0;
const EXIT_DIFFERENT = 1;
const EXIT_USAGE = 2;
const EXIT_INPUT_CHANGED = 3;
const EXIT_INCOMPLETE = 4;

const USAGE = `store-compare — read-only comparator for two copies of a CLEO project store

Usage:
  node scripts/store-compare.mjs --a <a.db> --b <b.db> [options]

Options:
  --blobs-a <dir> --blobs-b <dir>              compare blob directories
  --attachments-a <dir> --attachments-b <dir>  compare attachment directories
  --project-json-a <file> --project-json-b <file>
                                               project identity ({schemaVersion,id,name})
  --require-same-project   exit 2 unless both project ids are known and equal
  --require-complete       exit 4 unless coverage is complete: both blob, both
                           attachment and both project.json inputs supplied, no
                           WAL/journal present, every excluded table rebuildable
  --json                   summary as JSON (default: text)
  --detail <new-file>      PRIVATE detail artifact: it lists row keys, which in
                           some tables are paths or names. Created owner-only
                           (mode 0600), never overwritten, must lie outside
                           both store copies. Do not share or commit it.
  --max-keys <n>           keys listed per class per table in the detail (default 5000)
  --no-run-metadata        omit timestamps and paths for byte-identical output
  --progress-seconds <n>   sign of life on stderr at most every n seconds
                           (default 10; 0 = every step). Phase names, table
                           names and counts only; never on stdout.
  --help                   this text (no comparison is run: exit 2, never 0)

Reading the result:
  only-A / only-B          a row on one side only was either ADDED there or
                           DELETED on the other side; this tool cannot tell
  two different entries    same key, different uid on each side: each side made
                           its own entry under that key. Counted apart from
                           "changed". Only for tables that have a uid column.

Exit codes:
  0  no differences found in the compared scope (see the coverage block);
     only ever after the "final verdict:" line was written to stderr
  1  differences found
  2  usage or IO error
  3  an input changed during the run
  4  incomplete comparison: a non-empty -wal or a -journal is present, or
     --require-complete was given and coverage has a gap
`;

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

/** Shadow-table suffixes of the built-in virtual-table modules (name fallback). */
const SHADOW_SUFFIXES = [
  '_data',
  '_idx',
  '_content',
  '_docsize',
  '_config',
  '_segments',
  '_segdir',
  '_stat',
  '_node',
  '_rowid',
  '_parent',
];

/** What a one-sided row means; printed in every report. */
const ONE_SIDED_NOTE =
  'a row or file present on one side only was either ADDED on that side or DELETED on the other side; this tool cannot tell which';

/** What "two different entries" means; printed in every report. */
const DIFFERENT_ENTRIES_NOTE =
  'same key but a different non-NULL uid on each side: each side created its own entry under that key. Counted apart from "changed". Checked only for tables keyed on their PRIMARY KEY that also have a uid column';

/** Why the detail artifact must not be shared. */
const DETAIL_PRIVACY_NOTE =
  'PRIVATE: this file lists row keys (and the uid pairs of two-different-entries keys), which in some tables are paths or names. It is created owner-only (mode 0600). Do not share or commit it.';

/** Default seconds between two progress lines. */
const DEFAULT_PROGRESS_SECONDS = 10;

/**
 * Sign-of-life sink. A no-op unless the CLI installs a reporter; messages are
 * phase names, table names and counts only, never row content or key values.
 */
let progress = () => {};

/** A reporter writing to STDERR at most once per `seconds`. */
function progressReporter(seconds) {
  let last = Date.now();
  return (message) => {
    const now = Date.now();
    if (now - last < seconds * 1000) return;
    last = now;
    process.stderr.write(`store-compare: progress: ${message}\n`);
  };
}

/** A usage or IO failure: reported on stderr, exit 2. */
class UsageError extends Error {}

/**
 * A null-prototype object from entries. Every dictionary keyed by a table,
 * column or other store-supplied name is built this way, so names such as
 * `__proto__`, `constructor` or `toString` are ordinary own keys.
 */
function dictionary(entries = []) {
  const out = Object.create(null);
  for (const [key, value] of entries) out[key] = value;
  return out;
}

/** Code-unit string order: locale-independent, so output is reproducible. */
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

const quoteIdent = (name) => `"${name.replaceAll('"', '""')}"`;

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

/** sha256 of a file, streamed in 1 MiB chunks through a read-only descriptor. */
function hashFile(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let bytes = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      bytes += n;
      progress(`hashing an input file, ${bytes} bytes read so far`);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** State of one file: absent, or size + mtime + sha256. */
function fileState(path) {
  if (!existsSync(path)) return { exists: false };
  const st = statSync(path);
  return { exists: true, size: st.size, mtimeMs: st.mtimeMs, sha256: hashFile(path) };
}

/**
 * Resolve a database input: the canonical file, and the supplied path when it
 * is a different name for it (a symlink to the file). Symlinked parent
 * directories are resolved on both, so they never produce an alias.
 */
function resolveDbInput(path, label) {
  let real;
  try {
    real = realpathSync.native(resolve(path));
    if (!statSync(real).isFile()) throw new Error('not a regular file');
  } catch (err) {
    throw new UsageError(`input ${label} is not a file: ${path} (${err.message})`);
  }
  const supplied = join(canonicalPath(dirname(resolve(path))), basename(resolve(path)));
  return { real, alias: supplied === real ? null : supplied, nlink: statSync(real).nlink };
}

/** State of a database file, its sidecars, and any sidecars beside an alias path. */
function snapshotInput(input) {
  const beside = (dbPath) => {
    const sidecars = {};
    for (const suffix of SIDECAR_SUFFIXES) sidecars[suffix] = fileState(dbPath + suffix);
    return sidecars;
  };
  return {
    db: fileState(input.real),
    sidecars: beside(input.real),
    aliasSidecars: input.alias ? beside(input.alias) : null,
  };
}

/** Every entry under a directory: path, kind, size, mtime and sha256 (full hashing pass). */
function listDirState(root) {
  if (!root) return null;
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new UsageError(`not a directory: ${root}`);
  }
  const entries = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort(cmp)) {
      const full = join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        const size = Buffer.byteLength(target);
        entries.push([relPath, 'symlink', size, st.mtimeMs, sha256Hex(target)]);
      } else if (st.isDirectory()) {
        entries.push([relPath, 'dir', 0, st.mtimeMs, null]);
        walk(full, relPath);
      } else {
        entries.push([relPath, 'file', st.size, st.mtimeMs, st.isFile() ? hashFile(full) : null]);
      }
    }
  };
  walk(root, '');
  return entries;
}

const DIR_OPTIONS = ['blobs-a', 'blobs-b', 'attachments-a', 'attachments-b'];
const PROJECT_JSON_OPTIONS = ['project-json-a', 'project-json-b'];

/** State of every input: both databases with sidecars, project json files, directory listings. */
function snapshotAll(opts, inputs) {
  const snap = { a: snapshotInput(inputs.a), b: snapshotInput(inputs.b), other: {} };
  for (const name of PROJECT_JSON_OPTIONS) {
    snap.other[name] = opts[name] ? fileState(opts[name]) : null;
  }
  for (const name of DIR_OPTIONS) snap.other[name] = listDirState(opts[name]);
  return snap;
}

/** Canonical absolute path; a missing tail is appended to its nearest resolved ancestor. */
function canonicalPath(path) {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canonicalPath(parent), basename(abs));
  }
}

/** True when `child` is `parent` or lies beneath it (both canonical). */
const isInside = (child, parent) =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * Refuse a `--detail` path that is, or lies inside, any input: the artifact
 * must live outside both store copies. Runs before anything is opened.
 */
function assertDetailIsolated(opts) {
  const detail = resolve(opts.detail);
  const existing = lstatSync(detail, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new UsageError(`refusing a detail path that is a symlink: ${opts.detail}`);
  }
  if (existing) throw new UsageError(`refusing to overwrite existing detail file: ${opts.detail}`);
  let parent;
  try {
    parent = realpathSync.native(dirname(detail));
  } catch (err) {
    throw new UsageError(`detail directory does not exist: ${dirname(detail)} (${err.message})`);
  }
  const target = join(parent, basename(detail));

  const files = [];
  const dirs = [];
  for (const side of ['a', 'b']) {
    // Both the file SQLite really opens and the path as given (they differ
    // when the database path is itself a symlink); sidecars sit beside each.
    const real = canonicalPath(opts[side]);
    const given = join(canonicalPath(dirname(resolve(opts[side]))), basename(opts[side]));
    for (const dbPath of new Set([real, given])) {
      files.push([dbPath, `input ${side.toUpperCase()} database`]);
      for (const suffix of SIDECAR_SUFFIXES) {
        files.push([dbPath + suffix, `input ${side.toUpperCase()} ${suffix} sidecar path`]);
      }
      dirs.push([dirname(dbPath), `the directory holding input ${side.toUpperCase()}`]);
    }
  }
  for (const name of PROJECT_JSON_OPTIONS) {
    if (opts[name]) files.push([canonicalPath(opts[name]), `--${name}`]);
  }
  for (const name of DIR_OPTIONS) {
    if (opts[name]) dirs.push([canonicalPath(opts[name]), `the --${name} directory`]);
  }
  const refuse = (what) => {
    throw new UsageError(
      `refusing --detail ${opts.detail}: it resolves to ${target}, which ${what}; write the detail artifact outside both store copies`,
    );
  };
  for (const [path, label] of files) if (target === path) refuse(`is ${label}`);
  for (const [path, label] of dirs) if (isInside(target, path)) refuse(`is inside ${label}`);
  for (const [path, label] of [...files, ...dirs]) {
    if (isInside(path, target)) refuse(`contains ${label}`);
  }
}

/** The mtime-free view of a snapshot that goes into the comparison body. */
function publicSnapshot(snap) {
  const strip = (s) => (s.exists ? { exists: true, size: s.size, sha256: s.sha256 } : s);
  const each = (set) => {
    const sidecars = {};
    for (const suffix of SIDECAR_SUFFIXES) sidecars[suffix] = strip(set[suffix]);
    return sidecars;
  };
  return {
    db: strip(snap.db),
    sidecars: each(snap.sidecars),
    aliasSidecars: snap.aliasSidecars ? each(snap.aliasSidecars) : null,
  };
}

/** Open a database strictly read-only and immutable. */
function openReadOnly(dbPath) {
  const uri = `${pathToFileURL(resolve(dbPath)).href}?mode=ro&immutable=1`;
  let db;
  try {
    db = new DatabaseSync(uri, { readOnly: true }); // db-open-allowed: standalone read-only comparator over store COPIES (immutable URI), never the live store
    db.exec('PRAGMA query_only = 1');
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
  } catch (err) {
    if (db) db.close();
    throw new UsageError(`cannot open ${dbPath} as a SQLite database: ${err.message}`);
  }
  return db;
}

/** Type-tagged, reversible encoding of one SQLite value: `[type, text]`. */
function encodeValue(v) {
  if (v === null || v === undefined) return ['null', null];
  if (typeof v === 'bigint') return ['integer', v.toString()];
  if (typeof v === 'number') return ['real', Object.is(v, -0) ? '-0' : String(v)];
  if (typeof v === 'string') return ['text', v];
  return ['blob', Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')];
}

/** Inverse of {@link encodeValue}, for binding a key back into a lookup. */
function decodeValue([type, text]) {
  if (type === 'null') return null;
  if (type === 'integer') return BigInt(text);
  if (type === 'real') return Number(text);
  if (type === 'text') return text;
  return Buffer.from(text, 'hex');
}

/** Feed one named, type-tagged value into a row hash, length-prefixed. */
function hashValue(hash, columnName, v) {
  const [type, text] = encodeValue(v);
  const payload = text === null ? '' : text;
  hash.update(
    `${Buffer.byteLength(columnName)}:${columnName}|${type}|${Buffer.byteLength(payload)}:`,
  );
  hash.update(payload);
  hash.update(';');
}

/** Option names an FTS3/4/5 argument may carry as `name = value`. */
const FTS_OPTIONS = new Set([
  'content',
  'content_rowid',
  'tokenize',
  'prefix',
  'columnsize',
  'detail',
  'contentless_delete',
  // FTS4 only
  'matchinfo',
  'compress',
  'uncompress',
  'order',
  'languageid',
  'notindexed',
]);

const QUOTE_CLOSERS = { "'": "'", '"': '"', '`': '`', '[': ']' };

/** Index just past the quoted run starting at `start`, or -1 when it never closes. */
function skipQuoted(text, start) {
  const close = QUOTE_CLOSERS[text[start]];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] !== close) continue;
    // A doubled quote is an escaped quote (not for [brackets]).
    if (close !== ']' && text[i + 1] === close) i++;
    else return i + 1;
  }
  return -1;
}

/** The value of one quoted string or bare identifier; undefined for anything else. */
function dequoteFtsValue(raw) {
  const value = raw.trim();
  if (value === '') return '';
  if (value[0] in QUOTE_CLOSERS) {
    if (skipQuoted(value, 0) !== value.length) return undefined;
    const close = QUOTE_CLOSERS[value[0]];
    const inner = value.slice(1, -1);
    return close === ']' ? inner : inner.replaceAll(close + close, close);
  }
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(value) ? value : undefined;
}

/**
 * Read where an FTS table's content lives from its CREATE VIRTUAL TABLE text.
 *
 * The argument list is split on commas at the top level only, quote-aware
 * ('…', "…", `…` with doubled-quote escapes, and […]). A top-level argument is
 * an option only when it reads `name = value` with an UNQUOTED, known option
 * name; every other argument is a column. Anything unbalanced, unexpected or
 * ambiguous yields `unproven` rather than a guess.
 *
 * Returns null when the text is not an FTS3/4/5 table, otherwise
 * `{ kind: 'content-bearing' | 'external' | 'contentless' | 'unproven', target?, why? }`.
 */
export function readFtsContent(sql) {
  const create = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.exec(sql ?? '');
  if (!create) return null;
  const unproven = (why) => ({ kind: 'unproven', why });
  // Find USING <module>( outside the (possibly quoted) table name.
  const using = /USING\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/iy;
  let head = null;
  for (let at = create[0].length; at < sql.length && !head; ) {
    if (sql[at] in QUOTE_CLOSERS) {
      at = skipQuoted(sql, at);
      if (at === -1) return null;
      continue;
    }
    using.lastIndex = at;
    const found = /[\s.\]"'`]/.test(sql[at - 1]) ? using.exec(sql) : null;
    if (found) head = { module: found[1].toLowerCase(), end: using.lastIndex };
    at++;
  }
  if (!head || !/^fts[345]$/.test(head.module)) return null;
  const args = [];
  let start = head.end;
  let depth = 1;
  let i = start;
  while (i < sql.length && depth > 0) {
    const ch = sql[i];
    if (ch in QUOTE_CLOSERS) {
      i = skipQuoted(sql, i);
      if (i === -1) return unproven('unbalanced quote in the FTS argument list');
      continue;
    }
    if (ch === ']') return unproven('stray ] in the FTS argument list');
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if ((ch === ',' && depth === 1) || depth === 0) {
      args.push(sql.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  if (depth !== 0) return unproven('unbalanced parenthesis in the FTS argument list');
  if (!/^\s*;?\s*$/.test(sql.slice(i))) {
    return unproven('unexpected text after the FTS argument list');
  }

  const contents = [];
  for (const arg of args) {
    const option = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=([\s\S]*)$/.exec(arg);
    if (!option) continue; // a column (possibly quoted, possibly containing "=")
    const name = option[1].toLowerCase();
    if (!FTS_OPTIONS.has(name)) return unproven(`unrecognised FTS option ${option[1]}`);
    if (name === 'content') contents.push(option[2]);
  }
  if (contents.length === 0) return { kind: 'content-bearing' };
  if (contents.length > 1) return unproven('more than one content= option');
  const target = dequoteFtsValue(contents[0]);
  if (target === undefined) return unproven('content= value is not one quoted string or name');
  return target === '' ? { kind: 'contentless' } : { kind: 'external', target };
}

/** Ordinary tables, plus everything excluded and why. */
function listTables(db) {
  const master = db
    .prepare('SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master')
    .all()
    .sort((x, y) => cmp(x.type, y.type) || cmp(x.name, y.name));
  const listed = new Map();
  try {
    for (const row of db.prepare('PRAGMA table_list').all()) {
      if (row.schema === 'main') listed.set(row.name, row.type);
    }
  } catch {
    // PRAGMA table_list needs SQLite >= 3.37; the name-based fallback below covers it.
  }
  const isVirtual = (row) =>
    listed.get(row.name) === 'virtual' || /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? '');
  const virtualNames = master.filter((r) => r.type === 'table' && isVirtual(r)).map((r) => r.name);
  const shadowOwner = (name) =>
    virtualNames.find((v) => SHADOW_SUFFIXES.some((suffix) => name === v + suffix));

  const sqlOf = new Map(master.map((r) => [r.name, r.sql ?? '']));
  const isOrdinaryTable = (name) =>
    master.some((r) => r.type === 'table' && r.name === name && !isVirtual(r));

  /** How a virtual table's rows can be accounted for; `dependsOn` must be compared on both sides. */
  const classifyVirtual = (name) => {
    const fts = readFtsContent(sqlOf.get(name));
    if (!fts) {
      return {
        class: 'virtual-unproven',
        dependsOn: null,
        reason: 'virtual table; nothing proves its rows are derived from compared tables',
      };
    }
    if (fts.kind === 'unproven') {
      return {
        class: 'fts-unproven',
        dependsOn: null,
        reason: `FTS table whose arguments could not be read safely (${fts.why})`,
      };
    }
    if (fts.kind === 'content-bearing') {
      const contentTable = `${name}_content`;
      return isOrdinaryTable(contentTable)
        ? {
            class: 'fts-content-compared',
            dependsOn: contentTable,
            contentTable,
            reason: `FTS index; its text is stored in ${contentTable}, which is compared as an ordinary table`,
          }
        : {
            class: 'fts-unproven',
            dependsOn: null,
            reason: `FTS table with no content= option and no ${contentTable} table to compare`,
          };
    }
    return fts.kind === 'contentless'
      ? {
          class: 'fts-unproven',
          dependsOn: null,
          reason: 'contentless FTS table (content=""); its source text is not in this file',
        }
      : {
          class: 'fts-external-content',
          dependsOn: fts.target,
          reason: `FTS index over external content table ${fts.target}`,
        };
  };

  const tables = [];
  const excluded = [];
  const ftsContentCompared = [];
  const exclude = (name, cls, dependsOn, reason) =>
    excluded.push({ name, class: cls, rebuildable: dependsOn !== null, dependsOn, reason });
  for (const row of master) {
    if (row.type === 'view') {
      // A view stores no rows; a differing definition is a schema SQL difference.
      excluded.push({
        name: row.name,
        class: 'view',
        rebuildable: true,
        dependsOn: null,
        reason: 'view: no stored rows; its definition is compared through the schema SQL hash',
      });
      continue;
    }
    if (row.type !== 'table') continue;
    if (row.name === 'sqlite_sequence') {
      tables.push(row.name);
    } else if (/^sqlite_stat\d+$/.test(row.name)) {
      excluded.push({
        name: row.name,
        class: 'sqlite-stat',
        rebuildable: true,
        dependsOn: null,
        reason: 'sqlite planner statistics (rebuilt by ANALYZE)',
      });
    } else if (row.name.startsWith('sqlite_')) {
      exclude(row.name, 'sqlite-internal', null, 'sqlite internal table');
    } else if (isVirtual(row)) {
      const v = classifyVirtual(row.name);
      exclude(row.name, v.class, v.dependsOn, v.reason);
    } else if (listed.get(row.name) === 'shadow' || shadowOwner(row.name)) {
      const owner = shadowOwner(row.name);
      const v = owner ? classifyVirtual(owner) : null;
      if (v?.contentTable === row.name) {
        // The text of a content-bearing FTS table: real, unique rows. Compared.
        tables.push(row.name);
        ftsContentCompared.push(row.name);
      } else {
        exclude(
          row.name,
          v ? `${v.class}-shadow` : 'virtual-unproven-shadow',
          v ? v.dependsOn : null,
          owner ? `shadow table of virtual table ${owner}` : 'shadow table of a virtual table',
        );
      }
    } else {
      tables.push(row.name);
    }
  }
  const schemaHash = createHash('sha256');
  for (const row of master) {
    if (row.name.startsWith('sqlite_')) continue;
    schemaHash.update(JSON.stringify([row.type, row.name, row.tbl, row.sql]));
    schemaHash.update('\n');
  }
  return { tables, excluded, ftsContentCompared, schemaSqlSha256: schemaHash.digest('hex') };
}

/** Columns of a table (virtual-table hidden columns skipped) and its declared key. */
function describeTable(db, table) {
  const rows = db
    .prepare(`PRAGMA table_xinfo(${quoteIdent(table)})`)
    .all()
    .filter((r) => Number(r.hidden) !== 1);
  const columns = new Map();
  for (const r of rows) columns.set(r.name, String(r.type ?? '').toUpperCase());
  const primaryKey = rows
    .filter((r) => Number(r.pk) > 0)
    .sort((x, y) => Number(x.pk) - Number(y.pk))
    .map((r) => r.name);
  return { columns, primaryKey };
}

/** Pick the comparison key for a table present on both sides. */
function chooseKey(a, b, shared) {
  const sameKey =
    a.primaryKey.length > 0 &&
    a.primaryKey.length === b.primaryKey.length &&
    a.primaryKey.every((c, i) => c === b.primaryKey[i]);
  if (sameKey) return { keyMode: 'primary-key', keyColumns: a.primaryKey, keyNote: null };
  const declared = a.primaryKey.length > 0 || b.primaryKey.length > 0;
  const why = declared ? 'PRIMARY KEY differs between the sides' : 'no PRIMARY KEY declared';
  if (shared.includes('uid')) {
    return { keyMode: 'uid', keyColumns: ['uid'], keyNote: `${why}; keyed on uid` };
  }
  return {
    keyMode: 'row-hash',
    keyColumns: [],
    keyNote: `${why} and no uid column; whole-row hash, no "changed" class`,
  };
}

/**
 * One pass over a table: row count plus key → row hash(es).
 * In row-hash mode the "key" is the row hash itself and the value a count.
 */
function scanTable(db, table, shared, keyColumns) {
  const select = shared.length
    ? shared.map((c, i) => `${quoteIdent(c)} AS c${i}`).join(', ')
    : '1 AS c0';
  const stmt = db.prepare(`SELECT ${select} FROM ${quoteIdent(table)}`);
  stmt.setReadBigInts(true);
  const keyIndexes = keyColumns.map((c) => shared.indexOf(c));
  const rows = new Map();
  let count = 0;
  let nullKeyRows = 0;
  let duplicateKeyRows = 0;
  for (const row of stmt.iterate()) {
    count++;
    if ((count & 0x3fff) === 0) progress(`table ${table}: ${count} rows read`);
    const hash = createHash('sha256');
    for (let i = 0; i < shared.length; i++) hashValue(hash, shared[i], row[`c${i}`]);
    const rowHash = hash.digest('hex');
    if (keyIndexes.length === 0) {
      rows.set(rowHash, (rows.get(rowHash) ?? 0) + 1);
      continue;
    }
    const key = keyIndexes.map((i) => encodeValue(row[`c${i}`]));
    if (key.some(([type]) => type === 'null')) nullKeyRows++;
    const keyText = JSON.stringify(key);
    const seen = rows.get(keyText);
    if (seen === undefined) {
      rows.set(keyText, rowHash);
    } else {
      duplicateKeyRows++;
      if (Array.isArray(seen)) seen.push(rowHash);
      else rows.set(keyText, [seen, rowHash]);
    }
  }
  // Rows sharing a key collapse to one order-independent digest that keeps the
  // multiplicity: `multiset:<rows>:<sha256 of the sorted row hashes>`.
  for (const [keyText, value] of rows) {
    if (Array.isArray(value)) {
      rows.set(keyText, `multiset:${value.length}:${sha256Hex(value.sort(cmp).join(','))}`);
    }
  }
  return { count, rows, nullKeyRows, duplicateKeyRows };
}

/** Names of the shared columns whose values differ for one key; null when not attributable. */
function differingColumns(lookupA, lookupB, shared, keyText) {
  const params = JSON.parse(keyText).map(decodeValue);
  const rowsA = lookupA.all(...params);
  const rowsB = lookupB.all(...params);
  if (rowsA.length !== 1 || rowsB.length !== 1) return null;
  const names = [];
  for (let i = 0; i < shared.length; i++) {
    const [typeA, textA] = encodeValue(rowsA[0][`c${i}`]);
    const [typeB, textB] = encodeValue(rowsB[0][`c${i}`]);
    if (typeA !== typeB || textA !== textB) names.push(shared[i]);
  }
  return names;
}

/** Compare one table that exists on both sides. */
function compareTable(dbA, dbB, table, maxKeys) {
  const a = describeTable(dbA, table);
  const b = describeTable(dbB, table);
  const shared = [...a.columns.keys()].filter((c) => b.columns.has(c)).sort(cmp);
  const columnsOnlyA = [...a.columns.keys()].filter((c) => !b.columns.has(c)).sort(cmp);
  const columnsOnlyB = [...b.columns.keys()].filter((c) => !a.columns.has(c)).sort(cmp);
  const columnTypeDiffs = shared.filter((c) => a.columns.get(c) !== b.columns.get(c));
  const { keyMode, keyColumns, keyNote } = chooseKey(a, b, shared);

  const scanA = scanTable(dbA, table, shared, keyColumns);
  const scanB = scanTable(dbB, table, shared, keyColumns);

  const summary = {
    presence: 'both',
    rowsA: scanA.count,
    rowsB: scanB.count,
    keyMode,
    keyColumns,
    keyNote,
    sharedColumns: shared.length,
    columnsOnlyA,
    columnsOnlyB,
    columnTypeDiffs,
  };
  const detail = { keyMode, keyColumns, comparedColumns: shared };

  if (keyMode === 'row-hash') {
    const surplus = (mine, theirs) => {
      const out = [];
      for (const [rowHash, n] of mine) {
        const extra = n - (theirs.get(rowHash) ?? 0);
        if (extra > 0) out.push({ rowHash, count: extra });
      }
      return out.sort((x, y) => cmp(x.rowHash, y.rowHash));
    };
    const onlyA = surplus(scanA.rows, scanB.rows);
    const onlyB = surplus(scanB.rows, scanA.rows);
    const total = (list) => list.reduce((sum, e) => sum + e.count, 0);
    Object.assign(summary, {
      onlyA: total(onlyA),
      onlyB: total(onlyB),
      changed: null,
      differentEntries: null,
    });
    Object.assign(detail, {
      onlyA: onlyA.slice(0, maxKeys),
      onlyB: onlyB.slice(0, maxKeys),
      truncated: onlyA.length > maxKeys || onlyB.length > maxKeys,
    });
    return { summary, detail };
  }

  const onlyA = [];
  const onlyB = [];
  const differing = [];
  for (const [keyText, value] of scanA.rows) {
    if (!scanB.rows.has(keyText)) onlyA.push(keyText);
    else if (value !== scanB.rows.get(keyText)) differing.push(keyText);
  }
  for (const keyText of scanB.rows.keys()) if (!scanA.rows.has(keyText)) onlyB.push(keyText);
  onlyA.sort(cmp);
  onlyB.sort(cmp);
  differing.sort(cmp);

  const select = shared.map((c, i) => `${quoteIdent(c)} AS c${i}`).join(', ');
  const where = keyColumns.map((c) => `${quoteIdent(c)} IS ?`).join(' AND ');

  // A key whose row carries a different non-NULL uid on each side is two
  // different entries that share a key, not one entry that was edited. Only a
  // table keyed on its PRIMARY KEY with a shared, non-key `uid` column can tell.
  const uidCheck =
    keyMode === 'primary-key' && shared.includes('uid') && !keyColumns.includes('uid');
  const differentEntries = [];
  let changed = differing;
  if (uidCheck && differing.length) {
    const uidSql = `SELECT "uid" AS uid FROM ${quoteIdent(table)} WHERE ${where}`;
    const uidA = dbA.prepare(uidSql);
    const uidB = dbB.prepare(uidSql);
    uidA.setReadBigInts(true);
    uidB.setReadBigInts(true);
    changed = [];
    for (const keyText of differing) {
      const params = JSON.parse(keyText).map(decodeValue);
      const rowsA = uidA.all(...params);
      const rowsB = uidB.all(...params);
      const a1 = rowsA.length === 1 ? encodeValue(rowsA[0].uid) : ['null', null];
      const b1 = rowsB.length === 1 ? encodeValue(rowsB[0].uid) : ['null', null];
      const distinct = a1[0] !== 'null' && b1[0] !== 'null' && (a1[0] !== b1[0] || a1[1] !== b1[1]);
      if (distinct) differentEntries.push({ keyText, uidA: a1, uidB: b1 });
      else changed.push(keyText);
    }
  }
  const sql = `SELECT ${select} FROM ${quoteIdent(table)} WHERE ${where}`;
  const lookupA = dbA.prepare(sql);
  const lookupB = dbB.prepare(sql);
  lookupA.setReadBigInts(true);
  lookupB.setReadBigInts(true);

  const changedColumns = new Map();
  let undetermined = 0;
  const analysed = changed.slice(0, maxKeys).map((keyText) => {
    const columns = differingColumns(lookupA, lookupB, shared, keyText);
    if (columns === null) undetermined++;
    else for (const c of columns) changedColumns.set(c, (changedColumns.get(c) ?? 0) + 1);
    return {
      key: JSON.parse(keyText),
      rowHashA: scanA.rows.get(keyText),
      rowHashB: scanB.rows.get(keyText),
      columns,
    };
  });
  const listed = (keys, rows) =>
    keys
      .slice(0, maxKeys)
      .map((keyText) => ({ key: JSON.parse(keyText), rowHash: rows.get(keyText) }));

  Object.assign(summary, {
    onlyA: onlyA.length,
    onlyB: onlyB.length,
    changed: changed.length,
    differentEntries: uidCheck ? differentEntries.length : null,
    changedColumns: dictionary([...changedColumns].sort(([x], [y]) => cmp(x, y))),
    changedColumnsAnalysed: analysed.length,
    changedColumnsUndetermined: undetermined,
    nullKeyRowsA: scanA.nullKeyRows,
    nullKeyRowsB: scanB.nullKeyRows,
    duplicateKeyRowsA: scanA.duplicateKeyRows,
    duplicateKeyRowsB: scanB.duplicateKeyRows,
  });
  Object.assign(detail, {
    onlyA: listed(onlyA, scanA.rows),
    onlyB: listed(onlyB, scanB.rows),
    changed: analysed,
    differentEntries: uidCheck
      ? differentEntries.slice(0, maxKeys).map((e) => ({
          key: JSON.parse(e.keyText),
          uidA: e.uidA,
          uidB: e.uidB,
          rowHashA: scanA.rows.get(e.keyText),
          rowHashB: scanB.rows.get(e.keyText),
        }))
      : null,
    truncated:
      onlyA.length > maxKeys ||
      onlyB.length > maxKeys ||
      changed.length > maxKeys ||
      differentEntries.length > maxKeys,
  });
  return { summary, detail };
}

/** Row count and column names of a table that exists on one side only. */
function describeOneSided(db, table, side) {
  const { columns } = describeTable(db, table);
  const stmt = db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`);
  stmt.setReadBigInts(true);
  const rows = Number(stmt.get().n);
  return {
    presence: side === 'a' ? 'a-only' : 'b-only',
    rowsA: side === 'a' ? rows : null,
    rowsB: side === 'b' ? rows : null,
    columns: [...columns.keys()].sort(cmp),
  };
}

/** Schema version and migration state of one database, as far as it is discoverable. */
function readSchemaState(db, tables) {
  const pragma = (name) => {
    const stmt = db.prepare(`PRAGMA ${name}`);
    stmt.setReadBigInts(true);
    return Number(Object.values(stmt.get())[0]);
  };
  const state = {
    userVersion: pragma('user_version'),
    applicationId: pragma('application_id'),
    schemaCookie: pragma('schema_version'),
    migrations: null,
  };
  if (tables.includes('__drizzle_migrations')) {
    const { columns } = describeTable(db, '__drizzle_migrations');
    const has = (c) => columns.has(c);
    const order = has('id') ? 'id' : 'rowid';
    const picked = ['hash', 'name'].filter(has);
    const rows = picked.length
      ? db
          .prepare(
            `SELECT ${picked.map(quoteIdent).join(', ')} FROM "__drizzle_migrations" ORDER BY ${order}`,
          )
          .all()
      : [];
    const count = db.prepare('SELECT count(*) AS n FROM "__drizzle_migrations"').get().n;
    state.migrations = {
      table: '__drizzle_migrations',
      count: Number(count),
      journalSha256: sha256Hex(JSON.stringify(rows.map((r) => picked.map((c) => r[c] ?? null)))),
      lastName: has('name') && rows.length ? (rows[rows.length - 1].name ?? null) : null,
      unapplied: has('applied_at')
        ? Number(
            db
              .prepare('SELECT count(*) AS n FROM "__drizzle_migrations" WHERE applied_at IS NULL')
              .get().n,
          )
        : null,
    };
  }
  return state;
}

/** Replica ids recorded in the database (`_sync_replica`), if that table exists. */
function readReplicaIds(db, tables) {
  if (!tables.includes('_sync_replica')) return null;
  if (!describeTable(db, '_sync_replica').columns.has('replica_id')) return null;
  return db
    .prepare('SELECT replica_id AS id FROM "_sync_replica"')
    .all()
    .map((r) => String(r.id))
    .sort(cmp);
}

/** Read a `.cleo/project.json`-shaped file: `{schemaVersion, id, name}`. */
function readProjectJson(path) {
  if (!path) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read project json ${path}: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.id !== 'string') {
    throw new UsageError(`project json ${path} has no string "id"`);
  }
  return {
    schemaVersion: parsed.schemaVersion ?? null,
    id: parsed.id,
    name: typeof parsed.name === 'string' ? parsed.name : null,
  };
}

/** Files and symlinks of a hashed directory listing: relative path → kind, size, sha256. */
function inventoryOf(listing) {
  const files = new Map();
  for (const [relPath, kind, size, , sha256] of listing) {
    if (kind !== 'dir') files.set(relPath, { kind, size, sha256 });
  }
  return files;
}

/** Compare two hashed directory listings (null = that side was not supplied). */
function compareDirs(listingA, listingB, maxKeys) {
  if (!listingA && !listingB) return null;
  if (!listingA || !listingB)
    throw new UsageError('a directory was given for one side only; give both or neither');
  const a = inventoryOf(listingA);
  const b = inventoryOf(listingB);
  const onlyA = [];
  const onlyB = [];
  const changed = [];
  let same = 0;
  for (const [path, fa] of a) {
    const fb = b.get(path);
    if (!fb) onlyA.push({ path, kind: fa.kind, size: fa.size, sha256: fa.sha256 });
    else if (fa.kind !== fb.kind || fa.sha256 !== fb.sha256) {
      changed.push({
        path,
        kindA: fa.kind,
        kindB: fb.kind,
        sizeA: fa.size,
        sizeB: fb.size,
        sha256A: fa.sha256,
        sha256B: fb.sha256,
      });
    } else same++;
  }
  for (const [path, fb] of b) {
    if (!a.has(path)) onlyB.push({ path, kind: fb.kind, size: fb.size, sha256: fb.sha256 });
  }
  const byPath = (x, y) => cmp(x.path, y.path);
  onlyA.sort(byPath);
  onlyB.sort(byPath);
  changed.sort(byPath);
  const bytes = (inv) => [...inv.values()].reduce((sum, f) => sum + f.size, 0);
  return {
    summary: {
      filesA: a.size,
      filesB: b.size,
      bytesA: bytes(a),
      bytesB: bytes(b),
      same,
      onlyA: onlyA.length,
      onlyB: onlyB.length,
      changed: changed.length,
    },
    detail: {
      onlyA: onlyA.slice(0, maxKeys),
      onlyB: onlyB.slice(0, maxKeys),
      changed: changed.slice(0, maxKeys),
      truncated: onlyA.length > maxKeys || onlyB.length > maxKeys || changed.length > maxKeys,
    },
  };
}

/** Parse and validate the command line. */
function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        a: { type: 'string' },
        b: { type: 'string' },
        'blobs-a': { type: 'string' },
        'blobs-b': { type: 'string' },
        'attachments-a': { type: 'string' },
        'attachments-b': { type: 'string' },
        'project-json-a': { type: 'string' },
        'project-json-b': { type: 'string' },
        'require-same-project': { type: 'boolean', default: false },
        'require-complete': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        detail: { type: 'string' },
        'max-keys': { type: 'string' },
        'no-run-metadata': { type: 'boolean', default: false },
        'progress-seconds': { type: 'string' },
      },
    });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const opts = parsed.values;
  if (!opts.a || !opts.b) throw new UsageError('both --a <db> and --b <db> are required');
  for (const side of ['a', 'b']) {
    const path = opts[side];
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new UsageError(`input ${side.toUpperCase()} is not a file: ${path}`);
    }
  }
  let maxKeys = DEFAULT_MAX_KEYS;
  if (opts['max-keys'] !== undefined) {
    if (!/^\d+$/.test(opts['max-keys'])) {
      throw new UsageError('--max-keys must be a non-negative integer');
    }
    maxKeys = Number(opts['max-keys']);
  }
  let progressSeconds = DEFAULT_PROGRESS_SECONDS;
  if (opts['progress-seconds'] !== undefined) {
    if (!/^\d+$/.test(opts['progress-seconds'])) {
      throw new UsageError('--progress-seconds must be a non-negative integer');
    }
    progressSeconds = Number(opts['progress-seconds']);
  }
  return { ...opts, maxKeys, progressSeconds };
}

/** Run the comparison. Returns the summary, the detail body and the exit code. */
export function compareStores(opts) {
  // Single choke point for the CLI and for API callers: inputs are resolved and
  // the output path is proven to lie outside them before anything is read.
  const inputs = { a: resolveDbInput(opts.a, 'A'), b: resolveDbInput(opts.b, 'B') };
  if (opts.detail) assertDetailIsolated(opts);
  progress('hashing every input before the comparison');
  const before = snapshotAll(opts, inputs);
  // `blockers` (WAL/journal) always make the comparison incomplete; `notes`
  // are coverage gaps that block only under --require-complete.
  const blockers = [];
  const notes = [];
  for (const side of ['a', 'b']) {
    const label = side.toUpperCase();
    for (const [where, sidecars] of [
      ['', before[side].sidecars],
      [' beside the supplied alias path', before[side].aliasSidecars],
    ]) {
      if (!sidecars) continue;
      const wal = sidecars['-wal'];
      if (wal.exists && wal.size > 0) {
        blockers.push(
          `${label}: a ${wal.size}-byte -wal sidecar exists${where}; the immutable open ignores it, so uncheckpointed rows are NOT compared (not checkpointed here)`,
        );
      }
      const journal = sidecars['-journal'];
      if (journal.exists) {
        blockers.push(
          `${label}: a -journal sidecar exists${where} (${journal.size} bytes); the copy may hold an unfinished transaction, which the immutable open does not roll back`,
        );
      }
    }
    if (inputs[side].nlink > 1) {
      notes.push(
        `${label}: the database file has ${inputs[side].nlink} hard links; a -wal or -journal beside another link name cannot be detected by path`,
      );
    }
  }
  const warnings = [...blockers, ...notes];

  const projectJson = {
    a: readProjectJson(opts['project-json-a']),
    b: readProjectJson(opts['project-json-b']),
  };
  let projectMatch = 'unknown';
  if (projectJson.a && projectJson.b) {
    projectMatch = projectJson.a.id === projectJson.b.id ? 'match' : 'mismatch';
  }
  if (opts['require-same-project'] && projectMatch !== 'match') {
    throw new UsageError(
      projectMatch === 'mismatch'
        ? '--require-same-project: the project ids differ; nothing was compared'
        : '--require-same-project: project identity is unknown (give --project-json-a and --project-json-b); nothing was compared',
    );
  }

  const tables = dictionary();
  const tableDetail = dictionary();
  let schema;
  let replicas;
  let sqliteVersion;
  const dbA = openReadOnly(inputs.a.real);
  let dbB;
  try {
    dbB = openReadOnly(inputs.b.real);
    sqliteVersion = dbA.prepare('SELECT sqlite_version() AS v').get().v;
    const listA = listTables(dbA);
    const listB = listTables(dbB);
    const setA = new Set(listA.tables);
    const setB = new Set(listB.tables);
    schema = {
      a: { ...readSchemaState(dbA, listA.tables), schemaSqlSha256: listA.schemaSqlSha256 },
      b: { ...readSchemaState(dbB, listB.tables), schemaSqlSha256: listB.schemaSqlSha256 },
      excludedA: listA.excluded,
      excludedB: listB.excluded,
      ftsContentCompared: [
        ...new Set([...listA.ftsContentCompared, ...listB.ftsContentCompared]),
      ].sort(cmp),
    };
    replicas = { a: readReplicaIds(dbA, listA.tables), b: readReplicaIds(dbB, listB.tables) };
    const allTables = [...new Set([...listA.tables, ...listB.tables])].sort(cmp);
    for (const [index, table] of allTables.entries()) {
      progress(`comparing table ${index + 1} of ${allTables.length}: ${table}`);
      if (setA.has(table) && setB.has(table)) {
        const { summary, detail } = compareTable(dbA, dbB, table, opts.maxKeys);
        tables[table] = summary;
        tableDetail[table] = detail;
      } else {
        const side = setA.has(table) ? 'a' : 'b';
        tables[table] = describeOneSided(side === 'a' ? dbA : dbB, table, side);
      }
    }
  } finally {
    dbA.close();
    if (dbB) dbB.close();
  }

  const directories = {};
  const directoryDetail = {};
  for (const kind of ['blobs', 'attachments']) {
    const result = compareDirs(before.other[`${kind}-a`], before.other[`${kind}-b`], opts.maxKeys);
    directories[kind] = result ? result.summary : null;
    if (result) directoryDetail[kind] = result.detail;
  }

  const entries = Object.values(tables);
  const both = entries.filter((t) => t.presence === 'both');
  const sameSet = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const differences = {
    projectIdentity: projectMatch === 'mismatch',
    schemaVersion:
      schema.a.userVersion !== schema.b.userVersion ||
      schema.a.applicationId !== schema.b.applicationId ||
      !sameSet(schema.a.migrations, schema.b.migrations),
    schemaSql: schema.a.schemaSqlSha256 !== schema.b.schemaSqlSha256,
    tableSet: entries.some((t) => t.presence !== 'both'),
    columnSet: both.some(
      (t) => t.columnsOnlyA.length || t.columnsOnlyB.length || t.columnTypeDiffs.length,
    ),
    rows: both.some(
      (t) => t.onlyA || t.onlyB || t.changed || t.differentEntries || t.rowsA !== t.rowsB,
    ),
    directories: Object.values(directories).some((d) => d && (d.onlyA || d.onlyB || d.changed) > 0),
  };
  const identical = !Object.values(differences).some(Boolean);

  // Coverage: what "no differences found" does and does not speak for.
  const excludedByName = new Map();
  for (const [side, list] of [
    ['a', schema.excludedA],
    ['b', schema.excludedB],
  ]) {
    for (const e of list) {
      // An exclusion that leans on another table is rebuildable only when that
      // table was actually compared on both sides.
      const proven = e.dependsOn === null || tables[e.dependsOn]?.presence === 'both';
      const entry = proven
        ? e
        : {
            ...e,
            class: e.class.replace(/^fts-[a-z-]*?(-shadow)?$/, 'fts-unproven$1'),
            rebuildable: false,
            reason: `${e.reason}; ${e.dependsOn} is not compared on both sides`,
          };
      const seen = excludedByName.get(e.name);
      if (!seen) {
        excludedByName.set(e.name, { ...entry, sides: side });
      } else if (seen.rebuildable && !entry.rebuildable) {
        excludedByName.set(e.name, { ...entry, sides: 'both' });
      } else {
        seen.sides = 'both';
      }
    }
  }
  const excluded = [...excludedByName.values()].sort((x, y) => cmp(x.name, y.name));
  const notRebuildable = excluded.filter((e) => !e.rebuildable).map((e) => e.name);
  const supplied = (x, y) => (opts[x] && opts[y] ? 'supplied' : 'not-supplied');
  const projectIdentitySource =
    projectJson.a && projectJson.b
      ? 'project-json-both'
      : projectJson.a
        ? 'project-json-a-only'
        : projectJson.b
          ? 'project-json-b-only'
          : 'none';
  const coverageDirs = {
    blobs: supplied('blobs-a', 'blobs-b'),
    attachments: supplied('attachments-a', 'attachments-b'),
  };
  const gaps = [...warnings];
  for (const [kind, state] of Object.entries(coverageDirs)) {
    if (state !== 'supplied') gaps.push(`${kind} directories were not supplied; not compared`);
  }
  if (projectIdentitySource !== 'project-json-both') {
    gaps.push('project identity was not established from project.json on both sides');
  }
  if (notRebuildable.length) {
    gaps.push(
      `${notRebuildable.length} excluded table(s) are not in a rebuildable class (see coverage.excluded)`,
    );
  }
  const requireComplete = Boolean(opts['require-complete']);
  const blocking = requireComplete ? gaps : [...blockers];
  const coverage = {
    complete: gaps.length === 0,
    gaps,
    requireComplete,
    blocking,
    tablesCompared: both.length,
    tablesOneSided: entries.length - both.length,
    excluded,
    excludedNotRebuildable: notRebuildable.length,
    ftsContentCompared: schema.ftsContentCompared,
    inputVerification:
      'sha256 of every database, sidecar, project.json and directory entry, before and after',
    directories: coverageDirs,
    projectIdentitySource,
  };

  const runMetadata = {
    startedAt: opts.startedAt,
    finishedAt: new Date().toISOString(),
    node: process.version,
    sqlite: sqliteVersion,
    openMode: 'file: URI, mode=ro&immutable=1, readOnly: true, PRAGMA query_only=1',
    maxKeys: opts.maxKeys,
    paths: {
      a: resolve(opts.a),
      b: resolve(opts.b),
      aReal: inputs.a.real,
      bReal: inputs.b.real,
      blobsA: opts['blobs-a'] ? resolve(opts['blobs-a']) : null,
      blobsB: opts['blobs-b'] ? resolve(opts['blobs-b']) : null,
      attachmentsA: opts['attachments-a'] ? resolve(opts['attachments-a']) : null,
      attachmentsB: opts['attachments-b'] ? resolve(opts['attachments-b']) : null,
    },
    mtimeMs: { a: before.a.db.mtimeMs, b: before.b.db.mtimeMs },
  };

  /** Build the report body against one closing snapshot of every input. */
  const assemble = (after) => {
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    const unchanged = { a: same(before.a, after.a), b: same(before.b, after.b) };
    // null = that input was not given; otherwise whether it is unchanged.
    const unchangedOther = (name) =>
      before.other[name] === null ? null : same(before.other[name], after.other[name]);
    const inputsUnchanged = unchanged.a && unchanged.b && same(before.other, after.other);
    const exitCode = !inputsUnchanged
      ? EXIT_INPUT_CHANGED
      : blocking.length
        ? EXIT_INCOMPLETE
        : identical
          ? EXIT_IDENTICAL
          : EXIT_DIFFERENT;
    const dirState = (name) =>
      before.other[name] === null
        ? null
        : {
            entriesBefore: before.other[name].length,
            entriesAfter: after.other[name].length,
            verification: 'sha256+size+mtime',
            unchanged: unchangedOther(name),
          };
    const comparison = {
      result: blocking.length
        ? 'incomplete'
        : identical
          ? 'no-differences-found'
          : 'differences-found',
      complete: coverage.complete,
      inputsUnchanged,
      coverage,
      differences,
      interpretation: { oneSided: ONE_SIDED_NOTE, differentEntries: DIFFERENT_ENTRIES_NOTE },
      detailArtifact: opts.detail
        ? { private: true, mode: '0600', note: DETAIL_PRIVACY_NOTE }
        : null,
      warnings,
      inputs: {
        a: {
          before: publicSnapshot(before.a),
          after: publicSnapshot(after.a),
          unchanged: unchanged.a,
          aliased: inputs.a.alias !== null,
          hardLinks: inputs.a.nlink,
        },
        b: {
          before: publicSnapshot(before.b),
          after: publicSnapshot(after.b),
          unchanged: unchanged.b,
          aliased: inputs.b.alias !== null,
          hardLinks: inputs.b.nlink,
        },
        projectJson: {
          a: unchangedOther('project-json-a'),
          b: unchangedOther('project-json-b'),
        },
        directories: {
          blobsA: dirState('blobs-a'),
          blobsB: dirState('blobs-b'),
          attachmentsA: dirState('attachments-a'),
          attachmentsB: dirState('attachments-b'),
        },
      },
      identity: {
        projectJsonA: projectJson.a,
        projectJsonB: projectJson.b,
        projectMatch,
        replicaIdsA: replicas.a,
        replicaIdsB: replicas.b,
        sharedReplicaIds:
          replicas.a && replicas.b
            ? replicas.a.filter((id) => replicas.b.includes(id)).length
            : null,
      },
      schema: {
        a: schema.a,
        b: schema.b,
        tableSetsMatch: !differences.tableSet,
        columnSetsMatch: !differences.columnSet,
        schemaSqlMatch: !differences.schemaSql,
        excludedA: schema.excludedA,
        excludedB: schema.excludedB,
      },
      totals: {
        tablesBoth: both.length,
        tablesOnlyA: entries.filter((t) => t.presence === 'a-only').length,
        tablesOnlyB: entries.filter((t) => t.presence === 'b-only').length,
        tablesWithRowDifferences: both.filter(
          (t) => t.onlyA || t.onlyB || t.changed || t.differentEntries,
        ).length,
        tablesWithUidCheck: both.filter((t) => t.differentEntries !== null).length,
        rowsOnlyA: both.reduce((sum, t) => sum + t.onlyA, 0),
        rowsOnlyB: both.reduce((sum, t) => sum + t.onlyB, 0),
        rowsChanged: both.reduce((sum, t) => sum + (t.changed ?? 0), 0),
        rowsDifferentEntries: both.reduce((sum, t) => sum + (t.differentEntries ?? 0), 0),
      },
      tables,
      directories,
    };
    return { comparison, exitCode };
  };

  // The detail artifact is written BEFORE the closing snapshot, so a write this
  // tool itself caused to an input is caught below. Its body therefore carries
  // the pre-write verification; the stdout summary carries the final one.
  if (opts.detail) {
    progress('re-hashing every input before writing the detail artifact');
    const { inputsUnchanged: inputsUnchangedPreWrite, ...preComparison } = assemble(
      snapshotAll(opts, inputs),
    ).comparison;
    const detail = {
      tool: 'store-compare',
      formatVersion: FORMAT_VERSION,
      privacy: DETAIL_PRIVACY_NOTE,
      inputCheck: 'pre-write',
      inputCheckNote:
        'Inputs were last verified BEFORE this file was written. This file does not attest final input integrity: the final verdict, including the post-write input check, is the stdout summary and the process exit code.',
      inputsUnchangedPreWrite,
      comparison: preComparison,
      tableDetail,
      directoryDetail,
      ...(opts['no-run-metadata'] ? {} : { runMetadata }),
    };
    writeDetail(opts.detail, `${JSON.stringify(detail, null, 2)}\n`);
  }
  // Programmatic test seam only (not reachable from the CLI): lets a test
  // disturb an input between the comparison and the closing snapshot.
  if (typeof opts.beforeFinalSnapshot === 'function') opts.beforeFinalSnapshot();
  progress('re-hashing every input after the comparison');
  const { comparison, exitCode } = assemble(snapshotAll(opts, inputs));
  return { comparison, tableDetail, directoryDetail, runMetadata, exitCode };
}

/** Render the summary as a readable text report. */
function renderText(comparison, exitCode) {
  const lines = [];
  const c = comparison;
  const cov = c.coverage;
  const headline = {
    incomplete: 'INCOMPLETE COMPARISON',
    'no-differences-found': 'NO DIFFERENCES FOUND IN THE COMPARED SCOPE',
    'differences-found': 'DIFFERENCES FOUND',
  }[c.result];
  const scope = [
    `${cov.tablesCompared} tables compared`,
    `${cov.excluded.length} excluded (${cov.excludedNotRebuildable} not rebuildable)`,
    `blobs ${cov.directories.blobs === 'supplied' ? 'compared' : 'NOT compared'}`,
    `attachments ${cov.directories.attachments === 'supplied' ? 'compared' : 'NOT compared'}`,
    `project identity ${cov.projectIdentitySource === 'project-json-both' ? 'from project.json' : 'NOT verified'}`,
    `coverage ${cov.complete ? 'complete' : 'PARTIAL'}`,
  ].join('; ');
  lines.push(`store-compare: ${headline} (exit ${exitCode}) — scope: ${scope}`);
  for (const gap of cov.gaps) {
    lines.push(`${cov.blocking.includes(gap) ? 'INCOMPLETE' : 'not covered'}: ${gap}`);
  }
  if (!c.inputsUnchanged) {
    lines.push('!! AN INPUT CHANGED DURING THE RUN — result is not reliable');
  }
  if (c.detailArtifact) lines.push(`detail artifact: ${c.detailArtifact.note}`);
  lines.push('', 'inputs');
  for (const side of ['a', 'b']) {
    const input = c.inputs[side];
    const sidecars = Object.entries(input.before.sidecars)
      .filter(([, s]) => s.exists)
      .map(([suffix, s]) => `${suffix}=${s.size}B`);
    lines.push(
      `  ${side.toUpperCase()} sha256 ${input.before.db.sha256} size ${input.before.db.size} sidecars ${sidecars.join(',') || 'none'} unchanged ${input.unchanged}${input.aliased ? ' (supplied path is an alias of the real file; both checked for sidecars)' : ''}`,
    );
  }
  lines.push('', 'identity');
  for (const side of ['A', 'B']) {
    const pj = c.identity[`projectJson${side}`];
    const ids = c.identity[`replicaIds${side}`];
    lines.push(
      `  ${side} project ${pj ? `${pj.id} (${pj.name ?? 'unnamed'}, schema ${pj.schemaVersion})` : 'not given'} · replicas ${ids ? ids.length : 'no _sync_replica table'}`,
    );
  }
  lines.push(`  project match: ${c.identity.projectMatch}`);
  lines.push('', 'schema');
  for (const side of ['a', 'b']) {
    const s = c.schema[side];
    const m = s.migrations;
    lines.push(
      `  ${side.toUpperCase()} user_version ${s.userVersion} · migrations ${m ? `${m.count} (last ${m.lastName ?? 'n/a'}, unapplied ${m.unapplied ?? 'n/a'}, journal ${m.journalSha256.slice(0, 12)})` : 'no journal table'} · schema sql ${s.schemaSqlSha256.slice(0, 12)}`,
    );
  }
  lines.push(
    `  table sets match: ${c.schema.tableSetsMatch} · column sets match: ${c.schema.columnSetsMatch} · schema sql match: ${c.schema.schemaSqlMatch}`,
  );
  for (const e of cov.excluded) {
    lines.push(
      `  excluded: ${e.name} — ${e.reason} [${e.rebuildable ? 'rebuildable' : 'NOT assumed rebuildable'}]`,
    );
  }

  const t = c.totals;
  lines.push(
    '',
    `tables: ${t.tablesBoth} in both, ${t.tablesOnlyA} only in A, ${t.tablesOnlyB} only in B · rows only-A ${t.rowsOnlyA}, only-B ${t.rowsOnlyB}, changed ${t.rowsChanged}, two different entries ${t.rowsDifferentEntries}`,
    `  only-A / only-B: ${c.interpretation.oneSided}`,
    `  two different entries (column 2entries; "-" = table has no uid to check, ${t.tablesWithUidCheck} of ${t.tablesBoth} tables checked): ${c.interpretation.differentEntries}`,
  );
  const header = [
    'table',
    'presence',
    'key',
    'rowsA',
    'rowsB',
    'onlyA',
    'onlyB',
    'changed',
    '2entries',
  ];
  const show = (v) => (v === null || v === undefined ? '-' : String(v));
  const rows = Object.entries(c.tables).map(([name, tb]) => [
    name,
    tb.presence,
    tb.presence === 'both'
      ? tb.keyMode === 'row-hash'
        ? 'row-hash'
        : `${tb.keyMode}(${tb.keyColumns.join(',')})`
      : '-',
    show(tb.rowsA),
    show(tb.rowsB),
    show(tb.onlyA),
    show(tb.onlyB),
    show(tb.changed),
    show(tb.differentEntries),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r) =>
    `  ${r
      .map((cell, i) => cell.padEnd(widths[i]))
      .join('  ')
      .trimEnd()}`;
  lines.push(fmt(header));
  for (const r of rows) lines.push(fmt(r));
  for (const [name, tb] of Object.entries(c.tables)) {
    if (tb.presence !== 'both') continue;
    if (tb.columnsOnlyA.length)
      lines.push(`  ${name}: columns only in A: ${tb.columnsOnlyA.join(', ')}`);
    if (tb.columnsOnlyB.length)
      lines.push(`  ${name}: columns only in B: ${tb.columnsOnlyB.join(', ')}`);
    if (tb.columnTypeDiffs.length)
      lines.push(`  ${name}: declared type differs: ${tb.columnTypeDiffs.join(', ')}`);
    if (tb.keyNote) lines.push(`  ${name}: ${tb.keyNote}`);
    if (tb.differentEntries)
      lines.push(
        `  ${name}: TWO DIFFERENT ENTRIES under ${tb.differentEntries} key(s): same key, different uid on each side (not an edit)`,
      );
    const cols = Object.entries(tb.changedColumns ?? {});
    if (cols.length) {
      lines.push(
        `  ${name}: changed columns: ${cols.map(([col, n]) => `${col}(${n})`).join(', ')}`,
      );
    }
    if (tb.changedColumnsUndetermined)
      lines.push(
        `  ${name}: ${tb.changedColumnsUndetermined} changed key(s) not attributable to columns`,
      );
    if (tb.nullKeyRowsA || tb.nullKeyRowsB)
      lines.push(`  ${name}: rows with NULL key parts: A ${tb.nullKeyRowsA}, B ${tb.nullKeyRowsB}`);
    if (tb.duplicateKeyRowsA || tb.duplicateKeyRowsB)
      lines.push(
        `  ${name}: rows repeating a key: A ${tb.duplicateKeyRowsA}, B ${tb.duplicateKeyRowsB}`,
      );
  }
  lines.push('', `directories (only-A / only-B: added on that side or deleted on the other)`);
  for (const [kind, d] of Object.entries(c.directories)) {
    lines.push(
      d
        ? `  ${kind}: files A ${d.filesA}, B ${d.filesB} · same ${d.same}, only-A ${d.onlyA}, only-B ${d.onlyB}, changed ${d.changed}`
        : `  ${kind}: not compared`,
    );
  }
  lines.push('', verdictLine(c, exitCode));
  return `${lines.join('\n')}\n`;
}

/** The final verdict, printed last: result, exit code and the final input check. */
function verdictLine(comparison, exitCode) {
  return `final verdict: ${comparison.result} (exit ${exitCode}); inputs unchanged after the run: ${comparison.inputsUnchanged}; coverage ${comparison.coverage.complete ? 'complete' : 'partial'}`;
}

/** Write the private detail artifact: exclusive create, mode 0600. */
function writeDetail(path, body) {
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    throw new UsageError(
      err.code === 'EEXIST'
        ? `refusing to overwrite existing detail file: ${path}`
        : `cannot create detail file ${path}: ${err.message}`,
    );
  }
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
}

/** True once the `final verdict:` line of this run has been written to stderr. */
let verdictWritten = false;

/** Write the verdict line to stderr. The only place that makes exit 0 reachable. */
function writeVerdict(comparison, exitCode) {
  process.stderr.write(`store-compare: ${verdictLine(comparison, exitCode)}\n`);
  verdictWritten = true;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * Single exit path: whatever the run returned, exit 0 ("no differences found")
 * is handed out only when the verdict line was written by this very call.
 * Anything else that would have ended in 0 becomes exit 2 with a message.
 */
export function main(argv) {
  verdictWritten = false;
  let exitCode;
  try {
    exitCode = runCli(argv);
  } finally {
    progress = () => {};
  }
  if (exitCode === EXIT_IDENTICAL && !verdictWritten) {
    process.stderr.write(
      'store-compare: internal error: the run ended without a verdict line; refusing exit 0 (exit 2)\n',
    );
    return EXIT_USAGE;
  }
  return exitCode;
}

/** Parse, compare, print. Returns the exit code the run arrived at. */
function runCli(argv) {
  const startedAt = new Date().toISOString();
  let result;
  let opts;
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    process.stderr.write(
      'store-compare: help only; no comparison was run, so there is no verdict (exit 2)\n',
    );
    return EXIT_USAGE;
  }
  try {
    opts = parseCli(argv);
    progress = progressReporter(opts.progressSeconds);
    result = compareStores({ ...opts, startedAt });
    const meta = opts['no-run-metadata'] ? {} : { runMetadata: result.runMetadata };
    const head = { tool: 'store-compare', formatVersion: FORMAT_VERSION };
    process.stdout.write(
      opts.json
        ? `${JSON.stringify({ ...head, comparison: result.comparison, ...meta }, null, 2)}\n`
        : renderText(result.comparison, result.exitCode),
    );
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`store-compare: ${err.message}\n`);
    return EXIT_USAGE;
  }
  for (const w of result.comparison.warnings)
    process.stderr.write(`store-compare: warning: ${w}\n`);
  if (result.exitCode === EXIT_INPUT_CHANGED) {
    process.stderr.write('store-compare: AN INPUT CHANGED DURING THE RUN (exit 3)\n');
  }
  if (result.exitCode === EXIT_INCOMPLETE) {
    process.stderr.write(
      `store-compare: INCOMPLETE COMPARISON (exit 4): ${result.comparison.coverage.blocking.join(' | ')}\n`,
    );
  }
  if (opts.detail) {
    process.stderr.write(`store-compare: detail artifact written. ${DETAIL_PRIVACY_NOTE}\n`);
  }
  writeVerdict(result.comparison, result.exitCode);
  return result.exitCode;
}

/**
 * True when this file is the program being run, not an imported module.
 *
 * Node resolves symlinks in the path of the main module, so `import.meta.url`
 * is the real path while `process.argv[1]` is the path as typed. Both sides
 * are therefore resolved before they are compared: a start through a path
 * with a link in it (`/tmp` on macOS is `/private/tmp`) must still run.
 */
function isMainModule() {
  if (import.meta.main === true) return true;
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  return real(resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`store-compare: ${err.stack ?? err}\n`);
    process.exitCode = EXIT_USAGE;
  }
}
