/**
 * Terminal / harness identity keys for session binding (T12499 · Epic T12497).
 *
 * A CLEO session id names a row; it says nothing about WHICH terminal or agent
 * harness is calling. Before T12499 an unbound terminal fell through to the
 * newest active session row, so one agent's `cleo` call resolved another
 * agent's session. This module answers the missing question — "which terminal
 * am I?" — as an ordered list of opaque binding keys that `session start`
 * persists (terminal key → session id) and that resolution reads back before
 * any newest-active fallback.
 *
 * ## The key map is DATA
 *
 * {@link TERMINAL_KEY_SOURCES} is the single table of environment variables a
 * provider harness or terminal emulator exports with a per-session / per-pane
 * value. Adding a harness is one row, never a new `process.env[...]` check at a
 * call site. Order is precedence: the most specific identity first — an agent
 * harness session beats the multiplexer pane it runs in, which beats the
 * terminal tab that hosts the multiplexer.
 *
 * These values are NOT CLEO session ids (contrast `SESSION_ENV_KEY_PRECEDENCE`
 * in `session-id.ts`, whose values ARE CLEO ids). They are opaque identities
 * that only mean something through a persisted binding.
 *
 * ## Harness-ancestor fallback (T12864)
 *
 * When no environment key is present, the identity falls back to the nearest
 * ancestor that identifies ONE caller ({@link resolveAncestor}): a long-lived
 * interactive or script shell (the terminal tab's shell, a CI step or cron
 * script), or — past throwaway `sh -c` / `bash -c` layers — a KNOWN agent
 * harness process ({@link KNOWN_HARNESSES}: Kimi, aider, …). Such harnesses run every tool call in a fresh `bash -c`, so the
 * immediate parent changes on each call; the harness process does not. Any
 * other process (a node / python host that may run several agents, a daemon
 * spawning `cleo` directly) identifies nobody unless `CLEO_AGENT_ID` names the
 * agent. Pid 1 / launchd / systemd / init, an unreadable shell command line or
 * depth exhaustion also yield no key: the caller keeps the single-session guard.
 *
 * Env tab keys are inherited by every descendant, so when a harness (or a
 * `CLEO_AGENT_ID` agent) runs below one, its anchor is appended as a more
 * specific key — two harnesses in one ssh login or CI step stay apart.
 *
 * Before T12864 the fallback stopped at the first non-launcher ancestor, which
 * for a harness is the per-call `bash -c` — a new key on every call, so a
 * session started in one call was invisible to the next (T12530 therefore
 * stopped treating it as identity).
 *
 * @module
 * @task T12499
 * @epic T12497
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { PS_STABLE_ENV } from '@cleocode/contracts/process-probe.js';
import { boundedExecOptions, getCleoStateDir } from '@cleocode/paths';
import { isPidAlive } from '../store/pid-alive.js';
import { linkedWorktreeRootOf } from '../store/worktree-build-guard.js';
import { resolveSessionIdFromEnv } from './session-id.js';

/**
 * Where a terminal key comes from. `agent` is a provider key qualified by
 * `CLEO_AGENT_ID` (T14269): one agent inside a harness session its teammates
 * share. `worktree` is the linked git worktree the caller runs in (T14869):
 * one agent's checkout, never the primary one many agents share. `process` is a long-lived ancestor shell
 * (tab tier) and `harness` one agent below it or anywhere (pane tier) — both
 * T12864; `ppid` is the pre-T12864 per-call fallback, never produced any more
 * and kept only so rows written before it still type-check. `ambiguous` is
 * never bound: provider ids are set, but which one is the caller's own cannot
 * be told (T15661), so it matches no session.
 */
export type TerminalKeyKind =
  | 'agent'
  | 'worktree'
  | 'provider'
  | 'multiplexer'
  | 'terminal'
  | 'process'
  | 'harness'
  | 'ppid'
  | 'ambiguous';

/**
 * One row of the provider/terminal key map: an environment variable whose value
 * identifies a single harness session, multiplexer pane or terminal tab.
 */
export interface TerminalKeySource {
  /** Environment variable carrying the identity value. */
  readonly envVar: string;
  /** Category of identity (drives precedence documentation only). */
  readonly kind: Exclude<
    TerminalKeyKind,
    'agent' | 'worktree' | 'ppid' | 'process' | 'harness' | 'ambiguous'
  >;
  /** Harness / terminal that exports the variable. */
  readonly origin: string;
  /**
   * Optional companion variable that disambiguates the value. `TMUX_PANE` is
   * `%0` on every tmux server, so it is qualified by `TMUX` (socket path, server
   * pid, session index) to stay unique across servers.
   */
  readonly qualifierEnvVar?: string;
  /**
   * Further qualifiers, applied after {@link qualifierEnvVar} (T12864). A
   * GitHub Actions run id alone is shared by every job of the run, so it is
   * qualified by the attempt and the job id.
   */
  readonly extraQualifierEnvVars?: readonly string[];
  /**
   * A provider whose harness can be restarted on the same conversation under
   * the same id (`claude --resume`, `codex resume`; T14996). Only such an id
   * may revive its session after the recorded harness died; any other
   * provider id seen again after a crash is a reused id.
   */
  readonly resumable?: boolean;
  /**
   * The {@link KNOWN_HARNESSES} programs that export a provider variable
   * (T15661). Every descendant inherits it, a nested harness included, so the
   * value is the caller's own only when its nearest harness is one of these.
   */
  readonly programs?: readonly string[];
  /**
   * AgentMBX's `--cli` name for this harness (T15648), whose session id there is
   * this variable's value. Absent when AgentMBX has none: it answers "unbound"
   * for a name it does not know, so that answer would prove nothing.
   */
  readonly mailboxCli?: string;
  /**
   * The variable that names the ROOT conversation (T16228). A native subagent has its own
   * {@link envVar} and shares this one, so equal values mark the conversation's own agent.
   * Absent when the harness exports nothing that tells the two apart.
   */
  readonly rootEnvVar?: string;
}

/**
 * The provider/terminal key map, in precedence order (T12499).
 *
 * Provider rows cover agent harnesses that export a per-session id to the shell
 * commands they run. Only variables whose export is documented upstream are
 * listed: `CLAUDE_CODE_SESSION_ID` (Claude Code), `CODEX_THREAD_ID` (Codex CLI,
 * `codex-rs/core/src/exec_env.rs`), `GEMINI_SESSION_ID` (Gemini CLI; its docs
 * name it for the hook environment), `CURSOR_CONVERSATION_ID` (Cursor /
 * Grok Bot agent runs; observed, see its row), `KIMI_CODE_SESSION_ID`,
 * `OPENCODE_SESSION_ID` and `ANTIGRAVITY_CONVERSATION_ID` (see their rows). The
 * CAAMP provider definitions carry no session-id variable for any provider; add
 * a row once one is confirmed.
 */
