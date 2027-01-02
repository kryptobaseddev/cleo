/**
 * portable-bundle-import.ts — import side of the lossless machine-migration
 * bundle (manifest v2).
 *
 * Order of operations (nothing is placed until everything is verified):
 *   1. decrypt (streamed) and extract into a staging directory;
 *   2. verify the manifest self-hash, every file's size + SHA-256, and
 *      `PRAGMA integrity_check` on every database;
 *   3. resolve destinations (`--target` for a single project, `--map`
 *      prefix rewrites, else the original paths) and refuse to overwrite
 *      live data without `force`;
 *   4. relocate the STAGED copies (paths, registry rows) when a project
 *      moves;
 *   5. place files and databases (tmp + rename, stale WAL sidecars removed);
 *   6. re-count every table of every placed database and compare with the
 *      manifest — any mismatch fails the import;
 *   7. encrypted bundles: unseal the passphrase-sealed credentials and
 *      re-encrypt each under the TARGET home's machine-key (the bundle never
 *      carries the source machine-key), reporting any that must be re-entered.
 *
 * @task T12318
 * @epic T12317
 * @module store/portable-bundle-import
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import type {
  CredentialDescriptor,
  CredentialReentry,
  PortableBundleManifest,
  PortableImportResult,
  PortableImportSectionResult,
  PortableProjectSection,
  PortableRelocationReport,
  PortableSectionBase,
  PortableTableComparison,
} from '@cleocode/contracts';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { extract as tarExtract, list as tarList } from 'tar';
import { generateProjectHash } from '../nexus/hash.js';
import { getCleoConfigDir, getCleoHome } from '../paths.js';
import { captureProjectScope, worktreeScope } from '../project-scope.js';
import {
  decryptFileStream,
  encryptedBundleVersion,
  STREAM_FORMAT_VERSION,
} from './backup-crypto.js';
import { type CredentialTargets, reentryFor, unsealCredentials } from './credential-transfer.js';
import {
  allSections,
  computeManifestHash,
  NewerBundleError,
  PortableBundleError,
} from './portable-bundle.js';
import {
  isUnderRoot,
  relocateDatabase,
  relocatePath,
  relocateProjectFiles,
} from './portable-bundle-relocate.js';
import {
  countRows,
  GLOBAL_HOME_RULES,
  integrityCheck,
  isDeviceOnlyPath,
  isGlobalRunPath,
  KEY_COUNT_TABLES,
  sha256File,
} from './portable-bundle-scan.js';
import { ensureTriggerSuspendTableAtPath } from './sync/trigger-suspend-at-path.js';
import { dropSealedCredentialsSidecar } from './vault-manifest.js';
import { installSchemaWriteGuard } from './worktree-build-guard.js';
import { assertOwnerStoreRewriteConfirmed } from './worktree-isolation-guard.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

/** One `--map <old>=<new>` prefix rewrite. */
export interface PathMapping {
  /** Old absolute prefix. */
  from: string;
  /** New absolute prefix. */
  to: string;
}

/** Input for {@link importPortableBundle}. */
export interface ImportPortableBundleInput {
  /** Bundle file. */
  bundlePath: string;
  /** Passphrase for encrypted bundles. */
  passphrase?: string;
  /** Destination project root for a single-project bundle. */
  target?: string;
  /** Prefix rewrites applied to project paths (longest match wins). */
  maps?: readonly PathMapping[];
  /** Destination global home (defaults to `getCleoHome()`). */
  cleoHome?: string;
  /** Destination config home (defaults to `getCleoConfigDir()`). */
  configHome?: string;
  /** Overwrite existing live data. */
  force?: boolean;
  /**
   * Directory the import was invoked from (T12708); supplied by the CLI layer.
   * A project section placed into the owning project's store from one of its
   * worktrees needs {@link ImportPortableBundleInput.confirmOwnerStore}.
   */
  cwd: string;
  /** Confirm overwriting the owning project's LIVE store from a worktree (T12708). */
  confirmOwnerStore?: boolean;
  /**
   * Throw `E_RESTORE_MISMATCH` (carrying the full report) when any restored
   * table count differs from the manifest, instead of returning `lossless: false`.
   */
  requireLossless?: boolean;
  /** Directory in which to create the staging directory (defaults to the parent of `cleoHome`). */
  stagingParent?: string;
  /**
   * Called after placement for projects whose global registry row could not be
   * rewritten in a bundled global store (project-only bundles). Receives the
   * projectId and new root; returns the registry outcome.
   */
  registerProject?: (
    projectId: string | null,
    newRoot: string,
  ) => Promise<NonNullable<PortableImportSectionResult['registry']>>;
  /**
   * Called after the staged bundle is extracted and its integrity verified,
   * before anything is placed (T12336). A throw aborts the import with
   * nothing activated: the cloud vault checks the snapshot's per-table counts
   * and hashes here.
   */
  onStaged?: (extractDir: string, manifest: PortableBundleManifest) => void | Promise<void>;
  /**
   * Plain files this machine keeps, by path in their section (T13005): `keep`
   * leaves the destination's copy where it has one (the bundle's is placed
   * only where it has none); `skip` never places the bundle's copy. Every
   * other file is placed. The cloud vault keeps machine-local files this way.
   */
  machineLocalFile?: (relPath: string) => 'keep' | 'skip' | null;
}

