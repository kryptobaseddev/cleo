#!/usr/bin/env node
/**
 * Cost of the checked reader of the AKB memory pilot on the BUILT packages (T16300),
 * for synthetic project stores of three sizes: ten calls of `get`, one by one.
 *
 * "ordinary" and "pinned" go through the same loader, gate and permission checks. They
 * differ only in what the gate asks of the engine: "pinned" names the last change of
 * the file in every read. The gate has no such option, so this script adds it to the
 * engine's own `get` in the process that measures. "raw" is the reader of the loader
 * without the gate, which answers however old the file is.
 *
 * Each is measured on a store that rests, and with a commit of another connection
 * before every call that touches a task and no memory. These processes have opened and
 * closed the file once before, so their opening is a warm reopen. What a cold one costs
 * is measured apart: from the start of a fresh process to its first permitted answer.
 *
 * "each call" is the ordinary reader opened, asked once and closed again for every call.
 * A second table takes one checked opening apart, step by step as `akb-read.ts` does it.
 *
 * It only runs when called: CI does not. After twenty minutes it stops, says where, and
 * fails.
 *
 * Usage (after `pnpm run build`): node scripts/bench/akb-read.mjs [memories ...]
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const SIZES = [100, 1_000, 10_000];
/** Fresh processes for each median. Odd, so that one of them is the median. */
const SAMPLES = 5;
const CALLS = 10;
/** Processes for the calls with commits, by size: at 10,000 each call takes a digest of a second. */
const commitSamples = (size) => (size < 10_000 ? SAMPLES : 3);
/** Calls in a process that opens the file anew for each: at 10,000 an opening takes ten seconds. */
const REOPENED = 2;
/** All of it. */
const MOST_MS = 1_200_000;
const ARMS = ['raw', 'ordinary', 'pinned'];
const WORDS = 'queue cache index retry batch token parser writer reader ledger branch'.split(' ');
const scope = { scope: 'project', projectId: 'synthetic-one' };
const load = (path) => import(new URL(`../../packages/core/dist/${path}.js`, import.meta.url).href);

/** An empty project store with every table, as CLEO opens it, in the temporary folder. */
async function makeEmpty() {
  const { AKB_READ_ROOT: root, CLEO_DIR: folder, CLEO_PROJECT_ROOT: project } = process.env;
  assert(root && folder.startsWith(root + sep) && project.startsWith(root + sep));
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'cleo.db');
  if (existsSync(path)) return path;
  const { openDualScopeDb } = await load('store/dual-scope-db');
  const handle = await openDualScopeDb('project', project);
  assert.equal(handle.dbPath, path);
  await (await load('store/sqlite')).getDb(project);
  await (await load('store/memory-sqlite')).getBrainDb(project);
  await (await load('store/conduit-sqlite')).bindConduitDomain(project);
  (await load('memory/brain-search')).ensureFts5Tables(handle.db.$client);
  handle.close();
  return path;
}

