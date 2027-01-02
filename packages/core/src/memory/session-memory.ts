/**
 * Session Memory Auto-Capture
 *
 * When a session ends, automatically persists decisions, patterns,
 * and learnings to brain.db as observations with source_type='session-debrief'.
 *
 * Also provides getSessionMemoryContext() for enriching session start/resume
 * with relevant brain memory.
 *
 * @epic T5149
 */

import type { BrainObservationType } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { MeaningSearchStatus } from '@cleocode/contracts/memory/search.js';
import { swallowed } from '../logger.js';
import type { DebriefData, DebriefDecision } from '../sessions/handoff.js';
import type { BrainCompactHit, SearchBrainCompactResult } from './brain-retrieval.js';

// ============================================================================
// Types
// ============================================================================

/**
 * What the extraction gate and the store did with a session's memory items.
 * Every item is counted once, or named in `errors`.
 */
export interface SessionMemoryResult {
  /** Items stored as a new observation. */
  observationsCreated: number;
  /** Items the gate merged into an entry that already existed. */
  observationsMerged: number;
  /** Items the gate deferred; nothing was stored. */
  observationsPending: number;
  /** Items the gate declined (known noise); nothing was stored. */
  observationsRejected: number;
  /** Number of new links created */
  linksCreated: number;
  /** IDs of created observations */
  observationIds: string[];
  /** IDs of the existing entries that items were merged into. */
  mergedIds: string[];
  /**
   * Items and links that failed, and items not tried because the store was busy
   * or could not be opened, one line each (best-effort -- they never fail the operation)
   */
  errors: string[];
  /** Set when the store was busy or could not be opened, so the rest was not tried. */
  storeOut?: true;
}

/** A memory item to be persisted to brain.db. */
export interface MemoryItem {
  text: string;
  title: string;
  type: BrainObservationType;
  sourceSessionId: string;
  sourceType: 'session-debrief' | 'agent';
  /** Optional task ID to link this observation to */
  linkTaskId?: string;
}

/** Memory context returned for session start/resume enrichment. */
export interface SessionMemoryContext {
  /** Recent decisions relevant to this scope */
  recentDecisions: BrainCompactHit[];
  /** Patterns relevant to this scope */
  relevantPatterns: BrainCompactHit[];
  /** Recent observations from prior sessions */
  recentObservations: BrainCompactHit[];
  /** Recent learnings relevant to this scope */
  recentLearnings: BrainCompactHit[];
  /** Total token estimate for this context */
  tokensEstimated: number;
  /**
   * What became of the stored vectors: `exact-only` in a process without an embedding
   * provider; absent when the context could not be read (T16150).
   */
  meaningSearch?: MeaningSearchStatus;
}

// ============================================================================
// extractMemoryItems (pure function)
// ============================================================================

/**
 * Extract memory-worthy items from debrief data.
 * Pure function -- no side effects.
 *
 * Items extracted:
 * - Decisions (from debrief.decisions[]) -> observations with type='decision'
 * - Tasks completed summary -> observation with type='change'
 *
 * The session note is deliberately not extracted (T14619). The end keeps it in
 * the debrief and the handoff, where the next session's briefing reads it; the
 * note of an end killed before it committed reaches the handoff when the orphan
 * is closed (T16277). As an observation it would only repeat the handoff among
 * the recent observations of that same briefing; the gate refuses
 * "Session note:" titles for that reason, and `brain-purge` deletes them.
 */
