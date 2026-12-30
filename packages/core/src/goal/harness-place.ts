/**
 * Which project a session of a harness belongs to (T16652). A module of its own, so that
 * the reader of one harness does not load that of another.
 *
 * @module @cleocode/core/goal/harness-place
 * @task T16664
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isWithin } from '../nexus/stored-roots.js';
import { resolveStoreOwnerRoot } from '../project-scope.js';

/** The `origin` of the project's repository, from its git settings. */
function originOf(home: string): string | null {
  const config = join(home, '.git', 'config');
  if (!existsSync(config)) return null;
  const section = /^\[remote "origin"\]\n((?:(?!\[).*\n?)*)/m.exec(readFileSync(config, 'utf8'));
  return /^\s*url\s*=\s*(.*\S)\s*$/m.exec(section?.[1] ?? '')?.[1] ?? null;
}

/**
 * Whether a session of a harness works in the project, also from one of its worktrees. A
 * folder that is gone, as a removed worktree is, is known by the `origin` its harness noted.
 *
 * @param root - Real path of the project root.
 * @param session - The folder it works in, and the `origin` when the harness notes one.
 * @returns `null` when the folder does not say: nothing there belongs to CLEO, or it is gone
 *   and has another or no `origin`. Such a goal is left out, and looked at again each time.
 */
export function placeOf(
  root: string,
  { cwd, origin }: { readonly cwd: string; readonly origin: string | null },
): boolean | null {
  const home = realpathSync(resolveStoreOwnerRoot(root));
  if (!existsSync(cwd))
    return isWithin(home, cwd) || (origin !== null && origin === originOf(home)) ? true : null;
  const user = homedir();
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    // The `.cleo` of the user's own folder is no project.
    if (dir === user) return null;
    if (['.cleo', '.git'].some((name) => existsSync(join(dir, name)))) {
      try {
        // A linked worktree need not have a `.cleo` of its own.
        const owner = realpathSync(resolveStoreOwnerRoot(dir));
        if (owner === home) return true;
        if (existsSync(join(owner, '.cleo'))) return false;
      } catch {
        return null;
      }
    }
    if (dir === dirname(dir)) return null;
  }
}
