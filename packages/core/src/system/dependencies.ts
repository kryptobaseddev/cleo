/**
 * Central dependency registry for CLEO runtime dependency verification.
 *
 * This is the SSoT for all external dependency checks. Every CLEO subsystem
 * that needs to gate a feature on tool availability MUST use functions from
 * this module rather than implementing ad-hoc `which` / `commandExists` calls.
 *
 * Relationship to other modules:
 *   - `platform.ts` — provides `commandExists()` and `PLATFORM` utilities.
 *   - `health.ts` — calls `checkAllDependencies()` inside `coreDoctorReport()`.
 *   - `@cleocode/nexus` — `isTreeSitterAvailable()` and `missingGrammars()`
 *     back the `tree-sitter` dependency check.
 *
 * @task T507
 */

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  DependencyCategory,
  DependencyCheckResult,
  DependencyReport,
  DependencySpec,
} from '@cleocode/contracts';
import { evaluateNodeVersion, findOnPath } from '@cleocode/paths';
import {
  WORKTREE_NAPI_REBUILD_COMMAND,
  type WorktreeNapiStatus,
  worktreeNapiStatus,
} from '@cleocode/worktree';

/** ESM-safe require function for loading native addons. */
const _require = createRequire(import.meta.url);
/** Directory of this compiled file (packages/core/dist/system/). */
const _dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Run a command and return its stdout trimmed, or `null` on failure.
 *
 * @param cmd - Executable name or path.
 * @param args - Arguments to pass.
 * @param timeoutMs - Max execution time in milliseconds (default: 3000).
 */
