/**
 * Strict POSIX file-permission verification and TOCTOU-free reading for
 * signing and cache key files (T15383).
 *
 * Every key file that remains on disk MUST be verified as a regular file
 * (`isFile() === true`), never a symlink (`O_NOFOLLOW`), with exact POSIX mode
 * `0o600` (owner read/write only) on **every load** — never only at creation
 * time.
 *
 * {@link readVerifiedKeyFile} and {@link readVerifiedKeyFileSync} open the
 * file with `O_RDONLY | O_NOFOLLOW`, `fstat` the opened descriptor, verify
 * `isFile()` and `0o600` (optionally `fchmod(0o600)` + re-`fstat` when
 * `repair: true`), and read directly from that descriptor so there is no
 * symlink-swap TOCTOU window between check and read.
 *
 * @module core/identity/key-permissions
 * @task T15383
 */

import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { chmod, lstat, open } from 'node:fs/promises';
import type { SigningBrokerErrorCode } from '@cleocode/contracts/signing-identity.js';

/** Required POSIX file mode for persisted private key material. */
export const REQUIRED_KEY_FILE_MODE = 0o600;

/** Required POSIX directory mode for key / socket directories. */
export const REQUIRED_KEY_DIR_MODE = 0o700;

/** `O_NOFOLLOW` bit on POSIX; `0` on Windows where the flag does not exist. */
const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;

/** Error codes produced by key-file verification. */
export type KeyFilePermissionErrorCode = Extract<
  SigningBrokerErrorCode,
  'E_KEY_PERMISSIONS_UNSAFE' | 'E_KEY_SYMLINK_REFUSED' | 'E_KEY_NOT_REGULAR_FILE'
>;

/**
 * Options controlling key-file verification and reading helpers.
 */
export interface KeyPermissionOptions {
  /**
   * When `true`, attempt to repair non-`0o600` permissions via `fchmod`/`chmod`
   * to `0o600` and re-stat to prove the repair succeeded. Symlinks and
   * non-regular files are still unconditionally refused.
   *
   * @defaultValue false
   */
  readonly repair?: boolean;
  /** Platform override for tests. Defaults to `process.platform`. */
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
 * Typed error thrown when a key file is a symlink, is not a regular file, or
 * has permissions other than `0o600` on POSIX.
 */
export class KeyFilePermissionError extends Error {
  /** Machine-readable error code. */
  readonly code: KeyFilePermissionErrorCode;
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
    code: KeyFilePermissionErrorCode,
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
 * @internal
 */
function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

/**
 * Return `true` when an `open(..., O_NOFOLLOW)` error indicates a symbolic link
 * (`ELOOP` on POSIX, `EMLINK` on FreeBSD).
 *
 * @internal
 */
function isSymlinkOpenError(err: unknown): boolean {
  if (!(err instanceof Error) || !('code' in err)) return false;
  return err.code === 'ELOOP' || err.code === 'EMLINK';
}

/**
 * Verify that an existing key file is a regular file (never a symlink or
 * directory/FIFO/socket) and, on POSIX, has exact mode `0o600`.
 *
 * Propagates `ENOENT` untouched so callers can distinguish a missing file from
 * an insecure one.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns Verification result (including whether a repair occurred).
 * @throws {@link KeyFilePermissionError} When the file is a symlink, not a
 *   regular file, or has unsafe permissions.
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
  if (!stats.isFile()) {
    // @sync-invariant none:local-only key-file regular-file check is device-local filesystem enforcement
    throw new KeyFilePermissionError(
      'E_KEY_NOT_REGULAR_FILE',
      keyPath,
      null,
      `E_KEY_NOT_REGULAR_FILE: refusing to load key file ${keyPath} because it is not a regular file.`,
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
    if (!after.isFile()) {
      // @sync-invariant none:local-only key-file regular-file check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_NOT_REGULAR_FILE',
        keyPath,
        null,
        `E_KEY_NOT_REGULAR_FILE: key file ${keyPath} is not a regular file after repair.`,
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
 * Synchronous twin of {@link verifyKeyFilePermissions}.
 *
 * Propagates `ENOENT` untouched.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns Verification result (including whether a repair occurred).
 * @throws {@link KeyFilePermissionError} When the file is a symlink, not a
 *   regular file, or has unsafe permissions.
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
  if (!stats.isFile()) {
    // @sync-invariant none:local-only key-file regular-file check is device-local filesystem enforcement
    throw new KeyFilePermissionError(
      'E_KEY_NOT_REGULAR_FILE',
      keyPath,
      null,
      `E_KEY_NOT_REGULAR_FILE: refusing to load key file ${keyPath} because it is not a regular file.`,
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
    if (!after.isFile()) {
      // @sync-invariant none:local-only key-file regular-file check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_NOT_REGULAR_FILE',
        keyPath,
        null,
        `E_KEY_NOT_REGULAR_FILE: key file ${keyPath} is not a regular file after repair.`,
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
 * Open `keyPath` with `O_RDONLY | O_NOFOLLOW`, verify `fstat` (`isFile()` and
 * POSIX mode `0o600`, optionally repairing via `fchmod`), and read UTF-8
 * contents directly from the verified file descriptor (no TOCTOU window).
 *
 * Propagates `ENOENT` untouched.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns UTF-8 contents and permission verification result.
 * @throws {@link KeyFilePermissionError} On symlink, non-regular file, or unsafe mode.
 * @task T15383
 */
export async function readVerifiedKeyFile(
  keyPath: string,
  options: KeyPermissionOptions = {},
): Promise<{ readonly content: string; readonly check: KeyPermissionCheckResult }> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(keyPath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    if (isSymlinkOpenError(err)) {
      // @sync-invariant none:local-only O_NOFOLLOW symlink check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_SYMLINK_REFUSED',
        keyPath,
        null,
        `E_KEY_SYMLINK_REFUSED: refusing to open key file ${keyPath} because it is a symbolic link.`,
      );
    }
    throw err;
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      // @sync-invariant none:local-only key-file fstat regular-file check is device-local
      throw new KeyFilePermissionError(
        'E_KEY_NOT_REGULAR_FILE',
        keyPath,
        null,
        `E_KEY_NOT_REGULAR_FILE: refusing to read key file ${keyPath} because it is not a regular file.`,
      );
    }

