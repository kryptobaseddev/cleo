#!/usr/bin/env node
/**
 * release-canary-soak.mjs — install a published version into a sandbox and check its health (T13144).
 *
 * ## Where it sits
 *
 * A stable release publishes a release candidate `<version>-rc.<n>` to the
 * `candidate` dist-tag first, and `<version>` reaches `latest` only once that
 * candidate passes this gate (release.yml Publish, T13181). The registry checks
 * (execute-payload.mjs, release-installability-watch.mjs) prove that each
 * package RESOLVES (metadata, tarball, dist-tag) and say plainly that the
 * installed contents remain unverified. This script covers the installed
 * contents: it installs `@cleocode/cleo@<version>` the way users do
 * (`npm install --global`) into a throwaway prefix, then runs the installed
 * binary against throwaway stores.
 *
 * release.yml's Publish job runs it against the release candidate installed
 * from npm, so a candidate that installs but cannot start, or that pulls a
 * mixed set of @cleocode versions, never becomes `latest`. Run it locally too:
 *
 *   node scripts/release-canary-soak.mjs                      # the current canary
 *   node scripts/release-canary-soak.mjs --version 2026.10.5
 *
 * ## Isolation
 *
 * Everything lives under one mkdtemp directory: the npm prefix and cache, HOME,
 * CLEO_HOME, the provider homes and the project (lib/sandbox-env.mjs). Nothing
 * from the caller's environment reaches the installed CLI except PATH. The
 * directory is removed afterwards unless `--keep` is passed. POSIX only: the
 * global-install layout (`<prefix>/bin`, `<prefix>/lib/node_modules`) differs
 * on Windows.
 *
 * ## Registry propagation
 *
 * `npm install` resolves `@cleocode/<pkg>@<version>` through the abbreviated
 * packument, a document execute-payload.mjs does not read and that reaches
 * npm's CDN on its own schedule. On v2026.10.5 the install got ETARGET for
 * `@cleocode/core` 16 seconds after the verifier saw all 18 packages
 * installable (T13328). So an install that fails with ETARGET or E404 is
 * `pending`, not failed: it is retried with backoff through the verifier's
 * convergence loop (`converge`) for INSTALL_CONVERGE_MS, with `--prefer-online`
 * so npm re-reads the registry instead of its cached answer. Any other install
 * failure ends the soak at once, and a package still missing when the window
 * closes fails it: a version that never appears is a publish defect.
 *
 * Exit codes: 0 every check passed; 1 a check failed; 2 bad arguments, or the
 * version could not be resolved.
 *
 * @task T13144
 * @epic T13139
 */

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { converge, FETCH_TIMEOUT_MS, REGISTRY } from './execute-payload.mjs';
import { isMain } from './lib/is-main.mjs';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

/** A CalVer version, stable or prerelease. Anything else never reaches npm. */
export const VERSION_PATTERN = /^\d{4}\.\d{1,2}\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** Budget for the global install: about 300 packages, some with install scripts. */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

/** Window in which an install refused with ETARGET or E404 is retried (T13328). */
export const INSTALL_CONVERGE_MS = 10 * 60_000;

/** First wait between install attempts; doubled after each, up to INSTALL_RETRY_MAX_MS. */
export const INSTALL_RETRY_FIRST_MS = 15_000;

/** Longest wait between install attempts. */
export const INSTALL_RETRY_MAX_MS = 120_000;

/**
 * npm's answer when a version is not (yet) visible to the resolver: `ETARGET`
 * (no matching version in the packument) or `E404` (no packument or tarball).
 */
const PROPAGATION_ERROR = /\bnpm (?:error|ERR!) code (?:ETARGET|E404)\b/;

/**
 * Whether a finished install failed only because the registry has not caught
 * up yet (T13328).
 *
 * @param {RunResult} result
 * @returns {boolean}
 */
export function isPropagationPending(result) {
  return (
    !result.error &&
    result.status !== 0 &&
    PROPAGATION_ERROR.test(`${result.stderr}\n${result.stdout}`)
  );
}

/** Budget for each installed-CLI command. */
export const CLI_TIMEOUT_MS = 120_000;

const SETTLE_MS = 30_000;

