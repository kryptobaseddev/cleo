/**
 * Cross-platform PATH composition and executable lookup.
 *
 * `PATH` is `:`-delimited on POSIX and `;`-delimited on Windows, where the
 * variable is also commonly spelled `Path` and a bare command name resolves
 * through `PATHEXT` (`git` → `git.exe`, `cleo` → `cleo.cmd`). Building PATH as
 * `${dir}:${PATH}` on Windows fuses the new directory with the first real
 * entry, and splitting on `:` cuts every `C:\…` drive-letter entry in half, so
 * each helper here takes the platform explicitly (defaulting to the running
 * one) and joins with that platform's path module. Tests inject `win32` on
 * any host.
 *
 * Lookups are in-process filesystem probes — no `which`/`where` child — so
 * they behave identically on every OS and cost no process spawn.
 *
 * @task T12605
 */

import type { AsyncLocalStorage } from 'node:async_hooks';
import {
  type ExecFileSyncOptions,
  type ExecFileSyncOptionsWithStringEncoding,
  execFileSync,
  type StdioOptions,
} from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

/** Platform-injection options shared by the PATH helpers. */
export interface ExecPathOptions {
  /** Platform whose PATH rules apply. @defaultValue `process.platform` */
  platform?: NodeJS.Platform;
  /** Environment holding `PATH`/`Path` and `PATHEXT`. @defaultValue `process.env` */
  env?: NodeJS.ProcessEnv;
  /**
   * Predicate deciding whether a candidate file is runnable.
   * @defaultValue a regular file that is executable (POSIX) or exists (win32)
   */
  isExecutable?: (candidate: string) => boolean;
}

/** `PATHEXT` used on Windows when the variable is unset. */
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/**
 * Return the PATH list delimiter for a platform (`;` on win32, `:` elsewhere).
 *
 * @param platform - Target platform. @defaultValue `process.platform`
 * @returns The delimiter character.
 */
export function pathDelimiterFor(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? win32.delimiter : posix.delimiter;
}

/**
 * Return the environment key that holds the executable search path.
 *
 * Windows environment names are case-insensitive and the system spelling is
 * `Path`; writing a second `PATH` key beside it leaves the child with two
 * conflicting values. The existing key is reused whatever its case.
 *
 * @param env - Environment to inspect.
 * @param platform - Target platform. @defaultValue `process.platform`
 * @returns `PATH`, or the existing case-variant on win32.
 */
export function pathEnvKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

/**
 * Split a PATH value into its non-empty directory entries.
 *
 * @param value - Raw PATH value (may be undefined).
 * @param platform - Target platform. @defaultValue `process.platform`
 * @returns Directory entries in search order.
 * @example
 * ```ts
 * splitPathEnv('C:\\Windows;C:\\Git\\cmd', 'win32'); // ['C:\\Windows', 'C:\\Git\\cmd']
 * ```
 */
export function splitPathEnv(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return (value ?? '').split(pathDelimiterFor(platform)).filter(Boolean);
}

/**
 * Prepend a directory to a PATH value using the platform's delimiter.
 *
 * @param dir - Directory to search first.
 * @param currentPath - Existing PATH value (may be empty or undefined).
 * @param platform - Target platform. @defaultValue `process.platform`
 * @returns The composed PATH value; `dir` alone when `currentPath` is empty.
 * @example
 * ```ts
 * prependPathEntry('C:\\shim', 'C:\\Windows', 'win32'); // 'C:\\shim;C:\\Windows'
 * ```
 */
export function prependPathEntry(
  dir: string,
  currentPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  return currentPath ? `${dir}${pathDelimiterFor(platform)}${currentPath}` : dir;
}

/**
 * List the file names a bare command can resolve to on a platform.
 *
 * On win32 each `PATHEXT` extension is tried, and the bare name only when it
 * already carries one of those extensions. Elsewhere the name is used as-is.
 *
 * @param name - Command name, e.g. `git`.
 * @param opts - Platform and environment overrides.
 * @returns Candidate file names in resolution order.
 */
export function executableNames(name: string, opts: ExecPathOptions = {}): string[] {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return [name];
  const env = opts.env ?? process.env;
  const exts = (env[pathExtKey(env)] || DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const lower = name.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext))) return [name];
  return exts.map((ext) => `${name}${ext}`);
}

/**
 * Resolve a command to the absolute path the OS would run, or `null`.
 *
 * Honours the platform's PATH delimiter, the win32 `Path` spelling, and
 * `PATHEXT`. A name containing a path separator is checked directly rather
 * than searched for.
 *
 * @param name - Command name or path.
 * @param opts - Platform, environment and executability overrides.
 * @returns Absolute path of the first match, or `null`.
 * @example
 * ```ts
 * findOnPath('git'); // '/usr/bin/git' on Linux, 'C:\\Program Files\\Git\\cmd\\git.exe' on Windows
 * ```
 */
