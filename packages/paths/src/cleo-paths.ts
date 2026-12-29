/**
 * CLEO-bound platform path helpers.
 *
 * Pre-binds {@link createPlatformPathsResolver} to `(appName='cleo', homeEnvVar='CLEO_HOME')`
 * and exposes the cleo-specific helpers every other CLEO package needs:
 * `getCleoHome`, `getCleoPlatformPaths`, `getCleoSystemInfo`, and
 * `getCleoTemplatesTildePath`.
 *
 * @task T1883
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
// T11280: node:sqlite is loaded LAZILY (via createRequire below) rather than as
// an eager top-level value import. @cleocode/paths is imported transitively by
// core's sqlite.ts; an eager `node:sqlite` import here pulls the native binding
// in at module-load, defeating the lazy-init invariant proven by core's
// sqlite-lazy-init.test.ts (T1331). Only resolveCanonicalCleoDir's nexus-registry
// lookup actually opens a database.
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import envPaths from 'env-paths';
import { boundedExecOptions } from './exec-path.js';
import {
  createPlatformPathsResolver,
  type PlatformPaths,
  type SystemInfo,
} from './platform-paths.js';
import { readPortableProjectId, type TrackedIdentityFile } from './portable-project-id.js';

const TEMPLATES_SUBDIR = 'templates';

/** Machine-local background job registry, relative to the project root. */
export const BACKGROUND_JOBS_FILE = join('.cleo', 'background-jobs.json');

/**
 * Returns the `node:sqlite` `DatabaseSync` constructor, loaded on first use.
 *
 * Loaded via `createRequire` so that importing this module does not eagerly pull
 * in `node:sqlite` — preserving the lazy-init invariant (T1331/T11280).
 *
 * @internal
 */
function getDatabaseSyncCtor(): new (
  ...args: ConstructorParameters<typeof DatabaseSyncType>
) => DatabaseSyncType {
  const _require = createRequire(import.meta.url);
  const mod = _require('node:sqlite') as {
    DatabaseSync: new (...args: ConstructorParameters<typeof DatabaseSyncType>) => DatabaseSyncType;
  };
  return mod.DatabaseSync;
}

const cleoResolver = createPlatformPathsResolver('cleo', 'CLEO_HOME', 'CLEO_CONFIG_HOME');

/**
 * Get OS-appropriate paths for CLEO's global directories.
 *
 * Linux:   `~/.local/share/cleo` | macOS: `~/Library/Application Support/cleo`
 * Windows: `%LOCALAPPDATA%\cleo\Data`
 *
 * The `CLEO_HOME` env var overrides the `data` field. Read fresh on every call.
 *
 * @public
 */
export function getCleoPlatformPaths(): PlatformPaths {
  return cleoResolver.getPlatformPaths();
}

/**
 * Get the absolute path to CLEO's global data directory.
 *
 * Equivalent to `getCleoPlatformPaths().data` — exposed as a stable named
 * helper because `getCleoHome()` is the most common consumer call.
 *
 * @public
 */
export function getCleoHome(): string {
  return cleoResolver.getPlatformPaths().data;
}

/**
 * Strict upper bound (in UTF-8 bytes) on every warm socket path derived by
 * {@link getWarmSocketPath} (T15741).
 *
 * @public
 */
export const WARM_SOCKET_MAX_BYTES = 64;

/**
 * Optional platform/environment overrides for {@link getWarmSocketPath}.
 *
 * @public
 */
export interface WarmSocketPathOptions {
  /** Target OS platform (`process.platform` by default). */
  readonly platform?: NodeJS.Platform;
  /** Override for `XDG_RUNTIME_DIR` (`process.env.XDG_RUNTIME_DIR` by default). */
  readonly xdgRuntimeDir?: string;
  /** Override for POSIX user id (`process.getuid?.()` by default). */
  readonly uid?: number;
}

/**
 * Derive the warm CLI daemon's socket path under a hash-shortened runtime
 * directory, guaranteed to stay strictly under {@link WARM_SOCKET_MAX_BYTES}
 * (64 UTF-8 bytes) on every platform regardless of `CLEO_HOME` length (T15741).
 *
 * macOS caps Unix domain socket `sun_path` at 104 bytes (`UNIX_PATH_MAX`), so
 * placing `warm.sock` under `<CLEO_HOME>/run/` fails whenever `CLEO_HOME` is
 * long (such as macOS's `~/Library/Application Support/cleo` or test sandboxes).
 *
 * Derivation (mirrored verbatim in `crates/cleo-warm-client/src/main.rs`):
 * - `hash12`: first 12 lowercase hex chars of `SHA-256(cleoHome)` after
 *   trimming trailing `/` and `\` (preserving root `/`).
 * - Windows: `\\.\pipe\cleo-w-<hash12>` (28 bytes).
 * - Unix with absolute `XDG_RUNTIME_DIR` where `<xdg>/cleo-w-<hash12>/warm.sock`
 *   is under 64 UTF-8 bytes: uses that path.
 * - Unix fallback: `/tmp/cleo-w-<uid>-<hash12>/warm.sock` (omitting `<uid>-`
 *   if it would reach 64 bytes).
 *
 * @param cleoHome - CLEO home directory. @defaultValue getCleoHome()
 * @param opts - Optional platform/env overrides for cross-platform tests.
 * @returns Platform-safe socket path strictly shorter than 64 UTF-8 bytes.
 * @public
 * @task T15741
 */
