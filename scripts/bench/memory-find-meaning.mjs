#!/usr/bin/env node
/**
 * Time and peak memory of `cleo memory find` in a new process, with the search by meaning
 * and without it, on the BUILT packages (T16150).
 *
 * Five arms, each a fresh process of the CLI entry on a synthetic project store:
 *
 *   words enough   the words find whole matches, so no vector is looked for
 *   no vectors     the words find nothing, and the store holds no vector
 *   no model       vectors are stored, and the model is not on this machine
 *   model          vectors are stored, and the model is loaded from its cache
 *   turned off     as before, with brain.embedding.enabled set to false
 *
 * The last four ask the same question. Every answer must say in `meaningSearch` that it took
 * the path of its arm, or the run fails. The arms take turns at going first, as other work may
 * share the machine. Round 0 warms the file cache and is not counted.
 *
 * It judges nothing: the medians, with the least and the most, are for whoever chooses the
 * default. It downloads nothing: --model names a folder with the files that
 * scripts/lib/embedding-model.mjs lists, and any other bytes are refused. --without-model
 * leaves out the arm that needs them, and stores vectors that no arm reads.
 *
 * It only runs when called: CI does not. After ten minutes it stops and fails.
 *
 * Usage (after `pnpm run build`):
 *   node scripts/bench/memory-find-meaning.mjs --model <folder> | --without-model
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModel, MODEL, makeModelCache } from '../lib/embedding-model.mjs';
import { isMain } from '../lib/is-main.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { percentile } from './hot-commands.mjs';

const MEMORIES = 1_000;
const ROUNDS = 15;
const MOST_MS = 600_000;
const packages = new URL('../../packages/', import.meta.url);
const CLI = fileURLToPath(new URL('cleo/dist/cli/index.js', packages));
const load = (path) => import(new URL(`core/dist/${path}.js`, packages).href);
const WORDS = 'ledger rotation invoice parcel courier depot printer label harbour crane'.split(' ');
const KNOWN = 'ledger rotation';
/** Shares no word with any memory, and none is near enough in spelling. */
const UNKNOWN = 'forsaken scratch folders';

/** The arms: what is asked, of which store, with which model cache, and what must be said. */
export const ARMS = [
  { name: 'words enough', query: KNOWN, store: 'vectors', cache: 'full', says: 'not-needed' },
  { name: 'no vectors', query: UNKNOWN, store: 'plain', cache: 'full', says: 'no-vectors' },
  { name: 'no model', query: UNKNOWN, store: 'vectors', cache: 'empty', says: 'model-not-cached' },
  {
    name: 'model',
    query: UNKNOWN,
    store: 'vectors',
    cache: 'full',
    says: 'used',
    needsModel: true,
  },
  { name: 'turned off', query: UNKNOWN, store: 'off', cache: 'full', says: 'disabled' },
];

/**
 * The order of one round, which starts one arm later than the round before.
 *
 * @template T
 * @param {T[]} arms
 * @param {number} round
 * @returns {T[]}
 */
export const inTurn = (arms, round) => arms.map((_, place) => arms[(place + round) % arms.length]);

/**
 * The median with the least and the most.
 *
 * @param {number[]} values
 * @returns {string}
 */
export function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return `${percentile(sorted, 0.5).toFixed(0)} (${sorted[0].toFixed(0)} to ${sorted.at(-1).toFixed(0)})`;
}

/** Runs in a sandbox: write the memories, and for `planted` one vector that no arm reads. */
async function fill(project, planted) {
  const { getBrainDb, getBrainNativeDb } = await load('store/memory-sqlite');
  const { awaitBackgroundOps } = await load('store/background-ops');
  await getBrainDb(project);
  const db = getBrainNativeDb(project);
  const add = db.prepare(
    `INSERT INTO main.brain_learnings (id, insight, source, confidence, quality_score)
     VALUES (?, ?, 'synthetic', 0.7, 0.7)`,
  );
  db.exec('BEGIN');
  for (let i = 0; i < MEMORIES; i++) {
    const words = [0, 1, 2, 3, 4].map((n) => WORDS[(i * 7 + n * n * 3 + (i >> n)) % WORDS.length]);
    add.run(`L-${i}`, `${words.join(' ')} ${i}`);
  }
  add.run('L-near', 'Abandoned temporary directories are removed every night');
  db.exec('COMMIT');
  if (planted) {
    const { LocalEmbeddingProvider } = await load('memory/embedding-local');
    db.prepare('INSERT INTO main.brain_embeddings (id, embedding, model) VALUES (?, ?, ?)').run(
      'L-near',
      new Float32Array(384).fill(Math.sqrt(1 / 384)),
      new LocalEmbeddingProvider().model,
    );
  }
  await awaitBackgroundOps();
}

