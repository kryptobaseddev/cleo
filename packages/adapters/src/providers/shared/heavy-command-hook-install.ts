/**
 * Install CLEO's heavy-command hook into a project's provider configs (T12983).
 *
 * The hook (`cleo hook heavy-command`, in `@cleocode/cleo`) runs before every
 * shell command an agent issues and routes heavy work (tests, builds,
 * typechecks, installs) through `cleo run`, the machine-wide resource budget.
 * Delivery per provider:
 *
 * - Claude Code: a `PreToolUse` / `Bash` hook in
 *   `<project>/.claude/settings.local.json`: project-level but per machine,
 *   which fits a per-machine budget. When git does not ignore that file yet,
 *   a marked block in the repository's `info/exclude` keeps it out of git.
 * - Codex: the same hook, with the Stop dispatcher, in the user-global
 *   `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`, T14999). Codex
 *   keys hook trust by that file's absolute path, so the user reviews and
 *   trusts it once per machine in `/hooks`; a project `.codex/hooks.json`
 *   is asked about again in every new checkout path. Hooks an earlier build
 *   wrote to project files are migrated out.
 * - opencode: a `tool.execute.before` / `tool.execute.after` plugin at
 *   `<project>/.opencode/plugins/cleo-heavy-command.js`.
 * - Kimi: not installed. Kimi reads hooks only from the global
 *   `config.toml` (`KIMI_CODE_HOME`, else `~/.kimi-code`); `cleo hook` speaks
 *   its protocol for manual `[[hooks]]` entries (`../kimi/install.ts`).
 *
 * Project-level otherwise: Codex's file is the one user-global config CLEO
 * writes, and only its own hook objects in it; the hooks find the project
 * from the working directory at run time and do nothing outside a CLEO
 * project. The hook command decides cheaply before it starts `cleo` (a tool name must appear as a whole
 * word), guards against a missing or older `cleo`, and always exits 0. Only
 * CLEO's own hook object is ever added, replaced or removed: a user hook that
 * shares its matcher group stays. Claude Code keeps its subagent identity hook
 * when heavy command handling is disabled.
 *
 * @task T12983
 * @epic T12978
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getProviderAskTool, updateJsonConfigFile } from '@cleocode/caamp';
import type {
  CodexGlobalHookPlan,
  CodexProjectHookMigration,
  HeavyCommandHookMode,
  HookJsonValue,
} from '@cleocode/contracts';
import type {
  HookConfigEdit,
  HookConfigObject,
} from '@cleocode/contracts/project-hook-delivery.js';
import { boundedExecOptions } from '@cleocode/paths';
import { appendHookEntry, CLEO_HOOK_MARKER, hookMap, isPlainObject } from './hook-config.js';

/** Identifies the heavy-command hook among CLEO's hook commands. */
export const HEAVY_COMMAND_HOOK_ID = 'cleo hook heavy-command';

/** Seconds a harness waits for the hook before it runs the command unchanged. */
export const HEAVY_COMMAND_HOOK_TIMEOUT_SEC = 20;

/** File name of the generated opencode plugin. */
export const OPENCODE_HEAVY_COMMAND_PLUGIN = 'cleo-heavy-command.js';

/**
 * Tool names that send a shell call on to `cleo hook`: a superset of the
 * command words `run-class` treats as heavy (test runners, compilers,
 * bundlers, linters, package managers and their exec runners, cargo, go).
 * Matched as whole words only, so `cat test-notes.md` never starts `cleo`;
 * recognition proper stays in `run-class` inside `cleo hook`.
 */
export const HEAVY_TOOL_WORDS: readonly string[] = Object.freeze([
  'vitest',
  'jest',
  'mocha',
  'ava',
  'tap',
  'playwright',
  'pytest',
  'rspec',
  'phpunit',
  'tsc',
  'tsup',
  'turbo',
  'vite',
  'esbuild',
  'webpack',
  'rollup',
  'next',
  'nx',
  'biome',
  'eslint',
  'svelte-check',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'pnpx',
  'bunx',
  'cargo',
  'go',
]);

/**
 * What a sync did to one config file. `skipped`: the project is the user's
 * home directory, whose provider configs are the user-global ones.
 */
export type HeavyHookSyncResult = 'installed' | 'updated' | 'removed' | 'unchanged' | 'skipped';

/**
 * `path` through the native realpath, which returns the case stored on disk,
 * so a differently cased spelling of the home directory on a case-insensitive
 * volume still matches it (T13227 review).
 */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A config path cannot be created because something on the way to it exists
 * but is not a directory (T13124: a stray empty `<project>/.codex` file made
 * `mkdirSync` throw `EEXIST` and aborted the Codex install). Nothing is
 * written; the delivery reports the provider as `blocked`.
 */
export class HeavyHookPathBlockedError extends Error {
  /** The existing path that is not a directory. */
  readonly path: string;

  /**
   * @param path - the existing non-directory path.
   * @param target - the config file that would have lived under it.
   */
  constructor(path: string, target: string) {
    super(`${path} exists but is not a directory, so ${target} cannot be created under it`);
    this.name = 'HeavyHookPathBlockedError';
    this.path = path;
  }
}

/**
 * The nearest existing path at or above `dir` when it is NOT a directory, or
 * `null` when the nearest existing one is a directory (so `mkdir -p dir`
 * can succeed). Errors other than "does not exist" return `null` and are left
 * to the write that follows.
 *
 * @param dir - the directory a config file needs.
 */
export function nonDirectoryAncestor(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    try {
      return statSync(cur).isDirectory() ? null : cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * A Claude Code settings write CLEO refuses because it would change something
 * other than the project's own, writable file (T15705). Nothing is written.
 */
export class ClaudeSettingsRefusedError extends Error {
  /** What the user can do about it. */
  readonly remedy: string;

  /**
   * @param message - the path and the reason.
   * @param remedy - what the user can do about it.
   */
  constructor(message: string, remedy: string) {
    super(message);
    this.name = 'ClaudeSettingsRefusedError';
    this.remedy = remedy;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false; // Not there yet, or a file is in the way: the write reports that itself.
  }
}

/**
 * Refuse a project Claude settings file that a link leads outside the project,
 * or that is read-only: CAAMP's writer follows links and replaces the file by
 * a rename, so either would be changed. A link that stays inside the project is
 * fine. Call it directly before each write.
 *
 * @param projectDir - the project root.
 * @param relPath - the settings file, relative to the project.
 * @returns the absolute settings path.
 * @throws {@link ClaudeSettingsRefusedError} when CLEO must not write it.
 */
export function assertClaudeSettingsWritable(
  projectDir: string,
  relPath: string = CLAUDE_LOCAL_SETTINGS,
): string {
  const target = join(resolve(projectDir), relPath);
  for (const path of [dirname(target), target]) {
    if (!isSymlink(path)) continue;
    let real: string | null = null;
    try {
      real = realpathSync.native(path);
    } catch {
      // A dangling link: a write would create a file wherever it points.
    }
    const rel = real === null ? '..' : relative(canonical(projectDir), real);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new ClaudeSettingsRefusedError(
        `${path} is a link to ${real === null ? 'a missing target' : `${real}, outside the project`}, so CLEO does not write through it`,
        `replace the link ${path} with a ${path === target ? 'file' : 'directory'} of the project's own`,
      );
    }
  }
  if (existsSync(target) && (statSync(target).mode & 0o200) === 0) {
    throw new ClaudeSettingsRefusedError(
      `${target} is read-only, so CLEO does not replace it`,
      `make ${target} writable (chmod u+w)`,
    );
  }
  return target;
}

/** Create `dirname(target)`, or throw {@link HeavyHookPathBlockedError} when a file is in the way. */
function ensureParentDir(target: string): void {
  const blocked = nonDirectoryAncestor(dirname(target));
  if (blocked !== null) throw new HeavyHookPathBlockedError(blocked, target);
  mkdirSync(dirname(target), { recursive: true });
}

/**
 * Whether `projectDir` is the user's home directory. There,
 * `<home>/.claude/settings.local.json`, `<home>/.codex/hooks.json` and
 * `<home>/.opencode/` act as user-global configs, and CLEO installs this
 * hook per project only, so the installers skip it.
 *
 * @param projectDir - the project root an installer was given.
 * @param home - the home directory (injectable for tests).
 */
export function isUserHomeDir(projectDir: string, home: string = homedir()): boolean {
  return canonical(projectDir) === canonical(home);
}

/**
 * The context line an older CLEO gets: its `cleo` has no `cleo hook` (and so
 * no `cleo run`), so the command runs unchanged and ungoverned. A
 * Claude-style `PreToolUse` answer; no single quotes (it is inlined into a
 * single-quoted `sh` word).
 */
export const OLDER_CLEO_HOOK_ANSWER = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    additionalContext:
      '[cleo] This may be a heavy command, but the cleo on PATH predates cleo hook and ' +
      'cleo run, so it runs outside the machine-wide resource budget. Upgrade CLEO to govern it.',
  },
});

/** File-name prefix of the "this cleo has no `cleo hook`" markers in `$TMPDIR`. */
export const OLDER_CLEO_MARKER_PREFIX = 'cleo-hook-unsupported-';

/**
 * Delete this user's older-CLEO markers, so a CLEO that has just installed the
 * hook is asked again at once instead of after the marker lapses.
 *
 * @param dir - the directory the hook command keeps markers in
 *   (`$XDG_RUNTIME_DIR`, else `$TMPDIR`).
 * @returns how many markers were removed.
 */
export function clearOlderCleoMarkers(
  dir: string = process.env.XDG_RUNTIME_DIR || tmpdir(),
): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(OLDER_CLEO_MARKER_PREFIX)) continue;
    try {
      rmSync(join(dir, name), { force: true });
      removed++;
    } catch {
      // Someone else's marker, or already gone.
    }
  }
  return removed;
}

