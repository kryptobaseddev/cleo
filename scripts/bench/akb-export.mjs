#!/usr/bin/env node
/**
 * Cost of the AKB memory export on the BUILT packages (T16181), for synthetic
 * global stores of three sizes: time of each phase, peak memory, file sizes, disk
 * space while it builds, and how fast the file is read. Each memory adds a graph
 * node and an edge, and one in ten was replaced.
 *
 * The file is read in two ways (T16218): through the pilot's loader, as now, and
 * with AKB's `shipped` open and one checkpoint that every read names. The second
 * is safe only for a finished, proven file, and for as long as it stays open. It
 * imports the vendored engine itself, as the loader hands out neither. It also
 * says what the bytes of the file are.
 *
 * The phases of the export are measured one by one, with the memory that each one
 * takes and what stays alive after it. A thread reads the resident memory while the
 * phase runs, as most of them block this one.
 *
 * It only runs when called: CI does not.
 *
 * Every row is printed as soon as it is known. After five minutes the script
 * stops, says where, and fails.
 *
 * Usage (after `pnpm run build`): node scripts/bench/akb-export.mjs [memories ...]
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const SIZES = [100, 1_000, 10_000];
/** Fresh processes for each median. Odd, so that one of them is the median. */
const SAMPLES = 5;
/** All of it, with some seconds left to clean up. */
const MOST_MS = 290_000;
/** Milliseconds between two looks at the memory of a phase. */
const LOOK_MS = 2;
/** How many entries each reading process gets, and the reads that are shown. */
const READS = 10;
const SHOWN = [1, 2, 3, READS];
const WORDS = 'queue cache index retry batch token parser writer reader ledger branch'.split(' ');
const scope = { scope: 'global' };
const device = randomUUID();
const load = (path) => import(new URL(`../../packages/core/dist/${path}.js`, import.meta.url).href);

/** A store as the product makes it, with `count` memories. */
async function makeStore(path, count) {
  const { openDualScopeDbAtPath } = await load('store/dual-scope-db');
  (await openDualScopeDbAtPath('global', path)).close();
  const db = new DatabaseSync(path);
  const memory = db.prepare(
    `INSERT INTO main.brain_observations (id, type, title, narrative, created_at, superseded_by)
     VALUES (?, 'discovery', ?, ?, ?, ?)`,
  );
  const node = db.prepare(
    `INSERT INTO main.brain_page_nodes (id, node_type, label, created_at, last_activity_at)
     VALUES (?, 'observation', ?, ?, ?)`,
  );
  const edge = db.prepare(
    `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, created_at)
     VALUES (?, ?, 'supports', ?)`,
  );
  db.exec('BEGIN; PRAGMA defer_foreign_keys = ON');
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.UTC(2026, 0, 1) + i * 1_000).toISOString();
    const bytes = [...createHash('sha256').update(String(i)).digest()];
    const text = `${bytes.map((byte) => WORDS[byte % WORDS.length]).join(' ')} ${i}`;
    const next = i % 10 === 0 && i + 1 < count ? `O-${i + 1}` : null;
    memory.run(`O-${i}`, `Synthetic ${i}`, text, at, next);
    node.run(`observation:O-${i}`, text, at, at);
    if (i > 0) edge.run(`observation:O-${i}`, `observation:O-${i - 1}`, at);
  }
  db.exec('COMMIT');
  db.close();
}

/**
 * Watch the resident memory of this process from a thread. `during` gives the
 * highest value seen while a step ran, not the running maximum of the process.
 */
async function watchMemory() {
  const now = new Int32Array(new SharedArrayBuffer(4));
  // One place for each phase, so that a late look never counts for the next.
  const peaks = new Float64Array(new SharedArrayBuffer(8 * 100));
  const look = `
    const { now, peaks, every } = require('node:worker_threads').workerData;
    for (;;) {
      const at = Atomics.load(now, 0);
      peaks[at] = Math.max(peaks[at], process.memoryUsage.rss());
      Atomics.wait(now, 0, at, every);
    }`;
  const thread = new Worker(look, { eval: true, workerData: { now, peaks, every: LOOK_MS } });
  await new Promise((resolve, reject) => thread.once('online', resolve).once('error', reject));
  let last = 0;
  return {
    async during(step) {
      const before = process.memoryUsage.rss();
      const at = ++last;
      Atomics.store(now, 0, at);
      const result = await step();
      const after = process.memoryUsage.rss();
      Atomics.store(now, 0, 0);
      return { result, before, peak: Math.max(before, peaks[at], after), after };
    },
    stop: () => thread.terminate(),
  };
}