export const TERMINAL_KEY_SOURCES: readonly TerminalKeySource[] = [
  {
    envVar: 'CLAUDE_CODE_SESSION_ID',
    kind: 'provider',
    origin: 'claude-code',
    resumable: true,
    programs: ['claude'],
    mailboxCli: 'claude',
  },
  {
    envVar: 'CODEX_THREAD_ID',
    kind: 'provider',
    origin: 'codex',
    resumable: true,
    programs: ['codex'],
    mailboxCli: 'codex',
    // "The shared root-session identity": codex-rs/core/src/exec_env.rs, inject_session_env.
    rootEnvVar: 'CODEX_SESSION_ID',
  },
  {
    envVar: 'GEMINI_SESSION_ID',
    kind: 'provider',
    origin: 'gemini-cli',
    programs: ['gemini'],
  },
  // Cursor / Grok Bot agents: the desktop helper that runs every tool call in a
  // fresh `zsh -c` hosts MANY agents, so the ancestor walk must not anchor on
  // it, and the per-call shell dies after one command. Each agent run exports
  // its own CURSOR_CONVERSATION_ID, stable across all its tool calls (observed
  // on the Mac mini, 2026-12-13): without this row `session resume` bound only
  // the dying shell and the next `cleo claim` was refused E_SESSION_UNBOUND.
  {
    envVar: 'CURSOR_CONVERSATION_ID',
    kind: 'provider',
    origin: 'cursor-agent',
    programs: ['cursor-agent'],
  },
  // T15661 / T15662: each of these harnesses sets its own conversation id on
  // every shell command it runs (read from the shipped binaries, 2026-12-24)
  // and can resume that conversation (`kimi --session`, `opencode --session`,
  // `agy --conversation`). OpenCode and Antigravity can run tools in one
  // server shared by several agents, so only this id tells those agents apart.
  {
    envVar: 'KIMI_CODE_SESSION_ID',
    kind: 'provider',
    origin: 'kimi',
    resumable: true,
    programs: ['kimi', 'kimi-code'],
    mailboxCli: 'kimi',
  },
  {
    envVar: 'OPENCODE_SESSION_ID',
    kind: 'provider',
    origin: 'opencode',
    resumable: true,
    programs: ['opencode'],
    mailboxCli: 'opencode',
  },
  {
    envVar: 'ANTIGRAVITY_CONVERSATION_ID',
    kind: 'provider',
    origin: 'antigravity',
    resumable: true,
    programs: ['agy'],
    mailboxCli: 'agy',
  },
  { envVar: 'TMUX_PANE', kind: 'multiplexer', origin: 'tmux', qualifierEnvVar: 'TMUX' },
  {
    envVar: 'ZELLIJ_PANE_ID',
    kind: 'multiplexer',
    origin: 'zellij',
    qualifierEnvVar: 'ZELLIJ_SESSION_NAME',
  },
  {
    envVar: 'WEZTERM_PANE',
    kind: 'multiplexer',
    origin: 'wezterm',
    qualifierEnvVar: 'WEZTERM_UNIX_SOCKET',
  },
  { envVar: 'WT_SESSION', kind: 'terminal', origin: 'windows-terminal' },
  { envVar: 'ITERM_SESSION_ID', kind: 'terminal', origin: 'iterm2' },
  { envVar: 'TERM_SESSION_ID', kind: 'terminal', origin: 'macos-terminal' },
  { envVar: 'KITTY_WINDOW_ID', kind: 'terminal', origin: 'kitty', qualifierEnvVar: 'KITTY_PID' },
  { envVar: 'GNOME_TERMINAL_SCREEN', kind: 'terminal', origin: 'gnome-terminal' },
  {
    envVar: 'KONSOLE_DBUS_SESSION',
    kind: 'terminal',
    origin: 'konsole',
    qualifierEnvVar: 'KONSOLE_DBUS_SERVICE',
  },
  // T12864 — non-terminal callers whose platform exports a per-job / per-login id.
  // GitHub Actions: GITHUB_RUN_ID is per run and shared by its jobs, so it is
  // qualified by GITHUB_RUN_ATTEMPT and GITHUB_JOB ("Variables reference",
  // docs.github.com/en/actions/reference/workflows-and-actions/variables).
  // Every step of one job shares the key; the steps run sequentially.
  {
    envVar: 'GITHUB_RUN_ID',
    kind: 'terminal',
    origin: 'github-actions',
    qualifierEnvVar: 'GITHUB_RUN_ATTEMPT',
    extraQualifierEnvVars: ['GITHUB_JOB'],
  },
  // GitLab CI: CI_JOB_ID is unique per job across the instance ("Predefined
  // CI/CD variables reference", docs.gitlab.com/ci/variables/predefined_variables).
  { envVar: 'CI_JOB_ID', kind: 'terminal', origin: 'gitlab-ci' },
  // OpenSSH login with a tty: SSH_TTY names the login's tty and is set only
  // when one was allocated; SSH_CONNECTION ("client-ip client-port server-ip
  // server-port", ssh(1) ENVIRONMENT) disambiguates it across connections. A
  // one-shot `ssh host 'cmd'` has no tty and falls through to the ancestor walk.
  {
    envVar: 'SSH_TTY',
    kind: 'terminal',
    origin: 'openssh',
    qualifierEnvVar: 'SSH_CONNECTION',
  },
];

/**
 * Launcher processes skipped by the ppid-chain walk: they sit between the shell
 * and the `cleo` process (`pnpm exec`, a mise shim, `npx`) and carry no terminal
 * identity of their own.
 */
export const PPID_CHAIN_LAUNCHERS: ReadonlySet<string> = new Set([
  'node',
  'npm',
  'npx',
  'pnpm',
  'pnpx',
  'yarn',
  'bun',
  'bunx',
  'tsx',
  'corepack',
  'mise',
  'env',
  'cleo',
]);

/**
 * Environment overrides for the `ps` probe (T12500): UTC and the C locale make
 * the `lstart` start time — part of every ppid-chain key — independent of the
 * caller's `TZ` / `LANG`. Defined in `@cleocode/contracts` so the worktree
 * lock (T12506) renders start times identically.
 */
export { PS_STABLE_ENV };

/** Maximum number of ancestors the harness-ancestor walk inspects (T12864). */
export const PPID_CHAIN_MAX_DEPTH = 12 as const;

/**
 * Agent harnesses recognised by the ancestor walk (T12864), by PROGRAM name:
 * the executable, or the script / `-m` module a `node` / `python` runtime runs
 * (see {@link programName}). A listed process becomes a caller identity, even
 * though it runs every tool call in a fresh `bash -c`.
 *
 * List ONLY processes that host exactly ONE agent session for their whole
 * life. A process that hosts several (an IDE extension host, CrewAI,
 * LangGraph, OpenHands, a server that clients attach to) must NOT be listed:
 * its agents would share one session. Such hosts set `CLEO_AGENT_ID` per agent.
 * Avoid names that other common tools also use.
 *
 * To add a harness: append the program name its process shows (check with
 * `ps -o args= -p <pid>` while it runs a tool call), after confirming it is
 * single-agent.
 *
 * `opencode` and `agy` (Antigravity) host one agent as a terminal app, but
 * several in their server modes; those are excluded by
 * {@link SHARED_SERVER_MODES}. `kimi-code` is the process title Kimi Code sets.
 *
 * Deliberately NOT listed: `goose`, which collides with pressly/goose, the
 * database migration tool.
 */
export const KNOWN_HARNESSES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'aider',
  'gemini',
  'kimi',
  'kimi-code',
  'cursor-agent',
  'amp',
  'opencode',
  'agy',
]);

/**
 * Command-line words that make a {@link KNOWN_HARNESSES} program a server
 * several agents share (T15662), e.g. `opencode serve --service`. Such a
 * process identifies nobody by itself: one key for all its agents would let one
 * agent take another's session. Under a provider key, which names the one
 * agent, it is still recorded as the process that agent runs in. Any matching
 * word counts, so a prompt containing one fails safe (no key).
 */
const SHARED_SERVER_MODES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['opencode', new Set(['serve', 'web', 'acp'])],
  ['agy', new Set(['server', 'acp', 'agentview', '--hub'])],
]);

/** Whether `program` run as `args` may host several agents; unreadable args count as yes. */
function isSharedServer(program: string, args: string | null): boolean {
  const modes = SHARED_SERVER_MODES.get(program);
  return modes !== undefined && (args === null || args.split(/\s+/).some((t) => modes.has(t)));
}

/**
 * Variable in which `bin/launcher.sh` hands the CLI its own pid, followed by
 * any it inherited from an enclosing `cleo` (T15661). That shell waits for one
 * command, so it is never the caller, though its command line looks like a
 * long-lived script shell's.
 */
export const LAUNCHER_PIDS_ENV = 'CLEO_LAUNCHER_PIDS' as const;

/** The launcher pids in `env` ({@link LAUNCHER_PIDS_ENV}); anything malformed is dropped. */
function launcherPidsOf(env: NodeJS.ProcessEnv): ReadonlySet<number> {
  return new Set((env[LAUNCHER_PIDS_ENV] ?? '').split(/\s+/).filter(Boolean).map(Number));
}

/**
 * Language runtimes whose program name is the script or module they run
 * (T12864): `node /usr/local/bin/gemini` is `gemini`, `python -m aider` is
 * `aider`. A runtime running an unknown program is a generic host.
 */
const RUNTIME_PATTERN = /^(node|nodejs|bun|deno|python[0-9.]*|pypy[0-9.]*|ruby|java|php|perl)$/;

/**
 * Thin wrappers between a caller and `cleo` (T12864). They live exactly as long
 * as the command they wrap, so the walk skips them. Matched on program name, so
 * `npm exec …` (npx's process title) and `node …/npm-cli.js` both match.
 */
