/**
 * Worker progress watchdog (T14362).
 *
 * The heartbeat watchdog (`hooks/handlers/watchdog-hooks.ts`) asks "is the
 * process alive?" and runs only with `brain.autoCapture` on. A worker can be
 * alive and stuck: heartbeating while it makes no commit, records no evidence
 * gate and writes no manifest entry. This module asks "is it moving?".
 *
 * Each tick reads a progress snapshot per live worker (branch head, last gate
 * write, last manifest entry). Any change in that fingerprint is progress and
 * re-arms the worker. A fingerprint unchanged for `stuckAfterMs` marks the
 * worker stuck and mails its lead ONCE; the next stuck event for that worker
 * needs fresh progress first. Nothing here reads or writes brain.db.
 *
 * The worker list and the mailbox are injected ports, so tests drive a fake
 * clock, fake workers and a fake mailbox. {@link listWorkerProgress} and
 * {@link sendStuckViaAgentMbx} are the production defaults.
 *
 * @task T14362
 * @epic T14351
 */

import { execFile } from 'node:child_process';

/** Default time without progress before a worker counts as stuck (20 min). */
export const DEFAULT_STUCK_AFTER_MS = 20 * 60_000;

/** One live worker and the progress signals the watchdog compares. */
export interface WorkerProgressSnapshot {
  /** Stable worker identity (agent instance id). */
  workerId: string;
  /** Task the worker is executing. */
  taskId: string;
  /** AgentMBX mailbox of the worker's lead; `null` when none is recorded. */
  leadMailbox: string | null;
  /** Head sha(s) of the worker's task branch; `null` when no branch exists. */
  headSha: string | null;
  /** Last write to the task's evidence gates (`verification.lastUpdated`). */
  gatesUpdatedAt: string | null;
  /** Id of the newest manifest entry linked to the task. */
  manifestEntryId: string | null;
}

/** The single stuck event mailed to a lead. */
export interface WorkerStuckEvent {
  /** Worker that stopped making progress. */
  workerId: string;
  /** Task it holds. */
  taskId: string;
  /** Lead mailbox the event is addressed to. */
  leadMailbox: string;
  /** Epoch ms of the last observed progress (or first sighting). */
  lastProgressAt: number;
  /** Milliseconds without progress when the event fired. */
  idleMs: number;
}

/** Injected ports for {@link createProgressWatchdog}. */
export interface ProgressWatchdogDeps {
  /** Snapshot every live worker. */
  listWorkers(): Promise<WorkerProgressSnapshot[]>;
  /** Deliver one stuck event to the lead mailbox. */
  sendStuck(event: WorkerStuckEvent): Promise<void>;
  /** Clock in epoch ms. Default `Date.now`. */
  now?: () => number;
  /** Idle time before a worker is stuck. Default {@link DEFAULT_STUCK_AFTER_MS}. */
  stuckAfterMs?: number;
}

/** A progress watchdog instance; it keeps per-worker state between ticks. */
export interface ProgressWatchdog {
  /**
   * Compare every worker against its last snapshot and mail newly stuck ones.
   * @returns The stuck events delivered on this tick.
   */
  tick(): Promise<WorkerStuckEvent[]>;
}

interface WorkerState {
  fingerprint: string;
  changedAt: number;
  flagged: boolean;
}

function fingerprintOf(s: WorkerProgressSnapshot): string {
  return JSON.stringify([s.taskId, s.headSha, s.gatesUpdatedAt, s.manifestEntryId]);
}

/**
 * Create a progress watchdog over injected ports.
 *
 * A worker seen for the first time starts its idle clock at that tick. A
 * failed send leaves the worker unflagged so the next tick retries it; a
 * worker that leaves the list drops its state.
 *
 * @param deps - Worker source, mailbox sender, clock and threshold.
 * @returns A watchdog whose `tick` runs one patrol.
 * @example
 * ```ts
 * const wd = createProgressWatchdog({ listWorkers, sendStuck });
 * await wd.tick();
 * ```
 */
