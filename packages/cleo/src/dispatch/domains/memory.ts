/**
 * Memory Domain Handler (Dispatch Layer) — Brain.db Cognitive Memory
 *
 * Handles brain.db-backed cognitive memory operations: observations, decisions,
 * patterns, learnings, and the 3-layer retrieval protocol (find/timeline/fetch).
 *
 * Manifest/pipeline operations have been moved to the pipeline domain.
 * Context injection has been moved to sessions/context-inject.ts.
 *
 * @task T5241
 * @epic T5149
 */

import type { DocAttachmentObservationPayload, ObserveBrainResult } from '@cleocode/contracts';
import type { MemoryScope } from '@cleocode/contracts/memory/search.js';
import { memoryFetchIdsSchema } from '@cleocode/contracts/operations/memory.js';
import {
  OAUTH_STATUS_PROVIDERS,
  resolveCredentials,
  resolveProviderStatus,
} from '@cleocode/core/llm/credentials';
import { getLogger } from '@cleocode/core/logger';
import {
  approveBackfillRun,
  listBackfillRuns,
  rollbackBackfillRun,
  stagedBackfillRun,
} from '@cleocode/core/memory/brain-backfill.js';
import { precompactFlush } from '@cleocode/core/memory/precompact-flush.js';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { createAttachmentStore } from '@cleocode/core/store/attachment-store';
import { getBrainNativeDb } from '@cleocode/core/store/memory-sqlite';
import { typedAll } from '@cleocode/core/store/typed-query';
import type { DispatchResponse, DomainHandler } from '../types.js';
import {
  errorResult,
  handleErrorResult,
  paramBool,
  paramNumber,
  paramString,
  paramStringArray,
  paramStringRequired,
  unsupportedOp,
  wrapResult,
} from './_base.js';
import { lazyOperation } from './lazy.js';

// CORE operations load on first call (T13126): a command loads its own
// modules, not every operation's in this domain.

const generateMemoryBridgeContent = lazyOperation(
  async () => (await import('@cleocode/core/memory/memory-bridge')).generateMemoryBridgeContent,
);
const getBrainDb = lazyOperation(
  async () => (await import('@cleocode/core/store/memory-sqlite')).getBrainDb,
);
const listLessons = lazyOperation(
  async () => (await import('@cleocode/core/memory/lessons')).listLessons,
);
const memoryDecisionFind = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryDecisionFind,
);
const memoryDecisionGet = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryDecisionGet,
);
const memoryDecisionStore = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryDecisionStore,
);
const memoryFetch = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryFetch,
);
const memoryFind = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryFind,
);
const memoryGraphAdd = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphAdd,
);
const memoryGraphContext = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphContext,
);
const memoryGraphNeighbors = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphNeighbors,
);
const memoryGraphRelated = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphRelated,
);
const memoryGraphRemove = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphRemove,
);
const memoryGraphShow = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphShow,
);
const memoryGraphStatsFull = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphStatsFull,
);
const memoryGraphTrace = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryGraphTrace,
);
const memoryLearningFind = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryLearningFind,
);
const memoryLearningStore = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryLearningStore,
);
const memoryLessonReplace = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryLessonReplace,
);
const memoryLessonRetire = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryLessonRetire,
);
const memoryLink = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryLink,
);
const memoryObserve = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryObserve,
);
const memoryPatternFind = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryPatternFind,
);
const memoryPatternStore = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryPatternStore,
);
const memoryQualityReport = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryQualityReport,
);
const memoryReasonSimilar = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryReasonSimilar,
);
const memoryReasonWhy = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryReasonWhy,
);
const memorySearchHybrid = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memorySearchHybrid,
);
const memoryTimeline = lazyOperation(
  async () => (await import('@cleocode/core/memory/engine-compat')).memoryTimeline,
);

/**
 * What is wrong with the origins a store call names, or `undefined`. Dropping
 * a malformed one would store the entry without its link (T16179).
 *
 * @param listKey - The list that carries linked task ids for this operation.
 */
function originParamProblem(
  params: Record<string, unknown> | undefined,
  listKey: 'examples' | 'applicableTypes',
): string | undefined {
  const doc = params?.['linkedDoc'];
  if (doc !== undefined && typeof doc !== 'string') return 'linkedDoc must be a string';
  const list = params?.[listKey];
  const isStrings = Array.isArray(list) && list.every((item) => typeof item === 'string');
  return list === undefined || isStrings ? undefined : `${listKey} must be an array of strings`;
}

// ---------------------------------------------------------------------------
// Memory Handler Class
// ---------------------------------------------------------------------------
// MemoryHandler
// ---------------------------------------------------------------------------

export class MemoryHandler implements DomainHandler {
  // -----------------------------------------------------------------------
  // Query
  // -----------------------------------------------------------------------

