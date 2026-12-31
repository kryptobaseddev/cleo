/**
 * Deterministic detection and planning for memory supersede repairs (T15660).
 *
 * Classifies stored decisions, observations and graph edges without a model:
 *
 * 1. **Structurally broken decision links** (a self-link, a link to a missing
 *    row, a successor that lacks its backlink) are repaired automatically and
 *    reversibly by `knowledge.repair-supersede-links`.
 * 2. **Questionable decision links** (the successor only narrows the old
 *    decision, shares few words with it, or never retired it) are listed with
 *    `proposedAction: null`. Wording is never proof, so only a sourced,
 *    caller-reviewed proposal changes them.
 * 3. **Declared replacement pairs** (a current decision whose text says it
 *    changes another current decision) are listed for the calling agent, which
 *    supplies the source for `knowledge.supersede-decision`.
 * 4. **Similarity-only pairs and extractor-inferred observation edges** are
 *    flagged and never changed automatically.
 * 5. **Session summaries that say nothing** (or are exact copies) are merged
 *    into one survivor by `knowledge.merge-empty-session-summaries`; a row
 *    with content of its own is kept.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified
 * against AGENTS.md.
 *
 * @module memory/supersede-repair
 * @task T15660
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  ObservationLinkChange,
  ObservationLinkChoice,
  ObservationLinkChoices,
} from '@cleocode/contracts/knowledge-health';
import type {
  DecisionSupersedeLinkRepair,
  ObservationSupersedeLink,
} from '../store/memory-accessor.js';
import { canonicalStoreTimestamp } from '../store/sync/timestamp-canon.js';
import { memoryEligibilityClause } from './eligibility.js';

/** Minimal decision row shape read by the supersede-repair scanner. */
export interface DecisionSupersedeRow {
  /** Decision identifier (e.g. `D11208`). */
  id: string;
  /** Decision statement text. */
  decision: string;
  /** Decision rationale text. */
  rationale: string;
  /** Bitemporal invalidation timestamp, or null when active. */
  invalid_at: string | null;
  /** Successor decision identifier, or null when current. */
  superseded_by: string | null;
  /** Prior decision identifier this decision replaces, or null. */
  supersedes: string | null;
  /** Confirmation state (`proposed`, `accepted`, `superseded`). */
  confirmation_state: string;
}

/** Structural defect of a stored decision supersede link. */
export type BrokenDecisionLinkKind = 'self-link' | 'dangling-link' | 'one-way-link';

/** One decision row whose supersede links are structurally broken. */
export interface BrokenDecisionLink {
  /** Decision row the repair corrects. */
  decisionId: string;
  /** First structural defect found on the row. */
  kind: BrokenDecisionLinkKind;
  /** Human-readable explanation of every defect on the row. */
  reason: string;
  /** Exact correction for the row. */
  repair: DecisionSupersedeLinkRepair;
}

/** Why an intact decision link needs a sourced review. */
export type QuestionableDecisionLinkKind = 'narrowing' | 'low-overlap' | 'not-retired';

/** One intact decision link that may not be a replacement; never changed automatically. */
export interface QuestionableDecisionLink {
  /** Older decision of the link. */
  previousId: string;
  /** Newer decision of the link. */
  successorId: string;
  /** Why the link is listed. */
  kind: QuestionableDecisionLinkKind;
  /** Human-readable explanation. */
  reason: string;
}

/** Current decision pair whose text explicitly declares a replacement/amendment relationship. */
export interface DeclaredDecisionReplacement {
  /** Older still-current decision referenced by the newer decision's text. */
  previousId: string;
  /** Newer still-current decision declaring the replacement/change. */
  successorId: string;
  /** Matched replacement/change verb (lowercased). */
  verb: string;
  /** Exact matched phrase excerpt from the newer decision. */
  excerpt: string;
  /** Whether the newer decision is already in `accepted` confirmation state. */
  successorAccepted: boolean;
}

/** Current decision pair sharing high lexical similarity without an explicit ID reference. */
export interface SimilarityOnlyDecisionPair {
  /** Lower-sorted current decision ID. */
  olderId: string;
  /** Higher-sorted current decision ID. */
  newerId: string;
  /** Content-token Jaccard similarity score in [0, 1]. */
  score: number;
}

/** Similarity-only pairs and how many current decisions the scan reached. */
export interface SimilarityOnlyDecisionScan {
  /** Pairs flagged for review, sorted by id. */
  pairs: SimilarityOnlyDecisionPair[];
  /** Current decisions compared with each other before the deadline. */
  scanned: number;
  /** All current decisions; more than `scanned` when the deadline stopped the scan. */
  total: number;
}

/** Summary of still-current observations targeted by extractor-inferred `supersedes` edges. */
export interface ObservationSupersedeEdgeScan {
  /** Total distinct current observations on the older (`to_id`) side of a `supersedes` edge. */
  totalCurrentObservations: number;
  /** Bounded sorted sample of affected observation IDs. */
  sampleIds: string[];
  /** Distinct edge targets checked before the deadline. */
  scanned: number;
  /** All distinct edge targets; more than `scanned` when the deadline stopped the scan. */
  total: number;
}