export function createProgressWatchdog(deps: ProgressWatchdogDeps): ProgressWatchdog {
  const now = deps.now ?? Date.now;
  const stuckAfterMs = deps.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS;
  const state = new Map<string, WorkerState>();

  return {
    async tick(): Promise<WorkerStuckEvent[]> {
      const at = now();
      const workers = await deps.listWorkers();
      const seen = new Set<string>();
      const sent: WorkerStuckEvent[] = [];

      for (const worker of workers) {
        seen.add(worker.workerId);
        const fingerprint = fingerprintOf(worker);
        const prior = state.get(worker.workerId);
        if (!prior || prior.fingerprint !== fingerprint) {
          state.set(worker.workerId, { fingerprint, changedAt: at, flagged: false });
          continue;
        }
        const idleMs = at - prior.changedAt;
        if (prior.flagged || idleMs < stuckAfterMs || !worker.leadMailbox) continue;

        const event: WorkerStuckEvent = {
          workerId: worker.workerId,
          taskId: worker.taskId,
          leadMailbox: worker.leadMailbox,
          lastProgressAt: prior.changedAt,
          idleMs,
        };
        try {
          await deps.sendStuck(event);
          prior.flagged = true;
          sent.push(event);
        } catch {
          // Unflagged: the next tick retries the send.
        }
      }

      for (const id of [...state.keys()]) if (!seen.has(id)) state.delete(id);
      return sent;
    },
  };
}

/**
 * Production worker source: live agent instances bound to a task, with the
 * task branch head (`task/<id>-*` or `feat/<id>-*`), the task's last gate
 * write and its newest linked manifest entry. The lead mailbox comes from the
 * instance's `metadata.leadMailbox`.
 *
 * @param projectRoot - Project root.
 * @returns One snapshot per live, task-bound worker.
 */
export async function listWorkerProgress(projectRoot: string): Promise<WorkerProgressSnapshot[]> {
  const { listAgentInstances } = await import('../agents/registry.js');
  const instances = (
    await listAgentInstances({ status: ['starting', 'active', 'idle'] }, projectRoot)
  ).filter((row) => row.taskId);
  if (instances.length === 0) return [];

  const taskIds = [...new Set(instances.map((row) => row.taskId as string))];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const tasks = new Map((await accessor.loadTasks(taskIds)).map((task) => [task.id, task]));

  const { readManifestEntriesSkippingMalformed } = await import(
    '../memory/pipeline-manifest-sqlite.js'
  );
  const { entries } = await readManifestEntriesSkippingMalformed(projectRoot);

  const { runBoundedGit } = await import('../git/bounded-git.js');
  const heads = new Map<string, string | null>();
  for (const taskId of taskIds) {
    const run = await runBoundedGit(
      [
        'for-each-ref',
        '--format=%(objectname)',
        `refs/heads/task/${taskId}-*`,
        `refs/heads/feat/${taskId}-*`,
      ],
      { cwd: projectRoot, deadline: Date.now() + 5_000 },
    );
    const shas = run.code === 0 ? run.stdout.trim() : '';
    heads.set(taskId, shas ? shas.split('\n').sort().join(',') : null);
  }

  return instances.map((row) => {
    const taskId = row.taskId as string;
    return {
      workerId: row.id,
      taskId,
      leadMailbox: readLeadMailbox(row.metadataJson),
      headSha: heads.get(taskId) ?? null,
      gatesUpdatedAt: tasks.get(taskId)?.verification?.lastUpdated ?? null,
      manifestEntryId: entries.find((entry) => entry.linked_tasks?.includes(taskId))?.id ?? null,
    };
  });
}

function readLeadMailbox(metadataJson: string | null): string | null {
  if (!metadataJson) return null;
  try {
    const parsed: { leadMailbox?: string } = JSON.parse(metadataJson);
    return typeof parsed.leadMailbox === 'string' && parsed.leadMailbox ? parsed.leadMailbox : null;
  } catch {
    return null;
  }
}

/**
 * Production sender: `agentmbx send` an alert to the lead. It sends as
 * `CLEO_MBX_AS` when set, else as the lead itself (a note to its own inbox).
 * The idempotency key binds one event per worker per idle period, so a retry
 * after an uncertain send cannot duplicate it.
 *
 * @param event - The stuck event.
 * @returns Resolves when `agentmbx` accepted the send; rejects otherwise.
 */
export function sendStuckViaAgentMbx(event: WorkerStuckEvent): Promise<void> {
  const minutes = Math.round(event.idleMs / 60_000);
  const args = [
    'send',
    '--as',
    process.env['CLEO_MBX_AS'] || event.leadMailbox,
    '--to',
    event.leadMailbox,
    '--kind',
    'alert',
    '--subject',
    `Worker stuck: ${event.taskId} (${minutes} min without progress)`,
    '-m',
    `Worker ${event.workerId} on ${event.taskId} has made no commit, gate or manifest progress since ${new Date(event.lastProgressAt).toISOString()}.`,
    '--idempotency-key',
    `cleo-stuck:${event.workerId}:${event.lastProgressAt}`,
  ];
  return new Promise((resolve, reject) => {
    execFile('agentmbx', args, { timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
  });
}
