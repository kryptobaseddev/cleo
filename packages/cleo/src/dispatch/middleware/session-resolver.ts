/**
 * Session Resolver Middleware for CQRS Dispatch Layer.
 *
 * Runs FIRST in the CLI middleware pipeline.
 * Populates request.sessionId and session-lineage fields from the best available source:
 *
 *   1. request.sessionId already set (explicit)  -> use it
 *   2. getBoundSession() has context              -> stamp it
 *   3. process.env.CLEO_SESSION_ID (legacy/transitional) -> use it
 *   4. No session found -> leave undefined (OK for many operations)
 *
 * All downstream middleware (audit, enforcement) reads request.sessionId
 * directly instead of doing their own multi-tier fallback.
 *
 * @epic T4959
 */

import { randomUUID } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '@cleocode/core/errors';
import { noteCallerSession, resolveSessionIdFromEnv } from '@cleocode/core/sessions/session-id';
import { createDispatchMeta } from '@cleocode/runtime/gateway/dispatch';
import { getBoundSession } from '../context/session-context.js';
import type { DispatchNext, DispatchRequest, DispatchResponse, Middleware } from '../types.js';

function resolveOriginSessionId(
  sessionId?: string,
  executionSessionId?: string,
): string | undefined {
  return (
    process.env.CLEO_ORIGIN_SESSION_ID ??
    process.env.CLEO_SESSION_ORIGIN_ID ??
    sessionId ??
    executionSessionId
  );
}

function resolveExecutionSessionId(): string {
  return (
    process.env.CLEO_EXECUTION_SESSION_ID ?? process.env.CLEO_SESSION_EXECUTION_ID ?? randomUUID()
  );
}

function ambiguousSession(req: DispatchRequest, error: CleoError): DispatchResponse {
  // @sync-invariant none:input-shape the caller has no unambiguous session, so dispatch never starts
  return {
    success: false,
    meta: createDispatchMeta(
      req.gateway,
      req.domain,
      req.operation,
      Date.now(),
      req.source,
      req.requestId,
    ),
    error: {
      code: error.toLAFSError().code,
      exitCode: error.code,
      message: error.message,
      details: error.details,
      fix: error.fix,
    },
  };
}

/**
 * Creates the session resolver middleware.
 *
 * @param cliSessionLookup Optional async function that resolves the active
 *   session ID from SQLite for CLI commands. If not provided, the resolver
 *   falls through to env var / null.
 * @param onUnboundMutation Optional hook run when a CLI MUTATION (outside the
 *   `session` domain) resolved no session (T12500): the operation proceeds but
 *   is attributed to nothing, so the CLI warns on stderr instead of silently
 *   dropping attribution (and, for lifecycle, skipping the epic scope guard).
 * @param startImplicit Optional hook run first for such a mutation (T14996):
 *   it starts and binds a session for the caller, returning its id, or `null`
 *   when none could be started; only then does `onUnboundMutation` run.
 */
export function createSessionResolver(
  cliSessionLookup?: (req: DispatchRequest) => Promise<string | null>,
  onUnboundMutation?: (req: DispatchRequest) => Promise<void>,
  startImplicit?: (req: DispatchRequest) => Promise<string | null>,
): Middleware {
  return async (req: DispatchRequest, dispatch: DispatchNext): Promise<DispatchResponse> => {
    const next = async () => {
      if (req.gateway === 'mutate' && req.sessionId) {
        const { assertSessionHolder } = await import('@cleocode/core/sessions/role-guard.js');
        try {
          const target = req.params?.sessionId;
          const releasingSelf =
            req.domain === 'session' &&
            ((req.operation === 'end' &&
              req.params?.stale === undefined &&
              (target === undefined || target === req.sessionId)) ||
              (req.operation === 'suspend' && target === req.sessionId));
          await assertSessionHolder(undefined, req.sessionId, releasingSelf);
        } catch (error) {
          if (error instanceof CleoError) return ambiguousSession(req, error);
          throw error;
        }
      }
      return dispatch();
    };
    if (!req.executionSessionId) {
      req.executionSessionId = resolveExecutionSessionId();
    }

    // Tier 1: Explicit — already populated by adapter
    if (req.sessionId) {
      req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
      return next();
    }

    // Tier 2: Process-scoped session context
    const bound = getBoundSession();
    if (bound) {
      req.sessionId = bound.sessionId;
      req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
      return next();
    }

    // Tier 3: CLI active session lookup (best-effort SQLite query)
    if (cliSessionLookup && req.source === 'cli') {
      try {
        noteCallerSession(null);
        const activeId = await cliSessionLookup(req);
        noteCallerSession(activeId);
        if (activeId) {
          req.sessionId = activeId;
          req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
          return next();
        }
      } catch (error) {
        if (
          error instanceof CleoError &&
          (error.code === ExitCode.SESSION_AMBIGUOUS || error.code === ExitCode.SESSION_UNBOUND)
        )
          return ambiguousSession(req, error);
        // Silent failure — many CLI commands don't need a session
      }
    }

    // Tier 4: Env-var resolution.
    // Grade-mode id wins (it overrides for behavioral grading); otherwise defer
    // to the SINGLE canonical env-first resolver (T11344) so this middleware,
    // the audit middleware, and `lookupCliSession` share ONE precedence — no
    // duplicated `process.env.CLEO_SESSION_ID` reads. Reached for non-CLI
    // sources (where Tier 3's `cliSessionLookup` is skipped); CLI sources
    // already resolved env-first via Tier 3.
    const envGradeId = process.env.CLEO_SESSION_GRADE_ID;
    if (envGradeId && process.env.CLEO_SESSION_GRADE === 'true') {
      req.sessionId = envGradeId;
      req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
      return next();
    }
    // T12499: a CLI request already consulted the env id in Tier 3, which
    // rejects an id with no session row. Re-reading the raw env here would
    // stamp that rejected id straight back onto the request.
    const cliResolved = cliSessionLookup !== undefined && req.source === 'cli';
    const envId = cliResolved ? null : resolveSessionIdFromEnv();
    if (envId) {
      req.sessionId = envId;
      req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
      return next();
    }

    // Tier 5: No session — leave undefined
    req.originSessionId ??= resolveOriginSessionId(req.sessionId, req.executionSessionId);
    if (
      onUnboundMutation &&
      req.source === 'cli' &&
      req.gateway === 'mutate' &&
      req.domain !== 'session'
    ) {
      // T14996: the first mutation starts the caller's session; no `session start` step.
      let started: string | null = null;
      try {
        started = startImplicit ? await startImplicit(req) : null;
      } catch (error) {
        if (
          error instanceof CleoError &&
          (error.code === ExitCode.SESSION_AMBIGUOUS || error.code === ExitCode.SESSION_UNBOUND)
        )
          return ambiguousSession(req, error);
        // An implicit start that fails leaves the call unbound, as before.
      }
      if (started) {
        req.sessionId = started;
        req.originSessionId = resolveOriginSessionId(started, req.executionSessionId);
        return next();
      }
      try {
        await onUnboundMutation(req);
      } catch {
        // A warning must never fail the command.
      }
    }
    return next();
  };
}
