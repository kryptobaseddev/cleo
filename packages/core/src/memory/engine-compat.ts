/**
 * Memory Engine Compatibility Layer — Brain.db Cognitive Memory
 *
 * Async wrappers around brain.db cognitive memory functions that return
 * EngineResult<T> format for consumption by the dispatch layer.
 *
 * After the memory domain cutover (T5241), this file contains ONLY
 * brain.db-backed operations. Manifest operations moved to
 * pipeline-manifest-compat.ts, and context injection moved to
 * sessions/context-inject.ts.
 *
 * @task T5241
 * @epic T5149
 */

import type {
  BrainEntrySummary,
  ContradictionDetail,
  ObserveBrainResult,
  Session,
  SupersededEntry,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  BrainCompactHit,
  MemoryFindTruncation,
  MemoryScope,
  SearchBrainCompactResult,
} from '@cleocode/contracts/memory/search.js';
import {
  type MemoryDecisionGetParams,
  type MemoryDecisionGetResult,
  type MemoryFetchParams,
  type MemoryLessonReplaceParams,
  type MemoryLessonReplaceResult,
  type MemoryLessonRetireParams,
  type MemoryLessonRetireResult,
  memoryFetchIdsSchema,
} from '@cleocode/contracts/operations/memory.js';
import { type EngineResult, engineError } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { memoryFindHitNext } from '../mvi-helpers.js';
import { pushWarning } from '../output.js';
import { getProjectRoot } from '../paths.js';
import { getTaskAccessor } from '../store/data-accessor.js';
// BRAIN accessor for direct table queries (T5241)
import { getBrainAccessor } from '../store/memory-accessor.js';
import { isoBound, toIsoUtc } from './brain-dates.js';
import { isLongLivedBrainHost } from './brain-host.js';
import { linkMemoryToTask, unlinkMemoryFromTask } from './brain-links.js';
// BRAIN retrieval imports (T5131-T5135)
import {
  fetchBrainEntries,
  type ObserveBrainParams,
  observeBrain,
  searchBrainCompact,
  timelineBrain,
} from './brain-retrieval.js';
import { isMemoryQuestion, recallEligibleDate, respellQuery } from './brain-search.js';
import { MEANING_DISTANCE, MEANING_HITS, searchSimilarOnDemand } from './brain-similarity.js';
// T545: Decision store with quality scoring and graph auto-population
import { storeDecision } from './decisions.js';
import { memoryEligibilityClause } from './eligibility.js';
import type { WordingHits } from './find-wordings.js';
import {
  type DecisionGetRow,
  fetchGlobalBrain,
  findDecisionObservations,
  findGlobalBrain,
  getGlobalDecision,
  globalEntryType,
  observeGlobalBrain,
  storeGlobalDecision,
} from './global-brain.js';
import {
  learningStats,
  type SearchLearningParams,
  type StoreLearningParams,
  searchLearnings,
  storeLearning,
} from './learnings.js';
import { lessonRuleError, listLessons, requireCurrentLesson, retireLesson } from './lessons.js';
// T419: async reinforcement queue for mental-model writes (ULTRAPLAN L5)
import { isMentalModelObservation, mentalModelQueue } from './mental-model-queue.js';
// BRAIN memory imports (T4770)
import {
  patternStats,
  type SearchPatternParams,
  type StorePatternParams,
  searchPatterns,
  storePattern,
} from './patterns.js';
import {
  countWordsHeld,
  indexWords,
  isQuestionFiller,
  isWeakMatch,
  questionWords,
  titleHolds,
} from './recall-ranking.js';
import { logGlobalRetrieval } from './retrieval/log-retrieval.js';
import { applyPartialMatchPolicy } from './retrieval/search.js';
import { scheduleRetrievalTelemetry } from './retrieval/telemetry.js';

// ============================================================================
// Internal helpers
// ============================================================================
/** A `scope` other than absent, `project` or `global` is an input error (T13720). */
function invalidScope(scope: string | undefined): EngineResult | null {
  if (scope === undefined || scope === 'project' || scope === 'global') return null;
  // @sync-invariant none:input-shape an unknown scope is refused before any write
  return {
    success: false,
    error: {
      code: 'E_INVALID_INPUT',
      message: `scope must be "project" or "global", got "${scope}"`,
    },
  };
}

/**
 * Read the main brain for a project memory read. An unreadable global store
 * warns and returns undefined so a failed lookup stays distinct from zero hits.
 */
