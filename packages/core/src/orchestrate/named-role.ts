/**
 * Who may start a persistent agent, and under which name (T16374).
 *
 * A worker is ephemeral and named after its task. A lead or an orchestrator can start it as a
 * persistent role instead (`cleo orchestrate spawn-execute <taskId> --role <name>`). The lifetime is a
 * label for lists and mail: the agent keeps a worker's session, environment and rights.
 *
 * @task T16374
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { type EngineResult, engineError } from '../engine-result.js';
import { resolveGoalStartAuthority } from '../goal/start-authority.js';
import { listWorkerRecords } from './worker-records.js';

/** Lowercase words joined by hyphens, short enough for `<project alias>-<role>` in a mailbox name. */
const ROLE_NAME = /^(?=.{2,24}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Words that already mean a place in the hierarchy, and names a task's worker would get. */
const RESERVED_ROLE = /^(?:owner|orchestrator|lead|worker|subagent|t[0-9]+(?:-[0-9]+)?)$/;

/**
 * Check a `--role` before anything is claimed or provisioned.
 *
 * @param projectRoot - Project root.
 * @param role - The role name asked for.
 * @returns The refusal, or `null` when the caller may start this role now.
 * @example
 * ```ts
 * const refusal = await refuseNamedRole(projectRoot, 'docs');
 * ```
 * @task T16374
 */
export async function refuseNamedRole(
  projectRoot: string,
  role: string,
): Promise<EngineResult<never> | null> {
  if (!ROLE_NAME.test(role) || RESERVED_ROLE.test(role))
    // @sync-invariant none:input-shape a role name must fit a mailbox name and not pose as a lead or a task
    return engineError('E_INVALID_INPUT', `"${role}" cannot name a persistent role.`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Pass --role with 2 to 24 lowercase letters, digits and single hyphens, starting with a letter; not owner, orchestrator, lead, worker, subagent or a task id.',
    });
  // The same recorded standing that starts a goal: a lead, an orchestrator or the owner.
  const caller = await resolveGoalStartAuthority(projectRoot);
  if (!caller.allowed)
    // @sync-invariant none:local-only nothing is claimed or started
    return engineError(
      'E_AGENT_ROLE_NOT_ALLOWED',
      caller.reason === 'worker'
        ? `Session ${caller.sessionId} is a worker; only a lead or an orchestrator starts a persistent role.`
        : `CLEO has no record that this session (${caller.sessionId ?? 'none bound'}) is a lead's or an orchestrator's, so it cannot start a persistent role.`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        details: { role, reason: caller.reason },
        fix:
          caller.reason === 'worker'
            ? 'Ask your lead to start it, or leave out --role to start a worker named after its task.'
            : 'Run it from the session that holds the lead seat (cleo session board --lead shows it). If you lead this work, run cleo session start and set CLEO_AGENT_ROLE=lead (or orchestrator). Without --role any session starts a worker named after its task.',
      },
    );
  // shortcut: two starts at the same moment both pass; the mailbox claim then lets one hold the name.
  // Upgrade when roles run without AgentMBX.
  const running = (await listWorkerRecords(projectRoot)).find(
    (worker) =>
      worker.lifetime === 'persistent' && worker.role === role && worker.stoppedAt === null,
  );
  if (running)
    // @sync-invariant none:local-only a role is one agent at a time
    return engineError(
      'E_AGENT_ROLE_RUNNING',
      `The role ${role} already runs on ${running.taskId} (${running.recordId}).`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        details: { role, taskId: running.taskId, recordId: running.recordId },
        fix: `Send it the work${running.mailbox ? ` (mailbox ${running.mailbox})` : ''}, or read cleo orchestrate status ${running.taskId}, which also closes the record of an agent that has ended.`,
      },
    );
  return null;
}
