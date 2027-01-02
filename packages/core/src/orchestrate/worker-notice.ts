/**
 * Tell the lead that a worker has ended, and how (T16372).
 *
 * The result itself is on the worker record; this message only points the lead to it. It is sent
 * from and to the lead's own mailbox, since the worker's may be gone, with one key per worker: a
 * repeat of a send whose answer was lost adds no second message.
 *
 * @task T16372
 */

import type { WorkerProof } from '@cleocode/contracts';
import {
  type AgentMbxClient,
  createAgentMbxClient,
  createProjectAgentMbxClient,
  sendWithRetry,
} from './agentmbx.js';
import {
  isWorkerNoticeOpen,
  saveWorkerEndStep,
  type WorkerNotice,
  type WorkerRecord,
} from './worker-records.js';

/** One proof line of the message. */
function proofLine({ command, exitCode, artifact }: WorkerProof): string {
  return `proof: ${command ? `${command} => exit ${exitCode}` : artifact}`;
}

/** The message: what the worker reported, or that it ended without a report. */
function noticeBody(record: WorkerRecord): string {
  const report = record.result?.report;
  const lines = report
    ? [
        `conclusion: ${report.conclusion}`,
        `blocker: ${report.blocker ?? 'none'}`,
        ...report.proof.map(proofLine),
      ]
    : ['It ended without a report; CLEO took this status from the task. Check the work.'];
  return [
    `The worker of ${record.taskId} has ended: ${record.result?.status}.`,
    ...lines,
    `Stored under ${record.recordId}: cleo orchestrate status ${record.taskId}`,
  ].join('\n');
}

/**
 * Send the lead the one message about a worker's end, or repeat an unconfirmed one.
 *
 * @param record - The stopped worker.
 * @param cwd - Project root.
 * @param client - AgentMBX adapter. Default: the real client.
 * @returns The stored notice, or `undefined` when this worker needs none.
 * @example
 * ```ts
 * const notice = await sendWorkerNotice(record, projectRoot);
 * ```
 * @task T16372
 */
export async function sendWorkerNotice(
  record: WorkerRecord,
  cwd: string,
  client: AgentMbxClient = createAgentMbxClient(),
): Promise<WorkerNotice | undefined> {
  const { leadMailbox, leadNotice: before } = record;
  if (!leadMailbox || !isWorkerNoticeOpen(record)) return before;
  // Stored before the send: a crash in between leaves it unconfirmed, never unknown.
  const pending: WorkerNotice = {
    state: 'unconfirmed',
    reason: 'No answer from AgentMBX was stored.',
    checks: (before?.checks ?? 0) + 1,
    checkedAt: new Date().toISOString(),
  };
  if (!(await saveWorkerEndStep(record.recordId, 'leadNotice', before, pending, cwd)))
    return before;
  const { outcome } = await sendWithRetry(await createProjectAgentMbxClient(cwd, client), {
    as: leadMailbox,
    to: leadMailbox,
    subject: `${record.taskId}: worker ended, ${record.result?.status}`,
    body: noticeBody(record),
    idempotencyKey: `cleo-worker-result:${record.recordId}`,
  });
  const { checks, checkedAt } = pending;
  const messageId = outcome.ok ? outcome.value.id : null;
  const notice: WorkerNotice = messageId
    ? { state: 'delivered', messageId, checks, checkedAt }
    : {
        ...pending,
        reason: outcome.ok ? 'AgentMBX returned no message id.' : outcome.warning,
      };
  await saveWorkerEndStep(record.recordId, 'leadNotice', pending, notice, cwd);
  return notice;
}