/**
 * Parse `--map` values (`<old>=<new>`).
 *
 * @param values - Raw flag values.
 * @returns Parsed mappings with resolved absolute prefixes.
 * @throws {PortableBundleError} `E_BUNDLE_FORMAT` on a malformed value.
 */
export function parsePathMappings(values: readonly string[]): PathMapping[] {
  return values.map((raw) => {
    const eq = raw.indexOf('=');
    if (eq <= 0 || eq === raw.length - 1) {
      throw new PortableBundleError(
        'E_TARGET_AMBIGUOUS',
        `--map expects <oldPrefix>=<newPrefix>, got "${raw}"`,
      );
    }
    return { from: path.resolve(raw.slice(0, eq)), to: path.resolve(raw.slice(eq + 1)) };
  });
}

/**
 * Apply the longest matching prefix mapping to a path.
 *
 * @param original - Original absolute path.
 * @param maps - Mappings.
 * @returns The mapped path (unchanged when nothing matches).
 */
export function applyPathMappings(original: string, maps: readonly PathMapping[]): string {
  let best: PathMapping | null = null;
  for (const m of maps) {
    if (isUnderRoot(original, m.from) && (best === null || m.from.length > best.from.length)) {
      best = m;
    }
  }
  return best ? relocatePath(original, best.from, best.to) : original;
}

function readBundleHeader(bundlePath: string): Buffer {
  const header = Buffer.alloc(9);
  const fd = fs.openSync(bundlePath, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
    return header;
  } finally {
    fs.closeSync(fd);
  }
}

/** Inspection requires a gzip stream even though the tar reader accepts plain tar. */
export function hasGzipHeader(file: string): boolean {
  const header = readBundleHeader(file);
  return header[0] === 0x1f && header[1] === 0x8b;
}

/**
 * Peek at a bundle and report whether it is a portable (manifest v2) bundle.
 *
 * Encrypted bundles are identified by their format version byte; unencrypted
 * ones by the `format` field of their first entry, `manifest.json`.
 *
 * @param bundlePath - Bundle file.
 * @returns `v2`, `v1`, or `unknown`.
 */
export async function detectBundleFormat(bundlePath: string): Promise<'v1' | 'v2' | 'unknown'> {
  const version = encryptedBundleVersion(readBundleHeader(bundlePath));
  if (version !== null) return version === STREAM_FORMAT_VERSION ? 'v2' : 'v1';
  try {
    const text = await readBundleManifest(bundlePath);
    if (text === null) return 'unknown';
    const parsed = JSON.parse(text) as { format?: unknown; manifestVersion?: unknown };
    if (parsed.format === 'cleo-portable-bundle') return 'v2';
    if (typeof parsed.manifestVersion === 'string' && parsed.manifestVersion.startsWith('1.')) {
      return 'v1';
    }
  } catch {
    return 'unknown';
  }
  return 'unknown';
}

/** Stream through the archive, retaining only the root manifest. Never extract payload files. */
export async function readBundleManifest(
  file: string,
  maxBytes = Infinity,
): Promise<string | null> {
  let found = false;
  let tooLarge = false;
  const chunks: Buffer[] = [];
  await tarList({
    file,
    // The inflater can expand a whole compressed read before the entry filter runs.
    maxReadSize: 64 * 1024,
    filter: (name) => name === 'manifest.json' || name === './manifest.json',
    onReadEntry: (entry) => {
      if (entry.type !== 'File' && entry.type !== 'OldFile') return;
      found = true;
      chunks.length = 0;
      if (entry.size > maxBytes) {
        tooLarge = true;
        return;
      }
      entry.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    },
  });
  if (tooLarge) {
    // @sync-invariant none:input-shape Reject the oversized manifest before any store writes.
    throw new PortableBundleError(
      'E_BUNDLE_FORMAT',
      `Bundle manifest exceeds the inspection size limit of ${maxBytes} bytes.`,
    );
  }
  return found ? Buffer.concat(chunks).toString('utf8') : null;
}

function invalidPlacement(): never {
  // @sync-invariant none:local-only Archive and filesystem preflight refuses placement before any replicated rows change.
  throw new PortableBundleError(
    'E_BUNDLE_INTEGRITY',
    'Unsafe bundle path or symbolic link in restore destination',
  );
}

/** Bundle names are slash-separated relative paths, even for Windows producers. */
function checkRelative(name: string): void {
  if (
    !name ||
    /[\\:\0]/.test(name) ||
    name
      .split('/')
      .some(
        (part) =>
          !part ||
          /[. ]$/.test(part) ||
          /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part),
      )
  )
    invalidPlacement();
}

