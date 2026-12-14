/**
 * The actor an audit row records (T14869).
 *
 * Audit rows used `process.env.CLEO_AGENT_ID ?? 'cleo'`, so an agent that
 * reaches its session through its harness, terminal or worktree binding
 * (no env) was recorded as `cleo`. The write-actor middleware now names the
 * bound session's agent on every mutate operation, so the order is:
 * explicit `CLEO_AGENT_ID`, then the bound session's agent, then `cleo`.
 *
 * @module sessions/audit-actor
 * @task T14869
 */

import { currentWriteActorAgent } from '../store/sync/write-actor.js';

/**
 * Resolve the audit actor of the calling agent.
 *
 * @returns `CLEO_AGENT_ID`, else the bound session's agent handle, else `cleo`.
 */
export function resolveAuditActor(): string {
  const env = process.env['CLEO_AGENT_ID'];
  if (env !== undefined && env !== '') return env;
  return currentWriteActorAgent() ?? 'cleo';
}
