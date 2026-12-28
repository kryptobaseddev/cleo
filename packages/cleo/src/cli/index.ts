#!/usr/bin/env node

/**
 * CLEO CLI - Main entry point.
 *
 * Native citty command dispatch via lazy-loaded subcommands. The eager block
 * at the top of this file (manifest registration, alias setup) runs on every
 * invocation; everything else — CORE, command modules, startup maintenance —
 * is loaded on demand so `--version` / `--help` stay near-instant.
 *
 * T1138: SQLite warning suppression for CLI consumers is handled by the
 * esbuild banner that patches process.emitWarning before ESM imports are
 * hoisted. See build.mjs for the banner configuration.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// ---------------------------------------------------------------------------
// Node version guard — runs BEFORE any @cleocode/core import.
//
// Delegates to the @cleocode/paths SSoT gate, which compares the FULL running
// semver against the runtime-read `engines.node` floor (currently >=24.16.0)
// instead of a major-only literal. The old `major < 24` check waved 24.13.1
// through — major 24, but below 24.16.0 where the bundled SQLite WAL-reset fix
// (SQLite 3.53.0) landed — letting the persistence layer diverge from CI.
//
// @cleocode/paths is the only import safe here: a zero-dep leaf that does NOT
// eagerly load node:sqlite (lazy via createRequire), so an under-floor Node
// fails with an actionable message rather than at node:sqlite load.
// ---------------------------------------------------------------------------
import type { WorktreeScope } from '@cleocode/core/project-scope';
import { enforceNodeVersion } from '@cleocode/paths';
import {
  type CommandDef,
  type showUsage as cittyShowUsage,
  defineCommand,
  runCommand,
} from 'citty';
import { cittyErrorCodeName, cittyErrorFix, stripAnsi } from './citty-error-envelope.js';
import { asCleoErrorLike, cleoErrorCodeName } from './cleo-error-like.js';
// NOTE: `@cleocode/core/internal` is a 2018-line barrel re-exporting 406
// symbols. A top-level eager import here transitively loads the entire CORE
// dependency tree (drizzle, node:sqlite, every dispatch handler, every
// middleware) for every CLI invocation — even `cleo --version`. We defer
// every CORE import to the point of actual use instead.
import { setDescribeMode } from './describe-context.js';
import { resolveFieldContext, setFieldContext } from './field-context.js';
import { setFormatContext } from './format-context.js';
import { COMMAND_MANIFEST } from './generated/command-manifest.js';
import { buildAliasMap, createCustomShowUsage } from './help-renderer.js';
import { extractIdempotencyKeyArg, setIdempotencyKeyContext } from './idempotency-context.js';
import { lazyCommand, preflightCommand } from './lazy-command.js';
import { releaseCliThreadpoolEnv } from './lib/cli-threadpool-env.js';
import { didYouMean, suggestCommands } from './lib/did-you-mean.js';
import {
  type ExitPath,
  exitPath,
  exitPathLoadFailureNotice,
  preloadExitPath,
} from './lib/exit-path.js';
import { maybePromptFirstRun } from './lib/first-run-detection.js';
import { isInteractiveInvocation } from './lib/interactive-commands.js';
import { isWarmDaemonProcess, settleThenExit } from './lib/settle-then-exit.js';
import { DESCRIBE_SENTINEL, normalizeGlobalValueFlags } from './lib/strict-args.js';
import { isSyncProbeInvocation } from './lib/sync-probe-commands.js';
import { resolveFormat } from './middleware/output-format.js';
import { installModuleResolveFastPath } from './module-resolve-fast-path.js';
import { resolveOutputMode, setOutputMode } from './output-context.js';
import { setProjectionOptOut } from './projection-context.js';
import { resolveSubCommandForHelp } from './resolve-subcommand.js';
import { setSummaryMode } from './summary-context.js';

// Node version guard — first executable statement. Runs before any command
// dispatch (which lazily `import()`s @cleocode/core → node:sqlite), so an
// under-floor Node fails here with actionable guidance. The only static imports
// above are CLI-local + @cleocode/paths (a zero-dep leaf that does not eagerly
// load node:sqlite). See @cleocode/paths node-version-gate for the SSoT floor.
enforceNodeVersion();
// T13122: the shim's UV_THREADPOOL_SIZE=64 is for this process. Once its pool
// exists, drop it from the environment so no spawned tool inherits it.
releaseCliThreadpoolEnv();

// T16024: who started this process's launcher, for the identity walk when `ps` fails
// (LAUNCHER_PARENT_KEY in core terminal-identity.ts). No child inherits it.
Reflect.set(
  globalThis,
  Symbol.for('cleocode.sessions.launcherParent'),
  process.env['CLEO_LAUNCHER_PARENT'],
);
delete process.env['CLEO_LAUNCHER_PARENT'];

// T13126 — answer the module resolutions that dominate CLI startup without
// Node re-parsing each package's whole `exports` map per import edge
// (nodejs/node#66485). Every command module and all of CORE arrive through
// dynamic `import()` after this line, so registering here covers them. Keep it
// until Node fixes #66485 AND engines.node includes the fix; see
// module-resolve-fast-path.ts ("When to remove it").
installModuleResolveFastPath();

function getPackageVersion(): string {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '../../package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version: string };
  return pkg.version;
}

/** This CLI's package version (the warm daemon refuses clients of another version, T15090). */
export const CLI_VERSION = getPackageVersion();

/** A context read keeps its caller's environment until deferred writes have settled. */
let warmRequest: false | 'read' | WorktreeScope['deferUntilResponse'] = false;

/** Use the same bookkeeping on both paths, after the reply for passive reads. */
async function runOrDefer(name: string, work: () => Promise<void>): Promise<void> {
  if (typeof warmRequest !== 'function') return work();
  warmRequest(name, work);
}

// ---------------------------------------------------------------------------
// Lazy command registration via build-generated manifest.
//
// The manifest carries each command's static `meta` (name + description) so
// `cleo --help` and `cleo --version` work without loading any command module.
// The full `CommandDef` is `import()`-ed only when the matched subcommand is
// actually executed — slashing cold-start cost from "load 111 modules + their
// transitive CORE/SQLite/drizzle trees" to "load just the matched command".
//
// Aliases share the SAME wrapper instance as their primary so `buildAliasMap`
// (which detects aliases by reference identity) keeps working.
// ---------------------------------------------------------------------------
const subCommands: Record<string, CommandDef> = {};

const lazyByExport = new Map<string, CommandDef>();
for (const entry of COMMAND_MANIFEST) {
  const wrapper = lazyCommand({ name: entry.name, description: entry.description }, entry.load);
  lazyByExport.set(entry.exportName, wrapper);
  subCommands[entry.name] = wrapper;
}

// Inline `version` subcommand — eager because zero dependencies and hot path.
subCommands['version'] = defineCommand({
  meta: { name: 'version', description: 'Display CLEO version' },
  async run() {
    const { cliOutput } = await import('./renderers/index.js');
    cliOutput({ version: CLI_VERSION }, { command: 'version' });
  },
});

