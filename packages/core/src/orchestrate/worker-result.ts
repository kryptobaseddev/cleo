/**
 * A worker's own final report, stored on its record before it exits (T16367).
 *
 * Mail tells the lead; the record is where the result stays readable without it.
 *
 * @task T16367
 */

import type { EngineResult } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { readManifestEntries } from '../memory/pipeline-manifest-sqlite.js';
import { parseReturnMessage } from '../validation/protocol-common.js';
import { saveWorkerResult, type WorkerExitStatus, type WorkerRecord } from './worker-records.js';
import { checkWorkerReport } from './worker-report.js';

/** What {@link storeWorkerResult} stored. */
export interface StoredWorkerResult {
  /** The worker's record with its result. */
  record: WorkerRecord;
  /** `false` when the same report was already stored. */
  stored: boolean;
}

/**
 * Check a worker's report and store it as its final result.
 *
 * @param sessionId - The worker's own CLEO session, or `null` when the caller has none.
 * @param text - The Return Format Contract block.
 * @param cwd - Project root.
 * @returns The record, or the refusal with its fix. A refusal stores nothing.
 * @example
 * ```ts
 * const result = await storeWorkerResult(sessionId, report, projectRoot);
 * ```
 * @task T16367
 */
export async function storeWorkerResult(
  sessionId: string | null,
  text: string,
  cwd: string,
): Promise<EngineResult<StoredWorkerResult>> {
  const check = checkWorkerReport(text);
  if (!check.ok) {
    // @sync-invariant none:input-shape the report must satisfy the existing proof and length contract
    return engineError(check.code, check.message, { fix: check.fix, exitCode: check.exitCode });
  }
  const parsed = parseReturnMessage(text);
  const status: WorkerExitStatus =
    parsed?.status === 'partial' || parsed?.status === 'blocked' ? parsed.status : 'complete';
  const manifestId = parsed?.entryId && parsed.entryId !== 'none' ? parsed.entryId : undefined;
  const [entry] =
    status === 'complete' && manifestId ? await readManifestEntries(cwd, manifestId) : [];
  const backedTasks =
    status === 'complete'
      ? entry?.status === 'completed'
        ? (entry.linked_tasks ?? [])
        : []
      : null;
  const saved = sessionId
    ? await saveWorkerResult(
        sessionId,
        {
          status,
          source: 'report',
          recordedAt: new Date().toISOString(),
          report: check.report,
          ...(manifestId ? { manifestId } : {}),
        },
        cwd,
        backedTasks,
      )
    : ({ kind: 'unknown' } as const);
  switch (saved.kind) {
    case 'saved':
      return engineSuccess({ record: saved.record, stored: saved.stored });
    case 'unbacked':
      // @sync-invariant none:local-only a complete result needs a completed manifest entry of its own task
      return engineError(
        'E_WORKER_RESULT_MANIFEST',
        `No completed manifest entry of ${saved.taskId} backs this complete report.`,
        {
          fix: `Append one with cleo manifest append --task ${saved.taskId} --status completed and name its id in the report, or report partial.`,
          exitCode: ExitCode.VALIDATION_ERROR,
        },
      );
    case 'conflict':
      // @sync-invariant none:local-only the first report of a worker is final
      return engineError(
        'E_WORKER_RESULT_FINAL',
        `${saved.record.taskId} already has a different final report from this worker.`,
        {
          fix: 'Leave the stored result as it is and tell your lead what changed.',
          exitCode: ExitCode.VALIDATION_ERROR,
        },
      );
    case 'unknown':
      // @sync-invariant none:local-only only a recorded worker can store its result
      return engineError('E_WORKER_RECORD_MISSING', 'This session has no worker record.', {
        fix: 'Run it from the worker that CLEO started. With orchestrate.leadWorker.v1 off only Orca workers have a record; return the report to your lead instead.',
        exitCode: ExitCode.NOT_FOUND,
      });
  }
}