/** @param {string} root - Detached children can still change the WAL after a command exits. */
function waitForWriters(root) {
  if (!waitForSandboxProcesses(root, { timeoutMs: SETTLE_MS, requirePs: true })) {
    throw new Error('Could not confirm the sandbox is idle');
  }
}

/** Title of the epic the soak writes and reads back. */
export const SOAK_EPIC_TITLE = 'Canary soak epic';

const SOAK_ACCEPTANCE = 'installs|starts|writes|reads|finds';

/**
 * @typedef {object} RunResult
 * @property {number | null} status - Exit code, null when killed.
 * @property {string | null} signal - Terminating signal, if any.
 * @property {string} stdout
 * @property {string} stderr
 * @property {Error} [error] - Spawn failure or timeout.
 */

/**
 * @typedef {object} SoakContext
 * @property {string} version - The version under test.
 * @property {string} root - The sandbox root.
 * @property {string} prefix - The npm global prefix inside the sandbox.
 * @property {string} bin - The installed `cleo` executable.
 * @property {string} installDir - The installed `@cleocode/cleo` package directory.
 * @property {string} project - The sandbox project directory.
 * @property {NodeJS.ProcessEnv} env - The child environment.
 * @property {string} [sagaId] - Set by the `saga-create` check.
 * @property {string} [epicId] - Set by the `epic-create` check.
 */

/**
 * @typedef {object} SoakCheck
 * @property {string} name
 * @property {(ctx: SoakContext) => [string, string[], number?]} [command] - File, arguments
 *   and optional timeout. A check without a command only inspects the sandbox.
 * @property {(result: RunResult | null, ctx: SoakContext) => string} verify - Returns a
 *   one-line detail, throws when the check fails.
 * @property {readonly number[]} [okExits] - Non-zero exits that are an answer; `verify`
 *   judges them.
 * @property {(result: RunResult) => boolean} [pending] - True when a failed run is
 *   registry propagation, retried through `converge` within the soak's window.
 */

/**
 * Run one command without a shell, bounded by a timeout.
 *
 * @param {string} file - Executable.
 * @param {string[]} args - Literal argument vector.
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number }} options
 * @returns {RunResult}
 */