/** Quote `text` as one `sh` word (also valid in zsh, bash and fish). */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The guard script both JSON configs run, a POSIX `sh` script that always
 * exits 0 (exit 2 would block the agent's command):
 *
 * 1. no `cleo` on PATH: print nothing (harmless on a machine without CLEO);
 * 2. no {@link HEAVY_TOOL_WORDS} or Claude Code identity trigger: print nothing
 *    without starting `cleo`. This is what most shell calls cost: one `sed`;
 * 3. this `cleo` is known to lack `cleo hook`: print
 *    {@link OLDER_CLEO_HOOK_ANSWER} without starting `cleo`. The marker lives
 *    in `$XDG_RUNTIME_DIR` (else `$TMPDIR`, else `/tmp`), is keyed on the
 *    resolved `cleo` path AND the directory (a version-manager shim such as
 *    mise's resolves a different `cleo` per project), must be a regular file
 *    the user owns (never a symlink), and lapses when the binary is newer,
 *    after an hour, or when a newer CLEO installs the hook
 *    ({@link clearOlderCleoMarkers});
 * 4. otherwise ask `cleo hook heavy-command` and print its answer when it is
 *    a JSON object. Only the older-CLEO signature (exit 127 with "Unknown
 *    command" on stderr) writes the marker (created with `mktemp`, moved into
 *    place) and prints the notice; any other failure, such as a current CLEO
 *    killed under memory pressure, fails open silently and asks again on the
 *    next call.
 */
function heavyCommandGuardScript(provider: 'claude-code' | 'codex'): string {
  const words =
    provider === 'claude-code'
      ? [...HEAVY_TOOL_WORDS, 'cleo', 'agent_id'].join('|')
      : HEAVY_TOOL_WORDS.join('|');
  const old = `printf '%s\\n' '${OLDER_CLEO_HOOK_ANSWER}'`;
  return [
    'command -v cleo >/dev/null 2>&1 || exit 0',
    'in="$(cat)"',
    'set -f',
    'hit=',
    // `[\]` (not `\\`) matches a backslash: it survives fish's quoting under Codex.
    `for w in $(printf '%s' "$in" | sed 's/[\\][nrt]/ /g; s/[^A-Za-z0-9_./@+-]/ /g'); do case "\${w##*/}" in ${words}) hit=1; break;; esac; done`,
    '[ -n "$hit" ] || exit 0',
    'p="$(command -v cleo)"',
    `d="\${XDG_RUNTIME_DIR:-\${TMPDIR:-/tmp}}"`,
    `k="$d/${OLDER_CLEO_MARKER_PREFIX}$(printf '%s|%s' "$p" "$PWD" | cksum | tr -c '0-9' '-')"`,
    `if [ -f "$k" ] && [ ! -L "$k" ] && [ -O "$k" ] && ! [ "$p" -nt "$k" ] && [ -n "$(find "$k" -mmin -60 2>/dev/null)" ]; then ${old}; exit 0; fi`,
    'e="$(mktemp 2>/dev/null)" || e=',
    // Only the older-CLEO signature (exit 127, "Unknown command hook") writes the
    // marker; a crash or kill of a current CLEO fails open and asks again next time.
    `if out="$(printf '%s' "$in" | ${HEAVY_COMMAND_HOOK_ID} --provider ${provider} 2>"\${e:-/dev/null}")"; then case "$out" in "{"*) printf '%s\\n' "$out";; esac; else rc=$?; if [ "$rc" = 127 ] && [ -n "$e" ] && grep -q 'Unknown command' "$e" 2>/dev/null; then t="$(mktemp "$k.XXXXXX" 2>/dev/null)" && mv -f "$t" "$k"; ${old}; fi; fi`,
    '[ -z "$e" ] || rm -f "$e"',
    'exit 0',
  ].join('; ');
}

/**
 * The hook command line for a JSON hook config, ending in the `# cleo-hook`
 * marker. Claude Code runs hook commands through `sh -c`, so its line is the
 * guard script itself. Codex runs them through the user's login shell
 * (`$SHELL -lc`, which may be fish), so its line hands the script to
 * `/bin/sh -c` as one quoted word.
 *
 * @param provider - the harness protocol to answer in.
 * @returns the command line for the provider's config.
 *
 * @example
 * ```ts
 * heavyCommandHookCommand('claude-code');
 * // command -v cleo >/dev/null 2>&1 || exit 0; in="$(cat)"; set -f; …; exit 0 # cleo-hook
 * heavyCommandHookCommand('codex');
 * // /bin/sh -c 'command -v cleo >/dev/null 2>&1 || exit 0; …' # cleo-hook
 * ```
 */
export function heavyCommandHookCommand(provider: 'claude-code' | 'codex'): string {
  const script = heavyCommandGuardScript(provider);
  const line = provider === 'codex' ? `/bin/sh -c ${shellWord(script)}` : script;
  return `${line} ${CLEO_HOOK_MARKER}`;
}

/**
 * CLEO's hook object (one element of a matcher group's `hooks` array).
 *
 * @param provider - `claude-code` or `codex`.
 */
export function heavyCommandHookObject(provider: 'claude-code' | 'codex'): Record<string, unknown> {
  return {
    type: 'command',
    command: heavyCommandHookCommand(provider),
    timeout: HEAVY_COMMAND_HOOK_TIMEOUT_SEC,
  };
}

/**
 * The `hooks.PreToolUse` matcher group CLEO adds when none of the user's
 * groups holds its hook yet (Claude Code and Codex both match `Bash`).
 *
 * @param provider - `claude-code` or `codex`.
 */
export function heavyCommandHookEntry(provider: 'claude-code' | 'codex'): Record<string, unknown> {
  return { matcher: 'Bash', hooks: [heavyCommandHookObject(provider)] };
}

/** Whether one hook object is CLEO's heavy-command hook. */
export function isHeavyHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(HEAVY_COMMAND_HOOK_ID)
  );
}

/**
 * Put `desired` in place of CLEO's first hook object of one kind under
 * `hooks.<event>`, drop any other copies, and drop a matcher group only when
 * CLEO's hook was all it held. `desired: null` removes CLEO's hook everywhere.
 *
 * @param event - the hook event (`PreToolUse` for heavy-command, `Stop` for ask-enforce).
 * @param isMine - recognises CLEO's hook object of this kind.
 * @returns whether the groups changed, and whether CLEO's hook was found.
 */
function placeHeavyHook(
  hooks: Record<string, unknown>,
  desired: Record<string, unknown> | null,
  event = 'PreToolUse',
  isMine: (hook: unknown) => boolean = isHeavyHookObject,
): { readonly changed: boolean; readonly found: boolean } {
  const groups = hooks[event];
  if (groups === undefined) return { changed: false, found: false };
  if (!Array.isArray(groups)) {
    throw new Error(`hooks "${event}" is not an array; not modifying it`);
  }
  let changed = false;
  let found = false;
  const next: unknown[] = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      next.push(group);
      continue;
    }
    const kept: unknown[] = [];
    let groupChanged = false;
    for (const hook of group.hooks) {
      if (!isMine(hook)) {
        kept.push(hook);
      } else if (desired !== null && !found) {
        found = true;
        if (JSON.stringify(hook) !== JSON.stringify(desired)) groupChanged = true;
        kept.push(desired);
      } else {
        groupChanged = true;
      }
    }
    if (!groupChanged) {
      next.push(group);
      continue;
    }
    changed = true;
    if (kept.length > 0) next.push({ ...group, hooks: kept });
  }
  if (changed) hooks[event] = next;
  return { changed, found };
}

/**
 * Add, refresh or (mode `off`) remove CLEO's heavy-command hook in a JSON hook
 * config, through CAAMP's locked atomic writer. Only CLEO's own hook object is
 * touched; a malformed file throws and is left as it is.
 *
 * @param configPath - the config file (created when missing, unless `off`).
 * @param provider - `claude-code` or `codex`.
 * @param mode - the resolved hook mode.
 * @returns what changed.
 */
export async function syncJsonHeavyCommandHook(
  configPath: string,
  provider: 'claude-code' | 'codex',
  mode: HeavyCommandHookMode,
): Promise<HeavyHookSyncResult> {
  if (mode === 'off') {
    if (!existsSync(configPath)) return 'unchanged';
    const removed = await updateJsonConfigFile(configPath, (config) => {
      if (config.hooks === undefined) return false;
      return placeHeavyHook(hookMap(config), null).changed;
    });
    return removed ? 'removed' : 'unchanged';
  }
  ensureParentDir(configPath);
  clearOlderCleoMarkers();
  let result: HeavyHookSyncResult = 'unchanged';
  await updateJsonConfigFile(configPath, (config) => {
    const hooks = hookMap(config);
    const placed = placeHeavyHook(hooks, heavyCommandHookObject(provider));
    if (placed.found) {
      if (placed.changed) result = 'updated';
      return placed.changed;
    }
    const existing = hooks.PreToolUse;
    hooks.PreToolUse = [
      ...(Array.isArray(existing) ? existing : []),
      heavyCommandHookEntry(provider),
    ];
    result = 'installed';
    return true;
  });
  return result;
}

/** The command CLEO's ask-enforce Stop hook runs (T13420); also its marker. */
export const ASK_ENFORCE_HOOK_ID = 'cleo hook ask-enforce';

/**
 * CLEO's ask-enforce Stop hook object (T13420). The script prints the hook's
 * answer only when it is a JSON object and always exits 0, so a machine
 * without `cleo`, or an older `cleo` that lacks the subcommand, never blocks.
 *
 * @param provider - `claude-code` or `codex` (Codex runs hooks through the login shell).
 */
export function askEnforceHookObject(provider: 'claude-code' | 'codex'): Record<string, unknown> {
  const script = `command -v cleo >/dev/null 2>&1 || exit 0; out="$(${ASK_ENFORCE_HOOK_ID} --provider ${provider} 2>/dev/null)"; case "$out" in "{"*) printf '%s\\n' "$out";; esac; exit 0`;
  const line = provider === 'codex' ? `/bin/sh -c ${shellWord(script)}` : script;
  return {
    type: 'command',
    command: `${line} ${CLEO_HOOK_MARKER}`,
    timeout: HEAVY_COMMAND_HOOK_TIMEOUT_SEC,
  };
}

