/**
 * ESM-friendly bridge to the bundled worktree Node-API native addon.
 *
 * The napi-rs loader staged into `native/worktree-napi.cjs` exposes its surface as
 * `module.exports = nativeBinding` — Node.js's CJS-to-ESM interop cannot
 * statically detect named exports from a dynamic require(), so consumers route
 * through this bridge instead of importing the native loader directly.
 *
 * This module wraps the native binding via `createRequire` so the import looks
 * like a regular dynamic require from a CJS context. All consumers in this
 * package import napi functions from THIS module, never directly from the
 * native loader.
 *
 * Resolution order (first hit wins):
 *
 *   1. Bundled loader at `../native/worktree-napi.cjs` (published
 *      `@cleocode/worktree` tarball).
 *   2. Repo-local crate loader at `../../../crates/worktree-napi/index.cjs`
 *      (source-tree execution after a local napi build).
 *   3. **Core-managed cache** (T11580 · R10-L1): the host-triple `.node`
 *      resolved by the shared `@cleocode/core` postinstall picker under
 *      `<cache>/cleo/napi-bin/<version>/worktree-napi.<triple>.node`. This is
 *      the Distribution Pattern P2 runtime hand-off — the picker downloads +
 *      sha256-verifies the addon; this loader simply `require()`s the cached
 *      file (the `.node` exports `module.exports = nativeBinding`, so no `.cjs`
 *      wrapper is needed). Picked newest-version-first.
 *
 * @task T9982
 * @task T11580
 */

import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const bundledNativeLoaderPath = fileURLToPath(
  new URL('../native/worktree-napi.cjs', import.meta.url),
);
const repoLocalNativeLoaderPath = fileURLToPath(
  new URL('../../../crates/worktree-napi/index.cjs', import.meta.url),
);

/**
 * Resolve the platform triple for the current host, mirroring the napi loader's
 * `tripleName()` and the core picker's `resolveTriple()`. Returns `null` for
 * unsupported platform/arch (e.g. macOS x64, for which no prebuild ships).
 *
 * @returns The host triple, or `null` when unsupported.
 */
function resolveHostTriple(): string | null {
  const { platform, arch } = process;
  if (platform === 'linux' && arch === 'x64') return 'linux-x64-gnu';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64-gnu';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'win32' && arch === 'x64') return 'win32-x64-msvc';
  return null;
}

/**
 * Base cache directory holding the per-version `napi-bin` subdirs that the
 * `@cleocode/core` picker writes to. Mirrors `cacheDir()` in
 * `packages/core/scripts/napi-binary-picker.mjs` (env-paths('cleo').cache /
 * napi-bin) without importing `@cleocode/core` (a devDependency only).
 *
 * @returns Absolute path to `<cache>/cleo/napi-bin`.
 */
function napiBinCacheRoot(): string {
  const p = process.platform;
  if (p === 'win32') {
    const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return join(local, 'cleo', 'Cache', 'napi-bin');
  }
  if (p === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'cleo', 'napi-bin');
  }
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg?.startsWith('/') ? xdg : join(homedir(), '.cache');
  return join(base, 'cleo', 'napi-bin');
}

/**
 * Find the core-managed cached `worktree-napi.<triple>.node` for the host,
 * preferring the newest version directory. Returns `null` when no cached addon
 * exists (the common case in a fully-bundled install — tiers 1/2 win first).
 *
 * @returns Absolute path to the cached `.node`, or `null`.
 */