  async query(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const projectRoot = getProjectRoot();
    const startTime = Date.now();

    try {
      switch (operation) {
        case 'find': {
          const query = paramStringRequired(params, 'query');
          if (!query)
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'query is required',
              startTime,
            );
          // T418: optional agent filter for per-agent mental model retrieval
          return wrapResult(
            await memoryFind(
              {
                query,
                limit: paramNumber(params, 'limit'),
                tables: paramStringArray(params, 'tables'),
                includeHistory: paramBool(params, 'includeHistory'),
                dateStart: paramString(params, 'dateStart'),
                dateEnd: paramString(params, 'dateEnd'),
                agent: paramString(params, 'agent'),
                lessons: paramBool(params, 'lessons'),
                includePartial: paramBool(params, 'includePartial'),
                allowIncomplete: paramBool(params, 'allowIncomplete'),
                compact: paramBool(params, 'compact'),
              },
              projectRoot,
            ),
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'timeline': {
          const anchor = paramStringRequired(params, 'anchor');
          if (!anchor)
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'anchor is required',
              startTime,
            );
          return wrapResult(
            await memoryTimeline(
              {
                anchor,
                depthBefore: paramNumber(params, 'depthBefore'),
                depthAfter: paramNumber(params, 'depthAfter'),
              },
              projectRoot,
            ),
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'fetch': {
          const ids = memoryFetchIdsSchema.safeParse(params?.['ids']);
          if (!ids.success)
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'ids must be a non-empty array of memory IDs, one per item',
              startTime,
            );
          return wrapResult(
            await memoryFetch({ ids: ids.data }, projectRoot),
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'decision.find': {
          const result = await memoryDecisionFind(
            {
              query: paramString(params, 'query'),
              taskId: paramString(params, 'taskId'),
              limit: paramNumber(params, 'limit'),
              // T1830: opt-in to AGT-* dispatch rows; excluded by default
              includeAgentDispatch: paramBool(params, 'includeAgentDispatch') ?? false,
              // T14930: decisions linked to an epic or a task under it
              epicId: paramString(params, 'epicId'),
            },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'decision.get': {
          const id = paramStringRequired(params, 'id');
          const scope = paramString(params, 'scope');
          if (!id || (scope !== undefined && scope !== 'project' && scope !== 'global')) {
            return errorResult(
              'query',
              'memory',
              operation,
              // @sync-invariant none:input-shape a missing id or unknown scope is refused; a read writes nothing
              'E_INVALID_INPUT',
              id ? `scope must be "project" or "global", got "${scope}"` : 'id is required',
              startTime,
            );
          }
          return wrapResult(
            await memoryDecisionGet({ id, scope }, projectRoot),
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'pattern.find': {
          const patternType = paramString(params, 'type') as
            | Parameters<typeof memoryPatternFind>[0]['type']
            | undefined;
          const patternImpact = paramString(params, 'impact') as
            | Parameters<typeof memoryPatternFind>[0]['impact']
            | undefined;
          const result = await memoryPatternFind(
            {
              type: patternType,
              impact: patternImpact,
              query: paramString(params, 'query'),
              minFrequency: paramNumber(params, 'minFrequency'),
              limit: paramNumber(params, 'limit'),
            },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'learning.find': {
          const result = await memoryLearningFind(
            {
              query: paramString(params, 'query'),
              minConfidence: paramNumber(params, 'minConfidence'),
              actionableOnly: paramBool(params, 'actionableOnly'),
              applicableType: paramString(params, 'applicableType'),
              limit: paramNumber(params, 'limit'),
            },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.show': {
          const nodeId = paramStringRequired(params, 'nodeId');
          if (!nodeId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'nodeId is required',
              startTime,
            );
          }
          const result = await memoryGraphShow({ nodeId }, projectRoot);
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.neighbors': {
          const nodeId = paramStringRequired(params, 'nodeId');
          if (!nodeId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'nodeId is required',
              startTime,
            );
          }
          const result = await memoryGraphNeighbors(
            { nodeId, edgeType: paramString(params, 'edgeType') },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.trace': {
          const nodeId = paramStringRequired(params, 'nodeId');
          if (!nodeId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'nodeId is required',
              startTime,
            );
          }
          const result = await memoryGraphTrace(
            { nodeId, maxDepth: paramNumber(params, 'maxDepth') },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.related': {
          const nodeId = paramStringRequired(params, 'nodeId');
          if (!nodeId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'nodeId is required',
              startTime,
            );
          }
          const result = await memoryGraphRelated(
            { nodeId, edgeType: paramString(params, 'edgeType') },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.context': {
          const nodeId = paramStringRequired(params, 'nodeId');
          if (!nodeId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'nodeId is required',
              startTime,
            );
          }
          const result = await memoryGraphContext({ nodeId }, projectRoot);
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'graph.stats': {
          const result = await memoryGraphStatsFull(projectRoot);
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'reason.why': {
          const taskId = paramStringRequired(params, 'taskId');
          if (!taskId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          }
          const result = await memoryReasonWhy({ taskId }, projectRoot);
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'reason.similar': {
          const entryId = paramStringRequired(params, 'entryId');
          if (!entryId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'entryId is required',
              startTime,
            );
          }
          const result = await memoryReasonSimilar(
            { entryId, limit: paramNumber(params, 'limit') },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'search.hybrid': {
          const query = paramStringRequired(params, 'query');
          if (!query) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'query is required',
              startTime,
            );
          }
          const result = await memorySearchHybrid(
            {
              query,
              ftsWeight: paramNumber(params, 'ftsWeight'),
              vecWeight: paramNumber(params, 'vecWeight'),
              graphWeight: paramNumber(params, 'graphWeight'),
              limit: paramNumber(params, 'limit'),
            },
            projectRoot,
          );
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'quality': {
          const result = await memoryQualityReport(projectRoot, paramString(params, 'scope'));
          return wrapResult(result, 'query', 'memory', operation, startTime);
        }

        case 'code.links': {
          const { listCodeLinks } = await import('@cleocode/core/memory/graph-memory-bridge');
          const links = await listCodeLinks(projectRoot);
          return wrapResult(
            { success: true, data: links },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'code.memories-for-code': {
          const symbol = paramStringRequired(params, 'symbol');
          if (!symbol) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'symbol is required',
              startTime,
            );
          }
          const { queryMemoriesForCode } = await import(
            '@cleocode/core/memory/graph-memory-bridge'
          );
          const result = await queryMemoriesForCode(projectRoot, symbol);
          return wrapResult(
            { success: true, data: result },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        case 'code.for-memory': {
          const memoryId = paramStringRequired(params, 'memoryId');
          if (!memoryId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'memoryId is required',
              startTime,
            );
          }
          const { queryCodeForMemory } = await import('@cleocode/core/memory/graph-memory-bridge');
          const result = await queryCodeForMemory(projectRoot, memoryId);
          return wrapResult(
            { success: true, data: result },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        // T1262 — brain noise detector (read-only, E1-parallel per council verdict)
        case 'doctor': {
          const { scanBrainNoise } = await import('@cleocode/core/memory/brain-doctor.js');
          const result = await scanBrainNoise(projectRoot);
          const assertClean = paramBool(params, 'assert-clean');
          if (assertClean) {
            // T1147 W7: also check for pending brain_observations_staging rows (staged sweep not approved).
            // Legacy-DB compatibility: falls back to 'brain_v2_candidate' if the pre-T1402 name is still live.
            let pendingCandidates = 0;
            try {
              const { getBrainNativeDb: _getDoctorNativeDb } = await import(
                '@cleocode/core/store/memory-sqlite.js'
              );
              const doctorNativeDb = _getDoctorNativeDb();
              if (doctorNativeDb) {
                // Resolve staging-table name: prefer canonical, fall back to legacy.
                const stagingTableRow = doctorNativeDb
                  .prepare(
                    `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('brain_observations_staging', 'brain_v2_candidate') ORDER BY CASE name WHEN 'brain_observations_staging' THEN 0 ELSE 1 END LIMIT 1`,
                  )
                  .get() as { name: string } | undefined;
                if (stagingTableRow?.name) {
                  const countRow = doctorNativeDb
                    .prepare(
                      `SELECT COUNT(*) AS cnt FROM ${stagingTableRow.name} WHERE validation_status = 'pending'`,
                    )
                    .get() as { cnt: number };
                  pendingCandidates = countRow?.cnt ?? 0;
                }
              }
            } catch {
              /* non-fatal */
            }

            if (!result.isClean) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_BRAIN_NOISE_DETECTED',
                `Brain noise detected: ${result.findings.length} pattern(s) across ${result.totalScanned} entries. ` +
                  result.findings.map((f) => `${f.pattern}(${f.count})`).join(', ') +
                  '. Run `cleo memory doctor` for details. Fix noise before enabling Sentient v1 (M7 gate).',
                startTime,
              );
            }
            if (pendingCandidates > 0) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_SWEEP_PENDING',
                `Staged sweep has ${pendingCandidates} pending brain_observations_staging rows. ` +
                  'Run `cleo memory sweep --status` to review, then `cleo memory sweep --approve <runId>` to apply.',
                startTime,
              );
            }
          } else if (!result.isClean) {
            // Non-assert mode: still surface noise findings without failing.
          }
          return wrapResult(
            { success: true, data: { ...result, pendingCandidates: 0 } },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        // T1147 W7 — BRAIN noise sweep (shadow-write envelope, self-healing gate)
        case 'sweep': {
          const dryRun = params?.['dry-run'] === true || params?.dryRun === true;
          const approveRunId = paramString(params, 'approve');
          const statusQuery = params?.status === true;
          const rollbackRunId = paramString(params, 'rollback');

          if (statusQuery) {
            // List all noise-sweep-2440 runs in brain_backfill_runs
            const { getBrainDb: _getBrainDb2, getBrainNativeDb: _getNativeDb2 } = await import(
              '@cleocode/core/store/memory-sqlite.js'
            );
            const sweepDb = await _getBrainDb2(projectRoot);
            const nativeDb2 = _getNativeDb2();
            if (!nativeDb2) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db not available',
                startTime,
              );
            }
            const rows = nativeDb2
              .prepare(
                `SELECT id, status, rows_affected, created_at, approved_at, approved_by
                 FROM brain_backfill_runs
                 WHERE kind = 'noise-sweep-2440'
                 ORDER BY created_at DESC
                 LIMIT 20`,
              )
              .all() as Array<{
              id: string;
              status: string;
              rows_affected: number;
              created_at: string;
              approved_at: string | null;
              approved_by: string | null;
            }>;
            void sweepDb;
            return wrapResult(
              { success: true, data: { runs: rows } },
              'query',
              'memory',
              operation,
              startTime,
            );
          }

          if (approveRunId) {
            // Apply sweep
            const { executeSweep } = await import('@cleocode/core/memory/brain-sweep-executor.js');
            const result = await executeSweep({
              projectRoot,
              runId: approveRunId,
              approvedBy: 'cleo-cli',
            });
            if (!result.success) {
              return errorResult(
                'mutate',
                'memory',
                operation,
                'E_SWEEP_FAILED',
                result.errorMessage ?? 'Sweep failed',
                startTime,
              );
            }
            return wrapResult(
              { success: true, data: result },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          }

          if (rollbackRunId) {
            const { rollbackSweep } = await import('@cleocode/core/memory/brain-sweep-executor.js');
            const rolled = await rollbackSweep(projectRoot, rollbackRunId);
            if (!rolled) {
              return errorResult(
                'mutate',
                'memory',
                operation,
                'E_SWEEP_ROLLBACK_FAILED',
                `Run '${rollbackRunId}' not found or not in staged status`,
                startTime,
              );
            }
            return wrapResult(
              { success: true, data: { rolledBack: rollbackRunId } },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          }

          // Default: dry-run or full detect
          const { detectNoiseCandidates } = await import(
            '@cleocode/core/memory/brain-noise-detector.js'
          );
          const detectResult = await detectNoiseCandidates(projectRoot, { dryRun });
          return wrapResult(
            { success: true, data: detectResult },
            dryRun ? 'query' : 'mutate',
            'memory',
            operation,
            startTime,
          );
        }

        // T791 — LLM extraction backend status
        case 'llm-status': {
          const _anthropicCred = resolveCredentials('anthropic');
          const extractionEnabled = _anthropicCred.apiKey !== null;
          const resolvedSource: 'env' | 'config' | 'oauth' | 'none' = (() => {
            switch (_anthropicCred.source) {
              case 'env':
                return 'env';
              case 'claude-creds':
                return 'oauth';
              case 'global-config':
              case 'project-config':
                return 'config';
              default:
                return 'none';
            }
          })();

          // Build per-provider status by iterating OAUTH_STATUS_PROVIDERS via
          // resolveProviderStatus — no provider-specific branching here.
          const providers = OAUTH_STATUS_PROVIDERS.map(resolveProviderStatus);

          // Query brain.db for the most recent extraction event
          let lastExtractionRun: string | null = null;
          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (nativeDb) {
              const row = nativeDb
                .prepare(
                  `SELECT created_at FROM brain_observations
                   WHERE source_type IN ('observer', 'reflector', 'transcript')
                   ORDER BY created_at DESC LIMIT 1`,
                )
                .get() as { created_at: string } | undefined;
              if (row?.created_at) {
                lastExtractionRun = row.created_at.replace(' ', 'T');
                if (!lastExtractionRun.includes('Z')) lastExtractionRun += 'Z';
              }
            }
          } catch {
            // brain.db unavailable — non-fatal
          }

          return wrapResult(
            {
              success: true,
              data: {
                resolvedSource,
                extractionEnabled,
                lastExtractionRun,
                testCommand: 'cleo memory reflect --json',
                providers,
              },
            },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        // T792 — surface unverified-but-highly-cited entries as verification queue
        case 'pending-verify': {
          const minCitations = paramNumber(params, 'minCitations') ?? 5;
          const limitVal = paramNumber(params, 'limit') ?? 50;

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            interface PendingRow {
              id: string;
              title: string | null;
              source_confidence: string | null;
              citation_count: number;
              memory_tier: string | null;
              created_at: string;
            }

            const tables = [
              { name: 'brain_observations', labelCol: 'title' },
              { name: 'brain_decisions', labelCol: 'decision' },
              { name: 'brain_patterns', labelCol: 'pattern' },
              { name: 'brain_learnings', labelCol: 'insight' },
            ] as const;

            const allPending: Array<PendingRow & { table: string }> = [];

            for (const t of tables) {
              try {
                const rawRows = nativeDb
                  .prepare(
                    `SELECT id,
                            COALESCE(${t.labelCol}, id) AS title,
                            source_confidence,
                            citation_count,
                            memory_tier,
                            created_at
                     FROM ${t.name}
                     WHERE verified = 0
                       AND citation_count >= ?
                       AND invalid_at IS NULL
                     ORDER BY citation_count DESC
                     LIMIT ?`,
                  )
                  .all(minCitations, limitVal);
                const rows: PendingRow[] = rawRows.map((raw) => {
                  const r = raw as Record<string, unknown>;
                  return {
                    id: String(r['id'] ?? ''),
                    title: r['title'] != null ? String(r['title']) : null,
                    source_confidence:
                      r['source_confidence'] != null ? String(r['source_confidence']) : null,
                    citation_count: Number(r['citation_count'] ?? 0),
                    memory_tier: r['memory_tier'] != null ? String(r['memory_tier']) : null,
                    created_at: String(r['created_at'] ?? ''),
                  };
                });
                for (const row of rows) {
                  allPending.push({ ...row, table: t.name.replace('brain_', '') });
                }
              } catch {
                // Table may not have the column — skip
              }
            }

            // Sort globally by citation_count DESC and apply overall limit
            allPending.sort((a, b) => b.citation_count - a.citation_count);
            const items = allPending.slice(0, limitVal);

            return wrapResult(
              {
                success: true,
                data: {
                  count: items.length,
                  minCitations,
                  items,
                  hint: `Run 'cleo memory verify <id>' to promote an entry to verified=true`,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        // T1006 — summarized top-N observations as session briefing digest
        case 'digest': {
          const limitVal = paramNumber(params, 'limit') ?? 10;

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            interface DigestRow {
              id: string;
              title: string | null;
              text: string;
              citation_count: number;
              quality_score: number | null;
              memory_tier: string | null;
              created_at: string;
            }

            // T13946: auto rows (Doc attached, task stubs) are not digest material.
            const { autoRowExclusionClause } = await import('@cleocode/core/memory/eligibility');
            let rows: DigestRow[] = [];
            try {
              const rawRows = nativeDb
                .prepare(
                  `SELECT id,
                          title,
                          narrative AS text,
                          citation_count,
                          quality_score,
                          memory_tier,
                          created_at
                   FROM brain_observations
                   WHERE invalid_at IS NULL${autoRowExclusionClause('observations')}
                   ORDER BY citation_count DESC, quality_score DESC
                   LIMIT ?`,
                )
                .all(limitVal);
              rows = rawRows.map((raw) => {
                const r = raw as Record<string, unknown>;
                return {
                  id: String(r['id'] ?? ''),
                  title: r['title'] != null ? String(r['title']) : null,
                  text: String(r['text'] ?? ''),
                  citation_count: Number(r['citation_count'] ?? 0),
                  quality_score: r['quality_score'] != null ? Number(r['quality_score']) : null,
                  memory_tier: r['memory_tier'] != null ? String(r['memory_tier']) : null,
                  created_at: String(r['created_at'] ?? ''),
                };
              });
            } catch {
              // brain_observations may not exist yet — return empty digest
            }

            // Build a brief text summary from the top entries
            const summaryLines = rows.map((r, i) => {
              const label = r.title ?? r.id;
              const snippet = r.text.slice(0, 80).replace(/\n/g, ' ');
              return `${i + 1}. [${r.id}] ${label} — ${snippet}${r.text.length > 80 ? '…' : ''}`;
            });

            return wrapResult(
              {
                success: true,
                data: {
                  count: rows.length,
                  limit: limitVal,
                  summary: summaryLines.join('\n'),
                  observations: rows,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        // T1006 — tail recent observations with optional filters
        case 'recent': {
          const limitVal = paramNumber(params, 'limit') ?? 20;
          const sinceParam = paramString(params, 'since');
          const typeFilter = paramString(params, 'type');
          const sessionFilter = paramString(params, 'session');
          const tierFilter = paramString(params, 'tier');

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            // Parse `since` as an ISO duration (e.g. "24h", "7d", "30m") or ISO timestamp
            let sinceIso: string | undefined;
            if (sinceParam) {
              const durationMatch = /^(\d+)(m|h|d|w)$/i.exec(sinceParam);
              if (durationMatch) {
                const amount = Number(durationMatch[1]);
                const unit = durationMatch[2].toLowerCase();
                const ms =
                  unit === 'm'
                    ? amount * 60_000
                    : unit === 'h'
                      ? amount * 3_600_000
                      : unit === 'd'
                        ? amount * 86_400_000
                        : amount * 7 * 86_400_000;
                sinceIso = new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
              } else {
                // Assume it's an ISO timestamp or SQLite datetime string
                sinceIso = sinceParam;
              }
            }

            interface RecentRow {
              id: string;
              title: string | null;
              text: string;
              type: string | null;
              source_session_id: string | null;
              memory_tier: string | null;
              created_at: string;
            }

            const clauses: string[] = ['invalid_at IS NULL'];
            const bindArgs: (string | number)[] = [];

            if (sinceIso) {
              clauses.push('created_at >= ?');
              bindArgs.push(sinceIso);
            }
            if (typeFilter) {
              clauses.push('type = ?');
              bindArgs.push(typeFilter);
            }
            if (sessionFilter) {
              clauses.push('source_session_id = ?');
              bindArgs.push(sessionFilter);
            }
            if (tierFilter) {
              clauses.push('memory_tier = ?');
              bindArgs.push(tierFilter);
            }
            bindArgs.push(limitVal);

            const whereClause = clauses.join(' AND ');

            // T12817: no swallowing catch — a failing query is an error envelope,
            // never a silent empty list (the `text` column never existed).
            const rawRows = nativeDb
              .prepare(
                `SELECT id, title, narrative AS text, type, source_session_id, memory_tier, created_at
                 FROM brain_observations
                 WHERE ${whereClause}
                 ORDER BY created_at DESC
                 LIMIT ?`,
              )
              .all(...bindArgs);
            const rows: RecentRow[] = rawRows.map((raw) => {
              const r = raw as Record<string, unknown>;
              return {
                id: String(r['id'] ?? ''),
                title: r['title'] != null ? String(r['title']) : null,
                text: String(r['text'] ?? ''),
                type: r['type'] != null ? String(r['type']) : null,
                source_session_id:
                  r['source_session_id'] != null ? String(r['source_session_id']) : null,
                memory_tier: r['memory_tier'] != null ? String(r['memory_tier']) : null,
                created_at: String(r['created_at'] ?? ''),
              };
            });

            return wrapResult(
              {
                success: true,
                data: {
                  count: rows.length,
                  limit: limitVal,
                  since: sinceIso ?? null,
                  observations: rows,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        // T13949 — curated lessons index, newest first, superseded hidden
        case 'lessons': {
          const scopeParam = paramString(params, 'scope') ?? 'all';
          if (scopeParam !== 'project' && scopeParam !== 'global' && scopeParam !== 'all') {
            return errorResult(
              'query',
              'memory',
              operation,
              // @sync-invariant none:input-shape an unknown lessons scope is refused; a read writes nothing
              'E_INVALID_INPUT',
              `scope must be project, global or all (got '${scopeParam}')`,
              startTime,
            );
          }
          const limit = paramNumber(params, 'limit') ?? 50;
          if (!Number.isInteger(limit) || limit < 1) {
            return errorResult(
              'query',
              'memory',
              operation,
              // @sync-invariant none:input-shape an invalid lessons limit is refused; a read writes nothing
              'E_INVALID_INPUT',
              'limit must be a positive integer',
              startTime,
            );
          }
          try {
            const lessons = await listLessons(projectRoot, { scope: scopeParam, limit });
            return wrapResult(
              { success: true, data: { count: lessons.length, scope: scopeParam, lessons } },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (err) {
            return handleErrorResult('query', 'memory', operation, err, startTime);
          }
        }

        // T1006 — read diary-typed observations
        case 'diary': {
          const limitVal = paramNumber(params, 'limit') ?? 20;

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            interface DiaryRow {
              id: string;
              title: string | null;
              text: string;
              source_session_id: string | null;
              memory_tier: string | null;
              created_at: string;
            }

            // T12817: no swallowing catch — a failing query is an error envelope,
            // never a silent empty list (the `text` column never existed).
            const rawRows = nativeDb
              .prepare(
                `SELECT id, title, narrative AS text, source_session_id, memory_tier, created_at
                 FROM brain_observations
                 WHERE type = 'diary'
                   AND invalid_at IS NULL
                 ORDER BY created_at DESC
                 LIMIT ?`,
              )
              .all(limitVal);
            const rows: DiaryRow[] = rawRows.map((raw) => {
              const r = raw as Record<string, unknown>;
              return {
                id: String(r['id'] ?? ''),
                title: r['title'] != null ? String(r['title']) : null,
                text: String(r['text'] ?? ''),
                source_session_id:
                  r['source_session_id'] != null ? String(r['source_session_id']) : null,
                memory_tier: r['memory_tier'] != null ? String(r['memory_tier']) : null,
                created_at: String(r['created_at'] ?? ''),
              };
            });

            return wrapResult(
              {
                success: true,
                data: {
                  count: rows.length,
                  limit: limitVal,
                  type: 'diary',
                  entries: rows,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        // T1006 — long-poll stream of recent brain writes (SSE-style polling stub)
        // Returns the latest N observations created after an optional cursor.
        // Clients call this in a loop, advancing the cursor with the returned `nextCursor`.
        case 'watch': {
          const cursorParam = paramString(params, 'cursor');
          const limitVal = paramNumber(params, 'limit') ?? 10;

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            interface WatchRow {
              id: string;
              title: string | null;
              text: string;
              type: string | null;
              memory_tier: string | null;
              created_at: string;
            }

            const clauses: string[] = ['invalid_at IS NULL'];
            const bindArgs: (string | number)[] = [];

            if (cursorParam) {
              clauses.push('created_at > ?');
              bindArgs.push(cursorParam);
            }
            bindArgs.push(limitVal);

            // T12817: no swallowing catch — a failing query is an error envelope,
            // never a silent empty list (the `text` column never existed).
            const rawRows = nativeDb
              .prepare(
                `SELECT id, title, narrative AS text, type, memory_tier, created_at
                 FROM brain_observations
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY created_at ASC
                 LIMIT ?`,
              )
              .all(...bindArgs);
            const rows: WatchRow[] = rawRows.map((raw) => {
              const r = raw as Record<string, unknown>;
              return {
                id: String(r['id'] ?? ''),
                title: r['title'] != null ? String(r['title']) : null,
                text: String(r['text'] ?? ''),
                type: r['type'] != null ? String(r['type']) : null,
                memory_tier: r['memory_tier'] != null ? String(r['memory_tier']) : null,
                created_at: String(r['created_at'] ?? ''),
              };
            });

            const nextCursor =
              rows.length > 0 ? rows[rows.length - 1]!.created_at : (cursorParam ?? null);

            return wrapResult(
              {
                success: true,
                data: {
                  count: rows.length,
                  cursor: cursorParam ?? null,
                  nextCursor,
                  events: rows,
                  hint: 'Poll again with cursor=nextCursor to stream new writes',
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        // T1003 — list staged backfill runs (pending/approved/rolled-back)
        case 'backfill.list': {
          try {
            const status = paramString(params, 'status');
            const limit = paramNumber(params, 'limit');
            const runs = await listBackfillRuns(projectRoot, { status, limit });
            return wrapResult(
              {
                success: true,
                data: {
                  count: runs.length,
                  runs,
                  hint: `Use 'cleo memory backfill.approve <runId>' or 'cleo memory backfill.rollback <runId>'`,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (listErr) {
            return handleErrorResult('query', 'memory', operation, listErr, startTime);
          }
        }

        // T999 — stream brain.db memory-bridge content directly (cli mode default)
        case 'bridge': {
          const content = await generateMemoryBridgeContent(projectRoot);
          return wrapResult(
            { success: true, data: { content } },
            'query',
            'memory',
            operation,
            startTime,
          );
        }

        // T997 — read-only view over STDP weights + retrieval log + citation data
        case 'promote-explain': {
          const entryId = paramStringRequired(params, 'id');
          if (!entryId) {
            return errorResult(
              'query',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'id is required',
              startTime,
            );
          }

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            // 1. Locate entry in typed tables
            const typedTables = [
              { name: 'brain_observations', labelCol: 'title' },
              { name: 'brain_decisions', labelCol: 'decision' },
              { name: 'brain_patterns', labelCol: 'pattern' },
              { name: 'brain_learnings', labelCol: 'insight' },
            ] as const;

            interface TypedRow {
              id: string;
              citation_count: number;
              quality_score: number | null;
              memory_tier: string | null;
              tier_promoted_at: string | null;
              verified: number;
            }

            let foundTable = '';
            let typedRow: TypedRow | undefined;

            for (const t of typedTables) {
              try {
                const row = nativeDb
                  .prepare(
                    `SELECT id, citation_count, quality_score, memory_tier, tier_promoted_at, verified
                     FROM ${t.name}
                     WHERE id = ? AND invalid_at IS NULL
                     LIMIT 1`,
                  )
                  .get(entryId) as TypedRow | undefined;
                if (row) {
                  typedRow = row;
                  foundTable = t.name.replace('brain_', '');
                  break;
                }
              } catch {
                // Table may not have all columns yet — try next
              }
            }

            if (!typedRow) {
              return errorResult(
                'query',
                'memory',
                operation,
                'E_NOT_FOUND',
                `Entry '${entryId}' not found in any brain table (or is invalidated)`,
                startTime,
              );
            }

            // 2. Query prune_candidate (column may not exist on older DBs)
            let pruneCandidate = false;
            try {
              const pruneRow = nativeDb
                .prepare(`SELECT prune_candidate FROM brain_${foundTable} WHERE id = ? LIMIT 1`)
                .get(entryId) as { prune_candidate: number } | undefined;
              pruneCandidate = (pruneRow?.prune_candidate ?? 0) === 1;
            } catch {
              // prune_candidate column not yet present — degrade gracefully
            }

            // 3. Query brain_page_edges STDP weights for this entry's page-node
            interface EdgeRow {
              from_id: string;
              to_id: string;
              edge_type: string;
              weight: number;
              reinforcement_count: number;
              last_reinforced_at: string | null;
            }

            let stdpWeights: EdgeRow[] = [];
            try {
              // T1434: use centralized `typedAll<T>` helper (packages/core
              // store/typed-query.ts) so the `unknown` step required by
              // node:sqlite's untyped `.all()` return is captured in one
              // place rather than scattered across dispatch code.
              const stmt = nativeDb.prepare(
                `SELECT from_id, to_id, edge_type, weight,
                        COALESCE(reinforcement_count, 0) AS reinforcement_count,
                        last_reinforced_at
                 FROM brain_page_edges
                 WHERE (from_id = ? OR to_id = ?)
                   AND plasticity_class IN ('hebbian', 'stdp')
                 ORDER BY weight DESC
                 LIMIT 20`,
              );
              stdpWeights = typedAll<EdgeRow>(stmt, entryId, entryId);
            } catch {
              // plasticity_class column may not exist — fall back to unfiltered weight query
              try {
                const stmt = nativeDb.prepare(
                  `SELECT from_id, to_id, edge_type, weight,
                          COALESCE(reinforcement_count, 0) AS reinforcement_count,
                          last_reinforced_at
                   FROM brain_page_edges
                   WHERE from_id = ? OR to_id = ?
                   ORDER BY weight DESC
                   LIMIT 20`,
                );
                stdpWeights = typedAll<EdgeRow>(stmt, entryId, entryId);
              } catch {
                // brain_page_edges unavailable — degrade gracefully
              }
            }

            // 4. Query brain_retrieval_log for retrieval count and last access
            let retrievalCount = 0;
            let lastAccessedAt: string | null = null;
            try {
              interface RetrievalSummary {
                retrieval_count: number;
                last_accessed_at: string | null;
              }
              const logRow = nativeDb
                .prepare(
                  `SELECT COUNT(*) AS retrieval_count,
                          MAX(created_at) AS last_accessed_at
                   FROM brain_retrieval_log
                   WHERE entry_ids LIKE ?`,
                )
                .get(`%${entryId}%`) as RetrievalSummary | undefined;
              retrievalCount = logRow?.retrieval_count ?? 0;
              lastAccessedAt = logRow?.last_accessed_at ?? null;
              if (lastAccessedAt && !lastAccessedAt.includes('T')) {
                lastAccessedAt = lastAccessedAt.replace(' ', 'T');
                if (!lastAccessedAt.endsWith('Z')) lastAccessedAt += 'Z';
              }
            } catch {
              // retrieval log unavailable — degrade gracefully
            }

            // 5. Determine promotion tier and explanation
            const citationCount = typedRow.citation_count ?? 0;
            const qualityScore = typedRow.quality_score ?? null;
            const memoryTier = typedRow.memory_tier ?? null;
            const promotedAt = typedRow.tier_promoted_at ?? null;
            const verified = typedRow.verified === 1;

            const stdpWeightMax =
              stdpWeights.length > 0 ? Math.max(...stdpWeights.map((e) => e.weight)) : 0;

            let tier: 'promoted' | 'rejected' | 'pending';
            let explanation: string;

            if (pruneCandidate) {
              tier = 'rejected';
              explanation =
                `Entry flagged as prune candidate. ` +
                `quality_score=${qualityScore ?? 'null'}, citation_count=${citationCount}, ` +
                `retrieval_count=${retrievalCount}. ` +
                `Meets pruning criteria: low quality and/or zero citations over time.`;
            } else if (
              memoryTier === 'long' ||
              memoryTier === 'medium' ||
              verified ||
              promotedAt !== null
            ) {
              tier = 'promoted';
              explanation =
                `Entry promoted to memory tier '${memoryTier ?? 'promoted'}'. ` +
                `citation_count=${citationCount}, retrieval_count=${retrievalCount}, ` +
                `stdp_weight_max=${stdpWeightMax.toFixed(3)}, verified=${verified}. ` +
                (promotedAt ? `Tier promotion recorded at ${promotedAt}.` : 'Verified by owner.');
            } else {
              tier = 'pending';
              explanation =
                `Entry has not yet been promoted or flagged for pruning. ` +
                `memory_tier='${memoryTier ?? 'short'}', citation_count=${citationCount}, ` +
                `retrieval_count=${retrievalCount}, stdp_weight_max=${stdpWeightMax.toFixed(3)}. ` +
                `Increase retrieval frequency or citation count to qualify for promotion.`;
            }

            const scoreBreakdown = {
              stdpWeightMax,
              retrievalCount,
              lastAccessedAt,
              citationCount,
              qualityScore,
              pruneCandidate,
              verified,
            };

            const weights = stdpWeights.map((e) => ({
              fromId: e.from_id,
              toId: e.to_id,
              edgeType: e.edge_type,
              weight: e.weight,
              reinforcementCount: e.reinforcement_count,
              lastReinforcedAt: e.last_reinforced_at,
            }));

            return wrapResult(
              {
                success: true,
                data: {
                  id: entryId,
                  table: foundTable,
                  tier,
                  explanation,
                  promotedAt: promotedAt ?? null,
                  stdpWeights: weights,
                  scoreBreakdown,
                },
              },
              'query',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('query', 'memory', operation, dbErr, startTime);
          }
        }

        default:
          return unsupportedOp('query', 'memory', operation, startTime);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getLogger('domain:memory').error(
        { gateway: 'query', domain: 'memory', operation, err: error },
        message,
      );
      return handleErrorResult('query', 'memory', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Mutate
  // -----------------------------------------------------------------------

  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const projectRoot = getProjectRoot();
    const startTime = Date.now();

    try {
      switch (operation) {
        case 'usage.report': {
          const { reportMemoryUsage } = await import('@cleocode/core/memory/quality-feedback');
          if (
            !params ||
            typeof params.memoryId !== 'string' ||
            typeof params.taskId !== 'string' ||
            typeof params.used !== 'boolean' ||
            (params.scope !== undefined && params.scope !== 'project' && params.scope !== 'global')
          ) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape malformed reports are refused before calling the writer
              'E_INVALID_INPUT',
              'Expected memoryId, taskId, boolean used and optional project or global scope.',
              startTime,
            );
          }
          // Preserve all input keys so the strict API can reject invented
          // project IDs, outcomes and other attempts to change authority.
          const data = await reportMemoryUsage(projectRoot, {
            ...params,
            memoryId: params.memoryId,
            taskId: params.taskId,
            used: params.used,
            scope: params.scope,
          });
          return wrapResult({ success: true, data }, 'mutate', 'memory', operation, startTime);
        }
        case 'observe': {
          const text = paramStringRequired(params, 'text');
          if (!text) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'text is required',
              startTime,
            );
          }
          // T799: parse optional attachment refs (comma-separated sha256 list or JSON array)
          let attachmentRefs: string[] | undefined;
          const attachArr = paramStringArray(params, 'attach');
          const attachStr = paramString(params, 'attach');
          if (attachArr !== undefined) {
            attachmentRefs = attachArr.filter((r) => r.length > 0);
          } else if (attachStr?.trim()) {
            attachmentRefs = attachStr
              .split(',')
              .map((r) => r.trim())
              .filter(Boolean);
          }

          const result = await memoryObserve(
            {
              text,
              title: paramString(params, 'title'),
              type: paramString(params, 'type'),
              project: paramString(params, 'project'),
              sourceSessionId: paramString(params, 'sourceSessionId'),
              sourceType: paramString(params, 'sourceType'),
              // T417: optional agent provenance for mental model observations
              agent: paramString(params, 'agent'),
              // T799: optional attachment refs
              attachmentRefs,
              // T12494: interactive observe opts in to the System One type choice.
              askTypeDecision: true,
              scope: paramString(params, 'scope'),
            },
            projectRoot,
          );
          // T13949 (D11181): observe fails loudly when the extraction gate
          // stored nothing (a duplicate merged into an existing entry, or a
          // deferred or rejected write), naming the entry it merged into.
          const observed = result.success ? (result.data as ObserveBrainResult) : undefined;
          if (observed?.stored === false) {
            const action = observed.gateAction ?? 'declined';
            const into = observed.gateAction === 'merged' ? ` into ${observed.id}` : '';
            const why = observed.gateReason ? ` (${observed.gateReason})` : '';
            const refused = errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape the gate stored nothing; this only reports it
              'E_OBSERVE_NOT_STORED',
              `Nothing stored: the extraction gate ${action} the observation${into}${why}`,
              startTime,
            );
            // Scripts read the entry that already holds this content from details.id.
            return {
              ...refused,
              error: {
                // @sync-invariant none:input-shape the gate stored nothing; this only reports it
                code: 'E_OBSERVE_NOT_STORED',
                message: refused.error?.message ?? 'Nothing stored',
                details: {
                  id: observed.id,
                  ...(observed.gateAction ? { gateAction: observed.gateAction } : {}),
                  ...(observed.gateReason ? { gateReason: observed.gateReason } : {}),
                },
              },
            };
          }
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'decision.store': {
          const decision = paramStringRequired(params, 'decision');
          const rationale = paramStringRequired(params, 'rationale');
          if (!decision || !rationale) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'decision and rationale are required',
              startTime,
            );
          }
          const confirmationStateRaw = paramString(params, 'confirmationState');
          const decidedByRaw = paramString(params, 'decidedBy');
          const result = await memoryDecisionStore(
            {
              decision,
              rationale,
              alternatives: paramStringArray(params, 'alternatives'),
              taskId: paramString(params, 'taskId'),
              sessionId: paramString(params, 'sessionId'),
              adrPath: paramString(params, 'adrPath'),
              supersedes: paramString(params, 'supersedes'),
              supersededBy: paramString(params, 'supersededBy'),
              confirmationState:
                confirmationStateRaw === 'proposed' ||
                confirmationStateRaw === 'accepted' ||
                confirmationStateRaw === 'superseded'
                  ? confirmationStateRaw
                  : undefined,
              decidedBy:
                decidedByRaw === 'owner' || decidedByRaw === 'council' || decidedByRaw === 'agent'
                  ? decidedByRaw
                  : undefined,
              scope: paramString(params, 'scope'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        // T15658 — replace a lesson, or retire one that no longer applies
        case 'lesson.replace': {
          const id = paramStringRequired(params, 'id');
          const text = paramStringRequired(params, 'text');
          const title = paramStringRequired(params, 'title');
          if (!id || !text || !title) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape missing input is refused before any write
              'E_INVALID_INPUT',
              'id, text and title are required',
              startTime,
            );
          }
          const scope = paramString(params, 'scope') as MemoryScope | undefined;
          const result = await memoryLessonReplace({ id, text, title, scope }, projectRoot);
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'lesson.retire': {
          const id = paramStringRequired(params, 'id');
          // The audit middleware records the reason with the call's other params.
          if (!id || !paramStringRequired(params, 'reason')) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape missing input is refused before any write
              'E_INVALID_INPUT',
              'id and reason are required',
              startTime,
            );
          }
          const scope = paramString(params, 'scope') as MemoryScope | undefined;
          const result = await memoryLessonRetire({ id, scope }, projectRoot);
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'pattern.store': {
          const patternText = paramStringRequired(params, 'pattern');
          const context = paramStringRequired(params, 'context');
          if (!patternText || !context) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'pattern and context are required',
              startTime,
            );
          }
          const problem = originParamProblem(params, 'examples');
          if (problem) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape a malformed origin is refused before any write
              'E_INVALID_INPUT',
              problem,
              startTime,
            );
          }
          const storePatternType = paramString(params, 'type') as
            | Parameters<typeof memoryPatternStore>[0]['type']
            | undefined;
          const storePatternImpact = paramString(params, 'impact') as
            | Parameters<typeof memoryPatternStore>[0]['impact']
            | undefined;
          const result = await memoryPatternStore(
            {
              type: storePatternType || 'workflow',
              pattern: patternText,
              context,
              impact: storePatternImpact,
              antiPattern: paramString(params, 'antiPattern'),
              mitigation: paramString(params, 'mitigation'),
              examples: paramStringArray(params, 'examples'),
              successRate: paramNumber(params, 'successRate'),
              linkedDoc: paramString(params, 'linkedDoc'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'learning.store': {
          const insight = paramStringRequired(params, 'insight');
          const source = paramStringRequired(params, 'source');
          if (!insight || !source) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'insight and source are required',
              startTime,
            );
          }
          const problem = originParamProblem(params, 'applicableTypes');
          if (problem) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              // @sync-invariant none:input-shape a malformed origin is refused before any write
              'E_INVALID_INPUT',
              problem,
              startTime,
            );
          }
          const result = await memoryLearningStore(
            {
              insight,
              source,
              confidence: paramNumber(params, 'confidence') ?? 0.5,
              actionable: paramBool(params, 'actionable'),
              application: paramString(params, 'application'),
              applicableTypes: paramStringArray(params, 'applicableTypes'),
              linkedDoc: paramString(params, 'linkedDoc'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'link': {
          const taskId = paramStringRequired(params, 'taskId');
          const entryId = paramStringRequired(params, 'entryId');
          if (!taskId || !entryId) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'taskId and entryId are required',
              startTime,
            );
          }
          const result = await memoryLink({ taskId, entryId }, projectRoot);
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'graph.add': {
          const result = await memoryGraphAdd(
            {
              nodeId: paramString(params, 'nodeId'),
              nodeType: paramString(params, 'nodeType'),
              label: paramString(params, 'label'),
              metadataJson: paramString(params, 'metadataJson'),
              fromId: paramString(params, 'fromId'),
              toId: paramString(params, 'toId'),
              edgeType: paramString(params, 'edgeType'),
              weight: paramNumber(params, 'weight'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'graph.remove': {
          const result = await memoryGraphRemove(
            {
              nodeId: paramString(params, 'nodeId'),
              fromId: paramString(params, 'fromId'),
              toId: paramString(params, 'toId'),
              edgeType: paramString(params, 'edgeType'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        case 'code.link': {
          const memoryId = paramStringRequired(params, 'memoryId');
          const codeSymbol = paramStringRequired(params, 'codeSymbol');
          if (!memoryId || !codeSymbol) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'memoryId and codeSymbol are required',
              startTime,
            );
          }
          const { linkMemoryToCode } = await import('@cleocode/core/memory/graph-memory-bridge');
          const linked = await linkMemoryToCode(projectRoot, memoryId, codeSymbol);
          return wrapResult(
            { success: true, data: { linked } },
            'mutate',
            'memory',
            operation,
            startTime,
          );
        }

        case 'code.auto-link': {
          const { autoLinkMemories } = await import('@cleocode/core/memory/graph-memory-bridge');
          const result = await autoLinkMemories(projectRoot);
          return wrapResult(
            { success: true, data: result },
            'mutate',
            'memory',
            operation,
            startTime,
          );
        }

        // T792 — promote an agent observation to verified=true (owner/cleo-prime only)
        case 'verify': {
          const entryId = paramStringRequired(params, 'id');
          if (!entryId) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'id is required (the observation/decision/pattern/learning ID to verify)',
              startTime,
            );
          }

          // Caller identity: no agent param = terminal invocation (owner). Agents must
          // pass --agent <name>; only canonical orchestrator identities and 'owner' are
          // permitted to promote entries to verified=true.
          //
          // Live-data migration shim (T1258 E1): 'cleo-prime' is accepted alongside
          // 'project-orchestrator' for backward compatibility with persisted agent
          // session records that pre-date the ADR-055 D032 canonical naming refactor.
          // New agents MUST use 'project-orchestrator'. 'cleo-prime' acceptance may be
          // removed in a future clean-forward pass once all persisted sessions are expired.
          const VERIFY_PERMITTED_IDENTITIES = new Set([
            'owner',
            'project-orchestrator',
            'cleo-prime', // legacy alias — see migration shim note above
          ]);
          const callerAgent = paramString(params, 'agent');
          if (callerAgent && !VERIFY_PERMITTED_IDENTITIES.has(callerAgent)) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_FORBIDDEN',
              `verify requires agent identity 'project-orchestrator' or 'owner'; got '${callerAgent}'`,
              startTime,
            );
          }

          try {
            await getBrainDb(projectRoot);
            const nativeDb = getBrainNativeDb(projectRoot);
            if (!nativeDb) {
              return errorResult(
                'mutate',
                'memory',
                operation,
                'E_DB_UNAVAILABLE',
                'brain.db is unavailable',
                startTime,
              );
            }

            const tables = [
              'brain_observations',
              'brain_decisions',
              'brain_patterns',
              'brain_learnings',
            ] as const;

            const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
            let found = false;
            let foundTable = '';
            let alreadyVerified = false;

            // T9976 — track narrative for doc-attachment round-trip check.
            let foundNarrative: string | null = null;

            for (const tbl of tables) {
              try {
                // For brain_observations, also fetch narrative so we can detect
                // doc-attachment entries and round-trip against the docs store.
                const selectSql =
                  tbl === 'brain_observations'
                    ? `SELECT id, verified, narrative FROM ${tbl} WHERE id = ? AND invalid_at IS NULL LIMIT 1`
                    : `SELECT id, verified FROM ${tbl} WHERE id = ? AND invalid_at IS NULL LIMIT 1`;
                const row = nativeDb.prepare(selectSql).get(entryId) as
                  | { id: string; verified: number; narrative?: string | null }
                  | undefined;

                if (row) {
                  found = true;
                  foundTable = tbl;
                  alreadyVerified = row.verified === 1;
                  foundNarrative = row.narrative ?? null;

                  if (!alreadyVerified) {
                    if (tbl === 'brain_observations') {
                      // T1897: also write validated_at for ground-truth promotion timestamp
                      try {
                        nativeDb
                          .prepare(
                            `UPDATE ${tbl} SET verified = 1, updated_at = ?, validated_at = ? WHERE id = ?`,
                          )
                          .run(now, now, entryId);
                      } catch {
                        // validated_at may not exist on older DBs — fall back to verified-only
                        nativeDb
                          .prepare(`UPDATE ${tbl} SET verified = 1, updated_at = ? WHERE id = ?`)
                          .run(now, entryId);
                      }
                    } else {
                      nativeDb
                        .prepare(`UPDATE ${tbl} SET verified = 1, updated_at = ? WHERE id = ?`)
                        .run(now, entryId);
                    }
                  }
                  break;
                }
              } catch {
                // Try next table
              }
            }

            if (!found) {
              return errorResult(
                'mutate',
                'memory',
                operation,
                'E_NOT_FOUND',
                `Entry '${entryId}' not found in any brain table (or is invalidated)`,
                startTime,
              );
            }

            // T9976 — doc-attachment round-trip check.
            // When the verified entry is a doc-attachment observation, confirm
            // the attachment still exists in the docs store. If it has been
            // removed, surface a warning without blocking the verify.
            let attachmentMissing: boolean | undefined;
            let attachmentId: string | undefined;
            if (foundTable === 'brain_observations' && foundNarrative) {
              try {
                const payload = JSON.parse(
                  foundNarrative,
                ) as Partial<DocAttachmentObservationPayload>;
                if (payload.kind === 'doc-attachment' && typeof payload.attachmentId === 'string') {
                  attachmentId = payload.attachmentId;
                  const store = createAttachmentStore();
                  const meta = await store.getMetadata(payload.attachmentId);
                  attachmentMissing = meta === null;
                }
              } catch {
                // Narrative is not a doc-attachment JSON — skip round-trip check.
              }
            }

            return wrapResult(
              {
                success: true,
                data: {
                  id: entryId,
                  table: foundTable.replace('brain_', ''),
                  verified: true,
                  alreadyVerified,
                  verifiedAt: alreadyVerified ? null : now,
                  // T9976 — doc-attachment round-trip fields (only present when applicable).
                  ...(attachmentId !== undefined ? { attachmentId } : {}),
                  ...(attachmentMissing !== undefined ? { attachmentMissing } : {}),
                  ...(attachmentMissing === true
                    ? {
                        warning: `Attachment '${attachmentId}' referenced by this observation no longer exists in the docs store. The doc may have been removed.`,
                      }
                    : {}),
                },
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (dbErr) {
            return handleErrorResult('mutate', 'memory', operation, dbErr, startTime);
          }
        }

        // T1006 — write a diary-typed observation (thin wrapper over observe)
        case 'diary.write': {
          const text = paramStringRequired(params, 'text');
          if (!text) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'text is required',
              startTime,
            );
          }
          const result = await memoryObserve(
            {
              text,
              title: paramString(params, 'title'),
              type: 'diary',
              sourceSessionId: paramString(params, 'sourceSessionId'),
              agent: paramString(params, 'agent'),
            },
            projectRoot,
          );
          return wrapResult(result, 'mutate', 'memory', operation, startTime);
        }

        // T1004 — flush in-flight observations + WAL checkpoint before context compaction
        case 'precompact-flush': {
          try {
            const flushResult = await precompactFlush(projectRoot);
            return wrapResult(
              {
                success: true,
                data: flushResult,
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (flushErr) {
            return handleErrorResult('mutate', 'memory', operation, flushErr, startTime);
          }
        }

        // T1003 — stage a new graph backfill run (rows held pending approval)
        case 'backfill.run': {
          try {
            const source = paramString(params, 'source');
            const kind = paramString(params, 'kind');
            const targetTable = paramString(params, 'targetTable');
            const nodeIds = paramStringArray(params, 'nodeIds');
            if (params?.['nodeIds'] !== undefined && !nodeIds)
              throw new Error('nodeIds must be an array of qualified graph IDs.');
            const result = await stagedBackfillRun(projectRoot, {
              source,
              kind,
              targetTable,
              nodeIds,
            });
            return wrapResult(
              {
                success: true,
                data: {
                  runId: result.run.id,
                  run: result.run,
                  empty: result.empty,
                  hint: result.empty
                    ? 'All candidate nodes already present — nothing to backfill'
                    : `Run staged with ${result.run.rowsAffected} rows. Approve with 'cleo memory backfill.approve ${result.run.id}'`,
                },
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (runErr) {
            return handleErrorResult('mutate', 'memory', operation, runErr, startTime);
          }
        }

        // T1003 — approve a staged backfill run (commits rows to live tables)
        case 'backfill.approve': {
          const runId = paramString(params, 'runId');
          if (!runId) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'runId is required',
              startTime,
            );
          }
          try {
            const approvedBy = paramString(params, 'approvedBy');
            const result = await approveBackfillRun(projectRoot, runId, approvedBy);
            return wrapResult(
              {
                success: true,
                data: {
                  runId: result.run.id,
                  run: result.run,
                  alreadySettled: result.alreadySettled,
                  backfillResult: result.backfillResult ?? null,
                  hint: result.alreadySettled
                    ? `Run '${runId}' was already settled (status: ${result.run.status})`
                    : `Backfill committed: ${result.backfillResult?.nodesInserted ?? 0} nodes inserted`,
                },
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (approveErr) {
            return handleErrorResult('mutate', 'memory', operation, approveErr, startTime);
          }
        }

        // T1003 — rollback a backfill run (removes staged/committed rows)
        case 'backfill.rollback': {
          const runId = paramString(params, 'runId');
          if (!runId) {
            return errorResult(
              'mutate',
              'memory',
              operation,
              'E_INVALID_INPUT',
              'runId is required',
              startTime,
            );
          }
          try {
            const result = await rollbackBackfillRun(projectRoot, runId);
            return wrapResult(
              {
                success: true,
                data: {
                  runId: result.run.id,
                  run: result.run,
                  alreadySettled: result.alreadySettled,
                  deletedRows: result.deletedRows,
                  hint: result.alreadySettled
                    ? `Run '${runId}' was already rolled back`
                    : result.deletedRows > 0
                      ? `Rolled back: deleted ${result.deletedRows} committed rows`
                      : 'Run was still staged — no committed rows to delete',
                },
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (rollbackErr) {
            return handleErrorResult('mutate', 'memory', operation, rollbackErr, startTime);
          }
        }

        // T1147 W7 — sweep mutate operations (approve, rollback) delegate to query handler
        // which already handles all sweep sub-commands via a unified case block.
        case 'sweep':
          return this.query(operation, params);

        // T9976/T13985 (D11180) — backfill: write the `llmtxt --documents--> owner`
        // edge for existing doc attachments that do not have it yet.
        case 'backfill-docs': {
          try {
            const { backfillDocumentEdges } = await import('@cleocode/core/docs/document-edges');
            const backfill = await backfillDocumentEdges(projectRoot);
            return wrapResult(
              {
                success: true,
                data: {
                  ...backfill,
                  hint:
                    backfill.written === 0
                      ? 'Every attachment already has its documents edge — nothing to backfill.'
                      : `Wrote ${backfill.written} missing documents edge(s).`,
                },
              },
              'mutate',
              'memory',
              operation,
              startTime,
            );
          } catch (backfillErr) {
            return handleErrorResult('mutate', 'memory', operation, backfillErr, startTime);
          }
        }

        default:
          return unsupportedOp('mutate', 'memory', operation, startTime);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      getLogger('domain:memory').error(
        { gateway: 'mutate', domain: 'memory', operation, err: error },
        message,
      );
      return handleErrorResult('mutate', 'memory', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Supported operations
  // -----------------------------------------------------------------------

  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return {
      query: [
        'find',
        'timeline',
        'fetch',
        'decision.find',
        'decision.get',
        'pattern.find',
        'learning.find',
        'graph.show',
        'graph.neighbors',
        'graph.trace',
        'graph.related',
        'graph.context',
        'graph.stats',
        'reason.why',
        'reason.similar',
        'search.hybrid',
        'quality',
        'code.links',
        'code.memories-for-code',
        'code.for-memory',
        // T1262 — brain noise detector (E1-parallel, read-only) + assert-clean gate
        'doctor',
        // T1147 W7 — sweep status query (dry-run mode)
        'sweep',
        // T791 — LLM extraction backend status
        'llm-status',
        // T792 — pending verification queue
        'pending-verify',
        // T999 — live memory-bridge content from brain.db (cli mode)
        'bridge',
        // T997 — read-only explainability view for promotion decisions
        'promote-explain',
        // T1006 — summarized top-N observations as session briefing digest
        'digest',
        // T1006 — tail recent observations with optional filters
        'recent',
        // T1006 — diary-typed observations (requires diary enum from T1005)
        'diary',
        // T13949 — curated lessons index
        'lessons',
        // T1006 — long-poll stream of recent brain writes (SSE-style polling stub)
        'watch',
        // T1003 — list staged backfill runs
        'backfill.list',
      ],
      mutate: [
        'observe',
        'usage.report',
        'decision.store',
        // T15658 — replace or retire a lesson
        'lesson.replace',
        'lesson.retire',
        'pattern.store',
        'learning.store',
        'link',
        'graph.add',
        'graph.remove',
        'code.link',
        'code.auto-link',
        // T792 — promote entry to verified=true
        'verify',
        // T1004 — flush in-flight observations + WAL checkpoint before context compaction
        'precompact-flush',
        // T1006 — write a diary-typed observation
        'diary.write',
        // T1147 W7 — sweep mutate operations (approve, rollback)
        'sweep',
        // T1003 — staged backfill operations
        'backfill.run',
        'backfill.approve',
        'backfill.rollback',
        // T9976 — emit memory observations for existing doc attachments
        'backfill-docs',
      ],
    };
  }
}
