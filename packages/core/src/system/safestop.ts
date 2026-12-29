/**
 * Safestop and uncancel core module.
 * @task T4783
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AdminSafestopResult, Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { getTaskAccessor } from '../store/data-accessor.js';

/** What {@link safestop} did. */
export type SafestopResult = AdminSafestopResult;

export interface UncancelResult {
  taskId: string;
  uncancelled: boolean;
  previousStatus: string;
  newStatus: string;
  cascadeCount: number;
  dryRun: boolean;
}

// SSoT-EXEMPT:engine-migration-T1571
/**
 * Safe stop: signal clean shutdown for agents. It ends the caller's bound
 * session (T12500) as `cleo session end --note` does, with `handoff` as the note (T16277).
 * When that end fails, a note given is refused with the reason and the fix, never dropped (T16408).
 * `-` is no note: it asks for the handoff document of the ended session in the output.
 */
export async function safestop(
  projectRoot: string,
  opts?: {
    reason?: string;
    commit?: boolean;
    handoff?: string;
    noSessionEnd?: boolean;
    dryRun?: boolean;
  },
): Promise<SafestopResult> {
  const dryRun = opts?.dryRun ?? false;
  const reason = opts?.reason ?? 'Manual safestop';
  let sessionEnded = false;
  let warnings: string[] = [];
  const show = opts?.handoff === '-';
  const note = show ? undefined : opts?.handoff;
  let handoff = note;

  if (!dryRun && opts?.noSessionEnd) {
    if (note) warnings.push('The session stays open, so the handoff note was not stored.');
    if (show) warnings.push('The session stays open, so there is no handoff to show.');
  } else if (!dryRun) {
    // Loaded on use, so the barrels that export this module do not load the session engine.
    const { sessionEnd } = await import('../session/engine-ops.js');
    const ended = await sessionEnd(projectRoot, note);
    if (!ended.success && note) {
      const { code: codeName, message, exitCode, fix, alternatives } = ended.error;
      // @sync-invariant none:local-only passes the refusal of the session end through
      throw new CleoError(
        exitCode ?? ExitCode.GENERAL_ERROR,
        `The handoff note was not stored: ${message}`,
        { codeName, fix, alternatives },
      );
    }
    sessionEnded = ended.success;
    // Non-fatal without a note: a stop goes on without the end, but says why.
    warnings = ended.success
      ? (ended.data.warnings ?? [])
      : [[ended.error.message, ended.error.fix].filter(Boolean).join(' Fix: ')];
    if (show && ended.success) {
      const { getHandoff } = await import('../sessions/handoff.js');
      const { renderHandoffMarkdown } = await import('../sessions/handoff-markdown.js');
      const { sessionId } = ended.data;
      const stored = await getHandoff(projectRoot, sessionId);
      if (stored) handoff = renderHandoffMarkdown(stored, { sessionId });
    }
  }

  return {
    stopped: !dryRun,
    reason,
    sessionEnded,
    handoff,
    dryRun,
    ...(warnings.length > 0 && { warnings }),
  };
}

/** Uncancel a cancelled task (restore to pending). */
export async function uncancelTask(
  projectRoot: string,
  params: { taskId: string; cascade?: boolean; notes?: string; dryRun?: boolean },
): Promise<UncancelResult> {
  if (!params.taskId) {
    throw new CleoError(ExitCode.INVALID_INPUT, 'taskId is required');
  }

  const taskDbPath = join(projectRoot, '.cleo', 'tasks.db');
  if (!existsSync(taskDbPath)) {
    throw new CleoError(ExitCode.CONFIG_ERROR, 'No tasks.db found');
  }

  const accessor = await getTaskAccessor(projectRoot);
  let task: Task | null;
  try {
    task = await accessor.loadSingleTask(params.taskId);
  } catch {
    throw new CleoError(ExitCode.FILE_ERROR, 'Failed to read tasks.db');
  }

  if (!task) {
    throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${params.taskId}`);
  }
  if (task.status !== 'cancelled') {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `Task ${params.taskId} is not cancelled (status: ${task.status})`,
    );
  }

  const dryRun = params.dryRun ?? false;
  let cascadeCount = 0;

  if (!dryRun) {
    const notes = task.notes ? [...task.notes] : [];
    if (params.notes) {
      notes.push(`[${new Date().toISOString()}] ${params.notes}`);
    }
    await accessor.updateTaskFields(params.taskId, {
      status: 'pending',
      notesJson: JSON.stringify(notes),
    });
    if (params.cascade) {
      const children = await accessor.getChildren(params.taskId);
      for (const child of children) {
        if (child.status === 'cancelled') {
          await accessor.updateTaskFields(child.id, { status: 'pending' });
          cascadeCount++;
        }
      }
    }
  } else if (params.cascade) {
    const children = await accessor.getChildren(params.taskId);
    cascadeCount = children.filter((t) => t.status === 'cancelled').length;
  }

  return {
    taskId: params.taskId,
    uncancelled: !dryRun,
    previousStatus: 'cancelled',
    newStatus: dryRun ? 'cancelled' : 'pending',
    cascadeCount,
    dryRun,
  };
}