async function readGlobalBrain<T>(read: () => Promise<T[]>): Promise<T[] | undefined> {
  try {
    return await read();
  } catch (error) {
    pushWarning({
      // @sync-invariant none:local-only a read-path warning; nothing is written
      code: 'W_GLOBAL_BRAIN_UNAVAILABLE',
      severity: 'warn',
      message: `Global (main brain) memory skipped: ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }
}

/**
 * Name the read-only check for each memory store a search could not read.
 *
 * @param scopes - The unreadable stores.
 * @returns One runnable check per store, then the retry.
 */
function unreadableStoreFix(scopes: Iterable<MemoryScope>): string {
  const checks = [...scopes].map(
    (scope) =>
      `Check the ${scope} store with \`cleo doctor repair-store${scope === 'global' ? ' --global' : ''} --dry-run\`.`,
  );
  return `${checks.join(' ')} Then retry the search.`;
}

function resolveRoot(projectRoot?: string): string {
  return projectRoot || getProjectRoot();
}

/**
 * Parse brain.db entry ID prefix to determine the table type.
 *
 * Conventions:
 * - D... -> decision (D001, D-xxx)
 * - P... -> pattern  (P001, P-xxx)
 * - L... -> learning (L001, L-xxx)
 * - O... or CM-... -> observation (O-xxx, CM-xxx)
 */
function parseIdPrefix(id: string): 'decision' | 'pattern' | 'learning' | 'observation' | null {
  if (id.startsWith('D-') || /^D\d/.test(id)) return 'decision';
  if (id.startsWith('P-') || /^P\d/.test(id)) return 'pattern';
  if (id.startsWith('L-') || /^L\d/.test(id)) return 'learning';
  if (id.startsWith('O-') || id.startsWith('O') || id.startsWith('CM-')) return 'observation';
  return null;
}

// ============================================================================
// Brain.db Entry Lookup
// ============================================================================

/**
 * Look up a brain.db entry by ID.
 *
 * @param entryId - Brain entry ID with type prefix (D-, P-, L-, O-, or CM-)
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult containing the typed entry data on success
 *
 * @remarks
 * Parses the ID prefix to determine the entry type (decision, pattern, learning,
 * or observation) and queries the corresponding brain.db table.
 *
 * @example
 * ```typescript
 * const result = await memoryShow('O-abc123', '/project');
 * if (result.success) console.log(result.data.type, result.data.entry);
 * ```
 */
export async function memoryShow(entryId: string, projectRoot?: string): Promise<EngineResult> {
  if (!entryId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'entryId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const entryType = parseIdPrefix(entryId);

    if (!entryType) {
      return {
        success: false,
        error: {
          code: 'E_INVALID_INPUT',
          message: `Unknown entry ID format: '${entryId}'. Expected prefix D-, P-, L-, or O-`,
        },
      };
    }

    const accessor = await getBrainAccessor(root);

    switch (entryType) {
      case 'decision': {
        const row = await accessor.getDecision(entryId);
        if (!row) {
          return {
            success: false,
            error: { code: 'E_NOT_FOUND', message: `Decision '${entryId}' not found in brain.db` },
          };
        }
        return { success: true, data: { type: 'decision', entry: row } };
      }
      case 'pattern': {
        const row = await accessor.getPattern(entryId);
        if (!row) {
          return {
            success: false,
            error: { code: 'E_NOT_FOUND', message: `Pattern '${entryId}' not found in brain.db` },
          };
        }
        return { success: true, data: { type: 'pattern', entry: row } };
      }
      case 'learning': {
        const row = await accessor.getLearning(entryId);
        if (!row) {
          return {
            success: false,
            error: { code: 'E_NOT_FOUND', message: `Learning '${entryId}' not found in brain.db` },
          };
        }
        return { success: true, data: { type: 'learning', entry: row } };
      }
      case 'observation': {
        const row = await accessor.getObservation(entryId);
        if (!row) {
          return {
            success: false,
            error: {
              code: 'E_NOT_FOUND',
              message: `Observation '${entryId}' not found in brain.db`,
            },
          };
        }
        return { success: true, data: { type: 'observation', entry: row } };
      }
    }
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_BRAIN_SHOW',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// Brain.db Aggregate Stats
// ============================================================================

/**
 * Aggregate stats from brain.db across all tables.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with observation, decision, pattern, and learning counts
 *
 * @remarks
 * Queries each brain.db table for row counts and returns a combined statistics object.
 * Returns zero counts if brain.db is not initialized.
 *
 * @example
 * ```typescript
 * const result = await memoryBrainStats('/project');
 * if (result.success) console.log(result.data.observations);
 * ```
 */
export async function memoryBrainStats(projectRoot?: string): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
    await getBrainDb(root);
    const nativeDb = getBrainNativeDb(root);

    if (!nativeDb) {
      return {
        success: true,
        data: {
          observations: 0,
          decisions: 0,
          patterns: 0,
          learnings: 0,
          total: 0,
          message: 'brain.db not initialized',
        },
      };
    }

    const obsCount = (
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_observations').get() as { cnt: number }
    ).cnt;
    const decCount = (
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_decisions').get() as { cnt: number }
    ).cnt;
    const patCount = (
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_patterns').get() as { cnt: number }
    ).cnt;
    const learnCount = (
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_learnings').get() as { cnt: number }
    ).cnt;

    return {
      success: true,
      data: {
        observations: obsCount,
        decisions: decCount,
        patterns: patCount,
        learnings: learnCount,
        total: obsCount + decCount + patCount + learnCount,
      },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_BRAIN_STATS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// Brain.db Decision Operations
// ============================================================================

/**
 * Search decisions in brain.db.
 *
 * By default, AGT-* agent dispatch rows are excluded from results so that
 * `cleo memory decision-find` returns only architectural/technical decisions.
 * Pass `includeAgentDispatch: true` to surface execution history as well.
 *
 * @param params - Search parameters (query, limit, includeAgentDispatch, etc.)
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns Formal decisions and, separately, matching decision observations.
 *
 * @remarks
 * Queries the brain.db decisions table with optional text filtering and pagination.
 * T1830: adds `decision_category != 'agent_dispatch'` filter by default.
 *
 * @example
 * ```typescript
 * // Architectural decisions only (default):
 * const result = await memoryDecisionFind({ query: 'auth' }, '/project');
 * // Include AGT-* dispatch rows:
 * const all = await memoryDecisionFind({ query: 'auth', includeAgentDispatch: true }, '/project');
 * ```
 */
export async function memoryDecisionFind(
  params: {
    query?: string;
    taskId?: string;
    limit?: number;
    includeAgentDispatch?: boolean;
    /** T14930: only decisions linked to this epic or a task under it. */
    epicId?: string;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const accessor = await getBrainAccessor(root);
    const includeAgentDispatch = params.includeAgentDispatch === true;
    const taskId = params.taskId?.trim();
    const epicId = params.epicId?.trim();
    if (taskId === '' || epicId === '') {
      // @sync-invariant none:input-shape a read refuses an empty scope; nothing is written
      return {
        success: false,
        error: {
          code: 'E_INVALID_INPUT',
          message: taskId === '' ? '--task needs a task id' : '--epic needs an epic id',
          fix:
            taskId === ''
              ? 'cleo memory decision-find --task <taskId>'
              : 'cleo memory decision-find --epic <epicId>',
        },
      };
    }

    // T14930: an epic scopes the search to the decisions linked to its subtree.
    let withinEpic: { epicId: string; taskIds: string[] } | undefined;
    if (epicId !== undefined) {
      // Ids and types only: the decisions filter needs nothing else.
      const { getSubtreeIdTypes } = await import('../store/tasks-sqlite.js');
      const subtree = await getSubtreeIdTypes(epicId, root);
      const epic = subtree.find((t) => t.id === epicId);
      if (!epic) {
        // @sync-invariant none:input-shape a read refuses an unknown epic; nothing is written
        return {
          success: false,
          error: {
            code: 'E_NOT_FOUND',
            message: `Epic not found: ${epicId}`,
            fix: `cleo find "${epicId}"`,
          },
        };
      }
      if (epic.type !== 'epic') {
        // @sync-invariant none:input-shape a read refuses a non-epic id; nothing is written
        return {
          success: false,
          error: {
            code: 'E_INVALID_INPUT',
            message: `${epicId} is a ${epic.type ?? 'task'}, not an epic`,
            fix: `cleo show ${epicId} --field /data/task/parentId`,
          },
        };
      }
      withinEpic = { epicId, taskIds: subtree.map((t) => t.id) };
    }

    // T13359 — attach each D#### decision's linked ADR slugs (spec §4: the
    // decision lookup surfaces the curated ADR records). Dynamic import, the
    // neighboring store access pattern; a link row is a cleo.db fact, the
    // decisions themselves live in brain.db.
    const { attachLinkedAdrs } = await import('../store/decision-adr-links.js');

    // Observations have no formal decision links or confirmation state. Keep
    // them separate, respect the combined cap and never infer links from text.
    const limit = memoryFindLimit(params.limit) ?? 20;
    const { getBrainNativeDb } = await import('../store/memory-sqlite.js');
    const nativeDb = getBrainNativeDb(root);
    const finish = async (rows: readonly object[]): Promise<EngineResult> => {
      const decisions = await attachLinkedAdrs(root, rows);
      const remaining = limit - decisions.length;
      const decisionObservations =
        nativeDb && !withinEpic && !taskId && remaining > 0
          ? findDecisionObservations(nativeDb, { query: params.query ?? '', limit: remaining })
          : [];
      return {
        success: true,
        data: {
          decisions,
          ...(decisionObservations.length ? { decisionObservations } : {}),
          total: decisions.length + decisionObservations.length,
        },
      };
    };

    if (params.query) {
      if (!nativeDb) {
        return { success: true, data: { decisions: [], total: 0 } };
      }

      const likePattern = `%${params.query}%`;
      // Both searches must exclude historical and unrelated rows before ranking and limiting.
      let filters = memoryEligibilityClause('decisions', 'd');
      const bindings: string[] = [];
      if (!includeAgentDispatch) {
        filters += " AND (d.decision_category IS NULL OR d.decision_category != 'agent_dispatch')";
      }
      if (taskId) {
        filters += ' AND d.context_task_id = ?';
        bindings.push(taskId);
      }
      if (withinEpic) {
        filters +=
          ' AND (d.context_epic_id = ? OR d.context_task_id IN (SELECT value FROM json_each(?)))';
        bindings.push(withinEpic.epicId, JSON.stringify(withinEpic.taskIds));
      }
      // T12073: search the FTS index, not a single LIKE over the whole query.
      //
      // `LIKE '%<entire query>%'` treats the query as ONE literal substring, so
      // any multi-word question fails unless those exact words appear
      // contiguously. `decision-find --query "index freshness median"` returned
      // zero hits against a decision whose text contains all three words —
      // while `brain_decisions_fts` matched it correctly. The decision store
      // was effectively unsearchable by natural language, which is a large part
      // of why nothing has been written to it since 2026-06-09.
      //
      // Conjunctive-first with a prefix on each term (see buildFts5Queries),
      // then the original LIKE as a last resort so behaviour never regresses
      // for a caller relying on literal-substring semantics.
      const { buildFts5Queries, matchConjunctiveFirst } = await import('./brain-search.js');
      const ftsQueries = buildFts5Queries(params.query);

      let rows: unknown[] = [];
      try {
        const ftsStmt = nativeDb.prepare(
          `SELECT d.* FROM brain_decisions_fts f
        JOIN brain_decisions d ON d.rowid = f.rowid
        WHERE brain_decisions_fts MATCH ?
        ${filters}
        ORDER BY bm25(brain_decisions_fts)
        LIMIT ?`,
        );
        rows = matchConjunctiveFirst<unknown>(
          (matchExpr) => ftsStmt.all(matchExpr, ...bindings, limit),
          ftsQueries,
        );
      } catch {
        // FTS table absent or query rejected — fall through to LIKE.
        rows = [];
      }

      if (rows.length === 0) {
        rows = nativeDb
          .prepare(
            `SELECT d.* FROM brain_decisions d
        WHERE (d.decision LIKE ? OR d.rationale LIKE ?)
        ${filters}
        ORDER BY d.created_at DESC
        LIMIT ?`,
          )
          .all(likePattern, likePattern, ...bindings, limit);
      }

      const shaped = rows.filter(
        (row): row is Record<string, unknown> => typeof row === 'object' && row !== null,
      );
      return await finish(shaped);
    }

    const decisions = await accessor.findDecisions({
      contextTaskId: taskId,
      limit,
      includeAgentDispatch,
      withinEpic,
    });

    return await finish(decisions);
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_DECISION_FIND',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Read one decision by id, with the call that recorded it (T15597).
 *
 * Reads exactly one store: project and global decisions are numbered
 * separately, so a miss never falls through to the other store's same id.
 * A retired row (replaced, or invalidated by a sweep) reads as `superseded`;
 * `supersededBy` is null when nothing replaced it.
 * `recorder.agentId` is a same-user convention, not an attestation (T15383).
 *
 * @param params - Decision id and the store to read (default `project`).
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns The decision, or `E_NOT_FOUND`.
 *
 * @example
 * ```typescript
 * const result = await memoryDecisionGet({ id: 'D042' }, '/project');
 * ```
 */
export async function memoryDecisionGet(
  params: MemoryDecisionGetParams,
  projectRoot?: string,
): Promise<EngineResult<MemoryDecisionGetResult>> {
  const scope = params.scope ?? 'project';
  try {
    const row =
      scope === 'global'
        ? await getGlobalDecision(params.id)
        : await (await getBrainAccessor(resolveRoot(projectRoot))).getDecision(params.id);
    if (row === null) {
      // @sync-invariant none:input-shape a read refuses an unknown decision id; nothing is written
      return {
        success: false,
        error: {
          code: 'E_NOT_FOUND',
          message: `Decision not found in the ${scope} store: ${params.id}`,
          fix:
            scope === 'global'
              ? `cleo memory decision-get ${params.id}`
              : `cleo memory decision-get ${params.id} --scope global`,
        },
      };
    }
    return {
      success: true,
      data: {
        id: row.id,
        decision: row.decision,
        rationale: row.rationale,
        decidedBy: row.decidedBy,
        // A replaced or swept row keeps its stored state; it no longer counts as accepted.
        confirmationState: row.supersededBy || row.invalidAt ? 'superseded' : row.confirmationState,
        linkedTask: row.contextTaskId,
        scope,
        createdAt: toIsoUtc(row.createdAt),
        supersededBy: row.supersededBy,
        recorder: { sessionId: row.recorderSessionId, agentId: row.recorderAgentId },
      },
    };
  } catch (error) {
    // @sync-invariant none:input-shape a failed read is reported; nothing is written
    return {
      success: false,
      error: {
        code: 'E_DECISION_GET',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** What a stored decision's links did, read back from the store that holds it (T15658). */
async function supersedeOutcome(
  id: string,
  read: (id: string) => Promise<Pick<DecisionGetRow, 'id' | 'supersedes' | 'supersededBy'> | null>,
): Promise<{ supersededId?: string; heldSupersedeId?: string; supersededBy?: string }> {
  const row = await read(id);
  const target = row?.supersedes ? await read(row.supersedes) : null;
  return {
    ...(target?.supersededBy === id ? { supersededId: target.id } : {}),
    ...(target && !target.supersededBy ? { heldSupersedeId: target.id } : {}),
    ...(row?.supersededBy ? { supersededBy: row.supersededBy } : {}),
  };
}

/**
 * Store a decision to brain.db.
 *
 * @param params - Decision data including title, rationale, and alternatives
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the stored decision ID
 *
 * @remarks
 * Creates a new decision entry in brain.db with a D-prefixed ID.
 * Optionally refreshes the memory bridge after storing.
 *
 * `supersedes` retires its target, except an accepted decision named by one
 * that is not accepted: that replacement is held (`heldSupersedeId`) until the
 * same decision is stored again as accepted (T15658).
 *
 * @example
 * ```typescript
 * const result = await memoryDecisionStore({ title: 'Use SQLite', rationale: 'Embedded, fast' }, '/project');
 * ```
 */
export async function memoryDecisionStore(
  params: {
    decision: string;
    rationale: string;
    alternatives?: string[];
    taskId?: string;
    sessionId?: string;
    adrPath?: string | null;
    supersedes?: string | null;
    supersededBy?: string | null;
    confirmationState?: 'proposed' | 'accepted' | 'superseded';
    decidedBy?: 'owner' | 'council' | 'agent';
    /** T13720: `global` writes the main brain (global store); default `project`. */
    scope?: string;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  const scopeError = invalidScope(params.scope);
  if (scopeError) return scopeError;
  if (!params.decision) {
    return {
      success: false,
      error: { code: 'E_INVALID_INPUT', message: 'decision text is required' },
    };
  }
  if (!params.rationale) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'rationale is required' } };
  }
  // Task links point at project rows; the main brain has none.
  if (params.scope === 'global' && params.taskId) {
    // @sync-invariant none:input-shape project-only links are refused before any global write
    return {
      success: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: '--linked-task is project-only',
        fix: 'Omit --linked-task with --scope global',
      },
    };
  }
  if (params.supersedes && params.supersededBy) {
    // @sync-invariant none:input-shape two opposite links in one call are refused before any write
    return {
      success: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: '--supersedes and --superseded-by cannot be combined',
        fix: 'Store the replacement with --supersedes only; an older decision needs no --superseded-by then',
      },
    };
  }

  try {
    if (params.scope === 'global') {
      const stored = await storeGlobalDecision(params, projectRoot);
      return {
        success: true,
        data: { ...stored, ...(await supersedeOutcome(stored.id, getGlobalDecision)) },
      };
    }
    const root = resolveRoot(projectRoot);
    // Route through storeDecision() so quality scoring and graph auto-population
    // (upsertGraphNode) run on every insert — fixes T545 regression where
    // engine-compat bypassed decisions.ts and wrote directly to the accessor,
    // leaving quality_score NULL and no graph node created.
    const row = await storeDecision(root, {
      type: 'technical',
      decision: params.decision,
      rationale: params.rationale,
      confidence: 'medium',
      outcome: 'pending',
      alternatives: params.alternatives,
      contextTaskId: params.taskId,
      adrPath: params.adrPath ?? undefined,
      supersedes: params.supersedes ?? undefined,
      supersededBy: params.supersededBy ?? undefined,
      confirmationState: params.confirmationState,
      decidedBy: params.decidedBy,
    });
    const accessor = await getBrainAccessor(root);

    return {
      success: true,
      data: {
        id: row.id,
        type: row.type,
        decision: row.decision,
        createdAt: row.createdAt,
        ...(row.originLinks ? { originLinks: row.originLinks } : {}),
        ...(await supersedeOutcome(row.id, (id) => accessor.getDecision(id))),
      },
    };
  } catch (error) {
    // T15658: a refused link keeps its own code and fix.
    if (error instanceof CleoError) return cleoErrorToEngineResult(error);
    return {
      success: false,
      error: {
        code: 'E_DECISION_STORE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// BRAIN Retrieval Operations (T5131-T5135) — Renamed from brain.* to flat ops
// ============================================================================

/**
 * Merge `memory find` doc hits into the project's BRAIN hits by RRF score
 * (T14152). When a BRAIN hit has no RRF score (the BM25-only path) the scores
 * are not comparable, so the doc hits follow the BRAIN hits instead.
 *
 * @param brain - Project BRAIN hits, best first.
 * @param docs - Doc hits, best first, each with an RRF score.
 * @returns One list, best first.
 */
function rankDocHitsWithBrain(
  brain: BrainCompactHit[],
  docs: BrainCompactHit[],
): BrainCompactHit[] {
  if (docs.length === 0) return brain;
  if (brain.some((hit) => hit.rrfScore === undefined)) return [...brain, ...docs];
  return [...brain, ...docs].sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0));
}

/**
 * The most hits `memory find --limit 0` returns (T14320): `0` means every
 * match, the same promise `list` and `find` make, bounded only by this
 * ceiling so the vector recall stays within its own limits.
 *
 * @task T14320
 */
export const MEMORY_FIND_ALL_LIMIT = 1000;

/**
 * A find limit as the searches take it (T14320): `0` asks for every match,
 * which they would otherwise read as none.
 *
 * @param limit - The caller's `--limit`.
 * @returns The limit to search with.
 * @task T14320
 */
export function memoryFindLimit(limit: number | undefined): number | undefined {
  return limit === 0 ? MEMORY_FIND_ALL_LIMIT : limit;
}

/**
 * Rank merged `memory find` hits and cut them to the limit (T14930).
 *
 * The project brain, the docs store, the main brain and lessons each return up
 * to `limit` hits, so a broad term came back several limits long, in source
 * order. Formal decisions take precedence over decision observations.
 * Within a tier, whole title phrases win, followed by word coverage (a stable
 * sort, so each source's own relevance order breaks ties, and a main-brain hit
 * that names the query still outranks a project hit that does not), then cut
 * to `limit` with a notice saying how to see the rest.
 *
 * @param hits - Every source's hits, in source order.
 * @param query - The find query.
 * @param limit - The most to return.
 * @param lessonScores - Evidence for partial lesson suggestions, computed before trimming titles.
 * @returns The ranked hits kept, and the notice when any were cut.
 * @task T14930
 */
export function rankAndCapFindHits(
  hits: BrainCompactHit[],
  query: string,
  limit: number,
  lessonScores?: ReadonlyMap<BrainCompactHit, number>,
): { results: BrainCompactHit[]; truncated?: MemoryFindTruncation } {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u))].filter(
    (w) => w.length > 1,
  );
  const NAMED = words.length + 2;
  const asked = questionWords(query).flatMap(indexWords);
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const terms = lessonScores?.size ? lessonTerms(query) : undefined;
  const score = (hit: BrainCompactHit): number => {
    if (hit.type === 'doc' && (hit.id === query.trim() || hit.replaces === query.trim()))
      return NAMED;
    const title = hit.title.toLowerCase();
    if (hit.partial && terms) {
      const support = lessonScores?.get(hit);
      if (support !== undefined) return support;
      const tokens = wordSet(title);
      return terms.filter((term) => tokens.has(term)).length;
    }
    if (words.length > 1 && title.includes(phrase)) return words.length + 1;
    // Whole words, or their start, and no framing: "in" and "is" stand inside half of all words.
    const held = indexWords(title);
    return asked.filter((w) => held.some((other) => other.startsWith(w))).length;
  };
  // T15449: evidence can corroborate a decision, never displace it. Apply
  // this before the cross-store cap, including project vs owner ties. Leave
  // the ranking of ordinary searches without decision observations intact.
  const hasEvidence = hits.some((hit) => hit.observationType === 'decision');
  const formal = (hit: BrainCompactHit) => Number(hasEvidence && hit.type === 'decision');
  const tier = (hit: BrainCompactHit) => 2 * formal(hit) + Number(!hit.partial);
  // T16941: each source has ranked its hits by all they hold, so their order stays. The title
  // decides only which source comes next, since the scores of the sources do not compare.
  const entries = hits.map((hit, index) => {
    const title = score(hit);
    return {
      hit,
      index,
      tier: tier(hit),
      title,
      leads: title === NAMED ? 3 : titleHolds(query, hit.title),
    };
  });
  const sources = [
    entries.filter(({ hit }) => hit.type !== 'doc' && hit.scope !== 'global'),
    entries.filter(({ hit }) => hit.type === 'doc'),
    entries.filter(({ hit }) => hit.type !== 'doc' && hit.scope === 'global'),
  ].map((own) =>
    own.sort(
      (a, b) =>
        b.tier - a.tier ||
        // A document asked for by its name leads, then a title that holds the whole question.
        b.leads - a.leads ||
        // Suggested lessons have a measured score of their own.
        (lessonScores?.size && a.hit.partial && b.hit.partial ? b.title - a.title : 0) ||
        a.index - b.index,
    ),
  );
  const ranked: BrainCompactHit[] = [];
  for (;;) {
    const heads = sources.flatMap((own) => (own[0] ? [{ own, ...own[0] }] : []));
    const [next] = heads.sort((a, b) => b.tier - a.tier || b.title - a.title || a.index - b.index);
    if (!next) break;
    next.own.shift();
    ranked.push(next.hit);
  }
  // T15296: a long run of project documents can bury a current owner rule
  // matching every query word in its body. Break only a multiword, zero-title
  // tie. Keep the best document and all preceding project memory in place.
  // Rank before slicing so larger limits preserve the same leading results.
  const owner = ranked.findIndex((hit) => hit.scope === 'global');
  const hit = ranked[owner];
  if (words.length > 1 && hit && !hit.partial && score(hit) === 0) {
    let firstDoc = owner;
    while (firstDoc > 0) {
      const prev = ranked[firstDoc - 1];
      if (!prev || prev.type !== 'doc' || score(prev) !== 0) break;
      firstDoc--;
    }
    if (owner > firstDoc + 1) {
      ranked.splice(owner, 1);
      ranked.splice(firstDoc + 1, 0, hit);
    }
  }
  if (ranked.length <= limit) return { results: ranked };
  const results = ranked.slice(0, limit);
  // Point to the narrower search without moving a partial lesson above
  // literal matches or exposing any lesson fields before opt-in.
  const retry =
    lessonScores?.size && isMemoryQuestion(query) && results.every((row) => row.type === 'doc')
      ? 'For lesson suggestions retry with --type lesson --include-partial (MCP lessons=true, includePartial=true).'
      : `Narrow the query, add --type, or raise --limit (0 = up to ${MEMORY_FIND_ALL_LIMIT}).`;
  return {
    results,
    truncated: {
      shown: limit,
      matched: ranked.length,
      notice: `Showing the ${limit} best of at least ${ranked.length} matches. ${retry}`,
    },
  };
}

/**
 * Compact hits keep the fetch command and evidence qualifiers, including
 * observation verification, while dropping scores and attached documents.
 *
 * @param hits - Ranked find hits.
 * @returns The same hits, compacted.
 */
function compactFindHits(hits: BrainCompactHit[]): BrainCompactHit[] {
  return hits.map(
    ({ id, type, title, date, _next, scope, partial, observationType, verified, foundBy }) => ({
      ...(observationType ? { observationType, verified } : {}),
      ...(scope === 'global' ? { scope } : {}),
      ...(partial ? { partial } : {}),
      ...(foundBy !== undefined ? { foundBy } : {}),
      id,
      type,
      title,
      date,
      ...(_next ? { _next } : {}),
    }),
  );
}

/** The columns that the search reads, of all four memory tables. */
const SEARCHED_FIELDS = [
  'decision',
  'rationale',
  'pattern',
  'context',
  'insight',
  'source',
  'title',
  'narrative',
];

/**
 * How many of the question's words the best of the returned hits holds in its
 * stored text (T16268). A single word gets the mark only when every hit is there for
 * the framing around it: "use of caching" finds "user" (T16150). It is often a task or a
 * name that a link leads from, and the linked text need not repeat it.
 * Only hits that the search itself calls partial can be weak. One without that
 * sign matched whole, matched parts of words, or came by a link; and the current
 * entry that stands for a replaced one need not repeat the words that were found.
 * Words cannot tell another wording, a missing detail or a missing source.
 *
 * @param root - The project root.
 * @param query - The find query.
 * @param hits - The hits returned, before they are compacted.
 * @returns The fields for the reply; none when there is nothing to compare or a
 *   text cannot be read, because then nothing is known.
 * @task T16268
 */
async function wordEvidence(
  root: string,
  query: string,
  hits: BrainCompactHit[],
): Promise<Pick<SearchBrainCompactResult, 'wordsCovered' | 'weakMatch'>> {
  const words = questionWords(query);
  if (!words.length || !hits.length) return {};
  const idsOf = (wanted: (hit: BrainCompactHit) => boolean) =>
    hits.filter(wanted).map((hit) => hit.id);
  try {
    const { getBrainDb } = await import('../store/memory-sqlite.js');
    const project = idsOf((hit) => hit.type !== 'doc' && hit.scope !== 'global');
    // The open handle makes this a plain read that is not logged as a fetch.
    const { results } = await fetchBrainEntries(root, { ids: project }, await getBrainDb(root));
    const global = await fetchGlobalBrain(idsOf((hit) => hit.scope === 'global'));
    let best = 0;
    for (const { id, data } of [...results, ...global]) {
      const fields = new Map<string, unknown>(Object.entries(Object(data)));
      const text = [id, ...SEARCHED_FIELDS.map((name) => fields.get(name) ?? '')].join(' ');
      best = Math.max(best, countWordsHeld(words, text));
    }
    const docs = idsOf((hit) => hit.type === 'doc');
    if (docs.length) {
      const { bestDocWordCount } = await import('../docs/docs-fts.js');
      best = Math.max(best, await bestDocWordCount(root, docs, words));
    }
    const allPartial = hits.every(
      (hit) => hit.partial && !hit.replaces && !hit.matchedHistoricalIds,
    );
    return {
      wordsCovered: { best, of: words.length },
      ...(isWeakMatch(words, best, allPartial) ? { weakMatch: true as const } : {}),
    };
  } catch {
    // The hits stand on their own: no count is better than no answer.
    return {};
  }
}

/** A query word naming the lesson type itself (`lesson`, `lessons`). */
const LESSON_WORD = /^lessons?$/i;

/** Match whole words only. Literal queries keep their original punctuation. */
function wordSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu));
}

/** Ignore question framing when looking for supporting words, never for exact matches. */
function lessonTerms(query: string): string[] {
  return [...wordSet(query)].filter(
    (word) => word.length >= 3 && !LESSON_WORD.test(word) && !isQuestionFiller(word),
  );
}

/**
 * Lessons a find matches (T14321): lessons are observations whose rule and
 * why rarely contain the word "lesson", so a query naming the type (or
 * `--type lesson`) lists them, filtered by the query's other words over the
 * rule and the why. Both brains are read; a store that fails is skipped.
 *
 * @param root - The project root.
 * @param query - The find query.
 * @param only - `--type lesson`: lessons are the whole result.
 * @param limit - The most to return.
 * @param unavailable - Per-request record of failed memory stores.
 * @param scores - Per-request ranking evidence for eligible partial hits.
 * @returns Literal hits first, then qualified suggestions, newest first on ties.
 * @task T14321
 */
async function lessonHits(
  root: string,
  query: string,
  only: boolean,
  limit: number,
  unavailable: Set<MemoryScope>,
  scores: Map<BrainCompactHit, number>,
): Promise<BrainCompactHit[]> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const named = only || words.some((w) => LESSON_WORD.test(w));
  if (!named && !isMemoryQuestion(query)) return [];
  const terms = words.filter((w) => !LESSON_WORD.test(w));
  const candidates = lessonTerms(query);
  if (!named && candidates.length < 2) return [];
  const lessons = await listLessons(root, {
    scope: 'all',
    limit: MEMORY_FIND_ALL_LIMIT,
    onStoreError: (scope) => unavailable.add(scope),
  }).catch(() => {
    // Under scope 'all', listLessons throws only if both readers failed.
    unavailable.add('project').add('global');
    return [];
  });
  const exact: BrainCompactHit[] = [];
  const partial: BrainCompactHit[] = [];
  for (const l of lessons) {
    const text = named ? `${l.rule} ${l.why}`.toLowerCase() : '';
    const literal = named && terms.every((t) => text.includes(t));
    let support = 0;
    if (!literal) {
      if (candidates.length < 2) continue;
      // A term in the rule needs corroboration in the incident or a second
      // rule term. Never suggest a lesson based on an incidental body hit.
      const rule = wordSet(l.rule);
      const matched = candidates.filter((term) => rule.has(term));
      if (!matched.length) continue;
      const why = wordSet(l.why);
      support = matched.length + matched.filter((term) => why.has(term)).length;
      if (support < 2) continue;
    }
    const hit: BrainCompactHit = {
      id: l.id,
      type: 'observation' as const,
      title: l.rule.slice(0, 80),
      date: l.createdAt,
      _next: memoryFindHitNext(l.id),
      ...(l.scope === 'global' ? { scope: 'global' as const } : {}),
    };
    if (literal) {
      exact.push(hit);
      if (exact.length === limit) break;
    } else {
      hit.partial = true;
      scores.set(hit, support);
      partial.push(hit);
    }
  }
  partial.sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
  return exact.concat(partial).slice(0, limit);
}

/**
 * Token-efficient brain search returning compact results.
 *
 * @param params - Search parameters including query string and limit
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with compact search hits (IDs and titles)
 *
 * @remarks
 * Designed for the cheapest-first retrieval pattern. Returns minimal fields
 * per hit to conserve tokens. Use memoryFetch for full entry details.
 *
 * When partial matches are allowed and nothing is found, misspelled words are replaced
 * by the nearest stored ones and the search runs once more; `searchedInstead` names
 * them (T16467). When that finds nothing either, or only a weak match, a one-shot
 * process searches the stored vectors too; `meaningSearch` says what became of it (T16150).
 *
 * @example
 * ```typescript
 * const result = await memoryFind({ query: 'authentication', limit: 10 }, '/project');
 * ```
 */
export async function memoryFind(
  params: {
    query: string;
    limit?: number;
    tables?: string[];
    /** Explicit historical search, including superseded records. */
    includeHistory?: boolean;
    dateStart?: string;
    dateEnd?: string;
    /** T418: filter results to observations produced by a specific agent. */
    agent?: string;
    /** Opt into partial full-text and lesson matches after fully supported hits. */
    includePartial?: boolean;
    /** Answer from the readable stores when partial recall was a default, not a request (T15659). */
    allowIncomplete?: boolean;
    /** T14321: `--type lesson` — lessons only. */
    lessons?: boolean;
    /** T15046: each hit as id, type, title, date and its `_next` fetch command only. */
    compact?: boolean;
    /** Up to eight further wordings of the same question, joined to one list (T16940). */
    also?: string[];
  },
  projectRoot?: string,
): Promise<EngineResult> {
  let found: EngineResult<SearchBrainCompactResult>;
  if (params.also?.length) {
    const { MOST_WORDINGS, otherWordings } = await import('./find-wordings.js');
    const also = otherWordings(params.query, params.also);
    if (also.length > MOST_WORDINGS) {
      // @sync-invariant none:input-shape reject too many wordings before any read
      return engineError(
        'E_INVALID_INPUT',
        `At most ${MOST_WORDINGS} further wordings, got ${also.length}.`,
        { fix: 'Keep the ones that differ most from the question.' },
      );
    }
    found = also.length
      ? await findInWordings(params, also, resolveRoot(projectRoot))
      : await findByWords(params, projectRoot);
  } else {
    found = await findByWords(params, projectRoot);
  }
  if (!found.success) return found;
  // Every search that can use the vectors has done so in a long-lived host, and says it.
  if (isLongLivedBrainHost())
    return { success: true, data: { meaningSearch: 'unsupported', ...found.data } };
  return {
    success: true,
    data: await addMeaningHits(resolveRoot(projectRoot), params, found.data),
  };
}

/** Nearest entries read to fill {@link MEANING_HITS} after hidden and filtered ones are left out. */
const MEANING_POOL = 50;

/**
 * Add the entries nearest in meaning when the words found nothing or a weak match (T16150).
 *
 * They follow the word hits, but keep up to half of the places: a weak match can fill
 * the page. The model is loaded for this alone, so any other answer costs what it did.
 * Nearness is no proof, so an answer with any of them is a weak match.
 *
 * @param root - The project root.
 * @param params - The find as it was asked, with the user's own words.
 * @param found - What the words found.
 * @returns The answer with `meaningSearch`. A failure leaves the word hits as they are.
 * @task T16150
 */
async function addMeaningHits(
  root: string,
  params: Parameters<typeof memoryFind>[0],
  found: SearchBrainCompactResult,
): Promise<SearchBrainCompactResult> {
  if (!params.includePartial) return { meaningSearch: 'exact-only', ...found };
  if (found.results.length && !found.weakMatch) return { meaningSearch: 'not-needed', ...found };
  const docsOnly = params.tables?.length && params.tables.every((table) => table === 'docs');
  if (docsOnly || params.lessons || params.includeHistory || params.agent !== undefined)
    return { meaningSearch: 'unsupported', ...found };

  const near = await searchSimilarOnDemand(params.query, root, MEANING_POOL);
  if (near.unavailable) {
    pushWarning({
      // @sync-invariant none:local-only a read-path warning; nothing is written
      code: 'W_MEMORY_VECTOR_UNAVAILABLE',
      severity: 'warn',
      message: `Not searched by meaning (${near.unavailable}); results come from full-text and graph only`,
      context: { reason: near.unavailable },
    });
  }
  const { getBrainNativeDb } = await import('../store/memory-sqlite.js');
  const db = getBrainNativeDb(root);
  if (!db || !near.results.length) return { meaningSearch: near.status, ...found };

  const start = isoBound(params.dateStart);
  const end = isoBound(params.dateEnd);
  const hits: BrainCompactHit[] = [];
  for (const { id, type, title, distance } of near.results) {
    // Nearest first, so every later one is too far as well.
    if (hits.length === MEANING_HITS || distance > MEANING_DISTANCE) break;
    if (type !== 'decision' && type !== 'pattern' && type !== 'learning' && type !== 'observation')
      continue;
    if (params.tables?.length && !params.tables.includes(`${type}s`)) continue;
    const stored = recallEligibleDate(db, type, id);
    if (stored === null) continue;
    const date = toIsoUtc(stored);
    if ((start && date < start) || (end && date > end)) continue;
    hits.push({
      id,
      type,
      title: title.slice(0, 80),
      date,
      byMeaning: true,
      _next: memoryFindHitNext(id),
    });
  }

  const limit = memoryFindLimit(params.limit) ?? 10;
  const ids = new Set(hits.map((hit) => hit.id));
  const isNear = (hit: BrainCompactHit) => hit.scope !== 'global' && ids.has(hit.id);
  const byWords = found.results.map((hit) =>
    isNear(hit) ? { ...hit, byMeaning: true as const } : hit,
  );
  const known = new Set(byWords.filter(isNear).map((hit) => hit.id));
  const added = hits
    .filter((hit) => !known.has(hit.id))
    .slice(0, Math.max(limit - byWords.length, Math.floor(limit / 2)));
  const kept = byWords.slice(0, limit - added.length);
  const results = [...kept, ...added];
  // A cut page may have dropped the same entry, so its count stays the lower bound it is.
  const total = found.truncated ? found.total : found.total + added.length;
  if (added.length) {
    await scheduleRetrievalTelemetry(
      root,
      params.query,
      added.map((hit) => hit.id),
      'find-vec',
      added.length * 50,
    );
  }
  return {
    meaningSearch: near.status,
    ...found,
    ...(added.length
      ? { ...(await wordEvidence(root, params.query, results)), weakMatch: true as const }
      : {}),
    results,
    total,
    tokensEstimated: results.length * 50,
    ...(found.truncated || kept.length < byWords.length
      ? {
          truncated: {
            shown: results.length,
            matched: total,
            notice: `Showing ${results.length} of at least ${total} matches. Ask in other words, add --type, or raise --limit (0 = up to ${MEMORY_FIND_ALL_LIMIT}).`,
          },
        }
      : {}),
  };
}

/**
 * {@link findByWords} for a question and its further wordings (T16940). Every wording is searched
 * with the same filters and rights. The reply is one list, and one search in the log.
 */
async function findInWordings(
  params: Parameters<typeof memoryFind>[0],
  also: string[],
  root: string,
): Promise<EngineResult<SearchBrainCompactResult>> {
  const limit = memoryFindLimit(params.limit) ?? 10;
  // As many candidates as one find ranks, so that agreement further down counts.
  const pool = { ...params, limit: Math.max(25, limit) };
  const asked = await findByWords(pool, root, true);
  if (!asked.success) return asked;
  const unavailable = new Set(asked.data.unavailableScopes);
  const others: WordingHits[] = [];
  for (const wording of also) {
    const found = await findOnce({ ...pool, query: wording }, root, wording, true);
    if (!found.success) return found;
    for (const scope of found.data.unavailableScopes ?? []) unavailable.add(scope);
    others.push({ wording, hits: found.data.results });
  }
  const { joinWordings } = await import('./find-wordings.js');
  const joined = joinWordings(asked.data.results, others);
  const results = joined.slice(0, limit);

  // The wording whose words the hits hold best speaks for the answer.
  let evidence: Awaited<ReturnType<typeof wordEvidence>> = {};
  let share = -1;
  let weak = true;
  for (const wording of [params.query, ...also]) {
    const { wordsCovered, weakMatch } = await wordEvidence(root, wording, results);
    if (!wordsCovered) continue;
    weak &&= weakMatch === true;
    if (wordsCovered.best / wordsCovered.of <= share) continue;
    share = wordsCovered.best / wordsCovered.of;
    evidence = {
      wordsCovered: { ...wordsCovered, ...(wording !== params.query && { wording }) },
    };
  }
  if (evidence.wordsCovered && weak) evidence.weakMatch = true;

  return {
    success: true,
    data: await presentFind(root, params, evidence, {
      ...(asked.data.searchedInstead ? { searchedInstead: asked.data.searchedInstead } : {}),
      results,
      total: joined.length,
      tokensEstimated: results.length * 50,
      ...(unavailable.size
        ? { unavailableScopes: [...unavailable], fix: unreadableStoreFix(unavailable) }
        : {}),
      ...(results.length < joined.length
        ? {
            truncated: {
              shown: results.length,
              matched: joined.length,
              notice: `Showing the ${results.length} best of at least ${joined.length} matches of ${also.length + 1} wordings. Add --type, or raise --limit (0 = up to ${MEMORY_FIND_ALL_LIMIT}).`,
            },
          }
        : {}),
    }),
  };
}

/** The search of {@link memoryFind} by words, with its second try for misspelled ones. */
async function findByWords(
  params: Parameters<typeof memoryFind>[0],
  projectRoot?: string,
  part = false,
): Promise<EngineResult<SearchBrainCompactResult>> {
  const first = await findOnce(params, projectRoot, params.query, part);
  if (!first.success || first.data.results.length || !params.includePartial) return first;
  const root = resolveRoot(projectRoot);
  // The empty answer stands when the words cannot be read.
  const other = await respellQuery(root, params.query, params).catch(() => null);
  if (!other) return first;
  const second = await findOnce({ ...params, query: other.query }, root, params.query, part);
  if (!second.success || !second.data.results.length) return first;
  return { success: true, data: { searchedInstead: other.replaced, ...second.data } };
}

/** Log what a find returns, compact its hits or attach the current documents, and add the evidence. */
async function presentFind(
  root: string,
  params: Parameters<typeof memoryFind>[0],
  evidence: Awaited<ReturnType<typeof wordEvidence>>,
  result: SearchBrainCompactResult,
): Promise<SearchBrainCompactResult> {
  // Record only the local memory IDs that survived the cross-source limit.
  const projectHits = params.lessons
    ? []
    : result.results.filter((hit) => hit.scope !== 'global' && hit.type !== 'doc');
  if (projectHits.length) {
    await scheduleRetrievalTelemetry(
      root,
      params.query,
      projectHits.map((hit) => hit.id),
      projectHits.some((hit) => hit.rrfScore !== undefined) ? 'find-rrf' : 'find',
      projectHits.length * 50,
    );
  }
  // Compact hits retain ranked docs but never carry attachments. Resolving
  // discarded attachments also emits a warning for every legacy document.
  if (params.compact) {
    result.results = compactFindHits(result.results);
  } else if (
    !params.lessons &&
    (/\bT\d{2,}\b/.test(params.query) || result.results.some((h) => h.type === 'decision'))
  ) {
    // T14110: surface only current documents for decisions and named tasks.
    const { attachCurrentDocs } = await import('../docs/lineage.js');
    await attachCurrentDocs(root, params.query, result);
  }
  return {
    ...evidence,
    ...result,
    ...(await logGlobalRetrieval(root, 'find', result.results)),
  };
}

/**
 * One search of {@link memoryFind}. `wordsCovered` counts the words of `asked`, the user's own.
 * With `part` it gives the bare hits for {@link findInWordings} and logs nothing.
 */
async function findOnce(
  params: Parameters<typeof memoryFind>[0],
  projectRoot?: string,
  asked = params.query,
  part = false,
): Promise<EngineResult<SearchBrainCompactResult>> {
  // T14320: `--limit 0` is every match, never none.
  params = { ...params, limit: memoryFindLimit(params.limit) };
  const unavailable = new Set<MemoryScope>();
  try {
    // Never rank requested partial suggestions against an incomplete set of stores.
    // Strict and default searches disclose unavailableScopes instead.
    const partialRecall =
      params.includePartial === true &&
      params.allowIncomplete !== true &&
      (params.lessons === true || isMemoryQuestion(params.query));
    const requirePartialCoverage = () => {
      if (partialRecall && unavailable.size) {
        // @sync-invariant none:local-only incomplete memory read, no mutation
        throw new Error(
          `Partial recall unavailable. Cannot read ${[...unavailable].join(' and ')} memory. Retry when available.`,
        );
      }
    };
    const lessonScores = new Map<BrainCompactHit, number>();
    if (params.lessons === true) {
      if (
        params.agent !== undefined ||
        params.dateStart ||
        params.dateEnd ||
        (params.tables && !params.tables.includes('observations'))
      ) {
        // @sync-invariant none:input-shape reject unsupported filters before any lesson read or write
        return engineError(
          'E_INVALID_INPUT',
          'Lesson-only search cannot apply agent, date or unrelated table filters.',
          {
            fix: 'Drop those filters, or search every observation without the lesson-only option.',
          },
        );
      }
      const root = resolveRoot(projectRoot);
      const hits = await lessonHits(
        root,
        params.query,
        true,
        params.limit ?? 10,
        unavailable,
        lessonScores,
      );
      requirePartialCoverage();
      const result: SearchBrainCompactResult = {
        results: hits,
        total: hits.length,
        tokensEstimated: hits.length * 50,
      };
      applyPartialMatchPolicy(result, params.includePartial);
      if (unavailable.size) {
        result.unavailableScopes = [...unavailable];
        result.fix = unreadableStoreFix(unavailable);
      }
      return {
        success: true,
        data: part
          ? result
          : await presentFind(root, params, await wordEvidence(root, asked, hits), result),
      };
    }
    if (
      params.tables?.some(
        (table) => !['decisions', 'patterns', 'learnings', 'observations', 'docs'].includes(table),
      )
    ) {
      // @sync-invariant none:input-shape reject an unknown table before any read
      return engineError(
        'E_INVALID_INPUT',
        'Unsupported memory table; use decisions, patterns, learnings, observations, or docs.',
        { fix: 'Pass only those table names, or omit tables to search every source.' },
      );
    }
    const root = resolveRoot(projectRoot);
    // T14152: `docs` is a source beside the BRAIN tables, never a BRAIN table.
    const withDocs = params.tables?.includes('docs') === true;
    const brainTables = params.tables?.filter((table) => table !== 'docs') as
      | Array<'decisions' | 'patterns' | 'learnings' | 'observations'>
      | undefined;
    const docsOnly = withDocs && brainTables?.length === 0;
    const limit = params.limit ?? 10;
    // T15733: give short reads the same candidates as a 25-hit page. The
    // sources rank differently from the merged title and evidence ranking.
    // Keep one extra candidate per source to detect truncation (T14930).
    const pool = Math.max(25, limit) + 1;
    const result: SearchBrainCompactResult = docsOnly
      ? { results: [], total: 0, tokensEstimated: 0 }
      : await searchBrainCompact(
          root,
          {
            query: params.query,
            limit: pool,
            tables: brainTables,
            dateStart: params.dateStart,
            dateEnd: params.dateEnd,
            agent: params.agent,
            // Count and filter once after merging all eligible sources.
            includePartial: true,
            includeHistory: params.includeHistory,
          },
          'defer',
          'pool',
          !isLongLivedBrainHost(),
        ).catch((error: unknown) => {
          if (!partialRecall) throw error;
          // @sync-invariant none:local-only do not expose the failed store's path
          throw new Error('Project memory search failed. Partial recall is unavailable.', {
            cause: error,
          });
        });
    const decisionSearch =
      brainTables?.includes('decisions') && !brainTables.includes('observations');
    if (withDocs) {
      // T14197: docs are best-effort on a read; a docs store that cannot be
      // read or indexed leaves the BRAIN hits standing alone.
      const docs = await import('../docs/lineage.js')
        .then(({ findCurrentDocs }) => findCurrentDocs(root, params.query, pool))
        .catch(() => []);
      result.results = rankDocHitsWithBrain(result.results, docs);
      result.total += docs.length;
      result.tokensEstimated += docs.length * 50;
    }
    // T13720: main-brain hits follow the project's, under their own limit, so a
    // busy project never hides them. Agent provenance and date windows are
    // project-only filters, so those searches stay project-only.
    if (!docsOnly && params.agent === undefined && !params.dateStart && !params.dateEnd) {
      const global = await readGlobalBrain(() =>
        findGlobalBrain(params.query, {
          limit: pool,
          tables: params.tables,
          includeHistory: params.includeHistory,
        }),
      );
      if (global) {
        result.results.push(...global);
        result.total += global.length;
        result.tokensEstimated += global.length * 50;
      } else {
        unavailable.add('global');
      }
    }
    if (
      !docsOnly &&
      !decisionSearch &&
      params.agent === undefined &&
      !params.dateStart &&
      !params.dateEnd &&
      (!brainTables || brainTables.includes('observations'))
    ) {
      const lessons = await lessonHits(root, params.query, false, pool, unavailable, lessonScores);
      const key = (h: BrainCompactHit) => `${h.scope ?? 'project'}:${h.id}`;
      const byId = new Map(
        lessons.length
          ? result.results.filter((h) => h.type === 'observation').map((h) => [key(h), h] as const)
          : [],
      );
      for (const hit of lessons) {
        const existing = byId.get(key(hit));
        if (existing) {
          if (existing.partial && !hit.partial) delete existing.partial;
          const score = lessonScores.get(hit);
          if (score !== undefined) lessonScores.set(existing, score);
          continue;
        }
        result.results.push(hit);
        result.total++;
        result.tokensEstimated += 50;
      }
    }
    requirePartialCoverage();
    delete result.partialMatches;
    applyPartialMatchPolicy(result, params.includePartial);
    if (unavailable.size) {
      result.unavailableScopes = [...unavailable];
      result.fix = unreadableStoreFix(unavailable);
    }
    // Apply the display limit once, after ranking the merged candidates.
    const capped = rankAndCapFindHits(result.results, params.query, limit, lessonScores);
    result.results = capped.results;
    result.tokensEstimated = result.results.length * 50;
    if (capped.truncated) {
      result.truncated = capped.truncated;
      result.total = capped.truncated.matched;
    }
    return {
      success: true,
      data: part
        ? result
        : await presentFind(root, params, await wordEvidence(root, asked, result.results), result),
    };
  } catch (error) {
    // @sync-invariant none:local-only a failed memory read, no mutation
    return engineError('E_BRAIN_SEARCH', error instanceof Error ? error.message : String(error), {
      fix: unavailable.size
        ? `${unreadableStoreFix(unavailable)} To search the readable stores now, omit --include-partial.`
        : unreadableStoreFix(['project']),
    });
  }
}

/**
 * Chronological context around a brain entry anchor.
 *
 * @param params - Timeline parameters including anchor ID and window size
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with chronologically ordered entries around the anchor
 *
 * @remarks
 * Retrieves entries before and after a given anchor ID for temporal context.
 * Useful for understanding the sequence of observations and decisions.
 *
 * @example
 * ```typescript
 * const result = await memoryTimeline({ anchorId: 'O-abc123', window: 5 }, '/project');
 * ```
 */
export async function memoryTimeline(
  params: { anchor: string; depthBefore?: number; depthAfter?: number },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const result = await timelineBrain(root, {
      anchor: params.anchor,
      depthBefore: params.depthBefore,
      depthAfter: params.depthAfter,
    });
    return { success: true, data: result };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_BRAIN_TIMELINE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Batch fetch brain entries by IDs.
 *
 * @param params - Fetch parameters including an array of entry IDs
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with full entry details for each requested ID
 *
 * @remarks
 * Use after memoryFind to retrieve full details for specific entries.
 * Part of the 3-layer retrieval pattern: search -> filter -> fetch.
 *
 * @example
 * ```typescript
 * const result = await memoryFetch({ ids: ['O-abc123', 'D-def456'] }, '/project');
 * ```
 */
export async function memoryFetch(
  params: MemoryFetchParams,
  projectRoot?: string,
): Promise<EngineResult> {
  const ids = memoryFetchIdsSchema.safeParse(params?.ids);
  if (!ids.success) {
    // @sync-invariant none:input-shape A read-only fetch rejects the batch before opening either store.
    return {
      success: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'ids must be a non-empty array of memory IDs, one per item',
      },
    };
  }
  try {
    const root = resolveRoot(projectRoot);
    const result = await fetchBrainEntries(root, { ids: ids.data });
    // T13720: ids also resolve in the main brain; a project and a global row
    // may share an id (D001), so both are returned, each with its scope.
    const global = await readGlobalBrain(() => fetchGlobalBrain(ids.data));
    if (!global) {
      result.unavailableScopes = ['global'];
      const unresolved = result.notFound.filter(globalEntryType);
      if (unresolved.length) {
        result.unresolved = unresolved;
        result.notFound = result.notFound.filter((id) => !globalEntryType(id));
      }
      return { success: true, data: result };
    }
    result.results.push(...global);
    const found = new Set(global.map((entry) => entry.id));
    result.notFound = result.notFound.filter((id) => !found.has(id));
    result.tokensEstimated += global.length * 500;
    return {
      success: true,
      data: { ...result, ...(await logGlobalRetrieval(root, 'fetch', global)) },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_BRAIN_FETCH',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Save an observation to brain.db.
 *
 * @param params - Observation data including optional source-session, attachment and derivation provenance
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the stored observation ID
 *
 * @remarks
 * Creates a new observation entry in brain.db with an O-prefixed ID.
 * Optionally refreshes the memory bridge after storing.
 * Omitted project metadata comes from the declared project identity; omitted
 * session and agent metadata describe this capture's active, bound publisher.
 * Supplied provenance retains its existing validation and is never replaced.
 * Optional caller lookup failures warn without blocking a global write.
 * Unattended sentient daemons do not borrow an inherited terminal/environment
 * identity; an active request-scoped connection can still identify its caller.
 * Attribution of processing work to its live caller does not invent the
 * authorship or derivation sources of the facts being processed.
 *
 * @example
 * ```typescript
 * const result = await memoryObserve({ text: 'Auth uses JWT', title: 'Auth discovery' }, '/project');
 * ```
 */
export async function memoryObserve(
  params: {
    text: string;
    title?: string;
    type?: string;
    project?: string;
    sourceSessionId?: string;
    sourceType?: string;
    /** T417: agent provenance — name of the spawned agent producing this observation. */
    agent?: string;
    /**
     * T799: SHA-256 refs of attachments to link to this observation.
     * Stored in `attachments_json` in either scope.
     */
    attachmentRefs?: string[];
    /** Producer pipeline tag; unknown when not supplied. */
    origin?: ObserveBrainParams['origin'];
    /** Source observation IDs this capture was derived from. */
    provenanceChain?: ObserveBrainParams['provenanceChain'];
    /** T12494: opt in to a System One type choice when `type` is absent (interactive observe only). */
    askTypeDecision?: boolean;
    /** T13720: `global` writes the main brain (global store); default `project`. */
    scope?: string;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  const scopeError = invalidScope(params.scope);
  if (scopeError) return scopeError;
  if (params.type === 'lesson') {
    const ruleError = lessonRuleError(params.title);
    if (ruleError) {
      // @sync-invariant none:input-shape a lesson without a one-line rule is refused before any write
      return { success: false, error: { code: 'E_INVALID_INPUT', message: ruleError } };
    }
  }
  // T13949: process lessons are cross-project, so they default to the main brain.
  const scope = params.scope ?? (params.type === 'lesson' ? 'global' : undefined);
  try {
    let captureParams = params;
    if (
      params.project === undefined ||
      params.sourceSessionId === undefined ||
      params.agent === undefined
    ) {
      let contextRoot: string | undefined;
      try {
        contextRoot = resolveRoot(projectRoot);
      } catch {
        // Global capture also works outside a project; project writes retain their refusal below.
      }
      if (contextRoot) {
        const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
        const identity = readDeclaredProjectIdentity(contextRoot);
        if (identity) {
          let caller: Session | undefined;
          if (params.sourceSessionId === undefined || params.agent === undefined) {
            try {
              const { activeCallerSession } = await import('./origin-links.js');
              caller = await activeCallerSession(contextRoot);
            } catch (error) {
              pushWarning({
                // @sync-invariant none:local-only lookup warning; capture continues without inferred attribution
                code: 'W_MEMORY_CAPTURE_CONTEXT_UNAVAILABLE',
                severity: 'warn',
                message: `Capture continued without caller session metadata: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
          captureParams = {
            ...params,
            project: params.project ?? identity.projectId,
            sourceSessionId: params.sourceSessionId ?? caller?.id,
            agent: params.agent ?? caller?.agentIdentifier ?? undefined,
          };
        }
      }
    }
    if (scope === 'global') {
      return { success: true, data: await observeGlobalBrain(captureParams) };
    }
    const root = resolveRoot(projectRoot);
    const observeParams: ObserveBrainParams = {
      text: params.text,
      title: params.title,
      type: params.type as ObserveBrainParams['type'],
      project: captureParams.project,
      sourceSessionId: captureParams.sourceSessionId,
      sourceType: params.sourceType as ObserveBrainParams['sourceType'],
      agent: captureParams.agent,
      attachmentRefs: params.attachmentRefs,
      origin: params.origin,
      provenanceChain: params.provenanceChain,
      ...(params.askTypeDecision ? { askTypeDecision: true } : {}),
    };

    // T419: route mental-model observations (agent-tagged, relevant type) through
    // the async reinforcement queue for non-blocking writes (ULTRAPLAN L5).
    // All other observations use the existing synchronous path.
    let result: Awaited<ReturnType<typeof observeBrain>>;
    if (isMentalModelObservation(observeParams) && params.agent) {
      result = await mentalModelQueue.enqueue(root, {
        ...observeParams,
        agent: params.agent,
      });
    } else {
      result = await observeBrain(root, observeParams);
    }

    return { success: true, data: result };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_BRAIN_OBSERVE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Replace a current lesson with a new one in the same store (T15658).
 *
 * The replacement is stored first, so a refused or interrupted call never loses
 * the old rule, and repeating the call finishes it. Text that already is a
 * current lesson merges into that lesson, which then replaces the old one.
 *
 * @param params - The lesson to replace, and the new rule (`title`) and why (`text`).
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns The current lesson's id and the id it replaced.
 */
export async function memoryLessonReplace(
  params: MemoryLessonReplaceParams,
  projectRoot?: string,
): Promise<EngineResult<MemoryLessonReplaceResult>> {
  const scopeError = invalidScope(params.scope);
  if (scopeError) return scopeError as EngineResult<MemoryLessonReplaceResult>;
  try {
    const root = resolveRoot(projectRoot);
    const scope = await requireCurrentLesson(root, params.id, params.scope);
    const observed = (await memoryObserve(
      {
        text: params.text,
        title: params.title,
        type: 'lesson',
        sourceType: 'manual',
        scope,
        provenanceChain: [params.id],
      },
      root,
    )) as EngineResult<ObserveBrainResult>;
    if (!observed.success) return observed;
    const { id, stored, gateAction, gateReason } = observed.data;
    if (id === params.id) {
      // @sync-invariant none:input-shape a lesson replaced by its own text is refused; it stays current
      return engineError('E_SELF_SUPERSEDE', `Lesson ${id} cannot replace itself`, {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: 'Give a different text: the why of the new rule, including what changed',
      });
    }
    if (stored === false && gateAction !== 'merged') {
      // @sync-invariant none:input-shape the gate stored nothing, so the old lesson stays current
      return engineError(
        'E_OBSERVE_NOT_STORED',
        `Nothing stored, and ${params.id} stays current: ${gateReason ?? 'the extraction gate declined it'}`,
        {
          exitCode: ExitCode.OBSERVE_NOT_STORED,
          fix: 'Reword the lesson text and repeat the command',
        },
      );
    }
    await retireLesson(root, params.id, scope, id);
    return { success: true, data: { id, replacedId: params.id, scope } };
  } catch (error) {
    // @sync-invariant none:input-shape a refusal keeps its own code; only an unexpected failure gets this one
    return cleoErrorToEngineResult(error, 'E_LESSON_REPLACE');
  }
}

/**
 * Retire a lesson that no longer applies and has no replacement (T15658). The
 * row is kept as history; the reason is kept in the audit log.
 *
 * @param params - The lesson to retire.
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns The retired lesson's id, store and retirement time.
 */
export async function memoryLessonRetire(
  params: Pick<MemoryLessonRetireParams, 'id' | 'scope'>,
  projectRoot?: string,
): Promise<EngineResult<MemoryLessonRetireResult>> {
  const scopeError = invalidScope(params.scope);
  if (scopeError) return scopeError as EngineResult<MemoryLessonRetireResult>;
  try {
    const root = resolveRoot(projectRoot);
    const scope = await requireCurrentLesson(root, params.id, params.scope);
    const retiredAt = await retireLesson(root, params.id, scope);
    return { success: true, data: { id: params.id, scope, retiredAt } };
  } catch (error) {
    // @sync-invariant none:input-shape a refusal keeps its own code; only an unexpected failure gets this one
    return cleoErrorToEngineResult(error, 'E_LESSON_RETIRE');
  }
}

// ============================================================================
// BRAIN Pattern Operations (T4770)
// ============================================================================

/**
 * Store a pattern to BRAIN memory.
 *
 * @param params - Pattern data including pattern string, type, and confidence; `linkedDoc`
 *   names a source document by slug, id or SHA-256
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the stored pattern ID and `originLinks`
 *
 * @remarks
 * Persists a detected pattern (success or failure) to brain.db for future scoring.
 * Links it to the calling session, its current task, the task ids in `examples`
 * and `linkedDoc` (T16078). An unknown `linkedDoc` is refused before the write; an
 * unknown task id is reported in `originLinks.notLinked`.
 *
 * @example
 * ```typescript
 * const result = await memoryPatternStore({ pattern: 'migration', type: 'success' }, '/project');
 * ```
 */
export async function memoryPatternStore(
  params: StorePatternParams & { linkedDoc?: string },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    // Loaded here, so that reading memory does not pay for it.
    const { linkMemoryOrigins, resolveOriginDocument } = await import('./origin-links.js');
    const document = await resolveOriginDocument(root, params.linkedDoc);
    const result = await storePattern(root, params);
    const { id, pattern, context, qualityScore, type, impact } = result;
    const originLinks = await linkMemoryOrigins(
      root,
      {
        kind: 'pattern',
        id,
        text: pattern,
        content: pattern + context,
        qualityScore,
        metadata: { type, impact: impact ?? undefined },
      },
      { tasks: params.examples, document },
    );
    return { success: true, data: { ...result, originLinks } };
  } catch (error) {
    return cleoErrorToEngineResult(error, 'E_PATTERN_STORE', String(error));
  }
}

/**
 * Search patterns in BRAIN memory.
 *
 * @param params - Search parameters including query and type filter
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with matching pattern entries
 *
 * @remarks
 * Queries the brain.db patterns table with optional type filtering.
 *
 * @example
 * ```typescript
 * const result = await memoryPatternFind({ type: 'success', limit: 10 }, '/project');
 * ```
 */
export async function memoryPatternFind(
  params: SearchPatternParams,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const results = await searchPatterns(root, { ...params, limit: memoryFindLimit(params.limit) });
    return { success: true, data: { patterns: results, total: results.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_PATTERN_SEARCH',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Get pattern memory statistics.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with pattern counts by type and overall totals
 *
 * @remarks
 * Aggregates pattern data from brain.db to provide type distribution and counts.
 *
 * @example
 * ```typescript
 * const result = await memoryPatternStats('/project');
 * ```
 */
export async function memoryPatternStats(projectRoot?: string): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const stats = await patternStats(root);
    return { success: true, data: stats };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_PATTERN_STATS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// BRAIN Learning Operations (T4770)
// ============================================================================

/**
 * Store a learning to BRAIN memory.
 *
 * @param params - Learning data including text and confidence level; `linkedDoc`
 *   names a source document by slug, id or SHA-256
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the stored learning ID and `originLinks`
 *
 * @remarks
 * Creates a new learning entry in brain.db with an L-prefixed ID.
 * Links it to the calling session, its current task, the task ids in
 * `applicableTypes` (where `--linked-task` puts them) and `linkedDoc` (T16078).
 * An unknown `linkedDoc` is refused before the write; an unknown task id is
 * reported in `originLinks.notLinked`.
 *
 * @example
 * ```typescript
 * const result = await memoryLearningStore({ text: 'Drizzle v1 requires beta flag' }, '/project');
 * ```
 */
export async function memoryLearningStore(
  params: StoreLearningParams & { linkedDoc?: string },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    // Loaded here, so that reading memory does not pay for it.
    const { linkMemoryOrigins, resolveOriginDocument } = await import('./origin-links.js');
    const document = await resolveOriginDocument(root, params.linkedDoc);
    const result = await storeLearning(root, params);
    const { id, insight, application, qualityScore, source, confidence, actionable } = result;
    const originLinks = await linkMemoryOrigins(
      root,
      {
        kind: 'learning',
        id,
        text: insight,
        content: insight + (application ?? ''),
        qualityScore,
        metadata: { source, confidence, actionable },
      },
      { tasks: params.applicableTypes, document },
    );
    return { success: true, data: { ...result, originLinks } };
  } catch (error) {
    return cleoErrorToEngineResult(error, 'E_LEARNING_STORE', String(error));
  }
}

/**
 * Search learnings in BRAIN memory.
 *
 * @param params - Search parameters including query and limit
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with matching learning entries
 *
 * @remarks
 * Queries the brain.db learnings table with optional text filtering.
 *
 * @example
 * ```typescript
 * const result = await memoryLearningFind({ query: 'drizzle' }, '/project');
 * ```
 */
export async function memoryLearningFind(
  params: SearchLearningParams,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const results = await searchLearnings(root, {
      ...params,
      limit: memoryFindLimit(params.limit),
    });
    return { success: true, data: { learnings: results, total: results.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_LEARNING_SEARCH',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Get learning memory statistics.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with learning counts and confidence distribution
 *
 * @remarks
 * Aggregates learning data from brain.db to provide totals and breakdowns.
 *
 * @example
 * ```typescript
 * const result = await memoryLearningStats('/project');
 * ```
 */
export async function memoryLearningStats(projectRoot?: string): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const stats = await learningStats(root);
    return { success: true, data: stats };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_LEARNING_STATS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// BRAIN Advanced Queries & Links (T5241)
// ============================================================================

/**
 * Find contradictory entries in brain.db.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with pairs of contradicting observations
 *
 * @remarks
 * Scans brain.db for observations that contradict each other based on
 * semantic similarity and opposing sentiment or content.
 *
 * @example
 * ```typescript
 * const result = await memoryContradictions('/project');
 * if (result.success) console.log(result.data.contradictions);
 * ```
 */
export async function memoryContradictions(projectRoot?: string): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
    await getBrainDb(root);
    const nativeDb = getBrainNativeDb(root);

    if (!nativeDb) {
      return { success: true, data: { contradictions: [] } };
    }

    // Negation patterns for detecting contradictions (adapted from manifest logic)
    const negationPairs: Array<[RegExp, RegExp]> = [
      [/\bdoes NOT\b/i, /\bdoes\b(?!.*\bnot\b)/i],
      [/\bcannot\b/i, /\bcan\b(?!.*\bnot\b)/i],
      [/\bno\s+\w+\s+required\b/i, /\brequired\b(?!.*\bno\b)/i],
      [
        /\bnot\s+(?:available|supported|possible|recommended)\b/i,
        /\b(?:available|supported|possible|recommended)\b(?!.*\bnot\b)/i,
      ],
      [/\bwithout\b/i, /\brequires?\b/i],
      [/\bavoid\b/i, /\buse\b/i],
      [/\bdeprecated\b/i, /\brecommended\b/i],
      [/\banti-pattern\b/i, /\bbest practice\b/i],
    ];

    // Fetch all decisions with context for comparison
    const decisions = nativeDb
      .prepare(`
      SELECT id, type, decision, rationale, context_task_id, created_at
      FROM brain_decisions
      ORDER BY created_at DESC
    `)
      .all() as Array<{
      id: string;
      type: string;
      decision: string;
      rationale: string;
      context_task_id: string | null;
      created_at: string;
    }>;

    // Fetch all patterns
    const patterns = nativeDb
      .prepare(`
      SELECT id, type, pattern, context, anti_pattern, created_at
      FROM brain_patterns
      ORDER BY created_at DESC
    `)
      .all() as Array<{
      id: string;
      type: string;
      pattern: string;
      context: string;
      anti_pattern: string | null;
      created_at: string;
    }>;

    // Fetch all learnings
    const learnings = nativeDb
      .prepare(`
      SELECT id, insight, source, created_at
      FROM brain_learnings
      ORDER BY created_at DESC
    `)
      .all() as Array<{
      id: string;
      insight: string;
      source: string;
      created_at: string;
    }>;

    const contradictions: ContradictionDetail[] = [];
    const seenPairs = new Set<string>();

    // Helper to create sorted pair key
    const pairKey = (idA: string, idB: string) => (idA < idB ? `${idA}::${idB}` : `${idB}::${idA}`);

    // Check decisions against each other (grouped by task context)
    const decisionsByTask = new Map<string | null, typeof decisions>();
    for (const d of decisions) {
      const key = d.context_task_id;
      if (!decisionsByTask.has(key)) decisionsByTask.set(key, []);
      decisionsByTask.get(key)!.push(d);
    }

    for (const [taskId, taskDecisions] of decisionsByTask) {
      if (taskDecisions.length < 2) continue;

      for (let i = 0; i < taskDecisions.length; i++) {
        for (let j = i + 1; j < taskDecisions.length; j++) {
          const a = taskDecisions[i]!;
          const b = taskDecisions[j]!;
          const key = pairKey(a.id, b.id);
          if (seenPairs.has(key)) continue;

          const contentA = `${a.decision} ${a.rationale}`;
          const contentB = `${b.decision} ${b.rationale}`;

          for (const [patternNeg, patternPos] of negationPairs) {
            if (
              (patternNeg.test(contentA) && patternPos.test(contentB)) ||
              (patternPos.test(contentA) && patternNeg.test(contentB))
            ) {
              seenPairs.add(key);
              contradictions.push({
                entryA: {
                  id: a.id,
                  type: 'decision',
                  content: a.decision,
                  createdAt: a.created_at,
                },
                entryB: {
                  id: b.id,
                  type: 'decision',
                  content: b.decision,
                  createdAt: b.created_at,
                },
                context: taskId || undefined,
                conflictDetails: `Negation pattern: "${contentA.slice(0, 80)}..." vs "${contentB.slice(0, 80)}..."`,
              });
              break;
            }
          }
        }
      }
    }

    // Check patterns with anti-patterns
    for (const p of patterns) {
      if (p.anti_pattern) {
        contradictions.push({
          entryA: { id: p.id, type: 'pattern', content: p.pattern, createdAt: p.created_at },
          entryB: {
            id: p.id,
            type: 'anti-pattern',
            content: p.anti_pattern,
            createdAt: p.created_at,
          },
          conflictDetails: `Pattern defines its own anti-pattern`,
        });
      }
    }

    // Check learnings against each other
    for (let i = 0; i < learnings.length; i++) {
      for (let j = i + 1; j < learnings.length; j++) {
        const a = learnings[i]!;
        const b = learnings[j]!;
        const key = pairKey(a.id, b.id);
        if (seenPairs.has(key)) continue;

        for (const [patternNeg, patternPos] of negationPairs) {
          if (
            (patternNeg.test(a.insight) && patternPos.test(b.insight)) ||
            (patternPos.test(a.insight) && patternNeg.test(b.insight))
          ) {
            seenPairs.add(key);
            contradictions.push({
              entryA: { id: a.id, type: 'learning', content: a.insight, createdAt: a.created_at },
              entryB: { id: b.id, type: 'learning', content: b.insight, createdAt: b.created_at },
              conflictDetails: `Learning contradiction detected`,
            });
            break;
          }
        }
      }
    }

    return { success: true, data: { contradictions } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_CONTRADICTIONS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Find superseded entries in brain.db.
 *
 * Identifies entries that have been superseded by newer entries on the same topic.
 *
 * @param params - Superseded search parameters
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with superseded entry pairs and their replacements
 *
 * @remarks
 * Scans brain.db for entries where a newer observation or decision covers
 * the same topic, rendering the older entry obsolete.
 *
 * For brain.db, we group by:
 * - Decisions: type + contextTaskId/contextEpicId
 * - Patterns: type + context (first 100 chars for similarity)
 * - Learnings: source + applicableTypes
 * - Observations: type + project
 *
 * @example
 * ```typescript
 * const result = await memorySuperseded({ type: 'decision' }, '/project');
 * ```
 */
export async function memorySuperseded(
  params?: { type?: string; project?: string },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
    await getBrainDb(root);
    const nativeDb = getBrainNativeDb(root);

    if (!nativeDb) {
      return { success: true, data: { superseded: [] } };
    }

    const superseded: SupersededEntry[] = [];

    // Helper to normalize and group by key
    const addSuperseded = (entries: BrainEntrySummary[], groupKey: string) => {
      if (entries.length < 2) return;

      // Sort by creation date (oldest first)
      const sorted = [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      // All but the newest are superseded by the newest
      const newest = sorted[sorted.length - 1];
      for (let i = 0; i < sorted.length - 1; i++) {
        superseded.push({
          oldEntry: sorted[i],
          replacement: newest,
          grouping: groupKey,
        });
      }
    };

    // === DECISIONS: Group by type + contextTaskId/contextEpicId ===
    const decisionGroups = new Map<string, BrainEntrySummary[]>();
    const decisionQuery = params?.type
      ? `SELECT id, type, decision, context_task_id, context_epic_id, created_at
          FROM brain_decisions WHERE type = ? ORDER BY created_at DESC`
      : `SELECT id, type, decision, context_task_id, context_epic_id, created_at
          FROM brain_decisions ORDER BY created_at DESC`;
    const decisionParams = params?.type ? [params.type] : [];
    const decisions = nativeDb.prepare(decisionQuery).all(...decisionParams) as Array<{
      id: string;
      type: string;
      decision: string;
      context_task_id: string | null;
      context_epic_id: string | null;
      created_at: string;
    }>;

    for (const d of decisions) {
      const contextKey = d.context_task_id || d.context_epic_id || 'general';
      const groupKey = `decision:${d.type}:${contextKey}`;
      if (!decisionGroups.has(groupKey)) decisionGroups.set(groupKey, []);
      decisionGroups.get(groupKey)!.push({
        id: d.id,
        type: d.type,
        createdAt: d.created_at,
        summary: d.decision.slice(0, 100),
      });
    }

    for (const [key, entries] of decisionGroups) {
      addSuperseded(entries, key);
    }

    // === PATTERNS: Group by type + context (first 100 chars for similarity) ===
    const patternGroups = new Map<string, BrainEntrySummary[]>();
    const patternQuery = params?.type
      ? `SELECT id, type, pattern, context, extracted_at
          FROM brain_patterns WHERE type = ? ORDER BY extracted_at DESC`
      : `SELECT id, type, pattern, context, extracted_at
          FROM brain_patterns ORDER BY extracted_at DESC`;
    const patternParams = params?.type ? [params.type] : [];
    const patterns = nativeDb.prepare(patternQuery).all(...patternParams) as Array<{
      id: string;
      type: string;
      pattern: string;
      context: string;
      extracted_at: string;
    }>;

    for (const p of patterns) {
      // Use first 80 chars of context as grouping key for similarity
      const contextKey = p.context?.slice(0, 80) || 'unknown';
      const groupKey = `pattern:${p.type}:${contextKey}`;
      if (!patternGroups.has(groupKey)) patternGroups.set(groupKey, []);
      patternGroups.get(groupKey)!.push({
        id: p.id,
        type: p.type,
        createdAt: p.extracted_at,
        summary: p.pattern.slice(0, 100),
      });
    }

    for (const [key, entries] of patternGroups) {
      addSuperseded(entries, key);
    }

    // === LEARNINGS: Group by source + applicableTypes ===
    const learningGroups = new Map<string, BrainEntrySummary[]>();
    const learningQuery = `SELECT id, source, insight, applicable_types_json, created_at
        FROM brain_learnings ORDER BY created_at DESC`;
    const learnings = nativeDb.prepare(learningQuery).all() as Array<{
      id: string;
      source: string;
      insight: string;
      applicable_types_json: string | null;
      created_at: string;
    }>;

    for (const l of learnings) {
      const applicableTypes = l.applicable_types_json
        ? JSON.parse(l.applicable_types_json).slice(0, 2).join(',')
        : 'general';
      const groupKey = `learning:${l.source}:${applicableTypes}`;
      if (!learningGroups.has(groupKey)) learningGroups.set(groupKey, []);
      learningGroups.get(groupKey)!.push({
        id: l.id,
        type: 'learning',
        createdAt: l.created_at,
        summary: l.insight.slice(0, 100),
      });
    }

    for (const [key, entries] of learningGroups) {
      addSuperseded(entries, key);
    }

    // === OBSERVATIONS: Group by type + project ===
    const observationGroups = new Map<string, BrainEntrySummary[]>();
    const observationQuery = params?.type
      ? `SELECT id, type, title, project, created_at
          FROM brain_observations WHERE type = ? ORDER BY created_at DESC`
      : `SELECT id, type, title, project, created_at
          FROM brain_observations ORDER BY created_at DESC`;
    const observationParams = params?.type ? [params.type] : [];
    const observations = nativeDb.prepare(observationQuery).all(...observationParams) as Array<{
      id: string;
      type: string;
      title: string;
      project: string | null;
      created_at: string;
    }>;

    for (const o of observations) {
      const projectKey = params?.project ? params.project : o.project || 'general';
      const groupKey = `observation:${o.type}:${projectKey}`;
      if (!observationGroups.has(groupKey)) observationGroups.set(groupKey, []);
      observationGroups.get(groupKey)!.push({
        id: o.id,
        type: o.type,
        createdAt: o.created_at,
        summary: o.title.slice(0, 100),
      });
    }

    for (const [key, entries] of observationGroups) {
      addSuperseded(entries, key);
    }

    return { success: true, data: { superseded, total: superseded.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_MEMORY_SUPERSEDED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Link a brain entry to a task.
 *
 * @param params - Link parameters including entryId and taskId
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult confirming the link was created
 *
 * @remarks
 * Creates an association between a brain.db entry and a task in tasks.db.
 * Used for traceability between memory entries and the work they relate to.
 *
 * @example
 * ```typescript
 * const result = await memoryLink({ entryId: 'O-abc123', taskId: 'T042' }, '/project');
 * ```
 */
export async function memoryLink(
  params: { taskId: string; entryId: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.taskId || !params.entryId) {
    return {
      success: false,
      error: { code: 'E_INVALID_INPUT', message: 'taskId and entryId are required' },
    };
  }

  const entryType = parseIdPrefix(params.entryId);
  if (!entryType) {
    return {
      success: false,
      error: { code: 'E_INVALID_INPUT', message: 'Invalid entryId format' },
    };
  }

  try {
    const root = resolveRoot(projectRoot);
    await linkMemoryToTask(root, entryType, params.entryId, params.taskId, 'applies_to');
    return {
      success: true,
      data: { linked: true, taskId: params.taskId, entryId: params.entryId },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_MEMORY_LINK',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Remove a link between a brain entry and a task.
 *
 * @param params - Unlink parameters including entryId and taskId
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult confirming the link was removed
 *
 * @remarks
 * Removes the association created by memoryLink. Idempotent if the link
 * does not exist.
 *
 * @example
 * ```typescript
 * const result = await memoryUnlink({ entryId: 'O-abc123', taskId: 'T042' }, '/project');
 * ```
 */
export async function memoryUnlink(
  params: { taskId: string; entryId: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.taskId || !params.entryId) {
    return {
      success: false,
      error: { code: 'E_INVALID_INPUT', message: 'taskId and entryId are required' },
    };
  }

  const entryType = parseIdPrefix(params.entryId);
  if (!entryType) {
    return {
      success: false,
      error: { code: 'E_INVALID_INPUT', message: 'Invalid entryId format' },
    };
  }

  try {
    const root = resolveRoot(projectRoot);
    await unlinkMemoryFromTask(root, entryType, params.entryId, params.taskId, 'applies_to');
    return {
      success: true,
      data: { unlinked: true, taskId: params.taskId, entryId: params.entryId },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_MEMORY_UNLINK',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// PageIndex Graph Operations (T5385)
// ============================================================================

/**
 * Add a node or edge to the PageIndex graph.
 *
 * @param params - Graph add parameters (node data or edge endpoints)
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult confirming the node or edge was added
 *
 * @remarks
 * Supports adding both nodes (concepts) and edges (relationships) to the
 * brain.db knowledge graph (PageIndex).
 *
 * @example
 * ```typescript
 * const result = await memoryGraphAdd({ type: 'node', label: 'auth', nodeType: 'concept' }, '/project');
 * ```
 */
export async function memoryGraphAdd(
  params: {
    nodeId?: string;
    nodeType?: string;
    label?: string;
    metadataJson?: string;
    fromId?: string;
    toId?: string;
    edgeType?: string;
    weight?: number;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const accessor = await getBrainAccessor(root);

    // Edge mode: fromId + toId + edgeType
    if (params.fromId && params.toId && params.edgeType) {
      const edge = await accessor.addPageEdge({
        fromId: params.fromId,
        toId: params.toId,
        edgeType:
          params.edgeType as typeof import('../store/schema/memory-schema.js').BRAIN_EDGE_TYPES[number],
        weight: params.weight,
      });
      return { success: true, data: { type: 'edge', edge } };
    }

    // Node mode: nodeId + nodeType + label
    if (params.nodeId && params.nodeType && params.label) {
      const node = await accessor.addPageNode({
        id: params.nodeId,
        nodeType:
          params.nodeType as typeof import('../store/schema/memory-schema.js').BRAIN_NODE_TYPES[number],
        label: params.label,
        metadataJson: params.metadataJson,
      });
      return { success: true, data: { type: 'node', node } };
    }

    return {
      success: false,
      error: {
        code: 'E_INVALID_INPUT',
        message:
          'Provide (nodeId + nodeType + label) for a node or (fromId + toId + edgeType) for an edge',
      },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_ADD',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Get a node and its edges from the PageIndex graph.
 *
 * @param params - Parameters including the node ID to look up
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the node data and its connected edges
 *
 * @remarks
 * Returns the full node record plus all edges where the node appears as
 * either source or target.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphShow({ nodeId: 'auth' }, '/project');
 * ```
 */
export async function memoryGraphShow(
  params: { nodeId: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.nodeId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'nodeId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const accessor = await getBrainAccessor(root);

    const node = await accessor.getPageNode(params.nodeId);
    if (!node) {
      return {
        success: false,
        error: { code: 'E_NOT_FOUND', message: `Node '${params.nodeId}' not found` },
      };
    }

    const edges = await accessor.getPageEdges(params.nodeId, 'both');
    return { success: true, data: { node, edges } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_SHOW',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Get neighbor nodes from the PageIndex graph.
 *
 * @param params - Parameters including the node ID and optional depth
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with neighboring nodes and connecting edges
 *
 * @remarks
 * Traverses the knowledge graph outward from a given node to find related
 * concepts within the specified depth.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphNeighbors({ nodeId: 'auth', depth: 2 }, '/project');
 * ```
 */
export async function memoryGraphNeighbors(
  params: { nodeId: string; edgeType?: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.nodeId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'nodeId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const accessor = await getBrainAccessor(root);

    const neighbors = await accessor.getNeighbors(
      params.nodeId,
      params.edgeType as
        | typeof import('../store/schema/memory-schema.js').BRAIN_EDGE_TYPES[number]
        | undefined,
    );
    return { success: true, data: { neighbors, total: neighbors.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_NEIGHBORS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// BRAIN Reasoning & Hybrid Search Operations (T5388-T5393)
// ============================================================================

/**
 * Causal trace through task dependency chains.
 *
 * @param params - Parameters including the entry or task ID to trace
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the causal chain explaining why something happened
 *
 * @remarks
 * Traces backward through task dependencies and brain entries to build
 * an explanation chain for a given decision or observation.
 *
 * @example
 * ```typescript
 * const result = await memoryReasonWhy({ id: 'D-abc123' }, '/project');
 * ```
 */
export async function memoryReasonWhy(
  params: { taskId: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.taskId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'taskId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const taskAccessor = await getTaskAccessor(root);
    const { reasonWhy } = await import('./brain-reasoning.js');
    const result = await reasonWhy(params.taskId, root, taskAccessor);
    return { success: true, data: result };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_REASON_WHY',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Find semantically similar entries.
 *
 * @param params - Parameters including the source entry ID or query text
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with entries ranked by semantic similarity
 *
 * @remarks
 * Uses embedding vectors or text similarity to find brain entries that are
 * semantically close to the given reference.
 *
 * @example
 * ```typescript
 * const result = await memoryReasonSimilar({ id: 'O-abc123', limit: 5 }, '/project');
 * ```
 */
export async function memoryReasonSimilar(
  params: { entryId: string; limit?: number },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.entryId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'entryId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const { reasonSimilarWithStatus } = await import('./brain-reasoning.js');
    const found = await reasonSimilarWithStatus(params.entryId, root, params.limit);
    return { success: true, data: { ...found, total: found.results.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_REASON_SIMILAR',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Hybrid search across FTS5, vector, and graph.
 *
 * @param params - Search parameters including query and optional mode/limit
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with merged and ranked results from all search backends
 *
 * @remarks
 * Combines full-text search (FTS5), vector similarity, and graph traversal
 * to produce comprehensive search results with merged relevance scoring.
 *
 * @example
 * ```typescript
 * const result = await memorySearchHybrid({ query: 'authentication flow' }, '/project');
 * ```
 */
export async function memorySearchHybrid(
  params: {
    query: string;
    limit?: number;
    /**
     * @deprecated Weight parameters are unused — hybrid search now uses
     * Reciprocal Rank Fusion (RRF) which is rank-based and does not require
     * per-source weights. This field is accepted but silently ignored.
     */
    ftsWeight?: number;
    /**
     * @deprecated Weight parameters are unused — hybrid search now uses
     * Reciprocal Rank Fusion (RRF) which is rank-based and does not require
     * per-source weights. This field is accepted but silently ignored.
     */
    vecWeight?: number;
    /**
     * @deprecated Weight parameters are unused — hybrid search now uses
     * Reciprocal Rank Fusion (RRF) which is rank-based and does not require
     * per-source weights. This field is accepted but silently ignored.
     */
    graphWeight?: number;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.query) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'query is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const { hybridSearchWithStatus } = await import('./brain-search.js');
    const found = await hybridSearchWithStatus(params.query, root, {
      limit: params.limit,
    });
    return { success: true, data: { ...found, total: found.results.length } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_HYBRID_SEARCH',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// Brain Graph Traversal Operations (T535)
// ============================================================================

/**
 * BFS traversal of the brain knowledge graph from a seed node.
 *
 * @param params - Traversal parameters: nodeId and optional maxDepth (default 3)
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with traversal nodes annotated with depth
 *
 * @remarks
 * Uses a recursive CTE against brain_page_nodes / brain_page_edges.
 * Follows edges bidirectionally. Returns the seed node at depth 0.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphTrace({ nodeId: 'decision:D-abc123', maxDepth: 2 }, '/project');
 * ```
 */
export async function memoryGraphTrace(
  params: { nodeId: string; maxDepth?: number },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.nodeId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'nodeId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const { traceBrainGraph } = await import('./graph-queries.js');
    const nodes = await traceBrainGraph(root, params.nodeId, params.maxDepth ?? 3);

    if (nodes.length === 0) {
      return {
        success: false,
        error: { code: 'E_NOT_FOUND', message: `Node '${params.nodeId}' not found in brain graph` },
      };
    }

    return { success: true, data: { nodes, total: nodes.length, seed: params.nodeId } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_TRACE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Return the immediate (1-hop) neighbours of a brain graph node.
 *
 * @param params - Parameters: nodeId, optional edgeType filter
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with neighbour nodes and edge metadata
 *
 * @remarks
 * Follows edges in both directions. Results include direction ('in'/'out'),
 * edge type, and weight.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphRelated({ nodeId: 'decision:D-abc123', edgeType: 'applies_to' }, '/project');
 * ```
 */
export async function memoryGraphRelated(
  params: { nodeId: string; edgeType?: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.nodeId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'nodeId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const { relatedBrainNodes } = await import('./graph-queries.js');
    const related = await relatedBrainNodes(root, params.nodeId, params.edgeType);
    return { success: true, data: { related, total: related.length, seed: params.nodeId } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_RELATED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Return a 360-degree context view of a single brain graph node.
 *
 * @param params - Parameters: nodeId
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with the node, all edges, and neighbouring nodes
 *
 * @remarks
 * Includes the node itself, in-edges, out-edges, and all immediately
 * reachable neighbour nodes with their edge relationships.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphContext({ nodeId: 'decision:D-abc123' }, '/project');
 * ```
 */
export async function memoryGraphContext(
  params: { nodeId: string },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!params.nodeId) {
    return { success: false, error: { code: 'E_INVALID_INPUT', message: 'nodeId is required' } };
  }

  try {
    const root = resolveRoot(projectRoot);
    const { contextBrainNode } = await import('./graph-queries.js');
    const context = await contextBrainNode(root, params.nodeId);

    if (!context) {
      return {
        success: false,
        error: { code: 'E_NOT_FOUND', message: `Node '${params.nodeId}' not found in brain graph` },
      };
    }

    return { success: true, data: context };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_CONTEXT',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Return aggregate statistics for the brain knowledge graph.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult with node counts by type, edge counts by type, and totals
 *
 * @example
 * ```typescript
 * const result = await memoryGraphStatsFull('/project');
 * ```
 */
export async function memoryGraphStatsFull(projectRoot?: string): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const { graphStats } = await import('./graph-queries.js');
    const stats = await graphStats(root);
    return { success: true, data: stats };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_STATS',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Remove a node or edge from the PageIndex graph.
 *
 * @param params - Parameters specifying the node or edge to remove
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @returns EngineResult confirming the removal
 *
 * @remarks
 * Removes a node (and its connected edges) or a specific edge from the
 * brain.db knowledge graph.
 *
 * @example
 * ```typescript
 * const result = await memoryGraphRemove({ type: 'node', nodeId: 'stale-concept' }, '/project');
 * ```
 */
export async function memoryGraphRemove(
  params: {
    nodeId?: string;
    fromId?: string;
    toId?: string;
    edgeType?: string;
  },
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const root = resolveRoot(projectRoot);
    const accessor = await getBrainAccessor(root);

    // Edge removal: fromId + toId + edgeType
    if (params.fromId && params.toId && params.edgeType) {
      await accessor.removePageEdge(
        params.fromId,
        params.toId,
        params.edgeType as typeof import('../store/schema/memory-schema.js').BRAIN_EDGE_TYPES[number],
      );
      return {
        success: true,
        data: {
          removed: 'edge',
          fromId: params.fromId,
          toId: params.toId,
          edgeType: params.edgeType,
        },
      };
    }

    // Node removal: nodeId (cascades edges)
    if (params.nodeId) {
      await accessor.removePageNode(params.nodeId);
      return { success: true, data: { removed: 'node', nodeId: params.nodeId } };
    }

    return {
      success: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'Provide nodeId to remove a node or (fromId + toId + edgeType) to remove an edge',
      },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_GRAPH_REMOVE',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ============================================================================
// Quality Feedback Report (T555)
// ============================================================================

/**
 * Return the BRAIN memory quality dashboard report.
 *
 * Aggregates retrieval log, usage log, and all four typed tables to produce
 * a MemoryQualityReport with tier distribution, top/never-retrieved entries,
 * quality score distribution, and noise ratio.
 *
 * @param projectRoot - Optional project root path; defaults to resolved root
 * @param scope - The project store (default) or the owner store for this project.
 * @returns EngineResult containing the selected quality metrics.
 *
 * @example
 * ```typescript
 * const result = await memoryQualityReport('/project');
 * if (result.success) console.log(result.data.noiseRatio);
 * ```
 */
export async function memoryQualityReport(
  projectRoot?: string,
  scope?: string,
): Promise<EngineResult> {
  const scopeError = invalidScope(scope);
  if (scopeError) return scopeError;
  try {
    const root = resolveRoot(projectRoot);
    const { getMemoryQualityReport, getGlobalMemoryUsage } = await import('./quality-feedback.js');
    const report =
      scope === 'global' ? await getGlobalMemoryUsage(root) : await getMemoryQualityReport(root);
    return { success: true, data: report };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'E_QUALITY_REPORT',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
