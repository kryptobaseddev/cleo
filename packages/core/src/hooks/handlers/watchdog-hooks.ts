/**
 * Watchdog Scheduler Hook Handlers
 *
 * Starts a periodic health-check timer when a session begins and stops it when
 * the session ends. One watchdog per project root, enforced by a module-level
 * Map keyed on the resolved project root.
 *
 * Each 60-second tick:
 * 1. Detects agents with a stale heartbeat (> STALE_THRESHOLD_MS)
 * 2. Records each crash as a learning event in brain.db
 * 3. Attempts recovery (status reset to 'starting') for all crashed agents
 * 4. Fires the `onPatrol` hook for observability
 *
 * Best-effort contract: the watchdog NEVER crashes or throws. Any tick failure
 * is swallowed so the timer continues. Any error in the start/stop handlers is
 * also swallowed so it never blocks session operations.
 *
 * The heartbeat patrol is gated behind `brain.autoCapture` config — it does NOT
 * start unless auto-capture is enabled. The worker progress patrol
 * (`orchestrate/progress-watchdog.ts`, T14362) is not: it starts on every
 * SessionStart and never touches brain.db.
 *
 * Auto-registers on module load.
 *
 * @task T549
 * @epic T5149
 */

import { hooks } from '../registry.js';
import type { OnPatrolPayload, SessionEndPayload, SessionStartPayload } from '../types.js';
import { isAutoCaptureEnabled, isMissingBrainSchemaError } from './handler-helpers.js';

// ---------------------------------------------------------------------------
// Module-level watchdog state
// ---------------------------------------------------------------------------

/** One active timer per project root (resolved path). */
const activeWatchdogs = new Map<string, ReturnType<typeof setInterval>>();

/** One progress-patrol timer per project root, independent of auto-capture. */
const activeProgressWatchdogs = new Map<string, ReturnType<typeof setInterval>>();

/** Interval between watchdog ticks in milliseconds. */
const WATCHDOG_INTERVAL_MS = 60_000;

/**
 * Whether the worker progress patrol is armed for a project root.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @returns True while a progress timer runs for that root.
 */
export function isProgressWatchdogActive(projectRoot: string): boolean {
  return activeProgressWatchdogs.has(projectRoot);
}

/**
 * Arm the worker progress patrol for a project root (idempotent). It runs
 * whatever `brain.autoCapture` says (T14362).
 *
 * @param projectRoot - Absolute path to the project root directory.
 */
async function startProgressWatchdog(projectRoot: string): Promise<void> {
  if (activeProgressWatchdogs.has(projectRoot)) return;
  const { createProgressWatchdog, listWorkerProgress, sendStuckViaAgentMbx } = await import(
    '../../orchestrate/progress-watchdog.js'
  );
  const watchdog = createProgressWatchdog({
    listWorkers: () => listWorkerProgress(projectRoot),
    sendStuck: sendStuckViaAgentMbx,
  });
  const timer = setInterval(() => {
    watchdog.tick().catch((err: Error) => console.warn('[watchdog] Progress tick failed:', err));
  }, WATCHDOG_INTERVAL_MS);
  timer.unref();
  activeProgressWatchdogs.set(projectRoot, timer);
}

// ---------------------------------------------------------------------------
// Watchdog tick
// ---------------------------------------------------------------------------

/**
 * Execute one watchdog patrol tick.
 *
 * Steps:
 * 1. detectCrashedAgents — find and mark stale agents as 'crashed'
 * 2. processAgentLifecycleEvent — write failure events to brain.db for each
 * 3. recoverCrashedAgents — reset crashed agents to 'starting'
 * 4. hooks.dispatch('onPatrol') — emit observability event
 *
 * Any thrown error is caught and logged as a warning; the timer continues.
 *
 * @param projectRoot - Absolute path to the project root directory.
 */
