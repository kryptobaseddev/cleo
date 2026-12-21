/**
 * XDG drift migration for the global CLEO config file (T9405, T15338).
 *
 * Pre-T9405/T15338 history: `cleo config --global` and several daemons wrote to
 * `<cleoHome>/config.json` (data dir), while setup, first-run detection, and
 * LLM credentials resolved `<platformPaths.config>/config.json` (config dir).
 *
 * This migration unifies both locations into {@link getGlobalConfigPath} on the
 * first global config read or write after upgrade:
 *
 * 1. Skip immediately (no rename, no delete, no marker) when source and target
 *    resolve to the same canonical path or inode (e.g. `CLEO_HOME === CLEO_CONFIG_HOME`
 *    or a symlink between them).
 * 2. Skip if `<data-dir>/.migrations/config-dir-v2.done` already exists
 *    (idempotent). A pre-T15338 `config-dir-v1.done` marker does NOT block v2,
 *    so keys written to `<cleoHome>/config.json` after v1 ran are preserved.
 * 3. Skip (and stamp the v2 marker) if the legacy data-dir source is absent.
 * 4. Otherwise:
 *    a. Read and parse-validate the legacy data-dir source as a JSON object.
 *    b. If the canonical config-dir target already exists, read and parse-validate
 *       it too, then deep-merge both objects so existing target keys win and
 *       source-only keys are added without dropping anything.
 *    c. `mkdir -p` the config dir.
 *    d. Write atomically to a sibling temp file at mode `0o600`, rename onto the
 *       target, and `chmod(0o600)` so provider keys stay owner-only.
 *    e. Stamp `<data-dir>/.migrations/config-dir-v2.done`.
 *    f. Rename the legacy data-dir source to a non-colliding backup
 *       (`config.json.pre-e1-bak` or `config.json.pre-v2-bak`) tightened to `0o600`.
 *
 * Migration is best-effort: every error is swallowed and logged to stderr. A
 * failed migration must never crash a CLI invocation — credentials resolution
 * still falls back to the data-dir location via the transition-window logic
 * baked into `globalConfigPath()`.
 *
 * @module llm/global-config-migration
 * @task T9405
 * @task T15338
 * @epic T9398
 */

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
import { basename, dirname, join } from 'node:path';
import { canonicalizePath, getCleoHome, getGlobalConfigPath } from '@cleocode/paths';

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
 * File mode for every global `config.json` write (owner read/write only).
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
 * Primary backup suffix appended to the data-dir source after a successful migration.
 *
 * Per the E-CONFIG-AUTH-UNIFY spec the original is renamed (not deleted) so
 * users have a recovery path.
 *
 * @internal
 */
const BACKUP_SUFFIX = '.pre-e1-bak';

/**
 * Secondary backup suffix used when `.pre-e1-bak` already exists from a prior v1 run.
 *
 * @internal
 */
const V2_BACKUP_SUFFIX = '.pre-v2-bak';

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
 * Resolve the legacy data-dir path for the global config file.
 *
 * Pre-T9405/T15338 location. Read-only fallback during the transition window —
 * the migration merges its keys into {@link configDirGlobalConfigPath} and
 * renames the data-dir original to a backup file.
 *
 * @public
 */