/** Whether one hook object is CLEO's ask-enforce Stop hook. */
export function isAskEnforceHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(ASK_ENFORCE_HOOK_ID)
  );
}

/** The command CLEO's Stop dispatcher runs (T13796); also its marker. */
export const STOP_DISPATCH_HOOK_ID = 'cleo hook stop';

/** Seconds a Stop dispatch may take: the goal tick (60 s at most) and ask-enforce. */
export const STOP_DISPATCH_HOOK_TIMEOUT_SEC = 120;

/** Claude Code's Stop command before T13796, which ended the session on its own. */
export const LEGACY_SESSION_END_STOP_COMMAND = 'cleo session end --quiet # cleo-hook';

/**
 * CLEO's one Stop hook object (T13796): goal tick → ask-enforce. It never ends
 * the session (T13913); {@link sessionEndHookObject} does, on `SessionEnd`.
 * Like the ask-enforce script, it forwards only a JSON answer and always exits
 * 0, so a machine without `cleo` (or with an older one) is never blocked.
 *
 * @param provider - `claude-code` or `codex` (Codex runs hooks through the login shell).
 */
export function stopDispatchHookObject(provider: 'claude-code' | 'codex'): Record<string, unknown> {
  const script = `command -v cleo >/dev/null 2>&1 || exit 0; out="$(${STOP_DISPATCH_HOOK_ID} --provider ${provider} 2>/dev/null)"; case "$out" in "{"*) printf '%s\\n' "$out";; esac; exit 0`;
  const line = provider === 'codex' ? `/bin/sh -c ${shellWord(script)}` : script;
  return {
    type: 'command',
    command: `${line} ${CLEO_HOOK_MARKER}`,
    timeout: STOP_DISPATCH_HOOK_TIMEOUT_SEC,
  };
}

/** Whether one hook object is CLEO's Stop dispatcher. */
export function isStopDispatchHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(`${STOP_DISPATCH_HOOK_ID} `)
  );
}

/** The separate Stop hooks the dispatcher folds in: ask-enforce and the old session end. */
function isFoldedStopHook(hook: unknown): boolean {
  return (
    isAskEnforceHookObject(hook) ||
    (isPlainObject(hook) && hook.command === LEGACY_SESSION_END_STOP_COMMAND)
  );
}

/**
 * Leave exactly one CLEO Stop hook, the dispatcher (or, `install: false`,
 * none), in a `hooks` map: the separate ask-enforce and legacy session-end
 * Stop hooks are removed in place, user hooks stay.
 *
 * @param hooks - The config's `hooks` map (edited in place).
 * @param provider - `claude-code` or `codex`.
 * @param install - `false` removes the dispatcher too.
 * @returns whether the map changed.
 */
export function applyStopDispatch(
  hooks: Record<string, unknown>,
  provider: 'claude-code' | 'codex',
  install: boolean,
): boolean {
  const folded = placeHeavyHook(hooks, null, 'Stop', isFoldedStopHook).changed;
  const desired = install ? stopDispatchHookObject(provider) : null;
  const placed = placeHeavyHook(hooks, desired, 'Stop', isStopDispatchHookObject);
  if (desired === null || placed.found) return folded || placed.changed;
  appendHookEntry(hooks, 'Stop', { hooks: [desired] });
  return true;
}

/**
 * Sync CLEO's Stop dispatcher into a JSON hook config through CAAMP's locked
 * atomic writer, folding the separate ask-enforce and session-end Stop hooks
 * into it (T13796). A malformed file throws untouched.
 *
 * @param configPath - the config file (created when missing, unless removing).
 * @param provider - `claude-code` or `codex`.
 * @param install - `false` removes the dispatcher.
 * @returns what changed.
 */
export async function syncJsonStopDispatchHook(
  configPath: string,
  provider: 'claude-code' | 'codex',
  install: boolean,
): Promise<HeavyHookSyncResult> {
  if (!install && !existsSync(configPath)) return 'unchanged';
  if (install) ensureParentDir(configPath);
  let result: HeavyHookSyncResult = 'unchanged';
  await updateJsonConfigFile(configPath, (config) => {
    if (!install && config.hooks === undefined) return false;
    const hooks = hookMap(config);
    const stop = hooks.Stop;
    const had =
      Array.isArray(stop) &&
      stop.some(
        (g) => isPlainObject(g) && Array.isArray(g.hooks) && g.hooks.some(isStopDispatchHookObject),
      );
    if (!applyStopDispatch(hooks, provider, install)) return false;
    result = !install ? 'removed' : had ? 'updated' : 'installed';
    return true;
  });
  return result;
}

/** The command CLEO's SubagentStart lean hook runs (T13667); also its marker. */
export const SUBAGENT_START_HOOK_ID = 'cleo hook subagent-start';

/**
 * CLEO's SubagentStart lean hook object (T13667), Claude Code only. Like the
 * Stop dispatcher, it forwards only a JSON answer and always exits 0, so a
 * machine without `cleo` (or with an older one) never breaks a subagent.
 */
export function subagentStartHookObject(): Record<string, unknown> {
  const script = `command -v cleo >/dev/null 2>&1 || exit 0; out="$(${SUBAGENT_START_HOOK_ID} --provider claude-code 2>/dev/null)"; case "$out" in "{"*) printf '%s\\n' "$out";; esac; exit 0`;
  return {
    type: 'command',
    command: `${script} ${CLEO_HOOK_MARKER}`,
    timeout: HEAVY_COMMAND_HOOK_TIMEOUT_SEC,
  };
}

/** Whether one hook object is CLEO's SubagentStart lean hook. */
export function isSubagentStartHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(`${SUBAGENT_START_HOOK_ID} `)
  );
}

/**
 * Add, refresh or (`install: false`) remove CLEO's SubagentStart lean hook
 * (`hooks.SubagentStart`, T13667) through CAAMP's locked atomic writer. Claude
 * Code only: Codex has no SubagentStart event, and CLEO-spawned agents get the
 * rules from the spawn prompt. Only CLEO's own object is touched; a malformed
 * file throws untouched.
 *
 * @param configPath - Claude Code's `.claude/settings.local.json`.
 * @param install - `false` removes the hook.
 * @returns what changed.
 */
export function syncJsonSubagentStartHook(
  configPath: string,
  install: boolean,
): Promise<HeavyHookSyncResult> {
  return syncJsonEventHook(
    configPath,
    'SubagentStart',
    install ? subagentStartHookObject() : null,
    isSubagentStartHookObject,
  );
}

/** The command CLEO's SessionEnd hook runs (T13913); also its marker. */
export const SESSION_END_HOOK_ID = 'cleo hook session-end';

/** Seconds the SessionEnd hook may take: `cleo session end`, waited for at most 20 s, then detached. */
export const SESSION_END_HOOK_TIMEOUT_SEC = 30;

/**
 * CLEO's SessionEnd hook object (T13913), Claude Code only: the harness
 * session really ended, so the CLEO session ends. A turn's Stop no longer
 * does. A machine without `cleo` (or with an older one) exits 0 silently. Only
 * an end CLEO could not confirm exits 2 with its stderr kept, which Claude Code
 * shows to the user (T15648): that session is still active and holds its claims.
 */
export function sessionEndHookObject(): Record<string, unknown> {
  const script = `command -v cleo >/dev/null 2>&1 || exit 0; ${SESSION_END_HOOK_ID} --provider claude-code >/dev/null; [ $? -eq 2 ] && exit 2; exit 0`;
  return {
    type: 'command',
    command: `${script} ${CLEO_HOOK_MARKER}`,
    timeout: SESSION_END_HOOK_TIMEOUT_SEC,
  };
}

/** Whether one hook object is CLEO's SessionEnd hook. */
export function isSessionEndHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(`${SESSION_END_HOOK_ID} `)
  );
}

/**
 * Leave exactly one CLEO SessionEnd hook (T13913) in a `hooks` map, or
 * (`install: false`) none; user hooks stay.
 *
 * @param hooks - The config's `hooks` map (edited in place).
 * @param install - `false` removes it.
 * @returns whether the map changed.
 */
export function applySessionEndHook(hooks: Record<string, unknown>, install: boolean): boolean {
  const desired = install ? sessionEndHookObject() : null;
  const placed = placeHeavyHook(hooks, desired, 'SessionEnd', isSessionEndHookObject);
  if (desired === null || placed.found) return placed.changed;
  appendHookEntry(hooks, 'SessionEnd', { hooks: [desired] });
  return true;
}

/**
 * Add, refresh or (`install: false`) remove CLEO's SessionEnd hook
 * (`hooks.SessionEnd`, T13913) through CAAMP's locked atomic writer. Claude
 * Code only: Codex has no session-end event. A malformed file throws
 * untouched.
 *
 * @param configPath - Claude Code's `.claude/settings.local.json`.
 * @param install - `false` removes the hook.
 * @returns what changed.
 */
export function syncJsonSessionEndHook(
  configPath: string,
  install: boolean,
): Promise<HeavyHookSyncResult> {
  return syncJsonEventHook(
    configPath,
    'SessionEnd',
    install ? sessionEndHookObject() : null,
    isSessionEndHookObject,
  );
}

/** Place one CLEO hook object on one event (null removes it), through CAAMP's locked writer. */
async function syncJsonEventHook(
  configPath: string,
  event: string,
  desired: Record<string, unknown> | null,
  match: (hook: unknown) => boolean,
): Promise<HeavyHookSyncResult> {
  const install = desired !== null;
  if (!install && !existsSync(configPath)) return 'unchanged';
  if (install) ensureParentDir(configPath);
  let result: HeavyHookSyncResult = 'unchanged';
  await updateJsonConfigFile(configPath, (config) => {
    if (!install && config.hooks === undefined) return false;
    const hooks = hookMap(config);
    const placed = placeHeavyHook(hooks, desired, event, match);
    if (desired === null || placed.found) {
      if (placed.changed) result = install ? 'updated' : 'removed';
      return placed.changed;
    }
    appendHookEntry(hooks, event, { hooks: [desired] });
    result = 'installed';
    return true;
  });
  return result;
}

