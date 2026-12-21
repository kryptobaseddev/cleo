/**
 * POST /api/project/clean
 *
 * Previews or purges global NEXUS project registry rows matching explicit
 * filter criteria.
 *
 * Data-safety invariants (T15340):
 *   1. Dry-run by default: any request without strict `dryRun: false` performs
 *      a read-only classification preview and never deletes any row.
 *   2. Exact-row confirmation: a live purge (`dryRun: false`) requires
 *      `confirm.rows: [{ projectId, projectPath }, ...]` matching the current
 *      dry-run candidate set 1:1 (same count, IDs, and resolved paths). Any
 *      missing confirmation returns 400 `E_CONFIRMATION_REQUIRED`; any drift
 *      or extra/unconfirmed row returns 409 `E_CONFIRMATION_MISMATCH`.
 *   3. Standing rule — never delete rows of projects whose path may have moved:
 *      any row that is relocated, missing on disk, unreadable, id-mismatched,
 *      on another host, or carrying non-live/divergent location history is
 *      refused (`409 E_PROJECT_MAY_HAVE_MOVED`) and never removed.
 *   4. Scoped deletion: confirmed live purges pass `onlyProjectIds` and
 *      `refuseMissingPaths: true` to {@link cleanProjects} so only the exact
 *      confirmed rows (and their own locations/paths/aliases) are touched.
 *   5. Same-origin CSRF guard is enforced for all mutating `/api/**` routes by
 *      `hooks.server.ts`.
 *
 * @task T722
 * @task T15340
 */

import { resolve } from 'node:path';
import type { NexusProjectsCleanResult } from '@cleocode/contracts/operations/nexus.js';
import {
  cleanProjects,
  InvalidPatternError,
  NoCriteriaError,
} from '@cleocode/core/nexus/projects-clean.js';
import { json } from '@sveltejs/kit';
import { recordAudit } from '$lib/server/audit-log.js';
import type { RequestHandler } from './$types';

/** Single exact-row confirmation entry supplied for a live purge. */
interface CleanConfirmRow {
  /** Immutable project id returned by dry-run preview. */
  projectId: string;
  /** Registered project path returned by dry-run preview. */
  projectPath: string;
}

/** Validated and normalised body for `/api/project/clean`. */
interface CleanBody {
  includeTemp?: boolean;
  includeTests?: boolean;
  includeUnhealthy?: boolean;
  includeNeverIndexed?: boolean;
  pattern?: string;
  dryRun?: boolean;
  confirm?: {
    rows?: unknown;
  };
}

/** Unified description of a matched row Studio refuses to purge. */
interface CleanRefusedRow {
  /** Immutable project id. */
  projectId: string;
  /** Registered project path. */
  projectPath: string;
  /** Why Studio refused to purge this row. */
  reason:
    | 'relocated'
    | 'missing-path-may-have-moved'
    | 'unreadable'
    | 'id-mismatch'
    | 'other-host'
    | 'foreign-root';
  /** Alternate paths discovered for relocated projects. */
  foundAt?: string[];
  /** Different project id declared at the path for id-mismatch rows. */
  declares?: string;
  /** Devices holding the project for other-host rows. */
  devices?: string[];
  /** Suggested CLI remedy. */
  remedy: string;
}

/** Collect all refused/moved rows from a {@link cleanProjects} result. */
function collectRefusedRows(result: NexusProjectsCleanResult): CleanRefusedRow[] {
  const refused: CleanRefusedRow[] = [];
  for (const row of result.relocated ?? []) {
    refused.push({
      projectId: row.projectId,
      projectPath: row.projectPath,
      reason: 'relocated',
      foundAt: row.foundAt,
      remedy: row.remedy,
    });
  }
  for (const row of result.missingPaths ?? []) {
    refused.push({
      projectId: row.projectId,
      projectPath: row.projectPath,
      reason: 'missing-path-may-have-moved',
      remedy: 'cleo doctor projects --dry-run',
    });
  }
  for (const row of result.unreadable ?? []) {
    refused.push({
      projectId: row.projectId,
      projectPath: row.projectPath,
      reason: 'unreadable',
      remedy: 'cleo doctor projects --dry-run',
    });
  }
  for (const row of result.idMismatch ?? []) {
    refused.push({
      projectId: row.projectId,
      projectPath: row.projectPath,
      reason: 'id-mismatch',
      declares: row.declares,
      remedy: 'cleo doctor project-identity',
    });
  }
  for (const row of result.otherHost ?? []) {
    refused.push({
      projectId: row.projectId,
      projectPath: row.projectPath,
      reason: row.host,
      devices: row.devices,
      remedy: 'Run clean on the host that owns this project.',
    });
  }
  return refused;
}