export function getWarmSocketPath(
  cleoHome: string = getCleoHome(),
  opts: WarmSocketPathOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const trimmed = cleoHome.length > 1 ? cleoHome.replace(/[\\/]+$/, '') : cleoHome;
  const normalized = trimmed.length > 0 ? trimmed : cleoHome;
  const hash12 = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\cleo-w-${hash12}`;
  }
  const rawXdg = opts.xdgRuntimeDir ?? process.env['XDG_RUNTIME_DIR'];
  if (rawXdg?.startsWith('/')) {
    const xdg = rawXdg.length > 1 ? rawXdg.replace(/\/+$/, '') : rawXdg;
    const candidate = `${xdg}/cleo-w-${hash12}/warm.sock`;
    if (Buffer.byteLength(candidate, 'utf8') < WARM_SOCKET_MAX_BYTES) {
      return candidate;
    }
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (uid !== undefined && Number.isInteger(uid) && uid >= 0) {
    const candidate = `/tmp/cleo-w-${uid}-${hash12}/warm.sock`;
    if (Buffer.byteLength(candidate, 'utf8') < WARM_SOCKET_MAX_BYTES) {
      return candidate;
    }
  }
  return `/tmp/cleo-w-${hash12}/warm.sock`;
}

/**
 * Derive a 12-character lowercase hex key identifying a warm socket path
 * (first 12 hex chars of `SHA-256(socketPath)`).
 *
 * Used to key per-socket `warm-<key>.token`, `warm-<key>.lock`, and
 * `warm-<key>.json` files under `<CLEO_HOME>/run/` so daemons bound to
 * different sockets (e.g. differing `XDG_RUNTIME_DIR` values or a legacy
 * `<CLEO_HOME>/run/warm.sock` daemon idling out after upgrade) never
 * overwrite or remove each other's token, lock, or state files (T15741).
 *
 * Mirrored verbatim in `crates/cleo-warm-client/src/main.rs`.
 *
 * @param socketPath - Resolved warm socket path from {@link getWarmSocketPath}.
 * @returns 12-character lowercase hex digest.
 * @public
 * @task T15741
 */
export function getWarmSocketKey(socketPath: string): string {
  return createHash('sha256').update(socketPath, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Get the canonical absolute path to CLEO's global `config.json`.
 *
 * Lives in the OS config directory (`getCleoPlatformPaths().config`),
 * overridden by `CLEO_CONFIG_HOME`:
 *   - Linux:   `$XDG_CONFIG_HOME/cleo/config.json` (`~/.config/cleo/config.json`)
 *   - macOS:   `~/Library/Preferences/cleo/config.json`
 *   - Windows: `%APPDATA%\cleo\Config\config.json`
 *
 * Single source of truth for every global config reader and writer
 * (`cleo config --global`, `cleo setup`, first-run detection, LLM config,
 * logger, sentient daemon, curator, global scaffold, daemon service installer).
 *
 * @returns Absolute path to the canonical global `config.json`. Not created.
 *
 * @public
 * @task T15338
 */
export function getGlobalConfigPath(): string {
  return join(cleoResolver.getPlatformPaths().config, 'config.json');
}

/**
 * Return whether two config file paths resolve to the same physical file
 * (identical canonical path, identical canonical parent + basename, or same
 * `(dev, ino)` on disk).
 *
 * @internal
 */
function isSameGlobalConfigFile(a: string, b: string): boolean {
  if (canonicalizePath(a) === canonicalizePath(b)) return true;
  if (
    basename(a) === basename(b) &&
    canonicalizePath(dirname(a)) === canonicalizePath(dirname(b))
  ) {
    return true;
  }
  if (existsSync(a) && existsSync(b)) {
    try {
      const sa = statSync(a);
      const sb = statSync(b);
      if (sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino) return true;
    } catch {
      // Fall through to lexical/canonical verdict above.
    }
  }
  return false;
}

/**
 * Return every distinct legacy global `config.json` path in descending
 * precedence order:
 *   1. `<getCleoHome()>/config.json` (data directory)
 *   2. `~/.cleo/config.json` (legacy home directory, when distinct)
 *
 * Any candidate resolving to the same canonical path or inode as
 * {@link getGlobalConfigPath} (or as an earlier candidate) is excluded.
 * Strictly read-only — creates nothing on disk.
 *
 * @returns Distinct legacy `config.json` paths.
 *
 * @public
 * @task T15338
 */
export function getLegacyGlobalConfigPaths(): string[] {
  const canonical = getGlobalConfigPath();
  const candidates = [
    join(getCleoHome(), 'config.json'),
    join(resolveLegacyCleoDir(), 'config.json'),
  ];
  const distinct: string[] = [];
  for (const candidate of candidates) {
    if (isSameGlobalConfigFile(candidate, canonical)) continue;
    if (distinct.some((prev) => isSameGlobalConfigFile(prev, candidate))) continue;
    distinct.push(candidate);
  }
  return distinct;
}

/** The platform data directory before a CLEO_HOME override, for locating an earlier installation. */
export function getDefaultCleoHome(): string {
  return envPaths('cleo', { suffix: '' }).data;
}

/**
 * Get the absolute path to CLEO's global state directory.
 *
 * State is data CLEO keeps between runs but can rebuild or lose: warn-once
 * caches, deprecation telemetry, cleanup audit logs.
 *
 * Linux:   `$XDG_STATE_HOME/cleo` (default `~/.local/state/cleo`)
 * macOS:   `<getCleoHome()>/state` (`~/Library/Application Support/cleo/state`)
 * Windows: `<getCleoHome()>/state` (`%LOCALAPPDATA%\cleo\Data\state`)
 *
 * macOS and Windows have no XDG state dir, so state lives beside the data it
 * describes and follows a `CLEO_HOME` override.
 *
 * @param home - Home to inspect on platforms with per-home state.
 * @returns Absolute path of the state directory. Not created.
 *
 * @public
 * @task T12602
 */
export function getCleoStateDir(home?: string): string {
  const paths = cleoResolver.getPlatformPaths();
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return join(home ?? paths.data, 'state');
  }
  // env-paths maps `log` to $XDG_STATE_HOME/<app> on Linux.
  return paths.log;
}

/**
 * Get the root of CLEO's scratch space: `<OS cache dir>/scratch`.
 *
 * Every temporary directory CLEO creates lives below this root, allocated and
 * released through core's scratch API (`allocateScratch`/`releaseScratch`),
 * which records an owner, purpose and expiry beside each directory so a
 * crashed process's leftovers can be found and removed (T15068 · D11282).
 *
 * Linux:   `$XDG_CACHE_HOME/cleo/scratch` (default `~/.cache/cleo/scratch`)
 * macOS:   `~/Library/Caches/cleo/scratch`
 * Windows: `%LOCALAPPDATA%\cleo\Cache\scratch`
 *
 * @returns Absolute path of the scratch root. Not created.
 *
 * @public
 * @task T15068
 */
export function getCleoScratchRoot(): string {
  return join(cleoResolver.getPlatformPaths().cache, 'scratch');
}

/**
 * Path of the persisted stable device id — `<cleoHome>/device-id`.
 *
 * Core's `getStableDeviceId()` creates it; `@cleocode/worktree` reads it to
 * decide whether a worktree lock holder's pid can be probed on this device
 * (T12506). One path, two readers.
 *
 * @returns Absolute path of the device-id file.
 *
 * @public
 * @task T12506
 */
export function resolveStableDeviceIdPath(): string {
  return join(getCleoHome(), 'device-id');
}

/**
 * Path of the Cleo Nexus session store — `<cleoHome>/nexus-credentials.json`.
 *
 * Holds 9.24-style account sessions only and stays format version 1, so a
 * downgraded CLI can always read it (cleo-nexus device contract §2.2,
 * finding 8). Machine-local: never inside a project directory.
 *
 * @returns Absolute path of the session store. Not created.
 *
 * @public
 * @task T12867
 */
export function resolveNexusCredentialsPath(): string {
  return join(getCleoHome(), 'nexus-credentials.json');
}

/**
 * Path of the Cleo Nexus device store — `<cleoHome>/nexus-device.json`.
 *
 * Holds this home's Nexus device identities, their private keys and device
 * credentials (cleo-nexus device contract §2.2, §2.4). Separate from
 * {@link resolveNexusCredentialsPath} so a CLI that predates device
 * credentials never reads or rewrites it. Machine-local: never inside a
 * project directory, never synced or exported.
 *
 * @returns Absolute path of the device store. Not created.
 *
 * @public
 * @task T12867
 */
export function resolveNexusDevicePath(): string {
  return join(getCleoHome(), 'nexus-device.json');
}

/**
 * Path of this machine's cloud vault state — `<cleoHome>/nexus-vault.json`.
 *
 * Machine-local and secret-free: per stream, the snapshot this machine last
 * pushed or restored and the signer trust state it has learned (T12336).
 *
 * @returns Absolute path of the vault state file.
 */
export function resolveNexusVaultStatePath(): string {
  return join(getCleoHome(), 'nexus-vault.json');
}

/**
 * Path of this device's sync replica registry —
 * `<cleoStateDir>/sync/replicas-<deviceId>.json`.
 *
 * The registry is machine-local device state and never synced (journal spec
 * N6). It lives in the state dir, not in a store and not beside synced data,
 * and its name carries the device id, so a copy of the state dir that lands
 * on another device is not read there.
 *
 * @param deviceId - The stable device id (`getStableDeviceId()`).
 * @param home - Home to inspect on platforms with per-home state.
 * @returns Absolute path of the registry file. Not created.
 * @throws {Error} When `deviceId` is not a plain identifier.
 *
 * @public
 * @task T12342
 */
export function resolveSyncReplicaRegistryPath(deviceId: string, home?: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) {
    throw new Error(`invalid device id for the sync replica registry: ${deviceId}`);
  }
  return join(getCleoStateDir(home), 'sync', `replicas-${deviceId}.json`);
}

/**
 * Get a cached system information snapshot scoped to CLEO.
 *
 * Includes platform, architecture, hostname, Node version, and resolved
 * CLEO paths. Captured once per process and reused — invalidate via
 * {@link _resetCleoPlatformPathsCache} in tests if needed.
 *
 * @public
 */
export function getCleoSystemInfo(): SystemInfo {
  return cleoResolver.getSystemInfo();
}

/**
 * Get the CLEO templates directory as a tilde-prefixed path for use in
 * `@`-references (AGENTS.md, CLAUDE.md, etc.). Cross-platform: replaces
 * the user's home directory with `~` so the reference resolves consistently
 * when an LLM provider expands `~` at runtime.
 *
 * @returns Tilde-prefixed path like `"~/.local/share/cleo/templates"` on Linux
 *
 * @example
 * ```typescript
 * const ref = `@${getCleoTemplatesTildePath()}/CLEO-INJECTION.md`;
 * // "@~/.local/share/cleo/templates/CLEO-INJECTION.md"  (Linux)
 * ```
 *
 * @public
 */
export function getCleoTemplatesTildePath(): string {
  const cleoHome = getCleoHome();
  // Use posix-style join when the path uses forward slashes (e.g. test
  // overrides or Unix-style paths on any platform) to avoid converting
  // separators to backslashes on Windows.
  const absPath =
    cleoHome.includes('/') && !cleoHome.includes('\\')
      ? `${cleoHome}/${TEMPLATES_SUBDIR}`
      : join(cleoHome, TEMPLATES_SUBDIR);
  const home = homedir();
  if (absPath.startsWith(home)) {
    const relative = absPath.slice(home.length).replace(/\\/g, '/');
    return `~${relative}`;
  }
  return absPath;
}

/**
 * Get the CLEO templates directory as a stable tilde-prefixed path for use in
 * `@`-references written into shared files (e.g. `~/.agents/AGENTS.md`).
 *
 * Unlike {@link getCleoTemplatesTildePath}, this function is **immune to
 * `CLEO_HOME` overrides**. It derives the reference from `homedir()` alone
 * via the canonical `~/.cleo` symlink path, which is always stable regardless
 * of the current `CLEO_HOME` env var value.
 *
 * This is the correct function to use when writing a template reference into
 * a file that persists across sessions (e.g. the global `~/.agents/AGENTS.md`
 * hub). Using {@link getCleoTemplatesTildePath} there causes test environments
 * — which override `CLEO_HOME` to a temp directory — to write stale temp-path
 * blocks into the real AGENTS.md on every test run (T9020 / T1929).
 *
 * @returns `"~/.cleo/templates"` on all platforms — resolves via the `~/.cleo`
 *   symlink to the OS-appropriate canonical data directory at runtime.
 *
 * @example
 * ```typescript
 * const ref = `@${getCanonicalTemplatesTildePath()}/CLEO-INJECTION.md`;
 * // "@~/.cleo/templates/CLEO-INJECTION.md"
 * ```
 *
 * @public
 */
export function getCanonicalTemplatesTildePath(): string {
  // Always return the stable ~/.cleo symlink path. This symlink is created by
  // bootstrapGlobalCleo() and always points to the OS-appropriate canonical data
  // directory (e.g. ~/.local/share/cleo on Linux). Using this path here ensures
  // that CLEO_HOME overrides in test environments do NOT pollute shared files.
  return '~/.cleo/templates';
}

/**
 * File named by a `CAAMP:SOURCE` stamp in an instruction file (T16622).
 *
 * A stamp in a file that gets committed says `~/.cleo/…`, so it carries no path
 * of one machine. That prefix means the CLEO home here, linked or not.
 *
 * @param encoded - URL-encoded path as stamped.
 * @returns The path to read on this machine.
 *
 * @example
 * ```typescript
 * resolveInstructionSource('~%2F.cleo%2Ftemplates%2FCLEO-INJECTION.md');
 * // "/home/u/.local/share/cleo/templates/CLEO-INJECTION.md"
 * ```
 *
 * @public
 */
export function resolveInstructionSource(encoded: string): string {
  let source = encoded;
  try {
    source = decodeURIComponent(encoded);
  } catch {
    // Not URL-encoded: the stamp holds the path itself.
  }
  return source.startsWith('~/.cleo/') ? join(getCleoHome(), source.slice(8)) : source;
}

/**
 * Resolve the legacy `~/.cleo` directory, with optional explicit override.
 *
 * On a fully-bootstrapped install `~/.cleo` is a symlink to {@link getCleoHome}
 * (see `ensureCleoSymlink` in `@cleocode/core/bootstrap`), so writes through
 * this path land in the canonical OS-appropriate location. The override
 * argument takes precedence and is the standard wiring for CLI commands that
 * accept a `--cleo-dir` flag (`cleo daemon`, `cleo gc`, …).
 *
 * This helper centralizes the `args['--cleo-dir'] ?? join(homedir(), '.cleo')`
 * pattern that was previously duplicated across the CLI surface. Prefer
 * {@link getCleoHome} when you need the canonical (post-XDG) data directory
 * and there is no legacy-path or `--cleo-dir` override semantic.
 *
 * @param override - Explicit override (typically the `--cleo-dir` CLI arg)
 * @returns Absolute path to the resolved `.cleo` directory
 *
 * @example
 * ```typescript
 * // CLI handler
 * const cleoDir = resolveLegacyCleoDir(args['cleo-dir'] as string | undefined);
 * // Bootstrap migration probe
 * const legacyPath = resolveLegacyCleoDir();
 * ```
 *
 * @public
 */
export function resolveLegacyCleoDir(override?: string): string {
  if (override) return override;
  return join(homedir(), '.cleo');
}

/**
 * Result of {@link resolveProjectByCwd} — the project identity resolved
 * from walking up from a working directory.
 *
 * @public
 */
export interface ResolvedProject {
  /**
   * The project's portable identity (ADR-094, T12470, T12716): the tracked
   * `.cleo/project.json` id (or the legacy `.cleo/project-id`) when valid,
   * otherwise the `projectId` cached in `.cleo/project-info.json`. Never
   * derived from the path. Treat it as an
   * opaque string — ids of every historical shape (UUID, 12-hex, legacy) occur.
   */
  projectId: string;
  /** Absolute realpath to the project root directory. */
  projectRoot: string;
  /** The `projectId` recorded in `project-info.json`, if present. */
  legacyUUID?: string;
  /**
   * Which declaration supplied {@link ResolvedProject.projectId}. Optional so
   * callers that construct a `ResolvedProject` themselves keep compiling;
   * {@link resolveProjectByCwd} always sets it.
   */
  source?: DeclaredProjectIdentity['source'];
}

/**
 * A project identity declared by files inside `<root>/.cleo/` — the only
 * sources that may name a project (ADR-094, T12470).
 *
 * @public
 */
export interface DeclaredProjectIdentity {
  /** The opaque project id. */
  readonly projectId: string;
  /**
   * `tracked` = `.cleo/project.json` or the legacy `.cleo/project-id`;
   * `project-info` = the device-local cache in `.cleo/project-info.json`.
   */
  readonly source: 'tracked' | 'project-info';
  /** Which tracked file supplied the id, when `source` is `tracked` (T12716). */
  readonly trackedFile?: TrackedIdentityFile;
  /** The committed display name, when `.cleo/project.json` declares one (T12716). */
  readonly name?: string;
  /** The `projectId` recorded in `project-info.json`, when that file has one. */
  readonly infoProjectId?: string;
}

/**
 * Read the `projectId` field from `<root>/.cleo/project-info.json`.
 * Returns `undefined` when the file is absent, unparseable or has no id.
 */
function _readProjectInfoId(projectRoot: string): string | undefined {
  try {
    const raw = readFileSync(join(projectRoot, '.cleo', 'project-info.json'), 'utf-8');
    const data = JSON.parse(raw) as Record<string, unknown>;
    return typeof data.projectId === 'string' && data.projectId.length > 0
      ? data.projectId
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the identity a project root DECLARES, in precedence order (T12470,
 * T12716):
 *
 *   1. the tracked, write-once id: `.cleo/project.json`, else the legacy
 *      `.cleo/project-id` ({@link readPortableProjectId}, ADR-094);
 *   2. the `projectId` cached in `.cleo/project-info.json`.
 *
 * The tracked id always wins; a disagreeing cache is reported by
 * `cleo doctor project-identity` and re-keyed only by its `--resolve`.
 * A malformed tracked file is skipped here (it is reported by
 * `cleo doctor project-identity`) and never replaced by a derived value.
 * Nothing about the path — its spelling, realpath, git root or remote — takes
 * part: moving or re-cloning a project keeps its id.
 *
 * @param projectRoot - Directory containing `.cleo/`.
 * @returns The declared identity, or `null` when the root declares none.
 *
 * @example
 * ```ts
 * readDeclaredProjectIdentity('/repo'); // { projectId: 'c78d09c3a8ee', source: 'tracked' }
 * ```
 *
 * @public
 * @task T12470
 */
export function readDeclaredProjectIdentity(projectRoot: string): DeclaredProjectIdentity | null {
  const infoProjectId = _readProjectInfoId(projectRoot);
  const tracked = readPortableProjectId(projectRoot);
  if (tracked.status === 'valid') {
    return {
      projectId: tracked.projectId,
      source: 'tracked',
      ...(tracked.file !== undefined && { trackedFile: tracked.file }),
      ...(tracked.name !== undefined && { name: tracked.name }),
      ...(infoProjectId !== undefined && { infoProjectId }),
    };
  }
  if (infoProjectId !== undefined) {
    return { projectId: infoProjectId, source: 'project-info', infoProjectId };
  }
  return null;
}

/**
 * Whether `<dir>/.git` is a DIRECTORY (a git toplevel). A linked worktree's
 * `.git` is a gitlink FILE: a tracked-only `.cleo/` there is not a project
 * root, matching core's `validateProjectRoot` (T12716 review finding 8).
 */
function _isGitDirectory(dir: string): boolean {
  try {
    return statSync(join(dir, '.git')).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Path fingerprint (alias key only — never an identity, T12470)
// ---------------------------------------------------------------------------

/**
 * Synchronously find the git root for a given directory.
 * Returns `null` if the directory is not inside a git repo.
 */
function _findGitRootSync(fromPath: string): string | null {
  try {
    const stdout = execFileSync(
      'git',
      ['rev-parse', '--show-toplevel'],
      boundedExecOptions({
        cwd: resolve(fromPath),
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    return resolve(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * Synchronously find the primary git remote URL (origin fetch URL).
 * Returns `null` when there are no remotes or git is unavailable.
 */
function _findGitRemoteUrlSync(fromPath: string): string | null {
  try {
    const stdout = execFileSync(
      'git',
      ['remote', 'get-url', 'origin'],
      boundedExecOptions({
        cwd: resolve(fromPath),
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    const url = stdout.trim();
    return url || null;
  } catch {
    return null;
  }
}

/**
 * Read the project name from `.cleo/project-info.json` (if present).
 * Non-fatal on any I/O or parse error.
 *
 * Deliberately NOT the display name (`.cleo/project.json`, T12716): this value
 * is an input to the path fingerprint, a legacy alias KEY that must keep
 * matching the keys older builds recorded. A rename never changes it.
 */
function _readProjectInfoName(repoRoot: string): string | undefined {
  try {
    const raw = readFileSync(join(repoRoot, '.cleo', 'project-info.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { name?: unknown };
    return typeof parsed.name === 'string' ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Canonicalize a filesystem path across operating systems — resolve symlinks
 * and mount/alias divergence (macOS `/var` → `/private/var`, Windows
 * drive-letter case + 8.3 short names, Linux bind-mounts) via
 * {@link realpathSync}.
 *
 * Falls back to the lexically-resolved absolute path when the target does not
 * exist on disk, so identity/root computations never throw for a moved,
 * deleted, or not-yet-created project path.
 *
 * **SSoT:** this is the single path-canonicalization entry point for the CLEO
 * SDK. Never call `realpathSync` ad-hoc for path identity — route through here
 * so the OS-specific normalization stays consistent across every consumer and
 * test (notably the macOS `/var` vs `/private/var` split).
 *
 * @param p - A relative or absolute filesystem path.
 * @returns The realpath-canonicalized absolute path, or the lexically-resolved
 *   absolute path when the target does not exist.
 *
 * @public
 * @task T11023
 */
export function canonicalizePath(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    // Target does not exist (moved / deleted / not-yet-created) — the
    // lexically-resolved absolute path is the best canonical form available.
    return resolved;
  }
}

/**
 * Compute the path-derived fingerprint `sha256(gitRoot|name|remote)[0:12]`.
 *
 * **Not an identity (T12470, supersedes the T9149/T11023 design).** A project
 * is identified only by its declared id ({@link readDeclaredProjectIdentity}).
 * This fingerprint survives solely as a LOOKUP KEY into
 * `nexus_project_id_aliases`, so ids that older CLEO versions derived from a
 * path keep resolving to the project that now owns them. Never return it as a
 * project id and never mint a registry row from it.
 *
 * @param repoPath - Absolute path to the project root.
 * @returns The 12-hex-char path fingerprint.
 *
 * @public
 * @task T12470
 */
export function computePathFingerprintId(repoPath: string): string {
  const realRepoPath = canonicalizePath(repoPath);

  const gitRoot = _findGitRootSync(realRepoPath);
  const effectiveRoot = gitRoot ?? realRepoPath;

  const remoteUrl = gitRoot ? _findGitRemoteUrlSync(gitRoot) : null;
  const projectName = _readProjectInfoName(effectiveRoot);

  const fingerprint = [effectiveRoot, projectName ?? '', remoteUrl ?? ''].join('|');
  return createHash('sha256').update(fingerprint).digest('hex').substring(0, 12);
}

/**
 * Former name of {@link computePathFingerprintId}.
 *
 * @deprecated T12470 — the value is a path fingerprint (alias key), not a
 * project id. Use {@link readDeclaredProjectIdentity} for identity and
 * {@link computePathFingerprintId} for alias lookups.
 */
export const computeCanonicalProjectId: (repoPath: string) => string = computePathFingerprintId;

/**
 * Compute the legacy base64url(path) ID for a given path.
 *
 * **Canonical source** for this function. `@cleocode/core` re-exports
 * from here via `nexus/identity.ts`. This is the old algorithm used
 * before T9149 W5: `Buffer.from(path).toString('base64url').slice(0, 32)`.
 */
export function legacyProjectId(repoPath: string): string {
  return Buffer.from(repoPath).toString('base64url').slice(0, 32);
}

/** A project and one path recorded for it, as read from the registry (T12589). */
export interface RecordedProjectPath {
  /** Immutable project id. */
  readonly projectId: string;
  /** A path recorded for the project (registry row or location). */
  readonly path: string;
}

/**
 * Every project that can claim an alias key (T12589): the alias row's owner
 * plus each project with a recorded path whose {@link legacyProjectId} is the
 * key.
 *
 * The legacy id encodes only the first 24 bytes of a path, so every project
 * under a long shared prefix (`/Users/<name>/projects/…`) derives the SAME
 * key. A key with more than one claimant is ambiguous: it names no project,
 * and a resolver must refuse it rather than return whichever project happened
 * to record it first. A non-legacy key (full-path fingerprint, UUID) is never
 * derived from a path by this function, so only its owner claims it.
 *
 * @param alias - The alias key being resolved or recorded.
 * @param owner - `canonical_id` of the alias row for `alias`, when one exists.
 * @param paths - Every recorded project path to check.
 * @returns Distinct claimant ids, sorted; ambiguous when longer than one.
 * @example
 * ```ts
 * const claimants = legacyAliasClaimants(id, row?.canonicalId, registryPaths);
 * if (claimants.length > 1) return null; // ambiguous — resolves to no project
 * ```
 */
export function legacyAliasClaimants(
  alias: string,
  owner: string | null | undefined,
  paths: Iterable<RecordedProjectPath>,
): string[] {
  const claimants = new Set<string>(owner ? [owner] : []);
  for (const { projectId, path } of paths)
    if (path && legacyProjectId(path) === alias) claimants.add(projectId);
  return [...claimants].sort();
}

/**
 * Walk up from `cwd` (or `process.cwd()`) to the nearest directory whose
 * `.cleo/` DECLARES a project identity, and return that identity.
 *
 * Resolution order at each level (T12470 · ADR-094): the tracked
 * `.cleo/project-id`, then `project-info.json`'s `projectId`. The returned
 * `projectId` is that declared id — never a hash of the path — so the same
 * project resolves to the same id from any absolute location, mount or device.
 * `projectRoot` is realpath-canonicalized (bind-mounts, macOS `/private/var`).
 *
 * A `.cleo/` that holds only the tracked id (no `project-info.json`) counts as
 * a project root only when the directory is a git toplevel (has `.git`), so a
 * monorepo subdirectory carrying a committed id does not shadow its parent.
 *
 * @param cwd - Optional working directory to start the ancestor walk from.
 *   Defaults to `process.cwd()`.
 * @returns The resolved project identity, or `null` if no ancestor declares one.
 *
 * @example
 * ```typescript
 * const project = resolveProjectByCwd('/repo/packages/core');
 * // { projectId: 'c78d09c3a8ee', projectRoot: '/repo', source: 'tracked' }
 *
 * const notFound = resolveProjectByCwd('/tmp/empty');
 * // null
 * ```
 *
 * @public
 * @task T11008
 * @task T12470
 */
export function resolveProjectByCwd(cwd?: string): ResolvedProject | null {
  const start = resolve(cwd ?? process.cwd());
  let current = start;

  while (true) {
    if (existsSync(join(current, '.cleo'))) {
      const declared = readDeclaredProjectIdentity(current);
      // A `.cleo/` holding ONLY a committed identity (project.json or the
      // legacy project-id; no project-info.json) is a project root only at a
      // git toplevel — a real `.git/` directory, never a worktree's gitlink. Otherwise a monorepo
      // subdirectory that carries a committed id would shadow its parent.
      const trackedOnly = declared?.source === 'tracked' && declared.infoProjectId === undefined;
      if (declared !== null && (!trackedOnly || _isGitDirectory(current))) {
        return {
          projectId: declared.projectId,
          projectRoot: canonicalizePath(current),
          ...(declared.infoProjectId !== undefined && { legacyUUID: declared.infoProjectId }),
          source: declared.source,
        };
      }
      // A `.cleo/` that declares nothing (corrupt / id-less project-info.json),
      // or only a tracked id below a git toplevel, keeps walking — a higher
      // ancestor may declare one.
    }

    const parent = dirname(current);
    if (parent === current) break; // Reached filesystem root
    current = parent;
  }

  return null;
}

/**
 * Resolve the canonical `.cleo` directory for a project given its `projectId`.
 *
 * Looks up the project in the consolidated GLOBAL `cleo.db` registry
 * (`nexus_project_registry` table) to find the project's root path, then returns
 * the `.cleo/` directory under that root.
 *
 * **Post-E6 consolidation (T11569):** The cross-project registry moved from the
 * standalone `<cleoHome>/nexus.db` into the consolidated dual-scope
 * `<cleoHome>/cleo.db` (SG-DB-SUBSTRATE-V2 · E6-L4, T11524). On a fresh post-E6
 * install `nexus.db` is never created, so opening it here returned `null` and
 * the core wrapper threw `E_PROJECT_NOT_FOUND` even for registered projects (the
 * read path had diverged from the write path — same class as #909/T11562). This
 * resolver opens `cleo.db`.
 *
 * **COMPLETE-CUTOVER (T11578 · AC3):** The live runtime registry table is now the
 * PREFIXED consolidated `nexus_project_registry` (the consolidated cleo-global
 * migration owns it; the bare `project_registry` runtime shape is retired). The
 * runtime writers and this read path both target the prefixed table — the read
 * path no longer diverges from the write path.
 *
 * **Legacy ID support (T11023 AC4):** If the `projectId` is not found in
 * `nexus_project_registry`, also checks the `nexus_project_id_aliases` table for a
 * legacy→canonical mapping before returning `null`. The path-derived canonical
 * 12-hex id is recorded as an alias of the immutable registry id (T11281), so a
 * canonical id supplied by `resolveProjectByCwd` resolves through this fallback.
 *
 * This enables cross-project lookups: given a stable project ID, resolve where
 * that project lives on disk without walking from a working directory.
 *
 * **Kept open (T15093):** one read-only connection to the global `cleo.db`
 * stays open between calls and answers are cached on it until
 * `PRAGMA data_version` changes (any other connection, in this process or
 * another, committed) or the file is replaced. A warm process therefore pays
 * one stat and one pragma per call instead of an open; a registry change is
 * seen by the next call. {@link releaseCanonicalCleoDirLookup} closes it.
 *
 * @param projectId - The project ID to look up. Can be a canonical 12-hex-char
 *   ID, a legacy UUID, or a legacy base64url(path) ID.
 * @returns Absolute path to the `.cleo/` directory, or `null` if the
 *   projectId is not found in the consolidated registry (or its alias table).
 *
 * @task T11008
 * @task T11023
 * @task T11569
 * @task T15093
 */
export function resolveCanonicalCleoDir(projectId: string): string | null {
  // T11569: read the consolidated GLOBAL `cleo.db` (the registry moved out of
  // the now-gone `nexus.db` at E6-L4/T11524). T11578 · AC3: the PREFIXED
  // `nexus_project_registry` table inside `cleo.db` is the live runtime registry
  // SSoT.
  const lookup = registryLookupFor(join(getCleoHome(), 'cleo.db'));
  if (lookup === null) return null;
  const hit = lookup.answers.get(projectId);
  if (hit !== undefined) return hit;
  try {
    const answer = lookupCanonicalCleoDir(lookup.db, projectId);
    lookup.answers.set(projectId, answer);
    return answer;
  } catch {
    // Not cached: a transient failure (a lock in rollback-journal mode) must
    // not pin a null answer.
    return null;
  }
}

/**
 * The registry lookup state {@link resolveCanonicalCleoDir} keeps between
 * calls (T15093): one read-only connection to the global `cleo.db` and the
 * answers read through it, valid while `PRAGMA data_version` on that
 * connection is unchanged. SQLite changes that value whenever ANY other
 * connection (another process, or this process's own read-write handle)
 * commits, so a registry change is seen by the next lookup.
 */
interface RegistryLookup {
  /** Absolute path of the global `cleo.db` the connection reads. */
  readonly path: string;
  /** Device and inode of that file at open: a replaced file (restore, re-init) reopens. */
  readonly dev: number;
  readonly ino: number;
  /** The read-only connection. */
  readonly db: DatabaseSyncType;
  /** `PRAGMA data_version` when {@link answers} was last known current. */
  version: number;
  /** projectId → `.cleo` directory (null: not registered). */
  readonly answers: Map<string, string | null>;
}

let registryLookup: RegistryLookup | null = null;

/**
 * Read `PRAGMA data_version` on a connection.
 *
 * @param db - The connection.
 * @returns The data version.
 */
function dataVersion(db: DatabaseSyncType): number {
  return Number((db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version);
}

/**
 * The registry lookup for `globalDbPath`, its cached answers dropped when the
 * store changed since they were read. Opens the connection only when there is
 * none for this file (first call, another `CLEO_HOME`, a replaced file).
 *
 * @param globalDbPath - Absolute path of the global `cleo.db`.
 * @returns The lookup, or null when the file is absent or cannot be opened.
 */
function registryLookupFor(globalDbPath: string): RegistryLookup | null {
  let file: { dev: number; ino: number };
  try {
    file = statSync(globalDbPath);
  } catch {
    releaseCanonicalCleoDirLookup();
    return null;
  }
  const held = registryLookup;
  try {
    if (
      held !== null &&
      held.path === globalDbPath &&
      held.dev === file.dev &&
      held.ino === file.ino &&
      held.db.isOpen
    ) {
      const version = dataVersion(held.db);
      if (version !== held.version) {
        held.answers.clear();
        held.version = version;
      }
      return held;
    }
    releaseCanonicalCleoDirLookup();
    const DatabaseSync = getDatabaseSyncCtor();
    const db = new DatabaseSync(globalDbPath, { readOnly: true }); // db-open-allowed: leaf path package cannot depend on core DB chokepoint; one read-only handle kept for the registry lookup (T15093)
    registryLookup = {
      path: globalDbPath,
      dev: file.dev,
      ino: file.ino,
      db,
      version: dataVersion(db),
      answers: new Map(),
    };
    return registryLookup;
  } catch {
    releaseCanonicalCleoDirLookup();
    return null;
  }
}

/**
 * Close the read-only global `cleo.db` connection {@link resolveCanonicalCleoDir}
 * keeps between calls and drop its answers. Safe to call when none is open;
 * the next lookup reopens. Core's `closeAllDatabases` calls it, so a teardown
 * leaves no handle on the global store (a Windows temp-dir removal needs that).
 *
 * @public
 * @task T15093
 */
export function releaseCanonicalCleoDirLookup(): void {
  const held = registryLookup;
  registryLookup = null;
  try {
    held?.db.close();
  } catch {
    // Already closed.
  }
}

/**
 * Look `projectId` up in the registry, then in its legacy aliases.
 *
 * @param db - A connection to the global `cleo.db`.
 * @param projectId - Canonical, legacy UUID or legacy base64url(path) id.
 * @returns The project's `.cleo` directory, or null when not registered.
 * @throws When the registry table cannot be read.
 */
function lookupCanonicalCleoDir(db: DatabaseSyncType, projectId: string): string | null {
  // Try direct nexus_project_registry lookup first (T11578 · AC3).
  const directStmt = db.prepare(
    'SELECT project_path FROM nexus_project_registry WHERE project_id = ? LIMIT 1',
  );
  const directRow = directStmt.get(projectId) as { project_path: string } | undefined;

  if (
    directRow &&
    typeof directRow.project_path === 'string' &&
    directRow.project_path.length > 0
  ) {
    return join(directRow.project_path, '.cleo');
  }

  // T11023 AC4: Fall back to nexus_project_id_aliases for legacy ID resolution
  // (T11578 · AC3 prefixed table). Legacy base64url(path) IDs and old UUIDs are
  // mapped to canonical IDs in the aliases table. Try resolving the input as a
  // legacy ID first, then look up the canonical ID.
  try {
    const aliasStmt = db.prepare(
      'SELECT canonical_id FROM nexus_project_id_aliases WHERE legacy_id = ? LIMIT 1',
    );
    const aliasRow = aliasStmt.get(projectId) as { canonical_id: string } | undefined;

    if (aliasRow && typeof aliasRow.canonical_id === 'string' && aliasRow.canonical_id.length > 0) {
      // T12589: a truncated legacy key shared by several projects names none.
      const recorded: RecordedProjectPath[] = db
        .prepare('SELECT project_id, project_path FROM nexus_project_registry')
        .all()
        .map((row) => ({
          projectId: String(row['project_id']),
          path: String(row['project_path']),
        }));
      if (legacyAliasClaimants(projectId, aliasRow.canonical_id, recorded).length > 1) return null;
      // Resolved a legacy alias — look up the canonical ID.
      const canonicalRow = directStmt.get(aliasRow.canonical_id) as
        | { project_path: string }
        | undefined;
      if (
        canonicalRow &&
        typeof canonicalRow.project_path === 'string' &&
        canonicalRow.project_path.length > 0
      ) {
        return join(canonicalRow.project_path, '.cleo');
      }
    }
  } catch {
    // nexus_project_id_aliases table may not exist yet (pre-migration) — non-fatal.
  }

  return null;
}

/**
 * Invalidate the cached CLEO system info snapshot. Use in tests after
 * mutating `CLEO_HOME` or related env vars.
 *
 * @internal
 */
export function _resetCleoPlatformPathsCache(): void {
  cleoResolver.resetCache();
}
