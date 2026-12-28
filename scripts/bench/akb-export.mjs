#!/usr/bin/env node
/**
 * Cost of the AKB memory export on the BUILT packages (T16181): time of each
 * phase, peak memory and file size, for synthetic global stores of three sizes.
 * Each memory adds a graph node and an edge, and one in ten was replaced.
 * It only runs when called: CI does not.
 *
 * Usage (after `pnpm run build`): node scripts/bench/akb-export.mjs [memories ...]
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const SIZES = [100, 1_000, 10_000];
const WORDS = 'queue cache index retry batch token parser writer reader ledger branch'.split(' ');
const scope = { scope: 'global' };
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
  const { memoryReader, proveMemoryAkb } = await load('memory/pilot/akb-proof');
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
  const store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
  await timed('write', () => writeMemoryEntries(engine, store, scope, plan.entries));
  await timed('index', () => store.searchIndex(memoryReader(scope, 'personal')));
  await store.close();
  const reader = await engine.openStore(file);
  const proof = await timed('prove', () => proveMemoryAkb(reader, scope, { report, plan }));
  await reader.close();
  assert.equal(proof.ok, true);
  return { rows: rows.length, ...times };
}

/** The export as it is called. */
async function whole(storePath, file) {
  const { exportMemoryToAkb } = await load('memory/pilot/akb-export');
  const start = performance.now();
  const { indexed } = await exportMemoryToAkb({ backend: 'akb', storePath, scope, file });
  const total = performance.now() - start;
  assert.equal(indexed, true);
  return {
    total,
    fileMb: statSync(file).size / 2 ** 20,
    indexMb: statSync(`${file}.index.json`).size / 2 ** 20,
    rssMb: process.resourceUsage().maxRSS / 1024,
  };
}

/** Every step in a fresh process, whose homes all lie in the temporary folder. */
function run(env, ...args) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], {
    encoding: 'utf8',
    env: { ...env, AKB_EXPORT_STEP: '1' },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.output[3]);
}

function main(sizes) {
  assert(sizes.every((size) => Number.isInteger(size) && size > 0));
  const root = mkdtempSync(join(tmpdir(), 'cleo-akb-export-'));
  try {
    const env = sandboxEnvironment(root);
    mkdirSync(join(root, 'stores'));
    const columns = ['read', 'plan', 'write', 'index', 'prove', 'total'];
    const sizesMb = ['rssMb', 'fileMb', 'indexMb'];
    console.log(`## AKB memory export

Node ${process.version} on ${process.platform}-${process.arch} · one run each · the phases and the whole in processes of their own

| Memories | Rows | ${columns.map((name) => `${name} (ms)`).join(' | ')} | Peak memory (MiB) | File (MiB) | Index (MiB) |
|${' ---: |'.repeat(columns.length + sizesMb.length + 2)}`);
    for (const size of sizes) {
      const store = join(root, 'stores', `${size}.db`);
      const file = (name) => join(env.CLEO_HOME, 'akb-pilot', `${name}-${size}.akb`);
      run(env, 'make', store, String(size));
      const row = {
        ...run(env, 'phases', store, file('phases')),
        ...run(env, 'whole', store, file('whole')),
      };
      const cells = [
        size,
        row.rows,
        ...columns.map((name) => row[name].toFixed(0)),
        ...sizesMb.map((name) => row[name].toFixed(1)),
      ];
      console.log(`| ${cells.join(' | ')} |`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.env.AKB_EXPORT_STEP) {
  const [step, store, target] = process.argv.slice(2);
  const steps = { make: () => makeStore(store, Number(target)), phases, whole };
  writeSync(3, JSON.stringify((await steps[step](store, target)) ?? {}));
} else {
  const asked = process.argv.slice(2).map(Number);
  main(asked.length > 0 ? asked : SIZES);
}