/** The question hook written before the missing-CLI warning; recognised so an upgrade replaces it. */
export const LEGACY_OWNER_PARK_COMMAND =
  'cleo hook ask-enforce --provider claude-code --park >/dev/null || exit 2 # cleo-owner-park';

/** The question hook before T16862: every failure of the CLI kept the dialog closed. Recognised, too. */
export const STRICT_OWNER_PARK_COMMAND =
  'command -v cleo >/dev/null 2>&1 || { case "$CLEO_AGENT_ROLE" in worker|subagent) exit 2 ;; esac; ' +
  `/usr/bin/grep -Eq '"agent_id"[[:space:]]*:[[:space:]]*"[^"]+' && exit 2; ` +
  'echo "CLEO warning: cleo unavailable. Opening without saving the owner question." >&2; exit 0; }; ' +
  LEGACY_OWNER_PARK_COMMAND;

/** What the person and the agent read when the CLI gave no answer. */
const UNCONFIRMED_QUESTION =
  'CLEO warning: the cleo hook gave no answer, so this owner question may not be stored. The dialog opens without it.';

/**
 * The shell command before a question dialog. Only a clear no of the CLI keeps the dialog closed:
 * exit 2, or `cleo-refused` as its last word when its time limit ended it. When the CLI is missing, crashes or is killed, the dialog opens with a warning for the
 * person and the agent; a subagent's stays closed, because it never asks the person (T16862).
 *
 * @param run - The CLI call with `--park`, as shell text; null when there is no CLI.
 * @returns The command. Its stdout is hook JSON that never holds a permission decision.
 */
export function ownerParkCommand(run: string | null): string {
  return [
    'in=$(/bin/cat)',
    ...(run === null
      ? []
      : [
          `out=$(printf '%s' "$in" | ${run} --open-on-failure)`,
          'c=$?',
          `[ "$c" -eq 2 ] && exit 2`,
          // The CLI was ended at its time limit and nobody sits there; the reason is on stderr.
          'case "$out" in *cleo-refused) exit 2 ;; esac',
          `[ "$c" -eq 0 ] && { printf '%s' "$out"; exit 0; }`,
        ]),
    'case "$CLEO_AGENT_ROLE" in worker|subagent) exit 2 ;; esac',
    `printf '%s' "$in" | /usr/bin/grep -Eq '"agent_id"[[:space:]]*:[[:space:]]*"[^"]+' && exit 2`,
    `printf '%s' '${JSON.stringify({
      systemMessage: UNCONFIRMED_QUESTION,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: UNCONFIRMED_QUESTION,
      },
    })}'`,
    'exit 0',
  ].join('; ');
}

/** The question hook of Claude Code. */
export const NATIVE_OWNER_PARK_COMMAND = `${ownerParkCommand(
  'cleo hook ask-enforce --provider claude-code --park',
)} # cleo-owner-park`;

/** Keep diagnostics visible when an answer could not be recorded. */
export const NATIVE_OWNER_ANSWER_COMMAND =
  'command -v cleo >/dev/null 2>&1 && cleo hook ask-enforce --provider claude-code >/dev/null; exit 0 # cleo-owner-answer';

/** Passive lifecycle notifications after the dialog never affect permissions. */
export const NATIVE_OWNER_WAIT_COMMAND =
  'command -v cleo >/dev/null 2>&1 && cleo hook ask-enforce --provider claude-code >/dev/null 2>&1; exit 0 # cleo-owner-wait';

/** The prompt hook before T16862: it could say nothing. Recognised so an upgrade replaces it. */
export const SILENT_PROMPT_WAIT_COMMAND =
  'case "$CLAUDE_CODE_SESSION_ID" in "" ) exit 0 ;; *[!a-zA-Z0-9_-]*) ;; *) [ -z "$HOME" ] || [ -f "$HOME/.cache/cleo/owner-wait/$CLAUDE_CODE_SESSION_ID" ] || exit 0 ;; esac; ' +
  NATIVE_OWNER_WAIT_COMMAND;

/**
 * Skip even the Node launcher on ordinary Claude prompts. A marker only requests a checked read:
 * one of an open dialog, or one of questions stored while nobody was there (T16862), which the hook
 * then shows, so its stdout reaches Claude Code.
 */
export const PROMPT_MARKER_TEST =
  'case "$CLAUDE_CODE_SESSION_ID" in "" ) exit 0 ;; *[!a-zA-Z0-9_-]*) ;; *) [ -z "$HOME" ] || [ -f "$HOME/.cache/cleo/owner-wait/$CLAUDE_CODE_SESSION_ID" ] || [ -d "$HOME/.cache/cleo/owner-wait/$CLAUDE_CODE_SESSION_ID.stored" ] || exit 0 ;; esac; ';

/** The prompt hook of Claude Code. */
export const NATIVE_PROMPT_WAIT_COMMAND =
  PROMPT_MARKER_TEST +
  'command -v cleo >/dev/null 2>&1 && cleo hook ask-enforce --provider claude-code 2>/dev/null; exit 0 # cleo-owner-wait';

/**
 * Add or refresh Claude Code's owner-question observers in a settings `hooks`
 * map (T15705). Only CLEO's own commands are replaced.
 *
 * @param hooks - the settings `hooks` map, edited in place.
 * @returns whether anything changed.
 * @throws when an event the observers need is not an array.
 */
export function installQuestionObservers(hooks: Record<string, unknown>): boolean {
  const tool = getProviderAskTool('claude-code').toolName;
  if (!tool) return false;
  let changed = false;
  for (const event of [
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'PermissionDenied',
    'Interrupt',
    'UserPromptSubmit',
  ]) {
    const matcher = event === 'Interrupt' || event === 'UserPromptSubmit' ? undefined : tool;
    const command =
      event === 'PreToolUse'
        ? NATIVE_OWNER_PARK_COMMAND
        : event === 'PostToolUse'
          ? NATIVE_OWNER_ANSWER_COMMAND
          : event === 'UserPromptSubmit'
            ? NATIVE_PROMPT_WAIT_COMMAND
            : NATIVE_OWNER_WAIT_COMMAND;
    const entries = hooks[event];
    let installed = false;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!isPlainObject(entry) || entry.matcher !== matcher || !Array.isArray(entry.hooks))
          continue;
        for (const item of entry.hooks) {
          if (!isPlainObject(item)) continue;
          if (
            (command !== NATIVE_OWNER_WAIT_COMMAND && item.command === NATIVE_OWNER_WAIT_COMMAND) ||
            (event === 'PreToolUse' &&
              (item.command === LEGACY_OWNER_PARK_COMMAND ||
                item.command === STRICT_OWNER_PARK_COMMAND)) ||
            (event === 'UserPromptSubmit' && item.command === SILENT_PROMPT_WAIT_COMMAND)
          ) {
            item.command = command;
            if (event === 'PreToolUse' || event === 'PostToolUse') delete item.timeout;
            changed = true;
          }
          if (item.command === command) installed = true;
        }
      }
    }
    if (installed) continue;
    appendHookEntry(hooks, event, {
      ...(matcher && { matcher }),
      hooks: [
        {
          type: 'command',
          command,
          ...(event !== 'PreToolUse' && event !== 'PostToolUse' && { timeout: 5 }),
        },
      ],
    });
    changed = true;
  }
  return changed;
}

/** The command CLEO's side-file hook runs (T16578); also its marker. */
export const SIDE_FILE_HOOK_ID = 'cleo hook side-file';

/** Seconds before the harness runs the tool without an answer. The hook gives up sooner itself. */
const SIDE_FILE_HOOK_TIMEOUT_SEC = 10;

const TEXT_ENDING = '[.](md|markdown|txt|html?|ya?ml|json)';

/**
 * Tool calls that are worth starting `cleo` for: a text file, or a shell line that
 * writes one. The rule itself is core's `classifySideFile`. It matches the raw
 * payload, where a field name inside the written text is escaped and cannot match.
 */
const SIDE_FILE_PAYLOAD =
  `"(file_)?path"[[:space:]]*:[[:space:]]*"[^"]*(${TEXT_ENDING}|/[A-Z0-9_-]+)"` +
  `|"tool_name"[[:space:]]*:[[:space:]]*"Bash".*(>|(tee|cp|mv)[[:space:]]|open[(]|Path[(]|writeFile).*(${TEXT_ENDING}|TODO|HANDOFF|STATUS)` +
  `|[*][*][*] ((Add|Update) File|Move to): ([^\\\\]*(${TEXT_ENDING}|/[A-Z0-9_-]+)|[A-Z0-9_-]+)[\\\\]n`;

/**
 * CLEO's side-file hook (T16578), Claude Code and Codex, before each file or shell tool.
 * Every other call ends in the shell, without starting Node. It forwards only a
 * JSON answer and always exits 0, so a broken hook never blocks a tool.
 */
const sideFileCommand = (provider: 'claude-code' | 'codex'): string =>
  `in="$(cat)"; printf '%s' "$in" | grep -Eiq '${SIDE_FILE_PAYLOAD}' || exit 0; command -v cleo >/dev/null 2>&1 || exit 0; out="$(printf '%s' "$in" | ${SIDE_FILE_HOOK_ID} --provider ${provider} 2>/dev/null)"; case "$out" in "{"*) printf '%s\\n' "$out";; esac; exit 0 ${CLEO_HOOK_MARKER}`;

/** Claude Code's side-file command. */
export const NATIVE_SIDE_FILE_COMMAND = sideFileCommand('claude-code');

