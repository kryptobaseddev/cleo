#!/usr/bin/env node
/**
 * System-wide CLEO performance scorecard + before/after comparator (T15341).
 *
 * Runs a fixed, versioned set of workloads against a pinned synthetic large
 * store (or an optional captured snapshot via `--snapshot`), recording per
 * workload:
 *   - wall time p50 / p95 (ms, untraced runs)
 *   - process spawns (outer + traced child_process spawns)
 *   - UTF-8 output bytes
 *   - exact o200k_base tokens (via js-tiktoken)
 * plus build, runtime, hardware fingerprint and fixture hash.
 *
 * Reuses `scripts/bench/hot-commands.mjs` (`percentile`, `summarize`,
 * `resolveCli`, `buildSandbox`, `sandboxEnv`), `scripts/bench/brain-recall.mjs`
 * (`mulberry32`), and `scripts/lib/sandbox-env.mjs`.
 *
 * Usage:
 *   # Run full scorecard against pinned synthetic large store
 *   node scripts/bench/scorecard.mjs [--out scorecard.json] [--markdown scorecard.md] \
 *     [--cli <pkg-dir>] [--runs 7] [--warmup 2] [--warm-client <bin>] \
 *     [--snapshot <dir> [--blobs <dir>]] [--write-baseline]
 *
 *   # Compare two scorecards (or compare a scorecard against the stored baseline)
 *   node scripts/bench/scorecard.mjs compare <before.json> <after.json> \
 *     [--out compare.json] [--markdown compare.md]
 *   node scripts/bench/scorecard.mjs compare --baseline <after.json>
 *
 * @module scripts/bench/scorecard
 * @task T15341
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { getEncoding } from 'js-tiktoken';
import { isMain } from '../lib/is-main.mjs';
import { resolveCli, summarize } from './hot-commands.mjs';
import { createScorecardSandbox, sha256Hex } from './scorecard-fixture.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

/** Version of the scorecard JSON envelope schema. */
export const SCORECARD_SCHEMA_VERSION = '1.0.0';

/** Version of the fixed workload catalog. Bumping rejects cross-version comparisons. */
export const WORKLOAD_SET_VERSION = '1.0.0';

/** Canonical path of the stored baseline scorecard that later speed claims cite. */
export const DEFAULT_BASELINE_PATH = join(SCRIPT_DIR, 'scorecard-baseline.json');

/** Default measured iterations per workload (untraced). */
export const DEFAULT_RUNS = 7;

/** Default warm-up iterations discarded before timing. */
export const DEFAULT_WARMUP = 2;

/** Memory-safe V8 heap ceiling (MB) per benchmark child process (matches vitest/CLI caps). */
export const MEMORY_SAFE_HEAP_MB = 1536;

/**
 * Lightweight `--import` hook used ONLY in the single dedicated spawn-trace
 * pass (never during timed runs). Redirects `node:child_process` through a
 * wrapper that logs every child process spawn to `CLEO_SCORECARD_SPAWN_LOG`.
 */
export const SPAWN_TRACER_SOURCE = `
import { registerHooks } from 'node:module';
const shimUrl = process.env.CLEO_SCORECARD_CP_SHIM;
registerHooks({
  resolve(specifier, context, next) {
    if ((specifier === 'node:child_process' || specifier === 'child_process') && context.parentURL !== shimUrl) {
      return { url: shimUrl, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
`;

/**
 * Child-process shim paired with {@link SPAWN_TRACER_SOURCE}.
 * Counts every subprocess spawn (`spawn`, `spawnSync`, `exec`, `execSync`,
 * `execFile`, `execFileSync`, `fork`) without altering behavior, preserving
 * `[util.promisify.custom]` on `exec` and `execFile` so `promisify(execFile)`
 * and `promisify(exec)` continue resolving to `{ stdout, stderr }`.
 */
export const CHILD_PROCESS_SHIM_SOURCE = String.raw`
import * as real from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { promisify } from 'node:util';

const logPath = process.env.CLEO_SCORECARD_SPAWN_LOG;
function record(method, command) {
  if (!logPath) return;
  try {
    const cmd = String(command ?? 'unknown').trim().split(/\s+/)[0] || 'unknown';
    const base = cmd.split('/').pop() || cmd;
    appendFileSync(logPath, JSON.stringify({ method, command: base }) + '\n');
  } catch {
    // Never break the traced command on logging failure.
  }
}

export const spawn = function spawn(cmd, ...rest) {
  record('spawn', cmd);
  return real.spawn(cmd, ...rest);
};
export const spawnSync = function spawnSync(cmd, ...rest) {
  record('spawnSync', cmd);
  return real.spawnSync(cmd, ...rest);
};
export const exec = function exec(cmd, ...rest) {
  record('exec', cmd);
  return real.exec(cmd, ...rest);
};
if (typeof real.exec[promisify.custom] === 'function') {
  Object.defineProperty(exec, promisify.custom, {
    value: function execPromisified(cmd, ...rest) {
      record('exec', cmd);
      return real.exec[promisify.custom](cmd, ...rest);
    },
    configurable: true,
    writable: true,
  });
}
export const execSync = function execSync(cmd, ...rest) {
  record('execSync', cmd);
  return real.execSync(cmd, ...rest);
};
export const execFile = function execFile(file, ...rest) {
  record('execFile', file);
  return real.execFile(file, ...rest);
};
if (typeof real.execFile[promisify.custom] === 'function') {
  Object.defineProperty(execFile, promisify.custom, {
    value: function execFilePromisified(file, ...rest) {
      record('execFile', file);
      return real.execFile[promisify.custom](file, ...rest);
    },
    configurable: true,
    writable: true,
  });
}
export const execFileSync = function execFileSync(file, ...rest) {
  record('execFileSync', file);
  return real.execFileSync(file, ...rest);
};
export const fork = function fork(modulePath, ...rest) {
  record('fork', modulePath);
  return real.fork(modulePath, ...rest);
};
export const ChildProcess = real.ChildProcess;
export const _forkChild = real._forkChild;
export default {
  ...real,
  spawn,
  spawnSync,
  exec,
  execSync,
  execFile,
  execFileSync,
  fork,
};
`;

let cachedO200kEncoder = null;

/**
 * Count exact `o200k_base` tokens using `js-tiktoken`.
 *
 * @param {string} text
 * @returns {number}
 */
export function countO200kTokens(text) {
  if (!cachedO200kEncoder) cachedO200kEncoder = getEncoding('o200k_base');
  return cachedO200kEncoder.encode(String(text ?? '')).length;
}

/**
 * Compute geometric mean of an array of positive numbers.
 *
 * @param {number[]} values
 * @returns {number}
 */
export function geometricMean(values) {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0);
  if (valid.length === 0) return 0;
  const logSum = valid.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(logSum / valid.length);
}

/** Round a floating-point metric to `digits` decimal places. */
function roundTo(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Collect normalized hardware metadata and a deterministic `fingerprint` used
 * by `compare` to reject cross-hardware comparisons.
 *
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   cpuModel?: string,
 *   cpuCores?: number,
 *   totalMemoryBytes?: number,
 *   runner?: string,
 * }} [overrides]
 * @returns {{
 *   fingerprint: string,
 *   platform: string,
 *   arch: string,
 *   cpuModel: string,
 *   cpuCores: number,
 *   totalMemoryGb: number,
 *   runner: string,
 * }}
 */
