/**
 * Worktree path primitives — project hashing + canonical worktree root.
 *
 * Canonical layout (T14803, 2026-12-10, supersedes the D009/D029 root):
 *   ~/Worktrees.noindex/<project>/<taskId>/ for new worktrees, a root marked
 *   by .cleo-project.json. The legacy layout
 *   <cleoHome>/worktrees/<projectHash>/<taskId>/ stays readable.
 *
 * `cleoHome` is resolved via {@link getCleoHome} (env-paths + `CLEO_HOME` override).
 *
 * Council verdict D009 (T9802 / SG-WORKTREE-CANON) added the hybrid sentinel
 * index concept: a per-project JSON file at `<projectRoot>/.cleo/worktrees.json`
 * that acts as the canonical registry of active worktrees for that project.
 * Use {@link resolveWorktreeIndexPath} to get this path.
 *
 * @task T1883
 * @task T9802
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { getCleoHome, getGlobalConfigPath } from './cleo-paths.js';

const WORKTREES_SUBDIR = 'worktrees';
const PROJECT_HASH_LENGTH = 16;

/**
 * Join path segments using the separator already present in the base path.
 *
 * When the base path uses only forward slashes (e.g. a POSIX path or a
 * `CLEO_HOME` test override like `/test/cleo-home`), we concatenate with `/`
 * to avoid Windows `path.join` converting separators to backslashes. Native
 * Windows paths (containing `\`) use `path.join` as usual.
 *
 * @internal
 */
function joinSegments(base: string, ...parts: string[]): string {
  if (base.includes('/') && !base.includes('\\')) {
    return [base, ...parts].join('/');
  }
  return join(base, ...parts);
}

/**
 * The git folder of the checkout at `dir`, read without asking git.
 *
 * @param dir - Root of a checkout.
 * @returns Its `.git` folder, or the one its `.git` file names; null when it has neither.
 * @throws When the `.git` file names no folder.
 * @task T16765
 * @public
 */
export function gitFolderOf(dir: string): string | null {
  const link = join(dir, '.git');
  const stat = statSync(link, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isDirectory()) return link;
  const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(link, 'utf-8'))?.[1];
  if (!target) throw new Error(`${link} names no repository`);
  return resolve(dir, target.trim());
}

/**
 * The git folder that the linked worktree at `dir` shares with its project.
 *
 * @param dir - Root of a checkout.
 * @returns The shared folder, which may be gone, or null when `dir` is no linked worktree.
 * @throws When its `.git` file names no folder.
 * @task T16765
 * @public
 */
export function sharedGitFolderOf(dir: string): string | null {
  const own = gitFolderOf(dir);
  if (own === null || own === join(dir, '.git')) return null;
  return basename(dirname(own)) === 'worktrees' ? dirname(dirname(own)) : null;
}

/**
 * The main checkout that owns the linked git worktree at `dir`, or null when `dir`
 * is not a linked worktree (T14126). Only the `<main>/.git/worktrees/<name>` gitlink
 * layout counts: a submodule (`.git/modules/<name>`) or a bare repository's worktree
 * has no main checkout to name, and resolves as itself.
 *
 * @param dir - Real path of a directory that may be a linked worktree.
 * @returns The owning checkout's real path, or null.
 * @throws When `dir` is linked, or may be, but its repository cannot be found (T16400).
 */
function findMainCheckout(dir: string): string | null {
  const commonDir = sharedGitFolderOf(dir);
  if (commonDir === null) return null;
  if (basename(commonDir) === '.git') return realpathSync(dirname(commonDir));
  statSync(commonDir); // a bare repository that is there has no main checkout
  return null;
}

/** {@link findMainCheckout}, with null also when the main checkout cannot be found. */
function linkedWorktreeOwner(dir: string): string | null {
  try {
    return findMainCheckout(dir);
  } catch {
    return null;
  }
}

/** `path` with its symlinks resolved, or as given when it is not there. */
function realPathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Compute a stable 16-character project hash from an absolute project root path.
 *
 * Uses SHA-256 truncated to 16 hex chars. The truncation is consistent with
 * the historical implementation in `branch-lock.ts#resolveAgentWorktreeRoot`
 * (the root cause of the duplicated logic this package consolidates).
 *
 * **Cross-mount normalization (T11023 AC3):** The input path is resolved
 * through `realpathSync` before hashing so that different mount points
 * (/mnt/projects/X vs /workspace/X) produce the same hash.
 *
 * **One project, one hash (T14126):** a linked git worktree hashes as the
 * main checkout that owns it, so a command run from inside a task worktree
 * (`cleo done --plan`) names the same `<cleoHome>/worktrees/<hash>/` as the
 * spawn that created it. Hashing the worktree path itself named a sibling
 * directory that does not exist.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns 16-character lowercase hex string.
 *
 * @public
 */