/** Parse and validate `confirm.rows` for a live purge request. */
function parseConfirmedRows(rawRows: unknown): CleanConfirmRow[] | null {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return null;
  const seen = new Set<string>();
  const rows: CleanConfirmRow[] = [];
  for (const item of rawRows) {
    if (!item || typeof item !== 'object') return null;
    const candidate = item as Record<string, unknown>;
    const projectId =
      typeof candidate['projectId'] === 'string' ? candidate['projectId'].trim() : '';
    const projectPath =
      typeof candidate['projectPath'] === 'string' ? candidate['projectPath'].trim() : '';
    if (!projectId || !projectPath || seen.has(projectId)) return null;
    seen.add(projectId);
    rows.push({ projectId, projectPath });
  }
  return rows;
}

/** Compare confirmed rows against preview candidates 1:1 on id and resolved path. */
function matchesExactCandidates(
  confirmed: readonly CleanConfirmRow[],
  candidates: readonly { projectId: string; projectPath: string }[],
): boolean {
  if (confirmed.length !== candidates.length) return false;
  const expectedById = new Map(candidates.map((c) => [c.projectId, resolve(c.projectPath)]));
  for (const row of confirmed) {
    const expectedPath = expectedById.get(row.projectId);
    if (!expectedPath || expectedPath !== resolve(row.projectPath)) {
      return false;
    }
  }
  return true;
}

