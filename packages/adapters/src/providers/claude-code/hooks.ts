/**
 * Claude Code Hook Provider
 *
 * Maps Claude Code's native hook events to CAAMP canonical hook events.
 * Claude Code supports 14 of 16 canonical events (all except PreModel, PostModel).
 *
 * Event translation uses CAAMP normalizer APIs:
 * - `toCanonical(nativeName, 'claude-code')` for runtime event name resolution
 * - `getSupportedEvents('claude-code')` to enumerate supported canonical events
 * - `getProviderHookProfile('claude-code')` for the full provider profile
 *
 * A static map derived from CAAMP 1.9.1 hook-mappings.json is maintained as
 * a fallback for environments where CAAMP's runtime resolution is unavailable.
 *
 * @task T164
 * @epic T134
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getProviderAskTool, updateJsonConfigFile } from '@cleocode/caamp';
import { PROVIDER_NATIVE_EVENT_MAPS } from '@cleocode/caamp/hooks';
import type { AdapterHookProvider } from '@cleocode/contracts';
import {
  applySessionEndHook,
  applyStopDispatch,
  excludeLocalSettingsFromGit,
  isStopDispatchHookObject,
  LEGACY_SESSION_END_STOP_COMMAND,
  sessionEndHookObject,
  stopDispatchHookObject,
} from '../shared/heavy-command-hook-install.js';
import { appendHookEntry, hookMap, isPlainObject, projectClaudeSettingsPath } from './paths.js';

/**
 * The `Stop` hook command: the one Stop dispatcher (T13796): a live goal
 * runtime first, then ask-enforce. Stop fires every turn, so it never ends
 * the CLEO session (T13913).
 */
export const NATIVE_STOP_HOOK_COMMAND = String(stopDispatchHookObject('claude-code').command);

/** The `SessionEnd` hook command: ends the CLEO session when the Claude Code session ends (T13913). */
export const NATIVE_SESSION_END_HOOK_COMMAND = String(sessionEndHookObject().command);

/** The `Stop` command before T13796; recognised so registration replaces it. */
export const LEGACY_NATIVE_STOP_HOOK_COMMAND = LEGACY_SESSION_END_STOP_COMMAND;

/** The `PostToolUse` (`Write|Edit`) hook command: a brain observation per file write. */
export const NATIVE_OBSERVE_HOOK_COMMAND =
  'cleo observe "File modified via $TOOL_NAME" --title "tool-use" --quiet # cleo-hook';

/**
 * The `PostToolUse` (`Write|Edit`) NEXUS post-check: re-index changed files and
 * flag regressions. `$TOOL_INPUT_file_path` is populated by Claude Code for
 * Write/Edit events.
 */
export const NATIVE_NEXUS_HOOK_COMMAND =
  'cleo nexus analyze --incremental --json > /dev/null 2>&1 && cleo observe "NEXUS re-indexed after $TOOL_NAME on $TOOL_INPUT_file_path" --title "nexus-post-check" --quiet # cleo-hook';

const LEGACY_OWNER_PARK_COMMAND =
  'cleo hook ask-enforce --provider claude-code --park >/dev/null || exit 2 # cleo-owner-park';

/** With no CLI, permit only a main dialog and make the lack of recovery visible. */
export const MISSING_OWNER_CLI =
  'case "$CLEO_AGENT_ROLE" in worker|subagent) exit 2 ;; esac; ' +
  `/usr/bin/grep -Eq '"agent_id"[[:space:]]*:[[:space:]]*"[^"]+' && exit 2; ` +
  'echo "CLEO warning: cleo unavailable. Opening without saving the owner question." >&2; exit 0';

/** A failed write blocks display. Never pipe a permission decision to the harness. */
export const NATIVE_OWNER_PARK_COMMAND =
  `command -v cleo >/dev/null 2>&1 || { ${MISSING_OWNER_CLI}; }; ` + LEGACY_OWNER_PARK_COMMAND;

/** Keep diagnostics visible when an answer could not be recorded. */
export const NATIVE_OWNER_ANSWER_COMMAND =
  'command -v cleo >/dev/null 2>&1 && cleo hook ask-enforce --provider claude-code >/dev/null; exit 0 # cleo-owner-answer';

/** Passive lifecycle notifications after the dialog never affect permissions. */
export const NATIVE_OWNER_WAIT_COMMAND =
  'command -v cleo >/dev/null 2>&1 && cleo hook ask-enforce --provider claude-code >/dev/null 2>&1; exit 0 # cleo-owner-wait';