export function computeProjectHash(projectRoot: string): string {
  // T11023: Normalize via realpath to handle cross-mount divergence.
  // realpathSync throws on nonexistent paths — fall back to raw path.
  const real = realPathOr(projectRoot);
  const normalized = linkedWorktreeOwner(real) ?? real;
  return createHash('sha256').update(normalized).digest('hex').slice(0, PROJECT_HASH_LENGTH);
}

/**
 * Resolve the worktrees root directory for a given project hash.
 *
 * Result: `<cleoHome>/worktrees/<projectHash>/`
 *
 * Priority:
 *   1. Explicit `worktreeRoot` arg (used by tests / config overrides)
 *   2. `CLEO_HOME` env var via {@link getCleoHome}
 *   3. env-paths XDG data dir via {@link getCleoHome}
 *
 * @param projectHash - 16-char project hash from {@link computeProjectHash}.
 * @param worktreeRoot - Optional explicit override for the full root path.
 * @returns Absolute path to the project-scoped worktree root directory.
 *
 * @public
 */
export function resolveWorktreeRootForHash(projectHash: string, worktreeRoot?: string): string {
  if (worktreeRoot) return worktreeRoot;
  // T14803: the project's ~/Worktrees.noindex/<project>/ root once created;
  // until then the legacy root, which stays readable (nothing is moved).
  return (
    findNoindexWorktreeRootForHash(projectHash) ??
    joinSegments(getCleoHome(), WORKTREES_SUBDIR, projectHash)
  );
}

/**
 * Resolve the worktree directory for a specific task.
 *
 * Result: `<cleoHome>/worktrees/<projectHash>/<taskId>/`
 *
 * @param projectHash - 16-char project hash from {@link computeProjectHash}.
 * @param taskId - The task ID.
 * @param worktreeRoot - Optional override for the worktree root.
 * @returns Absolute path to the task-specific worktree directory.
 *
 * @public
 */
export function resolveTaskWorktreePath(
  projectHash: string,
  taskId: string,
  worktreeRoot?: string,
): string {
  const root = resolveWorktreeRootForHash(projectHash, worktreeRoot);
  const path = joinSegments(root, taskId);
  // T14803: an existing worktree in the legacy root keeps resolving there.
  if (!worktreeRoot && !existsSync(path)) {
    const legacy = joinSegments(getCleoHome(), WORKTREES_SUBDIR, projectHash, taskId);
    if (legacy !== path && existsSync(legacy)) return legacy;
  }
  return path;
}

/**
 * Resolve the canonical worktrees-by-project root for the current process —
 * `<cleoHome>/worktrees/`. Project-agnostic; useful when listing or scanning
 * across all projects.
 *
 * @returns Absolute path to `<cleoHome>/worktrees/`.
 *
 * @public
 */
export function getCleoWorktreesRoot(): string {
  return joinSegments(getCleoHome(), WORKTREES_SUBDIR);
}

/**
 * Resolve the canonical SENTINEL INDEX path for active worktrees associated
 * with a project — `<projectRoot>/.cleo/worktrees.json`.
 *
 * Council verdict D009 (T9802 / SG-WORKTREE-CANON) introduced the hybrid
 * worktree-location model: worktree directories themselves live under the XDG
 * data directory (see {@link resolveWorktreeRootForHash}), while a lightweight
 * JSON index file lives **inside the project** at
 * `<projectRoot>/.cleo/worktrees.json`. This sentinel acts as the canonical
 * registry of active worktrees for that project and is:
 *
 * - **Tracked alongside project state** — lives in `.cleo/` (git-ignored),
 *   survives across `CLEO_HOME` changes and machine migrations.
 * - **Machine-local** — absolute XDG paths inside the JSON are valid only on
 *   the machine that created them; consumers must handle stale entries.
 * - **FILE not DIRECTORY** — the path ends in `.json`, never a directory.
 *   Create with `JSON.stringify` + `fs.writeFileSync`; read with
 *   `JSON.parse(fs.readFileSync(...))`.
 *
 * Invariant: the returned path is always
 * `<projectRoot>/.cleo/worktrees.json` regardless of `CLEO_HOME`, XDG
 * environment variables, or platform. It is the T9805 lifecycle hook's
 * canonical write target.
 *
 * @param projectRoot - Absolute path to the project root (the directory that
 *   contains the `.cleo/` subdirectory for this project).
 * @returns Absolute path to `<projectRoot>/.cleo/worktrees.json`.
 *
 * @example
 * ```typescript
 * import { resolveWorktreeIndexPath } from '@cleocode/paths';
 *
 * const indexPath = resolveWorktreeIndexPath('/mnt/projects/cleocode');
 * // "/mnt/projects/cleocode/.cleo/worktrees.json"
 * ```
 *
 * @public
 */
