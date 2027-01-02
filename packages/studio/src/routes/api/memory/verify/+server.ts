/**
 * Memory verify write endpoint (T990 Wave 1D).
 *
 * POST /api/memory/verify
 *   body: { id: string, agent?: string }
 *   → LAFS envelope { success, data: { id, table, verified, promotedAt } }
 *
 * Marks an entry of any kind as verified through core's `verifyMemoryEntry`, as
 * `cleo memory verify` does, in the selected project's store. An unknown or
 * invalidated entry answers 404, a project without a store 503.
 *
 * Ground-truth promotion is owner/cleo-prime only; this endpoint
 * inherits the Studio's localhost-only auth posture and does NOT
 * emit an audit event yet (T990 Wave 1D is UI-only — the core audit
 * trail lives in the CLI `cleo memory verify` op).
 *
 * @task T990
 * @wave 1D
 */

import { getErrorDefinition } from '@cleocode/core/error-catalog';
import { cleoErrorToEngineResult } from '@cleocode/core/errors-to-engine';
import { toIsoUtc } from '@cleocode/core/memory/brain-dates.js';
import {
  type VerifyMemoryEntryResult,
  verifyMemoryEntry,
} from '@cleocode/core/memory/public-api.js';
import { json } from '@sveltejs/kit';
import { dbExists, withStudioProjectScope } from '$lib/server/cleo-home.js';
import { err, isParseError, ok, parseJsonBody, requireString } from '../_lafs.js';
import type { RequestHandler } from './$types';

/** Data returned on success. */
export interface VerifyData {
  id: string;
  table: string;
  verified: number;
  /** Null when the entry was verified before. */
  promotedAt: string | null;
}

export const POST: RequestHandler = async ({ locals, request }) => {
  const body = await parseJsonBody(request);
  if (isParseError(body)) {
    return json(err('E_VALIDATION', body._parseError), { status: 400 });
  }

  const idR = requireString(body, 'id', 80);
  if (!idR.ok) {
    return json(err('E_VALIDATION', idR.message), { status: 400 });
  }

  const { projectPath, brainDbPath } = locals.projectCtx;
  if (!dbExists(brainDbPath)) {
    return json(err('E_BRAIN_UNAVAILABLE', 'The memory store is unavailable for this project'), {
      status: 503,
    });
  }

  // The scope keeps an ambient CLEO_DIR from redirecting the write to another project.
  const result = await withStudioProjectScope(projectPath, () =>
    verifyMemoryEntry(projectPath, idR.value),
  ).catch((e: unknown) => cleoErrorToEngineResult<VerifyMemoryEntryResult>(e, 'E_BRAIN_WRITE'));
  if (!result.success) {
    const { code, message, exitCode } = result.error;
    return json(err(code, message), {
      status: getErrorDefinition(exitCode ?? 1)?.httpStatus ?? 500,
    });
  }

  const { id, table, verifiedAt } = result.data;
  return json(
    ok<VerifyData>({ id, table, verified: 1, promotedAt: verifiedAt && toIsoUtc(verifiedAt) }),
  );
};
