#!/usr/bin/env node
/**
 * T1138 / T11829 / T12115: entry point for the CLEO CLI.
 *
 * ## The shebang is `#!/usr/bin/env node` and MUST stay that way (T12115)
 *
 * Two Node flags would ideally be set before any JS runs: `--disable-warning`
 * (the node:sqlite ExperimentalWarning fires during ESM resolution) and
 * `--max-old-space-size` (a runaway invocation should throw a recoverable
 * single-process heap OOM rather than grow into a host-wide stall, T11829).
 *
 * `#!/usr/bin/env -S node --max-old-space-size=1536 …` looks like the clean way
 * to get both in one process, and it was tried here. **It breaks the CLI
 * completely on musl/BusyBox systems.** Measured 2026-09-12 against the
 * official `node:22-alpine` image, where `/usr/bin/env` is a symlink to
 * `/bin/busybox`:
 *
 *     $ ./dashS.js
 *     /usr/bin/env: unrecognized option: S
 *     Usage: env [-i0] [-u NAME]... [-] [NAME=VALUE]... [PROG ARGS]
 *     exit=1
 *
 * BusyBox 1.37.0 (2026-01-10) has no `-S`; only `-i`, `-0` and `-u`. The same
 * script with a plain `#!/usr/bin/env node` ran fine. This failure happens at
 * exec time, before a single byte of this file is parsed, so NO in-process
 * fallback can rescue it — `cleo` is simply unlaunchable. GNU coreutils (≥8.30)
 * and BSD/macOS both support `-S`, which is exactly what makes the trap
 * dangerous: it passes on the machines most maintainers test on.
 *
 * The `T929` gate in `src/cli/__tests__/bin-shebang.test.ts` pins the exact
 * first line and is what caught this. Do not relax it to accommodate flags.
 *
 * ## How the flags are applied instead
 *
 * If the heap cap is already in effect — an operator's `NODE_OPTIONS`, or our
 * own re-exec below — this process IS the CLI: one process, and signals reach
 * it directly. Otherwise we re-exec once with the flags.
 *
 * The re-exec is deliberately `spawn`, not the `execFileSync` this file used
 * before T12115. `execFileSync` blocks the shim's event loop, so a SIGTERM
 * delivered to the shim never reached the child; the child orphaned and kept
 * running. That is the mechanism behind the orphaned evidence-tool slot holders
 * in issue #1222 and the bare `exit 143` with no output in issue #1237. With
 * `spawn` plus the forwarders below, the child cannot outlive us.
 *
 * Re-exec costs a second node boot: T15058 measured cleo show at p50 1177 ms
 * through this shim against 1031 ms in one process. It stays as the fail-safe
 * that works on every platform (Windows, a skipped postinstall, `node
 * bin/cleo.js`).
 *
 * ## The installed launcher (T15072)
 *
 * On a POSIX install, postinstall (`./install-launcher.js`) rewrites the
 * installed copy's first line into a `#!/bin/sh` prelude that sources
 * `./launcher.sh`: sh starts node once with the cap, so the CLI lands in the
 * branch below that imports it in-process, and sh reports a heap abort as the
 * same E_CLI_ABORTED envelope. The prelude's second line is a JS string
 * statement plus a comment, so this file still runs under node unchanged.
 */

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWarmCommand } from './warm-commands.js';

/**
 * libuv thread-pool size for the CLI, unless the operator set one (T12348).
 *
 * Node's default is 4 threads, so at most four `fs` calls are ever in flight.
 * On a local disk that is invisible; on a FUSE mount each `stat` costs ~6 ms,
 * and `cleo nexus status` must stat every indexed file. Measured on this
 * repository's fuseblk mount (6,337 files, 1,118 directories): reading the
 * tree took 2,455 ms with 4 threads and 426 ms with 64; stat'ing the files,
 * 9,215 ms and 1,421 ms. Idle pool threads cost no CPU and only reserved stack.
 *
 * Must be set before anything submits work to the pool — the pool is created
 * on first use and never resized — so it is set here, before the re-exec and
 * before the in-process import; the child inherits it through the environment.
 *
 * T13122: it is the CLI's tuning, not its children's. The marker names the value
 * CLEO supplied, and the CLI removes both once its own pool exists
 * (`src/cli/lib/cli-threadpool-env.ts`), so a test runner and each of its
 * workers no longer start 64 pool threads apiece. An operator's own value
 * carries no marker and is inherited as before.
 */