function tryExec(cmd: string, args: string[], timeoutMs = 3000): string | null {
  try {
    return execFileSync(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/**
 * Resolve the absolute path of a command on PATH, or `null` if absent.
 *
 * Delegates to the shared PATH/PATHEXT-aware {@link findOnPath} (T12605).
 */
function which(cmd: string): string | null {
  return findOnPath(cmd);
}

// ============================================================================
// Dependency registry — static specifications
// ============================================================================

/** All known CLEO dependencies, ordered: required first, then optional/feature. */
const DEPENDENCY_SPECS: DependencySpec[] = [
  // ── Required ────────────────────────────────────────────────────────────
  {
    name: 'node',
    category: 'required',
    description: 'Node.js runtime — the execution environment for all CLEO operations.',
    versionConstraint: '>=24.0.0',
    documentationUrl: 'https://nodejs.org/en/download/',
    installCommand: 'curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24',
  },
  {
    name: 'git',
    category: 'required',
    description:
      'Git version control — required for cleo checkpoint, cleo init, and hook management.',
    documentationUrl: 'https://git-scm.com/downloads',
    installCommand: 'apt install git  # or: brew install git',
  },

  // ── Optional (feature-gating) ────────────────────────────────────────────
  {
    name: 'tree-sitter',
    category: 'optional',
    description:
      'Tree-sitter native Node module — enables cleo code outline, cleo code search, and AST analysis. An optional dependency: npm skips it where it cannot build (T14629), and the features stay off.',
    documentationUrl: 'https://tree-sitter.github.io/tree-sitter/',
    installCommand: 'pnpm install',
  },
  {
    name: 'gh',
    category: 'optional',
    description: 'GitHub CLI — enables cleo issue, cleo release, and GitHub-integrated workflows.',
    documentationUrl: 'https://cli.github.com/',
    installCommand: 'brew install gh  # or: apt install gh',
  },
  {
    name: 'unzip',
    category: 'optional',
    description:
      'unzip — required for cleo agent archive import (extracting .cleo-export bundles).',
    documentationUrl: 'https://infozip.sourceforge.net/',
    installCommand: 'apt install unzip  # or: brew install unzip',
    platforms: ['linux', 'darwin'],
  },
  {
    name: 'zip',
    category: 'optional',
    description: 'zip — required for cleo agent archive export (creating .cleo-export bundles).',
    documentationUrl: 'https://infozip.sourceforge.net/',
    installCommand: 'apt install zip  # or: brew install zip',
    platforms: ['linux', 'darwin'],
  },

  // ── Feature (native addons — internally managed) ─────────────────────────
  {
    name: 'cant-napi',
    category: 'feature',
    description:
      'CANT parser (Rust/napi-rs) — native binary per OS/CPU with an automatic WebAssembly (WASI) fallback, bundled in @cleocode/cant.',
    documentationUrl: 'https://github.com/kryptobaseddev/cleocode',
    installCommand: 'pnpm --filter @cleocode/cant build:napi',
  },
  {
    name: 'lafs-napi',
    category: 'feature',
    description:
      'Native LAFS validator (Rust/napi-rs) — accelerates envelope validation. Falls back to AJV when absent.',
    documentationUrl: 'https://github.com/kryptobaseddev/cleocode',
    installCommand: 'cargo build --release -p lafs-napi',
  },
  {
    name: 'worktree-napi',
    category: 'feature',
    description:
      'Worktree addon (Rust/napi-rs): worktree provisioning and the task lock spawn needs. A stale build without tryLockFile makes every spawn refuse with E_WORKTREE_LOCKED (T14861).',
    documentationUrl: 'https://github.com/kryptobaseddev/cleocode',
    installCommand: WORKTREE_NAPI_REBUILD_COMMAND,
  },
];

// ============================================================================
// Individual dependency check functions
// ============================================================================

/**
 * Check Node.js availability and version constraint.
 *
 * Node is always present when CLEO runs — this validates the VERSION meets the
 * minimum. Delegates to the {@link evaluateNodeVersion} SSoT gate in
 * `@cleocode/paths` (full-semver compare against the runtime-read `engines.node`
 * floor) rather than a local major-only literal: 24.13.1 has major 24 but is
 * below the 24.16.0 floor where the bundled SQLite WAL-reset fix landed.
 */
function checkNode(): DependencyCheckResult {
  const v = evaluateNodeVersion();

  return {
    name: 'node',
    category: 'required',
    installed: true,
    version: v.current,
    location: process.execPath,
    healthy: v.compliant,
    ...(v.compliant
      ? {}
      : {
          error: `Node.js ${v.current} does not meet the minimum requirement of >=${v.required}`,
          suggestedFix: v.hints[0]?.command ?? `Upgrade Node.js to >= ${v.required}`,
        }),
  };
}

/**
 * Lowest git CLEO runs on: diff-tree's `--diff-merges=first-parent` reads a
 * merge's first-parent diff (T14166) and arrived in git 2.31.
 *
 * @task T14166
 */
export const MIN_GIT_VERSION = '2.31.0';

/**
 * Whether a `git --version` number meets {@link MIN_GIT_VERSION}.
 *
 * @param version - The version, e.g. `2.43.0` or `2.39.3 (Apple Git-146)`'s `2.39.3`.
 * @returns True at or above the floor, false below it, null when the version
 *   does not parse (it cannot be proven below the floor).
 * @example
 * ```ts
 * gitMeetsFloor('2.30.2'); // false
 * gitMeetsFloor('2.31.0'); // true
 * gitMeetsFloor('');       // null
 * ```
 * @task T14166
 */
export function gitMeetsFloor(version: string): boolean | null {
  const have = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!have) return null;
  const floor = MIN_GIT_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const a = Number(have[i + 1] ?? 0);
    const b = floor[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Check git availability.
 *
 * Runs `git --version` to detect the installed version string, and marks git
 * below {@link MIN_GIT_VERSION} unhealthy (T14166); an unreadable version stays
 * healthy with a note.
 */
function checkGit(): DependencyCheckResult {
  const location = which('git');

  if (!location) {
    return {
      name: 'git',
      category: 'required',
      installed: false,
      healthy: false,
      error: 'git not found on PATH',
      suggestedFix: 'Install git: https://git-scm.com/downloads',
    };
  }

  const raw = tryExec('git', ['--version']) ?? '';
  // "git version 2.43.0" -> "2.43.0"
  const version = raw.replace(/^git version\s*/i, '').split(/\s/)[0] ?? raw;

  const meets = gitMeetsFloor(version);

  return {
    name: 'git',
    category: 'required',
    installed: true,
    version: version || undefined,
    location: location.split('\n')[0] ?? location, // `where` may return multiple lines on Windows
    // An unreadable version cannot be proven below the floor: stay healthy.
    healthy: meets !== false,
    ...(meets === null
      ? { note: `git version unknown: the ${MIN_GIT_VERSION} floor was not checked` }
      : {}),
    ...(meets === false
      ? {
          error: `git ${version} is below the minimum ${MIN_GIT_VERSION}: CLEO reads merge diffs with --diff-merges=first-parent (T14166)`,
          suggestedFix: `Upgrade git to >= ${MIN_GIT_VERSION}: https://git-scm.com/downloads`,
        }
      : {}),
  };
}

/**
 * Check tree-sitter native Node module and grammar availability.
 *
 * Probes through `@cleocode/nexus`, the parser `cleo code` and the nexus
 * passes use. No CLI binary on PATH is required — the module and its grammars
 * are optional dependencies that npm skips where they cannot build (T14629).
 * A grammar without a prebuild for this platform is skipped when no C++
 * toolchain is present, so each one that does not load is named with its fix
 * (T14665).
 */
async function checkTreeSitter(): Promise<DependencyCheckResult> {
  // Lazy import to keep this module lightweight
  const { isTreeSitterAvailable, missingGrammars, grammarPackage, TREE_SITTER_GRAMMAR_FIX } =
    await import('@cleocode/nexus');
  const available = isTreeSitterAvailable();

  // Read the installed package version from its package.json if available
  let version: string | undefined;
  if (available) {
    try {
      const pkgJson = _require('tree-sitter/package.json') as { version?: string };
      version = pkgJson.version;
    } catch {
      version = undefined;
    }
  }
  const missing = available ? missingGrammars() : [];

  return {
    name: 'tree-sitter',
    category: 'optional',
    installed: available,
    version,
    location: available ? 'node_modules/tree-sitter (native binding)' : undefined,
    // Optional: missing is healthy (feature simply disabled)
    healthy: true,
    ...(!available
      ? {
          error:
            'tree-sitter native module not loaded — cleo code outline/search/unfold features are disabled',
          suggestedFix: 'pnpm install',
        }
      : missing.length > 0
        ? {
            error: `grammars not loaded on ${process.platform}/${process.arch}, so these languages are not parsed: ${missing.map((language) => `${language} (${grammarPackage(language)})`).join(', ')}`,
            suggestedFix: TREE_SITTER_GRAMMAR_FIX,
          }
        : {}),
  };
}

/**
 * Check GitHub CLI (`gh`) availability.
 */
function checkGh(): DependencyCheckResult {
  const location = which('gh');

  if (!location) {
    return {
      name: 'gh',
      category: 'optional',
      installed: false,
      healthy: true, // optional — absence is acceptable
      error: 'gh not found — cleo issue and cleo release features are disabled',
      suggestedFix: 'Install GitHub CLI: https://cli.github.com/',
    };
  }

  const versionRaw = tryExec('gh', ['--version']) ?? '';
  // "gh version 2.40.1 (2024-01-15)" -> "2.40.1"
  const versionMatch = /\bgh version\s+(\S+)/.exec(versionRaw);
  const version = versionMatch?.[1] ?? undefined;

  return {
    name: 'gh',
    category: 'optional',
    installed: true,
    version,
    location: location.split('\n')[0] ?? location,
    healthy: true,
  };
}

/**
 * Check availability of a simple CLI tool (unzip, zip, etc.).
 *
 * @param name - Tool name as it appears on PATH.
 * @param category - Dependency category for the spec.
 * @param errorMsg - Human-readable description of what is disabled when absent.
 * @param fixHint - Install hint to show the user.
 */
function checkSimpleTool(
  name: string,
  category: DependencyCategory,
  errorMsg: string,
  fixHint: string,
): DependencyCheckResult {
  const location = which(name);

  if (!location) {
    return {
      name,
      category,
      installed: false,
      healthy: true, // optional — absence is acceptable
      error: errorMsg,
      suggestedFix: fixHint,
    };
  }

  return {
    name,
    category,
    installed: true,
    location: location.split('\n')[0] ?? location,
    healthy: true,
  };
}

/**
 * Check the CANT parser addon (cant-napi) availability.
 *
 * Loads the napi-rs generated loader that `@cleocode/cant` ships as
 * `napi/index.cjs`, without importing the cant package (which would create a
 * circular dep: core → cant → core). That loader prefers a native binary for
 * this OS/CPU and falls back to the bundled WebAssembly (WASI) build, so the
 * check reports WHICH backend loaded in `version` (T12382), not just a boolean.
 */
function checkCantNapi(): DependencyCheckResult {
  let backend: string | null = null;
  let loadError = '';

  try {
    // From packages/core/dist/system/ (or node_modules/@cleocode/core/dist/system/)
    // the cant package's generated loader is ../../../cant/napi/index.cjs.
    const loaderPath = _require.resolve('../../../cant/napi/index.cjs', { paths: [_dirname] });
    const binding: { cantBackend?: () => string } = _require(loaderPath);
    backend = typeof binding.cantBackend === 'function' ? binding.cantBackend() : 'native';
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
  }

  return {
    name: 'cant-napi',
    category: 'feature',
    installed: backend !== null,
    healthy: true, // feature: a missing addon disables .cant parsing, nothing else
    ...(backend !== null
      ? { version: backend }
      : {
          error: `CANT parser addon not loaded (no native binary and no WebAssembly fallback): ${loadError}`,
          suggestedFix:
            'Reinstall @cleocode/cant; in a source checkout run: pnpm --filter @cleocode/cant build:napi',
        }),
  };
}

/**
 * Check lafs-napi native addon availability.
 *
 * Attempts to load the native module via `createRequire` using the same
 * resolution strategy as `packages/lafs/src/native-loader.ts`, without
 * importing the lafs package as a module (the `./native-loader` subpath is
 * not exported in the lafs `package.json` exports map).
 *
 * The resolution order mirrors the lafs native-loader:
 *   1. `@cleocode/lafs-native` npm package
 *   2. `crates/lafs-napi/index.cjs` (dev build output)
 */
function checkLafsNapi(): DependencyCheckResult {
  let available = false;

  try {
    _require.resolve('@cleocode/lafs-native', { paths: [_dirname] });
    _require('@cleocode/lafs-native');
    available = true;
  } catch {
    try {
      const fallback = _require.resolve('../../../../crates/lafs-napi/index.cjs', {
        paths: [_dirname],
      });
      _require(fallback);
      available = true;
    } catch {
      available = false;
    }
  }

  return {
    name: 'lafs-napi',
    category: 'feature',
    installed: available,
    healthy: true, // feature: AJV fallback is always present
    ...(available
      ? {}
      : {
          error: 'lafs-napi native addon not loaded — using AJV validator (slower)',
          suggestedFix: 'cargo build --release -p lafs-napi',
        }),
  };
}

/**
 * Check the worktree-napi addon: loaded, and exporting every binding this build calls (T14861).
 *
 * A stale addon (built before T14491) loads but lacks `tryLockFile`, so every spawn and
 * worktree lock refuses with E_WORKTREE_LOCKED. This names the rebuild command instead of
 * leaving the operator to read a lock error.
 *
 * worktree-napi stays a "feature" dependency on purpose (T14861 review): a stale or missing
 * addon is reported as a doctor warning with the rebuild command, never as a failed required
 * dependency. Worktree locking and macOS process identity checks need the addon,
 * while other commands keep working. Published packages ship the prebuilt addon.
 *
 * @param status - The addon status; the default loads this install's addon.
 * @returns The dependency result.
 */
export function checkWorktreeNapi(
  status: WorktreeNapiStatus = worktreeNapiStatus(),
): DependencyCheckResult {
  const base = { name: 'worktree-napi', category: 'feature' as const };
  if (status.testFallback) {
    return { ...base, installed: false, healthy: true, version: 'test-fallback' };
  }
  if (!status.loaded) {
    return {
      ...base,
      installed: false,
      healthy: false,
      error: `worktree-napi addon not loaded: ${status.error ?? 'unknown error'}`,
      suggestedFix: `Reinstall @cleocode/worktree; in a source checkout run from the repo root: ${status.fix}`,
    };
  }
  if (status.missing.length > 0) {
    return {
      ...base,
      installed: true,
      healthy: false,
      error: [
        `worktree-napi addon is stale: it lacks ${status.missing.join(', ')}.`,
        ...(status.missing.includes('readProcessBsdInfo')
          ? ['Detached leads cannot verify process identity on macOS.']
          : []),
        ...(status.missing.includes('tryLockFile') ? ['Worktree locks and spawns refuse.'] : []),
      ].join(' '),
      suggestedFix: `In a source checkout run from the repo root: ${status.fix}; otherwise reinstall @cleocode/worktree`,
    };
  }
  return { ...base, installed: true, healthy: true, version: 'native' };
}

/**
 * Return all registered dependency specifications.
 *
 * Useful for generating documentation, help text, or install guides without
 * running any system checks.
 *
 * @returns Immutable array of {@link DependencySpec} objects.
 */
export function getDependencySpecs(): DependencySpec[] {
  return DEPENDENCY_SPECS;
}

/**
 * Check a single dependency by name and return its runtime result.
 *
 * @param name - Canonical dependency identifier (must match a registered spec).
 * @returns The check result, or an error result if the name is unknown.
 */
export async function checkDependency(name: string): Promise<DependencyCheckResult> {
  switch (name) {
    case 'node':
      return Promise.resolve(checkNode());
    case 'git':
      return Promise.resolve(checkGit());
    case 'tree-sitter':
      return checkTreeSitter();
    case 'gh':
      return Promise.resolve(checkGh());
    case 'unzip':
      return Promise.resolve(
        checkSimpleTool(
          'unzip',
          'optional',
          'unzip not found — cleo agent archive import is disabled',
          'apt install unzip  # or: brew install unzip',
        ),
      );
    case 'zip':
      return Promise.resolve(
        checkSimpleTool(
          'zip',
          'optional',
          'zip not found — cleo agent archive export is disabled',
          'apt install zip  # or: brew install zip',
        ),
      );
    case 'cant-napi':
      return Promise.resolve(checkCantNapi());
    case 'lafs-napi':
      return Promise.resolve(checkLafsNapi());
    case 'worktree-napi':
      return Promise.resolve(checkWorktreeNapi());
    default:
      return Promise.resolve({
        name,
        category: 'optional',
        installed: false,
        healthy: false,
        error: `Unknown dependency: "${name}" — not registered in the CLEO dependency registry`,
      });
  }
}

/**
 * Check all registered CLEO dependencies and return a consolidated report.
 *
 * Skips platform-specific dependencies that do not apply to the current OS.
 * For example, `unzip` and `zip` are only checked on Linux and macOS.
 *
 * @returns A {@link DependencyReport} with results for every applicable dependency.
 */
export async function checkAllDependencies(): Promise<DependencyReport> {
  const timestamp = new Date().toISOString();
  const platform = process.platform;
  const nodeVersion = process.version.replace(/^v/, '');

  const applicableSpecs = DEPENDENCY_SPECS.filter((spec) => {
    if (!spec.platforms) return true;
    return spec.platforms.includes(platform as 'linux' | 'darwin' | 'win32');
  });

  const results = await Promise.all(applicableSpecs.map((spec) => checkDependency(spec.name)));

  const requiredResults = results.filter((r) => r.category === 'required');
  const allRequiredMet = requiredResults.every((r) => r.healthy);

  const warnings: string[] = [];
  // A missing dependency, and an installed optional one that still reports a
  // gap (tree-sitter grammars that did not load, T14665). A required dependency
  // that is installed but unhealthy (node or git below its floor) is a failure,
  // which the caller reports from `results`, so it is not repeated here.
  for (const result of results) {
    if (result.error && (!result.installed || result.category !== 'required')) {
      warnings.push(result.error);
    }
  }

  return {
    timestamp,
    platform,
    nodeVersion,
    results,
    allRequiredMet,
    warnings,
  };
}

// Re-export types for convenience of callers within core/
export type { DependencyCategory, DependencyCheckResult, DependencyReport, DependencySpec };
// ============================================================================
// Public API
// ============================================================================
