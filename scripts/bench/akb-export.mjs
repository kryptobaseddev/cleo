#!/usr/bin/env node
/**
 * Cost of the AKB memory export on the BUILT packages (T16181), for synthetic
 * global stores of three sizes: time of each phase, peak memory, file sizes, disk
 * space while it builds, and how fast the file is read. Each memory adds a graph
 * node and an edge, and one in ten was replaced.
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
import { fileURLToPath } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const SIZES = [100, 1_000, 10_000];
/** Fresh processes for each median. Odd, so that one of them is the median. */
const SAMPLES = 5;
/** All of it, with some seconds left to clean up. */
const MOST_MS = 290_000;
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

/** The steps of the export, one after the other, each with its time. */
async function phases(storePath, file) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { MEMORY_AKB_SCHEMA, planAkbEntries } = await load('memory/pilot/akb-plan');
  const { memoryOrigin, memoryReader, proveMemoryAkb } = await load('memory/pilot/akb-proof');
  const { writeMemoryEntries } = await load('memory/pilot/akb-export');
  const times = {};
  const timed = async (name, step) => {
    const start = performance.now();
    const result = await step();
    times[name] = performance.now() - start;
    return result;
  };
  const engine = loadAkbEngine('akb');
  const rows = [];
  const report = await timed('read', () =>
    exportMemoryTables(storePath, 'global', (row) => rows.push(row)),
  );
  const plan = await timed('plan', () => planAkbEntries(rows, scope));
  const origin = memoryOrigin(scope, device, report);
  const store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
  await timed('write', () => writeMemoryEntries(engine, store, origin, plan.entries));
  await timed('index', () => store.searchIndex(memoryReader(scope, 'personal')));
  await store.close();
  const reader = await engine.openStore(file);
  const proof = await timed('prove', () => proveMemoryAkb(reader, scope, { report, plan, origin }));
  await reader.close();
  assert.equal(proof.ok, true);
  return times;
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
  const hits = await reader.search(actor, WORDS[0], { limit: 2 });
  await reader.close();
  assert.equal(hits.length, 2);
  return {
    total,
    rss,
    akb,
    index,
    rows: report.tables.reduce((sum, { carried }) => sum + carried, 0),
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

function get(file, asks) {
  const { actor, keys } = JSON.parse(asks);
  return askTwice(file, async (reader, nth) => {
    assert.equal((await reader.get(actor, keys[nth]))?.key, keys[nth]);
  });
}

async function search(file, asks) {
  const { actor } = JSON.parse(asks);
  const index = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
  // AKB ignores an index that does not fit without a word. It parses one that it uses.
  const { parse } = JSON;
  let used = false;
  JSON.parse = (text, ...more) => {
    used ||= text === index.content;
    return parse(text, ...more);
  };
  const times = await askTwice(file, async (reader, nth) => {
    assert((await reader.search(actor, WORDS[nth], { index })).length > 0);
  });
  assert(used, 'the saved index was not used');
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

The export and its phases are **single runs**: read them as a size, not as a precise figure. The phases come from a second export, step by step. Only the reading times are medians, of ${SAMPLES} fresh processes each; "first" counts from the start of the process.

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
      print('single run', [
        ['rows carried', done.rows],
        ['whole export', ms(done.total)],
        ['peak memory', mib(done.rss)],
        ['AKB file', mib(done.akb)],
        ['AKB file per row carried', `${(done.akb / done.rows).toFixed(0)} bytes`],
        ['saved index', mib(done.index)],
        ['most disk space while building', mib(done.peak)],
      ]);

      for (const [step, name] of [
        ['get', 'get'],
        ['search', 'search with the saved index'],
      ]) {
        doing = `${size}: ${name}`;
        const taken = [];
        for (let i = 0; i < SAMPLES; i++) {
          const times = run(step, file('whole'), JSON.stringify(done.asks));
          if (!times) return false;
          taken.push(times);
        }
        const median = (key) =>
          taken.map((times) => times[key]).sort((a, b) => a - b)[(SAMPLES - 1) / 2];
        print(`median of ${SAMPLES}`, [
          [`first ${name}, start included`, ms(median('first'))],
          [`later ${name}, same process`, ms(median('later'))],
        ]);
      }

      doing = `${size}: the phases`;
      const times = run('phases', store, file('phases'));
      if (!times) return false;
      print(
        'single run',
        Object.entries(times).map(([name, value]) => [`phase: ${name}`, ms(value)]),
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
  const steps = { make: makeStore, whole, get, search, phases };
  writeSync(3, JSON.stringify((await steps[step](...args)) ?? {}));
} else {
  const asked = process.argv.slice(2).map(Number);
  main(asked.length > 0 ? asked : SIZES);
}
