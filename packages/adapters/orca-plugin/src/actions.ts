/**
 * Task writes of the CLEO Orca plugin (T14451): start, complete, block and
 * add a note, each one existing `cleo` verb in the chosen local workspace.
 *
 * The panel asks for confirmation before `complete` and `block`; the palette
 * commands ask by requiring a second run (see `focus.ts`). This module only
 * runs the write: it re-checks the selection against Orca's list, builds the
 * argv with `actionArgv` (which refuses anything else), runs it uncached, and
 * then drops every cached read of that folder so the next read shows the
 * change.
 */

import {
  actionArgv,
  type CleoRunner,
  failure,
  isRecord,
  isTaskAction,
  isTaskId,
} from './cleo-cli.ts';
import type { WorkspaceResolver } from './handlers.ts';
import type { CleoFailure, TaskActionResult } from './protocol.ts';

/** Runs one task write for the panel. Never rejects. */
export type ActionHandler = (
  input: unknown,
  signal: AbortSignal,
) => Promise<TaskActionResult | CleoFailure>;

/**
 * Builds the write handler.
 *
 * @param resolver - Re-checks the panel's selection against Orca's list.
 * @param run - Runs `cleo` without the read cache.
 * @param written - Told the folder of each write that ran, whatever its answer.
 */
export function createActionHandler(
  resolver: WorkspaceResolver,
  run: CleoRunner,
  written: (cwd: string) => void,
): ActionHandler {
  return async (input, signal) => {
    const request: Record<string, unknown> = isRecord(input) ? input : {};
    const { action, taskId } = request;
    const argv = actionArgv(action, taskId, request['text']);
    if (argv === null || !isTaskAction(action) || !isTaskId(taskId)) {
      return failure('invalid-request', 'The task action request is not valid.');
    }
    const target = await resolver.directory(request['selection'], signal);
    if (!target.ok) return target;
    // No signal: a panel closing must not kill `cleo` halfway through a write. It is still
    // bounded by the runner's deadline.
    const answer = await run(argv, { cwd: target.path });
    // A write can land even when its answer is lost (a timeout): drop cached reads anyway.
    written(target.path);
    if (!answer.ok) return answer;
    return { ok: true, taskId, action };
  };
}
