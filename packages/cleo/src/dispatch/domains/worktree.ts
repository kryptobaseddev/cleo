/**
 * Worktree Domain Handler (Dispatch Layer)
 *
 * Handles `cleo worktree <operation>` dispatch operations:
 *
 * QUERY operations:
 *   list — structured enumeration of every git worktree attached to the
 *          project with status classification (active|stale|merged|orphan|locked).
 *          Includes sentinel-index entries (T9804 — Claude Code Agent bridge).
 *
 * MUTATE operations:
 *   create      — make the worktree and branch of a task at the one known place,
 *                 or name the one it has already (T16743).
 *   adopt       — register an externally-created worktree (e.g. Claude Code
 *                 Agent `isolation:worktree`) in the CLEO SSoT. Writes to
 *                 `.cleo/worktrees.json` sentinel index (T9804 / D009).
 *   destroy     — explicitly destroy a single agent worktree + update audit log
 *                 + remove sentinel index entry (T9805 AC1).
 *   prune       — remove orphaned + merged worktrees (T9547). Non-interactive;
 *                 the CLI handles per-orphan Y/N prompts and passes the
 *                 confirmed `paths` subset through `params`. Supports
 *                 `idleDays` abandonment-timeout (T9805 AC2).
 *   forceUnlock — clear wedged worktree locks (`.git/index.lock` +
 *                 `git worktree unlock`) for a single task ID (T9547).
 *
 * All mutate ops route through SDK primitives in
 * `packages/core/src/worktree/{prune,force-unlock,worktree-adopt}.ts` and append
 * audit entries to `.cleo/audit/worktree-lifecycle.jsonl`.
 *
 * @task T9546
 * @task T9547
 * @task T9804
 * @task T9805
 * @epic T9515 — worktree-lifecycle bug-fix epic
 * @saga T9800 — SG-WORKTREE-CANON
 */

import type {
  AdoptWorktreeOpts,
  AdoptWorktreeResult,
  DestroyWorktreeOptions,
  DestroyWorktreeResult,
  ForceUnlockWorktreeOpts,
  ForceUnlockWorktreeResult,
  ListWorktreesOpts,
  ListWorktreesResult,
  PreserveWorkerReportsResult,
  PruneOrphanedWorktreesOpts,
  PruneOrphanedWorktreesResult,
  WorktreeSource,
  WorktreeStatusCategory,
} from '@cleocode/contracts';
// T15074: per-module subpaths, never the `@cleocode/core/internal` barrel,
// which loads ~2k modules (the LLM SDKs among them) into every worktree verb.
import { getLogger } from '@cleocode/core/logger';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { forceUnlockWorktree } from '@cleocode/core/worktree/force-unlock';
import { worktreeProcessUse } from '@cleocode/core/worktree/in-use-probe';
import { listWorktrees } from '@cleocode/core/worktree/list';
import { preserveWorkerReports } from '@cleocode/core/worktree/preserve-reports';
import { pruneOrphanedWorktreesByStatus } from '@cleocode/core/worktree/prune';
import { publishTaskBranchOp } from '@cleocode/core/worktree/publish';
import { adoptWorktree } from '@cleocode/core/worktree/worktree-adopt';
import { destroyWorktree, recoverPartialWorktree } from '@cleocode/worktree';
import type { DispatchResponse, DomainHandler } from '../types.js';
import { errorResult, handleErrorResult, unsupportedOp, wrapResult } from './_base.js';

const log = getLogger('domain:worktree');

const ALL_CATEGORIES: readonly WorktreeStatusCategory[] = [
  'active',
  'redundant',
  'keep',
  'unknown',
];

/**
 * Narrow a raw dispatch `params.statusFilter` value into a typed list of
 * {@link WorktreeStatusCategory} values. Accepts either a single string or
 * a string array; unknown categories are silently dropped to keep the
 * dispatch surface forward-compatible.
 *
 * @internal
 */
