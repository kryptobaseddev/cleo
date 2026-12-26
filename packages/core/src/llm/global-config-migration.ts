/**
 * XDG drift migration and read-only fallback for the global CLEO config file
 * (T9405, T15338).
 *
 * Pre-T9405/T15338 history: `cleo config --global` and several daemons wrote to
 * `<cleoHome>/config.json` (data dir) or `~/.cleo/config.json`, while setup,
 * first-run detection, and LLM credentials resolved
 * `<platformPaths.config>/config.json` (config dir).
 *
 * Read vs. write contract (T15338):
 * - **Reads are strictly read-only**: callers read {@link configDirGlobalConfigPath}
 *   and fall back in memory to {@link legacyGlobalConfigPaths} (`<cleoHome>/config.json`
 *   and `~/.cleo/config.json`) without creating files, backups, or migration markers.
 * - **Migration runs ONLY from explicit write paths** (`cleo upgrade`, `cleo setup`,
 *   `cleo config set --scope global`, `cleo config migrate`):
 *   1. Skip immediately (no backups, no writes, no marker) when every legacy
 *      candidate resolves to the same canonical path/inode as target, or when
 *      no legacy source exists on disk.
 *   2. Skip if `<data-dir>/.migrations/config-dir-v2.done` already exists
 *      (unless `force: true`). A pre-T15338 `config-dir-v1.done` marker does
 *      NOT block v2 so keys written after v1 ran are preserved.
 *   3. Read and parse-validate every existing legacy source AND any existing
 *      target as plain JSON objects BEFORE touching disk.
 *   4. Deep-merge legacy sources into target (target wins on conflict;
 *      `<cleoHome>/config.json` wins over `~/.cleo/config.json`; source-only
 *      keys at every depth are preserved). Record every conflicting key path
 *      (never values, which may contain secrets).
 *   5. Atomically (tmp-then-rename, mode `0o600`) write timestamped backups of
 *      BOTH the existing target (if present) AND every legacy source BEFORE
 *      writing the target.
 *   6. Atomically (tmp-then-rename, mode `0o600`) write the merged payload to
 *      the target. On any error in steps 5–6, clean up partial temp/backup
 *      files so nothing on disk changes.
 *   7. Stamp `<data-dir>/.migrations/config-dir-v2.done` ONLY after the real
 *      migration succeeds, remove the original legacy source files (their
 *      timestamped backups remain on disk), and report any conflicting key
 *      paths in the result and on stderr (values omitted).
 *
 * @module llm/global-config-migration
 * @task T9405
 * @task T15338
 * @epic T9398
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  canonicalizePath,
  getCleoHome,
  getGlobalConfigPath,
  getLegacyGlobalConfigPaths,
} from '@cleocode/paths';

/**
 * Filename used by `legacyGlobalConfigPath()` / `configDirGlobalConfigPath()`.
 *
 * Kept in one place so the migration helper and the credentials resolver agree
 * without anyone hard-coding the string in two places.
 *
 * @internal
 */
export const GLOBAL_CONFIG_FILENAME = 'config.json';

/**
 * File mode for every global `config.json` write and backup (owner read/write only).
 * The file can hold flat provider keys (`legacy-flat-key-import.ts`), so no
 * other local user may read it (T14221).
 *
 * @public
 */
export const GLOBAL_CONFIG_FILE_MODE = 0o600;

/**
 * Subdirectory in the data dir where migration markers are stamped.
 *
 * @internal
 */
const MIGRATIONS_SUBDIR = '.migrations';

/**
 * Marker filename written when the merging v2 config-dir migration completes.
 *
 * Bumped from `config-dir-v1.done` in T15338 so installs that already had a v1
 * marker (from when `cleo config --global` still wrote to `<cleoHome>/config.json`)
 * run the lossless merging migration once.
 *
 * @public
 */
export const GLOBAL_CONFIG_MIGRATION_MARKER = 'config-dir-v2.done';

/**
 * Result of deep-merging two global config objects with conflict tracking.
 *
 * @public
 * @task T15338
 */
