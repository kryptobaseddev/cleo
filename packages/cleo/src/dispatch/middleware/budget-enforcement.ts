/**
 * MVI token-budget enforcement middleware — the LIVE dispatch chokepoint.
 *
 * Before T11350 the LAFS budget engine (`@cleocode/lafs/budgetEnforcement` via
 * `packages/cleo/src/dispatch/lib/budget.ts`) had ZERO non-test callers — it
 * was dead code. This middleware wires it into the real CLI dispatch response
 * pipeline so that over-budget envelopes are truncated (or rejected with
 * `E_MVI_BUDGET_EXCEEDED`) per the configured {@link BudgetPolicy}.
 *
 * Placement: runs AFTER the MVI record-projection + mutate-minimal-envelope
 * middleware (so it measures the already-trimmed payload) but BEFORE audit +
 * telemetry (so they record the final, budget-enforced byte size).
 *
 * Per-operation ceilings (e.g. `cleo focus` ≤ 1500 tokens) come from
 * {@link BUDGET_POLICIES}; operations without a policy entry pass through
 * untouched — the chokepoint is opt-in by op so we never silently truncate a
 * response that was not designed to be windowed.
 *
 * @module @cleocode/cleo/dispatch/middleware/budget-enforcement
 *
 * @task T11350
 * @task T11352
 * @epic T11285 EP-MVI-PRIMITIVE
 * @saga T11283 SG-COGNITIVE-SUBSTRATE
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { BUDGET_EXCEEDED_CODE, type EnforceBudgetOptions, enforceBudget } from '../lib/budget.js';
import { BUDGET_POLICIES, type BudgetPolicy } from '../lib/budget-ceilings.js';
import type { DispatchError, DispatchRequest, DispatchResponse, Middleware } from '../types.js';

/**
 * Resolve the {@link BudgetPolicy} for a request, if any.
 *
 * A per-request override carried as `req.params._budget` (a non-negative number)
 * wins — used by integration tests and any internal caller that wants to drive
 * the chokepoint without a registered policy. Otherwise the canonical
 * `<domain>.<operation>` policy from {@link BUDGET_POLICIES} applies.
 *
 * @param req - The dispatch request.
 * @returns The resolved policy, or `undefined` when the op is not enforced.
 */
function resolvePolicy(req: DispatchRequest): BudgetPolicy | undefined {
  const override = req.params?.['_budget'];
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    const modeOverride = req.params?.['_budgetMode'];
    const mode =
      modeOverride === 'error' || modeOverride === 'truncate' ? modeOverride : 'truncate';
    return { budget: override, mode };
  }
  const opKey = `${req.domain}.${req.operation}`;
  return BUDGET_POLICIES[opKey];
}

/**
 * Build a budget-exceeded {@link DispatchError} from an enforcement result.
 *
 * @param details - The `_budgetEnforcement` meta block produced by
 *   {@link enforceBudget}.
 * @returns A `DispatchError` carrying `E_MVI_BUDGET_EXCEEDED`.
 */
function budgetExceededError(details: Record<string, unknown>): DispatchError {
  const estimated = typeof details['estimatedTokens'] === 'number' ? details['estimatedTokens'] : 0;
  const budget = typeof details['budget'] === 'number' ? details['budget'] : 0;
  return {
    code: BUDGET_EXCEEDED_CODE,
    exitCode: ExitCode.VALIDATION_ERROR,
    message: `Response exceeds declared MVI budget: estimated ${estimated} tokens, budget ${budget} tokens`,
    details,
    fix: 'Request a narrower view (e.g. add --limit, --field, or a tighter --mvi level) or raise the budget.',
  };
}

/**
 * Name the exact fetch command for each briefing recovery section the budget
 * withheld (T15051): `_withheldFetch` sits beside `_withheld`, so a cold
 * agent reads `projectHandoff`, `lastSession`, `resume` and `memoryContext`
 * with `cleo briefing inject --section <name>`. The module loads only when
 * the briefing was truncated (CLI startup budgets, gate 39).
 *
 * @param req - The dispatch request (its `scope` is repeated in each command).
 * @param response - The budget-enforced `session.briefing.show` response.
 */
