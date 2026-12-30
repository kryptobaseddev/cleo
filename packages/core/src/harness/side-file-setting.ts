/**
 * The one switch for side files (T16578): `sideFiles.mode` in the project or
 * global config, and `CLEO_SIDE_FILES` on top of it.
 *
 * Turning it off is never silent. A change of the setting is recorded here with
 * who and when; a session that runs with it off says so in its own count
 * (`side-file-capture.ts`), which also covers a config edited by hand.
 *
 * @task T16578
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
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

/** The mode in effect and what set it. */
export interface SideFileSwitch {
  readonly mode: SideFileMode;
  readonly by: 'CLEO_SIDE_FILES' | typeof SIDE_FILE_SETTING | 'default';
}

function modeOf(value: unknown): SideFileMode | undefined {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return SIDE_FILE_MODES.find((mode) => mode === name);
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
  const own = modeOf(env.CLEO_SIDE_FILES);
  if (own !== undefined) return { mode: own, by: 'CLEO_SIDE_FILES' };
  try {
    const { getConfigValue } = await import('../config/registry.js');
    const set = modeOf(
      await getConfigValue(SIDE_FILE_SETTING, {
        projectRoot: project ?? getCleoHome(),
        ...(project === null && { scope: 'global' }),
      }),
    );
    if (set !== undefined) return { mode: set, by: SIDE_FILE_SETTING };
  } catch {
    // An unreadable config never decides for less protection.
  }
  return { mode: DEFAULT_SIDE_FILE_MODE, by: 'default' };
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
  change: { readonly scope: 'project' | 'global'; readonly from: unknown; readonly to: unknown },
  env: Env = process.env,
): void {
  const file = join(cleoDir, SIDE_FILE_SETTING_AUDIT);
  mkdirSync(dirname(file), { recursive: true });
  const line = {
    at: new Date().toISOString(),
    who: whoSwitches(env),
    scope: change.scope,
    from: change.from ?? null,
    to: change.to ?? null,
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}