export function findOnPath(name: string, opts: ExecPathOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pathApi = platform === 'win32' ? win32 : posix;
  const isExecutable = opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform));
  const names = executableNames(name, { platform, env });

  const hasSeparator = platform === 'win32' ? /[\\/]/.test(name) : name.includes('/');
  const dirs = hasSeparator ? [''] : splitPathEnv(env[pathEnvKey(env, platform)], platform);
  for (const dir of dirs) {
    for (const candidateName of names) {
      const candidate = dir ? pathApi.join(dir, candidateName) : candidateName;
      if (isExecutable(candidate)) return pathApi.resolve(candidate);
    }
  }
  return null;
}

/** A shell command line resolved to an argv the platform can spawn. */
export interface ShellInvocation {
  /** Shell executable. */
  file: string;
  /** Arguments that make the shell run the command line once. */
  args: string[];
  /** Pass to `child_process` so cmd.exe receives the quoted line untouched. */
  windowsVerbatimArguments: boolean;
}

/**
 * Resolve how to run a shell command line on a platform.
 *
 * `/bin/sh -c` on POSIX; on win32 `%ComSpec%` (cmd.exe) with `/d /s /c` and
 * the line quoted verbatim — the same resolution Node applies for
 * `shell: true`, made explicit so every caller that runs user-authored
 * command strings (worktree hooks, release build commands) shares one
 * resolver and tests can pin the platform.
 *
 * @param command - Command line to run.
 * @param opts - Platform and environment overrides.
 * @returns The executable, its argv and the verbatim-arguments flag.
 * @example
 * ```ts
 * const sh = shellInvocation('pnpm build');
 * execFile(sh.file, sh.args, { windowsVerbatimArguments: sh.windowsVerbatimArguments });
 * ```
 */
export function shellInvocation(command: string, opts: ExecPathOptions = {}): ShellInvocation {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { file: '/bin/sh', args: ['-c', command], windowsVerbatimArguments: false };
  }
  const env = opts.env ?? process.env;
  const comSpecKey = Object.keys(env).find((key) => key.toUpperCase() === 'COMSPEC');
  const file = (comSpecKey && env[comSpecKey]) || 'cmd.exe';
  return { file, args: ['/d', '/s', '/c', `"${command}"`], windowsVerbatimArguments: true };
}

/** cmd.exe metacharacters; each is caret-escaped so cmd treats it literally. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote one argument for a `.cmd`/`.bat` target launched through cmd.exe.
 *
 * Two layers, as cmd parses the line and the batch file's program parses its
 * argv: MSVCRT quoting (backslashes before a quote doubled, the quote
 * escaped, the whole argument wrapped in quotes), then every cmd
 * metacharacter caret-escaped TWICE — cmd re-parses the line when it
 * dispatches a batch file, consuming one caret layer each pass. Because every
 * quote is escaped, cmd never sees a quoted region in which operators such as
 * `&` or `|` would be live. `%VAR%` expands before carets are processed, but
 * `%NAME^%` names a variable (`NAME^`) that is never defined, and an undefined
 * reference is left verbatim on a `cmd /c` line. This is the scheme `cross-spawn` uses against the BatBadBut class
 * (CVE-2024-27980).
 *
 * @param arg - Literal argument.
 * @returns The escaped token.
 * @throws When `arg` holds CR or LF: cmd.exe ends the command at a line
 *   break and no escape can carry one into a batch file.
 * @example
 * ```ts
 * quoteCmdArg('a b'); // '^^^"a^^^ b^^^"'
 * ```
 */
export function quoteCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg))
    throw new Error('E_UNSAFE_BATCH_ARG: a .cmd/.bat argument cannot contain a line break');
  const msvcrt = `"${escapeMsvcrt(arg)}"`;
  return msvcrt.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

/**
 * MSVCRT-escape an argument's body in ONE linear pass: a run of backslashes
 * is doubled when it precedes a quote (the quote itself is then escaped) or
 * the end of the argument, and kept as-is otherwise. The regex form
 * `/(\\*)"/g` is quadratic on long backslash runs — the ReDoS class of
 * cross-spawn's CVE-2024-21538 — and this input is untrusted prompt text.
 */