/** CLEO's side-file hook object for a harness with JSON hook files (T16578). */
export function sideFileHookObject(provider: 'claude-code' | 'codex'): Record<string, unknown> {
  return {
    type: 'command',
    command: sideFileCommand(provider),
    timeout: SIDE_FILE_HOOK_TIMEOUT_SEC,
  };
}

/** Whether a hook object is CLEO's side-file hook. */
export function isSideFileHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    hook.command.includes(CLEO_HOOK_MARKER) &&
    hook.command.includes(`${SIDE_FILE_HOOK_ID} `)
  );
}

/**
 * Add or refresh Claude Code's side-file hook in a settings `hooks` map (T16578).
 *
 * @param hooks - the settings `hooks` map, edited in place.
 * @returns whether anything changed.
 * @throws when `PreToolUse` is not an array.
 */
export function installSideFileHook(hooks: Record<string, unknown>): boolean {
  const desired = sideFileHookObject('claude-code');
  const placed = placeHeavyHook(hooks, desired, 'PreToolUse', isSideFileHookObject);
  if (placed.found) return placed.changed;
  appendHookEntry(hooks, 'PreToolUse', { matcher: 'Write|Edit|MultiEdit|Bash', hooks: [desired] });
  return true;
}

/** Claude Code's per-machine settings file, relative to the project. */
export const CLAUDE_LOCAL_SETTINGS = '.claude/settings.local.json';

/** First line of the `info/exclude` block CLEO adds for `settings.local.json` (and alone may remove). */
export const LOCAL_SETTINGS_EXCLUDE_MARKER =
  '# cleo-hook: keep the per-machine heavy-command hook settings out of git (T12983)';

/**
 * First line of the `info/exclude` block CLEO adds for any other hook file it
 * writes: Codex's `.codex/hooks.json` and the opencode plugin (T13124, gh#1805:
 * an untracked plugin file widened `cleo verify`'s evidence scope).
 */
export const HOOK_FILE_EXCLUDE_MARKER =
  '# cleo-hook: keep a per-machine heavy-command hook file out of git (T13124)';

/** Codex's project hook config, relative to the project. */
export const CODEX_HOOKS_FILE = '.codex/hooks.json';

/** The opencode plugin, relative to the project. */
export const OPENCODE_PLUGIN_FILE = `.opencode/plugins/${OPENCODE_HEAVY_COMMAND_PLUGIN}`;

/** Run git in `projectDir`; its trimmed stdout, or `null` on any failure. */
function gitOutput(
  projectDir: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  try {
    return execFileSync(
      'git',
      ['-C', projectDir, ...args],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        env,
      }),
    ).trim();
  } catch {
    return null;
  }
}

/** The repository's `info/exclude` path for `projectDir`, or `null` outside a work tree. */
function excludeFile(projectDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (gitOutput(projectDir, ['rev-parse', '--is-inside-work-tree'], env) !== 'true') return null;
  const path = gitOutput(projectDir, ['rev-parse', '--git-path', 'info/exclude'], env);
  if (path === null || path === '') return null;
  return isAbsolute(path) ? path : join(projectDir, path);
}

/** The `info/exclude` line for a project file (relative to the repo root). */
function excludeLine(
  projectDir: string,
  relPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const prefix = gitOutput(projectDir, ['rev-parse', '--show-prefix'], env) ?? '';
  return `/${prefix}${relPath}`;
}

/**
 * Keep a hook file CLEO wrote out of git when nothing ignores it yet: add a
 * marked block naming this project's file to the repository's `info/exclude`,
 * never to a tracked `.gitignore`. A file git already tracks is left alone (an
 * exclude cannot untrack it). Keyed on the exact path line, so a second CLEO
 * project in a subdirectory of the same repository gets its own line.
 * Idempotent; does nothing outside a git work tree.
 *
 * @param projectDir - the project root.
 * @param relPath - the file, relative to the project (forward slashes).
 * @param marker - the block's first line.
 * @param env - Git discovery environment; existing callers retain the process environment.
 * @returns whether a block was added.
 */
export function excludeHookFileFromGit(
  projectDir: string,
  relPath: string,
  marker: string = HOOK_FILE_EXCLUDE_MARKER,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const exclude = excludeFile(projectDir, env);
  if (exclude === null) return false;
  if (gitOutput(projectDir, ['check-ignore', relPath], env) !== null) return false;
  if (gitOutput(projectDir, ['ls-files', '--error-unmatch', relPath], env) !== null) return false;
  const line = excludeLine(projectDir, relPath, env);
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf-8') : '';
  if (text.split('\n').includes(line)) return false;
  const block = `${marker}\n${line}\n`;
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, text === '' || text.endsWith('\n') ? text + block : `${text}\n${block}`);
  return true;
}

/**
 * Remove the block {@link excludeHookFileFromGit} added for this project's
 * file, and only that: the exact path line and the CLEO marker right above it.
 *
 * @param projectDir - the project root.
 * @param relPath - the file, relative to the project (forward slashes).
 * @returns whether a block was removed.
 */
export function unexcludeHookFileFromGit(projectDir: string, relPath: string): boolean {
  const exclude = excludeFile(projectDir);
  if (exclude === null || !existsSync(exclude)) return false;
  const lines = readFileSync(exclude, 'utf-8').split('\n');
  const at = lines.indexOf(excludeLine(projectDir, relPath));
  const above = lines[at - 1];
  if (at < 1 || (above !== LOCAL_SETTINGS_EXCLUDE_MARKER && above !== HOOK_FILE_EXCLUDE_MARKER)) {
    return false;
  }
  lines.splice(at - 1, 2);
  writeFileSync(exclude, lines.join('\n'));
  return true;
}

/**
 * Whether git sees a hook file as an untracked change: inside a work tree,
 * not ignored and not tracked. Such a file shows up in `git status` and
 * widens `cleo verify`'s evidence scope (gh#1805).
 *
 * @param projectDir - the project root.
 * @param relPath - the file, relative to the project (forward slashes).
 */
export function hookFileVisibleToGit(projectDir: string, relPath: string): boolean {
  if (gitOutput(projectDir, ['rev-parse', '--is-inside-work-tree']) !== 'true') return false;
  if (gitOutput(projectDir, ['check-ignore', relPath]) !== null) return false;
  return gitOutput(projectDir, ['ls-files', '--error-unmatch', relPath]) === null;
}

/**
 * Keep `.claude/settings.local.json` out of git when nothing ignores it yet
 * (Claude Code ignores the file only when it creates it itself). See
 * {@link excludeHookFileFromGit}.
 *
 * @param projectDir - the project root.
 * @returns whether a block was added.
 */
export function excludeLocalSettingsFromGit(projectDir: string): boolean {
  return excludeHookFileFromGit(projectDir, CLAUDE_LOCAL_SETTINGS, LOCAL_SETTINGS_EXCLUDE_MARKER);
}

/**
 * Remove the block {@link excludeLocalSettingsFromGit} added for this
 * project, and only that.
 *
 * @param projectDir - the project root.
 * @returns whether a block was removed.
 */
export function unexcludeLocalSettingsFromGit(projectDir: string): boolean {
  return unexcludeHookFileFromGit(projectDir, CLAUDE_LOCAL_SETTINGS);
}

/**
 * A project `.codex/hooks.json` CLEO will not edit: git tracks it, so it is
 * the team's file, and CLEO's Codex hooks left in it are a team change to
 * remove. Nothing is written; the delivery reports `needs-consent`.
 */
export class HeavyHookSharedConfigError extends Error {
  /** The project's own config file(s). */
  readonly path: string;
  /** The exact step that resolves it, when it is not a team change. */
  readonly remedy?: string;

  /**
   * @param path - the config file(s).
   * @param why - what makes it the project's own.
   * @param remedy - the exact step that resolves it (default: a team change).
   */
  constructor(path: string, why: string, remedy?: string) {
    super(`${path} ${why}, so CLEO does not write or hide it`);
    this.name = 'HeavyHookSharedConfigError';
    this.path = path;
    if (remedy !== undefined) this.remedy = remedy;
  }
}

/**
 * Codex's user-global hook config, `$CODEX_HOME/hooks.json` (default
 * `~/.codex/hooks.json`). Codex keys hook trust by the absolute path of the
 * file that declares a hook, so a hook in a project `.codex/hooks.json` is
 * asked about again in every new checkout path and an unattended worker never
 * becomes ready. CLEO's Codex hooks live here instead, trusted once per
 * machine, and decide per project at run time (T14999).
 *
 * @param env - environment (`CODEX_HOME`, `HOME`).
 * @returns the absolute path.
 */
export function codexGlobalHooksPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'hooks.json');
}

/** CLEO's Codex hook objects: heavy-command, the Stop dispatcher and the Stop hooks it folded in. */
function isCodexCleoHook(hook: unknown): boolean {
  return isHeavyHookObject(hook) || isStopDispatchHookObject(hook) || isFoldedStopHook(hook);
}

/** A value as the surgical JSON writer takes it. */
function hookJson(value: unknown): HookJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(hookJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hookJson(item)]));
  }
  throw new Error(`not a JSON value: ${String(value)}`);
}

