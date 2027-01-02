import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { isWithin } from '../nexus/stored-roots.js';

/** CLEO Goal ids: a kebab-case slug that equals the goal directory name. */
export const GOAL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const DEFAULT_GOALS = '.cleo/goals';
const LEGACY_GOALS = '.opencode/goals';
const LEGACY_ARCHIVE = '.opencode/goals-archive';

/** The project's own goal and archive folders, when `.cleo/goal-store.json` pins them. */
async function pinnedStore(root: string): Promise<{ goalsDir?: string; archiveDir?: string }> {
  const config = join(root, '.cleo', 'goal-store.json');
  if (!existsSync(config)) return {};
  const { z } = await import('zod');
  const dir = z
    .string()
    .trim()
    .min(1)
    // `custom/goals/` is the folder `custom/goals`; `/` stays, and is refused below.
    .transform((path) => path.replace(/(?<=.)[\\/]+$/, ''))
    .optional();
  const pinned = z
    .strictObject({ goalsDir: dir, archiveDir: dir })
    .parse(JSON.parse(readDraftFile(root, config)));
  for (const [key, path] of Object.entries(pinned)) {
    if (!path) continue;
    const parts = normalize(path).split(sep).filter(Boolean);
    if (
      isAbsolute(path) ||
      path.split(/[\\/]/).includes('..') ||
      parts.some((p) => ['.', '.git', 'node_modules'].includes(p)) ||
      (parts.length === 1 && ['.cleo', '.opencode'].includes(parts[0] ?? ''))
    ) {
      // @sync-invariant none:input-shape a goal store must stay inside its project
      throw new Error(`Invalid ${key} in .cleo/goal-store.json`);
    }
  }
  const goals = join(root, pinned.goalsDir ?? DEFAULT_GOALS);
  const archive = pinned.archiveDir
    ? join(root, pinned.archiveDir)
    : join(dirname(goals), 'goals-archive');
  if (isWithin(goals, archive) || isWithin(archive, goals))
    // @sync-invariant none:input-shape refuse ambiguous project settings before using either store
    throw new Error('The goal store and archive cannot overlap');
  for (const path of [goals, archive]) {
    let ancestor = path;
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
    if (!isWithin(realpathSync(root), realpathSync(ancestor)) || !statSync(ancestor).isDirectory())
      // @sync-invariant none:local-only a device's directory or linked ancestor is not usable
      throw new Error('Expected a goal directory inside this project');
    for (const legacy of [join(root, LEGACY_GOALS), join(root, LEGACY_ARCHIVE)]) {
      if (path !== legacy && (isWithin(path, legacy) || isWithin(legacy, path)))
        // @sync-invariant none:input-shape a nested pin would mix old and current goal records
        throw new Error('Configured goal folders cannot overlap legacy storage');
    }
  }
  return pinned;
}

/** Goal lookup order for launch and status. A pinned store replaces the default. */
export async function draftDirectories(root: string): Promise<[string, string]> {
  const { goalsDir } = await pinnedStore(root);
  return [join(root, goalsDir ?? DEFAULT_GOALS), join(root, LEGACY_GOALS)];
}

/** Where the runtime moves finished goals: beside each store, unless pinned. */
export async function archiveDirectories(root: string): Promise<[string, string]> {
  const { goalsDir, archiveDir } = await pinnedStore(root);
  return [
    join(root, archiveDir ?? join(dirname(goalsDir ?? DEFAULT_GOALS), 'goals-archive')),
    join(root, LEGACY_ARCHIVE),
  ];
}

/** Read only a regular file within this project, including after following symlinks. */
export function readDraftBytes(root: string, path: string): Buffer {
  if (!isWithin(realpathSync(root), realpathSync(path)) || !statSync(path).isFile()) {
    // @sync-invariant none:input-shape refuse non-files and escapes before reading
    throw new Error('Expected a regular goal file inside this project');
  }
  return readFileSync(path);
}

/** Read project-local text with the same checks as the contract lock. */
export function readDraftFile(root: string, path: string): string {
  return readDraftBytes(root, path).toString('utf8');
}

/** Whether a folder holds a goal: an existing run owns its slug even without its contract. */
const holdsGoal = (dir: string): boolean =>
  existsSync(join(dir, 'goal.yaml')) || existsSync(join(dir, 'run.json'));

/** Match CLEO Goal Store.locate: the first store that holds the slug owns it. */
export function draftPath(stores: [string, string], slug: string): string {
  const store = stores.find((dir) => holdsGoal(join(dir, slug)));
  return join(store ?? stores[0], slug, 'goal.yaml');
}

/**
 * The goal of the same id in the other store, when `path` lies in a goal store (T16734). A
 * contract beside it would hide it or be hidden by it, and its run could be started twice.
 *
 * @param stores - From {@link draftDirectories}.
 * @param path - The `<store>/<id>/goal.yaml` to be written.
 * @returns The folder of the other goal, or `undefined`.
 */
export function goalInOtherStore(stores: [string, string], path: string): string | undefined {
  // A link or, on a disk that ignores case, another spelling leads to the same store, also while the
  // store does not exist yet. Case never counts: where it does matter, this only refuses more.
  const real = (dir: string): string => {
    let parent = dir;
    while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
    return join(realpathSync.native(parent), relative(parent, dir)).toLowerCase();
  };
  const folder = dirname(path);
  const store = real(dirname(folder));
  if (!stores.some((dir) => real(dir) === store)) return undefined;
  return stores
    .filter((dir) => real(dir) !== store)
    .map((dir) => join(dir, basename(folder)))
    .find(holdsGoal);
}

/** The text of a slug's contract. */
export async function readDraft(root: string, slug: string): Promise<string> {
  return readDraftFile(root, draftPath(await draftDirectories(root), slug));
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
  const stores = await draftDirectories(root);
  const path = realpathSync(draftPath(stores, slug));
  return stores.some((dir) => existsSync(dir) && isWithin(realpathSync(dir), path));
}