export function legacyGlobalConfigPath(): string {
  return join(getCleoHome(), GLOBAL_CONFIG_FILENAME);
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
 * Process-unique sibling temp path used during atomic write inside the config dir.
 *
 * @internal
 */
function tempTargetPath(target: string): string {
  return `${target}.${process.pid}.tmp`;
}

/**
 * Return `true` when `source` and `target` refer to the same file or would
 * resolve to the same file (identical path, symlink alias, macOS `/var` vs
 * `/private/var`, or identical `(dev, ino)`).
 *
 * @internal
 */
function isSameConfigPath(source: string, target: string): boolean {
  if (canonicalizePath(source) === canonicalizePath(target)) return true;
  if (
    basename(source) === basename(target) &&
    canonicalizePath(dirname(source)) === canonicalizePath(dirname(target))
  ) {
    return true;
  }
  if (existsSync(source) && existsSync(target)) {
    try {
      const s = statSync(source);
      const t = statSync(target);
      if (s.ino !== 0 && s.dev === t.dev && s.ino === t.ino) return true;
    } catch {
      // Fall through to lexical/realpath verdict already computed above.
    }
  }
  return false;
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
 * Deep-merge a legacy data-dir global config (`source`) and an existing
 * canonical config-dir global config (`target`).
 *
 * Resolution rules (T15338 AC2):
 *   - Existing `target` keys always win on conflict (primitives, arrays, null,
 *     or type mismatches).
 *   - `source`-only keys at every nesting depth are added — nothing is dropped.
 *   - Plain objects present in both are merged recursively.
 *   - Neither input object is mutated.
 *
 * @param source - Parsed legacy `<cleoHome>/config.json` object.
 * @param target - Parsed canonical `<configDir>/config.json` object.
 * @returns Merged object preserving every non-conflicting key from both inputs.
 *
 * @public
 * @task T15338
 */
export function mergeGlobalConfigObjects(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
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
    const existing = Object.hasOwn(merged, key) ? merged[key] : undefined;
    const nextValue =
      isPlainObject(existing) && isPlainObject(tgtVal)
        ? mergeGlobalConfigObjects(existing, tgtVal)
        : structuredClone(tgtVal);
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
 * Choose a backup path for the migrated legacy source without clobbering any
 * existing `.pre-e1-bak` recovery file left by an earlier run.
 *
 * @internal
 */
function resolveBackupPath(source: string): string {
  const primary = `${source}${BACKUP_SUFFIX}`;
  if (!existsSync(primary)) return primary;
  const secondary = `${source}${V2_BACKUP_SUFFIX}`;
  if (!existsSync(secondary)) return secondary;
  return `${secondary}.${Date.now()}`;
}

/**
 * Run the data-dir → config-dir migration if applicable.
 *
 * Idempotent: safe to call on every CLEO invocation. Performs at most three
 * filesystem stat calls in the steady state (marker present OR source absent).
 *
 * Guarantees (T15338 AC2):
 *   - Never renames or removes any file when `source` and `target` resolve to
 *     the same canonical path (e.g. `CLEO_HOME === CLEO_CONFIG_HOME`).
 *   - When `target` already exists, deep-merges `source` into `target` so
 *     existing target keys win and source-only keys are added without loss.
 *   - Runs even if a pre-T15338 `config-dir-v1.done` marker exists (guarded by
 *     `config-dir-v2.done`).
 *   - Writes `target` atomically at mode `0o600` (`GLOBAL_CONFIG_FILE_MODE`)
 *     and tightens the backup file to `0o600` on POSIX.
 *
 * Never throws. Errors are logged to stderr and swallowed — the credentials
 * resolver's transition-window logic will still find the legacy data-dir copy.
 *
 * @returns `true` when a migration/merge was actually performed, `false` when
 *   it was a no-op (same path, already migrated, no source, or parse error).
 *
 * @task T9405
 * @task T15338
 */
export function migrateGlobalConfigToConfigDir(): boolean {
  const source = legacyGlobalConfigPath();
  const target = configDirGlobalConfigPath();
  const temp = tempTargetPath(target);

  try {
    // Same-path guard (T15338): when CLEO_HOME and CLEO_CONFIG_HOME resolve to
    // the same directory (directly or via symlink), source and target are the
    // live file itself. Never rename, remove, or stamp a migration marker.
    if (isSameConfigPath(source, target)) return false;

    const marker = migrationMarkerPath();

    // Already ran v2 — fast-path idempotency.
    if (existsSync(marker)) return false;

    // No legacy source — fresh install or already cleaned up. Stamp the marker
    // so we don't re-stat on every invocation.
    if (!existsSync(source)) {
      stampMarker(marker);
      return false;
    }

    // Read + parse-validate the source. Any failure aborts the migration —
    // we never touch the config dir or stamp the marker with invalid JSON.
    const rawSource = readFileSync(source, 'utf-8');
    const parsedSource = parseConfigObject(source, rawSource);
    if (!parsedSource.ok) {
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migration skipped: ${source} is not a valid JSON object (${parsedSource.reason})`,
      );
      return false;
    }

    // Determine final payload: when target already exists, deep-merge so
    // existing target keys win and source-only keys are preserved (T15338).
    let payload: string;
    let merged = false;
    if (existsSync(target)) {
      const rawTarget = readFileSync(target, 'utf-8');
      const parsedTarget = parseConfigObject(target, rawTarget);
      if (!parsedTarget.ok) {
        // eslint-disable-next-line no-console
        console.error(
          `[cleo] global config migration skipped: ${target} is not a valid JSON object (${parsedTarget.reason})`,
        );
        return false;
      }
      payload = `${JSON.stringify(mergeGlobalConfigObjects(parsedSource.value, parsedTarget.value), null, 2)}\n`;
      merged = true;
    } else {
      payload = rawSource;
    }

    // Ensure the config dir exists.
    mkdirSync(dirname(target), { recursive: true });

    // Atomic temp-then-rename: write to a sibling temp file, then rename onto
    // the final path. rename(2) is atomic on the same filesystem (always true
    // here — both paths are inside the config dir).
    // A stale temp keeps its old mode; recreate it so the 0600 mode applies.
    if (existsSync(temp)) unlinkSync(temp);
    writeFileSync(temp, payload, { mode: GLOBAL_CONFIG_FILE_MODE });
    renameSync(temp, target);
    chmodSync(target, GLOBAL_CONFIG_FILE_MODE);

    // Stamp the migration marker — must come BEFORE the source rename so a
    // crash between rename(temp→target) and marker write doesn't leave the
    // resolver finding both copies on the next run.
    stampMarker(marker);

    // Rename the source to a non-colliding backup name. We use renameSync so
    // the operation is atomic on the same filesystem — once the data-dir entry
    // stops existing the resolver's transition-window check can't accidentally
    // pick up the legacy copy.
    const backupPath = resolveBackupPath(source);
    try {
      renameSync(source, backupPath);
      if (process.platform !== 'win32') {
        try {
          chmodSync(backupPath, GLOBAL_CONFIG_FILE_MODE);
        } catch {
          // Best-effort permission tightening on backup.
        }
      }
    } catch (err) {
      // Best-effort: the migration is logically complete even if the rename
      // fails (the resolver prefers the config dir). Log + continue.
      // eslint-disable-next-line no-console
      console.error(
        `[cleo] global config migrated, but backup rename failed: ${
          (err as Error).message
        }. The legacy file at ${source} can be removed manually.`,
      );
    }

    // eslint-disable-next-line no-console
    console.error(
      `[cleo] ${merged ? 'merged' : 'migrated'} global config: ${source} → ${target} (backup at ${backupPath})`,
    );
    return true;
  } catch (err) {
    // Last-resort safety net — clean up any partial temp file we left behind.
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // ignore
    }
    // eslint-disable-next-line no-console
    console.error(
      `[cleo] global config migration failed: ${(err as Error).message}. Credentials will continue to resolve from the legacy data-dir location.`,
    );
    return false;
  }
}

/**
 * Stamp the migration marker file. Best-effort — errors are swallowed.
 *
 * @internal
 */
function stampMarker(markerPath: string): void {
  try {
    mkdirSync(join(getCleoHome(), MIGRATIONS_SUBDIR), { recursive: true });
    writeFileSync(markerPath, `${new Date().toISOString()}\n`, { mode: 0o644 });
  } catch {
    // ignore — a missing marker just means we'll re-stat once more next run.
  }
}

// ---------------------------------------------------------------------------
// First-invocation latch
// ---------------------------------------------------------------------------

const migratedPairsInProcess = new Set<string>();

/**
 * Run the migration at most once per `(legacySource, canonicalTarget)` pair in
 * this Node process.
 *
 * Called before reading or writing the global config so a pre-migration
 * `<cleoHome>/config.json` is upgraded/merged in-place into the canonical OS
 * config dir. Keying the latch on the resolved path pair keeps steady-state
 * cost at one `Set.has` check per call while letting tests switch `CLEO_HOME` /
 * `CLEO_CONFIG_HOME` cleanly within a single worker process.
 *
 * Use {@link _resetGlobalConfigMigrationLatch} in tests to re-arm the latch.
 *
 * @public
 */
export function ensureGlobalConfigMigrated(): void {
  const pairKey = `${legacyGlobalConfigPath()}\0${configDirGlobalConfigPath()}`;
  if (migratedPairsInProcess.has(pairKey)) return;
  migratedPairsInProcess.add(pairKey);
  migrateGlobalConfigToConfigDir();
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
 * Report the global `config.json` files (config dir and legacy data dir)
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
  for (const path of [configDirGlobalConfigPath(), legacyGlobalConfigPath()]) {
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