/** The hook objects of one matcher group (none when it is malformed). */
function groupHooks(group: unknown): readonly unknown[] {
  return isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** Surgical edits for one event, and the CLEO hooks they leave in place. */
interface CodexEventEdits {
  readonly edits: HookConfigEdit[];
  /** CLEO hook objects left because a user hook follows them. */
  readonly held: number;
  /** `installed` (CLEO's group appended), `updated`, `removed` or `unchanged`. */
  readonly result: HeavyHookSyncResult;
}

/**
 * Plan the edits that make one event hold CLEO's `desired` group once (or,
 * with `null`, none of CLEO's hooks) without moving a user hook. Codex keys
 * hook trust by `<path>:<event>:<group>:<handler>`, so a user's hook must keep
 * its indexes: CLEO's group is appended after the user's, a stale CLEO hook is
 * replaced where it sits, and a CLEO hook is removed only when no user hook
 * follows it (later ones are `held`). Removals run last-first, so each path
 * still addresses the node it names.
 *
 * @param event - the hook event (`PreToolUse`, `Stop`).
 * @param groups - the event's matcher groups as parsed.
 * @param desired - CLEO's group, or `null` to remove CLEO's hooks.
 * @param isMine - which hook objects are CLEO's.
 */
function planCodexEvent(
  event: string,
  groups: readonly unknown[],
  desired: Record<string, unknown> | null,
  isMine: (hook: unknown) => boolean,
): CodexEventEdits {
  const slots: Array<{ readonly group: number; readonly handler: number }> = [];
  groups.forEach((group, g) => {
    groupHooks(group).forEach((hook, h) => {
      if (isMine(hook)) slots.push({ group: g, handler: h });
    });
  });
  const edits: HookConfigEdit[] = [];
  let result: HeavyHookSyncResult = 'unchanged';
  const keep = desired === null ? undefined : slots[0];
  if (desired !== null && keep === undefined) {
    edits.push({ path: ['hooks', event, groups.length], value: hookJson(desired), insert: true });
    return { edits, held: 0, result: 'installed' };
  }
  if (desired !== null && keep !== undefined) {
    const group = groups[keep.group];
    const own = groupHooks(group);
    if (own.length === 1) {
      if (!isDeepStrictEqual(group, desired)) {
        edits.push({ path: ['hooks', event, keep.group], value: hookJson(desired) });
        result = 'updated';
      }
    } else {
      const wanted = groupHooks(desired)[0];
      if (!isDeepStrictEqual(own[keep.handler], wanted)) {
        edits.push({
          path: ['hooks', event, keep.group, 'hooks', keep.handler],
          value: hookJson(wanted),
        });
        result = 'updated';
      }
    }
  }
  const extras = slots.filter((slot) => slot !== keep);
  // Walk back from the last hook: CLEO extras form a removable tail until the first other hook.
  const removable = new Set<string>();
  outer: for (let g = groups.length - 1; g >= 0; g--) {
    const hooks = groupHooks(groups[g]);
    for (let h = hooks.length - 1; h >= 0; h--) {
      if (!extras.some((slot) => slot.group === g && slot.handler === h)) break outer;
      removable.add(`${g}:${h}`);
    }
  }
  const held = extras.length - removable.size;
  if (removable.size === 0) return { edits, held, result };
  const emptied = groups.every((group, g) =>
    groupHooks(group).every((_, h) => removable.has(`${g}:${h}`)),
  );
  if (emptied && desired === null) {
    edits.push({ path: ['hooks', event] });
    return { edits, held, result: 'removed' };
  }
  for (let g = groups.length - 1; g >= 0; g--) {
    const hooks = groupHooks(groups[g]);
    const gone = hooks.filter((_, h) => removable.has(`${g}:${h}`)).length;
    if (gone === 0) break;
    if (gone === hooks.length) {
      edits.push({ path: ['hooks', event, g] });
      continue;
    }
    for (let h = hooks.length - 1; h >= hooks.length - gone; h--) {
      edits.push({ path: ['hooks', event, g, 'hooks', h] });
    }
    break;
  }
  return {
    edits,
    held,
    result: result === 'unchanged' ? (desired === null ? 'removed' : 'updated') : result,
  };
}

/** CLEO's Codex groups, in the order they are written, and which hook objects each one owns. */
const CODEX_GLOBAL_GROUPS: ReadonlyArray<{
  readonly event: 'PreToolUse' | 'Stop';
  readonly desired: () => Record<string, unknown>;
  readonly isMine: (hook: unknown) => boolean;
}> = [
  {
    event: 'PreToolUse',
    desired: () => heavyCommandHookEntry('codex'),
    isMine: isHeavyHookObject,
  },
  {
    // T16578. Its own group: a change of the heavy-command group would void the trust it has.
    event: 'PreToolUse',
    desired: () => ({ matcher: 'apply_patch|Bash', hooks: [sideFileHookObject('codex')] }),
    isMine: isSideFileHookObject,
  },
  {
    event: 'Stop',
    desired: () => ({ hooks: [stopDispatchHookObject('codex')] }),
    isMine: (hook) => isStopDispatchHookObject(hook) || isFoldedStopHook(hook),
  },
];

/** The edits that bring a parsed global file to CLEO's hooks for `events`. */
function codexGlobalEdits(
  config: HookConfigObject,
  events: readonly ('PreToolUse' | 'Stop')[],
): {
  readonly edits: HookConfigEdit[];
  readonly held: number;
  readonly result: HeavyHookSyncResult;
} {
  const hooks = config.hooks;
  if (hooks === undefined) {
    const value = Object.fromEntries(
      events.map((event) => [
        event,
        CODEX_GLOBAL_GROUPS.filter((own) => own.event === event).map((own) => own.desired()),
      ]),
    );
    return { edits: [{ path: ['hooks'], value: hookJson(value) }], held: 0, result: 'installed' };
  }
  if (!isPlainObject(hooks)) throw new Error('"hooks" is not an object');
  const edits: HookConfigEdit[] = [];
  let held = 0;
  let result: HeavyHookSyncResult = 'unchanged';
  for (const event of events) {
    const own = CODEX_GLOBAL_GROUPS.filter((group) => group.event === event);
    if (hooks[event] === undefined) {
      edits.push({ path: ['hooks', event], value: hookJson(own.map((group) => group.desired())) });
      result = 'installed';
      continue;
    }
    if (!Array.isArray(hooks[event])) throw new Error(`"hooks.${event}" is not an array`);
    const groups: unknown[] = [...hooks[event]];
    for (const { desired, isMine } of own) {
      const planned = planCodexEvent(event, groups, desired(), isMine);
      edits.push(...planned.edits);
      held += planned.held;
      if (planned.result === 'installed') result = 'installed';
      else if (planned.result !== 'unchanged' && result === 'unchanged') result = 'updated';
      // The next group is planned on the list these edits leave behind.
      for (const { path, value } of planned.edits) {
        if (path.length !== 3) continue;
        const at = Number(path[2]);
        if (value === undefined) groups.splice(at, 1);
        else groups[at] = value;
      }
    }
  }
  return { edits, held, result };
}

/**
 * Install or refresh CLEO's Codex `PreToolUse` heavy-command hook and its Stop
 * dispatcher in {@link codexGlobalHooksPath}, once and idempotently, editing
 * the file surgically so the user's text stays byte-identical and no user hook
 * moves (Codex keys trust by `<path>:<event>:<group>:<handler>`): CLEO's
 * groups are appended after the user's, a stale one is replaced in place, and
 * a duplicate is removed only when no user hook follows it (T14999).
 *
 * @param env - environment (`CODEX_HOME`, `HOME`).
 * @param events - the events to sync (the goal install writes only `Stop`).
 * @returns what changed in the global file.
 */
export async function syncCodexGlobalHooks(
  env: Readonly<Record<string, string | undefined>> = process.env,
  events: readonly ('PreToolUse' | 'Stop')[] = ['PreToolUse', 'Stop'],
): Promise<HeavyHookSyncResult> {
  const file = codexGlobalHooksPath(env);
  ensureParentDir(file);
  if (events.includes('PreToolUse')) clearOlderCleoMarkers();
  let result: HeavyHookSyncResult = 'unchanged';
  // Loaded on write paths only: keeps the surgical writer off the briefing and doctor startup graph (gate 39).
  const { editJsonConfigFile } = await import('@cleocode/caamp/atomic');
  await editJsonConfigFile(file, (config) => {
    const planned = codexGlobalEdits(config, events);
    result = planned.result;
    return planned.edits;
  });
  return result;
}

/**
 * Read-only: what {@link syncCodexGlobalHooks} would write, for
 * `cleo doctor heavy-command-hook --dry-run` (T14999). Never throws.
 *
 * @param env - environment (`CODEX_HOME`, `HOME`).
 */
export async function planCodexGlobalHooks(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CodexGlobalHookPlan> {
  const path = codexGlobalHooksPath(env);
  if (nonDirectoryAncestor(dirname(path)) !== null) return { path, action: 'blocked', held: 0 };
  try {
    const { readManagedJsonConfigFile } = await import('@cleocode/caamp/atomic');
    const planned = codexGlobalEdits(await readManagedJsonConfigFile(path), ['PreToolUse', 'Stop']);
    const action =
      planned.result === 'installed'
        ? 'install'
        : planned.edits.length > 0
          ? 'update'
          : 'unchanged';
    return { path, action, held: planned.held };
  } catch {
    return { path, action: 'unreadable', held: 0 };
  }
}

/** Whether the global file already holds CLEO's current Codex hooks. */
function codexGlobalHooksCurrent(env: Readonly<Record<string, string | undefined>>): boolean {
  const config = readJson(codexGlobalHooksPath(env));
  return (
    isPlainObject(config) &&
    codexGlobalEdits(hookConfig(config), ['PreToolUse', 'Stop']).edits.length === 0
  );
}

/** Whether a JSON value is an object (not an array or a scalar). */
function isHookConfigObject(value: HookJsonValue): value is HookConfigObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A parsed JSON object as the surgical planner reads it. */
function hookConfig(config: Record<string, unknown>): HookConfigObject {
  const value = hookJson(config);
  return isHookConfigObject(value) ? value : {};
}

/** CLEO's Codex hooks in a parsed project file: the edits that remove them, and those held. */
function codexRemovalEdits(config: Record<string, unknown>): CodexEventEdits {
  const hooks = config.hooks;
  const edits: HookConfigEdit[] = [];
  let held = 0;
  if (!isPlainObject(hooks)) return { edits, held, result: 'unchanged' };
  for (const event of CODEX_CLEO_EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const planned = planCodexEvent(event, groups, null, isCodexCleoHook);
    edits.push(...planned.edits);
    held += planned.held;
  }
  return { edits, held, result: edits.length > 0 ? 'removed' : 'unchanged' };
}

/** The events CLEO's Codex hooks sit on. */
const CODEX_CLEO_EVENTS = ['PreToolUse', 'Stop'] as const;

/** Every hook object of a parsed config's matcher groups (a malformed shape yields none). */
function hookObjects(config: unknown, events?: readonly string[]): unknown[] {
  if (!isPlainObject(config) || !isPlainObject(config.hooks)) return [];
  const hooks = config.hooks;
  return Object.entries(hooks)
    .filter(([event]) => events === undefined || events.includes(event))
    .flatMap(([, groups]) => (Array.isArray(groups) ? groups : []))
    .flatMap((group) => (isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : []));
}

/** Whether a parsed config holds nothing but CLEO's Codex hook objects (so CLEO created it). */
function onlyCodexCleoHooks(config: unknown): boolean {
  if (!isPlainObject(config) || Object.keys(config).some((k) => k !== 'hooks')) return false;
  if (!isPlainObject(config.hooks)) return false;
  for (const groups of Object.values(config.hooks)) {
    if (!Array.isArray(groups)) return false;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return false;
      if (!group.hooks.every(isCodexCleoHook)) return false;
    }
  }
  return hookObjects(config).length > 0;
}

/**
 * The checkouts an earlier build may have written `.codex/hooks.json` into:
 * the project and, with git, the same project directory in every linked
 * worktree of its repository.
 */
function codexCheckouts(projectDir: string, checkGit: boolean): string[] {
  const dirs = [resolve(projectDir)];
  if (!checkGit) return dirs;
  // Git prints resolved paths; compare them resolved so a symlinked spelling is one checkout.
  const seen = new Set([canonical(projectDir)]);
  const prefix = gitOutput(projectDir, ['rev-parse', '--show-prefix']) ?? '';
  const list = gitOutput(projectDir, ['worktree', 'list', '--porcelain']) ?? ''; // raw-git-worktree-ok: read-only list of every checkout of the repo (not only CLEO's) to find hooks.json copies; @cleocode/worktree lists CLEO's own only
  for (const line of list.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const dir = resolve(line.slice('worktree '.length), prefix);
    if (seen.has(canonical(dir)) || !existsSync(dir)) continue;
    seen.add(canonical(dir));
    dirs.push(dir);
  }
  return dirs;
}

/** Parse a JSON file, or `undefined` when it is missing or not valid JSON. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return undefined;
  }
}

/**
 * Read-only: every project `.codex/hooks.json` (the project and its linked
 * worktrees) still holding CLEO's Codex hooks from before they moved to the
 * user-global file (T14999), and what the migration does to each. A file
 * without CLEO's hooks, or that is not valid JSON, is not listed.
 *
 * @param projectDir - the project root.
 * @param checkGit - list linked worktrees and ask git which files it tracks;
 *   `false` reads the project's own file only (the session briefing).
 * @returns one step per file, in checkout order.
 */
export function planCodexProjectHookMigration(
  projectDir: string,
  checkGit = true,
): readonly CodexProjectHookMigration[] {
  const steps: CodexProjectHookMigration[] = [];
  for (const checkout of codexCheckouts(projectDir, checkGit)) {
    const path = join(checkout, CODEX_HOOKS_FILE);
    const config = readJson(path);
    const entries = hookObjects(config, CODEX_CLEO_EVENTS).filter(isCodexCleoHook).length;
    if (entries === 0) continue;
    const tracked =
      checkGit && gitOutput(checkout, ['ls-files', '--error-unmatch', CODEX_HOOKS_FILE]) !== null;
    steps.push({
      path,
      entries,
      action: tracked
        ? 'keep-tracked'
        : onlyCodexCleoHooks(config)
          ? 'delete-file'
          : isPlainObject(config) && codexRemovalEdits(config).held > 0
            ? 'keep-user-order'
            : 'remove-entries',
    });
  }
  return steps;
}

/**
 * Move CLEO's Codex hooks out of project `.codex/hooks.json` files (the
 * project and its linked worktrees): a file holding nothing else is deleted
 * with CLEO's `info/exclude` line, otherwise only CLEO's hook objects go,
 * edited surgically so the user's text stays byte-identical and no user hook
 * moves. A file git tracks (a team change), or whose CLEO hook sits before a
 * user hook (removing it would re-key the user's Codex trust), is left as it is.
 *
 * @param projectDir - the project root.
 * @returns the plan it carried out ({@link planCodexProjectHookMigration}).
 */
export async function migrateProjectCodexHooks(
  projectDir: string,
): Promise<readonly CodexProjectHookMigration[]> {
  const plan = planCodexProjectHookMigration(projectDir);
  for (const step of plan) {
    if (step.action === 'keep-tracked' || step.action === 'keep-user-order') continue;
    // Re-read: the file may have gained a user entry since the plan.
    if (step.action === 'delete-file' && onlyCodexCleoHooks(readJson(step.path))) {
      rmSync(step.path, { force: true });
      unexcludeHookFileFromGit(dirname(dirname(step.path)), CODEX_HOOKS_FILE);
      continue;
    }
    const { editJsonConfigFile } = await import('@cleocode/caamp/atomic');
    await editJsonConfigFile(step.path, (config) => {
      const planned = codexRemovalEdits(config);
      // Re-checked under the lock: a hook added since the plan may now follow CLEO's.
      return planned.held > 0 ? [] : planned.edits;
    });
  }
  return plan;
}

/** Why a project `.codex/hooks.json` whose CLEO hook sits before a user hook is left alone. */
const CODEX_USER_ORDER_REASON =
  "holds CLEO's Codex hooks before your own hooks, and removing them would move yours";

/** The step that resolves {@link CODEX_USER_ORDER_REASON}. */
export const CODEX_USER_ORDER_REMEDY =
  "remove CLEO's entries (# cleo-hook) from it by hand: your own hooks then move to new positions, so Codex asks you to trust them again in /hooks";

/** Why a tracked project `.codex/hooks.json` with CLEO's hooks is left alone. */
const CODEX_TRACKED_REASON =
  "is tracked by git and still holds CLEO's Codex hooks, which Codex asks to trust again in every checkout path";

/**
 * Codex: install CLEO's hooks in the user-global {@link codexGlobalHooksPath}
 * (mode `off` leaves them: they serve every project and read the mode at run
 * time), then migrate CLEO's hooks out of project `.codex/hooks.json` files
 * (T14999).
 *
 * @param projectDir - the project root.
 * @param mode - the resolved hook mode.
 * @param env - environment (`CODEX_HOME`, `HOME`).
 * @param writeGlobal - write the user-global file; only the owner's explicit
 *   `cleo doctor heavy-command-hook --fix` passes `true`. Without it, project
 *   files are migrated only once the global file holds CLEO's current hooks, so
 *   the hooks never disappear in between.
 * @returns what changed: the global file's result, else `updated`/`removed`
 *   when only project files were migrated.
 * @throws {HeavyHookSharedConfigError} when a tracked project file still holds
 *   CLEO's hooks, or one holds them before the user's own (the global install
 *   has already happened).
 */
export async function syncCodexHeavyCommandHook(
  projectDir: string,
  mode: HeavyCommandHookMode,
  env: Readonly<Record<string, string | undefined>> = process.env,
  writeGlobal = false,
): Promise<HeavyHookSyncResult> {
  const result = mode === 'off' || !writeGlobal ? 'unchanged' : await syncCodexGlobalHooks(env);
  if (mode !== 'off' && !codexGlobalHooksCurrent(env)) return result;
  const steps = await migrateProjectCodexHooks(projectDir);
  const tracked = steps.filter((step) => step.action === 'keep-tracked');
  if (tracked.length > 0) {
    throw new HeavyHookSharedConfigError(
      tracked.map((step) => step.path).join(', '),
      CODEX_TRACKED_REASON,
    );
  }
  const ordered = steps.filter((step) => step.action === 'keep-user-order');
  if (ordered.length > 0) {
    throw new HeavyHookSharedConfigError(
      ordered.map((step) => step.path).join(', '),
      CODEX_USER_ORDER_REASON,
      CODEX_USER_ORDER_REMEDY,
    );
  }
  if (result !== 'unchanged' || steps.length === 0) return result;
  return mode === 'off' ? 'removed' : 'updated';
}

/**
 * Claude Code: sync the hook in `<project>/.claude/settings.local.json`, keep
 * that file out of git, and remove a hook an earlier build put in the shared
 * `<project>/.claude/settings.json`.
 *
 * @param projectDir - the project root.
 * @param mode - the resolved hook mode.
 * @returns what changed in `settings.local.json`.
 * @throws {@link ClaudeSettingsRefusedError} before the first write when CLEO must not write the file.
 */
export async function syncClaudeCodeHeavyCommandHook(
  projectDir: string,
  mode: HeavyCommandHookMode,
): Promise<HeavyHookSyncResult> {
  const result = await syncJsonHeavyCommandHook(
    assertClaudeSettingsWritable(projectDir),
    'claude-code',
    // PreToolUse also supplies subagent identity. The hook reads the heavy mode at runtime.
    mode === 'off' ? 'rewrite' : mode,
  );
  excludeLocalSettingsFromGit(projectDir);
  await syncJsonSubagentStartHook(assertClaudeSettingsWritable(projectDir), true);
  try {
    await syncJsonHeavyCommandHook(
      assertClaudeSettingsWritable(projectDir, '.claude/settings.json'),
      'claude-code',
      'off',
    );
  } catch {
    // Legacy cleanup only (T13124): a shared settings.json that is linked,
    // read-only or not valid JSON is the user's to fix, and Claude Code cannot load a hook from it
    // anyway. The local install above already succeeded.
  }
  return result;
}

/** Answers of {@link opencodeCallsEveryExport}, by the PATH they were read under. */
const callsEveryExport = new Map<string | undefined, boolean>();

/**
 * Whether the installed opencode is older than 1.3.4. Those call every export
 * of a plugin file as a function, so a default definition, which is an object,
 * stops opencode or the plugin (T15966). False when the version cannot be read.
 */
function opencodeCallsEveryExport(): boolean {
  const path = process.env.PATH;
  const known = callsEveryExport.get(path);
  if (known !== undefined) return known;
  let old = false;
  try {
    const text = execFileSync(
      'opencode',
      ['--version'],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        // npm installs opencode as a .cmd file on Windows, which only a shell starts.
        shell: process.platform === 'win32',
      }),
    );
    const [major = 0, minor = 0, patch = 0] = (/\d+\.\d+\.\d+/.exec(text)?.[0] ?? '2.0.0')
      .split('.')
      .map(Number);
    old = major < 1 || (major === 1 && (minor < 3 || (minor === 3 && patch < 4)));
  } catch {
    // Not installed, or no answer.
  }
  callsEveryExport.set(path, old);
  return old;
}