export interface MergeGlobalConfigResult {
  /** Merged object where `target` wins on conflict and `source`-only keys are preserved. */
  readonly merged: Record<string, unknown>;
  /** Sorted dot-separated key paths where `source` and `target` held differing leaf values. */
  readonly conflicts: string[];
}

/**
 * Structured outcome of {@link migrateGlobalConfig}.
 *
 * @public
 * @task T15338
 */
export interface GlobalConfigMigrationResult {
  /** `true` when at least one legacy source was migrated or merged into target. */
  readonly migrated: boolean;
  /** `true` when legacy keys were merged into a pre-existing target file. */
  readonly merged: boolean;
  /** Canonical target config path (`getGlobalConfigPath()`). */
  readonly targetPath: string;
  /** Legacy source paths migrated during this run. */
  readonly migratedSources: string[];
  /** Timestamped backup path created for the pre-existing target, or `null` if target did not exist. */
  readonly targetBackupPath: string | null;
  /** Timestamped backup paths created for each migrated legacy source. */
  readonly sourceBackupPaths: string[];
  /** Sorted dot-separated key paths where differing values existed (target kept; values never logged). */
  readonly conflicts: string[];
  /** Path to the migration marker when written, else `null`. */
  readonly markerPath: string | null;
  /** Reason migration did not run, when `migrated === false`. */
  readonly skippedReason?: 'same-path' | 'already-migrated' | 'no-legacy-source' | 'error';
  /** Error description when `skippedReason === 'error'`. */
  readonly error?: string;
}

/**
 * Options for {@link migrateGlobalConfig}.
 *
 * @public
 * @task T15338
 */
export interface MigrateGlobalConfigOptions {
  /**
   * Ignore an existing `config-dir-v2.done` marker and migrate any legacy
   * source files currently present on disk (used by explicit `cleo config migrate`).
   */
  readonly force?: boolean;
}

/**
 * Resolve the canonical config-dir path for the global config file.
 *
 * Linux:   `~/.config/cleo/config.json`
 * macOS:   `~/Library/Preferences/cleo/config.json`
 * Windows: `%APPDATA%\cleo\Config\config.json`
 *
 * @public
 */
export function configDirGlobalConfigPath(): string {
  return getGlobalConfigPath();
}

/**
 * Resolve the primary legacy data-dir path for the global config file.
 *
 * Pre-T9405/T15338 location. Read-only fallback during the transition window —
 * explicit migration merges its keys into {@link configDirGlobalConfigPath}
 * after creating timestamped backups.
 *
 * @public
 */
export function legacyGlobalConfigPath(): string {
  return join(getCleoHome(), GLOBAL_CONFIG_FILENAME);
}

/**
 * Return every distinct legacy global `config.json` candidate path in
 * descending precedence order:
 *   1. `<getCleoHome()>/config.json` (data dir)
 *   2. `~/.cleo/config.json` (legacy home dir, when distinct from `getCleoHome()`)
 *
 * Any candidate that resolves to the same canonical path or inode as
 * {@link configDirGlobalConfigPath} (or as an earlier candidate) is excluded.
 *
 * Strictly read-only.
 *
 * @returns Distinct legacy source candidate paths.
 *
 * @public
 * @task T15338
 */
export function legacyGlobalConfigPaths(): string[] {
  return getLegacyGlobalConfigPaths();
}

/**
 * Resolve the best existing path for read-only callers that take a single file
 * path: prefers {@link configDirGlobalConfigPath}, falls back to the first
 * existing path in {@link legacyGlobalConfigPaths}, and otherwise returns
 * {@link configDirGlobalConfigPath}.
 *
 * Strictly read-only — never creates files, directories, or markers.
 *
 * @returns Absolute path to read from.
 *
 * @public
 * @task T15338
 */
export function resolveGlobalConfigReadPath(): string {
  const canonical = configDirGlobalConfigPath();
  if (existsSync(canonical)) return canonical;
  for (const legacy of legacyGlobalConfigPaths()) {
    if (existsSync(legacy)) return legacy;
  }
  return canonical;
}

