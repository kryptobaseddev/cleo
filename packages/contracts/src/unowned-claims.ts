/**
 * Unowned-lane contracts (T14926).
 *
 * A task stays claimed by the session that took it until that session
 * releases it. When the agent behind the session goes offline (its harness
 * died, its machine restarted, its session ended without a hand-off) the
 * claim strands the task: mail to the agent only queues, and a new spawn is
 * refused with `E_TASK_CLAIMED`. These contracts name such claims "unowned"
 * once the holder has been silent past a threshold, so `cleo briefing` and
 * `cleo resume` list them and the lead releases them all in one command.
 *
 * @task T14926
 */

import type { SessionStatus } from './status-registry.js';
import type { TaskStatus } from './task.js';

/** One open task whose claim holder has been offline past the threshold. */
export interface UnownedClaim {
  /** The claimed task. */
  taskId: string;
  /** Its title. */
  title: string;
  /** Its stored status. */
  status: TaskStatus;
  /** The agent recorded on the claim, when named. */
  agentId: string | null;
  /** The session holding the claim. */
  sessionId: string;
  /** The holder session's status, or `missing` when the session row is gone. */
  sessionStatus: SessionStatus | 'missing';
  /** The holder's last sign of life: session activity, lease renewal, or session end. */
  lastSeenAt: string;
  /** Whole minutes since `lastSeenAt`. */
  offlineMinutes: number;
  /** When the claim's lease expires (or expired). */
  leaseExpiresAt: string;
  /** The command that starts a new agent on the task once it is released. */
  spawn: string;
}

/** Every unowned claim in the project. */
export interface UnownedClaimsReport {
  /** The silence, in minutes, after which a holder counts as offline. */
  thresholdMinutes: number;
  /** Unowned claims, longest offline first. */
  items: UnownedClaim[];
  /** The one command that releases every listed claim for reassignment. */
  reassign: string;
}

/** A task `cleo unclaim --unowned` left claimed, and why. */
export interface UnownedClaimSkip {
  /** The task named. */
  taskId: string;
  /** Why it was not released (not found, not claimed, holder still online, or the claim changed). */
  reason: string;
}

/** What `cleo unclaim --unowned` did. */
export interface UnownedClaimRelease {
  /** The threshold applied, in minutes. */
  thresholdMinutes: number;
  /** Claims released (audited as `task_claim_force_release`); each task is ready to respawn. */
  released: UnownedClaim[];
  /** Named tasks left claimed. */
  skipped: UnownedClaimSkip[];
  /** `cleo orchestrate spawn` commands for the released tasks. */
  spawnCommands: string[];
}