export function extractMemoryItems(
  sessionId: string,
  debrief: DebriefData | null | undefined,
): MemoryItem[] {
  if (!debrief) return [];

  const items: MemoryItem[] = [];

  // 1. Decisions
  if (Array.isArray(debrief.decisions)) {
    for (const d of debrief.decisions) {
      const decision = d as DebriefDecision;
      if (!decision.decision) continue;

      const text = `Decision: ${decision.decision}\nRationale: ${decision.rationale ?? 'N/A'}`;
      items.push({
        text,
        title: decision.decision.slice(0, 120),
        type: 'decision',
        sourceSessionId: sessionId,
        sourceType: 'session-debrief',
        linkTaskId: decision.taskId || undefined,
      });
    }
  }

  // 2. Session summary (when tasks were completed)
  const tasksCompleted = debrief.handoff?.tasksCompleted;
  if (Array.isArray(tasksCompleted) && tasksCompleted.length > 0) {
    const taskList = tasksCompleted.join(', ');
    const nextSuggested = debrief.handoff?.nextSuggested;
    const nextPart =
      Array.isArray(nextSuggested) && nextSuggested.length > 0
        ? ` Next suggested: ${nextSuggested.join(', ')}`
        : '';
    const text = `Session ${sessionId} completed ${tasksCompleted.length} tasks: ${taskList}.${nextPart}`;
    items.push({
      text,
      title: `Session ${sessionId} summary: ${tasksCompleted.length} tasks completed`.slice(0, 120),
      type: 'change',
      sourceSessionId: sessionId,
      sourceType: 'session-debrief',
    });
  }

  return items;
}

// ============================================================================
// persistSessionMemory
// ============================================================================

function emptyResult(): SessionMemoryResult {
  return {
    observationsCreated: 0,
    observationsMerged: 0,
    observationsPending: 0,
    observationsRejected: 0,
    linksCreated: 0,
    observationIds: [],
    mergedIds: [],
    errors: [],
  };
}

/** The bounded cause of a failure; its module loads only here, never at startup (T13126). */
async function causeOf(err: unknown): Promise<string> {
  const { boundedErrorMessage } = await import('../lib/error-message.js');
  return boundedErrorMessage(err);
}

/** Primary SQLite result codes of a store that is out: BUSY, CORRUPT, CANTOPEN, NOTADB. */
const STORE_OUT_CODES: readonly number[] = [5, 11, 14, 26];

/**
 * Whether a failure means the store itself is out: busy (a SQLite lock, the
 * writer lease, a restore in progress), impossible to open, or corrupt. The
 * next item would fail the same way, after waiting up to 30 s for a lock.
 *
 * A code decides when there is one. The gate and the writer thread hand over
 * only a message, so text is the fallback, read without the `params:` a failed
 * query appends: those are the item's own words, not the store's.
 */
async function isStoreOut(err: unknown): Promise<boolean> {
  let current = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if ('code' in current && current.code === ExitCode.LOCK_TIMEOUT) return true;
    if ('errcode' in current && typeof current.errcode === 'number') {
      // Extended codes keep the primary one in the low byte.
      return STORE_OUT_CODES.includes(current.errcode & 0xff);
    }
    current = current.cause;
  }
  const { isSqliteBusy } = await import('../store/with-retry.js');
  const { isStoreCorruption } = await import('../store/restore-marker.js');
  const text = new Error(await causeOf(err));
  return (
    isSqliteBusy(text) ||
    isStoreCorruption(text) ||
    /E_LEASE_UNAVAILABLE|SQLITE_CANTOPEN|unable to open database/i.test(text.message)
  );
}

/** Name each item left behind by a store that is out ({@link isStoreOut}). */
function reportNotTried(items: MemoryItem[], result: SessionMemoryResult): void {
  result.storeOut = true;
  for (const item of items) {
    result.errors.push(`Not tried, the store is busy or cannot be opened: ${item.title}`);
  }
}

/**
 * Offer one item to the brain and count what became of it. Never throws.
 *
 * @returns The entry that now holds the item, or null when none does: the id
 *   `observeBrain` answers for a deferred or rejected item is a placeholder.
 *   `'store-out'` when no further item should be tried.
 */
async function recordItem(
  observeBrain: typeof import('./brain-retrieval.js').observeBrain,
  projectRoot: string,
  item: MemoryItem,
  result: SessionMemoryResult,
): Promise<{ id: string; merged: boolean } | 'store-out' | null> {
  try {
    const observed = await observeBrain(projectRoot, {
      text: item.text,
      title: item.title,
      type: item.type,
      sourceSessionId: item.sourceSessionId,
      sourceType: item.sourceType,
    });
    if (observed.stored !== false) {
      result.observationsCreated++;
      result.observationIds.push(observed.id);
      return { id: observed.id, merged: false };
    }
    if (observed.gateAction === 'merged') {
      result.observationsMerged++;
      result.mergedIds.push(observed.id);
      return { id: observed.id, merged: true };
    }
    if (observed.gateAction === 'pending') {
      result.observationsPending++;
    } else if (observed.gateReason?.startsWith('gate-error:')) {
      // The gate could not read the store: a failure, not a verdict on the item.
      result.errors.push(`Failed to create observation: ${await causeOf(observed.gateReason)}`);
      if (await isStoreOut(new Error(observed.gateReason))) return 'store-out';
    } else {
      result.observationsRejected++;
    }
  } catch (err) {
    result.errors.push(`Failed to create observation: ${await causeOf(err)}`);
    if (await isStoreOut(err)) return 'store-out';
  }
  return null;
}

