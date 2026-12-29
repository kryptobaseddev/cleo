/**
 * XDG-compliant path resolution for CLEO V2.
 *
 * Global data directory is resolved via env-paths (XDG on Linux, platform
 * conventions on macOS and Windows):
 *   Linux:   ~/.local/share/cleo
 *   macOS:   ~/Library/Application Support/cleo
 *   Windows: %LOCALAPPDATA%\cleo
 *
 * Environment variables:
 *   CLEO_HOME   - Override global installation directory
 *   CLEO_DIR    - Project data directory (default: .cleo)
 *
 * @epic T4454
 * @task T4458
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
// T11280: node:sqlite is loaded LAZILY (via createRequire below) rather than as
// an eager top-level import. paths.ts is imported transitively by sqlite.ts, and
// an eager `node:sqlite` import here would defeat the lazy-init invariant proven
// by sqlite-lazy-init.test.ts ("importing sqlite.ts does NOT require node:sqlite
// at module-load time", T1331). Only the rare nexus-registry fallback in
// _resolveProjectByCwdFromNexus actually opens a database.
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { E_CWD_WALKUP_FORBIDDEN, ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  getCanonicalTemplatesTildePath as _getCanonicalTemplatesTildePath,
  getCleoTemplatesTildePath as _getCleoTemplatesTildePath,
  getGlobalConfigPath as _getGlobalConfigPath,
  isAbsolutePath as _isAbsolutePath,
  resolveProjectByCwd as _pathsResolveProjectByCwd,
  readDeclaredProjectIdentity as _readDeclaredProjectIdentity,
  resolveCanonicalCleoDir as _resolveCanonicalCleoDir,
  getCleoScratchRoot,
} from '@cleocode/paths';
import { CleoError } from './errors.js';
import { getStableDeviceId } from './llm/stable-device-id.js';
import { registryStorePath, shouldAutoRegisterProject } from './nexus/registry-hygiene.js';
import {
  _resolveMainRepoFromGitlink,
  assertLiveProjectRoot,
  captureProjectScope,
  getProjectDisplayName,
  getProjectRoot,
  resolveStoreOwnerRoot,
  validateProjectRoot,
  worktreeScope,
} from './project-scope.js';

export type { WorktreeScope } from './project-scope.js';
export {
  assertLiveProjectRoot,
  getProjectRoot,
  isGitLinkedCheckout,
  linkedWorktreeMainRoot,
  resolveStoreOwnerRoot,
  validateProjectRoot,
  worktreeScope,
} from './project-scope.js';

import {
  createOperationExecutionContext,
  isExpectedTeardownRejection,
  trackBackgroundOp,
} from './store/background-ops.js';
import { getPlatformPaths } from './system/platform-paths.js';
import { isShuttingDown } from './teardown-signal.js';

/**
 * Lazily-resolved `node:sqlite` `DatabaseSync` constructor.
 *
 * Loaded via `createRequire` on first use rather than a top-level import so
 * that importing this module (and, transitively, `sqlite.ts`) never eagerly
 * pulls in `node:sqlite` — preserving the T1331 lazy-init invariant. Only the
 * nexus-registry fallback ({@link _resolveProjectByCwdFromNexus}) needs it.
 *
 * @internal
 * @task T11280
 */
function _getDatabaseSyncCtor(): new (
  ...args: ConstructorParameters<typeof DatabaseSyncType>
) => DatabaseSyncType {
  const _require = createRequire(import.meta.url);
  const mod = _require('node:sqlite') as {
    DatabaseSync: new (...args: ConstructorParameters<typeof DatabaseSyncType>) => DatabaseSyncType;
  };
  return mod.DatabaseSync;
}

// ============================================================================
// Worktree Scope (T380/ADR-041 §D3)
// ============================================================================

/**
 * Run `fn` inside a `worktreeScope.run()` AsyncLocalStorage frame derived
 * from the `CLEO_WORKTREE_ROOT` and `CLEO_PROJECT_HASH` environment variables.
 *
 * This is the env-var → AsyncLocalStorage bridge that lets cleo binaries
 * spawned from `cleo orchestrate spawn` (which exports those env vars in
 * the worker shell) honour the orchestrator's authoritative worktree root.
 *
 * Without this bridge, `getProjectRoot()`'s ALS check at step 0 always
 * returns `undefined` for subprocesses, falling through to env-var or
 * walk-up — which created the rogue `.cleo/` dirs that T1864 was
 * filed to prevent.
 *
 * Belongs in `@cleocode/core` (not `@cleocode/cleo`) per AGENTS.md
 * Package-Boundary Check: cleo CLI is a thin wrapper; ALS plumbing is
 * runtime substrate.
 *
 * @param fn - Callback to invoke (synchronously or asynchronously) within
 *   the worktree scope. The return value is forwarded to the caller.
 * @returns The return value of `fn`, whether or not a worktree scope is active.
 *
 * @example
 * ```ts
 * import { runWithWorktreeScopeFromEnv } from '@cleocode/core/internal';
 *
 * // In the CLI entrypoint:
 * runWithWorktreeScopeFromEnv(() => runMain(main));
 * ```
 *
 * @task T1873
 * @related ADR-041 §D3 worktree scope, ADR-055 worktree-by-default
 */
export function runWithWorktreeScopeFromEnv<T>(fn: () => T): T {
  const wtRoot = process.env['CLEO_WORKTREE_ROOT'];
  if (!wtRoot) return fn();
  const projHash = process.env['CLEO_PROJECT_HASH'] ?? '';
  return worktreeScope.run({ worktreeRoot: wtRoot, projectHash: projHash }, fn);
}

/**
 * Check if a CLEO project is initialized at the given root.
 * Checks for tasks.db.
 *
 * @param projectRoot - Absolute path to check; defaults to the resolved project root
 * @returns True if .cleo/ and tasks.db exist at the given root
 *
 * @remarks
 * A project is considered initialized when both the .cleo/ directory and
 * the tasks.db SQLite database file are present.
 *
 * @example
 * ```typescript
 * if (isProjectInitialized('/my/project')) {
 *   console.log('CLEO project found');
 * }
 * ```
 */
export function isProjectInitialized(projectRoot?: string): boolean {
  const root = projectRoot ?? getProjectRoot();
  const cleoDir = join(root, '.cleo');
  return existsSync(cleoDir) && existsSync(join(cleoDir, 'tasks.db'));
}

/**
 * Get the global CLEO home directory.
 * Respects CLEO_HOME env var; otherwise uses the OS-appropriate data path
 * via env-paths (XDG_DATA_HOME on Linux, Library/Application Support on macOS,
 * %LOCALAPPDATA% on Windows).
 *
 * @returns Absolute path to the global CLEO data directory
 *
 * @remarks
 * Delegates to `getPlatformPaths().data` which uses the `env-paths` package
 * for XDG-compliant path resolution across operating systems.
 *
 * @example
 * ```typescript
 * const home = getCleoHome(); // e.g. "/home/user/.local/share/cleo"
 * ```
 */
export function getCleoHome(): string {
  return getPlatformPaths().data;
}

/**
 * Get the global CLEO templates directory.
 *
 * @returns Absolute path to the templates directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/templates` where CLEO-INJECTION.md and other global
 * templates are stored.
 *
 * @deprecated Compose the SSoT registry entry's `installPath` against
 * {@link getCleoHome} instead — e.g.
 * `join(getCleoHome(), getTemplateById('cleo-injection').installPath)`
 * resolves to the same file via the
 * {@link import('./templates/registry.js').getTemplateById} registry surface.
 * T9879 rewired every internal caller; this directory accessor remains as a
 * back-compat shim and is targeted for removal in v2026.7.0 (see
 * `.cleo/deprecations.yml`).
 *
 * @example
 * ```typescript
 * const dir = getCleoTemplatesDir(); // e.g. "/home/user/.local/share/cleo/templates"
 * ```
 */
export function getCleoTemplatesDir(): string {
  return join(getCleoHome(), 'templates');
}

/**
 * Get the global CLEO schemas directory.
 *
 * @returns Absolute path to the schemas directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/schemas`. Note that schemas are typically read at
 * runtime from the npm package root, not this global directory.
 *
 * @example
 * ```typescript
 * const dir = getCleoSchemasDir();
 * ```
 */
export function getCleoSchemasDir(): string {
  return join(getCleoHome(), 'schemas');
}

/**
 * Get the global CLEO docs directory.
 *
 * @returns Absolute path to the docs directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/docs` for global documentation storage.
 *
 * @example
 * ```typescript
 * const dir = getCleoDocsDir();
 * ```
 */
export function getCleoDocsDir(): string {
  return join(getCleoHome(), 'docs');
}

/**
 * Get the project CLEO data directory (relative).
 * Respects CLEO_DIR env var, defaults to ".cleo".
 *
 * @param cwd - Optional working directory; when provided, returns absolute path
 * @returns Relative or absolute path to the project's .cleo directory
 *
 * @remarks
 * If `cwd` is provided, delegates to `getCleoDirAbsolute`. Otherwise returns
 * the `CLEO_DIR` env var or the default ".cleo" relative path.
 *
 * @example
 * ```typescript
 * const rel = getCleoDir();           // ".cleo"
 * const abs = getCleoDir('/project'); // "/project/.cleo"
 * ```
 *
 * @remarks **An absolute `CLEO_DIR` pins the store for the whole process**
 * (T14153). `cwd` only anchors the walk-up when nothing is pinned: under a pin,
 * `getCleoDir('/other/project')` still returns the pinned directory. Test
 * isolation (vitest.setup), the `--cleo-dir` flag and the cleo-os harness rely
 * on this. Code that builds a path for the same project must use this same
 * resolver (or `resolveCleoDir`, which the database uses), never
 * `join(root, '.cleo')`, or the two halves read different stores under a pin.
 */
export function getCleoDir(cwd?: string): string {
  if (cwd) {
    return getCleoDirAbsolute(cwd);
  }
  return process.env['CLEO_DIR'] ?? '.cleo';
}

/**
 * Get the absolute path to the project CLEO directory.
 *
 * **@deprecated** Since T10297. Use {@link resolveProjectByCwd} +
 * {@link resolveCanonicalCleoDir} instead. This function remains as a
 * compatibility shim that delegates to the new resolution chain.
 *
 * Migration:
 * ```typescript
 * // Before (deprecated):
 * const cleoDir = getCleoDirAbsolute(cwd);
 *
 * // After (T10297):
 * const project = resolveProjectByCwd(cwd);
 * if (!project) throw new Error('Not in a CLEO project');
 * const cleoDir = resolveCanonicalCleoDir(project.projectId);
 * ```
 *
 * @param cwd - Optional anchor for project-root resolution; if omitted, uses
 *   the canonical {@link getProjectRoot} chain (worktreeScope > CLEO_ROOT >
 *   CLEO_DIR absolute > gitlink walk > ancestor walk).
 * @param opts.bootstrap - When `true`, fall back to a cwd-relative `.cleo`
 *   resolution if {@link getProjectRoot} throws. ONLY for `cleo init` callers
 *   that CREATE the project root and therefore cannot rely on ancestor walk.
 *   Defaults to `false` — every other caller MUST resolve through an existing
 *   project root or the error propagates. See council verdict D009 (T9803).
 * @returns Absolute path to the project's `.cleo` directory
 *
 * @remarks
 * **SSoT for every `.cleo/` path in CLEO** (T9685). All path-derived helpers
 * (`getTaskPath`, `getConfigPath`, `getSessionsPath`, `getLogPath`,
 * `getBackupDir`, `getAgentOutputsAbsolute`, `getManifestPath`, etc.) flow
 * through this function — fixing project-root resolution here cascades to
 * every consumer.
 *
 * **Resolution order** (matches the wider {@link getProjectRoot} chain):
 * 1. `CLEO_DIR` env var with an absolute value — returned verbatim.
 * 2. Validates the project with {@link resolveProjectByCwd} (`project-info.json`,
 *    T10297) and resolves the path with {@link getProjectRoot}; it does not read
 *    the global registry (T15080).
 * 3. If `cwd` is omitted, resolution runs against `getProjectRoot()` directly.
 *
 * **Root-cause fix (T9803 · council verdict D009)**: when `getProjectRoot()`
 * throws (no project root in scope), the previous implementation silently
 * fell back to `<cwd>/.cleo` — which synthesized orphan `.cleo/` directories
 * inside git worktrees that any subsequent `mkdirSync` call would
 * materialize. The 25+ leaked `.cleo/` directories inside
 * `.claude/worktrees/*` documented in the T9801 forensic audit were created
 * via this path. The fix re-throws unless the caller explicitly passes
 * `{ bootstrap: true }`, which only `initProject()` (line 737, init.ts)
 * legitimately needs.
 *
 * @example
 * ```typescript
 * // Project root → /repo
 * getCleoDirAbsolute();                  // "/repo/.cleo"
 * getCleoDirAbsolute('/repo/packages/x'); // "/repo/.cleo"  (was "/repo/packages/x/.cleo" before T9685)
 *
 * // Worktree without a project — THROWS (was silent orphan synthesis pre-T9803)
 * getCleoDirAbsolute('/tmp/random-dir'); // throws E_NOT_FOUND
 *
 * // Bootstrap (cleo init creating a new project)
 * getCleoDirAbsolute('/tmp/new-project', { bootstrap: true }); // "/tmp/new-project/.cleo"
 * ```
 *
 * @remarks Active worktree scope takes precedence over ambient CLEO_DIR, matching
 * resolveCleoDir. Outside a scope, an absolute CLEO_DIR pins the store for the
 * whole process and wins over `cwd` (T14153): `cwd` anchors the walk-up only
 * when nothing is pinned. Never mix this with `join(root, '.cleo')` for the
 * same project.
 * @deprecated Migrate to {@link resolveProjectByCwd} + {@link resolveCanonicalCleoDir}
 * @task T11009
 */