async function noteWithheldRecovery(
  req: DispatchRequest,
  response: DispatchResponse,
): Promise<void> {
  const data = response.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const record = data as Record<string, unknown>;
  if (!record['_withheld'] && !record['_capped']) return;
  const { withheldRecoveryCommands } = await import('@cleocode/core/sessions/briefing-recovery');
  const scope = req.params?.['scope'];
  const commands = withheldRecoveryCommands(record, typeof scope === 'string' ? scope : undefined);
  if (commands) record['_withheldFetch'] = commands;
}

/**
 * Create the MVI budget-enforcement middleware.
 *
 * @returns A `Middleware` that enforces {@link BUDGET_POLICIES} (plus the
 *   per-request `_budget` override) on successful responses.
 *
 * @task T11350
 */
export function createBudgetEnforcement(): Middleware {
  return async (
    req: DispatchRequest,
    next: () => Promise<DispatchResponse>,
  ): Promise<DispatchResponse> => {
    const policy = resolvePolicy(req);

    // Strip the override tokens so domain handlers never see them.
    if (req.params) {
      if ('_budget' in req.params) delete req.params['_budget'];
      if ('_budgetMode' in req.params) delete req.params['_budgetMode'];
    }

    // Reject budgets that cannot carry even an empty envelope before a write.
    // The actual result size is only known after execution; overflow then must
    // preserve the successful mutation and its receipt rather than imply rollback.
    if (policy && req.gateway === 'mutate') {
      const meta: DispatchResponse['meta'] = {
        gateway: req.gateway,
        domain: req.domain,
        operation: req.operation,
        source: req.source,
        requestId: req.requestId,
        timestamp: new Date().toISOString(),
        duration_ms: 0,
      };
      const minimum = enforceBudget(
        { success: true, meta, data: {} },
        { budget: policy.budget, mode: 'error' },
      );
      if (minimum.exceeded) {
        return {
          success: false,
          meta,
          data: null,
          error: budgetExceededError({
            budget: policy.budget,
            estimatedTokens: minimum.enforcement.estimatedTokens,
          }),
        };
      }
    }

    const response = await next();

    // Only enforce on successful responses with a payload and a policy.
    if (!policy || !response.success || response.data === undefined) {
      return response;
    }

    const options: EnforceBudgetOptions = {
      budget: policy.budget,
      mode: req.gateway === 'mutate' ? 'error' : policy.mode,
    };
    const { response: enforced, exceeded } = enforceBudget(
      // Bridge the canonical DispatchResponse into the Record shape enforceBudget
      // consumes. Field names (meta/data/success) match 1:1.
      { meta: response.meta, data: response.data, success: response.success },
      options,
    );

    // Carry the (possibly truncated) data + the _budgetEnforcement meta back.
    const enforcedData = enforced['data'];
    const enforcedMeta = (enforced['meta'] ?? response.meta) as DispatchResponse['meta'];

    if (exceeded && req.gateway === 'mutate') {
      // Existing budget metadata reports withinBudget:false and the actual
      // estimate. Keep all committed-result data; never claim budget compliance.
      return { ...response, meta: enforcedMeta };
    }

    if (exceeded) {
      // Overflow that truncation could not (or was told not to) resolve.
      const beDetails = (enforcedMeta['_budgetEnforcement'] ?? {}) as Record<string, unknown>;
      return {
        ...response,
        meta: enforcedMeta,
        success: false,
        data: null,
        error: budgetExceededError(beDetails),
      };
    }

    response.meta = enforcedMeta;
    if (enforcedData !== undefined) {
      response.data = enforcedData;
    }
    if (req.domain === 'session' && req.operation === 'briefing.show') {
      await noteWithheldRecovery(req, response);
    }
    return response;
  };
}
