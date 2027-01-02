/**
 * Audit Trail Middleware for CQRS Dispatch Layer.
 *
 * Dual-writes every audited operation to:
 *   1. Pino structured log (subsystem: 'audit') -> .cleo/logs/cleo.log
 *   2. SQLite audit_log table -> .cleo/tasks.db
 *
 * Legacy JSON file logging (.cleo/audit-log.json + rotated audit-log-*.json)
 * has been removed per ADR-019.
 *
 * @task T2920
 * @task T2929
 * @task T4844
 */

import { redactAuditParams, redactJsonText } from '@cleocode/core/audit';
import { getLogger } from '@cleocode/core/logger';
import { getProjectInfoSync } from '@cleocode/core/project-info';
import { resolveSessionIdFromEnv } from '@cleocode/core/sessions/session-id';
import { resolveBoundSession } from '@cleocode/core/store/session-store';
import { getConfig } from '../lib/config.js';
import type { DispatchNext, DispatchRequest, DispatchResponse, Middleware } from '../types.js';

const log = getLogger('audit');

function dispatchAuditResponse(
  entry: AuditEntry,
  response: DispatchResponse,
): Record<string, unknown> {
  if (typeof entry.params['idempotencyKey'] === 'string') {
    return {
      success: response.success,
      ...(response.data !== undefined ? { data: response.data } : {}),
      ...(response.page !== undefined ? { page: response.page } : {}),
      ...(response.partial !== undefined ? { partial: response.partial } : {}),
      ...(response.error !== undefined ? { error: response.error } : {}),
    };
  }
  const data =
    typeof response.data === 'object' && response.data !== null && !Array.isArray(response.data)
      ? (response.data as Record<string, unknown>)
      : null;
  const nested = [data?.claim, data?.task]
    .flatMap((value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
      const record = value as Record<string, unknown>;
      return [
        record,
        ...(typeof record.claim === 'object' && record.claim !== null ? [record.claim] : []),
      ];
    })
    .filter(
      (value): value is Record<string, unknown> => typeof value === 'object' && value !== null,
    );
  const candidates = data ? [data, ...nested] : nested;
  const identity = (key: 'sessionId' | 'agentId'): string | undefined =>
    candidates
      .map((value) => value[key])
      .find((value): value is string => typeof value === 'string' && value !== '');
  const sessionId = identity('sessionId');
  const agentId = identity('agentId');
  return {
    success: response.success,
    ...(sessionId ? { sessionId } : {}),
    ...(agentId ? { agentId } : {}),
  };
}

/** Cached project hash — read once from project-info.json (immutable at runtime). */
let cachedProjectHash: string | null | undefined;
function resolveProjectHash(): string | null {
  if (cachedProjectHash !== undefined) return cachedProjectHash;
  try {
    const info = getProjectInfoSync();
    cachedProjectHash = info?.projectHash ?? null;
  } catch {
    cachedProjectHash = null;
  }
  return cachedProjectHash ?? null;
}

// AuditEntry type re-exported from core (canonical location)
export type { AuditEntry } from '@cleocode/core/internal';

import type { AuditEntry } from '@cleocode/core/internal';

/**
 * Check if the current context is a grade session.
 *
 * Consults the durable session `gradeMode` state in addition to the env var,
 * so fresh CLI subprocesses that lack `CLEO_SESSION_GRADE` still audit queries.
 *
 * Precedence:
 *   1. `CLEO_SESSION_GRADE` env (set by session-start, inherited by children).
 *   2. Durable `gradeMode` column on the caller's session row (cross-process).
 *
 * Fail-open: a DB lookup failure defaults to `false` so audit lookup never
 * blocks the pipeline and normal sessions never accidentally log queries.
 *
 * @task T12031
 */
async function isGradeMode(): Promise<boolean> {
  if (process.env.CLEO_SESSION_GRADE === 'true') return true;

  try {
    // T12500: the CALLER's bound session only — another agent's newest
    // session being in grade mode says nothing about this request.
    // T14863: a check never writes: readOnly skips the provider-adoption binding row, so a
    // pure read (claim show) leaves session_terminal_bindings untouched.
    const session = (await resolveBoundSession(undefined, undefined, { readOnly: true }))?.session;
    if (session?.gradeMode) return true;
  } catch {
    // fail-open — DB unreachable defaults to no grade mode
  }
  return false;
}

/**
 * Get active session info from SQLite or env vars.
 *
 * Session-resolver middleware (T4959) now populates request.sessionId.
 * This function is retained as a fallback for edge cases where
 * session-resolver is not in the pipeline (e.g., tests, legacy callers).
 */
async function getActiveSessionInfo(): Promise<{ id: string; gradeMode: boolean } | null> {
  const gradeId = process.env.CLEO_SESSION_GRADE_ID;
  if (gradeId && process.env.CLEO_SESSION_GRADE === 'true') {
    return { id: gradeId, gradeMode: true };
  }
  // T11344: defer to the SINGLE canonical env-first resolver so audit shares
  // ONE precedence with the session-resolver middleware and `lookupCliSession`.
  const envId = resolveSessionIdFromEnv();
  if (envId) {
    return { id: envId, gradeMode: false };
  }
  return null;
}

/**
 * Write audit entry to SQLite audit_log table.
 * Validates the payload with Zod before inserting.
 * Errors are logged to Pino but never thrown.
 *
 * @task T4848
 */
