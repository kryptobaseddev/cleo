#!/usr/bin/env node
/**
 * Cost of ranking `cleo memory find` by stored quality (T16285), on the BUILT
 * packages and one synthetic store of 10,000 memories that all match the query.
 * "Before" sends the same queries without their quality term; the merge of the
 * tables that follows is the same in both. It prints medians
 * and sets no limit: the suite checks the queries, this shows the time.
 *
 * Usage (after `pnpm run build`): node scripts/bench/memory-find-quality.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { percentile } from './hot-commands.mjs';

const MEMORIES = 10_000;
const ROUNDS = 15;
const QUERY = 'ledger rotation';
/** The rows a default `memory find` asks of each table. */
const FIND_ROWS = 156;
const QUALITY_TERM = /, \(COALESCE\(\w+\.quality_score.*? END\) DESC/;
const packages = new URL('../../packages/', import.meta.url);
const load = (path) => import(new URL(`core/dist/${path}.js`, packages).href);

/** Runs in the sandbox: fill the store, then time both ways in turn. */
async function measure(root) {
  const { getBrainDb, getBrainNativeDb } = await load('store/memory-sqlite');
  const { awaitBackgroundOps } = await load('store/background-ops');
  const { searchBrain } = await load('memory/brain-search');
  const { memoryFind } = await load('memory/engine-compat');
  await getBrainDb(root);
  getBrainNativeDb(root)
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO main.brain_learnings (id, insight, source, confidence, quality_score)
       SELECT 'L-' || i, 'ledger rotation needs a lock', 'synthetic', 0.7,
              0.3 + (i % 70) / 100.0 FROM n`,
    )
    .run(MEMORIES);

  let ranked = true;
  let stripped = 0;
  const { prepare } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const plain = ranked ? sql : sql.replace(QUALITY_TERM, '');
    if (plain !== sql) stripped++;
    return Reflect.apply(prepare, this, [plain, ...rest]);
  };

  const steps = {
    'text search': async () => {
      const { learnings } = await searchBrain(root, QUERY, { limit: FIND_ROWS });
      assert.equal(learnings.length, FIND_ROWS);
    },
    'whole find': async () => {
      const found = await memoryFind({ query: QUERY }, root);
      assert.equal(found.success, true, JSON.stringify(found.error));
      assert.equal(found.data.results.length, 10);
    },
  };
  const lines = [
    '## Memory find ranked by quality',
    '',
    `${MEMORIES} memories, all matching · Node ${process.version} on ${process.platform}-${process.arch} · medians of ${ROUNDS} rounds, same store and process`,
    '',
    '| Step | Before (ms) | After (ms) |',
    '| --- | ---: | ---: |',
  ];
  for (const [name, step] of Object.entries(steps)) {
    const times = { before: [], after: [] };
    // Take turns at going first. Round 0 warms the caches and is not counted.
    for (let round = 0; round <= ROUNDS; round++) {
      for (const arm of round % 2 ? ['before', 'after'] : ['after', 'before']) {
        ranked = arm === 'after';
        const start = performance.now();
        await step();
        const ms = performance.now() - start;
        await awaitBackgroundOps();
        if (round > 0) times[arm].push(ms);
      }
    }
    const median = (arm) =>
      percentile(
        times[arm].sort((a, b) => a - b),
        0.5,
      ).toFixed(2);
    lines.push(`| ${name} | ${median('before')} | ${median('after')} |`);
  }
  assert(stripped > 0, 'no query carried a quality term: "before" was not measured');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-memory-find-')));
  try {
    const env = sandboxEnvironment(root);
    const project = env.CLEO_ROOT;
    const run = (command, args) => {
      const child = spawnSync(command, args, {
        cwd: project,
        encoding: 'utf8',
        env,
        timeout: 240_000,
      });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      return child.stdout;
    };
    run('git', ['init', '-q', '-b', 'main', project]);
    const cli = fileURLToPath(new URL('cleo/bin/cleo.js', packages));
    run(process.execPath, [cli, 'init', '--name', 'memory-find-quality']);
    const report = run(process.execPath, [fileURLToPath(import.meta.url), '--measure', project]);
    process.stdout.write(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--measure') await measure(process.argv[3]);
else main();