/** Loaded before the CLI: limits it to the cache, and says at the end what memory it took. */
const PRELOAD = `
import { writeSync } from 'node:fs';
await import(${JSON.stringify(new URL('../lib/embedding-model.mjs', import.meta.url).href)});
process.on('exit', () => {
  writeSync(3, JSON.stringify({ rssMb: process.resourceUsage().maxRSS / 1024 }));
});
`;

async function main(folder) {
  const started = performance.now();
  const model = folder && (await checkModel(folder));
  const arms = ARMS.filter(({ needsModel }) => model || !needsModel);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-find-meaning-')));
  try {
    const preload = join(root, 'preload.mjs');
    writeFileSync(preload, PRELOAD);
    const caches = {
      full: makeModelCache(join(root, 'cache-full'), model),
      empty: makeModelCache(join(root, 'cache-empty')),
    };
    const envs = {};
    const run = (store, args, extra = {}) => {
      const start = performance.now();
      const child = spawnSync(process.execPath, args, {
        cwd: envs[store].CLEO_ROOT,
        encoding: 'utf8',
        env: { ...envs[store], CLEO_WARM: '0', CLEO_WARM_AUTOSTART: '0', ...extra },
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        timeout: Math.max(1, Math.floor(MOST_MS - (performance.now() - started))),
      });
      const ms = performance.now() - start;
      assert.notEqual(child.error?.code, 'ETIMEDOUT', `not done after ${MOST_MS / 60_000} minutes`);
      assert.equal(child.status, 0, child.error?.message ?? child.stderr + child.stdout);
      return { ms, out: child.stdout, traced: child.output[3] };
    };
    const cli = (store, args, cache) =>
      run(store, ['--import', preload, CLI, ...args], { BENCH_MODEL_CACHE: caches[cache] });

    for (const store of ['plain', 'vectors', 'off']) {
      const at = join(root, store);
      mkdirSync(at);
      envs[store] = sandboxEnvironment(at);
      const git = spawnSync('git', ['init', '-q', '-b', 'main', envs[store].CLEO_ROOT], {
        env: envs[store],
      });
      assert.equal(git.status, 0, 'git init failed');
      cli(store, ['init', '--name', `find-meaning-${store}`], 'empty');
      const planted = !model && store !== 'plain' ? 'planted' : '';
      const self = fileURLToPath(import.meta.url);
      run(store, [self, '--fill', envs[store].CLEO_ROOT, planted]);
      if (model && store !== 'plain') cli(store, ['backfill', '--embeddings'], 'full');
    }
    const off = ['config', 'set', 'brain.embedding.enabled', 'false', '--type', 'boolean'];
    cli('off', off, 'empty');

    const loadBefore = loadavg()[0];
    const taken = new Map(arms.map((arm) => [arm, []]));
    for (let round = 0; round <= ROUNDS; round++) {
      for (const arm of inTurn(arms, round)) {
        const { ms, out, traced } = cli(arm.store, ['memory', 'find', arm.query], arm.cache);
        const { data } = JSON.parse(out.trim().split('\n').at(-1));
        assert.equal(data.meaningSearch, arm.says, `"${arm.name}" took another path`);
        const { rssMb } = JSON.parse(traced);
        if (round > 0) taken.get(arm).push({ ms, rssMb, hits: data.results.length });
      }
    }

    const cells = ([{ name, says }, runs]) => [
      name,
      says,
      runs[0].hits,
      spread(runs.map(({ ms }) => ms)),
      spread(runs.map(({ rssMb }) => rssMb)),
    ];
    console.log(`## memory find in a new process, with the search by meaning and without it

${MEMORIES + 1} synthetic memories · Node ${process.version} on ${process.platform}-${process.arch} · ${ROUNDS} fresh processes for each arm, in turn · median (least to most) · load of the machine ${loadBefore.toFixed(1)} before and ${loadavg()[0].toFixed(1)} after
Model: ${model ? `${MODEL.name} at ${MODEL.commit}, checked` : 'none given, so the arm that loads it was left out'}

| Arm | meaningSearch | Hits | Wall (ms) | Peak memory (MiB) |
| --- | --- | ---: | ---: | ---: |
${[...taken].map((one) => `| ${cells(one).join(' | ')} |`).join('\n')}

"words enough" asks another question than the other four, so compare those among each other. Each process is the CLI entry itself, without the launcher that \`cleo\` starts with. The file cache is warm: a first load of the model from disk takes longer, and that is not measured. Nor are other systems, larger stores, or whether the hits are right.`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const [what, value, planted, ...more] = process.argv.slice(2);
  if (what === '--fill') await fill(value, planted === 'planted');
  else {
    const usage = 'usage: memory-find-meaning.mjs --model <folder> | --without-model';
    assert(more.length === 0 && planted === undefined, usage);
    assert(what === '--model' ? value : what === '--without-model' && !value, usage);
    await main(what === '--model' ? value : undefined);
  }
}
