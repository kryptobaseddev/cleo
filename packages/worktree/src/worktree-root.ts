/**
 * Create a project's worktree root under ~/Worktrees.noindex/<project>/ and
 * keep Spotlight and Time Machine out of it (T14803, 2026-12-10, supersedes
 * the D009 root). Evidence: MAC-INDEXING-FIX.md — the old root
 * '<cleoHome>/worktrees' was indexed (>=669 package.json hits) despite a
 * .metadata_never_index marker, while the Mac mini sat at load 286-420.
 *
 * The folder name ending in '.noindex' is what Spotlight reliably honours;
 * the marker file and the Time Machine exclusion are belt and braces. Both
 * fail open: a missing tmutil or a refusal never blocks a worktree.
 *
 * @task T14803
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeProjectHash,
  getNoindexWorktreesBase,
  resolveNoindexWorktreeRoot,
  WORKTREE_ROOT_MARKER,
  type WorktreeRootMarker,
} from '@cleocode/paths';

/** Spotlight's per-folder opt-out marker. */
export const SPOTLIGHT_MARKER = '.metadata_never_index';

/** What {@link excludeFromIndexing} managed to do. */
export interface IndexingExclusion {
  /** The folder. */
  path: string;
  /** Whether the Spotlight marker is present. */
  spotlightMarker: boolean;
  /** Time Machine: excluded, failed (with why), or skipped (not macOS, or a throwaway folder). */
  timeMachine: 'excluded' | 'skipped' | string;
}

/** Seams for tests. */
export interface ExclusionDeps {
  /** Platform (process.platform). */
  platform: NodeJS.Platform;
  /** Run tmutil with args; returns the exit code (null when it could not run). */
  tmutil(args: string[]): number | null;
  /** Whether the folder is a throwaway one that needs no Time Machine exclusion. */
  throwaway?(path: string): boolean;
}

/** The temp folders of macOS, with and without their `/private` prefix. */
const MACOS_TEMP = /^(\/private)?\/(tmp|var\/tmp|var\/folders)\//;

/**
 * Whether a folder lies in a macOS temp folder. On a CI runner tmutil never
 * answers, so each worktree a test creates waited twice for its timeout (T16445).
 *
 * @param path - Absolute folder path.
 * @returns True below `/tmp`, `/var/tmp` or `/var/folders`.
 * @task T16445
 */
export function isMacosTempFolder(path: string): boolean {
  return MACOS_TEMP.test(path);
}

const defaultDeps: ExclusionDeps = {
  platform: process.platform,
  tmutil: (args) => {
    const out = spawnSync('tmutil', args, { timeout: 10_000, stdio: 'ignore' });
    return out.error ? null : out.status;
  },
  throwaway: isMacosTempFolder,
};

/**
 * Keep Spotlight and Time Machine out of a folder. Fail-open: never throws.
 *
 * @param path - Folder that exists.
 * @param deps - Seams.
 * @returns What was done.
 * @task T14803
 */
export function excludeFromIndexing(
  path: string,
  deps: ExclusionDeps = defaultDeps,
): IndexingExclusion {
  let spotlightMarker = false;
  try {
    const marker = join(path, SPOTLIGHT_MARKER);
    if (!existsSync(marker)) writeFileSync(marker, '');
    spotlightMarker = true;
  } catch {
    spotlightMarker = false;
  }
  let timeMachine = 'skipped';
  if (deps.platform === 'darwin' && !deps.throwaway?.(path)) {
    try {
      // Sticky user exclusion (no sudo): follows the folder if it moves.
      const code = deps.tmutil(['addexclusion', path]);
      timeMachine = code === 0 ? 'excluded' : 'tmutil addexclusion failed (' + String(code) + ')';
    } catch (err) {
      timeMachine =
        'tmutil addexclusion failed (' + (err instanceof Error ? err.message : String(err)) + ')';
    }
  }
  return { path, spotlightMarker, timeMachine };
}

/**
 * Create (once) the project's ~/Worktrees.noindex/<project>/ root, register it
 * with a .cleo-project.json marker, and exclude the base and the root from
 * Spotlight and Time Machine. Idempotent; moves nothing.
 *
 * @param projectRoot - Project root.
 * @param deps - Seams.
 * @returns The root and what the exclusion did (only on first creation).
 * @task T14803
 */
export function ensureProjectWorktreeRoot(
  projectRoot: string,
  deps: ExclusionDeps = defaultDeps,
): { root: string; created: boolean; exclusions: IndexingExclusion[] } {
  const root = resolveNoindexWorktreeRoot(projectRoot);
  const markerPath = join(root, WORKTREE_ROOT_MARKER);
  if (existsSync(markerPath)) return { root, created: false, exclusions: [] };
  const base = getNoindexWorktreesBase();
  const baseIsNew = !existsSync(base);
  mkdirSync(root, { recursive: true });
  const marker: WorktreeRootMarker = {
    projectHash: computeProjectHash(projectRoot),
    projectRoot,
  };
  writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n');
  const exclusions: IndexingExclusion[] = [];
  if (baseIsNew || !existsSync(join(base, SPOTLIGHT_MARKER)))
    exclusions.push(excludeFromIndexing(base, deps));
  exclusions.push(excludeFromIndexing(root, deps));
  return { root, created: true, exclusions };
}
