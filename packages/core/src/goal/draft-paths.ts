import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isWithin } from '../nexus/stored-roots.js';

/** Goal lookup order for launch and status. A pinned store replaces the default. */
export async function draftDirectories(root: string): Promise<[string, string]> {
  const config = join(root, '.cleo', 'goal-store.json');
  let goals: string | undefined;
  if (existsSync(config)) {
    const { z } = await import('zod');
    goals = z
      .object({ goalsDir: z.string().trim().min(1).optional() })
      .parse(JSON.parse(readDraftFile(root, config))).goalsDir;
  }
  if (goals && (isAbsolute(goals) || goals.split(/[\\/]/).includes('..'))) {
    // @sync-invariant none:input-shape a goal store must stay inside its project
    throw new Error('Invalid goalsDir in .cleo/goal-store.json');
  }
  return [join(root, goals ?? '.cleo/goals'), join(root, '.opencode/goals')];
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