/** Verify the staged bundle; throws on any integrity failure. */
async function verifyStaged(stagingDir: string): Promise<PortableBundleManifest> {
  const manifestPath = path.join(stagingDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new PortableBundleError('E_BUNDLE_FORMAT', 'manifest.json is missing from the bundle');
  }
  let manifest: PortableBundleManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as PortableBundleManifest;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // @sync-invariant none:local-only A staged bundle that cannot be read is refused before any row changes.
    throw new PortableBundleError('E_BUNDLE_FORMAT', 'manifest.json is not valid JSON');
  }
  if (
    manifest.format === 'cleo-portable-bundle' &&
    Number.parseInt(manifest.manifestVersion, 10) > 2
  ) {
    // @sync-invariant none:local-only A bundle of a newer CLEO is refused before any row changes.
    throw new NewerBundleError(manifest.manifestVersion);
  }
  if (manifest.format !== 'cleo-portable-bundle' || !manifest.manifestVersion?.startsWith('2.')) {
    throw new PortableBundleError(
      'E_BUNDLE_FORMAT',
      'Not a portable (manifest v2) bundle — use the legacy import path for v1 bundles',
    );
  }
  if (computeManifestHash(manifest) !== manifest.integrity.manifestHash) {
    throw new PortableBundleError(
      'E_BUNDLE_INTEGRITY',
      'Manifest self-hash mismatch — the manifest was modified after export',
    );
  }
  for (const section of allSections(manifest)) {
    checkRelative(section.bundlePrefix);
    for (const entry of [...section.databases, ...section.files]) {
      checkRelative(entry.bundlePath);
      checkRelative(entry.relPath);
      const abs = path.join(stagingDir, entry.bundlePath);
      if (!abs.startsWith(`${stagingDir}${path.sep}`) || !fs.existsSync(abs)) {
        throw new PortableBundleError(
          'E_BUNDLE_INTEGRITY',
          `Bundle entry missing or outside the archive root: ${entry.bundlePath}`,
        );
      }
      if (fs.statSync(abs).size !== entry.size || (await sha256File(abs)) !== entry.sha256) {
        throw new PortableBundleError(
          'E_BUNDLE_INTEGRITY',
          `Size/SHA-256 mismatch: ${entry.bundlePath}`,
        );
      }
    }
    const sealed = section.sealedCredentials;
    if (sealed) {
      checkRelative(sealed.bundlePath);
      const abs = path.join(stagingDir, sealed.bundlePath);
      if (
        !abs.startsWith(`${stagingDir}${path.sep}`) ||
        !fs.existsSync(abs) ||
        fs.statSync(abs).size !== sealed.size ||
        (await sha256File(abs)) !== sealed.sha256
      ) {
        throw new PortableBundleError(
          'E_BUNDLE_INTEGRITY',
          `Sealed credentials missing or modified: ${sealed.bundlePath}`,
        );
      }
    }
    for (const db of section.databases) {
      const result = integrityCheck(path.join(stagingDir, db.bundlePath));
      if (result !== 'ok') {
        throw new PortableBundleError(
          'E_BUNDLE_INTEGRITY',
          `PRAGMA integrity_check failed for ${db.bundlePath}: ${result}`,
        );
      }
    }
  }
  return manifest;
}

/** Destination plan for one section. */
interface Placement {
  /** Verified in staging but intentionally excluded from this machine (T15423). */
  skippedRuntime?: string[];
  kind: PortableImportSectionResult['kind'];
  section: PortableSectionBase;
  /** Directory the section's relative paths are written under. */
  destDir: string;
  /** Project only. */
  project?: PortableProjectSection;
  /** Project only: new project root. */
  destRoot?: string;
}

/**
 * Preflight every writer against the same policy after verifying the original
 * inventory. Older snapshots must still hash ALL entries, including run/.
 * @internal
 */
export function preparePortablePlacement(
  source: PortableSectionBase,
  destDir: string,
  globalHome: boolean,
): { section: PortableSectionBase; skippedRuntime: string[] } {
  const skippedRuntime: string[] = [];
  const directories = new Set<string>();
  const directory = (file: string) => {
    if (directories.has(file)) return;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) invalidPlacement();
    directories.add(file);
  };
  directory(destDir);
  const local = (name: string) => globalHome && isGlobalRunPath(destDir, name);
  // Never place through a link installed by the same restore, even if the
  // destination is empty at preflight. Only the link's own leaf is replaced.
  const key = (name: string) => name.normalize().toLowerCase();
  const links = new Set((source.symlinks ?? []).map((link) => key(link.relPath)));
  const checkPath = (name: string, kind: 'link' | 'file' | 'target') => {
    if (
      globalHome &&
      Object.hasOwn(GLOBAL_HOME_RULES.excludedFiles ?? {}, key(name.split('/', 1)[0] ?? ''))
    )
      invalidPlacement();
    let file = destDir;
    let relative = '';
    for (const part of name.split('/')) {
      relative = relative ? `${relative}/${part}` : part;
      file = path.join(file, part);
      if (kind === 'link' && relative === name) {
        const leaf = fs.lstatSync(file, { throwIfNoEntry: false });
        if (leaf && !leaf.isSymbolicLink()) invalidPlacement();
        break;
      }
      if (links.size && links.has(key(relative))) invalidPlacement();
      if (relative !== name) directory(file);
      else {
        const leaf = fs.lstatSync(file, { throwIfNoEntry: false });
        if (leaf && (kind === 'file' ? !leaf.isFile() : leaf.isSymbolicLink())) invalidPlacement();
      }
    }
  };
  const portable = ({ relPath }: { relPath: string }, replaceLink = false) => {
    checkRelative(relPath);
    if (local(relPath)) {
      skippedRuntime.push(relPath);
      return false;
    }
    checkPath(relPath, replaceLink ? 'link' : 'file');
    return true;
  };
  const files = source.files.filter((entry) => portable(entry));
  const databases = source.databases.filter((entry) => portable(entry));
  const symlinks = (source.symlinks ?? []).filter((entry) => portable(entry, true));
  // Refuse collisions with a parent the restore would itself create.
  for (const entry of [...files, ...databases]) {
    if (directories.has(path.join(destDir, entry.relPath))) invalidPlacement();
  }
  for (const { relPath, target } of symlinks) {
    if (!target || /[\\:\0]/.test(target) || path.posix.isAbsolute(target)) invalidPlacement();
    // Only leading parent components can be resolved without traversing
    // another directory, which may itself be a link.
    let descended = false;
    for (const part of target.split('/')) {
      if (part && part !== '.' && part !== '..') checkRelative(part);
      if (part === '..' && descended) invalidPlacement();
      if (part !== '.' && part !== '..') descended = true;
    }
    const to = path.posix.join(path.posix.dirname(relPath), target).replace(/\/$/, '');
    if (to !== '.') {
      checkRelative(to);
      if (local(to)) invalidPlacement();
      checkPath(to, 'target');
    }
  }
  return { section: { ...source, files, databases, symlinks }, skippedRuntime };
}

