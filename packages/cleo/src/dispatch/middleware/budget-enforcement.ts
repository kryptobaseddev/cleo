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
import {
  capEnvelopeData,
  compactEmptyRootEvidence,
  ENVELOPE_DATA_BYTE_CAP,
  historicalHandoffPreview,
  MAX_TRIMMED_PATHS,
  writtenInstructions,
} from '@cleocode/core/dispatch/mvi-projection';
import { projectionFieldBytes } from '@cleocode/lafs/budgetEnforcement';
import { getFieldContext } from '../../cli/field-context.js';
import { getProjectionOptOut } from '../../cli/projection-context.js';
import {
  BUDGET_EXCEEDED_CODE,
  type EnforceBudgetOptions,
  enforceBudget,
  isWithinBudget,
} from '../lib/budget.js';
import {
  BUDGET_POLICIES,
  type BudgetPolicy,
  ENVELOPE_BYTE_CAP_VIEWS,
} from '../lib/budget-ceilings.js';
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
 * Cut a default envelope of a byte-capped operation to the documented cap
 * (T15046). `--full`/`--verbose`/`--human` and `--field` ask for more and
 * skip it.
 *
 * @param req - The dispatch request.
 * @param response - The successful response; its `data` is replaced when cut.
 * @param fullViewOverride - The caller's own full-view command (`_capView`
 *   param), for a command that reuses a capped op, e.g. `cleo memory stats`.
 */
function applyByteCap(
  req: DispatchRequest,
  response: DispatchResponse,
  fullViewOverride: string | undefined,
  capBytes = ENVELOPE_DATA_BYTE_CAP,
): void {
  if (!isByteCapped(req)) return;
  const sessionId = req.params?.['sessionId'];
  const fullView = isDebriefShow(req)
    ? `cleo session show ${typeof sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(sessionId) ? sessionId : '<id>'} --include debrief --full`
    : (fullViewOverride ?? ENVELOPE_BYTE_CAP_VIEWS[`${req.domain}.${req.operation}`] ?? '');
  response.data = capEnvelopeData(response.data, { fullView, capBytes }).data;
}

function isDebriefShow(req: DispatchRequest): boolean {
  return (
    req.domain === 'session' && req.operation === 'show' && req.params?.['include'] === 'debrief'
  );
}

/**
 * Whether a request's default envelope is byte-capped: its op is listed in
 * {@link ENVELOPE_BYTE_CAP_VIEWS} and the caller asked for no fuller view.
 *
 * @param req - The dispatch request.
 * @returns True when {@link applyByteCap} cuts the response.
 */
function isByteCapped(req: DispatchRequest): boolean {
  return (
    (isDebriefShow(req) ||
      ENVELOPE_BYTE_CAP_VIEWS[`${req.domain}.${req.operation}`] !== undefined) &&
    !getProjectionOptOut() &&
    !getFieldContext().field
  );
}

/**
 * Whether the caller asked for the full view of a byte-capped op
 * (`--full`/`--verbose`/`--human`) with no explicit `_budget`: the full view
 * the cap marker names must deliver the whole payload, so the op's token
 * policy is skipped too (T15046).
 *
 * @param req - The dispatch request.
 * @returns True when no token policy applies to the request.
 */
function wantsFullView(req: DispatchRequest): boolean {
  return (
    (ENVELOPE_BYTE_CAP_VIEWS[`${req.domain}.${req.operation}`] !== undefined ||
      (req.domain === 'focus' && req.operation === 'show')) &&
    (getProjectionOptOut() ||
      req.params?.['allNotes'] === true ||
      (req.domain === 'session' &&
        req.operation === 'briefing.show' &&
        getFieldContext().field?.startsWith('/') === true)) &&
    req.params?.['_budget'] === undefined
  );
}

/**
 * Name the exact fetch command for each briefing recovery section the budget
 * withheld (T15051): `_withheldFetch` sits beside `_withheld`, so a cold
 * agent reads `projectHandoff`, `lastSession`, `resume` and `memoryContext`
 * with `cleo briefing inject --section <name>`. Sections the byte cap
 * shortened (`_capped.trimmed`) count too. The module loads only when the
 * briefing was truncated (CLI startup budgets, gate 39).
 *
 * @param req - The dispatch request (its `scope` is repeated in each command).
 * @param response - The projected briefing or session start receipt.
 * @param original - The source before projection, for optional historical context.
 * @param policy - The briefing token ceiling, when applicable.
 * @returns Bytes for the recovery fields if adding their commands requires a refit.
 */
