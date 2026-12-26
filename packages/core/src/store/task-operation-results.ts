import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { DispatchResponse } from '@cleocode/contracts/gateway';
import type {
  TaskV1Meta,
  TaskV1ResultMessage,
  TaskV1StoredResult,
} from '@cleocode/contracts/task-v1.js';
import { CleoError } from '../errors.js';
import { bindTasksDomain } from './sqlite.js';
import { runWithWriteActorOp } from './sync/write-actor.js';
import { withWriteRetry } from './with-retry.js';

/** Canonical result recovered from CLEO's dispatch audit for one envelope id. */
export type TaskV1LedgerResult = Pick<DispatchResponse, 'success' | 'data' | 'error'>;

/** Verified operation identity used to recover a crash before dispatch-audit persistence. */
export interface TaskV1LedgerEffect {
  /** Durable operation key reserved before dispatch. */
  key: string;
  /** Signed task/v1 intent whose effect may have committed. */
  task: TaskV1Meta;
  /** Verified full sender address. */
  actorAddress: string;
  /** Instant before canonical dispatch began. */
  createdAt: string;
  /** Canonical CLEO parameters mapped from the sealed intent. */
  params: Record<string, unknown>;
}

const ledgerEffectScope = new AsyncLocalStorage<string>();

/** Run a canonical dispatch with its authenticated task/v1 operation key. */
export function withTaskV1LedgerEffect<T>(key: string, work: () => T): T {
  return ledgerEffectScope.run(key, work);
}

/** Whether this dispatch carries an authenticated task/v1 operation key. */
export function hasTaskV1LedgerEffect(): boolean {
  return ledgerEffectScope.getStore() !== undefined;
}

/** Mark the current task/v1 operation applied in the mutation's own transaction. */
// @sync-side-effect task.operation.idempotency-conflict a repeated applied marker is a read-only no-op
export function markTaskV1LedgerApplied(native: DatabaseSync): void {
  const key = ledgerEffectScope.getStore();
  if (!key) return;
  const changed = native
    .prepare(
      `UPDATE tasks_task_operation_results
       SET ledger_applied_at = ?,
           response_json = json_set(
             response_json,
             '$.metadata.task.epoch',
             (SELECT claim_epoch FROM tasks_tasks
              WHERE id = json_extract(response_json, '$.metadata.task.task'))
           )
       WHERE key = ? AND ledger_applied_at IS NULL
         AND json_extract(response_json, '$.metadata.task.code') = 'E_TASK_IN_PROGRESS'`,
    )
    .run(new Date().toISOString(), key);
  if (Number(changed.changes) === 0) {
    const applied = native
      .prepare('SELECT ledger_applied_at FROM tasks_task_operation_results WHERE key = ?')
      .get(key) as { ledger_applied_at: string | null } | undefined;
    if (applied?.ledger_applied_at) return;
    // @sync-invariant task.operation.idempotency-conflict the operation must be reserved before its atomic ledger write
    throw new Error('Task/v1 durable operation result is missing before the ledger write');
  }
}

