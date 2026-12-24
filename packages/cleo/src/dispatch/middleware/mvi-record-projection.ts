/**
 * MVI record projection middleware (T9922 / Saga T9855 / E8.3).
 *
 * For the read ops declared in {@link PROJECTION_PLANS} this middleware trims
 * the response data payload down to its essential fields ("Minimum Viable
 * Information") so agents pay a fraction of the token cost they paid before.
 *
 * The user (or the renderer pipeline) opts back into the full record via
 * `--verbose`, `--full`, or `--human` — those flags are captured at CLI parse
 * time in {@link getProjectionOptOut} and read here once per request.
 *
 * `meta.projection` is stamped on every response that ran through this
 * middleware so consumers can distinguish a projected payload from a full
 * record without re-implementing the policy.
 *
 * T12108 (gh#1197): for `tasks.show`, a `--field /data/...` JSON pointer that
 * does not resolve in the MVI projection but does resolve in the full record
 * transparently selects the full projection (see
 * {@link fieldPointerNeedsFullData}).
 *
 * This is distinct from `./projection.ts` (the tier-based domain-access gate)
 * and from `./field-filter.ts` (the LAFS `--fields` parameter). All three can
 * coexist on the same request.
 *
 * @module @cleocode/cleo/dispatch/middleware/mvi-record-projection
 *
 * @epic T9855
 * @task T9922
 * @task T12108
 */

