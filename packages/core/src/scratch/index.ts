/**
 * CLEO scratch API: the one way CLEO creates a temporary directory (T15068 · D11282).
 *
 * Every directory is made below {@link getCleoScratchRoot} (the per-platform
 * cache dir resolved by `@cleocode/paths`), never in `os.tmpdir()`. Beside each
 * directory `<root>/<name>/` sits its registry record `<root>/<name>.json`
 * naming the owner, purpose, process and expiry, so {@link sweepScratch} can
 * remove what a crashed or killed process left behind:
 *
 * - a record past its expiry, or whose process is gone on this host;
 * - a record whose directory is gone (a caller removed the directory itself);
 * - a directory or stray file with no record, once older than
 *   {@link SCRATCH_ORPHAN_GRACE_MS} (a crash between `mkdtemp` and the record).
 *
 * The first allocation in a process sweeps its root once, so leftovers never
 * accumulate even without a scheduled `cleo gc`.
 *
 * Gate 45 (`scripts/lint-no-raw-tmpdir.mjs`) refuses new raw `mkdtemp` and
 * `os.tmpdir()` calls outside this module.
 *
 * @task T15068
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getCleoScratchRoot } from '@cleocode/paths';

/** Default lifetime of a scratch directory before a sweep may remove it: 6 hours. */
export const DEFAULT_SCRATCH_TTL_MS = 6 * 60 * 60 * 1000;

/** Age after which an entry with no record (a crash mid-allocation) is removed: 1 hour. */
export const SCRATCH_ORPHAN_GRACE_MS = 60 * 60 * 1000;

const RECORD_SUFFIX = '.json';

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
  /** Git worktrees left in place: a sweep never deletes one (remove it with git). */
  heldWorktrees: string[];
  /** Removals that failed; never fatal. */
  errors: Array<{ path: string; reason: string }>;
  /** Echoes the option. */
  dryRun: boolean;
}

const sweptRoots = new Set<string>();

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'scratch'
  );
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readRecord(file: string): ScratchRecord | null {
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
  if (!sweptRoots.has(root)) {
    sweptRoots.add(root);
    try {
      sweepScratch({ root });
    } catch {
      // A sweep is housekeeping: it never fails the allocation.
    }
  }
  const dir = mkdtempSync(join(root, `${slug(options.owner)}-${slug(options.purpose)}-`));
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
  const recordFile = `${dir}${RECORD_SUFFIX}`;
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
  rmSync(`${dir}${RECORD_SUFFIX}`, { force: true });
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
  const isAlive = options.isAlive ?? pidAlive;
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
    if (name.endsWith(RECORD_SUFFIX)) {
      const dir = full.slice(0, -RECORD_SUFFIX.length);
      const record = readRecord(full);
      if (!names.has(name.slice(0, -RECORD_SUFFIX.length))) {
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
    if (names.has(`${name}${RECORD_SUFFIX}`) && readRecord(`${full}${RECORD_SUFFIX}`) !== null)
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