function planPlacements(
  manifest: PortableBundleManifest,
  input: ImportPortableBundleInput,
  cleoHome: string,
  configHome: string,
): Placement[] {
  const plans: Placement[] = [];
  if (manifest.global) {
    plans.push({
      kind: 'global-home',
      destDir: cleoHome,
      ...preparePortablePlacement(manifest.global.home, cleoHome, true),
    });
    if (manifest.global.config) {
      plans.push({
        kind: 'global-config',
        destDir: configHome,
        ...preparePortablePlacement(manifest.global.config, configHome, false),
      });
    }
  }
  if (input.target !== undefined && manifest.projects.length !== 1) {
    throw new PortableBundleError(
      'E_TARGET_AMBIGUOUS',
      `--target applies to a single-project bundle; this bundle holds ${manifest.projects.length} projects (use --map)`,
    );
  }
  const maps = input.maps ?? [];
  const seen = new Map<string, string>();
  for (const project of manifest.projects) {
    const destRoot =
      input.target !== undefined
        ? path.resolve(input.target)
        : applyPathMappings(project.originalPath, maps);
    const prior = seen.get(destRoot);
    if (prior !== undefined) {
      throw new PortableBundleError(
        'E_TARGET_AMBIGUOUS',
        `Two projects map to the same destination ${destRoot}: ${prior} and ${project.originalPath}`,
      );
    }
    seen.set(destRoot, project.originalPath);
    plans.push({
      kind: 'project',
      ...preparePortablePlacement(project, path.join(destRoot, '.cleo'), false),
      destDir: path.join(destRoot, '.cleo'),
      project,
      destRoot,
    });
  }
  return plans;
}

function assertNoLiveData(plans: readonly Placement[]): void {
  const existing: string[] = [];
  for (const plan of plans) {
    for (const db of plan.section.databases) {
      if (db.role !== 'primary') continue;
      const abs = path.join(plan.destDir, db.relPath);
      if (fs.existsSync(abs)) existing.push(abs);
    }
  }
  if (existing.length > 0) {
    throw new PortableBundleError(
      'E_DATA_EXISTS',
      `Target already has live data: ${existing.join(', ')}. Re-run with --force to overwrite.`,
    );
  }
}

/** Rewrite registry rows in a STAGED global store for projects that moved. */
function relocateRegistryRows(
  stagedGlobalDb: string,
  moves: ReadonlyArray<{ projectId: string | null; from: string; to: string }>,
): Map<string, NonNullable<PortableImportSectionResult['registry']>> {
  const outcomes = new Map<string, NonNullable<PortableImportSectionResult['registry']>>();
  const db = new DatabaseSync(stagedGlobalDb);
  installSchemaWriteGuard(db); // T12687
  try {
    for (const move of moves) {
      if (move.from === move.to) {
        outcomes.set(move.from, { status: 'unchanged', detail: 'project path unchanged' });
        continue;
      }
      // Mirrors nexusMoveProject's column set; done on the staged file so the
      // live registry is never half-updated.
      let changes = 0;
      try {
        changes = Number(
          db
            .prepare(
              'UPDATE nexus_project_registry SET project_path = ?, project_hash = ?, brain_db_path = ?, tasks_db_path = ?, last_seen = ? WHERE project_path = ? OR (? IS NOT NULL AND project_id = ?)',
            )
            .run(
              move.to,
              generateProjectHash(move.to),
              path.join(move.to, '.cleo', 'brain.db'),
              path.join(move.to, '.cleo', 'tasks.db'),
              new Date().toISOString(),
              move.from,
              move.projectId,
              move.projectId,
            ).changes,
        );
      } catch (err) {
        // e.g. another (stale) registry row already owns the new path.
        outcomes.set(move.from, {
          status: 'failed',
          detail: `${err instanceof Error ? err.message : String(err)} — resolve with \`cleo nexus projects list\` then \`cleo nexus projects register ${move.to}\``,
        });
        continue;
      }
      outcomes.set(
        move.from,
        changes > 0
          ? { status: 'updated', detail: `registry row for ${move.from} -> ${move.to}` }
          : {
              status: 'not-in-registry',
              detail: `neither ${move.from} nor projectId ${move.projectId ?? '(none)'} is in the bundled registry; run \`cleo nexus projects register ${move.to}\``,
            },
      );
    }
  } finally {
    db.close();
  }
  return outcomes;
}

