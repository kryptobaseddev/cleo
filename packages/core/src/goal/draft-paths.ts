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

/** The active contract wins when the legacy store has the same slug. */
export async function readDraft(root: string, slug: string): Promise<string> {
  const [current, legacy] = await draftDirectories(root);
  const active = join(current, slug, 'goal.yaml');
  return readDraftFile(root, existsSync(active) ? active : join(legacy, slug, 'goal.yaml'));
}