function resolveCoreManagedNapiPath(): string | null {
  const triple = resolveHostTriple();
  if (triple === null) return null;
  const root = napiBinCacheRoot();
  if (!existsSync(root)) return null;
  let versions: string[];
  try {
    versions = readdirSync(root).sort().reverse();
  } catch {
    return null;
  }
  for (const version of versions) {
    const candidate = join(root, version, `worktree-napi.${triple}.node`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface CopyOptsNapi {
  /** Overwrite existing entries at the destination. */
  force: boolean;
  /** When set, every destination must resolve inside this root. */
  rootGuard?: string;
  /** Reserved for future use — symlinks are always followed by copy_leaf. */
  includeSymlinks: boolean;
}

interface CopyResultNapi {
  copiedCount: number;
  skippedCount: number;
  failedPaths: string[];
  totalBytes: number;
}

interface DestroyOptsNapi {
  repoRoot: string;
  worktreePath: string;
  force: boolean;
}

interface DestroyResultNapi {
  removed: boolean;
  branchDeleted: boolean;
}

interface IncludePatternNapi {
  pattern: string;
  isNegation: boolean;
}

interface ListOptsNapi {
  repoRoot: string;
}

interface WorktreeInfoNapi {
  path: string;
  branch?: string;
  head: string;
  isLocked: boolean;
  isPrunable: boolean;
}

/**
 * Options for the napi `pruneWorktrees` binding (T10203).
 *
 * Mirrors `crates/worktree-napi`'s `PruneOpts` — see ADR-087 for the
 * worktrunk-core SDK boundary contract.
 */
interface PruneOptsNapi {
  /** Absolute path to the git repository whose worktrees we plan to prune. */
  repoRoot: string;
  /**
   * The integration target branch (e.g. `"main"`) the candidates are tested
   * against for "is this merged in?".
   */
  integrationTarget: string;
}

/**
 * Single prune candidate returned by the napi `pruneWorktrees` plan (T10203).
 */
interface PruneCandidateNapi {
  /** Branch name (`undefined` for detached HEAD worktrees). */
  branch?: string;
  /** Display label (branch name or `(detached <short>)`). */
  label: string;
  /** Worktree path (`undefined` for branch-only candidates). */
  path?: string;
  /** Candidate kind: `"current" | "worktree" | "branch_only"`. */
  kind: string;
  /** Human-readable integration reason. */
  reason: string;
}

/**
 * Read-only prune plan returned by the napi `pruneWorktrees` binding (T10203).
 */
interface PrunePlanNapi {
  /** The default branch this plan was computed against. */
  integrationTarget: string;
  /** Candidates eligible for removal, in deterministic discovery order. */
  candidates: PruneCandidateNapi[];
}

/**
 * Options for the napi `removeDir` binding (T10203).
 *
 * Recursively removes a directory tree using
 * `worktrunk_core::remove_dir::remove_dir_with_progress`. Best-effort —
 * read/unlink/rmdir errors are silently skipped on the SDK side.
 */
interface RemoveDirOptsNapi {
  /** Absolute path to the directory tree to remove. */
  path: string;
}

/**
 * Result of a napi `removeDir` call (T10203).
 */
interface RemoveDirResultNapi {
  /** Number of leaf files unlinked. */
  files: number;
  /** Total bytes unlinked. Capped at `u32::MAX` for napi compatibility. */
  bytes: number;
}

/**
 * Options for the napi `provisionWorktree` binding (T11122).
 *
 * Mirrors `crates/worktree-napi`'s `ProvisionOpts` — see ADR-087 for the
 * worktrunk-core SDK boundary contract.
 */
interface ProvisionOptsNapi {
  /** Absolute path to the git repository. */
  repoRoot: string;
  /** Absolute target path where the new worktree should live. */
  targetPath: string;
  /** Branch name to create + check out. */
  branch: string;
  /** Base ref (commit-ish) to root the new worktree at. */
  baseRef: string;
  /** When set, the new worktree is locked with this reason string. */
  lockReason?: string;
}

/**
 * JS-facing handle returned from the napi `provisionWorktree` binding (T11122).
 */
interface WorktreeHandleNapi {
  /** Absolute path to the newly created worktree directory. */
  path: string;
  /** The branch the worktree checked out. */
  branch: string;
  /** The HEAD commit SHA at the moment of creation. */
  head: string;
}

/**
 * Options for the napi `integrateWorktree` binding (T11124).
 */
interface IntegrateOptsNapi {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  targetBranch: string;
  taskTitle?: string;
  skipFetch: boolean;
}

/**
 * Result of the napi `integrateWorktree` binding (T11124).
 */
interface IntegrateResultNapi {
  taskId: string;
  targetBranch: string;
  merged: boolean;
  mergeCommit: string;
  commitCount: number;
  rebased: boolean;
  error?: string;
}

/**
 * Handle of an exclusive OS advisory lock returned by the napi `tryLockFile`
 * binding (T14491). The OS releases the lock on {@link FileLockHandleNapi.release},
 * when the handle is garbage-collected, or when the process exits.
 */
interface FileLockHandleNapi {
  /** Release the lock (idempotent). */
  release(): void;
  /** True while the handle still holds the lock. */
  readonly held: boolean;
}

/**
 * macOS kernel `proc_pidinfo(PROC_PIDTBSDINFO)` metadata returned by the napi
 * `readProcessBsdInfo` binding (T15383).
 */
interface ProcessBsdInfoNapi {
  /** Verified process ID (`pbi_pid`). */
  pid: number;
  /** Parent process ID (`pbi_ppid`). */
  ppid: number;
  /** Effective user ID (`pbi_uid`). */
  uid: number;
  /** Whole seconds of process start time (`pbi_start_tvsec`), decimal string. */
  startTvsec: string;
  /** Microseconds `[0, 999999]` of process start time (`pbi_start_tvusec`). */
  startTvusec: number;
}

/**
 * Shape of the native module exported by the bundled Node-API binding.
 *
 * Mirrors the napi-rs `index.d.ts` but mapped into TS-friendly types that
 * this package owns (the `.d.ts` from the crate uses `Array<T>` and is
 * regenerated at every build, so we don't import from it directly).
 *
 * @internal
 */
interface WorktreeNapiModule {
  copyPathsParallel(
    srcDir: string,
    destDir: string,
    paths: string[],
    opts: CopyOptsNapi,
  ): CopyResultNapi;
  destroyWorktree(opts: DestroyOptsNapi): DestroyResultNapi;
  readWorktreeInclude(repoRoot: string): IncludePatternNapi[];
  applyInclude(
    patterns: IncludePatternNapi[],
    srcDir: string,
    destDir: string,
    opts: CopyOptsNapi,
  ): CopyResultNapi;
  listWorktrees(opts: ListOptsNapi): WorktreeInfoNapi[];
  pruneWorktrees(opts: PruneOptsNapi): PrunePlanNapi;
  removeDir(opts: RemoveDirOptsNapi): RemoveDirResultNapi;
  provisionWorktree(opts: ProvisionOptsNapi): WorktreeHandleNapi;
  integrateWorktree(opts: IntegrateOptsNapi): IntegrateResultNapi;
  /** Absent from addons built before T14491; callers must fail closed. */
  tryLockFile?: (path: string) => FileLockHandleNapi | null;
  /** Absent from addons built before T15383; callers fail closed (`null`). */
  readProcessBsdInfo?: (pid: number) => ProcessBsdInfoNapi | null;
}

/**
 * Lazy-loaded handle to the native binding. The first call to any exported
 * function triggers a `require()` of the bundled native loader; subsequent
 * calls reuse the cached module. This keeps the load failure off the
 * import-time critical path so:
 *
 * - Compile-time consumers (tsc, biome) never touch the native module.
 * - CLI startup never crashes when the .node is missing on a partial
 *   install (the failure is deferred until an actual worktree op runs).
 *
 * @internal
 */
let nativeBinding: WorktreeNapiModule | null = null;

/**
 * Rebuilds the worktree-napi addon in a source checkout, run from the repo root (T14861).
 * Pinned to the same @napi-rs/cli as the other native builds; it writes only the gitignored
 * .node (no JS loader, the generated .d.ts goes under target/), so the tree stays clean.
 */
export const WORKTREE_NAPI_REBUILD_COMMAND =
  'pnpm --package=@napi-rs/cli@3.10.5 dlx napi build --cwd crates/worktree-napi --platform --release --no-js --dts ../../target/worktree-napi.d.ts';

/** Bindings every current worktree-napi addon exports; an older addon lacks some (T14861). */
export const REQUIRED_WORKTREE_NAPI_BINDINGS = [
  'copyPathsParallel',
  'destroyWorktree',
  'readWorktreeInclude',
  'applyInclude',
  'listWorktrees',
  'pruneWorktrees',
  'removeDir',
  'provisionWorktree',
  'integrateWorktree',
  'tryLockFile',
  // Detached leads on macOS must verify the kernel start time before launch.
  ...(process.platform === 'darwin' ? (['readProcessBsdInfo'] as const) : []),
] as const;

/** Modules built by {@link createTestFallbackNativeModule}, not a real addon. */
const testFallbackModules = new WeakSet<object>();

/** What {@link worktreeNapiStatus} found about the loaded addon (T14861). */
export interface WorktreeNapiStatus {
  /** A real addon loaded (not the test-runtime fallback). */
  loaded: boolean;
  /** The test-runtime fallback stands in for the addon. */
  testFallback: boolean;
  /** Required bindings the loaded addon does not export: non-empty means it is stale. */
  missing: string[];
  /** Why the addon did not load, when it did not. */
  error?: string;
  /** The command that rebuilds it in a source checkout. */
  fix: string;
}

/**
 * Names the required bindings a loaded module lacks (T14861).
 *
 * @param native - The loaded module.
 * @returns The missing binding names, in {@link REQUIRED_WORKTREE_NAPI_BINDINGS} order.
 */
export function missingWorktreeNapiBindings(native: object): string[] {
  const rec = native as Record<string, unknown>;
  return REQUIRED_WORKTREE_NAPI_BINDINGS.filter((name) => typeof rec[name] !== 'function');
}

/**
 * Load the addon and report whether it is current, for cleo doctor (T14861).
 *
 * @param load - Loader to use; the default is this package's own.
 * @returns Its status; never throws.
 */
export function worktreeNapiStatus(load: () => object = getNative): WorktreeNapiStatus {
  try {
    const native = load();
    const testFallback = testFallbackModules.has(native);
    return {
      loaded: !testFallback,
      testFallback,
      missing: testFallback ? [] : missingWorktreeNapiBindings(native),
      fix: WORKTREE_NAPI_REBUILD_COMMAND,
    };
  } catch (err) {
    return {
      loaded: false,
      testFallback: false,
      missing: [],
      error: err instanceof Error ? err.message : String(err),
      fix: WORKTREE_NAPI_REBUILD_COMMAND,
    };
  }
}
function getNative(): WorktreeNapiModule {
  if (nativeBinding !== null) return nativeBinding;

  if (existsSync(bundledNativeLoaderPath)) {
    nativeBinding = require_(bundledNativeLoaderPath) as WorktreeNapiModule;
    return nativeBinding;
  }

  if (existsSync(repoLocalNativeLoaderPath)) {
    try {
      nativeBinding = require_(repoLocalNativeLoaderPath) as WorktreeNapiModule;
      return nativeBinding;
    } catch {
      if (isTestRuntime()) {
        nativeBinding = createTestFallbackNativeModule();
        return nativeBinding;
      }

      throw new Error(
        `@cleocode/worktree: failed to load repo-local native loader at ${repoLocalNativeLoaderPath}. ` +
          `Rebuild it from the repo root: ${WORKTREE_NAPI_REBUILD_COMMAND}`,
      );
    }
  }

  // Tier 3 (T11580 · R10-L1): the core-managed cached `.node` resolved by the
  // shared @cleocode/core postinstall picker (Distribution Pattern P2). The
  // cached file is a raw addon exporting `module.exports = nativeBinding`, so
  // it is `require()`d directly — no `.cjs` wrapper.
  const coreManagedNapiPath = resolveCoreManagedNapiPath();
  if (coreManagedNapiPath !== null) {
    try {
      nativeBinding = require_(coreManagedNapiPath) as WorktreeNapiModule;
      return nativeBinding;
    } catch {
      if (isTestRuntime()) {
        nativeBinding = createTestFallbackNativeModule();
        return nativeBinding;
      }

      throw new Error(
        `@cleocode/worktree: failed to load core-managed native addon at ${coreManagedNapiPath}. ` +
          'The @cleocode/core postinstall picker resolved a cached binary that could not be loaded — ' +
          'reinstall @cleocode/core or clear the napi-bin cache.',
      );
    }
  }

  if (isTestRuntime()) {
    nativeBinding = createTestFallbackNativeModule();
    return nativeBinding;
  }

  throw new Error(
    `@cleocode/worktree: missing bundled native loader at ${bundledNativeLoaderPath}. ` +
      'The release package must include native/worktree-napi.cjs and worktree-napi.<triple>.node files, ' +
      'or @cleocode/core must resolve worktree-napi via its postinstall picker (Pattern P2).',
  );
}

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
}

/** The test-runtime stand-in, marked as a fallback (exported so its status can be tested deterministically, T14861 review). */
export function createTestFallbackNativeModule(): WorktreeNapiModule {
  const fallback = createTestFallbackNativeModuleImpl();
  testFallbackModules.add(fallback);
  return fallback;
}

/**
 * Copy selected regular files when the native matcher is unavailable.
 * Each rule matches independently so a child exclusion can override a selected
 * parent. Never follow a directory link on either side of the copy.
 */
export function copyFilteredIncludes(
  patterns: readonly IncludePatternNapi[],
  source: string,
  destination: string,
): CopyResultNapi {
  const ignore: typeof import('ignore') = require_('ignore');
  const rules = patterns
    .map(({ pattern, isNegation }) => ({
      matcher: ignore({ ignorecase: false }).add(pattern),
      isNegation,
    }))
    .reverse();
  const result: CopyResultNapi = {
    copiedCount: 0,
    skippedCount: 0,
    failedPaths: [],
    totalBytes: 0,
  };
  const pending = [''];
  while (pending.length) {
    const dir = pending.pop();
    if (dir === undefined) break;
    for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
      const name = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (resolve(source, name) !== resolve(destination)) pending.push(name);
        continue;
      }
      if (!entry.isFile()) continue;
      const key = name.split(sep).join('/');
      const match = rules.find((rule) => rule.matcher.ignores(key));
      if (!match || match.isNegation) continue;
      try {
        let parent = destination;
        for (const part of dir.split(sep).filter(Boolean)) {
          parent = join(parent, part);
          if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent);
          if (!lstatSync(parent).isDirectory()) throw new Error('Expected a worktree directory');
        }
        const target = join(destination, name);
        if (lstatSync(target, { throwIfNoEntry: false })) {
          result.skippedCount++;
          continue;
        }
        copyFileSync(join(source, name), target, constants.COPYFILE_EXCL);
        result.copiedCount++;
      } catch {
        result.failedPaths.push(key);
      }
    }
  }
  return result;
}