/** One duplicate group of empty session-summary observations. */
export interface EmptySessionSummaryGroup {
  /** Shared empty session-summary title. */
  title: string;
  /** Deterministic newest surviving observation ID. */
  survivorId: string;
  /** Older duplicate observation IDs to supersede into `survivorId`. */
  duplicateIds: string[];
}

/** Scan outcome for empty duplicate session-summary observations. */
export interface EmptySessionSummaryScan {
  /** Duplicate groups with at least two active rows. */
  groups: EmptySessionSummaryGroup[];
  /** Flattened sorted `{ id, survivorId }` links for `supersedeObservationsNative`. */
  links: ObservationSupersedeLink[];
  /** Total active observations across all duplicate groups (survivors + duplicates). */
  totalRows: number;
  /** Total duplicate rows to be superseded (`links.length`). */
  duplicateCount: number;
}

/** Lexical Jaccard overlap below which a `superseded_by` link is listed for review. */
export const TOPIC_MISMATCH_OVERLAP_THRESHOLD = 0.15;

/** Minimum content-token count on both decisions before low overlap is listed. */
export const TOPIC_MISMATCH_MIN_TOKENS = 8;

/**
 * Minimum content-token Jaccard similarity for flagging two unrelated current
 * decisions as a similarity-only pair for human/agent review.
 */
export const SIMILARITY_FLAG_THRESHOLD = 0.35;

/**
 * Minimum content-token count on both decisions before flagging a
 * similarity-only pair.
 */
export const SIMILARITY_MIN_TOKENS = 3;

const STOP_WORDS = new Set([
  'about',
  'after',
  'against',
  'also',
  'always',
  'because',
  'been',
  'before',
  'being',
  'between',
  'cleo',
  'cleocode',
  'could',
  'decision',
  'decisions',
  'each',
  'every',
  'from',
  'have',
  'into',
  'just',
  'more',
  'most',
  'must',
  'never',
  'only',
  'other',
  'over',
  'owner',
  'should',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'under',
  'using',
  'very',
  'what',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'within',
  'without',
  'would',
]);

const EMPTY_SESSION_SUMMARY_TITLE_RE = /^Session summary: 0 completed, 0 created(?:\s+\([^)]+\))?$/;
/** The whole narrative a session that did nothing writes; any further text is content. */
const EMPTY_SESSION_SUMMARY_NARRATIVE_RE =
  /^(?:\[ARCHIVED\] )?Session \S+ ended after \d+ min \(scope: [^)]*\)\.\s+Tasks completed:\s*none\.\s+Tasks created:\s*none\.$/i;
