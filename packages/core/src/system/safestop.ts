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
import { runWithWriteActorOp } from '../store/sync/write-actor.js';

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

/**
 * Append a note to the caller's open session, where `cleo session show <id>` reads it (T16408).
 *
 * @throws {CleoError} When the caller has no session that is still open; nothing is stored then.
 */
async function addSessionNote(projectRoot: string, note: string): Promise<void> {
  // Loaded on use, as the session engine below.
  const { getSession, requireBoundSession, updateSession } = await import(
    '../store/session-store.js'
  );
  const bound = await requireBoundSession('store the handoff note', projectRoot);
  const accessor = await getTaskAccessor(projectRoot);
  // Read again under the write lock: another process may have ended the session, or added a note.
  await accessor.transaction(async () => {
    const session = bound && (await getSession(bound.id, projectRoot));
    if (session?.status !== 'active') {
      // @sync-invariant none:local-only no row is written without an open session
      throw new CleoError(
        ExitCode.SESSION_NOT_FOUND,
        `The handoff note was not stored: ${session ? `session ${session.id} is ${session.status}` : 'no session is active'}.`,
        {
          fix: session
            ? `Run 'cleo session resume ${session.id}', then the same command again.`
            : "Run 'cleo session start', then the same command again.",
        },
      );
    }
    const entry = `[${new Date().toISOString()}] ${note}`;
    await updateSession(session.id, { notes: [...(session.notes ?? []), entry] }, projectRoot);
  });
}

// SSoT-EXEMPT:engine-migration-T1571
/**
 * Safe stop: signal clean shutdown for agents. It ends the caller's bound
 * session (T12500) as `cleo session end --note` does, with `handoff` as the note (T16277).
 * A note is stored, or refused with what became of it and of the session (T16408): with
 * `noSessionEnd` it goes onto the open session's own notes, and a blank one stops nothing.
 * `-` is no note: it asks for the handoff document of the ended session in the output, and
 * fails when the session does not end.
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
  if (note !== undefined && !note.trim()) {
    // @sync-invariant none:input-shape a blank note is refused before anything is written
    throw new CleoError(ExitCode.INVALID_INPUT, 'The handoff note is empty. Nothing was done.', {
      fix: 'cleo safestop --handoff "<note for the next session>"',
    });
  }

  if (!dryRun && opts?.noSessionEnd) {
    if (note) await addSessionNote(projectRoot, note);
    if (show) warnings.push('The session stays open, so there is no handoff to show.');
  } else if (!dryRun) {
    // Loaded on use, so the barrels that export this module do not load the session engine.
    const { sessionEnd } = await import('../session/engine-ops.js');
    const ended = await sessionEnd(projectRoot, note);
    if (!ended.success && opts?.handoff !== undefined) {
      const { code: codeName, message, exitCode, fix, alternatives } = ended.error;
      const details: Record<string, unknown> = { ...(ended.error.details ?? {}) };
      const outcome = show
        ? 'There is no handoff document to show'
        : `The handoff note ${details['saved'] === true ? 'is' : 'was not'} stored`;
      const state =
        details['ended'] === 'unknown'
          ? 'it is unknown whether the session ended'
          : 'the session did not end';
      // @sync-invariant none:local-only passes the refusal of the session end through
      throw new CleoError(exitCode ?? ExitCode.GENERAL_ERROR, `${outcome}; ${state}: ${message}`, {
        codeName,
        fix,
        alternatives,
        details: { field: 'handoff', ...details },
      });
    }
    sessionEnded = ended.success;
    // Non-fatal without --handoff: a stop goes on without the end, but says why.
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
    // T16357: sync keeps an uncancel only under a restore's name.
    await runWithWriteActorOp('tasks.restore', async () => {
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
    });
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
