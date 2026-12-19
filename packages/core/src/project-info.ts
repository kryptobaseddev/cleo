/**
 * Thin reader for .cleo/project-info.json.
 *
 * The file is written by scaffold.ts (ensureProjectInfo). This module
 * provides a typed read interface for consumers that need the project-local
 * identity fields without importing the full scaffold machinery.
 *
 * @task T5333
 * @task T11008 — resolveProjectByCwd and resolveCanonicalCleoDir added to @cleocode/paths
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  formatProjectManifest,
  isValidPortableProjectId,
  isValidProjectDisplayName,
  type ProjectResumeAnchors,
  type ProjectResumeAnchorsRead,
  parseProjectManifest,
  parseProjectResumeAnchors,
  projectManifestPath,
  readProjectManifest,
} from '@cleocode/paths';
import { CleoError } from './errors.js';
import { getCleoDirAbsolute, resolveOrCwd } from './paths.js';
import {
  computeStableProjectHash,
  type ProjectInfo,
  readProjectInfoAtDirectory,
  readProjectInfoAtDirectorySync,
} from './project-scope.js';
import { withLockSync } from './store/lock.js';

export { getProjectDisplayName } from './project-scope.js';

/** A source-bound read; declaration validity never attests reference existence or authority. */
export interface ProjectResumeAnchorsSnapshot {
  /** Explicit absolute project root supplied by the caller. */
  readonly projectRoot: string;
  /** Identity the caller intended to address. */
  readonly expectedProjectId: string;
  /** Identity actually read, or null when the manifest is absent or malformed. */
  readonly projectId: string | null;
  /** Portable manifest that supplied the read. */
  readonly file: string;
  /** Hash of the exact read bytes; null only when no manifest exists. */
  readonly sha256: string | null;
  /** Separate optional-anchor diagnostics, with no inferred owner role. */
  readonly declaration: ProjectResumeAnchorsRead;
}

/** Readback of a committed replacement or explicit clear of project resume anchors. */
export interface ProjectResumeAnchorsReceipt extends ProjectResumeAnchorsSnapshot {
  readonly projectId: string;
  readonly sha256: string;
  readonly declaration: Extract<ProjectResumeAnchorsRead, { status: 'valid' | 'absent' }>;
}

/** Refuse file-metadata inputs without changing the portable identity or its store. */
function resumeAnchorRefusal(message: string): CleoError {
  // @sync-invariant none:local-only the refusal concerns a project manifest file, not synced rows
  return new CleoError(ExitCode.VALIDATION_ERROR, message, {
    fix: 'Use an explicit absolute project root, its expected portable id, and valid sourced anchors.',
  });
}

/** Resolve only the caller's explicit root, never a cached or environment-selected project. */
function resumeAnchorRoot(projectRoot: string, expectedProjectId: string): string {
  if (
    typeof projectRoot !== 'string' ||
    !isAbsolute(projectRoot) ||
    typeof expectedProjectId !== 'string' ||
    !isValidPortableProjectId(expectedProjectId)
  ) {
    // @sync-invariant none:input-shape invalid explicit context is refused before a file write
    throw resumeAnchorRefusal(
      'Resume anchors require an absolute root and valid expected project id.',
    );
  }
  return resolve(projectRoot);
}

/** Cooperating manifest readers, declaration writers and rename share one bounded sync lock. */
function withManifestLock<T>(file: string, readOrWrite: () => T): T {
  if (!existsSync(dirname(file))) {
    // @sync-invariant none:local-only absent project metadata is never created by this API
    throw resumeAnchorRefusal('The project manifest directory does not exist.');
  }
  return withLockSync(file, readOrWrite, { waitMs: 0, label: 'project manifest' });
}