export function runCommand(file, args, { cwd, env, timeoutMs }) {
  const r = spawnSync(file, args, {
    cwd,
    env,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: r.status,
    signal: r.signal,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    ...(r.error ? { error: r.error } : {}),
  };
}

/**
 * Parse the single LAFS envelope a cleo command prints on stdout.
 *
 * @param {string} stdout
 * @returns {{ success?: boolean, data?: Record<string, unknown>, error?: { message?: string } }}
 */
function envelope(stdout) {
  try {
    return JSON.parse(stdout.trim());
  } catch {
    throw new Error(`stdout is not one JSON envelope: ${stdout.trim().slice(0, 300)}`);
  }
}

/**
 * Require a successful envelope.
 *
 * @param {RunResult | null} result
 * @returns {Record<string, unknown>} The envelope's `data`.
 */
function successData(result) {
  const env = envelope(result?.stdout ?? '');
  if (env.success !== true)
    throw new Error(`envelope reports failure: ${env.error?.message ?? 'no message'}`);
  return env.data ?? {};
}

/**
 * Require a task ID printed by `--output id`.
 *
 * @param {RunResult | null} result
 * @returns {string}
 */
function taskId(result) {
  const id = (result?.stdout ?? '').trim();
  if (!/^T\d+$/.test(id)) throw new Error(`expected a task ID, got: ${id.slice(0, 300)}`);
  return id;
}

/**
 * List every @cleocode package installed under a package directory, its own
 * manifest included, walking the whole `node_modules` tree beneath it.
 *
 * @param {string} packageDir - An installed package directory.
 * @returns {Array<{ name: string, version: string, path: string }>} Sorted by name, then path.
 */
export function installedCleocodePackages(packageDir) {
  /** @type {Array<{ name: string, version: string, path: string }>} */
  const found = [];
  const entries = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter(
        (e) => e.isDirectory() && !e.name.startsWith('.'),
      );
    } catch {
      return [];
    }
  };
  const stack = [packageDir];
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop());
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (typeof manifest.name === 'string' && manifest.name.startsWith('@cleocode/'))
        found.push({ name: manifest.name, version: String(manifest.version), path: dir });
    }
    const modules = join(dir, 'node_modules');
    for (const entry of entries(modules)) {
      if (entry.name.startsWith('@')) {
        for (const scoped of entries(join(modules, entry.name)))
          stack.push(join(modules, entry.name, scoped.name));
      } else {
        stack.push(join(modules, entry.name));
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/**
 * The health checks, in order. Each later check depends on the earlier ones.
 *
 * @type {readonly SoakCheck[]}
 */
export const SOAK_CHECKS = Object.freeze([
  {
    name: 'install',
    command: (ctx) => [
      'npm',
      [
        'install',
        '--global',
        '--prefix',
        ctx.prefix,
        '--no-audit',
        '--no-fund',
        '--prefer-online',
        '--loglevel',
        'error',
        `@cleocode/cleo@${ctx.version}`,
      ],
      INSTALL_TIMEOUT_MS,
    ],
    pending: isPropagationPending,
    verify: (_result, ctx) => {
      if (!existsSync(ctx.bin)) throw new Error(`npm exited 0 but ${ctx.bin} does not exist`);
      return `@cleocode/cleo@${ctx.version} installed globally into the sandbox prefix`;
    },
  },
  {
    // Every @cleocode package pins its @cleocode dependencies to its own exact
    // version. A mixed tree means a pin is wrong, and moving `latest` would
    // then hand users a combination nobody tested.
    name: 'coherent-versions',
    verify: (_result, ctx) => {
      const found = installedCleocodePackages(ctx.installDir);
      const wrong = found.filter((p) => p.version !== ctx.version);
      if (wrong.length > 0)
        throw new Error(
          `installed @cleocode packages at another version: ${wrong.map((p) => `${p.name}@${p.version}`).join(', ')}`,
        );
      if (found.length < 2)
        throw new Error('found only @cleocode/cleo itself; its @cleocode dependencies are missing');
      return `${found.length} installed @cleocode packages, all at ${ctx.version}`;
    },
  },
  {
    name: 'version',
    command: (ctx) => [ctx.bin, ['--version']],
    verify: (result, ctx) => {
      const data = successData(result);
      if (data.version !== ctx.version)
        throw new Error(`cleo --version reports ${String(data.version)}, not ${ctx.version}`);
      return `cleo --version reports ${ctx.version}`;
    },
  },
  {
    name: 'git-init',
    command: (ctx) => ['git', ['init', '--quiet', ctx.project]],
    verify: () => 'sandbox project is a git repository',
  },
  {
    name: 'init',
    command: (ctx) => [ctx.bin, ['init']],
    verify: (result) => {
      const data = successData(result);
      if (data.initialized !== true) throw new Error('cleo init did not report initialized');
      return 'cleo init initialized the sandbox project';
    },
  },
  {
    name: 'session-start',
    command: (ctx) => [ctx.bin, ['session', 'start', '--scope', 'global', '--name', 'Canary soak']],
    verify: (result, ctx) => {
      const data = successData(result);
      // A node host identifies no agent: each later call names its session (T15876).
      ctx.env.CLEO_SESSION_ID = String(data.id);
      return `session ${String(data.id)} started`;
    },
  },
  {
    name: 'saga-create',
    command: (ctx) => [
      ctx.bin,
      [
        'saga',
        'create',
        '--title',
        'Canary soak',
        '--description',
        'Installed canary health check',
        '--acceptance',
        SOAK_ACCEPTANCE,
        '--output',
        'id',
      ],
    ],
    verify: (result, ctx) => {
      ctx.sagaId = taskId(result);
      return `saga ${ctx.sagaId} created`;
    },
  },
  {
    name: 'epic-create',
    command: (ctx) => [
      ctx.bin,
      [
        'add',
        '--type',
        'epic',
        '--parent',
        String(ctx.sagaId),
        '--title',
        SOAK_EPIC_TITLE,
        '--description',
        'Installed CLI write and readback',
        '--acceptance',
        SOAK_ACCEPTANCE,
        '--output',
        'id',
      ],
    ],
    verify: (result, ctx) => {
      ctx.epicId = taskId(result);
      return `epic ${ctx.epicId} created under ${ctx.sagaId}`;
    },
  },
  {
    name: 'show',
    command: (ctx) => [ctx.bin, ['show', String(ctx.epicId), '--field', '/data/task/title']],
    verify: (result, ctx) => {
      const title = (result?.stdout ?? '').trim();
      if (title !== SOAK_EPIC_TITLE)
        throw new Error(`cleo show read back "${title.slice(0, 200)}"`);
      return `cleo show read ${ctx.epicId} back`;
    },
  },
  {
    name: 'find',
    command: (ctx) => [ctx.bin, ['find', SOAK_EPIC_TITLE, '--output', 'id']],
    verify: (result, ctx) => {
      const ids = (result?.stdout ?? '').split('\n').map((line) => line.trim());
      if (!ids.includes(String(ctx.epicId)))
        throw new Error(`cleo find did not return ${ctx.epicId}: ${ids.join(' ').slice(0, 200)}`);
      return `cleo find returned ${ctx.epicId}`;
    },
  },
  {
    name: 'doctor',
    command: (ctx) => [ctx.bin, ['doctor']],
    // 2 is doctor's verdict "overall: error" (T16481); the names below say why.
    okExits: [2],
    verify: (result) => {
      const data = successData(result);
      const checks = Array.isArray(data.checks) ? data.checks : [];
      const failed = checks.filter((c) => c?.status === 'fail').map((c) => c.name);
      if (failed.length > 0) throw new Error(`cleo doctor failed: ${failed.join(', ')}`);
      if (result?.status !== 0)
        throw new Error(`exited ${result?.status}, but the report names no failing check`);
      const warned = checks.filter((c) => c?.status === 'warn').map((c) => c.name);
      return `cleo doctor: ${checks.length} checks, none failed${warned.length ? ` (warnings: ${warned.join(', ')})` : ''}`;
    },
  },
  {
    name: 'project-hooks',
    command: (ctx) => [
      process.execPath,
      [
        fileURLToPath(new URL('./release-hooks-soak.mjs', import.meta.url)),
        ctx.bin,
        ctx.project,
        ctx.installDir,
      ],
      120000,
    ],
    verify: (result) => {
      // A stable candidate proves hooks-v1 is inert (T13557); a canary runs every scenario.
      if (
        !result?.stdout.includes('executable drift verified') &&
        !result?.stdout.includes('runtime inert verified')
      )
        throw new Error('Installed project hook fixture did not cover every required scenario');
      return result.stdout.trim();
    },
  },
]);

/**
 * The longest the soak can run (T14646): every command check at its own
 * timeout, and the install retried through `converge`, which starts no attempt
 * after INSTALL_CONVERGE_MS but cannot interrupt the synchronous one in flight,
 * so the install adds one more full INSTALL_TIMEOUT_MS. release.yml's Publish
 * job budget is checked against this number (release-rc-gate.test.mjs).
 *
 * @param {readonly SoakCheck[]} [checks]
 * @returns {number} Milliseconds.
 */
export function soakWorstCaseMs(checks = SOAK_CHECKS) {
  const ctx = /** @type {SoakContext} */ ({ version: '', root: '', prefix: '', bin: '' });
  let total = SETTLE_MS; // Before cleanup.
  for (const check of checks) {
    if (check.name === 'doctor') total += SETTLE_MS;
    if (!check.command) continue;
    const timeoutMs = check.command(ctx)[2] ?? CLI_TIMEOUT_MS;
    total += check.pending ? INSTALL_CONVERGE_MS + timeoutMs : timeoutMs;
  }
  return total;
}

/**
 * Describe a command that did not exit 0.
 *
 * @param {RunResult} result
 * @returns {string | null} Null when the command exited 0.
 */
function exitProblem(result) {
  if (result.error) return `could not run: ${result.error.message}`;
  if (result.status === 0) return null;
  const tail = (s) => s.trim().slice(-500);
  return `exited ${result.status ?? `by ${result.signal}`}; stdout: ${tail(result.stdout)}; stderr: ${tail(result.stderr)}`;
}

/**
 * Install `version` into a sandbox under `root` and run every check, stopping at
 * the first failure.
 *
 * @param {object} opts
 * @param {string} opts.version - Version to install.
 * @param {string} opts.root - Owned, empty sandbox directory.
 * @param {typeof runCommand} [opts.run] - Injected for tests.
 * @param {readonly SoakCheck[]} [opts.checks] - Injected for tests.
 * @param {(line: string) => void} [opts.log] - Progress sink.
 * @param {object} [opts.retry] - Propagation retry window for checks with `pending`.
 * @param {number} [opts.retry.timeoutMs] @defaultValue INSTALL_CONVERGE_MS
 * @param {number} [opts.retry.intervalMs] @defaultValue INSTALL_RETRY_FIRST_MS
 * @param {number} [opts.retry.maxIntervalMs] @defaultValue INSTALL_RETRY_MAX_MS
 * @param {(ms: number) => Promise<unknown>} [opts.retry.sleepImpl] - Injected for tests.
 * @param {() => number} [opts.retry.now] - Clock, injected for tests.
 * @returns {Promise<{ version: string, ok: boolean, checks: Array<{ name: string, ok: boolean, skipped?: true, detail: string, durationMs: number, attempts?: number }> }>}
 */
export async function soak({
  version,
  root,
  run = runCommand,
  checks = SOAK_CHECKS,
  log = () => {},
  retry = {},
}) {
  const env = sandboxEnvironment(root);
  const prefix = join(root, 'prefix');
  mkdirSync(prefix, { recursive: true });
  /** @type {SoakContext} */
  const ctx = {
    version,
    root,
    prefix,
    bin: join(prefix, 'bin', 'cleo'),
    installDir: join(prefix, 'lib', 'node_modules', '@cleocode', 'cleo'),
    project: /** @type {string} */ (env.CLEO_ROOT),
    env: { ...env, PATH: `${join(prefix, 'bin')}${delimiter}${env.PATH ?? ''}` },
  };
  const results = [];
  let failed = false;
  for (const check of checks) {
    if (failed) {
      results.push({
        name: check.name,
        ok: false,
        skipped: /** @type {const} */ (true),
        detail: 'skipped: an earlier check failed',
        durationMs: 0,
      });
      continue;
    }
    const started = Date.now();
    let attempts = 1;
    try {
      let result = null;
      let retried = '';
      if (check.name === 'doctor') waitForWriters(root);
      if (check.command) {
        const [file, args, timeoutMs = CLI_TIMEOUT_MS] = check.command(ctx);
        const once = () => run(file, args, { cwd: ctx.project, env: ctx.env, timeoutMs });
        const { pending } = check;
        if (pending) {
          const outcome = await converge(
            async () => {
              const r = once();
              return { settled: !pending(r), value: r };
            },
            {
              timeoutMs: retry.timeoutMs ?? INSTALL_CONVERGE_MS,
              intervalMs: retry.intervalMs ?? INSTALL_RETRY_FIRST_MS,
              backoff: 2,
              maxIntervalMs: retry.maxIntervalMs ?? INSTALL_RETRY_MAX_MS,
              ...(retry.sleepImpl ? { sleepImpl: retry.sleepImpl } : {}),
              ...(retry.now ? { now: retry.now } : {}),
              onWait: ({ attempts: n, waitMs }) =>
                log(
                  `wait ${check.name}: attempt ${n} hit registry propagation (ETARGET/E404); retrying in ${Math.round(waitMs / 1000)}s`,
                ),
            },
          );
          result = outcome.value;
          attempts = outcome.attempts;
          const secs = Math.round(outcome.elapsedMs / 1000);
          if (outcome.timedOut)
            retried = `; still unresolved after ${attempts} attempts over ${secs}s: the version never reached npm's resolver, a publish defect`;
          else if (attempts > 1)
            retried = ` (after ${attempts} attempts over ${secs}s of registry propagation)`;
        } else {
          result = once();
        }
        const problem = check.okExits?.includes(result.status) ? null : exitProblem(result);
        if (problem) throw new Error(`${problem}${retried}`);
      }
      const detail = `${check.verify(result, ctx)}${retried}`;
      results.push({
        name: check.name,
        ok: true,
        detail,
        durationMs: Date.now() - started,
        ...(attempts > 1 ? { attempts } : {}),
      });
      log(`ok   ${check.name}: ${detail}`);
    } catch (error) {
      failed = true;
      const detail = error instanceof Error ? error.message : String(error);
      results.push({
        name: check.name,
        ok: false,
        detail,
        durationMs: Date.now() - started,
        ...(attempts > 1 ? { attempts } : {}),
      });
      log(`FAIL ${check.name}: ${detail}`);
    }
  }
  return { version, ok: !failed, checks: results };
}

/**
 * Parse command-line arguments.
 *
 * @param {string[]} argv
 * @returns {{ version?: string, tag: string, keep: boolean, out?: string, error?: string }}
 */
export function parseArgs(argv) {
  /** @type {{ version?: string, tag: string, keep: boolean, out?: string, error?: string }} */
  const args = { tag: 'canary', keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version') args.version = String(argv[++i] ?? '').replace(/^v/, '');
    else if (a === '--tag') args.tag = String(argv[++i] ?? '');
    else if (a === '--out') args.out = String(argv[++i] ?? '');
    else if (a === '--keep') args.keep = true;
    else return { ...args, error: `unknown argument: ${a}` };
  }
  if (args.version !== undefined && !VERSION_PATTERN.test(args.version))
    return { ...args, error: `not a CalVer version: ${args.version}` };
  if (!/^[a-z][a-z0-9-]*$/.test(args.tag)) return { ...args, error: `not a dist-tag: ${args.tag}` };
  return args;
}

/**
 * Resolve a dist-tag of @cleocode/cleo to a version.
 *
 * @param {string} tag
 * @param {typeof fetch} [fetchImpl] - Injected for tests.
 * @returns {Promise<string>}
 */
export async function resolveTag(tag, fetchImpl = fetch) {
  const res = await fetchImpl(`${REGISTRY}/-/package/@cleocode%2fcleo/dist-tags`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`dist-tags HTTP ${res.status}`);
  const tags = await res.json();
  const version = tags?.[tag];
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version))
    throw new Error(`dist-tag "${tag}" of @cleocode/cleo is ${String(version ?? '(absent)')}`);
  return version;
}

