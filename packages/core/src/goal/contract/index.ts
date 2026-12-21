/**
 * goal/v1 contract runtime (ADR-097 A1 §3, T15397): parse with diagnostics,
 * render (the byte-stable system block), lock (sha256 of the raw bytes), the
 * ADR guard, `priorityWeight` and `gateForCheck`. Types, const data and the
 * zod schema live in `@cleocode/contracts/goal-contract`.
 *
 * Reached through the `@cleocode/core/goal` seam (`../api.ts`) by dynamic
 * import only; no other core entry point imports it statically.
 *
 * @module @cleocode/core/goal/contract
 * @epic T15359
 * @task T15397
 */

export {
  ADR_DECISIONS_PATH,
  type AdrContradiction,
  type AdrDecision,
  type AdrField,
  type AdrForbidden,
  adrContradiction,
  adrIssues,
  adrMessage,
  loadAdrDecisions,
  parseAdrDecisions,
} from './adr-guard.js';
export { gateForCheck, isHostCheck, priorityWeight } from './helpers.js';
export {
  AC_REF,
  formatIssues,
  lockOf,
  type ParseOptions,
  type ParseResult,
  parseContract,
  parseCount,
  parseDuration,
} from './parse.js';
export { renderSystemBlock } from './render.js';