/** Read provenance from exact bytes while assessing optional anchors independently. */
function anchorSnapshot(
  projectRoot: string,
  expectedProjectId: string,
  raw: string | null,
): ProjectResumeAnchorsSnapshot {
  const manifest = raw === null ? null : parseProjectManifest(raw);
  return {
    projectRoot,
    expectedProjectId,
    projectId: manifest?.status === 'valid' ? manifest.manifest.id : null,
    file: projectManifestPath(projectRoot),
    sha256: raw === null ? null : createHash('sha256').update(raw).digest('hex'),
    declaration:
      raw === null ? { status: 'absent' } : parseProjectResumeAnchors(raw, expectedProjectId),
  };
}

/**
 * Read optional resume anchors from an explicit project under its manifest lock.
 * Missing metadata is reported without creating directories. Validity covers
 * syntax and project identity only; consumers must resolve source authority.
 *
 * @param projectRoot - Absolute root owning the portable manifest.
 * @param expectedProjectId - The intended portable identity, including legacy 12-hex ids.
 * @returns Exact file/hash provenance and independent declaration diagnostics.
 * @task T15142
 */
export function readProjectResumeAnchors(
  projectRoot: string,
  expectedProjectId: string,
): ProjectResumeAnchorsSnapshot {
  const root = resumeAnchorRoot(projectRoot, expectedProjectId);
  const file = projectManifestPath(root);
  if (!existsSync(dirname(file))) return anchorSnapshot(root, expectedProjectId, null);
  return withManifestLock(file, () =>
    anchorSnapshot(root, expectedProjectId, existsSync(file) ? readFileSync(file, 'utf8') : null),
  );
}