/** The steps of the export, one after the other, each with its time and memory. */
async function phases(storePath, file) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { MEMORY_AKB_SCHEMA, planAkbEntries } = await load('memory/pilot/akb-plan');
  const { memoryOrigin, memoryReader, proveMemoryAkb, takeBackMemoryRows } =
    await load('memory/pilot/akb-proof');
  const { writeMemoryEntries } = await load('memory/pilot/akb-export');
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc');
  /** Bytes in use after a collection, in the heap and outside it. */
  const alive = () => {
    collect();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
  const engine = loadAkbEngine('akb');
  const memory = await watchMemory();
  const measured = {};
  let kept = alive();
  const timed = async (name, step) => {
    let time = 0;
    const { result, ...rss } = await memory.during(async () => {
      const start = performance.now();
      const answer = await step();
      time = performance.now() - start;
      return answer;
    });
    // Not timed. Each phase starts without the garbage of the one before.
    const now = alive();
    measured[name] = { time, ...rss, alive: now, added: now - kept };
    kept = now;
    return result;
  };
  const rows = [];
  const report = await timed('read', () =>
    exportMemoryTables(storePath, 'global', (row) => rows.push(row)),
  );
  const plan = await timed('plan', () => planAkbEntries(rows, scope));
  const origin = memoryOrigin(scope, device, report);
  let store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
  await timed('write', () => writeMemoryEntries(engine, store, origin, plan.entries));
  const index = await timed('index', () => store.searchIndex(memoryReader(scope, 'personal')));
  // As in the export, where nothing holds the store any more when the proof begins.
  await timed('close', async () => {
    await store.close();
    store = undefined;
  });
  const reader = await engine.openStore(file);
  let gets = 0;
  const get = reader.get.bind(reader);
  reader.get = (...asked) => {
    gets++;
    return get(...asked);
  };
  const proof = await timed('prove', () => proveMemoryAkb(reader, scope, { report, plan, origin }));
  measured.prove.gets = gets;
  await reader.close();
  assert.equal(proof.ok, true);
  const again = await engine.openStore(file);
  const back = await timed('take back', () => takeBackMemoryRows(again));
  await again.close();
  await memory.stop();
  // Used here, so that all of it was alive until now, as in the export.
  assert(index);
  assert.equal(back.length, plan.entries.length);
  assert.equal(rows.length, plan.entries.length + plan.held.length);
  return measured;
}

const sizeOf = (path) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/**
 * Watch the disk space of a file that is being built, with all that lies beside it.
 * SQLite's log never shrinks before a commit, so it is enough to look after each
 * commit and at the close, which copies the log into the file before removing it.
 */
function watchPartial() {
  const { exec, close } = DatabaseSync.prototype;
  const watched = { commits: 0, peak: 0 };
  const beside = (path) =>
    ['-wal', '-shm', '-journal', '.index'].reduce((sum, part) => sum + sizeOf(path + part), 0);
  const see = (bytes) => {
    watched.peak = Math.max(watched.peak, bytes);
  };
  DatabaseSync.prototype.exec = function (sql) {
    Reflect.apply(exec, this, [sql]);
    const path = sql === 'COMMIT' ? this.location() : null;
    if (!path?.endsWith('.partial')) return;
    watched.commits++;
    see(sizeOf(path) + beside(path));
  };
  DatabaseSync.prototype.close = function () {
    const path = this.location();
    const others = path?.endsWith('.partial') ? beside(path) : 0;
    Reflect.apply(close, this, []);
    if (others > 0) see(sizeOf(path) + others);
  };
  return watched;
}