/** Skip even the Node launcher on ordinary Claude prompts. A marker only requests a checked read. */
export const NATIVE_PROMPT_WAIT_COMMAND =
  'case "$CLAUDE_CODE_SESSION_ID" in "" ) exit 0 ;; *[!a-zA-Z0-9_-]*) ;; *) [ -z "$HOME" ] || [ -f "$HOME/.cache/cleo/owner-wait/$CLAUDE_CODE_SESSION_ID" ] || exit 0 ;; esac; ' +
  NATIVE_OWNER_WAIT_COMMAND;

function installQuestionObservers(hooks: Record<string, unknown>) {
  const tool = getProviderAskTool(PROVIDER_ID).toolName;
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
            (event === 'PreToolUse' && item.command === LEGACY_OWNER_PARK_COMMAND)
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

/** Every command {@link ClaudeCodeHookProvider.registerNativeHooks} writes, and alone may remove. */
const NATIVE_HOOK_COMMANDS: ReadonlySet<string> = new Set([
  NATIVE_STOP_HOOK_COMMAND,
  LEGACY_OWNER_PARK_COMMAND,
  NATIVE_OWNER_PARK_COMMAND,
  NATIVE_OWNER_ANSWER_COMMAND,
  NATIVE_OWNER_WAIT_COMMAND,
  NATIVE_PROMPT_WAIT_COMMAND,
  NATIVE_SESSION_END_HOOK_COMMAND,
  LEGACY_NATIVE_STOP_HOOK_COMMAND,
  NATIVE_OBSERVE_HOOK_COMMAND,
  NATIVE_NEXUS_HOOK_COMMAND,
]);

/** Whether a hook object is one of the adapter's native hooks (never the heavy-command hook or a user's). */
function isNativeHookObject(hook: unknown): boolean {
  return (
    isPlainObject(hook) &&
    typeof hook.command === 'string' &&
    NATIVE_HOOK_COMMANDS.has(hook.command)
  );
}

/** Whether any event of a `hooks` map holds a hook object `match` accepts. */
function holdsHook(hooks: Record<string, unknown>, match: (hook: unknown) => boolean): boolean {
  return Object.values(hooks).some(
    (entries) =>
      Array.isArray(entries) &&
      entries.some(
        (entry) => isPlainObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some(match),
      ),
  );
}

/** Whether any event of a `hooks` map already holds a native hook. */
function hasNativeHooks(hooks: Record<string, unknown>): boolean {
  return holdsHook(hooks, isNativeHookObject);
}

/**
 * Remove the native hook objects from every event, then any entry left with
 * no hooks and any event left with no entries. Other hooks sharing an entry
 * (the heavy-command hook, the user's own) stay.
 */
function removeNativeHooks(hooks: Record<string, unknown>): boolean {
  let changed = false;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept: unknown[] = [];
    let eventChanged = false;
    for (const entry of entries) {
      if (
        !isPlainObject(entry) ||
        !Array.isArray(entry.hooks) ||
        !entry.hooks.some(isNativeHookObject)
      ) {
        kept.push(entry);
        continue;
      }
      eventChanged = true;
      const rest = entry.hooks.filter((hook) => !isNativeHookObject(hook));
      if (rest.length > 0) kept.push({ ...entry, hooks: rest });
    }
    if (!eventChanged) continue;
    changed = true;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  return changed;
}

/** CAAMP provider identifier for Claude Code. */
const PROVIDER_ID = 'claude-code' as const;

/**
 * Fallback map from Claude Code native event names to CAAMP canonical names.
 *
 * Derived from `getProviderHookProfile('claude-code').mappings` in CAAMP 1.9.1.
 * Covers all 14 supported events. PreModel and PostModel are not supported
 * by Claude Code and are absent from this map.
 *
 * Used as fallback when CAAMP runtime is unavailable, and as the synchronous
 * implementation of `mapProviderEvent()`.
 */
const CLAUDE_CODE_EVENT_MAP = PROVIDER_NATIVE_EVENT_MAPS['claude-code'] ?? {};

/**
 * Hook provider for Claude Code.
 *
 * CLEO registers its Claude Code hooks in the project's per-machine
 * `<project>/.claude/settings.local.json`, never in the user-global
 * `~/.claude/settings.json` (T13227). Supported handler types: command, http,
 * prompt, agent.
 *
 * Event mapping is based on `getProviderHookProfile('claude-code')` from
 * CAAMP 1.9.1. Async accessors (`getSupportedCanonicalEvents`,
 * `getProviderProfile`) call CAAMP directly when available.
 *
 * Since hooks are registered through the config system (managed by the install
 * provider), `registerNativeHooks` and `unregisterNativeHooks` track registration
 * state without performing filesystem operations.
 *
 * @remarks
 * Claude Code is the only provider that supports all 14 of its declared
 * canonical events at runtime. The static event map is maintained as a
 * synchronous fallback; async methods like {@link getSupportedCanonicalEvents}
 * and {@link getProviderProfile} call CAAMP directly when available.
 *
 * @task T164
 * @epic T134
 */
export class ClaudeCodeHookProvider implements AdapterHookProvider {
  /** Whether hooks have been registered for the current session. */
  private registered = false;

  /**
   * Map a Claude Code native event name to a CAAMP canonical hook event name.
   *
   * Looks up the native event name in the map derived from
   * `getProviderHookProfile('claude-code').mappings` (CAAMP 1.9.1).
   * Returns null for unrecognised events (e.g. PreModel, PostModel which
   * Claude Code does not support).
   *
   * @param providerEvent - Claude Code native event (e.g. "UserPromptSubmit", "Stop")
   * @returns CAAMP canonical event name, or null if unmapped
   * @task T164
   */
  mapProviderEvent(providerEvent: string): string | null {
    return CLAUDE_CODE_EVENT_MAP[providerEvent] ?? null;
  }

  /** Project directory this hook provider was registered for. */
  private projectDir: string | null = null;

  /**
   * Register native hooks for a project.
   *
   * Writes CLEO hook entries to the project's per-machine
   * `<project>/.claude/settings.local.json` so that Claude Code's native event
   * system calls cleo CLI commands when events fire in this project. This
   * bridges Claude Code's event loop to CLEO's internal hook dispatch.
   * CLEO never writes the user-global `~/.claude/settings.json` (T13227): a
   * project that is the home directory, or whose settings file resolves into
   * the user-global Claude config, is refused and nothing is written. When
   * git does not ignore `settings.local.json` yet, a marked `info/exclude`
   * block keeps it out of git (the T12983 heavy-command rule).
   *
   * Idempotent: skips writing if the native hooks are already present.
   *
   * Hook entries registered:
   * - `Stop` → `cleo hook stop` (the goal runtime first, then ask-enforce; T13796)
   * - `SessionEnd` → `cleo hook session-end` (`cleo session end`, which triggers
   *   LLM extraction, reflector, consolidation; T13913: never per turn)
   * - `PostToolUse` (Write|Edit) → brain observation for file modifications
   *   and the NEXUS post-check
   *
   * @param projectDir - Project whose Claude Code settings receive the hooks
   * @task T164 @task T555 @task T13227
   */
  async registerNativeHooks(projectDir: string): Promise<void> {
    this.projectDir = projectDir;
    this.registered = true;

    // T12385: locked, atomic, and a malformed file is reported and left
    // untouched — never replaced with an object holding only CLEO's entries.
    const wrote = await this.updateSettings(projectDir, (settings) => {
      const hooks = hookMap(settings);
      // A fresh project gets every native hook; a wired one keeps its PostToolUse as the user left it.
      const fresh = !hasNativeHooks(hooks) && !holdsHook(hooks, isStopDispatchHookObject);
      // T13796: one Stop hook, folding in the separate ask-enforce and old session-end hooks.
      const stopChanged = applyStopDispatch(hooks, 'claude-code', true);
      const endChanged = applySessionEndHook(hooks, true);
      if (fresh) {
        appendHookEntry(hooks, 'PostToolUse', {
          matcher: 'Write|Edit',
          hooks: [
            { type: 'command', command: NATIVE_OBSERVE_HOOK_COMMAND },
            { type: 'command', command: NATIVE_NEXUS_HOOK_COMMAND },
          ],
        });
      }
      // Both fresh installs and upgrades append after the existing file hooks.
      const waitChanged = installQuestionObservers(hooks);
      return fresh || stopChanged || endChanged || waitChanged;
    });
    if (wrote) excludeLocalSettingsFromGit(projectDir);
  }

  /**
   * Unregister native hooks.
   *
   * Removes the hook objects {@link registerNativeHooks} wrote from the
   * project's `settings.local.json`, and nothing else: the heavy-command hook
   * and the user's own hooks stay, and an entry or event is dropped only when
   * left empty. Same locking, atomicity, parse-error and project-scope rules
   * as {@link registerNativeHooks}.
   *
   * @task T164 @task T555 @task T13227
   */
  async unregisterNativeHooks(): Promise<void> {
    const projectDir = this.projectDir;
    this.registered = false;
    this.projectDir = null;
    if (projectDir === null) return;

    let settingsPath: string;
    try {
      settingsPath = projectClaudeSettingsPath(projectDir);
    } catch {
      return; // Never written there, so nothing to remove.
    }
    if (!existsSync(settingsPath)) return;
    await this.updateSettings(projectDir, (settings) => {
      if (settings.hooks === undefined) return false;
      return removeNativeHooks(hookMap(settings));
    });
  }

  /** The last settings.json failure, or `null` when the last update succeeded. */
  private settingsError: string | null = null;

  /**
   * Why the last settings update did not happen, or `null`.
   *
   * @remarks
   * Hook registration stays non-fatal for adapter initialisation, so a
   * refused write (malformed settings file, lock timeout, a user-global
   * target) is surfaced here and on stderr instead of being swallowed
   * (T12385, T13227).
   *
   * @returns The failure message, or `null`
   */
  getSettingsError(): string | null {
    return this.settingsError;
  }

  /**
   * Apply `mutate` to the project's `settings.local.json` via CAAMP's locked,
   * atomic JSON writer.
   *
   * @returns whether the file was written.
   */
  private async updateSettings(
    projectDir: string,
    mutate: (settings: Record<string, unknown>) => boolean,
  ): Promise<boolean> {
    let settingsPath = `${projectDir}/.claude/settings.local.json`;
    try {
      settingsPath = projectClaudeSettingsPath(projectDir);
      const wrote = await updateJsonConfigFile(settingsPath, mutate);
      this.settingsError = null;
      return wrote;
    } catch (err) {
      this.settingsError = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[cleo:claude-code] hooks not written to ${settingsPath}: ${this.settingsError}\n`,
      );
      return false;
    }
  }

  /**
   * Check whether hooks have been registered via `registerNativeHooks`.
   */
  isRegistered(): boolean {
    return this.registered;
  }

  /**
   * Get the project directory this hook provider was registered for.
   *
   * Returns null if hooks have not been registered yet.
   */
  getProjectDir(): string | null {
    return this.projectDir;
  }

  /**
   * Get the native→canonical event mapping for introspection and debugging.
   *
   * Returns the map derived from `getProviderHookProfile('claude-code').mappings`
   * (CAAMP 1.9.1). Use `getSupportedCanonicalEvents()` to enumerate canonical
   * names via live CAAMP APIs.
   *
   * @returns Immutable record of native event name → canonical event name
   */
  getEventMap(): Readonly<Record<string, string>> {
    return { ...CLAUDE_CODE_EVENT_MAP };
  }

  /**
   * Enumerate supported canonical events via CAAMP's `getSupportedEvents()`.
   *
   * Calls `getSupportedEvents('claude-code')` from the CAAMP normalizer to
   * get the authoritative list. Claude Code supports 14 of 16 canonical events
   * (PreModel and PostModel are not supported). Falls back to the values of
   * the static event map when CAAMP is unavailable at runtime.
   *
   * @returns Array of CAAMP canonical event names supported by Claude Code
   * @task T164
   */
  async getSupportedCanonicalEvents(): Promise<string[]> {
    try {
      const { getSupportedEvents } = await import('@cleocode/caamp');
      return getSupportedEvents(PROVIDER_ID) as string[];
    } catch {
      return [...new Set(Object.values(CLAUDE_CODE_EVENT_MAP))];
    }
  }

  /**
   * Retrieve the full provider hook profile from CAAMP.
   *
   * Calls `getProviderHookProfile('claude-code')` from the CAAMP normalizer to
   * get the complete profile: hook system type (`config`), config path
   * (`~/.claude/settings.json`), handler types, and all event mappings.
   * Returns null when CAAMP is unavailable at runtime.
   *
   * @returns Provider hook profile or null if CAAMP is unavailable
   * @task T164
   */
  async getProviderProfile(): Promise<unknown | null> {
    try {
      const { getProviderHookProfile } = await import('@cleocode/caamp');
      return getProviderHookProfile(PROVIDER_ID) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Translate a CAAMP canonical event to its Claude Code native name via CAAMP.
   *
   * Calls `toNative(canonical, 'claude-code')` from the CAAMP normalizer.
   * Returns null for unsupported events (PreModel, PostModel) or when
   * CAAMP is unavailable.
   *
   * @param canonical - CAAMP canonical event name (e.g. "PromptSubmit")
   * @returns Claude Code native event name or null
   * @task T164
   */
  async toNativeEvent(canonical: string): Promise<string | null> {
    try {
      const { toNative } = await import('@cleocode/caamp');
      return toNative(canonical as Parameters<typeof toNative>[0], PROVIDER_ID);
    } catch {
      // Invert the static map as fallback
      const entry = Object.entries(CLAUDE_CODE_EVENT_MAP).find(([, v]) => v === canonical);
      return entry?.[0] ?? null;
    }
  }

  /**
   * Extract a plain-text transcript from Claude Code session JSONL files.
   *
   * Claude Code stores session data under `~/.claude/projects/<project-slug>/`:
   *   - Root-level session JSONLs: `<sessionId>.jsonl` (primary transcript)
   *   - UUID subdirectories contain `subagents/agent-*.jsonl` (subagent turns)
   *
   * Reads the most-recent root-level JSONL plus all subagent JSONLs and
   * extracts user/assistant turn text into a flat string for brain
   * observation extraction.
   *
   * Returns null when no session data is found or on any read error.
   *
   * @param sessionId - CLEO session ID (available for future subagent filtering)
   * @param _projectDir - Project directory (unused; Claude Code uses global paths)
   * @task T729 @task T144 @epic T134
   */
  async getTranscript(sessionId: string, _projectDir: string): Promise<string | null> {
    try {
      const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? '/root';
      const projectsDir = join(homeDir, '.claude', 'projects');

      // Collect root-level session JSONLs (siblings to UUID subdirs).
      // Claude Code layout: ~/.claude/projects/<project>/<sessionId>.jsonl
      // UUID subdirs contain only subagents/ and tool-results/, not JSONLs.
      let rootFiles: Array<{ path: string }> = [];
      const subagentFiles: Array<{ path: string }> = [];

      try {
        const projectDirs = await readdir(projectsDir, { withFileTypes: true });
        for (const projectEntry of projectDirs) {
          if (!projectEntry.isDirectory()) continue;
          const projectDir = join(projectsDir, projectEntry.name);

          try {
            const projectContents = await readdir(projectDir, { withFileTypes: true });
            for (const entry of projectContents) {
              // Root-level JSONL: direct child file ending in .jsonl
              if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                rootFiles.push({ path: join(projectDir, entry.name) });
                continue;
              }

              // UUID subdir: check for subagent JSONLs
              if (entry.isDirectory()) {
                const subagentsDir = join(projectDir, entry.name, 'subagents');
                try {
                  const subagentEntries = await readdir(subagentsDir);
                  for (const sa of subagentEntries) {
                    if (sa.startsWith('agent-') && sa.endsWith('.jsonl')) {
                      subagentFiles.push({ path: join(subagentsDir, sa) });
                    }
                  }
                } catch {
                  // No subagents dir in this subdir — skip
                }
              }
            }
          } catch {
            // Skip unreadable project directories
          }
        }
      } catch {
        return null;
      }

      if (rootFiles.length === 0 && subagentFiles.length === 0) return null;

      // Sort root files by path descending (timestamps in filenames sort naturally)
      rootFiles = rootFiles.sort((a, b) => b.path.localeCompare(a.path));

      // Collect all JSONL paths: most-recent root file first, then subagent files
      const allPaths = [
        ...(rootFiles[0] ? [rootFiles[0].path] : []),
        ...subagentFiles.map((f) => f.path),
      ];

      // Suppress unused variable warning — sessionId available for future filtering
      void sessionId;

      const turns: string[] = [];
      for (const filePath of allPaths) {
        try {
          const raw = await readFile(filePath, 'utf-8');
          const lines = raw.split('\n').filter((l) => l.trim());
          for (const line of lines) {
            try {
              const entry = JSON.parse(line) as Record<string, unknown>;
              const role = entry.role as string | undefined;
              const content = entry.content;
              if (role === 'assistant' && typeof content === 'string') {
                turns.push(`assistant: ${content}`);
              } else if (role === 'user' && typeof content === 'string') {
                turns.push(`user: ${content}`);
              }
            } catch {
              // Skip malformed lines
            }
          }
        } catch {
          // Skip unreadable files
        }
      }

      return turns.length > 0 ? turns.join('\n') : null;
    } catch {
      return null;
    }
  }
}
