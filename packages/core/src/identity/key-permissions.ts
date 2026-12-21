/**
 * Strict POSIX file-permission verification for signing and cache key files (T15383).
 *
 * Every key file that remains on disk MUST be verified as mode `0o600` (owner
 * read/write only) on **every load** — never only at creation time. Symlinks
 * are unconditionally refused so a symlink swap cannot trick CLEO into
 * chmodding or reading an unintended target.
 *
 * By default ({@link KeyPermissionOptions.repair} omitted or `false`), any key
 * file whose mode differs from `0o600` is **refused** with
 * {@link KeyFilePermissionError}. Callers that explicitly opt in to
 * `{ repair: true }` attempt `chmod(path, 0o600)` and re-stat to prove the
 * repair succeeded, refusing if the file still fails verification.
 *
 * @module core/identity/key-permissions
 * @task T15383
 */

import { chmodSync, constants, lstatSync } from 'node:fs';
import { chmod, lstat } from 'node:fs/promises';
import type { SigningBrokerErrorCode } from '@cleocode/contracts/signing-identity.js';

/** Required POSIX file mode for persisted private key material. */
export const REQUIRED_KEY_FILE_MODE = 0o600;

/** Required POSIX directory mode for key / socket directories. */
export const REQUIRED_KEY_DIR_MODE = 0o700;

/**
 * Options controlling {@link verifyKeyFilePermissions} and
 * {@link verifyKeyFilePermissionsSync}.
 */
export interface KeyPermissionOptions {
  /**
   * When `true`, attempt to repair non-`0o600` permissions via `chmod(0o600)`
   * and re-verify via `lstat`. Symlinks are still refused even when `repair`
   * is `true`.
   *
   * @defaultValue false
   */
  readonly repair?: boolean;
  /**
   * Platform override for tests. Defaults to `process.platform`.
   */
  readonly platform?: NodeJS.Platform;
}

/**
 * Outcome of a passing key-file permission check.
 */
export interface KeyPermissionCheckResult {
  /** Always `true` when returned (failures throw {@link KeyFilePermissionError}). */
  readonly ok: true;
  /** Whether permissions were repaired from a looser mode to `0o600`. */
  readonly repaired: boolean;
  /** Mode observed before any repair (masked to `0o777`), or `null` on Windows. */
  readonly previousMode: number | null;
  /** Mode observed after verification/repair (masked to `0o777`), or `null` on Windows. */
  readonly currentMode: number | null;
}

/**
 * Typed error thrown when a key file is a symlink or has permissions other than
 * `0o600` on POSIX.
 */
export class KeyFilePermissionError extends Error {
  /** Machine-readable error code (`E_KEY_PERMISSIONS_UNSAFE` or `E_KEY_SYMLINK_REFUSED`). */
  readonly code: Extract<
    SigningBrokerErrorCode,
    'E_KEY_PERMISSIONS_UNSAFE' | 'E_KEY_SYMLINK_REFUSED'
  >;
  /** Absolute path to the offending key file. */
  readonly keyPath: string;
  /** Observed POSIX permission bits (`mode & 0o777`), or `null` when unavailable. */
  readonly actualMode: number | null;
  /** Expected POSIX permission bits (`0o600`). */
  readonly expectedMode: number;

  /**
   * Create a key-file permission error.
   *
   * @param code - Typed error code.
   * @param keyPath - Path to the offending key file.
   * @param actualMode - Observed permission bits, or `null`.
   * @param message - Human-readable diagnostic with remediation.
   */
  constructor(
    code: Extract<SigningBrokerErrorCode, 'E_KEY_PERMISSIONS_UNSAFE' | 'E_KEY_SYMLINK_REFUSED'>,
    keyPath: string,
    actualMode: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'KeyFilePermissionError';
    this.code = code;
    this.keyPath = keyPath;
    this.actualMode = actualMode;
    this.expectedMode = REQUIRED_KEY_FILE_MODE;
  }
}

/**
 * Format a POSIX mode as a 4-digit octal string (e.g. `0600`, `0755`).
 *
 * @param mode - POSIX mode bits.
 * @returns Octal string with leading zero.
 * @internal
 */
function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

/**
 * Verify that an existing key file is a regular file (never a symlink) and,
 * on POSIX, has exact mode `0o600`.
 *
 * Propagates `ENOENT` untouched so callers can distinguish a missing file from
 * an insecure one.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns Verification result (including whether a repair occurred).
 * @throws {@link KeyFilePermissionError} When the file is a symlink or its mode
 *   is not `0o600` (and `repair` is false or repair failed).
 * @task T15383
 */