/** The export as it is called. */
async function whole(storePath, file) {
  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const { memoryReader } = await load('memory/pilot/akb-proof');
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const watched = watchPartial();
  const start = performance.now();
  const report = await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device });
  const total = performance.now() - start;
  const rss = process.resourceUsage().maxRSS * 1024;
  assert.equal(report.indexed, true);
  assert(watched.commits > 0, 'no commit to the partial file was seen');
  const [akb, index] = [sizeOf(file), sizeOf(`${file}.index.json`)];

  // What the reading processes ask for.
  const actor = memoryReader(scope, 'personal');
  const reader = await loadAkbEngine('akb').openStore(file);
  const hits = await reader.search(actor, WORDS[0], { limit: READS });
  await reader.close();
  assert.equal(hits.length, READS, 'too few memories to read from');
  return {
    total,
    rss,
    akb,
    index,
    rows: report.tables.reduce((sum, { carried }) => sum + carried, 0),
    sourceRows: report.tables.reduce((sum, { rows }) => sum + rows, 0),
    // The file and its index lie side by side just before the rename.
    peak: Math.max(watched.peak, akb + index),
    asks: { actor, keys: hits.map(({ key }) => key) },
  };
}

/** Milliseconds since the parent started this process. */
const sinceStart = () =>
  performance.timeOrigin + performance.now() - Number(process.env.AKB_EXPORT_STEP);

/** Ask twice for different things. The first answer counts from the start of the process. */
async function askTwice(file, ask) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const reader = await loadAkbEngine('akb').openStore(file);
  await ask(reader, 0);
  const first = sinceStart();
  const start = performance.now();
  await ask(reader, 1);
  const later = performance.now() - start;
  await reader.close();
  return { first, later };
}

/** The two ways to read, each from a loaded engine to a reader and the options of its reads. */
const ARMS = {
  default: async () => {
    const { loadAkbEngine } = await load('memory/pilot/akb-engine');
    const engine = loadAkbEngine('akb');
    return { open: (file) => engine.openStore(file) };
  },
  pinned: async () => {
    // Checks the bytes and runs those. The import then gives the same module again.
    (await load('memory/pilot/akb-engine')).loadAkbEngine('akb');
    const url = new URL('../../packages/core/vendor/akb/engine-file.mjs', import.meta.url);
    const { Akb, sqlite } = await import(url.href);
    return {
      open: (file) => Akb.open(sqlite(file, { shipped: true })),
      pin: async (reader) => ({ known: (await reader.checkpoint())?.seq ?? 0 }),
    };
  },
};

/** Get ten entries, one after the other. All times in milliseconds. */
async function gets(file, asks, arm) {
  const { actor, keys } = JSON.parse(asks);
  const times = {};
  const timed = async (name, step) => {
    const start = performance.now();
    const result = await step();
    times[name] = performance.now() - start;
    return result;
  };
  const { open, pin } = await ARMS[arm]();
  times['start to engine loaded'] = sinceStart();
  const reader = await timed('open', () => open(file));
  const opts = pin ? await timed('checkpoint', () => pin(reader)) : undefined;
  const entries = [];
  const start = performance.now();
  for (const [i, key] of keys.entries()) {
    entries.push(await timed(`get ${i + 1}`, () => reader.get(actor, key, opts)));
    if (i === 0) times['start through get 1'] = sinceStart();
  }
  times[`${keys.length} gets together`] = performance.now() - start;
  times[`start through get ${keys.length}`] = sinceStart();
  const rss = process.resourceUsage().maxRSS * 1024;

  // Not timed: each answer is the entry that was asked for, and is not for everyone.
  const outsider = { ...actor, audience: 'public' };
  for (const [i, key] of keys.entries()) {
    assert.equal(entries[i]?.key, key);
    assert.equal(await reader.get(outsider, key, opts), null);
  }
  await reader.close();
  const said = entries.map(({ key, title, data, citation, citations }) => {
    return { key, title, data, citation, citations };
  });
  return { times, rss, said: createHash('sha256').update(JSON.stringify(said)).digest('hex') };
}

/** The bytes of every table and index of a finished file. `parts` is null without dbstat. */
function bytes(file) {
  // Immutable: any other open of a WAL database leaves files beside it.
  const db = new DatabaseSync(new URL(`${pathToFileURL(file).href}?immutable=1`), {
    readOnly: true,
  });
  try {
    const page = db.prepare('PRAGMA page_size').get().page_size;
    const free = db.prepare('PRAGMA freelist_count').get().freelist_count * page;
    const parts = db
      .prepare(
        `SELECT d.name, d.pgsize AS bytes, s.type, s.tbl_name AS owner
         FROM dbstat AS d LEFT JOIN sqlite_schema AS s ON s.name = d.name
         WHERE d.aggregate = TRUE ORDER BY d.pgsize DESC, d.name`,
      )
      .all();
    return { free, parts };
  } catch (error) {
    if (/no such (table|module): dbstat/.test(error.message)) return { parts: null };
    throw error;
  } finally {
    db.close();
  }
}