async function runWatchdogTick(projectRoot: string): Promise<void> {
  try {
    const { detectCrashedAgents, STALE_THRESHOLD_MS } = await import(
      '../../agents/health-monitor.js'
    );
    const { recoverCrashedAgents } = await import('../../agents/retry.js');
    const { processAgentLifecycleEvent } = await import('../../agents/execution-learning.js');

    // Step 1: Detect and mark crashed agents
    const crashed = await detectCrashedAgents(STALE_THRESHOLD_MS, projectRoot);

    // Step 2: Record each crash as a brain learning event
    for (const agent of crashed) {
      try {
        await processAgentLifecycleEvent(
          {
            agentId: agent.id,
            agentType:
              (agent.agentType as import('../../store/schema/agent-schema.js').AgentType) ??
              'custom',
            taskId: agent.taskId ?? 'unknown',
            taskType: 'unknown',
            outcome: 'failure',
            errorMessage: 'Heartbeat timeout — agent presumed crashed',
            errorType: 'retriable',
            sessionId: agent.sessionId ?? undefined,
          },
          projectRoot,
        );
      } catch (err) {
        if (!isMissingBrainSchemaError(err)) {
          console.warn('[watchdog] Failed to record agent crash event:', err);
        }
      }
    }

    // Step 3: Attempt recovery for all crashed agents
    if (crashed.length > 0) {
      await recoverCrashedAgents(STALE_THRESHOLD_MS, projectRoot);
    }

    // Step 4: Fire onPatrol for observability
    const patrolPayload: OnPatrolPayload = {
      timestamp: new Date().toISOString(),
      watcherId: 'health-watchdog',
      patrolType: 'health',
      scope: `crashed=${crashed.length}`,
    };
    await hooks.dispatch('onPatrol', projectRoot, patrolPayload);
  } catch (err) {
    // Best-effort — never crash the watchdog timer
    console.warn('[watchdog] Tick failed:', err);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle handlers
// ---------------------------------------------------------------------------

/**
 * Handle SessionStart — start the watchdog timer for this project root.
 *
 * Idempotent: if a watchdog is already running for this root (e.g. a second
 * session in the same process), the existing timer is reused.
 *
 * The heartbeat patrol is gated behind `brain.autoCapture`, like all other
 * brain-capture hooks; the progress patrol starts regardless (T14362).
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param _payload - SessionStart payload (unused).
 */
export async function handleWatchdogStart(
  projectRoot: string,
  _payload: SessionStartPayload,
): Promise<void> {
  try {
    await startProgressWatchdog(projectRoot);
  } catch {
    // Never block session start on watchdog errors
  }
  try {
    if (!(await isAutoCaptureEnabled(projectRoot))) return;

    // Idempotency guard — one watchdog per project root
    if (activeWatchdogs.has(projectRoot)) return;

    const timer = setInterval(() => {
      void runWatchdogTick(projectRoot);
    }, WATCHDOG_INTERVAL_MS);
    // T12217: a patrol never keeps a process alive on its own. A one-shot
    // `cleo session start` that armed it otherwise waited for the 3 s exit
    // backstop ("event loop still alive … held by: Timeout"); a long-lived
    // host stays up for its own reasons, and the patrol runs while it does.
    timer.unref();

    activeWatchdogs.set(projectRoot, timer);
  } catch {
    // Never block session start on watchdog errors
  }
}

/**
 * Handle SessionEnd — stop the watchdog timer for this project root.
 *
 * Safe to call when no watchdog is running (no-op).
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param _payload - SessionEnd payload (unused).
 */
export async function handleWatchdogStop(
  projectRoot: string,
  _payload: SessionEndPayload,
): Promise<void> {
  try {
    for (const timers of [activeWatchdogs, activeProgressWatchdogs]) {
      const timer = timers.get(projectRoot);
      if (timer) {
        clearInterval(timer);
        timers.delete(projectRoot);
      }
    }
  } catch {
    // Never block session end on watchdog errors
  }
}

// ---------------------------------------------------------------------------
// Auto-registration
// ---------------------------------------------------------------------------

hooks.register({
  id: 'watchdog-session-start',
  event: 'SessionStart',
  handler: handleWatchdogStart,
  priority: 50,
});

hooks.register({
  id: 'watchdog-session-end',
  event: 'SessionEnd',
  handler: handleWatchdogStop,
  priority: 50,
});