/** A project store with `count` memories, a node and an edge for each, and one task; and its export. */
async function make(storePath, file, device, count) {
  mkdirSync(dirname(storePath));
  writeFileSync(
    join(dirname(storePath), 'project-info.json'),
    JSON.stringify({ projectId: scope.projectId }),
  );
  // The pilot reads no store in a folder named .cleo, so the memories go into a copy.
  const empty = await makeEmpty();
  for (const part of ['', '-wal']) {
    if (existsSync(empty + part)) copyFileSync(empty + part, storePath + part);
  }
  const db = new DatabaseSync(storePath);
  const memory = db.prepare(
    `INSERT INTO main.brain_observations (id, type, title, narrative, created_at)
     VALUES (?, 'discovery', ?, ?, ?)`,
  );
  const node = db.prepare(
    `INSERT INTO main.brain_page_nodes (id, node_type, label, created_at, last_activity_at)
     VALUES (?, 'observation', ?, ?, ?)`,
  );
  const edge = db.prepare(
    `INSERT INTO main.brain_page_edges (from_id, to_id, edge_type, created_at)
     VALUES (?, ?, 'supports', ?)`,
  );
  db.exec(`BEGIN; PRAGMA defer_foreign_keys = ON;
    INSERT INTO tasks (id, title, status, created_at)
      VALUES ('T1', 'Synthetic', 'pending', '2026-01-01 00:00:00')`);
  for (let i = 0; i < Number(count); i++) {
    const at = new Date(Date.UTC(2026, 0, 1) + i * 1_000).toISOString();
    const bytes = [...createHash('sha256').update(String(i)).digest()];
    const text = `${bytes.map((byte) => WORDS[byte % WORDS.length]).join(' ')} ${i}`;
    memory.run(`O-${i}`, `Synthetic ${i}`, text, at);
    node.run(`observation:O-${i}`, text, at, at);
    if (i > 0) edge.run(`observation:O-${i}`, `observation:O-${i - 1}`, at);
  }
  db.exec('COMMIT');
  db.close();

  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const { memoryReader } = await load('memory/pilot/akb-proof');
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { tables } = await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device });
  const reader = await loadAkbEngine('akb').openStore(file);
  const hits = await reader.search(memoryReader(scope, 'personal'), WORDS[0], { limit: CALLS });
  await reader.close();
  assert.equal(hits.length, CALLS, 'too few memories to read from');
  return {
    rows: tables.reduce((sum, { rows }) => sum + rows, 0),
    // Every table that is not empty on both sides.
    tables: tables.filter(({ rows, carried }) => rows !== 0 || carried !== 0),
    keys: hits.map(({ key }) => key),
  };
}

/**
 * Make every `get` of the engine name the last change of its file. The gate loads the
 * engine once for a process, so this reaches its readers too.
 *
 * @param {number} [known] - That change. Without it the first `get` asks the file.
 * @returns {() => number} How often the engine was asked in this way.
 */
async function pin(known) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  // Loads and checks the engine. Node then gives the same module again, and opens nothing.
  loadAkbEngine('akb');
  const file = new URL('../../packages/core/vendor/akb/engine-file.mjs', import.meta.url);
  const own = createRequire(import.meta.url)(realpathSync(file)).Akb.prototype;
  const { get } = own;
  assert.equal(typeof get, 'function');
  let last = known;
  let asked = 0;
  own.get = async function (actor, key, opts) {
    last ??= (await this.checkpoint())?.seq;
    assert(Number.isInteger(last), 'the file names no last change');
    asked++;
    return Reflect.apply(get, this, [actor, key, { known: last, ...opts }]);
  };
  return () => asked;
}

/** The reader of the loader alone, or the one behind the gate. */
async function openReader(storePath, file, device, arm) {
  if (arm === 'raw') {
    const { loadAkbEngine } = await load('memory/pilot/akb-engine');
    const { memoryReader } = await load('memory/pilot/akb-proof');
    const raw = await loadAkbEngine('akb').openStore(file);
    const actor = memoryReader(scope, 'personal');
    return { get: (key) => raw.get(actor, key), close: () => raw.close() };
  }
  const { openCurrentMemoryExport } = await load('memory/pilot/akb-read');
  const caller = () => ({ audience: 'personal', history: false });
  return openCurrentMemoryExport({ backend: 'akb', storePath, scope, file, device, caller });
}

/** A commit that touches a task and no memory. */
const commit = (db) => db.prepare("UPDATE tasks SET title = ? WHERE id = 'T1'").run(randomUUID());

/** A stopwatch: `times` holds the milliseconds of each named step. */
function stopwatch() {
  const times = {};
  const timed = async (name, step) => {
    const start = performance.now();
    const result = await step();
    times[name] = performance.now() - start;
    return result;
  };
  return { times, timed };
}