async function writeToSqlite(
  entry: AuditEntry,
  requestId?: string,
  response?: DispatchResponse,
): Promise<void> {
  try {
    const { getDb } = await import('@cleocode/core/store/sqlite');
    // T13777: the dispatch audit lives in tasks_audit_log, which syncs.
    const { tasksAuditLog } = await import('@cleocode/core/store/schema/cleo-project/audit');
    const { AuditLogInsertSchema } = await import('@cleocode/core/store/audit-log-schema');
    const { randomUUID } = await import('node:crypto');

    const scrubbedDetails = redactJsonText(JSON.stringify(redactAuditParams(entry.params)));
    const payload = {
      id: randomUUID(),
      timestamp: entry.timestamp,
      action: entry.operation,
      taskId: entry.metadata.taskId ?? 'system',
      actor: entry.metadata.userId ?? 'agent',
      detailsJson: scrubbedDetails,
      // Dispatch-level columns (ADR-019)
      domain: entry.domain,
      operation: entry.operation,
      sessionId: entry.sessionId,
      requestId: requestId ?? null,
      // Outside the twin's UNIQUE idempotency tuple: a failed attempt and its
      // retry both record a row under one key (T13777).
      dispatchIdempotencyKey:
        typeof entry.params['idempotencyKey'] === 'string' ? entry.params['idempotencyKey'] : null,
      durationMs: entry.result.duration,
      success: entry.result.success ? 1 : 0,
      source: entry.metadata.source,
      gateway: entry.metadata.gateway ?? null,
      errorMessage: entry.error ? redactJsonText(entry.error) : null,
      afterJson: response
        ? redactJsonText(JSON.stringify(dispatchAuditResponse(entry, response)))
        : null,
      // Project correlation (T5337)
      projectHash: resolveProjectHash(),
    };

    // Validate payload before insert (T4848)
    const parsed = AuditLogInsertSchema.safeParse(payload);
    if (!parsed.success) {
      log.warn(
        { issues: parsed.error.issues },
        'Audit payload failed Zod validation; skipping insert',
      );
      return;
    }

    const db = await getDb(process.cwd());
    await db.insert(tasksAuditLog).values(parsed.data).run();
  } catch (err) {
    log.warn({ err }, 'Failed to write audit entry to SQLite');
  }
}

/**
 * Creates an audit middleware that logs all mutate operations
 * (and query operations during grade sessions) to Pino + SQLite.
 */
export function createAudit(): Middleware {
  return async (req: DispatchRequest, next: DispatchNext): Promise<DispatchResponse> => {
    const startTime = Date.now();

    // T4959: session-resolver middleware now populates req.sessionId before
    // audit runs. Never restore a raw env ID that CLI resolution rejected.
    const currentSessionId: string | null =
      req.sessionId ?? (req.source === 'cli' ? null : ((await getActiveSessionInfo())?.id ?? null));
    const isGradeSession = await isGradeMode();

    const response = await next();

    // Audit mutations always; audit queries only during grade sessions
    const shouldAudit = req.gateway === 'mutate' || (req.gateway === 'query' && isGradeSession);
    if (!shouldAudit) return response;

    // Check if audit logging is enabled
    const config = getConfig();
    if (!config.auditLog) return response;

    // T15383: redact secret-bearing params (password, token, secret, keyMaterial,
    // ownerCaller, etc.) through the shared redaction helper BEFORE creating the
    // audit entry, Pino log, or SQLite tasks_audit_log row (even on failure).
    const safeParams = redactAuditParams({
      ...(req.idempotencyKey === undefined ? {} : { idempotencyKey: req.idempotencyKey }),
      ...(req.params || {}),
    });
    const safeError = response.error?.message ? redactJsonText(response.error.message) : undefined;
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      sessionId: currentSessionId,
      domain: req.domain,
      operation: req.operation,
      params: safeParams,
      result: {
        success: response.success,
        exitCode: response.error?.exitCode || 0,
        duration: Date.now() - startTime,
      },
      metadata: {
        taskId: (safeParams.taskId as string) || (safeParams.parent as string),
        source: req.source,
        gateway: req.gateway as 'mutate' | 'query',
      },
      error: safeError,
    };

    // Pino structured log (immediate, non-blocking)
    log.info(
      {
        domain: entry.domain,
        operation: entry.operation,
        sessionId: entry.sessionId,
        taskId: entry.metadata.taskId,
        gateway: entry.metadata.gateway,
        success: entry.result.success,
        exitCode: entry.result.exitCode,
        durationMs: entry.result.duration,
        idempotencyKey:
          typeof entry.params['idempotencyKey'] === 'string'
            ? entry.params['idempotencyKey']
            : undefined,
      },
      `${entry.metadata.gateway ?? 'dispatch'} ${entry.domain}.${entry.operation}`,
    );

    // SQLite write — awaited, so the row exists before the response leaves the
    // dispatcher (T13164). It was fire-and-forget outside grade mode, and the
    // CLI's error path calls process.exit right after printing the envelope,
    // which killed the pending insert: no failed mutation was ever audited.
    // One insert on an already-open handle; writeToSqlite never throws.
    await writeToSqlite(entry, req.requestId, response);

    return response;
  };
}

// queryAudit re-exported from core (canonical location)
export { queryAudit } from '@cleocode/core/audit';