export function resolveWorktreeIndexPath(projectRoot: string): string {
  return joinSegments(projectRoot, '.cleo', 'worktrees.json');
}

/** Relative path within a project root of the worktree lifecycle audit log. */
export const WORKTREE_LIFECYCLE_AUDIT_FILE = '.cleo/audit/worktree-lifecycle.jsonl';

/** Relative path within a project root of the log of worktrees CLEO removed unasked (T16412). */
export const WORKTREE_AUTO_REMOVED_FILE = '.cleo/audit/worktree-auto-removed.jsonl';

/** Subdirectory of `<cleoHome>` holding per-task worktree lock files (T12506). */
const WORKTREE_LOCKS_SUBDIR = ['locks', 'worktrees'] as const;

/**
 * Resolve the per-task worktree LOCK file path —
 * `<cleoHome>/locks/worktrees/<projectHash>/<taskId>.lock`.
 *
 * The lock lives under the CLEO home (not inside the worktree, which is the
 * thing it guards, and not inside the project, whose `.cleo/` differs per
 * checkout) so every spawn of the same task on this machine contends on one
 * file. `@cleocode/worktree` creates it atomically before `git worktree add`.
 *
 * @param projectHash - 16-char project hash from {@link computeProjectHash}.
 * @param taskId - The task ID.
 * @returns Absolute path to the task's lock file.
 *
 * @public
 * @task T12506
 */
export function resolveWorktreeTaskLockPath(projectHash: string, taskId: string): string {
  return joinSegments(getCleoHome(), ...WORKTREE_LOCKS_SUBDIR, projectHash, `${taskId}.lock`);
}

// ---------------------------------------------------------------------------
// ~/Worktrees.noindex/<project>/ (T14803, supersedes the D009 root, 2026-12-10)
// ---------------------------------------------------------------------------

/** Folder name of the new machine-wide worktree base. */
export const NOINDEX_WORKTREES_DIR = 'Worktrees.noindex';

/** Marker file naming the project a ~/Worktrees.noindex/<project>/ root belongs to. */
export const WORKTREE_ROOT_MARKER = '.cleo-project.json';

/** Contents of {@link WORKTREE_ROOT_MARKER}. */
export interface WorktreeRootMarker {
  /** 16-char project hash. */
  projectHash: string;
  /** Absolute project root when the root was created. */
  projectRoot: string;
}

/**
 * The machine-wide base for new worktrees: '~/Worktrees.noindex'.
 *
 * Spotlight never indexes a folder whose name ends in '.noindex', and CLEO
 * also excludes it from Time Machine when it creates it. The old root
 * '<cleoHome>/worktrees' was indexed on the Mac mini even with a
 * .metadata_never_index marker (MAC-INDEXING-FIX.md, 2026-12-10).
 *
 * Priority: CLEO_WORKTREE_BASE, then '<CLEO_HOME>/Worktrees.noindex' when
 * CLEO_HOME is set (tests and sandboxes stay inside their own home), then
 * '<home>/Worktrees.noindex'.
 *
 * @returns Absolute path of the base.
 * @task T14803
 * @public
 */
export function getNoindexWorktreesBase(): string {
  const explicit = process.env['CLEO_WORKTREE_BASE'];
  if (explicit && explicit.length > 0) return explicit;
  const cleoHome = process.env['CLEO_HOME'];
  if (cleoHome && cleoHome.length > 0) return joinSegments(cleoHome, NOINDEX_WORKTREES_DIR);
  return joinSegments(homedir(), NOINDEX_WORKTREES_DIR);
}

/**
 * The legacy (D009 / D029) root for a project: '<cleoHome>/worktrees/<hash>/'.
 * Existing worktrees there stay readable; nothing is moved.
 *
 * @param projectHash - Project hash.
 * @returns The legacy root path.
 * @task T14803
 * @public
 */
export function resolveLegacyWorktreeRootForHash(projectHash: string): string {
  return joinSegments(getCleoHome(), WORKTREES_SUBDIR, projectHash);
}

function readMarker(dir: string): WorktreeRootMarker | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, WORKTREE_ROOT_MARKER), 'utf-8'),
    ) as Partial<WorktreeRootMarker>;
    return typeof parsed.projectHash === 'string'
      ? { projectHash: parsed.projectHash, projectRoot: String(parsed.projectRoot ?? '') }
      : null;
  } catch {
    return null;
  }
}

