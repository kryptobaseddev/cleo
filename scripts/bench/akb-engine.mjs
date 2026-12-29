#!/usr/bin/env node
/**
 * Cost of the vendored AKB engine on the BUILT packages (T16148): file size,
 * load time through its loader, peak memory, and the start of the CLI with and
 * without it. The CLI never loads the engine itself, so "with" preloads it.
 * Advisory: CI goes on when it fails or takes too long.
 *
 * Usage (after `pnpm run build`): node scripts/bench/akb-engine.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { percentile } from './hot-commands.mjs';

const SAMPLES = 3;
const packages = new URL('../../packages/', import.meta.url);
const loader = new URL('core/dist/memory/pilot/akb-engine.js', packages).href;
const cli = fileURLToPath(new URL('cleo/dist/cli/index.js', packages));
const { size } = statSync(new URL('core/vendor/akb/engine-file.mjs', packages));

const PRELOAD = `
import { writeSync } from 'node:fs';
const start = performance.now();
if (process.env.AKB_LOADER) {
  const { loadAkbEngine } = await import(process.env.AKB_LOADER);
  loadAkbEngine('akb');
}
const loadMs = performance.now() - start;
process.on('exit', () => {
  writeSync(3, JSON.stringify({ loadMs, rssMb: process.resourceUsage().maxRSS / 1024 }));
});
`;

const median = (rows, key) =>
  percentile(
    rows.map((row) => row[key]).sort((a, b) => a - b),
    0.5,
  ).toFixed(1);

const root = mkdtempSync(join(tmpdir(), 'cleo-akb-engine-'));
try {
  const env = sandboxEnvironment(root);
  const preload = join(root, 'preload.mjs');
  writeFileSync(preload, PRELOAD);

  /** One fresh process. Fd 3 carries the measurement past the command's own output. */
  function sample(args, engine) {
    const start = performance.now();
    const child = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: engine ? { ...env, AKB_LOADER: loader } : env,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    const ms = performance.now() - start;
    assert.equal(child.status, 0, child.stderr);
    return { ms, ...JSON.parse(child.output[3]) };
  }

  const lines = [
    '## Vendored AKB engine',
    '',
    `${size} bytes · Node ${process.version} on ${process.platform}-${process.arch} · medians of ${SAMPLES} fresh processes, files cached`,
    '',
    '| Process | Engine | Wall (ms) | Engine load (ms) | Peak memory (MiB) |',
    '| --- | --- | ---: | ---: | ---: |',
  ];
  for (const [name, args] of [
    ['node -e 0', ['-e', '0']],
    ['cleo --version', [cli, '--version']],
  ]) {
    const rows = { no: [], yes: [] };
    // Alternate, so that a busy moment on the runner touches both. The first pair warms the cache.
    for (let i = 0; i <= SAMPLES; i++) {
      for (const engine of ['no', 'yes']) {
        const row = sample(args, engine === 'yes');
        if (i > 0) rows[engine].push(row);
      }
    }
    for (const [engine, taken] of Object.entries(rows)) {
      const load = engine === 'yes' ? median(taken, 'loadMs') : '-';
      lines.push(
        `| ${name} | ${engine} | ${median(taken, 'ms')} | ${load} | ${median(taken, 'rssMb')} |`,
      );
    }
  }
  const report = `${lines.join('\n')}\n`;
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
} finally {
  rmSync(root, { recursive: true, force: true });
}
