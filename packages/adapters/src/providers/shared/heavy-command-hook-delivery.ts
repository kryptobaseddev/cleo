/**
 * Deliver CLEO's heavy-command hook to every provider a project uses (T13124).
 *
 * `cleo init`, `cleo upgrade`, `cleo doctor` and the session briefing reach the
 * per-provider installers in {@link ./heavy-command-hook-install.js} through
 * this module. It used to go through `AdapterManager.discover()`, which looks for
 * manifests at `<project>/packages/adapters/<dir>/manifest.json`, a path that
 * exists in no project, cleocode included. So the hook was never installed
 * anywhere, and the per-adapter try/catch hid every failure.
 *
 * Each provider is handled on its own: a provider that cannot take the hook
 * (a stray `.codex` file, a malformed settings file) gets a `blocked` or
 * `failed` outcome with the reason and the exact remedy, and the other
 * providers still install. Nothing here throws.
 *
 * A provider counts as in use when the project has its config directory, its
 * CLI is on `PATH`, its user config directory exists, or the hook config
 * already exists. The home directory is only READ for that check. CLEO writes
 * project-level configs only, except Codex's user-global `$CODEX_HOME/hooks.json`
 * (T14999): Codex keys hook trust by the declaring file's path, so a project
 * file is asked about again in every new checkout path.
 *
 * @task T13124
 * @epic T13121
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { JsonConfigParseError, updateJsonConfigFile } from '@cleocode/caamp';
import type {
  HeavyCommandHookMode,
  HeavyCommandHookProvider,
  HeavyHookCliProbe,
  HeavyHookDeliveryApi,
  HeavyHookDeliveryOptions,
  HeavyHookDeliveryOutcome,
  HeavyHookInspection,
} from '@cleocode/contracts';
import { findOnPath } from '@cleocode/paths';
import { projectClaudeSettingsPath, UserGlobalClaudeConfigError } from '../claude-code/paths.js';
import {
  CLAUDE_LOCAL_SETTINGS,
  ClaudeSettingsRefusedError,
  CODEX_USER_ORDER_REMEDY,
  codexGlobalHooksPath,
  excludeLocalSettingsFromGit,
  HEAVY_COMMAND_HOOK_ID,
  HeavyHookPathBlockedError,
  HeavyHookSharedConfigError,
  heavyCommandHookObject,
  hookFileVisibleToGit,
  installQuestionObservers,
  installSideFileHook,
  isHeavyHookObject,
  isSessionEndHookObject,
  isSideFileHookObject,
  isStopDispatchHookObject,
  isSubagentStartHookObject,
  isUserHomeDir,
  nonDirectoryAncestor,
  OLDER_CLEO_MARKER_PREFIX,
  OPENCODE_PLUGIN_FILE,
  opencodeHeavyCommandPluginSource,
  planCodexGlobalHooks,
  planCodexProjectHookMigration,
  SIDE_FILE_HOOK_ID,
  STOP_DISPATCH_HOOK_ID,
  STOP_DISPATCH_HOOK_TIMEOUT_SEC,
  sessionEndHookObject,
  sideFileHookObject,
  stopDispatchHookObject,
  subagentStartHookObject,
  syncClaudeCodeHeavyCommandHook,
  syncCodexGlobalHooks,
  syncCodexHeavyCommandHook,
  syncJsonSessionEndHook,
  syncJsonStopDispatchHook,
  syncOpencodeHeavyCommandPlugin,
} from './heavy-command-hook-install.js';
import { appendHookEntry, hookMap, isPlainObject } from './hook-config.js';

/** Every provider the delivery considers, in report order. */
export const HEAVY_HOOK_DELIVERY_PROVIDERS: readonly HeavyCommandHookProvider[] = Object.freeze([
  'claude-code',
  'codex',
  'opencode',
  'kimi',
]);

/** The focused remedy: installs or refreshes only this hook. */
export const HEAVY_HOOK_FIX_COMMAND = 'cleo doctor heavy-command-hook --fix';

type Env = Readonly<Record<string, string | undefined>>;

/** What to do when a tracked project `.codex/hooks.json` still holds CLEO's Codex hooks (T14999). */
const CODEX_TRACKED_REMEDY =
  "remove CLEO's entries (# cleo-hook) from the committed .codex/hooks.json in a team change; CLEO's hooks in the user-global $CODEX_HOME/hooks.json replace them";

/** Preview, then apply, the move of CLEO's Codex hooks out of project files (T14999). */
const CODEX_MIGRATION_REMEDY = `preview with: cleo doctor heavy-command-hook --dry-run, then run: ${HEAVY_HOOK_FIX_COMMAND}`;

/** Kimi has no auto-loaded project hook config for heavy-command delivery. */
const KIMI_REASON =
  'Kimi reads hooks only from its global config.toml, and CLEO never writes user-global configs';
const KIMI_REMEDY = [
  'add these [[hooks]] entries (event, matcher, command) to it yourself:',
  '(PreToolUse, "Bash", "cleo hook heavy-command --provider kimi"),',
  `(PreToolUse, "Write|Edit|Bash", "${SIDE_FILE_HOOK_ID} --provider kimi"),`,
  `(UserPromptSubmit, none, "${SIDE_FILE_HOOK_ID} --provider kimi")`,
].join(' ');