function escapeMsvcrt(arg: string): string {
  let out = '';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++;
      continue;
    }
    if (ch === '"') {
      out += `${'\\'.repeat(slashes * 2)}\\"`;
    } else {
      out += `${'\\'.repeat(slashes)}${ch}`;
    }
    slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2);
}

/** An executable plus argv, resolved for `child_process.spawn` on a platform. */
export interface SpawnInvocation {
  /** File to spawn. */
  file: string;
  /** Arguments to pass. */
  args: string[];
  /** Pass through to `spawn` — `true` only for the cmd.exe batch form. */
  windowsVerbatimArguments: boolean;
}

/**
 * Resolve how to spawn `command args` without a shell on any platform.
 *
 * POSIX: returned unchanged. win32: the command is resolved to the absolute
 * path {@link findOnPath} finds, because Node's own lookup tries only `.exe`
 * and `.com`. A `.cmd`/`.bat` target (every npm-installed CLI) cannot be
 * spawned directly — Node refuses since CVE-2024-27980 — so it is launched
 * through `%ComSpec% /d /s /c` with every token escaped by {@link quoteCmdArg}.
 *
 * @param command - Command name or path.
 * @param args - Literal arguments.
 * @param opts - Platform and environment overrides.
 * @returns The spawnable invocation.
 * @throws When a batch-file argument contains a line break (see {@link quoteCmdArg}).
 * @example
 * ```ts
 * const inv = resolveSpawnInvocation('codex', ['--full-auto', promptFile]);
 * spawn(inv.file, inv.args, { windowsVerbatimArguments: inv.windowsVerbatimArguments });
 * ```
 */
export function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
  opts: ExecPathOptions = {},
): SpawnInvocation {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    return { file: command, args: [...args], windowsVerbatimArguments: false };
  }
  const resolved = findOnPath(command, opts) ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) {
    return { file: resolved, args: [...args], windowsVerbatimArguments: false };
  }
  const line = [resolved.replace(CMD_META, '^$1'), ...args.map(quoteCmdArg)].join(' ');
  const shell = shellInvocation(line, opts);
  return { file: shell.file, args: shell.args, windowsVerbatimArguments: true };
}

/** Environment key for `PATHEXT`, matched case-insensitively. */
function pathExtKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATHEXT') ?? 'PATHEXT';
}

/** A regular file that the current user may execute (existence alone on win32). */
function defaultIsExecutable(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== 'win32') accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Upper bound on a synchronous child that names no timeout of its own, in ms
 * (T14670). Long enough for a slow `git fetch`; finite, so no child can hold
 * the main thread forever.
 */
export const BOUNDED_EXEC_DEFAULT_TIMEOUT_MS = 600_000;

/**
 * Environment that keeps `gh` and `git` non-interactive (T14670): no pager
 * (a pager is a grandchild that holds stdout open), no colour, no prompt.
 */
export const NON_INTERACTIVE_EXEC_ENV: Readonly<Record<string, string>> = {
  GH_PAGER: 'cat',
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  NO_COLOR: '1',
  GH_PROMPT_DISABLED: '1',
  GIT_TERMINAL_PROMPT: '0',
};

/** The option fields {@link boundedExecOptions} sets; both sync exec option types have them. */
interface BoundableExecOptions {
  timeout?: number;
  killSignal?: NodeJS.Signals | number;
  env?: NodeJS.ProcessEnv;
  /** Named so a literal `encoding` keeps its type (the `execFileSync` overloads key on it). */
  encoding?: BufferEncoding | 'buffer' | null;
  /** Named so a literal `stdio` tuple is typed as stdio, not `string[]`. */
  stdio?: StdioOptions;
}

/** What {@link boundedExecOptions} returns with no options: no `encoding`, so a Buffer result stays typed as one. */
export interface BoundedExecDefaults {
  /** {@link BOUNDED_EXEC_DEFAULT_TIMEOUT_MS}. */
  timeout: number;
  /** SIGKILL. */
  killSignal: NodeJS.Signals | number;
  /** `process.env` plus {@link NON_INTERACTIVE_EXEC_ENV}. */
  env: NodeJS.ProcessEnv;
}

