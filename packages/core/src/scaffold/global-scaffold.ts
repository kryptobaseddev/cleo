/**
 * Global (~/.cleo) home scaffolding: directory structure, stale-entry
 * cleanup, CleoOS hub template seeding, and the top-level
 * ensureGlobalScaffold orchestrator.
 */

import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ScaffoldResult } from '@cleocode/contracts/scaffold-diagnostics';
import { canonicalizePath, getGlobalConfigPath } from '@cleocode/paths';
import {
  ensureGlobalConfigMigrated,
  GLOBAL_CONFIG_FILE_MODE,
} from '../llm/global-config-migration.js';
import { pushWarning } from '../output.js';
import {
  getCleoCantWorkflowsDir,
  getCleoGlobalCantAgentsDir,
  getCleoGlobalRecipesDir,
  getCleoHome,
  getCleoPiExtensionsDir,
} from '../paths.js';
import { getPackageRoot } from './ensure-config.js';
import { ensureGlobalTemplates } from './ensure-templates.js';

/**
 * Required subdirectories under the global ~/.cleo/ home.
 */
export const REQUIRED_GLOBAL_SUBDIRS = [
  'logs',
  'templates',
  'global-recipes',
  'pi-extensions',
  'cant-workflows',
  'agents',
] as const;

/**
 * Subdirectory inside `<cleoHome>` where legacy entries are archived instead
 * of deleted (T15309).
 */
export const LEGACY_ARCHIVE_SUBDIR = '.archive';

/**
 * Legacy entries that must NOT live at the global `~/.cleo/` root because they
 * belong to project-tier `.cleo/` directories or retired CLEO subsystems.
 *
 * Every entry here MUST have zero live global-home writers (verified by tests).
 * Live global write targets (`backups`, `VERSION`, `schemas`) are NEVER listed
 * here, and any legacy entry found on disk is moved into
 * `<cleoHome>/.archive/legacy-<iso>/` with a `receipt.json` rather than deleted.
 */
export const STALE_GLOBAL_ENTRIES = [
  'adrs',
  'rcasd',
  'agent-outputs',
  'sandbox',
  'tasks.db',
  'tasks.db-shm',
  'tasks.db-wal',
  'brain-worker.pid',
  'bin',
  '.install-state',
  'templates/templates',
] as const;

/**
 * One legacy entry moved out of a global CLEO home into an archive directory.
 *
 * @task T15309
 */
export interface LegacyArchivedEntry {
  /** Legacy entry name from {@link STALE_GLOBAL_ENTRIES}. */
  entry: string;
  /** Original absolute path before archival. */
  from: string;
  /** Archived absolute path inside the archive directory. */
  to: string;
  /** Source home directory that contained the entry. */
  sourceHome: string;
}

/**
 * JSON receipt written alongside archived legacy entries inside
 * `<cleoHome>/.archive/legacy-<iso>/receipt.json`.
 *
 * @task T15309
 */
export interface LegacyArchiveReceipt {
  /** Schema version of the archive receipt format. */
  schemaVersion: 1;
  /** ISO-8601 timestamp when the archive run occurred. */
  archivedAt: string;
  /** Canonical global CLEO home directory. */
  cleoHome: string;
  /** Absolute path to the archive directory holding the moved entries. */
  archiveDir: string;
  /** Entries moved into the archive directory during this run. */
  entries: LegacyArchivedEntry[];
}

/**
 * Result of scaffolding the CleoOS Hub.
 *
 * @task T1571
 */
export interface ScaffoldHubData {
  /** What action was taken on the hub. */
  action: 'created' | 'repaired' | 'skipped';
  /** Absolute path to the hub root. */
  path: string;
  /** Optional detail message. */
  details?: string;
}

/** Emit a non-fatal local scaffold warning. */
function warnScaffoldPartial(message: string): void {
  // @sync-invariant none:local-only global home scaffolding touches local filesystem only, never synced tables
  pushWarning({ code: 'W_SCAFFOLD_PARTIAL', message });
}

/**
 * Recursively copy a template tree from srcDir into dstDir.
 *
 * Never overwrites existing files. Missing subdirectories are created on
 * demand. Symbolic links and special files are skipped silently.
 */