/**
 * Read the effective global config object without mutating the filesystem.
 *
 * Reads {@link configDirGlobalConfigPath} and any existing files in
 * {@link legacyGlobalConfigPaths}, merging them in memory with precedence:
 * canonical target > `<cleoHome>/config.json` > `~/.cleo/config.json`.
 *
 * Returns `null` when none of the candidate files exist on disk.
 *
 * @param opts.throwOnMalformed - When `true`, malformed JSON or non-object
 *   top-level JSON throws an `Error` embedding the file path (matching
 *   `config/registry.ts`). When `false` (default), unreadable or corrupt files
 *   are skipped safely.
 * @returns Merged global config object, or `null` when no file exists.
 *
 * @public
 * @task T15338
 */
export function readGlobalConfigSync(opts?: {
  throwOnMalformed?: boolean;
}): Record<string, unknown> | null {
  const throwOnMalformed = opts?.throwOnMalformed === true;
  // Build ordered list from lowest precedence to highest so later files win.
  const orderedPaths = [...legacyGlobalConfigPaths().reverse(), configDirGlobalConfigPath()];

  let merged: Record<string, unknown> | null = null;
  for (const filePath of orderedPaths) {
    if (!existsSync(filePath)) continue;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if (throwOnMalformed) throw err;
      continue;
    }
    const parsed = parseConfigObject(filePath, raw);
    if (!parsed.ok) {
      if (throwOnMalformed) {
        // @sync-invariant none:local-only read-only config parse error never writes synced tables
        throw new Error(`Invalid JSON in ${filePath}: ${parsed.reason}`);
      }
      continue;
    }
    merged = merged === null ? parsed.value : mergeGlobalConfigObjects(merged, parsed.value);
  }
  return merged;
}

/**
 * Check whether at least one unmigrated legacy global config file exists on
 * disk. Strictly read-only (used by `cleo upgrade --dry-run`).
 *
 * @returns `true` when migration would act on at least one legacy source.
 *
 * @public
 * @task T15338
 */
export function hasPendingGlobalConfigMigration(): boolean {
  const candidates = legacyGlobalConfigPaths();
  if (candidates.length === 0) return false;
  if (existsSync(migrationMarkerPath())) return false;
  return candidates.some((p) => existsSync(p));
}

/**
 * Path to the migration marker file. Stamped in the data dir (NOT the config
 * dir) because the marker is tied to "did we already process the legacy
 * data-dir install?" — co-locating it with the source makes the relationship
 * obvious and prevents `CLEO_HOME` overrides in tests from clobbering the
 * config-dir state.
 *
 * @internal
 */
function migrationMarkerPath(): string {
  return join(getCleoHome(), MIGRATIONS_SUBDIR, GLOBAL_CONFIG_MIGRATION_MARKER);
}

/**
 * Process-and-nonce-unique sibling temp path used during atomic writes.
 *
 * @internal
 */
function uniqueSiblingTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

/**
 * Narrow a parsed JSON value to a plain key-value object (not `null` or array).
 *
 * @internal
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Structural equality for JSON values (primitives, null, arrays, plain objects).
 *
 * @internal
 */
function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(b, k) || !deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Parse a config JSON string and verify its top-level value is a plain object.
 *
 * @internal
 */
function parseConfigObject(
  filePath: string,
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: `${filePath} top-level JSON value must be an object` };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/**
 * Recursive merge helper collecting every conflicting leaf key path.
 *
 * @internal
 */