/**
 * Options for a synchronous `execFileSync`/`spawnSync` of `gh`, `git` or `ps`
 * that cannot block the main thread past its timeout (T14670).
 *
 * A sync exec's timeout sends `killSignal` (default SIGTERM) to the direct
 * child only, then waits for that child to exit. A child that ignores or
 * outlives SIGTERM (a `gh` or `git` stuck behind a credential helper, a shim
 * that traps the signal) keeps the main thread blocked for as long as it
 * lives: no libuv loop runs, so finished async children stay defunct and no
 * JS signal listener runs. SIGKILL cannot be ignored, and once the child is
 * gone the sync runner closes its pipe ends and returns, even when a
 * grandchild still holds stdout open. A sync exec cannot kill a process group
 * (`spawnSync` has no group option), so such a grandchild is orphaned, not
 * waited on.
 *
 * Sets `killSignal: 'SIGKILL'` and a {@link BOUNDED_EXEC_DEFAULT_TIMEOUT_MS}
 * timeout unless the caller names its own, and adds
 * {@link NON_INTERACTIVE_EXEC_ENV} over the caller's environment (or
 * `process.env`).
 *
 * @param options - The caller's options (unchanged otherwise).
 * @returns The bounded options, the same type the caller passed.
 * @example
 * ```ts
 * execFileSync('gh', ['pr', 'view', '1'], boundedExecOptions({ encoding: 'utf-8', timeout: 60_000 }));
 * ```
 * @task T14670
 */
export function boundedExecOptions(): BoundedExecDefaults;
export function boundedExecOptions<T extends BoundableExecOptions>(options: T): T;
export function boundedExecOptions<T extends BoundableExecOptions>(
  options?: T,
): T | BoundedExecDefaults {
  const bounded: BoundedExecDefaults = {
    ...options,
    timeout: options?.timeout ?? BOUNDED_EXEC_DEFAULT_TIMEOUT_MS,
    killSignal: options?.killSignal ?? 'SIGKILL',
    env: { ...(options?.env ?? process.env), ...NON_INTERACTIVE_EXEC_ENV },
  };
  return options === undefined ? bounded : ({ ...options, ...bounded } as T);
}

/** How long a timed-out command gets between SIGTERM and SIGKILL in {@link gracefulKillExec} (T14676). */
export const GRACEFUL_KILL_GRACE_MS = 5_000;

/** Exit status {@link gracefulKillExec}'s supervisor returns when the command timed out (as coreutils `timeout`). */
export const GRACEFUL_KILL_TIMEOUT_STATUS = 124;

/** Extra time the outer exec gives the supervisor past timeout + grace before it SIGKILLs the supervisor. */
const SUPERVISOR_MARGIN_MS = 5_000;

/** Environment variables that carry the timeout and grace to the supervisor (removed before the command runs). */
const SUPERVISOR_TIMEOUT_ENV = 'CLEO_GRACEFUL_TIMEOUT_MS';
const SUPERVISOR_GRACE_ENV = 'CLEO_GRACEFUL_GRACE_MS';

/**
 * The supervisor `node -e` runs: spawn the command on the inherited stdio,
 * SIGTERM it at the timeout, SIGKILL it after the grace, and exit with its
 * status, {@link GRACEFUL_KILL_TIMEOUT_STATUS} when it timed out, or by the
 * same signal (else `128 + n`) when something else killed it. One line, so
 * {@link execGitSync} can cut it out of an error message.
 */
const SUPERVISOR_SCRIPT = [
  'const [cmd, ...a] = process.argv.slice(1);',
  `const t = Number(process.env.${SUPERVISOR_TIMEOUT_ENV}); const g = Number(process.env.${SUPERVISOR_GRACE_ENV});`,
  `const env = { ...process.env }; delete env.${SUPERVISOR_TIMEOUT_ENV}; delete env.${SUPERVISOR_GRACE_ENV};`,
  "const c = require('node:child_process').spawn(cmd, a, { stdio: 'inherit', env });",
  'let late = false;',
  "const timer = setTimeout(() => { late = true; c.kill('SIGTERM'); setTimeout(() => c.kill('SIGKILL'), g); }, t);",
  "c.on('error', (e) => { process.stderr.write(e.message + '\\n'); process.exit(127); });",
  "c.on('exit', (code, signal) => { clearTimeout(timer);",
  `if (late) { process.stderr.write(cmd + ' timed out after ' + t + 'ms\\n'); process.exit(${GRACEFUL_KILL_TIMEOUT_STATUS}); }`,
  "if (signal) { process.stderr.write(cmd + ' was killed by ' + signal + '\\n');",
  "const n = require('node:os').constants.signals[signal] || 0; process.kill(process.pid, signal); setTimeout(() => process.exit(128 + n), 100); return; }",
  'process.exit(code ?? 1); });',
].join(' ');