/**
 * Render the report as a Markdown table.
 *
 * @param {Awaited<ReturnType<typeof soak>>} report
 * @returns {string}
 */
export function renderReport(report) {
  const rows = report.checks.map(
    (c) =>
      `| ${c.name} | ${c.skipped ? 'skipped' : c.ok ? 'pass' : '**FAIL**'} | ${(c.durationMs / 1000).toFixed(1)}s | ${c.detail.replaceAll('|', '\\|').replaceAll('\n', ' ')} |`,
  );
  return [
    `## Canary soak: v${report.version} ${report.ok ? 'passed' : 'FAILED'}`,
    '',
    '| check | result | time | detail |',
    '|---|---|--:|---|',
    ...rows,
    '',
  ].join('\n');
}

/**
 * Run the soak from the command line.
 *
 * @param {string[]} [argv]
 * @param {typeof runCommand} [run] - Injected for tests.
 * @returns {Promise<number>} Process exit code.
 */
export async function main(argv = process.argv.slice(2), run = runCommand) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`release-canary-soak: ${args.error}\n`);
    return 2;
  }
  if (process.platform === 'win32') {
    process.stderr.write('release-canary-soak: POSIX only (global-install layout)\n');
    return 2;
  }
  let version = args.version;
  if (!version) {
    try {
      version = await resolveTag(args.tag);
    } catch (error) {
      process.stderr.write(
        `release-canary-soak: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'cleo-canary-soak-'));
  let sandbox = root;
  let report;
  try {
    report = await soak({ version, root, run, log: (line) => process.stderr.write(`${line}\n`) });
  } finally {
    if (!args.keep) {
      const started = Date.now();
      try {
        waitForWriters(root);
        rmSync(root, { recursive: true, force: true });
        sandbox = null;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`FAIL cleanup: ${detail}. Sandbox: ${root}\n`);
        if (report) {
          report.ok = false;
          report.checks.push({
            name: 'cleanup',
            ok: false,
            detail,
            durationMs: Date.now() - started,
          });
        }
      }
    }
  }
  const out = { ...report, sandbox };
  if (args.out) writeFileSync(args.out, `${JSON.stringify(out, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderReport(report));
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return report.ok ? 0 : 1;
}

if (isMain(import.meta.url)) process.exit(await main());
