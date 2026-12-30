/**
 * The settings for side files (T16578): `sideFiles.mode` in the project or
 * global config with `CLEO_SIDE_FILES` on top of it, and `sideFiles.exclude`.
 *
 * Turning it off is never silent. A change of the setting is recorded here with
 * who and when; a session that runs with it off says so in its own count
 * (`side-file-capture.ts`), which also covers a config edited by hand.
 *
 * @task T16578
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { SideFileMode } from '@cleocode/contracts';
import { getCleoHome } from '@cleocode/paths';

type Env = Readonly<Record<string, string | undefined>>;

/** The config key. */
export const SIDE_FILE_SETTING = 'sideFiles.mode';

/** Clear files are refused from the start. */
export const DEFAULT_SIDE_FILE_MODE: SideFileMode = 'enforce';

/** The modes, as the config accepts them. */
export const SIDE_FILE_MODES: readonly SideFileMode[] = ['enforce', 'observe', 'off'];

/** Where changes of the setting are recorded, below the project or the CLEO home. */
export const SIDE_FILE_SETTING_AUDIT = 'audit/side-files.jsonl';

/** The folders in which nothing is stored or refused (T16690). */
export const SIDE_FILE_EXCLUDE = 'sideFiles.exclude';

/** The mode in effect, what set it, and the excluded folders, absolute. */
export interface SideFileSwitch {
  /** `null` when a list could not be read: then nobody knows what is private, and nothing is stored. */
  readonly exclude: readonly string[] | null;
  readonly mode: SideFileMode;
  readonly by: 'CLEO_SIDE_FILES' | typeof SIDE_FILE_SETTING | 'default';
}

function modeOf(value: unknown): SideFileMode | undefined {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return SIDE_FILE_MODES.find((mode) => mode === name);
}

/** Whether a value can be a list of folders. */
export function isFolderList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((folder) => typeof folder === 'string' && folder.trim())
  );
}

/**
 * The excluded folders of the global and the project config together. A
 * relative one lies below the project, `~` is the home folder.
 */
async function excludedFolders(env: Env, project: string | null): Promise<string[] | null> {
  const { getConfigValue } = await import('../config/registry.js');
  const base = project ?? getCleoHome();
  const folders: string[] = [];
  for (const scope of project === null ? (['global'] as const) : (['global', 'project'] as const)) {
    const list = await getConfigValue(SIDE_FILE_EXCLUDE, { projectRoot: base, scope });
    if (list === undefined) continue;
    if (!isFolderList(list)) return null;
    folders.push(...list);
  }
  return folders.map((folder) => {
    const path = folder.trim();
    return resolve(base, env.HOME && /^~(?=\/|$)/.test(path) ? env.HOME + path.slice(1) : path);
  });
}

/**
 * The mode for one project: the environment variable, else the project's
 * setting, else the global one, else {@link DEFAULT_SIDE_FILE_MODE}. An unknown
 * value and an unreadable config are ignored.
 *
 * @param env - environment of the hook.
 * @param project - project root; without one only the global config counts.
 */
export async function resolveSideFileMode(
  env: Env,
  project: string | null,
): Promise<SideFileSwitch> {
  const exclude = await excludedFolders(env, project).catch(() => null);
  const own = modeOf(env.CLEO_SIDE_FILES);
  if (own !== undefined) return { mode: own, by: 'CLEO_SIDE_FILES', exclude };
  try {
    const { getConfigValue } = await import('../config/registry.js');
    const set = modeOf(
      await getConfigValue(SIDE_FILE_SETTING, {
        projectRoot: project ?? getCleoHome(),
        ...(project === null && { scope: 'global' }),
      }),
    );
    if (set !== undefined) return { mode: set, by: SIDE_FILE_SETTING, exclude };
  } catch {
    // An unreadable config never decides for less protection.
  }
  return { mode: DEFAULT_SIDE_FILE_MODE, by: 'default', exclude };
}

/** The agent, else its session, else the person at the machine. */
export function whoSwitches(env: Env): string {
  const agent = env.CLEO_AGENT_ID?.trim() || env.CLEO_SESSION_ID || env.CLAUDE_CODE_SESSION_ID;
  if (agent) return agent;
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

/**
 * Record a change of the setting. It throws when it cannot, so the caller must
 * record before it writes the config: a switch nobody can see is not made.
 *
 * @param cleoDir - the project's `.cleo` folder, or the CLEO home for the global config.
 * @param change - the values before and after, as they stand in the config.
 * @param env - environment, for who.
 */
export function recordSideFileSwitch(
  cleoDir: string,
  change: {
    readonly scope: 'project' | 'global';
    /** What was changed, when it is not the mode. */
    readonly key?: string;
    readonly from: unknown;
    readonly to: unknown;
  },
  env: Env = process.env,
): void {
  const file = join(cleoDir, SIDE_FILE_SETTING_AUDIT);
  mkdirSync(dirname(file), { recursive: true });
  const line = {
    at: new Date().toISOString(),
    who: whoSwitches(env),
    scope: change.scope,
    ...(change.key !== undefined && { key: change.key }),
    from: change.from ?? null,
    to: change.to ?? null,
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}