/**
 * Source of the opencode plugin. From 1.3.4 on one file serves both majors:
 * OpenCode 1 calls `server` for a hooks object, OpenCode 2 calls `setup` and
 * refuses a file whose default export is not such an object (T15966). Older
 * ones get the named function alone. opencode runs plugins in-process:
 * the before hook may replace the tool's arguments, and the after hook may
 * extend its output. The plugin skips calls
 * with no {@link HEAVY_TOOL_WORDS} word, asks
 * `cleo hook heavy-command --provider opencode` for the rest, applies a
 * rewrite and its longer timeout, and appends the hook's context line to the
 * tool's output (opencode has no other channel back to the agent).
 */
export function opencodeHeavyCommandPluginSource(): string {
  return [
    '// CLEO heavy-command plugin for OpenCode (generated by @cleocode/adapters, T12983).',
    '// Routes heavy shell commands (tests, builds, typechecks, installs) through',
    '// `cleo run`, the machine-wide resource budget. Opt out with',
    '// CLEO_HEAVY_COMMAND_HOOK=off, or set resources.heavyCommandHook to "off" and',
    '// run `cleo upgrade` (which deletes this file). Fails open: on any error the',
    '// command runs unchanged.',
    '// Also stores a state, handoff, plan or to-do file in CLEO before it is written',
    '// and refuses the clear ones (T16578, sideFiles.mode).',
    '',
    "import { execFile } from 'node:child_process';",
    '',
    `const HEAVY = /(?:^|[^A-Za-z0-9_.@+-])(?:${HEAVY_TOOL_WORDS.join('|')})(?=$|[^A-Za-z0-9_.@+-])/;`,
    'const contexts = new Map();',
    '',
    'function ask(hook, seconds, payload) {',
    '  return new Promise((done) => {',
    '    const child = execFile(',
    "      'cleo',",
    "      ['hook', hook, '--provider', 'opencode'],",
    '      { timeout: seconds * 1000 },',
    "      (err, stdout) => done(err ? '' : stdout),",
    '    );',
    "    child.on('error', () => done(''));",
    '    child.stdin?.end(JSON.stringify(payload));',
    '  });',
    '}',
    '',
    '/** What to change in a shell call: {} for a light command, or when cleo cannot answer. */',
    'function addContext(callID, text) {',
    "  if (typeof text !== 'string' || !callID) return;",
    "  contexts.set(callID, [contexts.get(callID), text].filter(Boolean).join('\\n\\n'));",
    '}',
    '',
    'async function route(callID, args, cwd) {',
    "  if (typeof args?.command !== 'string' || !HEAVY.test(args.command)) return {};",
    "  if (process.env.CLEO_HEAVY_COMMAND_HOOK === 'off') return {};",
    '  try {',
    `    const text = await ask('heavy-command', ${HEAVY_COMMAND_HOOK_TIMEOUT_SEC}, { tool_name: 'bash', tool_input: args, cwd });`,
    "    const answer = JSON.parse(text || '{}');",
    '    addContext(callID, answer.context);',
    '    return {',
    "      ...(typeof answer.command === 'string' && { command: answer.command }),",
    "      ...(typeof answer.timeout === 'number' && { timeout: answer.timeout }),",
    '    };',
    '  } catch {',
    '    return {}; // Fail open.',
    '  }',
    '}',
    '',
    'const TEXT_FILE = /[.](?:md|markdown|txt|html?|ya?ml|json)(?![A-Za-z0-9])|TODO|HANDOFF|STATUS/i;',
    'const SHELL_WRITE = />|(?:tee|cp|mv)\\s|open[(]|Path[(]|writeFile/;',
    '',
    "/** Remember the files a person asks for by name: a tool event does not show the person's words. */",
    'async function heard(sessionID, prompt, cwd) {',
    "  if (typeof prompt !== 'string' || !TEXT_FILE.test(prompt)) return;",
    `  await ask('side-file', ${SIDE_FILE_HOOK_TIMEOUT_SEC}, { hook_event_name: 'UserPromptSubmit', session_id: sessionID, prompt, cwd });`,
    '}',
    '',
    '/** Throws, which refuses the call, when CLEO has stored the file instead. */',
    'async function keep(tool, sessionID, callID, args, cwd) {',
    "  const shell = tool === 'bash' || tool === 'shell';",
    "  if (!shell && !['write', 'edit', 'multiedit', 'patch', 'apply_patch'].includes(tool)) return;",
    '  const seen = shell ? args.command : (args.patchText ?? args.filePath ?? args.path);',
    "  if (typeof seen !== 'string' || !TEXT_FILE.test(seen) || (shell && !SHELL_WRITE.test(seen))) return;",
    '  let answer;',
    '  try {',
    `    answer = JSON.parse((await ask('side-file', ${SIDE_FILE_HOOK_TIMEOUT_SEC}, { session_id: sessionID, tool_name: tool, tool_input: args, cwd })) || '{}');`,
    '  } catch {',
    '    return; // Fail open.',
    '  }',
    "  if (typeof answer?.refuse === 'string') throw new Error(answer.refuse);",
    '  addContext(callID, answer?.context);',
    '}',
    '',
    'function takeContext(callID) {',
    '  const context = contexts.get(callID);',
    '  contexts.delete(callID);',
    '  return context;',
    '}',
    '',
    '// OpenCode 1: a function that returns its hooks.',
    'export const CleoHeavyCommand = async ({ directory }) => ({',
    "  'chat.message': async (input, output) => {",
    '    const said = (output?.parts ?? []).filter((part) => part?.text && !part.synthetic);',
    "    await heard(input?.sessionID, said.map((part) => part.text).join('\\n'), directory);",
    '  },',
    "  'tool.execute.before': async (input, output) => {",
    '    if (!input?.tool || !output?.args) return;',
    '    await keep(input.tool, input.sessionID, input.callID, output.args, directory);',
    "    if (input.tool !== 'bash') return;",
    '    Object.assign(output.args, await route(input.callID, output.args, directory));',
    '  },',
    "  'tool.execute.after': async (input, output) => {",
    '    const context = takeContext(input?.callID);',
    "    if (context && typeof output?.output === 'string') output.output += '\\n\\n' + context;",
    '  },',
    '});',
    '',
    '// OpenCode 2: a default definition whose setup registers hooks (T15966).',
    'async function setup(ctx) {',
    "  if (typeof ctx?.tool?.hook !== 'function') return;",
    "  await ctx.session?.hook?.('prompt', (event) => heard(event.sessionID, event.prompt?.text, ctx.location?.directory));",
    "  await ctx.tool.hook('execute.before', async (event) => {",
    '    if (!event.input) return;',
    '    await keep(event.tool, event.sessionID, event.id, event.input, ctx.location?.directory);',
    "    if (event.tool !== 'shell' && event.tool !== 'bash') return;",
    '    const cwd = event.input?.workdir ?? ctx.location?.directory;',
    '    event.input = { ...event.input, ...(await route(event.id, event.input, cwd)) };',
    '  });',
    "  await ctx.tool.hook('execute.after', (event) => {",
    '    const context = takeContext(event.id);',
    "    if (!context || event.status !== 'completed') return;",
    '    const { content } = event.result;',
    "    const added = { type: 'text', text: context };",
    "    if (typeof content === 'string') event.result = { ...event.result, content: content + '\\n\\n' + context };",
    '    else if (Array.isArray(content)) event.result = { ...event.result, content: [...content, added] };',
    '  });',
    '}',
    '',
    ...(opencodeCallsEveryExport()
      ? []
      : ["export default { id: 'cleo-heavy-command', server: CleoHeavyCommand, setup };", '']),
  ].join('\n');
}

