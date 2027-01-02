/**
 * Inventory the six historical cleanup targets without opening a database,
 * moving a sidecar or inferring that a backup is redundant from its name.
 * Reconciliation and archival are separate operations (T16888).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getCleoHome } from '../paths.js';

const LEGACY_FILES: readonly string[] = [
  'workspace.db',
  'workspace.db.bak-pre-rename',
  'workspace.db-shm',
  'workspace.db-shm-wal',
  'nexus-pre-cleo.db.bak',
] as const;

/** Report the global basenames present and retain the old removal fields for readers. */
export interface LegacyCleanupResult {
  files: string[];
  removed: string[];
  errors: Array<{ file: string; error: string }>;
}

/** The project path is always reported, even if it is absent. */
export interface StrayNexusCleanupResult {
  path: string;
  found: boolean;
  removed: boolean;
}

/** List legacy names in the global home without touching their contents. */
export function scanLegacyGlobalFiles(home = getCleoHome()): LegacyCleanupResult {
  return {
    files: LEGACY_FILES.filter((name) => existsSync(join(home, name))),
    removed: [],
    errors: [],
  };
}

/** Check for a project-local nexus.db without opening or deleting it. */
export function scanStrayProjectNexus(projectRoot: string): StrayNexusCleanupResult {
  const path = join(projectRoot, '.cleo', 'nexus.db');
  return { path, found: existsSync(path), removed: false };
}

/** @deprecated Use scanLegacyGlobalFiles. Cleanup no longer removes files. */
export const detectAndRemoveLegacyGlobalFiles = scanLegacyGlobalFiles;
/** @deprecated Use scanStrayProjectNexus. Cleanup no longer removes files. */
export const detectAndRemoveStrayProjectNexus = scanStrayProjectNexus;