    const effectivePlatform = options.platform ?? process.platform;
    let check: KeyPermissionCheckResult;
    if (effectivePlatform === 'win32') {
      check = { ok: true, repaired: false, previousMode: null, currentMode: null };
    } else {
      const actualMode = stats.mode & 0o777;
      if (actualMode === REQUIRED_KEY_FILE_MODE) {
        check = { ok: true, repaired: false, previousMode: actualMode, currentMode: actualMode };
      } else if (options.repair === true) {
        try {
          await handle.chmod(constants.S_IRUSR | constants.S_IWUSR);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // @sync-invariant none:local-only key-file fchmod check is device-local
          throw new KeyFilePermissionError(
            'E_KEY_PERMISSIONS_UNSAFE',
            keyPath,
            actualMode,
            `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has mode ${formatMode(actualMode)} (expected 0600) and fchmod repair failed: ${detail}. Fix with: chmod 600 "${keyPath}"`,
          );
        }
        const after = await handle.stat();
        const repairedMode = after.mode & 0o777;
        if (repairedMode !== REQUIRED_KEY_FILE_MODE) {
          // @sync-invariant none:local-only key-file fchmod re-check is device-local
          throw new KeyFilePermissionError(
            'E_KEY_PERMISSIONS_UNSAFE',
            keyPath,
            repairedMode,
            `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} still has mode ${formatMode(repairedMode)} after repair (expected 0600).`,
          );
        }
        check = {
          ok: true,
          repaired: true,
          previousMode: actualMode,
          currentMode: repairedMode,
        };
      } else {
        // @sync-invariant none:local-only key-file mode check is device-local
        throw new KeyFilePermissionError(
          'E_KEY_PERMISSIONS_UNSAFE',
          keyPath,
          actualMode,
          `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has unsafe permissions ${formatMode(actualMode)} (expected 0600). Refusing to load. Fix with: chmod 600 "${keyPath}"`,
        );
      }
    }