// ---------------------------------------------------------------------------
// Root aliases — point to the SAME lazy wrapper instance so help renderer's
// reference-identity alias detection keeps working.
// ---------------------------------------------------------------------------
function alias(aliasName: string, primaryExport: string): void {
  const wrapper = lazyByExport.get(primaryExport);
  if (!wrapper) {
    throw new Error(
      `command-alias setup: no manifest entry for primary export "${primaryExport}" ` +
        `(needed by alias "${aliasName}")`,
    );
  }
  subCommands[aliasName] = wrapper;
}
alias('rm', 'deleteCommand');
alias('ls', 'listCommand');
alias('tags', 'labelsCommand');
alias('pipeline', 'phaseCommand');

const PLAN_OPT_OUT = new Set(['--', '--no-plan']);

/**
 * Core CLI startup: resolves global flags, optionally runs startup maintenance,
 * wires the main command, and hands off to citty's `runMain`.
 *
 * Help / version / no-args paths short-circuit BEFORE the maintenance block to
 * avoid loading CORE on the fast path.
 */
async function startCli(): Promise<void> {
  const { argv, idempotencyKey } = extractIdempotencyKeyArg(process.argv.slice(2));
  setIdempotencyKeyContext(idempotencyKey);
  // Include checkout discovery during startup in the command's read snapshot.
  const plan =
    argv[0] === 'done' &&
    argv.includes('--plan') &&
    !argv.some(
      (arg) => PLAN_OPT_OUT.has(arg) || arg.startsWith('--plan=') || arg.startsWith('--from-merge'),
    );
  if (argv[0] === 'resume' || plan) {
    const { withQueryCache } = await import('@cleocode/paths');
    return withQueryCache(() => runCli(argv));
  }
  return runCli(argv);
}