/**
 * The ~/Worktrees.noindex/<project>/ root registered for a project hash, or
 * null when this project has not created one yet.
 *
 * @param projectHash - Project hash.
 * @returns The registered root, or null.
 * @task T14803
 * @public
 */
export function findNoindexWorktreeRootForHash(projectHash: string): string | null {
  const base = getNoindexWorktreesBase();
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    const dir = joinSegments(base, name);
    if (readMarker(dir)?.projectHash === projectHash) return dir;
  }
  return null;
}

/**
 * A folder-safe project name.
 *
 * @param projectRoot - Project root.
 * @returns The slug of its base name.
 * @task T14803
 */
export function projectWorktreeSlug(projectRoot: string): string {
  const slug = basename(resolve(projectRoot))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '');
  return slug.length > 0 ? slug : 'project';
}

/**
 * Where a project's new worktree root lives (or will live):
 * '~/Worktrees.noindex/<project>/'. A different project already holding that
 * name gets '<project>-<hash8>'. Pure: creates nothing.
 *
 * @param projectRoot - Project root.
 * @returns The new-root path for this project.
 * @task T14803
 * @public
 */
export function resolveNoindexWorktreeRoot(projectRoot: string): string {
  const hash = computeProjectHash(projectRoot);
  const found = findNoindexWorktreeRootForHash(hash);
  if (found) return found;
  const base = getNoindexWorktreesBase();
  const plain = joinSegments(base, projectWorktreeSlug(projectRoot));
  const holder = readMarker(plain);
  let taken = holder !== null && holder.projectHash !== hash;
  if (!taken && holder === null) {
    try {
      taken = readdirSync(plain).length > 0;
    } catch {
      taken = false;
    }
  }
  return taken ? plain + '-' + hash.slice(0, 8) : plain;
}

/**
 * Every root that may hold this project's worktrees: the new
 * ~/Worktrees.noindex/<project>/ root (when created) and the legacy root.
 *
 * @param projectHash - Project hash.
 * @returns Roots, newest first, de-duplicated.
 * @task T14803
 * @public
 */
export function resolveWorktreeRootsForHash(projectHash: string): string[] {
  const roots = [
    findNoindexWorktreeRootForHash(projectHash),
    resolveLegacyWorktreeRootForHash(projectHash),
  ];
  return [...new Set(roots.filter((r): r is string => r !== null))];
}

/**
 * Every machine-wide worktree base: '~/Worktrees.noindex' and the legacy
 * '<cleoHome>/worktrees'.
 *
 * @returns Bases, newest first.
 * @task T14803
 * @public
 */
export function getCleoWorktreesRoots(): string[] {
  return [...new Set([getNoindexWorktreesBase(), joinSegments(getCleoHome(), WORKTREES_SUBDIR)])];
}

/**
 * Every project worktree root on this machine, across both bases: each
 * marked ~/Worktrees.noindex/<project>/ root and each legacy
 * '<cleoHome>/worktrees/<hash>/' directory.
 *
 * @returns Roots with the project hash each belongs to.
 * @task T14803
 * @public
 */
export function listProjectWorktreeRoots(): { projectHash: string; root: string }[] {
  const out: { projectHash: string; root: string }[] = [];
  const base = getNoindexWorktreesBase();
  try {
    for (const name of readdirSync(base).sort()) {
      const dir = joinSegments(base, name);
      const marker = readMarker(dir);
      if (marker) out.push({ projectHash: marker.projectHash, root: dir });
    }
  } catch {
    // no new base yet
  }
  const legacyBase = joinSegments(getCleoHome(), WORKTREES_SUBDIR);
  try {
    for (const hash of readdirSync(legacyBase).sort()) {
      out.push({ projectHash: hash, root: joinSegments(legacyBase, hash) });
    }
  } catch {
    // no legacy base
  }
  return out;
}

/**
 * The project and task a path inside a CLEO worktree belongs to, under either
 * base ('<base>/<project-or-hash>/<taskId>/...').
 *
 * @param path - Any path (resolved by the caller when symlinks matter).
 * @returns Owner, or null when the path is in no worktree.
 * @task T14803
 * @public
 */
export function worktreeOwnerFromPath(
  path: string,
): { projectHash: string; taskId: string; root: string } | null {
  const fwd = (p: string): string => p.replaceAll('\\', '/').replace(/\/+$/, '');
  const target = fwd(path);
  for (const { projectHash, root } of listProjectWorktreeRoots()) {
    const prefix = fwd(root) + '/';
    if (!target.startsWith(prefix)) continue;
    const taskId = target.slice(prefix.length).split('/')[0];
    if (taskId) return { projectHash, taskId, root };
  }
  return null;
}

