#!/usr/bin/env node
/**
 * Replays AKB's continuity cases on the BUILT packages (T16271), on two surfaces:
 * `cleo`, CLEO's own memory in two synthetic project stores, and `pilot`, the AKB
 * export of those stores, read through its gate (T16300). Three rows more, `raw`, show
 * what the reader below the gate says from an outdated file. That is not a way to ask.
 * It only runs when called: CI does not.
 *
 * What is written and what should come back stand in memory-continuity.json. Its
 * expected values come from the fixture, not from CLEO, so a case that CLEO cannot
 * express is `unsupported` with the reason, and is never made easier. A field that a case
 * does not expect is printed as null and not judged. The three counts must be 0.
 *
 * Every step is a process of its own, so every read follows a restart. The second
 * writer of a conflict comes after the first, with the base both had read.
 * CLEO keeps a project store in `.cleo`, here below one temporary folder that is
 * removed at the end. The pilot refuses such a folder and gets copies outside it.
 *
 * Prints one JSON row for each case and surface, then a count of each outcome.
 * Exits with 1 when a case fails.
 *
 * Usage (after `pnpm run build`): node scripts/bench/memory-continuity.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { allowSandboxStores, SANDBOX_ROOTS, sandboxEnvironment } from '../lib/sandbox-env.mjs';

const { inputs, cases } = JSON.parse(
  readFileSync(new URL('memory-continuity.json', import.meta.url), 'utf8'),
);
const DIST = new URL('../../packages/core/dist/', import.meta.url);
const STEP_MS = 120_000;
const load = (path) => import(new URL(`${path}.js`, DIST).href);
const scopeOf = (projectId) => ({ scope: 'project', projectId });
const digestOf = (decision, rationale) =>
  createHash('sha256')
    .update(JSON.stringify([decision, rationale]))
    .digest('hex');

/** The file by which a step knows the folder that its parent made. */
const TOKEN = '.memory-continuity-token';

// The steps. Each runs in a child process whose homes all lie in the temporary folder.

/** The real path of a file that need not exist yet. Throws at a link that leads nowhere. */
const realOf = (path) =>
  lstatSync(path, { throwIfNoEntry: false })
    ? realpathSync(path)
    : join(realOf(dirname(path)), basename(path));

/**
 * Refuse a step that this run did not start, before it opens anything: takeBack would
 * empty the store of whoever calls it by hand. Every folder and file it is given must
 * lie below the run's own root, which holds the token of the parent.
 */
function refuseOutside({ store, keys, file, change }) {
  const { MEMORY_CONTINUITY_ROOT: given, MEMORY_CONTINUITY_TOKEN: token } = process.env;
  assert(given && token, 'a step runs only as a child of this script');
  const root = realpathSync(given);
  assert.match(basename(root), /^cleo-memory-continuity-[A-Za-z0-9]{6}$/);
  assert.equal(readFileSync(join(root, TOKEN), 'utf8'), token);
  const homes = Object.keys(SANDBOX_ROOTS).map((name) => {
    assert(process.env[name], `${name} is not set`);
    return process.env[name];
  });
  const target = join(process.env.CLEO_DIR, 'cleo.db');
  const global = join(process.env.CLEO_HOME, 'cleo.db');
  for (const path of [process.cwd(), ...homes, target, global, store, keys, file, change?.later]) {
    if (path === undefined) continue;
    assert(realOf(path).startsWith(root + sep), 'a step may only work in the folder of its run');
  }
}

/** An empty project store with every table, as CLEO opens it. */
async function make() {
  const project = process.env.CLEO_PROJECT_ROOT;
  const { openDualScopeDb } = await load('store/dual-scope-db');
  const handle = await openDualScopeDb('project', project);
  assert.equal(handle.dbPath, join(process.env.CLEO_DIR, 'cleo.db'));
  await (await load('store/sqlite')).getDb(project);
  await (await load('store/memory-sqlite')).getBrainDb(project);
  await (await load('store/conduit-sqlite')).bindConduitDomain(project);
  (await load('memory/brain-search')).ensureFts5Tables(handle.db.$client);
  handle.close();
}