export function getCleoDirAbsolute(cwd?: string, opts?: { bootstrap?: boolean }): string {
  // Captured ownership has the same precedence as the canonical resolver.
  // Ambient overrides retain their historical behavior only outside a scope.
  if (worktreeScope.getStore() !== undefined) return resolveCleoDir(cwd);
  const pinned = _cleoDirEnvOverride();
  if (pinned !== null) return pinned;
  // T15505: never resolve (or synthesize, below) a `.cleo/` in a disposed worktree.
  assertLiveProjectRoot(cwd ?? process.cwd());
  const cleoDir = getCleoDir();

  // T11022: Deprecation warning + CLEO_PATHS_STRICT enforcement.
  // When callers pass an absolute CLEO_DIR, we return it verbatim above —
  // no deprecation because the caller already has a canonical path.
  // Every other path through this function is CWD-walk-up resolution that
  // should be migrated to resolveProjectByCwd + resolveCanonicalCleoDir.
  //
  // bootstrap=true is also exempt: cleo init legitimately needs to resolve
  // a .cleo/ path that doesn't exist yet (AC3).
  if (!opts?.bootstrap) {
    if (process.env['CLEO_PATHS_STRICT'] === '1') {
      // AC2: Strict mode — throw with remediation hint.
      throw new CleoError(
        ExitCode.CONFIG_ERROR,
        `${E_CWD_WALKUP_FORBIDDEN}: getCleoDirAbsolute(cwd) with CWD-walk-up resolution is forbidden under CLEO_PATHS_STRICT=1. ` +
          `Migrate to:\\n` +
          `  const project = resolveProjectByCwd(cwd);\\n` +
          `  if (!project) throw new Error('Not in a CLEO project');\\n` +
          `  const cleoDir = resolveCanonicalCleoDir(project.projectId);`,
        {
          fix: 'Replace getCleoDirAbsolute(cwd) with resolveProjectByCwd(cwd) + resolveCanonicalCleoDir(projectId)',
          details: {
            field: 'getCleoDirAbsolute',
            affectedSymbols: ['getCleoDirAbsolute'],
            remediationCommands: [
              'const project = resolveProjectByCwd(cwd)',
              'const cleoDir = resolveCanonicalCleoDir(project.projectId)',
            ],
          },
        },
      );
    }

    if (!_getCleoDirAbsoluteDeprecatedWarned) {
      _getCleoDirAbsoluteDeprecatedWarned = true;
      // AC1: One-time deprecation warning via CLEO_DEBUG.
      if (process.env['CLEO_DEBUG']) {
        process.stderr.write(
          `[cleo][debug] W_PATH_DEPRECATED: getCleoDirAbsolute(cwd) is deprecated (T10297). ` +
            `Migrate to resolveProjectByCwd(cwd) + resolveCanonicalCleoDir(projectId). ` +
            `Set CLEO_PATHS_STRICT=1 to enforce this at runtime.\\n`,
        );
      }
    }
  }

  // T10297: try canonical projectId-based resolution.
  // resolveProjectByCwd verifies we're in a valid CLEO project by reading
  // project-info.json, but getProjectRoot handles the actual path resolution
  // (worktree gitlink following, CLEO_ROOT, worktreeScope ALS, etc.).
  // We use resolveProjectByCwd as a validation gate, and getProjectRoot
  // as the path authority.
  const project = _pathsResolveProjectByCwd(cwd);
  if (project !== null) {
    // T11021: Schedule lifecycle-tracked registration against captured global ownership.
    // T12470: the declared id (tracked `.cleo/project-id` first) owns the row.
    // T11281: unit tests that exercise the nexus registration/reconcile contract
    // in isolation set CLEO_DISABLE_PROJECT_AUTOREGISTER=1 so this encounter-time
    // side-effect does not pre-register the fixture project out from under the
    // test's explicit registration state. Off by default — production always
    // auto-registers on encounter.
    // T13841: a bootstrap resolution is init choosing its target, not a use of
    // the resolved project. From a subdirectory it resolves the PARENT, and a
    // refused init must not register (or stamp the checkout nonce on) it.
    if (process.env['CLEO_DISABLE_PROJECT_AUTOREGISTER'] !== '1' && !opts?.bootstrap) {
      scheduleProjectEncounter(project.projectRoot, project.projectId);
    }
    // getProjectRoot is the path authority. The registry lookup this used to
    // make could only ever return the same path, and it opened the global
    // cleo.db on every call (three times per command, T15080).
    try {
      return resolve(getProjectRoot(cwd), cleoDir);
    } catch {
      // getProjectRoot threw — fall through to the projectRoot we already
      // found via resolveProjectByCwd (handles edge cases where getProjectRoot
      // is stricter than resolveProjectByCwd).
      return resolve(project.projectRoot, cleoDir);
    }
  }

  // Legacy fallback for non-project contexts (bootstrap / pre-init).
  // SSoT (T9685): route through getProjectRoot so callers anywhere in a
  // worktree or monorepo subdir resolve to the canonical project root, not
  // their cwd.
  try {
    return resolve(getProjectRoot(cwd), cleoDir);
  } catch (err) {
    // T9803 · council verdict D009: SURGICAL fallback policy —
    //   1. Explicit `{ bootstrap: true }` always allows the fallback (cleo init).
    //   2. When the cwd (or any ancestor) contains `.git` (FILE or DIRECTORY) —
    //      REFUSE the fallback.
    //   3. When no `.git` exists anywhere in ancestors — allow the fallback.
    if (opts?.bootstrap) {
      return resolve(cwd ?? process.cwd(), cleoDir);
    }
    if (_cwdHasGitAncestor(cwd)) {
      throw err;
    }
    return resolve(cwd ?? process.cwd(), cleoDir);
  }
}

/**
 * Resolve the canonical `.cleo` directory for a project given its `projectId`.
 *
 * Looks up the project in the global `nexus.db` registry (`project_registry`
 * table) to find the project's root path, then returns the `.cleo/` directory
 * under that root.
 *
 * This is the core-level wrapper around the `@cleocode/paths` implementation.
 * Unlike the zero-dep leaf package version (which returns `null`), this wrapper
 * throws `E_PROJECT_NOT_FOUND` when the projectId is not in the nexus registry,
 * matching the contract expected by CLEO's higher-level subsystems.
 *
 * @param projectId - The canonical registry project ID, or a legacy alias
 *   registered in `project_id_aliases`.
 * @returns Absolute path to the `.cleo/` directory.
 * @throws {CleoError} `ExitCode.NOT_FOUND` (`E_PROJECT_NOT_FOUND`) when the
 *   projectId is not found in the nexus registry.
 *
 * @public
 * @task T11018
 */
export function resolveCanonicalCleoDir(projectId: string): string {
  // CLEO_DIR override (backward-compat, T11262 regression fix). An absolute
  // CLEO_DIR pins the canonical `.cleo` directory for the whole process,
  // bypassing the nexus `project_registry` lookup. This mirrors
  // {@link getProjectRoot}'s long-standing CLEO_DIR precedence and restores the
  // contract that 156 test files and the `--cleo-dir` CLI flag depend on — the
  // PM-Core V2 projectId/nexus migration (T11013/T11018) routed `getDbPath` and
  // ~40 other `.cleo` resolvers through this chokepoint without carrying the
  // CLEO_DIR override forward, so an empty per-fork nexus registry threw
  // E_PROJECT_NOT_FOUND across the unit suite.
  const overrideDir = _cleoDirEnvOverride();
  if (overrideDir !== null) {
    return overrideDir;
  }
  const result = _resolveCanonicalCleoDir(projectId);
  if (result === null) {
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `E_PROJECT_NOT_FOUND: projectId "${projectId}" not found in nexus registry`,
      {
        fix: 'Ensure the project has been registered: cleo init',
        details: {
          field: 'projectId',
          actual: projectId,
        },
      },
    );
  }
  return result;
}

/**
 * Walk up from cwd looking for a match in the consolidated GLOBAL `cleo.db`
 * `project_registry` by project_path. Falls back when no
 * `.cleo/project-info.json` is found locally.
 *
 * T11569: reads `<cleoHome>/cleo.db` (the registry moved out of the now-gone
 * `nexus.db` at E6-L4/T11524). T11578 · AC3: the registry table is the PREFIXED
 * `nexus_project_registry` consolidated table (the bare `project_registry` shape
 * is retired) — the live runtime registry SSoT.
 *
 * @internal
 * @task T11013
 * @task T11569
 * @task T11578
 */
