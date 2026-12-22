/**
 * Durable single-use cleo-rpc grant and confirm-ticket consumption. One row per
 * verified jti preserves authorization across restarts; pending rows reconcile
 * through CLEO's dispatch audit instead of dispatching again.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T14981
 */

import { bindTasksDomain } from './sqlite.js';
import { runWithWriteActorOp } from './sync/write-actor.js';
import { withWriteRetry } from './with-retry.js';

/** One single-use grant or ticket and the operation it authorizes. */
export interface CleoRpcGrantUse {
  /** Verified grant or ticket id. */
  jti: string;
  /** Caller, project, operation and idempotency key joined with NUL. */
  operationKey: string;
  /** Canonical operation and arguments digest. */
  fingerprint: string;
  /** ISO-8601 authorization expiry. */
  expiresAt: string;
  /** Standing rule that authorized a claim override. */
  delegationRuleId?: string;
  /** Registered owner who created that rule. */
  delegatorOwnerId?: string;
}

/** Durable single-use authorization storage for one project. */
export interface CleoRpcGrantStore {
  /** Consume every ticket atomically; an existing ticket returns exists. */
  consume(uses: readonly CleoRpcGrantUse[]): Promise<'started' | 'exists'>;
  /** Read one consumed ticket. */
  getByJti(jti: string): Promise<{
    operationKey: string;
    fingerprint: string;
    delegationRuleId?: string;
    delegatorOwnerId?: string;
  } | null>;
  /** Read every grant or ticket consumed by one idempotent operation. */
  getOperationJtis(operationKey: string): Promise<readonly string[]>;
  /** Read the latest operation result, including a pending null response. */
  getByOperationKey(
    operationKey: string,
  ): Promise<{ fingerprint: string; responseJson: string | null } | null>;
  /** Persist the final response for every ticket consumed by the operation. */
  put(uses: readonly CleoRpcGrantUse[], responseJson: string): Promise<void>;
}

/** Create the canonical durable cleo-rpc grant store. */
export function createCleoRpcGrantStore(projectRoot: string): CleoRpcGrantStore {
  return {
    async consume(uses) {
      if (uses.length === 0) return 'started';
      const { native } = await bindTasksDomain(projectRoot);
      return withWriteRetry(async () =>
        // @sync-side-effect task.rpc-grant.single-use duplicate detection and grant consumption commit atomically
        runWithWriteActorOp('tasks.rpc-grant-usage', () => {
          native.exec('BEGIN IMMEDIATE');
          try {
            const now = new Date().toISOString();
            for (const use of uses) {
              const existing = native
                .prepare(
                  'SELECT operation_key, fingerprint FROM tasks_rpc_grant_usage WHERE jti = ?',
                )
                .get(use.jti) as { operation_key: string; fingerprint: string } | undefined;
              if (existing) {
                native.exec('ROLLBACK');
                return 'exists' as const;
              }
              native
                .prepare(
                  `INSERT INTO tasks_rpc_grant_usage
                     (jti, operation_key, fingerprint, response_json, expires_at, created_at, updated_at,
                      delegation_rule_id, delegator_owner_id)
                   VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
                   ON CONFLICT(jti) DO NOTHING`,
                )
                .run(
                  use.jti,
                  use.operationKey,
                  use.fingerprint,
                  use.expiresAt,
                  now,
                  now,
                  use.delegationRuleId ?? null,
                  use.delegatorOwnerId ?? null,
                );
            }
            native.exec('COMMIT');
            return 'started' as const;
          } catch (error) {
            try {
              native.exec('ROLLBACK');
            } catch {
              // Preserve the original insertion failure.
            }
            throw error;
          }
        }),
      );
    },
    async getByJti(jti) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          `SELECT operation_key, fingerprint, delegation_rule_id, delegator_owner_id
           FROM tasks_rpc_grant_usage WHERE jti = ?`,
        )
        .get(jti) as
        | {
            operation_key: string;
            fingerprint: string;
            delegation_rule_id: string | null;
            delegator_owner_id: string | null;
          }
        | undefined;
      return row
        ? {
            operationKey: row.operation_key,
            fingerprint: row.fingerprint,
            ...(row.delegation_rule_id ? { delegationRuleId: row.delegation_rule_id } : {}),
            ...(row.delegator_owner_id ? { delegatorOwnerId: row.delegator_owner_id } : {}),
          }
        : null;
    },
    async getOperationJtis(operationKey) {
      const { native } = await bindTasksDomain(projectRoot);
      const rows = native
        .prepare('SELECT jti FROM tasks_rpc_grant_usage WHERE operation_key = ?')
        .all(operationKey) as { jti: string }[];
      return rows.map((row) => row.jti);
    },
    async getByOperationKey(operationKey) {
      const { native } = await bindTasksDomain(projectRoot);
      const row = native
        .prepare(
          `SELECT fingerprint, response_json FROM tasks_rpc_grant_usage
           WHERE operation_key = ? ORDER BY updated_at DESC, jti DESC LIMIT 1`,
        )
        .get(operationKey) as { fingerprint: string; response_json: string | null } | undefined;
      return row ? { fingerprint: row.fingerprint, responseJson: row.response_json } : null;
    },
    async put(uses, responseJson) {
      if (uses.length === 0) return;
      const { native } = await bindTasksDomain(projectRoot);
      await withWriteRetry(async () =>
        runWithWriteActorOp('tasks.rpc-grant-usage', () => {
          native.exec('BEGIN IMMEDIATE');
          try {
            const now = new Date().toISOString();
            for (const use of uses) {
              native
                .prepare(
                  `UPDATE tasks_rpc_grant_usage
                   SET response_json = ?, updated_at = ?
                   WHERE jti = ? AND operation_key = ? AND fingerprint = ?`,
                )
                .run(responseJson, now, use.jti, use.operationKey, use.fingerprint);
            }
            native.exec('COMMIT');
          } catch (error) {
            try {
              native.exec('ROLLBACK');
            } catch {
              // Preserve the original write failure.
            }
            throw error;
          }
        }),
      );
    },
  };
}