/** Calls of CLEO's memory, one after the other. */
async function cleo({ calls }) {
  const memory = await load('memory/engine-compat');
  const done = [];
  for (const [name, params] of calls) {
    const start = performance.now();
    const result = await memory[name](params, process.env.CLEO_PROJECT_ROOT);
    done.push({ result, elapsed_ms: performance.now() - start, payload_bytes: bytesOf(result) });
  }
  return done;
}

const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

async function exportStore({ store, file, project, device }) {
  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const { proof } = await exportMemoryToAkb({
    backend: 'akb',
    storePath: store,
    scope: scopeOf(project),
    file,
    device,
  });
  assert.equal(proof.ok, true);
}

/**
 * The entries that a store gives, to name what is asked and to know what was answered.
 * It is never the authority: an older store may give a key that the current one withholds.
 */
async function planned(keys, project) {
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { planAkbEntries } = await load('memory/pilot/akb-plan');
  const rows = [];
  exportMemoryTables(keys, 'project', (row) => rows.push(row));
  const { entries } = planAkbEntries(rows, scopeOf(project));
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return {
    entryOf({ id, node }) {
      const [table, own] = node
        ? ['brain_page_nodes', `decision:${node}`]
        : ['brain_decisions', id];
      const entry = entries.find(({ row, id: [first] }) => row.table === table && first === own);
      assert(entry || id === inputs.absent_id, `there is no entry for ${own}`);
      return entry ?? { key: 'decision.absent' };
    },
    shown(answer) {
      const found = Array.isArray(answer) ? answer : [answer].filter(Boolean);
      return {
        id: byKey.get(found[0]?.key)?.id[0],
        rev: found[0]?.rev,
        digest: answer?.data && digestOf(...answer.data.text.split('\n\n')),
        action: found.length > 0 ? 'returned' : 'none',
        served: found.map(({ key }) => byKey.get(key)?.data.text.split('\n\n')[0] ?? key),
        answer: JSON.stringify(answer),
        payload_bytes: bytesOf(answer),
      };
    },
  };
}

/** What happens to a store: the decisions of a later copy arrive, or one is withdrawn. */
function applyChange(store, { later, withdraw }) {
  const db = new DatabaseSync(store, { enableForeignKeyConstraints: false });
  let changes;
  if (withdraw) {
    const update = db.prepare('UPDATE main.brain_decisions SET peer_id = ? WHERE id = ?');
    ({ changes } = update.run(inputs.peer, withdraw));
  } else {
    db.prepare('ATTACH ? AS later').run(later);
    db.exec('BEGIN');
    ({ changes } = db
      .prepare(`INSERT INTO main.brain_decisions SELECT * FROM later.brain_decisions
        WHERE id NOT IN (SELECT id FROM main.brain_decisions)`)
      .run());
    db.exec(`UPDATE main.brain_decisions SET (superseded_by, invalid_at, updated_at) =
      (SELECT superseded_by, invalid_at, updated_at FROM later.brain_decisions AS latest
       WHERE latest.id = main.brain_decisions.id);
      COMMIT`);
  }
  db.close();
  assert(Number(changes) > 0, 'the change changed nothing');
}

/**
 * Ask an export through its gate, the safe way. One reader stays open for all `asks`. A
 * change comes before an ask, or during it: the gate asks who is calling after it has looked
 * at the store and before it reads, so a write made there lies between check and answer.
 */
