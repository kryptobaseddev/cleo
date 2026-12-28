/**
 * The in-use probe core hands the disposal engine (T13924): a CLEO task lock
 * record for the worktree's task means an agent may still be working in it.
 *
 * Its own module (T14274): the listing classifies through it and prune
 * disposes through it, and prune already imports the listing.
 *
 * @module
 * @task T14274
 */

import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DisposeWorktreeOptions } from '@cleocode/contracts';
import { computeProjectHash } from '@cleocode/paths';
import {
  AGENT_LEASE_MAX_LIFETIME_MS,
  readAgentLeasesForCleanup,
} from '../resources/agent-lease.js';

/**
 * The in-use probe for one worktree's task. A worktree no task owns has no
 * task lock to show use, so when its path is given it is probed for process
 * use instead ({@link worktreeProcessUse}, T14627).
 *
 * @param readLock - The worktree package's lock reader (callers load it statically or lazily).
 * @param projectRoot - Project whose lock records are read.
 * @param taskId - The worktree's task, or `null`.
 * @param worktreePath - The worktree, probed for process use when `taskId` is `null`.
 * @returns The probe, or `undefined` when no task owns the worktree and no path is given.
 */
export function worktreeInUseProbe(
  readLock: typeof import('@cleocode/worktree').readWorktreeTaskLock,
  projectRoot: string,
  taskId: string | null,
  worktreePath?: string,
): (() => string | null) | undefined {
  if (taskId === null) {
    return worktreePath === undefined ? undefined : () => worktreeProcessUse(worktreePath);
  }
  return () =>
    readLock(computeProjectHash(projectRoot), taskId) !== null ? 'task lock held' : null;
}

/** Canonical paths for process/worker ownership comparisons. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether canonical `path` is canonical `root` or inside it (separator-aware). */
function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part));
}

/** Whether a path is this worktree or a directory inside it. */
function inside(root: string, path: string): boolean {
  return within(canonical(root), canonical(path));
}

/**
 * Retain every lsof warning except a complete mount warning proven to concern
 * another device mounted outside every probed path (e.g. an unreachable Time
 * Machine smbfs mount). A mount at or inside a probed path is kept: lsof could
 * not inspect it, so the listing of that tree is incomplete. Shared with
 * repair-store's handle probe; it lives here so the worktree probe adds no
 * module to the CLI startup graph (T14677).
 * @param stderr - lsof stderr.
 * @param paths - Probed paths; a warning for any of their devices is kept.
 * @param diagnostics - Receives one line per dropped unrelated warning.
 * @returns The warnings that still make the probe incomplete, trimmed.
 */
export function macProbeWarnings(
  stderr: string,
  paths: readonly string[],
  diagnostics: string[],
): string {
  // Darwin dev_t is 32 bits; lsof renders mount-table devices as unsigned hexadecimal.
  const devices = new Set(
    paths.map((path) => BigInt.asUintN(32, statSync(path, { bigint: true }).dev)),
  );
  const roots = paths.map(canonical);
  // Resolve the mount's parent, never the unreachable mount point itself.
  const nested = (mount: string): boolean => {
    const point = resolve(canonical(dirname(mount)), basename(mount));
    return roots.some((root) => within(root, point));
  };
  return stderr
    .replace(
      /^lsof: WARNING: can't (?:l?stat)\(\) \S+ file system (.+)\r?\n[ \t]+Output information may be incomplete\.\r?\n[ \t]+assuming "dev=(?:0x)?([0-9a-fA-F]+)" from mount table(?:\r?\n|$)/gm,
      (warning: string, mount: string, device: string) => {
        if (devices.has(BigInt(`0x${device}`)) || nested(mount)) return warning;
        const message = `Unrelated filesystem warning (device 0x${device}): ${warning.trim()}`;
        if (!diagnostics.includes(message)) diagnostics.push(message);
        return '';
      },
    )
    .trim();
}

/**
 * Prove no process has a cwd or open file in a worktree. A missing tool,
 * restricted listing, warning, timeout or failed probe keeps the worktree,
 * except a complete mount warning about another device (T14677), which is
 * dropped. lsof's documented empty-match exit is 1 with empty stdout.
 * @param worktreePath - Directory whose complete tree is checked.
 * @returns The reason to keep it, or null for a successful empty listing.
 */