export const ANCESTOR_WRAPPERS: ReadonlySet<string> = new Set([
  'env',
  'timeout',
  'gtimeout',
  'nohup',
  'nice',
  'time',
  'xargs',
  'stdbuf',
  'sudo',
  'doas',
  'npm',
  'npm-cli',
  'npx',
  'npx-cli',
  'pnpm',
  'pnpx',
  'yarn',
  'bunx',
  'corepack',
  'mise',
  'cleo',
  // The native client; it stays the parent of the node CLI it falls back to (T15661).
  'cleo-warm',
  // OpenCode's terminal daemon, between its server and each shell (T15662).
  'opencode-pty',
]);

/**
 * The system's init / service manager (T12864). An ancestor walk that reaches
 * one of these (or pid 1) found no caller-owned process.
 */
export const INIT_PROCESSES: ReadonlySet<string> = new Set(['launchd', 'systemd', 'init']);

/** One resolved identity key for the calling terminal. */
export interface TerminalKey {
  /** Opaque, stable binding key (`env:<VAR>=<value>`, `proc:<pid>@<start>`, `harness:…` or `worktree:<root>`). */
  readonly key: string;
  /** Environment variable name, `'process'` for the harness-ancestor fallback, or `'cwd'` for a worktree key. */
  readonly source: string;
  /** Identity category. */
  readonly kind: TerminalKeyKind;
}

/** One ancestor process as read from the OS process table. */
export interface ProcessAncestor {
  /** Process id. */
  readonly pid: number;
  /** Parent process id. */
  readonly ppid: number;
  /** Process start time as reported by the OS (disambiguates recycled pids). */
  readonly startedAt: string;
  /** Executable base name (e.g. `zsh`, `node`). */
  readonly command: string;
}

/** Reads one process-table entry; returns `null` when the pid is unknown. */
export type ProcessLookup = (pid: number) => ProcessAncestor | null;

/** Reads a process's full command line; returns `null` when it cannot be read (T12864). */
export type ProcessArgsLookup = (pid: number) => string | null;

/** Inputs for {@link resolveTerminalKeys}; every field defaults to the live process. */
export interface ResolveTerminalKeysOptions {
  /** Environment to read (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Parent pid to start the ppid-chain walk from (defaults to `process.ppid`). */
  readonly ppid?: number;
  /** Process-table reader (defaults to {@link readProcessEntry}). */
  readonly lookupProcess?: ProcessLookup;
  /** Command-line reader for shells (defaults to {@link readProcessArgs}). */
  readonly lookupArgs?: ProcessArgsLookup;
  /**
   * Directory the caller runs in, for the worktree key (T14869). Defaults to
   * the directory registered with {@link setCallerDirectory}; `null` (or
   * nothing registered) yields no worktree key.
   */
  readonly cwd?: string | null;
}

/**
 * The calling process's working directory, registered by the CLI entry
 * (T14869). `null` in every other host: a daemon or SDK host serves many
 * callers, so its own cwd identifies none of them.
 */
let callerDirectory: string | null = null;

/**
 * Register the directory the CLI caller runs in, so {@link resolveTerminalKeys}
 * can derive its worktree key (T14869). Only the CLI entry calls this; a host
 * serving several callers never does.
 *
 * @param dir - The caller's working directory, or `null` to clear it.
 * @example
 * ```ts
 * setCallerDirectory(process.cwd());
 * ```
 */
export function setCallerDirectory(dir: string | null): void {
  callerDirectory = dir;
}

/**
 * The worktree identity key for `dir` (T14869): `worktree:<realpath root>`
 * when `dir` (or an ancestor) is the root of a LINKED git worktree, else
 * `null`. The primary checkout never yields one: many agents share it.
 * Synchronous; reads only `.git` markers, never spawns git.
 *
 * @param dir - Any directory inside the checkout.
 * @returns The worktree key, or `null`.
 * @example
 * ```ts
 * worktreeKeyFor('/wt/T1/packages/core'); // { key: 'worktree:/wt/T1', source: 'cwd', kind: 'worktree' }
 * ```
 */
export function worktreeKeyFor(dir: string): TerminalKey | null {
  const root = linkedWorktreeRootOf(dir);
  return root === null ? null : { key: `worktree:${root}`, source: 'cwd', kind: 'worktree' };
}

/** Non-empty trimmed value of `name` in `env`, or `null`. */
function envValue(env: NodeJS.ProcessEnv, name: string | undefined): string | null {
  if (!name) return null;
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Read one entry from the OS process table via `ps` (POSIX only).
 *
 * Returns `null` on Windows, for an unknown pid, or when `ps` fails — the
 * ppid-chain fallback is best-effort and must never fail a command.
 *
 * @param pid - Process id to inspect.
 * @returns The process entry, or `null`.
 */
export function readProcessEntry(pid: number): ProcessAncestor | null {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync(
      'ps',
      ['-o', 'ppid=', '-o', 'lstart=', '-o', 'comm=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
        // T12500: `lstart` is rendered in the caller's time zone and locale, so
        // two shells with different TZ/LANG would derive different keys for
        // the same process and silently lose their binding. Pin both.
        env: { ...process.env, ...PS_STABLE_ENV },
      }),
    ).trim();
    // `lstart` is five whitespace-separated fields: `Sat Sep 27 22:07:02 2026`.
    const match = /^(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(out);
    if (!match) return null;
    const command = (match[3] ?? '').trim();
    return {
      pid,
      ppid: Number(match[1]),
      startedAt: (match[2] ?? '').replace(/\s+/g, ' '),
      command: command.slice(command.lastIndexOf('/') + 1).replace(/^-/, ''),
    };
  } catch {
    return null;
  }
}

/**
 * Read a process's command line via `ps -o args=` (POSIX only, T12864).
 *
 * Tells a throwaway `sh -c '…'` from a long-lived shell, and names the program
 * a runtime runs. Returns `null` on Windows, for an unknown pid, or when `ps`
 * fails.
 *
 * @param pid - Process id to inspect.
 * @returns The command line, or `null`.
 */
export function readProcessArgs(pid: number): string | null {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync(
      'ps',
      ['-o', 'args=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...PS_STABLE_ENV },
      }),
    ).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

/** One process-table row: the entry and its command line (T14744). */
export interface ProcessRow {
  /** The process entry; `command` is the base name of the command line's first word. */
  readonly entry: ProcessAncestor;
  /** Full command line, or `null` when `ps` printed none. */
  readonly args: string | null;
}

/** Reads one process-table row; returns `null` when the pid is unknown. */
export type ProcessRowLookup = (pid: number) => ProcessRow | null;

/**
 * Read one process's entry AND command line in ONE `ps` spawn (POSIX only,
 * T14744), with the same pinned locale as {@link readProcessEntry}, so
 * `startedAt` equals its value. One pid per spawn: BSD `ps` given several
 * pids scans the whole process table, which costs far more than a spawn.
 * Returns `null` on Windows, for an unknown pid, or when `ps` fails.
 *
 * @param pid - Process id to inspect.
 * @returns The row, or `null`.
 */
export function readProcessRow(pid: number): ProcessRow | null {
  return queryProcessRow(pid) ?? null;
}

/** How long `ps` may take to read a row. A loaded machine exceeds it (T15970). */
let rowTimeoutMs = 1000;

/** The one longer wait after a timeout. Later rows start with it. */
const SLOW_ROW_TIMEOUT_MS = 5000;

/**
 * {@link readProcessRow}, with `undefined` for a `ps` that ran and named no process, failed or
 * never answered in time. Whether the pid runs is then for {@link isPidAlive} to say. A `ps` that
 * did not start or was killed gets one more try. `patient`: wait once longer after a timeout.
 */
function queryProcessRow(pid: number, retry = true, patient = true): ProcessRow | null | undefined {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync(
      'ps',
      ['-o', 'ppid=', '-o', 'lstart=', '-o', 'args=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf8',
        timeout: rowTimeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...PS_STABLE_ENV },
      }),
    ).trim();
    const match = /^(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s*(.*)$/.exec(out);
    if (!match) return undefined;
    const args = (match[3] ?? '').trim();
    return {
      entry: {
        pid,
        ppid: Number(match[1]),
        startedAt: (match[2] ?? '').replace(/\s+/g, ' '),
        command: baseName(args.split(/\s+/)[0] ?? ''),
      },
      args: args === '' ? null : args,
    };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') return null;
    if (code !== 'ETIMEDOUT') {
      const exited = error instanceof Error && 'status' in error && error.status !== null;
      return retry && !exited ? queryProcessRow(pid, false, patient) : undefined;
    }
    if (!patient || rowTimeoutMs >= SLOW_ROW_TIMEOUT_MS) return undefined;
    rowTimeoutMs = SLOW_ROW_TIMEOUT_MS;
    return queryProcessRow(pid);
  }
}