/**
 * A bounded sync exec of a command that writes a lockfile (a git write:
 * `worktree add`, `branch -D`/`-m`, `tag -d`, `revert`), which on timeout
 * gets SIGTERM, a grace period, then SIGKILL (T14676).
 *
 * {@link boundedExecOptions} SIGKILLs at the timeout, which skips git's own
 * signal handler that removes `.git/index.lock` and ref locks, so the next
 * git call in that repository fails with "File exists". A sync exec can send
 * only one signal, so this runs the command under a small `node` supervisor
 * that sends SIGTERM at the timeout and SIGKILL `graceMs` later; the outer
 * exec stays bounded by {@link boundedExecOptions} (timeout + grace + margin)
 * in case the supervisor itself wedges. A supervisor timeout exits
 * {@link GRACEFUL_KILL_TIMEOUT_STATUS}; a command killed by another signal
 * kills the supervisor with that signal. The supervisor costs one `node`
 * start (~90 ms), so git callers go through {@link execGitSync} or
 * {@link boundedGitExec}, which use it for writes only. A timeout of `0` (no
 * timeout) runs the command directly.
 *
 * @param command - The command (e.g. `git`).
 * @param args - Its arguments.
 * @param options - The caller's exec options; `timeout` defaults to {@link BOUNDED_EXEC_DEFAULT_TIMEOUT_MS}.
 * @param graceMs - Time between SIGTERM and SIGKILL. @defaultValue {@link GRACEFUL_KILL_GRACE_MS}
 * @returns The file, arguments and options to pass to `execFileSync`/`spawnSync`.
 * @example
 * ```ts
 * execFileSync(...gracefulKillExec('git', ['tag', '-d', tag], { cwd, encoding: 'utf-8', timeout: 60_000 }));
 * ```
 * @task T14676
 */
export function gracefulKillExec<T extends BoundableExecOptions>(
  command: string,
  args: readonly string[],
  options: T,
  graceMs: number = GRACEFUL_KILL_GRACE_MS,
): [string, string[], T] {
  const timeout = options.timeout ?? BOUNDED_EXEC_DEFAULT_TIMEOUT_MS;
  if (timeout <= 0) return [command, [...args], boundedExecOptions(options)];
  return [
    process.execPath,
    ['-e', SUPERVISOR_SCRIPT, command, ...args],
    boundedExecOptions({
      ...options,
      timeout: timeout + graceMs + SUPERVISOR_MARGIN_MS,
      env: {
        ...(options.env ?? process.env),
        [SUPERVISOR_TIMEOUT_ENV]: String(timeout),
        [SUPERVISOR_GRACE_ENV]: String(graceMs),
      },
    }),
  ];
}

/** Git verbs that never take a lockfile (optional index refreshes are off; see {@link boundedGitExec}). */
const GIT_READ_VERBS: ReadonlySet<string> = new Set([
  'archive',
  'blame',
  'cat-file',
  'check-attr',
  'check-ignore',
  'check-ref-format',
  'cherry',
  'count-objects',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'for-each-ref',
  'fsck',
  'grep',
  'hash-object',
  'help',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'merge-base',
  'merge-tree',
  'name-rev',
  'patch-id',
  'range-diff',
  'rev-list',
  'rev-parse',
  'shortlog',
  'show',
  'show-branch',
  'show-ref',
  'status',
  'var',
  'verify-commit',
  'verify-tag',
  'version',
  'whatchanged',
]);

/** Global git options that take a separate value (`git -C <dir> …`). */
const GIT_GLOBAL_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
]);

/**
 * Whether a git invocation may write a lockfile (`index.lock`, a ref lock,
 * `config.lock`, `packed-refs.lock`), so a timeout must give git SIGTERM
 * before SIGKILL (T14676).
 *
 * A verb in a fixed read-only list, or the listing form of a mixed verb
 * (`branch --list`, `tag -l`, `worktree list`, `config --get`,
 * `symbolic-ref <name>`, `stash list`, …), is a read; a delete, rename or
 * create flag beside a list flag (`branch -D -a x`) still writes. Anything else,
 * including an unknown verb, is a write: misreading a read costs one
 * `node` start, misreading a write leaves a lock.
 *
 * @param args - Git arguments, without `git`.
 * @returns True when the invocation may write a lockfile.
 * @example
 * ```ts
 * isGitWriteInvocation(['branch', '-D', 'x']); // true
 * isGitWriteInvocation(['-C', dir, 'worktree', 'list', '--porcelain']); // false
 * ```
 * @task T14676
 */