import type { ProjectionMode } from '@cleocode/core';
import {
  applyProjectionPlan,
  PROJECTION_PLANS,
  resolveProjectionMode,
} from '@cleocode/core/dispatch/mvi-projection';
import { extractByJsonPointer, isJsonPointer } from '@cleocode/core/dispatch/projection';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { resolveFieldExtraction } from '@cleocode/lafs/fieldExtraction';
import { allowsCompactProjection, getFieldContext } from '../../cli/field-context.js';
import { extractIdempotencyKeyArg } from '../../cli/idempotency-context.js';
import { getOutputMode } from '../../cli/output-context.js';
import { getProjectionOptOut } from '../../cli/projection-context.js';
import { getSummaryMode } from '../../cli/summary-context.js';
import type { DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/**
 * Resolve the projection mode for a single request.
 *
 * Priority: a per-request override carried as `req.params._projection` wins
 * (used by tests and any internal caller that wants to bypass the global
 * CLI flag). Task search can also request specific fields or verbose rows
 * without setting any process-wide CLI flags.
 */
function resolveModeFor(req: DispatchRequest, expandedSearch: boolean): ProjectionMode {
  const override = req.params?.['_projection'];
  if (override === 'full' || override === 'mvi') return override;
  return resolveProjectionMode(expandedSearch || getProjectionOptOut() || undefined);
}

/**
 * Decide whether the current `--field` JSON pointer needs the FULL record
 * rather than the projected one (T12108 / gh#1197).
 *
 * `--field /data/...` pointers are resolved by `cliOutput` against the whole
 * envelope AFTER this middleware ran, so a pointer into a field the MVI
 * projection strips (`verification`, `acceptance`, `description`, `evidence`)
 * used to fail with `E_FIELD_NOT_FOUND` even though the value exists. When
 * the pointer misses in the projected data but resolves in the unprojected
 * data, the caller asked for one scalar either way — select the fuller
 * projection transparently.
 *
 * Only `/data/...` pointers are considered; `/meta/...` and `/page/...`
 * pointers never address record fields.
 *
 * @internal
 * @task T12108
 */
function fieldPointerNeedsFullData(fullData: unknown, projectedData: unknown): boolean {
  const field = getFieldContext().field;
  if (!field || !isJsonPointer(field) || !field.startsWith('/data/')) return false;
  const pointer = field.slice('/data'.length);
  return (
    extractByJsonPointer(projectedData, pointer) === undefined &&
    extractByJsonPointer(fullData, pointer) !== undefined
  );
}

/**
 * Apply the lead default before pagination, only for direct CLI reads. For a
 * lead's `focus --full` it only asks for every note, which the compact view names.
 */
async function leadFullView(
  req: DispatchRequest,
  op: string,
  mode: ProjectionMode,
): Promise<string | undefined> {
  if (req.source !== 'cli' || !req.sessionId) return;
  if (mode === 'full') {
    if (op !== 'focus.show') return;
    const { holdsLeadSeat } = await import('@cleocode/core/sessions/terminal-identity');
    if (await holdsLeadSeat(getProjectRoot(), req.sessionId))
      req.params = { ...req.params, allNotes: true };
    return;
  }
  if (
    !allowsCompactProjection() ||
    getOutputMode() !== 'envelope' ||
    getSummaryMode()
  )
    return;

  // Other commands (labels, update, batch show) consume these same operations.
  const { argv } = extractIdempotencyKeyArg(process.argv.slice(2));
  const [verb] = argv;
  const params = req.params ?? {};
  const page =
    (op === 'tasks.find' && verb === 'find') ||
    (op === 'tasks.list' && (verb === 'list' || verb === 'ls'));
  if (page) {
    if (params.limit !== undefined || params.compact) return;
  } else if (op === 'tasks.show' && verb === 'show') {
    if (
      Object.keys(params).some((k) => k !== 'taskId') ||
      argv.slice(1).filter((word) => !word.startsWith('-')).length !== 1
    )
      return;
  } else if (
    !(op === 'focus.show' && verb === 'focus') &&
    !(op === 'orchestrate.status' && verb === 'orchestrate' && !params.epicId)
  )
    return;

  const { holdsLeadSeat } = await import('@cleocode/core/sessions/terminal-identity');
  if (!(await holdsLeadSeat(getProjectRoot(), req.sessionId))) return;
  if (op === 'orchestrate.status') return 'cleo orchestrate status --all';
  const { shellQuote } = await import('@cleocode/core/lib/shell-quote');
  // The token ceiling and the five-note window would cut a hold before the
  // lead view can keep it.
  if (op === 'focus.show') req.params = { ...params, allNotes: true };
  if (!page) return `cleo ${verb} ${shellQuote(String(params.taskId ?? params.id))} --full`;

  req.params = { ...params, limit: 5 };
  // --all would also change find's status filter. Preserve every supplied
  // filter, including the positional query, exactly as the shell parsed it.
  const end = argv.indexOf('--');
  argv[0] = req.operation;
  argv.splice(end < 0 ? argv.length : end, 0, '--limit', '0', '--verbose');
  return `cleo ${argv.map(shellQuote).join(' ')}`;
}

/**
 * Create the MVI record projection middleware.
 *
 * @returns A `Middleware` that strips response data fields per
 *          {@link PROJECTION_PLANS} and stamps `meta.projection`.
 */
export function createMviRecordProjection(): Middleware {
  return async (
    req: DispatchRequest,
    next: () => Promise<DispatchResponse>,
  ): Promise<DispatchResponse> => {
    // Resolve the mode BEFORE stripping the override token so the per-request
    // override (used by tests and any internal caller) survives the cleanup.
    const search = req.domain === 'tasks' && req.operation === 'find' ? req.params : undefined;
    const fieldsFlag = search?.['fields'];
    const fields =
      typeof fieldsFlag === 'string' ? resolveFieldExtraction({ fieldsFlag }).fields : undefined;
    const mode = resolveModeFor(req, search?.['verbose'] === true || !!fields?.length);

    // Strip the override token so domain handlers don't see it.
    if (req.params && '_projection' in req.params) {
      delete req.params['_projection'];
    }

    const opKey = `${req.domain}.${req.operation}`;
    const hasPlan = PROJECTION_PLANS[opKey] !== undefined;

    const fullView = await leadFullView(req, opKey, mode);
    const response = await next();

    if (!hasPlan && !fullView) return response;

    let appliedMode = mode;
    if (response.success && response.data !== undefined) {
      const projected = applyProjectionPlan(response.data, opKey, mode);
      // T12108 (gh#1197), scoped to tasks.show: a `--field /data/...` pointer
      // that misses in the MVI projection but resolves in the full record
      // transparently selects the fuller projection instead of failing with
      // E_FIELD_NOT_FOUND (e.g. /data/task/verification/gates).
      if (
        mode === 'mvi' &&
        opKey === 'tasks.show' &&
        fieldPointerNeedsFullData(response.data, projected)
      ) {
        appliedMode = 'full';
      } else if (
        fields &&
        req.source !== 'cli' &&
        projected &&
        typeof projected === 'object' &&
        'results' in projected &&
        Array.isArray(projected.results)
      ) {
        // CLI output already filters --fields. Other transports select only row
        // keys here so the page counts and population metadata stay intact.
        const keys = new Set(fields);
        response.data = {
          ...projected,
          results: projected.results.map((row) =>
            Object.fromEntries(Object.entries(row).filter(([key]) => keys.has(key))),
          ),
        };
      } else {
        response.data = projected;
        if (fullView) {
          const { compactLeadRead } = await import('@cleocode/core/sessions/lead-read');
          response.data = compactLeadRead(projected, opKey, fullView);
        }
      }
    }
    // Stamp the choice on every response that ran through a planned op,
    // including errors — agents inspecting an error envelope can still see
    // which mode the request resolved to.
    response.meta.projection = appliedMode;
    return response;
  };
}