    const content = await handle.readFile({ encoding: 'utf8' });
    return { content, check };
  } finally {
    await handle.close();
  }
}

/**
 * Synchronous twin of {@link readVerifiedKeyFile}: opens `keyPath` with
 * `O_RDONLY | O_NOFOLLOW`, verifies `fstatSync` (`isFile()` and `0o600`), and
 * reads UTF-8 directly from the opened file descriptor.
 *
 * Propagates `ENOENT` untouched.
 *
 * @param keyPath - Absolute path to the key file.
 * @param options - Optional repair and platform settings.
 * @returns UTF-8 contents and permission verification result.
 * @throws {@link KeyFilePermissionError} On symlink, non-regular file, or unsafe mode.
 * @task T15383
 */
export function readVerifiedKeyFileSync(
  keyPath: string,
  options: KeyPermissionOptions = {},
): { readonly content: string; readonly check: KeyPermissionCheckResult } {
  let fd: number;
  try {
    fd = openSync(keyPath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    if (isSymlinkOpenError(err)) {
      // @sync-invariant none:local-only O_NOFOLLOW symlink check is device-local filesystem enforcement
      throw new KeyFilePermissionError(
        'E_KEY_SYMLINK_REFUSED',
        keyPath,
        null,
        `E_KEY_SYMLINK_REFUSED: refusing to open key file ${keyPath} because it is a symbolic link.`,
      );
    }
    throw err;
  }

  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      // @sync-invariant none:local-only key-file fstat regular-file check is device-local
      throw new KeyFilePermissionError(
        'E_KEY_NOT_REGULAR_FILE',
        keyPath,
        null,
        `E_KEY_NOT_REGULAR_FILE: refusing to read key file ${keyPath} because it is not a regular file.`,
      );
    }

    const effectivePlatform = options.platform ?? process.platform;
    let check: KeyPermissionCheckResult;
    if (effectivePlatform === 'win32') {
      check = { ok: true, repaired: false, previousMode: null, currentMode: null };
    } else {
      const actualMode = stats.mode & 0o777;
      if (actualMode === REQUIRED_KEY_FILE_MODE) {
        check = { ok: true, repaired: false, previousMode: actualMode, currentMode: actualMode };
      } else if (options.repair === true) {
        try {
          fchmodSync(fd, constants.S_IRUSR | constants.S_IWUSR);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // @sync-invariant none:local-only key-file fchmod check is device-local
          throw new KeyFilePermissionError(
            'E_KEY_PERMISSIONS_UNSAFE',
            keyPath,
            actualMode,
            `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has mode ${formatMode(actualMode)} (expected 0600) and fchmod repair failed: ${detail}. Fix with: chmod 600 "${keyPath}"`,
          );
        }
        const after = fstatSync(fd);
        const repairedMode = after.mode & 0o777;
        if (repairedMode !== REQUIRED_KEY_FILE_MODE) {
          // @sync-invariant none:local-only key-file fchmod re-check is device-local
          throw new KeyFilePermissionError(
            'E_KEY_PERMISSIONS_UNSAFE',
            keyPath,
            repairedMode,
            `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} still has mode ${formatMode(repairedMode)} after repair (expected 0600).`,
          );
        }
        check = {
          ok: true,
          repaired: true,
          previousMode: actualMode,
          currentMode: repairedMode,
        };
      } else {
        // @sync-invariant none:local-only key-file mode check is device-local
        throw new KeyFilePermissionError(
          'E_KEY_PERMISSIONS_UNSAFE',
          keyPath,
          actualMode,
          `E_KEY_PERMISSIONS_UNSAFE: key file ${keyPath} has unsafe permissions ${formatMode(actualMode)} (expected 0600). Refusing to load. Fix with: chmod 600 "${keyPath}"`,
        );
      }
    }

    const content = readFileSync(fd, { encoding: 'utf8' });
    return { content, check };
  } finally {
    closeSync(fd);
  }
}