/** Durable replay operations for one project store. */
export interface TaskV1ReplayStore {
  /** Read one result and its pending ownership; ledger-applied outcomes survive expiry. */
  get(key: string): Promise<{
    fingerprint: string;
    result: TaskV1ResultMessage;
    ownerId: string | null;
    ownerHeartbeatAt: string | null;
    ledgerApplied: boolean;
    createdAt: string;
  } | null>;
  /** Return whether a single-use grant has already been consumed. */
  getByGrantJti(jti: string): Promise<{ key: string; fingerprint: string } | null>;
  /** Read the epoch persisted with an applied operation result. */
  getTaskEpoch?(key: string): Promise<number | null>;
  /** Refresh one live listener's pending heartbeat. */
  heartbeat(key: string, ownerId: string, heartbeatAt: string): Promise<void>;
  /** Finalize a stale unapplied operation only if its owner and marker are unchanged. */
  refuseStale(
    result: TaskV1StoredResult,
    ownerId: string | null,
    ownerHeartbeatAt: string | null,
  ): Promise<boolean>;
  /** Recover the canonical dispatch result for an envelope id, if its audit receipt exists. */
  getLedgerResult(
    requestId: string,
    effect?: TaskV1LedgerEffect,
  ): Promise<TaskV1LedgerResult | null>;
  /** Atomically reserve a single-use grant before dispatch. */
  begin(result: TaskV1StoredResult): Promise<'started' | 'exists'>;
  /** Persist one result, refusing to overwrite a different operation with the same key. */
  put(result: TaskV1StoredResult): Promise<void>;
  /** Persist a result inside the outbox's SQLite transaction. */
  putAtomic(native: DatabaseSync | null, result: TaskV1StoredResult): void;
  /** Finalize a stale result inside the outbox's SQLite transaction. */
  refuseStaleAtomic(
    native: DatabaseSync | null,
    result: TaskV1StoredResult,
    ownerId: string | null,
    ownerHeartbeatAt: string | null,
  ): boolean;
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

/** Write one replay result inside the caller's transaction and actor scope. */
export function writeTaskV1Result(
  native: DatabaseSync,
  result: TaskV1StoredResult,
  conflict: 'nothing' | 'update',
): number {
  try {
    const write = native
      .prepare(
        `INSERT INTO tasks_task_operation_results
           (key, fingerprint, grant_jti, response_json, expires_at, created_at, updated_at,
            owner_id, owner_heartbeat_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${
           conflict === 'update'
             ? `ON CONFLICT(key) DO UPDATE SET
                 response_json = excluded.response_json,
                 expires_at = excluded.expires_at,
                 updated_at = excluded.updated_at
               WHERE tasks_task_operation_results.fingerprint = excluded.fingerprint
                 AND json_extract(tasks_task_operation_results.response_json, '$.metadata.task.code') = 'E_TASK_IN_PROGRESS'`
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
        result.ownerId ?? null,
        result.ownerHeartbeatAt ?? null,
      );
    return Number(write.changes);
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

async function writeResult(
  native: DatabaseSync,
  result: TaskV1StoredResult,
  conflict: 'nothing' | 'update',
): Promise<number> {
  return withWriteRetry(async () =>
    runWithWriteActorOp('tasks.task-operation-result', () =>
      writeTaskV1Result(native, result, conflict),
    ),
  );
}

function assertResultWritten(
  native: DatabaseSync,
  result: TaskV1StoredResult,
  changed: number,
): void {
  if (changed === 1) return;
  const existing = native
    .prepare('SELECT fingerprint, response_json FROM tasks_task_operation_results WHERE key = ?')
    .get(result.key) as { fingerprint: string; response_json: string } | undefined;
  if (
    existing?.fingerprint === result.fingerprint &&
    existing.response_json === JSON.stringify(result.result)
  ) {
    return;
  }
  // @sync-invariant task.operation.idempotency-conflict one verified task sequence names one operation
  throw new CleoError(
    ExitCode.VERSION_CONFLICT,
    'A different task operation already uses this verified task sequence',
    { fix: 'Use a new task sequence or inspect the stored operation before retrying' },
  );
}

interface TaskStateRow {
  id: string;
  title: string;
  status: string;
  parent_id: string | null;
  created_at: string | null;
  claimed_by_agent: string | null;
  claimed_by_session: string | null;
  lease_expires_at: string | null;
  claim_epoch: number;
}

interface AuditEffectRow {
  after_json: string | null;
  details_json: string | null;
}

function jsonObject(value: string | null): Record<string, unknown> | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function claimResult(taskId: string, value: Record<string, unknown>): TaskV1LedgerResult | null {
  const agentId = value.agentId;
  const sessionId = value.sessionId;
  const leaseExpiresAt = value.leaseExpiresAt;
  const epoch = value.epoch;
  if (
    typeof agentId !== 'string' ||
    typeof sessionId !== 'string' ||
    typeof leaseExpiresAt !== 'string' ||
    typeof epoch !== 'number'
  ) {
    return null;
  }
  return {
    success: true,
    data: {
      taskId,
      agentId,
      claim: { agentId, sessionId, leaseExpiresAt, epoch },
    },
  };
}

function taskState(native: DatabaseSync, taskId: string): TaskStateRow | null {
  const row = native
    .prepare(
      `SELECT id, title, status, parent_id, created_at, claimed_by_agent, claimed_by_session,
              lease_expires_at, claim_epoch
       FROM tasks_tasks WHERE id = ?`,
    )
    .get(taskId) as TaskStateRow | undefined;
  return row ?? null;
}

function auditEffect(
  native: DatabaseSync,
  taskId: string,
  actions: readonly string[],
  createdAt: string,
  actorAddress?: string,
): Record<string, unknown> | null {
  const placeholders = actions.map(() => '?').join(', ');
  const row = native
    .prepare(
      `SELECT after_json, details_json FROM tasks_audit_log
       WHERE task_id = ? AND action IN (${placeholders}) AND timestamp >= ?
         ${actorAddress === undefined ? '' : 'AND actor = ?'}
       ORDER BY timestamp ASC, id ASC LIMIT 1`,
    )
    .get(
      ...(actorAddress === undefined
        ? [taskId, ...actions, createdAt]
        : [taskId, ...actions, createdAt, actorAddress]),
    ) as AuditEffectRow | undefined;
  return jsonObject(row?.after_json ?? null) ?? jsonObject(row?.details_json ?? null);
}

function recoverTaskEffect(
  native: DatabaseSync,
  effect: TaskV1LedgerEffect,
): TaskV1LedgerResult | null {
  const applied = native
    .prepare(
      'SELECT 1 AS applied FROM tasks_task_operation_results WHERE key = ? AND ledger_applied_at IS NOT NULL',
    )
    .get(effect.key);
  if (!applied) return null;
  const { task, actorAddress, createdAt, params } = effect;
  const current = taskState(native, task.task);
  if (task.op === 'claim' || task.op === 'progress') {
    if (
      current?.claimed_by_agent === actorAddress &&
      current.claimed_by_session !== null &&
      current.lease_expires_at !== null &&
      current.claim_epoch >= (task.epoch ?? 0)
    ) {
      return claimResult(task.task, {
        agentId: current.claimed_by_agent,
        sessionId: current.claimed_by_session,
        leaseExpiresAt: current.lease_expires_at,
        epoch: current.claim_epoch,
      });
    }
    const audit = auditEffect(
      native,
      task.task,
      [
        'task_claimed',
        'task_claim_handoff',
        'task_claim_takeover',
        'task_claim_force',
        'task_claim_renew',
      ],
      createdAt,
      actorAddress,
    );
    if (
      audit &&
      audit.agentId === actorAddress &&
      typeof audit.epoch === 'number' &&
      audit.epoch >= (task.epoch ?? 0)
    ) {
      return claimResult(task.task, audit);
    }
    return null;
  }

  if (task.op === 'release' || task.op === 'handoff') {
    return { success: true, data: { taskId: task.task, released: true } };
  }

  if (task.op === 'block' || task.op === 'unblock') {
    return {
      success: true,
      data: { task: { id: task.task, status: task.op === 'block' ? 'blocked' : 'active' } },
    };
  }

  if (task.op === 'done') {
    return { success: true, data: { task: { id: task.task, status: 'done' } } };
  }

  if (task.op === 'decompose') {
    const specs = Array.isArray(params.tasks) ? params.tasks : [];
    const titles = specs.map((spec) =>
      isRecord(spec) && typeof spec.title === 'string' ? spec.title : null,
    );
    if (titles.length === 0 || titles.some((title) => title === null)) return null;
    const expectedTitles = new Set(titles as string[]);
    const children = native
      .prepare(
        `SELECT id, title, status, parent_id, created_at, claimed_by_agent, claimed_by_session,
                lease_expires_at, claim_epoch
         FROM tasks_tasks WHERE parent_id = ? AND created_at >= ? ORDER BY created_at, id`,
      )
      .all(task.task, createdAt)
      .map((row) => ({
        id: String(row.id),
        title: String(row.title),
        status: String(row.status),
        parent_id: row.parent_id === null ? null : String(row.parent_id),
        created_at: row.created_at === null ? null : String(row.created_at),
        claimed_by_agent: row.claimed_by_agent === null ? null : String(row.claimed_by_agent),
        claimed_by_session: row.claimed_by_session === null ? null : String(row.claimed_by_session),
        lease_expires_at: row.lease_expires_at === null ? null : String(row.lease_expires_at),
        claim_epoch: Number(row.claim_epoch),
      }));
    const created = children.filter((child) => expectedTitles.has(child.title));
    if (created.length !== titles.length) return null;
    return {
      success: true,
      data: {
        tasks: created.map((child) => ({
          task: { id: child.id, title: child.title, status: child.status, parentId: task.task },
        })),
      },
    };
  }

  if (task.op === 'verdict') {
    return {
      success: true,
      data: {
        taskId: task.task,
        ...(params.verdict !== undefined ? { verdict: params.verdict } : {}),
      },
    };
  }
  return null;
}

/** Finalize a stale unapplied result only when its owner and marker are unchanged. */
export function refuseStaleTaskV1Result(
  native: DatabaseSync,
  result: TaskV1StoredResult,
  ownerId: string | null,
  ownerHeartbeatAt: string | null,
): boolean {
  const write = native
    .prepare(
      `UPDATE tasks_task_operation_results
       SET response_json = ?, updated_at = ?
       WHERE key = ? AND fingerprint = ? AND ledger_applied_at IS NULL
         AND owner_id IS ? AND owner_heartbeat_at IS ?
         AND json_extract(response_json, '$.metadata.task.code') = 'E_TASK_IN_PROGRESS'`,
    )
    .run(
      JSON.stringify(result.result),
      result.updatedAt,
      result.key,
      result.fingerprint,
      ownerId,
      ownerHeartbeatAt,
    );
  return Number(write.changes) === 1;
}

/** Create the canonical durable replay store for task/v1 operation results. */
export function createTaskV1ReplayStore(projectRoot: string): TaskV1ReplayStore {
  return {
    async get(key) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          `SELECT fingerprint, response_json, expires_at, owner_id, owner_heartbeat_at,
                  ledger_applied_at, created_at
           FROM tasks_task_operation_results WHERE key = ?`,
        )
        .get(key) as
        | {
            fingerprint: string;
            response_json: string;
            expires_at: string;
            owner_id: string | null;
            owner_heartbeat_at: string | null;
            ledger_applied_at: string | null;
            created_at: string;
          }
        | undefined;
      if (!row || (Date.parse(row.expires_at) <= Date.now() && row.ledger_applied_at === null)) {
        return null;
      }
      return {
        fingerprint: row.fingerprint,
        result: parseTaskV1Result(row.response_json),
        ownerId: row.owner_id,
        ownerHeartbeatAt: row.owner_heartbeat_at,
        ledgerApplied: row.ledger_applied_at !== null,
        createdAt: row.created_at,
      };
    },
    async getByGrantJti(jti) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare('SELECT key, fingerprint FROM tasks_task_operation_results WHERE grant_jti = ?')
        .get(jti) as { key: string; fingerprint: string } | undefined;
      return row ?? null;
    },
    async getTaskEpoch(key) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          `SELECT json_extract(response_json, '$.metadata.task.epoch') AS epoch
           FROM tasks_task_operation_results WHERE key = ?`,
        )
        .get(key) as { epoch: number | null } | undefined;
      return row?.epoch ?? null;
    },
    async heartbeat(key, ownerId, heartbeatAt) {
      const { native } = await bindTasksDomain(projectRoot);
      await withWriteRetry(async () =>
        runWithWriteActorOp('tasks.task-operation-result', () => {
          native
            .prepare(
              `UPDATE tasks_task_operation_results SET owner_heartbeat_at = ?
               WHERE key = ? AND owner_id = ? AND ledger_applied_at IS NULL
                 AND json_extract(response_json, '$.metadata.task.code') = 'E_TASK_IN_PROGRESS'`,
            )
            .run(heartbeatAt, key, ownerId);
        }),
      );
    },
    async refuseStale(result, ownerId, ownerHeartbeatAt) {
      const { native } = await bindTasksDomain(projectRoot);
      return withWriteRetry(async () =>
        runWithWriteActorOp('tasks.task-operation-result', () =>
          refuseStaleTaskV1Result(native, result, ownerId, ownerHeartbeatAt),
        ),
      );
    },
    async getLedgerResult(requestId, effect) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          `SELECT after_json FROM tasks_audit_log
           WHERE request_id = ? AND after_json IS NOT NULL
           ORDER BY timestamp DESC LIMIT 1`,
        )
        .get(requestId) as { after_json: string } | undefined;
      if (!row) return effect ? recoverTaskEffect(native, effect) : null;
      const parsed = JSON.parse(row.after_json) as unknown;
      if (!isRecord(parsed) || typeof parsed.success !== 'boolean') {
        // @sync-invariant none:input-shape malformed audit JSON cannot be replayed as a ledger result
        throw new TypeError('stored dispatch audit result is malformed');
      }
      return {
        success: parsed.success,
        ...(parsed.data !== undefined ? { data: parsed.data } : {}),
        ...(isRecord(parsed.error) && typeof parsed.error.code === 'string'
          ? {
              error: {
                code: parsed.error.code,
                message: typeof parsed.error.message === 'string' ? parsed.error.message : '',
              },
            }
          : {}),
      };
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
    putAtomic(native, result) {
      if (native) assertResultWritten(native, result, writeTaskV1Result(native, result, 'update'));
    },
    refuseStaleAtomic(native, result, ownerId, ownerHeartbeatAt) {
      return native ? refuseStaleTaskV1Result(native, result, ownerId, ownerHeartbeatAt) : false;
    },
    async put(result) {
      const { native } = await bindTasksDomain(projectRoot);
      const changed = await writeResult(native, result, 'update');
      assertResultWritten(native, result, changed);
    },
  };
}