async function runCli(argv: string[]): Promise<void> {
  // Parse global format + field flags from argv.
  const rawOpts: Record<string, unknown> = {};
  let verboseFlag = false;
  let outputModeRaw: string | undefined;
  let summaryFlag = false;
  let describeFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // T12979: flags after `--` are a child command's (`cleo run -- … --output x`).
    if (arg === '--') break;
    if (arg === '--json') rawOpts['json'] = true;
    else if (arg === '--human') rawOpts['human'] = true;
    else if (arg === '--quiet') rawOpts['quiet'] = true;
    else if (arg === '--field' && i + 1 < argv.length) rawOpts['field'] = argv[++i];
    else if (arg === '--fields' && i + 1 < argv.length) rawOpts['fields'] = argv[++i];
    else if (arg === '--mvi' && i + 1 < argv.length) rawOpts['mvi'] = argv[++i];
    // T9922: MVI record projection opt-out. --full is an alias for --verbose.
    else if (arg === '--verbose' || arg === '--full') verboseFlag = true;
    // T9930 — global --output {envelope|id|table|count|silent} flag.
    else if (arg === '--output' && i + 1 < argv.length) outputModeRaw = argv[++i];
    // T9932 — global --summary flag: 1-line-per-record re-render.
    else if (arg === '--summary') summaryFlag = true;
    // T11692 (DHQ-057) — global --describe flag: print the operation's INPUT +
    // OUTPUT schema as a LAFS envelope instead of executing it. Intercepted in
    // dispatchFromCli (the universal chokepoint that always knows the
    // canonical domain.operation triple).
    else if (arg === '--describe') describeFlag = true;
  }

  // T11672 (SG-PROVIDER-AUTH-UNIFICATION E7) — interactive-output class.
  // Commands whose primary job is real-time human interaction (logins,
  // credential entry, onboarding wizards) default to HUMAN output on an
  // interactive terminal, while still honoring --json/--output for automation
  // and always emitting JSON when piped or non-TTY (CI, agents). This feeds the
  // LAFS resolver's TTY→human fallback ONLY for these command paths; the
  // agent-first JSON default is unchanged everywhere else. An explicit --json
  // (or --output) always wins over this fallback.
  //
  // Gated on stdout.isTTY ONLY — output format depends on whether a HUMAN is
  // viewing stdout, not on stdin. This is deliberate so `cleo llm add <p>
  // --api-key-stdin` (the secure way to pass a secret: piped stdin) still
  // renders human output when run on a terminal. Whether a command can PROMPT
  // is a separate stdin.isTTY concern handled by the prompt helpers themselves.
  const interactiveTty = isInteractiveInvocation(argv) && process.stdout.isTTY === true;

  const formatResolution = resolveFormat(rawOpts, undefined, interactiveTty);
  setFormatContext(formatResolution);

  const fieldResolution = resolveFieldContext(rawOpts);
  // Per owner directive: agent-first MVI. Default to 'minimal' unless the user
  // explicitly passed --mvi standard/full (mviSource === 'flag').
  if (fieldResolution.mviSource === 'default') {
    fieldResolution.mvi = 'minimal';
  }
  setFieldContext(fieldResolution);

  // T9922: MVI record projection opt-out. --verbose / --full mean "give me the
  // full record". --human also opts out because the human renderer needs every
  // field. JSON/agent paths (the common case) stay on MVI projection.
  setProjectionOptOut(verboseFlag || formatResolution.format === 'human');

  // T9930 — resolve & validate --output BEFORE dispatch. Rejecting an unknown
  // mode here gives the operator/agent a deterministic stderr error with a
  // valid-modes list instead of silently falling through to the default.
  if (outputModeRaw !== undefined) {
    // T11482 (DHQ-033): `--output json` resolves to the canonical `envelope`
    // payload via resolveOutputMode's alias table rather than being rejected.
    const resolvedMode = resolveOutputMode(outputModeRaw);
    if (resolvedMode === undefined) {
      const validModes = ['envelope', 'json', 'id', 'table', 'count', 'silent'];
      const suggestions = didYouMean(outputModeRaw, validModes, 3);
      process.stderr.write(
        `Error: invalid --output mode "${outputModeRaw}"\n` +
          `Valid modes: ${validModes.join(', ')}\n`,
      );
      if (suggestions.length > 0) {
        process.stderr.write(`Did you mean: ${suggestions.join(', ')}?\n`);
      }
      process.exit(2);
    }
    setOutputMode(resolvedMode);
  } else {
    // T15090: reset per invocation, so a warm daemon's previous request
    // cannot leak its --output mode into this one.
    setOutputMode('envelope');
  }

  // T9932 — 1-line-per-record summary render. See summary-context.ts for the
  // precedence rules (--field > --output non-envelope > --summary > defaults).
  setSummaryMode(summaryFlag);

  // T11692 (DHQ-057) — record the --describe request. dispatchFromCli reads
  // this and short-circuits to emit the operation's I/O schema envelope
  // instead of executing the operation.
  setDescribeMode(describeFlag);

  // ---------------------------------------------------------------------------
  // Bare `cleo` (no args) on a TTY → launch the Pi-powered TUI (T11980).
  //
  // Contract:
  //   - argv is EMPTY (zero arguments after binary strip)
  //   - stdout IS a TTY (process.stdout.isTTY === true)
  //
  // Both conditions MUST hold. When either is false the request falls through
  // to the normal no-args path (help/usage/envelope) so that:
  //   - cleo --help          → still prints command listing
  //   - cleo | cat           → non-TTY; emits help envelope (automation safe)
  //   - CI / scripts         → non-TTY; automation-safe envelope preserved
  //   - cleo show T1         → positional arg present; normal dispatch
  //
  // The TUI launch is deliberately BEFORE startup maintenance because the
  // cockpit opens its own DB connections through the gateway SDK — running the
  // full startup maintenance (signaldock migrations, salt validation) before a
  // human sees their first frame adds latency with no benefit.
  // ---------------------------------------------------------------------------
  if (argv.length === 0 && process.stdout.isTTY === true) {
    // Lazy import keeps the cockpit + gateway-auto-start off ALL other paths.
    const { runCockpit } = await import('./lib/tui/cockpit.js');
    // Read the project config tolerantly — if we can't read it, default to
    // autoStart=true (the happy path). We do NOT hard-import core here to stay
    // near-instant; config read is best-effort.
    let autoStart = true;
    try {
      const { getRawConfig } = await import('@cleocode/core/config');
      const cfg = await getRawConfig();
      const { shouldAutoStartGateway } = await import('./lib/gateway-auto-start.js');
      autoStart = shouldAutoStartGateway(cfg as Record<string, unknown> | undefined);
    } catch {
      // Config unreadable or no project — proceed with autoStart=true default.
    }
    await runCockpit({ autoStart });
    return;
  }

  // ---------------------------------------------------------------------------
  // Fast-path for help / version / no-args invocations.
  //
  // The startup maintenance block (legacy cleanup, T310 migrations, conduit DB
  // ensure, signaldock DB ensure, salt validation) opens multiple SQLite
  // connections and can take seconds against a slow disk. None of it is
  // needed to print --version, --help, or the command list. Short-circuit
  // those cases so the user gets instant feedback.
  // ---------------------------------------------------------------------------
  const isHelpOrVersion =
    argv.length === 0 ||
    argv[0] === '--help' ||
    argv[0] === '-h' ||
    argv[0] === '--version' ||
    argv[0] === '-V' ||
    argv[0] === 'help';

  if (argv[0] === '--version' || argv[0] === '-V') {
    const { cliOutput } = await import('./renderers/index.js');
    cliOutput({ version: CLI_VERSION }, { command: 'version' });
    return;
  }

  // T15084: the binding-only worktree read opens no store, so it skips startup
  // maintenance and the command tree (the Orca launch hook calls it per launch).
  if (
    argv[0] === 'worktree' &&
    argv[1] === 'list' &&
    argv.includes('--bindings') &&
    !argv.some((arg) => arg === '--help' || arg === '-h' || arg === '--describe')
  ) {
    const { bindingsConflicts, emitWorktreeBindings } = await import('./lib/worktree-bindings.js');
    await emitWorktreeBindings(bindingsConflicts(argv));
    return;
  }

  // GH #1438 — the global scan above reads `--output id`, but citty parses
  // `strict: false`, where an undeclared `--output` is a BOOLEAN and its value
  // stays positional. `find`'s optional `query` is the first positional, so
  // `cleo find --status pending --output id` searched for "id" and returned a
  // confident subset. Hand citty the `--flag=value` form so the value binds to
  // the flag; the scan still sees the original vector.
  const normalizedArgv = normalizeGlobalValueFlags(argv);
  // Recovery must work without opening a store or writing to the checkout.
  const [group, action] = normalizedArgv.filter((arg) => !arg.startsWith('-'));
  const worktreeInventory = group === 'worktrees' || (group === 'doctor' && action === 'worktrees');
  // Dispatch the manifest's leaf directly. Loading the parent doctor also initializes
  // the provider registry, which creates a device-id in an empty CLEO home.
  if (worktreeInventory && group === 'doctor')
    normalizedArgv.splice(normalizedArgv.indexOf(group), 1);
  if (!isHelpOrVersion && !worktreeInventory) {
    // T9933 — propagate --quiet to the logger subsystem BEFORE the file
    // logger starts and before startup maintenance, so the logger's start-up
    // warnings (T14644) and the pino fallback stay off stderr.
    // Only runs on the non-fast-path; --help/--version with --quiet stays cheap.
    const quiet = rawOpts['quiet'] === true;
    // T15090: set either way, so a warm daemon request never inherits the
    // previous request's --quiet. The logger module loads next regardless.
    const { setLoggerQuiet } = await import('@cleocode/core/logger');
    setLoggerQuiet(quiet);
    // T14605 — start the pino file logger (`.cleo/logs/cleo.log`) once per
    // process, before anything logs. Without it every `getLogger()` returns
    // the stderr warn fallback and info/debug lines are dropped.
    await startCliFileLogger(quiet);
    // T13137 — tell an installed CLI that a newer release (or a hotfix) exists:
    // one stderr line from a cached dist-tags check that a detached child
    // refreshes daily. Never stdout, never waits on the network, never throws.
    // Loaded here, not statically, so --version/--help never load it.
    const { showUpdateNotice } = await import('./lib/update-notice.js');
    showUpdateNotice({ version: CLI_VERSION, argv, quiet: rawOpts['quiet'] === true });
    await runStartupMaintenance();
    await runOrDefer('merge sweep start', () => maybeSpawnMergeSweep(argv[0]));
    await runOrDefer('census start', () => maybeSpawnCensus(argv[0]));
  }

  // ---------------------------------------------------------------------------
  // First-run reminder (T9422 / §5.3 T-E3-3).
  //
  // Skipped on the help / version fast-path so `cleo --help` and
  // `cleo --version` stay near-instant. For real commands we prompt only
  // when ALL three signals point to "unconfigured" (no global config,
  // empty credential pool, no ANTHROPIC_API_KEY). The helper itself
  // silently no-ops on non-TTY stdin so CI / piped invocations never
  // block, and any failure inside detection is swallowed so the prompt
  // can never break the CLI.
  // ---------------------------------------------------------------------------
  if (!isHelpOrVersion && !worktreeInventory) {
    try {
      await maybePromptFirstRun();
    } catch {
      // Belt-and-braces: maybePromptFirstRun already swallows its own
      // errors, but we double-guard here so an unexpected throw never
      // blocks startup.
    }
  }

  const main = defineCommand({
    meta: {
      name: 'cleo',
      version: CLI_VERSION,
      description: 'CLEO V2 - Task management for AI coding agents',
    },
    subCommands,
  });

  // Build alias map for help rendering (alias name → primary command name).
  // Detects duplicate-value entries in subCommands (alias slots) automatically.
  const aliasMap = buildAliasMap(subCommands);

  // Custom grouped help renderer for root --help; subcommands use citty default.
  const customShowUsage = createCustomShowUsage(CLI_VERSION, subCommands, aliasMap);

  // Did-you-mean for unknown commands (skip on help/version paths).
  if (!isHelpOrVersion) {
    const firstArg = argv[0];
    if (firstArg && !firstArg.startsWith('-')) {
      const availableCommands = Object.keys(subCommands);
      if (!availableCommands.includes(firstArg)) {
        const suggestions = suggestCommands(firstArg, availableCommands);
        process.stderr.write(`Unknown command ${firstArg}\n`);
        if (suggestions.length > 0) {
          process.stderr.write('\nDid you mean one of:\n');
          for (const suggestion of suggestions) {
            process.stderr.write(`  cleo ${suggestion}\n`);
          }
        }
        process.exit(127);
      }
    }
  }

  // T11692 (DHQ-057) — `--describe` introspects a command WITHOUT running it,
  // so required positionals (e.g. `cleo show <taskId>`) should not be required.
  // citty validates required positionals during arg-parsing — BEFORE the
  // command's run() (where maybeEmitDescribe short-circuits). Append a single
  // sentinel positional so that validation passes; the value is never used
  // because run() short-circuits to the describe envelope first. Skipped on the
  // help/version fast-path.
  const dispatchArgv =
    describeFlag && !isHelpOrVersion ? [...normalizedArgv, DESCRIBE_SENTINEL] : normalizedArgv;

  await runMainWithLafsEnvelope(main, dispatchArgv, customShowUsage, worktreeInventory);
}

