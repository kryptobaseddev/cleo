/**
 * The one folder the sentient state of a project belongs to.
 *
 * @module sentient/project-root
 * @task T16849
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { tryResolveCleoDir } from '../paths.js';

/**
 * Find the project of a folder: the folder itself, one above it, or the main checkout of a linked
 * worktree. Taking the folder as it is once let `workers off` in a subfolder answer "off" while
 * the runner went on.
 *
 * @param folder - Any folder of the project.
 * @returns Absolute path of the folder that holds the project's `.cleo/`.
 * @throws CleoError that names the folder when no project is there.
 */
export function resolveSentientRoot(folder: string): string {
  const asked = resolve(folder);
  const cleoDir = existsSync(asked) ? tryResolveCleoDir(asked) : null;
  if (!cleoDir || !existsSync(cleoDir)) {
    // @sync-invariant none:input-shape a folder outside every project is refused before any write
    throw new CleoError(ExitCode.NOT_FOUND, `${asked} belongs to no CLEO project.`, {
      fix: 'Run it inside the project, or name its folder with --project.',
    });
  }
  return dirname(cleoDir);
}