export const POST: RequestHandler = async ({ request, locals }) => {
  let body: CleanBody = {};

  try {
    const raw = await request.json();
    if (typeof raw === 'object' && raw !== null) {
      body = raw as CleanBody;
    }
  } catch {
    // No body or non-JSON body is acceptable for dry-run validation
  }

  const auditRoot = locals?.projectCtx?.projectPath ?? process.cwd();
  const auditTarget = locals?.projectCtx?.projectId || auditRoot;

  // Safety default: ALWAYS dry-run unless strict boolean `dryRun: false`
  const dryRun = body.dryRun !== false;

  const includeTemp = body.includeTemp === true;
  const includeTests = body.includeTests === true;
  const matchUnhealthy = body.includeUnhealthy === true;
  const matchNeverIndexed = body.includeNeverIndexed === true;
  const pattern =
    typeof body.pattern === 'string' && body.pattern.trim() ? body.pattern.trim() : undefined;

  const filterOpts = {
    includeTemp,
    includeTests,
    matchUnhealthy,
    matchNeverIndexed,
    ...(pattern !== undefined ? { pattern } : {}),
    refuseMissingPaths: true,
  };

  if (dryRun) {
    try {
      const preview = await cleanProjects({ ...filterOpts, dryRun: true });
      const candidates = preview.candidates ?? [];
      const refused = collectRefusedRows(preview);

      recordAudit(auditRoot, {
        actor: 'studio-admin',
        action: 'project.clean',
        target: auditTarget,
        result: 'dry-run',
        detail: `${candidates.length} candidate(s), ${refused.length} refused`,
      });

      return json({
        success: true,
        data: {
          ...preview,
          dryRun: true,
          candidates,
          refused,
          removed: candidates.length,
          paths: candidates.map((c) => c.projectPath),
        },
        meta: { dryRun: true, includeTemp, includeTests },
      });
    } catch (err) {
      return handleCleanError(err, auditRoot, auditTarget, { dryRun: true });
    }
  }

  // Live purge: require explicit confirmation enumerating the exact rows
  const confirmedRows = parseConfirmedRows(body.confirm?.rows);
  if (!confirmedRows) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.clean',
      target: auditTarget,
      result: 'failure',
      detail: 'live purge refused: missing exact row confirmation',
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_CONFIRMATION_REQUIRED',
          message:
            'Live project clean requires explicit confirmation listing the exact rows (`confirm.rows: [{ projectId, projectPath }]`). Run a dry-run preview first.',
        },
        meta: { dryRun: false },
      },
      { status: 400 },
    );
  }

  // Always compute a fresh dry-run preview with moved-project protection first
  let preview: NexusProjectsCleanResult;
  try {
    preview = await cleanProjects({ ...filterOpts, dryRun: true });
  } catch (err) {
    return handleCleanError(err, auditRoot, auditTarget, { dryRun: false });
  }

  const candidates = preview.candidates ?? [];
  const refused = collectRefusedRows(preview);
  const refusedById = new Map(refused.map((row) => [row.projectId, row]));

  // Refuse if ANY confirmed row is a project whose path may have moved
  const confirmedMoved = confirmedRows
    .map((row) => refusedById.get(row.projectId))
    .filter((row): row is CleanRefusedRow => row !== undefined);

  if (confirmedMoved.length > 0) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.clean',
      target: auditTarget,
      result: 'failure',
      detail: `live purge refused: ${confirmedMoved.length} project(s) may have moved`,
      meta: { refused: confirmedMoved },
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_PROJECT_MAY_HAVE_MOVED',
          message:
            'Refusing to purge one or more projects whose path may have moved, is missing, unreadable, id-mismatched, or on another host. Run `cleo doctor projects --dry-run` to inspect and rebind moved projects.',
          details: { refused: confirmedMoved },
        },
        meta: { dryRun: false },
      },
      { status: 409 },
    );
  }

  // Require exact 1:1 match between confirmed rows and safe dry-run candidates
  if (!matchesExactCandidates(confirmedRows, candidates)) {
    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.clean',
      target: auditTarget,
      result: 'failure',
      detail: 'live purge refused: confirmed rows do not match current preview candidates',
    });
    return json(
      {
        success: false,
        error: {
          code: 'E_CONFIRMATION_MISMATCH',
          message:
            'Confirmed rows do not exactly match the current dry-run candidates (projectId and projectPath). Re-run dry-run preview and confirm the exact rows.',
          details: {
            expected: candidates.map((c) => ({
              projectId: c.projectId,
              projectPath: c.projectPath,
            })),
            refused,
          },
        },
        meta: { dryRun: false },
      },
      { status: 409 },
    );
  }

  // Execute scoped purge strictly on the exact confirmed projectIds
  const confirmedIds = confirmedRows.map((row) => row.projectId);
  try {
    const result = await cleanProjects({
      ...filterOpts,
      dryRun: false,
      onlyProjectIds: confirmedIds,
    });
    const postRefused = collectRefusedRows(result);
    const purgedRows = result.receipt?.removed ?? [];

    recordAudit(auditRoot, {
      actor: 'studio-admin',
      action: 'project.clean',
      target: auditTarget,
      result: 'success',
      detail: `purged ${result.purged} confirmed project(s), ${postRefused.length} refused`,
      meta: {
        auditId: result.receipt?.auditId,
        projectIds: purgedRows.map((r) => r.projectId),
      },
    });

    return json({
      success: true,
      data: {
        ...result,
        dryRun: false,
        candidates: purgedRows,
        refused: postRefused,
        removed: result.purged,
        paths: purgedRows.map((r) => r.projectPath),
      },
      meta: { dryRun: false, includeTemp, includeTests },
    });
  } catch (err) {
    return handleCleanError(err, auditRoot, auditTarget, { dryRun: false });
  }
};

/** Map core clean errors to structured 400 LAFS error responses. */
function handleCleanError(
  err: unknown,
  auditRoot: string,
  auditTarget: string,
  meta: Record<string, unknown>,
): Response {
  const code =
    err instanceof NoCriteriaError
      ? 'E_NO_CRITERIA'
      : err instanceof InvalidPatternError
        ? 'E_INVALID_PATTERN'
        : 'E_CLEAN_FAILED';
  const message = err instanceof Error ? err.message : String(err);

  recordAudit(auditRoot, {
    actor: 'studio-admin',
    action: 'project.clean',
    target: auditTarget,
    result: 'failure',
    detail: message,
  });

  return json(
    {
      success: false,
      error: { code, message },
      meta,
    },
    { status: 400 },
  );
}