function coerceStatusFilter(value: unknown): WorktreeStatusCategory[] | undefined {
  if (value === undefined || value === null) return undefined;
  const raw: string[] = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string'
      ? value.split(',').map((s) => s.trim())
      : [];
  const out = raw.filter((s): s is WorktreeStatusCategory =>
    (ALL_CATEGORIES as readonly string[]).includes(s),
  );
  return out.length > 0 ? out : undefined;
}

/**
 * Narrow `params.paths` into a `string[]`. The CLI passes the user-confirmed
 * subset of orphan paths here; non-string entries are dropped.
 *
 * @internal
 */
function coerceStringList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const out = value.filter((v): v is string => typeof v === 'string');
    return out.length > 0 ? out : undefined;
  }
  if (typeof value === 'string') {
    const parts = value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

/**
 * Dispatch domain handler for worktree lifecycle operations.
 *
 * Registered under the `worktree` domain key in {@link createDomainHandlers}.
 *
 * @task T9546
 * @task T9547
 */
export class WorktreeHandler implements DomainHandler {
  /**
   * Handle read-only worktree queries.
   *
   * Supported operations:
   *  - `list` — return a structured listing of every worktree with status
   *             classification. Params: `{ statusFilter?, staleDays? }`.
   */
  async query(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    try {
      switch (operation) {
        case 'list': {
          const opts: ListWorktreesOpts = {
            projectRoot: getProjectRoot(),
            recordUnseen: true,
            statusFilter: coerceStatusFilter(params?.['statusFilter']),
            staleDays:
              typeof params?.['staleDays'] === 'number'
                ? (params['staleDays'] as number)
                : undefined,
          };
          const result = await listWorktrees(opts);
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'query',
            'worktree',
            operation,
            startTime,
          );
        }
        default:
          return unsupportedOp('query', 'worktree', operation, startTime);
      }
    } catch (err) {
      log.error({ err, operation }, 'WorktreeHandler query error');
      return handleErrorResult('query', 'worktree', operation, err, startTime);
    }
  }

  /**
   * Handle worktree mutations.
   *
   * Supported operations:
   *  - `create` — make a task's worktree, or name the existing one. Params:
   *              `{ taskId, base?, purpose?, finish? }`. (T16743)
   *  - `adopt` — register an externally-created worktree in the SSoT. Params:
   *              `{ worktreePath, source?, taskId?, actor?, recover? }`. Returns an
   *              {@link AdoptWorktreeResult} envelope. (T9804)
   *  - `destroy` — explicitly destroy a single agent worktree. Params:
   *                `{ taskId, force?, deleteBranch?, reason? }`. Returns a
   *                {@link DestroyWorktreeResult} envelope (T9805).
   *  - `prune` — remove orphan/merged worktrees. Params:
   *              `{ dryRun?, staleDays?, idleDays?, paths?, actor? }`. Returns a
   *              {@link PruneOrphanedWorktreesResult} envelope.
   *  - `forceUnlock` — clear wedge state for a single worktree. Params:
   *              `{ taskId, actor? }`. Returns a {@link ForceUnlockWorktreeResult}.
   *  - `preserveReports` — store every worktree's `temp/cleo-worker-report.txt`
   *              on its task. Params: `{ dryRun?, actor? }`. Returns a
   *              {@link PreserveWorkerReportsResult}; never deletes (T14694).
   *
   * @task T9547
   * @task T9804
   * @task T9805
   */
  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    try {
      switch (operation) {
        case 'create': {
          const taskId = params?.['taskId'];
          if (typeof taskId !== 'string' || !/^T\d+$/.test(taskId)) {
            return errorResult(
              'mutate',
              'worktree',
              operation,
              // @sync-invariant none:input-shape a malformed argument; nothing is written
              'E_VALIDATION',
              'Missing or malformed taskId (e.g. T16743).',
              startTime,
            );
          }
          const text = (key: string): string | undefined => {
            const value = params?.[key];
            return typeof value === 'string' && value.trim() !== '' ? value : undefined;
          };
          const baseRef = text('base');
          const purpose = text('purpose');
          // Loaded here: the other worktree verbs need none of it.
          const { createTaskWorktree } = await import('@cleocode/core/worktree/create');
          const result = await createTaskWorktree({
            projectRoot: getProjectRoot(),
            taskId,
            ...(baseRef !== undefined ? { baseRef } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(params?.['finish'] === true ? { finish: true } : {}),
          });
          return wrapResult(result, 'mutate', 'worktree', operation, startTime);
        }
        case 'adopt': {
          const worktreePath = params?.['worktreePath'];
          if (typeof worktreePath !== 'string' || worktreePath.length === 0) {
            return errorResult(
              'mutate',
              'worktree',
              operation,
              'E_VALIDATION',
              'Missing required param: worktreePath (pass the path to the worktree directory).',
              startTime,
            );
          }
          const rawSource = params?.['source'];
          const validSources: WorktreeSource[] = ['claude-agent', 'manual', 'adopted'];
          const source: WorktreeSource | undefined =
            typeof rawSource === 'string' && (validSources as string[]).includes(rawSource)
              ? (rawSource as WorktreeSource)
              : undefined;
          const rawTaskId = params?.['taskId'];
          const taskId: string | null | undefined =
            rawTaskId === null
              ? null
              : typeof rawTaskId === 'string' && rawTaskId.length > 0
                ? rawTaskId
                : undefined;
          const projectRoot = getProjectRoot();
          const opts: AdoptWorktreeOpts = {
            projectRoot,
            worktreePath,
            ...(source !== undefined ? { source } : {}),
            ...(taskId !== undefined ? { taskId } : {}),
            ...(typeof params?.['actor'] === 'string' && params['actor'].length > 0
              ? { actor: params['actor'] as string }
              : {}),
          };
          const result = await adoptWorktree(opts);
          if (result.success && params?.['recover'] === true) {
            const recovery = recoverPartialWorktree(
              projectRoot,
              worktreePath,
              result.data.taskId ?? taskId ?? 'unknown',
            );
            const recoveredResult = recovery.success
              ? {
                  success: true as const,
                  data: {
                    ...result.data,
                    recovery,
                  },
                }
              : {
                  success: false as const,
                  error: {
                    code: 'E_WORKTREE_RECOVERY_FAILED',
                    message: recovery.error ?? 'Partial worktree recovery failed.',
                    fix: 'Inspect the worktree, then rerun `cleo worktree adopt <path> --recover` after resolving the reported recovery error.',
                    details: { adopt: result.data, recovery },
                  },
                };
            return wrapResult(
              recoveredResult as Parameters<typeof wrapResult>[0],
              'mutate',
              'worktree',
              operation,
              startTime,
            );
          }
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'destroy': {
          const taskId = params?.['taskId'];
          const worktreePath = params?.['worktreePath'];
          const hasTask = typeof taskId === 'string' && taskId.length > 0;
          const hasPath = typeof worktreePath === 'string' && worktreePath.length > 0;
          if (hasTask === hasPath) {
            return errorResult(
              'mutate',
              'worktree',
              operation,
              'E_VALIDATION',
              'Name exactly one worktree: taskId (e.g. T9805) or worktreePath (T14627).',
              startTime,
            );
          }
          const opts: DestroyWorktreeOptions = {
            ...(hasTask
              ? { taskId: taskId as string }
              : { worktreePath: worktreePath as string, inUse: worktreeProcessUse }),
            force: params?.['force'] === true,
            deleteBranch: params?.['deleteBranch'] !== false,
            ...(typeof params?.['reason'] === 'string' && params['reason'].length > 0
              ? { reason: params['reason'] as string }
              : {}),
          };
          const result = await destroyWorktree(getProjectRoot(), opts);
          const engineResult =
            result.error !== undefined
              ? {
                  success: false as const,
                  error: {
                    code: 'E_DESTROY_FAILED',
                    message: result.error,
                    fix: 'Check worktree state with `cleo worktree list`.',
                  },
                }
              : { success: true as const, data: result };
          return wrapResult(
            engineResult as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'prune': {
          const opts: PruneOrphanedWorktreesOpts = {
            projectRoot: getProjectRoot(),
            dryRun: params?.['dryRun'] === true,
            ...(typeof params?.['staleDays'] === 'number'
              ? { staleDays: params['staleDays'] as number }
              : {}),
            ...(typeof params?.['idleDays'] === 'number'
              ? { staleDays: params['idleDays'] as number }
              : {}),
            ...(coerceStringList(params?.['paths']) !== undefined
              ? { paths: coerceStringList(params?.['paths']) as string[] }
              : {}),
            ...(typeof params?.['actor'] === 'string' && params['actor'].length > 0
              ? { actor: params['actor'] as string }
              : {}),
          };
          const result = await pruneOrphanedWorktreesByStatus(opts);
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'forceUnlock': {
          const taskId = params?.['taskId'];
          if (typeof taskId !== 'string' || taskId.length === 0) {
            return errorResult(
              'mutate',
              'worktree',
              operation,
              'E_VALIDATION',
              'Missing required param: taskId (pass --task-id T####).',
              startTime,
            );
          }
          const opts: ForceUnlockWorktreeOpts = {
            projectRoot: getProjectRoot(),
            taskId,
            ...(typeof params?.['actor'] === 'string' && params['actor'].length > 0
              ? { actor: params['actor'] as string }
              : {}),
          };
          const result = await forceUnlockWorktree(opts);
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'preserveReports': {
          const result = await preserveWorkerReports({
            projectRoot: getProjectRoot(),
            dryRun: params?.['dryRun'] === true,
            ...(typeof params?.['actor'] === 'string' && params['actor'].length > 0
              ? { actor: params['actor'] as string }
              : {}),
          });
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'sweepMerged': {
          const { cleanupMergedWork } = await import('@cleocode/core/internal');
          const result = await cleanupMergedWork({
            projectRoot: getProjectRoot(),
            dryRun: params?.['dryRun'] === true,
            rescue: true,
            ...(params?.['remote'] === false ? { remote: false } : {}),
            ...(typeof params?.['lane'] === 'string' && params['lane'].length > 0
              ? { lane: params['lane'] as string }
              : {}),
          });
          return wrapResult(
            { success: true, data: result } as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        case 'publish': {
          const result = await publishTaskBranchOp({
            worktreePath:
              typeof params?.['path'] === 'string' && params['path'].length > 0
                ? (params['path'] as string)
                : process.cwd(),
            ...(typeof params?.['taskId'] === 'string' && params['taskId'].length > 0
              ? { taskId: params['taskId'] as string }
              : {}),
            ...(typeof params?.['base'] === 'string' && params['base'].length > 0
              ? { base: params['base'] as string }
              : {}),
            ...(typeof params?.['title'] === 'string' && params['title'].length > 0
              ? { title: params['title'] as string }
              : {}),
            noPr: params?.['noPr'] === true,
            dryRun: params?.['dryRun'] === true,
          });
          return wrapResult(
            result as Parameters<typeof wrapResult>[0],
            'mutate',
            'worktree',
            operation,
            startTime,
          );
        }
        default:
          return unsupportedOp('mutate', 'worktree', operation, startTime);
      }
    } catch (err) {
      log.error({ err, operation }, 'WorktreeHandler mutate error');
      return handleErrorResult('mutate', 'worktree', operation, err, startTime);
    }
  }

  /**
   * Declare the operations this domain supports — feeds dispatch introspection
   * and the `cleo --help` rendering pipeline.
   *
   * @returns Query/mutate operation lists.
   */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return {
      query: ['list'],
      mutate: [
        'create',
        'adopt',
        'destroy',
        'prune',
        'forceUnlock',
        'preserveReports',
        'publish',
        'sweepMerged',
      ],
    };
  }
}

// Re-export the result types so dispatch callers that import the handler don't
// also have to reach into @cleocode/contracts.
export type {
  AdoptWorktreeResult,
  DestroyWorktreeResult,
  ForceUnlockWorktreeResult,
  ListWorktreesResult,
  PruneOrphanedWorktreesResult,
};
