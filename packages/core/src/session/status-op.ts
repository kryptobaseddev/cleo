/**
 * `session.status`: the caller's session and its live focus.
 *
 * A leaf module. `./engine-ops.js` imports the sessions barrel and task-work,
 * which register the hook handlers when they load; reporting status reads the
 * session store and the focus pointer and needs neither. `./engine-ops.js`
 * re-exports {@link sessionStatus}.
 *
 * @task T1573
 * @task T13126 - split out of session/engine-ops.ts
 */

import type { SessionStatusResult } from '@cleocode/contracts';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult, exodusRefusalToEngineResult } from '../errors-to-engine.js';
import { focusSessionIdFromRead, readLiveFocus } from '../sessions/focus-state-store.js';
import { isValidSessionId } from '../sessions/session-id.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  getSession,
  hasActiveSession,
  resolveBoundSessionId,
  resolveSessionForRead,
  sessionUnboundFix,
  withSessionTaskCounts,
} from '../store/session-store.js';

/**
 * Get current session status.
 *
 * Returns whether there is an active session, along with the session record,
 * current task work state, and the running CLEO_OWNER_OVERRIDE count for
 * the active session (T1501 / P0-5).
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Inspect this session without binding it to the caller.
 * @returns EngineResult with active session flag, session record, task work
 *   state, and `overrideCount` for the active session.
 *
 * @task T1573
 */
export async function sessionStatus(
  projectRoot: string,
  sessionId?: string,
): Promise<
  EngineResult<
    SessionStatusResult & {
      /** Running CLEO_OWNER_OVERRIDE count for the active session. */
      overrideCount: number;
    }
  >
> {
  try {
    const explicit = sessionId !== undefined;
    const fix = 'cleo session list --all';
    if (explicit && (typeof sessionId !== 'string' || !isValidSessionId(sessionId))) {
      // @sync-invariant none:input-shape reject malformed read selectors before opening the store
      return engineError('E_INVALID_INPUT', 'Invalid session ID', { fix });
    }
    const accessor = await getTaskAccessor(projectRoot);
    const read = explicit
      ? { session: await getSession(sessionId, projectRoot), unbound: false }
      : await resolveSessionForRead(projectRoot);
    const { session: active, unbound } = read;
    if (explicit && !active) {
      // @sync-invariant none:local-only the requested row was absent during a read, no session was written
      return engineError('E_NOT_FOUND', `Session '${sessionId}' not found`, { fix });
    }
    if (unbound) {
      return engineSuccess({
        hasActiveSession: false,
        session: null,
        taskWork: null,
        overrideCount: 0,
        unbound: true as const,
        ...((await hasActiveSession(projectRoot)) && { otherSessionActive: true as const }),
        fix: sessionUnboundFix(),
      });
    }
    // T11345 — read the per-session focus_state key for the resolved session.
    // T12684: the live focus — a finished task is reported as staleFocus.
    // T12501: keyed by THE focus-key rule, the one `cleo start` writes — never
    // the newest active row's key for an unbound caller. Derived from the one
    // resolution above (same bound tiers), not resolved twice.
    const liveFocus = await readLiveFocus(accessor, focusSessionIdFromRead(read), undefined, {
      adoptLegacy: !explicit,
    });
    const focusState = liveFocus.state
      ? { ...liveFocus.state, currentTask: liveFocus.currentTask }
      : null;

    // Surface persisted override count for the active session (T1501).
    let overrideCount = 0;
    if (active) {
      const { readSessionOverrideCount } = await import('../security/override-cap.js');
      overrideCount = readSessionOverrideCount(projectRoot, active.id);
    }

    // T16269: what the end of this session stored, from its journal entry.
    let memory: SessionStatusResult['memory'];
    if (active?.status === 'ended' && active.endedAt) {
      const { readSessionEndMemory } = await import('../sessions/session-journal.js');
      memory = await readSessionEndMemory(projectRoot, active.id, active.endedAt);
    }

    return engineSuccess({
      hasActiveSession: !!active && active.status === 'active',
      session: active ? await withSessionTaskCounts(projectRoot, active) : null,
      ...('bindingSource' in read && read.bindingSource
        ? { bindingSource: read.bindingSource }
        : {}),
      taskWork: focusState,
      ...(liveFocus.staleFocus ? { staleFocus: liveFocus.staleFocus } : {}),
      overrideCount,
      ...(memory && { memory }),
      ...(explicit
        ? {
            callerSessionId: await resolveBoundSessionId(projectRoot, undefined, {
              readOnly: true,
              skipRestart: true,
            }),
          }
        : {}),
    });
  } catch (err) {
    if (err instanceof CleoError) return cleoErrorToEngineResult(err);
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return (
      exodusRefusalToEngineResult(err) ??
      engineError('E_NOT_INITIALIZED', 'Task database not initialized')
    );
  }
}