function createTestFallbackNativeModuleImpl(): WorktreeNapiModule {
  const copyPathsParallelFallback: WorktreeNapiModule['copyPathsParallel'] = (
    srcDir,
    destDir,
    paths,
    opts,
  ) => {
    let copiedCount = 0;
    const failedPaths: string[] = [];
    for (const relativePath of paths) {
      const source = join(srcDir, relativePath);
      const destination = join(destDir, relativePath);
      if (opts.rootGuard !== undefined) {
        const guardedRoot = resolve(opts.rootGuard);
        const resolvedDestination = resolve(destination);
        if (!resolvedDestination.startsWith(guardedRoot)) {
          failedPaths.push(relativePath);
          continue;
        }
      }
      try {
        cpSync(source, destination, { recursive: true, force: opts.force });
        copiedCount += 1;
      } catch {
        failedPaths.push(relativePath);
      }
    }
    return { copiedCount, skippedCount: paths.length - copiedCount, failedPaths, totalBytes: 0 };
  };

  return {
    copyPathsParallel: copyPathsParallelFallback,
    destroyWorktree() {
      return { removed: false, branchDeleted: false };
    },
    readWorktreeInclude: readIncludeFile,
    applyInclude(patterns, srcDir, destDir, opts) {
      if (patterns.some((p) => p.isNegation))
        return copyFilteredIncludes(patterns, srcDir, destDir);
      return copyPathsParallelFallback(
        srcDir,
        destDir,
        patterns.filter((pattern) => !pattern.isNegation).map((pattern) => pattern.pattern),
        opts,
      );
    },
    listWorktrees() {
      return [];
    },
    pruneWorktrees(opts) {
      return { integrationTarget: opts.integrationTarget, candidates: [] };
    },
    removeDir(opts) {
      rmSync(opts.path, { recursive: true, force: true });
      return { files: 0, bytes: 0 };
    },
    provisionWorktree(_opts) {
      return { path: '', branch: '', head: '' };
    },
    integrateWorktree(_opts) {
      return {
        taskId: '',
        targetBranch: '',
        merged: false,
        mergeCommit: '',
        commitCount: 0,
        rebased: false,
        // T12685: name the cause. A caller sees this as a failed merge, so a
        // bare "not available" read as a merge conflict in a fresh worktree.
        error:
          'integrateWorktree not available in test fallback: the native binding did not load ' +
          `(${repoLocalNativeLoaderPath} found no addon for this host, and the napi-bin cache is ` +
          'unreachable from the sandboxed HOME). Build crates/worktree-napi or provision the ' +
          'worktree from a checkout that has the addon.',
      };
    },
  };
}