const DECLARED_REPLACEMENT_RE =
  /\b(supersed(?:es|ed|ing)?|replac(?:es|ed|ing)?|updat(?:es|ed|ing)?|overrid(?:es|den|ing)?|revers(?:es|ed|ing)?|narrow(?:s|ed|ing)?|amend(?:s|ed|ing)?|revis(?:es|ed|ing)?|extend(?:s|ed|ing)?|lift(?:s|ed|ing)?|deprecat(?:es|ed|ing)?|retir(?:es|ed|ing)?|instead\s+of|over)\s+(?:(?:[\w'/-]+\s+){0,5}?)(D\d{1,6}(?:\s*\/\s*D\d{1,6})*)\b/gi;
const OVER_DECISION_CONTEXT_RE =
  /^over\s+D\d{1,6}(?:'s)?\s+(?:deferral|freeze|rule|policy|decision|plan)\b/i;

/** Extract normalized content tokens (>=4 chars, excluding common stop words). */
function contentTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
  const tokens = new Set<string>();
  for (const word of matches) {
    if (!STOP_WORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

/** Compute Jaccard similarity over two token sets. */
function jaccardOverlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection++;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Escape regex metacharacters in an exact decision ID. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Check whether a successor decision explicitly states that it only narrows `oldId`. */
function declaresNarrowingOnly(successor: DecisionSupersedeRow, oldId: string): boolean {
  const combined = `${successor.decision}\n${successor.rationale}`;
  const escaped = escapeRegExp(oldId);
  const direct = new RegExp(`\\bnarrows?\\s+(?:[\\w'/-]+\\s+){0,4}${escaped}\\b`, 'i');
  const passive = new RegExp(`\\b${escaped}(?:'s)?\\s+(?:[\\w'/-]+\\s+){0,4}\\bnarrowed\\b`, 'i');
  return direct.test(combined) || passive.test(combined);
}

/**
 * Detect structurally broken decision supersede links: self-links, links to a
 * missing row, and a successor that lacks the backlink its predecessor records.
 *
 * Only the broken column of a row is corrected. A backlink is completed only
 * when exactly one decision names the successor, so nothing is guessed, and
 * completing it changes which decision is current for neither row.
 *
 * @param decisions - All rows from `main.brain_decisions`.
 * @returns Broken rows with their exact correction, sorted by id.
 * @example
 * ```ts
 * const broken = scanBrokenDecisionLinks(decisions);
 * ```
 */
export function scanBrokenDecisionLinks(
  decisions: readonly DecisionSupersedeRow[],
): BrokenDecisionLink[] {
  const byId = new Map(decisions.map((row) => [row.id, row]));
  const predecessors = new Map<string, DecisionSupersedeRow[]>();
  for (const row of decisions) {
    if (!row.superseded_by || row.superseded_by === row.id) continue;
    predecessors.set(row.superseded_by, [...(predecessors.get(row.superseded_by) ?? []), row]);
  }
  const broken: BrokenDecisionLink[] = [];
  for (const row of decisions) {
    const defects: Array<{ kind: BrokenDecisionLinkKind; reason: string }> = [];
    const repair: DecisionSupersedeLinkRepair = { decisionId: row.id, clearSupersededBy: false };
    if (row.superseded_by === row.id) {
      repair.clearSupersededBy = true;
      defects.push({ kind: 'self-link', reason: `Decision ${row.id} is superseded by itself.` });
    } else if (row.superseded_by && !byId.has(row.superseded_by)) {
      repair.clearSupersededBy = true;
      defects.push({
        kind: 'dangling-link',
        reason: `Decision ${row.id} references missing successor ${row.superseded_by}.`,
      });
    }
    if (row.supersedes === row.id) {
      repair.supersedes = null;
      defects.push({ kind: 'self-link', reason: `Decision ${row.id} supersedes itself.` });
    } else if (row.supersedes && !byId.has(row.supersedes)) {
      repair.supersedes = null;
      defects.push({
        kind: 'dangling-link',
        reason: `Decision ${row.id} supersedes missing decision ${row.supersedes}.`,
      });
    }
    const [previous, ...others] = predecessors.get(row.id) ?? [];
    if (
      previous &&
      others.length === 0 &&
      previous.id !== row.superseded_by &&
      (!row.supersedes || repair.supersedes === null)
    ) {
      repair.supersedes = previous.id;
      defects.push({
        kind: 'one-way-link',
        reason: `Decision ${previous.id} names successor ${row.id}, which lacks the backlink.`,
      });
    }
    if (defects[0]) {
      broken.push({
        decisionId: row.id,
        kind: defects[0].kind,
        reason: defects.map((defect) => defect.reason).join(' '),
        repair,
      });
    }
  }
  return broken.sort((left, right) => left.decisionId.localeCompare(right.decisionId));
}

/**
 * List intact decision links that may not be replacements: the successor only
 * narrows the old decision, shares few words with it, or names it while both
 * are still current.
 *
 * Wording cannot prove a stored link wrong, so these are listed for a sourced
 * resolution and never changed automatically. A proposed successor that holds
 * its replacement until it is accepted (T15658) is not listed.
 *
 * @param decisions - All rows from `main.brain_decisions`.
 * @param reviewedPairs - `"previousId->successorId"` replacements already
 *   confirmed by an active `knowledge.supersede-decision` receipt.
 * @returns Links to review, sorted by id.
 * @example
 * ```ts
 * const questionable = scanQuestionableDecisionLinks(decisions);
 * ```
 */
export function scanQuestionableDecisionLinks(
  decisions: readonly DecisionSupersedeRow[],
  reviewedPairs: ReadonlySet<string> = new Set(),
): QuestionableDecisionLink[] {
  const byId = new Map(decisions.map((row) => [row.id, row]));
  const links: QuestionableDecisionLink[] = [];
  for (const row of decisions) {
    const target = row.supersedes ? byId.get(row.supersedes) : undefined;
    if (
      target &&
      target.id !== row.id &&
      row.confirmation_state === 'accepted' &&
      [row, target].every((entry) => !entry.superseded_by && !entry.invalid_at)
    ) {
      links.push({
        previousId: target.id,
        successorId: row.id,
        kind: 'not-retired',
        reason: `Accepted decision ${row.id} records that it supersedes ${target.id}, but ${target.id} is still current.`,
      });
    }
    const successor = row.superseded_by ? byId.get(row.superseded_by) : undefined;
    if (!successor || successor.id === row.id) continue;
    if (reviewedPairs.has(`${row.id}->${successor.id}`)) continue;
    const link = { previousId: row.id, successorId: successor.id };
    if (declaresNarrowingOnly(successor, row.id)) {
      links.push({
        ...link,
        kind: 'narrowing',
        reason: `Decision ${row.id} is superseded by ${successor.id}, whose text only narrows it.`,
      });
      continue;
    }
    const oldTokens = contentTokens(row.decision);
    const newTokens = contentTokens(successor.decision);
    const overlap = jaccardOverlap(oldTokens, newTokens);
    if (
      Math.min(oldTokens.size, newTokens.size) >= TOPIC_MISMATCH_MIN_TOKENS &&
      overlap < TOPIC_MISMATCH_OVERLAP_THRESHOLD
    ) {
      links.push({
        ...link,
        kind: 'low-overlap',
        reason: `Decision ${row.id} is superseded by ${successor.id}, which shares few words with it (overlap ${overlap.toFixed(2)}).`,
      });
    }
  }
  return links.sort(
    (left, right) =>
      left.previousId.localeCompare(right.previousId) ||
      left.successorId.localeCompare(right.successorId),
  );
}

/**
 * Match requested decision IDs to structurally broken links.
 *
 * @param decisions - Current snapshot of `main.brain_decisions`.
 * @param decisionIds - Decision IDs requested for repair.
 * @returns The exact corrections, or a refusal when an ID has no structural defect.
 * @example
 * ```ts
 * const plan = planBrokenDecisionLinkRepairs(decisions, ['D11208']);
 * ```
 */
export function planBrokenDecisionLinkRepairs(
  decisions: readonly DecisionSupersedeRow[],
  decisionIds: readonly string[],
): { ok: true; repairs: DecisionSupersedeLinkRepair[] } | { ok: false; reason: string } {
  if (decisionIds.length === 0 || new Set(decisionIds).size !== decisionIds.length) {
    return { ok: false, reason: 'Distinct broken decisionIds are required.' };
  }
  const brokenById = new Map(
    scanBrokenDecisionLinks(decisions).map((item) => [item.decisionId, item.repair]),
  );
  const repairs: DecisionSupersedeLinkRepair[] = [];
  for (const id of [...decisionIds].sort()) {
    const repair = brokenById.get(id);
    if (!repair) {
      return {
        ok: false,
        reason: `Decision ${id} has no structurally broken supersede link; removing an intact link needs a caller-reviewed source.`,
      };
    }
    repairs.push(repair);
  }
  return { ok: true, repairs };
}

/**
 * Plan the removal of one recorded link between two decisions, both ends at once.
 *
 * The caller must first validate a source for it: this only checks that the link exists.
 *
 * @param previous - Older decision of the link.
 * @param successor - Newer decision of the link.
 * @returns The exact corrections, empty when the decisions are not linked.
 * @example
 * ```ts
 * const repairs = planDecisionLinkRemoval(d11157, d11159);
 * ```
 */
export function planDecisionLinkRemoval(
  previous: DecisionSupersedeRow,
  successor: DecisionSupersedeRow,
): DecisionSupersedeLinkRepair[] {
  return [
    ...(previous.superseded_by === successor.id
      ? [{ decisionId: previous.id, clearSupersededBy: true }]
      : []),
    ...(successor.supersedes === previous.id
      ? [{ decisionId: successor.id, clearSupersededBy: false, supersedes: null }]
      : []),
  ];
}

/**
 * Scan current decisions whose text explicitly declares they replace, supersede,
 * amend, update, extend, or lift another still-current decision.
 *
 * These pairs are surfaced for calling-agent resolution only and are never
 * applied automatically.
 *
 * @param decisions - All rows from `main.brain_decisions`.
 * @param releasedPairs - `"previousId->successorId"` links a sourced review
 *   removed; the reviewed pair is not proposed again.
 * @returns Deterministically sorted declared replacement pairs.
 * @example
 * ```ts
 * const declared = scanDeclaredDecisionReplacements(decisions);
 * ```
 */
export function scanDeclaredDecisionReplacements(
  decisions: readonly DecisionSupersedeRow[],
  releasedPairs: ReadonlySet<string> = new Set(),
): DeclaredDecisionReplacement[] {
  const current = decisions.filter((row) => row.invalid_at === null && row.superseded_by === null);
  const currentById = new Map(current.map((row) => [row.id, row]));
  const pairs: DeclaredDecisionReplacement[] = [];
  for (const row of current) {
    const text = `${row.decision}\n${row.rationale}`;
    const seen = new Set<string>();
    for (const match of text.matchAll(DECLARED_REPLACEMENT_RE)) {
      const verb = (match[1] ?? '').toLowerCase();
      const rawTargets = match[2] ?? '';
      if (verb === 'over') {
        const window = text.slice(match.index ?? 0, (match.index ?? 0) + match[0].length + 24);
        if (!OVER_DECISION_CONTEXT_RE.test(window)) continue;
      }
      const targetIds = rawTargets
        .split(/\s*\/\s*/)
        .map((part) => part.trim())
        .filter(Boolean);
      for (const target of targetIds) {
        if (target === row.id || !currentById.has(target) || seen.has(target)) continue;
        seen.add(target);
        if (releasedPairs.has(`${target}->${row.id}`)) continue;
        pairs.push({
          previousId: target,
          successorId: row.id,
          verb,
          excerpt: match[0].trim(),
          successorAccepted: row.confirmation_state === 'accepted',
        });
      }
    }
  }
  return pairs.sort(
    (left, right) =>
      left.previousId.localeCompare(right.previousId) ||
      left.successorId.localeCompare(right.successorId),
  );
}

/**
 * Flag current decision pairs that share high lexical similarity without any
 * explicit ID reference or declared replacement wording.
 *
 * Similarity-only pairs are flagged for review only and never changed
 * automatically. Decisions are compared in ID order, so a scan that stops at
 * its deadline has compared every pair among the first `scanned` of them.
 *
 * @param decisions - All rows from `main.brain_decisions`.
 * @param declared - Declared pairs already surfaced for agent resolution.
 * @param deadlineAt - Epoch milliseconds at which the scan stops (default: never).
 * @returns Sorted similarity-only pairs and how much of the store they cover.
 * @example
 * ```ts
 * const { pairs, scanned, total } = scanSimilarityOnlyDecisionPairs(decisions, declared);
 * ```
 */
export function scanSimilarityOnlyDecisionPairs(
  decisions: readonly DecisionSupersedeRow[],
  declared: readonly DeclaredDecisionReplacement[] = [],
  deadlineAt = Number.POSITIVE_INFINITY,
): SimilarityOnlyDecisionScan {
  const declaredKeys = new Set<string>();
  for (const pair of declared) {
    declaredKeys.add(`${pair.previousId}:${pair.successorId}`);
    declaredKeys.add(`${pair.successorId}:${pair.previousId}`);
  }
  const current = decisions
    .filter((row) => row.invalid_at === null && row.superseded_by === null)
    .sort((left, right) => left.id.localeCompare(right.id));
  const mentions = (row: DecisionSupersedeRow, id: string): boolean =>
    new RegExp(`\\b${escapeRegExp(id)}\\b`).test(`${row.decision}\n${row.rationale}`);
  // Earlier decisions by token: only pairs that share a word are ever compared.
  const earlierByToken = new Map<string, Array<{ row: DecisionSupersedeRow; size: number }>>();
  const pairs: SimilarityOnlyDecisionPair[] = [];
  let scanned = 0;
  for (const right of current) {
    if (Date.now() >= deadlineAt) break;
    scanned++;
    const tokens = contentTokens(right.decision);
    if (tokens.size < SIMILARITY_MIN_TOKENS) continue;
    const entry = { row: right, size: tokens.size };
    const shared = new Map<typeof entry, number>();
    for (const token of tokens) {
      const earlier = earlierByToken.get(token);
      if (!earlier) {
        earlierByToken.set(token, [entry]);
        continue;
      }
      for (const left of earlier) shared.set(left, (shared.get(left) ?? 0) + 1);
      earlier.push(entry);
    }
    for (const [left, count] of shared) {
      const score = count / (left.size + tokens.size - count);
      if (score < SIMILARITY_FLAG_THRESHOLD) continue;
      if (declaredKeys.has(`${left.row.id}:${right.id}`)) continue;
      if (mentions(left.row, right.id) || mentions(right, left.row.id)) continue;
      pairs.push({ olderId: left.row.id, newerId: right.id, score: Number(score.toFixed(3)) });
    }
  }
  pairs.sort(
    (left, right) =>
      left.olderId.localeCompare(right.olderId) || left.newerId.localeCompare(right.newerId),
  );
  return { pairs, scanned, total: current.length };
}

/**
 * Count still-current observations sitting on the older (`to_id`) side of
 * extractor-inferred `supersedes` graph edges.
 *
 * These edges come from automatic extraction and are flagged for review only,
 * never retired automatically. Each distinct target is looked up by primary
 * key, so the cost follows the edges and not edges times observations.
 *
 * @param db - Open project database handle.
 * @param deadlineAt - Epoch milliseconds at which the scan stops (default: never).
 * @param sampleLimit - Maximum observation IDs returned in `sampleIds` (default 25).
 * @returns Affected observations found, a bounded sample, and how many edge targets were checked.
 * @example
 * ```ts
 * const edgeScan = scanObservationSupersedeEdges(db);
 * ```
 */
export function scanObservationSupersedeEdges(
  db: DatabaseSync,
  deadlineAt = Number.POSITIVE_INFINITY,
  sampleLimit = 25,
): ObservationSupersedeEdgeScan {
  const targets = db
    .prepare(
      `SELECT DISTINCT substr(to_id, 13) AS id
       FROM main.brain_page_edges
       WHERE edge_type = 'supersedes' AND substr(to_id, 1, 12) = 'observation:'
       ORDER BY id`,
    )
    .all();
  const readCurrent = db.prepare(
    `SELECT id FROM main.brain_observations
     WHERE id = ? AND invalid_at IS NULL AND superseded_by IS NULL`,
  );
  const sampleIds: string[] = [];
  let totalCurrentObservations = 0;
  let scanned = 0;
  for (const { id } of targets) {
    if (Date.now() >= deadlineAt) break;
    scanned++;
    if (typeof id !== 'string' || !readCurrent.get(id)) continue;
    totalCurrentObservations++;
    if (sampleIds.length < sampleLimit) sampleIds.push(id);
  }
  return { totalCurrentObservations, sampleIds, scanned, total: targets.length };
}

/**
 * List observations whose replacements lead nowhere: the chain of successors comes
 * back to a row already on it (itself, or A to B to A) or ends in a missing row.
 * Current memory leaves them out like any replaced row, so they are reported
 * instead of disappearing unseen (T14732).
 *
 * @param db - Open project or global database handle.
 * @returns Affected observation ids with the successor they name, sorted by id.
 * @example
 * ```ts
 * const broken = scanBrokenObservationLinks(db);
 * ```
 */
export function scanBrokenObservationLinks(
  db: DatabaseSync,
): Array<{ id: string; supersededBy: string }> {
  const successors = new Map(
    db
      .prepare(
        'SELECT id, superseded_by FROM main.brain_observations WHERE superseded_by IS NOT NULL ORDER BY id',
      )
      .all()
      .map((row) => [String(row.id), String(row.superseded_by)]),
  );
  const exists = db.prepare('SELECT 1 FROM main.brain_observations WHERE id = ?');
  const leadsNowhere = (start: string): boolean => {
    const seen = new Set<string>();
    let id = start;
    for (let next = successors.get(id); next !== undefined; next = successors.get(id)) {
      if (seen.has(id)) return true;
      seen.add(id);
      id = next;
    }
    return exists.get(id) === undefined;
  };
  return [...successors]
    .filter(([id]) => leadsNowhere(id))
    .map(([id, supersededBy]) => ({ id, supersededBy }));
}

/**
 * List observations that have a valid successor but no end date (T16458). They are hidden
 * here, but another device can show them. Broken links are left to
 * {@link scanBrokenObservationLinks}.
 *
 * The date is the creation of the successor, or the row's own creation or `valid_at` if later,
 * so that no row ends before it starts. It has the form sync sends: two devices that hold the
 * same rows find the same date.
 *
 * @param db - Open project or global database handle.
 * @returns The rows sorted by id; `endDate` is null when one of the dates cannot be read.
 * @example
 * ```ts
 * const undated = scanUndatedObservationLinks(db);
 * ```
 */
export function scanUndatedObservationLinks(
  db: DatabaseSync,
): Array<{ id: string; supersededBy: string; endDate: string | null }> {
  const broken = new Set(scanBrokenObservationLinks(db).map(({ id }) => id));
  return db
    .prepare(
      `SELECT o.id, o.superseded_by, o.created_at AS own, o.valid_at AS start, s.created_at AS successor
         FROM main.brain_observations o JOIN main.brain_observations s ON s.id = o.superseded_by
        WHERE o.invalid_at IS NULL ORDER BY o.id`,
    )
    .all()
    .map((row) => {
      const dates = [row.successor, row.own, row.start].map((date) =>
        canonicalStoreTimestamp(String(date)),
      );
      return {
        id: String(row.id),
        supersededBy: String(row.superseded_by),
        endDate: dates.reduce((a, b) => a && b && (a > b ? a : b)),
      };
    })
    .filter(({ id }) => !broken.has(id));
}

/** Rows without an end date named in a finding or a result, which gives the full count (T16458). */
export const MAX_LISTED_UNDATED = 25;

/** What to check before a missing successor is taken for lost (T16390). */
export const MISSING_SUCCESSOR_ADVICE =
  'It may not have synced yet: cleo cloud status shows whether sync is behind.';

/**
 * Read what the caller chose for each broken link (T16390).
 *
 * @param text - `<id>=restore`, `<id>=end` or `<id>=<successor id>`, separated by commas;
 *   or `all=end-date` alone.
 * @returns One choice per observation or `end-date`, or why the text is refused.
 * @example
 * ```ts
 * parseObservationLinkChoices('O-lost=restore,O-loop=O-newer');
 * ```
 */
export function parseObservationLinkChoices(
  text: string,
): { ok: true; choices: ObservationLinkChoices } | { ok: false; reason: string } {
  if (text.trim() === 'all=end-date') return { ok: true, choices: 'end-date' };
  const choices: ObservationLinkChoice[] = [];
  for (const part of text.split(',')) {
    const [id, choice, ...rest] = part.split('=').map((word) => word.trim());
    if (!id || !choice || rest.length > 0)
      return {
        ok: false,
        reason: `"${part}" is not <id>=restore, <id>=end or <id>=<successor id>.`,
      };
    if (choices.some((one) => one.id === id)) return { ok: false, reason: `${id} is named twice.` };
    choices.push(
      choice === 'restore' || choice === 'end'
        ? { id, choice }
        : { id, choice: 'replace', successorId: choice },
    );
  }
  return { ok: true, choices };
}

/**
 * Plan the repair of hidden observations whose own link is broken: it names a missing row,
 * or it leads back to the row itself (T16390). The caller chooses for each; nothing is guessed.
 *
 * All or nothing: one row whose replacement exists refuses the whole plan, so a valid
 * replacement is never undone. That includes a row whose successor is itself broken: the
 * successor must be repaired first.
 *
 * `end-date` instead gives every row of {@link scanUndatedObservationLinks} its date and
 * leaves the successors alone. A row whose dates cannot be read gets `at` when the caller
 * confirms it by naming the successor it already has.
 *
 * @param db - Open project or global database handle.
 * @param choices - What becomes of each observation, or `end-date`.
 * @param at - End date for a row that stays hidden and has none.
 * @returns The exact columns before and after, or why nothing may change.
 * @example
 * ```ts
 * const plan = planObservationLinkRepairs(db, [{ id: 'O-lost', choice: 'restore' }], now);
 * ```
 */
export function planObservationLinkRepairs(
  db: DatabaseSync,
  choices: ObservationLinkChoices,
  at: string,
): { ok: true; changes: ObservationLinkChange[] } | { ok: false; reason: string } {
  if (choices === 'end-date') {
    const dated = scanUndatedObservationLinks(db).flatMap(({ id, supersededBy, endDate }) =>
      endDate === null
        ? []
        : [
            {
              id,
              before: { supersededBy, invalidAt: null },
              after: { supersededBy, invalidAt: endDate },
            },
          ],
    );
    return dated.length > 0
      ? { ok: true, changes: dated }
      : {
          ok: false,
          reason: 'No observation of this store lacks only an end date that stored dates can give.',
        };
  }
  const read = db.prepare(
    'SELECT superseded_by, invalid_at FROM main.brain_observations WHERE id = ?',
  );
  const stateOf = (id: string) => {
    const row = read.get(id);
    if (!row) return undefined;
    const { superseded_by: next, invalid_at: end } = row;
    return {
      supersededBy: next === null ? null : String(next),
      invalidAt: end === null ? null : String(end),
    };
  };
  const isCurrent = db.prepare(
    `SELECT 1 FROM main.brain_observations WHERE id = ?${memoryEligibilityClause('brain_observations')}`,
  );
  /** Whether the row is on a loop, whose every member exists. */
  const isOnLoop = (id: string, successor: string): boolean => {
    const seen = new Set<string>();
    for (let next: string | null | undefined = successor; next != null && !seen.has(next); ) {
      if (next === id) return true;
      seen.add(next);
      next = stateOf(next)?.supersededBy;
    }
    return false;
  };
  const undatable = new Set(
    scanUndatedObservationLinks(db)
      .filter((row) => row.endDate === null)
      .map((row) => row.id),
  );
  const changes: ObservationLinkChange[] = [];
  for (const one of choices) {
    const { id } = one;
    const before = stateOf(id);
    if (!before) return { ok: false, reason: `${id} is not an observation of this store.` };
    const { supersededBy } = before;
    if (supersededBy === null) return { ok: false, reason: `${id} names no successor.` };
    if (one.choice === 'replace' && one.successorId === supersededBy && undatable.has(id)) {
      changes.push({ id, before, after: { supersededBy, invalidAt: at } });
      continue;
    }
    const missing = !stateOf(supersededBy);
    if (!missing && !isOnLoop(id, supersededBy))
      return {
        ok: false,
        reason: `${id} was replaced by ${supersededBy}, which exists. If ${supersededBy} is itself broken, repair that one.`,
      };
    if (one.choice === 'replace' && (one.successorId === id || !isCurrent.get(one.successorId)))
      return {
        ok: false,
        reason: `${one.successorId} cannot replace ${id}: it is not a current observation of this store.`,
      };
    changes.push({
      id,
      before,
      after: {
        supersededBy: one.choice === 'replace' ? one.successorId : null,
        invalidAt: one.choice === 'restore' ? null : (before.invalidAt ?? at),
      },
      ...(missing
        ? { warning: `${supersededBy} is missing here. ${MISSING_SUCCESSOR_ADVICE}` }
        : {}),
    });
  }
  return { ok: true, changes };
}

/** Observation columns that decide whether a session summary holds content of its own. */
type SessionSummaryRow = {
  id: string;
  title: string;
  subtitle: string | null;
  narrative: string | null;
  facts_json: string | null;
  concepts_json: string | null;
  files_read_json: string | null;
  files_modified_json: string | null;
  attachments_json: string | null;
};

const SESSION_SUMMARY_COLUMNS =
  'id, title, subtitle, narrative, facts_json, concepts_json, files_read_json, files_modified_json, attachments_json';

/**
 * Key under which a session summary may merge, or null when it is not an empty
 * session's summary. Rows that say nothing share one key per title; a row with
 * content (a note, facts, files) shares a key only with its exact copies.
 */
function sessionSummaryMergeKey(row: SessionSummaryRow): string | null {
  if (!EMPTY_SESSION_SUMMARY_TITLE_RE.test(row.title)) return null;
  const narrative = row.narrative?.trim() ?? '';
  const details = [
    row.subtitle,
    row.facts_json,
    row.concepts_json,
    row.files_read_json,
    row.files_modified_json,
    row.attachments_json,
  ];
  const empty =
    (narrative === '' || EMPTY_SESSION_SUMMARY_NARRATIVE_RE.test(narrative)) &&
    details.every((value) => !value || value === '[]');
  return JSON.stringify(empty ? [row.title] : [row.title, row.narrative, ...details]);
}

/**
 * Scan active session summaries of sessions that did nothing and plan a merge
 * that keeps the newest row of each group. Only rows that say nothing, or are
 * exact copies of each other, share a group.
 *
 * @param db - Open project database handle.
 * @returns Duplicate groups and exact `{ id, survivorId }` merge links.
 * @example
 * ```ts
 * const scan = scanEmptySessionSummaryDuplicates(db);
 * ```
 */
export function scanEmptySessionSummaryDuplicates(db: DatabaseSync): EmptySessionSummaryScan {
  const rows = db
    .prepare(
      `SELECT ${SESSION_SUMMARY_COLUMNS}
       FROM main.brain_observations
       WHERE title LIKE 'Session summary: 0 completed, 0 created%'
         AND invalid_at IS NULL
         AND superseded_by IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .all() as SessionSummaryRow[];

  const byKey = new Map<string, SessionSummaryRow[]>();
  for (const row of rows) {
    const key = sessionSummaryMergeKey(row);
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }

  const groups: EmptySessionSummaryGroup[] = [];
  const links: ObservationSupersedeLink[] = [];
  let totalRows = 0;
  for (const key of [...byKey.keys()].sort()) {
    const [survivor, ...duplicates] = byKey.get(key) ?? [];
    if (!survivor || duplicates.length === 0) continue;
    const duplicateIds = duplicates.map((row) => row.id).sort();
    groups.push({ title: survivor.title, survivorId: survivor.id, duplicateIds });
    totalRows += duplicates.length + 1;
    for (const id of duplicateIds) links.push({ id, survivorId: survivor.id });
  }
  links.sort((left, right) => left.id.localeCompare(right.id));
  return { groups, links, totalRows, duplicateCount: links.length };
}

/**
 * Encode observation merge links into stable `"<retiredId>-><survivorId>"` strings
 * for `KnowledgeRepairAction.arguments`.
 *
 * @param links - Merge links to serialize.
 * @returns Sorted string array suitable for proposal arguments.
 * @example
 * ```ts
 * const encoded = encodeObservationMergeLinks([{ id: 'O-1', survivorId: 'O-2' }]);
 * ```
 */
export function encodeObservationMergeLinks(links: readonly ObservationSupersedeLink[]): string[] {
  return [...links]
    .sort(
      (left, right) =>
        left.id.localeCompare(right.id) || left.survivorId.localeCompare(right.survivorId),
    )
    .map((link) => `${link.id}->${link.survivorId}`);
}

/**
 * Decode `"<retiredId>-><survivorId>"` proposal arguments into validated merge links.
 *
 * @param raw - Untrusted argument value from a proposal.
 * @returns Validated links or a refusal reason.
 * @example
 * ```ts
 * const decoded = decodeObservationMergeLinks(['O-1->O-2']);
 * ```
 */
export function decodeObservationMergeLinks(
  raw: unknown,
): { ok: true; links: ObservationSupersedeLink[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: 'A non-empty links array is required.' };
  }
  const links: ObservationSupersedeLink[] = [];
  const retiredIds = new Set<string>();
  const survivorIds = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, reason: 'Every merge link must be a "<id>-><survivorId>" string.' };
    }
    const separator = entry.indexOf('->');
    if (separator <= 0 || separator !== entry.lastIndexOf('->')) {
      return { ok: false, reason: `Malformed merge link "${entry}".` };
    }
    const id = entry.slice(0, separator).trim();
    const survivorId = entry.slice(separator + 2).trim();
    if (!id || !survivorId || id === survivorId) {
      return { ok: false, reason: `Invalid or self-referential merge link "${entry}".` };
    }
    if (retiredIds.has(id)) {
      return { ok: false, reason: `Duplicate retired observation "${id}" in merge links.` };
    }
    retiredIds.add(id);
    survivorIds.add(survivorId);
    links.push({ id, survivorId });
  }
  for (const id of retiredIds) {
    if (survivorIds.has(id)) {
      return { ok: false, reason: `Observation "${id}" cannot be both retired and a survivor.` };
    }
  }
  return { ok: true, links };
}

/**
 * Validate that every proposed merge link still joins two current session
 * summaries that say nothing or are exact copies of each other.
 *
 * @param db - Open project database handle.
 * @param links - Decoded merge links to validate against current rows.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 * @example
 * ```ts
 * const check = validateEmptySessionSummaryMergeLinks(db, links);
 * ```
 */
export function validateEmptySessionSummaryMergeLinks(
  db: DatabaseSync,
  links: readonly ObservationSupersedeLink[],
): { ok: true } | { ok: false; reason: string } {
  const read = db.prepare(
    `SELECT ${SESSION_SUMMARY_COLUMNS}
     FROM main.brain_observations
     WHERE id = ? AND invalid_at IS NULL AND superseded_by IS NULL`,
  );
  const keyOf = (id: string): string | null => {
    const row = read.get(id) as SessionSummaryRow | undefined;
    return row ? sessionSummaryMergeKey(row) : null;
  };
  for (const link of links) {
    const key = keyOf(link.id);
    if (!key || key !== keyOf(link.survivorId)) {
      return {
        ok: false,
        reason: `Merge link ${link.id}->${link.survivorId} does not join two current empty or identical session summaries.`,
      };
    }
  }
  return { ok: true };
}