function homeOf(env: Env): string {
  return env.HOME || homedir();
}

/**
 * The file a provider's hook lives in: project-level, except Codex's
 * user-global `$CODEX_HOME/hooks.json` (T14999) and Kimi's global config
 * (named for the report only; CLEO never writes it).
 *
 * @param provider - the harness.
 * @param projectDir - the project root.
 * @param env - environment (for Kimi's home directory, `KIMI_CODE_HOME` or `~/.kimi-code`).
 * @returns the absolute path.
 */
export function heavyHookTarget(
  provider: HeavyCommandHookProvider,
  projectDir: string,
  env: Env = process.env,
): string {
  switch (provider) {
    case 'claude-code':
      return join(projectDir, CLAUDE_LOCAL_SETTINGS);
    case 'codex':
      return codexGlobalHooksPath(env);
    case 'opencode':
      return join(projectDir, OPENCODE_PLUGIN_FILE);
    case 'kimi':
      return join(env.KIMI_CODE_HOME || join(homeOf(env), '.kimi-code'), 'config.toml');
  }
}

/** Whether a provider is in use, and the first signal that says so. */
export interface HeavyHookDetection {
  /** The provider is in use on this machine or in this project. */
  readonly detected: boolean;
  /** The signal found, or what was checked when nothing was. */
  readonly why: string;
}

/**
 * Whether `provider` is in use here, from cheap read-only signals: its
 * project config directory, its CLI on `PATH`, its user config directory, or
 * an existing hook config.
 *
 * @param provider - the harness.
 * @param projectDir - the project root.
 * @param env - environment (`PATH`, `HOME`, `CODEX_HOME`, `XDG_CONFIG_HOME`, …).
 * @returns whether it is in use, and why.
 */
