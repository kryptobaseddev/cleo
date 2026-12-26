/**
 * Per-operation MVI token-budget ceilings — single source of truth.
 *
 * The dispatch budget-enforcement chokepoint
 * (`packages/cleo/src/dispatch/middleware/budget-enforcement.ts`) reads these
 * named constants instead of duplicating magic numbers across command files.
 * `cleo focus`'s documented "≤ 1500 tokens" ceiling and `cleo briefing`'s
 * "~600 tokens" target both live here, so tightening either ceiling is a
 * single edit.
 *
 * @module @cleocode/cleo/dispatch/lib/budget-ceilings
 *
 * @task T11352
 * @epic T11285 EP-MVI-PRIMITIVE
 * @saga T11283 SG-COGNITIVE-SUBSTRATE
 */

import type { BudgetMode } from './budget.js';

/**
 * `cleo focus <id>` ceiling: ≤ 1500 tokens for typical task orientation.
 *
 * This is the runtime enforcement of the TSDoc "≤ 1 500 tokens" contract in
 * `packages/cleo/src/cli/commands/focus.ts`.
 *
 * @task T11352
 */
export const FOCUS_TOKEN_CEILING = 1500;

/**
 * `cleo briefing` ceiling: a generous bound above the ~600-token digest target
 * documented in CLEO-INJECTION.md. The briefing already diet-trims its payload;
 * this ceiling is the hard backstop that converts a runaway briefing into a
 * truncated/errored envelope rather than an unbounded context dump.
 *
 * @task T11352
 */
export const BRIEFING_TOKEN_CEILING = 4000;

/**
 * A per-operation budget policy: the ceiling and the overflow {@link BudgetMode}.
 *
 * @task T11352
 */
export interface BudgetPolicy {
  /** Maximum allowed tokens for the operation's response. */
  readonly budget: number;
  /** How to handle overflow (`'truncate'` or `'error'`). */
  readonly mode: BudgetMode;
}

/**
 * SSoT mapping canonical `<domain>.<operation>` keys to their budget policy.
 *
 * Operations not listed here are NOT budget-enforced (the chokepoint passes
 * them through untouched). Adding an entry is a deliberate act — pick a ceiling
 * and a mode intentionally.
 *
 * `cleo focus` (`focus.show`) and `cleo briefing` (`session.briefing.show`) are
 * enforced in `'truncate'` mode: an over-budget orientation envelope is shrunk
 * to fit (and stamped `_budgetEnforcement.truncated = true`) rather than
 * erroring the whole orient call. The truncation engine falls back to an
 * `E_MVI_BUDGET_EXCEEDED` error only when even a minimal payload cannot fit.
 *
 * `cleo resume` dispatches nothing, so it has no entry: it fits its own ceiling
 * with `fitResumeBoard` (core `sessions/resume-board`), and `session.resume`
 * (`cleo session resume <id>`) stays unenforced (T14994).
 *
 * @task T11352
 */
export const BUDGET_POLICIES: Readonly<Record<string, BudgetPolicy>> = {
  'focus.show': { budget: FOCUS_TOKEN_CEILING, mode: 'truncate' },
  'session.briefing.show': { budget: BRIEFING_TOKEN_CEILING, mode: 'truncate' },
};

/**
 * Operations whose default envelope is cut to the byte cap
 * (`ENVELOPE_DATA_BYTE_CAP`, core `dispatch/mvi-projection`), each mapped to the
 * command that prints its full view (named in the `_capped` marker).
 *
 * `--full`, `--verbose`, `--human` and `--field` skip the cap; `--full`,
 * `--verbose` and `--human` skip the token budget above too, so the full view
 * named here returns the whole payload. A command reusing one of these ops
 * names its own full view with the `_capView` param (`cleo memory stats`). The cap runs
 * after the token budget above; where that budget cannot fit a payload (the
 * oversized value sits inside a field it must keep), the cap cuts inside it
 * instead of failing the call (T15046).
 *
 * @task T15046
 */
export const ENVELOPE_BYTE_CAP_VIEWS: Readonly<Record<string, string>> = {
  'session.start': 'cleo session show <id> --full; cleo briefing --full',
  'session.status': 'cleo session status --full',
  'session.briefing.show': 'cleo briefing --full',
  'memory.find': 'cleo memory find <query> --full, or cleo memory fetch <id>',
  'memory.pattern.find': 'cleo memory find <query> --type pattern --full',
  'memory.learning.find': 'cleo memory find <query> --type learning --full',
};