/**
 * Main entry point -- called from session.end handler.
 * Extracts memory-worthy content from debrief data and persists to brain.db.
 *
 * ALL errors are caught and accumulated in result.errors -- never throws.
 *
 * @param projectRoot - Project root directory
 * @param sessionId - The session that just ended
 * @param debrief - Rich debrief data from sessionComputeDebrief()
 * @param storeOut - An earlier step just found the store out: try nothing, report every item
 * @returns What was stored, merged, deferred, rejected and linked, and what failed
 */
export async function persistSessionMemory(
  projectRoot: string,
  sessionId: string,
  debrief: DebriefData | null | undefined,
  storeOut = false,
): Promise<SessionMemoryResult> {
  const result = emptyResult();

  if (!debrief) return result;

  const items = extractMemoryItems(sessionId, debrief);
  if (items.length === 0) return result;
  if (storeOut) {
    reportNotTried(items, result);
    return result;
  }

  // Dynamic imports to avoid circular dependencies and loading brain.db
  // unless actually needed
  let observeBrain: typeof import('./brain-retrieval.js').observeBrain;
  let linkMemoryToTask: typeof import('./brain-links.js').linkMemoryToTask;
  let getMemoryLinks: typeof import('./brain-links.js').getMemoryLinks;
  let linkPrevalidatedMemoryToTask: typeof import('./brain-links.js').linkPrevalidatedMemoryToTask;
  let tasksDb: Awaited<ReturnType<typeof import('../store/sqlite.js').getDb>> | undefined;

  try {
    const retrieval = await import('./brain-retrieval.js');
    observeBrain = retrieval.observeBrain;
    const links = await import('./brain-links.js');
    linkMemoryToTask = links.linkMemoryToTask;
    getMemoryLinks = links.getMemoryLinks;
    linkPrevalidatedMemoryToTask = links.linkPrevalidatedMemoryToTask;
  } catch (err) {
    result.errors.push(`Failed to load brain modules: ${await causeOf(err)}`);
    return result;
  }

  try {
    const store = await import('../store/sqlite.js');
    tasksDb = await store.getDb(projectRoot);
  } catch {
    // Link-level validation will attempt a fresh task handle when this open fails.
  }

  const prevalidatedTaskIds = new Set<string>();
  if (tasksDb) {
    const taskIds = new Set(items.flatMap((item) => (item.linkTaskId ? [item.linkTaskId] : [])));
    const { taskExistsInTasksDb, taskExistsInTasksDbFresh } = await import(
      '../store/cross-db-cleanup.js'
    );
    for (const taskId of taskIds) {
      let taskExists = false;
      try {
        taskExists = await taskExistsInTasksDb(taskId, tasksDb);
      } catch {
        // The fresh probe below handles a closed shared handle.
      }
      if (!taskExists) {
        taskExists = await taskExistsInTasksDbFresh(taskId, tasksDb, projectRoot).catch(
          () => false,
        );
      }
      if (taskExists) prevalidatedTaskIds.add(taskId);
    }
  }

  for (const [index, item] of items.entries()) {
    const entry = await recordItem(observeBrain, projectRoot, item, result);
    if (entry === 'store-out') {
      reportNotTried(items.slice(index + 1), result);
      break;
    }
    const taskId = item.linkTaskId;
    if (!entry || !taskId) continue;

    try {
      // An entry that already existed can already carry this link.
      if (
        entry.merged &&
        (await getMemoryLinks(projectRoot, 'observation', entry.id)).some(
          (link) => link.taskId === taskId && link.linkType === 'produced_by',
        )
      ) {
        continue;
      }
      if (prevalidatedTaskIds.has(taskId)) {
        await linkPrevalidatedMemoryToTask(
          projectRoot,
          'observation',
          entry.id,
          taskId,
          'produced_by',
        );
      } else {
        await linkMemoryToTask(
          projectRoot,
          'observation',
          entry.id,
          taskId,
          'produced_by',
          tasksDb,
        );
      }
      result.linksCreated++;
    } catch (err) {
      result.errors.push(
        `Failed to link observation ${entry.id} to task ${taskId}: ${await causeOf(err)}`,
      );
      if (await isStoreOut(err)) {
        reportNotTried(items.slice(index + 1), result);
        break;
      }
    }
  }

  return result;
}