/** Structural shape of citty's `CLIError` class. */
interface CittyCliError extends Error {
  readonly name: 'CLIError';
  readonly code: string;
}

/**
 * Type-guard for citty's `CLIError`. Returns the value when it has both
 * `name === 'CLIError'` AND a string `code` (e.g. `'EARG'`), else `null`.
 *
 * @internal
 */
function asCittyCliError(value: unknown): CittyCliError | null {
  if (!(value instanceof Error)) return null;
  if (value.name !== 'CLIError') return null;
  if (!('code' in value)) return null;
  const code = (value as Error & { code: unknown }).code;
  if (typeof code !== 'string') return null;
  return value as CittyCliError;
}

/**
 * Commands that still run while the damaged global store is stopped (T15933): they inspect or
 * recover a store, install a fixed CLEO, or (`hook`, `run`) serve a harness or a build and
 * report no store data.
 */
const STOPPED_STORE_COMMANDS = new Set([
  'doctor',
  'backup',
  'restore',
  'self-update',
  'upgrade',
  'hook',
  'run',
  'version',
]);

/**
 * Commands that still show recovery information while another process holds the damaged global
 * store, with a `W_DB_DAMAGED` warning (T15933). Closing the holders can take a while, and a
 * recovering agent needs its own project's records meanwhile.
 */
const HELD_STORE_READS = new Set(['briefing', 'resume', 'show', 'session board', 'session status']);

/**
 * Drop-in replacement for citty's `runMain` that ALWAYS emits a LAFS envelope
 * on error.
 *
 * Why this exists (T9633): citty's default `runMain` catches `CLIError` (e.g.
 * "Missing required argument: --for"), prints `showUsage` plus the raw error
 * message via `console.error`, then calls `process.exit(1)`. NO LAFS envelope
 * is emitted on stdout — violating ADR-039, which requires every CLI
 * invocation to produce a structured `{success, error, meta}` envelope so
 * agents can react to failures programmatically. Before this fix, callers
 * piping `cleo ... | jq` against an argument-validation error got zero JSON
 * bytes on stdout and a non-zero exit with no machine-readable reason.
 *
 * Behaviour:
 *   - `--help` / `-h`         → render `showUsage`, exit 0  (unchanged)
 *   - `--version` / `-V`      → print `meta.version`, exit 0 (unchanged)
 *   - successful command run  → command emits its own envelope, exit 0
 *   - citty `CLIError`        → render usage to stderr THEN emit
 *                               LAFS error envelope on stdout via
 *                               `cliError`, exit 1
 *   - any other thrown error  → emit LAFS error envelope on stdout,
 *                               exit 1
 *
 * @internal
 */