/**
 * {@link resolveAncestor} reading each ancestor once, entry and command line
 * together (T14744). `hint` — the harness the last walk under the same
 * provider key anchored on — stands in for the read of its pid when the walk
 * reaches it above `ppid`, so the common `cleo` ← `sh -c` ← harness chain
 * costs one `ps` spawn (two cold). `ppid` itself is always read live, and a
 * live row read for the hinted pid wins over the hint. Every decision is the
 * walk's own: the hint only replaces the read of that one pid.
 *
 * @param ppid - Parent pid to start from.
 * @param readRow - Process-table reader.
 * @param agentId - `CLEO_AGENT_ID`, when set.
 * @param hint - Predicted anchor row ({@link parseHint}), or `null`.
 * @param context - What else is known about the caller.
 * @returns The anchor and its row, or `null`.
 * @task T14744
 */
export function resolveAncestorHinted(
  ppid: number,
  readRow: ProcessRowLookup,
  agentId: string | null,
  hint: ProcessRow | null,
  context: AncestorContext = {},
): { anchor: AncestorAnchor; row: ProcessRow } | null {
  const rows = new Map<number, ProcessRow | null>();
  const row = (pid: number): ProcessRow | null => {
    if (!rows.has(pid)) {
      rows.set(pid, hint && pid === hint.entry.pid && pid !== ppid ? hint : readRow(pid));
    }
    return rows.get(pid) ?? null;
  };
  const anchor = resolveAncestor(
    ppid,
    (pid) => row(pid)?.entry ?? null,
    (pid) => row(pid)?.args ?? null,
    agentId,
    context,
  );
  const anchorRow = anchor ? rows.get(anchor.entry.pid) : null;
  return anchor && anchorRow ? { anchor, row: anchorRow } : null;
}

/** Most provider keys {@link HARNESS_HINTS_FILE} remembers. */
const HARNESS_HINTS_MAX = 64;

/** File under the CLEO state dir mapping provider-key hashes to harness processes (T14744). */
const HARNESS_HINTS_FILE = 'harness-anchor-hints.json';

/** Slack for the boot-time estimate (`os.uptime()` against the wall clock). */
const BOOT_SLACK_MS = 5000;

/** The agent name on a qualified provider or process key. */
export function callerAgent(
  keys: readonly Pick<TerminalKey, 'key' | 'kind'>[],
): string | undefined {
  const agent = keys.find((k) => k.kind === 'agent');
  const harness = keys.find((k) => k.kind === 'harness');
  return agent?.key.match(/\|agent:([^|]+)$/)?.[1] ?? harness?.key.match(/#agent=([^|]+)/)?.[1];
}

/** Conversation recorded directly, on a qualified agent key, or under its harness process. */
export function conversationKey(keys: readonly Pick<TerminalKey, 'key'>[]): string | undefined {
  for (const { key } of keys) {
    const match = /(?:^|\|)(env:([A-Z0-9_]+)=[^|]+)/.exec(key);
    if (match && TERMINAL_KEY_SOURCES.some((s) => s.kind === 'provider' && s.envVar === match[2]))
      return match[1];
  }
  return undefined;
}

/**
 * Whether the caller's own process recorded this key for an earlier conversation. `/clear` gives a
 * running Claude Code a new conversation id, and it runs one at a time, so the old one is over
 * (T15876). Other harnesses may run several in one process: there a live process stays a holder.
 *
 * @param key - A recorded binding key.
 * @param keys - The caller's identity keys.
 * @returns `true` when only the caller's process, before its `/clear`, held the key.
 * @task T15876
 */
export function movedOn(key: string, keys: readonly TerminalKey[]): boolean {
  const provider = keys.find((k) => k.kind === 'provider');
  const own = keys.find((k) => k.key.startsWith('harness:claude:'))?.key.split(/[#|]/)[0];
  const [process, conversation, more] = key.split('|');
  // Another agent name in this process may be a subagent that still runs.
  const agent = callerAgent(keys);
  return (
    !!provider &&
    process?.split('#')[0] === own &&
    !!conversation?.startsWith(`env:${provider.source}=`) &&
    conversation !== provider.key &&
    (more === undefined || (!!agent && more === `agent:${agent}`))
  );
}

/** Hash of a provider key; the file never stores the key itself. */
export function hintId(providerKey: string): string {
  return createHash('sha256').update(providerKey).digest('hex').slice(0, 32);
}

/**
 * A stored hint as a process row, or `null` when it is malformed or names a
 * process started before this boot (a pid reused after a reboot, the likeliest
 * reuse: its live start time differs, so a key built from the hint would be
 * judged dead by `isBindingProcessLive`). A hint holds only `pid`, `startedAt`
 * (`ps lstart` in UTC, {@link PS_STABLE_ENV}) and `program`: never the command
 * line, which can carry the provider session id.
 *
 * @param value - One entry of the hints file.
 * @param bootMs - This boot's start (epoch ms). @defaultValue from `os.uptime()`
 * @returns The row, or `null`.
 * @task T14744
 */
export function parseHint(
  value: unknown,
  bootMs: number = Date.now() - uptime() * 1000,
): ProcessRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, startedAt, program } = value as Record<string, unknown>;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return null;
  if (typeof startedAt !== 'string' || typeof program !== 'string' || program === '') return null;
  const startedMs = Date.parse(`${startedAt} UTC`);
  if (Number.isNaN(startedMs) || startedMs < bootMs - BOOT_SLACK_MS) return null;
  return { entry: { pid, ppid: 0, startedAt, command: program }, args: null };
}

/** Read the stored hints; empty when absent or unreadable. */
function readHarnessHints(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(getCleoStateDir(), HARNESS_HINTS_FILE), 'utf8'),
    );
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { ...parsed }
      : {};
  } catch {
    return {};
  }
}