/**
 * Worktree files an Orca-launched worker's MCP profile is written to (T15081):
 * Orca's worker-start carries no harness flags, so the profile lives in the
 * project-scoped config the harness reads from its worktree. Claude Code reads
 * `allowedMcpServers` from `.claude/settings.local.json` (kept out of git by
 * a self-ignoring `.claude/.gitignore`); Codex reads
 * `[mcp_servers.<name>] enabled = false` from `.codex/config.toml` (a
 * `.codex/` CLEO creates also gets a self-ignoring `.gitignore`). Worktree
 * disposal treats these files as regenerable only when they hold exactly the
 * bytes CLEO writes.
 *
 * @task T15081
 */
export const WORKER_MCP_PROFILE_FILES = {
  claude: '.claude/settings.local.json',
  claudeIgnore: '.claude/.gitignore',
  codex: '.codex/config.toml',
  codexIgnore: '.codex/.gitignore',
} as const;

/** First line of a worktree `.codex/config.toml` CLEO wrote for a worker MCP profile (T15081). */
export const WORKER_MCP_CODEX_MARKER = '# CLEO worker MCP profile (generated; T15081)';

/** Contents of the `.gitignore` CLEO puts in a `.codex/` it created (T15081). */
export const WORKER_MCP_CODEX_IGNORE = '*\n';

/** Contents of the self-ignoring `.claude/.gitignore` that keeps CLEO's profile out of git (T15081). */
export const WORKER_MCP_CLAUDE_IGNORE = '/.gitignore\n/settings.local.json\n';

/**
 * The exact bytes of the `.claude/settings.local.json` CLEO writes for a
 * worker MCP profile (T15081): `allowedMcpServers` by server name only, so no
 * server argv (and no secret in it) is copied into the worktree. Disposal
 * recognises the profile by these bytes.
 *
 * @param names - Server names the worker loads.
 * @returns The file contents.
 * @task T15081
 */
export function workerMcpClaudeSettings(names: readonly string[]): string {
  const allowedMcpServers = names.map((serverName) => ({ serverName }));
  return `${JSON.stringify({ allowedMcpServers }, null, 2)}\n`;
}

/**
 * Whether `text` is exactly a `.claude/settings.local.json` CLEO wrote with
 * {@link workerMcpClaudeSettings} (T15081): any other key, entry shape or
 * formatting means someone else wrote or edited it.
 *
 * @param text - The file contents.
 * @returns True only for CLEO's own bytes.
 * @task T15081
 */
export function isWorkerMcpClaudeSettings(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || !('allowedMcpServers' in parsed)) {
    return false;
  }
  const entries = parsed.allowedMcpServers;
  if (!Array.isArray(entries)) return false;
  const names: string[] = [];
  for (const entry of entries) {
    const name: unknown =
      typeof entry === 'object' && entry !== null && 'serverName' in entry
        ? entry.serverName
        : undefined;
    if (typeof name !== 'string') return false;
    names.push(name);
  }
  return text === workerMcpClaudeSettings(names);
}

/**
 * Why `worktree.holdRemoval` keeps this project's worktrees and branches, or `null` when it
 * does not (T16296). The project's config and the global one are read; either one holds, and
 * one that exists but cannot be read holds too, since it may say so. A linked worktree is also
 * held by its main checkout, whose config it may not have, and when that checkout cannot be
 * found (T16400).
 *
 * @param projectRoot - The main checkout, or a linked worktree of it.
 * @returns The reason, naming the file or folder, or `null`.
 */
export function worktreeRemovalHeld(projectRoot: string): string | null {
  const root = realPathOr(projectRoot);
  const roots = [root];
  try {
    const owner = findMainCheckout(root);
    if (owner !== null) {
      statSync(join(owner, '.git'));
      roots.push(owner);
    }
  } catch {
    return `the main checkout of ${root} could not be found, so worktree.holdRemoval may be on`;
  }
  const files = roots.map((dir) => join(dir, '.cleo', 'config.json'));
  for (const file of [...files, getGlobalConfigPath()]) {
    try {
      const config: { worktree?: { holdRemoval?: unknown } } | null = JSON.parse(
        readFileSync(file, 'utf8'),
      );
      if (config?.worktree?.holdRemoval === true) return `worktree.holdRemoval is on in ${file}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return `${file} could not be read, so worktree.holdRemoval may be on`;
    }
  }
  return null;
}