export function isGitWriteInvocation(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    i += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(args[i] ?? '') ? 2 : 1;
  }
  const verb = args[i];
  if (verb === undefined) return false; // `git --version`, `git --exec-path`
  if (GIT_READ_VERBS.has(verb)) return false;
  const rest = args.slice(i + 1);
  const has = (...flags: string[]): boolean =>
    rest.some((a) => flags.some((f) => a === f || (f.startsWith('--') && a.startsWith(`${f}=`))));
  const positionals = rest.filter((a) => !a.startsWith('-'));
  const sub = positionals[0];
  switch (verb) {
    case 'branch':
      // A delete, rename, copy or upstream flag writes even beside a list flag (`branch -d -r x`).
      if (
        has(
          '-d',
          '-D',
          '--delete',
          '-m',
          '-M',
          '--move',
          '-c',
          '-C',
          '--copy',
          '-f',
          '--force',
          '-u',
          '--set-upstream-to',
          '--unset-upstream',
          '--edit-description',
        )
      )
        return true;
      return !(
        rest.length === 0 ||
        has(
          '--list',
          '-l',
          '--show-current',
          '-a',
          '--all',
          '-r',
          '--remotes',
          '-v',
          '-vv',
          '--verbose',
          '--contains',
          '--no-contains',
          '--merged',
          '--no-merged',
          '--points-at',
          '--format',
        )
      );
    case 'tag':
      // A delete or create flag writes even beside a list flag (`tag -d v1 -n`).
      if (
        has(
          '-d',
          '--delete',
          '-a',
          '--annotate',
          '-s',
          '--sign',
          '-u',
          '--local-user',
          '-f',
          '--force',
          '-m',
          '--message',
          '-F',
          '--file',
        )
      )
        return true;
      return !(
        rest.length === 0 ||
        has(
          '-l',
          '--list',
          '-n',
          '--contains',
          '--no-contains',
          '--merged',
          '--no-merged',
          '--points-at',
          '--format',
        )
      );
    case 'worktree':
      return sub !== 'list';
    case 'config':
      if (sub === 'get' || sub === 'list') return false;
      if (
        has(
          '--get',
          '--get-all',
          '--get-regexp',
          '--get-urlmatch',
          '--get-color',
          '--get-colorbool',
          '--list',
          '-l',
        )
      )
        return false;
      return !(
        positionals.length === 1 &&
        !has(
          '--unset',
          '--unset-all',
          '--add',
          '--replace-all',
          '--remove-section',
          '--rename-section',
          '-e',
          '--edit',
        )
      );
    case 'symbolic-ref':
      return has('-d', '--delete') || positionals.length >= 2;
    case 'remote':
      return !(sub === undefined || sub === 'show' || sub === 'get-url');
    case 'stash':
      return !(sub === 'list' || sub === 'show');
    case 'sparse-checkout':
      return sub !== 'list';
    case 'notes':
      return !(sub === undefined || sub === 'list' || sub === 'show');
    case 'reflog':
      return sub === 'expire' || sub === 'delete';
    case 'push':
      return !has('--dry-run', '-n');
    default:
      return true;
  }
}

/**
 * The file, arguments and options for a bounded sync git exec (T14676): a
 * write ({@link isGitWriteInvocation}) runs under {@link gracefulKillExec}, a
 * read runs `git` directly with {@link boundedExecOptions} and
 * `GIT_OPTIONAL_LOCKS=0`, so a read never takes the opportunistic
 * `index.lock` a `git status` or `git diff` refresh would.
 *
 * Pass the result to `spawnSync`; for `execFileSync` use {@link execGitSync},
 * which also names the git command in a failure.
 *
 * @param args - Git arguments, without `git`.
 * @param options - The caller's exec options.
 * @returns The file, arguments and options to pass to `spawnSync`.
 * @task T14676
 */
export function boundedGitExec<T extends BoundableExecOptions>(
  args: readonly string[],
  options: T,
): [string, string[], T] {
  if (isGitWriteInvocation(args)) {
    clearQueryCache();
    return gracefulKillExec('git', args, options);
  }
  return [
    'git',
    [...args],
    boundedExecOptions({
      ...options,
      env: { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: '0' },
    }),
  ];
}

/**
 * Restate a failed {@link boundedGitExec} run as the git command: cut the
 * supervisor out of `message`, and set `code: 'ETIMEDOUT'` when the
 * supervisor timed the command out, so timeout checks read it like a
 * direct exec's deadline.
 *
 * @param err - The error `execFileSync` threw.
 * @returns The same error.
 */
function asGitError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const supervisor = `${process.execPath} -e ${SUPERVISOR_SCRIPT} `;
  if (!err.message.includes(supervisor)) return err;
  err.message = err.message.replace(supervisor, '');
  const e = err as Error & { code?: string; status?: number | null };
  if (e.status === GRACEFUL_KILL_TIMEOUT_STATUS && e.code === undefined) e.code = 'ETIMEDOUT';
  return err;
}

