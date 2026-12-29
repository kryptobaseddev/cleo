/**
 * Current-memory lifecycle eligibility shared by retrieval strategies.
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { KnowledgeAuthorityStatus, SearchBrainCompactParams } from '@cleocode/contracts';
import type {
  BrainDecisionRow,
  BrainLearningRow,
  BrainObservationRow,
  BrainPatternRow,
} from '../store/schema/memory-schema.js';
import { stubObservationClause } from './brain-stub-prune.js';
import { DISPATCH_TRACE_TEXT_PREFIX } from './dispatch-trace-format.js';

/** A memory table by its short name. */
type MemoryTable = NonNullable<SearchBrainCompactParams['tables']>[number];

/** Exclude automatic session grades before limiting learning previews. */
export const EXCLUDE_SESSION_GRADES = "source NOT GLOB 'grade:*'";

/**
 * SQL eligibility shared by current-memory retrieval strategies.
 * Historical retrieval explicitly opts out; no source records are modified.
 *
 * A row with `superseded_by` is replaced whether or not `invalid_at` is set too:
 * sync merges the two columns separately, so one device's supersede and another's
 * restore can leave the pointer alone (T14732). A pointer to itself or to a missing
 * row hides the row as well; `cleo doctor knowledge` lists those rows.
 *
 * @param table - Memory table whose lifecycle fields must be checked, with or without `brain_`.
 * @param alias - Trusted SQL alias used by the caller, never user input.
 * @param includeHistory - Include invalidated and superseded historical records.
 * @returns A conjunctive SQL fragment with no bind parameters.
 * @remarks Append this clause to an existing WHERE condition. Explicit history
 * retrieval returns an empty clause and preserves the original records.
 * @example
 * ```ts
 * const clause = memoryEligibilityClause('decisions', 'decision');
 * ```
 */
export function memoryEligibilityClause(
  table: MemoryTable | `brain_${MemoryTable}`,
  alias = `brain_${table.replace(/^brain_/, '')}`,
  includeHistory = false,
): string {
  if (includeHistory) return '';
  const current = ` AND ${alias}.invalid_at IS NULL`;
  const kind = table.replace(/^brain_/, '');
  if (kind !== 'decisions' && kind !== 'observations') return current;
  const unreplaced = `${current} AND ${alias}.superseded_by IS NULL`;
  return kind === 'decisions'
    ? `${unreplaced} AND ${alias}.confirmation_state != 'superseded'`
    : unreplaced;
}

/**
 * SQL that keeps auto-generated rows out of recall (T13946).
 *
 * Excluded, without being deleted or quarantined:
 * - patterns: stored dispatch traces (99.5 % of `brain_patterns` on 2026-10-23);
 * - observations: `Doc attached:` records carrying the doc-attachment JSON
 *   payload (the attachment row already holds the link) and the content-free
 *   task-start/complete stubs of
 *   {@link stubObservationClause}.
 *
 * Decisions and learnings have no auto-row shape and get an empty clause.
 * Direct fetch by id still returns these rows.
 *
 * @param table - Memory table being queried.
 * @param alias - Trusted SQL alias for that table in the caller's query.
 * @returns A conjunctive SQL fragment with no bind parameters (may be empty).
 * @example
 * ```ts
 * const sql = `SELECT * FROM brain_patterns p WHERE 1=1${autoRowExclusionClause('patterns', 'p')}`;
 * ```
 */
export function autoRowExclusionClause(table: MemoryTable, alias = `brain_${table}`): string {
  if (table === 'patterns') {
    return ` AND ${alias}.pattern NOT LIKE '${DISPATCH_TRACE_TEXT_PREFIX}%'`;
  }
  if (table === 'observations') {
    // Legacy rows (before T13985 retired them) carry the
    // DocAttachmentObservationPayload JSON as the narrative. Requiring it keeps
    // a human note titled "Doc attached: …" in recall; GLOB is case-sensitive,
    // and COALESCE keeps a NULL narrative from making the NOT(…) NULL.
    // Each fused hit is checked by id. Building a list of all stub ids for
    // each check scans the observation store once per result (T15737).
    // Keep the predicate in its own scope to avoid ambiguous FTS columns.
    return ` AND NOT (${alias}.title GLOB 'Doc attached:*' AND COALESCE(${alias}.narrative, '') LIKE '%"kind":"doc-attachment"%')
      AND NOT EXISTS (SELECT 1 FROM main.brain_observations AS stub
        WHERE stub.id = ${alias}.id AND (${stubObservationClause()}))`;
  }
  return '';
}

/**
 * Whether a resolved source row can participate in current guidance.
 * Direct ID fetch and timeline remain available for historical inspection.
 *
 * @param entry - Canonical source record returned by a memory accessor.
 * @returns False when invalidation or explicit supersession retires the record.
 * @remarks Eligibility follows recorded lifecycle state. It does not establish
 * factual correctness or independently authorize a supersession.
 * @example
 * ```ts
 * const eligible = isCurrentMemoryEntry(sourceRow);
 * ```
 */
export function isCurrentMemoryEntry(
  entry: BrainDecisionRow | BrainLearningRow | BrainObservationRow | BrainPatternRow,
): boolean {
  if (entry.invalidAt != null) return false;
  if ('supersededBy' in entry && entry.supersededBy != null) return false;
  return !('confirmationState' in entry && entry.confirmationState === 'superseded');
}

/**
 * Assess the canonical source behind a graph memory projection.
 * @param db - Canonical project memory handle.
 * @param nodeId - Graph node identifier, optionally prefixed by its memory type.
 * @param nodeType - Graph projection type.
 * @returns Current, historical, or unverified source authority.
 * @remarks A missing canonical source is unverified, never silently current.
 * @example
 * ```ts
 * const authority = graphMemoryAuthority(db, 'decision:D001', 'decision');
 * ```
 */
export function graphMemoryAuthority(
  db: DatabaseSync,
  nodeId: string,
  nodeType: string,
): KnowledgeAuthorityStatus {
  const table =
    nodeType === 'decision'
      ? 'decisions'
      : nodeType === 'observation'
        ? 'observations'
        : nodeType === 'learning'
          ? 'learnings'
          : nodeType === 'pattern'
            ? 'patterns'
            : null;
  if (!table) return 'unverified';
  const id = nodeId.startsWith(`${nodeType}:`) ? nodeId.slice(nodeType.length + 1) : nodeId;
  const source = db.prepare(`SELECT id FROM main.brain_${table} WHERE id = ?`).get(id);
  if (!source) return 'unverified';
  const current = db
    .prepare(
      `SELECT id FROM main.brain_${table} AS source WHERE id = ?${memoryEligibilityClause(table, 'source')}`,
    )
    .get(id);
  return current ? 'current' : 'historical';
}
