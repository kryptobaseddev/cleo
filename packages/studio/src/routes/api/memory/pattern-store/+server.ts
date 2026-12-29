/**
 * Memory pattern-store write endpoint (T990 Wave 1D).
 *
 * POST /api/memory/pattern-store
 *   body: {
 *     pattern: string,
 *     context: string,
 *     type?: 'workflow' | 'blocker' | 'success' | 'failure' | 'optimization',
 *     impact?: 'low' | 'medium' | 'high',
 *     antiPattern?: string,
 *     mitigation?: string,
 *     examples?: string[]
 *   }
 *   → LAFS envelope { success, data: { id, deduplicated, createdAt, originLinks } }
 *
 * Stores through core's `memoryPatternStore`, as `cleo memory store` does, in
 * the selected project's store. Core opens it, and so migrates it when it is behind; a
 * project without a store answers 503 and none is created.
 * A repeated pattern returns the existing entry with `deduplicated: true`. Task ids in
 * `examples` are linked; an unknown one is named in `originLinks.notLinked`, because the
 * field also holds free text.
 *
 * @task T990
 * @wave 1D
 */

import { getErrorDefinition } from '@cleocode/core/error-catalog';
import { toIsoUtc } from '@cleocode/core/memory/brain-dates.js';
import { memoryPatternStore } from '@cleocode/core/memory/engine-compat.js';
import type { MemoryOriginReport } from '@cleocode/core/memory/origin-links.js';
import type { PatternImpact, PatternType, storePattern } from '@cleocode/core/memory/patterns.js';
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
export interface PatternStoreData {
  id: string;
  deduplicated: boolean;
  createdAt: string;
  /** The tasks this entry was linked to, and what was not linked and why. */
  originLinks: MemoryOriginReport;
}

const VALID_TYPES: readonly PatternType[] = [
  'workflow',
  'blocker',
  'success',
  'failure',
  'optimization',
];
const VALID_IMPACTS: readonly PatternImpact[] = ['low', 'medium', 'high'];

export const POST: RequestHandler = async ({ locals, request }) => {
  const body = await parseJsonBody(request);
  if (isParseError(body)) {
    return json(err('E_VALIDATION', body._parseError), { status: 400 });
  }

  const patternR = requireString(body, 'pattern', 2_000);
  if (!patternR.ok) {
    return json(err('E_VALIDATION', patternR.message), { status: 400 });
  }
  const contextR = requireString(body, 'context', 4_000);
  if (!contextR.ok) {
    return json(err('E_VALIDATION', contextR.message), { status: 400 });
  }

  const typeIn = optionalString(body, 'type');
  const type = VALID_TYPES.find((t) => t === typeIn) ?? 'workflow';
  const impactIn = optionalString(body, 'impact');
  const impact = VALID_IMPACTS.find((i) => i === impactIn) ?? 'medium';
  const antiPattern = optionalString(body, 'antiPattern');
  const mitigation = optionalString(body, 'mitigation');
  const examples = optionalStringArray(body, 'examples');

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
      memoryPatternStore(
        {
          pattern: patternR.value,
          context: contextR.value,
          type,
          impact,
          antiPattern,
          mitigation,
          examples,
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

  const { id, stored, extractedAt, originLinks } = result.data as Awaited<
    ReturnType<typeof storePattern>
  > & { originLinks: MemoryOriginReport };
  return json(
    ok<PatternStoreData>({
      id,
      deduplicated: !stored,
      createdAt: toIsoUtc(extractedAt),
      originLinks,
    }),
  );
};
