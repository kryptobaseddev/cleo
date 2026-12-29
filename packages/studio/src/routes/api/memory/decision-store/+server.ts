/**
 * Memory decision-store write endpoint (T990 Wave 1D).
 *
 * POST /api/memory/decision-store
 *   body: {
 *     decision: string,
 *     rationale: string,
 *     alternatives?: string[],
 *     taskId?: string,
 *     contextEpicId?: string,
 *     contextPhase?: string
 *   }
 *   → LAFS envelope { success, data: { id, createdAt, originLinks? } }
 *
 * Stores through core's `storeDecision`, as `cleo memory decision-store` does, in
 * the selected project's store. Core opens it, and so migrates it when it is behind; a
 * project without a store answers 503 and none is created.
 * A repeated decision updates the existing one and links it to the task and epic named
 * now. One that does not exist is refused before anything is stored.
 *
 * @task T990
 * @wave 1D
 */

import { engineSuccess } from '@cleocode/contracts/engine-result.js';
import { getErrorDefinition } from '@cleocode/core/error-catalog';
import { cleoErrorToEngineResult } from '@cleocode/core/errors-to-engine';
import { toIsoUtc } from '@cleocode/core/memory/brain-dates.js';
import { storeDecision } from '@cleocode/core/memory/decisions.js';
import { type MemoryOriginReport, requireOriginTask } from '@cleocode/core/memory/origin-links.js';
import { runWithConnectionHandle } from '@cleocode/core/sessions/connection-session-handle.js';
import { json } from '@sveltejs/kit';
import { dbExists, withStudioProjectScope } from '$lib/server/cleo-home.js';
import {
  err,
  isParseError,
  ok,
  optionalString,
  optionalStringArray,
  parseJsonBody,
  requireString,
} from '../_lafs.js';
import type { RequestHandler } from './$types';

/** Data returned on success. */
export interface DecisionStoreData {
  id: string;
  createdAt: string;
  /** What a named task or epic was linked to; absent when none was named. */
  originLinks?: MemoryOriginReport;
}

export const POST: RequestHandler = async ({ locals, request }) => {
  const body = await parseJsonBody(request);
  if (isParseError(body)) {
    return json(err('E_VALIDATION', body._parseError), { status: 400 });
  }

  const decisionR = requireString(body, 'decision', 2_000);
  if (!decisionR.ok) {
    return json(err('E_VALIDATION', decisionR.message), { status: 400 });
  }
  const rationaleR = requireString(body, 'rationale', 10_000);
  if (!rationaleR.ok) {
    return json(err('E_VALIDATION', rationaleR.message), { status: 400 });
  }

  const alternatives = optionalStringArray(body, 'alternatives');
  const taskId = optionalString(body, 'taskId');
  const contextEpicId = optionalString(body, 'contextEpicId');
  const contextPhase = optionalString(body, 'contextPhase');

  const { projectPath, brainDbPath } = locals.projectCtx;
  if (!dbExists(brainDbPath)) {
    return json(err('E_BRAIN_UNAVAILABLE', 'The memory store is unavailable for this project'), {
      status: 503,
    });
  }

  // The caller is a person in a browser, not the session or agent this server was started from.
  // The scope keeps an ambient CLEO_DIR from redirecting the write to another project.
  const result = await runWithConnectionHandle('studio', () =>
    withStudioProjectScope(projectPath, async () => {
      try {
        for (const id of [taskId, contextEpicId]) {
          if (id) await requireOriginTask(projectPath, id);
        }
        // The same defaults as memoryDecisionStore, which takes no epic or phase.
        const row = await storeDecision(projectPath, {
          type: 'technical',
          decision: decisionR.value,
          rationale: rationaleR.value,
          confidence: 'medium',
          outcome: 'pending',
          alternatives,
          contextTaskId: taskId,
          contextEpicId,
          contextPhase,
        });
        return engineSuccess<DecisionStoreData>({
          id: row.id,
          createdAt: toIsoUtc(row.createdAt),
          originLinks: row.originLinks,
        });
      } catch (e) {
        return cleoErrorToEngineResult<DecisionStoreData>(e, 'E_DECISION_STORE');
      }
    }),
  );
  if (!result.success) {
    const { code, message, exitCode } = result.error;
    return json(err(code, message), {
      status: getErrorDefinition(exitCode ?? 1)?.httpStatus ?? 500,
    });
  }

  return json(ok<DecisionStoreData>(result.data));
};
