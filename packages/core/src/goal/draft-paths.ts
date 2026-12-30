import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isWithin } from '../nexus/stored-roots.js';

/** CLEO Goal ids: a kebab-case slug that equals the goal directory name. */
export const GOAL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The project's own goal and archive folders, when `.cleo/goal-store.json` pins them. */
async function pinnedStore(root: string): Promise<{ goalsDir?: string; archiveDir?: string }> {
  const config = join(root, '.cleo', 'goal-store.json');
  if (!existsSync(config)) return {};
  const { z } = await import('zod');
  const dir = z.string().trim().min(1).optional();
  const pinned = z
    .object({ goalsDir: dir, archiveDir: dir })
    .parse(JSON.parse(readDraftFile(root, config)));
  for (const [key, path] of Object.entries(pinned)) {
    if (path && (isAbsolute(path) || path.split(/[\\/]/).includes('..'))) {
      // @sync-invariant none:input-shape a goal store must stay inside its project
      throw new Error(`Invalid ${key} in .cleo/goal-store.json`);
    }
  }
  return pinned;
}

/** Goal lookup order for launch and status. A pinned store replaces the default. */
export async function draftDirectories(root: string): Promise<[string, string]> {
  const { goalsDir } = await pinnedStore(root);
  return [join(root, goalsDir ?? '.cleo/goals'), join(root, '.opencode/goals')];
}

/** Where the runtime moves finished goals: beside each store, unless pinned. */
export async function archiveDirectories(root: string): Promise<[string, string]> {
  const { goalsDir, archiveDir } = await pinnedStore(root);
  return [
    join(root, archiveDir ?? join(dirname(goalsDir ?? '.cleo/goals'), 'goals-archive')),
    join(root, '.opencode/goals-archive'),
  ];
}

/** Read only a regular file within this project, including after following symlinks. */
export function readDraftFile(root: string, path: string): string {
  if (!isWithin(realpathSync(root), realpathSync(path)) || !statSync(path).isFile()) {
    // @sync-invariant none:input-shape refuse non-files and escapes before reading
    throw new Error('Expected a regular goal file inside this project');
  }
  return readFileSync(path, 'utf8');
}

/** Where a slug's contract is: the active one wins when the legacy store has the same slug. */
async function draftPath(root: string, slug: string): Promise<string> {
  const [current, legacy] = await draftDirectories(root);
  const active = join(current, slug, 'goal.yaml');
  return existsSync(active) ? active : join(legacy, slug, 'goal.yaml');
}

/** The text of a slug's contract. */
export async function readDraft(root: string, slug: string): Promise<string> {
  return readDraftFile(root, await draftPath(root, slug));
}

/**
 * Whether a slug's contract is a file of a goal store, not a link to a file
 * elsewhere in the project: a host shows no other file (T16332).
 *
 * @param root - Project root.
 * @param slug - A drafted goal's slug.
 * @returns `false` when a link leads out of the stores.
 */
export async function isStoredDraft(root: string, slug: string): Promise<boolean> {
  const path = realpathSync(await draftPath(root, slug));
  return (await draftDirectories(root)).some(
    (dir) => existsSync(dir) && isWithin(realpathSync(dir), path),
  );
}