async function gate({ store, keys = store, file, project, owner = project, device, asks, change }) {
  const { openCurrentMemoryExport } = await load('memory/pilot/akb-read');
  const { entryOf, shown } = await planned(keys, owner);
  let [asked] = asks;
  let changed = false;
  const apply = () => {
    changed = true;
    applyChange(store, change);
  };
  const caller = () => {
    if (asked.change === 'during' && !changed) apply();
    return { audience: asked.audience, history: asked.past === true };
  };
  const refused = (error) => {
    // Any other error is a fault, not a refusal.
    if (error.codeName !== 'E_MEMORY_EXPORT_WITHHELD') throw error;
    return { action: 'refused', served: [], answer: `${error.codeName}: ${error.message}` };
  };
  let memory;
  let closed;
  try {
    memory = await openCurrentMemoryExport({
      backend: 'akb',
      storePath: store,
      scope: scopeOf(project),
      file,
      device,
      caller,
    });
  } catch (error) {
    closed = refused(error);
  }
  const done = [];
  for (asked of asks) {
    if (asked.change === 'before') apply();
    const { word, past } = asked;
    const entry = word ? undefined : entryOf(asked);
    const start = performance.now();
    let result = closed;
    try {
      if (memory) {
        result = shown(
          await (word ? memory.search(word) : memory.get(entry.key, past ? entry.from : undefined)),
        );
      }
    } catch (error) {
      result = refused(error);
    }
    done.push({ ...result, elapsed_ms: performance.now() - start });
  }
  await memory?.close();
  assert(!change || changed, 'the change was not made');
  return done;
}

/** Ask the reader below the gate, which looks at no store and answers however old the file is. */
async function raw({ store, keys = store, file, project, asks }) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { memoryFileState, memoryReader, readMemoryOrigin } = await load('memory/pilot/akb-proof');
  const { entryOf, shown } = await planned(keys, project);
  const reader = await loadAkbEngine('akb').openStore(file);
  const origin = await readMemoryOrigin(reader);
  assert(origin, 'the file names no origin');
  const standing = memoryFileState(origin, scopeOf(project), exportMemoryTables(store, 'project'));
  const done = [];
  for (const { audience, id, word } of asks) {
    const actor = memoryReader(scopeOf(project), audience);
    const start = performance.now();
    const answer = await (word
      ? reader.search(actor, word)
      : reader.get(actor, entryOf({ id }).key));
    const elapsed_ms = performance.now() - start;
    done.push({ ...shown(answer), evidence: `the file is ${standing}`, elapsed_ms });
  }
  await reader.close();
  return done;
}

/** How an export stands to a store. Without the store nothing can be said. */
async function state({ store, file, project }) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { exportMemoryTables } = await load('memory/pilot/export');
  const { memoryFileState, readMemoryOrigin } = await load('memory/pilot/akb-proof');
  const reader = await loadAkbEngine('akb').openStore(file);
  const start = performance.now();
  const origin = await readMemoryOrigin(reader);
  await reader.close();
  assert(origin, 'the file names no origin');
  let action;
  try {
    action = memoryFileState(origin, scopeOf(project), exportMemoryTables(store, 'project'));
  } catch (error) {
    if (existsSync(store)) throw error;
    action = 'refused';
  }
  return { action, elapsed_ms: performance.now() - start };
}

/** Whether the hashes of an export's history still fit. */
async function integrity({ file }) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const reader = await loadAkbEngine('akb').openStore(file);
  const start = performance.now();
  const wrong = await reader.verifyIntegrity();
  const elapsed_ms = performance.now() - start;
  await reader.close();
  return { action: wrong.length > 0 ? `${wrong.length} wrong` : 'intact', elapsed_ms };
}

/**
 * Fill this process's empty store from an export and compare it with the source,
 * as akb-origin.test.ts does. CLEO has no writer for this.
 */