export const copyPathsParallel: WorktreeNapiModule['copyPathsParallel'] = (
  srcDir,
  destDir,
  paths,
  opts,
) => getNative().copyPathsParallel(srcDir, destDir, paths, opts);

export const destroyWorktree: WorktreeNapiModule['destroyWorktree'] = (opts) =>
  getNative().destroyWorktree(opts);

// Keep the fallback parser in step with worktrunk-core/src/worktreeinclude.rs.
function readIncludeFile(repoRoot: string): IncludePatternNapi[] {
  const includePath = join(repoRoot, '.worktreeinclude');
  if (!existsSync(includePath)) return [];
  return readFileSync(includePath, 'utf-8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => ({
      pattern: line.startsWith('!') ? line.slice(1) : line,
      isNegation: line.startsWith('!'),
    }));
}

/** Read rules in source order even when the native addon cannot be loaded. */
export const readWorktreeInclude: WorktreeNapiModule['readWorktreeInclude'] = (repoRoot) => {
  let native: WorktreeNapiModule;
  try {
    native = getNative();
  } catch {
    return readIncludeFile(repoRoot);
  }
  return native.readWorktreeInclude(repoRoot);
};

export const applyInclude: WorktreeNapiModule['applyInclude'] = (patterns, srcDir, destDir, opts) =>
  getNative().applyInclude(patterns, srcDir, destDir, opts);