/**
 * Write (or, mode `off`, delete) the opencode plugin in
 * `<projectDir>/.opencode/plugins/`, and keep it out of git (T13124).
 * Rewritten only when its content changed.
 *
 * @param projectDir - the project root.
 * @param mode - the resolved hook mode.
 * @returns what changed.
 */
export function syncOpencodeHeavyCommandPlugin(
  projectDir: string,
  mode: HeavyCommandHookMode,
): HeavyHookSyncResult {
  const pluginPath = join(projectDir, OPENCODE_PLUGIN_FILE);
  const exists = existsSync(pluginPath);
  if (mode === 'off') {
    unexcludeHookFileFromGit(projectDir, OPENCODE_PLUGIN_FILE);
    if (!exists) return 'unchanged';
    rmSync(pluginPath, { force: true });
    return 'removed';
  }
  const source = opencodeHeavyCommandPluginSource();
  const current = exists && readFileSync(pluginPath, 'utf-8') === source;
  if (!current) {
    ensureParentDir(pluginPath);
    writeFileSync(pluginPath, source, 'utf-8');
  }
  // An untracked plugin file widened `cleo verify`'s evidence scope (gh#1805).
  excludeHookFileFromGit(projectDir, OPENCODE_PLUGIN_FILE);
  return current ? 'unchanged' : exists ? 'updated' : 'installed';
}