async function noteWithheldRecovery(
  req: DispatchRequest,
  response: DispatchResponse,
  original?: unknown,
  policy?: BudgetPolicy,
): Promise<number | undefined> {
  if (req.domain !== 'session' || !['briefing.show', 'start'].includes(req.operation)) return;
  const root = response.data;
  const data =
    req.operation === 'start'
      ? root && typeof root === 'object' && 'briefing' in root && root.briefing
      : root;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const record = data as Record<string, unknown>;
  if (!record['_withheld'] && !record['_capped']) return;
  const { briefingRecoveryCommand, withheldRecoveryCommands } = await import(
    '@cleocode/core/sessions/briefing-recovery'
  );
  const scope = req.params?.['scope'];
  const source =
    req.operation === 'start' && original && typeof original === 'object' && 'briefing' in original
      ? original.briefing
      : original;
  const commands = withheldRecoveryCommands(
    record,
    typeof scope === 'string' ? scope : undefined,
    source,
  );
  if (commands) record['_withheldFetch'] = commands;
  if (!commands || !original || original === root) return;
  // Refit only for required fetch commands. The next cut may add a
  // command, so report its actual cost each time. The preview comes last.
  if (Buffer.byteLength(JSON.stringify(root)) > ENVELOPE_DATA_BYTE_CAP) {
    return Buffer.byteLength(JSON.stringify({ _withheldFetch: commands })) - 1;
  }
  const fits = () =>
    Buffer.byteLength(JSON.stringify(root)) <= ENVELOPE_DATA_BYTE_CAP &&
    (!policy || isWithinBudget({ meta: response.meta, data: root }, policy.budget));
  const full = commands['projectHandoff'] ? historicalHandoffPreview(original, record) : undefined;
  const restoreChanges = (): undefined => {
    const latest = writtenInstructions(original, record);
    if (latest) {
      const previous = record['lastSession'];
      record['lastSession'] = latest;
      if (!fits()) record['lastSession'] = previous;
    }
  };
  if (!full) return restoreChanges();
  const offer = (candidate: object) => {
    record['historicalHandoff'] = candidate;
    if (fits()) return true;
    // A start can have an intact board and no withheld lesson. Charge the
    // exact resume read and its disclosure before trading empty evidence for
    // the writer's instructions. A failed offer leaves the receipt intact.
    if (req.operation === 'start' && !commands['resume'] && 'nextActions' in candidate) {
      const cap = record['_capped'];
      const resume = record['resume'];
      const compact = compactEmptyRootEvidence(resume);
      if (
        compact &&
        cap &&
        typeof cap === 'object' &&
        'trimmed' in cap &&
        Array.isArray(cap.trimmed) &&
        cap.trimmed.length < MAX_TRIMMED_PATHS &&
        'trimmedCount' in cap &&
        typeof cap.trimmedCount === 'number'
      ) {
        record['resume'] = compact;
        record['_capped'] = {
          ...cap,
          trimmed: [...cap.trimmed, '/resume'],
          trimmedCount: cap.trimmedCount + 1,
        };
        commands['resume'] = briefingRecoveryCommand('resume', {
          scope: typeof scope === 'string' ? scope : undefined,
        });
        if (fits()) return true;
        Reflect.deleteProperty(commands, 'resume');
        record['_capped'] = cap;
        record['resume'] = resume;
      }
    }
    // Session start also carries a separate predecessor receipt. Prefer a complete
    // handoff and an exact lesson read over duplicating the lesson prose. Keep
    // owner guidance inline and revert if the trade still leaves too little room.
    const lessons = record['lessons'];
    if (
      req.operation === 'start' &&
      commands['lessons'] &&
      Array.isArray(lessons) &&
      lessons.length === 1
    ) {
      const { id, scope, _next } = lessons[0] ?? {};
      if (typeof id === 'string' && id && _next?.fetch === `cleo memory fetch ${id}`) {
        record['lessons'] = [{ id, scope, _next }];
        if (fits()) return true;
        if (commands['resume']) {
          const resume = record['resume'];
          const compact = compactEmptyRootEvidence(resume);
          if (compact) {
            record['resume'] = compact;
            if (fits()) return true;
            record['resume'] = resume;
          }
        }
        record['lessons'] = lessons;
      }
    }
    Reflect.deleteProperty(record, 'historicalHandoff');
    return false;
  };
  // Historical heads are optional. Keep the complete plan ahead of them.
  const { prHeads, ...preview } = full;
  if (prHeads?.length && offer(full)) return restoreChanges();
  if (offer(preview)) return restoreChanges();
  const short = historicalHandoffPreview(original, record, true);
  if (short?.nextActions?.some((step: string, i: number) => step !== preview.nextActions?.[i])) {
    if (offer(short)) return restoreChanges();
    if ('nextAction' in short && offer({ ...short, nextAction: undefined }))
      return restoreChanges();
  }
  // Never lose the earlier hold just because its associated plan is large.
  if ('nextAction' in preview) {
    const { nextAction: hint, ...plan } = preview;
    if ((!hint || preview.nextActions?.includes(hint)) && offer(plan)) return restoreChanges();
    if (!preview.nextActions?.length) {
      offer({
        sessionId: preview.sessionId,
        note: preview.note,
        actionPrStatus: preview.actionPrStatus,
        blockers: preview.blockers,
      });
      return restoreChanges();
    }
    const { authority, endedAt, sessionId, note, actionPrStatus, blockers, nextActions } = preview;
    const hold = { sessionId, note, actionPrStatus, blockers };
    // Never promote a later hint to step one. A partial plan must disclose its size.
    const offerHold = (candidate: object) =>
      offer({ authority, endedAt, ...candidate }) || offer(candidate);
    const step = (nextAction: string) =>
      offerHold({ ...hold, nextAction, nextActionCount: nextActions.length }) ||
      (nextActions.length === 1 && offerHold({ ...hold, nextAction }));
    if (
      !step(nextActions[0]) &&
      !(
        short?.nextActions?.[0] &&
        short.nextActions[0] !== nextActions[0] &&
        step(short.nextActions[0])
      )
    ) {
      offerHold(hold);
    }
  }
  return restoreChanges();
}