const DEFAULT_UV_THREADPOOL_SIZE = '64';
const CLI_THREADPOOL_MARKER = 'CLEO_CLI_UV_THREADPOOL_SIZE';
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = DEFAULT_UV_THREADPOOL_SIZE;
  process.env[CLI_THREADPOOL_MARKER] = DEFAULT_UV_THREADPOOL_SIZE;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(__dirname, '../dist/cli/index.js');
const args = process.argv.slice(2);
/** `cleo --version`: reads no store, so it runs in this process, never in a child (T14856). */
const isVersionProbe = args.length === 1 && (args[0] === '--version' || args[0] === '-V');

// T14856: the V8 old-space cap is chosen from the host's RAM in ./heap-cap.js
// (a quarter of total RAM, 1536-4096 MB, shrinking under pressure but never
// below the old 1536 MB default). CLEO_MAX_OLD_SPACE_MB is an optional
// override, never a requirement. It is resolved only on the re-exec path below,
// so the per-command hook fast path loads nothing extra.

/**
 * Whether this process already runs under SOME deliberate old-space cap.
 *
 * Deliberately matches ANY `--max-old-space-size`, not our own value. An
 * operator who exports `NODE_OPTIONS=--max-old-space-size=4096` for a large
 * export has made an explicit choice, and re-execing to impose our 1536 MB
 * default would silently *lower* it — breaking the very command they raised it
 * for. This is the same rule `mergeNodeOptions()` applies in
 * `core/src/tasks/heavy-tool-env.ts`: an existing explicit value outranks our
 * default.
 *
 * Checks for the flag rather than inferring it from
 * `v8.getHeapStatistics().heap_size_limit`. V8 reports a limit ABOVE the
 * requested value by a ratio that is not constant — measured on Node 24:
 * `--max-old-space-size=1536` reports 1728 MB (×1.125) while `=777` reports
 * 969 MB (×1.247). Any tolerance wide enough for the second is nearly wide
 * enough to accept an uncapped process, so a threshold here would be a coin
 * flip. The flag is exact and covers both routes it can arrive by: our own
 * re-exec lands it in `execArgv`, an operator's setting in `NODE_OPTIONS`.
 */
function heapCapApplied() {
  const carriesCap = (argv) => argv.some((a) => a.startsWith('--max-old-space-size='));
  if (carriesCap(process.execArgv)) return true;
  return carriesCap((process.env.NODE_OPTIONS ?? '').split(/\s+/));
}

// Unsupported commands, a miss or a refusal take the direct path.
const warmClient =
  process.env.CLEO_WARM !== '0' && isWarmCommand(args)
    ? await import('./warm-client.js').catch(() => null)
    : null;
const warmExitCode = warmClient ? await warmClient.tryWarmCli(args) : null;

if (warmExitCode !== null) {
  process.exitCode = warmExitCode;
} else if (args[0] === 'goal' && args[1] === 'status' && (await goalStatusAnswered())) {
  // T15623: answered in this process, without the re-exec or the CLI bootstrap.
} else if (
  args[0] === 'hook' &&
  (args[1] === 'heavy-command' ||
    args[1] === 'ask-enforce' ||
    args[1] === 'stop' ||
    args[1] === 'session-end' ||
    args[1] === 'subagent-start' ||
    args[1] === 'side-file') &&
  !args.includes('--help') &&
  !args.includes('-h')
) {
  // T12983: `cleo hook heavy-command` runs before every shell command an agent
  // issues, so it skips the re-exec and the CLI bootstrap and loads only the
  // hook runtime (`cleo hook --help` still goes through the CLI). Hooks are
  // fail-open. Before an owner dialog exit 1 lets the shell open it with a warning (T16862).
  try {
    const { runHookCli } = await import(resolve(__dirname, '../dist/cli/hook-entry.js'));
    process.exitCode = await runHookCli(args.slice(1));
  } catch (err) {
    if (args[1] === 'ask-enforce' && args.includes('--park')) process.exitCode = 1;
    process.stderr.write(`[cleo hook] skipped: ${err instanceof Error ? err.message : err}\n`);
  }
} else if (args[0] === 'hook' && args[1] === 'run' && !args.includes('--help') && !args.includes('-h')) {
  // Project checks have their own adapter runtime; existing heavy-command is unchanged.
  try {
    const { runProjectHookCli } = await import(resolve(__dirname, '../dist/cli/project-hook-entry.js'));
    process.exitCode = await runProjectHookCli(args.slice(2));
  } catch {
    process.stderr.write('[cleo hook] project runner unavailable; operation allowed. Run cleo doctor hooks.\n');
    process.exitCode = 0;
  }
} else if (isVersionProbe || process.execArgv.some((a) => a.startsWith('--max-old-space-size='))) {
  // Our own re-exec child: single process, signals reach the CLI directly.
  // A `--version` probe also runs here: it reads no store, so it needs no
  // heap cap and no abort wrapper, and the packed-install smoke guards the
  // probe against spawning any child process (T14856).
  await import(cliPath);
} else if (heapCapApplied()) {
  // T14856: an operator's NODE_OPTIONS cap. Keep their cap (never lower it),
  // but still run the CLI as a child so a V8 heap abort is reported as the
  // E_CLI_ABORTED envelope with exit 1 instead of a bare SIGABRT / exit 134.
  await runCliChild([]);
} else {
  const { resolveHeapCapMb } = await import('./heap-cap.js');
  await runCliChild(['--max-old-space-size=' + resolveHeapCapMb().mb]);
}

