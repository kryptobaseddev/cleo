/**
 * Serialized pnpm install for worktree provisioning.
 *
 * When multiple worktrees are provisioned concurrently and pnpm-lock.yaml
 * is included via .worktreeinclude, each worktree needs its own node_modules
 * installed. Without serialization, concurrent pnpm installs race on the
 * shared global content-addressable store and corrupt .pnpm/ with doubled
 * @@-prefixed directories (T9938).
 *
 * This module provides a file-based mutex that ensures only one worktree
 * runs pnpm install at a time during provisioning.
 *
 * @task T9938
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';

const PNPM_INSTALL_TIMEOUT_MS = 120_000;
const LOCK_RETRY_INTERVAL_MS = 500;
const LOCK_MAX_WAIT_MS = 300_000; // 5 min max wait

/**
 * Acquire a file-based mutex lock for serialized pnpm operations.
 *
 * Creates an exclusive lock file at `<projectRoot>/.cleo/pnpm-install.lock`.
 * Uses O_CREAT|O_EXCL for atomic creation — no race window between check
 * and create. Retries with backoff until the lock is acquired or timeout.
 *
 * Returns a release function that removes the lock file.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns A function to call to release the lock.
 */
function acquirePnpmLock(projectRoot: string): () => void {
  const lockDir = join(projectRoot, '.cleo');
  mkdirSync(lockDir, { recursive: true });
  const lockPath = join(lockDir, 'pnpm-install.lock');

  const startTime = Date.now();

  while (true) {
    try {
      // O_CREAT|O_EXCL — fail if file already exists (atomic)
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // Best-effort cleanup — lock file may already be gone.
        }
      };
    } catch {
      // Lock exists — another process has it.
      const elapsed = Date.now() - startTime;
      if (elapsed >= LOCK_MAX_WAIT_MS) {
        throw new Error(
          `pnpm-install lock timeout after ${LOCK_MAX_WAIT_MS}ms — ` +
            `stale lock at ${lockPath}? Remove it manually if no pnpm process is running.`,
        );
      }

      // Busy-wait with small interval — the lock holder should finish quickly.
      const waitUntil = Date.now() + LOCK_RETRY_INTERVAL_MS;
      while (Date.now() < waitUntil) {
        // Spin-wait — sub-ms precision is fine for short intervals.
      }
    }
  }
}

/**
 * Run pnpm install in a worktree with serialization via file-based mutex.
 *
 * Only one worktree's pnpm install runs at a time across the entire project.
 * This prevents the @@-prefixed doubled-directory corruption in .pnpm/
 * caused by concurrent pnpm operations on the shared content-addressable store.
 *
 * After install, a `.pnpm-store/` directory is created in the worktree root
 * and configured via `.npmrc` to isolate the worktree's pnpm store from the
 * project root's global store. This prevents future races when the agent
 * runs additional pnpm operations.
 *
 * @param worktreePath - Absolute path to the worktree.
 * @param projectRoot - Absolute path to the project root (for lock file).
 * @returns true if install succeeded, false otherwise.
 *
 * @task T9938
 */