// ============================================================================
// buildSummarizationPrompt (T140)
// ============================================================================

/**
 * Build a summarization prompt from debrief data.
 *
 * Returns a formatted prompt string that guides an LLM to produce a structured
 * session summary (key learnings, decisions, patterns, next actions). The result
 * can be passed to an LLM or stored directly as a `memoryPrompt` in the session
 * end result.
 *
 * Returns null when debrief contains no meaningful content to summarize.
 *
 * @param sessionId - The session ID to summarize.
 * @param debrief - Rich debrief data from sessionComputeDebrief().
 * @task T140 @epic T134
 */
export function buildSummarizationPrompt(
  sessionId: string,
  debrief: DebriefData | null | undefined,
): string | null {
  if (!debrief) return null;

  const tasksCompleted = debrief.handoff?.tasksCompleted ?? [];
  const decisions = (debrief.decisions ?? []) as DebriefDecision[];
  const note = debrief.handoff?.note ?? '';
  const nextSuggested = debrief.handoff?.nextSuggested ?? [];

  if (tasksCompleted.length === 0 && decisions.length === 0 && !note) {
    return null;
  }

  const parts: string[] = [
    `Summarize session ${sessionId} for brain memory storage.`,
    '',
    `Tasks completed: ${tasksCompleted.join(', ') || 'none'}`,
  ];

  if (decisions.length > 0) {
    parts.push('');
    parts.push('Decisions made:');
    for (const d of decisions) {
      parts.push(`- ${d.decision ?? 'unknown'} (rationale: ${d.rationale ?? 'N/A'})`);
    }
  }

  if (note) {
    parts.push('');
    parts.push(`Session note: ${note}`);
  }

  if (nextSuggested.length > 0) {
    parts.push('');
    parts.push(`Suggested next: ${nextSuggested.join(', ')}`);
  }

  parts.push('');
  parts.push(
    'Produce a JSON object with keys: keyLearnings (string[]), decisions (string[]), patterns (string[]), nextActions (string[]).',
  );

  return parts.join('\n');
}

/**
 * Ingest a structured session summary directly into brain.db.
 *
 * Stores each field as a typed brain observation. Best-effort — never throws,
 * and one item that fails does not stop the ones after it, unless the store is
 * busy or cannot be opened: then the rest are reported as not tried.
 *
 * @param projectRoot - Absolute path to project root.
 * @param sessionId - The session ID the summary belongs to.
 * @param summary - Structured summary with key learnings, decisions, patterns, next actions.
 * @returns What was stored, merged, deferred and rejected, and what failed
 * @task T140 @epic T134
 */
export async function ingestStructuredSummary(
  projectRoot: string,
  sessionId: string,
  summary: import('@cleocode/contracts').SessionSummaryInput,
): Promise<SessionMemoryResult> {
  const result = emptyResult();
  const items: MemoryItem[] = [];
  try {
    const groups: [texts: string[], type: BrainObservationType][] = [
      [summary.keyLearnings, 'discovery'],
      [summary.decisions, 'decision'],
      [summary.patterns, 'discovery'],
    ];
    for (const [texts, type] of groups) {
      for (const text of texts) {
        if (!text.trim()) continue;
        items.push({
          text,
          title: text.slice(0, 120),
          type,
          sourceSessionId: sessionId,
          sourceType: 'agent',
        });
      }
    }
  } catch (err) {
    // A malformed summary: what was read before the fault is still stored.
    result.errors.push(`Failed to read the session summary: ${await causeOf(err)}`);
  }
  try {
    const { observeBrain } = await import('./brain-retrieval.js');
    for (const [index, item] of items.entries()) {
      if ((await recordItem(observeBrain, projectRoot, item, result)) === 'store-out') {
        reportNotTried(items.slice(index + 1), result);
        break;
      }
    }
  } catch (err) {
    result.errors.push(`Failed to load brain modules: ${await causeOf(err)}`);
  }
  return result;
}