/** Record `anchor` for `providerKey` (newest last, capped). Best-effort: never throws. */
function writeHarnessHint(providerKey: string, anchor: AncestorAnchor): void {
  try {
    const id = hintId(providerKey);
    const hints = readHarnessHints();
    delete hints[id];
    hints[id] = {
      pid: anchor.entry.pid,
      startedAt: anchor.entry.startedAt,
      program: anchor.program,
    };
    const kept = Object.fromEntries(Object.entries(hints).slice(-HARNESS_HINTS_MAX));
    const dir = getCleoStateDir();
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `${HARNESS_HINTS_FILE}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(kept));
    renameSync(tmp, join(dir, HARNESS_HINTS_FILE));
  } catch {
    // A lost hint costs one cold walk, never a command.
  }
}

/**
 * The live walk (T14744): {@link resolveAncestorHinted} with the hint stored
 * for `providerKey`, recording the harness it anchors on when that differs.
 * Without a provider key no hint is read or written.
 *
 * @param ppid - Parent pid to start from.
 * @param readRow - Process-table reader.
 * @param agentId - `CLEO_AGENT_ID`, when set.
 * @param providerKey - The provider terminal key, or `null`.
 * @param launcherPids - See {@link AncestorContext.launcherPids}.
 * @returns The anchor, or `null`.
 * @task T14744
 */
export function resolveLiveAnchor(
  ppid: number,
  readRow: ProcessRowLookup,
  agentId: string | null,
  providerKey: string | null,
  launcherPids: ReadonlySet<number> = new Set(),
): AncestorAnchor | null {
  const hint = providerKey === null ? null : parseHint(readHarnessHints()[hintId(providerKey)]);
  const found = resolveAncestorHinted(ppid, readRow, agentId, hint, {
    launcherPids,
    hasProvider: providerKey !== null,
  });
  if (providerKey !== null && found?.anchor.type === 'harness' && found.row !== hint) {
    writeHarnessHint(providerKey, found.anchor);
  }
  return found?.anchor ?? null;
}

/** The provider variable `program` exports to the commands it runs, or `null`. */
function providerVarOf(program: string): string | null {
  return TERMINAL_KEY_SOURCES.find((s) => s.programs?.includes(program))?.envVar ?? null;
}

/** Whose provider ids the caller carries (T15661). */
type ProviderChoice =
  /** `provider` is the caller's own; any other is inherited from an outer harness. */
  | { readonly type: 'own'; readonly provider: TerminalKey }
  /** Every id is inherited: the nearest harness exports none, so its process names the caller. */
  | { readonly type: 'inherited'; readonly anchor: AncestorAnchor }
  /** Nothing proves which harness is the caller's. */
  | { readonly type: 'ambiguous' };

/**
 * Pick the caller's own provider key by its NEAREST harness (T15661). A harness
 * started from another one's shell inherits that one's id, so the first id set
 * may name the outer agent, whose session the inner one could then end.
 *
 * Unlike {@link resolveAncestor} the walk passes script shells and unknown
 * programs, which only stand between a harness and its command. An unknown
 * program may also be a harness CLEO does not know, so past one the nearest
 * known harness is trusted only when every id is explained by a harness in the
 * ancestry. With no known harness at all a single id is kept (Cursor's
 * helper, a detached job); several are ambiguous.
 *
 * @param providers - Every provider key set (at least one).
 * @param ppid - Parent pid to start from.
 * @param readRow - Process-table reader.
 * @param hint - Predicted row of the harness that exports the only key, or `null`.
 * @returns Whose the ids are.
 */
function chooseProvider(
  providers: readonly TerminalKey[],
  ppid: number,
  readRow: ProcessRowLookup,
  hint: ProcessRow | null = null,
): ProviderChoice {
  const exporters = new Set<string>();
  const explained = (): boolean => providers.every((p) => exporters.has(p.source));
  let nearest: { anchor: AncestorAnchor; shared: boolean } | null = null;
  let passedUnknown = false;
  let pid = ppid;
  for (let depth = 0; depth < PPID_CHAIN_MAX_DEPTH && pid > 1; depth++) {
    const row = hint && pid === hint.entry.pid && pid !== ppid ? hint : readRow(pid);
    if (!row) break;
    const { entry, args } = row;
    const program = programName(args ?? entry.command);
    if (INIT_PROCESSES.has(program) || INIT_PROCESSES.has(entry.command)) break;
    if (KNOWN_HARNESSES.has(program)) {
      nearest ??= {
        anchor: { entry, program, type: 'harness' },
        shared: isSharedServer(program, args),
      };
      const exported = providerVarOf(program);
      if (exported) exporters.add(exported);
      if (!passedUnknown || explained()) break;
    } else if (!nearest && !OWNER_PROCESS_SHELLS.has(program) && !ANCESTOR_WRAPPERS.has(program)) {
      passedUnknown = true;
    }
    pid = entry.ppid;
  }
  if (!nearest) {
    const [only, ...others] = providers;
    return only && others.length === 0 ? { type: 'own', provider: only } : { type: 'ambiguous' };
  }
  if (passedUnknown && !explained()) return { type: 'ambiguous' };
  const exported = providerVarOf(nearest.anchor.program);
  const own = providers.find((p) => p.source === exported);
  if (own) return { type: 'own', provider: own };
  return nearest.shared ? { type: 'ambiguous' } : { type: 'inherited', anchor: nearest.anchor };
}

/** Base name of a path-like token, without a leading login-shell `-`. */
function baseName(token: string): string {
  return token.slice(token.lastIndexOf('/') + 1).replace(/^-/, '');
}

/**
 * The program a process runs, from its command line (T12864): the executable's
 * base name, or — for a language runtime ({@link RUNTIME_PATTERN}) — the
 * `-m` module or script it runs (extension stripped). Matches on the FIRST
 * word, so a process title such as `npm exec cleo` is `npm`.
 *
 * @param commandLine - `ps -o args=` output (or the bare command name).
 * @returns The program name.
 * @example
 * ```ts
 * programName('/usr/bin/python3.12 -m aider --yes'); // 'aider'
 * programName('npm exec cleo start T1');             // 'npm'
 * ```
 */
export function programName(commandLine: string): string {
  const tokens = commandLine.trim().split(/\s+/);
  const head = baseName(tokens[0] ?? '');
  if (!RUNTIME_PATTERN.test(head)) return head;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    if (token === '-m') return (tokens[i + 1] ?? head).split('.')[0] ?? head;
    if (token.startsWith('-')) continue;
    return baseName(token).replace(/\.(c|m)?(js|ts)$|\.py$/, '');
  }
  return head;
}

/** Shell options whose NEXT token is their argument, not an operand. */
const SHELL_OPTIONS_WITH_ARGUMENT: ReadonlySet<string> = new Set([
  '-o',
  '+o',
  '-O',
  '+O',
  '--rcfile',
  '--init-file',
]);

/** PowerShell switches (case-insensitive) that run a command string. */
const PWSH_COMMAND_SWITCHES: ReadonlySet<string> = new Set([
  '-c',
  '-command',
  '-commandwithargs',
  '-cwa',
  '-e',
  '-ec',
  '-encodedcommand',
]);

/**
 * Whether a shell's command line runs a single command string (`sh -c '…'`,
 * `bash -lc '…'`, `pwsh -Command …`) — a throwaway shell that exits with the
 * command — rather than an interactive or script shell that outlives it (T12864).
 *
 * POSIX-style shells: options are read up to the first operand. `-c`,
 * `--command` / `--commands` (fish, nu), or a short-option cluster containing
 * `c` means command mode; the arguments of `-o` / `+o` / `-O` / `+O` /
 * `--rcfile` / `--init-file` are skipped rather than read as the operand.
 * PowerShell: any `-Command` / `-c` / `-EncodedCommand` / `-CommandWithArgs`.
 *
 * @param args - The shell's full command line.
 * @returns `true` for a command-string shell.
 */
export function isCommandStringShell(args: string): boolean {
  const tokens = args.trim().split(/\s+/);
  const shell = programName(args);
  // A shell run by a runtime (`python3 /usr/bin/xonsh -c …`): its own options
  // start after the script path.
  let first = 1;
  if (RUNTIME_PATTERN.test(baseName(tokens[0] ?? ''))) {
    while (first < tokens.length && (tokens[first] ?? '').startsWith('-')) first++;
    first++;
  }
  const rest = tokens.slice(first);
  if (shell === 'pwsh' || shell === 'powershell') {
    return rest.some((t) => PWSH_COMMAND_SWITCHES.has(t.toLowerCase()));
  }
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? '';
    if (token === '--') return false;
    if (token === '--command' || token === '--commands') return true;
    if (SHELL_OPTIONS_WITH_ARGUMENT.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith('--')) continue;
    if (!/^[-+][A-Za-z]+$/.test(token)) return false;
    if (token.startsWith('-') && token.slice(1).includes('c')) return true;
  }
  return false;
}

/** What the ancestor walk anchored on (T12864). */
export interface AncestorAnchor {
  /** The anchoring process. */
  readonly entry: ProcessAncestor;
  /** Its program name ({@link programName}). */
  readonly program: string;
  /**
   * `shell` — a long-lived interactive / login / script shell (the terminal's
   * own identity); `harness` — a {@link KNOWN_HARNESSES} process; `host` — any
   * other process, anchored ONLY because `CLEO_AGENT_ID` names the agent. Set
   * `CLEO_AGENT_ID` only in a LONG-LIVED host: with it, the first non-harness
   * ancestor anchors, even a short-lived `make`, and the key then changes on
   * every call.
   */
  readonly type: 'shell' | 'harness' | 'host';
}

/** What {@link resolveAncestor} cannot read from the process table (T15661, T15662). */
export interface AncestorContext {
  /** Pids of CLEO's own launcher shells ({@link LAUNCHER_PIDS_ENV}). */
  readonly launcherPids?: ReadonlySet<number>;
  /** A provider key names the agent, so a server it shares may be recorded as its process. */
  readonly hasProvider?: boolean;
}

/**
 * Walk to the nearest ancestor that identifies ONE caller across its `cleo`
 * calls (T12864).
 *
 * From `cleo`'s parent upwards, by program name ({@link programName}):
 *
 * - wrappers ({@link ANCESTOR_WRAPPERS}) are skipped;
 * - CLEO's own launcher shell ({@link LAUNCHER_PIDS_ENV}) is skipped;
 * - a shell that is not a command-string shell ({@link isCommandStringShell})
 *   is long-lived — one per terminal tab, CI step or script: `shell`;
 * - a command-string shell (`bash -c`) is skipped;
 * - a {@link KNOWN_HARNESSES} process is `harness`, unless it is a server
 *   several agents share ({@link SHARED_SERVER_MODES}) and no provider key
 *   names the agent;
 * - any other process ends the walk: it may host SEVERAL agents (a node or
 *   python orchestrator, an IDE extension host, a daemon spawning `cleo`
 *   directly), so it identifies nobody — unless `agentId` (`CLEO_AGENT_ID`)
 *   names the agent, which makes it a `host` anchor.
 *
 * Returns `null` — no identity, the single-session guard applies — at pid 1 or
 * an init process, when a shell's command line cannot be read, when the
 * process table cannot be read, or past {@link PPID_CHAIN_MAX_DEPTH}.
 *
 * @param ppid - Parent pid to start from.
 * @param lookupProcess - Process-table reader.
 * @param lookupArgs - Command-line reader.
 * @param agentId - `CLEO_AGENT_ID`, when set.
 * @param context - What else is known about the caller.
 * @returns The anchor, or `null`.
 * @task T12864
 */
export function resolveAncestor(
  ppid: number,
  lookupProcess: ProcessLookup,
  lookupArgs: ProcessArgsLookup,
  agentId: string | null = null,
  context: AncestorContext = {},
): AncestorAnchor | null {
  let pid = ppid;
  for (let depth = 0; depth < PPID_CHAIN_MAX_DEPTH; depth++) {
    if (pid <= 1) return null;
    const entry = lookupProcess(pid);
    if (!entry || entry.pid <= 1) return null;
    const args = lookupArgs(entry.pid);
    const program = programName(args ?? entry.command);
    if (INIT_PROCESSES.has(program) || INIT_PROCESSES.has(entry.command)) return null;
    if (OWNER_PROCESS_SHELLS.has(program)) {
      if (args === null) return null;
      if (!context.launcherPids?.has(entry.pid) && !isCommandStringShell(args)) {
        return { entry, program, type: 'shell' };
      }
    } else if (!ANCESTOR_WRAPPERS.has(program)) {
      if (KNOWN_HARNESSES.has(program) && (context.hasProvider || !isSharedServer(program, args))) {
        return { entry, program, type: 'harness' };
      }
      return agentId ? { entry, program, type: 'host' } : null;
    }
    pid = entry.ppid;
  }
  return null;
}

/**
 * Key for an ancestor anchor. A plain long-lived shell is the terminal's own
 * identity (`process`, tab tier). A harness, a `CLEO_AGENT_ID`-named host, or a
 * shell with `CLEO_AGENT_ID` identifies one agent (`harness`, pane tier: more
 * specific than the tab), qualified by the env key it runs under, if any.
 */
function anchorKey(
  anchor: AncestorAnchor,
  agentId: string | null,
  under: TerminalKey | undefined,
): TerminalKey {
  const proc = `${anchor.entry.pid}@${anchor.entry.startedAt}`;
  if (anchor.type === 'shell' && !agentId) {
    return { key: `proc:${proc}`, source: 'process', kind: 'process' };
  }
  const agent = agentId ? `#agent=${agentId}` : '';
  const scope = under ? `|${under.key}` : '';
  return {
    key: `harness:${anchor.program}:${proc}${agent}${scope}`,
    source: 'process',
    kind: 'harness',
  };
}

/**
 * The process a process-anchored binding key names (the inverse of
 * `anchorKey`): `harness:<program>:<pid>@<start>[#agent=…][|<env key>]`,
 * `proc:<pid>@<start>` or the legacy `ppid:<pid>@<start>`. `under` is the env
 * key a harness anchor was scoped to, if any. `null` for any other key (an
 * `env:` key records no process).
 *
 * @param key - A terminal binding key.
 * @returns The pid, `ps lstart` start time and scoping env key, or `null`.
 * @task T14708
 */
export function bindingProcess(
  key: string,
): { pid: number; startedAt: string; under: string | null } | null {
  const match = /^(?:harness:[^:]+:|proc:|ppid:)(\d+)@([^#|]+)[^|]*(?:\|(.+))?$/.exec(key);
  if (!match?.[1] || !match[2]) return null;
  return { pid: Number(match[1]), startedAt: match[2], under: match[3] ?? null };
}

/**
 * Whether the process a binding key names still runs: its pid is alive with
 * the start time recorded in the key. A live pid whose start time `ps` cannot
 * read counts as alive (a failed probe is never proof of death); a live pid
 * with another start time is a reused pid. A key naming no process is `false`;
 * callers must treat such a key as unknown, never as dead.
 *
 * @param key - A terminal binding key.
 * @param isAlive - Pid probe. @defaultValue {@link isPidAlive}
 * @param readEntry - Process-table reader. @defaultValue {@link readProcessEntry}
 * @returns `true` while the bound process runs.
 * @task T14708
 */
export function isBindingProcessLive(
  key: string,
  isAlive: (pid: number) => boolean = isPidAlive,
  readEntry: ProcessLookup = readProcessEntry,
): boolean {
  const proc = bindingProcess(key);
  if (!proc || !isAlive(proc.pid)) return false;
  const entry = readEntry(proc.pid);
  return entry === null || entry.startedAt === proc.startedAt;
}

/**
 * Whether a provider key names a resumable harness conversation (T14996): one
 * whose source row is marked {@link TerminalKeySource.resumable}.
 *
 * @param key - A provider key.
 * @returns `true` for `claude --resume` / `codex resume` ids.
 * @task T14996
 */
export function isResumableProviderKey(key: TerminalKey): boolean {
  return (
    key.kind === 'provider' &&
    TERMINAL_KEY_SOURCES.some((s) => s.envVar === key.source && s.resumable === true)
  );
}

/** Interactive / script shells skipped by {@link resolveOwnerProcess}, beyond the launchers. */
export const OWNER_PROCESS_SHELLS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'tcsh',
  'csh',
  'pwsh',
  'powershell',
  'nu',
  'xonsh',
]);

/** Maximum number of ancestors {@link resolveOwnerProcess} inspects. */
export const OWNER_PROCESS_MAX_DEPTH = 8 as const;

/**
 * Resolve the long-lived process that OWNS the calling `cleo` invocation
 * (T12506): the nearest ancestor that is neither a launcher
 * ({@link PPID_CHAIN_LAUNCHERS}) nor a shell ({@link OWNER_PROCESS_SHELLS}).
 *
 * Agent harnesses run each tool call in a fresh `sh -c`, so the parent shell
 * dies the moment `cleo orchestrate spawn` returns; the harness above it
 * (e.g. `claude`, `codex`) lives as long as the agents it spawned. The worktree
 * lock records this process so its liveness keeps the lock held. When every
 * inspected ancestor is skippable, the last one read is returned.
 *
 * @param ppid - Parent pid to start from (defaults to `process.ppid`).
 * @param lookupProcess - Process-table reader (defaults to {@link readProcessEntry}).
 * @returns The owner process, or `null` when the chain cannot be read.
 */
export function resolveOwnerProcess(
  ppid: number = process.ppid,
  lookupProcess: ProcessLookup = readProcessEntry,
): ProcessAncestor | null {
  let pid = ppid;
  let last: ProcessAncestor | null = null;
  for (let depth = 0; depth < OWNER_PROCESS_MAX_DEPTH && pid > 1; depth++) {
    const entry = lookupProcess(pid);
    if (!entry) break;
    last = entry;
    if (!PPID_CHAIN_LAUNCHERS.has(entry.command) && !OWNER_PROCESS_SHELLS.has(entry.command)) {
      return entry;
    }
    pid = entry.ppid;
  }
  return last;
}

/**
 * Resolve the calling terminal's identity keys, most specific first (T12499).
 *
 * Every {@link TERMINAL_KEY_SOURCES} row whose variable is set contributes one
 * key. A caller inside a linked git worktree ({@link worktreeKeyFor}, from
 * `options.cwd` or the {@link setCallerDirectory} registration) gets a
 * `worktree` key after any agent key and before the provider key (T14869). The ancestor walk ({@link resolveAncestor}) then runs: with no env key
 * its anchor is the only key; under env keys an agent-level anchor (a harness,
 * or `CLEO_AGENT_ID`) is appended as the most specific key. Under a provider
 * key only a {@link KNOWN_HARNESSES} anchor is appended, scoped to the key the
 * caller binds (the agent key, else the provider key): it identifies nobody,
 * but records the harness process so `session end --stale` can prove the
 * session gone (T14741). The walk is memoised per process.
 *
 * Only the provider key of the caller's NEAREST harness counts
 * (`chooseProvider`, T15661): ids inherited from an outer harness are
 * dropped, and when none can be proven the caller's own, one `ambiguous` key
 * replaces every env and process key, so the caller matches no session.
 *
 * Synchronous and database-free; binding persistence and lookup live in
 * `store/session-binding-store.ts`.
 *
 * @param options - Environment / process-table overrides (tests inject these).
 * @returns Ordered identity keys; empty when nothing identifies the terminal.
 *
 * @example
 * ```ts
 * resolveTerminalKeys({ env: { TMUX: '/tmp/tmux-501/default,123,0', TMUX_PANE: '%3' } });
 * // → [{ key: 'env:TMUX_PANE=/tmp/tmux-501/default,123,0|%3', source: 'TMUX_PANE', kind: 'multiplexer' }]
 * ```
 */
export function resolveTerminalKeys(options: ResolveTerminalKeysOptions = {}): TerminalKey[] {
  const keys = resolveEnvAndAncestorKeys(options);
  const dir = options.cwd === undefined ? callerDirectory : options.cwd;
  const worktree = dir === null ? null : worktreeKeyFor(dir);
  // T14869: below an explicit agent key, above the shared provider key.
  if (worktree) keys.splice(keys[0]?.kind === 'agent' ? 1 : 0, 0, worktree);
  // Without a provider, the process anchor already includes the agent name.
  // A shared worktree or a pane/tab without an anchor needs its own qualifier.
  const agentId = envValue(options.env ?? process.env, 'CLEO_AGENT_ID');
  if (agentId && !keys.some((k) => k.kind === 'agent')) {
    const shared = worktree ?? (keys.some((k) => k.kind === 'harness') ? undefined : keys[0]);
    if (shared)
      keys.unshift({ key: `${shared.key}|agent:${agentId}`, source: shared.source, kind: 'agent' });
  }
  return keys;
}

/**
 * Strip the per-agent qualification from a caller's terminal keys so the
 * resulting list matches what the parent process (without `CLEO_AGENT_ID`)
 * resolved and bound (T15242).
 *
 * Inverse of the `CLEO_AGENT_ID` branches in {@link resolveTerminalKeys}:
 * - drops explicit `agent` keys (`<shared>|agent:<id>`);
 * - for a `harness` key carrying `#agent=<id>`:
 *   - a {@link KNOWN_HARNESSES} anchor drops `#agent=<id>` (and re-scopes its
 *     `|under` from the agent key back to the provider key when present);
 *   - an {@link OWNER_PROCESS_SHELLS} anchor reverts to `proc:<pid>@<start>`
 *     when unscoped (bare shell), or is dropped when scoped under an env key
 *     (multiplexer pane or terminal tab);
 *   - a generic host anchor (anchored only because `CLEO_AGENT_ID` was set) is
 *     dropped.
 *
 * @param keys - Identity keys resolved for the calling agent.
 * @returns The parent's identity keys in the same precedence order.
 * @task T15242
 */
export function parentTerminalKeys(keys: readonly TerminalKey[]): TerminalKey[] {
  const agent = keys.find((k) => k.kind === 'agent');
  const provider = keys.find((k) => k.kind === 'provider');
  const parent: TerminalKey[] = [];
  for (const key of keys) {
    if (key.kind === 'agent') continue;
    if (key.kind === 'harness') {
      const match = /^harness:([^:]+):(\d+@[^|]+?)#agent=[^|]+(?:\|(.+))?$/.exec(key.key);
      if (match?.[1] && match[2]) {
        const [, program, proc, under] = match;
        if (KNOWN_HARNESSES.has(program)) {
          const parentUnder = provider && agent && under === agent.key ? provider.key : under;
          parent.push({
            key: `harness:${program}:${proc}${parentUnder ? `|${parentUnder}` : ''}`,
            source: key.source,
            kind: 'harness',
          });
        } else if (OWNER_PROCESS_SHELLS.has(program) && !under) {
          parent.push({
            key: `proc:${proc}`,
            source: key.source,
            kind: 'process',
          });
        }
        continue;
      }
    }
    parent.push(key);
  }
  return parent;
}

/** {@link resolveTerminalKeys} without the worktree key: env keys and the ancestor anchor. */
function resolveEnvAndAncestorKeys(options: ResolveTerminalKeysOptions): TerminalKey[] {
  const env = options.env ?? process.env;
  const keys: TerminalKey[] = [];
  for (const source of TERMINAL_KEY_SOURCES) {
    const value = envValue(env, source.envVar);
    if (value === null) continue;
    const qualifiers = [source.qualifierEnvVar, ...(source.extraQualifierEnvVars ?? [])]
      .map((name) => envValue(env, name))
      .filter((q): q is string => q !== null);
    keys.push({
      key: `env:${source.envVar}=${[...qualifiers, value].join('|')}`,
      source: source.envVar,
      kind: source.kind,
    });
  }
  const agentId = envValue(env, 'CLEO_AGENT_ID');
  const providers = keys.filter((k) => k.kind === 'provider');
  if (providers.length > 0) {
    const choice = resolveProviderChoice(options, providers);
    const terminal = keys.filter((k) => k.kind !== 'provider');
    if (choice.type === 'ambiguous') {
      // The pane and tab are left out too: the outer agent may own them.
      return [
        {
          key: `ambiguous:${providers.map((k) => k.key).join('&')}`,
          source: providers.map((k) => k.source).join(', '),
          kind: 'ambiguous',
        },
      ];
    }
    if (choice.type === 'inherited') {
      return [...terminal, anchorKey(choice.anchor, agentId, terminal[0])];
    }
    const { provider } = choice;
    const own = [provider, ...terminal];
    // T14269: Agent-tool teammates inherit their harness's provider id, so the
    // provider key names the SHARED harness session. `CLEO_AGENT_ID` names one
    // agent inside it, as a more specific key ahead of the shared one.
    const owner: TerminalKey =
      agentId === null
        ? provider
        : { key: `${provider.key}|agent:${agentId}`, source: provider.source, kind: 'agent' };
    const withOwner = agentId === null ? own : [owner, ...own];
    // T14741: a provider id records no process, so nothing could prove the
    // session gone. The harness it runs under is appended, scoped to the key
    // the caller binds, so `session end --stale` can judge it by that process.
    const anchor = resolveAnchor(options, agentId, provider.key);
    return anchor?.type === 'harness'
      ? [...withOwner, anchorKey(anchor, agentId, owner)]
      : withOwner;
  }
  const anchor = resolveAnchor(options, agentId, null);
  if (!anchor) return keys;
  if (keys.length === 0) return [anchorKey(anchor, agentId, undefined)];
  // Env tab / pane keys are inherited by every descendant, so two harnesses
  // (or two CLEO_AGENT_ID agents) under one ssh login, CI step or tab would
  // share them. An agent-level anchor below them is appended as the more
  // specific key; a plain shell anchor IS the tab and adds nothing.
  if (anchor.type === 'shell' && !agentId) return keys;
  return [...keys, anchorKey(anchor, agentId, keys[0])];
}

/**
 * Set on `globalThis` by a process that answers for other processes (the warm
 * CLI daemon, T15090) to a getter returning the current caller's start time;
 * absent in a direct CLI process. With `process.ppid` it identifies the caller
 * process for {@link liveAnchors}: a pid alone can be recycled by a later
 * caller in another terminal.
 */
export const CALLER_START_KEY: unique symbol = Symbol.for('cleocode.sessions.callerStart');

/** One memo of values resolved for the live caller ({@link memoLive}). */
type LiveMemo<T> = Map<string, { readonly value: T }>;

/** Most entries each live memo keeps (a direct CLI process needs one). */
const LIVE_ANCHOR_MEMO_MAX = 64;

/**
 * Memoised ancestor anchors of the live process, by parent pid, the caller's
 * start time ({@link CALLER_START_KEY}, '' in a direct process),
 * `CLEO_AGENT_ID` ('' = unset) and the provider key ('' = none). Bounded: the oldest entry goes first.
 */
const liveAnchors: LiveMemo<AncestorAnchor | null> = new Map();

/** Memoised {@link chooseProvider} results of the live process, keyed like {@link liveAnchors}. */
const liveProviderChoices: LiveMemo<ProviderChoice> = new Map();

/** Process rows read for the live caller, shared by the provider and the anchor walk. */
const liveRows: LiveMemo<ProcessRow | null | undefined> = new Map();

/** The live caller's part of a memo key: its parent pid and its own start time. */
function liveCallerPrefix(): string {
  const callerStart = Reflect.get(globalThis, CALLER_START_KEY);
  return `${process.ppid}:${typeof callerStart === 'string' ? callerStart : ''}:`;
}

/**
 * `compute()` memoised for the live caller. Keyed by the parent pid and its
 * start time as well as `key`: the warm CLI daemon (T15090) runs many callers
 * in one process and presents each caller's pid as process.ppid, and a recycled
 * pid must not reuse an earlier caller's value.
 */
function memoLive<T>(memo: LiveMemo<T>, key: string, compute: () => T): T {
  const memoKey = liveCallerPrefix() + key;
  const known = memo.get(memoKey);
  if (known) return known.value;
  const value = compute();
  if (memo.size >= LIVE_ANCHOR_MEMO_MAX) {
    const oldest = memo.keys().next().value;
    if (oldest !== undefined) memo.delete(oldest);
  }
  memo.set(memoKey, { value });
  return value;
}

/**
 * Set on `globalThis` by the CLI entry to what its launcher passed in `CLEO_LAUNCHER_PARENT`:
 * `<launcher pid>:<pid of the launcher's parent>` (T16024).
 */
export const LAUNCHER_PARENT_KEY: unique symbol = Symbol.for('cleocode.sessions.launcherParent');

/**
 * The parent of the launcher that started this process. An inherited value names another launcher,
 * and one that leads back to the launcher or to this process is no parent.
 */
function launcherParent(): number | null {
  const passed = Reflect.get(globalThis, LAUNCHER_PARENT_KEY);
  const match = typeof passed === 'string' ? /^(\d+):(\d+)$/.exec(passed) : null;
  if (!match || match[1] === match[2]) return null;
  const parent = Number(match[2]);
  return Number(match[1]) === process.ppid && parent !== process.pid ? parent : null;
}

/**
 * {@link readProcessRow}, at most once per pid for the live caller. CLEO's launcher stands between
 * the CLI and its caller: when `ps` cannot read it, the walk goes on at the parent it passed.
 */
function readLiveRow(pid: number): ProcessRow | null {
  const read = (): ProcessRow | null | undefined => {
    const parent = pid === process.ppid ? launcherParent() : null;
    if (parent === null) return queryProcessRow(pid);
    const launcher = { pid, ppid: parent, startedAt: '', command: 'cleo' };
    return queryProcessRow(pid, true, false) ?? { entry: launcher, args: null };
  };
  return memoLive(liveRows, String(pid), read) ?? null;
}

/**
 * The running ancestor that `ps` could not read for the live caller, or `null` (T15970).
 * {@link resolveTerminalKeys} then names no harness although there may be one. A `ps` that is
 * missing or that a sandbox does not let run is not reported: no harness is ever known there.
 */
export function unreadAncestor(): number | null {
  const prefix = liveCallerPrefix();
  for (const [key, { value }] of liveRows) {
    if (value !== undefined || !key.startsWith(prefix)) continue;
    const pid = Number(key.slice(prefix.length));
    if (isPidAlive(pid)) return pid;
  }
  return null;
}

/** Whether this host has a `ps` that CLEO may start, whatever it answers. */
function canRunPs(): boolean {
  if (process.platform === 'win32') return false;
  try {
    execFileSync(
      'ps',
      ['-p', String(process.pid)],
      boundedExecOptions({ timeout: 1000, stdio: 'ignore' }),
    );
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM';
  }
}

/**
 * Whether an agent harness runs above the caller, read up to init (T15876). `unread` proves
 * neither: `ps` ran and failed for an ancestor, twice. `no-ps`: this host has no `ps` CLEO may run.
 *
 * @param ppid - Parent pid to start from. @defaultValue `process.ppid`
 * @param readRow - Process-table reader. @defaultValue the live table
 * @returns `none` only when every ancestor was read and none is a harness.
 * @task T15876
 */
export function harnessAbove(
  ppid: number = process.ppid,
  readRow: ProcessRowLookup = (pid) => readLiveRow(pid) ?? readProcessRow(pid),
): 'none' | 'harness' | 'unread' | 'no-ps' {
  let pid = ppid;
  for (let depth = 0; depth < 64; depth++) {
    if (pid <= 1) return 'none';
    const row = readRow(pid);
    if (!row) return canRunPs() ? 'unread' : 'no-ps';
    if (KNOWN_HARNESSES.has(programName(row.args ?? row.entry.command))) return 'harness';
    pid = row.entry.ppid;
  }
  return 'unread';
}

/**
 * Whether the key names no agent program and no conversation: a shell, `node` or any other program
 * that ran a script under `CLEO_AGENT_ID`. It ends with its script (T16461). Keys of a place
 * (worktree, pane, tab) name neither. An `ambiguous` key carries several conversations (T16472).
 *
 * @param key - A caller's or a recorded key.
 * @returns `true` when the key is no sign of an agent.
 * @task T16461
 */
export function namesNoAgent(key: Pick<TerminalKey, 'key'>): boolean {
  if (key.key.startsWith('ambiguous:') || conversationKey([key])) return false;
  const program = /^harness:([^:]+):/.exec(key.key)?.[1];
  return program === undefined || !KNOWN_HARNESSES.has(program);
}

/**
 * Whether the caller is a script that the holder of a session runs: the recorded process is above
 * it, with no other agent program between them (T16461). Such a script is no second copy. With a
 * conversation id it must name the session, as a command that the holder runs directly (T16468).
 *
 * @param holder - The recorded key of the process that holds the session.
 * @param keys - The caller's identity keys.
 * @param sessionId - The session.
 * @returns `true` only when the holder was found above the caller.
 * @task T16461
 */
export function isScriptOf(
  holder: string,
  keys: readonly TerminalKey[],
  sessionId: string,
): boolean {
  const proc = bindingProcess(holder);
  if (!proc) return false;
  if (!keys.every(namesNoAgent) && resolveSessionIdFromEnv() !== sessionId) return false;
  let pid = process.ppid;
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    const row = readLiveRow(pid);
    if (!row) return false;
    if (pid === proc.pid) return row.entry.startedAt === proc.startedAt;
    if (KNOWN_HARNESSES.has(programName(row.args ?? row.entry.command))) return false;
    pid = row.entry.ppid;
  }
  return false;
}

