/**
 * Session-scope parent resolution and task creation with session scope.
 *
 * Provides resolveParentFromSession (3-mechanism parent resolution) and
 * addTaskWithSessionScope (creates a task with session-scope parent inheritance).
 *
 * Extracted from task-engine.ts as part of the T1566 engine-migration epic
 * (ADR-057, ADR-058).
 *
 * Per T9337 / Council 20260515T211404Z, the create-time verifier gate
 * (T9218 / ADR-070) is removed. Enforcement of the anti-scaffold-and-mark-done
 * invariant now lives entirely at `cleo complete` via the ADR-051 evidence-atom
 * Pre-Complete Gate Ritual (commit, files, tool, test-run, decision atoms).
 *
 * @task T1568
 * @task T9337
 * @epic T1566
 * @adr ADR-057
 * @adr ADR-058
 * @adr ADR-051
 */

import type {
  TaskAddIdempotentMatch,
  TaskAddWindowMatch,
  TaskRecord,
  TasksAddParams,
} from '@cleocode/contracts';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { hasActiveSession, resolveBoundSession } from '../store/session-store.js';
import { addTask, toTaskAddOptions } from './add.js';
import { taskToRecord } from './engine-converters.js';
import { findTasks } from './find.js';

/**
 * Where a resolved parent came from.
 *
 * @remarks
 * T12136 (GH #1232/#1238) — `E_CLEO_DEPTH_EXCEEDED` named a parent the caller
 * had never mentioned, because it had been inherited from session state, and
 * the message read as though the caller had asked for it. An explicit argument
 * must always outrank an inference, and an inference that fires must be
 * visible in the output; this discriminant is what makes the second half
 * possible.
 *
 * @task T12136
 */
export type ParentSource = 'explicit' | 'parent-search' | 'session-inference';

/** Result of {@link resolveParentFromSession}. */
export interface ParentResolution {
  /** The resolved parent ID, or `null` when none was determined. */
  resolvedParent: string | null;
  /** Where {@link resolvedParent} came from. */
  parentSource: ParentSource;
  /**
   * Present when the resolution was NOT a plain explicit parent — an
   * inference fired, was declined as stale, or the session lookup failed.
   * Safe to surface verbatim to the caller.
   */
  inferenceNote?: string;
  /** Set when resolution failed outright (e.g. `--parent-search` matched nothing). */
  error?: EngineResult<never>;
}

/**
 * Statuses that disqualify a task from being inherited as a parent.
 *
 * @remarks
 * T12136: session state outlives the work it points at. Inheriting a parent
 * from finished work is never what the caller meant.
 */
const NON_INFERABLE_PARENT_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'cancelled',
  'archived',
]);

/**
 * Resolve the parent task ID through 3 mechanisms in priority order (T090):
 * 1. Explicit --parent flag (already resolved by caller)
 * 2. --parent-search fuzzy title match
 * 3. Session-scoped epic inheritance (when session scope is epic:T###). Only
 *    the caller's BOUND session counts (T12500); an unbound caller inherits
 *    nothing and gets an `inferenceNote` saying why.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Resolution parameters
 * @returns Resolved parent ID or null
 *
 * @task T1568
 * @epic T1566
 */