export function worktreeProcessUse(worktreePath: string): string | null {
  const options: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  if (process.getuid?.() !== 0) {
    const help = spawnSync('lsof', ['-h'], options);
    if (
      help.error ||
      help.signal ||
      !`${help.stdout}${help.stderr}`.includes('Anyone can list all files')
    ) {
      return 'process usage probe unavailable: lsof cannot prove unrestricted process visibility';
    }
  }
  const result = spawnSync(
    'lsof',
    ['-nP', '+w', '-Fpn', '-x', 'f', '+D', canonical(worktreePath)],
    options,
  );
  if (result.error || result.signal || (result.status !== 0 && result.status !== 1)) {
    const cause =
      result.error?.message ??
      (result.signal ? `killed by ${result.signal}` : `exit ${result.status}`);
    return `process usage probe unavailable: lsof failed (${cause})`;
  }
  // A mount warning for another device (an unreachable backup mount) says
  // nothing about this tree; any other stderr leaves the listing incomplete.
  let warnings: string;
  try {
    warnings = macProbeWarnings(result.stderr, [canonical(worktreePath)], []);
  } catch {
    warnings = result.stderr.trim();
  }
  if (warnings !== '') {
    return `process usage probe incomplete: lsof warned (${warnings.split('\n')[0]?.trim()})`;
  }
  if (result.stdout.trim() !== '') return 'a process has its cwd or an open file in the worktree';
  return result.status === 1 ? null : 'process usage probe returned an inconclusive empty success';
}

/**
 * The canonical worker reports CLEO ingested, by checkout (T14688): for a
 * worktree path, the `reportDigest` of every worker record whose worktree it
 * is and which stored a report. Core stores a report only once it is valid,
 * complete and manifest-backed, so a rejected, partial or never-read report
 * has no digest here and its `temp/` copy keeps the worktree. Read once per
 * run. Fail-closed: a foreign project or an unreadable store yields none.
 *
 * A worker report `cleo worktree preserve-reports` stored as a blob on the
 * checkout's task counts as well, but only while the file still hashes to
 * the stored bytes (T14694).
 *
 * With no candidate checkout the store is never opened (T14687): the lazy
 * census calls this from a detached child for every registered project, and
 * an open there held the project store while the foreground commands that
 * spawned it waited on it (the compiled-CLI probe test went from 5 s to 64 s).
 *
 * @param projectRoot - Owning project.
 * @param candidates - Checkouts the caller will prove; empty opens nothing.
 * @returns A lookup for {@link DisposeWorktreeOptions.ingestedReportDigests}.
 * @task T14688
 */
export async function ingestedWorkerReports(
  projectRoot: string,
  candidates: readonly string[],
): Promise<(worktreePath: string) => string[]> {
  const none = (): string[] => [];
  if (candidates.length === 0) return none;
  // T15113: only open the store when at least one candidate checkout actually
  // has a scratch worker report on disk; avoids unnecessary getDb() / healClock
  // opens on `cleo worktree list`.
  const { readWorkerReport } = await import('@cleocode/worktree');
  const withReport = candidates.filter((path) => readWorkerReport(path) !== null);
  if (withReport.length === 0) return none;
  try {
    const { isOwnProjectStore } = await import('./own-project.js');
    if (!isOwnProjectStore(projectRoot)) return none;
  } catch {
    return none;
  }
  const byPath = new Map<string, string[]>();
  try {
    // T15113: read persisted worker report digests through the read-only
    // snapshot chokepoint when cleo.db exists on disk, avoiding sqlite.js /
    // getDb() / healClock on `cleo worktree list`.
    let readFromSnapshot = false;
    try {
      const { existsSync } = await import('node:fs');
      const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');
      const dbPath = resolveDualScopeDbPath('project', projectRoot);
      if (existsSync(dbPath)) {
        const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
        const snap = openCleoDbSnapshot(dbPath, { readOnly: true });
        try {
          const rows = snap.db
            .prepare(
              "SELECT metadata_json AS metadataJson FROM main.tasks_agent_instances WHERE agent_type = 'executor' AND metadata_json LIKE '%\"report\"%'",
            )
            .all() as Array<{ metadataJson: string | null }>;
          for (const row of rows) {
            if (!row.metadataJson) continue;
            const parsed = JSON.parse(row.metadataJson) as {
              kind?: unknown;
              worktree?: unknown;
              report?: { reportDigest?: unknown };
            };
            if (
              parsed.kind === 'worker' &&
              typeof parsed.worktree === 'string' &&
              typeof parsed.report?.reportDigest === 'string'
            ) {
              const key = canonical(parsed.worktree);
              byPath.set(key, [...(byPath.get(key) ?? []), parsed.report.reportDigest]);
            }
          }
          readFromSnapshot = true;
        } finally {
          snap.close();
        }
      }
    } catch {
      byPath.clear();
    }
    if (!readFromSnapshot) {
      const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
      for (const worker of await listWorkerRecords(projectRoot)) {
        if (!worker.report) continue;
        const key = canonical(worker.worktree);
        byPath.set(key, [...(byPath.get(key) ?? []), worker.report.reportDigest]);
      }
    }
  } catch {
    byPath.clear();
  }
  // T14694: a report `cleo worktree preserve-reports` stored on its task counts too.
  let preserved: (worktreePath: string) => string[] = none;
  try {
    const { preservedWorkerReports } = await import('./preserve-reports.js');
    preserved = await preservedWorkerReports(projectRoot, withReport);
  } catch {
    preserved = none;
  }
  return (worktreePath) => [
    ...(byPath.get(canonical(worktreePath)) ?? []),
    ...preserved(worktreePath),
  ];
}

