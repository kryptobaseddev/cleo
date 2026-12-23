/**
 * Who recorded a decision: the CLEO session and agent of the storing call (T15597).
 *
 * The agent id is `CLEO_AGENT_ID`, a convention any process of the same user
 * can set. It is not an attestation until per-agent keys exist (T15383).
 *
 * @task T15597
 */

import type { MemoryDecisionRecorder } from '@cleocode/contracts/operations/memory.js';
import {
  getCurrentConnectionSessionId,
  isServingConnection,
} from '../sessions/connection-session-handle.js';

/**
 * Resolve the recorder of the current call.
 *
 * The session is the BOUND one or null: an unbound or ambiguous caller is never
 * attributed to a guessed session, and a failed lookup never blocks the store.
 * A call served for a daemon connection has no agent id, and no session unless
 * the connection named one: the environment is the host's, not the caller's.
 *
 * @param projectRoot - Project root whose sessions are consulted.
 * @param env - Environment naming the caller (defaults to `process.env`).
 * @returns The bound session id and `CLEO_AGENT_ID`, each null when absent.
 */
export async function resolveDecisionRecorder(
  projectRoot?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<MemoryDecisionRecorder> {
  const { resolveBoundSessionId } = await import('../store/session-store.js');
  const sessionId = await resolveBoundSessionId(projectRoot, env).catch(() => null);
  if (isServingConnection()) {
    // Without a session row for the connection, the lookup falls back to the host's.
    const own = sessionId !== null && sessionId === getCurrentConnectionSessionId();
    return { sessionId: own ? sessionId : null, agentId: null };
  }
  return { sessionId, agentId: (env ?? process.env)['CLEO_AGENT_ID']?.trim() || null };
}