export const listWorktrees: WorktreeNapiModule['listWorktrees'] = (opts) =>
  getNative().listWorktrees(opts);

export const pruneWorktrees: WorktreeNapiModule['pruneWorktrees'] = (opts) =>
  getNative().pruneWorktrees(opts);

export const removeDir: WorktreeNapiModule['removeDir'] = (opts) => getNative().removeDir(opts);

export const provisionWorktree: WorktreeNapiModule['provisionWorktree'] = (opts) =>
  getNative().provisionWorktree(opts);

export const integrateWorktree: WorktreeNapiModule['integrateWorktree'] = (opts) =>
  getNative().integrateWorktree(opts);

/**
 * Try to take an exclusive OS advisory lock on `path` without blocking (T14491).
 * The file is created when missing and is never deleted.
 *
 * Fails closed: an addon without the binding (one built before T14491, or the
 * test fallback) throws instead of reporting the lock free.
 *
 * @param path - Absolute path of the lock file; its directory must exist.
 * @returns The held lock, or `null` when another open file holds it.
 * @throws When the binding is missing or the OS cannot open or lock the file.
 */
export function tryLockFile(path: string): FileLockHandleNapi | null {
  const native = getNative();
  if (typeof native.tryLockFile !== 'function') {
    throw new Error(
      '@cleocode/worktree: the loaded worktree-napi addon has no tryLockFile (built before T14491). ' +
        `In a source checkout rebuild it from the repo root: ${WORKTREE_NAPI_REBUILD_COMMAND}; ` +
        'otherwise reinstall @cleocode/worktree. Refusing to lock without it.',
    );
  }
  return native.tryLockFile(path);
}