/**
 * `execFileSync('git', args, options)`, bounded by {@link boundedGitExec}: a
 * timed-out write gets SIGTERM, a grace period, then SIGKILL, so git removes
 * its own locks (T14676). A failure names the git command (never the
 * supervisor), and a supervisor timeout carries `code: 'ETIMEDOUT'`.
 *
 * @param args - Git arguments, without `git`.
 * @param options - The caller's `execFileSync` options.
 * @returns What `execFileSync` returns for those options.
 * @throws The `execFileSync` error when git fails or times out.
 * @example
 * ```ts
 * execGitSync(['branch', '-D', branch], { cwd, encoding: 'utf-8', timeout: 60_000 });
 * ```
 * @task T14676
 */
export function execGitSync(
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
): string;
export function execGitSync(
  args: readonly string[],
  options?: ExecFileSyncOptions,
): string | Buffer;
export function execGitSync(
  args: readonly string[],
  options: ExecFileSyncOptions = {},
): string | Buffer {
  try {
    const [file, argv, opts] = boundedGitExec(args, options);
    if (file === 'git' && (opts.encoding === 'utf-8' || opts.encoding === 'utf8')) {
      return execQuerySync(file, argv, { ...opts, encoding: opts.encoding });
    }
    return execFileSync(file, argv, opts);
  } catch (err) {
    throw asGitError(err);
  }
}

type QueryAnswer = string | Error | Promise<string | null>;
interface QueryScope {
  answers: Map<string, QueryAnswer>;
  ghOnly: boolean;
  /** When each shared `gh` answer was read (ms). */
  readAt: Map<string, number>;
  /** What {@link forgetGhAnswers} already dropped once. */
  forgotten: Set<string>;
}
/** How long an operation that also writes may share one `gh` answer: a check can turn red (T16533). */
const GH_ANSWER_MAX_AGE_MS = 2 * 60_000;
/** A run or job that has not finished, in any shape `gh` prints it. */
const UNFINISHED_RUN = /"status":\s*"(?:queued|in_progress|pending|waiting|requested)"/i;
let queryScope: AsyncLocalStorage<QueryScope> | undefined;

function sharedAnswers(file: 'git' | 'gh'): Map<string, QueryAnswer> | undefined {
  const scope = queryScope?.getStore();
  return scope && (file === 'gh' || !scope.ghOnly) ? scope.answers : undefined;
}

/**
 * Share read-only Git and GitHub answers for one command, including nested plans.
 * @remarks Outside this scope even a warm process reads the checkout afresh.
 * With `only: 'gh'` (an operation that also writes, T16533) every Git read stays
 * fresh, and a `gh` read that failed, names an unfinished run or is two minutes old is
 * asked again.
 *
 * @typeParam T - Result of the operation.
 * @param read - Plan, resume or merge sweep operation.
 * @param opts - `only: 'gh'` shares GitHub answers alone.
 * @returns The operation's result.
 * @example
 * ```ts
 * await withQueryCache(() => planTaskDone(taskId));
 * ```
 */
export function withQueryCache<T>(read: () => Promise<T>, opts: { only?: 'gh' } = {}): Promise<T> {
  queryScope ??= new (process.getBuiltinModule('node:async_hooks').AsyncLocalStorage)();
  const ghOnly = opts.only === 'gh';
  const outer = queryScope.getStore();
  if (outer && (outer.ghOnly || !ghOnly)) return read();
  return queryScope.run(
    { answers: new Map(), ghOnly, readAt: new Map(), forgotten: new Set() },
    read,
  );
}

function queryKey(
  file: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  // A hook's ambient GIT_DIR or GIT_INDEX_FILE can select a different checkout.
  const keys = Object.keys(env)
    .filter(
      (name) =>
        (name.startsWith('GIT_') &&
          name !== 'GIT_OPTIONAL_LOCKS' &&
          !(name in NON_INTERACTIVE_EXEC_ENV)) ||
        (file === 'gh' && (name.startsWith('GH_') || name.startsWith('GITHUB_'))),
    )
    .sort();
  return JSON.stringify([
    file,
    cwd,
    args,
    env[pathEnvKey(env)],
    env['HOME'],
    keys.map((k) => [k, env[k]]),
  ]);
}

// Missing refs are answers too. A timeout, signal or failed launch is not.
function exited(error: Error): boolean {
  if ('signal' in error && error.signal != null) return false;
  if ('code' in error && error.code !== undefined) return typeof error.code === 'number';
  return 'status' in error && typeof error.status === 'number';
}