export function collectHardwareInfo(overrides = {}) {
  const platform = overrides.platform ?? process.platform;
  const arch = overrides.arch ?? process.arch;
  const cpuList = cpus();
  const cpuModel = (overrides.cpuModel ?? cpuList[0]?.model ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim();
  const cpuCores = overrides.cpuCores ?? cpuList.length;
  const totalMemoryBytes = overrides.totalMemoryBytes ?? totalmem();
  const totalMemoryGb = roundTo(totalMemoryBytes / 1024 ** 3, 1);
  const runner =
    overrides.runner ??
    (process.env.GITHUB_ACTIONS === 'true'
      ? [process.env.RUNNER_OS, process.env.RUNNER_ARCH, process.env.ImageOS]
          .filter(Boolean)
          .join('-')
      : 'local');
  const fingerprint = `${platform}-${arch}:${cpuCores}c-${Math.round(totalMemoryGb)}gb:${sha256Hex(cpuModel).slice(0, 8)}`;
  return { fingerprint, platform, arch, cpuModel, cpuCores, totalMemoryGb, runner };
}

/**
 * Collect build provenance (cleo version, git SHA, branch, dirty flag, warm client mode).
 *
 * @param {string} cliDir
 * @param {'native' | 'node'} warmClientMode
 * @returns {{
 *   cleoVersion: string,
 *   gitSha: string | null,
 *   gitBranch: string | null,
 *   gitDirty: boolean | null,
 *   cliLabel: string,
 *   warmClientMode: 'native' | 'node',
 * }}
 */
export function collectBuildInfo(cliDir, warmClientMode) {
  const pkg = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
  const git = (args) => {
    const r = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const sha = process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']);
  const branch =
    process.env.GITHUB_HEAD_REF ||
    process.env.GITHUB_REF_NAME ||
    git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusOut = git(['status', '--porcelain']);
  const rel = relative(REPO_ROOT, cliDir);
  const cliLabel = rel && !rel.startsWith('..') ? rel : `@cleocode/cleo@${pkg.version}`;
  return {
    cleoVersion: String(pkg.version ?? 'unknown'),
    gitSha: sha || null,
    gitBranch: branch || null,
    gitDirty: statusOut === null ? null : statusOut.length > 0,
    cliLabel,
    warmClientMode,
  };
}

/**
 * Build the canonical ordered workload list for {@link WORKLOAD_SET_VERSION}.
 * Every workload verifies its output before it counts as a sample.
 *
 * @param {Record<string, string>} targets
 * @param {string} resumeCursor - `data.tasks.coverage.nextCursor` from page 1
 * @returns {Array<{
 *   id: string,
 *   mode: 'bare' | 'native' | 'warm' | 'mcp',
 *   command: string,
 *   args?: string[],
 *   mcpTool?: string,
 *   mcpArgs?: Record<string, unknown>,
 *   verify: (payload: string, expectedVersion: string) => void,
 * }>}
 */
export function buildWorkloadCatalog(targets, resumeCursor) {
  const parseEnvelope = (out, label) => {
    const parsed = JSON.parse(out);
    assert.equal(parsed.success, true, `${label}: expected success=true, got ${out.slice(0, 300)}`);
    return parsed.data;
  };

  const verifyVersion = (out, expectedVersion) => {
    assert.equal(parseEnvelope(out, 'version').version, expectedVersion);
  };
  const verifyShow = (out) => {
    assert.equal(parseEnvelope(out, 'show').task?.id, targets.taskId);
  };
  const verifyFind = (out) => {
    const d = parseEnvelope(out, 'find');
    const list = d.results ?? d.tasks ?? [];
    assert.ok(Array.isArray(list) && list.length > 0, 'find must return matching tasks');
  };
  const verifyList = (out) => {
    const d = parseEnvelope(out, 'list');
    assert.ok(Array.isArray(d.tasks) && d.tasks.length > 0, 'list must return tasks');
  };
  const verifyCurrent = (out) => {
    const d = parseEnvelope(out, 'current');
    assert.equal(d.currentTask ?? d.taskId ?? d.task?.id, targets.taskId);
  };
  const verifyNext = (out) => {
    const d = parseEnvelope(out, 'next');
    assert.ok(
      Array.isArray(d.suggestions) && d.suggestions.length > 0,
      'next must return at least one suggestion',
    );
  };

  return [
    // Bare (cold CLI, CLEO_WARM=0)
    {
      id: 'bare:version',
      mode: 'bare',
      command: 'cleo --version',
      args: ['--version'],
      verify: verifyVersion,
    },
    {
      id: 'bare:show',
      mode: 'bare',
      command: `cleo show ${targets.taskId}`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'bare:show-agent',
      mode: 'bare',
      agentWorktree: true,
      command: `cleo show ${targets.taskId} (agent: linked worktree + terminal-bound)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'bare:show-harness',
      mode: 'bare',
      harnessBound: true,
      command: `cleo show ${targets.taskId} (agent: live harness: process binding)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'bare:find',
      mode: 'bare',
      command: `cleo find ${targets.findQuery}`,
      args: ['find', targets.findQuery],
      verify: verifyFind,
    },
    {
      id: 'bare:list',
      mode: 'bare',
      command: 'cleo list --limit 20',
      args: ['list', '--limit', '20'],
      verify: verifyList,
    },
    {
      id: 'bare:current',
      mode: 'bare',
      command: 'cleo current',
      args: ['current'],
      verify: verifyCurrent,
    },
    {
      id: 'bare:next',
      mode: 'bare',
      command: 'cleo next',
      args: ['next'],
      verify: verifyNext,
    },
    {
      id: 'bare:resume-default',
      mode: 'bare',
      command: 'cleo resume --board --no-prs --no-mbx',
      args: ['resume', '--board', '--no-prs', '--no-mbx'],
      verify: (out) => {
        const d = parseEnvelope(out, 'resume-default');
        assert.ok(d.tasks && Array.isArray(d.tasks.items), 'resume-default must return tasks');
      },
    },
    {
      id: 'bare:resume-paged',
      mode: 'bare',
      command: 'cleo resume --limit 10 --cursor <page2> --no-prs --no-mbx',
      args: ['resume', '--limit', '10', '--cursor', resumeCursor, '--no-prs', '--no-mbx'],
      verify: (out) => {
        const d = parseEnvelope(out, 'resume-paged');
        assert.ok(
          d.tasks && Array.isArray(d.tasks.items) && d.tasks.items.length > 0,
          'resume-paged must return page 2 tasks',
        );
      },
    },
    {
      id: 'bare:briefing',
      mode: 'bare',
      command: 'cleo briefing',
      args: ['briefing'],
      verify: (out) => {
        const d = parseEnvelope(out, 'briefing');
        assert.ok(d && typeof d === 'object', 'briefing must return data object');
      },
    },
    {
      id: 'bare:memory-find',
      mode: 'bare',
      command: `cleo memory find ${targets.memoryQuery}`,
      args: ['memory', 'find', targets.memoryQuery],
      verify: (out) => {
        const d = parseEnvelope(out, 'memory-find');
        const hits = d.results ?? d.entries ?? d.items ?? [];
        assert.ok(Array.isArray(hits) && hits.length > 0, 'memory find must return matches');
      },
    },
    {
      id: 'bare:docs-fetch',
      mode: 'bare',
      command: `cleo docs fetch ${targets.docSlug}`,
      args: ['docs', 'fetch', targets.docSlug],
      verify: (out) => {
        const d = parseEnvelope(out, 'docs-fetch');
        const body = d.content ?? d.body ?? d.document?.content;
        assert.ok(
          typeof body === 'string' && body.length > 0,
          'docs fetch must return document content',
        );
      },
    },
    {
      id: 'bare:verify-plan',
      mode: 'bare',
      command: `cleo done ${targets.taskId} --plan`,
      args: ['done', targets.taskId, '--plan'],
      verify: (out) => {
        const d = parseEnvelope(out, 'verify-plan');
        assert.equal(d.taskId ?? d.plan?.taskId, targets.taskId);
      },
    },
    {
      id: 'bare:orchestrate-status',
      mode: 'bare',
      command: `cleo orchestrate status ${targets.epicId}`,
      args: ['orchestrate', 'status', targets.epicId],
      verify: (out) => {
        const d = parseEnvelope(out, 'orchestrate-status');
        assert.ok(d && typeof d === 'object', 'orchestrate status must return data');
      },
    },

    // Native cold CLI (zero daemon, zero Node — ADR-101 Stage 1)
    {
      id: 'native:show',
      mode: 'native',
      command: `cleo show ${targets.taskId} (native)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'native:show-agent',
      mode: 'native',
      agentWorktree: true,
      command: `cleo show ${targets.taskId} (native agent: linked worktree + terminal-bound)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'native:show-harness',
      mode: 'native',
      harnessBound: true,
      command: `cleo show ${targets.taskId} (native agent: live harness: process binding)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },

    // Warm (warm daemon running, native cleo-warm when present else Node warm client)
    {
      id: 'warm:version',
      mode: 'warm',
      command: 'cleo --version (warm)',
      args: ['--version'],
      verify: verifyVersion,
    },
    {
      id: 'warm:show',
      mode: 'warm',
      command: `cleo show ${targets.taskId} (warm)`,
      args: ['show', targets.taskId],
      verify: verifyShow,
    },
    {
      id: 'warm:find',
      mode: 'warm',
      command: `cleo find ${targets.findQuery} (warm)`,
      args: ['find', targets.findQuery],
      verify: verifyFind,
    },
    {
      id: 'warm:list',
      mode: 'warm',
      command: 'cleo list --limit 20 (warm)',
      args: ['list', '--limit', '20'],
      verify: verifyList,
    },
    {
      id: 'warm:current',
      mode: 'warm',
      command: 'cleo current (warm)',
      args: ['current'],
      verify: verifyCurrent,
    },
    {
      id: 'warm:next',
      mode: 'warm',
      command: 'cleo next (warm)',
      args: ['next'],
      verify: verifyNext,
    },

    // MCP (stdio JSON-RPC 2.0 via @cleocode/runtime/gateway/mcp)
    {
      id: 'mcp:session-board',
      mode: 'mcp',
      command: 'mcp tools/call cleo_session_board',
      mcpTool: 'cleo_session_board',
      mcpArgs: { prs: false, mbx: false },
      verify: (out) => {
        const d = parseEnvelope(out, 'mcp:session-board');
        assert.ok(d.tasks && Array.isArray(d.tasks.items), 'mcp session board must return tasks');
      },
    },
  ];
}

/** Run a command synchronously, assert exit 0, and return `{ wallMs, stdout }`. */
function runCheckedTimed(exe, args, opts) {
  const t0 = performance.now();
  const res = spawnSync(exe, args, opts);
  const wallMs = performance.now() - t0;
  assert.equal(res.error, undefined, `spawn failed for ${exe} ${args.join(' ')}: ${res.error}`);
  assert.equal(
    res.status,
    0,
    `command \`${exe} ${args.join(' ')}\` exited ${res.status}:\n${String(res.stdout ?? '').slice(0, 400)}\n${String(res.stderr ?? '').slice(0, 400)}`,
  );
  return { wallMs, stdout: res.stdout };
}

/**
 * Parse peak RSS in KiB from `/usr/bin/time -v` (Linux) or `/usr/bin/time -l` (macOS).
 *
 * @param {string} stderr
 * @param {string} [platform]
 * @returns {number | null}
 */
export function parsePeakRssKb(stderr, platform = process.platform) {
  const text = String(stderr ?? '');
  if (platform === 'darwin') {
    const m = /^\s*(\d+)\s+maximum resident set size\b/im.exec(text);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  }
  const m = /Maximum resident set size \(kbytes\):\s*(\d+)/i.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * Measure single-run peak RSS (in KiB) for one command invocation via `/usr/bin/time`.
 * Returns `null` on platforms without `/usr/bin/time` (e.g. Windows).
 */
function measurePeakRssKb(exe, args, opts) {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return null;
  const timeBin = '/usr/bin/time';
  if (!existsSync(timeBin)) return null;
  const flag = process.platform === 'darwin' ? '-l' : '-v';
  const res = spawnSync(timeBin, [flag, exe, ...args], opts);
  if (res.error || res.status !== 0) return null;
  return parsePeakRssKb(res.stderr, process.platform);
}

/** Parse a spawn tracer JSONL log into `{ child, commands }`. */
export function parseSpawnLog(logPath) {
  if (!existsSync(logPath)) return { child: 0, commands: {} };
  const raw = readFileSync(logPath, 'utf8').trim();
  if (!raw) return { child: 0, commands: {} };
  const commands = {};
  let child = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    const key = entry.command || 'unknown';
    commands[key] = (commands[key] ?? 0) + 1;
    child++;
  }
  return { child, commands };
}

/** Resolve the native `cleo-warm` client binary if available. */
function resolveWarmClient(cliDir, explicit) {
  if (explicit) {
    assert.ok(existsSync(explicit), `explicit --warm-client not found: ${explicit}`);
    return { path: resolve(explicit), mode: 'native' };
  }
  const bundled = join(cliDir, 'bin', process.platform === 'win32' ? 'cleo-warm.exe' : 'cleo-warm');
  if (existsSync(bundled)) return { path: bundled, mode: 'native' };
  const platformBin = join(
    cliDir,
    'bin/native',
    `warm-${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'cleo-warm.exe' : 'cleo-warm',
  );
  if (existsSync(platformBin)) return { path: platformBin, mode: 'native' };
  return { path: null, mode: 'node' };
}

/** Resolve `@cleocode/runtime/gateway/mcp` and the esbuild chunk exporting `createCliGatewayHandler`. */
function resolveMcpModules(cliDir) {
  const runtimeCandidates = [
    join(cliDir, 'node_modules/@cleocode/runtime/dist/gateway/mcp/index.js'),
    resolve(cliDir, '../runtime/dist/gateway/mcp/index.js'),
    join(REPO_ROOT, 'packages/runtime/dist/gateway/mcp/index.js'),
  ];
  const mcpPath = runtimeCandidates.find((p) => existsSync(p));
  assert.ok(mcpPath, `could not locate @cleocode/runtime/gateway/mcp near ${cliDir}`);

  const distCliDir = join(cliDir, 'dist/cli');
  assert.ok(existsSync(distCliDir), `missing built CLI dist directory: ${distCliDir}`);
  const cliChunk = readdirSync(distCliDir)
    .filter((f) => /^cli-.*\.js$/.test(f))
    .sort()
    .find((f) => readFileSync(join(distCliDir, f), 'utf8').includes('createCliGatewayHandler'));
  const handlerPath = cliChunk
    ? join(distCliDir, cliChunk)
    : join(cliDir, 'dist/dispatch/adapters/cli.js');
  assert.ok(
    existsSync(handlerPath),
    `could not locate createCliGatewayHandler export under ${cliDir}/dist`,
  );
  return { mcpPath, handlerPath };
}

/**
 * Start the warm daemon inside the sandbox and run `fn(expectServed)`.
 * Mirrors `withDaemon` in `scripts/bench/installed-warm.mjs`.
 */
async function withWarmDaemon(cliDir, cwd, env, expectedVersion, heapCapMb, extraNodeArgs, fn) {
  const { getWarmSocketKey, getWarmSocketPath } = await import('@cleocode/paths');
  const socketPath = getWarmSocketPath(env.CLEO_HOME, { xdgRuntimeDir: env.XDG_RUNTIME_DIR });
  const statePath = join(env.CLEO_HOME, 'run', `warm-${getWarmSocketKey(socketPath)}.json`);
  const daemon = spawn(
    process.execPath,
    [
      `--max-old-space-size=${heapCapMb}`,
      '--disable-warning=ExperimentalWarning',
      ...extraNodeArgs,
      join(cliDir, 'bin/warm-daemon.js'),
    ],
    { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let daemonErr = '';
  daemon.stderr.on('data', (chunk) => {
    daemonErr += String(chunk);
  });
  const exited = once(daemon, 'exit');
  const closed = once(daemon, 'close');
  let served = 0;

  async function expectServed(delta = 0) {
    served += delta;
    for (let i = 0; i < 600; i++) {
      assert.equal(daemon.exitCode, null, `warm daemon exited early: ${daemonErr.slice(-500)}`);
      if (existsSync(statePath)) {
        try {
          const s = JSON.parse(readFileSync(statePath, 'utf8'));
          if (s.pid === daemon.pid && s.version === expectedVersion && s.served >= served) {
            assert.equal(s.served, served, `warm daemon served mismatch (expected ${served})`);
            return;
          }
        } catch {
          // State file mid-rename; retry.
        }
      }
      await sleep(20);
    }
    assert.fail(`warm daemon did not reach served=${served}: ${daemonErr.slice(-500)}`);
  }

  try {
    await expectServed(0);
    await fn(expectServed);
  } finally {
    if (daemon.exitCode === null) daemon.kill('SIGTERM');
    const killTimer = setTimeout(() => {
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    }, 7000);
    await Promise.all([closed, exited]);
    clearTimeout(killTimer);
  }
}

/**
 * Spawn an interactive stdio MCP server (`startMcpServer(createCliGatewayHandler())`)
 * and run `fn(call)` against it.
 */
export async function withMcpServer(cliDir, cwd, env, heapCapMb, extraNodeArgs, fn) {
  const { mcpPath, handlerPath } = resolveMcpModules(cliDir);
  const driver = `
    import { startMcpServer } from ${JSON.stringify(pathToFileURL(mcpPath).href)};
    import { createCliGatewayHandler } from ${JSON.stringify(pathToFileURL(handlerPath).href)};
    startMcpServer(createCliGatewayHandler(), { exitOnClose: true });
  `;
  const child = spawn(
    process.execPath,
    [
      `--max-old-space-size=${heapCapMb}`,
      '--disable-warning=ExperimentalWarning',
      ...extraNodeArgs,
      '--input-type=module',
      '-e',
      driver,
    ],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });
  let nextId = 1;
  const call = (method, params) =>
    new Promise((resolvePromise, rejectPromise) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`MCP ${method} timed out; stderr=${stderr.slice(-400)}`));
      }, 30_000);
      timer.unref();
      pending.set(id, { resolve: resolvePromise, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await call('initialize', {});
    assert.ok(
      init.result?.serverInfo?.name,
      `unexpected MCP initialize response: ${JSON.stringify(init)}`,
    );
    return await fn(call);
  } finally {
    child.stdin.end();
    const closed = once(child, 'close');
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 5000);
    await closed;
    clearTimeout(killTimer);
    rl.close();
  }
}

/**
 * Run the full pinned scorecard and return the structured scorecard JSON object.
 *
 * @param {{
 *   cli?: string,
 *   runs?: number,
 *   warmup?: number,
 *   snapshot?: string,
 *   blobs?: string,
 *   warmClient?: string,
 *   heapCapMb?: number,
 *   keep?: boolean,
 *   targets?: Record<string, string>,
 * }} [opts]
 * @returns {Promise<object>}
 */
export async function runScorecard(opts = {}) {
  const cli = resolveCli(opts.cli);
  const runs = opts.runs ?? DEFAULT_RUNS;
  const warmup = opts.warmup ?? DEFAULT_WARMUP;
  const heapCapMb = opts.heapCapMb ?? MEMORY_SAFE_HEAP_MB;
  assert.ok(Number.isInteger(runs) && runs >= 1, '--runs must be a positive integer');
  assert.ok(Number.isInteger(warmup) && warmup >= 0, '--warmup must be a non-negative integer');

  const warmClient = resolveWarmClient(cli, opts.warmClient);
  const build = collectBuildInfo(cli, warmClient.mode);
  const hardware = collectHardwareInfo();
  const sandbox = createScorecardSandbox({
    cli,
    snapshot: opts.snapshot,
    blobs: opts.blobs,
    targets: opts.targets,
    heapCapMb,
  });

  const tracerPath = join(sandbox.root, 'spawn-tracer.mjs');
  const cpShimPath = join(sandbox.root, 'cp-shim.mjs');
  writeFileSync(tracerPath, SPAWN_TRACER_SOURCE, 'utf8');
  writeFileSync(cpShimPath, CHILD_PROCESS_SHIM_SOURCE, 'utf8');
  const tracerHref = pathToFileURL(tracerPath).href;
  const cpShimHref = pathToFileURL(cpShimPath).href;

  const cleoEntry = join(cli, 'bin/cleo.js');
  const bareBaseArgs = [
    `--max-old-space-size=${heapCapMb}`,
    '--disable-warning=ExperimentalWarning',
    cleoEntry,
  ];
  const bareExecOpts = {
    cwd: sandbox.project,
    env: { ...sandbox.env, CLEO_WARM: '0', CLEO_WARM_AUTOSTART: '0' },
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  };

  // Set up an agent-shaped linked git worktree with a real terminal-bound
  // session (no CLEO_SESSION_ID exported, no CLEO_ROOT/CLEO_DIR override) for
  // `bare:show-agent` and `native:show-agent` (T15414 AC3).
  const agentWorktree = join(sandbox.root, 'agent-worktree');
  const wtAdd = spawnSync(
    'git',
    [
      '-C',
      sandbox.project,
      'worktree',
      'add',
      '-q',
      '-b',
      'scorecard-agent-wt',
      agentWorktree,
      'HEAD',
    ],
    { env: bareExecOpts.env, encoding: 'utf8', timeout: 30_000 },
  );
  if (wtAdd.status !== 0) {
    // Snapshot sandboxes may not carry a git history; construct a standard
    // `<main>/.git/worktrees/scorecard-agent-wt` gitlink layout instead.
    const wtGitDir = join(sandbox.project, '.git', 'worktrees', 'scorecard-agent-wt');
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(agentWorktree, { recursive: true });
    writeFileSync(join(agentWorktree, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
  }
  const agentBaseEnv = {
    ...sandbox.env,
    CLEO_WARM: '0',
    CLEO_WARM_AUTOSTART: '0',
    CLAUDE_CODE_SESSION_ID: 'scorecard-agent-claude',
    TMUX: '/tmp/tmux-scorecard,100,0',
    TMUX_PANE: '%7',
  };
  delete agentBaseEnv.CLEO_SESSION_ID;
  delete agentBaseEnv.CLEO_ROOT;
  delete agentBaseEnv.CLEO_PROJECT_ROOT;
  delete agentBaseEnv.CLEO_DIR;
  delete agentBaseEnv.CLEO_WORKTREE_ROOT;
  const agentBareExecOpts = {
    cwd: agentWorktree,
    env: agentBaseEnv,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  };
  const agentSessStart = runCheckedTimed(
    process.execPath,
    [
      ...bareBaseArgs,
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      'scorecard-agent',
      '--agent',
      'scorecard-agent',
    ],
    agentBareExecOpts,
  );
  const agentSessionId = JSON.parse(agentSessStart.stdout)?.data?.id;
  assert.ok(
    typeof agentSessionId === 'string' && agentSessionId.startsWith('ses_'),
    `agent worktree session start failed: ${agentSessStart.stdout.slice(0, 300)}`,
  );
  const verifyAgentSession = (stdout, label) => {
    const parsed = JSON.parse(stdout);
    assert.equal(
      parsed?.meta?.sessionId,
      agentSessionId,
      `${label}: expected terminal-bound sessionId=${agentSessionId}, got ${String(parsed?.meta?.sessionId)}`,
    );
  };

  // Set up a real named harness ancestor (`claude.js`, resolved by `programName`
  // to `claude`) carrying a provider-bound session whose `harness:claude:<pid>@<lstart>`
  // row was recorded by `cleo session start` itself (T15427 AC2). Running both
  // `bare:show-harness` and `native:show-harness` directly under this persistent
  // `claude.js` worker exercises the real OwnHarness ancestor-walk + exact-row
  // lookup path with zero wrapper-startup overhead in the measured wall time.
  const harnessBaseEnv = {
    ...sandbox.env,
    CLEO_WARM: '0',
    CLEO_WARM_AUTOSTART: '0',
    CLAUDE_CODE_SESSION_ID: 'scorecard-harness-claude',
  };
  delete harnessBaseEnv.CLEO_SESSION_ID;
  delete harnessBaseEnv.CLEO_ROOT;
  delete harnessBaseEnv.CLEO_PROJECT_ROOT;
  delete harnessBaseEnv.CLEO_DIR;
  delete harnessBaseEnv.CLEO_WORKTREE_ROOT;
  const harnessBareExecOpts = {
    cwd: sandbox.project,
    env: harnessBaseEnv,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  };

  const claudeHarnessScript = join(sandbox.root, 'claude.js');
  writeFileSync(
    claudeHarnessScript,
    [
      "const { spawnSync } = require('node:child_process');",
      "const { createInterface } = require('node:readline');",
      "const { performance } = require('node:perf_hooks');",
      'process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n");',
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  if (!line) return;',
      '  const req = JSON.parse(line);',
      '  const t0 = performance.now();',
      '  const r = spawnSync(req.cmd, req.args, { cwd: req.cwd, env: req.env, encoding: "utf8", timeout: 60000, maxBuffer: 64 * 1024 * 1024 });',
      '  const wallMs = performance.now() - t0;',
      '  process.stdout.write(JSON.stringify({ status: r.status, wallMs, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ? r.error.message : null }) + "\\n");',
      '});',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 },
  );
  const harnessProc = spawn(process.execPath, [claudeHarnessScript], {
    cwd: sandbox.project,
    env: harnessBaseEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const harnessLines = createInterface({ input: harnessProc.stdout });
  const harnessIter = harnessLines[Symbol.asyncIterator]();
  const readyLine = await harnessIter.next();
  assert.ok(!readyLine.done, 'claude.js harness worker exited before ready');
  const harnessReady = JSON.parse(readyLine.value);
  const harnessWorkerPid = harnessReady.pid;
  assert.ok(typeof harnessWorkerPid === 'number' && harnessWorkerPid > 0);

  const runUnderHarness = async (cmd, args, opts) => {
    harnessProc.stdin.write(`${JSON.stringify({ cmd, args, cwd: opts.cwd, env: opts.env })}\n`);
    const next = await harnessIter.next();
    assert.ok(!next.done, `claude.js harness worker exited while running ${cmd} ${args.join(' ')}`);
    const res = JSON.parse(next.value);
    if (res.error || res.status !== 0) {
      throw new Error(
        `harness command failed (${cmd} ${args.join(' ')}): status=${res.status} error=${res.error ?? 'none'}\nstderr: ${res.stderr.slice(0, 500)}\nstdout: ${res.stdout.slice(0, 500)}`,
      );
    }
    return { wallMs: res.wallMs, stdout: res.stdout, stderr: res.stderr };
  };

  let harnessSessionId = '';
  const verifyHarnessSession = (stdout, label) => {
    const parsed = JSON.parse(stdout);
    assert.equal(
      parsed?.meta?.sessionId,
      harnessSessionId,
      `${label}: expected harness-bound sessionId=${harnessSessionId}, got ${String(parsed?.meta?.sessionId)}`,
    );
  };

  try {
    const harnessSessStart = await runUnderHarness(
      process.execPath,
      [
        ...bareBaseArgs,
        'session',
        'start',
        '--scope',
        'global',
        '--name',
        'scorecard-harness',
        '--agent',
        'scorecard-harness',
      ],
      harnessBareExecOpts,
    );
    harnessSessionId = JSON.parse(harnessSessStart.stdout)?.data?.id;
    assert.ok(
      typeof harnessSessionId === 'string' && harnessSessionId.startsWith('ses_'),
      `harness session start failed: ${harnessSessStart.stdout.slice(0, 300)}`,
    );
    if (process.platform !== 'win32') {
      const hDb = new DatabaseSync(join(sandbox.project, '.cleo/cleo.db'), { readOnly: true }); // db-open-allowed: verify Node wrote exact OwnHarness row (T15427)
      try {
        const row = hDb
          .prepare(
            "SELECT binding_key FROM session_terminal_bindings WHERE session_id = ? AND key_kind = 'harness'",
          )
          .get(harnessSessionId);
        assert.ok(
          typeof row?.binding_key === 'string' &&
            row.binding_key.startsWith(`harness:claude:${harnessWorkerPid}@`),
          `expected Node to record harness:claude:${harnessWorkerPid}@... for ${harnessSessionId}, got ${String(row?.binding_key)}`,
        );
      } finally {
        hDb.close();
      }
    }

    // Obtain a real page-2 cursor for `bare:resume-paged` from page 1 of this store.
    const page1 = runCheckedTimed(
      process.execPath,
      [...bareBaseArgs, 'resume', '--limit', '10', '--no-prs', '--no-mbx'],
      bareExecOpts,
    );
    const page1Data = JSON.parse(page1.stdout);
    const resumeCursor = page1Data?.data?.tasks?.coverage?.nextCursor;
    assert.ok(
      typeof resumeCursor === 'string' && resumeCursor.length > 0,
      `fixture must produce a non-empty resume nextCursor (got ${String(resumeCursor)})`,
    );

    const catalog = buildWorkloadCatalog(sandbox.fixture.targets, resumeCursor);

    // Measure Node startup floor (`node -e 0`) for reference.
    const floorSamples = [];
    for (let i = 0; i < runs; i++) {
      const { wallMs } = runCheckedTimed(process.execPath, ['-e', '0'], bareExecOpts);
      floorSamples.push(wallMs);
    }

    const workloads = {};

    // 1. Bare workloads (untraced timed runs + 1 spawn-traced run).
    for (const w of catalog.filter((entry) => entry.mode === 'bare')) {
      process.stderr.write(`  [scorecard] ${w.id}: ${w.command}\n`);
      const execOpts = w.agentWorktree
        ? agentBareExecOpts
        : w.harnessBound
          ? harnessBareExecOpts
          : bareExecOpts;
      const checkOut = (stdout) => {
        w.verify(stdout, build.cleoVersion);
        if (w.agentWorktree) verifyAgentSession(stdout, w.id);
        if (w.harnessBound) verifyHarnessSession(stdout, w.id);
      };
      for (let i = 0; i < warmup; i++) {
        const { stdout } = w.harnessBound
          ? await runUnderHarness(process.execPath, [...bareBaseArgs, ...w.args], execOpts)
          : runCheckedTimed(process.execPath, [...bareBaseArgs, ...w.args], execOpts);
        checkOut(stdout);
      }
      const samples = [];
      let lastStdout = '';
      for (let i = 0; i < runs; i++) {
        const { wallMs, stdout } = w.harnessBound
          ? await runUnderHarness(process.execPath, [...bareBaseArgs, ...w.args], execOpts)
          : runCheckedTimed(process.execPath, [...bareBaseArgs, ...w.args], execOpts);
        checkOut(stdout);
        samples.push(roundTo(wallMs, 2));
        lastStdout = stdout;
      }
      const spawnLog = join(sandbox.root, `spawns-${w.id.replace(/[^a-z0-9_-]/gi, '_')}.jsonl`);
      rmSync(spawnLog, { force: true });
      const traceOpts = {
        ...execOpts,
        env: {
          ...execOpts.env,
          CLEO_SCORECARD_SPAWN_LOG: spawnLog,
          CLEO_SCORECARD_CP_SHIM: cpShimHref,
        },
      };
      const traceArgs = [
        `--max-old-space-size=${heapCapMb}`,
        '--disable-warning=ExperimentalWarning',
        '--import',
        tracerHref,
        cleoEntry,
        ...w.args,
      ];
      const traceRes = w.harnessBound
        ? await runUnderHarness(process.execPath, traceArgs, traceOpts)
        : runCheckedTimed(process.execPath, traceArgs, traceOpts);
      checkOut(traceRes.stdout);
      const { child, commands } = parseSpawnLog(spawnLog);
      const peakRssKb = measurePeakRssKb(process.execPath, [...bareBaseArgs, ...w.args], execOpts);
      const wall = summarize(samples);
      workloads[w.id] = {
        id: w.id,
        mode: w.mode,
        command: w.command,
        iterations: runs,
        wallMs: { p50: wall.p50, p95: wall.p95, samples },
        ...(peakRssKb !== null ? { peakRssKb } : {}),
        spawns: { total: 1 + child, outer: 1, child, commands },
        bytes: Buffer.byteLength(lastStdout, 'utf8'),
        o200kTokens: countO200kTokens(lastStdout),
      };
    }

    // 1b. Native cold workloads (zero daemon, zero Node — ADR-101 Stage 1).
    // Omit CLEO_ROOT/CLEO_PROJECT_ROOT/CLEO_DIR/CLEO_WORKTREE_ROOT so the
    // native front door resolves sandbox.project or agentWorktree natively.
    if (warmClient.mode === 'native') {
      const nativeEnv = {
        ...sandbox.env,
        CLEO_WARM: '0',
        CLEO_WARM_AUTOSTART: '0',
        CLEO_NATIVE: '1',
        CLEO_WARM_DIRECT: join(cli, 'bin'),
      };
      delete nativeEnv.CLEO_ROOT;
      delete nativeEnv.CLEO_PROJECT_ROOT;
      delete nativeEnv.CLEO_DIR;
      delete nativeEnv.CLEO_WORKTREE_ROOT;
      const nativeOpts = {
        cwd: sandbox.project,
        env: nativeEnv,
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      };
      const agentNativeOpts = {
        cwd: agentWorktree,
        env: {
          ...agentBaseEnv,
          CLEO_NATIVE: '1',
          CLEO_WARM_DIRECT: join(cli, 'bin'),
        },
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      };
      const harnessNativeOpts = {
        cwd: sandbox.project,
        env: {
          ...harnessBaseEnv,
          CLEO_NATIVE: '1',
          CLEO_WARM_DIRECT: join(cli, 'bin'),
        },
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      };
      // Prove `native:show-harness` answers natively under `claude.js` without starting Node.
      const fakeNodeDir = join(sandbox.root, 'fake-node-harness');
      if (process.platform !== 'win32') {
        mkdirSync(fakeNodeDir, { recursive: true });
        writeFileSync(
          join(fakeNodeDir, 'node'),
          '#!/bin/sh\necho "UNEXPECTED_NODE_FALLBACK_IN_NATIVE_HARNESS" >&2\nexit 91\n',
          { encoding: 'utf8', mode: 0o755 },
        );
      }
      for (const w of catalog.filter((entry) => entry.mode === 'native')) {
        process.stderr.write(`  [scorecard] ${w.id}: ${w.command}\n`);
        const runOpts = w.agentWorktree
          ? agentNativeOpts
          : w.harnessBound
            ? harnessNativeOpts
            : nativeOpts;
        const checkOut = (stdout) => {
          w.verify(stdout, build.cleoVersion);
          if (w.agentWorktree) verifyAgentSession(stdout, w.id);
          if (w.harnessBound) verifyHarnessSession(stdout, w.id);
        };
        if (w.harnessBound && process.platform !== 'win32') {
          const strictRes = await runUnderHarness(warmClient.path, w.args, {
            ...runOpts,
            env: {
              ...runOpts.env,
              PATH: `${fakeNodeDir}:${runOpts.env.PATH ?? '/usr/bin:/bin'}`,
            },
          });
          checkOut(strictRes.stdout);
        }
        for (let i = 0; i < warmup; i++) {
          const { stdout } = w.harnessBound
            ? await runUnderHarness(warmClient.path, w.args, runOpts)
            : runCheckedTimed(warmClient.path, w.args, runOpts);
          checkOut(stdout);
        }
        const samples = [];
        let lastStdout = '';
        for (let i = 0; i < runs; i++) {
          const { wallMs, stdout } = w.harnessBound
            ? await runUnderHarness(warmClient.path, w.args, runOpts)
            : runCheckedTimed(warmClient.path, w.args, runOpts);
          checkOut(stdout);
          samples.push(roundTo(wallMs, 2));
          lastStdout = stdout;
        }
        const peakRssKb = measurePeakRssKb(warmClient.path, w.args, runOpts);
        const wall = summarize(samples);
        workloads[w.id] = {
          id: w.id,
          mode: w.mode,
          command: w.command,
          iterations: runs,
          wallMs: { p50: wall.p50, p95: wall.p95, samples },
          ...(peakRssKb !== null ? { peakRssKb } : {}),
          spawns: { total: 1, outer: 1, child: 0, commands: {} },
          bytes: Buffer.byteLength(lastStdout, 'utf8'),
          o200kTokens: countO200kTokens(lastStdout),
        };
      }
    }

    // 2. Warm workloads (untraced daemon for wall time + 1 traced daemon pass for child spawns).
    // CLEO_NATIVE=0 ensures warm:show measures the warm daemon path rather than short-circuiting natively.
    const warmEnv = {
      ...sandbox.env,
      CLEO_WARM: '1',
      CLEO_WARM_AUTOSTART: '0',
      CLEO_NATIVE: '0',
      CLEO_WARM_DIRECT: join(cli, 'bin'),
    };
    const warmOpts = {
      cwd: sandbox.project,
      env: warmEnv,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
    };
    const runWarmInvocation = (args) =>
      warmClient.mode === 'native'
        ? runCheckedTimed(warmClient.path, args, warmOpts)
        : runCheckedTimed(process.execPath, [...bareBaseArgs, ...args], warmOpts);

    const warmWorkloads = catalog.filter((entry) => entry.mode === 'warm');
    const warmTimedResults = new Map();
    await withWarmDaemon(
      cli,
      sandbox.project,
      warmEnv,
      build.cleoVersion,
      heapCapMb,
      [],
      async (expectServed) => {
        for (const w of warmWorkloads) {
          process.stderr.write(`  [scorecard] ${w.id}: ${w.command}\n`);
          // Native `cleo-warm --version` is answered offline without contacting the daemon.
          const hitsDaemon = !(warmClient.mode === 'native' && w.args[0] === '--version');
          for (let i = 0; i < warmup; i++) {
            const { stdout } = runWarmInvocation(w.args);
            w.verify(stdout, build.cleoVersion);
          }
          if (hitsDaemon && warmup > 0) await expectServed(warmup);
          const samples = [];
          let lastStdout = '';
          for (let i = 0; i < runs; i++) {
            const { wallMs, stdout } = runWarmInvocation(w.args);
            w.verify(stdout, build.cleoVersion);
            samples.push(roundTo(wallMs, 2));
            lastStdout = stdout;
          }
          if (hitsDaemon) await expectServed(runs);
          warmTimedResults.set(w.id, { samples, lastStdout });
        }
      },
    );

    // Dedicated single-request spawn trace inside a traced warm daemon.
    const warmChildSpawns = new Map();
    const warmSpawnLog = join(sandbox.root, 'spawns-warm-daemon.jsonl');
    await withWarmDaemon(
      cli,
      sandbox.project,
      {
        ...warmEnv,
        CLEO_SCORECARD_SPAWN_LOG: warmSpawnLog,
        CLEO_SCORECARD_CP_SHIM: cpShimHref,
      },
      build.cleoVersion,
      heapCapMb,
      ['--import', tracerHref],
      async (expectServed) => {
        for (const w of warmWorkloads) {
          rmSync(warmSpawnLog, { force: true });
          const hitsDaemon = !(warmClient.mode === 'native' && w.args[0] === '--version');
          const { stdout } = runWarmInvocation(w.args);
          w.verify(stdout, build.cleoVersion);
          if (hitsDaemon) await expectServed(1);
          warmChildSpawns.set(w.id, parseSpawnLog(warmSpawnLog));
        }
      },
    );

    for (const w of warmWorkloads) {
      const { samples, lastStdout } = warmTimedResults.get(w.id);
      const { child, commands } = warmChildSpawns.get(w.id) ?? { child: 0, commands: {} };
      const wall = summarize(samples);
      workloads[w.id] = {
        id: w.id,
        mode: w.mode,
        command: w.command,
        iterations: runs,
        wallMs: { p50: wall.p50, p95: wall.p95, samples },
        spawns: { total: 1 + child, outer: 1, child, commands },
        bytes: Buffer.byteLength(lastStdout, 'utf8'),
        o200kTokens: countO200kTokens(lastStdout),
      };
    }

    // 3. MCP workloads (persistent stdio server for wall time + 1 traced request for spawns).
    for (const w of catalog.filter((entry) => entry.mode === 'mcp')) {
      process.stderr.write(`  [scorecard] ${w.id}: ${w.command}\n`);
      const timed = await withMcpServer(
        cli,
        sandbox.project,
        bareExecOpts.env,
        heapCapMb,
        [],
        async (call) => {
          for (let i = 0; i < warmup; i++) {
            const res = await call('tools/call', { name: w.mcpTool, arguments: w.mcpArgs });
            assert.ok(!res.result?.isError, `MCP warmup error: ${JSON.stringify(res)}`);
            w.verify(res.result.content[0].text, build.cleoVersion);
          }
          const samples = [];
          let lastText = '';
          for (let i = 0; i < runs; i++) {
            const t0 = performance.now();
            const res = await call('tools/call', { name: w.mcpTool, arguments: w.mcpArgs });
            const wallMs = performance.now() - t0;
            assert.ok(!res.result?.isError, `MCP error: ${JSON.stringify(res)}`);
            const text = res.result.content[0].text;
            w.verify(text, build.cleoVersion);
            samples.push(roundTo(wallMs, 2));
            lastText = text;
          }
          return { samples, lastText };
        },
      );

      const mcpSpawnLog = join(sandbox.root, `spawns-${w.id.replace(/[^a-z0-9_-]/gi, '_')}.jsonl`);
      rmSync(mcpSpawnLog, { force: true });
      await withMcpServer(
        cli,
        sandbox.project,
        {
          ...bareExecOpts.env,
          CLEO_SCORECARD_SPAWN_LOG: mcpSpawnLog,
          CLEO_SCORECARD_CP_SHIM: cpShimHref,
        },
        heapCapMb,
        ['--import', tracerHref],
        async (call) => {
          const res = await call('tools/call', { name: w.mcpTool, arguments: w.mcpArgs });
          assert.ok(!res.result?.isError, `MCP trace error: ${JSON.stringify(res)}`);
          w.verify(res.result.content[0].text, build.cleoVersion);
        },
      );
      const { child, commands } = parseSpawnLog(mcpSpawnLog);
      const wall = summarize(timed.samples);
      workloads[w.id] = {
        id: w.id,
        mode: w.mode,
        command: w.command,
        iterations: runs,
        wallMs: { p50: wall.p50, p95: wall.p95, samples: timed.samples },
        spawns: { total: child, outer: 0, child, commands },
        bytes: Buffer.byteLength(timed.lastText, 'utf8'),
        o200kTokens: countO200kTokens(timed.lastText),
      };
    }

    const bareShow = workloads['bare:show'];
    const nativeShow = workloads['native:show'];
    const buildShowComparison = (bare, native) =>
      bare && native
        ? {
            bareP50Ms: bare.wallMs.p50,
            nativeP50Ms: native.wallMs.p50,
            speedupP50: roundTo(bare.wallMs.p50 / Math.max(native.wallMs.p50, 0.01), 2),
            ...(typeof bare.peakRssKb === 'number' &&
            typeof native.peakRssKb === 'number' &&
            native.peakRssKb > 0
              ? {
                  barePeakRssKb: bare.peakRssKb,
                  nativePeakRssKb: native.peakRssKb,
                  rssReductionRatio: roundTo(bare.peakRssKb / native.peakRssKb, 2),
                }
              : {}),
          }
        : undefined;
    const nativeShowComparison = buildShowComparison(bareShow, nativeShow);
    const nativeAgentShowComparison = buildShowComparison(
      workloads['bare:show-agent'],
      workloads['native:show-agent'],
    );
    const nativeHarnessShowComparison = buildShowComparison(
      workloads['bare:show-harness'],
      workloads['native:show-harness'],
    );

    const entries = Object.values(workloads);
    const summary = {
      workloadCount: entries.length,
      nodeFloorMs: summarize(floorSamples),
      totalP50Ms: roundTo(
        entries.reduce((s, w) => s + w.wallMs.p50, 0),
        1,
      ),
      totalP95Ms: roundTo(
        entries.reduce((s, w) => s + w.wallMs.p95, 0),
        1,
      ),
      geometricMeanP50Ms: roundTo(geometricMean(entries.map((w) => w.wallMs.p50)), 2),
      geometricMeanP95Ms: roundTo(geometricMean(entries.map((w) => w.wallMs.p95)), 2),
      totalSpawns: entries.reduce((s, w) => s + w.spawns.total, 0),
      totalBytes: entries.reduce((s, w) => s + w.bytes, 0),
      totalO200kTokens: entries.reduce((s, w) => s + w.o200kTokens, 0),
      ...(nativeShowComparison ? { nativeShowComparison } : {}),
      ...(nativeAgentShowComparison ? { nativeAgentShowComparison } : {}),
      ...(nativeHarnessShowComparison ? { nativeHarnessShowComparison } : {}),
    };

    const scorecard = {
      schemaVersion: SCORECARD_SCHEMA_VERSION,
      workloadSetVersion: WORKLOAD_SET_VERSION,
      timestamp: new Date().toISOString(),
      build,
      runtime: {
        nodeVersion: process.version,
        v8Version: process.versions.v8,
        platform: process.platform,
        arch: process.arch,
        heapCapMb,
      },
      hardware,
      fixture: sandbox.fixture,
      config: {
        runs,
        warmupRuns: warmup,
        memorySafeHeapMb: heapCapMb,
      },
      summary,
      workloads,
    };
    scorecard.citation = formatBaselineCitation(scorecard);
    return scorecard;
  } finally {
    harnessLines.close();
    harnessProc.stdin.end();
    harnessProc.kill();
    if (!opts.keep) sandbox.cleanup();
    else process.stderr.write(`  [scorecard] sandbox kept: ${sandbox.root}\n`);
  }
}

/**
 * Format the single-line baseline citation that later speed claims must cite.
 *
 * @param {object} scorecard
 * @returns {string}
 */
export function formatBaselineCitation(scorecard) {
  const sha = scorecard.build?.gitSha ? scorecard.build.gitSha.slice(0, 9) : 'unknown';
  const fix = scorecard.fixture?.hash ? scorecard.fixture.hash.slice(0, 12) : 'unknown';
  const hw = scorecard.hardware?.fingerprint ?? 'unknown';
  return (
    `scorecard@${scorecard.workloadSetVersion} ` +
    `| cleo ${scorecard.build?.cleoVersion ?? 'unknown'} (${sha}, warm:${scorecard.build?.warmClientMode ?? 'unknown'}) ` +
    `| fixture:${scorecard.fixture?.kind ?? 'unknown'}:${fix} ` +
    `| hw:${hw} ` +
    `| geomean-p50:${scorecard.summary?.geometricMeanP50Ms ?? 0}ms ` +
    `| tokens:${scorecard.summary?.totalO200kTokens ?? 0}`
  );
}

/** Check whether `sha` is an existing commit reachable from `HEAD` in `repoRoot`. */
function isGitCommitReachable(sha, repoRoot = REPO_ROOT) {
  const res = spawnSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  return res.status === 0;
}

/**
 * Validate provenance of a stored `main` baseline scorecard.
 *
 * A committed baseline must come from a clean checkout of `main` at a real,
 * reachable 40-hex commit SHA (never a placeholder, dirty working tree,
 * feature branch, or ephemeral PR merge commit).
 *
 * @param {object} scorecard
 * @param {{
 *   repoRoot?: string,
 *   checkReachable?: boolean,
 *   isShaReachable?: (sha: string) => boolean,
 * }} [opts]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateBaselineProvenance(scorecard, opts = {}) {
  const errors = [];
  if (!scorecard || typeof scorecard !== 'object') {
    return { valid: false, errors: ['baseline must be a valid JSON object'] };
  }
  if (scorecard.placeholder === true) {
    errors.push('baseline is marked as a placeholder; capture a real main run first');
  }
  const build = scorecard.build;
  if (!build || typeof build !== 'object') {
    errors.push('baseline is missing build provenance');
    return { valid: false, errors };
  }
  if (build.gitDirty !== false) {
    errors.push(
      `baseline must come from a clean working tree (build.gitDirty=${String(build.gitDirty)})`,
    );
  }
  if (build.gitBranch !== 'main') {
    errors.push(
      `baseline must come from branch 'main' (build.gitBranch=${String(build.gitBranch ?? 'missing')})`,
    );
  }
  const sha = build.gitSha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) {
    errors.push(
      `baseline must record a full 40-char git SHA (build.gitSha=${String(sha ?? 'missing')})`,
    );
  } else if (opts.checkReachable !== false) {
    const reachable =
      typeof opts.isShaReachable === 'function'
        ? opts.isShaReachable(sha)
        : isGitCommitReachable(sha, opts.repoRoot ?? REPO_ROOT);
    if (!reachable) {
      errors.push(`baseline commit ${sha} is not a reachable git commit in this repository`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Check whether a comparability metadata value is a non-empty string. */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Compare two scorecards, reporting per-workload ratios and the geometric-mean
 * speed ratio. Rejects runs whose schema, workload set, fixture hash, hardware
 * fingerprint, or warm client mode differ or are missing.
 *
 * @param {object} before
 * @param {object} after
 * @returns {{
 *   comparable: boolean,
 *   mismatches: string[],
 *   workloadSetVersion?: string,
 *   fixture?: object,
 *   hardware?: object,
 *   beforeBuild?: object,
 *   afterBuild?: object,
 *   overall?: {
 *     workloadCount: number,
 *     geometricMeanSpeedupP50: number,
 *     geometricMeanSpeedupP95: number,
 *     geometricMeanBytesRatio: number,
 *     geometricMeanTokensRatio: number,
 *     totalSpawnsBefore: number,
 *     totalSpawnsAfter: number,
 *     deltaSpawns: number,
 *     byMode: Record<string, { count: number, geometricMeanSpeedupP50: number, geometricMeanSpeedupP95: number }>,
 *   },
 *   workloads?: Record<string, object>,
 *   citation?: string,
 * }}
 */
export function compareScorecards(before, after) {
  const mismatches = [];
  if (!before || typeof before !== 'object' || !after || typeof after !== 'object') {
    return { comparable: false, mismatches: ['both scorecards must be valid JSON objects'] };
  }
  if (before.placeholder === true || after.placeholder === true) {
    mismatches.push('placeholder scorecard cannot be compared; capture a real main baseline first');
  }
  if (!isNonEmptyString(before.schemaVersion) || !isNonEmptyString(after.schemaVersion)) {
    mismatches.push(
      `schemaVersion missing: before=${before.schemaVersion ?? 'missing'} after=${after.schemaVersion ?? 'missing'}`,
    );
  } else if (before.schemaVersion !== after.schemaVersion) {
    mismatches.push(
      `schemaVersion mismatch: before=${before.schemaVersion} after=${after.schemaVersion}`,
    );
  }
  if (!isNonEmptyString(before.workloadSetVersion) || !isNonEmptyString(after.workloadSetVersion)) {
    mismatches.push(
      `workloadSetVersion missing: before=${before.workloadSetVersion ?? 'missing'} after=${after.workloadSetVersion ?? 'missing'}`,
    );
  } else if (before.workloadSetVersion !== after.workloadSetVersion) {
    mismatches.push(
      `workloadSetVersion mismatch: before=${before.workloadSetVersion} after=${after.workloadSetVersion}`,
    );
  }
  if (!isNonEmptyString(before.fixture?.hash) || !isNonEmptyString(after.fixture?.hash)) {
    mismatches.push(
      `fixture hash missing: before=${before.fixture?.hash ?? 'missing'} (${before.fixture?.kind ?? 'unknown'}) ` +
        `after=${after.fixture?.hash ?? 'missing'} (${after.fixture?.kind ?? 'unknown'})`,
    );
  } else if (before.fixture.hash !== after.fixture.hash) {
    mismatches.push(
      `fixture hash mismatch: before=${before.fixture.hash} (${before.fixture.kind ?? 'unknown'}) ` +
        `after=${after.fixture.hash} (${after.fixture.kind ?? 'unknown'})`,
    );
  }
  if (
    !isNonEmptyString(before.hardware?.fingerprint) ||
    !isNonEmptyString(after.hardware?.fingerprint)
  ) {
    mismatches.push(
      `hardware fingerprint missing: before=${before.hardware?.fingerprint ?? 'missing'} (${before.hardware?.cpuModel ?? 'unknown'}) ` +
        `after=${after.hardware?.fingerprint ?? 'missing'} (${after.hardware?.cpuModel ?? 'unknown'})`,
    );
  } else if (before.hardware.fingerprint !== after.hardware.fingerprint) {
    mismatches.push(
      `hardware mismatch: before=${before.hardware.fingerprint} (${before.hardware.cpuModel ?? 'unknown'}) ` +
        `after=${after.hardware.fingerprint} (${after.hardware.cpuModel ?? 'unknown'})`,
    );
  }
  if (
    !isNonEmptyString(before.build?.warmClientMode) ||
    !isNonEmptyString(after.build?.warmClientMode)
  ) {
    mismatches.push(
      `warmClientMode missing: before=${before.build?.warmClientMode ?? 'missing'} after=${after.build?.warmClientMode ?? 'missing'}`,
    );
  } else if (before.build.warmClientMode !== after.build.warmClientMode) {
    mismatches.push(
      `warmClientMode mismatch: before=${before.build.warmClientMode} after=${after.build.warmClientMode}`,
    );
  }

  const beforeKeys = Object.keys(before.workloads ?? {}).sort();
  const afterKeys = Object.keys(after.workloads ?? {}).sort();
  if (
    beforeKeys.length === 0 ||
    beforeKeys.length !== afterKeys.length ||
    beforeKeys.some((k, idx) => k !== afterKeys[idx])
  ) {
    const missingInAfter = beforeKeys.filter((k) => !afterKeys.includes(k));
    const addedInAfter = afterKeys.filter((k) => !beforeKeys.includes(k));
    mismatches.push(
      `workload set mismatch: missingInAfter=[${missingInAfter.join(',')}] addedInAfter=[${addedInAfter.join(',')}]`,
    );
  } else {
    for (const key of beforeKeys) {
      const bw = before.workloads[key];
      const aw = after.workloads[key];
      if (bw.mode !== aw.mode || bw.command !== aw.command) {
        mismatches.push(
          `workload definition mismatch for ${key}: before=(${bw.mode} ${bw.command}) after=(${aw.mode} ${aw.command})`,
        );
      }
    }
  }

  if (mismatches.length > 0) {
    return { comparable: false, mismatches };
  }

  const ratios = {};
  const p50Ratios = [];
  const p95Ratios = [];
  const byteRatios = [];
  const tokenRatios = [];
  const byModeBuckets = new Map();

  for (const id of Object.keys(before.workloads)) {
    const bw = before.workloads[id];
    const aw = after.workloads[id];
    const bP50 = Math.max(bw.wallMs.p50, 0.01);
    const aP50 = Math.max(aw.wallMs.p50, 0.01);
    const bP95 = Math.max(bw.wallMs.p95, 0.01);
    const aP95 = Math.max(aw.wallMs.p95, 0.01);
    const speedupP50 = bP50 / aP50;
    const speedupP95 = bP95 / aP95;
    const bytesRatio = bw.bytes > 0 && aw.bytes > 0 ? bw.bytes / aw.bytes : 1;
    const tokensRatio =
      bw.o200kTokens > 0 && aw.o200kTokens > 0 ? bw.o200kTokens / aw.o200kTokens : 1;

    p50Ratios.push(speedupP50);
    p95Ratios.push(speedupP95);
    byteRatios.push(bytesRatio);
    tokenRatios.push(tokensRatio);

    if (!byModeBuckets.has(bw.mode)) byModeBuckets.set(bw.mode, { p50: [], p95: [] });
    byModeBuckets.get(bw.mode).p50.push(speedupP50);
    byModeBuckets.get(bw.mode).p95.push(speedupP95);

    ratios[id] = {
      id,
      mode: bw.mode,
      command: bw.command,
      before: {
        p50Ms: bw.wallMs.p50,
        p95Ms: bw.wallMs.p95,
        spawns: bw.spawns.total,
        bytes: bw.bytes,
        o200kTokens: bw.o200kTokens,
      },
      after: {
        p50Ms: aw.wallMs.p50,
        p95Ms: aw.wallMs.p95,
        spawns: aw.spawns.total,
        bytes: aw.bytes,
        o200kTokens: aw.o200kTokens,
      },
      speedupP50: roundTo(speedupP50, 3),
      speedupP95: roundTo(speedupP95, 3),
      deltaP50Pct: roundTo(((aw.wallMs.p50 - bw.wallMs.p50) / bP50) * 100, 1),
      deltaSpawns: aw.spawns.total - bw.spawns.total,
      bytesRatio: roundTo(bytesRatio, 3),
      deltaBytesPct: bw.bytes > 0 ? roundTo(((aw.bytes - bw.bytes) / bw.bytes) * 100, 1) : 0,
      tokensRatio: roundTo(tokensRatio, 3),
      deltaTokensPct:
        bw.o200kTokens > 0
          ? roundTo(((aw.o200kTokens - bw.o200kTokens) / bw.o200kTokens) * 100, 1)
          : 0,
    };
  }

  const byMode = {};
  for (const [mode, bucket] of byModeBuckets.entries()) {
    byMode[mode] = {
      count: bucket.p50.length,
      geometricMeanSpeedupP50: roundTo(geometricMean(bucket.p50), 3),
      geometricMeanSpeedupP95: roundTo(geometricMean(bucket.p95), 3),
    };
  }

  const overall = {
    workloadCount: p50Ratios.length,
    geometricMeanSpeedupP50: roundTo(geometricMean(p50Ratios), 3),
    geometricMeanSpeedupP95: roundTo(geometricMean(p95Ratios), 3),
    geometricMeanBytesRatio: roundTo(geometricMean(byteRatios), 3),
    geometricMeanTokensRatio: roundTo(geometricMean(tokenRatios), 3),
    totalSpawnsBefore: Object.values(before.workloads).reduce((s, w) => s + w.spawns.total, 0),
    totalSpawnsAfter: Object.values(after.workloads).reduce((s, w) => s + w.spawns.total, 0),
    deltaSpawns:
      Object.values(after.workloads).reduce((s, w) => s + w.spawns.total, 0) -
      Object.values(before.workloads).reduce((s, w) => s + w.spawns.total, 0),
    byMode,
  };

  const bSha = before.build?.gitSha ? before.build.gitSha.slice(0, 9) : 'unknown';
  const aSha = after.build?.gitSha ? after.build.gitSha.slice(0, 9) : 'unknown';
  const citation =
    `scorecard@${before.workloadSetVersion} ` +
    `| fixture:${before.fixture.kind ?? 'unknown'}:${before.fixture.hash.slice(0, 12)} ` +
    `| hw:${before.hardware.fingerprint} ` +
    `| ${before.build?.cleoVersion ?? 'unknown'}@${bSha} -> ${after.build?.cleoVersion ?? 'unknown'}@${aSha} ` +
    `| geomean-p50:${overall.geometricMeanSpeedupP50}x ` +
    `| tokens:${overall.geometricMeanTokensRatio}x`;

  return {
    comparable: true,
    mismatches: [],
    workloadSetVersion: before.workloadSetVersion,
    fixture: {
      kind: before.fixture.kind,
      specVersion: before.fixture.specVersion,
      hash: before.fixture.hash,
    },
    hardware: before.hardware,
    beforeBuild: { ...before.build, timestamp: before.timestamp },
    afterBuild: { ...after.build, timestamp: after.timestamp },
    overall,
    workloads: ratios,
    citation,
  };
}

/**
 * Render a single scorecard as Markdown (for PR/workflow step summaries).
 * Every table header names workload version, fixture hash, build and hardware.
 *
 * @param {object} scorecard
 * @returns {string}
 */
export function formatScorecardMarkdown(scorecard) {
  const lines = [
    `## CLEO Performance Scorecard (workload v${scorecard.workloadSetVersion})`,
    '',
    `- **Build**: \`@cleocode/cleo@${scorecard.build.cleoVersion}\` · git \`${scorecard.build.gitSha ?? 'unknown'}\` · warm client \`${scorecard.build.warmClientMode}\``,
    `- **Fixture**: \`${scorecard.fixture.kind}\` (spec \`${scorecard.fixture.specVersion}\`) · hash \`${scorecard.fixture.hash}\``,
    `- **Hardware**: \`${scorecard.hardware.fingerprint}\` (${scorecard.hardware.cpuModel}, ${scorecard.hardware.cpuCores} cores, ${scorecard.hardware.totalMemoryGb} GB, runner \`${scorecard.hardware.runner}\`)`,
    `- **Runtime**: Node \`${scorecard.runtime.nodeVersion}\` · heap cap \`${scorecard.runtime.heapCapMb} MB\` · ${scorecard.config.runs} runs (+${scorecard.config.warmupRuns} warmup) · node floor p50 \`${scorecard.summary.nodeFloorMs.p50} ms\``,
    `- **Citation**: \`${scorecard.citation}\``,
    '',
    '| Workload | Mode | p50 (ms) | p95 (ms) | Peak RSS (MiB) | Spawns | Bytes | o200k Tokens |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const w of Object.values(scorecard.workloads)) {
    const rssCell = typeof w.peakRssKb === 'number' ? (w.peakRssKb / 1024).toFixed(1) : '—';
    lines.push(
      `| \`${w.id}\` | ${w.mode} | ${w.wallMs.p50.toFixed(1)} | ${w.wallMs.p95.toFixed(1)} | ${rssCell} | ${w.spawns.total} | ${w.bytes} | ${w.o200kTokens} |`,
    );
  }
  lines.push(
    `| **Summary (geomean ms / totals)** | all (${scorecard.summary.workloadCount}) | **${scorecard.summary.geometricMeanP50Ms.toFixed(2)}** | **${(scorecard.summary.geometricMeanP95Ms ?? scorecard.summary.totalP95Ms).toFixed(2)}** | — | **${scorecard.summary.totalSpawns}** | **${scorecard.summary.totalBytes}** | **${scorecard.summary.totalO200kTokens}** |`,
    '',
  );
  if (scorecard.summary.nativeShowComparison) {
    const nsc = scorecard.summary.nativeShowComparison;
    const rssPart =
      typeof nsc.rssReductionRatio === 'number'
        ? `, peak RSS **${(nsc.nativePeakRssKb / 1024).toFixed(1)} MiB** vs **${(nsc.barePeakRssKb / 1024).toFixed(1)} MiB** (**${nsc.rssReductionRatio.toFixed(1)}x** less)`
        : '';
    lines.push(
      `- **Cold native \`cleo show\` vs Node**: **${nsc.nativeP50Ms.toFixed(1)} ms** vs **${nsc.bareP50Ms.toFixed(1)} ms** (**${nsc.speedupP50.toFixed(1)}x** faster at p50${rssPart})`,
      '',
    );
  }
  if (scorecard.summary.nativeAgentShowComparison) {
    const nasc = scorecard.summary.nativeAgentShowComparison;
    const rssPart =
      typeof nasc.rssReductionRatio === 'number'
        ? `, peak RSS **${(nasc.nativePeakRssKb / 1024).toFixed(1)} MiB** vs **${(nasc.barePeakRssKb / 1024).toFixed(1)} MiB** (**${nasc.rssReductionRatio.toFixed(1)}x** less)`
        : '';
    lines.push(
      `- **Cold native \`cleo show\` (agent: linked worktree + terminal-bound) vs Node**: **${nasc.nativeP50Ms.toFixed(1)} ms** vs **${nasc.bareP50Ms.toFixed(1)} ms** (**${nasc.speedupP50.toFixed(1)}x** faster at p50${rssPart})`,
      '',
    );
  }
  if (scorecard.summary.nativeHarnessShowComparison) {
    const nhsc = scorecard.summary.nativeHarnessShowComparison;
    const rssPart =
      typeof nhsc.rssReductionRatio === 'number'
        ? `, peak RSS **${(nhsc.nativePeakRssKb / 1024).toFixed(1)} MiB** vs **${(nhsc.barePeakRssKb / 1024).toFixed(1)} MiB** (**${nhsc.rssReductionRatio.toFixed(1)}x** less)`
        : '';
    lines.push(
      `- **Cold native \`cleo show\` (agent: live \`harness:\` process binding) vs Node**: **${nhsc.nativeP50Ms.toFixed(1)} ms** vs **${nhsc.bareP50Ms.toFixed(1)} ms** (**${nhsc.speedupP50.toFixed(1)}x** faster at p50${rssPart})`,
      '',
    );
  }
  return lines.join('\n');
}

/**
 * Render a scorecard comparison as Markdown.
 *
 * @param {ReturnType<typeof compareScorecards>} cmp
 * @returns {string}
 */
export function formatComparisonMarkdown(cmp) {
  if (!cmp.comparable) {
    return [
      '## CLEO Performance Scorecard Comparison — REJECTED',
      '',
      ...cmp.mismatches.map((m) => `- ${m}`),
      '',
    ].join('\n');
  }
  const lines = [
    `## CLEO Performance Scorecard Comparison (workload v${cmp.workloadSetVersion})`,
    '',
    `- **Before**: \`@cleocode/cleo@${cmp.beforeBuild.cleoVersion}\` · git \`${cmp.beforeBuild.gitSha ?? 'unknown'}\``,
    `- **After**: \`@cleocode/cleo@${cmp.afterBuild.cleoVersion}\` · git \`${cmp.afterBuild.gitSha ?? 'unknown'}\``,
    `- **Fixture**: \`${cmp.fixture.kind}\` · hash \`${cmp.fixture.hash}\``,
    `- **Hardware**: \`${cmp.hardware.fingerprint}\` (${cmp.hardware.cpuModel}, ${cmp.hardware.cpuCores} cores, ${cmp.hardware.totalMemoryGb} GB)`,
    `- **Geometric-mean speed ratio (p50)**: **${cmp.overall.geometricMeanSpeedupP50.toFixed(3)}x** (p95: **${cmp.overall.geometricMeanSpeedupP95.toFixed(3)}x**, tokens: **${cmp.overall.geometricMeanTokensRatio.toFixed(3)}x**, spawns delta: **${cmp.overall.deltaSpawns >= 0 ? '+' : ''}${cmp.overall.deltaSpawns}**)`,
    `- **Citation**: \`${cmp.citation}\``,
    '',
    '| Workload | Before p50 (ms) | After p50 (ms) | Speed ratio (p50) | Spawns | Before tokens | After tokens | Token ratio |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const w of Object.values(cmp.workloads)) {
    lines.push(
      `| \`${w.id}\` | ${w.before.p50Ms.toFixed(1)} | ${w.after.p50Ms.toFixed(1)} | **${w.speedupP50.toFixed(2)}x** | ${w.before.spawns}→${w.after.spawns} | ${w.before.o200kTokens} | ${w.after.o200kTokens} | ${w.tokensRatio.toFixed(2)}x |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const subcommand = rawArgs[0] === 'compare' || rawArgs[0] === 'run' ? rawArgs[0] : 'run';
  const rest = rawArgs[0] === 'compare' || rawArgs[0] === 'run' ? rawArgs.slice(1) : rawArgs;

  if (subcommand === 'compare') {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        baseline: { type: 'boolean', default: false },
        out: { type: 'string' },
        markdown: { type: 'string' },
      },
    });
    const resolvedDefaultBaseline =
      process.env.CLEO_SCORECARD_BASELINE_PATH || DEFAULT_BASELINE_PATH;
    const beforePath = values.baseline ? resolvedDefaultBaseline : positionals[0];
    const afterPath = values.baseline ? positionals[0] : positionals[1];
    if (!beforePath || !afterPath) {
      process.stderr.write(
        'usage: node scripts/bench/scorecard.mjs compare [--baseline] <before.json> <after.json> [--out file] [--markdown file]\n',
      );
      process.exit(2);
    }
    const emitComparison = (cmp) => {
      const md = formatComparisonMarkdown(cmp);
      if (values.markdown) writeFileSync(resolve(values.markdown), md, 'utf8');
      const json = `${JSON.stringify(cmp, null, 2)}\n`;
      if (values.out) writeFileSync(resolve(values.out), json, 'utf8');
      else process.stdout.write(json);
      process.stderr.write(md);
    };
    if (values.baseline && !existsSync(resolve(beforePath))) {
      emitComparison({
        comparable: false,
        mismatches: [
          `No stored main baseline found at ${beforePath}. Run \`gh workflow run perf-scorecard.yml --ref main\` after merge, download the \`perf-scorecard-main\` artifact, and land \`scorecard.json\` as \`scripts/bench/scorecard-baseline.json\` in a follow-up PR (\`Closes: T15341 AC4\`).`,
        ],
      });
      process.exit(2);
    }
    const before = JSON.parse(readFileSync(resolve(beforePath), 'utf8'));
    const after = JSON.parse(readFileSync(resolve(afterPath), 'utf8'));
    if (values.baseline) {
      const prov = validateBaselineProvenance(before, { checkReachable: false });
      if (!prov.valid) {
        emitComparison({ comparable: false, mismatches: prov.errors });
        process.exit(2);
      }
    }
    const cmp = compareScorecards(before, after);
    emitComparison(cmp);
    if (!cmp.comparable) {
      process.exit(2);
    }
    return;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      cli: { type: 'string' },
      runs: { type: 'string', default: String(DEFAULT_RUNS) },
      warmup: { type: 'string', default: String(DEFAULT_WARMUP) },
      'heap-mb': { type: 'string', default: String(MEMORY_SAFE_HEAP_MB) },
      snapshot: { type: 'string' },
      blobs: { type: 'string' },
      'warm-client': { type: 'string' },
      out: { type: 'string' },
      markdown: { type: 'string' },
      'write-baseline': { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
    },
  });

  const scorecard = await runScorecard({
    cli: values.cli,
    runs: Number.parseInt(values.runs, 10),
    warmup: Number.parseInt(values.warmup, 10),
    heapCapMb: Number.parseInt(values['heap-mb'], 10),
    snapshot: values.snapshot ? resolve(values.snapshot) : undefined,
    blobs: values.blobs ? resolve(values.blobs) : undefined,
    warmClient: values['warm-client'],
    keep: values.keep,
  });

  const json = `${JSON.stringify(scorecard, null, 2)}\n`;
  const md = formatScorecardMarkdown(scorecard);

  if (values['write-baseline']) {
    writeFileSync(DEFAULT_BASELINE_PATH, json, 'utf8');
    process.stderr.write(`  [scorecard] baseline written: ${basename(DEFAULT_BASELINE_PATH)}\n`);
  }
  if (values.out) writeFileSync(resolve(values.out), json, 'utf8');
  else process.stdout.write(json);
  if (values.markdown) writeFileSync(resolve(values.markdown), md, 'utf8');
  process.stderr.write(`\n${md}`);
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(
      `scorecard fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  });
}