/**
 * Read kernel `PROC_PIDTBSDINFO` metadata for `pid` on macOS through
 * `worktree-napi` (T15383), with zero `python3` or shell dependency.
 *
 * Fails closed (`null`) on non-macOS platforms, when the native binding is
 * missing/older, or when `proc_pidinfo` cannot inspect `pid`.
 *
 * @param pid - Positive OS process ID.
 * @returns Kernel BSD process info, or `null`.
 * @task T15383
 */
export function readProcessBsdInfo(pid: number): ProcessBsdInfoNapi | null {
  try {
    const native = getNative();
    if (typeof native.readProcessBsdInfo !== 'function') {
      return null;
    }
    return native.readProcessBsdInfo(pid) ?? null;
  } catch {
    return null;
  }
}

export type {
  CopyOptsNapi,
  CopyResultNapi,
  DestroyOptsNapi,
  DestroyResultNapi,
  FileLockHandleNapi,
  IncludePatternNapi,
  IntegrateOptsNapi,
  IntegrateResultNapi,
  ListOptsNapi,
  ProcessBsdInfoNapi,
  ProvisionOptsNapi,
  PruneCandidateNapi,
  PruneOptsNapi,
  PrunePlanNapi,
  RemoveDirOptsNapi,
  RemoveDirResultNapi,
  WorktreeHandleNapi,
  WorktreeInfoNapi,
};
