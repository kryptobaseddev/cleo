/**
 * Preserve stray worker reports in CLEO (T14694).
 *
 * Workers that ran before CLEO stored report digests left
 * `temp/cleo-worker-report.txt` as the only copy of their report, so the
 * disposal proof keeps their worktrees ("worker report not ingested by
 * CLEO"). {@link preserveWorkerReports} stores each such file as a
 * content-addressed blob attachment on the task its worktree is named for;
 * {@link preservedWorkerReports} then proves, per checkout, that CLEO holds
 * the file's exact bytes, which the disposal proof accepts like an ingested
 * report digest. Nothing here deletes anything: disposal stays with
 * `cleo worktree prune`.
 *
 * @task T14694
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type {
  BlobAttachment,
  EngineResult,
  PreservedWorkerReport,
  PreserveWorkerReportsOpts,
  PreserveWorkerReportsResult,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { readWorkerReport, WORKER_REPORT_PATH } from '@cleocode/worktree';
import { createAttachmentStore } from '../store/attachment-store.js';
import { enumerateWorktrees, isPrimaryWorktree, resolvePrimaryWorktreePath } from './list.js';
import { taskIdFromWorktreeDir } from './sentinel-index.js';

/** Label every preserved worker report attachment carries. */
const WORKER_REPORT_LABEL = 'worker-report';

/** Canonical form of a path for lookups (realpath when it resolves). */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** sha256 hex digest of some bytes. */
function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Whether the task store has this task, in any status (done, cancelled and
 * archived tasks are valid owners). The attachment store does not check its
 * owner, so a ref to an unknown id would hide the report from every task.
 * A read error counts as unknown, so the worktree stays kept.
 */
async function taskKnown(projectRoot: string, taskId: string): Promise<boolean> {
  const { taskExists } = await import('../tasks/show.js');
  const result = await taskExists(projectRoot, taskId);
  return result.success && result.data.exists;
}

/**
 * Whether CLEO holds exactly these bytes for a task: a blob attachment with
 * this sha256, referenced by the task, whose stored bytes read back and hash
 * to it, and the task exists. Any failure is `null`, so the worktree stays kept.
 */
async function holdsReport(
  projectRoot: string,
  taskId: string,
  digest: string,
): Promise<string | null> {
  try {
    if (!(await taskKnown(projectRoot, taskId))) return null;
    const store = createAttachmentStore();
    const held = await store.get(digest, projectRoot);
    if (held === null || held.metadata.attachment.kind !== 'blob') return null;
    if (sha256(held.bytes) !== digest) return null;
    const refs = await store.listRefs(held.metadata.id, projectRoot);
    return refs.some((r) => r.ownerType === 'task' && r.ownerId === taskId)
      ? held.metadata.id
      : null;
  } catch {
    return null;
  }
}

/**
 * The worker reports CLEO holds as preserved attachments, by checkout: for
 * each candidate named for a task (`<worktrees>/<taskId>`), the sha256 of its
 * current `temp/cleo-worker-report.txt` when that task holds a blob of exactly
 * those bytes. A changed file hashes differently and is not listed, so the
 * disposal proof keeps the worktree. Fail-closed: a foreign project, or any
 * read error, yields none.
 *
 * @param projectRoot - Owning project (its store holds the attachments).
 * @param candidates - Checkouts the caller will prove; empty opens nothing.
 * @returns A lookup for `DisposeWorktreeOptions.ingestedReportDigests`.
 * @task T14694
 */
export async function preservedWorkerReports(
  projectRoot: string,
  candidates: readonly string[],
): Promise<(worktreePath: string) => string[]> {
  const byPath = new Map<string, string[]>();
  const none = (): string[] => [];
  if (candidates.length === 0) return none;
  try {
    // A foreign project's store is never opened (T14440).
    const { isOwnProjectStore } = await import('./own-project.js');
    if (!isOwnProjectStore(projectRoot)) return none;
  } catch {
    return none;
  }
  // T15113: pre-check whether any candidate's (taskId, digest) actually has an
  // attachment ref through a read-only snapshot so `cleo worktree list` never
  // triggers getDb()/healClock when no preserved report matches.
  const pending: Array<{
    readonly path: string;
    readonly taskId: string;
    readonly digest: string;
  }> = [];
  for (const path of candidates) {
    const taskId = taskIdFromWorktreeDir(path);
    const bytes = taskId === null ? null : readWorkerReport(path);
    if (taskId === null || bytes === null) continue;
    pending.push({ path, taskId, digest: sha256(bytes) });
  }
  if (pending.length === 0) return none;
  let verifyList = pending;
  try {
    const { existsSync } = await import('node:fs');
    const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');
    const dbPath = resolveDualScopeDbPath('project', projectRoot);
    if (existsSync(dbPath)) {
      const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
      const snap = openCleoDbSnapshot(dbPath, { readOnly: true });
      try {
        const stmt = snap.db.prepare(
          "SELECT 1 FROM main.attachments a JOIN main.attachment_refs r ON r.attachment_id = a.id WHERE a.sha256 = ? AND r.owner_type = 'task' AND r.owner_id = ? LIMIT 1",
        );
        verifyList = pending.filter((p) => stmt.get(p.digest, p.taskId) !== undefined);
      } finally {
        snap.close();
      }
    }
  } catch {
    // Unmigrated or mocked store: fall through to holdsReport().
  }
  for (const { path, taskId, digest } of verifyList) {
    if ((await holdsReport(projectRoot, taskId, digest)) !== null)
      byPath.set(canonical(path), [digest]);
  }
  return (worktreePath) => byPath.get(canonical(worktreePath)) ?? [];
}