const digestOf = (entries) =>
  createHash('sha256')
    .update(JSON.stringify(entries.map(({ title, data, citation }) => [title, data, citation])))
    .digest('hex');

/** Milliseconds from the start of this process by its parent to the first answer. */
async function first(storePath, file, device, key, arm) {
  const asked = arm === 'pinned' ? await pin() : () => 0;
  const reader = await openReader(storePath, file, device, arm);
  const entry = await reader.get(key);
  const time = performance.timeOrigin + performance.now() - Number(process.env.AKB_READ_STARTED);
  assert.equal(entry?.key, key);
  assert.equal(asked(), arm === 'pinned' ? 1 : 0);
  await reader.close();
  return { time, said: digestOf([entry]) };
}

/** What a checked opening does, step by step without the gate; then the gate itself. */
async function parts(storePath, file, device, key) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { memoryReader, readMemoryOrigin } = await load('memory/pilot/akb-proof');
  const { exportMemoryTables } = await load('memory/pilot/export');
  await load('memory/pilot/akb-read');
  const { times, timed } = stopwatch();
  const digest = () => exportMemoryTables(storePath, scope.scope);

  const raw = await timed('loader and file checks', () => loadAkbEngine('akb').openStore(file));
  const broken = await timed('verifyIntegrity', () => raw.verifyIntegrity());
  assert.equal(broken.length, 0);
  // The real function, whose own integrity check was timed above and is left out here.
  const checked = {
    verifyIntegrity: async () => broken,
    readTables: (read) => raw.readTables(read),
  };
  const origin = await timed('origin', () => readMemoryOrigin(checked));
  assert.equal(origin?.device, device);
  await timed('store digest', digest);
  const plain = await timed('first answer', () => raw.get(memoryReader(scope, 'personal'), key));
  await raw.close();

  const reader = await timed('whole opening', () =>
    openReader(storePath, file, device, 'ordinary'),
  );
  const writer = new DatabaseSync(storePath);
  commit(writer);
  writer.close();
  await timed('digest after a commit', digest);
  const entry = await timed('call after a commit', () => reader.get(key));
  await reader.close();
  assert.equal(entry?.key, key);
  assert.equal(digestOf([plain]), digestOf([entry]));
  return { times, said: digestOf([entry]) };
}

/** Calls that each open the file through the gate, ask once and close it. */
async function reopened(storePath, file, device, keys) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  await load('memory/pilot/akb-read');
  // As in `calls`: an engine that has opened this file once.
  await (await loadAkbEngine('akb').openStore(file)).close();
  const { times, timed } = stopwatch();
  const said = [];
  for (const [i, key] of JSON.parse(keys).slice(0, REOPENED).entries()) {
    const entry = await timed(`get ${i + 1}`, async () => {
      const reader = await openReader(storePath, file, device, 'ordinary');
      const found = await reader.get(key);
      await reader.close();
      return found;
    });
    said.push(digestOf([entry]));
  }
  return { times, said };
}

/** Ten calls, one after the other, and how long each took in milliseconds. */
async function calls(storePath, file, device, keys, arm, commits) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  // Loaded before anything is timed.
  await load('memory/pilot/akb-read');
  const { exportMemoryTables } = await load('memory/pilot/export');

  // In every arm, so that all start with an engine that has opened this file once.
  const before = await loadAkbEngine('akb').openStore(file);
  const known = (await before.checkpoint())?.seq;
  await before.close();
  const asked = arm === 'pinned' ? await pin(known) : () => 0;

  const { times, timed } = stopwatch();
  const reader = await timed('warm reopen', () => openReader(storePath, file, device, arm));

  const writer = new DatabaseSync(storePath);
  const watcher = new DatabaseSync(storePath, { readOnly: true });
  const version = () => watcher.prepare('PRAGMA data_version').get().data_version;
  const said = [];
  for (const [i, key] of JSON.parse(keys).entries()) {
    if (commits === 'true') {
      const before = version();
      commit(writer);
      assert.notEqual(version(), before, 'the commit did not reach the store');
    }
    const entry = await timed(`get ${i + 1}`, () => reader.get(key));
    assert.equal(entry?.key, key);
    said.push(digestOf([entry]));
  }
  assert.equal(asked(), arm === 'pinned' ? CALLS : 0);
  watcher.close();
  writer.close();
  await reader.close();
  await timed('digest', () => exportMemoryTables(storePath, scope.scope));
  return { times, said };
}