async function copyTemplateTree(
  srcDir: string,
  dstDir: string,
): Promise<{ copied: number; kept: number }> {
  if (!existsSync(srcDir)) {
    return { copied: 0, kept: 0 };
  }

  await mkdir(dstDir, { recursive: true });

  let copied = 0;
  let kept = 0;

  let entries: Dirent[];
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (err) {
    warnScaffoldPartial(
      `Could not read template dir ${srcDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { copied: 0, kept: 0 };
  }

  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);

    if (entry.isDirectory()) {
      const sub = await copyTemplateTree(srcPath, dstPath);
      copied += sub.copied;
      kept += sub.kept;
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    if (existsSync(dstPath)) {
      kept += 1;
      continue;
    }

    try {
      await copyFile(srcPath, dstPath);
      copied += 1;
    } catch (err) {
      warnScaffoldPartial(
        `Could not copy template file ${srcPath} -> ${dstPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { copied, kept };
}

/**
 * Resolve the absolute root directory of the bundled CleoOS hub templates.
 *
 * @returns Absolute path to the existing template root, or `null` if none found
 */
function resolveCleoOsHubTemplateRoot(): string | null {
  const packageRoot = getPackageRoot();
  const candidates = [
    join(packageRoot, '..', 'templates', 'cleoos-hub'),
    join(packageRoot, '..', 'cleo', 'templates', 'cleoos-hub'),
    join(packageRoot, '..', '..', 'packages', 'cleo', 'templates', 'cleoos-hub'),
    join(packageRoot, 'templates', 'cleoos-hub'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/** Maximum attempts to allocate a unique `legacy-<iso>-<random>` archive dir. */
const MAX_ARCHIVE_DIR_ATTEMPTS = 16;

/**
 * Create a brand-new, collision-proof archive directory
 * `<archiveParent>/legacy-<stamp>-<random>` using non-recursive `mkdir`.
 *
 * Retries on `EEXIST` with fresh random bytes so two runs within the same
 * millisecond never share a directory or overwrite an existing archive or
 * `receipt.json`.
 */
async function createUniqueArchiveDir(
  archiveParent: string,
  archiveStamp: string,
): Promise<string> {
  await mkdir(archiveParent, { recursive: true });
  for (let attempt = 0; attempt < MAX_ARCHIVE_DIR_ATTEMPTS; attempt++) {
    const suffix = randomBytes(4).toString('hex');
    const candidate = join(archiveParent, `legacy-${archiveStamp}-${suffix}`);
    try {
      await mkdir(candidate, { recursive: false });
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EEXIST') continue;
      throw err;
    }
  }
  // @sync-invariant none:local-only local archive directory allocation never writes synced tables
  throw new Error(
    `Could not allocate unique legacy archive directory under ${archiveParent} after ${MAX_ARCHIVE_DIR_ATTEMPTS} attempts`,
  );
}

/**
 * Ensure the global ~/.cleo/ home directory and its required
 * subdirectories exist. Idempotent.
 *
 * @returns Scaffold result indicating the action taken
 */
export async function ensureGlobalHome(): Promise<ScaffoldResult> {
  const cleoHome = getCleoHome();
  const alreadyExists = existsSync(cleoHome);

  await mkdir(cleoHome, { recursive: true });

  for (const subdir of REQUIRED_GLOBAL_SUBDIRS) {
    await mkdir(join(cleoHome, subdir), { recursive: true });
  }

  // Migrate any legacy `<cleoHome>/config.json` forward before checking or
  // scaffolding the canonical config file (T15338).
  ensureGlobalConfigMigrated();

  const globalConfigPath = getGlobalConfigPath();
  if (!existsSync(globalConfigPath)) {
    const templatePath = join(getPackageRoot(), 'templates', 'global-config.template.json');
    if (existsSync(templatePath)) {
      const template = readFileSync(templatePath, 'utf-8');
      const resolved = template.replace('{{SCHEMA_VERSION_GLOBAL_CONFIG}}', '1.0.0');
      await mkdir(dirname(globalConfigPath), { recursive: true });
      // The global config can hold provider keys: owner-only (T14221).
      await writeFile(globalConfigPath, resolved, { mode: GLOBAL_CONFIG_FILE_MODE });
    }
  }

  const homedir = (await import('node:os')).homedir();
  const legacyCleoHome = join(homedir, '.cleo');
  const canonicalCleoHome = canonicalizePath(cleoHome);
  const cleanupPaths = [cleoHome];
  if (
    legacyCleoHome !== cleoHome &&
    existsSync(legacyCleoHome) &&
    canonicalizePath(legacyCleoHome) !== canonicalCleoHome
  ) {
    cleanupPaths.push(legacyCleoHome);
  }

  const archivedAt = new Date().toISOString();
  const archiveStamp = archivedAt.replace(/[:.]/g, '-');
  const allocatedArchiveDirs = new Map<string, string>();
  const getOrCreateArchiveDir = async (archiveBaseHome: string): Promise<string> => {
    const existing = allocatedArchiveDirs.get(archiveBaseHome);
    if (existing !== undefined) return existing;
    const created = await createUniqueArchiveDir(
      join(archiveBaseHome, LEGACY_ARCHIVE_SUBDIR),
      archiveStamp,
    );
    allocatedArchiveDirs.set(archiveBaseHome, created);
    return created;
  };
  const receiptsByDir = new Map<string, LegacyArchivedEntry[]>();

  for (const homeDir of cleanupPaths) {
    const isLegacyHome = homeDir !== cleoHome;
    for (const stale of STALE_GLOBAL_ENTRIES) {
      const stalePath = join(homeDir, stale);
      if (!existsSync(stalePath)) continue;

      const relDest = isLegacyHome ? join('legacy-home', stale) : stale;
      let targetArchiveDir: string;
      let destPath: string;
      try {
        targetArchiveDir = await getOrCreateArchiveDir(cleoHome);
        destPath = join(targetArchiveDir, relDest);
        const destParent = dirname(destPath);
        if (destParent !== targetArchiveDir) {
          await mkdir(destParent, { recursive: true });
        }
        await rename(stalePath, destPath);
      } catch (err) {
        // Cross-device move (e.g. legacy `~/.cleo` on a different volume):
        // archive inside the source home itself so the move stays atomic and
        // never deletes anything recursively.
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EXDEV' && isLegacyHome) {
          try {
            targetArchiveDir = await getOrCreateArchiveDir(homeDir);
            destPath = join(targetArchiveDir, stale);
            const destParent = dirname(destPath);
            if (destParent !== targetArchiveDir) {
              await mkdir(destParent, { recursive: true });
            }
            await rename(stalePath, destPath);
          } catch (fallbackErr) {
            warnScaffoldPartial(
              `Could not archive legacy global entry ${stalePath}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
            );
            continue;
          }
        } else {
          warnScaffoldPartial(
            `Could not archive legacy global entry ${stalePath}: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
      }

      const bucket = receiptsByDir.get(targetArchiveDir) ?? [];
      bucket.push({ entry: stale, from: stalePath, to: destPath, sourceHome: homeDir });
      receiptsByDir.set(targetArchiveDir, bucket);
      warnScaffoldPartial(`Archived legacy global entry: ${stalePath} -> ${destPath}`);
    }
  }

  for (const [archiveDir, entries] of receiptsByDir) {
    const receipt: LegacyArchiveReceipt = {
      schemaVersion: 1,
      archivedAt,
      cleoHome,
      archiveDir,
      entries,
    };
    try {
      await writeFile(join(archiveDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, {
        encoding: 'utf-8',
        flag: 'wx',
      });
    } catch (err) {
      warnScaffoldPartial(
        `Could not write legacy archive receipt in ${archiveDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    action: alreadyExists ? 'skipped' : 'created',
    path: cleoHome,
    details: alreadyExists
      ? 'Global home already existed, ensured subdirs'
      : `Created ~/.cleo/ with ${REQUIRED_GLOBAL_SUBDIRS.length} subdirectories`,
  };
}

/**
 * Ensure the CleoOS Hub subdirectories exist under the global CLEO home
 * and seed all bundled hub templates if they are not already present.
 *
 * Idempotent: re-running is safe and will never overwrite a file that
 * already exists.
 *
 * @returns Scaffold result for the CleoOS hub root
 */
// SSoT-EXEMPT:engine-migration-T1571
export async function ensureCleoOsHub(): Promise<ScaffoldResult> {
  const recipesDir = getCleoGlobalRecipesDir();
  const piExtDir = getCleoPiExtensionsDir();
  const cantWorkflowsDir = getCleoCantWorkflowsDir();
  const agentsDir = getCleoGlobalCantAgentsDir();

  try {
    await mkdir(recipesDir, { recursive: true });
    await mkdir(piExtDir, { recursive: true });
    await mkdir(cantWorkflowsDir, { recursive: true });
    await mkdir(agentsDir, { recursive: true });
  } catch (err) {
    return {
      action: 'skipped',
      path: recipesDir,
      details: `Failed to create CleoOS hub directories: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const templateRoot = resolveCleoOsHubTemplateRoot();
  if (!templateRoot) {
    return {
      action: 'skipped',
      path: recipesDir,
      details: 'CleoOS hub template directory not found in any expected location',
    };
  }

  let piResult: { copied: number; kept: number };
  let recipesResult: { copied: number; kept: number };
  try {
    piResult = await copyTemplateTree(join(templateRoot, 'pi-extensions'), piExtDir);
    recipesResult = await copyTemplateTree(join(templateRoot, 'global-recipes'), recipesDir);
  } catch (err) {
    return {
      action: 'skipped',
      path: recipesDir,
      details: `Failed to seed CleoOS hub templates: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const totalCopied = piResult.copied + recipesResult.copied;
  return {
    action: totalCopied > 0 ? 'created' : 'skipped',
    path: recipesDir,
    details: `pi-extensions: ${piResult.copied} created/${piResult.kept} kept, global-recipes: ${recipesResult.copied} created/${recipesResult.kept} kept`,
  };
}

/**
 * Perform a complete global scaffold operation: home + templates.
 *
 * The CleoOS hub is no longer seeded here (T13994, ADR-098: the Pi/CleoOS
 * harness is retiring). `cleoosHub` stays in the result for compatibility
 * and always reports `skipped`; `cleo admin scaffold-hub` still seeds it on
 * request.
 *
 * @returns Combined scaffold results
 */
export async function ensureGlobalScaffold(): Promise<{
  home: ScaffoldResult;
  templates: ScaffoldResult;
  cleoosHub: ScaffoldResult;
}> {
  const home = await ensureGlobalHome();
  const templates = await ensureGlobalTemplates();
  const cleoosHub: ScaffoldResult = {
    action: 'skipped',
    path: getCleoGlobalRecipesDir(),
    details:
      'CleoOS hub is no longer seeded automatically (ADR-098); run `cleo admin scaffold-hub` to seed it',
  };

  return { home, templates, cleoosHub };
}
