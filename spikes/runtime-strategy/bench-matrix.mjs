#!/usr/bin/env node
/**
 * T15379 Runtime & Language Strategy Benchmark Matrix
 *
 * Measures wall time (p50, p95 in ms) and peak resident set size (max RSS in MiB
 * via `/usr/bin/time -l` on macOS) across Node 24, Node 26, Bun 1.4, native
 * `cleo-warm` daemon, and the Rust `rusqlite` spike on the exact same fixed
 * fixtures and hardware.
 *
 * Usage:
 *   node spikes/runtime-strategy/bench-matrix.mjs --phase=js   --out=/tmp/t15379-bench/results-js.json
 *   node spikes/runtime-strategy/bench-matrix.mjs --phase=rust --out=/tmp/t15379-bench/results-rust.json
 *
 * Data safety: NEVER opens live `.cleo/cleo.db`. Uses only `/tmp/t15379-bench/`
 * isolated synthetic fixture, read-only real-store snapshot copy, and disposable
 * write copies under `/tmp/t15379-bench/`.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const NODE24 = '/Users/keatonhoskins/.local/share/mise/installs/node/24.21.0/bin/node';
const NODE26 = '/Users/keatonhoskins/.local/share/mise/installs/node/26.12.1/bin/node';
const BUN = '/opt/homebrew/bin/bun';
const CLEO_PKG = '/opt/homebrew/lib/node_modules/@cleocode/cleo';
const CLEO_ENTRY = join(CLEO_PKG, 'dist/cli/index.js');
const CLEO_WARM_BIN = join(CLEO_PKG, 'bin/cleo-warm');
const CLEO_WARM_DAEMON = join(CLEO_PKG, 'bin/warm-daemon.js');
const MCP_MODULE = join(CLEO_PKG, 'node_modules/@cleocode/runtime/dist/gateway/mcp/index.js');
const HANDLER_MODULE = join(CLEO_PKG, 'dist/cli/chunk-WXBHN3XY.js');
const RUST_SPIKE_BIN = '/tmp/t15379-bench/rust-target/release/cleo-rust-show-spike';
const JS_SPIKE = resolve('spikes/runtime-strategy/sqlite-spike.mjs');

const BENCH_ROOT = '/tmp/t15379-bench';
const SYNTH_DIR = join(BENCH_ROOT, 'fixture-synth');
const SYNTH_DB = join(SYNTH_DIR, '.cleo/cleo.db');
const REAL_DB = join(BENCH_ROOT, 'real-store-copy.db');
const CLEO_HOME = join(BENCH_ROOT, 'cleo-home');
const SANDBOX_HOME = join(BENCH_ROOT, 'home');
const SYNTH_SID = readFileSync(join(BENCH_ROOT, 'synth-session-id.txt'), 'utf8').trim();

const WARMUP = 2;
const RUNS = 9;

function parseArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const phase = parseArg('--phase=', 'js');
const outPath = parseArg('--out=', join(BENCH_ROOT, `results-${phase}.json`));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(2));
}

function parseMaxRssMiB(timeStderr) {
  // macOS `/usr/bin/time -l` prints: `  123456789  maximum resident set size` (bytes)
  const m = /(\d+)\s+maximum resident set size/.exec(timeStderr);
  if (!m) return null;
  return Number((Number(m[1]) / 1_048_576).toFixed(2));
}

function runTimed(exe, args, opts = {}) {
  const t0 = performance.now();
  const res = spawnSync('/usr/bin/time', ['-l', exe, ...args], {
    cwd: opts.cwd ?? SYNTH_DIR,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const wallMs = performance.now() - t0;
  const rssMiB = parseMaxRssMiB(res.stderr ?? '');
  return {
    status: res.status,
    signal: res.signal,
    error: res.error ? String(res.error) : null,
    wallMs,
    rssMiB,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function measureCommand(label, exe, args, opts = {}) {
  const warmup = opts.warmup ?? WARMUP;
  const runs = opts.runs ?? RUNS;
  const samplesMs = [];
  const samplesRss = [];
  let lastBytes = 0;

  for (let i = 0; i < warmup + runs; i++) {
    const r = runTimed(exe, args, opts);
    if (r.status !== 0) {
      const errLines = r.stderr
        .split('\n')
        .filter((l) => !/maximum resident set size|real\s+.*user|reclaims|faults|swaps|signals|switches|footprint|instructions|cycles|operations|messages|memory|shared|unshared|stack/i.test(l))
        .join('\n')
        .trim()
        .slice(0, 600);
      return {
        label,
        ok: false,
        exitCode: r.status,
        error: errLines || r.error || 'non-zero exit',
        wallMs: { p50: Number(r.wallMs.toFixed(2)) },
        rssMiB: r.rssMiB ? { p50: r.rssMiB } : null,
      };
    }
    if (opts.verify) opts.verify(r.stdout);
    if (i >= warmup) {
      samplesMs.push(r.wallMs);
      if (r.rssMiB !== null) samplesRss.push(r.rssMiB);
      lastBytes = Buffer.byteLength(r.stdout, 'utf8');
    }
  }

  samplesMs.sort((a, b) => a - b);
  samplesRss.sort((a, b) => a - b);
  const rec = {
    label,
    ok: true,
    runs,
    wallMs: {
      p50: percentile(samplesMs, 0.5),
      p95: percentile(samplesMs, 0.95),
      min: Number(samplesMs[0].toFixed(2)),
    },
    rssMiB:
      samplesRss.length > 0
        ? {
            p50: percentile(samplesRss, 0.5),
            p95: percentile(samplesRss, 0.95),
          }
        : null,
    stdoutBytes: lastBytes,
  };
  process.stdout.write(
    `[bench] ${label.padEnd(42)} p50=${String(rec.wallMs.p50).padStart(7)}ms  p95=${String(rec.wallMs.p95).padStart(7)}ms  rss=${String(rec.rssMiB?.p50 ?? '?').padStart(6)}MiB\n`,
  );
  return rec;
}

function baseEnv(extra = {}) {
  return {
    ...process.env,
    CLEO_HOME,
    HOME: SANDBOX_HOME,
    CLEO_SESSION_ID: SYNTH_SID,
    CLEO_WARM: '0',
    NO_COLOR: '1',
    ...extra,
  };
}

function verifyJsonSuccess(stdout) {
  const parsed = JSON.parse(stdout);
  if (parsed.success !== true) {
    throw new Error(`Expected success=true, got: ${stdout.slice(0, 200)}`);
  }
}

async function runWarmBenchmarks() {
  const results = {};
  const warmEnv = baseEnv({
    CLEO_WARM: '1',
    CLEO_WARM_DIRECT: join(CLEO_PKG, 'bin'),
    CLEO_WARM_IDLE_MS: '120000',
  });
  const sockPath = join(CLEO_HOME, 'run/warm.sock');
  const statePath = join(CLEO_HOME, 'run/warm.json');

  const daemon = spawn(
    NODE24,
    ['--max-old-space-size=1536', '--disable-warning=ExperimentalWarning', CLEO_WARM_DAEMON],
    { cwd: SYNTH_DIR, env: warmEnv, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let daemonStderr = '';
  daemon.stderr.on('data', (c) => {
    daemonStderr += String(c);
  });

  try {
    // Wait for socket to accept connections
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (existsSync(sockPath)) {
        const ok = await new Promise((res) => {
          const s = connect(sockPath);
          s.once('connect', () => {
            s.destroy();
            res(true);
          });
          s.once('error', () => res(false));
        });
        if (ok) {
          ready = true;
          break;
        }
      }
      await sleep(50);
    }
    if (!ready) {
      return { ok: false, error: `warm daemon failed to listen: ${daemonStderr.slice(0, 300)}` };
    }

    const warmCmds = [
      ['warm:version', ['--version']],
      ['warm:show', ['show', 'T003']],
      ['warm:find', ['find', 'planner']],
      ['warm:list', ['list', '--limit', '20']],
      ['warm:current', ['current']],
      ['warm:next', ['next']],
    ];
    for (const [id, cargs] of warmCmds) {
      results[id] = measureCommand(id, CLEO_WARM_BIN, cargs, {
        env: warmEnv,
        verify: verifyJsonSuccess,
      });
    }

    // Read daemon resident memory via ps
    let daemonRssMiB = null;
    try {
      const rssKb = Number(
        execFileSync('ps', ['-o', 'rss=', '-p', String(daemon.pid)], { encoding: 'utf8' }).trim(),
      );
      if (Number.isFinite(rssKb)) daemonRssMiB = Number((rssKb / 1024).toFixed(2));
    } catch {
      // ignore
    }
    let daemonState = null;
    if (existsSync(statePath)) {
      try {
        daemonState = JSON.parse(readFileSync(statePath, 'utf8'));
      } catch {
        // ignore
      }
    }
    return { ok: true, daemonRssMiB, daemonState, workloads: results };
  } finally {
    daemon.kill('SIGTERM');
    await sleep(200);
    if (!daemon.killed) daemon.kill('SIGKILL');
  }
}

async function runMcpBench(runtimeBin, label) {
  const driver = `
    import { startMcpServer } from ${JSON.stringify(pathToFileURL(MCP_MODULE).href)};
    import { createCliGatewayHandler } from ${JSON.stringify(pathToFileURL(HANDLER_MODULE).href)};
    startMcpServer(createCliGatewayHandler(), { exitOnClose: true });
  `;
  const isBun = runtimeBin === BUN;
  const runtimeArgs = isBun
    ? ['-e', driver]
    : ['--max-old-space-size=1536', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', driver];

  const tBoot = performance.now();
  const child = spawn(runtimeBin, runtimeArgs, {
    cwd: SYNTH_DIR,
    env: baseEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => {
    stderr += String(c);
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    } catch {
      // ignore non-json log lines
    }
  });

  let nextId = 1;
  const call = (method, params) =>
    new Promise((res, rej) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`MCP timeout on ${method}; stderr=${stderr.slice(0, 300)}`));
      }, 20_000);
      pending.set(id, { resolve: res, reject: rej, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 't15379-bench', version: '1.0.0' },
    });
    const tFirst = performance.now();
    const firstResp = await call('tools/call', {
      name: 'cleo_session_board',
      arguments: { prs: false, mbx: false },
    });
    const coldBootPlusFirstMs = Number((performance.now() - tBoot).toFixed(2));
    const firstCallMs = Number((performance.now() - tFirst).toFixed(2));

    if (firstResp.error || firstResp.result?.isError) {
      return {
        label,
        ok: false,
        coldBootPlusFirstMs,
        error: JSON.stringify(firstResp.error ?? firstResp.result).slice(0, 400),
        stderr: stderr.slice(0, 400),
      };
    }

    const warmSamples = [];
    for (let i = 0; i < WARMUP + RUNS; i++) {
      const s = performance.now();
      const resp = await call('tools/call', {
        name: 'cleo_session_board',
        arguments: { prs: false, mbx: false },
      });
      const dt = performance.now() - s;
      if (resp.error || resp.result?.isError) {
        return { label, ok: false, error: JSON.stringify(resp.error ?? resp.result).slice(0, 400) };
      }
      if (i >= WARMUP) warmSamples.push(dt);
    }
    warmSamples.sort((a, b) => a - b);

    let rssMiB = null;
    try {
      const rssKb = Number(
        execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim(),
      );
      if (Number.isFinite(rssKb)) rssMiB = Number((rssKb / 1024).toFixed(2));
    } catch {
      // ignore
    }

    const out = {
      label,
      ok: true,
      coldBootPlusFirstMs,
      firstCallMs,
      warmCallMs: { p50: percentile(warmSamples, 0.5), p95: percentile(warmSamples, 0.95) },
      serverRssMiB: rssMiB,
    };
    process.stdout.write(
      `[bench] ${label.padEnd(42)} cold+1st=${String(coldBootPlusFirstMs).padStart(6)}ms  warm_p50=${String(out.warmCallMs.p50).padStart(6)}ms  rss=${String(rssMiB).padStart(6)}MiB\n`,
    );
    return out;
  } catch (err) {
    return { label, ok: false, error: String(err?.message ?? err), stderr: stderr.slice(0, 400) };
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await sleep(150);
    if (!child.killed) child.kill('SIGKILL');
  }
}

function runStoreBench(label, exe, args) {
  const copyDb = join(BENCH_ROOT, `write-copy-${label.replace(/[^a-z0-9]+/gi, '_')}.db`);
  rmSync(copyDb, { force: true });
  rmSync(`${copyDb}-wal`, { force: true });
  rmSync(`${copyDb}-shm`, { force: true });
  copyFileSync(SYNTH_DB, copyDb);
  try {
    const r = runTimed(exe, [...args, copyDb, '50'], { cwd: BENCH_ROOT, env: baseEnv() });
    if (r.status !== 0) {
      return {
        label,
        ok: false,
        exitCode: r.status,
        error: r.stderr.slice(0, 500),
      };
    }
    const parsed = JSON.parse(r.stdout.trim());
    parsed.processRssMiB = r.rssMiB;
    parsed.ok = true;
    process.stdout.write(
      `[store] ${label.padEnd(36)} open=${parsed.openMs.p50.toFixed(3)}ms  read=${parsed.readMs.p50.toFixed(3)}ms  writeTxn=${parsed.writeTxnMs.p50.toFixed(3)}ms  rss=${r.rssMiB}MiB\n`,
    );
    return parsed;
  } finally {
    rmSync(copyDb, { force: true });
    rmSync(`${copyDb}-wal`, { force: true });
    rmSync(`${copyDb}-shm`, { force: true });
  }
}

async function main() {
  const meta = {
    timestamp: new Date().toISOString(),
    phase,
    hardware: {
      platform: platform(),
      release: release(),
      cpu: cpus()[0]?.model ?? 'unknown',
      cores: cpus().length,
      ramGiB: Number((totalmem() / 1_073_741_824).toFixed(1)),
    },
    runtimes: {
      node24: execFileSync(NODE24, ['-v'], { encoding: 'utf8' }).trim(),
      node26: execFileSync(NODE26, ['-v'], { encoding: 'utf8' }).trim(),
      bun: execFileSync(BUN, ['-v'], { encoding: 'utf8' }).trim(),
      cleoInstalled: JSON.parse(readFileSync(join(CLEO_PKG, 'package.json'), 'utf8')).version,
    },
    fixtures: {
      synthDb: SYNTH_DB,
      realDb: REAL_DB,
    },
  };

  const out = { meta, results: {} };

  if (phase === 'js') {
    // 1. Raw runtime startup floor
    out.results.floor = {
      node24: measureCommand('floor:node24', NODE24, ['-e', ''], { env: baseEnv() }),
      node26: measureCommand('floor:node26', NODE26, ['-e', ''], { env: baseEnv() }),
      bun14: measureCommand('floor:bun14', BUN, ['-e', ''], { env: baseEnv() }),
      cleoWarmOffline: measureCommand('floor:cleo-warm --version', CLEO_WARM_BIN, ['--version'], {
        env: baseEnv({ CLEO_WARM: '1', CLEO_WARM_DIRECT: join(CLEO_PKG, 'bin') }),
        verify: verifyJsonSuccess,
      }),
    };

    // 2. Real CLEO CLI — Node 24 cold
    const node24Flags = ['--max-old-space-size=1536', '--disable-warning=ExperimentalWarning', CLEO_ENTRY];
    out.results.cleoColdNode24 = {
      version: measureCommand('node24:cold --version', NODE24, [...node24Flags, '--version'], { env: baseEnv(), verify: verifyJsonSuccess }),
      show: measureCommand('node24:cold show T003', NODE24, [...node24Flags, 'show', 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      find: measureCommand('node24:cold find planner', NODE24, [...node24Flags, 'find', 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
      list: measureCommand('node24:cold list --limit 20', NODE24, [...node24Flags, 'list', '--limit', '20'], { env: baseEnv(), verify: verifyJsonSuccess }),
      current: measureCommand('node24:cold current', NODE24, [...node24Flags, 'current'], { env: baseEnv(), verify: verifyJsonSuccess }),
      next: measureCommand('node24:cold next', NODE24, [...node24Flags, 'next'], { env: baseEnv(), verify: verifyJsonSuccess }),
      resume: measureCommand('node24:cold resume --no-prs --no-mbx', NODE24, [...node24Flags, 'resume', '--no-prs', '--no-mbx'], { env: baseEnv(), verify: verifyJsonSuccess }),
      briefing: measureCommand('node24:cold briefing', NODE24, [...node24Flags, 'briefing'], { env: baseEnv(), verify: verifyJsonSuccess }),
      memoryFind: measureCommand('node24:cold memory find planner', NODE24, [...node24Flags, 'memory', 'find', 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
    };

    // 3. Real CLEO CLI — Node 26 cold (subset for version comparison)
    out.results.cleoColdNode26 = {
      version: measureCommand('node26:cold --version', NODE26, [...node24Flags, '--version'], { env: baseEnv(), verify: verifyJsonSuccess }),
      show: measureCommand('node26:cold show T003', NODE26, [...node24Flags, 'show', 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      find: measureCommand('node26:cold find planner', NODE26, [...node24Flags, 'find', 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
      resume: measureCommand('node26:cold resume --no-prs --no-mbx', NODE26, [...node24Flags, 'resume', '--no-prs', '--no-mbx'], { env: baseEnv(), verify: verifyJsonSuccess }),
      briefing: measureCommand('node26:cold briefing', NODE26, [...node24Flags, 'briefing'], { env: baseEnv(), verify: verifyJsonSuccess }),
    };

    // 4. Real CLEO CLI — Bun 1.4.2 cold (actual CLI compatibility probe!)
    out.results.cleoColdBun14 = {
      version: measureCommand('bun14:cleo --version', BUN, [CLEO_ENTRY, '--version'], { env: baseEnv(), verify: verifyJsonSuccess }),
      show: measureCommand('bun14:cleo show T003', BUN, [CLEO_ENTRY, 'show', 'T003'], { env: baseEnv(), runs: 3, warmup: 1, verify: verifyJsonSuccess }),
      find: measureCommand('bun14:cleo find planner', BUN, [CLEO_ENTRY, 'find', 'planner'], { env: baseEnv(), runs: 3, warmup: 1, verify: verifyJsonSuccess }),
      resume: measureCommand('bun14:cleo resume', BUN, [CLEO_ENTRY, 'resume', '--no-prs', '--no-mbx'], { env: baseEnv(), runs: 2, warmup: 0, verify: verifyJsonSuccess }),
      briefing: measureCommand('bun14:cleo briefing', BUN, [CLEO_ENTRY, 'briefing'], { env: baseEnv(), runs: 2, warmup: 0, verify: verifyJsonSuccess }),
    };

    // 5. Real CLEO CLI — Warm native client + Node 24 daemon
    out.results.cleoWarmNode24 = await runWarmBenchmarks();

    // 6. MCP session board — Node 24, Node 26, Bun 1.4
    out.results.mcpBoard = {
      node24: await runMcpBench(NODE24, 'mcp:session-board (node24)'),
      node26: await runMcpBench(NODE26, 'mcp:session-board (node26)'),
      bun14: await runMcpBench(BUN, 'mcp:session-board (bun14)'),
    };

    // 7. Minimal SQLite spikes (isolating runtime + SQLite from CLI bundle)
    out.results.spikesSynth = {
      node24Show: measureCommand('spike:node24 show (synth)', NODE24, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'show', SYNTH_DB, 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      node26Show: measureCommand('spike:node26 show (synth)', NODE26, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'show', SYNTH_DB, 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNativeShow: measureCommand('spike:bun:sqlite show (synth)', BUN, [JS_SPIKE, '--driver=bun:sqlite', 'show', SYNTH_DB, 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNodeCompatShow: measureCommand('spike:bun node:sqlite show (synth)', BUN, [JS_SPIKE, '--driver=node:sqlite', 'show', SYNTH_DB, 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunAllowExtProbe: measureCommand('spike:bun allowExtension probe', BUN, [JS_SPIKE, '--driver=node:sqlite', '--allow-extension', 'show', SYNTH_DB, 'T003'], { env: baseEnv(), runs: 2, warmup: 0, verify: verifyJsonSuccess }),
      node24Find: measureCommand('spike:node24 find (synth)', NODE24, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'find', SYNTH_DB, 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNativeFind: measureCommand('spike:bun:sqlite find (synth)', BUN, [JS_SPIKE, '--driver=bun:sqlite', 'find', SYNTH_DB, 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
    };

    out.results.spikesReal2GB = {
      node24Show: measureCommand('spike:node24 show (real 2.1GB)', NODE24, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'show', REAL_DB, 'T15379'], { env: baseEnv(), verify: verifyJsonSuccess }),
      node26Show: measureCommand('spike:node26 show (real 2.1GB)', NODE26, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'show', REAL_DB, 'T15379'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNativeShow: measureCommand('spike:bun:sqlite show (real 2.1GB)', BUN, [JS_SPIKE, '--driver=bun:sqlite', 'show', REAL_DB, 'T15379'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNodeCompatShow: measureCommand('spike:bun node:sqlite show (real 2.1GB)', BUN, [JS_SPIKE, '--driver=node:sqlite', 'show', REAL_DB, 'T15379'], { env: baseEnv(), verify: verifyJsonSuccess }),
      node24Find: measureCommand('spike:node24 find (real 2.1GB)', NODE24, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', 'find', REAL_DB, 'Rust'], { env: baseEnv(), verify: verifyJsonSuccess }),
      bunNativeFind: measureCommand('spike:bun:sqlite find (real 2.1GB)', BUN, [JS_SPIKE, '--driver=bun:sqlite', 'find', REAL_DB, 'Rust'], { env: baseEnv(), verify: verifyJsonSuccess }),
    };

    // 8. Store open + read + write transaction micro-benchmark
    out.results.storeBench = {
      node24NodeSqlite: runStoreBench('node24-node:sqlite-allowExt', NODE24, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', '--allow-extension', 'store-bench']),
      node26NodeSqlite: runStoreBench('node26-node:sqlite-allowExt', NODE26, ['--disable-warning=ExperimentalWarning', JS_SPIKE, '--driver=node:sqlite', '--allow-extension', 'store-bench']),
      bunSqliteNative: runStoreBench('bun14-bun:sqlite', BUN, [JS_SPIKE, '--driver=bun:sqlite', 'store-bench']),
      bunNodeSqliteDefault: runStoreBench('bun14-node:sqlite-noExt', BUN, [JS_SPIKE, '--driver=node:sqlite', 'store-bench']),
      bunNodeSqliteAllowExt: runStoreBench('bun14-node:sqlite-allowExt', BUN, [JS_SPIKE, '--driver=node:sqlite', '--allow-extension', 'store-bench']),
    };
  } else if (phase === 'rust') {
    out.results.rustSpikes = {
      version: measureCommand('spike:rust --version', RUST_SPIKE_BIN, ['--version'], { env: baseEnv(), verify: verifyJsonSuccess }),
      showSynth: measureCommand('spike:rust show (synth)', RUST_SPIKE_BIN, ['show', SYNTH_DB, 'T003'], { env: baseEnv(), verify: verifyJsonSuccess }),
      findSynth: measureCommand('spike:rust find (synth)', RUST_SPIKE_BIN, ['find', SYNTH_DB, 'planner'], { env: baseEnv(), verify: verifyJsonSuccess }),
      showReal2GB: measureCommand('spike:rust show (real 2.1GB)', RUST_SPIKE_BIN, ['show', REAL_DB, 'T15379'], { env: baseEnv(), verify: verifyJsonSuccess }),
      findReal2GB: measureCommand('spike:rust find (real 2.1GB)', RUST_SPIKE_BIN, ['find', REAL_DB, 'Rust'], { env: baseEnv(), verify: verifyJsonSuccess }),
      storeBench: runStoreBench('rust-rusqlite-bundled', RUST_SPIKE_BIN, ['store-bench']),
    };
  }

  writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
  process.stdout.write(`Wrote ${outPath}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack ?? err}\n`);
  process.exit(1);
});