/**
 * Reuse raw stdout for a read-only query.
 * @remarks Opt in only for reads. The caller owns parsing and deadlines.
 *
 * @param file - Query executable.
 * @param args - Arguments without the executable.
 * @param options - Bounded exec options for this probe.
 * @returns The original stdout, without trimming.
 * @throws The child process error on failure.
 * @example
 * ```ts
 * execQuerySync('git', ['status'], boundedExecOptions({ encoding: 'utf-8' }));
 * ```
 */
export function execQuerySync(
  file: 'git' | 'gh',
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
): string {
  const cache = sharedAnswers(file);
  if (!cache) return execFileSync(file, args, options);
  if (file === 'git' && isGitWriteInvocation(args)) {
    cache.clear();
    return execFileSync(file, args, options);
  }
  if (
    options.input !== undefined ||
    (options.encoding !== 'utf-8' && options.encoding !== 'utf8')
  ) {
    return execFileSync(file, args, options);
  }
  const key = queryKey(
    file,
    args,
    String(options.cwd ?? process.cwd()),
    options.env ?? process.env,
  );
  const scope = queryScope?.getStore();
  const readAt = scope?.ghOnly ? scope.readAt : undefined;
  if (Date.now() - (readAt?.get(key) ?? Infinity) >= GH_ANSWER_MAX_AGE_MS) cache.delete(key);
  const hit = cache.get(key);
  if (hit instanceof Error) throw hit;
  if (typeof hit === 'string' && Buffer.byteLength(hit) <= (options.maxBuffer ?? 1024 * 1024))
    return hit;
  try {
    // An answer is as old as its question.
    const askedAt = Date.now();
    const out = execFileSync(file, args, options);
    if (!readAt || !UNFINISHED_RUN.test(out)) cache.set(key, out);
    readAt?.set(key, askedAt);
    return out;
  } catch (error) {
    if (error instanceof Error && !readAt) {
      const unavailable =
        file === 'gh' && args[0] === '--version' && 'code' in error && error.code === 'ENOENT';
      if (unavailable || exited(error)) cache.set(key, error);
    }
    throw error;
  }
}

/**
 * Share an in-flight Git read.
 * @remarks Completed stdout also answers later synchronous probes.
 *
 * @param cwd - Checkout being inspected.
 * @param args - Git arguments, or the composite tree fingerprint operation.
 * @param read - Compute the value on a miss.
 * @returns Stdout, the fingerprint, or null when unavailable.
 * @example
 * ```ts
 * await cachedGitRead(root, 'tree', computeTreeHash);
 * ```
 */
export async function cachedGitRead(
  cwd: string,
  args: readonly string[] | 'tree',
  read: () => Promise<string | null>,
): Promise<string | null> {
  const cache = sharedAnswers('git');
  if (!cache) return read();
  const key =
    args === 'tree'
      ? queryKey('tree', [], cwd, process.env)
      : queryKey('git', args, cwd, process.env);
  const hit = cache.get(key);
  if (hit instanceof Error) throw hit;
  if (hit !== undefined) return hit;
  const pending = read();
  cache.set(key, pending);
  try {
    const out = await pending;
    if (out !== null && cache.get(key) === pending) cache.set(key, out);
    return out;
  } catch (error) {
    if (error instanceof Error && exited(error) && cache.get(key) === pending)
      cache.set(key, error);
    throw error;
  } finally {
    if (cache.get(key) === pending) cache.delete(key);
  }
}

/**
 * Let outstanding startup probes finish before synchronous checkout reads.
 * @remarks A failed probe keeps its own error handling. Waiting never starts a new query.
 * @example
 * ```ts
 * await settleGitReads();
 * const root = getGitRoot(projectRoot);
 * ```
 */
export async function settleGitReads(): Promise<void> {
  const cache = sharedAnswers('git');
  if (cache) await Promise.allSettled(cache.values());
}

/**
 * Discard the current command's read snapshot.
 * @remarks Call after an external writer changes the checkout or its refs.
 * @example
 * ```ts
 * fetchOrigin(root);
 * clearQueryCache();
 * ```
 */
export function clearQueryCache(): void {
  sharedAnswers('git')?.clear();
}

/**
 * Drop the shared `gh` answers whose request names `text`, once per scope, so that a
 * deliberate second question reaches GitHub (T16533).
 *
 * @param text - Part of the request, e.g. a commit SHA.
 * @example
 * ```ts
 * forgetGhAnswers(sha);
 * ```
 */
export function forgetGhAnswers(text: string): void {
  const scope = queryScope?.getStore();
  if (!scope || scope.forgotten.has(text)) return;
  scope.forgotten.add(text);
  for (const key of scope.answers.keys())
    if (key.startsWith('["gh"') && key.includes(text)) scope.answers.delete(key);
}