async function search(file, asks) {
  const { actor } = JSON.parse(asks);
  const index = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
  const statuses = [];
  const times = await askTwice(file, async (reader, nth) => {
    const hits = await reader.search(actor, WORDS[nth], { index }, (status) =>
      statuses.push(status),
    );
    assert(hits.length > 0);
  });
  assert.deepEqual(statuses, ['used', 'used'], 'the saved index was not used');
  return times;
}

function main(sizes) {
  assert(sizes.every((size) => Number.isInteger(size) && size > 0));
  const started = performance.now();
  const root = mkdtempSync(join(tmpdir(), 'cleo-akb-export-'));
  let doing = '';
  try {
    const env = sandboxEnvironment(root);
    const stores = join(root, 'stores');
    mkdirSync(stores);
    // An unreleased build may migrate these stores too (T16107).
    env.CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS += `${delimiter}${stores}`;

    /** Every step in a fresh process, whose homes all lie in the temporary folder. */
    const run = (step, ...args) => {
      const left = Math.floor(MOST_MS - (performance.now() - started));
      if (left <= 0) return null;
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), step, ...args], {
        encoding: 'utf8',
        env: { ...env, AKB_EXPORT_STEP: String(performance.timeOrigin + performance.now()) },
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        timeout: left,
      });
      if (child.error?.code === 'ETIMEDOUT') return null;
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.output[3]);
    };
    const ms = (value) => `${value.toFixed(value < 10 ? 2 : 0)} ms`;
    const mib = (bytes) => `${(bytes / 2 ** 20).toFixed(2)} MiB`;

    console.log(`## AKB memory export

Node ${process.version} on ${process.platform}-${process.arch} · files cached · each step in a process of its own

The export and its phases are **single runs**: read them as a size, not as a precise figure. The phases come from a second export, step by step. Only the reading times are medians, of ${SAMPLES} fresh processes each; "first" and "start" count from the start of the process.

"peak memory" of the whole export is the highest the process ever had. For each phase it is the highest of that phase alone, looked at every ${LOOK_MS} ms. After each phase the garbage is collected, which the export itself does not do, so the phases need less than the whole export. Resident memory that was freed may stay with the process: read "in use" for what is kept.

"default" reads through the pilot's loader, which checks the engine's bytes and the file before it opens it. "pinned" opens the file with \`shipped\` and names one checkpoint in every read; it skips the loader's checks of the file, but not of the engine, so compare the gets apart from the start and the open.

| Memories | Measure | Value | From |
| ---: | --- | ---: | --- |`);

    /** Measure one size and print it row by row. False when the time is over. */
    const measure = (size) => {
      const print = (from, rows) => {
        for (const [name, value] of rows) console.log(`| ${size} | ${name} | ${value} | ${from} |`);
      };
      const store = join(root, 'stores', `${size}.db`);
      const file = (name) => join(env.CLEO_HOME, 'akb-pilot', `${name}-${size}.akb`);

      doing = `${size}: making the store`;
      if (!run('make', store, String(size))) return false;
      print('one store', [['source file', mib(sizeOf(store))]]);

      doing = `${size}: the export`;
      const done = run('whole', store, file('whole'));
      if (!done) return false;
      const perRow = (count) =>
        `${(count / done.sourceRows).toFixed(0)} bytes per source row, ${(count / done.rows).toFixed(0)} per carried row`;
      print('single run', [
        ['source rows, of every memory and document table', done.sourceRows],
        ['rows carried', done.rows],
        ['whole export', ms(done.total)],
        ['peak memory', mib(done.rss)],
        ['AKB file', mib(done.akb)],
        ['AKB file per row', perRow(done.akb)],
        ['saved index', mib(done.index)],
        ['most disk space while building', mib(done.peak)],
      ]);

      doing = `${size}: the bytes of the file`;
      const held = run('bytes', file('whole'));
      if (!held) return false;
      if (held.parts) {
        const counted = held.parts.reduce((sum, part) => sum + part.bytes, held.free);
        const share = (count) =>
          `${mib(count)}, ${((count / done.akb) * 100).toFixed(1)} % of the file, ${perRow(count)}`;
        print('dbstat', [
          ...held.parts.map(({ name, type, owner, bytes: count }) => [
            type === 'index' ? `index ${name} of ${owner}` : `table ${name}`,
            share(count),
          ]),
          ['free pages', share(held.free)],
          ['pages of neither', share(done.akb - counted)],
        ]);
      } else {
        print('dbstat', [['bytes per table and index', 'unknown: node:sqlite has no dbstat here']]);
      }

      const asks = JSON.stringify(done.asks);
      const median = (values) => values.sort((a, b) => a - b)[(SAMPLES - 1) / 2];

      doing = `${size}: the gets`;
      const taken = { default: [], pinned: [] };
      for (let i = 0; i < SAMPLES; i++) {
        // Alternate, so that a busy moment on the machine touches both.
        for (const arm of Object.keys(taken)) {
          const one = run('gets', file('whole'), asks, arm);
          if (!one) return false;
          taken[arm].push(one);
        }
      }
      const answers = new Set(Object.values(taken).flatMap((all) => all.map(({ said }) => said)));
      assert.equal(answers.size, 1, 'the two ways to read gave different text or citations');
      const time = (arm, name) => median(taken[arm].map(({ times }) => times[name]));
      const faster = [];
      for (const name of [
        'start to engine loaded',
        'open',
        'checkpoint',
        ...SHOWN.map((nth) => `get ${nth}`),
        `${READS} gets together`,
        'start through get 1',
        `start through get ${READS}`,
      ]) {
        const pinned = time('pinned', name);
        // The default takes no checkpoint.
        const usual = name === 'checkpoint' ? null : time('default', name);
        if (usual !== null && usual < pinned) faster.push(name);
        print(`median of ${SAMPLES}`, [
          [`${name}, default`, usual === null ? 'none' : ms(usual)],
          [`${name}, pinned`, ms(pinned)],
        ]);
      }
      print(`median of ${SAMPLES}`, [
        ...Object.keys(taken).map((arm) => [
          `peak memory of ${READS} gets, ${arm}`,
          mib(median(taken[arm].map(({ rss }) => rss))),
        ]),
        ['where the default is faster', faster.join(', ') || 'nowhere'],
      ]);

      doing = `${size}: search`;
      const searches = [];
      for (let i = 0; i < SAMPLES; i++) {
        const times = run('search', file('whole'), asks);
        if (!times) return false;
        searches.push(times);
      }
      print(`median of ${SAMPLES}`, [
        [
          'first search with the saved index, start included',
          ms(median(searches.map((t) => t.first))),
        ],
        [
          'later search with the saved index, same process',
          ms(median(searches.map((t) => t.later))),
        ],
      ]);

      doing = `${size}: the phases`;
      const phasesDone = run('phases', store, file('phases'));
      if (!phasesDone) return false;
      print(
        'single run',
        Object.entries(phasesDone).flatMap(
          ([name, { time, before, peak, after, alive, added, gets }]) => [
            [`phase: ${name}`, ms(time)],
            [`${name}: resident before`, mib(before)],
            [`${name}: resident at its peak`, mib(peak)],
            [`${name}: its own part of the peak`, mib(peak - before)],
            [`${name}: resident after`, mib(after)],
            [`${name}: still in use after a collection`, mib(alive)],
            [`${name}: in use more than before it`, mib(added)],
            ...(gets === undefined ? [] : [[`${name}: gets`, String(gets)]]),
          ],
        ),
      );
      return true;
    };
    if (!sizes.every(measure)) {
      console.log(
        `\nStopped after ${MOST_MS / 1_000} seconds, at ${doing}. The rest was not measured.`,
      );
      process.exitCode = 1;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.AKB_EXPORT_STEP) {
  const [step, ...args] = process.argv.slice(2);
  const steps = { make: makeStore, whole, gets, bytes, search, phases };
  writeSync(3, JSON.stringify((await steps[step](...args)) ?? {}));
} else {
  const asked = process.argv.slice(2).map(Number);
  main(asked.length > 0 ? asked : SIZES);
}
