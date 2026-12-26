/**
 * Durable review records for reviewers without a mailbox (T14925).
 *
 * A subagent reviewer that writes its verdict to a temp file loses it at the next reboot.
 * `cleo review add <task|pr> --verdict met|unmet --head <sha> --file <path>` records the verdict
 * as a task audit row (`review.record`) in the project store and the file's bytes as a blob
 * attachment on the task, so both survive a reboot. `cleo review check` lists the records next to
 * the per-criterion verdicts; a record never counts toward a merge (a counted verdict still needs
 * `cleo review verdict` against the review packet).
 *
 * @task T14925
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { BlobAttachment, ReviewRecord } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { resolveReviewer } from './review-verdict.js';

/** The audit action a review record is written under. */
export const REVIEW_RECORD_ACTION = 'review.record';

/** The label on the blob attachment that holds a review record's file. */
export const REVIEW_RECORD_LABEL = 'review-record';

/** What {@link addReviewRecord} records. */
export interface ReviewRecordInput {
  /** The task the review is about. */
  taskId: string;
  /** The PR, when the review is about one PR of the task. */
  prNumber?: number;
  /** The reviewer's overall verdict. */
  verdict: 'met' | 'unmet';
  /** The commit the reviewer judged (7 to 40 hex characters). */
  headSha: string;
  /** Path of the review the reviewer wrote. */
  filePath: string;
}

const HEAD_SHA = /^[0-9a-f]{7,40}$/;

/**
 * Record a reviewer's verdict with the commit it judged and the review file it wrote (T14925).
 * The file's bytes are stored as a blob attachment on the task and must read back before the
 * audit row is written, so the record never names bytes the store does not hold.
 *
 * @param projectRoot - Project root.
 * @param input - The record.
 * @param opts - The reviewer's environment (session binding, `CLEO_AGENT_ID`).
 * @returns The stored record.
 * @throws CleoError when the head is not a commit sha, the file is unreadable or empty, the task
 *   is unknown, the reviewer has no bound session, or the stored bytes do not read back.
 */
export async function addReviewRecord(
  projectRoot: string,
  input: ReviewRecordInput,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<ReviewRecord> {
  const headSha = input.headSha.trim().toLowerCase();
  if (!HEAD_SHA.test(headSha)) {
    // @sync-invariant none:input-shape a head that is not a commit sha is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `--head ${input.headSha} is not a commit sha (7 to 40 hex characters)`,
      { fix: 'Pass the commit you reviewed, e.g. `--head $(git rev-parse HEAD)`.' },
    );
  }
  const path = resolve(input.filePath);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    // @sync-invariant none:input-shape an unreadable review file is refused before anything is written
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `The review file ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      { fix: 'Write the review to a file and pass its path with --file.' },
    );
  }
  if (bytes.length === 0) {
    // @sync-invariant none:input-shape an empty review file is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `The review file ${path} is empty`, {
      fix: 'Write what you reviewed and why you reached the verdict into the file.',
    });
  }
  const env = opts.env ?? process.env;
  const reviewer = await resolveReviewer(projectRoot, env);

  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  if ((await accessor.loadSingleTask(input.taskId)) === null) {
    // @sync-invariant none:input-shape an unknown task is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `Task ${input.taskId} not found`, {
      fix: 'cleo find "<title words>" --include-archive',
    });
  }

  const digest = createHash('sha256').update(bytes).digest('hex');
  const store = createAttachmentStore();
  const attachment: Omit<BlobAttachment, 'sha256'> = {
    kind: 'blob',
    // Filled in by the store after hashing.
    storageKey: '',
    mime: 'text/plain',
    size: bytes.length,
    description: `Review of ${input.taskId}${input.prNumber !== undefined ? ` on PR #${input.prNumber}` : ''} at ${headSha.slice(0, 7)}: ${input.verdict} (${basename(path)})`,
    labels: [REVIEW_RECORD_LABEL],
  };
  const stored = await store.put(
    bytes,
    attachment,
    'task',
    input.taskId,
    reviewer.agentId,
    projectRoot,
  );
  const held = await store.get(digest, projectRoot);
  if (held === null || createHash('sha256').update(held.bytes).digest('hex') !== digest) {
    // @sync-invariant none:local-only the blob read-back failed; the audit row is not written
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `The review file ${path} was stored but did not read back from the attachment store`,
      {
        fix: 'Run `cleo docs doctor` to check the attachment store, then record the review again.',
      },
    );
  }

  const record: ReviewRecord = {
    id: randomUUID(),
    taskId: input.taskId,
    ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    headSha,
    verdict: input.verdict,
    file: { path, sha256: digest, size: bytes.length, attachmentId: stored.id },
    reviewer,
    createdAt: new Date().toISOString(),
  };
  await accessor.appendLog({
    action: REVIEW_RECORD_ACTION,
    taskId: input.taskId,
    actor: reviewer.agentId,
    sessionId: reviewer.sessionId,
    timestamp: record.createdAt,
    details: record,
  });
  return record;
}

function isRecord(v: unknown): v is ReviewRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  const file = r['file'] as Record<string, unknown> | null | undefined;
  return (
    typeof r['id'] === 'string' &&
    typeof r['taskId'] === 'string' &&
    typeof r['headSha'] === 'string' &&
    (r['verdict'] === 'met' || r['verdict'] === 'unmet') &&
    typeof file === 'object' &&
    file !== null &&
    typeof file['sha256'] === 'string' &&
    typeof r['createdAt'] === 'string'
  );
}

/**
 * The review records of one task, oldest first (T14925). With a PR, only the records about that PR
 * and the records about the task as a whole.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param prNumber - Narrow to records about this PR (plus task-wide records).
 * @returns The records.
 */
export async function reviewRecordsFor(
  projectRoot: string,
  taskId: string,
  prNumber?: number,
): Promise<ReviewRecord[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const rows = await (await getTaskAccessor(projectRoot)).queryAuditLog({
    taskIds: [taskId],
    actions: [REVIEW_RECORD_ACTION],
    limit: Number.MAX_SAFE_INTEGER,
  });
  const records: ReviewRecord[] = [];
  for (const row of rows) {
    let v: unknown;
    try {
      v = JSON.parse(row.detailsJson ?? 'null');
    } catch {
      continue;
    }
    if (!isRecord(v) || v.taskId !== taskId) continue;
    if (prNumber !== undefined && v.prNumber !== undefined && v.prNumber !== prNumber) continue;
    records.push(v);
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