/**
 * A task projection cannot recover a whole summary already dropped by token
 * truncation. Fit a project briefing first, including the bytes of its actual
 * fetch commands, then verify the result against the original token ceiling.
 */
async function fitProjectBriefing(
  req: DispatchRequest,
  response: DispatchResponse,
  policy: BudgetPolicy,
  fullView: string,
) {
  const original = response.data;
  if (!original || typeof original !== 'object') return;
  const resume = 'resume' in original && original.resume;
  const last = 'lastSession' in original && original.lastSession;
  const hasBoard = resume && typeof resume === 'object' && 'projectAnchors' in resume;
  const hasHandoff = last && typeof last === 'object' && 'handoff' in last && last.handoff;
  if (!hasBoard && !hasHandoff) return;
  let reserve: number | undefined;
  for (
    let capBytes = ENVELOPE_DATA_BYTE_CAP;
    capBytes >= 1024;
    capBytes =
      reserve && ENVELOPE_DATA_BYTE_CAP - reserve < capBytes
        ? ENVELOPE_DATA_BYTE_CAP - reserve
        : Math.floor(capBytes * 0.8)
  ) {
    const cut = capEnvelopeData(original, { fullView, capBytes });
    // A bare cap disclosure cannot serve as a project briefing.
    if (!cut.data || typeof cut.data !== 'object') continue;
    if (hasBoard && !('resume' in cut.data)) continue;
    if (hasHandoff && !('lastSession' in cut.data)) continue;
    const candidate = { ...response, meta: { ...response.meta }, data: cut.data };
    reserve = await noteWithheldRecovery(req, candidate, original, policy);
    if (Buffer.byteLength(JSON.stringify(candidate.data), 'utf8') > ENVELOPE_DATA_BYTE_CAP)
      continue;
    const check = enforceBudget(
      { meta: candidate.meta, data: candidate.data, success: true },
      { budget: policy.budget, mode: 'error' },
    );
    if (check.exceeded) continue;
    candidate.meta['_budgetEnforcement'] = {
      budget: policy.budget,
      estimatedTokens: check.enforcement.estimatedTokens,
      withinBudget: true,
      mode: policy.mode,
      truncated: cut.capped,
    };
    return candidate;
  }
  return undefined;
}