/**
 * An exclusive sibling temp keeps the prior verified file intact on failure.
 * The scanner ignores the .tmp suffix if the process itself is terminated.
 * @internal
 */
export function replacePortableFile(
  dest: string,
  from: { text: string } | { copyFrom: string },
  beforeRename?: () => void,
): void {
  const tmp = path.join(path.dirname(dest), `.import-${randomUUID()}.tmp`);
  let cleanup = true;
  try {
    try {
      if ('text' in from) fs.writeFileSync(tmp, from.text, { flag: 'wx' });
      else fs.copyFileSync(from.copyFrom, tmp, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') cleanup = false;
      throw error;
    }
    beforeRename?.();
    fs.renameSync(tmp, dest);
    cleanup = false;
  } finally {
    if (cleanup) fs.rmSync(tmp, { force: true });
  }
}

function placeSection(
  stagingDir: string,
  plan: Placement,
  machineLocalFile: ImportPortableBundleInput['machineLocalFile'],
): { files: number; dbs: number; kept: string[] } {
  fs.mkdirSync(plan.destDir, { recursive: true });
  const kept: string[] = [];
  for (const f of plan.section.files) {
    const src = path.join(stagingDir, f.bundlePath);
    const dst = path.join(plan.destDir, f.relPath);
    const local = machineLocalFile?.(f.relPath) ?? null;
    if (local === 'skip' || (local === 'keep' && fs.existsSync(dst))) {
      kept.push(f.relPath);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    replacePortableFile(dst, { copyFrom: src });
  }
  // A database in a folder that never leaves the device stays out too (T16694), of the checks as well.
  plan.section.databases = plan.section.databases.filter(
    (d) => !(isDeviceOnlyPath(d.relPath) && machineLocalFile?.(d.relPath) === 'skip'),
  );
  for (const d of plan.section.databases) {
    const src = path.join(stagingDir, d.bundlePath);
    const dst = path.join(plan.destDir, d.relPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    replacePortableFile(dst, { copyFrom: src }, () => {
      for (const sidecar of [`${dst}-wal`, `${dst}-shm`, `${dst}-journal`]) {
        fs.rmSync(sidecar, { force: true });
      }
    });
  }
  for (const link of plan.section.symlinks ?? []) {
    const dst = path.join(plan.destDir, link.relPath);
    const leaf = fs.lstatSync(dst, { throwIfNoEntry: false });
    const local = machineLocalFile?.(link.relPath);
    if (local === 'skip' || (local === 'keep' && leaf)) continue;
    if (leaf && !leaf.isSymbolicLink()) invalidPlacement();
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (leaf) fs.unlinkSync(dst);
    fs.symlinkSync(link.target, dst);
  }
  return {
    files: plan.section.files.length - kept.length,
    dbs: plan.section.databases.length,
    kept,
  };
}

/**
 * Re-encrypt one section's sealed credentials under the TARGET home's keys.
 * Runs after every section is placed, so the restored stores (and the
 * bundled `global-salt`) are what the credentials are written into and keyed by.
 * A failure is reported per credential, never thrown: the data is already
 * placed, and a credential that cannot be restored is re-entered.
 */
async function restoreSealedCredentials(
  extractDir: string,
  plan: Placement,
  passphrase: string | undefined,
  cleoHome: string,
): Promise<{ restored: CredentialDescriptor[]; reentry: CredentialReentry[] }> {
  const sealed = plan.section.sealedCredentials;
  if (!sealed) return { restored: [], reentry: [] };
  const primary = plan.section.databases.find((d) => d.role === 'primary');
  const primaryPath = primary ? path.join(plan.destDir, primary.relPath) : undefined;
  const targets: CredentialTargets =
    plan.kind === 'project'
      ? {
          ...(primaryPath !== undefined ? { projectDbPath: primaryPath } : {}),
          ...(plan.project?.projectId ? { projectId: plan.project.projectId } : {}),
          cleoHome,
        }
      : { ...(primaryPath !== undefined ? { globalDbPath: primaryPath } : {}), cleoHome };
  try {
    const result = await unsealCredentials(
      fs.readFileSync(path.join(extractDir, sealed.bundlePath)),
      passphrase ?? '',
      targets,
    );
    return { restored: [...result.restored], reentry: [...result.reentry] };
  } catch (err) {
    const reason = `sealed credentials could not be restored: ${err instanceof Error ? err.message : String(err)}`;
    return {
      restored: [],
      reentry: [...sealed.reentry, ...sealed.credentials.map((c) => reentryFor(c, reason))],
    };
  }
}

function compareCounts(plan: Placement): {
  tablesCompared: number;
  mismatches: PortableImportSectionResult['mismatches'];
  keyCounts: PortableTableComparison[];
} {
  let tablesCompared = 0;
  const mismatches: PortableImportSectionResult['mismatches'] = [];
  const keyCounts: PortableTableComparison[] = [];
  for (const d of plan.section.databases) {
    const placed = path.join(plan.destDir, d.relPath);
    const actual = countRows(placed).rowCounts;
    for (const [table, expected] of Object.entries(d.rowCounts)) {
      tablesCompared += 1;
      const got = actual[table] ?? null;
      if (got !== expected) mismatches.push({ database: d.relPath, table, expected, actual: got });
      if (d.role === 'primary' && KEY_COUNT_TABLES.includes(table)) {
        keyCounts.push({ table, expected, actual: got });
      }
    }
  }
  return { tablesCompared, mismatches, keyCounts };
}

/**
 * Relative paths of a section that relocation rewrote on purpose, so their
 * placed bytes legitimately differ from the manifest.
 */
function rewrittenEntries(
  plan: Placement,
  relocations: ReadonlyMap<Placement, PortableRelocationReport>,
  registryOutcomes: ReadonlyMap<string, NonNullable<PortableImportSectionResult['registry']>>,
): Set<string> {
  const out = new Set<string>();
  const report = relocations.get(plan);
  for (const finding of report?.rewritten ?? []) {
    const sep = finding.location.indexOf(':');
    out.add(sep === -1 ? finding.location : finding.location.slice(0, sep));
  }
  if (
    plan.kind === 'global-home' &&
    [...registryOutcomes.values()].some((o) => o.status === 'updated')
  ) {
    for (const d of plan.section.databases) if (d.role === 'primary') out.add(d.relPath);
  }
  return out;
}

/** Hash every placed file/database of a section against the manifest. */
async function compareHashes(
  plan: Placement,
  rewritten: ReadonlySet<string>,
): Promise<{ compared: number; mismatches: string[]; skipped: string[] }> {
  let compared = 0;
  const mismatches: string[] = [];
  const skipped: string[] = [];
  for (const entry of [...plan.section.databases, ...plan.section.files]) {
    if (rewritten.has(entry.relPath)) {
      skipped.push(entry.relPath);
      continue;
    }
    compared += 1;
    const placed = path.join(plan.destDir, entry.relPath);
    if (!fs.existsSync(placed) || (await sha256File(placed)) !== entry.sha256) {
      mismatches.push(entry.relPath);
    }
  }
  return { compared, mismatches, skipped };
}

/**
 * Decrypt (when encrypted), extract and verify a portable (manifest v2)
 * bundle under `stagingDir/bundle`, placing nothing. `importPortableBundle`
 * stages through it; the copy reconcile restores a checkpoint's store into a
 * scratch directory with it (T13335).
 *
 * @param bundlePath - The `.cleobundle.tar.gz` (or its encrypted form).
 * @param stagingDir - An existing, empty directory the caller owns and removes.
 * @param passphrase - The passphrase of an encrypted bundle.
 * @returns The extracted directory and the verified manifest.
 * @throws {PortableBundleError} On a wrong format, a missing passphrase, a
 *   decrypt failure or a manifest that does not verify.
 */
export async function extractPortableBundle(
  bundlePath: string,
  stagingDir: string,
  passphrase?: string,
): Promise<{ extractDir: string; manifest: PortableBundleManifest }> {
  const extractDir = path.join(stagingDir, 'bundle');
  fs.mkdirSync(extractDir);
  const format = await detectBundleFormat(bundlePath);
  if (format !== 'v2') {
    throw new PortableBundleError(
      'E_BUNDLE_FORMAT',
      format === 'v1'
        ? 'This is a v1 .cleobundle; it is handled by the legacy import path'
        : 'Unrecognised bundle format',
    );
  }
  let tarPath = bundlePath;
  const header = Buffer.alloc(9);
  const fd = fs.openSync(bundlePath, 'r');
  fs.readSync(fd, header, 0, 9, 0);
  fs.closeSync(fd);
  if (encryptedBundleVersion(header) !== null) {
    if (!passphrase) {
      throw new PortableBundleError(
        'E_PASSPHRASE_REQUIRED',
        'Bundle is encrypted; set CLEO_BACKUP_PASSPHRASE or run on a TTY',
      );
    }
    tarPath = path.join(stagingDir, 'bundle.tar.gz');
    try {
      await decryptFileStream(bundlePath, tarPath, passphrase);
    } catch (err) {
      throw new PortableBundleError(
        'E_BUNDLE_DECRYPT',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  // Exported links live in the manifest. Archive entries must never link out of staging.
  let unsafe = false;
  await tarExtract({
    file: tarPath,
    cwd: extractDir,
    filter: (name, entry) => {
      if (
        'type' in entry &&
        ['File', 'OldFile', 'Directory'].includes(entry.type) &&
        !path.win32.isAbsolute(name) &&
        !name.split(/[\\/]/).includes('..')
      )
        return true;
      unsafe = true;
      return false;
    },
  });
  if (unsafe) invalidPlacement();
  if (tarPath !== bundlePath) fs.rmSync(tarPath, { force: true });
  return { extractDir, manifest: await verifyStaged(extractDir) };
}

/**
 * Import a portable (manifest v2) bundle.
 *
 * @param input - Import options.
 * @returns Per-section outcomes; `lossless` is true only when every table of
 *   every placed database re-counts to the manifest value.
 * @throws {PortableBundleError} On decrypt/format/integrity failure, existing
 *   live data without `force`, or an ambiguous destination.
 *
 * @example
 * ```ts
 * const r = await importPortableBundle({ bundlePath: '/b/p.cleobundle.tar.gz', target: '/new/p' });
 * if (!r.lossless) throw new Error('restore is not lossless');
 * ```
 */
export async function importPortableBundle(
  input: ImportPortableBundleInput,
): Promise<PortableImportResult> {
  const cleoHome = path.resolve(input.cleoHome ?? getCleoHome());
  const configHome = path.resolve(input.configHome ?? getCleoConfigDir());
  const stagingParent = path.resolve(input.stagingParent ?? path.dirname(cleoHome));
  fs.mkdirSync(stagingParent, { recursive: true });
  const stagingDir = fs.mkdtempSync(path.join(stagingParent, '.cleo-import-'));

  try {
    // ----- 1. decrypt + extract, 2. verify --------------------------------
    const { extractDir, manifest } = await extractPortableBundle(
      input.bundlePath,
      stagingDir,
      input.passphrase,
    );
    // ----- 3. plan + pre-check -------------------------------------------
    const plans = planPlacements(manifest, input, cleoHome, configHome);
    if (input.onStaged) await input.onStaged(extractDir, manifest);
    if (input.force !== true) assertNoLiveData(plans);
    // T12708: placing a project section replaces that project's whole store.
    for (const plan of plans) {
      if (plan.kind !== 'project') continue;
      assertOwnerStoreRewriteConfirmed('backup import', plan.destDir, {
        cwd: input.cwd,
        confirmOwnerStore: input.confirmOwnerStore,
      });
    }

    // ----- 4. relocate staged copies -------------------------------------
    const relocations = new Map<Placement, PortableRelocationReport>();
    for (const plan of plans) {
      if (plan.kind !== 'project' || !plan.project || !plan.destRoot) continue;
      const from = plan.project.originalPath;
      const to = plan.destRoot;
      if (from === to) continue;
      const report: PortableRelocationReport = {
        fromRoot: from,
        toRoot: to,
        rewritten: [],
        leftUnderOldRoot: [],
        leftOutsideRoot: [],
        rewrittenTargetMissing: [],
      };
      // Only the live store is relocated. Legacy files, archives and `.bak`
      // snapshots are historical copies and are restored byte-identical.
      for (const d of plan.section.databases.filter((db) => db.role === 'primary')) {
        relocateDatabase(path.join(extractDir, d.bundlePath), d.relPath, from, to, report);
      }
      relocateProjectFiles(
        path.join(extractDir, plan.section.bundlePrefix),
        plan.section.files.map((f) => f.relPath),
        from,
        to,
        report,
      );
      relocations.set(plan, report);
    }
    const globalPrimary = manifest.global?.home.databases.find((d) => d.role === 'primary');
    const registryOutcomes = globalPrimary
      ? relocateRegistryRows(
          path.join(extractDir, globalPrimary.bundlePath),
          plans
            .filter((p) => p.kind === 'project' && p.project && p.destRoot)
            .map((p) => ({
              projectId: p.project?.projectId ?? null,
              from: p.project?.originalPath ?? '',
              to: p.destRoot ?? '',
            })),
        )
      : new Map<string, NonNullable<PortableImportSectionResult['registry']>>();

    // ----- 5. place + 6. verify counts ------------------------------------
    const sections: PortableImportSectionResult[] = [];
    for (const plan of plans) {
      const written = placeSection(extractDir, plan, input.machineLocalFile);
      const counts = compareCounts(plan);
      const hashes = await compareHashes(
        plan,
        new Set([...rewrittenEntries(plan, relocations, registryOutcomes), ...written.kept]),
      );
      // T12819: a placed project store gets cleo_trigger_suspend, after the
      // count and hash checks (they compare the bundle's own tables).
      for (const d of plan.section.databases) {
        if (path.basename(d.relPath) === 'cleo.db') {
          ensureTriggerSuspendTableAtPath(path.join(plan.destDir, d.relPath));
          // T13545: a vault bundle's sealed-credential sidecar never stays in a live store.
          dropSealedCredentialsSidecar(path.join(plan.destDir, d.relPath));
          // T13305: a placed project store carrying row uids records that it
          // received them (bundles made before T13250 carry no marker), so a
          // later refill never re-derives uids the bundle shares.
          if (plan.kind === 'project') {
            const { markStoreFileIdentityShared } = await import('./identity-share.js');
            await markStoreFileIdentityShared(path.join(plan.destDir, d.relPath), 'receive');
          }
        }
      }
      const result: PortableImportSectionResult = {
        kind: plan.kind,
        originalRoot: plan.section.originalRoot,
        destinationRoot: plan.destRoot ?? plan.destDir,
        filesWritten: written.files,
        databasesWritten: written.dbs,
        hashesCompared: hashes.compared,
        hashMismatches: hashes.mismatches,
        hashSkipped: [...hashes.skipped, ...(plan.skippedRuntime ?? [])],
        tablesCompared: counts.tablesCompared,
        mismatches: counts.mismatches,
        keyCounts: counts.keyCounts,
      };
      if (plan.project && plan.destRoot) {
        result.name = plan.project.name;
        result.projectId = plan.project.projectId;
        const relocation = relocations.get(plan);
        if (relocation) result.relocation = relocation;
        if (plan.project.unmigratedLegacyData) {
          result.unmigratedLegacyData = plan.project.unmigratedLegacyData;
        }
        const fromBundle = registryOutcomes.get(plan.project.originalPath);
        if (fromBundle) {
          result.registry = fromBundle;
        } else if (plan.project.unmigratedLegacyData?.detected) {
          // Registering opens the project store, and opening can run the
          // on-open legacy migration. Import only preserves; it never migrates.
          result.registry = {
            status: 'skipped',
            detail: `legacy-only data present (see unmigratedLegacyData); registering opens the store and may migrate it. Run \`cleo nexus projects register ${plan.destRoot}\` when you intend that`,
          };
        } else if (input.registerProject) {
          try {
            result.registry = await input.registerProject(plan.project.projectId, plan.destRoot);
          } catch (err) {
            result.registry = {
              status: 'failed',
              detail: `${err instanceof Error ? err.message : String(err)}. Check the identity at destinationRoot. From that project run \`cleo briefing\`, then \`cleo nexus projects list\`. Do not repeat the import.`,
            };
          }
        } else {
          result.registry = {
            status: 'skipped',
            detail: `no global store in this bundle; run \`cleo nexus projects register ${plan.destRoot}\``,
          };
        }
      }
      sections.push(result);
    }

    // ----- 7. re-encrypt sealed credentials under the TARGET machine-key ---
    const credentials: NonNullable<PortableImportResult['credentials']> = {
      restored: [],
      reentry: [],
    };
    let anySealed = false;
    for (const plan of plans) {
      if (!plan.section.sealedCredentials) continue;
      anySealed = true;
      const outcome = await restoreSealedCredentials(extractDir, plan, input.passphrase, cleoHome);
      for (const c of outcome.restored) credentials.restored.push({ ...c, section: plan.destDir });
      for (const c of outcome.reentry) credentials.reentry.push({ ...c, section: plan.destDir });
    }

    const requiresReentry: PortableImportResult['requiresReentry'] = [];
    for (const plan of plans) {
      for (const item of plan.section.requiresReentry) {
        requiresReentry.push({ ...item, section: plan.destDir });
      }
    }
    const result: PortableImportResult = {
      ...(sections.some((s) => s.registry?.status === 'failed') && {
        registrationFailed: true as const,
      }),
      bundlePath: path.resolve(input.bundlePath),
      scope: manifest.backup.scope,
      sections,
      lossless: sections.every((s) => s.mismatches.length === 0 && s.hashMismatches.length === 0),
      secretsIncluded: manifest.backup.secretsIncluded,
      requiresReentry,
      ...(anySealed ? { credentials } : {}),
    };
    if (input.requireLossless === true && !result.lossless) {
      throw new PortableBundleError(
        'E_RESTORE_MISMATCH',
        'Restored row counts differ from the bundle manifest (see details.sections[].mismatches)',
        result,
      );
    }
    return result;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Point the ambient global registry at a relocated project: move the existing
 * row (keyed by projectId) or register the project when it is absent.
 *
 * Uses the canonical nexus registry API against the CURRENT `getCleoHome()`,
 * so callers must run it with the destination home active.
 *
 * @param projectId - Stable projectId from project-info.json (null when absent).
 * @param newRoot - New project root.
 * @returns Registry outcome.
 */
export async function registerRelocatedProject(
  projectId: string | null,
  newRoot: string,
): Promise<NonNullable<PortableImportSectionResult['registry']>> {
  // The first registry lookup opens the project store, even before nexusRegister binds it.
  const root = fs.realpathSync(newRoot);
  const scope = captureProjectScope(root, worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    if (projectId && readDeclaredProjectIdentity(root)?.projectId !== projectId) {
      // @sync-invariant none:local-only The destination path must belong to the imported project before this device registers it.
      throw new Error('Restored project identity does not match the bundle');
    }
    const registry = await import('../nexus/registry.js');
    if (projectId) {
      const rows = await registry.nexusList();
      const existing = rows.find((r) => r.projectId === projectId);
      if (existing) {
        if (existing.path === root) {
          return { status: 'unchanged', detail: `already registered at ${root}` };
        }
        await registry.nexusMoveProject(projectId, root);
        return {
          status: 'updated',
          detail: `registry row ${projectId}: ${existing.path} -> ${root}`,
        };
      }
    }
    await registry.nexusRegister(root, { path: root });
    return { status: 'registered', detail: `registered ${root}` };
  });
}
