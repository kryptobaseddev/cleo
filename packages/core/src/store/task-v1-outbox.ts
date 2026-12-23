/**
 * Durable local outbound facts for the canonical CLEO to AgentMBX task/v1
 * projection. A stable request or caller-scoped retry identity allocates one
 * sender/task sequence and one sealed result; transport acceptance is recorded
 * separately so retry never mutates the ledger or allocates another sequence.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T14981
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TaskV1ResultMessage } from '@cleocode/contracts/task-v1.js';
import { bindTasksDomain } from './sqlite.js';
import { runWithWriteActorOp } from './sync/write-actor.js';
import { parseTaskV1Result } from './task-operation-results.js';
import { withWriteRetry } from './with-retry.js';

/** One durable outbound task fact. */
export interface TaskV1OutboxEntry {
  /** Stable dispatch request or caller-scoped retry identity. */
  requestId: string;
  /** Signed result to send or replay. */
  result: TaskV1ResultMessage;
  /** AgentMBX acceptance id, or null while delivery still needs retry. */
  sentMessageId: string | null;
}

/** Input for {@link TaskV1Outbox.enqueue}. */
export interface TaskV1OutboxEnqueueInput {
  /** Stable dispatch request or caller-scoped retry identity. */
  requestId: string;
  /** Bare sender mailbox. */
  sender: string;
  /** CLEO task id. */
  taskId: string;
  /** Build the complete result for an allocated sequence. */
  resultForSeq: (seq: number) => TaskV1ResultMessage;
  /** Persist the corresponding replay result in the same SQLite transaction. */
  commit?: (native: DatabaseSync | null, result: TaskV1ResultMessage) => void;
}

/** Durable sequence and delivery storage for local task/v1 projection. */
export interface TaskV1Outbox {
  /** Persist one fact, or return the identical fact already stored for this request. */
  enqueue(input: TaskV1OutboxEnqueueInput): Promise<TaskV1OutboxEntry>;
  /** Record AgentMBX acceptance without changing the fact. */
  markSent(requestId: string, messageId: string): Promise<void>;
  /** Read accepted-for-delivery facts that have no AgentMBX receipt yet. */
  pending(sender: string, limit?: number): Promise<readonly TaskV1OutboxEntry[]>;
}

interface OutboxRow {
  request_id: string;
  result_json: string;
  sent_message_id: string | null;
}

/** Create the local outbound store for one CLEO project. */
export function createTaskV1Outbox(projectRoot: string): TaskV1Outbox {
  return {
    async enqueue(input) {
      const { native } = await bindTasksDomain(projectRoot);
      for (let attempt = 0; attempt < 32; attempt += 1) {
        try {
          return await withWriteRetry(async () =>
            runWithWriteActorOp('tasks.task-v1-outbox', () => {
              const nested = native.isTransaction;
              native.exec(nested ? 'SAVEPOINT task_v1_outbox' : 'BEGIN IMMEDIATE');
              try {
                return (() => {
                  const existing = native
                    .prepare(
                      'SELECT request_id, result_json, sent_message_id FROM tasks_task_v1_outbox WHERE request_id = ?',
                    )
                    .get(input.requestId) as OutboxRow | undefined;
                  if (existing) {
                    const stored = parseTaskV1Result(existing.result_json);
                    input.commit?.(native, stored);
                    native.exec(nested ? 'RELEASE SAVEPOINT task_v1_outbox' : 'COMMIT');
                    return {
                      requestId: input.requestId,
                      result: stored,
                      sentMessageId: existing.sent_message_id,
                    };
                  }
                  const next = native
                    .prepare(
                      `SELECT COALESCE(MAX(seq), 0) + 1 AS seq
                     FROM tasks_task_v1_outbox WHERE sender = ? AND task_id = ?`,
                    )
                    .get(input.sender, input.taskId) as { seq: number };
                  const result = input.resultForSeq(next.seq);
                  const inserted = native
                    .prepare(
                      `INSERT INTO tasks_task_v1_outbox
                       (request_id, sender, task_id, seq, result_json, created_at)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(request_id) DO NOTHING`,
                    )
                    .run(
                      input.requestId,
                      input.sender,
                      input.taskId,
                      next.seq,
                      JSON.stringify(result),
                      new Date().toISOString(),
                    );
                  if (Number(inserted.changes) !== 1) {
                    throw new Error('task/v1 outbox request changed concurrently');
                  }
                  input.commit?.(native, result);
                  native.exec(nested ? 'RELEASE SAVEPOINT task_v1_outbox' : 'COMMIT');
                  return { requestId: input.requestId, result, sentMessageId: null };
                })();
              } catch (error) {
                if (nested) {
                  native.exec('ROLLBACK TO SAVEPOINT task_v1_outbox');
                  native.exec('RELEASE SAVEPOINT task_v1_outbox');
                } else if (native.isTransaction) {
                  native.exec('ROLLBACK');
                }
                throw error;
              }
            }),
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes('uq_tasks_task_v1_outbox_sender_task_seq')) throw error;
        }
      }
      // @sync-invariant none:local-only repeated contention is surfaced without changing the stored fact
      throw new Error('Could not allocate a task/v1 sender sequence after 32 attempts');
    },
    async markSent(requestId, messageId) {
      const { native } = await bindTasksDomain(projectRoot);
      await withWriteRetry(async () =>
        runWithWriteActorOp('tasks.task-v1-outbox', () =>
          native
            .prepare(
              `UPDATE tasks_task_v1_outbox SET sent_message_id = ?
               WHERE request_id = ? AND (sent_message_id IS NULL OR sent_message_id = ?)`,
            )
            .run(messageId, requestId, messageId),
        ),
      );
    },
    async pending(sender, limit = 50) {
      const { native } = await bindTasksDomain(projectRoot);
      const rows = native
        .prepare(
          `SELECT request_id, result_json, sent_message_id FROM tasks_task_v1_outbox
           WHERE sender = ? AND sent_message_id IS NULL
           ORDER BY created_at, task_id, seq LIMIT ?`,
        )
        .all(sender, Math.max(1, Math.min(500, Math.trunc(limit))));
      return rows.map((row) => ({
        requestId: String(row.request_id),
        result: parseTaskV1Result(String(row.result_json)),
        sentMessageId: row.sent_message_id === null ? null : String(row.sent_message_id),
      }));
    },
  };
}