function mergeObjectsRecursive(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  prefix: string,
  conflicts: Set<string>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, srcVal] of Object.entries(source)) {
    Object.defineProperty(merged, key, {
      value: structuredClone(srcVal),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const [key, tgtVal] of Object.entries(target)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    const hasExisting = Object.hasOwn(merged, key);
    const existing = hasExisting ? merged[key] : undefined;
    let nextValue: unknown;
    if (isPlainObject(existing) && isPlainObject(tgtVal)) {
      nextValue = mergeObjectsRecursive(existing, tgtVal, keyPath, conflicts);
    } else {
      if (hasExisting && !deepEqualJson(existing, tgtVal)) {
        conflicts.add(keyPath);
      }
      nextValue = structuredClone(tgtVal);
    }
    Object.defineProperty(merged, key, {
      value: nextValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return merged;
}

/**
 * Deep-merge a legacy global config (`source`) and a higher-precedence config
 * (`target`), returning both the merged object and the sorted list of
 * conflicting key paths where `source` and `target` held differing leaf values.
 *
 * Resolution rules (T15338 AC2):
 *   - Existing `target` keys always win on conflict (primitives, arrays, null,
 *     or type mismatches).
 *   - `source`-only keys at every nesting depth are added — nothing is dropped.
 *   - Plain objects present in both are merged recursively.
 *   - Differing leaf values record their dot-separated key path in `conflicts`
 *     (never the values themselves).
 *   - Neither input object is mutated.
 *
 * @param source - Lower-precedence config object.
 * @param target - Higher-precedence config object.
 * @returns Merged object and sorted conflicting key paths.
 *
 * @public
 * @task T15338
 */
export function mergeGlobalConfigObjectsWithConflicts(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): MergeGlobalConfigResult {
  const conflicts = new Set<string>();
  const merged = mergeObjectsRecursive(source, target, '', conflicts);
  return {
    merged,
    conflicts: [...conflicts].sort(),
  };
}

/**
 * Deep-merge a legacy data-dir global config (`source`) and an existing
 * canonical config-dir global config (`target`).
 *
 * @param source - Parsed legacy config object.
 * @param target - Parsed canonical config object.
 * @returns Merged object preserving every non-conflicting key from both inputs.
 *
 * @public
 * @task T15338
 */
export function mergeGlobalConfigObjects(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): Record<string, unknown> {
  return mergeGlobalConfigObjectsWithConflicts(source, target).merged;
}

/**
 * Allocate a non-colliding timestamped backup filename beside `filePath`.
 *
 * @internal
 */
function allocateBackupPath(filePath: string, timestamp: string): string {
  const base = `${filePath}.bak.${timestamp}`;
  if (!existsSync(base)) return base;
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${base}.${i}`;
    if (!existsSync(candidate)) return candidate;
  }
  return `${base}.${randomBytes(4).toString('hex')}`;
}

/**
 * Atomically write a timestamped backup copy of `rawContent` beside `filePath`
 * (tmp-then-rename at mode `0o600`).
 *
 * @internal
 */
function writeAtomicBackup(filePath: string, rawContent: string, timestamp: string): string {
  const backupPath = allocateBackupPath(filePath, timestamp);
  const tmpPath = uniqueSiblingTempPath(backupPath);
  try {
    writeFileSync(tmpPath, rawContent, { mode: GLOBAL_CONFIG_FILE_MODE });
    renameSync(tmpPath, backupPath);
    if (process.platform !== 'win32') {
      chmodSync(backupPath, GLOBAL_CONFIG_FILE_MODE);
    }
    return backupPath;
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Atomically write `payload` to `target` (tmp-then-rename at mode `0o600`).
 *
 * @internal
 */
function writeAtomicTarget(target: string, payload: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const tmpPath = uniqueSiblingTempPath(target);
  try {
    writeFileSync(tmpPath, payload, { mode: GLOBAL_CONFIG_FILE_MODE });
    renameSync(tmpPath, target);
    if (process.platform !== 'win32') {
      chmodSync(target, GLOBAL_CONFIG_FILE_MODE);
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Run the legacy (`<cleoHome>/config.json`, `~/.cleo/config.json`) → canonical
 * (`getGlobalConfigPath()`) global config migration.
 *
 * MUST ONLY be invoked from explicit write paths (`cleo upgrade`, `cleo setup`,
 * `cleo config set --scope global`, `cleo config migrate`) — never from bare
 * read paths.
 *
 * Guarantees (T15338 AC2):
 *   - Same-path guard: never touches a source that resolves to target.
 *   - No-source no-op: when no legacy source exists, writes NOTHING (no marker).
 *   - Pre-write backups: atomically backs up BOTH any pre-existing target AND
 *     every legacy source with a timestamp (mode `0o600`) BEFORE modifying target.
 *   - Atomic write + rollback: target is written via tmp-then-rename at mode
 *     `0o600`. On any failure before the target rename completes, newly created
 *     backups and temps are removed and nothing on disk changes.
 *   - Conflict visibility: differing leaf values keep the target value and
 *     report every conflicting key path in `result.conflicts` and on stderr
 *     (never logging values, which may contain secrets), while keeping the
 *     source backup so nothing is lost.
 *
 * Never throws. Errors are logged to stderr and returned with `skippedReason: 'error'`.
 *
 * @param opts - Optional `{ force: true }` to bypass an existing v2 marker.
 * @returns Structured migration result including backup paths and conflicts.
 *
 * @public
 * @task T9405
 * @task T15338
 */
export function migrateGlobalConfig(
  opts?: MigrateGlobalConfigOptions,
): GlobalConfigMigrationResult {
  const target = configDirGlobalConfigPath();
  const baseEmpty: GlobalConfigMigrationResult = {
    migrated: false,
    merged: false,
    targetPath: target,
    migratedSources: [],
    targetBackupPath: null,
    sourceBackupPaths: [],
    conflicts: [],
    markerPath: null,
  };

  const candidates = legacyGlobalConfigPaths();
  // Same-path guard: every legacy candidate resolved to target itself.
  if (candidates.length === 0) {
    return { ...baseEmpty, skippedReason: 'same-path' };
  }

  const marker = migrationMarkerPath();
  if (!opts?.force && existsSync(marker)) {
    return { ...baseEmpty, skippedReason: 'already-migrated' };
  }

  const existingSources = candidates.filter((p) => existsSync(p));
  // No legacy source on disk — fresh install or already cleaned up.
  // Never stamp a marker unless a real migration actually ran.
  if (existingSources.length === 0) {
    return { ...baseEmpty, skippedReason: 'no-legacy-source' };
  }

  // Step 1: Read & parse-validate ALL inputs before touching any file on disk.
  const parsedSources: Array<{ path: string; raw: string; value: Record<string, unknown> }> = [];
  for (const sourcePath of existingSources) {
    let rawSource: string;
    try {
      rawSource = readFileSync(sourcePath, 'utf-8');
    } catch (err) {
      const reason = (err as Error).message;
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migration skipped: could not read ${sourcePath} (${reason})`,
      );
      return { ...baseEmpty, skippedReason: 'error', error: reason };
    }
    const parsedSource = parseConfigObject(sourcePath, rawSource);
    if (!parsedSource.ok) {
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migration skipped: ${sourcePath} is not a valid JSON object (${parsedSource.reason})`,
      );
      return { ...baseEmpty, skippedReason: 'error', error: parsedSource.reason };
    }
    parsedSources.push({ path: sourcePath, raw: rawSource, value: parsedSource.value });
  }

  const targetExists = existsSync(target);
  let rawTarget: string | null = null;
  let parsedTargetValue: Record<string, unknown> | null = null;
  if (targetExists) {
    try {
      rawTarget = readFileSync(target, 'utf-8');
    } catch (err) {
      const reason = (err as Error).message;
      // eslint-disable-next-line no-console
      console.error(`[cleo] global config migration skipped: could not read ${target} (${reason})`);
      return { ...baseEmpty, skippedReason: 'error', error: reason };
    }
    const parsedTarget = parseConfigObject(target, rawTarget);
    if (!parsedTarget.ok) {
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migration skipped: ${target} is not a valid JSON object (${parsedTarget.reason})`,
      );
      return { ...baseEmpty, skippedReason: 'error', error: parsedTarget.reason };
    }
    parsedTargetValue = parsedTarget.value;
  }

  // Step 2: Merge in memory from lowest precedence (~/.cleo) → <cleoHome> → target.
  const allConflicts = new Set<string>();
  let legacyMerged: Record<string, unknown> = parsedSources[parsedSources.length - 1]!.value;
  for (let i = parsedSources.length - 2; i >= 0; i--) {
    const step = mergeGlobalConfigObjectsWithConflicts(legacyMerged, parsedSources[i]!.value);
    legacyMerged = step.merged;
    for (const key of step.conflicts) allConflicts.add(key);
  }

  let payload: string;
  const merged = targetExists || parsedSources.length > 1;
  if (parsedTargetValue !== null) {
    const finalMerge = mergeGlobalConfigObjectsWithConflicts(legacyMerged, parsedTargetValue);
    for (const key of finalMerge.conflicts) allConflicts.add(key);
    payload = `${JSON.stringify(finalMerge.merged, null, 2)}\n`;
  } else if (parsedSources.length === 1) {
    payload = parsedSources[0]!.raw;
  } else {
    payload = `${JSON.stringify(legacyMerged, null, 2)}\n`;
  }
  const conflicts = [...allConflicts].sort();

  // Step 3: Back up BOTH existing target and every legacy source BEFORE writing target.
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const createdBackups: string[] = [];
  let targetBackupPath: string | null = null;
  const sourceBackupPaths: string[] = [];

  try {
    if (targetExists && rawTarget !== null) {
      targetBackupPath = writeAtomicBackup(target, rawTarget, timestamp);
      createdBackups.push(targetBackupPath);
    }
    for (const src of parsedSources) {
      const srcBackup = writeAtomicBackup(src.path, src.raw, timestamp);
      sourceBackupPaths.push(srcBackup);
      createdBackups.push(srcBackup);
    }

    // Step 4: Atomically write target (tmp-then-rename at 0o600).
    writeAtomicTarget(target, payload);
  } catch (err) {
    // Rollback any newly created backups from this failed attempt so nothing changed on disk.
    for (const backup of createdBackups) {
      try {
        if (existsSync(backup)) unlinkSync(backup);
      } catch {
        // ignore rollback cleanup failure
      }
    }
    const reason = (err as Error).message;
    // eslint-disable-next-line no-console
    console.error(
      `[cleo] global config migration failed: ${reason}. Existing config files were left unchanged.`,
    );
    return { ...baseEmpty, skippedReason: 'error', error: reason };
  }

  // Step 5: Stamp the migration marker ONLY after the real migration succeeded.
  const markerWritten = stampMarker(marker);

  // Step 6: Remove the original legacy source files — their timestamped backups
  // are already safely persisted in `sourceBackupPaths`.
  const migratedSources = parsedSources.map((s) => s.path);
  for (const src of parsedSources) {
    try {
      unlinkSync(src.path);
    } catch (err) {
      // Best-effort: target and backups are complete.
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migrated, but could not remove legacy file ${src.path}: ${
          (err as Error).message
        }. It can be removed manually.`,
      );
    }
  }

  // Step 7: Report every conflicting key path on stderr (never values).
  if (conflicts.length > 0) {
    // eslint-disable-next-line no-console
    console.error(
      `[cleo] global config migration kept target values for ${conflicts.length} conflicting key(s): ${conflicts.join(', ')} (values omitted; source backup retained at ${sourceBackupPaths.join(', ')})`,
    );
  }

  const allBackups = [...(targetBackupPath ? [targetBackupPath] : []), ...sourceBackupPaths];
  // eslint-disable-next-line no-console
  console.error(
    `[cleo] ${merged ? 'merged' : 'migrated'} global config: ${migratedSources.join(', ')} → ${target} (backup at ${allBackups.join(', ')})`,
  );

  return {
    migrated: true,
    merged,
    targetPath: target,
    migratedSources,
    targetBackupPath,
    sourceBackupPaths,
    conflicts,
    markerPath: markerWritten ? marker : null,
  };
}

/**
 * Boolean wrapper over {@link migrateGlobalConfig} retained for compatibility.
 *
 * @returns `true` when a migration/merge was actually performed, `false` otherwise.
 *
 * @public
 * @task T9405
 * @task T15338
 */
export function migrateGlobalConfigToConfigDir(): boolean {
  return migrateGlobalConfig().migrated;
}

/**
 * Stamp the migration marker file. Best-effort — returns whether the write succeeded.
 *
 * @internal
 */
function stampMarker(markerPath: string): boolean {
  try {
    mkdirSync(join(getCleoHome(), MIGRATIONS_SUBDIR), { recursive: true });
    writeFileSync(markerPath, `${new Date().toISOString()}\n`, { mode: 0o644 });
    return true;
  } catch {
    // ignore — a missing marker just means we'll re-stat once more next run.
    return false;
  }
}

// ---------------------------------------------------------------------------
// First-invocation latch (for explicit write paths only)
// ---------------------------------------------------------------------------

const migratedPairsInProcess = new Set<string>();

/**
 * Run the migration at most once per `(target, legacySources)` tuple in this
 * Node process.
 *
 * MUST ONLY be called from explicit write paths (`cleo setup`, `cleo config set
 * --scope global`, `cleo config unset --scope global`, `cleo upgrade`, daemon
 * config writers) — NEVER from read paths.
 *
 * Use {@link _resetGlobalConfigMigrationLatch} in tests to re-arm the latch.
 *
 * @public
 */
export function ensureGlobalConfigMigrated(): void {
  const pairKey = `${configDirGlobalConfigPath()}\0${legacyGlobalConfigPaths().join('\0')}`;
  if (migratedPairsInProcess.has(pairKey)) return;
  const result = migrateGlobalConfig();
  if (
    result.migrated ||
    result.skippedReason === 'already-migrated' ||
    result.skippedReason === 'same-path'
  ) {
    migratedPairsInProcess.add(pairKey);
  }
}

/**
 * Reset the in-process migration latch. Test-only — use in `beforeEach` so
 * each test re-runs the migration with its own fresh `XDG_*` / `CLEO_HOME`
 * overrides.
 *
 * @internal
 */
export function _resetGlobalConfigMigrationLatch(): void {
  migratedPairsInProcess.clear();
}

/** One global `config.json` checked by {@link auditGlobalConfigModes}. */
export interface GlobalConfigModeFinding {
  /** Absolute path of the file. */
  readonly path: string;
  /** Permission bits before any fix, e.g. `0o644`. */
  readonly mode: number;
  /** True when group or others can read or write it. */
  readonly exposed: boolean;
  /** True when this call tightened it to {@link GLOBAL_CONFIG_FILE_MODE}. */
  readonly fixed: boolean;
}

/**
 * Report the global `config.json` files (config dir and legacy locations)
 * that group or others can access, and with `fix` tighten them to
 * {@link GLOBAL_CONFIG_FILE_MODE} (T14221). POSIX only: on Windows the mode
 * bits do not express access, so nothing is reported.
 *
 * @param opts - `fix` chmods each exposed file to 0600.
 * @returns One finding per existing distinct file.
 *
 * @public
 */
export function auditGlobalConfigModes(opts: { fix: boolean }): GlobalConfigModeFinding[] {
  if (process.platform === 'win32') return [];
  const findings: GlobalConfigModeFinding[] = [];
  const seen = new Set<string>();
  for (const path of [configDirGlobalConfigPath(), ...legacyGlobalConfigPaths()]) {
    if (!existsSync(path)) continue;
    const canonical = canonicalizePath(path);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const mode = statSync(path).mode & 0o777;
    const exposed = (mode & 0o077) !== 0;
    let fixed = false;
    if (exposed && opts.fix) {
      chmodSync(path, GLOBAL_CONFIG_FILE_MODE);
      fixed = true;
    }
    findings.push({ path, mode, exposed, fixed });
  }
  return findings;
}