function main(sizes) {
  assert(sizes.every((size) => Number.isInteger(size) && size >= CALLS));
  const started = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-akb-read-')));
  let doing = '';
  try {
    const env = sandboxEnvironment(root);
    const stores = join(root, 'stores');
    mkdirSync(stores);
    const device = randomUUID();

    /** Every step in a fresh process, whose homes all lie in the temporary folder. */
    const run = (step, ...args) => {
      const left = Math.floor(MOST_MS - (performance.now() - started));
      if (left <= 0) return null;
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), step, ...args], {
        encoding: 'utf8',
        cwd: env.CLEO_PROJECT_ROOT,
        env: {
          ...env,
          AKB_READ_ROOT: root,
          AKB_READ_STARTED: String(performance.timeOrigin + performance.now()),
        },
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        timeout: left,
      });
      if (child.error?.code === 'ETIMEDOUT') return null;
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.output[3]);
    };
    const median = (values) => values.sort((a, b) => a - b)[(values.length - 1) / 2];
    const ms = (values) => median(values).toFixed(3);

    console.log(`## Checked reads of an AKB memory export

Node ${process.version} on ${process.platform}-${process.arch} · files cached · milliseconds, medians over fresh processes, as many as "Processes" says

"start to first answer" is the whole of a fresh process that opens the file for the first time and asks once, Node's own start included. "warm reopen" is the opening in a process that has opened and closed the file before; the ten calls follow it. The first does not depend on commits, so it stands once.

"digest" is one digest of the store alone, which the gate takes at the opening and after a commit. "raw" has no gate.

"Opened" says which rows are which. "once": one reader stays open for all ten calls. "each call": every call opens the file, asks once and closes it, so its time holds all three; it is the ordinary reader, for ${REOPENED} calls. Both go through every check of the gate before and after each answer, except "raw".

| Memories | Source rows | Commit before each call | Reader | Opened | Processes | start to first answer | warm reopen | ${Array.from({ length: CALLS }, (_, i) => `get ${i + 1}`).join(' | ')} | digest |
|${' ---: |'.repeat(CALLS + 9)}`);
    const partRows = [];
    const tableRows = [];

    /** Measure one size and print a row for each reader. False when the time is over. */
    const measure = (size) => {
      const store = join(stores, String(size), 'cleo.db');
      const file = join(env.CLEO_HOME, 'akb-pilot', `${size}.akb`);
      doing = `${size}: making the store and its export`;
      const made = run('make', store, file, device, String(size));
      if (!made) return false;
      for (const { table, rows, carried } of made.tables) {
        tableRows.push(`| ${size} | ${table} | ${rows} | ${carried} |`);
      }

      doing = `${size}: the first answers`;
      const firsts = Object.fromEntries(ARMS.map((arm) => [arm, []]));
      const heard = new Set();
      for (let i = 0; i < SAMPLES; i++) {
        for (const arm of ARMS) {
          const one = run('first', store, file, device, made.keys[0], arm);
          if (!one) return false;
          firsts[arm].push(one.time);
          heard.add(one.said);
        }
      }
      assert.equal(heard.size, 1, 'the readers gave different first answers');

      doing = `${size}: the parts of an opening`;
      const opening = [];
      for (let i = 0; i < SAMPLES; i++) {
        const one = run('parts', store, file, device, made.keys[0]);
        if (!one) return false;
        opening.push(one.times);
        heard.add(one.said);
      }
      assert.equal(heard.size, 1, 'the parts gave another first answer');
      const names = Object.keys(opening[0]);
      if (partRows.length === 0) {
        partRows.push(
          `| Memories | ${names.join(' | ')} |`,
          `|${' ---: |'.repeat(names.length + 1)}`,
        );
      }
      const medians = names.map((name) => ms(opening.map((times) => times[name])));
      partRows.push(`| ${[size, ...medians].join(' | ')} |`);

      const keys = JSON.stringify(made.keys);
      doing = `${size}: an opening for each call`;
      const anew = [];
      const answers = new Set();
      const answersAnew = new Set();
      for (let i = 0; i < SAMPLES; i++) {
        const one = run('reopened', store, file, device, keys);
        if (!one) return false;
        anew.push(one.times);
        answersAnew.add(one.said.join());
      }
      const each = Array.from({ length: CALLS }, (_, i) =>
        i < REOPENED ? ms(anew.map((times) => times[`get ${i + 1}`])) : '-',
      );
      console.log(
        `| ${[size, made.rows, 'no', 'ordinary', 'each call', SAMPLES, '-', '-', ...each, '-'].join(' | ')} |`,
      );

      for (const commits of [false, true]) {
        const samples = commits ? commitSamples(size) : SAMPLES;
        doing = `${size}: the calls, ${commits ? 'with' : 'without'} commits`;
        const taken = Object.fromEntries(ARMS.map((arm) => [arm, []]));
        for (let i = 0; i < samples; i++) {
          // Alternate, so that a busy moment on the machine touches all.
          for (const arm of ARMS) {
            const one = run('calls', store, file, device, keys, arm, String(commits));
            if (!one) return false;
            taken[arm].push(one.times);
            answers.add(one.said.join());
            answersAnew.add(one.said.slice(0, REOPENED).join());
          }
        }
        for (const arm of ARMS) {
          const cells = Object.keys(taken[arm][0]).map((name) =>
            ms(taken[arm].map((times) => times[name])),
          );
          const row = [
            size,
            made.rows,
            commits ? 'yes' : 'no',
            arm,
            'once',
            samples,
            commits ? '-' : ms(firsts[arm]),
            ...cells,
          ];
          console.log(`| ${row.join(' | ')} |`);
        }
      }
      assert.equal(answers.size, 1, 'the readers gave different answers');
      assert.equal(answersAnew.size, 1, 'a new opening gave another answer');
      return true;
    };
    const finished = sizes.every(measure);
    console.log(`
## The parts of one checked opening

Medians of ${SAMPLES} fresh processes each. The modules are loaded before. The first five are the steps of the opening one by one, on a reader without the gate: "loader and file checks" opens the file for the first time, "origin" is that step without its verifyIntegrity, "store digest" reads every memory and document row of the store, and "first answer" is one get. "whole opening" is the gate's own, afterwards in the same process. Then another connection commits a change to a task: "digest after a commit" is the digest alone, "call after a commit" one get through the gate that stayed open, which takes its own digest.

${partRows.join('\n')}

## Source rows

The sum of "Rows" is the "Source rows" above: it counts rows that are not carried too. Tables where both numbers are zero are left out. The store here is a project store with one task, and no memory in it replaces another. The one of \`akb-export.mjs\` is a global store where one memory in ten is replaced, so the two counts need not agree.

| Memories | Table | Rows | Carried |
| ---: | --- | ---: | ---: |
${tableRows.join('\n')}`);
    if (!finished) {
      console.log(
        `\nStopped after ${MOST_MS / 1_000} seconds, at ${doing}. The rest was not measured.`,
      );
      process.exitCode = 1;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.AKB_READ_ROOT) {
  const [step, ...args] = process.argv.slice(2);
  writeSync(3, JSON.stringify(await { make, first, parts, reopened, calls }[step](...args)));
} else {
  const asked = process.argv.slice(2).map(Number);
  main(asked.length > 0 ? asked : SIZES);
}