/** Replace under the shared lock; a failed post-rename readback restores the prior bytes. */
function replaceManifest(file: string, previous: string, body: string): string {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const rollback = `${tmp}.rollback`;
  const mode = statSync(file).mode & 0o777;
  let replaced = false;
  try {
    writeFileSync(tmp, body, { flag: 'wx', mode });
    if (readFileSync(tmp, 'utf8') !== body || readFileSync(file, 'utf8') !== previous) {
      // @sync-invariant none:local-only staged or concurrent manifest changes refuse replacement
      throw resumeAnchorRefusal(
        'The manifest changed or staged bytes did not match before commit.',
      );
    }
    renameSync(tmp, file);
    replaced = true;
    const readback = readFileSync(file, 'utf8');
    if (readback !== body) {
      // @sync-invariant none:local-only a mismatched file readback cannot produce a receipt
      throw resumeAnchorRefusal('The committed manifest did not match its requested bytes.');
    }
    return readback;
  } catch (error) {
    if (replaced) {
      try {
        writeFileSync(rollback, previous, { flag: 'wx', mode });
        renameSync(rollback, file);
        if (readFileSync(file, 'utf8') !== previous) {
          // @sync-invariant none:local-only failed restoration leaves file outcome explicitly unknown
          throw new Error('The prior manifest could not be verified after restoration.');
        }
      } catch (recoveryError) {
        // @sync-invariant none:local-only file recovery failure is reported without a success receipt
        throw new AggregateError(
          [error, recoveryError],
          `Manifest readback and recovery failed; outcome unknown. Inspect ${file} and ${rollback}.`,
        );
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch (cleanupError) {
      // @sync-invariant none:local-only failed file cleanup is reported with the original failure
      throw new AggregateError([error, cleanupError], `Manifest write failed; inspect ${tmp}.`);
    }
    throw error;
  }
}

/**
 * Replace project-owned resume anchors, or clear them explicitly with null.
 *
 * Re-reads identity/name/extensions under the same lock as rename, validates
 * the bounded declaration and expected id, then atomically replaces and
 * verifies readback. No task/doc authority, hook activation or current-board
 * recovery is inferred. If both write recovery and storage fail, the thrown
 * aggregate reports an unknown outcome instead of returning a receipt.
 *
 * @param projectRoot - Explicit absolute root owning the portable manifest.
 * @param expectedProjectId - Identity that must still match at write time.
 * @param anchors - Complete replacement, or null to remove the optional block.
 * @returns The committed file/hash and valid or absent declaration read back.
 * @task T15142
 */
export function writeProjectResumeAnchors(
  projectRoot: string,
  expectedProjectId: string,
  anchors: ProjectResumeAnchors | null,
): ProjectResumeAnchorsReceipt {
  const root = resumeAnchorRoot(projectRoot, expectedProjectId);
  const file = projectManifestPath(root);
  if (anchors !== null && (typeof anchors !== 'object' || Array.isArray(anchors))) {
    // @sync-invariant none:input-shape omitted or primitive input cannot implicitly clear a declaration
    throw resumeAnchorRefusal('Supply a complete declaration or explicit null to clear it.');
  }
  return withManifestLock(file, () => {
    const previous = readFileSync(file, 'utf8');
    const parsed = parseProjectManifest(previous);
    if (parsed.status !== 'valid' || parsed.manifest.id !== expectedProjectId) {
      // @sync-invariant none:local-only expected identity must match before changing project metadata
      throw resumeAnchorRefusal('The portable project identity is invalid, foreign or stale.');
    }
    const next = { ...parsed.manifest };
    if (anchors === null) delete next['resumeAnchors'];
    else next['resumeAnchors'] = anchors;
    const body = formatProjectManifest(next);
    const declaration = parseProjectResumeAnchors(body, expectedProjectId);
    if (declaration.status !== 'valid' && declaration.status !== 'absent') {
      // @sync-invariant none:input-shape malformed or foreign declarations are refused before replacement
      throw resumeAnchorRefusal(`Invalid resume anchors: ${declaration.reason}`);
    }
    if (anchors !== null && declaration.status === 'absent') {
      // @sync-invariant none:input-shape serialization cannot turn a replacement into an implicit clear
      throw resumeAnchorRefusal(
        'A replacement must contain anchors; only explicit null clears them.',
      );
    }
    const readback = replaceManifest(file, previous, body);
    return {
      projectRoot: root,
      expectedProjectId,
      projectId: parsed.manifest.id,
      file,
      sha256: createHash('sha256').update(readback).digest('hex'),
      declaration,
    };
  });
}

/**
 * Rewrite ONLY the `name` of a valid `.cleo/project.json` (T12716). The id and
 * `schemaVersion` are carried over, keys this build does not know are kept
 * (after the three known ones), and the write goes through a tmp file unique
 * to this call (`O_EXCL`), renamed into place — concurrent writers never share
 * a tmp path, and a crash never leaves a half-written identity file.
 *
 * @param projectRoot - Project root.
 * @param name - New display name; the caller validates it.
 * @returns The previous and new names and the (unchanged) id.
 * @throws {Error} When `project.json` is absent or not a valid manifest.
 * @example
 * ```ts
 * writeProjectManifestName('/repo', 'cleo-platform');
 * ```
 * @task T12716
 */
export function writeProjectManifestName(
  projectRoot: string,
  name: string,
): { oldName: string; newName: string; projectId: string } {
  if (typeof name !== 'string' || !isValidProjectDisplayName(name)) {
    // @sync-invariant none:input-shape invalid display names cannot replace a valid manifest
    throw resumeAnchorRefusal('The project display name is not valid.');
  }
  const path = projectManifestPath(projectRoot);
  return withManifestLock(path, () => {
    const raw = readFileSync(path, 'utf8');
    const parsed = parseProjectManifest(raw);
    if (parsed.status !== 'valid') {
      throw new Error(
        `${path} is not a valid project manifest (${parsed.status === 'invalid' ? parsed.reason : 'absent'})`,
      );
    }
    replaceManifest(path, raw, formatProjectManifest({ ...parsed.manifest, name }));
    return { oldName: parsed.manifest.name, newName: name, projectId: parsed.manifest.id };
  });
}

// ── Types ────────────────────────────────────────────────────────────

export type { ProjectInfo } from './project-scope.js';

// ── Implementation ───────────────────────────────────────────────────

/**
 * Read project-info.json and return a typed ProjectInfo.
 *
 * Falls back gracefully when the project-local `projectId` is missing
 * (pre-T5333 installs) by returning an empty string, allowing callers to
 * detect and handle the legacy shape.
 *
 * @throws {Error} If .cleo/project-info.json does not exist or is invalid JSON.
 */
export async function getProjectInfo(cwd?: string): Promise<ProjectInfo> {
  const projectRoot = resolveOrCwd(cwd);
  const cleoDir = getCleoDirAbsolute(projectRoot);
  return readProjectInfoAtDirectory(projectRoot, cleoDir);
}

/**
 * Synchronous variant for use in hot paths where async is not feasible.
 * Returns null if the file is missing or unparseable.
 */
export function getProjectInfoSync(cwd?: string): ProjectInfo | null {
  const projectRoot = resolveOrCwd(cwd);
  const cleoDir = getCleoDirAbsolute(projectRoot);
  try {
    return readProjectInfoAtDirectorySync(projectRoot, cleoDir);
  } catch {
    return null;
  }
}

/**
 * The project's write-once `projectHash` identity key.
 *
 * Every persisted key built from the hash (release ids `<hash>:<version>`,
 * audit rows, idempotency) MUST come from here, never from
 * `generateProjectHash(projectRoot)`: a path-derived hash changes when the
 * project moves and splits those keys (T12557).
 *
 * @param cwd - Project root (defaults to the resolved current project).
 * @returns The persisted hash, or {@link computeStableProjectHash} when the
 *   project has no readable `project-info.json` — the same value
 *   `ensureProjectInfo` records for any project it did not just mint (T12716).
 * @example
 * ```ts
 * const releaseId = `${getProjectHashKey(root)}:${version}`;
 * ```
 * @task T12557
 */
export function getProjectHashKey(cwd?: string): string {
  const projectRoot = resolveOrCwd(cwd);
  let persisted: string | undefined;
  try {
    persisted = getProjectInfoSync(projectRoot)?.projectHash;
  } catch {
    // Unresolvable store: fall through to the stable derivation.
  }
  return persisted ?? computeStableProjectHash(projectRoot);
}

/**
 * Update the project name, synchronously (T12716).
 *
 * Writes the committed `.cleo/project.json` `name` (id carried over
 * byte-identical) when the project has one; a legacy project without it gets
 * `project-info.json` `displayName`, which `getProjectDisplayName` reads. The
 * cached `name` is never touched: it is the frozen input to the path
 * fingerprint alias key. It once wrote `projectName`, which nothing reads; a
 * stray one is removed.
 *
 * Programmatic consumers that also want the registry and Nexus labels use
 * `renameProject` (`cleo project rename`, `cleo upgrade --name`).
 *
 * @param cwd - Project root.
 * @param name - New display name (trimmed; must pass `isValidProjectDisplayName`).
 * @throws {Error} When the name is invalid.
 */
export function updateProjectName(cwd: string, name: string): void {
  const newName = name.trim();
  if (!isValidProjectDisplayName(newName)) throw new Error(`Invalid project name '${newName}'`);
  const root = resolveOrCwd(cwd);
  if (readProjectManifest(root).status === 'valid') {
    writeProjectManifestName(root, newName);
    return;
  }
  const cleoDir = getCleoDirAbsolute(cwd);
  const infoPath = join(cleoDir, 'project-info.json');
  if (!existsSync(infoPath)) return;

  // Legacy project: `displayName`, never `name` — `name` feeds the path
  // fingerprint alias key, which must not move on a rename (T12716).
  const data = JSON.parse(readFileSync(infoPath, 'utf-8')) as Record<string, unknown>;
  data['displayName'] = newName;
  delete data['projectName'];
  data['lastUpdated'] = new Date().toISOString();
  writeFileSync(infoPath, `${JSON.stringify(data, null, 2)}\n`);
}