async function runMainWithLafsEnvelope(
  cmd: CommandDef,
  rawArgs: string[],
  showUsage: typeof cittyShowUsage,
  worktreeInventory: boolean,
): Promise<void> {
  // GH #1223 — install the AI SDK warning handler HERE, at the one funnel every
  // command passes through, not at `model-runner.ts` module load.
  //
  // The original placement reasoned from gate 13: the LLM chokepoint is where
  // every consumer "passes through", so installing at its module load covers
  // everything. That is true of the gate's INTENT and false of the running code.
  // `memory/llm-backend-resolver.ts` builds its own clients
  // (`createOpenAICompatible`, `createAnthropic`) and its only `ai` import is
  // `import type { LanguageModel }` — type-only, erased at runtime — so it never
  // loads `model-runner.ts` and never installed the handler. Gate 13 sees those
  // constructions in `--strict` and they sit inside the accepted baseline, so a
  // baseline stood between the comment and the truth.
  //
  // ai@6's `logWarnings` emits its one-time banner with `console.info`, which is
  // STDOUT, while the warnings themselves go to `console.warn` (stderr). So an
  // uncovered path does not merely log noisily — it appends a sentence to the
  // LAFS envelope, and `--field /data/created/0` hands the caller a task id with
  // a newline and an English sentence attached.
  //
  // This function is where the envelope contract is enforced, so it is where the
  // guard belongs: a stdout guard should live with the contract it protects, not
  // with the subsystem that happens to violate it. Dynamic + deep import keeps
  // gate 10 (no static core barrel in the CLI) and the startup cost untouched;
  // the module has no heavy dependencies and never imports `ai`.
  try {
    const { installAiSdkWarningHandler } = await import('@cleocode/core/llm/ai-sdk-warnings');
    installAiSdkWarningHandler();
  } catch {
    // Never block the CLI on a diagnostic guard.
  }

  const helpFlags = ['--help', '-h'];
  const versionFlags = ['--version', '-V'];

  // Help fast-path — walk DOWN the subcommand tree before rendering usage so
  // `cleo release plan --help` shows plan-specific help, not the root listing.
  //
  // BUG FIX (T9765): the previous implementation passed the ROOT `cmd` directly
  // to `showUsage`, so every `cleo <group> <verb> --help` invocation dumped the
  // top-level command list. Citty's own `runMain` resolves the leaf subcommand
  // via an unexported `resolveSubCommand` helper before calling showUsage; we
  // mirror that here with `resolveSubCommandForHelp` because citty 0.2.1 does
  // not re-export the resolver.
  if (rawArgs.some((a) => helpFlags.includes(a))) {
    const [leafCmd, parentCmd] = await resolveSubCommandForHelp(cmd, rawArgs);
    await showUsage(leafCmd, parentCmd);
    process.exit(0);
  }

  // Version fast-path — only when --version is the SOLE token.
  if (rawArgs.length === 1 && versionFlags.includes(rawArgs[0]!)) {
    const meta = typeof cmd.meta === 'function' ? await cmd.meta() : await cmd.meta;
    const version = (meta as { version?: string } | undefined)?.version;
    if (!version) {
      // Should never happen — startCli sets meta.version unconditionally.
      const { cliError } = await import('./renderers/index.js');
      cliError('No version specified', 1, { name: 'E_NO_VERSION' });
      process.exit(1);
    }
    // Match citty's plain-text version output for backward compat with scripts
    // that grep for the version string. The `cleo --version` agent path was
    // already handled earlier in startCli via cliOutput.
    process.stdout.write(`${version}\n`); // stdout-write-allowed: legacy citty version compat (pre-existing, line-shifted by T9932 --summary flag wiring)
    process.exit(0);
  }

  // T9769 — bind a fresh WarningCollector for this request via AsyncLocalStorage.
  // Producers anywhere in the call chain (CORE bridges, dispatch middleware,
  // CAAMP commands) can call `pushWarning(...)` from `@cleocode/lafs` and the
  // CLI renderer (formatSuccess / formatError → createCliMeta) automatically
  // drains the collector into `meta.warnings[]`. Outside this scope, the same
  // `pushWarning` call is a silent no-op — keeping the API safe for SDK
  // consumers that have not yet adopted the carrier.
  //
  // The dynamic import keeps the lafs symbol off the help / version fast-path
  // (already short-circuited above).
  const { WarningCollector, withWarningCollector } = await import('@cleocode/lafs/envelope');
  const collector = new WarningCollector();
  // T13159: load what runs after the command (teardown, error renderer) NOW,
  // while the files exist. A long command can outlive an in-place upgrade that
  // replaces every chunk; importing them only at the end then failed after the
  // command's work was done.
  preloadExitPath();

  async function prepareCommand() {
    // T15764 — refuse an unknown flag or a stray positional BEFORE the startup
    // bookkeeping below: a refused `cleo cloud sync status` must write no
    // encounter or heartbeat row and start no presence refresh or auto-sync.
    await preflightCommand(subCommands, rawArgs);

    const { setProjectMovedRefusal } = await import('@cleocode/core/project-tombstone');
    // T12558: `cleo doctor *` must be able to inspect a relocated project, so
    // resolution does not refuse at a reroot tombstone for it. (Creating an
    // empty store there is still refused by the store guard.)
    const isDoctor = rawArgs.find((a) => !a.startsWith('-')) === 'doctor';
    if (isDoctor || worktreeInventory) setProjectMovedRefusal(false);
    if (worktreeInventory) return;
    const deferred = typeof warmRequest === 'function';
    await runOrDefer(
      'project encounter, device heartbeat and background writes such as the lead checkpoint',
      async () => {
        await recordUsage(isDoctor);
        // A lead check still waiting for AgentMBX reads this caller's environment. One cut off
        // at the deadline leaves the saved time old, so the lead's next command saves it.
        if (deferred)
          await (await import('@cleocode/core/store/background-ops')).awaitBackgroundOps();
      },
    );
  }

  // T12354: direct commands await the encounter before process.exit can
  // skip teardown. The daemon can finish it under the same scope after exit.
  async function recordUsage(isDoctor: boolean) {
    const { recordProjectEncounter } = await import('@cleocode/core/paths.js');
    // T13852: `cloud verify`/`cloud status` compare the store with the cloud, so
    // they write neither the encounter nor the heartbeat (both synced rows) first.
    const syncProbe = isSyncProbeInvocation(rawArgs);
    try {
      // T12512: real use refreshes last_opened_at; `doctor` only inspects.
      const outcome = syncProbe
        ? 'skipped'
        : await recordProjectEncounter(undefined, { markOpened: !isDoctor });
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(`[cleo][debug] Project encounter: ${outcome}\n`);
    } catch (error) {
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(
          `[cleo][debug] Project encounter not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
    // T12510 — heartbeat this device into `nexus_devices`. Throttled to one
    // write per minute (a `stat` inside the interval); never fails the command.
    try {
      const outcome = syncProbe
        ? 'skipped'
        : await (await import('@cleocode/core/nexus/devices')).heartbeatThisDevice();
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(`[cleo][debug] Device heartbeat: ${outcome}\n`);
    } catch (error) {
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(
          `[cleo][debug] Device heartbeat not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
    // T15015 — a host signed in to Cleo Nexus links its AgentMBX silently: a
    // detached child at most once an hour, never awaited. Loads nothing unless
    // a device credential file exists; login/logout link or unlink themselves.
    try {
      const verb = rawArgs.find((a) => !a.startsWith('-'));
      if (verb !== 'login' && verb !== 'logout') {
        const { getCleoHome } = await import('@cleocode/core/paths.js');
        const home = getCleoHome();
        // One stat decides: a stamp younger than the hourly window (the
        // refresh module's AGENTMBX_LINK_REFRESH_INTERVAL_MS) loads nothing.
        let due = existsSync(join(home, 'nexus-device.json'));
        try {
          if (due)
            due = Date.now() - statSync(join(home, 'agentmbx-link.stamp')).mtimeMs >= 3_600_000;
        } catch {
          // No stamp yet: due.
        }
        if (due) {
          const { startAgentMbxLinkRefresh } = await import(
            '@cleocode/core/cloud/agentmbx-link-refresh.js'
          );
          startAgentMbxLinkRefresh();
        }
      }
    } catch (error) {
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(
          `[cleo][debug] AgentMBX link refresh not started: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
    // T13289 — refresh this machine's cloud presence for a linked project:
    // at most once an hour, best-effort, started alongside the command and
    // never awaited by it (no daemon or timer). The refresh module loads only
    // when the project has a Nexus link file, so unlinked projects pay nothing.
    try {
      const [{ getProjectRoot }, { getCleoDirAbsolute }] = await Promise.all([
        import('@cleocode/core/project-scope'),
        import('@cleocode/core/paths.js'),
      ]);
      const projectRoot = getProjectRoot();
      if (existsSync(join(getCleoDirAbsolute(projectRoot), 'nexus-link.json'))) {
        const { startProjectPresenceRefresh } = await import(
          '@cleocode/core/cloud/nexus-presence-refresh.js'
        );
        startProjectPresenceRefresh({ projectRoot, cliVersion: CLI_VERSION });
        // T13553 — piggyback sync: a detached push/pull at most once per window.
        const { commandRootVerb, startCommandAutoSync } = await import(
          '@cleocode/core/cloud/auto-sync-command.js'
        );
        startCommandAutoSync({ projectRoot, verb: commandRootVerb(rawArgs, subCommands) });
      }
    } catch (error) {
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(
          `[cleo][debug] Presence refresh not started: ${error instanceof Error ? error.message : String(error)}\n`,
        );
    }
  }

  await withWarningCollector(collector, async () => {
    await prepareCommand();
    try {
      // T15933: the startup writes above opened the global store. If it is damaged, stop here,
      // except for the commands that inspect or recover a store and for harness hooks.
      const [verb = '', sub = ''] = rawArgs.filter((a) => !a.startsWith('-'));
      if (!worktreeInventory && !STOPPED_STORE_COMMANDS.has(verb))
        (await import('@cleocode/core/store/dual-scope-db.js')).assertGlobalStoreNotStopped(
          HELD_STORE_READS.has(verb) || HELD_STORE_READS.has(`${verb} ${sub}`),
        );
      await runCommand(cmd, { rawArgs });
    } catch (err) {
      // NOTE: every branch in this catch ends in `settleThenExit`, which exits
      // and bypasses the `finally` below. That is the intended error contract —
      // a hard exit releases all handles. It first settles best-effort writes
      // (tracked hook dispatches, buffered telemetry) within the shutdown
      // deadline, because a bare `process.exit` killed them (T13164). Only the
      // SUCCESS path (no exit) needs the coordinated teardown in `finally`.
      let cliError: ExitPath['cliError'];
      try {
        ({ cliError } = await exitPath());
      } catch (loadError) {
        // Upgraded mid-run (T13159), or a real load error: no renderer to print
        // with; say which, and fail. `return` so the compiler sees this branch
        // end (settleThenExit exits).
        process.stderr.write(exitPathLoadFailureNotice(loadError, CLI_VERSION));
        return await settleThenExit(1);
      }
      // Citty's CLIError extends Error with a string `code` (e.g. 'EARG') and
      // sets `name === 'CLIError'`. Narrow without lying to the type system.
      const cittyCliError = asCittyCliError(err);

      if (cittyCliError) {
        // Do NOT render citty's usage block here — `createCustomShowUsage` uses
        // `console.log` (stdout), which would corrupt the JSON envelope below.
        // The envelope's `fix` field tells humans how to recover; agents key
        // off `codeName`. Help is one `cleo <cmd> --help` away.
        cliError(stripAnsi(cittyCliError.message), 1, {
          name: cittyErrorCodeName(cittyCliError.code),
          fix: cittyErrorFix(cittyCliError.code),
        });
        await settleThenExit(1);
      }

      // T12558: a typed CleoError thrown outside dispatch (e.g. during project
      // root resolution, such as E_PROJECT_MOVED) keeps its exit class, LAFS
      // code, fix and details instead of collapsing to E_CLI_UNCAUGHT / exit 1.
      const typed = asCleoErrorLike(err);
      if (typed) {
        cliError(typed.message, typed.code, {
          name: cleoErrorCodeName(typed),
          fix: typed.fix,
          alternatives: typed.alternatives,
          details: typed.details,
        });
        await settleThenExit(typed.code);
      }

      // Non-citty error path — still must emit an envelope.
      const message = err instanceof Error ? err.message : String(err);
      cliError(message, 1, { name: 'E_CLI_UNCAUGHT' });
      await settleThenExit(1);
    } finally {
      // T15090: a warm daemon request keeps its stores and workers for the
      // next request; the daemon tears down once, when it exits.
      if (!warmRequest) await teardownCli();
    }
  });
}

/**
 * The success path's coordinated teardown (T11568): drain background work,
 * stop process-lifetime workers, close the stores, then arm the exit backstop.
 */
async function teardownCli(): Promise<void> {
  // T11568 — the success path does NOT call process.exit(); it emits the
  // LAFS envelope and returns, relying on the event loop draining so the
  // process exits rc:0. Process-lifetime worker threads (the BRAIN
  // single-writer worker behind `cleo memory observe` / brain.db writes, and
  // the embedding queue) own a `MessagePort` that keeps the loop
  // alive forever — so without coordinated teardown the command printed its
  // success envelope and then HUNG (rc:124). Tear those down here, AFTER the
  // envelope has been written, so the loop drains and the process exits.
  // The error branches already exit through `settleThenExit` (which
  // bypasses the finally that calls this), so this runs only on success.
  let teardown: ExitPath;
  try {
    teardown = await exitPath();
  } catch (loadError) {
    // T13159: the command succeeded, but an upgrade removed the teardown
    // code mid-run. Keep the command's exit code; a hard exit releases the
    // handles the teardown would have closed. Any other load error prints
    // as itself.
    process.stderr.write(exitPathLoadFailureNotice(loadError, CLI_VERSION));
    process.exit(process.exitCode ?? 0);
  }
  const { shutdownCliRuntime, armExitBackstop, formatShutdownOutcomes } = teardown;
  const outcomes = await shutdownCliRuntime();
  // Preserve assessed failures, cancellation, and unstarted-resource reasons.
  // Registry settlement alone does not certify individual producer success.
  const diagnostics = formatShutdownOutcomes(outcomes);
  if (diagnostics) process.stderr.write(diagnostics);

  // Last resort. The timer is unref'd, so a process that drains promptly
  // exits on its own and never reaches this — the "drain, then exit"
  // contract (ADR-039 / T9633) is preserved for the common case.
  //
  // It is NOT true that only leaks reach it: an unref'd timer still fires
  // when the loop is alive for any reason at that moment, including
  // legitimate unawaited work such as the fire-and-forget BRAIN embedding
  // scheduled by `cleo memory observe`, whose first call loads a ~22 MB
  // model. The backstop's stderr line therefore says what was abandoned
  // and how to recover it, rather than asserting the process was idle.
  armExitBackstop();
}

/**
 * One-shot maintenance tasks that must run before the first real command but
 * are skippable for help/version invocations. Exported so the startup-migration
 * test suite can await this directly (the module-level `void startCli()` below
 * doesn't await it, so test code can't observe completion via `await import`).
 *
 * @remarks
 * Every CORE symbol used here is dynamically imported so callers on the fast
 * path (`--version`, `--help`, `-V`, `-h`, no-args) never trigger the
 * 2018-line `@cleocode/core/internal` barrel and its 406-export transitive
 * dependency tree.
 *
 * ### DB-open audit (T9029)
 *
 * UNIVERSAL steps (must precede every command):
 *   - Legacy file cleanup (T304/T307) — stat()-only, no DB open
 *   - T310 signaldock→conduit migration check — file-existence check only
 *   - Global-salt validation — reads machine-key file, no SQLite open
 *
 * DB-specific steps moved OUT of startup maintenance (T9029):
 *   - ensureConduitDb — deferred to commands that need conduit.db
 *   - ensureGlobalAgentRegistryDb — deferred to commands that need signaldock.db
 *
 * Both functions are already called by their respective consumers (agent.ts,
 * migrate-agents-v2.ts, init.ts, upgrade.ts, agent-registry-accessor.ts)
 * on the first DB access. Removing them from startup means `cleo find`,
 * `cleo show`, `cleo next`, and all memory commands no longer pay the cost
 * of opening two additional SQLite databases they never use.
 */
/**
 * Start the pino file logger (`.cleo/<logging.filePath>`, default
 * `.cleo/logs/cleo.*.log`) for this process (T14605) through core's
 * `startProjectFileLogger`, which reports its own failures on stderr.
 * Outside a project nothing starts and `getLogger()` keeps its stderr warn
 * fallback. Every module it loads is already on the command path (gate 39).
 * Never throws: logging must not fail a command, but a failure is visible
 * unless `--quiet` asked for a silent stderr.
 *
 * @param quiet - `--quiet` was passed: write no failure line.
 */
async function startCliFileLogger(quiet: boolean): Promise<void> {
  try {
    const { startProjectFileLogger } = await import('@cleocode/core/logger');
    await startProjectFileLogger();
  } catch (error) {
    if (quiet) return;
    process.stderr.write(
      `[cleo] File logger not started: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** Commands that start the lazy merge sweep (T14101): the ones agents already run. */
const MERGE_SWEEP_COMMANDS = new Set(['briefing', 'next', 'current', 'show', 'release']);

/**
 * Lazy merge sweep (T14101): when an agent runs briefing, next, current, show
 * or release in a project that takes merged CI as evidence
 * (`evidence.ciSatisfies`), claim the sweep (atomic, at most every 5 minutes)
 * and run `cleo done --from-merge all` in a detached child that exits within
 * 2 minutes, so merged PRs close their tasks even when the daemon is down.
 * Never in CI, under vitest, or without `gh` credentials; never from a CLI
 * built in a worktree, nor for `release` run from a worktree (T14168). The merge-close
 * module loads only past the project-context check, so read commands in a
 * project without the opt-in load nothing new. Never throws.
 *
 * @param command - The command being run.
 */
async function maybeSpawnMergeSweep(command: string | undefined): Promise<void> {
  if (!MERGE_SWEEP_COMMANDS.has(command ?? '')) return;
  try {
    const { getProjectRoot, resolveStoreOwnerRoot } = await import('@cleocode/core/project-scope');
    // T15505: a worktree's own checkout may lack the context file; its owner has it.
    const root = resolveStoreOwnerRoot(getProjectRoot());
    // Cheap check first: a project that does not take merged CI as evidence (and every startup
    // probe) never loads the sweep start module (the startup-graph budget counts it).
    const context = JSON.parse(
      readFileSync(join(root, '.cleo', 'project-context.json'), 'utf-8'),
    ) as { evidence?: { ciSatisfies?: unknown } };
    if (context.evidence?.ciSatisfies !== true) return;
    const { startMergeSweep } = await import('./merge-sweep-spawn.js');
    await startMergeSweep(root, { throttled: true, command: command ?? '' });
  } catch {
    // Never break the command over a background sweep.
  }
}

/**
 * Lazy worktree census (T14275): when an agent runs briefing, next, current or
 * show, claim the machine's daily census (atomic, at most once per 24 h) and
 * run a bounded detached census, automatically removing this project's
 * proven-redundant worktrees and retaining every branch. Never in CI, under
 * vitest, in a process git started (T14189), from a CLI built in a worktree
 * (T14168), or while another census holds its lock (the child skips). Never
 * throws.
 *
 * @param command - The command being run.
 */
async function maybeSpawnCensus(command: string | undefined): Promise<void> {
  if (!MERGE_SWEEP_COMMANDS.has(command ?? '') || command === 'release') return;
  // Cheap first: CI and vitest never load the census module (the built-CLI
  // startup probes run with CI set, gate 39).
  if (process.env['CI'] === 'true' || process.env['VITEST'] !== undefined) return;
  try {
    // T15525: the non-release sweep guard only checks build provenance.
    // Do it before loading the census and merge modules on every agent read.
    const { devBuildWorktree } = await import('@cleocode/core/store/worktree-build-guard');
    if (devBuildWorktree() !== null) return;
    const { censusSpawnAllowed, startLazyCensus } = await import('@cleocode/core/hygiene/census');
    if (!censusSpawnAllowed(process.env)) return;
    const { mergeSweepChildEnv } = await import('@cleocode/core/tasks/merge-close.js');
    // Skips while a census holds its lock or today's run is claimed; the child
    // is bounded (niced, a wall-clock budget, a partial record) and exits.
    const { getProjectRoot } = await import('@cleocode/core/project-scope');
    startLazyCensus(mergeSweepChildEnv(process.env), { projectRoot: getProjectRoot() });
  } catch {
    // Never break the command over a background census.
  }
}

export async function runStartupMaintenance(): Promise<void> {
  // Narrow CORE modules, never the `@cleocode/core/internal` barrel (T13126):
  // this runs before every real command, read verbs included.
  const [
    {
      detectAndRemoveLegacyGlobalFiles,
      detectAndRemoveStrayProjectNexus,
      isCleanupMarkerSet,
      setCleanupMarker,
    },
    { getGlobalSalt, validateGlobalSalt },
    { getLogger },
    { getProjectRoot, isMissingProjectError },
    { migrateSignaldockToConduit, needsSignaldockToConduitMigration },
  ] = await Promise.all([
    import('@cleocode/core/store/cleanup-legacy'),
    import('@cleocode/core/store/global-salt'),
    import('@cleocode/core/logger'),
    import('@cleocode/core/project-scope'),
    import('@cleocode/core/store/migrate-signaldock-to-conduit'),
  ]);

  // ---------------------------------------------------------------------------
  // One-shot legacy cleanup gated by a per-version marker file (T9028).
  //
  // detectAndRemoveLegacyGlobalFiles + detectAndRemoveStrayProjectNexus perform
  // stat() calls on every invocation even when there is nothing left to clean.
  // The marker file ~/.cleo/.cleanup-{version}-{projectHash} lets us skip both
  // functions entirely after the first successful sweep per code version.
  //
  // New releases get a new marker name → sweep re-runs exactly once on upgrade.
  // ---------------------------------------------------------------------------
  let projectRootForCleanup = '';
  try {
    projectRootForCleanup = getProjectRoot();
  } catch {
    // E_NO_PROJECT: global command with no project context — use empty string
    // (produces a stable hash that covers the global-only cleanup path).
  }

  if (!isCleanupMarkerSet(CLI_VERSION, projectRootForCleanup)) {
    // One-shot idempotent cleanup of legacy global-tier files (T304 / ADR-036).
    try {
      detectAndRemoveLegacyGlobalFiles();
    } catch {
      // Non-fatal: legacy cleanup must never break the CLI startup path.
    }

    // One-shot cleanup of stray project-tier nexus.db (T307 / ADR-036).
    try {
      if (projectRootForCleanup) {
        detectAndRemoveStrayProjectNexus(projectRootForCleanup);
      }
    } catch {
      // Non-fatal: stray-nexus cleanup must never break the CLI startup path.
    }

    // Mark this version + project as swept so subsequent invocations skip
    // the stat()-heavy scan entirely.
    setCleanupMarker(CLI_VERSION, projectRootForCleanup);
  }

  // ---------------------------------------------------------------------------
  // T310 startup sequence (spec §4.6) — runs AFTER cleanups and BEFORE any DB
  // accessor is called so the first command sees the new topology. All steps
  // are non-fatal: errors are logged and CLI continues normally.
  // ---------------------------------------------------------------------------
  const _startupLog = getLogger('cli-startup');

  // Step 2: One-shot T310 signaldock → conduit migration (T358 / ADR-037 §8).
  // Skip during `cleo init` itself — init creates the project structure, so
  // expecting a project root here would always fail and emit a noisy
  // "Run cleo init at <path>" WARN. Init handles its own setup.
  const isInitInvocation = process.argv.slice(2).some((a) => a === 'init');
  if (!isInitInvocation) {
    try {
      const _projectRootForMigration = getProjectRoot();
      if (needsSignaldockToConduitMigration(_projectRootForMigration)) {
        const migrationResult = await migrateSignaldockToConduit(_projectRootForMigration);
        if (migrationResult.status === 'failed') {
          _startupLog.error(
            { errors: migrationResult.errors, projectRoot: _projectRootForMigration },
            'T310 migration: signaldock → conduit failed — CLI continues, run `cleo doctor` to diagnose',
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // No project here (a project-independent command such as `decide`,
      // `login` or `setup` run outside any project, or an uninitialised one)
      // means "nothing to migrate", not a failure: debug only (T12733).
      if (isMissingProjectError(err)) {
        _startupLog.debug({ error: msg }, 'T310 migration startup check: no project, skipped');
      } else {
        _startupLog.warn(
          { error: msg },
          'T310 migration startup check threw unexpectedly — CLI continues',
        );
      }
    }
  }

  // Steps 3 + 4 REMOVED (T9029: deferred DB opens).
  //
  // ensureConduitDb and ensureGlobalAgentRegistryDb previously ran here on every
  // non-fast-path invocation, opening two SQLite files even for commands that
  // never use them (e.g. cleo find, cleo show, cleo next, cleo memory find).
  //
  // Each DB is now opened lazily on first access by its own consumer:
  //   conduit.db      — agent.ts, migrate-agents-v2.ts, init.ts, upgrade.ts,
  //                     agent-registry-accessor.ts
  //   signaldock.db   — agent.ts, migrate-agents-v2.ts, agent-registry-store.ts
  //
  // If a new command needs one of these DBs it MUST call the appropriate
  // ensure* function before its first DB read/write, not rely on startup.

  // Step 5: Validate global-salt integrity and log 4-byte hex fingerprint.
  // This reads the machine-key file only; it does NOT open any SQLite DB.
  try {
    validateGlobalSalt();
    const salt = getGlobalSalt();
    const fingerprint = salt.subarray(0, 4).toString('hex');
    _startupLog.info({ fingerprint }, 'global-salt fingerprint');
  } catch (err) {
    _startupLog.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'T310 startup: validateGlobalSalt failed — CLI continues, run `cleo doctor` to diagnose',
    );
  }
}

// ---------------------------------------------------------------------------
// Worktree ALS bridge invocation (T1873 / ADR-041 §D3)
//
// `runWithWorktreeScopeFromEnv` from CORE is a 5-line passthrough when
// CLEO_WORKTREE_ROOT is unset. We inline that env check so the common case
// (no env var) avoids importing CORE altogether — the import alone costs
// seconds against a slow disk because @cleocode/core/internal is a barrel.
// ---------------------------------------------------------------------------
async function bootstrap(): Promise<void> {
  if (process.env['CLEO_WORKTREE_ROOT']) {
    const { runWithWorktreeScopeFromEnv } = await import('@cleocode/core/paths.js');
    runWithWorktreeScopeFromEnv(() => {
      void startCli();
    });
  } else {
    void startCli();
  }
}

// Refuse before the client commits to a warm dispatch. The daemon has
// already installed the caller's cwd, environment and process identity.
async function canRunWarmContext(): Promise<boolean> {
  const { runWithWorktreeScopeFromEnv } = await import('@cleocode/core/paths.js');
  return runWithWorktreeScopeFromEnv(async () => {
    const { isTelemetryEnabled } = await import('@cleocode/core/telemetry/index');
    if (isTelemetryEnabled()) return false;
    const { setCallerDirectory } = await import('@cleocode/core/sessions/terminal-identity');
    setCallerDirectory(process.cwd());
    const { canReadSessionPassively } = await import('@cleocode/core/store/session-store');
    const { getProjectRoot } = await import('@cleocode/core/project-scope');
    const { drainWarnings } = await import('@cleocode/core/output');
    drainWarnings(); // left by an earlier caller
    const passive = await canReadSessionPassively(getProjectRoot());
    // Some warnings are said once per process. Let the direct path say them.
    return !drainWarnings() && passive;
  });
}

/** Run an admitted request with the caller's identity and without per-process teardown. */
export async function runWarmCliRequest(
  deferUntilResponse?: WorktreeScope['deferUntilResponse'],
): Promise<void> {
  const { runWithWorktreeScopeFromEnv } = await import('@cleocode/core/paths.js');
  const { drainWarnings } = await import('@cleocode/core/output');
  const { noteCallerSession, resolveSessionIdFromEnv } = await import(
    '@cleocode/core/sessions/session-id'
  );
  // An earlier caller's late warning and resolved session are not this caller's.
  drainWarnings();
  noteCallerSession(resolveSessionIdFromEnv());
  warmRequest = deferUntilResponse ?? 'read';
  try {
    await runWithWorktreeScopeFromEnv(async () => {
      if (!deferUntilResponse) return startCli();
      const { captureProjectScope, getProjectRoot, worktreeScope } = await import(
        '@cleocode/core/project-scope'
      );
      const scope = captureProjectScope(getProjectRoot(), worktreeScope.getStore());
      // A prior request can leave a deferred embedding provider from another project.
      if (process.argv[2] === 'briefing') {
        const { clearEmbeddingProvider } = await import('@cleocode/core/memory/brain-embedding');
        clearEmbeddingProvider();
      }
      // A new process has no provider yet when `memory find` looks for one, and compares the
      // full-text index with its tables. One left by an earlier caller would change the hits.
      if (process.argv[2] === 'memory') {
        const [{ clearEmbeddingProvider }, { resetFts5Cache }] = await Promise.all([
          import('@cleocode/core/memory/brain-embedding'),
          import('@cleocode/core/memory/brain-search'),
        ]);
        clearEmbeddingProvider();
        resetFts5Cache();
      }
      await worktreeScope.run({ ...scope, deferUntilResponse }, startCli);
    });
  } finally {
    warmRequest = false;
  }
}

/**
 * Run the warm daemon in this process (T15090 prototype). Called by
 * `bin/warm-daemon.js`, which sets the daemon flag before importing this
 * module so that loading it runs no command.
 */
export async function startWarmDaemon(): Promise<void> {
  const { serveWarmDaemon } = await import('./warm/daemon.js');
  await serveWarmDaemon({
    version: CLI_VERSION,
    entryPath: fileURLToPath(import.meta.url),
    preflight: canRunWarmContext,
    run: runWarmCliRequest,
  });
}

/**
 * Supervise the warm daemon in this process under T15059 supervision (T15091).
 * Called by `bin/warm-daemon.js --supervise`.
 *
 * @param entry - Absolute path of `bin/warm-daemon.js`, which the supervisor runs as the daemon.
 */
export async function superviseWarmDaemon(entry: string): Promise<void> {
  const { runWarmSupervisor } = await import('./warm/supervisor.js');
  await runWarmSupervisor(entry);
}

// T15090: inside bin/warm-daemon.js the daemon runs one command per request.
if (!isWarmDaemonProcess()) void bootstrap();
