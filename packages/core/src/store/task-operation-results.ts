import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  TaskV1Meta,
  TaskV1ResultMessage,
  TaskV1StoredResult,
} from '@cleocode/contracts/task-v1.js';
import { CleoError } from '../errors.js';
import { bindTasksDomain } from './sqlite.js';
import { runWithWriteActorOp } from './sync/write-actor.js';
import { withWriteRetry } from './with-retry.js';

/** Durable replay operations for one project store. */
export interface TaskV1ReplayStore {
  /** Read one unexpired result, or null when absent or expired. */
  get(key: string): Promise<{ fingerprint: string; result: TaskV1ResultMessage } | null>;
  /** Return whether a single-use grant has already been consumed. */
  getByGrantJti(jti: string): Promise<{ key: string; fingerprint: string } | null>;
  /** Atomically reserve a single-use grant before dispatch. */
  begin(result: TaskV1StoredResult): Promise<'started' | 'exists'>;
  /** Persist one result, refusing to overwrite a different operation with the same key. */
  put(result: TaskV1StoredResult): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTaskV1Meta(task: Record<string, unknown>): task is Record<string, unknown> & TaskV1Meta {
  return (
    task.v === 'task/v1' &&
    typeof task.op === 'string' &&
    [
      'claim',
      'release',
      'progress',
      'block',
      'unblock',
      'decompose',
      'handoff',
      'review_request',
      'verdict',
      'done',
    ].includes(task.op) &&
    (task.stage === 'intent' || task.stage === 'applied' || task.stage === 'refused') &&
    typeof task.task === 'string' &&
    typeof task.seq === 'number' &&
    Number.isSafeInteger(task.seq)
  );
}

/** Parse and validate one stored signed task/v1 result. */
export function parseTaskV1Result(value: string): TaskV1ResultMessage {
  const parsed = JSON.parse(value) as unknown;
  if (
    !isRecord(parsed) ||
    typeof parsed.body !== 'string' ||
    typeof parsed.subject !== 'string' ||
    typeof parsed.kind !== 'string' ||
    typeof parsed.needsReply !== 'boolean' ||
    typeof parsed.idempotencyKey !== 'string' ||
    !isRecord(parsed.metadata) ||
    !isRecord(parsed.metadata.task)
  ) {
    // @sync-invariant none:input-shape malformed stored JSON is rejected before replay
    throw new TypeError('stored task/v1 result is malformed');
  }
  const task = parsed.metadata.task;
  // @sync-invariant none:input-shape malformed stored metadata is rejected before replay
  if (!isTaskV1Meta(task)) throw new TypeError('stored task/v1 metadata is malformed');
  return {
    body: parsed.body,
    metadata: { task },
    subject: parsed.subject,
    kind: parsed.kind,
    needsReply: parsed.needsReply,
    idempotencyKey: parsed.idempotencyKey,
  };
}

async function writeResult(
  native: DatabaseSync,
  result: TaskV1StoredResult,
  conflict: 'nothing' | 'update',
): Promise<number> {
  try {
    return await withWriteRetry(async () =>
      runWithWriteActorOp('tasks.task-operation-result', () => {
        const write = native
          .prepare(
            `INSERT INTO tasks_task_operation_results
               (key, fingerprint, grant_jti, response_json, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ${
               conflict === 'update'
                 ? `ON CONFLICT(key) DO UPDATE SET
                     response_json = excluded.response_json,
                     expires_at = excluded.expires_at,
                     updated_at = excluded.updated_at
                   WHERE tasks_task_operation_results.fingerprint = excluded.fingerprint`
                 : 'ON CONFLICT(key) DO NOTHING'
             }`,
          )
          .run(
            result.key,
            result.fingerprint,
            result.grantJti,
            JSON.stringify(result.result),
            result.expiresAt,
            result.createdAt,
            result.updatedAt,
          );
        return Number(write.changes);
      }),
    );
  } catch (error) {
    if (
      isRecord(error) &&
      typeof error.message === 'string' &&
      error.message.includes('tasks_task_operation_results.grant_jti')
    ) {
      // @sync-invariant task.operation.idempotency-conflict a single-use grant cannot authorize two operations
      throw new CleoError(
        ExitCode.VERSION_CONFLICT,
        'The single-use mutation grant was already consumed',
        {
          codeName: 'E_TASK_AUTHORIZATION_REQUIRED',
          fix: 'Request a new grant bound to the intended task operation',
        },
      );
    }
    throw error;
  }
}

/** Create the canonical durable replay store for task/v1 operation results. */
export function createTaskV1ReplayStore(projectRoot: string): TaskV1ReplayStore {
  return {
    async get(key) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          'SELECT fingerprint, response_json, expires_at FROM tasks_task_operation_results WHERE key = ?',
        )
        .get(key) as { fingerprint: string; response_json: string; expires_at: string } | undefined;
      if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
      return { fingerprint: row.fingerprint, result: parseTaskV1Result(row.response_json) };
    },
    async getByGrantJti(jti) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare('SELECT key, fingerprint FROM tasks_task_operation_results WHERE grant_jti = ?')
        .get(jti) as { key: string; fingerprint: string } | undefined;
      return row ?? null;
    },
    async begin(result) {
      const { native } = await bindTasksDomain(projectRoot);
      const changed = await writeResult(native, result, 'nothing');
      if (changed === 1) return 'started';
      const existing = native
        .prepare('SELECT fingerprint FROM tasks_task_operation_results WHERE key = ?')
        .get(result.key) as { fingerprint: string } | undefined;
      if (existing && existing.fingerprint !== result.fingerprint) {
        // @sync-invariant task.operation.idempotency-conflict one verified task sequence names one operation
        throw new CleoError(
          ExitCode.VERSION_CONFLICT,
          'A different task operation already uses this verified task sequence',
          { fix: 'Use a new task sequence or inspect the stored operation before retrying' },
        );
      }
      return 'exists';
    },
    async put(result) {
      const { native } = await bindTasksDomain(projectRoot);
      const changed = await writeResult(native, result, 'update');
      if (changed === 0) {
        // @sync-invariant task.operation.idempotency-conflict one verified task sequence names one operation
        throw new CleoError(
          ExitCode.VERSION_CONFLICT,
          'A different task operation already uses this verified task sequence',
          { fix: 'Use a new task sequence or inspect the stored operation before retrying' },
        );
      }
    },
  };
}