/**
 * The reaper's separate proof of inactivity. Task locks identify a spawner,
 * so they are never worker liveness evidence. Open worker records, live
 * session leases, or any unreadable source keep the checkout.
 * Foreign stores use only immutable snapshots: a nonempty WAL or any open
 * executor leaves liveness unknown and keeps the checkout. Snapshot close
 * rejects main-file changes, including checkpoints between the WAL stats.
 * @param projectRoot - Owning project.
 * @param taskId - Terminal task that owns the checkout.
 * @param worktreePath - Checkout to protect.
 * @returns A fail-closed callback for the one disposal engine.
 */
export async function worktreeReaperInUseProbe(
  projectRoot: string,
  taskId: string,
  worktreePath: string,
): Promise<NonNullable<DisposeWorktreeOptions['inUse']>> {
  const { isOwnProjectStore } = await import('./own-project.js');
  let foreignWorkerUse: NonNullable<DisposeWorktreeOptions['inUse']> | undefined;
  if (isOwnProjectStore(projectRoot)) {
    try {
      const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
      const workers = await listWorkerRecords(projectRoot, true);
      if (
        workers.some(
          (worker) =>
            worker.stoppedAt === null &&
            (worker.taskId === taskId || inside(worktreePath, worker.worktree)),
        )
      ) {
        return () => 'a worker record has not been closed';
      }
    } catch {
      return () => 'worker record probe unavailable';
    }
  } else {
    const { worktreeScope } = await import('../project-scope.js');
    const { openProjectTasksReadOnly } = await import('../store/sqlite.js');
    foreignWorkerUse = () =>
      worktreeScope.run(
        { worktreeRoot: projectRoot, projectHash: computeProjectHash(projectRoot) },
        () => {
          try {
            const snapshot = openProjectTasksReadOnly(projectRoot);
            if (snapshot === null) return 'unknown (foreign project)';
            try {
              if (statSync(`${snapshot.path}-wal`, { throwIfNoEntry: false })?.size)
                return 'unknown (foreign project)';
              // Only an executor-free foreign snapshot proves worker inactivity.
              const open = snapshot.db
                .prepare(
                  "SELECT 1 FROM main.tasks_agent_instances WHERE agent_type = 'executor' AND stopped_at IS NULL LIMIT 1",
                )
                .get();
              if (
                open !== undefined ||
                statSync(`${snapshot.path}-wal`, { throwIfNoEntry: false })?.size
              )
                return 'unknown (foreign project)';
            } finally {
              snapshot.close();
            }
          } catch {
            return 'unknown (foreign project)';
          }
          return null;
        },
      );
  }
  return () => {
    const foreign = foreignWorkerUse?.();
    if (foreign) return foreign;
    try {
      const now = Date.now();
      const leases = readAgentLeasesForCleanup();
      if (
        leases.some(
          (lease) =>
            ((lease.taskId === taskId && canonical(lease.projectRoot) === canonical(projectRoot)) ||
              inside(worktreePath, lease.projectRoot)) &&
            Math.min(lease.expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS) > now,
        )
      )
        return 'an agent-session lease is still live';
    } catch {
      return 'agent-session lease probe unavailable';
    }
    return worktreeProcessUse(worktreePath);
  };
}
