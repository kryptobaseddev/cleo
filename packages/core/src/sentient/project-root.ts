/**
 * The one folder the sentient state of a project belongs to.
 *
 * @module sentient/project-root
 * @task T16849
 */

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { tryResolveCleoDir } from '../paths.js';
import { getProjectRoot, projectRootAbove } from '../project-scope.js';

/** Whether two paths are one folder; a link in between does not matter. */
function sameFolder(a: string, b: string): boolean {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
  return real(a) === real(b);
}

/**
 * Find the project of a folder as the rest of CLEO does: its main checkout, past a linked worktree
 * and past a `.cleo/` that is no project. Taking the folder as it is once let `workers off` in a
 * subfolder answer "off" while the runner went on.
 *
 * @param folder - Any folder of the project. Without it, the project the other commands use here.
 * @returns Absolute path of the folder that holds the project's `.cleo/`.
 * @throws CleoError that names the folder, when no project is there or when `CLEO_DIR`,
 *   `CLEO_ROOT` or `CLEO_PROJECT_ROOT` name another one: which of the two is meant is not guessed.
 */
export function resolveSentientRoot(folder?: string): string {
  const asked = resolve(folder ?? getProjectRoot());
  let root: string;
  try {
    // @sync-invariant none:input-shape a folder that does not exist is refused before any write
    if (!existsSync(asked)) throw new Error('it does not exist');
    root = projectRootAbove(asked);
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    // @sync-invariant none:input-shape a folder outside every project is refused before any write
    throw new CleoError(ExitCode.NOT_FOUND, `${asked} belongs to no CLEO project: ${why}`, {
      fix: 'Run it inside the project, or name its folder with --project.',
      cause,
    });
  }
  const pinned = getProjectRoot(root);
  const store = tryResolveCleoDir(root) ?? join(root, '.cleo');
  const other = [pinned === root ? root : projectRootAbove(pinned), store].find(
    (path, i) => !sameFolder(path, i === 0 ? root : join(root, '.cleo')),
  );
  if (other) {
    // @sync-invariant none:input-shape two different projects are refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Two projects are named: ${root}, and ${other} by CLEO_DIR, CLEO_ROOT or CLEO_PROJECT_ROOT.`,
      { fix: 'Unset these variables, or leave out --project.' },
    );
  }
  return root;
}