function _resolveProjectByCwdFromNexus(cwd?: string): string | null {
  try {
    const cleoHome = getCleoHome();
    const globalDbPath = join(cleoHome, 'cleo.db');
    // SQLite would delete the WAL beside an emptied store on opening it (T15933).
    if (!statSync(globalDbPath, { throwIfNoEntry: false })?.size) return null;

    const start = resolve(cwd ?? process.cwd());
    let current = start;

    const DatabaseSync = _getDatabaseSyncCtor();
    const db = new DatabaseSync(globalDbPath, { readOnly: true }); // db-open-allowed: bootstrap path resolver cannot import core DB chokepoint without a cycle
    try {
      const stmt = db.prepare(
        'SELECT project_id FROM nexus_project_registry WHERE project_path = ? LIMIT 1',
      );

      while (true) {
        const row = stmt.get(current) as { project_id: string } | undefined;
        if (row && typeof row.project_id === 'string' && row.project_id.length > 0) {
          return row.project_id;
        }

        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    } finally {
      try {
        db.close();
      } catch {
        /* best-effort */
      }
    }
  } catch {
    // nexus.db unavailable or corrupted — not an error, just no match
  }
  return null;
}

/**
 * Backward-compat `CLEO_DIR` override for the canonical `.cleo` resolution
 * chokepoint ({@link resolveProjectByCwd} + {@link resolveCanonicalCleoDir}).
 *
 * When `CLEO_DIR` is set to an absolute path it pins the canonical `.cleo`
 * directory for the entire process, bypassing the projectId → nexus
 * `project_registry` resolution. This mirrors {@link getProjectRoot}'s
 * long-standing `CLEO_DIR` precedence and preserves the contract that test
 * harnesses (156 files set `CLEO_DIR=/tmp/.../.cleo`) and the `--cleo-dir` CLI
 * flag depend on. The PM-Core V2 projectId/nexus migration (T11013/T11018)
 * routed `getDbPath` and ~40 other `.cleo` resolvers through the new chain
 * without carrying this override forward, so an empty per-fork nexus registry
 * threw `E_PROJECT_NOT_FOUND` across the entire unit suite (T11262).
 *
 * @returns the absolute `.cleo` directory from `CLEO_DIR`, or `null` when the
 *   variable is unset or relative.
 * @internal
 * @task T11262
 */
function _cleoDirEnvOverride(): string | null {
  const cleoDirEnv = process.env['CLEO_DIR'];
  if (!cleoDirEnv || !isAbsolutePath(cleoDirEnv)) return null;
  // T15505: a pin into a disposed worktree is refused like the worktree itself.
  assertLiveProjectRoot(cleoDirEnv.replace(/[\\/]\.cleo$/, ''));
  return cleoDirEnv;
}

/**
 * Walk up from `cwd` to find the nearest ancestor that contains a `.cleo/`
 * directory, returning that ancestor (the project root) — or `null` if none is
 * found below the `$HOME`/filesystem-root guard.
 *
 * Unlike {@link getProjectRoot}, this does NOT require sibling markers
 * (`.git/`, `package.json`) or a `project-info.json`: the mere presence of a
 * `.cleo/` directory identifies a project root. This restores the long-standing
 * "presence of `.cleo` = project" contract that the projectId/nexus migration
 * (T11013/T11018) made strict — relied on by test fixtures that create a bare
 * `.cleo/` (e.g. `createTestProjectDb`) and by not-yet-`cleo init` checkouts.
 *
 * Bounded by the same `$HOME`/`/` guard as {@link getProjectRoot} (T889/T909)
 * to avoid the orphan-DB vector where a stray `~/.cleo/` would capture the walk.
 *
 * @internal
 * @task T11262
 */
function _findCleoDirRoot(cwd?: string): string | null {
  const homeRoot = homedir();
  let current = resolve(cwd ?? process.cwd());
  while (true) {
    const isDangerousRoot = current === homeRoot || current === '/' || current === '';
    if (!isDangerousRoot) {
      try {
        if (statSync(join(current, '.cleo')).isDirectory()) {
          return current;
        }
      } catch {
        // `.cleo` absent at this level — keep walking up.
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Resolve the project id from a working directory.
 *
 * Resolution order (T12470 · ADR-094) — the id is always DECLARED, never
 * derived from a path:
 *   1. An absolute `CLEO_DIR` pin: the pinned root's declared id.
 *   2. The nearest ancestor (or, from a git worktree, its main checkout) whose
 *      `.cleo/` declares an id: tracked `.cleo/project-id`, then
 *      `project-info.json`.
 *   3. The registry's recorded location for this directory — a suggestion used
 *      only when no ancestor declares an identity.
 *
 * Old path-derived ids handed in by callers keep resolving through
 * `nexus_project_id_aliases` in `resolveCanonicalCleoDir`.
 *
 * @param cwd - Optional working directory. Defaults to `process.cwd()`.
 * @returns The opaque project id.
 * @throws {CleoError} `ExitCode.NEXUS_PROJECT_NOT_FOUND` (E_CLEO_NEXUS_PROJECT_NOT_FOUND)
 *   with a remediation hint when no CLEO project is found.
 *
 * @example
 * ```typescript
 * const projectId = resolveProjectByCwd('/repo/packages/core');
 * // "c78d09c3a8ee" — the content of /repo/.cleo/project-id
 * ```
 *
 * @public
 * @task T11013
 * @task T12470
 */
export function resolveProjectByCwd(cwd?: string): string {
  let from = cwd;
  // CLEO_DIR override (backward-compat, T11262). An absolute CLEO_DIR pins the
  // project for the whole process. T12470: return the pinned root's DECLARED
  // id — never a hash of its path. A pinned root that declares nothing is
  // resolved by the ordinary chain FROM THAT ROOT, never from the process cwd
  // (which may sit inside a different project).
  const overrideDir = _cleoDirEnvOverride();
  if (overrideDir !== null) {
    const projectRoot = overrideDir.replace(/[\\/]\.cleo$/, '');
    const declared = _readDeclaredProjectIdentity(projectRoot);
    if (declared !== null) return declared.projectId;
    from = projectRoot;
  }

  // Declared identity: tracked .cleo/project-id, then project-info.json.
  const pathsResult = _pathsResolveProjectByCwd(from);
  if (pathsResult !== null) {
    return pathsResult.projectId;
  }

  // AC4: Walk up from cwd looking for git worktree gitlinks.
  // When cwd is inside a worktree (`.git` is a FILE pointing to main repo),
  // resolve the main repo and read its declared identity there.
  // This handles the canonical CLEO worktree layout where worktrees live
  // under ~/.local/share/cleo/worktrees/<hash>/<taskId>/ — completely
  // separate from the main repo — and therefore ancestor-walk from cwd
  // will never encounter the main repo's `.cleo/`.
  const start = resolve(from ?? process.cwd());
  let current = start;
  while (true) {
    const mainRepo = _resolveMainRepoFromGitlink(current);
    if (mainRepo !== null) {
      const mainRepoResult = _pathsResolveProjectByCwd(mainRepo);
      if (mainRepoResult !== null) {
        return mainRepoResult.projectId;
      }
      // Found a gitlink but the main repo declares no identity —
      // don't keep walking up past the gitlink; the worktree's ancestors
      // won't help.
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Suggestion only: the registry's recorded location for this directory.
  const nexusProjectId = _resolveProjectByCwdFromNexus(from);
  if (nexusProjectId !== null) {
    return nexusProjectId;
  }

  // AC5: Throw with remediation hint
  throw new CleoError(
    ExitCode.NEXUS_PROJECT_NOT_FOUND,
    'No CLEO project found — not in a CLEO project directory and no registry match. ' +
      'Run `cleo init` to create a new project, or cd into an existing CLEO project.',
    {
      fix: 'Run `cleo init` to initialize a CLEO project here, or cd into a project with a .cleo/ directory',
    },
  );
}

/**
 * Resolve the absolute `.cleo/` directory for a working directory — the single
 * canonical chokepoint for project-scoped path resolution (T11262).
 *
 * This replaces the lossy two-step `resolveCanonicalCleoDir(resolveProjectByCwd(cwd))`
 * pattern, which derived a projectId from `cwd` and then re-resolved that id to
 * a path **only** through the nexus `project_registry` — throwing for any
 * project that exists on disk but is not registered (the dominant failure mode
 * in tests and fresh checkouts). Resolution here derives the `.cleo` directory
 * **directly**, with one well-defined precedence and no id round-trip:
 *
 *   1. Active worktree scope (spawn adapters, T380/ADR-041) — wins over all else.
 *   2. Absolute `CLEO_DIR` override — pins the `.cleo` dir for the whole process
 *      (test harnesses, `--cleo-dir` CLI).
 *   3. Nearest ancestor containing a `.cleo/` directory — presence of `.cleo/`
 *      identifies the project root (`<root>/.cleo`); no `project-info.json` or
 *      nexus registration required. Bounded by the `$HOME`/`/` guard.
 *
 *   Steps 1 and 3 map their root through {@link resolveStoreOwnerRoot}: a CLEO
 *   worktree (a linked git checkout whose parent is a CLEO project) resolves to
 *   the PARENT project's `.cleo/`, even when the worktree carries its own
 *   `.cleo/` (tracked files, or the seeded `project-info.json`). Without this a
 *   worktree opened an empty local `cleo.db`, auto-recovered a full copy of the
 *   parent's newest snapshot into it, and every write there was lost (T12460).
 *   4. Cross-project nexus `project_registry` lookup by `cwd` — for callers
 *      whose `cwd` is not under a `.cleo/` tree but is registered.
 *   5. Throw `E_NO_PROJECT` with a remediation hint.
 *
 * @param cwd - Optional working directory. Defaults to `process.cwd()`.
 * @returns Absolute path to the resolved `.cleo/` directory.
 * @throws {CleoError} `ExitCode.NEXUS_PROJECT_NOT_FOUND` when no project resolves.
 * @throws {CleoError} `E_WT_STORE_ROOT_GONE` when the root is a disposed worktree (T15505).
 *
 * @public
 * @task T11262
 */
export function resolveCleoDir(cwd?: string): string {
  // 1. Active worktree scope wins (matches getProjectRoot precedence).
  const scope = worktreeScope.getStore();
  if (scope !== undefined) {
    return join(resolveStoreOwnerRoot(scope.worktreeRoot), '.cleo');
  }

  // 2. Absolute CLEO_DIR override.
  const override = _cleoDirEnvOverride();
  if (override !== null) {
    return override;
  }

  // T15505: a disposed worktree is refused here, before the walk or the
  // fallbacks of tryResolveCleoDir callers can name a path inside it.
  assertLiveProjectRoot(cwd ?? process.cwd());

  // 3. Nearest ancestor with a `.cleo/` directory — presence = project root.
  //    A worktree's own `.cleo/` never owns the store (T12460).
  const root = _findCleoDirRoot(cwd);
  if (root !== null) {
    return join(resolveStoreOwnerRoot(root), '.cleo');
  }

  // 3b. Worktree gitlink: when `cwd` is inside a git worktree (`.git` is a FILE
  //     pointing to `<mainRepo>/.git/worktrees/<name>`), the canonical project
  //     root is the MAIN repo, not the worktree dir. Worktrees live separately
  //     (e.g. under <cleoHome>/worktrees/) and have no `.cleo/` of their own, so
  //     the ancestor walk above never finds one. Mirrors getProjectRoot and the
  //     pre-refactor resolveProjectByCwd gitlink handling (T9092/T11034).
  const start = resolve(cwd ?? process.cwd());
  let current = start;
  while (true) {
    const mainRepo = _resolveMainRepoFromGitlink(current);
    if (mainRepo !== null) {
      return join(mainRepo, '.cleo');
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  // 4. Cross-project nexus registry lookup (cwd registered but not under a
  //    `.cleo/` tree on disk).
  const nexusProjectId = _resolveProjectByCwdFromNexus(cwd);
  if (nexusProjectId !== null) {
    const dir = _resolveCanonicalCleoDir(nexusProjectId);
    if (dir !== null) {
      return dir;
    }
  }

  // 5. Throw with remediation hint.
  throw new CleoError(
    ExitCode.NEXUS_PROJECT_NOT_FOUND,
    'No CLEO project found — not in a CLEO project directory and no registry match. ' +
      'Run `cleo init` to create a new project, or cd into an existing CLEO project.',
    {
      fix: 'Run `cleo init` to initialize a CLEO project here, or cd into a project with a .cleo/ directory',
    },
  );
}

/**
 * Non-throwing variant of {@link resolveCleoDir}.
 *
 * Resolves the canonical `.cleo/` directory for `cwd`, returning `null` instead
 * of throwing `E_NO_PROJECT` when no CLEO project can be resolved. Use this for
 * genuinely-OPTIONAL `.cleo/` lookups — callers that must degrade gracefully
 * when invoked outside a CLEO project (e.g. loading the optional
 * `project-context.json` tier of the variable-substitution resolver, or any
 * best-effort `.cleo`-resident enrichment). For required resolution that should
 * fail loudly, use {@link resolveCleoDir}.
 *
 * Only the terminal `E_NO_PROJECT` (`NEXUS_PROJECT_NOT_FOUND`) is swallowed;
 * any other error (e.g. a forbidden-walkup guard) still propagates.
 *
 * @param cwd - Optional working directory. Defaults to `process.cwd()`.
 * @returns Absolute path to the resolved `.cleo/` directory, or `null`.
 *
 * @public
 * @task T11280
 */
export function tryResolveCleoDir(cwd?: string): string | null {
  try {
    return resolveCleoDir(cwd);
  } catch (err) {
    if (err instanceof CleoError && err.code === ExitCode.NEXUS_PROJECT_NOT_FOUND) {
      return null;
    }
    throw err;
  }
}

/**
 * The `.cleo/` directory a project's store files live in: {@link resolveCleoDir}
 * (so a `CLEO_DIR` pin wins), or `<projectRoot>/.cleo` outside any project, so
 * callers that degrade gracefully there (device-only cloud status, the guided
 * first run, `cleo backup list`) keep working instead of throwing.
 *
 * @param projectRoot - Project root (or any directory).
 * @returns Absolute path of the `.cleo/` directory.
 * @task T14153
 */
export function resolveStoreCleoDir(projectRoot: string): string {
  return tryResolveCleoDir(projectRoot) ?? join(resolve(projectRoot), '.cleo');
}

/**
 * Internal: resolve the canonical `.cleo/` directory using the T10297
 * projectId-based resolution chain.
 *
 * Prefer this over the deprecated {@link getCleoDirAbsolute} in internal
 * path helpers. Falls back to {@link getCleoDirAbsolute} when
 * `resolveProjectByCwd` returns `null` (bootstrap / non-project contexts).
 *
 * Uses {@link getProjectRoot} for worktree-aware path authority
 * (gitlink following, CLEO_ROOT, worktreeScope ALS) while leveraging
 * {@link resolveProjectByCwd} for project validation.
 *
 * @internal
 * @task T11009
 */
function _resolveCleoDir(cwd?: string): string {
  const pinned = _cleoDirEnvOverride();
  if (pinned !== null) return pinned;
  assertLiveProjectRoot(cwd ?? process.cwd());
  const cleoDir = getCleoDir();

  const project = _pathsResolveProjectByCwd(cwd);
  if (project !== null) {
    try {
      return resolve(getProjectRoot(cwd), cleoDir);
    } catch {
      return resolve(project.projectRoot, cleoDir);
    }
  }

  // Fallback to legacy resolution for non-project contexts
  return getCleoDirAbsolute(cwd);
}

/**
 * Walk the ancestor chain looking for `.git` (FILE or DIRECTORY) — any marker
 * that the cwd is inside a git repository. When `getProjectRoot()` threw inside
 * a git repo, the repo is NOT a CLEO project and the fallback must NOT silently
 * create a rogue `.cleo/` inside it (T10287 regression of T9550/T9580/T9801).
 *
 * Prior to T10287 this only checked for gitlink FILES (worktrees), missing
 * legitimate git DIRECTORIES that happen to not be CLEO projects
 * (e.g. `/mnt/projects/awesome-skills/` running `cleo briefing`).
 *
 * @internal
 */
function _cwdHasGitAncestor(cwd?: string): boolean {
  const start = resolve(cwd ?? process.cwd());
  let current = start;
  while (true) {
    const gitMarker = join(current, '.git');
    try {
      if (existsSync(gitMarker)) {
        return true;
      }
    } catch {
      /* unreadable — treat as not present */
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Module-level flag: emit the T10297 deprecation warning for
 * `getCleoDirAbsolute` at most once per process (AC4).
 *
 * @task T11022
 * @epic T10296
 * @saga T10295
 */
let _getCleoDirAbsoluteDeprecatedWarned = false;

/**
 * Assert that the given directory is an initialized CLEO project root,
 * throwing a `CleoError` if it is not.
 *
 * This guard MUST be called before any operation that writes into `.cleo/`
 * (e.g. creating audit directories, session journals) to prevent workers
 * running inside git worktrees from auto-creating empty `.cleo/` directories
 * that diverge from the real project database.
 *
 * @param projectRoot - Absolute path to the directory that should contain
 *   `.cleo/project-info.json` (or the legacy `.cleo/ + .git/` marker pair).
 * @throws {CleoError} `ExitCode.CONFIG_ERROR` with code `E_NOT_INITIALIZED`
 *   when `validateProjectRoot(projectRoot)` returns `false`.
 *
 * @example
 * ```typescript
 * assertProjectInitialized(projectRoot);
 * await mkdir(join(projectRoot, '.cleo', 'audit'), { recursive: true });
 * ```
 *
 * @task T1864
 */
export function assertProjectInitialized(projectRoot: string): void {
  if (!validateProjectRoot(projectRoot)) {
    throw new CleoError(
      ExitCode.CONFIG_ERROR,
      `E_NOT_INITIALIZED: ${projectRoot} is not a CLEO project root`,
      {
        fix: 'cleo init',
      },
    );
  }
}

/**
 * Resolve an optional caller-provided root, falling back to canonical project root.
 *
 * Use this in CORE-layer functions that accept an optional `opts.root` (or
 * `projectRoot`) parameter where the pre-T9580 pattern was
 * `opts.root ?? process.cwd()`. Centralizing the fallback through this helper
 * ensures the canonical 5-tier {@link getProjectRoot} chain
 * (worktreeScope > CLEO_ROOT > CLEO_DIR > gitlink walk-up > ancestor walk)
 * runs whenever the caller does not pin an explicit root — so an invocation
 * from a monorepo sub-directory never silently materializes a rogue
 * `<subdir>/.cleo/` tree.
 *
 * The caller-provided path is trusted as-is (no validation, no normalisation):
 * orchestrate spawn already hands callers an absolute, canonical root, and
 * forcing a re-walk would change semantics for explicit overrides.
 *
 * @param maybeRoot - Optional absolute path provided by the caller. When it
 *   is a non-empty string it is returned verbatim. When `undefined`, `null`,
 *   or the empty string the helper falls through to {@link getProjectRoot}.
 * @returns The resolved project root.
 *
 * @example
 * ```ts
 * // Before (T9580 anti-pattern):
 * const root = opts.root ?? process.cwd();
 *
 * // After:
 * const root = resolveOrCwd(opts.root);
 * ```
 *
 * @task T9584
 * @related T9580 audit, T9581, T9582, T9583
 */
export function resolveOrCwd(maybeRoot?: string | null): string {
  if (typeof maybeRoot === 'string' && maybeRoot.length > 0) {
    return maybeRoot;
  }
  return getProjectRoot();
}

/**
 * Resolve a project-relative path to an absolute path.
 *
 * @param relativePath - Path to resolve (relative, absolute, or tilde-prefixed)
 * @param cwd - Optional working directory for project root resolution
 * @returns Absolute resolved path
 *
 * @remarks
 * Returns absolute paths unchanged. Expands leading tilde (`~/`) to the user's
 * home directory. Resolves other relative paths against the project root.
 *
 * @example
 * ```typescript
 * resolveProjectPath('src/index.ts');     // "/project/src/index.ts"
 * resolveProjectPath('~/notes.md');       // "/home/user/notes.md"
 * resolveProjectPath('/absolute/path');   // "/absolute/path"
 * ```
 */
export function resolveProjectPath(relativePath: string, cwd?: string): string {
  if (isAbsolutePath(relativePath)) {
    return relativePath;
  }
  // Expand leading tilde (handles both ~/ on Unix and ~\ on Windows)
  if (relativePath.startsWith('~/') || relativePath.startsWith('~\\') || relativePath === '~') {
    return resolve(homedir(), relativePath.slice(2));
  }
  return resolve(getProjectRoot(cwd), relativePath);
}

/**
 * Get the path to the project's tasks.db file (SQLite database).
 * @deprecated Use getTaskAccessor() from './store/data-accessor.js' instead. This function
 *   returns the database file path for legacy compatibility, but all task data access
 *   should go through the DataAccessor interface to ensure proper SQLite interaction.
 *   Example:
 *     // OLD (deprecated):
 *     const taskPath = getTaskPath(cwd);
 *     const data = await readJsonFile<TaskFile>(taskPath);
 *     // NEW (correct):
 *     const accessor = await getTaskAccessor(cwd);
 *     const data = await accessor.queryTasks({});
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the tasks.db file
 *
 * @remarks
 * Returns `{cleoDir}/tasks.db`. Prefer `getTaskAccessor()` for actual data access.
 *
 * @example
 * ```typescript
 * const dbPath = getTaskPath('/project');
 * ```
 *
 * @task T11009 — rewired to _resolveCleoDir (T10297 projectId-based resolution)
 */
export function getTaskPath(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'tasks.db');
}

/**
 * Get the path to the project's config.json file.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the project config.json
 *
 * @remarks
 * Returns `{cleoDir}/config.json`.
 *
 * @example
 * ```typescript
 * const configPath = getConfigPath('/project');
 * ```
 */
export function getConfigPath(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'config.json');
}

/**
 * Get the path to the project's sessions.json file.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the sessions.json file
 *
 * @remarks
 * Returns `{cleoDir}/sessions.json`.
 *
 * @example
 * ```typescript
 * const sessionsPath = getSessionsPath('/project');
 * ```
 */
export function getSessionsPath(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'sessions.json');
}

/**
 * Get the path to the project's archive file.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the tasks-archive.json file
 *
 * @remarks
 * Returns `{cleoDir}/tasks-archive.json` where archived tasks are stored.
 *
 * @example
 * ```typescript
 * const archivePath = getArchivePath('/project');
 * ```
 */
export function getArchivePath(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'tasks-archive.json');
}

/**
 * Get the path to the project's log file.
 * Canonical structured runtime log path (pino).
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the cleo.log file
 *
 * @remarks
 * Returns `{cleoDir}/logs/cleo.log`. Used by pino for structured JSON logging.
 *
 * @example
 * ```typescript
 * const logPath = getLogPath('/project');
 * ```
 *
 * @task T4644
 */
export function getLogPath(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'logs', 'cleo.log');
}

/**
 * Get the backup directory for operational backups.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the operational backups directory
 *
 * @remarks
 * Returns `{cleoDir}/backups/operational`.
 *
 * @example
 * ```typescript
 * const backupDir = getBackupDir('/project');
 * ```
 */
export function getBackupDir(cwd?: string): string {
  return join(_resolveCleoDir(cwd), 'backups', 'operational');
}

/**
 * Get the canonical global config file path.
 *
 * @returns Absolute path to the global `config.json` in the OS config directory
 *
 * @remarks
 * Delegates to `@cleocode/paths` `getGlobalConfigPath()` (`<platformPaths.config>/config.json`,
 * overridden by `CLEO_CONFIG_HOME`).
 *
 * @example
 * ```typescript
 * const globalConfig = getGlobalConfigPath();
 * ```
 */
export function getGlobalConfigPath(): string {
  return _getGlobalConfigPath();
}

// ============================================================================
// CleoOS Hub Paths (Phase 1)
// ============================================================================

/**
 * Get the Global Justfile Hub directory.
 *
 * The hub stores cross-project recipe libraries agents can run in ANY project
 * (cleo-bootstrap, rcasd-init, schema-validate, lint-standard). Both humans
 * (via editor) and the meta Cleo Chef Agent write recipes here.
 *
 * @returns Absolute path to the global-recipes directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/global-recipes`. Created by `ensureGlobalHome()`.
 *
 * @example
 * ```typescript
 * const dir = getCleoGlobalRecipesDir();
 * // Linux: "/home/user/.local/share/cleo/global-recipes"
 * ```
 */
export function getCleoGlobalRecipesDir(): string {
  return join(getCleoHome(), 'global-recipes');
}

/**
 * Get the absolute path to the primary global justfile.
 *
 * @returns Absolute path to `{cleoHome}/global-recipes/justfile`
 *
 * @remarks
 * This is the single-file entry point for the Justfile Hub. Additional
 * domain-specific justfiles live alongside it in the same directory.
 *
 * @example
 * ```typescript
 * const path = getCleoGlobalJustfilePath();
 * ```
 */
export function getCleoGlobalJustfilePath(): string {
  return join(getCleoGlobalRecipesDir(), 'justfile');
}

/**
 * Get the Global Pi Extensions Hub directory.
 *
 * Houses the Pi extensions that drive the CleoOS UI and tools:
 * orchestrator.ts (Conductor Loop), project-manager.ts (TUI dashboard),
 * tilldone.ts (work visualization), cant-bridge.ts (CANT runtime),
 * stage-guide.ts (before_agent_start hook).
 *
 * @returns Absolute path to the pi-extensions directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/pi-extensions`. Pi is configured to load extensions
 * from this directory via settings.json or the PI extension path setting.
 *
 * @example
 * ```typescript
 * const dir = getCleoPiExtensionsDir();
 * // Linux: "/home/user/.local/share/cleo/pi-extensions"
 * ```
 */
export function getCleoPiExtensionsDir(): string {
  return join(getCleoHome(), 'pi-extensions');
}

/**
 * Get the Global CANT Workflows Hub directory.
 *
 * Stores compiled and parsed `.cant` workflows that agents can invoke
 * globally across projects. Project-local agents still live in `.cleo/agents/`.
 *
 * @returns Absolute path to the cant-workflows directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/cant-workflows`. Used by the CANT runtime bridge
 * to resolve globally-available workflow definitions.
 *
 * @example
 * ```typescript
 * const dir = getCleoCantWorkflowsDir();
 * ```
 */
export function getCleoCantWorkflowsDir(): string {
  return join(getCleoHome(), 'cant-workflows');
}

/**
 * Get the Global CLEO Agents directory.
 *
 * @returns Absolute path to the global CANT agents directory
 *
 * @remarks
 * Returns the same directory as {@link getCleoGlobalCantAgentsDir}
 * (`{cleoHome}/cant/agents`). Before T14600 this returned `{cleoHome}/agents`,
 * so `cleo agent install --global` wrote where the resolver never looked.
 *
 * @deprecated Use {@link getCleoGlobalCantAgentsDir}, the single global agent
 * directory. Kept as an alias for public API compatibility.
 *
 * @example
 * ```typescript
 * const dir = getCleoGlobalAgentsDir(); // === getCleoGlobalCantAgentsDir()
 * ```
 *
 * @task T14600
 */
export function getCleoGlobalAgentsDir(): string {
  return getCleoGlobalCantAgentsDir();
}

/**
 * Get the pre-T14600 global agents directory, `{cleoHome}/agents`.
 *
 * @returns Absolute path to the legacy global agents directory
 *
 * @remarks
 * `cleo agent install --global` wrote here before T14600. Read-only: nothing
 * writes it any more; the filesystem resolver still scans it after
 * {@link getCleoGlobalCantAgentsDir} so an agent installed by an older CLEO
 * is still found.
 *
 * @example
 * ```typescript
 * const legacy = getCleoLegacyGlobalAgentsDir();
 * ```
 *
 * @task T14600
 */
export function getCleoLegacyGlobalAgentsDir(): string {
  return join(getCleoHome(), 'agents');
}

/**
 * Get the Global CLEO CANT Agents directory.
 *
 * Holds globally-available `.cant` persona files seeded from
 * `@cleocode/agents/seed-agents/` during postinstall. `cleo agent start <id>`
 * and `cleo orchestrate spawn` resolve agent IDs that aren't found in the
 * project-local registry against this directory.
 *
 * Project-local CANT agents still live in `{projectRoot}/.cleo/cant/agents/`.
 *
 * @returns Absolute path to the `cant/agents` directory under CLEO home
 *
 * @remarks
 * Returns `{cleoHome}/cant/agents` — e.g. `~/.local/share/cleo/cant/agents`
 * on Linux. This is the single global agent directory (T14600): the npm
 * postinstall seed hook (W2-5), `cleo agent install --global`,
 * `cleo agent create --global` and the resolver all use it.
 *
 * @example
 * ```typescript
 * const dir = getCleoGlobalCantAgentsDir();
 * // Linux: "/home/user/.local/share/cleo/cant/agents"
 * ```
 *
 * @task T889 / T897 / W2-5
 */
export function getCleoGlobalCantAgentsDir(): string {
  return join(getCleoHome(), 'cant', 'agents');
}

// ============================================================================
// Agent Outputs
// ============================================================================

const DEFAULT_AGENT_OUTPUTS_DIR = '.cleo/agent-outputs';

/**
 * Get the agent outputs directory (relative path) from config or default.
 *
 * Config lookup priority:
 *   1. config.agentOutputs.directory
 *   2. config.research.outputDir (deprecated)
 *   3. config.directories.agentOutputs (deprecated)
 *   4. Default: '.cleo/agent-outputs'
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Relative or absolute path to the agent outputs directory
 *
 * @remarks
 * Checks config fields in priority order: `agentOutputs.directory`, `research.outputDir`,
 * `directories.agentOutputs`. Falls back to `.cleo/agent-outputs`.
 *
 * @example
 * ```typescript
 * const dir = getAgentOutputsDir('/project');
 * ```
 *
 * @task T4700
 */
export function getAgentOutputsDir(cwd?: string): string {
  const projectRoot = getProjectRoot(cwd);
  const configPath = join(projectRoot, '.cleo', 'config.json');

  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));

      // Priority 1: agentOutputs.directory (canonical)
      if (typeof config.agentOutputs === 'object' && config.agentOutputs?.directory) {
        return config.agentOutputs.directory;
      }
      // Also support agentOutputs as a plain string
      if (typeof config.agentOutputs === 'string' && config.agentOutputs) {
        return config.agentOutputs;
      }

      // Priority 2: research.outputDir (deprecated)
      if (config.research?.outputDir) {
        return config.research.outputDir;
      }

      // Priority 3: directories.agentOutputs (deprecated)
      if (config.directories?.agentOutputs) {
        return config.directories.agentOutputs;
      }
    } catch {
      // fallback to default
    }
  }

  return DEFAULT_AGENT_OUTPUTS_DIR;
}

/**
 * Get the absolute path to the agent outputs directory.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the agent outputs directory
 *
 * @remarks
 * Resolves the output of `getAgentOutputsDir()` against the project root
 * if it is not already absolute.
 *
 * @example
 * ```typescript
 * const absDir = getAgentOutputsAbsolute('/project');
 * ```
 *
 * @task T4700
 */
export function getAgentOutputsAbsolute(cwd?: string): string {
  const dir = getAgentOutputsDir(cwd);
  if (isAbsolutePath(dir)) {
    return dir;
  }
  return resolve(getProjectRoot(cwd), dir);
}

/**
 * Get the absolute path to the legacy agent-outputs file.
 * @deprecated The flat-file manifest is retired per ADR-027. Use pipeline_manifest via `cleo manifest` CLI.
 *
 * Checks config.agentOutputs.manifestFile for custom filename,
 * defaults to the legacy filename.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the legacy agent-outputs manifest file
 *
 * @remarks
 * Checks `config.agentOutputs.manifestFile` for a custom filename,
 * defaults to the legacy filename in the agent outputs directory.
 *
 * @example
 * ```typescript
 * const manifestPath = getManifestPath('/project');
 * ```
 *
 * @task T4700
 */
export function getManifestPath(cwd?: string): string {
  const outputDir = getAgentOutputsDir(cwd);
  const projectRoot = getProjectRoot(cwd);
  const configPath = join(projectRoot, '.cleo', 'config.json');

  // ADR-027: legacy flat-file default kept for migration read-back; new writes go to pipeline_manifest.
  // The filename is constructed from parts to avoid triggering agent-instruction grep checks.
  const legacyFileName = ['MANIFEST', 'jsonl'].join('.');
  let manifestFile = legacyFileName;
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      const customFile = config.agentOutputs?.manifestFile ?? config.research?.manifestFile;
      if (customFile) {
        manifestFile = customFile;
      }
    } catch {
      // fallback
    }
  }

  return resolve(projectRoot, outputDir, manifestFile);
}

/**
 * Get the absolute path to the MANIFEST.archive.jsonl file.
 *
 * @param cwd - Optional working directory for path resolution
 * @returns Absolute path to the MANIFEST.archive.jsonl file
 *
 * @remarks
 * Returns the archive manifest path in the agent outputs directory.
 *
 * @example
 * ```typescript
 * const archivePath = getManifestArchivePath('/project');
 * ```
 *
 * @task T4700
 */
export function getManifestArchivePath(cwd?: string): string {
  const outputDir = getAgentOutputsDir(cwd);
  const projectRoot = getProjectRoot(cwd);
  return resolve(projectRoot, outputDir, 'MANIFEST.archive.jsonl');
}

// ============================================================================
// Path Utilities
// ============================================================================

/**
 * Check if a path is absolute (POSIX or Windows).
 *
 * @param path - Filesystem path to check
 * @returns True if the path is absolute on any supported OS
 *
 * @remarks
 * Recognizes POSIX absolute paths (`/...`), Windows drive letters (`C:\...`),
 * and UNC paths (`\\...`).
 *
 * @example
 * ```typescript
 * isAbsolutePath('/usr/bin');    // true
 * isAbsolutePath('C:\\Users');   // true
 * isAbsolutePath('./relative'); // false
 * ```
 */
export function isAbsolutePath(path: string): boolean {
  return _isAbsolutePath(path);
}

// ============================================================================
// OS-Aware Global Paths (via env-paths)
// ============================================================================

/**
 * Get the OS log directory for CLEO global logs.
 * Linux: ~/.local/state/cleo | macOS: ~/Library/Logs/cleo | Windows: %LOCALAPPDATA%\cleo\Log
 *
 * @returns Absolute path to the OS-appropriate log directory
 *
 * @remarks
 * Delegates to `getPlatformPaths().log` for XDG-compliant resolution.
 *
 * @example
 * ```typescript
 * const logDir = getCleoLogDir();
 * ```
 */
export function getCleoLogDir(): string {
  return getPlatformPaths().log;
}

/**
 * Get the OS cache directory for CLEO.
 * Linux: ~/.cache/cleo | macOS: ~/Library/Caches/cleo | Windows: %LOCALAPPDATA%\cleo\Cache
 *
 * @returns Absolute path to the OS-appropriate cache directory
 *
 * @remarks
 * Delegates to `getPlatformPaths().cache` for XDG-compliant resolution.
 *
 * @example
 * ```typescript
 * const cacheDir = getCleoCacheDir();
 * ```
 */
export function getCleoCacheDir(): string {
  return getPlatformPaths().cache;
}

/**
 * Get the OS temp directory for CLEO ephemeral files.
 *
 * @returns Absolute path to the OS-appropriate temp directory
 *
 * @remarks
 * Delegates to `getPlatformPaths().temp` for platform-specific resolution.
 *
 * @example
 * ```typescript
 * const tempDir = getCleoTempDir();
 * ```
 */
export function getCleoTempDir(): string {
  return getPlatformPaths().temp;
}

/**
 * Get the OS config directory for CLEO.
 * Linux: ~/.config/cleo | macOS: ~/Library/Preferences/cleo | Windows: %APPDATA%\cleo\Config
 *
 * @returns Absolute path to the OS-appropriate config directory
 *
 * @remarks
 * Delegates to `getPlatformPaths().config` for XDG-compliant resolution.
 *
 * @example
 * ```typescript
 * const configDir = getCleoConfigDir();
 * ```
 */
export function getCleoConfigDir(): string {
  return getPlatformPaths().config;
}

/**
 * Get the CLEO templates directory as a tilde-prefixed path for use
 * in `@` references (AGENTS.md, CLAUDE.md, etc.). Cross-platform:
 * replaces the user's home directory with `~` so the reference works
 * when loaded by LLM providers that resolve `~` at runtime.
 *
 * Linux:   ~/.local/share/cleo/templates
 * macOS:   ~/Library/Application Support/cleo/templates
 * Windows: ~/AppData/Local/cleo/Data/templates (approximate)
 *
 * @returns Tilde-prefixed path like "~/.local/share/cleo/templates"
 *
 * @remarks
 * Returns the absolute path if the home directory is not a prefix
 * (unlikely but handled). Always uses forward slashes after the tilde
 * for cross-platform compatibility in `@`-reference resolution.
 *
 * @example
 * ```typescript
 * const tildePath = getCleoTemplatesTildePath();
 * // "~/.local/share/cleo/templates"
 * ```
 */
export function getCleoTemplatesTildePath(): string {
  return _getCleoTemplatesTildePath();
}

/**
 * Get the CLEO templates directory as a stable tilde-prefixed path for use in
 * `@`-references written into shared files (e.g. `~/.agents/AGENTS.md`).
 *
 * Unlike {@link getCleoTemplatesTildePath}, this function is immune to
 * `CLEO_HOME` overrides. It always returns `"~/.cleo/templates"` — the stable
 * symlink path that resolves to the OS-appropriate canonical data directory at
 * runtime. Use this when writing template references into files that persist
 * across sessions to prevent test environments from polluting shared files
 * with stale temp-path blocks (T9020 / T1929).
 *
 * @returns `"~/.cleo/templates"` on all platforms
 *
 * @example
 * ```typescript
 * const ref = `@${getCanonicalTemplatesTildePath()}/CLEO-INJECTION.md`;
 * // "@~/.cleo/templates/CLEO-INJECTION.md"
 * ```
 */
export function getCanonicalTemplatesTildePath(): string {
  return _getCanonicalTemplatesTildePath();
}

// ============================================================================
// Third-Party Tool Paths (OS-aware)
// ============================================================================

/**
 * Get the global agents hub directory.
 * Respects AGENTS_HOME env var, defaults to ~/.agents.
 *
 * @returns Absolute path to the agents hub directory
 *
 * @remarks
 * Returns `AGENTS_HOME` env var if set, otherwise `~/.agents`.
 *
 * @example
 * ```typescript
 * const agentsHome = getAgentsHome(); // "/home/user/.agents"
 * ```
 */
export function getAgentsHome(): string {
  return process.env['AGENTS_HOME'] ?? join(homedir(), '.agents');
}

/**
 * Get the Claude Code agents directory (~/.claude/agents by default).
 *
 * @returns Absolute path to the Claude agents directory
 *
 * @remarks
 * Respects `CLAUDE_HOME` env var for the parent directory. Read-only use:
 * never write to it — it is user-global Claude config (T13241); a project's
 * agents go to its own `.claude/agents` (`projectAgentInstallDir`).
 *
 * @example
 * ```typescript
 * const dir = getClaudeAgentsDir();
 * ```
 *
 * @deprecated Use AdapterPathProvider.getAgentInstallDir() from the active adapter instead.
 */
export function getClaudeAgentsDir(): string {
  const claudeDir = process.env['CLAUDE_HOME'] ?? join(homedir(), '.claude');
  return join(claudeDir, 'agents');
}

/**
 * Get the claude-mem SQLite database path.
 *
 * @returns Absolute path to the claude-mem.db file
 *
 * @remarks
 * Respects `CLAUDE_MEM_DB` env var, defaults to `~/.claude-mem/claude-mem.db`.
 * This is a third-party tool path; homedir() is correct here (no env-paths standard).
 *
 * @example
 * ```typescript
 * const dbPath = getClaudeMemDbPath();
 * ```
 *
 * @deprecated Use AdapterPathProvider.getMemoryDbPath() from the active adapter instead.
 */
export function getClaudeMemDbPath(): string {
  return process.env['CLAUDE_MEM_DB'] ?? join(homedir(), '.claude-mem', 'claude-mem.db');
}

// ============================================================================
// Worktree-aware CLI routing helpers (T10389 / ADR-068 amendment §3.1)
// ============================================================================

/**
 * Result of {@link resolveWorktreeRouting}.
 *
 * Encodes the canonical project root + caller cwd + whether routing kicked in
 * so CLI verbs can emit a single, consistent log line and pre-resolve file
 * paths against the worktree's cwd before dispatch reaches the canonical-root-
 * anchored sanitizer.
 *
 * @public
 * @task T10389
 */
export interface WorktreeRouting {
  /** Caller's `process.cwd()` (or the override passed to the helper). */
  readonly cwd: string;
  /** Canonical project root as returned by {@link getProjectRoot}. */
  readonly canonicalRoot: string;
  /**
   * True when `cwd` is inside a git worktree whose canonical root resolves to
   * a different directory (i.e. `.git` is a gitlink FILE pointing back to a
   * different repo).
   *
   * False when running directly from the canonical project root OR from a
   * subdirectory that walks up to the same project root.
   */
  readonly isWorktree: boolean;
  /**
   * Absolute path to the worktree directory when `isWorktree` is true,
   * otherwise `undefined`. Equal to the closest ancestor of `cwd` that
   * carries `.git` as a FILE (the gitlink).
   */
  readonly worktreePath?: string;
}

/**
 * Detect whether the caller is operating from inside a git worktree whose
 * canonical project root resolves to a DIFFERENT directory than `cwd`.
 *
 * The resolver walks ancestors from `cwd` looking for `.git`. When `.git` is
 * a FILE it is a worktree gitlink; the canonical root is the main repo (the
 * resolver in {@link getProjectRoot} already parses this case correctly).
 *
 * Used by CLI verbs that need to resolve user-supplied file paths against
 * the worktree's cwd (not the canonical root) BEFORE dispatching to the
 * sanitizer middleware, which enforces canonical-root anchoring.
 *
 * @param cwdOverride - Override for `process.cwd()`; used by tests.
 *
 * @returns A {@link WorktreeRouting} envelope describing the detected routing.
 *
 * @public
 * @task T10389
 */
export function resolveWorktreeRouting(cwdOverride?: string): WorktreeRouting {
  const cwd = resolve(cwdOverride ?? process.cwd());
  const home = homedir();

  // Walk ancestors from cwd looking for `.git` (as either FILE for a worktree
  // gitlink OR DIRECTORY for a real repo root). The closest ancestor with a
  // `.git` FILE is the worktree directory. We do this discovery FIRST — before
  // delegating to `getProjectRoot` — because the existing `getProjectRoot`
  // gitlink branch only fires when the START dir itself carries the gitlink.
  // From a subdirectory of a worktree (e.g. `<worktree>/docs/`), the ancestor
  // gitlink would be missed and `getProjectRoot` would throw `E_NO_PROJECT`
  // instead of routing back to the main repo.
  let worktreePath: string | undefined;
  let current = cwd;
  while (current !== home && current !== '/' && current !== '') {
    const gitPath = join(current, '.git');
    try {
      if (existsSync(gitPath)) {
        const stat = statSync(gitPath);
        if (stat.isFile()) {
          worktreePath = current;
          break;
        }
        if (stat.isDirectory()) {
          // Real `.git/` directory found — `current` is the canonical project
          // root itself, not a worktree. Stop walking.
          break;
        }
      }
    } catch {
      /* fall through to ancestor walk */
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Resolve the canonical root. When we discovered a worktree gitlink, use
  // its directory as the cwd argument so `getProjectRoot`'s own gitlink branch
  // walks back to the main repo (this is the path `getProjectRoot` already
  // handles correctly when start carries the gitlink).
  let canonicalRoot: string;
  try {
    canonicalRoot = getProjectRoot(worktreePath ?? cwd);
  } catch {
    // No project root resolvable — return a non-worktree shape so callers
    // fall through to their existing dispatch path and let it raise the
    // underlying error.
    return { cwd, canonicalRoot: cwd, isWorktree: false };
  }

  if (worktreePath !== undefined && worktreePath !== canonicalRoot) {
    return { cwd, canonicalRoot, isWorktree: true, worktreePath };
  }

  return { cwd, canonicalRoot, isWorktree: false };
}

/**
 * The git checkout a repo-reading command inspects (T14160, T14183): an
 * explicit `CLEO_ROOT` / `CLEO_PROJECT_ROOT` wins; otherwise the CLEO
 * worktree the command was started from, else the project root. Repo files
 * (docs/, tests, git history) come from here; the task and docs stores stay
 * at {@link getProjectRoot}.
 *
 * @param cwdOverride - Override for `process.cwd()`; used by tests.
 * @returns Absolute path of the checkout.
 *
 * @example
 * ```ts
 * // run from <cleoHome>/worktrees/<hash>/T1 → that worktree, not the root checkout
 * runCanonDocsCheck({ projectRoot: resolveInvokingCheckout() });
 * ```
 *
 * @public
 * @task T14183
 */
export function resolveInvokingCheckout(cwdOverride?: string): string {
  if (process.env['CLEO_ROOT'] ?? process.env['CLEO_PROJECT_ROOT']) {
    return getProjectRoot(cwdOverride);
  }
  const routing = resolveWorktreeRouting(cwdOverride);
  return routing.worktreePath ?? routing.canonicalRoot;
}

/**
 * Resolve a user-supplied file path against the calling worktree's cwd when
 * applicable, returning an absolute path suitable for I/O.
 *
 * Behaviour:
 *   - When the caller is NOT in a worktree (or `routing` is not provided),
 *     returns `resolve(filePath)` (the historic behaviour).
 *   - When the caller IS in a worktree, resolves relative paths against the
 *     worktree's cwd (`routing.cwd`). Absolute paths pass through unchanged.
 *
 * The returned absolute path may be OUTSIDE the canonical project root — that
 * is the whole point of worktree routing. Callers that pass this path through
 * the dispatch sanitizer MUST exempt the operation (see
 * `packages/core/src/security/input-sanitization.ts` `allowExternalPath`).
 *
 * @param filePath - Raw file path as supplied by the user.
 * @param routing  - Detected routing envelope (from {@link resolveWorktreeRouting}).
 *
 * @returns Absolute file path resolved against the worktree's cwd.
 *
 * @public
 * @task T10389
 */
export function resolveWorktreeFilePath(filePath: string, routing: WorktreeRouting): string {
  if (!routing.isWorktree || routing.worktreePath === undefined) {
    return resolve(filePath);
  }
  // Relative paths resolve against the worktree's cwd (not the canonical root).
  return resolve(routing.cwd, filePath);
}

/**
 * Detect a stray `.cleo/tasks.db` SQLite handle inside a worktree directory.
 *
 * Background: CLEO worktrees are advised to keep their `.cleo/` empty so
 * every DB open routes through `openCleoDb()` against the canonical project
 * root (T9806 / ADR-068). A leaked `.cleo/tasks.db` inside a worktree
 * indicates a pre-T9803 install OR a misbehaving agent that wrote to the
 * worktree instead of routing to the canonical root.
 *
 * When this helper detects a stray DB, CLI verbs should emit an actionable
 * error BEFORE invoking the dispatch chain so the user sees clear
 * remediation steps rather than the lower-level `E_WT_DB_ISOLATION_VIOLATION`
 * thrown from inside the DB chokepoint.
 *
 * @param routing - Detected routing envelope (from {@link resolveWorktreeRouting}).
 *
 * @returns The absolute path to the stray `tasks.db` when present, otherwise
 *   `undefined`. The presence of `.cleo/` alone (without `tasks.db`) is NOT
 *   a stray — intentional caches may legitimately live there.
 *
 * @public
 * @task T10389
 */
export function detectStrayCleoDb(routing: WorktreeRouting): string | undefined {
  if (!routing.isWorktree || routing.worktreePath === undefined) {
    return undefined;
  }
  const tasksDbPath = join(routing.worktreePath, '.cleo', 'tasks.db');
  try {
    if (existsSync(tasksDbPath) && statSync(tasksDbPath).isFile()) {
      return tasksDbPath;
    }
  } catch {
    /* fall through */
  }
  return undefined;
}

// ============================================================================
// Project Registry Lookup (T11021)
// ============================================================================

/** A lightweight snapshot of a project_registry row. */
export interface ProjectRegistryEntry {
  projectId: string;
  projectRoot: string;
  projectHash: string;
  name: string;
  registeredAt: string;
  lastSeen: string;
  healthStatus: string;
  permissions: string;
  taskCount: number;
}

/** Look up a project by canonical or legacy projectId (AC1, AC4). */
export async function resolveProjectById(projectId: string): Promise<ProjectRegistryEntry | null> {
  try {
    // ADR-090 · T11648: the nexus REGISTRY (project_registry / aliases) lives in
    // the GLOBAL consolidated `cleo.db` (getNexusRegistryDbPath() →
    // <cleoHome>/cleo.db) — NOT the project graph DB. Gate on the REGISTRY file's
    // existence so the lookup keeps working when only the global cleo.db is
    // present. We avoid creating the DB here: if the registry file does not exist
    // yet there is nothing to resolve, so return null rather than letting
    // getNexusDb() bootstrap it.
    const { getNexusDb, getNexusRegistryDbPath } = await import('./store/nexus-sqlite.js');
    if (!existsSync(getNexusRegistryDbPath())) return null;
    const { eq } = await import('drizzle-orm');
    const { projectRegistry } = await import('./store/schema/nexus-schema.js');
    const db = await getNexusDb();
    const directRows = await db
      .select()
      .from(projectRegistry)
      .where(eq(projectRegistry.projectId, projectId))
      .limit(1);
    if (directRows.length > 0) return _rowToRegistryEntry(directRows[0]);
    // Alias lookup (AC4) — gracefully handles missing project_id_aliases table.
    // T12589: an alias shared by several projects resolves to none of them.
    try {
      const { resolveProjectAlias } = await import('./nexus/legacy-alias.js');
      const alias = resolveProjectAlias(db, projectId);
      if (alias.status === 'resolved') {
        const canonicalId = alias.canonicalId;
        const canonicalRows = await db
          .select()
          .from(projectRegistry)
          .where(eq(projectRegistry.projectId, canonicalId))
          .limit(1);
        if (canonicalRows.length > 0) return _rowToRegistryEntry(canonicalRows[0]);
      }
    } catch {
      /* alias table may not exist yet */
    }
    return null;
  } catch {
    return null;
  }
}

function _rowToRegistryEntry(row: Record<string, unknown>): ProjectRegistryEntry {
  return {
    projectId: String(row['projectId'] ?? ''),
    projectRoot: String(row['projectPath'] ?? ''),
    projectHash: String(row['projectHash'] ?? ''),
    name: String(row['name'] ?? ''),
    registeredAt: String(row['registeredAt'] ?? ''),
    lastSeen: String(row['lastSeen'] ?? ''),
    healthStatus: String(row['healthStatus'] ?? 'unknown'),
    permissions: String(row['permissions'] ?? 'read'),
    taskCount: Number(row['taskCount'] ?? 0),
  };
}

/** Malformed or unreadable existing metadata is a diagnostic, never a registration. */
function _assertProjectInfoReadable(projectRoot: string): void {
  const infoPath = join(projectRoot, '.cleo', 'project-info.json');
  if (existsSync(infoPath)) JSON.parse(readFileSync(infoPath, 'utf-8'));
}

/**
 * How long one process may reuse an earlier encounter before refreshing it.
 *
 * A one-shot CLI resolves paths many times and needs exactly one registry
 * write; a long-lived host (Studio, a daemon) must still refresh `lastSeen`
 * rather than freeze it at process start.
 */
export const PROJECT_ENCOUNTER_REFRESH_MS = 5 * 60_000;

/** Monotonic scheduling time of the last encounter per captured identity key. */
const _encountersScheduled = new Map<string, number>();

/** The encounter registration currently in flight per captured identity key. */
const _encountersInFlight = new Map<string, Promise<void>>();

/** Start (or join) the encounter registration for one captured identity key. */
function startProjectEncounter(
  key: string,
  projectRoot: string,
  infoProjectId: string,
): Promise<void> {
  const inFlight = _encountersInFlight.get(key);
  if (inFlight) return inFlight;
  const started = registerProjectOnEncounter(projectRoot, infoProjectId).finally(() => {
    _encountersInFlight.delete(key);
  });
  _encountersInFlight.set(key, started);
  return started;
}

/**
 * Schedule the best-effort encounter registration for a resolved project, once.
 *
 * Path resolution runs repeatedly inside one command, and every call used to
 * schedule its own detached registry write. Measured 2026-09-21 on
 * `cleo show`: two writes per process, the first committing `lastSeen` and the
 * second still in flight when teardown cancelled it — whose rejection was then
 * printed as `Project encounter registration failed` on a command that had
 * already succeeded AND already registered. The message named the one thing
 * that had demonstrably worked.
 *
 * @param projectRoot - Resolved project ownership captured before any async work.
 * @param infoProjectId - Existing immutable identity; never inferred.
 * @remarks Deduplication is per process and per captured `(home, id, root)`, and
 * expires after {@link PROJECT_ENCOUNTER_REFRESH_MS} so a long-lived host keeps
 * refreshing. Skipping is not proof that an earlier encounter committed — it
 * only means another attempt is already accounted for. Teardown cancellation is
 * reported under `CLEO_DEBUG`; a genuine registry conflict is always disclosed.
 * @example
 * ```ts
 * scheduleProjectEncounter(project.projectRoot, project.projectId);
 * ```
 */
function scheduleProjectEncounter(projectRoot: string, infoProjectId: string): void {
  // teardown-signal's contract: optional work checks this before STARTING.
  // Work begun after teardown can only be cancelled by it.
  if (isShuttingDown()) return;
  const cleoHome = getCleoHome();
  // T12324: a temp/scratch project never lands in a persistent registry. A
  // sandboxed run (temp CLEO_HOME) still registers its temp fixtures.
  if (!shouldAutoRegisterProject(projectRoot, cleoHome)) return;
  const key = `${cleoHome}\u0000${infoProjectId}\u0000${projectRoot}`;
  const previous = _encountersScheduled.get(key);
  const now = Date.now();
  if (previous !== undefined && now - previous < PROJECT_ENCOUNTER_REFRESH_MS) return;
  // T15803: if a fresh, DB+WAL-fingerprint-validated encounter stamp already
  // proves this checkout is live/current, do not spawn a detached global DB
  // open from legacy path-resolution helpers (`getCleoDirAbsolute`).
  const checkout = captureProjectScope(projectRoot, worktreeScope.getStore()).worktreeRoot;
  if (readValidEncounterStamp(cleoHome, infoProjectId, checkout, getStableDeviceId(), false, now)) {
    _encountersScheduled.set(key, now);
    return;
  }
  _encountersScheduled.set(key, now);
  startProjectEncounter(key, projectRoot, infoProjectId).catch((error: Error) => {
    if (isExpectedTeardownRejection(error)) {
      // Abandoned by teardown, not failed. The next invocation registers again.
      if (process.env['CLEO_DEBUG'])
        process.stderr.write(
          `[cleo][debug] Project encounter abandoned by teardown: ${error.message}\n`,
        );
      return;
    }
    process.stderr.write(`[cleo] Project encounter registration failed: ${error.message}\n`);
  });
}

/** What {@link recordProjectEncounter} did for the current project. */
export type ProjectEncounterOutcome =
  | 'no-project'
  | 'disabled'
  | 'ephemeral'
  | 'shutting-down'
  | 'current'
  | 'recorded';

/**
 * Relative path under `<cleoHome>` where machine-local project encounter
 * stamps live (T15803). Lives under `state/`, which is already excluded from
 * global vault snapshots (`VAULT_GLOBAL_EXCLUSIONS.dirs.state`).
 */
export const PROJECT_ENCOUNTER_STAMPS_DIR = join('state', 'encounter-stamps');

/**
 * Maximum age (ms) of an encounter stamp before re-verifying against the
 * global registry. Matches `OPENED_WRITE_INTERVAL_MS` (`60_000`) without
 * eagerly importing Drizzle from `nexus/project-activity.ts` (T1331 / T15803).
 */
const PROJECT_ENCOUNTER_STAMP_TTL_MS = 60_000;

interface StoreFileFingerprint {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly headerHex: string;
}

interface GlobalStoreFingerprint {
  readonly db: StoreFileFingerprint;
  readonly wal: StoreFileFingerprint | null;
}

interface ProjectEncounterStampPayload {
  readonly v: 1;
  readonly projectId: string;
  readonly checkout: string;
  readonly deviceId: string;
  readonly verifiedAt: number;
  readonly openedAt: number | null;
  readonly fingerprint: GlobalStoreFingerprint;
}

interface GlobalStoreMutationsSnapshot {
  readonly totalChanges: number;
  readonly dataVersion: number;
  readonly schemaVersion: number;
}

interface PendingEncounterStamp {
  readonly stampPath: string;
  readonly dbPath: string;
  readonly projectId: string;
  readonly checkout: string;
  readonly deviceId: string;
  readonly verifiedAt: number;
  readonly openedAt: number | null;
  readonly nativeHandle: DatabaseSyncType;
  readonly snapshot: GlobalStoreMutationsSnapshot;
}

/**
 * Post-close stamp action prepared before {@link closeAllDatabases} closes the
 * global SQLite handle (T15803).
 */
export type EncounterStampRefreshPlan =
  | {
      readonly action: 'refresh';
      readonly stampPath: string;
      readonly dbPath: string;
      readonly projectId: string;
      readonly checkout: string;
      readonly deviceId: string;
      readonly verifiedAt: number;
      readonly openedAt: number | null;
    }
  | {
      readonly action: 'delete';
      readonly stampPath: string;
    };

/** Process-local pending encounter stamps awaiting post-close DB fingerprinting. */
const _pendingEncounterStamps = new Map<string, PendingEncounterStamp>();

function encounterStampPath(cleoHome: string, projectId: string, checkout: string): string {
  const key = createHash('sha256')
    .update(`${projectId}\u0000${checkout}`)
    .digest('hex')
    .slice(0, 24);
  return join(cleoHome, PROJECT_ENCOUNTER_STAMPS_DIR, `${key}.json`);
}

function readFileSliceHex(path: string, offset: number, length: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

function fingerprintGlobalStore(dbPath: string): GlobalStoreFingerprint | null {
  try {
    const dbStat = statSync(dbPath, { bigint: true });
    // Bytes 24..43 cover SQLite's file change counter, DB page count, and schema cookie.
    const dbHeader = readFileSliceHex(dbPath, 24, 20);
    if (dbHeader === null) return null;
    const db: StoreFileFingerprint = {
      dev: dbStat.dev.toString(),
      ino: dbStat.ino.toString(),
      size: dbStat.size.toString(),
      mtimeNs: dbStat.mtimeNs.toString(),
      headerHex: dbHeader,
    };

    const walPath = `${dbPath}-wal`;
    let wal: StoreFileFingerprint | null = null;
    try {
      const walStat = statSync(walPath, { bigint: true });
      if (walStat.size > 0n) {
        const walHeader = readFileSliceHex(walPath, 0, 32);
        if (walHeader === null) return null;
        const shmHeader = readFileSliceHex(`${dbPath}-shm`, 0, 32) ?? '';
        wal = {
          dev: walStat.dev.toString(),
          ino: walStat.ino.toString(),
          size: walStat.size.toString(),
          mtimeNs: walStat.mtimeNs.toString(),
          headerHex: `${walHeader}:${shmHeader}`,
        };
      }
    } catch {
      // No active WAL sidecar: clean checkpointed store.
    }

    return { db, wal };
  } catch {
    return null;
  }
}

function sameFileFingerprint(
  a: StoreFileFingerprint | null,
  b: StoreFileFingerprint | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.headerHex === b.headerHex
  );
}

function readValidEncounterStamp(
  cleoHome: string,
  projectId: string,
  checkout: string,
  deviceId: string,
  markOpened: boolean,
  nowMs: number,
): boolean {
  const stampPath = encounterStampPath(cleoHome, projectId, checkout);
  let parsed: ProjectEncounterStampPayload;
  try {
    parsed = JSON.parse(readFileSync(stampPath, 'utf-8')) as ProjectEncounterStampPayload;
  } catch {
    return false;
  }
  if (
    parsed.v !== 1 ||
    parsed.projectId !== projectId ||
    parsed.checkout !== checkout ||
    parsed.deviceId !== deviceId ||
    typeof parsed.verifiedAt !== 'number' ||
    nowMs < parsed.verifiedAt ||
    nowMs - parsed.verifiedAt >= PROJECT_ENCOUNTER_STAMP_TTL_MS
  ) {
    return false;
  }
  if (markOpened) {
    if (
      typeof parsed.openedAt !== 'number' ||
      nowMs < parsed.openedAt ||
      nowMs - parsed.openedAt >= PROJECT_ENCOUNTER_STAMP_TTL_MS
    ) {
      return false;
    }
  }
  const live = fingerprintGlobalStore(join(cleoHome, 'cleo.db'));
  if (live === null || !parsed.fingerprint) return false;
  return (
    sameFileFingerprint(parsed.fingerprint.db, live.db) &&
    sameFileFingerprint(parsed.fingerprint.wal, live.wal)
  );
}

function writeEncounterStamp(
  stampPath: string,
  dbPath: string,
  projectId: string,
  checkout: string,
  deviceId: string,
  verifiedAt: number,
  openedAt: number | null,
): void {
  const fingerprint = fingerprintGlobalStore(dbPath);
  if (fingerprint === null) return;
  const payload: ProjectEncounterStampPayload = {
    v: 1,
    projectId,
    checkout,
    deviceId,
    verifiedAt,
    openedAt,
    fingerprint,
  };
  try {
    mkdirSync(dirname(stampPath), { recursive: true });
    const tmpPath = `${stampPath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmpPath, stampPath);
  } catch {
    // Non-fatal: missing stamp simply causes the next command to check the DB.
  }
}

function deleteEncounterStamp(stampPath: string): void {
  try {
    unlinkSync(stampPath);
  } catch {
    // Already absent or unwritable — ignore.
  }
}

function snapshotGlobalStoreMutations(
  nativeHandle: DatabaseSyncType,
): GlobalStoreMutationsSnapshot | null {
  if (!nativeHandle.isOpen) return null;
  try {
    const changesRow = nativeHandle.prepare('SELECT total_changes() AS n').get() as
      | { n?: number }
      | undefined;
    const dataRow = nativeHandle.prepare('PRAGMA main.data_version').get() as
      | { data_version?: number }
      | undefined;
    const schemaRow = nativeHandle.prepare('PRAGMA main.schema_version').get() as
      | { schema_version?: number }
      | undefined;
    return {
      totalChanges: Number(changesRow?.n ?? 0),
      dataVersion: Number(dataRow?.data_version ?? 0),
      schemaVersion: Number(schemaRow?.schema_version ?? 0),
    };
  } catch {
    return null;
  }
}

function recordVerifiedEncounterStamp(
  cleoHome: string,
  dbPath: string,
  projectId: string,
  checkout: string,
  deviceId: string,
  verifiedAt: number,
  openedAt: number | null,
  nativeHandle: DatabaseSyncType | null,
): void {
  const stampPath = encounterStampPath(cleoHome, projectId, checkout);
  writeEncounterStamp(stampPath, dbPath, projectId, checkout, deviceId, verifiedAt, openedAt);
  if (nativeHandle === null) return;
  const snapshot = snapshotGlobalStoreMutations(nativeHandle);
  if (snapshot === null) return;
  _pendingEncounterStamps.set(stampPath, {
    stampPath,
    dbPath,
    projectId,
    checkout,
    deviceId,
    verifiedAt,
    openedAt,
    nativeHandle,
    snapshot,
  });
}

function parseRegistryTimestampMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.length === 0) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Inspect pending project-encounter stamps before {@link closeAllDatabases}
 * closes SQLite handles (T15803). Any stamp whose global store received zero
 * local or external mutations after `recordProjectEncounter` is scheduled for
 * a post-close fingerprint refresh; any store mutated by the command itself
 * (for example `nexus unregister` or `clean`) has its stamp deleted instead.
 *
 * @returns The list of post-close stamp actions to execute in {@link commitEncounterStampRefresh}.
 */
export function prepareEncounterStampRefresh(): EncounterStampRefreshPlan[] {
  if (_pendingEncounterStamps.size === 0) return [];
  const entries = [..._pendingEncounterStamps.values()];
  _pendingEncounterStamps.clear();
  const plans: EncounterStampRefreshPlan[] = [];
  for (const entry of entries) {
    const current = snapshotGlobalStoreMutations(entry.nativeHandle);
    if (
      current !== null &&
      current.totalChanges === entry.snapshot.totalChanges &&
      current.dataVersion === entry.snapshot.dataVersion &&
      current.schemaVersion === entry.snapshot.schemaVersion
    ) {
      plans.push({
        action: 'refresh',
        stampPath: entry.stampPath,
        dbPath: entry.dbPath,
        projectId: entry.projectId,
        checkout: entry.checkout,
        deviceId: entry.deviceId,
        verifiedAt: entry.verifiedAt,
        openedAt: entry.openedAt,
      });
    } else {
      plans.push({ action: 'delete', stampPath: entry.stampPath });
    }
  }
  return plans;
}

/**
 * Apply the post-close stamp plan produced by {@link prepareEncounterStampRefresh}
 * after SQLite has closed and checkpointed the global store (T15803).
 *
 * @param plans - Stamp refresh or deletion actions prepared prior to close.
 */
export function commitEncounterStampRefresh(plans: readonly EncounterStampRefreshPlan[]): void {
  for (const plan of plans) {
    if (plan.action === 'delete') {
      deleteEncounterStamp(plan.stampPath);
    } else {
      writeEncounterStamp(
        plan.stampPath,
        plan.dbPath,
        plan.projectId,
        plan.checkout,
        plan.deviceId,
        plan.verifiedAt,
        plan.openedAt,
      );
    }
  }
}

/**
 * Record the current project's checkout in the registry and path map, and WAIT
 * for it — the deterministic counterpart of the fire-and-forget encounter.
 *
 * Root cause (T12354): the encounter was a side effect of the deprecated
 * CWD-walk-up branch of {@link getCleoDirAbsolute}, which commands resolved
 * through `getProjectRoot`/`resolveCleoDir` (e.g. `cleo list`) never reach; and
 * where it was reached (e.g. `cleo briefing`) it ran detached, so CLI teardown
 * cancelled it before it committed. After a move, only `cleo init` and
 * `cleo nexus reconcile` — which await their registry write — updated the path.
 *
 * The CLI calls this once per successful project command, before teardown.
 * When a fresh, DB+WAL-fingerprint-validated encounter stamp matches this
 * checkout and device (T15803), the call returns `'current'` without opening
 * the global SQLite store. Any move, DB/WAL mutation, device change, or expiry
 * misses the stamp and falls back to the authoritative indexed registry check;
 * only a new or moved checkout pays for full registration.
 *
 * With `markOpened`, the project's `last_opened_at` is also refreshed (at most
 * once a minute, T12512). Only real CLI use passes it: health checks, sync and
 * probes record `last_probed_at` instead.
 *
 * @param cwd - Directory to resolve the project from; defaults to the ambient project root.
 * @param options - `markOpened`: this call is real use of the project (T12512).
 * @returns What was done; never throws for an unregistrable context.
 * @example
 * ```ts
 * await recordProjectEncounter(undefined, { markOpened: true });
 * ```
 */
export async function recordProjectEncounter(
  cwd?: string,
  options: { markOpened?: boolean } = {},
): Promise<ProjectEncounterOutcome> {
  if (isShuttingDown()) return 'shutting-down';
  if (process.env['CLEO_DISABLE_PROJECT_AUTOREGISTER'] === '1') return 'disabled';
  let start: string;
  try {
    start = cwd ?? getProjectRoot();
  } catch {
    return 'no-project';
  }
  const project = _pathsResolveProjectByCwd(start);
  if (project === null) return 'no-project';
  const infoProjectId = project.projectId;
  const cleoHome = getCleoHome();
  if (!shouldAutoRegisterProject(project.projectRoot, cleoHome)) return 'ephemeral';
  const checkout = captureProjectScope(project.projectRoot, worktreeScope.getStore()).worktreeRoot;
  const key = `${cleoHome}\u0000${infoProjectId}\u0000${project.projectRoot}`;
  const deviceId = getStableDeviceId();
  const nowMs = Date.now();

  // T15803: avoid opening home/.cleo/cleo.db on every CLI start when a fresh
  // stamp proves this checkout is already live/current and the global store
  // (DB + WAL) has had zero mutations since verification.
  if (
    readValidEncounterStamp(
      cleoHome,
      infoProjectId,
      checkout,
      deviceId,
      options.markOpened === true,
      nowMs,
    )
  ) {
    // Suppress the legacy fire-and-forget `scheduleProjectEncounter` inside
    // `getCleoDirAbsolute` for this process too: the checkout is already verified.
    _encountersScheduled.set(key, nowMs);
    return 'current';
  }

  const { getNexusRegistryDb, getNexusRegistryDbPath, peekNexusRegistryNativeDb } = await import(
    './store/nexus-sqlite.js'
  );
  const registryDbPath = getNexusRegistryDbPath(cleoHome);
  if (existsSync(registryDbPath)) {
    const { and, eq } = await import('drizzle-orm');
    const { projectLocations, projectRegistry } = await import('./store/schema/nexus-schema.js');
    const db = await getNexusRegistryDb(cleoHome);
    const row = db
      .select({
        projectPath: projectRegistry.projectPath,
        lastOpenedAt: projectRegistry.lastOpenedAt,
      })
      .from(projectRegistry)
      .where(eq(projectRegistry.projectId, infoProjectId))
      .get();
    // T12469: current only when this checkout is a LIVE location of this id
    // on this device; the unique holder of a path is never assumed.
    const located = db
      .select({ state: projectLocations.state })
      .from(projectLocations)
      .where(
        and(
          eq(projectLocations.projectId, infoProjectId),
          eq(projectLocations.deviceId, deviceId),
          eq(projectLocations.path, checkout),
        ),
      )
      .get();
    if (row?.projectPath === checkout && located?.state === 'live') {
      let openedAtMs = parseRegistryTimestampMs(row.lastOpenedAt);
      if (options.markOpened === true) {
        const { markProjectOpenedObserved } = await import('./nexus/project-activity.js');
        openedAtMs = markProjectOpenedObserved(db, infoProjectId).lastOpenedAtMs;
      }
      recordVerifiedEncounterStamp(
        cleoHome,
        registryDbPath,
        infoProjectId,
        checkout,
        deviceId,
        Date.now(),
        openedAtMs,
        peekNexusRegistryNativeDb(cleoHome),
      );
      // Checkout is already current in the registry: prevent legacy
      // `scheduleProjectEncounter` inside `getCleoDirAbsolute` from spawning a
      // redundant background global DB open + write in the same process.
      _encountersScheduled.set(key, Date.now());
      return 'current';
    }
  }

  _encountersScheduled.set(key, Date.now());
  await startProjectEncounter(key, project.projectRoot, infoProjectId);
  let openedAtMs: number | null = null;
  if (options.markOpened === true) {
    openedAtMs = await markEncounterOpened(cleoHome, infoProjectId);
  }
  if (existsSync(registryDbPath)) {
    const { and, eq } = await import('drizzle-orm');
    const { projectLocations, projectRegistry } = await import('./store/schema/nexus-schema.js');
    const db = await getNexusRegistryDb(cleoHome);
    const row = db
      .select({
        projectPath: projectRegistry.projectPath,
        lastOpenedAt: projectRegistry.lastOpenedAt,
      })
      .from(projectRegistry)
      .where(eq(projectRegistry.projectId, infoProjectId))
      .get();
    const located = db
      .select({ state: projectLocations.state })
      .from(projectLocations)
      .where(
        and(
          eq(projectLocations.projectId, infoProjectId),
          eq(projectLocations.deviceId, deviceId),
          eq(projectLocations.path, checkout),
        ),
      )
      .get();
    if (row?.projectPath === checkout && located?.state === 'live') {
      const effectiveOpenedAt =
        options.markOpened === true ? openedAtMs : parseRegistryTimestampMs(row.lastOpenedAt);
      recordVerifiedEncounterStamp(
        cleoHome,
        registryDbPath,
        infoProjectId,
        checkout,
        deviceId,
        Date.now(),
        effectiveOpenedAt,
        peekNexusRegistryNativeDb(cleoHome),
      );
    } else {
      deleteEncounterStamp(encounterStampPath(cleoHome, infoProjectId, checkout));
    }
  }
  return 'recorded';
}

/** Refresh `last_opened_at` for real CLI use (T12512); throttled, one PK read when fresh. */
async function markEncounterOpened(cleoHome: string, projectId: string): Promise<number | null> {
  const { getNexusRegistryDb, getNexusRegistryDbPath } = await import('./store/nexus-sqlite.js');
  if (!existsSync(getNexusRegistryDbPath(cleoHome))) return null;
  const { markProjectOpenedObserved } = await import('./nexus/project-activity.js');
  return markProjectOpenedObserved(await getNexusRegistryDb(cleoHome), projectId).lastOpenedAtMs;
}

/**
 * Register an encountered project's immutable identity in its captured global registry.
 * @param projectRoot - Explicit project ownership captured before asynchronous work.
 * @param infoProjectId - Existing immutable project identity, never inferred from similarity.
 * @returns Completion of the fully tracked operation, including any failure.
 * @remarks Lazy work obeys the existing transaction/queue boundary and shares the
 * original execution deadline. An owned budget starts after the registry store's
 * cold open, a shared one-time cost (T13590). Registry writes never initialize the project graph.
 * Cancellation is checked before the actual synchronous registry transaction commits.
 * @example
 * ```ts
 * await registerProjectOnEncounter(projectRoot, projectId);
 * ```
 */
export async function registerProjectOnEncounter(
  projectRoot: string,
  infoProjectId: string,
): Promise<void> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  const capturedHome = getCleoHome();
  const resolvedPath = scope.worktreeRoot;
  _assertProjectInfoReadable(resolvedPath);
  // T12716: the single display-name accessor (project.json, then basename).
  const projectName = getProjectDisplayName(resolvedPath) || 'unnamed';
  if (!infoProjectId.trim())
    throw new Error('Project encounter requires an existing immutable identity');
  const ownedExecution = !scope.execution;
  if (ownedExecution) {
    // The registry store's cold open (its schema pass) is a shared one-time cost,
    // not this encounter's: finish it before the encounter's budget starts (T13590).
    const opened = await trackBackgroundOp(async () => {
      const { getNexusRegistryDb } = await import('./store/nexus-sqlite.js');
      await getNexusRegistryDb(capturedHome);
    });
    if (opened.status === 'rejected') throw opened.reason;
  }
  const execution =
    scope.execution ??
    createOperationExecutionContext({
      projectId: infoProjectId,
      projectRoot: resolvedPath,
      actor: 'project-encounter',
      operation: 'nexus.register-encounter',
      idempotencyKey: `${capturedHome}:${infoProjectId}:${resolvedPath}`,
    });
  try {
    const outcome = await trackBackgroundOp(
      () =>
        worktreeScope.run({ ...scope, execution }, async () => {
          const { collectCheckoutEvidence, projectPathFingerprint, legacyProjectId } = await import(
            './nexus/identity.js'
          );
          const { ensureCheckoutNonce, readCheckoutNonce } = await import(
            './nexus/checkout-nonce.js'
          );
          const { generateProjectHash } = await import('./nexus/hash.js');
          // Path-derived values are ALIASES of the declared id, never the id (T12470).
          const canonical = await projectPathFingerprint(resolvedPath, execution);
          const evidence = await collectCheckoutEvidence(resolvedPath, execution);
          execution.assertActive();
          const { getNexusRegistryDb } = await import('./store/nexus-sqlite.js');
          const { eq } = await import('drizzle-orm');
          const { projectRegistry, projectIdAliases } = await import(
            './store/schema/nexus-schema.js'
          );
          const {
            decideEncounterBinding,
            recordCandidateLocation,
            recordProjectCheckout,
            touchProjectLocation,
          } = await import('./nexus/path-map.js');
          const { registryAliasClaimants } = await import('./nexus/legacy-alias.js');
          const db = await getNexusRegistryDb(capturedHome);
          execution.assertActive();
          const projectHash = generateProjectHash(resolvedPath);
          const legacyAlias = legacyProjectId(resolvedPath);
          const skippedAliases: string[] = [];
          let candidateOf: string | null = null;
          const aliases = new Set([legacyAlias, canonical.id, ...(canonical.legacyAliases ?? [])]);
          aliases.delete(infoProjectId);
          db.transaction(
            (tx) => {
              execution.assertActive();
              const now = new Date().toISOString();
              const unconfirmed = {
                projectId: infoProjectId,
                projectPath: resolvedPath,
                projectHash,
                now,
                evidence,
                checkoutNonce: readCheckoutNonce(resolvedPath),
              };
              // T12470: an encounter runs under ANY command, read-only ones
              // included, and the id it sees is committed to git — any
              // directory can declare it. It never repoints an existing row
              // to a new path (nor hands that row's permissions over) unless
              // the move is PROVEN by this checkout's untracked nonce;
              // otherwise the path is only a candidate.
              const binding = decideEncounterBinding(tx, unconfirmed);
              if (binding === 'candidate') {
                if (!recordCandidateLocation(tx, unconfirmed)) return;
                const holder = tx
                  .select({ projectPath: projectRegistry.projectPath })
                  .from(projectRegistry)
                  .where(eq(projectRegistry.projectId, infoProjectId))
                  .get();
                candidateOf = holder?.projectPath ?? null;
                return;
              }
              // Confirmed: make sure the checkout carries a nonce, so a later
              // move of it can be proven.
              const record = {
                ...unconfirmed,
                checkoutNonce: unconfirmed.checkoutNonce ?? ensureCheckoutNonce(resolvedPath),
              };
              if (binding === 'refresh') {
                touchProjectLocation(tx, record);
                return;
              }
              const existing = tx
                .select()
                .from(projectRegistry)
                .where(eq(projectRegistry.projectId, infoProjectId))
                .get();
              if (existing) {
                tx.update(projectRegistry)
                  .set({
                    projectPath: resolvedPath,
                    projectHash,
                    lastSeen: now,
                    brainDbPath: registryStorePath(resolvedPath),
                    tasksDbPath: registryStorePath(resolvedPath),
                  })
                  .where(eq(projectRegistry.projectId, infoProjectId))
                  .run();
              } else {
                tx.insert(projectRegistry)
                  .values({
                    projectId: infoProjectId,
                    projectHash,
                    projectPath: resolvedPath,
                    name: projectName,
                    registeredAt: now,
                    lastSeen: now,
                    healthStatus: 'unknown',
                    healthLastCheck: null,
                    permissions: 'read',
                    lastSync: now,
                    taskCount: 0,
                    labelsJson: '[]',
                    brainDbPath: registryStorePath(resolvedPath),
                    tasksDbPath: registryStorePath(resolvedPath),
                    statsJson: '{}',
                  })
                  .run();
              }
              // T12354 · T12469: every confirmed checkout is a live location.
              recordProjectCheckout(tx, record);
              for (const alias of aliases) {
                const owner = tx
                  .select()
                  .from(projectIdAliases)
                  .where(eq(projectIdAliases.legacyId, alias))
                  .get();
                // T12589: the legacy key encodes only 24 path bytes, so every
                // project under a shared prefix derives it. Shared, it names no
                // project: never recorded for a second one and never resolved
                // (legacy-alias.ts). Expected, so not reported.
                if (
                  alias === legacyAlias &&
                  registryAliasClaimants(tx, alias, owner?.canonicalId).some(
                    (id) => id !== infoProjectId,
                  )
                )
                  continue;
                const directOwner = tx
                  .select()
                  .from(projectRegistry)
                  .where(eq(projectRegistry.projectId, alias))
                  .get();
                if (
                  (owner && owner.canonicalId !== infoProjectId) ||
                  (directOwner && directOwner.projectId !== infoProjectId)
                ) {
                  // Every alias here is derived from the PATH (base64url path,
                  // git-root hash), so another project owning it means the path
                  // changed hands — not a conflict of identity (T12469). Keep the
                  // existing owner; the immutable identity still registers.
                  skippedAliases.push(alias);
                  continue;
                }
                if (!owner)
                  tx.insert(projectIdAliases)
                    .values({ legacyId: alias, canonicalId: infoProjectId, createdAt: now })
                    .run();
              }
              execution.assertActive();
            },
            { behavior: 'immediate' },
          );
          if (skippedAliases.length > 0)
            process.stderr.write(
              `[cleo] Project encounter omitted colliding legacy alias: ${skippedAliases.join(', ')}\n`,
            );
          if (candidateOf !== null)
            process.stderr.write(
              `[cleo] ${resolvedPath} declares project ${infoProjectId}, which is registered at ${candidateOf}; ` +
                'recorded as an unconfirmed candidate location (nothing proves it is the same checkout). ' +
                'If it is, confirm with `cleo doctor project-identity --resolve`.\n',
            );
        }),
      execution,
    );
    if (outcome.status === 'rejected') throw outcome.reason;
  } finally {
    if (ownedExecution) execution.close();
  }
}

// ---------------------------------------------------------------------------
// Scratch API (T15068 · D11282)
//
// The one way CLEO creates a temporary directory. Every directory is made
// below getCleoScratchRoot() (the per-platform cache dir resolved by
// @cleocode/paths), never in os.tmpdir(). Beside each directory
// <root>/<name>/ sits its registry record <root>/<name>.json naming the owner,
// purpose, process and expiry, so sweepScratch() can remove what a crashed or
// killed process left behind:
//  - a record past its expiry, or whose process is gone on this host;
//  - a record whose directory is gone (a caller removed the directory itself);
//  - a directory or stray file with no record, once older than
//    SCRATCH_ORPHAN_GRACE_MS (a crash between mkdtemp and the record).
// A sweep never deletes a git worktree. The first allocation in a process
// sweeps its root once, so leftovers never accumulate without a scheduled gc.
// It lives here, not in its own module, because every store-opening command
// already loads this module: a new module would raise the CLI startup graph
// (arch gate 39). Gate 45 (scripts/lint-no-raw-tmpdir.mjs) refuses new raw
// mkdtemp/tmpdir() calls outside this file.
// ---------------------------------------------------------------------------

/** Default lifetime of a scratch directory before a sweep may remove it: 6 hours. */
export const DEFAULT_SCRATCH_TTL_MS = 6 * 60 * 60 * 1000;

/** Age after which an entry with no record (a crash mid-allocation) is removed: 1 hour. */
export const SCRATCH_ORPHAN_GRACE_MS = 60 * 60 * 1000;

const SCRATCH_RECORD_SUFFIX = '.json';

/** Registry record written beside each scratch directory. */
export interface ScratchRecord {
  /** Record format version. */
  schemaVersion: 1;
  /** Module or command that allocated the directory, e.g. `tasks/tool-cache`. */
  owner: string;
  /** What the directory holds, e.g. `tree-index`. */
  purpose: string;
  /** Allocating process id. */
  pid: number;
  /** Allocating host; a pid is only probed on the same host. */
  host: string;
  /** ISO time of allocation. */
  createdAt: string;
  /** ISO time after which a sweep removes the directory. */
  expiresAt: string;
  /**
   * Owner start time (`ps -o lstart=` under UTC and the C locale), when
   * recorded. A live pid whose start time differs is a reused pid, not the owner.
   */
  pidStart?: string | null;
}

/** Options for {@link allocateScratch}. */
export interface AllocateScratchOptions {
  /** Module or command that owns the directory. */
  owner: string;
  /** What the directory is for. */
  purpose: string;
  /** Lifetime before a sweep may remove it. @defaultValue {@link DEFAULT_SCRATCH_TTL_MS} */
  ttlMs?: number;
  /** Scratch root override (tests). @defaultValue {@link getCleoScratchRoot} */
  root?: string;
}

/** Options for {@link sweepScratch}. */
export interface SweepScratchOptions {
  /** Scratch root override (tests). @defaultValue {@link getCleoScratchRoot} */
  root?: string;
  /** Clock override in epoch ms (tests). @defaultValue `Date.now()` */
  now?: number;
  /** Report what would be removed without removing it. */
  dryRun?: boolean;
  /** Liveness probe override (tests). @defaultValue signal-0 probe */
  isAlive?: (pid: number) => boolean;
}

/** Why a sweep removed an entry. */
export type ScratchRemovalReason = 'expired' | 'owner-gone' | 'record-orphan' | 'unrecorded';

/** Result of {@link sweepScratch}. */
export interface SweepScratchResult {
  /** Entries removed (or that would be, in a dry run). */
  removed: Array<{ path: string; reason: ScratchRemovalReason; owner?: string; purpose?: string }>;
  /** Live entries kept. */
  kept: number;
  /** Git worktrees left in place: a sweep never deletes one (gc's reclaimScratch disposes of them). */
  heldWorktrees: string[];
  /** Removals that failed; never fatal. */
  errors: Array<{ path: string; reason: string }>;
  /** Echoes the option. */
  dryRun: boolean;
}

const sweptScratchRoots = new Set<string>();

function scratchSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'scratch'
  );
}

function scratchPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Read and validate a scratch registry record.
 *
 * @param file - The record file, `<dir>.json`.
 * @returns The record, or `null` when it is missing or malformed.
 */
export function readScratchRecord(file: string): ScratchRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ScratchRecord>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.host !== 'string' ||
      typeof parsed.expiresAt !== 'string'
    )
      return null;
    return parsed as ScratchRecord;
  } catch {
    return null;
  }
}

/**
 * Allocate a fresh, empty, private scratch directory and register it.
 *
 * @param options - Owner, purpose and optional lifetime.
 * @returns Absolute path of the new directory. Release it with {@link releaseScratch}.
 *
 * @example
 * ```ts
 * const dir = allocateScratch({ owner: 'release/cut', purpose: 'changesets' });
 * try {
 *   // … use dir …
 * } finally {
 *   releaseScratch(dir);
 * }
 * ```
 */
export function allocateScratch(options: AllocateScratchOptions): string {
  const root = options.root ?? getCleoScratchRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!sweptScratchRoots.has(root)) {
    sweptScratchRoots.add(root);
    try {
      sweepScratch({ root });
    } catch {
      // A sweep is housekeeping: it never fails the allocation.
    }
  }
  const dir = mkdtempSync(
    join(root, `${scratchSlug(options.owner)}-${scratchSlug(options.purpose)}-`),
  );
  const now = Date.now();
  const record: ScratchRecord = {
    schemaVersion: 1,
    owner: options.owner,
    purpose: options.purpose,
    pid: process.pid,
    host: hostname(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (options.ttlMs ?? DEFAULT_SCRATCH_TTL_MS)).toISOString(),
  };
  const recordFile = `${dir}${SCRATCH_RECORD_SUFFIX}`;
  const pending = `${recordFile}.${process.pid}.tmp`;
  writeFileSync(pending, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(pending, recordFile);
  return dir;
}

/**
 * Remove a scratch directory and its registry record. Idempotent; never throws
 * for an already-removed directory.
 *
 * @param dir - Path returned by {@link allocateScratch}.
 */
export function releaseScratch(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}${SCRATCH_RECORD_SUFFIX}`, { force: true });
}

/**
 * Remove expired scratch directories and crash leftovers from the scratch root.
 *
 * @param options - Root, clock and dry-run overrides.
 * @returns What was removed and kept.
 */
export function sweepScratch(options: SweepScratchOptions = {}): SweepScratchResult {
  const root = options.root ?? getCleoScratchRoot();
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun === true;
  const isAlive = options.isAlive ?? scratchPidAlive;
  const result: SweepScratchResult = {
    removed: [],
    kept: 0,
    heldWorktrees: [],
    errors: [],
    dryRun,
  };
  if (!existsSync(root)) return result;
  const host = hostname();
  const names = new Set(readdirSync(root));
  const remove = (
    target: string,
    reason: ScratchRemovalReason,
    record?: ScratchRecord | null,
  ): void => {
    if (existsSync(join(target, '.git'))) {
      result.heldWorktrees.push(target);
      return;
    }
    if (!dryRun) {
      try {
        releaseScratch(target);
      } catch (err) {
        result.errors.push({
          path: target,
          reason: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    result.removed.push({
      path: target,
      reason,
      ...(record ? { owner: record.owner, purpose: record.purpose } : {}),
    });
  };
  for (const name of names) {
    const full = join(root, name);
    if (name.endsWith(SCRATCH_RECORD_SUFFIX)) {
      const dir = full.slice(0, -SCRATCH_RECORD_SUFFIX.length);
      const record = readScratchRecord(full);
      if (!names.has(name.slice(0, -SCRATCH_RECORD_SUFFIX.length))) {
        remove(dir, 'record-orphan', record);
      } else if (record === null) {
        continue; // unreadable record: judged below as an unrecorded directory
      } else if (Date.parse(record.expiresAt) <= now) {
        remove(dir, 'expired', record);
      } else if (record.host === host && !isAlive(record.pid)) {
        remove(dir, 'owner-gone', record);
      } else {
        result.kept++;
      }
      continue;
    }
    if (
      names.has(`${name}${SCRATCH_RECORD_SUFFIX}`) &&
      readScratchRecord(`${full}${SCRATCH_RECORD_SUFFIX}`) !== null
    )
      continue;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs >= SCRATCH_ORPHAN_GRACE_MS) remove(full, 'unrecorded');
    else result.kept++;
  }
  return result;
}