/** Whether the goal-status fast path printed the answer; if not, the full CLI runs (T15623). */
async function goalStatusAnswered() {
  try {
    const entry = await import(resolve(__dirname, '../dist/cli/goal-status-entry.js'));
    return await entry.runGoalStatusFast(args.slice(2));
  } catch {
    return false;
  }
}

/**
 * Whether stdout is made for a shell variable (`--field`, or an `--output` that is no envelope):
 * a failure then leaves it empty (ADR-086 §2.2, T16627). launcher.sh and the native client agree.
 */
function scalarFormAsked() {
  const end = args.indexOf('--');
  const own = end === -1 ? args : args.slice(0, end);
  return own.some(
    (arg, i) =>
      /^--field(=|$)/.test(arg) ||
      /^--output=(id|table|count|silent)$/.test(own[i - 1] === '--output' ? `--output=${arg}` : arg),
  );
}

/**
 * Run the CLI in a child process and relay its exit. A child SIGABRT becomes
 * the typed E_CLI_ABORTED envelope (exit 1), never exit 134 (T14856).
 *
 * @param {string[]} capArgs - heap-cap flags for the child (empty: inherit NODE_OPTIONS).
 */
async function runCliChild(capArgs) {
  const heapCapMb = capArgs.length
    ? capArgs[0].split('=')[1]
    : ((process.env.NODE_OPTIONS ?? '').match(/--max-old-space-size=([0-9]+)/) ?? [])[1] ?? 'configured';
  const child = spawn(
    process.execPath,
    [...capArgs, '--disable-warning=ExperimentalWarning', cliPath, ...args],
    {
      stdio: 'inherit',
      cwd: process.cwd(),
      // T16024: this process hides the caller from the child when `ps` fails.
      env: { ...process.env, CLEO_LAUNCHER_PARENT: `${process.pid}:${process.ppid}` },
    },
  );
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (!child.killed) child.kill(signal);
    });
  }

  child.on('exit', (code, signal) => {
    // Reproduce the child's termination for our own caller: a signalled child
    // must not be reported as a clean exit 0.
    if (signal) {
      // T13325: V8's "Reached heap limit" is an abort() — no JS handler runs in
      // the CLI, so the shim is the last place a cause and a remedy can be
      // named. The child's own report, printed just above, says which abort.
      if (signal === 'SIGABRT') {
        // T14856: never hand an agent a bare SIGABRT / exit 134. Name the cause
        // and the next step in the same JSON envelope every other CLEO error
        // uses, and exit 1 (GENERAL_ERROR) so callers see a normal failure.
        const message =
          `the CLI process (pid ${child.pid}) aborted. If the output above reads "Reached heap limit", ` +
          `it exhausted its ${heapCapMb} MB V8 heap cap (chosen from this machine's RAM).`;
        const fix =
          'Run "cleo doctor" to check the project store size; if it reports a bloated store, ' +
          'run "cleo session archive" to move old session payloads out of the database ' +
          '(reversible with "cleo session archive-restore <file>"), then retry.';
        (scalarFormAsked() ? process.stderr : process.stdout).write(
          `${JSON.stringify({ success: false, error: { code: 1, codeName: 'E_CLI_ABORTED', message, fix, retryable: false } })}\n`,
        );
        process.stderr.write(`cleo: E_CLI_ABORTED: ${message} ${fix}\n`);
        process.exit(1);
        return;
      }
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });

  child.on('error', (err) => {
    process.stderr.write(`cleo: failed to start CLI: ${err.message}\n`);
    process.exit(1);
  });
}