/**
 * Store every worker report found in the project's worktrees as a blob
 * attachment on its task, keyed by task and worktree. Idempotent: a report
 * whose exact bytes the task already holds is reported `already-preserved`
 * and gains no second ref. A dry run writes nothing. Never deletes.
 *
 * @param opts - Project root, dry run and actor.
 * @returns What was preserved, already held or skipped, per worktree.
 * @task T14694
 */
export async function preserveWorkerReports(
  opts: PreserveWorkerReportsOpts,
): Promise<EngineResult<PreserveWorkerReportsResult>> {
  const { projectRoot } = opts;
  const dryRun = opts.dryRun === true;
  let paths: string[];
  try {
    const primary = resolvePrimaryWorktreePath(projectRoot);
    paths = enumerateWorktrees(projectRoot)
      .map((entry) => entry.path)
      .filter((p) => !isPrimaryWorktree(p, primary) && !isPrimaryWorktree(p, projectRoot));
  } catch (err) {
    // @sync-invariant none:local-only git enumeration failed before any write
    return engineError<PreserveWorkerReportsResult>(
      'E_GIT_FAILED',
      `Failed to enumerate worktrees: ${err instanceof Error ? err.message : String(err)}`,
      { fix: 'Run `git worktree list --porcelain` manually to diagnose.' },
    );
  }

  const store = createAttachmentStore();
  const reports: PreservedWorkerReport[] = [];
  for (const worktreePath of paths) {
    const bytes = readWorkerReport(worktreePath);
    if (bytes === null) continue;
    const taskId = taskIdFromWorktreeDir(worktreePath);
    const digest = sha256(bytes);
    const base = { worktreePath, taskId, sha256: digest, size: bytes.length };
    if (taskId === null) {
      reports.push({ ...base, status: 'skipped', reason: 'worktree directory names no task' });
      continue;
    }
    if (!(await taskKnown(projectRoot, taskId))) {
      reports.push({ ...base, status: 'skipped', reason: 'unknown task' });
      continue;
    }
    const heldId = await holdsReport(projectRoot, taskId, digest);
    if (heldId !== null) {
      reports.push({ ...base, status: 'already-preserved', attachmentId: heldId });
      continue;
    }
    // The blob row is content-addressed: identical bytes from another
    // worktree already stored keep that row's description, so name it here.
    let note: { note: string } | Record<string, never> = {};
    try {
      const existing = await store.getMetadata(digest, projectRoot);
      const described = existing?.attachment.description ?? '';
      if (existing !== null && !described.includes(worktreePath))
        note = {
          note: `identical bytes already stored (${described || existing.id}); its description does not name this worktree`,
        };
    } catch {
      note = {};
    }
    if (dryRun) {
      reports.push({ ...base, status: 'preserved', ...note });
      continue;
    }
    try {
      const attachment: Omit<BlobAttachment, 'sha256'> = {
        kind: 'blob',
        // Filled in by the store after hashing.
        storageKey: '',
        mime: 'text/plain',
        size: bytes.length,
        description: `Worker report ${WORKER_REPORT_PATH} from worktree ${worktreePath}`,
        labels: [WORKER_REPORT_LABEL],
      };
      await store.put(bytes, attachment, 'task', taskId, opts.actor, projectRoot);
      // Round-trip: the bytes must read back before the report counts as held.
      const storedId = await holdsReport(projectRoot, taskId, digest);
      reports.push(
        storedId !== null
          ? { ...base, status: 'preserved', attachmentId: storedId, ...note }
          : { ...base, status: 'skipped', reason: 'stored bytes did not read back' },
      );
    } catch (err) {
      reports.push({
        ...base,
        status: 'skipped',
        reason: `store failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const count = (status: PreservedWorkerReport['status']) =>
    reports.filter((r) => r.status === status).length;
  return engineSuccess({
    reports,
    preservedCount: count('preserved'),
    alreadyPreservedCount: count('already-preserved'),
    skippedCount: count('skipped'),
    dryRun,
  });
}