// ============================================================================
// getSessionMemoryContext
// ============================================================================

/**
 * Retrieve session memory for a given scope.
 * Used by briefing/handoff to enrich response with brain context.
 *
 * @param projectRoot - Project root directory
 * @param scope - Session scope for filtering (epic:T### or global)
 * @param options - Retrieval options
 * @returns Relevant brain memory entries
 */
export async function getSessionMemoryContext(
  projectRoot: string,
  scope?: { type: string; epicId?: string; rootTaskId?: string },
  options?: { limit?: number; includeDecisions?: boolean; includePatterns?: boolean },
): Promise<SessionMemoryContext> {
  const emptyContext: SessionMemoryContext = {
    recentDecisions: [],
    relevantPatterns: [],
    recentObservations: [],
    recentLearnings: [],
    tokensEstimated: 0,
  };

  let searchBrainCompact: typeof import('./brain-retrieval.js').searchBrainCompact;
  try {
    const retrieval = await import('./brain-retrieval.js');
    searchBrainCompact = retrieval.searchBrainCompact;
  } catch {
    return emptyContext;
  }

  const limit = options?.limit ?? 5;
  const scopeQuery = scope?.rootTaskId ?? scope?.epicId ?? '';

  try {
    // Run parallel searches across brain tables
    const [decisionsResult, patternsResult, observationsResult, learningsResult] =
      await Promise.all([
        // Decisions: scope-filtered if we have a task ID, otherwise recent
        scopeQuery
          ? searchBrainCompact(
              projectRoot,
              {
                query: scopeQuery,
                limit,
                tables: ['decisions'],
              },
              'immediate',
              'omit',
            )
          : Promise.resolve({
              results: [],
              total: 0,
              tokensEstimated: 0,
            } as SearchBrainCompactResult),

        // Patterns: hybrid mode with 30d window to suppress stale patterns
        // T1900: mode=hybrid,since=30d prevents year-old patterns from dominating
        searchBrainCompact(projectRoot, {
          query: scopeQuery || 'pattern',
          limit: Math.min(limit, 3),
          tables: ['patterns'],
          mode: 'hybrid',
          since: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        }),

        // Observations: recency mode — ORDER BY created_at DESC, no BM25
        // T1900: BM25 against 'session' caused 11-day-old rows to rank above fresh ones
        searchBrainCompact(projectRoot, {
          query: scopeQuery || 'session',
          limit,
          tables: ['observations'],
          mode: 'recency',
        }),

        // Learnings: recency mode — freshest learnings first
        // T1900: same staleness fix applied to learnings
        searchBrainCompact(projectRoot, {
          query: scopeQuery || 'learning',
          limit: Math.min(limit, 5),
          tables: ['learnings'],
          mode: 'recency',
        }),
      ]);

    const tokensEstimated =
      decisionsResult.tokensEstimated +
      patternsResult.tokensEstimated +
      observationsResult.tokensEstimated +
      learningsResult.tokensEstimated;

    // T15050: newest first. The scoped search puts a decision resolved from
    // superseded wording ahead of direct hits whatever its age. Every hit here
    // is a record of this project's brain; peer `global` is that brain's
    // default peer, not another project, so recency is the remaining order.
    const recentDecisions = [...decisionsResult.results].sort((a, b) =>
      a.date < b.date ? 1 : a.date > b.date ? -1 : 0,
    );

    return {
      recentDecisions,
      relevantPatterns: patternsResult.results,
      recentObservations: observationsResult.results,
      recentLearnings: learningsResult.results,
      tokensEstimated,
      // The decision search has the same options, so its answer is the same.
      ...(patternsResult.meaningSearch ? { meaningSearch: patternsResult.meaningSearch } : {}),
    };
  } catch (err) {
    swallowed('session-memory.getSessionMemoryContext', err);
    return emptyContext;
  }
}