export function installWorktreeDependencies(worktreePath: string, projectRoot: string): boolean {
  const pnpmLockPath = join(worktreePath, 'pnpm-lock.yaml');
  if (!existsSync(pnpmLockPath)) {
    // No lockfile — nothing to install.
    return false;
  }

  // Don't re-install if node_modules already exists (idempotent).
  if (existsSync(join(worktreePath, 'node_modules'))) {
    return true;
  }

  let releaseLock: (() => void) | null = null;
  try {
    releaseLock = acquirePnpmLock(projectRoot);

    // Configure per-worktree pnpm store to isolate from global store.
    // This prevents future races when agents run pnpm operations.
    configureWorktreePnpmStore(worktreePath);

    // --store-dir too: a tracked .npmrc cannot carry it (T13541).
    const storeDir = join(worktreePath, '.pnpm-store');
    execFileSync(
      'pnpm',
      ['install', '--frozen-lockfile', '--prefer-offline', '--store-dir', storeDir],
      {
        cwd: worktreePath,
        encoding: 'utf-8',
        timeout: PNPM_INSTALL_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[worktree] pnpm install failed for ${worktreePath}: ${message}\n`);
    return false;
  } finally {
    if (releaseLock) {
      releaseLock();
    }
  }
}

/**
 * What a worker runs when provisioning did not install dependencies (T13524).
 * It goes through the heavy queue and installs into the worktree's own store:
 * concurrent installs into the shared global store corrupt `.pnpm/` with
 * `@@`-prefixed directories (T9938, T13538), and deferral happens exactly when
 * many spawns are in flight.
 *
 * @param worktreePath - The worktree the command installs into.
 * @returns The shell command.
 * @task T13524
 * @task T13538
 */
export function workerInstallCommand(worktreePath: string): string {
  return (
    'cleo run --wait --class build -- pnpm install --frozen-lockfile --prefer-offline ' +
    `--store-dir ${shellQuote(join(worktreePath, '.pnpm-store'))}`
  );
}

/** POSIX single-quote one shell word, so a path with spaces or quotes stays one literal word. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Point the worktree's pnpm at its own store (`<worktree>/.pnpm-store`) via
 * `.npmrc`, keeping every other line of an existing `.npmrc`. Called at
 * provisioning whether or not the install runs now, so a worker that installs
 * later (deferred or `--no-install`) never touches the shared global store,
 * where concurrent installs corrupt `.pnpm/` (T9938, T13538). Best-effort.
 *
 * A TRACKED `.npmrc` is left alone: editing it would leave a dirty tracked
 * file the worker might commit. The worker's install command carries
 * `--store-dir` for that case.
 *
 * @param worktreePath - The worktree.
 * @returns The store directory configured, or `null` when `.npmrc` is tracked
 *   or could not be written.
 * @task T9938
 * @task T13538
 */
export function configureWorktreePnpmStore(worktreePath: string): string | null {
  const npmrcPath = join(worktreePath, '.npmrc');
  const storeDir = join(worktreePath, '.pnpm-store');
  const tracked = isNpmrcTracked(worktreePath);
  // Keep the store, and the untracked `.npmrc` naming it, out of `git status`
  // and `git add -A` (T14552): an untracked `.npmrc` made every finished
  // worktree fail the disposal proof. info/exclude lives in the COMMON .git,
  // so this also hides an untracked root `.npmrc` in the main checkout (a
  // per-machine file, often holding registry tokens); a tracked `.npmrc` is
  // never affected by an exclude, and is never edited here (T13541).
  excludeFromGit(worktreePath, tracked ? ['/.pnpm-store/'] : ['/.pnpm-store/', '/.npmrc']);
  if (tracked) return null;
  try {
    const kept = existsSync(npmrcPath)
      ? npmrcLinesWithoutStoreDir(readFileSync(npmrcPath, 'utf-8'))
      : [];
    const content = `${[...kept, `store-dir=${storeDir}`].join('\n')}\n`;
    writeFileSync(npmrcPath, content, 'utf-8');
    recordProvisionedNpmrc(worktreePath, content);
    return storeDir;
  } catch {
    return null;
  }
}

/** The non-blank lines of an `.npmrc` other than `store-dir`. */
function npmrcLinesWithoutStoreDir(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '' && !/^\s*store-dir\s*=/.test(line));
}

/** File in the worktree's own git admin dir holding the `.npmrc` bytes provisioning wrote (T14552). */
const PROVISIONED_NPMRC_RECORD = 'cleo-provisioned-npmrc';

/** The worktree's own git admin dir (`.git/worktrees/<name>`), or `null` when git fails. */
function worktreeGitDir(worktreePath: string): string | null {
  try {
    return execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-dir'],
      boundedExecOptions({
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    ).trim();
  } catch {
    return null;
  }
}

/**
 * Record the exact `.npmrc` bytes provisioning wrote, in the worktree's own
 * git admin dir (removed with the worktree, never in its tree), so the
 * disposal proof can later prove the file unchanged byte for byte whatever the
 * main checkout's configuration has become since. Best-effort: without a
 * record only the bare legacy file is proven.
 */
function recordProvisionedNpmrc(worktreePath: string, content: string): void {
  const gitDir = worktreeGitDir(worktreePath);
  if (gitDir === null) return;
  try {
    writeFileSync(join(gitDir, PROVISIONED_NPMRC_RECORD), content, 'utf-8');
  } catch {
    // Best-effort: an unrecorded `.npmrc` with seeded lines is simply kept.
  }
}

/**
 * Whether the worktree's `.npmrc` is byte-for-byte what provisioning wrote for
 * THIS worktree (T14552): the content recorded in its git admin dir when one
 * exists, else (a worktree provisioned before the record) the only content
 * provisioning could have written with nothing to keep,
 * `store-dir=<worktree>/.pnpm-store` and a newline. Never derived from the
 * main checkout's current configuration.
 *
 * Both files must be unlinked regular files (`lstat`, link count 1), and the
 * record must live outside the worktree's content: a symlinked or hardlinked
 * `.npmrc` (or record) can be edited through the link, so the two would change
 * together and unique configuration would pass as generated. Any of those, or
 * a read error, answers `false` (keep).
 */
function isProvisionedNpmrc(worktreePath: string): boolean {
  const soleRegularFile = (p: string): boolean => {
    const st = lstatSync(p);
    return st.isFile() && st.nlink === 1;
  };
  try {
    const npmrcPath = join(worktreePath, '.npmrc');
    if (!soleRegularFile(npmrcPath)) return false;
    const actual = readFileSync(npmrcPath);
    const gitDir = worktreeGitDir(worktreePath);
    const recordPath = gitDir === null ? null : join(gitDir, PROVISIONED_NPMRC_RECORD);
    if (recordPath === null || !existsSync(recordPath)) {
      return actual.equals(
        Buffer.from(`store-dir=${join(worktreePath, '.pnpm-store')}\n`, 'utf-8'),
      );
    }
    if (!soleRegularFile(recordPath)) return false;
    // Separator-aware containment on realpaths: `..cache/x` is INSIDE.
    const rel = relative(realpathSync(worktreePath), realpathSync(recordPath));
    const outside = isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
    if (!outside) return false;
    return actual.equals(readFileSync(recordPath));
  } catch {
    return false;
  }
}

/** Whether `s[start..end)` consists exclusively of lowercase ASCII hex digits (`0-9`, `a-f`). */
function isLowerHexRange(s: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

/** Whether `s` matches `^v\d+$` without regex allocation (T15113). */
function isVersionDir(s: string): boolean {
  if (s.length < 2 || s.charCodeAt(0) !== 118) return false;
  for (let i = 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * A content-addressed file: sha512 as `<2 hex>/<126 hex>`, `-exec` when
 * executable (`-index.json`: pre-v10 index). Equivalent to
 * `/^[0-9a-f]{126}(-exec|-index\.json)?$/` without regex overhead (T15113).
 */
function isStoreFileName(s: string): boolean {
  const len = s.length;
  if (len === 126) return isLowerHexRange(s, 0, 126);
  if (len === 131) return s.endsWith('-exec') && isLowerHexRange(s, 0, 126);
  if (len === 137) return s.endsWith('-index.json') && isLowerHexRange(s, 0, 126);
  return false;
}

/**
 * A package index: `<2 hex>/<62 hex>-<package>@<version>.json`. Equivalent to
 * `/^[0-9a-f]{62}-[^/]+\.json$/` without regex overhead (T15113).
 */
function isStoreIndexName(s: string): boolean {
  const len = s.length;
  if (len < 69 || s.charCodeAt(62) !== 45 || !s.endsWith('.json')) return false;
  return isLowerHexRange(s, 0, 62) && !s.includes('/', 63);
}

/** Whether `s` is a non-empty lowercase hex string (`^[0-9a-f]+$`). */
function isLowerHexNonEmpty(s: string): boolean {
  return s.length > 0 && isLowerHexRange(s, 0, s.length);
}

/** Bounded shard-read concurrency inside {@link readPnpmStoreProvisioning}. */
const PNPM_SHARD_CONCURRENCY = 8;

/**
 * Whether `<worktree>/.pnpm-store` is a real directory laid out as a pnpm
 * content-addressed store and nothing else (T14552). EVERY entry under it is
 * attributed, or the answer is `false` (keep):
 *
 * - only `v<N>/` version directories at the root;
 * - inside one, only `files/`, `index/`, `projects/` and `tmp/` directories;
 * - `files/<2 hex>/<126 hex>[-exec]` and `index/<2 hex>/<62 hex>-<pkg>.json`
 *   regular files (never symlinks), in `<2 hex>` directories;
 * - `projects/` holding only hex-named symlinks (pnpm's project registry;
 *   removing a symlink never touches its target);
 * - `tmp/` empty (an unfinished extraction is not attributable).
 *
 * A symlink or file in place of the store, any other name, a nested directory
 * where a file belongs, or a read error fails.
 *
 * The walk is written once over its directory reads (T15084): it yields each
 * directory and receives its entries, or `null` when the read failed.
 * {@link isPnpmStoreDir} answers it with blocking reads, {@link readPnpmStoreProvisioning}
 * with non-blocking bounded-concurrency shard reads (T15113).
 * Every type comes from a directory read (`withFileTypes`, never following a
 * symlink), including the store's own, read from the worktree root (T15016:
 * a 2 GB store holds ~56k files, and an lstat each cost ~2 s per worktree).
 * Regular files, not symlinks; a hardlink is allowed: pnpm hardlinks store
 * files into node_modules, and removing one name of a content-addressed file
 * loses nothing.
 */
function* pnpmStoreWalk(worktreePath: string): Generator<string, boolean, Dirent[] | null> {
  const store = (yield worktreePath)?.find((e) => e.name === '.pnpm-store');
  // The store itself is a real directory, never a symlink or a file.
  if (store === undefined || !store.isDirectory()) return false;
  const root = join(worktreePath, '.pnpm-store');
  const versions = yield root;
  if (versions === null) return false;
  for (const v of versions) {
    if (!isVersionDir(v.name) || !v.isDirectory()) return false;
    const sections = yield join(root, v.name);
    if (sections === null) return false;
    for (const s of sections) {
      if (!s.isDirectory()) return false;
      const dir = join(root, v.name, s.name);
      const inner = yield dir;
      if (inner === null) return false;
      if (s.name === 'files' || s.name === 'index') {
        const checkName = s.name === 'files' ? isStoreFileName : isStoreIndexName;
        for (const shard of inner) {
          if (shard.name.length !== 2 || !isLowerHexRange(shard.name, 0, 2) || !shard.isDirectory())
            return false;
          const files = yield join(dir, shard.name);
          if (files === null || !files.every((f) => checkName(f.name) && f.isFile())) return false;
        }
      } else if (s.name === 'projects') {
        if (!inner.every((e) => isLowerHexNonEmpty(e.name) && e.isSymbolicLink())) return false;
      } else if (s.name !== 'tmp' || inner.length !== 0) {
        return false;
      }
    }
  }
  return true;
}

/** {@link pnpmStoreWalk} with blocking directory reads. */
function isPnpmStoreDir(worktreePath: string): boolean {
  const walk = pnpmStoreWalk(worktreePath);
  let step = walk.next();
  while (!step.done) {
    let read: Dirent[] | null;
    try {
      read = readdirSync(step.value, { withFileTypes: true });
    } catch {
      read = null;
    }
    step = walk.next(read);
  }
  return step.value;
}

/**
 * Whether `<worktree>/.pnpm-store` is a real pnpm store directory and nothing
 * else: {@link pnpmProvisioningProbe}'s store answer, walked with non-blocking
 * bounded-concurrency directory reads so a listing can validate shard
 * directories without serial stalls or regex overhead (T15084, T15113). Pass it
 * back as the probe's `store` argument.
 *
 * @param worktreePath - The worktree root.
 * @returns The same answer the probe computes for itself.
 * @task T15084
 * @task T15113
 */
export async function readPnpmStoreProvisioning(worktreePath: string): Promise<boolean> {
  const top = await readdir(worktreePath, { withFileTypes: true }).catch(() => null);
  const store = top?.find((e) => e.name === '.pnpm-store');
  if (store === undefined || !store.isDirectory()) return false;
  const root = join(worktreePath, '.pnpm-store');
  const versions = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (versions === null) return false;
  const shards: Array<{ readonly dir: string; readonly checkName: (name: string) => boolean }> = [];
  for (const v of versions) {
    if (!isVersionDir(v.name) || !v.isDirectory()) return false;
    const sections = await readdir(join(root, v.name), { withFileTypes: true }).catch(() => null);
    if (sections === null) return false;
    for (const s of sections) {
      if (!s.isDirectory()) return false;
      const dir = join(root, v.name, s.name);
      const inner = await readdir(dir, { withFileTypes: true }).catch(() => null);
      if (inner === null) return false;
      if (s.name === 'files' || s.name === 'index') {
        const checkName = s.name === 'files' ? isStoreFileName : isStoreIndexName;
        for (const shard of inner) {
          if (shard.name.length !== 2 || !isLowerHexRange(shard.name, 0, 2) || !shard.isDirectory())
            return false;
          shards.push({ dir: join(dir, shard.name), checkName });
        }
      } else if (s.name === 'projects') {
        if (!inner.every((e) => isLowerHexNonEmpty(e.name) && e.isSymbolicLink())) return false;
      } else if (s.name !== 'tmp' || inner.length !== 0) {
        return false;
      }
    }
  }
  let valid = true;
  let index = 0;
  const worker = async (): Promise<void> => {
    while (valid && index < shards.length) {
      const next = shards[index++];
      if (next === undefined) return;
      const files = await readdir(next.dir, { withFileTypes: true }).catch(() => null);
      if (files === null || !files.every((f) => next.checkName(f.name) && f.isFile())) {
        valid = false;
        return;
      }
    }
  };
  const limit = Math.min(PNPM_SHARD_CONCURRENCY, shards.length);
  await Promise.all(Array.from({ length: limit }, worker));
  return valid;
}

/**
 * A probe answering whether a worktree path is pnpm provisioning CLEO
 * regenerates on demand, so removing it loses nothing (T14552): anything
 * inside `.pnpm-store/` when that is a real pnpm store directory
 * ({@link isPnpmStoreDir}, checked once per probe), and a root `.npmrc`
 * byte-for-byte what provisioning wrote for this worktree. Everything else,
 * including a regular file named `.pnpm-store` and an edited `.npmrc`, stays
 * strict.
 *
 * @param worktreePath - The worktree root.
 * @param storeRead - The store answer a listing read ahead ({@link readPnpmStoreProvisioning}, T15084); walked now when omitted.
 * @returns A predicate over paths relative to the worktree root, `/`-separated.
 * @task T14552
 */
export function pnpmProvisioningProbe(
  worktreePath: string,
  storeRead?: boolean,
): (rel: string) => boolean {
  let store: boolean | undefined = storeRead;
  let npmrc: boolean | undefined;
  return (rel) => {
    if (rel === '.pnpm-store' || rel.startsWith('.pnpm-store/')) {
      store ??= isPnpmStoreDir(worktreePath);
      return store;
    }
    if (rel !== '.npmrc') return false;
    npmrc ??= isProvisionedNpmrc(worktreePath);
    return npmrc;
  };
}

/**
 * Whether the worktree's `.npmrc` is tracked by git (`git ls-files
 * --error-unmatch`): then it cannot carry the worktree's `store-dir`.
 *
 * @param worktreePath - The worktree.
 * @returns `true` when tracked; `false` when untracked, absent, or git fails.
 * @task T13538
 * @task T13541
 */
export function isNpmrcTracked(worktreePath: string): boolean {
  try {
    execFileSync(
      'git',
      ['ls-files', '--error-unmatch', '.npmrc'],
      boundedExecOptions({
        cwd: worktreePath,
        stdio: 'pipe',
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Append patterns to the repository's `info/exclude` (from `git rev-parse
 * --git-path info/exclude`), never to a tracked `.gitignore`. Idempotent and
 * best-effort.
 *
 * @param cwd - A directory inside the worktree.
 * @param patterns - Root-anchored patterns to exclude.
 * @task T13538
 */
export function excludeFromGit(cwd: string, patterns: readonly string[]): void {
  try {
    const rel = execFileSync(
      'git',
      ['rev-parse', '--git-path', 'info/exclude'],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    ).trim();
    const excludePath = isAbsolute(rel) ? rel : join(cwd, rel);
    const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf-8') : '';
    const have = new Set(current.split('\n').map((l) => l.trim()));
    const missing = patterns.filter((p) => !have.has(p));
    if (missing.length === 0) return;
    mkdirSync(dirname(excludePath), { recursive: true });
    const sep = current === '' || current.endsWith('\n') ? '' : '\n';
    writeFileSync(excludePath, `${current}${sep}${missing.join('\n')}\n`, 'utf-8');
  } catch {
    // Best-effort: an unexcluded store is visible, not harmful.
  }
}