/** Whether `options` inject no process reader, so the live process table is read. */
function readsLiveProcess(options: ResolveTerminalKeysOptions): boolean {
  return (
    options.ppid === undefined &&
    options.lookupProcess === undefined &&
    options.lookupArgs === undefined
  );
}

/**
 * {@link chooseProvider} for the calling process, memoised when live. The
 * common case, one key exported by the harness recorded for it, reads that
 * harness from its hint (T14744) and so costs no extra `ps` spawn.
 */
function resolveProviderChoice(
  options: ResolveTerminalKeysOptions,
  providers: readonly TerminalKey[],
): ProviderChoice {
  if (!readsLiveProcess(options)) {
    const lookupProcess = options.lookupProcess ?? readProcessEntry;
    const lookupArgs = options.lookupArgs ?? readProcessArgs;
    return chooseProvider(providers, options.ppid ?? process.ppid, (pid) => {
      const entry = lookupProcess(pid);
      return entry && { entry, args: lookupArgs(pid) };
    });
  }
  return memoLive(liveProviderChoices, providers.map((p) => p.key).join('&'), () => {
    const [only] = providers;
    const stored =
      only && providers.length === 1 ? parseHint(readHarnessHints()[hintId(only.key)]) : null;
    const hint = stored && providerVarOf(stored.entry.command) === only?.source ? stored : null;
    return chooseProvider(providers, process.ppid, readLiveRow, hint);
  });
}

/**
 * The calling process's ancestor anchor ({@link resolveAncestor}), memoised
 * for the live process: its ancestry cannot change, so it is walked at most
 * once per process (and agent id) even though resolution runs per dispatch.
 * The live walk ({@link resolveLiveAnchor}) reads each ancestor once;
 * under a provider key it also reads and records the harness the key ran
 * under last, so repeated `cleo` calls in one harness cost one `ps` spawn
 * (T14744). Injected process readers are never memoised.
 */
function resolveAnchor(
  options: ResolveTerminalKeysOptions,
  agentId: string | null,
  providerKey: string | null,
): AncestorAnchor | null {
  const launcherPids = launcherPidsOf(options.env ?? process.env);
  if (!readsLiveProcess(options)) {
    return resolveAncestor(
      options.ppid ?? process.ppid,
      options.lookupProcess ?? readProcessEntry,
      options.lookupArgs ?? readProcessArgs,
      agentId,
      { launcherPids, hasProvider: providerKey !== null },
    );
  }
  return memoLive(liveAnchors, `${agentId ?? ''}:${providerKey ?? ''}`, () =>
    resolveLiveAnchor(process.ppid, readLiveRow, agentId, providerKey, launcherPids),
  );
}