export async function resolveParentFromSession(
  projectRoot: string,
  params: {
    parent?: string | null;
    parentSearch?: string;
    type?: string;
  },
): Promise<ParentResolution> {
  // 1. Explicit --parent: use as-is. An explicit argument ALWAYS outranks an
  //    inference — this branch must stay first.
  if (params.parent) {
    return { resolvedParent: params.parent, parentSource: 'explicit' };
  }

  const accessor = await getTaskAccessor(projectRoot);

  // 2. --parent-search: fuzzy title match. Still caller-driven, but the ID was
  //    chosen by a search rather than named, so it is reported.
  if (params.parentSearch) {
    const searchResult = await findTasks(
      { query: params.parentSearch, limit: 1 },
      projectRoot,
      accessor,
    );
    if (searchResult.results.length > 0) {
      const match = searchResult.results[0];
      return {
        resolvedParent: match.id,
        parentSource: 'parent-search',
        inferenceNote: `--parent-search "${params.parentSearch}" resolved to ${match.id}`,
      };
    }
    return {
      resolvedParent: null,
      parentSource: 'explicit',
      error: engineError(
        'E_NOT_FOUND',
        `No task found matching --parent-search "${params.parentSearch}"`,
      ) as EngineResult<never>,
    };
  }

  // 3. Session-scoped epic inheritance (non-epic tasks only).
  //
  // T12136 (GH #1232/#1238): this is the SECOND session-derived inference site
  // — the CLI's `inferTaskAddParams` infers from the session's `current` task
  // pointer, while this one infers from `session.scope.epicId`. The CLI path
  // sets `params.parent` before reaching here, so this branch is what
  // NON-CLI callers (SDK, dispatch, MCP) actually hit, and it was equally
  // silent. Fixing only the CLI would have left the programmatic path in
  // exactly the state the issues describe.
  if (params.type !== 'epic') {
    try {
      // T12500: inherit only from the CALLER's bound session. The newest
      // active row is another agent's scope whenever this caller is unbound.
      const session = (await resolveBoundSession(projectRoot))?.session ?? null;
      if (!session && (await hasActiveSession(projectRoot))) {
        // Say so rather than dropping the inheritance silently: before T12500
        // this caller would have inherited the newest session's epic.
        return {
          resolvedParent: null,
          parentSource: 'explicit',
          inferenceNote:
            'no session is bound to this terminal, so no parent was inherited from a ' +
            "session's epic scope; pass --parent <id>, or bind with 'cleo session start' / " +
            "'cleo session resume <id>' / CLEO_SESSION_ID",
        };
      }
      if (session?.scope?.type === 'epic' && session.scope.epicId) {
        const epicId = session.scope.epicId;
        // Do not inherit from an epic that is already finished — a session
        // scope outlives the work it points at.
        const epic = await accessor.loadSingleTask(epicId);
        if (epic && NON_INFERABLE_PARENT_STATUSES.has(epic.status)) {
          return {
            resolvedParent: null,
            parentSource: 'explicit',
            inferenceNote:
              `declined to inherit parent ${epicId} from the session's epic scope ` +
              `because it is '${epic.status}'; pass --parent <id> explicitly`,
          };
        }
        return {
          resolvedParent: epicId,
          parentSource: 'session-inference',
          inferenceNote:
            `no parent given; inherited ${epicId} from the session's epic scope, ` +
            'not from this command',
        };
      }
    } catch (err: unknown) {
      // Still non-fatal, but no longer indistinguishable from "no session
      // scope" — a broken lookup used to look identical to a clean one.
      return {
        resolvedParent: null,
        parentSource: 'explicit',
        inferenceNote: `session lookup for parent inference failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  return { resolvedParent: null, parentSource: 'explicit' };
}

/**
 * Create a new task with session-scope parent resolution.
 *
 * Replaces taskCreate from task-engine.ts. Wraps addTask with the 3-mechanism
 * parent resolution logic (explicit parent, parent-search, session epic scope).
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Task creation parameters
 * @returns EngineResult with the created task record and duplicate flag
 *
 * @task T1568
 * @epic T1566
 */
export async function addTaskWithSessionScope(
  projectRoot: string,
  params: TasksAddParams,
): Promise<
  EngineResult<{
    task: TaskRecord;
    duplicate: boolean;
    dryRun?: boolean;
    warnings?: string[];
    /**
     * IDs of done ancestors reopened because this child was added under a done
     * parent (PM-Core V2 design-point 5). @saga T10538
     */
    reopenedAncestors?: string[];
    autoDecomposed?: { childId: string; movedAcceptance: string[] };
    /** The idempotency key matched an existing task; nothing was created (T14871). */
    idempotent?: TaskAddIdempotentMatch;
    /** A keyless retry matched by the retry window; nothing was created (T14871). */
    duplicateOf?: TaskAddWindowMatch;
    /**
     * Present when the parent was NOT a plain explicit argument — an inference
     * fired, was declined as stale, or the session lookup failed.
     *
     * @remarks
     * T12136 (GH #1232/#1238): an inference that fires must be visible in the
     * output. It was previously announced only through the CLI's `humanInfo`,
     * which is silent under `--json`/`--quiet`, so programmatic callers — the
     * ones that then hit `E_CLEO_DEPTH_EXCEEDED` naming a task they had never
     * mentioned — never saw it.
     */
    parentInference?: { parentSource: ParentSource; note: string };
  }>
> {
  try {
    const { resolvedParent, parentSource, inferenceNote, error } = await resolveParentFromSession(
      projectRoot,
      {
        parent: params.parent,
        parentSearch: params.parentSearch,
        type: params.type,
      },
    );

    if (error) {
      return error as EngineResult<{
        task: TaskRecord;
        duplicate: boolean;
        dryRun?: boolean;
        warnings?: string[];
        reopenedAncestors?: string[];
        autoDecomposed?: { childId: string; movedAcceptance: string[] };
        idempotent?: TaskAddIdempotentMatch;
        duplicateOf?: TaskAddWindowMatch;
      }>;
    }

    const accessor = await getTaskAccessor(projectRoot);
    const result = await addTask(
      {
        ...toTaskAddOptions(params),
        parentId: resolvedParent,
        // T14871: `cleo add` / MCP tasks.add answer a keyless retry with the
        // task this session just filed (same title and parent).
        retryWindowDedup: true,
        // T12136: so `E_CLEO_DEPTH_EXCEEDED` can say the parent was inherited
        // rather than named. The CLI may already have decided this upstream.
        parentSource:
          params.parentSource === 'session-inference' || parentSource === 'session-inference'
            ? 'session-inference'
            : 'explicit',
      },
      projectRoot,
      accessor,
    );

    return engineSuccess({
      task: taskToRecord(result.task),
      duplicate: result.duplicate ?? false,
      dryRun: params.dryRun,
      ...(result.idempotent && { idempotent: result.idempotent }),
      ...(result.duplicateOf && { duplicateOf: result.duplicateOf }),
      // T12136: report the inference on the machine-readable channel.
      ...(inferenceNote ? { parentInference: { parentSource, note: inferenceNote } } : {}),
      ...(result.warnings?.length && { warnings: result.warnings }),
      // T10538 / design-point 5 — surface the ancestor reopen to the caller.
      ...(result.autoDecomposed && { autoDecomposed: result.autoDecomposed }),
      ...(result.reopenedAncestors?.length && {
        reopenedAncestors: result.reopenedAncestors,
      }),
    });
  } catch (err: unknown) {
    // T9940: preserve CleoError LAFS codes; non-CleoError falls through to
    // E_INTERNAL (not the misleading E_NOT_INITIALIZED blanket label).
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to add task with session scope');
  }
}