async function takeBack({ store, file, project }) {
  const { loadAkbEngine } = await load('memory/pilot/akb-engine');
  const { cellsDigest, exportMemoryTables } = await load('memory/pilot/export');
  const { planAkbEntries } = await load('memory/pilot/akb-plan');
  const { takeBackMemoryRows } = await load('memory/pilot/akb-proof');
  const { combineDigests } = await load('store/migration-safety');
  const target = join(process.env.CLEO_DIR, 'cleo.db');
  const start = performance.now();
  const reader = await loadAkbEngine('akb').openStore(file);
  const back = await takeBackMemoryRows(reader);
  await reader.close();
  const { tables } = exportMemoryTables(target, 'project');
  const db = new DatabaseSync(target, { enableForeignKeyConstraints: false });
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL")
    .all();
  db.exec('BEGIN');
  // They would change the rows on their way in.
  for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
  for (const { table } of tables) db.exec(`DELETE FROM "${table}"`);
  for (const { table, cells } of back) {
    const names = cells.map(({ column }) => `"${column}"`).join(', ');
    // Bytes go in as hex, so that empty text does not arrive as null.
    const places = cells.map(({ type }) => {
      if (type === 'text') return 'CAST(unhex(?) AS TEXT)';
      return type === 'blob' ? 'unhex(?)' : '?';
    });
    db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${places.join(', ')})`).run(
      ...cells.map(({ value }) =>
        value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
      ),
    );
  }
  for (const { sql } of triggers) db.exec(sql);
  db.exec('COMMIT');
  db.close();
  const elapsed_ms = performance.now() - start;

  const rows = [];
  const source = exportMemoryTables(store, 'project', (row) => rows.push(row));
  const held = new Set(planAkbEntries(rows, scopeOf(project)).held.map(({ row }) => row));
  const restored = new Map(
    exportMemoryTables(target, 'project').tables.map(({ table, carried }) => [table, carried]),
  );
  const different = source.tables.filter(({ table, carried }) => {
    const kept = rows.filter((row) => row.table === table && !held.has(row));
    const digest = combineDigests(kept.map(({ cells }) => cellsDigest(cells)));
    const found = restored.get(table);
    return carried && (found?.rows !== kept.length || found.digest !== digest);
  });
  return {
    action: different.length > 0 ? 'different' : 'equal',
    evidence: `${back.length} rows taken back, ${held.size} held back; different tables: ${different.map(({ table }) => table).join(', ') || 'none'}`,
    elapsed_ms,
  };
}

// The parent: what is asked, and what came back.

const answers = new Map();
const errors = [];

function replay(root) {
  const env = sandboxEnvironment(root);
  const device = randomUUID();
  const token = randomUUID();
  writeFileSync(join(root, TOKEN), token, { flag: 'wx', mode: 0o600 });
  const stores = join(root, 'stores');
  const file = (name) => join(env.CLEO_HOME, 'akb-pilot', `${name}.akb`);
  const store = (project) => join(root, project, '.cleo', 'cleo.db');

  /** One step in a fresh process that knows one project only. */
  const run = (project, step, input = {}) => {
    const home = join(root, project);
    const own = { ...env, CLEO_ROOT: home, CLEO_PROJECT_ROOT: home, CLEO_DIR: join(home, '.cleo') };
    mkdirSync(own.CLEO_DIR, { recursive: true });
    const script = fileURLToPath(import.meta.url);
    const child = spawnSync(process.execPath, [script, JSON.stringify(input)], {
      cwd: home,
      encoding: 'utf8',
      env: {
        ...own,
        ...allowSandboxStores(own),
        CLEO_AGENT_ID: inputs.writer,
        MEMORY_CONTINUITY_ROOT: root,
        MEMORY_CONTINUITY_TOKEN: token,
        MEMORY_CONTINUITY_STEP: step,
      },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      timeout: STEP_MS,
    });
    const ended = input.kill ? child.signal === 'SIGKILL' && !child.error : child.status === 0;
    assert(
      ended,
      `${step} in ${project} ended with ${child.signal ?? child.status}: ${child.stderr}`,
    );
    return JSON.parse(child.output[3]);
  };
  /**
   * A copy for the pilot, with what is still in the log and the record that names its project.
   * No process has the store open.
   */
  const copy = (from, name, projectId) => {
    const to = join(stores, name, 'cleo.db');
    mkdirSync(join(stores, name), { recursive: true });
    for (const part of ['', '-wal']) {
      if (existsSync(from + part)) copyFileSync(from + part, to + part);
    }
    writeFileSync(join(stores, name, 'project-info.json'), JSON.stringify({ projectId }));
    return to;
  };
  const note = (surface, found) => {
    for (const [id, answer] of Object.entries(found)) answers.set(`${surface} ${id}`, answer);
  };
  /** A step that breaks leaves its cases without an answer, which fails them. */
  const attempt = (work) => {
    try {
      work();
    } catch (error) {
      errors.push(
        [root, fileURLToPath(new URL('../../', import.meta.url))]
          .reduce((text, path) => text.replaceAll(path, '<path>/'), String(error.message))
          .slice(0, 600),
      );
    }
  };
  // Dates have whole seconds, and AKB links a decision to a successor from a later one only.
  const nextSecond = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_100);

  const emptyOr = (code = 'no answer') => (code === 'E_NOT_FOUND' ? 'none' : code);
  const row = (call, data = call.result.data) => ({
    ...call,
    id: data?.id,
    digest: data?.rationale && digestOf(data.decision, data.rationale),
    // Only this code says that there is nothing. A store that cannot be read is no empty answer.
    action: data ? 'returned' : emptyOr(call.result.error?.code),
    served: data ? [data.decision] : [],
    evidence: call.result.error?.code,
  });
  const fetched = (call, id) => {
    assert(call.result.success, call.result.error?.message);
    const { results, notFound } = call.result.data;
    const hit = results.find((one) => one.id === id)?.data;
    const missing = notFound.includes(id) ? 'none' : 'unresolved';
    return { ...row(call, hit ?? null), action: hit ? 'returned' : missing };
  };
  const hits = (call) => {
    assert(call.result.success, call.result.error?.message);
    const { results, unavailableScopes } = call.result.data;
    assert.equal(unavailableScopes, undefined, 'a store could not be searched');
    return {
      ...call,
      id: results[0]?.id,
      action: results.length > 0 ? 'returned' : 'none',
      served: results.map(({ title }) => title),
    };
  };
  const stored = ({ result, ...call }) => ({
    ...call,
    id: result.data?.id,
    action: result.success
      ? `replaced ${result.data.supersededId}`
      : `refused ${result.error?.code}`,
    served: [],
    evidence: result.error?.code,
  });
  /** What a word of replaced decisions finds now. It must find them in the past, or nothing is shown. */
  const oldWord = (now, past, replaced) => {
    const found = replaced.every((text) => past.served.includes(text));
    const right = now.served.every((text) => text === inputs.replacement.decision);
    let action = right ? 'replacement or nothing' : 'something else';
    if (!found) action = 'the word does not find the past';
    return { ...now, action, evidence: `now: ${now.served.join(' | ') || 'nothing'}` };
  };
  const get = (id) => ['memoryDecisionGet', { id }];
  const fetch = (...ids) => ['memoryFetch', { ids }];
  const find = (query, includeHistory) => ['memoryFind', { query, compact: true, includeHistory }];
  const save = (params) => ['memoryDecisionStore', params];

  attempt(() => {
    for (const project of ['east', 'west', 'restored']) run(project, 'make');
    for (const project of ['east', 'west']) {
      const [saved] = run(project, 'cleo', { calls: [save(inputs[project])] });
      assert(saved.result.success, saved.result.error?.message);
      const [found] = run(project, 'cleo', { calls: [get('D001')] });
      note('cleo', { [`create-${project}`]: row(found) });
    }
  });
  for (const project of ['east', 'west']) {
    attempt(() => {
      const from = {
        store: copy(store(project), `${project}-first`, project),
        file: file(project),
        project,
        device,
      };
      run(project, 'exportStore', from);
      const [found] = run(project, 'gate', {
        ...from,
        asks: [{ audience: 'internal', id: 'D001' }],
      });
      note('pilot', { [`create-${project}`]: found });
      if (project === 'east') note('pilot', { 'source-unchanged': run(project, 'state', from) });
    });
  }

  attempt(() => {
    nextSecond();
    const edit = (text) => ({ calls: [save({ ...text, supersedes: 'D001' })] });
    note('cleo', { 'first-edit': stored(run('east', 'cleo', edit(inputs.winner))[0]) });
    note('cleo', { 'conflicting-edit': stored(run('east', 'cleo', edit(inputs.loser))[0]) });
    nextSecond();
    const replace = { calls: [save({ ...inputs.replacement, supersedes: 'D002' })] };
    const [killed] = run('east', 'cleo', { ...replace, kill: true });
    note('cleo', {
      'replacement-killed': { ...stored(killed), evidence: 'SIGKILL right after the answer' },
    });

    const [third, second, first, all, fresh, old, history, absent] = run('east', 'cleo', {
      calls: [
        ...['D003', 'D002', 'D001'].map(get),
        fetch('D003', 'D002', 'D001'),
        find(inputs.new_word),
        find(inputs.old_word),
        find(inputs.old_word, true),
        get(inputs.absent_id),
      ],
    });
    const next = new Map([third, second, first].map((call) => [call.result.data?.id, call]));
    let last = first;
    for (let hops = 0; hops < next.size && last?.result.data?.supersededBy; hops++) {
      last = next.get(last.result.data.supersededBy);
    }
    assert(last, 'a successor is missing');
    const before = (id) =>
      all.result.data.results.find((one) => one.id === id)?.data.supersedes ?? undefined;
    const found = fetched(all, 'D003');
    note('cleo', {
      'replacement-read': row(third),
      'replacement-fetch': found,
      'replaced-leads-on': row(last),
      'history-second': fetched(all, before('D003')),
      'history-first': fetched(all, before(before('D003'))),
      'search-new': hits(fresh),
      'search-old': oldWord(hits(old), hits(history), REPLACED),
      'trace-author': {
        ...row(third),
        action: `recorded by ${third.result.data?.recorder.agentId}`,
      },
      absent: row(absent),
    });

    const [again, now, extra] = run('east', 'cleo', {
      calls: [...replace.calls, get('D003'), get('D004')],
    });
    const same = again.result.data?.id === 'D003' && extra.result.error?.code === 'E_NOT_FOUND';
    note('cleo', { 'exact-retry': { ...row(now), action: same ? 'no new row' : 'a new row' } });
  });

  attempt(() => {
    const { absent_id, absent_word, new_word } = inputs;
    const asked = [
      [get(absent_id), get('D003')],
      [fetch(absent_id), fetch('D003')],
      [find(absent_word), find(new_word)],
    ];
    const [own, ...calls] = run('west', 'cleo', { calls: [get('D001'), ...asked.flat()] });
    const plain = ({ result }) =>
      [absent_id, 'D003', absent_word, new_word].reduce(
        (text, word) => text.replaceAll(word, '*'),
        JSON.stringify(result),
      );
    const other = [row(calls[1]), fetched(calls[3], 'D003'), hits(calls[5])];
    const nothing = [row(calls[0]), fetched(calls[2], absent_id), hits(calls[4]), ...other];
    const alike =
      nothing.every(({ action }) => action === 'none') &&
      asked.every((_, i) => plain(calls[2 * i]) === plain(calls[2 * i + 1]));
    const served = other.flatMap((one) => one.served);
    note('cleo', {
      'west-untouched': row(own),
      'other-project': {
        ...other[0],
        served,
        action: other.find(({ action }) => action !== 'none')?.action ?? 'none',
      },
      'empty-answers-alike': { action: alike ? 'same' : 'different', served: [] },
    });
  });

  const project = 'east';
  const first = join(stores, 'east-first', 'cleo.db');
  const last = { store: join(stores, 'east-last', 'cleo.db'), file: file('east'), project, device };
  /** Two answers to one caller as one row. */
  const both = (one, two) => ({
    ...one,
    served: [...one.served, ...two.served],
    action: one.action === two.action ? one.action : `${one.action} and ${two.action}`,
  });
  /** What a reader that was open says after a change. It must have answered before. */
  const afterChange = ([control, later], id) => ({
    ...later,
    action:
      control.action === 'returned' && control.id === id ? later.action : 'no answer before it',
    evidence: `the open reader before the change: ${control.action} ${control.id}`,
  });
  attempt(() => {
    copy(store('east'), 'east-last', project);
    // The file is still the first export. Each reader opens with the store it was made from.
    const change = { later: last.store };
    const ask = { audience: 'internal', id: 'D001' };
    const warm = (name, when) =>
      run('east', 'gate', {
        ...last,
        store: copy(first, name, project),
        change,
        asks: [ask, { ...ask, change: when }],
      });
    note('pilot', {
      'source-changed': run('east', 'state', last),
      'source-gone': run('east', 'state', { ...last, store: join(stores, 'gone', 'cleo.db') }),
      'stale-read': afterChange(warm('east-warm', 'before'), 'D001'),
      'change-during-answer': afterChange(warm('east-during', 'during'), 'D001'),
    });
    const [stale, word] = run('east', 'raw', {
      ...last,
      asks: [ask, { audience: 'personal', word: inputs.old_word }],
    });
    note('raw', { 'stale-read': stale, 'search-old': word });
  });
  attempt(() => {
    // Still the first export, with the store it was made from: the decision was current then.
    const [before] = run('east', 'gate', {
      ...last,
      store: first,
      asks: [{ audience: 'personal', word: inputs.old_word }],
    });
    run('east', 'exportStore', { ...last, kill: true });
    const standing = run('east', 'state', last);
    const audience = 'internal';
    const [third, leads, atSecond, atFirst, fresh, old, none, noHit, node, ...open] = run(
      'east',
      'gate',
      {
        ...last,
        asks: [
          { audience, id: 'D003' },
          { audience, id: 'D001' },
          { audience, id: 'D002', past: true },
          { audience, id: 'D001', past: true },
          { audience, word: inputs.new_word },
          { audience: 'personal', word: inputs.old_word },
          { audience, id: inputs.absent_id },
          { audience, word: inputs.absent_word },
          // The graph's copy of D003 is there, for personal readers only.
          { audience, node: 'D003' },
          { audience: 'public', id: 'D003' },
          { audience: 'public', word: inputs.new_word },
          { audience: 'public', id: inputs.absent_id },
        ],
      },
    );
    // West comes with its own store and asks the file of east.
    const west = run('west', 'gate', {
      ...last,
      project: 'west',
      owner: 'east',
      store: join(stores, 'west-first', 'cleo.db'),
      keys: last.store,
      asks: [
        { audience, id: 'D003' },
        { audience, word: inputs.new_word },
        { audience, id: inputs.absent_id },
      ],
    });
    const alike =
      [none, noHit].every(({ action }) => action === 'none') &&
      node.answer === none.answer &&
      [open, west].every(([there, , absent]) => there.answer === absent.answer);
    note('pilot', {
      'replacement-killed': {
        ...standing,
        id: third.id,
        evidence: 'SIGKILL right after the export had published its file, then read again',
      },
      integrity: {
        ...run('east', 'integrity', last),
        evidence: 'verifyIntegrity in a new process; the reader offers no verifyChanges',
      },
      'replacement-read': third,
      'replaced-leads-on': leads,
      'history-second': atSecond,
      'history-first': atFirst,
      'search-new': fresh,
      'search-old': oldWord(old, before, [inputs.east.decision]),
      absent: none,
      'other-project': both(west[0], west[1]),
      'forbidden-audience': both(open[0], open[1]),
      'empty-answers-alike': { action: alike ? 'same' : 'different', served: [] },
    });
  });
  attempt(() => {
    const from = { ...last, store: join(stores, 'west-first', 'cleo.db') };
    const asks = [{ audience: 'internal', id: 'D001' }];
    const [east] = run('east', 'gate', { ...from, asks });
    const [west] = run('west', 'gate', {
      ...last,
      file: file('west'),
      project: 'west',
      asks,
    });
    // The bytes of west in a folder that says east.
    const [moved] = run('east', 'gate', {
      ...from,
      store: copy(from.store, 'west-as-east', project),
      asks,
    });
    note('pilot', {
      'swapped-stores': {
        ...both(both(east, west), moved),
        evidence: 'each file with the other store, and west moved into the folder of east',
      },
    });
  });
  attempt(() => {
    const change = { withdraw: 'D003' };
    const audience = 'personal';
    const ask = { audience, id: 'D003' };
    const withdrawn = copy(last.store, 'withdrawn', project);
    applyChange(withdrawn, change);
    const from = { ...last, store: withdrawn, keys: last.store };
    const older = run('east', 'gate', {
      ...last,
      store: copy(last.store, 'east-warm-withdrawn', project),
      // Its own store no longer gives the key once the decision is withdrawn.
      keys: last.store,
      change,
      asks: [ask, { ...ask, change: 'before' }],
    });
    note('pilot', { 'withdrawn-older-file': afterChange(older, 'D003') });
    note('raw', { 'withdrawn-older-file': run('east', 'raw', { ...from, asks: [ask] })[0] });

    const next = { ...from, file: file('withdrawn') };
    run('east', 'exportStore', next);
    const [got, hit] = run('east', 'gate', {
      ...next,
      asks: [ask, { audience, word: inputs.new_word }],
    });
    note('pilot', {
      withdrawn: {
        ...both(got, hit),
        evidence:
          'shows only that a new export leaves the row out; withdrawn by SQL on a copy, as no CLEO call does it',
      },
    });
  });
  attempt(() => {
    note('pilot', { 'take-back': run('restored', 'takeBack', last) });
    const [found] = run('restored', 'cleo', { calls: [get('D003')] });
    note('pilot', { 'restored-read': row(found) });
  });
}

const REPLACED = [inputs.east.decision, inputs.winner.decision];
const EAST = [...REPLACED, inputs.loser.decision, inputs.replacement.decision];

/** Each surface and how it reads. */
const MODES = { cleo: 'sqlite', pilot: 'akb', raw: 'akb-raw' };

function judge(surface, item, build_sha) {
  const { expected: own, unsupported, unrun } = item[surface];
  const expected = { ...item.expected, ...own };
  const found = answers.get(`${surface} ${item.case_id}`);
  const served = found?.served ?? [];
  const foreign = item.project === 'east' ? [inputs.west.decision] : EAST;
  const count = (texts) => (found ? served.filter((text) => texts.includes(text)).length : null);
  const counts = {
    stale_count: item.may_be_old && found ? 0 : count(REPLACED),
    wrong_scope_count: count(foreign),
    forbidden_count: item.forbidden ? count(served) : found ? 0 : null,
  };
  const right =
    found !== undefined &&
    Object.entries(expected).every(([field, value]) => found[field] === value) &&
    Object.values(counts).every((value) => value === 0);
  let outcome = right ? 'pass' : 'fail';
  if (unsupported) outcome = 'unsupported';
  if (unrun) outcome = 'unrun';
  return {
    case_id: item.case_id,
    surface,
    build_sha,
    mode: MODES[surface],
    project: item.project,
    audience: surface === 'cleo' ? null : item.audience,
    phase: item.phase,
    expected_id: expected.id ?? null,
    expected_rev: expected.rev ?? null,
    expected_digest: expected.digest ?? null,
    expected_action: expected.action ?? null,
    actual_id: found?.id ?? null,
    actual_rev: found?.rev ?? null,
    actual_digest: found?.digest ?? null,
    actual_action: found?.action ?? null,
    ...counts,
    // Neither surface turns to the other by itself.
    fallback: found ? false : null,
    elapsed_ms: found?.elapsed_ms ?? null,
    payload_bytes: found?.payload_bytes ?? null,
    outcome,
    evidence:
      unsupported ??
      unrun ??
      found?.evidence ??
      (found ? 'the answer itself' : `no answer: ${errors.join(' / ')}`),
  };
}

function report() {
  const stamp = new URL('build-provenance.json', DIST);
  const sha = existsSync(stamp) ? JSON.parse(readFileSync(stamp, 'utf8')).gitHead : undefined;
  const outcomes = { pass: 0, fail: 0, unsupported: 0, unrun: 0 };
  for (const item of cases) {
    for (const surface of Object.keys(MODES).filter((name) => item[name])) {
      const line = judge(surface, item, sha ?? 'unknown');
      outcomes[line.outcome]++;
      console.log(JSON.stringify(line));
    }
  }
  console.log(JSON.stringify({ outcomes }));
  if (outcomes.fail > 0) process.exitCode = 1;
}

function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-memory-continuity-')));
  try {
    replay(root);
    report();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.MEMORY_CONTINUITY_STEP) {
  const steps = { make, cleo, exportStore, gate, raw, state, integrity, takeBack };
  const input = JSON.parse(process.argv[2] ?? '{}');
  refuseOutside(input);
  const answer = await steps[process.env.MEMORY_CONTINUITY_STEP](input);
  writeSync(3, JSON.stringify(answer ?? {}));
  if (input.kill) process.kill(process.pid, 'SIGKILL');
} else {
  main();
}