/**
 * The token ceiling drops the trailing `recentNotes` of `cleo focus` first.
 * Put back the notes that state a hold, in full and over the ceiling if need be:
 * a reader must never miss a "do not merge" (T15671). The omission marker then
 * counts only the ordinary notes that stay out.
 *
 * @param before - The focus record before truncation.
 * @param after - The truncated record; changed in place.
 */
async function restoreFocusHolds(before: unknown, after: unknown): Promise<void> {
  if (!isRecord(before) || !isRecord(after) || after['recentNotes'] !== undefined) return;
  const notes = before['recentNotes'];
  if (!Array.isArray(notes)) return;
  const { isHoldNote } = await import('@cleocode/core/sessions/lead-read');
  const holds = notes.filter((note) => isHoldNote(String(note)));
  if (holds.length === 0) return;
  const ordinary = notes.filter((note) => !holds.includes(note));
  after['recentNotes'] = holds;
  const withheld = after['_withheld'];
  if (!isRecord(withheld)) return;
  if (ordinary.length > 0) withheld['recentNotes'] = projectionFieldBytes(ordinary);
  else delete withheld['recentNotes'];
  const fields = after['_truncatedFields'];
  if (ordinary.length === 0 && Array.isArray(fields))
    after['_truncatedFields'] = fields.filter((field) => field !== 'recentNotes');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    const policy = wantsFullView(req) ? undefined : resolvePolicy(req);
    const capView = req.params?.['_capView'];
    const fullViewOverride = typeof capView === 'string' ? capView : undefined;

    // Strip the override tokens so domain handlers never see them.
    if (req.params) {
      if ('_budget' in req.params) delete req.params['_budget'];
      if ('_budgetMode' in req.params) delete req.params['_budgetMode'];
      if ('_capView' in req.params) delete req.params['_capView'];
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

    // Only enforce on successful responses with a payload.
    if (!response.success || response.data === undefined) return response;
    if (!policy) {
      const original = response.data;
      applyByteCap(req, response, fullViewOverride);
      if (req.domain === 'session' && req.operation === 'start' && response.data !== original) {
        // Refit the original receipt only if the nested recovery commands put it over budget.
        let reserve = await noteWithheldRecovery(req, response, original);
        let cap = ENVELOPE_DATA_BYTE_CAP;
        while (
          Buffer.byteLength(JSON.stringify(response.data)) > ENVELOPE_DATA_BYTE_CAP &&
          cap > 1024
        ) {
          cap =
            reserve && ENVELOPE_DATA_BYTE_CAP - reserve < cap
              ? Math.max(1024, ENVELOPE_DATA_BYTE_CAP - reserve)
              : Math.max(1024, Math.floor(cap * 0.9));
          response.data = original;
          applyByteCap(req, response, fullViewOverride, cap);
          reserve = await noteWithheldRecovery(req, response, original);
        }
      }
      return response;
    }

    if (
      req.domain === 'session' &&
      req.operation === 'briefing.show' &&
      req.gateway === 'query' &&
      isByteCapped(req) &&
      policy.mode === 'truncate' &&
      policy.budget === BUDGET_POLICIES['session.briefing.show']?.budget
    ) {
      const briefing = await fitProjectBriefing(
        req,
        response,
        policy,
        fullViewOverride ?? 'cleo briefing --full',
      );
      if (briefing) return briefing;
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

    if (exceeded && isByteCapped(req)) {
      // T15046: the oversized value sits in a field the token budget must keep;
      // the byte cap cuts inside it and discloses the cut instead of failing.
      response.meta = enforcedMeta;
      applyByteCap(req, response, fullViewOverride);
      await noteWithheldRecovery(req, response);
      return response;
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
      if (req.domain === 'focus') await restoreFocusHolds(response.data, enforcedData);
      response.data = enforcedData;
    }
    applyByteCap(req, response, fullViewOverride);
    await noteWithheldRecovery(req, response);
    return response;
  };
}
