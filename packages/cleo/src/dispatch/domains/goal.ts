/**
 * Goal Domain Handler (Dispatch Layer): read a project's goals (T16332).
 *
 * Queries only: `list`, `status`, `progress` and `draft.show`. Nothing here starts,
 * closes, approves or writes a goal.
 *
 * @task T16332
 */

import { getProjectRoot } from '@cleocode/core/project-scope';
import type { DispatchResponse, DomainHandler } from '../types.js';
import { errorResult, handleErrorResult, unsupportedOp, wrapResult } from './_base.js';

/** Dispatch handler for the `goal` domain. */
export class GoalHandler implements DomainHandler {
  /**
   * Run a goal read against the current project.
   *
   * @param operation - A project list, status, progress or draft read.
   * @param params - `slug` for list or draft.show, `taskId` for status or progress.
   */
  async query(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();
    try {
      const projectRoot = getProjectRoot();
      const taskId = typeof params?.['taskId'] === 'string' ? params['taskId'] : undefined;
      switch (operation) {
        case 'list': {
          const slug = params?.['slug'];
          if (slug !== undefined && typeof slug !== 'string')
            return errorResult(
              'query',
              'goal',
              operation,
              'E_INVALID_INPUT', // @sync-invariant none:input-shape a read with a malformed slug; nothing is written
              'Expected a goal slug',
              startTime,
            );
          const { listProjectGoals } = await import('@cleocode/core/goal/read.js');
          return wrapResult(
            await listProjectGoals({ projectRoot, slug }),
            'query',
            'goal',
            operation,
            startTime,
          );
        }
        case 'status': {
          const { hostedGoalStatus } = await import('@cleocode/core/goal/read.js');
          const result = await hostedGoalStatus({ projectRoot, taskId });
          return wrapResult(result, 'query', 'goal', operation, startTime);
        }
        case 'progress': {
          const { goalProgress } = await import('@cleocode/core/goal/read.js');
          const result = await goalProgress({ projectRoot, taskId });
          return wrapResult(result, 'query', 'goal', operation, startTime);
        }
        case 'draft.show': {
          const slug = params?.['slug'];
          if (typeof slug !== 'string' || slug === '') {
            const message = 'slug is required; goal.status lists the drafted goals';
            // @sync-invariant none:input-shape a read without its slug; nothing is written
            return errorResult('query', 'goal', operation, 'E_INVALID_INPUT', message, startTime);
          }
          const { goalDraftShow } = await import('@cleocode/core/goal/read.js');
          const result = await goalDraftShow({ projectRoot, slug });
          return wrapResult(result, 'query', 'goal', operation, startTime);
        }
        default:
          return unsupportedOp('query', 'goal', operation, startTime);
      }
    } catch (error) {
      return handleErrorResult('query', 'goal', operation, error, startTime);
    }
  }

  /**
   * The goal domain has no mutate operations.
   *
   * @param operation - Always unsupported.
   */
  async mutate(operation: string): Promise<DispatchResponse> {
    return unsupportedOp('mutate', 'goal', operation, Date.now());
  }

  /** Declared operations for introspection. */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return { query: ['list', 'status', 'progress', 'draft.show'], mutate: [] };
  }
}