export function detectHeavyHookProvider(
  provider: HeavyCommandHookProvider,
  projectDir: string,
  env: Env = process.env,
): HeavyHookDetection {
  const home = homeOf(env);
  const signals: ReadonlyArray<readonly [boolean | (() => boolean), string]> =
    provider === 'claude-code'
      ? [
          [
            env.CLAUDECODE === '1' || Boolean(env.CLAUDE_CODE_ENTRYPOINT),
            'running inside Claude Code',
          ],
          [() => existsSync(join(projectDir, '.claude')), 'the project has .claude/'],
          [() => findOnPath('claude', { env }) !== null, '`claude` is on PATH'],
          [() => existsSync(env.CLAUDE_CONFIG_DIR || join(home, '.claude')), '~/.claude exists'],
        ]
      : provider === 'codex'
        ? [
            [() => existsSync(join(projectDir, '.codex')), 'the project has .codex'],
            [() => findOnPath('codex', { env }) !== null, '`codex` is on PATH'],
            [() => existsSync(env.CODEX_HOME || join(home, '.codex')), '~/.codex exists'],
          ]
        : provider === 'opencode'
          ? [
              [() => existsSync(join(projectDir, '.opencode')), 'the project has .opencode/'],
              [
                () =>
                  existsSync(join(projectDir, 'opencode.json')) ||
                  existsSync(join(projectDir, 'opencode.jsonc')),
                'the project has opencode.json',
              ],
              [() => findOnPath('opencode', { env }) !== null, '`opencode` is on PATH'],
              [
                () => existsSync(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')),
                '~/.config/opencode exists',
              ],
            ]
          : [
              [() => findOnPath('kimi', { env }) !== null, '`kimi` is on PATH'],
              [
                () => existsSync(env.KIMI_CODE_HOME || join(home, '.kimi-code')),
                '~/.kimi-code exists',
              ],
            ];
  for (const [test, why] of signals) {
    if (typeof test === 'boolean' ? test : test()) return { detected: true, why };
  }
  if (provider !== 'kimi' && existsSync(heavyHookTarget(provider, projectDir, env))) {
    return { detected: true, why: 'its hook config exists' };
  }
  return {
    detected: false,
    why: `${provider} is not in use here (no config directory or CLI found)`,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Install Claude Code's one Stop hook (T13796): goal tick → ask-enforce
 * (T13420), folding the separate ask-enforce and old session-end Stop hooks in
 * place. Claude Code always keeps it, with the SessionEnd hook that ends the
 * CLEO session when the harness session really ends (T13913; a turn's Stop
 * never does). Codex's Stop dispatcher rides its user-global heavy-command
 * delivery (T14999). Ask-enforce inside it honours `CLEO_ASK_ENFORCE` at run
 * time. Never fails the heavy-command outcome.
 */
async function syncStopDispatch(projectDir: string): Promise<void> {
  try {
    await syncJsonStopDispatchHook(projectClaudeSettingsPath(projectDir), 'claude-code', true);
  } catch {
    // Fail open: a config the Stop hook cannot be written to keeps the heavy-command result.
  }
  try {
    await syncJsonSessionEndHook(projectClaudeSettingsPath(projectDir), true);
  } catch {
    // Fail open, as above.
  }
}

/** Why CLEO must not write the project's Claude settings, with the user's way out, or null (T15705). */
function claudeRefusal(err: unknown): { readonly reason: string; readonly remedy: string } | null {
  if (err instanceof ClaudeSettingsRefusedError) return { reason: err.message, remedy: err.remedy };
  if (err instanceof UserGlobalClaudeConfigError) {
    return {
      reason: err.message,
      remedy: `give the project its own ${err.path}, outside the user-global Claude config`,
    };
  }
  return null;
}

/**
 * Install only CLEO's Stop dispatcher (`cleo hook stop`, T13796) for one
 * provider in the project, whatever the heavy-command mode, and nothing
 * else (no `PreToolUse` hook). `cleo goal install --harness claude|codex`
 * uses it so the dispatcher runs the CLEO Goal tick (T13820). Claude Code's is
 * project-level only: a project that is the home directory or a target in the
 * user-global Claude config is refused unwritten. Codex's goes to its
 * user-global `$CODEX_HOME/hooks.json` (T14999). Never throws.
 *
 * @param projectDir - the project root.
 * @param provider - `claude-code` or `codex`.
 * @returns the outcome for that provider.
 */
export async function syncProjectStopDispatch(
  projectDir: string,
  provider: 'claude-code' | 'codex',
): Promise<HeavyHookDeliveryOutcome> {
  let target = heavyHookTarget(provider, projectDir);
  if (provider === 'claude-code' && isUserHomeDir(projectDir)) {
    return {
      provider,
      status: 'skipped',
      target,
      reason: 'the project is the home directory, whose .claude/ and .codex/ are user-global',
      remedy: 'run it from a project directory',
    };
  }
  try {
    if (provider === 'claude-code') target = projectClaudeSettingsPath(projectDir);
    // Codex: surgically, in the user-global file, leaving the user's hooks where they are.
    const status =
      provider === 'codex'
        ? await syncCodexGlobalHooks(process.env, ['Stop'])
        : await syncJsonStopDispatchHook(target, provider, true);
    if (provider === 'claude-code') {
      // T13913: the Stop no longer ends the session; SessionEnd does.
      await syncJsonSessionEndHook(projectClaudeSettingsPath(projectDir), true);
      excludeLocalSettingsFromGit(projectDir);
    }
    return { provider, status, target };
  } catch (err) {
    const refused = claudeRefusal(err);
    return {
      provider,
      status: 'failed',
      target,
      reason: errorText(err),
      ...(refused === null
        ? {}
        : { remedy: `${refused.remedy}, then run: cleo goal install --harness claude` }),
    };
  }
}

/** Antigravity uses a flat Stop array, without a Claude matcher group. */
async function syncProjectAntigravityStop(
  projectDir: string,
): Promise<HeavyHookDeliveryOutcome<'antigravity'>> {
  const provider = 'antigravity';
  const dir = join(projectDir, '.agents');
  const target = join(dir, 'hooks.json');
  const command = `${STOP_DISPATCH_HOOK_ID} --provider ${provider}`;
  try {
    const parent = lstatSync(dir, { throwIfNoEntry: false });
    if (isUserHomeDir(projectDir) || (parent && !parent.isDirectory())) {
      return {
        provider,
        target,
        status: 'failed',
        reason: 'Use a project-local .agents directory outside the home root.',
      };
    }
    if (!parent) mkdirSync(dir, { mode: 0o700 });
    const file = lstatSync(target, { throwIfNoEntry: false });
    if (file && !file.isFile()) {
      return {
        provider,
        target,
        status: 'failed',
        reason: 'Refusing a redirected or non-file hooks.json.',
      };
    }
    const changed = await updateJsonConfigFile(target, (config) => {
      const hooks = hookMap(config);
      if (
        Array.isArray(hooks.Stop) &&
        hooks.Stop.some((h) => isPlainObject(h) && h.type === 'command' && h.command === command)
      )
        return false;
      appendHookEntry(hooks, 'Stop', {
        type: 'command',
        command,
        timeout: STOP_DISPATCH_HOOK_TIMEOUT_SEC,
      });
      return true;
    });
    return { provider, target, status: changed ? 'installed' : 'unchanged' };
  } catch (err) {
    return { provider, target, status: 'failed', reason: errorText(err) };
  }
}

/** Kimi reads [[hooks]] only from its own home. Keep this opt-in home private and out of git. */
function syncProjectKimiStop(projectDir: string): HeavyHookDeliveryOutcome {
  const home = join(projectDir, '.cleo-kimi');
  const target = join(home, 'config.toml');
  const ignore = join(home, '.gitignore');
  const provider = 'kimi';
  const hook =
    '[[hooks]]\nevent = "Stop"\ncommand = "cleo hook stop --provider kimi"\ntimeout = 120\n';
  try {
    if (isUserHomeDir(projectDir)) {
      return {
        provider,
        target,
        status: 'skipped',
        reason: 'Run from a project outside the user home root.',
      };
    }
    const existing = lstatSync(home, { throwIfNoEntry: false });
    if (!existing) {
      mkdirSync(home, { mode: 0o700 });
      writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 });
      writeFileSync(target, hook, { flag: 'wx', mode: 0o600 });
      return { provider, target, status: 'installed' };
    }
    const matches = (path: string, expected: string): boolean => {
      const file = lstatSync(path);
      return (
        file.isFile() && file.size === expected.length && readFileSync(path, 'utf8') === expected
      );
    };
    // Refuse shared directories, redirects and configs we don't own.
    if (
      !existing.isDirectory() ||
      (process.platform !== 'win32' && (existing.mode & 0o077) !== 0) ||
      !matches(ignore, '*\n') ||
      !matches(target, hook)
    ) {
      return {
        provider,
        target,
        status: 'failed',
        reason: 'Refusing to replace an existing Kimi home.',
      };
    }
    return { provider, target, status: 'unchanged' };
  } catch (err) {
    return { provider, target, status: 'failed', reason: errorText(err) };
  }
}

/**
 * Codex without the owner's go-ahead to write user-global files (T13409): the
 * outcome when its global hooks are not yet current, else `null` (migrating
 * project files then writes only inside the project).
 */
function codexAwaitingGlobal(target: string): HeavyHookDeliveryOutcome | null {
  const blocked = nonDirectoryAncestor(dirname(target));
  if (blocked !== null) {
    return {
      provider: 'codex',
      status: 'blocked',
      target,
      reason: `${blocked} exists but is not a directory, so the hook cannot be installed`,
      remedy: `remove or rename ${blocked} (it is not a directory), then run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
  const presence = jsonHookPresence(target, 'codex');
  if (presence.kind === 'present' && presence.current) return null;
  return {
    provider: 'codex',
    status: 'needs-consent',
    target,
    reason: `CLEO's Codex hooks are missing from the user-global ${target}, which cleo init and cleo upgrade never write (T13409); project .codex/hooks.json files stay until it holds them`,
    remedy: CODEX_MIGRATION_REMEDY,
  };
}

async function syncProvider(
  provider: HeavyCommandHookProvider,
  projectDir: string,
  mode: HeavyCommandHookMode,
  env: Env,
  userGlobal: boolean,
): Promise<HeavyHookDeliveryOutcome> {
  const target = heavyHookTarget(provider, projectDir, env);
  if (provider === 'kimi') {
    return mode === 'off'
      ? { provider, status: 'unchanged', target }
      : { provider, status: 'unsupported', target, reason: KIMI_REASON, remedy: KIMI_REMEDY };
  }
  if (provider === 'codex' && !userGlobal && mode !== 'off') {
    const waiting = codexAwaitingGlobal(target);
    if (waiting !== null) return waiting;
  }
  try {
    // T15705: refuse before the first write of any kind.
    if (provider === 'claude-code') projectClaudeSettingsPath(projectDir);
    const result =
      provider === 'claude-code'
        ? await syncClaudeCodeHeavyCommandHook(projectDir, mode)
        : provider === 'codex'
          ? await syncCodexHeavyCommandHook(projectDir, mode, env, userGlobal)
          : syncOpencodeHeavyCommandPlugin(projectDir, mode);
    if (provider === 'claude-code') {
      await syncStopDispatch(projectDir);
      // T15705: a failure here is reported; without the observers a waiting question goes unseen.
      const added = await updateJsonConfigFile(
        projectClaudeSettingsPath(projectDir),
        (settings) => {
          const observed = installQuestionObservers(hookMap(settings));
          return installSideFileHook(hookMap(settings)) || observed;
        },
      );
      if (added && result === 'unchanged') return { provider, status: 'updated', target };
    }
    return { provider, status: result, target };
  } catch (err) {
    const refused = claudeRefusal(err);
    if (refused !== null) {
      // Nothing to write is nothing to refuse.
      const held = presenceOf('claude-code', projectDir, target);
      if (held.kind === 'present' && held.current) return { provider, status: 'unchanged', target };
      return {
        provider,
        status: 'blocked',
        target,
        reason: refused.reason,
        remedy: `${refused.remedy}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
      };
    }
    if (err instanceof HeavyHookSharedConfigError) {
      return {
        provider,
        status: 'needs-consent',
        target,
        reason: err.message,
        remedy: err.remedy ?? CODEX_TRACKED_REMEDY,
      };
    }
    if (err instanceof HeavyHookPathBlockedError) {
      return {
        provider,
        status: 'blocked',
        target,
        reason: err.message,
        remedy: `remove or rename ${err.path} (it is not a directory), then run: ${HEAVY_HOOK_FIX_COMMAND}`,
      };
    }
    return {
      provider,
      status: 'failed',
      target,
      reason: errorText(err),
      remedy:
        err instanceof JsonConfigParseError
          ? `fix the JSON in ${err.filePath} (it was left untouched), then run: ${HEAVY_HOOK_FIX_COMMAND}`
          : `run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
}

/**
 * Install, refresh or (mode `off`) remove CLEO's heavy-command hook for every
 * provider in use in `projectDir`, each independently: one provider's failure
 * never stops another. Claude Code retains its identity hooks at `off`. The
 * home directory is skipped (its provider configs are the user-global ones).
 *
 * @param projectDir - the project root.
 * @param mode - the resolved hook mode (`resources.heavyCommandHook`).
 * @param options - environment and provider list (tests).
 * @returns one outcome per provider, in {@link HEAVY_HOOK_DELIVERY_PROVIDERS} order.
 */
export async function syncProjectHeavyCommandHooks(
  projectDir: string,
  mode: HeavyCommandHookMode,
  options: HeavyHookDeliveryOptions = {},
): Promise<readonly HeavyHookDeliveryOutcome[]> {
  const env = options.env ?? process.env;
  const providers = options.providers ?? HEAVY_HOOK_DELIVERY_PROVIDERS;
  const home = isUserHomeDir(projectDir, homeOf(env));
  const outcomes: HeavyHookDeliveryOutcome[] = [];
  for (const provider of providers) {
    const target = heavyHookTarget(provider, projectDir, env);
    if (home) {
      outcomes.push({
        provider,
        status: 'skipped',
        target,
        reason: 'the project is your home directory, whose provider configs are user-global',
      });
      continue;
    }
    const detection = detectHeavyHookProvider(provider, projectDir, env);
    if (!detection.detected && (mode !== 'off' || provider === 'claude-code')) {
      outcomes.push({ provider, status: 'skipped', target, reason: detection.why });
      continue;
    }
    outcomes.push(await syncProvider(provider, projectDir, mode, env, options.userGlobal === true));
  }
  return outcomes;
}

/** What a JSON hook config holds: CLEO's hook (current or not), or why it cannot say. */
type JsonHookPresence =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'present';
      readonly current: boolean;
      /** Why it is not current, when a companion hook is missing or stale (T13960). */
      readonly stale?: string;
    }
  | { readonly kind: 'unreadable'; readonly error: string };

/**
 * The hooks CLEO installs beside the heavy-command hook (T13960): the Stop
 * dispatcher, and for Claude Code the SessionEnd and SubagentStart hooks. A
 * binary updated without a hook re-sync keeps the old set, e.g. a Stop that
 * still ends the session and no SessionEnd, so each is audited too. Claude
 * Code's owner-question observers are audited by {@link staleCompanion} (T15705).
 */
function companionHooks(
  provider: 'claude-code' | 'codex',
): ReadonlyArray<readonly [string, Record<string, unknown>, (hook: unknown) => boolean]> {
  const stop = ['Stop', stopDispatchHookObject(provider), isStopDispatchHookObject] as const;
  if (provider === 'codex')
    return [stop, ['PreToolUse', sideFileHookObject('codex'), isSideFileHookObject]];
  const end = ['SessionEnd', sessionEndHookObject(), isSessionEndHookObject] as const;
  return [stop, end, ['SubagentStart', subagentStartHookObject(), isSubagentStartHookObject]];
}

/** The first companion hook that is missing or differs from this build's, named, or null. */
function staleCompanion(
  hooks: Record<string, unknown>,
  provider: 'claude-code' | 'codex',
): string | null {
  for (const [event, desired, isMine] of companionHooks(provider)) {
    const groups = hooks[event];
    const mine = (Array.isArray(groups) ? groups : [])
      .flatMap((g) => (isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : []))
      .filter(isMine);
    if (mine.length === 0) return `its ${event} hook is missing`;
    if (!mine.some((h) => JSON.stringify(h) === JSON.stringify(desired))) {
      return `its ${event} hook was written by another CLEO build`;
    }
  }
  // The installer itself decides, on a copy.
  if (provider === 'claude-code' && installQuestionObservers(structuredClone(hooks)))
    return 'its owner-question hooks are missing or outdated';
  if (provider === 'claude-code' && installSideFileHook(structuredClone(hooks)))
    return 'its side-file hook is missing or outdated';
  return null;
}

/** Find CLEO's heavy-command hook in a JSON hook config (`hooks.PreToolUse[].hooks[]`). */
function jsonHookPresence(file: string, provider: 'claude-code' | 'codex'): JsonHookPresence {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { kind: 'absent' }
      : { kind: 'unreadable', error: errorText(err) };
  }
  if (raw.trim() === '') return { kind: 'absent' };
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    return { kind: 'unreadable', error: errorText(err) };
  }
  if (!isPlainObject(config))
    return { kind: 'unreadable', error: 'top-level value is not an object' };
  const hooks = config.hooks;
  const groups = isPlainObject(hooks) ? hooks.PreToolUse : undefined;
  if (!Array.isArray(groups)) return { kind: 'absent' };
  const expected = JSON.stringify(heavyCommandHookObject(provider));
  let found: JsonHookPresence = { kind: 'absent' };
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
    for (const hook of group.hooks) {
      if (!isHeavyHookObject(hook)) continue;
      if (JSON.stringify(hook) === expected) {
        let stale: string | null;
        try {
          stale = isPlainObject(hooks) ? staleCompanion(hooks, provider) : null;
        } catch (err) {
          return { kind: 'unreadable', error: errorText(err) };
        }
        return stale === null
          ? { kind: 'present', current: true }
          : { kind: 'present', current: false, stale };
      }
      found = { kind: 'present', current: false };
    }
  }
  return found;
}

/** The hook's presence in a provider's target. */
function presenceOf(
  provider: 'claude-code' | 'codex' | 'opencode',
  projectDir: string,
  target: string,
): JsonHookPresence {
  if (provider !== 'opencode') {
    const local = jsonHookPresence(target, provider);
    if (provider !== 'claude-code' || local.kind !== 'absent') return local;
    // An earlier build wrote it to the shared settings.json; upgrade moves it.
    const legacy = jsonHookPresence(join(projectDir, '.claude', 'settings.json'), provider);
    return legacy.kind === 'present' ? { kind: 'present', current: false } : { kind: 'absent' };
  }
  if (!existsSync(target)) return { kind: 'absent' };
  try {
    return {
      kind: 'present',
      current: readFileSync(target, 'utf-8') === opencodeHeavyCommandPluginSource(),
    };
  } catch (err) {
    return { kind: 'unreadable', error: errorText(err) };
  }
}

/** Each provider's hook file, relative to the project (forward slashes). */
const HOOK_FILES: Readonly<Record<'claude-code' | 'opencode', string>> = {
  'claude-code': CLAUDE_LOCAL_SETTINGS,
  opencode: OPENCODE_PLUGIN_FILE,
};

/**
 * Inspect Codex (T14999): CLEO's hooks belong in the user-global
 * `$CODEX_HOME/hooks.json`, trusted once per machine. Hooks still in a project
 * `.codex/hooks.json` (the project's or a linked worktree's) are reported
 * first: Codex asks to trust them again in every checkout path.
 */
function inspectCodex(
  base: { readonly provider: 'codex'; readonly detected: boolean; readonly target: string },
  projectDir: string,
  mode: HeavyCommandHookMode,
  why: string,
  gitChecks: boolean,
): HeavyHookInspection {
  const { target, detected } = base;
  const legacy = planCodexProjectHookMigration(projectDir, gitChecks);
  if (legacy.length > 0) {
    const tracked = legacy.every((step) => step.action === 'keep-tracked');
    return {
      ...base,
      state: 'outdated',
      detail: `CLEO's Codex hooks are still in ${legacy.map((step) => step.path).join(', ')}: Codex asks to trust a project hook again in every checkout path, so unattended workers never become ready; they belong in ${target}`,
      remedy: tracked
        ? CODEX_TRACKED_REMEDY
        : legacy.some((step) => step.action === 'keep-user-order')
          ? `${CODEX_USER_ORDER_REMEDY} (${legacy
              .filter((step) => step.action === 'keep-user-order')
              .map((step) => step.path)
              .join(', ')})`
          : CODEX_MIGRATION_REMEDY,
    };
  }
  const presence = jsonHookPresence(target, 'codex');
  if (presence.kind === 'unreadable') {
    return {
      ...base,
      state: 'unreadable',
      detail: `${target} cannot be read or parsed (${presence.error})`,
      remedy: `fix ${target}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
  // The user-global hooks serve every project and read the mode at run time.
  if (mode === 'off') {
    return { ...base, state: 'disabled', detail: 'resources.heavyCommandHook is off' };
  }
  if (presence.kind === 'present') {
    return presence.current
      ? {
          ...base,
          state: 'installed',
          detail: `installed in ${target} (user-global: Codex asks once per machine to trust it in /hooks)`,
        }
      : {
          ...base,
          state: 'outdated',
          detail:
            presence.stale !== undefined
              ? `the hook in ${target} is current, but ${presence.stale}`
              : `the hook in ${target} was written by another CLEO build`,
          remedy: `run: ${HEAVY_HOOK_FIX_COMMAND}`,
        };
  }
  if (!detected) return { ...base, state: 'not-detected', detail: why };
  const blocked = nonDirectoryAncestor(dirname(target));
  if (blocked !== null) {
    return {
      ...base,
      state: 'blocked',
      detail: `${blocked} exists but is not a directory, so the hook cannot be installed (${why})`,
      remedy: `remove or rename ${blocked}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
  return {
    ...base,
    state: 'missing',
    detail: `${why}, but CLEO's Codex hooks are missing from the user-global ${target} (cleo init and cleo upgrade never write it, T13409): agent-run tests and builds bypass the machine-wide budget`,
    remedy: CODEX_MIGRATION_REMEDY,
  };
}

/** Inspect one provider; never throws. */
function inspectProvider(
  provider: HeavyCommandHookProvider,
  projectDir: string,
  mode: HeavyCommandHookMode,
  env: Env,
  gitChecks: boolean,
): HeavyHookInspection {
  const target = heavyHookTarget(provider, projectDir, env);
  const { detected, why } = detectHeavyHookProvider(provider, projectDir, env);
  const base = { provider, detected, target };
  if (provider === 'kimi') {
    if (!detected || mode === 'off') return { ...base, state: 'not-detected', detail: why };
    // CLEO never writes Kimi's config.toml, but reading it tells whether the
    // user added the entries by hand.
    let config = '';
    try {
      config = readFileSync(target, 'utf-8');
    } catch {
      // No config, or unreadable: not installed by hand.
    }
    if (config.includes(HEAVY_COMMAND_HOOK_ID) && !config.includes(SIDE_FILE_HOOK_ID))
      return {
        ...base,
        state: 'outdated',
        detail: `the manual entries in ${target} have no side-file hook`,
        remedy: KIMI_REMEDY,
      };
    return config.includes(HEAVY_COMMAND_HOOK_ID)
      ? { ...base, state: 'installed', detail: `manual entries in ${target} run the hooks` }
      : { ...base, state: 'unsupported', detail: `${why}; ${KIMI_REASON}`, remedy: KIMI_REMEDY };
  }
  if (provider === 'codex')
    return inspectCodex({ ...base, provider }, projectDir, mode, why, gitChecks);
  const presence = presenceOf(provider, projectDir, target);
  if (
    provider === 'claude-code' &&
    detected &&
    !(presence.kind === 'present' && presence.current)
  ) {
    // T15705: never name a fix that would be refused.
    try {
      projectClaudeSettingsPath(projectDir);
    } catch (err) {
      const refused = claudeRefusal(err);
      if (refused !== null) {
        return {
          ...base,
          state: 'blocked',
          detail: `${refused.reason}; the hooks are missing or out of date`,
          remedy: `${refused.remedy}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
        };
      }
    }
  }
  if (presence.kind === 'unreadable') {
    return {
      ...base,
      state: 'unreadable',
      detail: `${target} cannot be read or parsed (${presence.error})`,
      remedy: `fix ${target}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
  if (mode === 'off' && provider === 'opencode') {
    return presence.kind === 'present'
      ? {
          ...base,
          state: 'outdated',
          detail: 'resources.heavyCommandHook is off, but the hook is still installed',
          remedy: `run: ${HEAVY_HOOK_FIX_COMMAND} (removes it)`,
        }
      : { ...base, state: 'disabled', detail: 'resources.heavyCommandHook is off' };
  }
  if (presence.kind === 'present') {
    if (!presence.current) {
      return {
        ...base,
        state: 'outdated',
        detail:
          presence.stale !== undefined
            ? `the hook in ${target} is current, but ${presence.stale}`
            : `the hook in ${target} (or a legacy location) was written by another CLEO build`,
        remedy: `run: ${HEAVY_HOOK_FIX_COMMAND}`,
      };
    }
    // A per-machine hook file git can see shows in `git status` and widens
    // `cleo verify`'s evidence scope (gh#1805); the fix excludes it.
    if (gitChecks && hookFileVisibleToGit(projectDir, HOOK_FILES[provider])) {
      return {
        ...base,
        state: 'outdated',
        detail: `${target} is installed but git sees it as an untracked file (it widens evidence scope)`,
        remedy: `run: ${HEAVY_HOOK_FIX_COMMAND} (adds it to the repository's info/exclude)`,
      };
    }
    if (mode === 'off')
      return { ...base, state: 'disabled', detail: 'resources.heavyCommandHook is off' };
    return { ...base, state: 'installed', detail: `installed in ${target}` };
  }
  if (!detected) return { ...base, state: 'not-detected', detail: why };
  const blocked = nonDirectoryAncestor(dirname(target));
  if (blocked !== null) {
    return {
      ...base,
      state: 'blocked',
      detail: `${blocked} exists but is not a directory, so the hook cannot be installed (${why})`,
      remedy: `remove or rename ${blocked}, then run: ${HEAVY_HOOK_FIX_COMMAND}`,
    };
  }
  return {
    ...base,
    state: 'missing',
    detail:
      mode === 'off'
        ? `${why}, but ${target} has no subagent identity hook`
        : `${why}, but ${target} has no heavy-command hook: agent-run tests and builds bypass the machine-wide budget`,
    remedy: `run: ${HEAVY_HOOK_FIX_COMMAND}`,
  };
}

/**
 * Read-only: the hook's state for every provider in `projectDir`. Never
 * writes and never throws.
 *
 * @param projectDir - the project root.
 * @param mode - the resolved hook mode (`resources.heavyCommandHook`).
 * @param options - environment and provider list (tests).
 * @returns one inspection per provider, in {@link HEAVY_HOOK_DELIVERY_PROVIDERS} order.
 */
export function inspectProjectHeavyCommandHooks(
  projectDir: string,
  mode: HeavyCommandHookMode,
  options: HeavyHookDeliveryOptions = {},
): readonly HeavyHookInspection[] {
  const env = options.env ?? process.env;
  const providers = options.providers ?? HEAVY_HOOK_DELIVERY_PROVIDERS;
  if (isUserHomeDir(projectDir, homeOf(env))) {
    return providers.map((provider) => ({
      provider,
      detected: false,
      state: 'not-detected' as const,
      target: heavyHookTarget(provider, projectDir, env),
      detail: 'the project is your home directory; CLEO installs this hook per project only',
    }));
  }
  const gitChecks = options.gitChecks ?? true;
  return providers.map((provider) => inspectProvider(provider, projectDir, mode, env, gitChecks));
}

/** How long the hook trusts its "this cleo predates `cleo hook`" marker. */
const OLDER_CLEO_MARKER_TTL_MS = 60 * 60 * 1000;

/**
 * The marker file the hook command writes when `cleo` (at `cleoPath`, from
 * directory `dir`) answered "Unknown command": the same key as the guard
 * script (`printf '%s|%s' "$p" "$PWD" | cksum | tr -c '0-9' '-'`, in
 * `$XDG_RUNTIME_DIR`, else `$TMPDIR`, else `/tmp`), or `null` when the key
 * cannot be computed.
 */
function olderCleoMarkerPath(cleoPath: string, dir: string, env: Env): string | null {
  try {
    const key = execFileSync(
      '/bin/sh',
      ['-c', `printf '%s|%s' "$1" "$2" | cksum | tr -c '0-9' '-'`, 'sh', cleoPath, dir],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    );
    const base = env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp';
    return join(base, `${OLDER_CLEO_MARKER_PREFIX}${key}`);
  } catch {
    return null;
  }
}

/** Whether the hook's own marker says this `cleo` predates `cleo hook` (the guard's validity rules). */
function hasOlderCleoMarker(cleoPath: string, dir: string, env: Env): boolean {
  const marker = olderCleoMarkerPath(cleoPath, dir, env);
  if (marker === null) return false;
  try {
    const st = lstatSync(marker);
    if (!st.isFile()) return false;
    if (Date.now() - st.mtimeMs > OLDER_CLEO_MARKER_TTL_MS) return false;
    return statSync(cleoPath).mtimeMs <= st.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * Whether the `cleo` on PATH, as the hook resolves it from `projectDir`, can
 * answer the hook. A hook installed in front of an older CLEO (no `cleo hook`,
 * so no `cleo run`) lets every command run ungoverned, so `cleo doctor` must
 * say so. The check is the hook's own: its marker for this binary and
 * directory, else one call to `cleo hook heavy-command` with an empty payload,
 * where an older CLEO exits 127 with "Unknown command".
 *
 * @param projectDir - the project root (a version-manager shim may resolve a
 *   different `cleo` per directory).
 * @param options - environment (tests).
 * @returns the CLI's state.
 */
export function probeHeavyHookCli(
  projectDir: string,
  options: HeavyHookDeliveryOptions = {},
): HeavyHookCliProbe {
  const env = options.env ?? process.env;
  const path = findOnPath('cleo', { env });
  if (path === null) {
    return {
      state: 'missing',
      path: null,
      detail: 'no `cleo` on PATH, so the hook lets every heavy command run ungoverned',
      remedy: 'install CLEO so `cleo` is on PATH: npm i -g @cleocode/cleo',
    };
  }
  const older: HeavyHookCliProbe = {
    state: 'older',
    path,
    detail: `${path} predates \`cleo hook\` and \`cleo run\`, so the hook lets every heavy command run ungoverned`,
    remedy: `upgrade the cleo at ${path} (npm i -g @cleocode/cleo, or your version manager), then run: ${HEAVY_HOOK_FIX_COMMAND}`,
  };
  if (hasOlderCleoMarker(path, projectDir, env)) return older;
  const probe = spawnSync(path, ['hook', 'heavy-command', '--provider', 'claude-code'], {
    cwd: projectDir,
    env: { ...env },
    input: '{}',
    encoding: 'utf-8',
    timeout: 20_000,
  });
  if (probe.status === 0) {
    return { state: 'current', path, detail: `${path} answers \`cleo hook heavy-command\`` };
  }
  if (probe.status === 127 && /Unknown command/.test(probe.stderr ?? '')) return older;
  // A child that exits without reading stdin can close the pipe before the
  // payload is written: spawnSync then reports EPIPE alongside the real exit
  // status. The exit status is the answer; the error only explains a child
  // that never exited (not found, timed out, killed).
  const outcome =
    probe.status !== null
      ? `exit ${probe.status}`
      : (probe.error?.message ?? `signal ${probe.signal ?? 'none'}`);
  return {
    state: 'unknown',
    path,
    detail:
      `${path} did not answer \`cleo hook heavy-command\` (${outcome}); ` +
      'the hook fails open, so heavy commands run ungoverned while it does not',
    remedy: `run \`${path} hook heavy-command < /dev/null\` in ${projectDir} to see why it fails (a broken version-manager shim, say)`,
  };
}

/** The delivery surface `@cleocode/core` loads at run time. */
export const heavyHookDeliveryApi: HeavyHookDeliveryApi = Object.freeze({
  syncProjectHeavyCommandHooks,
  syncProjectStopDispatch,
  syncProjectKimiStop,
  syncProjectAntigravityStop,
  inspectProjectHeavyCommandHooks,
  probeHeavyHookCli,
  planCodexProjectHookMigration: (projectDir: string) => planCodexProjectHookMigration(projectDir),
  planCodexGlobalHooks: (env?: Readonly<Record<string, string | undefined>>) =>
    planCodexGlobalHooks(env),
});
