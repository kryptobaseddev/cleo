/**
 * Memory learning-store write endpoint (T990 Wave 1D).
 *
 * POST /api/memory/learning-store
 *   body: {
 *     insight: string,
 *     source: string,
 *     confidence?: number (0..1),
 *     actionable?: boolean,
 *     application?: string,
 *     applicableTypes?: string[]
 *   }
 *   → LAFS envelope { success, data: { id, deduplicated, createdAt, originLinks } }
 *
 * Stores through core's `memoryLearningStore`, as `cleo memory store` does, in
 * the selected project's store. Core opens it, and so migrates it when it is behind; a
 * project without a store answers 503 and none is created.
 * A repeated insight returns the existing entry with `deduplicated: true`. Core refuses
 * an entry below its minimum confidence. Task ids in `applicableTypes` are linked; an
 * unknown one is named in `originLinks.notLinked`, because the field also holds free text.
 *
 * @task T990
 * @wave 1D
 */

import { getErrorDefinition } from '@cleocode/core/error-catalog';
import { toIsoUtc } from '@cleocode/core/memory/brain-dates.js';
import { memoryLearningStore } from '@cleocode/core/memory/engine-compat.js';
import type { storeLearning } from '@cleocode/core/memory/learnings.js';
import type { MemoryOriginReport } from '@cleocode/core/memory/origin-links.js';
import { runWithConnectionHandle } from '@cleocode/core/sessions/connection-session-handle.js';
import { json } from '@sveltejs/kit';
import { dbExists, withStudioProjectScope } from '$lib/server/cleo-home.js';
import {
  err,
  isParseError,
  ok,
  optionalBool,
  optionalString,
  optionalStringArray,
  optionalUnit,
  parseJsonBody,
  requireString,
} from '../_lafs.js';
import type { RequestHandler } from './$types';

/** Data returned on success. */
export interface LearningStoreData {
  id: string;
  deduplicated: boolean;
  createdAt: string;
  /** The tasks this entry was linked to, and what was not linked and why. */
  originLinks: MemoryOriginReport;
}

export const POST: RequestHandler = async ({ locals, request }) => {
  const body = await parseJsonBody(request);
  if (isParseError(body)) {
    return json(err('E_VALIDATION', body._parseError), { status: 400 });
  }

  const insightR = requireString(body, 'insight', 2_000);
  if (!insightR.ok) {
    return json(err('E_VALIDATION', insightR.message), { status: 400 });
  }
  const sourceR = requireString(body, 'source', 500);
  if (!sourceR.ok) {
    return json(err('E_VALIDATION', sourceR.message), { status: 400 });
  }

  const confidence = optionalUnit(body, 'confidence') ?? 0.5;
  const actionable = optionalBool(body, 'actionable') ?? false;
  const application = optionalString(body, 'application');
  const applicableTypes = optionalStringArray(body, 'applicableTypes');

  const { projectPath, brainDbPath } = locals.projectCtx;
  if (!dbExists(brainDbPath)) {
    return json(err('E_BRAIN_UNAVAILABLE', 'The memory store is unavailable for this project'), {
      status: 503,
    });
  }

  // The caller is a person in a browser, not the session or agent this server was started from.
  // The scope keeps an ambient CLEO_DIR from redirecting the write to another project.
  const result = await runWithConnectionHandle('studio', () =>
    withStudioProjectScope(projectPath, () =>
      memoryLearningStore(
        {
          insight: insightR.value,
          source: sourceR.value,
          confidence,
          actionable,
          application,
          applicableTypes,
        },
        projectPath,
      ),
    ),
  );
  if (!result.success) {
    const { code, message, exitCode } = result.error;
    return json(err(code, message), {
      status: getErrorDefinition(exitCode ?? 1)?.httpStatus ?? 500,
    });
  }

  const { id, stored, createdAt, originLinks } = result.data as Awaited<
    ReturnType<typeof storeLearning>
  > & { originLinks: MemoryOriginReport };
  return json(
    ok<LearningStoreData>({
      id,
      deduplicated: !stored,
      createdAt: toIsoUtc(createdAt),
      originLinks,
    }),
  );
};