export async function verifyKeyFilePermissions(
  keyPath: string,
  options: KeyPermissionOptions = {},
): Promise<KeyPermissionCheckResult> {
  const stats = await lstat(keyPath);
  if (stats.isSymbolicLink()) {
    // @sync-invariant none:local-only key-file symlink check is device-local filesystem enforcement
    throw new KeyFilePermissionError(
      'E_KEY_SYMLINK_REFUSED',
      keyPath,
      null,
      `E_KEY_SYMLINK_REFUSED: refusing to load key file ${keyPath} because it is a symbolic link.`,
    );
  }

  const effectivePlatform = options.platform ?? process.platform;
  if (effectivePlatform === 'win32') {
    return { ok: true, repaired: false, previousMode: null, currentMode: null };
  }

  const actualMode = stats.mode & 0o777;
  if (actualMode === REQUIRED_KEY_FILE_MODE) {
    return {
      ok: true,
      repaired: false,
      previousMode: actualMode,
      currentMode: actualMode,
    };
  }

  if (options.repair === true) {
    try {
      await chmod(keyPath, constants.S_IRUSR | constants.S_IWUSR);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_PERMISSIONS_UNSAFE',
        keyPath,
        actualMode,
        `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has mode ${formatMode(actualMode)} (expected 0600) and chmod repair failed: ${detail}. Fix with: chmod 600 "${keyPath}"`,
      );
    }
    const after = await lstat(keyPath);
    if (after.isSymbolicLink()) {
      // @sync-invariant none:local-only key-file symlink check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_SYMLINK_REFUSED',
        keyPath,
        null,
        `E_KEY_SYMLINK_REFUSED: key file ${keyPath} became a symbolic link during repair.`,
      );
    }
    const repairedMode = after.mode & 0o777;
    if (repairedMode !== REQUIRED_KEY_FILE_MODE) {
      // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_PERMISSIONS_UNSAFE',
        keyPath,
        repairedMode,
        `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} still has mode ${formatMode(repairedMode)} after chmod repair (expected 0600).`,
      );
    }
    return {
      ok: true,
      repaired: true,
      previousMode: actualMode,
      currentMode: repairedMode,
    };
  }

  // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
  throw new KeyFilePermissionError(
    'E_KEY_PERMISSIONS_UNSAFE',
    keyPath,
    actualMode,
    `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has unsafe permissions ${formatMode(actualMode)} (expected 0600). Refusing to load. Fix with: chmod 600 "${keyPath}"`,
  );
}

/**
 * Synchronous twin of {@link verifyKeyFilePermissions} for sync key-file loaders
 * such as the evidence cache key.
 *
 * Propagates `ENOENT` untouched.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns Verification result (including whether a repair occurred).
 * @throws {@link KeyFilePermissionError} When the file is a symlink or its mode
 *   is not `0o600` (and `repair` is false or repair failed).
 * @task T15383
 */
export function verifyKeyFilePermissionsSync(
  keyPath: string,
  options: KeyPermissionOptions = {},
): KeyPermissionCheckResult {
  const stats = lstatSync(keyPath);
  if (stats.isSymbolicLink()) {
    // @sync-invariant none:local-only key-file symlink check is device-local filesystem enforcement
    throw new KeyFilePermissionError(
      'E_KEY_SYMLINK_REFUSED',
      keyPath,
      null,
      `E_KEY_SYMLINK_REFUSED: refusing to load key file ${keyPath} because it is a symbolic link.`,
    );
  }

  const effectivePlatform = options.platform ?? process.platform;
  if (effectivePlatform === 'win32') {
    return { ok: true, repaired: false, previousMode: null, currentMode: null };
  }

  const actualMode = stats.mode & 0o777;
  if (actualMode === REQUIRED_KEY_FILE_MODE) {
    return {
      ok: true,
      repaired: false,
      previousMode: actualMode,
      currentMode: actualMode,
    };
  }

  if (options.repair === true) {
    try {
      chmodSync(keyPath, constants.S_IRUSR | constants.S_IWUSR);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_PERMISSIONS_UNSAFE',
        keyPath,
        actualMode,
        `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has mode ${formatMode(actualMode)} (expected 0600) and chmod repair failed: ${detail}. Fix with: chmod 600 "${keyPath}"`,
      );
    }
    const after = lstatSync(keyPath);
    if (after.isSymbolicLink()) {
      // @sync-invariant none:local-only key-file symlink check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_SYMLINK_REFUSED',
        keyPath,
        null,
        `E_KEY_SYMLINK_REFUSED: key file ${keyPath} became a symbolic link during repair.`,
      );
    }
    const repairedMode = after.mode & 0o777;
    if (repairedMode !== REQUIRED_KEY_FILE_MODE) {
      // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_PERMISSIONS_UNSAFE',
        keyPath,
        repairedMode,
        `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} still has mode ${formatMode(repairedMode)} after chmod repair (expected 0600).`,
      );
    }
    return {
      ok: true,
      repaired: true,
      previousMode: actualMode,
      currentMode: repairedMode,
    };
  }

  // @sync-invariant none:local-only key-file permission check is device-local filesystem enforcement
  throw new KeyFilePermissionError(
    'E_KEY_PERMISSIONS_UNSAFE',
    keyPath,
    actualMode,
    `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has unsafe permissions ${formatMode(actualMode)} (expected 0600). Refusing to load. Fix with: chmod 600 "${keyPath}"`,
  );
}
